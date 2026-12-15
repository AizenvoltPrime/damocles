import { subscribeTree } from '../../../core/fsevents-hub';
import { nodeTreeWatchers } from '../../../core/link-index/node-tree-watch';
import { log } from '../../../core/logger';
import type { PlatformWithWorktrees, WorktreeHostServices } from '../../../core/worktrees/host';
import type { AppPaths } from '../../../platform/app-paths';
import type { DialogService } from '../../../platform/dialog-service';
import type { FileConfinement } from '../../../platform/file-confinement';
import type { FileWatcherFactory } from '../../../platform/file-watcher';
import type { LogSinkFactory } from '../../../platform/log-sink';
import type { NotificationService } from '../../../platform/notification-service';
import type { RemoteHost } from '../../../platform/remote-host';
import type { SettingsStore } from '../../../platform/settings-store';
import type { TrustService } from '../../../platform/trust-service';
import type { WalkSettings } from '../../../platform/walk-settings';
import type { WorkspaceFolders } from '../../../platform/workspace-folders';
import { DESIGN_PREVIEW_CLIENT_ABSENT } from '../../../shared/design-render';
import type { HostCapabilities } from '../../../shared/types/messages';
import { createCoreEndpoint, processActor, type CoreEndpoint, type CoreInit, type CoreProtocolError, type CoreTransport } from '../../core-protocol';
import { createClientSnapshots, createRemoteHost } from './clients';
import { createEditorProxy } from './editor';
import { createLanguageMirror } from './language';
import { createFoldersMirror, createStateMirror, createTrustMirror, type StateMirror } from './mirrored';
import { createCorePanels, type CorePanels } from './panels';
import { createClipboardProxy, createDialogsProxy, createLifecycleProxy, createNotificationsProxy, createSecretsProxy, createShellProxy, type ChatPrompts } from './proxied';
import { createWindowProxy } from './window';

/** The services core's process holds an instance of itself (docs/invariants.md "Platform boundary"). */
export interface CoreLocalServices {
  // a function of the OS core runs on, read on every handshake
  readonly capabilities: () => HostCapabilities;
  readonly settings: SettingsStore;
  readonly walkSettings: WalkSettings;
  readonly fileWatchers: FileWatcherFactory;
  readonly confinement: FileConfinement;
  readonly logSinks: LogSinkFactory;
  readonly paths: AppPaths;
}

/** What core's local services are built over: the channel, the init, and the mirrors and proxies of main's services. */
export interface CoreShared {
  readonly endpoint: CoreEndpoint;
  readonly init: CoreInit;
  readonly workspaceFolders: WorkspaceFolders;
  readonly trust: TrustService;
  readonly state: StateMirror;
  readonly notifications: NotificationService;
  // set only for a daemon's core
  readonly remote: RemoteHost | undefined;
}

export interface CorePlatform extends PlatformWithWorktrees {
  readonly dialogs: DialogService;
  readonly state: StateMirror;
  // the channel to main, which core's service (core-service.ts) serves main's requests on
  readonly endpoint: CoreEndpoint;
  readonly panels: CorePanels;
  readonly init: CoreInit;
  // Chromium's proxy for a URL, from main's session
  resolveProxy(url: string): Promise<string>;
  // Text input and quick picks render in a chat (WebviewPrompts), which the running ChatPanelProvider owns.
  setChatPrompts(prompts: ChatPrompts | undefined): void;
  // Worktree chats' services, built once core's source control exists; trust and Platform.worktrees read them from then on.
  setWorktrees(worktrees: WorktreeHostServices): void;
  // Rejects pending calls and stops reading the channel.
  dispose(): void;
}

/**
 * The engine's Platform: local services, mirrors of main's state and proxies of main's services, over one core channel.
 * init is main's first message as parseCoreInit parsed it; onViolation decides what a message outside the contract does.
 */
export function createCorePlatform(
  channel: CoreTransport,
  init: CoreInit,
  createLocal: (shared: CoreShared) => CoreLocalServices,
  onViolation?: (error: CoreProtocolError) => void,
): CorePlatform {
  // only a daemon names the client a request or panel message came from
  const endpoint = createCoreEndpoint(channel, (line) => log(line), onViolation, init.remote ? processActor : undefined);
  let worktrees: WorktreeHostServices | undefined;
  const trust = createTrustMirror(endpoint, init);
  const state = createStateMirror(endpoint, init);
  const workspaceFolders = createFoldersMirror(endpoint, init);
  const notifications = createNotificationsProxy(endpoint);
  const clients = createClientSnapshots(endpoint, init);
  // panels exists by the time a reply is spoken
  const remote = init.remote ? createRemoteHost(endpoint, { ...init, remote: init.remote }, clients, (host) => panels.idOf(host)) : undefined;
  const local = createLocal({ endpoint, init, workspaceFolders, trust, state, notifications, remote });
  const panels = createCorePanels({ endpoint, resourceRoot: local.paths.resourceRoot, merges: init.remote !== undefined });
  const secrets = createSecretsProxy(endpoint, init);
  const editor = createEditorProxy(endpoint, init, remote?.clients);
  const window = createWindowProxy(endpoint, init, panels, remote?.clients);
  const localization = createLanguageMirror(endpoint, init);
  let prompts: ChatPrompts | undefined;
  const owned = [panels, trust, state, workspaceFolders, secrets, editor, window, clients, localization, ...(remote ? [remote] : [])];
  return {
    get capabilities() {
      return local.capabilities();
    },
    settings: local.settings,
    walkSettings: local.walkSettings,
    secrets,
    state,
    trust,
    workspaceFolders,
    fileWatchers: local.fileWatchers,
    treeWatchers: nodeTreeWatchers((line) => log(line), { subscribe: subscribeTree }),
    confinement: local.confinement,
    notifications,
    paths: local.paths,
    appInfo: init.appInfo,
    ...(remote ? { remote } : {}),
    localization,
    clipboard: createClipboardProxy(endpoint),
    shell: createShellProxy(endpoint),
    dialogs: createDialogsProxy(endpoint, () => prompts),
    editor,
    window,
    lifecycle: createLifecycleProxy(endpoint),
    designPreview: {
      open: (panelId, designId, relPath) => endpoint.request('design.openPreview', { panelId, designId, relPath }).then(() => true, (err: unknown) => {
        if (err instanceof Error && err.message === DESIGN_PREVIEW_CLIENT_ABSENT) return false;
        throw err;
      }),
      changed: (designId, paths) => endpoint.emit('design.changed', { designId, paths }),
      capture: (designId, relPath, width, state, scale, signal) => endpoint.request('design.capture', { designId, relPath, width, state, scale }, signal),
      render: (designId, relPath, request, signal) => endpoint.request('design.render', { designId, relPath, ...request }, signal),
      probe: (designId, relPath, widths, state, sweepTo, signal) => endpoint.request('design.probe', { designId, relPath, widths, state, ...(sweepTo !== undefined ? { sweepTo } : {}) }, signal),
      journey: (designId, relPath, widths, state, steps, outline, signal) => endpoint.request('design.journey', { designId, relPath, widths, state, steps, outline }, signal),
      replayJourney: (panelId, designId, relPath, state, steps, reducedMotion, signal) => endpoint.request('design.replayJourney', { panelId, designId, relPath, state, steps, reducedMotion }, signal),
    },
    artifactPages: {
      open: (panelId, artifactId) => endpoint.request('artifacts.openTab', { panelId, artifactId }),
      changed: (event) => endpoint.emit('artifacts.changed', event),
      openGallery: (panelId) => endpoint.request('artifacts.openGallery', { panelId }),
      versionsChanged: (event) => endpoint.emit('artifacts.versionsChanged', event),
      check: (panelId, artifactId, state, signal) => endpoint.request('artifacts.check', { panelId, artifactId, state }, signal),
      render: (panelId, artifactId, request, state, signal) => endpoint.request('artifacts.render', { panelId, artifactId, ...request, state }, signal),
    },
    // a daemon's core relays its browser calls instead, with the root file it resolved (user.browser.tool's served)
    ...(init.remote ? {} : {
      browserServedFiles: {
        url: (chat, file) => {
          const viewId = panels.idOf(chat);
          if (viewId === undefined) return Promise.reject(new Error('The chat has no view'));
          return endpoint.request('browser.servedFileUrl', { viewId, ...file });
        },
      },
      endpointViaHost: {
        open: (params, signal) => endpoint.request('endpoint.viaHost.open', params, signal),
        write: (params, signal) => endpoint.request('endpoint.viaHost.write', params, signal),
        head: (params, signal) => endpoint.request('endpoint.viaHost.head', params, signal),
        read: (params, signal) => endpoint.request('endpoint.viaHost.read', params, signal),
        close: (params) => endpoint.request('endpoint.viaHost.close', params),
      },
    }),
    logSinks: local.logSinks,
    get worktrees() {
      if (!worktrees) throw new Error('Worktree services read before core built them');
      return worktrees;
    },
    endpoint,
    panels,
    init,
    resolveProxy: (url) => endpoint.request('network.resolveProxy', { url }),
    setChatPrompts: (next) => {
      prompts = next;
    },
    setWorktrees: (next) => {
      worktrees = next;
      trust.followRegistry(next.registry);
    },
    dispose: () => {
      endpoint.close('Damocles Core closed its channel');
      for (const service of owned) service.dispose();
    },
  };
}
