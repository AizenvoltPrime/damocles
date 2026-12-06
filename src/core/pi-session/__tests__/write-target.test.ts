import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// The admin shares, and shares `locked` and `y$` whose folder Windows does not say.
vi.mock('../../mapped-drives', (importOriginal) => import('../../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal, {
  ...mock.ADMIN_SHARES,
  shareFolder: (name) => (name === 'locked' || name === 'y$' ? { failed: `NetShareGetInfo(${name}) failed with error 5` } : mock.ADMIN_SHARES.shareFolder(name)),
})));
import { queryDosDevice } from '../../dos-devices';
import { writeTargetOf } from '../write-target';

const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-write-target-')));
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

const NO_HOSTS = async (): Promise<ReadonlySet<string>> => new Set();
const targetOf = (file_path: string) => writeTargetOf({ file_path }, folder, true, NO_HOSTS);

describe.runIf(process.platform === 'win32')('the target the write rules judge (win32)', () => {
  const file = path.join(folder, 'a.ts');
  const [drive, rest] = [file.slice(0, 2), file.slice(2)];

  it('is the drive path a volume\'s GLOBALROOT device path opens, as Win32 opens it', async () => {
    const volume = queryDosDevice(drive)!;
    expect(volume).toMatch(/^\\Device\\/);
    for (const written of [`\\\\?\\GLOBALROOT${volume}${rest}`, `\\\\.\\GLOBALROOT${volume}${rest}.`, `\\\\?\\globalroot${volume.toUpperCase()}${rest}`]) {
      expect(await targetOf(written)).toEqual({ written, local: file.replace(/^[a-z]:/, (letter) => letter.toUpperCase()) });
    }
  });

  it('is the drive path a drive\'s device path opens, as Win32 opens it', async () => {
    expect(await targetOf(`\\\\?\\${file}`)).toEqual({ written: `\\\\?\\${file}`, local: `${drive.toUpperCase()}${rest}` });
    expect(await targetOf(`\\\\.\\${file}. `)).toEqual({ written: `\\\\.\\${file}. `, local: `${drive.toUpperCase()}${rest}` });
  });

  it('refuses a device path no drive places', async () => {
    expect(await targetOf(`\\\\?\\GLOBALROOT\\Device\\NoSuchVolume${rest}`)).toMatchObject({ unplaced: true });
    expect(await targetOf(`\\\\?\\Volume{00000000-0000-0000-0000-000000000000}${rest}`)).toMatchObject({ unplaced: true });
  });

  it('refuses a share on this computer\'s name under a domain, which may be another computer', async () => {
    const written = `\\\\${os.hostname()}.elsewhere.example\\${drive[0]}$${rest}`;
    const target = await targetOf(written);
    expect(target).toMatchObject({ written, unplaced: true });
    expect(target !== undefined && 'refusal' in target ? target.refusal : '').toContain('may be this computer or another');
    expect(await targetOf(`\\\\${os.hostname()}\\${drive[0]}$${rest}`)).toEqual({ written: `\\\\${os.hostname()}\\${drive[0]}$${rest}`, local: `${drive.toUpperCase()}${rest}` });
  });

  it('refuses an admin share whose folder the share table did not give, which a share a user made of that name would send elsewhere', async () => {
    const target = await targetOf('\\\\localhost\\Y$\\a.ts');
    expect(target).toMatchObject({ unplaced: true });
    expect(target !== undefined && 'refusal' in target ? target.refusal : '').toContain('did not say which folder it shares');
  });

  it('places a share of a DNS name with its one trailing dot, which names the same host', async () => {
    for (const host of ['localhost.', `${os.hostname()}.`]) {
      const written = `\\\\${host}\\${drive[0]}$${rest}`;
      expect(await targetOf(written)).toEqual({ written, local: `${drive.toUpperCase()}${rest}` });
    }
  });

  it('places a target on a host the chat lives on too, and refuses it where no drive path places it', async () => {
    const ambiguous = `${os.hostname()}.elsewhere.example`;
    // lower-cased, as `networkHostsOf` gives them
    const chatHosts = async (): Promise<ReadonlySet<string>> => new Set([ambiguous.toLowerCase(), 'localhost']);
    const onChatHost = (file_path: string) => writeTargetOf({ file_path }, folder, false, chatHosts);
    expect(await onChatHost(`\\\\${ambiguous}\\${drive[0]}$${rest}`)).toEqual({ written: `\\\\${ambiguous}\\${drive[0]}$${rest}`, local: `${drive.toUpperCase()}${rest}` });
    expect(await onChatHost(`\\\\${ambiguous.toUpperCase()}\\locked\\a.ts`)).toMatchObject({ unplaced: true });
    expect(await targetOf(`\\\\${ambiguous}\\${drive[0]}$${rest}`)).toMatchObject({ unplaced: true });
    expect(await onChatHost('\\\\localhost\\locked\\a.ts')).toMatchObject({ unplaced: true });
    expect(await onChatHost(`\\\\localhost\\${drive[0]}$${rest}`)).toEqual({ written: `\\\\localhost\\${drive[0]}$${rest}`, local: `${drive.toUpperCase()}${rest}` });
    expect(await onChatHost(file)).toEqual({ written: file, local: file });
  });

  it('knows the chat\'s own host in any spelling of it, as a rooted name or in another case', async () => {
    const ambiguous = `${os.hostname()}.elsewhere.example`;
    const chatHosts = async (): Promise<ReadonlySet<string>> => new Set([ambiguous.toLowerCase()]);
    for (const host of [`${ambiguous}.`, `${ambiguous.toUpperCase()}.`]) {
      const written = `\\\\${host}\\${drive[0]}$${rest}`;
      expect(await writeTargetOf({ file_path: written }, folder, false, chatHosts)).toEqual({ written, local: `${drive.toUpperCase()}${rest}` });
    }
  });

  describe('through a link onto a share or a device path', () => {
    /** A write below a link in the folder onto `target`, whose reach the gate found (`networkReach`); skipped where no symlink can be made. */
    const throughLink = async (name: string, target: string, skip: (note: string) => void) => {
      try {
        fs.symlinkSync(target, path.join(folder, name), 'dir');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') skip('creating a symlink needs a permission this machine does not grant');
        throw err;
      }
      return targetOf(path.join(folder, name, 'a.ts'));
    };

    it('refuses one onto a share of this computer, or of a host that may be it', async (ctx) => {
      expect(await throughLink('l-this', `\\\\localhost\\${drive[0]}$${path.dirname(rest)}`, (note) => ctx.skip(note))).toMatchObject({ unplaced: true });
      expect(await throughLink('l-ambiguous', `\\\\${os.hostname()}.elsewhere.example\\${drive[0]}$${path.dirname(rest)}`, (note) => ctx.skip(note))).toMatchObject({ unplaced: true });
    });

    it('refuses one onto a device path, which names no host', async (ctx) => {
      expect(await throughLink('l-device', '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\x', (note) => ctx.skip(note))).toMatchObject({ unplaced: true });
    });

    it('leaves one onto another computer to that computer, which no rule guards', async (ctx) => {
      expect(await throughLink('l-other', '\\\\server.invalid\\share', (note) => ctx.skip(note))).toBeUndefined();
    });
  });
});
