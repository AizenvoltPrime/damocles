import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePlatform } from '../../../../__mocks__/fake-platform';
import type { Project } from '../../../local-services/confine';
import type { FilesTransferProgress, FilesTransferStartResult } from '../../../preload/shell-channels';
import { createFileSystem } from '../../../workspace/file-system';
import type { CheckedQuestion } from '../../message-dialog';
import { FileTransferService, type FileTransferDeps, type TransferFiles, type TransferRequest, type TransferSource } from '../file-transfer';

// A transfer's own items however they are reached: through a link, a second name, or another system's path to the same file.

const posix = process.platform !== 'win32';
const ENDED: readonly string[] = ['done', 'failed', 'cancelled'];
let root: string;
// where the distro's own file system lies on this disk
let distroRoot: string;

// a folder link that needs no privilege on Windows
const linkFolder = (target: string, link: string): void => fs.symlinkSync(target, link, posix ? 'dir' : 'junction');

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// every entry under dir, a file with its text
function tree(dir: string, prefix = ''): string[] {
  return fs.readdirSync(dir).sort().flatMap((name) => {
    const at = path.join(dir, name);
    return fs.lstatSync(at).isDirectory() ? [`${prefix}${name}/`, ...tree(at, `${prefix}${name}/`)] : [`${prefix}${name}=${fs.lstatSync(at).isFile() ? fs.readFileSync(at, 'utf8') : 'link'}`];
  });
}

const isProject = (value: unknown): value is Project => typeof value === 'object' && value !== null && 'fsPath' in value;

// A host's files as its paths name them: toDisk is where a named folder lies here, toNamed the way back.
function filesAs(toDisk: (named: string) => string, toNamed: (onDisk: string) => string): TransferFiles {
  const real = createFileSystem({ watchers: createFakePlatform().fileWatchers, trash: async () => undefined, damoclesHome: path.join(root, 'home'), log: () => undefined });
  const onDisk = (value: unknown): unknown => (isProject(value) ? { ...value, fsPath: toDisk(value.fsPath) } : value);
  const mapped = Object.fromEntries(Object.entries(real).map(([name, method]) => [name, (...args: unknown[]) => (method as (...given: unknown[]) => unknown)(...args.map(onDisk))])) as unknown as typeof real;
  return {
    ...mapped,
    confineExisting: async (...args) => {
      const confined = await mapped.confineExisting(...args);
      return confined.ok ? { ...confined, path: toNamed(confined.path) } : confined;
    },
  };
}

const same = (folder: string): string => folder;
// no path of a real distro is ever opened: Ubuntu's share is distroRoot, any other's a folder that is not there
const localFiles = (): TransferFiles => filesAs((named) => {
  const wsl = /^\\\\wsl(?:\$|\.localhost)\\([^\\]+)(?:\\(.*))?$/i.exec(named);
  return wsl ? path.join(wsl[1]!.toLowerCase() === 'ubuntu' ? distroRoot : path.join(root, 'missing'), wsl[2] ?? '') : named;
}, same);
// the distro's own files, and this computer's drives under /mnt
const distroFiles = (): TransferFiles => filesAs((named) => {
  const drive = /^\/mnt\/([a-z])(\/.*)?$/.exec(named);
  return drive ? path.win32.normalize(`${drive[1]!.toUpperCase()}:${drive[2] ?? '/'}`) : path.join(distroRoot, ...named.split('/'));
}, (onDisk) => {
  const relative = path.relative(distroRoot, onDisk);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) return `/${relative.split(path.sep).join('/')}`;
  return `/mnt/${onDisk[0]!.toLowerCase()}${onDisk.slice(2).split(path.sep).join('/')}`;
});

interface Listed extends Project {
  readonly authority: string;
  readonly os?: NodeJS.Platform;
  readonly wslDistro?: string;
  readonly files?: TransferFiles;
}

interface Asked {
  readonly message: string;
  readonly detail: string | undefined;
  readonly actions: readonly string[];
}

// answers each question with the action of the next label, and refuses one it was not told to expect
function transfers(projects: readonly Listed[], answers: string[] = [], local: TransferFiles = localFiles(), wslWindowsPaths: FileTransferDeps['wslWindowsPaths'] = async () => new Map()) {
  const progress: FilesTransferProgress[] = [];
  const asked: Asked[] = [];
  const notices: string[] = [];
  const byKey = (key: string): Listed => projects.find((candidate) => candidate.key === key)!;
  const service = new FileTransferService({
    projects: () => projects,
    filesOf: (key) => byKey(key).files ?? local,
    target: (key) => {
      const { authority, wslDistro } = byKey(key);
      return { os: byKey(key).os ?? process.platform, ...(authority !== 'local' ? { host: authority } : {}), ...(wslDistro !== undefined ? { wslDistro } : {}) };
    },
    authorityOf: (key) => byKey(key).authority,
    transfers: () => true,
    local,
    platform: process.platform,
    wslWindowsPaths,
    askChecked: async (question: CheckedQuestion) => {
      asked.push({ message: question.message, detail: question.detail, actions: question.actions });
      const label = answers.shift();
      if (label === undefined) throw new Error(`unexpected question: ${question.message}`);
      const action = question.actions.indexOf(label);
      if (action < 0) throw new Error(`${question.message} offers ${question.actions.join(', ')}, not ${label}`);
      return { action, checked: false };
    },
    notify: async (_severity, message) => {
      notices.push(message);
      return undefined;
    },
    showDetails: async () => undefined,
    renameInProject: async (_key, _from, renameOnDisk) => renameOnDisk(),
    progress: (update) => progress.push(update),
    changed: () => undefined,
    revealDownload: async () => undefined,
    t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
    log: () => undefined,
  });
  const run = async (request: TransferRequest): Promise<FilesTransferStartResult> => {
    const started = await service.start(request);
    if (started.ok) await vi.waitFor(() => expect(progress.some((update) => update.transferId === started.transferId && ENDED.includes(update.state))).toBe(true));
    return started;
  };
  return { run, asked, notices, progress };
}

const REFUSED = { ok: false, reason: 'refused' };
const KEEP_OR_SKIP = ['Keep both', 'Skip'];

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-own-items-')));
  distroRoot = path.join(root, 'distro');
  fs.mkdirSync(distroRoot);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('on one computer', () => {
  let dir: string;
  let project: Listed;
  const from = (...relativePaths: string[]): TransferSource[] => relativePaths.map((relativePath) => ({ kind: 'project', projectKey: 'app', relativePath }));
  const into = (relativeDir: string) => ({ kind: 'project', projectKey: 'app', relativeDir }) as const;

  beforeEach(() => {
    dir = path.join(root, 'app');
    project = { key: 'app', fsPath: dir, name: 'app', authority: 'local' };
    write(path.join(dir, 'a', 'x'), 'a');
    write(path.join(dir, 'c', 'x'), 'c');
    linkFolder(path.join(dir, 'c'), path.join(dir, 'link'));
  });

  it.each([
    ['a source', ['a/x', 'link/x'], 'c'],
    ['the target folder', ['a/x', 'c/x'], 'link'],
  ] as const)('never replaces an item of its own when %s is reached through a link', async (_what, sources, relativeDir) => {
    const { run, asked } = transfers([project], ['Keep both', 'Skip']);
    expect(await run({ op: 'copy', sources: from(...sources), destination: into(relativeDir) })).toMatchObject({ ok: true });
    expect(asked.map((question) => question.actions)).toEqual([KEEP_OR_SKIP, KEEP_OR_SKIP]);
    expect(asked[0]).toMatchObject({ message: `'x' in '${relativeDir}' is taken by another item you are copying`, detail: `'a/x' can't replace '${relativeDir}/x'. Keep both, or skip 'a/x'.` });
    expect(tree(path.join(dir, 'c'))).toEqual(['x=c', 'x copy=a']);
  });

  it('counts a second name of a file as that file', async () => {
    fs.mkdirSync(path.join(dir, 'other'));
    fs.linkSync(path.join(dir, 'c', 'x'), path.join(dir, 'other', 'y'));
    const { run, asked } = transfers([project], ['Skip']);
    await run({ op: 'move', sources: from('a/x', 'other/y'), destination: into('c') });
    expect(asked).toEqual([{ message: '\'x\' in \'c\' is taken by another item you are moving', detail: '\'a/x\' can\'t replace \'c/x\'. Keep both, or skip \'a/x\'.', actions: KEEP_OR_SKIP }]);
    expect(tree(path.join(dir, 'c'))).toEqual(['x=c', 'y=c']);
  });

  it('never replaces a file inside a folder it moves when that folder is reached through a link', async () => {
    write(path.join(dir, 'b', 'lib', 'y'), 'b');
    write(path.join(dir, 'c', 'lib', 'y'), 'c');
    const { run, asked } = transfers([project], ['Skip', 'Skip']);
    await run({ op: 'move', sources: from('b/lib', 'link/lib'), destination: into('c') });
    expect(asked.map((question) => [question.message, question.actions])).toEqual([
      ['\'y\' in \'lib\' is taken by another item you are moving', KEEP_OR_SKIP],
      ['\'lib\' in \'c\' is taken by another item you are moving', KEEP_OR_SKIP],
    ]);
    expect([tree(path.join(dir, 'b')), tree(path.join(dir, 'c'))]).toEqual([['lib/', 'lib/y=b'], ['lib/', 'lib/y=c', 'x=c']]);
  });

  it('never merges a folder into itself through a link, and leaves its empty folders on Skip', async () => {
    write(path.join(dir, 'c', 'lib', 'y'), 'y');
    fs.mkdirSync(path.join(dir, 'c', 'lib', 'empty'));
    for (const [source, relativeDir] of [['link/lib', 'c'], ['c/lib', 'link']] as const) {
      const { run, asked } = transfers([project], ['Skip']);
      await run({ op: 'move', sources: from(source), destination: into(relativeDir) });
      expect(asked).toEqual([{ message: `'lib' already exists in '${relativeDir}'`, detail: 'Keep both, or skip the one you are moving.', actions: KEEP_OR_SKIP }]);
      expect(tree(path.join(dir, 'c'))).toEqual(['lib/', 'lib/empty/', 'lib/y=y', 'x=c']);
    }
  });

  it.each(['copy', 'move'] as const)('refuses to %s a folder into itself or a folder inside it through a link, before any question', async (op) => {
    write(path.join(dir, 'c', 'lib', 'deep', 'c', 'x'), 'deep');
    linkFolder(path.join(dir, 'c', 'lib', 'deep'), path.join(dir, 'inside'));
    const before = tree(path.join(dir, 'c'));
    for (const relativeDir of ['link', 'inside']) {
      const { run, asked, notices, progress } = transfers([project]);
      expect(await run({ op, sources: from('a/x', 'c'), destination: into(relativeDir) }), relativeDir).toEqual(REFUSED);
      expect([asked, notices]).toEqual([[], [`Damocles can't ${op} 'c' into itself.`]]);
      expect(progress.at(-1)).toMatchObject({ state: 'failed' });
    }
    expect([tree(path.join(dir, 'a')), tree(path.join(dir, 'c'))]).toEqual([['x=a'], before]);
  });

  it('still copies a link into the folder it leads to, and replaces a file it did not take', async () => {
    write(path.join(dir, 'b', 'x'), 'b');
    const { run, asked, notices } = transfers([project], ['Replace']);
    await run({ op: 'copy', sources: from('b/x'), destination: into('link') });
    expect([asked.map((question) => question.actions), tree(path.join(dir, 'c'))]).toEqual([[['Replace', 'Keep both', 'Skip']], ['x=b']]);
    expect(await run({ op: 'copy', sources: from('link'), destination: into('c') })).toMatchObject({ ok: true });
    expect(notices).not.toContain('Damocles can\'t copy \'link\' into itself.');
  });

  it('compares real paths with a server that tells no identity', async () => {
    const files = localFiles();
    const older: TransferFiles = {
      ...files,
      clashes: async (...args) => {
        const found = await files.clashes(...args);
        return found.ok ? { ok: true, clashes: found.clashes.map((clash) => clash && { name: clash.name, kind: clash.kind }) } : found;
      },
    };
    const distro: Listed = { ...project, authority: 'wsl+Ubuntu', wslDistro: 'Ubuntu', files: older };
    const { run, asked } = transfers([distro], ['Keep both', 'Skip']);
    await run({ op: 'copy', sources: from('a/x', 'link/x'), destination: into('c') });
    expect(asked.map((question) => question.actions)).toEqual([KEEP_OR_SKIP, KEEP_OR_SKIP]);
    expect(await run({ op: 'copy', sources: from('c'), destination: into('link') })).toEqual(REFUSED);
  });

  it('never compares the identities of two hosts', async () => {
    // both hosts answer from one disk, so equal identities say nothing
    const other: Listed = { ...project, key: 'other', authority: 'ssh+two', files: localFiles() };
    const { run, asked } = transfers([{ ...project, authority: 'ssh+one', files: localFiles() }, other], ['Replace', 'Skip']);
    await run({ op: 'copy', sources: from('a/x', 'c/x'), destination: { kind: 'project', projectKey: 'other', relativeDir: 'c' } });
    expect(asked[0]!.actions).toEqual(['Replace', 'Keep both', 'Skip']);
  });
});

describe.runIf(!posix)('a WSL distro\'s files reached from this computer', () => {
  let app: string;
  let distro: Listed;
  const inDistro = (relativeDir: string) => ({ kind: 'project', projectKey: distro.key, relativeDir }) as const;
  const dropped = (...paths: string[]): TransferSource[] => paths.map((file) => ({ kind: 'local', path: file }));

  beforeEach(() => {
    app = path.join(distroRoot, 'srv', 'app');
    distro = { key: 'wsl+Ubuntu|/srv/app', fsPath: '/srv/app', name: 'app', authority: 'wsl+Ubuntu', os: 'linux', wslDistro: 'Ubuntu', files: distroFiles() };
    write(path.join(app, 'a', 'x'), 'a');
    write(path.join(app, 'c', 'x'), 'c');
    linkFolder(path.join(app, 'c'), path.join(app, 'link'));
  });

  it.each([
    ['\\\\wsl.localhost\\Ubuntu', 'c'],
    ['\\\\wsl$\\ubuntu', 'c'],
    ['\\\\wsl.localhost\\Ubuntu', 'link'],
  ])('never replaces an item of its own dropped as %s\\srv\\app\\%s, and copies on the distro', async (share, folder) => {
    const local = localFiles();
    const readFile = vi.spyOn(local, 'readFile');
    const { run, asked } = transfers([distro], ['Keep both', 'Skip'], local);
    const [first, second] = [`${share}\\srv\\app\\a\\x`, `${share}\\srv\\app\\${folder}\\x`];
    await run({ op: 'copy', sources: dropped(first, second), destination: inDistro('c') });
    expect(asked[0]).toEqual({ message: '\'x\' in \'c\' is taken by another item you are copying', detail: `'${first}' can't replace 'c/x'. Keep both, or skip '${first}'.`, actions: KEEP_OR_SKIP });
    expect(asked[1]!.actions).toEqual(KEEP_OR_SKIP);
    expect(tree(path.join(app, 'c'))).toEqual(['x=c', 'x copy=a']);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('refuses a folder dropped into itself', async () => {
    const { run, notices } = transfers([distro]);
    expect(await run({ op: 'copy', sources: dropped('\\\\wsl.localhost\\Ubuntu\\srv\\app\\c'), destination: inDistro('link') })).toEqual(REFUSED);
    expect(notices).toEqual(['Damocles can\'t copy \'c\' into itself.']);
  });

  it('asks the distro for a name Windows cannot hold as the distro spells it, and leaves a source of another distro to this computer', async () => {
    const local = localFiles();
    const gone = (): never => { throw new Error('gone'); };
    const here = vi.spyOn(local, 'walk').mockImplementation(gone);
    const there = vi.spyOn(distro.files!, 'walk').mockImplementation(gone);
    const { run } = transfers([distro], [], local);
    const walked = (walk: typeof here): string[][] => walk.mock.calls.map(([project, relativePath]) => [project.fsPath, relativePath]);
    await run({ op: 'copy', sources: dropped('\\\\wsl.localhost\\Debian\\srv\\app\\a\\x', '\\\\wsl.localhost\\Ubuntu\\srv\\app\\a\uf03ab\\10\uf03a30'), destination: inDistro('c') });
    expect(walked(here)).toEqual([['\\\\wsl.localhost\\Debian\\srv\\app\\a', 'x']]);
    expect(walked(there)).toEqual([['/srv/app/a:b', '10:30']]);
  });

  it('keeps a project of this computer whose target folder has a name Windows cannot hold on this computer', async () => {
    const share: Listed = { key: 'share', fsPath: '\\\\wsl.localhost\\Ubuntu\\srv\\app', name: 'app', authority: 'local' };
    write(path.join(app, 'c\uf03ad', 'x'), 'old');
    const { run, asked } = transfers([distro, share], ['Skip']);
    await run({ op: 'copy', sources: [{ kind: 'project', projectKey: distro.key, relativePath: 'a/x' }], destination: { kind: 'project', projectKey: 'share', relativeDir: 'c\uf03ad' } });
    expect(asked).toHaveLength(1);
    expect(tree(path.join(app, 'c\uf03ad'))).toEqual(['x=old']);
  });

  it('knows its own items in a project of this computer that holds the distro\'s folder', async () => {
    const share: Listed = { key: 'share', fsPath: '\\\\wsl.localhost\\Ubuntu\\srv\\app', name: 'app', authority: 'local' };
    write(path.join(app, 'c', 'lib', 'y'), 'y');
    fs.mkdirSync(path.join(app, 'c', 'lib', 'empty'));
    const before = tree(path.join(app, 'c'));
    for (const [source, target] of [['share', 'distro'], ['distro', 'share']] as const) {
      const keys = { share: 'share', distro: distro.key };
      const { run, asked } = transfers([distro, share], ['Skip', 'Skip', 'Skip']);
      await run({ op: 'move', sources: ['a/x', 'c/x', 'c/lib'].map((relativePath) => ({ kind: 'project', projectKey: keys[source], relativePath })), destination: { kind: 'project', projectKey: keys[target], relativeDir: 'c' } });
      expect(asked.map((question) => question.actions), source).toEqual([KEEP_OR_SKIP, KEEP_OR_SKIP, KEEP_OR_SKIP]);
      expect(tree(path.join(app, 'c')), source).toEqual(before);
    }
  });

  it('knows \\\\wsl$ and \\\\wsl.localhost as one share where the share gives no file ids', async () => {
    const files = localFiles();
    const none = { dev: 0n, ino: 0n, birthtimeNs: 0n };
    const local: TransferFiles = {
      ...files,
      confineExisting: async () => ({ ok: false, reason: 'failed' }),
      async *walk(...args) {
        for await (const page of files.walk(...args)) yield page.map((entry) => ({ ...entry, identity: none }));
      },
      clashes: async (...args) => {
        const found = await files.clashes(...args);
        return found.ok ? { ok: true, clashes: found.clashes.map((clash) => clash && { ...clash, identity: none }), folder: none } : found;
      },
    };
    const share: Listed = { key: 'share', fsPath: '\\\\wsl$\\Ubuntu\\srv\\app', name: 'app', authority: 'local' };
    const { run, asked } = transfers([share], ['Keep both', 'Skip'], local);
    await run({ op: 'copy', sources: dropped('\\\\wsl.localhost\\ubuntu\\srv\\app\\a\\x', '\\\\wsl.localhost\\ubuntu\\srv\\app\\c\\x'), destination: { kind: 'project', projectKey: 'share', relativeDir: 'c' } });
    expect(asked.map((question) => question.actions)).toEqual([KEEP_OR_SKIP, KEEP_OR_SKIP]);
    // no id is no identity, so another folder of the target is not taken for the source
    write(path.join(app, 'b', 'lib', 'y'), 'b');
    write(path.join(app, 'c', 'lib', 'y'), 'c');
    const merging = transfers([share], ['Replace'], local);
    await merging.run({ op: 'copy', sources: dropped('\\\\wsl.localhost\\ubuntu\\srv\\app\\b\\lib'), destination: { kind: 'project', projectKey: 'share', relativeDir: 'c' } });
    expect(fs.readFileSync(path.join(app, 'c', 'lib', 'y'), 'utf8')).toBe('b');
  });

  it('knows its own items in a folder a download picked, and names that folder as picked', async () => {
    const picked = '\\\\wsl.localhost\\Ubuntu\\srv\\app\\c';
    const { run, asked, notices } = transfers([distro], ['Keep both', 'Skip']);
    await run({ op: 'download', sources: ['a/x', 'c/x'].map((relativePath) => ({ kind: 'project', projectKey: distro.key, relativePath })), destination: { kind: 'download', folder: picked } });
    expect(asked[0]).toEqual({ message: `'x' in '${picked}' is taken by another item you are downloading`, detail: `'a/x' can't replace '${picked}\\x'. Keep both, or skip 'a/x'.`, actions: KEEP_OR_SKIP });
    expect(tree(path.join(app, 'c'))).toEqual(['x=c', 'x copy=a']);
    expect(notices).toEqual([`Downloaded 1 of 2 items to ${picked}. 1 skipped`]);
  });
});

describe.runIf(!posix)('a drive of this computer that a WSL distro mounts', () => {
  let dir: string;
  let here: Listed;
  let mounted: Listed;

  beforeEach(() => {
    dir = path.join(root, 'app');
    const fsPath = `/mnt/${dir[0]!.toLowerCase()}${dir.slice(2).split('\\').join('/')}`;
    here = { key: 'here', fsPath: dir, name: 'app', authority: 'local' };
    mounted = { key: `wsl+Ubuntu|${fsPath}`, fsPath, name: 'app', authority: 'wsl+Ubuntu', os: 'linux', wslDistro: 'Ubuntu', files: distroFiles() };
    write(path.join(dir, 'a', 'x'), 'a');
    write(path.join(dir, 'c', 'x'), 'c');
    write(path.join(dir, 'c', 'lib', 'y'), 'y');
    fs.mkdirSync(path.join(dir, 'c', 'lib', 'empty'));
    linkFolder(path.join(dir, 'c'), path.join(dir, 'link'));
  });

  it.each([['c', 'c'], ['link', 'c'], ['c', 'link']])('never replaces an item of its own dropped from %s of the drive into %s of the mount', async (folder, relativeDir) => {
    const { run, asked } = transfers([mounted], ['Keep both', 'Skip']);
    await run({ op: 'copy', sources: ['a', folder].map((name) => ({ kind: 'local', path: path.join(dir, name, 'x') })), destination: { kind: 'project', projectKey: mounted.key, relativeDir } });
    expect(asked.map((question) => question.actions)).toEqual([KEEP_OR_SKIP, KEEP_OR_SKIP]);
    expect(tree(path.join(dir, 'c'))).toEqual(['lib/', 'lib/empty/', 'lib/y=y', 'x=c', 'x copy=a']);
  });

  it('knows a folder of the drive that the distro mounts anywhere, and refuses to copy it into itself there', async () => {
    const files = filesAs((named) => path.join(dir, ...named.split('/').slice(2)), (onDisk) => ['/work', ...path.relative(dir, onDisk).split(path.sep)].filter(Boolean).join('/'));
    const work: Listed = { ...mounted, key: 'wsl+Ubuntu|/work', fsPath: '/work', files };
    const asks = vi.fn(async (_distro: string, folders: readonly string[]) => new Map(folders.map((folder) => [folder, path.win32.join(dir, folder.slice('/work'.length))])));
    const sources = ['a', 'c'].map((name) => ({ kind: 'local' as const, path: path.join(dir, name, 'x') }));
    const { run, asked, notices } = transfers([work], ['Keep both', 'Skip'], undefined, asks);
    await run({ op: 'copy', sources, destination: { kind: 'project', projectKey: work.key, relativeDir: 'c' } });
    expect(asked.map((question) => question.actions)).toEqual([KEEP_OR_SKIP, KEEP_OR_SKIP]);
    expect(asks.mock.calls).toEqual([['Ubuntu', ['/work/c']]]);
    expect(await run({ op: 'copy', sources: [{ kind: 'local', path: dir }], destination: { kind: 'project', projectKey: work.key, relativeDir: 'c' } })).toEqual(REFUSED);
    expect(notices.at(-1)).toBe('Damocles can\'t copy \'app\' into itself.');
  });

  it('settles though the host names its folder by a path that is not absolute', async () => {
    const files = mounted.files!;
    const odd: Listed = { ...mounted, files: { ...files, confineExisting: async (...args) => {
      const confined = await files.confineExisting(...args);
      return confined.ok ? { ...confined, path: 'work/c' } : confined;
    } } };
    const { run, asked } = transfers([odd], ['Keep both']);
    expect(await run({ op: 'copy', sources: [{ kind: 'local', path: path.join(dir, 'a', 'x') }], destination: { kind: 'project', projectKey: odd.key, relativeDir: 'c' } })).toMatchObject({ ok: true });
    expect(asked).toHaveLength(1);
  });

  it('still replaces a file below a /mnt/<letter> the distro keeps for itself, and asks nothing of a transfer inside one distro', async () => {
    const asks = vi.fn(async (_distro: string, folders: readonly string[]) => new Map(folders.map((folder) => [folder, undefined] as const)));
    const { run, asked } = transfers([mounted], ['Replace', 'Skip', 'Keep both'], undefined, asks);
    await run({ op: 'copy', sources: ['a', 'c'].map((name) => ({ kind: 'local', path: path.join(dir, name, 'x') })), destination: { kind: 'project', projectKey: mounted.key, relativeDir: 'c' } });
    expect(asked[0]!.actions).toEqual(['Replace', 'Keep both', 'Skip']);
    expect(asks).toHaveBeenCalledTimes(1);
    await run({ op: 'copy', sources: [{ kind: 'project', projectKey: mounted.key, relativePath: 'a/x' }], destination: { kind: 'project', projectKey: mounted.key, relativeDir: 'c' } });
    expect(asks).toHaveBeenCalledTimes(1);
  });

  it('never merges a folder into itself between a project of the drive and one of the mount, nor moves one into itself', async () => {
    const before = tree(path.join(dir, 'c'));
    for (const [source, target] of [['here', mounted.key], [mounted.key, 'here']] as const) {
      const { run, asked, notices } = transfers([here, mounted], ['Skip']);
      await run({ op: 'move', sources: [{ kind: 'project', projectKey: source, relativePath: 'c/lib' }], destination: { kind: 'project', projectKey: target, relativeDir: 'c' } });
      expect(asked.map((question) => question.actions), source).toEqual([KEEP_OR_SKIP]);
      expect(await run({ op: 'move', sources: [{ kind: 'project', projectKey: source, relativePath: 'c' }], destination: { kind: 'project', projectKey: target, relativeDir: 'link/lib' } }), source).toEqual(REFUSED);
      expect(notices.at(-1)).toBe('Damocles can\'t move \'c\' into itself.');
      expect(tree(path.join(dir, 'c')), source).toEqual(before);
    }
  });
});
