import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// This computer as these tests name it: NetBIOS and DNS names beside its host name, a hosts file, a share of ~/.damocles, one
// whose folder Windows does not say, and the drive letters they map.
const computer = vi.hoisted(() => ({ shares: new Map<string, string>(), failing: new Set<string>(), drives: new Map<string, string>() }));
vi.mock('../../mapped-drives', (importOriginal) => import('../../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal, {
  facts: () => ({
    names: ['HOSTS-NB', os.hostname(), 'hosts-pc.corp.example'],
    hostsFile: '127.0.0.1 hosts-alias.test\r\n10.0.0.9 hosts-mixed.test\r\n::1 hosts-mixed.test\r\n10.0.0.9 hosts-remote.test\r\n',
  }),
  shareFolder: (name) => {
    if (computer.failing.has(name)) return { failed: `NetShareGetInfo(${name}) failed with error 5` };
    const folder = computer.shares.get(name);
    return folder === undefined ? { missing: true } : { folder };
  },
  dosDevice: (name) => computer.drives.get(name),
})));
import { controlFileVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { writeTargetOf } from '../write-target';
import { DAMOCLES_HOME_DIR } from '../../paths';
import { TOOL_READ } from '../../../shared/tool-names';

beforeAll(async () => {
  await initPiLoader();
});

const SHARE = 'dam-hosts';
const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cfg-hosts-')));
afterAll(() => fs.rmSync(project, { recursive: true, force: true }));

const THIS_COMPUTER = ['localhost', '127.1', '2130706433', '0x7f000001', '::ffff:127.0.0.1', '--ffff-7f00-1.ipv6-literal.net', 'HOSTS-NB', 'hosts-pc.corp.example', 'hosts-alias.test'];
const AMBIGUOUS = [`${os.hostname()}.elsewhere.example`, 'hosts-mixed.test'];
const OTHER = ['10.0.0.9', 'hosts-remote.test', 'server.invalid'];

/** The gate's verdict on a Read of ~/.damocles/pi/agent/auth.json through share SHARE on `host`; its text holds no credential's tail. */
const readCredential = (host: string) => controlFileVerdict(TOOL_READ, { file_path: `\\\\${host}\\${SHARE}\\pi\\agent\\auth.json` }, project, { mcpReadOnly: false });

describe.runIf(process.platform === 'win32')('a share of this computer reaching the control-file gate (win32)', () => {
  beforeAll(() => {
    fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
    fs.writeFileSync(path.join(PI_AGENT_DIR, 'auth.json'), '{}\n');
    computer.shares.set(SHARE, DAMOCLES_HOME_DIR);
  });

  it('is read as the folder it shares by every name and address this computer answers to', async () => {
    for (const host of THIS_COMPUTER) expect({ host, verdict: await readCredential(host) }).toMatchObject({ host, verdict: { block: { kind: 'credential' } } });
  });

  it('is read on this computer\'s drive for a host that may be this computer, so the gate stays strict', async () => {
    for (const host of AMBIGUOUS) expect({ host, verdict: await readCredential(host) }).toMatchObject({ host, verdict: { block: { kind: 'credential' } } });
  });

  it('gives the gate and the write rules one answer for every host', async () => {
    const answers = await Promise.all([...THIS_COMPUTER, ...AMBIGUOUS, ...OTHER].map(async (host) => {
      const write = await writeTargetOf({ file_path: `\\\\${host}\\${SHARE}\\notes.txt` }, project, true, async () => new Set());
      const placed = write === undefined ? 'another computer' : 'unplaced' in write ? 'unplaced' : 'this computer';
      const verdict = await readCredential(host);
      return { host, placed, gate: verdict !== undefined && 'block' in verdict ? 'this computer' : 'another computer' };
    }));
    expect(answers.filter(({ placed, gate }) => (placed === 'another computer') !== (gate === 'another computer'))).toEqual([]);
    expect(answers.filter(({ placed }) => placed === 'unplaced').map(({ host }) => host)).toEqual(AMBIGUOUS);
    expect(answers.filter(({ gate }) => gate === 'another computer').map(({ host }) => host)).toEqual(OTHER);
  });

  describe('through a drive letter', () => {
    // free letters this computer is unlikely to use, fixed for these tests alone
    const MAPPED = { 'K:': 'localhost', 'J:': `${os.hostname()}.elsewhere.example`, 'I:': 'server.invalid' };
    beforeAll(() => {
      for (const [drive, host] of Object.entries(MAPPED)) computer.drives.set(drive, `\\Device\\LanmanRedirector\\;${drive}0000000000012345\\${host}\\${SHARE}`);
    });
    afterAll(() => computer.drives.clear());

    it('reads a drive mapped onto a share of this computer as the folder the share holds', async () => {
      for (const drive of ['K:', 'J:']) {
        const verdict = await controlFileVerdict(TOOL_READ, { file_path: `${drive}\\pi\\agent\\auth.json` }, project, { mcpReadOnly: false });
        expect({ drive, verdict }).toMatchObject({ drive, verdict: { block: { kind: 'credential' } } });
      }
      expect(await controlFileVerdict(TOOL_READ, { file_path: 'I:\\pi\\agent\\auth.json' }, project, { mcpReadOnly: false })).toBeUndefined();
    });

    it('gives the gate and the write rules one answer for every mapped drive', async () => {
      const answers = await Promise.all(Object.keys(MAPPED).map(async (drive) => {
        const write = await writeTargetOf({ file_path: `${drive}\\notes.txt` }, project, true, async () => new Set());
        const verdict = await controlFileVerdict(TOOL_READ, { file_path: `${drive}\\pi\\agent\\auth.json` }, project, { mcpReadOnly: false });
        return { drive, placed: write === undefined ? 'another computer' : 'unplaced' in write ? 'unplaced' : write.local, gate: verdict === undefined ? 'another computer' : 'this computer' };
      }));
      expect(answers).toEqual([
        { drive: 'K:', placed: path.join(DAMOCLES_HOME_DIR, 'notes.txt'), gate: 'this computer' },
        { drive: 'J:', placed: 'unplaced', gate: 'this computer' },
        { drive: 'I:', placed: 'another computer', gate: 'another computer' },
      ]);
    });
  });

  describe('through a link in the project', () => {
    const LOCKED = 'dam-locked';
    beforeAll(() => computer.failing.add(LOCKED));
    afterAll(() => computer.failing.delete(LOCKED));

    /** The gate's verdict on a Read of `auth.json` through a link in the project onto `target`; skipped where no symlink can be made. */
    const readThrough = async (name: string, target: string, skip: (note: string) => void) => {
      try {
        fs.symlinkSync(target, path.join(project, name), 'dir');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') skip('creating a symlink needs a permission this machine does not grant');
        throw err;
      }
      return controlFileVerdict(TOOL_READ, { file_path: `${name}\\auth.json` }, project, { mcpReadOnly: false });
    };

    it('reads a link onto a share of a host that may be this computer as the folder the share holds', async (ctx) => {
      const verdict = await readThrough('k-ambiguous', `\\\\${os.hostname()}.elsewhere.example\\${SHARE}\\pi\\agent`, (note) => ctx.skip(note));
      expect(verdict).toMatchObject({ block: { kind: 'credential' } });
    });

    it('reads a link onto a share Windows cannot place by a credential\'s trailing folders', async (ctx) => {
      const verdict = await readThrough('k-locked', `\\\\localhost\\${LOCKED}\\pi\\agent`, (note) => ctx.skip(note));
      expect(verdict).toMatchObject({ block: { kind: 'credential' } });
      expect(await controlFileVerdict(TOOL_READ, { file_path: 'k-locked\\notes.md' }, project, { mcpReadOnly: false })).toBeUndefined();
    });
  });
});
