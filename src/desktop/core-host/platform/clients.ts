import type { Disposable } from '../../../platform/disposable';
import type { ClientSnapshots, ClientTopic, RemoteHost } from '../../../platform/remote-host';
import type { PanelHost, TerminalToggle } from '../../../platform/window-service';
import { heldClientAuth, type ClientMcp, type ClientModels, type ClientPending, type HeldAuth, type RelayedMcpServer } from '../../../shared/remote-user';
import type { ClientForges } from '../../../shared/git-credential';
import type { ThemeShowEnded } from '../../../shared/themes/relay';
import type { ThemeInstallPreview, ThemeInstallProgress } from '../../../shared/themes/install';
import type { ClientAuth, ClientPolicy, ClientUser, CoreEndpoint, CoreInit, EditorMirror, MirrorTopics } from '../../core-protocol';
import { currentActor } from '../../core-protocol/actor';
import { agentSocketFile } from '../../core-protocol/agent-sockets';
import { Listeners } from './listeners';
import { createUrlFinder } from '../../local-services/url-finder';

/** The per-client mirrors the daemon publishes (core-routes.ts perClient and actingClient), read synchronously. */
export function createClientSnapshots(endpoint: CoreEndpoint, init: CoreInit): ClientSnapshots & Disposable {
  const auth = new Map<string, HeldAuth>(Object.entries(init.mirrors.clientAuth).map(([clientId, value]) => [clientId, heldClientAuth(value, Date.now())]));
  const user = new Map<string, ClientUser>(Object.entries(init.mirrors.clientUser));
  const policy = new Map<string, ClientPolicy>(Object.entries(init.mirrors.clientPolicy));
  const editor = new Map<string, EditorMirror>(Object.entries(init.mirrors.clientEditor ?? {}));
  const terminal = new Map<string, TerminalToggle>(Object.entries(init.mirrors.clientTerminal ?? {}));
  const language = new Map<string, MirrorTopics['language']>(Object.entries(init.mirrors.clientLanguage ?? {}));
  const mcp = new Map<string, readonly RelayedMcpServer[]>(Object.entries(init.mirrors.clientMcp ?? {}).map(([clientId, value]) => [clientId, value.servers]));
  const mcpPending = new Map<string, ClientPending>(Object.entries(init.mirrors.clientMcp ?? {}).flatMap(([clientId, value]) => (value.pending === undefined ? [] : [[clientId, value.pending] as const])));
  const forges = new Map<string, ClientForges>(Object.entries(init.mirrors.clientForges ?? {}));
  const models = new Map<string, ClientModels>(Object.entries(init.mirrors.clientModels ?? {}));
  const features = new Map<string, readonly string[]>(Object.entries(init.mirrors.clientFeatures ?? {}).map(([clientId, value]) => [clientId, value.features]));
  // the daemon publishes clientAuth on every attach and without a value on every detach
  const attached = new Set(Object.keys(init.mirrors.clientAuth));
  let acting = init.mirrors.actingClient.clientId;
  const changed = new Listeners<[{ readonly topic: ClientTopic; readonly clientId?: string; readonly before?: unknown; readonly detached?: true }]>('client snapshots');
  // keepDetached: a detach (a delta without a value) keeps the client's last value, which its pinned runs go on reading
  const track = <W, T>(topic: Exclude<ClientTopic, 'actingClient'>, map: Map<string, T>, held: (value: W, clientId: string) => T, keepDetached = false) =>
    endpoint.onMirror(topic, (patch) => {
      // the daemon stamps every delta it forwards
      if (patch.clientId === undefined) return;
      if (topic === 'clientAuth') {
        if (patch.value === undefined) attached.delete(patch.clientId);
        else attached.add(patch.clientId);
      }
      const before = map.get(patch.clientId);
      if (patch.value === undefined && !keepDetached) map.delete(patch.clientId);
      else if (patch.value !== undefined) map.set(patch.clientId, held(patch.value as W, patch.clientId));
      changed.fire({ topic, clientId: patch.clientId, before, ...(patch.value === undefined ? { detached: true as const } : {}) });
    });
  const subscriptions = [
    // a pin copies its client's user and policy, but reads its clientAuth live (allowance transport, key presence, account state)
    track('clientAuth', auth, (value: ClientAuth) => heldClientAuth(value, Date.now()), true),
    track('clientUser', user, (value: ClientUser) => value),
    track('clientPolicy', policy, (value: ClientPolicy) => value),
    track('clientEditor', editor, (value: EditorMirror) => value),
    track('clientTerminal', terminal, (value: TerminalToggle) => value),
    track('clientLanguage', language, (value: MirrorTopics['language']) => value),
    // a detached client's servers stay, so their tools stay eligible while only their calls are refused
    track('clientMcp', mcp, (value: ClientMcp, clientId) => {
      if (value.pending === undefined) mcpPending.delete(clientId);
      else mcpPending.set(clientId, value.pending);
      return value.servers;
    }, true),
    track('clientForges', forges, (value: ClientForges) => value),
    track('clientModels', models, (value: ClientModels) => value),
    track('clientFeatures', features, (value: MirrorTopics['clientFeatures']['value'] & object) => value.features),
    endpoint.onMirror('actingClient', (patch) => {
      acting = patch.clientId;
      changed.fire({ topic: 'actingClient' });
    }),
  ];
  return {
    actor: currentActor,
    // a timer or watcher made inside a served request keeps its actor for life, so a detached actor is not acting
    acting: () => {
      const actor = currentActor();
      return actor !== undefined && attached.has(actor) ? actor : acting;
    },
    attached: (clientId) => attached.has(clientId),
    anyAttached: () => attached.size > 0,
    attachedClients: () => [...attached],
    auth: (clientId) => auth.get(clientId),
    user: (clientId) => user.get(clientId),
    policy: (clientId) => policy.get(clientId),
    editor: (clientId) => editor.get(clientId)?.context,
    terminal: (clientId) => terminal.get(clientId),
    language: (clientId) => language.get(clientId)?.language,
    mcp: (clientId) => mcp.get(clientId),
    mcpPending: (clientId) => mcpPending.get(clientId),
    mcpClients: () => [...mcp.keys()],
    forges: (clientId) => forges.get(clientId),
    models: (clientId) => models.get(clientId),
    features: (clientId) => features.get(clientId),
    onDidChange: (cb) => changed.add(cb),
    dispose: () => {
      for (const subscription of subscriptions) subscription.dispose();
      changed.clear();
    },
  };
}

/** A daemon's core's link to its clients: the snapshots, the agent sockets, the broker's ask and spoken replies. */
export function createRemoteHost(endpoint: CoreEndpoint, init: CoreInit & { readonly remote: { readonly hostId: string; readonly agentFolder?: string } }, clients: ClientSnapshots, viewIdOf: (host: PanelHost) => string | undefined): RemoteHost & Disposable {
  let agentFolder = init.remote.agentFolder;
  const moved = endpoint.onMirror('hostSockets', (patch) => {
    agentFolder = patch.agentFolder;
  });
  const showEnded = new Listeners<[ThemeShowEnded & { readonly clientId: string }]>('theme show ended');
  // the daemon stamps the sending client as the actor, whatever its envelope named
  endpoint.serve('user.theme.showEnded', (ended) => {
    const clientId = currentActor();
    if (clientId !== undefined) showEnded.fire({ clientId, stageId: ended.stageId, promptId: ended.promptId, reason: ended.reason });
  });
  const screenshotGone = new Listeners<[{ readonly clientId: string; readonly shotId: string }]>('theme screenshot gone');
  endpoint.serve('user.theme.screenshotGone', ({ shotId }) => {
    const clientId = currentActor();
    if (clientId !== undefined) screenshotGone.fire({ clientId, shotId });
  });
  const installUpdated = new Listeners<[{ readonly clientId: string; readonly preview: ThemeInstallPreview }]>('theme install updated');
  endpoint.serve('user.theme.installUpdated', ({ preview }) => {
    const clientId = currentActor();
    if (clientId !== undefined) installUpdated.fire({ clientId, preview });
  });
  const installProgress = new Listeners<[ThemeInstallProgress & { readonly clientId: string }]>('theme install progress');
  endpoint.serve('user.theme.installProgress', ({ installId, sha256, fraction }) => {
    const clientId = currentActor();
    if (clientId !== undefined) installProgress.fire({ clientId, installId, sha256, fraction });
  });
  const installExpired = new Listeners<[{ readonly clientId: string; readonly installId: string }]>('theme install expired');
  endpoint.serve('user.theme.installExpired', ({ installId }) => {
    const clientId = currentActor();
    if (clientId !== undefined) installExpired.fire({ clientId, installId });
  });
  return {
    hostId: init.remote.hostId,
    clients,
    agentSocket: (clientId) => (agentFolder === undefined ? undefined : agentSocketFile(agentFolder, clientId)),
    credentials: (provider, clientId) => endpoint.request('user.credentials', { provider, clientId }),
    speak: async (host, text) => {
      const viewId = viewIdOf(host);
      if (viewId === undefined) throw new Error('The chat that replied has no view');
      await endpoint.request('user.voice.speak', { viewId, text });
    },
    runProviders: (panelId, providers) => endpoint.emit('chat.providers', { panelId, providers }),
    runConfiguredProviders: (panelId, providers) => endpoint.emit('chat.configuredProviders', { panelId, providers }),
    browserTool: async (host, scope, tool, input, signal, served) => {
      const viewId = viewIdOf(host);
      if (viewId === undefined) throw new Error('The chat has no view');
      return endpoint.request('user.browser.tool', { viewId, scope, tool, input, ...(served ? { served } : {}) }, signal);
    },
    browserRelease: async (host, scope, closeTabs) => {
      const viewId = viewIdOf(host);
      if (viewId === undefined) throw new Error('The chat has no view');
      await endpoint.request('user.browser.release', { viewId, scope, closeTabs });
    },
    browserDiscard: async (host, scope) => {
      const viewId = viewIdOf(host);
      if (viewId === undefined) throw new Error('The chat has no view');
      await endpoint.request('user.browser.release', { viewId, scope, closeTabs: true, discard: true });
    },
    memorySearch: (clientId, query, k, tiers, injection, filters) => endpoint.request('user.memory.search', { clientId, query, k, tiers, ...(injection === true ? { injection } : {}), ...filters }),
    memoryProfile: (clientId) => endpoint.request('user.memory.profile', { clientId }),
    memoryResolve: (clientId, ids) => endpoint.request('user.memory.resolve', { clientId, ids }),
    memoryApply: (clientId, entries) => endpoint.request('user.memory.apply', { clientId, entries }),
    memoryList: (clientId, request) => endpoint.request('user.memory.list', { clientId, ...request }),
    heldMemoryChanged: (queues) => endpoint.publish('heldMemory', { queues }),
    mcpCall: (clientId, server, tool, args, signal) => endpoint.request('user.mcp.call', { clientId, server, tool, args }, signal),
    mcpResources: (clientId, server, kind, cursor, signal) => endpoint.request('user.mcp.resources', { clientId, server, kind, ...(cursor !== undefined ? { cursor } : {}) }, signal),
    mcpReadResource: (clientId, server, uri, signal) => endpoint.request('user.mcp.readResource', { clientId, server, uri }, signal),
    forgeTool: (clientId, host, request, signal) => {
      const viewId = viewIdOf(host);
      return endpoint.request('user.forge.tool', { clientId, ...(viewId !== undefined ? { viewId } : {}), ...request }, signal);
    },
    forgeDescribe: (clientId, host, request, signal) => {
      const viewId = viewIdOf(host);
      return endpoint.request('user.forge.describe', { clientId, ...(viewId !== undefined ? { viewId } : {}), ...request }, signal);
    },
    modelVerdicts: (clientId, verdicts) => endpoint.request('user.models.verdicts', { clientId, verdicts }),
    windowsLinks: (clientId, request, signal) => endpoint.request('user.links.sync', { clientId, ...request }, signal),
    windowsLinksRelease: (clientId, folder) => endpoint.request('user.links.release', { clientId, ...folder }),
    endpoint: (clientId) => ({
      open: (params, signal) => endpoint.request('user.endpoint.open', { clientId, ...params }, signal),
      write: (params, signal) => endpoint.request('user.endpoint.write', { clientId, ...params }, signal),
      head: (params, signal) => endpoint.request('user.endpoint.head', { clientId, ...params }, signal),
      read: (params, signal) => endpoint.request('user.endpoint.read', { clientId, ...params }, signal),
      close: (params) => endpoint.request('user.endpoint.close', { clientId, ...params }),
    }),
    themeCall: (clientId, method, params, signal) =>
      (endpoint.request as (name: string, params: unknown, signal?: AbortSignal) => Promise<never>)(`user.theme.${method}`, { clientId, ...params }, signal),
    onThemeShowEnded: (listener) => showEnded.add(listener),
    onThemeScreenshotGone: (listener) => screenshotGone.add(listener),
    onThemeInstallUpdated: (listener) => installUpdated.add(listener),
    onThemeInstallProgress: (listener) => installProgress.add(listener),
    onThemeInstallExpired: (listener) => installExpired.add(listener),
    shellOutput: () => {
      const decoder = new TextDecoder();
      const finder = createUrlFinder((hit) => endpoint.emit('ports.urlSeen', hit));
      return {
        write: (chunk) => finder.push(decoder.decode(chunk, { stream: true })),
        end: () => {
          finder.push(decoder.decode());
          finder.end();
        },
      };
    },
    dispose: () => {
      moved.dispose();
      showEnded.clear();
      screenshotGone.clear();
      installUpdated.clear();
      installProgress.clear();
      installExpired.clear();
    },
  };
}
