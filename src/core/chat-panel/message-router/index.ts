import type { Disposable } from "../../../platform/disposable";
import type { Platform } from "../../../platform/platform";
import type { StorageManager } from "../storage-manager";
import type { HistoryManager } from "../history-manager";
import type { SettingsManager } from "../settings-manager";
import type { WorkspaceManager } from "../workspace-manager";
import type { MemoryService } from "../../memory";
import type { BrowserService } from "../../browser";
import type { CompassRegistry } from "../../compass/compass-registry";
import type { VoiceService } from "../../voice/service";
import type { WebviewToExtensionMessage, ExtensionToWebviewMessage } from "../../../shared/types/messages";
import type { AttachedView, HostInstance, ViewJoinGate } from "../types";
import type { PanelHost } from "../../../platform/window-service";
import type { HandlerContext, HandlerDependencies, HandlerRegistry, ViewHandlerRegistry } from "./types";
import { createHandlerRegistry } from "./handler-registry";
import { createViewJoin } from "./handlers/session-handlers";
import { withSettingsViewScope } from "../settings-view-scope";
import { deviceHost } from "../device-hosts";
import { MEMORY_MESSAGE_TYPES, MEMORY_MESSAGE_SOURCES } from "./handlers/memory-handlers";
import { log } from "../../logger";
import { visibleArgs } from "../../../shared/visible-text";
import { LocalizedError } from "../../../shared/localized-text";
import { l, verbatim } from "../../l10n";
import { LANGUAGE_PREFERENCE_KEY } from "../../../shared/language-preference";
import { FOREIGN_VIEW_MESSAGES } from "../../../shared/remote-user";

/**
 * Where a settings view's request is answered: on a panel several devices show, that device's chat views, and the settings
 * view through the panel's copy of its types; elsewhere the panel's host.
 */
function settingsViewReply(panel: PanelHost, view: AttachedView): PanelHost {
  return view.clientId === undefined ? panel : deviceHost(panel, view.clientId);
}

export interface MessageRouterConfig {
  postMessage: (host: PanelHost, message: ExtensionToWebviewMessage) => void;
  getPanels: () => Map<string, HostInstance>;
  storageManager: StorageManager;
  sessionCatalog: HandlerDependencies["sessionCatalog"];
  historyManager: HistoryManager;
  settingsManager: SettingsManager;
  workspaceManager: WorkspaceManager;
  platform: Platform;
  // Disposed when the extension deactivates.
  subscriptions: Disposable[];
  memoryService: MemoryService;
  browserService?: BrowserService;
  compassRegistry?: CompassRegistry;
  voiceService?: VoiceService;
  usageStatsService: HandlerDependencies["usageStatsService"];
  folderRegistry: HandlerDependencies["folderRegistry"];
  switchPanelFolder: HandlerDependencies["switchPanelFolder"];
  postWorkspaceFolderState: HandlerDependencies["postWorkspaceFolderState"];
  restoreRetryChanged: HandlerDependencies["restoreRetryChanged"];
  webviewPrompts: HandlerDependencies["webviewPrompts"];
  withViewGate: HandlerDependencies["withViewGate"];
  attachedViews?: HandlerDependencies["attachedViews"];
  worktrees: HandlerDependencies["worktrees"];
  broadcastAccountState: HandlerDependencies["broadcastAccountState"];
  forge?: HandlerDependencies["forge"];
  huggingFaceUrl?: HandlerDependencies["huggingFaceUrl"];
}

export class MessageRouter {
  private readonly handlers: HandlerRegistry;
  private readonly foreignHandlers: ViewHandlerRegistry;
  private readonly viewJoin: ReturnType<typeof createViewJoin>;
  private readonly getPanels: MessageRouterConfig["getPanels"];
  private readonly postMessage: MessageRouterConfig["postMessage"];
  private readonly platform: Platform;

  constructor(config: MessageRouterConfig) {
    this.getPanels = config.getPanels;
    this.postMessage = config.postMessage;
    this.platform = config.platform;

    const deps: HandlerDependencies = {
      postMessage: config.postMessage,
      getPanels: config.getPanels,
      storageManager: config.storageManager,
      sessionCatalog: config.sessionCatalog,
      historyManager: config.historyManager,
      settingsManager: config.settingsManager,
      workspaceManager: config.workspaceManager,
      platform: config.platform,
      subscriptions: config.subscriptions,
      getLanguagePreference: (clientId) => this.languagePreference(clientId),
      setLanguagePreference: (locale: string) => this.setLanguagePreference(config.platform, locale),
      memoryService: config.memoryService,
      ...(config.browserService ? { browserService: config.browserService } : {}),
      ...(config.compassRegistry ? { compassRegistry: config.compassRegistry } : {}),
      ...(config.voiceService ? { voiceService: config.voiceService } : {}),
      usageStatsService: config.usageStatsService,
      folderRegistry: config.folderRegistry,
      switchPanelFolder: config.switchPanelFolder,
      postWorkspaceFolderState: config.postWorkspaceFolderState,
      restoreRetryChanged: config.restoreRetryChanged,
      webviewPrompts: config.webviewPrompts,
      withViewGate: config.withViewGate,
      ...(config.attachedViews ? { attachedViews: config.attachedViews } : {}),
      worktrees: config.worktrees,
      broadcastAccountState: config.broadcastAccountState,
      ...(config.forge ? { forge: config.forge } : {}),
      ...(config.huggingFaceUrl !== undefined ? { huggingFaceUrl: config.huggingFaceUrl } : {}),
    };
    ({ handlers: this.handlers, foreignHandlers: this.foreignHandlers } = createHandlerRegistry(deps));
    this.viewJoin = createViewJoin(deps);
    // each device's views render core's text in that device's language
    const remote = config.platform.remote;
    if (remote) {
      config.subscriptions.push(remote.clients.onDidChange(({ topic, clientId }) => {
        if (topic !== "clientLanguage" || clientId === undefined) return;
        const locale = remote.clients.language(clientId);
        if (locale === undefined) return;
        for (const instance of this.getPanels().values()) this.postMessage(deviceHost(instance.host, clientId), { type: "languageChange", locale });
      }));
    }
  }

  /** A view joins the panel's chat (views.join) on its own host; the panel's own posts wait behind `gate` while the join replays it. */
  async joinView(panelId: string, gate: ViewJoinGate, host: PanelHost): Promise<void> {
    const instance = this.getPanels().get(panelId);
    if (!instance) throw new Error(`No open chat panel ${panelId}`);
    await this.viewJoin({
      host: instance.host,
      reply: host,
      session: instance.session,
      permissionHandler: instance.permissionHandler,
      ideContextManager: instance.ideContextManager,
      terminalAttachments: instance.terminalAttachments,
      panelId,
      folder: instance.folder,
    }, gate);
  }

  /**
   * The language a device's views render core's text in: on a daemon's core that device's (else the acting one's), elsewhere
   * the language the user picked for Damocles, else the host's.
   */
  languagePreference(clientId?: string): string {
    const remote = this.platform.remote;
    if (remote) return remote.clients.language(clientId ?? remote.clients.acting() ?? "") ?? "en";
    return this.platform.state.global.get<string>(LANGUAGE_PREFERENCE_KEY) ?? this.platform.localization.language;
  }

  private async setLanguagePreference(platform: Platform, locale: string): Promise<void> {
    // a device's language is set on that device
    if (platform.remote) throw new Error("The language is set on the client");
    await platform.state.global.update(LANGUAGE_PREFERENCE_KEY, locale);
  }

  /**
   * A remote chat view's message on this computer's core: only FOREIGN_VIEW_MESSAGES, whose handlers read only the host
   * they reply to.
   */
  async dispatchForeign(host: PanelHost, message: WebviewToExtensionMessage, viewId: string): Promise<void> {
    const handler = FOREIGN_VIEW_MESSAGES.has(message.type) ? this.foreignHandlers[message.type] : undefined;
    if (!handler) throw new Error(`${message.type} does not reach this computer from a remote chat`);
    await handler(message, { host, viewId });
  }

  /**
   * `view` is the attached settings view the message came from; the handler then runs with the chat's own context. `viewKey`
   * names the chat view of several that sent it, whose own host is the handler's `reply`; `host` reaches every view.
   */
  async handleWebviewMessage(message: WebviewToExtensionMessage, panelId: string, view?: AttachedView, viewKey?: string): Promise<void> {
    const instance = this.getPanels().get(panelId);
    if (!instance) {
      log("[MessageRouter] No panel instance found for", panelId);
      return;
    }

    const reply = view !== undefined ? settingsViewReply(instance.host, view) : viewKey !== undefined && instance.host.viewHost ? instance.host.viewHost(viewKey) : instance.host;
    const ctx: HandlerContext = {
      host: instance.host,
      reply,
      session: instance.session,
      permissionHandler: instance.permissionHandler,
      ideContextManager: instance.ideContextManager,
      terminalAttachments: instance.terminalAttachments,
      panelId,
      folder: instance.folder,
      ...(view ? { view } : {}),
      ...(viewKey !== undefined ? { viewKey } : {}),
    };

    const handler = this.handlers[message.type];
    if (handler) {
      try {
        await withSettingsViewScope(view?.scope, () => handler(message, ctx));
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        log("[MessageRouter] Handler for", message.type, "threw:", detail);
        // A failure can quote repository text (git's error, a path) in any string argument, so every one shows its hidden characters as escapes.
        const failure = visibleArgs(l("Failed to handle {0}: {1}", message.type, err instanceof LocalizedError ? err.text : verbatim(detail)));
        if (MEMORY_MESSAGE_TYPES.has(message.type)) {
          const source = MEMORY_MESSAGE_SOURCES.get(message.type);
          this.postMessage(reply, {
            type: "memoryError",
            message: failure,
            ...(source ? { source } : {}),
            ...(source === "audit" ? { code: "request-failed" as const } : {}),
          });
        } else {
          this.postMessage(reply, { type: "error", message: failure });
        }
      }
    } else {
      log("[MessageRouter] Unhandled message type:", message.type);
    }
  }
}
