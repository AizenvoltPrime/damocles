// Each connection: the handshake, then a mux with the control channel and, for a client of this protocol version, the
// workspace and core channels. A violation on any of them closes that connection only.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { Disposable } from '../../platform/disposable';
import { CORE_MAX_MESSAGE_BYTES } from '../core-protocol/attached-transport';
import { createEndpoint, type CoreProtocolError, type CoreTransport, type Endpoint } from '../core-protocol/endpoint';
import type { Call, Contract, Tables } from '../core-protocol/messages';
import { channelTransport } from '../../remote/channel-transport';
import { acceptConnection, HANDSHAKE_MAX_BYTES, NONCE_BYTES, type Accepted, type Hello, type HelloAnswer, type HostFacts } from '../../remote/handshake';
import { CHANNEL, createMux, MAX_FRAME_BYTES, MAX_HELD_BYTES, type Mux, type StreamChannel } from '../../remote/mux';
import { streamClaims } from '../../remote/tunnel-pipe';
import { listeners } from '../../remote/listeners';
import { createPersistentProtocol, type PersistentProtocol } from '../../remote/persistent-protocol';
import { FEATURES, FROZEN_FEATURES, PROTOCOL_VERSION } from '../../remote/protocol-version';
import { END_TIMEOUT_MS, streamSocket } from '../../remote/stream-transport';
import { WORKSPACE_MAX_MESSAGE_BYTES } from '../workspace/messages';
import {
  CLIENT_TO_CONTROL,
  CONTROL_MAX_MESSAGE_BYTES,
  CONTROL_TO_CLIENT,
  FROZEN_CLIENT_TO_CONTROL,
  type ClientToControl,
  type ControlRequests,
  type ControlToClient,
  type AttachedClient,
  type CoreState,
  type FrozenClientToControl,
  type RunsEvent,
  RUNS_EVENT_MS,
} from './control-messages';
import type { RunRegistry } from './run-registry';
import type { AgentUpstream } from './agent-proxy';
import { createAgentRelay, type AgentRelay } from './agent-relay';
import type { ClientLink } from './core-routes';
import type { MirrorWatches, ProjectSessionFolders } from './mirror-server';
import type { CoreConnection } from './remote-core-host';
import type { WorkspaceHost } from './workspace-host';
import type { PortsHost } from './ports/ports-host';
import { PORTS_MAX_MESSAGE_BYTES } from './ports/ports-messages';

// connections still authenticating at once; another is closed at once
export const MAX_UNAUTHENTICATED = 16;
// how long a dropped connection's state waits for its client to resume it (VS Code's ReconnectionGraceTime)
export const RECONNECTION_GRACE_MS: number = 3 * 60 * 60 * 1000;

type Params<M extends keyof ControlRequests> = ControlRequests[M] extends Call<infer P, unknown> ? P : never;
type Result<M extends keyof ControlRequests> = ControlRequests[M] extends Call<unknown, infer R> ? R : never;

// What the control channel does; streams and the core channel belong to the connection the request came on (a refused
// connection has no core channel).
export interface ControlConnection {
  readonly id: string;
  // the hello's
  readonly clientId: string;
  readonly mux: Mux;
  // a stream the client opened on this connection and named in a request, taken once; undefined for any other id
  readonly claimStream: (id: number) => StreamChannel | undefined;
  readonly core: CoreConnection | undefined;
  readonly close: (reason: string) => void;
  // closes once the socket wrote what it holds, so a reply sent just before reaches the client
  readonly end: (reason: string) => void;
}

// served by the connection itself, whose relay they name
type ConnectionRequests = 'agent.relay' | 'agent.connect' | 'agent.refuse';

export type ControlService = {
  readonly [M in Exclude<keyof ControlRequests, ConnectionRequests | 'mirror.syncProject'>]: (params: Params<M>, connection: ControlConnection) => Result<M> | Promise<Result<M>>;
} & {
  // folders: what the connection's followProject read for this sync; undefined when it could not read them
  readonly 'mirror.syncProject': (params: Params<'mirror.syncProject'>, connection: ControlConnection, folders: ProjectSessionFolders | undefined) => Result<'mirror.syncProject'> | Promise<Result<'mirror.syncProject'>>;
};

/** The daemon's Damocles Core as connections see it (remote-core-host.ts). */
export interface CoreHostAccess {
  epoch(): string | null;
  onState(listener: (state: CoreState) => void): Disposable;
  // clientId: the hello's
  connect(connectionId: string, clientId: string, channel: CoreTransport, close: (reason: string) => void, link: ClientLink): CoreConnection;
}

export interface ConnectionsDeps {
  readonly serverVersion: string;
  readonly facts: HostFacts;
  readonly workspace: WorkspaceHost;
  readonly ports: PortsHost;
  readonly core: CoreHostAccess;
  readonly control: ControlService;
  readonly mirrorWatches: MirrorWatches;
  // the run registry, whose changes reach every attach that watches the runs
  readonly runs: Pick<RunRegistry, 'runs' | 'cliWaits' | 'modelRequests' | 'onChange'>;
  // every welcomed connection, connected or dropped inside its grace; a refused connection is not one
  readonly connectionsChanged: (connections: readonly ConnectionPresence[]) => void;
  // every connection, a refused one included, before connectionsChanged drops it
  readonly connectionClosed: (id: string) => void;
  // where the client's agent is on its latest connection: the relay once that connection offered it, else the agent socket
  // its bridge named; undefined once it dropped or closed
  readonly agentUpstream: (clientId: string, upstream: AgentUpstream | undefined) => void;
  // RECONNECTION_GRACE_MS and MAX_HELD_BYTES unless the e2e hooks shorten them
  readonly graceMs?: number;
  readonly maxHeldBytes?: number;
  // the welcome's serverTime; default Date.now
  readonly now?: () => number;
  readonly log: (line: string) => void;
}

export interface ConnectionPresence {
  // ControlConnection's id; a resume keeps it
  readonly id: string;
  readonly state: 'connected' | 'inGrace';
}

// The events that tell a client why the daemon ends, each sent only to a connected client whose attach asked for it.
export type EndingEvent = 'removing' | 'handingOver';

export interface Connections {
  // token: the one the endpoint the socket reached was opened with
  accept(socket: Duplex, token: Uint8Array): void;
  // the device name of connection `by` to every other connected client that asked for `event`; called before endAll, so each
  // mux flushes it ahead of the end
  announce(event: EndingEvent, by: string): void;
  // ends every connection but those named, letting each write what it has sent
  endAll(except?: ReadonlySet<string>): Promise<void>;
  destroyAll(): void;
}

interface Live {
  readonly id: string;
  readonly clientId: string;
  readonly protocol: PersistentProtocol;
  readonly token: Uint8Array;
  readonly deviceName: string;
  // set once the client's attach asked for control.clients events
  clientsEvents?: ((clients: readonly AttachedClient[]) => void) | undefined;
  // the ending events the client's attach asked for
  readonly endings: Set<EndingEvent>;
  readonly tellEnding: (event: EndingEvent, deviceName: string) => void;
  // set while the connection is dropped and inside its grace
  grace?: NodeJS.Timeout | undefined;
  // tells the core channel's link the connection resumed
  readonly resumed: () => void;
  readonly relay: AgentRelay;
  // set once the client called agent.relay on this connection
  relaying: boolean;
}

// The runs to an attach that watches them: at once, then at most one event per RUNS_EVENT_MS while they change.
function watchRuns(registry: Pick<RunRegistry, 'runs' | 'cliWaits' | 'modelRequests' | 'onChange'>, send: (event: RunsEvent) => void): Disposable {
  let timer: NodeJS.Timeout | undefined;
  const current = (): RunsEvent => ({ runs: registry.runs(), cliWaits: registry.cliWaits(), modelRequests: registry.modelRequests() });
  const changed = registry.onChange(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      send(current());
    }, RUNS_EVENT_MS);
  });
  send(current());
  return {
    dispose: () => {
      clearTimeout(timer);
      changed.dispose();
    },
  };
}

// The relay wins over a bridge's agent socket: in a container that socket is the image's own agent, never the client's.
const upstreamOf = (live: Live, agentSock: string | undefined): AgentUpstream | undefined => {
  if (live.relaying) return { kind: 'relay', relay: live.relay };
  return agentSock !== undefined ? { kind: 'socket', path: agentSock } : undefined;
};

export function createConnections(deps: ConnectionsDeps): Connections {
  const { log } = deps;
  // each open socket and the protocol writing to it: its handshake's, then a resumed connection's held one
  const sockets = new Map<Duplex, PersistentProtocol>();
  // each welcomed socket's connection id, which endAll may keep open
  const socketIds = new Map<Duplex, string>();
  // before their handshake: any local user can open the Windows pipe, so these are capped
  const unauthenticated = new Set<Duplex>();
  // welcomed connections by clientId, connected or inside their grace; a new connection with a known id replaces it
  const clients = new Map<string, Live>();
  // every open connection's hello device name by connection id, a refused one's included
  const deviceNames = new Map<string, string>();
  let nextId = 0;
  const graceMs = deps.graceMs ?? RECONNECTION_GRACE_MS;
  const now = deps.now ?? Date.now;
  // once the daemon ends its connections, a dropped one is closed instead of held
  let ending = false;

  // every connected client's device name, never its id, to each client that asked; a connection inside its grace is not attached
  const attachedFor = (live: Live): AttachedClient[] => [...clients.values()].filter((other) => !other.grace).map((other) => ({ deviceName: other.deviceName, self: other === live }));
  const publishClients = (): void => {
    for (const live of clients.values()) if (!live.grace) live.clientsEvents?.(attachedFor(live));
  };
  const presence = (): void => {
    deps.connectionsChanged([...clients.values()].map((live) => ({ id: live.id, state: live.grace ? 'inGrace' : 'connected' })));
    publishClients();
  };

  // the connection a hello resumes: its client's, holding the same token
  const resumable = (hello: Hello): Live | undefined => {
    const live = clients.get(hello.clientId);
    const token = hello.reconnectionToken;
    return live && token && live.token.length === token.length && timingSafeEqual(live.token, token) ? live : undefined;
  };

  // The held protocol takes the new socket, each side replays what the other has not acknowledged, and the agent socket is the
  // one the new ssh session's bridge names, unless the connection relays.
  const resume = (socket: Duplex, handshake: PersistentProtocol, live: Live, agentSock: string | undefined): void => {
    const rest = handshake.detach();
    clearTimeout(live.grace);
    live.grace = undefined;
    socketIds.set(socket, live.id);
    sockets.set(socket, live.protocol);
    deps.agentUpstream(live.clientId, upstreamOf(live, agentSock));
    live.protocol.resume(streamSocket(socket), rest);
    live.resumed();
    presence();
    log(`[daemon] ${live.id} resumed`);
  };

  const answer = (hello: Hello): HelloAnswer => {
    if (hello.protocolVersion !== PROTOCOL_VERSION) return { kind: 'refused', refused: { reason: 'protocol', serverVersion: deps.serverVersion, protocolVersion: PROTOCOL_VERSION, frozenFeatures: FROZEN_FEATURES } };
    const resumed = hello.reconnectionToken ? resumable(hello) : undefined;
    // past the grace, after an overflow or a daemon restart the token names nothing, and the client attaches fresh
    if (hello.reconnectionToken && !resumed) return { kind: 'refused', refused: { reason: 'unknown-token', serverVersion: deps.serverVersion, protocolVersion: PROTOCOL_VERSION, frozenFeatures: FROZEN_FEATURES } };
    if (resumed) {
      return {
        kind: 'welcome',
        welcome: { serverVersion: deps.serverVersion, protocolVersion: PROTOCOL_VERSION, features: FEATURES, facts: deps.facts, reconnectionToken: resumed.token, resumed: true, coreEpoch: deps.core.epoch(), serverTime: now() },
      };
    }
    return {
      kind: 'welcome',
      welcome: {
        serverVersion: deps.serverVersion,
        protocolVersion: PROTOCOL_VERSION,
        features: FEATURES,
        facts: deps.facts,
        reconnectionToken: randomBytes(NONCE_BYTES),
        resumed: false,
        coreEpoch: deps.core.epoch(),
        serverTime: now(),
      },
    };
  };

  const serveControl = <C extends Contract>(id: string, clientId: string, mux: Mux, claimStream: ControlConnection['claimStream'], tables: Tables<C>, methods: ReadonlyArray<keyof ControlRequests & keyof C['requests']>, close: (reason: string) => void, end: (reason: string) => void, core: () => CoreConnection | undefined): Endpoint<ControlToClient, C> => {
    const channel = mux.messageChannel(CHANNEL.control, CONTROL_MAX_MESSAGE_BYTES);
    const endpoint = createEndpoint<ControlToClient, C>({
      transport: channelTransport(channel, CONTROL_MAX_MESSAGE_BYTES, close),
      outgoing: CONTROL_TO_CLIENT,
      incoming: tables,
      log,
      onViolation: (error: CoreProtocolError) => close(error.message),
    });
    for (const method of methods) {
      const handler = deps.control[method as Exclude<keyof ControlRequests, ConnectionRequests>] as (params: unknown, connection: ControlConnection) => unknown;
      (endpoint.serve as (name: string, serve: (params: unknown) => unknown) => void)(method, (params) => handler(params, { id, clientId, mux, claimStream, core: core(), close, end }));
    }
    return endpoint;
  };

  const connected = (socket: Duplex, protocol: PersistentProtocol, accepted: Accepted): void => {
    if (accepted.answer.kind === 'refused' && accepted.answer.refused.reason === 'unknown-token') {
      // ended, not destroyed, so the refusal reaches the client first
      socket.end();
      return;
    }
    const held = accepted.answer.kind === 'welcome' && accepted.answer.welcome.resumed ? resumable(accepted.hello) : undefined;
    if (held) {
      resume(socket, protocol, held, accepted.agentSock);
      return;
    }
    const id = `connection-${++nextId}`;
    socketIds.set(socket, id);
    deviceNames.set(id, accepted.hello.deviceName);
    const close = (reason: string): void => protocol.close(reason);
    const end = (reason: string): void => protocol.end(reason);
    protocol.setMaxBodyBytes(MAX_FRAME_BYTES);
    // an overflow drops the connection's state, so its token names nothing and the client attaches fresh
    // a client of this protocol opens a tunnel stream per forwarded connection
    const mux = createMux({ protocol, side: 'daemon', acceptStreams: accepted.answer.kind === 'welcome', maxHeldBytes: deps.maxHeldBytes ?? MAX_HELD_BYTES, onOverflow: () => close('held frames passed the per-connection bound'), onViolation: close, log });
    const disposables: Array<{ dispose(): void }> = [{ dispose: () => mux.dispose() }];
    if (accepted.answer.kind === 'refused') {
      const endpoint = serveControl<FrozenClientToControl>(id, accepted.hello.clientId, mux, () => undefined, FROZEN_CLIENT_TO_CONTROL, ['listRuns', 'shutdownWhenIdle', 'shutdownNow', 'handOver', 'mirror.sync'], close, end, () => undefined);
      disposables.push({ dispose: () => endpoint.close('the connection closed') });
      log(`[daemon] ${id} speaks protocol ${accepted.hello.protocolVersion}, not ${PROTOCOL_VERSION}: serving the frozen control commands only`);
    } else {
      // streams the client opened and has not named in a request yet, with what arrived on them meanwhile; every request that
      // names one, ports.connect's included, claims it here, so each has one owner
      const claims = streamClaims(mux, close);
      disposables.push(claims);
      const claimStream = (streamId: number): StreamChannel | undefined => claims.claim(streamId);
      const coreChannel = mux.messageChannel(CHANNEL.core, CORE_MAX_MESSAGE_BYTES);
      const lostChanged = listeners<[]>(log);
      const core = deps.core.connect(id, accepted.hello.clientId, channelTransport(coreChannel, CORE_MAX_MESSAGE_BYTES, close), close, {
        drained: () => coreChannel.drained(),
        lost: () => protocol.lost(),
        onLostChange: lostChanged.add,
      });
      // attach is served below, where it also learns whether the client watches the attached devices, and mirror.sync,
      // mirror.syncProject and mirror.syncSubcalls, which also follow what they read for mirror.changed and mirror.subcallsChanged
      const methods = (Object.keys(CLIENT_TO_CONTROL.requests) as Array<keyof ControlRequests>).filter((method) => method !== 'attach' && method !== 'mirror.sync' && method !== 'mirror.syncProject' && method !== 'mirror.syncSubcalls' && method !== 'agent.relay' && method !== 'agent.connect' && method !== 'agent.refuse');
      const endpoint = serveControl<ClientToControl>(id, accepted.hello.clientId, mux, claimStream, CLIENT_TO_CONTROL, methods, close, end, () => core);
      disposables.push(core, { dispose: () => endpoint.close('the connection closed') }, deps.core.onState((state) => endpoint.emit('coreState', state)));
      // a watch that fails costs only the change events: the listing still answers, and the next sync follows again
      const unwatched = (what: string) => (err: unknown): void => log(`[mirror] ${id}: watching ${what} failed, so its changes are not announced: ${err instanceof Error ? err.message : String(err)}`);
      const watches = deps.mirrorWatches.forConnection(id);
      disposables.push(watches);
      endpoint.serve('mirror.sync', async (params) => {
        await watches.follow(params.projectKey, () => endpoint.emit('mirror.changed', { projectKey: params.projectKey })).catch(unwatched(params.projectKey));
        return deps.control['mirror.sync'](params, { id, clientId: accepted.hello.clientId, mux, claimStream, core, close, end });
      });
      endpoint.serve('mirror.syncProject', async (params) => {
        const unwatchedProject = (err: unknown): void => log(`[mirror] ${id}: watching ${params.projectKey} and its worktree chats failed, so their changes are not announced: ${err instanceof Error ? err.message : String(err)}`);
        const followed = await watches.followProject(params.projectKey, () => endpoint.emit('mirror.changed', { projectKey: params.projectKey })).catch((err: unknown) => {
          unwatchedProject(err);
          return undefined;
        });
        if (followed?.failed !== undefined) unwatchedProject(followed.failed);
        return deps.control['mirror.syncProject'](params, { id, clientId: accepted.hello.clientId, mux, claimStream, core, close, end }, followed?.folders);
      });
      endpoint.serve('mirror.syncSubcalls', async (params) => {
        await watches.followSubcalls(() => endpoint.emit('mirror.subcallsChanged', {})).catch(unwatched('the sub-call ledger'));
        return deps.control['mirror.syncSubcalls'](params, { id, clientId: accepted.hello.clientId, mux, claimStream, core, close, end });
      });
      const workspace = mux.messageChannel(CHANNEL.workspace, WORKSPACE_MAX_MESSAGE_BYTES);
      disposables.push(deps.workspace.serve(id, accepted.hello.clientId, channelTransport(workspace, WORKSPACE_MAX_MESSAGE_BYTES, close), close, claimStream, () => protocol.lost(), () => core.clientFeatures()));
      const ports = mux.messageChannel(CHANNEL.ports, PORTS_MAX_MESSAGE_BYTES);
      disposables.push(deps.ports.serve(id, channelTransport(ports, PORTS_MAX_MESSAGE_BYTES, close), claimStream, close, (listener) => protocol.onLost(() => listener())));
      const { clientId, deviceName } = accepted.hello;
      const previous = clients.get(clientId);
      const relay = createAgentRelay({ ask: (request) => endpoint.emit('agent.request', { request }), log });
      const live: Live = {
        id,
        clientId,
        protocol,
        token: accepted.answer.welcome.reconnectionToken,
        deviceName,
        endings: new Set(),
        tellEnding: (event, name) => endpoint.emit(event, { deviceName: name }),
        resumed: () => lostChanged.fire(),
        relay,
        relaying: false,
      };
      endpoint.serve('agent.relay', () => {
        live.relaying = true;
        if (clients.get(clientId) === live && !live.grace) deps.agentUpstream(clientId, upstreamOf(live, undefined));
      });
      endpoint.serve('agent.connect', ({ request, stream: streamId }) => {
        const stream = claimStream(streamId);
        if (!stream) {
          // main sends no agent.refuse once it answered, so the held connection would wait paused until it hangs up
          relay.refuse(request);
          throw new Error(`Stream ${streamId} is not open on ${id}`);
        }
        return { ok: relay.connect(request, stream) };
      });
      endpoint.serve('agent.refuse', ({ request }) => relay.refuse(request));
      let watchingRuns = false;
      endpoint.serve('attach', async (params) => {
        await deps.control.attach(params, { id, clientId, mux, claimStream, core, close, end });
        if (params.watchRuns === true && !watchingRuns) {
          watchingRuns = true;
          disposables.push(watchRuns(deps.runs, (event) => endpoint.emit('runs', event)));
        }
        if (params.watchRemoval === true) live.endings.add('removing');
        if (params.watchHandOver === true) live.endings.add('handingOver');
        if (params.watchClients !== true || live.clientsEvents) return;
        live.clientsEvents = (list) => endpoint.emit('clients', { clients: list });
        live.clientsEvents(attachedFor(live));
      });
      clients.set(clientId, live);
      previous?.protocol.close(`client ${clientId} attached again on ${id}`);
      deps.agentUpstream(clientId, upstreamOf(live, accepted.agentSock));
      disposables.push({
        dispose: () => {
          clearTimeout(live.grace);
          relay.close();
          if (clients.get(clientId) !== live) return;
          clients.delete(clientId);
          deps.agentUpstream(clientId, undefined);
        },
      });
      protocol.holdOnDrop();
      protocol.onLost((reason) => {
        if (ending) {
          protocol.close(`the daemon is shutting down (${reason})`);
          return;
        }
        // the agent socket died with the ssh session, and a relay's client is out of reach until the resume
        deps.agentUpstream(clientId, undefined);
        live.grace = setTimeout(() => {
          log(`[daemon] ${id}: the grace ended`);
          protocol.close('the reconnection grace ended');
        }, graceMs);
        lostChanged.fire();
        presence();
        log(`[daemon] ${id} lost (${reason}); held for ${graceMs} ms`);
      });
      presence();
      log(`[daemon] ${id}: client ${clientId} (${accepted.hello.deviceName}, app ${accepted.hello.appVersion}) attached`);
    }
    protocol.onClose((reason) => {
      deviceNames.delete(id);
      for (const disposable of disposables.reverse()) disposable.dispose();
      deps.connectionClosed(id);
      presence();
      log(`[daemon] ${id} closed: ${reason}`);
    });
    protocol.startKeepAlive();
  };

  return {
    accept: (socket, token) => {
      if (unauthenticated.size >= MAX_UNAUTHENTICATED) {
        log(`[daemon] refused a connection: ${MAX_UNAUTHENTICATED} connections are already authenticating`);
        socket.destroy();
        return;
      }
      unauthenticated.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
        socketIds.delete(socket);
        unauthenticated.delete(socket);
      });
      const protocol = createPersistentProtocol({ socket: streamSocket(socket), maxBodyBytes: HANDSHAKE_MAX_BYTES, log });
      sockets.set(socket, protocol);
      acceptConnection({
        protocol,
        token,
        answer,
        accepted: (accepted) => {
          unauthenticated.delete(socket);
          connected(socket, protocol, accepted);
        },
        // runs from a timer too, so it only logs
        failed: (reason) => log(`[daemon] refused a connection: ${reason}`),
      });
    },
    announce: (event, by) => {
      const deviceName = deviceNames.get(by);
      if (deviceName === undefined) {
        log(`[daemon] ${event}: ${by} is no longer open, so no device is named to the others`);
        return;
      }
      for (const live of clients.values()) if (live.id !== by && !live.grace && live.endings.has(event)) live.tellEnding(event, deviceName);
    },
    endAll: async (except) => {
      ending = true;
      // a connection inside its grace has no socket left to end
      for (const live of [...clients.values()]) if (live.grace && !except?.has(live.id)) live.protocol.close('the daemon is shutting down');
      await Promise.all([...sockets].filter(([socket]) => !except?.has(socketIds.get(socket) ?? '')).map(([socket, protocol]) => new Promise<void>((resolve) => {
        // a peer that never ends its side is cut off
        const timer = setTimeout(() => socket.destroy(), END_TIMEOUT_MS);
        socket.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        // its protocol stops its keepalive and sends first, which would otherwise write after the end until the peer closes
        protocol.end('the daemon is shutting down');
      })));
    },
    destroyAll: () => {
      ending = true;
      for (const socket of sockets.keys()) socket.destroy();
      for (const live of [...clients.values()]) live.protocol.close('the daemon stopped');
    },
  };
}
