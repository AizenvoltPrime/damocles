import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { monitorEventLoopDelay } from 'perf_hooks';
import type { ControlEntry } from '../../../control-files';
import { queryDosDevice } from '../../../dos-devices';
import { isHomeWideFolder, isOwnFile, ownFileExcludeLine, ownFilesIn, projectCheckpointsOff } from '../exclusions';
import { listWorkTree } from '../work-tree-listing';

// The registry each call reads: set per test, or a failure to read it.
const registry = vi.hoisted(() => ({ entries: [] as ControlEntry[], error: undefined as Error | undefined, reads: 0 }));
vi.mock('../../../control-files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../control-files')>()),
  controlRegistry: async () => {
    registry.reads++;
    if (registry.error !== undefined) throw registry.error;
    return registry.entries;
  },
}));
// The QueryDosDeviceW answer of a drive a test maps, by name (`Z:`); any other asks Windows.
const drives = vi.hoisted(() => new Map<string, string>());
vi.mock('../../../mapped-drives', (importOriginal) => import('../../../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal, { ...mock.ADMIN_SHARES, dosDevice: (name) => drives.get(name) })));

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'own-files-')));
const project = path.join(root, 'project');
fs.mkdirSync(project, { recursive: true });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const at = (...parts: string[]): string => path.join(project, ...parts);
const entry = (p: string, cls: ControlEntry['class'], extent: ControlEntry['extent']): ControlEntry => ({ path: p, class: cls, extent });
const IGNORE_CASE = process.platform === 'win32' || process.platform === 'darwin';

beforeEach(() => {
  registry.entries = [];
  registry.error = undefined;
  registry.reads = 0;
});

describe("Damocles' own files in a work tree", () => {
  it('leave out each credential and state entry inside it by its extent, and no authority entry', async () => {
    registry.entries = [
      entry(at('secrets'), 'credential', 'folder'),
      entry(at('db', 'state.vscdb'), 'state', 'siblings'),
      entry(at('run', 'token'), 'credential', 'file'),
      entry(at('.vscode', 'settings.json'), 'authority', 'siblings'),
      entry(at('.pi', 'extensions'), 'authority', 'folder'),
      entry(path.join(root, 'elsewhere'), 'credential', 'folder'),
    ];
    const own = await ownFilesIn(project);
    expect(own).toEqual([
      { path: 'secrets', siblings: false },
      { path: 'db/state.vscdb', siblings: true },
      { path: 'run/token', siblings: false },
    ]);
    expect(own.map(ownFileExcludeLine)).toEqual(['/secrets', '/db/state.vscdb*', '/run/token']);
    const covered = (rel: string): boolean => isOwnFile(rel, own, IGNORE_CASE);
    expect(['secrets', 'secrets/a/b.json', 'db/state.vscdb', 'db/state.vscdb-wal', 'db/state.vscdb.backup/x', 'run/token'].filter((rel) => !covered(rel))).toEqual([]);
    expect(['secrets2', 'db/xstate.vscdb', 'state.vscdb', 'run/token2', 'run', '.vscode/settings.json', '.pi/extensions/a.ts'].filter(covered)).toEqual([]);
  });

  it('hold back every case a caseless volume opens as an own name, letters past ASCII included', () => {
    const own = [{ path: 'Äpfel', siblings: false }, { path: 'db/Ölstate', siblings: true }];
    expect(['äpfel/x', 'ÄPFEL', 'DB/ölstate-wal'].filter((rel) => !isOwnFile(rel, own, true))).toEqual([]);
    expect(['äpfel/x', 'db/ölstate-wal'].filter((rel) => isOwnFile(rel, own, false))).toEqual([]);
  });

  it('cover the whole work tree when it lies in a folder entry or beside a siblings entry under a name that starts with its name', async () => {
    registry.entries = [entry(project, 'state', 'folder')];
    expect(await ownFilesIn(at('sub'))).toEqual([{ path: '', siblings: false }]);
    expect(ownFileExcludeLine({ path: '', siblings: false })).toBe('/*');
    expect(isOwnFile('anything/at/all', [{ path: '', siblings: false }], false)).toBe(true);
    registry.entries = [entry(at('state.vscdb'), 'credential', 'siblings')];
    fs.mkdirSync(at('state.vscdb.d', 'tree'), { recursive: true });
    expect(await ownFilesIn(at('state.vscdb.d', 'tree'))).toEqual([{ path: '', siblings: false }]);
    expect(await ownFilesIn(at('other'))).toEqual([]);
  });

  it('are placed as the work tree and the entry are spelled and as both resolve', async () => {
    const real = at('real');
    fs.mkdirSync(path.join(real, 'keys'), { recursive: true });
    const link = path.join(root, 'link');
    fs.symlinkSync(real, link, 'junction');
    onTestFinished(() => fs.rmSync(link, { force: true }));
    registry.entries = [entry(path.join(real, 'keys'), 'credential', 'folder')];
    expect(await ownFilesIn(link)).toEqual([{ path: 'keys', siblings: false }]);
    registry.entries = [entry(path.join(link, 'keys'), 'credential', 'folder')];
    expect(await ownFilesIn(real)).toEqual([{ path: 'keys', siblings: false }]);
    if (process.platform === 'win32') expect(await ownFilesIn(real.toUpperCase())).toEqual([{ path: 'keys', siblings: false }]);
  });

  it('are read from the registry at every call, so an entry that moved counts at once', async () => {
    registry.entries = [entry(at('sockets-a', 'token'), 'credential', 'file')];
    expect(await ownFilesIn(project)).toEqual([{ path: 'sockets-a/token', siblings: false }]);
    registry.entries = [entry(at('sockets-b', 'token'), 'credential', 'file')];
    expect(await ownFilesIn(project)).toEqual([{ path: 'sockets-b/token', siblings: false }]);
    expect(registry.reads).toBe(2);
  });

  it('cannot be listed when the registry cannot be read, which fails the operation and says why', async () => {
    registry.error = new Error('pi could not be loaded, so the folder its shell tools put first on PATH is not known');
    await expect(ownFilesIn(project)).rejects.toThrow(/Damocles could not list its own files.*pi could not be loaded/);
    await expect(projectCheckpointsOff(project, os.homedir())).rejects.toThrow(/Damocles could not list its own files/);
  });
});

// a pnpm tree: each package linked from the top and each dependency linked between packages, all in the tree; symbolic links are
// cheap to make only off Windows
describe.runIf(process.platform !== 'win32')('the links of a pnpm tree', { timeout: 120_000 }, () => {
  it('are listed and never entered, with no long task: 30,000 links', async () => {
    const tree = path.join(root, 'pnpm');
    const store = path.join(tree, 'node_modules', '.pnpm');
    const PACKAGES = 10_000;
    for (let k = 0; k < PACKAGES; k++) {
      fs.mkdirSync(path.join(store, `p${k}@1.0.0`, 'node_modules', `p${k}`), { recursive: true });
      fs.writeFileSync(path.join(store, `p${k}@1.0.0`, 'node_modules', `p${k}`, 'index.js'), '');
      fs.symlinkSync(`.pnpm/p${k}@1.0.0/node_modules/p${k}`, path.join(tree, 'node_modules', `p${k}`));
      for (const dep of [(k + 1) % PACKAGES, (k + 2) % PACKAGES]) fs.symlinkSync(`../../p${dep}@1.0.0/node_modules/p${dep}`, path.join(store, `p${k}@1.0.0`, 'node_modules', `p${dep}`));
    }
    fs.symlinkSync(path.join(root, 'elsewhere-keys'), path.join(tree, 'keys'));
    const delays = monitorEventLoopDelay({ resolution: 10 });
    delays.enable();
    const listing = await listWorkTree(tree, [], [{ path: 'secrets', siblings: false }], IGNORE_CASE);
    delays.disable();
    expect(listing.links).toHaveLength(3 * PACKAGES + 1);
    expect(listing.files).toHaveLength(PACKAGES);
    expect(listing.files.every((rel) => rel.startsWith('node_modules/.pnpm/'))).toBe(true);
    expect(delays.max / 1e6).toBeLessThan(100);
  });
});

describe.runIf(process.platform === 'win32')('a work tree behind a drive letter mapped onto a share of this computer', () => {
  // a letter Windows maps nowhere, since reading a stale network drive's path waits for its server
  const free = (): string => [...'ZYXWVUTSRQPONMLKJIHG'].map((letter) => `${letter}:`).find((letter) => queryDosDevice(letter) === undefined)!;

  it('is placed as the folder the share holds, and a home folder reached that way is home-wide', async () => {
    const letter = free();
    drives.set(letter, `\\Device\\LanmanRedirector\\;${letter}0000000000001234\\localhost\\${project[0]}$`);
    onTestFinished(() => {
      drives.delete(letter);
    });
    registry.entries = [entry(at('userData'), 'credential', 'folder')];
    expect(await ownFilesIn(`${letter}${project.slice(2)}`)).toEqual([{ path: 'userData', siblings: false }]);
    const home = os.homedir();
    drives.set(letter, `\\Device\\LanmanRedirector\\;${letter}0000000000001234\\localhost\\${home[0]}$`);
    expect(isHomeWideFolder(`${letter}${home.slice(2)}`, home)).toBe(true);
  });
});

describe('the listing a checkpoint takes', () => {
  it('neither lists nor enters an own path, a name that starts with a siblings entry, or one holding glob characters', async () => {
    const tree = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'own-listing-')));
    onTestFinished(() => fs.rmSync(tree, { recursive: true, force: true }));
    for (const rel of ['é-secret/x', 'ünï-state', 'ünï-state-wal', 'a[b]/c', '日本/k', 'keep']) {
      fs.mkdirSync(path.join(tree, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(tree, rel), 'x');
    }
    const own = [{ path: 'é-secret', siblings: false }, { path: 'ünï-state', siblings: true }, { path: 'a[b]', siblings: false }, { path: '日本', siblings: true }];
    expect((await listWorkTree(tree, [], own, IGNORE_CASE)).files).toEqual(['keep']);
  });
});

describe('a project folder in a folder entry', () => {
  it('takes no checkpoints when the entry is a credential or state folder, and does when it is any other entry', async () => {
    registry.entries = [entry(at('userData'), 'credential', 'folder'), entry(at('programs'), 'state', 'folder')];
    expect(await projectCheckpointsOff(at('userData', 'project'), os.homedir())).toBe('state-folder');
    expect(await projectCheckpointsOff(at('programs'), os.homedir())).toBe('state-folder');
    registry.entries = [entry(at('extensions'), 'authority', 'folder'), entry(at('token'), 'credential', 'file')];
    expect(await projectCheckpointsOff(at('extensions', 'project'), os.homedir())).toBeUndefined();
    expect(await projectCheckpointsOff(project, os.homedir())).toBeUndefined();
  });

  it('takes none below a name a siblings entry covers, where every checkpoint would be empty', async () => {
    registry.entries = [entry(at('.npmrc'), 'credential', 'siblings')];
    expect(await ownFilesIn(at('.npmrc.d', 'proj'))).toEqual([{ path: '', siblings: false }]);
    expect(await projectCheckpointsOff(at('.npmrc.d', 'proj'), os.homedir())).toBe('state-folder');
    expect(await projectCheckpointsOff(at('npm', 'proj'), os.homedir())).toBeUndefined();
  });
});

describe('a folder entry with paths it leaves to another rule', () => {
  it('covers a work tree in it whole unless the tree lies in a path it leaves out', async () => {
    registry.entries = [{ ...entry(at('pages'), 'state', 'folder'), except: ['a/variants'] }];
    expect(await ownFilesIn(at('pages', 'a', 'assets', 'lib'))).toEqual([{ path: '', siblings: false }]);
    expect(await ownFilesIn(at('pages', 'a', 'variants', 'one'))).toEqual([]);
    expect(await ownFilesIn(at('pages', '.state', 'variants', 'one'))).toEqual([{ path: '', siblings: false }]);
  });
});
