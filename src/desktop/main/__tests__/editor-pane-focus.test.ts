import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { folderKey } from '../../../core/workspace-folders/folder-key';
import { englishText } from '../../../shared/localized-text';
import { EDITOR_CONFIRM_DOCUMENT_BYTES } from '../../../shared/types/messages';
import type { Project } from '../../local-services/confine';
import { DocumentService } from '../documents/document-service';
import { EditorPane, type EditorPaneDeps } from '../editor-pane';
import { OpenFocus } from '../open-focus';
import { noSessionFiles, testWorkspaces, unretainedSpellings } from './test-workspaces';

let root: string;
let project: Project;
let documents: DocumentService;
let pane: EditorPane;
let openFocus: OpenFocus;
let events: string[];

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-pane-focus-')));
  const projectDir = path.join(root, 'proj');
  fs.mkdirSync(projectDir);
  project = { key: folderKey(projectDir), fsPath: projectDir, name: 'proj' };
  const platform = createFakePlatform();
  const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
  events = [];
  openFocus = new OpenFocus(() => undefined);
  documents = new DocumentService({
    spellings: unretainedSpellings(),
    sessionFiles: noSessionFiles,
    render: englishText,
    hostLabel: (authority) => ({ hostId: authority, name: authority }),
    uploadsConflicted: () => undefined,
    warn: () => undefined,
    reopen: () => undefined,
    authorityOs: () => process.platform,
    projects: () => [project],
    workspaces: testWorkspaces({ watchers: platform.fileWatchers }),
    // the user answers Overwrite with a click in the overlay
    ask: () => openFocus.question(async () => {
      userClicks();
      return 0;
    }),
    t,
    log: () => undefined,
    pickSavePath: async () => undefined,
    backups: { changed: () => undefined, writeNow: async () => true, remove: () => undefined },
    settings: { locate: () => path.join(root, 'settings.json'), save: async () => ({ ok: false, error: { message: 'unused' }, conflict: false }) },
  });
  pane = new EditorPane({
    authorityOs: () => process.platform,
    wslDistro: () => undefined,
    documents,
    settings: platform.settings,
    ask: async () => undefined,
    askFilledPdfs: async () => 'cancel',
    t,
    render: englishText,
    log: () => undefined,
    restoreLayout: () => true,
    persist: () => undefined,
    flushBackups: async () => undefined,
    logsDir: path.join(root, 'logs'),
    sendState: () => undefined,
    sendDocument: () => undefined,
    sendCommand: () => undefined,
    sendFlush: () => false,
    openFocus,
    focusTab: (tabId) => events.push(`focus:${titleOf(tabId)}`),
    revealLine: (tabId, line) => events.push(`reveal:${titleOf(tabId)}:${line}`),
    showPane: () => events.push('showPane'),
    hidePane: () => undefined,
    showPaneBeside: () => undefined,
    projects: () => [project],
    copy: async () => undefined,
    reveal: async () => undefined,
    mention: async () => undefined,
    browser: () => undefined,
    terminals: () => undefined,
    htmlPreviews: { state: () => ({ status: 'loading', trusted: false }), tabsChanged: () => undefined, focusPage: () => false },
    fileViewers: { state: () => ({ kind: 'media', status: 'loading', disk: 'current' }), viewerTabsChanged: () => undefined, focusPage: () => false, filled: () => false, saveCopy: async () => 'cancelled' },
    warn: () => undefined,
    error: (message) => events.push(message),
    hostName: (authority) => authority,
    searchEditorClosed: () => undefined,
    reviewClosed: () => undefined,
    openChanges: async () => undefined,
    gitOf: () => undefined,
    designScreens: { is: () => false, preview: async () => undefined },
    worktreeBranch: () => undefined,
    awaitsRegistry: () => false,
    reopen: () => 'wait',
    addToChatRefusal: () => undefined,
    noJobLog: () => undefined,
  } satisfies EditorPaneDeps);
});

afterEach(() => {
  vi.restoreAllMocks();
  pane.dispose();
  documents.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

const titleOf = (tabId: string): string => pane.state().tabs.find((tab) => tab.id === tabId)!.title;
const activeTitle = (): string | undefined => pane.state().tabs.find((tab) => tab.id === pane.state().activeTabId)?.title;
const userTypes = (): void => openFocus.keyInput({ type: 'keyDown', key: 'h', isAutoRepeat: false }, false);
const userClicks = (): void => openFocus.mouseInput({ type: 'mouseDown', clickCount: 1 });

function write(name: string, content: string): string {
  const file = path.join(project.fsPath, name);
  fs.writeFileSync(file, content);
  return file;
}

type Reads = 'openProjectFile' | 'openNamedPath' | 'openResolvedPath' | 'openSettingsFile' | 'openHostSettings' | 'openLog' | 'openAnyway' | 'overwrite' | 'revert' | 'diskText';

// The document service's call waits for the release, as a slow disk's or host's does.
function hold(method: Reads): () => void {
  const read = (documents[method] as (...args: unknown[]) => Promise<unknown>).bind(documents);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(documents, method as 'openProjectFile').mockImplementation((async (...args: unknown[]) => {
    // Overwrite asks its question before it writes
    const answer = method === 'overwrite' ? await read(...args) : undefined;
    await gate;
    return answer ?? read(...args);
  }) as never);
  return release;
}

// An unsaved a.ts whose file changed on disk, with its Compare tab active when compared.
async function conflicted(compared: boolean): Promise<string> {
  const file = write('a.ts', 'disk');
  const opened = await pane.openFromUser(project.key, 'a.ts');
  if (!opened.ok) throw new Error(opened.reason);
  const document = documents.get(pane.state().tabs[0]!.documentId!);
  if (document?.kind !== 'text') throw new Error('not a text file');
  pane.edit(document.id, { version: document.version, seq: 1, text: 'mine', overReload: false });
  fs.writeFileSync(file, 'theirs');
  await pane.save(document.id, document.version, 'mine', false);
  if (compared) await pane.conflict(document.id, 'compare');
  return document.id;
}

interface Open {
  readonly name: string;
  readonly reads: Reads;
  readonly shows: string;
  // what the open is asked over; its answer reaches open
  readonly before?: () => Promise<string>;
  readonly open: (prepared: string) => Promise<unknown>;
}

const SIDE = { name: 'left', content: 'old' };
const opens: readonly Open[] = [
  { name: 'Files, Quick Open, Search and a terminal link', reads: 'openProjectFile', shows: 'a.ts', open: () => pane.openFromUser(project.key, 'a.ts') },
  { name: 'a path core or the damocles command names', reads: 'openNamedPath', shows: 'a.ts', open: () => pane.openNamedPath('local', path.join(project.fsPath, 'a.ts'), { focus: true }) },
  { name: 'a path typed in Quick Open', reads: 'openResolvedPath', shows: 'a.ts', open: () => pane.openPathFromUser('local', path.join(project.fsPath, 'a.ts'), {}) },
  { name: 'a diff of a file', reads: 'openNamedPath', shows: 'a.ts (diff)', open: () => pane.showDiff((name) => `${name} (diff)`, path.join(project.fsPath, 'a.ts'), SIDE, { path: path.join(project.fsPath, 'a.ts') }, { focus: true }) },
  { name: 'a diff of a host\'s file', reads: 'openProjectFile', shows: 'a.ts (diff)', open: () => pane.showRemoteDiff((name) => `${name} (diff)`, { projectKey: project.key, relativePath: 'a.ts' }, SIDE, { file: { projectKey: project.key, relativePath: 'a.ts' } }, { focus: true }) },
  { name: 'a settings file', reads: 'openSettingsFile', shows: 'settings.json', open: () => pane.openSettingsFile('user') },
  { name: 'a log', reads: 'openLog', shows: 'Damocles.log', open: () => pane.openLog(path.join(root, 'logs', 'Damocles.log'), true) },
  {
    name: 'Open Anyway', reads: 'openAnyway', shows: 'big.log',
    before: async () => {
      write('big.log', 'a'.repeat(EDITOR_CONFIRM_DOCUMENT_BYTES + 1));
      const opened = await pane.openFromUser(project.key, 'big.log');
      return opened.ok ? opened.tabId : '';
    },
    open: (tabId) => pane.tabAction('openAnyway', tabId),
  },
  { name: 'Compare', reads: 'diskText', shows: 'a.ts (On disk ↔ Yours)', before: () => conflicted(false), open: (documentId) => pane.conflict(documentId, 'compare') },
  { name: 'Revert on a Compare tab', reads: 'revert', shows: 'a.ts', before: () => conflicted(true), open: (documentId) => pane.conflict(documentId, 'revert') },
  { name: 'Overwrite on a Compare tab, its question answered', reads: 'overwrite', shows: 'a.ts', before: () => conflicted(true), open: (documentId) => pane.conflict(documentId, 'overwrite') },
];

describe('a slow open of the user\'s', () => {
  beforeEach(() => {
    write('a.ts', 'one\ntwo\nthree\n');
    write('b.ts', 'b\n');
    fs.writeFileSync(path.join(root, 'settings.json'), '{}');
    fs.mkdirSync(path.join(root, 'logs'));
    fs.writeFileSync(path.join(root, 'logs', 'Damocles.log'), 'log\n');
  });

  describe.each(opens)('$name', ({ reads, shows, before, open }) => {
    it('takes focus when the user did nothing meanwhile', async () => {
      const prepared = (await before?.()) ?? '';
      const release = hold(reads);
      const opening = open(prepared);
      events.length = 0;
      release();
      await opening;
      expect(activeTitle()).toBe(shows);
      expect(events).toContain(`focus:${shows}`);
    });

    it.each([['typed', userTypes], ['clicked', userClicks]] as const)('shows its tab and leaves focus where the user %s meanwhile', async (_how, act) => {
      const prepared = (await before?.()) ?? '';
      const release = hold(reads);
      const opening = open(prepared);
      // Overwrite's own question is answered first
      await new Promise((resolve) => setImmediate(resolve));
      events.length = 0;
      act();
      release();
      await opening;
      expect(activeTitle()).toBe(shows);
      expect(events).toContain('showPane');
      expect(events.filter((event) => event.startsWith('focus:'))).toEqual([]);
    });
  });

  it('still reveals its line when focus stays with the user', async () => {
    const release = hold('openProjectFile');
    const opening = pane.openFromUser(project.key, 'a.ts', { line: 2, column: 1 });
    userTypes();
    release();
    await opening;
    expect(events).toEqual(['showPane', 'reveal:a.ts:2']);
  });

  it('takes no focus when it was asked to preserve it, and does not end an earlier ask', async () => {
    const release = hold('openProjectFile');
    const asked = pane.openFromUser(project.key, 'a.ts');
    const preserved = pane.openFromUser(project.key, 'b.ts', { preserveFocus: true });
    release();
    await Promise.all([asked, preserved]);
    expect(events.filter((event) => event.startsWith('focus:'))).toEqual(['focus:a.ts']);
  });

  it('takes the ask its caller made before it read anything', async () => {
    const ask = pane.askFocus();
    userTypes();
    await pane.openFromUser(project.key, 'a.ts', { ask });
    await pane.openNamedPath('local', path.join(project.fsPath, 'b.ts'), { focus: ask });
    expect(events).toEqual(['showPane', 'showPane']);
    expect(activeTitle()).toBe('b.ts');
  });

  it('gives focus to the later of two asked for, whichever is read first, and an older one read last leaves its tab active', async () => {
    const releaseA = hold('openProjectFile');
    const a = pane.openFromUser(project.key, 'a.ts', { line: 3 });
    vi.restoreAllMocks();
    const releaseB = hold('openProjectFile');
    const b = pane.openFromUser(project.key, 'b.ts');
    releaseB();
    await b;
    releaseA();
    await a;
    expect(events).toEqual(['showPane', 'focus:b.ts', 'showPane', 'reveal:a.ts:3']);
    expect(activeTitle()).toBe('b.ts');
    expect(pane.state().tabs.map((tab) => tab.title).sort()).toEqual(['a.ts', 'b.ts']);

    events.length = 0;
    const releaseC = hold('openNamedPath');
    const c = pane.openNamedPath('local', path.join(project.fsPath, 'a.ts'), { focus: true });
    vi.restoreAllMocks();
    const releaseD = hold('openNamedPath');
    const d = pane.openNamedPath('local', path.join(project.fsPath, 'b.ts'), { focus: true });
    releaseC();
    await c;
    releaseD();
    await d;
    expect(events).toEqual(['showPane', 'showPane', 'focus:b.ts']);
  });

  // One Monaco editor shows every text tab, so activating the slow one would send the keys meant for the chosen tab into its file.
  it.each<[string, () => unknown]>([
    ['chose another tab', () => pane.tabAction('activate', pane.state().tabs.find((tab) => tab.title === 'b.ts')!.id)],
    ['stepped to another tab with Next Editor', () => pane.cycle(1)],
  ])('stays behind the tab the user is in once they %s meanwhile', async (_how, choose) => {
    await pane.openFromUser(project.key, 'b.ts');
    await pane.openNamedPath('local', path.join(root, 'settings.json'), { focus: true });
    const release = hold('openProjectFile');
    const slow = pane.openFromUser(project.key, 'a.ts');
    await choose();
    expect(activeTitle()).toBe('b.ts');
    events.length = 0;
    release();
    await slow;
    expect(activeTitle()).toBe('b.ts');
    expect(pane.state().tabs.map((tab) => tab.title)).toContain('a.ts');
    expect(events).toEqual(['showPane']);
  });

  it('gives way to an open that waits for nothing, asked for after it', async () => {
    const release = hold('openProjectFile');
    const slow = pane.openFromUser(project.key, 'a.ts');
    pane.openUntitled('text', 'Untitled-1', 'plaintext', { focus: true });
    release();
    await slow;
    expect(events.filter((event) => event.startsWith('focus:'))).toEqual(['focus:Untitled-1']);
    expect(activeTitle()).toBe('Untitled-1');
  });
});
