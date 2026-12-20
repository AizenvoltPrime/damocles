// The core protocol's contract: what Damocles Core and desktop main send each other. Each side parses what it receives with
// these tables, so a message outside them is a protocol violation.

import type { PanelWorktreeStateEvent } from '../../core/chat-panel/panel-worktrees';
import type { ChatPermissions } from '../../core/permission-handler/types';
import type { ChatSetup, SetupRefusal } from '../../core/chat-panel/chat-setup';
import type { SessionBinding } from '../../core/chat-session';
import { EFFORT_LEVELS } from '../../shared/types/constants';
import { MAX_EXIT_CODE, MIN_EXIT_CODE } from '../../shared/types/terminal-attachment';
import { MAX_CI_ATTACHMENT_CHARS, MAX_COMMIT_ATTACHMENT_CHARS, MAX_COMMIT_LABEL_CHARS, MAX_MCP_RESOURCE_LABEL_CHARS, MAX_TERMINAL_ATTACHMENT_CHARS, type ChatAttachmentInput } from '../../shared/types/chat-attachment';
import type { CatalogResult } from '../../core/chat-panel/session-catalog';
import type { ChatActivity, TurnOutcome } from '../../core/pi-session/session-state';
import type { UsageThresholdCrossing } from '../../core/pi-session/usage-thresholds';
import type { EndedLeaseHolder } from '../../core/pi-session/session-store/session-lease';
import type { SessionFileWrite } from '../../core/pi-session/session-store/session-file-write';
import type { AskpassPaths } from '../../core/scm/askpass/askpass-server';
import type { CommitFailure } from '../../core/scm/repository';
import type { ForgeMirror } from '../../core/forge';
import { RELOCATION_STEPS, type Coded, type MovedFromCandidate, type PreflightAnswer, type PreflightRequest, type RelocationPauseAfter, type RelocationRequest, type RelocationView } from '../../core/project-relocation/types';
import { FORGE_AVATAR_MAX_BYTES } from '../../shared/forge/accounts';
import { MAX_FORGE_TOOL_TEXT_CHARS, type ForgeDescribeAnswer, type ForgeToolAnswer, type ForgeToolRequest, type RelayedForgeRequest } from '../../shared/forge/tools';
import { parseForgePageTarget, parseForgeToolDetails, type ForgePageTarget, type ForgeToolDetails } from '../../shared/forge/tool-details';
import type { PermissionDetail, PermissionUpdate } from '../../shared/types/permissions';
import { CONTROL_FILE_BLOCK_KINDS } from '../../shared/control-file-block';
import type { AvatarMime } from '../../core/forge/avatars';
import type { ForgeServerOverride } from '../../core/forge/types';
import { isCanonicalWebUrl } from '../../core/forge/server-url';
import type { BindingsChange, PrepareGitOperationInput, PrepareGitOperationResult, RepoAccountsInput } from '../../core/forge';
import type { CiChangedEvent, CiCommitStatus, CiLog, CiRepo, CiStatus } from '../../core/forge/ci-watch';
import type { CloneSearchOutcome, CloneTarget } from '../../core/forge/clone-picker';
import type { CreateRepositoryOutcome, ForkOutcome, MergeRequestPage, PublishAccountsView, PushAccessOutcome, PushedRepo } from '../../core/forge/publish';
import type { PushProtection } from '../../core/forge/branch-protection';
import type { BranchChangeResult } from '../../core/forge/branch-change';
import type { WorktreeMergeFacts } from '../../core/worktrees/merged';
import { MAX_OWNER_VALUE_CHARS, MAX_REPOSITORY_NAME_CHARS, MAX_TEMPLATE_CHARS, PUBLISH_VISIBILITIES, type PublishOwnersAnswerOf, type PublishVisibility } from '../../shared/forge/publish';
import { CLONE_EMPTY_REASONS, CLONE_PILLS, CLONE_PROTOCOLS, CLONE_SEARCH_ERRORS, CLONE_VISIBILITIES, MAX_CLONE_PASTE_CHARS, MAX_CLONE_QUERY_CHARS, type CloneAccount, type CloneAccountsView, type ClonePasteAnswer, type CloneRow, type CloneSource } from '../../shared/forge/clone';
import type { ForgeLinkTarget } from '../../shared/forge/links';
import { MAX_REFERENCE_NUMBER } from '../../shared/forge/references';
import { MAX_AUTHOR_EMAIL_CHARS, MAX_AUTHOR_KEYS, MAX_AUTHOR_NAME_CHARS, MAX_HISTORY_AUTHORS, type AuthorAvatars, type ContainingChange, type HistoryAuthor, type HistoryForgeContext } from '../../shared/forge/history';
import { MAX_PROTECTED_REMOTES, MAX_PROTECTION_PATTERN_CHARS, MAX_PROTECTION_PATTERNS, MAX_PROTECTION_RULES, type RemoteBranchProtection } from '../../shared/forge/branch-protection';
import { CI_STATES, MAX_CI_MATCH_REPOS, MAX_JOB_LOG_BYTES, type CiAction, type CiJobView, type CiPipelineView, type CiStepView, type CiTarget } from '../../shared/forge/ci';
import {
  FORGE_GIT_OPERATIONS,
  RESOLVE_HOWS,
  type ChooseAccountAnswer,
  type ChooseAccountRequest,
  type ChooseAccountRows,
  type HostDefaultsView,
  type RemoteEndpoint,
  type RemoteLocation,
  type RepoAccountOption,
  type RepoAccountsView,
  type RepoServerAccounts,
  type ResolveHow,
} from '../../shared/forge/bindings';
import type { RemoteOp, RemoteOutcome, RemoteOutcomeKind } from '../../core/scm/scm-service';
import type { WorkerName } from '../../platform/app-paths';
import type { PickFileOptions, PickFolderOptions, InputBoxOptions } from '../../platform/dialog-service';
import type { ActiveEditorContext, DiffSide, OpenFileOptions } from '../../platform/editor-service';
import type { TerminalToggle } from '../../platform/window-service';
import type { OpenFolder } from '../../platform/workspace-folders';
import { GIT_HOST, parseCredentialFields, parseCredentialOrigin, isCredentialValue, MAX_CREDENTIAL_PASSWORD_CHARS, MAX_CREDENTIAL_USERNAME_CHARS, MAX_REFUSED_MESSAGE_CHARS, PASSWORD_HASH, type GitCredentialAnswer, type GitCredentialFields, type ClientForges, type GitCredentialOrigin, type GitCredentialRequest } from '../../shared/git-credential';
import type { PageSpec } from '../../shared/panel-html';
import { brokerEnvOf, CLIENT_PENDING_REASONS, clientModelsOf, type ClientModels, MAX_BROKER_ENV_NAME_CHARS, MAX_BROKER_ENV_VALUE_CHARS, MAX_BROKER_ENV_VARS, MAX_BROKER_EXPIRES_IN_MS, MAX_GLOBAL_MEMORY_CONTENT_CHARS, MAX_GLOBAL_MEMORY_ID_CHARS, MAX_GLOBAL_MEMORY_LABEL_CHARS, MAX_GLOBAL_MEMORY_TAGS, MAX_HELD_MEMORY_QUEUES, MAX_PLAN_MODEL_ID_CHARS, MAX_PLAN_MODEL_IDS, MAX_RELAYED_MCP_TIMEOUT_MS, MAX_RELAYED_MEMORIES, MAX_STANDING_GLOBALS, relayedDigestOf, type BrokerAnswer, type BrowserToolAnswer, type ClientAuth, type ClientGlobalProfile, type ClientMcp, type ClientPolicy, type ClientUser, type GlobalMemoryListPage, type GlobalMemoryListRequest, type GlobalMemoryResolution, type GlobalMemorySearchFilters, type ListedGlobalMemory, type GlobalMemoryWrite, type HeldAuth, type HeldMemoryQueue, type RelayedGlobalMemory, type RelayedMcpServer, type SearchedGlobalMemory } from '../../shared/remote-user';
import type { RelayedServedFile, ServedFile, ServedFileAnswer } from '../../shared/served-file-url';
import { ENDPOINT_BODY_MAX_BYTES, ENDPOINT_CHUNK_MAX_BYTES, ENDPOINT_HANDLE_PATTERN, ENDPOINT_HEADERS_MAX, ENDPOINT_SUFFIX_MAX, ENDPOINT_URL_MAX, isEndpointHeader, type EndpointAsker, type EndpointHandleParams, type EndpointHeadResult, type EndpointHeaders, type EndpointOpenParams, type EndpointOpenResult, type EndpointReadResult, type EndpointWriteParams, type EndpointWriteResult, type ExecuteEndpointTarget, type ServeEndpointTarget, type UserEndpointTarget, type ViaHostEndpointTarget } from '../../shared/endpoint-relay';
import { USER_MODEL_BOUNDS, USER_MODEL_UNAVAILABLE_REASONS, type LocatedDefinition, type ClientModelsSource, type ClientModelsSourceDefinition, type ClientModelVerdicts, type EndpointLocation } from '../../shared/user-models';
import { MAX_WINDOWS_LINKS, WINDOWS_DRIVE_LETTER, WINDOWS_LINKS_DIGEST, type WindowsLinksAnswer, type WindowsLinksFolder, type WindowsLinksRequest } from '../../shared/windows-links';
import { MAX_COMPUTER_NAME_CHARS, MAX_READ_SPRITE_REF_CHARS, MAX_READ_SPRITES, MAX_RELAYED_THEME_PNG_BYTES, MAX_SHEET_REF_CHARS, MAX_SHEET_REFS, MAX_RELAYED_THEME_TEXT_CHARS, MAX_THEME_UPLOAD_BYTES, THEME_PREVIEW_VIEWS, THEME_READ_ABOUT, THEME_UPLOAD_CHUNK_BYTES, type RelayedThemeProject, type ThemeCommitAnswer, type ThemeContentPart, type ThemePreviewView, type ThemeReadAnswer, type ThemeRendered, type ThemeReadRequest, type ThemeShowEnded, type ThemeShot, type ThemeShotCaptured, type ThemeShotTaken, type ThemeStageAnswer, type ThemeStageRequest, type UserThemeCalls, type ThemeChat } from '../../shared/themes/relay';
import type { UserProfile } from '../../shared/types/memory';
import { JOURNEY_FAILURES, type DesignCapture, type DesignJourneyRun, type DesignPreviewAnswer, type DesignPreviewFile, type DesignPreviewInfo, type DesignProbeResult, type DesignRender, type DesignRenderRequest, type JourneyStep } from '../../shared/types/design';
import { MAX_JOURNEY_MESSAGE_CHARS, MAX_JOURNEY_OUTLINE_CHARS, MAX_JOURNEY_STEPS, parseJourneySteps } from '../../shared/design-journey';
import { MAX_TWEAK_CONTROLS, MAX_TWEAK_STOPS, MIN_TWEAK_CONTROLS, MIN_TWEAK_STOPS, TWEAK_TOKEN_NAME } from '../../shared/design-tweaks';
import { MAX_CHANGED_PATHS, MAX_CONSOLE_ERRORS, MAX_FULL_PAGE_FRAMES, MAX_OVERFLOWING, MAX_PROBE_ELEMENTS, MAX_PROBE_LINE_CHARS, MAX_PROBE_PX, MAX_PROBE_WIDTHS, MAX_RENDER_IMAGE_SIDE, MAX_RENDER_SCALE, MAX_RENDER_SELECTOR_CHARS, MAX_RENDER_WIDTH, MIN_RENDER_WIDTH, RENDER_FRAME_HEIGHT } from '../../shared/design-render';
import { MAX_DESIGN_ID_CHARS, MAX_DESIGN_NAME_CHARS } from '../../shared/design-paths';
import {
  ARTIFACT_VERSION_SOURCES, isArtifactId, MAX_ARTIFACT_HISTORY_ROWS, MAX_ARTIFACT_LIST_ROWS, MAX_ARTIFACT_MODEL_REPLY_BYTES, MAX_ARTIFACT_THUMBNAIL_BYTES, MAX_ARTIFACT_TITLE_CHARS, MAX_SESSION_ARTIFACT_TITLES,
  isArtifactToolName, MAX_ARTIFACT_TOOL_RESULT_BYTES,
  type ArtifactModelAccess, type ArtifactModelAnswer, type ArtifactToolAccess, type ArtifactToolAnswer, type ArtifactToolAsk, type ArtifactOpenFileAnswer, type ArtifactSendAnswer, type ArtifactDeleteResult, type ArtifactHistory, type ArtifactInfo, type ArtifactList, type ArtifactPruneResult, type ArtifactRestoreResult, type SessionArtifactsSummary,
} from '../../shared/types/artifacts';
import {
  isStateKey, MAX_ARTIFACT_MODEL_PROMPT_BYTES, MAX_ARTIFACT_MODEL_SYSTEM_BYTES, MAX_ARTIFACT_MODEL_TOKENS_ASKED, MAX_ARTIFACT_OPEN_LINE, MAX_ARTIFACT_OPEN_PATH_CHARS, MAX_ARTIFACT_SEND_BYTES,
  MAX_ARTIFACT_PAGE_TOOL_NAME_CHARS, MAX_ARTIFACT_TOOL_INPUT_BYTES,
  MAX_STATE_KEYS, STATE_QUOTA_BYTES, stateEntryBytes, utf8Bytes,
} from '../../shared/artifact-page-api';
import {
  AXE_RULE_ID, KEPT_AXE_IMPACTS, MAX_AXE_HELP_CHARS, MAX_AXE_SELECTOR_CHARS, MAX_AXE_SELECTORS, MAX_AXE_VIOLATIONS, MAX_CONSOLE_LINE_CHARS,
  type ArtifactCheckResult, type ArtifactFixAnswer, type ArtifactRender, type ArtifactRenderRequest, type ArtifactStateSnapshot,
} from '../../shared/artifact-check';
import { ARTIFACT_THEME_VARS } from '../../shared/artifact-theme-vars';
import {
  BUNDLE_CHUNK_BYTES, isTransferId, MAX_BUNDLE_BYTES, MAX_BUNDLE_FILE_NAME_CHARS, MAX_BUNDLE_TOOL_NAME_CHARS, MAX_BUNDLE_TOOLS, MAX_STANDALONE_HTML_BYTES,
  MAX_DESIGN_BUNDLE_TITLE_CHARS, MAX_DESIGN_BUNDLE_VERSIONS, MAX_EXPORT_PAGES, MAX_EXPORT_SCREEN_ID_CHARS, MAX_EXPORT_SCREENS, MAX_EXPORT_SIZES, MAX_EXPORT_STATES, MAX_PAGES_ZIP_BYTES,
  type ArtifactExportFormat, type ArtifactExportLook, type ArtifactExportStart, type ArtifactImportCommit, type ArtifactImportSummary, type BundleImportStart, type DesignImportCommit, type DesignImportSummary, type DesignPagesProgress, type DesignVersionList,
} from '../../shared/types/bundles';
import { MAX_MARKUP_JSON_CHARS } from '../../shared/design-markup';
import { SETTINGS_ACCOUNT_IDS, SETTINGS_SECTION_IDS, type SettingsAccountId, type SettingsSectionId } from '../../shared/settings-sections';
import { EDITOR_HARD_MAX_DOCUMENT_BYTES, WORKTREE_PHASES, type ChatPlace, type ChatReviewScope, type SettingsFileScope, type WorktreeFinishAction } from '../../shared/types/messages';
import { MAX_CALL_ARGS, REPOSITORY_CALLS, SCM_CALLS, WORKTREE_CALLS, type RepositoryCall, type ScmCall, type WorktreeCall, type WorktreeRepository } from './scm-calls';
import { arr, bool, bytes, data, dict, either, finite, int, INVALID, localized, maybe, nonEmpty, none, num, obj, oneOf, opt, str, type Parser } from './schema';
import type { LocalizedText } from '../../shared/localized-text';
import { CHARACTER_SELECTIONS, CSS_REGIONS, LOOK_SEEDS, MAX_TOKEN_VALUE_CHARS, PANELS, type Arrangement, type AssetMeta, type LookColors } from '../../shared/themes/schema';
import type { SystemLook, SystemLooks } from '../../shared/themes/system-theme';
import { parseArrangement } from '../../shared/themes/arrangement';
import { MAX_FONT_BYTES, type FontImport } from '../../shared/themes/fonts';
import { MAX_EXPORT_FONTS } from '../../shared/themes/install';
import type { ThemeExportFontBytes, ThemeExportPlan, ThemeExportPlanned, ThemeExportWritten, ThemeInstallCommit, ThemeInstallCommitted, ThemeInstallFrom, ThemeInstallPrepared, ThemeInstallPreview, ThemeInstallProgress } from '../../shared/themes/install';
import { MAX_ENTRY_FONTS, MAX_ENTRY_LICENSES, MAX_ENTRY_THUMBS, MAX_STORE_ENTRIES, STORE_ENTRY_ID, STORE_TEXT_LIMITS, type StoreView } from '../../shared/themes/store';
import {
  isFlashRecord, isImageStats, isWallpaperPalette, MAX_STILL_BYTES, MAX_THUMB_BYTES, MAX_VIDEO_MS, type FlashRecord, type ImageStats, type WallpaperImport, type WallpaperKind, type WallpaperPalette,
} from '../../shared/themes/wallpapers';
import {
  MAX_CHANGE_ID_CHARS, parseThemeActor, parseThemeHistoryChange, type ThemeActor, type ThemeHistoryChange, type ThemeHistoryEntry, type ThemeModeValue,
} from '../../shared/themes/changes';
import { parseScheduleRules, type ScheduleRule } from '../../shared/themes/schedule';
import { DRAFT_ID, MAX_SET_CHARACTERS, MAX_STRIP_FRAMES, MAX_THEME_NAME_CHARS, THEME_ID } from '../../shared/themes/limits';
import { MAX_SHEETS } from '../../shared/themes/character-sheet';
import { COUNTDOWN_OWNER, THEME_CAPTURE_REFUSALS, THEME_SHOW_END_REASONS, THEME_SHOW_REFUSALS, type CharacterSheetFacts, type ThemeCaptureRefusal, type ThemeShowEndReason, type ThemeShowRefusal } from '../../shared/themes/agent';
import { CHARACTER_CHOICE_BY, CHARACTER_STATES, MAX_PINNED_PROJECTS, MAX_SPRITE_BYTES, MAX_SPRITE_FPS, MAX_SPRITE_SIDE, type CharacterChoiceBy, type CharacterStrip, type PinEdit, type SpriteImport } from '../../shared/themes/characters';
import { checkProjectLook, MAX_PROJECT_KEY_CHARS, MAX_PROJECT_LOOKS, type ProjectLook } from '../../shared/themes/project-looks';
import { isValidTokenValue, LOOK_KINDS, OVERRIDABLE_TOKENS, type LookKind, type TokenName } from '../../shared/themes/tokens';
import { MAX_CERTIFICATE_FIELD_CHARS, type ClientCertificateFilter } from '../../shared/client-certificate';
import { MAX_IMAGE_BASE64_LENGTH } from '../../shared/types/content';

// A moving wallpaper's flash check as the theme renderer answers it, never with an allowance.
export type FlashVerdict = Omit<FlashRecord, 'allowed'>;

export const MAX_ID_CHARS = 128;
// secret and memento keys
export const MAX_KEY_CHARS = 1024;
export const MAX_PATH_CHARS = 32_767;
// titles, labels, prompts, language ids
export const MAX_LABEL_CHARS: number = 64 * 1024;
// notification and error messages, urls, secret values, typed answers
export const MAX_MESSAGE_CHARS: number = 1024 * 1024;
// html, file text, selections, webview messages, memento values; main's renderer relay takes 64 MiB of JSON (views.ts)
export const MAX_DATA_CHARS: number = 64 * 1024 * 1024;
export const MAX_ITEMS = 100_000;
export const MAX_ACTIONS = 64;
// a repository's remotes, which the forge calls carry whole
export const MAX_REMOTE_ENDPOINTS = 512;
// the terminal hosts' relay nonces a daemon's core accepts at once
export const MAX_RELAY_NONCES = 256;

// The browser page messages main parses out of a core post to persist the page's state (views.ts).
export const PAGE_STATE_TYPES: ReadonlySet<string> = new Set(['urlChanged', 'navigationState', 'pickingStateChanged']);

// Core's refusal of a request naming a chat panel it does not hold; main matches its text.
export const CHAT_NOT_LOADED = 'The chat is not loaded';

// Stands in for the file name in a diff title template; main puts the file's current name in its place.
export const DIFF_TITLE_NAME = '\u0000name\u0000';

export type StateScope = 'global' | 'workspace';

// The OSes a remote host runs; only win32 has path rules of its own.
export const MIRROR_HOST_OSES = ['linux', 'darwin', 'win32'] as const;
export type MirrorHostOs = (typeof MIRROR_HOST_OSES)[number];

/**
 * A panel envelope's panelId is its view's id on both sides: core issues it for a panel core creates, main for a chat view
 * main creates and core attaches to (chats.restore, chats.startInWorktree).
 */
export interface PanelCreate {
  readonly kind: 'chat' | 'browser';
  readonly title: string;
  readonly localResourceRoots: readonly string[];
  readonly column?: number;
  // a browser page's chat, by its view id
  readonly owner?: string;
  // a browser page a restore reopened: the saved id chats.reopenPages named for it
  readonly restoreId?: string;
  // a design chat's parent chat, by its view id
  readonly parent?: string;
  // the browser page that opened this one, by its view id
  readonly opener?: string;
}

/** A folder a chat may work in, as WorkspaceFolderRegistry resolves it, with its checked-out branch. */
export interface FolderTargetEntry {
  readonly key: string;
  readonly fsPath: string;
  readonly name: string;
  readonly label: string;
  readonly projectScope: boolean;
  readonly ownerKey?: string;
  readonly branch?: string;
}

/** A chat core registered, as main reads it synchronously. panelId is PanelManager's; viewId names its view. */
export interface ChatEntry {
  readonly panelId: string;
  readonly viewId: string;
  // the stored session the chat is on or about to open
  readonly sessionId?: string;
  // the stored session a restore its lease refused opens once the lease turns stale; the chat restores until then
  readonly restoring?: string;
  readonly hasConversation: boolean;
  readonly folder: FolderTargetEntry;
  // the folder its settings read (settingsFolderOf); none for the home target
  readonly settingsFolder?: { readonly path: string; readonly personalPath?: string };
  // the first prompt the chat holds for its worktree
  readonly heldPrompt?: readonly unknown[];
  // main hands them to the next core's restore of the chat after this core ends, and keeps a new chat's for its park or relaunch (chats.restore)
  readonly permissions: ChatPermissions;
  // only while the chat has no stored session: what a park or a relaunch re-applies (chats.restoreSetup)
  readonly setup?: ChatSetup;
  // only while the chat has no stored session: the unwritten session its page names (sessionStarted), which its draft goes by
  readonly liveSessionId?: string;
  // why the session sessionId or liveSessionId names bound; absent before the first bind
  readonly sessionBinding?: SessionBinding;
}

export type { ChatPermissions, ChatSetup, SetupRefusal };

export interface DiffShow {
  // the tab title with DIFF_TITLE_NAME as the argument where the file name goes
  readonly titleTemplate: LocalizedText;
  readonly filePath: string;
  readonly left: DiffSide;
  readonly right: DiffSide;
  readonly purpose: 'proposal' | 'checkpoint';
  readonly column?: number;
  readonly preserveFocus?: boolean;
  readonly preview?: boolean;
  readonly panelId?: string;
  readonly approvalId?: string;
}

export interface Call<P, R> {
  readonly params: P;
  readonly result: R;
}

/** The params and the result of request M of a request table. */
export type Params<T, M extends keyof T> = T[M] extends Call<infer P, unknown> ? P : never;
export type Result<T, M extends keyof T> = T[M] extends Call<unknown, infer R> ? R : never;

/** Main's capture of the window: the shot it holds, or why it took none. */
export type ThemeCaptureTaken = { readonly kind: 'shot'; readonly shot: ThemeShot } | { readonly kind: 'refused'; readonly reason: ThemeCaptureRefusal };

/** Requests core sends and main serves: the proxied services and the writes of the mirrored ones. */
export interface CoreRequests {
  'secrets.get': Call<{ readonly key: string }, string | undefined>;
  'secrets.store': Call<{ readonly key: string; readonly value: string }, void>;
  'secrets.delete': Call<{ readonly key: string }, void>;
  'secrets.keys': Call<object, readonly string[]>;
  // main renders the text in its own language; the answer is the chosen action's index
  'notifications.show': Call<
    { readonly severity: 'info' | 'warn' | 'error'; readonly message: LocalizedText; readonly modal?: boolean; readonly unlessFocused?: boolean; readonly actions: readonly LocalizedText[] },
    number | undefined
  >;
  'dialogs.pickFolder': Call<PickFolderOptions, string | undefined>;
  'dialogs.pickFile': Call<PickFileOptions, string | undefined>;
  'dialogs.pickSaveFile': Call<PickFileOptions, string | undefined>;
  'clipboard.writeText': Call<{ readonly text: string }, void>;
  'shell.openExternal': Call<{ readonly url: string }, boolean>;
  'shell.openFolder': Call<{ readonly path: string }, boolean>;
  'shell.revealPath': Call<{ readonly path: string }, void>;
  'editor.openFile': Call<{ readonly path: string; readonly options?: OpenFileOptions }, void>;
  'editor.openUntitled': Call<{ readonly content: string; readonly language: string; readonly panelId?: string }, void>;
  // an older core's read of the editor's text, which main refuses; it goes when PROTOCOL_PRE_RELEASE ends
  'editor.readText': Call<{ readonly path: string }, string>;
  // whether an editor holds unsaved changes to the file at path (feature editor.isDirty)
  'editor.isDirty': Call<{ readonly path: string }, boolean>;
  'editor.showDiff': Call<DiffShow, { readonly viewId: string }>;
  'editor.closeDiff': Call<{ readonly viewId: string }, void>;
  'editor.showMarkdownPreview': Call<{ readonly path: string; readonly panelId?: string; readonly content?: string }, void>;
  'editor.openHostSettings': Call<{ readonly query?: string; readonly section?: SettingsSectionId }, void>;
  'editor.openSettingsFile': Call<{ readonly scope: SettingsFileScope; readonly key?: string }, void>;
  'editor.showChatReview': Call<{ readonly panelId: string; readonly scope: ChatReviewScope }, void>;
  'editor.searchHostExtensions': Call<{ readonly query: string }, void>;
  'trust.request': Call<{ readonly folderPath: string }, boolean>;
  // value undefined removes the key
  'state.update': Call<{ readonly scope: StateScope; readonly key: string; readonly value: unknown }, void>;
  'lifecycle.reload': Call<object, void>;
  'network.resolveProxy': Call<{ readonly url: string }, string>;
  // a log sink of core's (logs/<name>.log) as a read-only editor tab (D36)
  'logs.show': Call<{ readonly name: string; readonly preserveFocus: boolean }, void>;
  'shell.trash': Call<{ readonly path: string }, void>;
  // desktop's MessageQuestion (main/message-dialog.ts): the index of the chosen action, undefined for Cancel
  'dialogs.ask': Call<AskQuestion, number | undefined>;
  // a git or ssh credential prompt (core/scm/askpass); the answer is a credential and is never logged
  'askpass.prompt': Call<{ readonly kind: CredentialKind; readonly text: string }, { readonly answer?: string; readonly cancelled: boolean }>;
  // a daemon's core: the git credential relay's get or erase, answered by the acting client; targetHelper: the target's
  // git has a credential helper of its own for the URL. The answer is a credential and is never logged. origin and cwd
  // (feature askpass.credential.origin): a request of a managed server's takeover, which main answers from the bound
  // account; without them, this computer's `git credential fill` after consent.
  'askpass.credential': Call<{ readonly op: 'get' | 'erase'; readonly fields: GitCredentialFields; readonly targetHelper: boolean; readonly origin?: GitCredentialOrigin; readonly cwd?: string; readonly passwordHash?: string }, GitCredentialAnswer>;
  // this computer's core: the Choose account dialog, which account a project uses on a server, asked before the user's own git operation; main adds
  // the where-line's host badge and shows its overlay dialog. Rows change through forge.chooseAccountRows.
  'forge.chooseAccount': Call<ChooseAccountRequest, ChooseAccountAnswer>;
  // Commit to a New Branch's name input for the commit main passed this token with (scm.commit)
  'scm.branchName': Call<{ readonly token: string }, string | undefined>;
  // the worktree UI main keeps (core/worktrees/host.ts WorktreeHostServices)
  'worktrees.reviewSetup': Call<{ readonly projectPath: string; readonly projectName: string; readonly commands: readonly string[] }, 'run' | 'skip'>;
  // its steps arrive as worktrees.setupStep events for the worktree
  'worktrees.runSetup': Call<{ readonly worktreeId: string; readonly cwd: string; readonly commands: readonly string[]; readonly env: Readonly<Record<string, string>> }, { readonly exitCode: number }>;
  'worktrees.showSetupTerminal': Call<{ readonly worktreeId: string }, void>;
  // feature chats.drafts: answers once every terminal of the worktree's root ended
  'worktrees.endTerminals': Call<{ readonly worktreeId: string }, void>;
  'worktrees.confirmHandOff': Call<{ readonly direction: 'toWorktree' | 'toProject'; readonly branch?: string; readonly files: readonly HandOffFile[] }, boolean>;
  'worktrees.showRefusal': Call<{ readonly kind: 'handOff' | 'apply'; readonly files: readonly WorktreeFileEntry[] }, void>;
  'worktrees.showApplyConflicts': Call<{ readonly worktreeId: string; readonly files: readonly string[] }, void>;
  // a daemon's core: the token broker's ask, answered by the client clientId names and no other
  'user.credentials': Call<{ readonly provider: string; readonly clientId: string }, BrokerAnswer>;
  // a daemon's core: speak a chat's final reply on the client that shows the view
  'user.voice.speak': Call<{ readonly viewId: string; readonly text: string }, void>;
  // a daemon's core: a browser tool of the chat's view, run by the client that shows it in that view's own browser scope
  // (scope: CHAT_BROWSER_SCOPE for the chat's agent, else a subagent's or team member's scope id); served: BrowserOpen's or
  // BrowserNavigate's file:// address is the root file the core resolved, which the client serves (user.browser.servedFiles)
  'user.browser.tool': Call<{ readonly viewId: string; readonly scope: string; readonly tool: string; readonly input: unknown; readonly served?: RelayedServedFile }, BrowserToolAnswer>;
  // this computer's core: the one-time URL of a root file of the chat view's project or design, or of a folder its gate granted the
  // chat, from main's served root
  'browser.servedFileUrl': Call<{ readonly viewId: string } & ServedFile, ServedFileAnswer>;
  // a daemon's core: a subagent's or team member's browser scope of the chat's view ended; the client showing the view
  // disposes that scope, closing its tabs when closeTabs (the agent succeeded)
  // discard: the conversation that handed the scope out ended, so the tabs a failed agent left open close too
  'user.browser.release': Call<{ readonly viewId: string; readonly scope: string; readonly closeTabs: boolean; readonly discard?: boolean }, void>;
  // a daemon's core: the global memory of exactly the client clientId names: its own ranked search of its global rows (with
  // injection, its injection's lexical gate over its global facts, preferences and episodes), its global profile, the
  // current version of ids it returned before, and writes it applies in order, each with its uuid recorded in the same
  // transaction; through is the end byte offset of the last entry it applied or had applied, ids each applied write's row
  'user.memory.search': Call<{ readonly clientId: string; readonly query: string; readonly k: number; readonly tiers: readonly ('global' | 'note')[]; readonly injection?: boolean } & GlobalMemorySearchFilters, readonly SearchedGlobalMemory[]>;
  'user.memory.profile': Call<{ readonly clientId: string }, ClientGlobalProfile>;
  'user.memory.resolve': Call<{ readonly clientId: string; readonly ids: readonly string[] }, readonly GlobalMemoryResolution[]>;
  'user.memory.apply': Call<{ readonly clientId: string; readonly entries: readonly { readonly end: number; readonly write: GlobalMemoryWrite }[] }, { readonly through: number; readonly ids?: readonly string[] }>;
  // a daemon's core: one page of exactly that client's latest global rows of the kinds and any of the tags asked for, below
  // the cursor in created_at DESC, id DESC order; routed only to a client whose attach listed user.memory.list
  'user.memory.list': Call<{ readonly clientId: string } & GlobalMemoryListRequest, GlobalMemoryListPage>;
  // a daemon's core: a personal MCP server of exactly the client clientId names, which runs it after checking the server is
  // one it marked available on remote hosts and, for a call, that the tool is one that server lists; the answer is the MCP result
  'user.mcp.call': Call<{ readonly clientId: string; readonly server: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>> }, unknown>;
  'user.mcp.resources': Call<{ readonly clientId: string; readonly server: string; readonly kind: 'resources' | 'templates'; readonly cursor?: string }, unknown>;
  'user.mcp.readResource': Call<{ readonly clientId: string; readonly server: string; readonly uri: string }, unknown>;
  // a daemon's core: a chat's GitHub or GitLab tool, run by exactly the client clientId names with its own accounts, after
  // its main checked folder against this host's projects; viewId: the chat's view, which shows the refused notice; describe answers
  // the call's target, and a write's approval card when approval is set; only bounded, masked text comes back
  'user.forge.tool': Call<{ readonly clientId: string; readonly viewId?: string } & RelayedForgeRequest, ForgeToolAnswer>;
  'user.forge.describe': Call<{ readonly clientId: string; readonly viewId?: string; readonly approval: boolean } & RelayedForgeRequest, ForgeDescribeAnswer>;
  // a daemon's core (feature userModels): which of exactly that client's relayed definitions and built-in entries this host
  // does not run for it, and why; ids, reasons and a field name only
  'user.models.verdicts': Call<{ readonly clientId: string; readonly verdicts: ClientModelVerdicts }, void>;
  // a daemon's core on WSL 2 (feature user.links): where the links below a folder on a drive of exactly that client's computer
  // are, once its watch reported every change made before the ask; its main answers only a WSL distribution of its computer
  'user.links.sync': Call<{ readonly clientId: string } & WindowsLinksRequest, WindowsLinksAnswer>;
  'user.links.release': Call<{ readonly clientId: string } & WindowsLinksFolder, void>;
  // a daemon's core (feature userModels): a request to an endpoint of a definition exactly the client clientId relayed with route
  // relay, named by its id and a path below its base (shared/endpoint-relay.ts); that client's main asks its own core
  'user.endpoint.open': Call<{ readonly clientId: string } & EndpointOpenParams<UserEndpointTarget>, EndpointOpenResult>;
  'user.endpoint.write': Call<{ readonly clientId: string } & EndpointWriteParams, EndpointWriteResult>;
  'user.endpoint.head': Call<{ readonly clientId: string } & EndpointHandleParams, EndpointHeadResult>;
  'user.endpoint.read': Call<{ readonly clientId: string } & EndpointHandleParams, EndpointReadResult>;
  'user.endpoint.close': Call<{ readonly clientId: string } & EndpointHandleParams, void>;
  // this computer's core: a request to an endpoint of its own definition located on a host, or a probe of a draft located there,
  // which main sends to that host's core as endpoint.execute after checking the URL: a model request within the definition's
  // base, a saved definition's probe at its origin, a draft's probe as a plain http(s) URL
  'endpoint.viaHost.open': Call<EndpointOpenParams<ViaHostEndpointTarget>, EndpointOpenResult>;
  'endpoint.viaHost.write': Call<EndpointWriteParams, EndpointWriteResult>;
  'endpoint.viaHost.head': Call<EndpointHandleParams, EndpointHeadResult>;
  'endpoint.viaHost.read': Call<EndpointHandleParams, EndpointReadResult>;
  'endpoint.viaHost.close': Call<EndpointHandleParams, void>;
  // a daemon's core: a chat's theme tool's store and window work, run by exactly the client clientId names, whose own core
  // alone writes; its main refuses while the theme tools are off there
  'user.theme.read': Call<{ readonly clientId: string } & UserThemeCalls['read']['params'], UserThemeCalls['read']['result']>;
  'user.theme.uploadStart': Call<{ readonly clientId: string } & UserThemeCalls['uploadStart']['params'], UserThemeCalls['uploadStart']['result']>;
  'user.theme.uploadChunk': Call<{ readonly clientId: string } & UserThemeCalls['uploadChunk']['params'], UserThemeCalls['uploadChunk']['result']>;
  'user.theme.stage': Call<{ readonly clientId: string } & UserThemeCalls['stage']['params'], UserThemeCalls['stage']['result']>;
  'user.theme.commit': Call<{ readonly clientId: string } & UserThemeCalls['commit']['params'], UserThemeCalls['commit']['result']>;
  'user.theme.discard': Call<{ readonly clientId: string } & UserThemeCalls['discard']['params'], void>;
  'user.theme.preview': Call<{ readonly clientId: string } & UserThemeCalls['preview']['params'], UserThemeCalls['preview']['result']>;
  'user.theme.screenshotTake': Call<{ readonly clientId: string } & UserThemeCalls['screenshotTake']['params'], UserThemeCalls['screenshotTake']['result']>;
  // the draft capture screenshotTake answered with captureId, after its card's Allow on that device
  'user.theme.screenshotCapture': Call<{ readonly clientId: string } & UserThemeCalls['screenshotCapture']['params'], UserThemeCalls['screenshotCapture']['result']>;
  'user.theme.screenshot': Call<{ readonly clientId: string } & UserThemeCalls['screenshot']['params'], UserThemeCalls['screenshot']['result']>;
  'user.theme.screenshotDrop': Call<{ readonly clientId: string } & UserThemeCalls['screenshotDrop']['params'], void>;
  // ThemeSet install on the pinned device (feature themes); its card's Allow flashing never crosses from a remote core
  'user.theme.installPrepare': Call<{ readonly clientId: string } & UserThemeCalls['installPrepare']['params'], UserThemeCalls['installPrepare']['result']>;
  'user.theme.installCommit': Call<{ readonly clientId: string } & UserThemeCalls['installCommit']['params'], UserThemeCalls['installCommit']['result']>;
  'user.theme.installCancel': Call<{ readonly clientId: string } & UserThemeCalls['installCancel']['params'], void>;
  // answers once what core posted to the view before is within the flow window of the host's queue toward the page; with
  // viewKey, of that one view's page only, else of every view's
  'views.drained': Call<{ readonly viewId: string; readonly viewKey?: string }, void>;
  // a daemon's core, inside a client's work: the daemon shows the view on that client alone, opening it there when it shows
  // none; answers once it shows, false when it cannot show there
  'chats.reveal': Call<{ readonly viewId: string; readonly column?: number }, boolean>;
  // a daemon's core, for a restored panel whose conversation the panel of view `into` holds: every client's view of `viewId`
  // shows that panel instead, under its own view id, and core gets `disposed` for `viewId`; false, with nothing moved, when it cannot
  'views.merge': Call<{ readonly viewId: string; readonly into: string }, boolean>;
  // the daemon to a client: select the chat holding stored session sessionId, joining its panel when this client shows no view
  // of it; answers once it shows, and fails when it did not open
  'chats.showSession': Call<{ readonly sessionId: string }, void>;
  // the preview tab of a design file in the design chat panelId names, opened or shown; relPath is below the design folder
  'design.openPreview': Call<{ readonly panelId: string; readonly designId: string; readonly relPath: string }, void>;
  // a render of a design file a chat of this core holds, in a fresh offscreen page of the client (PD-41); main reads its
  // bytes through design.read; state: a declared state, null for the default; scale: an upper bound
  'design.capture': Call<{ readonly designId: string; readonly relPath: string; readonly width: number; readonly state: string | null; readonly scale: number }, DesignCapture>;
  // a model-facing render (D85): media pinned, settled, still frames, sized and encoded as asked, after optional steps; a client
  // without it gets design.capture from a call that asks for nothing only this request carries
  'design.render': Call<{ readonly designId: string; readonly relPath: string } & DesignRenderRequest, DesignRender>;
  // the visible data-ds elements and the overflow at each width, and with sweepTo the overflow sweep from 320 px to it
  'design.probe': Call<{ readonly designId: string; readonly relPath: string; readonly widths: readonly number[]; readonly state: string | null; readonly sweepTo?: number }, DesignProbeResult>;
  // the journey's steps in a fresh offscreen page per width (PD-13, PD-45); outline: each page's DOM outline where its run ended
  'design.journey': Call<{ readonly designId: string; readonly relPath: string; readonly widths: readonly number[]; readonly state: string | null; readonly steps: readonly JourneyStep[]; readonly outline?: boolean }, DesignJourneyRun>;
  // the steps replayed in the live preview tab of relPath in design chat panelId, opened or shown; answers once the replay ended
  'design.replayJourney': Call<{ readonly panelId: string; readonly designId: string; readonly relPath: string; readonly state: string | null; readonly steps: readonly JourneyStep[]; readonly reducedMotion: boolean }, void>;
  // the tab of artifact artifactId beside chat panelId, opened or shown; core checked the chat may open it (feature artifacts)
  'artifacts.openTab': Call<{ readonly panelId: string; readonly artifactId: string }, void>;
  // feature artifacts.gallery: the gallery tab of chat panelId's project, opened or shown; rejects when no client opened it
  'artifacts.openGallery': Call<{ readonly panelId: string }, void>;
  // feature artifacts.check: artifact artifactId of chat panelId loaded in the design renderer with its saved state read-only,
  // settled, its console errors and serious or critical axe violations read and parsed as hostile, its thumbnail captured;
  // feature artifacts.stateSnapshot: `state` is the saved state the page reads, without it main reads it through artifacts.state*
  'artifacts.check': Call<{ readonly panelId: string; readonly artifactId: string; readonly state?: ArtifactStateSnapshot }, ArtifactCheckResult>;
  // feature artifacts.check: the top frame of artifact artifactId at one width, as a JPEG sized for the model; `state` as for artifacts.check
  'artifacts.render': Call<{ readonly panelId: string; readonly artifactId: string; readonly state?: ArtifactStateSnapshot } & ArtifactRenderRequest, ArtifactRender>;
  // runs the host's Locate flow for the listed project with this key, the core's own folderKey of its path
  'window.locateProjectFolder': Call<{ readonly folderKey: string }, void>;
  // this computer's core only, for the agent's theme tools (feature themes); a daemon's core builds none of them
  // a drawn preview of `theme`, which main validates: the sample window or its sidebar, or the character sheet's pages of the
  // set's characters by index (default all)
  'themes.render': Call<{ readonly theme: unknown; readonly view: ThemePreviewView; readonly look?: LookKind; readonly characters?: readonly number[] }, ThemeRendered>;
  // a screenshot of the window kept in main's memory under a one-time id, shown at url until dropped or 10 minutes pass; with
  // theme, which main validates, of that draft painted on the window for the capture; granted: no card asked, the chat's grant
  // covers it, so main tells the user when another chat shows in the window
  'themes.screenshotTake': Call<{ readonly chat: Pick<ThemeChat, 'id'>; readonly theme?: unknown; readonly granted?: true }, ThemeCaptureTaken>;
  'themes.screenshotRead': Call<{ readonly shotId: string }, { readonly png: Uint8Array }>;
  'themes.screenshotDrop': Call<{ readonly shotId: string }, void>;
  // an on-the-fly change core applied and marked pendingConfirm: answers once the keep-changes banner ends. entryId names the
  // countdown (the mark's entry); chatId (feature themes) the chat that changed
  'themes.applied': Call<{ readonly entryId: string; readonly chatId?: string; readonly chatTitle?: string; readonly change: ThemeHistoryChange; readonly previousName?: string; readonly previousId?: string }, { readonly outcome: 'kept' | 'reverted' }>;
  // a change the banner did not make ended it, and core already cleared the mark; atStart: core's start did, which reverts
  // a countdown no running app counts, and otherwise reverted is the user's Undo of the countdown's first change
  'themes.pendingSettled': Call<{ readonly entryId: string; readonly outcome: 'kept' | 'reverted'; readonly arrangement?: unknown; readonly atStart?: boolean }, void>;
  // core's start left the countdown of entryId as it is: another running Damocles on the themes folder counts it (feature themes)
  'themes.pendingElsewhere': Call<{ readonly entryId: string }, void>;
  // a change that is not on the fly joined the countdown of entryId, which restarts (feature themes); chatId and
  // chatTitle name the chat that made it, absent for the user
  'themes.pendingExtended': Call<{ readonly entryId: string; readonly change: ThemeHistoryChange; readonly chatId?: string; readonly chatTitle?: string }, void>;
  // this window's arrangement (feature themes): what ThemeSet layout current saves, and what an agent's pick or undo
  // replaces, which its history entry keeps
  'themes.currentArrangement': Call<object, { readonly arrangement: Arrangement }>;
  // an arrangement put in place as a manual pick puts it (feature themes), which main checks again; density, the
  // theme's, scales its minimums, and absent the shown look's does
  'themes.applyArrangement': Call<{ readonly arrangement: unknown; readonly density?: number }, void>;
  // the name of a copy ThemeSet makes without a given name, which main words as Duplicate does; name: the theme's stored name
  'themes.copyName': Call<{ readonly themeId: string; readonly name: string }, { readonly name: string }>;
  // a card's Show in window: main paints `theme`, which it validates, as the one transient preview; the newest one wins
  // refused: the window cannot paint the proposal now, so nothing shows and the card's toggle stays off
  'themes.showInWindow': Call<{ readonly promptId: string; readonly chatTitle?: string; readonly theme: unknown }, { readonly refused?: ThemeShowRefusal }>;
  'themes.stopShowing': Call<{ readonly promptId: string }, void>;
  // a theme card of the stage opened, whose miniature loads the theme's sprites and wallpapers, until cardClosed or core end
  'themes.cardOpened': Call<{ readonly stageId: string; readonly theme: unknown }, void>;
  'themes.cardClosed': Call<{ readonly stageId: string }, void>;
  // what the window shows now
  'themes.state': Call<object, { readonly kind: LookKind; readonly themeId: string; readonly decidedBy: string }>;
  // the character the project of `key` shows as if it were selected, and what decided it; none: its letter
  'themes.projectCharacter': Call<{ readonly key: string }, { readonly character?: { readonly themeId: string; readonly name: string; readonly by: CharacterChoiceBy } }>;
  // a wallpaper blob decoded in main's theme renderer (feature themes): its 480 px WebP thumbnail, luminance
  // percentiles, proposed palette and decoded size, which core writes under cache/<sha256>/; refused when its pixels do not
  // match its size. A moving wallpaper (kind animated or video, feature themes) also answers its first frame as PNG and
  // its flash check
  'themes.analyze': Call<
    { readonly sha256: string; readonly mime: string; readonly width: number; readonly height: number; readonly kind?: WallpaperKind; readonly durationMs?: number },
    { readonly thumb: Uint8Array; readonly stats: ImageStats; readonly palette: WallpaperPalette; readonly width: number; readonly height: number; readonly still?: Uint8Array; readonly flash?: FlashVerdict }
  >;
  // a character sprite blob decoded in main's theme renderer (feature themes): every frame of an animated image or a
  // strip checked for flashing, and an animated image's or an SVG's first frame as PNG
  'themes.analyzeSprite': Call<
    { readonly sha256: string; readonly mime: string; readonly width: number; readonly height: number; readonly strip?: CharacterStrip; readonly animated: boolean },
    { readonly still?: Uint8Array; readonly flash: FlashVerdict }
  >;
}

export type { BrokerAnswer, BrowserToolAnswer, ClientAuth, ClientPolicy, ClientUser, HeldAuth };

/** A fresh OAuth access token main pushes to a daemon's core; a key is never pushed, since a cached one never expires. */
export type PushedCredential = Extract<BrokerAnswer, { readonly type: 'oauth' }>;

/** Whose credential it is and how it was settled; canPush only with how 'access'. */
export interface ForgeCredentialAccount {
  readonly serverId: string;
  readonly accountId: string;
  readonly login: string;
  readonly how: ResolveHow;
  readonly canPush?: boolean;
}

/**
 * forge.gitCredential's answer: what the helper gets, and with a credential whose it is and how it was settled; or, for a
 * target's automatic resolution, the account the user must consent to before any token is read.
 */
export type ForgeGitCredentialResult =
  | { readonly answer: GitCredentialAnswer; readonly account?: ForgeCredentialAccount }
  | { readonly consent: ForgeCredentialAccount };

export type CredentialKind = 'username' | 'password' | 'passphrase' | 'confirm' | 'notice';

export interface AskQuestion {
  readonly severity: 'info' | 'warning' | 'danger';
  readonly message: LocalizedText;
  readonly detail?: LocalizedText;
  readonly actions: readonly LocalizedText[];
  readonly cancelLabel?: LocalizedText;
  readonly defaultAction?: number;
  readonly preview?: readonly string[];
}

export interface WorktreeFileEntry {
  readonly path: string;
  readonly letter: string;
}

export interface HandOffFile extends WorktreeFileEntry {
  readonly alsoUserEdits: boolean;
}

/**
 * Requests main sends and core serves: the engine's actions, and each decision that needs core's exact state (an unload, a
 * lease check), which core makes instead of main acting on its mirror. Engine payloads (catalog rows, attachments, review
 * diffs, webview messages) are checked as bounded data; the ids and keys main or core act on are parsed field by field.
 */
export interface MainRequests {
  // ChatPanelProvider.dispose, then every config write core queued
  'core.shutdown': Call<object, void>;
  // core attaches to a chat view main created and restores it there; settles once core set it up, registered or not
  'chats.restore': Call<{ readonly viewId: string; readonly folderKey?: string; readonly permissions?: ChatPermissions }, void>;
  'chats.startInWorktree': Call<{ readonly viewId: string; readonly projectKey: string; readonly worktreeId: string; readonly permissions?: ChatPermissions }, void>;
  // a local core shows the session mirror's copy of a remote chat on the view main created, read-only: file lies under
  // <userData>/remote/<hostId>/mirror/, which core checks again, and core writes nothing for it
  'chats.openTranscript': Call<{ readonly viewId: string; readonly hostId: string; readonly file: string }, void>;
  // a local core lists one project's chats of a host's session mirror (StoredSession rows, newest first), narrowed to query:
  // folder is <userData>/remote/<hostId>/mirror/<project folder>, which core checks again, and core writes nothing for it
  /**
   * `os`: the host's, whose path rules decide which folders its sessions name alike; this computer's when absent. `project`: the
   * project's folder on the host, whose chats alone list from a session directory a colliding folder shares; absent, every chat there lists.
   */
  'chats.listMirrored': Call<{ readonly hostId: string; readonly folder: string; readonly query?: string; readonly os?: MirrorHostOs; readonly project?: string }, readonly unknown[]>;
  // settles once core set up a chat it created itself, registered or not
  'chats.whenSetUp': Call<{ readonly viewId: string }, void>;
  // whether the session has a file in the session directories of the folder the view's chat works in; rejects when one cannot be read
  'chats.sessionFileExists': Call<{ readonly viewId: string; readonly sessionId: string }, boolean>;
  'chats.setWorktreeOptIn': Call<{ readonly panelId: string; readonly startRef: string; readonly bringChanges: boolean }, void>;
  'chats.restoreDraft': Call<{ readonly panelId: string; readonly content: readonly unknown[] }, void>;
  // a parked or relaunched new chat's setup, through the page's own checks; only to a core that lists chats.drafts
  'chats.restoreSetup': Call<{ readonly panelId: string; readonly setup: ChatSetup }, { readonly refused: readonly SetupRefusal[] }>;
  // New Chat's reuse of an empty new chat, before main shows it: the defaults and model definitions a new chat starts on;
  // false: core changed nothing, for a chat with a conversation or a setup of its own; only to a core that lists chats.newChatDefaults
  'chats.takeNewChatDefaults': Call<{ readonly panelId: string }, boolean>;
  // a restored draft's attachments, re-added under core's cap and redaction; refused: the ones a restore refused before, checked
  // again after the pending ones; replace: a resume's, in place of what the panel held for the conversation before; only to
  // a core that lists chats.drafts
  'chats.restoreAttachments': Call<{ readonly panelId: string; readonly pending: readonly ChatAttachmentInput[]; readonly refused?: readonly ChatAttachmentInput[]; readonly replace?: true }, void>;
  // this computer's core only, never routed by a daemon: the chat's queued messages as content blocks, taken with nothing posted
  'chats.keepUndelivered': Call<{ readonly panelId: string }, readonly unknown[]>;
  // ids: each page's saved id, index-aligned with urls, which the page reopened for it carries (PanelCreate.restoreId)
  'chats.restorePages': Call<{ readonly viewId: string; readonly urls: readonly string[]; readonly activePage?: number; readonly ids?: readonly string[] }, void>;
  // chats.restorePages answering deferred: the indexes of the pages it could not try because the browser was off or did not start
  'chats.reopenPages': Call<{ readonly viewId: string; readonly urls: readonly string[]; readonly activePage?: number; readonly ids?: readonly string[] }, { readonly deferred: readonly number[] }>;
  'chats.mention': Call<{ readonly panelId: string; readonly target: MentionTargetData }, void>;
  // false: core refused it and told the user
  'chats.addAttachment': Call<{ readonly panelId: string; readonly attachment: ChatAttachmentInput; readonly prompt?: string }, boolean>;
  'chats.handOff': Call<{ readonly panelId: string; readonly to: ChatPlace }, void>;
  'chats.open': Call<object, void>;
  'chats.newSession': Call<object, void>;
  'chats.cancelSession': Call<object, void>;
  // the Stop path of a chat's running turn, by core panel id, which records the turn stopped; refused for a chat that is not loaded
  'chats.stop': Call<{ readonly panelId: string }, void>;
  'chats.postToActive': Call<{ readonly message: unknown }, void>;
  // only while the chat is loaded; never reveals or opens one
  'chats.post': Call<{ readonly panelId: string; readonly message: unknown }, void>;
  // the requested chat while loaded, else the selected chat, else the first loaded one (view ids, in load order), else a new one
  'chats.deliver': Call<{ readonly panelId?: string; readonly selected?: string; readonly chats: readonly string[]; readonly message: unknown }, string>;
  // false when the chat closed before its webview was ready
  'chats.whenReady': Call<{ readonly panelId: string }, boolean>;
  // core closes the chat only while it is still idle, and when empty is set, still has no conversation and no session file
  'chats.unload': Call<{ readonly viewId: string; readonly empty: boolean }, boolean>;
  // the chat a host prompt would render in (PanelManager.promptTarget)
  'chats.promptTarget': Call<object, string | undefined>;
  'chats.whenFolderReleased': Call<{ readonly fsPath: string }, void>;
  'chats.whenWorktreeDiscarded': Call<{ readonly panelId: string }, void>;
  // D33's busy rule over the project's loaded chats, its worktrees' included
  'chats.projectBusy': Call<{ readonly projectKey: string }, boolean>;
  // whether another holder keeps the session from opening here; announce tells the user, offering a takeover (chat.takeover), and on a local core shows a chat holding it
  'chats.leaseRefusal': Call<{ readonly sessionId: string; readonly announce: boolean }, boolean>;
  'catalog.list': Call<{ readonly projectKey: string; readonly complete: boolean }, readonly unknown[]>;
  'catalog.search': Call<{ readonly projectKey: string; readonly query: string }, readonly unknown[]>;
  'catalog.rename': Call<{ readonly sessionId: string; readonly name: string }, CatalogResult>;
  'catalog.tag': Call<{ readonly sessionId: string; readonly tag: string | null }, CatalogResult>;
  // deleteArtifacts (feature artifacts.gallery): the chat's artifacts folder goes too, after the session file
  // quiet: core announces no refused lease, as a worktree's Delete names every chat that stayed itself; an older core ignores it
  'catalog.delete': Call<{ readonly sessionId: string; readonly deleteArtifacts?: true; readonly quiet?: true }, CatalogResult>;
  // a session file of this core's own store, which only this core writes (session-file-write.ts); path is native to its
  // machine; expectedSha256: the bytes the editor last read, null for a file it found missing; notOwned reaches only a client
  // whose attach lists files.sessionFileRefusal, any other reads outside (core-routes.ts)
  'sessionFiles.write': Call<{ readonly path: string; readonly bytes: Uint8Array; readonly expectedSha256: string | null }, SessionFileWrite>;
  'folders.setDefault': Call<{ readonly key: string }, void>;
  // url: an address of a forwarded port, which main checked; absent opens a blank page
  'browser.newPage': Call<{ readonly chatViewId: string; readonly url?: string }, void>;
  // local chats' browser profile only: Chrome sends the certificate filter names to origin (https://host:port) without asking,
  // for the rest of this app session. pageIds: main's id of each page view, which the page the restart reopens for it carries
  // (PanelCreate.restoreId)
  'browser.useClientCertificate': Call<{ readonly origin: string; readonly filter: ClientCertificateFilter; readonly pageIds?: Readonly<Record<string, string>> }, void>;
  'worktree.retrySetup': Call<{ readonly worktreeId: string }, void>;
  // the hold's id, or undefined when a chat working there is busy (D33)
  'worktree.beginFinish': Call<{ readonly worktreeId: string; readonly action: WorktreeFinishAction }, string | undefined>;
  'worktree.endFinish': Call<{ readonly hold: string }, void>;
  // ChatSession's review reads (D60), by core panel id; undefined when the chat is not loaded
  'review.snapshot': Call<{ readonly panelId: string; readonly scope: ChatReviewScope; readonly fresh: boolean }, unknown>;
  'review.fileDiff': Call<{ readonly panelId: string; readonly scope: ChatReviewScope; readonly path: string }, unknown>;
  'review.anchor': Call<{ readonly panelId: string; readonly comment: unknown }, string | undefined>;
  'review.stale': Call<{ readonly panelId: string; readonly checks: readonly unknown[] }, readonly unknown[]>;
  'review.submit': Call<{ readonly panelId: string; readonly drafts: readonly unknown[] }, unknown>;
  // the settings modal attached to a chat (PanelManager.attachView); its posts come back as settingsView.post
  // scope: the settings overlay tab it serves (absent: a local chat's overlay); the view shows only the keys that scope writes
  // remoteChat: this computer's core only, the User tab of a remote chat's settings, whose model rows read that host's verdicts
  'settingsView.attach': Call<{ readonly panelId: string; readonly attachment: number; readonly scope?: SettingsViewScope; readonly remoteChat?: SettingsViewRemoteChat }, void>;
  'settingsView.dispatch': Call<{ readonly attachment: number; readonly message: unknown }, void>;
  'settingsView.detach': Call<{ readonly attachment: number }, void>;
  // a view main made for a panel core holds, whose page holds the panel's token as viewKey; answers the panel's id, or null
  // when no panel holds that token. Core replays the conversation and live state to it, never changing the panel's token.
  // sessionId: another device's view of the panel holding that stored session, whatever its page's token (a daemon only).
  // joining: the daemon's key of the joining view, which alone gets the replay while the panel's other views go on live
  'views.join': Call<{ readonly viewId: string; readonly viewKey: string; readonly sessionId?: string; readonly joining?: string }, { readonly panelId: string } | null>;
  // core's ScmService (scm-calls.ts): a method of SCM_CALLS with its arguments, answered with its result
  'scm.call': Call<{ readonly method: ScmCall; readonly args: readonly unknown[] }, unknown>;
  // ScmService.commit; branchName names the token core asks scm.branchName with, saved the documents saved just before,
  // protectedBranches the server rules this computer's core held (feature scm.commit.protectedBranches; an older core drops it)
  'scm.commit': Call<{ readonly repoId: string; readonly message: string; readonly variant: unknown; readonly saved: readonly string[]; readonly branchName?: string; readonly protectedBranches?: readonly RemoteBranchProtection[] }, ScmCommitOutcome>;
  'scm.ignoredIn': Call<{ readonly projectKey: string; readonly relativeDir: string; readonly entries: readonly { readonly name: string; readonly dir: boolean }[] }, readonly string[]>;
  'scm.commitBlob': Call<{ readonly repoId: string; readonly commit: string; readonly path: string }, Uint8Array | 'tooLarge' | undefined>;
  // a file of a design a chat of this core holds (its role or own link), never another folder; nothing: not held, missing or outside
  'design.read': Call<{ readonly designId: string; readonly relPath: string }, DesignPreviewFile | 'tooLarge' | undefined>;
  // feature artifacts: a file of an artifact chat panelId may open (its own chat folder, or meta.json names its project), only
  // index.html or assets/<1 to 4 segments>; core resolves the folder itself; nothing: not openable, missing or outside
  'artifacts.read': Call<{ readonly panelId: string; readonly artifactId: string; readonly relPath: string }, { readonly bytes: Uint8Array } | 'tooLarge' | undefined>;
  // the artifact's title and index.html path, or nothing when it is removed or chat panelId may not open it
  'artifacts.info': Call<{ readonly panelId: string; readonly artifactId: string }, ArtifactInfo | undefined>;
  // the tab's capture after its first load; core checks the JPEG, stores thumbnail.jpg and posts it to panelId's webview
  'artifacts.thumbnailPut': Call<{ readonly panelId: string; readonly artifactId: string; readonly jpeg: Uint8Array }, void>;
  // true holds a watch lease for (panelId, artifactId), false lets it go; main sends true again for every open tab after a connect
  'artifacts.watch': Call<{ readonly panelId: string; readonly artifactId: string; readonly lease: boolean }, void>;
  // feature artifacts.check: the errors an open tab threw after its first load, for its host chat panelId; core decides from
  // meta.json whether they go as the chat's own prompt or, for an imported page, into its composer
  'artifacts.fixWithAgent': Call<{ readonly panelId: string; readonly artifactId: string; readonly lines: readonly string[] }, ArtifactFixAnswer>;
  // feature artifacts.actions: a page's calls after a click main observed, for its tab's host chat panelId; each throws when the
  // chat may not open the artifact. sendToChat: core decides from meta.json (sent as the chat's prompt, composer for an imported
  // page, refused while no run may start); openFile: a path relative to the chat's folder, opened at `line` in its editor
  'artifacts.sendToChat': Call<{ readonly panelId: string; readonly artifactId: string; readonly text: string }, ArtifactSendAnswer>;
  'artifacts.openFile': Call<{ readonly panelId: string; readonly artifactId: string; readonly path: string; readonly line: number }, ArtifactOpenFileAnswer>;
  // a page's model call: the grant or the access prompt (artifacts.accessRequest), then a tool-less run on the chat's model; the
  // request's abort closes the prompt and ends the run
  'artifacts.model': Call<{ readonly panelId: string; readonly artifactId: string; readonly prompt: string; readonly system?: string; readonly maxTokens?: number }, ArtifactModelAnswer>;
  // the user's answer in the artifact tab; ignored once the prompt closed
  'artifacts.accessAnswer': Call<{ readonly panelId: string; readonly promptId: string; readonly allowed: boolean }, void>;
  // Reset access approvals: meta.json's grants emptied under the artifact's lock
  'artifacts.accessReset': Call<{ readonly panelId: string; readonly artifactId: string }, void>;
  // the access meta.json grants, which the tab's status line lists: model calls in `grants`, and with feature artifacts.liveData
  // the tools in `tools`, which an older client's parser drops
  'artifacts.access': Call<{ readonly panelId: string; readonly artifactId: string }, { readonly grants: readonly ArtifactModelAccess[]; readonly tools?: readonly ArtifactToolAccess[] }>;
  // feature artifacts.liveData: a page's call of a read-only tool, `input` its JSON text; the settings rules, then the grant or
  // the access prompt (artifacts.toolAccessRequest naming `callId`), then the tool; the request's abort closes the prompt and
  // ends the call
  'artifacts.toolCall': Call<{ readonly panelId: string; readonly artifactId: string; readonly callId: string; readonly name: string; readonly input: string }, ArtifactToolAnswer>;
  // feature artifacts.state: the saved state of an artifact chat panelId may open (artifact-page-api.ts); `json` is a value's
  // JSON text and `bytes` the state's size after the call; each throws when the chat may not open the artifact
  'artifacts.stateGet': Call<{ readonly panelId: string; readonly artifactId: string; readonly key: string }, { readonly json: string } | undefined>;
  // 'quotaExceeded': the state would pass its quota, and nothing changed
  'artifacts.stateSet': Call<{ readonly panelId: string; readonly artifactId: string; readonly key: string; readonly json: string }, { readonly bytes: number } | 'quotaExceeded'>;
  'artifacts.stateRemove': Call<{ readonly panelId: string; readonly artifactId: string; readonly key: string }, { readonly bytes: number }>;
  'artifacts.stateKeys': Call<{ readonly panelId: string; readonly artifactId: string }, { readonly keys: readonly string[]; readonly bytes: number }>;
  'artifacts.stateClear': Call<{ readonly panelId: string; readonly artifactId: string }, { readonly bytes: number }>;
  // feature artifacts.gallery: chat panelId's project's artifacts, its "This chat" rows marked; none while it writes no artifacts
  'artifacts.list': Call<{ readonly panelId: string }, ArtifactList>;
  // thumbnail.jpg of an artifact chat panelId may open, a JPEG of at most 480 by 300 px; nothing while it has none
  'artifacts.thumbnail': Call<{ readonly panelId: string; readonly artifactId: string }, { readonly jpeg: Uint8Array } | undefined>;
  // deletes an artifact chat panelId may open, under its lock; refused: it may not, or a link is in its folder, and nothing changed
  'artifacts.delete': Call<{ readonly panelId: string; readonly artifactId: string }, ArtifactDeleteResult>;
  // adds an artifact chat panelId may open to that chat's composer; throws when it may not
  'artifacts.attach': Call<{ readonly panelId: string; readonly artifactId: string }, void>;
  // chat sessionId's own artifacts, which its delete may delete with it; none where the setting is off
  'artifacts.ofSession': Call<{ readonly sessionId: string }, SessionArtifactsSummary>;
  // feature artifacts.versions: the versions of an artifact chat panelId may open, newest first; nothing when it may not or it is gone
  'artifacts.history': Call<{ readonly panelId: string; readonly artifactId: string }, ArtifactHistory | undefined>;
  // puts a version back under the artifact's lock, saved state untouched, recording unrecorded changes first; missing: no such
  // version, or a chat that may not open it
  'artifacts.restore': Call<{ readonly panelId: string; readonly artifactId: string; readonly version: number }, ArtifactRestoreResult>;
  // deletes the versions older than olderThan and the objects only they named
  'artifacts.pruneVersions': Call<{ readonly panelId: string; readonly artifactId: string; readonly olderThan: number }, ArtifactPruneResult>;
  // the user's editor saved path on this core's machine; core records the user's version of an artifact chat panelId may open
  'artifacts.userSaved': Call<{ readonly panelId: string; readonly path: string }, void>;
  // feature artifacts.bundles: an artifact chat panelId may open as a bundle or a standalone page in `look`, its saved state when
  // includeState, held for bundles.chunk; refused with the reason; nothing when the chat may not open it or it is gone
  'artifacts.exportStart': Call<{ readonly panelId: string; readonly artifactId: string; readonly format: ArtifactExportFormat; readonly includeState: boolean; readonly look?: ArtifactExportLook }, ArtifactExportStart>;
  // feature bundles: chunk `index` (BUNDLE_CHUNK_BYTES each) of a held export; nothing for an unknown, ended or dropped transfer
  'bundles.chunk': Call<{ readonly transferId: string; readonly index: number }, { readonly bytes: Uint8Array } | undefined>;
  'bundles.end': Call<{ readonly transferId: string }, void>;
  // an import of `size` bytes, sent in order with bundles.importChunk; false drops the import
  'bundles.importStart': Call<{ readonly size: number }, BundleImportStart>;
  'bundles.importChunk': Call<{ readonly importId: string; readonly index: number; readonly bytes: Uint8Array }, boolean>;
  // the received bundle read and checked for an import into chat panelId; nothing for an unknown, incomplete or taken import
  'bundles.importPrepare': Call<{ readonly importId: string; readonly panelId: string; readonly fileName: string }, ArtifactImportSummary | undefined>;
  // writes the prepared import as a new artifact of chat panelId, the one it was prepared for; the import is taken either way
  'bundles.importCommit': Call<{ readonly importId: string; readonly panelId: string }, ArtifactImportCommit>;
  'bundles.importCancel': Call<{ readonly importId: string }, void>;
  // feature design.bundles: the versions of a design chat panelId may open (its own, or one it linked) as the export dialog offers
  // them; nothing when the chat may not open it
  'design.versions': Call<{ readonly panelId: string; readonly designId: string }, DesignVersionList | undefined>;
  // feature design.bundles: version `version` of that design as a bundle (references and feedback when includeReferences), held
  // for bundles.chunk; refused with the reason; nothing when the chat may not open it
  'design.exportStart': Call<{ readonly panelId: string; readonly designId: string; readonly version: number; readonly includeReferences: boolean }, ArtifactExportStart>;
  // feature design.exportPages: the chosen screens (ids of design.versions' screens) of version `version` of that design as
  // standalone pages in a zip, with their states when includeStates, held for bundles.chunk; each page built is reported to every
  // client with the feature as design.exportPages.progress with exportId, which only the asking main follows; refused with the
  // reason; nothing when the chat may not open it
  'design.exportPages': Call<{ readonly panelId: string; readonly designId: string; readonly version: number; readonly screens: readonly string[]; readonly includeStates: boolean; readonly exportId: string }, ArtifactExportStart>;
  // feature design.bundles: a received .damocles-design read and checked for an import into chat panelId, as bundles.importPrepare
  'design.importPrepare': Call<{ readonly importId: string; readonly panelId: string; readonly fileName: string }, DesignImportSummary | undefined>;
  // feature design.bundles: writes the prepared design under chat panelId, the one it was prepared for, and opens its design
  // chat nested under it with no run; the import is taken either way
  'design.importCommit': Call<{ readonly importId: string; readonly panelId: string }, DesignImportCommit>;
  // this computer's core: the account picture of an avatar key the forge mirror lists; nothing: no such key, avatars off, or
  // not a PNG, JPEG, GIF or WebP image
  'forge.avatar': Call<{ readonly key: string }, { readonly bytes: Uint8Array; readonly mime: AvatarMime } | undefined>;
  // this computer's core, Git hosting accounts of projects (docs/invariants.md "GitHub and GitLab accounts", resolution): the
  // chip's view (nothing until the forge files are read), the chip's choice, host defaults, the ask before the user's own git
  // operation, and the forget hooks. A false answer: bindings.json does not parse, so nothing was saved.
  'forge.repoAccounts': Call<RepoAccountsInput, RepoAccountsView | undefined>;
  'forge.bindAccount': Call<{ readonly projectKey: string; readonly serverId: string; readonly accountId: string | null }, boolean>;
  'forge.hostDefaults': Call<{ readonly authorityKey: string }, HostDefaultsView>;
  'forge.setHostDefault': Call<{ readonly authorityKey: string; readonly serverId: string; readonly accountId: string | null }, boolean>;
  'forge.prepareGitOperation': Call<PrepareGitOperationInput, PrepareGitOperationResult>;
  'forge.forgetProject': Call<{ readonly projectKey: string }, void>;
  // a moved project's bindings go to its new project key; idempotent
  'forge.relocateProject': Call<{ readonly fromKey: string; readonly toKey: string }, void>;
  'forge.forgetHost': Call<{ readonly authorityKey: string }, void>;
  // the remote authorities this computer still holds, sent at each local core start: core drops the bindings and host defaults
  // of every other, which a Forget host made while the engine was halted left
  'forge.keepHosts': Call<{ readonly authorityKeys: readonly string[] }, void>;
  // this computer's core: a git credential request of a terminal's helper (authorityKey 'local') or of a target's takeover
  // relayed through main; account: whose credential it is and how it was settled. consentedAccountId: the account the user let
  // the target use in main's consent dialog, never taken from the target. Never logged.
  'forge.gitCredential': Call<{ readonly request: GitCredentialRequest; readonly origin: GitCredentialOrigin; readonly authorityKey: string; readonly projectKey?: string; readonly consentedAccountId?: string }, ForgeGitCredentialResult>;
  // this computer's core, CI (core/forge/ci-watch.ts): a status watch by main's id, defined with repo and shown
  // while active (without repo: only shown or hidden, a log watch too), answered with its view and followed on forge.ci.changed;
  // null: no chip
  'forge.ci.watch': Call<{ readonly id: string; readonly repo?: CiRepo; readonly active: boolean }, CiStatus | null>;
  'forge.ci.unwatch': Call<{ readonly id: string }, void>;
  // the status watch read now
  'forge.ci.jobs': Call<{ readonly id: string }, CiStatus | null>;
  // a log watch of one job, shown: its whole log so far (reset), then appends on forge.ci.changed
  'forge.ci.jobLog': Call<{ readonly id: string; readonly repo: CiRepo; readonly jobId: number }, CiLog>;
  // jobId: the job a retry started in jobId's place
  'forge.ci.jobAction': Call<{ readonly repo: CiRepo; readonly target: CiTarget; readonly action: CiAction }, { readonly ok: boolean; readonly jobId?: number }>;
  'forge.ci.commitStatus': Call<{ readonly repo: CiRepo; readonly sha: string; readonly retry: boolean }, CiCommitStatus | null>;
  // the server's page of a pipeline, run, job or commit's checks, built from the server's web URL, the repository path and the
  // id or commit; main opens it
  'forge.ci.webUrl': Call<{ readonly repo: CiRepo; readonly target: CiTarget }, { readonly url: string; readonly serverName: string } | null>;
  // a forge card's job row: the first of repos (main's open repositories, the chat's project's first) whose CI resolves to the
  // server and path, whose log tab main opens; null: none, or CI status is off
  'forge.ci.matchRepository': Call<{ readonly repos: readonly CiRepo[]; readonly serverId: string; readonly repoPath: string }, { readonly index: number; readonly serverName: string } | null>;
  // a forge card row's page, built from the web URL of the server with an account by that id, the checked repository path and
  // the id; null: no such server on this computer; main opens it
  'forge.tools.pageUrl': Call<{ readonly target: ForgePageTarget }, { readonly url: string } | null>;
  // this computer's core, links (core/forge/links.ts): a file or commit address on the managed server a
  // remote of repo points at, which main opens or copies and never passes to a renderer
  'forge.link': Call<{ readonly repo: CiRepo; readonly target: ForgeLinkTarget }, { readonly url: string; readonly serverName: string; readonly remote: string } | { readonly unavailable: LocalizedText }>;
  // this computer's core, history details (core/forge/history.ts): the repository's server (null: none
  // with an account), one history page's author picture keys by lower-cased email (published on forgeAuthorAvatars before
  // the answer), and the merged pull or merge request containing a commit
  'forge.history.context': Call<{ readonly repo: CiRepo }, HistoryForgeContext | null>;
  'forge.history.avatars': Call<{ readonly repo: CiRepo; readonly authors: readonly HistoryAuthor[] }, AuthorAvatars>;
  'forge.history.containing': Call<{ readonly repo: CiRepo; readonly sha: string }, ContainingChange | null>;
  // this computer's core (core/forge/branch-change.ts): branch's merged pull or merge request into base whose head is branchSha,
  // or 'noAccount' when no account serves the repository
  'forge.branchChange': Call<{ readonly repo: CiRepo; readonly branch: string; readonly base: string; readonly branchSha: string }, BranchChangeResult>;
  // this computer's core, branch protection (core/forge/branch-protection.ts): the rules it
  // holds for each remote of the repository, answered at once; a missing or stale entry is read in the background
  'forge.branchProtection': Call<{ readonly repo: CiRepo }, readonly RemoteBranchProtection[]>;
  // a push refused on branch of remote: whether the server protects it for the push's account,
  // from rules read in the last 30 minutes, else read now
  'forge.pushProtection': Call<{ readonly repo: PushedRepo; readonly remote: string; readonly branch: string }, PushProtection>;
  // the managed servers once the forge files were read or failed to: a remote attach's clientForges
  'forge.servers': Call<object, ClientForges>;
  // this computer's core, the clone picker (core/forge/clone-picker.ts): the accounts, one account's
  // listing with opaque row keys, a pasted address's row, and the clone address a key or paste stands for (main only)
  'forge.clone.accounts': Call<object, CloneAccountsView>;
  'forge.clone.search': Call<{ readonly accountId: string; readonly query: string }, CloneSearchOutcome>;
  'forge.clone.paste': Call<{ readonly text: string }, ClonePasteAnswer>;
  'forge.clone.target': Call<{ readonly source: CloneSource }, CloneTarget>;
  // this computer's core, publish and fork on a denied push (core/forge/publish.ts): every signed-in account with its own
  // namespace, one account's organizations or groups (the Owner values a create accepts for it), a create by such a value, the
  // server's access check of a refused push, a fork polled until copied, the create page of a merge or pull request (main
  // opens it), and an organization's page
  'forge.publishAccounts': Call<object, PublishAccountsView>;
  'forge.publishOwners': Call<{ readonly accountId: string }, PublishOwnersAnswerOf<LocalizedText>>;
  'forge.createRepository': Call<{ readonly owner: string; readonly name: string; readonly visibility: PublishVisibility }, CreateRepositoryOutcome>;
  'forge.pushAccess': Call<{ readonly repo: PushedRepo; readonly remote: string }, PushAccessOutcome>;
  'forge.fork': Call<{ readonly serverId: string; readonly accountId: string; readonly path: string }, ForkOutcome>;
  'forge.openMergeRequest': Call<{ readonly serverId: string; readonly accountId: string; readonly upstreamPath: string; readonly forkPath: string; readonly branch: string; readonly targetBranch?: string; readonly template?: string }, MergeRequestPage>;
  'forge.openOrgAccess': Call<{ readonly accountId: string; readonly org: string }, boolean>;
  // this computer's core only (docs/invariants.md "Desktop themes"); a daemon's core builds no theme store and serves none
  'themes.list': Call<object, { readonly themes: readonly ThemeListing[] }>;
  'themes.duplicate': Call<{ readonly themeId: string; readonly name: string }, { readonly themeId: string }>;
  'themes.delete': Call<{ readonly themeId: string }, void>;
  'themes.rename': Call<{ readonly themeId: string; readonly name: string }, void>;
  // a user theme replaced whole by `theme`, which core validates; keys the file has that this format does not know, and its
  // origin, are kept; its custom CSS is stored as sanitizeThemeCss keeps it, which main computes the same way for the editor
  // pins (feature themes): projects.json's pins of that theme, changed in the same history entry
  // baseHash: the hash themes.baseHash gave for the file the editor opened; the answer is `changed` when the file moved since
  'themes.saveTheme': Call<{ readonly themeId: string; readonly theme: unknown; readonly pins?: readonly PinEdit[]; readonly baseHash?: string }, { readonly hash?: string; readonly changed?: true }>;
  // the hash of a user theme's file as it is now; none when it has no file or the file is no theme this Damocles can edit
  'themes.baseHash': Call<{ readonly themeId: string }, { readonly hash?: string }>;
  // the preferred look of that kind, written to damocles.desktop.themes.<kind>; arrangementBefore: the window arrangement main
  // replaces with the theme's own, kept in the history entry. While the schedule runs the pick also holds over it from `at`
  // (main's clock, feature themes) until the next rule start
  // recorded: false for the look already preferred, which is no history entry, so main applies no window arrangement
  'themes.pick': Call<{ readonly themeId: string; readonly kind: LookKind; readonly arrangementBefore?: unknown; readonly at?: number }, { readonly recorded: boolean }>;
  // the Mode row (feature themes): damocles.desktop.theme; System turns a schedule off in the same history entry
  'themes.setMode': Call<{ readonly mode: ThemeModeValue }, void>;
  // the schedule screen's mode (feature themes); Use a schedule and Off change a System mode to `showing`
  'themes.setScheduleMode': Call<{ readonly choice: 'system' | 'schedule' | 'off'; readonly showing: LookKind }, void>;
  // the schedule screen's rules (feature themes), replacing appearance.json's schedule as one history entry
  // the schedule screen's rules (feature themes), replacing appearance.json's rules as one history entry; core keeps whether
  // the schedule is on
  'themes.setScheduleRules': Call<{ readonly rules: readonly ScheduleRule[] }, void>;
  // Resume schedule now (feature themes): the pick that holds over the schedule ends
  'themes.resumeSchedule': Call<object, void>;
  // Toggle Theme while the schedule runs (feature themes): `kind` of `themeId` holds over it from `at` until the next
  // rule start; the preferred looks stay
  'themes.hold': Call<{ readonly themeId: string; readonly kind: LookKind; readonly at: number }, void>;
  // both preferred looks back to the default theme (DEFAULT_THEME_ID), in one write; projectKey (feature themes): the selected
  // project, whose own look turns off in the same history entry
  'themes.reset': Call<{ readonly projectKey?: string }, void>;
  // every project look by project key (feature themes), a pending relocation's also under where the aliases lead;
  // main checks each again
  'themes.projectLooks': Call<object, { readonly looks: Readonly<Record<string, ProjectLook>> }>;
  // the project's own look, or none for null, as one history entry naming the project by `name`
  'themes.setProjectLook': Call<{ readonly projectKey: string; readonly look: ProjectLook | null; readonly name: string }, void>;
  // a remote project's move, Remove Project, Forget host and the hosts this computer still holds: the looks and pins follow
  'themes.relocateProject': Call<{ readonly fromKey: string; readonly toKey: string }, void>;
  'themes.forgetProject': Call<{ readonly projectKey: string }, void>;
  'themes.forgetHost': Call<{ readonly authorityKey: string }, void>;
  'themes.keepHosts': Call<{ readonly authorityKeys: readonly string[] }, void>;
  // the undo history, newest first
  'themes.history': Call<object, { readonly entries: readonly ThemeHistoryEntry[] }>;
  // reverses the newest change; arrangement: the window arrangement it gives back, which main applies. expected (feature
  // themes): the entry the caller means, refused when it is no longer the newest
  'themes.undo': Call<{ readonly expected?: string }, { readonly undone?: ThemeHistoryChange; readonly arrangement?: unknown }>;
  // the keep-changes banner's revert (feature themes): while the mark names entryId, that entry and every later one
  // undone, else nothing; arrangement (feature themes): the window arrangement the countdown's changes replaced
  'themes.undoPending': Call<{ readonly entryId: string }, { readonly undone?: ThemeHistoryChange; readonly arrangement?: unknown }>;
  // the keep-changes banner's Keep: core clears pendingConfirm while it still names entryId (feature themes)
  'themes.keep': Call<{ readonly entryId: string }, void>;
  // main ended a card's Show in window: another transient preview took over, or the strip's Stop showing (feature themes)
  'themes.showEnded': Call<{ readonly promptId: string; readonly reason: ThemeShowEndReason }, void>;
  // main let go of a screenshot to hold newer ones, so the card that shows it closes
  'themes.screenshotGone': Call<{ readonly shotId: string }, void>;
  // the screenshot notice's Revoke for a chat of this core: its screenshot grant ends (feature themes)
  'themes.screenshotGrantRevoke': Call<{ readonly chat: string }, void>;
  // puts back what the entry and every later one changed, as one new entry; arrangementNow: the window's, kept for its undo
  'themes.restore': Call<{ readonly entryId: string; readonly arrangementNow?: unknown }, { readonly arrangement?: unknown }>;
  // a font file stored as a theme blob (feature themes); refused for a collection, a restricted font or one too large
  'themes.importFont': Call<{ readonly bytes: Uint8Array }, FontImport>;
  // a wallpaper the user picked in main's file dialog, read, checked from its header and stored as a blob, then analyzed
  // (feature themes); refused past its kind's caps or undecodable
  'themes.importImage': Call<{ readonly file: string }, WallpaperImport>;
  // a character sprite the user picked in main's file dialog, cut into strip's frames when given, checked from its header,
  // stored as a blob and checked by the theme renderer (feature themes); refused past the sprite caps
  'themes.importSprite': Call<{ readonly file: string; readonly strip?: { readonly frames: number; readonly fps: number } }, SpriteImport>;
  // the theme editor's "Allow flashing for this file" (feature themes): this computer's allowance, written beside the file's
  // flash check; false when the file has none yet
  'themes.allowFlash': Call<{ readonly sha256: string }, boolean>;
  // sharing (feature themes): a .damocles-theme or VS Code theme file, or an https URL, read and checked into a staged install
  // the install card shows; nothing is installed before commit
  'themes.install.prepare': Call<{ readonly from: ThemeInstallFrom }, ThemeInstallPrepared>;
  'themes.install.commit': Call<ThemeInstallCommit, ThemeInstallCommitted>;
  // the staged install and the blobs only it named go
  'themes.install.cancel': Call<{ readonly installId: string }, void>;
  // the export's file name and its fonts' license verdicts; installedFonts: the bytes of the installed fonts the theme names
  'themes.export.plan': Call<{ readonly themeId: string; readonly installedFonts?: readonly ThemeExportFontBytes[] }, ThemeExportPlanned>;
  // one .damocles-theme written to the absolute path main's save dialog chose; a Restricted font refuses it
  'themes.export.write': Call<{ readonly themeId: string; readonly path: string; readonly installedFonts: readonly ThemeExportFontBytes[] }, ThemeExportWritten>;
  // Browse (feature themes): the community store's verified list; refresh false reuses one under a day old, true fetches
  // it (Check for updates); off and zero requests while damocles.desktop.themes.store is off
  'themes.store.list': Call<{ readonly refresh: boolean }, StoreView>;
  // Browse's Install or Update (feature themes): the entry's file downloaded from a GitHub release host, checked
  // against its pinned size and SHA-256 before it is read, and staged for the install card; commit and cancel are themes.install.*
  'themes.store.install': Call<{ readonly entryId: string }, ThemeInstallPrepared>;
  // main's update check (feature themes): the list, without thumbnails, only while the store setting is
  // on and a store theme is installed; fetched: a request was made
  'themes.store.backgroundCheck': Call<object, { readonly fetched: boolean }>;
  // Settings' Community store switch (feature themes): core writes damocles.desktop.themes.store itself, so
  // no store request goes out after it is off, and a Browse that lists again once this answers reads the new value
  'themes.store.setEnabled': Call<{ readonly enabled: boolean }, void>;
  // a held design's widths and one screen's declared states; nothing: not held, or the screen cannot be read
  'design.info': Call<{ readonly designId: string; readonly relPath: string }, DesignPreviewInfo | undefined>;
  // design.info that also says a page is missing (no file there); main asks it only of a core listing design.infoMissing
  'design.previewAnswer': Call<{ readonly designId: string; readonly relPath: string }, DesignPreviewAnswer>;
  // a preview's markup (PD-12) to design chat panelId: png is base64 with no data: prefix, json the shell's MarkupJsonInput,
  // both parsed by core; the markup's F<n>, or why core refused it
  'design.markup': Call<{ readonly panelId: string; readonly png: string; readonly json: unknown }, { readonly feedbackId: string } | { readonly refused: LocalizedText }>;
  // a tweak the user kept (PD-13) in design chat panelId: core checks it against the chat's latest DeclareTweaks and sends
  // "Keep: <label> → <token>" as its own prompt
  'design.tweak': Call<{ readonly panelId: string; readonly tweakId: string; readonly value: string }, { readonly kept: true } | { readonly refused: LocalizedText }>;
  // an editor tab's Open preview on path, a screen below this core's designs folder: its design chat, shown, opens the preview tab
  'design.previewScreen': Call<{ readonly path: string }, { readonly opened: true } | { readonly refused: LocalizedText }>;
  // D24's message over the repository's changes, on the Background model
  'scm.generateMessage': Call<{ readonly repoId: string }, unknown>;
  // a read of an open repository (scm-calls.ts REPOSITORY_CALLS)
  'scm.repo': Call<{ readonly repoId: string; readonly method: RepositoryCall; readonly args: readonly unknown[] }, unknown>;
  // core's worktree git and registry work (scm-calls.ts WORKTREE_CALLS), records named by id
  'worktrees.call': Call<{ readonly method: WorktreeCall; readonly args: readonly unknown[] }, unknown>;
  // a moved project folder's relocation (docs/invariants.md "Project relocation"); main sends them to a remote core only when its
  // daemon lists projects.relocate
  'projects.relocationPreflight': Call<PreflightRequest, PreflightAnswer>;
  // settles once the journal record is written, before anything moves
  'projects.relocate': Call<RelocationRequest, { readonly id: string } | { readonly refusal: Coded }>;
  'projects.relocationRetry': Call<{ readonly id: string }, void>;
  // Stop moving: abandons a paused relocation, what it moved staying where it landed; main sends it to a remote core only when
  // its daemon lists projects.relocationAbandon
  'projects.relocationAbandon': Call<{ readonly id: string }, { readonly abandoned: true } | { readonly refusal: Coded }>;
  // coreDone relocations whose from-folder's key is in keys, the latest per key
  'projects.relocationsFrom': Call<{ readonly keys: readonly string[] }, readonly RelocationView[]>;
  // the hostState step again in this core, a no-op once nothing is left under the old key
  'projects.applyHostState': Call<{ readonly id: string }, void>;
  // the missing project folders of the same repository whose chats the folder may take over
  'projects.movedFrom': Call<{ readonly to: string }, readonly MovedFromCandidate[]>;
  // this computer's core: a host project moved from from to to (paths as the host spells them), for /stats; idempotent
  'projects.addHostAlias': Call<{ readonly hostId: string; readonly from: string; readonly to: string; readonly startedAt?: number }, void>;
  // unpackaged builds with DAMOCLES_E2E_HOOKS=1 only
  'e2e.inputBox': Call<InputBoxOptions, string | undefined>;
  'e2e.routeBrowser': Call<{ readonly pattern: string; readonly toHost: string }, void>;
  'e2e.routedRequests': Call<object, readonly string[]>;
  // core's capabilities read this platform; null restores the real one, which is returned
  'e2e.setPlatform': Call<{ readonly platform: string | null }, string>;
  // from now on a rename to a file with this basename waits delayMs first
  'e2e.slowRenames': Call<{ readonly basename: string; readonly delayMs: number }, void>;
  'e2e.slowedRenames': Call<{ readonly basename: string }, number>;
  // core's next core.shutdown never settles
  'e2e.holdShutdown': Call<object, void>;
  // the first call starts core's recursive watch of folder; every call returns the paths it reported created
  'e2e.watchProbe': Call<{ readonly folder: string }, readonly string[]>;
  'e2e.stopWatchProbe': Call<{ readonly folder: string }, void>;
  // core's voice recording starts a stand-in recorder from now on and transcribes as transcript; pid is core's
  'e2e.fakeVoice': Call<{ readonly transcript: string }, { readonly pid: number }>;
  // how often core started a recorder since fakeVoice, and the last one's pid
  'e2e.voiceRecorder': Call<object, { readonly starts: number; readonly recorderPid: number | null }>;
  // this computer's core: each remote authority's client-network proxy resolves these names to the given answers in turn,
  // one answer per lookup, cycling (a name that rebinds); other names resolve as usual
  'e2e.clientNetworkAnswers': Call<{ readonly answers: Readonly<Record<string, readonly (readonly string[])[]>> }, void>;
  // this computer's core signs in to a stub OAuth account whose tokens expire after expiresInMs; offline: its refresh fails
  'e2e.stubOAuth': Call<{ readonly account: string; readonly expiresInMs: number; readonly offline?: boolean }, void>;
  // after this many sessions the sessions step commits, the relocation pauses as stopped, or hangs holding its lock; null clears
  'e2e.relocationPauseAfter': Call<RelocationPauseAfter, void>;
  // this computer's core (feature themes): every request the community store made since the last call, then cleared
  'e2e.themeStoreFetches': Call<object, { readonly fetches: readonly { readonly url: string; readonly purpose: 'list' | 'thumbnail' }[] }>;
  // this computer's core: a credential for a daemon's broker, resolved and refreshed by its own pi
  // force: refreshed under pi's lock even while the token is not expiring (Keep running)
  'user.resolveCredential': Call<{ readonly provider: string; readonly force?: boolean }, BrokerAnswer>;
  // this computer's core: every provider pi knows with its non-secret credential state, for the clientAuth mirror
  'user.clientAuth': Call<object, HeldAuth>;
  // a daemon's core: a fresh credential of the pushing client (the request's actor), cached for that client alone; it resolves
  // the credential waits of turns pinned to it. An OAuth refresh token never crosses: refresh is always ''.
  'user.credentials.push': Call<{ readonly provider: string; readonly credential: PushedCredential }, void>;
  // this computer's core speaks a remote chat's reply; its voice consent applies
  'user.voice.speak': Call<{ readonly viewId: string; readonly text: string }, void>;
  // this computer's core runs a remote chat's browser tool in authority's context, the scope keyed by the chat's view;
  // main rewrote and checked its addresses first; servedOrigins: the view's grant origins of its served roots, the only served
  // grant hosts its pages may reach, none when absent
  'user.browser.tool': Call<{ readonly authority: string; readonly viewId: string; readonly scope: string; readonly tool: string; readonly input: unknown; readonly servedOrigins?: readonly string[] }, BrowserToolAnswer>;
  // this computer's core closes the authority's browser context and its client-network proxy (Forget host), settling once both
  // did; with agentScope, only that agent's scope of a remote chat's view, closing its tabs when closeTabs
  'user.browser.release': Call<{ readonly authority: string; readonly agentScope?: { readonly viewId: string; readonly scope: string; readonly closeTabs: boolean; readonly discard?: boolean } }, void>;
  // this computer's core: its global memory for a remote core (user.memory.*); apply skips a write whose uuid it applied
  // before and answers how many leading writes it applied or skipped, and the row each of them is in (ids)
  'user.memory.search': Call<{ readonly query: string; readonly k: number; readonly tiers: readonly ('global' | 'note')[]; readonly injection?: boolean } & GlobalMemorySearchFilters, readonly SearchedGlobalMemory[]>;
  'user.memory.profile': Call<object, ClientGlobalProfile>;
  'user.memory.resolve': Call<{ readonly ids: readonly string[] }, readonly GlobalMemoryResolution[]>;
  'user.memory.apply': Call<{ readonly writes: readonly GlobalMemoryWrite[] }, { readonly applied: number; readonly ids?: readonly string[] }>;
  'user.memory.list': Call<GlobalMemoryListRequest, GlobalMemoryListPage>;
  // this computer's core: the personal MCP servers marked available on remote hosts, and their calls, refused for any other
  // a daemon's core: Deliver here takes a held outbox for the asking client (the request's actor), Discard deletes it; false:
  // the queue is no longer held
  'memory.deliverHeld': Call<{ readonly queueId: string }, boolean>;
  'memory.discardHeld': Call<{ readonly queueId: string }, boolean>;
  'user.mcp.servers': Call<object, readonly RelayedMcpServer[]>;
  'user.mcp.call': Call<{ readonly server: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>> }, unknown>;
  'user.mcp.resources': Call<{ readonly server: string; readonly kind: 'resources' | 'templates'; readonly cursor?: string }, unknown>;
  'user.mcp.readResource': Call<{ readonly server: string; readonly uri: string }, unknown>;
  // this computer's core: what every host's clientModels is built from (main classifies each definition's route per host), the
  // latest verdicts a host's core sent (absent: none known, the host is away or lacks userModels), and the saved hosts' ids and
  // names, each with whether this computer reaches its endpoints (connected) or is attached to a daemon that predates them (needsUpdate)
  // or predates chat template variables (templateVarsNeedUpdate), and the built-in providers whose extras and route its daemon refuses
  // (builtinsNeedUpdate)
  'user.models.source': Call<object, ClientModelsSource>;
  'user.models.hostVerdicts': Call<{ readonly hostId: string; readonly verdicts?: ClientModelVerdicts }, void>;
  'user.models.hosts': Call<{ readonly hosts: readonly { readonly id: string; readonly name: string; readonly connected: boolean; readonly needsUpdate?: true; readonly templateVarsNeedUpdate?: true; readonly builtinsNeedUpdate?: readonly string[] }[] }, void>;
  // this computer's core: each of its definitions located on a saved host, relayable to hosts or not, with the base its
  // requests are composed from; main checks an endpoint.viaHost request against it
  'user.models.located': Call<object, readonly LocatedDefinition[]>;
  // this computer's core: a remote core's user.endpoint call, with the attach it arrived on as main knows it (never from its
  // params); relayed replaces that attach's ids of definitions sent with route relay, token answers the broker for one of them,
  // and detach ends the attach's tokens and requests
  'endpoint.serve.open': Call<{ readonly asker: EndpointAsker } & EndpointOpenParams<ServeEndpointTarget>, EndpointOpenResult>;
  'endpoint.serve.write': Call<{ readonly asker: EndpointAsker } & EndpointWriteParams, EndpointWriteResult>;
  'endpoint.serve.head': Call<{ readonly asker: EndpointAsker } & EndpointHandleParams, EndpointHeadResult>;
  'endpoint.serve.read': Call<{ readonly asker: EndpointAsker } & EndpointHandleParams, EndpointReadResult>;
  'endpoint.serve.close': Call<{ readonly asker: EndpointAsker } & EndpointHandleParams, void>;
  'endpoint.serve.relayed': Call<{ readonly asker: EndpointAsker; readonly definitionIds: readonly string[] }, void>;
  'endpoint.serve.token': Call<{ readonly asker: EndpointAsker; readonly definitionId: string }, BrokerAnswer>;
  'endpoint.serve.detach': Call<{ readonly asker: EndpointAsker }, void>;
  // this computer's core: a WSL distribution's user.links call, with the attach main took it from; release without a folder
  // releases every folder of that attach
  'links.relay.sync': Call<{ readonly asker: EndpointAsker } & WindowsLinksRequest, WindowsLinksAnswer>;
  'links.relay.release': Call<{ readonly asker: EndpointAsker; readonly drive?: string; readonly folder?: string }, void>;
  // a daemon's core (feature userModels): a request a client's main resolved from its own definition located on this host;
  // the daemon takes it only from a client connection
  'endpoint.execute.open': Call<EndpointOpenParams<ExecuteEndpointTarget>, EndpointOpenResult>;
  'endpoint.execute.write': Call<EndpointWriteParams, EndpointWriteResult>;
  'endpoint.execute.head': Call<EndpointHandleParams, EndpointHeadResult>;
  'endpoint.execute.read': Call<EndpointHandleParams, EndpointReadResult>;
  'endpoint.execute.close': Call<EndpointHandleParams, void>;
  // a daemon's core (feature userModels): Add to <host> for the request's actor, which writes that client's relayed built-in entry
  // into the host's own list
  'userModels.addToHost': Call<{ readonly provider: string }, { readonly ok: boolean; readonly error?: LocalizedText }>;
  // this computer's core: a remote chat's GitHub or GitLab tool on the host project main mapped its folder to; viewId: the
  // remote chat's view, under whose proxy a refusal is recorded for its notice's actions
  'user.forge.tool': Call<{ readonly request: ForgeToolRequest; readonly viewId?: string; readonly toolCallId: string }, ForgeToolAnswer>;
  'user.forge.describe': Call<{ readonly request: ForgeToolRequest; readonly viewId?: string; readonly toolCallId: string; readonly approval: boolean }, ForgeDescribeAnswer>;
  // this computer's core: a remote chat's theme tool on this computer's store, for the authority main names; project: the
  // host project main mapped the chat's folder to
  'themes.relay.read': Call<{ readonly authority: string; readonly request: ThemeReadRequest; readonly chat: string; readonly project?: RelayedThemeProject }, ThemeReadAnswer>;
  'themes.relay.uploadStart': Call<{ readonly authority: string } & UserThemeCalls['uploadStart']['params'], UserThemeCalls['uploadStart']['result']>;
  'themes.relay.uploadChunk': Call<{ readonly authority: string } & UserThemeCalls['uploadChunk']['params'], UserThemeCalls['uploadChunk']['result']>;
  'themes.relay.stage': Call<{ readonly authority: string; readonly request: ThemeStageRequest; readonly project?: RelayedThemeProject }, ThemeStageAnswer>;
  // pressed: main saw the card's Apply posted by its own page for this stage; absent reads as not pressed, and no user.theme
  // request carries it
  'themes.relay.commit': Call<{ readonly authority: string; readonly stageId: string; readonly pressed?: boolean }, ThemeCommitAnswer>;
  'themes.relay.discard': Call<{ readonly authority: string; readonly stageId: string; readonly keepDraft?: boolean }, void>;
  'themes.relay.preview': Call<{ readonly authority: string } & UserThemeCalls['preview']['params'], UserThemeCalls['preview']['result']>;
  // a remote chat's ThemeSet install (feature themes): downloaded only while web search is on here, staged for the
  // authority, which alone commits or cancels it; allowFlash comes from main for a press on that authority's chat page here
  'themes.relay.installPrepare': Call<{ readonly authority: string; readonly url: string }, ThemeInstallPrepared>;
  'themes.relay.installCommit': Call<{ readonly authority: string } & UserThemeCalls['installCommit']['params'], ThemeInstallCommitted>;
  'themes.relay.installCancel': Call<{ readonly authority: string; readonly installId: string }, void>;
  'themes.relay.allowFlash': Call<{ readonly authority: string; readonly installId: string; readonly sha256: string }, { readonly allowed: boolean }>;
  // a remote chat's own draft, which main paints for a capture: refused unless the draft belongs to that authority's chat
  'themes.relay.draftTheme': Call<{ readonly authority: string; readonly chat: string; readonly draft: string }, { readonly name: string; readonly theme: unknown } | { readonly refused: string }>;
  // a daemon's core: the window of the device that made the stage (the request's actor) ended its card's Show in window
  // (feature themes)
  'user.theme.showEnded': Call<ThemeShowEnded, void>;
  // a daemon's core (feature themes): the sending client's window let go of a screenshot it took for a card of that core
  'user.theme.screenshotGone': Call<{ readonly shotId: string }, void>;
  // a daemon's core: the device (the request's actor) updated an install it staged for this core, and how far one of its flash
  // checks is (feature themes)
  'user.theme.installUpdated': Call<{ readonly preview: ThemeInstallPreview }, void>;
  'user.theme.installProgress': Call<ThemeInstallProgress, void>;
  // a daemon's core: the install its chat staged on the pinned device waited too long there and was dropped (feature themes)
  'user.theme.installExpired': Call<{ readonly installId: string }, void>;
  // this computer's core: the Settings install card's Allow flashing for this file (feature themes), only for a
  // wallpaper the staged install lists as flagged
  'themes.install.allowFlash': Call<{ readonly installId: string; readonly sha256: string }, boolean>;
  // this computer's core: how far the theme renderer's flash check of a wallpaper is, for the install cards that wait on it
  // (feature themes)
  'themes.analyzeProgress': Call<{ readonly sha256: string; readonly fraction: number }, void>;
  // this computer's core: a proxy for a remote chat's view, which only FOREIGN_VIEW_MESSAGES reach
  'panels.attachForeign': Call<{ readonly authority: string; readonly viewId: string }, void>;
  'panels.detachForeign': Call<{ readonly viewId: string }, void>;
  'panels.foreignMessage': Call<{ readonly viewId: string; readonly message: unknown }, void>;
}

/** ScmService.commit's outcome as scm.commit answers it: a failure carries the text main shows, git's own words verbatim. */
export type ScmCommitOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: Exclude<CommitFailure, 'failed'> }
  | { readonly ok: false; readonly reason: 'failed'; readonly error: LocalizedText };

export type SettingsViewScope = 'user' | 'machine' | 'project';

/**
 * The host of a remote chat whose User tab a settings view serves: this computer's host-store id and its loopback policy. Its
 * name and whether it needs an update are user.models.hosts', so they change with no re-attach.
 */
export interface SettingsViewRemoteChat {
  readonly hostId: string;
  readonly sharedLoopback: boolean;
}

// One theme as this computer's core lists it; main validates `theme` again before it shows or paints anything of it.
export type ThemeListing =
  // storeUpdate (feature themes): the community store lists another version of this store theme
  | { readonly status: 'ok'; readonly id: string; readonly builtin: boolean; readonly name: string; readonly theme: unknown; readonly storeUpdate?: { readonly version: string } }
  | { readonly status: 'broken'; readonly id: string; readonly name?: string; readonly reason: LocalizedText }
  | { readonly status: 'needsNewer'; readonly id: string; readonly name?: string; readonly version: number };

export type MentionTargetData = { readonly projectKey: string; readonly relativePath: string } | { readonly path: string };

export interface CoreEvents {
  // forgeServer and forgeAccount: only this computer's core, which runs the Git hosting accounts, sends them
  // subPage: a Models & accounts sub-page in formatAccountsSubPage form, which main checks with parseAccountsSubPage
  'window.openAppSettings': { readonly section?: SettingsSectionId; readonly account?: SettingsAccountId; readonly scope?: 'machine'; readonly forgeServer?: string; readonly forgeAccount?: string; readonly subPage?: string };
  'window.toggleTerminal': object;
  // after the chats mirror shows the change; sessionId: the stored session the chat is on, which lets a client that does not
  // view the chat (another device) show it running in its chat list
  'chat.activity': { readonly panelId: string; readonly activity: ChatActivity; readonly sessionId?: string };
  'chat.turnSettled': { readonly panelId: string; readonly outcome: TurnOutcome };
  'chat.changes': { readonly panelId: string; readonly totals: unknown; readonly generation: number };
  'chat.usageThreshold': { readonly crossing: UsageThresholdCrossing };
  'chat.worktreeState': { readonly event: PanelWorktreeStateEvent };
  'chat.allClosed': object;
  // the user chose Open here on a lease refusal chats.leaseRefusal announced
  'chat.takeover': { readonly sessionId: string };
  // feature chats.drafts: a clear replaced the chat's stored conversation, after the chats mirror shows its new entry; the star,
  // pane layout and draft of the replaced conversation follow the chat, and a resume sends none
  'chat.cleared': { readonly panelId: string; readonly replacedSessionId: string };
  'catalog.changed': { readonly projectKey?: string };
  'settingsView.post': { readonly attachment: number; readonly message: unknown };
  'settingsView.detached': { readonly attachment: number };
  // a ScmService event, after the scm mirror shows it
  'scm.changed': { readonly event: unknown };
  'worktrees.newChatInWorktree': { readonly projectPath: string; readonly worktreeId: string };
  'worktrees.newChatInProject': { readonly projectPath: string };
  // a daemon's core: the providers a chat's runs read through the token broker, for the daemon's run registry
  'chat.providers': { readonly panelId: string; readonly providers: readonly string[] };
  // a daemon's core: the providers a chat's configuration names, sorted, each once; a report replaces the previous one
  'chat.configuredProviders': { readonly panelId: string; readonly providers: readonly string[] };
  // this computer's core: a foreign proxy's post to a remote chat's view, which main delivers after its own checks
  'panel.foreignPost': { readonly viewId: string; readonly message: unknown };
  // this computer's core: a credential changed, so user.clientAuth answers differently
  'user.clientAuthChanged': object;
  // this computer's core: the personal MCP servers marked available on remote hosts or their tools changed, so user.mcp.servers answers differently
  'user.mcpChanged': object;
  // this computer's core: a definition, built-in entry or shown selection changed, so user.models.source answers differently
  'user.modelsChanged': object;
  // a daemon's core: a URL an agent shell printed, for the daemon's port detection
  'ports.urlSeen': { readonly host: 'localhost' | '127.0.0.1' | '0.0.0.0'; readonly port: number };
  // files of a held design a Write or Edit changed, debounced; '/' separated below the design folder
  'design.changed': { readonly designId: string; readonly paths: readonly string[] };
  // feature design.exportPages: a page of the design.exportPages call of exportId was built
  'design.exportPages.progress': DesignPagesProgress;
  // feature artifacts: a file of a watched artifact changed, 150 ms after the last change; removed: its index.html or folder is gone
  'artifacts.changed': { readonly artifactId: string; readonly removed?: true };
  // feature artifacts.gallery: the artifacts of the project with this folderKey changed (created, retitled, copied, deleted)
  'artifacts.listChanged': { readonly projectKey: string };
  // feature artifacts.versions: the artifact's latest version after a version was recorded, restored or pruned
  'artifacts.versionsChanged': { readonly artifactId: string; readonly version: number };
  // feature artifacts.actions: a model call of chat panelId's page asks for access; only the main whose call is in flight shows it
  'artifacts.accessRequest': { readonly panelId: string; readonly artifactId: string; readonly promptId: string; readonly access: ArtifactModelAccess };
  // feature artifacts.liveData: tool call `callId` of chat panelId's page asks for access; only the main that made the call shows it
  'artifacts.toolAccessRequest': { readonly panelId: string; readonly artifactId: string; readonly promptId: string; readonly callId: string } & ArtifactToolAsk;
  // the prompt was answered, aborted or dropped
  'artifacts.accessClosed': { readonly panelId: string; readonly artifactId: string; readonly promptId: string };
  // this computer's core: the Choose account dialog's rows while its access check runs, for the open forge.chooseAccount with that requestId
  'forge.chooseAccountRows': ChooseAccountRows;
  // this computer's core: a project binding or host default changed; chosen once, right after the Choose account dialog's answer was bound
  'forge.bindingsChanged': BindingsChange;
  // this computer's core: a CI watch's new view, or a log watch's appended text and state
  'forge.ci.changed': CiChangedEvent;
  // this computer's core: it wrote a theme file, so main reads the theme files again now rather than after its watcher's debounce
  'themes.changed': object;
  // this computer's core (feature themes): a staged install's preview changed, as a wallpaper's flash check ended
  'themes.install.updated': { readonly preview: ThemeInstallPreview };
  // this computer's core (feature themes): how far a staged install's wallpaper flash check is
  'themes.install.progress': ThemeInstallProgress;
  // this computer's core (feature themes): a staged install waited past its hour and was dropped with its blobs
  'themes.install.expired': { readonly installId: string };
  // this computer's core (feature themes): the store view after a list was read (listRead true) or an installed theme changed
  'themes.store.updated': { readonly view: StoreView; readonly listRead?: boolean };
}

export interface MainEvents {
  'secrets.changed': { readonly key: string };
  // powerMonitor's suspend and resume: the machine went to sleep, and woke
  'power.suspend': object;
  'power.resume': object;
  // a command of the setup worktrees.runSetup runs started; index is 1-based
  'worktrees.setupStep': { readonly worktreeId: string; readonly index: number; readonly total: number; readonly command: string };
}

/** Mirror topics core publishes, each delta's patch; main starts each core's mirror empty. */
export interface CoreMirrorTopics {
  // entry undefined: the chat closed
  chats: { readonly panelId: string; readonly entry?: ChatEntry };
  folderTargets: { readonly defaultKey: string; readonly targets: readonly FolderTargetEntry[] };
  // every record of core's worktree registry; main checks each against its own registry folder (core/worktrees/records.ts)
  worktrees: { readonly records: readonly unknown[] };
  scm: ScmMirrorPatch;
  // a daemon's core: the outboxes it holds for devices long away, whole on every change
  heldMemory: { readonly queues: readonly HeldMemoryQueue[] };
  // this computer's core: the Git hosting servers, whether each has an account, and the avatar keys main may serve; never a
  // login or a token, whole on every change
  forge: ForgeMirror;
  // this computer's core: the commit authors' avatar keys main may serve besides the forge mirror's, whole on every change
  forgeAuthorAvatars: { readonly keys: readonly string[] };
  // pending relocations and those that reached coreDone in this core's run, whole on every change
  relocations: { readonly records: readonly RelocationView[] };
  // the merge facts of each live chat worktree that has a target branch, whole on every change
  worktreeMerge: { readonly facts: readonly WorktreeMergeFacts[] };
  // a chat's pending attachments and those a restore refused, whole on each change, kept off the chats entry, which changes with
  // every activity; the chats entry's removal ends it
  chatAttachments: { readonly panelId: string; readonly pending: readonly ChatAttachmentInput[]; readonly refused?: readonly ChatAttachmentInput[] };
}

/** The facts main reads off an open repository; the paths and kind it acts on are parsed field by field, the snapshot as data. */
export interface ScmRepositoryEntry {
  readonly projectKey: string;
  readonly projectPath: string;
  readonly kind: 'root' | 'nested' | 'submodule' | 'parent';
  readonly root: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly snapshot: unknown;
}

/** A repository's flags that change without a status landing, replacing those of the snapshot main holds for it. */
export interface ScmRepositoryState {
  readonly repoId: string;
  readonly busy: boolean;
  readonly running: RemoteOp | null;
  readonly lastRemote: RemoteOutcome | null;
}

/**
 * ScmService's synchronous reads, as main's ScmClient answers them: a project's view, a repository's snapshot and the facts
 * main reads off its Repository (whole once per status revision, else only its flags), a project's decorations, and the
 * clone state. An absent view or repository closed.
 */
export type ScmMirrorPatch =
  | { readonly kind: 'view'; readonly projectKey: string; readonly view?: unknown; readonly realPath?: string }
  | { readonly kind: 'repository'; readonly repoId: string; readonly repository?: ScmRepositoryEntry }
  | ({ readonly kind: 'repositoryState' } & ScmRepositoryState)
  | { readonly kind: 'decorations'; readonly projectKey: string; readonly files: unknown }
  | { readonly kind: 'clone'; readonly state: unknown };

/** Mirror topics main publishes, each delta's patch; a topic's version 0 value is in CoreInit.mirrors. */
export interface MirrorTopics {
  // value undefined: the key was removed
  state: { readonly scope: StateScope; readonly key: string; readonly value: unknown };
  // keys: every trusted folder's folderKey; granted and revoked: the folders the change names, as TrustService.onDidChangeTrust
  // delivers them
  trust: { readonly keys: readonly string[]; readonly granted: readonly string[]; readonly revoked?: readonly string[] };
  folders: { readonly folders: readonly OpenFolder[] };
  panel: { readonly panelId: string; readonly visible: boolean; readonly active: boolean; readonly column?: number };
  // a local core's one client's; a daemon's core reads clientEditor and clientTerminal instead
  editor: EditorMirror;
  terminal: TerminalToggle;
  // a local core's one client's UI language; a daemon's core reads clientLanguage instead
  language: { readonly language: 'en' | 'el' };
  // per client: a client publishes its own value; the daemon stamps its id for the client, value undefined when it detached
  clientAuth: ClientDelta<ClientAuth>;
  clientUser: ClientDelta<ClientUser>;
  clientPolicy: ClientDelta<ClientPolicy>;
  // the daemon's: each client's editor and terminal patches under its id, value undefined when it detached; a client's is dropped
  clientEditor: ClientDelta<EditorMirror>;
  clientTerminal: ClientDelta<TerminalToggle>;
  // the daemon's: each client's language patches under its id, value undefined when it detached; a client's is dropped
  clientLanguage: ClientDelta<MirrorTopics['language']>;
  // per client, as clientUser: the personal MCP servers it marked available on remote hosts, names and schemas only
  clientMcp: ClientDelta<ClientMcp>;
  // a client's managed git servers (feature clientForges), whose takeover this core's spawns apply for that client
  clientForges: ClientDelta<ClientForges>;
  // per client, as clientMcp (feature userModels): the definitions and built-in entries it relays, rebuilt by clientModelsOf
  clientModels: ClientDelta<ClientModels>;
  // the daemon's: the names of FEATURES each client's attach listed that core reads, value undefined when it detached; a
  // client's is dropped
  clientFeatures: ClientDelta<{ readonly features: readonly string[] }>;
  // the daemon's: the client that most recently sent core a message, published before that message; a client's is dropped
  actingClient: { readonly clientId?: string };
  // the daemon's (a client's is dropped): the agent folder and relay handle core uses from then on, and the relay nonces it
  // accepts for credential requests only
  hostSockets: { readonly agentFolder?: string; readonly relayHandle?: string; readonly relayNonces?: readonly string[] };
  // this computer's core: a remote authority's forwarded local ports and its local-network switch, which its browser
  // context's client-network proxy applies; a daemon drops a client's
  clientNetwork: { readonly authority: string; readonly allowedPorts: readonly number[]; readonly allowLocalNetwork: boolean };
  // this computer's core: the looks of System colors as main read them off the OS, whole on every change; core checks them
  // again and emits no themes.changed for one, and a daemon drops a client's
  systemTheme: { readonly looks: SystemLooks };
}

/** The focused text editor's context; undefined when none has focus. */
export interface EditorMirror {
  readonly context?: ActiveEditorContext;
}

/** A client's value of a per-client mirror; clientId is the daemon's id for that client, and a client never sets it. */
export interface ClientDelta<T> {
  readonly clientId?: string;
  readonly value?: T;
}

/** Panel envelopes core sends, addressed to a view by its id. */
export interface CorePanelOps {
  create: PanelCreate;
  // main builds the page itself; core never sends HTML
  showPage: { readonly page: PageSpec };
  // a webview message as JSON text; type is the message's own, which main checks against the JSON for a core with refused
  // posts (host-services.ts). viewKey: the daemon's key of the one view it goes to; without it every view of the panel gets
  // it but those except names (a daemon's views only)
  post: { readonly type: string; readonly json: string; readonly viewKey?: string; readonly except?: readonly string[] };
  // a webview message holding binary (a browser page's frame), structured-cloned; viewKey and except as post's
  postBinary: { readonly message: unknown; readonly viewKey?: string; readonly except?: readonly string[] };
  setIcon: { readonly path?: string };
  setTitle: { readonly title: string };
  setFolderLabel: { readonly label?: string };
  reveal: { readonly column?: number };
  close: object;
}

/**
 * Panel envelopes main sends about a core panel's view. disposed.error: the view could not be created. reason: user, the
 * user closed the chat; detach, a quit, window teardown or disconnect took the view away (a daemon keeps a panel with a run).
 */
export interface MainPanelOps {
  // viewKey: the daemon's key of the view that sent it, which a client never sets
  message: { readonly message: unknown; readonly viewKey?: string };
  disposed: { readonly error?: string; readonly reason: 'user' | 'detach' };
  // a daemon's: that view of the panel is gone while the panel stays, so core forgets its key; a client never sends it
  viewDetached: { readonly viewKey: string };
}

/** What core needs from main before its platform exists: static host facts and every mirror's value at version 0. */
export interface CoreInit {
  readonly appInfo: { readonly version: string; readonly host: 'desktop' };
  readonly secretsPersistent: boolean;
  readonly chatBrowserPane: boolean;
  // core serves the e2e.* requests (unpackaged, DAMOCLES_E2E_HOOKS=1)
  readonly e2eHooks: boolean;
  // this computer's core, e2e hooks only: DAMOCLES_E2E_FORGE_SERVERS as main read it (main/forge/e2e-forge-servers.ts)
  readonly e2eForgeServers?: Readonly<Partial<Record<'github.com' | 'gitlab.com', ForgeServerOverride>>>;
  // this computer's core, e2e hooks only: DAMOCLES_E2E_THEME_DOWNLOADS, the folder a theme install's https://e2e.test/<name> reads
  readonly e2eThemeDownloads?: string;
  // this computer's core, e2e hooks only (feature themes): DAMOCLES_E2E_THEME_STORE_LIST, an https://e2e.test/<name> list
  // read from e2eThemeDownloads, and DAMOCLES_E2E_THEME_STORE_KEY, the test public key (SPKI PEM) the list is signed with
  readonly e2eThemeStore?: { readonly listUrl: string; readonly publicKeyPem: string };
  // this computer's core, e2e hooks only: DAMOCLES_E2E_HUGGING_FACE_URL, the origin a llama.cpp router's Hugging Face search asks
  readonly e2eHuggingFaceUrl?: string;
  // this computer's core (feature themes): this app among those that share the themes folder, the same at every run of it,
  // which a keep-changes countdown's mark names (COUNTDOWN_OWNER)
  readonly themesOwner?: string;
  // main's startup probe of git, which checkpoints follow instead of probing per session and source control runs
  readonly git: { readonly available: boolean; readonly reason?: string; readonly path?: string; readonly version?: { readonly major: number; readonly minor: number; readonly patch: number } };
  // main's app paths (main/platform/app-paths.ts), which core has no way to compute
  readonly paths: {
    readonly resourceRoot: string;
    readonly unpackedRoot: string;
    readonly workers: Readonly<Record<WorkerName, string>>;
    readonly watchWorker: string;
    // this computer's core: <userData>/remote, holding each host's session mirror, which /stats indexes
    readonly remoteMirrors?: string;
    // this computer's core: <userData>/forge, holding the Git hosting servers, accounts and bindings; never a daemon's core
    readonly forge?: string;
    // this computer's core: AppPaths.privateData, which the permission gate keeps every tool out of but the logs; never a daemon's core
    readonly privateData?: { readonly folder: string; readonly logs: string; readonly crashDumps?: string };
    // this computer's core: AppPaths.appData, main's app.getPath('appData'); never a daemon's core
    readonly appData?: string;
    // AppPaths.programFolders: the packaged app's install folder and its update download folder, or a server package's install folder
    readonly programFolders?: readonly string[];
    readonly askpass: AskpassPaths;
  };
  // <userData>/logs, and whether a sink mirrors its lines to stdout (the unpackaged app)
  readonly logs: { readonly dir: string; readonly echo: boolean };
  // the cores that crashed in this app run and when they ended (epoch ms), whose session leases no live process holds
  readonly endedCores: readonly EndedLeaseHolder[];
  // another core ran before this one in this app or daemon run, so git's credential requests failed while none answered
  readonly restarted?: boolean;
  // the worktree records main last read from a core, which the registry serves while registry.json does not parse
  readonly worktreeRecords: readonly unknown[];
  // set only for a daemon's core: it deletes permanently where it would trash and refuses every user-scope write
  // agentFolder: the daemon's forwarded-agent proxy folder, holding agentSocketFile(agentFolder, clientId) for each client
  // that forwards its agent; absent on a Windows target
  readonly remote?: { readonly hostId: string; readonly agentFolder?: string };
  readonly mirrors: {
    readonly state: { readonly global: Readonly<Record<string, unknown>>; readonly workspace: Readonly<Record<string, unknown>> };
    readonly trust: { readonly keys: readonly string[] };
    readonly folders: MirrorTopics['folders'];
    readonly editor: MirrorTopics['editor'];
    readonly terminal: MirrorTopics['terminal'];
    readonly language: MirrorTopics['language'];
    // by client id: a daemon's attached clients; a local core's one client is LOCAL_CLIENT_ID, with allowBypass true
    readonly clientAuth: Readonly<Record<string, ClientAuth>>;
    readonly clientUser: Readonly<Record<string, ClientUser>>;
    readonly clientPolicy: Readonly<Record<string, ClientPolicy>>;
    readonly actingClient: MirrorTopics['actingClient'];
    // by client id: a daemon's attached clients; a local core reads editor and terminal
    readonly clientEditor?: Readonly<Record<string, EditorMirror>>;
    readonly clientTerminal?: Readonly<Record<string, TerminalToggle>>;
    readonly clientLanguage?: Readonly<Record<string, MirrorTopics['language']>>;
    readonly clientMcp?: Readonly<Record<string, ClientMcp>>;
    readonly clientForges?: Readonly<Record<string, ClientForges>>;
    readonly clientModels?: Readonly<Record<string, ClientModels>>;
    readonly clientFeatures?: Readonly<Record<string, MirrorTopics['clientFeatures']['value'] & object>>;
    // this computer's core: each remote authority's, by authority
    readonly clientNetwork?: Readonly<Record<string, { readonly allowedPorts: readonly number[]; readonly allowLocalNetwork: boolean }>>;
    // this computer's core: System colors at core's start
    readonly systemTheme?: MirrorTopics['systemTheme'];
  };
}

/** The types of what one side sends. */
export interface Contract {
  readonly requests: object;
  readonly events: object;
  readonly mirrors: object;
  readonly panelOps: object;
}

export interface CoreToMain extends Contract {
  readonly requests: CoreRequests;
  readonly events: CoreEvents;
  readonly mirrors: CoreMirrorTopics;
  readonly panelOps: CorePanelOps;
}

export interface MainToCore extends Contract {
  readonly requests: MainRequests;
  readonly events: MainEvents;
  readonly mirrors: MirrorTopics;
  readonly panelOps: MainPanelOps;
}

export interface Method<P, R> {
  readonly params: Parser<P>;
  readonly result: Parser<R>;
}

type Parsers<T> = { readonly [K in keyof T]: Parser<T[K]> };

/** The parsers of one direction's messages. */
export interface Tables<C extends Contract> {
  readonly requests: { readonly [M in keyof C['requests']]: C['requests'][M] extends Call<infer P, infer R> ? Method<P, R> : never };
  readonly events: Parsers<C['events']>;
  readonly mirrors: Parsers<C['mirrors']>;
  readonly panelOps: Parsers<C['panelOps']>;
}

const method = <P, R>(params: Parser<P>, result: Parser<R>): Method<P, R> => ({ params, result });

const id = nonEmpty(MAX_ID_CHARS);
const key = nonEmpty(MAX_KEY_CHARS);
const filePath = nonEmpty(MAX_PATH_CHARS);
const label = str(MAX_LABEL_CHARS);
const message = str(MAX_MESSAGE_CHARS);
const text = str(MAX_DATA_CHARS);
const localizedLabel = localized(MAX_LABEL_CHARS);
const localizedMessage = localized(MAX_MESSAGE_CHARS);
const value = data(MAX_DATA_CHARS);
const done = none;
const yes: Parser<true> = (raw) => (raw === true ? true : INVALID);
// a user theme's id is a UUID and a built-in's `damocles-*`; core checks which one an operation allows
const themeId: Parser<string> = (raw) => (typeof raw === 'string' && THEME_ID.test(raw) ? raw : INVALID);
const themeName = nonEmpty(256);
const seedColor: Parser<string> = (raw) => (typeof raw === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : INVALID);
const lookColors = obj(Object.fromEntries(LOOK_SEEDS.map((seed) => [seed, seedColor])) as Record<(typeof LOOK_SEEDS)[number], Parser<string>>) as Parser<LookColors>;
const themeListing: Parser<ThemeListing> = either<ThemeListing, ThemeListing>(
  obj({ status: oneOf(['ok'] as const), id: themeId, builtin: bool, name: themeName, theme: data(MAX_MESSAGE_CHARS * 8), storeUpdate: opt(obj({ version: nonEmpty(64) })) }) as Parser<ThemeListing>,
  either<ThemeListing, ThemeListing>(
    obj({ status: oneOf(['broken'] as const), id: themeId, name: opt(themeName), reason: localizedMessage }),
    obj({ status: oneOf(['needsNewer'] as const), id: themeId, name: opt(themeName), version: int(2, Number.MAX_SAFE_INTEGER) }),
  ),
);
const themeData = data(MAX_MESSAGE_CHARS * 8);
const imageStats: Parser<ImageStats> = (raw) => (isImageStats(raw) ? raw : INVALID);
const wallpaperPalette: Parser<WallpaperPalette> = (raw) => (isWallpaperPalette(raw) ? raw : INVALID);
// the renderer's verdict never carries an allowance, which only the user gives on this computer
const flashVerdict: Parser<FlashVerdict> = (raw) => (isFlashRecord(raw) && (raw as { allowed?: unknown }).allowed === undefined ? raw : INVALID);
const flashRecord: Parser<FlashRecord> = (raw) => (isFlashRecord(raw) ? raw : INVALID);
const fps: Parser<number> = (raw) => (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 && raw <= MAX_SPRITE_FPS ? raw : INVALID);
const characterStrip = obj({ frameWidth: int(1, MAX_SPRITE_SIDE), frameHeight: int(1, MAX_SPRITE_SIDE), frames: int(1, 256), fps }) as Parser<CharacterStrip>;
const characterName: Parser<string | null> = (raw) => (raw === null ? null : typeof raw === 'string' && raw.length > 0 && raw.length <= 64 ? raw : INVALID);
const pinEdit = obj({ projectKey: nonEmpty(MAX_PATH_CHARS), character: opt(characterName), everyTheme: opt(characterName) }) as Parser<PinEdit>;
const projectLook: Parser<ProjectLook> = (raw) => checkProjectLook(raw) ?? INVALID;
const projectLooks = dict(projectLook, MAX_PROJECT_KEY_CHARS, MAX_PROJECT_LOOKS);
// a screenshot's side in device pixels: a window spanning a few 8K screens at most
const MAX_SHOT_SIDE = 32_768;
const lookKind = oneOf(['dark', 'light'] as const satisfies readonly LookKind[]);
const themeMode = oneOf(['system', 'dark', 'light'] as const satisfies readonly ThemeModeValue[]);
const scheduleRulesParser: Parser<readonly ScheduleRule[]> = (raw) => parseScheduleRules(raw) ?? INVALID;
const arrangementParser: Parser<Arrangement> = (raw) => parseArrangement(raw) ?? INVALID;
// A history change, actor and entry are what src/shared/themes/changes.ts parses, which the history file's reader uses too: an
// entry core reads is one it can send.
const themeHistoryChange: Parser<ThemeHistoryChange> = (raw) => parseThemeHistoryChange(raw) ?? INVALID;
const themeActor: Parser<ThemeActor> = (raw) => parseThemeActor(raw) ?? INVALID;
const themeHistoryEntry: Parser<ThemeHistoryEntry> = obj({ id: nonEmpty(MAX_CHANGE_ID_CHARS), at: finite, actor: themeActor, change: themeHistoryChange, cannotUndo: opt(yes) });
const certificateField = opt(nonEmpty(MAX_CERTIFICATE_FIELD_CHARS));
const certificatePrincipal = obj({ CN: certificateField, L: certificateField, O: certificateField, OU: certificateField });
const section = oneOf(SETTINGS_SECTION_IDS);
const account = oneOf(SETTINGS_ACCOUNT_IDS);
const stateScope = oneOf(['global', 'workspace'] as const);
const reviewScope = oneOf(['chat', 'turn'] as const);
const nul: Parser<null> = (raw) => (raw === null ? null : INVALID);
const column = opt(int(-2, 64));
const trustedKeys = arr(filePath, MAX_ITEMS);
// an index into at most MAX_ACTIONS actions
const actionIndex = int(0, MAX_ACTIONS - 1);
const clientNetworkShape = { allowedPorts: arr(int(1, 65535), 65535), allowLocalNetwork: bool };
// core's validateTheme checks the token names and values
const MAX_TOKEN_NAME_CHARS = Math.max(...OVERRIDABLE_TOKENS.map((token) => token.length));
const systemLook = obj({ colors: lookColors, tokens: opt(dict(str(MAX_TOKEN_VALUE_CHARS), MAX_TOKEN_NAME_CHARS, OVERRIDABLE_TOKENS.length)) }) as Parser<SystemLook>;
const systemThemeMirror: Parser<MirrorTopics['systemTheme']> = obj({ looks: obj({ dark: systemLook, light: systemLook }) });
const browserToolAnswer: Parser<BrowserToolAnswer> = obj({
  content: arr(either(obj({ type: oneOf(['text'] as const), text }), obj({ type: oneOf(['image'] as const), data: text, mimeType: id })), MAX_ACTIONS),
  isError: opt(bool),
  controlFileBlock: opt(obj({ kind: oneOf(CONTROL_FILE_BLOCK_KINDS), reason: localizedMessage })),
});
const globalMemoryKind = oneOf(['fact', 'preference', 'episode', 'note'] as const);
const memoryId = nonEmpty(MAX_GLOBAL_MEMORY_ID_CHARS);
const memoryLabel = str(MAX_GLOBAL_MEMORY_LABEL_CHARS);
const memoryContent = str(MAX_GLOBAL_MEMORY_CONTENT_CHARS);
const memoryTags = opt(arr(memoryLabel, MAX_GLOBAL_MEMORY_TAGS));
const memoryTime = int(0, Number.MAX_SAFE_INTEGER);
const relayedMemoryShape = {
  id: memoryId, kind: globalMemoryKind, title: opt(memoryLabel), content: memoryContent, contentHash: memoryId, tags: memoryTags, createdAt: memoryTime, updatedAt: memoryTime,
};
const relayedGlobalMemory: Parser<RelayedGlobalMemory> = obj(relayedMemoryShape);
const searchedGlobalMemory: Parser<SearchedGlobalMemory> = obj({ ...relayedMemoryShape, fullAllowed: opt(bool), matchedTerms: opt(arr(memoryLabel, MAX_RELAYED_MEMORIES)) });
const globalMemoryResolution: Parser<GlobalMemoryResolution> = either(
  obj({ id: memoryId, memory: relayedGlobalMemory }),
  obj({ id: memoryId, gone: (raw): true | typeof INVALID => (raw === true ? true : INVALID), byUser: bool }),
);
const globalMemoryWrite: Parser<GlobalMemoryWrite> = obj({ uuid: memoryId, kind: globalMemoryKind, content: memoryContent, title: opt(memoryLabel), tags: memoryTags });
const searchedMemories = arr(searchedGlobalMemory, MAX_RELAYED_MEMORIES);
// a client lists only its notes; its other global rows reach a remote core only through a search
const memoryKinds = arr(oneOf(['note'] as const), 1, 1);
const memoryListCursor = opt(obj({ createdAt: memoryTime, id: memoryId }));
const listedGlobalMemory: Parser<ListedGlobalMemory> = obj({ ...relayedMemoryShape, forgotten: opt((raw): true | typeof INVALID => (raw === true ? true : INVALID)) });
const globalMemoryListPage: Parser<GlobalMemoryListPage> = obj({ rows: arr(listedGlobalMemory, MAX_RELAYED_MEMORIES), next: memoryListCursor });
const relayedIds = arr(memoryId, MAX_RELAYED_MEMORIES);
const searchCount = int(1, MAX_RELAYED_MEMORIES);
const userProfile: Parser<UserProfile> = obj({ static: text, dynamic: text });
const clientGlobalProfile: Parser<ClientGlobalProfile> = obj({
  profile: userProfile,
  pinned: arr(relayedGlobalMemory, MAX_STANDING_GLOBALS),
  preferences: arr(relayedGlobalMemory, MAX_STANDING_GLOBALS),
});
const memoryTiers = arr(oneOf(['global', 'note'] as const), 2);
const relayedMcpServer: Parser<RelayedMcpServer> = obj({
  name: label,
  description: opt(label),
  tools: arr(obj({
    name: label,
    title: opt(label),
    description: opt(text),
    inputSchema: opt(value),
    annotations: opt(obj({ readOnlyHint: opt(bool), destructiveHint: opt(bool), idempotentHint: opt(bool), openWorldHint: opt(bool) })),
    exposure: opt(oneOf(['deferred', 'direct'] as const)),
  }), MAX_ITEMS),
  resources: bool,
  timeoutMs: opt(int(1, MAX_RELAYED_MCP_TIMEOUT_MS)),
});
// a daemon's core builds git config from these, so a web URL must be canonical and a git host one the takeover can name
const forgeWebUrl: Parser<string> = (raw) => (typeof raw === 'string' && raw.length <= MAX_LABEL_CHARS && isCanonicalWebUrl(raw) ? raw : INVALID);
const forgeGitHost: Parser<string> = (raw) => (typeof raw === 'string' && raw.length <= MAX_LABEL_CHARS && GIT_HOST.test(raw) ? raw : INVALID);
const clientFeatures = obj({ features: arr(label, MAX_ITEMS) });
const clientForges: Parser<ClientForges> = obj({ servers: arr(obj({ id: label, webUrl: forgeWebUrl, gitHosts: arr(forgeGitHost, MAX_ITEMS), hasAccount: bool }), MAX_ITEMS), pending: opt(bool) });
const forgeServers: Parser<ClientForges> = obj({ servers: arr(obj({ id: label, webUrl: label, gitHosts: arr(label, MAX_ITEMS), hasAccount: bool }), MAX_ITEMS) });
const mcpResourceKind = oneOf(['resources', 'templates'] as const);
const mcpArgs = dict(value, MAX_KEY_CHARS, MAX_ITEMS);


const openFolder = obj({ fsPath: filePath, name: label, ownerKey: opt(str(MAX_PATH_CHARS)) });
const editorContext = obj({
  filePath: maybe(filePath),
  selection: maybe(obj({ startLine: num, endLine: num, text })),
});
const editorMirror: Parser<EditorMirror> = obj({ context: opt(editorContext) });
const terminalMirror: Parser<TerminalToggle> = obj({ shown: bool, shortcut: label });
const diffSide = either(obj({ path: filePath }), obj({ name: label, content: text }));
const panelCreate: Parser<PanelCreate> = obj({
  kind: oneOf(['chat', 'browser'] as const),
  title: label,
  localResourceRoots: arr(filePath, MAX_ACTIONS),
  column,
  owner: opt(id),
  restoreId: opt(id),
  parent: opt(id),
  opener: opt(id),
});
const folderTarget: Parser<FolderTargetEntry> = obj({
  key: filePath,
  fsPath: filePath,
  name: label,
  label,
  projectScope: bool,
  ownerKey: opt(filePath),
  branch: opt(label),
});
const chatPermissions: Parser<ChatPermissions> = obj({
  permissionMode: oneOf(['default', 'acceptEdits', 'plan'] as const),
  dangerouslySkipPermissions: bool,
});
const chatSetup: Parser<ChatSetup> = obj({
  worktreeOptIn: opt(obj({ startRef: label, bringChanges: bool })),
  model: opt(label),
  effort: opt(oneOf(EFFORT_LEVELS)),
  thinkingDisabled: opt(bool),
});
const setupRefusal: Parser<SetupRefusal> = obj({ setting: oneOf(['worktreeOptIn', 'effort'] as const), reason: localizedMessage });
const chatEntry: Parser<ChatEntry> = obj({
  panelId: id,
  viewId: id,
  sessionId: opt(id),
  restoring: opt(id),
  hasConversation: bool,
  folder: folderTarget,
  settingsFolder: opt(obj({ path: filePath, personalPath: opt(filePath) })),
  heldPrompt: opt(arr(value, MAX_ITEMS)),
  permissions: chatPermissions,
  setup: opt(chatSetup),
  liveSessionId: opt(id),
  sessionBinding: opt(oneOf(['start', 'resume', 'clear'] as const)),
});
// A prompt id is a provider's tool call id, of no fixed length, so it takes a key's bound.
const pendingKind = oneOf(['approval', 'question', 'plan', 'input', 'signIn', 'designVersion', 'designApproval', 'themeChange', 'themeScreenshot', 'themeInstall', 'artifactAccess'] as const);
const promptOwner = either(
  obj({ kind: oneOf(['main'] as const) }),
  either(
    obj({ kind: oneOf(['subagent'] as const), agentId: key }),
    obj({ kind: oneOf(['team'] as const), teamId: key, agentId: key, teamTitle: opt(label), agentName: opt(label) }),
  ),
);
const chatActivity: Parser<ChatActivity> = obj({
  state: oneOf(['idle', 'running', 'requires_action'] as const),
  pendingKinds: arr(pendingKind, MAX_ITEMS),
  pendingPrompts: arr(obj({ id: key, kind: pendingKind, owner: promptOwner, summary: opt(localizedLabel) }), MAX_ITEMS),
  background: bool,
});
const count = int(0, Number.MAX_SAFE_INTEGER);
const exitCode = int(MIN_EXIT_CODE, MAX_EXIT_CODE);
const omitted = { omittedLines: count, omittedAtLeast: opt(yes) };
const attachmentInputs: { readonly [K in ChatAttachmentInput['kind']]: Parser<Extract<ChatAttachmentInput, { kind: K }>> } = {
  terminal: obj({ kind: oneOf(['terminal'] as const), source: oneOf(['selection', 'command'] as const), commandLine: either(label, nul), exitCode: either(exitCode, nul), terminalTitle: label, text: str(MAX_TERMINAL_ATTACHMENT_CHARS), omittedLines: count }),
  commit: obj({ kind: oneOf(['commit'] as const), hash: label, subject: str(MAX_COMMIT_LABEL_CHARS), author: label, authorDate: finite, text: str(MAX_COMMIT_ATTACHMENT_CHARS), ...omitted }),
  mcpResource: obj({ kind: oneOf(['mcpResource'] as const), server: label, uri: label, name: str(MAX_MCP_RESOURCE_LABEL_CHARS), mimeType: opt(label), serverId: label }),
  artifact: obj({ kind: oneOf(['artifact'] as const), artifactId: id, title: label, version: opt(count) }),
  ci: obj({
    kind: oneOf(['ci'] as const), provider: oneOf(['github', 'gitlab'] as const), serverName: label, pipelineNumber: count, job: opt(label), state: oneOf(CI_STATES),
    ref: opt(label), sha: opt(label), url: opt(label), text: str(MAX_CI_ATTACHMENT_CHARS), ...omitted,
  }),
};
// A composer attachment a core published, field by field within its kind's bounds; core redacts it again when it takes it back.
const chatAttachmentInput: Parser<ChatAttachmentInput> = (raw) => {
  const kind = typeof raw === 'object' && raw !== null ? (raw as { kind?: unknown }).kind : undefined;
  return typeof kind === 'string' && Object.hasOwn(attachmentInputs, kind) ? attachmentInputs[kind as ChatAttachmentInput['kind']](raw) : INVALID;
};
/** An attachment as chatAttachmentInput reads it, or undefined; main checks a stored draft's with it. */
export function parseChatAttachmentInput(raw: unknown): ChatAttachmentInput | undefined {
  const parsed = chatAttachmentInput(raw);
  return parsed === INVALID ? undefined : parsed;
}
const no: Parser<false> = (raw) => (raw === false ? false : INVALID);
// main renders the LocalizedText these carry, so it is parsed as such, never passed on as opaque data
const turnOutcome: Parser<TurnOutcome> = either(
  either(obj({ kind: oneOf(['completed'] as const), durationMs: opt(num) }), obj({ kind: oneOf(['error'] as const), message: opt(localizedMessage) })),
  either(obj({ kind: oneOf(['budget', 'cancelled'] as const) }), obj({ kind: oneOf(['rateLimit'] as const), windowId: opt(label), windowLabel: opt(localizedLabel), resetsAt: opt(num) })),
);
const USAGE_THRESHOLDS: readonly number[] = Object.keys({ 80: 0, 95: 0 } satisfies Record<UsageThresholdCrossing['threshold'], 0>).map(Number);
const usageCrossing: Parser<UsageThresholdCrossing> = obj({
  provider: oneOf(['anthropic', 'openai'] as const),
  windowId: label,
  windowLabel: localizedLabel,
  threshold: (raw: unknown) => (typeof raw === 'number' && USAGE_THRESHOLDS.includes(raw) ? (raw as UsageThresholdCrossing['threshold']) : INVALID),
  utilization: num,
  resetsAt: opt(num),
  planName: opt(label),
});
const catalogResult: Parser<CatalogResult> = either(
  obj({ ok: yes }),
  either(obj({ ok: no, reason: oneOf(['leased', 'missing'] as const) }), obj({ ok: no, reason: oneOf(['invalid', 'failed'] as const), message: localizedMessage })),
);
const sha256Hex: Parser<string> = (raw) => (typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw) ? raw : INVALID);
const fraction: Parser<number> = (raw) => (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : INVALID);
const installProgress: Parser<ThemeInstallProgress> = obj({ installId: id, sha256: sha256Hex, fraction });
// an object of at most `maxChars`; data() alone takes undefined, which would let a { refused } answer read as this branch
const record = (maxChars: number): Parser<unknown> => {
  const bounded = data(maxChars);
  return (raw) => (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? bounded(raw) : INVALID);
};
// the preview holds the theme and each analyzed wallpaper's thumbnail as a data URL
const installPreview = record(MAX_MESSAGE_CHARS * 16) as Parser<ThemeInstallPreview>;
const installPrepared = either<ThemeInstallPrepared, ThemeInstallPrepared>(obj({ preview: installPreview }), obj({ refused: localizedMessage }));
const installCommitShape = { installId: id, onClash: opt(oneOf(['keepBoth', 'replace'] as const)), useArrangement: bool };
const installCommitted = either<ThemeInstallCommitted, ThemeInstallCommitted>(
  obj({ installed: obj({ themeId, name: themeName, replaced: bool, keptCopy: opt(obj({ themeId, name: themeName })) }) }),
  obj({ refused: localizedMessage, preview: opt(installPreview) }),
);
// Core cuts each text to its STORE_TEXT_LIMITS characters, which are at most two UTF-16 units each.
const storeText = (kind: keyof typeof STORE_TEXT_LIMITS): Parser<string> => nonEmpty(STORE_TEXT_LIMITS[kind] * 2);
const storeThumbs = opt(arr(obj({ panel: oneOf(PANELS), sha256: sha256Hex }), MAX_ENTRY_THUMBS));
const storeLooks = oneOf(['dark', 'light'] as const);
const storeEntry = obj({
  id: (raw: unknown) => (typeof raw === 'string' && STORE_ENTRY_ID.test(raw) ? raw : INVALID),
  name: storeText('name'),
  author: storeText('author'),
  description: str(STORE_TEXT_LIMITS.description * 2),
  kinds: arr(storeLooks, 2, 1),
  version: storeText('version'),
  colors: obj({ dark: opt(lookColors), light: opt(lookColors) }),
  fonts: arr(obj({ family: storeText('name'), license: storeText('license') }), MAX_ENTRY_FONTS),
  licenses: arr(storeText('license'), MAX_ENTRY_LICENSES),
  hasCss: bool,
  hasLayout: bool,
  hasCharacters: bool,
  hasMoving: bool,
  minAppVersion: nonEmpty(32),
  thumbnails: obj({ dark: storeThumbs, light: storeThumbs }),
  status: oneOf(['available', 'installed', 'update', 'needsNewerApp'] as const),
  installedThemeId: opt(themeId),
  installedVersion: opt(storeText('version')),
});
// parsed here entry by entry, so the overlay gets no field of a shape main did not check
const storeView: Parser<StoreView> = obj({
  state: oneOf(['ok', 'cached', 'unreachable', 'refused', 'off', 'empty'] as const),
  fetchedAt: opt(count),
  refusedReason: opt(localizedMessage),
  entries: arr(storeEntry, MAX_STORE_ENTRIES),
});
const exportPlan = record(MAX_MESSAGE_CHARS * 4) as Parser<ThemeExportPlan>;
const exportFontBytes: Parser<ThemeExportFontBytes> = obj({ family: nonEmpty(64), bytes: bytes(MAX_FONT_BYTES) });
const MAX_INSTALL_URL_CHARS = 8192;
const sessionFileWrite: Parser<SessionFileWrite> = either(
  either(obj({ kind: oneOf(['written'] as const), mtimeMs: finite }), obj({ kind: oneOf(['changed', 'outside', 'notOwned'] as const) })),
  obj({ kind: oneOf(['refused'] as const), reason: oneOf(['held', 'otherProcess'] as const) }),
);
const worktreeStateEvent: Parser<PanelWorktreeStateEvent> = obj({
  panelId: id,
  sessionId: opt(id),
  projectPath: filePath,
  worktreeId: opt(id),
  workingFolder: filePath,
  busy: bool,
  state: obj({
    phase: oneOf(WORKTREE_PHASES),
    place: oneOf(['project', 'worktree'] as const),
    canHandOff: bool,
    branch: opt(label),
    baseBranch: opt(label),
    uncommittedCount: opt(count),
    behind: opt(count),
    targetRewritten: opt(bool),
    exitCode: opt(exitCode),
    error: opt(localizedMessage),
    projectName: opt(label),
    sharedWith: opt(count),
    setupStep: opt(obj({ command: text, index: int(1, MAX_ITEMS), total: int(1, MAX_ITEMS) })),
    heldPrompt: opt(obj({ text, imageCount: count })),
    finishing: opt(oneOf(['apply', 'merge', 'update', 'delete'] as const)),
  }),
});
const mentionTarget: Parser<MentionTargetData> = either(obj({ projectKey: filePath, relativePath: filePath }), obj({ path: filePath }));
const rows = arr(value, MAX_ITEMS);
const viewRef = obj({ viewId: id });
const panelRef = obj({ panelId: id });
const attachmentRef = obj({ attachment: int(1, Number.MAX_SAFE_INTEGER) });
const nothing = obj({});
// the daemon's key of one client's view of a panel
const viewKey = opt(id);
const postText = obj({ type: label, json: text, viewKey, except: opt(arr(id, MAX_ACTIONS)) });
// a page-state post must hold a JSON object, since main parses it
const panelPost: Parser<CorePanelOps['post']> = (raw) => {
  const post = postText(raw);
  if (post === INVALID || !PAGE_STATE_TYPES.has(post.type)) return post;
  try {
    const parsed: unknown = JSON.parse(post.json);
    return typeof parsed === 'object' && parsed !== null ? post : INVALID;
  } catch {
    return INVALID;
  }
};
const worktreeFile = obj({ path: filePath, letter: label });
const scmRepository: Parser<ScmRepositoryEntry> = obj({
  projectKey: filePath,
  projectPath: filePath,
  kind: oneOf(['root', 'nested', 'submodule', 'parent'] as const),
  root: filePath,
  gitDir: filePath,
  commonDir: filePath,
  snapshot: value,
});
const nullable = <T>(parser: Parser<T>): Parser<T | null> => (raw) => (raw === null ? null : parser(raw));
const coded: Parser<Coded> = obj({ code: id, params: opt(dict(either<string, number>(label, finite), MAX_ID_CHARS, MAX_ACTIONS)) });
const relocationMode = oneOf(['locate', 'merge'] as const);
const relocationRequest: Parser<RelocationRequest> = obj({ from: filePath, to: filePath, listed: arr(filePath, MAX_ITEMS) });
const relocationView: Parser<RelocationView> = obj({
  id,
  seq: int(1, Number.MAX_SAFE_INTEGER),
  requestedBy: oneOf(['desktop', 'vscode', 'daemon'] as const),
  mode: relocationMode,
  from: filePath,
  to: filePath,
  state: oneOf(['running', 'paused', 'coreDone'] as const),
  startedAt: opt(count),
  step: oneOf(RELOCATION_STEPS),
  progress: obj({ done: int(0, MAX_ITEMS), total: int(0, MAX_ITEMS) }),
  failure: opt(coded),
  waiting: opt(arr(coded, MAX_ACTIONS)),
  chats: int(0, MAX_ITEMS),
  worktrees: opt(arr(obj({ worktreeId: id, from: filePath, to: filePath }), MAX_ITEMS)),
  repairFailures: opt(arr(obj({ worktreeId: id, failure: coded }), MAX_ITEMS)),
});
const preflightAnswer: Parser<PreflightAnswer> = either(
  obj({ ok: yes, mode: relocationMode, chats: int(0, MAX_ITEMS), worktrees: int(0, MAX_ITEMS), notices: arr(coded, MAX_ACTIONS) }),
  obj({ ok: (raw): false | typeof INVALID => (raw === false ? false : INVALID), refusal: coded }),
);
const REMOTE_OPS = Object.keys({ fetch: 0, pull: 0, push: 0, sync: 0, deleteRemoteBranch: 0, deleteRemoteTag: 0 } satisfies Record<RemoteOp, 0>) as readonly RemoteOp[];
const REMOTE_OUTCOMES = Object.keys({ ok: 0, failed: 0, cancelled: 0 } satisfies Record<RemoteOutcomeKind, 0>) as readonly RemoteOutcomeKind[];
const COMMIT_REFUSALS = Object.keys({ emptyMessage: 0, nothingToCommit: 0, unresolvedConflicts: 0, missingUserConfig: 0, cancelled: 0 } satisfies Record<Exclude<CommitFailure, 'failed'>, 0>) as ReadonlyArray<Exclude<CommitFailure, 'failed'>>;
const commitOutcome: Parser<ScmCommitOutcome> = either(
  obj({ ok: yes }),
  either(obj({ ok: no, reason: oneOf(COMMIT_REFUSALS) }), obj({ ok: no, reason: oneOf(['failed'] as const), error: localizedMessage })),
);
const scmRepositoryState = obj({
  kind: oneOf(['repositoryState'] as const),
  repoId: id,
  busy: bool,
  running: nullable(oneOf(REMOTE_OPS)),
  lastRemote: nullable(obj({ op: oneOf(REMOTE_OPS), outcome: oneOf(REMOTE_OUTCOMES), stashKept: bool, seq: int(0, Number.MAX_SAFE_INTEGER) })),
});
const callArgs = arr(value, MAX_CALL_ARGS);
const strings = arr(label, MAX_ITEMS);
// accepts exactly what planModelIdsOf accepts, so a list a sender keeps never closes the channel
const planModelIds = arr(nonEmpty(MAX_PLAN_MODEL_ID_CHARS), MAX_PLAN_MODEL_IDS);
const envRecord = dict(str(MAX_BROKER_ENV_VALUE_CHARS), MAX_BROKER_ENV_NAME_CHARS, MAX_BROKER_ENV_VARS);
// accepts exactly what brokerEnvOf keeps, as the sender sends it
const brokerEnv: Parser<Readonly<Record<string, string>>> = (raw) => {
  const env = envRecord(raw);
  return env !== INVALID && brokerEnvOf(env) !== undefined ? env : INVALID;
};
const relayedDigest: Parser<string> = (raw) => relayedDigestOf(raw) ?? INVALID;
const brokerAnswer: Parser<BrokerAnswer> = either(
  obj({
    type: oneOf(['oauth'] as const),
    access: nonEmpty(MAX_MESSAGE_CHARS),
    expiresIn: int(0, MAX_BROKER_EXPIRES_IN_MS),
    refresh: oneOf([''] as const),
    clientId: opt(label),
    scopes: opt(strings),
    enterpriseUrl: opt(message),
    accountId: opt(label),
    availableModelIds: opt(planModelIds),
  }),
  either(obj({ type: oneOf(['api_key'] as const), key: nonEmpty(MAX_MESSAGE_CHARS), env: opt(brokerEnv), forDigest: opt(relayedDigest) }), obj({ type: oneOf(['none'] as const) })),
);
// a pushed token's bounds (security's credential-wire): a provider id as pi names one, extras at most 2048 characters
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const providerId: Parser<string> = (raw) => (typeof raw === 'string' && PROVIDER_ID.test(raw) ? raw : INVALID);
const extra = nonEmpty(2048);
const extras = arr(extra, 512);
const pushedCredential: Parser<PushedCredential> = obj({
  type: oneOf(['oauth'] as const),
  access: nonEmpty(64 * 1024),
  expiresIn: int(0, MAX_BROKER_EXPIRES_IN_MS),
  refresh: oneOf([''] as const),
  clientId: opt(extra),
  scopes: opt(extras),
  enterpriseUrl: opt(extra),
  accountId: opt(extra),
  availableModelIds: opt(planModelIds),
});
const authType = oneOf(['oauth', 'api_key', 'none'] as const);
const clientPending = opt(oneOf(CLIENT_PENDING_REASONS));
const clientMcp: Parser<ClientMcp> = obj({ servers: arr(relayedMcpServer, MAX_ITEMS), pending: clientPending });
// a refused definition, entry or shown list is left out rather than closing the connection (clientModelsOf)
const clientModels: Parser<ClientModels> = (raw) => clientModelsOf(raw)?.models ?? INVALID;
const endpointLocation: Parser<EndpointLocation> = either(obj({ kind: oneOf(['direct', 'thisComputer'] as const) }), obj({ kind: oneOf(['host'] as const), hostId: id }));
const sourceDefinitionShape = obj({ location: endpointLocation, loopback: bool });
// main rebuilds every other field with clientModelsOf once it set the definition's route for a host
const clientModelsSourceDefinition: Parser<ClientModelsSourceDefinition> = (raw) => {
  const located = sourceDefinitionShape(raw);
  return located === INVALID ? INVALID : { ...(raw as object), ...located } as ClientModelsSourceDefinition;
};
const clientModelsSourceShape = obj({ definitions: arr(clientModelsSourceDefinition, MAX_ITEMS), builtinEntries: arr(value, MAX_ITEMS), shown: value, routedBuiltins: opt(arr(providerId, MAX_ITEMS)) });
const clientModelsSource: Parser<ClientModelsSource> = (raw) => {
  const shaped = clientModelsSourceShape(raw);
  return shaped === INVALID ? INVALID : shaped as unknown as ClientModelsSource;
};
// a definition's own field name or an API name, which this computer's core shows inside its own sentence
const VERDICT_FIELD = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const verdictField: Parser<string> = (raw) => (typeof raw === 'string' && VERDICT_FIELD.test(raw) ? raw : INVALID);
const clientModelVerdicts: Parser<ClientModelVerdicts> = obj({
  definitions: dict(obj({ reason: oneOf(USER_MODEL_UNAVAILABLE_REASONS), field: opt(verdictField) }), MAX_ID_CHARS, USER_MODEL_BOUNDS.providers),
  builtins: dict(oneOf(['add-to-host', 'present'] as const), MAX_ID_CHARS, USER_MODEL_BOUNDS.providers),
});
const clientAuth: Parser<ClientAuth> = obj({
  providers: dict(obj({ type: authType, expiresIn: opt(int(0, Number.MAX_SAFE_INTEGER)), hasKey: bool, keySaved: opt(bool), flatFee: bool, tokenBilled: opt(bool), allowance: opt(bool), availableModelIds: opt(planModelIds), preferApiKey: opt(bool) }), MAX_ID_CHARS, MAX_ITEMS),
  pending: clientPending,
});
const heldAuth: Parser<HeldAuth> = obj({
  providers: dict(obj({ type: authType, expires: opt(num), hasKey: bool, keySaved: opt(bool), flatFee: bool, tokenBilled: opt(bool), allowance: opt(bool), availableModelIds: opt(planModelIds), preferApiKey: opt(bool) }), MAX_ID_CHARS, MAX_ITEMS),
});
const clientUser: Parser<ClientUser> = obj({
  settings: dict(value, MAX_KEY_CHARS, MAX_ITEMS),
  permissionRules: arr(obj({ allow: strings, ask: strings, deny: strings, dir: oneOf(['.damocles', '.claude'] as const) }), MAX_ACTIONS),
  pending: clientPending,
  unreadable: opt(obj({ file: filePath, reason: localizedMessage })),
});
const clientPolicy: Parser<ClientPolicy> = obj({
  voice: bool,
  allowBypass: bool,
  defaultPermissionMode: opt(oneOf(['default', 'acceptEdits', 'plan'] as const)),
  sharedLoopback: opt(bool),
  agentForwarding: opt(bool),
});
const credentialFields: Parser<GitCredentialFields> = (raw) => parseCredentialFields(raw) ?? INVALID;
const credentialAnswer: Parser<GitCredentialAnswer> = either(
  either(
    obj({ kind: oneOf(['none', 'notConnected', 'delegate'] as const) }),
    obj({ kind: oneOf(['refused'] as const), message: (raw) => (isCredentialValue(raw, MAX_REFUSED_MESSAGE_CHARS) && raw !== '' ? raw : INVALID) }),
  ),
  obj({
    kind: oneOf(['credential'] as const),
    username: (raw) => (isCredentialValue(raw, MAX_CREDENTIAL_USERNAME_CHARS) ? raw : INVALID),
    password: (raw) => (isCredentialValue(raw, MAX_CREDENTIAL_PASSWORD_CHARS) && raw !== '' ? raw : INVALID),
  }),
);
const credentialOrigin: Parser<GitCredentialOrigin> = (raw) => parseCredentialOrigin(raw) ?? INVALID;
const passwordHash: Parser<string> = (raw) => (typeof raw === 'string' && PASSWORD_HASH.test(raw) ? raw : INVALID);
const gitCredentialRequest: Parser<GitCredentialRequest> = obj({
  op: oneOf(['get', 'store', 'erase'] as const),
  cwd: filePath,
  fields: (raw) => parseCredentialFields(raw) ?? INVALID,
  password: opt((raw) => (isCredentialValue(raw, MAX_CREDENTIAL_PASSWORD_CHARS) && raw !== '' ? raw : INVALID)),
  passwordHash: opt(passwordHash),
});
const forgeCredentialAccount = obj({ serverId: label, accountId: label, login: label, how: oneOf(RESOLVE_HOWS), canPush: opt(bool) });
const forgeGitCredentialResult: Parser<ForgeGitCredentialResult> = either(
  obj({ answer: credentialAnswer, account: opt(forgeCredentialAccount) }),
  obj({ consent: forgeCredentialAccount }),
);
const credentialNonce: Parser<string> = (raw) => (typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw) ? raw : INVALID);
const clientDelta = <T>(parser: Parser<T>) => obj({ clientId: opt(id), value: opt(parser) });
const actingClient = obj({ clientId: opt(id) });
const pageSpec: Parser<PageSpec> = either(
  obj({ kind: oneOf(['chat', 'error'] as const) }),
  obj({ kind: oneOf(['browser'] as const), toolbar: bool }),
);

const designWidth = int(1, 100_000);
const designId = nonEmpty(MAX_DESIGN_ID_CHARS);
const artifactId: Parser<string> = (raw) => (isArtifactId(raw) ? raw : INVALID);
const artifactTime = int(0, Number.MAX_SAFE_INTEGER);
const artifactList = obj({
  projectName: str(MAX_PATH_CHARS),
  rows: arr(obj({
    artifactId,
    title: str(MAX_ARTIFACT_TITLE_CHARS),
    chatId: id,
    chatTitle: opt(str(MAX_ARTIFACT_TITLE_CHARS)),
    chatDeleted: opt(yes),
    createdAt: artifactTime,
    updatedAt: artifactTime,
    imported: opt(yes),
    thisChat: opt(yes),
  }), MAX_ARTIFACT_LIST_ROWS),
  truncated: opt(yes),
}) as Parser<ArtifactList>;
const stateKey: Parser<string> = (raw) => (isStateKey(raw) ? raw : INVALID);
// a value's UTF-8 bytes are at most the quota, so its UTF-16 length is too
const stateJson = str(STATE_QUOTA_BYTES);
const stateSize = int(0, STATE_QUOTA_BYTES);
// stateEntryBytes' scan is linear, and the running sum stops it once the quota is passed
const stateSnapshot: Parser<ArtifactStateSnapshot> = (raw) => {
  if (!Array.isArray(raw) || raw.length > MAX_STATE_KEYS) return INVALID;
  const keys = new Set<string>();
  const out: Array<readonly [string, string]> = [];
  let total = 0;
  for (const entry of raw as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) return INVALID;
    const key = stateKey(entry[0]);
    const json = stateJson(entry[1]);
    if (key === INVALID || json === INVALID || keys.has(key)) return INVALID;
    total += stateEntryBytes(key, json);
    if (total > STATE_QUOTA_BYTES) return INVALID;
    keys.add(key);
    out.push([key, json]);
  }
  return out;
};
// a string's UTF-8 bytes are at least its UTF-16 length, so the length bounds the count before it runs
const utf8Text = (maxBytes: number): Parser<string> => (raw) => (typeof raw === 'string' && raw.length <= maxBytes && utf8Bytes(raw) <= maxBytes ? raw : INVALID);
const artifactAccess = obj({ kind: oneOf(['model'] as const) }) as Parser<ArtifactModelAccess>;
const artifactToolName: Parser<string> = (raw) => (isArtifactToolName(raw) ? raw : INVALID);
const artifactToolAccess = obj({ kind: oneOf(['tool'] as const), name: artifactToolName, server: opt(artifactToolName) }) as Parser<ArtifactToolAccess>;
const artifactToolAnswer = either(
  obj({ text: utf8Text(MAX_ARTIFACT_TOOL_RESULT_BYTES), isError: opt(yes) }),
  obj({ refused: localizedMessage }),
) as Parser<ArtifactToolAnswer>;
const artifactModelAnswer = either(
  obj({ reply: utf8Text(MAX_ARTIFACT_MODEL_REPLY_BYTES) }),
  obj({ refused: oneOf(['denied', 'refused', 'failed', 'timeout'] as const) }),
) as Parser<ArtifactModelAnswer>;
const stateBytes = obj({ bytes: stateSize });
const artifactVersion = int(1, Number.MAX_SAFE_INTEGER);
const artifactHistory = obj({
  count: int(0, Number.MAX_SAFE_INTEGER),
  oldest: int(0, Number.MAX_SAFE_INTEGER),
  bytes: int(0, Number.MAX_SAFE_INTEGER),
  rows: arr(obj({
    version: artifactVersion,
    createdAt: artifactTime,
    source: oneOf(ARTIFACT_VERSION_SOURCES),
    chatId: id,
    chatTitle: str(MAX_ARTIFACT_TITLE_CHARS),
    restoredFrom: opt(artifactVersion),
  }), MAX_ARTIFACT_HISTORY_ROWS),
}) as Parser<ArtifactHistory>;
const transferId: Parser<string> = (raw) => (isTransferId(raw) ? raw : INVALID);
const chunkIndex = int(0, Math.ceil(MAX_BUNDLE_BYTES / BUNDLE_CHUNK_BYTES) - 1);
// each value reaches CSS text in the standalone page, so only its token's strict format passes
const lookToken = (token: TokenName): Parser<string> => (raw) => (typeof raw === 'string' && isValidTokenValue(token, raw) ? raw : INVALID);
const exportLook = obj({
  kind: oneOf(LOOK_KINDS),
  palette: obj(Object.fromEntries(ARTIFACT_THEME_VARS.map(([, token]) => [token, lookToken(token)])) as Record<TokenName, Parser<string>>),
}) as Parser<ArtifactExportLook>;
const refusedText = obj({ refused: localizedMessage });
const bundleToolName = nonEmpty(MAX_BUNDLE_TOOL_NAME_CHARS);
const bundleTool = either(obj({ kind: oneOf(['model'] as const) }), obj({ kind: oneOf(['tool'] as const), name: bundleToolName, server: opt(bundleToolName) }));
const appVersion = nonEmpty(64);
const unreadBundle = either(
  obj({ kind: oneOf(['newer'] as const), schemaVersion: int(1, Number.MAX_SAFE_INTEGER), supported: int(1, Number.MAX_SAFE_INTEGER), appVersion: opt(appVersion) }),
  obj({ kind: oneOf(['bad'] as const), cause: localizedMessage }),
);
const bundleSummary = either(
  obj({
    kind: oneOf(['artifact'] as const),
    title: str(MAX_ARTIFACT_TITLE_CHARS),
    versions: int(1, Number.MAX_SAFE_INTEGER),
    size: int(1, MAX_BUNDLE_BYTES),
    exportedAt: artifactTime,
    appVersion,
    includesState: bool,
    tools: arr(bundleTool, MAX_BUNDLE_TOOLS),
    chatId: id,
    name: nonEmpty(64),
    folder: filePath,
  }),
  unreadBundle,
) as Parser<ArtifactImportSummary>;
const designBundleSummary = either(
  obj({
    kind: oneOf(['design'] as const),
    title: str(MAX_DESIGN_BUNDLE_TITLE_CHARS),
    version: artifactVersion,
    versions: arr(obj({ version: artifactVersion, finishedAt: artifactTime }), MAX_DESIGN_BUNDLE_VERSIONS, 1),
    decisions: int(0, Number.MAX_SAFE_INTEGER),
    screens: int(0, Number.MAX_SAFE_INTEGER),
    size: int(1, MAX_BUNDLE_BYTES),
    exportedAt: artifactTime,
    appVersion,
    includesReferences: bool,
    chatId: id,
    name: nonEmpty(64),
    folder: filePath,
  }),
  unreadBundle,
) as Parser<DesignImportSummary>;
const exportScreenId = nonEmpty(MAX_EXPORT_SCREEN_ID_CHARS);
const designVersionList = obj({
  title: str(MAX_DESIGN_BUNDLE_TITLE_CHARS),
  versions: arr(either(
    obj({
      version: artifactVersion,
      finishedAt: artifactTime,
      size: int(0, Number.MAX_SAFE_INTEGER),
      decisions: int(0, Number.MAX_SAFE_INTEGER),
      screens: int(0, Number.MAX_SAFE_INTEGER),
      referencesSize: int(0, Number.MAX_SAFE_INTEGER),
      references: int(0, Number.MAX_SAFE_INTEGER),
      feedback: int(0, Number.MAX_SAFE_INTEGER),
      pages: opt(obj({
        screens: arr(exportScreenId, MAX_EXPORT_SCREENS),
        sizes: arr(obj({ name: str(MAX_DESIGN_NAME_CHARS), width: int(1, Number.MAX_SAFE_INTEGER) }), MAX_EXPORT_SIZES, 1),
        mainSize: int(1, Number.MAX_SAFE_INTEGER),
      })),
    }),
    obj({ version: artifactVersion, finishedAt: artifactTime, unavailable: localizedMessage }),
  ), MAX_DESIGN_BUNDLE_VERSIONS),
  screens: opt(arr(obj({
    id: exportScreenId,
    stem: nonEmpty(MAX_EXPORT_SCREEN_ID_CHARS),
    title: str(MAX_DESIGN_BUNDLE_TITLE_CHARS),
    states: arr(nonEmpty(MAX_DESIGN_NAME_CHARS), MAX_EXPORT_STATES),
  }), MAX_EXPORT_SCREENS * MAX_DESIGN_BUNDLE_VERSIONS)),
}) as Parser<DesignVersionList>;
const designPagesProgress: Parser<DesignPagesProgress> = obj({
  exportId: transferId,
  built: int(0, MAX_EXPORT_PAGES),
  total: int(1, MAX_EXPORT_PAGES),
  page: opt(str(MAX_DESIGN_BUNDLE_TITLE_CHARS)),
});
// a forge avatar key: SHA-256 hex (core/forge/avatars.ts avatarKey)
const forgeServerOverride: Parser<ForgeServerOverride> = obj({
  webUrl: message,
  apiUrl: opt(message),
  oauth: opt(obj({ clientId: label, clientSecret: opt(label) })),
});
const avatarKeyParser: Parser<string> = (raw) => (typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw) ? raw : INVALID);
const forgeKind = oneOf(['github', 'gitlab'] as const);
const forgeOperation = oneOf(FORGE_GIT_OPERATIONS);
const forgeAccountId = nullable(label);
const remoteLocation: Parser<RemoteLocation> = obj({ protocol: oneOf(['https', 'ssh'] as const), host: label, port: opt(int(1, 65535)), path: message, usernameHint: opt(label), aliasResolved: bool });
const remoteEndpoint: Parser<RemoteEndpoint> = obj({ remote: label, fetch: opt(remoteLocation), push: opt(remoteLocation) });
const remoteEndpoints = arr(remoteEndpoint, MAX_REMOTE_ENDPOINTS);
const ciId = int(1, Number.MAX_SAFE_INTEGER);
const ciCount = int(0, Number.MAX_SAFE_INTEGER);
const ciState = oneOf(CI_STATES);
const gitSha: Parser<string> = (raw) => (typeof raw === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(raw) ? raw : INVALID);
const ciRepo: Parser<CiRepo> = obj({ projectKey: opt(filePath), authorityKey: label, project: label, pushRemote: opt(label), endpoints: remoteEndpoints, branch: opt(label), sha: opt(gitSha) });
const worktreeRepository: Parser<WorktreeRepository> = either(
  obj({ kind: oneOf(['repository'] as const), repository: obj({ projectPath: filePath, project: label, endpoints: remoteEndpoints, pushRemote: opt(label), branch: opt(label) }) }),
  obj({ kind: oneOf(['pending', 'none'] as const) }),
);
/** A worktrees.call forgeRepository answer, which no wire parser reads, checked before main builds a CiRepo from it. */
export function parseWorktreeRepository(raw: unknown): WorktreeRepository | undefined {
  const parsed = worktreeRepository(raw);
  return parsed === INVALID ? undefined : parsed;
}
const worktreeMergeFacts: Parser<WorktreeMergeFacts> = obj({
  worktreeId: id,
  branchSha: gitSha,
  ahead: bool,
  target: nonEmpty(MAX_LABEL_CHARS),
  targetSha: gitSha,
  upstreamSha: opt(gitSha),
  upstreamBranch: opt(nonEmpty(MAX_LABEL_CHARS)),
  contained: bool,
});
const protectionPatterns = arr(nonEmpty(MAX_PROTECTION_PATTERN_CHARS), MAX_PROTECTION_PATTERNS);
const remoteBranchProtection: Parser<RemoteBranchProtection> = obj({
  remote: label,
  rules: arr(obj({ include: protectionPatterns, exclude: protectionPatterns, syntax: oneOf(['fnmatch', 'gitlab'] as const) }), MAX_PROTECTION_RULES),
});
const protectedBranches = arr(remoteBranchProtection, MAX_PROTECTED_REMOTES);
const lineNumber = int(1, 10_000_000);
const forgeLinkTarget: Parser<ForgeLinkTarget> = either<ForgeLinkTarget, ForgeLinkTarget>(
  obj({ kind: oneOf(['file'] as const), sha: gitSha, path: filePath, range: opt(obj({ start: lineNumber, end: lineNumber })) }),
  either<ForgeLinkTarget, ForgeLinkTarget>(
    obj({ kind: oneOf(['commit'] as const), sha: gitSha }),
    obj({ kind: oneOf(['reference'] as const), reference: obj({ sigil: oneOf(['#', '!'] as const), number: int(1, MAX_REFERENCE_NUMBER), path: opt(label) }) }),
  ),
);
const historyAuthor: Parser<HistoryAuthor> = obj({ sha: gitSha, email: str(MAX_AUTHOR_EMAIL_CHARS), name: str(MAX_AUTHOR_NAME_CHARS) });
const cloneAccount: Parser<CloneAccount> = obj({ accountId: label, login: label, serverId: label, serverName: label, kind: forgeKind, avatarKey: opt(avatarKeyParser), needsSignIn: bool });
const cloneRow: Parser<CloneRow> = obj({
  key: label,
  namespace: message,
  name: label,
  description: opt(message),
  visibility: oneOf(CLONE_VISIBILITIES),
  pill: opt(oneOf(CLONE_PILLS)),
  updatedAt: opt(label),
});
const publishNamespace = obj({ value: str(MAX_OWNER_VALUE_CHARS), kind: oneOf(['personal', 'org', 'group'] as const), path: message, internal: bool });
const publishAccount = obj({ accountId: label, serverName: label, login: label, kind: forgeKind, personal: publishNamespace });
const pushedRepo: Parser<PushedRepo> = obj({ projectKey: opt(filePath), authorityKey: label, endpoints: remoteEndpoints });
const ciTarget: Parser<CiTarget> = either<CiTarget, CiTarget>(
  either<CiTarget, CiTarget>(obj({ jobId: ciId }), obj({ pipelineId: ciId })),
  either<CiTarget, CiTarget>(obj({ runId: ciId }), obj({ sha: gitSha })),
);
const ciStep: Parser<CiStepView> = obj({ number: ciCount, name: label, state: ciState });
const ciJob: Parser<CiJobView> = obj({
  id: ciId,
  name: label,
  stage: label,
  state: ciState,
  kind: oneOf(['job', 'bridge', 'external'] as const),
  runId: opt(ciId),
  allowedFailure: opt(bool),
  durationSeconds: opt(ciCount),
  startedAt: opt(label),
  finishedAt: opt(label),
  runner: opt(label),
  canRetry: bool,
  canCancel: bool,
  hasLog: bool,
  steps: opt(arr(ciStep, 1000)),
});
const ciPipeline: Parser<CiPipelineView> = obj({
  serverId: label,
  serverName: label,
  kind: forgeKind,
  id: ciCount,
  number: ciCount,
  state: ciState,
  ref: opt(label),
  sha: opt(label),
  durationSeconds: opt(ciCount),
  startedAt: opt(label),
  jobsDone: ciCount,
  jobsTotal: ciCount,
  failedCount: ciCount,
  canRetry: bool,
  canCancel: bool,
  jobs: arr(ciJob, MAX_ITEMS),
  runs: opt(arr(obj({ id: ciId, stage: label, canRetry: bool, canCancel: bool }), MAX_ITEMS)),
  truncated: opt(bool),
});
const ciError = obj({ status: oneOf(['error'] as const), message: localizedMessage });
const ciStatus: Parser<CiStatus> = either<CiStatus, CiStatus>(
  either<CiStatus, CiStatus>(obj({ status: oneOf(['loading', 'none'] as const) }), obj({ status: oneOf(['ready'] as const), pipeline: ciPipeline, head: opt(label) })),
  ciError,
);
const ciLog: Parser<CiLog> = either<CiLog, CiLog>(
  either<CiLog, CiLog>(
    obj({ status: oneOf(['loading'] as const) }),
    obj({
      status: oneOf(['ready'] as const),
      job: ciJob,
      pipeline: obj({ id: ciId, number: ciId, ref: opt(label) }),
      serverName: label,
      kind: forgeKind,
      reset: bool,
      text: str(MAX_JOB_LOG_BYTES),
      truncated: bool,
      live: bool,
    }),
  ),
  either<CiLog, CiLog>(
    obj({ status: oneOf(['githubRunning'] as const), job: ciJob, serverName: label }),
    obj({ status: oneOf(['error'] as const), message: localizedMessage, job: opt(ciJob), serverName: opt(label), failure: opt(oneOf(['gone', 'unavailable'] as const)) }),
  ),
);
const ciCommitStatus: Parser<CiCommitStatus> = either<CiCommitStatus, CiCommitStatus>(
  either<CiCommitStatus, CiCommitStatus>(obj({ status: oneOf(['loading', 'none'] as const) }), obj({ status: oneOf(['ready'] as const), pipeline: obj({ id: ciCount, number: ciCount, state: ciState, serverName: label, kind: forgeKind }) })),
  ciError,
);
const forgeToolInput = dict(value, MAX_KEY_CHARS, MAX_ITEMS);
const forgeTarget = obj({ serverId: label, repoPath: label, accountId: label, sourceBranch: opt(label), targetBranch: opt(label), sourceRepoPath: opt(label), contentHash: opt(sha256Hex) });
// a remote chat's theme tools (user.theme.*, themes.relay.*); the tool input and the card are data the core holding the store
// checks again, as it checks a local tool call
const themeRecord: Parser<Readonly<Record<string, unknown>>> = (raw) =>
  (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && themeData(raw) !== INVALID ? (raw as Readonly<Record<string, unknown>>) : INVALID);
// a character sheet's facts name characters by their index in the set
const setCharacter = int(0, MAX_SET_CHARACTERS - 1);
const sheetState = oneOf(CHARACTER_STATES);
const sheetFacts: Parser<CharacterSheetFacts> = obj({
  sheets: arr(arr(setCharacter, MAX_SET_CHARACTERS, 1), MAX_SHEETS),
  omitted: arr(setCharacter, MAX_SET_CHARACTERS),
  unfit: arr(setCharacter, MAX_SET_CHARACTERS),
  undrawn: arr(setCharacter, MAX_SET_CHARACTERS),
  stills: arr(obj({ character: setCharacter, state: sheetState }), MAX_SET_CHARACTERS * CHARACTER_STATES.length),
  clipped: arr(obj({ character: setCharacter, state: sheetState, shown: int(1, MAX_STRIP_FRAMES), frames: int(1, MAX_STRIP_FRAMES) }), MAX_SET_CHARACTERS * CHARACTER_STATES.length),
  selection: oneOf(CHARACTER_SELECTIONS),
  wallpaper: bool,
});
const themeContent: Parser<readonly ThemeContentPart[]> = arr(either<ThemeContentPart, ThemeContentPart>(
  obj({ type: oneOf(['text'] as const), text: str(MAX_RELAYED_THEME_TEXT_CHARS) }),
  obj({ type: oneOf(['image'] as const), png: bytes(MAX_RELAYED_THEME_PNG_BYTES) }),
), 16);
// exactly what the ThemeRead tool sends: its schema bounds `theme` at 64 characters, and the tool drops an empty one
// a draft only by its id, so no other text of a remote core's request reaches main's log or this computer's store
const draftId: Parser<string> = (raw) => (typeof raw === 'string' && DRAFT_ID.test(raw) ? raw : INVALID);
const themeReadRequest: Parser<ThemeReadRequest> = obj({
  about: opt(oneOf(THEME_READ_ABOUT)), theme: opt(nonEmpty(64)), draft: opt(draftId), sprites: opt(arr(nonEmpty(MAX_READ_SPRITE_REF_CHARS), MAX_READ_SPRITES, 1)), region: opt(oneOf(CSS_REGIONS)),
  preview: opt(oneOf(THEME_PREVIEW_VIEWS)), look: opt(lookKind), sheetCharacters: opt(arr(nonEmpty(MAX_SHEET_REF_CHARS), MAX_SHEET_REFS, 1)),
});
const themeReadAnswer: Parser<ThemeReadAnswer> = obj({ content: themeContent, isError: opt(yes) });
const themeProject: Parser<RelayedThemeProject> = obj({ key: filePath, name: label });
// the chat becomes a history entry's actor, so its id takes the actor's bound here, where a remote core's request arrives
const themeChatId = nonEmpty(MAX_CHANGE_ID_CHARS);
const themeChat = obj({ id: themeChatId, title: opt(label) });
const themeStageShape = {
  tool: oneOf(['set', 'schedule'] as const), input: themeRecord, toolCallId: key, chat: themeChat, planMode: bool, upload: opt(id),
};
const themeStageRequest: Parser<ThemeStageRequest> = obj(themeStageShape);
const themeStageAnswer: Parser<ThemeStageAnswer> = either<ThemeStageAnswer, ThemeStageAnswer>(
  obj({ kind: oneOf(['done'] as const), content: themeContent, details: themeRecord, isError: opt(yes), notes: opt(str(MAX_RELAYED_THEME_TEXT_CHARS)) }) as unknown as Parser<ThemeStageAnswer>,
  obj({
    kind: oneOf(['change'] as const), stageId: id, card: themeRecord, details: themeRecord,
    summary: obj({ text: str(MAX_RELAYED_THEME_TEXT_CHARS), pngs: opt(arr(bytes(MAX_RELAYED_THEME_PNG_BYTES), MAX_SHEETS, 1)) }),
    onTheFly: bool, notes: opt(str(MAX_RELAYED_THEME_TEXT_CHARS)), computer: opt(str(MAX_COMPUTER_NAME_CHARS)),
  }) as unknown as Parser<ThemeStageAnswer>,
);
const themeCommitAnswer: Parser<ThemeCommitAnswer> = either<ThemeCommitAnswer, ThemeCommitAnswer>(
  obj({ outcome: oneOf(['applied', 'kept', 'reverted', 'stopped', 'outdated', 'unchanged'] as const) }),
  obj({ refused: message, laterChange: opt(themeRecord) }) as unknown as Parser<ThemeCommitAnswer>,
);
const themeUploadStart = { sessionId: key, sha256: sha256Hex, bytes: int(1, MAX_THEME_UPLOAD_BYTES), name: opt(nonEmpty(255)) };
const themeUploadChunk = { uploadId: id, offset: int(0, MAX_THEME_UPLOAD_BYTES), data: bytes(THEME_UPLOAD_CHUNK_BYTES) };
const themeUploadAck = obj({ received: int(0, MAX_THEME_UPLOAD_BYTES), complete: bool });
const themePreview = { stageId: id, promptId: id, on: bool };
// the routed-endpoint calls (shared/endpoint-relay.ts): every family checks the same bounds on every hop
const ENDPOINT_ATTACH_ID = /^[0-9a-f]{32}$/;
const endpointHandle: Parser<string> = (raw) => (typeof raw === 'string' && ENDPOINT_HANDLE_PATTERN.test(raw) ? raw : INVALID);
const endpointHeader: Parser<readonly [string, string]> = (raw) =>
  Array.isArray(raw) && raw.length === 2 && typeof raw[0] === 'string' && typeof raw[1] === 'string' && isEndpointHeader(raw[0], raw[1]) ? [raw[0], raw[1]] : INVALID;
const endpointHeaders = arr(endpointHeader, ENDPOINT_HEADERS_MAX) as Parser<EndpointHeaders>;
const endpointAsker: Parser<EndpointAsker> = obj({ hostId: id, attachId: (raw) => (typeof raw === 'string' && ENDPOINT_ATTACH_ID.test(raw) ? raw : INVALID) });
const windowsDrive: Parser<string> = (raw) => (typeof raw === 'string' && WINDOWS_DRIVE_LETTER.test(raw) ? raw : INVALID);
const windowsLinksDigest: Parser<string> = (raw) => (typeof raw === 'string' && WINDOWS_LINKS_DIGEST.test(raw) ? raw : INVALID);
const windowsLinksFolderShape = { drive: windowsDrive, folder: str(MAX_PATH_CHARS) };
const windowsLinksRequestShape = { ...windowsLinksFolderShape, known: opt(windowsLinksDigest) };
const windowsLinksAnswer: Parser<WindowsLinksAnswer> = obj({ digest: windowsLinksDigest, paths: opt(arr(filePath, MAX_WINDOWS_LINKS)) });
const endpointOpenShape = { method: oneOf(['GET', 'POST', 'DELETE'] as const), headers: endpointHeaders, bodyBytes: int(0, ENDPOINT_BODY_MAX_BYTES), purpose: oneOf(['model', 'probe'] as const) };
const userEndpointTarget = obj({ definitionId: providerId, suffix: str(ENDPOINT_SUFFIX_MAX) });
const endpointUrl = nonEmpty(ENDPOINT_URL_MAX);
const viaHostEndpointTarget = obj({ hostId: id, url: endpointUrl, definitionId: opt(providerId), askedBy: opt(id) });
const executeEndpointTarget = obj({ url: endpointUrl });
const endpointWriteShape = { handle: endpointHandle, offset: int(0, ENDPOINT_BODY_MAX_BYTES), data: bytes(ENDPOINT_CHUNK_MAX_BYTES) };
const endpointHandleShape = { handle: endpointHandle };
const endpointOpened = obj({ handle: endpointHandle });
const endpointWritten = obj({ received: int(0, ENDPOINT_BODY_MAX_BYTES) });
const endpointHead: Parser<EndpointHeadResult> = either<EndpointHeadResult, EndpointHeadResult>(
  obj({ state: oneOf(['pending'] as const) }),
  obj({ state: oneOf(['answered'] as const), status: int(100, 599), headers: endpointHeaders }),
);
const endpointRead = obj({ data: bytes(ENDPOINT_CHUNK_MAX_BYTES), done: bool });
const themePreviewAnswer = obj({ showing: bool, refused: opt(oneOf(THEME_SHOW_REFUSALS)) });
const themeShot = obj({ shotId: id, url: nonEmpty(MAX_ID_CHARS * 2), width: int(1, MAX_SHOT_SIDE), height: int(1, MAX_SHOT_SIDE) });
const captureRefused = obj({ kind: oneOf(['refused'] as const), reason: oneOf(THEME_CAPTURE_REFUSALS) });
const captureTaken: Parser<ThemeCaptureTaken> = either<ThemeCaptureTaken, ThemeCaptureTaken>(obj({ kind: oneOf(['shot'] as const), shot: themeShot }), captureRefused);
// the draft's theme is data: main checks it (AgentThemes.validated) before it paints it
const themeShotTaken: Parser<ThemeShotTaken> = either<ThemeShotTaken, ThemeShotTaken>(
  either<ThemeShotTaken, ThemeShotTaken>(obj({ kind: oneOf(['shot'] as const), shot: themeShot, granted: bool }), captureRefused),
  obj({ kind: oneOf(['draft'] as const), captureId: id, draft: obj({ name: nonEmpty(MAX_THEME_NAME_CHARS), theme: themeRecord }) }) as unknown as Parser<ThemeShotTaken>,
);
const notGranted: Parser<false> = (raw) => (raw === false ? false : INVALID);
const themeShotCaptured: Parser<ThemeShotCaptured> = either<ThemeShotCaptured, ThemeShotCaptured>(obj({ kind: oneOf(['shot'] as const), shot: themeShot, granted: notGranted }), captureRefused);

const relayedForgeShape = { toolCallId: id, folder: filePath, endpoints: remoteEndpoints, pushRemote: opt(label), branch: opt(label), tool: label, input: forgeToolInput, expected: opt(forgeTarget), page: opt(yes) };
const forgeToolRequest: Parser<ForgeToolRequest> = obj({ tool: label, input: forgeToolInput, authorityKey: label, projectKey: opt(filePath), project: label, endpoints: remoteEndpoints, pushRemote: opt(label), branch: opt(label), expected: opt(forgeTarget), forPage: opt(yes) });
const forgePageTarget: Parser<ForgePageTarget> = (raw) => parseForgePageTarget(raw) ?? INVALID;
// details another version shaped otherwise are dropped, never the answer
const forgeToolDetails: Parser<ForgeToolDetails | undefined> = (raw) => parseForgeToolDetails(raw);
const forgeToolAnswer: Parser<ForgeToolAnswer> = obj({
  text: str(MAX_FORGE_TOOL_TEXT_CHARS),
  isError: opt(yes),
  refusal: opt(obj({
    serverId: label,
    serverLabel: label,
    project: label,
    account: nullable(obj({ id: label, login: label, avatarKey: opt(avatarKeyParser) })),
    reason: oneOf(['noAccount', 'orgAccess'] as const),
    org: opt(obj({ name: label, kind: oneOf(['sso', 'approval'] as const) })),
  })),
  details: opt(forgeToolDetails),
});
const permissionDetailShape = obj({
  title: opt(localizedLabel),
  subtitle: opt(localizedLabel),
  facts: opt(arr(obj({ label: localizedLabel, value: label, detail: opt(label), avatar: opt(obj({ key: opt(avatarKeyParser) })), note: opt(localizedLabel) }), MAX_ACTIONS)),
  content: opt(obj({ label: localizedLabel, text: str(MAX_FORGE_TOOL_TEXT_CHARS) })),
  alwaysAllowLabel: opt(localizedLabel),
  approvedStatus: opt(localizedLabel),
});
const permissionDetail: Parser<PermissionDetail> = (raw) => {
  const parsed = permissionDetailShape(raw);
  if (parsed === INVALID) return INVALID;
  const { facts, ...rest } = parsed;
  return { ...rest, ...(facts ? { facts: [...facts] } : {}) };
};
const forgeSuggestionShape = obj({
  type: oneOf(['addRules'] as const),
  rules: arr(obj({ toolName: label, ruleContent: opt(label) }), 1),
  behavior: oneOf(['allow'] as const),
  destination: oneOf(['localSettings'] as const),
});
const forgeSuggestion: Parser<PermissionUpdate> = (raw) => {
  const parsed = forgeSuggestionShape(raw);
  return parsed === INVALID ? INVALID : { ...parsed, rules: [...parsed.rules] };
};
const forgeDescribeAnswer: Parser<ForgeDescribeAnswer> = either(
  obj({ ok: (raw): true | typeof INVALID => (raw === true ? true : INVALID), project: label, forge: opt(oneOf(['github', 'gitlab'] as const)), target: forgeTarget, detail: opt(permissionDetail), suggestion: opt(forgeSuggestion) }),
  obj({ ok: (raw): false | typeof INVALID => (raw === false ? false : INVALID), answer: forgeToolAnswer }),
);
const repoAccountOption: Parser<RepoAccountOption> = obj({
  id: label,
  login: label,
  name: opt(label),
  avatarKey: opt(avatarKeyParser),
  needsSignIn: bool,
  checking: opt(bool),
  canPush: opt(bool),
  owner: opt(bool),
  ssoRequired: opt(bool),
  appNotApproved: opt(bool),
});
const repoServerFacts = {
  serverId: label,
  server: label,
  kind: forgeKind,
  remotes: arr(label, MAX_REMOTE_ENDPOINTS),
  isPush: bool,
  repoPath: message,
  accounts: arr(repoAccountOption, MAX_ACTIONS),
  checkFailed: opt(bool),
};
const repoServerAccounts: Parser<RepoServerAccounts> = either(
  obj({ ...repoServerFacts, state: oneOf(['auto', 'chosen', 'signInAgain'] as const), how: oneOf(RESOLVE_HOWS), account: repoAccountOption }),
  obj({ ...repoServerFacts, state: oneOf(['choose', 'ownCredentials', 'signIn'] as const) }),
);
const repoAccountsView: Parser<RepoAccountsView> = obj({
  projectKey: filePath,
  project: label,
  servers: arr(repoServerAccounts, MAX_ACTIONS),
});
const hostDefaultsView: Parser<HostDefaultsView> = either(
  obj({ state: oneOf(['loading', 'error'] as const) }),
  obj({
    state: oneOf(['ready'] as const),
    servers: arr(obj({
      serverId: label,
      server: label,
      kind: forgeKind,
      gitHosts: arr(label, MAX_ACTIONS),
      accounts: arr(obj({ id: label, login: label, avatarKey: opt(avatarKeyParser) }), MAX_ACTIONS),
      defaultAccountId: opt(label),
    }), MAX_ACTIONS),
  }),
);
const chooseAccountRowsShape = { requestId: id, accounts: arr(repoAccountOption, MAX_ACTIONS), checking: bool, preselectId: opt(label) };
const chooseAccountAnswer: Parser<ChooseAccountAnswer> = either(
  obj({ kind: oneOf(['account'] as const), accountId: forgeAccountId }),
  obj({ kind: oneOf(['cancelled', 'signInAnother'] as const) }),
);
const chosenBinding = obj({ projectKey: filePath, serverId: label, accountId: forgeAccountId, operation: opt(forgeOperation) });
const tokenName: Parser<string> = (raw) => (typeof raw === 'string' && TWEAK_TOKEN_NAME.test(raw) ? raw : INVALID);
const designPreviewInfo: Parser<DesignPreviewInfo> = obj({
  path: filePath,
  screenId: nullable(label),
  title: nullable(label),
  breakpoints: arr(obj({ name: id, width: designWidth }), MAX_ACTIONS),
  primary: designWidth,
  checked: arr(designWidth, MAX_ACTIONS),
  journey: arr(designWidth, MAX_ACTIONS),
  states: arr(id, MAX_ACTIONS),
  tweaks: opt(nullable(obj({
    toolCallId: key,
    controls: arr(obj({
      id,
      label,
      property: tokenName,
      kind: oneOf(['swatch', 'segment'] as const),
      stops: arr(obj({ token: tokenName, value: label }), MAX_TWEAK_STOPS, MIN_TWEAK_STOPS),
      locked: nullable(obj({ decisionId: id, value: label })),
    }), MAX_TWEAK_CONTROLS, MIN_TWEAK_CONTROLS),
  }))),
});

const renderWidth = int(MIN_RENDER_WIDTH, MAX_RENDER_WIDTH);
const px = (raw: unknown): number | typeof INVALID => (typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw) <= MAX_PROBE_PX ? raw : INVALID);
const probeLine = str(MAX_PROBE_LINE_CHARS);
const renderScaleOf: Parser<number> = (raw) => (typeof raw === 'number' && raw > 0 && raw <= MAX_RENDER_SCALE ? raw : INVALID);
const probeText = nullable(probeLine);
const designProbeResult: Parser<DesignProbeResult> = obj({
  widths: arr(obj({
    width: renderWidth,
    contentHeight: px,
    scrollWidth: px,
    clientWidth: px,
    overflow: bool,
    overflowing: arr(obj({ element: probeLine, width: px }), MAX_OVERFLOWING),
    elements: arr(obj({ tag: id, id: probeText, component: probeText, variant: probeText, bind: probeText, rect: obj({ x: px, y: px, w: px, h: px }), visible: bool }), MAX_PROBE_ELEMENTS),
  }), MAX_PROBE_WIDTHS),
  consoleErrors: arr(probeLine, MAX_CONSOLE_ERRORS),
  sweep: opt(obj({ from: renderWidth, to: renderWidth, step: int(1, MAX_RENDER_WIDTH), overflowAt: arr(obj({ width: renderWidth, scrollWidth: px }), MAX_RENDER_WIDTH) })),
});

// a journey's steps, validated again on the receiving side as they were by core's tool (parseJourneySteps)
const journeySteps: Parser<readonly JourneyStep[]> = (raw) => {
  const parsed = parseJourneySteps(raw);
  return 'steps' in parsed ? parsed.steps : INVALID;
};
// a render's steps bring the page to a state, so no assert need follow an action
const renderSteps: Parser<readonly JourneyStep[]> = (raw) => {
  const parsed = parseJourneySteps(raw, { asserts: false });
  return 'steps' in parsed ? parsed.steps : INVALID;
};
const renderMedia = obj({
  colorScheme: oneOf(['light', 'dark'] as const),
  reducedMotion: oneOf(['no-preference', 'reduce'] as const),
  forcedColors: oneOf(['none', 'active'] as const),
  contrast: oneOf(['no-preference', 'more', 'less'] as const),
  reducedTransparency: oneOf(['no-preference', 'reduce'] as const),
});
const renderRegion = either(oneOf(['fullPage'] as const), obj({ selector: nonEmpty(MAX_RENDER_SELECTOR_CHARS) }));
const renderFrame = obj({ image: bytes(MAX_DATA_CHARS), mimeType: oneOf(['image/jpeg', 'image/png'] as const), cssWidth: int(1, MAX_RENDER_WIDTH), cssHeight: int(1, RENDER_FRAME_HEIGHT), top: int(0, MAX_PROBE_PX) });
// main parsed the page's output as hostile already; these bound it again, so no answer ends core
const consoleLines = arr(str(MAX_CONSOLE_LINE_CHARS), MAX_CONSOLE_ERRORS);
const axeRuleId: Parser<string> = (raw) => (typeof raw === 'string' && AXE_RULE_ID.test(raw) ? raw : INVALID);
const axeViolation = obj({ id: axeRuleId, impact: oneOf(KEPT_AXE_IMPACTS), help: str(MAX_AXE_HELP_CHARS), selectors: arr(str(MAX_AXE_SELECTOR_CHARS), MAX_AXE_SELECTORS) });
const journeyStepResult = obj({ ok: bool, hiddenAt: opt(renderWidth), failure: opt(oneOf(JOURNEY_FAILURES)), message: opt(str(MAX_JOURNEY_MESSAGE_CHARS)) });
const designJourneyRun: Parser<DesignJourneyRun> = obj({
  widths: arr(obj({ width: renderWidth, passed: bool, steps: arr(journeyStepResult, MAX_JOURNEY_STEPS), outline: opt(str(MAX_JOURNEY_OUTLINE_CHARS)) }), MAX_PROBE_WIDTHS),
  consoleErrors: arr(probeLine, MAX_CONSOLE_ERRORS),
});
const projectFile = { kind: oneOf(['project'] as const), relPath: filePath };
const designFile = { kind: oneOf(['design'] as const), designId, relPath: filePath };
// a folder the core's permission gate granted the chat, by its path on the core's machine (user.browser.servedFolders)
const folderFile = { kind: oneOf(['folder'] as const), folder: filePath, relPath: filePath };
const relayedServedFile: Parser<RelayedServedFile> = either(either(obj({ ...projectFile, displayRoot: filePath }), obj({ ...designFile, displayRoot: filePath })), obj({ ...folderFile, displayRoot: filePath }));
const servedFileAnswer: Parser<ServedFileAnswer> = either(obj({ url: message, origin: label }), obj({ refused: message, unavailable: opt(bool) }));

const CORE_REQUESTS: Tables<CoreToMain>['requests'] = {
  'secrets.get': method(obj({ key }), maybe(message)),
  'secrets.store': method(obj({ key, value: message }), done),
  'secrets.delete': method(obj({ key }), done),
  'secrets.keys': method(obj({}), arr(key, MAX_ITEMS)),
  'notifications.show': method(
    obj({ severity: oneOf(['info', 'warn', 'error'] as const), message: localizedMessage, modal: opt(bool), unlessFocused: opt(bool), actions: arr(localizedLabel, MAX_ACTIONS) }),
    maybe(actionIndex),
  ),
  'dialogs.pickFolder': method(obj({ title: opt(localizedLabel), defaultPath: opt(filePath), buttonLabel: opt(localizedLabel) }), maybe(filePath)),
  'dialogs.pickFile': method(
    obj({ title: opt(localizedLabel), defaultPath: opt(filePath), filters: opt(dict(arr(label, MAX_ACTIONS), MAX_LABEL_CHARS, MAX_ACTIONS)) }),
    maybe(filePath),
  ),
  'dialogs.pickSaveFile': method(
    obj({ title: opt(localizedLabel), defaultPath: opt(filePath), filters: opt(dict(arr(label, MAX_ACTIONS), MAX_LABEL_CHARS, MAX_ACTIONS)) }),
    maybe(filePath),
  ),
  'clipboard.writeText': method(obj({ text }), done),
  'shell.openExternal': method(obj({ url: message }), bool),
  'shell.openFolder': method(obj({ path: filePath }), bool),
  'shell.revealPath': method(obj({ path: filePath }), done),
  'editor.openFile': method(
    obj({
      path: filePath,
      options: opt(obj({ line: opt(num), preview: opt(bool), editor: opt(oneOf(['text'] as const)), panelId: opt(id), preserveFocus: opt(bool) })),
    }),
    done,
  ),
  'editor.openUntitled': method(obj({ content: text, language: label, panelId: opt(id) }), done),
  'editor.readText': method(obj({ path: filePath }), text),
  'editor.isDirty': method(obj({ path: filePath }), bool),
  'editor.showDiff': method(
    obj({
      titleTemplate: localizedLabel,
      filePath,
      left: diffSide,
      right: diffSide,
      purpose: oneOf(['proposal', 'checkpoint'] as const),
      column,
      preserveFocus: opt(bool),
      preview: opt(bool),
      panelId: opt(id),
      approvalId: opt(label),
    }),
    obj({ viewId: id }),
  ),
  'editor.closeDiff': method(obj({ viewId: id }), done),
  'editor.showMarkdownPreview': method(obj({ path: filePath, panelId: opt(id), content: opt(text) }), done),
  'editor.openHostSettings': method(obj({ query: opt(label), section: opt(section) }), done),
  'editor.openSettingsFile': method(obj({ scope: oneOf(['user', 'project', 'local'] as const), key: opt(label) }), done),
  'editor.showChatReview': method(obj({ panelId: id, scope: reviewScope }), done),
  'editor.searchHostExtensions': method(obj({ query: label }), done),
  'trust.request': method(obj({ folderPath: filePath }), bool),
  'state.update': method(obj({ scope: stateScope, key, value }), done),
  'lifecycle.reload': method(obj({}), done),
  'network.resolveProxy': method(obj({ url: message }), label),
  'logs.show': method(obj({ name: id, preserveFocus: bool }), done),
  'shell.trash': method(obj({ path: filePath }), done),
  'dialogs.ask': method(
    obj({
      severity: oneOf(['info', 'warning', 'danger'] as const),
      message: localizedMessage,
      detail: opt(localizedMessage),
      actions: arr(localizedLabel, MAX_ACTIONS),
      cancelLabel: opt(localizedLabel),
      defaultAction: opt(actionIndex),
      preview: opt(arr(text, MAX_ITEMS)),
    }),
    maybe(actionIndex),
  ),
  'askpass.prompt': method(
    obj({ kind: oneOf(['username', 'password', 'passphrase', 'confirm', 'notice'] as const), text: message }),
    obj({ answer: opt(message), cancelled: bool }),
  ),
  'askpass.credential': method(obj({ op: oneOf(['get', 'erase'] as const), fields: credentialFields, targetHelper: bool, origin: opt(credentialOrigin), cwd: opt(filePath), passwordHash: opt(passwordHash) }), credentialAnswer),
  'forge.chooseAccount': method(
    obj({ ...chooseAccountRowsShape, projectKey: opt(filePath), project: label, serverId: label, server: label, kind: forgeKind, repoPath: message, operation: forgeOperation }),
    chooseAccountAnswer,
  ),
  'scm.branchName': method(obj({ token: id }), maybe(label)),
  'worktrees.reviewSetup': method(obj({ projectPath: filePath, projectName: label, commands: arr(text, MAX_ITEMS) }), oneOf(['run', 'skip'] as const)),
  'worktrees.runSetup': method(
    obj({ worktreeId: id, cwd: filePath, commands: arr(text, MAX_ITEMS), env: dict(message, MAX_KEY_CHARS, MAX_ACTIONS) }),
    obj({ exitCode }),
  ),
  'worktrees.showSetupTerminal': method(obj({ worktreeId: id }), done),
  'worktrees.endTerminals': method(obj({ worktreeId: id }), done),
  'worktrees.confirmHandOff': method(
    obj({ direction: oneOf(['toWorktree', 'toProject'] as const), branch: opt(label), files: arr(obj({ path: filePath, letter: label, alsoUserEdits: bool }), MAX_ITEMS) }),
    bool,
  ),
  'worktrees.showRefusal': method(obj({ kind: oneOf(['handOff', 'apply'] as const), files: arr(worktreeFile, MAX_ITEMS) }), done),
  'worktrees.showApplyConflicts': method(obj({ worktreeId: id, files: arr(filePath, MAX_ITEMS) }), done),
  'user.credentials': method(obj({ provider: id, clientId: id }), brokerAnswer),
  'user.voice.speak': method(obj({ viewId: id, text }), done),
  'user.browser.tool': method(obj({ viewId: id, scope: id, tool: id, input: value, served: opt(relayedServedFile) }), browserToolAnswer),
  'browser.servedFileUrl': method(either(either(obj({ viewId: id, ...projectFile }), obj({ viewId: id, ...designFile })), obj({ viewId: id, ...folderFile })), servedFileAnswer),
  'user.browser.release': method(obj({ viewId: id, scope: id, closeTabs: bool, discard: opt(bool) }), done),
  'user.memory.search': method(obj({ clientId: id, query: text, k: searchCount, tiers: memoryTiers, injection: opt(bool), since: opt(memoryTime), until: opt(memoryTime), includeForgotten: opt(bool) }), searchedMemories),
  'user.memory.profile': method(obj({ clientId: id }), clientGlobalProfile),
  'user.memory.resolve': method(obj({ clientId: id, ids: relayedIds }), arr(globalMemoryResolution, MAX_RELAYED_MEMORIES)),
  'user.memory.apply': method(obj({ clientId: id, entries: arr(obj({ end: int(0, Number.MAX_SAFE_INTEGER), write: globalMemoryWrite }), MAX_ITEMS) }), obj({ through: int(0, Number.MAX_SAFE_INTEGER), ids: opt(arr(memoryId, MAX_ITEMS)) })),
  'user.memory.list': method(obj({ clientId: id, kinds: memoryKinds, tags: memoryTags, cursor: memoryListCursor }), globalMemoryListPage),
  'user.mcp.call': method(obj({ clientId: id, server: label, tool: label, args: mcpArgs }), value),
  'user.mcp.resources': method(obj({ clientId: id, server: label, kind: mcpResourceKind, cursor: opt(message) }), value),
  'user.mcp.readResource': method(obj({ clientId: id, server: label, uri: message }), value),
  'user.forge.tool': method(obj({ clientId: id, viewId: opt(id), ...relayedForgeShape }), forgeToolAnswer),
  'user.forge.describe': method(obj({ clientId: id, viewId: opt(id), approval: bool, ...relayedForgeShape }), forgeDescribeAnswer),
  'user.models.verdicts': method(obj({ clientId: id, verdicts: clientModelVerdicts }), done),
  'user.links.sync': method(obj({ clientId: id, ...windowsLinksRequestShape }) as Parser<{ readonly clientId: string } & WindowsLinksRequest>, windowsLinksAnswer),
  'user.links.release': method(obj({ clientId: id, ...windowsLinksFolderShape }), done),
  'user.endpoint.open': method(obj({ clientId: id, target: userEndpointTarget, ...endpointOpenShape }), endpointOpened),
  'user.endpoint.write': method(obj({ clientId: id, ...endpointWriteShape }), endpointWritten),
  'user.endpoint.head': method(obj({ clientId: id, ...endpointHandleShape }), endpointHead),
  'user.endpoint.read': method(obj({ clientId: id, ...endpointHandleShape }), endpointRead),
  'user.endpoint.close': method(obj({ clientId: id, ...endpointHandleShape }), done),
  'endpoint.viaHost.open': method(obj({ target: viaHostEndpointTarget, ...endpointOpenShape }), endpointOpened),
  'endpoint.viaHost.write': method(obj(endpointWriteShape), endpointWritten),
  'endpoint.viaHost.head': method(obj(endpointHandleShape), endpointHead),
  'endpoint.viaHost.read': method(obj(endpointHandleShape), endpointRead),
  'endpoint.viaHost.close': method(obj(endpointHandleShape), done),
  'user.theme.read': method(obj({ clientId: id, request: themeReadRequest, chat: themeChatId, folder: opt(filePath) }), themeReadAnswer),
  'user.theme.uploadStart': method(obj({ clientId: id, ...themeUploadStart }), obj({ uploadId: id })),
  'user.theme.uploadChunk': method(obj({ clientId: id, ...themeUploadChunk }), themeUploadAck),
  'user.theme.stage': method(obj({ clientId: id, folder: opt(filePath), ...themeStageShape }), themeStageAnswer),
  'user.theme.commit': method(obj({ clientId: id, stageId: id }), themeCommitAnswer),
  'user.theme.discard': method(obj({ clientId: id, stageId: id, keepDraft: opt(bool) }), done),
  'user.theme.preview': method(obj({ clientId: id, ...themePreview }), themePreviewAnswer),
  'user.theme.screenshotTake': method(obj({ clientId: id, chat: obj({ id: themeChatId }), draft: opt(draftId) }), themeShotTaken),
  'user.theme.screenshotCapture': method(obj({ clientId: id, captureId: id }), themeShotCaptured),
  'user.theme.screenshot': method(obj({ clientId: id, shotId: id }), obj({ png: bytes(MAX_RELAYED_THEME_PNG_BYTES) })),
  'user.theme.screenshotDrop': method(obj({ clientId: id, shotId: id }), done),
  'user.theme.installPrepare': method(
    obj({ clientId: id, url: str(MAX_INSTALL_URL_CHARS) }),
    either<UserThemeCalls['installPrepare']['result'], UserThemeCalls['installPrepare']['result']>(obj({ preview: installPreview, computer: str(MAX_COMPUTER_NAME_CHARS) }), obj({ refused: localizedMessage })),
  ),
  'user.theme.installCommit': method(obj({ clientId: id, ...installCommitShape, chat: themeChat }), installCommitted),
  'user.theme.installCancel': method(obj({ clientId: id, installId: id }), done),
  'views.drained': method(obj({ viewId: id, viewKey }), done),
  'chats.reveal': method(obj({ viewId: id, column }), bool),
  'views.merge': method(obj({ viewId: id, into: id }), bool),
  'chats.showSession': method(obj({ sessionId: id }), done),
  'design.openPreview': method(obj({ panelId: id, designId, relPath: filePath }), done),
  'design.capture': method(
    obj({ designId, relPath: filePath, width: renderWidth, state: nullable(id), scale: renderScaleOf }),
    obj({ png: bytes(MAX_DATA_CHARS), cssWidth: renderWidth, cssHeight: int(1, RENDER_FRAME_HEIGHT), contentHeight: int(0, MAX_PROBE_PX), scale: renderScaleOf }),
  ),
  'design.render': method(
    obj({ designId, relPath: filePath, width: renderWidth, state: nullable(id), media: renderMedia, steps: opt(renderSteps), region: opt(renderRegion), format: oneOf(['jpeg', 'png'] as const), maxSide: int(1, MAX_RENDER_IMAGE_SIDE), quality: int(1, 100), maxBytes: opt(int(1, MAX_DATA_CHARS)) }),
    obj({ frames: arr(renderFrame, MAX_FULL_PAGE_FRAMES, 1), contentHeight: int(0, MAX_PROBE_PX), scale: renderScaleOf, moving: bool, boxBottom: opt(int(0, MAX_PROBE_PX)) }),
  ),
  'design.probe': method(obj({ designId, relPath: filePath, widths: arr(renderWidth, MAX_PROBE_WIDTHS, 1), state: nullable(id), sweepTo: opt(renderWidth) }), designProbeResult),
  'design.journey': method(obj({ designId, relPath: filePath, widths: arr(renderWidth, MAX_PROBE_WIDTHS, 1), state: nullable(id), steps: journeySteps, outline: opt(bool) }), designJourneyRun),
  'design.replayJourney': method(obj({ panelId: id, designId, relPath: filePath, state: nullable(id), steps: journeySteps, reducedMotion: bool }), done),
  'artifacts.openTab': method(obj({ panelId: id, artifactId }), done),
  'artifacts.openGallery': method(obj({ panelId: id }), done),
  'artifacts.check': method(
    obj({ panelId: id, artifactId, state: opt(stateSnapshot) }),
    obj({ errors: consoleLines, violations: arr(axeViolation, MAX_AXE_VIOLATIONS), timedOut: opt(yes), thumbnail: opt(bytes(MAX_ARTIFACT_THUMBNAIL_BYTES)) }),
  ),
  'artifacts.render': method(
    obj({ panelId: id, artifactId, width: renderWidth, media: renderMedia, maxSide: int(1, MAX_RENDER_IMAGE_SIDE), quality: int(1, 100), maxBytes: opt(int(1, MAX_DATA_CHARS)), state: opt(stateSnapshot) }),
    obj({ image: bytes(MAX_DATA_CHARS), cssWidth: int(1, MAX_RENDER_WIDTH), cssHeight: int(1, RENDER_FRAME_HEIGHT), contentHeight: int(0, MAX_PROBE_PX) }),
  ),
  'window.locateProjectFolder': method(obj({ folderKey: filePath }), done),
  'themes.render': method(
    obj({ theme: themeData, view: oneOf(THEME_PREVIEW_VIEWS), look: opt(lookKind), characters: opt(arr(setCharacter, MAX_SHEET_REFS, 1)) }),
    obj({ pngs: arr(bytes(MAX_DATA_CHARS), MAX_SHEETS), sheet: opt(sheetFacts) }),
  ),
  'themes.screenshotTake': method(obj({ chat: obj({ id: themeChatId }), theme: opt(themeData), granted: opt(yes) }), captureTaken),
  'themes.screenshotRead': method(obj({ shotId: id }), obj({ png: bytes(MAX_DATA_CHARS) })),
  'themes.screenshotDrop': method(obj({ shotId: id }), done),
  'themes.applied': method(obj({ entryId: nonEmpty(MAX_ID_CHARS), chatId: opt(nonEmpty(MAX_ID_CHARS)), chatTitle: opt(str(MAX_LABEL_CHARS)), change: themeHistoryChange, previousName: opt(themeName), previousId: opt(nonEmpty(MAX_ID_CHARS)) }), obj({ outcome: oneOf(['kept', 'reverted'] as const) })),
  'themes.pendingSettled': method(obj({ entryId: nonEmpty(MAX_ID_CHARS), outcome: oneOf(['kept', 'reverted'] as const), arrangement: opt(value), atStart: opt(bool) }), done),
  'themes.pendingElsewhere': method(obj({ entryId: nonEmpty(MAX_ID_CHARS) }), done),
  'themes.pendingExtended': method(obj({ entryId: nonEmpty(MAX_ID_CHARS), change: themeHistoryChange, chatId: opt(nonEmpty(MAX_ID_CHARS)), chatTitle: opt(str(MAX_LABEL_CHARS)) }), done),
  'themes.currentArrangement': method(obj({}), obj({ arrangement: arrangementParser })),
  'themes.applyArrangement': method(obj({ arrangement: value, density: opt(finite) }), done),
  'themes.copyName': method(obj({ themeId, name: themeName }), obj({ name: themeName })),
  'themes.showInWindow': method(obj({ promptId: id, chatTitle: opt(str(MAX_LABEL_CHARS)), theme: themeData }), obj({ refused: opt(oneOf(THEME_SHOW_REFUSALS)) })),
  'themes.stopShowing': method(obj({ promptId: id }), done),
  'themes.cardOpened': method(obj({ stageId: id, theme: themeData }), done),
  'themes.cardClosed': method(obj({ stageId: id }), done),
  'themes.state': method(obj({}), obj({ kind: lookKind, themeId, decidedBy: id })),
  'themes.projectCharacter': method(obj({ key: filePath }), obj({ character: opt(obj({ themeId, name: nonEmpty(MAX_THEME_NAME_CHARS), by: oneOf(CHARACTER_CHOICE_BY) })) })),
  'themes.analyze': method(
    obj({ sha256: sha256Hex, mime: nonEmpty(64), width: int(1, 8192), height: int(1, 8192), kind: opt(oneOf(['image', 'animated', 'video'] as const)), durationMs: opt(int(0, MAX_VIDEO_MS)) }),
    obj({ thumb: bytes(MAX_THUMB_BYTES), stats: imageStats, palette: wallpaperPalette, width: int(1, 8192), height: int(1, 8192), still: opt(bytes(MAX_STILL_BYTES)), flash: opt(flashVerdict) }),
  ),
  'themes.analyzeSprite': method(
    obj({ sha256: sha256Hex, mime: nonEmpty(64), width: int(1, MAX_SPRITE_SIDE * 256), height: int(1, MAX_SPRITE_SIDE), strip: opt(characterStrip), animated: bool }),
    obj({ still: opt(bytes(MAX_SPRITE_BYTES * 4)), flash: flashVerdict }),
  ),
};

const MIRROR_TOPICS: Tables<MainToCore>['mirrors'] = {
  state: obj({ scope: stateScope, key, value }),
  trust: obj({ keys: trustedKeys, granted: arr(filePath, MAX_ITEMS), revoked: opt(arr(filePath, MAX_ITEMS)) }),
  folders: obj({ folders: arr(openFolder, MAX_ITEMS) }),
  panel: obj({ panelId: id, visible: bool, active: bool, column }),
  editor: editorMirror,
  terminal: terminalMirror,
  language: obj({ language: oneOf(['en', 'el'] as const) }),
  clientAuth: clientDelta(clientAuth),
  clientUser: clientDelta(clientUser),
  clientPolicy: clientDelta(clientPolicy),
  actingClient,
  hostSockets: obj({ agentFolder: opt(filePath), relayHandle: opt(filePath), relayNonces: opt(arr(credentialNonce, MAX_RELAY_NONCES)) }),
  clientEditor: clientDelta(editorMirror),
  clientTerminal: clientDelta(terminalMirror),
  clientLanguage: clientDelta(obj({ language: oneOf(['en', 'el'] as const) })),
  clientMcp: clientDelta(clientMcp),
  clientForges: clientDelta(clientForges),
  clientModels: clientDelta(clientModels),
  clientFeatures: clientDelta(clientFeatures),
  clientNetwork: obj({ authority: filePath, ...clientNetworkShape }),
  systemTheme: systemThemeMirror,
};

const MAIN_REQUESTS: Tables<MainToCore>['requests'] = {
  'core.shutdown': method(nothing, done),
  'chats.restore': method(obj({ viewId: id, folderKey: opt(filePath), permissions: opt(chatPermissions) }), done),
  'chats.startInWorktree': method(obj({ viewId: id, projectKey: filePath, worktreeId: id, permissions: opt(chatPermissions) }), done),
  'chats.openTranscript': method(obj({ viewId: id, hostId: id, file: filePath }), done),
  'chats.listMirrored': method(obj({ hostId: id, folder: filePath, query: opt(label), os: opt(oneOf(MIRROR_HOST_OSES)), project: opt(filePath) }), rows),
  'chats.whenSetUp': method(viewRef, done),
  'chats.sessionFileExists': method(obj({ viewId: id, sessionId: id }), bool),
  'chats.setWorktreeOptIn': method(obj({ panelId: id, startRef: label, bringChanges: bool }), done),
  'chats.restoreDraft': method(obj({ panelId: id, content: rows }), done),
  'chats.restoreSetup': method(obj({ panelId: id, setup: chatSetup }), obj({ refused: arr(setupRefusal, MAX_ITEMS) })),
  'chats.takeNewChatDefaults': method(panelRef, bool),
  'chats.restoreAttachments': method(obj({ panelId: id, pending: arr(chatAttachmentInput, MAX_ITEMS), refused: opt(arr(chatAttachmentInput, MAX_ITEMS)), replace: opt(yes) }), done),
  'chats.keepUndelivered': method(panelRef, rows),
  'chats.restorePages': method(obj({ viewId: id, urls: arr(message, MAX_ITEMS), activePage: opt(int(0, MAX_ITEMS)), ids: opt(arr(id, MAX_ITEMS)) }), done),
  'chats.reopenPages': method(obj({ viewId: id, urls: arr(message, MAX_ITEMS), activePage: opt(int(0, MAX_ITEMS)), ids: opt(arr(id, MAX_ITEMS)) }), obj({ deferred: arr(int(0, MAX_ITEMS), MAX_ITEMS) })),
  'chats.mention': method(obj({ panelId: id, target: mentionTarget }), done),
  'chats.addAttachment': method(obj({ panelId: id, attachment: chatAttachmentInput, prompt: opt(text) }), bool),
  'chats.handOff': method(obj({ panelId: id, to: oneOf(['project', 'worktree'] as const) }), done),
  'chats.open': method(nothing, done),
  'chats.newSession': method(nothing, done),
  'chats.cancelSession': method(nothing, done),
  'chats.stop': method(panelRef, done),
  'chats.postToActive': method(obj({ message: value }), done),
  'chats.post': method(obj({ panelId: id, message: value }), done),
  'chats.deliver': method(obj({ panelId: opt(id), selected: opt(id), chats: arr(id, MAX_ITEMS), message: value }), id),
  'chats.whenReady': method(panelRef, bool),
  'chats.unload': method(obj({ viewId: id, empty: bool }), bool),
  'chats.promptTarget': method(nothing, maybe(id)),
  'chats.whenFolderReleased': method(obj({ fsPath: filePath }), done),
  'chats.whenWorktreeDiscarded': method(panelRef, done),
  'chats.projectBusy': method(obj({ projectKey: filePath }), bool),
  'chats.leaseRefusal': method(obj({ sessionId: id, announce: bool }), bool),
  'catalog.list': method(obj({ projectKey: filePath, complete: bool }), rows),
  'catalog.search': method(obj({ projectKey: filePath, query: label }), rows),
  'catalog.rename': method(obj({ sessionId: id, name: label }), catalogResult),
  'catalog.tag': method(obj({ sessionId: id, tag: either(label, nul) }), catalogResult),
  'catalog.delete': method(obj({ sessionId: id, deleteArtifacts: opt(yes), quiet: opt(yes) }), catalogResult),
  'sessionFiles.write': method(obj({ path: filePath, bytes: bytes(EDITOR_HARD_MAX_DOCUMENT_BYTES), expectedSha256: either(sha256Hex, nul) }), sessionFileWrite),
  'folders.setDefault': method(obj({ key: filePath }), done),
  'browser.newPage': method(obj({ chatViewId: id, url: opt(message) }), done),
  'browser.useClientCertificate': method(obj({ origin: key, filter: obj({ ISSUER: certificatePrincipal, SUBJECT: certificatePrincipal }), pageIds: opt(dict(id, MAX_ID_CHARS, MAX_ITEMS)) }), done),
  'worktree.retrySetup': method(obj({ worktreeId: id }), done),
  'worktree.beginFinish': method(obj({ worktreeId: id, action: oneOf(['apply', 'merge', 'update', 'delete'] as const) }), maybe(id)),
  'worktree.endFinish': method(obj({ hold: id }), done),
  'review.snapshot': method(obj({ panelId: id, scope: reviewScope, fresh: bool }), value),
  'review.fileDiff': method(obj({ panelId: id, scope: reviewScope, path: filePath }), value),
  'review.anchor': method(obj({ panelId: id, comment: value }), maybe(text)),
  'review.stale': method(obj({ panelId: id, checks: rows }), rows),
  'review.submit': method(obj({ panelId: id, drafts: rows }), value),
  'settingsView.attach': method(obj({ panelId: id, attachment: int(1, Number.MAX_SAFE_INTEGER), scope: opt(oneOf(['user', 'machine', 'project'] as const)), remoteChat: opt(obj({ hostId: id, sharedLoopback: bool })) }), done),
  'settingsView.dispatch': method(obj({ attachment: int(1, Number.MAX_SAFE_INTEGER), message: value }), done),
  'settingsView.detach': method(attachmentRef, done),
  'views.join': method(obj({ viewId: id, viewKey: key, sessionId: opt(id), joining: viewKey }), either(obj({ panelId: id }), nul)),
  'scm.call': method(obj({ method: oneOf(SCM_CALLS), args: callArgs }), value),
  'scm.commit': method(obj({ repoId: id, message: text, variant: value, saved: arr(filePath, MAX_ITEMS), branchName: opt(id), protectedBranches: opt(protectedBranches) }), commitOutcome),
  'scm.ignoredIn': method(obj({ projectKey: filePath, relativeDir: str(MAX_PATH_CHARS), entries: arr(obj({ name: filePath, dir: bool }), MAX_ITEMS) }), arr(filePath, MAX_ITEMS)),
  'scm.commitBlob': method(obj({ repoId: id, commit: label, path: filePath }), maybe(either(oneOf(['tooLarge'] as const), bytes(MAX_DATA_CHARS)))),
  'design.read': method(obj({ designId, relPath: filePath }), maybe(either(oneOf(['tooLarge'] as const), obj({ bytes: bytes(MAX_DATA_CHARS), fidelity: nullable(oneOf(['static', 'interactive'] as const)) })))),
  'artifacts.read': method(obj({ panelId: id, artifactId, relPath: filePath }), maybe(either(oneOf(['tooLarge'] as const), obj({ bytes: bytes(MAX_DATA_CHARS) })))),
  'artifacts.info': method(obj({ panelId: id, artifactId }), maybe(obj({ title: str(MAX_ARTIFACT_TITLE_CHARS), path: filePath, imported: opt(yes) }))),
  'artifacts.thumbnailPut': method(obj({ panelId: id, artifactId, jpeg: bytes(MAX_ARTIFACT_THUMBNAIL_BYTES) }), done),
  'artifacts.watch': method(obj({ panelId: id, artifactId, lease: bool }), done),
  'artifacts.fixWithAgent': method(
    obj({ panelId: id, artifactId, lines: arr(str(MAX_CONSOLE_LINE_CHARS), MAX_CONSOLE_ERRORS, 1) }),
    either(obj({ sent: oneOf(['prompt', 'composer'] as const) }), obj({ refused: localizedMessage })),
  ),
  'artifacts.sendToChat': method(obj({ panelId: id, artifactId, text: utf8Text(MAX_ARTIFACT_SEND_BYTES) }), oneOf(['sent', 'composer', 'refused'] as const)),
  'artifacts.openFile': method(obj({ panelId: id, artifactId, path: nonEmpty(MAX_ARTIFACT_OPEN_PATH_CHARS), line: int(1, MAX_ARTIFACT_OPEN_LINE) }), oneOf(['opened', 'refused'] as const)),
  'artifacts.model': method(
    obj({ panelId: id, artifactId, prompt: utf8Text(MAX_ARTIFACT_MODEL_PROMPT_BYTES), system: opt(utf8Text(MAX_ARTIFACT_MODEL_SYSTEM_BYTES)), maxTokens: opt(int(1, MAX_ARTIFACT_MODEL_TOKENS_ASKED)) }),
    artifactModelAnswer,
  ),
  'artifacts.accessAnswer': method(obj({ panelId: id, promptId: id, allowed: bool }), done),
  'artifacts.accessReset': method(obj({ panelId: id, artifactId }), done),
  'artifacts.access': method(obj({ panelId: id, artifactId }), obj({ grants: arr(artifactAccess, MAX_BUNDLE_TOOLS), tools: opt(arr(artifactToolAccess, MAX_BUNDLE_TOOLS)) })),
  'artifacts.toolCall': method(
    obj({ panelId: id, artifactId, callId: id, name: nonEmpty(MAX_ARTIFACT_PAGE_TOOL_NAME_CHARS), input: utf8Text(MAX_ARTIFACT_TOOL_INPUT_BYTES) }),
    artifactToolAnswer,
  ),
  'artifacts.stateGet': method(obj({ panelId: id, artifactId, key: stateKey }), maybe(obj({ json: stateJson }))),
  'artifacts.stateSet': method(obj({ panelId: id, artifactId, key: stateKey, json: stateJson }), either(oneOf(['quotaExceeded'] as const), stateBytes)),
  'artifacts.stateRemove': method(obj({ panelId: id, artifactId, key: stateKey }), stateBytes),
  'artifacts.stateKeys': method(obj({ panelId: id, artifactId }), obj({ keys: arr(stateKey, MAX_STATE_KEYS), bytes: stateSize })),
  'artifacts.stateClear': method(obj({ panelId: id, artifactId }), stateBytes),
  'artifacts.list': method(obj({ panelId: id }), artifactList),
  'artifacts.thumbnail': method(obj({ panelId: id, artifactId }), maybe(obj({ jpeg: bytes(MAX_ARTIFACT_THUMBNAIL_BYTES) }))),
  'artifacts.delete': method(obj({ panelId: id, artifactId }), oneOf(['deleted', 'missing', 'refused'] as const)),
  'artifacts.attach': method(obj({ panelId: id, artifactId }), done),
  'artifacts.history': method(obj({ panelId: id, artifactId }), maybe(artifactHistory)),
  'artifacts.restore': method(obj({ panelId: id, artifactId, version: artifactVersion }), either(oneOf(['missing'] as const), obj({ version: artifactVersion, unrecorded: opt(artifactVersion) }))),
  'artifacts.pruneVersions': method(obj({ panelId: id, artifactId, olderThan: artifactVersion }), either(oneOf(['missing'] as const), obj({ deleted: int(0, Number.MAX_SAFE_INTEGER), bytes: int(0, Number.MAX_SAFE_INTEGER) }))),
  'artifacts.userSaved': method(obj({ panelId: id, path: filePath }), done),
  'artifacts.exportStart': method(
    obj({ panelId: id, artifactId, format: oneOf(['bundle', 'html'] as const), includeState: bool, look: opt(exportLook) }),
    maybe(either(obj({ transferId, size: int(1, Math.max(MAX_BUNDLE_BYTES, MAX_STANDALONE_HTML_BYTES)), fileName: nonEmpty(MAX_BUNDLE_FILE_NAME_CHARS) }), refusedText)),
  ),
  'bundles.chunk': method(obj({ transferId, index: chunkIndex }), maybe(obj({ bytes: bytes(BUNDLE_CHUNK_BYTES) }))),
  'bundles.end': method(obj({ transferId }), done),
  'bundles.importStart': method(obj({ size: int(0, Number.MAX_SAFE_INTEGER) }), either(obj({ importId: transferId }), refusedText)),
  'bundles.importChunk': method(obj({ importId: transferId, index: chunkIndex, bytes: bytes(BUNDLE_CHUNK_BYTES) }), bool),
  'bundles.importPrepare': method(obj({ importId: transferId, panelId: id, fileName: str(MAX_PATH_CHARS) }), maybe(bundleSummary)),
  'bundles.importCommit': method(obj({ importId: transferId, panelId: id }), maybe(either(obj({ artifactId, title: str(MAX_ARTIFACT_TITLE_CHARS) }), refusedText))),
  'bundles.importCancel': method(obj({ importId: transferId }), done),
  'design.versions': method(obj({ panelId: id, designId }), maybe(designVersionList)),
  'design.exportStart': method(
    obj({ panelId: id, designId, version: artifactVersion, includeReferences: bool }),
    maybe(either(obj({ transferId, size: int(1, MAX_BUNDLE_BYTES), fileName: nonEmpty(MAX_BUNDLE_FILE_NAME_CHARS) }), refusedText)),
  ),
  'design.exportPages': method(
    obj({ panelId: id, designId, version: artifactVersion, screens: arr(exportScreenId, MAX_EXPORT_SCREENS, 1), includeStates: bool, exportId: transferId }),
    maybe(either(obj({ transferId, size: int(1, MAX_PAGES_ZIP_BYTES), fileName: nonEmpty(MAX_BUNDLE_FILE_NAME_CHARS) }), refusedText)),
  ),
  'design.importPrepare': method(obj({ importId: transferId, panelId: id, fileName: str(MAX_PATH_CHARS) }), maybe(designBundleSummary)),
  'design.importCommit': method(obj({ importId: transferId, panelId: id }), maybe(either(obj({ designId, title: str(MAX_DESIGN_BUNDLE_TITLE_CHARS) }), refusedText))),
  'artifacts.ofSession': method(obj({ sessionId: id }), obj({ count: int(0, MAX_ITEMS), titles: arr(str(MAX_ARTIFACT_TITLE_CHARS), MAX_SESSION_ARTIFACT_TITLES) })),
  'forge.avatar': method(obj({ key: avatarKeyParser }), maybe(obj({ bytes: bytes(FORGE_AVATAR_MAX_BYTES), mime: oneOf(['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const) }))),
  'forge.repoAccounts': method(obj({ projectKey: filePath, authorityKey: label, project: label, pushRemote: opt(label), endpoints: remoteEndpoints, recheck: opt(bool) }), maybe(repoAccountsView)),
  'forge.bindAccount': method(obj({ projectKey: filePath, serverId: label, accountId: forgeAccountId }), bool),
  'forge.hostDefaults': method(obj({ authorityKey: label }), hostDefaultsView),
  'forge.setHostDefault': method(obj({ authorityKey: label, serverId: label, accountId: forgeAccountId }), bool),
  'forge.prepareGitOperation': method(
    obj({ operation: forgeOperation, projectKey: opt(filePath), authorityKey: label, project: label, remotes: arr(label, MAX_REMOTE_ENDPOINTS), endpoints: remoteEndpoints }),
    obj({ proceed: bool, signInServerId: opt(label), bind: opt(obj({ serverId: label, accountId: forgeAccountId })) }),
  ),
  'forge.forgetProject': method(obj({ projectKey: filePath }), done),
  'forge.relocateProject': method(obj({ fromKey: filePath, toKey: filePath }), done),
  'forge.forgetHost': method(obj({ authorityKey: label }), done),
  'forge.keepHosts': method(obj({ authorityKeys: arr(label, MAX_ITEMS) }), done),
  'forge.gitCredential': method(obj({ request: gitCredentialRequest, origin: credentialOrigin, authorityKey: label, projectKey: opt(filePath), consentedAccountId: opt(label) }), forgeGitCredentialResult),
  'forge.ci.watch': method(obj({ id, repo: opt(ciRepo), active: bool }), nullable(ciStatus)),
  'forge.ci.unwatch': method(obj({ id }), done),
  'forge.ci.jobs': method(obj({ id }), nullable(ciStatus)),
  'forge.ci.jobLog': method(obj({ id, repo: ciRepo, jobId: ciId }), ciLog),
  'forge.ci.jobAction': method(obj({ repo: ciRepo, target: ciTarget, action: oneOf(['retry', 'cancel'] as const) }), obj({ ok: bool, jobId: opt(ciId) })),
  'forge.ci.commitStatus': method(obj({ repo: ciRepo, sha: gitSha, retry: bool }), nullable(ciCommitStatus)),
  'forge.ci.webUrl': method(obj({ repo: ciRepo, target: ciTarget }), nullable(obj({ url: message, serverName: label }))),
  'forge.ci.matchRepository': method(obj({ repos: arr(ciRepo, MAX_CI_MATCH_REPOS), serverId: label, repoPath: label }), nullable(obj({ index: int(0, MAX_CI_MATCH_REPOS - 1), serverName: label }))),
  'forge.tools.pageUrl': method(obj({ target: forgePageTarget }), nullable(obj({ url: message }))),
  'forge.link': method(obj({ repo: ciRepo, target: forgeLinkTarget }), either(obj({ url: message, serverName: label, remote: label }), obj({ unavailable: localizedMessage }))),
  'forge.history.context': method(obj({ repo: ciRepo }), nullable(obj({ kind: forgeKind, serverName: label, showAvatars: bool }))),
  'forge.history.avatars': method(obj({ repo: ciRepo, authors: arr(historyAuthor, MAX_HISTORY_AUTHORS) }), dict(avatarKeyParser, MAX_AUTHOR_EMAIL_CHARS, MAX_HISTORY_AUTHORS)),
  'forge.history.containing': method(obj({ repo: ciRepo, sha: gitSha }), nullable(obj({ kind: oneOf(['pullRequest', 'mergeRequest'] as const), number: ciId, serverName: label }))),
  'forge.branchChange': method(obj({ repo: ciRepo, branch: nonEmpty(MAX_LABEL_CHARS), base: nonEmpty(MAX_LABEL_CHARS), branchSha: gitSha }), either(oneOf(['noAccount'] as const), nullable(obj({ kind: oneOf(['pullRequest', 'mergeRequest'] as const), number: ciId, serverName: label })))),
  'forge.branchProtection': method(obj({ repo: ciRepo }), protectedBranches),
  'forge.pushProtection': method(
    obj({ repo: pushedRepo, remote: label, branch: label }),
    either<PushProtection, PushProtection>(
      obj({ protection: oneOf(['unprotected', 'unknown'] as const) }),
      obj({ protection: oneOf(['protected'] as const), serverId: label, serverName: label, kind: forgeKind, accountId: label, login: label, path: message }),
    ),
  ),
  'forge.servers': method(obj({}), forgeServers),
  'forge.clone.accounts': method(obj({}), either(obj({ accounts: arr(cloneAccount, MAX_ITEMS), protocol: oneOf(CLONE_PROTOCOLS) }), obj({ empty: oneOf(CLONE_EMPTY_REASONS) }))),
  'forge.clone.search': method(obj({ accountId: label, query: str(MAX_CLONE_QUERY_CHARS) }), either(obj({ rows: arr(cloneRow, MAX_ITEMS) }), obj({ error: oneOf(CLONE_SEARCH_ERRORS) }))),
  'forge.clone.paste': method(obj({ text: str(MAX_CLONE_PASTE_CHARS) }), obj({ row: nullable(obj({ displayPath: message, protocol: opt(oneOf(CLONE_PROTOCOLS)), serverName: opt(label), login: opt(label) })) })),
  'forge.clone.target': method(
    obj({ source: either<CloneSource, CloneSource>(obj({ accountId: label, key: label }), obj({ pasteText: str(MAX_CLONE_PASTE_CHARS) })) }),
    either<CloneTarget, CloneTarget>(obj({ ok: yes, url: message, account: opt(obj({ serverId: label, accountId: label })), status: localizedMessage }), obj({ ok: no, reason: localizedMessage })),
  ),
  'forge.publishAccounts': method(obj({}), obj({ accounts: arr(publishAccount, MAX_ITEMS) })),
  'forge.publishOwners': method(
    obj({ accountId: label }),
    either<PublishOwnersAnswerOf<LocalizedText>, PublishOwnersAnswerOf<LocalizedText>>(
      either<PublishOwnersAnswerOf<LocalizedText>, PublishOwnersAnswerOf<LocalizedText>>(
        obj({ status: oneOf(['loaded'] as const), owners: arr(publishNamespace, MAX_ITEMS), truncated: bool }),
        obj({ status: oneOf(['error'] as const), message: localizedMessage }),
      ),
      obj({ status: oneOf(['cancelled'] as const) }),
    ),
  ),
  'forge.createRepository': method(
    obj({ owner: str(MAX_OWNER_VALUE_CHARS), name: str(MAX_REPOSITORY_NAME_CHARS * 4), visibility: oneOf(PUBLISH_VISIBILITIES) }),
    either<CreateRepositoryOutcome, CreateRepositoryOutcome>(
      either<CreateRepositoryOutcome, CreateRepositoryOutcome>(
        obj({ kind: oneOf(['created'] as const), url: message, serverId: label, accountId: label, serverName: label, login: label, path: message }),
        obj({ kind: oneOf(['createdUnusable'] as const), serverName: label, path: message, reason: localizedMessage }),
      ),
      obj({ kind: oneOf(['refused', 'failed'] as const), reason: localizedMessage }),
    ),
  ),
  'forge.pushAccess': method(
    obj({ repo: pushedRepo, remote: label }),
    either<PushAccessOutcome, PushAccessOutcome>(
      either<PushAccessOutcome, PushAccessOutcome>(
        obj({ access: oneOf(['canPush', 'unknown'] as const) }),
        obj({ access: oneOf(['denied'] as const), serverId: label, serverName: label, kind: forgeKind, accountId: label, login: label, path: message }),
      ),
      obj({ access: oneOf(['orgAccess'] as const), accountId: label, org: label, text: localizedMessage, action: localizedMessage }),
    ),
  ),
  'forge.fork': method(
    obj({ serverId: label, accountId: label, path: message }),
    either<ForkOutcome, ForkOutcome>(
      either<ForkOutcome, ForkOutcome>(obj({ kind: oneOf(['forked'] as const), url: message, path: message }), obj({ kind: oneOf(['cancelled'] as const), path: message })),
      obj({ kind: oneOf(['failed'] as const), reason: localizedMessage }),
    ),
  ),
  'forge.openMergeRequest': method(
    obj({ serverId: label, accountId: label, upstreamPath: message, forkPath: message, branch: label, targetBranch: opt(label), template: opt(str(MAX_TEMPLATE_CHARS)) }),
    either<MergeRequestPage, MergeRequestPage>(obj({ url: message, serverName: label }), obj({ unavailable: localizedMessage })),
  ),
  'forge.openOrgAccess': method(obj({ accountId: label, org: label }), bool),
  'themes.list': method(obj({}), obj({ themes: arr(themeListing, MAX_ITEMS) })),
  'themes.duplicate': method(obj({ themeId, name: themeName }), obj({ themeId })),
  'themes.delete': method(obj({ themeId }), done),
  'themes.rename': method(obj({ themeId, name: themeName }), done),
  'themes.saveTheme': method(obj({ themeId, theme: themeData, pins: opt(arr(pinEdit, MAX_PINNED_PROJECTS)), baseHash: opt(sha256Hex) }), obj({ hash: opt(sha256Hex), changed: opt(yes) })),
  'themes.baseHash': method(obj({ themeId }), obj({ hash: opt(sha256Hex) })),
  'themes.pick': method(obj({ themeId, kind: lookKind, arrangementBefore: opt(value), at: opt(finite) }), obj({ recorded: bool })),
  'themes.setMode': method(obj({ mode: themeMode }), done),
  'themes.setScheduleMode': method(obj({ choice: oneOf(['system', 'schedule', 'off'] as const), showing: lookKind }), done),
  'themes.setScheduleRules': method(obj({ rules: scheduleRulesParser }), done),
  'themes.resumeSchedule': method(obj({}), done),
  'themes.hold': method(obj({ themeId, kind: lookKind, at: finite }), done),
  'themes.reset': method(obj({ projectKey: opt(filePath) }), done),
  'themes.projectLooks': method(obj({}), obj({ looks: projectLooks })),
  'themes.setProjectLook': method(obj({ projectKey: filePath, look: either(nul, projectLook), name: label }), done),
  'themes.relocateProject': method(obj({ fromKey: filePath, toKey: filePath }), done),
  'themes.forgetProject': method(obj({ projectKey: filePath }), done),
  'themes.forgetHost': method(obj({ authorityKey: label }), done),
  'themes.keepHosts': method(obj({ authorityKeys: arr(label, MAX_ITEMS) }), done),
  'themes.history': method(obj({}), obj({ entries: arr(themeHistoryEntry, MAX_ITEMS) })),
  'themes.undo': method(obj({ expected: opt(nonEmpty(MAX_ID_CHARS)) }), obj({ undone: opt(themeHistoryChange), arrangement: opt(value) })),
  'themes.undoPending': method(obj({ entryId: nonEmpty(MAX_ID_CHARS) }), obj({ undone: opt(themeHistoryChange), arrangement: opt(value) })),
  'themes.keep': method(obj({ entryId: nonEmpty(MAX_ID_CHARS) }), done),
  'themes.showEnded': method(obj({ promptId: id, reason: oneOf(THEME_SHOW_END_REASONS) }), done),
  'themes.screenshotGone': method(obj({ shotId: id }), done),
  'themes.screenshotGrantRevoke': method(obj({ chat: themeChatId }), done),
  'themes.restore': method(obj({ entryId: nonEmpty(MAX_ID_CHARS), arrangementNow: opt(value) }), obj({ arrangement: opt(value) })),
  'themes.importFont': method(
    obj({ bytes: bytes(MAX_FONT_BYTES) }),
    obj({ sha256: sha256Hex, family: themeName, embedding: oneOf(['installable', 'previewPrint', 'editable'] as const), asset: data(MAX_MESSAGE_CHARS * 2) as Parser<AssetMeta> }),
  ),
  'themes.importImage': method(
    obj({ file: filePath }),
    obj({ sha256: sha256Hex, asset: data(MAX_MESSAGE_CHARS) as Parser<WallpaperImport['asset']>, stats: imageStats, palette: wallpaperPalette, flash: opt(flashRecord) }),
  ),
  'themes.importSprite': method(
    obj({ file: filePath, strip: opt(obj({ frames: int(1, MAX_STRIP_FRAMES), fps })) }),
    obj({ sha256: sha256Hex, asset: data(MAX_MESSAGE_CHARS) as Parser<SpriteImport['asset']>, strip: opt(characterStrip), flash: opt(flashRecord) }),
  ),
  'themes.allowFlash': method(obj({ sha256: sha256Hex }), bool),
  'themes.install.prepare': method(
    obj({ from: either<ThemeInstallFrom, ThemeInstallFrom>(obj({ kind: oneOf(['file'] as const), path: filePath }), obj({ kind: oneOf(['url', 'link'] as const), url: str(MAX_INSTALL_URL_CHARS) })) }),
    installPrepared,
  ),
  'themes.install.commit': method(obj(installCommitShape), installCommitted),
  'themes.install.cancel': method(obj({ installId: id }), done),
  'themes.install.allowFlash': method(obj({ installId: id, sha256: sha256Hex }), bool),
  'themes.analyzeProgress': method(obj({ sha256: sha256Hex, fraction }), done),
  'themes.store.list': method(obj({ refresh: bool }), storeView),
  'themes.store.install': method(
    obj({ entryId: nonEmpty(64) }),
    either<ThemeInstallPrepared, ThemeInstallPrepared>(obj({ preview: installPreview }), obj({ refused: localizedMessage })),
  ),
  'themes.store.backgroundCheck': method(obj({}), obj({ fetched: bool })),
  'themes.store.setEnabled': method(obj({ enabled: bool }), done),
  'themes.export.plan': method(
    obj({ themeId, installedFonts: opt(arr(exportFontBytes, MAX_EXPORT_FONTS)) }),
    either<ThemeExportPlanned, ThemeExportPlanned>(obj({ plan: exportPlan }), obj({ refused: localizedMessage })),
  ),
  'themes.export.write': method(
    obj({ themeId, path: filePath, installedFonts: arr(exportFontBytes, MAX_EXPORT_FONTS) }),
    either<ThemeExportWritten, ThemeExportWritten>(obj({ written: obj({ bytes: int(0, Number.MAX_SAFE_INTEGER) }) }), obj({ refused: localizedMessage })),
  ),
  'design.info': method(obj({ designId, relPath: filePath }), maybe(designPreviewInfo)),
  'design.previewAnswer': method(obj({ designId, relPath: filePath }), maybe(either(designPreviewInfo, obj({ missing: yes })))),
  'design.markup': method(obj({ panelId: id, png: str(MAX_IMAGE_BASE64_LENGTH), json: data(MAX_MARKUP_JSON_CHARS) }), either(obj({ feedbackId: id }), obj({ refused: localizedMessage }))),
  'design.tweak': method(obj({ panelId: id, tweakId: id, value: tokenName }), either(obj({ kept: yes }), obj({ refused: localizedMessage }))),
  'design.previewScreen': method(obj({ path: filePath }), either(obj({ opened: yes }), obj({ refused: localizedMessage }))),
  'scm.generateMessage': method(obj({ repoId: id }), value),
  'scm.repo': method(obj({ repoId: id, method: oneOf(REPOSITORY_CALLS), args: callArgs }), value),
  'worktrees.call': method(obj({ method: oneOf(WORKTREE_CALLS), args: callArgs }), value),
  'projects.relocationPreflight': method(obj({ from: filePath, to: filePath, listed: arr(filePath, MAX_ITEMS), heldHere: opt(oneOf(['ignore'] as const)), identity: opt(oneOf(['skip'] as const)) }), preflightAnswer),
  'projects.relocate': method(relocationRequest, either(obj({ id }), obj({ refusal: coded }))),
  'projects.relocationRetry': method(obj({ id }), done),
  'projects.relocationAbandon': method(obj({ id }), either(obj({ abandoned: yes }), obj({ refusal: coded }))),
  'projects.relocationsFrom': method(obj({ keys: arr(filePath, MAX_ITEMS) }), arr(relocationView, MAX_ITEMS)),
  'projects.applyHostState': method(obj({ id }), done),
  'projects.movedFrom': method(obj({ to: filePath }), arr(obj({ from: filePath, chats: int(0, MAX_ITEMS) }), MAX_ITEMS)),
  'projects.addHostAlias': method(obj({ hostId: id, from: filePath, to: filePath, startedAt: opt(count) }), done),
  'e2e.inputBox': method(obj({ prompt: opt(label), placeholder: opt(label), password: opt(bool), ignoreFocusOut: opt(bool) }), maybe(message)),
  'e2e.routeBrowser': method(obj({ pattern: label, toHost: label }), done),
  'e2e.routedRequests': method(nothing, arr(message, MAX_ITEMS)),
  'e2e.setPlatform': method(obj({ platform: either(label, nul) }), label),
  'e2e.slowRenames': method(obj({ basename: filePath, delayMs: int(0, 60_000) }), done),
  'e2e.slowedRenames': method(obj({ basename: filePath }), int(0, Number.MAX_SAFE_INTEGER)),
  'e2e.holdShutdown': method(nothing, done),
  'e2e.watchProbe': method(obj({ folder: filePath }), arr(filePath, MAX_ITEMS)),
  'e2e.stopWatchProbe': method(obj({ folder: filePath }), done),
  'e2e.fakeVoice': method(obj({ transcript: text }), obj({ pid: int(1, 2 ** 32) })),
  'e2e.voiceRecorder': method(nothing, obj({ starts: count, recorderPid: nullable(int(1, 2 ** 32)) })),
  // each name takes its answers in turn, so a name has at least one
  'e2e.clientNetworkAnswers': method(obj({ answers: dict(arr(arr(nonEmpty(MAX_LABEL_CHARS), MAX_ACTIONS), MAX_ACTIONS, 1), MAX_KEY_CHARS, MAX_ACTIONS) }), done),
  'e2e.stubOAuth': method(obj({ account: (raw) => (typeof raw === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(raw) ? raw : INVALID), expiresInMs: int(1000, 3_600_000), offline: opt(bool) }), done),
  'e2e.relocationPauseAfter': method(obj({ sessions: nullable(int(0, MAX_ITEMS)), mode: oneOf(['pause', 'hang'] as const), step: opt(oneOf(RELOCATION_STEPS)) }), done),
  'e2e.themeStoreFetches': method(obj({}), obj({ fetches: arr(obj({ url: str(MAX_INSTALL_URL_CHARS), purpose: oneOf(['list', 'thumbnail'] as const) }), MAX_ITEMS) })),
  'user.resolveCredential': method(obj({ provider: id, force: opt(bool) }), brokerAnswer),
  'user.clientAuth': method(nothing, heldAuth),
  'user.credentials.push': method(obj({ provider: providerId, credential: pushedCredential }), done),
  'user.voice.speak': method(obj({ viewId: id, text }), done),
  'user.browser.tool': method(obj({ authority: filePath, viewId: id, scope: id, tool: id, input: value, servedOrigins: opt(arr(key, MAX_ACTIONS)) }), browserToolAnswer),
  'user.browser.release': method(obj({ authority: filePath, agentScope: opt(obj({ viewId: id, scope: id, closeTabs: bool, discard: opt(bool) })) }), done),
  'user.memory.search': method(obj({ query: text, k: searchCount, tiers: memoryTiers, injection: opt(bool), since: opt(memoryTime), until: opt(memoryTime), includeForgotten: opt(bool) }), searchedMemories),
  'user.memory.profile': method(nothing, clientGlobalProfile),
  'user.memory.resolve': method(obj({ ids: relayedIds }), arr(globalMemoryResolution, MAX_RELAYED_MEMORIES)),
  'user.memory.apply': method(obj({ writes: arr(globalMemoryWrite, MAX_ITEMS) }), obj({ applied: int(0, MAX_ITEMS), ids: opt(arr(memoryId, MAX_ITEMS)) })),
  'user.memory.list': method(obj({ kinds: memoryKinds, tags: memoryTags, cursor: memoryListCursor }), globalMemoryListPage),
  'memory.deliverHeld': method(obj({ queueId: memoryId }), bool),
  'memory.discardHeld': method(obj({ queueId: memoryId }), bool),
  'user.mcp.servers': method(nothing, arr(relayedMcpServer, MAX_ITEMS)),
  'user.mcp.call': method(obj({ server: label, tool: label, args: mcpArgs }), value),
  'user.mcp.resources': method(obj({ server: label, kind: mcpResourceKind, cursor: opt(message) }), value),
  'user.mcp.readResource': method(obj({ server: label, uri: message }), value),
  'user.models.source': method(nothing, clientModelsSource),
  'user.models.hostVerdicts': method(obj({ hostId: id, verdicts: opt(clientModelVerdicts) }), done),
  'user.models.hosts': method(obj({ hosts: arr(obj({ id, name: label, connected: bool, needsUpdate: opt(yes), templateVarsNeedUpdate: opt(yes), builtinsNeedUpdate: opt(arr(providerId, USER_MODEL_BOUNDS.providers)) }), MAX_ITEMS) }), done),
  'user.models.located': method(nothing, arr(obj({ id: providerId, hostId: id, baseUrl: endpointUrl }), USER_MODEL_BOUNDS.providers)),
  'endpoint.serve.open': method(obj({ asker: endpointAsker, target: userEndpointTarget, ...endpointOpenShape }), endpointOpened),
  'endpoint.serve.write': method(obj({ asker: endpointAsker, ...endpointWriteShape }), endpointWritten),
  'endpoint.serve.head': method(obj({ asker: endpointAsker, ...endpointHandleShape }), endpointHead),
  'endpoint.serve.read': method(obj({ asker: endpointAsker, ...endpointHandleShape }), endpointRead),
  'endpoint.serve.close': method(obj({ asker: endpointAsker, ...endpointHandleShape }), done),
  'endpoint.serve.relayed': method(obj({ asker: endpointAsker, definitionIds: arr(providerId, USER_MODEL_BOUNDS.providers) }), done),
  'endpoint.serve.token': method(obj({ asker: endpointAsker, definitionId: providerId }), brokerAnswer),
  'endpoint.serve.detach': method(obj({ asker: endpointAsker }), done),
  'links.relay.sync': method(obj({ asker: endpointAsker, ...windowsLinksRequestShape }) as Parser<{ readonly asker: EndpointAsker } & WindowsLinksRequest>, windowsLinksAnswer),
  'links.relay.release': method(obj({ asker: endpointAsker, drive: opt(windowsDrive), folder: opt(str(MAX_PATH_CHARS)) }), done),
  'endpoint.execute.open': method(obj({ target: executeEndpointTarget, ...endpointOpenShape }), endpointOpened),
  'endpoint.execute.write': method(obj(endpointWriteShape), endpointWritten),
  'endpoint.execute.head': method(obj(endpointHandleShape), endpointHead),
  'endpoint.execute.read': method(obj(endpointHandleShape), endpointRead),
  'endpoint.execute.close': method(obj(endpointHandleShape), done),
  'userModels.addToHost': method(obj({ provider: providerId }), obj({ ok: bool, error: opt(localizedLabel) })),
  'user.forge.tool': method(obj({ request: forgeToolRequest, viewId: opt(id), toolCallId: id }), forgeToolAnswer),
  'user.forge.describe': method(obj({ request: forgeToolRequest, viewId: opt(id), toolCallId: id, approval: bool }), forgeDescribeAnswer),
  'themes.relay.read': method(obj({ authority: filePath, request: themeReadRequest, chat: themeChatId, project: opt(themeProject) }), themeReadAnswer),
  'themes.relay.uploadStart': method(obj({ authority: filePath, ...themeUploadStart }), obj({ uploadId: id })),
  'themes.relay.uploadChunk': method(obj({ authority: filePath, ...themeUploadChunk }), themeUploadAck),
  'themes.relay.stage': method(obj({ authority: filePath, request: themeStageRequest, project: opt(themeProject) }), themeStageAnswer),
  'themes.relay.commit': method(obj({ authority: filePath, stageId: id, pressed: opt(bool) }), themeCommitAnswer),
  'themes.relay.discard': method(obj({ authority: filePath, stageId: id, keepDraft: opt(bool) }), done),
  'themes.relay.preview': method(obj({ authority: filePath, ...themePreview }), themePreviewAnswer),
  'themes.relay.installPrepare': method(obj({ authority: filePath, url: str(MAX_INSTALL_URL_CHARS) }), installPrepared),
  'themes.relay.installCommit': method(obj({ authority: filePath, ...installCommitShape, chat: themeChat }), installCommitted),
  'themes.relay.installCancel': method(obj({ authority: filePath, installId: id }), done),
  'themes.relay.allowFlash': method(obj({ authority: filePath, installId: id, sha256: sha256Hex }), obj({ allowed: bool })),
  'themes.relay.draftTheme': method(
    obj({ authority: filePath, chat: themeChatId, draft: draftId }),
    either<{ readonly name: string; readonly theme: unknown } | { readonly refused: string }, { readonly name: string; readonly theme: unknown } | { readonly refused: string }>(obj({ name: nonEmpty(MAX_THEME_NAME_CHARS), theme: themeData }), obj({ refused: message })),
  ),
  'user.theme.showEnded': method(obj({ stageId: id, promptId: id, reason: oneOf(THEME_SHOW_END_REASONS) }), done),
  'user.theme.screenshotGone': method(obj({ shotId: id }), done),
  'user.theme.installUpdated': method(obj({ preview: installPreview }), done),
  'user.theme.installProgress': method(installProgress, done),
  'user.theme.installExpired': method(obj({ installId: id }), done),
  'panels.attachForeign': method(obj({ authority: filePath, viewId: id }), done),
  'panels.detachForeign': method(viewRef, done),
  'panels.foreignMessage': method(obj({ viewId: id, message: value }), done),
};

export const CORE_TO_MAIN: Tables<CoreToMain> = {
  requests: CORE_REQUESTS,
  events: {
    'window.openAppSettings': obj({ section: opt(section), account: opt(account), scope: opt(oneOf(['machine'] as const)), forgeServer: opt(label), forgeAccount: opt(label), subPage: opt(label) }),
    'window.toggleTerminal': nothing,
    'chat.activity': obj({ panelId: id, activity: chatActivity, sessionId: opt(id) }),
    'chat.turnSettled': obj({ panelId: id, outcome: turnOutcome }),
    'chat.changes': obj({ panelId: id, totals: value, generation: num }),
    'chat.usageThreshold': obj({ crossing: usageCrossing }),
    'chat.worktreeState': obj({ event: worktreeStateEvent }),
    'chat.allClosed': nothing,
    'chat.takeover': obj({ sessionId: id }),
    'chat.cleared': obj({ panelId: id, replacedSessionId: id }),
    'catalog.changed': obj({ projectKey: opt(filePath) }),
    'settingsView.post': obj({ attachment: int(1, Number.MAX_SAFE_INTEGER), message: value }),
    'settingsView.detached': attachmentRef,
    'scm.changed': obj({ event: value }),
    'worktrees.newChatInWorktree': obj({ projectPath: filePath, worktreeId: id }),
    'worktrees.newChatInProject': obj({ projectPath: filePath }),
    'chat.providers': obj({ panelId: id, providers: arr(id, MAX_ACTIONS) }),
    'chat.configuredProviders': obj({ panelId: id, providers: arr(id, MAX_ACTIONS) }),
    'panel.foreignPost': obj({ viewId: id, message: value }),
    'user.clientAuthChanged': nothing,
    'user.mcpChanged': nothing,
    'user.modelsChanged': nothing,
    'ports.urlSeen': obj({ host: oneOf(['localhost', '127.0.0.1', '0.0.0.0'] as const), port: int(1, 65535) }),
    'design.changed': obj({ designId, paths: arr(filePath, MAX_CHANGED_PATHS) }),
    'design.exportPages.progress': designPagesProgress,
    'artifacts.changed': obj({ artifactId, removed: opt(yes) }),
    'artifacts.listChanged': obj({ projectKey: filePath }),
    'artifacts.versionsChanged': obj({ artifactId, version: artifactVersion }),
    'artifacts.accessRequest': obj({ panelId: id, artifactId, promptId: id, access: artifactAccess }),
    'artifacts.toolAccessRequest': either(
      obj({ panelId: id, artifactId, promptId: id, callId: id, access: obj({ kind: oneOf(['tool'] as const), name: artifactToolName, server: artifactToolName }), everyCall: opt(yes) }),
      obj({ panelId: id, artifactId, promptId: id, callId: id, access: obj({ kind: oneOf(['tool'] as const), name: artifactToolName }), forge: oneOf(['github', 'gitlab'] as const), everyCall: opt(yes) }),
    ),
    'artifacts.accessClosed': obj({ panelId: id, artifactId, promptId: id }),
    'forge.chooseAccountRows': obj(chooseAccountRowsShape),
    'forge.bindingsChanged': obj({ projectKeys: opt(arr(filePath, MAX_ITEMS)), chosen: opt(chosenBinding) }),
    'forge.ci.changed': either<CiChangedEvent, CiChangedEvent>(obj({ id, status: nullable(ciStatus) }), obj({ id, log: ciLog })),
    'themes.changed': nothing,
    'themes.install.updated': obj({ preview: installPreview }),
    'themes.install.progress': installProgress,
    'themes.install.expired': obj({ installId: id }),
    'themes.store.updated': obj({ view: storeView, listRead: opt(bool) }),
  },
  mirrors: {
    chats: obj({ panelId: id, entry: opt(chatEntry) }),
    folderTargets: obj({ defaultKey: filePath, targets: arr(folderTarget, MAX_ITEMS) }),
    worktrees: obj({ records: rows }),
    scm: either(
      either(obj({ kind: oneOf(['view'] as const), projectKey: filePath, view: opt(value), realPath: opt(filePath) }), either(obj({ kind: oneOf(['repository'] as const), repoId: id, repository: opt(scmRepository) }), scmRepositoryState)),
      either(obj({ kind: oneOf(['decorations'] as const), projectKey: filePath, files: value }), obj({ kind: oneOf(['clone'] as const), state: value })),
    ),
    heldMemory: obj({ queues: arr(obj({ queueId: memoryId, count: int(1, Number.MAX_SAFE_INTEGER), lastSeen: memoryTime }), MAX_HELD_MEMORY_QUEUES) }),
    forge: obj({
      servers: arr(obj({ id: label, kind: oneOf(['github', 'gitlab'] as const), webUrl: message, gitHosts: arr(label, MAX_ACTIONS), hasAccount: bool }), MAX_ITEMS),
      avatarKeys: arr(avatarKeyParser, MAX_ITEMS),
    }),
    forgeAuthorAvatars: obj({ keys: arr(avatarKeyParser, MAX_AUTHOR_KEYS) }),
    relocations: obj({ records: arr(relocationView, MAX_ITEMS) }),
    worktreeMerge: obj({ facts: arr(worktreeMergeFacts, MAX_ITEMS) }),
    chatAttachments: obj({ panelId: id, pending: arr(chatAttachmentInput, MAX_ITEMS), refused: opt(arr(chatAttachmentInput, MAX_ITEMS)) }),
  },
  panelOps: {
    create: panelCreate,
    showPage: obj({ page: pageSpec }),
    post: panelPost,
    postBinary: obj({ message: value, viewKey, except: opt(arr(id, MAX_ACTIONS)) }),
    setIcon: obj({ path: opt(filePath) }),
    setTitle: obj({ title: label }),
    setFolderLabel: obj({ label: opt(label) }),
    reveal: obj({ column }),
    close: obj({}),
  },
};

export const MAIN_TO_CORE: Tables<MainToCore> = {
  requests: MAIN_REQUESTS,
  events: {
    'secrets.changed': obj({ key }),
    'power.suspend': nothing,
    'power.resume': nothing,
    'worktrees.setupStep': obj({ worktreeId: id, index: int(1, MAX_ITEMS), total: int(1, MAX_ITEMS), command: text }),
  },
  mirrors: MIRROR_TOPICS,
  panelOps: {
    message: obj({ message: value, viewKey }),
    disposed: obj({ error: opt(message), reason: oneOf(['user', 'detach'] as const) }),
    viewDetached: obj({ viewKey: id }),
  },
};

export const parseCoreInit: Parser<CoreInit> = obj({
  appInfo: obj({ version: label, host: oneOf(['desktop'] as const) }),
  secretsPersistent: bool,
  chatBrowserPane: bool,
  e2eHooks: bool,
  e2eForgeServers: opt(obj({ 'github.com': opt(forgeServerOverride), 'gitlab.com': opt(forgeServerOverride) })),
  e2eThemeDownloads: opt(filePath),
  e2eThemeStore: opt(obj({ listUrl: str(MAX_INSTALL_URL_CHARS), publicKeyPem: nonEmpty(4096) })),
  e2eHuggingFaceUrl: opt(message),
  themesOwner: opt((raw) => (typeof raw === 'string' && COUNTDOWN_OWNER.test(raw) ? raw : INVALID)),
  git: obj({ available: bool, reason: opt(message), path: opt(filePath), version: opt(obj({ major: int(0, 1_000_000), minor: int(0, 1_000_000), patch: int(0, 1_000_000) })) }),
  paths: obj({
    resourceRoot: filePath,
    unpackedRoot: filePath,
    workers: obj({
      compass: filePath,
      usageStats: filePath,
      sentinel: filePath,
      processLauncher: filePath,
      memoryIntegrity: filePath,
      sessionMetaIndex: filePath,
      voiceExtract: filePath,
      walkChild: filePath,
      diff: filePath,
    }),
    watchWorker: filePath,
    remoteMirrors: opt(filePath),
    forge: opt(filePath),
    privateData: opt(obj({ folder: filePath, logs: filePath, crashDumps: opt(filePath) })),
    appData: opt(filePath),
    programFolders: opt(arr(filePath, MAX_ITEMS)),
    askpass: obj({ askpass: filePath, sshAskpass: filePath, node: filePath, main: filePath, credentialRelay: opt(obj({ helper: filePath, handle: filePath, nonce: credentialNonce, relayNonces: opt(arr(credentialNonce, MAX_RELAY_NONCES)) })) }),
  }),
  logs: obj({ dir: filePath, echo: bool }),
  endedCores: arr(obj({ pid: int(1, 2 ** 32), endedAt: int(0, Number.MAX_SAFE_INTEGER) }), MAX_ITEMS),
  restarted: opt(bool),
  worktreeRecords: rows,
  remote: opt(obj({ hostId: id, agentFolder: opt(filePath) })),
  mirrors: obj({
    state: obj({ global: dict(value, MAX_KEY_CHARS, MAX_ITEMS), workspace: dict(value, MAX_KEY_CHARS, MAX_ITEMS) }),
    trust: obj({ keys: trustedKeys }),
    folders: MIRROR_TOPICS.folders,
    editor: MIRROR_TOPICS.editor,
    terminal: MIRROR_TOPICS.terminal,
    language: MIRROR_TOPICS.language,
    clientAuth: dict(clientAuth, MAX_ID_CHARS, MAX_ITEMS),
    clientUser: dict(clientUser, MAX_ID_CHARS, MAX_ITEMS),
    clientPolicy: dict(clientPolicy, MAX_ID_CHARS, MAX_ITEMS),
    actingClient,
    clientEditor: opt(dict(editorMirror, MAX_ID_CHARS, MAX_ITEMS)),
    clientTerminal: opt(dict(terminalMirror, MAX_ID_CHARS, MAX_ITEMS)),
    clientLanguage: opt(dict(MIRROR_TOPICS.language, MAX_ID_CHARS, MAX_ITEMS)),
    clientMcp: opt(dict(clientMcp, MAX_ID_CHARS, MAX_ITEMS)),
    clientForges: opt(dict(clientForges, MAX_ID_CHARS, MAX_ITEMS)),
    clientModels: opt(dict(clientModels, MAX_ID_CHARS, MAX_ITEMS)),
    clientFeatures: opt(dict(clientFeatures, MAX_ID_CHARS, MAX_ITEMS)),
    clientNetwork: opt(dict(obj(clientNetworkShape), MAX_PATH_CHARS, MAX_ITEMS)),
    systemTheme: opt(systemThemeMirror),
  }),
});

/** A client's version-0 values of the per-client mirrors, as control.attachCore carries them. */
export const parseClientValues: { readonly clientAuth: Parser<ClientAuth>; readonly clientUser: Parser<ClientUser>; readonly clientPolicy: Parser<ClientPolicy> } = { clientAuth, clientUser, clientPolicy };

/** ScmService.setProjects' argument as main sends it in scm.call: each listed root's key and folder. */
export const parseScmProjects: Parser<readonly { readonly key: string; readonly path: string }[]> = arr(obj({ key: filePath, path: filePath }), MAX_ITEMS);
