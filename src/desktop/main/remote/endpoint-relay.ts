// Main's hops of the routed-endpoint transport (shared/endpoint-relay.ts, docs/custom-models.md "Reach"): a host's user.endpoint
// calls go to this computer's core as endpoint.serve with the attach they arrived on as the asker, and this computer's core's
// endpoint.viaHost calls go to a host's core as endpoint.execute once main checked the host and the URL against its own definition.
import { randomBytes } from 'node:crypto';
import type { Disposable } from '../../../platform/disposable';
import { ENDPOINT_EXPIRED_REMEMBERED, ENDPOINT_HANDLE_IDLE_MS, ENDPOINT_OPEN_LOCAL_RESERVED, ENDPOINT_OPEN_MAX_PER_HOST, ENDPOINT_QUEUE_MAX_PER_HOST, ENDPOINT_QUEUE_WAIT_MS, endpointRefusal, type EndpointAsker, type EndpointHandleParams, type EndpointRelayCalls, type ExecuteEndpointTarget, type ServeEndpointTarget, type UserEndpointTarget, type ViaHostEndpointTarget } from '../../../shared/endpoint-relay';
import { shownFrom, type HostReconnect } from '../../../shared/host-connection';
import type { LocatedDefinition } from '../../../shared/user-models';

export type ServeCalls = EndpointRelayCalls<ServeEndpointTarget, { readonly asker: EndpointAsker }>;

/** One attach of this computer to a host's core: who this computer is to that host, and how main reaches that core. */
export interface HostAttach {
  readonly asker: EndpointAsker;
  // the host's daemon lists userModels, so its core serves endpoint.execute
  readonly executes: boolean;
  // the host's daemon lists userModels.templateVars
  readonly templateVars: boolean;
  // the built-in provider ids whose extras and route the host's daemon refuses (builtinsNeedingUpdate)
  readonly builtinsNeedUpdate: readonly string[];
  // the attach's core is ready and has not ended
  readonly ready: () => boolean;
  // the attach is ready and its connection is neither suspect nor lost
  readonly usable: () => boolean;
  // the reconnect loop's phase for the attach's host while it is away (ShellHost.reconnect)
  readonly reconnect: () => HostReconnect | undefined;
  readonly execute: EndpointRelayCalls<ExecuteEndpointTarget>;
}

export interface EndpointRelayDeps {
  // this computer's core's endpoint.serve calls, and its end of an attach's tokens and requests
  readonly serve: ServeCalls;
  readonly serveDetach: (asker: EndpointAsker) => Promise<void>;
  // this computer's definitions located on saved hosts, relayable to hosts or not, read from its core at each open
  readonly located: () => Promise<readonly LocatedDefinition[]>;
  // a host's attach started or ended, its reconnect phase moved or its grace ended: the hosts' connected state may have changed
  readonly hostsChanged: () => void;
  readonly log: (line: string) => void;
}

// The loopback daemon's asker host id: HOST_ID refuses the @, so no saved host's id can name the same asker.
export const LOOPBACK_ASKER_HOST_ID = '@loopback';

// a viaHost request main holds for this computer's core, which holds one of its host's slots until it leaves `requests`: the
// host core's own handle once its open answered; askedBy: the host whose serve request it carries, absent for this computer's own
interface ViaHostRequest {
  readonly attach: HostAttach;
  readonly askedBy: string | undefined;
  readonly origin: string;
  inner: string | undefined;
  lastCall: number;
  pending: number;
  gone: boolean;
}

// an open waiting for a slot at its host
interface Waiting {
  readonly attach: HostAttach;
  readonly askedBy: string | undefined;
  readonly origin: string;
  readonly admitted: (handle: string) => void;
  readonly refused: (err: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
}

// this computer's own chats, as one asker among the hosts it relays for
const LOCAL_ASKER = '';
const askerOf = (askedBy: string | undefined): string => askedBy ?? LOCAL_ASKER;

/**
 * Whether url is a plain http(s) address, spelled as the URL parser writes it, within baseUrl: the same origin and a path at
 * or below the base's path on a segment boundary. The parser drops tab, CR and LF and rewrites dot segments, encoded dots,
 * backslashes and case, so an address whose spelling it changes is refused rather than read as what it would become.
 */
export function urlWithinBase(url: string, baseUrl: string): boolean {
  if (!plainHttpUrl(url) || !URL.canParse(baseUrl)) return false;
  const target = new URL(url);
  const base = new URL(baseUrl);
  if (target.origin !== base.origin) return false;
  const basePath = base.pathname.endsWith('/') ? base.pathname.slice(0, -1) : base.pathname;
  return target.pathname === basePath || target.pathname.startsWith(`${basePath}/`);
}

/**
 * An http(s) address with no userinfo and no fragment, spelled exactly as the URL parser writes it, whose path escapes no
 * separator: no % escape of . / \ @ %, a control or a byte past ASCII, which a server could decode into another path.
 */
export function plainHttpUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  if (parsed.href !== url || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return false;
  return [...parsed.pathname.matchAll(/%([0-9A-Fa-f]{2})/g)].every(([, hex]) => {
    const byte = Number.parseInt(hex!, 16);
    return byte >= 0x20 && byte < 0x7f && !'./\\@%'.includes(String.fromCharCode(byte));
  });
}

/** Whether url is a plain http(s) address (plainHttpUrl) at baseUrl's origin, any path: a saved definition's probe or router call. */
export function urlAtOrigin(url: string, baseUrl: string): boolean {
  return plainHttpUrl(url) && URL.canParse(baseUrl) && new URL(url).origin === new URL(baseUrl).origin;
}

const newHandle = (): string => randomBytes(16).toString('hex');

/**
 * Routes the four families' calls through main. A host's calls name this computer's definitions only through its core's own
 * checks (endpoint.serve); main adds the asker and holds nothing. Main holds this computer's core's viaHost requests, its own
 * chats' and those it serves for asking hosts, and is the one admission point to each target host: at most
 * ENDPOINT_OPEN_MAX_PER_HOST open there in all, ENDPOINT_OPEN_LOCAL_RESERVED of them never taken by asking hosts, the rest
 * shared by fewest open; an open past that waits (admit). A handle that had no call for ENDPOINT_HANDLE_IDLE_MS with none
 * pending is closed on the host, and a host attach's end leaves its requests refusing endpoint-host-offline until closed.
 */
export class EndpointRelay implements Disposable {
  private readonly deps: EndpointRelayDeps;
  // each saved host's current attach, by host id
  private readonly attaches = new Map<string, HostAttach>();
  // main's handle -> the request on a host's core
  private readonly requests = new Map<string, ViaHostRequest>();
  // opens waiting for a slot, by target host id, oldest first
  private readonly queues = new Map<string, Waiting[]>();
  // handles the sweep closed, which still answer `expired`
  private readonly expired = new Set<string>();
  // by host id: the end of its reconnect phase's grace, when its connected state turns
  private readonly graceEnds = new Map<string, { readonly at: number; readonly timer: ReturnType<typeof setTimeout> }>();
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(deps: EndpointRelayDeps) {
    this.deps = deps;
  }

  /** A host's user.endpoint calls as this computer's core serves them: asker is the attach they arrived on, never their params. */
  forward(asker: EndpointAsker): EndpointRelayCalls<UserEndpointTarget> {
    const { serve } = this.deps;
    return {
      open: (params, signal) => serve.open({ ...params, asker }, signal),
      write: (params, signal) => serve.write({ ...params, asker }, signal),
      head: (params, signal) => serve.head({ ...params, asker }, signal),
      read: (params, signal) => serve.read({ ...params, asker }, signal),
      close: (params) => serve.close({ ...params, asker }),
    };
  }

  /** An attach of this computer to a host's core; disposing it ends its requests both ways. */
  attached(attach: HostAttach): Disposable {
    const { hostId } = attach.asker;
    this.attaches.set(hostId, attach);
    this.armGrace(hostId, attach);
    this.deps.hostsChanged();
    return {
      dispose: () => {
        if (this.attaches.get(hostId) === attach) {
          this.attaches.delete(hostId);
          this.clearGrace(hostId);
        }
        let ended = 0;
        for (const request of this.requests.values()) {
          if (request.attach !== attach || request.gone) continue;
          request.gone = true;
          ended++;
        }
        for (const waiting of [...(this.queues.get(hostId) ?? [])]) {
          if (waiting.attach !== attach) continue;
          this.unqueue(hostId, waiting);
          waiting.refused(endpointRefusal('endpoint-host-offline'));
          ended++;
        }
        if (ended > 0) this.deps.log(`[remote] ${ended} endpoint requests through ${hostId} ended with its attach`);
        this.deps.serveDetach(attach.asker).catch((err: unknown) => this.deps.log(`[remote] ending the endpoint requests of ${hostId} on this computer failed: ${err instanceof Error ? err.message : String(err)}`));
        this.deps.hostsChanged();
      },
    };
  }

  /** Who the host's current attach is to this computer's core; undefined while it has none. */
  askerOf(hostId: string): EndpointAsker | undefined {
    return this.attaches.get(hostId)?.asker;
  }

  /**
   * Whether this computer's core reaches an endpoint on the host: its attach is ready, its daemon lists userModels, and its
   * connection is usable or away for less than the grace a dot waits (shownFrom), so a heartbeat blip changes no reason and
   * no registration. viaHost.open refuses at once while the connection is not usable.
   */
  connected(hostId: string): boolean {
    const attach = this.present(hostId);
    return attach !== undefined && attach.executes;
  }

  /** Whether the host is connected as connected() reads it but its daemon predates userModels, so only an update reaches it. */
  needsUpdate(hostId: string): boolean {
    const attach = this.present(hostId);
    return attach !== undefined && !attach.executes;
  }

  /** Whether the host is connected as connected() reads it but its daemon predates chat template variables. */
  templateVarsNeedUpdate(hostId: string): boolean {
    const attach = this.present(hostId);
    return attach !== undefined && attach.executes && !attach.templateVars;
  }

  /** The built-in provider ids whose extras and route the host's daemon refuses, while it is connected as connected() reads it. */
  builtinsNeedUpdate(hostId: string): readonly string[] {
    return this.present(hostId)?.builtinsNeedUpdate ?? [];
  }

  /** The reconnect loop moved: each host's connected state turns at its grace's end, one timer per host, then hostsChanged. */
  reconnectChanged(): void {
    for (const [hostId, attach] of this.attaches) this.armGrace(hostId, attach);
    this.deps.hostsChanged();
  }

  // the host's ready attach while it is usable or inside a reconnect phase's grace; unusable with no phase, no loop ends it
  private present(hostId: string): HostAttach | undefined {
    const attach = this.attaches.get(hostId);
    if (attach === undefined || !attach.ready()) return undefined;
    if (attach.usable()) return attach;
    const reconnect = attach.reconnect();
    return reconnect !== undefined && Date.now() < shownFrom(reconnect) ? attach : undefined;
  }

  private armGrace(hostId: string, attach: HostAttach): void {
    const reconnect = attach.reconnect();
    const at = reconnect === undefined ? undefined : shownFrom(reconnect);
    const current = this.graceEnds.get(hostId);
    if (current !== undefined && current.at === at) return;
    this.clearGrace(hostId);
    const now = Date.now();
    if (at === undefined || at <= now) return;
    const timer = setTimeout(() => {
      this.graceEnds.delete(hostId);
      this.deps.hostsChanged();
    }, at - now);
    timer.unref();
    this.graceEnds.set(hostId, { at, timer });
  }

  private clearGrace(hostId: string): void {
    clearTimeout(this.graceEnds.get(hostId)?.timer);
    this.graceEnds.delete(hostId);
  }

  /** A new local core holds none of the requests the one before it opened, so each is closed on its host. */
  localCoreStarted(): void {
    const handles = [...this.requests.keys()];
    if (handles.length > 0) this.deps.log(`[remote] closing ${handles.length} endpoint requests an ended engine left on hosts`);
    for (const handle of handles) this.drop(handle, 'the engine ended');
  }

  /** This computer's core's endpoint.viaHost calls. */
  readonly viaHost: EndpointRelayCalls<ViaHostEndpointTarget> = {
    open: async ({ target, ...request }, signal) => {
      if (target.definitionId === undefined) {
        // only a probe of a draft the user has not saved names no definition
        if (request.purpose !== 'probe') throw endpointRefusal('not-relayed');
        if (!plainHttpUrl(target.url)) throw endpointRefusal('outside-base');
      } else {
        const definition = (await this.deps.located()).find((candidate) => candidate.id === target.definitionId);
        if (definition === undefined || definition.hostId !== target.hostId) throw endpointRefusal('not-relayed');
        // a probe or router call of a saved definition reads paths at its origin (llama.cpp's /models, /props), never another origin
        const within = request.purpose === 'probe' ? urlAtOrigin(target.url, definition.baseUrl) : urlWithinBase(target.url, definition.baseUrl);
        if (!within) throw endpointRefusal('outside-base');
      }
      // taken after the definition's read, so an attach that ended during it is never used
      const attach = this.attaches.get(target.hostId);
      if (attach === undefined || !attach.executes || !attach.usable()) throw endpointRefusal('endpoint-host-offline');
      const askedBy = target.askedBy;
      const handle = await this.admit(attach, askedBy, new URL(target.url).origin, signal);
      const held = this.requests.get(handle)!;
      // a slot freed while the connection was suspect or lost: the open would wait on a replay
      if (!attach.usable()) {
        this.release(handle, held);
        throw endpointRefusal('endpoint-host-offline');
      }
      // not aborted on the host, whose open answers at once: main closes what it opened, so the host never counts more than main
      const opened = attach.execute.open({ ...request, target: { url: target.url } });
      let left = false;
      try {
        held.inner = (await untilAborted(opened, signal)).handle;
      } catch (err) {
        left = signal?.aborted === true;
        if (!left) this.release(handle, held);
        // its pending call stays counted until the host answers, so no sweep frees a slot the host still holds
        else opened.then(({ handle: inner }) => {
          held.pending--;
          held.inner = inner;
          const why = 'its caller left while it opened';
          if (this.requests.get(handle) === held) this.drop(handle, why);
          else if (!held.gone) this.closeOnHost(held, why);
        }, () => {
          held.pending--;
          this.release(handle, held);
        });
        throw err;
      } finally {
        if (!left) held.pending--;
        held.lastCall = Date.now();
      }
      // the attach ended or the handle expired while the host answered: its request goes too
      if (held.gone || this.requests.get(handle) !== held) {
        this.closeOnHost(held, 'it ended while it opened');
        this.release(handle, held);
        throw endpointRefusal('endpoint-host-offline');
      }
      this.deps.log(`[remote] endpoint.viaHost.open on ${target.hostId}: ${held.origin}${target.definitionId === undefined ? ' (probe of a draft)' : ` for ${target.definitionId}`}${askedBy === undefined ? '' : `, asked by ${askedBy}`}`);
      return { handle };
    },
    write: ({ handle, ...rest }, signal) => this.call(handle, (attach, inner) => attach.execute.write({ ...rest, handle: inner }, signal)),
    head: ({ handle }, signal) => this.call(handle, (attach, inner) => attach.execute.head({ handle: inner }, signal)),
    read: ({ handle }, signal) => this.call(handle, (attach, inner) => attach.execute.read({ handle: inner }, signal)),
    close: async ({ handle }: EndpointHandleParams) => {
      const held = this.requests.get(handle);
      if (held === undefined) return;
      this.release(handle, held);
      if (held.gone || held.inner === undefined) return;
      await held.attach.execute.close({ handle: held.inner });
    },
  };

  /**
   * A slot at the attach's host for this open, as a held request under the handle it resolves: at once while the host has
   * one for this asker, else after waiting at most ENDPOINT_QUEUE_WAIT_MS among at most ENDPOINT_QUEUE_MAX_PER_HOST waiting
   * opens, then `too-many-open` (`endpoint-host-offline` if the connection is not usable then). The caller's abort takes it
   * out of the queue.
   */
  private admit(attach: HostAttach, askedBy: string | undefined, origin: string, signal: AbortSignal | undefined): Promise<string> {
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    const hostId = attach.asker.hostId;
    return new Promise<string>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.unqueue(hostId, waiting)) return;
        reject(signal!.reason);
      };
      const timer = setTimeout(() => {
        if (!this.unqueue(hostId, waiting)) return;
        if (!attach.usable()) {
          reject(endpointRefusal('endpoint-host-offline'));
          return;
        }
        this.deps.log(`[remote] an endpoint request to ${hostId} waited ${ENDPOINT_QUEUE_WAIT_MS} ms for one of its ${ENDPOINT_OPEN_MAX_PER_HOST} slots`);
        reject(endpointRefusal('too-many-open'));
      }, ENDPOINT_QUEUE_WAIT_MS);
      timer.unref();
      const waiting: Waiting = { attach, askedBy, origin, admitted: resolve, refused: reject, timer, signal, onAbort };
      signal?.addEventListener('abort', onAbort, { once: true });
      const queue = this.queues.get(hostId) ?? [];
      this.queues.set(hostId, queue);
      queue.push(waiting);
      this.pump(hostId);
      if (queue.includes(waiting) && queue.length > ENDPOINT_QUEUE_MAX_PER_HOST) {
        this.unqueue(hostId, waiting);
        this.deps.log(`[remote] refused an endpoint request to ${hostId}: ${ENDPOINT_QUEUE_MAX_PER_HOST} already wait for a slot`);
        reject(endpointRefusal('too-many-open'));
      }
    });
  }

  // Admits waiting opens while the host has a slot: a local open below the reserve first, else the asker (this computer's
  // chats count as one) with the fewest open, oldest first among equals; asking hosts never hold more than limit - reserve.
  private pump(hostId: string): void {
    const queue = this.queues.get(hostId);
    const attach = this.attaches.get(hostId);
    while (queue !== undefined && queue.length > 0 && attach !== undefined) {
      const open = new Map<string, number>();
      let total = 0;
      for (const held of this.requests.values()) {
        if (held.attach !== attach || held.gone) continue;
        total++;
        open.set(askerOf(held.askedBy), (open.get(askerOf(held.askedBy)) ?? 0) + 1);
      }
      if (total >= ENDPOINT_OPEN_MAX_PER_HOST) return;
      const local = open.get(LOCAL_ASKER) ?? 0;
      const relayedFull = total - local >= ENDPOINT_OPEN_MAX_PER_HOST - ENDPOINT_OPEN_LOCAL_RESERVED;
      const eligible = queue.filter((waiting) => waiting.attach === attach && (waiting.askedBy === undefined || !relayedFull));
      if (eligible.length === 0) return;
      const countOf = (waiting: Waiting): number => open.get(askerOf(waiting.askedBy)) ?? 0;
      const next = (local < ENDPOINT_OPEN_LOCAL_RESERVED ? eligible.find((waiting) => waiting.askedBy === undefined) : undefined)
        ?? eligible.reduce((best, waiting) => (countOf(waiting) < countOf(best) ? waiting : best));
      this.unqueue(hostId, next);
      const handle = newHandle();
      this.requests.set(handle, { attach, askedBy: next.askedBy, origin: next.origin, inner: undefined, lastCall: Date.now(), pending: 1, gone: false });
      this.sweep();
      next.admitted(handle);
    }
  }

  // false when the open already left the queue
  private unqueue(hostId: string, waiting: Waiting): boolean {
    const queue = this.queues.get(hostId);
    const index = queue?.indexOf(waiting) ?? -1;
    if (index < 0) return false;
    queue!.splice(index, 1);
    if (queue!.length === 0) this.queues.delete(hostId);
    clearTimeout(waiting.timer);
    waiting.signal?.removeEventListener('abort', waiting.onAbort);
    return true;
  }

  // the request leaves its slot, once, and a waiting open may take it
  private release(handle: string, held: ViaHostRequest): void {
    if (this.requests.get(handle) !== held) return;
    this.requests.delete(handle);
    this.pump(held.attach.asker.hostId);
  }

  // a call on a held request, counted while it is pending so a long poll keeps it alive
  private async call<R>(handle: string, run: (attach: HostAttach, inner: string) => Promise<R>): Promise<R> {
    const held = this.requests.get(handle);
    if (held === undefined && this.expired.has(handle)) throw endpointRefusal('expired');
    if (held === undefined || held.inner === undefined) throw endpointRefusal('unknown-handle');
    if (held.gone) throw endpointRefusal('endpoint-host-offline');
    held.pending++;
    held.lastCall = Date.now();
    try {
      return await run(held.attach, held.inner);
    } finally {
      held.pending--;
      held.lastCall = Date.now();
    }
  }

  private drop(handle: string, why: string): void {
    const held = this.requests.get(handle);
    if (held === undefined) return;
    this.release(handle, held);
    if (!held.gone) this.closeOnHost(held, why);
  }

  private closeOnHost(held: ViaHostRequest, why: string): void {
    if (held.inner === undefined) return;
    held.attach.execute.close({ handle: held.inner }).catch((err: unknown) => {
      this.deps.log(`[remote] closing an endpoint request on ${held.attach.asker.hostId} (${why}) failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // a handle the engine stopped calling, with no call pending, is closed on its host; the sweep runs only while requests are held
  private sweep(): void {
    if (this.sweeper !== undefined) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const [handle, held] of [...this.requests]) {
        if (held.pending > 0 || now - held.lastCall < ENDPOINT_HANDLE_IDLE_MS) continue;
        this.deps.log(`[remote] an endpoint request on ${held.attach.asker.hostId} to ${held.origin} expired after ${ENDPOINT_HANDLE_IDLE_MS} ms without a call`);
        this.drop(handle, 'it expired');
        this.expired.add(handle);
        if (this.expired.size > ENDPOINT_EXPIRED_REMEMBERED) this.expired.delete(this.expired.values().next().value!);
      }
      if (this.requests.size === 0) {
        clearInterval(this.sweeper);
        this.sweeper = undefined;
      }
    }, ENDPOINT_HANDLE_IDLE_MS / 4);
    this.sweeper.unref();
  }

  dispose(): void {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
    for (const hostId of [...this.graceEnds.keys()]) this.clearGrace(hostId);
    this.attaches.clear();
    for (const [hostId, queue] of [...this.queues]) {
      for (const waiting of [...queue]) {
        this.unqueue(hostId, waiting);
        waiting.refused(endpointRefusal('endpoint-host-offline'));
      }
    }
    for (const handle of [...this.requests.keys()]) this.drop(handle, 'the app is quitting');
  }
}

/** The promise, or the signal's reason once it aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
