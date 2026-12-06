// The daemon's Damocles Core: forked from the daemon's main thread on the first core attach, with a CoreInit the daemon
// builds itself, restarted after a crash by the restart policy with a new epoch each time, and served to every client's
// `core` channel through core-routes.ts. A client never supplies CoreInit or any part of `remote`. At most one core runs.
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import type { EndedLeaseHolder } from '../../core/pi-session/session-store/session-lease';
import type { RelayIdentity } from '../../core/scm/askpass/credential-relay';
import type { WorkerName } from '../../platform/app-paths';
import type { Disposable } from '../../platform/disposable';
import { isAttachedFrame } from '../core-protocol/attached-transport';
import { createMainEndpoint, processActor, type CoreTransport, type MainEndpoint } from '../core-protocol';
import { MAX_RELAY_NONCES, type ClientPolicy, type CoreEvents, type CoreInit, type MirrorTopics } from '../core-protocol/messages';
import type { ClientForges } from '../../shared/git-credential';
import { restartDecision } from '../local-services/restart-policy';
import type { GitProbe } from '../local-services/shell-env';
import type { CoreAttach, CoreState } from './control-messages';
import { createClientMirrors, createCoreRouter, type ClientLink, type CoreRouter } from './core-routes';
import type { DaemonState } from './daemon-state';
import type { ForkedChild } from './process-starts';
import type { RunRegistry } from './run-registry';
import { KILL_GRACE_MS } from './lock-timing';
import type { RunPaths } from './token';
import { SERVER_PACKAGE } from './server-package';

// main's CLOSE_TIMEOUT_MS: how long core.shutdown may take before core is killed
export const CLOSE_TIMEOUT_MS = 3_000;
// detached clients whose last language is kept, the most recently detached; a hello names any client id
export const MAX_DETACHED_LANGUAGES = 64;

// the esbuild outfiles under dist/, as main's app paths name them
export const WORKER_BUNDLES: Readonly<Record<WorkerName, string>> = {
  compass: 'compass-worker.js',
  usageStats: 'usage-stats-worker.js',
  sentinel: 'sentinel.js',
  processLauncher: 'process-launcher-worker.js',
  memoryIntegrity: 'memory-integrity-worker.js',
  sessionMetaIndex: 'session-meta-index-worker.js',
  voiceExtract: 'voice-extract-worker.js',
  walkChild: 'walk-child.js',
  diff: 'diff-worker.js',
};

export interface RemoteCoreHostDeps {
  // the daemon's package root, holding dist/core-host.js and its workers
  readonly root: string;
  readonly paths: RunPaths;
  readonly git: GitProbe;
  // the daemon runs with e2e hooks (loopback in e2e)
  readonly e2eHooks: boolean;
  // the router's ACTOR_INTENT_EXPIRY_MS, shorter only through the e2e hooks
  readonly actorIntentExpiryMs?: number;
  readonly state: DaemonState;
  readonly registry: RunRegistry;
  readonly fork: (entry: string, args: readonly string[]) => ForkedChild;
  // the agent proxy's folder (POSIX), whose socket for the pinned (else acting) client core injects
  readonly agentFolder: () => string | undefined;
  // the daemon's git credential relay, which every core it starts listens at; absent for the self-test's core
  readonly credentialRelay?: () => RelayIdentity;
  // the attached terminal hosts' relay nonces, which core accepts at the relay for credential requests only
  readonly relayNonces?: () => readonly string[];
  // a URL an agent shell printed, for the port detector
  readonly agentShellUrl: (hit: CoreEvents['ports.urlSeen']) => void;
  // an attached client's clientPolicy was set, changed or dropped (the agent proxy follows agentForwarding)
  readonly clientPolicyChanged: () => void;
  readonly log: (line: string) => void;
  readonly now?: () => number;
}

/** A connection's `core` channel; attach starts serving the attach generation it names. */
export interface CoreConnection extends Disposable {
  attach(payload: CoreAttach): CoreState;
  // the FEATURES of the latest attach, none before the first
  clientFeatures(): ReadonlySet<string>;
}

export interface RemoteCoreHost {
  state(): CoreState;
  onState(listener: (state: CoreState) => void): Disposable;
  // clientId: the hello's, which core names the client by
  connect(connectionId: string, clientId: string, channel: CoreTransport, close: (reason: string) => void, link: ClientLink): CoreConnection;
  restart(): CoreState;
  // settles once core answered core.shutdown or CLOSE_TIMEOUT_MS passed, was killed and its channel closed; nothing restarts it
  shutdown(): Promise<void>;
  // settles once every core this host stopped exited, each forced KILL_GRACE_MS after its kill
  reaped(): Promise<void>;
  // kills core without core.shutdown and settles once it exited; nothing restarts it
  kill(): Promise<void>;
  // the client core acts for now, and an attached client's policy, as the router keeps them
  actingClient(): string | undefined;
  clientPolicy(clientId: string): ClientPolicy | undefined;
  // the client's managed git servers (clientForges), whose takeover its terminals get
  clientForges(clientId: string): ClientForges | undefined;
  // a client's UI language while attached, else the last it had
  clientLanguage(clientId: string): MirrorTopics['language']['language'] | undefined;
  // the agent folder or the relay's handle moved, or the hosts' relay nonces changed: a running core hears them, a later one
  // reads them in its init
  socketsMoved(): void;
}

interface Running {
  readonly child: ForkedChild;
  readonly endpoint: MainEndpoint;
  readonly router: CoreRouter;
  readonly exited: Promise<void>;
  // the daemon asked it to end, so its exit is no crash
  stopping: boolean;
  // core.shutdown answered, so it holds no session lease
  shutDown: boolean;
  // settles once core answered core.shutdown or its limit passed, was killed and its channel closed
  stopped: Promise<void> | undefined;
  // the router and the endpoint are closed, so nothing core sends is read or served
  tornDown: boolean;
  // the process exited
  gone: boolean;
  // settles at the exit of a core killed and armed with the forced kill
  reaped: Promise<void> | undefined;
}

interface Connection {
  readonly id: string;
  readonly clientId: string;
  readonly channel: CoreTransport;
  readonly close: (reason: string) => void;
  readonly link: ClientLink;
  attach: number;
  payload: CoreAttach | undefined;
  readonly listeners: Set<(raw: unknown) => void>;
  served: Disposable | undefined;
}

const agentFolderOf = (agentFolder: string | undefined): { agentFolder?: string } => (agentFolder !== undefined ? { agentFolder } : {});

export function createRemoteCoreHost(deps: RemoteCoreHostDeps): RemoteCoreHost {
  const { log } = deps;
  const now = deps.now ?? Date.now;
  // the core's own id for remote/: drawn once per daemon, never a client's
  const hostId = randomBytes(16).toString('hex');
  const mirrors = createClientMirrors();
  // each detached client's last language, which the damocles command's own messages still use
  const lastLanguage = new Map<string, MirrorTopics['language']['language']>();
  const secrets = new Map<string, string | undefined>();
  const connections = new Map<string, Connection>();
  const listeners = new Set<(state: CoreState) => void>();
  const endedCores: EndedLeaseHolder[] = [];
  let worktreeRecords: readonly unknown[] = [];
  let first: CoreAttach | undefined;
  let crashes: readonly number[] = [];
  let reloads: readonly number[] = [];
  let running: Running | undefined;
  // settles once every core this host stopped has exited; undefined while none is left to exit
  let reaping: Promise<void> | undefined;
  let state: CoreState = { epoch: null, phase: 'halted', restarts: 0, pid: null, ppid: null };
  let closed = false;

  // core's parser holds MAX_RELAY_NONCES; a host's terminals past it get no credentials, which the log names
  const relayNonces = (): readonly string[] => {
    const nonces = deps.relayNonces?.() ?? [];
    if (nonces.length > MAX_RELAY_NONCES) log(`[core-host] ${nonces.length} terminal hosts have a relay nonce; core takes the first ${MAX_RELAY_NONCES}`);
    return nonces.slice(0, MAX_RELAY_NONCES);
  };

  const setState = (next: Partial<CoreState>): void => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener(state);
  };

  const generation = (connection: Connection): CoreTransport => {
    const attach = connection.attach;
    return {
      post: (envelope) => connection.channel.post({ attach, envelope }),
      onMessage: (listener) => {
        connection.listeners.add(listener);
        return { dispose: () => { connection.listeners.delete(listener); } };
      },
    };
  };

  const serve = (connection: Connection): void => {
    connection.served?.dispose();
    connection.listeners.clear();
    connection.served = undefined;
    const payload = connection.payload;
    // a core being replaced or killed serves no new attach: the client attaches again on the new epoch
    if (!running || running.stopping || running.tornDown || !payload) return;
    connection.served = running.router.attach({
      id: connection.id,
      clientId: connection.clientId,
      hostId: payload.hostId,
      features: new Set(payload.features ?? []),
      transport: generation(connection),
      mirrors: payload.mirrors,
      close: connection.close,
      drained: connection.link.drained,
      lost: connection.link.lost,
      onLostChange: connection.link.onLostChange,
    });
  };

  const init = (attach: CoreAttach): CoreInit => {
    const dist = (...parts: string[]): string => path.join(deps.root, 'dist', ...parts);
    const git = deps.git.available ? { available: true, path: deps.git.path, version: deps.git.version } : { available: false, reason: deps.git.reason };
    return {
      appInfo: attach.appInfo,
      secretsPersistent: attach.secretsPersistent,
      chatBrowserPane: attach.chatBrowserPane,
      e2eHooks: deps.e2eHooks,
      git,
      paths: {
        resourceRoot: deps.root,
        unpackedRoot: deps.root,
        workers: Object.fromEntries(Object.entries(WORKER_BUNDLES).map(([name, file]) => [name, dist(file)])) as Record<WorkerName, string>,
        watchWorker: dist('watch-worker.js'),
        // a server package lies in <install>/<version>-<target>; a checkout's daemon runs from a project
        ...(SERVER_PACKAGE ? { programFolders: [path.dirname(deps.root)] } : {}),
        askpass: {
          askpass: dist('askpass', 'askpass.sh'),
          sshAskpass: dist('askpass', 'ssh-askpass.sh'),
          node: process.execPath,
          main: dist('askpass-main.js'),
          ...(deps.credentialRelay ? { credentialRelay: { ...deps.credentialRelay(), relayNonces: relayNonces() } } : {}),
        },
      },
      logs: { dir: deps.paths.logsDir, echo: false },
      endedCores: [...endedCores],
      // still the previous core's epoch here: start() sets the new one after it posts the init
      ...(state.epoch !== null ? { restarted: true } : {}),
      worktreeRecords,
      remote: { hostId, ...agentFolderOf(deps.agentFolder()) },
      mirrors: {
        state: { global: deps.state.snapshot('global'), workspace: deps.state.snapshot('workspace') },
        trust: { keys: [...mirrors.trust] },
        folders: { folders: mirrors.folders },
        // a daemon's core reads each client's from clientEditor, clientTerminal and clientLanguage
        editor: {},
        terminal: { shown: false, shortcut: '' },
        language: { language: 'en' },
        clientAuth: Object.fromEntries(mirrors.clientAuth),
        clientUser: Object.fromEntries(mirrors.clientUser),
        clientPolicy: Object.fromEntries(mirrors.clientPolicy),
        actingClient: mirrors.actingClient,
        clientEditor: Object.fromEntries(mirrors.clientEditor),
        clientTerminal: Object.fromEntries(mirrors.clientTerminal),
        clientLanguage: Object.fromEntries(mirrors.clientLanguage),
        clientMcp: Object.fromEntries(mirrors.clientMcp),
        clientForges: Object.fromEntries(mirrors.clientForges),
        clientModels: Object.fromEntries(mirrors.clientModels),
        clientFeatures: Object.fromEntries(mirrors.clientFeatures),
      },
    };
  };

  // overlapping restarts and reloads each start one once every stopped core exited; only the first finds no core running
  const start = (): void => {
    if (!first || closed || (running && !running.stopping)) return;
    const epoch = randomBytes(16).toString('hex');
    // the child's channel keeps the context it was made in, so every message from core would otherwise run as that actor
    const child = processActor.run(undefined, () => deps.fork(path.join(deps.root, 'dist', 'core-host.js'), []));
    const coreListeners = new Set<(raw: unknown) => void>();
    child.onMessage((message) => {
      for (const listener of [...coreListeners]) listener(message);
    });
    const transport: CoreTransport = {
      post: (message) => child.postMessage(message),
      onMessage: (listener) => {
        coreListeners.add(listener);
        return { dispose: () => { coreListeners.delete(listener); } };
      },
    };
    // core's own violation ends core, which restarts by the policy; it never ends the daemon
    // the actor stamps every request and panel message forwarded for a client with that client's id
    const endpoint = createMainEndpoint(transport, log, (error) => {
      log(`[core-host] protocol violation by core (${error.message}); killing it`);
      // nothing it sends after the violation is read or served; it stays the running core until its exit takes the crash path
      close(current);
      child.kill();
      reap(current);
    }, processActor);
    child.postMessage(init(first));
    let exit!: () => void;
    const current: Running = {
      child,
      endpoint,
      router: createCoreRouter({ core: endpoint, state: deps.state, registry: deps.registry, mirrors, secrets, e2eHooks: deps.e2eHooks, reload: () => reload(), agentShellUrl: deps.agentShellUrl, clientPolicyChanged: deps.clientPolicyChanged, ...(deps.actorIntentExpiryMs !== undefined ? { actorIntentExpiryMs: deps.actorIntentExpiryMs } : {}), log }),
      exited: new Promise<void>((resolve) => { exit = resolve; }),
      stopping: false,
      shutDown: false,
      stopped: undefined,
      tornDown: false,
      gone: false,
      reaped: undefined,
    };
    running = current;
    endpoint.onMirror('worktrees', ({ records }) => {
      worktreeRecords = records;
    });
    const ready = endpoint.onMirror('folderTargets', () => {
      ready.dispose();
      if (running === current) setState({ phase: 'running' });
    });
    child.onExit(({ code, error }) => {
      current.gone = true;
      exit();
      ended(current, code, error);
    });
    log(`[core-host] started Damocles Core (pid ${child.pid ?? 'unknown'}, epoch ${epoch})`);
    // a client's endpoint lives one epoch: each client attaches again when it sees this one (control coreState)
    setState({ epoch, phase: 'starting', pid: child.pid ?? null, ppid: process.pid });
  };

  const close = (current: Running): void => {
    if (current.tornDown) return;
    current.tornDown = true;
    current.router.dispose();
    current.endpoint.close('Damocles Core stopped');
    for (const connection of connections.values()) {
      connection.served = undefined;
      connection.listeners.clear();
    }
  };

  const teardown = (current: Running): void => {
    close(current);
    if (running === current) running = undefined;
  };

  function ended(current: Running, code: number, error: string | null): void {
    teardown(current);
    const pid = current.child.pid;
    // after the exit only: a killed process holds its lease locks until it is gone
    if (!current.shutDown && pid !== undefined) endedCores.push({ pid, endedAt: now() });
    if (current.stopping) return;
    const decision = restartDecision(crashes, now());
    crashes = decision.crashes;
    if (decision.restart) {
      log(`[core-host] Damocles Core ended (code ${code}${error ? `: ${error}` : ''}); restarting (${decision.count} in the restart window)`);
      setState({ phase: 'restarting', pid: null, restarts: decision.count });
      start();
      return;
    }
    log(`[core-host] Damocles Core ended (code ${code}${error ? `: ${error}` : ''}); halted until a client restarts it`);
    setState({ phase: 'halted', pid: null, restarts: decision.crashes.length - 1 });
  }

  // A killed core can hold off SIGTERM (signal-exit's listener runs only on a free event loop), so it is forced after the grace.
  // Called right after the kill, once per core; reaping settles only once every core reaped this way exited.
  const reap = (current: Running): void => {
    if (current.reaped || current.gone) return;
    const timer = setTimeout(() => {
      log(`[core-host] Damocles Core (pid ${current.child.pid ?? 'unknown'}) did not exit within ${KILL_GRACE_MS} ms of its kill; forcing it`);
      current.child.forceKill();
    }, KILL_GRACE_MS);
    current.reaped = current.exited.then(() => clearTimeout(timer));
    const all: Promise<void> = Promise.all([reaping, current.reaped]).then(() => {
      if (reaping === all) reaping = undefined;
    });
    reaping = all;
  };

  // core.shutdown (ask) within CLOSE_TIMEOUT_MS, then the kill and the channel's close; its reap joins reaping
  const stop = (current: Running, ask: boolean): Promise<void> => {
    if (current.stopped) return current.stopped;
    current.stopping = true;
    current.stopped = (async () => {
      try {
        // a core whose channel closed at a violation is asked nothing
        if (ask && !current.tornDown) {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            current.endpoint.request('core.shutdown', {}).then(() => { current.shutDown = true; }, (err: unknown) => log(`[core-host] core.shutdown failed: ${err instanceof Error ? err.message : String(err)}`)),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, CLOSE_TIMEOUT_MS); }),
          ]);
          clearTimeout(timer);
        }
      } finally {
        if (!current.gone) current.child.kill();
        reap(current);
        // the channel is ordered, so all core sent before its answer was served; nothing it sends after is read
        teardown(current);
      }
    })();
    return current.stopped;
  };

  // the next core starts only once every stopped one exited: a killed core holds its session leases until then
  const replace = (): void => {
    const current = running;
    setState({ phase: 'restarting', pid: null });
    if (!current && !reaping) {
      start();
      return;
    }
    const stopped = current ? stop(current, true).catch((err: unknown) => log(`[core-host] stopping core for a restart failed: ${err instanceof Error ? err.message : String(err)}`)) : Promise.resolve();
    void stopped.then(() => reaping).then(() => start());
  };

  // lifecycle.reload, bounded like a crash so a core cannot fork cores without end
  function reload(): void {
    const decision = restartDecision(reloads, now());
    reloads = decision.crashes;
    if (!decision.restart) {
      log('[core-host] refused a reload core asked for: the restart limit was reached');
      return;
    }
    replace();
  }

  return {
    state: () => state,
    onState: (listener) => {
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    },
    connect: (id, clientId, channel, close, link) => {
      const connection: Connection = { id, clientId, channel, close, link, attach: 0, payload: undefined, listeners: new Set(), served: undefined };
      connections.set(id, connection);
      const subscription = channel.onMessage((raw) => {
        if (!isAttachedFrame(raw)) {
          close('a core channel message without its attach generation');
          return;
        }
        // an earlier generation's message was in flight when the client attached again
        if (raw.attach < connection.attach) return;
        if (raw.attach > connection.attach) {
          close(`core channel generation ${raw.attach} before control.attachCore named it`);
          return;
        }
        for (const listener of [...connection.listeners]) listener(raw.envelope);
      });
      return {
        attach: (payload) => {
          if (payload.attach <= connection.attach) throw new Error(`attach generation ${payload.attach} is not after ${connection.attach}`);
          connection.attach = payload.attach;
          connection.payload = payload;
          // a core started for this attach reads the client's values in its init, so its settings never start without them
          mirrors.clientAuth.set(clientId, payload.mirrors.clientAuth);
          mirrors.clientUser.set(clientId, payload.mirrors.clientUser);
          mirrors.clientPolicy.set(clientId, payload.mirrors.clientPolicy);
          deps.clientPolicyChanged();
          mirrors.clientEditor.set(clientId, payload.mirrors.editor);
          mirrors.clientTerminal.set(clientId, payload.mirrors.terminal);
          mirrors.clientLanguage.set(clientId, payload.mirrors.language);
          if (!first) {
            mirrors.actingClient = { clientId };
            first = payload;
            start();
          }
          serve(connection);
          return state;
        },
        clientFeatures: () => new Set(connection.payload?.features ?? []),
        dispose: () => {
          subscription.dispose();
          // read before the router's detach, which drops it
          const language = mirrors.clientLanguage.get(clientId);
          connection.served?.dispose();
          connections.delete(id);
          // a newer connection of the same client keeps its values
          if ([...connections.values()].some((other) => other.clientId === clientId)) return;
          mirrors.clientAuth.delete(clientId);
          mirrors.clientUser.delete(clientId);
          mirrors.clientPolicy.delete(clientId);
          deps.clientPolicyChanged();
          mirrors.clientEditor.delete(clientId);
          mirrors.clientTerminal.delete(clientId);
          if (language) {
            lastLanguage.delete(clientId);
            lastLanguage.set(clientId, language.language);
            for (const oldest of lastLanguage.keys()) {
              if (lastLanguage.size <= MAX_DETACHED_LANGUAGES) break;
              lastLanguage.delete(oldest);
            }
          }
          mirrors.clientLanguage.delete(clientId);
          mirrors.clientMcp.delete(clientId);
          mirrors.clientForges.delete(clientId);
          mirrors.clientModels.delete(clientId);
          if (mirrors.actingClient.clientId === clientId) mirrors.actingClient = {};
        },
      };
    },
    restart: () => {
      if (!first) throw new Error('No client has attached to Damocles Core yet');
      crashes = [];
      setState({ restarts: 0 });
      replace();
      return state;
    },
    shutdown: async () => {
      closed = true;
      const current = running;
      if (current) await stop(current, true);
    },
    reaped: () => reaping ?? Promise.resolve(),
    actingClient: () => mirrors.actingClient.clientId,
    clientPolicy: (clientId) => mirrors.clientPolicy.get(clientId),
    clientForges: (clientId) => mirrors.clientForges.get(clientId),
    clientLanguage: (clientId) => mirrors.clientLanguage.get(clientId)?.language ?? lastLanguage.get(clientId),
    socketsMoved: () => {
      if (!running || running.stopping || running.tornDown) return;
      const relayHandle = deps.credentialRelay?.().handle;
      running.endpoint.publish('hostSockets', { ...agentFolderOf(deps.agentFolder()), ...(relayHandle !== undefined ? { relayHandle, relayNonces: relayNonces() } : {}) });
    },
    kill: async () => {
      closed = true;
      const current = running;
      if (current) await stop(current, false);
      await reaping;
    },
  };
}
