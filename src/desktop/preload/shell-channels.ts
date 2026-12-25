// Shared by the shell preload, main and (as types only) the shell app; the shell never sees panel channels.

import type { ConnectFailure } from '../../shared/connect-failure';
import type { ExposedSecret } from '../../shared/exposed-secrets';
import type { CommitFlyoutClosed, CommitFlyoutLeft, CommitFlyoutMove, CommitFlyoutRequest, CommitFlyoutTarget, FolderRepairEvidence, FolderRepairQuarantine, NameCheck, OverlayAnswer, OverlayRect, OverlayRequest, WslDistroInfo } from './overlay-channels';
import type { NotificationBell } from './notifications';
import type { SettingsSectionId } from '../../shared/settings-sections';
import type { UpdateAction, UpdateSnapshot } from './updates';
import type { SettingsFileScope } from '../../shared/types/messages';
import type { AuthorityKind } from '../../shared/project-location';
import type { HostLatency, HostReconnect, HostRemoved } from '../../shared/host-connection';
import type { HostColor } from '../../shared/host-colors';
import type { TagColor } from '../../shared/tag-colors';
import type { HostUpdate } from '../../shared/host-update';
import type { ModalLayers } from '../../shared/damocles-bridge';
import type { JourneyStep, JourneyStepResult, TweaksDeclaration } from '../../shared/types/design';
import type { MarkupJsonInput } from '../../shared/design-markup';
import type { SearchFileKey, SearchFileResult, SearchQuery, SearchRange, SearchSortOrder } from '../../shared/text-search';
import type { DamoclesTerminalApi } from './terminal-channels';
import type { DamoclesScmApi, ScmChangesTab, ScmMergeInputsResult } from './scm-channels';
import type { ChatReviewTab, DamoclesReviewApi } from './review-channels';
import type { DamoclesPortsApi } from './ports-channels';
import type { DamoclesForgeShellApi } from './forge-channels';
import type { CiState } from '../../shared/forge/ci';
import type { KeepChangesState, ThemeProposalStrip } from '../../shared/themes/agent';
import type { ChatStatus } from '../../shared/types/session';
import type { ShellWallpaper } from '../../shared/themes/wallpapers';
import type { ShownCharacters } from '../../shared/themes/characters';
import type { RelocationStepName } from '../../core/project-relocation/types';
import type { LinkRefusal } from '../../platform/file-confinement';
import type { LocalizedText } from '../../shared/localized-text';
import type { PdfCommand, PdfPrintPermission, PdfRotation, PdfZoomMode } from '../../shared/file-viewer-api';
import type { ArtifactAccess, ArtifactAsk, ArtifactDeleteResult, ArtifactList, SessionArtifactsSummary } from '../../shared/types/artifacts';
import { MAX_ROOT_KEY_LENGTH, type FolderRoot } from './folder-root';
import type { PROJECTS_VIEWS, SEARCH_ACTIONS_POSITIONS, SEARCH_COLLAPSE_RESULTS, SEARCH_DEFAULT_VIEW_MODES, SEARCH_EDITOR_DOUBLE_CLICK, SEARCH_MODES } from '../local-services/desktop-configuration';

export type { SearchFileKey, SearchFileResult, SearchMatch, SearchPreview, SearchQuery, SearchRange, SearchSortOrder } from '../../shared/text-search';

export const SHELL_CHANNELS = {
  // renderer → main, invoke
  getState: 'damocles:shell:get-state',
  addProject: 'damocles:shell:add-project',
  removeProject: 'damocles:shell:remove-project',
  locateProject: 'damocles:shell:locate-project',
  retryRelocation: 'damocles:shell:retry-relocation',
  abandonRelocation: 'damocles:shell:abandon-relocation',
  projectLook: 'damocles:shell:project-look',
  selectProject: 'damocles:shell:select-project',
  grantTrust: 'damocles:shell:grant-trust',
  chatsList: 'damocles:shell:chats:list',
  chatsSearch: 'damocles:shell:chats:search',
  chatsSelect: 'damocles:shell:chats:select',
  chatsNew: 'damocles:shell:chats:new',
  // NewChatInWorktreeRequest → void: a new chat in a live chat worktree of the project; main checks the record
  chatsNewInWorktree: 'damocles:shell:chats:new-in-worktree',
  chatsRename: 'damocles:shell:chats:rename',
  chatsTag: 'damocles:shell:chats:tag',
  // { tag, color } → void: the color of every chat with the tag, written to user settings; the next state shows it
  chatsTagColor: 'damocles:shell:chats:tag-color',
  chatsDelete: 'damocles:shell:chats:delete',
  // { chatId, starred } → void: DamoclesShellApi.setStarred
  chatsStar: 'damocles:shell:chats:star',
  // StarredEdit → StarredEditResult: DamoclesShellApi.editStarred
  chatsEditStarred: 'damocles:shell:chats:edit-starred',
  overlayRequest: 'damocles:shell:overlay:request',
  // The Graph's commit card in the overlay's panel mode
  // CommitFlyoutRequest → CommitFlyoutClosed once the card closed; a card open in its place resolves replaced
  commitFlyout: 'damocles:shell:commit-flyout:open',
  // send, CommitFlyoutRequest: the open or waiting card's new content; dropped unless it is of that card's repository and commit
  commitFlyoutUpdate: 'damocles:shell:commit-flyout:update',
  // send, CommitFlyoutMove: the open or waiting card's anchor after a scroll or a resize; dropped as an update is
  commitFlyoutMove: 'damocles:shell:commit-flyout:move',
  // send, {}: the shell closes the card (cleared)
  commitFlyoutClose: 'damocles:shell:commit-flyout:close',
  // send, {}: Tab in the history; the overlay view takes keyboard focus for the open card
  commitFlyoutFocus: 'damocles:shell:commit-flyout:focus',
  // main → renderer, CommitFlyoutTarget: the card's Try again; the shell reads the commit's CI again and updates the card
  commitFlyoutRetry: 'damocles:shell:commit-flyout:retry',
  // main → renderer, CommitFlyoutLeft: keyboard focus left the card; main focused the shell page, which focuses the history
  // row (backward) or the first stop past the Graph pane in the dock's order on screen (forward)
  commitFlyoutLeft: 'damocles:shell:commit-flyout:left',
  appMenu: 'damocles:shell:window:app-menu',
  toggleTheme: 'damocles:shell:window:toggle-theme',
  // Restart Engine, from the title bar's engine pill
  restartEngine: 'damocles:shell:window:restart-engine',
  toggleSidebar: 'damocles:shell:window:toggle-sidebar',
  // shows a hidden sidebar and never hides it (Reveal in Files)
  showSidebar: 'damocles:shell:window:show-sidebar',
  // a WindowControl from the title bar's window buttons (Windows, Linux)
  windowControl: 'damocles:shell:window:control',
  // section?: a SettingsSectionId; opens the settings modal in the overlay
  openSettings: 'damocles:shell:window:open-settings',
  // { projectKey } → ChatsWorktreeOptions: the New menu's worktree options (D30, D63) for a project of the list
  chatsWorktreeOptions: 'damocles:shell:chats:worktree-options',
  // ShowFolderRequest: the Files chip's Show project folder and Show worktree (D31)
  showFolder: 'damocles:shell:show-folder',
  // WorktreeFinishRequest → void: a finish action (D33) from the Files chip or a chat row; main asks, runs and tells
  worktreeFinish: 'damocles:shell:worktree:finish',
  // the title-bar pill: UpdateSnapshot, and an UpdateAction main runs when its state offers it
  updateGet: 'damocles:shell:update:get',
  updateRun: 'damocles:shell:update:run',
  // Remote hosts; main refuses an unknown hostId
  // { hostId, name } → NameCheck through the host store's one validator
  hostsRename: 'damocles:shell:hosts:rename',
  // { hostId } → void: the host's folder browser in the Connect dialog, connecting it first (every "open another folder" entry)
  hostsOpenFolder: 'damocles:shell:hosts:open-folder',
  // { hostId } → void: the Connect dialog on the host's card with its name field open; no connection starts
  hostsRenameOnCard: 'damocles:shell:hosts:rename-on-card',
  // { hostId, anchor } → void: the host's card as a popover hung from the chip at anchor, under or above it; no connection starts
  hostsShowCard: 'damocles:shell:hosts:show-card',
  // {}: the Connect dialog on its host list
  connectOpen: 'damocles:shell:connect:open',
  // { hostId }: a failed or offline host connects again (the banner's and the offline placeholder's Reconnect)
  hostsReconnect: 'damocles:shell:hosts:reconnect',
  // { hostId }: the banner's "Sign in to <name>": the Connect dialog on that host's waiting prompt
  hostsSignIn: 'damocles:shell:hosts:sign-in',
  // {} or { hostId }: "Replace the keys on {count} hosts": the key-replacement dialog on every marked host main holds, or on one
  hostsReplaceKeys: 'damocles:shell:hosts:replace-keys',
  // { hostId }: the failure banner's Show log: the host's ssh output and daemon log as read-only tabs
  hostsShowLog: 'damocles:shell:hosts:show-log',
  // { hostId }: the update banner's "Switch when they finish": the old daemon exits once idle, then the host connects again; a
  // daemon listing control.shutdownWhenIdle.clients also waits for its other connected devices, which the frozen commands cannot list
  hostsSwitchWhenIdle: 'damocles:shell:hosts:switch-when-idle',
  // { hostId } → boolean: "Switch now" after main's confirmation listing the agents and terminals; false: the user cancelled it
  hostsSwitchNow: 'damocles:shell:hosts:switch-now',
  // project rail views and order; each resolves once main wrote it, and the next ShellState shows it
  // { view: ProjectsView }
  projectsSetView: 'damocles:shell:projects:set-view',
  // { group, collapsed }: group is a key of ShellState.projectGroups.order
  projectsSetGroupCollapsed: 'damocles:shell:projects:set-group-collapsed',
  // { order } → boolean: every shown project key in the new order; false, and nothing written, for any other list
  projectsReorder: 'damocles:shell:projects:reorder',
  // { groupOrder } → boolean: ShellState.projectGroups.order's keys in the new order; false for any other list
  projectsReorderGroups: 'damocles:shell:projects:reorder-groups',
  // OpenAsProjectRequest → OpenAsProjectResult: a folder in Files as its own project on the same authority
  projectsOpenAsProject: 'damocles:shell:projects:open-as-project',
  // {} → readonly WslDistroInfo[]: Reopen in WSL...'s distro pick; empty off Windows or without wsl.exe
  wslListDistros: 'damocles:shell:wsl:list-distros',
  // { projectKey, distro? } → ReopenInWslResult
  wslReopen: 'damocles:shell:wsl:reopen',
  // { projectKey }: the project's Reopen in WSL notice stays hidden, across restarts
  wslDismissNotice: 'damocles:shell:wsl:dismiss-notice',
  // { projectKey } → ReopenInContainerResult, once the container's attempt settled
  containersReopen: 'damocles:shell:containers:reopen',
  // { projectKey }: the Connect dialog opens on the container project's host card at its Rebuild Container confirmation
  containersRebuild: 'damocles:shell:containers:rebuild',
  // renderer → main, invoke boolean: the peek bar ends Peek at the window (false); the dock alone starts it
  themeDockPeek: 'damocles:shell:theme-dock:peek',
  // renderer → main, invoke {}: the safe-start banner's Use my theme
  useMyTheme: 'damocles:shell:themes:use-mine',
  // { action: PrivateHomeAction } -> void once the action ended, a confirmation the user cancelled included; its progress and
  // result come with ShellState.privateHome
  privateHome: 'damocles:shell:private-home',
  // renderer → main, invoke {}: the keep-changes banner's Keep and Revert, and the Show in window strip's Stop showing
  keepThemeChanges: 'damocles:shell:themes:keep',
  revertThemeChanges: 'damocles:shell:themes:revert',
  stopShowingProposal: 'damocles:shell:themes:stop-showing',
  // renderer → main, invoke { id }: the screenshot notice's Revoke ends the chat's screenshot grant; Dismiss closes the notice
  revokeScreenshotGrant: 'damocles:shell:themes:revoke-screenshot-grant',
  dismissScreenshotNotice: 'damocles:shell:themes:dismiss-screenshot-notice',
  holdScreenshotNotice: 'damocles:shell:themes:hold-screenshot-notice',
  // renderer → main, send
  contentBounds: 'damocles:shell:content-bounds',
  // ContentBounds | null: the theme editor dock's slot, where main places its view; null while the shell shows none
  themeDockBounds: 'damocles:shell:theme-dock:bounds',
  // ShellPageMotion: the page's document.visibilityState and prefers-reduced-motion, on load and on each change
  pageMotion: 'damocles:shell:page-motion',
  // string: the IANA zone Intl resolves in the page, which follows the OS, on load and when it changes
  timeZone: 'damocles:shell:time-zone',
  // number: the ShellState.themeRevision the page painted, with its theme, fonts, wallpapers and characters, two frames since
  themeApplied: 'damocles:shell:theme-applied',
  // (ShellSidebarLayout, ShellLayoutScope | null)
  sidebarLayout: 'damocles:shell:sidebar-layout',
  // ShellViewStateSave: one key of the per-project view state, DamoclesShellApi.saveViewState
  viewStateSave: 'damocles:shell:view-state-save',
  // { projectKey, order } → boolean: DamoclesShellApi.setWorktreeOrder
  chatsWorktreeOrder: 'damocles:shell:chats:worktree-order',
  // (ShellGridSizes, ShellLayoutScope | null)
  gridSizes: 'damocles:shell:grid-sizes',
  focusedPart: 'damocles:shell:focused-part',
  // main → renderer
  state: 'damocles:shell:state',
  // projectKey whose chat list changed; the shell refetches when it shows that project
  chatsChanged: 'damocles:shell:chats:changed',
  // F6 landed on the sidebar; the shell focuses the sidebar's current row
  focusPart: 'damocles:shell:focus-part',
  // main → renderer, PanelTheme; the preload applies it to the page itself
  theme: 'damocles:shell:theme',
  // main → renderer, UpdateSnapshot after each update state change
  updateState: 'damocles:shell:update:state',

  // Layout grid, renderer → main, invoke
  // { pane: GridPane, slot: GridSlot }: main applies moveGridPane and publishes the new layout in ShellState
  layoutMove: 'damocles:shell:layout:move',
  toggleEditor: 'damocles:shell:layout:toggle-editor',
  toggleTerminal: 'damocles:shell:layout:toggle-terminal',
  // { pane: GridPane }
  toggleMaximize: 'damocles:shell:layout:toggle-maximize',

  // Editor pane, renderer → main, invoke
  editorGetState: 'damocles:shell:editor:get-state',
  // { documentId } → ShellDocumentContent
  editorGetDocument: 'damocles:shell:editor:get-document',
  // EditorOpenRequest → EditorOpenResult; a user action: main activates the tab and the shell focuses it
  editorOpen: 'damocles:shell:editor:open',
  // EditorTabRequest
  editorTab: 'damocles:shell:editor:tab',
  // EditorMoveTabRequest → boolean: false, moving nothing, for an unknown tab, an index past the shown tabs or the tab's own
  editorMoveTab: 'damocles:shell:editor:move-tab',
  // EditorTextRequest → EditorSaveResult
  editorSave: 'damocles:shell:editor:save',
  editorSaveAs: 'damocles:shell:editor:save-as',
  // EditorFormatRequest → EditorFormatReply: format on save and Format Document (D29); main answers text or a verdict, never a path
  editorFormat: 'damocles:shell:editor:format',
  // EditorConflictRequest → EditorConflictResult; the shell flushes editor:edit first, main uses the text it holds
  editorConflict: 'damocles:shell:editor:conflict',
  // { tabId }: Mention this file in chat
  editorMention: 'damocles:shell:editor:mention',
  // { tabId } of an upload merge tab → ScmMergeInputsResult
  editorMergeInputs: 'damocles:shell:editor:merge-inputs',
  // { tabId } of an upload merge tab: Complete Merge; the shell flushes editor:edit first
  editorCompleteMerge: 'damocles:shell:editor:complete-merge',
  // { open: boolean }: main hides the chat view while the focus overlay is open
  editorFocusOverlay: 'damocles:shell:editor:focus-overlay',
  // EditorFocusPageRequest → boolean: keyboard focus into the active tab's page view (HTML preview, design preview, browser
  // page), asked while the shell holds focus; false, focus unchanged, while that view is not shown or the shell lost focus
  editorFocusPage: 'damocles:shell:editor:focus-page',
  // Editor pane, renderer → main, send
  // EditorEditReport, leading- and trailing-throttled by the shell (<= EDITOR_EDIT_THROTTLE_MS) and flushed before save,
  // conflict and flushed
  editorEdit: 'damocles:shell:editor:edit',
  // EditorSelectionReport, throttled; feeds the IDE context of the selected chat
  editorSelection: 'damocles:shell:editor:selection',
  // EditorBuiltinFormatFailure: Monaco's built-in formatter failed or ran past the budget; main logs it and tells the user
  editorFormatFailed: 'damocles:shell:editor:format-failed',
  // EditorOpenLink: a web link the user clicked in a tab; one a target's text holds opens through main's link checks and port forwarding
  editorOpenLink: 'damocles:shell:editor:open-link',
  // { requestId }: answers editor:flush once every pending editor:edit is sent
  editorFlushed: 'damocles:shell:editor:flushed',
  // Editor pane, main → renderer
  // ShellEditorState snapshot on every change; it never carries text
  editorState: 'damocles:shell:editor:state',
  // EditorDocumentChange: a clean-buffer reload, log growth or reverted text; applied as a model edit that keeps view state
  editorDocumentChanged: 'damocles:shell:editor:document-changed',
  // EditorCommand from a menu accelerator; the shell runs it on the active tab
  editorCommand: 'damocles:shell:editor:command',
  // EditorFlushRequest: quit, window close or a save in their prompts; the shell formats the named documents, sends its
  // pending edits, then editor:flushed
  editorFlush: 'damocles:shell:editor:flush',
  // { documentId }: main could not apply an editor:edit (a seq gap, a change outside its text, a malformed report); the shell
  // answers with an editor:edit carrying its whole buffer
  editorResync: 'damocles:shell:editor:resync',
  // { ask: number }: the user asked main for an open, which main now reads; the shell judges from here whether they moved on
  editorFocusAsk: 'damocles:shell:editor:focus-ask',
  // EditorFocus: main opened a tab the user asked for (Quick Open, a tool card); the shell focuses its editor
  editorFocus: 'damocles:shell:editor:focus',
  // EditorReveal: an open named a line; the shell scrolls the tab's editor to it and puts the caret there, focus unchanged
  editorReveal: 'damocles:shell:editor:reveal',

  // Browser tabs (D14): the selected chat's pages, renderer → main, invoke
  // BrowserActionRequest
  browserAction: 'damocles:shell:browser:action',
  // BrowserNavigateRequest → boolean: false when main refused the address, and nothing navigated
  browserNavigate: 'damocles:shell:browser:navigate',
  // Browser tabs, renderer → main, send
  // BrowserPageArea | null: the active browser tab's page area, which main covers with the page's view
  browserBounds: 'damocles:shell:browser:bounds',

  // Design preview tabs (PD-7, PD-33): the selected design chat's screens, renderer → main, invoke
  // DesignPreviewSet: the tab's width (persisted), state or provenance
  designSet: 'damocles:shell:design:set',
  // DesignPreviewActionRequest: a user's click on the toolbar or the tab menu
  designAction: 'damocles:shell:design:action',
  // tabId → DesignFreeze: the live view captured for markup, which turns markup on (the view hides until markupExit); refused while a tweak is applied
  designFreeze: 'damocles:shell:design:freeze',
  // tabId: markup on again over the capture the shell kept, with no new capture
  designMarkupEnter: 'damocles:shell:design:markupEnter',
  // tabId: markup off, so the view shows again
  designMarkupExit: 'damocles:shell:design:markupExit',
  // DesignMarkupSendRequest → DesignMarkupSent: the markup to the tab's design chat; once sent, markup is off
  designMarkupSend: 'damocles:shell:design:markupSend',
  // DesignTweakApplyRequest: one stop of a declared tweak applied to the tab's live view, replacing that property's earlier one
  designTweakApply: 'damocles:shell:design:tweakApply',
  // tabId: every applied tweak of the tab removed
  designTweakReset: 'damocles:shell:design:tweakReset',
  // DesignTweakKeepRequest: the tweak's value kept, sent to the tab's design chat as its own prompt
  designTweakKeep: 'damocles:shell:design:tweakKeep',
  // tabId → string | null: a reconnecting tab's last frame (ShellDesignPreview.lastFrameId names it), kept out of every publish
  designLastFrame: 'damocles:shell:design:lastFrame',
  // Design preview tabs, renderer → main, send
  // DesignPreviewArea | null: the active design tab's frame, which main covers with the design's view
  designBounds: 'damocles:shell:design:bounds',
  // Design preview tabs, main → renderer
  // DesignReplayProgress: a journey replay in a design tab's live view, after each change; the last one has done
  designReplay: 'damocles:shell:design:replay',
  // DesignPreviewClosed: a design tab closed for good (its close, its chat's close, the window's), never a chat switch
  designClosed: 'damocles:shell:design:closed',

  // Artifact tabs: the selected chat's artifact pages, renderer → main, invoke
  // ArtifactActionRequest: a user's click on the toolbar, the More menu or a status card
  artifactAction: 'damocles:shell:artifact:action',
  // tabId → string | null: a reconnecting tab's last frame (ShellArtifact.lastFrameId names it), kept out of every publish
  artifactLastFrame: 'damocles:shell:artifact:lastFrame',
  // Artifact tabs, renderer → main, send
  // ArtifactArea | null: the active artifact tab's page area, which main covers with the page's view
  artifactBounds: 'damocles:shell:artifact:bounds',
  // Gallery tabs: a project's artifacts, renderer → main, invoke; each call goes through the tab's host chat
  // tabId → ArtifactList | 'noChat' | 'updateServer'
  artifactGalleryList: 'damocles:shell:artifact:galleryList',
  // ArtifactGalleryRequest → string | undefined: thumbnail.jpg as a data: URL, the only image URL the shell CSP allows besides the app's
  artifactGalleryThumbnail: 'damocles:shell:artifact:galleryThumbnail',
  // ArtifactGalleryRequest: opens the artifact's tab beside the tab's host chat, which it shows
  artifactGalleryOpen: 'damocles:shell:artifact:galleryOpen',
  // ArtifactGalleryRequest: adds the artifact to the composer of the tab's host chat, which it shows
  artifactGalleryAttach: 'damocles:shell:artifact:galleryAttach',
  // ArtifactGalleryRequest → ArtifactDeleteResult, sent only after the user confirmed
  artifactGalleryDelete: 'damocles:shell:artifact:galleryDelete',
  // ArtifactGalleryRequest: the row's Export…, the export dialog then the Save dialog
  artifactGalleryExport: 'damocles:shell:artifact:galleryExport',
  // { tabId }: Import and "Import a bundle", the Open dialog then the import summary for the tab's host chat
  artifactGalleryImport: 'damocles:shell:artifact:galleryImport',
  // ArtifactGalleryImportFile: a bundle file dropped on the tab, whose path main checks again
  artifactGalleryImportFile: 'damocles:shell:artifact:galleryImportFile',
  // chatId → SessionArtifactsSummary | undefined: the chat's own artifacts, asked before its delete confirmation
  chatArtifacts: 'damocles:shell:artifact:chatArtifacts',
  // chatId of a design chat row with a finished version: its design's export dialog, then the Save dialog
  designExport: 'damocles:shell:design:export',
  // Gallery tabs, main → renderer
  // tabId whose project's artifacts changed; the shell refetches
  artifactGalleryChanged: 'damocles:shell:artifact:galleryChanged',

  // HTML preview tabs: a project's .html file in a view of its own, renderer → main, invoke
  // HtmlPreviewActionRequest: a user's click on the toolbar, the banner or the tab menu
  htmlPreviewAction: 'damocles:shell:html-preview:action',
  // HTML preview tabs, renderer → main, send
  // HtmlPreviewArea | null: the active HTML preview tab's page card, which main covers with the tab's view
  htmlPreviewBounds: 'damocles:shell:html-preview:bounds',

  // File viewer tabs: audio, video or a PDF in a view of its own, renderer → main, invoke
  // ViewerActionRequest: a user's click on a strip or state card
  viewerAction: 'damocles:shell:viewer:action',
  // File viewer tabs, renderer → main, send
  // ViewerArea | null: the active viewer tab's card, which main covers with the tab's view while its status is ready
  viewerBounds: 'damocles:shell:viewer:bounds',

  // Files, renderer → main, invoke
  // FilesListRequest → FilesListResult
  filesList: 'damocles:shell:files:list',
  // FilesCreateRequest → FilesMutationResult
  filesCreate: 'damocles:shell:files:create',
  // FilesRenameRequest → FilesMutationResult
  filesRename: 'damocles:shell:files:rename',
  // FileRefs → FilesDeleteManyResult; main asks once, then moves the entries to the OS trash
  filesDeleteMany: 'damocles:shell:files:delete-many',
  // { refs: FileRefs, relative: boolean }: one path per line
  filesCopyPath: 'damocles:shell:files:copy-path',
  // FileRef
  filesReveal: 'damocles:shell:files:reveal',
  // FileRefs: Mention in chat, in their order; the same resolver as a drop on the composer
  filesMention: 'damocles:shell:files:mention',
  // FilesCopyInRequest → FilesTransferStartResult: a user drop or paste of OS files; main checks each path
  filesCopyIn: 'damocles:shell:files:copy-in',
  // FileRef of a folder or '' → FilesTransferStartResult: "Copy files here...", main opens the OS picker
  filesPickCopyIn: 'damocles:shell:files:pick-copy-in',
  // FilesDropRowRequest → FilesTransferStartResult: Files rows dropped on a folder as one transfer; main asks before a move
  filesDropRow: 'damocles:shell:files:drop-row',
  // FilesClipboardSetRequest: Copy or Cut in Files, kept per window; no channel the page invokes names the clipboard, since
  // the page never runs the OS clipboard itself (shell-host.test.ts)
  filesClipboardSet: 'damocles:shell:files:hold-set',
  // {}: Escape on a cut row
  filesClipboardClear: 'damocles:shell:files:hold-clear',
  // FilesPasteRequest → FilesPasteResult: the window's Files clipboard
  filesPaste: 'damocles:shell:files:paste',
  // FileRefs → FilesTransferStartResult: Download... as one transfer, remote projects only
  filesDownload: 'damocles:shell:files:download',
  // FilesTransferCancelRequest
  filesTransferCancel: 'damocles:shell:files:transfer-cancel',
  // Files, renderer → main, send
  // FileRef of a folder the tree no longer shows expanded: main stops watching a link root no expanded folder reaches
  filesCollapsed: 'damocles:shell:files:collapsed',
  // Files, main → renderer
  // FilesChanged; the shell refetches only the expanded directories it names
  filesChanged: 'damocles:shell:files:changed',
  // FilesTransferProgress: on start, at most every FILES_TRANSFER_PROGRESS_MS while running, and once at its end state
  filesTransferProgress: 'damocles:shell:files:transfer-progress',
  // FilesClipboardChanged: after a set, a clear and a paste that consumed a cut
  filesClipboardChanged: 'damocles:shell:files:clipboard-changed',

  // { x, y, released }: the pointer of a pane drag the shell captured, forwarded to the overlay's open dropZones request
  dropZonesPointer: 'damocles:shell:drop-zones:pointer',

  // Quick Open: Ctrl+P's equivalent for the title-bar search box; main opens the overlay's quickOpen request
  quickOpen: 'damocles:shell:quick-open:open',
  // the editor context menu's Command Palette...: main opens the palette as Show All Commands does
  showCommands: 'damocles:shell:commands:show',

  // Search, renderer → main, invoke
  // SearchStartRequest → SearchStartResult; the shell sends its pending editor:edit first, so main searches current buffers
  searchStart: 'damocles:shell:search:start',
  // {}: Cancel Search; the view's run stops and its SearchDone says cancelled, the results sent so far stay
  searchCancel: 'damocles:shell:search:cancel',
  // {}: kills the running search and forgets its matches
  searchClear: 'damocles:shell:search:clear',
  // SearchDismissRequest: main keeps the dismissals for the run and answers with search:file-update
  searchDismiss: 'damocles:shell:search:dismiss',
  // SearchCopyRequest: Copy, Copy All; main writes VS Code's text to the clipboard
  searchCopy: 'damocles:shell:search:copy',
  // SearchConfirmReplaceRequest → boolean; Replace All's question, asked through the overlay dialog
  searchConfirmReplace: 'damocles:shell:search:confirm-replace',
  // SearchReplaceRequest → SearchReplaceResult; closed files only, the shell replaces open ones in their buffers
  searchReplace: 'damocles:shell:search:replace',
  // SearchPreviewRequest → SearchPreviewResult: opens, or reuses, the file's read-only replace preview diff tab
  searchPreview: 'damocles:shell:search:preview',
  // FileRef of a folder: Find in Folder..., routed by damocles.desktop.search.mode
  searchFindInFolder: 'damocles:shell:search:find-in-folder',
  // Search, main → renderer
  // SearchResultsBatch: each file in exactly one batch
  searchResults: 'damocles:shell:search:results',
  // SearchFileUpdate: a live re-search, a dismissal or a replace changed one file of the view's results
  searchFileUpdate: 'damocles:shell:search:file-update',
  // SearchDone; not sent for a search a newer one killed
  searchDone: 'damocles:shell:search:done',
  // SearchFocus from Find in Files, Replace in Files and Find in Folder, after main showed the sidebar
  searchFocus: 'damocles:shell:search:focus',
  // SearchCommandMessage: a registry command the Search view or a Search Editor tab carries out
  searchCommand: 'damocles:shell:search:command',

  // Search Editor, renderer → main, invoke
  // SearchEditorOpenRequest → { tabId }
  searchEditorOpenNew: 'damocles:shell:search-editor:open-new',
  // { documentId, config: SearchEditorConfig }
  searchEditorConfig: 'damocles:shell:search-editor:config',
  // { documentId }: runs the tab's config; the body and its highlights come back as pushes
  searchEditorRun: 'damocles:shell:search-editor:run',
  // SearchEditorOpenResultRequest → EditorOpenResult | notResult; main reads the body it holds, never a path from the shell
  searchEditorOpenResult: 'damocles:shell:search-editor:open-result',
  // Search Editor, main → renderer
  // SearchEditorHighlights
  searchEditorHighlights: 'damocles:shell:search-editor:highlights',
} as const;

// Bounds of the editor, Files and Quick Open channels; main refuses a payload outside them.
// Must stay equal to MAX_RELATIVE_PATH_LENGTH in src/shared/relative-path.ts.
export const MAX_RELATIVE_PATH_LENGTH = 4096;
// Match ids of one search:replace, search:preview, search:dismiss or search:copy, and files of one dismissal or copy.
export const MAX_SEARCH_PAYLOAD_MATCHES = 20_000;
// Replace All's confirmation counts.
export const MAX_REPLACE_OCCURRENCES = 1_000_000;
export const MAX_REPLACE_FILES = 100_000;
// A file or folder name in Files' create and rename.
export const MAX_FILE_NAME_LENGTH = 255;
// Characters of buffer text in one editor:edit or save; must stay equal to EDITOR_HARD_MAX_DOCUMENT_BYTES in src/shared/types/messages.ts.
export const MAX_EDITOR_TEXT_CHARS: number = 64 * 1024 * 1024;
export const MAX_EDITOR_LINE = 10_000_000;
// Past any tab index the editor strip can show; main refuses a move past its own tabs.
export const MAX_EDITOR_TAB_INDEX = 10_000;
// The shell sends editor:edit at most this often per document: each message costs main one copy of the whole text, so a
// burst of keystrokes goes as one batch of changes.
export const EDITOR_EDIT_THROTTLE_MS = 250;

// Bounds the shell may send; main clamps nothing, it rejects anything outside these.
// every id and key the shell names, a worktree's root key the longest of them
export const MAX_ID_LENGTH: number = MAX_ROOT_KEY_LENGTH;
export const MAX_SEARCH_LENGTH = 200;
export const MAX_CHAT_NAME_LENGTH = 200;
export const MAX_TAG_LENGTH = 50;
// Larger than any real display in CSS px; a coordinate or size outside [0, MAX_SHELL_COORDINATE] is malformed.
export const MAX_SHELL_COORDINATE = 100_000;
// AD7 layout minimums, CSS px.
export const MIN_SIDEBAR_WIDTH = 220;
export const isSidebarWidth = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= MIN_SIDEBAR_WIDTH && value <= MAX_SHELL_COORDINATE;
export const MIN_SECTION_SIZE = 60;
// A dock pane's bounds (4rem, 24rem), CSS px at the default root font and density like MIN_SECTION_SIZE.
export const MIN_PANE_SIZE = 64;
export const MAX_PANE_SIZE = 384;

// Prefix of the id of a loaded chat that has no session file yet; a stored chat's id is its sessionId.
export const NEW_CHAT_ID_PREFIX = 'new:';

export type ShellLocale = 'en' | 'el';
export type ShellPlatform = 'win32' | 'darwin' | 'linux';

export const WINDOW_CONTROLS = ['minimize', 'toggleMaximize', 'close'] as const;
export type WindowControl = (typeof WINDOW_CONTROLS)[number];
export type ShellWindowState = 'normal' | 'maximized' | 'fullScreen';

// How main reaches a project's authority; a local project is always connected.
export const PROJECT_CONNECTIONS = ['connecting', 'connected', 'failed', 'offline'] as const;
export type ProjectConnection = (typeof PROJECT_CONNECTIONS)[number];

export interface ShellProjectAuthority {
  // the authority key ('local', 'loopback', 'ssh+<hostId>'), which also keys the project's group
  readonly key: string;
  readonly kind: AuthorityKind;
  // the host store's id; absent for local and loopback projects
  readonly hostId?: string;
  // the host's name as the badge shows it
  readonly name: string;
  readonly color?: HostColor;
}

export interface ShellProject {
  readonly key: string;
  readonly name: string;
  // the folder as its authority names it
  readonly fsPath: string;
  readonly trusted: boolean;
  readonly authority: ShellProjectAuthority;
  // the OS the project's files are on
  readonly platform: ShellPlatform;
  readonly connection: ProjectConnection;
  // deleting a file can move it to the OS trash; false on remote targets, which delete permanently
  readonly trash: boolean;
  // the project's host is connected to a Damocles server too old to copy files: drop, paste and Download are off
  readonly transfersUnsupported?: true;
  // the project's branch from git's HEAD file (D42); undefined outside git
  readonly branch?: string;
  // a linked worktree opened as its own project (an adopted record): the name of the project holding its main worktree, or of
  // that worktree's folder while that project is not open
  readonly worktreeOf?: string;
  // loaded chats of this project by status
  readonly running: number;
  readonly waiting: number;
  // a local project at \\wsl.localhost\<distro>\... or \\wsl$\<distro>\...: the distro and the folder's Linux path
  readonly wsl?: { readonly distro: string; readonly path: string };
  // the project's Reopen in WSL notice was dismissed
  readonly wslNoticeDismissed?: true;
  // a local project outside WSL or an SSH one: the devcontainer configuration its folder holds, as last read
  readonly devcontainerConfig?: string;
  // a local project whose folder is gone (missing) or on a drive, share or distro that is not there or did not answer
  // (unavailable), or a remote one its connected host does not find (missing): its chats are not opened; absent while the
  // folder is there, and for a remote project while its host is not connected
  readonly presence?: 'missing' | 'unavailable';
  // a project's Locate: its move under way or paused, or why it was refused; absent otherwise
  readonly relocation?: ShellRelocation;
  // a remote project whose folder is not there, on a host whose Damocles server cannot move project folders: Locate is off
  readonly locateUnsupported?: true;
  // the project's own look on this computer: touches on top of the current theme, or a whole theme of its own
  readonly look?: 'touches' | 'full';
}

// Project look… from the project's menu: what was saved, for the status line under the project list; themeName names its own
// theme
export type ProjectLookResult =
  // missingTheme: the saved full theme is not installed or cannot show, so the built-in look of its kind shows
  | { readonly kind: 'saved'; readonly look: 'none' | 'touches' | 'full'; readonly themeName?: string; readonly missingTheme?: true }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly reason: string };

// reason: a coded refusal or step failure and its text in main's language. running: the step (RELOCATION_STEPS) and the
// chats moved of those to move; to: the folder its chats move to; paused: Retry runs it on, and Stop moving abandons it when
// its core can (abandonable); refused: preflight's answer, until the next Locate or the folder is back; notLocatable: a folder in a chat worktree, which
// stays where its record puts it, so Locate is not offered
export type ShellRelocation =
  | { readonly state: 'running'; readonly step: RelocationStepName; readonly done: number; readonly total: number; readonly reason?: ShellRelocationReason; readonly to: string }
  | { readonly state: 'paused'; readonly step: RelocationStepName; readonly done: number; readonly total: number; readonly reason: ShellRelocationReason; readonly to: string; readonly abandonable?: true }
  | { readonly state: 'refused'; readonly reason: ShellRelocationReason }
  | { readonly state: 'notLocatable'; readonly reason: ShellRelocationReason };

export interface ShellRelocationReason {
  readonly code: string;
  readonly text: string;
}

// A Locate… or Retry of a project that is not selected, refused or paused; each new one has a new id
export interface ShellRelocationNotice {
  readonly id: number;
  readonly projectKey: string;
  readonly name: string;
  readonly state: 'refused' | 'paused';
  readonly reason: ShellRelocationReason;
}

// notWindowsFolder: the project is neither a WSL UNC folder nor on a Windows drive; wslpathFailed: wslpath -u failed or
// answered something other than one absolute Linux path (message: its own text); unknownDistro: wsl.exe does not list it;
// connectFailed: the attempt on the distro's saved host failed; cancelled: the user cancelled it
export type ReopenInWslResult =
  | { readonly ok: true; readonly projectKey: string }
  | { readonly ok: false; readonly code: 'notWindowsFolder' | 'unknownDistro' }
  | { readonly ok: false; readonly code: 'cancelled' }
  | { readonly ok: false; readonly code: 'wslpathFailed'; readonly message: string }
  | { readonly ok: false; readonly code: 'connectFailed'; readonly hostId: string; readonly failure: ConnectFailure };

// noDevcontainerConfig: the folder has no .devcontainer/devcontainer.json or .devcontainer.json; notLocalOrSsh: the project is on
// another authority; connectFailed: the container attempt failed (message: its failure code); cancelled: the attempt was cancelled
export type ReopenInContainerFailureCode = 'noDevcontainerConfig' | 'notLocalOrSsh' | 'connectFailed' | 'cancelled';
export type ReopenInContainerResult =
  | { readonly ok: true; readonly projectKey: string }
  | { readonly ok: false; readonly code: ReopenInContainerFailureCode; readonly message?: string };

export interface ShellChat {
  // issued by main; the shell passes it back verbatim
  readonly id: string;
  // '' is a new conversation, which the shell labels itself
  readonly title: string;
  // epoch ms of the last activity, for the Today / Yesterday / Earlier groups
  readonly timestamp: number;
  readonly tag?: string;
  // name: the label core's model lists give it; absent from a core that predates it
  readonly model?: { readonly provider: string; readonly id: string; readonly name?: string };
  readonly status: ChatStatus;
  readonly loaded: boolean;
  // a chat that opted into a worktree or owns one (D30, D61, AD12 Listing)
  readonly worktree?: ShellChatWorktree;
  // the chat's worktree is gone: it opens as read-only history (slice 12a rule 18)
  readonly readOnly: boolean;
  // what the row's menu, buttons and keys offer besides Open; main refuses the others for this chat
  readonly actions: readonly ShellChatAction[];
  // a design chat, with the id of its parent chat as this list issues it (a forked one has none), under which the list nests it;
  // superseded: a rewind moved its design to another chat, so it is read-only (D70)
  readonly design?: { readonly parentId?: string; readonly finishedVersion?: number; readonly superseded?: boolean };
  // the ShellWorktreeGroup.key the chat lists under; absent: the Project folder group (no worktree, or its worktree was deleted)
  readonly groupKey?: string;
  // main keeps a composer draft for the chat
  readonly draft?: true;
  // a new chat's draft's first non-empty line, escaped (visibleText) and cut at MAX_CHAT_TITLE_CHARS
  readonly draftTitle?: string;
  // a loaded chat holds more than its draft that a close loses (not idleAndEmpty): a run, a conversation, a first prompt held
  // for its worktree, messages held while its host is away, or composer changes too large for its draft
  readonly holds?: true;
}

export type ShellChatAction = 'star' | 'rename' | 'tag' | 'delete';

// pending: a chat opted in and nothing is created yet; live: the worktree exists; inProjectFolder: it exists and every chat
// of it was handed back to the project folder
export type ShellWorktreeGroupStatus = 'pending' | 'live' | 'inProjectFolder';

export interface ShellGroupCounts {
  // chats waiting on the user / running, over all the group's chats, search or not
  readonly needsYou: number;
  readonly running: number;
}

// A chat worktree of the project as the Chats list groups it; main publishes every one, chats or not.
export interface ShellWorktreeGroup {
  // the worktreeId for live and inProjectFolder; `pending:{chatId}` for a pending one
  readonly key: string;
  // absent while pending
  readonly worktreeId?: string;
  // pending: the Start from branch
  readonly branch: string;
  readonly status: ShellWorktreeGroupStatus;
  // pending: the base ("new from {base}"); else the project folder's branch, absent while detached
  readonly baseBranch?: string;
  // live and inProjectFolder only, and absent while the project's host has no connection
  readonly finish?: WorktreeFinishState;
  // as ShellChatWorktree.newChatIn
  readonly newChatIn?: NewChatInWorktreeRequest;
  // epoch ms: the worktree's creation, or the pending chat's timestamp
  readonly createdAt: number;
  readonly counts: ShellGroupCounts;
  // live only, and absent while the project's host has no connection
  readonly merged?: WorktreeMerged;
}

/** How a chat worktree's branch landed in the branch checked out in its project folder (main's merged-state.ts). */
export interface WorktreeMerged {
  readonly into: string;
  readonly via: 'merge' | 'pullRequest' | 'squash' | 'rebase';
  // via pullRequest: the merged pull request (GitHub) or merge request (GitLab)
  readonly change?: { readonly kind: 'pullRequest' | 'mergeRequest'; readonly number: number };
}

// The Project folder group's key, among a project's folded groups
export const PROJECT_GROUP_KEY = 'project';
export const PENDING_GROUP_KEY_PREFIX = 'pending:';

// pending: opted in, nothing created yet, branch is the Start from branch; live: it works in its worktree; inProjectFolder:
// handed back to the project folder and still owning the worktree; deleted: the worktree is gone ("Worktree deleted").
export type ShellChatWorktreeStatus = 'pending' | 'live' | 'inProjectFolder' | 'deleted';

export interface ShellChatWorktree {
  // absent while pending
  readonly worktreeId?: string;
  readonly branch: string;
  readonly status: ShellChatWorktreeStatus;
  // the name of the worktree project the chat was listed under before its folder went ("Worktree deleted · {project}")
  readonly fromProject?: string;
  // live and inProjectFolder only: the branch checked out in the project folder ("Merge into {branch}"), absent while detached
  readonly baseBranch?: string;
  // live and inProjectFolder only
  readonly finish?: WorktreeFinishState;
  // live, its project open and trusted, and no finish action running on it: the row's "New chat in this worktree" passes it
  // to newChatInWorktree
  readonly newChatIn?: NewChatInWorktreeRequest;
}

// What the finish actions (D33) need to be enabled; main checks again when one runs.
export interface WorktreeFinishState {
  // a chat using the worktree runs, waits on the user, or has subagents or a team working; browser pages never count
  readonly busy: boolean;
  // the repository has a remote, which Push branch needs
  readonly hasRemote: boolean;
  // the project folder's HEAD is detached, which disables Merge
  readonly detachedTarget: boolean;
}

export const WORKTREE_FINISH_ACTIONS = ['apply', 'merge', 'update', 'push', 'delete'] as const;
export type WorktreeFinishAction = (typeof WORKTREE_FINISH_ACTIONS)[number];

export interface WorktreeFinishRequest {
  readonly projectKey: string;
  readonly worktreeId: string;
  readonly action: WorktreeFinishAction;
}

export interface ShowFolderRequest {
  readonly projectKey: string;
  readonly show: 'project' | 'worktree';
}

// The folder the views show for one project (D31): the selected chat's working folder, or the project folder after Show
// project folder. rootKey is the key Files, Search, the editor, terminals and the source control views name it by.
export interface ShownFolder {
  readonly projectKey: string;
  readonly root: FolderRoot;
  readonly rootKey: string;
  readonly fsPath: string;
  // the project's chat whose worktree this is, shown or not (present whenever canShowWorktree)
  readonly worktree?: ShownWorktree;
  // the project's selected chat works in a worktree, so the chip offers Show worktree while the project folder shows
  readonly canShowWorktree: boolean;
}

export interface ShownWorktree {
  readonly worktreeId: string;
  // the chat that selected it
  readonly chatId: string;
  readonly branch: string;
  // the branch checked out in the project folder ("Merge into {branch}", "{n} behind {branch}"); absent while detached
  readonly baseBranch?: string;
  readonly behind: number;
  readonly targetRewritten: boolean;
  // where the chat works now
  readonly place: 'worktree' | 'project';
  readonly finish: WorktreeFinishState;
  // as ShellChatWorktree.newChatIn: present while New chat in this worktree is available
  readonly newChatIn?: NewChatInWorktreeRequest;
}

export interface ChatsWorktreeBranch {
  // a full refname: refs/heads/... or refs/remotes/..., or HEAD on a detached HEAD
  readonly ref: string;
  readonly name: string;
  readonly current: boolean;
  readonly remote: boolean;
  // a remote branch's commits its local branch lacks ("{n} newer")
  readonly newer?: number;
}

export type ChatsWorktreeOptions =
  | { readonly available: false; readonly reason: 'notGit' | 'noCommits' | 'untrusted' }
  | {
      readonly available: true;
      readonly currentBranch: string | null;
      readonly branches: readonly ChatsWorktreeBranch[];
      // tracked changes and untracked files that are not ignored in the project folder
      readonly uncommittedCount: number;
      readonly projectName: string;
      // damocles.desktop.git.branchPrefix, or "damocles/" when unset (D63)
      readonly branchPrefix: string;
    };

// The New menu's "Continue in a worktree" rows before "All worktrees…"; the list itself comes apart from the options, since
// measuring each worktree's changes takes git work the toggle must not wait for.
export const MAX_CONTINUE_WORKTREES = 5;

// A live chat worktree the New menu offers to continue in.
export interface ChatsContinueWorktree {
  readonly worktreeId: string;
  // the full branch name
  readonly branch: string;
  // the project's chats whose latest worktree entry names it, loaded or not
  readonly chatCount: number;
  // lines added and removed in the worktree against its baseCommit, uncommitted work included
  readonly added: number;
  readonly removed: number;
  // commits the project folder's branch has that the worktree lacks
  readonly behind: number;
  // the branch checked out in the project folder; absent while detached
  readonly baseBranch?: string;
  // epoch ms of the latest activity of its chats, the worktree's creation when none has any
  readonly lastActivity: number;
}

export interface NewChatInWorktreeRequest {
  readonly projectKey: string;
  readonly worktreeId: string;
}

// The New menu's worktree choice; startRef is one of the options' refs.
export interface NewChatWorktree {
  readonly startRef: string;
  readonly bringChanges: boolean;
}

export interface ShellChatList {
  readonly projectKey: string;
  // newest first
  readonly chats: readonly ShellChat[];
  // every tag used in the project, sorted
  readonly tags: readonly string[];
  // every chat worktree group of the project, chats or not; deleted worktrees are not groups
  readonly worktrees: readonly ShellWorktreeGroup[];
  // "Project folder · {branch}": branch absent while detached or not git
  readonly projectFolder: { readonly branch?: string; readonly counts: ShellGroupCounts };
}

export type SelectChatResult = { readonly ok: true } | { readonly ok: false; readonly reason: 'leased' | 'missing' };
// focus false: the chat shows and keyboard focus stays where it is
export interface SelectChatOptions {
  readonly focus: boolean;
}
export type ChatMutationResult = { readonly ok: true } | { readonly ok: false; readonly reason: 'leased' | 'missing' | 'failed' };

// The stacked sections a theme's arrangement and a version 2 layout file name, in their default order; sidebar-dock.ts maps
// the tools among them onto the dock.
export const SIDEBAR_SECTIONS = ['projects', 'chats', 'files', 'scm', 'graph', 'repos', 'search'] as const;
export type SidebarSectionId = (typeof SIDEBAR_SECTIONS)[number];

// A stacked section of a version 2 layout file.
export interface ShellSectionLayout {
  readonly collapsed: boolean;
  // CSS px, >= MIN_SECTION_SIZE
  readonly size: number;
}

// The tools dock's tabs in their default order.
export const TOOL_IDS = ['files', 'scm', 'graph', 'repos', 'search', 'ports'] as const;
export type ToolId = (typeof TOOL_IDS)[number];

export interface ShellDockSplit {
  readonly tool: ToolId;
  // CSS px, in [MIN_PANE_SIZE, MAX_PANE_SIZE]
  readonly size: number;
}

// Ports shows only for a remote project; that availability is not stored, the shell passes it to sidebar-dock.ts.
export interface ShellDockLayout {
  // a permutation of TOOL_IDS
  readonly order: readonly ToolId[];
  // global, not per project; never hidden; kept while folded
  readonly open: ToolId;
  readonly folded: boolean;
  // top to bottom under the open pane; unique, never the open tool, never hidden
  readonly splits: readonly ShellDockSplit[];
  // unique; never every tool but Ports, so a project of any kind shows a tab
  readonly hidden: readonly ToolId[];
  // CSS px, the dock's body below its tab strip, in [MIN_PANE_SIZE, MAX_SHELL_COORDINATE]; the open pane takes what the splits leave
  readonly height: number;
}

export const DEFAULT_DOCK_LAYOUT: ShellDockLayout = { order: TOOL_IDS, open: 'files', folded: false, splits: [], hidden: [], height: 320 };

export const GRID_PANES = ['chat', 'editor', 'terminal'] as const;
export type GridPane = (typeof GRID_PANES)[number];
export const GRID_SLOTS = ['main', 'side', 'bottom'] as const;
export type GridSlot = (typeof GRID_SLOTS)[number];

export interface ShellGridLayout {
  // a permutation: each pane in exactly one slot
  readonly slots: { readonly main: GridPane; readonly side: GridPane; readonly bottom: GridPane };
  // chat is always shown
  readonly visible: { readonly editor: boolean; readonly terminal: boolean };
  // CSS px at the current zoom, like sidebarWidth; the clamps live in the shell's layout-model.ts, main only range-checks
  readonly sideWidth: number;
  readonly bottomHeight: number;
  // the pane that fills the grid; null = none
  readonly maximized: GridPane | null;
}

export const DEFAULT_GRID_LAYOUT: ShellGridLayout = {
  slots: { main: 'chat', side: 'editor', bottom: 'terminal' },
  visible: { editor: true, terminal: false },
  sideWidth: 520,
  bottomHeight: 230,
  maximized: null,
};

function slotOf(grid: ShellGridLayout, pane: GridPane): GridSlot {
  return GRID_SLOTS.find((slot) => grid.slots[slot] === pane)!;
}

/**
 * The one swap rule, used by main and the shell: pane goes to slot, the pane there takes pane's old slot, and the moved pane
 * shows. A maximized pane stays maximized only while it keeps its slot.
 */
export function moveGridPane(grid: ShellGridLayout, pane: GridPane, slot: GridSlot): ShellGridLayout {
  const from = slotOf(grid, pane);
  const displaced = grid.slots[slot];
  const slots = { ...grid.slots, [from]: displaced, [slot]: pane };
  const visible = pane === 'chat' ? grid.visible : { ...grid.visible, [pane]: true };
  const maximized = grid.maximized === pane || grid.maximized === displaced ? (from === slot ? grid.maximized : null) : grid.maximized;
  return { ...grid, slots, visible, maximized };
}

/** Shows or hides the editor or terminal; hiding the maximized pane restores the grid. */
export function toggleGridPane(grid: ShellGridLayout, pane: 'editor' | 'terminal'): ShellGridLayout {
  const shown = !grid.visible[pane];
  return { ...grid, visible: { ...grid.visible, [pane]: shown }, maximized: !shown && grid.maximized === pane ? null : grid.maximized };
}

/** Maximizes pane (showing it), or restores the grid when pane is the maximized one. */
export function toggleGridMaximize(grid: ShellGridLayout, pane: GridPane): ShellGridLayout {
  if (grid.maximized === pane) return { ...grid, maximized: null };
  const visible = pane === 'chat' ? grid.visible : { ...grid.visible, [pane]: true };
  return { ...grid, visible, maximized: pane };
}

// The inputs' history, oldest first, each at most MAX_SEARCH_HISTORY entries bounded like its input (VS Code's SearchHistoryService).
export interface SearchHistory {
  readonly query: readonly string[];
  readonly replace: readonly string[];
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

export const EMPTY_SEARCH_HISTORY: SearchHistory = { query: [], replace: [], include: [], exclude: [] };

export type SearchViewMode = (typeof SEARCH_DEFAULT_VIEW_MODES)[number];

// The Search section's query, toggles and history for one project, restored with the layout; never its results or replace text.
export interface SearchViewState {
  readonly pattern: string;
  readonly isRegex: boolean;
  readonly matchCase: boolean;
  readonly wholeWord: boolean;
  readonly useExcludeSettingsAndIgnoreFiles: boolean;
  readonly replaceOpen: boolean;
  readonly include: string;
  readonly exclude: string;
  readonly onlyOpenEditors: boolean;
  readonly preserveCase: boolean;
  // Toggle Search Details
  readonly detailsOpen: boolean;
  readonly viewMode: SearchViewMode;
  readonly history: SearchHistory;
  // the Replace input's text while the Replace row shows, else empty (VS Code's query.replaceText)
  readonly replaceText: string;
}

// Projects whose Search view state the layout keeps.
export const MAX_SEARCH_VIEW_STATES = 100;

export interface ShellLayout {
  readonly sidebarVisible: boolean;
  // CSS px, >= MIN_SIDEBAR_WIDTH
  readonly sidebarWidth: number;
  readonly dock: ShellDockLayout;
  readonly grid: ShellGridLayout;
  // Source control's View & Sort, global as in VS Code
  readonly scm: ScmViewOptions;
  // the Chats list's grouping, global; its folded groups are view state (ShellViewState.folded)
  readonly chatGrouping: ShellChatGrouping;
}

export const CHAT_GROUPINGS = ['worktree', 'date'] as const;
export type ShellChatGrouping = (typeof CHAT_GROUPINGS)[number];
// Projects whose folded groups the layout keeps, and folded groups per project; a key or group key is at most MAX_ID_LENGTH.
export const MAX_CHAT_VIEW_PROJECTS = 200;
export const MAX_FOLDED_GROUPS = 200;

/**
 * The Chats list's folded groups by project key (ShellWorktreeGroup.key or PROJECT_GROUP_KEY) within the layout's bounds,
 * newest last: keys that are empty or too long and projects with no folded group are left out, each project keeps its newest
 * groups, and the newest projects are kept.
 */
export function boundFoldedGroups(folded: { readonly [projectKey: string]: readonly string[] }): Record<string, string[]> {
  const fits = (key: string): boolean => key.length > 0 && key.length <= MAX_ID_LENGTH;
  const kept = Object.entries(folded)
    .filter(([projectKey]) => fits(projectKey))
    .map(([projectKey, groups]): [string, string[]] => [projectKey, [...new Set(groups.filter(fits))].slice(-MAX_FOLDED_GROUPS)])
    .filter(([, groups]) => groups.length > 0)
    .slice(-MAX_CHAT_VIEW_PROJECTS);
  // fromEntries defines each key, so a "__proto__" project key stays an entry and never sets the prototype
  return Object.fromEntries(kept);
}

// A Graph ref choice: Auto, All, or 1..MAX_GRAPH_CHOICE_REFS full refnames under refs/heads/, refs/remotes/ or refs/tags/
// (MAX_SCM_HISTORY_REFS in scm-channels.ts must equal it).
export type GraphRefChoice = 'auto' | 'all' | readonly string[];
export const MAX_GRAPH_CHOICE_REFS = 50;
export const MAX_GRAPH_CHOICES = 100;
// A repository root key's characters, and a refname's (MAX_SCM_REF_LENGTH in scm-channels.ts).
export const MAX_GRAPH_ROOT_LENGTH = 4096;
export const MAX_GRAPH_REF_LENGTH = 1024;

/** The Graph's ref choices within the layout's bounds, newest last: the newest MAX_GRAPH_CHOICES repositories. */
export function boundGraphChoices(choices: { readonly [repositoryRoot: string]: GraphRefChoice }): Record<string, GraphRefChoice> {
  return Object.fromEntries(Object.entries(choices).slice(-MAX_GRAPH_CHOICES));
}

// Expanded Repositories rows the layout keeps per project, the length of one row id, the projects it keeps them for, and the
// characters of every project key and row id together.
export const MAX_EXPANDED_REPOSITORY_ROWS = 500;
export const MAX_REPOSITORY_ROW_ID_LENGTH = 2048;
export const MAX_REPOSITORY_VIEW_STATES = 100;
export const MAX_REPOSITORY_VIEW_CHARS = 262_144;

/**
 * The Repositories expanded rows within the layout's bounds, newest last: ids that are empty or too long are left out, each
 * project keeps its newest rows, and the newest projects are kept while their keys and ids fit the character budget (the
 * newest one at least partly).
 */
export function boundRepositoryViewStates(states: { readonly [projectKey: string]: readonly string[] }): Record<string, string[]> {
  const kept: Array<[string, string[]]> = [];
  let room = MAX_REPOSITORY_VIEW_CHARS;
  for (const [key, rows] of Object.entries(states).reverse()) {
    if (kept.length === MAX_REPOSITORY_VIEW_STATES || key.length > room) break;
    room -= key.length;
    const ids = rows.filter((id) => id.length > 0 && id.length <= MAX_REPOSITORY_ROW_ID_LENGTH).slice(-MAX_EXPANDED_REPOSITORY_ROWS);
    let first = ids.length;
    while (first > 0 && ids[first - 1]!.length <= room) room -= ids[--first]!.length;
    kept.push([key, ids.slice(first)]);
    if (first > 0) break;
  }
  return Object.fromEntries(kept.reverse());
}

// Files' place in one root: its expanded folders, parents before children, its focused row and its scroll in rows, so a
// text size change keeps the same rows in view.
export interface FilesViewState {
  readonly expanded: readonly string[];
  readonly focused?: string;
  readonly scrollRows: number;
}

// Roots whose Files state the layout keeps, expanded folders per root, and the characters of every root key and path together.
export const MAX_FILES_VIEW_STATES = 100;
export const MAX_EXPANDED_FOLDERS = 500;
export const MAX_FILES_VIEW_CHARS = 262_144;

/**
 * The Files states within the layout's bounds, newest last: each root keeps its first (shallowest) expanded folders, and the
 * newest roots are kept while their keys, focused rows and folders fit the character budget (the newest one at least partly).
 */
export function boundFilesViewStates(states: { readonly [rootKey: string]: FilesViewState }): Record<string, FilesViewState> {
  const kept: Array<[string, FilesViewState]> = [];
  let room = MAX_FILES_VIEW_CHARS;
  for (const [key, state] of Object.entries(states).reverse()) {
    const own = key.length + (state.focused?.length ?? 0);
    if (kept.length === MAX_FILES_VIEW_STATES || own > room) break;
    room -= own;
    const folders = state.expanded.slice(0, MAX_EXPANDED_FOLDERS);
    let fit = 0;
    while (fit < folders.length && folders[fit]!.length <= room) room -= folders[fit++]!.length;
    kept.push([key, { ...state, expanded: folders.slice(0, fit) }]);
    if (fit < folders.length) break;
  }
  // fromEntries defines each key, so a "__proto__" root key stays an entry and never sets the prototype
  return Object.fromEntries(kept.reverse());
}

/**
 * One key of the per-project view state, which main alone keeps (docs/invariants.md "Main applies the bounds of the shell's
 * slots"). `revision` is the one ShellViewState last gave that key, 0 for a key it never listed; main refuses a save below
 * the key's current revision.
 */
export type ShellViewStateSave =
  // key: a root key (folder-root.ts)
  | { readonly kind: 'files'; readonly key: string; readonly revision: number; readonly state: FilesViewState }
  // key: a project key
  | { readonly kind: 'search'; readonly key: string; readonly revision: number; readonly state: SearchViewState }
  | { readonly kind: 'repositories'; readonly key: string; readonly revision: number; readonly rows: readonly string[] }
  | { readonly kind: 'folded'; readonly key: string; readonly revision: number; readonly groups: readonly string[] }
  // key: a repository root path
  | { readonly kind: 'graph'; readonly key: string; readonly revision: number; readonly choice: GraphRefChoice };

export const VIEW_STATE_KINDS = ['files', 'search', 'repositories', 'folded', 'graph'] as const;
export type ViewStateKind = (typeof VIEW_STATE_KINDS)[number];

/**
 * The saved view state of what the window shows, each part with its key and that key's revision; a part is null while
 * nothing is selected for it, and its state null while nothing is saved under its key.
 */
export interface ShellViewState {
  // the shown folder's root key (ShownFolder.rootKey), else the selected project's key
  readonly files: { readonly key: string; readonly revision: number; readonly state: FilesViewState | null } | null;
  // the selected project's
  readonly search: { readonly key: string; readonly revision: number; readonly state: SearchViewState | null } | null;
  readonly repositories: { readonly key: string; readonly revision: number; readonly rows: readonly string[] | null } | null;
  readonly folded: { readonly key: string; readonly revision: number; readonly groups: readonly string[] | null } | null;
  // repository roots in the selected project's folder or its live chat worktrees' with a saved choice or a nonzero
  // revision; a root not listed has revision 0 and no choice
  readonly graph: readonly { readonly key: string; readonly revision: number; readonly choice: GraphRefChoice | null }[];
}

export const SCM_VIEW_MODES = ['list', 'tree'] as const;
export const SCM_SORT_KEYS = ['name', 'path', 'status'] as const;
export interface ScmViewOptions {
  readonly viewMode: (typeof SCM_VIEW_MODES)[number];
  readonly sortKey: (typeof SCM_SORT_KEYS)[number];
}

// The parts of the layout the shell writes, each reported by its owner alone; main owns the rest.
export type ShellSidebarLayout = Pick<ShellLayout, 'sidebarWidth' | 'dock' | 'scm' | 'chatGrouping'>;
export type ShellGridSizes = Pick<ShellGridLayout, 'sideWidth' | 'bottomHeight'>;
// The selection a layout report was made under (ShellState.selected), so main saves a late report as that chat's layout.
export interface ShellLayoutScope {
  readonly projectKey: string;
  readonly chatId: string;
}

// keepChanges: the keep-changes banner, in the cycle only while it counts
export type ShellFocusPart = 'sidebar' | 'editor' | 'terminal' | 'keepChanges';
export const SHELL_FOCUS_PARTS: readonly ShellFocusPart[] = ['sidebar', 'editor', 'terminal', 'keepChanges'];

// Editor pane (main's editor-pane.ts relay). Ids are issued by main; the shell passes them back verbatim.
export type EditorTabKind = 'code' | 'diff' | 'markdownPreview' | 'image' | 'untitled' | 'settings' | 'log' | 'notDisplayed' | 'browser' | 'searchEditor' | 'changes' | 'review' | 'timeline' | 'merge' | 'designPreview' | 'terminal' | 'htmlPreview' | 'jobLog' | 'artifact' | 'artifactGallery' | 'media' | 'pdf';
export type EditorReadOnlyReason = 'encoding' | 'log' | 'snapshot' | 'tooLarge';

// A browser page of the selected chat (D14), as main observed it from the host messages core posts to the page.
export interface ShellBrowserPage {
  readonly url: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  // the element picker is armed on this page
  readonly picking: boolean;
  // a size-capped data: URL of the page's favicon
  readonly iconDataUrl?: string;
  // a remote chat's page on a forwarded port: the host and the page's address as the target names it (http://localhost:5173/...)
  readonly forwardedFrom?: { readonly hostId: string; readonly hostName: string; readonly hostColor?: HostColor; readonly targetUrl: string };
}

// A design's widths and a screen's states, as the chat's core reads them (design.info).
export interface ShellDesignInfo {
  // inventory.json's breakpoints, ascending by width; the shell adds base for the band below the smallest (PD-8)
  readonly breakpoints: readonly { readonly name: string; readonly width: number }[];
  // CSS px; design.md's viewports.primary, resolved
  readonly primary: number;
  readonly checked: readonly number[];
  readonly journey: readonly number[];
  // <html data-ds-states>, in order; empty when the screen declares none
  readonly states: readonly string[];
  // the design chat's latest DeclareTweaks, with its locks as core read them; null when there is none
  readonly tweaks: TweaksDeclaration | null;
}

// loading: the view is not shown yet; reconnecting: the chat's host dropped, lastFrameId names what the view showed;
// updateServer: the host's daemon lacks design.read or design.info; failed: the screen could not be read
// notFound: the view committed a document that is no page of the design (a path it does not serve, an error status); the tab
// stays on its page and Back returns to it
export type DesignPreviewStatus = 'loading' | 'ready' | 'reconnecting' | 'updateServer' | 'failed' | 'notFound' | 'removed';

export const MIN_DESIGN_WIDTH = 320;
export const MAX_DESIGN_WIDTH = 2560;
// the frame's scale the shell reports (DesignPreviewArea.zoom); main refuses a report outside it
export const MIN_DESIGN_ZOOM = 0.05;
export const MAX_DESIGN_ZOOM = 4;
// A chat holds and persists at most this many design tabs; core cannot flood the editor with design.openPreview.
export const MAX_DESIGN_TABS = 64;

// A design preview tab of the selected design chat (PD-33). Main shows its view over the frame only while status is ready.
export interface ShellDesignPreview {
  readonly designId: string;
  // '/' separated, below the design folder: screens/S1-contacts.html
  readonly relPath: string;
  // the file's absolute path on the chat's machine (Copy path, the mention); relPath until info answered
  readonly path: string;
  // the chat's remote host as this computer names it; absent for this computer
  readonly hostName?: string;
  readonly status: DesignPreviewStatus;
  // absent until design.info answered
  readonly info?: ShellDesignInfo;
  // CSS px, MIN_DESIGN_WIDTH..MAX_DESIGN_WIDTH; info.primary until a width is chosen, then persisted
  readonly width: number;
  // one of info.states, or 'default' when the screen declares none
  readonly state: string;
  readonly provenance: boolean;
  // reconnecting only: the id of the view's last frame, which designLastFrame answers (a JPEG data: URL of at most
  // MAX_DESIGN_LAST_FRAME_CHARS); a new id is a new frame
  readonly lastFrameId?: number;
  // the tweaks main applied to the tab, property → stop token, re-applied on every document; absent when none
  readonly tweaks?: Readonly<Record<string, string>>;
  // the live view's own history (a link the page followed); relPath is the document it shows now
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}
export const MAX_DESIGN_LAST_FRAME_CHARS: number = 512 * 1024;

// loading: the page has not finished loading; reconnecting: the chat's host dropped, lastFrameId names what the view showed;
// updateServer: the host's daemon lacks the artifacts feature; removed: the artifact's page is gone; stopped: the page hung,
// crashed or failed to load, and Reload builds it again
export type ArtifactTabStatus = 'loading' | 'ready' | 'reconnecting' | 'updateServer' | 'removed' | 'stopped';

// An artifact tab of the selected chat, its host chat (ShellState.selectedChat): the tab's title is the page's title from
// meta.json. Main shows the view over the page area only while status is ready.
export interface ShellArtifact {
  readonly artifactId: string;
  // index.html's absolute path on the chat's machine (Copy path); absent until main read the artifact's facts
  readonly path?: string;
  // the chat's remote host as this computer names it; absent for this computer
  readonly hostName?: string;
  readonly status: ArtifactTabStatus;
  // reconnecting, or while accessAsk is set: the id of the view's last frame, which artifactLastFrame answers (a JPEG data:
  // URL of at most MAX_DESIGN_LAST_FRAME_CHARS); a new id is a new frame
  readonly lastFrameId?: number;
  // the page's model or tool call waits for the user's Allow or Deny: the view hides, so the page takes no input, and the shell
  // dims its last frame under the approval bar; a new id is a new ask. A tool's ask names the host a GitHub or GitLab read reads
  // (`forge`) and whether a settings ask rule asks on every call, so its Allow stores no grant (`everyCall`)
  readonly accessAsk?: { readonly id: number } & ArtifactAsk;
  // the access the page holds (meta.json's grants); absent until its core answered, and while the host's daemon lacks
  // artifacts.actions
  readonly grants?: readonly ArtifactAccess[];
  // an imported artifact's notice bar, until the user's Got it; main keeps the dismissal per artifact, so it shows once
  readonly importedNotice?: true;
  // the artifact's saved state size (UTF-8 bytes of keys and values' JSON text); absent until its core answered, and while
  // the host's daemon lacks artifacts.state
  readonly stateBytes?: number;
  // the host's daemon serves artifacts but not artifacts.state, so the page keeps nothing: the status line offers its update
  readonly stateUpdateServer?: true;
  // the artifact's latest version; absent until its core answered, before its first version, and while the host's daemon
  // lacks artifacts.versions
  readonly version?: number;
  // the artifact came from a bundle (meta.json's imported); absent until its core answered
  readonly imported?: true;
  // what the page threw after its first load (console errors, uncaught exceptions, a missing asset), each line through
  // visibleText, at most MAX_CONSOLE_ERRORS of MAX_CONSOLE_LINE_CHARS; absent once dismissed or sent; a new id is new lines
  readonly pageErrors?: { readonly id: number; readonly lines: readonly string[] };
}

// An Allow on the access bar counts only this long after the bar showed; Deny counts at once.
export const ARTIFACT_ALLOW_PROTECTION_MS = 500;

// A chat holds and persists at most this many artifact tabs.
export const MAX_ARTIFACT_TABS = 64;

// reload: the page loads again (also a stopped page's Reload); focusHost: keyboard focus to the host chat; copyPath: index.html's
// absolute path to the clipboard; updateServer: the host's server update, from the update-server card or the status line; clearState: the
// artifact's saved state is cleared and its open pages reload, sent only after the user confirmed; showGallery: the project's
// gallery tab opens; attach: the artifact goes into the host chat's composer; delete: the artifact is deleted, sent only after
// the user confirmed; editSource: index.html opens in a code tab; export: the export dialog, then the Save dialog;
// openInBrowser: the standalone page from main's loopback server in the user's browser; fixWithAgent: the page's errors go to
// the host chat's core (artifacts.fixWithAgent) and clear; dismissErrors: they clear, and later errors show again;
// allowAccess, denyAccess: the user's answer to the accessAsk its askId names; resetAccess: the artifact's grants are emptied
// (More > Reset access approvals); dismissImportedNotice: Got it on the imported notice bar
export const ARTIFACT_ACTIONS = ['reload', 'focusHost', 'copyPath', 'updateServer', 'clearState', 'showGallery', 'attach', 'delete', 'editSource', 'export', 'openInBrowser', 'fixWithAgent', 'dismissErrors', 'allowAccess', 'denyAccess', 'resetAccess', 'dismissImportedNotice'] as const;
// A project's gallery tab, one per project. authority: the project's authority key ('local' for this computer).
export interface ShellArtifactGallery {
  readonly projectKey: string;
  readonly projectName: string;
  readonly authority: string;
}

// A gallery call's target: the tab and an artifact of its project.
export interface ArtifactGalleryRequest {
  readonly tabId: string;
  readonly artifactId: string;
}

// A file dropped on a gallery tab: its path as webUtils.getPathForFile named it.
export interface ArtifactGalleryImportFile {
  readonly tabId: string;
  readonly path: string;
}

// askId: the accessAsk.id whose bar the answer came from; main answers no other ask
export type ArtifactActionRequest =
  | { readonly tabId: string; readonly action: Exclude<(typeof ARTIFACT_ACTIONS)[number], 'allowAccess' | 'denyAccess'> }
  | { readonly tabId: string; readonly action: 'allowAccess' | 'denyAccess'; readonly askId: number };

export interface ShellEditorTab {
  readonly id: string;
  readonly kind: EditorTabKind;
  // absent on diff and browser tabs
  readonly documentId?: string;
  // conflictCompare: the conflict bar's Compare, whose bar offers only Overwrite and Revert; either closes it
  // sides: absent when both are text
  readonly diff?: {
    readonly originalId: string;
    readonly modifiedId: string;
    readonly conflictCompare?: true;
    readonly sides?: { readonly original: ShellDiffSide; readonly modified: ShellDiffSide };
    // a diff of a source control change, set while its repository is open: workingTree's original is the index side and its
    // modified the working file's document; index's original is HEAD and its modified the index side. Main replaces the
    // index side's text in place (editor:document-changed) after every status of that repository.
    readonly git?: ShellDiffGit;
  };
  // browser tabs only
  readonly browser?: ShellBrowserPage;
  // designPreview tabs only, titled "S1 · Contacts" (the screen's data-ds-screen and <title>, else its file name)
  readonly designPreview?: ShellDesignPreview;
  // artifact tabs only, titled with the page's title
  readonly artifact?: ShellArtifact;
  // terminal tabs only
  readonly terminal?: { readonly id: string };
  // htmlPreview tabs only, titled "Preview <name>"; they carry projectKey and relativePath, and no documentId
  readonly htmlPreview?: ShellHtmlPreview;
  // media and PDF tabs only; they carry documentId, projectKey, relativePath and displayPath like other file tabs
  readonly viewer?: ShellViewer;
  // artifactGallery tabs only, titled "Artifacts · <project>"; they carry projectKey and no documentId
  readonly artifactGallery?: ShellArtifactGallery;
  // a browser tab's is the page's own title, which the shell shows without bidi controls
  readonly title: string;
  // absent for files outside every project, untitled and core-generated documents; the root key (folder-root.ts)
  // of the project folder or chat worktree the file is in
  readonly projectKey?: string;
  // a file of a chat worktree: its branch, for the tab's branch chip (D31)
  readonly worktreeBranch?: string;
  // '/' separated; the breadcrumbs; absent outside projects
  readonly relativePath?: string;
  // a file outside every project on another host: that host's authority key (a project file's host is its project's)
  readonly host?: string;
  // the tooltip and the breadcrumb fallback
  readonly displayPath: string;
  // this computer's file manager can show the file: this computer's own or a WSL distro's, never another host's
  readonly revealable?: true;
  // code tabs only: a design's screen, whose Open preview opens its design preview tab in its design chat
  readonly designScreen?: true;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly readOnlyReason?: EditorReadOnlyReason;
  // the disk changed under a dirty buffer, or a save was refused for a change on disk
  readonly conflict: boolean;
  // the file was deleted on disk (VS Code's orphaned editor): dirty only when edited, and a save recreates it
  readonly deleted?: true;
  // a remote file saved on this computer while its host was not connected; it uploads on reconnect
  readonly pendingUpload?: true;
  // settings tabs only: which settings file, for the JSON schema variant (user, or project/local)
  readonly settingsScope?: SettingsFileScope;
  // searchEditor tabs only: main's config of the editor, whether its search runs, and what its message line says
  // untitled: no .code-search file yet, so a save asks where
  readonly searchEditor?: { readonly config: SearchEditorConfig; readonly running: boolean; readonly untitled: boolean; readonly message?: SearchEditorMessage };
  // changes tabs only: a source control group's multi-file diff, whose entries main keeps current
  readonly changes?: ScmChangesTab;
  // changes tabs only: two files' read-only patch (the damocles command's --diff), titled "<left> ↔ <right>"
  readonly patch?: ShellPatchTab;
  // code and markdown source tabs of a file in an open repository of a trusted project (main's deepest repository holding
  // it), kept current as repositories open and close: quick diff, blame, selected ranges and Open Timeline follow it
  readonly git?: ShellFileGit;
  // review tabs only: a chat's changes (D60), whose entries main keeps current
  readonly review?: ChatReviewTab;
  // timeline tabs only, titled "Timeline: {name}"
  readonly timeline?: ShellTimelineTab;
  // merge tabs only, titled "Merging: {name}"; never restored after a restart (AD8)
  readonly merge?: ShellMergeTab;
  // jobLog tabs only, titled with the job's name; read-only and never restored after a restart
  readonly jobLog?: ShellJobLogTab;
}

// A CI job's log tab (main/forge/job-log-tabs.ts): one per (repoId, jobId); main keeps state current for the tab's icon.
export interface ShellJobLogTab {
  readonly repoId: string;
  readonly jobId: number;
  readonly jobName: string;
  // GitLab's pipeline number, shown as "#<n>"; absent until main knows it
  readonly pipelineNumber?: number;
  // GitHub's workflow name, shown where a GitLab tab shows its pipeline number
  readonly workflow?: string;
  readonly state: CiState;
  // why Add to Chat is off: the chat it reaches cannot take CI; main publishes it with the editor state and refuses the add too
  readonly addToChatRefusal?: string;
  // why Copy log and Add to Chat are off: no read has brought the log yet; published and refused the same way
  readonly noLog?: string;
}

// A file of a two-file patch: its name, and its full path as the command named it, in that file's own path flavor.
// name and folder split by the host's own path rules, so the shell never splits a host's path itself
export interface ShellPatchSide {
  readonly name: string;
  readonly folder: string;
  readonly path: string;
}

// content: the patch as a read-only document main holds while the tab is open (editor:get-document), or why it is not shown.
export interface ShellPatchTab {
  readonly left: ShellPatchSide;
  readonly right: ShellPatchSide;
  readonly content: { readonly kind: 'patch'; readonly documentId: string } | { readonly kind: 'binary' | 'tooLarge' };
}

// A file's place in an open repository: its repoId and repo-relative path.
export interface ShellFileGit {
  readonly repoId: string;
  readonly path: string;
}

export interface ShellDiffGit extends ShellFileGit {
  readonly group: 'workingTree' | 'index';
}

export interface ShellTimelineTab {
  readonly repoId: string;
  readonly path: string;
}

// documentId: the Result, the file's own document from the document service. upload: an offline save that met a changed
// target on reconnect, with no repository; its inputs and Complete Merge go through editor:merge-inputs and
// editor:complete-merge, and path is its project-relative path.
export type ShellMergeTab =
  | { readonly repoId: string; readonly path: string; readonly documentId: string }
  | { readonly upload: true; readonly path: string; readonly documentId: string };

// A Search Editor's query (VS Code's SearchConfiguration without the notebook filters).
export interface SearchEditorConfig {
  readonly query: string;
  readonly isRegex: boolean;
  readonly matchCase: boolean;
  readonly wholeWord: boolean;
  readonly include: string;
  readonly exclude: string;
  readonly useExcludeSettingsAndIgnoreFiles: boolean;
  readonly onlyOpenEditors: boolean;
  // 0..MAX_CONTEXT_LINES
  readonly contextLines: number;
  readonly showIncludesExcludes: boolean;
}

// stale: the editor holds a query and no results (a reopened file, a restored tab), VS Code's "Run Search"
export type SearchEditorMessage =
  | { readonly kind: 'error'; readonly text: string }
  | { readonly kind: 'invalidGlob'; readonly glob: string }
  | { readonly kind: 'noProject' }
  | { readonly kind: 'headerError'; readonly text: string }
  | { readonly kind: 'stale' };

export type SearchEditorOpenRequest =
  // New Search Editor, Open New Search Editor (the view's inputs) and Find in Folder in an editor mode
  | { readonly from: 'blank'; readonly config?: Partial<SearchEditorConfig> }
  // Open Results in Editor: main's own results of the view's search
  | { readonly from: 'viewResults'; readonly searchId: number };

// 1-based position in the Search Editor's body
export interface SearchEditorOpenResultRequest {
  readonly documentId: string;
  readonly line: number;
  readonly column: number;
  readonly toSide: boolean;
}

export type SearchEditorOpenResult = EditorOpenResult | { readonly ok: false; readonly reason: 'notResult' };

// ranges: the matches in the body of that content version
export interface SearchEditorHighlights {
  readonly documentId: string;
  readonly version: number;
  readonly ranges: readonly SearchRange[];
}

export interface ShellEditorSettings {
  readonly fontSize: number;
  readonly tabSize: number;
  readonly detectIndentation: boolean;
  readonly wordWrap: 'off' | 'on';
  readonly minimap: boolean;
  readonly renderWhitespace: 'none' | 'boundary' | 'selection' | 'trailing' | 'all';
  readonly autoSave: 'off' | 'afterDelay' | 'onFocusChange';
  readonly formatOnSave: boolean;
}

export interface ShellEditorState {
  // in tab order
  readonly tabs: readonly ShellEditorTab[];
  readonly activeTabId: string | null;
  readonly settings: ShellEditorSettings;
  // every document a tab shows, by id
  readonly documents: Readonly<Record<string, ShellEditorDocument>>;
}

// What a document's Monaco model is named after: a rename or Save As changes it, and the shell moves the model to match.
export interface ShellEditorDocument {
  readonly name: string;
  // the native path of a document that is a file
  readonly path?: string;
  // a text document's Monaco language
  readonly languageId?: string;
}

export type ShellDocumentContent =
  // version: main's content version, bumped only when main replaces the text (a reload, a revert) and pushed with it in
  // editor:document-changed; a save, save-as or overwrite keeps it. An editor:edit for another version is dropped.
  // editSeq: the seq of the last editor:edit main applied, so the shell knows which keystrokes a replacement covered.
  | {
      readonly kind: 'text';
      readonly documentId: string;
      readonly version: number;
      readonly editSeq: number;
      readonly text: string;
      readonly languageId: string;
      readonly eol: '\n' | '\r\n';
      readonly encoding: DocumentEncoding;
      readonly bom: boolean;
    }
  // dataUrl: a size-capped data: URL of a png, jpeg, gif, webp, bmp, x-icon or svg+xml image, for an <img> only
  | { readonly kind: 'image'; readonly documentId: string; readonly dataUrl: string; readonly bytes: number }
  // openAnyway: a file past the confirm threshold and within the hard maximum, which the tab's Open Anyway opens as text
  | { readonly kind: 'notDisplayed'; readonly documentId: string; readonly reason: NotDisplayedReason; readonly bytes?: number; readonly openAnyway?: true }
  // a remote file whose host is not connected; its tab takes a new documentId once the host connects. updateServer: the host is
  // connected, but its server cannot follow the link on the file's path, and the tab takes the file once a server that can connects
  | { readonly kind: 'offline'; readonly documentId: string; readonly hostId: string; readonly hostName: string; readonly updateServer?: true };

// missing: a git side that does not exist there (a core-originated placeholder, never a file); notFound: a viewer's file that
// does not exist
export type NotDisplayedReason = 'binary' | 'tooLarge' | 'unreadable' | 'missing' | 'notFound';

// A diff side main sends as text, or one it never sends (VS Code's binary or large file placeholder). openable: the side is
// the file on disk the tab's Open File shows in its own tab.
export type ShellDiffSide =
  | { readonly kind: 'text' }
  | { readonly kind: 'notDisplayed'; readonly reason: NotDisplayedReason; readonly bytes?: number; readonly openable: boolean };

export type DocumentEncoding = 'utf8' | 'utf16le' | 'utf16be';

export interface EditorDocumentChange {
  readonly documentId: string;
  readonly content: ShellDocumentContent;
}

export interface EditorOpenRequest {
  readonly projectKey: string;
  readonly relativePath: string;
  // 1-based
  readonly line?: number;
  // markdown: the preview or the source tab
  readonly as?: 'preview' | 'source';
  // Search's single click: the tab shows and keyboard focus stays where it is
  readonly preserveFocus?: boolean;
  // Open to the Side: the editor pane shows even when hidden or behind the maximized chat
  readonly toSide?: boolean;
}

export type EditorOpenResult = { readonly ok: true; readonly tabId: string } | { readonly ok: false; readonly reason: 'outside' | 'missing' | 'failed' };

// the longest URL an editor tab's link sends, as a terminal's web link
export const MAX_EDITOR_LINK_CHARS: number = 8 * 1024;

// tabId names the tab whose text holds the link, from which main reads where the text came from
export interface EditorOpenLink {
  readonly tabId: string;
  readonly url: string;
}

export const EDITOR_TAB_ACTIONS = [
  'activate',
  'close',
  'closeOthers',
  'closeRight',
  'closeAll',
  // markdown: Show preview, Show source
  'openPreview',
  'openSource',
  // a diff tab's file, or the file of a preview
  'openFile',
  // a notice tab's file past the confirm threshold, as text in the same tab
  'openAnyway',
  // a code tab's file as a diff against git HEAD (slice 10); refused until then
  'openChanges',
  'copyPath',
  'copyRelativePath',
  'revealInExplorer',
] as const;
export type EditorTabAction = (typeof EDITOR_TAB_ACTIONS)[number];

export interface EditorTabRequest {
  readonly action: EditorTabAction;
  readonly tabId: string;
}

// toIndex: the tab's index among the shown tabs after the move
export interface EditorMoveTabRequest {
  readonly tabId: string;
  readonly toIndex: number;
}

export interface EditorFocusPageRequest {
  readonly tabId: string;
}

// text: the whole buffer; version: the ShellDocumentContent version the buffer started from
export interface EditorTextRequest {
  readonly documentId: string;
  readonly version: number;
  readonly text: string;
}

// One of Monaco's content changes (IModelContentChange): length UTF-16 units at offset replaced by text, offset counted in
// the text the changes before it left.
export interface EditorTextChange {
  readonly offset: number;
  readonly length: number;
  readonly text: string;
}

// editor:edit. version: the ShellDocumentContent version the buffer is based on. seq: the shell's per-document message counter,
// one more per message. changes: Monaco's changes since the previous message, in Monaco's order. text: the whole buffer,
// answering editor:resync, or with overReload when the keystrokes were typed over text main replaced before it saw them, so
// main keeps them as the buffer and flags the conflict instead of taking them as edits of the new text.
export type EditorEdit =
  | { readonly version: number; readonly seq: number; readonly changes: readonly EditorTextChange[] }
  | { readonly version: number; readonly seq: number; readonly text: string; readonly overReload: boolean };
export type EditorEditReport = EditorEdit & { readonly documentId: string };

export type EditorSaveResult =
  | { readonly ok: true }
  // conflict: the file changed on disk, and the tab now shows the conflict bar
  | { readonly ok: false; readonly reason: 'conflict' | 'readOnly' | 'cancelled' | 'failed'; readonly message?: string };

export interface EditorConflictRequest {
  readonly documentId: string;
  readonly action: 'compare' | 'overwrite' | 'revert';
}

export type EditorConflictResult = { readonly ok: true } | { readonly ok: false; readonly reason: 'cancelled' | 'failed'; readonly message?: string };

// 1-based, Monaco's selection; startLine/startColumn may follow endLine/endColumn for a backward selection
export interface EditorSelectionRange {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface EditorSelectionReport {
  readonly documentId: string;
  // null: no selection (a caret only)
  readonly selection: EditorSelectionRange | null;
}

// The rest after formatDocument are the editor-scoped palette commands (Monaco keybindings in the shell), run on the active tab.
export type EditorCommand =
  | 'save'
  | 'saveAs'
  | 'close'
  | 'next'
  | 'previous'
  | 'formatDocument'
  | 'nextChange'
  | 'previousChange'
  | 'stageSelectedRanges'
  | 'unstageSelectedRanges'
  | 'revertSelectedRanges'
  | 'acceptCurrent'
  | 'acceptIncoming'
  | 'acceptBoth'
  | 'acceptAllCurrent'
  | 'acceptAllIncoming'
  | 'nextConflict'
  | 'previousConflict'
  | 'openTimeline'
  | 'showLineBlame'
  | 'copyPermalink'
  | 'openFileOnServer'
  // a PDF tab opens its find bar and focuses its field
  | 'findInPdf';

// The editor-scoped git keys, as accelerators: the shell binds them as Monaco keybindings (editor/editor-keys.ts), since
// Electron accelerators cannot express a chord, and main shows them only as the palette's hints (commands.ts).
export type EditorGitKey = Extract<EditorCommand, 'nextChange' | 'previousChange' | 'stageSelectedRanges' | 'unstageSelectedRanges' | 'revertSelectedRanges'>;
export const EDITOR_GIT_KEYBINDINGS: Readonly<Record<EditorGitKey, readonly string[]>> = {
  nextChange: ['Alt+F5'],
  previousChange: ['Shift+Alt+F5'],
  stageSelectedRanges: ['CmdOrCtrl+K', 'CmdOrCtrl+Alt+S'],
  unstageSelectedRanges: ['CmdOrCtrl+K', 'CmdOrCtrl+N'],
  revertSelectedRanges: ['CmdOrCtrl+K', 'CmdOrCtrl+R'],
};

export type EditorFormatReason = 'save' | 'command';

// Monaco's resolved indentation of the buffer.
export interface EditorFormatOptions {
  readonly tabSize: number;
  readonly insertSpaces: boolean;
}

// editor:format. text: the whole buffer; reason: a save (only while format on save is on) or Format Document.
export interface EditorFormatRequest {
  readonly documentId: string;
  readonly text: string;
  readonly options: EditorFormatOptions;
  readonly reason: EditorFormatReason;
}

// D29: a format that takes longer is abandoned and the save goes on unformatted. Prettier has this long to load and then
// this long to format; past the second, main kills the formatter host.
export const EDITOR_FORMAT_TIMEOUT_MS = 3000;

// Tab sizes a format request may carry.
export const MAX_FORMAT_TAB_SIZE = 32;

// builtin: the shell runs Monaco's formatter; skipped: no formatter applies; failed: main told the user, the save goes on.
export type EditorFormatReply =
  | { readonly kind: 'formatted'; readonly text: string }
  | { readonly kind: 'unchanged' | 'builtin' | 'skipped' | 'failed' };

// editor:format-failed; message: the formatter's error, cut to MAX_FORMAT_ERROR_CHARS
export interface EditorBuiltinFormatFailure {
  readonly documentId: string;
  readonly reason: EditorFormatReason;
  readonly timedOut: boolean;
  readonly message: string;
}

export const MAX_FORMAT_ERROR_CHARS = 1000;

// The editor context menu's items, each with a key binding.
export type EditorMenuShortcut =
  | 'goToDefinition'
  | 'goToReferences'
  | 'renameSymbol'
  | 'changeAllOccurrences'
  | 'formatDocument'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'commandPalette';

// editor:flush. format: documents the shell formats before it flushes, as Ctrl+S would (a save in the close and quit prompts).
export interface EditorFlushRequest {
  readonly requestId: string;
  readonly format: readonly string[];
}

// main → shell: the tab takes keyboard focus; ask: the editorFocusAsk an open answers, absent for Next Editor and the like.
export interface EditorFocus {
  readonly tabId: string;
  readonly ask?: number;
}

export interface EditorReveal {
  readonly tabId: string;
  // 1-based
  readonly line: number;
  // selected when present: a Search Editor result's position
  readonly range?: SearchRange;
}

// What a browser tab's navigation bar and context menu ask of its page; main resolves tabId among the selected chat's pages.
export const BROWSER_ACTIONS = ['back', 'forward', 'reload', 'pickElement', 'devTools', 'openExternal', 'copyUrl'] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

export interface BrowserActionRequest {
  readonly tabId: string;
  readonly action: BrowserAction;
}

// url: the address as typed; main checks it with isTypedAddress and core reads it with typedAddress
export interface BrowserNavigateRequest {
  readonly tabId: string;
  readonly url: string;
}

// A design tab's frame in CSS px, its inner corner radius, and zoom: rect.width ÷ the design width, in shell CSS px per
// design px. Main sets the view's zoom factor to zoom × the shell's zoom, so the page's CSS viewport is the design width.
export interface DesignPreviewArea extends BrowserPageArea {
  readonly tabId: string;
  readonly zoom: number;
}

// At least one field; main resolves tabId among the selected chat's design tabs and rounds and clamps width.
export interface DesignPreviewSet {
  readonly tabId: string;
  readonly width?: number;
  // one of the tab's info.states
  readonly state?: string;
  readonly provenance?: boolean;
}

// screenshot: resolves once the live view's capture reached its design chat's composer, rejects otherwise; back and forward
// resolve once main issued the step, not when the page commits; openInBrowser once the browser was asked
export const DESIGN_PREVIEW_ACTIONS = ['openInBrowser', 'screenshot', 'back', 'forward'] as const;
export interface DesignPreviewActionRequest {
  readonly tabId: string;
  readonly action: (typeof DESIGN_PREVIEW_ACTIONS)[number];
}

// loading: the page has not finished its first load; offline: the project's host dropped; failed: the file could not be
// served (missing, refused, a read error), the main frame failed to load, or the page crashed
export type HtmlPreviewStatus = 'loading' | 'ready' | 'offline' | 'failed';

// An HTML preview tab's state; main shows its view over the page card only while status is ready.
export interface ShellHtmlPreview {
  readonly status: HtmlPreviewStatus;
  // false: scripts are off and the shell shows the trust banner
  readonly trusted: boolean;
  // the project's remote host as this computer names it; absent for this computer (the offline text "{host} is not connected.")
  readonly hostName?: string;
}

// trustFolder: the project's trust question; the tab rebuilds with scripts on once it is trusted
export const HTML_PREVIEW_ACTIONS = ['reload', 'openInBrowser', 'trustFolder'] as const;
export interface HtmlPreviewActionRequest {
  readonly tabId: string;
  readonly action: (typeof HTML_PREVIEW_ACTIONS)[number];
}

// The active HTML preview tab's page card; main covers it with the tab's view.
export interface HtmlPreviewArea extends BrowserPageArea {
  readonly tabId: string;
}

// loading: the view is building or its page has not reported its metadata; unsupported: Chromium cannot decode the file;
// readError: the file could not be read, or the view's page crashed or hung; offline: the project's host is not connected;
// oldServer: the host's Damocles server reads no ranges, so it must be updated
export type ViewerStatus = 'loading' | 'ready' | 'unsupported' | 'readError' | 'offline' | 'oldServer';

// A file viewer tab's state; main shows its view over the card only while status is ready. media, width, height and
// durationMs come from the view's last valid report, sizeBytes from the file the tab pinned. hostName and hostId name the
// project's remote host (absent for this computer); hostId is what reconnectHost takes.
export interface ShellMediaViewer {
  readonly kind: 'media';
  readonly status: ViewerStatus;
  // changed: the file changed on disk since the tab pinned it, and plays on from the old bytes only until a reload
  readonly disk: 'current' | 'changed' | 'deleted';
  readonly media?: 'video' | 'audio';
  readonly width?: number;
  readonly height?: number;
  readonly durationMs?: number;
  readonly sizeBytes?: number;
  readonly hostName?: string;
  readonly hostId?: string;
}

// password and wrong-password: the PDF asks for its password, the card in the shell takes it; damaged: pdf.js cannot open it
export type PdfViewerStatus = ViewerStatus | 'password' | 'wrong-password' | 'damaged';

// A PDF tab's state: page, pages, zoom, percent, rotation and find from the view's last valid report, each 0 or null until the
// document opened. A restored or rebuilt tab opens at page 1, fit width.
export interface ShellPdfViewer {
  readonly kind: 'pdf';
  readonly status: PdfViewerStatus;
  readonly disk: 'current' | 'changed' | 'deleted';
  readonly page: number;
  readonly pages: number;
  readonly zoom: PdfZoomMode;
  readonly percent: number;
  readonly rotation: PdfRotation;
  // 0 to 100 while status is loading
  readonly loadedPercent: number;
  readonly find: { readonly current: number; readonly total: number } | null;
  // filled fields no saved copy holds yet; the tab's dirty is true with it
  readonly filled: boolean;
  // a Save a copy under way
  readonly copy?: PdfCopyBand;
  // a print under way, from the request until the print dialog closed or the print failed
  readonly print?: PdfPrintBand;
  // the document's print permission; absent until it opened
  readonly printPermission?: PdfPrintPermission;
  // the original main keeps once a field was filled: keeping while it streams, kept once the view reads it alone, lost when
  // the file changed or went before it was whole (filled is then false, and Save a copy is refused); absent before any fill
  readonly original?: 'keeping' | 'kept' | 'lost';
  readonly sizeBytes?: number;
  readonly hostName?: string;
  readonly hostId?: string;
}

// A Save a copy under way. filled: the view builds the copy; plain: main copies the file. choosing: main's Save dialog is open.
// loading: the view loads the rest of the file (bytesDone of the file's bytesTotal loaded); writing: bytesDone written to the
// copy, of the file's bytesTotal for a plain copy, of an unknown total for a filled one.
export interface PdfCopyBand {
  readonly kind: 'filled' | 'plain';
  readonly phase: 'choosing' | 'loading' | 'writing';
  readonly bytesDone: number;
  readonly bytesTotal?: number;
}

// A print under way. loading: the view loads the rest of the file (bytesDone of the file's bytesTotal); preparing: the view
// builds the print copy (pagesDone of pagesTotal embedded); opening: the copy went to the print process, whose print dialog
// is open until the print ends.
export type PdfPrintBand =
  | { readonly phase: 'loading'; readonly bytesDone: number; readonly bytesTotal: number }
  | { readonly phase: 'preparing'; readonly pagesDone: number; readonly pagesTotal: number }
  | { readonly phase: 'opening' };

export type ShellViewer = ShellMediaViewer | ShellPdfViewer;

// reload: the view rebuilds from the file as it is now, after a change on disk or a read error; a PDF command goes to a PDF
// tab's view alone; save-copy asks where and saves a copy of a PDF tab, and resolves once that ended; cancel-copy stops it;
// print prints a PDF tab through the print dialog and resolves once the print ended, or at once while the tab's print dialog
// is open, which it brings forward; cancel-print stops the tab's print and closes its dialog
export type ViewerAction = 'reload' | PdfCommand | { readonly kind: 'save-copy' } | { readonly kind: 'cancel-copy' } | { readonly kind: 'print' } | { readonly kind: 'cancel-print' };
export interface ViewerActionRequest {
  readonly tabId: string;
  readonly action: ViewerAction;
}

// The active viewer tab's card; main covers it with the tab's view.
export interface ViewerArea extends BrowserPageArea {
  readonly tabId: string;
}

// The active artifact tab's page area; main covers it with the page's view at the shell's zoom.
export interface ArtifactArea extends BrowserPageArea {
  readonly tabId: string;
}

// A preview's capture for markup (PD-12, PD-41). png is the live view's viewport, imageWidth × imageHeight px, rendered at
// PD-41's scale (up to 2, longest side at most 1950 px) whatever zoom the tab shows; width and height are that viewport in CSS px
// (width is the tab's width), and scale = imageWidth ÷ width. zoom is the view's zoom factor and pixelRatio the screen's device
// px per DIP, as the user saw the view. A CSS px is an image px × width ÷ imageWidth.
export interface DesignFreeze {
  readonly png: string;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly width: number;
  readonly height: number;
  // 'base', or the widest breakpoint at or below width
  readonly breakpoint: string;
  readonly zoom: number;
  readonly pixelRatio: number;
  readonly scale: number;
  readonly state: string;
  // the screen's data-ds-screen, null when absent
  readonly screen: string | null;
  // screens/<name>.html
  readonly file: string;
  readonly elements: readonly DesignFreezeElement[];
}

// An element with a data-ds-* provenance attribute, in document order: element is its data-ds-component, else its tag; rect is
// its getBoundingClientRect in viewport CSS px (it may start before or end past the viewport); facts as the provenance label
// names them ('variant compact', 'bind Contact.name', 'decision D3', 'new').
export interface DesignFreezeElement {
  readonly element: string;
  readonly rect: readonly [number, number, number, number];
  readonly facts: readonly string[];
}

// png: the capture with the marks drawn on it, a data:image/png;base64 URL; main scales it to at most 1950 px a side.
export interface DesignMarkupSendRequest {
  readonly tabId: string;
  readonly png: string;
  readonly json: MarkupJsonInput;
}

export interface DesignMarkupSent {
  readonly feedbackId: string;
}

export interface DesignTweakApplyRequest {
  readonly tabId: string;
  // a control's property and one of its stops, both token names (TWEAK_TOKEN_NAME)
  readonly property: string;
  readonly token: string;
}

export interface DesignTweakKeepRequest {
  readonly tabId: string;
  readonly tweakId: string;
  // one of the control's stop tokens
  readonly value: string;
}

export interface DesignPreviewClosed {
  readonly tabId: string;
}

// A journey replay in a preview tab (PD-13, PD-45). steps are the journey's, which main validated; active is the index of the
// step running (null before the first and once done); results has one entry per step finished, in order, and a failed step
// ends the replay; reducedMotion: main runs the steps with no pause, so the shell shows each result at once.
export interface DesignReplayProgress {
  readonly tabId: string;
  readonly steps: readonly JourneyStep[];
  readonly active: number | null;
  readonly results: readonly JourneyStepResult[];
  readonly done: boolean;
  readonly reducedMotion: boolean;
}

// Files (main's files/file-tree.ts). '' is the project folder itself.
export interface FileRef {
  readonly projectKey: string;
  readonly relativePath: string;
}

// Entries of one project, none inside another and never the project itself.
export interface FileRefs {
  readonly projectKey: string;
  readonly relativePaths: readonly string[];
}

export interface FilesListRequest {
  readonly projectKey: string;
  readonly relativeDir: string;
  // a user action waits on the listing: main reports a failure in its one Files toast
  readonly report?: boolean;
}

export interface FileEntry {
  readonly name: string;
  // a link is listed by what it points to; one onto another share or WSL path, or a dangling one, as a file
  readonly kind: 'file' | 'dir';
  // git ignores it (source control's check-ignore); the tree draws it faded
  readonly ignored?: true;
  // a link: its own readlink text, never read through it; broken: what it points to is not there (ENOENT, ENOTDIR)
  readonly link?: { readonly target: string; readonly broken?: true };
}

// refusal: why a link on the path was refused (LinkRefusal); error: a failed walk's or stat's own words
export type FilesListResult =
  // directories first, then files, each in VS Code's default explorer order
  | { readonly ok: true; readonly entries: readonly FileEntry[] }
  | { readonly ok: false; readonly reason: 'outside' | 'missing' | 'failed'; readonly refusal?: LinkRefusal; readonly error?: LocalizedText };

export interface FilesCreateRequest {
  readonly projectKey: string;
  readonly relativeDir: string;
  readonly name: string;
  readonly kind: 'file' | 'dir';
}

export interface FilesRenameRequest {
  readonly projectKey: string;
  readonly relativePath: string;
  readonly newName: string;
}

export type FilesMutationResult =
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly reason: 'invalidName' | 'exists' | 'outside' | 'missing' | 'failed' | 'sessionFile'; readonly message?: string; readonly refusal?: LinkRefusal; readonly error?: LocalizedText };

// sessionFile: the entry is in or holds the session store of its host's chats, which only Damocles changes
export type FilesDeleteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'cancelled' | 'outside' | 'missing' | 'failed' | 'sessionFile'; readonly message?: string; readonly refusal?: LinkRefusal; readonly error?: LocalizedText };

// cancelled: the user's answer stopped it and nothing changed; failed: main told the user why, and the disk may have changed
export type FilesDeleteManyResult = { readonly ok: true } | { readonly ok: false; readonly reason: 'cancelled' | 'failed' };

// Entries one Files action takes, a copy-in's paths included; main refuses more with a notice.
export const MAX_COPY_IN_PATHS = 10_000;
// A native path from pathsForFiles.
export const MAX_COPY_IN_PATH_LENGTH = 32_767;
export const FILES_TRANSFER_PROGRESS_MS = 100;

// paths: pathsForFiles of the dropped or pasted files; withoutPath: File objects with no disk path, which main refuses
export interface FilesCopyInRequest {
  readonly projectKey: string;
  readonly relativeDir: string;
  readonly paths: readonly string[];
  readonly withoutPath: number;
  readonly origin: 'drop' | 'paste';
}

// copy: Ctrl (Option on macOS) was held at the drop
export interface FilesDropRowRequest {
  readonly from: FileRefs;
  readonly toDir: FileRef;
  readonly copy: boolean;
}

export interface FilesClipboardSetRequest {
  readonly op: 'copy' | 'cut';
  readonly refs: FileRefs;
}

export interface FilesPasteRequest {
  readonly toDir: FileRef;
}

export interface FilesTransferCancelRequest {
  readonly transferId: number;
}

// main told the user why for every refusal except cancelled
export type FilesTransferStartResult =
  | { readonly ok: true; readonly transferId: number }
  | { readonly ok: false; readonly reason: 'cancelled' | 'offline' | 'refused' | 'failed' };

export type FilesPasteResult = FilesTransferStartResult | { readonly ok: false; readonly reason: 'empty' };

export interface FilesTransferProgress {
  readonly transferId: number;
  readonly projectKey: string;
  readonly op: 'copy' | 'move' | 'download';
  // preparing: planning, which Cancel stops; filesTotal and bytesTotal count what the walk found so far
  readonly state: 'preparing' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  readonly filesDone: number;
  readonly filesTotal: number;
  readonly bytesDone: number;
  readonly bytesTotal: number;
}

// cut: the window's cut entries, which the tree dims; absent: nothing is cut
export interface FilesClipboardChanged {
  readonly cut?: FileRefs;
}

// CSS px in the shell page's coordinates; released ends the drag
export interface DropZonesPointer {
  readonly x: number;
  readonly y: number;
  readonly released: boolean;
}

export interface FilesChanged {
  readonly projectKey: string;
  // '' is the project folder; each is a directory whose listing may have changed; none: every folder the tree shows (files.exclude
  // or what git ignores changed)
  readonly relativeDirs: readonly string[];
}

// searchId: issued by the shell, larger than every earlier one; the shell sends its pending editor:edit first
export interface SearchStartRequest {
  readonly searchId: number;
  readonly query: SearchQuery;
  // Enter: no debounce
  readonly immediate: boolean;
}

export type SearchStartResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'invalidGlob'; readonly glob: string }
  | { readonly ok: false; readonly error: 'noProject' };

export interface SearchResultsBatch {
  readonly searchId: number;
  // Match Case as main searched with it, smart case applied; the shell's buffer replace and preview use it
  readonly matchCase: boolean;
  readonly files: readonly SearchFileResult[];
}

// file: the file's matches now, or null when it left the results (no match left, or dismissed); a key may come back
export interface SearchFileUpdate {
  readonly searchId: number;
  // as in SearchResultsBatch
  readonly matchCase: boolean;
  readonly key: SearchFileKey;
  readonly file: SearchFileResult | null;
}

// The open buffers' search in main: the regular expression is one ripgrep takes and JavaScript does not, or it ran out of time.
export type SearchBufferWarning = 'unsupportedRegex' | 'timedOut';

export interface SearchDone {
  readonly searchId: number;
  readonly resultCount: number;
  readonly fileCount: number;
  // stopped at the result limit (damocles.desktop.search.maxResults)
  readonly limitHit: boolean;
  // ripgrep's message, such as a regex parse error
  readonly error?: string;
  // Cancel Search stopped it
  readonly cancelled?: true;
  readonly bufferWarning?: SearchBufferWarning;
  // main's localized notice: the project's host cannot walk through links, so the search left them out
  readonly linksNotSearched?: string;
  // files left out because Windows programs open their names as other files or devices (a name ending in a dot or a space, NUL)
  readonly openedElsewhere?: true;
}

export interface SearchFocus {
  readonly replace: boolean;
  // Find in Folder: the folder as VS Code's files-to-include entry
  readonly include?: string;
}

// matchIds: dismissed matches; files: dismissed files, which stay out until Refresh
export interface SearchDismissRequest {
  readonly searchId: number;
  readonly matchIds: readonly number[];
  readonly files: readonly SearchFileKey[];
}

export type SearchCopyTarget =
  | { readonly kind: 'matches'; readonly matchIds: readonly number[] }
  | { readonly kind: 'files'; readonly files: readonly SearchFileKey[] }
  | { readonly kind: 'all' };

export interface SearchCopyRequest {
  readonly searchId: number;
  readonly target: SearchCopyTarget;
}

export interface SearchConfirmReplaceRequest {
  readonly occurrences: number;
  readonly files: number;
  readonly replacement: string;
}

// matchIds: main's ids of the searchId's matches in closed project files; an open buffer's match is refused
export interface SearchReplaceRequest {
  readonly searchId: number;
  readonly replacement: string;
  readonly preserveCase: boolean;
  readonly matchIds: readonly number[];
}

// changed: a match is no longer at its range with its text; readOnly: not valid UTF-8 without a BOM, or too large;
// openInEditor: the file has an editor buffer now; conflict: the file changed while it was written; timedOut: the regex
// took too long on the file's text; unsupportedRegex: ripgrep's engine took the pattern but JavaScript cannot compile it
export type SearchSkipReason = 'changed' | 'readOnly' | 'openInEditor' | 'conflict' | 'timedOut' | 'unsupportedRegex';

// A closed file Replace did not write; failed: the write itself failed, with the file system's message.
export type SearchReplaceSkip =
  | { readonly relativePath: string; readonly reason: SearchSkipReason }
  | { readonly relativePath: string; readonly reason: 'failed'; readonly message: string };

export interface SearchReplaceResult {
  readonly replacedFiles: number;
  readonly replacedCount: number;
  readonly skipped: readonly SearchReplaceSkip[];
}

// matchIds: matches of one file or buffer of the search
export interface SearchPreviewRequest {
  readonly searchId: number;
  readonly replacement: string;
  readonly preserveCase: boolean;
  readonly matchIds: readonly number[];
}

// ok: the preview tab shows; otherwise why the file cannot be previewed, as Replace would skip it
export type SearchPreviewResult = { readonly ok: true } | { readonly ok: false; readonly reason: SearchSkipReason };

// openNewSearchEditor: the view opens a Search Editor with its current inputs (searchEditor:open-new from 'blank')
export type SearchViewCommand =
  | 'focusNextResult'
  | 'focusPreviousResult'
  | 'toggleQueryDetails'
  | 'refresh'
  | 'clearResults'
  | 'collapseAll'
  | 'expandAll'
  | 'viewAsTree'
  | 'viewAsList'
  | 'openNewSearchEditor';
export type SearchEditorCommand =
  | 'rerun'
  | 'focusInput'
  | 'focusIncludes'
  | 'focusExcludes'
  | 'toggleMatchCase'
  | 'toggleWholeWord'
  | 'toggleRegex'
  | 'toggleContextLines'
  | 'increaseContextLines'
  | 'decreaseContextLines'
  | 'selectAllMatches'
  | 'deleteFileResults'
  | 'toggleQueryDetails'
  | 'focusNextResult'
  | 'focusPreviousResult';

export type SearchCommandMessage =
  | { readonly target: 'view'; readonly command: SearchViewCommand }
  | { readonly target: 'editor'; readonly tabId: string; readonly command: SearchEditorCommand };

// The Search settings the shell applies; main republishes ShellState when one changes.
export interface ShellSearchSettings {
  readonly mode: (typeof SEARCH_MODES)[number];
  readonly searchOnType: boolean;
  readonly searchOnTypeDebouncePeriod: number;
  readonly sortOrder: SearchSortOrder;
  readonly collapseResults: (typeof SEARCH_COLLAPSE_RESULTS)[number];
  readonly showLineNumbers: boolean;
  readonly seedOnFocus: boolean;
  readonly seedWithNearestWord: boolean;
  readonly useReplacePreview: boolean;
  readonly defaultViewMode: SearchViewMode;
  readonly actionsPosition: (typeof SEARCH_ACTIONS_POSITIONS)[number];
  readonly searchEditor: { readonly doubleClickBehaviour: (typeof SEARCH_EDITOR_DOUBLE_CLICK)[number]; readonly focusResultsOnSearch: boolean };
}

// damocles.desktop.projects.view: one list, or one group per authority
export type ProjectsView = (typeof PROJECTS_VIEWS)[number];

// The grouped view's groups, by authority key ('local' for this computer).
export interface ShellProjectGroups {
  // 'local' and the authority of every shown project, in the stored group order
  readonly order: readonly string[];
  // the collapsed groups among order
  readonly collapsed: readonly string[];
}

// Files' Open as project: a folder of a project (or of its shown worktree) by root key and relative path.
export interface OpenAsProjectRequest {
  readonly projectKey: string;
  readonly relativePath: string;
}

// added: false when the folder was a project already, which is selected instead
export interface OpenAsProjectResult {
  readonly projectKey: string;
  readonly added: boolean;
}

// The most keys a reorder may name; far above any project list a sidebar shows.
export const MAX_REORDER_KEYS = 10_000;

// damocles.desktop.sidebar.*, republished on every change
export interface ShellSidebarSettings {
  // section title actions show whenever the section is expanded, not only while it is hovered or holds focus
  readonly alwaysShowHeaderActions: boolean;
}

// damocles.desktop.chats.tagColors' valid entries, by tag name; a tag without one shows defaultTagColor
export type ShellTagColors = Readonly<Record<string, TagColor>>;

// A remote host's engine: the daemon's core phase, or restarting while a Restart the user asked for is in flight.
export interface ShellEngine {
  readonly authority: string;
  // the host's name as this computer names it
  readonly name: string;
  readonly state: 'starting' | 'running' | 'restarting' | 'halted';
}

// A saved remote host as the sidebar and banners show it, named by this computer's host store.
export interface ShellHost {
  readonly hostId: string;
  readonly kind: 'ssh' | 'wsl' | 'container';
  // a container record's last known image and the SSH host it runs on
  readonly container?: { readonly origin: 'devcontainer' | 'attach'; readonly image?: string; readonly via?: string };
  readonly authorityKey: string;
  readonly name: string;
  readonly color?: HostColor;
  readonly os?: ShellPlatform;
  readonly connection: ProjectConnection;
  // an attempt made without the user waits on a prompt ("Sign in to <name>")
  readonly signInNeeded: boolean;
  // Remove Damocles server ran on the host, by another device or as an automatic connect found it, until the next connect
  readonly removed?: HostRemoved;
  // the handshake's measured clock skew, present only past CLOCK_SKEW_WARN_MS
  readonly clockSkewMs?: number;
  // the reconnect loop's phase while the host is away; absent while connected, before its first connection and after Disconnect
  readonly reconnect?: HostReconnect;
  // the latest round trip and the last ten; absent before the first measurement
  readonly latency?: HostLatency;
  // a pending server switch on the host, or this app being too old for it
  readonly update?: HostUpdate;
  // the app's updater runs, so the update strip offers Check for updates; absent in the unpackaged app
  readonly canCheckForUpdates?: true;
  // the host still trusts a key line whose private key this computer no longer has (the marked-hosts banner)
  readonly revokePending?: true;
}

export type HostAttention = 'offline' | 'signIn';

// Why a repair of this computer's ~/.damocles failed, with the stage's own codes and params (FolderRepairFailureCode); notDeleted: the
// folder is private, but what kept names stays in it although others could read it, since a program has it open; freshOpen: the
// old folder is out of the way, but other accounts may still reach the new one; threw {reason}: the repair could not run at all.
export interface ShellHomeFailure {
  readonly code: 'notMadePrivate' | 'notDeleted' | 'stageFailed' | 'stillRunning' | 'otherMachines' | 'daemonRunning' | 'installInProgress' | 'quarantineFailed' | 'deleteFailed' | 'freshOpen' | 'threw';
  readonly params: Readonly<Record<string, string | number>>;
}
// The banner about this computer's ~/.damocles. read, write: other accounts can read it, or change something in it, with the
// first such entry, absent when no stage could look; pending: a repair of it is still needed, hosts the other machines that ran
// Damocles from a shared home when one did not finish. checking: the fresh folder is looked at again. repaired: another app had
// repaired it before this one's repair changed anything. A result tells what every run until then did: exposed, what they deleted
// because others could read it, and as configTokens the config files others could read, which stay; kept, what they could not
// delete; the move, once the folder moved. heldOpen (Windows): another account may still change the permissions of the old folder,
// the quarantine once it moved.
export type ShellPrivateHome = { readonly folder: string } & (
  | { readonly phase: 'read' | 'write'; readonly evidence?: FolderRepairEvidence }
  | { readonly phase: 'pending'; readonly hosts: readonly string[] }
  | { readonly phase: 'readRunning' | 'writeRunning' | 'checking' }
  | { readonly phase: 'repaired'; readonly exposed?: readonly ExposedSecret[] }
  | { readonly phase: 'readDone'; readonly exposed: readonly ExposedSecret[] }
  | { readonly phase: 'readFailed'; readonly failure: ShellHomeFailure; readonly exposed: readonly ExposedSecret[]; readonly kept?: readonly ExposedSecret[] }
  | ({ readonly phase: 'writeDone' } & ShellFreshStart)
  | ({ readonly phase: 'writeFailed'; readonly failure: ShellHomeFailure } & ShellFreshStart)
);
type ShellFreshStart = { readonly exposed?: readonly ExposedSecret[]; readonly kept?: readonly ExposedSecret[]; readonly heldOpen?: true } & Partial<FolderRepairQuarantine>;
// makePrivate: the read repair; startFresh: the write repair, once the user confirmed main's question; tryAgain: the failed one
// again, unasked, or once the folder moved only a look at the fresh one; dismiss: Not now and Close.
export const PRIVATE_HOME_ACTIONS = ['makePrivate', 'startFresh', 'tryAgain', 'dismiss'] as const;
export type PrivateHomeAction = (typeof PRIVATE_HOME_ACTIONS)[number];

/** What a host's connection banners say: an attempt waiting for the user to sign in, else the host being away. */
export function hostAttention(host: Pick<ShellHost, 'connection' | 'signInNeeded'>): HostAttention | undefined {
  if (host.signInNeeded) return 'signIn';
  return host.connection === 'offline' || host.connection === 'failed' ? 'offline' : undefined;
}

/**
 * The notice of a capture under a chat's screenshot grant, named only from this computer's records: chat, the granting chat's
 * title as main's chat list has it ('' while it has none); origin, `local` or the remote host's authority; host, a remote
 * chat's host as the host store names it.
 */
export interface ShellScreenshotNotice {
  readonly id: string;
  readonly chat: string;
  readonly origin: string;
  readonly host?: { readonly name: string; readonly color?: HostColor };
}

// What the shell reports holding the notice open: the pointer, or keyboard focus, inside it.
export const SCREENSHOT_NOTICE_HOLDS = ['pointer', 'focus'] as const;
export type ScreenshotNoticeHold = (typeof SCREENSHOT_NOTICE_HOLDS)[number];

export interface ShellState {
  // counts the states main gave this page; a chat list or search names the one its project key came from
  readonly revision: number;
  readonly locale: ShellLocale;
  readonly platform: ShellPlatform;
  readonly windowState: ShellWindowState;
  readonly projects: readonly ShellProject[];
  // projectKey is absent until main knows a project: before the core starts and nothing is selected yet
  readonly selected: { readonly projectKey?: string; readonly chatId?: string };
  // a chat view covers the chat slot: the selected chat, or another project's kept while the project's core opens its own;
  // false while none is selected or the kept one is withheld (keptChatWithheld), and the slot shows the shell's placeholder
  readonly chatViewShown: boolean;
  // the shown chat view's page's modal layers, whose scrims the chat slot's gutter continues; none while no view shows
  readonly chatModal: ModalLayers;
  // the breadcrumb's chat; title is absent until main has read it, and '' for a chat with no title yet; design as its chat list row has it
  readonly selectedChat?: { readonly id: string; readonly title?: string; readonly status: ChatStatus; readonly design?: ShellChat['design'] };
  // by project key, every project of the list (D31)
  readonly shownFolders: { readonly [projectKey: string]: ShownFolder };
  readonly effectiveTheme: 'dark' | 'light';
  readonly layout: ShellLayout;
  readonly viewState: ShellViewState;
  // bumped when main replaces the layout itself (a chat switch, Restore default layout, a picked theme's arrangement); the
  // shell's own reports never bump it
  readonly layoutRevision: number;
  // why layoutRevision last changed, read only when it changes: 'switch' applies the new sizes at once, 'replace' glides
  readonly layoutCause: 'switch' | 'replace';
  // rem the theme editor dock takes at the window's right edge, under the title bar; 0 while it is closed. Below 48rem of
  // window width the dock covers the window instead.
  readonly dockInset: number;
  // Peek at the window hides the dock that covers it until the peek bar's button or Escape
  readonly dockPeek: boolean;
  // safe start for this run: the Damocles theme shows, and the banner says why
  readonly safeStart?: { readonly reason: 'launch' | 'crashLoop' | 'reset' };
  // this computer's ~/.damocles while another account can reach it, its repair runs or its result shows; absent while private,
  // once the user closed the result, and until the next launch once they chose Not now
  readonly privateHome?: ShellPrivateHome;
  // the keep-changes banner of an agent's on-the-fly theme change; absent while none shows
  readonly keepChanges?: KeepChangesState;
  // a theme card's proposal paints the window (Show in window); absent while none does
  readonly themeProposal?: ThemeProposalStrip;
  // a capture under a chat's screenshot grant while another chat shows in the chat slot; main closes it after a few seconds
  readonly screenshotNotice?: ShellScreenshotNotice;
  // main's theme revision (PanelTheme.revision), which the page acknowledges on SHELL_CHANNELS.themeApplied once painted
  readonly themeRevision: number;
  // the shown look's wallpapers, which the shell draws under its panes; absent while none shows
  readonly wallpapers?: readonly ShellWallpaper[];
  // why moving wallpapers show their still frame now (main/themes/appearance.ts wallpaperMotion); empty while they play
  readonly wallpaperPaused?: readonly string[];
  // the project characters the shown theme and the pins give; absent while every project shows its letter
  readonly characters?: ShownCharacters;
  // display labels of menu accelerators, e.g. "Ctrl+N"
  readonly shortcuts: {
    readonly newChat: string;
    readonly newChatInWorktree: string;
    readonly toggleSidebar: string;
    readonly settings: string;
    readonly quickOpen: string;
    readonly toggleTerminal: string;
    readonly newTerminal: string;
    readonly splitTerminal: string;
    readonly closeEditor: string;
    readonly moveTabLeft: string;
    readonly moveTabRight: string;
    readonly searchAgain: string;
    readonly toggleQueryDetails: string;
    readonly focusNextSearchResult: string;
    readonly editorMenu: Readonly<Record<EditorMenuShortcut, string>>;
  };
  readonly notifications: NotificationBell;
  // the engine stopped after its fourth crash in 5 minutes and waits for Restart Engine
  readonly engineHalted: boolean;
  // each remote host's engine, the daemon's core as main last heard of it
  readonly engines: readonly ShellEngine[];
  // the saved SSH hosts, WSL distros and containers
  readonly hosts: readonly ShellHost[];
  readonly search: ShellSearchSettings;
  readonly sidebar: ShellSidebarSettings;
  readonly tagColors: ShellTagColors;
  // present while MAX_TAG_COLORS tags have a color, so main gives a tag with none no color
  readonly tagColorsFull?: true;
  readonly projectsView: ProjectsView;
  readonly projectGroups: ShellProjectGroups;
  // absent while no Locate… or Retry of a project that is not selected was refused or paused (main/relocation-notice.ts)
  readonly relocationNotice?: ShellRelocationNotice;
  // the selected project's Chats lists (chat-lists.json); absent while no project is selected
  readonly chatList?: ShellProjectChatLists;
  // the starred chats of every project `projects` lists, on any host (chat-lists.json), the first leftmost
  readonly starred: readonly ShellStarredChat[];
  // the groups that hold a chat of `starred`, in strip order
  readonly starredGroups: readonly ShellStarredGroup[];
  // the tone a newGroup edit gives its group, over every saved group, those of unlisted projects included
  readonly nextGroupTone: TagColor;
}

export interface ShellProjectChatLists {
  readonly projectKey: string;
  // worktree ids, the first on top; groups it does not name lead, newest first
  readonly worktreeOrder: readonly string[];
}

export interface ShellStarredChat {
  readonly id: string;
  readonly projectKey: string;
  // the title main last read from the catalog or saved with the star, '' for an untitled chat; absent until main saw one
  readonly title?: string;
  // the chat's host has no running core to ask: no connection, or its core is starting or halted
  readonly offline?: true;
  // the chat's run state, as its Chats row shows it; absent while offline
  readonly status?: ChatStatus;
  // as ShellChat's
  readonly draft?: true;
  readonly draftTitle?: string;
  // its group's id; a group's chats are contiguous in `starred`
  readonly groupId?: string;
}

/** A group of starred tabs: its chip leads its chats in the strip. */
export interface ShellStarredGroup {
  readonly id: string;
  // absent for an unnamed group, whose chip shows a dot
  readonly name?: string;
  readonly color: TagColor;
  readonly collapsed: boolean;
}

/**
 * A change to the starred chats' order or groups, by chat and group id. Main refuses, saving nothing: one naming a chat that is not
 * starred or a group it does not hold, a `move` before itself, a `newGroup` with itself, a `removeFromGroup` of an ungrouped chat,
 * and an `unstarGroup` naming none of the group's chats. A `before` in another group than the one the moved chats end in stands for
 * that whole group.
 */
export type StarredEdit =
  // the chat lands before `before`, or last when null, in groupId's group or in none; then its group's chats gather at the
  // group's first chat
  | { readonly kind: 'move'; readonly chatId: string; readonly before: string | null; readonly groupId: string | null }
  // the group's chats go together before `before`, or last when null; a `before` of its own changes nothing and saves
  | { readonly kind: 'moveGroup'; readonly groupId: string; readonly before: string | null }
  // a new unnamed group of the chat, in the first TAG_TONES tone no group uses (accent when all are); a grouped chat first leaves
  // its group to just after it. `with`: another chat that joins it just after the chat, leaving its own group (hold to group)
  | { readonly kind: 'newGroup'; readonly chatId: string; readonly with?: string }
  // the chat joins the group last, and the group expands
  | { readonly kind: 'addToGroup'; readonly chatId: string; readonly groupId: string }
  // the grouped chat goes to just after its group
  | { readonly kind: 'removeFromGroup'; readonly chatId: string }
  | { readonly kind: 'setCollapsed'; readonly groupId: string; readonly collapsed: boolean }
  // the group goes and its chats stay where they are
  | { readonly kind: 'ungroup'; readonly groupId: string }
  // the group's chats of chatIds, which its confirm named, are unstarred; its other chats stay starred, ungrouped, and the group goes
  | { readonly kind: 'unstarGroup'; readonly groupId: string; readonly chatIds: readonly string[] }
  // the group's name within MAX_STAR_GROUP_NAME_CHARS; main trims it, and blank is an unnamed group; and its color
  | { readonly kind: 'editGroup'; readonly groupId: string; readonly name: string; readonly color: TagColor };

export interface StarredEditResult {
  readonly saved: boolean;
  // a saved newGroup's group
  readonly groupId?: string;
}

// Worktree ids a project's saved group order holds.
export const MAX_WORKTREE_ORDER = 200;
// Starred chats, across every project and host.
export const MAX_STARRED_CHATS = 100;
// Characters of a starred group's name; a longer one is cut.
export const MAX_STAR_GROUP_NAME_CHARS = 50;
// Characters of a starred group's id (a randomUUID); with `addToGroup:` it stays within the overlay's MAX_OVERLAY_ID_LENGTH.
export const MAX_STAR_GROUP_ID_LENGTH = 64;
export const isStarGroupId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_STAR_GROUP_ID_LENGTH;

// CSS px relative to the window's content area; main scales by the shell's zoom factor.
export interface ContentBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ShellPageMotion {
  readonly visible: boolean;
  readonly reducedMotion: boolean;
}

/** A page motion report, or undefined for anything but two booleans. */
export function parsePageMotion(raw: unknown): ShellPageMotion | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { visible, reducedMotion } = raw as Record<string, unknown>;
  return typeof visible === 'boolean' && typeof reducedMotion === 'boolean' ? { visible, reducedMotion } : undefined;
}

// The page area also carries its card's inner corner radius in CSS px, which main rounds the page view's corners to.
export interface BrowserPageArea extends ContentBounds {
  readonly radius: number;
}

// removed: false when the user cancelled a question, which changed nothing
export type RemoveProjectResult = { readonly ok: true; readonly removed: boolean } | { readonly ok: false; readonly reason: string };

export interface DamoclesShellApi {
  getState(): Promise<ShellState>;
  // full snapshot on every change; returns the unsubscribe
  onState(listener: (state: ShellState) => void): () => void;
  addProject(): Promise<void>;
  removeProject(key: string): Promise<RemoveProjectResult>;
  // Locate… on a missing or unavailable project; its outcome shows on the project's row (ShellProject.relocation)
  locateProject(key: string): Promise<void>;
  // Retry on a paused relocation of the project
  retryRelocation(key: string): Promise<void>;
  // Stop moving, once the user confirmed: abandons the project's paused relocation, leaving what moved where it landed
  abandonRelocation(key: string): Promise<void>;
  // Project look…: the dialog in the overlay, then what was saved
  projectLook(key: string): Promise<ProjectLookResult>;
  // selects the project's last viewed chat while it exists, once it is gone the top of its Chats list, else a new chat; a new
  // chat in a project never viewed
  selectProject(key: string): Promise<void>;
  grantTrust(key: string): Promise<void>;
  // stateRevision: the ShellState the key came from. null: the project has left main's list since that state, and main has
  // sent the state without it.
  listChats(projectKey: string, stateRevision: number): Promise<ShellChatList | null>;
  searchChats(projectKey: string, query: string, stateRevision: number): Promise<ShellChatList | null>;
  onChatsChanged(listener: (projectKey: string) => void): () => void;
  // a chat of the selected project, or a starred chat of another listed project, which selects its project and connects its host
  selectChat(chatId: string, options?: SelectChatOptions): Promise<SelectChatResult>;
  // a new chat in projectKey, or in the selected project when omitted; worktree: the New menu's opt-in (D30), never Ctrl+N
  newChat(projectKey?: string, worktree?: NewChatWorktree): Promise<void>;
  // Chat: New Chat in This Worktree for a live chat worktree of the project; resolves once the new chat is selected
  newChatInWorktree(request: NewChatInWorktreeRequest): Promise<void>;
  chatsWorktreeOptions(projectKey: string): Promise<ChatsWorktreeOptions>;
  // resolves after the state holding the new ShownFolder and its Files place
  showFolder(request: ShowFolderRequest): Promise<void>;
  worktreeFinish(request: WorktreeFinishRequest): Promise<void>;
  renameChat(chatId: string, name: string): Promise<ChatMutationResult>;
  // null removes the tag
  tagChat(chatId: string, tag: string | null): Promise<ChatMutationResult>;
  // only the user's explicit pick; resolves once main wrote it, and the next state's tagColors shows it
  setTagColor(tag: string, color: TagColor): Promise<void>;
  // the shell has already asked the user to confirm; deleteArtifacts: the chat's own artifacts go too, after its session file
  deleteChat(chatId: string, deleteArtifacts?: true): Promise<ChatMutationResult>;
  // a listed project's worktree group order, worktree ids only, at most MAX_WORKTREE_ORDER; resolves whether main saved it, and
  // the next state's chatList, after the answer, shows it, or the saved one after a refused or failed write
  setWorktreeOrder(projectKey: string, order: readonly string[]): Promise<boolean>;
  // a stored chat's star, or a listed new chat's by its new:<panelId> id, a new star last; resolves once main wrote it, and the
  // next state's starred shows it. Main tells the user why it refused a star (a host with no connection, MAX_STARRED_CHATS
  // reached); an unstar needs no connection.
  setStarred(chatId: string, starred: boolean): Promise<void>;
  // resolves whether main saved the edit, and the next state's starred and starredGroups show what is saved either way
  editStarred(edit: StarredEdit): Promise<StarredEditResult>;
  // the chat's own artifacts; undefined when its core lacks artifacts.gallery or the setting is off, and no checkbox shows
  chatArtifacts(chatId: string): Promise<SessionArtifactsSummary | undefined>;
  // a design chat row's Export design…; main resolves the row's design and runs the export
  exportDesign(chatId: string): Promise<void>;
  // shows a menu or dialog in the overlay and resolves with the user's answer
  requestOverlay(request: OverlayRequest): Promise<OverlayAnswer>;
  // The Graph's commit card. Opens it without taking focus, or puts it in place of the open card, which resolves replaced;
  // resolves once it closed, with why
  commitFlyout(request: CommitFlyoutRequest): Promise<CommitFlyoutClosed>;
  // the card's new content (details, CI, merged, refs) with its anchor, only when its content changed; main drops it unless
  // repoId and hash are the open or waiting card's
  updateCommitFlyout(update: CommitFlyoutRequest): void;
  // the card's anchor alone, once a frame as the history scrolls or the window resizes; dropped as an update is
  moveCommitFlyout(move: CommitFlyoutMove): void;
  closeCommitFlyout(): void;
  // keyboard focus into the open card, which focuses its first control; nothing before the card is on screen
  focusCommitFlyout(): void;
  // the card's Try again on a failed CI read; returns the unsubscribe
  onCommitFlyoutRetry(listener: (target: CommitFlyoutTarget) => void): () => void;
  // keyboard focus left the card for the shell page: focus the history row (backward), or ask for the Tab that goes on from
  // the history (forward); returns the unsubscribe
  onCommitFlyoutLeft(listener: (left: CommitFlyoutLeft) => void): () => void;
  // pops the application menu up at a point in CSS px
  openAppMenu(anchor: { readonly x: number; readonly y: number }): Promise<void>;
  toggleTheme(): Promise<void>;
  // a new engine replaces the halted or running one (the Restart Engine command)
  // authority names a remote host's engine; none restarts the local one
  restartEngine(authority?: string): Promise<void>;
  // Remote hosts (ShellState.hosts)
  // null: main could not save the name, which it logged
  renameHost(hostId: string, name: string): Promise<NameCheck | null>;
  // resolves once main opened the Connect dialog on the host's card with its name field open
  renameHostOnCard(hostId: string): Promise<void>;
  // resolves once the host's card, opened as a popover under anchor (shell CSS px), closed
  showHostCard(hostId: string, anchor: OverlayRect): Promise<void>;
  // resolves once main opened the Connect dialog on its host list
  openConnect(): Promise<void>;
  // resolves once main opened the Connect dialog on the host's folder browser (connecting it first)
  openHostFolder(hostId: string): Promise<void>;
  reconnectHost(hostId: string): Promise<void>;
  signInHost(hostId: string): Promise<void>;
  // resolves once the key-replacement dialog on every marked host, or on hostId alone, closed
  replaceHostKeys(hostId?: string): Promise<void>;
  showHostLog(hostId: string): Promise<void>;
  switchHostWhenIdle(hostId: string): Promise<void>;
  // false: the user cancelled main's confirmation
  switchHostNow(hostId: string): Promise<boolean>;
  // project rail; each resolves once main wrote it, and the next state shows it
  setProjectsView(view: ProjectsView): Promise<void>;
  setProjectGroupCollapsed(group: string, collapsed: boolean): Promise<void>;
  // false: order is not every shown project key once, or the write failed; nothing was written, and only the shell tells the user
  reorderProjects(order: readonly string[]): Promise<boolean>;
  // false: groupOrder is not every key of projectGroups.order once, or the write failed; nothing was written
  reorderProjectGroups(groupOrder: readonly string[]): Promise<boolean>;
  // the folder's project is selected once this resolves; null: it failed, and a toast told the user
  openAsProject(request: OpenAsProjectRequest): Promise<OpenAsProjectResult | null>;
  // WSL: the distros for Reopen in WSL...'s pick
  listWslDistros(): Promise<readonly WslDistroInfo[]>;
  // no distro: a WSL UNC project in its own distro; a distro: a Windows-drive folder through /mnt in that distro. The new
  // project is selected once this resolves ok; the local project and its chats stay
  reopenInWsl(projectKey: string, distro?: string): Promise<ReopenInWslResult>;
  dismissWslNotice(projectKey: string): Promise<void>;
  // Dev Containers: Reopen in Container, and Rebuild Container's confirmation
  reopenInContainer(projectKey: string): Promise<ReopenInContainerResult>;
  rebuildContainer(projectKey: string): Promise<void>;
  toggleSidebar(): Promise<void>;
  // resolves once main showed the sidebar; the state that says so follows
  showSidebar(): Promise<void>;
  windowControl(control: WindowControl): Promise<void>;
  // the title-bar gear; resolves once main started opening the modal
  openSettings(section?: SettingsSectionId): Promise<void>;
  // the chat pane's slot rectangle; main places the selected chat's view there
  reportContentBounds(bounds: ContentBounds): void;
  // the theme editor dock's slot, or null while none shows; main places the dock's view there
  reportThemeDockBounds(bounds: ContentBounds | null): void;
  // whether the page is visible (hidden while the window is covered or minimized) and the OS asks for reduced motion
  reportPageMotion(motion: ShellPageMotion): void;
  // the page's IANA time zone, which theme schedules are evaluated in
  reportTimeZone(zone: string): void;
  // ends Peek at the window: the dock shows again
  endThemeDockPeek(): Promise<void>;
  // the safe-start banner's Use my theme: the theme shows again for this run
  useMyTheme(): Promise<void>;
  privateHomeAction(action: PrivateHomeAction): Promise<void>;
  // the keep-changes banner's Keep: the change stays; Revert: the look from before the first change returns
  keepThemeChanges(): Promise<void>;
  revertThemeChanges(): Promise<void>;
  // the Show in window strip's Stop showing: the window shows the current theme again and the card's toggle turns off
  stopShowingProposal(): Promise<void>;
  // the screenshot notice of `id`: Revoke ends its chat's grant and closes it, Dismiss only closes it
  revokeScreenshotGrant(id: string): Promise<void>;
  dismissScreenshotNotice(id: string): Promise<void>;
  // the pointer or keyboard focus entered (held) or left the notice of `id`; main counts its time only while nothing holds it
  holdScreenshotNotice(id: string, reason: ScreenshotNoticeHold, held: boolean): void;
  // the preload applied main's theme message of `revision` to the page, after the page's own copy of it
  onThemeRevision(listener: (revision: number) => void): () => void;
  // the page painted ShellState.themeRevision `revision`
  reportThemeApplied(revision: number): void;
  // the sidebar's width, tools dock, Source control's View & Sort and the Chats grouping; main keeps the sidebar's visibility
  reportSidebarLayout(layout: ShellSidebarLayout, scope: ShellLayoutScope | null): void;
  // one key of the view state, with the revision ShellViewState gave it
  saveViewState(save: ShellViewStateSave): void;
  // the grid's sash sizes; main keeps the slots, visibility and maximized pane
  reportGridSizes(sizes: ShellGridSizes, scope: ShellLayoutScope | null): void;
  // the shell part holding keyboard focus, null when focus left the shell's parts
  reportFocusedPart(part: ShellFocusPart | null): void;
  onFocusPart(listener: (part: ShellFocusPart) => void): () => void;
  // Layout grid; each resolves once main published the new layout in ShellState
  layoutMove(pane: GridPane, slot: GridSlot): Promise<void>;
  toggleEditor(): Promise<void>;
  toggleTerminal(): Promise<void>;
  toggleMaximize(pane: GridPane): Promise<void>;
  // Editor pane
  getEditorState(): Promise<ShellEditorState>;
  // returns the unsubscribe
  onEditorState(listener: (state: ShellEditorState) => void): () => void;
  getDocument(documentId: string): Promise<ShellDocumentContent>;
  onDocumentChanged(listener: (change: EditorDocumentChange) => void): () => void;
  openEditor(request: EditorOpenRequest): Promise<EditorOpenResult>;
  editorTab(request: EditorTabRequest): Promise<void>;
  moveEditorTab(request: EditorMoveTabRequest): Promise<boolean>;
  // throttled by the caller to at most one per EDITOR_EDIT_THROTTLE_MS per document
  reportEdit(edit: EditorEditReport): void;
  saveDocument(request: EditorTextRequest): Promise<EditorSaveResult>;
  saveDocumentAs(request: EditorTextRequest): Promise<EditorSaveResult>;
  resolveConflict(request: EditorConflictRequest): Promise<EditorConflictResult>;
  formatDocument(request: EditorFormatRequest): Promise<EditorFormatReply>;
  reportFormatFailure(failure: EditorBuiltinFormatFailure): void;
  openEditorLink(request: EditorOpenLink): void;
  reportSelection(report: EditorSelectionReport): void;
  mentionTab(tabId: string): Promise<void>;
  uploadMergeInputs(tabId: string): Promise<ScmMergeInputsResult>;
  completeUploadMerge(tabId: string): Promise<void>;
  setFocusOverlay(open: boolean): Promise<void>;
  // true: the page took keyboard focus; false: keep focus where it is
  focusPage(request: EditorFocusPageRequest): Promise<boolean>;
  onEditorCommand(listener: (command: EditorCommand) => void): () => void;
  // answer each with editorFlushed(requestId) after formatting the named documents and sending every pending edit
  onEditorFlush(listener: (request: EditorFlushRequest) => void): () => void;
  editorFlushed(requestId: string): void;
  // answer each with reportEdit carrying the document's whole buffer
  onEditorResync(listener: (documentId: string) => void): () => void;
  onEditorFocusAsk(listener: (ask: number) => void): () => void;
  onEditorFocus(listener: (focus: EditorFocus) => void): () => void;
  onEditorReveal(listener: (reveal: EditorReveal) => void): () => void;
  // Browser tabs
  browserAction(request: BrowserActionRequest): Promise<void>;
  navigateBrowser(request: BrowserNavigateRequest): Promise<boolean>;
  // the active browser tab's page area in CSS px, null while no browser tab shows one
  reportBrowserBounds(area: BrowserPageArea | null): void;
  // Design preview tabs; a failure main reports is a toast
  setDesignPreview(request: DesignPreviewSet): Promise<void>;
  designPreviewAction(request: DesignPreviewActionRequest): Promise<void>;
  // the active design tab's frame, null while no design tab shows one; sent per frame, never debounced
  reportDesignPreviewBounds(area: DesignPreviewArea | null): void;
  // HTML preview tabs; a failure main reports is a toast
  htmlPreviewAction(request: HtmlPreviewActionRequest): Promise<void>;
  // the active HTML preview tab's page card, null while none shows one ready (hidden, inactive, unmounted, not ready)
  reportHtmlPreviewBounds(area: HtmlPreviewArea | null): void;
  // File viewer tabs; a failure main reports is a toast
  viewerAction(request: ViewerActionRequest): Promise<void>;
  // the active viewer tab's card, null while none shows one (hidden, inactive, unmounted)
  reportViewerBounds(area: ViewerArea | null): void;
  onDesignReplay(listener: (progress: DesignReplayProgress) => void): () => void;
  // Markup (PD-12): while it is on for a tab, main keeps the tab's view hidden; a failed send rejects after main's toast
  designFreeze(tabId: string): Promise<DesignFreeze>;
  designMarkupEnter(tabId: string): Promise<void>;
  designMarkupExit(tabId: string): Promise<void>;
  designMarkupSend(request: DesignMarkupSendRequest): Promise<DesignMarkupSent>;
  // Tweaks (PD-13): applied through main's insertCSS only, never a file; a refused Keep rejects after main's toast
  designTweakApply(request: DesignTweakApplyRequest): Promise<void>;
  designTweakReset(tabId: string): Promise<void>;
  designTweakKeep(request: DesignTweakKeepRequest): Promise<void>;
  designLastFrame(tabId: string): Promise<string | null>;
  onDesignPreviewClosed(listener: (tabId: string) => void): () => void;
  // Artifact tabs; a failure main reports is a toast. Close is editorTab's close.
  artifactAction(request: ArtifactActionRequest): Promise<void>;
  // the active artifact tab's page area, null while none shows one; sent per frame, never debounced
  reportArtifactBounds(area: ArtifactArea | null): void;
  artifactLastFrame(tabId: string): Promise<string | null>;
  // Gallery tabs: noChat, no loaded chat of the tab's project to ask; updateServer, its host's daemon lacks artifacts.gallery
  artifactGalleryList(tabId: string): Promise<ArtifactList | 'noChat' | 'updateServer'>;
  artifactGalleryThumbnail(tabId: string, artifactId: string): Promise<string | undefined>;
  artifactGalleryOpen(tabId: string, artifactId: string): Promise<void>;
  artifactGalleryAttach(tabId: string, artifactId: string): Promise<void>;
  // sent only after the user confirmed
  artifactGalleryDelete(tabId: string, artifactId: string): Promise<ArtifactDeleteResult>;
  // Export…, Import and a dropped bundle, through the tab's host chat; main reports every failure as a toast
  artifactGalleryExport(tabId: string, artifactId: string): Promise<void>;
  artifactGalleryImport(tabId: string): Promise<void>;
  artifactGalleryImportFile(tabId: string, path: string): Promise<void>;
  onArtifactGalleryChanged(listener: (tabId: string) => void): () => void;
  // Files
  listFiles(request: FilesListRequest): Promise<FilesListResult>;
  filesCollapsed(folder: FileRef): void;
  createFile(request: FilesCreateRequest): Promise<FilesMutationResult>;
  renameFile(request: FilesRenameRequest): Promise<FilesMutationResult>;
  deleteFiles(files: FileRefs): Promise<FilesDeleteManyResult>;
  copyFilePaths(files: FileRefs, relative: boolean): Promise<void>;
  revealFile(file: FileRef): Promise<void>;
  mentionFiles(files: FileRefs): Promise<void>;
  onFilesChanged(listener: (change: FilesChanged) => void): () => void;
  copyFilesIn(request: FilesCopyInRequest): Promise<FilesTransferStartResult>;
  pickFilesToCopyIn(folder: FileRef): Promise<FilesTransferStartResult>;
  dropFilesRow(request: FilesDropRowRequest): Promise<FilesTransferStartResult>;
  setFilesClipboard(request: FilesClipboardSetRequest): Promise<void>;
  clearFilesClipboard(): Promise<void>;
  pasteFiles(request: FilesPasteRequest): Promise<FilesPasteResult>;
  downloadFiles(files: FileRefs): Promise<FilesTransferStartResult>;
  cancelFilesTransfer(transferId: number): Promise<void>;
  onFilesTransferProgress(listener: (progress: FilesTransferProgress) => void): () => void;
  onFilesClipboardChanged(listener: (change: FilesClipboardChanged) => void): () => void;
  // webUtils.getPathForFile of each, '' for a File with no disk path
  pathsForFiles(files: readonly File[]): string[];
  // Quick Open in the overlay
  openQuickOpen(): Promise<void>;
  // the command palette in the overlay
  showCommands(): Promise<void>;
  // a pane drag past its threshold: main forwards it while the overlay's dropZones request is open
  reportDropZonesPointer(pointer: DropZonesPointer): void;
  // Search
  startSearch(request: SearchStartRequest): Promise<SearchStartResult>;
  cancelSearch(): Promise<void>;
  clearSearch(): Promise<void>;
  dismissSearch(request: SearchDismissRequest): Promise<void>;
  copySearchResults(request: SearchCopyRequest): Promise<void>;
  // a folder of Files: Find in Folder...
  findInFolder(folder: FileRef): Promise<void>;
  // each returns the unsubscribe
  onSearchResults(listener: (batch: SearchResultsBatch) => void): () => void;
  onSearchFileUpdate(listener: (update: SearchFileUpdate) => void): () => void;
  onSearchDone(listener: (done: SearchDone) => void): () => void;
  onSearchFocus(listener: (focus: SearchFocus) => void): () => void;
  onSearchCommand(listener: (message: SearchCommandMessage) => void): () => void;
  confirmReplace(request: SearchConfirmReplaceRequest): Promise<boolean>;
  replaceInFiles(request: SearchReplaceRequest): Promise<SearchReplaceResult>;
  previewReplace(request: SearchPreviewRequest): Promise<SearchPreviewResult>;
  // Search Editor
  openSearchEditor(request: SearchEditorOpenRequest): Promise<{ readonly tabId: string }>;
  setSearchEditorConfig(documentId: string, config: SearchEditorConfig): Promise<void>;
  runSearchEditor(documentId: string): Promise<void>;
  // send pending editor:edit first; main reads the body it holds
  openSearchEditorResult(request: SearchEditorOpenResultRequest): Promise<SearchEditorOpenResult>;
  onSearchEditorHighlights(listener: (highlights: SearchEditorHighlights) => void): () => void;
  getUpdate(): Promise<UpdateSnapshot>;
  // returns the unsubscribe
  onUpdate(listener: (snapshot: UpdateSnapshot) => void): () => void;
  // main refuses an action the current update state does not offer
  runUpdateAction(action: UpdateAction): Promise<void>;
  // the integrated terminal (terminal-channels.ts)
  readonly terminal: DamoclesTerminalApi;
  // source control (scm-channels.ts)
  readonly scm: DamoclesScmApi;
  // chat review tabs (review-channels.ts)
  readonly review: DamoclesReviewApi;
  readonly ports: DamoclesPortsApi;
  // Git hosting accounts of the project (forge-channels.ts)
  readonly forge: DamoclesForgeShellApi;
}
