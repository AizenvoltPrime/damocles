import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '../../../local-services/confine';
import { MAX_COPY_IN_PATHS, type FilesClipboardChanged, type FilesTransferStartResult } from '../../../preload/shell-channels';
import type { CheckedQuestion } from '../../message-dialog';
import type { TransferRequest } from '../file-transfer';
import { FilesClipboard } from '../files-clipboard';
import { TransferGestures, type TransferGestureDeps } from '../transfer-gestures';

let root: string;
let project: Project;
let changes: FilesClipboardChanged[];
let clipboard: FilesClipboard;
let started: TransferRequest[];
let questions: CheckedQuestion[];
let answers: Array<{ action: number | undefined; checked: boolean }>;
let notices: string[];
let settings: { confirmDragAndDrop: boolean; confirmPasteNative: boolean };
let gestures: TransferGestures;

function gestureDeps(overrides: Partial<TransferGestureDeps> = {}): TransferGestureDeps {
  return {
    start: async (request): Promise<FilesTransferStartResult> => {
      started.push(request);
      return { ok: true, transferId: started.length };
    },
    connected: () => true,
    transfers: () => true,
    projects: () => [project],
    target: () => ({ os: process.platform }),
    localPathOf: (_projectKey, relativeDir) => path.join(project.fsPath, ...(relativeDir === '' ? [] : relativeDir.split('/'))),
    kindOf: async (file) => {
      const at = path.join(project.fsPath, file.relativePath);
      if (!fs.existsSync(at)) return undefined;
      return fs.statSync(at).isDirectory() ? 'dir' : 'file';
    },
    clipboard,
    askChecked: async (question) => {
      questions.push(question);
      return answers.shift() ?? { action: undefined, checked: false };
    },
    notify: (_severity, message) => notices.push(message),
    setting: (key) => settings[key],
    stopAsking: async (key) => {
      settings[key] = false;
    },
    pickToCopyIn: async () => undefined,
    pickDownloadFolder: async () => undefined,
    pickDownloadFile: async () => undefined,
    lastDownloadFolder: () => undefined,
    rememberDownloadFolder: async () => undefined,
    platform: process.platform,
    t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
    log: () => undefined,
    ...overrides,
  };
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-files-clipboard-')));
  const fsPath = path.join(root, 'proj');
  fs.mkdirSync(path.join(fsPath, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(fsPath, 'src', 'app.ts'), 'app');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside');
  project = { key: 'proj', fsPath, name: 'proj' };
  changes = [];
  clipboard = new FilesClipboard((change) => changes.push(change));
  started = [];
  questions = [];
  answers = [];
  notices = [];
  settings = { confirmDragAndDrop: true, confirmPasteNative: true };
  gestures = new TransferGestures(gestureDeps());
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const app = { projectKey: 'proj', relativePath: 'src/app.ts' };
const refsOf = (...relativePaths: string[]) => ({ projectKey: 'proj', relativePaths });
const appOnly = refsOf('src/app.ts');
const folder = (relativePath: string) => ({ projectKey: 'proj', relativePath });
const sourcesOf = (...relativePaths: string[]) => relativePaths.map((relativePath) => ({ kind: 'project', projectKey: 'proj', relativePath }));

describe('the Files clipboard', () => {
  it('dims a cut, clears it on Escape, and keeps a copy', () => {
    clipboard.set('cut', appOnly);
    expect(changes).toEqual([{ cut: appOnly }]);
    clipboard.clearCut();
    expect(changes.at(-1)).toEqual({});
    expect(clipboard.current()).toBeUndefined();
    clipboard.set('copy', appOnly);
    expect(changes.at(-1)).toEqual({});
    clipboard.clearCut();
    expect(clipboard.current()).toEqual({ op: 'copy', refs: appOnly });
  });

  it('holds every entry of a cut, which the tree dims together, as its own copy', () => {
    const relativePaths = ['src/app.ts', 'README.md', 'src/deep'];
    const refs = { projectKey: 'proj', relativePaths };
    gestures.setClipboard({ op: 'cut', refs });
    relativePaths.push('later.ts');
    expect(clipboard.current()).toEqual({ op: 'cut', refs: refsOf('src/app.ts', 'README.md', 'src/deep') });
    expect(changes).toEqual([{ cut: refsOf('src/app.ts', 'README.md', 'src/deep') }]);
    expect(notices).toEqual([]);
  });

  it.each(['cut', 'copy'] as const)('refuses a %s of more than MAX_COPY_IN_PATHS entries with a notice and keeps what it held', (op) => {
    gestures.setClipboard({ op: 'copy', refs: appOnly });
    changes.length = 0;
    gestures.setClipboard({ op, refs: refsOf(...Array.from({ length: MAX_COPY_IN_PATHS + 1 }, (_, index) => `f${index}`)) });
    expect(notices).toEqual([op === 'cut'
      ? `Damocles cuts at most ${MAX_COPY_IN_PATHS} items at a time. Cut their folder instead, or fewer at once.`
      : `Damocles copies at most ${MAX_COPY_IN_PATHS} items at a time. Copy their folder instead, or fewer at once.`]);
    expect(clipboard.current()).toEqual({ op: 'copy', refs: appOnly });
    expect(changes).toEqual([]);
  });

  it('pastes a copy into its own folder as a copy that keeps both, without asking', async () => {
    clipboard.set('copy', appOnly);
    expect(await gestures.paste(folder('src'))).toEqual({ ok: true, transferId: 1 });
    expect(started).toEqual([{ op: 'copy', sources: [{ kind: 'project', ...app }], destination: { kind: 'project', projectKey: 'proj', relativeDir: 'src' }, keepBothWithItself: true }]);
    expect(questions).toEqual([]);
    expect(clipboard.current()).toEqual({ op: 'copy', refs: appOnly });
  });

  it('pastes a copy of several entries as one transfer of all of them', async () => {
    clipboard.set('copy', refsOf('src/app.ts', 'README.md', 'src/deep'));
    expect(await gestures.paste(folder('other'))).toEqual({ ok: true, transferId: 1 });
    expect(started).toEqual([{ op: 'copy', sources: sourcesOf('src/app.ts', 'README.md', 'src/deep'), destination: { kind: 'project', projectKey: 'proj', relativeDir: 'other' } }]);
    expect(questions).toEqual([]);
  });

  it('pastes a cut as a move, which clears it', async () => {
    clipboard.set('cut', appOnly);
    await gestures.paste(folder('src/deep'));
    expect(started).toEqual([{ op: 'move', sources: [{ kind: 'project', ...app }], destination: { kind: 'project', projectKey: 'proj', relativeDir: 'src/deep' } }]);
    expect(clipboard.current()).toBeUndefined();
    expect(changes.at(-1)).toEqual({});
    expect(await gestures.paste(folder('src'))).toEqual({ ok: false, reason: 'empty' });
  });

  it('pastes a cut of several entries as one move without asking, naming those already in the folder as staying', async () => {
    clipboard.set('cut', refsOf('src/app.ts', 'README.md', 'docs/a.md'));
    expect(await gestures.paste(folder('src'))).toEqual({ ok: true, transferId: 1 });
    expect(started).toEqual([{ op: 'move', sources: sourcesOf('README.md', 'docs/a.md'), destination: { kind: 'project', projectKey: 'proj', relativeDir: 'src' }, stays: ['src/app.ts'] }]);
    expect(questions).toEqual([]);
    expect(clipboard.current()).toBeUndefined();
  });

  it('keeps a cut made while an earlier one was still being started', async () => {
    let start!: (result: FilesTransferStartResult) => void;
    gestures = new TransferGestures(gestureDeps({ start: () => new Promise((resolve) => { start = resolve; }) }));
    clipboard.set('cut', appOnly);
    const pasted = gestures.paste(folder('src/deep'));
    clipboard.set('cut', refsOf('README.md'));
    start({ ok: true, transferId: 1 });
    expect(await pasted).toEqual({ ok: true, transferId: 1 });
    expect(clipboard.current()).toEqual({ op: 'cut', refs: refsOf('README.md') });
  });

  it('starts a cut once however often it is pasted while it is being started, and again after that start failed', async () => {
    const waiting: Array<(result: FilesTransferStartResult) => void> = [];
    gestures = new TransferGestures(gestureDeps({ start: () => new Promise((resolve) => { waiting.push(resolve); }) }));
    clipboard.set('cut', appOnly);
    const first = gestures.paste(folder('src/deep'));
    expect(await gestures.paste(folder('src/deep'))).toEqual({ ok: false, reason: 'cancelled' });
    expect(await gestures.paste(folder(''))).toEqual({ ok: false, reason: 'cancelled' });
    expect([waiting.length, notices]).toEqual([1, []]);
    waiting[0]!({ ok: false, reason: 'failed' });
    expect(await first).toEqual({ ok: false, reason: 'failed' });
    const again = gestures.paste(folder('src/deep'));
    waiting[1]!({ ok: true, transferId: 2 });
    expect(await again).toEqual({ ok: true, transferId: 2 });
    expect(clipboard.current()).toBeUndefined();
  });

  it('pastes a copy again while its first paste is still being started', async () => {
    const waiting: Array<(result: FilesTransferStartResult) => void> = [];
    gestures = new TransferGestures(gestureDeps({ start: () => new Promise((resolve) => { waiting.push(resolve); }) }));
    clipboard.set('copy', appOnly);
    const pasted = [gestures.paste(folder('src/deep')), gestures.paste(folder(''))];
    expect(waiting).toHaveLength(2);
    waiting.forEach((resolve, index) => resolve({ ok: true, transferId: index + 1 }));
    expect(await Promise.all(pasted)).toEqual([{ ok: true, transferId: 1 }, { ok: true, transferId: 2 }]);
  });

  it('cancels a cut whose entries are all already in the folder, and clears it', async () => {
    clipboard.set('cut', refsOf('src/app.ts', 'src/deep'));
    expect(await gestures.paste(folder('src'))).toEqual({ ok: false, reason: 'cancelled' });
    expect(started).toEqual([]);
    expect(clipboard.current()).toBeUndefined();
  });

  it.each([['copy', 'copy'], ['cut', 'move']] as const)('refuses a %s whose entry is the folder or holds it before anything starts, and keeps the clipboard', async (op, verb) => {
    for (const toDir of ['src', 'src/deep']) {
      clipboard.set(op, refsOf('README.md', 'src'));
      expect(await gestures.paste(folder(toDir)), toDir).toEqual({ ok: false, reason: 'refused' });
      expect(clipboard.current()).toEqual({ op, refs: refsOf('README.md', 'src') });
    }
    expect(notices).toEqual(Array(2).fill(`Damocles can't ${verb} 'src' into itself.`));
    expect(started).toEqual([]);
  });

  it('says a cut pasted into its own subfolder cannot move there, starts nothing and keeps the cut', async () => {
    clipboard.set('cut', refsOf('src'));
    changes.length = 0;
    expect(await gestures.paste(folder('src/deep'))).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual(['Damocles can\'t move \'src\' into itself.']);
    expect(started).toEqual([]);
    expect(clipboard.current()).toEqual({ op: 'cut', refs: refsOf('src') });
    expect(changes).toEqual([]);
  });

  it.each([
    ['moves every entry of a folder of the same name', ['src/app.ts', 'src/deep']],
    ['is not into itself for a folder of the same name', ['README.md', 'src']],
  ])('a paste into another project %s', async (_what, relativePaths) => {
    const other: Project = { key: 'other', fsPath: path.join(root, 'other'), name: 'other' };
    gestures = new TransferGestures(gestureDeps({ projects: () => [project, other] }));
    clipboard.set('cut', refsOf(...relativePaths));
    expect(await gestures.paste({ projectKey: 'other', relativePath: 'src' })).toEqual({ ok: true, transferId: 1 });
    expect(started).toEqual([{ op: 'move', sources: sourcesOf(...relativePaths), destination: { kind: 'project', projectKey: 'other', relativeDir: 'src' } }]);
    expect(notices).toEqual([]);
  });
});

describe('row drops', () => {
  it('asks before a move, and Don\'t ask again turns the question off', async () => {
    answers.push({ action: 0, checked: true });
    await gestures.dropRow({ from: appOnly, toDir: folder('src/deep'), copy: false });
    expect(questions.map((question) => [question.message, question.actions, question.checkbox.label])).toEqual([['Move \'app.ts\' into \'deep\'?', ['Move'], 'Don\'t ask again']]);
    expect(settings.confirmDragAndDrop).toBe(false);
    await gestures.dropRow({ from: appOnly, toDir: folder(''), copy: false });
    expect(questions).toHaveLength(1);
    expect(started.map((request) => request.op)).toEqual(['move', 'move']);
  });

  it('copies without asking when the modifier was held, and moves nothing on a cancel', async () => {
    await gestures.dropRow({ from: appOnly, toDir: folder('src/deep'), copy: true });
    expect(started.map((request) => request.op)).toEqual(['copy']);
    expect(await gestures.dropRow({ from: appOnly, toDir: folder('src/deep'), copy: false })).toEqual({ ok: false, reason: 'cancelled' });
    expect(started).toHaveLength(1);
  });

  it('asks once before moving several entries, naming each, then starts one transfer of all of them', async () => {
    answers.push({ action: 0, checked: false });
    const from = refsOf('src/deep', 'README.md', 'docs/a.md', 'b.ts');
    expect(await gestures.dropRow({ from, toDir: folder('lib'), copy: false })).toEqual({ ok: true, transferId: 1 });
    expect(questions).toEqual([{
      severity: 'info',
      message: 'Move 4 items into \'lib\'?',
      detail: process.platform === 'darwin' ? 'Open tabs follow the files. Hold Option while dropping to copy instead.' : 'Open tabs follow the files. Hold Ctrl while dropping to copy instead.',
      preview: ['deep/', 'README.md', 'a.md', 'b.ts'],
      actions: ['Move'],
      cancelLabel: 'Cancel',
      defaultAction: 0,
      checkbox: { label: 'Don\'t ask again', checked: false },
    }]);
    expect(started).toEqual([{ op: 'move', sources: sourcesOf('src/deep', 'README.md', 'docs/a.md', 'b.ts'), destination: { kind: 'project', projectKey: 'proj', relativeDir: 'lib' } }]);
    expect(settings.confirmDragAndDrop).toBe(true);
  });

  it('says Hold Option on macOS', async () => {
    gestures = new TransferGestures(gestureDeps({ platform: 'darwin' }));
    await gestures.dropRow({ from: refsOf('a.ts', 'b.ts'), toDir: folder('lib'), copy: false });
    await gestures.dropRow({ from: refsOf('a.ts'), toDir: folder('lib'), copy: false });
    expect(questions.map((question) => question.detail)).toEqual(['Open tabs follow the files. Hold Option while dropping to copy instead.', 'Open tabs follow the file. Hold Option while dropping to copy instead.']);
  });

  it('shows 7 names then how many more, a folder ending in /, and looks up only the names it shows', async () => {
    const looked: string[] = [];
    gestures = new TransferGestures(gestureDeps({
      kindOf: async (file) => {
        looked.push(file.relativePath);
        return file.relativePath.startsWith('d') ? 'dir' : 'file';
      },
    }));
    const names = [...Array.from({ length: 6 }, (_, index) => `f${index}.ts`), 'd6', ...Array.from({ length: 5 }, (_, index) => `d${index + 7}`)];
    await gestures.dropRow({ from: refsOf(...names), toDir: folder('lib'), copy: false });
    expect(questions[0]!.message).toBe('Move 12 items into \'lib\'?');
    expect(questions[0]!.preview).toEqual([...names.slice(0, 6), 'd6/', 'and 5 more']);
    expect(looked).toEqual(names.slice(0, 7));
  });

  it.each([['Cancel', { action: undefined, checked: true }], ['Escape', { action: undefined, checked: false }]] as const)('moves nothing on %s, and keeps asking', async (_what, answer) => {
    answers.push(answer);
    expect(await gestures.dropRow({ from: refsOf('a.ts', 'b.ts'), toDir: folder('lib'), copy: false })).toEqual({ ok: false, reason: 'cancelled' });
    expect(started).toEqual([]);
    expect(settings.confirmDragAndDrop).toBe(true);
  });

  it('names entries already in the folder as staying, and asks about the one left as about one entry', async () => {
    answers.push({ action: 0, checked: false });
    expect(await gestures.dropRow({ from: refsOf('src/app.ts', 'README.md'), toDir: folder('src'), copy: false })).toEqual({ ok: true, transferId: 1 });
    expect(questions.map((question) => [question.message, question.preview])).toEqual([['Move \'README.md\' into \'src\'?', undefined]]);
    expect(started).toEqual([{ op: 'move', sources: sourcesOf('README.md'), destination: { kind: 'project', projectKey: 'proj', relativeDir: 'src' }, stays: ['src/app.ts'] }]);
  });

  it('still asks about a drop while a listed name cannot be looked up, which shows without a slash', async () => {
    const logged: string[] = [];
    gestures = new TransferGestures(gestureDeps({
      kindOf: async (file) => {
        if (file.relativePath === 'gone') throw new Error('gone cannot be walked: missing');
        return 'dir';
      },
      log: (line) => logged.push(line),
    }));
    answers.push({ action: 0, checked: false });
    expect(await gestures.dropRow({ from: refsOf('docs', 'gone', 'out'), toDir: folder('lib'), copy: false })).toEqual({ ok: true, transferId: 1 });
    expect(questions.map((question) => question.preview)).toEqual([['docs/', 'gone', 'out/']]);
    expect(logged).toEqual(['[files] looking up gone failed: gone cannot be walked: missing']);
    expect(started).toHaveLength(1);
  });

  it('cancels a move whose entries are all already in the folder, with no question', async () => {
    expect(await gestures.dropRow({ from: refsOf('src/app.ts', 'src/deep'), toDir: folder('src'), copy: false })).toEqual({ ok: false, reason: 'cancelled' });
    expect(questions).toEqual([]);
    expect(started).toEqual([]);
  });

  it('copies several entries into their own folder as one copy that keeps both', async () => {
    await gestures.dropRow({ from: refsOf('src/app.ts', 'README.md'), toDir: folder('src'), copy: true });
    expect(started).toEqual([{ op: 'copy', sources: sourcesOf('src/app.ts', 'README.md'), destination: { kind: 'project', projectKey: 'proj', relativeDir: 'src' }, keepBothWithItself: true }]);
    expect(questions).toEqual([]);
  });

  it.each([false, true])('refuses the whole drop (copy %s) when an entry is the folder or holds it, before any question', async (copy) => {
    for (const toDir of ['src', 'src/deep']) {
      expect(await gestures.dropRow({ from: refsOf('README.md', 'src'), toDir: folder(toDir), copy }), toDir).toEqual({ ok: false, reason: 'refused' });
    }
    expect(notices).toEqual(Array(2).fill(`Damocles can't ${copy ? 'copy' : 'move'} 'src' into itself.`));
    expect(questions).toEqual([]);
    expect(started).toEqual([]);
  });

  it.each([false, true])('refuses more than MAX_COPY_IN_PATHS entries (copy %s) with a notice, before any question', async (copy) => {
    expect(await gestures.dropRow({ from: refsOf(...Array.from({ length: MAX_COPY_IN_PATHS + 1 }, (_, index) => `f${index}`)), toDir: folder('lib'), copy })).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual([copy
      ? `Damocles copies at most ${MAX_COPY_IN_PATHS} items at a time. Copy their folder instead, or fewer at once.`
      : `Damocles moves at most ${MAX_COPY_IN_PATHS} items at a time. Move their folder instead, or fewer at once.`]);
    expect(questions).toEqual([]);
    expect(started).toEqual([]);
  });

  it.each([
    ['moves every entry of a folder of the same name', ['src/app.ts', 'src/deep']],
    ['is not into itself for a folder of the same name', ['README.md', 'src']],
  ])('a drop into another project %s', async (_what, relativePaths) => {
    const other: Project = { key: 'other', fsPath: path.join(root, 'other'), name: 'other' };
    gestures = new TransferGestures(gestureDeps({ projects: () => [project, other] }));
    answers.push({ action: 0, checked: false });
    await gestures.dropRow({ from: refsOf(...relativePaths), toDir: { projectKey: 'other', relativePath: 'src' }, copy: false });
    expect(questions.map((question) => question.message)).toEqual(['Move 2 items into \'src\'?']);
    expect(started).toEqual([{ op: 'move', sources: sourcesOf(...relativePaths), destination: { kind: 'project', projectKey: 'other', relativeDir: 'src' } }]);
    expect(notices).toEqual([]);
  });

  it('refuses an offline project before any question', async () => {
    gestures = new TransferGestures(gestureDeps({ connected: (key) => key !== 'other', target: (key) => (key === 'other' ? { os: 'linux', host: 'prod-1' } : { os: process.platform }) }));
    expect(await gestures.dropRow({ from: refsOf('a.ts', 'b.ts'), toDir: { projectKey: 'other', relativePath: '' }, copy: false })).toEqual({ ok: false, reason: 'offline' });
    expect(notices).toEqual(['prod-1 is offline. Reconnect to copy files.']);
    expect(questions).toEqual([]);
  });
});

describe('copy in', () => {
  const drop = (paths: readonly string[], origin: 'drop' | 'paste' = 'drop', withoutPath = 0) => gestures.copyIn({ projectKey: 'proj', relativeDir: 'src', paths, withoutPath, origin });

  it('refuses a relative path, a missing one, and the destination or a folder holding it', async () => {
    for (const candidate of ['relative.txt', path.join(root, 'gone.txt'), project.fsPath, path.join(project.fsPath, 'src'), root]) {
      expect(await drop([candidate]), candidate).toEqual({ ok: false, reason: 'refused' });
    }
    expect(started).toEqual([]);
    expect(await drop([path.join(root, 'outside.txt'), path.join(project.fsPath, 'src', 'deep')])).toEqual({ ok: true, transferId: 1 });
  });

  it('refuses a drive or file system root, even toward a remote project, before anything walks it', async () => {
    gestures = new TransferGestures(gestureDeps({ target: () => ({ os: 'linux', host: 'prod-1' }), localPathOf: () => undefined }));
    expect(await drop([path.parse(root).root])).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual([`'${path.parse(root).root}' is a whole drive. Copy the folders in it instead.`]);
    expect(started).toEqual([]);
  });

  it('refuses with a notice when the destination folder is gone', async () => {
    gestures = new TransferGestures(gestureDeps({ localPathOf: () => path.join(root, 'gone') }));
    expect(await drop([path.join(root, 'outside.txt')])).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual([`'${path.join(root, 'gone')}' is no longer there or cannot be read.`]);
  });

  it('refuses more than MAX_COPY_IN_PATHS items with a notice', async () => {
    expect(await drop(Array.from({ length: MAX_COPY_IN_PATHS + 1 }, () => path.join(root, 'outside.txt')))).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual([`Damocles copies at most ${MAX_COPY_IN_PATHS} items at a time. Copy their folder instead, or fewer at once.`]);
    expect(started).toEqual([]);
  });

  it('refuses files with no disk path with a notice, and copies the rest', async () => {
    expect(await drop([], 'drop', 2)).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual(['2 of the dropped items are not files on this computer, such as an image from a web page, and were not copied.']);
    expect(await drop([path.join(root, 'outside.txt')], 'drop', 1)).toEqual({ ok: true, transferId: 1 });
  });

  it('confirms a paste of OS files, and Don\'t ask again stops the confirm', async () => {
    answers.push({ action: undefined, checked: true });
    expect(await drop([path.join(root, 'outside.txt')], 'paste')).toEqual({ ok: false, reason: 'cancelled' });
    expect(settings.confirmPasteNative).toBe(true);
    answers.push({ action: 0, checked: true });
    expect(await drop([path.join(root, 'outside.txt')], 'paste')).toEqual({ ok: true, transferId: 1 });
    expect(questions.map((question) => question.message)).toEqual(['Paste \'outside.txt\' into \'src\'?', 'Paste \'outside.txt\' into \'src\'?']);
    expect(settings.confirmPasteNative).toBe(false);
    await drop([path.join(root, 'outside.txt')], 'paste');
    expect(questions).toHaveLength(2);
  });

  it('refuses an offline project with the offline message before any question', async () => {
    gestures = new TransferGestures(gestureDeps({ connected: () => false, target: () => ({ os: 'linux', host: 'prod-1' }) }));
    expect(await drop([path.join(root, 'outside.txt')], 'paste')).toEqual({ ok: false, reason: 'offline' });
    expect(notices).toEqual(['prod-1 is offline. Reconnect to copy files.']);
    expect(questions).toEqual([]);
  });
});

describe('download', () => {
  // a remote project whose pickers answer saved and picked, recording what each was asked with
  function remoteDownloads(overrides: Partial<TransferGestureDeps> = {}): { readonly pickers: string[]; readonly remembered: string[] } {
    const pickers: string[] = [];
    const remembered: string[] = [];
    gestures = new TransferGestures(gestureDeps({
      target: () => ({ os: 'linux', host: 'prod-1' }),
      rememberDownloadFolder: async (folder) => {
        remembered.push(folder);
      },
      pickDownloadFile: async (defaultPath) => {
        pickers.push(`save ${defaultPath}`);
        return path.join(root, 'saved', 'renamed.ts');
      },
      pickDownloadFolder: async (defaultPath) => {
        pickers.push(`folder ${defaultPath ?? 'the OS default'}`);
        return path.join(root, 'picked');
      },
      ...overrides,
    }));
    return { pickers, remembered };
  }

  it('is refused on a local project', async () => {
    expect(await gestures.download(appOnly)).toEqual({ ok: false, reason: 'refused' });
    expect(await gestures.download(refsOf('src/app.ts', 'README.md'))).toEqual({ ok: false, reason: 'refused' });
  });

  it('downloads several files and folders into one picked folder as one transfer, in their order, with no Save dialog', async () => {
    const { pickers, remembered } = remoteDownloads({ lastDownloadFolder: () => path.join(root, 'last') });
    expect(await gestures.download(refsOf('src/deep', 'src/app.ts', 'README.md'))).toEqual({ ok: true, transferId: 1 });
    expect(pickers).toEqual([`folder ${path.join(root, 'last')}`]);
    expect(remembered).toEqual([path.join(root, 'picked')]);
    expect(started).toEqual([{ op: 'download', sources: sourcesOf('src/deep', 'src/app.ts', 'README.md'), destination: { kind: 'download', folder: path.join(root, 'picked') } }]);
    expect(notices).toEqual([]);
  });

  it('starts nothing and remembers no folder when the folder picker is cancelled', async () => {
    const { remembered } = remoteDownloads({ pickDownloadFolder: async () => undefined });
    expect(await gestures.download(refsOf('src/app.ts', 'README.md'))).toEqual({ ok: false, reason: 'cancelled' });
    expect(remembered).toEqual([]);
    expect(started).toEqual([]);
  });

  it.each([['one file', ['src/app.ts']], ['several files', ['src/app.ts', 'README.md']]])('of %s from an offline host is refused with the offline notice before the picker', async (_what, relativePaths) => {
    const { pickers } = remoteDownloads({ connected: () => false });
    expect(await gestures.download(refsOf(...relativePaths))).toEqual({ ok: false, reason: 'offline' });
    expect(notices).toEqual(['prod-1 is offline. Reconnect to copy files.']);
    expect(pickers).toEqual([]);
    expect(started).toEqual([]);
  });

  it('says why one entry was not downloaded when its lookup fails: its host went offline, or it cannot be read', async () => {
    let connected = true;
    const { pickers } = remoteDownloads({
      connected: () => connected,
      kindOf: async (file) => {
        connected = file.relativePath !== 'src/app.ts';
        throw new Error('the lookup failed');
      },
    });
    expect(await gestures.download(appOnly)).toEqual({ ok: false, reason: 'offline' });
    connected = true;
    expect(await gestures.download(refsOf('locked/b.ts'))).toEqual({ ok: false, reason: 'failed' });
    expect(notices).toEqual(['prod-1 is offline. Reconnect to copy files.', '\'b.ts\' is no longer there or cannot be read.']);
    expect(pickers).toEqual([]);
    expect(started).toEqual([]);
  });

  it('refuses more than MAX_COPY_IN_PATHS entries with a notice before the picker', async () => {
    const { pickers } = remoteDownloads();
    expect(await gestures.download(refsOf(...Array.from({ length: MAX_COPY_IN_PATHS + 1 }, (_, index) => `f${index}`)))).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual([`Damocles downloads at most ${MAX_COPY_IN_PATHS} items at a time. Download their folder instead, or fewer at once.`]);
    expect(pickers).toEqual([]);
    expect(started).toEqual([]);
  });

  it('saves a file through the Save dialog on the last folder, and a folder as <picked>/<name>', async () => {
    const remembered: string[] = [];
    const savedAt: string[] = [];
    gestures = new TransferGestures(gestureDeps({
      target: () => ({ os: 'linux', host: 'prod-1' }),
      lastDownloadFolder: () => remembered.at(-1),
      rememberDownloadFolder: async (folder) => {
        remembered.push(folder);
      },
      pickDownloadFile: async (defaultPath) => {
        savedAt.push(defaultPath);
        return path.join(root, 'saved', 'renamed.ts');
      },
      pickDownloadFolder: async (defaultPath) => {
        savedAt.push(defaultPath ?? 'the OS default');
        return path.join(root, 'picked');
      },
    }));
    await gestures.download(appOnly);
    await gestures.download(refsOf('src/deep'));
    // the first Save dialog opens in the OS default with the file's name, the folder picker then on the folder last used
    expect(savedAt).toEqual(['app.ts', path.join(root, 'saved')]);
    expect(remembered).toEqual([path.join(root, 'saved'), path.join(root, 'picked')]);
    expect(started.map((request) => request.destination)).toEqual([{ kind: 'download', folder: path.join(root, 'saved'), name: 'renamed.ts' }, { kind: 'download', folder: path.join(root, 'picked') }]);
  });
});

describe('a host whose Damocles server carries no transfers', () => {
  it('refuses every gesture before any dialog, with a notice naming the host', async () => {
    const pickers: string[] = [];
    gestures = new TransferGestures(gestureDeps({
      transfers: () => false,
      target: () => ({ os: 'linux', host: 'prod-1' }),
      pickToCopyIn: async () => {
        pickers.push('copy in');
        return undefined;
      },
      pickDownloadFile: async () => {
        pickers.push('save');
        return undefined;
      },
      pickDownloadFolder: async () => {
        pickers.push('folder');
        return undefined;
      },
    }));
    clipboard.set('copy', appOnly);
    expect(await gestures.copyIn({ projectKey: 'proj', relativeDir: 'src', paths: [path.join(root, 'outside.txt')], withoutPath: 0, origin: 'paste' })).toEqual({ ok: false, reason: 'refused' });
    expect(await gestures.pickCopyIn({ projectKey: 'proj', relativePath: 'src' })).toEqual({ ok: false, reason: 'refused' });
    expect(await gestures.dropRow({ from: appOnly, toDir: { projectKey: 'proj', relativePath: 'src/deep' }, copy: false })).toEqual({ ok: false, reason: 'refused' });
    expect(await gestures.paste({ projectKey: 'proj', relativePath: 'src/deep' })).toEqual({ ok: false, reason: 'refused' });
    expect(await gestures.download(appOnly)).toEqual({ ok: false, reason: 'refused' });
    expect(await gestures.download(refsOf('src/app.ts', 'README.md'))).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual(Array(6).fill('The Damocles server on prod-1 is too old to copy files. Reconnect to update it.'));
    expect(questions).toEqual([]);
    expect(pickers).toEqual([]);
    expect(started).toEqual([]);
  });
});

describe('download of a link', () => {
  it('is refused before the Save dialog, naming the link', async () => {
    const pickers: string[] = [];
    gestures = new TransferGestures(gestureDeps({
      target: () => ({ os: 'linux', host: 'prod-1' }),
      kindOf: async () => 'link',
      pickDownloadFile: async () => {
        pickers.push('save');
        return undefined;
      },
      pickDownloadFolder: async () => {
        pickers.push('folder');
        return undefined;
      },
    }));
    expect(await gestures.download(refsOf('src/latest'))).toEqual({ ok: false, reason: 'refused' });
    expect(notices).toEqual(['\'latest\' is a link. Download the file or folder it leads to instead.']);
    expect(pickers).toEqual([]);
  });
});
