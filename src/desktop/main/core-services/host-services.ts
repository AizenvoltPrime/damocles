import { randomUUID } from 'node:crypto';
import type { Disposable } from '../../../platform/disposable';
import type { TrustChange } from '../../../platform/trust-service';
import type { Memento } from '../../../platform/key-value-state';
import type { Platform } from '../../../platform/platform';
import type { PanelHost } from '../../../platform/window-service';
import type { GitCredentialAnswer } from '../../../shared/git-credential';
import type { UserThemeCalls, UserThemeMethod } from '../../../shared/themes/relay';
import type { PageSpec } from '../../../shared/panel-html';
import type { ClientModelVerdicts } from '../../../shared/user-models';
import { endpointRefusal, type EndpointRelayCalls, type UserEndpointTarget, type ViaHostEndpointTarget } from '../../../shared/endpoint-relay';
import { LOCAL_CLIENT_ID, type BrokerAnswer, type BrowserToolAnswer } from '../../../shared/remote-user';
import type { WindowsLinksAnswer, WindowsLinksFolder, WindowsLinksRequest } from '../../../shared/windows-links';
import { desktopHostCapabilities } from '../../local-services/capabilities';
import type { DesktopEditorService, HostDiffView } from '../platform/editor-service';
import { DIFF_TITLE_NAME, type CoreInit, type CoreRequests, type Params, type Result, type CredentialKind, type MainEndpoint, type MirrorTopics, type PanelCreate, type StateScope } from '../../core-protocol';
import type { LocalizedText } from '../../../shared/localized-text';
import type { DesignCapture, DesignJourneyRun, DesignProbeResult, DesignRender } from '../../../shared/types/design';
import type { MessageQuestion } from '../message-dialog';

export interface HostTrust {
  // the folder keys core names trusted folders by, as its own folderKey computes them
  trustedKeys(): readonly string[];
  // revoked: folders whose key left trustedKeys(), on a remote authority also a removed project or a stopped move's new folder
  onDidChange(listener: (change: TrustChange) => void): Disposable;
  requestTrust(folderPath: string): Promise<boolean>;
}

export interface HostState {
  readonly global: Memento;
  readonly workspace: Memento;
  snapshot(scope: StateScope): Readonly<Record<string, unknown>>;
  // after a key's update landed, whichever process asked for it
  onDidUpdate(listener: (scope: StateScope, key: string) => void): Disposable;
}

export type HostPlatform = Pick<Platform, 'appInfo' | 'secrets' | 'notifications' | 'clipboard' | 'shell' | 'window' | 'lifecycle' | 'workspaceFolders'> & {
  readonly dialogs: Pick<Platform['dialogs'], 'pickFolder' | 'pickFile' | 'pickSaveFile'>;
  readonly editor: DesktopEditorService;
};

/** A view main relays a panel's traffic to: a core message arrives as JSON text, which the view forwards to its page. */
export interface RelayView extends PanelHost {
  readonly panelId: string;
  postJson(type: string, json: string): void;
  // main builds the page core names (views.ts); core's HTML is never loaded
  showPage(page: PageSpec): void;
  // why the view is closing: the user closed it, or a quit, window close, reload or disconnect took it down
  readonly closeReason: 'user' | 'detach';
}

/** A held view's ready: the panel token its page holds, when it names one. */
export interface HeldReady {
  readonly panelToken?: string;
}

/**
 * The worktree UI main keeps (core/worktrees/host.ts), which core's worktree services reach over worktrees.* requests. A
 * question's signal aborts when its request does (core ended), which withdraws it with its cancel answer.
 */
export interface HostWorktreeUi {
  reviewSetup(request: { readonly projectPath: string; readonly projectName: string; readonly commands: readonly string[] }, signal: AbortSignal): Promise<'run' | 'skip'>;
  runSetup(
    request: { readonly worktreeId: string; readonly cwd: string; readonly commands: readonly string[]; readonly env: Readonly<Record<string, string>> },
    onStep: (step: { readonly index: number; readonly total: number; readonly command: string }) => void,
  ): Promise<{ readonly exitCode: number }>;
  showSetupTerminal(worktreeId: string): void;
  // kills every terminal of the worktree's root, settling once their processes ended
  endTerminals(worktreeId: string): Promise<void>;
  confirmHandOff(
    request: { readonly direction: 'toWorktree' | 'toProject'; readonly branch?: string; readonly files: readonly { readonly path: string; readonly letter: string; readonly alsoUserEdits: boolean }[] },
    signal: AbortSignal,
  ): Promise<boolean>;
  showRefusal(request: { readonly kind: 'handOff' | 'apply'; readonly files: readonly { readonly path: string; readonly letter: string }[] }, signal: AbortSignal): Promise<void>;
  showApplyConflicts(worktreeId: string, files: readonly string[]): Promise<void>;
}

/** This computer's user scope a remote core reaches; the local core reaches none. */
export interface HostUser {
  credentials(provider: string): Promise<BrokerAnswer>;
  speak(viewId: string, text: string): Promise<void>;
  // the target's git credential relay (remote/git-credential-client.ts)
  gitCredential(request: CoreRequests['askpass.credential']['params'], signal: AbortSignal): Promise<GitCredentialAnswer>;
  // a remote chat's browser tool, run by this computer's core (remote/browser-relay.ts)
  browserTool(request: CoreRequests['user.browser.tool']['params'], signal: AbortSignal): Promise<BrowserToolAnswer>;
  // a remote chat's agent browser scope ended: this computer's core disposes it
  browserRelease(request: CoreRequests['user.browser.release']['params']): Promise<void>;
  // this computer's global memory and personal MCP servers, checked in remote/user-relays.ts
  memorySearch(request: CoreRequests['user.memory.search']['params']): Promise<CoreRequests['user.memory.search']['result']>;
  memoryProfile(): Promise<CoreRequests['user.memory.profile']['result']>;
  memoryResolve(ids: readonly string[]): Promise<CoreRequests['user.memory.resolve']['result']>;
  memoryApply(request: CoreRequests['user.memory.apply']['params']): Promise<CoreRequests['user.memory.apply']['result']>;
  memoryList(request: CoreRequests['user.memory.list']['params']): Promise<CoreRequests['user.memory.list']['result']>;
  mcpCall(request: CoreRequests['user.mcp.call']['params'], signal: AbortSignal): Promise<unknown>;
  mcpResources(request: CoreRequests['user.mcp.resources']['params'], signal: AbortSignal): Promise<unknown>;
  mcpReadResource(request: CoreRequests['user.mcp.readResource']['params'], signal: AbortSignal): Promise<unknown>;
  // a remote chat's GitHub or GitLab tool, run by this computer's core with its accounts (remote/forge-relay.ts)
  forgeTool(request: CoreRequests['user.forge.tool']['params'], signal: AbortSignal): Promise<CoreRequests['user.forge.tool']['result']>;
  forgeDescribe(request: CoreRequests['user.forge.describe']['params'], signal: AbortSignal): Promise<CoreRequests['user.forge.describe']['result']>;
  // a remote chat's theme tool on this computer's store and window (remote/theme-relay.ts)
  theme<M extends UserThemeMethod>(method: M, params: UserThemeCalls[M]['params'], signal: AbortSignal): Promise<UserThemeCalls[M]['result']>;
  // the host's verdicts on this computer's relayed models, which this computer's core shows (remote/user-relays.ts)
  modelVerdicts(verdicts: ClientModelVerdicts): Promise<void>;
  // where the links below a folder on this computer's drives are, for a WSL distribution of this computer only (remote/windows-links.ts)
  windowsLinks(request: WindowsLinksRequest): Promise<WindowsLinksAnswer>;
  windowsLinksRelease(folder: WindowsLinksFolder): Promise<void>;
  // the host's requests to this computer's endpoints, served by this computer's core with this attach as the asker (remote/endpoint-relay.ts)
  readonly endpoint: EndpointRelayCalls<UserEndpointTarget>;
}

/** What the local core's host services answer: it asks this computer's PiRuntime and voice service itself. */
export const NO_USER_RELAYS: HostUser = {
  credentials: () => Promise.reject(new Error('Credentials are relayed only to a remote core')),
  speak: () => Promise.reject(new Error('Speech is relayed only from a remote core')),
  gitCredential: () => Promise.reject(new Error('Git credentials are relayed only to a remote core')),
  browserTool: () => Promise.reject(new Error('Browser tools are relayed only from a remote core')),
  browserRelease: () => Promise.reject(new Error('Browser tools are relayed only from a remote core')),
  memorySearch: () => Promise.reject(new Error('Global memory is relayed only to a remote core')),
  memoryProfile: () => Promise.reject(new Error('Global memory is relayed only to a remote core')),
  memoryResolve: () => Promise.reject(new Error('Global memory is relayed only to a remote core')),
  memoryApply: () => Promise.reject(new Error('Global memory is relayed only to a remote core')),
  memoryList: () => Promise.reject(new Error('Global memory is relayed only to a remote core')),
  mcpCall: () => Promise.reject(new Error('Personal MCP servers are relayed only to a remote core')),
  mcpResources: () => Promise.reject(new Error('Personal MCP servers are relayed only to a remote core')),
  mcpReadResource: () => Promise.reject(new Error('Personal MCP servers are relayed only to a remote core')),
  forgeTool: () => Promise.reject(new Error('GitHub and GitLab tools are relayed only from a remote core')),
  forgeDescribe: () => Promise.reject(new Error('GitHub and GitLab tools are relayed only from a remote core')),
  theme: () => Promise.reject(new Error('Theme tools are relayed only from a remote core')),
  modelVerdicts: () => Promise.reject(new Error('Model verdicts come only from a remote core')),
  windowsLinks: () => Promise.reject(new Error('Link locations are relayed only to a WSL distribution')),
  windowsLinksRelease: () => Promise.reject(new Error('Link locations are relayed only to a WSL distribution')),
  endpoint: {
    open: () => Promise.reject(endpointRefusal('not-relayed')),
    write: () => Promise.reject(endpointRefusal('unknown-handle')),
    head: () => Promise.reject(endpointRefusal('unknown-handle')),
    read: () => Promise.reject(endpointRefusal('unknown-handle')),
    close: () => Promise.reject(endpointRefusal('unknown-handle')),
  },
};

/** Main's own UI core's engine reaches: log tabs, the trash, questions, credential prompts and the worktree dialogs. */
export interface HostUi {
  // logs/<name>.log as a read-only editor tab (D36)
  showLog(name: string, preserveFocus: boolean): void;
  trash(absolutePath: string): Promise<void>;
  // signal withdraws the question, which then answers undefined; its text is rendered in main's language
  ask(question: MessageQuestion, signal: AbortSignal): Promise<number | undefined>;
  // undefined answer with cancelled false: nothing was asked (a notice) or the prompt was withdrawn
  askpass(prompt: { readonly kind: CredentialKind; readonly text: string }, signal: AbortSignal): Promise<{ readonly answer?: string; readonly cancelled: boolean }>;
  // the Choose account dialog, this computer's core only: which account a project uses on a server; signal withdraws the dialog
  chooseForgeAccount(request: CoreRequests['forge.chooseAccount']['params'], signal: AbortSignal): Promise<CoreRequests['forge.chooseAccount']['result']>;
  readonly worktrees: HostWorktreeUi;
}

export interface HostServicesDeps {
  readonly endpoint: MainEndpoint;
  // main's own services, which core's proxies reach
  readonly platform: HostPlatform;
  readonly trust: HostTrust;
  readonly state: HostState;
  readonly terminalToggle: () => { readonly shown: boolean; readonly shortcut: string };
  readonly resolveProxy: (url: string) => Promise<string>;
  // the view for a panel core creates, with the id core issued; a browser page's owner is its chat's view
  readonly createView: (panelId: string, create: Omit<PanelCreate, 'owner' | 'parent' | 'opener'> & { readonly owner?: RelayView; readonly parent?: RelayView; readonly opener?: RelayView }) => RelayView;
  readonly git: CoreInit['git'];
  readonly e2eHooks: boolean;
  // this computer's core only
  readonly e2eForgeServers?: CoreInit['e2eForgeServers'];
  readonly e2eThemeDownloads?: CoreInit['e2eThemeDownloads'];
  readonly e2eThemeStore?: CoreInit['e2eThemeStore'];
  readonly e2eHuggingFaceUrl?: CoreInit['e2eHuggingFaceUrl'];
  readonly themesOwner?: CoreInit['themesOwner'];
  readonly paths: CoreInit['paths'];
  readonly logs: CoreInit['logs'];
  // the cores that crashed earlier in this app run
  readonly endedCores: CoreInit['endedCores'];
  // another core ran before this one in this app run
  readonly restarted?: boolean;
  readonly worktreeRecords: CoreInit['worktreeRecords'];
  readonly language: { current(): MirrorTopics['language']['language']; onDidChange(listener: () => void): Disposable };
  // this computer's core only: a live remote chat view its page may name as owner, so the page is a tab of that chat
  readonly foreignOwner?: (viewId: string) => RelayView | undefined;
  // this computer's core only: browser.servedFileUrl, a root file of a local chat view from main's served root of it
  readonly servedFile?: (request: CoreRequests['browser.servedFileUrl']['params']) => Promise<CoreRequests['browser.servedFileUrl']['result']>;
  // this computer's core only: its requests to its own definitions' endpoints located on saved hosts (remote/endpoint-relay.ts)
  readonly viaHost?: EndpointRelayCalls<ViaHostEndpointTarget>;
  // this computer's core only: each remote authority's forwarded local ports and local-network switch, which its browser
  // context's proxy applies; a change publishes before the forward that caused it is used
  readonly clientNetwork?: { current(): NonNullable<CoreInit['mirrors']['clientNetwork']>; onDidChange(listener: (patch: MirrorTopics['clientNetwork']) => void): Disposable };
  // System colors as main reads them off this computer; only this computer's core gets them
  readonly systemTheme?: { current(): MirrorTopics['systemTheme']; onDidChange(listener: (patch: MirrorTopics['systemTheme']) => void): Disposable };
  readonly power: { onSuspend(listener: () => void): Disposable; onResume(listener: () => void): Disposable };
  readonly ui: HostUi;
  readonly user: HostUser;
  // core's text in main's language
  readonly render: (text: LocalizedText) => string;
  // a chat page's message main takes instead of relaying it to core (a refused cross-authority drop, a remote chat's voice)
  readonly divert: (view: RelayView, message: unknown) => boolean;
  // the post types this core may not send its views: a remote core's voice view state, which only this computer's core feeds
  readonly refusedPosts: ReadonlySet<string>;
  // the post types this core sends only as JSON text, the path on which main checks a remote core's theme cards
  readonly textOnlyPosts: ReadonlySet<string>;
  // chats.showSession: shows the chat holding the stored session, joining the core's panel when no view here shows it; settles
  // once it shows, rejects when it did not open
  readonly showSession: (sessionId: string) => Promise<void>;
  // design.openPreview: the preview tab of a design file in design chat corePanelId (PD-33); it never opens a browser
  readonly openDesignPreview: (corePanelId: string, designId: string, relPath: string) => void;
  // artifacts.openTab: the artifact's tab in chat corePanelId, its host chat; core checked the chat may open it
  readonly openArtifactTab: (corePanelId: string, artifactId: string) => void;
  // artifacts.openGallery: the gallery tab of chat corePanelId's project; throws when it did not open
  readonly openArtifactGallery: (corePanelId: string) => void;
  // design.capture, design.render, design.probe and design.journey of this core's design, run in main's design runner (PD-41)
  readonly designRender: {
    capture(params: Params<CoreRequests, 'design.capture'>, signal: AbortSignal): Promise<DesignCapture>;
    render(params: Params<CoreRequests, 'design.render'>, signal: AbortSignal): Promise<DesignRender>;
    probe(params: Params<CoreRequests, 'design.probe'>, signal: AbortSignal): Promise<DesignProbeResult>;
    journey(params: Params<CoreRequests, 'design.journey'>, signal: AbortSignal): Promise<DesignJourneyRun>;
    // design.replayJourney: the live preview tab of the screen in design chat panelId, this core's own (PD-33)
    replay(params: Params<CoreRequests, 'design.replayJourney'>, signal: AbortSignal): Promise<void>;
    // artifacts.check and artifacts.render: an artifact of this core's chat panelId, read through its artifacts.read
    artifactCheck(params: Params<CoreRequests, 'artifacts.check'>, signal: AbortSignal): Promise<Result<CoreRequests, 'artifacts.check'>>;
    artifactRender(params: Params<CoreRequests, 'artifacts.render'>, signal: AbortSignal): Promise<Result<CoreRequests, 'artifacts.render'>>;
  };
  // this computer's core only: the agent's theme tools (themes.render, themes.screenshot*, themes.applied, Show in window)
  readonly themes?: ThemeHostServices;
  readonly log: (line: string) => void;
}

/** What main does for this computer's core's theme tools; every request names its own params, as the protocol table parses them. */
export type ThemeHostServices = {
  readonly [M in 'themes.render' | 'themes.screenshotTake' | 'themes.screenshotRead' | 'themes.screenshotDrop' | 'themes.applied' | 'themes.pendingSettled' | 'themes.pendingElsewhere' | 'themes.pendingExtended'
    | 'themes.currentArrangement' | 'themes.applyArrangement' | 'themes.copyName' | 'themes.showInWindow' | 'themes.stopShowing' | 'themes.cardOpened' | 'themes.cardClosed' | 'themes.projectCharacter' | 'themes.state' | 'themes.analyze' | 'themes.analyzeSprite']:
    (params: Params<CoreRequests, M>, signal: AbortSignal) => Promise<Result<CoreRequests, M>> | Result<CoreRequests, M>;
};

export interface HostServices extends Disposable {
  // every mirror at version 0, read when the services were created; core's platform starts from it
  readonly init: CoreInit;
  // the window's terminal pane was shown or hidden
  terminalToggleChanged(): void;
  // Relays a chat view main created from before attach asks core to attach to it, which may set its HTML at once; its view
  // state follows the request, which creates the proxy it updates.
  adopt<T>(view: RelayView, attach: () => Promise<T>): Promise<T>;
  // Relays a chat view whose page main loads itself for a rejoin: its page's ready, which core never gets, once sent; false
  // when the view closed or the services were disposed first.
  adoptHeld(view: RelayView): Promise<HeldReady | false>;
  // A joined view's later readys (its page reloaded) run rejoin instead of reaching core, which would take the panel as its own.
  rejoinOnReady(panelId: string, rejoin: () => void): void;
}

/**
 * Main's side of the core protocol: serves core's proxied calls with main's services, publishes the mirrors core reads
 * synchronously, and makes the views core asks for. A mirror delta goes out on the listener that saw the change, so it
 * precedes the reply of any call whose work caused it.
 */
export function createHostServices(deps: HostServicesDeps): HostServices {
  const { endpoint, platform, trust, state, log } = deps;
  const views = new Map<string, RelayView>();
  const viewSubscriptions = new Map<string, Disposable[]>();
  // the diffs core opened, until their tab closes; a checkpoint diff's handle core never asks to close
  const diffs = new Map<string, HostDiffView>();
  let terminal = deps.terminalToggle();

  const init: CoreInit = {
    appInfo: { version: platform.appInfo.version, host: 'desktop' },
    secretsPersistent: platform.secrets.isPersistent,
    chatBrowserPane: platform.window.chatBrowserPane,
    e2eHooks: deps.e2eHooks,
    ...(deps.e2eForgeServers ? { e2eForgeServers: deps.e2eForgeServers } : {}),
    ...(deps.e2eThemeDownloads ? { e2eThemeDownloads: deps.e2eThemeDownloads } : {}),
    ...(deps.e2eThemeStore ? { e2eThemeStore: deps.e2eThemeStore } : {}),
    ...(deps.e2eHuggingFaceUrl !== undefined ? { e2eHuggingFaceUrl: deps.e2eHuggingFaceUrl } : {}),
    ...(deps.themesOwner !== undefined ? { themesOwner: deps.themesOwner } : {}),
    git: deps.git,
    paths: deps.paths,
    logs: deps.logs,
    endedCores: deps.endedCores,
    ...(deps.restarted ? { restarted: true } : {}),
    worktreeRecords: deps.worktreeRecords,
    mirrors: {
      state: { global: state.snapshot('global'), workspace: state.snapshot('workspace') },
      trust: { keys: [...trust.trustedKeys()] },
      folders: { folders: platform.workspaceFolders.folders() },
      editor: editorPatch(platform.editor.getActiveContext()),
      terminal,
      language: { language: deps.language.current() },
      // a local core's one client is main, whose YOLO is never refused; a daemon builds a remote core's init itself
      clientAuth: {},
      clientUser: {},
      clientPolicy: { [LOCAL_CLIENT_ID]: { voice: desktopHostCapabilities(process.platform).voice, allowBypass: true } },
      actingClient: { clientId: LOCAL_CLIENT_ID },
      ...(deps.clientNetwork ? { clientNetwork: deps.clientNetwork.current() } : {}),
      ...(deps.systemTheme ? { systemTheme: deps.systemTheme.current() } : {}),
    },
  };

  const publishViewState = (panelId: string, view: PanelHost): void => {
    endpoint.publish('panel', { panelId, visible: view.visible, active: view.active, ...(view.column !== undefined ? { column: view.column } : {}) });
  };

  // An id relayed once more would overwrite its view and leak the first one's subscriptions.
  const refuseRelayed = (panelId: string): void => {
    if (views.has(panelId)) throw new Error(`Panel ${panelId} is already relayed`);
  };

  // a held view's messages are dropped up to its page's ready, which settles its hold instead of reaching core
  const holds = new Map<string, (ready: HeldReady | false) => void>();
  const rejoins = new Map<string, () => void>();

  const relay = (view: RelayView): void => {
    const { panelId } = view;
    refuseRelayed(panelId);
    views.set(panelId, view);
    viewSubscriptions.set(panelId, [
      view.onMessage((message) => {
        const hold = holds.get(panelId);
        const isReady = (message as { type?: unknown }).type === 'ready';
        if (hold) {
          if (!isReady) return;
          holds.delete(panelId);
          const token = (message as { panelToken?: unknown }).panelToken;
          hold(typeof token === 'string' ? { panelToken: token } : {});
          return;
        }
        const rejoin = isReady ? rejoins.get(panelId) : undefined;
        if (rejoin) {
          rejoin();
          return;
        }
        if (deps.divert(view, message)) return;
        endpoint.postPanel(panelId, 'message', { message });
      }),
      view.onDidChangeViewState(() => publishViewState(panelId, view)),
      view.onDispose(() => {
        forget(panelId);
        endpoint.postPanel(panelId, 'disposed', { reason: view.closeReason });
      }),
    ]);
  };

  const forget = (panelId: string): void => {
    const hold = holds.get(panelId);
    holds.delete(panelId);
    rejoins.delete(panelId);
    hold?.(false);
    views.delete(panelId);
    for (const subscription of viewSubscriptions.get(panelId) ?? []) subscription.dispose();
    viewSubscriptions.delete(panelId);
  };

  const createView = (panelId: string, create: PanelCreate): RelayView => {
    refuseRelayed(panelId);
    const { owner, parent, opener, ...options } = create;
    // A parent that closed meanwhile leaves the design chat at the top of the list, and an opener that closed meanwhile leaves
    // its page's tab last.
    const parentView = parent !== undefined ? views.get(parent) : undefined;
    const openerView = opener !== undefined ? views.get(opener) : undefined;
    const resolved = { ...options, ...(parentView ? { parent: parentView } : {}), ...(openerView ? { opener: openerView } : {}) };
    if (owner === undefined) return deps.createView(panelId, resolved);
    const chat = views.get(owner) ?? deps.foreignOwner?.(owner);
    if (!chat) throw new Error('A browser page opens only in a loaded chat');
    return deps.createView(panelId, { ...resolved, owner: chat });
  };

  const refused = (type: unknown): boolean => {
    if (typeof type !== 'string' || !deps.refusedPosts.has(type)) return false;
    log(`[core-services] dropped a ${type} post this core may not send`);
    return true;
  };

  // The page dispatches on the message's own type, so a core with refused posts gets a post through only when that type is a
  // string outside refusedPosts and, for JSON text, the type its envelope declares.
  const dropped = (message: unknown, declared?: string): boolean => {
    const type = typeof message === 'object' && message !== null && !Array.isArray(message) ? (message as { readonly type?: unknown }).type : undefined;
    if (typeof type === 'string' && (declared === undefined || type === declared)) return refused(type);
    log(`[core-services] dropped a post whose own type is not a string${declared === undefined ? '' : ` equal to its declared ${declared.slice(0, 64)}`}`);
    return true;
  };
  const textOnly = (message: unknown): boolean => {
    const type = typeof message === 'object' && message !== null ? (message as { readonly type?: unknown }).type : undefined;
    if (typeof type !== 'string' || !deps.textOnlyPosts.has(type)) return false;
    log(`[core-services] dropped a binary ${type} post: this core sends it only as text`);
    return true;
  };
  const droppedJson = (declared: string, json: string): boolean => {
    if (deps.refusedPosts.size === 0) return false;
    let message: unknown;
    try {
      message = JSON.parse(json);
    } catch {
      message = undefined;
    }
    return dropped(message, declared);
  };

  const serve = (): void => {
    const { secrets, dialogs, editor, shell } = platform;
    endpoint.serve('secrets.get', ({ key }) => secrets.get(key));
    endpoint.serve('secrets.store', ({ key, value }) => secrets.store(key, value));
    endpoint.serve('secrets.delete', ({ key }) => secrets.delete(key));
    endpoint.serve('secrets.keys', () => secrets.keys());
    // a modal notice is a question, which goes with its request when core ends
    endpoint.serve('notifications.show', ({ severity, message, modal, unlessFocused, actions }, signal) =>
      platform.notifications[severity](message, actions, modal === undefined && unlessFocused === undefined ? undefined : {
        ...(modal !== undefined ? { modal, signal } : {}),
        ...(unlessFocused !== undefined ? { unlessFocused } : {}),
      }));
    endpoint.serve('dialogs.pickFolder', (options) => dialogs.pickFolder(options));
    endpoint.serve('dialogs.pickFile', (options) => dialogs.pickFile(options));
    endpoint.serve('dialogs.pickSaveFile', (options) => dialogs.pickSaveFile(options));
    endpoint.serve('clipboard.writeText', ({ text }) => platform.clipboard.writeText(text));
    endpoint.serve('shell.openExternal', ({ url }) => shell.openExternal(url));
    endpoint.serve('shell.openFolder', ({ path }) => shell.openFolder(path));
    endpoint.serve('shell.revealPath', ({ path }) => shell.revealPath(path));
    endpoint.serve('editor.openFile', ({ path, options }) => editor.openFile(path, options));
    endpoint.serve('editor.openUntitled', ({ content, language, panelId }) => editor.openUntitled(content, language, panelId !== undefined ? { panelId } : undefined));
    // an older core falls back on its own read when this refuses; it goes when PROTOCOL_PRE_RELEASE ends
    endpoint.serve('editor.readText', () => Promise.reject(new Error('This app no longer reads the editor text for a core')));
    endpoint.serve('editor.isDirty', ({ path }) => editor.isDirty(path));
    endpoint.serve('editor.showDiff', async ({ titleTemplate, ...request }) => {
      const view = await editor.showDiff({ ...request, title: (fileName) => withFileName(titleTemplate, fileName) });
      const viewId = randomUUID();
      diffs.set(viewId, view);
      void view.closed.then(() => diffs.delete(viewId));
      return { viewId };
    });
    endpoint.serve('editor.closeDiff', async ({ viewId }) => {
      const view = diffs.get(viewId);
      diffs.delete(viewId);
      await view?.close();
    });
    endpoint.serve('editor.showMarkdownPreview', ({ path, panelId, content }) => editor.showMarkdownPreview(path, { ...(panelId !== undefined ? { panelId } : {}), ...(content !== undefined ? { content } : {}) }));
    endpoint.serve('editor.openHostSettings', ({ query, section }) => editor.openHostSettings(query, section));
    endpoint.serve('editor.openSettingsFile', ({ scope, key }) => editor.openSettingsFile(scope, key !== undefined ? { key } : undefined));
    endpoint.serve('editor.showChatReview', ({ panelId, scope }) => editor.showChatReview(panelId, scope));
    endpoint.serve('editor.searchHostExtensions', ({ query }) => editor.searchHostExtensions(query));
    endpoint.serve('trust.request', ({ folderPath }) => trust.requestTrust(folderPath));
    endpoint.serve('state.update', ({ scope, key, value }) => state[scope].update(key, value));
    endpoint.serve('lifecycle.reload', () => platform.lifecycle.reload());
    endpoint.serve('network.resolveProxy', ({ url }) => deps.resolveProxy(url));
    const { ui } = deps;
    endpoint.serve('logs.show', ({ name, preserveFocus }) => ui.showLog(name, preserveFocus));
    endpoint.serve('shell.trash', ({ path }) => ui.trash(path));
    endpoint.serve('dialogs.ask', ({ message, detail, actions, cancelLabel, ...question }, signal) => ui.ask({
      ...question,
      message: deps.render(message),
      ...(detail !== undefined ? { detail: deps.render(detail) } : {}),
      actions: actions.map(deps.render),
      ...(cancelLabel !== undefined ? { cancelLabel: deps.render(cancelLabel) } : {}),
    }, signal));
    endpoint.serve('askpass.prompt', (prompt, signal) => ui.askpass(prompt, signal));
    endpoint.serve('forge.chooseAccount', (request, signal) => ui.chooseForgeAccount(request, signal));
    endpoint.serve('worktrees.reviewSetup', (request, signal) => ui.worktrees.reviewSetup(request, signal));
    endpoint.serve('worktrees.runSetup', (request) => ui.worktrees.runSetup(request, (step) => endpoint.emit('worktrees.setupStep', { worktreeId: request.worktreeId, ...step })));
    endpoint.serve('worktrees.showSetupTerminal', ({ worktreeId }) => ui.worktrees.showSetupTerminal(worktreeId));
    endpoint.serve('worktrees.endTerminals', ({ worktreeId }) => ui.worktrees.endTerminals(worktreeId));
    endpoint.serve('worktrees.confirmHandOff', (request, signal) => ui.worktrees.confirmHandOff(request, signal));
    endpoint.serve('worktrees.showRefusal', (request, signal) => ui.worktrees.showRefusal(request, signal));
    endpoint.serve('user.credentials', ({ provider }) => deps.user.credentials(provider));
    endpoint.serve('user.voice.speak', ({ viewId, text }) => deps.user.speak(viewId, text));
    endpoint.serve('user.browser.tool', (params, signal) => deps.user.browserTool(params, signal));
    endpoint.serve('user.browser.release', (params) => deps.user.browserRelease(params));
    endpoint.serve('browser.servedFileUrl', (params) => (deps.servedFile ? deps.servedFile(params) : Promise.reject(new Error('Root files are served only to the local core'))));
    endpoint.serve('user.memory.search', (params) => deps.user.memorySearch(params));
    endpoint.serve('user.memory.profile', () => deps.user.memoryProfile());
    endpoint.serve('user.memory.resolve', ({ ids }) => deps.user.memoryResolve(ids));
    endpoint.serve('user.memory.apply', (params) => deps.user.memoryApply(params));
    endpoint.serve('user.memory.list', (params) => deps.user.memoryList(params));
    endpoint.serve('user.mcp.call', (params, signal) => deps.user.mcpCall(params, signal));
    endpoint.serve('user.mcp.resources', (params, signal) => deps.user.mcpResources(params, signal));
    endpoint.serve('user.mcp.readResource', (params, signal) => deps.user.mcpReadResource(params, signal));
    endpoint.serve('user.forge.tool', (params, signal) => deps.user.forgeTool(params, signal));
    endpoint.serve('user.forge.describe', (params, signal) => deps.user.forgeDescribe(params, signal));
    endpoint.serve('user.models.verdicts', ({ verdicts }) => deps.user.modelVerdicts(verdicts));
    endpoint.serve('user.links.sync', ({ clientId: _clientId, ...request }) => deps.user.windowsLinks(request));
    endpoint.serve('user.links.release', ({ clientId: _clientId, ...folder }) => deps.user.windowsLinksRelease(folder));
    endpoint.serve('user.endpoint.open', ({ clientId: _clientId, ...params }, signal) => deps.user.endpoint.open(params, signal));
    endpoint.serve('user.endpoint.write', ({ clientId: _clientId, ...params }, signal) => deps.user.endpoint.write(params, signal));
    endpoint.serve('user.endpoint.head', ({ clientId: _clientId, ...params }, signal) => deps.user.endpoint.head(params, signal));
    endpoint.serve('user.endpoint.read', ({ clientId: _clientId, ...params }, signal) => deps.user.endpoint.read(params, signal));
    endpoint.serve('user.endpoint.close', ({ clientId: _clientId, ...params }) => deps.user.endpoint.close(params));
    // a remote core never names an address for this computer to reach on another host
    const { viaHost } = deps;
    const noViaHost = (): Promise<never> => Promise.reject(new Error('Only this computer\'s core reaches an endpoint through a host'));
    endpoint.serve('endpoint.viaHost.open', (params, signal) => (viaHost ? viaHost.open(params, signal) : noViaHost()));
    endpoint.serve('endpoint.viaHost.write', (params, signal) => (viaHost ? viaHost.write(params, signal) : noViaHost()));
    endpoint.serve('endpoint.viaHost.head', (params, signal) => (viaHost ? viaHost.head(params, signal) : noViaHost()));
    endpoint.serve('endpoint.viaHost.read', (params, signal) => (viaHost ? viaHost.read(params, signal) : noViaHost()));
    endpoint.serve('endpoint.viaHost.close', (params) => (viaHost ? viaHost.close(params) : noViaHost()));
    endpoint.serve('user.theme.read', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('read', params, signal));
    endpoint.serve('user.theme.uploadStart', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('uploadStart', params, signal));
    endpoint.serve('user.theme.uploadChunk', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('uploadChunk', params, signal));
    endpoint.serve('user.theme.stage', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('stage', params, signal));
    endpoint.serve('user.theme.commit', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('commit', params, signal));
    endpoint.serve('user.theme.discard', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('discard', params, signal));
    endpoint.serve('user.theme.preview', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('preview', params, signal));
    endpoint.serve('user.theme.screenshotTake', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('screenshotTake', params, signal));
    endpoint.serve('user.theme.screenshotCapture', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('screenshotCapture', params, signal));
    endpoint.serve('user.theme.screenshot', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('screenshot', params, signal));
    endpoint.serve('user.theme.screenshotDrop', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('screenshotDrop', params, signal));
    endpoint.serve('user.theme.installPrepare', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('installPrepare', params, signal));
    endpoint.serve('user.theme.installCommit', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('installCommit', params, signal));
    endpoint.serve('user.theme.installCancel', ({ clientId: _clientId, ...params }, signal) => deps.user.theme('installCancel', params, signal));
    endpoint.serve('askpass.credential', (request, signal) => deps.user.gitCredential(request, signal));
    endpoint.serve('worktrees.showApplyConflicts', ({ worktreeId, files }) => ui.worktrees.showApplyConflicts(worktreeId, files));
    // main posts to a page in this process, which queues nothing toward it
    endpoint.serve('views.drained', () => undefined);
    endpoint.serve('chats.showSession', ({ sessionId }) => deps.showSession(sessionId));
    endpoint.serve('window.locateProjectFolder', ({ folderKey }) => platform.window.locateProjectFolder?.(folderKey));
    endpoint.serve('design.openPreview', ({ panelId, designId, relPath }) => deps.openDesignPreview(panelId, designId, relPath));
    endpoint.serve('artifacts.openTab', ({ panelId, artifactId }) => deps.openArtifactTab(panelId, artifactId));
    endpoint.serve('artifacts.openGallery', ({ panelId }) => deps.openArtifactGallery(panelId));
    endpoint.serve('design.capture', (params, signal) => deps.designRender.capture(params, signal));
    endpoint.serve('design.render', (params, signal) => deps.designRender.render(params, signal));
    endpoint.serve('design.probe', (params, signal) => deps.designRender.probe(params, signal));
    endpoint.serve('design.journey', (params, signal) => deps.designRender.journey(params, signal));
    endpoint.serve('design.replayJourney', (params, signal) => deps.designRender.replay(params, signal));
    endpoint.serve('artifacts.check', (params, signal) => deps.designRender.artifactCheck(params, signal));
    endpoint.serve('artifacts.render', (params, signal) => deps.designRender.artifactRender(params, signal));
    const { themes } = deps;
    if (themes) {
      endpoint.serve('themes.render', (params, signal) => themes['themes.render'](params, signal));
      endpoint.serve('themes.screenshotTake', (params, signal) => themes['themes.screenshotTake'](params, signal));
      endpoint.serve('themes.screenshotRead', (params, signal) => themes['themes.screenshotRead'](params, signal));
      endpoint.serve('themes.screenshotDrop', (params, signal) => themes['themes.screenshotDrop'](params, signal));
      endpoint.serve('themes.applied', (params, signal) => themes['themes.applied'](params, signal));
      endpoint.serve('themes.pendingSettled', (params, signal) => themes['themes.pendingSettled'](params, signal));
      endpoint.serve('themes.pendingElsewhere', (params, signal) => themes['themes.pendingElsewhere'](params, signal));
      endpoint.serve('themes.pendingExtended', (params, signal) => themes['themes.pendingExtended'](params, signal));
      endpoint.serve('themes.currentArrangement', (params, signal) => themes['themes.currentArrangement'](params, signal));
      endpoint.serve('themes.applyArrangement', (params, signal) => themes['themes.applyArrangement'](params, signal));
      endpoint.serve('themes.copyName', (params, signal) => themes['themes.copyName'](params, signal));
      endpoint.serve('themes.showInWindow', (params, signal) => themes['themes.showInWindow'](params, signal));
      endpoint.serve('themes.stopShowing', (params, signal) => themes['themes.stopShowing'](params, signal));
      endpoint.serve('themes.cardOpened', (params, signal) => themes['themes.cardOpened'](params, signal));
      endpoint.serve('themes.cardClosed', (params, signal) => themes['themes.cardClosed'](params, signal));
      endpoint.serve('themes.projectCharacter', (params, signal) => themes['themes.projectCharacter'](params, signal));
      endpoint.serve('themes.state', (params, signal) => themes['themes.state'](params, signal));
      endpoint.serve('themes.analyze', (params, signal) => themes['themes.analyze'](params, signal));
      endpoint.serve('themes.analyzeSprite', (params, signal) => themes['themes.analyzeSprite'](params, signal));
    }
  };

  serve();
  const subscriptions: Disposable[] = [
    endpoint.onEvent('window.openAppSettings', ({ section, account, scope, forgeServer, forgeAccount, subPage }) =>
      platform.window.openAppSettings(section, account, scope, forgeServer === undefined ? undefined : { server: forgeServer, ...(forgeAccount !== undefined ? { account: forgeAccount } : {}) }, subPage)),
    endpoint.onEvent('window.toggleTerminal', () => platform.window.toggleTerminal()),
    endpoint.onPanel((panelId, envelope) => {
      if (envelope.op === 'create') {
        try {
          const view = createView(panelId, envelope.payload);
          relay(view);
          // a view main shows while it creates it changed its state before anything listened
          publishViewState(panelId, view);
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          log(`[core-services] could not create a ${envelope.payload.kind} panel: ${error}`);
          endpoint.postPanel(panelId, 'disposed', { error, reason: 'user' });
        }
        return;
      }
      // an envelope for a view main already closed crossed its disposed
      const view = views.get(panelId);
      if (!view) return;
      switch (envelope.op) {
        case 'showPage':
          view.showPage(envelope.payload.page);
          return;
        case 'post':
          if (droppedJson(envelope.payload.type, envelope.payload.json)) return;
          view.postJson(envelope.payload.type, envelope.payload.json);
          return;
        case 'postBinary':
          if (deps.refusedPosts.size > 0 && dropped(envelope.payload.message)) return;
          if (textOnly(envelope.payload.message)) return;
          void view.postMessage(envelope.payload.message);
          return;
        case 'setIcon':
          view.setIcon(envelope.payload.path);
          return;
        case 'setTitle':
          view.setTitle(envelope.payload.title);
          return;
        case 'setFolderLabel':
          view.setFolderLabel(envelope.payload.label);
          return;
        case 'reveal':
          view.reveal(envelope.payload.column);
          return;
        case 'close':
          view.close();
          return;
      }
    }),
    platform.secrets.onDidChange((key) => endpoint.emit('secrets.changed', { key })),
    state.onDidUpdate((scope, key) => endpoint.publish('state', { scope, key, value: state[scope].get(key) })),
    trust.onDidChange(({ granted, revoked }) => endpoint.publish('trust', { keys: [...trust.trustedKeys()], granted, revoked })),
    platform.workspaceFolders.onDidChange(() => endpoint.publish('folders', { folders: platform.workspaceFolders.folders() })),
    platform.editor.onDidChangeActiveContext((context) => endpoint.publish('editor', editorPatch(context))),
    deps.language.onDidChange(() => endpoint.publish('language', { language: deps.language.current() })),
    ...(deps.clientNetwork ? [deps.clientNetwork.onDidChange((patch) => endpoint.publish('clientNetwork', patch))] : []),
    ...(deps.systemTheme ? [deps.systemTheme.onDidChange((patch) => endpoint.publish('systemTheme', patch))] : []),
    deps.power.onSuspend(() => endpoint.emit('power.suspend', {})),
    deps.power.onResume(() => endpoint.emit('power.resume', {})),
  ];

  return {
    init,
    terminalToggleChanged: () => {
      const next = deps.terminalToggle();
      if (next.shown === terminal.shown && next.shortcut === terminal.shortcut) return;
      terminal = next;
      endpoint.publish('terminal', { shown: next.shown, shortcut: next.shortcut });
    },
    adopt: (view, attach) => {
      relay(view);
      const attached = attach();
      publishViewState(view.panelId, view);
      return attached;
    },
    rejoinOnReady: (panelId, rejoin) => {
      if (views.has(panelId)) rejoins.set(panelId, rejoin);
    },
    adoptHeld: (view) => new Promise<HeldReady | false>((resolve) => {
      relay(view);
      holds.set(view.panelId, resolve);
      publishViewState(view.panelId, view);
    }),
    // A view core left open (its process ended without closing it) closes with it; a reload's retained states survive.
    dispose: () => {
      for (const subscription of subscriptions) subscription.dispose();
      diffs.clear();
      const left = [...views.values()];
      for (const panelId of [...views.keys()]) forget(panelId);
      for (const view of left) view.close();
    },
  };
}

// A diff title template with the file's current name where core put DIFF_TITLE_NAME.
function withFileName(template: LocalizedText, fileName: string): LocalizedText {
  const args = template.args?.map((arg) => (typeof arg === 'string' ? arg.split(DIFF_TITLE_NAME).join(fileName) : typeof arg === 'number' || 'number' in arg ? arg : withFileName(arg, fileName)));
  return args === undefined ? template : { ...template, args };
}

function editorPatch(context: ReturnType<HostPlatform['editor']['getActiveContext']>): CoreInit['mirrors']['editor'] {
  return context ? { context } : {};
}
