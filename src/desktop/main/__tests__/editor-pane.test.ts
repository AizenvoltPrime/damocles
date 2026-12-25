import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noSessionFiles, testWorkspaces, unretainedSpellings } from './test-workspaces';
import { NotConnectedError } from '../workspace/workspaces';
import { folderKey } from '../../../core/workspace-folders/folder-key';
import { createFakePlatform, type FakePlatform } from '../../../__mocks__/fake-platform';
import type { ActiveEditorContext } from '../../../platform/editor-service';
import type { FileRef, ShellEditorState, ShellEditorTab } from '../../preload/shell-channels';
import { rootKey } from '../../preload/folder-root';
import type { BackupRecord } from '../documents/backups';
import type { Confined, LinkRule, Project } from '../../local-services/confine';
import type { DiskState } from '../../workspace/search/types';
import { DocumentService, type TextDocument } from '../documents/document-service';
import { arrangedIds, EditorPane, MAX_TAB_ORDER_KEYS, movedOrder, revealPathOf, savedTabKey, selectionText, settingLine, withoutHosts, type BrowserTabSource, type EditorPaneDeps, type OwnedTab, type PersistedEditor, type TabOpen, type TerminalTabSource } from '../editor-pane';
import { OpenFocus } from '../open-focus';
import type { MessageQuestion } from '../message-dialog';
import type { QuitPdfRow } from '../../preload/overlay-channels';
import { projectKeyOf } from '../../../shared/project-location';
import { englishText, LocalizedError } from '../../../shared/localized-text';
import { l } from '../../../core/l10n';
import { visibleText } from '../../../shared/visible-text';
import { EDITOR_CONFIRM_DOCUMENT_BYTES } from '../../../shared/types/messages';
import { worktreeFolderFor } from '../../../core/worktrees/records';
import { localRecord, remoteChatRecord, WorktreeRecords } from '../worktrees/records';
import { WorktreeRoots } from '../worktrees/roots';

let root: string;
let projectDir: string;
let project: Project;
// every root the documents and the pane name files in
let roots: Project[];
// what the documents and the pane read as the roots: `roots`, or main's WorktreeRoots
let rootsOf: () => readonly Project[];
// whether a root key waits on a registry its core has not published yet
let awaitsRegistry: (key: string) => boolean;
let platform: FakePlatform;
let documents: DocumentService;
let pane: EditorPane;
// the deps beforeEach built the pane with, for a second pane over the same documents
let paneDeps: EditorPaneDeps;
let events: string[];
let asked: MessageQuestion[];
let answers: Array<number | undefined>;
let restoreLayout: boolean;
let flushAnswer: 'answer' | 'silent' | 'noPage';
let persisted: PersistedEditor | undefined;
let backupsRemoved: string[];
let states: ShellEditorState[];
// the documents each flush asked the shell to format, and what the shell does with them
let flushFormats: string[][];
let shellFormats: (documentIds: readonly string[]) => void;
let browser: BrowserTabSource | undefined;
let terminalTabs: TerminalTabSource | undefined;
let warnings: string[];
let errors: string[];
// what the next Reveal rejects with, as a Reveal check that could not run does
let revealError: Error | undefined;
// the OS of the loopback host's paths
let hostOs: NodeJS.Platform;
// the loopback host's connection; down, its workspace throws NotConnectedError as main's does
let loopbackUp: boolean;
// the loopback host's server cannot follow a link out of its projects, which the remote client answers as refusal 'oldDaemon'
let loopbackOld: boolean;
// each reconnect's offline saves that met a changed target
let uploadConflicts: TextDocument[][];
// runs while a question is up, before it is answered
let whileAsking: (() => Promise<void>) | undefined;
// the pane's log lines
let paneLog: string[];
// the paths main's designScreens answers as a design's screens
let designScreenPaths: string[];
// what the pane last told HtmlPreviews: its preview tabs and its active tab
let previewSync: { readonly tabs: ReadonlyArray<{ readonly tabId: string; readonly file: FileRef }>; readonly active: string | null } | undefined;
// what the pane last told FileViewers: its viewer tabs and its active tab
let viewerSync: { readonly tabs: ReadonlyArray<{ readonly tabId: string; readonly documentId: string; readonly format: 'media' | 'pdf' }>; readonly active: string | null } | undefined;
// the owners of saved diffs, changes, timelines, merges, job logs and reviews, as main's reopen dispatches to them
let reopenOwned: EditorPaneDeps['reopen'];
// why Add to Chat is off for a repository's CI, by repository id
let chatRefusals: Map<string, string>;
// job log tabs that hold a log
let heldLogs: Set<string>;
// PDF tabs whose view holds filled fields no copy saved, as FileViewers reports them
let filledTabs: Set<string>;
// each Save a copy the pane ran, and how the next ones end ('saved' when none is left)
let copiesRun: string[];
let copyOutcomes: Array<'saved' | 'cancelled' | 'failed'>;
// how many of the next saved copies hold none of the fields, which stay filled
let copiesMissingFields: number;
// the filled PDFs' close and quit question, as asked, and its answers ('cancel' when none is left)
let pdfQuestions: QuitPdfRow[][];
let pdfAnswers: Array<'cancel' | 'discard' | 'save'>;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-pane-')));
  projectDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  project = { key: folderKey(projectDir), fsPath: projectDir, name: 'proj' };
  roots = [project];
  rootsOf = () => roots;
  awaitsRegistry = () => false;
  platform = createFakePlatform();
  events = [];
  asked = [];
  answers = [];
  restoreLayout = true;
  flushAnswer = 'answer';
  persisted = undefined;
  backupsRemoved = [];
  states = [];
  flushFormats = [];
  shellFormats = () => undefined;
  browser = undefined;
  terminalTabs = undefined;
  warnings = [];
  errors = [];
  revealError = undefined;
  whileAsking = undefined;
  paneLog = [];
  designScreenPaths = [];
  previewSync = undefined;
  viewerSync = undefined;
  reopenOwned = () => 'wait';
  chatRefusals = new Map();
  heldLogs = new Set();
  filledTabs = new Set();
  copiesRun = [];
  copyOutcomes = [];
  copiesMissingFields = 0;
  pdfQuestions = [];
  pdfAnswers = [];
  const ask = async (question: MessageQuestion): Promise<number | undefined> => {
    asked.push(question);
    await whileAsking?.();
    return answers.shift();
  };
  const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
  hostOs = process.platform;
  loopbackUp = true;
  loopbackOld = false;
  uploadConflicts = [];
  documents = new DocumentService({
    spellings: unretainedSpellings(),
    sessionFiles: noSessionFiles,
    render: englishText,
    hostLabel: (authority) => ({ hostId: authority, name: authority }),
    uploadsConflicted: (_authority, conflicted) => void uploadConflicts.push([...conflicted]),
    warn: (message) => warnings.push(message),
    reopen: (document) => pane.showHeld(document),
    authorityOs: (authority) => (authority === 'loopback' ? hostOs : process.platform),
    projects: () => rootsOf(),
    workspaces: testWorkspaces({
      watchers: platform.fileWatchers,
      remote: (authorityKey) => {
        if (authorityKey !== 'loopback') throw new Error(`${authorityKey} is not connected`);
        if (!loopbackUp) throw new NotConnectedError(`${authorityKey} is not connected.`);
        const workspace = testWorkspaces({ watchers: platform.fileWatchers, damoclesHome: path.join(root, 'host', '.damocles') }).local;
        if (!loopbackOld) return workspace;
        const strict = async (confining: Promise<Confined>): Promise<Confined> => {
          const confined = await confining;
          return confined.ok && confined.via ? { ok: false, reason: 'outside', refusal: 'oldDaemon' } : confined;
        };
        const files = {
          ...workspace.files,
          confineExisting: (owner: Project, relativePath: string, rule: LinkRule) => strict(workspace.files.confineExisting(owner, relativePath, rule)),
          confineMissing: (owner: Project, relativePath: string, rule: LinkRule) => strict(workspace.files.confineMissing(owner, relativePath, rule)),
        };
        return { ...workspace, files };
      },
    }),
    ask,
    t,
    log: () => undefined,
    pickSavePath: async () => undefined,
    backups: { changed: () => undefined, writeNow: async () => true, remove: (id) => backupsRemoved.push(id) },
    settings: { locate: (scope) => (scope === 'user' ? path.join(root, 'settings.json') : undefined), save: async () => ({ ok: false, error: { message: 'unused' }, conflict: false }) },
  });
  paneDeps = {
    authorityOs: (authority) => (authority === 'loopback' ? hostOs : process.platform),
    wslDistro: () => undefined,
    documents,
    settings: platform.settings,
    ask,
    askFilledPdfs: async (pdfs) => {
      pdfQuestions.push([...pdfs]);
      return pdfAnswers.shift() ?? 'cancel';
    },
    t,
    render: englishText,
    log: (line) => paneLog.push(line),
    restoreLayout: () => restoreLayout,
    persist: (editor) => { persisted = editor; },
    flushBackups: async () => { events.push('flushBackups'); },
    logsDir: path.join(root, 'logs'),
    sendState: (state) => states.push(state),
    sendDocument: (documentId) => events.push(`document:${documentId}`),
    sendCommand: (command) => events.push(`command:${command}`),
    sendFlush: (requestId, format) => {
      if (flushAnswer === 'noPage') return false;
      events.push('flush');
      flushFormats.push([...format]);
      shellFormats(format);
      if (flushAnswer === 'answer') setImmediate(() => pane.flushed(requestId));
      return true;
    },
    openFocus: new OpenFocus(() => undefined),
    focusTab: (tabId) => events.push(`focus:${tabId}`),
    revealLine: (tabId, line, range) => events.push(`reveal:${tabId}:${line}${range ? `:${range.startColumn}` : ''}`),
    showPane: () => events.push('showPane'),
    hidePane: () => events.push('hidePane'),
    showPaneBeside: () => events.push('showPaneBeside'),
    projects: () => rootsOf(),
    awaitsRegistry: (key) => awaitsRegistry(key),
    copy: async (text) => { events.push(`copy:${text}`); },
    reveal: async (target) => {
      if (revealError) throw revealError;
      events.push(`reveal:${target}`);
    },
    mention: async (target) => { events.push(`mention:${JSON.stringify(target)}`); },
    browser: () => browser,
    terminals: () => terminalTabs,
    // as HtmlPreviews, which knows only the tabs the pane's last publish named
    htmlPreviews: {
      state: (tabId) => {
        if (!previewSync?.tabs.some((tab) => tab.tabId === tabId)) throw new Error('Unknown HTML preview tab');
        return { status: tabId === previewSync.active ? 'ready' : 'loading', trusted: false };
      },
      tabsChanged: (tabs, active) => {
        previewSync = { tabs: [...tabs], active };
      },
      focusPage: (tabId) => {
        if (tabId !== previewSync?.active) return false;
        events.push(`focusPage:${tabId}`);
        return true;
      },
    },
    // as FileViewers, which knows only the tabs the pane's last publish named
    fileViewers: {
      state: (tabId) => {
        const tab = viewerSync?.tabs.find((candidate) => candidate.tabId === tabId);
        if (!tab) throw new Error('Unknown viewer tab');
        const status = documents.get(tab.documentId)?.kind === 'offline' ? 'offline' : 'loading';
        return tab.format === 'pdf' ? { kind: 'pdf', status, disk: 'current', page: 0, pages: 0, zoom: 'fit-width', percent: 0, rotation: 0, loadedPercent: 0, find: null, filled: filledTabs.has(tabId) } : { kind: 'media', status, disk: 'current' };
      },
      viewerTabsChanged: (tabs, active) => {
        viewerSync = { tabs: [...tabs], active };
        for (const tabId of filledTabs) if (!tabs.some((tab) => tab.tabId === tabId)) filledTabs.delete(tabId);
      },
      filled: (tabId) => filledTabs.has(tabId),
      saveCopy: async (tabId) => {
        copiesRun.push(tabId);
        const outcome = copyOutcomes.shift() ?? 'saved';
        if (outcome === 'saved' && copiesMissingFields > 0) copiesMissingFields--;
        else if (outcome === 'saved') filledTabs.delete(tabId);
        return outcome;
      },
      focusPage: (tabId) => {
        if (tabId !== viewerSync?.active) return false;
        events.push(`focusViewer:${tabId}`);
        return true;
      },
    },
    warn: (message) => warnings.push(message),
    error: (message) => errors.push(message),
    hostName: (authority) => authority,
    searchEditorClosed: (documentId) => events.push(`searchEditorClosed:${documentId}`),
    reviewClosed: (reviewId) => events.push(`reviewClosed:${reviewId}`),
    openChanges: async (location) => { events.push(`openChanges:${JSON.stringify(location)}`); },
    gitOf: () => undefined,
    designScreens: {
      is: (location) => designScreenPaths.includes(location.path),
      preview: async (location) => { events.push(`designPreview:${location.path}`); },
    },
    worktreeBranch: () => undefined,
    reopen: (saved, restore) => reopenOwned(saved, restore),
    addToChatRefusal: (repoId) => chatRefusals.get(repoId),
    noJobLog: (tabId) => (heldLogs.has(tabId) ? undefined : 'Damocles has not read this job\'s log yet.'),
  };
  pane = new EditorPane(paneDeps);
});

afterEach(() => {
  vi.restoreAllMocks();
  pane.dispose();
  documents.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relativePath: string, content: string): string {
  const file = path.join(projectDir, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

// A Files rename of `from` to `to` on disk, as the file tree makes it.
function renamed(from: string, to: string) {
  return pane.fileRenamed(project.key, from, async () => {
    fs.renameSync(path.join(projectDir, ...from.split('/')), path.join(projectDir, ...to.split('/')));
    return { ok: true, relativePath: to };
  });
}

function textOf(tabId: string): TextDocument {
  const tab = pane.state().tabs.find((candidate) => candidate.id === tabId)!;
  return documents.get(tab.documentId!) as TextDocument;
}

describe('opens and focus', () => {
  it('focuses a user\'s open and never an agent\'s, and shows the pane for both', async () => {
    write('src/a.ts', 'a');
    const file = write('src/b.ts', 'b');
    const opened = await pane.openFromUser(project.key, 'src/a.ts', { line: 3 });
    if (!opened.ok) throw new Error('not opened');
    await pane.openNamedPath('local', file, { focus: false });
    const agentTab = pane.state().activeTabId!;
    expect(events).toEqual(['showPane', `focus:${opened.tabId}`, `reveal:${opened.tabId}:3`, 'showPane']);
    expect(agentTab).not.toBe(opened.tabId);
  });

  it('puts a read-only text\'s caret on the line it names, such as Show log\'s setup heading', () => {
    pane.openReadOnly('box: ssh output', 'a\n\n── b ──\n', 'ssh-output.log', false, 3);
    const tabId = pane.state().activeTabId!;
    expect(events).toEqual(['showPane', `reveal:${tabId}:3`]);
    events.length = 0;
    pane.openReadOnly('a.ts (HEAD)', 'old', 'a.ts', false);
    expect(events).toEqual(['showPane']);
  });

  it('names every tab with control and bidi characters escaped and a plain name as it is, keeping its path raw for the shell to split', async () => {
    write('src/a\u202Eb.ts', 'a');
    write('src/plain.ts', 'p');
    const shown = await pane.openFromUser(project.key, 'src/a\u202Eb.ts', {});
    const plain = await pane.openFromUser(project.key, 'src/plain.ts', {});
    if (!shown.ok || !plain.ok) throw new Error('not opened');
    pane.showTimeline({ repoId: 'repo', path: 'src/x\u2066y.ts' }, 'x\u2066y.ts (Timeline)', { focus: false });
    pane.showReview({ reviewId: 'r1', title: 'Changes: fix\u0007', scope: 'chat', entries: [], shellChangesNotListed: true, draftsKey: 's', comments: [], staleComments: [] }, { focus: false });
    const tabs = pane.state().tabs;
    const byId = (tabId: string) => tabs.find((tab) => tab.id === tabId)!;
    expect(byId(shown.tabId).title).toBe('a\\u{202E}b.ts');
    expect(byId(shown.tabId).displayPath).toBe(path.join(projectDir, 'src', 'a\u202Eb.ts'));
    expect(byId(plain.tabId)).toMatchObject({ title: 'plain.ts', displayPath: path.join(projectDir, 'src', 'plain.ts') });
    expect(tabs.find((tab) => tab.kind === 'timeline')).toMatchObject({ title: 'x\\u{2066}y.ts (Timeline)', displayPath: 'src/x\u2066y.ts' });
    expect(tabs.find((tab) => tab.kind === 'review')).toMatchObject({ title: 'Changes: fix\\u{7}' });
  });

  it('reports a review tab the user closed, and one its owner closed, to the review\'s owner', async () => {
    const review = { reviewId: 'r1', title: 'Changes: x', scope: 'chat' as const, entries: [], shellChangesNotListed: true, draftsKey: 's', comments: [], staleComments: [] };
    const tabId = pane.showReview(review, { focus: false })!;
    await pane.tabAction('close', tabId);
    pane.showReview({ ...review, reviewId: 'r2' }, { focus: false });
    await pane.closeReview('r2');
    expect(events.filter((event) => event.startsWith('reviewClosed:'))).toEqual(['reviewClosed:r1', 'reviewClosed:r2']);
  });

  it('shows two files\' patch as a read-only changes tab titled with both names, and releases the patch with the tab', async () => {
    const patch = '===================================================================\n--- /srv/a.txt\n+++ /srv/b.txt\n@@ -1 +1 @@\n-one\n+two\n';
    const tabId = pane.showPatch({ left: { name: 'a.txt', folder: '/srv', path: '/srv/a.txt' }, right: { name: 'b.txt', folder: '/srv', path: '/srv/b.txt' }, content: { kind: 'patch', patch } }, { focus: true });
    const tab = pane.state().tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab).toMatchObject({ kind: 'changes', title: 'a.txt ↔ b.txt', displayPath: '/srv/a.txt ↔ /srv/b.txt', readOnly: true, dirty: false });
    expect(tab.documentId).toBeUndefined();
    const content = tab.patch?.content;
    if (content?.kind !== 'patch') throw new Error('no patch document');
    // the shell reads it through the pane, which serves only documents its tabs show
    expect(pane.content(content.documentId)).toMatchObject({ kind: 'text', text: patch });
    expect(pane.activeTabId()).toBe(tabId);
    const closed = pane.whenClosed(tabId);
    await pane.tabAction('close', tabId);
    await closed;
    expect(documents.get(content.documentId)).toBeUndefined();
    expect(() => pane.content(content.documentId)).toThrow('Unknown document');
    expect(asked).toEqual([]);

    const binary = pane.showPatch({ left: { name: 'a.png', folder: 'C:\\x', path: 'C:\\x\\a.png' }, right: { name: 'b.png', folder: 'C:\\x', path: 'C:\\x\\b.png' }, content: { kind: 'binary' } }, { focus: false });
    expect(pane.state().tabs.find((candidate) => candidate.id === binary)?.patch?.content).toEqual({ kind: 'binary' });
  });

  it('reuses the tab already showing a document, and opens markdown as a preview or its source on request', async () => {
    write('README.md', '# hi');
    const first = await pane.openFromUser(project.key, 'README.md');
    const again = await pane.openFromUser(project.key, 'README.md');
    const preview = await pane.openFromUser(project.key, 'README.md', { as: 'preview' });
    expect(first).toEqual(again);
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['code', 'markdownPreview']);
    expect(preview).toMatchObject({ ok: true });
  });

  it('refuses an open outside the project and keeps recent files most recent first', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    expect(await pane.openFromUser(project.key, '../x')).toEqual({ ok: false, reason: 'outside' });
    await pane.openFromUser(project.key, 'a.ts');
    await pane.openFromUser(project.key, 'b.ts');
    await pane.openFromUser(project.key, 'a.ts');
    expect(pane.recentFiles()).toEqual([{ projectKey: project.key, relativePath: 'a.ts' }, { projectKey: project.key, relativePath: 'b.ts' }]);
  });

  it('tells the user why a user\'s open was refused or failed, naming the file', async () => {
    expect(await pane.openFromUser(project.key, 'gone.ts')).toEqual({ ok: false, reason: 'missing' });
    vi.spyOn(documents, 'openProjectFile').mockResolvedValueOnce({ ok: false, reason: 'outside', refusal: 'share' }).mockRejectedValueOnce(new Error('EBUSY: resource busy'));
    expect(await pane.openFromUser(project.key, 'linked/a.ts')).toEqual({ ok: false, reason: 'outside', refusal: 'share' });
    expect(await pane.openFromUser(project.key, 'locked.ts')).toEqual({ ok: false, reason: 'failed', message: 'EBUSY: resource busy' });
    expect(errors).toEqual([
      'Damocles could not open gone.ts: It is no longer there.',
      'Damocles could not open a.ts: A link on its path leads to a network share or WSL path.',
      'Damocles could not open locked.ts: EBUSY: resource busy',
    ]);
  });
});

describe('closing dirty tabs and quitting', () => {
  it('asks Save or Don\'t Save before closing a dirty tab, keeps it when dismissed, saves on Save and discards on Don\'t Save', async () => {
    const file = write('a.ts', 'disk');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });

    answers = [undefined];
    await pane.tabAction('close', opened.tabId);
    expect(pane.state().tabs).toHaveLength(1);

    answers = [0];
    await pane.tabAction('close', opened.tabId);
    expect(pane.state().tabs).toHaveLength(0);
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');

    const reopened = await pane.openFromUser(project.key, 'a.ts');
    if (!reopened.ok) throw new Error('not opened');
    const again = textOf(reopened.tabId);
    pane.edit(again.id, { version: again.version, seq: 1, text: 'dropped', overReload: false });
    answers = [1];
    await pane.tabAction('close', reopened.tabId);
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    expect(asked).toHaveLength(3);
    expect(asked.map((question) => [question.actions, question.cancelLabel])).toEqual(Array(3).fill([['Save', "Don't Save"], undefined]));
  });

  it('closes a deleted worktree\'s tabs, asking Save, Don\'t Save or Cancel for a dirty one, and Cancel keeps them (D33)', async () => {
    write('a.ts', 'project copy');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    expect(opened.ok).toBe(true);
    // the worktree root is a second root over the same files, keyed by its root key
    const worktreeKey = rootKey({ projectKey: project.key, worktreeId: 'abcd1234' });
    roots = [project, { key: worktreeKey, fsPath: projectDir, name: 'proj' }];
    write('b.ts', 'worktree copy');
    const inWorktree = await pane.openFromUser(worktreeKey, 'b.ts');
    if (!inWorktree.ok) throw new Error('not opened');
    const document = textOf(inWorktree.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'unsaved', overReload: false });

    answers = [undefined];
    expect(await pane.confirmCloseRoot(worktreeKey)).toBeUndefined();
    expect(asked.at(-1)).toMatchObject({ actions: ['Save', "Don't Save"], cancelLabel: 'Cancel' });
    expect(pane.state().tabs).toHaveLength(2);

    answers = [1];
    const answered = await pane.confirmCloseRoot(worktreeKey);
    expect(answered).toBeDefined();
    // Don't Save drops nothing until the delete closes the root
    expect(pane.state().tabs).toHaveLength(2);
    expect(textOf(inWorktree.tabId).text).toBe('unsaved');
    // asked again only for a buffer edited after its answer
    expect(await pane.confirmCloseRoot(worktreeKey, answered)).toBe(answered);
    expect(asked).toHaveLength(2);
    const edited = textOf(inWorktree.tabId);
    pane.edit(edited.id, { version: edited.version, seq: 2, text: 'edited again', overReload: false });
    expect(pane.closeRoot(worktreeKey, answered!)).toBe(false);
    answers = [1];
    const again = await pane.confirmCloseRoot(worktreeKey, answered);
    expect(asked).toHaveLength(3);
    expect(pane.closeRoot(worktreeKey, again!)).toBe(true);
    expect(pane.state().tabs.map((tab) => tab.relativePath)).toEqual(['a.ts']);
    expect(fs.readFileSync(path.join(projectDir, 'b.ts'), 'utf8')).toBe('worktree copy');
  });

  it('saves a deleted worktree\'s dirty tab when the user answers Save, before anything closes', async () => {
    const worktreeKey = rootKey({ projectKey: project.key, worktreeId: 'abcd1234' });
    roots = [project, { key: worktreeKey, fsPath: projectDir, name: 'proj' }];
    write('b.ts', 'worktree copy');
    const opened = await pane.openFromUser(worktreeKey, 'b.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'saved', overReload: false });
    answers = [0];
    const answered = await pane.confirmCloseRoot(worktreeKey);
    expect(fs.readFileSync(path.join(projectDir, 'b.ts'), 'utf8')).toBe('saved');
    expect(pane.state().tabs).toHaveLength(1);
    expect(pane.closeRoot(worktreeKey, answered!)).toBe(true);
    expect(asked).toHaveLength(1);
    expect(pane.state().tabs).toEqual([]);
  });

  it('keeps a document another tab opened while the close asked about it, so that tab still shows it', async () => {
    write('README.md', '# hi');
    const opened = await pane.openFromUser(project.key, 'README.md', { as: 'source' });
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: '# mine', overReload: false });
    whileAsking = async () => {
      await pane.openNamedPath('local', path.join(projectDir, 'README.md'), { focus: false, preview: true });
    };
    answers = [1];
    await pane.tabAction('close', opened.tabId);
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['markdownPreview']);
    expect(documents.get(document.id)).toBe(document);
    expect(backupsRemoved).not.toContain(document.backupId);
  });

  it('asks before an agent\'s close of a diff tab drops unsaved edits of the file only that tab shows', async () => {
    const file = write('src/app.ts', 'disk');
    const view = await pane.showDiff((name) => `${name} (At checkpoint ↔ Current)`, file, { name: 'x-app.ts', content: 'before' }, { path: file }, { focus: false });
    const diff = pane.state().tabs.find((tab) => tab.kind === 'diff')!;
    const modified = documents.get(diff.diff!.modifiedId) as TextDocument;
    pane.edit(modified.id, { version: modified.version, seq: 1, text: 'mine', overReload: false });

    answers = [undefined];
    await view.close();
    expect(asked).toHaveLength(1);
    expect(pane.state().tabs).toHaveLength(1);

    answers = [1];
    await view.close();
    expect(pane.state().tabs).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('disk');
  });

  it('settles a diff\'s closed once its tab is gone, closed by the user or with its root', async () => {
    const file = write('src/app.ts', 'disk');
    const settled = (view: { readonly closed: Promise<void> }): Promise<boolean> => Promise.race([view.closed.then(() => true), new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))]);
    const byUser = await pane.showDiff((name) => `${name} (At checkpoint ↔ Current)`, file, { name: 'x-app.ts', content: 'before' }, { path: file }, { focus: false });
    const byRoot = await pane.showDiff((name) => `${name} (Working Tree)`, file, { name: 'y-app.ts', content: 'older' }, { path: file }, { focus: false });
    expect(await settled(byUser)).toBe(false);
    const [first] = pane.state().tabs.filter((tab) => tab.kind === 'diff');
    await pane.tabAction('close', first!.id);
    expect(await settled(byUser)).toBe(true);
    expect(await settled(byRoot)).toBe(false);
    expect(pane.closeRoot(project.key, new Map())).toBe(true);
    expect(await settled(byRoot)).toBe(true);
  });

  it('settles whenClosed for each waiter once its tab is gone, and at once for a tab that is not open', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    const a = await pane.openFromUser(project.key, 'a.ts');
    const b = await pane.openFromUser(project.key, 'b.ts');
    if (!a.ok || !b.ok) throw new Error('not opened');
    const settled = (closed: Promise<void>): Promise<boolean> => Promise.race([closed.then(() => true), new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))]);
    const first = pane.whenClosed(a.tabId);
    const second = pane.whenClosed(a.tabId);
    const other = pane.whenClosed(b.tabId);
    expect(await settled(first)).toBe(false);
    await pane.tabAction('close', a.tabId);
    expect([await settled(first), await settled(second), await settled(other)]).toEqual([true, true, false]);
    expect(await settled(pane.whenClosed(a.tabId))).toBe(true);
  });

  it('with Reopen where I left off, takes the shell\'s last edits, keeps the backups and asks nothing', async () => {
    write('a.ts', 'disk');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    expect(await pane.release()).toBe(true);
    expect(events.slice(-2)).toEqual(['flush', 'flushBackups']);
    expect(asked).toEqual([]);
    expect(persisted?.tabs).toEqual([{ kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' }, backupId: document.backupId }]);
    expect(await pane.release()).toBe(true);
  });

  it('without it, asks Save or Don\'t Save, and dismissing the question keeps the app open', async () => {
    restoreLayout = false;
    const file = write('a.ts', 'disk');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });

    answers = [undefined];
    expect(await pane.release()).toBe(false);
    expect(pane.isReleased).toBe(false);
    expect(asked[0]).toMatchObject({ actions: ['Save', "Don't Save"], defaultAction: 0 });
    expect(asked[0]).not.toHaveProperty('cancelLabel');
    answers = [0];
    expect(await pane.release()).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
  });

  it('names documents with control and bidi characters by their escapes in the close and quit questions', async () => {
    restoreLayout = false;
    write('a\u202Eb.ts', 'disk');
    write('c\u2066.ts', 'disk');
    const first = await pane.openFromUser(project.key, 'a\u202Eb.ts');
    if (!first.ok) throw new Error('not opened');
    const one = textOf(first.tabId);
    pane.edit(one.id, { version: one.version, seq: 1, text: 'mine', overReload: false });
    answers = [undefined];
    await pane.tabAction('close', first.tabId);
    expect(asked.at(-1)?.message).toBe('Do you want to save the changes you made to a\\u{202E}b.ts?');
    const second = await pane.openFromUser(project.key, 'c\u2066.ts');
    if (!second.ok) throw new Error('not opened');
    const two = textOf(second.tabId);
    pane.edit(two.id, { version: two.version, seq: 1, text: 'mine', overReload: false });
    answers = [undefined];
    expect(await pane.release()).toBe(false);
    expect(asked.at(-1)?.detail).toContain('a\\u{202E}b.ts\nc\\u{2066}.ts');
  });

  it('without it, Don\'t Save drops the buffers and their backups', async () => {
    restoreLayout = false;
    write('a.ts', 'disk');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    answers = [1];
    expect(await pane.release()).toBe(true);
    expect(backupsRemoved).toContain(document.backupId);
    expect(pane.state().tabs).toEqual([]);
  });

  it('without it, Don\'t Save hands the active tab\'s place to a tab that stays when the active one goes with its buffer', async () => {
    restoreLayout = false;
    write('a.ts', 'disk');
    write('b.ts', 'disk');
    const clean = await pane.openFromUser(project.key, 'a.ts');
    const edited = await pane.openFromUser(project.key, 'b.ts');
    if (!clean.ok || !edited.ok) throw new Error('not opened');
    const document = textOf(edited.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    answers = [1];
    expect(await pane.release()).toBe(true);
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual([clean.tabId]);
    expect(pane.activeTabId()).toBe(clean.tabId);
    expect(persisted?.active).toBe(0);
  });

  it('formats before the Save of the close and quit prompts while format on save is on, and saves what the shell formatted', async () => {
    restoreLayout = false;
    const file = write('a.ts', 'disk');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    // The shell formats its buffer and reports the result as an edit before it answers the flush.
    shellFormats = (documentIds) => {
      for (const id of documentIds) pane.edit(id, { version: document.version, seq: 9, text: 'formatted', overReload: false });
    };
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    answers = [0];
    await pane.tabAction('close', opened.tabId);
    expect(flushFormats).toEqual([[]]);
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');

    await platform.settings.update('damocles.desktop.editor.formatOnSave', true, 'user');
    const again = await pane.openFromUser(project.key, 'a.ts');
    if (!again.ok) throw new Error('not opened');
    const reopened = textOf(again.tabId);
    shellFormats = (documentIds) => {
      for (const id of documentIds) pane.edit(id, { version: reopened.version, seq: 9, text: 'formatted', overReload: false });
    };
    pane.edit(reopened.id, { version: reopened.version, seq: 1, text: 'mine again', overReload: false });
    answers = [0];
    await pane.tabAction('close', again.tabId);
    expect(flushFormats.at(-1)).toEqual([reopened.id]);
    expect(fs.readFileSync(file, 'utf8')).toBe('formatted');

    const third = await pane.openFromUser(project.key, 'a.ts');
    if (!third.ok) throw new Error('not opened');
    const quitting = textOf(third.tabId);
    shellFormats = (documentIds) => {
      for (const id of documentIds) pane.edit(id, { version: quitting.version, seq: 9, text: 'formatted at quit', overReload: false });
    };
    pane.edit(quitting.id, { version: quitting.version, seq: 1, text: 'unsaved', overReload: false });
    answers = [0];
    expect(await pane.release()).toBe(true);
    expect(flushFormats.slice(-2)).toEqual([[], [quitting.id]]);
    expect(fs.readFileSync(file, 'utf8')).toBe('formatted at quit');
  });

  it('names an editable project file as a format target, and nothing else', async () => {
    write('a.ts', 'a');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    expect(pane.formatTarget(document.id)).toEqual({ path: path.join(projectDir, 'a.ts'), projectKey: project.key, relativePath: 'a.ts', name: 'a.ts', languageId: 'typescript' });
    pane.openUntitled('x', 'Untitled-1', 'typescript', { focus: false });
    const untitled = pane.state().tabs.find((tab) => tab.kind === 'untitled')!;
    expect(pane.formatTarget(untitled.documentId!)).toBeUndefined();
    const outside = path.join(root, 'outside.ts');
    fs.writeFileSync(outside, 'o');
    const outsideTabId = await pane.openNamedPath('local', outside, { focus: false });
    const outsideTab = pane.state().tabs.find((tab) => tab.id === outsideTabId)!;
    expect(outsideTab.readOnly).toBe(false);
    expect(pane.formatTarget(outsideTab.documentId!)).toBeUndefined();
    expect(pane.formatTarget('not-open')).toBeUndefined();
  });

  it('goes on with the text it holds when the shell does not answer the flush, or has no page', async () => {
    flushAnswer = 'noPage';
    expect(await pane.release()).toBe(true);
  });
});

describe('restore', () => {
  it('reopens saved tabs with their backups, re-confining each, and restores untitled buffers only from a backup', async () => {
    write('a.ts', 'disk');
    const backups: BackupRecord[] = [
      { backupId: '0f8fad5b-d9cb-469f-a165-70867728950e', name: 'a.ts', languageId: 'typescript', encoding: 'utf8', bom: false, eol: '\n', text: 'unsaved', target: { kind: 'project', projectKey: project.key, relativePath: 'a.ts' } },
      { backupId: '1f8fad5b-d9cb-469f-a165-70867728950e', name: 'untitled.md', languageId: 'markdown', encoding: 'utf8', bom: false, eol: '\n', text: 'notes', target: { kind: 'untitled' } },
      { backupId: '2f8fad5b-d9cb-469f-a165-70867728950e', name: 'x.ts', languageId: 'typescript', encoding: 'utf8', bom: false, eol: '\n', text: 'x', target: { kind: 'project', projectKey: project.key, relativePath: 'gone.ts' } },
    ];
    await pane.restore({
      tabs: [
        { kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' }, backupId: '0f8fad5b-d9cb-469f-a165-70867728950e' },
        { kind: 'code', file: { projectKey: project.key, relativePath: 'missing.ts' } },
        { kind: 'untitled', backupId: '9f8fad5b-d9cb-469f-a165-70867728950e' },
      ],
      active: 0,
      recent: [{ projectKey: project.key, relativePath: 'a.ts' }],
    }, backups);
    const state = pane.state();
    expect(state.tabs.map((tab) => [tab.kind, tab.title, tab.dirty, tab.deleted])).toEqual([['code', 'a.ts', true, undefined], ['untitled', 'untitled.md', true, undefined], ['code', 'gone.ts', true, true]]);
    expect(state.activeTabId).toBe(state.tabs[0]!.id);
    expect(textOf(state.tabs[0]!.id).text).toBe('unsaved');
  });
});

describe('restoring a backup whose file cannot be reopened as it was', () => {
  const backup = (id: string, target: BackupRecord['target'], text: string, name = 'gone.ts'): BackupRecord =>
    ({ backupId: `${id}f8fad5b-d9cb-469f-a165-70867728950e`, name, languageId: 'typescript', encoding: 'utf8', bom: false, eol: '\r\n', text, target });
  // Removals of the backups restored; a fresh document's own unused backup id may go.
  const removedOf = (records: readonly BackupRecord[]): string[] => backupsRemoved.filter((id) => records.some((record) => record.backupId === id));

  it('restores the backup of a file deleted on disk as a dirty Deleted tab with its text, and a save recreates the file and its folders', async () => {
    const saved = backup('0', { kind: 'project', projectKey: project.key, relativePath: 'src/gone.ts' }, 'unsaved\r\n');
    const deep = backup('1', { kind: 'project', projectKey: project.key, relativePath: 'lib/deep/lost.ts' }, 'deep\r\n', 'lost.ts');
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: project.key, relativePath: 'src/gone.ts' }, backupId: saved.backupId }], active: 0, recent: [] }, [saved, deep]);
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, tab.title, tab.relativePath, tab.dirty, tab.deleted])).toEqual([
      ['code', 'gone.ts', 'src/gone.ts', true, true],
      ['code', 'lost.ts', 'lib/deep/lost.ts', true, true],
    ]);
    expect(textOf(tabs[0]!.id).text).toBe('unsaved\r\n');
    expect(removedOf([saved, deep])).toEqual([]);
    expect(warnings).toEqual([]);

    const gone = textOf(tabs[0]!.id);
    expect(await pane.save(gone.id, gone.version, gone.text, false)).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(projectDir, 'src', 'gone.ts'), 'utf8')).toBe('unsaved\r\n');
    const lost = textOf(tabs[1]!.id);
    expect(await pane.save(lost.id, lost.version, lost.text, false)).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(projectDir, 'lib', 'deep', 'lost.ts'), 'utf8')).toBe('deep\r\n');
    expect(pane.state().tabs.map((tab) => [tab.dirty, tab.deleted])).toEqual([[false, undefined], [false, undefined]]);
    expect(removedOf([saved, deep])).toEqual([saved.backupId, deep.backupId]);
  });

  it('brings every other backup back as an untitled buffer with its text and backup, and tells the user why', async () => {
    fs.writeFileSync(path.join(root, 'elsewhere.ts'), 'outside');
    fs.symlinkSync(root, path.join(projectDir, 'out'), 'junction');
    write('blob.bin', Buffer.from([0, 1, 2, 3]).toString('latin1'));
    // an image opens as its preview, so its backup is refused though its bytes are text
    write('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
    const records = [
      backup('0', { kind: 'project', projectKey: 'removed-project', relativePath: 'a.ts' }, 'removed', 'a.ts'),
      backup('1', { kind: 'project', projectKey: project.key, relativePath: 'out/elsewhere.ts' }, 'outside text', 'elsewhere.ts'),
      backup('2', { kind: 'project', projectKey: project.key, relativePath: 'blob.bin' }, 'now text', 'blob.bin'),
      backup('3', { kind: 'settings', scope: 'project', path: path.join(projectDir, '.damocles', 'settings.json') }, '{ "a": 1 }', 'settings.json'),
      backup('4', { kind: 'project', projectKey: project.key, relativePath: 'logo.svg' }, '<svg/>', 'logo.svg'),
    ];
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: 'removed-project', relativePath: 'a.ts' }, backupId: records[0]!.backupId }], active: 0, recent: [] }, records);
    const tabs = pane.state().tabs;
    // a backup of a file under a link that leaves the project restores into that file, through the link
    expect(tabs.map((tab) => [tab.kind, tab.title, tab.dirty])).toEqual([
      ['untitled', 'a.ts', true], ['code', 'elsewhere.ts', true], ['untitled', 'blob.bin', true], ['untitled', 'settings.json', true], ['untitled', 'logo.svg', true],
    ]);
    expect(tabs[1]!.relativePath).toBe('out/elsewhere.ts');
    expect(tabs.map((tab) => textOf(tab.id).text)).toEqual(['removed', 'outside text', 'now text', '{ "a": 1 }', '<svg/>']);
    expect(tabs.map((tab) => textOf(tab.id).backupId)).toEqual(records.map((record) => record.backupId));
    expect(removedOf(records)).toEqual([]);
    expect(warnings).toHaveLength(4);
    for (const [index, name] of ['a.ts', 'blob.bin', 'settings.json', 'logo.svg'].entries()) expect(warnings[index]).toContain(name);
    expect(warnings[3]).toBe('The unsaved changes to logo.svg are in an untitled editor: The editor cannot change it as it is on disk now.');
    // blob.bin and logo.svg opened only to be refused; no document is left behind without a tab.
    expect(documents.all().filter((document) => !tabs.some((tab) => tab.documentId === document.id))).toEqual([]);
  });

  it('restores a backup of a file in a worktree deleted while the app was closed as an untitled buffer with its text', async () => {
    const gone = backup('9', { kind: 'project', projectKey: rootKey({ projectKey: project.key, worktreeId: 'abcd1234' }), relativePath: 'src/a.ts' }, 'unsaved in the worktree', 'a.ts');
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: rootKey({ projectKey: project.key, worktreeId: 'abcd1234' }), relativePath: 'src/a.ts' }, backupId: gone.backupId }], active: 0, recent: [] }, [gone]);
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, tab.title, tab.dirty])).toEqual([['untitled', 'a.ts', true]]);
    expect(textOf(tabs[0]!.id).text).toBe('unsaved in the worktree');
    expect(warnings).toEqual(['The unsaved changes to a.ts are in an untitled editor: Its worktree no longer exists.']);
  });

  it('keeps a second backup of the same file as an untitled buffer instead of overwriting the first', async () => {
    write('a.ts', 'disk');
    const first = backup('0', { kind: 'project', projectKey: project.key, relativePath: 'a.ts' }, 'first', 'a.ts');
    const second = backup('1', { kind: 'project', projectKey: project.key, relativePath: 'a.ts' }, 'second', 'a.ts');
    await pane.restore({ tabs: [], active: null, recent: [] }, [first, second]);
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, textOf(tab.id).text, textOf(tab.id).backupId])).toEqual([['code', 'first', first.backupId], ['untitled', 'second', second.backupId]]);
    expect(removedOf([first, second])).toEqual([]);
  });
});

describe('restoring a backup whose file changed since its text was edited', () => {
  const BACKUP_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const SEARCH = '# Query: needle\n\n';
  const versionOf = (text: string): DiskState => ({ exists: true, mtimeMs: 1, size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });

  interface Place {
    readonly file: () => string;
    readonly target: () => BackupRecord['target'];
    // the file's text before and after another program changed it, and the backup's
    readonly base: string;
    readonly theirs: string;
    readonly mine: string;
  }
  const json = { base: '{ "a": 0 }', theirs: '{ "a": 2 }', mine: '{ "a": 1 }' };
  const places: ReadonlyArray<readonly [string, Place]> = [
    ['a project file', { file: () => path.join(projectDir, 'a.ts'), target: () => ({ kind: 'project', projectKey: project.key, relativePath: 'a.ts' }), base: 'base', theirs: 'theirs', mine: 'mine' }],
    ['a Search Editor file', { file: () => path.join(projectDir, 'q.code-search'), target: () => ({ kind: 'project', projectKey: project.key, relativePath: 'q.code-search' }), base: `${SEARCH}base`, theirs: `${SEARCH}theirs`, mine: `${SEARCH}mine` }],
    ['a file outside every project', { file: () => path.join(root, 'notes.txt'), target: () => ({ kind: 'outside', authority: 'local', path: path.join(root, 'notes.txt') }), base: 'base', theirs: 'theirs', mine: 'mine' }],
    ['a connected host\'s file outside its projects', { file: () => path.join(root, 'notes.txt'), target: () => ({ kind: 'outside', authority: 'loopback', path: path.join(root, 'notes.txt') }), base: 'base', theirs: 'theirs', mine: 'mine' }],
    ['a settings file', { file: () => path.join(root, 'settings.json'), target: () => ({ kind: 'settings', scope: 'user', path: path.join(root, 'settings.json') }), ...json }],
    ['a connected host\'s settings file', { file: () => path.join(root, 'host', '.damocles', 'settings.json'), target: () => ({ kind: 'hostSettings', authority: 'loopback', path: path.join(root, 'host', '.damocles', 'settings.json') }), ...json }],
  ];

  async function restored(place: Place, onDisk: string, tabs: PersistedEditor['tabs'] = []): Promise<ShellEditorTab> {
    fs.mkdirSync(path.dirname(place.file()), { recursive: true });
    fs.writeFileSync(place.file(), onDisk);
    const record: BackupRecord = { backupId: BACKUP_ID, name: path.basename(place.file()), languageId: 'plaintext', encoding: 'utf8', bom: false, eol: '\n', text: place.mine, target: place.target(), base: versionOf(place.base) };
    await pane.restore({ tabs, active: null, recent: [] }, [record]);
    expect(warnings).toEqual([]);
    const [tab, ...others] = pane.state().tabs;
    expect(others).toEqual([]);
    return tab!;
  }

  it.each(places)('shows the conflict bar on %s, and Save leaves the other version', async (_kind, place) => {
    const tab = await restored(place, place.theirs);
    expect(tab).toMatchObject({ dirty: true, conflict: true });
    const document = textOf(tab.id);
    expect(await pane.save(document.id, document.version, document.text, false)).toEqual({ ok: false, reason: 'conflict' });
    expect(fs.readFileSync(place.file(), 'utf8')).toBe(place.theirs);
    expect(document.backupId).toBe(BACKUP_ID);
  });

  it.each(places)('restores %s with no conflict over the version its text was edited from', async (_kind, place) => {
    expect(await restored(place, place.base)).toMatchObject({ dirty: true, conflict: false });
  });

  it('puts a clean document already open on the file in conflict too', async () => {
    const [, place] = places[0]!;
    const tab = await restored(place, place.theirs, [{ kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' } }]);
    expect(tab).toMatchObject({ kind: 'code', dirty: true, conflict: true });
    expect(textOf(tab.id).text).toBe('mine');
  });
});

describe('restoring a chat worktree\'s tabs before its core published the registry', () => {
  const ID = 'abcd1234';
  let records: WorktreeRecords;
  let worktreeDir: string;
  let worktreeKey: string;
  let registriesRead: Promise<void> | undefined;
  const chatRecord = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ id: ID, kind: 'chat', projectPath: projectDir, repositoryRoot: projectDir, worktreeRoot: worktreeDir, workingFolder: worktreeDir, branch: 'damocles/fix', index: 1, baseCommit: 'a'.repeat(40), createdAt: 1, ...overrides });
  const backup = (id: string, projectKey: string, relativePath: string, text: string): BackupRecord =>
    ({ backupId: `${id}f8fad5b-d9cb-469f-a165-70867728950e`, name: path.posix.basename(relativePath), languageId: 'typescript', encoding: 'utf8', bom: false, eol: '\n', text, target: { kind: 'project', projectKey, relativePath } });
  // core publishes its registry, and main's worktreesChanged follows the change
  const published = async (raw: readonly unknown[]): Promise<void> => {
    records.apply(raw);
    await registriesRead;
  };
  const titles = (): string[] => pane.state().tabs.map((tab) => tab.title);
  const persistedNow = async (): Promise<PersistedEditor | undefined> => {
    await new Promise((resolve) => setImmediate(resolve));
    return persisted;
  };

  beforeEach(() => {
    const registryDir = path.join(root, 'worktrees');
    worktreeDir = worktreeFolderFor(registryDir, projectDir, ID);
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeDir, 'b.ts'), 'in the worktree');
    fs.writeFileSync(path.join(worktreeDir, 'index.html'), '<p>hi</p>');
    worktreeKey = rootKey({ projectKey: project.key, worktreeId: ID });
    records = new WorktreeRecords(localRecord(registryDir), (line) => paneLog.push(line));
    const worktreeRoots = new WorktreeRoots({ projects: () => roots, registry: (authority) => (authority === 'local' ? records : undefined), osOf: () => process.platform });
    rootsOf = () => worktreeRoots.all();
    awaitsRegistry = (key) => worktreeRoots.awaitsRegistry(key);
    registriesRead = undefined;
    records.onDidChange(() => {
      registriesRead = pane.registriesChanged();
    });
  });

  it('brings a saved tab of a live worktree back in its saved place, active as saved, and keeps it in the layout meanwhile', async () => {
    write('a.ts', 'a');
    write('c.ts', 'c');
    const saved: PersistedEditor = {
      tabs: [
        { kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' } },
        { kind: 'code', file: { projectKey: worktreeKey, relativePath: 'b.ts' } },
        { kind: 'htmlPreview', file: { projectKey: worktreeKey, relativePath: 'index.html' } },
        { kind: 'code', file: { projectKey: project.key, relativePath: 'c.ts' } },
      ],
      active: 1,
      recent: [],
    };
    await pane.restore(saved, []);
    expect(titles()).toEqual(['a.ts', 'c.ts']);
    expect(paneLog.filter((line) => line.includes('dropping'))).toEqual([]);
    await pane.tabAction('close', pane.state().tabs[0]!.id);
    // a quit before core published keeps them in their saved place
    expect(await persistedNow()).toEqual({ tabs: saved.tabs.slice(1), active: 0, recent: [] });

    await published([chatRecord()]);
    expect(titles()).toEqual(['b.ts', 'Preview index.html', 'c.ts']);
    const state = pane.state();
    expect(state.activeTabId).toBe(state.tabs[0]!.id);
    expect(textOf(state.tabs[0]!.id).text).toBe('in the worktree');
    expect(state.tabs[0]!.projectKey).toBe(worktreeKey);
    expect(paneLog.filter((line) => line.includes('dropping'))).toEqual([]);
  });

  it('takes over the tab of a worktree file the user opened while its saved tab came back, keeping one tab for it', async () => {
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: worktreeKey, relativePath: 'b.ts' } }], active: 0, recent: [] }, []);
    // the restore's read of the file settles only after the user's open of it took a tab
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const read = documents.openProjectFile.bind(documents);
    let calls = 0;
    vi.spyOn(documents, 'openProjectFile').mockImplementation(async (...args) => {
      if (calls++ === 0) await gate;
      return read(...args);
    });
    const restoring = published([chatRecord()]);
    await pane.openFromUser(worktreeKey, 'b.ts');
    release();
    await restoring;
    expect(titles()).toEqual(['b.ts']);
    expect((await persistedNow())?.tabs).toEqual([{ kind: 'code', file: { projectKey: worktreeKey, relativePath: 'b.ts' } }]);
  });

  it('drops a saved tab of a worktree the registry no longer holds as live, and logs it, once core published it, an empty registry included', async () => {
    write('a.ts', 'a');
    await pane.restore({
      tabs: [{ kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' } }, { kind: 'code', file: { projectKey: worktreeKey, relativePath: 'b.ts' } }, { kind: 'htmlPreview', file: { projectKey: worktreeKey, relativePath: 'index.html' } }],
      active: 1,
      recent: [],
    }, []);
    expect(paneLog.filter((line) => line.includes('dropping'))).toEqual([]);
    await published([]);
    expect(titles()).toEqual(['a.ts']);
    expect(paneLog.filter((line) => line.includes('dropping a saved'))).toHaveLength(2);
    expect((await persistedNow())?.tabs).toEqual([{ kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' } }]);
  });

  it('restores a worktree file\'s backup into its tab once core published it, and a deleted worktree\'s as an untitled buffer that says why', async () => {
    const live = backup('0', worktreeKey, 'b.ts', 'unsaved in the worktree');
    const deleted = backup('1', rootKey({ projectKey: project.key, worktreeId: 'bbbbbbbb' }), 'x.ts', 'unsaved in a deleted worktree');
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: worktreeKey, relativePath: 'b.ts' }, backupId: live.backupId }], active: 0, recent: [] }, [live, deleted]);
    expect(titles()).toEqual([]);
    expect(warnings).toEqual([]);
    expect((await persistedNow())?.tabs).toEqual([{ kind: 'code', file: { projectKey: worktreeKey, relativePath: 'b.ts' }, backupId: live.backupId }]);

    await published([chatRecord(), chatRecord({ id: 'bbbbbbbb', worktreeRoot: worktreeFolderFor(path.join(root, 'worktrees'), projectDir, 'bbbbbbbb'), workingFolder: worktreeFolderFor(path.join(root, 'worktrees'), projectDir, 'bbbbbbbb'), deletedAt: 5 })]);
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, tab.title, tab.dirty])).toEqual([['code', 'b.ts', true], ['untitled', 'x.ts', true]]);
    expect(tabs.map((tab) => textOf(tab.id).text)).toEqual(['unsaved in the worktree', 'unsaved in a deleted worktree']);
    expect(textOf(tabs[0]!.id).backupId).toBe(live.backupId);
    expect(warnings).toEqual(['The unsaved changes to x.ts are in an untitled editor: Its worktree no longer exists.']);
  });

  it('keeps a tab and backup of a worktree whose project is moving waiting until main applies the move, then under the new key', async () => {
    const live = backup('0', worktreeKey, 'b.ts', 'unsaved in the worktree');
    await pane.restore({
      tabs: [{ kind: 'code', file: { projectKey: worktreeKey, relativePath: 'b.ts' }, backupId: live.backupId }, { kind: 'htmlPreview', file: { projectKey: worktreeKey, relativePath: 'index.html' } }],
      active: 0,
      recent: [],
    }, [live]);
    const movedDir = path.join(root, 'moved');
    fs.mkdirSync(movedDir);
    const moved: Project = { key: folderKey(movedDir), fsPath: movedDir, name: 'moved' };
    const movedKey = rootKey({ projectKey: moved.key, worktreeId: ID });

    // core moved the worktree's project before main lists the new folder
    await published([chatRecord({ projectPath: movedDir, repositoryRoot: movedDir, namedFor: projectDir })]);
    expect(titles()).toEqual([]);
    expect(paneLog.filter((line) => line.includes('dropping'))).toEqual([]);
    pane.relocateRoot(worktreeKey, movedKey);
    roots = [moved];
    expect((await persistedNow())?.tabs).toEqual([{ kind: 'code', file: { projectKey: movedKey, relativePath: 'b.ts' }, backupId: live.backupId }, { kind: 'htmlPreview', file: { projectKey: movedKey, relativePath: 'index.html' } }]);
    // the list change reaches the pane through worktreesChanged
    await pane.registriesChanged();

    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, tab.title, tab.projectKey, tab.dirty])).toEqual([['code', 'b.ts', movedKey, true], ['htmlPreview', 'Preview index.html', movedKey, false]]);
    expect(textOf(tabs[0]!.id).text).toBe('unsaved in the worktree');
    expect(warnings).toEqual([]);
  });

  it('waits on a remote host\'s registry the same way until that host\'s core published it', async () => {
    const remoteKey = projectKeyOf({ kind: 'loopback' }, folderKey(projectDir));
    const remoteWorktreeKey = rootKey({ projectKey: remoteKey, worktreeId: ID });
    // the host's registry, which main reads only once the host's core attached
    const host: { records?: WorktreeRecords } = {};
    const hostRoots = new WorktreeRoots({
      projects: () => [project, { key: remoteKey, fsPath: projectDir, name: 'proj' }],
      registry: (authority) => (authority === 'local' ? records : host.records),
      osOf: () => process.platform,
    });
    rootsOf = () => hostRoots.all();
    awaitsRegistry = (key) => hostRoots.awaitsRegistry(key);
    await published([]);
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: remoteWorktreeKey, relativePath: 'b.ts' } }], active: 0, recent: [] }, []);
    expect(titles()).toEqual([]);
    expect(paneLog.filter((line) => line.includes('dropping'))).toEqual([]);

    const hostRecords = new WorktreeRecords(remoteChatRecord(() => [projectDir], () => process.platform), (line) => paneLog.push(line), () => process.platform);
    host.records = hostRecords;
    hostRecords.onDidChange(() => {
      registriesRead = pane.registriesChanged();
    });
    hostRecords.apply([chatRecord()]);
    await registriesRead;
    expect(titles()).toEqual(['b.ts']);
    expect(pane.state().tabs[0]!.projectKey).toBe(remoteWorktreeKey);
    expect(textOf(pane.state().tabs[0]!.id).text).toBe('in the worktree');
  });

  it('restores at once once the registry is known, and a restarted core\'s first publication keeps it known', async () => {
    await published([chatRecord()]);
    // a restarted core publishes its registry again before main restores anything more
    records.apply([chatRecord()]);
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: worktreeKey, relativePath: 'b.ts' } }], active: 0, recent: [] }, []);
    expect(titles()).toEqual(['b.ts']);
  });
});

describe('restoring settings buffers', () => {
  it('restores a settings backup into the file it came from, and one whose scope names another file now as an untitled buffer', async () => {
    fs.writeFileSync(path.join(root, 'settings.json'), '{}');
    const record = (backupId: string, filePath: string): BackupRecord => ({
      backupId, name: 'settings.json', languageId: 'json', encoding: 'utf8', bom: false, eol: '\n', text: '{ "a": 1 }', target: { kind: 'settings', scope: 'user', path: filePath },
    });
    await pane.restore({ tabs: [], active: null, recent: [] }, [
      record('0f8fad5b-d9cb-469f-a165-70867728950e', path.join(root, 'elsewhere', 'settings.json')),
      record('1f8fad5b-d9cb-469f-a165-70867728950e', path.join(root, 'settings.json')),
    ]);
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, tab.settingsScope, tab.dirty])).toEqual([['untitled', undefined, true], ['settings', 'user', true]]);
    expect(warnings).toEqual(['The unsaved changes to settings.json are in an untitled editor: That settings file does not apply now.']);
  });

  it('restores a host settings backup into that host\'s file while it is connected, else as an untitled buffer', async () => {
    const hostFile = path.join(root, 'host', '.damocles', 'settings.json');
    fs.mkdirSync(path.dirname(hostFile), { recursive: true });
    fs.writeFileSync(hostFile, '{}');
    const record = (backupId: string, authority: string): BackupRecord => ({
      backupId, name: 'Local daemon: settings.json', languageId: 'json', encoding: 'utf8', bom: false, eol: '\n', text: '{ "a": 1 }', target: { kind: 'hostSettings', authority, path: hostFile },
    });
    await pane.restore({ tabs: [], active: null, recent: [] }, [record('0f8fad5b-d9cb-469f-a165-70867728950e', 'loopback'), record('1f8fad5b-d9cb-469f-a165-70867728950e', 'ssh+gone')]);
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, tab.title, tab.dirty])).toEqual([['settings', 'Local daemon: settings.json', true], ['untitled', 'Local daemon: settings.json', true]]);
    expect(warnings).toEqual(['The unsaved changes to Local daemon: settings.json are in an untitled editor: It could not be reopened.']);
  });

  it('names the reason a refused settings file gives in the warning of its backup\'s untitled buffer', async () => {
    const filePath = path.join(root, 'settings.json');
    vi.spyOn(documents, 'openSettingsFile').mockRejectedValueOnce(new LocalizedError(l('{0} links to a network share or WSL path, so Damocles does not read it.', filePath)));
    await pane.restore({ tabs: [], active: null, recent: [] }, [
      { backupId: '0f8fad5b-d9cb-469f-a165-70867728950e', name: 'settings.json', languageId: 'json', encoding: 'utf8', bom: false, eol: '\n', text: '{ "a": 1 }', target: { kind: 'settings', scope: 'user', path: filePath } },
    ]);
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.dirty])).toEqual([['untitled', true]]);
    expect(warnings).toEqual([`The unsaved changes to settings.json are in an untitled editor: ${filePath} links to a network share or WSL path, so Damocles does not read it.`]);
  });
});

describe('a host\'s own settings file', () => {
  it('opens as one editable settings tab titled with its host, validated as a user file, saved on the host and never persisted by scope', async () => {
    const hostFile = path.join(root, 'host', '.damocles', 'settings.json');
    fs.mkdirSync(path.dirname(hostFile), { recursive: true });
    fs.writeFileSync(hostFile, '{\n  "damocles.model": "x"\n}\n');
    await pane.openHostSettingsFile('loopback', 'Local daemon: settings.json', 'damocles.model');
    await pane.openHostSettingsFile('loopback', 'Local daemon: settings.json');
    const [tab, ...others] = pane.state().tabs;
    expect(others).toEqual([]);
    expect(tab).toMatchObject({ kind: 'settings', title: 'Local daemon: settings.json', settingsScope: 'user', readOnly: false, displayPath: hostFile });
    expect(events).toContain(`reveal:${tab!.id}:2`);
    const document = textOf(tab!.id);
    expect(await pane.save(document.id, document.version, '{}\n', false)).toEqual({ ok: true });
    expect(fs.readFileSync(hostFile, 'utf8')).toBe('{}\n');
    await pane.tabAction('revealInExplorer', tab!.id);
    expect(events).not.toContain(`reveal:${hostFile}`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(persisted?.tabs).toEqual([]);
  });
});

describe('Open Anyway', () => {
  const big = 'a'.repeat(EDITOR_CONFIRM_DOCUMENT_BYTES + 1);
  const BACKUP = '0f8fad5b-d9cb-469f-a165-70867728950e';

  it('turns the notice tab into the file\'s code tab in place, keeping its tab and document ids, and saves it as a code tab', async () => {
    write('big.log', big);
    const opened = await pane.openFromUser(project.key, 'big.log');
    if (!opened.ok) throw new Error(opened.reason);
    const notice = pane.state().tabs.find((tab) => tab.id === opened.tabId)!;
    expect(notice.kind).toBe('notDisplayed');
    events.length = 0;
    await pane.tabAction('openAnyway', opened.tabId);
    const tab = pane.state().tabs.find((candidate) => candidate.id === opened.tabId)!;
    expect(tab).toMatchObject({ kind: 'code', documentId: notice.documentId, readOnly: false });
    expect(textOf(tab.id).text).toBe(big);
    expect(events).toEqual([`document:${notice.documentId}`, 'showPane', `focus:${tab.id}`]);
    await vi.waitFor(() => expect(persisted?.tabs).toEqual([{ kind: 'code', file: { projectKey: project.key, relativePath: 'big.log' } }]));
  });

  it('reopens a saved code tab of a file past the confirm threshold as text, a backup into one, and a saved notice tab as the notice', async () => {
    write('big.log', big);
    write('kept.log', big);
    write('asked.log', big);
    const backup: BackupRecord = { backupId: BACKUP, name: 'kept.log', languageId: 'plaintext', encoding: 'utf8', bom: false, eol: '\n', text: 'unsaved', target: { kind: 'project', projectKey: project.key, relativePath: 'kept.log' } };
    await pane.restore({
      tabs: [
        { kind: 'code', file: { projectKey: project.key, relativePath: 'big.log' } },
        { kind: 'code', file: { projectKey: project.key, relativePath: 'kept.log' }, backupId: BACKUP },
        { kind: 'notDisplayed', file: { projectKey: project.key, relativePath: 'asked.log' } },
      ],
      active: 0,
      recent: [],
    }, [backup]);
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.title, tab.dirty])).toEqual([['code', 'big.log', false], ['code', 'kept.log', true], ['notDisplayed', 'asked.log', false]]);
    expect(warnings).toEqual([]);
  });
});

describe('Reveal in File Explorer', () => {
  it('reveals a project file at its path, and warns with the reason when the Reveal check could not run', async () => {
    write('src/a.ts', 'x');
    const opened = await pane.openFromUser(project.key, 'src/a.ts', {});
    if (!opened.ok) throw new Error(opened.reason);
    const tab = pane.state().tabs.at(-1)!;
    expect(tab.revealable).toBe(true);
    await pane.tabAction('revealInExplorer', tab.id);
    expect(events).toContain(`reveal:${path.join(projectDir, 'src', 'a.ts')}`);
    revealError = new Error('EACCES: permission denied');
    await pane.tabAction('revealInExplorer', tab.id);
    // a LocalizedError shows its text rendered, never its English message
    revealError = Object.assign(new LocalizedError({ message: 'The drive {0} did not answer within a second.', args: ['Q:\\'] }), { message: 'English message' });
    await pane.tabAction('revealInExplorer', tab.id);
    expect(warnings).toEqual([
      `Could not show ${path.join(projectDir, 'src', 'a.ts')} in File Explorer: EACCES: permission denied`,
      `Could not show ${path.join(projectDir, 'src', 'a.ts')} in File Explorer: The drive Q:\\ did not answer within a second.`,
    ]);
  });

  it('copies the path of a file opened through a link as the path through the project, and reveals the file where it is, as Files does', async () => {
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'first.ts'), 'x');
    fs.symlinkSync(shared, path.join(projectDir, 'linked'), 'junction');
    const opened = await pane.openFromUser(project.key, 'linked/first.ts', {});
    if (!opened.ok) throw new Error(opened.reason);
    events.length = 0;
    await pane.tabAction('copyPath', opened.tabId);
    await pane.tabAction('copyRelativePath', opened.tabId);
    await pane.tabAction('revealInExplorer', opened.tabId);
    expect(events).toEqual([`copy:${path.join(projectDir, 'linked', 'first.ts')}`, `copy:${path.join('linked', 'first.ts')}`, `reveal:${path.join(shared, 'first.ts')}`]);
  });

  it('reveals an HTML preview of a file opened through a link where the file is, as its code tab does, and says why one it cannot place is not shown', async () => {
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'index.html'), '<p>hi</p>');
    fs.symlinkSync(shared, path.join(projectDir, 'linked'), 'junction');
    const opened = await pane.openFromUser(project.key, 'linked/index.html', { as: 'preview' });
    if (!opened.ok) throw new Error(opened.reason);
    events.length = 0;
    await pane.tabAction('copyPath', opened.tabId);
    await pane.tabAction('revealInExplorer', opened.tabId);
    expect(events).toEqual([`copy:${path.join(projectDir, 'linked', 'index.html')}`, `reveal:${path.join(shared, 'index.html')}`]);
    fs.rmSync(path.join(shared, 'index.html'));
    events.length = 0;
    await pane.tabAction('revealInExplorer', opened.tabId);
    expect(events).toEqual([]);
    expect(warnings).toEqual(['Damocles could not reveal index.html: It is no longer there.']);
    // a confinement that cannot run (its host went away) is told the same way
    vi.spyOn(documents, 'projectFileLocation').mockRejectedValueOnce(new Error('loopback is not connected.'));
    await pane.tabAction('revealInExplorer', opened.tabId);
    expect(warnings.at(-1)).toBe('Damocles could not reveal index.html: loopback is not connected.');
  });
});

describe.runIf(process.platform === 'win32' || process.platform === 'darwin')('a project file typed in another case', () => {
  it('names its tab and copies its paths as the folders list it, and opens the one document of the file', async () => {
    write('src/app.ts', 'x');
    const typed = await pane.openFromUser(project.key, 'SRC/APP.TS', {});
    if (!typed.ok) throw new Error(typed.reason);
    expect(pane.state().tabs.find((tab) => tab.id === typed.tabId)?.title).toBe('app.ts');
    events.length = 0;
    await pane.tabAction('copyPath', typed.tabId);
    await pane.tabAction('copyRelativePath', typed.tabId);
    expect(events).toEqual([`copy:${path.join(projectDir, 'src', 'app.ts')}`, `copy:${path.join('src', 'app.ts')}`]);
    const listed = await pane.openFromUser(project.key, 'src/app.ts', {});
    expect(listed.ok && listed.tabId).toBe(typed.tabId);
  });

  it('keeps a link\'s own name, never its target\'s, and reveals the target', async () => {
    const shared = path.join(root, 'Shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'Real.ts'), 'x');
    fs.symlinkSync(shared, path.join(projectDir, 'Out'), 'junction');
    const opened = await pane.openFromUser(project.key, 'OUT/REAL.TS', {});
    if (!opened.ok) throw new Error(opened.reason);
    expect(pane.state().tabs.find((tab) => tab.id === opened.tabId)?.title).toBe('Real.ts');
    events.length = 0;
    await pane.tabAction('copyRelativePath', opened.tabId);
    await pane.tabAction('revealInExplorer', opened.tabId);
    expect(events).toEqual([`copy:${path.join('Out', 'Real.ts')}`, `reveal:${path.join(shared, 'Real.ts')}`]);
  });
});

describe('a file of another host', () => {
  it('copies its relative path in its host\'s separator, offers no Reveal in File Explorer and refuses one with a warning, and opens its changes by its project place', async () => {
    write('src/a.ts', 'x');
    // the other OS than this computer's, so the separator differs from node:path's
    hostOs = process.platform === 'win32' ? 'linux' : 'win32';
    const remote: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    roots = [remote];
    const opened = await pane.openFromUser(remote.key, 'src/a.ts', {});
    if (!opened.ok) throw new Error(opened.reason);
    const tab = pane.state().tabs.at(-1)!;
    expect(tab.revealable).toBeUndefined();
    await pane.tabAction('copyRelativePath', tab.id);
    expect(events).toContain(`copy:${hostOs === 'win32' ? 'src\\a.ts' : 'src/a.ts'}`);
    await pane.tabAction('copyPath', tab.id);
    expect(events).toContain(`copy:${(hostOs === 'win32' ? path.win32 : path.posix).join(projectDir, 'src', 'a.ts')}`);
    await pane.tabAction('revealInExplorer', tab.id);
    await pane.tabAction('openChanges', tab.id);
    expect(warnings).toEqual(['The file is not on this computer.']);
    // source control resolves the place on the file's own authority, never as one of this computer's paths
    expect(events.find((event) => event.startsWith('openChanges:'))).toContain(`"projectKey":${JSON.stringify(remote.key)}`);
    expect(events.some((event) => event.startsWith('reveal:') && event.includes(projectDir))).toBe(false);
  });

  it('names the host a clicked link came from: a remote project file\'s, a host\'s markdown text\'s, else this computer', async () => {
    write('README.md', '[dev](http://localhost:3000/)');
    const local = await pane.openFromUser(project.key, 'README.md', { as: 'preview' });
    const remote: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    roots = [project, remote];
    const onHost = await pane.openFromUser(remote.key, 'README.md', { as: 'preview' });
    pane.openMarkdownText('prod-1: notes.md', '[dev](http://localhost:3000/)', false, 'ssh+h1');
    if (!local.ok || !onHost.ok) throw new Error('not opened');
    expect(pane.linkAuthority(local.tabId)).toBe('local');
    expect(pane.linkAuthority(onHost.tabId)).toBe('loopback');
    expect(pane.linkAuthority(pane.state().tabs.at(-1)!.id)).toBe('ssh+h1');
    expect(pane.linkAuthority('no-such-tab')).toBeUndefined();
  });

  it('reveals a WSL distro\'s document under \\\\wsl.localhost, and no other host\'s', () => {
    const distroOf = (authority: string): string | undefined => (authority === 'wsl+Ubuntu-24.04' ? 'Ubuntu-24.04' : undefined);
    expect(revealPathOf({ path: '/home/me/app/src/a.ts', projectKey: 'wsl+Ubuntu-24.04|/home/me/app', relativePath: 'src/a.ts' } as never, distroOf)).toBe('\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\app\\src\\a.ts');
    expect(revealPathOf({ path: '/home/me/.damocles/settings.json', host: 'wsl+Ubuntu-24.04' } as never, distroOf)).toBe('\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\.damocles\\settings.json');
    expect(revealPathOf({ path: '/srv/app/a.ts', projectKey: 'ssh+h1|/srv/app' } as never, distroOf)).toBeUndefined();
    expect(revealPathOf({ path: '/home/me/../etc/passwd', projectKey: 'wsl+Ubuntu-24.04|/home/me' } as never, distroOf)).toBeUndefined();
    expect(revealPathOf({ path: projectDir, projectKey: project.key } as never, distroOf)).toBe(projectDir);
  });

  it('answers whether a file tab belongs to a project, as the tabs the shell gets name it', async () => {
    write('src/a.ts', 'x');
    expect(pane.hasProjectTab(() => true)).toBe(false);
    const opened = await pane.openFromUser(project.key, 'src/a.ts', {});
    if (!opened.ok) throw new Error(opened.reason);
    pane.showTimeline({ repoId: 'repo', path: 'src/a.ts' }, 'a.ts (Timeline)', { focus: false });
    expect(pane.hasProjectTab((key) => key === project.key)).toBe(true);
    expect(pane.hasProjectTab((key) => key !== project.key)).toBe(false);
    expect(pane.state().tabs.filter((tab) => tab.projectKey === project.key)).toHaveLength(1);
  });

  it('fails to read a file of a project that is not listed instead of showing it empty', async () => {
    await expect(pane.projectFileText({ projectKey: projectKeyOf({ kind: 'loopback' }, folderKey(path.join(root, 'gone'))), relativePath: 'a.ts' })).rejects.toThrow('is not an open project');
    write('src/new.ts', 'text');
    expect(await pane.projectFileText({ projectKey: project.key, relativePath: 'src/new.ts' })).toBe('text');
    expect(await pane.projectFileText({ projectKey: project.key, relativePath: 'src/not-yet.ts' })).toBe('');
  });
});

describe('IDE context', () => {
  it('follows the active text tab and its selection, and clears when no tab is left', async () => {
    const file = write('src/a.ts', 'line one\nline two\nline three\n');
    const contexts: Array<ActiveEditorContext | undefined> = [];
    pane.onDidChangeActiveContext((context) => contexts.push(context));
    const opened = await pane.openFromUser(project.key, 'src/a.ts');
    if (!opened.ok) throw new Error('not opened');
    pane.select(textOf(opened.tabId).id, { startLine: 2, startColumn: 6, endLine: 3, endColumn: 5 });
    await pane.tabAction('close', opened.tabId);
    expect(contexts).toEqual([
      { filePath: file, selection: undefined },
      { filePath: file, selection: { startLine: 2, endLine: 3, text: 'two\nline' } },
      { filePath: undefined, selection: undefined },
    ]);
  });

  it('extracts backward and one-line selections, and nothing for a caret', () => {
    expect(selectionText('abc\ndef', { startLine: 2, startColumn: 3, endLine: 1, endColumn: 2 })).toEqual({ startLine: 1, endLine: 2, text: 'bc\nde' });
    expect(selectionText('abcdef', { startLine: 1, startColumn: 2, endLine: 1, endColumn: 4 })).toEqual({ startLine: 1, endLine: 1, text: 'bc' });
    expect(selectionText('abc', { startLine: 1, startColumn: 2, endLine: 1, endColumn: 2 })).toBeUndefined();
  });
});

describe('settings and logs', () => {
  it('finds a setting key\'s line, else the closing brace', () => {
    expect(settingLine('{\n  "a": 1,\n  "damocles.desktop.files.exclude": {}\n}\n', 'damocles.desktop.files.exclude')).toBe(3);
    expect(settingLine('{\n  "a": 1\n}\n', 'damocles.x')).toBe(3);
  });

  it('opens a log read-only, never dirty', async () => {
    fs.mkdirSync(path.join(root, 'logs'));
    fs.writeFileSync(path.join(root, 'logs', 'Damocles.log'), 'line\n');
    await pane.openLog(path.join(root, 'logs', 'Damocles.log'), true);
    expect(pane.state().tabs[0]).toMatchObject({ kind: 'log', readOnly: true, readOnlyReason: 'log', dirty: false });
  });
});

// The selected chat's pages as browser-tabs.ts lists them; closing one is the page's own close.
function pages(ids: string[]): BrowserTabSource & { ids: string[]; closed: string[]; active: Array<string | null>; focused: string[] } {
  const source = {
    ids: [...ids],
    closed: [] as string[],
    active: [] as Array<string | null>,
    // the pages whose view took keyboard focus; a page shows only while its tab is active
    focused: [] as string[],
    focusPage: (id: string) => {
      if (source.active.at(-1) !== id) return false;
      source.focused.push(id);
      return true;
    },
    tabs: (): ShellEditorTab[] => source.ids.map((id) => ({
      id,
      kind: 'browser',
      title: id,
      displayPath: `https://${id}.example/`,
      dirty: false,
      readOnly: false,
      conflict: false,
      browser: { url: `https://${id}.example/`, loading: false, canGoBack: false, canGoForward: false, picking: false },
    })),
    close: (id: string) => {
      source.closed.push(id);
      source.ids = source.ids.filter((other) => other !== id);
    },
    activeChanged: (id: string | null) => {
      source.active.push(id);
    },
    copyPath: async () => undefined,
    mention: async () => undefined,
    orderKey: (id: string) => (source.ids.includes(id) ? `page:chat:${id}` : undefined),
    orderKeyGone: () => false,
  };
  return source;
}

// Page tabs as index.ts composes them, each a runtime id with the order key its owner gives it; gone: the keys whose tab
// closed for good.
function keyedPages(entries: Array<readonly [string, string]>, gone: ReadonlySet<string> = new Set()): BrowserTabSource & { entries: Array<readonly [string, string]> } {
  const kindOf = (key: string): ShellEditorTab['kind'] => (key.startsWith('artifact:') ? 'artifact' : key.startsWith('design:') ? 'designPreview' : 'browser');
  const source = {
    ...pages([]),
    entries: [...entries],
    tabs: (): ShellEditorTab[] => source.entries.map(([id, key]) => ({ id, kind: kindOf(key), title: id, displayPath: id, dirty: false, readOnly: true, conflict: false })),
    orderKey: (tabId: string) => source.entries.find(([id]) => id === tabId)?.[1],
    orderKeyGone: (key: string) => gone.has(key),
  };
  return source;
}

describe('page tabs (D14)', () => {
  it('lists the selected chat\'s page tabs after the file tabs, activates one without focus and republishes them without persisting', async () => {
    write('a.ts', 'a');
    const source = pages(['p1', 'p2']);
    browser = source;
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    expect(pane.activeProjectKey()).toBe(project.key);
    events.length = 0;
    pane.activateBrowserTab('p2', { showPane: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual([opened.tabId, 'p1', 'p2']);
    expect(pane.activeTabId()).toBe('p2');
    expect(source.active.at(-1)).toBe('p2');
    expect(events).toEqual(['showPane']);
    expect(pane.activeContext()).toEqual({ filePath: undefined, selection: undefined });
    expect(pane.activeProjectKey()).toBeUndefined();

    const saved = persisted;
    persisted = undefined;
    pane.browserTabsChanged();
    await new Promise((resolve) => setImmediate(resolve));
    expect(states.at(-1)?.activeTabId).toBe('p2');
    expect(persisted).toBeUndefined();
    expect(saved?.active).toBeNull();
  });

  it('lists a design preview tab with its kind, and routes its Copy path and mention to the preview, never to a file', async () => {
    const source = pages(['p1']);
    const copied: string[] = [];
    const mentioned: string[] = [];
    const design: ShellEditorTab = { id: 'design-1', kind: 'designPreview', title: 'S1 · Contacts', displayPath: '/d/S1.html', dirty: false, readOnly: true, conflict: false };
    browser = {
      ...source,
      tabs: () => [...source.tabs(), design],
      copyPath: async (id) => {
        copied.push(id);
      },
      mention: async (id) => {
        mentioned.push(id);
      },
    };
    pane.activateBrowserTab('design-1', { showPane: true });
    expect(pane.activeKind()).toBe('designPreview');
    await pane.tabAction('copyPath', 'design-1');
    await pane.mention('design-1');
    expect(copied).toEqual(['design-1']);
    expect(mentioned).toEqual(['design-1']);
    await pane.tabAction('close', 'design-1');
    expect(source.closed).toEqual(['design-1']);
  });

  it('cycles through file and page tabs, and counts page tabs as tabs', async () => {
    write('a.ts', 'a');
    const source = pages(['p1']);
    browser = source;
    expect(pane.hasTabs()).toBe(true);
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    pane.cycle(1);
    expect(pane.activeTabId()).toBe('p1');
    pane.cycle(1);
    expect(pane.activeTabId()).toBe(opened.tabId);
    expect(events.filter((event) => event.startsWith('focus:'))).toEqual([`focus:${opened.tabId}`, 'focus:p1', `focus:${opened.tabId}`]);
  });

  it('activates and closes a page tab through its page, and Close others and Close all reach the page tabs too', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    const source = pages(['p1', 'p2']);
    browser = source;
    const a = await pane.openFromUser(project.key, 'a.ts');
    const b = await pane.openFromUser(project.key, 'b.ts');
    if (!a.ok || !b.ok) throw new Error('not opened');
    await pane.tabAction('activate', 'p1');
    expect(pane.activeTabId()).toBe('p1');
    await pane.tabAction('copyPath', 'p1');
    expect(events.some((event) => event.startsWith('copy:'))).toBe(false);
    await pane.tabAction('close', 'p1');
    expect(source.closed).toEqual(['p1']);
    await pane.tabAction('closeOthers', a.tabId);
    expect(source.closed).toEqual(['p1', 'p2']);
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual([a.tabId]);
    await expect(pane.tabAction('activate', 'gone')).rejects.toThrow('Unknown tab');
  });

  it('falls back to the file tab activated last when the active page tab leaves', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    const source = pages(['p1']);
    browser = source;
    const a = await pane.openFromUser(project.key, 'a.ts');
    const b = await pane.openFromUser(project.key, 'b.ts');
    if (!a.ok || !b.ok) throw new Error('not opened');
    await pane.tabAction('activate', a.tabId);
    pane.activateBrowserTab('p1', { showPane: true });
    pane.leaveBrowserTab();
    expect(pane.activeTabId()).toBe(a.tabId);
    await pane.tabAction('close', a.tabId);
    expect(pane.activeTabId()).toBe(b.tabId);
    await pane.tabAction('close', b.tabId);
    expect(pane.activeTabId()).toBe('p1');
  });
});

// The window's editor-hosted terminals as TerminalService lists them, each keyed by keys[id] (else by its id) as a relaunch
// keeps it; a close kills them all after one question.
function terminalSource(ids: string[], keys: Readonly<Record<string, string>> = {}): TerminalTabSource & { ids: string[]; activated: string[]; closed: string[][]; reordered: string[][] } {
  const keyOf = (id: string): string => keys[id] ?? `terminal:${id}`;
  const source = {
    ids: [...ids],
    orderKey: (tabId: string) => {
      const id = source.ids.find((candidate) => `terminal:${candidate}` === tabId);
      return id === undefined ? undefined : keyOf(id);
    },
    // TerminalService knows every editor terminal once it restored the saved ones
    orderKeyGone: (key: string) => key.startsWith('terminal:') && !source.ids.some((id) => keyOf(id) === key),
    activated: [] as string[],
    closed: [] as string[][],
    reordered: [] as string[][],
    tabs: (): ShellEditorTab[] => source.ids.map((id) => ({ id: `terminal:${id}`, kind: 'terminal', terminal: { id }, title: id, displayPath: id, dirty: false, readOnly: false, conflict: false })),
    activate: (tabId: string) => {
      source.activated.push(tabId);
    },
    close: async (tabIds: readonly string[]) => {
      source.closed.push([...tabIds]);
      source.ids = source.ids.filter((id) => !tabIds.includes(`terminal:${id}`));
      pane.terminalTabsChanged();
    },
    reorder: (tabIds: readonly string[]) => {
      source.reordered.push([...tabIds]);
      source.ids = tabIds.map((tabId) => tabId.slice('terminal:'.length));
      pane.terminalTabsChanged();
    },
  };
  return source;
}

describe('terminal tabs', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('lists the terminal tabs after the file and page tabs, and republishes them without persisting', async () => {
    write('a.ts', 'a');
    browser = pages(['p1']);
    const source = terminalSource(['term-1', 'term-2']);
    terminalTabs = source;
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    await tick();
    persisted = undefined;
    pane.terminalTabsChanged();
    await tick();
    expect(states.at(-1)!.tabs.map((tab) => [tab.id, tab.kind])).toEqual([[opened.tabId, 'code'], ['p1', 'browser'], ['terminal:term-1', 'terminal'], ['terminal:term-2', 'terminal']]);
    expect(states.at(-1)!.tabs[2]).toMatchObject({ terminal: { id: 'term-1' }, title: 'term-1' });
    expect(persisted).toBeUndefined();
    expect(pane.hasTabs()).toBe(true);
  });

  it('activates a terminal tab through its source, which focuses the terminal, and never sends it the editor\'s focus', async () => {
    write('a.ts', 'a');
    const source = terminalSource(['term-1']);
    terminalTabs = source;
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    events.length = 0;
    await pane.tabAction('activate', 'terminal:term-1');
    expect(pane.activeTabId()).toBe('terminal:term-1');
    expect(pane.activeKind()).toBe('terminal');
    expect(source.activated).toEqual(['terminal:term-1']);
    pane.cycle(1);
    pane.cycle(1);
    expect(events.filter((event) => event.startsWith('focus:'))).toEqual([`focus:${opened.tabId}`]);
    expect(source.activated).toEqual(['terminal:term-1', 'terminal:term-1']);
    // a terminal moved into the editor shows with focus; a command target shown for a palette action without it
    pane.showTerminalTab('terminal:term-1', { focus: false });
    expect(source.activated).toHaveLength(2);
    await pane.tabAction('activate', opened.tabId);
    pane.showTerminalTab('terminal:term-1', { focus: true });
    expect(source.activated).toHaveLength(3);
    expect(events.filter((event) => event === 'showPane')).toHaveLength(2);
    pane.showTerminalTab('terminal:term-9', { focus: true });
    expect(pane.activeTabId()).toBe('terminal:term-1');
  });

  it('places a terminal moved into the editor at the shown index its drop named, clamping an index past the tabs to the last', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    const source = terminalSource(['term-1']);
    terminalTabs = source;
    const a = await pane.openFromUser(project.key, 'a.ts');
    const b = await pane.openFromUser(project.key, 'b.ts');
    if (!a.ok || !b.ok) throw new Error('not opened');
    const shown = (): string[] => pane.state().tabs.map((tab) => tab.id);
    source.ids = ['term-1', 'term-2'];
    pane.terminalTabsChanged();
    pane.showMovedTerminalTab('terminal:term-2', 1);
    expect(shown()).toEqual([a.tabId, 'terminal:term-2', b.tabId, 'terminal:term-1']);
    expect(source.reordered.at(-1)).toEqual(['terminal:term-2', 'terminal:term-1']);
    expect(pane.activeTabId()).toBe('terminal:term-2');
    expect(source.activated.at(-1)).toBe('terminal:term-2');
    source.ids = [...source.ids, 'term-3'];
    pane.terminalTabsChanged();
    pane.showMovedTerminalTab('terminal:term-3', 0);
    expect(shown()).toEqual(['terminal:term-3', a.tabId, 'terminal:term-2', b.tabId, 'terminal:term-1']);
    // a file tab last, so a tab left where the pane first put it (after term-1) is not last
    write('c.ts', 'c');
    const c = await pane.openFromUser(project.key, 'c.ts');
    if (!c.ok) throw new Error('not opened');
    await pane.tabAction('activate', 'terminal:term-3');
    pane.moveTab(c.tabId, 5);
    source.ids = [...source.ids, 'term-4'];
    pane.terminalTabsChanged();
    expect(shown().at(-1)).toBe(c.tabId);
    pane.showMovedTerminalTab('terminal:term-4', 99);
    expect(shown().at(-1)).toBe('terminal:term-4');
    expect(pane.activeTabId()).toBe('terminal:term-4');
  });

  it('places a terminal moved into the editor with no index right of the active tab, as VS Code opens an editor', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    const source = terminalSource(['term-1']);
    terminalTabs = source;
    const a = await pane.openFromUser(project.key, 'a.ts');
    const b = await pane.openFromUser(project.key, 'b.ts');
    if (!a.ok || !b.ok) throw new Error('not opened');
    const shown = (): string[] => pane.state().tabs.map((tab) => tab.id);
    await pane.tabAction('activate', a.tabId);
    source.ids = ['term-1', 'term-2'];
    pane.terminalTabsChanged();
    pane.showMovedTerminalTab('terminal:term-2', undefined);
    expect(shown()).toEqual([a.tabId, 'terminal:term-2', b.tabId, 'terminal:term-1']);
    expect(pane.activeTabId()).toBe('terminal:term-2');
    // the moved tab is active now, so the next goes right of it
    source.ids = [...source.ids, 'term-3'];
    pane.terminalTabsChanged();
    pane.showMovedTerminalTab('terminal:term-3', undefined);
    expect(shown()).toEqual([a.tabId, 'terminal:term-2', 'terminal:term-3', b.tabId, 'terminal:term-1']);
  });

  it('gives way to the file tab activated last when the active terminal tab leaves, and activates one listed into an empty pane', async () => {
    write('a.ts', 'a');
    const source = terminalSource(['term-1']);
    terminalTabs = source;
    pane.terminalTabsChanged();
    expect(pane.activeTabId()).toBe('terminal:term-1');
    expect(source.activated).toEqual([]);
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    await pane.tabAction('activate', 'terminal:term-1');
    source.ids = [];
    pane.terminalTabsChanged();
    expect(pane.activeTabId()).toBe(opened.tabId);
  });

  it('closes a terminal tab through its source, and Close All closes the file and page tabs first, then the terminal tabs at once', async () => {
    write('a.ts', 'a');
    const pageSource = pages(['p1']);
    browser = pageSource;
    const source = terminalSource(['term-1', 'term-2', 'term-3']);
    terminalTabs = source;
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    await pane.tabAction('close', 'terminal:term-3');
    expect(source.closed).toEqual([['terminal:term-3']]);
    await pane.tabAction('copyPath', 'terminal:term-1');
    expect(events.some((event) => event.startsWith('copy:'))).toBe(false);
    await pane.tabAction('closeAll', 'terminal:term-1');
    expect(pageSource.closed).toEqual(['p1']);
    expect(source.closed).toEqual([['terminal:term-3'], ['terminal:term-1', 'terminal:term-2']]);
    expect(pane.state().tabs).toEqual([]);
    expect(pane.hasTabs()).toBe(false);
  });

  it('keeps every terminal tab when a dirty file\'s question is cancelled during Close Others', async () => {
    write('a.ts', 'disk');
    const source = terminalSource(['term-1', 'term-2']);
    terminalTabs = source;
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    answers = [undefined];
    await pane.tabAction('closeOthers', 'terminal:term-2');
    expect(source.closed).toEqual([]);
    answers = [1];
    await pane.tabAction('closeOthers', 'terminal:term-2');
    expect(source.closed).toEqual([['terminal:term-1']]);
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual(['terminal:term-2']);
  });
});

describe('gallery tabs', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('opens one per project, titled Artifacts · <project>, naming its project and authority, focused', async () => {
    const tabId = pane.openArtifactGallery(project.key);
    expect(pane.openArtifactGallery(project.key)).toBe(tabId);
    expect(pane.openArtifactGallery('not-a-project')).toBeUndefined();
    expect(pane.state().tabs).toEqual([{
      id: tabId,
      kind: 'artifactGallery',
      title: 'Artifacts · proj',
      projectKey: project.key,
      displayPath: 'Artifacts · proj',
      dirty: false,
      readOnly: true,
      conflict: false,
      artifactGallery: { projectKey: project.key, projectName: 'proj', authority: 'local' },
    }]);
    expect(events).toContain(`focus:${tabId}`);
    expect(pane.artifactGalleryProject(tabId!)).toBe(project.key);
    expect(pane.artifactGalleries()).toEqual([{ tabId, projectKey: project.key }]);
  });

  it('persists with the layout as its project and restores, dropping one whose project is gone', async () => {
    const tabId = pane.openArtifactGallery(project.key);
    await tick();
    expect(persisted).toEqual({ tabs: [{ kind: 'artifactGallery', projectKey: project.key }], active: 0, recent: [] });
    await pane.tabAction('close', tabId!);
    await pane.restore({ tabs: [{ kind: 'artifactGallery', projectKey: project.key }, { kind: 'artifactGallery', projectKey: 'gone' }], active: 0, recent: [] }, []);
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.projectKey])).toEqual([['artifactGallery', project.key]]);
    expect(paneLog.some((line) => line.includes('dropping a saved artifactGallery tab'))).toBe(true);
  });

  it("closes with its project, when its root leaves the list, and when artifacts turn off; follows its root's new key", async () => {
    pane.openArtifactGallery(project.key);
    expect(pane.closeRoot(project.key, new Map())).toBe(true);
    expect(pane.state().tabs).toEqual([]);

    pane.openArtifactGallery(project.key);
    pane.relocateRoot(project.key, 'moved-key');
    expect(pane.artifactGalleries()).toEqual([{ tabId: expect.any(String), projectKey: 'moved-key' }]);
    pane.rootsChanged();
    expect(pane.state().tabs).toEqual([]);

    pane.openArtifactGallery(project.key);
    pane.closeArtifactGalleries();
    expect(pane.state().tabs).toEqual([]);
  });
});

describe('HTML preview tabs', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const preview = (): ShellEditorTab => pane.state().tabs.find((tab) => tab.kind === 'htmlPreview')!;

  it('opens one preview tab per .html or .htm file, with no document, titled Preview <name>, and tells HtmlPreviews', async () => {
    write('site/index.html', '<p>hi</p>');
    const opened = await pane.openFromUser(project.key, 'site/index.html', { as: 'preview' });
    const again = await pane.openFromUser(project.key, 'site/index.html', { as: 'preview' });
    if (!opened.ok) throw new Error('not opened');
    expect(again).toEqual(opened);
    expect(pane.state().tabs).toEqual([{
      id: opened.tabId,
      kind: 'htmlPreview',
      title: 'Preview index.html',
      projectKey: project.key,
      relativePath: 'site/index.html',
      displayPath: path.join(projectDir, 'site', 'index.html'),
      revealable: true,
      dirty: false,
      readOnly: true,
      conflict: false,
      htmlPreview: { status: 'ready', trusted: false },
    }]);
    expect(previewSync).toEqual({ tabs: [{ tabId: opened.tabId, file: { projectKey: project.key, relativePath: 'site/index.html' } }], active: opened.tabId });
    expect(events).toContain(`focus:${opened.tabId}`);
    expect(documents.all()).toEqual([]);
    write('old.HTM', '<p>old</p>');
    expect(await pane.openFromUser(project.key, 'old.HTM', { as: 'preview' })).toMatchObject({ ok: true });
    expect(pane.state().tabs.map((tab) => tab.title)).toEqual(['Preview index.html', 'Preview old.HTM']);
    expect(await pane.openFromUser('not-a-project', 'index.html', { as: 'preview' })).toEqual({ ok: false, reason: 'outside' });
  });

  it("opens the preview from an HTML code tab's Open Preview, and the code tab from the preview's Open Source", async () => {
    write('index.html', '<p>hi</p>');
    const code = await pane.openFromUser(project.key, 'index.html');
    if (!code.ok) throw new Error('not opened');
    await pane.tabAction('openPreview', code.tabId);
    const previewId = pane.activeTabId()!;
    expect(preview().id).toBe(previewId);
    await pane.tabAction('openPreview', code.tabId);
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['code', 'htmlPreview']);
    await pane.tabAction('activate', previewId);
    await pane.tabAction('openSource', previewId);
    expect(pane.activeTabId()).toBe(code.tabId);
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['code', 'htmlPreview']);
    // a TypeScript file has no HTML preview
    write('a.ts', 'a');
    const ts = await pane.openFromUser(project.key, 'a.ts');
    if (!ts.ok) throw new Error('not opened');
    await pane.tabAction('openPreview', ts.tabId);
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['code', 'code', 'htmlPreview']);
  });

  it("names why the preview's Open Source could not open its file", async () => {
    write('site/index.html', '<p>hi</p>');
    const opened = await pane.openFromUser(project.key, 'site/index.html', { as: 'preview' });
    if (!opened.ok) throw new Error('not opened');
    fs.rmSync(path.join(projectDir, 'site', 'index.html'));
    await pane.tabAction('openSource', opened.tabId);
    expect(errors).toEqual(['Damocles could not open index.html: It is no longer there.']);
    expect(warnings).toEqual([]);
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['htmlPreview']);
  });

  it("flags a design's screen and sends its Open Preview to the design's own preview, never an HTML preview tab", async () => {
    const screen = fs.realpathSync.native(write('screens/S1-home.html', '<p>hi</p>'));
    write('other.html', '<p>other</p>');
    designScreenPaths = [screen];
    const code = await pane.openFromUser(project.key, 'screens/S1-home.html');
    const other = await pane.openFromUser(project.key, 'other.html');
    if (!code.ok || !other.ok) throw new Error('not opened');
    expect(pane.state().tabs.map((tab) => [tab.title, tab.designScreen])).toEqual([['S1-home.html', true], ['other.html', undefined]]);
    await pane.tabAction('openPreview', code.tabId);
    expect(events).toContain(`designPreview:${screen}`);
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['code', 'code']);
  });

  it("copies the preview's path and relative path, reveals and mentions its file, and closes it", async () => {
    write('site/index.html', '<p>hi</p>');
    const opened = await pane.openFromUser(project.key, 'site/index.html', { as: 'preview' });
    if (!opened.ok) throw new Error('not opened');
    await pane.tabAction('copyPath', opened.tabId);
    await pane.tabAction('copyRelativePath', opened.tabId);
    await pane.tabAction('revealInExplorer', opened.tabId);
    await pane.mention(opened.tabId);
    expect(events).toEqual(expect.arrayContaining([
      `copy:${path.join(projectDir, 'site', 'index.html')}`,
      `copy:${path.join('site', 'index.html')}`,
      `reveal:${path.join(projectDir, 'site', 'index.html')}`,
      `mention:${JSON.stringify({ projectKey: project.key, relativePath: 'site/index.html' })}`,
    ]));
    await pane.tabAction('close', opened.tabId);
    expect(pane.state().tabs).toEqual([]);
    expect(previewSync).toEqual({ tabs: [], active: null });
    expect(asked).toEqual([]);
  });

  it('persists a preview as its file and restores it, dropping one whose project is gone', async () => {
    write('index.html', '<p>hi</p>');
    const opened = await pane.openFromUser(project.key, 'index.html', { as: 'preview' });
    if (!opened.ok) throw new Error('not opened');
    await tick();
    expect(persisted).toEqual({ tabs: [{ kind: 'htmlPreview', file: { projectKey: project.key, relativePath: 'index.html' } }], active: 0, recent: [] });
    await pane.tabAction('close', opened.tabId);
    await pane.restore({ tabs: [{ kind: 'htmlPreview', file: { projectKey: project.key, relativePath: 'index.html' } }, { kind: 'htmlPreview', file: { projectKey: 'gone', relativePath: 'x.html' } }], active: 0, recent: [] }, []);
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.relativePath])).toEqual([['htmlPreview', 'index.html']]);
    expect(pane.activeTabId()).toBe(preview().id);
    expect(paneLog.some((line) => line.includes('dropping a saved htmlPreview tab'))).toBe(true);
  });

  it('follows a Files rename of its file or folder, and closes with its worktree root', async () => {
    write('site/index.html', '<p>hi</p>');
    const opened = await pane.openFromUser(project.key, 'site/index.html', { as: 'preview' });
    if (!opened.ok) throw new Error('not opened');
    await renamed('site', 'web');
    expect(preview()).toMatchObject({ id: opened.tabId, relativePath: 'web/index.html', title: 'Preview index.html' });
    expect(previewSync?.tabs).toEqual([{ tabId: opened.tabId, file: { projectKey: project.key, relativePath: 'web/index.html' } }]);
    expect(pane.closeRoot(project.key, new Map())).toBe(true);
    expect(pane.state().tabs).toEqual([]);
  });

  it('answers hasProjectTab for a preview tab added since the last publish, before HtmlPreviews knows it', async () => {
    write('index.html', '<p>hi</p>');
    const opened = await pane.openFromUser(project.key, 'index.html', { as: 'preview' });
    if (!opened.ok) throw new Error('not opened');
    // the publish that tells HtmlPreviews waits for the next turn
    expect(previewSync).toBeUndefined();
    expect(pane.hasProjectTab((key) => key === project.key)).toBe(true);
    expect(pane.hasProjectTab((key) => key !== project.key)).toBe(false);
  });

  it("opens the preview from an HTML code tab whose host is not connected, which holds the offline placeholder", async () => {
    const remote: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    roots = [remote];
    loopbackUp = false;
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: remote.key, relativePath: 'site/index.html' } }], active: 0, recent: [] }, []);
    const code = pane.state().tabs[0]!;
    expect(documents.content(code.documentId!)).toMatchObject({ kind: 'offline' });
    await pane.tabAction('openPreview', code.id);
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.relativePath])).toEqual([['code', 'site/index.html'], ['htmlPreview', 'site/index.html']]);
    expect(pane.activeTabId()).toBe(preview().id);
  });

  it('opens no preview of an HTML file the preview would not serve, one in a dot folder among them', async () => {
    write('docs/.vitepress/dist/index.html', '<p>hi</p>');
    expect(await pane.openFromUser(project.key, 'docs/.vitepress/dist/index.html', { as: 'preview' })).toEqual({ ok: false, reason: 'outside' });
    const code = await pane.openFromUser(project.key, 'docs/.vitepress/dist/index.html');
    if (!code.ok) throw new Error('not opened');
    await pane.tabAction('openPreview', code.tabId);
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['code']);
    expect(pane.activeTabId()).toBe(code.tabId);
  });

  it('closes a preview once its root leaves the roots, and opens one again once the project is back', async () => {
    write('index.html', '<p>hi</p>');
    write('a.ts', 'a');
    const code = await pane.openFromUser(project.key, 'a.ts');
    const opened = await pane.openFromUser(project.key, 'index.html', { as: 'preview' });
    if (!code.ok || !opened.ok) throw new Error('not opened');
    pane.rootsChanged();
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual([code.tabId, opened.tabId]);
    roots = [];
    pane.rootsChanged();
    // HtmlPreviews hears of the close before any publish, as a trust recompute follows in the same change
    expect(previewSync).toEqual({ tabs: [], active: code.tabId });
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual([code.tabId]);
    expect(pane.activeTabId()).toBe(code.tabId);
    await tick();
    expect(persisted?.tabs).toEqual([{ kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' } }]);
    roots = [project];
    pane.rootsChanged();
    const again = await pane.openFromUser(project.key, 'index.html', { as: 'preview' });
    if (!again.ok) throw new Error('not opened');
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.relativePath])).toEqual([['code', 'a.ts'], ['htmlPreview', 'index.html']]);
  });

  it("focuses the page of the active preview or page tab, and of no other tab", async () => {
    write('index.html', '<p>hi</p>');
    write('a.ts', 'a');
    const source = pages(['p1']);
    browser = source;
    const opened = await pane.openFromUser(project.key, 'index.html', { as: 'preview' });
    const code = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok || !code.ok) throw new Error('not opened');
    pane.state();
    expect([pane.focusPage(opened.tabId), pane.focusPage(code.tabId), pane.focusPage('p1'), pane.focusPage('no-such-tab')]).toEqual([false, false, false, false]);
    await pane.tabAction('activate', opened.tabId);
    pane.state();
    expect(pane.focusPage(opened.tabId)).toBe(true);
    pane.activateBrowserTab('p1', { showPane: true });
    expect(pane.focusPage('p1')).toBe(true);
    expect(events.filter((event) => event.startsWith('focusPage:'))).toEqual([`focusPage:${opened.tabId}`]);
    expect(source.focused).toEqual(['p1']);
  });

  it('leaves terminal tabs as they are beside a preview tab', async () => {
    write('index.html', '<p>hi</p>');
    const source = terminalSource(['term-1']);
    terminalTabs = source;
    const opened = await pane.openFromUser(project.key, 'index.html', { as: 'preview' });
    if (!opened.ok) throw new Error('not opened');
    pane.terminalTabsChanged();
    expect(pane.state().tabs.map((tab) => [tab.id, tab.kind])).toEqual([[opened.tabId, 'htmlPreview'], ['terminal:term-1', 'terminal']]);
    await pane.tabAction('activate', 'terminal:term-1');
    expect(source.activated).toEqual(['terminal:term-1']);
    pane.state();
    expect(previewSync?.active).toBe('terminal:term-1');
    await pane.tabAction('closeOthers', 'terminal:term-1');
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual(['terminal:term-1']);
    expect(source.closed).toEqual([]);
  });
});

describe('Search Editor tabs', () => {
  const config = { query: 'needle', isRegex: false, matchCase: false, wholeWord: false, include: '', exclude: '', useExcludeSettingsAndIgnoreFiles: true, onlyOpenEditors: false, contextLines: 1, showIncludesExcludes: false };

  it('shows a Search Editor with VS Code\'s title, its config and project, dirty only after an edit while untitled', async () => {
    const document = documents.openSearchEditor(project.key, config, '', { dirty: false });
    pane.showSearchEditor(document, { focus: false });
    await new Promise((resolve) => setImmediate(resolve));
    const tab = pane.state().tabs.at(-1)!;
    expect(tab).toMatchObject({ kind: 'searchEditor', title: 'Search: needle', projectKey: project.key, dirty: false, searchEditor: { config, running: false, untitled: true } });
    documents.setSearchEditorResults(document.id, '1 result - 1 file\n');
    expect(pane.state().tabs.at(-1)!.dirty).toBe(false);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'edited', overReload: false });
    expect(pane.state().tabs.at(-1)!.dirty).toBe(true);
    documents.setSearchEditorConfig(document.id, { ...config, query: 'a much longer query' });
    expect(pane.state().tabs.at(-1)!.title).toBe('Search: a much lo...');
    expect(pane.state().tabs.at(-1)!.displayPath).toBe('a much longer query.code-search');
    expect(pane.formatTarget(document.id)).toBeUndefined();
  });

  it('keeps an untitled Search Editor by its header and its dirty backup, a saved one by its file, and restores both', async () => {
    write('q.code-search', '# Query: saved\n\n1 result - 1 file\n');
    const untitled = documents.openSearchEditor(project.key, config, '', { dirty: false });
    pane.showSearchEditor(untitled, { focus: false });
    await pane.openFromUser(project.key, 'q.code-search');
    await new Promise((resolve) => setImmediate(resolve));
    expect(persisted?.tabs).toEqual([
      { kind: 'searchEditor', projectKey: project.key, config },
      { kind: 'searchEditor', file: { projectKey: project.key, relativePath: 'q.code-search' } },
    ]);
    const saved = persisted!;
    pane.dispose();
    pane = new EditorPane(paneDeps);
    await pane.restore(saved, [
      { backupId: '3f8fad5b-d9cb-469f-a165-70867728950e', name: 'x', languageId: 'search-result', encoding: 'utf8', bom: false, eol: '\n', text: '# Query: backed\n\nbody', target: { kind: 'searchEditor', projectKey: 'gone' } },
    ]);
    const tabs = pane.state().tabs.filter((tab) => tab.kind === 'searchEditor');
    expect(tabs.map((tab) => [tab.title, tab.searchEditor?.config.query, tab.searchEditor?.message?.kind, tab.projectKey])).toEqual([
      ['Search: needle', 'needle', 'stale', project.key],
      ['Search: q', 'saved', undefined, project.key],
      ['Search: backed', 'backed', undefined, undefined],
    ]);
  });
});

describe('a chat worktree root whose project moved', () => {
  it('names the new root key on its tabs, unsaved text, saved layout and recent files, keeping each tab and document, and a second call changes nothing', async () => {
    const oldRoot = rootKey({ projectKey: project.key, worktreeId: 'abcd1234' });
    const newRoot = rootKey({ projectKey: folderKey(path.join(root, 'moved')), worktreeId: 'abcd1234' });
    // the worktree's folder stays where it is: only its root key changes with its project's
    roots = [project, { key: oldRoot, fsPath: projectDir, name: 'proj' }];
    write('b.ts', 'worktree copy');
    write('a.ts', 'project copy');
    const inWorktree = await pane.openFromUser(oldRoot, 'b.ts');
    const inProject = await pane.openFromUser(project.key, 'a.ts');
    if (!inWorktree.ok || !inProject.ok) throw new Error('not opened');
    const document = textOf(inWorktree.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'unsaved', overReload: false });
    roots = [project, { key: newRoot, fsPath: projectDir, name: 'proj' }];

    pane.relocateRoot(oldRoot, newRoot);
    await new Promise((resolve) => setImmediate(resolve));
    expect(pane.state().tabs.map((tab) => [tab.id, tab.projectKey, tab.relativePath, tab.dirty])).toEqual([
      [inWorktree.tabId, newRoot, 'b.ts', true],
      [inProject.tabId, project.key, 'a.ts', false],
    ]);
    expect(textOf(inWorktree.tabId)).toBe(document);
    expect(document.text).toBe('unsaved');
    expect(persisted?.tabs.map((tab) => ('file' in tab ? tab.file.projectKey : undefined))).toEqual([newRoot, project.key]);
    expect(pane.recentFiles()).toEqual([{ projectKey: project.key, relativePath: 'a.ts' }, { projectKey: newRoot, relativePath: 'b.ts' }]);
    expect(pane.closeRoot(oldRoot, new Map())).toBe(true);
    expect(pane.state().tabs).toHaveLength(2);

    const saved = persisted;
    states.length = 0;
    pane.relocateRoot(oldRoot, newRoot);
    await new Promise((resolve) => setImmediate(resolve));
    expect(states).toEqual([]);
    expect(persisted).toBe(saved);
  });
});

describe('Files renames and deletes', () => {
  it('retargets each tab at or under a renamed path in place, keeping its id, order, active tab, buffer, layout and recent files, without focus', async () => {
    write('src/notes.txt', 'one');
    write('src/b.ts', 'b');
    write('README.md', '# r');
    const notes = await pane.openFromUser(project.key, 'src/notes.txt');
    const preview = await pane.openFromUser(project.key, 'README.md', { as: 'preview' });
    const other = await pane.openFromUser(project.key, 'src/b.ts');
    if (!notes.ok || !preview.ok || !other.ok) throw new Error('not opened');
    pane.edit(textOf(notes.tabId).id, { version: 1, seq: 1, text: 'one, edited', overReload: false });
    await pane.tabAction('activate', notes.tabId);
    const before = pane.state().tabs.map((tab) => tab.id);
    events.length = 0;

    await renamed('src', 'lib');
    await new Promise((resolve) => setImmediate(resolve));
    const state = pane.state();
    expect(state.tabs.map((tab) => tab.id)).toEqual(before);
    expect(state.activeTabId).toBe(notes.tabId);
    expect(state.tabs.map((tab) => [tab.title, tab.relativePath, tab.dirty])).toEqual([
      ['notes.txt', 'lib/notes.txt', true],
      ['README.md', 'README.md', false],
      ['b.ts', 'lib/b.ts', false],
    ]);
    expect(textOf(notes.tabId).text).toBe('one, edited');
    expect(events.filter((event) => event.startsWith('focus:'))).toEqual([]);
    expect(persisted?.tabs.map((tab) => ('file' in tab ? tab.file.relativePath : undefined))).toEqual(['lib/notes.txt', 'README.md', 'lib/b.ts']);
    expect(pane.recentFiles().map((file) => file.relativePath)).toEqual(['lib/b.ts', 'README.md', 'lib/notes.txt']);

    await renamed('lib/notes.txt', 'lib/renamed.ts');
    expect(pane.state().tabs[0]).toMatchObject({ id: notes.tabId, title: 'renamed.ts', relativePath: 'lib/renamed.ts', dirty: true });
    expect(pane.state().documents[textOf(notes.tabId).id]).toEqual({ name: 'renamed.ts', path: path.join(projectDir, 'lib', 'renamed.ts'), languageId: 'typescript' });
  });

  it('keeps one tab, renamed, for a New File renamed while its open is still in flight, and a click on the new name shows that tab', async () => {
    const fresh = write('fresh.ts', '');
    const original = fs.promises.stat.bind(fs.promises);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let holding = true;
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (file, options) => {
      if (holding && String(file) === fresh) {
        holding = false;
        await held;
      }
      return original(file, options as never) as never;
    });
    const opening = pane.openFromUser(project.key, 'fresh.ts');
    await waitUntil(() => !holding);
    const renaming = renamed('fresh.ts', 'renamed.ts');
    release();
    const opened = await opening;
    await renaming;
    const again = await pane.openFromUser(project.key, 'renamed.ts');
    if (!opened.ok || !again.ok) throw new Error('not opened');
    expect(again.tabId).toBe(opened.tabId);
    expect(pane.state().tabs.map((tab) => [tab.title, tab.relativePath, tab.deleted])).toEqual([['renamed.ts', 'renamed.ts', undefined]]);
  });

  it('marks a deleted file\'s tab deleted and clean, closes it without asking, and clears the mark once the file is back', async () => {
    const file = write('src/a.ts', 'a');
    const opened = await pane.openFromUser(project.key, 'src/a.ts');
    if (!opened.ok) throw new Error('not opened');
    const watcher = platform.fileWatchers.watcher(path.dirname(file), '*');
    fs.rmSync(file);
    watcher.fireDelete(file);
    await waitUntil(() => pane.state().tabs[0]?.deleted === true);
    expect(pane.state().tabs[0]).toMatchObject({ deleted: true, dirty: false });
    fs.writeFileSync(file, 'a');
    watcher.fireCreate(file);
    await waitUntil(() => pane.state().tabs[0]?.deleted === undefined);
    fs.rmSync(file);
    watcher.fireDelete(file);
    await waitUntil(() => pane.state().tabs[0]?.deleted === true);
    await pane.tabAction('close', opened.tabId);
    expect(asked).toEqual([]);
    expect(pane.state().tabs).toEqual([]);
  });

  it('titles every diff tab after its file\'s current name and path through a Files rename, keeping a snapshot side\'s text', async () => {
    const file = write('src/app.ts', 'disk');
    const titled = (label: string) => (name: string): string => `${name} (${label})`;
    await pane.showDiff(titled('At checkpoint ↔ Current'), file, { name: 'x-app.ts', content: 'before' }, { path: file }, { focus: false });
    await pane.showDiff(titled('Current ↔ Proposed'), file, { name: 'p-original-app.ts', content: 'disk' }, { name: 'p-proposed-app.ts', content: 'proposed' }, { focus: false });
    pane.openReplacePreview({ projectKey: project.key, relativePath: 'src/app.ts' }, 'disk', 'replaced');
    const opened = await pane.openFromUser(project.key, 'src/app.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, 'theirs');
    await pane.save(document.id, document.version, 'mine', false);
    await pane.conflict(document.id, 'compare');
    const diffs = (): ShellEditorTab[] => pane.state().tabs.filter((tab) => tab.kind === 'diff');
    expect(diffs().map((tab) => tab.title)).toEqual(['app.ts (At checkpoint ↔ Current)', 'app.ts (Current ↔ Proposed)', 'app.ts ↔ app.ts (Replace Preview)', 'app.ts (On disk ↔ Yours)']);

    const renamed = path.join(projectDir, 'src', 'main.ts');
    await pane.fileRenamed(project.key, 'src/app.ts', async () => {
      fs.renameSync(file, renamed);
      return { ok: true, relativePath: 'src/main.ts' };
    });
    expect(diffs().map((tab) => [tab.title, tab.relativePath, tab.displayPath])).toEqual([
      ['main.ts (At checkpoint ↔ Current)', 'src/main.ts', renamed],
      ['main.ts (Current ↔ Proposed)', 'src/main.ts', renamed],
      ['main.ts ↔ main.ts (Replace Preview)', 'src/main.ts', renamed],
      ['main.ts (On disk ↔ Yours)', 'src/main.ts', renamed],
    ]);
    // A snapshot side keeps the text it was given.
    expect((documents.get(diffs()[0]!.diff!.originalId) as TextDocument).text).toBe('before');
    expect((documents.get(diffs()[1]!.diff!.modifiedId) as TextDocument).text).toBe('proposed');

    // The file's next replace preview takes over the moved one's tab.
    pane.openReplacePreview({ projectKey: project.key, relativePath: 'src/main.ts' }, 'theirs', 'again');
    await new Promise((resolve) => setImmediate(resolve));
    expect(diffs().map((tab) => tab.title)).toEqual(['main.ts (At checkpoint ↔ Current)', 'main.ts (Current ↔ Proposed)', 'main.ts (On disk ↔ Yours)', 'main.ts ↔ main.ts (Replace Preview)']);
  });

  it('names the conflict compare tab after its file, and Revert or Overwrite closes it and shows the file\'s tab with focus', async () => {
    const file = write('src/app.ts', 'disk');
    const opened = await pane.openFromUser(project.key, 'src/app.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
    fs.writeFileSync(file, 'theirs');
    expect(await pane.save(document.id, document.version, 'mine', false)).toEqual({ ok: false, reason: 'conflict' });
    await pane.conflict(document.id, 'compare');
    const compare = pane.state().tabs.find((tab) => tab.kind === 'diff')!;
    expect(compare).toMatchObject({ title: 'app.ts (On disk ↔ Yours)', conflict: true, diff: { conflictCompare: true } });
    expect(pane.state().activeTabId).toBe(compare.id);

    events.length = 0;
    expect(await pane.conflict(document.id, 'revert')).toEqual({ ok: true });
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual([opened.tabId]);
    expect(pane.state().activeTabId).toBe(opened.tabId);
    expect(events).toContain(`focus:${opened.tabId}`);
    expect(document.text).toBe('theirs');

    // Overwrite from the compare tab, with the file's own tab closed: the file reopens in a tab of its own.
    pane.edit(document.id, { version: document.version, seq: 2, text: 'mine again', overReload: false });
    fs.writeFileSync(file, 'theirs again');
    await pane.save(document.id, document.version, 'mine again', false);
    await pane.conflict(document.id, 'compare');
    await pane.tabAction('close', opened.tabId);
    answers.push(0);
    expect(await pane.conflict(document.id, 'overwrite')).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine again');
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, tab.title])).toEqual([['code', 'app.ts']]);
    expect(pane.state().activeTabId).toBe(tabs[0]!.id);
  });

  it('answers Compare on a settings file whose read is refused with the refusal\'s text, opening no tab', async () => {
    fs.writeFileSync(path.join(root, 'settings.json'), '{}');
    await pane.openSettingsFile('user');
    const document = textOf(pane.state().tabs[0]!.id);
    const refusal = new LocalizedError({ message: '{0} links to a network share or WSL path, so Damocles does not read it.', args: ['settings.json'] });
    vi.spyOn(documents, 'diskText').mockRejectedValue(refusal);
    const before = pane.state().tabs.map((tab) => tab.id);
    expect(await pane.conflict(document.id, 'compare')).toEqual({ ok: false, reason: 'failed', message: 'settings.json links to a network share or WSL path, so Damocles does not read it.' });
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual(before);
  });
});

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
}

describe('source control tab actions', () => {
  it('lists unsaved files on disk and saves the ones asked for, with the shell\'s last edits', async () => {
    const file = write('a.ts', 'disk');
    write('b.ts', 'clean');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    await pane.openFromUser(project.key, 'b.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'saved', overReload: false });
    const dirty = await pane.dirtyFiles();
    expect(dirty).toEqual([{ documentId: document.id, path: file }]);
    expect(await pane.saveDocuments([document.id])).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('saved');
    expect(await pane.dirtyFiles()).toEqual([]);
  });

  it('opens files without taking the active tab, closes only clean text tabs of unchanged files, and closes source control\'s diffs of one repository', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    write('c.ts', 'c');
    const active = await pane.openFromUser(project.key, 'a.ts');
    if (!active.ok) throw new Error('not opened');
    await new Promise((resolve) => setImmediate(resolve));
    const pushed = states.length;
    await pane.openInBackground([{ path: path.join(projectDir, 'b.ts') }, { file: { projectKey: project.key, relativePath: 'c.ts' } }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(states.length - pushed).toBe(1);
    expect(pane.state().tabs.map((tab) => tab.relativePath)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(pane.activeTabId()).toBe(active.tabId);

    await pane.showDiff((name) => `${name} (Working Tree)`, path.join(projectDir, 'b.ts'), { name: 'b.ts', content: 'old' }, { path: path.join(projectDir, 'b.ts') }, { focus: false, scm: { repoId: 'repo-1' } });
    await pane.showDiff((name) => `${name} (Other)`, path.join(projectDir, 'c.ts'), { name: 'c.ts', content: 'old' }, { path: path.join(projectDir, 'c.ts') }, { focus: false });
    await pane.closeScmDiffs('repo-2');
    expect(pane.state().tabs.filter((tab) => tab.kind === 'diff')).toHaveLength(2);
    await pane.closeScmDiffs('repo-1');
    expect(pane.state().tabs.filter((tab) => tab.kind === 'diff').map((tab) => tab.title)).toEqual(['c.ts (Other)']);

    const c = pane.state().tabs.find((tab) => tab.relativePath === 'c.ts' && tab.kind === 'code')!;
    const cText = textOf(c.id);
    pane.edit(cText.id, { version: cText.version, seq: 1, text: 'unsaved', overReload: false });
    await pane.closeUnmodified((location) => folderKey(location.path) === folderKey(path.join(projectDir, 'b.ts')));
    expect(pane.state().tabs.map((tab) => `${tab.kind} ${tab.relativePath}`).sort()).toEqual(['code b.ts', 'code c.ts', 'diff c.ts']);
    expect(asked).toEqual([]);
  });

  it('pushes a changes tab updated in place while it is active, and closes a repository\'s changes tabs without asking', async () => {
    const entry = { path: 'a.ts', status: 'MODIFIED' as const, letter: 'M' as const, tone: 'modified' as const, strike: false };
    const changes = { repoId: 'repo-1', source: { kind: 'workingTree' as const }, entries: [entry] };
    const tabId = pane.showChanges({ title: 'proj: Changes', changes }, { focus: true });
    pane.showChanges({ title: 'proj: Changes', changes: { repoId: 'repo-2', source: { kind: 'index' as const }, entries: [] } }, { focus: false });
    pane.showChanges({ title: 'proj: Changes', changes: { ...changes, entries: [] } }, { focus: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(pane.activeTabId()).toBe(tabId);
    const shown = (): ShellEditorTab | undefined => states.at(-1)!.tabs.find((tab) => tab.id === tabId);
    expect(shown()?.changes?.entries).toEqual([]);
    pane.showChanges({ title: 'proj: Changes', changes }, { focus: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(shown()?.changes?.entries).toEqual([entry]);

    await pane.closeChanges('repo-1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(states.at(-1)!.tabs.map((tab) => tab.changes?.repoId)).toEqual(['repo-2']);
    expect(asked).toEqual([]);
  });

  it('closes a gone repository\'s job log tabs, and names a GitHub job by its workflow', async () => {
    const gone = pane.showJobLog({ repoId: 'repo-1', jobId: 9203, jobName: 'unit', pipelineNumber: 4312, state: 'running' }, { focus: false })!;
    pane.showJobLog({ repoId: 'repo-2', jobId: 9401, jobName: 'test', workflow: 'CI', state: 'passed' }, { focus: false });
    let closed = false;
    void pane.whenClosed(gone).then(() => (closed = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(states.at(-1)!.tabs.filter((tab) => tab.jobLog).map((tab) => tab.displayPath)).toEqual(['unit #4312', 'CI / test']);
    await pane.closeChanges('repo-1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(states.at(-1)!.tabs.filter((tab) => tab.jobLog).map((tab) => tab.jobLog!.repoId)).toEqual(['repo-2']);
    expect(closed).toBe(true);
    expect(asked).toEqual([]);
  });

  it('closes a gone repository\'s diff tabs, turns one with unsaved edits into its file\'s tab in place, and leaves other tabs alone', async () => {
    write('clean.ts', 'clean');
    write('dirty.ts', 'disk');
    write('shown.ts', 'disk');
    write('other.ts', 'other');
    const diff = (name: string, repoId: string) => pane.showDiff((file) => `${file} (Working Tree)`, path.join(projectDir, name), { name, content: 'old' }, { path: path.join(projectDir, name) }, { focus: false, scm: { repoId } });
    const plain = await pane.openFromUser(project.key, 'other.ts');
    if (!plain.ok) throw new Error('not opened');
    await diff('clean.ts', 'repo-1');
    await diff('dirty.ts', 'repo-1');
    const ownTab = await pane.openFromUser(project.key, 'shown.ts');
    if (!ownTab.ok) throw new Error('not opened');
    await diff('shown.ts', 'repo-1');
    await diff('other.ts', 'repo-2');
    await pane.showDiff((file) => `${file} (Compare)`, path.join(projectDir, 'clean.ts'), { name: 'clean.ts', content: 'x' }, { path: path.join(projectDir, 'clean.ts') }, { focus: false });
    const tabs = pane.state().tabs;
    const diffOf = (title: string): ShellEditorTab => tabs.find((tab) => tab.title === title)!;
    const dirtyDiff = diffOf('dirty.ts (Working Tree)');
    const shownDiff = diffOf('shown.ts (Working Tree)');
    const edit = (tab: ShellEditorTab, text: string): void => {
      const document = documents.get(tab.diff!.modifiedId) as TextDocument;
      pane.edit(document.id, { version: document.version, seq: 1, text, overReload: false });
    };
    edit(dirtyDiff, 'unsaved edit');
    edit(shownDiff, 'edited beside its tab');
    await pane.tabAction('activate', dirtyDiff.id);
    const order = tabs.map((tab) => tab.id);

    await pane.closeChanges('repo-1');
    await new Promise((resolve) => setImmediate(resolve));
    const after = pane.state().tabs;
    expect(after.map((tab) => `${tab.kind} ${tab.title}`)).toEqual(['code other.ts', 'code dirty.ts', 'code shown.ts', 'diff other.ts (Working Tree)', 'diff clean.ts (Compare)']);
    const replaced = after[1]!;
    expect(replaced.id).not.toBe(dirtyDiff.id);
    expect(replaced.documentId).toBe(dirtyDiff.diff!.modifiedId);
    expect(replaced.dirty).toBe(true);
    expect((documents.get(replaced.documentId!) as TextDocument).text).toBe('unsaved edit');
    expect(pane.activeTabId()).toBe(replaced.id);
    expect(documents.get(dirtyDiff.diff!.originalId)).toBeUndefined();
    expect((documents.get(shownDiff.diff!.modifiedId) as TextDocument).text).toBe('edited beside its tab');
    expect(after.find((tab) => tab.id === ownTab.tabId)!.dirty).toBe(true);
    expect(after.filter((tab) => order.includes(tab.id)).map((tab) => tab.id)).toEqual([plain.tabId, ownTab.tabId, order.at(-2), order.at(-1)]);
    expect(asked).toEqual([]);
  });

  it('carries a side the editor does not show as text as a placeholder kind, offering to open only the file on disk', async () => {
    const binary = path.join(projectDir, 'blob.bin');
    fs.writeFileSync(binary, Buffer.from([0x00, 0x01, 0x02, 0x03]));
    write('a.ts', 'text');
    await pane.showDiff((name) => `${name} (Index)`, path.join(projectDir, 'a.ts'), { name: 'a.ts', notDisplayed: 'tooLarge' }, { path: path.join(projectDir, 'a.ts') }, { focus: false });
    await pane.showDiff((name) => `${name} (Working Tree)`, binary, { name: 'blob.bin', notDisplayed: 'binary', bytes: 4 }, { path: binary }, { focus: false });
    await pane.showDiff((name) => `${name} (Index)`, path.join(projectDir, 'a.ts'), { name: 'a.ts', content: 'old' }, { name: 'a.ts', notDisplayed: 'missing' }, { focus: false });
    await pane.showDiff((name) => `${name} (Working Tree)`, path.join(projectDir, 'a.ts'), { name: 'a.ts', content: 'old' }, { path: path.join(projectDir, 'a.ts') }, { focus: false });
    const diffs = pane.state().tabs.filter((tab) => tab.kind === 'diff');
    expect(diffs.map((tab) => tab.diff!.sides)).toEqual([
      { original: { kind: 'notDisplayed', reason: 'tooLarge', openable: false }, modified: { kind: 'text' } },
      { original: { kind: 'notDisplayed', reason: 'binary', bytes: 4, openable: false }, modified: { kind: 'notDisplayed', reason: 'binary', bytes: 4, openable: true } },
      { original: { kind: 'text' }, modified: { kind: 'notDisplayed', reason: 'missing', openable: false } },
      undefined,
    ]);
    expect(pane.content(diffs[0]!.diff!.originalId)).toEqual({ kind: 'notDisplayed', documentId: diffs[0]!.diff!.originalId, reason: 'tooLarge' });

    await pane.tabAction('openFile', diffs[1]!.id);
    expect(pane.state().tabs.find((tab) => tab.id === pane.activeTabId())).toMatchObject({ kind: 'notDisplayed', relativePath: 'blob.bin' });
    pane.openPlaceholder('logo.png (Deleted)', { name: 'logo.png', notDisplayed: 'binary', bytes: 8 }, true);
    const placeholder = pane.state().tabs.find((tab) => tab.id === pane.activeTabId())!;
    expect(placeholder).toMatchObject({ kind: 'notDisplayed', title: 'logo.png (Deleted)', readOnly: true });
    expect(pane.state().documents[placeholder.documentId!]).toEqual({ name: 'logo.png (Deleted)' });
  });

  it('closes the active tab of the file named, leaving a dirty one open when asked for clean tabs only', async () => {
    write('a.ts', 'a');
    const opened = await pane.openFromUser(project.key, 'a.ts');
    if (!opened.ok) throw new Error('not opened');
    const document = textOf(opened.tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text: 'edited', overReload: false });
    const file = { projectKey: project.key, relativePath: 'a.ts' };
    await pane.closeActive(file, { cleanOnly: true });
    expect(pane.state().tabs).toHaveLength(1);
    // another file, by its project place or by a path, leaves the active tab alone
    await pane.closeActive({ projectKey: project.key, relativePath: 'b.ts' }, { cleanOnly: false });
    await pane.closeActive({ path: path.join(projectDir, 'b.ts') }, { cleanOnly: false });
    expect(pane.state().tabs).toHaveLength(1);
    answers = [1];
    await pane.closeActive(file, { cleanOnly: false });
    expect(pane.state().tabs).toHaveLength(0);
  });
});

describe('hiding the pane with its last tab', () => {
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it('hides the pane when the last file tab closes, and not before', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    const a = await pane.openFromUser(project.key, 'a.ts');
    const b = await pane.openFromUser(project.key, 'b.ts');
    if (!a.ok || !b.ok) throw new Error('not opened');
    await pane.tabAction('close', a.tabId);
    await settled();
    expect(events).not.toContain('hidePane');
    await pane.tabAction('close', b.tabId);
    await settled();
    expect(events.filter((event) => event === 'hidePane')).toHaveLength(1);
  });

  it('keeps the pane while a page tab is left, and hides it when the page tabs go for any reason (a close, a chat switch, the browser turned off)', async () => {
    write('a.ts', 'a');
    const source = pages(['p1']);
    browser = source;
    const a = await pane.openFromUser(project.key, 'a.ts');
    if (!a.ok) throw new Error('not opened');
    await pane.tabAction('close', a.tabId);
    await settled();
    expect(events).not.toContain('hidePane');
    source.ids = [];
    pane.browserTabsChanged();
    await settled();
    expect(events.filter((event) => event === 'hidePane')).toHaveLength(1);
  });

  it('a switch whose layout decided never auto-hides the pane, and closing the last tab inside a chat still does', async () => {
    const source = pages(['p1']);
    browser = source;
    const hides = (): number => events.filter((event) => event === 'hidePane').length;
    pane.chatSelected('a', { layoutDecided: false });
    await settled();
    source.ids = [];
    pane.chatSelected('b', { layoutDecided: true });
    await settled();
    expect(hides()).toBe(0);
    source.ids = ['p2'];
    pane.browserTabsChanged();
    await settled();
    source.ids = [];
    pane.browserTabsChanged();
    await settled();
    expect(hides()).toBe(1);
    // a switch with no saved layout hides the pane its tabs leave, as before
    source.ids = ['p3'];
    pane.browserTabsChanged();
    await settled();
    source.ids = [];
    pane.chatSelected('c', { layoutDecided: false });
    await settled();
    expect(hides()).toBe(2);
  });

  it('leaves a pane the user showed with no tabs alone', async () => {
    browser = pages([]);
    pane.browserTabsChanged();
    await settled();
    pane.browserTabsChanged();
    await settled();
    expect(events).not.toContain('hidePane');
  });

  it('hides the pane when a worktree delete closes its last tabs', async () => {
    write('a.ts', 'a');
    const a = await pane.openFromUser(project.key, 'a.ts');
    if (!a.ok) throw new Error('not opened');
    await settled();
    expect(pane.closeRoot(project.key, new Map())).toBe(true);
    await settled();
    expect(events).toContain('hidePane');
  });

  it('keeps the pane when a replace preview takes over the only tab', async () => {
    write('src/app.ts', 'disk');
    pane.openReplacePreview({ projectKey: project.key, relativePath: 'src/app.ts' }, 'disk', 'replaced');
    await settled();
    pane.openReplacePreview({ projectKey: project.key, relativePath: 'src/app.ts' }, 'disk', 'again');
    await settled();
    expect(pane.state().tabs).toHaveLength(1);
    expect(events).not.toContain('hidePane');
  });
});

describe('offline saves of a remote file', () => {
  async function remoteFile(text: string) {
    write('src/a.ts', text);
    const remote: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    roots = [remote];
    const opened = await pane.openFromUser(remote.key, 'src/a.ts', {});
    if (!opened.ok) throw new Error(opened.reason);
    return { remote, tabId: opened.tabId, document: textOf(opened.tabId) };
  }

  it('marks a tab saved while its host is away as a pending upload, not dirty, and keeps its backup across a quit', async () => {
    const { tabId, document } = await remoteFile('base\n');
    loopbackUp = false;
    expect(await pane.save(document.id, document.version, 'offline\n', false)).toEqual({ ok: true });
    const tab = pane.state().tabs.find((candidate) => candidate.id === tabId)!;
    expect(tab).toMatchObject({ dirty: false, pendingUpload: true });
    expect(await pane.release()).toBe(true);
    expect(persisted?.tabs).toEqual([{ kind: 'code', file: { projectKey: roots[0]!.key, relativePath: 'src/a.ts' }, backupId: document.backupId }]);
  });

  it('opens a changed target\'s upload in the merge editor, reads its three inputs and completes it through the host', async () => {
    const { remote, document } = await remoteFile('one\ntwo\n');
    loopbackUp = false;
    await pane.save(document.id, document.version, 'one\nmine\n', false);
    write('src/a.ts', 'one\ntheirs\n');
    loopbackUp = true;
    documents.hostConnected('loopback');
    await vi.waitFor(() => expect(uploadConflicts).toHaveLength(1));
    pane.showUploadMerge(uploadConflicts[0]![0]!);
    const merge = pane.state().tabs.find((candidate) => candidate.kind === 'merge')!;
    expect(merge.merge).toEqual({ upload: true, path: 'src/a.ts', documentId: document.id });
    expect(pane.uploadMergeInputs(merge.id)).toEqual({
      ok: true,
      base: 'one\ntwo\n',
      current: 'one\ntheirs\n',
      incoming: 'one\nmine\n',
      labels: { current: { title: 'Current', detail: 'loopback', marker: 'loopback' }, incoming: { title: 'Incoming', detail: 'Saved on this computer', marker: 'Saved on this computer' }, base: { title: 'Base', marker: 'Base' } },
      operation: 'merge',
    });
    pane.focusUploadMerge({ projectKey: remote.key, relativePath: 'src/a.ts' });
    expect(pane.state().activeTabId).toBe(merge.id);
    documents.edit(document.id, { version: document.version, seq: 1, text: 'one\nmerged\n', overReload: false });
    await pane.completeUploadMerge(merge.id);
    expect(fs.readFileSync(path.join(projectDir, 'src', 'a.ts'), 'utf8')).toBe('one\nmerged\n');
    expect(document.uploadConflict).toBeUndefined();
    expect(pane.state().tabs.some((candidate) => candidate.kind === 'merge')).toBe(false);
  });

  it('shows a tab-less pending upload again in a tab when its upload fails', async () => {
    const { tabId, document } = await remoteFile('base\n');
    loopbackUp = false;
    await pane.save(document.id, document.version, 'offline\n', false);
    await pane.tabAction('close', tabId);
    expect(pane.state().tabs).toEqual([]);
    // the target is no longer text, so the upload fails instead of merging
    fs.writeFileSync(path.join(projectDir, 'src', 'a.ts'), Buffer.from([0x61, 0xc3, 0x28, 0x0a]));
    loopbackUp = true;
    documents.hostConnected('loopback');
    await vi.waitFor(() => expect(pane.state().tabs).toHaveLength(1));
    expect(pane.state().tabs[0]).toMatchObject({ kind: 'code', documentId: document.id, dirty: true });
    expect(warnings).toHaveLength(1);
  });

  it('serves upload inputs only to an upload merge tab', async () => {
    const { tabId } = await remoteFile('base\n');
    expect(() => pane.uploadMergeInputs(tabId)).toThrow('Not an upload merge tab');
  });
});

describe('remote files while their host is away', () => {
  let remote: Project;
  const BACKUP_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const BACKUP_B = '1f8fad5b-d9cb-469f-a165-70867728950e';
  const backupOf = (backupId: string, relativePath: string, text: string): BackupRecord =>
    ({ backupId, name: path.posix.basename(relativePath), languageId: 'markdown', encoding: 'utf8', bom: false, eol: '\n', text, target: { kind: 'project', projectKey: remote.key, relativePath } });
  const fileTab = (kind: 'code' | 'markdownPreview', relativePath: string, backupId?: string) =>
    ({ kind, file: { projectKey: remote.key, relativePath }, ...(backupId !== undefined ? { backupId } : {}) }) as PersistedEditor['tabs'][number];
  const connect = (): void => {
    loopbackUp = true;
    documents.connectionsChanged();
  };

  beforeEach(() => {
    remote = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    roots = [remote];
    loopbackUp = false;
  });

  it('restores each tab of a remote file as one offline placeholder, which its tabs leave for the file once the host connects', async () => {
    write('notes.md', '# on the host\n');
    await pane.restore({ tabs: [fileTab('code', 'notes.md'), fileTab('markdownPreview', 'notes.md')], active: 1, recent: [] }, []);
    const restored = pane.state().tabs;
    expect(restored.map((tab) => tab.kind)).toEqual(['code', 'markdownPreview']);
    const placeholderId = restored[0]!.documentId!;
    expect(restored[1]!.documentId).toBe(placeholderId);
    expect(documents.content(placeholderId)).toMatchObject({ kind: 'offline' });
    connect();
    // while the file opens its tabs still show the placeholder
    expect(pane.state().tabs.map((tab) => tab.documentId)).toEqual([placeholderId, placeholderId]);
    await vi.waitFor(() => expect(pane.state().tabs[0]!.documentId).not.toBe(placeholderId));
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.id, tab.kind])).toEqual(restored.map((tab) => [tab.id, tab.kind]));
    expect(tabs[1]!.documentId).toBe(tabs[0]!.documentId);
    expect(textOf(tabs[0]!.id).text).toBe('# on the host\n');
    expect(documents.get(placeholderId)).toBeUndefined();
  });

  it('restores a second backup of a remote file as an untitled buffer, and a backup into the tabs of its file\'s placeholder', async () => {
    write('notes.md', 'disk\n');
    write('other.md', 'disk\n');
    await pane.restore({
      tabs: [fileTab('code', 'notes.md', BACKUP_A), fileTab('markdownPreview', 'notes.md', BACKUP_A), fileTab('code', 'other.md')],
      active: 0,
      recent: [],
    }, [backupOf(BACKUP_A, 'notes.md', 'first\n'), backupOf(BACKUP_B, 'notes.md', 'second\n'), backupOf('2f8fad5b-d9cb-469f-a165-70867728950e', 'other.md', 'mine\n')]);
    const tabs = pane.state().tabs;
    expect(tabs.map((tab) => [tab.kind, tab.title, tab.dirty])).toEqual([
      ['code', 'notes.md', true], ['markdownPreview', 'notes.md', true], ['code', 'other.md', true], ['untitled', 'notes.md', true],
    ]);
    expect(tabs[1]!.documentId).toBe(tabs[0]!.documentId);
    expect(textOf(tabs[0]!.id).text).toBe('first\n');
    expect(textOf(tabs[2]!.id).text).toBe('mine\n');
    expect(textOf(tabs[3]!.id)).toMatchObject({ text: 'second\n', backupId: BACKUP_B });
    expect(warnings).toEqual(['The unsaved changes to notes.md are in an untitled editor: Another backup of it was restored first.']);
    // one document per file, so the connect opens each once
    expect(documents.all().filter((document) => document.location?.projectKey === remote.key)).toHaveLength(2);
    connect();
    await vi.waitFor(() => expect(textOf(tabs[0]!.id).awaitingHost).toBeUndefined());
    await vi.waitFor(() => expect(textOf(tabs[2]!.id).awaitingHost).toBeUndefined());
    expect(documents.all().filter((document) => document.location?.projectKey === remote.key)).toHaveLength(2);
    expect(textOf(tabs[0]!.id)).toMatchObject({ text: 'first\n', diskText: 'disk\n' });
  });

  it('opens a saved code tab\'s file past the confirm threshold as text once its host connects', async () => {
    write('big.md', 'a'.repeat(EDITOR_CONFIRM_DOCUMENT_BYTES + 1));
    await pane.restore({ tabs: [fileTab('code', 'big.md')], active: 0, recent: [] }, []);
    connect();
    await vi.waitFor(() => expect(documents.get(pane.state().tabs[0]!.documentId!)?.kind).toBe('text'));
  });

  it('releases the file a placeholder opens when its tab closed while the file was opening', async () => {
    write('notes.md', 'disk\n');
    await pane.restore({ tabs: [fileTab('code', 'notes.md')], active: 0, recent: [] }, []);
    const [tab] = pane.state().tabs;
    const placeholderId = tab!.documentId!;
    const released = vi.spyOn(documents, 'release');
    connect();
    await pane.tabAction('close', tab!.id);
    await vi.waitFor(() => expect(released.mock.calls.filter(([id]) => id !== placeholderId)).toHaveLength(1));
    expect(pane.state().tabs).toEqual([]);
    expect(documents.all()).toEqual([]);
  });

  it('keeps the file a placeholder opens for a user\'s open of it that joined the read after the placeholder\'s tab closed', async () => {
    write('notes.md', 'disk\n');
    await pane.restore({ tabs: [fileTab('code', 'notes.md')], active: 0, recent: [] }, []);
    const [tab] = pane.state().tabs;
    connect();
    await pane.tabAction('close', tab!.id);
    const opened = await pane.openFromUser(remote.key, 'notes.md');
    expect(opened.ok).toBe(true);
    const shown = pane.state().tabs;
    expect(shown).toHaveLength(1);
    expect(documents.get(shown[0]!.documentId!)).toMatchObject({ kind: 'text', text: 'disk\n' });
    expect(documents.all().map((document) => document.id)).toEqual([shown[0]!.documentId]);
  });

  describe('a file a link carries out of the project, on a server that cannot follow it', () => {
    let shared: string;

    beforeEach(() => {
      shared = path.join(root, 'shared');
      fs.mkdirSync(shared);
      fs.writeFileSync(path.join(shared, 'first.md'), '# first\n');
      fs.writeFileSync(path.join(shared, 'second.md'), '# second\n');
      fs.symlinkSync(shared, path.join(projectDir, 'linked'), 'junction');
      loopbackUp = true;
      loopbackOld = true;
    });

    it('keeps its saved tab in place saying to update the server, tells the user once per host, and opens the file once a server that can connects', async () => {
      const saved = [fileTab('code', 'linked/first.md'), fileTab('markdownPreview', 'linked/second.md')];
      await pane.restore({ tabs: saved, active: 1, recent: [] }, []);
      const restored = pane.state().tabs;
      expect(restored.map((tab) => [tab.kind, tab.title])).toEqual([['code', 'first.md'], ['markdownPreview', 'second.md']]);
      expect(pane.activeTabId()).toBe(restored[1]!.id);
      const placeholderId = restored[0]!.documentId!;
      expect(documents.content(placeholderId)).toEqual({ kind: 'offline', documentId: placeholderId, hostId: 'loopback', hostName: 'loopback', updateServer: true });
      expect(warnings).toEqual(['Update the Damocles server on loopback to open links that lead outside the project.']);
      await vi.waitFor(() => expect(persisted?.tabs).toEqual(saved));
      // a connection change that leaves the same server keeps the placeholder
      const reopens = vi.spyOn(documents, 'openProjectFile');
      documents.connectionsChanged();
      await vi.waitFor(() => expect(reopens).toHaveBeenCalledTimes(2));
      await Promise.all(reopens.mock.results.map((result) => result.value));
      await new Promise((resolve) => setImmediate(resolve));
      expect(pane.state().tabs.map((tab) => tab.documentId)).toEqual(restored.map((tab) => tab.documentId));
      loopbackOld = false;
      documents.connectionsChanged();
      await vi.waitFor(() => expect(pane.state().tabs.every((tab, index) => tab.documentId !== restored[index]!.documentId)).toBe(true));
      const tabs = pane.state().tabs;
      expect(tabs.map((tab) => [tab.id, tab.kind])).toEqual(restored.map((tab) => [tab.id, tab.kind]));
      expect(textOf(tabs[0]!.id)).toMatchObject({ text: '# first\n', location: { path: path.join(shared, 'first.md'), projectKey: remote.key, relativePath: 'linked/first.md' } });
      expect(warnings).toHaveLength(1);
    });

    it('turns an offline placeholder whose host connects with such a server into one saying to update it', async () => {
      loopbackUp = false;
      await pane.restore({ tabs: [fileTab('code', 'linked/first.md')], active: 0, recent: [] }, []);
      const placeholderId = pane.state().tabs[0]!.documentId!;
      expect(documents.content(placeholderId)).toEqual({ kind: 'offline', documentId: placeholderId, hostId: 'loopback', hostName: 'loopback' });
      events.length = 0;
      connect();
      await vi.waitFor(() => expect(events).toContain(`document:${placeholderId}`));
      expect(documents.content(placeholderId)).toEqual({ kind: 'offline', documentId: placeholderId, hostId: 'loopback', hostName: 'loopback', updateServer: true });
      expect(pane.state().tabs[0]!.documentId).toBe(placeholderId);
    });

    it('tells the user once per host per restore when placeholders\' host connects later with such a server, a reconnect to it included', async () => {
      loopbackUp = false;
      await pane.restore({ tabs: [fileTab('code', 'linked/first.md'), fileTab('code', 'linked/second.md')], active: 0, recent: [] }, []);
      const placeholders = pane.state().tabs.map((tab) => tab.documentId!);
      const updating = (): boolean => placeholders.every((id) => (documents.content(id) as { updateServer?: true }).updateServer === true);
      expect(warnings).toEqual([]);
      connect();
      await vi.waitFor(() => expect(updating()).toBe(true));
      expect(warnings).toEqual(['Update the Damocles server on loopback to open links that lead outside the project.']);
      loopbackUp = false;
      documents.connectionsChanged();
      expect(placeholders.some((id) => (documents.content(id) as { updateServer?: true }).updateServer === true)).toBe(false);
      connect();
      await vi.waitFor(() => expect(updating()).toBe(true));
      expect(warnings).toHaveLength(1);
      expect(pane.state().tabs.map((tab) => tab.documentId)).toEqual(placeholders);
    });

    it('restores a backup of it as an untitled buffer whose warning says to update the server', async () => {
      await pane.restore({ tabs: [fileTab('code', 'linked/first.md', BACKUP_A)], active: 0, recent: [] }, [backupOf(BACKUP_A, 'linked/first.md', 'unsaved\n')]);
      expect(pane.state().tabs.map((tab) => [tab.kind, tab.title, tab.dirty])).toEqual([['untitled', 'first.md', true]]);
      expect(warnings).toEqual(['The unsaved changes to first.md are in an untitled editor: Update the Damocles server on loopback to open links that lead outside the project.']);
    });
  });
});

describe('files outside every project', () => {
  const BACKUP_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
  let elsewhere: string;
  let file: string;
  const hostTab = (): PersistedEditor['tabs'][number] => ({ kind: 'code', authority: 'loopback', path: file });
  const backupOf = (text: string, authority: string, target: string): BackupRecord => ({
    backupId: BACKUP_A, name: path.basename(target), languageId: 'plaintext', encoding: 'utf8', bom: false, eol: '\n', text, target: { kind: 'outside', authority, path: target },
  });
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    file = path.join(elsewhere, 'notes.txt');
    fs.writeFileSync(file, 'one\ntwo\nthree\n');
  });

  it('opens a core\'s path editable at its line, persisted by its path with its backup while dirty, and saves it on disk', async () => {
    const tabId = await pane.openNamedPath('local', file, { line: 2, focus: false });
    const [tab, ...others] = pane.state().tabs;
    expect(others).toEqual([]);
    expect(tab).toMatchObject({ id: tabId, kind: 'code', title: 'notes.txt', readOnly: false, displayPath: file });
    expect(tab!.projectKey).toBeUndefined();
    expect(events).toContain(`reveal:${tabId}:2`);
    await settled();
    expect(persisted?.tabs).toEqual([{ kind: 'code', path: file }]);
    const document = textOf(tabId);
    documents.edit(document.id, { version: document.version, seq: 1, text: 'edited\n', overReload: false });
    await settled();
    expect(persisted?.tabs).toEqual([{ kind: 'code', path: file, backupId: document.backupId }]);
    expect(await pane.save(document.id, document.version, 'edited\n', false)).toEqual({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('edited\n');
    // no project, so no project formatter
    expect(pane.formatTarget(document.id)).toBeUndefined();
  });

  it('opens a typed path focused at its line and column, as the tab a core\'s open of it shows, and nothing for a path that is no longer its own realpath or gone', async () => {
    const coreTab = await pane.openNamedPath('local', file, { focus: false });
    expect(await pane.openPathFromUser('local', file, { line: 3, column: 2 })).toBe(true);
    const [tab, ...others] = pane.state().tabs;
    expect(others).toEqual([]);
    expect(tab).toMatchObject({ id: coreTab, readOnly: false });
    expect(events).toEqual(expect.arrayContaining([`focus:${coreTab}`, `reveal:${coreTab}:3:2`]));
    const swapped = path.join(elsewhere, 'swapped.txt');
    fs.symlinkSync(file, swapped, 'file');
    expect(await pane.openPathFromUser('local', swapped, {})).toBe(false);
    expect(await pane.openPathFromUser('local', path.join(elsewhere, 'gone.txt'), {})).toBe(false);
  });

  it('restores an outside tab only while its path still resolves to itself, and drops and logs a refused, moved or deleted one', async () => {
    const moved = path.join(elsewhere, 'moved.txt');
    fs.writeFileSync(moved, 'moved\n');
    const swapped = path.join(elsewhere, 'swapped.txt');
    fs.symlinkSync(moved, swapped, 'file');
    const dotted = `${elsewhere}${path.sep}..${path.sep}elsewhere${path.sep}notes.txt`;
    await pane.restore({ tabs: [{ kind: 'code', path: file }, { kind: 'code', path: swapped }, { kind: 'code', path: path.join(elsewhere, 'gone.txt') }, { kind: 'code', path: dotted }], active: 0, recent: [] }, []);
    const tabs = pane.state().tabs;
    expect(tabs).toHaveLength(1);
    expect(textOf(tabs[0]!.id)).toMatchObject({ readOnlyReason: undefined, location: { path: file, outside: 'path' } });
    expect(paneLog.filter((line) => line.startsWith('[editor] dropping a saved code tab'))).toEqual([
      `[editor] dropping a saved code tab: ${swapped} on local no longer resolves to itself`,
      `[editor] dropping a saved code tab: ${path.join(elsewhere, 'gone.txt')} on local no longer resolves to itself`,
      `[editor] dropping a saved code tab: Damocles does not open ${dotted}: part of this path would be read differently than it is written, such as a trailing dot or space, a stream or a reserved device name.`,
    ]);
  });

  it('restores a dirty buffer into its file, and into an orphaned document a save writes back once the file is gone', async () => {
    await pane.restore({ tabs: [{ kind: 'code', path: file, backupId: BACKUP_A }], active: 0, recent: [] }, [backupOf('unsaved\n', 'local', file)]);
    const [tab] = pane.state().tabs;
    expect(tab).toMatchObject({ kind: 'code', readOnly: false, dirty: true });
    expect(textOf(tab!.id)).toMatchObject({ text: 'unsaved\n', diskText: 'one\ntwo\nthree\n', backupId: BACKUP_A });
    answers = [1];
    await pane.tabAction('close', tab!.id);

    const gone = path.join(elsewhere, 'gone.txt');
    await pane.restore({ tabs: [], active: null, recent: [] }, [backupOf('kept\n', 'local', gone)]);
    const [orphan] = pane.state().tabs;
    const document = textOf(orphan!.id);
    expect(document).toMatchObject({ text: 'kept\n', orphaned: true, location: { path: gone, outside: 'path' } });
    expect(await pane.save(document.id, document.version, 'kept\n', false)).toEqual({ ok: true });
    expect(fs.readFileSync(gone, 'utf8')).toBe('kept\n');
    expect(warnings).toEqual([]);
  });

  it('opens a host\'s path titled with its file name and carrying its host, and persists it by its host, which restores as the offline placeholder and reopens editable through openResolvedPath on connect', async () => {
    await pane.openNamedPath('loopback', file, { focus: false });
    expect(pane.state().tabs).toMatchObject([{ kind: 'code', title: 'notes.txt', host: 'loopback', readOnly: false }]);
    await settled();
    expect(persisted?.tabs).toEqual([hostTab()]);
    await pane.tabAction('close', pane.state().tabs[0]!.id);

    loopbackUp = false;
    await pane.restore({ tabs: [hostTab()], active: 0, recent: [] }, []);
    const [restored] = pane.state().tabs;
    const placeholderId = restored!.documentId!;
    expect(documents.content(placeholderId)).toEqual({ kind: 'offline', documentId: placeholderId, hostId: 'loopback', hostName: 'loopback' });
    expect(pane.hasHostFileTab('loopback')).toBe(true);
    expect(pane.hasHostFileTab('local')).toBe(false);
    await settled();
    expect(persisted?.tabs).toEqual([hostTab()]);
    const reopens = vi.spyOn(documents, 'openResolvedPath');
    loopbackUp = true;
    documents.connectionsChanged();
    await vi.waitFor(() => expect(pane.state().tabs[0]!.documentId).not.toBe(placeholderId));
    expect(reopens.mock.calls).toEqual([['loopback', file, { acceptLarge: true }]]);
    const [tab] = pane.state().tabs;
    expect(tab).toMatchObject({ id: restored!.id, title: 'notes.txt', host: 'loopback', readOnly: false });
    expect(textOf(tab!.id)).toMatchObject({ text: 'one\ntwo\nthree\n', location: { path: file, host: 'loopback', outside: 'path' } });
  });

  it('restores a dirty host buffer into its document while its host is connected, and as an untitled buffer while it is away', async () => {
    await pane.restore({ tabs: [hostTab()], active: 0, recent: [] }, [backupOf('unsaved\n', 'loopback', file)]);
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.title, tab.dirty])).toEqual([['code', 'notes.txt', true]]);
    answers = [1];
    await pane.tabAction('close', pane.state().tabs[0]!.id);

    loopbackUp = false;
    await pane.restore({ tabs: [], active: null, recent: [] }, [backupOf('unsaved\n', 'loopback', file)]);
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.dirty])).toContainEqual(['untitled', true]);
    expect(warnings).toEqual(['The unsaved changes to notes.txt are in an untitled editor: It could not be reopened.']);
  });

  it('opens the rest of a background batch around refused files, warning once and logging each', async () => {
    // path.resolve folds '..' in a local path, so the refusal is a stream name on win32 and a NUL elsewhere
    const refusedA = process.platform === 'win32' ? `${file}:a` : `${file}\0a`;
    const refusedB = process.platform === 'win32' ? `${file}:b` : `${file}\0b`;
    await pane.openInBackground([{ path: refusedA }, { path: file }, { path: refusedB }]);
    expect(pane.state().tabs.map((tab) => tab.displayPath)).toEqual([file]);
    expect(warnings).toEqual([`Damocles does not open ${visibleText(refusedA)}: part of this path would be read differently than it is written, such as a trailing dot or space, a stream or a reserved device name.`]);
    expect(paneLog.filter((line) => line.startsWith('[editor] not opening'))).toHaveLength(2);
  });

  it('shows a remote diff of a host path outside the host\'s roots, its file side opened on the host', async () => {
    const view = await pane.showRemoteDiff((name) => `${name} (Current ↔ Proposed)`, { authority: 'loopback', path: file }, { name: 'notes.txt', content: 'old\n' }, { file: { authority: 'loopback', path: file } }, { focus: false });
    const diff = pane.state().tabs.find((tab) => tab.kind === 'diff')!;
    expect(diff.title).toBe('notes.txt (Current ↔ Proposed)');
    expect(documents.get(diff.diff!.modifiedId)).toMatchObject({ kind: 'text', text: 'one\ntwo\nthree\n', readOnlyReason: undefined, location: { path: file, host: 'loopback', outside: 'path' } });
    expect(documents.get(diff.diff!.originalId)).toMatchObject({ readOnlyReason: 'snapshot' });
    view.close();
    // two text sides name the subject by its base name in the host's path rules
    await pane.showRemoteDiff((name) => `${name} (Proposed)`, { authority: 'loopback', path: file }, { name: 'a', content: 'a' }, { name: 'b', content: 'b' }, { focus: false });
    expect(pane.state().tabs.find((tab) => tab.kind === 'diff')?.title).toBe('notes.txt (Proposed)');
  });

  it('answers the active file\'s authority: this computer\'s outside or project file, a host\'s file, and none for a tab without a file', async () => {
    expect(pane.activeAuthority()).toBeUndefined();
    await pane.openNamedPath('local', file, { focus: false });
    expect(pane.activeAuthority()).toBe('local');
    await pane.openNamedPath('loopback', file, { focus: false });
    expect(pane.activeAuthority()).toBe('loopback');
    write('src/a.ts', 'a');
    await pane.openFromUser(project.key, 'src/a.ts');
    expect(pane.activeAuthority()).toBe('local');
    pane.openUntitled('x', 'Untitled-1', 'plaintext', { focus: false });
    expect(pane.activeAuthority()).toBeUndefined();
  });

  it('mentions a host\'s file by its path on that host, and a local file outside every project as this computer\'s', async () => {
    await pane.openNamedPath('loopback', file, { focus: false });
    await pane.mention(pane.state().tabs[0]!.id);
    const notes = path.join(root, 'notes.txt');
    fs.writeFileSync(notes, 'notes');
    await pane.openNamedPath('local', notes, { focus: false });
    await pane.mention(pane.state().tabs[1]!.id);
    expect(events.filter((event) => event.startsWith('mention:'))).toEqual([
      `mention:${JSON.stringify({ path: file, authority: 'loopback' })}`,
      `mention:${JSON.stringify({ path: notes, authority: 'local' })}`,
    ]);
  });
});

describe('Forget host', () => {
  const config = { query: 'needle', isRegex: false, matchCase: false, wholeWord: false, include: '', exclude: '', useExcludeSettingsAndIgnoreFiles: true, onlyOpenEditors: false, contextLines: 1, showIncludesExcludes: false };
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  let remote: Project;
  let outside: string;

  beforeEach(() => {
    remote = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    roots = [project, remote];
    outside = path.join(root, 'elsewhere', 'notes.txt');
    fs.mkdirSync(path.dirname(outside));
    fs.writeFileSync(outside, 'host notes\n');
  });

  function typeInto(tabId: string, text: string): void {
    const document = textOf(tabId);
    pane.edit(document.id, { version: document.version, seq: 1, text, overReload: false });
  }

  it('asks Save, Don\'t Save or Cancel for each unsaved document of the hosts and none of another authority\'s; Cancel keeps every tab, Save saves at once', async () => {
    write('a.ts', 'disk a');
    write('b.ts', 'disk b');
    const local = await pane.openFromUser(project.key, 'a.ts');
    const onHost = await pane.openFromUser(remote.key, 'b.ts');
    if (!local.ok || !onHost.ok) throw new Error('not opened');
    const hostFile = await pane.openNamedPath('loopback', outside, { focus: false });
    typeInto(local.tabId, 'local edit');
    typeInto(onHost.tabId, 'host edit');
    typeInto(hostFile, 'outside edit');

    answers = [1, undefined];
    expect(await pane.confirmCloseHosts(['loopback'])).toBeUndefined();
    expect(asked.map((question) => [question.message, question.cancelLabel])).toEqual([
      ['Do you want to save the changes you made to b.ts?', 'Cancel'],
      ['Do you want to save the changes you made to notes.txt?', 'Cancel'],
    ]);
    expect(pane.state().tabs).toHaveLength(3);

    answers = [0, 1];
    const answered = await pane.confirmCloseHosts(['loopback']);
    expect(answered).toBeDefined();
    expect(fs.readFileSync(path.join(projectDir, 'b.ts'), 'utf8')).toBe('host edit');
    // Don't Save drops nothing until the forget closes the host's tabs
    expect(textOf(hostFile).text).toBe('outside edit');
    expect(pane.state().tabs).toHaveLength(3);
    expect(pane.closeHosts(['loopback'], answered!)).toBe(true);
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual([local.tabId]);
    expect(textOf(local.tabId).text).toBe('local edit');
  });

  // an offline save would wait for a host the forget then drops, so Save is not offered
  it('offers only Don\'t Save or Cancel for an unsaved document of a host that is not connected', async () => {
    write('b.ts', 'disk b');
    const onHost = await pane.openFromUser(remote.key, 'b.ts');
    if (!onHost.ok) throw new Error('not opened');
    typeInto(onHost.tabId, 'host edit');
    loopbackUp = false;
    answers = [0];
    const answered = await pane.confirmCloseHosts(['loopback']);
    expect(asked.map((question) => [question.message, question.detail, question.actions, question.cancelLabel])).toEqual([
      ['loopback is not connected, so your changes to b.ts cannot be saved.', 'Connect it first to save them. Otherwise your changes will be lost.', ["Don't Save"], 'Cancel'],
    ]);
    expect(fs.readFileSync(path.join(projectDir, 'b.ts'), 'utf8')).toBe('disk b');
    expect(pane.closeHosts(['loopback'], answered!)).toBe(true);
    expect(pane.state().tabs).toEqual([]);
  });

  it('closes no tab while a document of the hosts holds unsaved text no answer covers', async () => {
    write('b.ts', 'disk b');
    const onHost = await pane.openFromUser(remote.key, 'b.ts');
    if (!onHost.ok) throw new Error('not opened');
    typeInto(onHost.tabId, 'host edit');
    expect(pane.closeHosts(['loopback'], new Map())).toBe(false);
    expect(pane.state().tabs).toHaveLength(1);
  });

  it('closes every tab of the hosts\' projects and files once forgotten, releasing their documents, and keeps this computer\'s', async () => {
    write('a.ts', 'local');
    write('README.md', '# host');
    write('site/index.html', '<p>hi</p>');
    write('away.md', '# away');
    // restored while the host was away, so the offline placeholder of its file
    loopbackUp = false;
    await pane.restore({ tabs: [{ kind: 'code', file: { projectKey: remote.key, relativePath: 'away.md' } }], active: 0, recent: [] }, []);
    expect(documents.content(pane.state().tabs[0]!.documentId!)).toMatchObject({ kind: 'offline' });
    loopbackUp = true;
    const local = await pane.openFromUser(project.key, 'a.ts');
    if (!local.ok) throw new Error('not opened');
    const localDocument = textOf(local.tabId);
    await pane.openFromUser(remote.key, 'README.md', { as: 'preview' });
    await pane.openFromUser(remote.key, 'site/index.html', { as: 'preview' });
    await pane.openNamedPath('loopback', outside, { focus: false });
    await pane.showRemoteDiff((name) => `${name} (Current ↔ Proposed)`, { authority: 'loopback', path: outside }, { name: 'notes.txt', content: 'old\n' }, { file: { authority: 'loopback', path: outside } }, { focus: false });
    pane.openReplacePreview({ projectKey: remote.key, relativePath: 'README.md' }, '# host', '# replaced');
    pane.openMarkdownText('loopback: notes.md', '# from the host', false, 'loopback');
    const search = documents.openSearchEditor(remote.key, config, '', { dirty: false });
    pane.showSearchEditor(search, { focus: false });
    expect(pane.state().tabs.map((tab) => tab.kind)).toEqual(['code', 'code', 'markdownPreview', 'htmlPreview', 'code', 'diff', 'diff', 'markdownPreview', 'searchEditor']);
    expect(pane.activeTabId()).not.toBe(local.tabId);

    expect(pane.closeHosts(['loopback'], new Map())).toBe(true);
    expect(pane.state().tabs.map((tab) => tab.id)).toEqual([local.tabId]);
    expect(pane.activeTabId()).toBe(local.tabId);
    expect(documents.all()).toEqual([localDocument]);
    expect(events).toContain(`searchEditorClosed:${search.id}`);
    expect(previewSync?.tabs).toEqual([]);
    expect(pane.hasProjectTab((key) => key === remote.key)).toBe(false);
    expect(pane.hasHostFileTab('loopback')).toBe(false);
    await settled();
    expect(persisted?.tabs).toEqual([{ kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' } }]);
    // Quick Open's recent files keep nothing of a forgotten host
    expect(pane.recentFiles()).toEqual([{ projectKey: project.key, relativePath: 'a.ts' }]);
    expect(persisted?.recent).toEqual([{ projectKey: project.key, relativePath: 'a.ts' }]);
  });
});

describe('a saved layout of hosts no longer saved', () => {
  const gone = (authority: string): boolean => authority === 'ssh+gone';
  const goneFile = { projectKey: 'ssh+gone|/srv/app', relativePath: 'math.ts' };
  const keptFile = { projectKey: 'ssh+kept|/srv/app', relativePath: 'a.ts' };
  const localFile = { projectKey: 'C:/proj', relativePath: 'b.ts' };

  it('keeps no tab or recent file of them, and the active tab where it still is', () => {
    const saved: PersistedEditor = {
      tabs: [
        { kind: 'code', file: goneFile, backupId: 'b1' },
        { kind: 'code', file: localFile },
        { kind: 'code', authority: 'ssh+gone', path: '/etc/hosts' },
        { kind: 'htmlPreview', file: goneFile },
        { kind: 'searchEditor', projectKey: 'ssh+gone|/srv/app', config: { query: 'x' } as never },
        { kind: 'timeline', repo: { projectKey: 'ssh+gone|/srv/app', root: '' }, repoPath: 'math.ts' },
        { kind: 'code', file: keptFile },
        { kind: 'log', name: 'Damocles.log' },
        { kind: 'jobLog', repo: { projectKey: keptFile.projectKey, root: '' }, host: 'gitlab.com', jobId: 7 },
        { kind: 'review', chat: 'panel-1', scope: 'chat' },
      ],
      active: 6,
      recent: [goneFile, keptFile, localFile],
    };
    expect(withoutHosts(saved, gone)).toEqual({
      tabs: [
        { kind: 'code', file: localFile },
        { kind: 'code', file: keptFile },
        { kind: 'log', name: 'Damocles.log' },
        { kind: 'jobLog', repo: { projectKey: keptFile.projectKey, root: '' }, host: 'gitlab.com', jobId: 7 },
        { kind: 'review', chat: 'panel-1', scope: 'chat' },
      ],
      active: 1,
      recent: [keptFile, localFile],
    });
  });

  it('activates nothing when the active tab was one of them, and returns a layout naming none as it is', () => {
    expect(withoutHosts({ tabs: [{ kind: 'code', file: localFile }, { kind: 'code', file: goneFile }], active: 1, recent: [] }, gone).active).toBeNull();
    const clean: PersistedEditor = { tabs: [{ kind: 'code', file: keptFile }], active: 0, recent: [localFile] };
    expect(withoutHosts(clean, gone)).toBe(clean);
  });

  it('keeps the saved arrangement, whose keys of the dropped tabs go once the restore finds no such tab', () => {
    const saved: PersistedEditor = { tabs: [{ kind: 'code', file: goneFile }, { kind: 'code', file: localFile }], active: null, recent: [], order: ['file:x', 'terminal:y'] };
    expect(withoutHosts(saved, gone).order).toEqual(['file:x', 'terminal:y']);
  });
});

describe('the user\'s tab order', () => {
  it('is the natural order until the user moves a tab, and places a tab it does not name after the one before it, else first', () => {
    expect(arrangedIds([], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(arrangedIds(['c', 'a', 'b'], ['a', 'b', 'c'])).toEqual(['c', 'a', 'b']);
    expect(arrangedIds(['c', 'a', 'b'], ['a', 'x', 'b', 'c', 'y'])).toEqual(['c', 'y', 'a', 'x', 'b']);
    expect(arrangedIds(['c', 'a', 'b'], ['x', 'a', 'c'])).toEqual(['x', 'c', 'a']);
    expect(arrangedIds(['gone', 'b', 'a'], ['a', 'b'])).toEqual(['b', 'a']);
  });

  it('moves a key among the shown keys and leaves every key not shown where it is', () => {
    expect(movedOrder(['x', 'a', 'b', 'y', 'c'], ['a', 'b', 'c'], 2, 0)).toEqual(['x', 'c', 'a', 'b', 'y']);
    expect(movedOrder(['x', 'a', 'b', 'y', 'c'], ['a', 'b', 'c'], 0, 2)).toEqual(['x', 'b', 'y', 'c', 'a']);
    // a shown key the order does not name goes in where it shows first
    expect(movedOrder(['x', 'a'], ['a', 'n', 'b'], 0, 2)).toEqual(['x', 'n', 'b', 'a']);
    expect(movedOrder([], ['a', 'b'], 1, 0)).toEqual(['b', 'a']);
  });
});

describe("the active tab's document", () => {
  const WRITABLE = { writable: true, formattable: true };

  it('is the text a code, untitled, settings, log, Search Editor, diff or merge tab edits: writable unless read-only, formattable when writable source', async () => {
    const file = write('src/a.ts', 'a');
    const code = await pane.openFromUser(project.key, 'src/a.ts');
    if (!code.ok) throw new Error('not opened');
    expect(pane.activeKind()).toBe('code');
    expect(pane.activeDocument()).toEqual(WRITABLE);
    pane.openUntitled('x', 'Untitled-1', 'plaintext', { focus: false });
    expect(pane.activeDocument()).toEqual(WRITABLE);
    await pane.openSettingsFile('user');
    expect(pane.activeKind()).toBe('settings');
    expect(pane.activeDocument()).toEqual(WRITABLE);
    pane.openReadOnly('a.ts (HEAD)', 'old', 'a.ts', false);
    expect(pane.activeDocument()).toEqual({ writable: false, formattable: false });
    fs.mkdirSync(path.join(root, 'logs'));
    fs.writeFileSync(path.join(root, 'logs', 'Damocles.log'), 'line\n');
    await pane.openLog(path.join(root, 'logs', 'Damocles.log'), true);
    expect(pane.activeDocument()).toEqual({ writable: false, formattable: false });
    pane.showSearchEditor(documents.openSearchEditor(project.key, { query: 'a', isRegex: false, matchCase: false, wholeWord: false, include: '', exclude: '', useExcludeSettingsAndIgnoreFiles: true, onlyOpenEditors: false, contextLines: 1, showIncludesExcludes: false }, '', { dirty: false }), { focus: true });
    expect(pane.activeDocument()).toEqual({ writable: true, formattable: false });
    await pane.showDiff((name) => `${name} (At checkpoint ↔ Current)`, file, { name: 'x-a.ts', content: 'before' }, { path: file }, { focus: false });
    expect(pane.activeKind()).toBe('diff');
    expect(pane.activeDocument()).toEqual(WRITABLE);
    await pane.showDiff((name) => `${name} (Current ↔ Proposed)`, file, { name: 'p-a.ts', content: 'disk' }, { name: 'q-a.ts', content: 'proposed' }, { focus: false });
    expect(pane.activeKind()).toBe('diff');
    expect(pane.activeDocument()).toBeUndefined();
    pane.showMerge({ repoId: 'repo', path: 'src/a.ts' }, textOf(code.tabId), 'Merging: a.ts', { focus: false });
    expect(pane.activeKind()).toBe('merge');
    expect(pane.activeDocument()).toEqual(WRITABLE);
  });

  it('is none for a tab that edits no text: a preview, an image, a placeholder, a source control view, a page, a design preview or a terminal', async () => {
    const none = (kind: string): void => {
      expect(pane.activeKind()).toBe(kind);
      expect(pane.activeDocument(), kind).toBeUndefined();
    };
    write('README.md', '# hi');
    await pane.openFromUser(project.key, 'README.md', { as: 'preview' });
    none('markdownPreview');
    pane.openMarkdownText('notes.md', '# notes', false, 'local');
    none('markdownPreview');
    write('site/index.html', '<p>hi</p>');
    await pane.openFromUser(project.key, 'site/index.html', { as: 'preview' });
    none('htmlPreview');
    fs.writeFileSync(path.join(projectDir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await pane.openFromUser(project.key, 'logo.png');
    none('image');
    pane.openPlaceholder('logo.png (Deleted)', { name: 'logo.png', notDisplayed: 'binary', bytes: 8 }, true);
    none('notDisplayed');
    pane.showPatch({ left: { name: 'a.txt', folder: '/srv', path: '/srv/a.txt' }, right: { name: 'b.txt', folder: '/srv', path: '/srv/b.txt' }, content: { kind: 'patch', patch: '' } }, { focus: false });
    none('changes');
    pane.showReview({ reviewId: 'r1', title: 'Changes: x', scope: 'chat', entries: [], shellChangesNotListed: true, draftsKey: 's', comments: [], staleComments: [] }, { focus: false });
    none('review');
    pane.showTimeline({ repoId: 'repo', path: 'README.md' }, 'README.md (Timeline)', { focus: false });
    none('timeline');
    const source = pages(['p1']);
    browser = { ...source, tabs: () => [...source.tabs(), { id: 'design-1', kind: 'designPreview', title: 'S1', displayPath: '/d/S1.html', dirty: false, readOnly: true, conflict: false }] };
    pane.activateBrowserTab('p1', { showPane: true });
    none('browser');
    pane.activateBrowserTab('design-1', { showPane: true });
    none('designPreview');
    terminalTabs = terminalSource(['term-1']);
    await pane.tabAction('activate', 'terminal:term-1');
    none('terminal');
  });
});

describe('moving tabs', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  async function openAll(names: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) {
      write(name, name);
      const opened = await pane.openFromUser(project.key, name);
      if (!opened.ok) throw new Error('not opened');
      ids.push(opened.tabId);
    }
    return ids;
  }

  const shown = (): string[] => pane.state().tabs.map((tab) => tab.id);
  const savedNames = (): string[] => (persisted?.tabs ?? []).map((tab) => ('file' in tab ? tab.file.relativePath : tab.kind));

  it('moves a file tab to an index of the shown tabs, publishes and saves that order, and keeps the active tab', async () => {
    const [a, b, c] = await openAll(['a.ts', 'b.ts', 'c.ts']);
    await pane.tabAction('activate', b!);
    await tick();
    expect(pane.moveTab(a!, 2)).toBe(true);
    await tick();
    expect(shown()).toEqual([b, c, a]);
    expect(states.at(-1)!.tabs.map((tab) => tab.id)).toEqual([b, c, a]);
    expect(savedNames()).toEqual(['b.ts', 'c.ts', 'a.ts']);
    expect(persisted?.active).toBe(0);
    expect(persisted?.order).toHaveLength(3);
    expect(pane.activeTabId()).toBe(b);
    // a tab opened now goes after the active one, as the user arranged them
    const [d] = await openAll(['d.ts']);
    expect(shown()).toEqual([b, d, c, a]);
  });

  it('refuses an unknown tab and an index out of range or not whole, moving nothing', async () => {
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    await tick();
    states.length = 0;
    for (const [tabId, index] of [[a!, 2], [a!, -1], [a!, 0.5], ['gone', 0]] as const) expect(pane.moveTab(tabId, index), `${tabId} ${index}`).toBe(false);
    await tick();
    expect(shown()).toEqual([a, b]);
    expect(paneLog.filter((line) => line.startsWith('[editor] refusing to move'))).toHaveLength(4);
  });

  // the shell keeps a dropped tab in its gap until a true answer's order arrives, so a move that publishes none answers false
  it('answers false for a move to the tab\'s own index, publishing nothing', async () => {
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    await tick();
    states.length = 0;
    expect(pane.moveTab(b!, 1)).toBe(false);
    expect(pane.moveTab(a!, 0)).toBe(false);
    await tick();
    expect(shown()).toEqual([a, b]);
    expect(states).toHaveLength(0);
  });

  it('moves the active tab one place with Move Tab Left and Right, and stops at either end', async () => {
    const [a, b, c] = await openAll(['a.ts', 'b.ts', 'c.ts']);
    expect(pane.activeTabId()).toBe(c);
    pane.moveActiveTab(1);
    expect(shown()).toEqual([a, b, c]);
    pane.moveActiveTab(-1);
    pane.moveActiveTab(-1);
    expect(shown()).toEqual([c, a, b]);
    pane.moveActiveTab(-1);
    expect(shown()).toEqual([c, a, b]);
    expect(pane.activeTabId()).toBe(c);
  });

  it('moves page and terminal tabs among the file tabs, cycles and closes to the right in that order, and hands the terminal order to its source', async () => {
    browser = pages(['p1']);
    const source = terminalSource(['term-1', 'term-2']);
    terminalTabs = source;
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    expect(shown()).toEqual([a, b, 'p1', 'terminal:term-1', 'terminal:term-2']);
    expect(pane.moveTab('terminal:term-2', 0)).toBe(true);
    expect(source.reordered).toEqual([['terminal:term-2', 'terminal:term-1']]);
    expect(pane.moveTab('p1', 1)).toBe(true);
    expect(source.reordered).toHaveLength(1);
    expect(shown()).toEqual(['terminal:term-2', 'p1', a, b, 'terminal:term-1']);
    await pane.tabAction('activate', 'p1');
    pane.cycle(1);
    expect(pane.activeTabId()).toBe(a);
    // a page of another chat comes in after the page before it in the natural order, else after the file tab before it
    browser = pages(['p1', 'p2']);
    expect(shown()).toEqual(['terminal:term-2', 'p1', 'p2', a, b, 'terminal:term-1']);
    await pane.tabAction('closeRight', b!);
    expect(source.closed).toEqual([['terminal:term-1']]);
  });

  it('moves nothing and refuses nothing for an active tab that no longer shows', async () => {
    browser = pages(['p1']);
    const [a] = await openAll(['a.ts']);
    await pane.tabAction('activate', 'p1');
    // the page went before its owner republished
    browser = pages([]);
    pane.moveActiveTab(-1);
    pane.moveActiveTab(1);
    expect(shown()).toEqual([a]);
    expect(paneLog.filter((line) => line.startsWith('[editor] refusing to move'))).toEqual([]);
  });

  it('saves nothing of the arrangement until the user moves a tab', async () => {
    browser = pages(['p1']);
    terminalTabs = terminalSource(['term-1']);
    await openAll(['a.ts', 'b.ts']);
    await tick();
    expect(persisted).not.toHaveProperty('order');
  });
});

describe('the saved tab arrangement', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  async function openAll(names: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) {
      write(name, name);
      const opened = await pane.openFromUser(project.key, name);
      if (!opened.ok) throw new Error('not opened');
      ids.push(opened.tabId);
    }
    return ids;
  }

  const shown = (): string[] => pane.state().tabs.map((tab) => tab.id);
  // a file tab by its title, the gallery as such, any other tab by its id
  const labels = (): string[] => pane.state().tabs.map((tab) => (tab.kind === 'code' ? tab.title : tab.kind === 'artifactGallery' ? 'gallery' : tab.id));

  async function relaunch(): Promise<void> {
    const saved = persisted!;
    pane.dispose();
    browser = undefined;
    terminalTabs = undefined;
    pane = new EditorPane(paneDeps);
    await pane.restore(saved, []);
  }

  it('puts artifact, design preview, browser page, gallery and terminal tabs back in their arranged place after a relaunch, as they arrive', async () => {
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    const gallery = pane.openArtifactGallery(project.key)!;
    browser = keyedPages([['artifact-1', 'artifact:c1:A'], ['design-1', 'design:c1:D'], ['page-1', 'page:c1:P']]);
    terminalTabs = terminalSource(['term-1'], { 'term-1': 'terminal:K1' });
    expect(labels()).toEqual(['a.ts', 'b.ts', 'gallery', 'artifact-1', 'design-1', 'page-1', 'terminal:term-1']);
    expect(pane.moveTab('artifact-1', 0)).toBe(true);
    expect(pane.moveTab('terminal:term-1', 2)).toBe(true);
    expect(pane.moveTab('page-1', 4)).toBe(true);
    expect(shown()).toEqual(['artifact-1', a, 'terminal:term-1', b, 'page-1', gallery, 'design-1']);
    await tick();

    await relaunch();
    expect(labels()).toEqual(['a.ts', 'b.ts', 'gallery']);
    // each comes back under a new id, its key the same
    browser = keyedPages([['artifact-9', 'artifact:c1:A'], ['design-9', 'design:c1:D'], ['page-9', 'page:c1:P']]);
    pane.browserTabsChanged();
    expect(labels()).toEqual(['artifact-9', 'a.ts', 'b.ts', 'page-9', 'gallery', 'design-9']);
    terminalTabs = terminalSource(['term-5'], { 'term-5': 'terminal:K1' });
    pane.terminalTabsChanged();
    expect(labels()).toEqual(['artifact-9', 'a.ts', 'terminal:term-5', 'b.ts', 'page-9', 'gallery', 'design-9']);
  });

  it("keeps another chat's arranged page tabs in place while the user moves tabs of the chat shown", async () => {
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    const chatA = keyedPages([['pA1', 'page:A:1'], ['pA2', 'page:A:2']]);
    browser = chatA;
    expect(pane.moveTab('pA2', 0)).toBe(true);
    expect(shown()).toEqual(['pA2', a, b, 'pA1']);
    browser = keyedPages([['pB1', 'page:B:1']]);
    pane.browserTabsChanged();
    expect(shown()).toEqual([a, b, 'pB1']);
    expect(pane.moveTab('pB1', 0)).toBe(true);
    expect(shown()).toEqual(['pB1', a, b]);
    browser = chatA;
    pane.browserTabsChanged();
    expect(shown()).toEqual(['pA2', a, b, 'pA1']);
    await tick();

    await relaunch();
    browser = keyedPages([['pA9', 'page:A:2'], ['pA8', 'page:A:1']]);
    expect(labels()).toEqual(['pA9', 'a.ts', 'b.ts', 'pA8']);
    browser = keyedPages([['pB9', 'page:B:1']]);
    expect(labels()).toEqual(['pB9', 'a.ts', 'b.ts']);
  });

  it('drops the key of a tab closed for good, and keeps the key of one hidden because another chat is shown', async () => {
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    const gone = new Set<string>();
    const source = keyedPages([['p1', 'page:A:1'], ['p2', 'page:A:2']], gone);
    browser = source;
    const terminals = terminalSource(['term-1']);
    terminalTabs = terminals;
    expect(pane.moveTab('p2', 0)).toBe(true);
    await tick();
    expect(persisted?.order).toHaveLength(5);
    expect(persisted?.order).toEqual(expect.arrayContaining(['page:A:1', 'page:A:2', 'terminal:term-1']));

    browser = keyedPages([['q1', 'page:B:1']], gone);
    pane.browserTabsChanged();
    await tick();
    expect(persisted?.order).toEqual(expect.arrayContaining(['page:A:1', 'page:A:2']));

    // page:A:1's owner reports it closed while chat B shows
    gone.add('page:A:1');
    pane.browserTabsChanged();
    await tick();
    expect(persisted?.order).not.toContain('page:A:1');
    expect(persisted?.order).toContain('page:A:2');

    await terminals.close(['terminal:term-1']);
    await tick();
    expect(persisted?.order).not.toContain('terminal:term-1');

    await pane.tabAction('close', b!);
    await tick();
    expect(persisted?.order).toHaveLength(2);
    browser = source;
    source.entries = [['p2', 'page:A:2']];
    expect(shown()).toEqual(['p2', a]);
  });

  it("keeps a chat's arranged tabs in place when its conversation reopens in a new view after its core was replaced", async () => {
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    const gone = new Set<string>();
    browser = keyedPages([['art-1', 'artifact:old-chat:A'], ['page-1', 'page:old-chat:P']], gone);
    expect(pane.moveTab('art-1', 0)).toBe(true);
    expect(pane.moveTab('page-1', 2)).toBe(true);
    expect(shown()).toEqual(['art-1', a, 'page-1', b]);
    await tick();

    // the old view closed; its page does not come back, and its artifact tab waits for the new view
    gone.add('page:old-chat:P');
    browser = keyedPages([], gone);
    pane.browserTabsChanged();
    await tick();
    expect(persisted?.order).toContain('artifact:old-chat:A');
    expect(persisted?.order).not.toContain('page:old-chat:P');

    gone.add('artifact:old-chat:A');
    pane.rekeyChat('old-chat', 'new-chat');
    browser = keyedPages([['art-9', 'artifact:new-chat:A']], gone);
    pane.browserTabsChanged();
    await tick();
    expect(shown()).toEqual(['art-9', a, b]);
    expect(persisted?.order).toContain('artifact:new-chat:A');
    expect(persisted?.order?.some((key) => key.includes('old-chat'))).toBe(false);
  });

  it('drops, once a restore finished, the key of a saved tab that did not come back', async () => {
    const [a, b, c] = await openAll(['a.ts', 'b.ts', 'c.ts']);
    expect(pane.moveTab(c!, 0)).toBe(true);
    expect(shown()).toEqual([c, a, b]);
    await tick();
    const keys = persisted!.order!;
    expect(keys).toHaveLength(3);
    fs.rmSync(path.join(projectDir, 'c.ts'));

    await relaunch();
    await tick();
    expect(labels()).toEqual(['a.ts', 'b.ts']);
    expect(persisted?.order).toEqual(keys.slice(1));
  });

  it('keeps the place of a tab whose saved form changed as the restore brought it back', async () => {
    write('a.ts', 'a');
    fs.writeFileSync(path.join(projectDir, 'b.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    const a = { kind: 'code' as const, file: { projectKey: project.key, relativePath: 'a.ts' } };
    const savedAsCode = { kind: 'code' as const, file: { projectKey: project.key, relativePath: 'b.bin' } };
    await pane.restore({ tabs: [a, savedAsCode], active: 0, recent: [], order: [savedTabKey(savedAsCode), savedTabKey(a)] }, []);
    await tick();
    expect(pane.state().tabs.map((tab) => [tab.kind, tab.title])).toEqual([['notDisplayed', 'b.bin'], ['code', 'a.ts']]);
    expect(persisted?.order).toEqual([savedTabKey({ kind: 'notDisplayed', file: savedAsCode.file }), savedTabKey(a)]);
  });

  it('keeps the place of a tab Files renames', async () => {
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    expect(pane.moveTab(b!, 0)).toBe(true);
    await tick();
    await renamed('b.ts', 'c.ts');
    await tick();
    expect(shown()).toEqual([b, a]);
    expect(persisted?.order).toEqual([savedTabKey({ kind: 'code', file: { projectKey: project.key, relativePath: 'c.ts' } }), savedTabKey({ kind: 'code', file: { projectKey: project.key, relativePath: 'a.ts' } })]);
  });

  it('drops the earliest keys of tabs not shown when a move passes the bound, and none of a tab shown', async () => {
    const [, b] = await openAll(['a.ts', 'b.ts']);
    expect(pane.moveTab(b!, 0)).toBe(true);
    await tick();
    const shownKeys = persisted!.order!;
    // another chat's page tabs fill the arrangement to its bound
    const hidden = Array.from({ length: MAX_TAB_ORDER_KEYS - 2 }, (_unused, index) => `page:other-chat:${index}`);
    const saved: PersistedEditor = { ...persisted!, order: [...hidden.slice(0, 3), ...shownKeys, ...hidden.slice(3)] };
    pane.dispose();
    pane = new EditorPane(paneDeps);
    browser = keyedPages([]);
    await pane.restore(saved, []);
    const [c] = await openAll(['c.ts']);
    expect(pane.moveTab(c!, 0)).toBe(true);
    await tick();
    const order = persisted!.order!;
    expect(order).toHaveLength(MAX_TAB_ORDER_KEYS);
    expect(order.slice(0, 5)).toEqual([hidden[1], hidden[2], savedTabKey({ kind: 'code', file: { projectKey: project.key, relativePath: 'c.ts' } }), ...shownKeys]);
    expect(order.at(-1)).toBe(hidden.at(-1));
  });

  it('moves only the artifact keys of a chat whose conversation reopened in a new view, never its page or design keys', async () => {
    await openAll(['a.ts']);
    browser = keyedPages([['art-1', 'artifact:old-chat:A'], ['page-1', 'page:old-chat:P'], ['design-1', 'design:old-chat:D']]);
    expect(pane.moveTab('design-1', 0)).toBe(true);
    await tick();
    // the old view closed and the conversation reopened before any publish
    browser = keyedPages([]);
    pane.rekeyChat('old-chat', 'new-chat');
    await tick();
    expect(persisted?.order).toEqual(expect.arrayContaining(['artifact:new-chat:A', 'page:old-chat:P', 'design:old-chat:D']));
    expect(persisted?.order).not.toContain('page:new-chat:P');
    expect(persisted?.order).not.toContain('design:new-chat:D');
  });

  it("re-keys the arrangement when a root's key changes, so it keeps each tab's place", async () => {
    const [a, b] = await openAll(['a.ts', 'b.ts']);
    const gallery = pane.openArtifactGallery(project.key)!;
    expect(pane.moveTab(gallery, 0)).toBe(true);
    expect(pane.moveTab(b!, 1)).toBe(true);
    await tick();
    const before = persisted!.order!;
    expect(before).toHaveLength(3);

    pane.relocateRoot(project.key, 'moved-key');
    await tick();
    const moved = persisted!.order!;
    expect(moved).toHaveLength(3);
    expect(moved.filter((key) => before.includes(key))).toEqual([]);
    expect(shown()).toEqual([gallery, b, a]);

    pane.relocateRoot('moved-key', project.key);
    await tick();
    expect(persisted?.order).toEqual(before);
  });
});

describe('tabs their owners reopen at a relaunch', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const repo = (): { projectKey: string; root: string } => ({ projectKey: project.key, root: '' });
  // what each owner saves of its tab: identities only
  const forms = (): Record<'diff' | 'changes' | 'timeline' | 'merge' | 'jobLog' | 'review', OwnedTab> => ({
    diff: { kind: 'diff', repo: repo(), diff: { op: 'change', path: 'a.ts', group: 'workingTree' } },
    changes: { kind: 'changes', repo: repo(), changes: { op: 'group', group: 'workingTree' } },
    timeline: { kind: 'timeline', repo: repo(), repoPath: 'a.ts' },
    merge: { kind: 'merge', repo: repo(), repoPath: 'm.ts' },
    jobLog: { kind: 'jobLog', repo: repo(), host: 'gitlab.com', jobId: 9203 },
    review: { kind: 'review', chat: 'panel-1', scope: 'chat' },
  });

  // each owner's open path as ScmHost, JobLogTabs and ChatReviewHost call it; undefined when the pane took no tab
  async function open(tab: OwnedTab, opts: TabOpen): Promise<string | undefined> {
    switch (tab.kind) {
      case 'diff': {
        const file = path.join(projectDir, 'a.ts');
        await pane.showDiff((name) => `${name} (Working Tree)`, file, { name: 'a.ts', content: 'index text' }, { path: file }, { ...opts, scm: { repoId: 'repo-1' } });
        return pane.state().tabs.find((shown) => shown.kind === 'diff')?.id;
      }
      case 'changes':
        return pane.showChanges({ title: 'proj: Changes', changes: { repoId: 'repo-1', source: { kind: 'workingTree' }, entries: [] } }, opts);
      case 'timeline':
        return pane.showTimeline({ repoId: 'repo-1', path: tab.repoPath }, `Timeline: ${tab.repoPath}`, opts);
      case 'merge': {
        const opened = await documents.openProjectFile(project.key, tab.repoPath);
        if (!opened.ok) throw new Error('not opened');
        return pane.showMerge({ repoId: 'repo-1', path: tab.repoPath }, opened.document, `Merging: ${tab.repoPath}`, opts);
      }
      case 'jobLog':
        return pane.showJobLog({ repoId: 'repo-1', jobId: tab.jobId, jobName: 'unit', state: 'passed' }, opts);
      case 'review':
        return pane.showReview({ reviewId: 'review-1', title: 'Changes: Fix it', scope: tab.scope, entries: [], shellChangesNotListed: false, draftsKey: 'session-1', comments: [], staleComments: [] }, opts);
    }
  }

  // the owners reopen what they saved, in the place restore names
  const owners = (): void => {
    reopenOwned = (saved, restore) => open(saved, { focus: false, restore, saved }).then(() => undefined);
  };

  async function relaunch(): Promise<void> {
    const saved = persisted!;
    pane.dispose();
    pane = new EditorPane(paneDeps);
    await pane.restore(saved, []);
  }

  const kinds = (): string[] => pane.state().tabs.map((tab) => (tab.kind === 'code' ? tab.title : tab.kind));
  const focusEvents = (from: number): string[] => events.slice(from).filter((event) => event.startsWith('focus:'));
  const fileTab = (relativePath: string) => ({ kind: 'code' as const, file: { projectKey: project.key, relativePath } });

  it('saves each kind as its owner names it, and reopens it through its owner in its saved place, without focus, once the owners are ready', async () => {
    write('a.ts', 'a');
    write('m.ts', 'm');
    write('b.ts', 'b');
    await pane.openFromUser(project.key, 'b.ts');
    for (const tab of Object.values(forms())) await open(tab, { focus: true, saved: tab });
    await tick();
    expect(persisted!.tabs).toEqual([fileTab('b.ts'), ...Object.values(forms())]);
    expect(persisted!.active).toBe(6);

    owners();
    await relaunch();
    const from = events.length;
    // nothing reaches an owner before the window is ready, and every saved tab keeps its place meanwhile
    expect(kinds()).toEqual(['b.ts']);
    await tick();
    expect(persisted!.tabs).toEqual([fileTab('b.ts'), ...Object.values(forms())]);

    await pane.ownersReady();
    expect(kinds()).toEqual(['b.ts', 'diff', 'changes', 'timeline', 'merge', 'jobLog', 'review']);
    expect(pane.state().activeTabId).toBe(pane.state().tabs.at(-1)!.id);
    expect(focusEvents(from)).toEqual([]);
    await tick();
    expect(persisted!.tabs).toEqual([fileTab('b.ts'), ...Object.values(forms())]);
  });

  it('keeps no tab its owner saved nothing of, as a diff of content a chat showed', async () => {
    write('a.ts', 'a');
    const file = path.join(projectDir, 'a.ts');
    await pane.showDiff((name) => `${name} (proposed)`, file, { path: file }, { name: 'a.ts', content: 'agent text' }, { focus: false });
    pane.showChanges({ title: 'proj: Changes', changes: { repoId: 'repo-1', source: { kind: 'index' }, entries: [] } }, { focus: false });
    await tick();
    expect(persisted!.tabs).toEqual([]);
  });

  it('keeps a waiting tab in its arranged place and its order key, and puts it back there once its owner can tell', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    await pane.openFromUser(project.key, 'a.ts');
    await pane.openFromUser(project.key, 'b.ts');
    const diff = await open(forms().diff, { focus: true, saved: forms().diff });
    expect(pane.moveTab(diff!, 0)).toBe(true);
    await tick();
    const keys = persisted!.order!;
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBe(savedTabKey(forms().diff));

    await relaunch();
    await pane.ownersReady();
    expect(kinds()).toEqual(['a.ts', 'b.ts']);
    await pane.tabAction('activate', pane.state().tabs[0]!.id);
    await tick();
    expect(persisted!.order).toEqual(keys);
    expect(persisted!.tabs.map((tab) => tab.kind)).toEqual(['diff', 'code', 'code']);

    owners();
    await pane.reopenSaved();
    expect(kinds()).toEqual(['diff', 'a.ts', 'b.ts']);
    await tick();
    expect(persisted!.order).toEqual(keys);
  });

  it('drops a saved tab whose source is gone, logged, with its order key, and keeps the rest in place', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    await pane.openFromUser(project.key, 'a.ts');
    await pane.openFromUser(project.key, 'b.ts');
    await open(forms().diff, { focus: true, saved: forms().diff });
    await open(forms().changes, { focus: true, saved: forms().changes });
    const timeline = await open(forms().timeline, { focus: true, saved: forms().timeline });
    expect(pane.moveTab(timeline!, 0)).toBe(true);
    await tick();
    const keys = persisted!.order!;

    // the change left its group, and the changes tab's repository is gone
    reopenOwned = (saved, restore) => {
      if (saved.kind === 'diff') return Promise.resolve();
      if (saved.kind === 'changes') return Promise.reject(new Error('the repository is gone'));
      return open(saved, { focus: false, restore, saved }).then(() => undefined);
    };
    await relaunch();
    await pane.ownersReady();
    expect(kinds()).toEqual(['timeline', 'a.ts', 'b.ts']);
    expect(paneLog).toEqual(expect.arrayContaining(['[editor] dropping a saved diff tab: its source is gone', '[editor] dropping a saved changes tab: the repository is gone']));
    await tick();
    expect(persisted!.order).toEqual(keys.filter((key) => key !== savedTabKey(forms().diff) && key !== savedTabKey(forms().changes)));
    expect(persisted!.tabs.map((tab) => tab.kind)).toEqual(['timeline', 'code', 'code']);
  });

  it('leaves the active tab the user chose since the restore, and shows no pane and moves no focus for a reopened tab', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    await pane.openFromUser(project.key, 'a.ts');
    await pane.openFromUser(project.key, 'b.ts');
    await open(forms().timeline, { focus: true, saved: forms().timeline });
    await tick();
    owners();
    await relaunch();
    const a = pane.state().tabs.find((tab) => tab.title === 'a.ts')!.id;
    await pane.tabAction('activate', a);
    const from = events.length;
    await pane.ownersReady();
    expect(kinds()).toEqual(['a.ts', 'b.ts', 'timeline']);
    expect(pane.state().activeTabId).toBe(a);
    expect(focusEvents(from)).toEqual([]);
    expect(events.slice(from)).not.toContain('showPane');
  });

  it('takes over a tab the user opened again before its owner could tell, keeping one tab for it', async () => {
    write('a.ts', 'a');
    await pane.openFromUser(project.key, 'a.ts');
    await open(forms().timeline, { focus: true, saved: forms().timeline });
    await tick();
    owners();
    await relaunch();
    const user = await open(forms().timeline, { focus: true, saved: forms().timeline });
    await pane.ownersReady();
    expect(kinds()).toEqual(['a.ts', 'timeline']);
    expect(pane.state().tabs[1]!.id).toBe(user);
    await tick();
    expect(persisted!.tabs.map((tab) => tab.kind)).toEqual(['code', 'timeline']);
  });

  it('takes over a tab of every kind the user opened again before its owner could tell, keeping one tab for each in its saved place', async () => {
    write('a.ts', 'a');
    write('m.ts', 'm');
    write('b.ts', 'b');
    for (const tab of Object.values(forms())) await open(tab, { focus: true, saved: tab });
    await pane.openFromUser(project.key, 'b.ts');
    expect(pane.moveTab(pane.state().tabs.at(-1)!.id, 0)).toBe(true);
    await tick();
    const keys = persisted!.order!;
    owners();
    await relaunch();
    const user: Array<string | undefined> = [];
    for (const tab of Object.values(forms())) user.push(await open(tab, { focus: true, saved: tab }));
    await pane.ownersReady();
    expect(kinds()).toEqual(['b.ts', 'diff', 'changes', 'timeline', 'merge', 'jobLog', 'review']);
    expect(pane.state().tabs.slice(1).map((tab) => tab.id)).toEqual(user);
    await tick();
    expect(persisted!.tabs).toEqual([fileTab('b.ts'), ...Object.values(forms())]);
    expect(persisted!.order).toEqual(keys);
  });

  it('shows what the owner opens now in the tab it reuses for the same saved request, and keeps a merge\'s new document', async () => {
    write('m.ts', 'm');
    const tabOf = (id: string | undefined) => pane.state().tabs.find((tab) => tab.id === id)!;
    const changes = pane.showChanges({ title: 'proj: Changes', changes: { repoId: 'repo-1', source: { kind: 'workingTree' }, entries: [] } }, { focus: true, saved: forms().changes });
    expect(pane.showChanges({ title: 'proj: Changes', changes: { repoId: 'repo-2', source: { kind: 'workingTree' }, entries: [] } }, { focus: true, saved: forms().changes })).toBe(changes);
    expect(tabOf(changes).changes?.repoId).toBe('repo-2');
    const timeline = pane.showTimeline({ repoId: 'repo-1', path: 'a.ts' }, 'Timeline: a.ts', { focus: true, saved: forms().timeline });
    expect(pane.showTimeline({ repoId: 'repo-2', path: 'a.ts' }, 'Timeline: a.ts', { focus: true, saved: forms().timeline })).toBe(timeline);
    expect(tabOf(timeline).timeline?.repoId).toBe('repo-2');
    const job = pane.showJobLog({ repoId: 'repo-1', jobId: 9203, jobName: 'unit', state: 'passed' }, { focus: true, saved: forms().jobLog });
    expect(pane.showJobLog({ repoId: 'repo-2', jobId: 9203, jobName: 'unit', state: 'running' }, { focus: true, saved: forms().jobLog })).toBe(job);
    expect(tabOf(job).jobLog).toMatchObject({ repoId: 'repo-2', state: 'running' });
    const opened = await documents.openProjectFile(project.key, 'm.ts');
    if (!opened.ok) throw new Error('not opened');
    const merge = pane.showMerge({ repoId: 'repo-1', path: 'm.ts' }, opened.document, 'Merging: m.ts', { focus: true, saved: forms().merge });
    const next = documents.openMemory('m.ts', 'm', { untitled: false });
    expect(pane.showMerge({ repoId: 'repo-2', path: 'm.ts' }, next, 'Merging: m.ts', { focus: true, saved: forms().merge })).toBe(merge);
    expect(tabOf(merge).documentId).toBe(next.id);
    expect(tabOf(merge).merge).toMatchObject({ repoId: 'repo-2' });
    expect(documents.get(next.id)).toBeDefined();
    expect(documents.get(opened.document.id)).toBeUndefined();
    expect(kinds()).toEqual(['changes', 'timeline', 'jobLog', 'merge']);
  });

  it('publishes with a job log tab why its Add to Chat is off, again when the chat it reaches changes, and saves none of it', async () => {
    const job = pane.showJobLog({ repoId: 'repo-1', jobId: 9203, jobName: 'unit', state: 'passed' }, { focus: true, saved: forms().jobLog });
    await tick();
    expect(states.at(-1)!.tabs.find((tab) => tab.id === job)!.jobLog).not.toHaveProperty('addToChatRefusal');
    chatRefusals.set('repo-1', 'prod-1 runs an older Damocles that cannot take CI in a chat.');
    pane.chatTargetChanged();
    await tick();
    expect(states.at(-1)!.tabs.find((tab) => tab.id === job)!.jobLog?.addToChatRefusal).toBe('prod-1 runs an older Damocles that cannot take CI in a chat.');
    expect(pane.jobLogTab(job!)).not.toHaveProperty('addToChatRefusal');
    expect(persisted!.tabs).toEqual([forms().jobLog]);
  });

  it('publishes with a job log tab why Copy log and Add to Chat are off while it holds no log, again once it holds one', async () => {
    const job = pane.showJobLog({ repoId: 'repo-1', jobId: 9203, jobName: 'unit', state: 'running' }, { focus: true, saved: forms().jobLog });
    await tick();
    expect(states.at(-1)!.tabs.find((tab) => tab.id === job)!.jobLog?.noLog).toBe('Damocles has not read this job\'s log yet.');
    heldLogs.add(job!);
    pane.jobLogHeldChanged(job!);
    await tick();
    expect(states.at(-1)!.tabs.find((tab) => tab.id === job)!.jobLog).not.toHaveProperty('noLog');
    expect(pane.jobLogTab(job!)).not.toHaveProperty('noLog');
    expect(persisted!.tabs).toEqual([forms().jobLog]);
  });

  it('opens a diff the user opens again in the tab already showing it, and frees the sides it read for it', async () => {
    write('a.ts', 'a');
    const memory = vi.spyOn(documents, 'openMemory');
    const first = await open(forms().diff, { focus: true, saved: forms().diff });
    const again = await open(forms().diff, { focus: true, saved: forms().diff });
    expect(kinds()).toEqual(['diff']);
    expect(again).toBe(first);
    const [kept, read] = memory.mock.results.map((result) => (result.value as TextDocument).id);
    expect(documents.get(kept!)).toBeDefined();
    expect(documents.get(read!)).toBeUndefined();
  });

  it('adds no tab for an owner\'s late answer to a saved tab the pane no longer awaits, and frees what the owner opened for it', async () => {
    write('a.ts', 'a');
    write('m.ts', 'm');
    await pane.openFromUser(project.key, 'a.ts');
    for (const tab of Object.values(forms())) await open(tab, { focus: true, saved: tab });
    await pane.tabAction('activate', pane.state().tabs[0]!.id);
    await tick();
    // each owner answers its reopen before it shows the tab, so the pane settles the entry as gone first
    const late: Array<[OwnedTab, string]> = [];
    reopenOwned = (saved, restore) => {
      late.push([saved, restore]);
      return Promise.resolve();
    };
    await relaunch();
    await pane.ownersReady();
    expect(kinds()).toEqual(['a.ts']);
    const memory = vi.spyOn(documents, 'openMemory');
    const projectFiles = vi.spyOn(documents, 'openProjectFile');
    for (const [saved, restore] of late) expect(await open(saved, { focus: false, restore, saved })).toBeUndefined();
    expect(kinds()).toEqual(['a.ts']);
    expect(memory).toHaveBeenCalled();
    for (const result of memory.mock.results) expect(documents.get((result.value as TextDocument).id)).toBeUndefined();
    const merge = await Promise.all(projectFiles.mock.results.map((result) => result.value as ReturnType<DocumentService['openProjectFile']>));
    const mergeDocuments = merge.flatMap((opened) => (opened.ok && opened.document.name === 'm.ts' ? [opened.document.id] : []));
    expect(mergeDocuments).not.toEqual([]);
    for (const id of mergeDocuments) expect(documents.get(id)).toBeUndefined();
    await tick();
    expect(persisted!.tabs).toEqual([fileTab('a.ts')]);
  });

  it('follows the job its log tab moved to and the scope its review shows in what it saves', async () => {
    const jobLog = forms().jobLog;
    const review = forms().review;
    const job = await open(jobLog, { focus: true, saved: jobLog });
    await open(review, { focus: true, saved: review });
    pane.updateJobLog(job!, { repoId: 'repo-1', jobId: 9300, jobName: 'unit', state: 'pending' });
    pane.updateReview({ reviewId: 'review-1', title: 'Changes: Fix it', scope: 'turn', entries: [], shellChangesNotListed: false, draftsKey: 'session-1', comments: [], staleComments: [] });
    await tick();
    expect(persisted!.tabs).toEqual([{ ...jobLog, jobId: 9300 }, { ...review, scope: 'turn' }]);
  });

  it('names a moved root in what it saves of a reopened tab and of a waiting one, keeping their places', async () => {
    write('a.ts', 'a');
    await pane.openFromUser(project.key, 'a.ts');
    const timeline = await open(forms().timeline, { focus: true, saved: forms().timeline });
    await open(forms().diff, { focus: true, saved: forms().diff });
    expect(pane.moveTab(timeline!, 0)).toBe(true);
    await tick();
    await relaunch();
    reopenOwned = (saved, restore) => (saved.kind === 'diff' ? 'wait' : open(saved, { focus: false, restore, saved }).then(() => undefined));
    await pane.ownersReady();
    pane.relocateRoot(project.key, 'moved-key');
    await tick();
    const moved = (tab: OwnedTab): OwnedTab => ({ ...tab, repo: { projectKey: 'moved-key', root: '' } }) as OwnedTab;
    const movedFile = { kind: 'code' as const, file: { projectKey: 'moved-key', relativePath: 'a.ts' } };
    expect(persisted!.tabs).toEqual([moved(forms().timeline), movedFile, moved(forms().diff)]);
    expect(persisted!.order).toEqual([savedTabKey(moved(forms().timeline)), savedTabKey(movedFile), savedTabKey(moved(forms().diff))]);
  });

  it('restores the other tabs when one saved tab throws, and still drops the key of a tab closed afterwards', async () => {
    write('a.ts', 'a');
    write('b.ts', 'b');
    write('c.ts', 'c');
    for (const name of ['a.ts', 'b.ts', 'c.ts']) await pane.openFromUser(project.key, name);
    expect(pane.moveTab(pane.state().tabs[2]!.id, 0)).toBe(true);
    await tick();
    const keys = persisted!.order!;
    const broken: BackupRecord = { backupId: '3f8fad5b-d9cb-469f-a165-70867728950e', name: 'notes.md', languageId: 'markdown', encoding: 'utf8', bom: false, eol: '\n', text: 'notes', target: { kind: 'untitled' } };
    const saved: PersistedEditor = { ...persisted!, tabs: [{ kind: 'untitled', backupId: broken.backupId }, ...persisted!.tabs], active: null };
    pane.dispose();
    pane = new EditorPane(paneDeps);
    vi.spyOn(documents, 'restoreBuffer').mockImplementation(() => {
      throw new Error('the disk went away');
    });
    await pane.restore(saved, [broken]);
    expect(kinds()).toEqual(['c.ts', 'a.ts', 'b.ts']);
    expect(paneLog.some((line) => line.includes('the disk went away'))).toBe(true);

    await pane.tabAction('close', pane.state().tabs.find((tab) => tab.title === 'b.ts')!.id);
    await tick();
    expect(persisted!.order).toEqual(keys.filter((key) => key !== savedTabKey(fileTab('b.ts'))));
  });
});

describe('media tabs', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const mediaTab = (): ShellEditorTab => pane.state().tabs.find((tab) => tab.kind === 'media')!;

  it('opens a project video in a media tab that names its file, which FileViewers hears of with its document', async () => {
    write('clips/demo.mp4', 'not decoded here');
    const opened = await pane.openFromUser(project.key, 'clips/demo.mp4');
    if (!opened.ok) throw new Error(opened.reason);
    const tab = mediaTab();
    expect(tab).toMatchObject({ id: opened.tabId, kind: 'media', title: 'demo.mp4', projectKey: project.key, relativePath: 'clips/demo.mp4', revealable: true, dirty: false, readOnly: true, conflict: false, viewer: { kind: 'media', status: 'loading', disk: 'current' } });
    expect(tab.deleted).toBeUndefined();
    expect(documents.get(tab.documentId!)?.kind).toBe('media');
    expect(viewerSync).toEqual({ tabs: [{ tabId: opened.tabId, documentId: tab.documentId, format: 'media' }], active: opened.tabId });
    // a second open shows the same tab
    expect(await pane.openFromUser(project.key, 'clips/demo.mp4')).toEqual(opened);
    expect(pane.focusPage(opened.tabId)).toBe(true);
    expect(events).toContain(`focusViewer:${opened.tabId}`);
  });

  it('marks the tab changed or deleted on disk as its document is', async () => {
    const file = write('song.mp3', 'one');
    await pane.openFromUser(project.key, 'song.mp3');
    const documentId = mediaTab().documentId!;
    fs.writeFileSync(file, 'longer');
    await documents.readRange(documentId, 0, 1);
    expect(mediaTab()).toMatchObject({ conflict: true });
    expect(mediaTab().deleted).toBeUndefined();
    fs.writeFileSync(file, 'one');
    await documents.repin(documentId);
    fs.rmSync(file);
    await documents.readRange(documentId, 0, 1);
    expect(mediaTab()).toMatchObject({ conflict: false, deleted: true });
  });

  it('saves a media tab by its project file alone and restores it as a media tab', async () => {
    write('clips/demo.webm', 'x');
    await pane.openFromUser(project.key, 'clips/demo.webm');
    await tick();
    const file = { projectKey: project.key, relativePath: 'clips/demo.webm' };
    expect(persisted?.tabs).toEqual([{ kind: 'media', file }]);
    const restored = new EditorPane(paneDeps);
    await restored.restore({ tabs: [{ kind: 'media', file }], active: 0, recent: [] }, []);
    expect(restored.state().tabs.map((tab) => [tab.kind, tab.relativePath])).toEqual([['media', 'clips/demo.webm']]);
    restored.dispose();
  });

  it('opens a video outside every project in a media tab, saves it by its path and restores it as a media tab', async () => {
    const file = path.join(root, 'elsewhere', 'clip.mp4');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    expect(await pane.openPathFromUser('local', file, {})).toBe(true);
    expect(mediaTab()).toMatchObject({ kind: 'media', title: 'clip.mp4' });
    expect(documents.get(mediaTab().documentId!)).toMatchObject({ kind: 'media', location: { path: file, outside: 'path' } });
    await tick();
    expect(persisted?.tabs).toEqual([{ kind: 'media', path: file }]);
    const restored = new EditorPane(paneDeps);
    await restored.restore({ tabs: [{ kind: 'media', path: file }], active: 0, recent: [] }, []);
    expect(restored.state().tabs.map((tab) => [tab.kind, tab.title])).toEqual([['media', 'clip.mp4']]);
    restored.dispose();
  });

  it('restores a remote media tab as its offline placeholder, which becomes the media document once the host connects', async () => {
    write('clips/demo.mp4', 'x');
    const remote: Project = { key: projectKeyOf({ kind: 'loopback' }, folderKey(projectDir)), fsPath: projectDir, name: 'proj' };
    roots = [remote];
    loopbackUp = false;
    await pane.restore({ tabs: [{ kind: 'media', file: { projectKey: remote.key, relativePath: 'clips/demo.mp4' } }], active: 0, recent: [] }, []);
    const placeholder = mediaTab();
    expect(documents.content(placeholder.documentId!)).toMatchObject({ kind: 'offline' });
    expect(placeholder.viewer).toMatchObject({ status: 'offline' });
    loopbackUp = true;
    documents.connectionsChanged();
    await vi.waitFor(() => expect(documents.get(mediaTab().documentId!)?.kind).toBe('media'));
    expect(mediaTab().id).toBe(placeholder.id);
    expect(viewerSync?.tabs).toEqual([{ tabId: placeholder.id, documentId: mediaTab().documentId, format: 'media' }]);
  });
});

describe('PDF tabs', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const pdfTab = (): ShellEditorTab => pane.state().tabs.find((tab) => tab.kind === 'pdf')!;

  it('opens a project PDF in a PDF tab, which FileViewers hears of as a PDF', async () => {
    write('docs/lease-agreement.pdf', '%PDF-1.7 not parsed here');
    const opened = await pane.openFromUser(project.key, 'docs/lease-agreement.pdf');
    if (!opened.ok) throw new Error(opened.reason);
    const tab = pdfTab();
    expect(tab).toMatchObject({ id: opened.tabId, kind: 'pdf', title: 'lease-agreement.pdf', readOnly: true, dirty: false, viewer: { kind: 'pdf', status: 'loading', page: 0, zoom: 'fit-width' } });
    expect(documents.get(tab.documentId!)?.kind).toBe('pdf');
    expect(viewerSync).toEqual({ tabs: [{ tabId: opened.tabId, documentId: tab.documentId, format: 'pdf' }], active: opened.tabId });
  });

  it('saves a PDF tab by its file alone, never a page, zoom or password, and restores it as a PDF tab', async () => {
    write('docs/lease-agreement.pdf', '%PDF-1.7');
    await pane.openFromUser(project.key, 'docs/lease-agreement.pdf');
    await tick();
    const file = { projectKey: project.key, relativePath: 'docs/lease-agreement.pdf' };
    expect(persisted?.tabs).toEqual([{ kind: 'pdf', file }]);
    const restored = new EditorPane(paneDeps);
    await restored.restore({ tabs: [{ kind: 'pdf', file }], active: 0, recent: [] }, []);
    const tab = restored.state().tabs[0]!;
    expect([tab.kind, tab.relativePath]).toEqual(['pdf', 'docs/lease-agreement.pdf']);
    expect(tab.viewer).toMatchObject({ kind: 'pdf', page: 0, zoom: 'fit-width' });
    restored.dispose();
  });

  it('restores a PDF tab a release before PDF tabs saved as a binary notice as a PDF tab', async () => {
    write('docs/old.pdf', '%PDF-1.4');
    await pane.restore({ tabs: [{ kind: 'notDisplayed', file: { projectKey: project.key, relativePath: 'docs/old.pdf' } }], active: 0, recent: [] }, []);
    expect(pdfTab()).toMatchObject({ kind: 'pdf', title: 'old.pdf' });
  });

  describe('with filled fields', () => {
    const CLOSE_QUESTION = {
      severity: 'warning',
      message: 'Do you want to save a copy of lease-agreement.pdf with the filled fields?',
      detail: 'The original file never changes. The filled fields are lost if you don\'t save a copy.',
      actions: ['Save a Copy…', 'Don\'t Save'],
      cancelLabel: 'Cancel',
      defaultAction: 0,
    };

    // a PDF tab whose view reported an edit
    const filledPdf = async (name = 'lease-agreement.pdf'): Promise<string> => {
      write(`docs/${name}`, '%PDF-1.7');
      const opened = await pane.openFromUser(project.key, `docs/${name}`);
      if (!opened.ok) throw new Error(opened.reason);
      filledTabs.add(opened.tabId);
      pane.viewersChanged();
      return opened.tabId;
    };

    it('marks the tab dirty from FileViewers, not from the document', async () => {
      const tabId = await filledPdf();
      expect(pdfTab()).toMatchObject({ id: tabId, dirty: true, viewer: { filled: true } });
      filledTabs.clear();
      pane.viewersChanged();
      expect(pdfTab().dirty).toBe(false);
    });

    it('asks Save a Copy…, Don\'t Save or Cancel on close; Escape keeps the tab and Don\'t Save closes it', async () => {
      const tabId = await filledPdf();
      answers = [undefined];
      await pane.tabAction('close', tabId);
      expect(asked).toEqual([CLOSE_QUESTION]);
      expect(pdfTab()?.id).toBe(tabId);
      answers = [1];
      await pane.tabAction('close', tabId);
      expect(pane.state().tabs).toEqual([]);
      expect(copiesRun).toEqual([]);
    });

    it('closes after Save a Copy… only once the copy is saved', async () => {
      const tabId = await filledPdf();
      copyOutcomes = ['cancelled'];
      answers = [0];
      await pane.tabAction('close', tabId);
      expect(copiesRun).toEqual([tabId]);
      expect(pdfTab()?.id).toBe(tabId);
      answers = [0];
      await pane.tabAction('close', tabId);
      expect(copiesRun).toEqual([tabId, tabId]);
      expect(pane.state().tabs).toEqual([]);
    });

    it('asks again on close and quit when a saved copy holds none of the fields', async () => {
      const tabId = await filledPdf();
      copiesMissingFields = 1;
      answers = [0, undefined];
      await pane.tabAction('close', tabId);
      expect(copiesRun).toEqual([tabId]);
      expect(asked).toHaveLength(2);
      expect(pdfTab()?.id).toBe(tabId);
      copiesMissingFields = 1;
      pdfAnswers = ['save'];
      expect(await pane.release()).toBe(true);
      expect(copiesRun).toEqual([tabId, tabId, tabId]);
      expect(filledTabs.size).toBe(0);
    });

    it('asks nothing on close once no field is unsaved', async () => {
      const tabId = await filledPdf();
      filledTabs.clear();
      await pane.tabAction('close', tabId);
      expect(asked).toEqual([]);
      expect(pane.state().tabs).toEqual([]);
    });

    it('asks the filled PDFs\' question on quit even with "Reopen where I left off" on, and Cancel keeps the app open', async () => {
      restoreLayout = true;
      const tabId = await filledPdf();
      pdfAnswers = ['cancel'];
      expect(await pane.release()).toBe(false);
      expect(pane.isReleased).toBe(false);
      expect(pdfQuestions).toEqual([[{ name: 'lease-agreement.pdf', where: { kind: 'folder', path: path.join(projectDir, 'docs') } }]]);
      expect(asked).toEqual([]);
      pdfAnswers = ['discard'];
      expect(await pane.release()).toBe(true);
      expect(copiesRun).toEqual([]);
      expect(pdfTab()?.id).toBe(tabId);
    });

    it('names a filled PDF and its folder in the quit question with their hidden characters shown', async () => {
      write('do\u200Bcs/a\u202Efdp.pdf', '%PDF-1.7');
      const opened = await pane.openFromUser(project.key, 'do\u200Bcs/a\u202Efdp.pdf');
      if (!opened.ok) throw new Error(opened.reason);
      filledTabs.add(opened.tabId);
      pane.viewersChanged();
      pdfAnswers = ['cancel'];
      expect(await pane.release()).toBe(false);
      expect(pdfQuestions).toEqual([[{ name: 'a\\u{202E}fdp.pdf', where: { kind: 'folder', path: path.join(projectDir, 'do\\u{200B}cs') } }]]);
    });

    it('Save Copies… saves each filled PDF in turn, and a cancelled one cancels the quit', async () => {
      const first = await filledPdf('a.pdf');
      const second = await filledPdf('b.pdf');
      pdfAnswers = ['save'];
      copyOutcomes = ['saved', 'cancelled'];
      expect(await pane.release()).toBe(false);
      expect(copiesRun).toEqual([first, second]);
      pdfAnswers = ['save'];
      expect(await pane.release()).toBe(true);
      expect(pdfQuestions.at(-1)!.map((row) => row.name)).toEqual(['b.pdf']);
      expect(copiesRun).toEqual([first, second, second]);
    });

    it('asks the filled PDFs\' question before the text question with restore off, then the text question unchanged', async () => {
      restoreLayout = false;
      await filledPdf();
      write('a.ts', 'disk');
      const opened = await pane.openFromUser(project.key, 'a.ts');
      if (!opened.ok) throw new Error('not opened');
      const document = textOf(opened.tabId);
      pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
      pdfAnswers = ['discard'];
      answers = [undefined];
      expect(await pane.release()).toBe(false);
      expect(pdfQuestions).toHaveLength(1);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ message: 'Do you want to save the changes you made to a.ts?', actions: ['Save', 'Don\'t Save'] });
    });

    it('Remove Project asks about a filled PDF of the project, and Cancel keeps it', async () => {
      const tabId = await filledPdf();
      answers = [undefined];
      expect(await pane.confirmCloseRoot(project.key)).toBeUndefined();
      expect(asked).toEqual([CLOSE_QUESTION]);
      answers = [1];
      const answered = await pane.confirmCloseRoot(project.key);
      expect(answered).toBeDefined();
      expect(pane.closeRoot(project.key, answered!)).toBe(true);
      expect(pane.state().tabs.some((tab) => tab.id === tabId)).toBe(false);
    });
  });
});
