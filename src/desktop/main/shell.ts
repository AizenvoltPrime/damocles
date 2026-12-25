import { randomBytes } from 'node:crypto';
import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle, type WebContents } from 'electron';
import { HOST_THEME_STYLE_ID, HOST_TRUSTED_STYLE_ID } from '../../shared/host-theme';
import { isSettingsSectionId, type SettingsSectionId } from '../../shared/settings-sections';
import { MAX_BROWSER_URL_LENGTH } from '../../shared/typed-address';
import { parsePdfCommand } from '../../shared/file-viewer-api';
import { isArtifactId, type ArtifactDeleteResult, type ArtifactList, type SessionArtifactsSummary } from '../../shared/types/artifacts';
import { isTimeZone } from '../../shared/themes/schedule';
import { isTagColor, type TagColor } from '../../shared/tag-colors';
import { HOST_ID } from '../daemon/control-messages';
import { MAX_HOST_NAME_LENGTH, type CommitFlyoutClosed, type CommitFlyoutLeft, type CommitFlyoutMove, type CommitFlyoutRequest, type CommitFlyoutTarget, type NameCheck, type OverlayAnswer, type OverlayRect, type OverlayRequest, type WslDistroInfo } from '../preload/overlay-channels';
import { isWslDistroName } from './remote/wsl/distro-name';
import type { PanelTheme } from '../preload/panel-channels';
import {
  BROWSER_ACTIONS,
  DESIGN_PREVIEW_ACTIONS,
  MAX_DESIGN_WIDTH,
  MAX_DESIGN_ZOOM,
  MIN_DESIGN_WIDTH,
  MIN_DESIGN_ZOOM,
  type DesignPreviewActionRequest,
  type DesignPreviewSet,
  HTML_PREVIEW_ACTIONS,
  type HtmlPreviewActionRequest,
  type ViewerActionRequest,
  ARTIFACT_ACTIONS,
  type ArtifactGalleryImportFile,
  type ArtifactGalleryRequest,
  type ArtifactActionRequest,
  EDITOR_TAB_ACTIONS,
  MAX_FORMAT_ERROR_CHARS,
  MAX_FORMAT_TAB_SIZE,
  GRID_PANES,
  GRID_SLOTS,
  MAX_CHAT_NAME_LENGTH,
  MAX_EDITOR_LINE,
  MAX_EDITOR_TAB_INDEX,
  MAX_EDITOR_TEXT_CHARS,
  MAX_COPY_IN_PATH_LENGTH,
  MAX_COPY_IN_PATHS,
  MAX_FILE_NAME_LENGTH,
  MAX_ID_LENGTH,
  MAX_REPLACE_FILES,
  MAX_REPLACE_OCCURRENCES,
  MAX_SEARCH_LENGTH,
  MAX_SEARCH_PAYLOAD_MATCHES,
  MAX_SHELL_COORDINATE,
  MAX_REORDER_KEYS,
  MAX_WORKTREE_ORDER,
  MAX_TAG_LENGTH,
  parsePageMotion,
  PRIVATE_HOME_ACTIONS,
  type PrivateHomeAction,
  SHELL_CHANNELS,
  SHELL_FOCUS_PARTS,
  SCREENSHOT_NOTICE_HOLDS,
  WINDOW_CONTROLS,
  type BrowserActionRequest,
  type BrowserNavigateRequest,
  type ChatMutationResult,
  type DropZonesPointer,
  type EditorConflictRequest,
  type EditorConflictResult,
  type EditorBuiltinFormatFailure,
  type EditorFocus,
  type EditorFormatReply,
  type EditorFormatRequest,
  type EditorOpenRequest,
  type EditorOpenResult,
  type EditorSaveResult,
  type EditorSelectionRange,
  type EditorTabRequest,
  type EditorMoveTabRequest,
  type EditorFocusPageRequest,
  type EditorEdit,
  type EditorTextChange,
  type EditorTextRequest,
  type FileRef,
  type FileRefs,
  type FilesClipboardChanged,
  type FilesClipboardSetRequest,
  type FilesCopyInRequest,
  type FilesCreateRequest,
  type FilesDropRowRequest,
  type FilesPasteResult,
  type FilesTransferProgress,
  type FilesTransferStartResult,
  type FilesDeleteManyResult,
  type FilesListResult,
  type FilesMutationResult,
  type GridPane,
  type GridSlot,
  type EditorCommand,
  type DesignReplayProgress,
  type DesignFreeze,
  type DesignMarkupSendRequest,
  type DesignTweakApplyRequest,
  type DesignTweakKeepRequest,
  type DesignMarkupSent,
  type FilesChanged,
  type ShellDocumentContent,
  type ShellEditorState,
  type OpenAsProjectRequest,
  type OpenAsProjectResult,
  type ReopenInWslResult,
  type ReopenInContainerResult,
  type ProjectsView,
  type RemoveProjectResult,
  type ProjectLookResult,
  type SelectChatOptions,
  type SelectChatResult,
  type ShellChatList,
  type ShellFocusPart,
  type SearchCommandMessage,
  type SearchConfirmReplaceRequest,
  type SearchCopyRequest,
  type SearchCopyTarget,
  type SearchDismissRequest,
  type SearchDone,
  type SearchEditorConfig,
  type SearchEditorHighlights,
  type SearchEditorOpenRequest,
  type SearchEditorOpenResult,
  type SearchEditorOpenResultRequest,
  type SearchFileKey,
  type SearchFileUpdate,
  type SearchFocus,
  type SearchPreviewRequest,
  type SearchPreviewResult,
  type SearchReplaceRequest,
  type SearchReplaceResult,
  type SearchResultsBatch,
  type SearchStartRequest,
  type SearchStartResult,
  type ShellGridSizes,
  type ShellLayoutScope,
  type ShellLocale,
  type ShellSidebarLayout,
  type ShellViewStateSave,
  type ShellState,
  type StarredEdit,
  type StarredEditResult,
  type WindowControl,
  WORKTREE_FINISH_ACTIONS,
  type ChatsWorktreeOptions,
  type NewChatInWorktreeRequest,
  type NewChatWorktree,
  type ShowFolderRequest,
  type WorktreeFinishAction,
  type WorktreeFinishRequest,
  type ScreenshotNoticeHold,
  MAX_EDITOR_LINK_CHARS,
  MAX_STAR_GROUP_NAME_CHARS,
  MAX_STARRED_CHATS,
  isStarGroupId,
  type EditorOpenLink,
} from '../preload/shell-channels';
import { isFullRefName } from '../preload/scm-channels';
import { isWorktreeId } from '../../shared/worktree-id';
import { isUpdateAction, type UpdateAction, type UpdateSnapshot } from '../preload/updates';
import {
  MAX_TERMINAL_ACK_CHARS,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_GROUP_PANES,
  MAX_TERMINAL_INPUT_CHARS,
  MAX_TERMINAL_LINK_PATH_LENGTH,
  MAX_TERMINAL_LINK_PATHS,
  MAX_TERMINAL_LINK_POSITION,
  MAX_TERMINAL_WEB_LINK_CHARS,
  MAX_TERMINAL_ROWS,
  TERMINAL_CHANNELS,
  TERMINAL_DROP_SIDES,
  isTerminalPasteChord,
  type TerminalAction,
  type TerminalAddToChat,
  type TerminalCreateRequest,
  type TerminalTarget,
  type TerminalCreateResult,
  type TerminalData,
  type TerminalScreen,
  type TerminalDropSide,
  type TerminalLinkKind,
  type TerminalMove,
  type TerminalOpenLink,
  type TerminalOpenWebLink,
  type TerminalPaste,
  type TerminalResolveLinks,
  type TerminalState,
} from '../preload/terminal-channels';
import { MAX_TERMINAL_ATTACHMENT_CHARS, MAX_TERMINAL_ATTACHMENT_OMITTED_LINES } from '../preload/terminal-attachment-cap';
import { REVIEW_CHANNELS, type ChatReviewFileDiffResult, type ChatReviewSendResult } from '../preload/review-channels';
import { PORTS_CHANNELS, type PortsView } from '../preload/ports-channels';
import { FORGE_CHANNELS, JOB_LOG_ACTIONS, type CiChanged, type ForgeChanged, type JobLogAction, type JobLogUpdate } from '../preload/forge-channels';
import type { CiStatusView, CommitStatusView, JobLogView } from '../../shared/forge/ci';
import type { AuthorAvatars, ContainingChange, HistoryForgeContext } from '../../shared/forge/history';
import type { ShellPortsActions } from './remote/ports/ports-controller';
import {
  SCM_CHANNELS,
  type ScmBlameResult,
  type ScmMergeFileResult,
  type ScmMergeInputsResult,
  type ScmQuickDiffBaseResult,
  type ScmHistoryResult,
  type ScmCommitDetailsResult,
  type ScmResource,
  type ScmTimelineResult,
  type ScmCommitInput,
  type ScmCommitResult,
  type ScmDecorations,
  type ScmFileDiffResult,
  type ScmGenerateResult,
  type ScmRepoSnapshot,
  type ScmRunResult,
  type ScmArtifactsChanged,
  type ScmArtifactsResult,
  type ScmCloneState,
  type ScmSetInput,
  type ScmSettings,
  type ScmShellCommand,
  type ScmShellState,
  type ScmView,
} from '../preload/scm-channels';
import { parseTerminalName } from './terminal/terminal-service';
import { isTerminalId } from '../pty-host/protocol';
import { distinctParents, isRelativeFilePath } from '../../shared/relative-path';
import { MAX_CONTEXT_LINES, MAX_REPLACEMENT_LENGTH, MAX_SEARCH_GLOBS_LENGTH, MAX_SEARCH_PATTERN_LENGTH, type SearchQuery, type SearchRange } from '../../shared/text-search';
import { GestureGrant, isActivationKey, isContextMenuKey, isContextMenuMouse, isPrimaryClick } from './clipboard-gestures';
import { isRelativeOrRoot } from '../local-services/confine';
import { PROJECTS_VIEWS } from '../local-services/desktop-configuration';
import { parseCommitFlyoutMove, parseCommitFlyoutRequest, parseOverlayRequest, parseRect } from './overlay';
import { APP_ORIGIN, SHELL_PAGE_URL } from './protocol';
import { loadAppPage, loggableUrl, mainFrameLoadFailed } from './security';
import { asJsonValue, isPanelSender } from './views';
import {
  isGraphRoot,
  parseFilesViewState,
  parseFoldedGroups,
  parseGraphChoice,
  parseGridSizes,
  parseRepositoryRows,
  parseSearchEditorConfig,
  parseSearchViewState,
  parseSidebarLayout,
} from './window-layout-store';
import { parseRootKey } from '../preload/folder-root';
import { TWEAK_ID, TWEAK_TOKEN_NAME } from '../../shared/design-tweaks';
import { MAX_DESIGN_NAME_CHARS } from '../../shared/design-paths';
import { MAX_MARKUP_JSON_CHARS } from '../../shared/design-markup';

// What the shell may ask for; every key and chat id is resolved against main's own lists by the implementation.
export interface ShellActions {
  // ShellHost numbers each state it gives the page
  state(): Omit<ShellState, 'revision'>;
  addProject(): Promise<void>;
  removeProject(key: string): Promise<RemoveProjectResult>;
  locateProject(key: string): Promise<void>;
  retryRelocation(key: string): Promise<void>;
  abandonRelocation(key: string): Promise<void>;
  projectLook(key: string): Promise<ProjectLookResult>;
  selectProject(key: string): Promise<void>;
  grantTrust(key: string): Promise<void>;
  // undefined: projectKey is not a project of main's list
  listChats(projectKey: string): Promise<ShellChatList | undefined>;
  searchChats(projectKey: string, query: string): Promise<ShellChatList | undefined>;
  selectChat(chatId: string, options?: SelectChatOptions): Promise<SelectChatResult>;
  // worktree: the New menu's opt-in, a full refname not yet checked against the project's options
  newChat(projectKey: string | undefined, worktree?: NewChatWorktree): Promise<void>;
  // main checks the worktree is a live chat worktree of that project
  newChatInWorktree(request: NewChatInWorktreeRequest): Promise<void>;
  worktreeOptions(projectKey: string): Promise<ChatsWorktreeOptions>;
  showFolder(request: ShowFolderRequest): Promise<void>;
  worktreeFinish(request: WorktreeFinishRequest): Promise<void>;
  // name is trimmed and within bounds
  renameChat(chatId: string, name: string): Promise<ChatMutationResult>;
  // tag is trimmed and within bounds; null removes it
  tagChat(chatId: string, tag: string | null): Promise<ChatMutationResult>;
  // tag is trimmed and within bounds; color passed isTagColor
  setTagColor(tag: string, color: TagColor): Promise<void>;
  // deleteArtifacts: the chat's artifacts folder goes too, after its session file
  deleteChat(chatId: string, deleteArtifacts?: true): Promise<ChatMutationResult>;
  // order: distinct ids, within MAX_WORKTREE_ORDER; main checks the project is listed. Resolves whether it saved the order.
  setWorktreeOrder(projectKey: string, order: readonly string[]): Promise<boolean>;
  // main resolves the chat's project for a star; an unstar goes by chat id alone
  setStarred(chatId: string, starred: boolean): Promise<void>;
  // edit: parseStarredEdit's ids; main checks them against the starred chats and groups. Resolves whether it saved the edit.
  editStarred(edit: StarredEdit): Promise<StarredEditResult>;
  // the chat's own artifacts; undefined when no checkbox shows (its core lacks artifacts.gallery, the setting is off)
  chatArtifacts(chatId: string): Promise<SessionArtifactsSummary | undefined>;
  // a design chat row's Export design…: the export dialog of the row's design
  exportDesign(chatId: string): Promise<void>;
  // request is a validated copy; focus returns to the shell page when the popup closes
  requestOverlay(request: OverlayRequest, returnFocus: WebContents): Promise<OverlayAnswer>;
  // The Graph's commit card; request, update and move are validated copies, and focus returns to the shell page when it closes
  commitFlyout(request: CommitFlyoutRequest, returnFocus: WebContents): Promise<CommitFlyoutClosed>;
  updateCommitFlyout(update: CommitFlyoutRequest): void;
  moveCommitFlyout(move: CommitFlyoutMove): void;
  closeCommitFlyout(): void;
  focusCommitFlyout(): void;
  // window DIP
  openAppMenu(anchor: { readonly x: number; readonly y: number }): void;
  toggleTheme(): void;
  // authority: a remote host's engine (the pill on its halted core); none: the local engine
  restartEngine(authority?: string): void;
  // Remote hosts; every hostId is resolved against the host store
  // null: main could not save the name
  renameHost(hostId: string, name: string): Promise<NameCheck | null>;
  renameHostOnCard(hostId: string): Promise<void>;
  showHostCard(hostId: string, anchor: OverlayRect): Promise<void>;
  openConnect(): Promise<void>;
  openHostFolder(hostId: string): Promise<void>;
  reconnectHost(hostId: string): Promise<void>;
  signInHost(hostId: string): Promise<void>;
  replaceHostKeys(hostId: string | undefined): Promise<void>;
  showHostLog(hostId: string): Promise<void>;
  // a busy daemon of another protocol: switch once its agents finish, or now after a confirmation (false: the user kept it)
  switchHostWhenIdle(hostId: string): Promise<void>;
  switchHostNow(hostId: string): Promise<boolean>;
  // the project rail; keys and groups are checked against main's own lists when the store writes
  setProjectsView(view: ProjectsView): Promise<void>;
  setProjectGroupCollapsed(group: string, collapsed: boolean): Promise<void>;
  reorderProjects(order: readonly string[]): Promise<boolean>;
  reorderProjectGroups(groupOrder: readonly string[]): Promise<boolean>;
  // relativePath passed isRelativeFilePath
  openAsProject(request: OpenAsProjectRequest): Promise<OpenAsProjectResult | null>;
  // WSL: the distros for Reopen in WSL..., the reopen itself (distro passed isWslDistroName), and a project's notice dismissed
  listWslDistros(): Promise<readonly WslDistroInfo[]>;
  reopenInWsl(projectKey: string, distro: string | undefined): Promise<ReopenInWslResult>;
  dismissWslNotice(projectKey: string): Promise<void>;
  reopenInContainer(projectKey: string): Promise<ReopenInContainerResult>;
  rebuildContainer(projectKey: string): Promise<void>;
  toggleSidebar(): void;
  showSidebar(): void;
  windowControl(control: WindowControl): void;
  openSettings(section: SettingsSectionId | undefined): void;
  setContentBounds(bounds: Rectangle): void;
  // the theme editor dock's slot in window DIPs; undefined while the shell shows none
  setThemeDockBounds(bounds: Rectangle | undefined): void;
  // the page's visibility (hidden while the window is covered or minimized) and the OS's reduced motion, which pause moving wallpapers
  setPageMotion(motion: { readonly visible: boolean; readonly reducedMotion: boolean }): void;
  // the IANA zone the page's Intl resolves, which follows the OS; main evaluates theme schedules in it
  setTimeZone(zone: string): void;
  endThemeDockPeek(): void;
  useMyTheme(): void;
  privateHomeAction(action: PrivateHomeAction): Promise<void>;
  // the keep-changes banner's Keep and Revert, and the Show in window strip's Stop showing
  keepThemeChanges(): Promise<void>;
  revertThemeChanges(): Promise<void>;
  stopShowingProposal(): Promise<void>;
  // the screenshot notice's Revoke and Dismiss, for the notice of that id only
  revokeScreenshotGrant(id: string): Promise<void>;
  dismissScreenshotNotice(id: string): void;
  // the pointer or keyboard focus entered or left the notice of that id
  holdScreenshotNotice(id: string, reason: ScreenshotNoticeHold, held: boolean): void;
  // the page painted the theme of this revision (ShellState.themeRevision)
  themeApplied(revision: number): void;
  // the page's document is going: a navigation of its main frame to another document started, or its renderer ended
  documentGone(): void;
  // the shell's renderer went away other than by a clean exit (the theme crash loop counts it)
  rendererGone(): void;
  // scope: the selection the report was made under, null when none was
  setSidebarLayout(layout: ShellSidebarLayout, scope: ShellLayoutScope | null): void;
  setGridSizes(sizes: ShellGridSizes, scope: ShellLayoutScope | null): void;
  // one key of the view state, parsed whole; main checks its key and revision
  saveViewState(save: ShellViewStateSave): void;
  setFocusedPart(part: ShellFocusPart | null): void;
  // the user's action moves keyboard focus into the shell page, to no tab an open asked for
  userFocused(): void;
  update(): UpdateSnapshot;
  runUpdateAction(action: UpdateAction): Promise<void>;
  // the layout grid; main applies the shared rules (moveGridPane) and publishes the layout in ShellState
  layoutMove(pane: GridPane, slot: GridSlot): void;
  toggleEditor(): void;
  toggleTerminal(): void;
  toggleMaximize(pane: GridPane): void;
  // the shell's pane drag; forwarded to the overlay while its dropZones request is open
  dropZonesPointer(pointer: DropZonesPointer): void;
  readonly editor: ShellEditorActions;
  readonly files: ShellFilesActions;
  readonly search: ShellSearchActions;
  readonly searchEditor: ShellSearchEditorActions;
  readonly browser: ShellBrowserActions;
  readonly design: ShellDesignActions;
  readonly htmlPreview: ShellHtmlPreviewActions;
  readonly viewer: ShellViewerActions;
  readonly artifact: ShellArtifactActions;
  readonly terminal: ShellTerminalActions;
  readonly scm: ShellScmActions;
  readonly review: ShellReviewActions;
  readonly ports: ShellPortsActions;
  // main/forge/forge-host.ts, which checks each payload field by field
  readonly forge: {
    repoAccounts(raw: unknown): Promise<unknown>;
    chooseAccount(raw: unknown): Promise<boolean>;
    openAccounts(raw: unknown): Promise<void>;
    ciStatus(raw: unknown): Promise<CiStatusView | null>;
    ciWatch(raw: unknown): Promise<void>;
    showPipeline(raw: unknown): Promise<void>;
    jobLogOpen(raw: unknown): Promise<void>;
    jobAction(raw: unknown): Promise<boolean>;
    openOnServer(raw: unknown): Promise<string | null>;
    commitStatus(raw: unknown): Promise<CommitStatusView | null>;
    historyContext(raw: unknown): Promise<HistoryForgeContext | null>;
    authorAvatars(raw: unknown): Promise<AuthorAvatars>;
    containingChange(raw: unknown): Promise<ContainingChange | null>;
    // a link from the editor, Graph or blame: main opens or copies it and tells the user; nothing comes back
    link(raw: unknown): Promise<void>;
    // the jobLog tab's id, checked by main/forge/job-log-tabs.ts
    jobLog(tabId: string): Promise<JobLogView>;
    jobLogRead(tabId: string): Promise<void>;
    jobLogVisible(tabId: string, visible: boolean): void;
    // false: the tab has no log read yet
    jobLogAction(tabId: string, action: JobLogAction): Promise<boolean>;
  };
  readonly gestures: ShellGestureActions;
  openQuickOpen(): Promise<void>;
  showCommands(): Promise<void>;
}

// Chat review tabs (review-channels.ts): each takes the raw payload, which chat-review-host.ts validates.
export interface ShellReviewActions {
  fileDiff(raw: unknown): Promise<ChatReviewFileDiffResult>;
  setScope(raw: unknown): Promise<void>;
  send(raw: unknown): Promise<ChatReviewSendResult>;
  discard(raw: unknown): Promise<void>;
  setDrafts(raw: unknown): Promise<void>;
}

// Source control (scm-channels.ts): each takes the raw payload, which scm-host.ts validates before anything reaches core.
export interface ShellScmActions {
  quickDiffBase(raw: unknown): Promise<ScmQuickDiffBaseResult>;
  blame(raw: unknown): Promise<ScmBlameResult>;
  timeline(raw: unknown): Promise<ScmTimelineResult>;
  history(raw: unknown): Promise<ScmHistoryResult>;
  commitDetails(raw: unknown): Promise<ScmCommitDetailsResult>;
  mergeInputs(raw: unknown): Promise<ScmMergeInputsResult>;
  mergeFile(raw: unknown): Promise<ScmMergeFileResult>;
  resource(raw: unknown): ScmResource | null;
  state(): ScmShellState;
  select(raw: unknown): void;
  run(raw: unknown): Promise<ScmRunResult>;
  commit(raw: unknown): Promise<ScmCommitResult>;
  generateMessage(raw: unknown): Promise<ScmGenerateResult>;
  fileDiff(raw: unknown): Promise<ScmFileDiffResult>;
  copy(raw: unknown): Promise<void>;
  commitInput(raw: unknown): Promise<ScmCommitInput>;
  amend(raw: unknown): void;
  artifacts(raw: unknown): Promise<ScmArtifactsResult>;
}

// User input main observed in the shell page (before-input-event, before-mouse-event), never a renderer's report.
export interface ShellGestureActions {
  // a terminal paste key of this platform (isTerminalPasteChord)
  pasteKey(): void;
  // Linux's middle button, which pastes the primary selection
  middleClick(): void;
  // a right click, a macOS Control+click, the context menu key or Shift+F10
  contextMenu(): void;
  // the page lost keyboard focus
  blurred(): void;
}

// Terminal ids are issued by main and resolved against its own list; an unknown one is dropped there.
export interface ShellTerminalActions {
  state(): TerminalState;
  has(id: string): boolean;
  // profile ids and project keys are resolved against main's detected profiles and open projects
  create(request: TerminalCreateRequest): TerminalCreateResult;
  // the new-terminal quick pick
  openNew(): void;
  // the New Terminal arrow's menu under anchor; settles once it closed
  openNewMenu(anchor: OverlayRect): Promise<void>;
  input(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;
  ack(id: string, chars: number): void;
  kill(id: string): void;
  restart(id: string): void;
  // the menu's Clear ran on the terminal's xterm
  clear(id: string): void;
  select(id: string): void;
  split(id: string): void;
  unsplit(id: string): void;
  // the terminal service checks the ids against its own order; true once it published the moved order
  move(move: TerminalMove): boolean;
  // Join Terminals... anchored on that terminal
  joinPick(id: string): void;
  // finite numbers, one per pane at most; the terminal service checks them against the group
  resizePanes(groupId: string, sizes: readonly number[]): void;
  // a finite number; main clamps it
  setListWidth(rem: number): void;
  // the shell page loaded and holds no terminal output
  shellLoaded(): void;
  // main reads the clipboard and writes it to the pty, only with a grant a user's paste gesture issued for that terminal
  paste(request: TerminalPaste): void;
  // the terminal whose xterm input has keyboard focus, panel or editor; null: none
  setInputFocused(id: string | null): void;
  // each path resolved against the terminal's project, index-aligned
  resolveLinks(request: TerminalResolveLinks): Promise<Array<TerminalLinkKind | null>>;
  openLink(request: TerminalOpenLink): void;
  // a remote terminal's link opens through OpenUrl.userClick, a local one's in the system browser
  openWebLink(request: TerminalOpenWebLink): void;
  // null restores the automatic title
  rename(id: string, name: string | null): void;
  pickIcon(id: string): void;
  pickColor(id: string): void;
  selectDefaultProfile(): void;
  // the selection or a command's output for the current chat; main labels it from its own facts
  addToChat(request: TerminalAddToChat): void;
}

// Browser tabs (D14): every tab id is resolved among the selected chat's pages; an unknown one is refused there.
export interface ShellBrowserActions {
  action(request: BrowserActionRequest): Promise<void>;
  // url is the bounded text as typed; false when main refused it
  navigate(request: BrowserNavigateRequest): Promise<boolean>;
  // window DIP; undefined while no browser tab shows its page area; radius rounds the page view's corners
  setBounds(bounds: Rectangle | undefined, radius: number): void;
}

export interface ShellDesignActions {
  set(request: DesignPreviewSet): void;
  action(request: DesignPreviewActionRequest): Promise<void>;
  freeze(tabId: string): Promise<DesignFreeze>;
  markupEnter(tabId: string): void;
  markupExit(tabId: string): void;
  markupSend(request: DesignMarkupSendRequest): Promise<DesignMarkupSent>;
  tweakApply(request: DesignTweakApplyRequest): void;
  tweakReset(tabId: string): void;
  tweakKeep(request: DesignTweakKeepRequest): Promise<void>;
  // a reconnecting tab's last frame, a JPEG data: URL; null when it has none
  lastFrame(tabId: string): string | null;
  // the shell's page loaded, so no markup it drew is left
  shellLoaded(): void;
  // window DIP and the view's zoom factor (the frame's zoom times the shell's); undefined while no design tab shows its frame
  setBounds(frame: { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number; readonly zoomFactor: number } | undefined): void;
}

// HTML preview tabs: main resolves tabId among the editor pane's preview tabs.
export interface ShellHtmlPreviewActions {
  action(request: HtmlPreviewActionRequest): Promise<void>;
  // window DIP; undefined while no preview tab shows its page card
  setBounds(frame: { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number } | undefined): void;
}

// File viewer tabs: main/file-viewer/file-viewers.ts.
export interface ShellViewerActions {
  action(request: ViewerActionRequest): Promise<void>;
  // window DIP; undefined while no viewer tab shows its card
  setBounds(frame: { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number } | undefined): void;
}

// Artifact tabs: main resolves tabId among the selected chat's artifact tabs.
export interface ShellArtifactActions {
  action(request: ArtifactActionRequest): Promise<void>;
  // the gallery tab's project's artifacts through its host chat; noChat: none of that project is loaded
  galleryList(tabId: string): Promise<ArtifactList | 'noChat' | 'updateServer'>;
  // thumbnail.jpg as a data: URL, which the shell CSP's img-src allows
  galleryThumbnail(request: ArtifactGalleryRequest): Promise<string | undefined>;
  // Open and Attach act on the gallery's host chat, which they show
  galleryOpen(request: ArtifactGalleryRequest): Promise<void>;
  galleryAttach(request: ArtifactGalleryRequest): Promise<void>;
  galleryDelete(request: ArtifactGalleryRequest): Promise<ArtifactDeleteResult>;
  galleryExport(request: ArtifactGalleryRequest): Promise<void>;
  galleryImport(tabId: string): Promise<void>;
  // path is untrusted text; main checks it with the bundle path rule before any read
  galleryImportFile(request: ArtifactGalleryImportFile): Promise<void>;
  // a reconnecting tab's last frame, a JPEG data: URL; null when it has none
  lastFrame(tabId: string): string | null;
  // window DIP and the view's zoom factor (the shell's); undefined while no artifact tab shows its page area
  setBounds(frame: { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number; readonly zoomFactor: number } | undefined): void;
}

// Search: searchIds come from the shell, match ids from main, and both are checked against main's running search.
export interface ShellSearchActions {
  start(request: SearchStartRequest): SearchStartResult;
  cancel(): void;
  clear(): void;
  dismiss(request: SearchDismissRequest): void;
  copy(request: SearchCopyRequest): Promise<void>;
  confirmReplace(request: SearchConfirmReplaceRequest): Promise<boolean>;
  replace(request: SearchReplaceRequest): Promise<SearchReplaceResult>;
  preview(request: SearchPreviewRequest): Promise<SearchPreviewResult>;
  // the folder is confined like a Files reveal; it reaches Search only as a files-to-include entry
  findInFolder(folder: FileRef): Promise<void>;
}

// Search Editor: every documentId is resolved against main's Search Editor tabs; a path never comes from the shell.
export interface ShellSearchEditorActions {
  openNew(request: SearchEditorOpenRequest): Promise<{ readonly tabId: string }>;
  setConfig(documentId: string, config: SearchEditorConfig): void;
  run(documentId: string): void;
  openResult(request: SearchEditorOpenResultRequest): Promise<SearchEditorOpenResult>;
}

// Every id is resolved against main's own tabs and documents; an unknown one is refused there.
export interface ShellEditorActions {
  state(): ShellEditorState;
  content(documentId: string): ShellDocumentContent;
  open(request: EditorOpenRequest): Promise<EditorOpenResult>;
  tab(request: EditorTabRequest): Promise<void>;
  // false: main moved nothing, the tab or the index being gone or the tab already there
  moveTab(request: EditorMoveTabRequest): boolean;
  // edit: undefined for a malformed report; true asks the shell for the document's whole buffer
  edit(documentId: string, edit: EditorEdit | undefined): boolean;
  save(request: EditorTextRequest, as: boolean): Promise<EditorSaveResult>;
  conflict(request: EditorConflictRequest): Promise<EditorConflictResult>;
  // the documentId is resolved against main's open documents; main confines the file and checks the project's trust
  format(request: EditorFormatRequest): Promise<EditorFormatReply>;
  formatFailed(failure: EditorBuiltinFormatFailure): void;
  // a web link clicked in the tab; main reads where the tab's text came from
  openLink(request: EditorOpenLink): void;
  selection(documentId: string, range: EditorSelectionRange | null): void;
  mention(tabId: string): Promise<void>;
  uploadMergeInputs(tabId: string): ScmMergeInputsResult;
  completeUploadMerge(tabId: string): Promise<void>;
  setFocusOverlay(open: boolean): void;
  // keyboard focus into the tab's page view; false while none shows
  focusPage(tabId: string): boolean;
  flushed(requestId: string): void;
}

// Every path is confined to its project in main (local-services/confine.ts).
export interface ShellFilesActions {
  // report: a failure is reported to the user, for a listing a user action waits on
  list(projectKey: string, relativeDir: string, report: boolean): Promise<FilesListResult>;
  collapsed(folder: FileRef): void;
  create(request: FilesCreateRequest): Promise<FilesMutationResult>;
  rename(file: FileRef, newName: string): Promise<FilesMutationResult>;
  deleteMany(files: FileRefs): Promise<FilesDeleteManyResult>;
  copyPaths(files: FileRefs, relative: boolean): Promise<void>;
  reveal(file: FileRef): Promise<void>;
  mention(files: FileRefs): Promise<void>;
  copyIn(request: FilesCopyInRequest): Promise<FilesTransferStartResult>;
  pickCopyIn(folder: FileRef): Promise<FilesTransferStartResult>;
  dropRow(request: FilesDropRowRequest): Promise<FilesTransferStartResult>;
  setClipboard(request: FilesClipboardSetRequest): void;
  clearClipboard(): void;
  paste(toDir: FileRef): Promise<FilesPasteResult>;
  download(files: FileRefs): Promise<FilesTransferStartResult>;
  cancelTransfer(transferId: number): void;
}

const MAX_BOUND = MAX_SHELL_COORDINATE;

// A terminal payload carries exactly these fields; anything else, a path above all, is refused.
function exactFields(raw: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  const value = record(raw);
  return value && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)) ? value : undefined;
}

const isKeyOrNull = (value: unknown): value is string | null => value === null || isShellId(value);

function parseTerminalTarget(raw: unknown): TerminalTarget | undefined {
  const project = exactFields(raw, ['project'])?.['project'];
  if (isShellId(project)) return { project };
  if (exactFields(raw, ['home'])?.['home'] === true) return { home: true };
  return exactFields(raw, ['current'])?.['current'] === true ? { current: true } : undefined;
}

/** terminal:create from the shell: a profile id, null for the default, and a target, and nothing else. */
export function parseTerminalCreate(raw: unknown): TerminalCreateRequest | undefined {
  const value = exactFields(raw, ['profileId', 'target']);
  const profileId = value?.['profileId'];
  const target = parseTerminalTarget(value?.['target']);
  return isKeyOrNull(profileId) && target ? { profileId, target } : undefined;
}

// Wrapped, since null is a valid id and undefined means refused.
export function parseTerminalInputFocus(raw: unknown): { readonly id: string | null } | undefined {
  const id = exactFields(raw, ['id'])?.['id'];
  return id === null || isTerminalId(id) ? { id } : undefined;
}

export function parseTerminalRef(raw: unknown): string | undefined {
  const id = exactFields(raw, ['id'])?.['id'];
  return isTerminalId(id) ? id : undefined;
}

const isDropSide = (value: unknown): value is TerminalDropSide => (TERMINAL_DROP_SIDES as readonly unknown[]).includes(value);

/** terminal:move: one kind of the closed union with exactly its fields; the ids are checked against main's order later. */
export function parseTerminalMove(raw: unknown): TerminalMove | undefined {
  const kind = record(raw)?.['kind'];
  if (kind === 'reorder' || kind === 'join') {
    const value = exactFields(raw, ['kind', 'id', 'target', 'side']);
    const id = value?.['id'];
    const target = value?.['target'];
    const side = value?.['side'];
    return isTerminalId(id) && isTerminalId(target) && isDropSide(side) ? { kind, id, target, side } : undefined;
  }
  if (kind === 'detach') {
    const id = exactFields(raw, ['kind', 'id'])?.['id'];
    return isTerminalId(id) ? { kind, id } : undefined;
  }
  if (kind === 'toEditor') {
    const value = exactFields(raw, ['kind', 'id', 'toIndex']) ?? exactFields(raw, ['kind', 'id']);
    const id = value?.['id'];
    const toIndex = value?.['toIndex'];
    if (!isTerminalId(id)) return undefined;
    if (toIndex === undefined) return { kind, id };
    return boundedInteger(toIndex, 0, MAX_EDITOR_TAB_INDEX) ? { kind, id, toIndex } : undefined;
  }
  if (kind === 'step') {
    const value = exactFields(raw, ['kind', 'id', 'delta']);
    const id = value?.['id'];
    const delta = value?.['delta'];
    return isTerminalId(id) && (delta === -1 || delta === 1) ? { kind, id, delta } : undefined;
  }
  return undefined;
}

export function parseTerminalInput(raw: unknown): { id: string; data: string } | undefined {
  const value = exactFields(raw, ['id', 'data']);
  const id = value?.['id'];
  const data = value?.['data'];
  return isTerminalId(id) && isText(data, MAX_TERMINAL_INPUT_CHARS) ? { id, data } : undefined;
}

export function parseTerminalResize(raw: unknown): { id: string; cols: number; rows: number } | undefined {
  const value = exactFields(raw, ['id', 'cols', 'rows']);
  const id = value?.['id'];
  const cols = value?.['cols'];
  const rows = value?.['rows'];
  return isTerminalId(id) && boundedInteger(cols, 1, MAX_TERMINAL_COLS) && boundedInteger(rows, 1, MAX_TERMINAL_ROWS) ? { id, cols, rows } : undefined;
}

export function parseTerminalAck(raw: unknown): { id: string; chars: number } | undefined {
  const value = exactFields(raw, ['id', 'chars']);
  const id = value?.['id'];
  const chars = value?.['chars'];
  return isTerminalId(id) && boundedInteger(chars, 1, MAX_TERMINAL_ACK_CHARS) ? { id, chars } : undefined;
}

export function parseTerminalPaste(raw: unknown): TerminalPaste | undefined {
  const value = exactFields(raw, ['id', 'bracketedPasteMode', 'source']);
  const id = value?.['id'];
  const bracketedPasteMode = value?.['bracketedPasteMode'];
  const source = value?.['source'];
  if (!isTerminalId(id) || typeof bracketedPasteMode !== 'boolean' || (source !== 'clipboard' && source !== 'selection')) return undefined;
  return { id, bracketedPasteMode, source };
}

const isLinkPath = (value: unknown): value is string => isText(value, MAX_TERMINAL_LINK_PATH_LENGTH) && value.length > 0 && !value.includes('\0');

export function parseTerminalResolveLinks(raw: unknown): TerminalResolveLinks | undefined {
  const value = exactFields(raw, ['id', 'paths']);
  const id = value?.['id'];
  const paths = value?.['paths'];
  if (!isTerminalId(id) || !Array.isArray(paths) || paths.length === 0 || paths.length > MAX_TERMINAL_LINK_PATHS) return undefined;
  return (paths as unknown[]).every(isLinkPath) ? { id, paths: [...(paths as string[])] } : undefined;
}

const isLinkPosition = (value: unknown): value is number | null => value === null || boundedInteger(value, 1, MAX_TERMINAL_LINK_POSITION);

export function parseTerminalOpenLink(raw: unknown): TerminalOpenLink | undefined {
  const value = exactFields(raw, ['id', 'path', 'line', 'column']);
  const id = value?.['id'];
  const linkPath = value?.['path'];
  const line = value?.['line'];
  const column = value?.['column'];
  return isTerminalId(id) && isLinkPath(linkPath) && isLinkPosition(line) && isLinkPosition(column) ? { id, path: linkPath, line, column } : undefined;
}

export function parseTerminalOpenWebLink(raw: unknown): TerminalOpenWebLink | undefined {
  const value = exactFields(raw, ['id', 'url']);
  const id = value?.['id'];
  const url = value?.['url'];
  return isTerminalId(id) && isText(url, MAX_TERMINAL_WEB_LINK_CHARS) && url.length > 0 ? { id, url } : undefined;
}

/** terminal:rename: a known shape, and a name parseTerminalName accepts; null restores the automatic title. */
export function parseTerminalRename(raw: unknown): { id: string; name: string | null } | undefined {
  const value = exactFields(raw, ['id', 'name']);
  const id = value?.['id'];
  const name = parseTerminalName(value?.['name']);
  return isTerminalId(id) && name !== undefined ? { id, name } : undefined;
}

// A command id as main issues them: 1 and up.
const isCommandId = (value: unknown): value is number => boundedInteger(value, 1, Number.MAX_SAFE_INTEGER);

/** terminal:add-to-chat: a selection (no command id) or a command's output, text within the cap's character bound. */
export function parseTerminalAddToChat(raw: unknown): TerminalAddToChat | undefined {
  const value = exactFields(raw, ['id', 'source', 'commandId', 'text', 'omittedLines']);
  const id = value?.['id'];
  const source = value?.['source'];
  const commandId = value?.['commandId'];
  const text = value?.['text'];
  const omittedLines = value?.['omittedLines'];
  if (!isTerminalId(id) || !isText(text, MAX_TERMINAL_ATTACHMENT_CHARS) || !boundedInteger(omittedLines, 0, MAX_TERMINAL_ATTACHMENT_OMITTED_LINES)) return undefined;
  if (source === 'selection' && commandId === null) return { id, source, commandId, text, omittedLines };
  return source === 'command' && isCommandId(commandId) ? { id, source, commandId, text, omittedLines } : undefined;
}

// A group id as main issues them: group-<n>, n from 1.
const TERMINAL_GROUP_ID = /^group-[1-9]\d{0,9}$/;

/** terminal:resize-panes: a group id and 1..MAX_TERMINAL_GROUP_PANES finite numbers, and nothing else. */
export function parseTerminalResizePanes(raw: unknown): { groupId: string; sizes: number[] } | undefined {
  const value = exactFields(raw, ['groupId', 'sizes']);
  const groupId = value?.['groupId'];
  const sizes = value?.['sizes'];
  if (typeof groupId !== 'string' || !TERMINAL_GROUP_ID.test(groupId) || !Array.isArray(sizes) || sizes.length === 0 || sizes.length > MAX_TERMINAL_GROUP_PANES) return undefined;
  return (sizes as unknown[]).every((size) => typeof size === 'number' && Number.isFinite(size)) ? { groupId, sizes: [...(sizes as number[])] } : undefined;
}

export function parseTerminalListWidth(raw: unknown): number | undefined {
  const rem = exactFields(raw, ['rem'])?.['rem'];
  return typeof rem === 'number' && Number.isFinite(rem) ? rem : undefined;
}

// A shell page that kills its renderer on every load is left dead rather than reloaded in a loop.
const MAX_CRASHES_IN_WINDOW = 3;
const CRASH_WINDOW_MS = 60_000;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isShellId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

const isHostId = (value: unknown): value is string => typeof value === 'string' && HOST_ID.test(value);
// A name as typed, before trimming; the host store's rule bounds the trimmed name.
const MAX_TYPED_HOST_NAME_LENGTH = MAX_HOST_NAME_LENGTH * 8;

// A copy of a list, or undefined: Array.from reads a structured clone's holes as undefined, which every would pass over.
function listOf(raw: unknown): unknown[] | undefined {
  return Array.isArray(raw) ? Array.from(raw as unknown[]) : undefined;
}

// A copy of an array of ids within MAX_REORDER_KEYS; undefined for anything else.
function keyList(raw: unknown): string[] | undefined {
  const list = listOf(raw);
  return list && list.length <= MAX_REORDER_KEYS && list.every(isShellId) ? list : undefined;
}

/** A worktree group order from the shell: a project key and at most MAX_WORKTREE_ORDER ids, duplicates dropped; undefined for anything else. */
export function parseWorktreeOrder(raw: unknown): { readonly projectKey: string; readonly order: string[] } | undefined {
  const call = exactRecord(raw, ['projectKey', 'order']);
  const order = listOf(call?.['order']);
  if (!call || !isShellId(call['projectKey']) || !order || order.length > MAX_WORKTREE_ORDER || !order.every(isShellId)) return undefined;
  return { projectKey: call['projectKey'], order: [...new Set(order)] };
}

/** A chat selection's options from the shell: exactly a boolean focus; undefined for anything else. */
export function parseSelectChatOptions(raw: unknown): SelectChatOptions | undefined {
  const value = exactRecord(raw, ['focus']);
  return value && typeof value['focus'] === 'boolean' ? { focus: value['focus'] } : undefined;
}

/** A star from the shell: a chat id and a boolean; undefined for anything else. */
export function parseStarCall(raw: unknown): { readonly chatId: string; readonly starred: boolean } | undefined {
  const call = exactRecord(raw, ['chatId', 'starred']);
  if (!call || !isShellId(call['chatId']) || typeof call['starred'] !== 'boolean') return undefined;
  return { chatId: call['chatId'], starred: call['starred'] };
}

const isShellIdOrNull = (value: unknown): value is string | null => value === null || isShellId(value);
const isStarGroupIdOrNull = (value: unknown): value is string | null => value === null || isStarGroupId(value);

/** A starred edit from the shell: one of StarredEdit's kinds with exactly its fields, each id an id; undefined for anything else. */
export function parseStarredEdit(raw: unknown): StarredEdit | undefined {
  const kind = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['kind'] : undefined;
  switch (kind) {
    case 'move': {
      const call = exactRecord(raw, ['kind', 'chatId', 'before', 'groupId']);
      if (!call || !isShellId(call['chatId']) || !isShellIdOrNull(call['before']) || !isStarGroupIdOrNull(call['groupId'])) return undefined;
      return { kind, chatId: call['chatId'], before: call['before'], groupId: call['groupId'] };
    }
    case 'moveGroup': {
      const call = exactRecord(raw, ['kind', 'groupId', 'before']);
      if (!call || !isStarGroupId(call['groupId']) || !isShellIdOrNull(call['before'])) return undefined;
      return { kind, groupId: call['groupId'], before: call['before'] };
    }
    case 'newGroup': {
      const alone = exactRecord(raw, ['kind', 'chatId']);
      if (alone) return isShellId(alone['chatId']) ? { kind, chatId: alone['chatId'] } : undefined;
      const call = exactRecord(raw, ['kind', 'chatId', 'with']);
      return call && isShellId(call['chatId']) && isShellId(call['with']) ? { kind, chatId: call['chatId'], with: call['with'] } : undefined;
    }
    case 'removeFromGroup': {
      const call = exactRecord(raw, ['kind', 'chatId']);
      return call && isShellId(call['chatId']) ? { kind, chatId: call['chatId'] } : undefined;
    }
    case 'addToGroup': {
      const call = exactRecord(raw, ['kind', 'chatId', 'groupId']);
      return call && isShellId(call['chatId']) && isStarGroupId(call['groupId']) ? { kind, chatId: call['chatId'], groupId: call['groupId'] } : undefined;
    }
    case 'setCollapsed': {
      const call = exactRecord(raw, ['kind', 'groupId', 'collapsed']);
      return call && isStarGroupId(call['groupId']) && typeof call['collapsed'] === 'boolean' ? { kind, groupId: call['groupId'], collapsed: call['collapsed'] } : undefined;
    }
    case 'ungroup': {
      const call = exactRecord(raw, ['kind', 'groupId']);
      return call && isStarGroupId(call['groupId']) ? { kind, groupId: call['groupId'] } : undefined;
    }
    case 'unstarGroup': {
      const call = exactRecord(raw, ['kind', 'groupId', 'chatIds']);
      const chatIds = listOf(call?.['chatIds']);
      if (!call || !isStarGroupId(call['groupId']) || !chatIds || chatIds.length === 0 || chatIds.length > MAX_STARRED_CHATS || !chatIds.every(isShellId)) return undefined;
      return { kind, groupId: call['groupId'], chatIds };
    }
    case 'editGroup': {
      const call = exactRecord(raw, ['kind', 'groupId', 'name', 'color']);
      const name = call?.['name'];
      if (!call || !isStarGroupId(call['groupId']) || typeof name !== 'string' || name.length > MAX_STAR_GROUP_NAME_CHARS || !isTagColor(call['color'])) return undefined;
      return { kind, groupId: call['groupId'], name, color: call['color'] };
    }
    default:
      return undefined;
  }
}

// A screenshot notice's id as main issued it (randomUUID).
function noticeId(raw: unknown): string {
  const value = exactRecord(raw, ['id']);
  const id = value?.['id'];
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw new Error('Malformed screenshot notice id from the shell');
  return id;
}

function noticeHold(raw: unknown): { readonly id: string; readonly reason: ScreenshotNoticeHold; readonly held: boolean } | undefined {
  const value = exactRecord(raw, ['id', 'reason', 'held']);
  const id = value?.['id'];
  const reason = value?.['reason'];
  const held = value?.['held'];
  if (typeof id !== 'string' || id.length === 0 || id.length > 64 || typeof held !== 'boolean') return undefined;
  if (!SCREENSHOT_NOTICE_HOLDS.includes(reason as ScreenshotNoticeHold)) return undefined;
  return { id, reason: reason as ScreenshotNoticeHold, held };
}

// A plain object with exactly these keys.
function exactRecord(raw: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)) ? value : undefined;
}

// An anchor with exactly a rect's four fields.
function exactRect(raw: unknown): OverlayRect | undefined {
  return exactRecord(raw, ['x', 'y', 'width', 'height']) && parseRect(raw);
}

/**
 * The New menu's worktree choice: a local or remote branch's full refname, or `HEAD` (a detached HEAD's option), and a flag;
 * main checks it against fresh options.
 */
export function parseNewChatWorktree(raw: unknown): NewChatWorktree | undefined {
  const value = exactRecord(raw, ['startRef', 'bringChanges']);
  if (!value || typeof value['bringChanges'] !== 'boolean' || !(value['startRef'] === 'HEAD' || isFullRefName(value['startRef'], ['refs/heads/', 'refs/remotes/']))) return undefined;
  return { startRef: value['startRef'], bringChanges: value['bringChanges'] };
}

/** One key of the view state from the shell, each field checked as the layout file's own; undefined for anything else. */
export function parseViewStateSave(raw: unknown): ShellViewStateSave | undefined {
  const kind = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['kind'] : undefined;
  const payload = kind === 'files' || kind === 'search' ? 'state' : kind === 'repositories' ? 'rows' : kind === 'folded' ? 'groups' : kind === 'graph' ? 'choice' : undefined;
  const value = payload && exactRecord(raw, ['kind', 'key', 'revision', payload]);
  if (!value) return undefined;
  const { key, revision } = value;
  if (typeof key !== 'string' || !Number.isSafeInteger(revision) || (revision as number) < 0) return undefined;
  const at = { key, revision: revision as number };
  switch (kind) {
    case 'files': {
      const state = parseRootKey(key) && parseFilesViewState(value['state']);
      return state ? { kind, ...at, state } : undefined;
    }
    case 'search': {
      const state = isShellId(key) ? parseSearchViewState(value['state']) : undefined;
      return state ? { kind, ...at, state } : undefined;
    }
    case 'repositories': {
      const rows = isShellId(key) ? parseRepositoryRows(value['rows']) : undefined;
      return rows ? { kind, ...at, rows } : undefined;
    }
    case 'folded': {
      const groups = isShellId(key) ? parseFoldedGroups(value['groups']) : undefined;
      return groups ? { kind, ...at, groups } : undefined;
    }
    default: {
      const choice = isGraphRoot(key) ? parseGraphChoice(value['choice']) : undefined;
      return choice ? { kind: 'graph', ...at, choice } : undefined;
    }
  }
}

/** A layout report's scope: null, or exactly a project key and a chat id; undefined for anything else. */
export function parseLayoutScope(raw: unknown): ShellLayoutScope | null | undefined {
  if (raw === null) return null;
  const value = exactRecord(raw, ['projectKey', 'chatId']);
  return value && isShellId(value['projectKey']) && isShellId(value['chatId']) ? { projectKey: value['projectKey'], chatId: value['chatId'] } : undefined;
}

export function parseShowFolder(raw: unknown): ShowFolderRequest | undefined {
  const value = exactRecord(raw, ['projectKey', 'show']);
  if (!value || !isShellId(value['projectKey']) || (value['show'] !== 'project' && value['show'] !== 'worktree')) return undefined;
  return { projectKey: value['projectKey'], show: value['show'] };
}

export function parseNewChatInWorktree(raw: unknown): NewChatInWorktreeRequest | undefined {
  const value = exactRecord(raw, ['projectKey', 'worktreeId']);
  if (!value || !isShellId(value['projectKey']) || !isWorktreeId(value['worktreeId'])) return undefined;
  return { projectKey: value['projectKey'], worktreeId: value['worktreeId'] };
}

export function parseWorktreeFinish(raw: unknown): WorktreeFinishRequest | undefined {
  const value = exactRecord(raw, ['projectKey', 'worktreeId', 'action']);
  if (!value || !isShellId(value['projectKey']) || !isWorktreeId(value['worktreeId'])) return undefined;
  const action = value['action'];
  if (!(WORKTREE_FINISH_ACTIONS as readonly unknown[]).includes(action)) return undefined;
  return { projectKey: value['projectKey'], worktreeId: value['worktreeId'], action: action as WorktreeFinishAction };
}

/** A chat name from the shell, trimmed, or undefined when it is not a string of 1..MAX_CHAT_NAME_LENGTH characters after trimming. */
export function chatName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= MAX_CHAT_NAME_LENGTH ? name : undefined;
}

/** A tag from the shell, trimmed, null to remove; undefined when malformed. */
export function chatTag(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const tag = value.trim();
  return tag.length > 0 && tag.length <= MAX_TAG_LENGTH ? tag : undefined;
}

function record(raw: unknown): Record<string, unknown> | undefined {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
}

function own(raw: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(raw, key) ? raw[key] : undefined;
}

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value);
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function boundedArray(value: unknown, max: number): value is unknown[] {
  return Array.isArray(value) && value.length <= max;
}

function parseSearchQuery(raw: unknown): SearchQuery | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const pattern = own(value, 'pattern');
  const include = own(value, 'include');
  const exclude = own(value, 'exclude');
  const isRegex = own(value, 'isRegex');
  const matchCase = own(value, 'matchCase');
  const wholeWord = own(value, 'wholeWord');
  const useExcludeSettingsAndIgnoreFiles = own(value, 'useExcludeSettingsAndIgnoreFiles');
  const onlyOpenEditors = own(value, 'onlyOpenEditors');
  if (!isText(pattern, MAX_SEARCH_PATTERN_LENGTH) || pattern.length === 0) return undefined;
  if (!isText(include, MAX_SEARCH_GLOBS_LENGTH) || !isText(exclude, MAX_SEARCH_GLOBS_LENGTH)) return undefined;
  if (typeof isRegex !== 'boolean' || typeof matchCase !== 'boolean' || typeof wholeWord !== 'boolean' || typeof useExcludeSettingsAndIgnoreFiles !== 'boolean') return undefined;
  if (typeof onlyOpenEditors !== 'boolean') return undefined;
  return { pattern, isRegex, matchCase, wholeWord, include, exclude, useExcludeSettingsAndIgnoreFiles, onlyOpenEditors };
}

const isSearchId = (value: unknown): value is number => boundedInteger(value, 0, Number.MAX_SAFE_INTEGER);

// Distinct ids: a repeated empty match would be replaced once per repetition.
function parseMatchIds(value: unknown): number[] | undefined {
  const ids = parseOptionalMatchIds(value);
  return ids && ids.length > 0 ? ids : undefined;
}

function parseFileKey(raw: unknown): SearchFileKey | undefined {
  const value = record(raw);
  const kind = value ? own(value, 'kind') : undefined;
  if (kind === 'file') {
    const relativePath = own(value!, 'relativePath');
    return isRelativeFilePath(relativePath) ? { kind, relativePath } : undefined;
  }
  const documentId = value ? own(value, 'documentId') : undefined;
  return kind === 'untitled' && isShellId(documentId) ? { kind, documentId } : undefined;
}

function parseFileKeys(raw: unknown): SearchFileKey[] | undefined {
  if (!boundedArray(raw, MAX_SEARCH_PAYLOAD_MATCHES)) return undefined;
  const keys = raw.map(parseFileKey);
  return keys.every((key): key is SearchFileKey => key !== undefined) ? keys : undefined;
}

// Distinct ids; none at all is allowed where files carry the request (a dismissal of whole files).
function parseOptionalMatchIds(value: unknown): number[] | undefined {
  const ids = boundedArray(value, MAX_SEARCH_PAYLOAD_MATCHES) ? listOf(value) : undefined;
  if (!ids || !ids.every(isSearchId)) return undefined;
  return new Set(ids).size === ids.length ? ids : undefined;
}

/** search:start from the shell, within the contract's bounds, or undefined. */
export function parseSearchStart(raw: unknown): SearchStartRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const searchId = own(value, 'searchId');
  const query = parseSearchQuery(own(value, 'query'));
  const immediate = own(value, 'immediate');
  if (!isSearchId(searchId) || !query || typeof immediate !== 'boolean') return undefined;
  return { searchId, query, immediate };
}

/** search:dismiss: match ids and file keys of one search, at least one of either. */
export function parseSearchDismiss(raw: unknown): SearchDismissRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const searchId = own(value, 'searchId');
  const matchIds = parseOptionalMatchIds(own(value, 'matchIds'));
  const files = parseFileKeys(own(value, 'files'));
  if (!isSearchId(searchId) || !matchIds || !files || matchIds.length + files.length === 0) return undefined;
  return { searchId, matchIds, files };
}

/** search:copy: matches by id, files by key, or all. */
export function parseSearchCopy(raw: unknown): SearchCopyRequest | undefined {
  const value = record(raw);
  const target = value ? record(own(value, 'target')) : undefined;
  const searchId = value ? own(value, 'searchId') : undefined;
  if (!target || !isSearchId(searchId)) return undefined;
  const kind = own(target, 'kind');
  let parsed: SearchCopyTarget | undefined;
  if (kind === 'all') parsed = { kind };
  else if (kind === 'matches') {
    const matchIds = parseMatchIds(own(target, 'matchIds'));
    parsed = matchIds ? { kind, matchIds } : undefined;
  } else if (kind === 'files') {
    const files = parseFileKeys(own(target, 'files'));
    parsed = files && files.length > 0 ? { kind, files } : undefined;
  }
  return parsed ? { searchId, target: parsed } : undefined;
}

export function parseConfirmReplace(raw: unknown): SearchConfirmReplaceRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const occurrences = own(value, 'occurrences');
  const files = own(value, 'files');
  const replacement = own(value, 'replacement');
  if (!boundedInteger(occurrences, 1, MAX_REPLACE_OCCURRENCES) || !boundedInteger(files, 1, MAX_REPLACE_FILES)) return undefined;
  return isText(replacement, MAX_REPLACEMENT_LENGTH) ? { occurrences, files, replacement } : undefined;
}

export function parseSearchReplace(raw: unknown): SearchReplaceRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const searchId = own(value, 'searchId');
  const replacement = own(value, 'replacement');
  const preserveCase = own(value, 'preserveCase');
  const matchIds = parseMatchIds(own(value, 'matchIds'));
  return isSearchId(searchId) && isText(replacement, MAX_REPLACEMENT_LENGTH) && typeof preserveCase === 'boolean' && matchIds ? { searchId, replacement, preserveCase, matchIds } : undefined;
}

/** search:preview: the match ids of one file of the search; main checks that they share it. */
export function parseSearchPreview(raw: unknown): SearchPreviewRequest | undefined {
  return parseSearchReplace(raw);
}

const SEARCH_EDITOR_CONFIG_FLAGS = ['isRegex', 'matchCase', 'wholeWord', 'useExcludeSettingsAndIgnoreFiles', 'onlyOpenEditors', 'showIncludesExcludes'] as const;

// A partial Search Editor config: each field it carries in range, nothing else.
function parsePartialSearchEditorConfig(raw: unknown): Partial<SearchEditorConfig> | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const config: { -readonly [K in keyof SearchEditorConfig]?: SearchEditorConfig[K] } = {};
  for (const key of Object.keys(value)) {
    const field = value[key];
    if (field === undefined) continue;
    if (key === 'query') {
      if (!isText(field, MAX_SEARCH_PATTERN_LENGTH)) return undefined;
      config.query = field;
    } else if (key === 'include' || key === 'exclude') {
      if (!isText(field, MAX_SEARCH_GLOBS_LENGTH)) return undefined;
      config[key] = field;
    } else if (key === 'contextLines') {
      if (!boundedInteger(field, 0, MAX_CONTEXT_LINES)) return undefined;
      config.contextLines = field;
    } else if (oneOf(SEARCH_EDITOR_CONFIG_FLAGS, key)) {
      if (typeof field !== 'boolean') return undefined;
      config[key] = field;
    } else {
      return undefined;
    }
  }
  return config;
}

/** searchEditor:open-new: a blank editor (optionally seeded) or the view's results by searchId. */
export function parseSearchEditorOpen(raw: unknown): SearchEditorOpenRequest | undefined {
  const value = record(raw);
  const from = value ? own(value, 'from') : undefined;
  if (from === 'viewResults') {
    const searchId = own(value!, 'searchId');
    return isSearchId(searchId) ? { from, searchId } : undefined;
  }
  if (from !== 'blank') return undefined;
  const rawConfig = own(value!, 'config');
  if (rawConfig === undefined) return { from };
  const config = parsePartialSearchEditorConfig(rawConfig);
  return config ? { from, config } : undefined;
}

export function parseSearchEditorConfigRequest(raw: unknown): { documentId: string; config: SearchEditorConfig } | undefined {
  const value = record(raw);
  const documentId = value ? own(value, 'documentId') : undefined;
  const config = value ? parseSearchEditorConfig(own(value, 'config')) : undefined;
  return isShellId(documentId) && config ? { documentId, config } : undefined;
}

export function parseSearchEditorOpenResult(raw: unknown): SearchEditorOpenResultRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const documentId = own(value, 'documentId');
  const line = own(value, 'line');
  const column = own(value, 'column');
  const toSide = own(value, 'toSide');
  if (!isShellId(documentId) || !boundedInteger(line, 1, MAX_EDITOR_LINE) || !boundedInteger(column, 1, MAX_EDITOR_TEXT_CHARS) || typeof toSide !== 'boolean') return undefined;
  return { documentId, line, column, toSide };
}

/** editor:open from the shell, or undefined unless it names a project by key and a relative path a renderer may name. */
export function parseEditorOpen(raw: unknown): EditorOpenRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const projectKey = own(value, 'projectKey');
  const relativePath = own(value, 'relativePath');
  const line = own(value, 'line');
  const as = own(value, 'as');
  const preserveFocus = own(value, 'preserveFocus');
  const toSide = own(value, 'toSide');
  if (!isShellId(projectKey) || !isRelativeFilePath(relativePath)) return undefined;
  if (line !== undefined && !boundedInteger(line, 1, MAX_EDITOR_LINE)) return undefined;
  if (as !== undefined && as !== 'preview' && as !== 'source') return undefined;
  if ((preserveFocus !== undefined && typeof preserveFocus !== 'boolean') || (toSide !== undefined && typeof toSide !== 'boolean')) return undefined;
  return {
    projectKey,
    relativePath,
    ...(line !== undefined ? { line } : {}),
    ...(as !== undefined ? { as } : {}),
    ...(preserveFocus !== undefined ? { preserveFocus } : {}),
    ...(toSide !== undefined ? { toSide } : {}),
  };
}

export function parseEditorTab(raw: unknown): EditorTabRequest | undefined {
  const value = record(raw);
  const action = value ? own(value, 'action') : undefined;
  const tabId = value ? own(value, 'tabId') : undefined;
  return oneOf(EDITOR_TAB_ACTIONS, action) && isShellId(tabId) ? { action, tabId } : undefined;
}

export function parseEditorMoveTab(raw: unknown): EditorMoveTabRequest | undefined {
  const value = exactRecord(raw, ['tabId', 'toIndex']);
  const tabId = value?.['tabId'];
  const toIndex = value?.['toIndex'];
  return isShellId(tabId) && boundedInteger(toIndex, 0, MAX_EDITOR_TAB_INDEX) ? { tabId, toIndex } : undefined;
}

export function parseEditorFocusPage(raw: unknown): EditorFocusPageRequest | undefined {
  const tabId = exactRecord(raw, ['tabId'])?.['tabId'];
  return isShellId(tabId) ? { tabId } : undefined;
}

export function parseBrowserAction(raw: unknown): BrowserActionRequest | undefined {
  const value = record(raw);
  const tabId = value ? own(value, 'tabId') : undefined;
  const action = value ? own(value, 'action') : undefined;
  return isShellId(tabId) && oneOf(BROWSER_ACTIONS, action) ? { tabId, action } : undefined;
}

export function parseDesignPreviewSet(raw: unknown): DesignPreviewSet | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const tabId = own(value, 'tabId');
  const width = own(value, 'width');
  const state = own(value, 'state');
  const provenance = own(value, 'provenance');
  if (!isShellId(tabId) || (width === undefined && state === undefined && provenance === undefined)) return undefined;
  if (width !== undefined && !(typeof width === 'number' && Number.isFinite(width) && width >= MIN_DESIGN_WIDTH && width <= MAX_DESIGN_WIDTH)) return undefined;
  if (state !== undefined && !(typeof state === 'string' && state.length > 0 && state.length <= MAX_DESIGN_NAME_CHARS)) return undefined;
  if (provenance !== undefined && typeof provenance !== 'boolean') return undefined;
  return { tabId, ...(width !== undefined ? { width } : {}), ...(state !== undefined ? { state } : {}), ...(provenance !== undefined ? { provenance } : {}) };
}

export function parseDesignPreviewAction(raw: unknown): DesignPreviewActionRequest | undefined {
  const value = record(raw);
  const tabId = value ? own(value, 'tabId') : undefined;
  const action = value ? own(value, 'action') : undefined;
  return isShellId(tabId) && oneOf(DESIGN_PREVIEW_ACTIONS, action) ? { tabId, action } : undefined;
}

// The shell flattens onto the freeze capture, at most 1950 px a side (PD-41): uncompressed RGBA in base64 is about 20 MiB.
const MAX_MARKUP_PNG_URL_CHARS = 24 * 1024 * 1024;
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

/** A markup send from the shell: a tab, a PNG data URL and an object core parses as the markup; undefined when malformed. */
export function parseDesignMarkupSend(raw: unknown): DesignMarkupSendRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const tabId = own(value, 'tabId');
  const png = own(value, 'png');
  const json = own(value, 'json');
  if (!isShellId(tabId) || typeof png !== 'string' || png.length > MAX_MARKUP_PNG_URL_CHARS || !png.startsWith(PNG_DATA_URL_PREFIX)) return undefined;
  // core's design.markup takes only plain JSON data within this bound; structured clone also carries a Date or a Map
  const normalized = asJsonValue(json, MAX_MARKUP_JSON_CHARS);
  if (!normalized || !record(normalized.value)) return undefined;
  return { tabId, png, json: normalized.value as DesignMarkupSendRequest['json'] };
}

/** A tweak stop from the shell: a tab and two token names; undefined when malformed. */
export function parseDesignTweakApply(raw: unknown): DesignTweakApplyRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const tabId = own(value, 'tabId');
  const property = own(value, 'property');
  const token = own(value, 'token');
  if (!isShellId(tabId) || typeof property !== 'string' || !TWEAK_TOKEN_NAME.test(property) || typeof token !== 'string' || !TWEAK_TOKEN_NAME.test(token)) return undefined;
  return { tabId, property, token };
}

/** A Keep from the shell: a tab, a tweak id and a token name; undefined when malformed. */
export function parseDesignTweakKeep(raw: unknown): DesignTweakKeepRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const tabId = own(value, 'tabId');
  const tweakId = own(value, 'tweakId');
  const tweakValue = own(value, 'value');
  if (!isShellId(tabId) || typeof tweakId !== 'string' || !TWEAK_ID.test(tweakId) || typeof tweakValue !== 'string' || !TWEAK_TOKEN_NAME.test(tweakValue)) return undefined;
  return { tabId, tweakId, value: tweakValue };
}

export function parseHtmlPreviewAction(raw: unknown): HtmlPreviewActionRequest | undefined {
  const value = exactRecord(raw, ['tabId', 'action']);
  const tabId = value?.['tabId'];
  const action = value?.['action'];
  return isShellId(tabId) && oneOf(HTML_PREVIEW_ACTIONS, action) ? { tabId, action } : undefined;
}

export function parseViewerAction(raw: unknown): ViewerActionRequest | undefined {
  const value = exactRecord(raw, ['tabId', 'action']);
  const tabId = value?.['tabId'];
  const action = value?.['action'];
  if (!isShellId(tabId)) return undefined;
  if (action === 'reload') return { tabId, action };
  const copy = exactRecord(action, ['kind']);
  const kind = copy?.['kind'];
  if (kind === 'save-copy' || kind === 'cancel-copy' || kind === 'print' || kind === 'cancel-print') return { tabId, action: { kind } };
  const command = parsePdfCommand(action);
  return command ? { tabId, action: command } : undefined;
}

/** An HTML preview's or viewer's tab card in window DIP, its radius scaled as browserPageAreaToDip does; undefined when malformed. */
export function htmlPreviewAreaToDip(raw: unknown, shellZoom: number): { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number } | undefined {
  const value = exactRecord(raw, ['tabId', 'x', 'y', 'width', 'height', 'radius']);
  const area = value ? browserPageAreaToDip(value, shellZoom) : undefined;
  const tabId = value?.['tabId'];
  return area && isShellId(tabId) ? { tabId, bounds: area.bounds, radius: area.radius } : undefined;
}

export function parseArtifactAction(raw: unknown): ArtifactActionRequest | undefined {
  const answer = exactRecord(raw, ['tabId', 'action', 'askId']);
  if (answer) {
    const { tabId, action, askId } = answer;
    const isAskId = typeof askId === 'number' && Number.isSafeInteger(askId) && askId > 0;
    return isShellId(tabId) && (action === 'allowAccess' || action === 'denyAccess') && isAskId ? { tabId, action, askId } : undefined;
  }
  const value = exactRecord(raw, ['tabId', 'action']);
  const tabId = value?.['tabId'];
  const action = value?.['action'];
  return isShellId(tabId) && oneOf(ARTIFACT_ACTIONS, action) && action !== 'allowAccess' && action !== 'denyAccess' ? { tabId, action } : undefined;
}

export function parseArtifactGalleryRequest(raw: unknown): ArtifactGalleryRequest | undefined {
  const value = exactRecord(raw, ['tabId', 'artifactId']);
  const tabId = value?.['tabId'];
  const artifactId = value?.['artifactId'];
  return isShellId(tabId) && isArtifactId(artifactId) ? { tabId, artifactId } : undefined;
}

/** A gallery drop: exactly a gallery tab id and one bounded path string, which the bundle path rule checks before any read. */
export function parseGalleryImportFile(raw: unknown): ArtifactGalleryImportFile | undefined {
  const value = exactRecord(raw, ['tabId', 'path']);
  const tabId = value?.['tabId'];
  const filePath = value?.['path'];
  return isShellId(tabId) && typeof filePath === 'string' && filePath.length > 0 && filePath.length <= MAX_COPY_IN_PATH_LENGTH ? { tabId, path: filePath } : undefined;
}

/** An artifact tab's page area in window DIP, its radius, and the view's zoom factor, which is the shell's; undefined when malformed. */
export function artifactAreaToDip(raw: unknown, shellZoom: number): { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number; readonly zoomFactor: number } | undefined {
  const area = htmlPreviewAreaToDip(raw, shellZoom);
  return area && { ...area, zoomFactor: shellZoom };
}

/** A design tab's frame in window DIP, its corner radius and the view's zoom factor, from the shell's CSS px report; undefined when malformed. */
export function designFrameToDip(raw: unknown, shellZoom: number): { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number; readonly zoomFactor: number } | undefined {
  const area = browserPageAreaToDip(raw, shellZoom);
  const value = area ? record(raw) : undefined;
  const tabId = value ? own(value, 'tabId') : undefined;
  const zoom = value ? own(value, 'zoom') : undefined;
  if (!area || !isShellId(tabId) || typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom < MIN_DESIGN_ZOOM || zoom > MAX_DESIGN_ZOOM) return undefined;
  return { tabId, bounds: area.bounds, radius: area.radius, zoomFactor: zoom * shellZoom };
}

export function parseBrowserNavigate(raw: unknown): BrowserNavigateRequest | undefined {
  const value = record(raw);
  const tabId = value ? own(value, 'tabId') : undefined;
  const url = value ? own(value, 'url') : undefined;
  return isShellId(tabId) && isText(url, MAX_BROWSER_URL_LENGTH) ? { tabId, url } : undefined;
}

export function parseEditorText(raw: unknown): EditorTextRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const documentId = own(value, 'documentId');
  const version = own(value, 'version');
  const text = own(value, 'text');
  if (!isShellId(documentId) || !boundedInteger(version, 0, Number.MAX_SAFE_INTEGER)) return undefined;
  return typeof text === 'string' && text.length <= MAX_EDITOR_TEXT_CHARS ? { documentId, version, text } : undefined;
}

/** editor:edit from the shell: its document id, and the edit unless the rest is malformed, which main refuses whole. */
export function parseEditorEdit(raw: unknown): { readonly documentId: string; readonly edit: EditorEdit | undefined } | undefined {
  const value = record(raw);
  const documentId = value ? own(value, 'documentId') : undefined;
  return value && isShellId(documentId) ? { documentId, edit: editorEditOf(value) } : undefined;
}

function editorEditOf(value: Record<string, unknown>): EditorEdit | undefined {
  const version = own(value, 'version');
  const seq = own(value, 'seq');
  if (!boundedInteger(version, 0, Number.MAX_SAFE_INTEGER) || !boundedInteger(seq, 0, Number.MAX_SAFE_INTEGER)) return undefined;
  const changes = own(value, 'changes');
  if (changes !== undefined) {
    const parsed = textChangesOf(changes);
    return parsed && { version, seq, changes: parsed };
  }
  const text = own(value, 'text');
  const overReload = own(value, 'overReload');
  return isText(text, MAX_EDITOR_TEXT_CHARS) && typeof overReload === 'boolean' ? { version, seq, text, overReload } : undefined;
}

// Offsets and lengths are checked against the text in DocumentService; here only their types and the inserted total.
function textChangesOf(raw: unknown): EditorTextChange[] | undefined {
  if (!boundedArray(raw, MAX_EDITOR_TEXT_CHARS)) return undefined;
  const changes: EditorTextChange[] = [];
  let inserted = 0;
  for (const item of raw) {
    const change = record(item);
    const offset = change ? own(change, 'offset') : undefined;
    const length = change ? own(change, 'length') : undefined;
    const text = change ? own(change, 'text') : undefined;
    if (!boundedInteger(offset, 0, MAX_EDITOR_TEXT_CHARS) || !boundedInteger(length, 0, MAX_EDITOR_TEXT_CHARS) || typeof text !== 'string') return undefined;
    inserted += text.length;
    if (inserted > MAX_EDITOR_TEXT_CHARS) return undefined;
    changes.push({ offset, length, text });
  }
  return changes;
}

const FORMAT_REASONS = ['save', 'command'] as const;

/** editor:format from the shell: a document id, its whole text, Monaco's indentation and the reason, or undefined. */
export function parseEditorFormat(raw: unknown): EditorFormatRequest | undefined {
  const value = record(raw);
  const options = value ? record(own(value, 'options')) : undefined;
  if (!value || !options) return undefined;
  const documentId = own(value, 'documentId');
  const text = own(value, 'text');
  const reason = own(value, 'reason');
  const tabSize = own(options, 'tabSize');
  const insertSpaces = own(options, 'insertSpaces');
  if (!isShellId(documentId) || !isText(text, MAX_EDITOR_TEXT_CHARS) || !oneOf(FORMAT_REASONS, reason)) return undefined;
  if (!boundedInteger(tabSize, 1, MAX_FORMAT_TAB_SIZE) || typeof insertSpaces !== 'boolean') return undefined;
  return { documentId, text, options: { tabSize, insertSpaces }, reason };
}

export function parseEditorOpenLink(raw: unknown): EditorOpenLink | undefined {
  const value = exactFields(raw, ['tabId', 'url']);
  const tabId = value?.['tabId'];
  const url = value?.['url'];
  return isShellId(tabId) && isText(url, MAX_EDITOR_LINK_CHARS) && url.length > 0 ? { tabId, url } : undefined;
}

export function parseFormatFailure(raw: unknown): EditorBuiltinFormatFailure | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const documentId = own(value, 'documentId');
  const reason = own(value, 'reason');
  const timedOut = own(value, 'timedOut');
  const message = own(value, 'message');
  if (!isShellId(documentId) || !oneOf(FORMAT_REASONS, reason) || typeof timedOut !== 'boolean' || !isText(message, MAX_FORMAT_ERROR_CHARS)) return undefined;
  return { documentId, reason, timedOut, message };
}

export function parseEditorConflict(raw: unknown): EditorConflictRequest | undefined {
  const value = record(raw);
  const documentId = value ? own(value, 'documentId') : undefined;
  const action = value ? own(value, 'action') : undefined;
  return isShellId(documentId) && oneOf(['compare', 'overwrite', 'revert'] as const, action) ? { documentId, action } : undefined;
}

export function parseEditorSelection(raw: unknown): { documentId: string; range: EditorSelectionRange | null } | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const documentId = own(value, 'documentId');
  const selection = own(value, 'selection');
  if (!isShellId(documentId)) return undefined;
  if (selection === null) return { documentId, range: null };
  const range = record(selection);
  if (!range) return undefined;
  const [startLine, startColumn, endLine, endColumn] = ['startLine', 'startColumn', 'endLine', 'endColumn'].map((key) => own(range, key));
  if (!boundedInteger(startLine, 1, MAX_EDITOR_LINE) || !boundedInteger(endLine, 1, MAX_EDITOR_LINE)) return undefined;
  if (!boundedInteger(startColumn, 1, MAX_EDITOR_TEXT_CHARS) || !boundedInteger(endColumn, 1, MAX_EDITOR_TEXT_CHARS)) return undefined;
  return { documentId, range: { startLine, startColumn, endLine, endColumn } };
}

/** A file the shell names: a project by key and a relative path; '' (the project itself) only where allowRoot is set. */
export function parseFileRef(raw: unknown, allowRoot: boolean): FileRef | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const projectKey = own(value, 'projectKey');
  const relativePath = own(value, 'relativePath');
  if (!isShellId(projectKey)) return undefined;
  const valid = allowRoot ? isRelativeOrRoot(relativePath) : isRelativeFilePath(relativePath);
  return valid ? { projectKey, relativePath: relativePath as string } : undefined;
}

// what one drop can carry; past MAX_COPY_IN_PATHS main refuses it with a notice
export const MAX_COPY_IN_REQUEST_PATHS: number = 100 * MAX_COPY_IN_PATHS;
// the UTF-16 units of all of one request's paths together
export const MAX_COPY_IN_REQUEST_CHARS: number = 64 * 1024 * 1024;

// a FileRef with exactly its two fields
function exactFileRef(raw: unknown, allowRoot: boolean): FileRef | undefined {
  return exactFields(raw, ['projectKey', 'relativePath']) ? parseFileRef(raw, allowRoot) : undefined;
}

export function parseFilesCopyIn(raw: unknown): FilesCopyInRequest | undefined {
  const value = exactFields(raw, ['projectKey', 'relativeDir', 'paths', 'withoutPath', 'origin']);
  if (!value) return undefined;
  const folder = parseFileRef({ projectKey: value['projectKey'], relativePath: value['relativeDir'] }, true);
  const { paths, withoutPath, origin } = value;
  if (!folder || !Array.isArray(paths) || paths.length > MAX_COPY_IN_REQUEST_PATHS) return undefined;
  let chars = 0;
  if (!paths.every((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length <= MAX_COPY_IN_PATH_LENGTH && (chars += entry.length) <= MAX_COPY_IN_REQUEST_CHARS)) return undefined;
  if (typeof withoutPath !== 'number' || !Number.isSafeInteger(withoutPath) || withoutPath < 0 || withoutPath > MAX_COPY_IN_REQUEST_PATHS) return undefined;
  if (origin !== 'drop' && origin !== 'paste') return undefined;
  return { projectKey: folder.projectKey, relativeDir: folder.relativePath, paths: [...paths], withoutPath, origin };
}

/**
 * Entries of one project the shell acts on together: exact fields, at least one path, none '' or inside another or named twice,
 * within the copy-in request bounds. Past MAX_COPY_IN_PATHS it parses, so each action refuses it with its own notice.
 */
export function parseFileRefs(raw: unknown): FileRefs | undefined {
  const value = exactFields(raw, ['projectKey', 'relativePaths']);
  if (!value) return undefined;
  const { projectKey, relativePaths } = value;
  if (!isShellId(projectKey) || !Array.isArray(relativePaths) || relativePaths.length === 0 || relativePaths.length > MAX_COPY_IN_REQUEST_PATHS) return undefined;
  let chars = 0;
  if (!relativePaths.every((entry): entry is string => isRelativeFilePath(entry) && (chars += entry.length) <= MAX_COPY_IN_REQUEST_CHARS)) return undefined;
  if (distinctParents(relativePaths).length !== relativePaths.length) return undefined;
  return { projectKey, relativePaths: [...relativePaths] };
}

export function parseFilesDropRow(raw: unknown): FilesDropRowRequest | undefined {
  const value = exactFields(raw, ['from', 'toDir', 'copy']);
  const from = value && parseFileRefs(value['from']);
  const toDir = value && exactFileRef(value['toDir'], true);
  return from && toDir && typeof value['copy'] === 'boolean' ? { from, toDir, copy: value['copy'] } : undefined;
}

export function parseFilesClipboardSet(raw: unknown): FilesClipboardSetRequest | undefined {
  const value = exactFields(raw, ['op', 'refs']);
  const refs = value && parseFileRefs(value['refs']);
  return refs && (value['op'] === 'copy' || value['op'] === 'cut') ? { op: value['op'], refs } : undefined;
}

export function parseFilesCreate(raw: unknown): FilesCreateRequest | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const projectKey = own(value, 'projectKey');
  const relativeDir = own(value, 'relativeDir');
  const name = own(value, 'name');
  const kind = own(value, 'kind');
  if (!isShellId(projectKey) || !isRelativeOrRoot(relativeDir)) return undefined;
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_FILE_NAME_LENGTH || (kind !== 'file' && kind !== 'dir')) return undefined;
  return { projectKey, relativeDir, name, kind };
}

export function parseDropZonesPointer(raw: unknown): DropZonesPointer | undefined {
  const point = shellPoint(raw);
  const value = record(raw);
  const released = value ? own(value, 'released') : undefined;
  return point && typeof released === 'boolean' ? { x: point.x, y: point.y, released } : undefined;
}

/** A point in CSS px from the shell, or undefined when malformed. */
export function shellPoint(raw: unknown): { readonly x: number; readonly y: number } | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const x = Object.hasOwn(raw, 'x') ? (raw as Record<string, unknown>)['x'] : undefined;
  const y = Object.hasOwn(raw, 'y') ? (raw as Record<string, unknown>)['y'] : undefined;
  const valid = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_BOUND;
  return valid(x) && valid(y) ? { x, y } : undefined;
}

/** The shell's CSS-pixel content rectangle as window DIPs, or undefined for a malformed report. */
export function contentBoundsToDip(raw: unknown, zoomFactor: number): Rectangle | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { x, y, width, height } = raw as Record<string, unknown>;
  const values = [x, y, width, height];
  if (!values.every((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_BOUND)) return undefined;
  if (!Number.isFinite(zoomFactor) || zoomFactor <= 0) return undefined;
  const [dx, dy, dw, dh] = values.map((value) => value * zoomFactor) as [number, number, number, number];
  // Rounded outward on the far edge, so a fractional layout leaves no one-pixel gap under the view.
  const left = Math.round(dx);
  const top = Math.round(dy);
  return { x: left, y: top, width: Math.max(0, Math.ceil(dx + dw) - left), height: Math.max(0, Math.ceil(dy + dh) - top) };
}

// The largest corner radius, in CSS px, main takes from the shell for a page area.
const MAX_PAGE_RADIUS = 64;

/** A browser page area in window DIP with its corner radius, as the shell reports it in CSS px; undefined when malformed. */
export function browserPageAreaToDip(raw: unknown, zoomFactor: number): { readonly bounds: Rectangle; readonly radius: number } | undefined {
  const bounds = contentBoundsToDip(raw, zoomFactor);
  const radius = bounds ? (raw as Record<string, unknown>)['radius'] : undefined;
  if (!bounds || typeof radius !== 'number' || !Number.isFinite(radius) || radius < 0 || radius > MAX_PAGE_RADIUS) return undefined;
  return { bounds, radius: Math.round(radius * zoomFactor) };
}

/** A shell action whose failure the page cannot show: report logs it and tells the user, and the call resolves (with `fallback`). */
export function reportFailure<A extends unknown[]>(action: (...args: A) => Promise<void>, report: (err: unknown) => void): (...args: A) => Promise<void>;
export function reportFailure<A extends unknown[], R>(action: (...args: A) => Promise<R>, report: (err: unknown) => void, fallback: R): (...args: A) => Promise<R>;
export function reportFailure<A extends unknown[], R>(action: (...args: A) => Promise<R>, report: (err: unknown) => void, fallback?: R): (...args: A) => Promise<R | undefined> {
  return async (...args) => {
    try {
      return await action(...args);
    } catch (err) {
      report(err);
      return fallback;
    }
  };
}

// Monaco's editor, JSON and TypeScript module workers; a worker carries no nonce, and its script response has its own CSP.
export const SHELL_WORKER_SRC: string = `${APP_ORIGIN}/desktop-shell/assets/`;

/**
 * The shell page main serves at SHELL_PAGE_URL: the built shell app under a fresh script nonce, the current theme and the UI
 * language. media-src lets the wallpaper layer play a video blob; the chat pages play none.
 */
export function shellHtml(theme: PanelTheme, lang: ShellLocale): string {
  const nonce = randomBytes(16).toString('base64');
  const assets = `${APP_ORIGIN}/desktop-shell/assets`;
  return `<!DOCTYPE html>
<html lang="${lang}"${theme.reducedMotion ? ' data-reduced-motion' : ''} data-file-icon-theme="${theme.fileIconTheme}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${APP_ORIGIN} 'unsafe-inline'; script-src 'nonce-${nonce}'; worker-src ${SHELL_WORKER_SRC}; font-src ${APP_ORIGIN}; img-src ${APP_ORIGIN} data:; media-src ${APP_ORIGIN}; base-uri 'none'; form-action 'none';">
  <link href="${assets}/index.css" rel="stylesheet">
  <style id="${HOST_THEME_STYLE_ID}">${theme.css}</style>
  <style id="${HOST_TRUSTED_STYLE_ID}">${theme.trustedCss}</style>
  <title>Damocles</title>
</head>
<body class="vscode-${theme.kind}" data-vscode-theme-kind="vscode-${theme.kind}">
  <div id="app"></div>
  <script nonce="${nonce}" type="module" src="${assets}/index.js"></script>
</body>
</html>`;
}

// The project keys a state lets the page ask about: each listed project, and the selected one, the home folder while none is.
function projectKeysOf(state: Pick<ShellState, 'projects' | 'selected'>): ReadonlySet<string> {
  const keys = new Set(state.projects.map((project) => project.key));
  if (state.selected.projectKey !== undefined) keys.add(state.selected.projectKey);
  return keys;
}

/** The window's own page: the title bar and sidebar, talking to main only through the damocles:shell: channels. */
export class ShellHost {
  private readonly window: BrowserWindow;
  private readonly actions: ShellActions;
  private readonly log: (line: string) => void;
  // The page crashed more than MAX_CRASHES_IN_WINDOW times within CRASH_WINDOW_MS and is left dead.
  private readonly onRendererGaveUp: () => void;
  private readonly invokeChannels: string[] = [];
  private readonly sendHandlers: Array<[string, (event: IpcMainEvent, ...args: unknown[]) => void]> = [];
  // the page's requests main is still answering
  private readonly answering = new Set<Promise<unknown>>();
  private stateScheduled: NodeJS.Immediate | undefined;
  // ShellState.revision of the last state given to the page
  private revision = 0;
  // The project keys the states given to the page named, from the revision each set took effect, oldest first; only states
  // given since the page last started loading, the ones a request of its can name.
  private projectKeysFrom: Array<{ readonly revision: number; readonly keys: ReadonlySet<string> }> = [];
  private loaded = false;
  // the latest theme, which each loaded document gets again: its custom CSS reaches the page only over this channel
  private theme: PanelTheme | undefined;
  // the main frame's load failed; the did-finish-load Electron emits after it shows no page
  private loadFailed = false;
  private reportedBadBounds = false;
  private crashes: number[] = [];
  private disposed = false;
  // A click or activation key in the page, which the application menu takes, so page script alone cannot open it.
  private readonly appMenuGrant = new GestureGrant<true>();

  constructor(window: BrowserWindow, actions: ShellActions, log: (line: string) => void, onRendererGaveUp: () => void) {
    this.window = window;
    this.actions = actions;
    this.log = log;
    this.onRendererGaveUp = onRendererGaveUp;

    this.handle(SHELL_CHANNELS.getState, () => this.given(this.actions.state()));
    this.handle(SHELL_CHANNELS.addProject, () => this.actions.addProject());
    this.handle(SHELL_CHANNELS.removeProject, (key) => this.actions.removeProject(this.id(key)));
    this.handle(SHELL_CHANNELS.locateProject, (key) => this.actions.locateProject(this.id(key)));
    this.handle(SHELL_CHANNELS.retryRelocation, (key) => this.actions.retryRelocation(this.id(key)));
    this.handle(SHELL_CHANNELS.abandonRelocation, (key) => this.actions.abandonRelocation(this.id(key)));
    this.handle(SHELL_CHANNELS.projectLook, (key) => this.actions.projectLook(this.id(key)));
    this.handle(SHELL_CHANNELS.selectProject, (key) => this.actions.selectProject(this.id(key)));
    this.handle(SHELL_CHANNELS.grantTrust, (key) => this.actions.grantTrust(this.id(key)));
    this.handle(SHELL_CHANNELS.chatsList, (key, revision) => this.chatList(this.id(key), revision, (projectKey) => this.actions.listChats(projectKey)));
    this.handle(SHELL_CHANNELS.chatsSearch, (key, query, revision) => {
      if (typeof query !== 'string' || query.length > MAX_SEARCH_LENGTH) throw new Error('Malformed search from the shell');
      return this.chatList(this.id(key), revision, (projectKey) => this.actions.searchChats(projectKey, query));
    });
    this.handle(SHELL_CHANNELS.chatsSelect, (id, ...rest) => {
      const options = rest.length === 1 ? parseSelectChatOptions(rest[0]) : undefined;
      if (rest.length > 1 || (rest.length === 1 && !options)) throw new Error('Malformed chat selection from the shell');
      return options ? this.actions.selectChat(this.id(id), options) : this.actions.selectChat(this.id(id));
    });
    this.handle(SHELL_CHANNELS.chatsNew, (key, ...rest) => {
      if (rest.length > 1) throw new Error('Malformed new chat from the shell');
      const worktree = rest.length === 0 ? undefined : parseNewChatWorktree(rest[0]);
      if (rest.length === 1 && (!worktree || key === undefined)) throw new Error('Malformed new chat from the shell');
      return this.actions.newChat(key === undefined ? undefined : this.id(key), worktree);
    });
    this.handle(SHELL_CHANNELS.chatsNewInWorktree, (raw) => {
      const request = parseNewChatInWorktree(raw);
      if (!request) throw new Error('Malformed new chat in a worktree from the shell');
      return this.actions.newChatInWorktree(request);
    });
    this.handle(SHELL_CHANNELS.chatsWorktreeOptions, (raw) => {
      const value = exactRecord(raw, ['projectKey']);
      if (!value) throw new Error('Malformed worktree options request from the shell');
      return this.actions.worktreeOptions(this.id(value['projectKey']));
    });
    this.handle(SHELL_CHANNELS.showFolder, (raw) => {
      const request = parseShowFolder(raw);
      if (!request) throw new Error('Malformed show folder request from the shell');
      return this.actions.showFolder(request);
    });
    this.handle(SHELL_CHANNELS.worktreeFinish, (raw) => {
      const request = parseWorktreeFinish(raw);
      if (!request) throw new Error('Malformed worktree action from the shell');
      return this.actions.worktreeFinish(request);
    });
    this.handle(SHELL_CHANNELS.chatsRename, (id, raw) => {
      const name = chatName(raw);
      if (name === undefined) throw new Error('Malformed chat name from the shell');
      return this.actions.renameChat(this.id(id), name);
    });
    this.handle(SHELL_CHANNELS.chatsTag, (id, raw) => {
      const tag = chatTag(raw);
      if (tag === undefined) throw new Error('Malformed tag from the shell');
      return this.actions.tagChat(this.id(id), tag);
    });
    this.handle(SHELL_CHANNELS.chatsTagColor, (raw) => {
      const call = exactRecord(raw, ['tag', 'color']);
      const tag = call ? chatTag(call['tag']) : undefined;
      if (!call || typeof tag !== 'string' || tag !== call['tag'] || !isTagColor(call['color'])) throw new Error('Malformed tag color from the shell');
      return this.actions.setTagColor(tag, call['color']);
    });
    this.handle(SHELL_CHANNELS.chatsDelete, (id, deleteArtifacts) => {
      if (deleteArtifacts !== undefined && deleteArtifacts !== true) throw new Error('Malformed delete flag from the shell');
      return this.actions.deleteChat(this.id(id), deleteArtifacts);
    });
    this.handle(SHELL_CHANNELS.chatsStar, (raw) => {
      const call = parseStarCall(raw);
      if (!call) throw new Error('Malformed star from the shell');
      return this.actions.setStarred(call.chatId, call.starred);
    });
    this.handle(SHELL_CHANNELS.chatsEditStarred, (raw) => {
      const edit = parseStarredEdit(raw);
      if (!edit) throw new Error('Malformed starred edit from the shell');
      return this.actions.editStarred(edit);
    });
    this.handle(SHELL_CHANNELS.chatsWorktreeOrder, (raw) => {
      const call = parseWorktreeOrder(raw);
      if (!call) throw new Error('Malformed worktree group order from the shell');
      return this.actions.setWorktreeOrder(call.projectKey, call.order);
    });
    this.handle(SHELL_CHANNELS.chatArtifacts, (id) => this.actions.chatArtifacts(this.id(id)));
    this.handle(SHELL_CHANNELS.designExport, (id) => this.actions.exportDesign(this.id(id)));
    this.handle(SHELL_CHANNELS.overlayRequest, (raw) => {
      const request = parseOverlayRequest(raw);
      if (!request) throw new Error('Malformed overlay request from the shell');
      return this.actions.requestOverlay(request, this.window.webContents);
    });
    this.handle(SHELL_CHANNELS.commitFlyout, (raw) => {
      const request = parseCommitFlyoutRequest(raw);
      if (!request) throw new Error('Malformed commit card from the shell');
      return this.actions.commitFlyout(request, this.window.webContents);
    });
    this.on(SHELL_CHANNELS.commitFlyoutUpdate, (raw) => {
      const update = parseCommitFlyoutRequest(raw);
      if (update) this.actions.updateCommitFlyout(update);
      else this.log('[shell] ignoring a malformed commit card update');
    });
    this.on(SHELL_CHANNELS.commitFlyoutMove, (raw) => {
      const move = parseCommitFlyoutMove(raw);
      if (move) this.actions.moveCommitFlyout(move);
      else this.log('[shell] ignoring a malformed commit card move');
    });
    this.on(SHELL_CHANNELS.commitFlyoutClose, () => this.actions.closeCommitFlyout());
    this.on(SHELL_CHANNELS.commitFlyoutFocus, () => this.actions.focusCommitFlyout());
    this.handle(SHELL_CHANNELS.appMenu, (raw) => {
      const anchor = shellPoint(raw);
      if (!anchor) throw new Error('Malformed menu anchor from the shell');
      if (this.appMenuGrant.take() !== true) {
        this.log('[shell] not opening the application menu: no click or key of the user asked for it');
        return;
      }
      const zoom = this.window.webContents.getZoomFactor();
      this.actions.openAppMenu({ x: Math.round(anchor.x * zoom), y: Math.round(anchor.y * zoom) });
    });
    this.handle(SHELL_CHANNELS.toggleTheme, () => this.actions.toggleTheme());
    this.handle(SHELL_CHANNELS.restartEngine, (authority) => {
      if (authority !== undefined && (typeof authority !== 'string' || authority === '' || authority.length > 256)) throw new Error('Malformed engine from the shell');
      this.actions.restartEngine(authority);
    });
    this.handle(SHELL_CHANNELS.hostsRename, (raw) => {
      const call = exactRecord(raw, ['hostId', 'name']);
      if (!call || !isHostId(call['hostId']) || typeof call['name'] !== 'string' || call['name'].length > MAX_TYPED_HOST_NAME_LENGTH) throw new Error('Malformed host rename from the shell');
      return this.actions.renameHost(call['hostId'], call['name']);
    });
    this.handle(SHELL_CHANNELS.connectOpen, (raw) => {
      if (!exactRecord(raw, [])) throw new Error('Malformed Connect request from the shell');
      return this.actions.openConnect();
    });
    this.handle(SHELL_CHANNELS.hostsOpenFolder, (raw) => {
      const call = exactRecord(raw, ['hostId']);
      if (!call || !isHostId(call['hostId'])) throw new Error('Malformed open folder request from the shell');
      return this.actions.openHostFolder(call['hostId']);
    });
    this.handle(SHELL_CHANNELS.hostsRenameOnCard, (raw) => {
      const call = exactRecord(raw, ['hostId']);
      if (!call || !isHostId(call['hostId'])) throw new Error('Malformed host rename from the shell');
      return this.actions.renameHostOnCard(call['hostId']);
    });
    this.handle(SHELL_CHANNELS.hostsShowCard, (raw) => {
      const call = exactRecord(raw, ['hostId', 'anchor']);
      const anchor = call ? exactRect(call['anchor']) : undefined;
      if (!call || !isHostId(call['hostId']) || !anchor) throw new Error('Malformed host details request from the shell');
      return this.actions.showHostCard(call['hostId'], anchor);
    });
    this.handle(SHELL_CHANNELS.projectsSetView, (raw) => {
      const call = exactRecord(raw, ['view']);
      if (!call || !PROJECTS_VIEWS.includes(call['view'] as ProjectsView)) throw new Error('Malformed projects view from the shell');
      return this.actions.setProjectsView(call['view'] as ProjectsView);
    });
    this.handle(SHELL_CHANNELS.projectsSetGroupCollapsed, (raw) => {
      const call = exactRecord(raw, ['group', 'collapsed']);
      if (!call || !isShellId(call['group']) || typeof call['collapsed'] !== 'boolean') throw new Error('Malformed project group from the shell');
      return this.actions.setProjectGroupCollapsed(call['group'], call['collapsed']);
    });
    this.handle(SHELL_CHANNELS.projectsReorder, (raw) => {
      const order = keyList(exactRecord(raw, ['order'])?.['order']);
      if (!order) throw new Error('Malformed project order from the shell');
      return this.actions.reorderProjects(order);
    });
    this.handle(SHELL_CHANNELS.projectsReorderGroups, (raw) => {
      const groupOrder = keyList(exactRecord(raw, ['groupOrder'])?.['groupOrder']);
      if (!groupOrder) throw new Error('Malformed group order from the shell');
      return this.actions.reorderProjectGroups(groupOrder);
    });
    this.handle(SHELL_CHANNELS.projectsOpenAsProject, (raw) => {
      const call = exactRecord(raw, ['projectKey', 'relativePath']);
      if (!call || !isShellId(call['projectKey']) || !isRelativeFilePath(call['relativePath'])) throw new Error('Malformed open as project request from the shell');
      return this.actions.openAsProject({ projectKey: call['projectKey'], relativePath: call['relativePath'] });
    });
    this.handle(SHELL_CHANNELS.wslListDistros, (raw) => {
      if (!exactRecord(raw, [])) throw new Error('Malformed distro list request from the shell');
      return this.actions.listWslDistros();
    });
    this.handle(SHELL_CHANNELS.wslReopen, (raw) => {
      const call = exactRecord(raw, ['projectKey']) ?? exactRecord(raw, ['projectKey', 'distro']);
      if (!call || !isShellId(call['projectKey']) || (call['distro'] !== undefined && !isWslDistroName(call['distro']))) throw new Error('Malformed Reopen in WSL request from the shell');
      return this.actions.reopenInWsl(call['projectKey'], call['distro'] as string | undefined);
    });
    this.handle(SHELL_CHANNELS.wslDismissNotice, (raw) => {
      const call = exactRecord(raw, ['projectKey']);
      if (!call || !isShellId(call['projectKey'])) throw new Error('Malformed notice dismissal from the shell');
      return this.actions.dismissWslNotice(call['projectKey']);
    });
    for (const [channel, action] of [
      [SHELL_CHANNELS.containersReopen, (projectKey: string) => this.actions.reopenInContainer(projectKey)],
      [SHELL_CHANNELS.containersRebuild, (projectKey: string) => this.actions.rebuildContainer(projectKey)],
    ] as const) {
      this.handle(channel, (raw) => {
        const call = exactRecord(raw, ['projectKey']);
        if (!call || !isShellId(call['projectKey'])) throw new Error(`Malformed ${channel} call from the shell`);
        return action(call['projectKey']);
      });
    }
    this.handle(SHELL_CHANNELS.hostsReconnect, (raw) => {
      const call = exactRecord(raw, ['hostId']);
      if (!call || !isHostId(call['hostId'])) throw new Error('Malformed reconnect from the shell');
      return this.actions.reconnectHost(call['hostId']);
    });
    this.handle(SHELL_CHANNELS.hostsSignIn, (raw) => {
      const call = exactRecord(raw, ['hostId']);
      if (!call || !isHostId(call['hostId'])) throw new Error('Malformed sign-in from the shell');
      return this.actions.signInHost(call['hostId']);
    });
    this.handle(SHELL_CHANNELS.hostsReplaceKeys, (raw) => {
      const call = exactRecord(raw, []) ?? exactRecord(raw, ['hostId']);
      if (!call || (call['hostId'] !== undefined && !isHostId(call['hostId']))) throw new Error('Malformed key replacement from the shell');
      return this.actions.replaceHostKeys(call['hostId'] as string | undefined);
    });
    this.handle(SHELL_CHANNELS.hostsShowLog, (raw) => {
      const call = exactRecord(raw, ['hostId']);
      if (!call || !isHostId(call['hostId'])) throw new Error('Malformed show log from the shell');
      return this.actions.showHostLog(call['hostId']);
    });
    this.handle(SHELL_CHANNELS.hostsSwitchWhenIdle, (raw) => {
      const call = exactRecord(raw, ['hostId']);
      if (!call || !isHostId(call['hostId'])) throw new Error('Malformed switch when idle from the shell');
      return this.actions.switchHostWhenIdle(call['hostId']);
    });
    this.handle(SHELL_CHANNELS.hostsSwitchNow, (raw) => {
      const call = exactRecord(raw, ['hostId']);
      if (!call || !isHostId(call['hostId'])) throw new Error('Malformed switch now from the shell');
      return this.actions.switchHostNow(call['hostId']);
    });
    this.handle(SHELL_CHANNELS.toggleSidebar, () => this.actions.toggleSidebar());
    this.handle(SHELL_CHANNELS.showSidebar, () => this.actions.showSidebar());
    this.handle(SHELL_CHANNELS.windowControl, (control) => {
      if (!WINDOW_CONTROLS.includes(control as WindowControl)) throw new Error('Unknown window control from the shell');
      this.actions.windowControl(control as WindowControl);
    });
    this.handle(SHELL_CHANNELS.openSettings, (section) => {
      if (section !== undefined && !isSettingsSectionId(section)) throw new Error('Unknown settings section from the shell');
      this.actions.openSettings(section);
    });
    this.handle(SHELL_CHANNELS.updateGet, () => this.actions.update());
    this.handle(SHELL_CHANNELS.updateRun, (action) => {
      if (!isUpdateAction(action)) throw new Error('Unknown update action from the shell');
      return this.actions.runUpdateAction(action);
    });
    this.on(SHELL_CHANNELS.contentBounds, (raw) => {
      const bounds = contentBoundsToDip(raw, this.window.webContents.getZoomFactor());
      if (!bounds) {
        if (!this.reportedBadBounds) this.log('[shell] ignoring malformed content bounds');
        this.reportedBadBounds = true;
        return;
      }
      this.actions.setContentBounds(bounds);
    });
    this.on(SHELL_CHANNELS.themeDockBounds, (raw) => {
      if (raw === null) {
        this.actions.setThemeDockBounds(undefined);
        return;
      }
      const bounds = contentBoundsToDip(raw, this.window.webContents.getZoomFactor());
      if (bounds) this.actions.setThemeDockBounds(bounds);
      else this.log('[shell] ignoring malformed theme dock bounds');
    });
    this.on(SHELL_CHANNELS.pageMotion, (raw) => {
      const motion = parsePageMotion(raw);
      if (motion) this.actions.setPageMotion(motion);
      else this.log('[shell] ignoring a malformed page motion report');
    });
    this.on(SHELL_CHANNELS.timeZone, (raw) => {
      if (isTimeZone(raw)) this.actions.setTimeZone(raw);
      else this.log('[shell] ignoring a time zone Intl does not know');
    });
    this.handle(SHELL_CHANNELS.themeDockPeek, (raw) => {
      if (raw !== false) throw new Error('Malformed peek from the shell');
      this.actions.endThemeDockPeek();
    });
    this.handle(SHELL_CHANNELS.useMyTheme, () => this.actions.useMyTheme());
    this.handle(SHELL_CHANNELS.privateHome, (raw) => {
      const action = PRIVATE_HOME_ACTIONS.find((known) => known === exactRecord(raw, ['action'])?.['action']);
      if (action === undefined) throw new Error('Malformed private folder action from the shell');
      return this.actions.privateHomeAction(action);
    });
    this.handle(SHELL_CHANNELS.keepThemeChanges, () => this.actions.keepThemeChanges());
    this.handle(SHELL_CHANNELS.revertThemeChanges, () => this.actions.revertThemeChanges());
    this.handle(SHELL_CHANNELS.stopShowingProposal, () => this.actions.stopShowingProposal());
    this.handle(SHELL_CHANNELS.revokeScreenshotGrant, (raw) => this.actions.revokeScreenshotGrant(noticeId(raw)));
    this.handle(SHELL_CHANNELS.dismissScreenshotNotice, (raw) => this.actions.dismissScreenshotNotice(noticeId(raw)));
    this.on(SHELL_CHANNELS.holdScreenshotNotice, (raw) => {
      const hold = noticeHold(raw);
      if (hold) this.actions.holdScreenshotNotice(hold.id, hold.reason, hold.held);
      else this.log('[shell] ignoring a malformed screenshot notice hold');
    });
    this.on(SHELL_CHANNELS.themeApplied, (raw) => {
      if (Number.isSafeInteger(raw) && (raw as number) >= 0) this.actions.themeApplied(raw as number);
      else this.log('[shell] ignoring a malformed theme acknowledgement');
    });
    this.on(SHELL_CHANNELS.sidebarLayout, (raw, rawScope) => {
      const layout = parseSidebarLayout(raw);
      const scope = parseLayoutScope(rawScope);
      if (!layout || scope === undefined) {
        this.log(layout ? '[shell] ignoring a sidebar layout with a malformed scope' : '[shell] ignoring a malformed sidebar layout');
        return;
      }
      this.actions.setSidebarLayout(layout, scope);
    });
    this.on(SHELL_CHANNELS.viewStateSave, (raw) => {
      const save = parseViewStateSave(raw);
      if (save) this.actions.saveViewState(save);
      else this.log('[shell] ignoring a malformed view state save');
    });
    this.on(SHELL_CHANNELS.gridSizes, (raw, rawScope) => {
      const sizes = parseGridSizes(raw);
      const scope = parseLayoutScope(rawScope);
      if (!sizes || scope === undefined) {
        this.log(sizes ? '[shell] ignoring grid sizes with a malformed scope' : '[shell] ignoring malformed grid sizes');
        return;
      }
      this.actions.setGridSizes(sizes, scope);
    });
    this.on(SHELL_CHANNELS.focusedPart, (part) => {
      if (part !== null && !SHELL_FOCUS_PARTS.includes(part as ShellFocusPart)) {
        this.log('[shell] ignoring a malformed focused part');
        return;
      }
      this.actions.setFocusedPart(part as ShellFocusPart | null);
    });
    this.handleLayoutGrid();
    this.handleEditor();
    this.handleBrowser();
    this.handleFiles();
    this.handleSearch();
    this.handleSearchEditor();
    this.handleTerminal();
    this.handleScm();
    this.handleReview();
    this.handlePorts();
    this.handleForge();

    const contents = window.webContents;
    // Only input the browser process routes reaches these: page script's synthetic events never do.
    contents.on('before-input-event', (_event, input) => {
      if (isActivationKey(input)) this.appMenuGrant.grant(true);
      if (isContextMenuKey(input)) this.actions.gestures.contextMenu();
      else if (input.type === 'keyDown' && !input.isComposing && isTerminalPasteChord({ code: input.code, ctrl: input.control, shift: input.shift, alt: input.alt, meta: input.meta }, process.platform)) {
        this.actions.gestures.pasteKey();
      }
    });
    contents.on('before-mouse-event', (_event, mouse) => {
      if (isPrimaryClick(mouse, process.platform)) this.appMenuGrant.grant(true);
      else if (isContextMenuMouse(mouse, process.platform)) this.actions.gestures.contextMenu();
      else if (process.platform === 'linux' && mouse.type === 'mouseDown' && mouse.button === 'middle') this.actions.gestures.middleClick();
    });
    contents.on('blur', () => {
      this.appMenuGrant.clear();
      this.actions.gestures.blurred();
    });
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) this.actions.documentGone();
    });
    // A reload by any route commits a new document, which refetches what it shows once it has loaded.
    contents.on('did-navigate', () => {
      this.loaded = false;
      this.loadFailed = false;
      this.projectKeysFrom = [];
    });
    contents.on('did-fail-load', (_event, errorCode: number, _description, _url, isMainFrame: boolean) => {
      if (!mainFrameLoadFailed(errorCode, isMainFrame)) return;
      this.loaded = false;
      this.loadFailed = true;
      this.log(`[shell] the page did not load (${errorCode})`);
    });
    contents.on('did-finish-load', () => {
      if (this.loadFailed) return;
      this.loaded = true;
      this.actions.terminal.setInputFocused(null);
      this.actions.editor.setFocusOverlay(false);
      if (this.theme) this.send(SHELL_CHANNELS.theme, this.theme);
      this.sendState();
      this.actions.terminal.shellLoaded();
      this.actions.design.shellLoaded();
    });
    contents.on('render-process-gone', (_event, details) => {
      this.loaded = false;
      this.log(`[shell] renderer gone (${details.reason})`);
      this.actions.documentGone();
      this.actions.setFocusedPart(null);
      this.actions.terminal.setInputFocused(null);
      this.actions.editor.setFocusOverlay(false);
      if (this.disposed || details.reason === 'clean-exit') return;
      this.actions.rendererGone();
      const now = Date.now();
      this.crashes = [...this.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
      if (this.crashes.length > MAX_CRASHES_IN_WINDOW) {
        this.log(`[shell] crashed ${this.crashes.length} times within ${CRASH_WINDOW_MS / 1000} s; not reloading it`);
        this.onRendererGaveUp();
        return;
      }
      this.load();
    });
  }

  private handleLayoutGrid(): void {
    this.handle(SHELL_CHANNELS.layoutMove, (raw) => {
      const value = record(raw);
      const pane = value ? own(value, 'pane') : undefined;
      const slot = value ? own(value, 'slot') : undefined;
      if (!oneOf(GRID_PANES, pane) || !oneOf(GRID_SLOTS, slot)) throw new Error('Malformed layout move from the shell');
      this.actions.layoutMove(pane, slot);
    });
    this.handle(SHELL_CHANNELS.toggleEditor, () => this.actions.toggleEditor());
    this.handle(SHELL_CHANNELS.toggleTerminal, () => this.actions.toggleTerminal());
    this.handle(SHELL_CHANNELS.toggleMaximize, (raw) => {
      const value = record(raw);
      const pane = value ? own(value, 'pane') : undefined;
      if (!oneOf(GRID_PANES, pane)) throw new Error('Malformed pane from the shell');
      this.actions.toggleMaximize(pane);
    });
    this.on(SHELL_CHANNELS.dropZonesPointer, (raw) => {
      const pointer = parseDropZonesPointer(raw);
      if (pointer) this.actions.dropZonesPointer(pointer);
      else this.log('[shell] ignoring a malformed drop zones pointer');
    });
    this.handle(SHELL_CHANNELS.quickOpen, () => this.actions.openQuickOpen());
    this.handle(SHELL_CHANNELS.showCommands, () => this.actions.showCommands());
  }

  private handleEditor(): void {
    const editor = this.actions.editor;
    this.handle(SHELL_CHANNELS.editorGetState, () => editor.state());
    this.handle(SHELL_CHANNELS.editorGetDocument, (raw) => {
      const value = record(raw);
      const documentId = value ? own(value, 'documentId') : undefined;
      if (!isShellId(documentId)) throw new Error('Malformed document id from the shell');
      return editor.content(documentId);
    });
    // A well-formed request naming a path a renderer may not name answers 'outside', as an unconfined one does in main.
    this.handle(SHELL_CHANNELS.editorOpen, (raw): Promise<EditorOpenResult> | EditorOpenResult => {
      const request = parseEditorOpen(raw);
      if (request) return editor.open(request);
      const value = record(raw);
      const pathOnly = value && parseEditorOpen({ ...value, relativePath: 'x' });
      if (!pathOnly || typeof own(value, 'relativePath') !== 'string') throw new Error('Malformed open from the shell');
      this.log('[shell] refused an open of a path outside its project');
      return { ok: false, reason: 'outside' };
    });
    this.handle(SHELL_CHANNELS.editorTab, (raw) => {
      const request = parseEditorTab(raw);
      if (!request) throw new Error('Malformed tab action from the shell');
      return editor.tab(request);
    });
    this.handle(SHELL_CHANNELS.editorMoveTab, (raw) => {
      const request = parseEditorMoveTab(raw);
      if (!request) throw new Error('Malformed tab move from the shell');
      return editor.moveTab(request);
    });
    for (const [channel, as] of [[SHELL_CHANNELS.editorSave, false], [SHELL_CHANNELS.editorSaveAs, true]] as const) {
      this.handle(channel, (raw) => {
        const request = parseEditorText(raw);
        if (!request) throw new Error('Malformed save from the shell');
        return editor.save(request, as);
      });
    }
    this.handle(SHELL_CHANNELS.editorConflict, (raw) => {
      const request = parseEditorConflict(raw);
      if (!request) throw new Error('Malformed conflict action from the shell');
      return editor.conflict(request);
    });
    this.handle(SHELL_CHANNELS.editorFormat, (raw) => {
      const request = parseEditorFormat(raw);
      if (!request) throw new Error('Malformed format request from the shell');
      return editor.format(request);
    });
    this.on(SHELL_CHANNELS.editorFormatFailed, (raw) => {
      const failure = parseFormatFailure(raw);
      if (failure) editor.formatFailed(failure);
      else this.log('[shell] ignoring a malformed format failure');
    });
    this.on(SHELL_CHANNELS.editorOpenLink, (raw) => {
      const request = parseEditorOpenLink(raw);
      if (request) editor.openLink(request);
      else this.log('[shell] ignoring a malformed editor link');
    });
    this.handle(SHELL_CHANNELS.editorMention, (raw) => {
      const value = record(raw);
      const tabId = value ? own(value, 'tabId') : undefined;
      if (!isShellId(tabId)) throw new Error('Malformed tab id from the shell');
      return editor.mention(tabId);
    });
    for (const channel of [SHELL_CHANNELS.editorMergeInputs, SHELL_CHANNELS.editorCompleteMerge]) {
      this.handle(channel, (raw) => {
        const value = record(raw);
        const tabId = value ? own(value, 'tabId') : undefined;
        if (!isShellId(tabId)) throw new Error('Malformed tab id from the shell');
        return channel === SHELL_CHANNELS.editorMergeInputs ? editor.uploadMergeInputs(tabId) : editor.completeUploadMerge(tabId);
      });
    }
    this.handle(SHELL_CHANNELS.editorFocusOverlay, (raw) => {
      const value = record(raw);
      const open = value ? own(value, 'open') : undefined;
      if (typeof open !== 'boolean') throw new Error('Malformed focus overlay flag from the shell');
      editor.setFocusOverlay(open);
    });
    // a request that arrives after focus left the shell page moves nothing
    this.handle(SHELL_CHANNELS.editorFocusPage, (raw) => {
      const request = parseEditorFocusPage(raw);
      if (!request) throw new Error('Malformed page focus request from the shell');
      return this.window.webContents.isFocused() && editor.focusPage(request.tabId);
    });
    this.on(SHELL_CHANNELS.editorEdit, (raw) => {
      const report = parseEditorEdit(raw);
      if (!report?.edit) this.log('[shell] refusing a malformed edit');
      if (report && editor.edit(report.documentId, report.edit)) this.send(SHELL_CHANNELS.editorResync, { documentId: report.documentId });
    });
    this.on(SHELL_CHANNELS.editorSelection, (raw) => {
      const report = parseEditorSelection(raw);
      if (report) editor.selection(report.documentId, report.range);
      else this.log('[shell] ignoring a malformed selection');
    });
    this.on(SHELL_CHANNELS.editorFlushed, (raw) => {
      const value = record(raw);
      const requestId = value ? own(value, 'requestId') : undefined;
      if (isShellId(requestId)) editor.flushed(requestId);
      else this.log('[shell] ignoring a malformed flush answer');
    });
  }

  private handleBrowser(): void {
    const browser = this.actions.browser;
    this.handle(SHELL_CHANNELS.browserAction, (raw) => {
      const request = parseBrowserAction(raw);
      if (!request) throw new Error('Malformed browser action from the shell');
      return browser.action(request);
    });
    this.handle(SHELL_CHANNELS.browserNavigate, (raw) => {
      const request = parseBrowserNavigate(raw);
      if (!request) throw new Error('Malformed address from the shell');
      return browser.navigate(request);
    });
    this.on(SHELL_CHANNELS.browserBounds, (raw) => {
      const area = raw === null ? undefined : browserPageAreaToDip(raw, this.window.webContents.getZoomFactor());
      if (raw !== null && !area) {
        this.log('[shell] ignoring malformed browser bounds');
        return;
      }
      browser.setBounds(area?.bounds, area?.radius ?? 0);
    });
    const design = this.actions.design;
    this.handle(SHELL_CHANNELS.designSet, (raw) => {
      const request = parseDesignPreviewSet(raw);
      if (!request) throw new Error('Malformed design preview change from the shell');
      design.set(request);
    });
    this.handle(SHELL_CHANNELS.designAction, (raw) => {
      const request = parseDesignPreviewAction(raw);
      if (!request) throw new Error('Malformed design preview action from the shell');
      return design.action(request);
    });
    this.handle(SHELL_CHANNELS.designFreeze, (tabId) => {
      if (!isShellId(tabId)) throw new Error('Malformed design tab id from the shell');
      return design.freeze(tabId);
    });
    this.handle(SHELL_CHANNELS.designMarkupEnter, (tabId) => {
      if (!isShellId(tabId)) throw new Error('Malformed design tab id from the shell');
      design.markupEnter(tabId);
    });
    this.handle(SHELL_CHANNELS.designMarkupExit, (tabId) => {
      if (!isShellId(tabId)) throw new Error('Malformed design tab id from the shell');
      design.markupExit(tabId);
    });
    this.handle(SHELL_CHANNELS.designMarkupSend, (raw) => {
      const request = parseDesignMarkupSend(raw);
      if (!request) throw new Error('Malformed markup from the shell');
      return design.markupSend(request);
    });
    this.handle(SHELL_CHANNELS.designTweakApply, (raw) => {
      const request = parseDesignTweakApply(raw);
      if (!request) throw new Error('Malformed tweak from the shell');
      design.tweakApply(request);
    });
    this.handle(SHELL_CHANNELS.designTweakReset, (tabId) => {
      if (!isShellId(tabId)) throw new Error('Malformed design tab id from the shell');
      design.tweakReset(tabId);
    });
    this.handle(SHELL_CHANNELS.designTweakKeep, (raw) => {
      const request = parseDesignTweakKeep(raw);
      if (!request) throw new Error('Malformed kept tweak from the shell');
      return design.tweakKeep(request);
    });
    this.handle(SHELL_CHANNELS.designLastFrame, (tabId) => {
      if (!isShellId(tabId)) throw new Error('Malformed design tab id from the shell');
      return design.lastFrame(tabId);
    });
    this.on(SHELL_CHANNELS.designBounds, (raw) => {
      const frame = raw === null ? undefined : designFrameToDip(raw, this.window.webContents.getZoomFactor());
      if (raw !== null && !frame) {
        this.log('[shell] ignoring malformed design bounds');
        return;
      }
      design.setBounds(frame);
    });
    const htmlPreview = this.actions.htmlPreview;
    this.handle(SHELL_CHANNELS.htmlPreviewAction, (raw) => {
      const request = parseHtmlPreviewAction(raw);
      if (!request) throw new Error('Malformed HTML preview action from the shell');
      return htmlPreview.action(request);
    });
    this.on(SHELL_CHANNELS.htmlPreviewBounds, (raw) => {
      const frame = raw === null ? undefined : htmlPreviewAreaToDip(raw, this.window.webContents.getZoomFactor());
      if (raw !== null && !frame) {
        this.log('[shell] ignoring malformed HTML preview bounds');
        return;
      }
      htmlPreview.setBounds(frame);
    });
    const viewer = this.actions.viewer;
    this.handle(SHELL_CHANNELS.viewerAction, (raw) => {
      const request = parseViewerAction(raw);
      if (!request) throw new Error('Malformed viewer action from the shell');
      return viewer.action(request);
    });
    this.on(SHELL_CHANNELS.viewerBounds, (raw) => {
      const frame = raw === null ? undefined : htmlPreviewAreaToDip(raw, this.window.webContents.getZoomFactor());
      if (raw !== null && !frame) {
        this.log('[shell] ignoring malformed viewer bounds');
        return;
      }
      viewer.setBounds(frame);
    });
    const artifact = this.actions.artifact;
    this.handle(SHELL_CHANNELS.artifactAction, (raw) => {
      const request = parseArtifactAction(raw);
      if (!request) throw new Error('Malformed artifact action from the shell');
      return artifact.action(request);
    });
    this.handle(SHELL_CHANNELS.artifactGalleryList, (tabId) => artifact.galleryList(this.id(tabId)));
    const galleryRequest = (raw: unknown): ArtifactGalleryRequest => {
      const request = parseArtifactGalleryRequest(raw);
      if (!request) throw new Error('Malformed gallery request from the shell');
      return request;
    };
    this.handle(SHELL_CHANNELS.artifactGalleryThumbnail, (raw) => artifact.galleryThumbnail(galleryRequest(raw)));
    this.handle(SHELL_CHANNELS.artifactGalleryOpen, (raw) => artifact.galleryOpen(galleryRequest(raw)));
    this.handle(SHELL_CHANNELS.artifactGalleryAttach, (raw) => artifact.galleryAttach(galleryRequest(raw)));
    this.handle(SHELL_CHANNELS.artifactGalleryDelete, (raw) => artifact.galleryDelete(galleryRequest(raw)));
    this.handle(SHELL_CHANNELS.artifactGalleryExport, (raw) => artifact.galleryExport(galleryRequest(raw)));
    this.handle(SHELL_CHANNELS.artifactGalleryImport, (raw) => {
      const tabId = exactRecord(raw, ['tabId'])?.['tabId'];
      if (!isShellId(tabId)) throw new Error('Malformed gallery import from the shell');
      return artifact.galleryImport(tabId);
    });
    this.handle(SHELL_CHANNELS.artifactGalleryImportFile, (raw) => {
      const request = parseGalleryImportFile(raw);
      if (!request) throw new Error('Malformed gallery drop from the shell');
      return artifact.galleryImportFile(request);
    });
    this.handle(SHELL_CHANNELS.artifactLastFrame, (tabId) => {
      if (!isShellId(tabId)) throw new Error('Malformed artifact tab id from the shell');
      return artifact.lastFrame(tabId);
    });
    this.on(SHELL_CHANNELS.artifactBounds, (raw) => {
      const frame = raw === null ? undefined : artifactAreaToDip(raw, this.window.webContents.getZoomFactor());
      if (raw !== null && !frame) {
        this.log('[shell] ignoring malformed artifact bounds');
        return;
      }
      artifact.setBounds(frame);
    });
  }

  private handleFiles(): void {
    const files = this.actions.files;
    this.handle(SHELL_CHANNELS.filesList, (raw) => {
      const value = record(raw);
      const ref = value ? parseFileRef({ projectKey: own(value, 'projectKey'), relativePath: own(value, 'relativeDir') }, true) : undefined;
      const report = value ? own(value, 'report') : undefined;
      if (!ref || typeof report !== 'boolean') throw new Error('Malformed or unconfined listing from the shell');
      return files.list(ref.projectKey, ref.relativePath, report);
    });
    this.on(SHELL_CHANNELS.filesCollapsed, (raw) => {
      const folder = exactFileRef(raw, false);
      if (folder) files.collapsed(folder);
      else this.log('[shell] ignoring a malformed Files collapse');
    });
    this.handle(SHELL_CHANNELS.filesCreate, (raw) => {
      const request = parseFilesCreate(raw);
      if (!request) throw new Error('Malformed create from the shell');
      return files.create(request);
    });
    this.handle(SHELL_CHANNELS.filesRename, (raw) => {
      const ref = parseFileRef(raw, false);
      const newName = record(raw) ? own(record(raw)!, 'newName') : undefined;
      if (!ref || typeof newName !== 'string' || newName.length === 0 || newName.length > MAX_FILE_NAME_LENGTH) throw new Error('Malformed rename from the shell');
      return files.rename(ref, newName);
    });
    this.handle(SHELL_CHANNELS.filesDeleteMany, (raw) => {
      const refs = parseFileRefs(raw);
      if (!refs) throw new Error('Malformed delete from the shell');
      return files.deleteMany(refs);
    });
    this.handle(SHELL_CHANNELS.filesCopyPath, (raw) => {
      const value = exactFields(raw, ['refs', 'relative']);
      const refs = value && parseFileRefs(value['refs']);
      const relative = value?.['relative'];
      if (!refs || typeof relative !== 'boolean') throw new Error('Malformed copy path from the shell');
      return files.copyPaths(refs, relative);
    });
    this.handle(SHELL_CHANNELS.filesReveal, (raw) => {
      const ref = parseFileRef(raw, true);
      if (!ref) throw new Error('Malformed reveal from the shell');
      return files.reveal(ref);
    });
    this.handle(SHELL_CHANNELS.filesMention, (raw) => {
      const refs = parseFileRefs(raw);
      if (!refs) throw new Error('Malformed mention from the shell');
      return files.mention(refs);
    });
    // copies in start only from these gestures of the shell's own page
    this.handle(SHELL_CHANNELS.filesCopyIn, (raw) => {
      const request = parseFilesCopyIn(raw);
      if (!request) throw new Error('Malformed copy in from the shell');
      return files.copyIn(request);
    });
    this.handle(SHELL_CHANNELS.filesPickCopyIn, (raw) => {
      const folder = exactFileRef(raw, true);
      if (!folder) throw new Error('Malformed Copy files here from the shell');
      return files.pickCopyIn(folder);
    });
    this.handle(SHELL_CHANNELS.filesDropRow, (raw) => {
      const request = parseFilesDropRow(raw);
      if (!request) throw new Error('Malformed row drop from the shell');
      return files.dropRow(request);
    });
    this.handle(SHELL_CHANNELS.filesClipboardSet, (raw) => {
      const request = parseFilesClipboardSet(raw);
      if (!request) throw new Error('Malformed Files clipboard from the shell');
      files.setClipboard(request);
    });
    this.handle(SHELL_CHANNELS.filesClipboardClear, (raw) => {
      if (!exactFields(raw, [])) throw new Error('Malformed Files clipboard clear from the shell');
      files.clearClipboard();
    });
    this.handle(SHELL_CHANNELS.filesPaste, (raw) => {
      const value = exactFields(raw, ['toDir']);
      const toDir = value && exactFileRef(value['toDir'], true);
      if (!toDir) throw new Error('Malformed paste from the shell');
      return files.paste(toDir);
    });
    this.handle(SHELL_CHANNELS.filesDownload, (raw) => {
      const refs = parseFileRefs(raw);
      if (!refs) throw new Error('Malformed download from the shell');
      return files.download(refs);
    });
    this.handle(SHELL_CHANNELS.filesTransferCancel, (raw) => {
      const transferId = exactFields(raw, ['transferId'])?.['transferId'];
      if (typeof transferId !== 'number' || !Number.isSafeInteger(transferId) || transferId < 1) throw new Error('Malformed transfer cancel from the shell');
      files.cancelTransfer(transferId);
    });
  }

  private handleSearch(): void {
    const search = this.actions.search;
    this.handle(SHELL_CHANNELS.searchStart, (raw) => {
      const request = parseSearchStart(raw);
      if (!request) throw new Error('Malformed search from the shell');
      return search.start(request);
    });
    this.handle(SHELL_CHANNELS.searchCancel, (raw) => {
      const value = record(raw);
      if (!value || Object.keys(value).length > 0) throw new Error('Malformed search cancel from the shell');
      search.cancel();
    });
    this.handle(SHELL_CHANNELS.searchClear, (raw) => {
      const value = record(raw);
      if (!value || Object.keys(value).length > 0) throw new Error('Malformed search clear from the shell');
      search.clear();
    });
    this.handle(SHELL_CHANNELS.searchDismiss, (raw) => {
      const request = parseSearchDismiss(raw);
      if (!request) throw new Error('Malformed dismiss from the shell');
      search.dismiss(request);
    });
    this.handle(SHELL_CHANNELS.searchCopy, (raw) => {
      const request = parseSearchCopy(raw);
      if (!request) throw new Error('Malformed copy from the shell');
      return search.copy(request);
    });
    this.handle(SHELL_CHANNELS.searchFindInFolder, (raw) => {
      const folder = parseFileRef(raw, true);
      if (!folder) throw new Error('Malformed or unconfined folder from the shell');
      return search.findInFolder(folder);
    });
    this.handle(SHELL_CHANNELS.searchConfirmReplace, (raw) => {
      const request = parseConfirmReplace(raw);
      if (!request) throw new Error('Malformed replace confirmation from the shell');
      return search.confirmReplace(request);
    });
    this.handle(SHELL_CHANNELS.searchReplace, (raw) => {
      const request = parseSearchReplace(raw);
      if (!request) throw new Error('Malformed replace from the shell');
      return search.replace(request);
    });
    this.handle(SHELL_CHANNELS.searchPreview, (raw) => {
      const request = parseSearchPreview(raw);
      if (!request) throw new Error('Malformed replace preview from the shell');
      return search.preview(request);
    });
  }

  private handleSearchEditor(): void {
    const searchEditor = this.actions.searchEditor;
    this.handle(SHELL_CHANNELS.searchEditorOpenNew, (raw) => {
      const request = parseSearchEditorOpen(raw);
      if (!request) throw new Error('Malformed Search Editor open from the shell');
      return searchEditor.openNew(request);
    });
    this.handle(SHELL_CHANNELS.searchEditorConfig, (raw) => {
      const request = parseSearchEditorConfigRequest(raw);
      if (!request) throw new Error('Malformed Search Editor config from the shell');
      searchEditor.setConfig(request.documentId, request.config);
    });
    this.handle(SHELL_CHANNELS.searchEditorRun, (raw) => {
      const documentId = record(raw) ? own(record(raw)!, 'documentId') : undefined;
      if (!isShellId(documentId)) throw new Error('Malformed Search Editor run from the shell');
      searchEditor.run(documentId);
    });
    this.handle(SHELL_CHANNELS.searchEditorOpenResult, (raw) => {
      const request = parseSearchEditorOpenResult(raw);
      if (!request) throw new Error('Malformed Search Editor result open from the shell');
      return searchEditor.openResult(request);
    });
  }

  private handleTerminal(): void {
    const terminal = this.actions.terminal;
    this.handle(TERMINAL_CHANNELS.getState, () => terminal.state());
    this.handle(TERMINAL_CHANNELS.create, (raw) => {
      const request = parseTerminalCreate(raw);
      if (!request) throw new Error('Malformed terminal create from the shell');
      return terminal.create(request);
    });
    this.on(TERMINAL_CHANNELS.new, () => terminal.openNew());
    this.handle(TERMINAL_CHANNELS.newMenu, (raw) => {
      const call = exactRecord(raw, ['anchor']);
      const anchor = call ? exactRect(call['anchor']) : undefined;
      if (!anchor) throw new Error('Malformed New Terminal menu request from the shell');
      return terminal.openNewMenu(anchor);
    });
    this.onTerminal(TERMINAL_CHANNELS.input, parseTerminalInput, ({ id, data }) => terminal.input(id, data));
    this.onTerminal(TERMINAL_CHANNELS.resize, parseTerminalResize, ({ id, cols, rows }) => terminal.resize(id, cols, rows));
    this.onTerminal(TERMINAL_CHANNELS.ack, parseTerminalAck, ({ id, chars }) => terminal.ack(id, chars));
    this.onTerminal(TERMINAL_CHANNELS.kill, parseTerminalRef, (id) => terminal.kill(id));
    this.onTerminal(TERMINAL_CHANNELS.restart, parseTerminalRef, (id) => terminal.restart(id));
    this.onTerminal(TERMINAL_CHANNELS.clear, parseTerminalRef, (id) => terminal.clear(id));
    this.onTerminal(TERMINAL_CHANNELS.select, parseTerminalRef, (id) => terminal.select(id));
    this.onTerminal(TERMINAL_CHANNELS.split, parseTerminalRef, (id) => terminal.split(id));
    this.onTerminal(TERMINAL_CHANNELS.unsplit, parseTerminalRef, (id) => terminal.unsplit(id));
    this.handle(TERMINAL_CHANNELS.move, (raw) => {
      const move = parseTerminalMove(raw);
      if (!move) throw new Error('Malformed terminal move from the shell');
      return terminal.move(move);
    });
    this.onTerminal(TERMINAL_CHANNELS.joinPick, parseTerminalRef, (id) => terminal.joinPick(id));
    this.onTerminal(TERMINAL_CHANNELS.resizePanes, parseTerminalResizePanes, ({ groupId, sizes }) => terminal.resizePanes(groupId, sizes));
    this.onTerminal(TERMINAL_CHANNELS.listWidth, parseTerminalListWidth, (rem) => terminal.setListWidth(rem));
    this.onTerminal(TERMINAL_CHANNELS.paste, parseTerminalPaste, (request) => terminal.paste(request));
    this.onTerminal(TERMINAL_CHANNELS.inputFocus, parseTerminalInputFocus, ({ id }) => terminal.setInputFocused(id));
    this.onTerminal(TERMINAL_CHANNELS.openLink, parseTerminalOpenLink, (request) => terminal.openLink(request));
    this.onTerminal(TERMINAL_CHANNELS.openWebLink, parseTerminalOpenWebLink, (request) => terminal.openWebLink(request));
    this.onTerminal(TERMINAL_CHANNELS.rename, parseTerminalRename, ({ id, name }) => terminal.rename(id, name));
    this.onTerminal(TERMINAL_CHANNELS.pickIcon, parseTerminalRef, (id) => terminal.pickIcon(id));
    this.onTerminal(TERMINAL_CHANNELS.pickColor, parseTerminalRef, (id) => terminal.pickColor(id));
    this.on(TERMINAL_CHANNELS.selectDefaultProfile, () => terminal.selectDefaultProfile());
    this.onTerminal(TERMINAL_CHANNELS.addToChat, parseTerminalAddToChat, (request) => terminal.addToChat(request));
    this.handle(TERMINAL_CHANNELS.resolveLinks, (raw) => {
      const request = parseTerminalResolveLinks(raw);
      if (!request) throw new Error('Malformed terminal link resolution from the shell');
      return terminal.resolveLinks(request);
    });
  }

  private handleScm(): void {
    const scm = this.actions.scm;
    this.handle(SCM_CHANNELS.getState, () => scm.state());
    this.handle(SCM_CHANNELS.select, (raw) => scm.select(raw));
    this.handle(SCM_CHANNELS.run, (raw) => scm.run(raw));
    this.handle(SCM_CHANNELS.commit, (raw) => scm.commit(raw));
    this.handle(SCM_CHANNELS.generateMessage, (raw) => scm.generateMessage(raw));
    this.handle(SCM_CHANNELS.fileDiff, (raw) => scm.fileDiff(raw));
    this.handle(SCM_CHANNELS.copy, (raw) => scm.copy(raw));
    this.handle(SCM_CHANNELS.commitInput, (raw) => scm.commitInput(raw));
    this.handle(SCM_CHANNELS.amend, (raw) => scm.amend(raw));
    this.handle(SCM_CHANNELS.artifacts, (raw) => scm.artifacts(raw));
    this.handle(SCM_CHANNELS.quickDiffBase, (raw) => scm.quickDiffBase(raw));
    this.handle(SCM_CHANNELS.blame, (raw) => scm.blame(raw));
    this.handle(SCM_CHANNELS.timeline, (raw) => scm.timeline(raw));
    this.handle(SCM_CHANNELS.history, (raw) => scm.history(raw));
    this.handle(SCM_CHANNELS.commitDetails, (raw) => scm.commitDetails(raw));
    this.handle(SCM_CHANNELS.mergeInputs, (raw) => scm.mergeInputs(raw));
    this.handle(SCM_CHANNELS.mergeFile, (raw) => scm.mergeFile(raw));
    this.handle(SCM_CHANNELS.resource, (raw) => scm.resource(raw));
  }

  private handleReview(): void {
    const review = this.actions.review;
    this.handle(REVIEW_CHANNELS.fileDiff, (raw) => review.fileDiff(raw));
    this.handle(REVIEW_CHANNELS.setScope, (raw) => review.setScope(raw));
    this.handle(REVIEW_CHANNELS.send, (raw) => review.send(raw));
    this.handle(REVIEW_CHANNELS.discard, (raw) => review.discard(raw));
    this.handle(REVIEW_CHANNELS.setDrafts, (raw) => review.setDrafts(raw));
  }

  private handlePorts(): void {
    const ports = this.actions.ports;
    this.handle(PORTS_CHANNELS.get, (raw) => ports.get(raw));
    this.handle(PORTS_CHANNELS.forward, (raw) => ports.forward(raw));
    this.handle(PORTS_CHANNELS.forwardDetected, (raw) => ports.forwardDetected(raw));
    this.handle(PORTS_CHANNELS.stop, (raw) => ports.stop(raw));
    this.handle(PORTS_CHANNELS.setLabel, (raw) => ports.setLabel(raw));
    this.handle(PORTS_CHANNELS.changeLocalPort, (raw) => ports.changeLocalPort(raw));
    this.handle(PORTS_CHANNELS.setOnDetect, (raw) => ports.setOnDetect(raw));
    this.handle(PORTS_CHANNELS.openInPane, (raw) => ports.openInPane(raw));
    this.handle(PORTS_CHANNELS.openInBrowser, (raw) => ports.openInBrowser(raw));
    this.handle(PORTS_CHANNELS.copyAddress, (raw) => ports.copyAddress(raw));
    this.handle(PORTS_CHANNELS.undoFallback, (raw) => ports.undoFallback(raw));
  }

  portsView(view: PortsView): void {
    this.send(PORTS_CHANNELS.state, view);
  }

  private handleForge(): void {
    const forge = this.actions.forge;
    this.handle(FORGE_CHANNELS.repoAccounts, (raw) => forge.repoAccounts(raw));
    this.handle(FORGE_CHANNELS.chooseAccount, (raw) => forge.chooseAccount(raw));
    this.handle(FORGE_CHANNELS.openAccounts, (raw) => forge.openAccounts(raw));
    this.handle(FORGE_CHANNELS.ciStatus, (raw) => forge.ciStatus(raw));
    this.handle(FORGE_CHANNELS.ciWatch, (raw) => forge.ciWatch(raw));
    this.handle(FORGE_CHANNELS.showPipeline, (raw) => forge.showPipeline(raw));
    this.handle(FORGE_CHANNELS.jobLogOpen, (raw) => forge.jobLogOpen(raw));
    this.handle(FORGE_CHANNELS.jobAction, (raw) => forge.jobAction(raw));
    this.handle(FORGE_CHANNELS.openOnServer, (raw) => forge.openOnServer(raw));
    this.handle(FORGE_CHANNELS.commitStatus, (raw) => forge.commitStatus(raw));
    this.handle(FORGE_CHANNELS.historyContext, (raw) => forge.historyContext(raw));
    this.handle(FORGE_CHANNELS.authorAvatars, (raw) => forge.authorAvatars(raw));
    this.handle(FORGE_CHANNELS.containingChange, (raw) => forge.containingChange(raw));
    this.handle(FORGE_CHANNELS.link, (raw) => forge.link(raw));
    this.handle(FORGE_CHANNELS.jobLog, (raw) => {
      const call = exactRecord(raw, ['tabId']);
      if (!call || typeof call['tabId'] !== 'string' || call['tabId'] === '' || call['tabId'].length > 256) throw new Error('Malformed job log call from the shell');
      return forge.jobLog(call['tabId']);
    });
    this.handle(FORGE_CHANNELS.jobLogRead, (raw) => {
      const call = exactRecord(raw, ['tabId']);
      if (!call || typeof call['tabId'] !== 'string' || call['tabId'] === '' || call['tabId'].length > 256) throw new Error('Malformed job log read from the shell');
      return forge.jobLogRead(call['tabId']);
    });
    this.on(FORGE_CHANNELS.jobLogVisible, (raw) => {
      const call = exactRecord(raw, ['tabId', 'visible']);
      if (!call || typeof call['tabId'] !== 'string' || call['tabId'] === '' || call['tabId'].length > 256 || typeof call['visible'] !== 'boolean') {
        this.log('[shell] ignored a malformed job log visibility from the shell');
        return;
      }
      forge.jobLogVisible(call['tabId'], call['visible']);
    });
    this.handle(FORGE_CHANNELS.jobLogAction, (raw) => {
      const call = exactRecord(raw, ['tabId', 'action']);
      const action = call?.['action'];
      if (!call || typeof call['tabId'] !== 'string' || call['tabId'] === '' || call['tabId'].length > 256 || !JOB_LOG_ACTIONS.some((known) => known === action)) throw new Error('Malformed job log action from the shell');
      return forge.jobLogAction(call['tabId'], action as JobLogAction);
    });
  }

  forgeChanged(changed: ForgeChanged): void {
    this.send(FORGE_CHANNELS.changed, changed);
  }

  forgeCiChanged(changed: CiChanged): void {
    this.send(FORGE_CHANNELS.ciChanged, changed);
  }

  jobLogUpdate(update: JobLogUpdate): void {
    this.send(FORGE_CHANNELS.jobLogUpdate, update);
  }

  scmView(view: ScmView): void {
    this.send(SCM_CHANNELS.view, view);
  }

  scmState(snapshot: ScmRepoSnapshot): void {
    this.send(SCM_CHANNELS.state, snapshot);
  }

  scmDecorations(decorations: ScmDecorations): void {
    this.send(SCM_CHANNELS.decorations, decorations);
  }

  scmSettings(settings: ScmSettings): void {
    this.send(SCM_CHANNELS.settings, settings);
  }

  scmSetInput(input: ScmSetInput): void {
    this.send(SCM_CHANNELS.setInput, input);
  }

  scmClone(state: ScmCloneState): void {
    this.send(SCM_CHANNELS.clone, state);
  }

  scmArtifactsChanged(changed: ScmArtifactsChanged): void {
    this.send(SCM_CHANNELS.artifactsChanged, changed);
  }

  // A user's action that puts keyboard focus in this page, so an open main still reads no longer takes it.
  private takeUserFocus(): void {
    this.actions.userFocused();
    this.window.webContents.focus();
  }

  // Palette Commit, a user's action: keyboard focus moves to the window's own page, whose commit box holds the draft.
  scmCommand(command: ScmShellCommand): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.takeUserFocus();
    this.send(SCM_CHANNELS.command, command);
  }

  // A malformed payload is dropped and logged, once per channel, since input and acks stream.
  private onTerminal<T>(channel: string, parse: (raw: unknown) => T | undefined, handler: (value: T) => void): void {
    let reported = false;
    this.on(channel, (raw) => {
      const value = parse(raw);
      if (value !== undefined) {
        handler(value);
        return;
      }
      if (!reported) this.log(`[shell] ignoring a malformed ${channel}`);
      reported = true;
    });
  }

  terminalState(state: TerminalState): void {
    this.send(TERMINAL_CHANNELS.state, state);
  }

  terminalData(data: TerminalData): void {
    this.send(TERMINAL_CHANNELS.data, data);
  }

  terminalScreen(screen: TerminalScreen): void {
    this.send(TERMINAL_CHANNELS.screen, screen);
  }

  // A user's action in main: keyboard focus moves to the window's own page, which focuses the terminal. The state goes first,
  // so the shell already shows the pane main just opened.
  focusTerminal(id: string): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.takeUserFocus();
    this.sendState();
    this.send(TERMINAL_CHANNELS.focus, { id });
  }

  // The palette's Rename..., a user's action: keyboard focus moves to the window's own page, which starts the inline rename.
  startTerminalRename(id: string): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.takeUserFocus();
    this.sendState();
    this.send(TERMINAL_CHANNELS.startRename, { id });
  }

  // The Edit menu's Paste while the terminal's xterm has keyboard focus: the shell answers with its bracketed paste mode.
  requestTerminalPaste(id: string): void {
    this.send(TERMINAL_CHANNELS.requestPaste, { id });
  }

  // A palette command on that terminal's buffer, a user's action: keyboard focus moves to the window's own page.
  runTerminalAction(id: string, action: TerminalAction): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.takeUserFocus();
    this.sendState();
    this.send(TERMINAL_CHANNELS.runAction, { id, action });
  }

  // A terminal link to a folder, a user's action: keyboard focus moves to the window's own page, whose Files section reveals it.
  // The sidebar shows first and the state goes before the reveal, so the shell's Files tree is no longer inert.
  revealInFiles(file: FileRef): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.actions.showSidebar();
    this.takeUserFocus();
    this.sendState();
    this.send(TERMINAL_CHANNELS.revealInFiles, { projectKey: file.projectKey, relativePath: file.relativePath });
  }

  searchResults(batch: SearchResultsBatch): void {
    this.send(SHELL_CHANNELS.searchResults, batch);
  }

  searchDone(done: SearchDone): void {
    this.send(SHELL_CHANNELS.searchDone, done);
  }

  searchFileUpdate(update: SearchFileUpdate): void {
    this.send(SHELL_CHANNELS.searchFileUpdate, update);
  }

  searchEditorHighlights(highlights: SearchEditorHighlights): void {
    this.send(SHELL_CHANNELS.searchEditorHighlights, highlights);
  }

  // A registry command for the Search view or a Search Editor, a user's action: keyboard focus moves to the window's own page.
  searchCommand(message: SearchCommandMessage): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.takeUserFocus();
    this.sendState();
    this.send(SHELL_CHANNELS.searchCommand, message);
  }

  // Find in Files and Replace in Files, a user's action: keyboard focus moves to the window's own page, which focuses the query.
  // The state goes first, so the shell already shows the sidebar main just opened.
  focusSearch(focus: SearchFocus): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.takeUserFocus();
    this.sendState();
    this.send(SHELL_CHANNELS.searchFocus, focus);
  }

  load(): void {
    this.loaded = false;
    this.loadFailed = false;
    this.projectKeysFrom = [];
    loadAppPage(this.window.webContents, SHELL_PAGE_URL).catch((err: unknown) => {
      this.log(`[shell] failed to load: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // After the page gave up crashing, at the user's request: a fresh crash budget and a new load.
  restart(): void {
    if (this.disposed) return;
    this.crashes = [];
    this.load();
  }

  // Coalesces bursts (an activity event per chat) into one snapshot per turn of the event loop.
  stateChanged(): void {
    if (this.stateScheduled || this.disposed) return;
    this.stateScheduled = setImmediate(() => {
      this.stateScheduled = undefined;
      this.sendState();
    });
  }

  // A change the page must hold before main answers the request that made it; it replaces a coalesced send still pending.
  sendStateNow(): void {
    clearImmediate(this.stateScheduled);
    this.stateScheduled = undefined;
    this.sendState();
  }

  sendTheme(theme: PanelTheme): void {
    this.theme = theme;
    this.send(SHELL_CHANNELS.theme, theme);
  }

  updateChanged(snapshot: UpdateSnapshot): void {
    this.send(SHELL_CHANNELS.updateState, snapshot);
  }

  chatsChanged(projectKey: string): void {
    this.send(SHELL_CHANNELS.chatsChanged, projectKey);
  }

  // main → shell editor and Files pushes; each is dropped while the page is not loaded, which refetches on load
  editorState(state: ShellEditorState): void {
    this.send(SHELL_CHANNELS.editorState, state);
  }

  documentChanged(documentId: string, content: ShellDocumentContent): void {
    this.send(SHELL_CHANNELS.editorDocumentChanged, { documentId, content });
  }

  editorCommand(command: EditorCommand): void {
    this.send(SHELL_CHANNELS.editorCommand, command);
  }

  // false: no loaded page to answer; format names the documents the shell formats first
  editorFlush(requestId: string, format: readonly string[]): boolean {
    if (!this.loaded || this.disposed) return false;
    this.send(SHELL_CHANNELS.editorFlush, { requestId, format: [...format] });
    return true;
  }

  // A user's open: keyboard focus moves to the window's own page, which focuses the tab's editor or the tab itself. The state
  // goes first, so the shell already shows the pane main just opened: focus() does nothing in a hidden one.
  focusEditorTab(tabId: string, ask?: number): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.window.webContents.focus();
    this.sendState();
    this.send(SHELL_CHANNELS.editorFocus, { tabId, ...(ask !== undefined ? { ask } : {}) } satisfies EditorFocus);
  }

  // The user asked for an open: the page judges its own keys and presses until that ask's focusEditorTab.
  editorFocusAsked(ask: number): void {
    this.send(SHELL_CHANNELS.editorFocusAsk, { ask });
  }

  revealEditorLine(tabId: string, line: number, range?: SearchRange): void {
    this.send(SHELL_CHANNELS.editorReveal, { tabId, line, ...(range ? { range } : {}) });
  }

  filesChanged(change: FilesChanged): void {
    this.send(SHELL_CHANNELS.filesChanged, change);
  }

  designReplayProgress(progress: DesignReplayProgress): void {
    this.send(SHELL_CHANNELS.designReplay, progress);
  }

  designPreviewClosed(tabId: string): void {
    this.send(SHELL_CHANNELS.designClosed, { tabId });
  }

  artifactGalleryChanged(tabId: string): void {
    this.send(SHELL_CHANNELS.artifactGalleryChanged, tabId);
  }

  filesTransferProgress(progress: FilesTransferProgress): void {
    this.send(SHELL_CHANNELS.filesTransferProgress, progress);
  }

  filesClipboardChanged(change: FilesClipboardChanged): void {
    this.send(SHELL_CHANNELS.filesClipboardChanged, change);
  }

  // The commit card's Try again: the shell reads the commit's CI again and updates the card.
  commitFlyoutRetry(target: CommitFlyoutTarget): void {
    this.send(SHELL_CHANNELS.commitFlyoutRetry, target);
  }

  // Keyboard focus left the commit card for this page, which focuses the history row or asks for the Tab past the history.
  commitFlyoutLeft(left: CommitFlyoutLeft): void {
    this.send(SHELL_CHANNELS.commitFlyoutLeft, left);
  }

  // Keyboard focus moves to the window's own page; the shell then focuses the part (the sidebar's current row, the active editor).
  focusPart(part: ShellFocusPart): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.window.webContents.focus();
    this.send(SHELL_CHANNELS.focusPart, part);
  }

  // A closing window destroys its page before the window, and reading a destroyed page's focus throws.
  get focused(): boolean {
    return !this.disposed && !this.window.isDestroyed() && !this.window.webContents.isDestroyed() && this.window.webContents.isFocused();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.appMenuGrant.clear();
    for (const channel of this.invokeChannels) ipcMain.removeHandler(channel);
    for (const [channel, handler] of this.sendHandlers) ipcMain.removeListener(channel, handler);
  }

  // After dispose no request is accepted, so this settles once the last one main was still answering has.
  async settled(): Promise<void> {
    await Promise.allSettled([...this.answering]);
  }

  private sendState(state: Omit<ShellState, 'revision'> = this.actions.state()): void {
    this.target()?.send(SHELL_CHANNELS.state, this.given(state));
  }

  private send(channel: string, payload: unknown): void {
    this.target()?.send(channel, payload);
  }

  // undefined while there is no loaded page
  private target(): WebContents | undefined {
    if (this.disposed || !this.loaded || this.window.isDestroyed()) return undefined;
    const contents = this.window.webContents;
    return contents.isDestroyed() || contents.isCrashed() ? undefined : contents;
  }

  private given(body: Omit<ShellState, 'revision'>): ShellState {
    const state: ShellState = { ...body, revision: ++this.revision };
    const keys = projectKeysOf(state);
    const last = this.projectKeysFrom.at(-1);
    if (!last || last.keys.size !== keys.size || [...keys].some((key) => !last.keys.has(key))) this.projectKeysFrom.push({ revision: state.revision, keys });
    return state;
  }

  // The project keys of the state with this revision the page was given; a revision it was never given is refused.
  private projectKeysAt(revision: unknown): ReadonlySet<string> {
    const at = typeof revision === 'number' && Number.isSafeInteger(revision) && revision <= this.revision
      ? this.projectKeysFrom.filter((entry) => entry.revision <= revision).at(-1)
      : undefined;
    if (!at) throw new Error('Malformed state revision from the shell');
    return at.keys;
  }

  // A key the page's state named that main's list no longer holds crossed the change: once the state without it is sent the
  // answer is null, which the page drops. A key the state never named, or one main still publishes and refuses, is refused.
  private async chatList(key: string, revision: unknown, list: (projectKey: string) => Promise<ShellChatList | undefined>): Promise<ShellChatList | null> {
    if (!this.projectKeysAt(revision).has(key)) throw new Error('Unknown project');
    const answer = await list(key);
    if (answer) return answer;
    const current = this.actions.state();
    if (projectKeysOf(current).has(key)) throw new Error('A published project is not in the project list');
    this.sendState(current);
    return null;
  }

  private id(value: unknown): string {
    if (!isShellId(value)) throw new Error('Malformed id from the shell');
    return value;
  }

  // Read at call time: the window's webContents is the only accepted sender, on the exact shell page, main frame.
  private accepts(event: IpcMainEvent | IpcMainInvokeEvent, channel: string): boolean {
    const accepted = !this.disposed && !this.window.isDestroyed() && isPanelSender(event, this.window.webContents, SHELL_PAGE_URL);
    if (!accepted) this.log(`[shell] rejected ${channel} from ${event.senderFrame ? loggableUrl(event.senderFrame.url) : 'a destroyed frame'} (webContents ${event.sender.id})`);
    return accepted;
  }

  private handle(channel: string, handler: (...args: unknown[]) => unknown): void {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (!this.accepts(event, channel)) throw new Error('Rejected');
      const answer = (async () => handler(...args))();
      this.answering.add(answer);
      try {
        return await answer;
      } catch (err) {
        this.log(`[shell] ${channel} failed: ${errorText(err)}`);
        // a quit closes the window before it stops core, so no page waits for this answer, and Electron would print it as main's error
        if (this.disposed || this.window.isDestroyed()) return undefined;
        throw err;
      } finally {
        this.answering.delete(answer);
      }
    });
    this.invokeChannels.push(channel);
  }

  private on(channel: string, handler: (...args: unknown[]) => void): void {
    const guarded = (event: IpcMainEvent, ...args: unknown[]): void => {
      if (this.accepts(event, channel)) handler(...args);
    };
    ipcMain.on(channel, guarded);
    this.sendHandlers.push([channel, guarded]);
  }
}
