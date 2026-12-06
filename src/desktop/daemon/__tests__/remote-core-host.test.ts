import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLoopback, parseCoreInit, processActor, type CoreInit } from '../../core-protocol';
import { INVALID } from '../../core-protocol/schema';
import type { CoreAttach, CoreState } from '../control-messages';
import type { DaemonState } from '../daemon-state';
import type { ForkedChild } from '../process-starts';
import { KILL_GRACE_MS } from '../lock-timing';
import { CLOSE_TIMEOUT_MS, createRemoteCoreHost, MAX_DETACHED_LANGUAGES, WORKER_BUNDLES } from '../remote-core-host';
import { SERVER_BUNDLES } from '../../../../esbuild.config.ts';
import { createRunRegistry } from '../run-registry';
import { runPaths } from '../token';

interface FakeCore {
  readonly pid: number;
  readonly sent: unknown[];
  // the actor of the context it was forked in, which its channel keeps
  readonly actor: string | undefined;
  exit(code: number): void;
  // a message from core to the daemon
  send(message: unknown): void;
  readonly killed: boolean;
  // kill and forceKill, in the order the host sent them
  readonly signals: string[];
}

// exitsOnKill false: a core whose kill goes unheeded (a blocked event loop under SIGTERM); answers: it answers core.shutdown
interface FakeCoreBehaviour {
  readonly exitsOnKill?: boolean;
  readonly answers?: boolean;
}

function setUp(sockets: { agentFolder?: string; relayHandle?: string; relayNonces?: string[] } = {}, clientPolicyChanged: () => void = () => undefined, behaviour: FakeCoreBehaviour = {}) {
  const cores: FakeCore[] = [];
  let nextPid = 100;
  const fork = (): ForkedChild => {
    const exits: Array<(exit: { code: number; signal: string | null; error: string | null }) => void> = [];
    const receivers: Array<(message: unknown) => void> = [];
    const core: FakeCore & { killed: boolean } = {
      pid: nextPid++,
      sent: [],
      actor: processActor.current(),
      killed: false,
      signals: [],
      exit: (code) => { for (const listener of exits) listener({ code, signal: null, error: null }); },
      send: (message) => { for (const listener of receivers) listener(message); },
    };
    cores.push(core);
    return {
      pid: core.pid,
      postMessage: (message) => {
        core.sent.push(message);
        const envelope = message as { kind?: string; id?: number; method?: string };
        if (behaviour.answers === true && envelope.kind === 'request' && envelope.method === 'core.shutdown') core.send({ kind: 'response', id: envelope.id, ok: true, result: undefined });
      },
      onMessage: (listener) => { receivers.push(listener); },
      onExit: (listener) => { exits.push(listener); },
      kill: () => {
        core.killed = true;
        core.signals.push('kill');
        if (behaviour.exitsOnKill !== false) core.exit(1);
      },
      forceKill: () => {
        core.signals.push('forceKill');
      },
    };
  };
  const state: DaemonState = { snapshot: () => ({}), update: async () => undefined, flush: async () => undefined };
  const host = createRemoteCoreHost({
    agentShellUrl: () => undefined,
    clientPolicyChanged,
    root: '/opt/damocles',
    paths: runPaths('/home/u', 'box'),
    git: { available: false, reason: 'no git' },
    e2eHooks: false,
    state,
    registry: createRunRegistry(),
    fork,
    agentFolder: () => sockets.agentFolder,
    ...(sockets.relayHandle !== undefined ? { credentialRelay: () => ({ helper: '/opt/damocles/dist/git-credential/git-credential-relay.sh', nonce: 'a'.repeat(64), handle: sockets.relayHandle! }) } : {}),
    relayNonces: () => sockets.relayNonces ?? [],
    log: () => undefined,
  });
  const states: CoreState[] = [];
  host.onState((value) => states.push(value));
  return { host, cores, states };
}

const attach = (n: number, hostId = 'client-host'): CoreAttach => ({
  attach: n,
  hostId,
  appInfo: { version: '9.9.9', host: 'desktop' },
  secretsPersistent: true,
  chatBrowserPane: true,
  mirrors: { trust: { keys: ['/srv/app'] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'el' }, clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false } },
});

function connection(host: ReturnType<typeof setUp>['host'], id = 'connection-1', clientId = 'device-a') {
  const loop = createLoopback();
  const close = vi.fn();
  const received: unknown[] = [];
  loop.main.onMessage((raw) => received.push(raw));
  const core = host.connect(id, clientId, loop.core, close, { drained: () => Promise.resolve(), lost: () => false, onLostChange: () => ({ dispose: () => undefined }) });
  return { core, close, received, client: loop.main };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('remote core host', () => {
  it('names a client by its hello client id, and keeps the values of a device that attached again when its old connection closes late', () => {
    const { host, cores } = setUp();
    const first = connection(host, 'connection-1', 'device-a');
    first.core.attach(attach(1));
    const started = (parseCoreInit(cores[0]!.sent[0]) as CoreInit).mirrors;
    expect([started.clientEditor, started.clientTerminal, started.clientLanguage]).toEqual([{ 'device-a': {} }, { 'device-a': { shown: false, shortcut: '' } }, { 'device-a': { language: 'el' } }]);
    const second = connection(host, 'connection-2', 'device-a');
    second.core.attach(attach(1));
    first.core.dispose();
    cores.at(-1)!.exit(1);
    const init = parseCoreInit(cores.at(-1)!.sent[0]) as CoreInit;
    expect(Object.keys(init.mirrors.clientAuth)).toEqual(['device-a']);
    expect([init.mirrors.clientEditor, init.mirrors.clientTerminal, init.mirrors.clientLanguage]).toEqual([{ 'device-a': {} }, { 'device-a': { shown: false, shortcut: '' } }, { 'device-a': { language: 'el' } }]);
    expect(init.mirrors.actingClient).toEqual({ clientId: 'device-a' });
    second.core.dispose();
    cores.at(-1)!.exit(1);
    const detached = (parseCoreInit(cores.at(-1)!.sent[0]) as CoreInit).mirrors;
    expect([detached.clientAuth, detached.clientEditor, detached.clientTerminal, detached.clientLanguage]).toEqual([{}, {}, {}, {}]);
  });

  it('tells the daemon a client\'s clientPolicy changed when it attaches and when its last connection goes, with no core to route it', () => {
    const seen: Array<boolean | undefined> = [];
    const { host, cores } = setUp({}, () => seen.push(host.clientPolicy('device-a')?.agentForwarding));
    // a halted core: no router publishes the client's values, the core host alone holds them
    connection(host, 'connection-0', 'device-x').core.attach(attach(1));
    for (let crash = 1; crash <= 4; crash++) cores.at(-1)!.exit(1);
    expect(host.state().phase).toBe('halted');
    seen.splice(0);
    const first = connection(host, 'connection-1', 'device-a');
    const forwarding = attach(1);
    first.core.attach({ ...forwarding, mirrors: { ...forwarding.mirrors, clientPolicy: { ...forwarding.mirrors.clientPolicy, agentForwarding: true } } });
    expect(seen).toEqual([true]);
    first.core.dispose();
    expect(seen).toEqual([true, undefined]);
  });

  it(`keeps the last language of the ${MAX_DETACHED_LANGUAGES} most recently detached clients`, () => {
    const { host } = setUp();
    const detach = (clientId: string): void => {
      const { core } = connection(host, `connection-${clientId}`, clientId);
      core.attach(attach(1));
      core.dispose();
    };
    for (let index = 0; index <= MAX_DETACHED_LANGUAGES; index++) detach(`device-${index}`);
    expect(host.clientLanguage('device-0')).toBeUndefined();
    expect(host.clientLanguage('device-1')).toBe('el');
    // a client that detaches again is the most recent once more
    detach('device-1');
    detach('device-extra');
    expect(host.clientLanguage('device-1')).toBe('el');
    expect(host.clientLanguage('device-2')).toBeUndefined();
  });

  it('forks core on the first attach with an init the daemon builds, carrying remote but no client value of it', () => {
    const { host, cores, states } = setUp();
    const { core } = connection(host);
    expect(host.state().epoch).toBeNull();
    const state = core.attach(attach(1));
    expect(cores).toHaveLength(1);
    expect(state).toMatchObject({ phase: 'starting', pid: 100, ppid: process.pid });
    expect(state.epoch).toMatch(/^[0-9a-f]{32}$/);
    const init = parseCoreInit(cores[0]!.sent[0]) as CoreInit;
    expect(init).not.toBe(INVALID);
    expect(init.remote?.hostId).toMatch(/^[0-9a-f]{32}$/);
    expect(init.remote?.hostId).not.toBe('client-host');
    expect(init.appInfo.version).toBe('9.9.9');
    expect(init.logs.dir).toBe(runPaths('/home/u', 'box').logsDir);
    expect(init.paths.askpass.node).toBe(process.execPath);
    expect(init.e2eHooks).toBe(false);
    expect(states.at(-1)).toEqual(state);
  });

  it('restarts a crashed core with a new epoch three times in the window, then halts until restartCore', () => {
    const { host, cores } = setUp();
    connection(host).core.attach(attach(1));
    const epochs = [host.state().epoch];
    for (let crash = 1; crash <= 3; crash++) {
      cores.at(-1)!.exit(1);
      expect(host.state()).toMatchObject({ phase: 'starting', restarts: crash });
      epochs.push(host.state().epoch);
    }
    expect(new Set(epochs).size).toBe(4);
    cores.at(-1)!.exit(1);
    expect(host.state()).toMatchObject({ phase: 'halted', pid: null });
    expect(cores).toHaveLength(4);
    // the next core takes over the leases the crashed ones held
    const init = parseCoreInit(cores.at(-1)!.sent[0]) as CoreInit;
    expect(init.endedCores.map((ended) => ended.pid)).toEqual([100, 101, 102]);
    host.restart();
    expect(cores).toHaveLength(5);
    expect(host.state()).toMatchObject({ phase: 'starting', restarts: 0, pid: 104 });
  });

  it('forks one new core for restarts that overlap, however many arrive before the old core exits', async () => {
    const { host, cores } = setUp();
    connection(host).core.attach(attach(1));
    host.restart();
    host.restart();
    // core.shutdown gets no answer from the fake, so the close limit passes and the old core is killed
    await vi.advanceTimersByTimeAsync(5000);
    host.restart();
    await vi.advanceTimersByTimeAsync(5000);
    expect(cores).toHaveLength(3);
    expect(cores.slice(0, 2).every((core) => core.killed)).toBe(true);
    expect(host.state()).toMatchObject({ phase: 'starting', pid: cores[2]!.pid });
  });

  it('hands the leases of a core killed before it answered core.shutdown to the core a restart forks', async () => {
    const { host, cores } = setUp();
    connection(host).core.attach(attach(1));
    host.restart();
    // core.shutdown gets no answer from the fake, so the close limit passes and the old core is killed
    await vi.advanceTimersByTimeAsync(5000);
    expect(cores).toHaveLength(2);
    expect((parseCoreInit(cores[1]!.sent[0]) as CoreInit).endedCores.map((ended) => ended.pid)).toEqual([100]);
  });

  it('forks core outside the actor of the client whose request restarted it', async () => {
    const { host, cores } = setUp();
    connection(host).core.attach(attach(1));
    processActor.run('device-a', () => host.restart());
    await vi.advanceTimersByTimeAsync(5000);
    expect(cores).toHaveLength(2);
    expect(cores.map((core) => core.actor)).toEqual([undefined, undefined]);
  });

  it('frames every message with the attach generation and closes a connection that skips attachCore', () => {
    const { host } = setUp();
    const { core, close, client } = connection(host);
    core.attach(attach(1));
    // an earlier generation's leftover is dropped; a later one before its attach is a violation
    client.post({ attach: 1, envelope: { kind: 'event', name: 'power.suspend', payload: {} } });
    expect(close).not.toHaveBeenCalled();
    client.post({ attach: 2, envelope: { kind: 'event', name: 'power.suspend', payload: {} } });
    expect(close).toHaveBeenCalledTimes(1);
    expect(() => core.attach(attach(1))).toThrow('not after');
    client.post({ envelope: {} });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('gives core the agent folder, relay handle and terminal hosts\' relay nonces in its init, publishes them when they change, and a later core reads the new ones', () => {
    const [first, second] = ['b'.repeat(64), 'c'.repeat(64)];
    const sockets = { agentFolder: '/tmp/damocles-agent1', relayHandle: '/tmp/damocles-relay1/askpass.sock', relayNonces: [first] };
    const { host, cores } = setUp(sockets);
    // no core yet: nothing to tell
    host.socketsMoved();
    connection(host).core.attach(attach(1));
    const init = parseCoreInit(cores[0]!.sent[0]) as CoreInit;
    expect(init.remote?.agentFolder).toBe('/tmp/damocles-agent1');
    expect(init.paths.askpass.credentialRelay).toMatchObject({ handle: '/tmp/damocles-relay1/askpass.sock', relayNonces: [first] });
    sockets.agentFolder = '/tmp/damocles-agent2';
    sockets.relayHandle = '/tmp/damocles-relay2/askpass.sock';
    sockets.relayNonces = [first, second];
    host.socketsMoved();
    expect(cores[0]!.sent.filter((message) => (message as { topic?: string }).topic === 'hostSockets')).toEqual([{ kind: 'mirror', topic: 'hostSockets', version: 1, patch: { agentFolder: '/tmp/damocles-agent2', relayHandle: '/tmp/damocles-relay2/askpass.sock', relayNonces: [first, second] } }]);
    cores[0]!.exit(1);
    const next = parseCoreInit(cores[1]!.sent[0]) as CoreInit;
    expect(next.remote?.agentFolder).toBe('/tmp/damocles-agent2');
    expect(next.paths.askpass.credentialRelay).toMatchObject({ handle: '/tmp/damocles-relay2/askpass.sock', relayNonces: [first, second] });
  });
});

describe('stopping and reaping core', () => {
  const worktrees = (version: number, worktreeId: string): unknown => ({ kind: 'mirror', topic: 'worktrees', version, patch: { records: [{ worktreeId }] } });

  it('stops a core that never exits once the close limit passes, then forces it only after KILL_GRACE_MS, and reaps it only at its exit', async () => {
    const { host, cores } = setUp({}, undefined, { exitsOnKill: false });
    connection(host).core.attach(attach(1));
    let stopped = false;
    void host.shutdown().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS - 1);
    expect([stopped, cores[0]!.signals]).toEqual([false, []]);
    await vi.advanceTimersByTimeAsync(1);
    // stopped: killed and its channel closed, though its process runs on
    expect([stopped, cores[0]!.signals]).toEqual([true, ['kill']]);
    let reaped = false;
    void host.reaped().then(() => { reaped = true; });
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 1);
    expect(cores[0]!.signals).toEqual(['kill']);
    await vi.advanceTimersByTimeAsync(1);
    expect([reaped, cores[0]!.signals]).toEqual([false, ['kill', 'forceKill']]);
    cores[0]!.exit(137);
    await vi.advanceTimersByTimeAsync(0);
    expect(reaped).toBe(true);
  });

  it('serves what core sends until it stops, and nothing it sends after', async () => {
    const { host, cores } = setUp({}, undefined, { exitsOnKill: false });
    connection(host).core.attach(attach(1));
    host.restart();
    cores[0]!.send(worktrees(1, 'before-stop'));
    await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);
    expect(cores[0]!.signals).toEqual(['kill']);
    cores[0]!.send(worktrees(2, 'after-stop'));
    cores[0]!.exit(1);
    await vi.advanceTimersByTimeAsync(0);
    expect((parseCoreInit(cores[1]!.sent[0]) as CoreInit).worktreeRecords).toEqual([{ worktreeId: 'before-stop' }]);
  });

  it('forks the next core of a restart only once the old one exited, handing it the leases of a core that never answered', async () => {
    const { host, cores } = setUp({}, undefined, { exitsOnKill: false });
    connection(host).core.attach(attach(1));
    host.restart();
    await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS + KILL_GRACE_MS);
    expect(cores[0]!.signals).toEqual(['kill', 'forceKill']);
    // a second restart while the first waits joins it
    host.restart();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cores).toHaveLength(1);
    cores[0]!.exit(137);
    await vi.advanceTimersByTimeAsync(0);
    expect(cores).toHaveLength(2);
    expect((parseCoreInit(cores[1]!.sent[0]) as CoreInit).endedCores.map((ended) => ended.pid)).toEqual([100]);
    expect(host.state()).toMatchObject({ phase: 'starting', pid: 101 });
  });

  it('hands no lease to the next core when the old one answered core.shutdown', async () => {
    const { host, cores } = setUp({}, undefined, { answers: true });
    connection(host).core.attach(attach(1));
    host.restart();
    await vi.advanceTimersByTimeAsync(0);
    expect(cores).toHaveLength(2);
    expect((parseCoreInit(cores[1]!.sent[0]) as CoreInit).endedCores).toEqual([]);
  });

  it('serves nothing more of a core that broke the protocol, forces it after KILL_GRACE_MS, and starts one core once it exited', async () => {
    const { host, cores } = setUp({}, undefined, { exitsOnKill: false });
    connection(host).core.attach(attach(1));
    // a mirror version out of order is a violation
    cores[0]!.send(worktrees(2, 'out-of-order'));
    expect(cores[0]!.signals).toEqual(['kill']);
    cores[0]!.send(worktrees(1, 'after-violation'));
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 1);
    expect(cores[0]!.signals).toEqual(['kill']);
    await vi.advanceTimersByTimeAsync(1);
    expect(cores[0]!.signals).toEqual(['kill', 'forceKill']);
    // a restart meanwhile waits for its exit too
    host.restart();
    await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS + KILL_GRACE_MS);
    expect(cores).toHaveLength(1);
    cores[0]!.exit(137);
    await vi.advanceTimersByTimeAsync(0);
    expect(cores).toHaveLength(2);
    const init = parseCoreInit(cores[1]!.sent[0]) as CoreInit;
    expect([init.worktreeRecords, init.endedCores.map((ended) => ended.pid)]).toEqual([[], [100]]);
  });

  it('forces a core it killed without core.shutdown only after KILL_GRACE_MS, and settles once it exited', async () => {
    const { host, cores } = setUp({}, undefined, { exitsOnKill: false });
    connection(host).core.attach(attach(1));
    let killed = false;
    void host.kill().then(() => { killed = true; });
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 1);
    expect(cores[0]!.signals).toEqual(['kill']);
    await vi.advanceTimersByTimeAsync(1);
    expect([killed, cores[0]!.signals]).toEqual([false, ['kill', 'forceKill']]);
    expect(JSON.stringify(cores[0]!.sent)).not.toContain('core.shutdown');
    cores[0]!.exit(137);
    await vi.advanceTimersByTimeAsync(0);
    expect(killed).toBe(true);
  });
});

// A worker the daemon's core starts runs from the server package's dist/, which holds only the SERVER_BUNDLES outfiles.
it('names only workers a server package carries', () => {
  const outfiles = SERVER_BUNDLES.map((bundle) => bundle.outfile);
  for (const [name, file] of Object.entries(WORKER_BUNDLES)) expect(outfiles, name).toContain(`dist/${file}`);
});
