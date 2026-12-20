import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { folderKey } from '../../../core/workspace-folders/folder-key';
import { OPEN_READ_NONBLOCKING } from '../../../core/file-bytes';
import type { Project } from '../../local-services/confine';
import { createFileSystem, WriteRefusedError, type WorkspaceFileSystem } from '../file-system';
import { namePrefixMatches } from '../outside-listing';
import type { StoreHost } from '../../../core/served-pages/data-stores';

// the host the session guard judges names on; undefined: this process's own
const storeHost = vi.hoisted(() => ({ override: undefined as StoreHost | undefined }));
vi.mock('../../../core/served-pages/host-data-stores', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../core/served-pages/host-data-stores')>();
  return { ...actual, hostStoreHostAsync: async (log?: (line: string) => void) => storeHost.override ?? actual.hostStoreHostAsync(log) };
});

let root: string;
let project: Project;
let files: WorkspaceFileSystem;
const logged: string[] = [];

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-workspace-files-')));
  const projectDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'src', 'a.ts'), 'old text');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside');
  project = { key: folderKey(projectDir), fsPath: projectDir, name: 'proj' };
  logged.length = 0;
  files = createFileSystem({ watchers: createFakePlatform().fileWatchers, trash: async () => undefined, damoclesHome: path.join(root, 'home', '.damocles'), log: (line) => logged.push(line) });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const located = (relativePath: string) => ({ path: path.join(project.fsPath, ...relativePath.split('/')), projectKey: project.key, relativePath });

describe('confinement through the workspace files', () => {
  it('refuses an absolute path, a parent escape, and on Windows a UNC path, a device name or a drive-relative path, before any file system call', async () => {
    const realpath = vi.spyOn(fs.promises, 'realpath');
    const lstat = vi.spyOn(fs.promises, 'lstat');
    const windowsOnly = process.platform === 'win32' ? ['\\\\server\\share\\a.ts', '//server/share/a.ts', 'src/CON', 'src/nul.txt', 'C:a.ts', 'src/a.ts:stream'] : [];
    for (const relativePath of [...windowsOnly, '../outside.txt', 'src/../../outside.txt', path.join(root, 'outside.txt')]) {
      expect(await files.confineExisting(project, relativePath, 'throughLinks'), relativePath).toEqual({ ok: false, reason: 'outside' });
      expect(await files.entry(project, relativePath), relativePath).toEqual({ ok: false, reason: 'outside' });
    }
    expect(realpath).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
  });

  it('confines an existing file to its real path and a missing one under its deepest existing folder', async () => {
    for (const rule of ['withinProject', 'throughLinks'] as const) {
      expect(await files.confineExisting(project, 'src/a.ts', rule)).toEqual({ ok: true, path: path.join(project.fsPath, 'src', 'a.ts') });
      expect(await files.confineExisting(project, 'src/gone.ts', rule)).toEqual({ ok: false, reason: 'missing' });
      expect(await files.confineMissing(project, 'src/new/b.ts', rule)).toEqual({ ok: true, path: path.join(project.fsPath, 'src', 'new', 'b.ts') });
    }
  });
});

describe('the in-place save', () => {
  it('writes the confined file in place, so a hardlink and the mode stay', async () => {
    const file = path.join(project.fsPath, 'src', 'a.ts');
    const link = path.join(root, 'hardlink.ts');
    fs.linkSync(file, link);
    if (process.platform !== 'win32') fs.chmodSync(file, 0o640);
    const before = fs.statSync(file, { bigint: true });
    await files.writeInPlace(project, located('src/a.ts'), Buffer.from('new'));
    const after = fs.statSync(file, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(fs.readFileSync(link, 'utf8')).toBe('new');
    if (process.platform !== 'win32') expect(after.mode & 0o777n).toBe(0o640n);
  });

  it('refuses a file another one replaced between the identity check and the open, and leaves the newcomer alone', async () => {
    const file = path.join(project.fsPath, 'src', 'a.ts');
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target: fs.PathLike, flags?: string | number) => {
      if (flags === 'r+') {
        fs.writeFileSync(`${file}.new`, 'someone else');
        fs.renameSync(`${file}.new`, file);
      }
      return open(target, flags);
    }) as typeof fs.promises.open);
    const write = files.writeInPlace(project, located('src/a.ts'), Buffer.from('mine'));
    await expect(write).rejects.toBeInstanceOf(WriteRefusedError);
    await expect(write).rejects.toMatchObject({ refusal: 'replaced' });
    expect(fs.readFileSync(file, 'utf8')).toBe('someone else');
  });

  it('refuses a path that no longer names the file the editor opened', async () => {
    fs.writeFileSync(path.join(project.fsPath, 'src', 'b.ts'), 'b');
    await expect(files.writeInPlace(project, { ...located('src/a.ts'), path: path.join(project.fsPath, 'src', 'b.ts') }, Buffer.from('x'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(fs.readFileSync(path.join(project.fsPath, 'src', 'b.ts'), 'utf8')).toBe('b');
  });

  it('creates a missing file exclusively, with any folder deleted with it', async () => {
    await files.writeInPlace(project, located('gone/deeper/c.ts'), Buffer.from('back'));
    expect(fs.readFileSync(path.join(project.fsPath, 'gone', 'deeper', 'c.ts'), 'utf8')).toBe('back');
  });

  // the comparison with the opened path comes before any mkdir, so nothing is made where the link now leads
  it('refuses a new file whose link was re-pointed since it opened, and makes no folder where the link now leads', async () => {
    fs.mkdirSync(path.join(root, 'first'));
    fs.mkdirSync(path.join(root, 'second'));
    const link = path.join(project.fsPath, 'linked');
    fs.symlinkSync(path.join(root, 'first'), link, 'junction');
    const opened = { path: path.join(root, 'first', 'sub', 'new.ts'), projectKey: project.key, relativePath: 'linked/sub/new.ts' };
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(root, 'second'), link, 'junction');
    await expect(files.writeInPlace(project, opened, Buffer.from('x'))).rejects.toMatchObject({ refusal: 'outsideProject' });
    expect([fs.readdirSync(path.join(root, 'first')), fs.readdirSync(path.join(root, 'second'))]).toEqual([[], []]);
  });
});

describe('the host\'s own settings file', () => {
  let home: string;
  let settings: string;
  const text = (read: Awaited<ReturnType<WorkspaceFileSystem['readHostSettings']>>['read']): string | undefined => (read.kind === 'bytes' ? read.bytes.toString('utf8') : undefined);

  beforeEach(() => {
    home = path.join(root, 'home', '.damocles');
    settings = path.join(home, 'settings.json');
    fs.mkdirSync(home, { recursive: true });
  });

  it('reads ~/.damocles/settings.json and writes it in place, creating it when missing', async () => {
    expect(await files.readHostSettings()).toEqual({ path: settings, read: { kind: 'missing' } });
    await files.writeHostSettings(Buffer.from('{}'));
    const created = fs.statSync(settings, { bigint: true }).ino;
    await files.writeHostSettings(Buffer.from('{ "damocles.maxBudgetUsd": 3 }'));
    expect(fs.statSync(settings, { bigint: true }).ino).toBe(created);
    const read = await files.readHostSettings();
    expect(read.path).toBe(settings);
    expect(text(read.read)).toBe('{ "damocles.maxBudgetUsd": 3 }');
  });

  it('refuses a settings.json that links to any other file, outside ~/.damocles or beside it', async () => {
    const outsideFile = path.join(root, 'outside.txt');
    fs.symlinkSync(outsideFile, settings, 'file');
    expect((await files.readHostSettings()).read).toEqual({ kind: 'outside' });
    await expect(files.writeHostSettings(Buffer.from('{}'))).rejects.toMatchObject({ refusal: 'outsideProject' });
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside');

    fs.rmSync(settings);
    const mcp = path.join(home, 'mcp.json');
    fs.writeFileSync(mcp, '{ "mcpServers": {} }');
    fs.symlinkSync(mcp, settings, 'file');
    expect((await files.readHostSettings()).read).toEqual({ kind: 'outside' });
    await expect(files.writeHostSettings(Buffer.from('{}'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(fs.readFileSync(mcp, 'utf8')).toBe('{ "mcpServers": {} }');
  });

  it('names the file in the real ~/.damocles when that folder is itself a link', async () => {
    fs.rmSync(home, { recursive: true });
    const real = path.join(root, 'dotfiles', 'damocles');
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, home, 'junction');
    await files.writeHostSettings(Buffer.from('{}'));
    expect(fs.readFileSync(path.join(real, 'settings.json'), 'utf8')).toBe('{}');
    expect((await files.readHostSettings()).path).toBe(path.join(real, 'settings.json'));
  });
});

describe('the folder browser', () => {
  it('offers a folder a link leads to, as a ~/work link would be, and neither a file nor a link that leads nowhere', async () => {
    fs.symlinkSync(project.fsPath, path.join(root, 'linked'), 'junction');
    const gone = path.join(root, 'gone');
    fs.mkdirSync(gone);
    fs.symlinkSync(gone, path.join(root, 'dangling'), 'junction');
    fs.rmSync(gone, { recursive: true });
    const listed = await files.browse(root);
    if (!listed.ok) throw new Error(listed.reason);
    expect([...listed.folders].sort()).toEqual(['linked', 'proj']);
  });

  it.runIf(process.platform === 'win32')('leaves out a link to a share without a stat', async () => {
    fs.symlinkSync(project.fsPath, path.join(root, 'share'), 'junction');
    const readlink = fs.promises.readlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) => (String(file) === path.join(root, 'share') ? '\\\\server\\share' : readlink(file))) as typeof fs.promises.readlink);
    const stat = vi.spyOn(fs.promises, 'stat');
    const listed = await files.browse(root);
    if (!listed.ok) throw new Error(listed.reason);
    expect(listed.folders).toEqual(['proj']);
    expect(stat.mock.calls.map(([file]) => String(file))).not.toContain(path.join(root, 'share'));
  });
});

type FakeKind = 'file' | 'dir' | 'fifo';

const fakeEntry = (kind: FakeKind) => ({ isFile: () => kind === 'file', isDirectory: () => kind === 'dir', isSymbolicLink: () => false, isFIFO: () => kind === 'fifo' });

// readdir lists extra's names before folder's own entries, typed as extra names them when asked for types, and lstat types each
// the same way.
function withNames(folder: string, extra: ReadonlyArray<readonly [Buffer, FakeKind]>): void {
  const readdir = fs.promises.readdir.bind(fs.promises) as (target: fs.PathLike, options: unknown) => Promise<unknown[]>;
  vi.spyOn(fs.promises, 'readdir').mockImplementation((async (target: fs.PathLike, options: unknown) => {
    const typed = (options as { withFileTypes?: boolean } | undefined)?.withFileTypes === true;
    return [...extra.map(([name, kind]) => (typed ? { name, ...fakeEntry(kind) } : name)), ...(await readdir(target, options))];
  }) as unknown as typeof fs.promises.readdir);
  const kinds = new Map(extra.map(([name, kind]) => [path.join(folder, name.toString('utf8')), kind]));
  const lstat = fs.promises.lstat.bind(fs.promises);
  vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
    const kind = kinds.get(String(target));
    if (kind === undefined) return lstat(target, options);
    return fakeEntry(kind) as fs.Stats;
  }) as typeof fs.promises.lstat);
}

describe('the listing of a typed folder outside every project', () => {
  let folder: string;

  beforeEach(() => {
    folder = path.join(root, 'docs');
    fs.mkdirSync(path.join(folder, 'Sub'), { recursive: true });
    for (const name of ['.hidden', 'a.txt', 'Ab.txt', 'b.txt']) fs.writeFileSync(path.join(folder, name), '');
  });

  const sorted = (listing: Awaited<ReturnType<WorkspaceFileSystem['listOutside']>>) => (listing.kind === 'folder' ? { ...listing, entries: [...listing.entries].sort((a, b) => (a.name < b.name ? -1 : 1)) } : listing);

  it('lists hidden entries and links as what they lead to, a link to a file with its realpath, and skips a link that leads nowhere', async () => {
    fs.symlinkSync(path.join(folder, 'Sub'), path.join(folder, 'to-sub'), 'junction');
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(folder, 'to-file'), 'file');
    const gone = path.join(root, 'gone');
    fs.mkdirSync(gone);
    fs.symlinkSync(gone, path.join(folder, 'dangling'), 'junction');
    fs.rmSync(gone, { recursive: true });
    expect(sorted(await files.listOutside(`${folder}${path.sep}`, ''))).toEqual({
      kind: 'folder',
      path: folder,
      entries: [
        { name: '.hidden', kind: 'file', link: false },
        { name: 'Ab.txt', kind: 'file', link: false },
        { name: 'Sub', kind: 'dir', link: false },
        { name: 'a.txt', kind: 'file', link: false },
        { name: 'b.txt', kind: 'file', link: false },
        { name: 'to-file', kind: 'file', link: true, target: path.join(root, 'outside.txt') },
        { name: 'to-sub', kind: 'dir', link: true },
      ],
      truncated: false,
    });
  });

  it.runIf(process.platform === 'win32')('types each entry from the folder read on Windows, so a file that refuses an lstat (pagefile.sys) is listed', async () => {
    const real = fs.promises.lstat.bind(fs.promises);
    const lstat = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      if (path.dirname(String(target)) !== folder) return real(target, options);
      throw Object.assign(new Error(`EPERM: operation not permitted, lstat '${String(target)}'`), { code: 'EPERM' });
    }) as typeof fs.promises.lstat);
    expect(sorted(await files.listOutside(folder, ''))).toMatchObject({ kind: 'folder', entries: [{ name: '.hidden' }, { name: 'Ab.txt' }, { name: 'Sub', kind: 'dir' }, { name: 'a.txt' }, { name: 'b.txt', kind: 'file' }] });
    expect(lstat.mock.calls.map(([target]) => String(target)).filter((target) => target.startsWith(`${folder}${path.sep}`))).toEqual([]);
  });

  it('leaves out a link that cannot be followed for any reason, and lists the rest, as the folder browser does', async () => {
    fs.symlinkSync(path.join(folder, 'Sub'), path.join(folder, 'b-mount'), 'junction');
    const stat = fs.promises.stat.bind(fs.promises);
    // a link into a dead FUSE mount
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      if (String(target) === path.join(folder, 'b-mount')) throw Object.assign(new Error('ENOTCONN: socket is not connected'), { code: 'ENOTCONN' });
      return stat(target, options);
    }) as typeof fs.promises.stat);
    expect(await files.listOutside(folder, 'b')).toEqual({ kind: 'folder', path: folder, entries: [{ name: 'b.txt', kind: 'file', link: false }], truncated: false });
    expect(await files.browse(folder)).toEqual({ ok: true, path: folder, folders: ['Sub'] });
  });

  it.runIf(process.platform === 'win32')('leaves out a link to a folder whose realpath is a share', async () => {
    const link = path.join(folder, 'mapped');
    fs.symlinkSync(path.join(folder, 'Sub'), link, 'junction');
    const realpath = fs.promises.realpath.bind(fs.promises);
    vi.spyOn(fs.promises, 'realpath').mockImplementation((async (target: fs.PathLike) => (String(target) === link ? '\\\\server\\share\\sub' : realpath(target))) as typeof fs.promises.realpath);
    expect(await files.listOutside(folder, 'm')).toEqual({ kind: 'folder', path: folder, entries: [], truncated: false });
  });

  it('answers missing for a folder path that loops or runs past the system\'s length', async () => {
    for (const code of ['ELOOP', 'ENAMETOOLONG']) {
      vi.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      expect(await files.listOutside(folder, ''), code).toEqual({ kind: 'missing' });
    }
  });

  it('folds a Greek name one character at a time, final sigma as sigma, so every shorter prefix of a match matches', async () => {
    for (const name of ['ΟΔΟΣ.txt', 'ΟΔΟΣΗΜΑΝΣΗ.txt', 'οδος.txt']) {
      for (const prefix of ['ΟΔΟΣ', 'οδοσ', 'οδος']) expect(namePrefixMatches(name, prefix), `${name} ${prefix}`).toBe(true);
    }
    for (const prefix of ['α', 'ασ', 'αστ', 'ΑΣΤ', 'αςτ']) expect(namePrefixMatches('ΑΣΤΡΟ.txt', prefix), prefix).toBe(true);
    expect(namePrefixMatches('ΑΣΤΡΟ.txt', 'αστο')).toBe(false);
    expect(namePrefixMatches('ab', 'abc')).toBe(false);
    fs.writeFileSync(path.join(folder, 'Οδός.txt'), '');
    expect(await files.listOutside(folder, 'ΟΔΌΣ')).toEqual({ kind: 'folder', path: folder, entries: [{ name: 'Οδός.txt', kind: 'file', link: false }], truncated: false });
  });

  it('keeps the names that start with the prefix, case folded', async () => {
    expect(sorted(await files.listOutside(folder, 'A'))).toEqual({ kind: 'folder', path: folder, entries: [{ name: 'Ab.txt', kind: 'file', link: false }, { name: 'a.txt', kind: 'file', link: false }], truncated: false });
    expect(await files.listOutside(folder, 'zzz')).toEqual({ kind: 'folder', path: folder, entries: [], truncated: false });
  });

  it('skips a name that is no valid UTF-8 or holds a control character, and a FIFO, socket or device', async () => {
    withNames(folder, [[Buffer.from([0x62, 0xff]), 'file'], [Buffer.from('b\u0007.txt'), 'file'], [Buffer.from('bpipe'), 'fifo']]);
    expect(await files.listOutside(folder, 'b')).toEqual({ kind: 'folder', path: folder, entries: [{ name: 'b.txt', kind: 'file', link: false }], truncated: false });
  });

  // Windows' read types every entry, which then needs no lstat
  it.skipIf(process.platform === 'win32')('skips an entry gone between the read and its lstat, and lists the rest', async () => {
    const lstat = fs.promises.lstat.bind(fs.promises);
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      if (String(target) === path.join(folder, 'a.txt')) throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      return lstat(target, options);
    }) as typeof fs.promises.lstat);
    expect(await files.listOutside(folder, 'a')).toEqual({ kind: 'folder', path: folder, entries: [{ name: 'Ab.txt', kind: 'file', link: false }], truncated: false });
  });

  // opening a FIFO parks a libuv thread until a writer appears, so the scan never opens one
  it.skipIf(process.platform === 'win32')('skips a real FIFO', async () => {
    execFileSync('mkfifo', [path.join(folder, 'bpipe')]);
    expect(await files.listOutside(folder, 'b')).toEqual({ kind: 'folder', path: folder, entries: [{ name: 'b.txt', kind: 'file', link: false }], truncated: false });
  });

  it('refuses a UNC, device or relative path, a dot segment, NUL, and on Windows a reserved name, before any file system call', async () => {
    const calls = (['realpath', 'lstat', 'stat', 'readdir', 'readlink'] as const).map((name) => vi.spyOn(fs.promises, name));
    const windowsOnly = process.platform === 'win32' ? ['\\\\server\\share\\', '//server/share/', '\\\\?\\C:\\', '\\\\.\\pipe\\', 'C:docs', '\\docs', `${folder}\\CON\\`] : [];
    for (const target of [...windowsOnly, 'docs', `${folder}${path.sep}..${path.sep}`, `${folder}\0`]) expect(await files.listOutside(target, ''), target).toEqual({ kind: 'outside' });
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === 'win32')('asks a drive other than the system drive for its root first, and calls nothing else on it when it does not answer', async () => {
    const asked: string[] = [];
    const lstat = fs.promises.lstat.bind(fs.promises);
    // an offline mapped drive, whose calls hang for about 21 s
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      if (!String(target).startsWith('Q:')) return lstat(target, options);
      asked.push(String(target));
      return new Promise(() => undefined);
    }) as typeof fs.promises.lstat);
    const others = (['realpath', 'stat', 'readdir', 'readlink'] as const).map((name) => vi.spyOn(fs.promises, name));
    expect(await files.listOutside('Q:\\docs\\', '')).toEqual({ kind: 'missing' });
    await expect(files.resolveOutside('Q:\\docs\\a.txt')).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(asked).toEqual(['Q:\\']);
    for (const call of others) expect(call).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === 'win32')('asks a share\'s root before a realpath under it, and takes no realpath when it does not answer', async () => {
    const asked: string[] = [];
    const lstat = fs.promises.lstat.bind(fs.promises);
    // an offline share, whose calls hang for about 21 s
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      if (!String(target).startsWith('\\\\offline\\')) return lstat(target, options);
      asked.push(String(target));
      return new Promise(() => undefined);
    }) as typeof fs.promises.lstat);
    const realpath = vi.spyOn(fs.promises, 'realpath');
    await expect(files.realpath('\\\\offline\\share\\proj')).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    // asked once, or not at all while other hung checks fill the probe's cap
    expect(asked.filter((target) => target !== '\\\\offline\\share\\')).toEqual([]);
    expect(realpath).not.toHaveBeenCalled();
  });

  it('answers missing, notAFolder and denied', async () => {
    expect(await files.listOutside(path.join(folder, 'gone'), '')).toEqual({ kind: 'missing' });
    expect(await files.listOutside(path.join(folder, 'a.txt', 'below'), '')).toEqual({ kind: 'missing' });
    expect(await files.listOutside(path.join(folder, 'a.txt'), '')).toEqual({ kind: 'notAFolder' });
    vi.spyOn(fs.promises, 'readdir').mockRejectedValue(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }));
    expect(await files.listOutside(folder, '')).toEqual({ kind: 'denied' });
  });

  it('stops at 1,000 kept entries and marks the listing truncated', async () => {
    withNames(folder, Array.from({ length: 1005 }, (_, index) => [Buffer.from(`f${index}`), 'file'] as const));
    const listed = await files.listOutside(folder, 'f');
    expect(listed.kind === 'folder' && [listed.entries.length, listed.truncated]).toEqual([1000, true]);
    expect(await files.listOutside(folder, 'f100')).toMatchObject({ truncated: false });
  });

  it('stops after examining 50,000 names, however few it kept', async () => {
    withNames(folder, Array.from({ length: 50_001 }, (_, index) => [Buffer.from(`n${index}`), 'file'] as const));
    expect(await files.listOutside(folder, 'a')).toEqual({ kind: 'folder', path: folder, entries: [], truncated: true });
  });

  it('stops at its 2 s deadline', async () => {
    withNames(folder, Array.from({ length: 20 }, (_, index) => [Buffer.from(`d${index}`), 'file'] as const));
    const readdir = vi.mocked(fs.promises.readdir);
    // the clock passes the deadline once the folder was read and its first batch of entries typed
    let checks = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (!readdir.mock.calls.some(([target]) => String(target) === folder) || checks++ === 0 ? 0 : 2500));
    const listed = await files.listOutside(folder, '');
    expect(listed.kind === 'folder' && [listed.entries.length, listed.truncated]).toEqual([16, true]);
  });

  it.runIf(process.platform === 'win32')('skips a link to a share without a stat', async () => {
    const link = path.join(folder, 'share');
    fs.symlinkSync(path.join(folder, 'Sub'), link, 'junction');
    const readlink = fs.promises.readlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) => (String(file) === link ? '\\\\server\\share' : readlink(file))) as typeof fs.promises.readlink);
    const stat = vi.spyOn(fs.promises, 'stat');
    const realpath = vi.spyOn(fs.promises, 'realpath');
    expect(await files.listOutside(folder, 's')).toEqual({ kind: 'folder', path: folder, entries: [{ name: 'Sub', kind: 'dir', link: false }], truncated: false });
    for (const call of [...stat.mock.calls, ...realpath.mock.calls]) expect(String(call[0])).not.toBe(link);
  });
});

describe('files outside every project', () => {
  let folder: string;
  let file: string;

  beforeEach(() => {
    folder = path.join(root, 'docs');
    fs.mkdirSync(folder);
    file = path.join(folder, 'notes.md');
    fs.writeFileSync(file, '# Notes\n');
  });

  it('resolves a file or a folder to its realpath and answers missing for neither', async () => {
    expect(await files.resolveOutside(path.join(root, 'outside.txt'))).toEqual({ kind: 'file', path: path.join(root, 'outside.txt') });
    expect(await files.resolveOutside(path.join(root, 'proj'))).toEqual({ kind: 'folder', path: path.join(root, 'proj') });
    expect(await files.resolveOutside(path.join(root, 'gone.txt'))).toEqual({ kind: 'missing' });
    expect(await files.resolveOutside(path.join(root, 'outside.txt', 'below'))).toEqual({ kind: 'missing' });
    fs.symlinkSync(path.join(root, 'proj'), path.join(root, 'linked'), 'junction');
    expect(await files.resolveOutside(path.join(root, 'linked', 'src', 'a.ts'))).toEqual({ kind: 'file', path: path.join(project.fsPath, 'src', 'a.ts') });
  });

  it('refuses before any file system call, as a share for a UNC or device path, and as a name for NUL, a relative or dot segment path and on Windows a drive-relative or root-relative path, a stream or a reserved name', async () => {
    const calls = (['realpath', 'lstat', 'stat', 'open', 'readlink'] as const).map((name) => vi.spyOn(fs.promises, name));
    const share = process.platform === 'win32' ? ['\\\\server\\share\\a.md', '//server/share/a.md', '\\\\?\\C:\\a.md', '\\\\.\\pipe\\a.md'] : [];
    const name = [
      ...(process.platform === 'win32' ? ['C:a.md', '\\a.md', '/a.md', `${folder}\\CON.md`, `${file}:stream`, `${folder}\\x.md.`] : []),
      `${folder}${path.sep}.${path.sep}a.md`,
      `${folder}${path.sep}..${path.sep}docs${path.sep}notes.md`,
      'a.md',
      'docs/a.md',
      `${file}\0`,
    ];
    const cases = [...share.map((target) => [target, 'share'] as const), ...name.map((target) => [target, 'name'] as const)];
    for (const [target, reason] of cases) {
      expect(await files.resolveOutside(target), target).toEqual({ kind: 'outside', reason });
      expect(await files.readOutside(target), target).toEqual({ kind: 'outside' });
      expect(await files.readOutsideRange(target, 0, 1), target).toEqual({ ok: false, reason: 'outside' });
      await expect(files.writeOutside(target, Buffer.from('x')), target).rejects.toMatchObject({ refusal: 'outsideFile' });
    }
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('# Notes\n');
  });

  it('resolves, reads and writes a hard-linked file in place, keeping its inode, its other name and its mode', async () => {
    const hard = path.join(root, 'hard.md');
    fs.linkSync(file, hard);
    if (process.platform !== 'win32') fs.chmodSync(file, 0o640);
    const before = fs.statSync(file, { bigint: true });
    expect(await files.resolveOutside(file)).toEqual({ kind: 'file', path: file });
    expect(typeof (await files.writeOutside(file, Buffer.from('mine')))).toBe('number');
    const after = fs.statSync(file, { bigint: true });
    expect(after.ino).toBe(before.ino);
    if (process.platform !== 'win32') expect(after.mode & 0o777n).toBe(0o640n);
    expect(fs.readFileSync(hard, 'utf8')).toBe('mine');
    const read = await files.readOutside(hard);
    expect(read.kind === 'bytes' && read.bytes.toString('utf8')).toBe('mine');
  });

  it('reads and writes a file only while its path is still its realpath', async () => {
    const read = await files.readOutside(file);
    expect(read.kind === 'bytes' && read.bytes.toString('utf8')).toBe('# Notes\n');
    const other = path.join(folder, 'other.md');
    fs.writeFileSync(other, 'other');
    fs.rmSync(file);
    fs.symlinkSync(other, file, 'file');
    expect(await files.readOutside(file)).toEqual({ kind: 'outside' });
    await expect(files.writeOutside(file, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(fs.readFileSync(other, 'utf8')).toBe('other');
  });

  it.each([['a junction', 'junction' as const], ['a directory link', 'dir' as const]])('refuses a file once a folder on its path became %s, writing nothing where it leads', async (_name, type) => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'notes.md'), 'elsewhere');
    fs.renameSync(folder, path.join(root, 'docs-moved'));
    fs.symlinkSync(elsewhere, folder, type);
    expect(await files.readOutside(file)).toEqual({ kind: 'outside' });
    await expect(files.writeOutside(file, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(fs.readFileSync(path.join(elsewhere, 'notes.md'), 'utf8')).toBe('elsewhere');
    // a file gone from behind the link is never created there either
    fs.rmSync(path.join(elsewhere, 'notes.md'));
    await expect(files.writeOutside(file, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'docs-moved', 'notes.md'), 'utf8')).toBe('# Notes\n');
  });

  it('refuses a file another one replaced between the identity check and the open, and leaves the newcomer alone', async () => {
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target: fs.PathLike, flags?: string | number) => {
      if (flags === 'r+') {
        fs.writeFileSync(`${file}.new`, 'someone else');
        fs.renameSync(`${file}.new`, file);
      }
      return open(target, flags);
    }) as typeof fs.promises.open);
    await expect(files.writeOutside(file, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'replaced' });
    expect(fs.readFileSync(file, 'utf8')).toBe('someone else');
  });

  it('refuses a file replaced by a link that leads nowhere, creating nothing where it leads', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.rmSync(file);
    fs.symlinkSync(path.join(elsewhere, 'missing.md'), file, 'file');
    const open = vi.spyOn(fs.promises, 'open');
    await expect(files.writeOutside(file, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it('refuses a write whose path was swapped to a link, back, and to the link again around its checks', async () => {
    const elsewhere = path.join(root, 'elsewhere.md');
    fs.writeFileSync(elsewhere, 'elsewhere');
    const toLink = (): void => {
      fs.rmSync(file);
      fs.symlinkSync(elsewhere, file, 'file');
    };
    const stat = fs.promises.stat.bind(fs.promises);
    let swapped = false;
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      if (swapped || String(target) !== file || options?.bigint !== true) return stat(target, options);
      swapped = true;
      // the identity is the link's target, and the path is a plain file again for the realpath
      toLink();
      const linked = await stat(target, options);
      fs.rmSync(file);
      fs.writeFileSync(file, '# Notes\n');
      return linked;
    }) as typeof fs.promises.stat);
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target: fs.PathLike, flags?: string | number) => {
      if (flags === 'r+') toLink();
      return open(target, flags);
    }) as typeof fs.promises.open);
    await expect(files.writeOutside(file, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(swapped).toBe(true);
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('elsewhere');
  });

  it('answers missing for a file deleted before its identity stat', async () => {
    const stat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      if (String(target) === file && options?.bigint === true) fs.rmSync(file, { force: true });
      return stat(target, options);
    }) as typeof fs.promises.stat);
    expect(await files.readOutside(file)).toEqual({ kind: 'missing' });
  });

  describe('a read from the one handle its checks lead to', () => {
    // every handle an open returned, and whether it was closed
    let handles: Array<{ closed: boolean }>;
    // runs once, right before the read's open of file
    let beforeOpen: (() => void) | undefined;

    beforeEach(() => {
      handles = [];
      beforeOpen = undefined;
      const open = fs.promises.open.bind(fs.promises);
      vi.spyOn(fs.promises, 'open').mockImplementation((async (target: fs.PathLike, flags?: string | number) => {
        if (String(target) === file && flags === OPEN_READ_NONBLOCKING && beforeOpen) {
          const swap = beforeOpen;
          beforeOpen = undefined;
          swap();
        }
        const handle = await open(target, flags);
        const record = { closed: false };
        handles.push(record);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          record.closed = true;
          await close();
        };
        return handle;
      }) as typeof fs.promises.open);
    });

    const allClosed = (): boolean => handles.every((handle) => handle.closed);

    it('reads the file through the handle it checked, closing it', async () => {
      const read = await files.readOutside(file);
      expect(read.kind === 'bytes' && read.bytes.toString('utf8')).toBe('# Notes\n');
      expect(handles).toHaveLength(1);
      expect(allClosed()).toBe(true);
    });

    it('refuses a file another one replaced between its checks and the open, returning none of the newcomer\'s text', async () => {
      beforeOpen = () => {
        fs.writeFileSync(`${file}.new`, 'someone else');
        fs.renameSync(`${file}.new`, file);
      };
      expect(await files.readOutside(file)).toEqual({ kind: 'outside' });
      expect(handles).toHaveLength(1);
      expect(allClosed()).toBe(true);
    });

    it('refuses a path swapped to a link around its identity stat, back for the realpath, and to the link again for the open', async () => {
      const elsewhere = path.join(root, 'elsewhere.md');
      fs.writeFileSync(elsewhere, 'elsewhere');
      const toLink = (): void => {
        fs.rmSync(file);
        fs.symlinkSync(elsewhere, file, 'file');
      };
      const stat = fs.promises.stat.bind(fs.promises);
      let swapped = false;
      vi.spyOn(fs.promises, 'stat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
        if (swapped || String(target) !== file || options?.bigint !== true) return stat(target, options);
        swapped = true;
        toLink();
        const linked = await stat(target, options);
        fs.rmSync(file);
        fs.writeFileSync(file, '# Notes\n');
        return linked;
      }) as typeof fs.promises.stat);
      beforeOpen = toLink;
      expect(await files.readOutside(file)).toEqual({ kind: 'outside' });
      expect(swapped).toBe(true);
      expect(allClosed()).toBe(true);
    });

    it('opens no folder: a path that is no regular file answers before any open', async () => {
      expect(await files.readOutside(folder)).toEqual({ kind: 'notAFile', folder: true });
      expect(await files.readOutsideRange(folder, 0, 1)).toEqual({ ok: false, reason: 'notAFile', folder: true });
      expect(handles).toEqual([]);
    });

    it('reads a range through the handle it checked, which closes once its chunks end or are returned unread', async () => {
      const read = await files.readOutsideRange(file, 2, 3);
      expect(handles).toHaveLength(1);
      expect(await rangeOf(read)).toMatchObject({ text: 'Not' });
      expect(allClosed()).toBe(true);
      const probe = await files.readOutsideRange(file, 0, 0);
      if (!probe.ok) throw new Error(probe.reason);
      await probe.chunks[Symbol.asyncIterator]().return?.();
      expect(handles).toHaveLength(2);
      expect(allClosed()).toBe(true);
    });

    it('refuses a range of a file another one replaced between its checks and the open, closing the handle', async () => {
      beforeOpen = () => {
        fs.writeFileSync(`${file}.new`, 'someone else');
        fs.renameSync(`${file}.new`, file);
      };
      expect(await files.readOutsideRange(file, 0, 4)).toEqual({ ok: false, reason: 'outside' });
      expect(handles).toHaveLength(1);
      expect(allClosed()).toBe(true);
    });

    it('refuses a range of a path swapped to a link around its identity stat, back for the realpath, and to the link again for the open', async () => {
      const elsewhere = path.join(root, 'elsewhere.md');
      fs.writeFileSync(elsewhere, 'elsewhere');
      const toLink = (): void => {
        fs.rmSync(file);
        fs.symlinkSync(elsewhere, file, 'file');
      };
      const stat = fs.promises.stat.bind(fs.promises);
      let swapped = false;
      vi.spyOn(fs.promises, 'stat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
        if (swapped || String(target) !== file || options?.bigint !== true) return stat(target, options);
        swapped = true;
        toLink();
        const linked = await stat(target, options);
        fs.rmSync(file);
        fs.writeFileSync(file, '# Notes\n');
        return linked;
      }) as typeof fs.promises.stat);
      beforeOpen = toLink;
      expect(await files.readOutsideRange(file, 0, 4)).toEqual({ ok: false, reason: 'outside' });
      expect(swapped).toBe(true);
      expect(allClosed()).toBe(true);
    });

    // opening a FIFO parks a libuv thread until a writer appears
    it.skipIf(process.platform === 'win32')('reads a range of a FIFO as no file without opening it', async () => {
      const fifo = path.join(folder, 'pipe');
      execFileSync('mkfifo', [fifo]);
      expect(await files.readOutsideRange(fifo, 0, 1)).toEqual({ ok: false, reason: 'notAFile', folder: false });
      expect(handles).toEqual([]);
    });

    // opening a FIFO parks a libuv thread until a writer appears
    it.skipIf(process.platform === 'win32')('resolves a FIFO as other, and reads it as no file without opening it', async () => {
      const fifo = path.join(folder, 'pipe');
      execFileSync('mkfifo', [fifo]);
      expect(await files.resolveOutside(fifo)).toEqual({ kind: 'other', path: fifo });
      expect(await files.readOutside(fifo)).toEqual({ kind: 'notAFile', folder: false });
      expect(handles).toEqual([]);
    });
  });

  it('creates a missing file exclusively, only in a folder that resolves to itself, and never a folder', async () => {
    fs.rmSync(file);
    await files.writeOutside(file, Buffer.from('# Back\n'));
    expect(fs.readFileSync(file, 'utf8')).toBe('# Back\n');
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(folder, 'sub'), 'junction');
    await expect(files.writeOutside(path.join(folder, 'sub', 'new.md'), Buffer.from('x'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    await expect(files.writeOutside(path.join(folder, 'gone', 'new.md'), Buffer.from('x'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.existsSync(path.join(folder, 'gone'))).toBe(false);
  });

  describe('a ranged read', () => {
    it.each([
      [0, 0, 0, ''],
      [2, 3, 2, 'Not'],
      [6, 100, 6, 's\n'],
      [100, 4, 8, ''],
      [-3, 3, 5, 'es\n'],
      [-100, 4, 0, '# No'],
      [0, Number.MAX_SAFE_INTEGER, 0, '# Notes\n'],
    ])('reads %i bytes from %i clamped to the file, naming its realpath and size', async (offset, length, start, text) => {
      expect(await rangeOf(await files.readOutsideRange(file, offset, length))).toEqual({ size: 8, offset: start, length: text.length, resolvedPath: file, text });
    });

    it('refuses an offset or length that is no safe integer, or a negative length, before any file system call', async () => {
      const calls = (['realpath', 'lstat', 'stat', 'open'] as const).map((name) => vi.spyOn(fs.promises, name));
      for (const [offset, length] of [[0.5, 1], [0, -1], [0, 1.5], [Number.MAX_SAFE_INTEGER + 2, 1], [0, Number.POSITIVE_INFINITY], [Number.NaN, 1]] as const) {
        expect(await files.readOutsideRange(file, offset, length), `${offset} ${length}`).toEqual({ ok: false, reason: 'failed', code: 'EINVAL' });
      }
      for (const call of calls) expect(call).not.toHaveBeenCalled();
    });

    it('reads a range only while its path is still its realpath, never through a link or a folder that became one', async () => {
      const hard = path.join(root, 'hard.md');
      fs.linkSync(file, hard);
      expect(await rangeOf(await files.readOutsideRange(hard, 0, 3))).toMatchObject({ resolvedPath: hard, text: '# N' });
      const other = path.join(folder, 'other.md');
      fs.writeFileSync(other, 'other');
      const linked = path.join(folder, 'linked.md');
      fs.symlinkSync(other, linked, 'file');
      expect(await files.readOutsideRange(linked, 0, 3)).toEqual({ ok: false, reason: 'outside' });
      const elsewhere = path.join(root, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.writeFileSync(path.join(elsewhere, 'notes.md'), 'elsewhere');
      fs.renameSync(folder, path.join(root, 'docs-moved'));
      fs.symlinkSync(elsewhere, folder, 'junction');
      expect(await files.readOutsideRange(file, 0, 3)).toEqual({ ok: false, reason: 'outside' });
    });

    it('answers missing for a file that is gone and for a path below a file', async () => {
      expect(await files.readOutsideRange(path.join(folder, 'gone.mp4'), 0, 0)).toEqual({ ok: false, reason: 'missing' });
      expect(await files.readOutsideRange(path.join(file, 'below.mp4'), 0, 0)).toEqual({ ok: false, reason: 'missing' });
    });
  });
});

// a ranged read's answer, its chunks read to the end
async function rangeOf(read: Awaited<ReturnType<WorkspaceFileSystem['readOutsideRange']>>): Promise<{ size: number; offset: number; length: number; resolvedPath: string; text: string }> {
  if (!read.ok) throw new Error(`refused: ${read.reason}`);
  const parts: Buffer[] = [];
  for await (const chunk of read.chunks) parts.push(Buffer.from(chunk));
  return { size: read.size, offset: read.offset, length: read.length, resolvedPath: read.resolvedPath, text: Buffer.concat(parts).toString('utf8') };
}

describe.runIf(process.platform === 'win32')('a drive path whose realpath is a share (win32)', () => {
  it('resolves as share with that realpath and the entry\'s kind, naming the share to no other call, and reads as outside', async () => {
    const file = path.join(root, 'outside.txt');
    const share = '\\\\server\\share\\outside.txt';
    // root stands for a mapped drive: the file's realpath is the share's
    const realpath = fs.promises.realpath.bind(fs.promises);
    vi.spyOn(fs.promises, 'realpath').mockImplementation((async (named: fs.PathLike) => (folderKey(String(named)) === folderKey(file) ? share : realpath(named))) as typeof fs.promises.realpath);
    const named: string[] = [];
    for (const name of ['stat', 'lstat', 'open', 'readlink'] as const) {
      const original = (fs.promises[name] as (...args: unknown[]) => Promise<unknown>).bind(fs.promises);
      vi.spyOn(fs.promises, name).mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
        named.push(String(target));
        return original(target, ...rest);
      }) as never);
    }
    expect(await files.resolveOutside(file)).toEqual({ kind: 'share', path: share, entry: 'file' });
    expect(await files.readOutside(file)).toEqual({ kind: 'outside' });
    expect(await files.readOutsideRange(file, 0, 0)).toEqual({ ok: false, reason: 'outside' });
    expect(named.filter((target) => /^[\\/]{2}/.test(target))).toEqual([]);
  });
});

describe.runIf(process.platform === 'win32')('files outside every project behind links to UNC and device paths (win32)', () => {
  // folderKey of a link -> what readlink answers for it; a realpath or stat at or under such a link, or of a UNC or device
  // path, is recorded and throws instead of reaching the network
  let fakeTargets: Map<string, string>;
  let followed: string[];

  beforeEach(() => {
    fakeTargets = new Map();
    followed = [];
    const follows = (file: string): boolean => /^[\\/]{2}/.test(file) || [...fakeTargets.keys()].some((link) => folderKey(file).startsWith(link));
    const readlink = fs.promises.readlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) => fakeTargets.get(folderKey(String(file))) ?? readlink(file)) as typeof fs.promises.readlink);
    const realpath = fs.promises.realpath.bind(fs.promises);
    vi.spyOn(fs.promises, 'realpath').mockImplementation((async (file: fs.PathLike) => {
      if (follows(String(file))) {
        followed.push(String(file));
        throw new Error(`followed ${String(file)}`);
      }
      return realpath(file);
    }) as typeof fs.promises.realpath);
    const stat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (file: fs.PathLike, options?: fs.StatOptions) => {
      if (follows(String(file))) {
        followed.push(String(file));
        throw new Error(`followed ${String(file)}`);
      }
      return stat(file, options);
    }) as typeof fs.promises.stat);
  });

  it.each([['\\\\server\\share'], ['\\\\?\\UNC\\server\\share'], ['\\\\.\\pipe\\x'], ['\\??\\UNC\\server\\share'], ['D:x']])('refuses a path through a link to %j as a share, without following it', async (target) => {
    const folder = path.join(root, 'docs');
    fs.mkdirSync(path.join(root, 'real'), { recursive: true });
    fs.mkdirSync(folder, { recursive: true });
    // a real junction, which lstat sees as a link and which needs no privilege, whose readlink answers target
    const link = path.join(folder, 'share');
    fs.symlinkSync(path.join(root, 'real'), link, 'junction');
    fakeTargets.set(folderKey(link), target);
    const named = path.join(link, 'a.md');
    expect(await files.resolveOutside(named)).toEqual({ kind: 'outside', reason: 'share' });
    expect(await files.readOutside(named)).toEqual({ kind: 'outside' });
    expect(await files.readOutsideRange(named, 0, 0)).toEqual({ ok: false, reason: 'outside' });
    await expect(files.writeOutside(named, Buffer.from('x'))).rejects.toMatchObject({ refusal: 'outsideFile' });
    expect(followed).toEqual([]);
  });
});

describe('the session store\'s files', () => {
  // the host's ~/.damocles/pi/agent/sessions/<dir>, as the engine of files' damoclesHome lays it out
  let sessions: string;
  let chat: string;
  let subagent: string;
  let member: string;
  let teamLog: string;

  const put = (target: string, text: string): string => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    return target;
  };
  const flagOf = (read: Awaited<ReturnType<WorkspaceFileSystem['read']>> | { readonly kind: 'outside' }): unknown => ('sessionFile' in read ? read.sessionFile : undefined);

  beforeEach(() => {
    sessions = path.join(root, 'home', '.damocles', 'pi', 'agent', 'sessions', '--work--');
    chat = put(path.join(sessions, '2026-11-04T10-00-00-000Z_s1.jsonl'), 'chat\n');
    subagent = put(path.join(sessions, 's1', 'subagents', '2026-11-04T10-00-00-000Z_agent-1.jsonl'), 'agent\n');
    member = put(path.join(sessions, 's1', 'teams', 't1', 'members', '2026-11-04T10-00-00-000Z_dev.a1.jsonl'), 'member\n');
    teamLog = put(path.join(sessions, 's1', 'teams', 't1.jsonl'), 'team\n');
  });

  it('reads a chat, subagent or team member file outside every project as a session file, a missing one too, and refuses to write any of them', async () => {
    for (const file of [chat, subagent, member]) {
      expect(flagOf(await files.readOutside(file)), file).toBe(true);
      await expect(files.writeOutside(file, Buffer.from('mine')), file).rejects.toMatchObject({ refusal: 'sessionFile' });
    }
    const missing = path.join(sessions, '2026-11-04T11-00-00-000Z_s2.jsonl');
    expect(await files.readOutside(missing)).toEqual({ kind: 'missing', sessionFile: true });
    await expect(files.writeOutside(missing, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    expect([fs.readFileSync(chat, 'utf8'), fs.readFileSync(subagent, 'utf8'), fs.readFileSync(member, 'utf8'), fs.existsSync(missing)]).toEqual(['chat\n', 'agent\n', 'member\n', false]);
  });

  it('flags and refuses every other file of the store too: a team log, a file pi does not name', async () => {
    const notes = put(path.join(sessions, 'notes.jsonl'), 'notes\n');
    for (const file of [teamLog, notes]) {
      expect(flagOf(await files.readOutside(file)), file).toBe(true);
      await expect(files.writeOutside(file, Buffer.from('mine')), file).rejects.toMatchObject({ refusal: 'sessionFile' });
    }
    expect([fs.readFileSync(teamLog, 'utf8'), fs.readFileSync(notes, 'utf8')]).toEqual(['team\n', 'notes\n']);
  });

  it('refuses a ranged read of any file of the store or the leases, of this home or another by the guarded folders\' names, before it opens one', async () => {
    const otherHome = path.join(root, 'other', '.damocles');
    const foreignChat = put(path.join(otherHome, 'pi', 'agent', 'sessions', '--work--', 'clip.mp4'), 'chat\n');
    const lease = put(path.join(root, 'home', '.damocles', 'locks', 'sessions', 's1.lock'), 'lease\n');
    const media = put(path.join(sessions, 'clip.mp4'), 'not media\n');
    const open = vi.spyOn(fs.promises, 'open');
    for (const file of [chat, subagent, teamLog, media, foreignChat, lease]) {
      expect(await files.readOutsideRange(file, 0, 4), file).toEqual({ ok: false, reason: 'sessionFile' });
    }
    expect(open).not.toHaveBeenCalled();
    const elsewhere = put(path.join(root, 'other', 'pi', 'agent', 'sessions', '--work--', 'clip.mp4'), 'clip\n');
    expect(await rangeOf(await files.readOutsideRange(elsewhere, 0, 4))).toMatchObject({ text: 'clip' });
  });

  it('reads and writes a file of a folder named like a store outside any .damocles folder as an ordinary one', async () => {
    const elsewhere = put(path.join(root, 'other', 'pi', 'agent', 'sessions', '--work--', '2026-11-04T10-00-00-000Z_s1.jsonl'), 'other\n');
    expect(flagOf(await files.readOutside(elsewhere))).toBeUndefined();
    expect(typeof (await files.writeOutside(elsewhere, Buffer.from('mine')))).toBe('number');
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('mine');
  });

  it('flags and refuses a session file or lease of another home by the guarded folders\' names, and of this home\'s lease folder by its path', async () => {
    // a home not named .damocles, so only its exact paths guard it
    const plainHome = path.join(root, 'dhome');
    const plain = createFileSystem({ watchers: createFakePlatform().fileWatchers, trash: async () => undefined, damoclesHome: plainHome, log: () => undefined });
    const otherHome = path.join(root, 'other', process.platform === 'win32' ? '.DAMOCLES' : '.damocles');
    const foreignChat = put(path.join(otherHome, 'pi', 'agent', 'sessions', '--work--', '2026-11-04T10-00-00-000Z_s1.jsonl'), 'chat\n');
    const foreignLease = put(path.join(otherHome, 'locks', 'sessions', 's1.lock'), 'lease\n');
    const ownLease = put(path.join(plainHome, 'locks', 'sessions', 's1.lock'), 'lease\n');
    for (const file of [foreignChat, foreignLease, ownLease]) {
      expect(flagOf(await plain.readOutside(file)), file).toBe(true);
      expect(flagOf(await plain.read(file)), file).toBe(true);
      await expect(plain.writeOutside(file, Buffer.from('mine')), file).rejects.toMatchObject({ refusal: 'sessionFile' });
    }
    const other: Project = { key: folderKey(path.join(root, 'other')), fsPath: path.join(root, 'other'), name: 'other' };
    const relative = path.relative(other.fsPath, foreignChat).split(path.sep).join('/');
    await expect(plain.writeInPlace(other, { path: foreignChat, projectKey: other.key, relativePath: relative }, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    expect([fs.readFileSync(foreignChat, 'utf8'), fs.readFileSync(foreignLease, 'utf8'), fs.readFileSync(ownLease, 'utf8')]).toEqual(['chat\n', 'lease\n', 'lease\n']);
    const ordinary = put(path.join(root, 'other', 'notes.txt'), 'notes\n');
    expect(flagOf(await plain.readOutside(ordinary))).toBeUndefined();
    expect(typeof (await plain.writeOutside(ordinary, Buffer.from('mine')))).toBe('number');
  });

  it.skipIf(process.platform === 'win32')('flags and refuses a Windows home\'s session file a WSL drive mount reaches, by its 8.3 alias', async () => {
    const mount = path.join(root, 'mnt', 'c');
    const chatThere = put(path.join(mount, 'Users', 'me', 'DAMOCL~1', 'pi', 'agent', 'sessions', '--work--', '2026-11-04T10-00-00-000Z_s1.jsonl'), 'chat\n');
    expect(flagOf(await files.readOutside(chatThere))).toBeUndefined();
    storeHost.override = { platform: 'linux', env: {}, home: '/home/u', drives: [{ mountPoint: mount, prefix: [] }] };
    try {
      expect(flagOf(await files.readOutside(chatThere))).toBe(true);
      await expect(files.writeOutside(chatThere, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    } finally {
      storeHost.override = undefined;
    }
    expect(fs.readFileSync(chatThere, 'utf8')).toBe('chat\n');
  });

  it('flags a project file and refuses its in-place write by its canonical path, in a project of ~/.damocles or one a link leads into the session folder', async () => {
    const home: Project = { key: folderKey(path.join(root, 'home', '.damocles')), fsPath: path.join(root, 'home', '.damocles'), name: '.damocles' };
    const relative = 'pi/agent/sessions/--work--/2026-11-04T10-00-00-000Z_s1.jsonl';
    const confined = await files.confineExisting(home, relative, 'throughLinks');
    expect(confined).toEqual({ ok: true, path: chat });
    expect(flagOf(await files.read(chat))).toBe(true);
    await expect(files.writeInPlace(home, { path: chat, projectKey: home.key, relativePath: relative }, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    await expect(files.writeInPlace(home, { path: path.join(sessions, '2026-11-04T11-00-00-000Z_s2.jsonl'), projectKey: home.key, relativePath: 'pi/agent/sessions/--work--/2026-11-04T11-00-00-000Z_s2.jsonl' }, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });

    const linked = path.join(root, 'linked-sessions');
    fs.symlinkSync(sessions, linked, 'junction');
    const viaLink: Project = { key: folderKey(linked), fsPath: linked, name: 'linked-sessions' };
    const reached = await files.confineExisting(viaLink, path.basename(chat), 'throughLinks');
    expect(reached).toEqual({ ok: true, path: chat });
    expect(flagOf(await files.read(path.join(linked, path.basename(chat))))).toBe(true);
    await expect(files.writeInPlace(viaLink, { path: chat, projectKey: viaLink.key, relativePath: path.basename(chat) }, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });

    expect(flagOf(await files.read(teamLog))).toBe(true);
    await expect(files.writeInPlace(home, { path: teamLog, projectKey: home.key, relativePath: 'pi/agent/sessions/--work--/s1/teams/t1.jsonl' }, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    const settings = put(path.join(root, 'home', '.damocles', 'settings.json'), '{}');
    await files.writeInPlace(home, { path: settings, projectKey: home.key, relativePath: 'settings.json' }, Buffer.from('mine'));
    expect([fs.readFileSync(chat, 'utf8'), fs.readFileSync(teamLog, 'utf8'), fs.readFileSync(settings, 'utf8')]).toEqual(['chat\n', 'team\n', 'mine']);
  });

  it('flags a session file through a link to the home that holds it, the session root being canonical too', async () => {
    const realHome = path.join(root, 'dotfiles', 'damocles');
    fs.mkdirSync(path.dirname(realHome), { recursive: true });
    fs.renameSync(path.join(root, 'home', '.damocles'), realHome);
    fs.symlinkSync(realHome, path.join(root, 'home', '.damocles'), 'junction');
    const real = path.join(realHome, 'pi', 'agent', 'sessions', '--work--', path.basename(chat));
    expect(flagOf(await files.readOutside(real))).toBe(true);
    await expect(files.writeOutside(real, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    expect(fs.readFileSync(real, 'utf8')).toBe('chat\n');
  });

  it('refuses a session file reached through an inner link of an ordinary project, a new one too, and makes no folder for it', async () => {
    const store = path.dirname(sessions);
    fs.symlinkSync(store, path.join(project.fsPath, 'store'), 'junction');
    const name = path.basename(chat);
    await expect(files.writeInPlace(project, { path: chat, projectKey: project.key, relativePath: `store/--work--/${name}` }, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    const fresh = path.join(store, '--new--', '2026-11-04T12-00-00-000Z_s3.jsonl');
    await expect(files.writeInPlace(project, { path: fresh, projectKey: project.key, relativePath: `store/--new--/${path.basename(fresh)}` }, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    expect([fs.readFileSync(chat, 'utf8'), fs.existsSync(path.join(store, '--new--'))]).toEqual(['chat\n', false]);
  });

  describe('Files actions', () => {
    const REFUSED = { ok: false, reason: 'sessionFile' };
    const MTIME = Date.UTC(2026, 10, 4);
    let store: string;
    let trashed: string[];
    let guarded: WorkspaceFileSystem;

    async function* bytes(text: string): AsyncGenerator<Uint8Array> {
      yield Buffer.from(text);
    }
    const identityOf = async (relativePath: string, of: Project = project) => {
      const entry = await files.entry(of, relativePath);
      if (!entry.ok) throw new Error(`${relativePath} did not confine: ${entry.reason}`);
      return entry;
    };
    // every name under the store with its text, so a test sees that nothing changed
    const snapshot = (): string[] => fs.readdirSync(store, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
      const at = path.join(store, name);
      return fs.statSync(at).isFile() ? `${name}: ${fs.readFileSync(at, 'utf8')}` : name;
    });

    beforeEach(() => {
      store = path.dirname(sessions);
      trashed = [];
      guarded = createFileSystem({ watchers: createFakePlatform().fileWatchers, trash: async (target) => { trashed.push(target); }, damoclesHome: path.join(root, 'home', '.damocles'), log: () => undefined });
      fs.symlinkSync(store, path.join(project.fsPath, 'store'), 'junction');
      fs.writeFileSync(path.join(project.fsPath, 'src', 'b.jsonl'), 'evil\n');
      fs.mkdirSync(path.join(sessions, 'empty'));
    });

    it('refuses each action on an entry inside the store or a destination there, through an inner link, and changes nothing on disk', async () => {
      const before = snapshot();
      const name = path.basename(chat);
      const inStore = `store/--work--/${name}`;
      const entry = await identityOf(inStore);
      expect(await files.deleteEntry(project, inStore, entry.identity)).toEqual(REFUSED);
      expect(await files.deleteEntry(project, 'store/--work--', (await identityOf('store/--work--')).identity)).toEqual(REFUSED);
      expect(await files.renameEntry(project, inStore, 'renamed.jsonl')).toEqual(REFUSED);
      expect(await files.createEntry(project, 'store/--work--', 'new.txt', 'file')).toEqual(REFUSED);
      expect(await files.createEntry(project, 'store', '--newdir--', 'dir')).toEqual(REFUSED);
      await expect(guarded.trash(entry.path)).rejects.toMatchObject({ refusal: 'sessionFile' });
      expect(trashed).toEqual([]);
      expect(await files.copy(project, 'src/b.jsonl', project, 'store/--work--', name, true)).toEqual(REFUSED);
      expect(await files.move(project, 'src/b.jsonl', project, 'store/--work--', name, true)).toEqual(REFUSED);
      expect(await files.move(project, inStore, project, 'src', name, false)).toEqual(REFUSED);
      expect(await files.receiveFile(project, 'store/--work--', name, bytes('x'), { mode: 0o644, mtimeMs: MTIME, replace: true, size: 1 })).toEqual(REFUSED);
      expect(await files.receiveFile(project, 'store/--work--', 'other.jsonl', bytes('x'), { mode: 0o644, mtimeMs: MTIME, replace: false, size: 1 })).toEqual(REFUSED);
      expect(await files.makeFolder(project, 'store/--work--', 'made')).toEqual(REFUSED);
      expect(await files.removeFolder(project, 'store/--work--/empty', (await identityOf('store/--work--/empty')).identity)).toEqual(REFUSED);
      expect(snapshot()).toEqual(before);
      expect(fs.readFileSync(path.join(project.fsPath, 'src', 'b.jsonl'), 'utf8')).toBe('evil\n');
    });

    it('opens no exclusive create at a dangling link into the store, which Windows would follow into it', async (ctx) => {
      const ghost = path.join(sessions, '2026-11-04T12-00-00-000Z_s4.jsonl');
      try {
        fs.symlinkSync(ghost, path.join(project.fsPath, 'src', 'ghost.jsonl'), 'file');
      } catch (err) {
        // a Windows account without the symlink privilege makes no file link
        if ((err as NodeJS.ErrnoException).code === 'EPERM') ctx.skip();
        throw err;
      }
      const open = vi.spyOn(fs.promises, 'open');
      expect(await files.createEntry(project, 'src', 'ghost.jsonl', 'file')).toEqual({ ok: false, reason: 'exists' });
      expect(await files.receiveFile(project, 'src', 'ghost.jsonl', bytes('x'), { mode: 0o644, mtimeMs: MTIME, replace: false, size: 1 })).toEqual({ ok: false, reason: 'exists' });
      expect(open.mock.calls.filter(([target]) => path.basename(String(target)) === 'ghost.jsonl')).toEqual([]);
      expect(fs.existsSync(ghost)).toBe(false);
    });

    it('lets through the link itself, an ordinary file beside it, a copy out of the store and a folder named like the store elsewhere', async () => {
      const before = snapshot();
      expect(await files.copy(project, `store/--work--/${path.basename(chat)}`, project, 'src', 'copied.jsonl', false)).toEqual({ ok: true });
      expect(await files.renameEntry(project, 'src/a.ts', 'c.ts')).toEqual({ ok: true });
      expect(await files.deleteEntry(project, 'src/c.ts', (await identityOf('src/c.ts')).identity)).toEqual({ ok: true });
      fs.mkdirSync(path.join(project.fsPath, 'pi', 'agent', 'sessions'), { recursive: true });
      expect(await files.deleteEntry(project, 'pi', (await identityOf('pi')).identity)).toEqual({ ok: true });
      expect(await files.renameEntry(project, 'store', 'store-2')).toEqual({ ok: true });
      await guarded.trash((await identityOf('store-2')).path);
      expect(trashed).toEqual([path.join(project.fsPath, 'store-2')]);
      expect(await files.deleteEntry(project, 'store-2', (await identityOf('store-2')).identity)).toEqual({ ok: true });
      expect(snapshot()).toEqual(before);
      expect(fs.readFileSync(path.join(project.fsPath, 'src', 'copied.jsonl'), 'utf8')).toBe('chat\n');
    });

    it('refuses deleting, renaming, trashing or moving a folder that holds the store, through a link to ~/.damocles or to the home above it', async () => {
      const before = snapshot();
      fs.symlinkSync(path.join(root, 'home', '.damocles'), path.join(project.fsPath, 'dam'), 'junction');
      fs.symlinkSync(path.join(root, 'home'), path.join(project.fsPath, 'home'), 'junction');
      fs.writeFileSync(path.join(root, 'home', '.damocles', 'settings.json'), '{}');
      for (const holder of ['dam/pi', 'dam/pi/agent', 'home/.damocles']) {
        const entry = await identityOf(holder);
        expect(await files.deleteEntry(project, holder, entry.identity), holder).toEqual(REFUSED);
        expect(await files.renameEntry(project, holder, 'moved'), holder).toEqual(REFUSED);
        expect(await files.move(project, holder, project, 'src', 'moved', false), holder).toEqual(REFUSED);
        await expect(guarded.trash(entry.path), holder).rejects.toMatchObject({ refusal: 'sessionFile' });
      }
      expect(trashed).toEqual([]);
      expect(await files.deleteEntry(project, 'dam/settings.json', (await identityOf('dam/settings.json')).identity)).toEqual({ ok: true });
      expect(snapshot()).toEqual(before);
    });

    it('refuses removing the link the engine reaches its home through, which would cut its path to the store', async () => {
      const realHome = path.join(root, 'dotfiles', 'damocles');
      fs.mkdirSync(path.dirname(realHome), { recursive: true });
      fs.renameSync(path.join(root, 'home', '.damocles'), realHome);
      fs.symlinkSync(realHome, path.join(root, 'home', '.damocles'), 'junction');
      const home: Project = { key: folderKey(path.join(root, 'home')), fsPath: path.join(root, 'home'), name: 'home' };
      const entry = await identityOf('.damocles', home);
      expect(await files.deleteEntry(home, '.damocles', entry.identity)).toEqual(REFUSED);
      expect(await files.renameEntry(home, '.damocles', 'old-damocles')).toEqual(REFUSED);
      await expect(guarded.trash(entry.path)).rejects.toMatchObject({ refusal: 'sessionFile' });
      // the link's short (8.3) name is the same link
      if (process.platform === 'win32') {
        const short = path.basename(spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${path.join(root, 'home', '.damocles')}") do @echo %~sI"`], { encoding: 'utf8', windowsVerbatimArguments: true }).stdout.trim());
        if (short !== '.damocles') expect(await files.deleteEntry(home, short, (await identityOf(short, home)).identity), short).toEqual(REFUSED);
      }
      expect([fs.lstatSync(path.join(root, 'home', '.damocles')).isSymbolicLink(), fs.readFileSync(path.join(realHome, 'pi', 'agent', 'sessions', '--work--', path.basename(chat)), 'utf8')]).toEqual([true, 'chat\n']);
    });
  });

  it.runIf(process.platform === 'win32')('flags and refuses a session file named in another case', async () => {
    const upper = chat.toUpperCase();
    expect(flagOf(await files.readOutside(upper))).toBe(true);
    await expect(files.writeOutside(upper, Buffer.from('mine'))).rejects.toMatchObject({ refusal: 'sessionFile' });
    expect(fs.readFileSync(chat, 'utf8')).toBe('chat\n');
  });
});
