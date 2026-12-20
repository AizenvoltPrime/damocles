// What a daemon's core takes from each attached client, and the webview-facing constants of remote chats. Main and core
// both import this file.
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from './types/messages';
import type { PermissionMode } from './types/settings';
import type { ControlFileBlock, UnreadableRuleFile } from './types/permissions';
import type { LocalizedText } from './localized-text';
import { isSwitchableToolGroup, TOOL_GROUP_SETTINGS, TOOLS_DISABLED_SETTING, type ToolGroup } from './types/tools';
import { PROVIDER_ID_PATTERN } from './types/messages';
import { SETTINGS_ACCOUNT_IDS } from './settings-sections';
import { USER_MODEL_BOUNDS, type RelayedBuiltinEntry, type RelayedDefinition, type RouterModelKind, type UserModelDefinitionModel } from './user-models';

/** The client id a local core's init names for its one client, main. A daemon names each client by its hello's stable clientId. */
export const LOCAL_CLIENT_ID = 'local';

/** The most a broker answer's expiresIn may be (ms); the client clamps to it, so a token never stays cached longer. */
export const MAX_BROKER_EXPIRES_IN_MS: number = 24 * 60 * 60 * 1000;

/** A credential the client sends a daemon's core for one provider. An OAuth answer never carries the refresh token. */
export type BrokerAnswer =
  | {
      readonly type: 'oauth';
      readonly access: string;
      // ms of validity on the client's clock; the target stores Date.now() + expiresIn on its own
      readonly expiresIn: number;
      readonly refresh: '';
      // the non-secret extras pi's OAuth providers read (openai-chatgpt, github-copilot)
      readonly clientId?: string;
      readonly scopes?: readonly string[];
      readonly enterpriseUrl?: string;
      readonly accountId?: string;
      readonly availableModelIds?: readonly string[];
    }
  // env: the credential's own stored env (a Cloudflare account and gateway), never the sender's environment; forDigest (feature
  // userModels): the digest of the relayed definition version whose headerNames index the env's DAMOCLES_H_<n>
  | { readonly type: 'api_key'; readonly key: string; readonly env?: Readonly<Record<string, string>>; readonly forDigest?: string }
  | { readonly type: 'none' };

const RELAYED_DIGEST = /^[0-9a-f]{64}$/;

/** A relayed definition's digest as every sender and parser takes it: 64 lowercase hex digits, else undefined. */
export function relayedDigestOf(value: unknown): string | undefined {
  return typeof value === 'string' && RELAYED_DIGEST.test(value) ? value : undefined;
}

/** The most variables an API key answer's env carries, and the longest name and value. */
export const MAX_BROKER_ENV_VARS = 16;
export const MAX_BROKER_ENV_NAME_CHARS = 128;
export const MAX_BROKER_ENV_VALUE_CHARS = 4096;
const BROKER_ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * A stored credential's env as every sender and parser of a broker answer takes it: the whole record when it has 1 to
 * MAX_BROKER_ENV_VARS variables, each named by BROKER_ENV_NAME within the bounds with a string value, else none.
 */
export function brokerEnvOf(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > MAX_BROKER_ENV_VARS) return undefined;
  const fits = entries.every(([name, text]) => name.length <= MAX_BROKER_ENV_NAME_CHARS && BROKER_ENV_NAME.test(name) && typeof text === 'string' && text.length <= MAX_BROKER_ENV_VALUE_CHARS);
  return fits ? Object.fromEntries(entries) as Record<string, string> : undefined;
}

/**
 * One provider's credential state on the client as it crosses machines, never a token or a key. hasKey: the broker answers
 * the provider with an API key (`apiKeyAnswerOf` of pi's runtime key, else its stored `api_key` credential, which a key-less
 * one such as a Bedrock AWS profile is not), and its change drops the cached credential; keySaved: OpenAI's or a key
 * provider's key is saved in Damocles, applied or outranked by a sign-in (absent before the client's first key read);
 * flatFee: the applied key bills a flat subscription; tokenBilled: the provider bills this sign-in by tokens though its catalog
 * says flat (`PiRuntime.tokenBilledProviders`, absent: it does not or is not known to);
 * allowance: the client bills this OAuth sign-in to its subscription's included allowance (Claude's allowance plugin is
 * active there); availableModelIds: the models the OAuth sign-in lists for the user's plan (GitHub Copilot); preferApiKey:
 * the client prefers its key saved in Damocles over a sign-in for OpenAI or a key provider (absent: it does not).
 */
export interface ClientAuthEntry {
  readonly type: 'oauth' | 'api_key' | 'none';
  // ms an OAuth credential stays valid on the sender's clock when sent; the receiver stores Date.now() + expiresIn
  readonly expiresIn?: number;
  readonly hasKey: boolean;
  readonly keySaved?: boolean;
  readonly flatFee: boolean;
  readonly tokenBilled?: boolean;
  readonly allowance?: boolean;
  readonly availableModelIds?: readonly string[];
  readonly preferApiKey?: boolean;
}

/** The most model ids a plan list carries across machines, and the longest id. */
export const MAX_PLAN_MODEL_IDS = 512;
export const MAX_PLAN_MODEL_ID_CHARS = 128;

/**
 * A stored sign-in's plan list (`availableModelIds`) as every reader and sender takes it, so a local and a remote core
 * gate alike: the whole list when it is at most MAX_PLAN_MODEL_IDS non-empty ids of at most MAX_PLAN_MODEL_ID_CHARS,
 * else none, which gates nothing, as no list does.
 */
export function planModelIdsOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PLAN_MODEL_IDS) return undefined;
  const valid = value.every((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_PLAN_MODEL_ID_CHARS);
  // a copy, so no holder shares the array a reader cached
  return valid ? [...(value as string[])] : undefined;
}

/**
 * Why a client's sign-ins or user rules are not known yet (feature client.pending): its first read is under way, its engine
 * is stopped, or its last read failed. A value carrying it holds nothing else and is never read as none.
 */
export type ClientPending = 'reading' | 'engineStopped' | 'readFailed';

export const CLIENT_PENDING_REASONS: readonly ClientPending[] = ['reading', 'engineStopped', 'readFailed'];

/** Every provider pi knows on the client, by provider id; pending: not known yet. */
export interface ClientAuth {
  readonly providers: Readonly<Record<string, ClientAuthEntry>>;
  readonly pending?: ClientPending;
}

/** A ClientAuthEntry as the machine holding it reads it: expires is epoch ms on that machine's own clock. */
export interface HeldAuthEntry {
  readonly type: ClientAuthEntry['type'];
  readonly expires?: number;
  readonly hasKey: boolean;
  readonly keySaved?: boolean;
  readonly flatFee: boolean;
  readonly tokenBilled?: boolean;
  readonly allowance?: boolean;
  readonly availableModelIds?: readonly string[];
  readonly preferApiKey?: boolean;
}

export interface HeldAuth {
  readonly providers: Readonly<Record<string, HeldAuthEntry>>;
  readonly pending?: ClientPending;
}

/** A held snapshot as it is sent at `now`: each expiry becomes the ms left on this clock, never below 0. */
export function sentClientAuth(held: HeldAuth, now: number): ClientAuth {
  return {
    providers: Object.fromEntries(Object.entries(held.providers).map(([provider, { expires, ...entry }]) =>
      [provider, expires === undefined ? entry : { ...entry, expiresIn: Math.max(Math.floor(expires - now), 0) }])),
    ...(held.pending !== undefined ? { pending: held.pending } : {}),
  };
}

/** A snapshot as it arrives at `now`: each expiresIn stamped on this clock. */
export function heldClientAuth(sent: ClientAuth, now: number): HeldAuth {
  return {
    providers: Object.fromEntries(Object.entries(sent.providers).map(([provider, { expiresIn, ...entry }]) =>
      [provider, expiresIn === undefined ? entry : { ...entry, expires: now + expiresIn }])),
    ...(sent.pending !== undefined ? { pending: sent.pending } : {}),
  };
}

/** A user folder whose settings files hold permission rules; a `/path` rule in one of them is relative to that folder. */
export type UserRulesDir = '.damocles' | '.claude';

export interface PermissionRuleLists {
  readonly allow: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
  readonly dir: UserRulesDir;
}

/**
 * The client's user layer as a daemon's core reads it: the contributed setting keys of its user settings, and the permission
 * rules of each of its user files (~/.damocles/settings*.json, ~/.claude/settings*.json), one entry per file in
 * loadPermissionsByPriority's order, so a `!` carve-out never crosses files. Never env, apiKeyHelper, hooks or tokens.
 * pending: not known yet. unreadable: the first of those files, in that order, that the client could not check or read
 * and never read, so which of its rules apply cannot be known; a daemon's core that does not parse it reads the file as
 * holding none.
 */
export interface ClientUser {
  readonly settings: Readonly<Record<string, unknown>>;
  readonly permissionRules: readonly PermissionRuleLists[];
  readonly pending?: ClientPending;
  readonly unreadable?: UnreadableRuleFile;
}

/**
 * What the client allows a daemon's core: its voice capability (HostCapabilities.voice), YOLO, the host's default mode and
 * agent forwarding.
 * sharedLoopback: the target runs on the client's own machine (the loopback authority), so a loopback endpoint is reachable;
 * only an older host's core reads it, since a current one marks no loopback endpoint.
 */
export interface ClientPolicy {
  readonly voice: boolean;
  readonly allowBypass: boolean;
  readonly defaultPermissionMode?: PermissionMode;
  readonly sharedLoopback?: boolean;
  // the host's Forward SSH agent switch: the daemon's agent socket reaches this client's processes only while it is on
  readonly agentForwarding?: boolean;
}

/** The daemon's request to a client whose connection is gone (user.credentials to an absent pinned client). */
export const CREDENTIAL_CLIENT_ABSENT = 'credential-client-absent';

/**
 * This computer's core's answer to a remote core's read made on an agent's request (user.memory.list, a search that is not an
 * injection's) while memory is off here; the remote core words it, never shows it.
 */
export const CLIENT_MEMORY_OFF = 'client-memory-off';

/** A user-scope service (browser, global memory), which runs on the client, that a chat on a remote host cannot reach in this version. */
export const USER_SCOPE_UNAVAILABLE = 'user-scope-unavailable';

/** The core-to-view voice messages; main delivers them to a remote chat's view only from this computer's foreign proxy. */
export const VOICE_VIEW_POSTS: ReadonlySet<string> = new Set([
  'voiceRecordingStarted',
  'transcriptionResult',
  'transcriptionError',
  'voiceConfigUpdate',
  'voiceRuntimeStatus',
  'voiceSidecarStatus',
  'voiceWakeDetected',
  'voiceWakeAborted',
  'voiceVadStarted',
  'voiceVadEnded',
  'voiceTranscriptFinal',
  'voiceTtsAudioChunk',
  'voiceTtsDone',
  'voiceMicUnavailable',
  'voiceModelDownloadProgress',
  'voiceModelDownloadAllDone',
  'voiceModelDownloadCancelled',
  'voiceModelUpgradeAvailable',
  'voiceFirstRunRequired',
  'voiceFilesSizeUpdate',
  'voiceCpuFallbackActive',
  'voiceTurnLost',
] satisfies ExtensionToWebviewMessage['type'][]);

/**
 * The webview-to-core message types a remote chat's page sends to this computer's core, whose voice service records,
 * transcribes and speaks; main routes them, with the rest of FOREIGN_VIEW_MESSAGES, to that core and never to the chat's
 * remote core (foreign-view-relay.ts). Voice settings change only on the settings overlay's User tab, this computer's core:
 * a daemon's core treats every voice key as the client's, so its host and Project tabs never list one.
 */
export const VOICE_VIEW_MESSAGES: ReadonlySet<string> = new Set([
  'startVoiceRecording',
  'stopVoiceRecording',
  'cancelVoiceRecording',
  'requestVoiceConfig',
  'voiceStreamEnable',
  'voiceStreamDisable',
  'voiceStreamMute',
  'voiceWebviewMicUnavailable',
  'voiceAcceptFirstRunModal',
  'voiceCancelFirstRunModal',
  'voiceAcceptModelUpgrade',
  'voiceDismissModelUpgrade',
  'voiceCancelModelDownload',
] satisfies WebviewToExtensionMessage['type'][]);

/**
 * The failure toast of each write a remote chat page makes of this computer's user settings, an l() message whose {0} is the
 * reason; this computer's core and main, when that core never answered, both word it so. It stays a plain object literal, so
 * the l10n bundle check reads each message through its property.
 */
export const REMOTE_CHAT_SETTING_FAILURES: Readonly<Record<RemoteChatSettingMessage, string>> = {
  setPinnedHeaderHidden: 'Failed to save pinned header setting: {0}',
  toggleToolGroup: 'Failed to save tool group setting: {0}',
  toggleTool: 'Failed to save tool setting: {0}',
};

export type RemoteChatSettingMessage = Extract<WebviewToExtensionMessage['type'], 'setPinnedHeaderHidden' | 'toggleToolGroup' | 'toggleTool'>;

/**
 * A remote chat page's writes of this computer's user settings: this computer's core writes its own user file, which the
 * daemon reads as clientUser, so the setting applies to local chats too. Even while the host is away they never reach the
 * remote core, which may not write that file.
 */
export const REMOTE_CHAT_USER_SETTING_MESSAGES: ReadonlySet<string> = new Set(Object.keys(REMOTE_CHAT_SETTING_FAILURES));

export const isRemoteChatSettingMessage = (type: string): type is RemoteChatSettingMessage => Object.hasOwn(REMOTE_CHAT_SETTING_FAILURES, type);

export type UserMemoryViewRequest = Extract<WebviewToExtensionMessage['type'],
  | 'requestUserMemories' | 'getUserMemoryHistory' | 'getUserRelatedMemories' | 'getUserProfile' | 'createUserMemory' | 'deleteUserMemory'
  | 'pinUserMemory' | 'unpinUserMemory' | 'forgetUserMemory' | 'unforgetUserMemory' | 'setUserProfileSection'>;

/**
 * A remote chat page's reads and changes of this computer's notes and global memories, each 'panel' when it changes a row and
 * undefined for a read, whose failure must not settle a pending create. Ids are this computer's own rows.
 */
export const USER_MEMORY_VIEW_SOURCES: Readonly<Record<UserMemoryViewRequest, 'panel' | undefined>> = {
  requestUserMemories: undefined,
  getUserMemoryHistory: undefined,
  getUserRelatedMemories: undefined,
  getUserProfile: undefined,
  createUserMemory: 'panel',
  deleteUserMemory: 'panel',
  pinUserMemory: 'panel',
  unpinUserMemory: 'panel',
  forgetUserMemory: 'panel',
  unforgetUserMemory: 'panel',
  setUserProfileSection: 'panel',
};

export type RemoteChatLocalRequest = Extract<WebviewToExtensionMessage['type'], 'requestSubscriptionUsage'> | UserMemoryViewRequest;

/**
 * A remote chat page's reads and changes of this computer's user scope. This computer's core answers them from its own data,
 * so main sends them there whether or not the host is attached, and the remote core never receives them.
 */
export const REMOTE_CHAT_LOCAL_REQUESTS: ReadonlySet<string> = new Set([
  'requestSubscriptionUsage',
  ...Object.keys(USER_MEMORY_VIEW_SOURCES),
]);

export const isRemoteChatLocalRequest = (type: string): type is RemoteChatLocalRequest => REMOTE_CHAT_LOCAL_REQUESTS.has(type);

/**
 * The posts that answer REMOTE_CHAT_LOCAL_REQUESTS; main delivers them while the view is live, attached host or not. No core
 * posts one of these types for its own data, so main refuses every one from a remote core and the page trusts them as this
 * computer's.
 */
export const REMOTE_CHAT_LOCAL_POSTS: ReadonlySet<string> = new Set([
  'subscriptionUsage',
  'userMemoriesUpdate',
  'userProfileData',
  'userMemoryHistory',
  'userRelatedMemories',
  'userMemoryCreated',
  'userMemoryDeleted',
  'userMemoryPinned',
  'userMemoryUnpinned',
  'userMemoryForgotten',
  'userMemoryUnforgotten',
  'userMemoryError',
  'userProfileSectionError',
  // this computer's Git hosting accounts, which a remote chat's refused notice lists, and its notice's bind result
  'forgeAccountsChanged',
  'forgeRefusedBindResult',
] satisfies ExtensionToWebviewMessage['type'][]);

export type RemoteChatForgeMessage = Extract<WebviewToExtensionMessage['type'], 'forgeRefusedBind' | 'forgeRefusedOpenSettings' | 'forgeRefusedOrgAction'>;

/**
 * A remote chat page's actions on a refused notice a GitHub or GitLab tool raised: the refusal and the accounts are this
 * computer's (user.forge.*), so its core acts on them, whether or not the host is attached, and the remote core never sees them.
 */
export const REMOTE_CHAT_FORGE_MESSAGES: ReadonlySet<string> = new Set([
  'forgeRefusedBind',
  'forgeRefusedOpenSettings',
  'forgeRefusedOrgAction',
] satisfies RemoteChatForgeMessage[]);

export const isRemoteChatForgeMessage = (type: string): type is RemoteChatForgeMessage => REMOTE_CHAT_FORGE_MESSAGES.has(type);

/** Every webview message a remote chat's page sends to this computer's core instead of its own. */
export const FOREIGN_VIEW_MESSAGES: ReadonlySet<string> = new Set([...VOICE_VIEW_MESSAGES, ...REMOTE_CHAT_USER_SETTING_MESSAGES, ...REMOTE_CHAT_LOCAL_REQUESTS, ...REMOTE_CHAT_FORGE_MESSAGES]);

/** The longest requestId a createUserMemory carries; this computer's core and main's fallback echo none longer. */
export const MAX_VIEW_REQUEST_ID_CHARS = 128;

/** A view message's requestId when it is a string of 1..MAX_VIEW_REQUEST_ID_CHARS, else undefined. */
export function viewRequestIdOf(message: unknown): string | undefined {
  const requestId = (message as { readonly requestId?: unknown } | null)?.requestId;
  return typeof requestId === 'string' && requestId.length > 0 && requestId.length <= MAX_VIEW_REQUEST_ID_CHARS ? requestId : undefined;
}

/**
 * The failure answer of a REMOTE_CHAT_LOCAL_REQUESTS message: this computer's core's when it refuses one, main's when that core
 * never answered, so the page never waits on it. It echoes only fields it checked: a bounded requestId and a section of static
 * or dynamic.
 */
export function remoteChatLocalFailure(type: RemoteChatLocalRequest, message: unknown, detail: LocalizedText): ExtensionToWebviewMessage {
  switch (type) {
    case 'requestSubscriptionUsage': {
      const failed = { status: 'error' as const, bars: [], error: detail };
      return { type: 'subscriptionUsage', data: { claude: failed, gpt: { ...failed, bars: [] }, fetchedAt: Date.now() } };
    }
    case 'setUserProfileSection': {
      const section = (message as { readonly section?: unknown } | null)?.section;
      if (section === 'static' || section === 'dynamic') return { type: 'userProfileSectionError', section, message: detail };
      return { type: 'userMemoryError', request: type, message: detail };
    }
    case 'createUserMemory': {
      const requestId = viewRequestIdOf(message);
      return { type: 'userMemoryError', request: type, message: detail, ...(requestId !== undefined ? { requestId } : {}) };
    }
    default:
      return { type: 'userMemoryError', request: type, message: detail };
  }
}

/** The key a remote chat page's setting write reports its settingWriteResult under; undefined for a group that has no switch. */
export function remoteChatSettingKey(type: RemoteChatSettingMessage, group: unknown): string | undefined {
  switch (type) {
    case 'setPinnedHeaderHidden':
      return 'damocles.pinnedHeaderHidden';
    case 'toggleToolGroup': {
      const named = group as ToolGroup;
      return typeof group === 'string' && isSwitchableToolGroup(named) ? TOOL_GROUP_SETTINGS[named] : undefined;
    }
    case 'toggleTool':
      return TOOLS_DISABLED_SETTING;
  }
}

/** Why this computer's core refused a message for a remote chat view it holds no proxy for, as main matches it. */
export const FOREIGN_VIEW_NOT_ATTACHED = 'The remote chat view is not attached';

/** The posts that answer REMOTE_CHAT_USER_SETTING_MESSAGES; while the host is not attached main delivers them only while a write of that view waits for its answer. */
export const FOREIGN_SETTING_POSTS: ReadonlySet<string> = new Set([
  'settingWriteResult',
  'notification',
] satisfies ExtensionToWebviewMessage['type'][]);

/** A browser tool's result as this computer's core runs it for a remote chat (user.browser.tool): pi's text and image blocks. */
export interface BrowserToolAnswer {
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string } | { readonly type: 'image'; readonly data: string; readonly mimeType: string }>;
  readonly isError?: boolean;
  /** This computer's control-file check refused the call; the remote core's tool card shows it. */
  readonly controlFileBlock?: ControlFileBlock;
}

// the agent's scope id of a chat's main agent and its human, as a relayed browser tool names it
export const CHAT_BROWSER_SCOPE = 'chat';

/** The kinds of a global memory a remote core may read or write on its client. */
export type GlobalMemoryKind = 'fact' | 'preference' | 'episode' | 'note';

/** A client's global memory as its own core returns it to a remote core (user.memory.*); id is the client's own id. */
export interface RelayedGlobalMemory {
  readonly id: string;
  readonly kind: GlobalMemoryKind;
  readonly title?: string;
  readonly content: string;
  readonly contentHash: string;
  readonly tags?: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A remote core's search_memories filters, which the client applies to its global rows as its own search does (epoch ms). */
export interface GlobalMemorySearchFilters {
  readonly since?: number;
  readonly until?: number;
  readonly includeForgotten?: boolean;
}

/** A memory a search answers; an injection search's also says whether the client's gate lets it render full, and the terms it matched. */
export interface SearchedGlobalMemory extends RelayedGlobalMemory {
  readonly fullAllowed?: boolean;
  readonly matchedTerms?: readonly string[];
}

// The user.memory.* tables' bounds (core-protocol/messages.ts parses with them); a request or answer past one is a protocol
// violation, so every producer keeps within them.
/** The most global memories one user.memory request names or one answer lists, and the most terms an answer's memory matched. */
export const MAX_RELAYED_MEMORIES = 64;
/** The most tags a relayed global memory carries. */
export const MAX_GLOBAL_MEMORY_TAGS = 64;
/** The longest title or tag of a relayed global memory. */
export const MAX_GLOBAL_MEMORY_LABEL_CHARS: number = 64 * 1024;
/** The longest content of a relayed global memory. */
export const MAX_GLOBAL_MEMORY_CONTENT_CHARS: number = 64 * 1024 * 1024;
/** The longest id, content hash or write uuid of a relayed global memory. */
export const MAX_GLOBAL_MEMORY_ID_CHARS = 128;

/** Whether a write fits user.memory.apply's table, so sending it cannot be a protocol violation. */
export function globalMemoryWriteFits(write: GlobalMemoryWrite): boolean {
  return write.uuid.length > 0 && write.uuid.length <= MAX_GLOBAL_MEMORY_ID_CHARS
    && write.content.length <= MAX_GLOBAL_MEMORY_CONTENT_CHARS
    && (write.title === undefined || write.title.length <= MAX_GLOBAL_MEMORY_LABEL_CHARS)
    && (write.tags === undefined || (write.tags.length <= MAX_GLOBAL_MEMORY_TAGS && write.tags.every((tag) => tag.length <= MAX_GLOBAL_MEMORY_LABEL_CHARS)));
}

/** The most pinned and preference globals a client sends with its profile. */
export const MAX_STANDING_GLOBALS = 64;

/**
 * A client's global profile and the globals a remote core injects once per context whatever the prompt says: its pinned
 * global memories and its global preferences (user.memory.profile), read once per attach.
 */
export interface ClientGlobalProfile {
  readonly profile: { readonly static: string; readonly dynamic: string };
  readonly pinned: readonly RelayedGlobalMemory[];
  readonly preferences: readonly RelayedGlobalMemory[];
}

/** What a client's core says of a global memory a remote core injected earlier: its current version, or that it is gone. */
export type GlobalMemoryResolution =
  | { readonly id: string; readonly memory: RelayedGlobalMemory }
  | { readonly id: string; readonly gone: true; readonly byUser: boolean };

/** The JSON bytes of the writes one user.memory.apply carries, far below the core channel's message bound; a larger write goes alone. */
export const MAX_GLOBAL_MEMORY_APPLY_BYTES: number = 16 * 1024 * 1024;

/** The JSON bytes of the rows one user.memory.list page carries, as the apply budget; a larger row goes alone. */
export const MAX_GLOBAL_MEMORY_LIST_BYTES: number = 16 * 1024 * 1024;

/** A user.memory.list keyset position: the last row of a page, in created_at DESC, id DESC order. */
export interface GlobalMemoryListCursor {
  readonly createdAt: number;
  readonly id: string;
}

/** A remote core's user.memory.list: the client's latest notes, with any of the tags, below the cursor. */
export interface GlobalMemoryListRequest {
  readonly kinds: readonly 'note'[];
  readonly tags?: readonly string[];
  readonly cursor?: GlobalMemoryListCursor;
}

/** A listed global memory: forgotten rows are listed too, as the client's own notes list shows them. */
export interface ListedGlobalMemory extends RelayedGlobalMemory {
  readonly forgotten?: true;
}

/** One user.memory.list page: at most MAX_RELAYED_MEMORIES rows below the cursor asked for; next is the last row's key while more rows remain. */
export interface GlobalMemoryListPage {
  readonly rows: readonly ListedGlobalMemory[];
  readonly next?: GlobalMemoryListCursor;
}

const utf8 = new TextEncoder();

/** A listed row's size against MAX_GLOBAL_MEMORY_LIST_BYTES: its JSON's UTF-8 bytes, as the client and main both count it. */
export function listedMemoryBytes(row: ListedGlobalMemory): number {
  return utf8.encode(JSON.stringify(row)).length;
}

/**
 * Whether a row's key comes strictly after the cursor in created_at DESC, id DESC order. Ids compare by their UTF-8 bytes, as
 * SQLite's BINARY collation orders them, so main checks a page in the order the client's query produced it.
 */
export function listedAfter(key: GlobalMemoryListCursor, cursor: GlobalMemoryListCursor): boolean {
  if (key.createdAt !== cursor.createdAt) return key.createdAt < cursor.createdAt;
  const a = utf8.encode(key.id), b = utf8.encode(cursor.id);
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return a.length < b.length;
}

// SQLite's LIKE, which the notes list's tag rule runs, folds ASCII letters only
const asciiFold = (tag: string): string => tag.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Whether a row carries any of the tags asked for, as the notes list's tag rule matches them. */
export function carriesAnyTag(rowTags: readonly string[] | undefined, asked: readonly string[]): boolean {
  const wanted = new Set(asked.map(asciiFold));
  return rowTags?.some((tag) => wanted.has(asciiFold(tag))) === true;
}

/** The daemon's answer to a pinnedClient request whose client's attach did not list the route's feature. */
export const CLIENT_FEATURE_MISSING = 'client-feature-missing';

/** How long main waits for this computer's core to answer a user.memory read (search, profile, resolve) of a remote core. */
export const GLOBAL_MEMORY_READ_TIMEOUT_MS = 10_000;
/** How long main waits for this computer's core to apply one user.memory.apply batch, each write's conflict check included. */
export const GLOBAL_MEMORY_APPLY_TIMEOUT_MS: number = 5 * 60_000;

/**
 * An outbox a daemon's core holds for a device that has not attached for GLOBAL_MEMORY_HOLD_MS, which another attached device
 * may take or discard: queueId is the held device's client id, count its entries, lastSeen when it was last attached (epoch ms).
 */
export interface HeldMemoryQueue {
  readonly queueId: string;
  readonly count: number;
  readonly lastSeen: number;
}

export const GLOBAL_MEMORY_HOLD_MS: number = 30 * 24 * 60 * 60 * 1000;
/** The most held queues a daemon's core lists, oldest lastSeen first. */
export const MAX_HELD_MEMORY_QUEUES = 100;

/** A global memory write of a remote core: applied once on its client, its uuid recorded in the same transaction. */
export interface GlobalMemoryWrite {
  readonly uuid: string;
  readonly kind: GlobalMemoryKind;
  readonly content: string;
  readonly title?: string;
  readonly tags?: readonly string[];
}

/** One personal MCP server a client marked available on remote hosts: its name and schemas only, never env or headers. */
export interface RelayedMcpServer {
  readonly name: string;
  readonly description?: string;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly title?: string;
    readonly description?: string;
    readonly inputSchema?: unknown;
    readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean; readonly idempotentHint?: boolean; readonly openWorldHint?: boolean };
    // the client's config exposure of the tool; absent: deferred
    readonly exposure?: 'deferred' | 'direct';
  }>;
  readonly resources: boolean;
  // how long the client waits on one request of the server (its config's timeout), so the remote side waits as long
  readonly timeoutMs?: number;
}

/** A client's clientMcp mirror; pending (feature client.pending): not read yet, so `servers` is empty and never read as none. */
export interface ClientMcp {
  readonly servers: readonly RelayedMcpServer[];
  readonly pending?: ClientPending;
}

/** The longest relayed request timeout: past it a Node timer fires at once. */
export const MAX_RELAYED_MCP_TIMEOUT_MS = 2_147_483_647;

/** Gates the clientModels mirror and a daemon's core's read of it; a daemon whose welcome lacks it closes the connection on that topic. */
export const CLIENT_MODELS_FEATURE = 'userModels';

/** A daemon takes chat template variables (`isRelayedTemplateVar`); one without it is sent no definition or entry that holds one. */
export const CLIENT_MODEL_TEMPLATE_VARS_FEATURE = 'userModels.templateVars';

/** A daemon whose core serves Damocles' own StepFun provider, so it takes StepFun's extra models and gateway route. */
export const CLIENT_MODEL_STEPFUN_FEATURE = 'userModels.stepfun';

/** Whether a daemon's welcome lists every user models feature, so none of this app's relayed models waits for its update. */
export function modelsFeaturesCurrent(features: readonly string[]): boolean {
  return features.includes(CLIENT_MODELS_FEATURE) && features.includes(CLIENT_MODEL_TEMPLATE_VARS_FEATURE) && features.includes(CLIENT_MODEL_STEPFUN_FEATURE);
}

/**
 * The built-in provider ids whose extra models and gateway route a daemon of these features refuses: every account's for one
 * that lacks userModels, which takes none of this computer's models, else StepFun's for one that lacks userModels.stepfun.
 */
export function builtinsNeedingUpdate(features: readonly string[]): string[] {
  if (!features.includes(CLIENT_MODELS_FEATURE)) return [...SETTINGS_ACCOUNT_IDS];
  return features.includes(CLIENT_MODEL_STEPFUN_FEATURE) ? [] : ['stepfun'];
}

/**
 * A client's clientModels mirror (feature userModels): the definitions a daemon's core may register for that client, each with
 * its route for that host; builtinEntries serve only Add to <host> and are never registered; shown is the shown-model selection by
 * pi provider id. Never a key, a header value or a value pi resolves as a command or an environment variable. pending: not read
 * yet, holding nothing else.
 */
export interface ClientModels {
  readonly definitions: readonly RelayedDefinition[];
  readonly builtinEntries: readonly RelayedBuiltinEntry[];
  readonly shown: Readonly<Record<string, readonly string[]>>;
  readonly pending?: ClientPending;
}

/** A clientModels value as clientModelsOf rebuilt it: refused names each definition, entry or shown list left out and why, never a value. */
export interface RelayedClientModels {
  readonly models: ClientModels;
  readonly refused: readonly string[];
  // definitions and entries left out from the end so the value fits USER_MODEL_BOUNDS.mirrorValueBytes
  readonly dropped: number;
}

/** The longest string and the deepest nesting a relayed definition holds; the local builder (relay.ts) keeps to them too. */
export const MAX_RELAYED_TEXT_CHARS = 2048;
export const MAX_RELAYED_JSON_DEPTH = 16;
// a host-store id (daemon/control-messages.ts HOST_ID) and a host name (MAX_HOST_NAME_LENGTH code points, each at most two units)
const RELAYED_HOST_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_RELAYED_HOST_NAME_CHARS = 256;
// an HTTP field name (RFC 9110 token)
const RELAYED_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const THINKING_LEVELS: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
// fields that carry a key or a header value in models.json; a part holding one is never relayed
const SECRET_FIELDS: readonly string[] = ['apiKey', 'headers'];

class RelayRefusal extends Error {}

const refuse = (why: string): never => {
  throw new RelayRefusal(why);
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// pi reads `!command` and `$NAME` in a value as a command or an environment variable on the machine that loads it
function relayedText(value: unknown, what: string, minChars = 0): string {
  if (typeof value !== 'string' || value.length < minChars || value.length > MAX_RELAYED_TEXT_CHARS) return refuse(`${what} is not a bounded string`);
  if (value.startsWith('!') || value.includes('$')) return refuse(`${what} holds a ! or $ value`);
  return value;
}

function relayedRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) return refuse(`${what} is not an object`);
  for (const field of SECRET_FIELDS) if (Object.hasOwn(value, field)) refuse(`${what} carries ${field}`);
  return value;
}

// pi's ChatTemplateKwargValueSchema variables (pi-ai compat-schema.js), which pi resolves per request and never from the environment
const RELAYED_TEMPLATE_VARS: readonly unknown[] = ['thinking.enabled', 'thinking.effort', 'thinking.budget'];
const TEMPLATE_VALUE_FIELDS: readonly unknown[] = ['chatTemplateKwargs', 'chatTemplateArgs'];

/**
 * Where a value stands in a relayed definition or built-in entry: 'part' is the definition or entry itself, 'models' its models
 * list, 'modelOverrides' its model changes, an array the keys from a model root down to the value, and undefined anywhere else.
 * A model root is an item of `models` or a value of `modelOverrides`, which pi merges into a model.
 */
export type RelayedPlace = 'part' | 'models' | 'modelOverrides' | readonly string[] | undefined;

/** The place of the value under `key` in a record at `place`. */
export function placeUnder(place: RelayedPlace, key: string): RelayedPlace {
  if (place === 'part') return key === 'models' || key === 'modelOverrides' ? key : undefined;
  if (place === 'modelOverrides') return [];
  // a path ends at the slot's depth: no slot stands below another
  return typeof place === 'object' && place.length < 3 ? [...place, key] : undefined;
}

/** The place of an item of a list at `place`. */
export const placeOfItem = (place: RelayedPlace): RelayedPlace => (place === 'models' ? [] : undefined);

/** `place` is directly under a model's compat.chatTemplateKwargs or compat.chatTemplateArgs, where pi reads a chat template variable. */
export function isTemplateVarSlot(place: RelayedPlace): boolean {
  return typeof place === 'object' && place.length === 3 && place[0] === 'compat' && TEMPLATE_VALUE_FIELDS.includes(place[1]);
}

/** pi's chat template variable: `$var` naming one of its thinking values, and an optional boolean `omitWhenOff`; nothing else. */
export function isRelayedTemplateVar(value: unknown): value is { readonly $var: string; readonly omitWhenOff?: boolean } {
  return isRecord(value) && RELAYED_TEMPLATE_VARS.includes(value['$var'])
    && Object.entries(value).every(([key, item]) => key === '$var' || (key === 'omitWhenOff' && typeof item === 'boolean'));
}

/** Whether a relayed definition or built-in entry (`place` 'part') holds a chat template variable where `isTemplateVarSlot` puts one. */
export function carriesTemplateVar(value: unknown, place: RelayedPlace = 'part'): boolean {
  if (isTemplateVarSlot(place) && isRelayedTemplateVar(value)) return true;
  if (Array.isArray(value)) return value.some((item) => carriesTemplateVar(item, placeOfItem(place)));
  return isRecord(value) && Object.entries(value).some(([key, item]) => carriesTemplateVar(item, placeUnder(place, key)));
}

function relayedJson(value: unknown, what: string, depth: number, place: RelayedPlace): unknown {
  if (depth > MAX_RELAYED_JSON_DEPTH) return refuse(`${what} is nested too deep`);
  if (isTemplateVarSlot(place) && isRelayedTemplateVar(value)) return { ...value };
  if (typeof value === 'string') return relayedText(value, what);
  if (typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : refuse(`${what} is not a finite number`);
  if (Array.isArray(value)) return value.map((item) => relayedJson(item, what, depth + 1, placeOfItem(place)));
  const record = relayedRecord(value, what);
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [relayedText(key, what), relayedJson(item, what, depth + 1, placeUnder(place, key))]));
}

// place: where value stands from a model root
const relayedObject = (value: unknown, what: string, place: readonly string[]): Record<string, unknown> => relayedJson(relayedRecord(value, what), what, 0, place) as Record<string, unknown>;

// an http(s) address with no userinfo and no query, which could hold a secret
function relayedUrl(value: unknown, what: string): string {
  const text = relayedText(value, what, 1);
  if (!URL.canParse(text) || text.includes('?')) return refuse(`${what} is not an address that may be relayed`);
  const url = new URL(text);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || url.hostname === '') return refuse(`${what} is not an address that may be relayed`);
  return text;
}

const relayedCount = (value: unknown, what: string): number =>
  (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : refuse(`${what} is not a count`));

const relayedProviderId = (value: unknown, what: string): string =>
  (typeof value === 'string' && PROVIDER_ID_PATTERN.test(value) ? value : refuse(`${what} is not a provider id`));

// only what a host can rebuild field by field; a model with any other field is not relayed, so the host never registers another model
export const RELAYED_MODEL_FIELDS: readonly string[] = ['id', 'name', 'api', 'reasoning', 'thinkingLevelMap', 'input', 'cost', 'contextWindow', 'maxTokens', 'samplingParams', 'compat'];
const COST_FIELDS: readonly string[] = ['input', 'output', 'cacheRead', 'cacheWrite'];

function relayedModel(value: unknown): UserModelDefinitionModel {
  const raw = relayedRecord(value, 'a model');
  if (Object.keys(raw).some((field) => !RELAYED_MODEL_FIELDS.includes(field))) return refuse('a model has a field that is not relayed');
  const model: UserModelDefinitionModel = { id: relayedText(raw['id'], 'a model id', 1) };
  if (raw['name'] !== undefined) model.name = relayedText(raw['name'], 'a model name');
  if (raw['api'] !== undefined) model.api = relayedText(raw['api'], 'a model api', 1);
  if (raw['reasoning'] !== undefined) model.reasoning = typeof raw['reasoning'] === 'boolean' ? raw['reasoning'] : refuse('a model reasoning is not a boolean');
  if (raw['thinkingLevelMap'] !== undefined) {
    const levels = relayedRecord(raw['thinkingLevelMap'], 'a thinking level map');
    model.thinkingLevelMap = Object.fromEntries(Object.entries(levels).map(([level, mapped]) => {
      if (!THINKING_LEVELS.has(level)) refuse('a thinking level map names an unknown level');
      return [level, mapped === null ? null : relayedText(mapped, 'a thinking level')];
    }));
  }
  if (raw['input'] !== undefined) {
    const input = raw['input'];
    if (!Array.isArray(input) || input.length > 2 || !input.every((kind) => kind === 'text' || kind === 'image')) return refuse('a model input is not text or image');
    model.input = [...(input as ('text' | 'image')[])];
  }
  if (raw['cost'] !== undefined) {
    const cost = relayedRecord(raw['cost'], 'a model cost');
    if (Object.keys(cost).some((field) => !COST_FIELDS.includes(field))) return refuse('a model cost has a field that is not relayed');
    const price = (key: string): number => {
      const amount = cost[key];
      return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : refuse('a model cost is not a price');
    };
    model.cost = { input: price('input'), output: price('output'), cacheRead: price('cacheRead'), cacheWrite: price('cacheWrite') };
  }
  if (raw['contextWindow'] !== undefined) model.contextWindow = relayedCount(raw['contextWindow'], 'a context window');
  if (raw['maxTokens'] !== undefined) model.maxTokens = relayedCount(raw['maxTokens'], 'a max tokens');
  if (raw['samplingParams'] !== undefined) model.samplingParams = relayedObject(raw['samplingParams'], 'sampling params', ['samplingParams']);
  if (raw['compat'] !== undefined) model.compat = relayedObject(raw['compat'], 'a model compat', ['compat']);
  return model;
}

function relayedModels(value: unknown): UserModelDefinitionModel[] {
  if (!Array.isArray(value) || value.length > USER_MODEL_BOUNDS.modelsPerProvider) return refuse('models is not a bounded list');
  return value.map(relayedModel);
}

function relayedRouterKind(value: unknown): RouterModelKind | undefined {
  const raw = relayedRecord(value, 'a router kind');
  switch (raw['type']) {
    case 'preset':
    case 'models-dir':
    case 'cache':
    case 'unknown':
      return { type: raw['type'] };
    case 'preset-repo':
    case 'preset-draft':
      return { type: raw['type'], preset: relayedText(raw['preset'], 'a preset name') };
    default:
      // a kind a newer version knows ranks here as one of unknown source
      return typeof raw['type'] === 'string' ? undefined : refuse('a router kind has no type');
  }
}

// at most one kind per model of the definition
function relayedRouterKinds(value: unknown, models: readonly UserModelDefinitionModel[]): Record<string, RouterModelKind> {
  const raw = relayedRecord(value, 'routerKinds');
  return Object.fromEntries(Object.entries(raw).flatMap(([id, kind]) => {
    if (!models.some((model) => model.id === id)) return refuse('routerKinds names a model the definition lacks');
    const known = relayedRouterKind(kind);
    return known === undefined ? [] : [[id, known] as const];
  }));
}

function relayedDefinition(value: unknown): RelayedDefinition {
  const raw = relayedRecord(value, 'the definition');
  const route = raw['route'];
  if (route !== 'direct' && route !== 'relay') return refuse('its route is unknown');
  const headerNames = raw['headerNames'];
  if (!Array.isArray(headerNames) || headerNames.length > USER_MODEL_BOUNDS.secretHeaders) return refuse('headerNames is not a bounded list');
  const definition: RelayedDefinition = {
    id: relayedProviderId(raw['id'], 'its id'),
    digest: typeof raw['digest'] === 'string' && RELAYED_DIGEST.test(raw['digest']) ? raw['digest'] : refuse('its digest is not a sha256'),
    name: relayedText(raw['name'], 'its name'),
    api: relayedText(raw['api'], 'its api', 1),
    route,
    headerNames: headerNames.map((name) => (typeof name === 'string' && RELAYED_HEADER_NAME.test(name) ? relayedText(name, 'a header name') : refuse('a header name is not a field name'))),
    models: relayedModels(raw['models']),
  };
  if (raw['authHeader'] !== undefined) definition.authHeader = typeof raw['authHeader'] === 'boolean' ? raw['authHeader'] : refuse('authHeader is not a boolean');
  if (raw['routerKinds'] !== undefined) {
    const kinds = relayedRouterKinds(raw['routerKinds'], definition.models);
    if (Object.keys(kinds).length > 0) definition.routerKinds = kinds;
  }
  // a new provider id names its endpoint; a built-in's gateway route names only the override and registers no model
  if ((raw['baseUrl'] === undefined) === (raw['builtinBaseUrl'] === undefined)) return refuse('it names neither or both of baseUrl and builtinBaseUrl');
  if (raw['baseUrl'] !== undefined) definition.baseUrl = relayedUrl(raw['baseUrl'], 'baseUrl');
  else {
    definition.builtinBaseUrl = relayedUrl(raw['builtinBaseUrl'], 'builtinBaseUrl');
    if (definition.models.length > 0) refuse('a gateway route carries models');
  }
  if (raw['endpointHost'] !== undefined) {
    const host = relayedRecord(raw['endpointHost'], 'endpointHost');
    if (definition.baseUrl === undefined) return refuse('endpointHost names a host for a built-in\'s gateway route');
    const { id: hostId, name: hostName, connected } = host;
    // the name is only shown, never read by pi, so a $ or ! in it is no refusal
    if (typeof hostId !== 'string' || !RELAYED_HOST_ID.test(hostId) || typeof hostName !== 'string' || hostName.length === 0 || hostName.length > MAX_RELAYED_HOST_NAME_CHARS || typeof connected !== 'boolean') return refuse('endpointHost is not a host');
    definition.endpointHost = { id: hostId, name: hostName, connected };
  }
  return definition;
}

function relayedBuiltinEntry(value: unknown): RelayedBuiltinEntry {
  const raw = relayedRecord(value, 'the entry');
  const overrides = relayedRecord(raw['modelOverrides'], 'modelOverrides');
  if (Object.keys(overrides).length > USER_MODEL_BOUNDS.modelsPerProvider) return refuse('modelOverrides is not a bounded list');
  return {
    provider: relayedProviderId(raw['provider'], 'its provider'),
    digest: typeof raw['digest'] === 'string' && RELAYED_DIGEST.test(raw['digest']) ? raw['digest'] : refuse('its digest is not a sha256'),
    models: relayedModels(raw['models']),
    modelOverrides: Object.fromEntries(Object.entries(overrides).map(([modelId, override]) => {
      // an address of its own would send this device's credential elsewhere once the host's list takes the entry
      if (isRecord(override) && Object.hasOwn(override, 'baseUrl')) refuse('a model override carries baseUrl');
      if (isRecord(override) && Object.keys(override).some((field) => !RELAYED_MODEL_FIELDS.includes(field))) refuse('a model override has a field that is not relayed');
      return [relayedText(modelId, 'an overridden model id', 1), relayedObject(override, 'a model override', [])];
    })),
  };
}

function relayedShown(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > USER_MODEL_BOUNDS.modelsPerProvider) return refuse('the shown list is not a bounded list');
  return value.map((id) => relayedText(id, 'a shown model id', 1));
}

// each part kept, or named in refused with why; a throw other than a refusal is a bug and propagates
function keepRelayed<T>(parts: readonly unknown[], max: number, label: (raw: unknown, index: number) => string, rebuild: (raw: unknown) => T, refused: string[]): T[] {
  const kept: T[] = [];
  parts.forEach((raw, index) => {
    if (kept.length >= max) {
      refused.push(`${label(raw, index)}: past the bound of ${max}`);
      return;
    }
    try {
      kept.push(rebuild(raw));
    } catch (err) {
      if (!(err instanceof RelayRefusal)) throw err;
      refused.push(`${label(raw, index)}: ${err.message}`);
    }
  });
  return kept;
}

// a provider id is no secret, so a refusal names it; any other part by its index
const partLabel = (kind: string, named: unknown, index: number): string =>
  (typeof named === 'string' && PROVIDER_ID_PATTERN.test(named) ? `${kind} ${named}` : `${kind} ${index}`);

const jsonBytes = (value: unknown): number => utf8.encode(JSON.stringify(value)).length;

/**
 * A clientModels value rebuilt field by field, as main sends it and the daemon takes it: a definition, built-in entry or shown list
 * that holds a `!` or `$` value other than a chat template variable (`isRelayedTemplateVar`), a key or header value field, an address with userinfo or a query or that is not http(s), more
 * than USER_MODEL_BOUNDS.secretHeaders header names, a model field outside RELAYED_MODEL_FIELDS, a router kind of a model the
 * definition lacks, an override's own address or a value outside its bounds is left out (refused); a router kind of a type this
 * version does not know is dropped alone; and past USER_MODEL_BOUNDS.mirrorValueBytes definitions, then entries, then shown
 * lists are dropped from the end. Undefined when raw is not such a value.
 */
export function clientModelsOf(raw: unknown): RelayedClientModels | undefined {
  if (!isRecord(raw)) return undefined;
  const pending = raw['pending'];
  if (pending !== undefined) return CLIENT_PENDING_REASONS.includes(pending as ClientPending) ? { models: { definitions: [], builtinEntries: [], shown: {}, pending: pending as ClientPending }, refused: [], dropped: 0 } : undefined;
  const { definitions, builtinEntries, shown } = raw;
  if (!Array.isArray(definitions) || !Array.isArray(builtinEntries) || !isRecord(shown)) return undefined;
  const refused: string[] = [];
  const keptDefinitions = keepRelayed(definitions, USER_MODEL_BOUNDS.providers, (part, index) => partLabel('definition', isRecord(part) ? part['id'] : undefined, index), relayedDefinition, refused);
  const keptEntries = keepRelayed(builtinEntries, USER_MODEL_BOUNDS.providers, (part, index) => partLabel('built-in entry', isRecord(part) ? part['provider'] : undefined, index), relayedBuiltinEntry, refused);
  const keptShown = keepRelayed(Object.entries(shown), USER_MODEL_BOUNDS.providers, (part, index) => partLabel('shown list', (part as [string, unknown])[0], index), (part) => {
    const [provider, ids] = part as [string, unknown];
    return [relayedProviderId(provider, 'its provider'), relayedShown(ids)] as const;
  }, refused);
  const models = { definitions: keptDefinitions, builtinEntries: keptEntries, shown: Object.fromEntries(keptShown) };
  // JSON.stringify writes no spaces, so an array item costs its own bytes and, beside another item, one comma
  let bytes = jsonBytes(models);
  let dropped = 0;
  while (bytes > USER_MODEL_BOUNDS.mirrorValueBytes) {
    const list: unknown[] = models.definitions.length > 0 ? models.definitions : models.builtinEntries;
    if (list.length > 0) {
      bytes -= jsonBytes(list.pop()) + (list.length > 0 ? 1 : 0);
    } else {
      // the shown lists last; an empty value always fits
      models.shown = Object.fromEntries(Object.entries(models.shown).slice(0, -1));
      bytes = jsonBytes(models);
    }
    dropped++;
  }
  return { models, refused, dropped };
}
