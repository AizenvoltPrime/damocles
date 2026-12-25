import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noSessionFiles, testRemote, testWorkspaces, unretainedSpellings } from './test-workspaces';
import { projectKeyOf } from '../../../shared/project-location';
import type { ProjectWorkspace } from '../../workspace/project-workspace';
import { NotConnectedError, type Workspaces } from '../workspace/workspaces';
import { OutsideFilesUnsupportedError } from '../workspace/remote-workspace';
import { folderKey } from '../../../core/workspace-folders/folder-key';
import { createFakePlatform, type FakeFileWatcher, type FakePlatform } from '../../../__mocks__/fake-platform';
import { EDITOR_CONFIRM_DOCUMENT_BYTES, EDITOR_HARD_MAX_DOCUMENT_BYTES } from '../../../shared/types/messages';
import { settingsFileVersion } from '../../../core/config/settings-file';
import type { SettingsFileSaveOutcome } from '../../../core/chat-panel/settings-file-editor';
import { DEFAULT_SEARCH_EDITOR_CONFIG } from '../search/search-editor-format';
import { BackupStore, type BackupRecord } from '../documents/backups';
import type { MessageQuestion } from '../message-dialog';
import type { Confined, LinkRule, Project } from '../../local-services/confine';
import type { DiskState } from '../../workspace/search/types';
import { DocumentService, isDocumentDirty, pinnedReadRefusal, RefusedPathError, type Backups, type DocumentChange, type TextDocument, type ViewerDocument } from '../documents/document-service';
import { RootSpellings } from '../workspace/root-spellings';
import { englishText, LocalizedError } from '../../../shared/localized-text';
import { EngineUnavailableError, type SessionFileEngines } from '../documents/session-files';
import type { SessionFileWrite } from '../../../core/pi-session/session-store/session-file-write';

let root: string;
let projectDir: string;
let outside: string;
// the loopback host's ~/.damocles
let hostHome: string;
let platform: FakePlatform;
let asked: MessageQuestion[];
let answer: number | undefined;
let savePath: string | undefined;
// order: every backup call in sequence, a write with the text it backs up
let backups: { changed: string[]; removed: string[]; order: string[] };
// what an immediate backup write awaits before it counts as landed
let backupLands: () => Promise<void>;
let changes: DocumentChange[];
let logged: string[];
let service: DocumentService;
let project: Project;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-docs-')));
  projectDir = path.join(root, 'proj');
  outside = path.join(root, 'outside');
  hostHome = path.join(root, 'host', '.damocles');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  fs.mkdirSync(outside);
  project = { key: folderKey(projectDir), fsPath: projectDir, name: 'proj' };
  platform = createFakePlatform();
  asked = [];
  answer = 0;
  savePath = undefined;
  backups = { changed: [], removed: [], order: [] };
  backupLands = async () => undefined;
  changes = [];
  logged = [];
  const fakeBackups: Backups = {
    changed: (document) => {
      backups.changed.push(document.backupId);
      backups.order.push(`changed:${document.text}`);
    },
    writeNow: async (document) => {
      backups.order.push(`now:${document.text}`);
      await backupLands();
      return true;
    },
    remove: (backupId) => {
      backups.removed.push(backupId);
      backups.order.push('removed');
    },
  };
  service = new DocumentService({
    spellings: unretainedSpellings(),
    sessionFiles: noSessionFiles,
    render: englishText,
    hostLabel: (authority) => ({ hostId: authority, name: authority }),
    uploadsConflicted: () => undefined,
    warn: () => undefined,
    reopen: () => undefined,
    authorityOs: () => process.platform,
    projects: () => [project],
    workspaces: testWorkspaces({
      watchers: platform.fileWatchers,
      // the loopback host's workspace, whose home is its own
      remote: (authorityKey) => {
        if (authorityKey !== 'loopback') throw new Error(`${authorityKey} is not connected`);
        return testWorkspaces({ watchers: platform.fileWatchers, damoclesHome: hostHome }).local;
      },
    }),
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
    t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
    log: (line) => logged.push(line),
    pickSavePath: async () => savePath,
    backups: fakeBackups,
    settings: {
      locate: (scope) => (scope === 'project' ? path.join(projectDir, '.damocles', 'settings.json') : undefined),
      save: async (scope, filePath, content, baseVersion) => {
        await settingsWriting();
        if (settingsOutcome) return settingsOutcome;
        settingsSaves.push({ scope, filePath, content });
        settingsBaseVersions.push(baseVersion);
        return { ok: true, path: filePath, version: settingsFileVersion(content) };
      },
    },
  });
  service.onDidChange((change) => changes.push(change));
});

let settingsSaves: Array<{ scope: string; filePath: string; content: string }> = [];
let settingsBaseVersions: string[] = [];
// what the settings writer awaits before it writes
let settingsWriting: () => Promise<void> = async () => undefined;
// what the settings writer answers instead of writing
let settingsOutcome: SettingsFileSaveOutcome | undefined;
beforeEach(() => {
  settingsSaves = [];
  settingsBaseVersions = [];
  settingsWriting = async () => undefined;
  settingsOutcome = undefined;
});

// Runs swap once, right before the first fs.promises.open of target: a racer replacing a checked path before the open.
function swapBeforeOpen(target: string, swap: () => void): void {
  const original = fs.promises.open.bind(fs.promises);
  let swapped = false;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
    if (!swapped && String(file) === target && (flags === 'r+' || flags === 'wx')) {
      swapped = true;
      swap();
    }
    return original(file, flags, mode);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  service.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Lets a read open that waits on the FIFO at `fifo` go on, so a failing run leaves no thread blocked. */
function releaseFifo(fifo: string): void {
  try {
    fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
  } catch (err) {
    // ENXIO: nothing waits on it
    if ((err as NodeJS.ErrnoException).code !== 'ENXIO') throw err;
  }
}

function write(relativePath: string, content: string | Buffer): string {
  const file = path.join(projectDir, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

async function open(relativePath: string): Promise<TextDocument> {
  const result = await service.openProjectFile(project.key, relativePath);
  if (!result.ok || result.document.kind !== 'text') throw new Error(`not a text document: ${JSON.stringify(result)}`);
  return result.document;
}

async function saveText(document: TextDocument, text: string) {
  return service.save(document.id, document.version, text);
}

describe('encoding, byte order mark and line endings', () => {
  it('round-trips UTF-8 without a BOM and keeps CRLF', async () => {
    const file = write('src/a.ts', 'const a = 1;\r\nconst b = 2;\r\n');
    const document = await open('src/a.ts');
    expect(service.content(document.id)).toMatchObject({ kind: 'text', encoding: 'utf8', bom: false, eol: '\r\n', text: 'const a = 1;\r\nconst b = 2;\r\n' });

    expect(await saveText(document, 'const a = 2;\r\nconst b = 2;\r\n')).toEqual({ ok: true });
    expect(fs.readFileSync(file)).toEqual(Buffer.from('const a = 2;\r\nconst b = 2;\r\n'));
  });

  it('writes the document line ending even when the buffer text has another', async () => {
    const file = write('crlf.txt', 'one\r\ntwo\r\n');
    const document = await open('crlf.txt');
    expect(await saveText(document, 'one\ntwo\nthree\n')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('one\r\ntwo\r\nthree\r\n');
  });

  it('keeps a UTF-8 BOM', async () => {
    const file = write('bom.ts', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x\r\n')]));
    const document = await open('bom.ts');
    expect(service.content(document.id)).toMatchObject({ text: 'x\r\n', encoding: 'utf8', bom: true });
    await saveText(document, 'yé\r\n');
    expect(fs.readFileSync(file)).toEqual(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('yé\r\n')]));
  });

  it.each([
    ['utf16le', [0xff, 0xfe], (text: string) => Buffer.from(text, 'utf16le')],
    ['utf16be', [0xfe, 0xff], (text: string) => Buffer.from(text, 'utf16le').swap16()],
  ] as const)('round-trips %s with its BOM', async (encoding, bom, encode) => {
    const file = write(`${encoding}.txt`, Buffer.concat([Buffer.from(bom), encode('héllo\nwörld\n')]));
    const document = await open(`${encoding}.txt`);
    expect(service.content(document.id)).toMatchObject({ text: 'héllo\nwörld\n', encoding, bom: true, eol: '\n' });
    await saveText(document, 'αβγ\n');
    expect(fs.readFileSync(file)).toEqual(Buffer.concat([Buffer.from(bom), encode('αβγ\n')]));
  });

  it('opens text that is not valid UTF-8 read-only and refuses to save it', async () => {
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    const file = write('latin1.txt', bytes);
    const document = await open('latin1.txt');
    expect(document.readOnlyReason).toBe('encoding');
    expect(await saveText(document, 'changed')).toEqual({ ok: false, reason: 'readOnly' });
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('refuses a save whose encoded bytes pass the document limit', async () => {
    write('big.txt', 'x');
    const document = await open('big.txt');
    const result = await saveText(document, 'é'.repeat(EDITOR_HARD_MAX_DOCUMENT_BYTES / 2 + 1));
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.readFileSync(path.join(projectDir, 'big.txt'), 'utf8')).toBe('x');
  });
});

describe('kinds', () => {
  it('previews an image from a data URL, SVG included, and shows binary files as not displayed', async () => {
    write('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]));
    write('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    write('blob.bin', Buffer.from([1, 0, 2]));
    const png = await service.openProjectFile(project.key, 'logo.png');
    const svg = await service.openProjectFile(project.key, 'icon.svg');
    const blob = await service.openProjectFile(project.key, 'blob.bin');
    if (!png.ok || !svg.ok || !blob.ok) throw new Error('open failed');
    expect(service.content(png.document.id)).toMatchObject({ kind: 'image', dataUrl: `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]).toString('base64')}` });
    expect(service.content(svg.document.id)).toMatchObject({ kind: 'image' });
    expect((service.content(svg.document.id) as { dataUrl: string }).dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(service.content(blob.document.id)).toEqual({ kind: 'notDisplayed', documentId: blob.document.id, reason: 'binary', bytes: 3 });
  });

  it('opens a path core names outside every project editable, and saves it through writeOutside of its path', async () => {
    const file = path.join(outside, 'agent.ts');
    fs.writeFileSync(file, 'x');
    const writes = vi.spyOn((service as unknown as { deps: { workspaces: Workspaces } }).deps.workspaces.local.files, 'writeOutside');
    const document = await service.openNamedPath('local', file);
    expect(document).toMatchObject({ kind: 'text', readOnlyReason: undefined, location: { path: file, outside: 'path' } });
    expect(await service.save(document.id, 1, 'y')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('y');
    expect(writes.mock.calls.map(([filePath]) => filePath)).toEqual([file]);
  });

  it('opens a path core names inside a project writable, with its place in the project', async () => {
    const file = write('src/core.ts', 'x');
    expect(await service.openNamedPath('local', file)).toMatchObject({ readOnlyReason: undefined, location: { projectKey: project.key, relativePath: 'src/core.ts' } });
  });

  it('opens in-memory text read-only as a snapshot', () => {
    expect(service.openMemory('HEAD:a.ts', 'x', { untitled: false })).toMatchObject({ readOnlyReason: 'snapshot' });
  });
});

describe('confinement', () => {
  it.each([['../outside/x.txt'], ['src/../../outside/x.txt'], ['<absolute>'], ['/etc/passwd'], ['C:x.txt'], ['C:\\x.txt'], ['\\\\server\\share\\x'], ['src\\a.ts'], ['a\0b'], ['a:b'], ['']])(
    'refuses %j',
    async (named) => {
      fs.writeFileSync(path.join(outside, 'x.txt'), 'secret');
      const relativePath = named === '<absolute>' ? path.join(outside, 'x.txt') : named;
      expect(await service.openProjectFile(project.key, relativePath)).toEqual({ ok: false, reason: 'outside' });
    },
  );

  it('refuses a project key main does not list', async () => {
    write('a.ts', 'x');
    expect(await service.openProjectFile(folderKey(outside), 'a.ts')).toEqual({ ok: false, reason: 'outside' });
  });

  it('follows a symlink and a junction that lead outside the project, and names each document by the path through its link', async () => {
    const secret = path.join(outside, 'secret.txt');
    fs.writeFileSync(secret, 'secret');
    fs.writeFileSync(path.join(outside, 'notes.md'), '# notes');
    fs.symlinkSync(secret, path.join(projectDir, 'link.ts'), 'file');
    fs.symlinkSync(outside, path.join(projectDir, 'junction'), 'junction');
    write('src/real.ts', 'inside');
    fs.symlinkSync(path.join(projectDir, 'src', 'real.ts'), path.join(projectDir, 'inner.md'), 'file');

    const linked = await service.openProjectFile(project.key, 'link.ts');
    expect(linked).toMatchObject({ ok: true, document: { kind: 'text', text: 'secret', name: 'link.ts', languageId: 'typescript', location: { path: secret, projectKey: project.key, relativePath: 'link.ts' } } });
    expect(await service.openProjectFile(project.key, 'junction/notes.md')).toMatchObject({ ok: true, document: { name: 'notes.md', location: { path: path.join(outside, 'notes.md'), relativePath: 'junction/notes.md' } } });
    // one document per file: a second path to it shows the first one's document
    expect(await service.openProjectFile(project.key, 'junction/secret.txt')).toMatchObject({ ok: true, document: { id: linked.ok ? linked.document.id : '' } });
    // a link that stays inside is named by its own last segment too
    expect(await service.openProjectFile(project.key, 'inner.md')).toMatchObject({ ok: true, document: { name: 'inner.md', languageId: 'markdown', location: { path: path.join(projectDir, 'src', 'real.ts'), relativePath: 'inner.md' } } });
  });

  it.runIf(process.platform === 'win32')('refuses a link to a network share or WSL path as share, and never reaches its host', async () => {
    const lstat = vi.spyOn(fs.promises, 'lstat');
    const realpath = vi.spyOn(fs.promises, 'realpath');
    fs.symlinkSync('\\\\damocles-test-host\\share\\x.ts', path.join(projectDir, 'share.ts'), 'file');
    fs.symlinkSync('\\\\wsl.localhost\\Ubuntu\\home\\x.ts', path.join(projectDir, 'wsl.ts'), 'file');
    expect(await service.openProjectFile(project.key, 'share.ts')).toEqual({ ok: false, reason: 'outside', refusal: 'share' });
    expect(await service.openProjectFile(project.key, 'wsl.ts')).toEqual({ ok: false, reason: 'outside', refusal: 'share' });
    const unc = (call: unknown[]): boolean => /^[\\/]{2}/.test(String(call[0]));
    expect(lstat.mock.calls.filter(unc)).toEqual([]);
    expect(realpath.mock.calls.filter(unc)).toEqual([]);
  });

  it('reports a missing file as missing', async () => {
    expect(await service.openProjectFile(project.key, 'none.ts')).toEqual({ ok: false, reason: 'missing' });
  });
});

describe('save, conflicts and reloads', () => {
  it('writes in place, so a hard link sees the saved text', async () => {
    const file = write('linked.txt', 'one');
    const other = path.join(projectDir, 'other.txt');
    fs.linkSync(file, other);
    const document = await open('linked.txt');
    await saveText(document, 'two');
    expect(fs.readFileSync(other, 'utf8')).toBe('two');
  });

  it('refuses a save when the disk changed, keeps the text, and overwrites only after the user confirms', async () => {
    const file = write('c.ts', 'base');
    const document = await open('c.ts');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, 'theirs');

    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'conflict' });
    expect(document).toMatchObject({ conflict: true, text: 'mine' });
    expect(fs.readFileSync(file, 'utf8')).toBe('theirs');

    answer = undefined;
    expect(await service.overwrite(document.id)).toEqual({ ok: false, reason: 'cancelled' });
    expect(fs.readFileSync(file, 'utf8')).toBe('theirs');

    answer = 0;
    expect(await service.overwrite(document.id)).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    expect(document.conflict).toBe(false);
    expect(asked).toHaveLength(2);
  });

  it('names a file with control and bidi characters by their escapes in the Overwrite question', async () => {
    const file = write('a\u202Eb.ts', 'base');
    const document = await open('a\u202Eb.ts');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, 'theirs');
    answer = undefined;
    await service.overwrite(document.id);
    expect(asked.at(-1)?.message).toBe('Overwrite a\\u{202E}b.ts?');
  });

  it('does not call a touch that keeps the bytes a conflict', async () => {
    const file = write('touch.ts', 'same');
    const document = await open('touch.ts');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(await saveText(document, 'new')).toEqual({ ok: true });
  });

  it('answers whether a file of an authority has a document with unsaved changes, by the path as that host compares it', async () => {
    const file = write('d.ts', 'disk');
    const document = await open('d.ts');
    expect(await service.isFileDirty('local', file)).toBe(false);
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    expect(await service.isFileDirty('local', file)).toBe(true);
    expect(await service.isFileDirty('local', process.platform === 'win32' ? file.toUpperCase() : file)).toBe(true);
    expect(await service.isFileDirty('ssh+h1', file)).toBe(false);
    expect(await service.isFileDirty('local', write('e.ts', 'other'))).toBe(false);
  });

  it('answers for a file of a project whose folder is a link, named in the link\'s spelling, as the file its document opened', async () => {
    const link = path.join(root, 'proj-link');
    fs.symlinkSync(projectDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    project = { key: folderKey(link), fsPath: link, name: 'proj' };
    const file = write('d.ts', 'disk');
    write('e.ts', 'clean');
    const document = await open('d.ts');
    expect(folderKey(document.location!.path)).toBe(folderKey(file));
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });

    expect(await service.isFileDirty('local', path.join(link, 'd.ts'))).toBe(true);
    expect(await service.isFileDirty('local', path.join(link, 'src', '..', 'd.ts'))).toBe(true);
    expect(await service.isFileDirty('local', file)).toBe(true);
    expect(await service.isFileDirty('local', path.join(link, 'e.ts'))).toBe(false);
  });

  it('reloads a clean buffer in place on a watcher event and flags a dirty one', async () => {
    const file = write('w.ts', 'one');
    const document = await open('w.ts');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');

    fs.writeFileSync(file, 'two');
    watcher.fireChange(file);
    await waitFor(() => document.text === 'two');
    expect(document.version).toBe(2);
    expect(changes).toContainEqual({ documentId: document.id, content: true });

    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, 'three');
    watcher.fireChange(file);
    await waitFor(() => document.conflict);
    expect(document.text).toBe('mine');

    await service.revert(document.id);
    expect(document).toMatchObject({ text: 'three', conflict: false, version: 3 });
    expect(backups.removed).toContain(document.backupId);
  });

  it('drops an edit made against text main has since replaced', async () => {
    write('v.ts', 'one');
    const document = await open('v.ts');
    service.edit(document.id, { version: document.version + 1, seq: 1, text: 'stale', overReload: false });
    expect(document.text).toBe('one');
    service.edit(document.id, { version: document.version, seq: 1, text: 'fresh', overReload: false });
    expect(document.text).toBe('fresh');
    expect(backups.changed).toEqual([document.backupId]);
  });

  it('applies the shell\'s changes message after message, and reads as clean once an undo brings back the disk text', async () => {
    write('inc.ts', 'one two');
    const document = await open('inc.ts');
    expect(service.edit(document.id, { version: document.version, seq: 1, changes: [{ offset: 3, length: 0, text: '!' }] })).toBe(false);
    expect(document.text).toBe('one! two');
    expect(isDocumentDirty(document)).toBe(true);
    expect(backups.changed).toEqual([document.backupId]);
    service.edit(document.id, { version: document.version, seq: 2, changes: [{ offset: 3, length: 1, text: '' }] });
    expect(document.text).toBe('one two');
    expect(isDocumentDirty(document)).toBe(false);
    expect(backups.removed).toContain(document.backupId);
    expect(service.content(document.id)).toMatchObject({ editSeq: 2 });
  });

  it('applies a batch in the order Monaco gives it: an edit\'s changes from the bottom up, then the next edit\'s', async () => {
    write('batch.ts', 'aXbXc');
    const document = await open('batch.ts');
    const replaceAll = [{ offset: 3, length: 1, text: '--' }, { offset: 1, length: 1, text: '--' }];
    service.edit(document.id, { version: document.version, seq: 1, changes: [...replaceAll, { offset: 7, length: 0, text: '!' }] });
    expect(document.text).toBe('a--b--c!');
  });

  it('asks for the whole buffer once at a seq gap, applies no change until it arrives, then follows the changes again', async () => {
    write('gap.ts', 'one');
    const document = await open('gap.ts');
    expect(service.edit(document.id, { version: document.version, seq: 2, changes: [{ offset: 3, length: 0, text: '!' }] })).toBe(true);
    expect(service.edit(document.id, { version: document.version, seq: 3, changes: [{ offset: 4, length: 0, text: '?' }] })).toBe(false);
    expect(document.text).toBe('one');
    expect(service.edit(document.id, { version: document.version, seq: 4, text: 'one!?', overReload: false })).toBe(false);
    expect(document).toMatchObject({ text: 'one!?', conflict: false, editSeq: 4 });
    service.edit(document.id, { version: document.version, seq: 5, changes: [{ offset: 5, length: 0, text: '.' }] });
    expect(document.text).toBe('one!?.');
    expect(service.edit(document.id, { version: document.version, seq: 7, changes: [{ offset: 0, length: 1, text: '' }] })).toBe(true);
  });

  it('follows a reloaded shell, which starts from main\'s text and edit counter, while a resync it never answered is pending', async () => {
    write('reloaded.ts', 'one');
    const document = await open('reloaded.ts');
    expect(service.edit(document.id, { version: document.version, seq: 3, changes: [{ offset: 3, length: 0, text: '!' }] })).toBe(true);
    const { editSeq } = service.content(document.id) as { editSeq: number };
    service.edit(document.id, { version: document.version, seq: editSeq + 1, changes: [{ offset: 3, length: 0, text: '?' }] });
    expect(document.text).toBe('one?');
    expect(service.edit(document.id, { version: document.version, seq: editSeq + 3, changes: [] })).toBe(true);
  });

  it('refuses a batch with a change outside the text, or a malformed edit, applying none of it, and asks for the whole buffer', async () => {
    write('range.ts', 'abc');
    const document = await open('range.ts');
    expect(service.edit(document.id, { version: document.version, seq: 1, changes: [{ offset: 0, length: 1, text: 'x' }, { offset: 3, length: 1, text: '' }] })).toBe(true);
    expect(document).toMatchObject({ text: 'abc', editSeq: 0 });
    expect(backups.changed).toEqual([]);
    service.edit(document.id, { version: document.version, seq: 2, text: 'abc', overReload: false });
    expect(service.edit(document.id, undefined)).toBe(true);
    expect(document.text).toBe('abc');
  });

  it('drops changes typed over a reload without asking, and takes the whole buffer the shell sends over the reload as a conflict', async () => {
    const file = write('race-changes.ts', 'one');
    const document = await open('race-changes.ts');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    fs.writeFileSync(file, 'two');
    watcher.fireChange(file);
    await waitFor(() => document.text === 'two');
    expect(service.edit(document.id, { version: 1, seq: 1, changes: [{ offset: 3, length: 0, text: '!' }] })).toBe(false);
    expect(document.text).toBe('two');
    expect(service.edit(document.id, { version: 2, seq: 2, text: 'one!', overReload: true })).toBe(false);
    expect(document).toMatchObject({ text: 'one!', diskText: 'two', conflict: true });
    expect(await saveText(document, 'one!')).toEqual({ ok: false, reason: 'conflict' });
  });

  it('saves the text the changes built', async () => {
    const file = write('built.ts', 'one');
    const document = await open('built.ts');
    service.edit(document.id, { version: document.version, seq: 1, changes: [{ offset: 3, length: 0, text: '!' }] });
    expect(await saveText(document, document.text)).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('one!');
    expect(isDocumentDirty(document)).toBe(false);
  });

  it('takes no edit, and asks for nothing, for a read-only document', async () => {
    write('ro.ts', 'one');
    const document = await open('ro.ts');
    document.readOnlyReason = 'encoding';
    expect(service.edit(document.id, { version: document.version, seq: 5, changes: [{ offset: 0, length: 0, text: 'x' }] })).toBe(false);
    expect(document.text).toBe('one');
  });

  it('keeps a keystroke typed over a clean-buffer reload as a dirty buffer in conflict, never as an edit of the new text', async () => {
    const file = write('race-reload.ts', 'one');
    const document = await open('race-reload.ts');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    fs.writeFileSync(file, 'two');
    watcher.fireChange(file);
    await waitFor(() => document.text === 'two');
    expect(service.content(document.id)).toMatchObject({ version: 2, editSeq: 0 });

    // The keystroke the shell sent before the reload reached it arrives after, for the replaced version; the shell kept it
    // and reports it again over the reload.
    service.edit(document.id, { version: 1, seq: 1, text: 'one!', overReload: false });
    expect(document.text).toBe('two');
    service.edit(document.id, { version: 2, seq: 2, text: 'one!', overReload: true });
    expect(document).toMatchObject({ text: 'one!', diskText: 'two', conflict: true });
    expect(service.content(document.id)).toMatchObject({ editSeq: 2 });
    expect(await saveText(document, 'one!')).toEqual({ ok: false, reason: 'conflict' });
    expect(fs.readFileSync(file, 'utf8')).toBe('two');
  });

  it('takes a keystroke typed over a reload that left the text as on disk as a clean buffer', async () => {
    const file = write('race-same.ts', 'one');
    const document = await open('race-same.ts');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    fs.writeFileSync(file, 'two');
    watcher.fireChange(file);
    await waitFor(() => document.text === 'two');
    service.edit(document.id, { version: 2, seq: 1, text: 'two', overReload: true });
    expect(document).toMatchObject({ text: 'two', conflict: false });
  });

  it('keeps the text of a deleted file as an orphaned buffer, clean until edited, that a save recreates', async () => {
    const file = write('gone.ts', 'kept');
    const document = await open('gone.ts');
    changes.length = 0;
    fs.rmSync(file);
    platform.fileWatchers.watcher(path.dirname(file), '*').fireDelete(file);
    await waitFor(() => document.orphaned);
    expect(changes).toEqual([{ documentId: document.id, content: false }]);
    expect(document.text).toBe('kept');
    expect(isDocumentDirty(document)).toBe(false);
    expect(backups.changed).toEqual([]);
    expect(await saveText(document, 'kept')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('kept');
    expect(document.orphaned).toBe(false);
  });

  it('reads each open file of a folder again once its paused watches resumed, one that moved away with it then deleted', async () => {
    const moved = write('src/moved.ts', 'old');
    write('src/changed.ts', 'one');
    const documents = [await open('src/moved.ts'), await open('src/changed.ts'), await open(path.relative(projectDir, write('beside.ts', 'one')))];
    fs.renameSync(moved, path.join(outside, 'moved.ts'));
    write('src/changed.ts', 'two');
    write('beside.ts', 'two');
    service.watchesResumed(path.join(projectDir, 'src'));
    await waitFor(() => documents[0]!.orphaned && documents[1]!.text === 'two');
    expect(documents[0]!.text).toBe('old');
    // outside the folder, whose watch never stopped
    expect(documents[2]!.text).toBe('one');
  });

  it('turns an orphaned buffer dirty only by an edit, and clears the mark once the file is back', async () => {
    const file = write('gone.ts', 'kept');
    const document = await open('gone.ts');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    fs.rmSync(file);
    watcher.fireDelete(file);
    await waitFor(() => document.orphaned);
    service.edit(document.id, { version: document.version, seq: 1, text: 'kept!', overReload: false });
    expect(isDocumentDirty(document)).toBe(true);
    fs.writeFileSync(file, 'kept!');
    watcher.fireCreate(file);
    await waitFor(() => !document.orphaned);
    expect(isDocumentDirty(document)).toBe(false);

    write('other.ts', 'x');
    const clean = await open('other.ts');
    const otherWatcher = platform.fileWatchers.watcher(projectDir, '*');
    fs.rmSync(path.join(projectDir, 'other.ts'));
    otherWatcher.fireDelete(path.join(projectDir, 'other.ts'));
    await waitFor(() => clean.orphaned);
    write('other.ts', 'x');
    otherWatcher.fireCreate(path.join(projectDir, 'other.ts'));
    await waitFor(() => !clean.orphaned);
    expect(clean.text).toBe('x');
  });
});

describe('reads of an open document reach only the file it opened', () => {
  // Links nothing may follow: a stat, realpath or open at or under one, and any call on a UNC path, is recorded and throws
  // instead of reaching the network (as in confine.test.ts).
  let guarded: string[];
  let followed: string[];
  let fakeTargets: Map<string, string>;

  beforeEach(() => {
    guarded = [];
    followed = [];
    fakeTargets = new Map();
    const follows = (file: string, linksToo: boolean): boolean => {
      const key = folderKey(file);
      if (!/^[\\/]{2}/.test(file) && !(linksToo && guarded.some((link) => key === folderKey(link) || key.startsWith(`${folderKey(link)}${path.sep}`)))) return false;
      followed.push(file);
      return true;
    };
    const guard = <F extends (file: fs.PathLike, ...rest: never[]) => Promise<unknown>>(name: 'stat' | 'realpath' | 'open' | 'lstat', original: F): void => {
      vi.spyOn(fs.promises, name).mockImplementation((async (file: fs.PathLike, ...rest: never[]) => {
        if (follows(String(file), name !== 'lstat')) throw new Error(`followed ${String(file)}`);
        return original(file, ...rest);
      }) as never);
    };
    guard('stat', fs.promises.stat.bind(fs.promises));
    guard('realpath', fs.promises.realpath.bind(fs.promises));
    guard('open', fs.promises.open.bind(fs.promises));
    guard('lstat', fs.promises.lstat.bind(fs.promises));
    const readlink = fs.promises.readlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) => fakeTargets.get(folderKey(String(file))) ?? readlink(file)) as typeof fs.promises.readlink);
  });

  // Lets a watcher reload that does nothing visible run to its end.
  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

  it.runIf(process.platform === 'win32')('a file replaced by a link to a share: the reload, Revert, Save, Overwrite and Compare never touch the share', async () => {
    const file = write('a.ts', 'one');
    const document = await open('a.ts');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    // A real junction (no privilege needed) whose readlink answers a UNC path.
    fs.mkdirSync(path.join(projectDir, 'real'));
    fs.rmSync(file);
    fs.symlinkSync(path.join(projectDir, 'real'), file, 'junction');
    fakeTargets.set(folderKey(file), '\\\\server\\share\\x');
    guarded.push(file);

    platform.fileWatchers.watcher(projectDir, '*').fireChange(file);
    await settled();
    expect(await service.revert(document.id)).toMatchObject({ ok: false, reason: 'failed' });
    expect(await saveText(document, 'mine')).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('a.ts') });
    answer = 0;
    expect(await service.overwrite(document.id)).toMatchObject({ ok: false, reason: 'failed' });
    expect(await service.diskText(document.id)).toBe('');
    expect(document.text).toBe('mine');
    expect(followed).toEqual([]);
  });

  it('a file replaced by a link to a file outside the project: no read takes its text and no write reaches it', async () => {
    const file = write('a.ts', 'one');
    const document = await open('a.ts');
    const secret = path.join(outside, 'secret.txt');
    fs.writeFileSync(secret, 'secret');
    fs.rmSync(file);
    fs.symlinkSync(secret, file, 'file');

    platform.fileWatchers.watcher(projectDir, '*').fireChange(file);
    await settled();
    expect(document.text).toBe('one');
    expect(await service.revert(document.id)).toMatchObject({ ok: false, reason: 'failed' });
    expect(await service.diskText(document.id)).toBe('');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    expect(await saveText(document, 'mine')).toMatchObject({ ok: false, reason: 'failed' });
    expect(document.text).toBe('mine');
    expect(fs.readFileSync(secret, 'utf8')).toBe('secret');
  });
});

describe('a Files rename', () => {
  it('moves every document at or under the renamed path, keeping its id, buffer and backup, and saves to the new file', async () => {
    write('src/notes.txt', 'one');
    write('src/deep/a.ts', 'a');
    write('srcx/b.ts', 'b');
    const notes = await open('src/notes.txt');
    const deep = await open('src/deep/a.ts');
    const sibling = await open('srcx/b.ts');
    service.edit(notes.id, { version: notes.version, seq: 1, text: 'one, edited', overReload: false });
    backups.changed.length = 0;

    expect(await renameOnDisk('src/notes.txt', 'src/renamed.ts')).toEqual({ ok: true, relativePath: 'src/renamed.ts' });
    expect(service.get(notes.id)).toBe(notes);
    expect(notes.location).toMatchObject({ projectKey: project.key, relativePath: 'src/renamed.ts', path: path.join(projectDir, 'src', 'renamed.ts') });
    expect(notes).toMatchObject({ name: 'renamed.ts', languageId: 'typescript', text: 'one, edited', orphaned: false });
    expect(isDocumentDirty(notes)).toBe(true);
    expect(backups.changed).toEqual([notes.backupId]);
    // the old file's delete reaches the watcher late and changes nothing
    platform.fileWatchers.watcher(path.join(projectDir, 'src'), '*').fireDelete(path.join(projectDir, 'src', 'notes.txt'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notes.orphaned).toBe(false);
    expect(await saveText(notes, 'one, edited')).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(projectDir, 'src', 'renamed.ts'), 'utf8')).toBe('one, edited');
    expect(fs.existsSync(path.join(projectDir, 'src', 'notes.txt'))).toBe(false);

    await renameOnDisk('src', 'lib');
    expect(deep.location?.relativePath).toBe('lib/deep/a.ts');
    expect(notes.location?.relativePath).toBe('lib/renamed.ts');
    expect(sibling.location?.relativePath).toBe('srcx/b.ts');
  });

  it.each([
    ['from Files', (file: string) => service.openProjectFile(project.key, path.basename(file))],
    ['by its path', async (file: string) => ({ ok: true as const, document: await service.openNamedPath('local', file) })],
  ])('waits for a file open %s in flight, so the document that open makes is the one that moves, and an open of the new name finds it', async (_label, openFile) => {
    const fresh = write('fresh.ts', '');
    const stat = holdStat(fresh);
    const opening = openFile(fresh);
    await stat.reached;
    const renaming = renameOnDisk('fresh.ts', 'renamed.ts');
    stat.release();
    const opened = await opening;
    expect(await renaming).toEqual({ ok: true, relativePath: 'renamed.ts' });
    if (!opened.ok) throw new Error('not opened');
    expect(opened.document).toMatchObject({ name: 'renamed.ts', location: { relativePath: 'renamed.ts' }, orphaned: false });
    expect(await service.openProjectFile(project.key, 'renamed.ts')).toEqual({ ok: true, document: opened.document });
    expect(service.all()).toEqual([opened.document]);
  });

  it('holds an open of the new name that starts while the rename runs until the moved document is there', async () => {
    write('notes.ts', 'kept');
    const notes = await open('notes.ts');
    service.edit(notes.id, { version: notes.version, seq: 1, text: 'kept, edited', overReload: false });
    let renamed!: () => void;
    const onDisk = new Promise<void>((resolve) => { renamed = resolve; });
    const renaming = service.rename(project.key, 'notes.ts', async () => {
      fs.renameSync(path.join(projectDir, 'notes.ts'), path.join(projectDir, 'renamed.ts'));
      await onDisk;
      return { ok: true, relativePath: 'renamed.ts' };
    });
    const opening = service.openProjectFile(project.key, 'renamed.ts');
    renamed();
    await renaming;
    expect(await opening).toEqual({ ok: true, document: notes });
    expect(notes).toMatchObject({ name: 'renamed.ts', text: 'kept, edited', orphaned: false });
    expect(isDocumentDirty(notes)).toBe(true);
  });

  it('gives two opens of one file in flight one document', async () => {
    const file = write('twice.ts', 'x');
    const stat = holdStat(file);
    const first = service.openProjectFile(project.key, 'twice.ts');
    await stat.reached;
    const second = service.openProjectFile(project.key, 'twice.ts');
    stat.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok && b.ok && a.document === b.document).toBe(true);
    expect(service.all()).toHaveLength(1);
  });

  it.each([
    ['while the rename is on disk and before the documents move, read to the end', 'settled'],
    ['while the rename is on disk, its read still in flight as the documents move', 'inFlight'],
    ['after the documents moved', 'after'],
  ] as const)('keeps one renamed document with its text and dirty state when the old name\'s delete reaches the watcher %s', async (_label, when) => {
    const old = write('src/old.ts', 'disk');
    const document = await open('src/old.ts');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    const watcher = platform.fileWatchers.watcher(path.dirname(old), '*');
    await service.rename(project.key, 'src/old.ts', async () => {
      fs.renameSync(old, path.join(projectDir, 'src', 'new.ts'));
      if (when !== 'after') watcher.fireDelete(old);
      if (when === 'settled') await waitFor(() => document.orphaned);
      return { ok: true, relativePath: 'src/new.ts' };
    });
    if (when === 'after') watcher.fireDelete(old);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document).toMatchObject({ name: 'new.ts', location: { relativePath: 'src/new.ts' }, text: 'mine', orphaned: false });
    expect(isDocumentDirty(document)).toBe(true);
    expect(service.all()).toEqual([document]);
  });
});

// A Files rename of `from` to `to` on disk, as the file tree makes it.
function renameOnDisk(from: string, to: string) {
  return service.rename(project.key, from, async () => {
    fs.renameSync(path.join(projectDir, ...from.split('/')), path.join(projectDir, ...to.split('/')));
    return { ok: true, relativePath: to };
  });
}

// Holds the first fs.promises.stat of target until released: a file open in flight.
function holdStat(target: string): { readonly reached: Promise<void>; release(): void } {
  const original = fs.promises.stat.bind(fs.promises);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  let holding = true;
  vi.spyOn(fs.promises, 'stat').mockImplementation(async (file, options) => {
    if (holding && String(file) === target) {
      holding = false;
      reach();
      await held;
    }
    return original(file, options as never) as never;
  });
  return { reached, release };
}

// Runs swap once, right after the nth fs.promises.realpath of target resolves: a racer replacing the file between the
// realpath check and the open.
function swapAfterRealpath(target: string, swap: () => void, nth = 1): void {
  const original = fs.promises.realpath.bind(fs.promises);
  let seen = 0;
  vi.spyOn(fs.promises, 'realpath').mockImplementation(async (file, options) => {
    const resolved = await original(file, options);
    if (String(file) === target && ++seen === nth) swap();
    return resolved;
  });
}

// Runs swap once, right after the exclusive create of target returned its handle.
function swapAfterExclusiveCreate(target: string, swap: () => void): void {
  const original = fs.promises.open.bind(fs.promises);
  let swapped = false;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await original(file, flags, mode);
    if (!swapped && String(file) === target && flags === 'wx') {
      swapped = true;
      swap();
    }
    return handle;
  });
}

describe('writes against a racer', () => {
  it('refuses to write through a link swapped in for the file between the realpath check and the open', async () => {
    const file = write('race2.ts', 'base');
    const secret = path.join(outside, 'secret2.txt');
    fs.writeFileSync(secret, 'secret');
    const document = await open('race2.ts');
    // The save's disk read confines the file first; the second realpath is the write's.
    swapAfterRealpath(file, () => {
      fs.rmSync(file);
      fs.symlinkSync(secret, file, 'file');
    }, 2);
    expect(await saveText(document, 'pwned')).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.readFileSync(secret, 'utf8')).toBe('secret');
  });

  // Windows cannot rename a folder holding an open file, so the racer is simulated: after the exclusive create the path
  // resolves elsewhere and names another file (what a junction swapped in for the folder would show).
  it('removes a refused new file only while its path still names that file, never another one', async () => {
    const document = service.openMemory('untitled.ts', 'new', { untitled: true });
    const target = path.join(projectDir, 'gen2', 'new.ts');
    fs.mkdirSync(path.dirname(target));
    savePath = target;
    let created = false;
    swapAfterExclusiveCreate(target, () => { created = true; });
    const realpath = fs.promises.realpath.bind(fs.promises);
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async (file, options) => (created && String(file) === target ? path.join(outside, 'new.ts') : realpath(file, options)));
    const stat = fs.promises.stat.bind(fs.promises) as (file: fs.PathLike, options?: fs.StatOptions) => Promise<fs.Stats | fs.BigIntStats>;
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (file: fs.PathLike, options?: fs.StatOptions) => {
      const real = await stat(file, options);
      return created && String(file) === target ? { ...real, dev: 1n, ino: 2n } : real;
    }) as typeof fs.promises.stat);
    expect(await service.save(document.id, document.version, 'new')).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.existsSync(target)).toBe(true);
  });

  it('refuses to write through a link swapped in for the file between confinement and the open', async () => {
    const file = write('race.ts', 'base');
    const secret = path.join(outside, 'secret.txt');
    fs.writeFileSync(secret, 'secret');
    const document = await open('race.ts');
    swapBeforeOpen(file, () => {
      fs.rmSync(file);
      fs.symlinkSync(secret, file, 'file');
    });
    expect(await saveText(document, 'pwned')).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.readFileSync(secret, 'utf8')).toBe('secret');
  });

  it('removes a new file whose folder became a junction out of the project between confinement and the create', async () => {
    const document = service.openMemory('untitled.ts', 'new', { untitled: true });
    const target = path.join(projectDir, 'gen', 'new.ts');
    fs.mkdirSync(path.dirname(target));
    savePath = target;
    swapBeforeOpen(target, () => {
      fs.rmSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(outside, path.dirname(target), 'junction');
    });
    expect(await service.save(document.id, document.version, 'new')).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.existsSync(path.join(outside, 'new.ts'))).toBe(false);
  });

  it('keeps a document that is not valid UTF-8 read-only at its own place when Save As fails, so Ctrl+S never writes the outside file', async () => {
    const file = path.join(outside, 'agent.txt');
    fs.writeFileSync(file, Buffer.from([0x63, 0xe9]));
    const document = (await service.openNamedPath('local', file)) as TextDocument;
    fs.mkdirSync(path.join(projectDir, 'folder'));
    savePath = path.join(projectDir, 'folder');
    expect(await service.saveAs(document.id, document.version, 'x')).toMatchObject({ ok: false, reason: 'failed' });
    expect(document).toMatchObject({ readOnlyReason: 'encoding', encoding: 'utf8', location: { path: file, outside: 'path' } });
    expect(backups.changed).toEqual([]);
    expect(await service.save(document.id, document.version, 'x')).toEqual({ ok: false, reason: 'readOnly' });
    expect(fs.readFileSync(file)).toEqual(Buffer.from([0x63, 0xe9]));
  });
});

describe('settings files', () => {
  it('opens Edit settings.json as its own document even while Files has the same file open, and saves it through the settings rules', async () => {
    const file = write('.damocles/settings.json', '{}');
    const plain = await open('.damocles/settings.json');
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    expect(settings.id).not.toBe(plain.id);
    expect(settings).toMatchObject({ settingsScope: 'project' });
    expect(await service.save(settings.id, settings.version, '{ "a": 1 }')).toEqual({ ok: true });
    expect(settingsSaves).toEqual([{ scope: 'project', filePath: file, content: '{ "a": 1 }' }]);
  });
});

describe('a host\'s own settings file', () => {
  const ORIGINAL = '{\n  "damocles.maxBudgetUsd": 40\n}\n';
  const MINE = '{\n  "damocles.maxBudgetUsd": 12\n}\n';
  let hostFile: string;

  beforeEach(() => {
    fs.mkdirSync(hostHome, { recursive: true });
    hostFile = path.join(hostHome, 'settings.json');
    fs.writeFileSync(hostFile, ORIGINAL);
  });

  const openHost = async (): Promise<TextDocument> => (await service.openHostSettings('loopback', 'Local daemon: settings.json')) as TextDocument;

  it('opens editable through the authority\'s workspace, apart from a local open of the same path, and saves in place there', async () => {
    const document = await openHost();
    expect(document).toMatchObject({ location: { path: hostFile, host: 'loopback' }, name: 'Local daemon: settings.json', languageId: 'json', readOnlyReason: undefined, text: ORIGINAL });
    expect(await openHost()).toBe(document);
    expect(await service.openNamedPath('local', hostFile)).not.toBe(document);
    const inode = fs.statSync(hostFile, { bigint: true }).ino;

    expect(await service.save(document.id, document.version, MINE)).toEqual({ ok: true });
    expect(fs.readFileSync(hostFile, 'utf8')).toBe(MINE);
    expect(fs.statSync(hostFile, { bigint: true }).ino).toBe(inode);
    expect(isDocumentDirty(document)).toBe(false);
    expect(settingsSaves).toEqual([]);
  });

  it('keeps the settings file rules: text that does not parse is not saved, a file that does not parse is not overwritten, a changed one is a conflict', async () => {
    const document = await openHost();
    expect(await service.save(document.id, document.version, '{\n  "damocles.maxBudgetUsd": \n')).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('Not saved: the text is not valid JSON.') });
    expect(fs.readFileSync(hostFile, 'utf8')).toBe(ORIGINAL);

    fs.writeFileSync(hostFile, '{ "damocles.maxBudgetUsd": ');
    expect(await service.save(document.id, document.version, MINE)).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('does not parse, so it was not overwritten') });
    expect(fs.readFileSync(hostFile, 'utf8')).toBe('{ "damocles.maxBudgetUsd": ');

    fs.writeFileSync(hostFile, '{}');
    expect(await service.save(document.id, document.version, MINE)).toEqual({ ok: false, reason: 'conflict' });
    expect(fs.readFileSync(hostFile, 'utf8')).toBe('{}');
  });

  it('refuses a save once settings.json links to another file', async () => {
    const document = await openHost();
    const elsewhere = path.join(outside, 'elsewhere.json');
    fs.writeFileSync(elsewhere, ORIGINAL);
    fs.rmSync(hostFile);
    fs.symlinkSync(elsewhere, hostFile, 'file');
    expect(await service.save(document.id, document.version, MINE)).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('outside the file the editor opened') });
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe(ORIGINAL);
  });
});

describe('files outside every project', () => {
  const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
  const noSettings = { locate: () => undefined, save: async (): Promise<SettingsFileSaveOutcome> => { throw new Error('no settings file in this test'); } };
  const FORMAT = { encoding: 'utf8', bom: false, eol: '\n' } as const;
  let file: string;
  // the loopback host's workspace over the wire while it is connected, its writeOutside calls recorded
  let served: ProjectWorkspace | undefined;
  let remote: ReturnType<typeof testRemote> | undefined;
  let hostWrites: string[];
  let removedBackups: string[];
  let documents: DocumentService;
  // the engines' answer to a session file save
  let engineWrite: SessionFileEngines['write'];
  // projects beside project, such as the ~/.damocles a user opened
  let extraProjects: Project[];
  let saveAsPath: string | undefined;

  const localFiles = (): Workspaces['local']['files'] => (documents as unknown as { deps: { workspaces: Workspaces } }).deps.workspaces.local.files;
  const connect = (): void => {
    remote = testRemote({ watchers: platform.fileWatchers, damoclesHome: hostHome });
    const workspace = remote.workspace();
    served = {
      ...workspace,
      files: {
        ...workspace.files,
        writeOutside: (filePath, bytes) => {
          hostWrites.push(filePath);
          return workspace.files.writeOutside(filePath, bytes);
        },
      },
    };
    documents.connectionsChanged();
  };
  const disconnect = (): void => {
    remote?.disconnect('the test disconnected');
    served = undefined;
    documents.connectionsChanged();
  };

  beforeEach(() => {
    file = path.join(outside, 'notes.txt');
    fs.writeFileSync(file, 'notes\n');
    served = undefined;
    remote = undefined;
    hostWrites = [];
    removedBackups = [];
    engineWrite = noSessionFiles.write;
    extraProjects = [];
    saveAsPath = undefined;
    documents = new DocumentService({
      spellings: unretainedSpellings(),
      sessionFiles: { write: (...args) => engineWrite(...args) },
      render: englishText,
      hostLabel: (authority) => ({ hostId: authority, name: 'prod-1' }),
      uploadsConflicted: () => undefined,
      warn: () => undefined,
      reopen: () => undefined,
      projects: () => [project, ...extraProjects],
      authorityOs: () => process.platform,
      ask: async () => 0,
      t,
      log: (line) => logged.push(line),
      pickSavePath: async () => saveAsPath,
      backups: { changed: () => undefined, writeNow: async () => true, remove: (backupId) => removedBackups.push(backupId) },
      settings: noSettings,
      workspaces: testWorkspaces({
        watchers: platform.fileWatchers,
        damoclesHome: path.join(root, 'local', '.damocles'),
        remote: (authorityKey) => {
          if (authorityKey !== 'loopback' || !served) throw new NotConnectedError(`${authorityKey} is not connected.`);
          return served;
        },
      }),
    });
  });

  afterEach(() => {
    documents.dispose();
    remote?.disconnect('the test ended');
  });

  it('opens a core\'s path editable as a path document and saves it in place through writeOutside, and refuses the save once the file was swapped for a link', async () => {
    const writes = vi.spyOn(localFiles(), 'writeOutside');
    const document = (await documents.openNamedPath('local', file)) as TextDocument;
    expect(document).toMatchObject({ kind: 'text', name: 'notes.txt', readOnlyReason: undefined, location: { path: file, outside: 'path' } });
    expect(await documents.openNamedPath('local', file)).toBe(document);
    expect(await documents.openResolvedPath('local', file)).toBe(document);
    const inode = fs.statSync(file, { bigint: true }).ino;
    expect(await documents.save(document.id, document.version, 'mine\n')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine\n');
    expect(fs.statSync(file, { bigint: true }).ino).toBe(inode);
    expect(writes.mock.calls.map(([filePath]) => filePath)).toEqual([file]);

    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'target\n');
    fs.rmSync(file);
    fs.symlinkSync(target, file, 'file');
    expect(await documents.save(document.id, document.version, 'again\n')).toMatchObject({ ok: false, reason: 'failed', message: 'Failed to save \'notes.txt\': Its path now leads outside the file the editor opened.' });
    expect(fs.readFileSync(target, 'utf8')).toBe('target\n');
    expect(isDocumentDirty(document)).toBe(true);
  });

  it('opens a plan of the plans folder as a path document like any other file', async () => {
    const plans = path.join(root, 'local', '.damocles', 'plans');
    fs.mkdirSync(plans, { recursive: true });
    const plan = path.join(plans, 'fix-it-0123abcd.md');
    fs.writeFileSync(plan, '# Plan\n');
    const document = (await documents.openNamedPath('local', plan)) as TextDocument;
    expect(document).toMatchObject({ kind: 'text', languageId: 'markdown', readOnlyReason: undefined, location: { path: plan, outside: 'path' } });
    expect(await documents.save(document.id, document.version, '# Edited\n')).toEqual({ ok: true });
    expect(fs.readFileSync(plan, 'utf8')).toBe('# Edited\n');
  });

  it('takes no text on a watcher reload once a folder on its path became a link to another folder, and its save fails as outside the file', async () => {
    const docs = path.join(outside, 'docs');
    fs.mkdirSync(docs);
    const notes = path.join(docs, 'notes.txt');
    fs.writeFileSync(notes, 'mine\n');
    const document = (await documents.openNamedPath('local', notes)) as TextDocument;
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'notes.txt'), 'elsewhere\n');
    fs.renameSync(docs, path.join(outside, 'docs-moved'));
    fs.symlinkSync(elsewhere, docs, 'junction');
    platform.fileWatchers.watcher(docs, '*').fireChange(notes);
    await waitFor(() => logged.includes(`[documents] ${notes} now resolves outside the file the editor opened; the buffer keeps its text`));
    expect(document.text).toBe('mine\n');
    expect(await documents.save(document.id, document.version, 'edited\n')).toMatchObject({ ok: false, reason: 'failed', message: 'Failed to save \'notes.txt\': Its path now leads outside the file the editor opened.' });
    expect(isDocumentDirty(document)).toBe(true);
    expect(fs.readFileSync(path.join(elsewhere, 'notes.txt'), 'utf8')).toBe('elsewhere\n');
  });

  it('reloads a clean document on an append, and turns a dirty one into a conflict', async () => {
    const document = (await documents.openNamedPath('local', file)) as TextDocument;
    fs.appendFileSync(file, 'appended\n');
    platform.fileWatchers.watcher(outside, '*').fireChange(file);
    await waitFor(() => document.text === 'notes\nappended\n');
    documents.edit(document.id, { version: document.version, seq: 1, text: 'mine notes\nappended\n', overReload: false });
    expect(isDocumentDirty(document)).toBe(true);
    fs.appendFileSync(file, 'again\n');
    platform.fileWatchers.watcher(outside, '*').fireChange(file);
    await waitFor(() => document.conflict);
    expect(document.text).toBe('mine notes\nappended\n');
  });

  it('opens a link at its realpath, and openResolvedPath nothing for a path that no longer is its own realpath', async () => {
    const link = path.join(root, 'link.txt');
    fs.symlinkSync(file, link, 'file');
    expect(await documents.openResolvedPath('local', link)).toBeUndefined();
    write('src/a.ts', 'a\n');
    fs.symlinkSync(path.join(projectDir, 'src', 'a.ts'), path.join(projectDir, 'src', 'link.ts'), 'file');
    expect(await documents.openResolvedPath('local', path.join(projectDir, 'src', 'link.ts'))).toBeUndefined();
    // a missing file has no realpath: restore and Quick Open drop it
    expect(await documents.openResolvedPath('local', path.join(outside, 'gone.txt'))).toBeUndefined();
    expect(documents.all()).toEqual([]);
    expect(await documents.openNamedPath('local', link)).toMatchObject({ kind: 'text', location: { path: file, outside: 'path' } });
  });

  it('opens a core\'s path through a project link that leaves the project as that project\'s file, the document Files opens', async () => {
    const projectLink = path.join(projectDir, 'notes-link.md');
    fs.symlinkSync(file, projectLink, 'file');
    const named = await documents.openNamedPath('local', projectLink);
    expect(named).toMatchObject({ kind: 'text', name: 'notes-link.md', languageId: 'markdown', location: { path: file, projectKey: project.key, relativePath: 'notes-link.md' } });
    expect(await documents.openProjectFile(project.key, 'notes-link.md')).toMatchObject({ ok: true, document: { id: named.id } });
    // the target's own path names the same file, so it shows the same document
    expect(await documents.openNamedPath('local', file)).toBe(named);
  });

  it('refuses a save once the project link it opened through is re-pointed, and keeps the buffer', async () => {
    const other = path.join(outside, 'other.txt');
    fs.writeFileSync(other, 'other\n');
    const projectLink = path.join(projectDir, 'notes-link.txt');
    fs.symlinkSync(file, projectLink, 'file');
    const opened = await documents.openProjectFile(project.key, 'notes-link.txt');
    if (!opened.ok || opened.document.kind !== 'text') throw new Error('not a text document');
    const document = opened.document;
    fs.rmSync(projectLink);
    fs.symlinkSync(other, projectLink, 'file');
    expect(await documents.save(document.id, document.version, 'edited\n')).toMatchObject({ ok: false, reason: 'failed', message: 'Failed to save \'notes-link.txt\': Its path now leads outside the file the editor opened.' });
    expect(isDocumentDirty(document)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('notes\n');
    expect(fs.readFileSync(other, 'utf8')).toBe('other\n');
  });

  it('shows a refused path\'s control and bidi characters by their escapes, and keeps the path itself', () => {
    const named = `${outside}${path.sep}a\u202Eb.txt`;
    const refused = new RefusedPathError(named, 'share');
    expect(refused.path).toBe(named);
    expect(refused.message).toBe(`Damocles does not open ${outside}${path.sep}a\\u{202E}b.txt: it is on a network share or a device outside your projects.`);
  });

  it('opens Show Log as its own read-only log document, never an editable document of the same file', async () => {
    const logFile = path.join(outside, 'main.log');
    fs.writeFileSync(logFile, 'started\n');
    const named = await documents.openNamedPath('local', logFile);
    expect(named).toMatchObject({ kind: 'text', readOnlyReason: undefined, location: { path: logFile, outside: 'path' } });
    const log = await documents.openLog(logFile);
    expect(log).not.toBe(named);
    expect(log).toMatchObject({ kind: 'text', readOnlyReason: 'log', location: { path: logFile } });
    expect(await documents.openLog(logFile)).toBe(log);
  });

  it('opens a path inside a project as that project\'s file, the document Files opens', async () => {
    write('src/a.ts', 'a\n');
    const named = path.join(projectDir, 'src', 'a.ts');
    const viaFiles = await documents.openProjectFile(project.key, 'src/a.ts');
    expect(viaFiles.ok && (await documents.openNamedPath('local', named))).toBe(viaFiles.ok && viaFiles.document);
    expect(viaFiles.ok && (await documents.openResolvedPath('local', named))).toBe(viaFiles.ok && viaFiles.document);
    expect(viaFiles.ok && viaFiles.document.location?.outside).toBeUndefined();
  });

  it('opens a missing named path, outside every project or in one, as an editable empty document whose save creates the file', async () => {
    const gone = path.join(outside, 'new.txt');
    const created = (await documents.openNamedPath('local', gone)) as TextDocument;
    expect(created).toMatchObject({ kind: 'text', text: '', readOnlyReason: undefined, location: { path: gone, outside: 'path' } });
    expect(await documents.save(created.id, created.version, 'new')).toEqual({ ok: true });
    expect(fs.readFileSync(gone, 'utf8')).toBe('new');

    const inProject = (await documents.openNamedPath('local', path.join(projectDir, 'src', 'new.ts'))) as TextDocument;
    expect(inProject).toMatchObject({ kind: 'text', text: '', readOnlyReason: undefined, location: { projectKey: project.key, relativePath: 'src/new.ts' } });
    expect(await documents.save(inProject.id, inProject.version, 'export {};')).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(projectDir, 'src', 'new.ts'), 'utf8')).toBe('export {};');

    // a folder a link leads into the project holds the project's new file
    fs.symlinkSync(path.join(projectDir, 'src'), path.join(outside, 'into-src'), 'junction');
    expect(await documents.openNamedPath('local', path.join(outside, 'into-src', 'linked.ts'))).toMatchObject({ kind: 'text', text: '', location: { projectKey: project.key, relativePath: 'src/linked.ts' } });

    // nothing creates a missing folder
    const orphanFolder = (await documents.openNamedPath('local', path.join(outside, 'nofolder', 'new.txt'))) as TextDocument;
    expect(await documents.save(orphanFolder.id, orphanFolder.version, 'x\n')).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.existsSync(path.join(outside, 'nofolder'))).toBe(false);
  });

  it('opens a missing file with a backup\'s format as an orphaned document, and a folder as not displayed', async () => {
    const gone = path.join(outside, 'gone.txt');
    const orphan = (await documents.openResolvedPath('local', gone, { missing: FORMAT })) as TextDocument;
    expect(orphan).toMatchObject({ kind: 'text', orphaned: true, location: { path: gone, outside: 'path' } });
    expect(await documents.save(orphan.id, orphan.version, 'back\n')).toEqual({ ok: true });
    expect(fs.readFileSync(gone, 'utf8')).toBe('back\n');
    expect(await documents.openNamedPath('local', outside)).toMatchObject({ kind: 'notDisplayed', location: { path: outside, outside: 'path' } });
  });

  it('opens any absolute host path editable, named by its file, and saves it through the host\'s writeOutside, keeping it dirty with its backup while the host is away', async () => {
    await expect(documents.openNamedPath('loopback', file)).rejects.toBeInstanceOf(NotConnectedError);
    connect();
    const document = (await documents.openNamedPath('loopback', file)) as TextDocument;
    expect(document).toMatchObject({ kind: 'text', name: 'notes.txt', readOnlyReason: undefined });
    expect(document.location).toEqual({ path: file, host: 'loopback', outside: 'path' });
    // this computer's open of the same path is another file
    expect(await documents.openNamedPath('local', file)).not.toBe(document);
    expect(await documents.save(document.id, document.version, 'on the host\n')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('on the host\n');
    expect(hostWrites).toEqual([file]);
    removedBackups = [];
    disconnect();
    expect(await documents.save(document.id, document.version, 'while away\n')).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('loopback is not connected.') });
    expect(isDocumentDirty(document)).toBe(true);
    expect(document.pendingUpload).toBeUndefined();
    expect(removedBackups).toEqual([]);
  });

  describe('a session file', () => {
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    const NAME = '2026-11-04T10-00-00-000Z_0190f0b2-0000-7000-8000-000000000001.jsonl';
    const ORIGINAL = '{"type":"session"}\n';
    let localHome: string;
    let session: string;
    let written: Array<{ authority: string; filePath: string; text: string; expectedSha256: string | null }>;

    beforeEach(() => {
      localHome = path.join(root, 'local', '.damocles');
      session = path.join(localHome, 'pi', 'agent', 'sessions', '--work--', NAME);
      fs.mkdirSync(path.dirname(session), { recursive: true });
      fs.writeFileSync(session, ORIGINAL);
      written = [];
    });

    const writeAnswer = (answer: (filePath: string, text: string) => SessionFileWrite): void => {
      engineWrite = async (authority, filePath, bytes, expectedSha256) => {
        const text = Buffer.from(bytes).toString('utf8');
        written.push({ authority, filePath, text, expectedSha256 });
        return answer(filePath, text);
      };
    };
    // the engine writes as session-file-write.ts does once its lease is taken
    const writesIt = (): void => writeAnswer((filePath, text) => {
      fs.writeFileSync(filePath, text);
      return { kind: 'written', mtimeMs: fs.statSync(filePath).mtimeMs };
    });

    it('saves one opened outside every project and one opened as a project file through its engine, against the bytes last read', async () => {
      writesIt();
      const outsideWrites = vi.spyOn(localFiles(), 'writeOutside');
      const inPlace = vi.spyOn(localFiles(), 'writeInPlace');
      const named = (await documents.openNamedPath('local', session)) as TextDocument;
      expect(named).toMatchObject({ kind: 'text', sessionFile: true, location: { path: session, outside: 'path' } });
      expect(await documents.save(named.id, named.version, '{"type":"session","edited":1}\n')).toEqual({ ok: true });

      // the user opened ~/.damocles as a project
      const home: Project = { key: folderKey(localHome), fsPath: localHome, name: '.damocles' };
      extraProjects = [home];
      const relative = 'pi/agent/sessions/--work--/s1/subagents/2026-11-04T10-00-00-000Z_agent-1.jsonl';
      const agentFile = path.join(localHome, ...relative.split('/'));
      fs.mkdirSync(path.dirname(agentFile), { recursive: true });
      fs.writeFileSync(agentFile, ORIGINAL);
      const opened = await documents.openProjectFile(home.key, relative);
      const asProject = (opened.ok ? opened.document : undefined) as TextDocument;
      expect(asProject).toMatchObject({ kind: 'text', sessionFile: true, location: { path: agentFile, projectKey: home.key, relativePath: relative } });
      expect(await documents.save(asProject.id, asProject.version, '{"type":"agent"}\n')).toEqual({ ok: true });

      expect(written).toEqual([
        { authority: 'local', filePath: session, text: '{"type":"session","edited":1}\n', expectedSha256: sha(ORIGINAL) },
        { authority: 'local', filePath: agentFile, text: '{"type":"agent"}\n', expectedSha256: sha(ORIGINAL) },
      ]);
      expect(outsideWrites).not.toHaveBeenCalled();
      expect(inPlace).not.toHaveBeenCalled();
      expect(isDocumentDirty(named)).toBe(false);
      expect(isDocumentDirty(asProject)).toBe(false);
    });

    it('saves an ordinary file outside every project through the workspace while the engine is stopped', async () => {
      engineWrite = (authority) => Promise.reject(new EngineUnavailableError(authority, 'stopped'));
      const document = (await documents.openNamedPath('local', file)) as TextDocument;
      expect(document.sessionFile).toBeUndefined();

      expect(await documents.save(document.id, document.version, 'edited\n')).toEqual({ ok: true });
      expect(fs.readFileSync(file, 'utf8')).toBe('edited\n');
    });

    it('turns its engine\'s changed answer into the conflict flow, with nothing written', async () => {
      writeAnswer(() => ({ kind: 'changed' }));
      const document = (await documents.openNamedPath('local', session)) as TextDocument;

      expect(await documents.save(document.id, document.version, 'edited\n')).toEqual({ ok: false, reason: 'conflict' });
      expect(document).toMatchObject({ conflict: true, saveFailed: false });
      expect(isDocumentDirty(document)).toBe(true);
      expect(fs.readFileSync(session, 'utf8')).toBe(ORIGINAL);
    });

    it.each([
      ['a chat, a run or another write of its engine holds it', () => writeAnswer(() => ({ kind: 'refused', reason: 'held' })), 'A chat, an agent run, or a rename, tag or delete of its conversation is using this chat file. Wait for it to finish or close the chat, then save again.'],
      ['another process holds its lease', () => writeAnswer(() => ({ kind: 'refused', reason: 'otherProcess' })), 'Another Damocles window is using this chat file. Close the chat there, then save again.'],
      ['its path leads elsewhere now', () => writeAnswer(() => ({ kind: 'outside' })), 'Its path now leads outside the file the editor opened.'],
      ['its engine owns no session file there', () => writeAnswer(() => ({ kind: 'notOwned' })), 'It is a Damocles chat file, which only the Damocles engine that owns it saves.'],
      ['this computer\'s engine is stopped', () => {
        engineWrite = () => Promise.reject(new EngineUnavailableError('local', 'stopped'));
      }, 'Saving this file needs this computer\'s Damocles engine, which is not running. Restart the engine, then save again.'],
    ])('refuses the save while %s, keeping the buffer dirty and the file as it was', async (_case, arrange, reason) => {
      arrange();
      const document = (await documents.openNamedPath('local', session)) as TextDocument;

      expect(await documents.save(document.id, document.version, 'edited\n')).toEqual({ ok: false, reason: 'failed', message: `Failed to save '${NAME}': ${reason}` });
      expect(isDocumentDirty(document)).toBe(true);
      expect(document).toMatchObject({ saveFailed: false, conflict: false, text: 'edited\n' });
      expect(fs.readFileSync(session, 'utf8')).toBe(ORIGINAL);
    });

    it.each([
      ['its engine is stopped', 'stopped', 'Saving this file needs prod-1\'s Damocles engine, which is not running. Restart the engine, then save again.'],
      ['its core is not connected', 'notConnected', 'prod-1 is not connected.'],
      ['its daemon lacks the session file requests', 'unsupported', 'The Damocles server on prod-1 is older than this app and cannot save this file.'],
    ] as const)('refuses a host\'s session file, flagged by the host\'s read, while %s, keeping the buffer dirty', async (_case, absence, reason) => {
      const onHost = path.join(hostHome, 'pi', 'agent', 'sessions', '--srv-app--', NAME);
      fs.mkdirSync(path.dirname(onHost), { recursive: true });
      fs.writeFileSync(onHost, ORIGINAL);
      connect();
      engineWrite = (authority) => Promise.reject(new EngineUnavailableError(authority, absence));
      const writes = vi.spyOn(served!.files, 'writeOutside');
      const document = (await documents.openNamedPath('loopback', onHost)) as TextDocument;
      expect(document.sessionFile).toBe(true);

      expect(await documents.save(document.id, document.version, 'edited\n')).toEqual({ ok: false, reason: 'failed', message: `Failed to save '${NAME}': ${reason}` });
      expect(isDocumentDirty(document)).toBe(true);
      expect(writes).not.toHaveBeenCalled();
      expect(fs.readFileSync(onHost, 'utf8')).toBe(ORIGINAL);
    });

    it('is refused by the workspace when a save names it as a new location, with nothing written', async () => {
      const home: Project = { key: folderKey(localHome), fsPath: localHome, name: '.damocles' };
      extraProjects = [home];
      saveAsPath = session;
      const document = (await documents.openNamedPath('local', file)) as TextDocument;

      expect(await documents.saveAs(document.id, document.version, 'replaced\n')).toEqual({ ok: false, reason: 'failed', message: `Failed to save '${NAME}': It is a Damocles chat file, which only the Damocles engine that owns it saves.` });
      expect(isDocumentDirty(document)).toBe(true);
      expect(written).toEqual([]);
      expect(fs.readFileSync(session, 'utf8')).toBe(ORIGINAL);
    });
  });

  it('refuses a relative host path, and folds a dot segment by text in the host\'s path flavor, as pi\'s file tools resolve it', async () => {
    connect();
    const refused = await documents.openNamedPath('loopback', 'notes.txt').catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(RefusedPathError);
    expect(refused).toMatchObject({ reason: 'name', path: 'notes.txt', message: 'Damocles does not open notes.txt: part of this path would be read differently than it is written, such as a trailing dot or space, a stream or a reserved device name.' });
    expect(documents.all()).toEqual([]);
    // the folder before '..' does not exist, so only the fold by text names the file
    const dotted = `${outside}${path.sep}gone${path.sep}..${path.sep}notes.txt`;
    expect(await documents.openNamedPath('loopback', dotted)).toMatchObject({ kind: 'text', location: { path: file, host: 'loopback', outside: 'path' } });
  });

  it('reloads a host file on a watch event, and reads it again over the host\'s next connection', async () => {
    connect();
    const document = (await documents.openNamedPath('loopback', file)) as TextDocument;
    fs.writeFileSync(file, 'rewritten by the agent\n');
    // the host starts its watch once the request crosses the wire
    await waitFor(() => platform.fileWatchers.watchers.some((watcher) => !watcher.disposed && watcher.base === outside));
    platform.fileWatchers.watcher(outside, '*').fireChange(file);
    await waitFor(() => document.text === 'rewritten by the agent\n');
    disconnect();
    fs.writeFileSync(file, 'rewritten while away\n');
    connect();
    await waitFor(() => document.text === 'rewritten while away\n');
  });

  it('keeps the host\'s settings document apart from a host path document, each saved by its own rule', async () => {
    connect();
    fs.mkdirSync(hostHome, { recursive: true });
    fs.writeFileSync(path.join(hostHome, 'settings.json'), '{}\n');
    const settings = (await documents.openHostSettings('loopback', 'prod-1: settings.json')) as TextDocument;
    const notes = (await documents.openNamedPath('loopback', file)) as TextDocument;
    expect(notes).not.toBe(settings);
    expect(settings).toMatchObject({ languageId: 'json', location: { host: 'loopback', outside: 'settings' } });
    expect(await documents.save(notes.id, notes.version, 'not JSON\n')).toEqual({ ok: true });
    expect(await documents.save(settings.id, settings.version, 'not JSON\n')).toMatchObject({ ok: false, message: expect.stringContaining('not valid JSON') });
    expect(hostWrites).toEqual([file]);
  });

  it('names a host\'s file by its own name and takes its language from it', async () => {
    connect();
    const dockerfile = path.join(outside, 'Dockerfile');
    fs.writeFileSync(dockerfile, 'FROM node:24\n');
    expect(await documents.openResolvedPath('loopback', dockerfile)).toMatchObject({ kind: 'text', name: 'Dockerfile', languageId: 'dockerfile' });
    const gone = path.join(outside, 'gone', 'Dockerfile');
    expect(await documents.openResolvedPath('loopback', gone, { missing: FORMAT })).toMatchObject({ kind: 'text', orphaned: true, name: 'Dockerfile', languageId: 'dockerfile' });
  });

  it.runIf(process.platform === 'win32')('refuses a core\'s UNC or device path before any file system call, and a stream name, naming why', async () => {
    const touched: string[] = [];
    for (const method of ['realpath', 'stat', 'lstat', 'open', 'readlink', 'access'] as const) {
      const original = fs.promises[method].bind(fs.promises) as (...args: unknown[]) => unknown;
      vi.spyOn(fs.promises, method).mockImplementation(((target: unknown, ...rest: unknown[]) => {
        touched.push(String(target));
        return original(target, ...rest);
      }) as never);
    }
    for (const target of ['\\\\server\\share\\notes.txt', '\\\\?\\C:\\notes.txt', '\\\\.\\C:\\notes.txt']) {
      const refused = await documents.openNamedPath('local', target).catch((err: unknown) => err);
      expect(refused, target).toBeInstanceOf(RefusedPathError);
      expect(refused, target).toMatchObject({ reason: 'share', message: `Damocles does not open ${target}: it is on a network share or a device outside your projects.` });
    }
    expect(touched).toEqual([]);
    const stream = `${file}:hidden`;
    await expect(documents.openNamedPath('local', stream)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'name', message: `Damocles does not open ${stream}: part of this path would be read differently than it is written, such as a trailing dot or space, a stream or a reserved device name.` });
    // '..' folds by text, but a name Windows rewrites stays refused
    const spaced = `${outside}\\.. \\notes.txt`;
    await expect(documents.openNamedPath('local', spaced)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'name' });
    expect(documents.all()).toEqual([]);
  });
});

describe.runIf(process.platform === 'win32')('a project on a share (win32)', () => {
  // \\server\share stands for root on this computer: a call on any other UNC or device path, or on a share path outside the
  // project while no project open is under way, is recorded and throws instead of reaching the network
  const SHARE = '\\\\server\\share';
  const uncProjectDir = `${SHARE}\\proj`;
  let uncProject: Project;
  let touched: string[];
  // every call of the replaced methods, as `<method> <path>`, in order
  let calls: string[];
  // folderKey of a link, as this computer names it, -> what readlink answers for it
  let fakeLinks: Map<string, string>;
  // root as a mapped drive of the share: a realpath under it answers the share's spelling, mappedTo's after a remap
  let mappedDrive: boolean;
  let mappedTo: string;
  let projects: Project[];
  let documents: DocumentService;
  let spellings: RootSpellings;

  const onShare = (file: string): boolean => file.toLowerCase().startsWith(`${SHARE}\\`);
  const local = (file: string): string => `${root}${file.slice(SHARE.length)}`;

  beforeEach(() => {
    uncProject = { key: folderKey(uncProjectDir), fsPath: uncProjectDir, name: 'proj' };
    touched = [];
    calls = [];
    fakeLinks = new Map();
    mappedDrive = false;
    mappedTo = SHARE;
    projects = [uncProject];
    const through = <F extends (file: fs.PathLike, ...rest: never[]) => Promise<unknown>>(name: 'stat' | 'lstat' | 'open' | 'readlink' | 'realpath', original: F, back: (result: unknown) => unknown): void => {
      vi.spyOn(fs.promises, name).mockImplementation((async (file: fs.PathLike, ...rest: never[]) => {
        const named = String(file);
        calls.push(`${name} ${named}`);
        if (!/^[\\/]{2}/.test(named)) return original(file, ...rest);
        touched.push(named);
        if (!onShare(named)) throw new Error(`followed ${named}`);
        return back(await original(local(named), ...rest));
      }) as never);
    };
    const same = (result: unknown): unknown => result;
    through('stat', fs.promises.stat.bind(fs.promises), same);
    through('lstat', fs.promises.lstat.bind(fs.promises), same);
    through('open', fs.promises.open.bind(fs.promises), same);
    const readlink = fs.promises.readlink.bind(fs.promises);
    through('readlink', (async (file: fs.PathLike) => fakeLinks.get(folderKey(String(file))) ?? readlink(file)) as typeof fs.promises.readlink, same);
    const realpath = fs.promises.realpath.bind(fs.promises);
    const shared = (result: unknown): string => (onShare(String(result)) ? String(result) : `${SHARE}${String(result).slice(root.length)}`);
    through('realpath', (async (file: fs.PathLike) => {
      const real = await realpath(file);
      return mappedDrive && real.toLowerCase().startsWith(`${root.toLowerCase()}\\`) ? `${mappedTo}${real.slice(root.length)}` : real;
    }) as typeof fs.promises.realpath, shared);
    const workspaces = testWorkspaces({ watchers: platform.fileWatchers, damoclesHome: path.join(root, 'local', '.damocles') });
    spellings = new RootSpellings({ os: process.platform, realpath: (folder) => workspaces.local.files.realpath(folder), log: (line) => logged.push(line) });
    documents = new DocumentService({
      spellings,
      sessionFiles: noSessionFiles,
      render: englishText,
      hostLabel: (authority) => ({ hostId: authority, name: authority }),
      uploadsConflicted: () => undefined,
      warn: () => undefined,
      reopen: () => undefined,
      projects: () => projects,
      authorityOs: () => process.platform,
      ask: async () => 0,
      t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
      log: (line) => logged.push(line),
      pickSavePath: async () => undefined,
      backups: { changed: () => undefined, writeNow: async () => true, remove: () => undefined },
      settings: { locate: () => undefined, save: async (): Promise<SettingsFileSaveOutcome> => { throw new Error('no settings file in this test'); } },
      workspaces,
    });
  });

  afterEach(() => documents.dispose());

  const SHARE_TEXT = (target: string): string => `Damocles does not open ${target}: it is on a network share or a device outside your projects.`;

  it('opens a core\'s path and a path the user named inside it as that project\'s file, one document', async () => {
    write('src/a.ts', 'on the share\n');
    const named = `${uncProjectDir}\\src\\a.ts`;
    const document = (await documents.openNamedPath('local', named)) as TextDocument;
    expect(document).toMatchObject({ kind: 'text', readOnlyReason: undefined, text: 'on the share\n', location: { path: named, projectKey: uncProject.key, relativePath: 'src/a.ts' } });
    expect(await documents.openResolvedPath('local', named)).toBe(document);
    const viaFiles = await documents.openProjectFile(uncProject.key, 'src/a.ts');
    expect(viaFiles.ok && viaFiles.document).toBe(document);
    expect(await documents.save(document.id, document.version, 'saved on the share\n')).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(projectDir, 'src', 'a.ts'), 'utf8')).toBe('saved on the share\n');
  });

  it('opens a core\'s path of a file not yet on the share as that project\'s empty file', async () => {
    expect(await documents.openNamedPath('local', `${uncProjectDir}\\src\\new.ts`)).toMatchObject({ kind: 'text', text: '', location: { projectKey: uncProject.key, relativePath: 'src/new.ts' } });
  });

  it('refuses a share path outside the project, and a link inside it to another share, without following either and holding no document', async () => {
    fs.mkdirSync(path.join(root, 'other'), { recursive: true });
    fs.writeFileSync(path.join(root, 'other', 'x.txt'), 'x');
    const outsideShare = `${SHARE}\\other\\x.txt`;
    await expect(documents.openNamedPath('local', outsideShare)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'share', message: SHARE_TEXT(outsideShare) });
    await expect(documents.openResolvedPath('local', outsideShare)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'share' });
    expect(touched).toEqual([]);
    // a real junction in the project whose readlink answers another server
    fs.mkdirSync(path.join(projectDir, 'real'), { recursive: true });
    fs.symlinkSync(path.join(projectDir, 'real'), path.join(projectDir, 'elsewhere'), 'junction');
    fakeLinks.set(folderKey(path.join(projectDir, 'elsewhere')), '\\\\evil\\share');
    const linked = `${uncProjectDir}\\elsewhere\\x.txt`;
    await expect(documents.openNamedPath('local', linked)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'share', message: SHARE_TEXT(linked) });
    expect(touched.filter((file) => !onShare(file))).toEqual([]);
    expect(documents.all()).toEqual([]);
  });

  it('opens a core\'s path on a mapped drive, whose realpath is the share\'s, as its project\'s file, and refuses one outside it as a share', async () => {
    mappedDrive = true;
    projects = [{ key: folderKey(projectDir), fsPath: projectDir, name: 'proj' }];
    write('src/a.ts', 'on the mapped drive\n');
    expect(await documents.openNamedPath('local', path.join(projectDir, 'src', 'a.ts'))).toMatchObject({ kind: 'text', readOnlyReason: undefined, text: 'on the mapped drive\n', location: { path: `${uncProjectDir}\\src\\a.ts`, projectKey: folderKey(projectDir), relativePath: 'src/a.ts' } });
    fs.mkdirSync(path.join(root, 'other'), { recursive: true });
    fs.writeFileSync(path.join(root, 'other', 'x.txt'), 'x');
    const other = path.join(root, 'other', 'x.txt');
    await expect(documents.openNamedPath('local', other)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'share', message: SHARE_TEXT(other) });
  });

  it('opens a file named by a mapped drive of a project opened at its share path as that project\'s file, a new one included', async () => {
    mappedDrive = true;
    write('src/a.ts', 'on the share\n');
    const drivePath = path.join(projectDir, 'src', 'a.ts');
    const document = await documents.openNamedPath('local', drivePath);
    expect(document).toMatchObject({ kind: 'text', readOnlyReason: undefined, text: 'on the share\n', location: { path: `${uncProjectDir}\\src\\a.ts`, projectKey: uncProject.key, relativePath: 'src/a.ts' } });
    expect(await documents.openNamedPath('local', `${uncProjectDir}\\src\\a.ts`)).toBe(document);
    expect(await documents.openNamedPath('local', path.join(projectDir, 'src', 'new.ts'))).toMatchObject({ kind: 'text', text: '', location: { path: `${uncProjectDir}\\src\\new.ts`, projectKey: uncProject.key, relativePath: 'src/new.ts' } });
    // a new file below a folder that is missing too
    expect(await documents.openNamedPath('local', path.join(projectDir, 'src', 'deep', 'new.ts'))).toMatchObject({ kind: 'text', text: '', location: { path: `${uncProjectDir}\\src\\deep\\new.ts`, projectKey: uncProject.key, relativePath: 'src/deep/new.ts' } });
    // a mapped drive path no project holds is refused, a new file in it or below a missing folder in it included
    fs.mkdirSync(path.join(root, 'other'), { recursive: true });
    fs.writeFileSync(path.join(root, 'other', 'x.txt'), 'x');
    touched = [];
    const syncRealpaths = vi.spyOn(fs.realpathSync, 'native');
    for (const other of [path.join(root, 'other', 'x.txt'), path.join(root, 'other', 'new.txt'), path.join(root, 'other', 'deep', 'new.txt')]) {
      await expect(documents.openNamedPath('local', other)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'share', message: SHARE_TEXT(other) });
    }
    // no call, sync or async, names the share path of a refused one
    expect(touched).toEqual([]);
    expect(syncRealpaths.mock.calls.map(([named]) => String(named)).filter((named) => /^[\\/]{2}/.test(named))).toEqual([]);
    expect(documents.all().map((held) => held.location?.path)).toEqual([`${uncProjectDir}\\src\\a.ts`, `${uncProjectDir}\\src\\new.ts`, `${uncProjectDir}\\src\\deep\\new.ts`]);
  });

  it('answers no document for a resolved path that is a mapped drive spelling, which is not its own realpath', async () => {
    mappedDrive = true;
    write('src/a.ts', 'on the share\n');
    expect(await documents.openResolvedPath('local', path.join(projectDir, 'src', 'a.ts'))).toBeUndefined();
    expect(documents.all()).toEqual([]);
  });

  it('returns a document already open by another rule for a mapped drive path no project holds', async () => {
    mappedDrive = true;
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    const named = path.join(root, 'logs', 'main.log');
    fs.writeFileSync(named, 'started\n');
    const log = await documents.openLog(named);
    expect(await documents.openNamedPath('local', named)).toBe(log);
    // its file deleted, the path names a missing file in a share folder
    fs.rmSync(named);
    expect(await documents.openNamedPath('local', named)).toBe(log);
  });

  it('opens a mapped drive project\'s file named by the share\'s spelling as the document its drive path opens, naming no share path to the file system', async () => {
    mappedDrive = true;
    const driveProject: Project = { key: folderKey(projectDir), fsPath: projectDir, name: 'proj' };
    projects = [driveProject];
    await spellings.retain(projects);
    write('src/a.ts', 'on the mapped drive\n');
    calls = [];
    const named = `${uncProjectDir}\\src\\a.ts`;
    const document = await documents.openNamedPath('local', named);
    expect(document).toMatchObject({ kind: 'text', readOnlyReason: undefined, text: 'on the mapped drive\n', location: { path: named, projectKey: driveProject.key, relativePath: 'src/a.ts' } });
    // the project's confinement takes the file's realpath by the drive's spelling before any call names the share's
    const firstShareCall = calls.findIndex((call) => / [\\/]{2}/.test(call));
    expect(firstShareCall).toBeGreaterThan(0);
    expect(calls.slice(0, firstShareCall)).toContain(`realpath ${path.join(projectDir, 'src', 'a.ts')}`);
    expect(calls.slice(0, firstShareCall).filter((call) => call.includes('server'))).toEqual([]);
    expect(await documents.openNamedPath('local', path.join(projectDir, 'src', 'a.ts'))).toBe(document);
    expect(await documents.openResolvedPath('local', named)).toBe(document);
    expect(await documents.openNamedPath('local', `${uncProjectDir}\\src\\new.ts`)).toMatchObject({ kind: 'text', text: '', location: { path: `${uncProjectDir}\\src\\new.ts`, projectKey: driveProject.key, relativePath: 'src/new.ts' } });
    // only the opened file's own realpath on the share is read
    expect(touched.every((file) => file === named || file === `${uncProjectDir}\\src\\new.ts`)).toBe(true);
  });

  it('refuses a share-spelled path once the drive is remapped, and takes the root\'s realpath again', async () => {
    mappedDrive = true;
    const driveProject: Project = { key: folderKey(projectDir), fsPath: projectDir, name: 'proj' };
    projects = [driveProject];
    await spellings.retain(projects);
    write('src/a.ts', 'on the mapped drive\n');
    const named = `${uncProjectDir}\\src\\a.ts`;
    mappedTo = '\\\\other\\share';
    await expect(documents.openNamedPath('local', named)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'share', message: SHARE_TEXT(named) });
    expect(logged).toContain(`[spellings] \\\\other\\share\\proj\\src\\a.ts lies outside ${uncProjectDir}, the realpath ${projectDir} had; resolving it again`);
    expect(documents.all()).toEqual([]);
    const win32 = { authority: 'local', os: 'win32' } as const;
    await vi.waitFor(() => expect(spellings.holding(win32, projects, '\\\\other\\share\\proj\\src\\a.ts')).toMatchObject({ root: driveProject, computed: true }));
    expect(spellings.holding(win32, projects, named)).toBeUndefined();
    await expect(documents.openResolvedPath('local', named)).rejects.toMatchObject({ name: 'RefusedPathError', reason: 'share' });
  });

  it('opens a file outside every project with no call on a project\'s share, matching its realpath in the roots\' spellings', async () => {
    await spellings.retain(projects);
    fs.mkdirSync(path.join(root, 'other'), { recursive: true });
    fs.writeFileSync(path.join(root, 'other', 'x.txt'), 'x');
    touched = [];
    const other = path.join(root, 'other', 'x.txt');
    expect(await documents.openNamedPath('local', other)).toMatchObject({ kind: 'text', location: { path: other, outside: 'path' } });
    expect(await documents.openNamedPath('local', path.join(root, 'other', 'new.txt'))).toMatchObject({ kind: 'text', text: '', location: { outside: 'path' } });
    expect(touched).toEqual([]);
  });

  it('opens a log of a logs folder on the share read-only, and a refused open of its path returns that document', async () => {
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'logs', 'main.log'), 'started\n');
    const log = await documents.openLog(`${SHARE}\\logs\\main.log`);
    expect(log).toMatchObject({ kind: 'text', readOnlyReason: 'log', text: 'started\n', location: { path: `${SHARE}\\logs\\main.log` } });
    expect(await documents.openNamedPath('local', `${SHARE}\\logs\\main.log`)).toBe(log);
  });
});

describe('files past the confirm threshold (Open Anyway)', () => {
  const pastConfirm = EDITOR_CONFIRM_DOCUMENT_BYTES + 1;

  // An empty file extended to bytes, so the test writes none of them; the editor refuses it from its size before reading.
  function sized(relativePath: string, bytes: number): void {
    fs.truncateSync(write(relativePath, ''), bytes);
  }

  async function notDisplayed(relativePath: string) {
    const opened = await service.openProjectFile(project.key, relativePath);
    if (!opened.ok || opened.document.kind !== 'notDisplayed') throw new Error(`not a notice: ${JSON.stringify(opened)}`);
    return opened.document;
  }

  it('offers Open Anyway between the confirm threshold and the hard maximum, and neither past it nor on an image', async () => {
    sized('big.log', pastConfirm);
    sized('huge.log', EDITOR_HARD_MAX_DOCUMENT_BYTES + 1);
    sized('big.png', pastConfirm);
    const big = await notDisplayed('big.log');
    const huge = await notDisplayed('huge.log');
    const png = await notDisplayed('big.png');
    expect(service.content(big.id)).toEqual({ kind: 'notDisplayed', documentId: big.id, reason: 'tooLarge', bytes: pastConfirm, openAnyway: true });
    expect(service.content(huge.id)).toEqual({ kind: 'notDisplayed', documentId: huge.id, reason: 'tooLarge', bytes: EDITOR_HARD_MAX_DOCUMENT_BYTES + 1 });
    expect(service.content(png.id)).toEqual({ kind: 'notDisplayed', documentId: png.id, reason: 'tooLarge', bytes: pastConfirm });
    await service.openAnyway(huge.id);
    expect(service.get(huge.id)).toBe(huge);
  });

  it('reads the file into the same document as editable text, which reloads, saves and reverts past the confirm threshold', async () => {
    const file = write('big.log', Buffer.alloc(pastConfirm, 0x61));
    const { id } = await notDisplayed('big.log');
    await service.openAnyway(id);
    const document = service.get(id) as TextDocument;
    expect(document).toMatchObject({ kind: 'text', readOnlyReason: undefined, location: { projectKey: project.key, relativePath: 'big.log' } });
    expect(document.text).toHaveLength(pastConfirm);
    expect(changes).toContainEqual({ documentId: id, content: true });
    const again = await service.openProjectFile(project.key, 'big.log');
    expect(again.ok && again.document).toBe(document);

    fs.writeFileSync(file, Buffer.alloc(pastConfirm + 1, 0x62));
    platform.fileWatchers.watcher(path.dirname(file), '*').fireChange(file);
    await waitFor(() => document.text.startsWith('b'));
    expect(document.text).toHaveLength(pastConfirm + 1);

    expect(await saveText(document, 'c'.repeat(pastConfirm + 2))).toEqual({ ok: true });
    expect(fs.statSync(file).size).toBe(pastConfirm + 2);

    service.edit(id, { version: document.version, seq: document.editSeq + 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, Buffer.alloc(pastConfirm + 3, 0x64));
    expect(await service.revert(id)).toEqual({ ok: true });
    expect(document.text).toHaveLength(pastConfirm + 3);
  });

  it('opens a file outside every project anyway through its own read, and saves it', async () => {
    const file = path.join(outside, 'session.jsonl');
    fs.writeFileSync(file, Buffer.alloc(pastConfirm, 0x61));
    const opened = await service.openNamedPath('local', file);
    expect(service.content(opened.id)).toMatchObject({ kind: 'notDisplayed', reason: 'tooLarge', openAnyway: true });
    await service.openAnyway(opened.id);
    expect(service.get(opened.id)).toMatchObject({ kind: 'text', readOnlyReason: undefined, location: { path: file, outside: 'path' } });
    expect(await service.save(opened.id, 1, 'b'.repeat(pastConfirm + 1))).toEqual({ ok: true });
    expect(fs.statSync(file).size).toBe(pastConfirm + 1);
  });

  it('opens a file past the confirm threshold as text when the open accepts it, as a restored tab\'s or backup\'s does', async () => {
    write('big.log', Buffer.alloc(pastConfirm, 0x61));
    const file = path.join(outside, 'big.log');
    fs.writeFileSync(file, Buffer.alloc(pastConfirm, 0x61));
    const inProject = await service.openProjectFile(project.key, 'big.log', { acceptLarge: true });
    expect(inProject.ok && inProject.document.kind).toBe('text');
    expect((await service.openResolvedPath('local', file, { acceptLarge: true }))?.kind).toBe('text');
  });
});

describe('overwrite sizes the bytes it writes', () => {
  const limit = EDITOR_HARD_MAX_DOCUMENT_BYTES;
  // One byte per line in a buffer reported with LF; two per line once written with the file's CRLF.
  const overOnlyAsCrlf = '\n'.repeat(limit / 2 + 1);

  function report(document: TextDocument, text: string): void {
    service.edit(document.id, { version: document.version, seq: document.editSeq + 1, text, overReload: false });
  }

  it('refuses a file whose buffer passes the limit only in the file\'s line endings, and writes those line endings', async () => {
    const file = write('crlf.txt', 'a\r\nb\r\n');
    const document = await open('crlf.txt');
    report(document, overOnlyAsCrlf);
    fs.writeFileSync(file, 'theirs');
    expect(await service.overwrite(document.id)).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.readFileSync(file, 'utf8')).toBe('theirs');

    // exactly the limit once written with CRLF
    report(document, '\n'.repeat(limit / 2));
    expect(await service.overwrite(document.id)).toEqual({ ok: true });
    expect(fs.statSync(file).size).toBe(limit);

    fs.writeFileSync(file, 'theirs');
    report(document, 'mine\n');
    expect(await service.overwrite(document.id)).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine\r\n');
  });

  it('refuses a Search Editor whose header and body together pass the limit', async () => {
    const file = write('found.code-search', '# Query: needle\n\nresults\n');
    const document = await open('found.code-search');
    expect(document.searchEditor).toBeDefined();
    report(document, 'x'.repeat(limit - 4));
    fs.writeFileSync(file, 'theirs');
    expect(await service.overwrite(document.id)).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.readFileSync(file, 'utf8')).toBe('theirs');
  });

  it('refuses a settings file whose buffer passes the limit only in the file\'s line endings, and saves those line endings', async () => {
    write('.damocles/settings.json', '{\r\n}\r\n');
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    expect(settings.eol).toBe('\r\n');
    report(settings, overOnlyAsCrlf);
    expect(await service.overwrite(settings.id)).toMatchObject({ ok: false, reason: 'failed' });
    expect(settingsSaves).toEqual([]);

    report(settings, '{\n}\n');
    expect(await service.overwrite(settings.id)).toEqual({ ok: true });
    expect(settingsSaves.map((save) => save.content)).toEqual(['{\r\n}\r\n']);
  });

  it.each([
    ['utf16le', [0xff, 0xfe], (text: string) => Buffer.from(text, 'utf16le')],
    ['utf16be', [0xfe, 0xff], (text: string) => Buffer.from(text, 'utf16le').swap16()],
  ] as const)('sizes a %s file in that encoding, not as UTF-8', async (_encoding, bom, encode) => {
    const file = write('wide.txt', Buffer.concat([Buffer.from(bom), encode('x\n')]));
    const document = await open('wide.txt');
    // Under the limit as UTF-8, over it as UTF-16.
    report(document, 'a'.repeat(limit / 2 + 1));
    fs.writeFileSync(file, 'theirs');
    expect(await service.overwrite(document.id)).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.readFileSync(file, 'utf8')).toBe('theirs');

    // Over the limit as UTF-8, under it as UTF-16.
    const wide = '中'.repeat(limit / 2 - 1);
    report(document, wide);
    expect(await service.overwrite(document.id)).toEqual({ ok: true });
    expect(fs.readFileSync(file).equals(Buffer.concat([Buffer.from(bom), encode(wide)]))).toBe(true);
  });
});

describe('the size limit counts the byte order mark a write adds', () => {
  const limit = EDITOR_HARD_MAX_DOCUMENT_BYTES;
  const encodings = [
    ['UTF-8 with a BOM', [0xef, 0xbb, 0xbf], 1, (text: string) => Buffer.from(text, 'utf8')],
    ['UTF-16LE', [0xff, 0xfe], 2, (text: string) => Buffer.from(text, 'utf16le')],
    ['UTF-16BE', [0xfe, 0xff], 2, (text: string) => Buffer.from(text, 'utf16le').swap16()],
  ] as const;
  type Branch = (relativePath: string, text: string) => Promise<{ ok: boolean }>;
  const branches: ReadonlyArray<readonly [string, Branch]> = [
    ['save', async (relativePath, text) => {
      const document = await open(relativePath);
      return saveText(document, text);
    }],
    ['Save As', async (relativePath, text) => {
      const document = await open(relativePath);
      savePath = path.join(projectDir, relativePath);
      return service.saveAs(document.id, document.version, text);
    }],
    ['overwrite', async (relativePath, text) => {
      const document = await open(relativePath);
      service.edit(document.id, { version: document.version, seq: document.editSeq + 1, text, overReload: false });
      return service.overwrite(document.id);
    }],
    ['replace', async (relativePath, text) => {
      const read = await service.readClosedFile(project.key, relativePath);
      if (read.kind !== 'text') throw new Error(`not text: ${read.kind}`);
      return service.writeClosedFile(read, text);
    }],
  ];

  describe.each(encodings)('%s', (_name, bom, unit, encode) => {
    const atLimit = 'a'.repeat((limit - bom.length) / unit);
    const original = Buffer.concat([Buffer.from(bom), encode('x')]);

    it.each(branches)('%s writes exactly the limit and reopens it as text, and refuses one character more', async (_branch, run) => {
      const file = write('bom.txt', original);
      expect(await run('bom.txt', `${atLimit}a`)).toMatchObject({ ok: false });
      expect(fs.readFileSync(file).equals(original)).toBe(true);

      expect(await run('bom.txt', atLimit)).toMatchObject({ ok: true });
      expect(fs.statSync(file).size).toBe(limit);
      expect(await service.readClosedFile(project.key, 'bom.txt')).toMatchObject({ kind: 'text', bom: true, disk: { size: limit } });
    });
  });

  it('saves a settings file with a BOM exactly at the limit, and refuses one character more', async () => {
    write('.damocles/settings.json', Buffer.from('\uFEFF{}', 'utf8'));
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    expect(settings.bom).toBe(true);
    const atLimit = 'a'.repeat(limit - 3);
    expect(await service.save(settings.id, settings.version, `${atLimit}a`)).toMatchObject({ ok: false });
    expect(settingsSaves).toEqual([]);
    expect(await service.save(settings.id, settings.version, atLimit)).toEqual({ ok: true });
    expect(Buffer.byteLength(settingsSaves[0]!.content, 'utf8')).toBe(limit);
  });
});

describe('onDidSave', () => {
  let saved: Array<{ readonly path: string; readonly projectKey?: string; readonly relativePath?: string }>;
  beforeEach(() => {
    saved = [];
    service.onDidSave((location) => saved.push(location));
  });

  it('reports a Save once its write landed, and no save that wrote nothing', async () => {
    const file = write('src/a.ts', 'base');
    const document = await open('src/a.ts');
    expect(await saveText(document, 'mine')).toEqual({ ok: true });
    expect(saved).toEqual([expect.objectContaining({ path: file, projectKey: project.key, relativePath: 'src/a.ts' })]);
    fs.writeFileSync(file, 'theirs');
    expect(await saveText(document, 'again')).toEqual({ ok: false, reason: 'conflict' });
    expect(saved).toHaveLength(1);
  });

  it('reports a Save As at the file it wrote', async () => {
    const document = service.openMemory('untitled.ts', 'hello', { untitled: true, languageId: 'typescript' });
    savePath = path.join(projectDir, 'src', 'saved.ts');
    expect(await service.save(document.id, document.version, 'hello')).toEqual({ ok: true });
    expect(saved).toEqual([expect.objectContaining({ path: savePath, projectKey: project.key, relativePath: 'src/saved.ts' })]);
  });

  it('reports an Overwrite the user confirmed, and none they cancelled', async () => {
    const file = write('src/c.ts', 'base');
    const document = await open('src/c.ts');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, 'theirs');
    await saveText(document, 'mine');
    answer = undefined;
    await service.overwrite(document.id);
    expect(saved).toEqual([]);
    answer = 0;
    expect(await service.overwrite(document.id)).toEqual({ ok: true });
    expect(saved).toEqual([expect.objectContaining({ path: file, projectKey: project.key, relativePath: 'src/c.ts' })]);
  });
});

describe('Save As and untitled', () => {
  it('saves inside an open project only, and the document moves there', async () => {
    const document = service.openMemory('untitled.ts', 'hello', { untitled: true, languageId: 'typescript' });
    savePath = path.join(outside, 'escape.ts');
    expect(await service.save(document.id, document.version, 'hello')).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.existsSync(savePath)).toBe(false);

    savePath = undefined;
    expect(await service.save(document.id, document.version, 'hello')).toEqual({ ok: false, reason: 'cancelled' });

    savePath = path.join(projectDir, 'src', 'saved.ts');
    expect(await service.save(document.id, document.version, 'hello')).toEqual({ ok: true });
    expect(fs.readFileSync(savePath, 'utf8')).toBe('hello');
    expect(document).toMatchObject({ untitled: false, location: { projectKey: project.key, relativePath: 'src/saved.ts' } });
  });

  it('refuses a Save As target reached through a junction out of the project', async () => {
    fs.symlinkSync(outside, path.join(projectDir, 'junction'), 'junction');
    write('a.ts', 'x');
    const document = await open('a.ts');
    savePath = path.join(projectDir, 'junction', 'copy.ts');
    expect(await service.saveAs(document.id, document.version, 'x')).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.existsSync(path.join(outside, 'copy.ts'))).toBe(false);
  });
});

// Holds the first in-place write of target at its open until release; opens records every open of target once it is held.
function holdWrite(target: string): { reached: Promise<void>; release: () => void; opens: string[] } {
  const original = fs.promises.open.bind(fs.promises);
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let reach: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const opens: string[] = [];
  let held = false;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
    if (String(file) === target) {
      if (held) opens.push(String(flags));
      else if (flags === 'r+') {
        held = true;
        reach();
        await released;
      }
    }
    return original(file, flags, mode);
  });
  return { reached, release, opens };
}

describe('a save racing edits and other saves', () => {
  it('keeps text typed while the save was being written: the buffer stays dirty with it and its backup is scheduled', async () => {
    const file = write('typing.ts', 'base');
    const document = await open('typing.ts');
    const hold = holdWrite(file);
    const saving = saveText(document, 'one');
    await hold.reached;
    service.edit(document.id, { version: document.version, seq: 1, text: 'one two', overReload: false });
    backups.order.length = 0;
    hold.release();

    expect(await saving).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('one');
    expect(document).toMatchObject({ text: 'one two', diskText: 'one' });
    expect(isDocumentDirty(document)).toBe(true);
    expect(backups.order).toEqual(['changed:one two']);

    expect(await saveText(document, 'one two')).toEqual({ ok: true });
    expect(isDocumentDirty(document)).toBe(false);
    expect(backups.order.at(-1)).toBe('removed');
  });

  it('keeps a Search Editor dirty when its header changed while it was being written', async () => {
    const file = write('found.code-search', '# Query: needle\n\nresults\n');
    const document = await open('found.code-search');
    const hold = holdWrite(file);
    const saving = saveText(document, 'results!\n');
    await hold.reached;
    service.setSearchEditorConfig(document.id, { ...document.searchEditor!.config, query: 'other' });
    hold.release();
    expect(await saving).toEqual({ ok: true });
    expect(isDocumentDirty(document)).toBe(true);
  });

  it('keeps a settings buffer dirty with text typed while its save was being written, and takes only the written text as on disk', async () => {
    write('.damocles/settings.json', '{}');
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    settingsWriting = async () => {
      reach();
      await released;
    };
    const saving = service.save(settings.id, settings.version, '{ "a": 1 }');
    await reached;
    service.edit(settings.id, { version: settings.version, seq: 1, text: '{ "a": 12 }', overReload: false });
    release();
    expect(await saving).toEqual({ ok: true });
    expect(settings).toMatchObject({ text: '{ "a": 12 }', diskText: '{ "a": 1 }' });
    expect(isDocumentDirty(settings)).toBe(true);
  });

  it('runs one document\'s saves one at a time, so a second save never reads the file the first is writing', async () => {
    const file = write('twice.ts', 'base');
    const document = await open('twice.ts');
    const hold = holdWrite(file);
    const first = saveText(document, 'one');
    await hold.reached;
    const second = saveText(document, 'one two');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(hold.opens).toEqual([]);
    hold.release();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('one two');
    expect(document.conflict).toBe(false);
    expect(isDocumentDirty(document)).toBe(false);
  });

  it('writes the backup of a dirty buffer and waits for it to land before it writes the file in place', async () => {
    const file = write('torn.ts', 'base');
    const document = await open('torn.ts');
    const original = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (opened, flags, mode) => {
      if (String(opened) === file && flags === 'r+') backups.order.push('open');
      return original(opened, flags, mode);
    });
    backupLands = () => new Promise((resolve) => setTimeout(() => {
      backups.order.push('landed');
      resolve();
    }, 20));
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    backups.order.length = 0;
    expect(await saveText(document, 'mine')).toEqual({ ok: true });
    expect(backups.order).toEqual(['now:mine', 'landed', 'open', 'removed']);
  });

  it('writes every byte when the disk takes a write in parts', async () => {
    const file = write('short.ts', 'old old old');
    const document = await open('short.ts');
    const original = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (opened, flags, mode) => {
      const handle = await original(opened, flags, mode);
      if (String(opened) === file && flags === 'r+') {
        const write = handle.write.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesWritten: number; buffer: Buffer }>;
        let first = true;
        handle.write = (async (buffer: Buffer, offset: number, length: number, position: number) => {
          const part = first ? Math.ceil(length / 2) : length;
          first = false;
          return write(buffer, offset, part, position);
        }) as typeof handle.write;
      }
      return handle;
    });
    expect(await saveText(document, 'new text that is longer')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('new text that is longer');
  });
});

describe('save failures', () => {
  it('answers a save and an overwrite whose disk read fails with the reason, never a rejection', async () => {
    const file = write('folder.ts', 'x');
    const document = await open('folder.ts');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'folder.ts\': The path is a folder.' });
    answer = 0;
    expect(await service.overwrite(document.id)).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'folder.ts\': The path is a folder.' });
    expect(logged.some((line) => line.includes(file) && line.includes('is not a file'))).toBe(true);
  });

  it('keeps the buffer, its conflict and its backup when Revert cannot take the file\'s text', async () => {
    const file = write('binary.ts', 'one');
    const document = await open('binary.ts');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, Buffer.from([1, 0, 2]));
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'conflict' });
    expect(await service.revert(document.id)).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('binary.ts') });
    expect(document).toMatchObject({ text: 'mine', conflict: true });
    expect(backups.removed).not.toContain(document.backupId);
  });

  it('never puts a buffer with no file in conflict: a Save As over replaced text fails, and keystrokes over a run are taken', async () => {
    const document = service.openSearchEditor(project.key, DEFAULT_SEARCH_EDITOR_CONFIG, 'body', { dirty: false });
    service.setSearchEditorResults(document.id, 'new body');
    savePath = path.join(projectDir, 'q.code-search');
    expect(await service.saveAs(document.id, 1, 'body')).toMatchObject({ ok: false, reason: 'failed', message: expect.any(String) });
    expect(document).toMatchObject({ conflict: false, text: 'new body' });
    expect(fs.existsSync(savePath)).toBe(false);

    service.edit(document.id, { version: document.version, seq: 1, text: 'typed over the run', overReload: true });
    expect(document).toMatchObject({ conflict: false, text: 'typed over the run' });
  });

  it('saves a settings file with mixed line endings against the version of its bytes on disk', async () => {
    const file = write('.damocles/settings.json', '{\r\n"a": 1\n}\r\n');
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    expect(await service.save(settings.id, settings.version, '{}')).toEqual({ ok: true });
    expect(settingsBaseVersions).toEqual([settingsFileVersion(fs.readFileSync(file, 'utf8'))]);
  });
});

// The next in-place write of target lands the first half of its bytes, or none, then fails with code, as a disk that fills up
// or errors mid-write does.
function failWrite(target: string, code: string | undefined, landed: 'half' | 'none'): void {
  const original = fs.promises.open.bind(fs.promises);
  let failed = false;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (opened, flags, mode) => {
    const handle = await original(opened, flags, mode);
    if (failed || String(opened) !== target || flags !== 'r+') return handle;
    failed = true;
    const write = handle.write.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesWritten: number; buffer: Buffer }>;
    handle.write = (async (buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesWritten: number; buffer: Buffer }> => {
      if (landed === 'half') await write(buffer, offset, Math.ceil(length / 2), position);
      throw Object.assign(new Error(`${code ?? 'EIO'}: raw failure, write '${target}'`), code === undefined ? {} : { code });
    }) as typeof handle.write;
    return handle;
  });
}

describe('a save that fails partway (textFileEditorModel.ts handleSaveError)', () => {
  it('keeps a clean buffer dirty with a backup when half its bytes landed, so the torn file raises the conflict bar instead of loading', async () => {
    // Mixed line endings: the clean buffer is written in its majority LF, shorter than the file, so half of it tears the file.
    const file = write('mixed.ts', 'x\r\ny\r\nz\nw\nv\n');
    const document = await open('mixed.ts');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    expect(isDocumentDirty(document)).toBe(false);
    failWrite(file, 'ENOSPC', 'half');
    backups.order.length = 0;
    changes.length = 0;

    expect(await saveText(document, document.text)).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.readFileSync(file, 'utf8')).toBe('x\ny\nz\nz\nw\nv\n');
    expect(isDocumentDirty(document)).toBe(true);
    expect(changes).toEqual([{ documentId: document.id, content: false }]);
    expect(backups.order).toEqual(['changed:x\ny\nz\nw\nv\n']);

    watcher.fireChange(file);
    await waitFor(() => document.conflict);
    expect(document).toMatchObject({ text: 'x\ny\nz\nw\nv\n', version: 1 });
    expect(backups.removed).not.toContain(document.backupId);
    expect(await saveText(document, document.text)).toEqual({ ok: false, reason: 'conflict' });

    // Revert is the user's choice of the file as it is now, and leaves the buffer clean.
    expect(await service.revert(document.id)).toEqual({ ok: true });
    expect(document.conflict).toBe(false);
    expect(isDocumentDirty(document)).toBe(false);
  });

  it('stays dirty after a failed save until a save lands, even when the buffer is edited back to the text last on disk', async () => {
    const file = write('back.ts', 'base');
    const document = await open('back.ts');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    failWrite(file, 'EIO', 'none');
    expect(await saveText(document, 'mine')).toMatchObject({ ok: false, reason: 'failed' });

    service.edit(document.id, { version: document.version, seq: 2, text: 'base', overReload: false });
    expect(isDocumentDirty(document)).toBe(true);
    expect(backups.order.at(-1)).toBe('changed:base');

    vi.restoreAllMocks();
    expect(await saveText(document, 'base')).toEqual({ ok: true });
    expect(isDocumentDirty(document)).toBe(false);
    expect(backups.order.at(-1)).toBe('removed');
  });

  it('takes a failed save\'s buffer as clean once the file on disk holds its text', async () => {
    const file = write('equal.ts', 'base');
    const document = await open('equal.ts');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    failWrite(file, 'EIO', 'none');
    expect(await saveText(document, 'mine')).toMatchObject({ ok: false, reason: 'failed' });
    fs.writeFileSync(file, 'mine');
    watcher.fireChange(file);
    await waitFor(() => document.diskText === 'mine');
    expect(document.conflict).toBe(false);
    expect(isDocumentDirty(document)).toBe(false);
    expect(backups.order.at(-1)).toBe('removed');
  });
});

/** The record a real backup of the document reads back as, which the next launch restores from. */
async function backupOf(document: TextDocument): Promise<BackupRecord> {
  const store = new BackupStore(root, (line) => logged.push(line));
  expect(await store.writeNow(document)).toBe(true);
  const [record, ...others] = await store.list();
  expect(others).toEqual([]);
  return record!;
}

// VS Code restores a backup with the etag it was made with (textFileEditorModel.ts resolveFromBackup), so a later save is
// checked against the version the edits were based on.
describe('a hot-exit backup of a file and the disk version its text was edited from', () => {
  const edit = (document: TextDocument, text: string): void => {
    service.edit(document.id, { version: document.version, seq: document.editSeq + 1, text, overReload: false });
  };

  // The document goes with the app, and its record is what the next launch finds.
  async function quit(document: TextDocument): Promise<BackupRecord> {
    const record = await backupOf(document);
    service.release(document.id, false);
    return record;
  }

  async function relaunch(record: BackupRecord): Promise<TextDocument> {
    if (record.target.kind !== 'project') throw new Error('not a project file');
    const opened = await service.openProjectFile(record.target.projectKey, record.target.relativePath, { missing: record });
    if (!opened.ok || opened.document.kind !== 'text') throw new Error('not reopened');
    service.restoreBuffer(opened.document.id, record.text, record.backupId, record.base);
    return opened.document;
  }

  it('puts a file changed while the app was closed in conflict, which a save refuses and only Overwrite writes over', async () => {
    const file = write('a.ts', 'base');
    const before = await open('a.ts');
    edit(before, 'mine');
    const record = await quit(before);
    fs.writeFileSync(file, 'theirs');

    const document = await relaunch(record);
    expect(document).toMatchObject({ text: 'mine', conflict: true, backupId: record.backupId });
    expect(isDocumentDirty(document)).toBe(true);
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'conflict' });
    expect(fs.readFileSync(file, 'utf8')).toBe('theirs');
    expect(await service.diskText(document.id)).toBe('theirs');
    expect(await service.overwrite(document.id)).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    expect(document.conflict).toBe(false);
  });

  it('brings a conflict from before the quit back at every relaunch until the user resolves it', async () => {
    const file = write('a.ts', 'base');
    const before = await open('a.ts');
    edit(before, 'mine');
    fs.writeFileSync(file, 'theirs');
    platform.fileWatchers.watcher(path.dirname(file), '*').fireChange(file);
    await waitFor(() => before.conflict);

    const once = await relaunch(await quit(before));
    expect(once).toMatchObject({ text: 'mine', conflict: true });
    const again = await relaunch(await quit(once));
    expect(again).toMatchObject({ text: 'mine', conflict: true });
    expect(await service.revert(again.id)).toEqual({ ok: true });
    expect(again).toMatchObject({ text: 'theirs', conflict: false });
    expect(isDocumentDirty(again)).toBe(false);
  });

  it('restores over the version its text was edited from with no conflict, though the file was touched, and saves', async () => {
    const file = write('a.ts', 'base');
    const before = await open('a.ts');
    edit(before, 'mine');
    const record = await quit(before);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const document = await relaunch(record);
    expect(document).toMatchObject({ text: 'mine', conflict: false });
    expect(await saveText(document, 'mine')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
  });

  it('restores clean, and drops its backup, once the changed file holds the buffer\'s own text', async () => {
    const file = write('a.ts', 'base');
    const before = await open('a.ts');
    edit(before, 'mine');
    const record = await quit(before);
    fs.writeFileSync(file, 'mine');
    const document = await relaunch(record);
    expect(document.conflict).toBe(false);
    expect(isDocumentDirty(document)).toBe(false);
    expect(backups.removed).toContain(record.backupId);
  });

  it('takes the file as it is now for the version of a record that names none, as an older build wrote it', async () => {
    const file = write('a.ts', 'base');
    const before = await open('a.ts');
    edit(before, 'mine');
    const { base: _base, ...record } = await quit(before);
    fs.writeFileSync(file, 'theirs');
    const document = await relaunch(record);
    expect(document).toMatchObject({ text: 'mine', conflict: false });
    expect(await saveText(document, 'mine')).toEqual({ ok: true });
  });

  it.each(['before', 'after'] as const)('restores a file deleted %s the quit as an orphan a save writes back, and as a conflict once it is there again with other text', async (deleted) => {
    const file = write('gone.ts', 'base');
    const before = await open('gone.ts');
    edit(before, 'mine');
    if (deleted === 'before') {
      fs.rmSync(file);
      platform.fileWatchers.watcher(path.dirname(file), '*').fireDelete(file);
      await waitFor(() => before.orphaned);
    }
    const record = await quit(before);
    fs.rmSync(file, { force: true });
    const orphan = await relaunch(record);
    expect(orphan).toMatchObject({ text: 'mine', orphaned: true, conflict: false });
    service.release(orphan.id, false);

    fs.writeFileSync(file, 'theirs');
    const document = await relaunch(record);
    expect(document).toMatchObject({ text: 'mine', orphaned: false, conflict: true });
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'conflict' });
    expect(fs.readFileSync(file, 'utf8')).toBe('theirs');
    service.release(document.id, false);

    fs.rmSync(file);
    const again = await relaunch(record);
    expect(await saveText(again, 'mine')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
  });

  it('brings back the conflict of text typed over a reload, whose own version the disk no longer tells', async () => {
    const file = write('a.ts', 'base');
    const before = await open('a.ts');
    fs.writeFileSync(file, 'theirs');
    platform.fileWatchers.watcher(path.dirname(file), '*').fireChange(file);
    await waitFor(() => before.text === 'theirs');
    // the shell saved the replaced version before it sent the text it kept over the reload
    expect(await service.save(before.id, 1, 'base!')).toEqual({ ok: false, reason: 'conflict' });
    service.edit(before.id, { version: 2, seq: 1, text: 'base!', overReload: true });
    expect(before).toMatchObject({ text: 'base!', conflict: true });
    expect(await relaunch(await quit(before))).toMatchObject({ text: 'base!', conflict: true });
  });

  it('brings back the conflict an Overwrite left when its write failed', async () => {
    const file = write('a.ts', 'base');
    const before = await open('a.ts');
    edit(before, 'mine');
    fs.writeFileSync(file, 'theirs');
    expect(await saveText(before, 'mine')).toEqual({ ok: false, reason: 'conflict' });
    failWrite(file, 'EACCES', 'none');
    expect(await service.overwrite(before.id)).toMatchObject({ ok: false, reason: 'failed' });
    expect(before.conflict).toBe(true);
    vi.restoreAllMocks();
    expect(await relaunch(await quit(before))).toMatchObject({ text: 'mine', conflict: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('theirs');
  });

  it('restores a failed save\'s buffer in conflict with the file its write tore, and with no conflict when the file is whole', async () => {
    const torn = write('torn.ts', 'base text');
    const before = await open('torn.ts');
    failWrite(torn, 'ENOSPC', 'half');
    expect(await saveText(before, 'mine')).toMatchObject({ ok: false, reason: 'failed' });
    vi.restoreAllMocks();
    expect(fs.readFileSync(torn, 'utf8')).toBe('mise text');
    const document = await relaunch(await quit(before));
    expect(document).toMatchObject({ text: 'mine', conflict: true });
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'conflict' });
    expect(await service.overwrite(document.id)).toEqual({ ok: true });
    expect(fs.readFileSync(torn, 'utf8')).toBe('mine');
    fs.rmSync(path.join(root, 'backups'), { recursive: true });

    const whole = write('whole.ts', 'base');
    const refused = await open('whole.ts');
    failWrite(whole, 'EACCES', 'none');
    expect(await saveText(refused, 'mine')).toMatchObject({ ok: false, reason: 'failed' });
    vi.restoreAllMocks();
    const kept = await relaunch(await quit(refused));
    expect(kept).toMatchObject({ text: 'mine', conflict: false });
    expect(await saveText(kept, 'mine')).toEqual({ ok: true });
  });
});

describe('Revert of a file deleted on disk (textFileEditorModel.ts revert ignores FILE_NOT_FOUND)', () => {
  it('keeps the text, clears the dirty state and the conflict, and leaves the document deleted until a save writes it back', async () => {
    const file = write('gone.ts', 'base');
    const document = await open('gone.ts');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    service.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, 'theirs');
    watcher.fireChange(file);
    await waitFor(() => document.conflict);
    // No watcher event for the delete yet: the Revert itself finds the file gone.
    fs.rmSync(file);
    changes.length = 0;

    expect(await service.revert(document.id)).toEqual({ ok: true });
    expect(document).toMatchObject({ text: 'mine', conflict: false, orphaned: true, version: 1 });
    expect(isDocumentDirty(document)).toBe(false);
    expect(backups.removed).toContain(document.backupId);
    expect(changes).toContainEqual({ documentId: document.id, content: false });
    expect(changes).not.toContainEqual({ documentId: document.id, content: true });

    expect(await saveText(document, 'mine')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    expect(document.orphaned).toBe(false);
  });
});

describe('save failure messages (textFileSaveErrorHandler.ts genericSaveError)', () => {
  const unexpected = 'An unexpected error occurred. The log has the details.';
  it.each([
    ['ENOSPC', 'There is not enough space on the disk.'],
    ['EACCES', 'Insufficient permissions.'],
    ['EPERM', 'Insufficient permissions.'],
    ['EROFS', 'The file system is read-only.'],
    ['EBUSY', 'The file is in use or locked by another program.'],
    ['EAGAIN', 'The file is in use or locked by another program.'],
    ['EISDIR', 'The path is a folder.'],
    ['ENOENT', 'Its folder no longer exists.'],
    ['ENAMETOOLONG', 'The path is too long.'],
    ['EMFILE', 'Too many files are open.'],
    ['EIO', unexpected],
    [undefined, unexpected],
  ])('names the file by its base name and words %s, and only the log has the raw error and path', async (code, reason) => {
    const file = write('src/named.ts', 'base');
    const document = await open('src/named.ts');
    failWrite(file, code, 'none');
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'failed', message: `Failed to save 'named.ts': ${reason}` });
    expect(logged.some((line) => line.includes(file) && line.includes('raw failure'))).toBe(true);
  });

  it('names a file with control and bidi characters by their escapes', async () => {
    const file = write('src/a\u202Eb\u2066.ts', 'base');
    const document = await open('src/a\u202Eb\u2066.ts');
    failWrite(file, 'EACCES', 'none');
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'failed', message: "Failed to save 'a\\u{202E}b\\u{2066}.ts': Insufficient permissions." });
  });

  it('names the chosen file when Save As fails, and the document stays where it was', async () => {
    const target = write('src/target.ts', 'other');
    write('src/source.ts', 'base');
    const document = await open('src/source.ts');
    savePath = target;
    failWrite(target, 'EROFS', 'none');
    expect(await service.saveAs(document.id, document.version, 'mine')).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'target.ts\': The file system is read-only.' });
    expect(document.name).toBe('source.ts');
  });

  it('words an overwrite of a settings file that can no longer be read', async () => {
    const file = write('.damocles/settings.json', '{}');
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(await service.overwrite(settings.id)).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'settings.json\': The path is a folder.' });
    expect(logged.some((line) => line.includes(file))).toBe(true);
  });

  it.runIf(process.platform === 'win32')('neither opens nor overwrites a settings file whose folder links onto a network share, reading nothing through the link', async () => {
    write('.damocles/settings.json', '{}');
    const opened = (await service.openSettingsFile('project')) as TextDocument;
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'settings.json'), '{"a":1}');
    fs.rmSync(path.join(projectDir, '.damocles'), { recursive: true });
    const link = path.join(projectDir, '.damocles');
    fs.symlinkSync(elsewhere, link, 'junction');
    // the walk reads the junction as one onto \\host\share; every other call naming a path through it is recorded
    const through: string[] = [];
    const readlink = fs.promises.readlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) => (String(file).toLowerCase() === link.toLowerCase() ? '\\\\host\\share\\x' : readlink(file))) as never);
    for (const name of ['stat', 'open', 'readFile', 'realpath'] as const) {
      const original = fs.promises[name].bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs.promises, name).mockImplementation((async (file: fs.PathLike, ...rest: unknown[]) => {
        if (String(file).toLowerCase().startsWith(link.toLowerCase())) through.push(`${name} ${String(file)}`);
        return original(file, ...rest);
      }) as never);
    }
    const file = path.join(link, 'settings.json');
    expect(await service.overwrite(opened.id)).toEqual({ ok: false, reason: 'failed', message: `Failed to save 'settings.json': ${file} links to a network share or WSL path, so Damocles does not read it.` });
    await expect(service.openSettingsFile('project')).rejects.toMatchObject({ text: { message: '{0} links to a network share or WSL path, so Damocles does not read it.', args: [file] } });
    expect(through).toEqual([]);
    expect(settingsSaves).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('refuses the watcher\'s re-read, Revert and Compare of an open settings file whose folder was swapped for a link onto a network share, reading nothing through the link', async () => {
    write('.damocles/settings.json', '{}');
    const opened = (await service.openSettingsFile('project')) as TextDocument;
    // the watch's base is the settings file's scope root, so the watcher factory judges the link below it
    const watcher = platform.fileWatchers.watcher(projectDir, '.damocles/settings.json');
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'settings.json'), '{"a":1}');
    fs.rmSync(path.join(projectDir, '.damocles'), { recursive: true });
    const link = path.join(projectDir, '.damocles');
    fs.symlinkSync(elsewhere, link, 'junction');
    const through: string[] = [];
    const readlink = fs.promises.readlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) => (String(file).toLowerCase() === link.toLowerCase() ? '\\\\host\\share\\x' : readlink(file))) as never);
    for (const name of ['stat', 'lstat', 'open', 'readFile', 'realpath'] as const) {
      const original = fs.promises[name].bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs.promises, name).mockImplementation((async (file: fs.PathLike, ...rest: unknown[]) => {
        const spelled = String(file).toLowerCase();
        if (spelled.startsWith(`${link.toLowerCase()}\\`) || (spelled === link.toLowerCase() && name !== 'lstat')) through.push(`${name} ${String(file)}`);
        return original(file, ...rest);
      }) as never);
    }
    const file = path.join(link, 'settings.json');
    const refusal = `${file} links to a network share or WSL path, so Damocles does not read it.`;
    watcher.fireChange(file);
    await waitFor(() => logged.some((line) => line.includes(refusal)));
    expect(opened.text).toBe('{}');
    expect(await service.revert(opened.id)).toEqual({ ok: false, reason: 'failed', message: refusal });
    await expect(service.diskText(opened.id)).rejects.toMatchObject({ text: { message: '{0} links to a network share or WSL path, so Damocles does not read it.', args: [file] } });
    expect(opened.text).toBe('{}');
    expect(through).toEqual([]);
  });

  it('refuses an overwrite of a settings file grown past the editor\'s hard limit, never reading it whole', async () => {
    const file = write('.damocles/settings.json', '{}');
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    fs.truncateSync(file, EDITOR_HARD_MAX_DOCUMENT_BYTES + 1);
    expect(await service.overwrite(settings.id)).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'settings.json\': The file on disk is too large for the editor.' });
    expect(settingsSaves).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('refuses an overwrite of a settings file a FIFO replaced, never waiting for a writer', async () => {
    const file = write('.damocles/settings.json', '{}');
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    fs.rmSync(file);
    execFileSync('mkfifo', [file]);
    try {
      const overwritten = await Promise.race([service.overwrite(settings.id), new Promise((resolve) => setTimeout(() => resolve('still waiting after 2 s'), 2000))]);
      expect(overwritten).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'settings.json\': The path is not a file.' });
      expect(settingsSaves).toEqual([]);
    } finally {
      releaseFifo(file);
    }
  });

  it('words a settings file whose write failed by its errno code, and keeps the settings writer\'s own refusals', async () => {
    write('.damocles/settings.json', '{}');
    const settings = (await service.openSettingsFile('project')) as TextDocument;
    settingsOutcome = { ok: false, error: { message: 'Could not save {0}: {1}', args: [projectDir, 'raw'] }, conflict: false, cause: Object.assign(new Error('raw'), { code: 'EACCES' }) };
    expect(await service.save(settings.id, settings.version, '{ }')).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'settings.json\': Insufficient permissions.' });
    settingsOutcome = { ok: false, error: { message: 'Not saved: the text is not valid JSON. {0}', args: ['Unexpected end of input'] }, conflict: false };
    expect(await service.save(settings.id, settings.version, '{')).toEqual({ ok: false, reason: 'failed', message: 'Not saved: the text is not valid JSON. Unexpected end of input' });
  });

  it('words a save it refuses itself by that refusal, not as unexpected', async () => {
    const file = write('src/swapped.ts', 'base');
    const document = await open('src/swapped.ts');
    const original = fs.promises.open.bind(fs.promises);
    // The opened handle is not the file confinement checked, as when the file is replaced between the check and the open.
    vi.spyOn(fs.promises, 'open').mockImplementation(async (opened, flags, mode) => {
      const handle = await original(opened, flags, mode);
      if (String(opened) === file && flags === 'r+') handle.stat = (async () => ({ isFile: () => true, dev: 0n, ino: 0n })) as unknown as typeof handle.stat;
      return handle;
    });
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'swapped.ts\': The file was replaced while it was being saved.' });
    expect(fs.readFileSync(file, 'utf8')).toBe('base');
    expect(logged.some((line) => line.includes(file) && line.includes('changed while it was being saved'))).toBe(true);
  });

  it('words a save that fails with a coded LocalizedError by its own text', async () => {
    const file = write('src/timeout.ts', 'base');
    const document = await open('src/timeout.ts');
    const original = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (opened, flags, mode) => {
      if (String(opened) === file && flags === 'r+') throw Object.assign(new LocalizedError({ message: 'The drive {0} did not answer within a second.', args: ['Q:\\'] }), { code: 'ETIMEDOUT' });
      return original(opened, flags, mode);
    });
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'timeout.ts\': The drive Q:\\ did not answer within a second.' });
  });

  it('words a write the disk takes no bytes of', async () => {
    const file = write('src/full.ts', 'base');
    const document = await open('src/full.ts');
    const original = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (opened, flags, mode) => {
      const handle = await original(opened, flags, mode);
      if (String(opened) === file && flags === 'r+') handle.write = (async () => ({ bytesWritten: 0, buffer: Buffer.alloc(0) })) as unknown as typeof handle.write;
      return handle;
    });
    expect(await saveText(document, 'mine')).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'full.ts\': The disk stopped accepting data.' });
  });

  it('words a Search replace that cannot write the file, and only the log has the raw error', async () => {
    const file = write('src/replaced.ts', 'base');
    const read = await service.readClosedFile(project.key, 'src/replaced.ts');
    if (read.kind !== 'text') throw new Error(`not text: ${read.kind}`);
    failWrite(file, 'ENOSPC', 'none');
    expect(await service.writeClosedFile(read, 'mine')).toEqual({ ok: false, reason: 'failed', message: 'There is not enough space on the disk.' });
    expect(logged.some((line) => line.includes(file) && line.includes('raw failure'))).toBe(true);
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition never held');
}

describe('documents of projects on other hosts', () => {
  const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
  const noBackups: Backups = { changed: () => undefined, writeNow: async () => true, remove: () => undefined };
  const noSettings = { locate: () => undefined, save: async (): Promise<SettingsFileSaveOutcome> => { throw new Error('no settings file in this test'); } };

  function serviceOver(projects: readonly Project[], workspaces: Workspaces, authorityOs: (authority: string) => NodeJS.Platform): DocumentService {
    return new DocumentService({
      spellings: unretainedSpellings(),
      sessionFiles: noSessionFiles,
      render: englishText,
      hostLabel: (authority) => ({ hostId: authority, name: authority }), uploadsConflicted: () => undefined, warn: () => undefined, reopen: () => undefined,
      projects: () => projects, workspaces, authorityOs, ask: async () => 0, t, log: (line) => logged.push(line), pickSavePath: async () => undefined, backups: noBackups, settings: noSettings,
    });
  }

  it('keeps a folder open here and through a host as two files, each saved and replaced through its own authority', async () => {
    write('src/a.ts', 'base');
    const remote = testRemote({ watchers: platform.fileWatchers });
    const away: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    const documents = serviceOver([project, away], testWorkspaces({ watchers: platform.fileWatchers, remote: () => remote.workspace() }), () => process.platform);
    const there = await documents.openProjectFile(away.key, 'src/a.ts');
    const here = await documents.openProjectFile(project.key, 'src/a.ts');
    if (!there.ok || !here.ok || here.document.kind !== 'text') throw new Error('not opened');
    expect(here.document.id).not.toBe(there.document.id);
    remote.disconnect('network');
    expect(await documents.save(here.document.id, here.document.version, 'local')).toEqual({ ok: true });
    // a replace in the local file, which no local editor holds, is not refused for the host's editor of the same path
    const remoteRoot = testRemote({ watchers: platform.fileWatchers });
    const onlyThere = serviceOver([project, away], testWorkspaces({ watchers: platform.fileWatchers, remote: () => remoteRoot.workspace() }), () => process.platform);
    await onlyThere.openProjectFile(away.key, 'src/a.ts');
    const unheld = await onlyThere.readClosedFile(project.key, 'src/a.ts');
    if (unheld.kind !== 'text') throw new Error(unheld.kind);
    expect(await onlyThere.writeClosedFile(unheld, 'replaced')).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(projectDir, 'src', 'a.ts'), 'utf8')).toBe('replaced');
    onlyThere.dispose();
    documents.dispose();
    remoteRoot.disconnect('the test ended');
  });

  it('words a host\'s failed write by the code the host reported', async () => {
    const file = write('src/full.ts', 'base');
    const remote = testRemote({ watchers: platform.fileWatchers });
    const away: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    const documents = serviceOver([away], testWorkspaces({ watchers: platform.fileWatchers, remote: () => remote.workspace() }), () => process.platform);
    const opened = await documents.openProjectFile(away.key, 'src/full.ts');
    if (!opened.ok || opened.document.kind !== 'text') throw new Error('not opened');
    const document = opened.document;
    failWrite(file, 'ENOSPC', 'none');
    expect(await documents.save(document.id, document.version, 'mine')).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'full.ts\': There is not enough space on the disk.' });
    documents.dispose();
    remote.disconnect('the test ended');
  });

  it('offers Save As of a host\'s file under its name in a local project, never at its path on the host', async () => {
    const remoteDir = path.join(root, 'remote');
    fs.mkdirSync(path.join(remoteDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(remoteDir, 'src', 'b.ts'), 'base');
    const remote = testRemote({ watchers: platform.fileWatchers });
    const away: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(remoteDir)), fsPath: remoteDir, name: 'remote' };
    const offered: string[] = [];
    const documents = new DocumentService({
      spellings: unretainedSpellings(),
      sessionFiles: noSessionFiles,
      render: englishText,
      hostLabel: (authority) => ({ hostId: authority, name: authority }), uploadsConflicted: () => undefined, warn: () => undefined, reopen: () => undefined,
      projects: () => [away, project], workspaces: testWorkspaces({ watchers: platform.fileWatchers, remote: () => remote.workspace() }), authorityOs: () => process.platform,
      ask: async () => 0, t, log: (line) => logged.push(line), backups: noBackups, settings: noSettings,
      pickSavePath: async (defaultPath) => {
        offered.push(defaultPath);
        return undefined;
      },
    });
    const opened = await documents.openProjectFile(away.key, 'src/b.ts');
    if (!opened.ok || opened.document.kind !== 'text') throw new Error('not opened');
    expect(await documents.saveAs(opened.document.id, opened.document.version, 'base')).toEqual({ ok: false, reason: 'cancelled' });
    expect(offered).toEqual([path.join(projectDir, 'b.ts')]);
    documents.dispose();
    remote.disconnect('the test ended');
  });

  it('words a save whose connection closes during the write as the host not being connected', async () => {
    const file = write('src/cut.ts', 'base');
    const remote = testRemote({ watchers: platform.fileWatchers });
    const away: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    const documents = serviceOver([away], testWorkspaces({ watchers: platform.fileWatchers, remote: () => remote.workspace() }), () => process.platform);
    const opened = await documents.openProjectFile(away.key, 'src/cut.ts');
    if (!opened.ok || opened.document.kind !== 'text') throw new Error('not opened');
    const original = fs.promises.open.bind(fs.promises);
    let writing!: () => void;
    const reached = new Promise<void>((resolve) => { writing = resolve; });
    // the host's write never finishes, so the connection closes under it
    vi.spyOn(fs.promises, 'open').mockImplementation(async (opened, flags, mode) => {
      if (String(opened) === file && flags === 'r+') {
        writing();
        return new Promise<never>(() => undefined);
      }
      return original(opened, flags, mode);
    });
    const saved = documents.save(opened.document.id, opened.document.version, 'mine');
    await reached;
    remote.disconnect('network');
    expect(await saved).toEqual({ ok: false, reason: 'failed', message: 'Failed to save \'cut.ts\': loopback is not connected.' });
    documents.dispose();
  });

  it('watches open documents again over their host\'s next connection, and takes what changed on disk while the host was away', async () => {
    const cleanFile = write('src/clean.ts', 'base');
    const editedFile = write('src/edited.ts', 'base');
    let remote = testRemote({ watchers: platform.fileWatchers });
    const away: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    const documents = serviceOver([away], testWorkspaces({ watchers: platform.fileWatchers, remote: () => remote.workspace() }), () => process.platform);
    const srcDir = path.join(projectDir, 'src');
    const live = (): FakeFileWatcher[] => platform.fileWatchers.watchers.filter((watcher) => !watcher.disposed && watcher.base === srcDir);
    try {
      const clean = await documents.openProjectFile(away.key, 'src/clean.ts');
      const edited = await documents.openProjectFile(away.key, 'src/edited.ts');
      if (!clean.ok || clean.document.kind !== 'text' || !edited.ok || edited.document.kind !== 'text') throw new Error('not opened');
      const [cleanDocument, editedDocument] = [clean.document, edited.document];
      documents.edit(editedDocument.id, { version: editedDocument.version, seq: 1, text: 'mine', overReload: false });
      await vi.waitFor(() => expect(live()).toHaveLength(2));
      remote.disconnect('network');
      documents.connectionsChanged();
      fs.writeFileSync(cleanFile, 'changed while away');
      fs.writeFileSync(editedFile, 'changed while away');
      remote = testRemote({ watchers: platform.fileWatchers });
      documents.connectionsChanged();
      await vi.waitFor(() => expect(cleanDocument.text).toBe('changed while away'));
      await vi.waitFor(() => expect(editedDocument.conflict).toBe(true));
      expect(editedDocument.text).toBe('mine');
      await vi.waitFor(() => expect(live()).toHaveLength(2));
      fs.writeFileSync(cleanFile, 'changed after');
      for (const watcher of live()) watcher.fireChange(cleanFile);
      await vi.waitFor(() => expect(cleanDocument.text).toBe('changed after'));
    } finally {
      documents.dispose();
      remote.disconnect('the test ended');
    }
  });

  it('names, watches and tells files apart by the path rules of the host they are on, whatever this computer runs', async () => {
    // a POSIX host, where case makes two files, and a Windows host, where it does not
    const posix: Project = { key: projectKeyOf({ kind: 'loopback' }, '/srv/app'), fsPath: '/srv/app', name: 'app' };
    const windows: Project = { key: projectKeyOf({ kind: 'ssh', hostId: 'w' }, 'c:\\work\\app'), fsPath: 'C:\\Work\\App', name: 'App' };
    const watched: string[] = [];
    const hostWorkspace = (root: string, flavor: path.PlatformPath): ProjectWorkspace => ({
      files: {
        confineExisting: async (_project: Project, relativePath: string) => (relativePath.includes('moved') ? { ok: false, reason: 'missing' } : { ok: true, path: flavor.join(root, ...relativePath.split('/')) }),
        read: async () => ({ kind: 'bytes', bytes: Buffer.from('text'), mtimeMs: 1, dev: 1, ino: 1 }),
        watch: (base: string) => {
          watched.push(base);
          return { dispose: () => undefined };
        },
      },
    }) as unknown as ProjectWorkspace;
    const hosts: Record<string, ProjectWorkspace> = { loopback: hostWorkspace(posix.fsPath, path.posix), 'ssh+w': hostWorkspace(windows.fsPath, path.win32) };
    const documents = serviceOver([posix, windows], testWorkspaces({ watchers: platform.fileWatchers, remote: (authority) => hosts[authority]! }), (authority) => (authority === 'ssh+w' ? 'win32' : 'linux'));
    const openIn = async (owner: Project, relativePath: string) => {
      const result = await documents.openProjectFile(owner.key, relativePath);
      if (!result.ok) throw new Error(result.reason);
      return result.document;
    };
    const [upper, lower] = [await openIn(posix, 'src/A.ts'), await openIn(posix, 'src/a.ts')];
    expect(upper.id).not.toBe(lower.id);
    const [winUpper, winLower] = [await openIn(windows, 'src/A.ts'), await openIn(windows, 'src/a.ts')];
    expect(winUpper.id).toBe(winLower.id);
    expect([upper.name, winUpper.name]).toEqual(['A.ts', 'A.ts']);
    expect(watched).toEqual(['/srv/app/src', '/srv/app/src', 'C:\\Work\\App\\src']);
    // a Files rename whose new name the host cannot confine yet leaves the document at the path joined in the host's rules
    await documents.rename(posix.key, 'src/A.ts', async () => ({ ok: true, relativePath: 'src/moved/B.ts' }));
    expect(documents.get(upper.id)?.location?.path).toBe('/srv/app/src/moved/B.ts');
    documents.dispose();
  });
});

describe('documents of a host that is not connected', () => {
  const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
  const removed: string[] = [];
  const backups: Backups = { changed: () => undefined, writeNow: async () => true, remove: (id) => { removed.push(id); } };
  const noSettings = { locate: () => undefined, save: async (): Promise<SettingsFileSaveOutcome> => { throw new Error('no settings file in this test'); } };

  function offlineHost(served: (workspace: ProjectWorkspace) => ProjectWorkspace = (workspace) => workspace) {
    let connected: ReturnType<typeof testRemote> | undefined;
    const away: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    const replaced: Array<{ from: string; to: string }> = [];
    const warned: string[] = [];
    const documents = new DocumentService({
      spellings: unretainedSpellings(),
      sessionFiles: noSessionFiles,
      render: englishText,
      hostLabel: (authority) => ({ hostId: authority, name: 'prod-1' }), uploadsConflicted: () => undefined, warn: (message) => warned.push(message), reopen: () => undefined,
      projects: () => [away], authorityOs: () => process.platform, ask: async () => 0, t, log: (line) => logged.push(line), pickSavePath: async () => undefined, backups, settings: noSettings,
      workspaces: testWorkspaces({ watchers: platform.fileWatchers, remote: (authorityKey) => {
        if (!connected) throw new NotConnectedError(`${authorityKey} is not connected.`);
        return served(connected.workspace());
      } }),
    });
    documents.onDidReplace((replacement) => replaced.push(replacement));
    return {
      away,
      documents,
      replaced,
      warned,
      connect: () => {
        connected = testRemote({ watchers: platform.fileWatchers });
        documents.connectionsChanged();
      },
      disconnect: () => {
        connected?.disconnect('the host went away');
        connected = undefined;
        documents.connectionsChanged();
      },
      end: () => connected?.disconnect('the test ended'),
    };
  }

  it('shows a placeholder with no content of this computer, and opens the file once the host connects', async () => {
    write('src/a.ts', 'on the host');
    const host = offlineHost();
    expect(host.documents.awaitsHost({ projectKey: host.away.key })).toBe(true);
    const placeholder = host.documents.openOffline({ projectKey: host.away.key, relativePath: 'src/a.ts' });
    expect(host.documents.openOffline({ projectKey: host.away.key, relativePath: 'src/a.ts' })).toBe(placeholder);
    expect(host.documents.content(placeholder.id)).toEqual({ kind: 'offline', documentId: placeholder.id, hostId: 'loopback', hostName: 'prod-1' });
    host.connect();
    await waitFor(() => host.replaced.length === 1);
    const opened = host.documents.get(host.replaced[0]!.to);
    expect(host.replaced[0]!.from).toBe(placeholder.id);
    expect(opened?.kind === 'text' && opened.text).toBe('on the host');
    expect(host.documents.get(placeholder.id)).toBeUndefined();
    host.documents.dispose();
    host.end();
  });

  it('keeps a host file\'s placeholder, and the tabs on it, while the host\'s server opens no file outside its projects', async () => {
    const notes = path.join(outside, 'notes.txt');
    const host = offlineHost((workspace) => ({ ...workspace, files: { ...workspace.files, resolveOutside: () => Promise.reject(new OutsideFilesUnsupportedError('loopback')) } }));
    const placeholder = host.documents.openOffline({ host: 'loopback', path: notes });
    host.connect();
    await waitFor(() => logged.some((line) => line.includes(`opening ${notes} once its host connected failed`)));
    expect(host.replaced).toEqual([]);
    expect(host.documents.get(placeholder.id)).toBe(placeholder);
    expect(host.documents.content(placeholder.id)).toMatchObject({ kind: 'offline' });
    host.documents.dispose();
    host.end();
  });

  it('restores a backup dirty while the host is away, refuses to save it there, and takes the disk text as its baseline on connect', async () => {
    write('src/b.ts', 'saved');
    const host = offlineHost();
    const document = host.documents.openAwaitingHost(host.away.key, 'src/b.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
    host.documents.restoreBuffer(document.id, 'unsaved', document.backupId);
    expect(isDocumentDirty(document)).toBe(true);
    expect(await host.documents.save(document.id, document.version, 'unsaved')).toMatchObject({ ok: false, reason: 'failed' });
    expect(fs.readFileSync(path.join(projectDir, 'src', 'b.ts'), 'utf8')).toBe('saved');
    host.connect();
    await waitFor(() => document.awaitingHost === undefined);
    expect(document.diskText).toBe('saved');
    expect(document.text).toBe('unsaved');
    expect(document.conflict).toBe(false);
    expect(isDocumentDirty(document)).toBe(true);
    host.documents.dispose();
    host.end();
  });

  it('turns a backup whose buffer equals the disk clean once the baseline is known, and drops its backup', async () => {
    write('src/b.ts', 'saved');
    const host = offlineHost();
    const same = host.documents.openAwaitingHost(host.away.key, 'src/b.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
    host.documents.restoreBuffer(same.id, 'saved', same.backupId);
    host.connect();
    await waitFor(() => same.awaitingHost === undefined);
    expect(isDocumentDirty(same)).toBe(false);
    expect(removed).toContain(same.backupId);
    host.documents.dispose();
    host.end();
  });

  // the state of a file holding text, as a backup made of it earlier records it
  const diskOf = (text: string): DiskState => ({ exists: true, mtimeMs: 1, size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
  const NO_FILE: DiskState = { exists: false, mtimeMs: 0, size: 0, sha256: '' };

  it.each<[string, { onHost: string | undefined; base: DiskState | undefined; ends: { conflict: boolean; orphaned: boolean; dirty: boolean } }]>([
    ['in conflict with a file that changed since its text was edited', { onHost: 'theirs', base: diskOf('saved'), ends: { conflict: true, orphaned: false, dirty: true } }],
    ['in conflict with a file created since', { onHost: 'theirs', base: NO_FILE, ends: { conflict: true, orphaned: false, dirty: true } }],
    ['with no conflict over the version its text was edited from', { onHost: 'saved', base: diskOf('saved'), ends: { conflict: false, orphaned: false, dirty: true } }],
    ['with no conflict when its record names no version', { onHost: 'theirs', base: undefined, ends: { conflict: false, orphaned: false, dirty: true } }],
    ['clean when the changed file holds its text', { onHost: 'unsaved', base: diskOf('saved'), ends: { conflict: false, orphaned: false, dirty: false } }],
    ['orphaned when the file is gone', { onHost: undefined, base: diskOf('saved'), ends: { conflict: false, orphaned: true, dirty: true } }],
  ])('adopts a backup restored while its host was away %s', async (_ends, { onHost, base, ends }) => {
    if (onHost !== undefined) write('src/b.ts', onHost);
    const host = offlineHost();
    const document = host.documents.openAwaitingHost(host.away.key, 'src/b.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
    host.documents.restoreBuffer(document.id, 'unsaved', document.backupId, base);
    // a backup made while the host is still away keeps the version its text was edited from
    expect((await backupOf(document)).base).toEqual(base);
    host.connect();
    await waitFor(() => document.awaitingHost === undefined);
    expect({ conflict: document.conflict, orphaned: document.orphaned, dirty: isDocumentDirty(document) }).toEqual(ends);
    if (ends.conflict) {
      expect(await host.documents.save(document.id, document.version, 'unsaved')).toEqual({ ok: false, reason: 'conflict' });
      expect(fs.readFileSync(path.join(projectDir, 'src', 'b.ts'), 'utf8')).toBe(onHost);
      expect((await backupOf(document)).base).toEqual(base);
    }
    host.documents.dispose();
    host.end();
  });

  it('keeps one document per file while the host is away: a second backup finds the first, and a backup takes a placeholder\'s tabs', async () => {
    write('src/b.ts', 'saved');
    const host = offlineHost();
    const placeholder = host.documents.openOffline({ projectKey: host.away.key, relativePath: 'src/b.ts' });
    const waiting = host.documents.openAwaitingHost(host.away.key, 'src/b.ts', { encoding: 'utf8', bom: false, eol: '\n' });
    expect(host.replaced).toEqual([{ from: placeholder.id, to: waiting.id }]);
    expect(host.documents.get(placeholder.id)).toBeUndefined();
    host.documents.restoreBuffer(waiting.id, 'first', (waiting as TextDocument).backupId);
    expect(host.documents.openAwaitingHost(host.away.key, 'src/b.ts', { encoding: 'utf8', bom: false, eol: '\n' })).toBe(waiting);
    expect(host.documents.openOffline({ projectKey: host.away.key, relativePath: 'src/b.ts' })).toBe(waiting);
    expect(host.documents.all()).toEqual([waiting]);
    host.documents.dispose();
    host.end();
  });

  it('adopts a backup whose file lies under a link that leads out of its project, keeping the path through the link', async () => {
    const target = path.join(outside, 'elsewhere.ts');
    fs.writeFileSync(target, 'outside');
    const host = offlineHost();
    const backupId = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const document = host.documents.openAwaitingHost(host.away.key, 'out/elsewhere.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
    host.documents.restoreBuffer(document.id, 'unsaved', backupId);
    fs.symlinkSync(outside, path.join(projectDir, 'out'), 'junction');
    host.connect();
    await waitFor(() => document.awaitingHost === undefined);
    expect(host.replaced).toEqual([]);
    expect(document).toMatchObject({ text: 'unsaved', diskText: 'outside', backupId, location: { path: target, projectKey: host.away.key, relativePath: 'out/elsewhere.ts' } });
    expect(isDocumentDirty(document)).toBe(true);
    expect(host.warned).toEqual([]);
    expect(removed).not.toContain(backupId);
    host.documents.dispose();
    host.end();
  });

  describe('a backup adopted through a link while another path to its file is open', () => {
    const backupId = '4f8fad5b-d9cb-469f-a165-70867728950e';
    let target: string;
    let release: () => void;

    // the backup's confinement on connect waits until the other path's document is open
    function gatedHost() {
      const gate = new Promise<void>((resolve) => { release = resolve; });
      return offlineHost((workspace) => ({
        ...workspace,
        files: {
          ...workspace.files,
          confineExisting: async (owner: Project, relativePath: string, rule: LinkRule) => {
            if (relativePath.startsWith('out/')) await gate;
            return workspace.files.confineExisting(owner, relativePath, rule);
          },
        },
      }));
    }

    beforeEach(() => {
      target = path.join(outside, 'elsewhere.ts');
      fs.writeFileSync(target, 'outside');
      fs.symlinkSync(outside, path.join(projectDir, 'out'), 'junction');
      fs.symlinkSync(outside, path.join(projectDir, 'other'), 'junction');
    });

    it('restores the backup into the clean document of that file, which its tabs then show', async () => {
      const host = gatedHost();
      const document = host.documents.openAwaitingHost(host.away.key, 'out/elsewhere.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
      host.documents.restoreBuffer(document.id, 'unsaved', backupId);
      host.connect();
      const opened = await host.documents.openProjectFile(host.away.key, 'other/elsewhere.ts');
      if (!opened.ok) throw new Error('not opened');
      release();
      await waitFor(() => host.replaced.length === 1);
      expect(host.replaced).toEqual([{ from: document.id, to: opened.document.id }]);
      expect(opened.document).toMatchObject({ text: 'unsaved', diskText: 'outside', backupId, location: { path: target, relativePath: 'other/elsewhere.ts' } });
      expect(host.documents.all()).toEqual([opened.document]);
      expect(host.warned).toEqual([]);
      expect(removed).not.toContain(backupId);
      host.documents.dispose();
      host.end();
    });

    it('puts that document in conflict when the file changed since the backup\'s text was edited', async () => {
      const host = gatedHost();
      const document = host.documents.openAwaitingHost(host.away.key, 'out/elsewhere.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
      host.documents.restoreBuffer(document.id, 'unsaved', backupId, diskOf('an older version'));
      host.connect();
      const opened = await host.documents.openProjectFile(host.away.key, 'other/elsewhere.ts');
      if (!opened.ok) throw new Error('not opened');
      release();
      await waitFor(() => host.replaced.length === 1);
      expect(opened.document).toMatchObject({ text: 'unsaved', conflict: true, backupId });
      host.documents.dispose();
      host.end();
    });

    it('restores the backup of a file not yet on disk into the document another path opened for it', async () => {
      fs.rmSync(target);
      const host = gatedHost();
      const format = { encoding: 'utf8', bom: false, eol: '\n' } as const;
      const document = host.documents.openAwaitingHost(host.away.key, 'out/elsewhere.ts', format) as TextDocument;
      host.documents.restoreBuffer(document.id, 'unsaved', backupId);
      host.connect();
      const opened = await host.documents.openProjectFile(host.away.key, 'other/elsewhere.ts', { missing: format });
      if (!opened.ok) throw new Error('not opened');
      release();
      await waitFor(() => host.replaced.length === 1);
      expect(host.replaced).toEqual([{ from: document.id, to: opened.document.id }]);
      expect(opened.document).toMatchObject({ text: 'unsaved', backupId, location: { path: target, relativePath: 'other/elsewhere.ts' } });
      expect(host.documents.all()).toEqual([opened.document]);
      host.documents.dispose();
      host.end();
    });

    it('moves the backup to an untitled buffer while that document has unsaved changes of its own', async () => {
      const host = gatedHost();
      const document = host.documents.openAwaitingHost(host.away.key, 'out/elsewhere.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
      host.documents.restoreBuffer(document.id, 'unsaved', backupId);
      host.connect();
      const opened = await host.documents.openProjectFile(host.away.key, 'other/elsewhere.ts');
      if (!opened.ok || opened.document.kind !== 'text') throw new Error('not opened');
      host.documents.edit(opened.document.id, { version: opened.document.version, seq: 1, text: 'mine', overReload: false });
      release();
      await waitFor(() => host.replaced.length === 1);
      expect(host.documents.get(host.replaced[0]!.to)).toMatchObject({ untitled: true, text: 'unsaved', backupId });
      expect(opened.document.text).toBe('mine');
      expect(host.documents.get(document.id)).toBeUndefined();
      expect(host.warned).toEqual(['The unsaved changes to elsewhere.ts are in an untitled editor: It is already open with unsaved changes.']);
      host.documents.dispose();
      host.end();
    });
  });

  describe('a file a link carries out of its project, on a server that cannot follow it', () => {
    let old: boolean;
    // the remote client's answer for such a server: a confinement through that link is refused as 'oldDaemon'
    const oldServer = (workspace: ProjectWorkspace): ProjectWorkspace => {
      if (!old) return workspace;
      const strict = async (confining: Promise<Confined>): Promise<Confined> => {
        const confined = await confining;
        return confined.ok && confined.via ? { ok: false, reason: 'outside', refusal: 'oldDaemon' } : confined;
      };
      return {
        ...workspace,
        files: {
          ...workspace.files,
          confineExisting: (owner: Project, relativePath: string, rule: LinkRule) => strict(workspace.files.confineExisting(owner, relativePath, rule)),
          confineMissing: (owner: Project, relativePath: string, rule: LinkRule) => strict(workspace.files.confineMissing(owner, relativePath, rule)),
        },
      };
    };

    beforeEach(() => {
      old = true;
      fs.writeFileSync(path.join(outside, 'elsewhere.ts'), 'outside');
      fs.symlinkSync(outside, path.join(projectDir, 'out'), 'junction');
    });

    it('keeps an offline placeholder whose host connects with it, saying to update the server, and opens the file once a server that can connects', async () => {
      const host = offlineHost(oldServer);
      const placeholder = host.documents.openOffline({ projectKey: host.away.key, relativePath: 'out/elsewhere.ts' });
      const changed: string[] = [];
      host.documents.onDidChange((change) => {
        if (change.content) changed.push(change.documentId);
      });
      host.connect();
      await waitFor(() => changed.includes(placeholder.id));
      expect(host.documents.content(placeholder.id)).toEqual({ kind: 'offline', documentId: placeholder.id, hostId: 'loopback', hostName: 'prod-1', updateServer: true });
      expect(host.replaced).toEqual([]);
      old = false;
      host.documents.connectionsChanged();
      await waitFor(() => host.replaced.length === 1);
      const opened = host.documents.get(host.replaced[0]!.to);
      expect(opened?.kind === 'text' && opened.text).toBe('outside');
      expect(host.documents.get(placeholder.id)).toBeUndefined();
      host.documents.dispose();
      host.end();
    });

    it('names the host each time a placeholder comes to wait on a newer server: opened so, on connect, and on a reconnect', async () => {
      fs.writeFileSync(path.join(outside, 'other.ts'), 'other');
      const host = offlineHost(oldServer);
      const outdated: string[] = [];
      host.documents.onServerOutdated((authority) => outdated.push(authority));
      const placeholder = host.documents.openOffline({ projectKey: host.away.key, relativePath: 'out/elsewhere.ts' });
      expect(outdated).toEqual([]);
      host.connect();
      await waitFor(() => outdated.length === 1);
      expect(host.documents.content(placeholder.id)).toMatchObject({ updateServer: true });
      host.documents.openOffline({ projectKey: host.away.key, relativePath: 'out/other.ts' }, false, true);
      expect(outdated).toEqual(['loopback', 'loopback']);
      host.disconnect();
      host.connect();
      await waitFor(() => outdated.length === 4);
      expect(outdated).toEqual(['loopback', 'loopback', 'loopback', 'loopback']);
      host.documents.dispose();
      host.end();
    });

    it('shows the offline placeholder again once the host whose server could not follow the link goes away', async () => {
      const host = offlineHost(oldServer);
      const placeholder = host.documents.openOffline({ projectKey: host.away.key, relativePath: 'out/elsewhere.ts' });
      const changed: string[] = [];
      host.documents.onDidChange((change) => {
        if (change.content) changed.push(change.documentId);
      });
      host.connect();
      await waitFor(() => changed.includes(placeholder.id));
      changed.length = 0;
      host.disconnect();
      expect(changed).toEqual([placeholder.id]);
      expect(host.documents.content(placeholder.id)).toEqual({ kind: 'offline', documentId: placeholder.id, hostId: 'loopback', hostName: 'prod-1' });
      host.documents.dispose();
    });

    it('moves a backup awaiting its host to an untitled buffer whose warning says to update the server', async () => {
      const host = offlineHost(oldServer);
      const backupId = '2f8fad5b-d9cb-469f-a165-70867728950e';
      const document = host.documents.openAwaitingHost(host.away.key, 'out/elsewhere.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
      host.documents.restoreBuffer(document.id, 'unsaved', backupId);
      host.connect();
      await waitFor(() => host.replaced.length === 1);
      expect(host.documents.get(host.replaced[0]!.to)).toMatchObject({ untitled: true, text: 'unsaved', backupId });
      expect(host.warned).toEqual(['The unsaved changes to elsewhere.ts are in an untitled editor: Update the Damocles server on prod-1 to open links that lead outside the project.']);
      host.documents.dispose();
      host.end();
    });
  });

  it('moves a backup whose file on the host is not valid UTF-8 to an untitled buffer, as the restore path refuses it', async () => {
    const bytes = Buffer.from([0x61, 0xc3, 0x28, 0x0a]);
    write('src/latin.txt', bytes);
    const host = offlineHost();
    const backupId = '1f8fad5b-d9cb-469f-a165-70867728950e';
    const document = host.documents.openAwaitingHost(host.away.key, 'src/latin.txt', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
    host.documents.restoreBuffer(document.id, 'unsaved', backupId);
    host.connect();
    await waitFor(() => host.replaced.length === 1);
    const untitled = host.documents.get(host.replaced[0]!.to) as TextDocument;
    expect(untitled).toMatchObject({ untitled: true, text: 'unsaved', backupId });
    expect(removed).not.toContain(backupId);
    expect(host.documents.get(document.id)).toBeUndefined();
    expect(host.warned).toEqual(['The unsaved changes to latin.txt are in an untitled editor: The editor cannot change it as it is on disk now.']);
    expect(fs.readFileSync(path.join(projectDir, 'src', 'latin.txt'))).toEqual(bytes);
    host.documents.dispose();
    host.end();
  });

  it.each([
    ['binary', 'src/blob.bin', Buffer.from([0x61, 0x00, 0x62, 0x0a])],
    ['too large', 'src/big.txt', Buffer.alloc(EDITOR_HARD_MAX_DOCUMENT_BYTES + 1, 0x61)],
    ['an image, though its bytes are text', 'src/logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>\n')],
  ])('moves a backup whose file on the host is %s to an untitled buffer, as the restore path refuses it', async (_kind, relativePath, bytes) => {
    write(relativePath, bytes);
    const host = offlineHost();
    const backupId = '3f8fad5b-d9cb-469f-a165-70867728950e';
    const document = host.documents.openAwaitingHost(host.away.key, relativePath, { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
    host.documents.restoreBuffer(document.id, 'unsaved', backupId);
    host.connect();
    await waitFor(() => host.replaced.length === 1);
    const untitled = host.documents.get(host.replaced[0]!.to) as TextDocument;
    expect(untitled).toMatchObject({ untitled: true, text: 'unsaved', backupId });
    expect(host.documents.get(document.id)).toBeUndefined();
    expect(host.warned).toEqual([`The unsaved changes to ${path.posix.basename(relativePath)} are in an untitled editor: The editor cannot change it as it is on disk now.`]);
    expect(removed).not.toContain(backupId);
    host.documents.dispose();
    host.end();
  });

  it('keeps a backup awaiting while the connected host cannot resolve its file, says so once, and retries on a save', async () => {
    write('src/b.ts', 'saved');
    let resolvable = false;
    const host = offlineHost((workspace) => ({
      ...workspace,
      files: {
        ...workspace.files,
        confineExisting: async (owner: Project, relativePath: string, rule: LinkRule) => (resolvable ? workspace.files.confineExisting(owner, relativePath, rule) : { ok: false as const, reason: 'failed' as const }),
      },
    }));
    const document = host.documents.openAwaitingHost(host.away.key, 'src/b.ts', { encoding: 'utf8', bom: false, eol: '\n' }) as TextDocument;
    host.documents.restoreBuffer(document.id, 'unsaved', document.backupId);
    host.connect();
    await waitFor(() => host.warned.length === 1);
    expect(host.warned).toEqual(['b.ts could not be read on prod-1, so its unsaved changes stay in the editor. Saving it tries again.']);
    expect(document.awaitingHost).toBeDefined();
    host.documents.connectionsChanged();
    expect(await host.documents.save(document.id, document.version, 'unsaved')).toEqual({ ok: false, reason: 'failed', message: 'b.ts could not be read on prod-1, so it was not saved. Its changes stay in the editor.' });
    expect(host.warned).toHaveLength(1);
    expect(fs.readFileSync(path.join(projectDir, 'src', 'b.ts'), 'utf8')).toBe('saved');
    resolvable = true;
    expect(await host.documents.save(document.id, document.version, 'unsaved')).toEqual({ ok: true });
    expect(document.awaitingHost).toBeUndefined();
    expect(fs.readFileSync(path.join(projectDir, 'src', 'b.ts'), 'utf8')).toBe('unsaved');
    host.documents.dispose();
    host.end();
  });
});

describe('viewer documents', () => {
  const MIB = 1024 * 1024;

  async function bytesOf(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const parts: Uint8Array[] = [];
    for await (const chunk of chunks) parts.push(chunk);
    return Buffer.concat(parts);
  }

  const localFiles = (): Workspaces['local']['files'] => (service as unknown as { deps: { workspaces: Workspaces } }).deps.workspaces.local.files;

  // resolves with the next change of the document
  const nextChange = (documentId: string): Promise<void> => new Promise((resolve) => {
    const listening = service.onDidChange((change) => {
      if (change.documentId !== documentId) return;
      listening.dispose();
      resolve();
    });
  });

  async function openViewer(relativePath: string): Promise<ViewerDocument> {
    const result = await service.openProjectFile(project.key, relativePath);
    if (!result.ok || result.document.kind !== 'media') throw new Error(`not a media document: ${JSON.stringify(result)}`);
    return result.document;
  }

  // a time no file of the test was written at
  const LATER = new Date('2031-05-06T07:08:09Z');

  // every viewer probe of documents from now on; settled resolves once each probe so far has been handled
  const probes = (documents: DocumentService) => vi.spyOn(documents as unknown as { probe: (location: unknown) => Promise<unknown> }, 'probe');
  async function settled(probing: ReturnType<typeof probes>): Promise<void> {
    await Promise.allSettled(probing.mock.results.map((result) => result.value));
  }

  // chunks whose return reports itself
  function tracked(chunks: AsyncIterable<Uint8Array>, returned: () => void): AsyncIterable<Uint8Array> {
    return {
      [Symbol.asyncIterator]: () => {
        const iterator = chunks[Symbol.asyncIterator]();
        return {
          next: () => iterator.next(),
          return: async () => {
            returned();
            await iterator.return?.();
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  it('opens a PDF as a pdf viewer document by its name, with a zero-length probe and no whole-file read', async () => {
    const file = write('docs/Lease.PDF', '');
    fs.truncateSync(file, 70 * MIB);
    const read = vi.spyOn(localFiles(), 'read');
    const ranged = vi.spyOn(localFiles(), 'readFileRange');
    const result = await service.openProjectFile(project.key, 'docs/Lease.PDF');
    if (!result.ok) throw new Error('not opened');
    expect(result.document).toMatchObject({ kind: 'pdf', name: 'Lease.PDF', disk: 'current', pinned: { resolvedPath: 'docs/Lease.PDF', size: 70 * MIB } });
    expect(read).not.toHaveBeenCalled();
    expect(ranged.mock.calls).toEqual([[project, 'docs/Lease.PDF', 0, 0, { trusted: false }]]);
    expect(service.content(result.document.id)).toEqual({ kind: 'notDisplayed', documentId: result.document.id, reason: 'binary', bytes: 70 * MIB });
  });

  it('opens a 70 MiB video as media by its name, with a zero-length probe and no whole-file read, and offers no Open Anyway', async () => {
    const file = write('media/big.mp4', '');
    fs.truncateSync(file, 70 * MIB);
    const read = vi.spyOn(localFiles(), 'read');
    const ranged = vi.spyOn(localFiles(), 'readFileRange');
    const document = await openViewer('media/big.mp4');
    expect(document).toMatchObject({ kind: 'media', name: 'big.mp4', disk: 'current', pinned: { resolvedPath: 'media/big.mp4', size: 70 * MIB }, location: { path: file, projectKey: project.key, relativePath: 'media/big.mp4' } });
    expect(read).not.toHaveBeenCalled();
    expect(ranged.mock.calls).toEqual([[project, 'media/big.mp4', 0, 0, { trusted: false }]]);
    expect(service.content(document.id)).toEqual({ kind: 'notDisplayed', documentId: document.id, reason: 'binary', bytes: 70 * MIB });
    await service.openAnyway(document.id);
    expect(service.get(document.id)).toBe(document);
    expect(read).not.toHaveBeenCalled();
    expect((await service.openProjectFile(project.key, 'media/big.mp4'))).toEqual({ ok: true, document });
  });

  it('opens every media name as media whatever its bytes, and other names as before', async () => {
    write('a.WAV', 'not really audio');
    write('b.txt', 'text');
    expect((await openViewer('a.WAV')).kind).toBe('media');
    expect((await service.openProjectFile(project.key, 'b.txt'))).toMatchObject({ ok: true, document: { kind: 'text' } });
  });

  it('reads ranges only through readRange, each read confined again and checked against the pinned file', async () => {
    write('clip.webm', '0123456789');
    const document = await openViewer('clip.webm');
    const ranged = vi.spyOn(localFiles(), 'readFileRange');
    const read = await service.readRange(document.id, 3, 4);
    if (!read.ok) throw new Error(read.reason);
    expect({ size: read.size, offset: read.offset, length: read.length }).toEqual({ size: 10, offset: 3, length: 4 });
    expect((await bytesOf(read.chunks)).toString()).toBe('3456');
    const tail = await service.readRange(document.id, 8, 100);
    if (!tail.ok) throw new Error(tail.reason);
    expect((await bytesOf(tail.chunks)).toString()).toBe('89');
    expect(ranged.mock.calls).toEqual([[project, 'clip.webm', 3, 4, { trusted: false }], [project, 'clip.webm', 8, 100, { trusted: false }]]);
    expect(await service.readRange('no such document', 0, 1)).toEqual({ ok: false, reason: 'unknown' });
  });

  it('refuses a read once the file is not the one it pinned, marks it changed, and reads again only after a re-pin', async () => {
    const file = write('clip.mp4', '0123456789');
    const document = await openViewer('clip.mp4');
    fs.writeFileSync(file, '0123456789AB');
    const changed = nextChange(document.id);
    expect(await service.readRange(document.id, 0, 4)).toEqual({ ok: false, reason: 'changed' });
    await changed;
    expect(document.disk).toBe('changed');
    // a changed document refuses before any read, even once the bytes match again
    fs.writeFileSync(file, '0123456789');
    expect(await service.readRange(document.id, 0, 4)).toEqual({ ok: false, reason: 'changed' });
    fs.writeFileSync(file, 'abcdefghijkl');
    expect(await service.repin(document.id)).toBe(true);
    expect(document).toMatchObject({ disk: 'current', pinned: { size: 12 } });
    const read = await service.readRange(document.id, 0, 3);
    if (!read.ok) throw new Error(read.reason);
    expect((await bytesOf(read.chunks)).toString()).toBe('abc');
  });

  it('refuses a read of a file that is gone, and marks it deleted', async () => {
    const file = write('song.mp3', 'abc');
    const document = await openViewer('song.mp3');
    fs.rmSync(file);
    expect(await service.readRange(document.id, 0, 1)).toEqual({ ok: false, reason: 'deleted' });
    expect(document.disk).toBe('deleted');
    expect(await service.repin(document.id)).toBe(false);
    expect(document.disk).toBe('deleted');
  });

  it('marks the document changed on a watcher event only once the file is not its pinned one, and deleted once it is gone', async () => {
    const file = write('media/a.ogg', 'abc');
    const document = await openViewer('media/a.ogg');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    const probing = probes(service);
    // another file of the folder is no change of this one, nor is an event of the file that leaves it as pinned (an access or
    // attribute change)
    watcher.fireChange(path.join(path.dirname(file), 'b.ogg'));
    watcher.fireChange(file);
    await settled(probing);
    expect(probing).toHaveBeenCalledTimes(1);
    expect(document.disk).toBe('current');
    // a same-size rewrite moves the mtime
    let changed = nextChange(document.id);
    fs.writeFileSync(file, 'abd');
    fs.utimesSync(file, LATER, LATER);
    watcher.fireChange(file);
    await changed;
    expect(document.disk).toBe('changed');
    changed = nextChange(document.id);
    fs.rmSync(file);
    watcher.fireDelete(file);
    await changed;
    expect(document.disk).toBe('deleted');
    changed = nextChange(document.id);
    fs.writeFileSync(file, 'new');
    watcher.fireCreate(file);
    await changed;
    expect(document.disk).toBe('changed');
  });

  it('follows a Files rename, watching the new name', async () => {
    write('old.flac', 'abc');
    const document = await openViewer('old.flac');
    await service.rename(project.key, 'old.flac', async () => {
      fs.renameSync(path.join(projectDir, 'old.flac'), path.join(projectDir, 'new.flac'));
      return { ok: true, relativePath: 'new.flac' };
    });
    expect(document).toMatchObject({ name: 'new.flac', disk: 'current', location: { relativePath: 'new.flac' } });
    const read = await service.readRange(document.id, 0, 3);
    if (!read.ok) throw new Error(read.reason);
    expect((await bytesOf(read.chunks)).toString()).toBe('abc');
    const changed = nextChange(document.id);
    fs.writeFileSync(path.join(projectDir, 'new.flac'), 'xyz');
    platform.fileWatchers.watcher(projectDir, '*').fireChange(path.join(projectDir, 'new.flac'));
    await changed;
    expect(document.disk).toBe('changed');
  });

  it('releases its watcher with the document', async () => {
    const file = write('a.m4a', 'abc');
    const document = await openViewer('a.m4a');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    service.release(document.id, false);
    expect(service.get(document.id)).toBeUndefined();
    expect(watcher.disposed).toBe(true);
  });

  it('marks the document changed on any watcher event of its file while its reads carry no stamp', async () => {
    const file = write('clip.mp4', 'abc');
    const files = localFiles();
    const readFileRange = files.readFileRange.bind(files);
    vi.spyOn(files, 'readFileRange').mockImplementation(async (...args) => {
      const read = await readFileRange(...args);
      return read.ok ? { ok: true, size: read.size, offset: read.offset, length: read.length, resolvedPath: read.resolvedPath, chunks: read.chunks } : read;
    });
    const document = await openViewer('clip.mp4');
    expect(document.pinned).toEqual({ resolvedPath: 'clip.mp4', size: 3 });
    const changed = nextChange(document.id);
    platform.fileWatchers.watcher(projectDir, '*').fireChange(file);
    await changed;
    expect(document.disk).toBe('changed');
  });

  it('keeps watching a viewer document whose root key changed', async () => {
    const file = write('media/a.ogg', 'abc');
    const document = await openViewer('media/a.ogg');
    const fromKey = project.key;
    project = { ...project, key: `${fromKey}-moved` };
    service.relocateRoot(fromKey, project.key);
    expect(document.location.projectKey).toBe(project.key);
    const probing = probes(service);
    fs.writeFileSync(file, 'abcd');
    platform.fileWatchers.watcher(path.dirname(file), '*').fireChange(file);
    await settled(probing);
    expect(document.disk).toBe('changed');
  });

  it('releases the chunks of a read it refuses because the file is not the pinned one or was pinned again meanwhile', async () => {
    const file = write('clip.mp4', '0123456789');
    const document = await openViewer('clip.mp4');
    const files = localFiles();
    const readFileRange = files.readFileRange.bind(files);
    const released: number[] = [];
    let gate: Promise<void> | undefined;
    vi.spyOn(files, 'readFileRange').mockImplementation(async (...args) => {
      const read = await readFileRange(...args);
      if (args[2] === 5) await gate;
      return read.ok ? { ...read, chunks: tracked(read.chunks, () => released.push(args[2])) } : read;
    });
    let open = (): void => undefined;
    gate = new Promise((resolve) => {
      open = resolve;
    });
    const reading = service.readRange(document.id, 5, 2);
    expect(await service.repin(document.id)).toBe(true);
    open();
    expect(await reading).toEqual({ ok: false, reason: 'changed' });
    expect(document.disk).toBe('current');
    expect(released.filter((offset) => offset === 5)).toHaveLength(1);
    gate = undefined;
    fs.writeFileSync(file, '0123456789AB');
    expect(await service.readRange(document.id, 5, 2)).toEqual({ ok: false, reason: 'changed' });
    expect(document.disk).toBe('changed');
    expect(released.filter((offset) => offset === 5)).toHaveLength(2);
  });

  it('opens a file whose probe the workspace refuses as not displayed, without a whole-file read', async () => {
    write('real.mp4', 'abc');
    fs.mkdirSync(path.join(projectDir, 'clip.mp4'));
    const read = vi.spyOn(localFiles(), 'read');
    expect(await service.openProjectFile(project.key, 'clip.mp4')).toMatchObject({ ok: true, document: { kind: 'notDisplayed', reason: 'unreadable' } });
    expect(read).not.toHaveBeenCalled();
  });

  describe('outside every project', () => {
    function outsideFile(name: string, content: string | Buffer): string {
      const file = path.join(outside, name);
      fs.writeFileSync(file, content);
      return file;
    }

    async function openOutsideViewer(file: string, authority = 'local'): Promise<ViewerDocument> {
      const document = await service.openNamedPath(authority, file);
      if (document.kind !== 'media') throw new Error(`not a media document: ${document.kind}`);
      return document;
    }

    it('opens a 70 MiB video by its name before any read or size limit, probing with a zero-length outside range, and offers no Open Anyway', async () => {
      const file = outsideFile('big.mp4', '');
      fs.truncateSync(file, 70 * MIB);
      const whole = vi.spyOn(localFiles(), 'readOutside');
      const read = vi.spyOn(localFiles(), 'read');
      const ranged = vi.spyOn(localFiles(), 'readOutsideRange');
      const document = await openOutsideViewer(file);
      expect(document).toMatchObject({ kind: 'media', name: 'big.mp4', disk: 'current', pinned: { resolvedPath: file, size: 70 * MIB }, location: { path: file, outside: 'path' } });
      expect(ranged.mock.calls).toEqual([[file, 0, 0]]);
      expect(service.content(document.id)).toEqual({ kind: 'notDisplayed', documentId: document.id, reason: 'binary', bytes: 70 * MIB });
      await service.openAnyway(document.id);
      expect(service.get(document.id)).toBe(document);
      expect(await service.openNamedPath('local', file)).toBe(document);
      expect(await service.openResolvedPath('local', file)).toBe(document);
      expect(whole).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });

    it('opens a missing media file as not found, and the file itself once it exists', async () => {
      const file = path.join(outside, 'new.mp4');
      expect(await service.openNamedPath('local', file)).toMatchObject({ kind: 'notDisplayed', reason: 'notFound' });
      fs.writeFileSync(file, 'abc');
      expect(await service.openNamedPath('local', file)).toMatchObject({ kind: 'media', pinned: { resolvedPath: file, size: 3 } });
    });

    it('opens every other name as before, through readOutside', async () => {
      const notes = outsideFile('notes.txt', 'notes\n');
      const ranged = vi.spyOn(localFiles(), 'readOutsideRange');
      expect(await service.openNamedPath('local', notes)).toMatchObject({ kind: 'text', text: 'notes\n', location: { path: notes, outside: 'path' } });
      expect(ranged).not.toHaveBeenCalled();
    });

    it('reads ranges only through readOutsideRange, each read checked against the pinned file, and follows a change, a re-pin and a delete', async () => {
      const file = outsideFile('clip.webm', '0123456789');
      const document = await openOutsideViewer(file);
      const ranged = vi.spyOn(localFiles(), 'readOutsideRange');
      const read = await service.readRange(document.id, 3, 4);
      if (!read.ok) throw new Error(read.reason);
      expect({ size: read.size, offset: read.offset, length: read.length }).toEqual({ size: 10, offset: 3, length: 4 });
      expect((await bytesOf(read.chunks)).toString()).toBe('3456');
      expect(ranged.mock.calls).toEqual([[file, 3, 4]]);
      fs.writeFileSync(file, '0123456789AB');
      expect(await service.readRange(document.id, 0, 4)).toEqual({ ok: false, reason: 'changed' });
      expect(document.disk).toBe('changed');
      expect(await service.repin(document.id)).toBe(true);
      expect(document).toMatchObject({ disk: 'current', pinned: { resolvedPath: file, size: 12 } });
      const again = await service.readRange(document.id, 10, 5);
      if (!again.ok) throw new Error(again.reason);
      expect((await bytesOf(again.chunks)).toString()).toBe('AB');
      const changed = nextChange(document.id);
      fs.rmSync(file);
      platform.fileWatchers.watcher(outside, '*').fireDelete(file);
      await changed;
      expect(document.disk).toBe('deleted');
      expect(await service.readRange(document.id, 0, 1)).toEqual({ ok: false, reason: 'deleted' });
    });

    it('refuses a read once its path leads elsewhere, marking it changed', async () => {
      const file = outsideFile('song.mp3', 'abc');
      const document = await openOutsideViewer(file);
      const other = outsideFile('other.mp3', 'abc');
      fs.rmSync(file);
      fs.symlinkSync(other, file, 'file');
      expect(await service.readRange(document.id, 0, 3)).toEqual({ ok: false, reason: 'changed' });
      expect(document.disk).toBe('changed');
      expect(await service.repin(document.id)).toBe(false);
    });

    it('opens a host\'s session file named as media as not displayed, never opening it', async () => {
      const sessions = path.join(hostHome, 'pi', 'agent', 'sessions', '--work--');
      fs.mkdirSync(sessions, { recursive: true });
      const file = path.join(sessions, 'clip.mp4');
      fs.writeFileSync(file, 'chat\n');
      const open = vi.spyOn(fs.promises, 'open');
      expect(await service.openNamedPath('loopback', file)).toMatchObject({ kind: 'notDisplayed', reason: 'unreadable', location: { path: file, host: 'loopback', outside: 'path' } });
      expect(open.mock.calls.filter(([target]) => String(target) === file)).toEqual([]);
    });

    describe('on a host', () => {
      const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
      // ranges: the host's server lists files.readOutsideRange; the in-memory channel carries no stream, so its reads go
      // through this computer's files
      function host(ranges: boolean) {
        let connected: ReturnType<typeof testRemote> | undefined;
        const ranged: unknown[][] = [];
        const local = testWorkspaces({ watchers: platform.fileWatchers }).local.files;
        const state = { ranges };
        const documents = new DocumentService({
          spellings: unretainedSpellings(),
          sessionFiles: noSessionFiles,
          render: englishText,
          hostLabel: (authority) => ({ hostId: authority, name: 'prod-1' }), uploadsConflicted: () => undefined, warn: () => undefined, reopen: () => undefined,
          projects: () => [], authorityOs: () => process.platform, ask: async () => 0, t, log: (line) => logged.push(line), pickSavePath: async () => undefined,
          backups: { changed: () => undefined, writeNow: async () => true, remove: () => undefined },
          settings: { locate: () => undefined, save: async (): Promise<SettingsFileSaveOutcome> => { throw new Error('no settings file in this test'); } },
          workspaces: testWorkspaces({ watchers: platform.fileWatchers, remote: (authorityKey) => {
            if (!connected) throw new NotConnectedError(`${authorityKey} is not connected.`);
            const workspace = connected.workspace();
            return state.ranges ? { ...workspace, files: { ...workspace.files, readOutsideRange: (...args: Parameters<typeof local.readOutsideRange>) => {
              ranged.push(args);
              return local.readOutsideRange(...args);
            } } } : workspace;
          } }),
        });
        return {
          documents,
          ranged,
          state,
          connect: () => {
            connected = testRemote({ watchers: platform.fileWatchers });
            documents.connectionsChanged();
          },
          disconnect: () => {
            connected?.disconnect('the host went away');
            connected = undefined;
            documents.connectionsChanged();
          },
          end: () => {
            documents.dispose();
            connected?.disconnect('the test ended');
          },
        };
      }

      it('reads the host\'s ranges through its workspace, and answers offline while the host is away', async () => {
        const file = outsideFile('clip.mp4', '0123456789');
        const remote = host(true);
        remote.connect();
        const document = await remote.documents.openNamedPath('loopback', file);
        if (document.kind !== 'media') throw new Error('not media');
        expect(document).toMatchObject({ location: { path: file, host: 'loopback', outside: 'path' }, pinned: { resolvedPath: file, size: 10 } });
        const read = await remote.documents.readRange(document.id, 2, 3);
        if (!read.ok) throw new Error(read.reason);
        expect((await bytesOf(read.chunks)).toString()).toBe('234');
        expect(remote.ranged).toEqual([[file, 0, 0], [file, 2, 3]]);
        remote.disconnect();
        expect(await remote.documents.readRange(document.id, 2, 3)).toEqual({ ok: false, reason: 'offline' });
        expect(document.disk).toBe('current');
        remote.end();
      });

      it('opens as media waiting for a server update while the host reads no outside ranges, never reading the file whole, and pins once a server that does connects', async () => {
        const file = outsideFile('clip.mp4', '0123456789');
        const remote = host(false);
        remote.connect();
        const document = await remote.documents.openNamedPath('loopback', file);
        if (document.kind !== 'media') throw new Error(`not media: ${document.kind}`);
        expect(document).toMatchObject({ updateServer: true, pinned: undefined, location: { path: file, host: 'loopback', outside: 'path' } });
        expect(await remote.documents.readRange(document.id, 0, 1)).toEqual({ ok: false, reason: 'oldServer' });
        expect(remote.documents.content(document.id)).toMatchObject({ kind: 'notDisplayed', reason: 'binary' });
        const pinned = new Promise<void>((resolve) => {
          const listening = remote.documents.onDidChange((change) => {
            if (change.documentId !== document.id || document.updateServer) return;
            listening.dispose();
            resolve();
          });
        });
        remote.disconnect();
        remote.state.ranges = true;
        remote.connect();
        await pinned;
        expect(document).toMatchObject({ pinned: { resolvedPath: file, size: 10 }, disk: 'current' });
        expect(document.updateServer).toBeUndefined();
        remote.end();
      });

      async function openMedia(documents: DocumentService, file: string): Promise<ViewerDocument> {
        const document = await documents.openNamedPath('loopback', file);
        if (document.kind !== 'media') throw new Error(`not media: ${document.kind}`);
        return document;
      }

      it('marks a file gone by the time a server that reads ranges connects deleted, no longer waiting for a server update', async () => {
        const file = outsideFile('clip.mp4', '0123456789');
        const remote = host(false);
        remote.connect();
        const document = await openMedia(remote.documents, file);
        expect(document.updateServer).toBe(true);
        remote.disconnect();
        fs.rmSync(file);
        remote.state.ranges = true;
        const probing = probes(remote.documents);
        remote.connect();
        await settled(probing);
        expect(document).toMatchObject({ disk: 'deleted', pinned: undefined });
        expect(document.updateServer).toBeUndefined();
        remote.end();
      });

      it('fails the reads of a file a server that reads ranges refuses once it connects, no longer waiting for a server update, until a reload pins it', async () => {
        const file = outsideFile('clip.mp4', '0123456789');
        const remote = host(false);
        remote.connect();
        const document = await openMedia(remote.documents, file);
        remote.disconnect();
        fs.rmSync(file);
        fs.mkdirSync(file);
        remote.state.ranges = true;
        const probing = probes(remote.documents);
        const changed = new Promise<void>((resolve) => {
          const listening = remote.documents.onDidChange((change) => {
            if (change.documentId !== document.id) return;
            listening.dispose();
            resolve();
          });
        });
        remote.connect();
        await settled(probing);
        await changed;
        expect(document).toMatchObject({ disk: 'current', pinned: undefined });
        expect(document.updateServer).toBeUndefined();
        expect(await remote.documents.readRange(document.id, 0, 1)).toEqual({ ok: false, reason: 'unreadable' });
        fs.rmdirSync(file);
        fs.writeFileSync(file, '0123456789');
        expect(await remote.documents.repin(document.id)).toBe(true);
        const read = await remote.documents.readRange(document.id, 2, 3);
        if (!read.ok) throw new Error(read.reason);
        expect((await bytesOf(read.chunks)).toString()).toBe('234');
        remote.end();
      });

      it('shows a change made while the host was away once it reconnects, and offers a reload of a deleted file that came back', async () => {
        const file = outsideFile('clip.mp4', '0123456789');
        const away = path.join(outside, 'away.mp4');
        const remote = host(true);
        remote.connect();
        const document = await openMedia(remote.documents, file);
        fs.renameSync(file, away);
        expect(await remote.documents.readRange(document.id, 0, 1)).toEqual({ ok: false, reason: 'deleted' });
        remote.disconnect();
        // the same file, its path, size, mtime and inode as pinned
        fs.renameSync(away, file);
        let probing = probes(remote.documents);
        remote.connect();
        await settled(probing);
        expect(document.disk).toBe('changed');
        expect(await remote.documents.repin(document.id)).toBe(true);
        remote.disconnect();
        fs.writeFileSync(file, '0123456789AB');
        probing = probes(remote.documents);
        remote.connect();
        await settled(probing);
        expect(document.disk).toBe('changed');
        remote.end();
      });
    });
  });

  describe('of a remote project', () => {
    const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
    function remoteHost(rangedReads: boolean) {
      let connected: ReturnType<typeof testRemote> | undefined;
      const remoteProject: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
      const replaced: Array<{ from: string; to: string }> = [];
      const ranged: unknown[][] = [];
      const local = testWorkspaces({ watchers: platform.fileWatchers }).local.files;
      const documents = new DocumentService({
        spellings: unretainedSpellings(),
        sessionFiles: noSessionFiles,
        render: englishText,
        hostLabel: (authority) => ({ hostId: authority, name: 'prod-1' }), uploadsConflicted: () => undefined, warn: () => undefined, reopen: () => undefined,
        projects: () => [remoteProject], authorityOs: () => process.platform, ask: async () => 0, t, log: (line) => logged.push(line), pickSavePath: async () => undefined,
        backups: { changed: () => undefined, writeNow: async () => true, remove: () => undefined },
        settings: { locate: () => undefined, save: async (): Promise<SettingsFileSaveOutcome> => { throw new Error('no settings file in this test'); } },
        workspaces: testWorkspaces({ watchers: platform.fileWatchers, remote: (authorityKey) => {
          if (!connected) throw new NotConnectedError(`${authorityKey} is not connected.`);
          const workspace = connected.workspace();
          // the in-memory channel carries no transfer stream, so a host that reads ranges reads them through this computer's files
          return rangedReads ? { ...workspace, files: { ...workspace.files, readFileRange: (...args: Parameters<typeof local.readFileRange>) => {
            ranged.push(args);
            return local.readFileRange(...args);
          } } } : workspace;
        } }),
      });
      documents.onDidReplace((replacement) => replaced.push(replacement));
      return {
        project: remoteProject,
        documents,
        replaced,
        ranged,
        connect: () => {
          connected = testRemote({ watchers: platform.fileWatchers });
          documents.connectionsChanged();
        },
        disconnect: () => {
          connected?.disconnect('the host went away');
          connected = undefined;
          documents.connectionsChanged();
        },
        end: () => {
          documents.dispose();
          connected?.disconnect('the test ended');
        },
      };
    }

    it('reads the host\'s ranges through its workspace, and answers offline while the host is away', async () => {
      write('clip.mp4', '0123456789');
      const host = remoteHost(true);
      host.connect();
      const opened = await host.documents.openProjectFile(host.project.key, 'clip.mp4');
      if (!opened.ok || opened.document.kind !== 'media') throw new Error('not media');
      const document = opened.document;
      const read = await host.documents.readRange(document.id, 2, 3);
      if (!read.ok) throw new Error(read.reason);
      expect((await bytesOf(read.chunks)).toString()).toBe('234');
      expect(host.ranged.map((call) => call.slice(1))).toEqual([['clip.mp4', 0, 0, { trusted: false }], ['clip.mp4', 2, 3, { trusted: false }]]);
      host.disconnect();
      expect(await host.documents.readRange(document.id, 2, 3)).toEqual({ ok: false, reason: 'offline' });
      expect(document.disk).toBe('current');
      host.end();
    });

    it('opens as media waiting for a server update while the host reads no ranges, and pins once a server that does connects', async () => {
      write('clip.mp4', '0123456789');
      const host = remoteHost(false);
      host.connect();
      const opened = await host.documents.openProjectFile(host.project.key, 'clip.mp4');
      if (!opened.ok || opened.document.kind !== 'media') throw new Error('not media');
      expect(opened.document).toMatchObject({ updateServer: true, pinned: undefined });
      expect(await host.documents.readRange(opened.document.id, 0, 1)).toEqual({ ok: false, reason: 'oldServer' });
      host.end();
    });

    it('turns a restored tab\'s offline placeholder into the media document once the host connects', async () => {
      write('clip.mp4', '0123456789');
      const host = remoteHost(true);
      const placeholder = host.documents.openOffline({ projectKey: host.project.key, relativePath: 'clip.mp4' });
      const replacedNow = new Promise<void>((resolve) => host.documents.onDidReplace(() => resolve()));
      host.connect();
      await replacedNow;
      expect(host.replaced[0]!.from).toBe(placeholder.id);
      expect(host.documents.get(host.replaced[0]!.to)).toMatchObject({ kind: 'media', pinned: { size: 10 } });
      host.end();
    });
  });
});

describe('pinnedReadRefusal', () => {
  it('passes only the pinned resolved path and size', () => {
    expect(pinnedReadRefusal({ resolvedPath: 'a/b.mp4', size: 10 }, { resolvedPath: 'a/b.mp4', size: 10 })).toBeUndefined();
    expect(pinnedReadRefusal({ resolvedPath: 'a/b.mp4', size: 10 }, { resolvedPath: 'a/b.mp4', size: 11 })).toBe('changed');
    expect(pinnedReadRefusal({ resolvedPath: 'a/b.mp4', size: 10 }, { resolvedPath: 'a/c.mp4', size: 10 })).toBe('changed');
  });

  it('passes only the pinned mtime and inode once both carry them', () => {
    const pinned = { resolvedPath: 'a/b.mp4', size: 10, stamp: { mtimeMs: 1.5, ino: '7' } };
    expect(pinnedReadRefusal(pinned, { resolvedPath: 'a/b.mp4', size: 10, stamp: { mtimeMs: 1.5, ino: '7' } })).toBeUndefined();
    expect(pinnedReadRefusal(pinned, { resolvedPath: 'a/b.mp4', size: 10, stamp: { mtimeMs: 2, ino: '7' } })).toBe('changed');
    expect(pinnedReadRefusal(pinned, { resolvedPath: 'a/b.mp4', size: 10, stamp: { mtimeMs: 1.5, ino: '8' } })).toBe('changed');
    expect(pinnedReadRefusal(pinned, { resolvedPath: 'a/b.mp4', size: 10 })).toBeUndefined();
    expect(pinnedReadRefusal({ resolvedPath: 'a/b.mp4', size: 10 }, pinned)).toBeUndefined();
  });
});
