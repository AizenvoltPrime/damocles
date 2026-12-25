import type { Duplex } from 'node:stream';
import type { Disposable } from '../../../platform/disposable';
import { channelTransport } from '../../../remote/channel-transport';
import { listeners } from '../../../remote/listeners';
import { HANDSHAKE_MAX_BYTES, sayHello, type HostFacts } from '../../../remote/handshake';
import { CHANNEL, createMux, MAX_FRAME_BYTES, type StreamChannel } from '../../../remote/mux';
import { createPersistentProtocol, type ByteSocket } from '../../../remote/persistent-protocol';
import { holdStream, MAX_UNCLAIMED_STREAM_BYTES } from '../../../remote/tunnel-pipe';
import { PROTOCOL_VERSION } from '../../../remote/protocol-version';
import { streamSocket } from '../../../remote/stream-transport';
import { CORE_MAX_MESSAGE_BYTES } from '../../core-protocol/attached-transport';
import { createEndpoint, type CoreTransport, type Endpoint } from '../../core-protocol/endpoint';
import { ERROR_CODEC } from '../../core-protocol/errors';
import {
  CLIENT_TO_CONTROL,
  CONTROL_MAX_MESSAGE_BYTES,
  CONTROL_TO_CLIENT,
  FROZEN_CLIENT_TO_CONTROL,
  type AttachedClient,
  type Run,
  type ClientToControl,
  type ControlToClient,
  type FrozenClientToControl,
} from '../../daemon/control-messages';
import { CLIENT_TO_WORKSPACE, WORKSPACE_MAX_MESSAGE_BYTES, WORKSPACE_TO_CLIENT, type ClientToWorkspace, type WorkspaceToClient } from '../../workspace/messages';
import { CLIENT_TO_PORTS, PORTS_MAX_MESSAGE_BYTES, PORTS_TO_CLIENT, type ClientToPorts, type PortsToClient } from '../../daemon/ports/ports-messages';

export interface ConnectOptions {
  // the transport's byte stream, already past the bridge's authentication
  readonly stream: Duplex;
  readonly appVersion: string;
  readonly clientId: string;
  readonly deviceName: string;
  // the hello's protocol version: PROTOCOL_VERSION unless the e2e hooks name another
  readonly protocolVersion?: number;
  // damocles.desktop.remote.terminalIdleDays, sent in control.attach
  readonly terminalIdleDays: number;
  // a daemon of another protocol refused the hello: its connection stays open for the frozen control commands, handed here
  // before the connect rejects with OtherProtocolError; without it that connection closes
  readonly onOtherProtocol?: (daemon: OtherProtocolDaemon) => void;
  // e2e hooks only: every byte this computer writes to the daemon, as written
  readonly recordSent?: (bytes: Uint8Array) => void;
  readonly log: (line: string) => void;
}

/** A daemon of another protocol version, reached for the frozen control commands alone (listRuns, the shutdowns, handOver, mirror.sync). */
export interface OtherProtocolDaemon {
  readonly serverVersion: string;
  readonly protocolVersion: number;
  // the refusal's FROZEN_FEATURES names; empty from a daemon that predates the field
  readonly frozenFeatures: readonly string[];
  readonly control: Endpoint<FrozenClientToControl, ControlToClient>;
  receiveStream(id: number, maxBytes: number, onChunk: (bytes: Uint8Array) => Promise<void>): Promise<number>;
  onClose(listener: (reason: string) => void): Disposable;
  close(reason: string): void;
}

/** The daemon runs another protocol version; when the connect was given onOtherProtocol, that handler holds its connection. */
export class OtherProtocolError extends Error {
  override readonly name: string = 'OtherProtocolError';
}

// The daemon resumes a dropped connection by its reconnection token, and both sides replay what they hold.
export const RESUME_FEATURE = 'protocol.resume';
// The daemon tells an attach that asks which devices are attached (control.clients).
export const CLIENTS_FEATURE = 'clients';
// The daemon reports its listening ports and the URLs its terminals print, and carries tunnel streams (`ports`).
export const PORTS_FEATURE = 'ports';
// The daemon pushes its run list to an attach that asks (control.runs).
export const RUNS_FEATURE = 'control.runs';
// The daemon marks a terminal whose host stopped answering (terminals.responding) and serves terminals.endHost.
export const NOT_RESPONDING_FEATURE = 'terminals.notResponding';
// The daemon serves control.handOver, and its terminals outlive it in their terminal hosts.
export const HAND_OVER_FEATURE = 'control.handOver';
// The daemon serves control.handOverIfIdle, which decides a hand-over on its own runs and pending damocles --wait requests.
export const HAND_OVER_IF_IDLE_FEATURE = 'control.handOverIfIdle';
// The daemon tells an attach that asks which device removes the server (control.removing).
export const REMOVING_FEATURE = 'control.removing';
// The daemon tells an attach that asks which device's switch ends it (control.handingOver).
export const HANDING_OVER_FEATURE = 'control.handingOver';

/** The daemon could not connect a tunnel's target. */
export class TunnelConnectError extends Error {
  override readonly name: string = 'TunnelConnectError';
}

export type ResumeOutcome = 'resumed' | 'refused';

/** One authority's connection after its welcome: the daemon's facts and the endpoints over its control and workspace channels. */
export interface RemoteConnection {
  readonly facts: HostFacts;
  // the daemon's server version, <app version>+<build> for a server package (welcome.serverVersion)
  readonly serverVersion: string;
  // what the daemon lists in welcome.features; a newer command is called only when it is listed
  readonly features: readonly string[];
  // serverTime minus the midpoint of hello and welcome on this computer's clock, from the latest handshake (a resume measures again)
  readonly skewMs: number;
  // the epoch of the daemon's core, as the welcome and then each coreState named it, drawn at random: two connections that name
  // one reach one daemon. Null until that daemon first started a core
  readonly coreEpoch: string | null;
  readonly control: Endpoint<ClientToControl, ControlToClient>;
  readonly workspace: Endpoint<ClientToWorkspace, WorkspaceToClient>;
  // the `ports` channel; its events flow once watched, and only from a daemon that lists PORTS_FEATURE
  readonly ports: Endpoint<ClientToPorts, PortsToClient>;
  // a tunnel stream to host:port on the target, once the daemon connected it
  openTunnel(host: string, port: number): Promise<StreamChannel>;
  // a stream to name in a request (containers.*), holding what arrives before its reader subscribes
  openStream(): StreamChannel;
  // the `core` channel, whose messages each attach generation tags (attachedTransport)
  readonly coreChannel: CoreTransport;
  // the bytes of a stream the daemon opened (a mirror.sync change), handed to onChunk in order; resolves the byte count once
  // the daemon ended it, rejects past maxBytes or when the connection closes first
  receiveStream(id: number, maxBytes: number, onChunk: (bytes: Uint8Array) => Promise<void>): Promise<number>;
  // once, with why the connection ended
  onClose(listener: (reason: string) => void): Disposable;
  // the transport dropped while the daemon can resume the connection: everything waits for resume, or a close
  onLost(listener: (reason: string) => void): Disposable;
  lost(): boolean;
  // since: the missed deadline the suspect state counts from (epoch ms); undefined once a frame arrived again
  onSuspect(listener: (since: number | undefined) => void): Disposable;
  suspectSince(): number | undefined;
  // hello with the reconnection token over a new transport: resumed, or refused, after which only a fresh connection helps
  resume(stream: Duplex): Promise<ResumeOutcome>;
  // destroys the transport alone, which leaves a resumable connection lost (closed otherwise)
  cutTransport(): void;
  // the devices attached to the daemon, this one marked self, by device name; empty from a daemon that does not list clients
  devices(): readonly AttachedClient[];
  onDevices(listener: () => void): Disposable;
  // the daemon's runs after each change, and at once the latest it sent; only from a daemon that lists RUNS_FEATURE
  onRuns(listener: (runs: readonly Run[]) => void): Disposable;
  // the files of each pending damocles --wait as the latest runs event listed them; empty from a daemon that does not list
  // runs.cliWaits
  cliWaits(): readonly string[];
  // the endpoint.execute requests clients hold open on the daemon's core as the latest runs event counted them; 0 from a
  // daemon that does not list runs.modelRequests
  modelRequests(): number;
  // another device removes the server, named by its device name; the daemon ends this connection next. Only from a daemon
  // that lists REMOVING_FEATURE
  onRemoving(listener: (deviceName: string) => void): Disposable;
  // another device's switch ends the daemon, named by its device name; the daemon ends this connection next. Only from a daemon
  // that lists HANDING_OVER_FEATURE
  onHandingOver(listener: (deviceName: string) => void): Disposable;
  // ends this connection only; the daemon keeps its terminals for the next one
  close(reason: string): void;
}

/**
 * hello, welcome and control.attach over the stream (docs/invariants.md "Remote daemon and wire"). The mux, both channels and
 * their endpoints exist before hello, so no frame arrives for a channel not listened to; a violation on either endpoint closes
 * this connection only.
 */
export async function connect(options: ConnectOptions): Promise<RemoteConnection> {
  const { log } = options;
  const record = options.recordSent;
  // every stream the connection writes, a resume's included, so a recording misses no byte
  const socketOf = (stream: Duplex): ByteSocket => {
    const socket = streamSocket(stream);
    return record ? { ...socket, write: (bytes: Uint8Array) => { record(bytes); return socket.write(bytes); } } : socket;
  };
  const protocol = createPersistentProtocol({ socket: socketOf(options.stream), maxBodyBytes: MAX_FRAME_BYTES, log });
  const close = (reason: string): void => protocol.close(reason);
  const mux = createMux({ protocol, side: 'client', acceptStreams: true, onOverflow: () => close('held frames over the bound'), onViolation: close, log });
  const controlChannel = mux.messageChannel(CHANNEL.control, CONTROL_MAX_MESSAGE_BYTES);
  const workspaceChannel = mux.messageChannel(CHANNEL.workspace, WORKSPACE_MAX_MESSAGE_BYTES);
  const portsChannel = mux.messageChannel(CHANNEL.ports, PORTS_MAX_MESSAGE_BYTES);
  const coreChannel = channelTransport(mux.messageChannel(CHANNEL.core, CORE_MAX_MESSAGE_BYTES), CORE_MAX_MESSAGE_BYTES, close);
  let closedWith: string | undefined;
  const closeListeners = listeners<[string]>(log);
  let transport = options.stream;
  const lostListeners = listeners<[string]>(log);
  const suspectListeners = listeners<[number | undefined]>(log);
  const deviceListeners = listeners<[]>(log);
  const runListeners = listeners<[readonly Run[]]>(log);
  const removingListeners = listeners<[string]>(log);
  const handingOverListeners = listeners<[string]>(log);
  // once, with why it ended; a listener added after the close runs at once
  const onClose = (listener: (reason: string) => void): Disposable => {
    if (closedWith === undefined) return closeListeners.add(listener);
    listener(closedWith);
    return { dispose: () => undefined };
  };
  let devices: readonly AttachedClient[] = [];
  let suspectSince: number | undefined;
  protocol.onLost((reason) => {
    suspectSince = undefined;
    lostListeners.fire(reason);
  });
  protocol.onSuspect((since) => {
    suspectSince = since;
    suspectListeners.fire(since);
  });
  protocol.onClose((reason) => {
    closedWith = reason;
    mux.dispose();
    closeListeners.fire(reason);
  });
  const controlTransport = channelTransport(controlChannel, CONTROL_MAX_MESSAGE_BYTES, close);
  const control = createEndpoint<ClientToControl, ControlToClient>({
    transport: controlTransport,
    outgoing: CLIENT_TO_CONTROL,
    incoming: CONTROL_TO_CLIENT,
    log,
    onViolation: (err) => close(err.message),
  });
  const workspace = createEndpoint<ClientToWorkspace, WorkspaceToClient>({
    transport: channelTransport(workspaceChannel, WORKSPACE_MAX_MESSAGE_BYTES, close),
    outgoing: CLIENT_TO_WORKSPACE,
    incoming: WORKSPACE_TO_CLIENT,
    log,
    errors: ERROR_CODEC,
    onViolation: (err) => close(err.message),
  });
  const ports = createEndpoint<ClientToPorts, PortsToClient>({
    transport: channelTransport(portsChannel, PORTS_MAX_MESSAGE_BYTES, close),
    outgoing: CLIENT_TO_PORTS,
    incoming: PORTS_TO_CLIENT,
    log,
    checkOutgoing: true,
    onViolation: (err) => close(err.message),
  });
  closeListeners.add((reason) => {
    control.close(reason);
    workspace.close(reason);
    ports.close(reason);
  });
  control.onEvent('clients', ({ clients }) => {
    devices = clients;
    deviceListeners.fire();
  });
  let latestRuns: readonly Run[] | undefined;
  let cliWaits: readonly string[] = [];
  let modelRequests = 0;
  control.onEvent('runs', (event) => {
    latestRuns = event.runs;
    cliWaits = event.cliWaits ?? [];
    modelRequests = event.modelRequests ?? 0;
    runListeners.fire(event.runs);
  });
  let coreEpoch: string | null = null;
  control.onEvent('coreState', (state) => {
    coreEpoch = state.epoch;
  });
  control.onEvent('removing', ({ deviceName }) => removingListeners.fire(deviceName));
  control.onEvent('handingOver', ({ deviceName }) => handingOverListeners.fire(deviceName));
  const protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
  const inbox = streamInbox(close);
  mux.onStream((stream) => inbox.opened(stream));
  closeListeners.add((reason) => inbox.closed(reason));
  const outcome = await (async () => {
    const answer = await sayHello(protocol, { appVersion: options.appVersion, protocolVersion, clientId: options.clientId, deviceName: options.deviceName });
    if (answer.kind === 'refused') {
      const why = `The daemon (version ${answer.refused.serverVersion}, protocol ${answer.refused.protocolVersion}) refused this app's protocol ${protocolVersion}`;
      if (answer.refused.reason !== 'protocol' || !options.onOtherProtocol) throw new Error(why);
      // the control channel now serves the frozen commands alone
      control.close('the daemon speaks another protocol');
      protocol.startKeepAlive();
      const frozen = createEndpoint<FrozenClientToControl, ControlToClient>({ transport: controlTransport, outgoing: FROZEN_CLIENT_TO_CONTROL, incoming: CONTROL_TO_CLIENT, log, onViolation: (err) => close(err.message) });
      closeListeners.add((reason) => frozen.close(reason));
      options.onOtherProtocol({
        serverVersion: answer.refused.serverVersion,
        protocolVersion: answer.refused.protocolVersion,
        frozenFeatures: answer.refused.frozenFeatures ?? [],
        control: frozen,
        receiveStream: (id, maxBytes, onChunk) => inbox.receive(id, maxBytes, onChunk),
        onClose,
        close,
      });
      throw new OtherProtocolError(why);
    }
    protocol.startKeepAlive();
    if (closedWith !== undefined) throw new Error(`The connection closed: ${closedWith}`);
    // a coreState read along with the welcome is the newer one
    coreEpoch ??= answer.welcome.coreEpoch;
    log(`[remote] welcome from daemon ${answer.welcome.serverVersion} on ${answer.welcome.facts.os}, clock skew ${Math.round(answer.skewMs)} ms`);
    const { features } = answer.welcome;
    await control.request('attach', { terminalIdleDays: options.terminalIdleDays, ...(features.includes(CLIENTS_FEATURE) ? { watchClients: true } : {}), ...(features.includes(RUNS_FEATURE) ? { watchRuns: true } : {}), ...(features.includes(REMOVING_FEATURE) ? { watchRemoval: true } : {}), ...(features.includes(HANDING_OVER_FEATURE) ? { watchHandOver: true } : {}) });
    // a drop before the attach landed fails the connect; after it, the daemon holds the connection for a resume
    if (answer.welcome.features.includes(RESUME_FEATURE)) protocol.holdOnDrop();
    return answer;
  })().catch((err: unknown) => {
    // a connection that never attached is ended, so its bridge exits and the daemon stops counting it as a client; one handed
    // to onOtherProtocol is its holder's
    if (!(err instanceof OtherProtocolError)) close(err instanceof Error ? err.message : String(err));
    throw err;
  });
  const { reconnectionToken } = outcome.welcome;
  let skewMs = outcome.skewMs;
  const resume = async (stream: Duplex): Promise<ResumeOutcome> => {
    if (closedWith !== undefined) throw new Error(`The connection closed: ${closedWith}`);
    if (!protocol.lost()) throw new Error('Only a dropped connection resumes');
    const handshake = createPersistentProtocol({ socket: socketOf(stream), maxBodyBytes: HANDSHAKE_MAX_BYTES, log });
    const answer = await sayHello(handshake, { appVersion: options.appVersion, protocolVersion, clientId: options.clientId, deviceName: options.deviceName, reconnectionToken }).catch((err: unknown) => {
      handshake.close(err instanceof Error ? err.message : String(err));
      throw err;
    });
    if (answer.kind === 'refused') {
      handshake.close(`the daemon refused the resume: ${answer.refused.reason}`);
      return 'refused';
    }
    if (!answer.resumedRest) {
      handshake.close('a welcome that did not resume');
      throw new Error('The daemon welcomed the reconnection token without resuming the connection');
    }
    // a close while hello was on its way leaves nothing to resume
    if (closedWith !== undefined) {
      stream.destroy();
      throw new Error(`The connection closed: ${closedWith}`);
    }
    transport = stream;
    protocol.resume(socketOf(stream), answer.resumedRest);
    suspectSince = undefined;
    skewMs = answer.skewMs;
    log(`[remote] the connection resumed, clock skew ${Math.round(answer.skewMs)} ms`);
    return 'resumed';
  };
  return {
    facts: outcome.welcome.facts,
    serverVersion: outcome.welcome.serverVersion,
    features: outcome.welcome.features,
    get skewMs() {
      return skewMs;
    },
    get coreEpoch() {
      return coreEpoch;
    },
    control,
    workspace,
    ports,
    openTunnel: async (host, port) => {
      if (!outcome.welcome.features.includes(PORTS_FEATURE)) throw new TunnelConnectError('The daemon carries no tunnels');
      const stream = holdStream(mux.openStream());
      const answer = await ports.request('connect', { stream: stream.id, host, port }).catch((err: unknown) => {
        stream.end();
        throw err;
      });
      if (!answer.ok) {
        // the daemon ended its side; this one ends too, or the stream counts against MAX_OPEN_STREAMS for the connection's life
        stream.end();
        throw new TunnelConnectError(`The daemon could not connect ${host}:${port}: ${answer.error}`);
      }
      return stream;
    },
    openStream: () => holdStream(mux.openStream()),
    coreChannel,
    receiveStream: (id, maxBytes, onChunk) => inbox.receive(id, maxBytes, onChunk),
    onClose,
    onLost: lostListeners.add,
    lost: () => protocol.lost(),
    onSuspect: suspectListeners.add,
    suspectSince: () => suspectSince,
    resume,
    cutTransport: () => {
      if (!protocol.lost()) transport.destroy();
    },
    devices: () => devices,
    onDevices: deviceListeners.add,
    onRuns: (listener) => {
      const subscription = runListeners.add(listener);
      if (latestRuns !== undefined) listener(latestRuns);
      return subscription;
    },
    cliWaits: () => cliWaits,
    modelRequests: () => modelRequests,
    onRemoving: removingListeners.add,
    onHandingOver: handingOverListeners.add,
    close,
  };
}

type StreamEvent = { readonly chunk: Uint8Array } | { readonly end: true };

interface StreamSlot {
  stream?: StreamChannel;
  readonly chunks: Uint8Array[];
  bytes: number;
  ended: boolean;
  sink?: (event: StreamEvent) => void;
}

interface StreamInbox {
  opened(stream: StreamChannel): void;
  receive(id: number, maxBytes: number, onChunk: (bytes: Uint8Array) => Promise<void>): Promise<number>;
  closed(reason: string): void;
}

// A stream's open can arrive before the answer naming it is read, and the mux drops data no listener takes, so every stream
// the daemon opens is buffered from its open until a receive claims it by id.
function streamInbox(close: (reason: string) => void): StreamInbox {
  const slots = new Map<number, StreamSlot>();
  const failures = new Set<(reason: string) => void>();
  let closedWith: string | undefined;
  const slotOf = (id: number): StreamSlot => {
    const existing = slots.get(id);
    if (existing) return existing;
    const created: StreamSlot = { chunks: [], bytes: 0, ended: false };
    slots.set(id, created);
    return created;
  };
  const unclaimedBytes = (): number => [...slots.values()].reduce((sum, slot) => sum + (slot.sink ? 0 : slot.bytes), 0);
  const deliver = (slot: StreamSlot, event: StreamEvent): void => {
    if (slot.sink) {
      slot.sink(event);
      return;
    }
    if ('end' in event) {
      slot.ended = true;
      return;
    }
    slot.chunks.push(event.chunk);
    slot.bytes += event.chunk.length;
    if (unclaimedBytes() > MAX_UNCLAIMED_STREAM_BYTES) close('the daemon sent more stream bytes than were asked for');
  };
  return {
    opened: (stream) => {
      const slot = slotOf(stream.id);
      slot.stream = stream;
      stream.onData((chunk) => deliver(slot, { chunk }));
      stream.onEnd(() => deliver(slot, { end: true }));
    },
    receive: (id, maxBytes, onChunk) => {
      if (closedWith !== undefined) return Promise.reject(new Error(`The connection closed: ${closedWith}`));
      const slot = slotOf(id);
      if (slot.sink) return Promise.reject(new Error(`stream ${id} is already being received`));
      return new Promise<number>((resolve, reject) => {
        let total = 0;
        let writing = Promise.resolve();
        let settled = false;
        const settle = (outcome: () => void): void => {
          if (settled) return;
          settled = true;
          failures.delete(onClosed);
          slots.delete(id);
          // our direction closes too, so the stream stops counting against the open limit
          slot.stream?.end();
          outcome();
        };
        const fail = (err: unknown): void => settle(() => reject(err instanceof Error ? err : new Error(String(err))));
        const onClosed = (reason: string): void => fail(new Error(`The connection closed: ${reason}`));
        failures.add(onClosed);
        slot.sink = (event) => {
          if ('end' in event) {
            writing.then(() => settle(() => resolve(total)), fail);
            return;
          }
          total += event.chunk.length;
          if (total > maxBytes) {
            fail(new Error(`stream ${id} carried more than the ${maxBytes} bytes it was named for`));
            return;
          }
          const chunk = event.chunk;
          writing = writing.then(() => (settled ? undefined : onChunk(chunk)));
        };
        const buffered = slot.chunks.splice(0);
        slot.bytes = 0;
        for (const chunk of buffered) slot.sink({ chunk });
        if (slot.ended) slot.sink({ end: true });
      });
    },
    closed: (reason) => {
      closedWith = reason;
      for (const fail of [...failures]) fail(reason);
      slots.clear();
    },
  };
}
