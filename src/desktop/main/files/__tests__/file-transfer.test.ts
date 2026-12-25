import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePlatform } from '../../../../__mocks__/fake-platform';
import type { Project } from '../../../local-services/confine';
import type { FilesChanged, FilesMutationResult, FilesTransferProgress } from '../../../preload/shell-channels';
import { createFileSystem } from '../../../workspace/file-system';
import { isPartName, type TransferEntry, type TransferResult } from '../../../workspace/transfer-ops';
import type { CheckedQuestion } from '../../message-dialog';
import { TransfersUnsupportedError } from '../../workspace/remote-workspace';
import { NotConnectedError } from '../../workspace/workspaces';
import { CLASHES_CHUNK_NAMES, FileTransferService, linkStaysInside, type FileTransferDeps, type TransferFiles, type TransferRequest } from '../file-transfer';

const posix = process.platform !== 'win32';
let root: string;
let projects: Project[];
let hosts: Map<string, TransferFiles>;
let offline: Set<string>;
let answers: Array<{ action: number | undefined; checked: boolean }>;
let questions: CheckedQuestion[];
let notices: Array<{ severity: string; message: string; actions: readonly string[] }>;
let progress: FilesTransferProgress[];
let renames: Array<[string, string]>;
let service: FileTransferService;

// projects: local (this computer), prod-1 and prod-2, each on its own folder
const LOCAL = 'local-project';
const PROD1 = 'ssh+one|/srv/app';
const PROD2 = 'ssh+two|/srv/app';

function filesFor(): TransferFiles {
  return createFileSystem({ watchers: createFakePlatform().fileWatchers, trash: async () => undefined, damoclesHome: path.join(root, 'home'), log: () => undefined });
}

function deps(overrides: Partial<FileTransferDeps> = {}): FileTransferDeps {
  return {
    projects: () => projects,
    filesOf: (projectKey) => {
      if (offline.has(projectKey)) throw new NotConnectedError(`${projectKey} is not connected.`);
      return hosts.get(projectKey)!;
    },
    target: (projectKey) => (projectKey === LOCAL ? { os: process.platform } : { os: process.platform, host: projectKey === PROD1 ? 'prod-1' : 'prod-2' }),
    authorityOf: (projectKey) => (projectKey === LOCAL ? 'local' : projectKey.split('|')[0]!),
    transfers: () => true,
    local: hosts.get(LOCAL)!,
    platform: process.platform,
    wslWindowsPaths: async () => new Map(),
    askChecked: async (question) => {
      questions.push(question);
      const answer = answers.shift();
      if (!answer) throw new Error(`unexpected question: ${question.message}`);
      return answer;
    },
    notify: async (severity, message, actions) => {
      notices.push({ severity, message, actions });
      return undefined;
    },
    showDetails: async () => undefined,
    renameInProject: async (projectKey, from, renameOnDisk): Promise<FilesMutationResult> => {
      renames.push([projectKey, from]);
      return renameOnDisk();
    },
    progress: (update) => progress.push(update),
    changed: () => undefined,
    revealDownload: async () => undefined,
    t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
    log: () => undefined,
    ...overrides,
  };
}

const dirOf = (projectKey: string): string => projects.find((project) => project.key === projectKey)!.fsPath;
const at = (projectKey: string, relative: string): string => path.join(dirOf(projectKey), ...relative.split('/'));
const write = (projectKey: string, relative: string, text: string): void => {
  fs.mkdirSync(path.dirname(at(projectKey, relative)), { recursive: true });
  fs.writeFileSync(at(projectKey, relative), text);
};
const read = (projectKey: string, relative: string): string => fs.readFileSync(at(projectKey, relative), 'utf8');

// resolves once the transfer reached an end state
async function settled(transferId: number): Promise<FilesTransferProgress> {
  await vi.waitFor(() => expect(progress.some((update) => update.transferId === transferId && ['done', 'failed', 'cancelled'].includes(update.state))).toBe(true));
  return progress.filter((update) => update.transferId === transferId).at(-1)!;
}

async function run(request: Parameters<FileTransferService['start']>[0]): Promise<FilesTransferProgress> {
  const started = await service.start(request);
  if (!started.ok) throw new Error(`refused: ${started.reason}`);
  return settled(started.transferId);
}

const REPLACE = { action: 0, checked: false };
const KEEP_BOTH = { action: 1, checked: false };
const SKIP = { action: 2, checked: false };

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-file-transfer-')));
  projects = [LOCAL, PROD1, PROD2].map((key, index) => {
    const fsPath = path.join(root, `p${index}`);
    fs.mkdirSync(path.join(fsPath, 'src'), { recursive: true });
    return { key, fsPath, name: `p${index}` };
  });
  hosts = new Map(projects.map((project) => [project.key, filesFor()]));
  offline = new Set();
  answers = [];
  questions = [];
  notices = [];
  progress = [];
  renames = [];
  service = new FileTransferService(deps());
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('conflicts', () => {
  beforeEach(() => {
    write(LOCAL, 'in/app.ts', 'new app');
    write(LOCAL, 'in/lib.ts', 'new lib');
    write(PROD1, 'src/app.ts', 'old app');
    write(PROD1, 'src/lib.ts', 'old lib');
  });
  const copyIn = (...names: string[]) => run({ op: 'copy', sources: names.map((name) => ({ kind: 'local' as const, path: at(LOCAL, `in/${name}`) })), destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });

  it('asks Replace, Keep both or Skip for each clash, and applies each answer', async () => {
    answers.push(REPLACE, SKIP);
    expect(await copyIn('app.ts', 'lib.ts')).toMatchObject({ state: 'done', filesTotal: 1 });
    expect(questions.map((question) => [question.message, question.actions, question.checkbox.label])).toEqual([
      ['\'app.ts\' already exists in \'src\'', ['Replace', 'Keep both', 'Skip'], 'Apply to all remaining conflicts'],
      ['\'lib.ts\' already exists in \'src\'', ['Replace', 'Keep both', 'Skip'], 'Apply to all remaining conflicts'],
    ]);
    expect(read(PROD1, 'src/app.ts')).toBe('new app');
    expect(read(PROD1, 'src/lib.ts')).toBe('old lib');
    expect(notices.at(-1)).toMatchObject({ message: 'Copied 1 of 2 items to prod-1. 1 skipped', actions: ['Show details'] });
  });

  it('keeps both as name copy, then name copy 2', async () => {
    answers.push(KEEP_BOTH, KEEP_BOTH);
    await copyIn('app.ts');
    await copyIn('app.ts');
    expect(read(PROD1, 'src/app copy.ts')).toBe('new app');
    expect(read(PROD1, 'src/app copy 2.ts')).toBe('new app');
    expect(read(PROD1, 'src/app.ts')).toBe('old app');
  });

  it('answers every remaining clash with Apply to all', async () => {
    answers.push({ action: 0, checked: true });
    await copyIn('app.ts', 'lib.ts');
    expect(questions).toHaveLength(1);
    expect(read(PROD1, 'src/app.ts')).toBe('new app');
    expect(read(PROD1, 'src/lib.ts')).toBe('new lib');
    answers.push({ action: 2, checked: true });
    write(LOCAL, 'in/app.ts', 'newer app');
    write(LOCAL, 'in/lib.ts', 'newer lib');
    await copyIn('app.ts', 'lib.ts');
    expect(questions).toHaveLength(2);
    expect(read(PROD1, 'src/app.ts')).toBe('new app');
    answers.push({ action: 1, checked: true });
    await copyIn('app.ts', 'lib.ts');
    expect(questions).toHaveLength(3);
    expect(fs.readdirSync(at(PROD1, 'src')).sort()).toEqual(['app copy.ts', 'app.ts', 'lib copy.ts', 'lib.ts']);
  });

  it('copies nothing when the question is cancelled', async () => {
    answers.push({ action: undefined, checked: false });
    expect(await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/app.ts') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } })).toEqual({ ok: false, reason: 'cancelled' });
    expect(read(PROD1, 'src/app.ts')).toBe('old app');
    expect(progress.map((update) => update.state)).toEqual(['preparing', 'cancelled']);
  });

  it('merges a folder clash and asks only about its files', async () => {
    write(LOCAL, 'src/app.ts', 'new app');
    write(LOCAL, 'src/deep/fresh.ts', 'fresh');
    answers.push(REPLACE);
    await run({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'src') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: '' } });
    expect(questions.map((question) => question.message)).toEqual(['\'app.ts\' already exists in \'src\'']);
    expect(read(PROD1, 'src/app.ts')).toBe('new app');
    expect(read(PROD1, 'src/lib.ts')).toBe('old lib');
    expect(read(PROD1, 'src/deep/fresh.ts')).toBe('fresh');
  });

  it.each([['copy', 'copying'], ['move', 'moving'], ['download', 'downloading']] as const)('names what the user did in every form of the question of a %s', async (op, doing) => {
    write(PROD1, 'src/folder', 'a file');
    for (const name of ['app.ts', 'folder/kept.ts', 'twin.ts']) write(LOCAL, `out/${name}`, 'old');
    for (const name of ['one/twin.ts', 'two/twin.ts']) write(PROD1, name, name);
    fs.rmSync(at(LOCAL, 'out/twin.ts'));
    answers.push(SKIP, { action: 1, checked: false }, { action: 1, checked: false });
    await run({
      op,
      sources: ['src/app.ts', 'src/folder', 'one/twin.ts', 'two/twin.ts'].map((relativePath) => ({ kind: 'project' as const, projectKey: PROD1, relativePath })),
      destination: op === 'download' ? { kind: 'download', folder: at(LOCAL, 'out') } : { kind: 'project', projectKey: LOCAL, relativeDir: 'out' },
    });
    const folder = op === 'download' ? at(LOCAL, 'out') : 'out';
    expect(questions.map((question) => [question.message, question.detail, question.actions])).toEqual([
      [`'app.ts' already exists in '${folder}'`, `Replace it with the one you are ${doing}, keep both, or skip it.`, ['Replace', 'Keep both', 'Skip']],
      [`'folder' already exists in '${folder}'`, `Keep both, or skip the one you are ${doing}.`, ['Keep both', 'Skip']],
      [`'twin.ts' in '${folder}' is taken by another item you are ${doing}`, '\'two/twin.ts\' can\'t replace \'one/twin.ts\'. Keep both, or skip \'two/twin.ts\'.', ['Keep both', 'Skip']],
    ]);
  });

  it('offers only Keep both and Skip when a file meets a folder', async () => {
    fs.mkdirSync(at(PROD1, 'src/thing'));
    write(LOCAL, 'in/thing', 'a file');
    answers.push({ action: 0, checked: false });
    await copyIn('thing');
    expect(questions[0]!.actions).toEqual(['Keep both', 'Skip']);
    expect(read(PROD1, 'src/thing copy')).toBe('a file');
  });

  it('keeps both without asking for a copy into the folder it came from', async () => {
    await run({ op: 'copy', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src/app.ts' }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' }, keepBothWithItself: true });
    expect(questions).toEqual([]);
    expect(read(PROD1, 'src/app copy.ts')).toBe('old app');
  });
});

describe('an item of a transfer never replaces another of its items', () => {
  const inLocal = (op: 'copy' | 'move', relativeDir: string, relativePaths: readonly string[], extra: Partial<TransferRequest> = {}) => run({
    op,
    sources: relativePaths.map((relativePath) => ({ kind: 'project' as const, projectKey: LOCAL, relativePath })),
    destination: { kind: 'project', projectKey: LOCAL, relativeDir },
    ...extra,
  });
  // the answers of a question that offers no Replace
  const KEEP = { action: 0, checked: false };
  const LEAVE = { action: 1, checked: false };
  const asked = () => questions.map((question) => [question.message, question.detail, question.actions]);

  it('asks Keep both or Skip, naming both sources, when two moved files share a name in an empty folder', async () => {
    write(LOCAL, 'src/index.ts', 'src');
    write(LOCAL, 'test/index.ts', 'test');
    fs.mkdirSync(at(LOCAL, 'old'));
    answers.push(KEEP);
    await inLocal('move', 'old', ['src/index.ts', 'test/index.ts']);
    expect(questions).toEqual([{
      severity: 'warning',
      message: '\'index.ts\' in \'old\' is taken by another item you are moving',
      detail: '\'test/index.ts\' can\'t replace \'src/index.ts\'. Keep both, or skip \'test/index.ts\'.',
      actions: ['Keep both', 'Skip'],
      cancelLabel: 'Cancel',
      defaultAction: 0,
      checkbox: { label: 'Apply to all remaining conflicts', checked: false },
    }]);
    expect([read(LOCAL, 'old/index.ts'), read(LOCAL, 'old/index copy.ts')]).toEqual(['src', 'test']);
  });

  it('asks about the second of two moved files although Replace answers every other clash, and Skip leaves it at its source', async () => {
    write(LOCAL, 'a/x.ts', 'a');
    write(LOCAL, 'b/x.ts', 'b');
    write(LOCAL, 'c/x.ts', 'old');
    answers.push({ action: 0, checked: true }, LEAVE);
    await inLocal('move', 'c', ['a/x.ts', 'b/x.ts']);
    expect(asked()).toEqual([
      ['\'x.ts\' already exists in \'c\'', 'Replace it with the one you are moving, keep both, or skip it.', ['Replace', 'Keep both', 'Skip']],
      ['\'x.ts\' in \'c\' is taken by another item you are moving', '\'b/x.ts\' can\'t replace \'a/x.ts\'. Keep both, or skip \'b/x.ts\'.', ['Keep both', 'Skip']],
    ]);
    expect([read(LOCAL, 'c/x.ts'), read(LOCAL, 'b/x.ts'), fs.readdirSync(at(LOCAL, 'c'))]).toEqual(['a', 'b', ['x.ts']]);
  });

  it('keeps Replace for all beside Keep both for all, each for the clashes it was asked about', async () => {
    for (const name of ['x.ts', 'y.ts']) for (const dir of ['a', 'b', 'c']) write(LOCAL, `${dir}/${name}`, `${dir} ${name}`);
    answers.push({ action: 0, checked: true }, { action: 0, checked: true });
    await inLocal('move', 'c', ['a/x.ts', 'b/x.ts', 'a/y.ts', 'b/y.ts']);
    expect(questions.map((question) => question.actions)).toEqual([['Replace', 'Keep both', 'Skip'], ['Keep both', 'Skip']]);
    expect(['x.ts', 'x copy.ts', 'y.ts', 'y copy.ts'].map((name) => read(LOCAL, `c/${name}`))).toEqual(['a x.ts', 'b x.ts', 'a y.ts', 'b y.ts']);
  });

  it('answers a later clash with a file of the folder by a Skip for all, the only answer given', async () => {
    for (const relativePath of ['a/x.ts', 'b/x.ts', 'a/z.ts', 'c/z.ts']) write(LOCAL, relativePath, relativePath);
    answers.push({ action: 1, checked: true });
    await inLocal('move', 'c', ['a/x.ts', 'b/x.ts', 'a/z.ts']);
    expect(questions).toHaveLength(1);
    expect([read(LOCAL, 'c/x.ts'), read(LOCAL, 'c/z.ts'), read(LOCAL, 'a/z.ts')]).toEqual(['a/x.ts', 'c/z.ts', 'a/z.ts']);
  });

  it('counts names that differ only in case as one on a Windows target', async () => {
    service = new FileTransferService(deps({ target: (projectKey) => (projectKey === LOCAL ? { os: 'win32' } : { os: 'linux', host: 'prod-1' }), platform: 'win32' }));
    write(PROD1, 'src/A.txt', 'upper');
    write(PROD1, 'test/a.txt', 'lower');
    fs.mkdirSync(at(LOCAL, 'old'));
    answers.push(KEEP);
    await run({ op: 'move', sources: ['src/A.txt', 'test/a.txt'].map((relativePath) => ({ kind: 'project' as const, projectKey: PROD1, relativePath })), destination: { kind: 'project', projectKey: LOCAL, relativeDir: 'old' } });
    expect(asked()).toEqual([['\'a.txt\' in \'old\' is taken by another item you are moving', '\'test/a.txt\' can\'t replace \'src/A.txt\'. Keep both, or skip \'test/a.txt\'.', ['Keep both', 'Skip']]]);
    expect([read(LOCAL, 'old/A.txt'), read(LOCAL, 'old/a copy.txt')]).toEqual(['upper', 'lower']);
  });

  it('never replaces a file of the target folder that the same copy still reads', async () => {
    write(LOCAL, 'b/x.txt', 'b');
    write(LOCAL, 'c/x.txt', 'c');
    answers.push(KEEP);
    await inLocal('copy', 'c', ['b/x.txt', 'c/x.txt'], { keepBothWithItself: true });
    expect(asked()).toEqual([['\'x.txt\' in \'c\' is taken by another item you are copying', '\'b/x.txt\' can\'t replace \'c/x.txt\'. Keep both, or skip \'b/x.txt\'.', ['Keep both', 'Skip']]]);
    expect(['x.txt', 'x copy.txt', 'x copy 2.txt'].map((name) => read(LOCAL, `c/${name}`))).toEqual(['c', 'b', 'c']);
  });

  it.each(['copy', 'move'] as const)('never lets a merged folder replace a file the same %s takes from the folder it merges into', async (op) => {
    write(LOCAL, 'b/lib/y.ts', 'b');
    write(LOCAL, 'c/lib/y.ts', 'c');
    answers.push(KEEP);
    await inLocal(op, 'c', ['b/lib', 'c/lib/y.ts']);
    expect(asked()).toEqual([[`'y.ts' in 'lib' is taken by another item you are ${op === 'copy' ? 'copying' : 'moving'}`, '\'b/lib/y.ts\' can\'t replace \'c/lib/y.ts\'. Keep both, or skip \'b/lib/y.ts\'.', ['Keep both', 'Skip']]]);
    expect([read(LOCAL, 'c/lib/y copy.ts'), read(LOCAL, 'c/y.ts')]).toEqual(['b', 'c']);
    expect(fs.existsSync(at(LOCAL, 'c/lib/y.ts'))).toBe(op === 'copy');
  });

  it('never replaces an entry the move leaves in the target folder, nor a file in one', async () => {
    for (const relativePath of ['b/x.txt', 'c/x.txt', 'b/lib/y.ts', 'c/lib/y.ts']) write(LOCAL, relativePath, relativePath);
    answers.push(LEAVE, LEAVE);
    await inLocal('move', 'c', ['b/x.txt', 'b/lib'], { stays: ['c/x.txt', 'c/lib'] });
    expect(asked().map(([message, detail]) => [message, detail])).toEqual([
      ['\'x.txt\' in \'c\' is taken by another item you are moving', '\'b/x.txt\' can\'t replace \'c/x.txt\'. Keep both, or skip \'b/x.txt\'.'],
      ['\'y.ts\' in \'lib\' is taken by another item you are moving', '\'b/lib/y.ts\' can\'t replace \'c/lib/y.ts\'. Keep both, or skip \'b/lib/y.ts\'.'],
    ]);
    for (const relativePath of ['b/x.txt', 'c/x.txt', 'b/lib/y.ts', 'c/lib/y.ts']) expect(read(LOCAL, relativePath)).toBe(relativePath);
  });

  it('knows its own item in another project whose folder holds it', async () => {
    write(LOCAL, 'b/x.txt', 'b');
    write(LOCAL, 'c/x.txt', 'c');
    projects.push({ key: 'inner', fsPath: at(LOCAL, 'c'), name: 'c' });
    hosts.set('inner', hosts.get(LOCAL)!);
    service = new FileTransferService(deps({ authorityOf: () => 'local', target: () => ({ os: process.platform }) }));
    answers.push(KEEP, LEAVE);
    await run({ op: 'copy', sources: ['b/x.txt', 'c/x.txt'].map((relativePath) => ({ kind: 'project' as const, projectKey: LOCAL, relativePath })), destination: { kind: 'project', projectKey: 'inner', relativeDir: '' } });
    expect(questions.map((question) => question.actions)).toEqual([['Keep both', 'Skip'], ['Keep both', 'Skip']]);
    expect([read(LOCAL, 'c/x.txt'), read(LOCAL, 'c/x copy.txt')]).toEqual(['c', 'b']);
  });

  it.each([
    ['Skip', LEAVE, ['c/lib/empty', 'c/lib/y.ts']],
    ['Keep both', KEEP, ['c/lib copy/empty', 'c/lib copy/y.ts']],
  ] as const)('never merges a folder into itself through another project that holds it, and leaves it whole on %s', async (_answered, answer, left) => {
    write(LOCAL, 'c/lib/y.ts', 'y');
    fs.mkdirSync(at(LOCAL, 'c/lib/empty'));
    projects.push({ key: 'inner', fsPath: at(LOCAL, 'c'), name: 'c' });
    hosts.set('inner', hosts.get(LOCAL)!);
    service = new FileTransferService(deps({ authorityOf: () => 'local', target: () => ({ os: process.platform }) }));
    answers.push(answer);
    await run({ op: 'move', sources: [{ kind: 'project', projectKey: LOCAL, relativePath: 'c/lib' }], destination: { kind: 'project', projectKey: 'inner', relativeDir: '' } });
    expect(questions.map((question) => [question.message, question.actions])).toEqual([['\'lib\' already exists in \'c\'', ['Keep both', 'Skip']]]);
    expect(fs.readdirSync(at(LOCAL, 'c'))).toHaveLength(1);
    for (const entry of left) expect(fs.existsSync(at(LOCAL, entry)), entry).toBe(true);
  });

  it('counts Greek names that differ only in case as one on a Windows target, a final sigma included', async () => {
    service = new FileTransferService(deps({ target: (projectKey) => (projectKey === LOCAL ? { os: 'win32' } : { os: 'linux', host: 'prod-1' }), platform: 'win32' }));
    write(PROD1, 'src/ΛΟΓΟΣ.txt', 'upper');
    write(PROD1, 'test/λογος.txt', 'lower');
    fs.mkdirSync(at(LOCAL, 'old'));
    answers.push(KEEP);
    await run({ op: 'copy', sources: ['src/ΛΟΓΟΣ.txt', 'test/λογος.txt'].map((relativePath) => ({ kind: 'project' as const, projectKey: PROD1, relativePath })), destination: { kind: 'project', projectKey: LOCAL, relativeDir: 'old' } });
    expect(questions).toHaveLength(1);
    expect([read(LOCAL, 'old/ΛΟΓΟΣ.txt'), read(LOCAL, 'old/λογος copy.txt')]).toEqual(['upper', 'lower']);
  });

  it('offers no Replace of a file dropped from the file manager onto its own folder, and calls it no other item', async () => {
    write(LOCAL, 'c/x.txt', 'c');
    answers.push(LEAVE);
    await run({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'c/x.txt') }], destination: { kind: 'project', projectKey: LOCAL, relativeDir: 'c' } });
    expect(asked()).toEqual([['\'x.txt\' already exists in \'c\'', 'Keep both, or skip the one you are copying.', ['Keep both', 'Skip']]]);
    expect(fs.readdirSync(at(LOCAL, 'c'))).toEqual(['x.txt']);
  });

  it('names files dropped from the file manager by their whole paths', async () => {
    write(PROD2, 'one/index.ts', 'one');
    write(PROD2, 'two/index.ts', 'two');
    answers.push(KEEP);
    await run({ op: 'copy', sources: ['one/index.ts', 'two/index.ts'].map((name) => ({ kind: 'local' as const, path: at(PROD2, name) })), destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    expect(questions[0]!.detail).toBe(`'${at(PROD2, 'two/index.ts')}' can't replace '${at(PROD2, 'one/index.ts')}'. Keep both, or skip '${at(PROD2, 'two/index.ts')}'.`);
    expect([read(PROD1, 'src/index.ts'), read(PROD1, 'src/index copy.ts')]).toEqual(['one', 'two']);
  });
});

describe('a destination that cannot be listed', () => {
  it('refuses the transfer with a notice naming the folder and the reason', async () => {
    write(LOCAL, 'in/a.ts', 'a');
    vi.spyOn(hosts.get(PROD1)!, 'clashes').mockResolvedValue({ ok: false, reason: 'failed', code: 'EACCES', message: 'permission denied' });
    expect(await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/a.ts') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } })).toEqual({ ok: false, reason: 'failed' });
    expect(notices.map((notice) => notice.message)).toEqual(['Damocles could not copy the files: Damocles could not read the folder \'src\': permission denied']);
    expect(progress.map((update) => update.state)).toEqual(['preparing', 'failed']);
    write(PROD1, 'in/a.ts', 'a');
    expect(await service.start({ op: 'move', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'in/a.ts' }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } })).toEqual({ ok: false, reason: 'failed' });
    expect(notices.at(-1)!.message).toBe('Damocles could not move the files: Damocles could not read the folder \'src\': permission denied');
  });
});

describe('refusals', () => {
  it('refuses a folder into itself or a descendant', async () => {
    write(PROD1, 'src/deep/a.ts', 'a');
    for (const relativeDir of ['src', 'src/deep']) {
      expect(await service.start({ op: 'move', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src' }], destination: { kind: 'project', projectKey: PROD1, relativeDir } })).toEqual({ ok: false, reason: 'refused' });
    }
    expect(notices.map((notice) => notice.message)).toEqual(['Damocles can\'t move \'src\' into itself.', 'Damocles can\'t move \'src\' into itself.']);
    expect(read(PROD1, 'src/deep/a.ts')).toBe('a');
  });

  it('refuses a transfer to an offline host with the offline message, and queues nothing', async () => {
    offline.add(PROD1);
    write(LOCAL, 'in/a.ts', 'a');
    expect(await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/a.ts') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } })).toEqual({ ok: false, reason: 'offline' });
    expect(notices).toEqual([{ severity: 'warning', message: 'prod-1 is offline. Reconnect to copy files.', actions: [] }]);
    expect(progress).toEqual([]);
    offline.delete(PROD1);
    expect(fs.readdirSync(at(PROD1, 'src'))).toEqual([]);
  });
});

describe('routing', () => {
  it('moves inside one project through the documents\' rename, so open tabs follow', async () => {
    write(LOCAL, 'src/app.ts', 'app');
    fs.mkdirSync(at(LOCAL, 'lib'));
    await run({ op: 'move', sources: [{ kind: 'project', projectKey: LOCAL, relativePath: 'src/app.ts' }], destination: { kind: 'project', projectKey: LOCAL, relativeDir: 'lib' } });
    expect(renames).toEqual([[LOCAL, 'src/app.ts']]);
    expect(read(LOCAL, 'lib/app.ts')).toBe('app');
    expect(fs.existsSync(at(LOCAL, 'src/app.ts'))).toBe(false);
  });

  it('copies between two projects of one host on that host, never reading the bytes', async () => {
    const sameHost = deps({ authorityOf: () => 'ssh+one' });
    const readFile = vi.spyOn(hosts.get(PROD1)!, 'readFile');
    service = new FileTransferService(sameHost);
    write(PROD1, 'src/a.ts', 'a');
    await run({ op: 'copy', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src/a.ts' }], destination: { kind: 'project', projectKey: PROD2, relativeDir: 'src' } });
    expect(read(PROD2, 'src/a.ts')).toBe('a');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('between hosts, deletes each source item only after its copy finished, and keeps one whose copy failed', async () => {
    write(PROD1, 'src/a.ts', 'a');
    write(PROD1, 'src/b.ts', 'b');
    write(PROD2, 'src/b.ts', 'taken');
    const order: string[] = [];
    const dest = hosts.get(PROD2)!;
    const receive = dest.receiveFile.bind(dest);
    vi.spyOn(dest, 'receiveFile').mockImplementation(async (...args) => {
      const result = await receive(...args);
      order.push(`landed ${args[2]} ${result.ok}`);
      return result;
    });
    const source = hosts.get(PROD1)!;
    const remove = source.deleteEntry.bind(source);
    vi.spyOn(source, 'deleteEntry').mockImplementation(async (...args) => {
      order.push(`deleted ${args[1]} copy=${fs.existsSync(at(PROD2, args[1]))}`);
      return remove(...args);
    });
    vi.spyOn(source, 'removeFolder');
    answers.push(SKIP);
    await run({ op: 'move', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src' }], destination: { kind: 'project', projectKey: PROD2, relativeDir: '' } });
    expect(order).toEqual(['landed a.ts true', 'deleted src/a.ts copy=true']);
    expect(read(PROD2, 'src/a.ts')).toBe('a');
    expect(read(PROD1, 'src/b.ts')).toBe('b');
    expect(fs.existsSync(at(PROD1, 'src/a.ts'))).toBe(false);
    // the source folder still holds the skipped file
    expect(fs.existsSync(at(PROD1, 'src'))).toBe(true);
  });

  it('runs one transfer per project at a time, in the order they started', async () => {
    write(LOCAL, 'in/one.bin', 'x'.repeat(300_000));
    write(LOCAL, 'in/two.ts', 'two');
    const first = await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/one.bin') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    const second = await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/two.ts') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    if (!first.ok || !second.ok) throw new Error('refused');
    await settled(second.transferId);
    const states = progress.map((update) => `${update.transferId}:${update.state}`);
    expect(states.indexOf(`${first.transferId}:done`)).toBeLessThan(states.indexOf(`${second.transferId}:running`));
    expect(progress.at(-1)).toMatchObject({ state: 'done', filesDone: 1, filesTotal: 1, bytesDone: 3, bytesTotal: 3 });
  });
});

describe('cancel', () => {
  it('stops after the current file\'s part is removed; files that finished stay', async () => {
    write(LOCAL, 'in/a.ts', 'first');
    write(LOCAL, 'in/z.bin', 'y'.repeat(1_000_000));
    const dest = hosts.get(PROD1)!;
    const receive = dest.receiveFile.bind(dest);
    let transferId = 0;
    let sent = 0;
    vi.spyOn(dest, 'receiveFile').mockImplementation(async (project, dir, name, source, options) => {
      if (name !== 'z.bin') return receive(project, dir, name, source, options);
      async function* cancelling(): AsyncGenerator<Uint8Array> {
        for await (const chunk of source) {
          yield chunk;
          sent += chunk.length;
          if (sent >= 100_000) service.cancel(transferId);
        }
      }
      return receive(project, dir, name, cancelling(), options);
    });
    const started = await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    if (!started.ok) throw new Error('refused');
    transferId = started.transferId;
    expect(await settled(transferId)).toMatchObject({ state: 'cancelled' });
    expect(read(PROD1, 'src/in/a.ts')).toBe('first');
    expect(fs.readdirSync(at(PROD1, 'src/in'))).toEqual(['a.ts']);
    expect(fs.readdirSync(at(PROD1, 'src/in')).filter(isPartName)).toEqual([]);
    // the cancel stops the file's bytes where they are, not after the rest of the file
    expect(sent).toBeLessThan(1_000_000);
  });
});

describe('links between machines', () => {
  it('turns a relative Windows link target\'s backslashes into slashes for a POSIX host', async () => {
    service = new FileTransferService(deps({ target: (projectKey) => (projectKey === LOCAL ? { os: 'win32' } : { os: 'linux', host: 'prod-1' }), platform: 'win32' }));
    write(LOCAL, 'in/img/a.png', 'png');
    const local = hosts.get(LOCAL)!;
    const real: TransferEntry[] = [];
    for await (const page of local.walk(projects[0]!, 'in')) real.push(...page);
    vi.spyOn(local, 'walk').mockImplementation(() => ({
      [Symbol.asyncIterator]: async function* walk() {
        yield [...real, { ...real.at(-1)!, relativePath: 'latest', kind: 'link' as const, size: 0, linkTarget: 'img\\a.png' }];
      },
    }));
    const made: string[] = [];
    vi.spyOn(hosts.get(PROD1)!, 'makeLink').mockImplementation(async (_project, _dir, _name, target) => {
      made.push(target);
      return { ok: true };
    });
    await run({ op: 'copy', sources: [{ kind: 'project', projectKey: LOCAL, relativePath: 'in' }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    expect(made).toEqual(['img/a.png']);
  });
});

describe('cancel while waiting', () => {
  it('ends a transfer still queued at once, which then never runs', async () => {
    write(LOCAL, 'in/one.bin', 'x'.repeat(300_000));
    write(LOCAL, 'in/two.ts', 'two');
    const first = await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/one.bin') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    const second = await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/two.ts') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    if (!first.ok || !second.ok) throw new Error('refused');
    service.cancel(second.transferId);
    expect(progress.filter((update) => update.transferId === second.transferId).map((update) => update.state)).toEqual(['preparing', 'queued', 'cancelled']);
    await settled(first.transferId);
    expect(fs.readdirSync(at(PROD1, 'src'))).toEqual(['one.bin']);
    expect(progress.filter((update) => update.transferId === second.transferId)).toHaveLength(3);
  });
});

describe('download', () => {
  // a target walk listing names and links this computer must refuse
  function hostileWalk(entries: TransferEntry[]): void {
    vi.spyOn(hosts.get(PROD1)!, 'walk').mockImplementation(() => ({
      [Symbol.asyncIterator]: async function* walk() {
        yield entries;
      },
    }));
  }

  it('lands a remote folder as <picked>/<name>, without a name this computer refuses or a link that leaves it', async () => {
    write(PROD1, 'logs/app.log', 'log');
    const real: TransferEntry[] = [];
    for await (const page of hosts.get(PROD1)!.walk(projects[1]!, 'logs')) real.push(...page);
    const fake = (relativePath: string, kind: TransferEntry['kind'], linkTarget?: string): TransferEntry => ({ ...real[1]!, relativePath, kind, size: 0, ...(linkTarget !== undefined ? { linkTarget } : {}) });
    hostileWalk([real[0]!, real[1]!, fake('..', 'file'), fake('passwd', 'link', '/etc/passwd'), fake('a/b', 'file'), fake('CON', 'file')]);
    // the target serves a byte for any name it listed, as a hostile one would
    const target = hosts.get(PROD1)!;
    const readReal = target.readFile.bind(target);
    vi.spyOn(target, 'readFile').mockImplementation(async (project, relativePath) => (relativePath === 'logs/app.log'
      ? readReal(project, relativePath)
      : { ok: true, size: 0, chunks: (async function* none(): AsyncGenerator<Uint8Array> {})() }));
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    // main checks every name before any reaches the receiving host, whose parser would refuse it as a violation
    const named: string[] = [];
    const local = hosts.get(LOCAL)!;
    const clashes = local.clashes.bind(local);
    vi.spyOn(local, 'clashes').mockImplementation(async (project, dir, names) => {
      named.push(...names);
      return clashes(project, dir, names);
    });
    const receive = local.receiveFile.bind(local);
    vi.spyOn(local, 'receiveFile').mockImplementation(async (project, dir, name, source, options) => {
      named.push(name);
      return receive(project, dir, name, source, options);
    });
    await run({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    expect(named.filter((name) => ['..', 'a/b'].includes(name) || (process.platform === 'win32' && name === 'CON'))).toEqual([]);
    expect(fs.readFileSync(path.join(picked, 'logs', 'app.log'), 'utf8')).toBe('log');
    expect(fs.readdirSync(path.join(picked, 'logs')).sort()).toEqual(process.platform === 'win32' ? ['app.log'] : ['CON', 'app.log']);
    expect(fs.readdirSync(picked)).toEqual(['logs']);
    expect(notices.at(-1)!.message).toBe(process.platform === 'win32' ? `Downloaded 1 of 5 items to ${picked}. 4 skipped` : `Downloaded 2 of 5 items to ${picked}. 3 skipped`);
  });

  it.runIf(posix)('recreates a relative link that stays inside the download', async () => {
    write(PROD1, 'logs/app.log', 'log');
    fs.symlinkSync('app.log', at(PROD1, 'logs/latest'));
    fs.symlinkSync('/etc/passwd', at(PROD1, 'logs/passwd'));
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    await run({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    expect(fs.readlinkSync(path.join(picked, 'logs', 'latest'))).toBe('app.log');
    expect(fs.existsSync(path.join(picked, 'logs', 'passwd'))).toBe(false);
  });

  it('first filters a link from another machine lexically: relative, never above the copied item', () => {
    expect(linkStaysInside('latest', 'app.log', 'linux')).toBe(true);
    expect(linkStaysInside('sub/up', '../app.log', 'linux')).toBe(true);
    expect(linkStaysInside('d1/b', '..', 'linux')).toBe(true);
    expect(linkStaysInside('passwd', '/etc/passwd', 'linux')).toBe(false);
    expect(linkStaysInside('up', '../outside', 'linux')).toBe(false);
    expect(linkStaysInside('w', 'C:\\Windows', 'win32')).toBe(false);
    expect(linkStaysInside('w', '..\\..\\x', 'win32')).toBe(false);
    expect(linkStaysInside('', 'anything', 'linux')).toBe(false);
  });

  it.runIf(posix)('keeps a link through another link of the download that stays inside, and drops one that climbs out through it', async () => {
    write(PROD1, 'logs/src/index.js', 'js');
    fs.symlinkSync('src', at(PROD1, 'logs/lib'));
    fs.symlinkSync('lib/index.js', at(PROD1, 'logs/cur'));
    fs.symlinkSync('lib/../..', at(PROD1, 'logs/out'));
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    await run({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    expect(fs.readFileSync(path.join(picked, 'logs', 'cur'), 'utf8')).toBe('js');
    expect(fs.existsSync(path.join(picked, 'logs', 'out'))).toBe(false);
  });
});

// a source of chunks that stalls after them, as a stream over a stalled connection does, and records its return
function stalled(...parts: string[]): { readonly chunks: AsyncIterable<Uint8Array>; readonly returned: () => boolean } {
  let returned = false;
  const queue = parts.map((part) => Buffer.from(part));
  const iterator: AsyncIterator<Uint8Array> = {
    next: async () => {
      const next = queue.shift();
      return next ? { done: false, value: next } : new Promise<IteratorResult<Uint8Array>>(() => undefined);
    },
    return: async () => {
      returned = true;
      return { done: true, value: undefined };
    },
  };
  return { chunks: { [Symbol.asyncIterator]: () => iterator }, returned: () => returned };
}

const statesOf = (transferId: number): string[] => progress.filter((update) => update.transferId === transferId).map((update) => update.state);

// a service whose notices open their details, which it collects
function withDetails(): string[][] {
  const shown: string[][] = [];
  service = new FileTransferService(deps({
    notify: async (severity, message, actions) => {
      notices.push({ severity, message, actions });
      return actions.includes('Show details') ? actions.indexOf('Show details') : undefined;
    },
    showDetails: async (_message, lines) => {
      shown.push([...lines]);
    },
  }));
  return shown;
}

async function walkOf(projectKey: string, relativePath: string): Promise<TransferEntry[]> {
  const entries: TransferEntry[] = [];
  for await (const page of hosts.get(projectKey)!.walk(projects.find((project) => project.key === projectKey)!, relativePath)) entries.push(...page);
  return entries;
}

function walkYields(projectKey: string, entries: readonly TransferEntry[]): void {
  vi.spyOn(hosts.get(projectKey)!, 'walk').mockImplementation(() => ({
    [Symbol.asyncIterator]: async function* walk() {
      yield entries;
    },
  }));
}

describe('moves and copies of folders', () => {
  it('removes every emptied source folder of a move between hosts, children first', async () => {
    write(PROD1, 'pkg/sub/file.txt', 'deep');
    expect(await run({ op: 'move', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'pkg' }], destination: { kind: 'project', projectKey: PROD2, relativeDir: 'src' } })).toMatchObject({ state: 'done' });
    expect(read(PROD2, 'src/pkg/sub/file.txt')).toBe('deep');
    expect(fs.existsSync(at(PROD1, 'pkg'))).toBe(false);
  });

  it('copies a folder into the folder it is in as a copy beside it, without asking about its files', async () => {
    write(PROD1, 'src/lib/a.ts', 'a');
    write(PROD1, 'src/lib/b.ts', 'b');
    expect(await run({ op: 'copy', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src/lib' }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' }, keepBothWithItself: true })).toMatchObject({ state: 'done' });
    expect(questions).toEqual([]);
    expect(fs.readdirSync(at(PROD1, 'src')).sort()).toEqual(['lib', 'lib copy']);
    expect(fs.readdirSync(at(PROD1, 'src/lib copy')).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('tells the source of a move between hosts that its folders changed', async () => {
    const changed: FilesChanged[] = [];
    service = new FileTransferService(deps({ changed: (change) => changed.push(change) }));
    write(PROD1, 'src/deep/a.ts', 'a');
    await run({ op: 'move', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src/deep/a.ts' }], destination: { kind: 'project', projectKey: PROD2, relativeDir: 'src' } });
    expect(changed.find((change) => change.projectKey === PROD1)?.relativeDirs).toEqual(['src/deep']);
  });

  it('names the project, never its key, when a project is copied into itself', async () => {
    expect(await service.start({ op: 'copy', sources: [{ kind: 'project', projectKey: PROD1, relativePath: '' }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } })).toEqual({ ok: false, reason: 'refused' });
    expect(notices.map((notice) => notice.message)).toEqual(['Damocles can\'t copy \'p1\' into itself.']);
  });

  it('asks the destination about a merged folder\'s entries in chunks the host parser accepts', async () => {
    write(LOCAL, 'in/big/f0.txt', 'x');
    write(PROD1, 'src/big/keep.txt', 'kept');
    const real = await walkOf(LOCAL, 'in/big');
    walkYields(LOCAL, [real[0]!, ...Array.from({ length: CLASHES_CHUNK_NAMES + 5 }, (_, index) => ({ ...real[1]!, relativePath: `f${index}.txt` }))]);
    vi.spyOn(hosts.get(LOCAL)!, 'readFile').mockImplementation(async () => ({ ok: false, reason: 'missing' }));
    const dest = hosts.get(PROD1)!;
    const clashes = dest.clashes.bind(dest);
    const asked: number[] = [];
    vi.spyOn(dest, 'clashes').mockImplementation(async (project, dir, names) => {
      asked.push(names.length);
      return clashes(project, dir, names);
    });
    await run({ op: 'copy', sources: [{ kind: 'project', projectKey: LOCAL, relativePath: 'in/big' }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    expect(asked).toEqual([1, CLASHES_CHUNK_NAMES, 5]);
  });
});

describe('what a move across file systems left', () => {
  it('lists the moved item itself for an entry of \'\', and counts the items it could not list', async () => {
    write(PROD1, 'src/pkg/a.ts', 'a');
    fs.mkdirSync(at(PROD1, 'lib'));
    const shown = withDetails();
    vi.spyOn(hosts.get(PROD1)!, 'move').mockImplementation(async () => ({ ok: true, left: ['', 'deep/x'], leftMore: 3 }));
    await run({ op: 'move', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src/pkg' }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'lib' } });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]).toEqual(['pkg: it could not be copied', 'pkg/deep/x: it could not be copied', 'pkg: more items stayed where they were and are not listed: 3']);
  });
});

describe('host refusals in the summary', () => {
  it('lists each host reason in the user\'s language; only a failure without a reason keeps the system\'s text', async () => {
    for (const name of ['short', 'invalid', 'gone', 'outside', 'full', 'raw', 'shared', 'stale', 'chat']) write(LOCAL, `in/${name}.txt`, name);
    const shown = withDetails();
    const results: Record<string, TransferResult> = {
      'short.txt': { ok: false, reason: 'incomplete', message: 'The source ended after 3 of 8 bytes' },
      'invalid.txt': { ok: false, reason: 'failed', code: 'EINVAL' },
      'gone.txt': { ok: false, reason: 'notFolder' },
      'outside.txt': { ok: false, reason: 'outside' },
      'full.txt': { ok: false, reason: 'failed', code: 'ENOSPC', message: 'ENOSPC: no space left on device, write' },
      'raw.txt': { ok: false, reason: 'failed', code: 'EIO', message: 'EIO: i/o error, write' },
      'shared.txt': { ok: false, reason: 'outside', refusal: 'share' },
      'stale.txt': { ok: false, reason: 'outside', refusal: 'oldDaemon' },
      'chat.txt': { ok: false, reason: 'sessionFile' },
    };
    vi.spyOn(hosts.get(PROD1)!, 'receiveFile').mockImplementation(async (_project, _dir, name) => results[name]!);
    await run({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect([...shown[0]!].sort()).toEqual([
      'in/chat.txt: chat files are kept there, and only Damocles changes them',
      'in/full.txt: the disk is full',
      'in/gone.txt: it or its folder is no longer there',
      'in/invalid.txt: its size, time or link target cannot be stored there',
      'in/outside.txt: its folder now leads outside the destination folder',
      'in/raw.txt: EIO: i/o error, write',
      'in/shared.txt: a link on its path leads to a network share or WSL path',
      'in/short.txt: it changed during the copy',
      'in/stale.txt: a link on its path leads outside the project, which only an updated Damocles server follows',
    ]);
  });

  it('lands a copy of a moved file the session store holds and keeps the source, saying why', async () => {
    const sessions = path.join(root, 'home', 'pi', 'agent', 'sessions');
    const chat = path.join(sessions, '--work--', '2026-11-04T10-00-00-000Z_s1.jsonl');
    fs.mkdirSync(path.dirname(chat), { recursive: true });
    fs.writeFileSync(chat, 'chat\n');
    fs.symlinkSync(sessions, at(PROD1, 'store'), 'junction');
    const shown = withDetails();
    await run({ op: 'move', sources: [{ kind: 'project', projectKey: PROD1, relativePath: `store/--work--/${path.basename(chat)}` }], destination: { kind: 'project', projectKey: PROD2, relativeDir: 'src' } });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]).toEqual([`${path.basename(chat)}: chat files are kept there, and only Damocles changes them`]);
    expect([read(PROD2, `src/${path.basename(chat)}`), fs.readFileSync(chat, 'utf8')]).toEqual(['chat\n', 'chat\n']);
  });

  it('lists an entry the walk could not read with its error code', async () => {
    write(PROD1, 'logs/app.log', 'log');
    const real = await walkOf(PROD1, 'logs');
    walkYields(PROD1, [...real, { ...real[1]!, relativePath: 'broken', kind: 'other', size: 0, error: 'EIO' }, { ...real[1]!, relativePath: 'secret', kind: 'other', size: 0, error: 'EACCES' }]);
    const shown = withDetails();
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    await run({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]).toEqual(['logs/broken: it could not be read (EIO)', 'logs/secret: permission denied']);
  });
});

describe('download summary', () => {
  const download = (picked: string, ...relativePaths: string[]) => run({ op: 'download', sources: relativePaths.map((relativePath) => ({ kind: 'project' as const, projectKey: PROD1, relativePath })), destination: { kind: 'download', folder: picked } });

  it('counts the entries of a download of several, a folder as one, and reveals the first that landed', async () => {
    write(PROD1, 'logs/app.log', 'log');
    write(PROD1, 'logs/old.log', 'old');
    write(PROD1, 'src/app.ts', 'app');
    write(PROD1, 'notes.md', 'notes');
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    const revealed: string[] = [];
    service = new FileTransferService(deps({
      notify: async (severity, message, actions) => {
        notices.push({ severity, message, actions });
        return 0;
      },
      revealDownload: async (absolutePath) => {
        revealed.push(absolutePath);
      },
    }));
    expect(await download(picked, 'logs', 'src/app.ts', 'notes.md')).toMatchObject({ state: 'done', filesTotal: 4 });
    expect(notices).toEqual([{ severity: 'info', message: `Downloaded 3 items to ${picked}.`, actions: ['Reveal in File Explorer'] }]);
    await vi.waitFor(() => expect(revealed).toEqual([path.join(picked, 'logs')]));
    expect(fs.readdirSync(picked).sort()).toEqual(['app.ts', 'logs', 'notes.md']);
    expect(fs.readFileSync(path.join(picked, 'logs', 'old.log'), 'utf8')).toBe('old');
  });

  it('lands the rest of a download of several when one entry is gone, and lists that one', async () => {
    write(PROD1, 'src/app.ts', 'app');
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    const shown = withDetails();
    await download(picked, 'src/app.ts', 'gone.md', 'gone/deep.md');
    expect(notices).toEqual([{ severity: 'warning', message: `Downloaded 1 of 3 items to ${picked}. 2 skipped`, actions: ['Reveal in File Explorer', 'Show details'] }]);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]).toEqual(['gone.md: it or its folder is no longer there', 'deep.md: it or its folder is no longer there']);
    expect(fs.readdirSync(picked)).toEqual(['app.ts']);
  });

  it('lists an entry that cannot be walked with its folder\'s refusal, or with the failure\'s own words while it is there', async () => {
    write(PROD1, 'src/app.ts', 'app');
    write(PROD1, 'src/stuck.ts', 'stuck');
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    const source = hosts.get(PROD1)!;
    const walk = source.walk.bind(source);
    vi.spyOn(source, 'walk').mockImplementation((project, relativePath) => {
      if (relativePath !== 'src/app.ts') throw new Error('EIO: i/o error, lstat');
      return walk(project, relativePath);
    });
    const clashes = source.clashes.bind(source);
    vi.spyOn(source, 'clashes').mockImplementation(async (project, dir, names) => {
      if (dir === 'nas') return { ok: false, reason: 'outside', refusal: 'share' };
      if (dir === 'lost') throw new Error('the lookup failed');
      return clashes(project, dir, names);
    });
    const shown = withDetails();
    await download(picked, 'nas/a.ts', 'lost/b.ts', 'src/stuck.ts', 'src/app.ts');
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]).toEqual(['a.ts: a link on its path leads to a network share or WSL path', 'b.ts: EIO: i/o error, lstat', 'stuck.ts: EIO: i/o error, lstat']);
    expect(fs.readdirSync(picked)).toEqual(['app.ts']);
  });

  it('reveals the first entry that landed, never one whose copy failed, and the picked folder when none landed', async () => {
    write(PROD1, 'secret.key', 'secret');
    write(PROD1, 'notes.md', 'notes');
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    const source = hosts.get(PROD1)!;
    const readFile = source.readFile.bind(source);
    vi.spyOn(source, 'readFile').mockImplementation(async (project, relativePath) => (relativePath === 'secret.key' ? { ok: false, reason: 'failed', code: 'EACCES' } : readFile(project, relativePath)));
    const revealed: string[] = [];
    service = new FileTransferService(deps({
      notify: async (severity, message, actions) => {
        notices.push({ severity, message, actions });
        return 0;
      },
      revealDownload: async (absolutePath) => {
        revealed.push(absolutePath);
      },
    }));
    await download(picked, 'secret.key', 'notes.md');
    expect(notices.at(-1)!.message).toBe(`Downloaded 1 of 2 items to ${picked}. 1 skipped`);
    await vi.waitFor(() => expect(revealed).toEqual([path.join(picked, 'notes.md')]));
    await run({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'secret.key' }], destination: { kind: 'download', folder: picked, name: 'saved.key' } });
    await vi.waitFor(() => expect(revealed).toEqual([path.join(picked, 'notes.md'), picked]));
  });

  it('asks before one of two entries of the same name would replace the other', async () => {
    write(PROD1, 'src/index.ts', 'src');
    write(PROD1, 'test/index.ts', 'test');
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    answers.push({ action: 0, checked: false });
    await download(picked, 'src/index.ts', 'test/index.ts');
    expect(questions.map((question) => [question.message, question.detail, question.actions])).toEqual([[
      `'index.ts' in '${picked}' is taken by another item you are downloading`,
      '\'test/index.ts\' can\'t replace \'src/index.ts\'. Keep both, or skip \'test/index.ts\'.',
      ['Keep both', 'Skip'],
    ]]);
    expect([fs.readFileSync(path.join(picked, 'index.ts'), 'utf8'), fs.readFileSync(path.join(picked, 'index copy.ts'), 'utf8')]).toEqual(['src', 'test']);
    expect(notices.at(-1)!.message).toBe(`Downloaded 2 items to ${picked}.`);
  });

  it('reveals the name Keep both chose for the downloaded item', async () => {
    write(PROD1, 'logs/app.log', 'log');
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    fs.writeFileSync(path.join(picked, 'logs'), 'a file already named logs');
    const revealed: string[] = [];
    service = new FileTransferService(deps({
      notify: async (severity, message, actions) => {
        notices.push({ severity, message, actions });
        return 0;
      },
      revealDownload: async (absolutePath) => {
        revealed.push(absolutePath);
      },
    }));
    answers.push({ action: 0, checked: false });
    await run({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    expect(questions.map((question) => question.actions)).toEqual([['Keep both', 'Skip']]);
    await vi.waitFor(() => expect(revealed).toEqual([path.join(picked, 'logs copy')]));
    expect(fs.readFileSync(path.join(picked, 'logs copy', 'app.log'), 'utf8')).toBe('log');
  });

  it('reveals the picked folder itself when no item landed in it', async () => {
    write(PROD1, 'logs/app.log', 'log');
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    fs.writeFileSync(path.join(picked, 'logs'), 'a file already named logs');
    const revealed: string[] = [];
    service = new FileTransferService(deps({
      notify: async (severity, message, actions) => {
        notices.push({ severity, message, actions });
        return 0;
      },
      revealDownload: async (absolutePath) => {
        revealed.push(absolutePath);
      },
    }));
    answers.push({ action: 1, checked: false });
    await run({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    expect(questions.map((question) => question.actions)).toEqual([['Keep both', 'Skip']]);
    await vi.waitFor(() => expect(revealed).toEqual([picked]));
    expect(fs.readFileSync(path.join(picked, 'logs'), 'utf8')).toBe('a file already named logs');
  });
});

describe('links made within the copied item', () => {
  it('follows each again once every link landed, and lists one a later Replace made lead outside', async () => {
    service = new FileTransferService(deps({ target: (projectKey) => (projectKey === LOCAL ? { os: process.platform } : { os: 'linux', host: projectKey === PROD1 ? 'prod-1' : 'prod-2' }) }));
    write(PROD1, 'logs/app.log', 'log');
    const real = await walkOf(PROD1, 'logs');
    walkYields(PROD1, [...real, { ...real[1]!, relativePath: 'a', kind: 'link', size: 0, linkTarget: 'cur/..' }, { ...real[1]!, relativePath: 'b', kind: 'link', size: 0, linkTarget: 'app.log' }]);
    const dest = hosts.get(PROD2)!;
    vi.spyOn(dest, 'makeLink').mockImplementation(async () => ({ ok: true }));
    const verified: Array<[string, string]> = [];
    vi.spyOn(dest, 'verifyLink').mockImplementation(async (_project, relativePath, within) => {
      verified.push([relativePath, within]);
      return relativePath === 'src/logs/a' ? { ok: false, reason: 'outside' } : { ok: true };
    });
    await run({ op: 'copy', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'project', projectKey: PROD2, relativeDir: 'src' } });
    expect(verified).toEqual([['src/logs/a', 'src/logs'], ['src/logs/b', 'src/logs']]);
    expect(notices.at(-1)!.message).toBe('Copied 2 of 3 items to prod-2. 1 skipped');
  });
});

describe('a host whose Damocles server carries no transfers', () => {
  it('refuses up front with a notice naming the host, before any walk, question or row', async () => {
    service = new FileTransferService(deps({ transfers: (projectKey) => projectKey !== PROD1 }));
    write(LOCAL, 'in/a.ts', 'a');
    const walk = vi.spyOn(hosts.get(LOCAL)!, 'walk');
    expect(await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/a.ts') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } })).toEqual({ ok: false, reason: 'refused' });
    expect(await service.start({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src' }], destination: { kind: 'download', folder: root } })).toEqual({ ok: false, reason: 'refused' });
    expect(notices.map((notice) => notice.message)).toEqual(Array(2).fill('The Damocles server on prod-1 is too old to copy files. Reconnect to update it.'));
    expect(walk).not.toHaveBeenCalled();
    expect(progress).toEqual([]);
  });

  it('turns a refusal of the host\'s workspace during planning into the same notice', async () => {
    vi.spyOn(hosts.get(PROD1)!, 'walk').mockImplementation(() => {
      throw new TransfersUnsupportedError('ssh+one');
    });
    expect(await service.start({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src' }], destination: { kind: 'download', folder: root } })).toEqual({ ok: false, reason: 'refused' });
    expect(notices.map((notice) => notice.message)).toEqual(['The Damocles server on prod-1 is too old to copy files. Reconnect to update it.']);
    expect(statesOf(1)).toEqual(['preparing', 'failed']);
  });
});

describe('preparing', () => {
  it('shows the transfer at once, counting the items found while the walk runs, and Cancel ends it between pages', async () => {
    write(PROD1, 'src/a.ts', 'aaa');
    const real = await walkOf(PROD1, 'src');
    let release!: () => void;
    const gate = new Promise<void>((open) => { release = open; });
    let returned = false;
    let pages = 0;
    vi.spyOn(hosts.get(PROD1)!, 'walk').mockImplementation(() => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          pages += 1;
          if (pages === 2) await gate;
          return pages <= 2 ? { done: false, value: real } : { done: true, value: undefined };
        },
        return: async () => {
          returned = true;
          return { done: true, value: undefined };
        },
      }),
    }));
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    // past FILES_TRANSFER_PROGRESS_MS between every two updates
    let clock = 0;
    service = new FileTransferService(deps({ now: () => (clock += 1000) }));
    const started = service.start({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src' }], destination: { kind: 'download', folder: picked } });
    await vi.waitFor(() => expect(pages).toBe(2));
    expect(progress[0]).toMatchObject({ transferId: 1, state: 'preparing', filesTotal: 0 });
    expect(progress.at(-1)).toMatchObject({ state: 'preparing', filesTotal: 1, bytesTotal: 3 });
    service.cancel(1);
    expect(statesOf(1).at(-1)).toBe('cancelled');
    release();
    expect(await started).toEqual({ ok: false, reason: 'cancelled' });
    expect(returned).toBe(true);
    expect(statesOf(1).filter((state) => state === 'cancelled')).toHaveLength(1);
    expect(fs.readdirSync(picked)).toEqual([]);
  });

  it('asks no question after a Cancel, and discards the answer of the one open then', async () => {
    write(LOCAL, 'in/app.ts', 'new');
    write(LOCAL, 'in/lib.ts', 'new');
    write(PROD1, 'src/app.ts', 'old');
    write(PROD1, 'src/lib.ts', 'old');
    service = new FileTransferService(deps({
      askChecked: async (question) => {
        questions.push(question);
        service.cancel(1);
        return REPLACE;
      },
    }));
    expect(await service.start({ op: 'copy', sources: ['app.ts', 'lib.ts'].map((name) => ({ kind: 'local' as const, path: at(LOCAL, `in/${name}`) })), destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } })).toEqual({ ok: false, reason: 'cancelled' });
    expect(questions).toHaveLength(1);
    expect(read(PROD1, 'src/app.ts')).toBe('old');
    expect(statesOf(1)).toEqual(['preparing', 'cancelled']);
  });
});

describe('cancel during a step', () => {
  it('ends the row at once while the source stalls, and the step still removes its part and returns the source', async () => {
    write(PROD1, 'logs/app.log', 'abcdefgh');
    const source = stalled('abcd');
    vi.spyOn(hosts.get(PROD1)!, 'readFile').mockImplementation(async () => ({ ok: true, size: 8, chunks: source.chunks }));
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    const started = await service.start({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    if (!started.ok) throw new Error(started.reason);
    await vi.waitFor(() => expect(fs.readdirSync(path.join(picked, 'logs')).some(isPartName)).toBe(true));
    service.cancel(started.transferId);
    expect(await settled(started.transferId)).toMatchObject({ state: 'cancelled' });
    await service.cancelAll();
    expect(source.returned()).toBe(true);
    expect(fs.readdirSync(path.join(picked, 'logs'))).toEqual([]);
  });

  it('cancels a copy on one host through its signal', async () => {
    write(PROD1, 'src/huge.bin', 'x');
    fs.mkdirSync(at(PROD1, 'lib'));
    let seen: AbortSignal | undefined;
    vi.spyOn(hosts.get(PROD1)!, 'copy').mockImplementation(async (_from, _rel, _to, _dir, _name, _replace, signal) => {
      seen = signal;
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('This operation was aborted'))));
    });
    const started = await service.start({ op: 'copy', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'src/huge.bin' }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'lib' } });
    if (!started.ok) throw new Error(started.reason);
    await vi.waitFor(() => expect(seen).toBeDefined());
    service.cancel(started.transferId);
    expect(await settled(started.transferId)).toMatchObject({ state: 'cancelled' });
    expect(seen!.aborted).toBe(true);
  });

  it('returns the source when the receiver refuses before it read a byte', async () => {
    write(PROD1, 'logs/app.log', 'abcdefgh');
    const source = stalled('abcdefgh');
    vi.spyOn(hosts.get(PROD1)!, 'readFile').mockImplementation(async () => ({ ok: true, size: 8, chunks: source.chunks }));
    vi.spyOn(hosts.get(LOCAL)!, 'receiveFile').mockImplementation(async () => ({ ok: false, reason: 'exists' }));
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    await run({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    expect(source.returned()).toBe(true);
  });
});

describe('quit', () => {
  it('cancelAll stops every transfer, and settles once each removed the part it was writing', async () => {
    write(PROD1, 'logs/app.log', 'abcdefgh');
    const source = stalled('abcd');
    vi.spyOn(hosts.get(PROD1)!, 'readFile').mockImplementation(async () => ({ ok: true, size: 8, chunks: source.chunks }));
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    write(LOCAL, 'in/two.ts', 'two');
    const first = await service.start({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'download', folder: picked } });
    const second = await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/two.ts') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    if (!first.ok || !second.ok) throw new Error('refused');
    await vi.waitFor(() => expect(fs.readdirSync(path.join(picked, 'logs')).some(isPartName)).toBe(true));
    await service.cancelAll();
    expect(fs.readdirSync(path.join(picked, 'logs'))).toEqual([]);
    expect(statesOf(first.transferId).at(-1)).toBe('cancelled');
    expect(statesOf(second.transferId).at(-1)).toBe('cancelled');
  });
});

describe('links settled once the last link landed', () => {
  const linuxTargets = (): Partial<FileTransferDeps> => ({ target: (projectKey) => (projectKey === LOCAL ? { os: process.platform } : { os: 'linux', host: projectKey === PROD1 ? 'prod-1' : 'prod-2' }) });

  async function linksFrom(): Promise<void> {
    write(PROD1, 'logs/app.log', 'log');
    const real = await walkOf(PROD1, 'logs');
    walkYields(PROD1, [...real, { ...real[1]!, relativePath: 'a', kind: 'link', size: 0, linkTarget: 'cur/..' }, { ...real[1]!, relativePath: 'cur', kind: 'link', size: 0, linkTarget: '.' }]);
  }

  it('still follows every link made when Cancel comes during the link that changes where another leads', async () => {
    service = new FileTransferService(deps(linuxTargets()));
    await linksFrom();
    const dest = hosts.get(PROD2)!;
    vi.spyOn(dest, 'makeLink').mockImplementation(async (_project, _dir, name) => {
      if (name === 'cur') service.cancel(1);
      return { ok: true };
    });
    const verified: string[] = [];
    vi.spyOn(dest, 'verifyLink').mockImplementation(async (_project, relativePath) => {
      verified.push(relativePath);
      return { ok: true };
    });
    const started = await service.start({ op: 'copy', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'project', projectKey: PROD2, relativeDir: 'src' } });
    if (!started.ok) throw new Error(started.reason);
    expect(await settled(started.transferId)).toMatchObject({ state: 'cancelled' });
    expect(verified).toEqual(['src/logs/a', 'src/logs/cur']);
  });

  it('deletes a moved link\'s source only once its link passed, and keeps the source of one refused', async () => {
    service = new FileTransferService(deps(linuxTargets()));
    await linksFrom();
    const dest = hosts.get(PROD2)!;
    vi.spyOn(dest, 'makeLink').mockImplementation(async () => ({ ok: true }));
    vi.spyOn(dest, 'verifyLink').mockImplementation(async (_project, relativePath) => (relativePath === 'src/logs/a' ? { ok: false, reason: 'outside' } : { ok: true }));
    const deleted: string[] = [];
    const source = hosts.get(PROD1)!;
    vi.spyOn(source, 'deleteEntry').mockImplementation(async (_project, relativePath) => {
      deleted.push(relativePath);
      return { ok: true };
    });
    await run({ op: 'move', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'project', projectKey: PROD2, relativeDir: 'src' } });
    expect(deleted.sort()).toEqual(['logs/app.log', 'logs/cur']);
    expect(notices.at(-1)!.message).toBe('Moved 2 of 3 items to prod-2. 1 skipped');
  });

  it('lists a link whose check failed as not carried', async () => {
    service = new FileTransferService(deps(linuxTargets()));
    await linksFrom();
    const dest = hosts.get(PROD2)!;
    vi.spyOn(dest, 'makeLink').mockImplementation(async () => ({ ok: true }));
    vi.spyOn(dest, 'verifyLink').mockImplementation(async (_project, relativePath) => {
      if (relativePath === 'src/logs/a') throw new Error('the connection closed');
      return { ok: true };
    });
    await run({ op: 'copy', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs' }], destination: { kind: 'project', projectKey: PROD2, relativeDir: 'src' } });
    expect(notices.at(-1)!.message).toBe('Copied 2 of 3 items to prod-2. 1 skipped');
  });
});

describe('the project\'s next transfer after a Cancel', () => {
  it('waits until the cancelled step stopped writing', async () => {
    write(PROD1, 'logs/app.log', 'abcdefgh');
    write(LOCAL, 'in/next.ts', 'next');
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const order: string[] = [];
    const local = hosts.get(LOCAL)!;
    const receive = local.receiveFile.bind(local);
    vi.spyOn(local, 'receiveFile').mockImplementation(async (...args) => {
      await finished;
      order.push('cancelled step settled');
      return receive(...args);
    });
    const picked = path.join(root, 'downloads');
    fs.mkdirSync(picked);
    const first = await service.start({ op: 'download', sources: [{ kind: 'project', projectKey: PROD1, relativePath: 'logs/app.log' }], destination: { kind: 'download', folder: picked } });
    if (!first.ok) throw new Error(first.reason);
    await vi.waitFor(() => expect(statesOf(first.transferId)).toContain('running'));
    service.cancel(first.transferId);
    await settled(first.transferId);
    const second = await service.start({ op: 'copy', sources: [{ kind: 'local', path: at(LOCAL, 'in/next.ts') }], destination: { kind: 'project', projectKey: PROD1, relativeDir: 'src' } });
    if (!second.ok) throw new Error(second.reason);
    // a run starts with its 'running' update, in the turn its queue lets it
    await new Promise((resolve) => setImmediate(resolve));
    expect(statesOf(second.transferId)).toEqual(['preparing', 'queued']);
    finish();
    expect(await settled(second.transferId)).toMatchObject({ state: 'done' });
    expect(order).toEqual(['cancelled step settled']);
    expect(read(PROD1, 'src/next.ts')).toBe('next');
  });
});
