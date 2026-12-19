import * as path from "path";
import { AsyncResource } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { Disposable } from "../../platform/disposable";
import type { PlatformWithWorktrees } from "../worktrees/host";
import type { PanelHost } from "../../platform/window-service";
import type { BrowserChatOwners } from "../browser";
import { PermissionHandler, type ChatPermissions } from "../permission-handler";
import { IdeContextManager } from "./ide-context-manager";
import { artifactAttachNotice, MAX_PENDING_TERMINAL_ATTACHMENT_CHARS, TerminalAttachmentManager, type RestoringAttachment } from "./terminal-attachment-manager";
import type { ArtifactAttachmentInput, ChatAttachmentInput, McpResourceAttachmentInput } from "../../shared/types/chat-attachment";
import { READ_MCP_RESOURCE, type McpResourceRuleFilter } from "../permission-handler/mcp-resource-rule";
import { PermissionRulesUnreadable } from "../permission-handler/permission-settings";
import { log } from "../logger";
import { mentionInChat, type MentionTarget } from "./mention-resolver";
import { errorTextOf, l } from "../l10n";
import { perfSpan, type PerfSpan } from "../perf";
import type { ChatSession } from "../chat-session";
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from "../../shared/types/messages";
import type { ForkContext, ForkSpawnArgs, StoredSession } from "../../shared/types/session";
import type { AttachedView, HostInstance, ViewJoinGate } from "./types";
import type { PromptTarget } from "./webview-prompts";
import { claimStoredSession } from "./session-ownership";
import { partialStreamKey } from "./partial-stream";
import { PanelWorktrees, type PanelWorktreeStateEvent, type WorktreeOptIn } from "./panel-worktrees";
import { isEmptySetup, type ChatSetup, type PanelSettingsSetup, type SetupRefusal } from "./chat-setup";
import { sessionLeaseBlocker } from "../pi-session/session-store/session-lease";
import { resolvePiSessionFile } from "../pi-session/session-store/reading";
import { failureNotice } from "../pi-session/folder-presence";
import { getPiCodingAgent } from "../pi-session/pi-loader";
import type { DesignSeed, SessionShown } from "../design/tools/start-design";
import { designChatName } from "../../shared/types/design";
import { designScreenOf } from "../design/design-places";
import type { DesignPreviewOpening } from "../design/session-design";
import { isFileBelow } from "../file-below";
import { folderContains } from "../worktrees/records";
import type { ChatPlace, WorktreeAction, WorktreeFinishAction } from "../../shared/types/messages";
import type { UserContentBlock } from "../../shared/types/content";
import type { LocalizedText } from "../../shared/localized-text";
import type { EffortLevel } from "../../shared/types/settings";
import { sameFolderRole, settingsFolderOf, type FolderChange, type FolderTarget, type WorkspaceFolderRegistry } from "../workspace-folders/folder-registry";
import { chatPageHtml, errorPageHtml } from "../../shared/panel-html";
import { readContributedConfiguration } from "../config/read-contributed-configuration";
import { writableKeysOf } from "./settings-view-scope";
import { deviceHost, hostForChange } from "./device-hosts";
import { PanelActivity, type PanelActivityListener, type PanelChatChangesListener, type PanelTurnSettledListener, type UsageThresholdListener } from "./activity";
import type { UsageThresholdCrossing } from "../pi-session/usage-thresholds";
import { SETTINGS_VIEW_MESSAGE_TYPES, SETTINGS_VIEW_REQUEST_TYPES } from "../../shared/settings-view-messages";

/** Why a panel changes folder. Only `'user'` asks before discarding a conversation. */
/** chatMove: a hand-off (D61) or a worktree chat's first send, which keeps or has no conversation, so nothing is asked. */
export type FolderSwitchReason = "user" | "resume" | "restore" | "folderRemoved" | "chatMove";

/** Runs on the panel's instance inside the folder task, before queued webview messages are delivered and before a replacement session starts. */
export type AfterFolderSwitch = (instance: HostInstance) => Promise<void>;

/** Open from the moment a webview's HTML is built until its next `ready`. */
const htmlToReadySpans = new WeakMap<PanelHost, PerfSpan>();

interface HostSetUp {
  readonly settled: Promise<void>;
  readonly start: (setUp: Promise<unknown>) => void;
}

/** Calls `listener` when `read` answers differently after one of the host's view-state events. */
function onViewStateChange(host: PanelHost, read: () => boolean, listener: () => void): Disposable {
  let prev = read();
  return host.onDidChangeViewState(() => {
    const now = read();
    if (now !== prev) {
      prev = now;
      listener();
    }
  });
}

/** Settles when `work` settles or `signal` aborts, whichever comes first; never rejects. */
async function settledOrAborted(work: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return;
  let onAbort = (): void => undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([work.then(() => undefined, () => undefined), aborted]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Webview messages that arrive while the panel has no usable session wait here, in order; `view` marks one from an attached
 * view, `viewKey` the chat view of several that sent it, and `within` runs its handling in the async context it arrived in,
 * so a queued message keeps the client it came from (the request's actor on a daemon's core).
 */
interface MessageGate {
  open: boolean;
  // A `ready` is being handled; it restores the conversation every later message addresses, so they wait for it.
  readying: boolean;
  // settles once the first `ready` was handled, or the panel closed
  readonly readied: Promise<void>;
  readonly signalReadied: () => void;
  firstReadyHandled: boolean;
  queue: Array<{ message: WebviewToExtensionMessage; view?: AttachedView; viewKey?: string; within: <T>(body: () => T) => T }>;
}

/** A view joining a panel: the panel's posts it waits for, and its view key when the panel's other views go on live. */
interface Join {
  // from the hold: the session the join captured, its live event count then, and each held post with the views it is not for
  held: { readonly session: ChatSession; readonly seq: number; readonly posts: Array<{ readonly message: ExtensionToWebviewMessage; readonly except?: readonly string[] }> } | undefined;
  readonly joining?: string;
}

const arrivalContext = (): (<T>(body: () => T) => T) => AsyncResource.bind(<T>(body: () => T): T => body());

export interface PanelManagerConfig {
  platform: PlatformWithWorktrees;
  /** The language a device's views render in (MessageRouter.languagePreference), which a page this core builds starts in. */
  languagePreference: (clientId?: string) => string;
  createSessionForPanel: (
    host: PanelHost,
    permissionHandler: PermissionHandler,
    panelId: string,
    folder: FolderTarget,
    forkContext?: ForkContext,
    design?: DesignSeed,
  ) => Promise<ChatSession>;
  folderRegistry: WorkspaceFolderRegistry;
  /** Re-push what depends on the panel's folder (slash commands, tools, MCP, Compass, @-mention files). */
  sendFolderState: (instance: HostInstance) => Promise<void>;
  /** Release a folder that left the workspace, once no panel targets it any more. */
  releaseFolder: (key: string) => Promise<void>;
  /** `view` is set for a message an attached view sent through `dispatchFromView`. */
  handleWebviewMessage: (message: WebviewToExtensionMessage, panelId: string, view?: AttachedView, viewKey?: string) => Promise<void>;
  // host: the joining view's own host, which the replay goes to
  joinView: (panelId: string, gate: ViewJoinGate, host: PanelHost) => Promise<void>;
  sendCurrentSettings: (host: PanelHost, permissionHandler: PermissionHandler, folder: FolderTarget) => Promise<void>;
  getStoredSessions: () => Promise<{ sessions: StoredSession[]; hasMore: boolean; nextOffset: number }>;
  invalidateSessionsCache: () => void;
  initPanelModel: (panelId: string, taken?: string) => void;
  /** The model a new chat starts on; undefined while no default is set, so its session may fall back to a signed-in one. */
  newChatModel: () => string | undefined;
  cleanupPanelModel: (panelId: string) => void;
  cleanupPanelThinking: (panelId: string) => void;
  sendThinkingForPanel: (host: PanelHost, panelId: string, folder: FolderTarget) => void;
  getInitialMessages: (folder: FolderTarget) => ExtensionToWebviewMessage[];
  /** Fires when the last-focused panel, or that panel's folder, changes. */
  onActivePanelChanged?: () => void;
  inheritSettingsFromPanel: (sourcePanelId: string, newPanelId: string) => void;
  /** Full-session replay (pi fork resumes a pre-truncated branched session — US-013c). */
  loadHistory: (cwd: string, sessionId: string, host: PanelHost, session: ChatSession) => Promise<string[] | null>;
  /** The stored sessions listed under the open project `projectKey` so far (a worktree's share count). */
  storedSessionsOf: (projectKey: string) => Promise<readonly StoredSession[]>;
  /** `storedSessionsOf` once none is still being parsed (removing deleted worktree records). */
  completeStoredSessionsOf: (projectKey: string) => Promise<readonly StoredSession[]>;
  /** The menu's description of a runnable skill in `folder`, from the folder's cached scan, for a skill approval prompt. */
  describeSkill: (name: string, folder: FolderTarget) => Promise<string | undefined>;
  /** The model, effort and thinking the panel chose for itself (ChatSetup). */
  panelSettings: (panelId: string) => PanelSettingsSetup;
  /** The model the panel runs, which a saved effort with no model of its own is for. */
  activeModel: (panelId: string) => string;
  /** The chat's own effort for a model, as the page's setPanelEffort sets it; throws when the model takes no such effort. */
  setPanelEffort: (panelId: string, model: string, effort: EffortLevel) => void;
}

// The page messages that change a ChatSetup's settings; the model's own change is told when the session commits it.
const SETUP_MESSAGE_TYPES: ReadonlySet<WebviewToExtensionMessage["type"]> = new Set(["setPanelEffort", "setPanelThinkingDisabled"]);

/** How a host is set up: a fork of a panel, a folder the webview saved, or a new chat bound to a live chat worktree. */
interface HostSetUpOptions {
  forkContext?: ForkContext;
  sourcePanelId?: string;
  initialFolderKey?: string;
  worktree?: { readonly projectKey: string; readonly worktreeId: string };
  // what the chat's ended core published (a desktop engine restart), in place of the folder's defaults
  permissions?: ChatPermissions;
  // a new design chat (PD-50): the source's folder and settings, never its permissions
  design?: DesignSeed;
}

export class PanelManager {
  private panels: Map<string, HostInstance> = new Map();
  private hostCounter = 0;
  private lastActivePanelId: string | null = null;
  private readonly allClosedListeners: Set<() => void> = new Set();
  private readonly resourceRoot: string;
  private readonly platform: PlatformWithWorktrees;
  private readonly languagePreference: PanelManagerConfig["languagePreference"];
  private readonly createSessionForPanel: PanelManagerConfig["createSessionForPanel"];
  private readonly handleWebviewMessage: PanelManagerConfig["handleWebviewMessage"];
  private readonly joinViewOf: PanelManagerConfig["joinView"];
  /** The panel posts waiting while a view joins its host, each with the session whose live events it may hold. */
  private readonly joins = new Map<PanelHost, Join>();
  /** Per panel host, the join that runs last: a join waits for the one before it, so one view at a time takes the replay. */
  private readonly joinQueues = new Map<PanelHost, Promise<void>>();
  private readonly sendCurrentSettings: PanelManagerConfig["sendCurrentSettings"];
  private readonly getStoredSessions: PanelManagerConfig["getStoredSessions"];
  private readonly initPanelModel: PanelManagerConfig["initPanelModel"];
  private readonly newChatModel: PanelManagerConfig["newChatModel"];
  private readonly cleanupPanelModel: PanelManagerConfig["cleanupPanelModel"];
  private readonly cleanupPanelThinking: PanelManagerConfig["cleanupPanelThinking"];
  private readonly sendThinkingForPanel: PanelManagerConfig["sendThinkingForPanel"];
  private readonly getInitialMessages: PanelManagerConfig["getInitialMessages"];
  private readonly onActivePanelChanged: PanelManagerConfig["onActivePanelChanged"];
  private readonly inheritSettingsFromPanel: PanelManagerConfig["inheritSettingsFromPanel"];
  private readonly loadHistory: PanelManagerConfig["loadHistory"];
  private readonly folderRegistry: WorkspaceFolderRegistry;
  private readonly sendFolderState: PanelManagerConfig["sendFolderState"];
  private readonly releaseFolder: PanelManagerConfig["releaseFolder"];
  private readonly describeSkill: PanelManagerConfig["describeSkill"];
  private readonly messageGates = new Map<string, MessageGate>();
  // Called when a panel's first `ready` was handled.
  private readonly chatsChangedListeners = new Set<() => void>();
  /** Per-panel tail of folder work, so switches and removals on one panel never interleave. */
  private readonly folderChains = new Map<string, Promise<unknown>>();
  private readonly folderChangeSubscription: Disposable;
  /** Session disposals still running; `dispose()` awaits them, so a panel closed first still releases its lease before exit. */
  private readonly closingSessions = new Set<Promise<void>>();
  /** One entry per panel being opened or set up, removed as it settles; a host prompt waits for these before opening a panel. */
  private readonly opening = new Set<Promise<void>>();
  /** Each host's setup, made by whenSetUp or initializeHost, whichever asks first, so a host asked about while core creates it waits too. */
  private readonly setUps = new WeakMap<PanelHost, HostSetUp>();
  private readonly activity = new PanelActivity();
  /** Per panel, at most one settings view per device (`AttachedView.clientId`). */
  private readonly attachments = new Map<string, Map<string | undefined, AttachedView>>();
  private readonly attachmentListeners = new Set<(panelId: string) => void>();
  private readonly restoreRetryListeners = new Set<(panelId: string) => void>();
  private readonly permissionsListeners = new Set<(panelId: string) => void>();
  private readonly setupListeners = new Set<(panelId: string) => void>();
  private readonly clearedListeners = new Set<(panelId: string, replacedSessionId: string) => void>();
  private readonly draftAttachmentListeners = new Set<(panelId: string) => void>();
  private readonly attachmentRestores = new WeakMap<HostInstance, Promise<void>>();
  private readonly panelSettings: PanelManagerConfig["panelSettings"];
  private readonly activeModel: PanelManagerConfig["activeModel"];
  private readonly setPanelEffort: PanelManagerConfig["setPanelEffort"];
  /** Opt-ins, held first prompts, hand-offs and owned working folders (slice 12a). */
  readonly worktrees: PanelWorktrees;

  constructor(config: PanelManagerConfig) {
    this.platform = config.platform;
    this.languagePreference = config.languagePreference;
    this.resourceRoot = config.platform.paths.resourceRoot;
    this.createSessionForPanel = config.createSessionForPanel;
    this.handleWebviewMessage = async (message, panelId, view, viewKey) => {
      await config.handleWebviewMessage(message, panelId, view, viewKey);
      if (SETUP_MESSAGE_TYPES.has(message.type)) this.setupChanged(panelId);
    };
    this.panelSettings = config.panelSettings;
    this.activeModel = config.activeModel;
    this.setPanelEffort = config.setPanelEffort;
    this.joinViewOf = config.joinView;
    this.sendCurrentSettings = config.sendCurrentSettings;
    this.getStoredSessions = config.getStoredSessions;
    this.initPanelModel = config.initPanelModel;
    this.newChatModel = config.newChatModel;
    this.cleanupPanelModel = config.cleanupPanelModel;
    this.cleanupPanelThinking = config.cleanupPanelThinking;
    this.sendThinkingForPanel = config.sendThinkingForPanel;
    this.getInitialMessages = config.getInitialMessages;
    this.onActivePanelChanged = config.onActivePanelChanged;
    this.inheritSettingsFromPanel = config.inheritSettingsFromPanel;
    this.loadHistory = config.loadHistory;
    this.folderRegistry = config.folderRegistry;
    this.sendFolderState = config.sendFolderState;
    this.releaseFolder = config.releaseFolder;
    this.describeSkill = config.describeSkill;
    this.worktrees = new PanelWorktrees({
      platform: this.platform,
      folderRegistry: this.folderRegistry,
      panels: () => this.panels,
      moveTo: (panelId, to, afterSwitch) => this.switchPanelFolder(panelId, to, "chatMove", afterSwitch),
      post: (panelId, message) => {
        const instance = this.panels.get(panelId);
        if (instance) this.postMessage(instance.host, message);
      },
      dispatch: (panelId, message) => this.handleWebviewMessage(message, panelId),
      resumeInto: (instance, sessionId, beforeOpen) => this.resumeInto(instance, sessionId, beforeOpen),
      releaseFolder: (key) => this.releaseFolder(key),
      sessionsClosed: async () => {
        await Promise.all([...this.closingSessions]);
      },
      storedSessionsOf: config.storedSessionsOf,
      completeStoredSessionsOf: config.completeStoredSessionsOf,
    });
    this.folderChangeSubscription = this.folderRegistry.onDidChange((change) => {
      this.onFoldersChanged(change).catch((err) => log("[PanelManager] workspace folder change failed: %O", err));
    });
    // Activity reports every bind and stored session change; the retry's own open clears it once it settled.
    this.activity.onActivity((panelId) => this.dropRestoreRetry(panelId));
  }

  /** A pending restore retry stands for the panel only while it holds no conversation of its own. */
  private dropRestoreRetry(panelId: string): void {
    const instance = this.panels.get(panelId);
    if (instance?.restoreRetry === undefined) return;
    const { session, restoreRetry } = instance;
    if (!session.hasConversation() || session.holdsSession(restoreRetry)) return;
    delete instance.restoreRetry;
    this.restoreRetryChanged(panelId);
  }

  getPanels(): Map<string, HostInstance> {
    return this.panels;
  }

  /** Mentions a file in a loaded chat's composer under the one mention rule (mention-resolver.ts); false when refused. */
  async mentionFile(panelId: string, target: MentionTarget): Promise<boolean> {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error('The chat is not loaded');
    // A design chat's preview tab names a file of its own design folder, which lies outside the chat's working folder (PD-9).
    const designFolder = instance.session.design.role()?.folder;
    const inDesign = designFolder !== undefined && 'path' in target && isFileBelow(designFolder, target.path);
    return mentionInChat(
      { folders: this.folderRegistry, confinement: this.platform.confinement, trust: this.platform.trust, notifications: this.platform.notifications, post: (message) => this.postMessage(instance.host, message) },
      target,
      inDesign ? designFolder : instance.folder.fsPath,
    );
  }

  /**
   * Adds terminal output, a commit or CI to a loaded chat's composer as a pending attachment; the host has already capped and
   * escaped it, and the composer redacts it. False when refused.
   */
  addTerminalAttachment(panelId: string, attachment: ChatAttachmentInput): boolean {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error('The chat is not loaded');
    if (instance.terminalAttachments.add(attachment)) return true;
    const limit = { number: MAX_PENDING_TERMINAL_ATTACHMENT_CHARS };
    void this.platform.notifications.warn(attachment.kind === 'commit'
      ? l('Not added to the chat: with this commit its attachments would pass {0} characters. Send or remove an attachment first.', limit)
      : attachment.kind === 'ci'
        ? l('Not added to the chat: with this CI its attachments would pass {0} characters. Send or remove an attachment first.', limit)
        : l('Not added to the chat: its attached terminal output would pass {0} characters. Send or remove an attachment first.', limit));
    return false;
  }

  /** Adds an artifact to a loaded chat's composer; one attached there already is told to the chat. */
  addArtifactAttachment(panelId: string, attachment: ArtifactAttachmentInput): void {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error('The chat is not loaded');
    const notice = artifactAttachNotice(instance.terminalAttachments.addArtifact(attachment, true), attachment.title);
    if (notice) this.postMessage(instance.host, { type: "notification", message: notice, notificationType: "info" });
  }

  /** Puts text in a loaded chat's composer after its draft, which it never replaces; nothing is sent. */
  async appendToComposer(panelId: string, text: string): Promise<void> {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error("The chat is not loaded");
    await instance.webviewReady;
    // The ready gate also settles when the panel closes, which leaves no composer to write into.
    if (this.panels.get(panelId) !== instance) return;
    this.postMessage(instance.host, { type: "composerAppend", text });
  }

  /** Fires once each time a panel's session is bound, then on every change of its activity or stored session id. */
  onActivity(listener: PanelActivityListener): Disposable {
    return this.activity.onActivity(listener);
  }

  onTurnSettled(listener: PanelTurnSettledListener): Disposable {
    return this.activity.onTurnSettled(listener);
  }

  /** What each panel's chat changed (D60), on every recompute; only a host with HostCapabilities.chatReview reports it. */
  onChatChanges(listener: PanelChatChangesListener): Disposable {
    return this.activity.onChatChanges(listener);
  }

  /** A subscription usage window crossed 80% or 95%; process-wide, not tied to a panel. */
  onUsageThreshold(listener: UsageThresholdListener): Disposable {
    return this.activity.onUsageThreshold(listener);
  }

  /** Reports a crossing the runtime's `UsageMonitor` raised to every `onUsageThreshold` listener. */
  usageThresholdCrossed(crossing: UsageThresholdCrossing): void {
    this.activity.usageThresholdCrossed(crossing);
  }

  /** The stored session whose file the panel is on or is about to open; undefined while none exists. */
  sessionIdOf(panelId: string): string | undefined {
    return this.panels.get(panelId)?.session.storedSessionId ?? undefined;
  }

  hasConversation(panelId: string): boolean {
    return this.panels.get(panelId)?.session.hasConversation() ?? false;
  }

  /** A restore its lease refused scheduled its retry, or ran it (`HostInstance.restoreRetry`). */
  onRestoreRetry(listener: (panelId: string) => void): Disposable {
    this.restoreRetryListeners.add(listener);
    return { dispose: (): void => { this.restoreRetryListeners.delete(listener); } };
  }

  restoreRetryChanged(panelId: string): void {
    for (const listener of [...this.restoreRetryListeners]) listener(panelId);
  }

  /** A panel's permission mode or YOLO changed (`PermissionHandler.getPermissions`). */
  onPermissionsChanged(listener: (panelId: string) => void): Disposable {
    this.permissionsListeners.add(listener);
    return { dispose: (): void => { this.permissionsListeners.delete(listener); } };
  }

  onAllPanelsClosed(callback: () => void): Disposable {
    this.allClosedListeners.add(callback);
    return { dispose: (): void => { this.allClosedListeners.delete(callback); } };
  }

  /** Opens a chat panel on the default folder; resolves its panel id. */
  show(): Promise<string> {
    return this.trackOpening(this.openDefaultPanel());
  }

  private async openDefaultPanel(): Promise<string> {
    const host = await this.platform.window.createPanelInOwnColumn({
      kind: "chat",
      title: "Damocles",
      localResourceRoots: this.getLocalResourceRoots(),
    });
    this.showChatPage(host);
    host.setIcon(path.join(this.resourceRoot, "resources", "icon.png"));

    return this.initializeHost(host);
  }

  /**
   * The chat panel a host prompt renders in: the last active one, else any open one, else one still being opened,
   * else a new one on the default folder. Resolves once its webview is ready; undefined when it closed or the
   * signal aborted first.
   */
  async promptTarget(signal: AbortSignal | undefined): Promise<PromptTarget | undefined> {
    const clientId = this.platform.remote?.clients.acting();
    const panelId = await this.promptPanelId(signal);
    if (panelId === undefined) return undefined;
    const instance = this.panels.get(panelId);
    if (!instance) return undefined;
    if (instance.webviewReady) await settledOrAborted(instance.webviewReady, signal);
    if (signal?.aborted || this.panels.get(panelId) !== instance) return undefined;
    return { panelId, host: instance.host, ...(clientId !== undefined ? { clientId } : {}) };
  }

  // A panel registers only once its session exists, well after its webview shows, so one still opening is waited for.
  private async promptPanelId(signal: AbortSignal | undefined): Promise<string | undefined> {
    for (;;) {
      const open = this.lastActivePanelId ?? this.findFallbackActivePanelId() ?? this.panels.keys().next().value;
      if (open !== undefined) return open;
      if (this.opening.size === 0) return this.show();
      await settledOrAborted(Promise.race(this.opening), signal);
      if (signal?.aborted) return undefined;
    }
  }

  private trackOpening(work: Promise<string>): Promise<string> {
    const settled: Promise<void> = work.then(() => undefined, () => undefined).then(() => {
      this.opening.delete(settled);
    });
    this.opening.add(settled);
    return work;
  }

  async showForked(args: ForkSpawnArgs): Promise<HostInstance | null> {
    const forkContext: ForkContext = {
      sourceSdkSessionId: args.sourceSdkSessionId,
      forkAtUuid: args.forkAtUuid,
      consumed: false,
      ...(args.piBranchedSessionId ? { piBranchedSessionId: args.piBranchedSessionId } : {}),
    };

    const sourceColumn = this.panels.get(args.sourcePanelId)?.host.column;

    const host = this.platform.window.createPanel({
      kind: "chat",
      title: "Damocles",
      localResourceRoots: this.getLocalResourceRoots(),
      ...(sourceColumn !== undefined ? { column: sourceColumn } : {}),
    });
    this.showChatPage(host);
    host.setIcon(path.join(this.resourceRoot, "resources", "icon.png"));

    const newPanelId = await this.initializeHost(host, {
      forkContext,
      sourcePanelId: args.sourcePanelId,
    });

    // Detached on purpose: the source rewind awaits showForked, so it must not block on the new panel's
    // webview mounting (replayForkedHistory awaits that internally).
    void this.replayForkedHistory(host, newPanelId, args);

    return this.panels.get(newPanelId) ?? null;
  }

  /**
   * Replay a forked panel's branched transcript (and prefill) once its webview has mounted — gated on
   * `webviewReady` so the extension-initiated push isn't dropped before the webview's listener exists.
   * The gate settles on dispose, so a panel closed before mount just makes this bail.
   */
  private async replayForkedHistory(host: PanelHost, panelId: string, args: ForkSpawnArgs): Promise<void> {
    await this.panels.get(panelId)?.webviewReady;
    const instance = this.panels.get(panelId);
    if (!instance) return; // closed before it mounted

    try {
      // A first-message fork has no branched session (fresh panel + prefill only).
      if (args.piBranchedSessionId) await this.loadHistory(instance.folder.fsPath, args.piBranchedSessionId, host, instance.session);
    } catch (err) {
      // A newer replay took the panel before this one read the file.
      if (!(err instanceof Error && err.name === "AbortError")) {
        log("[PanelManager.replayForkedHistory] history replay failed: %O", err);
        this.postMessage(host, {
          type: "rewindError",
          message: l("Failed to replay forked history: {0}", errorTextOf(err)),
        });
      }
    }

    if (args.promptContent && args.promptContent.length > 0) {
      this.postMessage(host, { type: "prefillInput", text: args.promptContent });
    }
  }

  /**
   * Opens a design chat beside its parent (PD-1, PD-50): the parent's working folder, its chat worktree included, its model
   * and thinking level, not its permissions. Resolves the new chat's session id once its session started.
   */
  async showDesign(args: { readonly sourcePanelId: string; readonly seed: DesignSeed }): Promise<string> {
    const source = this.panels.get(args.sourcePanelId);
    if (!source) throw new Error("The main chat is not loaded");
    const live = source.session.worktree.inLiveWorktree();
    const host = this.platform.window.createPanel({
      kind: "chat",
      // the name its seed gives the session, which a host listing chats shows until the stored chat is listed
      title: designChatName(args.seed.title),
      localResourceRoots: this.getLocalResourceRoots(),
      parent: source.host,
      ...(source.host.column !== undefined ? { column: source.host.column } : {}),
    });
    this.showChatPage(host);
    host.setIcon(path.join(this.resourceRoot, "resources", "icon.png"));
    const panelId = await this.trackOpening(this.initializeHost(host, {
      sourcePanelId: args.sourcePanelId,
      design: args.seed,
      ...(live && source.folder.ownerKey !== undefined ? { worktree: { projectKey: source.folder.ownerKey, worktreeId: live.id } } : {}),
    }));
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error("The design chat closed before it started");
    await instance.session.initializeEarly();
    const sessionId = instance.session.currentSessionId;
    if (sessionId === null) throw new Error("The design chat did not start");
    return sessionId;
  }

  /** Publishes each design chat's state again, whose header names its main chat by that chat's current stored title. */
  republishDesignChats(): void {
    for (const instance of this.panels.values()) if (instance.session.design.isDesignChat()) instance.session.publishDesignState();
  }

  /**
   * Shows the chat holding stored session `sessionId`: the panel that holds it, else a new panel resumed onto it, as the session
   * list would. `elsewhere` when another process holds it, which this one cannot show; `notShown` when its panel could not be
   * shown on the device that asked; `missing` when its file is gone from `cwd`.
   */
  async showSession(sessionId: string, cwd: string): Promise<SessionShown> {
    const holder = [...this.panels.values()].find((instance) => instance.session.holdsSession(sessionId));
    if (holder) return (await holder.host.reveal()) === false ? "notShown" : "shown";
    if (sessionLeaseBlocker(sessionId)?.kind === "other-process") return "elsewhere";
    if ((await resolvePiSessionFile(cwd, sessionId)) === null) return "missing";
    return (await this.openStored(sessionId)) === undefined ? "notShown" : "shown";
  }

  /**
   * An editor tab's Open preview on `filePath`, a design's screen: its preview tab opens in the design's current design chat,
   * shown first, when a panel holds it, else through a panel holding the design's main chat (PD-33). A chat a rewind took the
   * design from (D70) is never the one. The refusal names why it did not open.
   */
  async previewDesignScreen(filePath: string): Promise<DesignPreviewOpening> {
    const screen = designScreenOf(filePath);
    const name = path.basename(filePath);
    if (!screen) return { refused: l("{0} is not a screen of a design.", name) };
    const instances = [...this.panels.values()];
    const designChat = instances.find(({ session }) => session.design.role()?.designId === screen.designId && session.design.standing().kind === "current");
    const owner = designChat ?? instances.find(({ session }) => session.design.ownLinkOf(screen.designId) !== undefined);
    if (!owner) return { refused: l("Open the design chat of {0} to preview it.", name) };
    try {
      if ((await designChat?.host.reveal()) === false) return { refused: l("The design chat could not be shown on this device, so {0} did not open.", name) };
      return await owner.session.design.openPreview(screen.designId, screen.relPath);
    } catch (err) {
      log("[PanelManager] previewing %s failed: %O", filePath, err);
      return { refused: l("Could not preview {0}: {1}", name, errorTextOf(err)) };
    }
  }

  /**
   * Opens closed stored session `sessionId` in a new panel, through the session list's resume. Undefined when the panel closed
   * before its webview was ready, as a daemon's cancelled create of a device that stayed away disposes it.
   */
  async openStored(sessionId: string, folderKey?: string): Promise<string | undefined> {
    const panelId = await this.trackOpening(this.openPanelOn(folderKey));
    const instance = this.panels.get(panelId);
    // Posts before the webview's first `ready` are dropped, so the resume waits for it.
    await instance?.webviewReady;
    if (!instance || this.panels.get(panelId) !== instance) return undefined;
    await this.handleWebviewMessage({ type: "resumeSession", sessionId }, panelId);
    return panelId;
  }

  private async openPanelOn(folderKey: string | undefined): Promise<string> {
    const host = await this.platform.window.createPanelInOwnColumn({
      kind: "chat",
      title: "Damocles",
      localResourceRoots: this.getLocalResourceRoots(),
    });
    this.showChatPage(host);
    host.setIcon(path.join(this.resourceRoot, "resources", "icon.png"));
    return this.initializeHost(host, folderKey !== undefined ? { initialFolderKey: folderKey } : undefined);
  }

  async restorePanel(host: PanelHost, workspaceFolderKey: string | undefined, permissions?: ChatPermissions): Promise<void> {
    this.showChatPage(host);
    try {
      await this.initializeHost(host, {
        ...(workspaceFolderKey !== undefined ? { initialFolderKey: workspaceFolderKey } : {}),
        ...(permissions ? { permissions } : {}),
      });
    } catch (err) {
      log(`[PanelManager] Failed to restore panel: ${err}`);
      this.showErrorPage(host);
    }
  }

  /**
   * Opens a new chat on `host` bound to the live chat worktree `worktreeId` of the open project `projectKey`; its first
   * session starts in the working folder, with `permissions` in place of the folder's defaults when given. Resolves the panel
   * id; rejects, with no panel left registered, when the worktree is refused or the session cannot start.
   */
  async startInWorktree(host: PanelHost, projectKey: string, worktreeId: string, permissions?: ChatPermissions): Promise<string> {
    this.showChatPage(host);
    return this.initializeHost(host, { worktree: { projectKey, worktreeId }, ...(permissions ? { permissions } : {}) });
  }

  initializeHost(
    host: PanelHost,
    options?: HostSetUpOptions,
  ): Promise<string> {
    const setUp = this.trackOpening(this.setUpHost(host, options));
    this.setUpOf(host).start(setUp);
    return setUp;
  }

  /** Settles, never rejecting, once core finished setting the host up, registered or not; ask only for a host core sets up. */
  whenSetUp(host: PanelHost): Promise<void> {
    return this.setUpOf(host).settled;
  }

  /** Settles once the panel's first `ready` was handled, which restores its stored conversation and starts its session, or once it closed. */
  whenReadied(panelId: string): Promise<void> {
    return this.messageGates.get(panelId)?.readied ?? Promise.resolve();
  }

  /** The chats a browser page names by their webview's `ready.panelToken`, which a page restored after a window reload reopens into. */
  browserChatOwners(): BrowserChatOwners {
    return {
      tokenOf: (chat) => {
        for (const instance of this.panels.values()) if (instance.host === chat) return instance.panelToken ?? undefined;
        return undefined;
      },
      readiedChat: (token) => {
        for (const [panelId, instance] of this.panels) {
          if (instance.panelToken === token && this.messageGates.get(panelId)?.firstReadyHandled === true) return instance.host;
        }
        return undefined;
      },
      onDidChange: (listener) => {
        this.chatsChangedListeners.add(listener);
        return { dispose: (): void => { this.chatsChangedListeners.delete(listener); } };
      },
    };
  }

  private chatsChanged(): void {
    for (const listener of [...this.chatsChangedListeners]) listener();
  }

  private dropGate(panelId: string): void {
    this.messageGates.delete(panelId);
  }

  private setUpOf(host: PanelHost): HostSetUp {
    let entry = this.setUps.get(host);
    if (!entry) {
      let start!: (setUp: Promise<unknown>) => void;
      const settled = new Promise<void>((resolve) => {
        start = (setUp) => resolve(setUp.then(() => undefined, () => undefined));
      });
      entry = { settled, start };
      this.setUps.set(host, entry);
    }
    return entry;
  }

  private async setUpHost(
    host: PanelHost,
    options?: HostSetUpOptions,
  ): Promise<string> {
    const panelId = `host-${++this.hostCounter}`;
    const disposables: Disposable[] = [];

    let signalReadied!: () => void;
    const readied = new Promise<void>((resolve) => { signalReadied = resolve; });
    const gate: MessageGate = { open: false, readying: false, readied, signalReadied, firstReadyHandled: false, queue: [] };
    this.messageGates.set(panelId, gate);

    // Resolves when the webview posts its first `ready` message (mounted + listener live). VS Code drops
    // extension→webview posts sent before that, so only extension-INITIATED pushes (the fork replay) await
    // this gate; every other push is already triggered BY the webview's own `ready`.
    let signalWebviewReady!: () => void;
    const webviewReady = new Promise<void>((resolve) => { signalWebviewReady = resolve; });
    // Settle via the disposables list so BOTH teardown paths (onDidDispose and dispose()) release a
    // detached replay still awaiting a webview that never mounted.
    disposables.push({ dispose: () => signalWebviewReady() }, { dispose: () => signalReadied() });

    disposables.push(
      host.onMessage((received, viewKey) => {
        const message = received as WebviewToExtensionMessage;
        if (message.type === "ready") {
          signalWebviewReady();
          htmlToReadySpans.get(host)?.end();
          htmlToReadySpans.delete(host);
        }
        gate.queue.push({ message, ...(viewKey !== undefined ? { viewKey } : {}), within: arrivalContext() });
        this.drainGate(panelId, gate);
      }),
    );

    // Subscribed before the first await: a host does not call a dispose listener added after it closed.
    let closed = false;
    disposables.push(
      host.onDispose(() => {
        closed = true;
        const instance = this.panels.get(panelId);
        if (!instance) return;
        this.detachPanelViews(panelId);
        this.releasePanel(panelId, instance);
        this.worktrees.panelClosed(panelId);
        this.panels.delete(panelId);
        this.dropGate(panelId);
        this.folderChains.delete(panelId);
        if (this.lastActivePanelId === panelId) {
          this.setLastActivePanel(this.findFallbackActivePanelId());
        }
        if (this.panels.size === 0) {
          for (const cb of this.allClosedListeners) {
            try {
              cb();
            } catch (err) {
              log("[PanelManager] allClosed listener error:", err);
            }
          }
        }
      }),
    );

    const source = options?.sourcePanelId ? this.panels.get(options.sourcePanelId) : undefined;
    // A fork continues its source's conversation, whose session file lives under the source's folder. A new chat in a worktree
    // is bound before its session exists, so no session ever starts in the project folder for it. A chat restored in a working
    // folder no chat holds yet starts in that worktree's project.
    let folder: FolderTarget;
    try {
      const initialKey = options?.initialFolderKey;
      folder = options?.worktree
        ? this.worktrees.bindNewPanel(panelId, options.worktree.projectKey, options.worktree.worktreeId)
        : source?.folder
          ?? (initialKey !== undefined ? this.folderRegistry.resolve(initialKey) ?? this.worktrees.projectOfWorkingFolder(initialKey) : undefined)
          ?? this.folderRegistry.defaultTarget();
      if (!options?.worktree && options?.sourcePanelId !== undefined && source?.folder.ownerKey !== undefined) this.worktrees.holdAsSource(panelId, options.sourcePanelId);
    } catch (err) {
      disposables.forEach((d) => d.dispose());
      this.dropGate(panelId);
      throw err;
    }

    // the panel's current folder, as a switch or a worktree hand-off moves it
    const describeSkill = (name: string) => this.describeSkill(name, this.panels.get(panelId)?.folder ?? folder);
    const permissionHandler = new PermissionHandler(this.platform, getPiCodingAgent, panelId, settingsFolderOf(folder), describeSkill);
    permissionHandler.setPostMessage((msg) => this.postMessage(host, msg));
    permissionHandler.setDevicePost((messageFor) => {
      if (!host.views || !host.viewHost) {
        const message = messageFor(undefined);
        if (message) this.postMessage(host, message);
        return;
      }
      for (const clientId of new Set(host.views().map((view) => view.clientId))) {
        const message = messageFor(clientId);
        if (message) this.postMessage(deviceHost(host, clientId), message);
      }
    });
    // Before the session is created, which takes its tool set from the mode. A design chat inherits no permissions (PD-50).
    const inherited = options?.design ? undefined : source?.permissionHandler.getPermissions() ?? options?.permissions;
    if (options?.design) permissionHandler.setPermissionMode("default");
    let yoloRefused = false;
    if (inherited) {
      permissionHandler.setPermissionMode(inherited.permissionMode);
      yoloRefused = !permissionHandler.setDangerouslySkipPermissions(inherited.dangerouslySkipPermissions);
    }
    permissionHandler.setPermissionsListener(() => {
      for (const listener of [...this.permissionsListeners]) listener(panelId);
    });

    permissionHandler.setWorkspacePath(folder.projectScope ? folder.fsPath : null);
    permissionHandler.setCwd(folder.fsPath);

    const ideContextManager = new IdeContextManager(this.platform.editor, (context, clientId) => {
      // a daemon's core: that device's editor, so that device's views alone
      this.postMessage(clientId === undefined ? host : deviceHost(host, clientId), { type: "ideContextUpdate", context });
    }, (filePath) => {
      // AD12's wrong-copy guard: a worktree chat takes IDE context only from files in its working folder.
      const current = this.panels.get(panelId)?.folder ?? folder;
      return current.ownerKey === undefined || folderContains(current.fsPath, filePath);
    });
    const terminalAttachments = new TerminalAttachmentManager((attachments, added, refused) => {
      this.postMessage(host, { type: "terminalAttachmentsUpdate", attachments, ...(added ? { focusComposer: true as const } : {}), ...(refused.length > 0 ? { refused } : {}) });
      for (const listener of [...this.draftAttachmentListeners]) listener(panelId);
    });

    this.initPanelModel(panelId);

    if (options?.sourcePanelId) {
      this.inheritSettingsFromPanel(options.sourcePanelId, panelId);
    }

    for (const msg of this.getInitialMessages(folder)) {
      this.postMessage(host, msg);
    }

    let session: ChatSession;
    try {
      session = await this.createSessionForPanel(host, permissionHandler, panelId, folder, options?.forkContext, options?.design);
    } catch (err) {
      // Nothing registered the panel yet, so its worktree hold and what it set up go here.
      this.worktrees.panelClosed(panelId);
      ideContextManager.dispose();
      disposables.forEach((d) => d.dispose());
      void permissionHandler.dispose().catch((disposeErr: unknown) => log("[PanelManager] permission handler dispose failed: %O", disposeErr));
      this.cleanupPanelModel(panelId);
      this.dropGate(panelId);
      throw err;
    }

    const instance: HostInstance = {
      host,
      session,
      folder,
      panelToken: null,
      permissionHandler,
      ideContextManager,
      terminalAttachments,
      disposables,
      webviewReady,
      ...(options?.forkContext ? { forkContext: options.forkContext } : {}),
      ...(options?.permissions ? { permissionsHandedBack: true } : {}),
    };
    if (closed) {
      // The host closed while the session was being created, before the panel was registered.
      this.releasePanel(panelId, instance);
      this.worktrees.panelClosed(panelId);
      this.dropGate(panelId);
      if (options?.worktree) throw new Error("The chat closed before its session started");
      return panelId;
    }
    this.panels.set(panelId, instance);
    if (options?.worktree) this.worktrees.markUsed(options.worktree.worktreeId);
    this.bindSessionCallbacks(panelId, instance);
    this.applyFolderTitle(instance);
    // a handed YOLO the host's policy refused shows as a refused toggle does, once the page listens
    if (yoloRefused) {
      void webviewReady.then(() => {
        if (this.panels.get(panelId) === instance) this.postMessage(host, { type: "permissionModeRefused", mode: "dangerouslySkipPermissions", reason: "remote-host" });
      });
    }

    if (host.active) {
      this.setLastActivePanel(panelId);
    }

    disposables.push(
      onViewStateChange(host, () => host.active, () => {
        if (host.active) {
          this.setLastActivePanel(panelId);
        }
      }),
    );

    this.openGate(panelId);

    // The folder may have left the workspace while the session was being created, after its removal
    // released it; anything this panel started there meanwhile has to be released again.
    if (!this.folderRegistry.current(folder)) {
      this.movePanelOffRemovedFolders(panelId, [folder])
        .then(async (moved) => {
          if (moved && !this.folderRegistry.resolve(folder.key) && !this.isTargeted(folder.key)) {
            await this.releaseFolder(folder.key);
          }
        })
        .catch((err) => log("[PanelManager] moving %s off a removed folder failed: %O", panelId, err));
    }

    disposables.push(
      onViewStateChange(host, () => host.visible, () => {
        if (host.visible) {
          this.postMessage(host, { type: "panelFocused" });
          this.getStoredSessions()
            .then(({ sessions, hasMore, nextOffset }) => {
              this.postMessage(host, {
                type: "storedSessions",
                sessions,
                hasMore,
                nextOffset,
                isFirstPage: true,
              });
            })
            .catch(() => {});
        }
      }),
    );

    disposables.push(
      this.platform.settings.onDidChange("damocles", (e) => {
        const current = this.panels.get(panelId);
        if (!current) return;
        const target = hostForChange(host, e);
        void this.sendCurrentSettings(target, permissionHandler, current.folder);
        if (
          e.affects("damocles.thinkingDisabled") ||
          e.affects("damocles.effortByModel")
        ) {
          this.sendThinkingForPanel(target, panelId, current.folder);
        }
      }),
      // A trust change changes whether the Workspace section can be written even when no setting changed.
      this.platform.trust.onDidChangeTrust(() => {
        const current = this.panels.get(panelId);
        if (current) void this.sendCurrentSettings(host, permissionHandler, current.folder);
      }),
    );

    return panelId;
  }

  onDidChangeWorktreeState(listener: (event: PanelWorktreeStateEvent) => void): Disposable {
    return this.worktrees.onDidChangeState(listener);
  }

  /** D30's opt-in for a new chat, from the New menu; nothing is created before its first send. */
  setWorktreeOptIn(panelId: string, optIn: WorktreeOptIn): Promise<void> {
    return this.worktrees.setOptIn(panelId, optIn);
  }

  /** D61's hand-off from the palette or the header button; core re-checks that the chat is idle. */
  chatMove(panelId: string, to: ChatPlace): Promise<void> {
    return this.worktrees.chatMove(panelId, to);
  }

  /**
   * D33: holds the worktree for a finish action, after its last question; dispose in finally. Undefined, holding nothing, when a
   * loaded chat working in it is busy now (D33). While held, its chats show `finishing` and core refuses their sends.
   */
  beginWorktreeFinish(worktreeId: string, action: WorktreeFinishAction): Disposable | undefined {
    return this.worktrees.beginFinish(worktreeId, action);
  }

  /** The Setup terminal's Restart of worktree `worktreeId` (D32). */
  retrySetup(worktreeId: string): Promise<void> {
    return this.worktrees.retrySetup(worktreeId);
  }

  /** The first prompt the chat holds for its worktree, for the host to keep as the chat's draft when it unloads or quits. */
  heldPrompt(panelId: string): UserContentBlock[] | undefined {
    return this.worktrees.heldPrompt(panelId);
  }

  /** What the host's stored draft keeps of the chat's attachments: the pending ones and those a restore refused. */
  draftAttachments(panelId: string): { readonly pending: ChatAttachmentInput[]; readonly refused: ChatAttachmentInput[] } | undefined {
    return this.panels.get(panelId)?.terminalAttachments.heldInputs();
  }

  /** Fires on every change of a chat's pending or refused attachments. */
  onAttachmentsChanged(listener: (panelId: string) => void): Disposable {
    this.draftAttachmentListeners.add(listener);
    return { dispose: (): void => { this.draftAttachmentListeners.delete(listener); } };
  }

  /**
   * Re-adds a restored draft's attachments, the refused ones after the pending ones, under the cap and redaction. An MCP
   * resource needs the server it was attached from, still running, and no deny rule over it, else it waits for Re-attach; an
   * artifact comes back with its title and version now, or is refused with its reason when the chat can no longer open it. Each
   * refusal is kept, up to MAX_RESTORED_REFUSALS. `replace`: a resume's conversation, whose draft takes the place of what the panel
   * held for the one before.
   */
  async restoreAttachments(panelId: string, pending: readonly ChatAttachmentInput[], refused: readonly ChatAttachmentInput[], replace = false): Promise<void> {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error("The chat is not loaded");
    // in the order main sent them, so a later replace always wins
    const restore = (this.attachmentRestores.get(instance) ?? Promise.resolve()).then(async () => {
      const entries = await this.restoringEntries(instance, [...pending, ...refused]);
      if (this.panels.get(panelId) === instance) instance.terminalAttachments.restoreDraft(entries, replace);
    });
    this.attachmentRestores.set(instance, restore.catch(() => undefined));
    return restore;
  }

  private async restoringEntries(instance: HostInstance, attachments: readonly ChatAttachmentInput[]): Promise<RestoringAttachment[]> {
    const rules = attachments.some((attachment) => attachment.kind === "mcpResource") ? await this.resourceRules(instance) : undefined;
    const entries: RestoringAttachment[] = [];
    for (const attachment of attachments) {
      if (attachment.kind === "mcpResource") {
        entries.push({ attachment, ...this.resourceRefusal(instance, rules!, attachment) });
        continue;
      }
      if (attachment.kind !== "artifact") {
        entries.push({ attachment });
        continue;
      }
      const now = await instance.session.artifacts.attachment(attachment.artifactId);
      entries.push(now ? { attachment: now } : { attachment, refused: { reason: l("The artifact {0} is gone, or this chat may not open it.", attachment.title), retry: null } });
    }
    return entries;
  }

  private async resourceRules(instance: HostInstance): Promise<McpResourceRuleFilter | LocalizedText> {
    try {
      return await instance.permissionHandler.mcpResourceRuleFilter(READ_MCP_RESOURCE);
    } catch (err) {
      if (!(err instanceof PermissionRulesUnreadable)) throw err;
      return err.text;
    }
  }

  // An MCP resource read at send needs the server it was attached from (the read refuses another) and no deny rule over it.
  private resourceRefusal(instance: HostInstance, rules: McpResourceRuleFilter | LocalizedText, attachment: McpResourceAttachmentInput): Pick<RestoringAttachment, "refused"> {
    if (instance.session.mcpUserResources()?.serverIdOf(attachment.server) !== attachment.serverId) return { refused: { retry: "reattach" } };
    if (!("resourceDenyRule" in rules)) return { refused: { reason: rules, retry: "reattach" } };
    const rule = rules.resourceDenyRule(attachment.server, attachment.uri);
    return rule === undefined ? {} : { refused: { reason: l("A deny rule covers this resource: {0}", rule), retry: "reattach" } };
  }

  /** At a host's quit or window close: the messages queued in the chat that no run will deliver, taken without a word to its page. */
  keepUndelivered(panelId: string): UserContentBlock[] {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error("The chat is not loaded");
    return instance.session.keepUndelivered();
  }

  /** Puts a draft the host kept back into the chat's composer, once its webview listens. */
  async restoreDraft(panelId: string, content: UserContentBlock[]): Promise<void> {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error("The chat is not loaded");
    await instance.webviewReady;
    // The ready gate also settles when the panel closes, which leaves nothing to restore into.
    if (this.panels.get(panelId) !== instance) return;
    this.postMessage(instance.host, { type: "promptReturned", content, reason: "heldPromptKept" });
  }

  /** A new chat's setup while it has no stored session and chose anything of its own; YOLO is never part of it. */
  setupOf(panelId: string): ChatSetup | undefined {
    const instance = this.panels.get(panelId);
    if (!instance || instance.session.storedSessionId !== null) return undefined;
    const worktreeOptIn = this.worktrees.optInOf(panelId);
    const setup: ChatSetup = { ...(worktreeOptIn ? { worktreeOptIn } : {}), ...this.panelSettings(panelId) };
    return isEmptySetup(setup) ? undefined : setup;
  }

  onSetupChanged(listener: (panelId: string) => void): Disposable {
    this.setupListeners.add(listener);
    return { dispose: (): void => { this.setupListeners.delete(listener); } };
  }

  /** The session committed a model or took another id, or a page handler changed what setupOf reads: the chat entry is published again. */
  setupChanged(panelId: string): void {
    for (const listener of [...this.setupListeners]) listener(panelId);
  }

  /** A clear replaced a loaded chat's stored conversation; `clear()` is the only teller, so a resume or a folder switch tells none. */
  onConversationCleared(listener: (panelId: string, replacedSessionId: string) => void): Disposable {
    this.clearedListeners.add(listener);
    return { dispose: (): void => { this.clearedListeners.delete(listener); } };
  }

  conversationCleared(panelId: string, replacedSessionId: string): void {
    if (!this.panels.has(panelId)) return;
    for (const listener of [...this.clearedListeners]) listener(panelId, replacedSessionId);
  }

  /**
   * Re-applies a parked or relaunched new chat's setup, while it still has no stored conversation, through the same checks a
   * user's choice passes: the opt-in, the page's own model handler, the effort and the page's own thinking handler. A refused
   * opt-in or effort is shown in the chat once its page is ready; the refusals are answered for the host's log.
   */
  async restoreSetup(panelId: string, setup: ChatSetup): Promise<SetupRefusal[]> {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error("The chat is not loaded");
    if (instance.session.storedSessionId !== null) return [];
    const refused: SetupRefusal[] = [];
    const refuse = (setting: SetupRefusal["setting"], err: unknown, notice: (reason: LocalizedText) => LocalizedText): void => {
      const reason = errorTextOf(err);
      refused.push({ setting, reason });
      void Promise.resolve(instance.webviewReady).then(() => {
        if (this.panels.get(panelId) !== instance) return;
        this.postMessage(instance.host, { type: "notification", notificationType: "warning", message: notice(reason) });
      });
    };
    if (setup.worktreeOptIn) {
      try {
        await this.worktrees.setOptIn(panelId, setup.worktreeOptIn);
      } catch (err) {
        refuse("worktreeOptIn", err, (reason) => l("The worktree choice of this chat was not restored: {0}. To choose again, open New chat options and turn on Run in a new worktree.", reason));
      }
    }
    if (setup.model !== undefined) await this.handleWebviewMessage({ type: "setActiveModel", model: setup.model }, panelId);
    if (setup.effort !== undefined) {
      try {
        this.setPanelEffort(panelId, setup.model ?? this.activeModel(panelId), setup.effort);
      } catch (err) {
        refuse("effort", err, (reason) => l("The effort of this chat was not restored: {0}.", reason));
      }
      this.sendThinkingForPanel(instance.host, panelId, instance.folder);
    }
    if (setup.thinkingDisabled !== undefined) await this.handleWebviewMessage({ type: "setPanelThinkingDisabled", disabled: setup.thinkingDisabled }, panelId);
    return refused;
  }

  /**
   * Gives an empty chat with no setup of its own the model, effort, thinking, mode and YOLO a new chat of its folder starts on;
   * false with nothing changed otherwise.
   */
  async takeNewChatDefaults(panelId: string): Promise<boolean> {
    const instance = this.panels.get(panelId);
    if (!instance) throw new Error("The chat is not loaded");
    const { session, permissionHandler } = instance;
    const unchosen = (): boolean => this.panels.get(panelId)?.session === session && session.storedSessionId === null && this.setupOf(panelId) === undefined;
    if (session.hasConversation() || !unchosen()) return false;
    const model = this.newChatModel();
    // claimed before the session publishes, so its publish carries the setup the chat ends with
    const taken = await session.takeNewChatModel(model, () => {
      if (!unchosen()) return false;
      this.cleanupPanelThinking(panelId);
      this.initPanelModel(panelId, model ?? "");
      const defaults = permissionHandler.folderDefaults(settingsFolderOf(instance.folder));
      permissionHandler.setPermissionMode(defaults.permissionMode);
      permissionHandler.setDangerouslySkipPermissions(defaults.dangerouslySkipPermissions);
      return true;
    });
    if (!taken || this.panels.get(panelId)?.session !== session) return false;
    await session.setPermissionMode(permissionHandler.getPermissionMode());
    await this.sendCurrentSettings(instance.host, permissionHandler, instance.folder);
    return true;
  }

  worktreeAction(panelId: string, action: WorktreeAction): Promise<void> {
    return this.worktrees.action(panelId, action);
  }

  /** Settles once no panel holds the folder and core released its per-folder services (rule 14). */
  whenFolderReleased(fsPath: string): Promise<void> {
    return this.worktrees.whenFolderReleased(fsPath);
  }

  /** Settles once the unused worktree a closed chat was creating or setting up for its held first prompt is discarded. */
  whenWorktreeDiscarded(panelId: string): Promise<void> {
    return this.worktrees.whenDiscarded(panelId);
  }

  // A hand-off's afterSwitch: the new session continues the stored conversation, as a resume does. `beforeOpen` gives the
  // session what its start must write first. False when it did not open, which the caller tells the user; a session that
  // has not started opens it in the start the folder switch runs after this.
  private async resumeInto(instance: HostInstance, sessionId: string, beforeOpen?: (session: ChatSession) => void): Promise<boolean> {
    const panelId = [...this.panels].find(([, candidate]) => candidate === instance)?.[0];
    if (panelId === undefined) return false;
    const refusal = claimStoredSession(this.platform.notifications, this.panels, { panelId, session: instance.session }, sessionId);
    if (refusal) return false;
    beforeOpen?.(instance.session);
    const outcome = await instance.session.openResumeTarget(sessionId);
    if (outcome.kind !== "switched" && outcome.kind !== "deferred") return false;
    this.postMessage(instance.host, { type: "resumeAccepted", sessionId, continued: true });
    let rewindableIds: string[] | null;
    try {
      rewindableIds = await this.loadHistory(instance.folder.fsPath, sessionId, instance.host, instance.session);
    } catch (err) {
      // A newer replay took the panel before this one read the file; the conversation is open, and that replay shows it.
      if (err instanceof Error && err.name === "AbortError") return true;
      throw err;
    }
    instance.session.seedCheckpoints(rewindableIds ?? []);
    this.postMessage(instance.host, { type: "sessionStarted", sessionId, stored: rewindableIds !== null });
    return true;
  }

  /** Dispose what the panel owns; the session's disposal is tracked until it settles, so `dispose()` awaits it. */
  private releasePanel(panelId: string, instance: HostInstance): void {
    this.disposeSession(instance.session).catch((err: unknown) => log("[PanelManager] session dispose failed: %O", err));
    instance.permissionHandler.dispose().catch((err: unknown) => log("[PanelManager] permission handler dispose failed: %O", err));
    instance.ideContextManager.dispose();
    instance.disposables.forEach((d) => d.dispose());
    this.cleanupPanelModel(panelId);
    this.cleanupPanelThinking(panelId);
  }

  private disposeSession(session: ChatSession): Promise<void> {
    this.activity.unbind(session);
    const disposed = session.dispose();
    const settled = disposed.then(() => undefined, () => undefined);
    this.closingSessions.add(settled);
    void settled.then(() => this.closingSessions.delete(settled));
    return disposed;
  }

  private openGate(panelId: string): void {
    const gate = this.messageGates.get(panelId);
    if (!gate) return;
    gate.open = true;
    this.drainGate(panelId, gate);
  }

  private drainGate(panelId: string, gate: MessageGate): void {
    while (gate.open && !gate.readying) {
      const next = gate.queue.shift();
      if (!next) return;
      const { message, view, viewKey, within } = next;
      if (view !== undefined && this.attachedView(panelId, view.clientId) !== view) continue;
      if (message.type !== "ready") {
        void within(() => this.handleWebviewMessage(message, panelId, view, viewKey));
        continue;
      }
      gate.readying = true;
      void within(() => this.handleWebviewMessage(message, panelId, undefined, viewKey)).finally(() => {
        gate.readying = false;
        gate.signalReadied();
        const first = !gate.firstReadyHandled;
        gate.firstReadyHandled = true;
        this.drainGate(panelId, gate);
        if (first) this.chatsChanged();
      });
    }
  }

  /** The plan-mode hook and the activity forwarding drive the session they were bound with, so both are re-bound whenever the session is replaced. */
  private bindSessionCallbacks(panelId: string, instance: HostInstance): void {
    const { session, host, permissionHandler } = instance;
    // A session that replaced another (a folder switch, a recovery) names the same panel in its lease owner records.
    session.setPanelToken(instance.panelToken);
    this.worktrees.bind(panelId, instance);
    // A design chat's mode is fixed at default (PD-25).
    permissionHandler.setModeFixed(() => session.design.role() !== undefined);
    permissionHandler.setDesignQuestionFolder(() => session.design.role()?.folder);
    permissionHandler.setOnPlanModeActivated(async () => {
      await session.setPermissionMode("plan");
      await this.sendCurrentSettings(host, permissionHandler, instance.folder);
    });
    this.activity.bind(panelId, session);
  }

  /** The folder of the last-focused panel, if that panel is still open. */
  getActivePanelFolder(): FolderTarget | undefined {
    return this.lastActivePanelId ? this.panels.get(this.lastActivePanelId)?.folder : undefined;
  }

  private setLastActivePanel(panelId: string | null): void {
    if (this.lastActivePanelId === panelId) return;
    this.lastActivePanelId = panelId;
    this.notifyActivePanelChanged();
  }

  private notifyActivePanelChanged(): void {
    try {
      this.onActivePanelChanged?.();
    } catch (err) {
      log("[PanelManager] active panel listener error: %O", err);
    }
  }

  private isTargeted(key: string): boolean {
    for (const [, instance] of this.panels) if (instance.folder.key === key) return true;
    return false;
  }

  applyFolderTitle(instance: HostInstance): void {
    instance.host.setFolderLabel(this.folderRegistry.isMultiRoot ? instance.folder.label : undefined);
  }

  postWorkspaceFolderState(panelId: string): void {
    const instance = this.panels.get(panelId);
    if (instance) this.postWorkspaceFolderUpdate(instance, false);
  }

  private postWorkspaceFolderUpdate(instance: HostInstance, switched: boolean): void {
    this.postMessage(instance.host, {
      type: "workspaceFolderUpdate",
      folders: this.folderRegistry.folderInfos(),
      panelFolderKey: instance.folder.key,
      defaultFolderKey: this.folderRegistry.defaultTarget().key,
      ...(switched ? { switched: true } : {}),
    });
  }

  /** Run `task` after every earlier folder task on the panel settles. */
  private enqueueFolderTask<T>(panelId: string, task: () => Promise<T>): Promise<T> {
    const run = (this.folderChains.get(panelId) ?? Promise.resolve()).then(task);
    // The chain only orders tasks; each caller still receives its own task's rejection through `run`.
    this.folderChains.set(panelId, run.then(() => undefined, () => undefined));
    return run;
  }

  /**
   * Move the panel to the open folder `to` with a fresh session: a key, or a target in its role (a working folder also open as
   * a project is one key in two roles). Resolves to the panel's instance once it targets `to`, or undefined when it is not
   * open, the user cancelled, the panel closed, or no session could be created there.
   * Callers continue with the returned instance: the session they held before is disposed. `afterSwitch`
   * runs once the panel targets `to`, before messages the webview sent meanwhile reach the new session.
   */
  switchPanelFolder(
    panelId: string,
    to: string | FolderTarget,
    reason: FolderSwitchReason,
    afterSwitch?: AfterFolderSwitch,
  ): Promise<HostInstance | undefined> {
    return this.enqueueFolderTask(panelId, () => this.runFolderSwitch(panelId, to, reason, afterSwitch));
  }

  private async runFolderSwitch(
    panelId: string,
    to: string | FolderTarget,
    reason: FolderSwitchReason,
    afterSwitch: AfterFolderSwitch | undefined,
  ): Promise<HostInstance | undefined> {
    const instance = this.panels.get(panelId);
    if (!instance) return undefined;
    const key = typeof to === "string" ? to : to.key;
    // The key comes from the webview, so only a folder that is open right now is accepted; a user switch only to a project,
    // never into a chat's working folder (AD12 Folders).
    const target = reason === "user"
      ? this.folderRegistry.targets().find((t) => t.key === key)
      : typeof to === "string" ? this.folderRegistry.resolve(to) : this.folderRegistry.current(to);
    if (!target) {
      log("[PanelManager] Ignoring a switch of %s to a folder key that is not open: %s", panelId, key);
      this.postWorkspaceFolderUpdate(instance, false);
      return undefined;
    }
    if (sameFolderRole(target, instance.folder)) {
      this.postWorkspaceFolderUpdate(instance, false);
      await afterSwitch?.(instance);
      return instance;
    }
    const movingSession = instance.session.storedSessionId;
    if (reason === "chatMove" && movingSession !== null && sessionLeaseBlocker(movingSession)) {
      this.postWorkspaceFolderUpdate(instance, false);
      return undefined;
    }
    if (reason === "user" && instance.session.hasConversation()) {
      const choice = await this.platform.notifications.warn(
        l("Switch this panel to {0}? This starts a new conversation. The current one stays in history.", target.label),
        [l("Start new conversation")],
        { modal: true },
      );
      if (this.panels.get(panelId) !== instance) return undefined;
      if (choice !== 0) {
        this.postWorkspaceFolderUpdate(instance, false);
        return undefined;
      }
    }
    return this.replaceSession(panelId, instance, target, reason, afterSwitch);
  }

  private async replaceSession(
    panelId: string,
    instance: HostInstance,
    target: FolderTarget,
    reason: FolderSwitchReason,
    afterSwitch?: AfterFolderSwitch,
  ): Promise<HostInstance | undefined> {
    const gate = this.messageGates.get(panelId);
    if (gate) gate.open = false;
    // Every await below can outlive the panel, and a closed panel's session is already disposed.
    const open = (): boolean => this.panels.get(panelId) === instance;
    try {
      // Read before dispose, which drops the live session id; a failed switch resumes this conversation.
      const previousSessionId = instance.session.hasConversation() ? instance.session.persistenceSessionId : null;
      // Disposed first: it aborts the turn, its subagents and its team, which all run in the old folder.
      await this.disposeSession(instance.session);
      let session: ChatSession;
      try {
        session = await this.createSessionForPanel(instance.host, instance.permissionHandler, panelId, target);
      } catch (err) {
        this.reportSessionFailure(panelId, instance, target, err);
        const recovered = open() ? await this.recoverSession(panelId, instance, previousSessionId) : undefined;
        if (recovered && open() && reason !== "restore") await recovered.initializeEarly();
        return undefined;
      }
      if (!open()) {
        await this.disposeSession(session);
        return undefined;
      }
      // A restore lands in a webview that has just loaded, so it has no conversation on screen to clear. A chatMove keeps the
      // conversation (resumed in afterSwitch), and the worktree state says where the chat now works.
      await this.adoptSession(panelId, instance, session, target, reason !== "restore" && reason !== "chatMove", reason);
      if (!open()) return undefined;
      await afterSwitch?.(instance);
      if (!open()) return undefined;
      // The `ready` handler starts a restored panel's session after posting its lists.
      if (reason !== "restore") await session.initializeEarly();
      return open() ? instance : undefined;
    } finally {
      this.openGate(panelId);
    }
  }

  /** Install `session` on `folder` as the panel's new conversation and re-push what depends on either. */
  private async adoptSession(
    panelId: string,
    instance: HostInstance,
    session: ChatSession,
    folder: FolderTarget,
    switched: boolean,
    reason?: FolderSwitchReason,
  ): Promise<void> {
    const moved = !sameFolderRole(folder, instance.folder);
    // An opt-in belongs to the folder it was made in; only the worktree moves keep it.
    if (moved && reason !== "chatMove") this.worktrees.folderChanged(panelId);
    if (moved && folder.ownerKey === undefined) this.worktrees.dropHold(panelId);
    instance.session = session;
    instance.folder = folder;
    // The editor's context was filtered against the folder the panel left (AD12's wrong-copy guard).
    if (moved) instance.ideContextManager.refresh();
    if (moved && this.lastActivePanelId === panelId) this.notifyActivePanelChanged();
    const { permissionHandler, host } = instance;
    permissionHandler.setWorkspacePath(folder.projectScope ? folder.fsPath : null);
    permissionHandler.setCwd(folder.fsPath);
    this.bindSessionCallbacks(panelId, instance);
    // A new conversation resets what clearing does; mode, model and reasoning stay. A chatMove continues the conversation, so the
    // chat keeps its YOLO too, and a restore moving a panel main handed permissions (permissionsHandedBack) keeps that YOLO.
    if (reason === "chatMove") permissionHandler.dropSessionApprovals();
    else if (reason !== "restore" || instance.permissionsHandedBack !== true) permissionHandler.resetForNewConversation(settingsFolderOf(folder));
    await this.sendCurrentSettings(host, permissionHandler, folder);
    this.applyFolderTitle(instance);
    this.postWorkspaceFolderUpdate(instance, switched);
    await this.sendFolderState(instance);
  }

  /** Logged and shown in the panel; the caller then treats the switch as not having happened. */
  private reportSessionFailure(panelId: string, instance: HostInstance, folder: FolderTarget, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    log("[PanelManager] Could not create a session for %s in %s: %s", panelId, folder.fsPath, detail);
    if (this.panels.get(panelId) !== instance) return;
    this.postMessage(instance.host, {
      type: "error",
      message: failureNotice(err, (detail) => l("Damocles could not start a chat in {0}: {1}", folder.label, detail)),
    });
  }

  /**
   * The old session is already disposed when a switch fails to create the new one, and the webview never
   * re-sends the folder it already shows. The panel resumes the conversation on screen, or starts fresh
   * and resets the webview when there is none it can resume. Resolves to the session it installed, if any.
   */
  private async recoverSession(panelId: string, instance: HostInstance, previousSessionId: string | null): Promise<ChatSession | undefined> {
    // A removed folder is already released, so a session there would build a runtime nobody releases.
    const folder = this.folderRegistry.current(instance.folder) ?? this.folderRegistry.defaultTarget();
    let session: ChatSession;
    try {
      session = await this.createSessionForPanel(instance.host, instance.permissionHandler, panelId, folder);
    } catch (err) {
      this.reportSessionFailure(panelId, instance, folder, err);
      if (this.panels.get(panelId) === instance) this.postWorkspaceFolderUpdate(instance, false);
      return undefined;
    }
    if (this.panels.get(panelId) !== instance) {
      await this.disposeSession(session);
      return undefined;
    }
    // The conversation's file is in its own folder's session dir, so it resumes only there.
    const resumed = previousSessionId !== null
      && sameFolderRole(folder, instance.folder)
      && claimStoredSession(this.platform.notifications, this.panels, { panelId, session }, previousSessionId) === undefined;
    if (!resumed) {
      await this.adoptSession(panelId, instance, session, folder, true);
      return session;
    }
    instance.session = session;
    this.bindSessionCallbacks(panelId, instance);
    // The old session unsubscribed before its turn aborted, so the webview never heard the turn end.
    this.postMessage(instance.host, { type: "sessionCancelled" });
    this.postMessage(instance.host, { type: "processing", isProcessing: false });
    this.postWorkspaceFolderUpdate(instance, false);
    return session;
  }

  private async onFoldersChanged(change: FolderChange): Promise<void> {
    if (change.removed.length > 0) {
      const moves = [...this.panels.keys()].map((panelId) => this.movePanelOffRemovedFolders(panelId, change.removed));
      for (const result of await Promise.allSettled(moves)) {
        if (result.status === "rejected") log("[PanelManager] moving a panel off a removed folder failed: %O", result.reason);
      }
      // A folder's services serve both of its roles, so they go only once neither is left.
      const gone = new Set(change.removed.map((t) => t.key).filter((key) => !this.folderRegistry.resolve(key)));
      const releases = [...gone].map((key) => this.releaseFolder(key));
      for (const result of await Promise.allSettled(releases)) {
        if (result.status === "rejected") log("[PanelManager] releasing a removed folder failed: %O", result.reason);
      }
    }
    for (const [panelId, instance] of this.panels) {
      // The registry rebuilds its targets on every change, and a rename keeps the key but not the label.
      const current = this.folderRegistry.current(instance.folder);
      if (current) {
        const relabelled = current.label !== instance.folder.label;
        instance.folder = current;
        if (relabelled && this.lastActivePanelId === panelId) this.notifyActivePanelChanged();
      }
      this.applyFolderTitle(instance);
      this.postWorkspaceFolderUpdate(instance, false);
    }
  }

  /** Queued behind any switch in flight, so the check sees the folder that switch landed on. */
  private movePanelOffRemovedFolders(panelId: string, removed: readonly FolderTarget[]): Promise<boolean> {
    return this.enqueueFolderTask(panelId, async () => {
      const instance = this.panels.get(panelId);
      if (!instance || !removed.some((target) => sameFolderRole(target, instance.folder))) return false;
      const from = instance.folder;
      const to = this.folderRegistry.defaultTarget();
      const moved = await this.replaceSession(panelId, instance, to, "folderRemoved");
      // The home target leaves the registry when the first folder opens, which the user did not remove.
      if (moved && from.projectScope) {
        void this.platform.notifications.warn(l(
          "The workspace folder {0} was removed, so a Damocles panel moved to {1} and started a new conversation. The previous one stays in history.",
          from.label,
          to.label,
        ));
      }
      return moved !== undefined;
    });
  }

  /** except: the views of a panel several views show that this post is not for. */
  postMessage(host: PanelHost, message: ExtensionToWebviewMessage, except?: readonly string[]): void {
    const join = this.joins.get(host);
    const held = join?.held?.posts;
    if (held) {
      // a newer partial replaces its stream's older one among the partials held last, which keeps every other message's order
      const key = partialStreamKey(message);
      for (let at = held.length - 1; key !== undefined && at >= 0 && held[at]!.message.type === "partial"; at--) {
        if (partialStreamKey(held[at]!.message) !== key) continue;
        held.splice(at, 1);
        break;
      }
      held.push({ message, ...(except !== undefined ? { except } : {}) });
      // the panel's other views take it live; only the joining one waits for its replay
      if (join.joining !== undefined && host.postMessageExcept) this.deliver(host, message, [...new Set([...(except ?? []), join.joining])]);
      return;
    }
    this.deliver(host, message, except);
  }

  // toSettingsView false: the attached settings view already has this message
  private deliver(host: PanelHost, message: ExtensionToWebviewMessage, except?: readonly string[], toSettingsView = true): void {
    try {
      void (except !== undefined && host.postMessageExcept ? host.postMessageExcept(message, except) : host.postMessage(message));
    } catch {
      // Host was disposed - will be cleaned up by onDidDispose handler
    }
    if (!toSettingsView || this.attachments.size === 0 || !SETTINGS_VIEW_MESSAGE_TYPES.has(message.type)) return;
    for (const view of this.viewsOfHost(host)) {
      // a post to one device's views is that device's own (its account state, a reply to it)
      if (view.clientId !== undefined && host.panelHost !== undefined && host.clientId !== view.clientId) continue;
      // a remote chat's User tab gets its own model list, which says how that chat's host reaches each model
      if (view.remoteChat !== undefined && message.type === "userModelsState") continue;
      // a scope tab lists only the keys its scope writes
      if (view.scope !== undefined && message.type === "settingsUpdate") view.post({ ...message, writableKeys: writableKeysOf(view.scope, readContributedConfiguration(this.resourceRoot)) });
      else view.post(message);
    }
  }

  /**
   * A view main made for this panel's host joins its chat (views.join): `viewKey` must be the panel's token. Resolves the
   * panel id, or undefined when no open panel holds that host and token. Never changes the panel's token. A join waits for
   * the panel's join in flight, so a post's `except` names at most the joining view and a give-back's sender.
   */
  joinView(host: PanelHost, viewKey: string, joining?: string): Promise<string | undefined> {
    return this.afterJoins(host, async () => {
      const found = [...this.panels].find(([, instance]) => instance.host === host);
      if (!found || found[1].panelToken === null || found[1].panelToken !== viewKey) return undefined;
      const [panelId] = found;
      await this.gateView(host, joining, (gate, joinHost) => this.joinViewOf(panelId, gate, joinHost));
      return panelId;
    });
  }

  /**
   * Runs `run` with a gate on the panel `host` serves, after the host's joins in flight: what `run` posts through the gate goes
   * to the view `joining` names (the whole panel when `host` has one view), and from `hold` on the panel's posts wait for it.
   * A join and a page that loads again share it (views.join, `ready`), so their replays never overlap.
   */
  withViewGate(host: PanelHost, joining: string | undefined, run: (gate: ViewJoinGate) => Promise<void>): Promise<void> {
    return this.afterJoins(host, () => this.gateView(host, joining, run));
  }

  private async afterJoins<T>(host: PanelHost, body: () => Promise<T>): Promise<T> {
    const before = this.joinQueues.get(host) ?? Promise.resolve();
    let done!: () => void;
    const finished = new Promise<void>((resolve) => { done = resolve; });
    const queued = before.then(() => finished);
    this.joinQueues.set(host, queued);
    try {
      await before;
      return await body();
    } finally {
      done();
      if (this.joinQueues.get(host) === queued) this.joinQueues.delete(host);
    }
  }

  private async gateView(host: PanelHost, joining: string | undefined, run: (gate: ViewJoinGate, joinHost: PanelHost) => Promise<void>): Promise<void> {
    if (![...this.panels.values()].some((candidate) => candidate.host === host)) throw new Error("No open chat panel for this host");
    // a view of a panel several views show gets the replay alone, and the others go on live meanwhile
    const joinHost = joining !== undefined && host.viewHost ? host.viewHost(joining) : host;
    const join: Join = { held: undefined, ...(joinHost !== host && joining !== undefined ? { joining } : {}) };
    this.joins.set(host, join);
    let released = false;
    const gate: ViewJoinGate = {
      post: (message) => this.deliver(joinHost, message),
      hold: (session) => {
        join.held ??= { session, seq: session.eventSeq, posts: [] };
      },
      release: () => {
        if (released) return;
        released = true;
        const { held } = join;
        this.joins.delete(host);
        if (!held) return;
        // the other views' live copy of a held post already reached the settings view
        const copiedWhenHeld = join.joining !== undefined && host.postMessageExcept !== undefined;
        for (const { message, except } of held.posts) {
          if (join.joining !== undefined && except?.includes(join.joining)) continue;
          const seq = held.session.eventSeqOf(message);
          if (seq === undefined || seq > held.seq) this.deliver(joinHost, message, joinHost === host ? except : undefined, !copiedWhenHeld);
        }
      },
    };
    try {
      await run(gate, joinHost);
    } finally {
      // a join that failed before its release delivers everything it held
      gate.release();
    }
  }

  /**
   * Attaches a settings view to an open panel, replacing (and detaching) the view its device attached before; other
   * devices' views stay. From then on the panel's messages of a SETTINGS_VIEW_MESSAGES type are copied to the view.
   * Disposing the result detaches it.
   */
  attachView(panelId: string, view: AttachedView): Disposable {
    if (!this.panels.has(panelId)) throw new Error(`No open chat panel ${panelId}`);
    let views = this.attachments.get(panelId);
    if (!views) {
      views = new Map();
      this.attachments.set(panelId, views);
    }
    const previous = views.get(view.clientId);
    views.set(view.clientId, view);
    if (previous !== view) {
      previous?.detached();
      this.notifyAttachmentChanged(panelId);
    }
    return { dispose: (): void => this.detachView(panelId, view) };
  }

  /** Every settings view attached to any panel. */
  allAttachedViews(): AttachedView[] {
    return [...this.attachments.values()].flatMap((views) => [...views.values()]);
  }

  /** The settings view a device attached to the panel; `clientId` undefined on a core with no clients. */
  attachedView(panelId: string, clientId?: string): AttachedView | undefined {
    return this.attachments.get(panelId)?.get(clientId);
  }

  /** Fires after a panel's attached view changed: attached, replaced or detached. */
  onDidChangeAttachment(listener: (panelId: string) => void): Disposable {
    this.attachmentListeners.add(listener);
    return { dispose: (): void => { this.attachmentListeners.delete(listener); } };
  }

  /**
   * Runs a message from a view attached to the panel through the router with the panel's context, after messages the
   * chat queued before it. Only SETTINGS_VIEW_REQUESTS types run; anything else, or a view no longer attached, is dropped.
   */
  async dispatchFromView(panelId: string, view: AttachedView, message: WebviewToExtensionMessage): Promise<void> {
    const gate = this.messageGates.get(panelId);
    if (this.attachedView(panelId, view.clientId) !== view || !gate) {
      log("[PanelManager] dropping a settings view message for %s from a view not attached to it", panelId);
      return;
    }
    // The type is the only part logged: view messages carry API keys and prompt answers.
    if (!SETTINGS_VIEW_REQUEST_TYPES.has(message.type)) {
      log("[PanelManager] refusing a settings view message of type %s", JSON.stringify(String(message.type).slice(0, 64)));
      return;
    }
    if (!gate.open || gate.readying) {
      gate.queue.push({ message, view, within: arrivalContext() });
      return;
    }
    await this.handleWebviewMessage(message, panelId, view);
  }

  private detachView(panelId: string, view: AttachedView): void {
    const views = this.attachments.get(panelId);
    if (views?.get(view.clientId) !== view) return;
    views.delete(view.clientId);
    if (views.size === 0) this.attachments.delete(panelId);
    view.detached();
    this.notifyAttachmentChanged(panelId);
  }

  private detachPanelViews(panelId: string): void {
    for (const view of [...(this.attachments.get(panelId)?.values() ?? [])]) this.detachView(panelId, view);
  }

  private notifyAttachmentChanged(panelId: string): void {
    for (const listener of [...this.attachmentListeners]) {
      try {
        listener(panelId);
      } catch (err) {
        log("[PanelManager] attachment listener error: %O", err);
      }
    }
  }

  private viewsOfHost(host: PanelHost): AttachedView[] {
    const panelHost = host.panelHost ?? host;
    for (const [panelId, views] of this.attachments) {
      if (this.panels.get(panelId)?.host === panelHost) return [...views.values()];
    }
    return [];
  }

  /** clientId: only that device's views of each panel (a daemon's core). */
  broadcast(message: ExtensionToWebviewMessage, clientId?: string): void {
    for (const [, instance] of this.panels) {
      this.postMessage(clientId === undefined ? instance.host : deviceHost(instance.host, clientId), message);
    }
  }

  postToActivePanel(message: ExtensionToWebviewMessage): boolean {
    const host = this.activePanelHost();
    if (host === undefined) return false;
    this.postMessage(host, message);
    return true;
  }

  /** The panel last active, else the only one, else a visible one; undefined when none qualifies. */
  activePanelHost(): PanelHost | undefined {
    const last = this.lastActivePanelId ? this.panels.get(this.lastActivePanelId) : undefined;
    if (last) return last.host;
    if (this.panels.size === 1) return this.panels.values().next().value?.host;
    for (const [, instance] of this.panels) {
      if (instance.host.visible) return instance.host;
    }
    return undefined;
  }

  private findFallbackActivePanelId(): string | null {
    for (const [id, instance] of this.panels) {
      if (instance.host.active) return id;
    }
    for (const [id, instance] of this.panels) {
      if (instance.host.visible) return id;
    }
    return null;
  }

  getLocalResourceRoots(): string[] {
    return [
      path.join(this.resourceRoot, "dist", "webview"),
      path.join(this.resourceRoot, "resources"),
    ];
  }

  // The `panel.html→ready` span starts where the page is handed to the host.
  private showChatPage(host: PanelHost): void {
    if (!host.showPage) {
      host.setHtml(this.getHtmlContent(host));
      return;
    }
    htmlToReadySpans.set(host, perfSpan("panel.html→ready"));
    host.showPage({ kind: "chat" });
  }

  private showErrorPage(host: PanelHost): void {
    if (host.showPage) {
      host.showPage({ kind: "error" });
      return;
    }
    if (!host.errorPageStrings) throw new Error("A host core builds pages for words its error page (errorPageStrings)");
    host.setHtml(errorPageHtml({
      cspSource: host.cspSource,
      logoUri: host.asResourceUri(path.join(this.resourceRoot, "resources", "icon.png")),
      themeCss: host.themeCssSource(),
      strings: host.errorPageStrings(),
    }));
  }

  /** Starts the `panel.html→ready` span; its result must be what is given to `host.setHtml`. */
  getHtmlContent(host: PanelHost): string {
    htmlToReadySpans.set(host, perfSpan("panel.html→ready"));
    return chatPageHtml({
      lang: this.languagePreference(host.clientId),
      cspSource: host.cspSource,
      ...(host.workerSrc !== undefined ? { workerSrc: host.workerSrc } : {}),
      nonce: this.getNonce(),
      scriptUri: host.asResourceUri(path.join(this.resourceRoot, "dist", "webview", "assets", "index.js")),
      styleUri: host.asResourceUri(path.join(this.resourceRoot, "dist", "webview", "assets", "index.css")),
      logoUri: host.asResourceUri(path.join(this.resourceRoot, "resources", "icon.png")),
      themeCss: host.themeCssSource(),
    });
  }

  newSession(): Promise<void> {
    return this.resetConversations({ type: "sessionCleared" });
  }

  /** Starts a new conversation in every panel but a design chat's, which keeps its conversation (D70), and posts `cleared` to each panel reset. */
  async resetConversations(cleared: ExtensionToWebviewMessage): Promise<void> {
    await Promise.all([...this.panels].map(async ([panelId, instance]) => {
      const session = instance.session;
      if (await session.isDesignConversation()) return;
      // The check awaited a file read: the panel may have closed, replaced its session, or started on a design chat meanwhile.
      if (this.panels.get(panelId) !== instance || instance.session !== session || session.design.isDesignChat()) return;
      session.clear();
      this.postMessage(instance.host, { type: "processing", isProcessing: false });
      this.postMessage(instance.host, cleared);
    }));
  }

  cancelSession(): void {
    for (const [, instance] of this.panels) {
      instance.session.cancel();
    }
  }

  /**
   * Resolves once every session this manager created is disposed, those of panels closed earlier included,
   * which is when their session leases are released.
   */
  dispose(): Promise<void> {
    this.folderChangeSubscription.dispose();
    for (const panelId of [...this.attachments.keys()]) this.detachPanelViews(panelId);
    for (const [panelId, instance] of this.panels) {
      this.releasePanel(panelId, instance);
      instance.host.close();
    }
    this.panels.clear();
    this.worktrees.dispose();
    this.messageGates.clear();
    this.folderChains.clear();
    return Promise.all([...this.closingSessions]).then(() => undefined);
  }

  private getNonce(): string {
    return randomBytes(16).toString("base64");
  }
}
