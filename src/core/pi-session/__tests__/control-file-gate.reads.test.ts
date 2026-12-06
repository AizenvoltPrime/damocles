import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { controlFileVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { DAMOCLES_HOME_DIR } from '../../paths';
import { TOOL_BASH, TOOL_READ } from '../../../shared/tool-names';
import type { ShareFolder } from '../../net-shares';
import { gitBashInstall } from './git-bash-fixture';

/** While `recording`, every path a synchronous file system call is given. */
const syncReads = vi.hoisted(() => ({ recording: false, paths: [] as string[] }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const recorded = <F extends (...args: never[]) => unknown>(read: F): F => ((...args: Parameters<F>) => {
    if (syncReads.recording) syncReads.paths.push(String(args[0]));
    return read(...args);
  }) as F;
  return {
    ...actual,
    realpathSync: Object.assign(recorded(actual.realpathSync), { native: recorded(actual.realpathSync.native) }),
    lstatSync: recorded(actual.lstatSync),
    statSync: recorded(actual.statSync),
    readlinkSync: recorded(actual.readlinkSync),
    existsSync: recorded(actual.existsSync),
    readdirSync: recorded(actual.readdirSync),
    readFileSync: recorded(actual.readFileSync),
  };
});

/** Every path a file system call off the core thread is given. */
const promisedReads = vi.hoisted((): string[] => []);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const recorded = <F extends (...args: never[]) => unknown>(read: F): F => ((...args: Parameters<F>) => {
    promisedReads.push(String(args[0]));
    return read(...args);
  }) as F;
  return { ...actual, lstat: recorded(actual.lstat), realpath: recorded(actual.realpath), readlink: recorded(actual.readlink), open: recorded(actual.open), access: recorded(actual.access), stat: recorded(actual.stat) };
});

/** While `syncReads.recording`, each synchronous Win32 call through koffi; `devices` and `shares` answer for a drive and a share a test places. */
const win32 = vi.hoisted(() => ({ calls: [] as string[], devices: new Map<string, string | Error>(), shares: new Map<string, ShareFolder>() }));

vi.mock('../../dos-devices', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../dos-devices')>();
  const placed = (name: string): string | undefined => {
    const answer = win32.devices.get(name);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return {
    queryDosDevice: (name: string): string | undefined => {
      if (syncReads.recording) win32.calls.push(`QueryDosDeviceW ${name}`);
      return placed(name) ?? actual.queryDosDevice(name);
    },
    queryDosDeviceLater: async (name: string): Promise<string | undefined> => placed(name) ?? actual.queryDosDeviceLater(name),
  };
});

vi.mock('../../net-shares', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../net-shares')>();
  return {
    localShareFolder: (name: string): ShareFolder => {
      if (syncReads.recording) win32.calls.push(`NetShareGetInfo ${name}`);
      return win32.shares.get(name) ?? actual.localShareFolder(name);
    },
    localShareFolderLater: async (name: string): Promise<ShareFolder> => win32.shares.get(name) ?? actual.localShareFolderLater(name),
  };
});

beforeAll(async () => {
  await initPiLoader();
});

const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cfg-reads-')));
afterAll(() => fs.rmSync(project, { recursive: true, force: true }));
const bash = gitBashInstall();

const write = (file: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
};

/** The synchronous file system calls `verdict` makes, and its synchronous Win32 calls through koffi. */
async function syncCallsOf<T>(verdict: () => Promise<T>): Promise<{ result: T; paths: string[]; win32: string[] }> {
  syncReads.paths.length = 0;
  win32.calls.length = 0;
  syncReads.recording = true;
  try {
    return { result: await verdict(), paths: [...syncReads.paths], win32: [...win32.calls] };
  } finally {
    syncReads.recording = false;
  }
}

describe('the control-file verdict on a call', () => {
  it('reads nothing on the core thread for a file tool, neither the control entries nor the path the call names', async () => {
    write(path.join(PI_AGENT_DIR, 'auth.json'));
    write(path.join(DAMOCLES_HOME_DIR, 'hooks.json'));
    write(path.join(project, '.damocles', 'settings.json'));
    const target = path.join(project, 'src', 'a.ts');
    write(target);
    const { result, paths, win32: calls } = await syncCallsOf(() => controlFileVerdict(TOOL_READ, { file_path: target }, project, { mcpReadOnly: false }));
    expect(result).toBeUndefined();
    expect(paths).toEqual([]);
    expect(calls).toEqual([]);
  });

  // a drive's mapping and a loopback share's folder can change between calls, so each verdict asks Windows again
  it.runIf(process.platform === 'win32')('asks Windows where a mapped drive and a loopback share lead off the core thread, at every verdict', async () => {
    write(path.join(PI_AGENT_DIR, 'auth.json'));
    const read = (file_path: string) => syncCallsOf(() => controlFileVerdict(TOOL_READ, { file_path }, project, { mcpReadOnly: false }));
    win32.devices.set('Q:', '\\Device\\LanmanRedirector\\;Q:0000000000012345\\fileserver\\share');
    promisedReads.length = 0;
    const mapped = await read('Q:\\work\\notes.txt');
    expect(mapped).toEqual({ result: undefined, paths: [], win32: [] });
    // no run of the verdict guesses the drive local, which would read a path on the file server
    expect(promisedReads.filter((p) => /^q:/i.test(p))).toEqual([]);

    const credential = '\\\\localhost\\dam-reads\\pi\\agent\\auth.json';
    win32.shares.set('dam-reads', { folder: DAMOCLES_HOME_DIR });
    const placed = await read(credential);
    expect(placed.result).toMatchObject({ block: { kind: 'credential' } });
    expect(placed.paths).toEqual([]);
    expect(placed.win32).toEqual([]);
    win32.shares.set('dam-reads', { missing: true });
    expect((await read(credential)).result).toBeUndefined();
    win32.shares.set('dam-reads', { failed: 'NetShareGetInfo(dam-reads) failed with error 5' });
    expect((await read(credential)).result).toMatchObject({ block: { kind: 'credential' } });

    // a drive Windows cannot place blocks the call, as the gate's error fallback does for any check that throws
    win32.devices.set('Q:', new Error('NtOpenSymbolicLinkObject(\\??\\Q:) failed with NTSTATUS 0xc0000022'));
    try {
      await expect(read('Q:\\work\\notes.txt')).rejects.toThrow('0xc0000022');
    } finally {
      win32.devices.delete('Q:');
    }
  });

  // `$PATH` expands to one word of hundreds of segments below the home, which the canonical walk climbs a read at a time
  it('reads nothing on the core thread for a shell command, a word holding $PATH included', async () => {
    write(path.join(PI_AGENT_DIR, 'auth.json'));
    const { result, paths, win32: calls } = await syncCallsOf(() => controlFileVerdict(TOOL_BASH, { command: 'cd ~ && PATH=/tmp/bin:$PATH && git log | rg foo' }, project, { bash, mcpReadOnly: false }));
    expect(result).toMatchObject({ block: { kind: 'credential' } });
    expect(paths).toEqual([]);
    expect(calls).toEqual([]);
    const written = await syncCallsOf(() => controlFileVerdict(TOOL_BASH, { command: 'echo x > .damocles/settings.json' }, project, { bash, mcpReadOnly: false }));
    expect(written.result).toMatchObject({ ask: { kind: 'permissionRules' } });
    expect(written.paths).toEqual([]);
  });

  it('reads a ripgrep configuration file and the user database off the core thread', async () => {
    write(path.join(PI_AGENT_DIR, 'auth.json'));
    const config = path.join(project, 'rgconfig');
    fs.writeFileSync(config, '--files\n');
    const shell = config.replace(/\\/g, '/');
    const configured = await syncCallsOf(() => controlFileVerdict(TOOL_BASH, { command: `cd ~ && git log | RIPGREP_CONFIG_PATH="${shell}" rg` }, project, { bash, mcpReadOnly: false }));
    expect(configured.result).toMatchObject({ block: { kind: 'credential' } });
    expect(configured.paths).toEqual([]);
    const login = await syncCallsOf(() => controlFileVerdict(TOOL_BASH, { command: 'sudo -i -u nobody-here rg token' }, project, { bash, mcpReadOnly: false }));
    expect(login.result).toMatchObject({ block: { kind: 'credential' } });
    expect(login.paths).toEqual([]);
  });

  it('sees a credential and a hard link to it made after an earlier call, since each call reads the entries again', async () => {
    const credential = path.join(PI_AGENT_DIR, 'auth.json');
    fs.rmSync(credential, { force: true });
    const linked = path.join(project, 'linked.json');
    write(linked);
    expect(await controlFileVerdict(TOOL_READ, { file_path: linked }, project, { mcpReadOnly: false })).toBeUndefined();
    write(credential);
    fs.rmSync(linked);
    fs.linkSync(credential, linked);
    expect(await controlFileVerdict(TOOL_READ, { file_path: linked }, project, { mcpReadOnly: false })).toMatchObject({ block: { kind: 'credential' } });
  });

  // pi's Read drops a leading `@` and decodes a file: URL, while a shell's program opens the word as a relative path
  it('judges a shell word also as the relative path a program opens, the stricter reading winning', async () => {
    write(path.join(PI_AGENT_DIR, 'auth.json'));
    const at = path.join(project, '@keys');
    fs.symlinkSync(PI_AGENT_DIR, at, 'junction');
    try {
      expect(await controlFileVerdict(TOOL_BASH, { command: 'cat @keys/auth.json' }, project, { mcpReadOnly: false })).toMatchObject({ block: { kind: 'credential' } });
      if (process.platform === 'win32') return;
      fs.mkdirSync(path.join(project, 'file:'));
      fs.symlinkSync(PI_AGENT_DIR, path.join(project, 'file:', 'keys'));
      expect(await controlFileVerdict(TOOL_BASH, { command: 'cat file:///keys/auth.json' }, project, { mcpReadOnly: false })).toMatchObject({ block: { kind: 'credential' } });
    } finally {
      fs.rmSync(at, { force: true });
      fs.rmSync(path.join(project, 'file:'), { recursive: true, force: true });
    }
  });
});
