import * as os from "os";
import type { PlatformWithWorktrees } from "../worktrees/host";
import type { ChatSession } from "../chat-session";
import { PiSession } from "../pi-session/pi-session";
import { PermissionHandler } from "../permission-handler";
import { log } from "../logger";
import type { ExtensionToWebviewMessage } from "../../shared/types/messages";
import type { McpScope } from "../session-types";
import type { MemoryService } from "../memory";
import type { BrowserService } from "../browser";
import { TeamService } from "../team";
import type { CompassService } from "../compass";
import type { PanelHost } from "../../platform/window-service";
import { postToSenders } from "./send-senders";
import { settingsFolderOf, type FolderTarget } from "../workspace-folders/folder-registry";
import type { SettingsFolder } from "../../platform/settings-store";
import type { ForkContext, ForkSpawnArgs } from "../../shared/types/session";
import type { EffortLevel } from "../../shared/types/settings";
import type { DesignPanels, DesignSeed } from "../design/tools/start-design";
import type { ForgeToolsPort } from "../pi-session/tools/forge-tools";
import type { ThemeToolsHost } from "../pi-session/tools/theme-tools";
import { projectCheckpointsOff, type ProjectCheckpointsOff } from "../pi-session/checkpoints";

/**
 * Why `folder` takes no checkpoints. When the control-file registry cannot be read, checkpoints stay on: each operation reads it
 * again and fails closed, and one that reads it leaves out whole a folder this would have turned off (`ownFilesIn`).
 */
async function checkpointsOffFor(folder: string): Promise<ProjectCheckpointsOff | undefined> {
  try {
    return await projectCheckpointsOff(folder, os.homedir());
  } catch (err) {
    log("[SessionManager] cannot tell whether %s takes checkpoints: %s", folder, err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

export interface SessionManagerConfig {
  getEnabledMcpServers: (folderKey: string) => McpScope;
  getMcpConfigLoaded: () => boolean;
  loadMcpConfig: () => Promise<void>;
  /** Undefined while the panel holds no model and `damocles.model` is unset, so the session may fall back to a signed-in one. */
  getConfiguredModelForPanel: (panelId: string) => string | undefined;
  getPreferOpenAIApiKey: () => boolean;
  resolveThinkingForPanel: (panelId: string, model: string, folder: SettingsFolder | undefined) => {
    thinkingDisabled: boolean;
    effort: EffortLevel | null;
  };
  /** A resumed conversation's recorded pi thinking level for its recorded model, which becomes the panel's. */
  restoreRecordedSelection: (panelId: string, model: string, thinkingLevel: string | undefined) => void;
  /** The model the panel's session shows, which becomes the panel's once the session committed it. */
  adoptSessionModel: (host: PanelHost, panelId: string, folder: FolderTarget, model: string, contextWindow: number, committed: boolean) => void;
  /** The panel's session has another id, written or not, which its chat entry names. */
  sessionIdChanged: (panelId: string) => void;
  /** A clear of the panel's chat replaced the stored conversation (PiSession's onConversationCleared). */
  conversationCleared: (panelId: string, replacedSessionId: string) => void;
  postMessage: (host: PanelHost, message: ExtensionToWebviewMessage, except?: readonly string[]) => void;
  setupSessionWatcher: (folderKey: string) => Promise<void>;
  addOrUpdateSession: (sessionId: string, folderKey: string) => Promise<void>;
  getMemoryService: () => MemoryService | null;
  /** The raw browser service, ungated by the enable flag, so its inert tools can be built once at session start. */
  getRawBrowserService: () => BrowserService;
  /** A chat panel's GitHub and GitLab tools; absent, or undefined for a panel, where chats have none. */
  forgeTools?: (panelId: string, host: PanelHost) => ((folder: () => string) => ForgeToolsPort) | undefined;
  /** The desktop theme tools: this computer's desktop core's, or a daemon's relay to the turn's device. */
  themeTools?: ThemeToolsHost;
  /** The folder's Compass service, or null for a folder with no project index. */
  getCompassService: (folderKey: string) => CompassService | null;
  onAssistantTextFinal?: (text: string, panelId: string) => void;
  platform: PlatformWithWorktrees;
}

export class SessionManager {
  private readonly getEnabledMcpServers: SessionManagerConfig["getEnabledMcpServers"];
  private readonly getMcpConfigLoaded: SessionManagerConfig["getMcpConfigLoaded"];
  private readonly loadMcpConfig: SessionManagerConfig["loadMcpConfig"];
  private readonly getConfiguredModelForPanel: SessionManagerConfig["getConfiguredModelForPanel"];
  private readonly getPreferOpenAIApiKey: SessionManagerConfig["getPreferOpenAIApiKey"];
  private readonly resolveThinkingForPanel: SessionManagerConfig["resolveThinkingForPanel"];
  private readonly restoreRecordedSelection: SessionManagerConfig["restoreRecordedSelection"];
  private readonly adoptSessionModel: SessionManagerConfig["adoptSessionModel"];
  private readonly sessionIdChanged: SessionManagerConfig["sessionIdChanged"];
  private readonly conversationCleared: SessionManagerConfig["conversationCleared"];
  private readonly postMessage: SessionManagerConfig["postMessage"];
  private readonly setupSessionWatcher: SessionManagerConfig["setupSessionWatcher"];
  private readonly addOrUpdateSession: SessionManagerConfig["addOrUpdateSession"];
  private readonly getMemoryService: SessionManagerConfig["getMemoryService"];
  private readonly getRawBrowserService: SessionManagerConfig["getRawBrowserService"];
  private readonly forgeTools: SessionManagerConfig["forgeTools"];
  private readonly themeTools: SessionManagerConfig["themeTools"];
  private readonly getCompassService: SessionManagerConfig["getCompassService"];
  private readonly onAssistantTextFinal: SessionManagerConfig["onAssistantTextFinal"];
  private readonly platform: PlatformWithWorktrees;

  constructor(config: SessionManagerConfig) {
    this.getEnabledMcpServers = config.getEnabledMcpServers;
    this.getMcpConfigLoaded = config.getMcpConfigLoaded;
    this.loadMcpConfig = config.loadMcpConfig;
    this.getConfiguredModelForPanel = config.getConfiguredModelForPanel;
    this.getPreferOpenAIApiKey = config.getPreferOpenAIApiKey;
    this.resolveThinkingForPanel = config.resolveThinkingForPanel;
    this.restoreRecordedSelection = config.restoreRecordedSelection;
    this.adoptSessionModel = config.adoptSessionModel;
    this.sessionIdChanged = config.sessionIdChanged;
    this.conversationCleared = config.conversationCleared;
    this.postMessage = config.postMessage;
    this.setupSessionWatcher = config.setupSessionWatcher;
    this.addOrUpdateSession = config.addOrUpdateSession;
    this.getMemoryService = config.getMemoryService;
    this.getRawBrowserService = config.getRawBrowserService;
    this.forgeTools = config.forgeTools;
    this.themeTools = config.themeTools;
    this.getCompassService = config.getCompassService;
    this.onAssistantTextFinal = config.onAssistantTextFinal;
    this.platform = config.platform;
  }

  async createSessionForPanel(
    host: PanelHost,
    permissionHandler: PermissionHandler,
    panelId: string,
    folder: FolderTarget,
    onSpawnFork?: (args: ForkSpawnArgs) => Promise<void>,
    forkContext?: ForkContext,
    design?: { seed?: DesignSeed; panels: DesignPanels; republishSettings: () => void },
  ): Promise<ChatSession> {
    if (!this.getMcpConfigLoaded()) await this.loadMcpConfig();

    const configuredModel = this.getConfiguredModelForPanel(panelId);
    const checkpointsOff = folder.projectScope ? await checkpointsOffFor(folder.fsPath) : undefined;

    const piMemoryService = this.getMemoryService();
    const piCompassService = this.getCompassService(folder.key);
    const piBrowserService = this.getRawBrowserService();
    const forgeTools = this.forgeTools?.(panelId, host);
    const onAssistantTextFinal = this.onAssistantTextFinal;

    // Team service: its deps reference the about-to-be-created PiSession lazily (resolved at call time).
    // eslint-disable-next-line prefer-const -- forward reference: the teamService deps closures capture piSession before it's assigned.
    let piSession: PiSession | undefined;
    const teamService = new TeamService({
      cwd: folder.fsPath,
      onMessage: (message) => {
        this.postMessage(host, message);
        piSession?.teamMessage(message);
      },
      getSessionId: () => piSession?.memorySessionId ?? null,
      getPermissionMode: () => permissionHandler.getPermissionMode(),
      resolveRoleModel: (role) => piSession!.resolveTeamRole(role),
      buildEngine: () => piSession!.buildTeamEngine(),
      recordInvocation: (data) => piSession!.recordAgentInvocation(data),
      parentBranch: () => piSession!.parentBranch(),
      assertResumableModel: (path, agentId) => piSession!.assertResumableModel(path, agentId),
      requestInterruptionCheck: () => piSession!.requestInterruptionCheck(),
    });

    piSession = new PiSession({
      cwd: folder.fsPath,
      settingsFolder: settingsFolderOf(folder),
      projectScope: folder.projectScope,
      ...(checkpointsOff !== undefined ? { projectCheckpointsOff: checkpointsOff } : {}),
      permissionHandler,
      // a give-back of a send reaches the view that sent it alone (send-senders.ts)
      onMessage: (message) => postToSenders(host, message, (target, routed, except) => this.postMessage(target, routed, except)),
      ...(host.views && host.viewHost ? {
        onViewMessages: (build: (clientId: string | undefined) => readonly ExtensionToWebviewMessage[]) => {
          for (const { viewKey, clientId } of host.views!()) for (const message of build(clientId)) this.postMessage(host.viewHost!(viewKey), message);
        },
      } : {}),
      onSessionIdChange: (sessionId, stored, resumed) => {
        // The router posts a resumed conversation's sessionStarted once it replayed its history, so the webview never shows it early.
        if (!resumed) this.postMessage(host, { type: "sessionStarted", sessionId: sessionId || "", stored });
        this.sessionIdChanged(panelId);
        void this.setupSessionWatcher(folder.key);
        if (sessionId) {
          this.addOrUpdateSession(sessionId, folder.key).catch((err) => log("[SessionManager] session list update failed for %s: %O", sessionId, err));
          const ms = this.getMemoryService();
          if (ms?.isEnabled) {
            void (async () => {
              await ms.ensureInitialized();
              await ms.migrateSessionId(panelId, sessionId);
              await ms.consolidateSession(sessionId);
            })().catch(err => log("[SessionManager] pi consolidateSession failed: %O", err));
          }
        }
      },
      onConversationCleared: (replacedSessionId) => this.conversationCleared(panelId, replacedSessionId),
      // Refresh the picker/header when session metadata changes out-of-band (e.g. the auto AI title),
      // without re-posting sessionStarted or re-running consolidation.
      onSessionPersisted: (sessionId) => {
        this.addOrUpdateSession(sessionId, folder.key).catch((err) => log("[SessionManager] session list update failed for %s: %O", sessionId, err));
      },
      ...(configuredModel !== undefined ? { model: configuredModel } : {}),
      panelId,
      // This folder's scope, so its servers connect at session start. The shared user client reconciles
      // idempotently; an empty union would close servers another panel connected.
      mcpScope: this.getEnabledMcpServers(folder.key),
      resolveThinking: (model) => this.resolveThinkingForPanel(panelId, model, settingsFolderOf(folder)),
      onRecordedSelection: (model, thinkingLevel) => this.restoreRecordedSelection(panelId, model, thinkingLevel),
      onModelChange: (model, contextWindow, committed) => this.adoptSessionModel(host, panelId, folder, model, contextWindow, committed),
      getPreferOpenAIApiKey: this.getPreferOpenAIApiKey,
      secrets: this.platform.secrets,
      platform: this.platform,
      ...(piMemoryService ? { memoryService: piMemoryService } : {}),
      ...(piCompassService ? { compassService: piCompassService } : {}),
      browser: { service: piBrowserService, chat: host },
      ...(forgeTools ? { forgeTools } : {}),
      ...(this.themeTools ? { themeTools: this.themeTools } : {}),
      teamService,
      ...(onSpawnFork !== undefined ? { onSpawnFork } : {}),
      ...(forkContext !== undefined ? { forkContext } : {}),
      ...(design?.seed ? { design: design.seed } : {}),
      ...(design ? { designPanels: design.panels, republishSettings: design.republishSettings } : {}),
      ...(onAssistantTextFinal !== undefined ? { onAssistantTextFinal: (text: string) => onAssistantTextFinal(text, panelId) } : {}),
    });
    return piSession;
  }
}
