import { vi } from 'vitest';
import { DEFAULT_DOCK_LAYOUT, DEFAULT_GRID_LAYOUT, type DamoclesShellApi, type DesignReplayProgress, type DropZonesPointer, type EditorCommand, type EditorDocumentChange, type EditorFlushRequest, type EditorFocus, type EditorReveal, type FileRef, type FilesChanged, type FilesClipboardChanged, type FilesDeleteManyResult, type FilesTransferProgress, type SearchCommandMessage, type SearchDone, type SearchEditorHighlights, type SearchFileUpdate, type SearchFocus, type SearchResultsBatch, type ShellSearchSettings, type ChatsContinueWorktree, type ChatsWorktreeOptions, type ShellChat, type ShellChatList, type ShellEditorState, type ShellEditorTab, type ShellFocusPart, type ShellState } from '../../preload/shell-channels';
import type { CloseRemoteRow, KeyReplacementBatch, ConnectStepEvent, FolderRepairResult, LingerResult, DamoclesOverlayApi, HeldMemoryResult, HostOperations, RemoteHostEntry, HostCardInfo, InputBrowseResult, OverlayAnswer, PaletteCommand, OverlayPrefs, OverlayRasterRequest, OverlayRequest, OverlaySettingsAttached, OverlaySettingsAway, OverlaySettingsAwayState, OverlaySettingsHostNames, OverlaySettingsPage, OverlaySettingsScope, OverlaySettingsScopes, OverlayState, OverlayToast, PopupAnswer, QuickOpenQuery, QuickOpenResponse, RemoveServerResult, WslDistroInfo } from '../../preload/overlay-channels';
import type { ChimeTone, NotificationCenterState } from '../../preload/notifications';
import type { DamoclesPortsApi, PortsView } from '../../preload/ports-channels';
import type { DamoclesTerminalApi, TerminalData, TerminalPickShells, TerminalProfileReport, TerminalRunAction, TerminalScreen, TerminalState } from '../../preload/terminal-channels';
import type { ReleaseIndex, UpdateSnapshot, VersionInfo } from '../../preload/updates';
import type { DamoclesScmApi, ScmArtifacts, ScmArtifactsChanged, ScmArtifactsRequest, ScmArtifactsResult, ScmCloneState, ScmCommitDetailsResult, ScmCommitInput, ScmHistoryResult, ScmDecorations, ScmRepoSnapshot, ScmSetInput, ScmSettings, ScmShellCommand, ScmShellState, ScmView } from '../../preload/scm-channels';
import type { SettingsTarget } from '../../../shared/settings-sections';
import { NO_MODAL_LAYERS } from '../../../shared/damocles-bridge';
import type { ChooseAccountRows, CiChanged, CloneAccountsView, ClonePasteAnswer, CloneSearchAnswer, CloneStartAnswer, DamoclesForgeShellApi, ForgeChanged, JobLogUpdate } from '../../preload/forge-channels';
import type { HostDefaultsView, RepoAccountsView } from '../../../shared/forge/bindings';
import type { CiStatusView, CommitStatusView, JobLogView } from '../../../shared/forge/ci';
import type { AuthorAvatars, ContainingChange, HistoryAuthor, HistoryForgeContext } from '../../../shared/forge/history';
import type { FlowStart, ForkState, PublishOwnersAnswer, PublishState } from '../../../shared/forge/publish';
import type { BranchNameCheck, ProtectedPushState } from '../../../shared/forge/protected-push';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import type { ArtifactDeleteResult, ArtifactList, ArtifactPruneResult, ArtifactRestoreResult, SessionArtifactsSummary } from '../../../shared/types/artifacts';
import { BUILTIN_THEME } from '../../../shared/themes/builtin';
import { createPageCharacters, PAGE_CHARACTERS } from '../characters';
import type { ThemeInstallPreview, ThemeInstallProgress } from '../../../shared/themes/install';
import type { ArtifactHistoryView, DesignExportState, CommitFlyoutClosed, CommitFlyoutLeft, CommitFlyoutMove, CommitFlyoutRequest, CommitFlyoutTarget, OverlayInstallCurrent, OverlayStoreResult, OverlayStoreView, OverlayThemesResult, ThemeInstallStart } from '../../preload/overlay-channels';

/** What a page root provides the components a test mounts without it: its characters, none shown. */
export const PAGE_PROVIDE = { [PAGE_CHARACTERS as symbol]: createPageCharacters().characters };

/** A blank Search Editor as main describes one. */
export const SEARCH_EDITOR: NonNullable<ShellEditorTab['searchEditor']> = {
  config: { query: '', isRegex: false, matchCase: false, wholeWord: false, include: '', exclude: '', useExcludeSettingsAndIgnoreFiles: true, onlyOpenEditors: false, contextLines: 0, showIncludesExcludes: false },
  running: false,
  untitled: true,
};

// VS Code's search.* defaults, as main publishes them.
export const SEARCH_SETTINGS: ShellSearchSettings = {
  mode: 'view',
  searchOnType: true,
  searchOnTypeDebouncePeriod: 300,
  sortOrder: 'default',
  collapseResults: 'alwaysExpand',
  showLineNumbers: false,
  seedOnFocus: false,
  seedWithNearestWord: false,
  useReplacePreview: true,
  defaultViewMode: 'list',
  actionsPosition: 'right',
  searchEditor: { doubleClickBehaviour: 'goToLocation', focusResultsOnSearch: false },
};

const LOCAL = { kind: 'local', key: 'local', name: 'This computer' } as const;

export const STATE: ShellState = {
  revision: 1,
  locale: 'en',
  platform: 'win32',
  windowState: 'normal',
  projects: [
    { key: 'p1', name: 'alpha', fsPath: '/w/alpha', trusted: true, authority: LOCAL, platform: 'win32', connection: 'connected', trash: true, running: 1, waiting: 0 },
    { key: 'p2', name: 'beta', fsPath: '/w/beta', trusted: false, authority: LOCAL, platform: 'win32', connection: 'connected', trash: true, running: 2, waiting: 1, branch: 'main' },
  ],
  selected: { projectKey: 'p1', chatId: 'c1' },
  chatViewShown: true,
  chatModal: NO_MODAL_LAYERS,
  selectedChat: { id: 'c1', title: 'Fix login', status: 'idle' },
  effectiveTheme: 'dark',
  layout: {
    sidebarVisible: true,
    sidebarWidth: 300,
    dock: DEFAULT_DOCK_LAYOUT,
    grid: DEFAULT_GRID_LAYOUT,
    scm: { viewMode: 'list', sortKey: 'path' },
    chatGrouping: 'worktree',
  },
  viewState: {
    files: { key: 'p1', revision: 0, state: null },
    search: { key: 'p1', revision: 0, state: null },
    repositories: { key: 'p1', revision: 0, rows: null },
    folded: { key: 'p1', revision: 0, groups: null },
    graph: [],
  },
  layoutRevision: 0,
  layoutCause: 'replace',
  themeRevision: 0,
  dockInset: 0,
  dockPeek: false,
  shortcuts: { newChat: 'Ctrl+N', newChatInWorktree: 'Shift+Alt+N', toggleSidebar: 'Ctrl+B', settings: 'Ctrl+,', quickOpen: 'Ctrl+P', toggleTerminal: 'Ctrl+`', newTerminal: 'Ctrl+Shift+`', splitTerminal: 'Ctrl+Shift+5', closeEditor: 'Ctrl+W', moveTabLeft: 'Ctrl+Shift+PageUp', moveTabRight: 'Ctrl+Shift+PageDown', searchAgain: 'Ctrl+Shift+R', toggleQueryDetails: 'Ctrl+Shift+J', focusNextSearchResult: 'F4',
    editorMenu: { goToDefinition: 'F12', goToReferences: 'Shift+F12', renameSymbol: 'F2', changeAllOccurrences: 'Ctrl+F2', formatDocument: 'Shift+Alt+F', cut: 'Ctrl+X', copy: 'Ctrl+C', paste: 'Ctrl+V', commandPalette: 'Ctrl+Shift+P' } },
  notifications: { unseen: 0, doNotDisturb: false, popupsOff: false, attention: 0 },
  engineHalted: false,
  engines: [],
  hosts: [],
  projectsView: 'flat',
  projectGroups: { order: ['local'], collapsed: [] },
  search: SEARCH_SETTINGS,
  sidebar: { alwaysShowHeaderActions: false },
  tagColors: {},
  shownFolders: {
    p1: { projectKey: 'p1', root: { projectKey: 'p1' }, rootKey: 'p1', fsPath: '/w/alpha', canShowWorktree: false },
    p2: { projectKey: 'p2', root: { projectKey: 'p2' }, rootKey: 'p2', fsPath: '/w/beta', canShowWorktree: false },
  },
  starred: [],
  starredGroups: [],
  nextGroupTone: 'accent',
};

export function chat(overrides: Partial<ShellChat> & { id: string }): ShellChat {
  return { title: overrides.id, timestamp: Date.now(), status: 'idle', loaded: false, readOnly: false, actions: ['star', 'rename', 'tag', 'delete'], ...overrides };
}

export const TERMINAL_STATE: TerminalState = {
  terminals: [],
  groups: [],
  activeId: null,
  listWidthRem: 190 / 16,
  settings: { fontSize: 13, scrollback: 1000, cursorStyle: 'block', fontFamily: '', lineHeight: 1.2, cursorBlinking: false, macOptionIsMeta: false, decorationsEnabled: true },
  canCreate: true,
  profilesReady: true,
  passKeys: ['CmdOrCtrl+P', 'CmdOrCtrl+Shift+P', 'Ctrl+`', 'CmdOrCtrl+B', 'CmdOrCtrl+,', 'CmdOrCtrl+N', 'F6', 'Shift+F6'],
  screenReader: false,
};

export type FakeTerminalApi = DamoclesTerminalApi & {
  // main's terminal pushes
  pushState: (state: TerminalState) => void;
  data: (data: TerminalData) => void;
  screen: (screen: TerminalScreen) => void;
  focus: (id: string) => void;
  startRename: (id: string) => void;
  requestPaste: (id: string) => void;
  revealInFiles: (file: FileRef) => void;
  runAction: (request: TerminalRunAction) => void;
};

export type FakePortsApi = DamoclesPortsApi & {
  // main's PortsView push for one host
  push: (view: PortsView) => void;
};

export function fakePortsApi(get: (hostId: string) => Promise<PortsView | null> = async () => null): FakePortsApi {
  const views = emitter<PortsView>();
  return {
    get: vi.fn(get),
    onState: vi.fn(views.listen),
    forward: vi.fn(async () => {}),
    forwardDetected: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    setLabel: vi.fn(async () => {}),
    changeLocalPort: vi.fn(async () => {}),
    setOnDetect: vi.fn(async () => {}),
    openInPane: vi.fn(async () => {}),
    openInBrowser: vi.fn(async () => {}),
    copyAddress: vi.fn(async () => {}),
    undoFallback: vi.fn(async () => {}),
    push: views.emit,
  };
}

export function fakeTerminalApi(state: TerminalState = TERMINAL_STATE): FakeTerminalApi {
  const states = emitter<TerminalState>();
  const data = emitter<TerminalData>();
  const screens = emitter<TerminalScreen>();
  const focus = emitter<string>();
  const startRename = emitter<string>();
  const requestPaste = emitter<string>();
  const revealInFiles = emitter<FileRef>();
  const runAction = emitter<TerminalRunAction>();
  return {
    getState: vi.fn(async () => state),
    onState: vi.fn(states.listen),
    onData: vi.fn(data.listen),
    onScreen: vi.fn(screens.listen),
    onFocus: vi.fn(focus.listen),
    onStartRename: vi.fn(startRename.listen),
    onRequestPaste: vi.fn(requestPaste.listen),
    onRevealInFiles: vi.fn(revealInFiles.listen),
    onRunAction: vi.fn(runAction.listen),
    create: vi.fn(async () => ({ ok: true as const, id: 'term-1' })),
    openNew: vi.fn(),
    openNewMenu: vi.fn(async () => undefined),
    input: vi.fn(),
    resize: vi.fn(),
    ack: vi.fn(),
    kill: vi.fn(),
    restart: vi.fn(),
    clear: vi.fn(),
    select: vi.fn(),
    setListWidth: vi.fn(),
    paste: vi.fn(),
    reportInputFocus: vi.fn(),
    resolveLinks: vi.fn(async (request: { paths: readonly string[] }) => request.paths.map(() => null)),
    openLink: vi.fn(),
    openWebLink: vi.fn(),
    rename: vi.fn(),
    pickIcon: vi.fn(),
    pickColor: vi.fn(),
    selectDefaultProfile: vi.fn(),
    addToChat: vi.fn(),
    split: vi.fn(),
    unsplit: vi.fn(),
    move: vi.fn(async () => true),
    joinPick: vi.fn(),
    resizePanes: vi.fn(),
    pushState: states.emit,
    data: data.emit,
    screen: screens.emit,
    focus: focus.emit,
    startRename: startRename.emit,
    requestPaste: requestPaste.emit,
    revealInFiles: revealInFiles.emit,
    runAction: runAction.emit,
  };
}

export type FakeScmApi = DamoclesScmApi & {
  // main's source control pushes
  pushView: (view: ScmView) => void;
  pushSnapshot: (snapshot: ScmRepoSnapshot) => void;
  pushDecorations: (decorations: ScmDecorations) => void;
  pushSettings: (settings: ScmSettings) => void;
  command: (command: ScmShellCommand) => void;
  setInput: (input: ScmSetInput) => void;
  pushClone: (clone: ScmCloneState) => void;
  artifactsChanged: (changed: ScmArtifactsChanged) => void;
};

export const SCM_SETTINGS: ScmSettings = { untrackedChanges: 'mixed', inputValidation: false, inputValidationSubjectLength: 50, inputValidationLength: 72, allowNoVerifyCommit: false, allowForcePush: false, blameEditorDecoration: true };

export const NO_CLONE: ScmCloneState = { running: null, last: null };

// capabilities default to a git that can stash staged changes; artifacts answer every group empty unless a test replaces it
export function fakeScmApi(state: Omit<ScmShellState, 'capabilities'> & Partial<Pick<ScmShellState, 'capabilities'>> = { views: [], snapshots: [], decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE }): FakeScmApi {
  const views = emitter<ScmView>();
  const snapshots = emitter<ScmRepoSnapshot>();
  const decorations = emitter<ScmDecorations>();
  const settings = emitter<ScmSettings>();
  const commands = emitter<ScmShellCommand>();
  const inputs = emitter<ScmSetInput>();
  const clones = emitter<ScmCloneState>();
  const artifacts = emitter<ScmArtifactsChanged>();
  return {
    getState: vi.fn(async (): Promise<ScmShellState> => ({ capabilities: { stashStaged: true }, ...state })),
    onView: vi.fn(views.listen),
    onState: vi.fn(snapshots.listen),
    onDecorations: vi.fn(decorations.listen),
    onSettings: vi.fn(settings.listen),
    onCommand: vi.fn(commands.listen),
    onSetInput: vi.fn(inputs.listen),
    onClone: vi.fn(clones.listen),
    onArtifactsChanged: vi.fn(artifacts.listen),
    artifacts: vi.fn(async (request: ScmArtifactsRequest): Promise<ScmArtifactsResult> => ({ ok: true, artifacts: { group: request.group, rows: [] } as ScmArtifacts })),
    select: vi.fn(async () => {}),
    run: vi.fn(async () => ({ ok: true as const })),
    commit: vi.fn(async () => ({ ok: true as const, message: '' })),
    generateMessage: vi.fn(async () => ({ ok: false as const })),
    fileDiff: vi.fn(async () => ({ kind: 'missing' as const })),
    copy: vi.fn(async () => {}),
    commitInput: vi.fn(async (): Promise<ScmCommitInput> => ({ template: null, history: [], headMessage: null })),
    reportAmend: vi.fn(async () => {}),
    quickDiffBase: vi.fn(async () => ({ ok: false as const, reason: 'untracked' as const })),
    blame: vi.fn(async () => ({ ok: false as const, reason: 'notCommitted' as const })),
    timeline: vi.fn(async () => ({ ok: true as const, entries: [], hasStaged: false, committed: false })),
    mergeInputs: vi.fn(async () => ({ ok: false as const, reason: 'notConflicted' as const })),
    mergeFile: vi.fn(async () => ({ ok: false as const, reason: 'notConflicted' as const })),
    resource: vi.fn(async () => null),
    history: vi.fn(async (): Promise<ScmHistoryResult> => ({ ok: false, reason: 'empty' })),
    commitDetails: vi.fn(async (): Promise<ScmCommitDetailsResult> => ({ ok: false, reason: 'failed' })),
    pushView: views.emit,
    pushSnapshot: snapshots.emit,
    pushDecorations: decorations.emit,
    pushSettings: settings.emit,
    command: commands.emit,
    setInput: inputs.emit,
    pushClone: clones.emit,
    artifactsChanged: artifacts.emit,
  };
}

export type FakeShellApi = DamoclesShellApi & {
  terminal: FakeTerminalApi;
  scm: FakeScmApi;
  forge: FakeForgeShellApi;
  push: (state: ShellState) => void;
  // the preload applied main's theme of this revision to the page
  pushThemeRevision: (revision: number) => void;
  chatsChanged: (projectKey: string) => void;
  focusPart: (part: ShellFocusPart) => void;
  // answers the next requestOverlay call; unanswered requests resolve dismissed
  answerNext: (answer: OverlayAnswer) => void;
  overlayRequests: OverlayRequest[];
  // the commit cards the shell asked for; as main does, a new one answers the open one replaced and closeCommitFlyout answers
  // it cleared; closeFlyout answers the open one as the card itself would
  commitFlyouts: CommitFlyoutRequest[];
  closeFlyout: (closed: CommitFlyoutClosed) => void;
  // main's relay of the card's Try again, and of Tab out of either end of the card
  commitFlyoutRetry: (target: CommitFlyoutTarget) => void;
  commitFlyoutLeft: (left: CommitFlyoutLeft) => void;
  // main's update state push
  pushUpdate: (snapshot: UpdateSnapshot) => void;
  // main's editor pane and Files pushes
  pushEditorState: (state: ShellEditorState) => void;
  documentChanged: (change: EditorDocumentChange) => void;
  editorCommand: (command: EditorCommand) => void;
  editorFlush: (request: EditorFlushRequest) => void;
  editorResync: (documentId: string) => void;
  editorFocusAsk: (ask: number) => void;
  editorFocus: (tabId: string, ask?: number) => void;
  editorReveal: (reveal: EditorReveal) => void;
  designReplay: (progress: DesignReplayProgress) => void;
  // main's damocles:shell:design:closed, a design tab closed for good
  designClosed: (tabId: string) => void;
  filesChanged: (change: FilesChanged) => void;
  filesTransferProgress: (progress: FilesTransferProgress) => void;
  filesClipboardChanged: (change: FilesClipboardChanged) => void;
  // main's Search pushes
  searchResults: (batch: SearchResultsBatch) => void;
  searchDone: (done: SearchDone) => void;
  searchFocus: (focus: SearchFocus) => void;
  searchFileUpdate: (update: SearchFileUpdate) => void;
  searchCommand: (message: SearchCommandMessage) => void;
  searchEditorHighlights: (highlights: SearchEditorHighlights) => void;
};

export const EDITOR_STATE: ShellEditorState = {
  tabs: [],
  activeTabId: null,
  settings: { fontSize: 13, tabSize: 4, detectIndentation: true, wordWrap: 'off', minimap: true, renderWhitespace: 'selection', autoSave: 'off', formatOnSave: false },
  documents: {},
};

export function emitter<T>(): { listen: (listener: (value: T) => void) => () => void; emit: (value: T) => void } {
  const listeners = new Set<(value: T) => void>();
  return {
    listen: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    emit: (value) => { for (const listener of listeners) listener(value); },
  };
}

export const DISABLED_UPDATE: UpdateSnapshot = { state: { kind: 'disabled' }, lastCheckedAt: null, platform: 'win32' };

// What repoAccounts answers per repository (absent: null, no chip), and main's changed push.
export type FakeForgeShellApi = DamoclesForgeShellApi & {
  views: Map<string, RepoAccountsView>;
  changed: (changed: ForgeChanged) => void;
  // what ciStatus answers per repository (absent: null, no chip), commitStatus per sha (absent: null), jobLog per tab
  ci: Map<string, CiStatusView>;
  commits: Map<string, CommitStatusView>;
  jobLogs: Map<string, JobLogView>;
  // what historyContext answers per repository (absent: null, no registered server), the avatar key per lower-cased email
  // authorAvatars finds, and containingChange per sha (absent: null)
  contexts: Map<string, HistoryForgeContext>;
  avatarKeys: Map<string, string>;
  containing: Map<string, ContainingChange>;
  ciChanged: (changed: CiChanged) => void;
  jobLogUpdate: (update: JobLogUpdate) => void;
};

export function fakeForgeShellApi(): FakeForgeShellApi {
  const changed = emitter<ForgeChanged>();
  const ciChanged = emitter<CiChanged>();
  const jobLogUpdate = emitter<JobLogUpdate>();
  const views = new Map<string, RepoAccountsView>();
  const ci = new Map<string, CiStatusView>();
  const commits = new Map<string, CommitStatusView>();
  const jobLogs = new Map<string, JobLogView>();
  const contexts = new Map<string, HistoryForgeContext>();
  const avatarKeys = new Map<string, string>();
  const containing = new Map<string, ContainingChange>();
  return {
    repoAccounts: vi.fn(async (repoId: string) => views.get(repoId) ?? null),
    chooseAccount: vi.fn(async () => true),
    openAccounts: vi.fn(async () => undefined),
    onChanged: vi.fn(changed.listen),
    ciStatus: vi.fn(async (repoId: string) => ci.get(repoId) ?? null),
    ciWatch: vi.fn(async () => undefined),
    showPipeline: vi.fn(async () => undefined),
    jobLogOpen: vi.fn(async () => undefined),
    jobAction: vi.fn(async () => true),
    openOnServer: vi.fn(async () => 'gitlab.indigital.gr'),
    link: vi.fn(async () => undefined),
    commitStatus: vi.fn(async (_repoId: string, sha: string) => commits.get(sha) ?? null),
    onCiChanged: vi.fn(ciChanged.listen),
    jobLog: vi.fn(async (tabId: string) => jobLogs.get(tabId) ?? { status: 'loading' as const }),
    jobLogRead: vi.fn(async () => undefined),
    onJobLog: vi.fn(jobLogUpdate.listen),
    jobLogVisible: vi.fn(),
    jobLogAction: vi.fn(async () => true),
    historyContext: vi.fn(async (repoId: string) => contexts.get(repoId) ?? null),
    authorAvatars: vi.fn(async (_repoId: string, authors: readonly HistoryAuthor[]): Promise<AuthorAvatars> =>
      Object.fromEntries(authors.flatMap((author) => {
        const key = avatarKeys.get(author.email.toLowerCase());
        return key === undefined ? [] : [[author.email.toLowerCase(), key]];
      }))),
    containingChange: vi.fn(async (_repoId: string, sha: string) => containing.get(sha) ?? null),
    views,
    changed: changed.emit,
    ci,
    commits,
    jobLogs,
    contexts,
    avatarKeys,
    containing,
    ciChanged: ciChanged.emit,
    jobLogUpdate: jobLogUpdate.emit,
  };
}

export function fakeShellApi(chats: readonly ShellChat[] = [], overrides: Partial<Omit<DamoclesShellApi, 'terminal' | 'scm' | 'forge'>> = {}): FakeShellApi {
  const stateListeners = new Set<(s: ShellState) => void>();
  const changedListeners = new Set<(key: string) => void>();
  const focusListeners = new Set<(part: ShellFocusPart) => void>();
  const answers: OverlayAnswer[] = [];
  const overlayRequests: OverlayRequest[] = [];
  const commitFlyouts: CommitFlyoutRequest[] = [];
  let flyoutOpen: ((closed: CommitFlyoutClosed) => void) | undefined;
  const answerFlyout = (closed: CommitFlyoutClosed): void => {
    const resolve = flyoutOpen;
    flyoutOpen = undefined;
    resolve?.(closed);
  };
  const flyoutRetry = emitter<CommitFlyoutTarget>();
  const flyoutLeft = emitter<CommitFlyoutLeft>();
  const updateListeners = new Set<(s: UpdateSnapshot) => void>();
  const editorState = emitter<ShellEditorState>();
  const documentChanged = emitter<EditorDocumentChange>();
  const editorCommand = emitter<EditorCommand>();
  const editorFlush = emitter<EditorFlushRequest>();
  const editorResync = emitter<string>();
  const editorFocusAsk = emitter<number>();
  const editorFocus = emitter<EditorFocus>();
  const editorReveal = emitter<EditorReveal>();
  const designReplay = emitter<DesignReplayProgress>();
  const designClosed = emitter<string>();
  const filesChanged = emitter<FilesChanged>();
  const filesTransferProgress = emitter<FilesTransferProgress>();
  const filesClipboardChanged = emitter<FilesClipboardChanged>();
  const searchResults = emitter<SearchResultsBatch>();
  const searchDone = emitter<SearchDone>();
  const searchFocus = emitter<SearchFocus>();
  const searchFileUpdate = emitter<SearchFileUpdate>();
  const searchCommand = emitter<SearchCommandMessage>();
  const searchEditorHighlights = emitter<SearchEditorHighlights>();
  const themeRevisions = emitter<number>();
  const list = (projectKey: string): ShellChatList => ({
    projectKey,
    chats,
    tags: [...new Set(chats.flatMap((c) => (c.tag ? [c.tag] : [])))].sort(),
    worktrees: [],
    projectFolder: { counts: { needsYou: 0, running: 0 } },
  });
  return {
    getState: vi.fn(async () => STATE),
    onState: vi.fn((listener) => { stateListeners.add(listener); return () => stateListeners.delete(listener); }),
    addProject: vi.fn(async () => {}),
    removeProject: vi.fn(async () => ({ ok: true as const, removed: true })),
    locateProject: vi.fn(async () => undefined),
    retryRelocation: vi.fn(async () => undefined),
    abandonRelocation: vi.fn(async () => undefined),
    projectLook: vi.fn(async () => ({ kind: 'cancelled' as const })),
    selectProject: vi.fn(async () => {}),
    grantTrust: vi.fn(async () => {}),
    listChats: vi.fn(async (projectKey: string, _stateRevision: number): Promise<ShellChatList | null> => list(projectKey)),
    searchChats: vi.fn(async (projectKey: string, query: string, _stateRevision: number): Promise<ShellChatList | null> => ({ ...list(projectKey), chats: chats.filter((c) => c.title.includes(query)) })),
    onChatsChanged: vi.fn((listener) => { changedListeners.add(listener); return () => changedListeners.delete(listener); }),
    selectChat: vi.fn(async () => ({ ok: true as const })),
    newChat: vi.fn(async () => {}),
    newChatInWorktree: vi.fn(async () => {}),
    chatsWorktreeOptions: vi.fn(async (): Promise<ChatsWorktreeOptions> => ({ available: false, reason: 'notGit' })),
    showFolder: vi.fn(async () => {}),
    worktreeFinish: vi.fn(async () => {}),
    renameChat: vi.fn(async () => ({ ok: true as const })),
    tagChat: vi.fn(async () => ({ ok: true as const })),
    setTagColor: vi.fn(async () => {}),
    setWorktreeOrder: vi.fn(async () => true),
    setStarred: vi.fn(async () => {}),
    editStarred: vi.fn(async () => ({ saved: true })),
    deleteChat: vi.fn(async () => ({ ok: true as const })),
    requestOverlay: vi.fn(async (request: OverlayRequest) => {
      overlayRequests.push(request);
      return answers.shift() ?? { kind: 'dismissed' as const };
    }),
    commitFlyout: vi.fn((request: CommitFlyoutRequest) => {
      answerFlyout({ reason: 'replaced' });
      commitFlyouts.push(request);
      return new Promise<CommitFlyoutClosed>((resolve) => (flyoutOpen = resolve));
    }),
    updateCommitFlyout: vi.fn(),
    moveCommitFlyout: vi.fn(),
    closeCommitFlyout: vi.fn(() => answerFlyout({ reason: 'cleared' })),
    focusCommitFlyout: vi.fn(),
    onCommitFlyoutRetry: vi.fn(flyoutRetry.listen),
    onCommitFlyoutLeft: vi.fn(flyoutLeft.listen),
    openAppMenu: vi.fn(async () => {}),
    toggleTheme: vi.fn(async () => {}),
    restartEngine: vi.fn(async () => {}),
    renameHost: vi.fn(async (_hostId: string, name: string) => ({ ok: true as const, name })),
    renameHostOnCard: vi.fn(async () => {}),
    showHostCard: vi.fn(async () => {}),
    openConnect: vi.fn(async () => {}),
    openHostFolder: vi.fn(async () => {}),
    setProjectsView: vi.fn(async () => {}),
    setProjectGroupCollapsed: vi.fn(async () => {}),
    reorderProjects: vi.fn(async () => true),
    reorderProjectGroups: vi.fn(async () => true),
    openAsProject: vi.fn(async (request: { projectKey: string; relativePath: string }) => ({ projectKey: `${request.projectKey}/${request.relativePath}`, added: true })),
    listWslDistros: vi.fn(async () => []),
    reopenInWsl: vi.fn(async (projectKey: string) => ({ ok: true as const, projectKey: `wsl:${projectKey}` })),
    dismissWslNotice: vi.fn(async () => {}),
    reopenInContainer: vi.fn(async (projectKey: string) => ({ ok: true as const, projectKey: `container:${projectKey}` })),
    rebuildContainer: vi.fn(async () => {}),
    reconnectHost: vi.fn(async () => {}),
    signInHost: vi.fn(async () => {}),
    replaceHostKeys: vi.fn(async () => {}),
    showHostLog: vi.fn(async () => {}),
    switchHostWhenIdle: vi.fn(async () => {}),
    switchHostNow: vi.fn(async () => true),
    openSettings: vi.fn(async () => {}),
    toggleSidebar: vi.fn(async () => {}),
    showSidebar: vi.fn(async () => {}),
    windowControl: vi.fn(async () => {}),
    reportContentBounds: vi.fn(),
    reportThemeDockBounds: vi.fn(),
    reportPageMotion: vi.fn(),
    reportTimeZone: vi.fn(),
    endThemeDockPeek: vi.fn(async () => undefined),
    useMyTheme: vi.fn(async () => undefined),
    privateHomeAction: vi.fn(async () => undefined),
    keepThemeChanges: vi.fn(async () => undefined),
    revertThemeChanges: vi.fn(async () => undefined),
    stopShowingProposal: vi.fn(async () => undefined),
    revokeScreenshotGrant: vi.fn(async () => undefined),
    dismissScreenshotNotice: vi.fn(async () => undefined),
    holdScreenshotNotice: vi.fn(),
    onThemeRevision: vi.fn(themeRevisions.listen),
    reportThemeApplied: vi.fn(),
    reportSidebarLayout: vi.fn(),
    saveViewState: vi.fn(),
    reportGridSizes: vi.fn(),
    reportFocusedPart: vi.fn(),
    onFocusPart: vi.fn((listener) => { focusListeners.add(listener); return () => focusListeners.delete(listener); }),
    getUpdate: vi.fn(async () => DISABLED_UPDATE),
    onUpdate: vi.fn((listener) => { updateListeners.add(listener); return () => updateListeners.delete(listener); }),
    runUpdateAction: vi.fn(async () => {}),
    layoutMove: vi.fn(async () => {}),
    toggleEditor: vi.fn(async () => {}),
    toggleTerminal: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    getEditorState: vi.fn(async () => EDITOR_STATE),
    onEditorState: vi.fn(editorState.listen),
    getDocument: vi.fn(async (documentId: string) => ({ kind: 'notDisplayed' as const, documentId, reason: 'unreadable' as const })),
    onDocumentChanged: vi.fn(documentChanged.listen),
    openEditor: vi.fn(async () => ({ ok: true as const, tabId: 't1' })),
    editorTab: vi.fn(async () => {}),
    moveEditorTab: vi.fn(async () => true),
    reportEdit: vi.fn(),
    saveDocument: vi.fn(async () => ({ ok: true as const })),
    saveDocumentAs: vi.fn(async () => ({ ok: true as const })),
    resolveConflict: vi.fn(async () => ({ ok: true as const })),
    formatDocument: vi.fn(async () => ({ kind: 'skipped' as const })),
    reportFormatFailure: vi.fn(),
    openEditorLink: vi.fn(),
    reportSelection: vi.fn(),
    mentionTab: vi.fn(async () => {}),
    uploadMergeInputs: vi.fn(async () => ({ ok: false as const, reason: 'notConflicted' as const })),
    completeUploadMerge: vi.fn(async () => {}),
    setFocusOverlay: vi.fn(async () => {}),
    onEditorCommand: vi.fn(editorCommand.listen),
    onEditorFlush: vi.fn(editorFlush.listen),
    onEditorResync: vi.fn(editorResync.listen),
    editorFlushed: vi.fn(),
    onEditorFocusAsk: vi.fn(editorFocusAsk.listen),
    onEditorFocus: vi.fn(editorFocus.listen),
    onEditorReveal: vi.fn(editorReveal.listen),
    browserAction: vi.fn(async () => {}),
    navigateBrowser: vi.fn(async () => true),
    reportBrowserBounds: vi.fn(),
    setDesignPreview: vi.fn(async () => {}),
    designPreviewAction: vi.fn(async () => {}),
    reportDesignPreviewBounds: vi.fn(),
    htmlPreviewAction: vi.fn(async () => {}),
    reportHtmlPreviewBounds: vi.fn(),
    viewerAction: vi.fn(async () => {}),
    reportViewerBounds: vi.fn(),
    artifactAction: vi.fn(async () => {}),
    reportArtifactBounds: vi.fn(),
    artifactLastFrame: vi.fn(async (): Promise<string | null> => null),
    artifactGalleryList: vi.fn(async (): Promise<ArtifactList | 'noChat' | 'updateServer'> => 'noChat'),
    artifactGalleryThumbnail: vi.fn(async (): Promise<string | undefined> => undefined),
    artifactGalleryOpen: vi.fn(async () => {}),
    artifactGalleryAttach: vi.fn(async () => {}),
    artifactGalleryDelete: vi.fn(async (): Promise<ArtifactDeleteResult> => 'deleted'),
    artifactGalleryExport: vi.fn(async () => {}),
    artifactGalleryImport: vi.fn(async () => {}),
    artifactGalleryImportFile: vi.fn(async () => {}),
    onArtifactGalleryChanged: vi.fn(() => () => {}),
    chatArtifacts: vi.fn(async (): Promise<SessionArtifactsSummary | undefined> => undefined),
    exportDesign: vi.fn(async () => {}),
    focusPage: vi.fn(async () => true),
    onDesignReplay: vi.fn(designReplay.listen),
    designFreeze: vi.fn(async () => { throw new Error('no freeze scripted'); }),
    designMarkupEnter: vi.fn(async () => {}),
    designMarkupExit: vi.fn(async () => {}),
    designMarkupSend: vi.fn(async () => ({ feedbackId: 'F1' })),
    designTweakApply: vi.fn(async () => {}),
    designTweakReset: vi.fn(async () => {}),
    designTweakKeep: vi.fn(async () => {}),
    designLastFrame: vi.fn(async (): Promise<string | null> => null),
    onDesignPreviewClosed: vi.fn(designClosed.listen),
    listFiles: vi.fn(async () => ({ ok: true as const, entries: [] })),
    filesCollapsed: vi.fn(),
    createFile: vi.fn(async () => ({ ok: true as const, relativePath: 'new.ts' })),
    renameFile: vi.fn(async () => ({ ok: true as const, relativePath: 'renamed.ts' })),
    deleteFiles: vi.fn(async (): Promise<FilesDeleteManyResult> => ({ ok: true })),
    copyFilePaths: vi.fn(async () => {}),
    revealFile: vi.fn(async () => {}),
    mentionFiles: vi.fn(async () => {}),
    onFilesChanged: vi.fn(filesChanged.listen),
    copyFilesIn: vi.fn(async () => ({ ok: true as const, transferId: 1 })),
    pickFilesToCopyIn: vi.fn(async () => ({ ok: true as const, transferId: 1 })),
    dropFilesRow: vi.fn(async () => ({ ok: true as const, transferId: 1 })),
    setFilesClipboard: vi.fn(async () => {}),
    clearFilesClipboard: vi.fn(async () => {}),
    pasteFiles: vi.fn(async () => ({ ok: false as const, reason: 'empty' as const })),
    downloadFiles: vi.fn(async () => ({ ok: true as const, transferId: 1 })),
    cancelFilesTransfer: vi.fn(async () => {}),
    onFilesTransferProgress: vi.fn(filesTransferProgress.listen),
    onFilesClipboardChanged: vi.fn(filesClipboardChanged.listen),
    pathsForFiles: vi.fn((files: readonly File[]) => files.map(() => '')),
    openQuickOpen: vi.fn(async () => {}),
    showCommands: vi.fn(async () => {}),
    reportDropZonesPointer: vi.fn(),
    startSearch: vi.fn(async () => ({ ok: true as const })),
    cancelSearch: vi.fn(async () => {}),
    clearSearch: vi.fn(async () => {}),
    dismissSearch: vi.fn(async () => {}),
    copySearchResults: vi.fn(async () => {}),
    findInFolder: vi.fn(async () => {}),
    onSearchResults: vi.fn(searchResults.listen),
    onSearchFileUpdate: vi.fn(searchFileUpdate.listen),
    onSearchDone: vi.fn(searchDone.listen),
    onSearchFocus: vi.fn(searchFocus.listen),
    onSearchCommand: vi.fn(searchCommand.listen),
    openSearchEditor: vi.fn(async () => ({ tabId: 't-search' })),
    setSearchEditorConfig: vi.fn(async () => {}),
    runSearchEditor: vi.fn(async () => {}),
    openSearchEditorResult: vi.fn(async () => ({ ok: true as const, tabId: 't-result' })),
    onSearchEditorHighlights: vi.fn(searchEditorHighlights.listen),
    confirmReplace: vi.fn(async () => true),
    replaceInFiles: vi.fn(async () => ({ replacedFiles: 0, replacedCount: 0, skipped: [] })),
    previewReplace: vi.fn(async () => ({ ok: true as const })),
    terminal: fakeTerminalApi(),
    scm: fakeScmApi(),
    forge: fakeForgeShellApi(),
    ports: fakePortsApi(),
    review: {
      fileDiff: vi.fn(async () => ({ kind: 'missing' as const })),
      setScope: vi.fn(async () => {}),
      send: vi.fn(async () => ({ ok: true as const })),
      discard: vi.fn(async () => {}),
      setDrafts: vi.fn(async () => {}),
    },
    push: (state) => { for (const l of stateListeners) l(state); },
    pushThemeRevision: (revision) => {
      document.documentElement.dataset['themeRevision'] = String(revision);
      themeRevisions.emit(revision);
    },
    chatsChanged: (key) => { for (const l of changedListeners) l(key); },
    focusPart: (part) => { for (const l of focusListeners) l(part); },
    answerNext: (answer) => { answers.push(answer); },
    overlayRequests,
    commitFlyouts,
    closeFlyout: answerFlyout,
    commitFlyoutRetry: flyoutRetry.emit,
    commitFlyoutLeft: flyoutLeft.emit,
    pushUpdate: (snapshot) => { for (const l of updateListeners) l(snapshot); },
    pushEditorState: editorState.emit,
    documentChanged: documentChanged.emit,
    editorCommand: editorCommand.emit,
    editorFlush: editorFlush.emit,
    editorResync: editorResync.emit,
    editorFocusAsk: editorFocusAsk.emit,
    editorFocus: (tabId, ask) => editorFocus.emit({ tabId, ...(ask !== undefined ? { ask } : {}) }),
    editorReveal: editorReveal.emit,
    designReplay: designReplay.emit,
    designClosed: designClosed.emit,
    filesChanged: filesChanged.emit,
    filesTransferProgress: filesTransferProgress.emit,
    filesClipboardChanged: filesClipboardChanged.emit,
    searchResults: searchResults.emit,
    searchDone: searchDone.emit,
    searchFocus: searchFocus.emit,
    searchFileUpdate: searchFileUpdate.emit,
    searchCommand: searchCommand.emit,
    searchEditorHighlights: searchEditorHighlights.emit,
    ...overrides,
  };
}

// A settings request or push without a page names a chat of its own generation, so each attachment shows other settings.
const fakeSettingsPage = (generation: number): OverlaySettingsPage => ({ authority: 'local', chat: `chat-${generation}` });
type SettingsRequest = Extract<OverlayRequest, { kind: 'settings' }>;
type FakeOverlayRequest = Exclude<OverlayRequest, SettingsRequest> | (Omit<SettingsRequest, 'page'> & { readonly page?: OverlaySettingsPage });

export type FakeOverlayApi = DamoclesOverlayApi & {
  request: (id: string, request: FakeOverlayRequest) => void;
  cancel: (id: string) => void;
  toast: (toast: OverlayToast) => void;
  dismissToast: (id: string) => void;
  // main's F6 toast stop
  focusToasts: () => void;
  pushState: (state: OverlayState) => void;
  // main's side of the settings attachment
  settingsMessage: (message: ExtensionToWebviewMessage) => void;
  settingsAttached: (generation: number, scopes?: OverlaySettingsScopes, page?: OverlaySettingsPage) => void;
  settingsTarget: (target: SettingsTarget) => void;
  prefsChanged: (prefs: OverlayPrefs) => void;
  // main's center: what getNotifications answers, and a push while the center is open
  center: { state: NotificationCenterState };
  pushNotifications: (state: NotificationCenterState) => void;
  // main's rasterize request
  rasterizeRequest: (request: OverlayRasterRequest) => void;
  // main's chime for a popup
  chime: (tone: ChimeTone) => void;
  // main's update state push while the settings modal is open
  pushUpdate: (snapshot: UpdateSnapshot) => void;
  // what getReleaseIndex answers, and getReleaseNotes per version
  releases: { index: ReleaseIndex; notes: Record<string, string> };
  // main's answer to each queryQuickOpen, and the shell's forwarded pane drag
  quickOpen: { answer: (query: QuickOpenQuery) => QuickOpenResponse };
  // what listCommands answers
  commands: { list: PaletteCommand[] };
  // what getTerminalProfiles answers, and main's push after it validates the profiles again
  terminalProfiles: { report: TerminalProfileReport };
  pushTerminalProfiles: (report: TerminalProfileReport) => void;
  // what terminalPickProfiles answers for a New Terminal pick's chosen target
  terminalPick: { answer: (projectKey: string | null) => Promise<PopupAnswer<TerminalPickShells>> };
  dropZonesPointer: (pointer: DropZonesPointer) => void;
  // what worktreeOptions and generateWorktreeMessage answer
  worktree: { options: PopupAnswer<ChatsWorktreeOptions>; continue: PopupAnswer<readonly ChatsContinueWorktree[]>; message: PopupAnswer<{ readonly message: string } | null> };
  // main's pushes while a connect request is open
  connectStep: (event: ConnectStepEvent) => void;
  connectHosts: (hosts: readonly HostCardInfo[]) => void;
  connectDistros: (distros: readonly WslDistroInfo[]) => void;
  // main's pushes while a connect or settings request is open: what listRemoteHosts answers, and the hosts after a change
  remoteHosts: { list: readonly RemoteHostEntry[] };
  hostEntries: (hosts: readonly RemoteHostEntry[]) => void;
  // main's host operation snapshots: what getHostOperations answers per host, and pushing one (the next revision unless named)
  hostOperations: Map<string, HostOperations>;
  pushHostOperations: (operations: Omit<HostOperations, 'revision'> & { readonly revision?: number }) => void;
  // main's push after a field of the attached scope tab's host changed
  settingsScopeHost: (host: OverlaySettingsScopes['host']) => void;
  // main's push while the tab shown waits for its host's core, and null once it attached again; a bare state carries no facts
  settingsAway: (away: Exclude<OverlaySettingsAway, 'switchOffered'> | OverlaySettingsAwayState | null) => void;
  // main asks the page before it ends or re-attaches the modal with unsaved edits
  settingsLeaveAsked: (askId: number) => void;
  // main's saved hosts and their away facts, while the modal shows
  settingsHostNames: (names: OverlaySettingsHostNames) => void;
  // main's live rows while a closeRemote request is open
  closeRemoteRows: (rows: readonly CloseRemoteRow[]) => void;
  // main's batch pushes while a replaceKeys request is open
  replaceKeysState: (batch: KeyReplacementBatch) => void;
  // what forgeHostDefaults answers per authority key (absent: loading), and main's pushes
  forge: { defaults: Map<string, HostDefaultsView> };
  forgeChanged: (changed: ForgeChanged) => void;
  forgeRows: (rows: ChooseAccountRows) => void;
  // what forgePipeline answers per repository (absent: null), and main's CI pushes while a pipeline request is open
  pipelines: Map<string, CiStatusView>;
  forgeCiChanged: (changed: CiChanged) => void;
  // main's pushes while a commitFlyout request is open: its new content, its moved anchor, and the shell's Tab focusing the card
  commitFlyoutUpdate: (update: CommitFlyoutRequest) => void;
  commitFlyoutMove: (move: CommitFlyoutMove) => void;
  commitFlyoutFocus: () => void;
  // main's state pushes while a forgePublish or forgeFork request is open
  forgePublishState: (state: PublishState) => void;
  forgeForkState: (state: ForkState) => void;
  designExportState: (state: DesignExportState) => void;
  // main's state pushes while a forgeProtectedBranch request is open
  forgeProtectedState: (state: ProtectedPushState) => void;
  // the install card main holds while the settings modal is open, each followed by main's push that it changed: a
  // damocles:// link's card, the open card's new preview, and the open card's install expiring
  installOpen: (preview: ThemeInstallPreview) => void;
  installUpdated: (preview: ThemeInstallPreview) => void;
  installExpired: (installId: string) => void;
  installClosed: () => void;
  installProgress: (progress: ThemeInstallProgress) => void;
  // main's push of the community store's view while the settings modal is open
  storeUpdated: (view: OverlayStoreView) => void;
};

// A control's name from its content as assistive technology computes it: text and img names outside aria-hidden, parts apart.
export function contentName(element: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) parts.push(node.textContent ?? '');
    else if (node instanceof Element && node.getAttribute('aria-hidden') !== 'true') {
      if (node.getAttribute('role') === 'img') parts.push(node.getAttribute('aria-label') ?? '');
      else node.childNodes.forEach(walk);
    }
  };
  element.childNodes.forEach(walk);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export const VERSION_INFO: VersionInfo = { version: '3.4.0', packaged: false, platform: 'win32', arch: 'x64', electron: '38.0.0', chromium: '140.0.0.0', node: '22.19.0' };

// A popup-scoped channel's answer while its popup is open.
export const opened = <T>(value: T): PopupAnswer<T> => ({ ok: true, value });

export function fakeOverlayApi(): FakeOverlayApi {
  const requestListeners = new Set<(id: string, request: OverlayRequest) => void>();
  const cancelListeners = new Set<(id: string) => void>();
  const toastListeners = new Set<(toast: OverlayToast) => void>();
  const dismissListeners = new Set<(id: string) => void>();
  const toastsFocusListeners = new Set<() => void>();
  const stateListeners = new Set<(state: OverlayState) => void>();
  const settingsListeners = new Set<(message: ExtensionToWebviewMessage) => void>();
  const attachedListeners = new Set<(attached: OverlaySettingsAttached) => void>();
  const targetListeners = new Set<(target: SettingsTarget) => void>();
  const prefsListeners = new Set<(prefs: OverlayPrefs) => void>();
  const notificationListeners = new Set<(state: NotificationCenterState) => void>();
  const rasterizeListeners = new Set<(request: OverlayRasterRequest) => void>();
  const chimeListeners = new Set<(tone: ChimeTone) => void>();
  const updateListeners = new Set<(snapshot: UpdateSnapshot) => void>();
  const releases = { index: { current: '3.4.0', versions: [{ version: '3.4.0', date: '2026-10-05' }, { version: '3.3.0', date: '2026-10-03' }] } as ReleaseIndex, notes: {} as Record<string, string> };
  const center: { state: NotificationCenterState } = { state: { entries: [], doNotDisturb: false, popupsOff: false } };
  const quickOpen = { answer: (query: QuickOpenQuery): QuickOpenResponse => ({ generation: query.generation, mention: false, results: [] }) };
  const pointer = emitter<DropZonesPointer>();
  const commands: { list: PaletteCommand[] } = { list: [] };
  const terminalProfiles: { report: TerminalProfileReport } = { report: { profiles: [], hidden: [], problems: [] } };
  const profilesChanged = emitter<TerminalProfileReport>();
  const terminalPick: FakeOverlayApi['terminalPick'] = { answer: async () => opened({ kind: 'shells', profiles: [] }) };
  const connectStep = emitter<ConnectStepEvent>();
  const connectHosts = emitter<readonly HostCardInfo[]>();
  const connectDistros = emitter<readonly WslDistroInfo[]>();
  const closeRemoteRows = emitter<readonly CloseRemoteRow[]>();
  const replaceKeysState = emitter<KeyReplacementBatch>();
  const forgeChanged = emitter<ForgeChanged>();
  const forgeRows = emitter<ChooseAccountRows>();
  const forge: FakeOverlayApi['forge'] = { defaults: new Map() };
  const forgeCiChanged = emitter<CiChanged>();
  const commitFlyoutUpdate = emitter<CommitFlyoutRequest>();
  const commitFlyoutMove = emitter<CommitFlyoutMove>();
  const commitFlyoutFocus = emitter<void>();
  const pipelines = new Map<string, CiStatusView>();
  const forgePublishState = emitter<PublishState>();
  const forgeForkState = emitter<ForkState>();
  const designExportState = emitter<DesignExportState>();
  const forgeProtectedState = emitter<ProtectedPushState>();
  const hostEntries = emitter<readonly RemoteHostEntry[]>();
  const operationsChanged = emitter<HostOperations>();
  const hostOperations = new Map<string, HostOperations>();
  let operationsRevision = 0;
  const settingsScopeHost = emitter<OverlaySettingsScopes['host']>();
  const settingsAway = emitter<OverlaySettingsAwayState | null>();
  const settingsLeaveAsked = emitter<number>();
  const settingsHostNames = emitter<OverlaySettingsHostNames>();
  const remoteHosts: { list: readonly RemoteHostEntry[] } = { list: [] };
  const worktree: FakeOverlayApi['worktree'] = { options: opened({ available: false, reason: 'notGit' }), continue: opened([]), message: opened(null) };
  const installCard: { current: OverlayInstallCurrent } = { current: {} };
  const installChanged = emitter<void>();
  const setInstallCard = (current: OverlayInstallCurrent): void => {
    installCard.current = current;
    installChanged.emit();
  };
  const installProgress = emitter<ThemeInstallProgress>();
  const storeUpdated = emitter<OverlayStoreView>();
  return {
    getState: vi.fn(async () => ({ locale: 'en' as const, platform: 'win32' as const })),
    onState: vi.fn((listener) => { stateListeners.add(listener); return () => stateListeners.delete(listener); }),
    onRequest: vi.fn((listener) => { requestListeners.add(listener); return () => requestListeners.delete(listener); }),
    onCancel: vi.fn((listener) => { cancelListeners.add(listener); return () => cancelListeners.delete(listener); }),
    ack: vi.fn(),
    shown: vi.fn(),
    answer: vi.fn(),
    onToast: vi.fn((listener) => { toastListeners.add(listener); return () => toastListeners.delete(listener); }),
    onToastDismiss: vi.fn((listener) => { dismissListeners.add(listener); return () => dismissListeners.delete(listener); }),
    resolveToast: vi.fn(),
    copyToast: vi.fn(),
    reportToastArea: vi.fn(),
    reportToastPointer: vi.fn(),
    onToastsFocus: vi.fn((listener) => { toastsFocusListeners.add(listener); return () => toastsFocusListeners.delete(listener); }),
    leaveToasts: vi.fn(),
    holdToast: vi.fn(),
    getNotifications: vi.fn(async () => opened(center.state)),
    onNotifications: vi.fn((listener) => { notificationListeners.add(listener); return () => notificationListeners.delete(listener); }),
    clearNotifications: vi.fn(async () => opened(undefined)),
    setDoNotDisturb: vi.fn(async () => opened(undefined)),
    onRasterize: vi.fn((listener) => { rasterizeListeners.add(listener); return () => rasterizeListeners.delete(listener); }),
    rasterized: vi.fn(),
    onChime: vi.fn((listener) => { chimeListeners.add(listener); return () => chimeListeners.delete(listener); }),
    settingsSend: vi.fn(),
    setSettingsScope: vi.fn(async (scope: OverlaySettingsScope) => ({ ok: true as const, value: scope })),
    allowHostYolo: vi.fn(async () => ({ ok: true as const, value: false })),
    signInScopeHost: vi.fn(async () => opened(undefined)),
    connectScopeHost: vi.fn(async () => opened({ ok: true })),
    updateScopeHost: vi.fn(async () => opened({ outcome: 'started' as const })),
    addToScopeHost: vi.fn(async () => opened({ ok: true })),
    onSettingsMessage: vi.fn((listener) => { settingsListeners.add(listener); return () => settingsListeners.delete(listener); }),
    onSettingsAttached: vi.fn((listener) => { attachedListeners.add(listener); return () => attachedListeners.delete(listener); }),
    onSettingsTarget: vi.fn((listener) => { targetListeners.add(listener); return () => targetListeners.delete(listener); }),
    getPrefs: vi.fn(async (): Promise<OverlayPrefs> => ({ values: { 'damocles.desktop.theme': 'system', 'damocles.desktop.language': 'system' }, languageAtLaunch: 'system' })),
    onPrefsChanged: vi.fn((listener) => { prefsListeners.add(listener); return () => prefsListeners.delete(listener); }),
    setPref: vi.fn(async () => opened({ ok: true as const, file: '/home/u/.damocles/settings.json' })),
    relaunch: vi.fn(async () => opened(undefined)),
    resetLayout: vi.fn(async () => opened(undefined)),
    getThemes: vi.fn(async () => opened<OverlayThemesResult>({
      ok: true,
      themes: [{ status: 'ok' as const, id: BUILTIN_THEME.id, name: BUILTIN_THEME.name, builtin: true, theme: BUILTIN_THEME }],
      shown: { themeId: BUILTIN_THEME.id, kind: 'dark', decidedBy: 'system' },
      preferred: { dark: BUILTIN_THEME.id, light: BUILTIN_THEME.id },
      mode: 'system',
      schedule: { schedule: { enabled: false, rules: [] }, now: 0, zone: 'UTC', osKind: 'dark', systemLocale: 'en-GB' },
      history: [],
    })),
    themeAction: vi.fn(async () => opened({ ok: true as const })),
    projectLookImage: vi.fn(async () => opened({ ok: false as const, cancelled: true as const })),
    starGroupPreview: vi.fn(async () => opened(undefined)),
    onThemesChanged: vi.fn(() => () => undefined),
    importTheme: vi.fn(async () => opened({ ok: false as const, cancelled: true as const })),
    installFromUrl: vi.fn(async () => opened({ ok: false as const, error: 'No theme there.' })),
    installCommit: vi.fn(async () => opened({ ok: false as const, error: 'No install card is open.' })),
    installCancel: vi.fn(async () => opened(undefined)),
    installAllowFlash: vi.fn(async () => opened(true)),
    exportPlan: vi.fn(async () => opened({ ok: false as const, error: 'No such theme.' })),
    exportSave: vi.fn(async () => opened({ ok: false as const, cancelled: true as const })),
    installCurrent: vi.fn(async () => opened(installCard.current)),
    onInstallChanged: vi.fn(installChanged.listen),
    onInstallProgress: vi.fn(installProgress.listen),
    storeList: vi.fn(async () => opened<OverlayStoreResult>({ ok: true, view: { state: 'off', entries: [] } })),
    storeInstall: vi.fn(async () => opened<ThemeInstallStart>({ ok: false, error: 'No such entry.' })),
    cancelPrepare: vi.fn(async () => opened(undefined)),
    onStoreUpdated: vi.fn(storeUpdated.listen),
    themeEditor: {
      getSession: vi.fn(async () => null),
      onSession: vi.fn(() => () => undefined),
      onPreviewTakenOver: vi.fn(() => () => undefined),
      onPreviewRefused: vi.fn(() => () => undefined),
      preview: vi.fn(),
      save: vi.fn(async () => ({ ok: true as const })),
      duplicate: vi.fn(async () => ({ ok: true as const })),
      close: vi.fn(),
      setDirty: vi.fn(),
      onMoveAsked: vi.fn(() => () => undefined),
      answerMove: vi.fn(),
      captureArrangement: vi.fn(async () => ({ ok: true as const, arrangement: {} })),
      onOutside: vi.fn(() => () => undefined),
      reload: vi.fn(),
      peek: vi.fn(),
      openSettings: vi.fn(),
      importFontFile: vi.fn(async () => ({ ok: false as const, cancelled: true as const })),
      importFontBytes: vi.fn(async () => ({ ok: false as const, error: 'closed' })),
      importImageFile: vi.fn(async () => ({ ok: false as const, cancelled: true as const })),
      onImportProgress: vi.fn(() => () => undefined),
      allowFlash: vi.fn(async () => ({ ok: false as const, error: 'closed' })),
      importSpriteFile: vi.fn(async () => ({ ok: false as const, cancelled: true as const })),
    },
    getUpdate: vi.fn(async () => opened(DISABLED_UPDATE)),
    onUpdate: vi.fn((listener) => { updateListeners.add(listener); return () => updateListeners.delete(listener); }),
    checkForUpdates: vi.fn(async () => opened(undefined)),
    restartToUpdate: vi.fn(async () => opened(undefined)),
    showUpdateLog: vi.fn(async () => opened(undefined)),
    copyVersionInfo: vi.fn(async () => opened(undefined)),
    getVersionInfo: vi.fn(async () => opened(VERSION_INFO)),
    openReleasePage: vi.fn(async () => opened(undefined)),
    getReleaseIndex: vi.fn(async () => opened(releases.index)),
    getReleaseNotes: vi.fn(async (version: string) => opened({ version, markdown: releases.notes[version] ?? '' })),
    queryQuickOpen: vi.fn(async (query: QuickOpenQuery) => opened(quickOpen.answer(query))),
    quickOpenPath: vi.fn(async (): Promise<PopupAnswer<QuickOpenResponse | null>> => opened(null)),
    listCommands: vi.fn(async () => opened(commands.list)),
    getTerminalProfiles: vi.fn(async (): Promise<PopupAnswer<TerminalProfileReport>> => opened(terminalProfiles.report)),
    onTerminalProfiles: vi.fn(profilesChanged.listen),
    terminalPickProfiles: vi.fn((request: { readonly projectKey: string | null }) => terminalPick.answer(request.projectKey)),
    onDropZonesPointer: vi.fn(pointer.listen),
    browseInput: vi.fn(async (): Promise<PopupAnswer<InputBrowseResult | null>> => opened(null)),
    worktreeOptions: vi.fn(async () => worktree.options),
    continueWorktrees: vi.fn(async () => worktree.continue),
    generateWorktreeMessage: vi.fn(async () => worktree.message),
    checkHostName: vi.fn(async (name: string) => opened({ ok: true as const, name: name.trim() })),
    renameHost: vi.fn(async (_hostId: string, name: string) => opened({ ok: true as const, name: name.trim() })),
    parseHost: vi.fn(async (input: string) => opened({ ok: true as const, destinationLabel: input, options: [], prefillName: input, nameCheck: { ok: true as const, name: input } })),
    startConnect: vi.fn(async () => opened({ ok: true as const, attemptId: 'attempt-1', hostId: 'host-new' })),
    answerConnect: vi.fn(async () => opened(undefined)),
    cancelConnect: vi.fn(async () => opened(undefined)),
    browseHost: vi.fn(async (_hostId: string, path?: string) => opened({ ok: true as const, path: path ?? '/home/u', home: '/home/u', separator: '/' as const, folders: [] })),
    pickHostFolder: vi.fn(async () => opened({ projectKey: 'remote-project' })),
    hostRuns: vi.fn(async () => opened([])),
    killHostRun: vi.fn(async () => opened(undefined)),
    endTerminalHost: vi.fn(async () => opened(true)),
    openHostRun: vi.fn(async () => opened(undefined)),
    showHostLog: vi.fn(async () => opened(undefined)),
    copyHostKeyCommand: vi.fn(async () => opened(undefined)),
    hostUpdateAction: vi.fn(async () => opened(undefined)),
    setInstallFolder: vi.fn(async () => opened({ ok: true as const })),
    onConnectStep: vi.fn(connectStep.listen),
    onConnectHosts: vi.fn(connectHosts.listen),
    onConnectDistros: vi.fn(connectDistros.listen),
    allowBackgroundWork: vi.fn(async (): Promise<PopupAnswer<LingerResult>> => opened({ result: 'enabled' })),
    onCloseRemoteRows: vi.fn(closeRemoteRows.listen),
    onReplaceKeysState: vi.fn(replaceKeysState.listen),
    retryOldKey: vi.fn(async () => opened({ ok: true as const })),
    replaceHostKeys: vi.fn(async () => opened(undefined)),
    startReplaceKeys: vi.fn(async () => opened(undefined)),
    stopReplaceKeys: vi.fn(async () => opened(undefined)),
    retryReplaceKey: vi.fn(async () => opened(undefined)),
    forgeHostDefaults: vi.fn(async (authorityKey: string) => opened(forge.defaults.get(authorityKey) ?? { state: 'loading' as const })),
    setForgeHostDefault: vi.fn(async () => opened(true)),
    openForgeAccounts: vi.fn(async () => opened(undefined)),
    onForgeChanged: vi.fn(forgeChanged.listen),
    onForgeChooseAccountRows: vi.fn(forgeRows.listen),
    forge,
    forgeChanged: forgeChanged.emit,
    forgeRows: forgeRows.emit,
    forgePipeline: vi.fn(async (repoId: string) => opened(pipelines.get(repoId) ?? null)),
    forgeJobAction: vi.fn(async () => opened(true)),
    forgeJobLogOpen: vi.fn(async () => opened(undefined)),
    forgeOpenOnServer: vi.fn(async () => opened<string | null>('gitlab.indigital.gr')),
    forgeCopyLink: vi.fn(async () => opened<string | null>('gitlab.indigital.gr')),
    forgePipelineToChat: vi.fn(async () => opened(true)),
    forgeCloneAccounts: vi.fn(async () => opened<CloneAccountsView>({ empty: 'noAccount' })),
    forgeCloneSearch: vi.fn(async (accountId: string, _query: string, requestId: number) => opened<CloneSearchAnswer>({ requestId, accountId, rows: [] })),
    forgeClonePaste: vi.fn(async () => opened<ClonePasteAnswer>({ row: null })),
    forgeCloneStart: vi.fn(async () => opened<CloneStartAnswer>({ kind: 'started' })),
    onForgeCiChanged: vi.fn(forgeCiChanged.listen),
    placeCommitFlyout: vi.fn(async () => opened(undefined)),
    leaveCommitFlyout: vi.fn(async () => opened(undefined)),
    commitFlyoutOpenChanges: vi.fn(async () => opened(undefined)),
    commitFlyoutAddToChat: vi.fn(async () => opened(undefined)),
    commitFlyoutCopyMessage: vi.fn(async () => opened(undefined)),
    commitFlyoutCopyHash: vi.fn(async () => opened(undefined)),
    commitFlyoutOpenFile: vi.fn(async () => opened(undefined)),
    commitFlyoutOpenReference: vi.fn(async () => opened(undefined)),
    commitFlyoutOpenPipeline: vi.fn(async () => opened<string | null>('gitlab.indigital.gr')),
    commitFlyoutOpenMerged: vi.fn(async () => opened(undefined)),
    commitFlyoutRetryStatus: vi.fn(async () => opened(undefined)),
    onCommitFlyoutUpdate: vi.fn(commitFlyoutUpdate.listen),
    onCommitFlyoutMove: vi.fn(commitFlyoutMove.listen),
    onCommitFlyoutFocus: vi.fn(commitFlyoutFocus.listen),
    commitFlyoutUpdate: commitFlyoutUpdate.emit,
    commitFlyoutMove: commitFlyoutMove.emit,
    commitFlyoutFocus: () => commitFlyoutFocus.emit(undefined),
    // a test sets each answer with mockResolvedValue; absent, the artifact has no history
    artifactHistory: vi.fn(async () => opened<ArtifactHistoryView | undefined>(undefined)),
    artifactRestore: vi.fn(async () => opened<ArtifactRestoreResult>('missing')),
    artifactPrune: vi.fn(async () => opened<ArtifactPruneResult>('missing')),
    designExportStart: vi.fn(async () => opened<'started' | 'cancelled'>('started')),
    designExportCancel: vi.fn(async () => opened(undefined)),
    onDesignExportState: vi.fn(designExportState.listen),
    designExportState: designExportState.emit,
    pipelines,
    forgeCiChanged: forgeCiChanged.emit,
    forgePublishSubmit: vi.fn(async () => opened<FlowStart>('started')),
    forgeForkStart: vi.fn(async () => opened<FlowStart>('started')),
    onForgePublishState: vi.fn(forgePublishState.listen),
    onForgeForkState: vi.fn(forgeForkState.listen),
    forgePublishState: forgePublishState.emit,
    forgeForkState: forgeForkState.emit,
    forgePublishOwners: vi.fn(async () => opened<PublishOwnersAnswer>({ status: 'loaded', owners: [], truncated: false })),
    forgeProtectedCheckName: vi.fn(async (_requestId: string, name: string) => opened<BranchNameCheck>({ name })),
    forgeProtectedPush: vi.fn(async () => opened<FlowStart>('started')),
    onForgeProtectedState: vi.fn(forgeProtectedState.listen),
    forgeProtectedState: forgeProtectedState.emit,
    listRemoteHosts: vi.fn(async () => opened(remoteHosts.list)),
    setHostSetting: vi.fn(async () => opened(undefined)),
    revokeCredentialHost: vi.fn(async () => opened(undefined)),
    revokeForgeAccount: vi.fn(async () => opened(undefined)),
    deliverHeldMemory: vi.fn(async (): Promise<PopupAnswer<HeldMemoryResult>> => opened({ ok: true as const })),
    discardHeldMemory: vi.fn(async (): Promise<PopupAnswer<HeldMemoryResult>> => opened({ ok: true as const })),
    setUpPasswordless: vi.fn(async () => opened({ ok: true as const })),
    removalInfo: vi.fn(async () => opened({ runs: [], offerRemoveKey: false, offerDisableLinger: false, otherDevices: [], sharedKeyHosts: [], sharedKeyHostCount: 0 })),
    removeServer: vi.fn(async (): Promise<PopupAnswer<RemoveServerResult>> => opened({ ok: true as const, notices: [] })),
    retryRemoval: vi.fn(async (): Promise<PopupAnswer<RemoveServerResult>> => opened({ ok: true as const, notices: [] })),
    getHostOperations: vi.fn(async (hostId: string) => opened(hostOperations.get(hostId) ?? { hostId, revision: 0 })),
    makePrivate: vi.fn(async (): Promise<PopupAnswer<FolderRepairResult>> => opened({ ok: true as const, exposed: [] })),
    cancelRepair: vi.fn(async () => opened(undefined)),
    conversionInfo: vi.fn(async () => opened({ runs: [] })),
    convertToWsl2: vi.fn(async () => opened(undefined)),
    rebuildInfo: vi.fn(async () => opened({ runs: [] })),
    rebuildContainer: vi.fn(async () => opened(undefined)),
    listContainers: vi.fn(async () => opened({ ok: true as const, engine: 'docker' as const, containers: [] })),
    pickContainerFolder: vi.fn(async () => opened(null)),
    checkContainerFolder: vi.fn(async (_via: string, folder: string) => opened({ ok: false as const, code: 'noDevcontainerConfig' as const, folder })),
    forgetHost: vi.fn(async () => opened(undefined)),
    openHostSettings: vi.fn(async () => opened(undefined)),
    onHostEntries: vi.fn(hostEntries.listen),
    onHostOperations: vi.fn(operationsChanged.listen),
    onSettingsScopeHost: vi.fn(settingsScopeHost.listen),
    settingsScopeHost: settingsScopeHost.emit,
    onSettingsAway: vi.fn(settingsAway.listen),
    settingsAway: (away) => settingsAway.emit(typeof away === 'string' ? { state: away } : away),
    setSettingsDirty: vi.fn(),
    onSettingsLeaveAsked: vi.fn(settingsLeaveAsked.listen),
    takeSettingsLeave: vi.fn(),
    answerSettingsLeave: vi.fn(),
    settingsLeaveAsked: settingsLeaveAsked.emit,
    onSettingsHostNames: vi.fn(settingsHostNames.listen),
    settingsHostNames: settingsHostNames.emit,
    remoteHosts,
    hostEntries: hostEntries.emit,
    hostOperations,
    pushHostOperations: (operations) => {
      operationsRevision = Math.max(operationsRevision + 1, operations.revision ?? 0);
      const snapshot: HostOperations = { ...operations, revision: operations.revision ?? operationsRevision };
      // a late, older snapshot reaches the page, but main's current one stays the newest
      if (snapshot.revision > (hostOperations.get(snapshot.hostId)?.revision ?? -1)) hostOperations.set(snapshot.hostId, snapshot);
      operationsChanged.emit(snapshot);
    },
    connectStep: connectStep.emit,
    connectHosts: connectHosts.emit,
    connectDistros: connectDistros.emit,
    closeRemoteRows: closeRemoteRows.emit,
    replaceKeysState: replaceKeysState.emit,
    worktree,
    request: (id, request) => {
      const full = (request.kind === 'settings' ? { ...request, page: request.page ?? fakeSettingsPage(request.generation) } : request) as OverlayRequest;
      for (const l of requestListeners) l(id, full);
    },
    cancel: (id) => { for (const l of cancelListeners) l(id); },
    toast: (toast) => { for (const l of toastListeners) l(toast); },
    dismissToast: (id) => { for (const l of dismissListeners) l(id); },
    focusToasts: () => { for (const l of toastsFocusListeners) l(); },
    pushState: (state) => { for (const l of stateListeners) l(state); },
    settingsMessage: (message) => { for (const l of settingsListeners) l(message); },
    settingsAttached: (generation, scopes, page = fakeSettingsPage(generation)) => { for (const l of attachedListeners) l({ generation, page, ...(scopes ? { scopes } : {}) }); },
    settingsTarget: (target) => { for (const l of targetListeners) l(target); },
    prefsChanged: (prefs) => { for (const l of prefsListeners) l(prefs); },
    center,
    pushNotifications: (state) => { center.state = state; for (const l of notificationListeners) l(state); },
    rasterizeRequest: (request) => { for (const l of rasterizeListeners) l(request); },
    chime: (tone) => { for (const l of chimeListeners) l(tone); },
    pushUpdate: (snapshot) => { for (const l of updateListeners) l(snapshot); },
    releases,
    quickOpen,
    commands,
    terminalProfiles,
    terminalPick,
    pushTerminalProfiles: (report) => { terminalProfiles.report = report; profilesChanged.emit(report); },
    dropZonesPointer: pointer.emit,
    installOpen: (preview) => setInstallCard({ preview }),
    installUpdated: (preview) => setInstallCard({ preview }),
    installExpired: (installId) => setInstallCard({ expired: installId }),
    installClosed: () => setInstallCard({}),
    installProgress: installProgress.emit,
    storeUpdated: storeUpdated.emit,
  };
}

export class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  observed: Element[] = [];
  readonly callback: () => void;
  constructor(callback: () => void) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe(element: Element): void {
    this.observed.push(element);
  }
  unobserve(): void {}
  disconnect(): void {
    this.observed = [];
  }
}
