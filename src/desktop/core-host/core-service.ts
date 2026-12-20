import { promises as fsPromises } from 'node:fs';
import * as path from 'node:path';
import { ChatPanelProvider, flushCoreWrites } from '../../core/chat-panel';
import { pageFolderId } from '../../shared/page-folder-id';
import { TOOL_GROUP_SETTINGS } from '../../shared/types/tools';
import { isToolAsk } from '../../shared/types/artifacts';
import { announceLeaseRefusal, findStoredSessionHolder, leaseRefusalFor } from '../../core/chat-panel/session-ownership';
import { listMirroredSessions, mirroredProjectFolder, mirroredSessionFile } from '../../core/chat-panel/transcript-view';
import { sessionFileExistsFrom } from '../../core/chat-panel/session-file-presence';
import { currentHostPathOf } from '../../core/project-relocation/aliases';
import { currentRelocations } from '../../core/project-relocation/current';
import type { PanelManager } from '../../core/chat-panel/panel-manager';
import type { AttachedView, CompassViewsHandle, HostInstance } from '../../core/chat-panel/types';
import { log } from '../../core/logger';
import { createWindowsLinkRelay } from '../../core/link-index';
import { runCheckpointMaintenance, setCheckpointGitAvailability } from '../../core/pi-session/checkpoints';
import { setMcpSecretStorage } from '../../core/pi-session/mcp/mcp-auth';
import { PiRuntime } from '../../core/pi-session/pi-runtime';
import { withRecordedModelNames } from '../../core/pi-session/pi-models';
import { createEndpointExecute } from '../../core/pi-session/user-models';
import { SessionDesign, type PreparedDesignImport } from '../../core/design/session-design';
import { ArtifactWatches, chatArtifacts, flushArtifactStates, onArtifactListChanged, openPageFile, sendToChat, type PreparedArtifactImport } from '../../core/artifacts';
import { BundleTransfers } from '../../core/bundles';
import { designPreviewAnswer, readPreviewFile } from '../../core/design/design-preview';
import type { DesignPreviewAnswer } from '../../shared/types/design';
import type { StoredSession } from '../../shared/types/session';
import { isSafeAgentPathId } from '../../shared/agent-path-id';
import { getPiCodingAgent } from '../../core/pi-session/pi-loader';
import { writeSessionFile } from '../../core/pi-session/session-store/session-file-write';
import { BrowserServices, type BrowserService } from '../../core/browser';
import { resolveAddresses, type AddressResolver } from '../../core/browser/client-network-policy';
import { startClientNetworkProxy } from '../../core/browser/client-network-proxy';
import { createRemoteBrowsers } from './browser-relay';
import { signInStubOAuth } from '../../core/pi-session/e2e-stub-oauth';
import type { ChatActivity } from '../../core/pi-session/session-state';
import type { ForgeService } from '../../core/forge';
import type { ChatRepository } from '../../shared/forge/tools';
import type { ThemeAgentHost } from '../../core/pi-session/tools/theme-tools';
import { setupAutoDisable } from '../../core/voice/auto-disable';
import { e2eVoiceRecorder, fakeVoiceForE2e } from '../../core/voice/recorder';
import { settingsFolderOf, type FolderTarget } from '../../core/workspace-folders/folder-registry';
import type { Disposable } from '../../platform/disposable';
import type { PanelHost } from '../../platform/window-service';
import { holdsWorktreeSetup, isActiveActivity } from '../../shared/chat-retention';
import { FOREIGN_VIEW_MESSAGES, FOREIGN_VIEW_NOT_ATTACHED } from '../../shared/remote-user';
import type { WebviewToExtensionMessage, WorktreePhase } from '../../shared/types/messages';
import type { ChatEntry, FolderTargetEntry } from '../core-protocol';
import { CHAT_NOT_LOADED } from '../core-protocol/messages';
import { currentActor } from '../core-protocol/actor';
import { resolveChatTab } from './chat-tab-target';
import type { ChatFolderSource } from './local';
import type { CorePlatform } from './platform';
import type { FinishHolds } from './worktrees';

const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAINTENANCE_FIRST_DELAY_MS = 20_000;

// Compass tree views are VS Code UI; desktop has none.
const NO_COMPASS_VIEWS: CompassViewsHandle = {
  register: () => undefined,
  setActive: () => undefined,
  dispose: () => undefined,
};

/**
 * Damocles Core's side of the core protocol (docs/invariants.md "Desktop host"): builds the services src/vscode/extension.ts
 * activate builds, minus VS Code-only UI, serves main's requests, publishes the chats and folder targets main reads
 * synchronously, and reports what changed as events. A mirror delta goes out before the event or reply that depends on it.
 */
export interface CoreServiceOptions {
  // the settings folders of the loaded chats, which core's settings store reads
  readonly chatFolders: ChatFolderSource;
  // the holds worktree.beginFinish gives out, which core's finish actions require (core-host/worktrees.ts)
  readonly finishHolds: FinishHolds;
  // what core.shutdown disposes after ChatPanelProvider: source control, worktrees, the network, the stall monitor
  readonly teardown: () => Promise<void>;
  // settles once every log line written so far has landed
  readonly flushLogs: () => Promise<void>;
  // e2e.setPlatform: the platform core's capabilities read; undefined reads process.platform
  readonly setPlatform: (platform: NodeJS.Platform | undefined) => void;
  // this computer's core: the Git hosting accounts (core-host/forge.ts)
  readonly forge?: ForgeService;
  // a chat's repository for the GitHub and GitLab tools, read by this core's source control (core-host/forge-repository.ts)
  readonly forgeRepositories: (folder: string) => Promise<ChatRepository>;
  // this computer's core: the agent's theme tools (core-host/themes.ts)
  readonly themeTools?: ThemeAgentHost;
  // a project's chat list was read (catalog.list): its worktrees' merge facts are read again (core-host/worktrees.ts)
  readonly onChatList: (projectKey: string) => void;
}

export interface CoreService {
  // core.shutdown's steps, run once however often asked
  readonly shutdown: () => Promise<void>;
}

/**
 * Every loaded chat's header toggle follows the terminal pane: on a daemon's core each device's views follow that device's
 * window alone. A chat that loads later gets it with its ready.
 */
export function followTerminalPane(platform: Pick<CorePlatform, 'endpoint' | 'remote' | 'window'>, panelManager: Pick<PanelManager, 'broadcast'>): Disposable {
  const { remote } = platform;
  if (!remote) return platform.endpoint.onMirror('terminal', ({ shown, shortcut }) => panelManager.broadcast({ type: 'terminalShown', shown, shortcut }));
  return remote.clients.onDidChange(({ topic, clientId }) => {
    if (topic === 'clientTerminal' && clientId !== undefined) panelManager.broadcast({ type: 'terminalShown', ...platform.window.terminalToggle(clientId) }, clientId);
  });
}

export function startCoreService(platform: CorePlatform, options: CoreServiceOptions): CoreService {
  const { endpoint, panels } = platform;
  const subscriptions: Disposable[] = [];
  setCheckpointGitAvailability(platform.init.git.available ? { available: true } : { available: false, reason: platform.init.git.reason ?? '' });
  setMcpSecretStorage(platform.secrets);

  const provider = new ChatPanelProvider(platform, {
    subscriptions,
    createCompassViews: () => NO_COMPASS_VIEWS,
    ...(options.forge ? { forge: options.forge } : {}),
    forgeRepositories: options.forgeRepositories,
    ...(options.themeTools ? { themeTools: options.themeTools } : {}),
    // honored only with the e2e hooks on, as e2eForgeServers is
    ...(platform.init.e2eHooks && platform.init.e2eHuggingFaceUrl !== undefined ? { huggingFaceUrl: platform.init.e2eHuggingFaceUrl } : {}),
  });
  // e2e only: names the proxies resolve to fixed answers, each lookup taking the next one
  const fixedAnswers = new Map<string, { readonly answers: readonly (readonly string[])[]; next: number }>();
  const resolveForProxy: AddressResolver = (name) => {
    const fixed = fixedAnswers.get(name);
    if (!fixed) return resolveAddresses(name);
    const answer = fixed.answers[fixed.next % fixed.answers.length]!;
    fixed.next += 1;
    return Promise.resolve(answer.map((address) => ({ address, family: address.includes(':') ? 6 as const : 4 as const })));
  };
  // one browser context per authority: this core's own chats' and each remote host's (docs/invariants.md "Ports and the remote browser")
  const browsers = new BrowserServices(platform, provider.getBrowserService(), platform.init.e2eHooks ? (policy) => startClientNetworkProxy(policy, { resolve: resolveForProxy }) : undefined);
  for (const [authority, policy] of Object.entries(platform.init.mirrors.clientNetwork ?? {})) browsers.setClientNetwork(authority, policy);
  subscriptions.push(endpoint.onMirror('clientNetwork', ({ authority, allowedPorts, allowLocalNetwork }) => browsers.setClientNetwork(authority, { allowedPorts, allowLocalNetwork })));
  const remoteBrowsers = createRemoteBrowsers({
    browsers,
    foreign: (viewId) => {
      const host = panels.foreign(viewId);
      const authority = panels.foreignAuthority(viewId);
      return host && authority !== undefined ? { host, authority } : undefined;
    },
    pi: getPiCodingAgent,
    enabled: () => platform.settings.get<boolean>('damocles.browser.enabled', true),
  });
  // a page of this core's chat, or of a remote chat whose view this core holds a proxy for, in its authority's context
  const pageOwner = (viewId: string): { readonly host: PanelHost; readonly browser: BrowserService } | undefined => {
    const own = panels.get(viewId);
    if (own) return { host: own, browser: provider.getBrowserService() };
    const foreign = panels.foreign(viewId);
    const authority = panels.foreignAuthority(viewId);
    return foreign && authority !== undefined ? { host: foreign, browser: browsers.forAuthority(authority) } : undefined;
  };
  const panelManager = provider.getPanelManager();
  const registry = provider.getFolderRegistry();
  const catalog = provider.getSessionCatalog();
  const withModelNames = (rows: readonly StoredSession[]): StoredSession[] => withRecordedModelNames(rows, PiRuntime.exists ? PiRuntime.unlessRetired() : null);
  platform.setChatPrompts(provider.getWebviewPrompts());

  setupAutoDisable(provider.getVoiceService(), subscriptions, {
    onPanelsAllClosed: (callback: () => void) => panelManager.onAllPanelsClosed(callback),
  });
  const runSweep = (): void => {
    const retentionDays = platform.settings.get<number>('damocles.checkpoints.retentionDays', 30);
    runCheckpointMaintenance({ retentionDays }).catch((err: unknown) => {
      log(`[Checkpoints] maintenance sweep threw unexpectedly: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  const initial = setTimeout(runSweep, MAINTENANCE_FIRST_DELAY_MS);
  initial.unref();
  const timer = setInterval(runSweep, MAINTENANCE_INTERVAL_MS);
  timer.unref();
  subscriptions.push({ dispose: () => { clearTimeout(initial); clearInterval(timer); } });

  const targetEntry = (target: FolderTarget): FolderTargetEntry => {
    const branch = registry.branchOf(target.key);
    return {
      key: target.key,
      fsPath: target.fsPath,
      name: target.name,
      label: target.label,
      projectScope: target.projectScope,
      ...(target.ownerKey !== undefined ? { ownerKey: target.ownerKey } : {}),
      ...(branch !== undefined ? { branch } : {}),
    };
  };
  const publishFolders = (): void => {
    endpoint.publish('folderTargets', { defaultKey: registry.defaultTarget().key, targets: [...registry.targets(), ...registry.ownedFolders()].map(targetEntry) });
  };

  // the last entry published per core panel id, and the panels whose close is watched
  const published = new Map<string, string>();
  const watched = new Set<string>();
  // the last activity and worktree phase per core panel id, which an unload re-checks
  const activities = new Map<string, ChatActivity>();
  const phases = new Map<string, WorktreePhase>();
  const entryOf = (panelId: string, instance: HostInstance): ChatEntry | undefined => {
    const viewId = panels.idOf(instance.host);
    if (viewId === undefined) return undefined;
    const sessionId = instance.session.storedSessionId ?? undefined;
    const liveSessionId = sessionId === undefined ? instance.session.currentSessionId ?? undefined : undefined;
    const sessionBinding = instance.session.sessionBinding ?? undefined;
    const heldPrompt = panelManager.heldPrompt(panelId);
    const setup = panelManager.setupOf(panelId);
    const settingsFolder = settingsFolderOf(instance.folder);
    return {
      panelId,
      viewId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(instance.restoreRetry !== undefined ? { restoring: instance.restoreRetry } : {}),
      hasConversation: instance.session.hasConversation(),
      folder: targetEntry(instance.folder),
      ...(settingsFolder ? { settingsFolder: { path: settingsFolder.path, ...(settingsFolder.personalPath !== undefined ? { personalPath: settingsFolder.personalPath } : {}) } } : {}),
      ...(heldPrompt !== undefined ? { heldPrompt } : {}),
      permissions: instance.permissionHandler.getPermissions(),
      ...(setup ? { setup } : {}),
      ...(liveSessionId !== undefined ? { liveSessionId } : {}),
      ...(sessionBinding !== undefined ? { sessionBinding } : {}),
    };
  };
  // the chatAttachments mirror's last value per chat, which a change must differ from to publish
  const publishedAttachments = new Map<string, string>();
  const publishAttachments = (panelId: string): void => {
    const held = panelManager.draftAttachments(panelId);
    if (!held || !published.has(panelId)) return;
    const patch = { panelId, pending: held.pending, ...(held.refused.length > 0 ? { refused: held.refused } : {}) };
    const json = JSON.stringify(patch);
    if (publishedAttachments.get(panelId) === json) return;
    publishedAttachments.set(panelId, json);
    endpoint.publish('chatAttachments', patch);
  };
  const forget = (panelId: string): void => {
    activities.delete(panelId);
    phases.delete(panelId);
    watched.delete(panelId);
    publishedAttachments.delete(panelId);
    if (published.delete(panelId)) endpoint.publish('chats', { panelId });
  };
  const publishChat = (panelId: string): void => {
    // every session bind, a folder switch's included, may change what settings folders the loaded chats read
    options.chatFolders.changed();
    const instance = panelManager.getPanels().get(panelId);
    const entry = instance ? entryOf(panelId, instance) : undefined;
    if (!instance || !entry) {
      forget(panelId);
      return;
    }
    if (!watched.has(panelId)) {
      watched.add(panelId);
      instance.host.onDispose(() => forget(panelId));
    }
    const json = JSON.stringify(entry);
    if (published.get(panelId) === json) return;
    const added = !published.has(panelId);
    published.set(panelId, json);
    endpoint.publish('chats', { panelId, entry });
    // after the entry, which a client's attachments of a chat follow
    if (added) publishAttachments(panelId);
  };
  const publishHost = (host: PanelHost | undefined): void => {
    for (const [panelId, instance] of panelManager.getPanels()) if (instance.host === host) publishChat(panelId);
  };
  const panelOfView = (viewId: string): [string, HostInstance] | undefined => {
    const host = panels.get(viewId);
    return host === undefined ? undefined : [...panelManager.getPanels()].find(([, instance]) => instance.host === host);
  };
  const requireInstance = (panelId: string): HostInstance => {
    const instance = panelManager.getPanels().get(panelId);
    if (!instance) throw new Error(CHAT_NOT_LOADED);
    return instance;
  };

  subscriptions.push(
    registry.onDidChange(publishFolders),
    registry.onDidChangeOwned(publishFolders),
    // recorded before publishChat, which forgets a closed chat's entry
    panelManager.onActivity((panelId, activity) => {
      activities.set(panelId, activity);
      publishChat(panelId);
      const sessionId = panelManager.getPanels().get(panelId)?.session.storedSessionId ?? undefined;
      endpoint.emit('chat.activity', { panelId, activity, ...(sessionId !== undefined ? { sessionId } : {}) });
    }),
    panelManager.onTurnSettled((panelId, outcome) => {
      publishChat(panelId);
      endpoint.emit('chat.turnSettled', { panelId, outcome });
    }),
    panelManager.onChatChanges((panelId, totals, generation) => endpoint.emit('chat.changes', { panelId, totals, generation })),
    panelManager.onUsageThreshold((crossing) => endpoint.emit('chat.usageThreshold', { crossing })),
    panelManager.onDidChangeWorktreeState((event) => {
      phases.set(event.panelId, event.state.phase);
      publishChat(event.panelId);
      endpoint.emit('chat.worktreeState', { event });
    }),
    panelManager.onAllPanelsClosed(() => endpoint.emit('chat.allClosed', {})),
    // main keeps a chat whose restore waits for a stale lease as restoring, so retention leaves it loaded
    panelManager.onRestoreRetry(publishChat),
    // published as each change lands, so a crash right after it still reopens the chat with it
    panelManager.onPermissionsChanged(publishChat),
    panelManager.onSetupChanged(publishChat),
    panelManager.onAttachmentsChanged(publishAttachments),
    // after the entry naming no stored session, which main reads first
    panelManager.onConversationCleared((panelId, replacedSessionId) => {
      publishChat(panelId);
      endpoint.emit('chat.cleared', { panelId, replacedSessionId });
    }),
    catalog.onDidChange((change) => endpoint.emit('catalog.changed', change.projectKey !== undefined ? { projectKey: change.projectKey } : {})),
    followTerminalPane(platform, panelManager),
  );
  publishFolders();
  options.chatFolders.set(() => [...panelManager.getPanels().values()].flatMap((instance) => settingsFolderOf(instance.folder) ?? []));

  const { finishHolds } = options;
  const settingsViews = new Map<number, { readonly panelId: string; readonly view: AttachedView; readonly handle: Disposable }>();
  const routed: string[] = [];
  let shutdown: Promise<void> | undefined;
  // e2e.holdShutdown: the next core.shutdown never settles
  let holdShutdown = false;

  const shutdownCore = (): Promise<void> => {
    if (holdShutdown) return new Promise<void>(() => undefined);
    shutdown ??= (async () => {
      // Every step runs after a failed one, so core's config writes and log lines still land; the first failure is the reply.
      const failures: unknown[] = [];
      const settle = async (...steps: Promise<unknown>[]): Promise<void> => {
        for (const outcome of await Promise.allSettled(steps)) if (outcome.status === 'rejected') failures.push(outcome.reason);
      };
      const runtimeDisposed = PiRuntime.exists ? PiRuntime.disposeInstance() : Promise.resolve();
      await settle(provider.dispose(), runtimeDisposed, browsers.dispose());
      for (const subscription of subscriptions.reverse()) subscription.dispose();
      finishHolds.dispose();
      platform.setChatPrompts(undefined);
      await settle(options.teardown());
      await settle(flushCoreWrites(), flushArtifactStates());
      for (const err of failures) log(`[core] shutdown step failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      log('Damocles core disposed');
      await options.flushLogs();
      if (failures.length > 0) throw failures[0];
    })();
    return shutdown;
  };
  endpoint.serve('core.shutdown', shutdownCore);
  endpoint.serve('chats.restore', async ({ viewId, folderKey, permissions }) => {
    const host = panels.attach(viewId);
    await provider.restorePanel(host, folderKey, permissions);
    publishHost(host);
  });
  // only this computer's core, and only a file of the session mirror, which is checked here again
  endpoint.serve('chats.openTranscript', async ({ viewId, hostId, file }) => {
    if (platform.init.remote) throw new Error('A remote core shows no mirrored transcript');
    const mirrored = await mirroredSessionFile(path.dirname(platform.init.logs.dir), hostId, file);
    if (!mirrored) throw new Error('The transcript is not a file of the session mirror');
    provider.openTranscript(panels.attach(viewId), mirrored.path, mirrored.sessionId);
  });
  // only this computer's core, and only a project folder of the session mirror, which is checked here again
  endpoint.serve('chats.listMirrored', async ({ hostId, folder, query, os, project }) => {
    if (platform.init.remote) throw new Error('A remote core lists no session mirror');
    const mirrored = await mirroredProjectFolder(path.dirname(platform.init.logs.dir), hostId, folder);
    if (mirrored === undefined) throw new Error('The folder is not a project folder of the session mirror');
    // a session names its folders as they were; this computer's journal knows the host's moves since
    return mirrored === null ? [] : withModelNames(await listMirroredSessions(mirrored, query ?? '', os ?? process.platform, (named, recordedAt) => currentHostPathOf(currentRelocations().aliases, hostId, named, recordedAt), project));
  });
  endpoint.serve('chats.startInWorktree', async ({ viewId, projectKey, worktreeId, permissions }) => {
    const host = panels.attach(viewId);
    publishChat(await provider.startInWorktree(host, projectKey, worktreeId, permissions));
  });
  endpoint.serve('chats.whenSetUp', async ({ viewId }) => {
    const host = panels.get(viewId);
    if (!host) return;
    await panelManager.whenSetUp(host);
    publishHost(host);
  });
  endpoint.serve('chats.sessionFileExists', ({ viewId, sessionId }) => {
    const found = panelOfView(viewId);
    if (!found) throw new Error('The chat is not loaded');
    return sessionFileExistsFrom(found[1].folder.fsPath, sessionId);
  });
  endpoint.serve('chats.setWorktreeOptIn', async ({ panelId, startRef, bringChanges }) => {
    await panelManager.setWorktreeOptIn(panelId, { startRef, bringChanges });
    publishChat(panelId);
  });
  endpoint.serve('chats.restoreDraft', ({ panelId, content }) => panelManager.restoreDraft(panelId, [...content] as Parameters<typeof panelManager.restoreDraft>[1]));
  endpoint.serve('chats.restoreAttachments', async ({ panelId, pending, refused, replace }) => {
    requireInstance(panelId);
    await panelManager.restoreAttachments(panelId, pending, refused ?? [], replace === true);
  });
  endpoint.serve('chats.keepUndelivered', async ({ panelId }) => {
    requireInstance(panelId);
    return panelManager.keepUndelivered(panelId);
  });
  endpoint.serve('chats.takeNewChatDefaults', async ({ panelId }) => {
    const taken = await panelManager.takeNewChatDefaults(panelId);
    publishChat(panelId);
    return taken;
  });
  endpoint.serve('chats.restoreSetup', async ({ panelId, setup }) => {
    const refused = await panelManager.restoreSetup(panelId, setup);
    publishChat(panelId);
    return { refused };
  });
  // A saved file: page of one of this core's own chats reopens through its session's served files, after the ready that
  // restores its stored conversation; a foreign view's file: page has no resolver, so isNavigableUrl skips it.
  const restoredPageTarget = async (viewId: string, url: string): Promise<{ readonly url: string } | { readonly refused: string }> => {
    const panelId = panelOfView(viewId)?.[0];
    if (panelId === undefined) return { refused: 'its chat is not loaded' };
    await panelManager.whenReadied(panelId);
    const session = panelManager.getPanels().get(panelId)?.session;
    return session ? session.browserRestoreTarget(url) : { refused: 'its chat closed' };
  };
  const reopenPages = async (viewId: string, urls: readonly string[], activePage: number | undefined, ids: readonly string[] | undefined): Promise<readonly number[]> => {
    // a chat closed while its restore ran has no tabs left to restore into
    const owner = pageOwner(viewId);
    return owner ? owner.browser.restoreChatPages(owner.host, urls, activePage, panels.get(viewId) ? (url) => restoredPageTarget(viewId, url) : undefined, ids) : [];
  };
  endpoint.serve('chats.restorePages', async ({ viewId, urls, activePage, ids }) => {
    await reopenPages(viewId, urls, activePage, ids);
  });
  endpoint.serve('chats.reopenPages', async ({ viewId, urls, activePage, ids }) => ({ deferred: await reopenPages(viewId, urls, activePage, ids) }));
  endpoint.serve('chats.mention', async ({ panelId, target }) => {
    await panelManager.mentionFile(panelId, target);
  });
  endpoint.serve('chats.addAttachment', async ({ panelId, attachment, prompt }) => {
    if (!panelManager.addTerminalAttachment(panelId, attachment)) return false;
    if (prompt !== undefined) await panelManager.appendToComposer(panelId, prompt);
    return true;
  });
  endpoint.serve('chats.handOff', ({ panelId, to }) => panelManager.chatMove(panelId, to));
  endpoint.serve('chats.open', () => provider.show());
  endpoint.serve('chats.newSession', () => provider.newSession());
  endpoint.serve('chats.cancelSession', () => provider.cancelSession());
  endpoint.serve('chats.stop', async ({ panelId }) => {
    log(`[core] stopping chat ${panelId}'s turn for a client`);
    await requireInstance(panelId).session.interrupt();
  });
  endpoint.serve('chats.postToActive', ({ message }) => {
    panelManager.postToActivePanel(message as Parameters<typeof panelManager.postToActivePanel>[0]);
  });
  endpoint.serve('chats.post', ({ panelId, message }) => {
    const instance = panelManager.getPanels().get(panelId);
    if (instance) panelManager.postMessage(instance.host, message as Parameters<typeof panelManager.postMessage>[1]);
  });
  endpoint.serve('chats.deliver', async ({ panelId, selected, chats, message }) => {
    const target = await resolveChatTab({
      panels: () => panelManager.getPanels(),
      selected: () => (selected === undefined ? undefined : panels.get(selected)),
      chats: () => chats.map((viewId) => panels.get(viewId)),
      openChat: () => panelManager.show(),
    }, panelId);
    panelManager.postMessage(target.host, message as Parameters<typeof panelManager.postMessage>[1]);
    return target.panelId;
  });
  endpoint.serve('chats.whenReady', async ({ panelId }) => {
    const instance = panelManager.getPanels().get(panelId);
    if (!instance) return false;
    await instance.webviewReady;
    return panelManager.getPanels().get(panelId) === instance;
  });
  // main's retention rule (chat-pool.ts), re-checked against core's state: active, holding pages, restoring or setting up
  endpoint.serve('chats.unload', ({ viewId, empty }) => {
    const found = panelOfView(viewId);
    if (!found) return false;
    const [panelId, instance] = found;
    if (isActiveActivity(activities.get(panelId)) || holdsWorktreeSetup(phases.get(panelId))) return false;
    if (instance.restoreRetry !== undefined || provider.getBrowserService().holdsPages(instance.host)) return false;
    if (empty && (instance.session.hasConversation() || instance.session.storedSessionId !== null)) return false;
    instance.host.close();
    return true;
  });
  endpoint.serve('chats.promptTarget', async () => (await panelManager.promptTarget(undefined))?.panelId);
  endpoint.serve('chats.whenFolderReleased', ({ fsPath }) => panelManager.whenFolderReleased(fsPath));
  endpoint.serve('chats.whenWorktreeDiscarded', ({ panelId }) => panelManager.whenWorktreeDiscarded(panelId));
  // a moved project folder's relocation (docs/invariants.md "Project relocation")
  const relocations = provider.getProjectRelocations();
  const publishRelocations = (): void => endpoint.publish('relocations', { records: relocations.views() });
  subscriptions.push(relocations.onDidChange(publishRelocations));
  publishRelocations();
  endpoint.serve('projects.relocationPreflight', (request) => relocations.preflight(request));
  endpoint.serve('projects.relocate', (request) => relocations.relocate(request));
  endpoint.serve('projects.relocationRetry', ({ id }) => relocations.retry(id));
  endpoint.serve('projects.relocationAbandon', async ({ id }) => {
    const refusal = await relocations.abandon(id);
    return refusal ? { refusal } : { abandoned: true as const };
  });
  endpoint.serve('projects.relocationsFrom', ({ keys }) => relocations.relocationsFrom(keys));
  endpoint.serve('projects.applyHostState', ({ id }) => relocations.applyHostState(id));
  endpoint.serve('projects.movedFrom', ({ to }) => relocations.movedFrom(to));
  // this computer's journal records a host project's move for /stats; a daemon's core writes none of this computer's files
  if (!platform.init.remote) endpoint.serve('projects.addHostAlias', (alias) => relocations.addHostAlias(alias));
  endpoint.serve('chats.projectBusy', ({ projectKey }) => [...panelManager.getPanels()].some(([panelId, instance]) =>
    (instance.folder.ownerKey ?? instance.folder.key) === projectKey && (instance.session.processing || isActiveActivity(activities.get(panelId)))));
  endpoint.serve('chats.leaseRefusal', ({ sessionId, announce }) => {
    // A local open shows the chat holding the conversation, since its claim refuses a second panel; a remote core's view joins it (views.join).
    const holder = announce && !platform.init.remote ? findStoredSessionHolder(panelManager.getPanels(), undefined, sessionId) : undefined;
    if (holder) {
      holder.host.reveal();
      return true;
    }
    const refusal = leaseRefusalFor(sessionId);
    if (!refusal) return false;
    if (announce) {
      announceLeaseRefusal(platform.notifications, refusal, {
        takeover: {
          sessionId,
          canOpen: () => shutdown === undefined,
          open: async () => endpoint.emit('chat.takeover', { sessionId }),
        },
      });
    }
    return true;
  });
  endpoint.serve('catalog.list', async ({ projectKey, complete }) => {
    options.onChatList(projectKey);
    return withModelNames(await (complete ? catalog.listComplete(projectKey) : catalog.list(projectKey)));
  });
  endpoint.serve('catalog.search', async ({ projectKey, query }) => withModelNames(await catalog.search(projectKey, query)));
  endpoint.serve('catalog.rename', ({ sessionId, name }) => catalog.rename(sessionId, name));
  endpoint.serve('catalog.tag', ({ sessionId, tag }) => catalog.tag(sessionId, tag));
  endpoint.serve('catalog.delete', ({ sessionId, deleteArtifacts, quiet }) => catalog.delete(sessionId, { deleteArtifacts: deleteArtifacts === true, quiet: quiet === true }));
  endpoint.serve('sessionFiles.write', ({ path: filePath, bytes, expectedSha256 }) => writeSessionFile(filePath, bytes, expectedSha256));
  endpoint.serve('folders.setDefault', async ({ key }) => {
    await registry.setDefault(key);
  });
  endpoint.serve('browser.newPage', ({ chatViewId, url }) => {
    const owner = pageOwner(chatViewId);
    if (!owner) throw new Error(CHAT_NOT_LOADED);
    return owner.browser.openNewPageForChat(owner.host, url);
  });
  endpoint.serve('browser.useClientCertificate', ({ origin, filter, pageIds }) => {
    const pageIdOf = pageIds && ((panel: PanelHost): string | undefined => {
      const viewId = panels.idOf(panel);
      return viewId !== undefined && Object.hasOwn(pageIds, viewId) ? pageIds[viewId] : undefined;
    });
    return provider.getBrowserService().useClientCertificate(origin, filter, pageIdOf);
  });
  // only a design a chat of this core holds, so main never names an arbitrary folder
  const heldDesign = (designId: string): string | undefined => (isSafeAgentPathId(designId) ? SessionDesign.heldFolderOf(designId) : undefined);
  endpoint.serve('design.read', async ({ designId, relPath }) => {
    const folder = heldDesign(designId);
    return folder === undefined ? undefined : readPreviewFile(folder, designId, relPath);
  });
  const previewAnswer = async (designId: string, relPath: string): Promise<DesignPreviewAnswer> => {
    const folder = heldDesign(designId);
    if (folder === undefined) return undefined;
    const answer = await designPreviewAnswer(folder, relPath);
    return answer && !('missing' in answer) ? { ...answer, tweaks: SessionDesign.tweaksOf(designId) } : answer;
  };
  endpoint.serve('design.info', async ({ designId, relPath }) => {
    const answer = await previewAnswer(designId, relPath);
    return answer && !('missing' in answer) ? answer : undefined;
  });
  endpoint.serve('design.previewAnswer', ({ designId, relPath }) => previewAnswer(designId, relPath));
  endpoint.serve('design.markup', ({ panelId, png, json }) => requireInstance(panelId).session.sendDesignMarkup(png, json));
  endpoint.serve('design.tweak', ({ panelId, tweakId, value }) => requireInstance(panelId).session.keepDesignTweak(tweakId, value));
  endpoint.serve('design.previewScreen', ({ path: screenPath }) => panelManager.previewDesignScreen(screenPath));
  // main names a chat and an artifact, never a folder; the chat's own session decides what it may open
  const artifactWatches = new ArtifactWatches({ fileWatchers: platform.fileWatchers, changed: (change) => endpoint.emit('artifacts.changed', change) });
  const leaseHolders = new Set<string>();
  subscriptions.push({ dispose: () => artifactWatches.dispose() });
  // A restored chat claims its stored session, which names its artifacts, when its webview's first ready is handled (after
  // chats.restore answered), so each check waits for that; a chat that closes first settles the wait and is refused.
  const readiedInstance = async (panelId: string): Promise<HostInstance> => {
    requireInstance(panelId);
    await panelManager.whenReadied(panelId);
    return requireInstance(panelId);
  };
  endpoint.serve('artifacts.read', async ({ panelId, artifactId, relPath }) => (await readiedInstance(panelId)).session.artifacts.read(artifactId, relPath));
  endpoint.serve('artifacts.info', async ({ panelId, artifactId }) => (await readiedInstance(panelId)).session.artifacts.info(artifactId));
  endpoint.serve('artifacts.thumbnailPut', async ({ panelId, artifactId, jpeg }) => (await readiedInstance(panelId)).session.artifacts.putThumbnail(artifactId, jpeg));
  // an imported page's lines only fill the composer; the session decides which from meta.json
  endpoint.serve('artifacts.fixWithAgent', async ({ panelId, artifactId, lines }) => {
    const fix = await (await readiedInstance(panelId)).session.fixArtifactWithAgent(artifactId, lines);
    if (!('composer' in fix)) return fix;
    await panelManager.appendToComposer(panelId, fix.composer);
    return { sent: 'composer' as const };
  });
  // a page's actions after a click main observed (docs/artifacts.md "Page actions"); the session reads meta.json and checks the chat may open the artifact
  endpoint.serve('artifacts.sendToChat', async ({ panelId, artifactId, text }) => {
    const { session } = await readiedInstance(panelId);
    return sendToChat({
      target: () => session.artifacts.fixTarget(artifactId),
      composer: (composed) => panelManager.appendToComposer(panelId, composed),
      queue: (title, prompt) => session.queuePagePrompt(title, prompt),
    }, artifactId, text);
  });
  endpoint.serve('artifacts.openFile', async ({ panelId, artifactId, path: relPath, line }) => {
    const instance = await readiedInstance(panelId);
    return openPageFile({
      mayOpen: () => instance.session.artifacts.mayOpen(artifactId),
      chatFolder: instance.folder.fsPath,
      mention: { folders: registry, confinement: platform.confinement, trust: platform.trust },
      open: (file, line) => platform.editor.openFile(file, { line, preview: false }),
    }, artifactId, relPath, line);
  });
  endpoint.serve('artifacts.model', async ({ panelId, artifactId, prompt, system, maxTokens }, signal) => {
    const { session } = await readiedInstance(panelId);
    const request = { prompt, ...(system !== undefined ? { system } : {}), ...(maxTokens !== undefined ? { maxTokens } : {}) };
    return session.artifactModelCall(artifactId, request, {
      // a model call asks only for model calls
      opened: (promptId) => endpoint.emit('artifacts.accessRequest', { panelId, artifactId, promptId, access: { kind: 'model' } }),
      closed: (promptId) => endpoint.emit('artifacts.accessClosed', { panelId, artifactId, promptId }),
    }, signal);
  });
  endpoint.serve('artifacts.toolCall', async ({ panelId, artifactId, callId, name, input }, signal) => {
    const { session } = await readiedInstance(panelId);
    return session.artifactToolCall(artifactId, callId, name, input, {
      opened: (promptId, { artifactId: _artifact, title: _title, ...ask }) => {
        // a tool call asks only for its tool
        if (isToolAsk(ask)) endpoint.emit('artifacts.toolAccessRequest', { panelId, artifactId, promptId, callId, ...ask });
      },
      closed: (promptId) => endpoint.emit('artifacts.accessClosed', { panelId, artifactId, promptId }),
    }, signal);
  });
  endpoint.serve('artifacts.accessAnswer', ({ panelId, promptId, allowed }) => {
    if (!requireInstance(panelId).permissionHandler.answerArtifactAccess(promptId, allowed)) log('[CoreService] access answer %s of panel %s came after its prompt closed', promptId, panelId);
  });
  endpoint.serve('artifacts.accessReset', async ({ panelId, artifactId }) => (await readiedInstance(panelId)).session.artifacts.resetAccess(artifactId));
  // model calls in `grants`, tools in `tools`, which an older client's parser drops
  endpoint.serve('artifacts.access', async ({ panelId, artifactId }) => {
    const { grants } = await (await readiedInstance(panelId)).session.artifacts.access(artifactId);
    const tools = grants.filter((grant) => grant.kind === 'tool');
    return { grants: grants.filter((grant) => grant.kind === 'model'), ...(tools.length > 0 ? { tools } : {}) };
  });
  endpoint.serve('artifacts.stateGet', async ({ panelId, artifactId, key }) => (await readiedInstance(panelId)).session.artifacts.stateGet(artifactId, key));
  endpoint.serve('artifacts.stateSet', async ({ panelId, artifactId, key, json }) => (await readiedInstance(panelId)).session.artifacts.stateSet(artifactId, key, json));
  endpoint.serve('artifacts.stateRemove', async ({ panelId, artifactId, key }) => (await readiedInstance(panelId)).session.artifacts.stateRemove(artifactId, key));
  endpoint.serve('artifacts.stateKeys', async ({ panelId, artifactId }) => (await readiedInstance(panelId)).session.artifacts.stateKeys(artifactId));
  endpoint.serve('artifacts.stateClear', async ({ panelId, artifactId }) => (await readiedInstance(panelId)).session.artifacts.stateClear(artifactId));
  const artifactChatsOf = provider.artifactChats();
  endpoint.serve('artifacts.list', async ({ panelId }) => (await readiedInstance(panelId)).session.artifacts.list(artifactChatsOf));
  endpoint.serve('artifacts.thumbnail', async ({ panelId, artifactId }) => {
    const jpeg = await (await readiedInstance(panelId)).session.artifacts.thumbnailBytes(artifactId);
    return jpeg === undefined ? undefined : { jpeg };
  });
  endpoint.serve('artifacts.delete', async ({ panelId, artifactId }) => (await readiedInstance(panelId)).session.artifacts.delete(artifactId));
  endpoint.serve('artifacts.attach', async ({ panelId, artifactId }) => {
    const attachment = await (await readiedInstance(panelId)).session.artifacts.attachment(artifactId);
    if (!attachment) throw new Error(`The chat may not open artifact ${artifactId}`);
    panelManager.addArtifactAttachment(panelId, attachment);
  });
  endpoint.serve('artifacts.ofSession', async ({ sessionId }) => {
    if (!platform.artifactPages || pageFolderId(sessionId, 'a') === undefined || platform.settings.get<boolean>(TOOL_GROUP_SETTINGS.artifacts, true) !== true) return { count: 0, titles: [] };
    const { count, titles } = await chatArtifacts(sessionId);
    return { count, titles };
  });
  endpoint.serve('artifacts.history', async ({ panelId, artifactId }) => (await readiedInstance(panelId)).session.artifacts.history(artifactId, artifactChatsOf));
  endpoint.serve('artifacts.restore', async ({ panelId, artifactId, version }) => (await readiedInstance(panelId)).session.artifacts.restore(artifactId, version));
  endpoint.serve('artifacts.pruneVersions', async ({ panelId, artifactId, olderThan }) => (await readiedInstance(panelId)).session.artifacts.pruneVersions(artifactId, olderThan));
  endpoint.serve('artifacts.userSaved', async ({ panelId, path: savedPath }) => (await readiedInstance(panelId)).session.artifacts.userSaved(savedPath));
  // bundles live in this core's memory between main's chunked calls; an import is checked for and committed to one chat
  type HeldImport = { readonly panelId: string } & ({ readonly kind: 'artifact'; readonly prepared: PreparedArtifactImport } | { readonly kind: 'design'; readonly prepared: PreparedDesignImport });
  const bundleTransfers = new BundleTransfers<HeldImport>();
  // a commit takes only an import prepared for its own kind and chat, so one naming another chat leaves it held
  const importFor = <K extends HeldImport['kind']>(kind: K, panelId: string) => (held: HeldImport): held is Extract<HeldImport, { readonly kind: K }> =>
    held.kind === kind && held.panelId === panelId;
  endpoint.serve('design.versions', async ({ panelId, designId }) => (await readiedInstance(panelId)).session.design.designVersions(designId));
  endpoint.serve('design.exportStart', async ({ panelId, designId, version, includeReferences }, signal) => {
    const made = await (await readiedInstance(panelId)).session.design.exportDesign(designId, version, includeReferences, platform.init.appInfo.version, signal);
    if (!made || 'refused' in made) return made;
    signal.throwIfAborted();
    return { ...bundleTransfers.offer(made.bytes), fileName: made.fileName };
  });
  endpoint.serve('design.exportPages', async ({ panelId, designId, version, screens, includeStates, exportId }, signal) => {
    const progress = (built: number, total: number, page: string): void => endpoint.emit('design.exportPages.progress', { exportId, built, total, page });
    const made = await (await readiedInstance(panelId)).session.design.exportPages(designId, version, screens, includeStates, progress, signal);
    if (!made || 'refused' in made) return made;
    // the zip is dropped unheld when the asker gave up while it was written
    signal.throwIfAborted();
    return { ...bundleTransfers.offer(made.bytes), fileName: made.fileName };
  });
  subscriptions.push({ dispose: () => bundleTransfers.dispose() });
  endpoint.serve('artifacts.exportStart', async ({ panelId, artifactId, format, includeState, look }) => {
    const { artifacts } = (await readiedInstance(panelId)).session;
    const made = await artifacts.exportArtifact(artifactId, format === 'html' ? { format, includeState, ...(look ? { look } : {}) } : { format, includeState, appVersion: platform.init.appInfo.version });
    if (!made || 'refused' in made) return made;
    return { ...bundleTransfers.offer(made.bytes), fileName: made.fileName };
  });
  endpoint.serve('bundles.chunk', ({ transferId, index }) => {
    const bytes = bundleTransfers.chunk(transferId, index);
    return bytes === undefined ? undefined : { bytes };
  });
  endpoint.serve('bundles.end', ({ transferId }) => bundleTransfers.end(transferId));
  endpoint.serve('bundles.importStart', ({ size }) => bundleTransfers.startImport(size));
  endpoint.serve('bundles.importChunk', ({ importId, index, bytes }) => bundleTransfers.importChunk(importId, index, bytes));
  endpoint.serve('bundles.importPrepare', async ({ importId, panelId, fileName }) => {
    const bytes = bundleTransfers.takeReceived(importId);
    if (!bytes) return undefined;
    try {
      const { summary, prepared } = await (await readiedInstance(panelId)).session.artifacts.prepareImport(bytes, fileName);
      if (prepared) bundleTransfers.prepared(importId, { kind: 'artifact', prepared, panelId });
      else bundleTransfers.cancel(importId);
      return summary;
    } catch (err) {
      bundleTransfers.cancel(importId);
      throw err;
    }
  });
  endpoint.serve('bundles.importCommit', async ({ importId, panelId }) => {
    const held = bundleTransfers.takePrepared(importId, importFor('artifact', panelId));
    if (!held) return undefined;
    return (await readiedInstance(panelId)).session.artifacts.commitImport(held.prepared);
  });
  endpoint.serve('design.importPrepare', async ({ importId, panelId, fileName }) => {
    const bytes = bundleTransfers.takeReceived(importId);
    if (!bytes) return undefined;
    try {
      const { summary, prepared } = await (await readiedInstance(panelId)).session.design.prepareImport(bytes, fileName);
      if (prepared) bundleTransfers.prepared(importId, { kind: 'design', prepared, panelId });
      else bundleTransfers.cancel(importId);
      return summary;
    } catch (err) {
      bundleTransfers.cancel(importId);
      throw err;
    }
  });
  endpoint.serve('design.importCommit', async ({ importId, panelId }) => {
    const held = bundleTransfers.takePrepared(importId, importFor('design', panelId));
    if (!held) return undefined;
    return (await readiedInstance(panelId)).session.design.commitImport(held.prepared);
  });
  endpoint.serve('bundles.importCancel', ({ importId }) => bundleTransfers.cancel(importId));
  subscriptions.push(onArtifactListChanged((projectKey) => endpoint.emit('artifacts.listChanged', { projectKey })));
  endpoint.serve('artifacts.watch', async ({ panelId, artifactId, lease }) => {
    if (!lease) {
      artifactWatches.lease(panelId, artifactId, false);
      return;
    }
    const checked = await readiedInstance(panelId);
    if (!(await checked.session.artifacts.mayOpen(artifactId))) throw new Error(`The chat may not open artifact ${artifactId}`);
    // a chat closed during the check never runs a dispose listener added now, so it gets no lease
    const instance = requireInstance(panelId);
    if (instance !== checked) throw new Error(CHAT_NOT_LOADED);
    if (!leaseHolders.has(panelId)) {
      leaseHolders.add(panelId);
      instance.host.onDispose(() => {
        leaseHolders.delete(panelId);
        artifactWatches.dropHolder(panelId);
      });
    }
    artifactWatches.lease(panelId, artifactId, true);
  });
  endpoint.serve('user.browser.tool', (params, signal) => remoteBrowsers.tool(params, signal));
  endpoint.serve('user.browser.release', ({ authority, agentScope }) => (agentScope ? remoteBrowsers.release(authority, agentScope) : remoteBrowsers.releaseAuthority(authority)));
  // this computer's user scope for remote chats: main asks only this core, and checks every answer before it leaves
  endpoint.serve('user.resolveCredential', ({ provider, force }) => PiRuntime.get().resolveCredentialForBroker(provider, force === true));
  // the daemon stamps the pushing client as the actor, so the token lands only in that client's broker entries
  endpoint.serve('user.credentials.push', ({ provider, credential }) => PiRuntime.get().acceptPushedCredential(currentActor(), provider, credential));
  endpoint.serve('user.clientAuth', () => PiRuntime.get().clientAuthSnapshot());
  // a daemon's core has no user scope of its own to relay, and no saved hosts or models of this computer's to read
  if (!platform.remote) {
    const stopClientAuth = PiRuntime.onClientAuthChange(() => endpoint.emit('user.clientAuthChanged', {}));
    subscriptions.push({ dispose: stopClientAuth });
    subscriptions.push(provider.onRelayedMcpChange(() => endpoint.emit('user.mcpChanged', {})));
    subscriptions.push(provider.onClientModelsSourceChange(() => endpoint.emit('user.modelsChanged', {})));
    endpoint.serve('user.models.source', () => provider.clientModelsSource());
    endpoint.serve('user.models.hostVerdicts', ({ hostId, verdicts }) => provider.setHostModelVerdicts(hostId, verdicts));
    endpoint.serve('user.models.hosts', ({ hosts }) => provider.setModelHosts(hosts));
    endpoint.serve('user.models.located', () => provider.locatedUserModels());
  }
  // a remote core's user.endpoint calls, with the attach main took them from; only this computer's core serves them
  if (!platform.remote) {
    const serve = (): ReturnType<PiRuntime['endpointServe']> => PiRuntime.get().endpointServe();
    endpoint.serve('endpoint.serve.open', (params, signal) => serve().open(params, signal));
    endpoint.serve('endpoint.serve.write', (params, signal) => serve().write(params, signal));
    endpoint.serve('endpoint.serve.head', (params, signal) => serve().head(params, signal));
    endpoint.serve('endpoint.serve.read', (params, signal) => serve().read(params, signal));
    endpoint.serve('endpoint.serve.close', (params) => serve().close(params));
    endpoint.serve('endpoint.serve.relayed', ({ asker, definitionIds }) => serve().relayed(asker, definitionIds));
    endpoint.serve('endpoint.serve.token', ({ asker, definitionId }) => serve().token(asker, definitionId));
    endpoint.serve('endpoint.serve.detach', ({ asker }) => serve().detach(asker));
    // a WSL distribution's folders on this computer's drives, after main checked the attach is one of a distribution of this computer
    const links = createWindowsLinkRelay({ watchers: platform.treeWatchers, log: (line) => log('%s', line) });
    endpoint.serve('links.relay.sync', ({ asker, ...request }) => links.sync(asker, request));
    endpoint.serve('links.relay.release', ({ asker, drive, folder }) => {
      // only an attach's end names neither, and releases every folder of it
      if ((drive === undefined) !== (folder === undefined)) throw new Error('A release names both a drive and a folder, or neither');
      links.release(asker, drive === undefined || folder === undefined ? undefined : { drive, folder });
    });
    subscriptions.push(links);
  }
  // a daemon's core: a client's main runs its own definition located on this host here; the daemon stamps that client as the
  // request's actor, which keys the request's limits, and its detach ends its requests
  const { remote } = platform;
  if (remote) {
    const execute = createEndpointExecute();
    const caller = (): string => {
      const clientId = currentActor();
      if (clientId === undefined) throw new Error('An endpoint request reached this core with no client');
      return clientId;
    };
    endpoint.serve('endpoint.execute.open', (params, signal) => execute.open({ ...params, caller: caller() }, signal));
    endpoint.serve('endpoint.execute.write', (params, signal) => execute.write({ ...params, caller: caller() }, signal));
    endpoint.serve('endpoint.execute.head', (params, signal) => execute.head({ ...params, caller: caller() }, signal));
    endpoint.serve('endpoint.execute.read', (params, signal) => execute.read({ ...params, caller: caller() }, signal));
    endpoint.serve('endpoint.execute.close', (params) => execute.close({ ...params, caller: caller() }));
    // a lost connection reads as detached too, so its requests' upstreams abort rather than wait out its grace
    subscriptions.push(remote.clients.onDidChange(({ topic, clientId, detached }) => {
      if (topic === 'clientAuth' && detached === true && clientId !== undefined) execute.dropCaller(clientId);
    }));
    subscriptions.push({ dispose: () => execute.dispose() });
  }
  // a daemon's core: the request's actor is the device whose relayed built-in entry its list takes
  endpoint.serve('userModels.addToHost', ({ provider: providerId }) => provider.addUserModelToHost(providerId, currentActor()));
  // this computer's global memory and personal MCP servers for remote chats; main checks every answer before it leaves
  const memory = provider.getMemoryService();
  endpoint.serve('user.memory.search', ({ query, k, tiers, injection, since, until, includeForgotten }) => memory.relaySearch(query, k, tiers, injection === true, {
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(includeForgotten === true ? { includeForgotten } : {}),
  }));
  // a daemon's core: the asking device (the request's actor) takes a held outbox, or discards it
  endpoint.serve('memory.deliverHeld', ({ queueId }) => memory.deliverHeldMemory(queueId));
  endpoint.serve('memory.discardHeld', ({ queueId }) => memory.discardHeldMemory(queueId));
  endpoint.serve('user.memory.profile', () => memory.relayProfile());
  endpoint.serve('user.memory.resolve', ({ ids }) => memory.relayResolve(ids));
  endpoint.serve('user.memory.apply', ({ writes }) => memory.applyRelayedWrites(writes));
  endpoint.serve('user.memory.list', ({ kinds, tags, cursor }) => memory.relayList({ kinds, ...(tags !== undefined ? { tags } : {}), ...(cursor !== undefined ? { cursor } : {}) }));
  endpoint.serve('user.mcp.servers', () => provider.relayedMcpServers());
  endpoint.serve('user.mcp.call', ({ server, tool, args }, signal) => provider.runRelayedMcp({ kind: 'call', server, tool, args }, signal));
  endpoint.serve('user.mcp.resources', ({ server, kind, cursor }, signal) => provider.runRelayedMcp({ kind, server, ...(cursor !== undefined ? { cursor } : {}) }, signal));
  endpoint.serve('user.mcp.readResource', ({ server, uri }, signal) => provider.runRelayedMcp({ kind: 'read', server, uri }, signal));
  endpoint.serve('user.voice.speak', ({ viewId, text }) => provider.speakForeign(viewId, text));
  endpoint.serve('panels.attachForeign', ({ authority, viewId }) => {
    provider.foreignViewAttached(viewId, panels.attachForeign(authority, viewId));
  });
  endpoint.serve('panels.detachForeign', ({ viewId }) => {
    provider.foreignViewDetached(viewId);
    panels.detachForeign(viewId);
  });
  // a remote chat's GitHub and GitLab tools on this computer's accounts, after main checked the chat's folder
  endpoint.serve('user.forge.tool', (params, signal) => provider.relayedForgeTool(params, signal));
  endpoint.serve('user.forge.describe', (params, signal) => provider.relayedForgeDescribe(params, signal));
  // main sends only FOREIGN_VIEW_MESSAGES of a view it attached; checked again here
  endpoint.serve('panels.foreignMessage', async ({ viewId, message }) => {
    const host = panels.foreign(viewId);
    if (!host) throw new Error(FOREIGN_VIEW_NOT_ATTACHED);
    const type = (message as { type?: unknown } | null)?.type;
    if (typeof type !== 'string' || !FOREIGN_VIEW_MESSAGES.has(type)) {
      throw new Error('Only voice, user-setting and user-scope messages reach this computer from a remote chat');
    }
    await provider.dispatchForeign(host, message as WebviewToExtensionMessage, viewId);
  });
  endpoint.serve('worktree.retrySetup', ({ worktreeId }) => panelManager.retrySetup(worktreeId));
  endpoint.serve('worktree.beginFinish', ({ worktreeId, action }) => {
    const hold = panelManager.beginWorktreeFinish(worktreeId, action);
    return hold === undefined ? undefined : finishHolds.add(worktreeId, hold);
  });
  endpoint.serve('worktree.endFinish', ({ hold }) => finishHolds.release(hold));
  endpoint.serve('review.snapshot', ({ panelId, scope, fresh }) => requireInstance(panelId).session.chatReviewSnapshot(scope, { fresh }));
  endpoint.serve('review.fileDiff', ({ panelId, scope, path }) => requireInstance(panelId).session.chatReviewFileDiff(scope, path));
  type Session = HostInstance['session'];
  endpoint.serve('review.anchor', ({ panelId, comment }) => requireInstance(panelId).session.chatReviewAnchor(comment as Parameters<Session['chatReviewAnchor']>[0]));
  endpoint.serve('review.stale', ({ panelId, checks }) => requireInstance(panelId).session.chatReviewStale(checks as Parameters<Session['chatReviewStale']>[0]));
  endpoint.serve('review.submit', ({ panelId, drafts }) => requireInstance(panelId).session.submitReview(drafts as Parameters<Session['submitReview']>[0]));
  endpoint.serve('settingsView.attach', ({ panelId, attachment, scope, remoteChat }) => {
    const clientId = currentActor();
    const view: AttachedView = {
      post: (message) => endpoint.emit('settingsView.post', { attachment, message }),
      detached: () => {
        settingsViews.delete(attachment);
        endpoint.emit('settingsView.detached', { attachment });
      },
      ...(scope !== undefined ? { scope } : {}),
      ...(clientId !== undefined ? { clientId } : {}),
      // a host a client names is that client's own; a daemon's core reads none
      ...(remoteChat !== undefined && !platform.remote ? { remoteChat } : {}),
    };
    const handle = panelManager.attachView(panelId, view);
    settingsViews.set(attachment, { panelId, view, handle });
  });
  // a view main made for a panel this core holds; the panel's token never changes
  endpoint.serve('views.join', async ({ viewId, viewKey, joining }) => {
    const host = panels.get(viewId);
    if (!host) return null;
    const panelId = await panelManager.joinView(host, viewKey, joining);
    return panelId === undefined ? null : { panelId };
  });
  endpoint.serve('settingsView.dispatch', async ({ attachment, message }) => {
    const attached = settingsViews.get(attachment);
    if (attached) await panelManager.dispatchFromView(attached.panelId, attached.view, message as Parameters<typeof panelManager.dispatchFromView>[2]);
  });
  endpoint.serve('settingsView.detach', ({ attachment }) => {
    settingsViews.get(attachment)?.handle.dispose();
  });
  if (platform.init.e2eHooks) {
    const realPlatform = process.platform;
    endpoint.serve('e2e.setPlatform', ({ platform: next }) => {
      options.setPlatform(next === null ? undefined : (next as NodeJS.Platform));
      return realPlatform;
    });
    // core's own writes (writeJsonConfig's renames), which a test slows to catch a quit that does not wait for them
    const slowed = new Map<string, { readonly delayMs: number; count: number }>();
    const rename = fsPromises.rename.bind(fsPromises);
    endpoint.serve('e2e.slowRenames', ({ basename, delayMs }) => {
      slowed.set(basename, { delayMs, count: 0 });
      fsPromises.rename = async (from, to) => {
        const slow = slowed.get(path.basename(String(to)));
        if (slow) {
          slow.count++;
          await new Promise((resolve) => setTimeout(resolve, slow.delayMs));
        }
        return rename(from, to);
      };
    });
    endpoint.serve('e2e.slowedRenames', ({ basename }) => slowed.get(basename)?.count ?? 0);
    endpoint.serve('e2e.holdShutdown', () => {
      holdShutdown = true;
    });
    endpoint.serve('e2e.inputBox', (options) => platform.dialogs.inputBox(options));
    endpoint.serve('e2e.clientNetworkAnswers', ({ answers }) => {
      fixedAnswers.clear();
      for (const [name, list] of Object.entries(answers)) fixedAnswers.set(name, { answers: list, next: 0 });
    });
    // this computer's ChatGPT sign-in, signed in and refreshed by a stub with short-lived tokens
    endpoint.serve('e2e.stubOAuth', ({ account, expiresInMs, offline }) => signInStubOAuth(PiRuntime.get(), account, expiresInMs, offline));
    endpoint.serve('e2e.relocationPauseAfter', (pauseAfter) => relocations.setPauseAfter(pauseAfter));
    // this core's recorder starts a stand-in under its own launcher, so a test can tell which process records
    endpoint.serve('e2e.fakeVoice', ({ transcript }) => {
      fakeVoiceForE2e(transcript);
      return { pid: process.pid };
    });
    endpoint.serve('e2e.voiceRecorder', () => e2eVoiceRecorder());
    // the requests a route sends to toHost instead, by their original URL
    endpoint.serve('e2e.routeBrowser', async ({ pattern, toHost }) => {
      const page = provider.getBrowserService().getActivePage();
      if (!page) throw new Error('No browser page is open');
      await page.context().route(new RegExp(pattern), (route) => {
        const url = new URL(route.request().url());
        routed.push(url.href);
        return route.continue({ url: `${url.protocol}//${toHost}${url.pathname}` });
      });
    });
    endpoint.serve('e2e.routedRequests', () => [...routed]);
    // through core's own factory, so it shares the per-root watch core's watchers of that folder use
    const watchProbes = new Map<string, { readonly watcher: Disposable; readonly created: string[] }>();
    endpoint.serve('e2e.watchProbe', ({ folder }) => {
      let probe = watchProbes.get(folder);
      if (!probe) {
        const created: string[] = [];
        const watcher = platform.fileWatchers.watch(folder, '**/*');
        watcher.onDidCreate((fsPath) => created.push(fsPath));
        probe = { watcher, created };
        watchProbes.set(folder, probe);
      }
      return [...probe.created];
    });
    endpoint.serve('e2e.stopWatchProbe', ({ folder }) => {
      watchProbes.get(folder)?.watcher.dispose();
      watchProbes.delete(folder);
    });
  }
  return { shutdown: shutdownCore };
}
