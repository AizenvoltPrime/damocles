import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { HostStore } from '../host-store';
import { failureOf, RemoteConnections, type SshStartRequest } from '../connections';
import { permanentFailureOf } from '../reconnect';
import { MAX_DEVICE_NAME_LENGTH, MAX_HELD_MEMORY_QUEUES, OVERLAY_CHANNELS, type ConnectFailure, type HostCardInfo, type HostOperations, type OverlayRequest } from '../../../preload/overlay-channels';
import { parseConnectHosts } from '../../overlay';
import type { InstallKeyResult } from '../../../daemon/control-messages';
import { ATTACH_REVOKE_TIMEOUT_MS, macPrivacyFolder, RemoteHosts, sshDestination, type HeldMemoryHost, type RemoteHostsDeps } from '../remote-hosts';
import { parseSshCommand, SshConnectError } from '../ssh';
import type { RemoteConnection } from '../connection';
import type { ProjectWorkspace } from '../../../workspace/project-workspace';
import { forgetHostData } from '../forget-host-data';
import { RemoteState } from '../remote-state';

let userData: string;

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-remote-hosts-'));
});

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

async function setup(overrides: Partial<RemoteHostsDeps> = {}, connect: (hostId: string, connections: RemoteConnections, cancelled: AbortSignal) => Promise<void> = () => new Promise(() => undefined), startSsh: (request: SshStartRequest) => Promise<never> = () => new Promise(() => undefined)) {
  const store = await HostStore.open(userData, () => undefined);
  // what hears an attempt change, as main's index.ts wires it to hostChanged; nothing unless a test sets it
  const wiring: { changed?: (hostId: string) => void } = {};
  const connections: RemoteConnections = new RemoteConnections({
    host: (id) => store.host(id),
    startSsh,
    startWsl: () => new Promise(() => undefined),
    startContainer: () => new Promise(() => undefined),
    savePlatform: async () => undefined,
    installFolderSettled: async () => undefined,
    connect: (hostId, cancelled) => connect(hostId, connections, cancelled),
    connection: () => undefined,
    changed: (hostId) => wiring.changed?.(hostId),
    keyRefused: (hostId, refused, attempt) => hosts.keyRefused(hostId, refused, attempt),
    log: () => undefined,
  });
  const writeClipboard = vi.fn();
  const renamed = vi.fn();
  const hosts = new RemoteHosts({
    store,
    connections,
    heldMemory: () => undefined,
    update: () => undefined,
    state: () => 'offline',
    connection: () => undefined,
    workspace: () => undefined,
    terminals: { canOpen: () => false, open: async () => undefined, notResponding: () => [] },
    projects: () => [],
    pickRoots: () => [],
    hostName: () => 'prod-1',
    parse: (input) => parseSshCommand(input),
    sshConfigAliases: async () => ['prod-1', 'staging'],
    validInstallFolder: (folder) => folder.startsWith('/') || folder.startsWith('~'),
    addProject: async () => 'key',
    showLogs: async () => undefined,
    writeClipboard,
    overlay: () => undefined,
    renamed,
    reconnect: () => undefined,
    latency: () => undefined,
    watchLimit: () => undefined,
    sharedHome: () => undefined,
    serverInUse: () => undefined,
    canCheckForUpdates: () => false,
    updateAction: async () => undefined,
    confirmEndTerminalHost: async () => false,
    log: () => undefined,
    policyChanged: vi.fn(),
    reconnectFresh: vi.fn(async () => undefined),
    deleteRememberedSecrets: vi.fn(async () => undefined),
    forgetLocalData: vi.fn(async () => undefined),
    confirmCloseTabs: async () => () => undefined,
    disconnect: vi.fn(),
    hasOpenViews: () => false,
    openSettings: vi.fn(),
    keySetup: { folder: path.join(userData, 'ssh'), clientName: 'laptop', resolveKeygen: async () => undefined, resolveSsh: async () => undefined, run: vi.fn(), sshQuery: vi.fn(), askpass: vi.fn(), sshVersion: vi.fn(), env: {}, log: () => undefined },
    runFixedStage: vi.fn(async () => ({ code: 0, lines: ['{"kind":"removed"}'] })),
    exitControlMaster: vi.fn(async () => undefined),
    listDistros: async () => ({ ok: true, distros: [] }),
    setWslVersion: async () => 0,
    containerSide: () => {
      throw new Error('no containers in this test');
    },
    cliFolderKey: async (_via, target) => target,
    containerEngine: () => 'docker',
    pickLocalFolder: async () => undefined,
    containerGate: async () => undefined,
    containerUp: async () => undefined,
    openContainerFolder: async () => '',
    ...overrides,
  });
  return { store, connections, hosts, writeClipboard, renamed, wiring };
}

// The open overlay: which pages show, and the host operation snapshots main sent it.
function fakeOverlay(...shown: Array<'connect' | 'settings'>) {
  const open = new Set<string>(shown);
  const snapshots: HostOperations[] = [];
  const cards: HostCardInfo[][] = [];
  const overlay = {
    request: async (_request: OverlayRequest) => ({ kind: 'dismissed' as const }),
    send: (channel: string, payload: unknown) => {
      if (channel === OVERLAY_CHANNELS.hostsOperationsChanged) snapshots.push(payload as HostOperations);
      if (channel === OVERLAY_CHANNELS.connectHosts) cards.push(payload as HostCardInfo[]);
    },
    isOpen: (kind: string) => open.has(kind),
  };
  return { open, snapshots, cards, overlay };
}

// An overlay whose page reports a request shown only when the test says so, open until answered; steps holds the attempts main
// pushed, channels every push in order.
function screenedOverlay() {
  const requests: Array<{ readonly request: OverlayRequest; readonly show: () => void; readonly answer: () => void }> = [];
  const steps: unknown[] = [];
  const channels: string[] = [];
  let open = 0;
  const overlay = {
    request: (request: OverlayRequest, shown?: () => void) => new Promise<{ kind: 'dismissed' }>((resolve) => {
      open++;
      requests.push({ request, show: () => shown?.(), answer: () => {
        open--;
        resolve({ kind: 'dismissed' });
      } });
    }),
    send: (channel: string, payload: unknown) => {
      channels.push(channel);
      if (channel === OVERLAY_CHANNELS.connectStep) steps.push(payload);
    },
    isOpen: (kind: string) => kind === 'connect' && open > 0,
  };
  return { overlay, requests, steps, channels };
}

// A saved host whose unwatched attempt waits on an unknown host key, as a reconnect's does behind the sign-in banner.
async function hostKeyWaiting(overlay: RemoteHostsDeps['overlay']) {
  const made = await setup(
    { overlay },
    (hostId, connections) => connections.transport(hostId).then(() => undefined),
    ({ hooks }) => hooks.prompt({ kind: 'hostKey', host: 'prod-1', keyType: 'ED25519', fingerprint: 'SHA256:abc' }, new AbortController().signal).then(() => new Promise<never>(() => undefined)),
  );
  const added = await made.store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
  if (!added.ok) throw new Error('setup');
  made.connections.connect(added.host.id, false);
  await vi.waitFor(() => expect(made.connections.signInNeeded(added.host.id)).toBe(true));
  return { ...made, hostId: added.host.id };
}

const blobOf = (letter: string): string => `AAAAC3NzaC1lZDI1NTE5AAAAI${letter.repeat(43)}`;

// A key setup that generates a key pair on each ssh-keygen -t run, its blob 'A's, then 'B's and so on, and passes every ssh call;
// ssh-keygen -y derives the public key its .pub beside it names.
function keySetupOf(folder: string): RemoteHostsDeps['keySetup'] {
  let generated = 0;
  const run = vi.fn(async (spec: { readonly file: string; readonly args: readonly string[] }) => {
    const file = spec.args[spec.args.indexOf('-f') + 1]!;
    if (spec.args.includes('-t')) {
      fs.writeFileSync(file, 'private');
      fs.writeFileSync(`${file}.pub`, `ssh-ed25519 ${blobOf(String.fromCharCode(65 + generated++))} damocles@laptop\n`);
    }
    if (spec.args.includes('-y')) {
      const derived = fs.existsSync(`${file}.pub`) ? fs.readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ') : `ssh-ed25519 ${blobOf('Y')}`;
      return { exit: { code: 0, signal: null }, stdout: Buffer.from(`${derived}\n`), stderr: Buffer.alloc(0) };
    }
    return { exit: { code: 0, signal: null }, stdout: Buffer.from(`256 SHA256:${'b'.repeat(43)} damocles@laptop (ED25519)\n`), stderr: Buffer.alloc(0) };
  });
  return {
    folder,
    clientName: 'laptop',
    resolveKeygen: async () => '/usr/bin/ssh-keygen',
    resolveSsh: async () => '/usr/bin/ssh',
    run: run as unknown as RemoteHostsDeps['keySetup']['run'],
    sshQuery: async () => ({ code: 0, stdout: 'preferredauthentications publickey\n', stderr: '' }),
    askpass: async () => ({ register: async () => ({ env: {}, dispose: () => undefined }) }) as never,
    sshVersion: async () => [9, 6] as const,
    env: {},
    log: () => undefined,
  };
}

// A connected host's daemon that shuts down for a removal, ending its connection as it does.
function removableConnection(): RemoteConnection {
  let ended: () => void = () => undefined;
  return {
    features: ['control.shutdownForRemoval'],
    control: { request: vi.fn(async (method: string) => {
      if (method === 'listRuns') return { runs: [] };
      setTimeout(() => ended(), 0);
      return { runKey: '0123456789abcdef' };
    }) },
    onClose: (listener: () => void) => { ended = listener; return { dispose: () => undefined }; },
    onLost: () => ({ dispose: () => undefined }),
    devices: () => [],
  } as unknown as RemoteConnection;
}

const keygenRuns = (keySetup: RemoteHostsDeps['keySetup']): number => vi.mocked(keySetup.run).mock.calls.filter(([spec]) => spec.args.includes('-t')).length;

describe('RemoteHosts', () => {
  it('saves an ssh config alias only when the config lists it, and re-parses "+ New host" input in main', async () => {
    const { hosts, store } = await setup();
    await expect(hosts.start({ alias: 'not-in-config', name: 'x' })).rejects.toThrow();
    const saved = await hosts.start({ alias: 'prod-1', name: 'prod-1' });
    expect(saved.ok).toBe(true);
    expect(await hosts.start({ input: 'ssh -o ProxyCommand=evil deploy@10.0.0.9', name: 'billing' })).toMatchObject({ ok: false, reason: 'refused', refused: 'ProxyCommand' });
    expect(await hosts.start({ input: 'deploy@10.0.0.9', name: 'PROD-1' })).toEqual({ ok: false, reason: 'name', check: { ok: false, reason: 'taken', clashWith: 'prod-1' } });
    expect(store.hosts()).toHaveLength(1);
  });

  it('opens the dialog on a config of more than 100 hosts and a 255-character alias, and lists and accepts the same first 1000', async () => {
    const aliases = [...Array.from({ length: 1001 }, (_, index) => `host-${index}`), 'a'.repeat(255)];
    const requests: Array<{ sshConfigAliases: string[] }> = [];
    const logs: string[] = [];
    const overlay = { request: async (request: unknown) => { requests.push(request as (typeof requests)[number]); return { kind: 'dismissed' as const }; }, send: () => undefined, isOpen: () => false };
    const { hosts } = await setup({ overlay: () => overlay, sshConfigAliases: async () => [aliases[1001]!, ...aliases.slice(0, 1001)], log: (line) => logs.push(line) });
    await hosts.openConnect();
    expect(requests[0]!.sshConfigAliases).toEqual([aliases[1001], ...aliases.slice(0, 999)]);
    expect(logs).toContain('[remote] the ssh config names 1002 hosts; the Connect dialog lists the first 1000');
    await expect(hosts.start({ alias: 'host-999', name: 'last' })).rejects.toThrow('The alias is not a Host of the ssh config');
    expect((await hosts.start({ alias: 'host-998', name: 'listed' })).ok).toBe(true);
  });

  it('parses "+ New host" with a prefilled name checked against the saved hosts', async () => {
    const { hosts } = await setup();
    expect(hosts.parse('ssh -p 2222 -J bastion deploy@10.0.0.9')).toMatchObject({ ok: true, destinationLabel: 'deploy@10.0.0.9:2222', prefillName: '10.0.0.9', nameCheck: { ok: true } });
    expect(hosts.parse('ssh -F /tmp/x host')).toMatchObject({ ok: false, refused: '-F' });
  });

  it('gives the shell and the host card each host\'s reconnect phase and latency, read by its authority key', async () => {
    const reconnect = { phase: 'waiting', since: 10, retryAt: 15 } as const;
    const latency = { latencyMs: 620, slow: true, history: [40, 620], measurements: 2 };
    const asked: string[] = [];
    const { hosts, store } = await setup({ reconnect: (key) => (asked.push(key), reconnect), latency: () => latency });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(hosts.shellHosts()[0]).toMatchObject({ reconnect, latency });
    expect(hosts.cards()[0]).toMatchObject({ reconnect, latency });
    expect(asked[0]).toBe(`ssh+${added.host.id}`);
  });

  it('pushes the open dialog only cards and steps rebuilt by the request\'s parser, and nothing past its bounds', async () => {
    const sent: Array<[string, unknown]> = [];
    const logs: string[] = [];
    const overlay = { request: () => new Promise<never>(() => undefined), send: (channel: string, payload: unknown) => void sent.push([channel, payload]), isOpen: (kind: string) => kind === 'connect' };
    let latency: unknown = { latencyMs: 38, slow: false, history: [38], measurements: 1, extra: 'dropped' };
    const { hosts, store, connections } = await setup({ overlay: () => overlay, latency: () => latency as never, log: (line) => logs.push(line) });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const step = { attemptId: 'a1', hostId: added.host.id, transport: 'ssh', step: 'connecting', visited: ['connecting'], notices: [], extra: 'dropped' };
    const attempt = vi.spyOn(connections, 'attempt').mockReturnValue(step as never);
    // a dialog opened on a1, the only one that hears a1's steps
    void hosts.openConnect(added.host.id);
    await vi.waitFor(() => expect(attempt).toHaveBeenCalled());
    hosts.hostChanged(added.host.id);
    expect(sent.map(([channel]) => channel)).toEqual(['damocles:overlay:connect:step', 'damocles:overlay:connect:hosts', 'damocles:overlay:connect:distros']);
    expect(sent[0]![1]).toEqual({ attemptId: 'a1', hostId: added.host.id, transport: 'ssh', step: 'connecting', visited: ['connecting'], notices: [] });
    expect((sent[1]![1] as Array<{ latency: unknown }>)[0]!.latency).toEqual({ latencyMs: 38, slow: false, history: [38], measurements: 1 });
    sent.length = 0;
    // a card or a step the request's bounds refuse is not pushed, and the dialog keeps what it shows
    latency = { latencyMs: 38, slow: false, history: [38], measurements: 0 };
    attempt.mockReturnValue({ ...step, prompt: { promptId: 'p1', kind: 'secret', secretKind: 'bogus', text: 'Password:' } } as never);
    hosts.hostChanged(added.host.id);
    hosts.hostsChanged();
    // the distros are pushed whole on their own, a refused card withholding none of them
    expect(sent.map(([channel]) => channel)).toEqual(['damocles:overlay:connect:distros', 'damocles:overlay:connect:distros', 'damocles:overlay:hosts:entries']);
    expect(logs).toEqual([
      `[remote] ${added.host.id}: the attempt's step exceeds the overlay bounds; the Connect dialog keeps the last one`,
      '[remote] the host list exceeds the overlay bounds; the Connect dialog keeps the last one',
      '[remote] the host list exceeds the overlay bounds; the Connect dialog keeps the last one',
    ]);
  });

  it('pushes Settings only saved hosts rebuilt field by field, and nothing past the bounds', async () => {
    const sent: Array<[string, unknown]> = [];
    const logs: string[] = [];
    const overlay = { request: async () => ({ kind: 'dismissed' as const }), send: (channel: string, payload: unknown) => void sent.push([channel, payload]), isOpen: (kind: string) => kind === 'settings' };
    const { hosts, store } = await setup({ overlay: () => overlay, log: (line) => logs.push(line) });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const [entry] = hosts.entries();
    const entries = vi.spyOn(hosts, 'entries').mockReturnValue([{ ...entry!, extra: 'dropped', settings: { ...entry!.settings, extra: 'dropped' }, facts: { ...entry!.facts, extra: 'dropped' } } as never]);
    hosts.hostsChanged();
    expect(sent).toEqual([['damocles:overlay:hosts:entries', [entry]]]);
    sent.length = 0;
    entries.mockReturnValue([{ ...entry!, authorityKey: 'ssh+another-host' }]);
    hosts.hostsChanged();
    entries.mockReturnValue([{ ...entry!, facts: { ...entry!.facts, alwaysCredentialHosts: ['x'.repeat(10_000)] } }]);
    hosts.hostsChanged();
    expect(sent).toEqual([]);
    expect(logs).toEqual(Array(2).fill('[remote] the saved hosts exceed the overlay bounds; the overlay keeps the last list'));
  });

  it('lists a connected host\'s held memory queues, none while it is not connected, and at most MAX_HELD_MEMORY_QUEUES', async () => {
    const queues = Array.from({ length: MAX_HELD_MEMORY_QUEUES + 2 }, (_, n) => ({ queueId: `device-${n}`, count: n + 1, lastSeen: 1_700_000_000_000 + n }));
    let state: 'connected' | 'offline' = 'connected';
    const logs: string[] = [];
    const { hosts, store } = await setup({
      state: () => state,
      heldMemory: () => ({ queues: () => queues, deliver: async () => true, discard: async () => true }),
      log: (line) => logs.push(line),
    });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(hosts.entries()[0]!.heldMemoryQueues).toEqual(queues.slice(0, MAX_HELD_MEMORY_QUEUES));
    expect(logs).toEqual([`[remote] ${added.host.id}: 2 held memory queues past the ${MAX_HELD_MEMORY_QUEUES} the overlay shows are left out`]);
    state = 'offline';
    expect(hosts.entries()[0]!.heldMemoryQueues).toEqual([]);
  });

  it('delivers or discards a held queue on the host\'s core, answering notConnected and gone as codes and logging a failure', async () => {
    let state: 'connected' | 'offline' = 'connected';
    let held: HeldMemoryHost | undefined = undefined;
    const deliver = vi.fn(async (queueId: string) => queueId === 'device-old');
    const discard = vi.fn(async () => { throw new Error('the outbox is locked'); });
    const logs: string[] = [];
    const { hosts, store } = await setup({ state: () => state, heldMemory: () => held, log: (line) => logs.push(line) });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    expect(await hosts.deliverHeldMemory(id, 'device-old')).toEqual({ ok: false, code: 'notConnected' });
    held = { queues: () => [], deliver, discard };
    expect(await hosts.deliverHeldMemory(id, 'device-old')).toEqual({ ok: true });
    expect(await hosts.deliverHeldMemory(id, 'device-other')).toEqual({ ok: false, code: 'gone' });
    expect(deliver.mock.calls).toEqual([['device-old'], ['device-other']]);
    await expect(hosts.discardHeldMemory(id, 'device-old')).rejects.toThrow('the outbox is locked');
    expect(logs).toContain(`[remote] ${id}: held memory queue device-old failed: the outbox is locked`);
    state = 'offline';
    expect(await hosts.discardHeldMemory(id, 'device-old')).toEqual({ ok: false, code: 'notConnected' });
    await expect(hosts.deliverHeldMemory('no-such-host', 'device-old')).rejects.toThrow();
  });

  it('renames through the store\'s rule and tells the shell with the previous name', async () => {
    const { hosts, store, renamed } = await setup();
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(await hosts.rename(added.host.id, 'prod\u202E1')).toEqual({ ok: false, reason: 'bidiChars' });
    expect(renamed).not.toHaveBeenCalled();
    expect(await hosts.rename(added.host.id, 'Production')).toEqual({ ok: true, name: 'Production' });
    expect(renamed).toHaveBeenCalledWith(added.host.id, 'prod-1');
    await expect(hosts.rename('unknown', 'x')).rejects.toThrow();
  });

  it('opens the dialog on a saved host\'s folders or on its card\'s rename, starting no connection, and refuses an unknown host', async () => {
    const requests: unknown[] = [];
    const overlay = { request: async (request: unknown) => { requests.push(request); return { kind: 'dismissed' as const }; }, send: () => undefined, isOpen: () => false };
    const { hosts, store, connections } = await setup({ overlay: () => overlay });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await hosts.openConnect(added.host.id);
    await hosts.openConnect(added.host.id, { card: 'rename' });
    expect(requests).toMatchObject([{ kind: 'connect', hostId: added.host.id }, { kind: 'connect', hostId: added.host.id, card: 'rename' }]);
    expect(requests[0]).not.toHaveProperty('card');
    expect(connections.attempt(added.host.id)).toBeUndefined();
    await expect(hosts.openConnect('unknown')).rejects.toThrow('No saved host');
    expect(requests).toHaveLength(2);
  });

  it('opens a banner\'s Sign in on the host\'s waiting attempt marked as a sign-in, and nothing for a host already connected', async () => {
    const requests: unknown[] = [];
    const overlay = { request: async (request: unknown) => { requests.push(request); return { kind: 'dismissed' as const }; }, send: () => undefined, isOpen: () => false };
    let state: 'offline' | 'connected' = 'offline';
    const { hosts, store, connections } = await setup({ overlay: () => overlay, state: () => state });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const attemptId = connections.connect(added.host.id, false);
    await expect(hosts.openConnect(added.host.id, { purpose: 'signIn' })).resolves.toEqual({ shown: false });
    expect(requests).toMatchObject([{ kind: 'connect', hostId: added.host.id, purpose: 'signIn', attempt: { attemptId } }]);
    state = 'connected';
    await expect(hosts.openConnect(added.host.id, { purpose: 'signIn' })).resolves.toEqual({ shown: false });
    expect(requests).toHaveLength(1);
    await hosts.openConnect(added.host.id);
    expect(requests).toHaveLength(2);
    expect(requests[1]).not.toHaveProperty('purpose');
  });

  it('pushes the attempt as it stands once the dialog is on screen, so one that waited never shows a stale step', async () => {
    const steps: unknown[] = [];
    let shown: (() => void) | undefined;
    let answer!: (answer: { kind: 'dismissed' }) => void;
    const overlay = {
      request: (_request: unknown, onShown?: () => void) => {
        shown = onShown;
        return new Promise<{ kind: 'dismissed' }>((resolve) => (answer = resolve));
      },
      send: (channel: string, payload: unknown) => {
        if (channel === OVERLAY_CHANNELS.connectStep) steps.push(payload);
      },
      isOpen: () => false,
    };
    const { hosts, store, connections } = await setup({ overlay: () => overlay });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const attemptId = connections.connect(added.host.id, false);
    const ended = hosts.openConnect(added.host.id, { purpose: 'signIn' });
    await vi.waitFor(() => expect(shown).toBeDefined());
    expect(steps).toEqual([]);
    shown!();
    expect(steps).toMatchObject([{ attemptId, hostId: added.host.id }]);
    answer({ kind: 'dismissed' });
    await expect(ended).resolves.toEqual({ shown: true });
  });

  it('opens the dialog on an attempt that met a changed host key, starting no other, but the card\'s rename without it', async () => {
    const requests: Array<{ attempt?: { attemptId: string; failure?: { code: string } } }> = [];
    const overlay = { request: async (request: unknown) => { requests.push(request as (typeof requests)[number]); return { kind: 'dismissed' as const }; }, send: () => undefined, isOpen: () => false };
    const changed = Object.assign(new Error('changed'), { code: 'hostKeyChanged', params: { host: 'prod-1' } });
    const { hosts, store, connections } = await setup({ overlay: () => overlay }, () => Promise.reject(changed));
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const attemptId = connections.connect(added.host.id, false);
    await vi.waitFor(() => expect(connections.attempt(added.host.id)?.step).toBe('failed'));
    await hosts.openConnect(added.host.id);
    await hosts.openConnect(added.host.id, { card: 'rename' });
    expect(requests[0]?.attempt).toMatchObject({ attemptId, failure: { code: 'hostKeyChanged' } });
    expect(requests[1]).not.toHaveProperty('attempt');
    expect(connections.attempt(added.host.id)?.attemptId).toBe(attemptId);
  });

  it('shows a running attempt on the timeline, but no card, hung from a chip or not, with it', async () => {
    const requests: Array<{ attempt?: { attemptId: string }; anchor?: unknown }> = [];
    const overlay = { request: async (request: unknown) => { requests.push(request as (typeof requests)[number]); return { kind: 'dismissed' as const }; }, send: () => undefined, isOpen: () => false };
    const { hosts, store, connections } = await setup({ overlay: () => overlay });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const attemptId = connections.connect(added.host.id, false);
    const anchor = { x: 120, y: 6, width: 90, height: 28 };
    await hosts.openConnect(added.host.id, { card: 'show', anchor });
    await hosts.openConnect(added.host.id, { card: 'show' });
    await hosts.openConnect(added.host.id);
    expect(requests[0]).toMatchObject({ card: 'show', anchor });
    expect(requests[0]).not.toHaveProperty('attempt');
    expect(requests[1]).not.toHaveProperty('attempt');
    expect(requests[2]?.attempt).toMatchObject({ attemptId });
    expect(connections.attempt(added.host.id)?.step).not.toBe('failed');
  });

  it('pushes the attempt on screen only to a dialog that shows it, never to a card hung from a chip whose host waits on a host key', async () => {
    const { overlay, requests, steps } = screenedOverlay();
    const { hosts, connections, hostId } = await hostKeyWaiting(() => overlay);
    const card = hosts.openConnect(hostId, { card: 'show', anchor: { x: 120, y: 6, width: 90, height: 28 } });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.show();
    expect(steps).toEqual([]);
    expect(connections.signInNeeded(hostId)).toBe(true);
    requests[0]!.answer();
    await card;

    const dialog = hosts.openConnect(hostId);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]!.request).toMatchObject({ attempt: { prompt: { kind: 'hostKey' } } });
    requests[1]!.show();
    expect(steps).toMatchObject([{ hostId, prompt: { kind: 'hostKey' } }]);
    requests[1]!.answer();
    await dialog;
  });

  it.each(['show', 'rename'] as const)('carries no reconnect waiting on a host key to its %s card opened without an anchor, and pushes it no step', async (card) => {
    const { overlay, requests, steps } = screenedOverlay();
    const { hosts, connections, hostId } = await hostKeyWaiting(() => overlay);
    const opened = hosts.openConnect(hostId, { card });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.request).not.toHaveProperty('attempt');
    requests[0]!.show();
    expect(steps).toEqual([]);
    expect(connections.signInNeeded(hostId)).toBe(true);
    requests[0]!.answer();
    await opened;
  });

  it('pushes nothing to a card\'s rename on a host whose attempt met a changed host key, and that attempt to the dialog that shows it', async () => {
    const { overlay, requests, steps } = screenedOverlay();
    const changed = Object.assign(new Error('changed'), { code: 'hostKeyChanged', params: { host: 'prod-1' } });
    const { hosts, store, connections } = await setup({ overlay: () => overlay }, () => Promise.reject(changed));
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const attemptId = connections.connect(added.host.id, false);
    await vi.waitFor(() => expect(connections.attempt(added.host.id)?.step).toBe('failed'));
    const rename = hosts.openConnect(added.host.id, { card: 'rename' });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.show();
    expect(steps).toEqual([]);
    requests[0]!.answer();
    await rename;

    const dialog = hosts.openConnect(added.host.id);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.show();
    expect(steps).toMatchObject([{ attemptId, failure: { code: 'hostKeyChanged' } }]);
    requests[1]!.answer();
    await dialog;
  });

  it('marks the attempt watched only once the dialog showing it is on screen, so the sign-in banner stays while it waits and after one closed unseen', async () => {
    const { overlay, requests } = screenedOverlay();
    const { hosts, connections, hostId } = await hostKeyWaiting(() => overlay);
    const unseen = hosts.openConnect(hostId, { purpose: 'signIn' });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(connections.signInNeeded(hostId)).toBe(true);
    requests[0]!.answer();
    await expect(unseen).resolves.toEqual({ shown: false });
    expect(connections.signInNeeded(hostId)).toBe(true);

    const seen = hosts.openConnect(hostId, { purpose: 'signIn' });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(connections.signInNeeded(hostId)).toBe(true);
    requests[1]!.show();
    expect(connections.signInNeeded(hostId)).toBe(false);
    requests[1]!.answer();
    await expect(seen).resolves.toEqual({ shown: true });
    expect(connections.signInNeeded(hostId)).toBe(true);
  });

  it('pushes a card hung from a chip and the host list their cards but no step of a reconnect waiting on a host key', async () => {
    const { overlay, requests, steps, channels } = screenedOverlay();
    const { hosts, connections, hostId, wiring } = await hostKeyWaiting(() => overlay);
    wiring.changed = (id) => hosts.hostChanged(id);
    const card = hosts.openConnect(hostId, { card: 'show', anchor: { x: 120, y: 6, width: 90, height: 28 } });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.show();
    hosts.hostChanged(hostId);
    expect(channels).toContain(OVERLAY_CHANNELS.connectHosts);
    expect(steps).toEqual([]);
    requests[0]!.answer();
    await card;

    const list = hosts.openConnect();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.show();
    hosts.hostChanged(hostId);
    expect(steps).toEqual([]);
    expect(connections.signInNeeded(hostId)).toBe(true);
    requests[1]!.answer();
    await list;
  });

  it('binds a card\'s Connect to the attempt it joins and pushes that attempt before the start answers', async () => {
    const { overlay, requests, steps } = screenedOverlay();
    const { hosts, connections, hostId, wiring } = await hostKeyWaiting(() => overlay);
    wiring.changed = (id) => hosts.hostChanged(id);
    const waiting = connections.attempt(hostId)!.attemptId;
    const card = hosts.openConnect(hostId, { card: 'show', anchor: { x: 120, y: 6, width: 90, height: 28 } });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.show();
    const started = hosts.start({ hostId });
    // connect told the join before the dialog was bound, so that one push is connectWatched's own
    expect(steps).toMatchObject([{ attemptId: waiting, prompt: { kind: 'hostKey' } }]);
    await expect(started).resolves.toEqual({ ok: true, attemptId: waiting, hostId });
    expect(connections.signInNeeded(hostId)).toBe(false);
    requests[0]!.answer();
    await card;
  });

  it('pushes a dialog none of a background attempt\'s steps once the attempt it started failed', async () => {
    const { overlay, requests, steps } = screenedOverlay();
    const refused = Object.assign(new Error('refused'), { code: 'refused', params: {} });
    let calls = 0;
    const { hosts, store, connections, wiring } = await setup({ overlay: () => overlay }, () => (calls++ === 0 ? Promise.reject(refused) : new Promise(() => undefined)));
    wiring.changed = (id) => hosts.hostChanged(id);
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const dialog = hosts.openConnect(added.host.id);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.show();
    const started = await hosts.start({ hostId: added.host.id });
    if (!started.ok) throw new Error('setup');
    await vi.waitFor(() => expect(steps).toContainEqual(expect.objectContaining({ attemptId: started.attemptId, step: 'failed' })));
    steps.length = 0;
    // the reconnect loop's next attempt, which nobody in this dialog started
    const background = connections.connect(added.host.id, false);
    expect(connections.attempt(added.host.id)?.attemptId).toBe(background);
    hosts.hostChanged(added.host.id);
    expect(steps).toEqual([]);
    requests[0]!.answer();
    await dialog;
  });

  it('refuses an install folder the stage rule refuses, and copies the host key command only for a changed key', async () => {
    const { hosts, store, writeClipboard } = await setup();
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(await hosts.setInstallFolder(added.host.id, 'relative/path')).toEqual({ ok: false, reason: 'invalid' });
    expect(await hosts.setInstallFolder(added.host.id, '/opt/damocles')).toEqual({ ok: true });
    expect(store.host(added.host.id)?.settings.installFolder).toBe('/opt/damocles');
    await expect(hosts.copyHostKeyCommand(added.host.id)).rejects.toThrow();
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it('browses a connected host from its home, marking folders that are projects and naming macOS privacy folders', async () => {
    const browse = vi.fn(async (folder: string) => (folder.endsWith('Documents')
      ? { ok: false as const, reason: 'failed' as const }
      : { ok: true as const, path: folder, folders: ['srv-app', 'Documents'] }));
    const facts = { os: 'darwin', homedir: '/Users/me' } as RemoteConnection['facts'];
    const { hosts, store } = await setup({
      connection: () => ({ facts } as RemoteConnection),
      workspace: () => ({ files: { browse } } as unknown as ProjectWorkspace),
      projects: () => [{ key: 'ssh+x|/Users/me/srv-app', fsPath: '/Users/me/srv-app', folderKey: '/Users/me/srv-app' }],
    });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'mac' }, name: 'mac' });
    if (!added.ok) throw new Error('setup');
    expect(await hosts.browse(added.host.id, undefined)).toEqual({
      ok: true, path: '/Users/me', parent: '/Users', home: '/Users/me', separator: '/',
      folders: [{ name: 'Documents' }, { name: 'srv-app', projectKey: 'ssh+x|/Users/me/srv-app' }],
    });
    expect(await hosts.browse(added.host.id, '/Users/me/Documents')).toEqual({ ok: false, error: 'eperm-privacy', folder: '/Users/me/Documents' });
    expect(await hosts.browse(added.host.id, 'relative')).toEqual({ ok: false, error: 'missing' });
    expect(macPrivacyFolder('/Users/me', '/Users/me/Library/Mobile Documents/x')).toBe('/Users/me/Library/Mobile Documents');
    expect(macPrivacyFolder('/Users/me', '/Users/me/Desktopper')).toBeUndefined();
  });

  it('sends a recolor to every place that shows the host, a policy change to its attaches, and reconnects only a forwarding change', async () => {
    const policyChanged = vi.fn();
    const reconnectFresh = vi.fn(async () => undefined);
    const deleteRememberedSecrets = vi.fn(async () => undefined);
    const { hosts, store, renamed } = await setup({ policyChanged, reconnectFresh, deleteRememberedSecrets, connection: () => ({ devices: () => [] }) as unknown as RemoteConnection });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.savePlatform(id, { os: 'linux' });
    await hosts.setSetting(id, { key: 'color', value: 'danger' });
    expect(renamed).toHaveBeenCalledWith(id, 'prod-1');
    expect(hosts.cards()[0]?.color).toBe('danger');
    await hosts.setSetting(id, { key: 'allowBypass', value: true });
    await hosts.setSetting(id, { key: 'defaultPermissionMode', value: 'plan' });
    expect(policyChanged.mock.calls).toEqual([[id], [id]]);
    expect(reconnectFresh).not.toHaveBeenCalled();
    await hosts.setSetting(id, { key: 'forwardAgent', value: true });
    expect(reconnectFresh).toHaveBeenCalledWith(id);
    await hosts.setSetting(id, { key: 'rememberPassword', value: true });
    expect(deleteRememberedSecrets).not.toHaveBeenCalled();
    await hosts.setSetting(id, { key: 'rememberPassword', value: false });
    expect(deleteRememberedSecrets).toHaveBeenCalledWith(id);
    expect(hosts.entries()[0]).toMatchObject({ settings: { color: 'danger', allowBypass: true, defaultPermissionMode: 'plan', forwardAgent: true, rememberPassword: false } });
  });

  it('records linger once Allow background work turned it on, so the removal offers to undo it', async () => {
    const connection = { features: ['linger'], devices: () => [], control: { request: vi.fn(async () => ({ result: 'enabled' })) } } as unknown as RemoteConnection;
    const { hosts, store } = await setup({ connection: () => connection });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await store.savePlatform(added.host.id, { os: 'linux' });
    expect(hosts.entries()[0]?.facts.lingerEnabledByDamocles).toBe(false);
    await hosts.allowBackground(added.host.id);
    expect(store.sshHost(added.host.id)?.lingerEnabledByDamocles).toBe(true);
    (connection.control.request as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ runs: [{ kind: 'chat', id: 'c1', projectKey: '', title: 'Fix it', state: 'running', providers: [] }] });
    expect(await hosts.removalInfo(added.host.id)).toEqual({ runs: [{ kind: 'chat', id: 'c1', title: 'Fix it', state: 'running' }], offerRemoveKey: false, offerDisableLinger: true, otherDevices: [], sharedKeyHosts: [], sharedKeyHostCount: 0 });
  });

  it('names the other devices connected to the host in the removal\'s facts, by device name and never this one', async () => {
    const connection = { features: [], devices: () => [{ deviceName: 'DESKTOP-A', self: true }, { deviceName: 'Laptop B', self: false }, { deviceName: 'Desk C', self: false }], control: { request: vi.fn(async () => ({ runs: [] })) } } as unknown as RemoteConnection;
    const { hosts, store } = await setup({ connection: () => connection });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect((await hosts.removalInfo(added.host.id)).otherDevices).toEqual(['Laptop B', 'Desk C']);
  });

  it('shows the host removed on its card and in the shell while it is not connected, by the device that removed it or as an automatic connect found it', async () => {
    const { hosts, store, connections } = await setup({}, async (hostId, held) => {
      await held.transport(hostId);
    }, async () => {
      throw new SshConnectError('serverRemoved', {}, '');
    });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(hosts.cards()[0]?.removed).toBeUndefined();
    connections.markRemoved(added.host.id, 'DESKTOP-A');
    expect(hosts.cards()[0]?.removed).toEqual({ by: 'DESKTOP-A' });
    expect(hosts.shellHosts()[0]?.removed).toEqual({ by: 'DESKTOP-A' });
    // the card reaches the overlay only through main's check, with the device name as long as the card's other device names
    expect(parseConnectHosts(hosts.cards())?.[0]?.removed).toEqual({ by: 'DESKTOP-A' });
    connections.markRemoved(added.host.id, 'x'.repeat(MAX_DEVICE_NAME_LENGTH + 10));
    expect(parseConnectHosts(hosts.cards())?.[0]?.removed).toEqual({ by: 'x'.repeat(MAX_DEVICE_NAME_LENGTH) });
    await connections.outcome(connections.connect(added.host.id, false))?.catch(() => undefined);
    expect(hosts.cards()[0]?.removed).toEqual({});
    expect(hosts.shellHosts()[0]?.removed).toEqual({});
  });

  it('records no linger the daemon found already enabled, so the removal never offers to undo an admin\'s', async () => {
    const connection = { features: ['linger'], control: { request: vi.fn(async () => ({ result: 'alreadyEnabled' })) } } as unknown as RemoteConnection;
    const dropNotice = vi.spyOn(RemoteConnections.prototype, 'dropNotice');
    const { hosts, store } = await setup({ connection: () => connection });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await store.savePlatform(added.host.id, { os: 'linux' });
    expect(await hosts.allowBackground(added.host.id)).toEqual({ result: 'alreadyEnabled' });
    expect(store.sshHost(added.host.id)?.lingerEnabledByDamocles).toBeUndefined();
    expect(hosts.entries()[0]?.facts.lingerEnabledByDamocles).toBe(false);
    expect(dropNotice).toHaveBeenCalledWith(added.host.id, 'noLinger');
    dropNotice.mockRestore();
  });

  it('removes the key and turns linger off only when checked and recorded, and forgets them once the stage removed them', async () => {
    const runFixedStage = vi.fn(async (_hostId: string, _script: string) => ({ code: 0, lines: ['{"kind":"removed"}'] }));
    const disconnect = vi.fn();
    let ended: () => void = () => undefined;
    const connection = {
      features: ['control.shutdownForRemoval'],
      control: { request: vi.fn(async () => {
        setTimeout(() => ended(), 0);
        return { runKey: '0123456789abcdef' };
      }) },
      onClose: (listener: () => void) => { ended = listener; return { dispose: () => undefined }; },
      onLost: () => ({ dispose: () => undefined }),
    } as unknown as RemoteConnection;
    const exitControlMaster = vi.fn(async (_hostId: string) => undefined);
    const { hosts, store } = await setup({ connection: () => connection, runFixedStage, disconnect, exitControlMaster });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.savePlatform(id, { os: 'linux' });
    const entry = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`;
    await store.recordInstalledKey(id, { fingerprint: `SHA256:${'a'.repeat(43)}`, entry, file: '/home/dev/.ssh/authorized_keys' });
    await store.recordPasswordless(id, path.join(userData, 'ssh', `id_ed25519-${id}`));
    // unchecked: the stage gets no key and no linger, and the record keeps them
    expect(await hosts.removeServer(id, { removeKey: false, disableLinger: true })).toEqual({ ok: true, notices: [] });
    expect(runFixedStage.mock.calls[0]![1]).toContain("D_DISABLE_LINGER='0'\nset --\n");
    expect(disconnect).toHaveBeenCalledWith(id);
    // Damocles' master connection ends once the stage ran, the key box checked or not
    expect(exitControlMaster.mock.calls).toEqual([[id]]);
    expect(exitControlMaster.mock.invocationCallOrder[0]).toBeGreaterThan(runFixedStage.mock.invocationCallOrder[0]!);
    expect(store.sshHost(id)?.installedKey).toBeDefined();
    await hosts.removeServer(id, { removeKey: true, disableLinger: false });
    expect(runFixedStage.mock.calls[1]![1]).toContain(`\nset -- '${entry}' '/home/dev/.ssh/authorized_keys'\n`);
    expect(store.sshHost(id)?.installedKey).toBeUndefined();
    expect(store.sshHost(id)?.identityFile).toBeUndefined();
  });

  it('passes only the removed record\'s own key, never the key another record on the same account set up', async () => {
    const stages: string[] = [];
    const runFixedStage = vi.fn(async (_hostId: string, script: string) => {
      stages.push(script);
      return { code: 0, lines: ['{"kind":"removed"}'] };
    });
    let ended: () => void = () => undefined;
    const request = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'ssh.installAuthorizedKey') return { result: 'installed', path: '/home/dev/.ssh/authorized_keys' };
      setTimeout(() => ended(), 0);
      return { runKey: '0123456789abcdef' };
    });
    const connection = {
      features: ['ssh.installAuthorizedKey', 'control.shutdownForRemoval'],
      control: { request },
      onClose: (listener: () => void) => { ended = listener; return { dispose: () => undefined }; },
      onLost: () => ({ dispose: () => undefined }),
      devices: () => [],
    } as unknown as RemoteConnection;
    const keySetup = keySetupOf(path.join(userData, 'ssh'));
    const { hosts, store } = await setup({ connection: () => connection, runFixedStage, keySetup });
    const ids: string[] = [];
    for (const alias of ['prod-a', 'prod-b']) {
      const added = await store.addHost({ destination: { kind: 'alias', alias }, name: alias });
      if (!added.ok) throw new Error('setup');
      await store.savePlatform(added.host.id, { os: 'linux' });
      expect(await hosts.setUpPasswordless(added.host.id)).toEqual({ ok: true });
      ids.push(added.host.id);
    }
    const [a, b] = ids as [string, string];
    // the key line each record's ssh signs in with
    const entryOf = (id: string): string => fs.readFileSync(`${store.sshHost(id)!.identityFile!}.pub`, 'utf8').split(' ').slice(0, 2).join(' ');
    const ownEntry = entryOf(a);
    const otherEntry = entryOf(b);
    expect(await hosts.removeServer(a, { removeKey: true, disableLinger: false })).toEqual({ ok: true, notices: [] });
    expect(stages[0]).toContain(`\nset -- '${ownEntry}' '/home/dev/.ssh/authorized_keys'\n`);
    expect(stages[0]).not.toContain(otherEntry);
    expect(store.sshHost(b)).toMatchObject({ installedKey: { entry: otherEntry }, identityFile: path.join(userData, 'ssh', `id_ed25519-${b}`) });
  });

  it('passes a record\'s shared key beside its own, offers the key box for either, and drops both once the stage removed them', async () => {
    const shared = { installedKeyFingerprint: `SHA256:${'a'.repeat(43)}`, installedKeyEntry: `ssh-ed25519 ${blobOf('S')}`, installedKeyFile: '/home/dev/.ssh/authorized_keys' };
    const record = (alias: string): Record<string, unknown> => ({ kind: 'ssh', destination: { kind: 'alias', alias }, name: alias, platform: { os: 'linux' }, recentFolders: [], settings: {}, identityFile: path.join(userData, 'ssh', 'id_ed25519'), ...shared });
    fs.writeFileSync(path.join(userData, 'remote-hosts.json'), JSON.stringify({ version: 1, authorities: {}, hosts: { a: record('prod-a'), b: record('prod-b') } }));
    const stages: string[] = [];
    const runFixedStage = vi.fn(async (_hostId: string, script: string) => {
      stages.push(script);
      return { code: 0, lines: ['{"kind":"removed"}'] };
    });
    const { hosts, store } = await setup({ connection: () => removableConnection(), runFixedStage });
    // on the shared key alone, the box still shows
    expect((await hosts.removalInfo('a')).offerRemoveKey).toBe(true);
    expect(hosts.cards().find((card) => card.hostId === 'a')).toMatchObject({ keyInstalledByDamocles: true });
    const own = { fingerprint: `SHA256:${'b'.repeat(43)}`, entry: `ssh-ed25519 ${blobOf('O')}`, file: '/home/dev/.ssh/authorized_keys' };
    await store.recordInstalledKey('a', own);
    expect(await hosts.removeServer('a', { removeKey: true, disableLinger: false })).toEqual({ ok: true, notices: [] });
    expect(stages[0]).toContain(`\nset -- '${own.entry}' '/home/dev/.ssh/authorized_keys' '${shared.installedKeyEntry}' '/home/dev/.ssh/authorized_keys'\n`);
    expect(store.sshHost('a')).not.toHaveProperty('installedKey');
    expect(store.sshHost('a')).not.toHaveProperty('sharedInstalledKey');
    expect(store.sshHost('a')).not.toHaveProperty('identityFile');
    expect(store.sshHost('b')).toMatchObject({ sharedInstalledKey: { entry: shared.installedKeyEntry } });
  });

  it('runs the same removal stage again on Try again after terminalHostRunning or daemonRunning, with no connection, and forgets the key once it removed it', async () => {
    const stages: string[] = [];
    const answers = [['{"kind":"fail","code":"daemonRunning","params":{}}'], ['{"kind":"fail","code":"terminalHostRunning","params":{"pids":"4242 977"}}'], ['{"kind":"removed"}']];
    const runFixedStage = vi.fn(async (_hostId: string, script: string) => {
      stages.push(script);
      const lines = answers.shift()!;
      return { code: lines[0]!.includes('removed') ? 0 : 1, lines };
    });
    let ended: () => void = () => undefined;
    const request = vi.fn(async () => {
      setTimeout(() => ended(), 0);
      return { runKey: '0123456789abcdef' };
    });
    let connected = true;
    const connection = {
      features: ['control.shutdownForRemoval'],
      control: { request },
      onClose: (listener: () => void) => { ended = () => { connected = false; listener(); }; return { dispose: () => undefined }; },
      onLost: () => ({ dispose: () => undefined }),
    } as unknown as RemoteConnection;
    const exitControlMaster = vi.fn(async (_hostId: string) => undefined);
    const { hosts, store } = await setup({ connection: () => (connected ? connection : undefined), runFixedStage, exitControlMaster });
    await expect(hosts.retryRemoval('missing')).rejects.toThrow();
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.savePlatform(id, { os: 'linux' });
    await expect(hosts.retryRemoval(id)).rejects.toThrow('No removal of this host waits to be tried again');
    await store.recordInstalledKey(id, { fingerprint: `SHA256:${'a'.repeat(43)}`, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`, file: '/home/dev/.ssh/authorized_keys' });
    expect(await hosts.removeServer(id, { removeKey: true, disableLinger: false })).toEqual({ ok: false, code: 'daemonRunning', params: {} });
    expect(connected).toBe(false);
    expect(await hosts.retryRemoval(id)).toEqual({ ok: false, code: 'terminalHostRunning', params: { pids: '4242 977', os: 'posix' } });
    expect(store.sshHost(id)?.installedKey).toBeDefined();
    expect(await hosts.retryRemoval(id)).toEqual({ ok: true, notices: [] });
    // one shutdown; each try ran the same script with the run key the daemon answered
    expect(request).toHaveBeenCalledTimes(1);
    expect(new Set(stages).size).toBe(1);
    expect(stages[0]).toContain("D_RUN_KEY='0123456789abcdef'");
    expect(store.sshHost(id)?.installedKey).toBeUndefined();
    // every try ends Damocles' master, a refused one too
    expect(exitControlMaster).toHaveBeenCalledTimes(3);
    await expect(hosts.retryRemoval(id)).rejects.toThrow('No removal of this host waits to be tried again');
  });

  it('names a Windows host\'s OS with terminalHostRunning, on Try again too, so the failure gives a command that host runs', async () => {
    const stages: string[] = [];
    const runFixedStage = vi.fn(async (_hostId: string, script: string) => {
      stages.push(script);
      return { code: 1, lines: ['{"kind":"fail","code":"terminalHostRunning","params":{"pids":"4242"}}'] };
    });
    let ended: () => void = () => undefined;
    const request = vi.fn(async () => {
      setTimeout(() => ended(), 0);
      return { runKey: '0123456789abcdef' };
    });
    const connection = {
      features: ['control.shutdownForRemoval'],
      control: { request },
      onClose: (listener: () => void) => { ended = listener; return { dispose: () => undefined }; },
      onLost: () => ({ dispose: () => undefined }),
    } as unknown as RemoteConnection;
    const { hosts, store } = await setup({ connection: () => connection, runFixedStage });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'win-1' }, name: 'win-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.savePlatform(id, { os: 'win32' });
    const refused = { ok: false, code: 'terminalHostRunning', params: { pids: '4242', os: 'win32' } };
    expect(await hosts.removeServer(id, { removeKey: false, disableLinger: false })).toEqual(refused);
    expect(await hosts.retryRemoval(id)).toEqual(refused);
    expect(stages[0]).toContain("$D_RUN_KEY = '0123456789abcdef'");
    expect(new Set(stages).size).toBe(1);
  });

  it('publishes a passwordless setup whole at each step, answers it mid-run, and joins a second start to it', async () => {
    const { overlay, snapshots } = fakeOverlay('settings');
    let installed!: (result: InstallKeyResult) => void;
    const request = vi.fn(() => new Promise<InstallKeyResult>((resolve) => (installed = resolve)));
    const connection = { features: ['ssh.installAuthorizedKey'], control: { request }, onClose: () => ({ dispose: () => undefined }) } as unknown as RemoteConnection;
    const keySetup = keySetupOf(path.join(userData, 'ssh'));
    const { hosts, store } = await setup({ overlay: () => overlay, connection: () => connection, keySetup });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    expect(hosts.operations(id)).toEqual({ hostId: id, revision: expect.any(Number) });
    const first = hosts.setUpPasswordless(id);
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    const second = hosts.setUpPasswordless(id);
    // a view that mounts now reads the run as main holds it
    expect(hosts.operations(id)).toMatchObject({ hostId: id, passwordless: { steps: { generate: 'done', install: 'running', verify: 'pending' } } });
    expect(hosts.operations(id).passwordless).not.toHaveProperty('result');
    installed({ result: 'installed', path: '/home/dev/.ssh/authorized_keys' });
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(keygenRuns(keySetup)).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(snapshots.map((snapshot) => snapshot.passwordless?.steps)).toEqual([
      { generate: 'pending', install: 'pending', verify: 'pending' },
      { generate: 'running', install: 'pending', verify: 'pending' },
      { generate: 'done', install: 'pending', verify: 'pending' },
      { generate: 'done', install: 'running', verify: 'pending' },
      { generate: 'done', install: 'done', verify: 'pending' },
      { generate: 'done', install: 'done', verify: 'running' },
      { generate: 'done', install: 'done', verify: 'done' },
      { generate: 'done', install: 'done', verify: 'done' },
    ]);
    expect(snapshots.at(-1)).toMatchObject({ hostId: id, passwordless: { result: { ok: true } } });
    const revisions = snapshots.map((snapshot) => snapshot.revision);
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    expect(new Set(revisions).size).toBe(revisions.length);
  });

  describe('the keyRefused notice', () => {
    const cardNotices = (hosts: RemoteHosts): string[] => hosts.cards()[0]!.notices.map((notice) => notice.code);
    const bridge = () => ({ stream: new PassThrough(), stderrTail: () => '', dispose: () => undefined });

    // A host with Damocles' key whose first connect asked for the password (the transport refused the key) and connected. Each
    // later start runs the next of later with the attempt's hooks: none, as a reconnect over a running master reports nothing.
    async function refusedKeyHost(overrides: Partial<RemoteHostsDeps> = {}) {
      let starts = 0;
      const later: Array<(hooks: SshStartRequest['hooks']) => Promise<void> | void> = [];
      const made = await setup(
        overrides,
        (hostId, connections) => connections.transport(hostId).then(() => undefined),
        (async ({ hooks }: SshStartRequest) => {
          if (starts++ === 0) hooks.keyRefused?.(true);
          else await later.shift()?.(hooks);
          return bridge();
        }) as never,
      );
      const added = await made.store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
      if (!added.ok) throw new Error('setup');
      const id = added.host.id;
      await made.store.savePlatform(id, { os: 'linux' });
      await made.store.recordPasswordless(id, path.join(userData, 'ssh', `id_ed25519-${id}`));
      await made.connections.outcome(made.connections.connect(id, false));
      const reconnect = () => made.connections.outcome(made.connections.connect(id, false, { force: true }))!.catch(() => undefined);
      return { ...made, id, later, reconnect };
    }

    const installing = (): RemoteConnection => ({
      features: ['ssh.installAuthorizedKey', 'control.shutdownForRemoval'],
      control: { request: vi.fn(async () => ({ result: 'installed', path: '/home/dev/.ssh/authorized_keys' })) },
      onClose: () => ({ dispose: () => undefined }),
      onLost: () => ({ dispose: () => undefined }),
      devices: () => [],
    }) as unknown as RemoteConnection;

    it('shows on the card from the transport\'s verdict, leaves once a setup succeeds, and marks that run as started from it', async () => {
      const { overlay, snapshots, cards } = fakeOverlay('connect');
      const { hosts, id, connections } = await refusedKeyHost({ overlay: () => overlay, connection: () => installing(), keySetup: keySetupOf(path.join(userData, 'ssh')) });
      expect(cardNotices(hosts)).toEqual(['keyRefused']);
      // the host's own notice, not its attempt's
      expect(connections.notices(id)).toEqual([]);
      cards.length = 0;
      expect(await hosts.setUpPasswordless(id)).toEqual({ ok: true });
      expect(cardNotices(hosts)).toEqual([]);
      expect(cards.at(-1)![0]!.notices).toEqual([]);
      expect(snapshots[0]!.passwordless).toEqual({ steps: { generate: 'pending', install: 'pending', verify: 'pending' }, notice: 'keyRefused' });
      expect(hosts.operations(id).passwordless).toMatchObject({ notice: 'keyRefused', result: { ok: true } });
      // a later setup started without the notice is no longer its run
      expect(await hosts.setUpPasswordless(id)).toEqual({ ok: true });
      expect(hosts.operations(id).passwordless).not.toHaveProperty('notice');
    });

    it('stays after a failed setup, whose run keeps its origin', async () => {
      const base = keySetupOf(path.join(userData, 'ssh'));
      const keySetup: RemoteHostsDeps['keySetup'] = { ...base, run: (async (spec, options) => (spec.file === '/usr/bin/ssh' ? { exit: { code: 255, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from('Permission denied (publickey).') } : base.run(spec, options))) as RemoteHostsDeps['keySetup']['run'] };
      const { overlay } = fakeOverlay('connect');
      const { hosts, id } = await refusedKeyHost({ overlay: () => overlay, connection: () => installing(), keySetup });
      expect(await hosts.setUpPasswordless(id)).toMatchObject({ ok: false, step: 'verify' });
      expect(cardNotices(hosts)).toEqual(['keyRefused']);
      expect(hosts.operations(id).passwordless).toMatchObject({ notice: 'keyRefused', steps: { verify: 'failed' } });
    });

    it('leaves after a removal that took the key out, and stays after one that kept it', async () => {
      let ended: () => void = () => undefined;
      const connection = {
        ...installing(),
        control: { request: vi.fn(async () => {
          setTimeout(() => ended(), 0);
          return { runKey: '0123456789abcdef' };
        }) },
        onClose: (listener: () => void) => { ended = listener; return { dispose: () => undefined }; },
      } as unknown as RemoteConnection;
      const { hosts, id, store } = await refusedKeyHost({ connection: () => connection });
      await store.recordInstalledKey(id, { fingerprint: `SHA256:${'a'.repeat(43)}`, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`, file: '/home/dev/.ssh/authorized_keys' });
      expect(await hosts.removeServer(id, { removeKey: false, disableLinger: false })).toEqual({ ok: true, notices: [] });
      expect(cardNotices(hosts)).toEqual(['keyRefused']);
      expect(await hosts.removeServer(id, { removeKey: true, disableLinger: false })).toEqual({ ok: true, notices: [] });
      expect(store.sshHost(id)?.identityFile).toBeUndefined();
      expect(cardNotices(hosts)).toEqual([]);
    });

    it('stays through a reconnect that fails before signing in and one over a running master, which report nothing', async () => {
      const { hosts, id, connections, later, reconnect } = await refusedKeyHost();
      later.push(() => {
        throw new Error('getaddrinfo ENOTFOUND prod-1');
      });
      await reconnect();
      expect(connections.attempt(id)?.step).toBe('failed');
      expect(cardNotices(hosts)).toEqual(['keyRefused']);
      await reconnect();
      expect(connections.attempt(id)?.step).toBe('connected');
      expect(cardNotices(hosts)).toEqual(['keyRefused']);
    });

    it('leaves with an attempt whose new sign-in met no password prompt', async () => {
      const { hosts, id, connections, later, reconnect } = await refusedKeyHost();
      later.push((hooks) => hooks.keyRefused?.(false));
      await reconnect();
      expect(connections.attempt(id)?.step).toBe('connected');
      expect(cardNotices(hosts)).toEqual([]);
    });

    it('is raised no more by an attempt that started before a setup succeeded, but is by a later one', async () => {
      const { hosts, id, connections, later, reconnect } = await refusedKeyHost({ connection: () => installing(), keySetup: keySetupOf(path.join(userData, 'ssh')) });
      let early: SshStartRequest['hooks'] | undefined;
      let release!: () => void;
      later.push((hooks) => new Promise<void>((resolve) => {
        early = hooks;
        release = resolve;
      }));
      const inFlight = reconnect();
      await vi.waitFor(() => expect(early).toBeDefined());
      expect(await hosts.setUpPasswordless(id)).toEqual({ ok: true });
      early!.keyRefused?.(true);
      expect(cardNotices(hosts)).toEqual([]);
      release();
      await inFlight;
      later.push((hooks) => hooks.keyRefused?.(true));
      await reconnect();
      expect(connections.attempt(id)?.step).toBe('connected');
      expect(cardNotices(hosts)).toEqual(['keyRefused']);
    });

    it('raised again, starts without the setup run that ended before it, so the notice offers its setup afresh', async () => {
      const { overlay, snapshots } = fakeOverlay('connect');
      const { hosts, id, later, reconnect } = await refusedKeyHost({ overlay: () => overlay, connection: () => installing(), keySetup: keySetupOf(path.join(userData, 'ssh')) });
      expect(await hosts.setUpPasswordless(id)).toEqual({ ok: true });
      expect(hosts.operations(id).passwordless).toMatchObject({ notice: 'keyRefused', result: { ok: true } });
      later.push((hooks) => hooks.keyRefused?.(true));
      await reconnect();
      expect(cardNotices(hosts)).toEqual(['keyRefused']);
      expect(hosts.operations(id)).not.toHaveProperty('passwordless');
      expect(snapshots.at(-1)).not.toHaveProperty('passwordless');
    });

    it('leaves after a setup that succeeded while a removal stage held the host\'s attempt', async () => {
      const { hosts, id, connections } = await refusedKeyHost({ connection: () => installing(), keySetup: keySetupOf(path.join(userData, 'ssh')) });
      let release!: () => void;
      const stage = connections.withPrompts(id, () => new Promise<void>((resolve) => (release = resolve)));
      expect(await hosts.setUpPasswordless(id)).toEqual({ ok: true });
      release();
      await stage;
      expect(connections.attempt(id)?.step).toBe('connected');
      expect(cardNotices(hosts)).toEqual([]);
    });

    it('goes with Forget host', async () => {
      const { hosts, id, connections, store } = await refusedKeyHost();
      await hosts.forget(id);
      expect(connections.notices(id)).toEqual([]);
      expect(hosts.cards()).toEqual([]);
      // a late verdict for the forgotten host shows nowhere
      hosts.keyRefused(id, true, connections.attemptsStarted() + 1);
      expect(store.host(id)).toBeUndefined();
      expect(hosts.cards()).toEqual([]);
    });
  });

  describe('moving off the shared key', () => {
    const SHARED_ENTRY = `ssh-ed25519 ${blobOf('S')}`;
    const FILE = '/home/dev/.ssh/authorized_keys';
    const sharedFile = (): string => path.join(userData, 'ssh', 'id_ed25519');
    // a record an app before per-host keys set up: ssh signs in with the shared key, and its flat fields name the shared line
    const legacy = (alias: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({
      kind: 'ssh', destination: { kind: 'alias', alias }, name: alias, platform: { os: 'linux' }, recentFolders: [], settings: {},
      identityFile: sharedFile(), installedKeyFingerprint: `SHA256:${'a'.repeat(43)}`, installedKeyEntry: SHARED_ENTRY, installedKeyFile: FILE, ...fields,
    });
    const writeHosts = (hosts: Record<string, Record<string, unknown>>): void => {
      fs.writeFileSync(path.join(userData, 'remote-hosts.json'), JSON.stringify({ version: 1, authorities: {}, hosts }));
    };
    const writeSharedPair = (): void => {
      fs.mkdirSync(path.join(userData, 'ssh'), { recursive: true });
      fs.writeFileSync(sharedFile(), 'private');
      fs.writeFileSync(`${sharedFile()}.pub`, `${SHARED_ENTRY} damocles@laptop\n`);
    };
    // a daemon that installs and removes keys; removed names what each removal answered
    function keyDaemon(features: readonly string[] = ['ssh.installAuthorizedKey', 'ssh.removeAuthorizedKey'], removed: (entry: string) => unknown = () => ({ result: 'removed', path: FILE })) {
      const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
      const connection = {
        features,
        control: { request: vi.fn(async (method: string, params: { readonly entry?: string }) => {
          calls.push({ method, params });
          return method === 'ssh.removeAuthorizedKey' ? removed(params.entry!) : { result: 'installed', path: FILE };
        }) },
        onClose: () => ({ dispose: () => undefined }),
        onLost: () => ({ dispose: () => undefined }),
        devices: () => [],
      } as unknown as RemoteConnection;
      return { connection, calls };
    }
    const noticesOf = (hosts: RemoteHosts, id: string): string[] => hosts.cards().find((card) => card.hostId === id)!.notices.map((notice) => notice.code);

    it('shows on a record whose ssh signs in with the shared key, connected or not, and on no other', async () => {
      writeHosts({ a: legacy('prod-a'), b: legacy('prod-b', { identityFile: path.join(userData, 'ssh', 'id_ed25519-b') }), c: legacy('prod-c', { identityFile: undefined }) });
      const { hosts } = await setup();
      expect(noticesOf(hosts, 'a')).toEqual(['sharedKey']);
      expect(noticesOf(hosts, 'b')).toEqual([]);
      expect(noticesOf(hosts, 'c')).toEqual([]);
    });

    it('runs the four steps from the notice, removes the shared line once the new key signed in, and leaves only after the run', async () => {
      writeHosts({ a: legacy('prod-a') });
      const { overlay, snapshots } = fakeOverlay('connect');
      const daemon = keyDaemon();
      let noticesWhileRemoving: string[] = [];
      vi.mocked(daemon.connection.control.request).mockImplementation((async (method: string, params: { readonly entry?: string }) => {
        daemon.calls.push({ method, params });
        if (method !== 'ssh.removeAuthorizedKey') return { result: 'installed', path: FILE };
        noticesWhileRemoving = noticesOf(hosts, 'a');
        return { result: 'removed', path: FILE };
      }) as never);
      const { hosts, store } = await setup({ overlay: () => overlay, connection: () => daemon.connection, keySetup: keySetupOf(path.join(userData, 'ssh')) });
      const result = await hosts.setUpPasswordless('a');
      expect(result).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'removed' }] });
      expect(daemon.calls.map((call) => call.method)).toEqual(['ssh.installAuthorizedKey', 'ssh.removeAuthorizedKey']);
      expect(daemon.calls[1]!.params).toEqual({ entry: `${SHARED_ENTRY} damocles@laptop` });
      expect(snapshots[0]!.passwordless).toEqual({ steps: { generate: 'pending', install: 'pending', verify: 'pending' }, notice: 'sharedKey', remove: { key: 'shared', state: 'pending' } });
      expect(snapshots.map((snapshot) => snapshot.passwordless?.remove?.state)).toContain('running');
      expect(hosts.operations('a').passwordless).toMatchObject({ notice: 'sharedKey', remove: { key: 'shared', state: 'done' }, result });
      // ssh had the new key before the line went, and the notice held the run until it ended
      expect(noticesWhileRemoving).toEqual(['sharedKey']);
      expect(store.sshHost('a')).toMatchObject({ identityFile: path.join(userData, 'ssh', 'id_ed25519-a') });
      expect(store.sshHost('a')).not.toHaveProperty('sharedInstalledKey');
      expect(noticesOf(hosts, 'a')).toEqual([]);
      expect(hosts.setupReport('a')).toMatchObject({ remove: { key: 'shared', state: 'done' }, result: { ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'removed' }] } });
    });

    it('keeps the shared slot and says so when the daemon could not remove the line, or is too old to', async () => {
      writeHosts({ a: legacy('prod-a'), b: legacy('prod-b') });
      const failing = keyDaemon(undefined, () => ({ result: 'failed', code: 'writeFailed', path: FILE, reason: 'EACCES: permission denied' }));
      const older = keyDaemon(['ssh.installAuthorizedKey']);
      const { overlay } = fakeOverlay('connect');
      const { hosts, store } = await setup({ overlay: () => overlay, connection: (authority) => (authority.endsWith('a') ? failing.connection : older.connection), keySetup: keySetupOf(path.join(userData, 'ssh')) });
      expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'kept', code: 'writeFailed', reason: 'EACCES: permission denied' }] });
      expect(hosts.operations('a').passwordless?.remove).toEqual({ key: 'shared', state: 'unfinished' });
      expect(await hosts.setUpPasswordless('b')).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'kept', code: 'unsupported' }] });
      expect(older.calls.map((call) => call.method)).toEqual(['ssh.installAuthorizedKey']);
      for (const id of ['a', 'b']) expect(store.sshHost(id)).toMatchObject({ sharedInstalledKey: { entry: SHARED_ENTRY }, identityFile: path.join(userData, 'ssh', `id_ed25519-${id}`) });
    });

    it('removes nothing and keeps the notice when the check fails', async () => {
      writeHosts({ a: legacy('prod-a') });
      const base = keySetupOf(path.join(userData, 'ssh'));
      const keySetup: RemoteHostsDeps['keySetup'] = { ...base, run: (async (spec, options) => (spec.file === '/usr/bin/ssh' ? { exit: { code: 255, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from('Permission denied (publickey).') } : base.run(spec, options))) as RemoteHostsDeps['keySetup']['run'] };
      const daemon = keyDaemon();
      const { overlay } = fakeOverlay('connect');
      const { hosts, store } = await setup({ overlay: () => overlay, connection: () => daemon.connection, keySetup });
      expect(await hosts.setUpPasswordless('a')).toMatchObject({ ok: false, step: 'verify' });
      expect(daemon.calls.map((call) => call.method)).toEqual(['ssh.installAuthorizedKey']);
      expect(hosts.operations('a').passwordless).toMatchObject({ notice: 'sharedKey', remove: { key: 'shared', state: 'pending' } });
      expect(store.sshHost('a')).toMatchObject({ identityFile: sharedFile(), sharedInstalledKey: { entry: SHARED_ENTRY } });
      expect(noticesOf(hosts, 'a')).toEqual(['sharedKey']);
    });

    it('lists in the removal\'s facts the other records still signing in with the shared key, only while this one holds its line', async () => {
      const others = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`o${String(index).padStart(2, '0')}`, legacy(`other-${String(index).padStart(2, '0')}`, { installedKeyEntry: undefined })]));
      writeHosts({ a: legacy('prod-a'), own: legacy('prod-own', { identityFile: path.join(userData, 'ssh', 'id_ed25519-own') }), none: legacy('prod-none', { installedKeyEntry: undefined }), ...others });
      const { hosts } = await setup({ connection: () => removableConnection() });
      const info = await hosts.removalInfo('a');
      expect(info.sharedKeyHosts).toEqual(Array.from({ length: 32 }, (_, index) => `other-${String(index).padStart(2, '0')}`));
      expect(info.sharedKeyHosts).toHaveLength(32);
      // prod-none signs in with it too
      expect(info.sharedKeyHostCount).toBe(34);
      expect(await hosts.removalInfo('none')).toMatchObject({ sharedKeyHosts: [], sharedKeyHostCount: 0 });
    });

    it('leaves the shared key when a host that never used it is set up, removed or forgotten, since the records of another profile may sign in with it', async () => {
      writeHosts({ a: legacy('prod-a', { identityFile: undefined, installedKeyEntry: undefined }) });
      writeSharedPair();
      const daemon = keyDaemon();
      let connection = daemon.connection;
      const { hosts } = await setup({ connection: () => connection, keySetup: keySetupOf(path.join(userData, 'ssh')) });
      expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true });
      expect(fs.existsSync(sharedFile())).toBe(true);
      connection = removableConnection();
      expect(await hosts.removeServer('a', { removeKey: true, disableLinger: false })).toEqual({ ok: true, notices: [] });
      expect(fs.existsSync(sharedFile())).toBe(true);
      await hosts.forget('a');
      expect([fs.existsSync(sharedFile()), fs.existsSync(`${sharedFile()}.pub`)]).toEqual([true, true]);
    });

    it('deletes the shared key pair once the last record signing in with it moved off, and not before', async () => {
      writeHosts({ a: legacy('prod-a'), b: legacy('prod-b') });
      writeSharedPair();
      const daemon = keyDaemon(undefined, () => ({ result: 'absent', path: FILE }));
      const { hosts } = await setup({ connection: () => daemon.connection, keySetup: keySetupOf(path.join(userData, 'ssh')) });
      await hosts.setUpPasswordless('a');
      expect(fs.existsSync(sharedFile())).toBe(true);
      await hosts.setUpPasswordless('b');
      expect([fs.existsSync(sharedFile()), fs.existsSync(`${sharedFile()}.pub`)]).toEqual([false, false]);
      expect(fs.existsSync(path.join(userData, 'ssh', 'id_ed25519-b'))).toBe(true);
    });

    it('deletes the shared key pair once Forget host or a removal took the last record off it', async () => {
      writeHosts({ a: legacy('prod-a'), b: legacy('prod-b') });
      writeSharedPair();
      const { hosts } = await setup({ connection: () => removableConnection() });
      await hosts.forget('a');
      expect(fs.existsSync(sharedFile())).toBe(true);
      expect(await hosts.removeServer('b', { removeKey: true, disableLinger: false })).toEqual({ ok: true, notices: [] });
      expect([fs.existsSync(sharedFile()), fs.existsSync(`${sharedFile()}.pub`)]).toEqual([false, false]);
      writeSharedPair();
      writeHosts({ c: legacy('prod-c') });
      const again = await setup();
      await again.hosts.forget('c');
      expect(fs.existsSync(sharedFile())).toBe(false);
    });

    it('removes the shared line of a record that never recorded it, from the shared public key, and keeps it as a slot the next check marks when it stays', async () => {
      writeHosts({ a: legacy('prod-a', { installedKeyEntry: undefined }), b: legacy('prod-b', { installedKeyEntry: undefined }) });
      writeSharedPair();
      const removing = keyDaemon();
      const failing = keyDaemon(undefined, () => ({ result: 'failed', code: 'writeFailed', path: FILE, reason: 'EACCES: permission denied' }));
      const { hosts, store } = await setup({ connection: (authority) => (authority.endsWith('+a') ? removing.connection : failing.connection), keySetup: keySetupOf(path.join(userData, 'ssh')) });
      expect(hosts.operations('a')).not.toHaveProperty('passwordless');
      expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'removed' }] });
      expect(removing.calls[1]!.params).toEqual({ entry: `${SHARED_ENTRY} damocles@laptop` });
      expect(store.sshHost('a')).not.toHaveProperty('sharedInstalledKey');
      expect(await hosts.setUpPasswordless('b')).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'kept', code: 'writeFailed', reason: 'EACCES: permission denied' }] });
      expect(store.sshHost('b')).toMatchObject({ sharedInstalledKey: { entry: SHARED_ENTRY, file: FILE } });
      // no record signs in with the shared pair now, so it went, and the line b kept trusts a key this computer no longer has
      expect(fs.existsSync(sharedFile())).toBe(false);
      await hosts.checkKeyFiles();
      expect(store.sshHost('b')!.revokePending).toBe(true);
    });

    it('leaves a record on the shared key when its line could not be recorded, so trying the setup again finishes it', async () => {
      writeHosts({ a: legacy('prod-a', { installedKeyEntry: undefined }) });
      writeSharedPair();
      const daemon = keyDaemon();
      const { hosts, store } = await setup({ connection: () => daemon.connection, keySetup: keySetupOf(path.join(userData, 'ssh')) });
      vi.spyOn(store, 'recordSharedInstalledKey').mockRejectedValueOnce(new Error('EPERM: operation not permitted'));
      expect(await hosts.setUpPasswordless('a')).toEqual({ ok: false, step: 'install', code: 'recordFailed', params: { path: FILE, reason: 'EPERM: operation not permitted' } });
      expect(store.sshHost('a')).toMatchObject({ identityFile: sharedFile() });
      expect(noticesOf(hosts, 'a')).toEqual(['sharedKey']);
      expect(fs.existsSync(sharedFile())).toBe(true);
      expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'removed' }] });
      expect(daemon.calls.filter((call) => call.method === 'ssh.removeAuthorizedKey').map((call) => call.params)).toEqual([{ entry: `${SHARED_ENTRY} damocles@laptop` }]);
      expect(store.sshHost('a')).toMatchObject({ identityFile: path.join(userData, 'ssh', 'id_ed25519-a') });
      expect(fs.existsSync(sharedFile())).toBe(false);
    });

    it('deletes at launch the shared key a crash left after its record moved off it, so the line is marked and the next connect removes it', async () => {
      const moved = legacy('prod-a', { identityFile: path.join(userData, 'ssh', 'id_ed25519-a') });
      writeHosts({ a: moved, b: legacy('prod-b') });
      writeSharedPair();
      fs.writeFileSync(path.join(userData, 'ssh', 'id_ed25519-a'), 'private');
      const daemon = keyDaemon();
      const started = (): ReturnType<typeof setup> => setup({ connection: () => daemon.connection, keySetup: keySetupOf(path.join(userData, 'ssh')) });
      // b still signs in with it
      const both = await started();
      await both.hosts.checkKeyFilesAtLaunch();
      expect(fs.existsSync(sharedFile())).toBe(true);
      expect(both.store.sshHost('a')!.revokePending).toBeUndefined();
      writeHosts({ a: moved });
      const { hosts, store } = await started();
      await hosts.checkKeyFilesAtLaunch();
      expect([fs.existsSync(sharedFile()), fs.existsSync(`${sharedFile()}.pub`)]).toEqual([false, false]);
      expect(store.sshHost('a')).toMatchObject({ revokePending: true, sharedInstalledKey: { entry: SHARED_ENTRY, file: FILE } });
      await hosts.attached('a');
      expect(daemon.calls.map((call) => call.params)).toEqual([{ entry: `${SHARED_ENTRY} damocles@laptop` }]);
      expect(store.sshHost('a')).not.toHaveProperty('sharedInstalledKey');
      expect(store.sshHost('a')!.revokePending).toBeUndefined();
    });

    it('leaves the shared key at launch when no record names its line, since the records of another profile may sign in with it', async () => {
      writeHosts({ a: legacy('prod-a', { identityFile: undefined, installedKeyEntry: undefined }) });
      writeSharedPair();
      const { hosts } = await setup();
      await hosts.checkKeyFilesAtLaunch();
      expect(fs.existsSync(sharedFile())).toBe(true);
    });

    it('names no unrecorded shared line from a public key its private key does not give, or whose comment is not Damocles\'', async () => {
      writeHosts({ a: legacy('prod-a', { installedKeyEntry: undefined }) });
      writeSharedPair();
      const base = keySetupOf(path.join(userData, 'ssh'));
      let derived = `ssh-ed25519 ${blobOf('Q')}`;
      const keySetup: RemoteHostsDeps['keySetup'] = { ...base, run: (async (spec, options) => (spec.args.includes('-y') && spec.args.includes(sharedFile()) ? { exit: { code: 0, signal: null }, stdout: Buffer.from(`${derived}\n`), stderr: Buffer.alloc(0) } : base.run(spec, options))) as RemoteHostsDeps['keySetup']['run'] };
      const daemon = keyDaemon();
      const { hosts, store } = await setup({ connection: () => daemon.connection, keySetup });
      expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true });
      expect(daemon.calls.map((call) => call.method)).toEqual(['ssh.installAuthorizedKey']);
      expect(store.sshHost('a')).not.toHaveProperty('sharedInstalledKey');
      // the pair agrees, but the public key's comment is not Damocles'
      writeHosts({ b: legacy('prod-b', { installedKeyEntry: undefined }) });
      writeSharedPair();
      fs.writeFileSync(`${sharedFile()}.pub`, `${SHARED_ENTRY} alice@laptop\n`);
      derived = SHARED_ENTRY;
      const again = await setup({ connection: () => daemon.connection, keySetup });
      expect(await again.hosts.setUpPasswordless('b')).toEqual({ ok: true });
      expect(daemon.calls.filter((call) => call.method === 'ssh.removeAuthorizedKey')).toEqual([]);
    });

    it('logs a deletion only for a shared key file there was', async () => {
      writeHosts({ a: legacy('prod-a', { identityFile: undefined }) });
      const lines: string[] = [];
      const keySetup = { ...keySetupOf(path.join(userData, 'ssh')), log: (line: string) => lines.push(line) };
      const { hosts } = await setup({ keySetup, log: (line) => lines.push(line) });
      await hosts.forget('a');
      expect(lines.filter((line) => line.includes('shared key'))).toEqual([]);
      writeSharedPair();
      fs.rmSync(`${sharedFile()}.pub`);
      writeHosts({ b: legacy('prod-b', { identityFile: undefined }) });
      const again = await setup({ keySetup, log: (line) => lines.push(line) });
      await again.hosts.forget('b');
      expect(lines.filter((line) => line.includes('shared key'))).toEqual([`[ssh] deleted ${sharedFile()} of the shared key, which no host record signs in with any more`]);
    });

    it.runIf(process.platform === 'win32')('keeps the shared key while a record names it in another letter case', async () => {
      writeHosts({ a: legacy('prod-a'), b: legacy('prod-b', { identityFile: sharedFile().toUpperCase() }) });
      writeSharedPair();
      const { hosts } = await setup();
      await hosts.forget('a');
      expect(fs.existsSync(sharedFile())).toBe(true);
    });
  });

  describe('orphaned key lines (D20, D23)', () => {
    const FILE = '/home/dev/.ssh/authorized_keys';
    const keys = (): string => path.join(userData, 'ssh');
    const own = (id: string): string => path.join(keys(), `id_ed25519-${id}`);
    const shared = (): string => path.join(keys(), 'id_ed25519');
    const slot = (letter: string) => ({ fingerprint: `SHA256:${letter.toLowerCase().repeat(43)}`, entry: `ssh-ed25519 ${blobOf(letter)}`, file: FILE });
    const record = (alias: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'ssh', destination: { kind: 'address', host: `${alias}.lan`, user: 'dev', options: [] }, name: alias, platform: { os: 'linux' }, recentFolders: [], settings: {}, ...fields });
    const writeHosts = (hosts: Record<string, Record<string, unknown>>): void => {
      fs.writeFileSync(path.join(userData, 'remote-hosts.json'), JSON.stringify({ version: 1, authorities: {}, hosts }));
    };
    const writeKey = (file: string): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'private');
      fs.writeFileSync(`${file}.pub`, `ssh-ed25519 ${blobOf('Z')} damocles@laptop\n`);
    };
    const noticesOf = (hosts: RemoteHosts, id: string) => hosts.cards().find((card) => card.hostId === id)!.notices.filter((notice) => notice.code === 'oldKeyTrusted' || notice.code === 'oldKeyRemoved');
    // A daemon that installs keys and answers each removal as removed says; calls lists every request in order.
    function keyDaemon(removed: (entry: string) => unknown = () => ({ result: 'removed', path: FILE }), features: readonly string[] = ['ssh.installAuthorizedKey', 'ssh.removeAuthorizedKey']) {
      const calls: Array<{ readonly method: string; readonly params: { readonly entry?: string } }> = [];
      const connection = {
        features,
        facts: { homedir: '/home/dev' },
        control: { request: vi.fn(async (method: string, params: { readonly entry?: string }) => {
          calls.push({ method, params });
          return method === 'ssh.removeAuthorizedKey' ? removed(params.entry!) : { result: 'installed', path: FILE };
        }) },
        onClose: () => ({ dispose: () => undefined }),
        onLost: () => ({ dispose: () => undefined }),
        devices: () => [],
      } as unknown as RemoteConnection;
      return { connection, calls };
    }

    it('marks a record whose own or shared key is gone, or that holds a line given up, retires the gone own key and drops the missing identity file', async () => {
      writeKey(own('retired'));
      writeKey(own('fine'));
      writeHosts({
        own: record('own', { identityFile: own('own'), installedKey: slot('A') }),
        shared: record('shared', { identityFile: shared(), sharedInstalledKey: slot('S') }),
        // a setup that could not remove the old line left it
        retired: record('retired', { identityFile: own('retired'), installedKey: slot('B'), retiredKeys: [slot('P')] }),
        fine: record('fine', { identityFile: own('fine'), installedKey: slot('F') }),
        // a key of the user's own is not Damocles' to judge, nor a record with no line Damocles installed
        user: record('user', { identityFile: path.join(userData, 'mine', 'id_rsa') }),
        bare: record('bare', { identityFile: own('bare') }),
      });
      const { hosts, store } = await setup();
      await hosts.checkKeyFiles();
      expect(['own', 'shared', 'retired', 'fine', 'user', 'bare'].map((id) => store.sshHost(id)!.revokePending === true)).toEqual([true, true, true, false, false, false]);
      expect(store.sshHost('own')!.identityFile).toBeUndefined();
      expect(store.sshHost('shared')!.identityFile).toBeUndefined();
      expect(store.sshHost('own')).toMatchObject({ retiredKeys: [slot('A')] });
      expect(store.sshHost('own')).not.toHaveProperty('installedKey');
      expect(store.sshHost('retired')).toMatchObject({ identityFile: own('retired'), installedKey: slot('B'), retiredKeys: [slot('P')] });
      expect(store.sshHost('user')!.identityFile).toBe(path.join(userData, 'mine', 'id_rsa'));
      // ssh would offer a missing Damocles key file, so it goes even with no line to revoke
      expect(store.sshHost('bare')!.identityFile).toBeUndefined();
      expect(noticesOf(hosts, 'own')).toEqual([{ code: 'oldKeyTrusted', params: {} }]);
      expect(noticesOf(hosts, 'fine')).toEqual([]);
      expect(hosts.cards().find((card) => card.hostId === 'own')!.passwordless).toBe(false);
      expect(hosts.shellHosts().filter((host) => host.revokePending).map((host) => host.hostId).sort()).toEqual(['own', 'retired', 'shared']);
      // a key file that comes back clears nothing: only the line's removal does
      writeKey(own('own'));
      await hosts.checkKeyFiles();
      expect(store.sshHost('own')).toMatchObject({ revokePending: true, retiredKeys: [slot('A')] });
      expect(store.sshHost('own')).not.toHaveProperty('installedKey');
    });

    it('marks, on the next check, a record whose key file another process moved away', async () => {
      writeKey(own('a'));
      writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('A') }) });
      const { hosts, store } = await setup();
      await hosts.checkKeyFiles();
      expect(store.sshHost('a')!.revokePending).toBeUndefined();
      fs.mkdirSync(path.join(userData, 'quarantine'));
      fs.renameSync(own('a'), path.join(userData, 'quarantine', 'id_ed25519-a'));
      await hosts.checkKeyFiles();
      expect(store.sshHost('a')).toMatchObject({ revokePending: true, retiredKeys: [slot('A')] });
      expect([store.sshHost('a')!.identityFile, store.sshHost('a')!.installedKey]).toEqual([undefined, undefined]);
    });

    it('removes every line the marked record holds once its daemon attaches, then shows oldKeyRemoved and logs it', async () => {
      writeKey(own('a'));
      writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('B'), retiredKeys: [slot('P'), slot('Q')], sharedInstalledKey: slot('S'), revokePending: true }) });
      const daemon = keyDaemon();
      const lines: string[] = [];
      const { hosts, store } = await setup({ connection: () => daemon.connection, log: (line) => lines.push(line), keySetup: { ...keySetupOf(keys()), log: (line) => lines.push(line) } });
      // the check before the connect gives the shared key up too on the record marked for its own ones
      await hosts.checkKeyFiles();
      expect(store.sshHost('a')).toMatchObject({ revokePending: true, sharedInstalledKey: { ...slot('S'), givenUp: true } });
      await hosts.attached('a');
      // the key in use stays; the shared key and the own keys given up go, oldest first
      expect(daemon.calls.map((call) => call.params.entry)).toEqual(['S', 'P', 'Q'].map((letter) => `${slot(letter).entry} damocles@laptop`));
      expect(store.sshHost('a')).toMatchObject({ installedKey: slot('B'), identityFile: own('a') });
      expect([store.sshHost('a')!.revokePending, store.sshHost('a')!.retiredKeys, store.sshHost('a')!.sharedInstalledKey]).toEqual([undefined, undefined, undefined]);
      expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyRemoved', params: { file: FILE } }]);
      expect(hosts.oldKeyLog('a').join('\n')).toContain(`removed the own key line in ${FILE}`);
      // a record with no mark sends nothing
      await hosts.attached('a');
      expect(daemon.calls).toHaveLength(3);
    });

    it('keeps oldKeyRemoved until a Connect dialog that opened after it closes, and drops it once a setup succeeds', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('A')], revokePending: true }) });
      const daemon = keyDaemon();
      let close: (() => void) | undefined;
      const overlay = {
        request: () => new Promise<{ kind: 'dismissed' }>((resolve) => (close = () => resolve({ kind: 'dismissed' }))),
        send: () => undefined,
        isOpen: () => false,
      };
      const { hosts } = await setup({ connection: () => daemon.connection, overlay: () => overlay, keySetup: keySetupOf(keys()) });
      const shut = async (open: Promise<unknown>): Promise<void> => {
        await vi.waitFor(() => expect(close).toBeDefined());
        close!();
        close = undefined;
        await open;
      };
      // removed while a dialog shows: that dialog closing keeps it for the next one
      const during = hosts.openConnect();
      await vi.waitFor(() => expect(close).toBeDefined());
      await hosts.attached('a');
      await shut(during);
      expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyRemoved', params: { file: FILE } }]);
      await shut(hosts.openConnect());
      expect(noticesOf(hosts, 'a')).toEqual([]);
      writeHosts({ b: record('b', { retiredKeys: [slot('B')], revokePending: true }) });
      const again = await setup({ connection: () => daemon.connection, keySetup: keySetupOf(keys()) });
      await again.hosts.attached('b');
      expect(noticesOf(again.hosts, 'b').map((notice) => notice.code)).toEqual(['oldKeyRemoved']);
      expect(await again.hosts.setUpPasswordless('b')).toEqual({ ok: true });
      expect(noticesOf(again.hosts, 'b')).toEqual([]);
    });

    it('keeps the mark when a removal fails, shows the cause, with a command for another account\'s file alone, and retries on Try again and the next connect', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('A')], revokePending: true }) });
      let answer: unknown = { result: 'failed', code: 'ownership', path: FILE };
      const daemon = keyDaemon(() => answer);
      const lines: string[] = [];
      const { hosts, store } = await setup({ connection: () => daemon.connection, log: (line) => lines.push(line), keySetup: { ...keySetupOf(keys()), log: (line) => lines.push(line) } });
      await hosts.attached('a');
      expect(store.sshHost('a')).toMatchObject({ revokePending: true, retiredKeys: [slot('A')] });
      expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyTrusted', params: { failure: 'ownership', file: FILE, command: `sudo chown dev '${FILE}'` } }]);
      expect(lines.some((line) => line.includes('ownership'))).toBe(true);
      expect(hosts.oldKeyLog('a').join('\n')).toContain('ownership');
      answer = { result: 'failed', code: 'writeFailed', path: FILE, reason: 'EACCES: permission denied' };
      expect(await hosts.retryOldKey('a')).toEqual({ ok: false, code: 'writeFailed', params: { file: FILE, reason: 'EACCES: permission denied' } });
      expect(noticesOf(hosts, 'a')[0]!.params).toEqual({ failure: 'writeFailed', file: FILE, reason: 'EACCES: permission denied' });
      answer = { result: 'failed', code: 'aclFailed', path: FILE, reason: 'icacls exited 5' };
      await hosts.attached('a');
      expect(noticesOf(hosts, 'a')[0]!.params).toEqual({ failure: 'aclFailed', file: FILE, reason: 'icacls exited 5' });
      answer = { result: 'absent', path: FILE };
      expect(await hosts.retryOldKey('a')).toEqual({ ok: true, file: FILE });
      expect(store.sshHost('a')!.revokePending).toBeUndefined();
      expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyRemoved', params: { file: FILE } }]);
      expect(daemon.calls).toHaveLength(4);
    });

    it('says an older server cannot remove keys, sends nothing, and keeps the mark', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('A')], revokePending: true }) });
      const daemon = keyDaemon(undefined, ['ssh.installAuthorizedKey']);
      const { hosts, store } = await setup({ connection: () => daemon.connection });
      await hosts.attached('a');
      expect(daemon.calls).toEqual([]);
      expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyTrusted', params: { failure: 'unsupported', file: FILE } }]);
      expect(store.sshHost('a')!.revokePending).toBe(true);
      // Try again while the host is offline names that
      const offline = await setup({ connection: () => undefined });
      expect(await offline.hosts.retryOldKey('a')).toMatchObject({ ok: false, code: 'notConnected' });
    });

    const removedEntries = (daemon: ReturnType<typeof keyDaemon>): Array<string | undefined> => daemon.calls.filter((call) => call.method === 'ssh.removeAuthorizedKey').map((call) => call.params.entry);

    it('removes a shared line whose key file came back once no record signs in with that key, and deletes the pair', async () => {
      writeKey(shared());
      writeHosts({
        a: record('a', { sharedInstalledKey: slot('S'), revokePending: true }),
        b: record('b', { sharedInstalledKey: slot('S'), revokePending: true }),
      });
      const daemon = keyDaemon();
      const { hosts, store } = await setup({ connection: () => daemon.connection });
      await hosts.attached('a');
      expect(removedEntries(daemon)).toEqual([`${slot('S').entry} damocles@laptop`]);
      expect(store.sshHost('a')).not.toHaveProperty('sharedInstalledKey');
      expect([store.sshHost('a')!.revokePending, store.sshHost('b')!.revokePending]).toEqual([undefined, true]);
      expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyRemoved', params: { file: FILE } }]);
      expect([fs.existsSync(shared()), fs.existsSync(`${shared()}.pub`)]).toEqual([false, false]);
      await hosts.attached('b');
      expect(removedEntries(daemon)).toHaveLength(2);
      expect(store.sshHost('b')!.revokePending).toBeUndefined();
    });

    it('removes the lines of keys given up, never the key in use or the shared key while a record here signs in with it', async () => {
      writeKey(own('a'));
      writeKey(shared());
      writeHosts({
        a: record('a', { installedKey: slot('A'), retiredKeys: [slot('P')], sharedInstalledKey: slot('S'), revokePending: true }),
        b: record('b', { retiredKeys: [slot('B')], revokePending: true }),
        c: record('c', { identityFile: shared(), sharedInstalledKey: slot('S') }),
      });
      const daemon = keyDaemon();
      const { hosts, store } = await setup({ connection: () => daemon.connection });
      await hosts.attached('a');
      expect(removedEntries(daemon)).toEqual([`${slot('P').entry} damocles@laptop`]);
      expect(store.sshHost('a')).toMatchObject({ installedKey: slot('A'), sharedInstalledKey: slot('S') });
      await hosts.attached('b');
      expect(removedEntries(daemon).slice(1)).toEqual([`${slot('B').entry} damocles@laptop`]);
      expect(fs.existsSync(shared())).toBe(true);
    });

    describe('a shared line given up, whose key file then comes back while a record still signs in with it', () => {
      async function comeBack(daemon: ReturnType<typeof keyDaemon>, overrides: Partial<RemoteHostsDeps> = {}) {
        writeKey(own('a'));
        writeKey(shared());
        writeHosts({
          a: record('a', { identityFile: own('a'), installedKey: slot('Z'), sharedInstalledKey: { ...slot('S'), givenUp: true }, revokePending: true }),
          c: record('c', { identityFile: shared(), sharedInstalledKey: slot('S') }),
        });
        const after = await setup({ connection: () => daemon.connection, state: () => 'connected', keySetup: keySetupOf(keys()), ...overrides });
        await after.hosts.checkKeyFilesAtLaunch();
        expect(after.store.sshHost('c')).toMatchObject({ identityFile: shared(), sharedInstalledKey: slot('S') });
        return after;
      }
      const sharedLine = `${slot('S').entry} damocles@laptop`;

      it('is given up on a host whose setup ran while the file was gone too, and goes on that host\'s next connect', async () => {
        writeHosts({ c: record('c', { identityFile: shared(), sharedInstalledKey: slot('S') }) });
        let refuse: (() => void) | undefined;
        const daemon = keyDaemon();
        const answer = vi.mocked(daemon.connection.control.request).getMockImplementation()!;
        vi.mocked(daemon.connection.control.request).mockImplementationOnce((() => new Promise((resolve) => (refuse = () => resolve({ result: 'failed', code: 'writeFailed', path: FILE })))) as never);
        const { hosts, store } = await setup({ connection: () => daemon.connection, state: () => 'connected', keySetup: keySetupOf(keys()) });
        const running = hosts.setUpPasswordless('c');
        await vi.waitFor(() => expect(refuse).toBeDefined());
        await hosts.checkKeyFiles();
        expect(store.sshHost('c')!.revokePending).toBeUndefined();
        refuse!();
        expect(await running).toMatchObject({ ok: false });
        vi.mocked(daemon.connection.control.request).mockImplementation(answer);
        writeKey(shared());
        await hosts.checkKeyFiles();
        expect(noticesOf(hosts, 'c')).toContainEqual({ code: 'oldKeyTrusted', params: {} });
        await hosts.attached('c');
        expect(removedEntries(daemon)).toContain(sharedLine);
        expect(store.sshHost('c')).not.toHaveProperty('sharedInstalledKey');
      });

      it('goes on the next connect, and only then the mark, while the record that signs in with that key keeps its line and the pair', async () => {
        const daemon = keyDaemon();
        const { hosts, store } = await comeBack(daemon);
        expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyTrusted', params: {} }]);
        await hosts.attached('a');
        expect(removedEntries(daemon)).toEqual([sharedLine]);
        expect(store.sshHost('a')).not.toHaveProperty('sharedInstalledKey');
        expect(store.sshHost('a')!.revokePending).toBeUndefined();
        expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyRemoved', params: { file: FILE } }]);
        await hosts.attached('c');
        expect(removedEntries(daemon)).toHaveLength(1);
        expect([store.sshHost('c')!.revokePending, fs.existsSync(shared())]).toEqual([undefined, true]);
      });

      it('goes in the batch whose setup failed, and one the host keeps keeps the mark', async () => {
        const noKeygen = { ...keySetupOf(keys()), resolveKeygen: async () => undefined };
        let answer: unknown = { result: 'failed', code: 'writeFailed', path: FILE, reason: 'EACCES' };
        const daemon = keyDaemon(() => answer);
        const { hosts, store } = await comeBack(daemon, { keySetup: noKeygen });
        expect((await hosts.replaceKeys(['a'])).rows[0]!.failure).toMatchObject({ kind: 'setup', oldKey: { ok: false, code: 'writeFailed' } });
        expect(store.sshHost('a')).toMatchObject({ revokePending: true, sharedInstalledKey: slot('S') });
        answer = { result: 'removed', path: FILE };
        expect((await hosts.retryReplaceKey('a')).rows[0]!.failure).toMatchObject({ kind: 'setup', oldKey: { ok: true, file: FILE } });
        expect(removedEntries(daemon)).toEqual([sharedLine, sharedLine]);
        expect(store.sshHost('a')!.revokePending).toBeUndefined();
      });
    });

    it('judges no key file missing and removes nothing while Damocles\' home cannot be read', async () => {
      const folder = path.join(userData, 'gone', 'ssh');
      writeHosts({
        a: record('a', { identityFile: path.join(folder, 'id_ed25519-a'), installedKey: slot('A') }),
        b: record('b', { installedKey: slot('B'), retiredKeys: [slot('P')], revokePending: true }),
      });
      const daemon = keyDaemon();
      const lines: string[] = [];
      const { hosts, store } = await setup({ connection: () => daemon.connection, keySetup: keySetupOf(folder), log: (line) => lines.push(line) });
      await hosts.checkKeyFiles();
      expect(store.sshHost('a')).toMatchObject({ identityFile: path.join(folder, 'id_ed25519-a'), installedKey: slot('A') });
      expect(store.sshHost('a')!.revokePending).toBeUndefined();
      await hosts.attached('b');
      expect(daemon.calls).toEqual([]);
      expect(store.sshHost('b')).toMatchObject({ revokePending: true, installedKey: slot('B'), retiredKeys: [slot('P')] });
      expect(lines.some((line) => line.includes(path.join(userData, 'gone')))).toBe(true);
      // the card says why the old key stayed, and Try again answers the same
      expect(noticesOf(hosts, 'b')).toEqual([{ code: 'oldKeyTrusted', params: { failure: 'homeUnreadable', file: path.join(userData, 'gone') } }]);
      expect(await hosts.retryOldKey('b')).toEqual({ ok: false, code: 'homeUnreadable', params: { file: path.join(userData, 'gone') } });
    });

    it('logs a key file it may not read once, and judges it present', async () => {
      writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('A') }) });
      fs.mkdirSync(keys(), { recursive: true });
      const stat = fs.promises.stat;
      const spy = vi.spyOn(fs.promises, 'stat').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => (path.resolve(String(file)) === path.resolve(own('a')) ? Promise.reject(Object.assign(new Error(`EACCES: permission denied, stat '${String(file)}'`), { code: 'EACCES' })) : (stat as (...args: unknown[]) => Promise<fs.Stats>)(file, ...rest))) as typeof fs.promises.stat);
      try {
        const lines: string[] = [];
        const { hosts, store } = await setup({ log: (line) => lines.push(line) });
        await hosts.checkKeyFiles();
        await hosts.checkKeyFiles();
        expect(lines.filter((line) => line.includes('EACCES'))).toHaveLength(1);
        expect(store.sshHost('a')).toMatchObject({ identityFile: own('a') });
        expect(store.sshHost('a')!.revokePending).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });

    it('goes on to the next record when one record\'s mark cannot be written, and logs it', async () => {
      writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('A') }), b: record('b', { identityFile: own('b'), installedKey: slot('B') }) });
      fs.mkdirSync(keys(), { recursive: true });
      const lines: string[] = [];
      const { hosts, store } = await setup({ log: (line) => lines.push(line) });
      const write = store.recordKeyCheck.bind(store);
      vi.spyOn(store, 'recordKeyCheck').mockImplementation(async (hostId, ...rest) => {
        if (hostId === 'a') throw new Error('disk full');
        return write(hostId, ...rest);
      });
      await expect(hosts.checkKeyFiles()).resolves.toBeUndefined();
      expect(store.sshHost('b')!.revokePending).toBe(true);
      expect(lines.some((line) => line.includes('a') && line.includes('disk full'))).toBe(true);
    });

    describe('the key pair a setup uses', () => {
      const entryOf = (letter: string): string => `ssh-ed25519 ${blobOf(letter)}`;
      const entryHere = (id: string): string => fs.readFileSync(`${own(id)}.pub`, 'utf8').split(' ').slice(0, 2).join(' ');
      const dropPair = (id: string): void => {
        for (const file of [own(id), `${own(id)}.pub`]) fs.rmSync(file, { force: true });
      };
      // A daemon over the lines a host trusts: an install adds one and a removal takes it out, unless told to fail. lostReply
      // adds the line, then the connection closes before the answer.
      function hostTrusting(...letters: string[]) {
        const trusted = new Set(letters.map(entryOf));
        const installs: string[] = [];
        const removals: string[] = [];
        const told: { refuseInstall?: boolean; lostReply?: boolean; refuseRemoval?: boolean; firstRemovalWaits?: Promise<void>; file?: string } = {};
        const closed: Array<() => void> = [];
        const connection = {
          features: ['ssh.installAuthorizedKey', 'ssh.removeAuthorizedKey', 'control.shutdownForRemoval'],
          facts: { homedir: '/home/dev' },
          control: { request: vi.fn(async (method: string, params: { readonly entry?: string; readonly publicKey?: string }) => {
            const entry = (params.entry ?? params.publicKey ?? '').split(' ').slice(0, 2).join(' ');
            if (method === 'ssh.installAuthorizedKey') {
              installs.push(entry);
              if (told.refuseInstall) return { result: 'failed', code: 'writeFailed', path: FILE };
              const result = trusted.has(entry) ? 'present' : 'installed';
              trusted.add(entry);
              if (told.lostReply) {
                for (const listener of [...closed]) listener();
                throw new Error('the connection closed');
              }
              return { result, path: told.file ?? FILE };
            }
            if (method !== 'ssh.removeAuthorizedKey') {
              setTimeout(() => [...closed].forEach((listener) => listener()), 0);
              return { runKey: '0123456789abcdef' };
            }
            const waits = told.firstRemovalWaits;
            delete told.firstRemovalWaits;
            await waits;
            if (told.refuseRemoval) return { result: 'failed', code: 'writeFailed', path: FILE, reason: 'EACCES' };
            removals.push(entry);
            return { result: trusted.delete(entry) ? 'removed' : 'absent', path: FILE };
          }) },
          onClose: (listener: () => void) => {
            closed.push(listener);
            return { dispose: () => void closed.splice(closed.indexOf(listener), 1) };
          },
          onLost: () => ({ dispose: () => undefined }),
          devices: () => [],
        } as unknown as RemoteConnection;
        return { connection, trusted, installs, removals, told };
      }
      // keySetupOf, whose ssh -G, ssh-keygen -t or check of the key fails while told to, and whose ssh-keygen -y answers derive
      function toldKeySetup() {
        const told: { failQuery?: boolean; failKeygen?: boolean; failCheck?: boolean; derive?: string } = {};
        const base = keySetupOf(keys());
        const failed = (code: number, stderr: string) => ({ exit: { code, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr) });
        const run = vi.fn(async (spec: Parameters<typeof base.run>[0], options: Parameters<typeof base.run>[1]) => {
          if (told.failKeygen && spec.args.includes('-t')) return failed(1, 'Saving key failed');
          if (told.derive !== undefined && spec.args.includes('-y')) return failed(255, `Load key "${spec.args.at(-1)}": ${told.derive}\n`);
          if (told.failCheck && spec.file === '/usr/bin/ssh') return failed(255, 'Permission denied (publickey).');
          return base.run(spec, options);
        }) as unknown as RemoteHostsDeps['keySetup']['run'];
        const sshQuery: RemoteHostsDeps['keySetup']['sshQuery'] = async (...args) => (told.failQuery ? { code: 255, stdout: '', stderr: 'Bad configuration option' } : base.sshQuery(...args));
        return { told, keySetup: { ...base, run, sshQuery } };
      }
      const connectedTo = (host: ReturnType<typeof hostTrusting>, keySetup: RemoteHostsDeps['keySetup'], overrides: Partial<RemoteHostsDeps> = {}): Partial<RemoteHostsDeps> => ({ connection: () => host.connection, state: () => 'connected', keySetup, ...overrides });

      it('never installs a key given up again when its file comes back, on Try again neither: the host ends with the key ssh is given', async () => {
        writeKey(own('a'));
        writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('Z') }) });
        const host = hostTrusting('Z');
        const { told, keySetup } = toldKeySetup();
        const { hosts, store } = await setup(connectedTo(host, keySetup));
        dropPair('a');
        await hosts.checkKeyFiles();
        expect(store.sshHost('a')!.revokePending).toBe(true);
        writeKey(own('a'));
        // the first run fails before it makes a key, and the old line stays
        told.failQuery = true;
        host.told.refuseRemoval = true;
        expect((await hosts.replaceKeys(['a'])).rows[0]).toMatchObject({ state: 'failed', failure: { kind: 'setup', code: 'configUnreadable' } });
        told.failQuery = false;
        host.told.refuseRemoval = false;
        expect((await hosts.retryReplaceKey('a')).rows[0]).toMatchObject({ state: 'replaced' });
        expect(host.installs).not.toContain(entryOf('Z'));
        expect([...host.trusted]).toEqual([entryHere('a')]);
        expect(store.sshHost('a')).toMatchObject({ installedKey: { entry: entryHere('a') }, identityFile: own('a') });
      });

      it.each([['in the same launch', false], ['after a restart', true]] as const)('makes a new key for a file copied back after its line was removed, %s', async (_when, restart) => {
        writeKey(own('a'));
        writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('Z') }) });
        const host = hostTrusting('Z');
        const { told, keySetup } = toldKeySetup();
        let { hosts } = await setup(connectedTo(host, keySetup));
        dropPair('a');
        await hosts.checkKeyFiles();
        // a setup that failed gave the line up, then a connect removed it
        told.failKeygen = true;
        expect((await hosts.setUpPasswordless('a')).ok).toBe(false);
        told.failKeygen = false;
        await hosts.attached('a');
        expect([...host.trusted]).toEqual([]);
        if (restart) ({ hosts } = await setup(connectedTo(host, keySetup)));
        writeKey(own('a'));
        expect((await hosts.setUpPasswordless('a')).ok).toBe(true);
        expect(host.installs).not.toContain(entryOf('Z'));
        expect([...host.trusted]).toEqual([entryHere('a')]);
      });

      it('installs the same new key again after its check failed while the old line waits, and then removes the old line', async () => {
        writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('K') }) });
        fs.mkdirSync(keys(), { recursive: true });
        const host = hostTrusting('K');
        const { told, keySetup } = toldKeySetup();
        const { hosts, store } = await setup(connectedTo(host, keySetup));
        await hosts.checkKeyFiles();
        told.failCheck = true;
        host.told.refuseRemoval = true;
        expect((await hosts.replaceKeys(['a'])).rows[0]).toMatchObject({ state: 'failed', failure: { kind: 'setup' } });
        const made = entryHere('a');
        // the user's chmod on the host
        told.failCheck = false;
        host.told.refuseRemoval = false;
        expect((await hosts.retryReplaceKey('a')).rows[0]).toMatchObject({ state: 'replaced', file: FILE });
        expect(keygenRuns(keySetup)).toBe(1);
        expect(host.installs).toEqual([made, made]);
        expect([...host.trusted]).toEqual([made]);
        expect(store.sshHost('a')).toMatchObject({ installedKey: { entry: made, file: FILE }, identityFile: own('a') });
      });

      it('keeps the key a setup made while a removal of the old line outlasted the connect\'s bound', async () => {
        writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('K') }) });
        fs.mkdirSync(keys(), { recursive: true });
        const host = hostTrusting('K');
        let release!: () => void;
        host.told.firstRemovalWaits = new Promise<void>((resolve) => (release = resolve));
        const keySetup = keySetupOf(keys());
        const { hosts, store } = await setup(connectedTo(host, keySetup));
        await hosts.checkKeyFiles();
        const removal = hosts.retryOldKey('a');
        const made = hosts.setUpPasswordless('a');
        expect((await made).ok).toBe(true);
        release();
        await removal;
        const kept = entryHere('a');
        expect((await hosts.setUpPasswordless('a')).ok).toBe(true);
        expect(keygenRuns(keySetup)).toBe(1);
        expect(entryHere('a')).toBe(kept);
        expect([...host.trusted]).toEqual([kept]);
        expect(store.sshHost('a')).toMatchObject({ installedKey: { entry: kept }, identityFile: own('a') });
        expect(store.sshHost('a')!.revokePending).toBeUndefined();
      });

      it('removes the old line although the install of the new key failed', async () => {
        writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('K') }) });
        fs.mkdirSync(keys(), { recursive: true });
        const host = hostTrusting('K');
        host.told.refuseInstall = true;
        const { hosts, store } = await setup(connectedTo(host, keySetupOf(keys())));
        await hosts.checkKeyFiles();
        const { rows } = await hosts.replaceKeys(['a']);
        expect(rows[0]).toMatchObject({ state: 'failed', failure: { kind: 'setup', code: 'writeFailed', oldKey: { ok: true, file: FILE } } });
        expect(host.removals).toEqual([entryOf('K')]);
        expect([...host.trusted]).toEqual([]);
        expect(store.sshHost('a')!.revokePending).toBeUndefined();
        // the new key's line may be there whatever the host answered, so the record names it, and the next setup keeps the key
        expect(store.sshHost('a')).toMatchObject({ installedKey: { entry: entryHere('a') } });
        host.told.refuseInstall = false;
        expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true });
        expect([...host.trusted]).toEqual([entryHere('a')]);
        expect(new Set(host.installs).size).toBe(1);
      });

      it('deletes a copied-back pair once its line is removed, and a pair a setup made stays', async () => {
        writeHosts({ a: record('a', { retiredKeys: [slot('Z')], revokePending: true }) });
        writeKey(own('a'));
        writeKey(own('other'));
        writeKey(shared());
        const host = hostTrusting('Z');
        const { hosts } = await setup(connectedTo(host, keySetupOf(keys())));
        await hosts.attached('a');
        expect(fs.readdirSync(keys()).sort()).toEqual(['id_ed25519', 'id_ed25519-other', 'id_ed25519-other.pub', 'id_ed25519.pub']);
        // the same removal over a pair with another key
        expect((await hosts.setUpPasswordless('a')).ok).toBe(true);
        fs.writeFileSync(path.join(userData, 'remote-hosts.json'), fs.readFileSync(path.join(userData, 'remote-hosts.json'), 'utf8').replace('"installedKey"', `"revokePending": true, "retiredKeys": [${JSON.stringify(slot('Z'))}], "installedKey"`));
        const again = await setup(connectedTo(host, keySetupOf(keys())));
        const made = entryHere('a');
        await again.hosts.attached('a');
        expect(again.store.sshHost('a')).not.toHaveProperty('retiredKeys');
        expect(entryHere('a')).toBe(made);
        expect(fs.existsSync(own('a'))).toBe(true);
      });

      it('gives up no key while Damocles\' home cannot be read, and makes none at the bound of lines to remove', async () => {
        const folder = path.join(userData, 'gone', 'ssh');
        const identityFile = path.join(folder, 'id_ed25519-a');
        const full = [...'BCDEFGHJ'].map(slot);
        writeKey(own('b'));
        writeHosts({ a: record('a', { identityFile, installedKey: slot('K') }), b: record('b', { retiredKeys: full, revokePending: true }) });
        const host = hostTrusting('K');
        const away = keySetupOf(folder);
        const first = await setup(connectedTo(host, away));
        expect(await first.hosts.setUpPasswordless('a')).toEqual({ ok: false, step: 'generate', code: 'keygenFailed', params: {} });
        expect(first.store.sshHost('a')).toMatchObject({ identityFile, installedKey: slot('K') });
        const lines: string[] = [];
        const here = { ...keySetupOf(keys()), log: (line: string) => lines.push(line) };
        const second = await setup(connectedTo(host, here));
        expect(await second.hosts.setUpPasswordless('b')).toEqual({ ok: false, step: 'generate', code: 'oldKeysFull', params: {} });
        expect(second.store.sshHost('b')).toMatchObject({ retiredKeys: full });
        expect(lines.some((line) => line.includes('names 8 own keys whose lines wait for removal'))).toBe(true);
        expect([keygenRuns(away), keygenRuns(here), host.installs]).toEqual([0, 0, []]);
      });

      it('takes every line out with Remove Damocles server, forgets those alone, and deletes the pair of a removed key', async () => {
        writeKey(own('a'));
        writeHosts({ a: record('a', { identityFile: own('a'), installedKey: { fingerprint: slot('Z').fingerprint, entry: entryOf('Z') }, retiredKeys: [slot('P'), slot('Q')], sharedInstalledKey: slot('S'), revokePending: true }) });
        const host = hostTrusting('Z', 'P', 'Q', 'S');
        const stages: string[] = [];
        const answers = ['{"kind":"fail","code":"daemonRunning","params":{}}', '{"kind":"removed"}', '{"kind":"removed"}'];
        const runFixedStage = vi.fn(async (_hostId: string, script: string) => {
          stages.push(script);
          const line = answers.shift()!;
          return { code: line.includes('removed') ? 0 : 1, lines: [line] };
        });
        const { hosts, store } = await setup(connectedTo(host, keySetupOf(keys()), { runFixedStage }));
        expect(await hosts.removeServer('a', { removeKey: true, disableLinger: false })).toMatchObject({ ok: false, code: 'daemonRunning' });
        expect(stages[0]).toContain(`\nset -- '${entryOf('S')}' '${FILE}' '${entryOf('P')}' '${FILE}' '${entryOf('Q')}' '${FILE}' '${entryOf('Z')}' ''\n`);
        // the user connects and sets the key up afresh before Try again, whose script does not name the new key
        dropPair('a');
        await hosts.checkKeyFiles();
        expect((await hosts.setUpPasswordless('a')).ok).toBe(true);
        const made = entryHere('a');
        expect(await hosts.retryRemoval('a')).toEqual({ ok: true, notices: [] });
        expect(new Set(stages).size).toBe(1);
        expect(store.sshHost('a')).toMatchObject({ identityFile: own('a'), installedKey: { entry: made, file: FILE } });
        expect(entryHere('a')).toBe(made);
        expect(await hosts.removeServer('a', { removeKey: true, disableLinger: false })).toEqual({ ok: true, notices: [] });
        for (const gone of ['installedKey', 'retiredKeys', 'sharedInstalledKey', 'identityFile', 'revokePending']) expect(store.sshHost('a')).not.toHaveProperty(gone);
        expect([fs.existsSync(own('a')), fs.existsSync(`${own('a')}.pub`)]).toEqual([false, false]);
      });

      it('names a line the host added although its answer was lost: the next setup keeps that key, and a key file that goes gives the line up', async () => {
        const host = hostTrusting();
        host.told.lostReply = true;
        writeHosts({ a: record('a') });
        fs.mkdirSync(keys(), { recursive: true });
        const keySetup = keySetupOf(keys());
        const { hosts, store } = await setup(connectedTo(host, keySetup));
        expect(await hosts.setUpPasswordless('a')).toMatchObject({ ok: false, step: 'install', code: 'notConnected' });
        const made = entryHere('a');
        expect([...host.trusted]).toEqual([made]);
        expect(store.sshHost('a')).toMatchObject({ installedKey: { entry: made } });
        const saved = fs.readFileSync(path.join(userData, 'remote-hosts.json'), 'utf8');
        // the file it went into is known once a later install answers
        host.told.lostReply = false;
        expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true });
        expect([...host.trusted]).toEqual([made]);
        expect(store.sshHost('a')).toMatchObject({ installedKey: { entry: made, file: FILE } });
        // from the same crash, the key file goes: the line is marked, and the next connect removes it
        fs.writeFileSync(path.join(userData, 'remote-hosts.json'), saved);
        dropPair('a');
        const again = await setup(connectedTo(host, keySetup));
        await again.hosts.checkKeyFiles();
        expect(again.store.sshHost('a')!.revokePending).toBe(true);
        await again.hosts.attached('a');
        expect([...host.trusted]).toEqual([]);
        expect(again.store.sshHost('a')!.revokePending).toBeUndefined();
      });

      it('leaves the other file of the key in use alone and unmarked, and takes its lines from both files with Remove Damocles server', async () => {
        const [admins, user] = ['C:\\ProgramData\\ssh\\administrators_authorized_keys', 'C:\\Users\\dev\\.ssh\\authorized_keys'];
        writeKey(own('a'));
        writeHosts({ a: { ...record('a', { identityFile: own('a'), installedKey: { ...slot('Z'), file: user } }), platform: { os: 'win32' } } });
        const host = hostTrusting();
        const stages: string[] = [];
        const { hosts, store } = await setup(connectedTo(host, keySetupOf(keys()), { runFixedStage: async (_hostId, script) => {
          stages.push(script);
          return { code: 0, lines: ['{"kind":"removed"}'] };
        } }));
        // the account became an administrator, so the daemon installs into another file
        host.told.file = admins;
        expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true });
        expect(store.sshHost('a')).toMatchObject({ installedKey: { entry: entryOf('Z'), file: admins, otherFiles: [user] } });
        await hosts.checkKeyFiles();
        await hosts.attached('a');
        expect([store.sshHost('a')!.revokePending, host.removals]).toEqual([undefined, []]);
        expect(await hosts.removeServer('a', { removeKey: true, disableLinger: false })).toEqual({ ok: true, notices: [] });
        expect(stages[0]).toContain(`\n$D_KEYS = @('${entryOf('Z')}', '${admins}', '${entryOf('Z')}', '${user}')\n`);
        for (const gone of ['installedKey', 'identityFile', 'revokePending']) expect(store.sshHost('a')).not.toHaveProperty(gone);
        expect(fs.existsSync(own('a'))).toBe(false);
      });

      it('keeps a key whose line in another file its removal did not name, with its pair and identity file', async () => {
        writeKey(own('a'));
        writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('Z') }) });
        const host = hostTrusting('Z');
        const answers = ['{"kind":"fail","code":"daemonRunning","params":{}}', '{"kind":"removed"}'];
        const { hosts, store } = await setup(connectedTo(host, keySetupOf(keys()), { runFixedStage: async () => {
          const line = answers.shift()!;
          return { code: line.includes('removed') ? 0 : 1, lines: [line] };
        } }));
        expect(await hosts.removeServer('a', { removeKey: true, disableLinger: false })).toMatchObject({ ok: false, code: 'daemonRunning' });
        host.told.file = '/home/dev/.ssh/authorized_keys2';
        expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true });
        expect(await hosts.retryRemoval('a')).toEqual({ ok: true, notices: [] });
        expect(store.sshHost('a')).toMatchObject({ identityFile: own('a'), installedKey: { entry: entryOf('Z'), file: '/home/dev/.ssh/authorized_keys2' } });
        expect(store.sshHost('a')!.installedKey).not.toHaveProperty('otherFiles');
        expect(fs.existsSync(own('a'))).toBe(true);
      });

      it('names the key ssh is given from its key file when the record names none, so a setup keeps it, Remove offers it and a gone file marks it', async () => {
        for (const id of ['a', 'b', 'c', 'd']) writeKey(own(id));
        // the private key alone is gone, and Damocles' .pub still names it
        fs.rmSync(own('c'));
        // as an app before per-host keys leaves a record it wrote: the identity file without the key lines
        writeHosts({ a: record('a', { identityFile: own('a') }), b: record('b', { identityFile: own('b') }), c: record('c', { identityFile: own('c') }), d: record('d') });
        const host = hostTrusting('Z');
        const keySetup = keySetupOf(keys());
        const { hosts, store } = await setup(connectedTo(host, keySetup));
        await hosts.checkKeyFiles();
        const named = { fingerprint: `SHA256:${createHash('sha256').update(Buffer.from(blobOf('Z'), 'base64')).digest('base64').replace(/=+$/, '')}`, entry: entryOf('Z') };
        expect(store.sshHost('a')).toMatchObject({ identityFile: own('a') });
        expect(store.sshHost('a')!.installedKey).toEqual(named);
        expect(store.sshHost('a')!.revokePending).toBeUndefined();
        expect(hosts.cards().find((card) => card.hostId === 'a')!.keyInstalledByDamocles).toBe(true);
        expect(store.sshHost('c')).toMatchObject({ revokePending: true, retiredKeys: [named] });
        // ssh is given no key there, so nothing says the host holds that file's line
        expect(store.sshHost('d')).not.toHaveProperty('installedKey');
        expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true });
        expect([keygenRuns(keySetup), host.installs]).toEqual([0, [entryOf('Z')]]);
        dropPair('b');
        await hosts.checkKeyFiles();
        expect(store.sshHost('b')).toMatchObject({ revokePending: true, retiredKeys: [named] });
        await hosts.attached('b');
        expect([...host.trusted]).toEqual([]);
      });

      it('names the key ssh is given at the setup when no check could, and leaves the pair alone while ssh-keygen cannot judge it', async () => {
        writeKey(own('a'));
        writeHosts({ a: record('a', { identityFile: own('a') }) });
        const host = hostTrusting('Z');
        const { told, keySetup } = toldKeySetup();
        const lines: string[] = [];
        const { hosts, store } = await setup(connectedTo(host, keySetup, { log: (line) => lines.push(line) }));
        told.derive = 'bad permissions';
        await hosts.checkKeyFiles();
        expect(await hosts.setUpPasswordless('a')).toEqual({ ok: false, step: 'generate', code: 'keygenFailed', params: {} });
        expect([keygenRuns(keySetup), entryHere('a'), store.sshHost('a')!.identityFile]).toEqual([0, entryOf('Z'), own('a')]);
        expect(lines.filter((line) => line.includes('bad permissions'))).toHaveLength(2);
        delete told.derive;
        expect(await hosts.setUpPasswordless('a')).toEqual({ ok: true });
        expect([keygenRuns(keySetup), [...host.trusted]]).toEqual([0, [entryOf('Z')]]);
      });

      it('replaces a key ssh-keygen calls invalid although the record names none, and removes the line its .pub names', async () => {
        writeKey(own('a'));
        writeHosts({ a: record('a', { identityFile: own('a') }) });
        const host = hostTrusting('Z');
        const { told, keySetup } = toldKeySetup();
        const { hosts } = await setup(connectedTo(host, keySetup));
        told.derive = 'invalid format';
        expect(await hosts.setUpPasswordless('a')).toMatchObject({ ok: true });
        expect(keygenRuns(keySetup)).toBe(1);
        expect([...host.trusted]).toEqual([entryHere('a')]);
      });

      it('drops keyRefused with the identity file the check drops, and an attempt started before cannot raise it again', async () => {
        writeKey(own('a'));
        writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('Z') }) });
        const { hosts, connections } = await setup();
        const codes = (): string[] => hosts.cards()[0]!.notices.map((notice) => notice.code);
        hosts.keyRefused('a', true, connections.attemptsStarted() + 1);
        expect(codes()).toEqual(['keyRefused']);
        await hosts.checkKeyFiles();
        expect(codes()).toEqual(['keyRefused']);
        dropPair('a');
        await hosts.checkKeyFiles();
        expect(codes()).toEqual(['oldKeyTrusted']);
        hosts.keyRefused('a', true, connections.attemptsStarted());
        expect(codes()).toEqual(['oldKeyTrusted']);
      });
    });

    it('shows the host key question ssh asks in the running row, and ends the row as Later once it is refused', async () => {
      writeHosts({ b: record('b', { retiredKeys: [slot('B')], revokePending: true }) });
      const made = await setup(
        {},
        (hostId, connections) => connections.transport(hostId).then(() => undefined),
        async ({ hooks }) => {
          const answer = await hooks.prompt({ kind: 'hostKey', host: 'b.lan', keyType: 'ED25519', fingerprint: 'SHA256:abc' }, new AbortController().signal);
          throw new SshConnectError(answer === undefined ? 'cancelled' : 'hostKeyRefused', {}, '');
        },
      );
      const run = made.hosts.replaceKeys(['b']);
      await vi.waitFor(() => expect(made.hosts.replaceKeysState()!.rows[0]!.prompt).toMatchObject({ kind: 'hostKey', host: 'b.lan', keyType: 'ED25519', fingerprint: 'SHA256:abc' }));
      const { attemptId, promptId } = made.hosts.replaceKeysState()!.rows[0]!.prompt!;
      made.hosts.answer(attemptId, promptId, 'cancel', false);
      expect((await run).rows[0]).toMatchObject({ state: 'pending', reason: 'hostKeyRefused' });
      expect(made.store.sshHost('b')!.revokePending).toBe(true);
    });

    it('acts only on marked records: the batch leaves others out, and the removal and Try again refuse them', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('K')], revokePending: true }), b: record('b', { installedKey: slot('B') }) });
      const daemon = keyDaemon();
      const { overlay } = fakeOverlay();
      const { hosts } = await setup({ connection: () => daemon.connection, state: () => 'connected', overlay: () => overlay, keySetup: keySetupOf(keys()) });
      await expect(hosts.openReplaceKeys('b')).rejects.toThrow();
      const batch = await hosts.replaceKeys(['a', 'b']);
      expect(batch.rows.map((row) => [row.hostId, row.state])).toEqual([['a', 'replaced']]);
      expect(await hosts.retryOldKey('b')).toEqual({ ok: true });
      expect(removedEntries(daemon)).not.toContain(`${slot('B').entry} damocles@laptop`);
      await expect(hosts.retryReplaceKey('b')).rejects.toThrow();
    });

    it('opens the batch on every marked host main holds, or on one', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('A')], revokePending: true }), b: record('b', { installedKey: slot('B') }), c: record('c', { sharedInstalledKey: slot('S'), revokePending: true }) });
      const requests: OverlayRequest[] = [];
      const { overlay } = fakeOverlay();
      overlay.request = async (request: OverlayRequest) => {
        requests.push(request);
        return { kind: 'dismissed' as const };
      };
      const { hosts } = await setup({ overlay: () => overlay });
      await hosts.openReplaceKeys();
      await hosts.openReplaceKeys('c');
      expect(requests.map((request) => (request.kind === 'replaceKeys' ? request.batch.rows.map((row) => row.hostId) : []))).toEqual([['a', 'c'], ['c']]);
    });

    it('names both files when the daemon now keeps keys in another file', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('A')], revokePending: true }) });
      const daemon = keyDaemon(() => ({ result: 'absent', path: '/home/dev/.ssh/authorized_keys2' }));
      const { hosts, store } = await setup({ connection: () => daemon.connection });
      await hosts.attached('a');
      expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyTrusted', params: { failure: 'otherFile', file: FILE, other: '/home/dev/.ssh/authorized_keys2' } }]);
      expect(store.sshHost('a')!.revokePending).toBe(true);
    });

    it('gives the chown command the user ssh signs in as', async () => {
      writeHosts({ a: { ...record('a', { retiredKeys: [slot('A')], revokePending: true }), destination: { kind: 'alias', alias: 'build' } } });
      const daemon = keyDaemon(() => ({ result: 'failed', code: 'ownership', path: FILE }));
      const keySetup = { ...keySetupOf(keys()), sshQuery: async () => ({ code: 0, stdout: 'user ci-runner\nhostname build.lan\n', stderr: '' }) };
      const { hosts } = await setup({ connection: () => daemon.connection, keySetup });
      await hosts.attached('a');
      expect(noticesOf(hosts, 'a')[0]!.params).toMatchObject({ command: `sudo chown ci-runner '${FILE}'` });
    });

    it('lets a connect go on once the removal outlasts its bound', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('A')], revokePending: true }) });
      const daemon = keyDaemon(() => new Promise(() => undefined));
      const lines: string[] = [];
      const { hosts } = await setup({ connection: () => daemon.connection, log: (line) => lines.push(line) });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let settled = false;
        void hosts.attached('a').then(() => (settled = true));
        await vi.advanceTimersByTimeAsync(ATTACH_REVOKE_TIMEOUT_MS - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(settled).toBe(true));
        expect(lines.some((line) => line.includes('goes on'))).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ends the connect\'s wait on the removal once the connect is cancelled, while the removal goes on', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('A')], revokePending: true }) });
      let release!: () => void;
      const daemon = keyDaemon(() => new Promise((resolve) => (release = () => resolve({ result: 'removed', path: FILE }))));
      const { hosts, store } = await setup({ connection: () => daemon.connection });
      const cancel = new AbortController();
      const waited = hosts.attached('a', cancel.signal);
      await vi.waitFor(() => expect(daemon.calls).toHaveLength(1));
      cancel.abort();
      await waited;
      expect(store.sshHost('a')!.revokePending).toBe(true);
      release();
      await vi.waitFor(() => expect(store.sshHost('a')!.revokePending).toBeUndefined());
      // an attempt cancelled before its daemon attached waits on nothing
      writeHosts({ b: record('b', { retiredKeys: [slot('B')], revokePending: true }) });
      const late = await setup({ connection: () => keyDaemon(() => new Promise(() => undefined)).connection });
      await late.hosts.attached('b', AbortSignal.abort());
    });

    it('signs in with its key, as the card says, while a marked record has one, and with a password once that key\'s file is gone', async () => {
      writeKey(own('a'));
      writeHosts({ a: record('a', { identityFile: own('a'), installedKey: slot('A'), retiredKeys: [slot('P')], revokePending: true }) });
      const { hosts } = await setup();
      const says = (): boolean[] => [hosts.cards().find((card) => card.hostId === 'a')!.passwordless, hosts.entries().find((entry) => entry.hostId === 'a')!.facts.passwordless];
      expect(says()).toEqual([true, true]);
      fs.rmSync(own('a'));
      await hosts.checkKeyFiles();
      expect(says()).toEqual([false, false]);
    });

    it('skips a host whose setup or removal runs when it checks the key files, and checks it once that ended', async () => {
      writeKey(own('b'));
      writeHosts({ a: record('a', { installedKey: slot('K') }), b: record('b', { identityFile: own('b'), installedKey: slot('B'), retiredKeys: [slot('P')], revokePending: true }) });
      let install: (() => void) | undefined;
      let remove: (() => void) | undefined;
      const setups = keyDaemon();
      vi.mocked(setups.connection.control.request).mockImplementation((async (method: string) => {
        if (method !== 'ssh.installAuthorizedKey') return { result: 'removed', path: FILE };
        await new Promise<void>((resolve) => (install = resolve));
        return { result: 'installed', path: FILE };
      }) as never);
      const removals = keyDaemon(() => new Promise((resolve) => (remove = () => resolve({ result: 'removed', path: FILE }))));
      const { hosts, store } = await setup({ connection: (authority) => (authority === 'ssh+a' ? setups : removals).connection, keySetup: keySetupOf(keys()) });
      const running = hosts.setUpPasswordless('a');
      await vi.waitFor(() => expect(install).toBeDefined());
      // the setup gave its earlier key up and removes that line itself
      expect(store.sshHost('a')).toMatchObject({ retiredKeys: [slot('K')] });
      const removal = hosts.attached('b');
      await vi.waitFor(() => expect(remove).toBeDefined());
      fs.rmSync(own('b'));
      await hosts.checkKeyFiles();
      expect(store.sshHost('a')!.revokePending).toBeUndefined();
      expect(store.sshHost('b')).toMatchObject({ identityFile: own('b'), installedKey: slot('B') });
      install!();
      remove!();
      expect(await running).toMatchObject({ ok: true });
      await removal;
      expect(store.sshHost('b')!.revokePending).toBeUndefined();
      await hosts.checkKeyFiles();
      expect(store.sshHost('b')).toMatchObject({ revokePending: true, retiredKeys: [slot('B')] });
      expect(store.sshHost('a')!.revokePending).toBeUndefined();
    });

    it('removes the line of a key given up while the old lines went too, before the mark goes', async () => {
      writeHosts({ a: record('a', { installedKey: slot('B'), retiredKeys: [slot('P')], revokePending: true }) });
      fs.mkdirSync(keys(), { recursive: true });
      let release: (() => void) | undefined;
      const daemon = keyDaemon((entry) => (entry.startsWith(slot('P').entry) ? new Promise((resolve) => (release = () => resolve({ result: 'removed', path: FILE }))) : { result: 'removed', path: FILE }));
      const { hosts, store } = await setup({ connection: () => daemon.connection });
      const removal = hosts.attached('a');
      await vi.waitFor(() => expect(release).toBeDefined());
      await store.retireInstalledKey('a', slot('B'));
      release!();
      await removal;
      expect(removedEntries(daemon)).toEqual(['P', 'B'].map((letter) => `${slot(letter).entry} damocles@laptop`));
      expect(store.sshHost('a')!.revokePending).toBeUndefined();
    });

    describe('a Cancel while the connect waits on the old lines\' removal', () => {
      // a connect as main's index.ts runs it: its daemon attached, and the removal it waits on ends at release
      // repair: that connect ends a Make private
      async function waitingConnect(hasOpenViews: boolean, repair = false) {
        writeHosts({ a: record('a', { retiredKeys: [slot('A')], revokePending: true }) });
        let release: () => void = () => undefined;
        const daemon = keyDaemon(() => new Promise((resolve) => (release = () => resolve({ result: 'removed', path: FILE }))));
        const stream = new PassThrough();
        const disconnect = vi.fn(async () => undefined);
        const runFixedStage = async () => ({ code: 0, lines: ['{"kind":"privated"}'] });
        const made = await setup({ connection: () => daemon.connection, hasOpenViews: () => hasOpenViews, disconnect, runFixedStage }, async (hostId, connections, cancelled) => {
          await connections.transport(hostId);
          await made.hosts.attached(hostId, cancelled);
        }, (async () => ({ stream, stderrTail: () => '', dispose: () => undefined })) as never);
        const repaired = repair ? made.hosts.makePrivate('a', 'read') : undefined;
        if (!repair) made.connections.connect('a', true, { user: true });
        await vi.waitFor(() => expect(daemon.calls).toHaveLength(1));
        const { attemptId } = made.connections.attempt('a')!;
        const outcome = made.connections.outcome(attemptId)!;
        disconnect.mockClear();
        return { ...made, attemptId, outcome, repaired, stream, disconnect, release: () => release() };
      }

      it('lets the connect of a host with open chats or projects finish at once, the removal going on', async () => {
        const { hosts, connections, store, attemptId, outcome, stream, disconnect, release } = await waitingConnect(true);
        hosts.cancel(attemptId);
        await outcome;
        expect(connections.attempt('a')!.step).toBe('connected');
        expect(disconnect).not.toHaveBeenCalled();
        expect(stream.destroyed).toBe(false);
        release();
        await vi.waitFor(() => expect(store.sshHost('a')!.revokePending).toBeUndefined());
      });

      it('lets a repair\'s connect finish too when the repair is cancelled', async () => {
        const { hosts, repaired, stream, disconnect, release } = await waitingConnect(true, true);
        hosts.cancelRepair('a');
        expect(await repaired).toEqual({ ok: true, exposed: [] });
        expect(disconnect).not.toHaveBeenCalled();
        expect(stream.destroyed).toBe(false);
        release();
      });

      it('disconnects a host nothing uses, as Disconnect Host does', async () => {
        const { hosts, connections, attemptId, outcome, disconnect } = await waitingConnect(false);
        hosts.cancel(attemptId);
        await expect(outcome).rejects.toMatchObject({ code: 'cancelled' });
        expect(connections.failure('a')).toEqual({ code: 'cancelled', params: {} });
        expect(disconnect.mock.calls).toEqual([['a']]);
      });
    });

    // A batch over four marked records: a connected one, one that connects, one that cannot be reached and one whose key
    // setup fails. connected holds the authorities whose daemon is attached; refuseRemoval the hosts whose daemon keeps old
    // lines; overrides replaces setup's deps.
    async function batchOf(failSetup: ReadonlySet<string> = new Set(), gates: ReadonlyMap<string, Promise<void>> = new Map(), refuseRemoval: ReadonlySet<string> = new Set(), overrides: Partial<RemoteHostsDeps> = {}) {
      writeHosts({
        // no slot's blob is one keySetupOf generates
        a: record('a', { retiredKeys: [slot('K')], revokePending: true }),
        b: record('b', { sharedInstalledKey: slot('S'), revokePending: true }),
        c: record('c', { retiredKeys: [slot('C')], revokePending: true }),
        d: record('d', { retiredKeys: [slot('D')], revokePending: true }),
      });
      const connected = new Set<string>(['ssh+a']);
      const order: string[] = [];
      const daemons = new Map<string, ReturnType<typeof keyDaemon>>();
      const daemonOf = (authority: string) => {
        if (!daemons.has(authority)) daemons.set(authority, refuseRemoval.has(authority.slice('ssh+'.length)) ? keyDaemon(() => ({ result: 'failed', code: 'writeFailed', path: FILE, reason: 'EACCES' })) : keyDaemon());
        return daemons.get(authority)!;
      };
      const base = keySetupOf(keys());
      const keySetup: RemoteHostsDeps['keySetup'] = { ...base, run: (async (spec, options) => (spec.file === '/usr/bin/ssh-keygen' && spec.args.includes('-t') && [...failSetup].some((id) => spec.args.some((arg) => arg.endsWith(`id_ed25519-${id}`))) ? { exit: { code: 1, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from('no') } : base.run(spec, options))) as RemoteHostsDeps['keySetup']['run'] };
      const disconnect = vi.fn(async (hostId: string) => {
        connected.delete(`ssh+${hostId}`);
      });
      const made = await setup({
        state: (authority) => (connected.has(authority) ? 'connected' : 'offline'),
        connection: (authority) => (connected.has(authority) ? daemonOf(authority).connection : undefined),
        disconnect,
        keySetup,
        ...overrides,
      }, async (hostId) => {
        order.push(hostId);
        await gates.get(hostId);
        if (hostId === 'c') throw new SshConnectError('timedOut', {}, '');
        connected.add(`ssh+${hostId}`);
        // as main's connect does: the removal runs once the daemon attached, before the attempt reports connected
        await made.hosts.attached(hostId);
      });
      return { ...made, connected, order, daemonOf, disconnect };
    }

    it('replaces the keys one host at a time, restores each connection, leaves an unreachable host marked and a failed one with its cause', async () => {
      const { hosts, store, connected, order, daemonOf, disconnect } = await batchOf(new Set(['d']));
      const batch = await hosts.replaceKeys(['a', 'b', 'c', 'd']);
      expect(order).toEqual(['b', 'c', 'd']);
      expect(batch.phase).toBe('ended');
      expect(batch.rows.map((row) => [row.hostId, row.state])).toEqual([['a', 'replaced'], ['b', 'replaced'], ['c', 'pending'], ['d', 'failed']]);
      expect(batch.rows[0]).toMatchObject({ name: 'a', destinationLabel: 'dev@a.lan', file: FILE });
      expect(batch.rows[2]).toMatchObject({ reason: 'timedOut' });
      // the key could not be made, yet the old line went: this computer no longer has its key
      expect(batch.rows[3]!.failure).toEqual({ kind: 'setup', code: 'keygenFailed', params: {}, oldKey: { ok: true, file: FILE } });
      expect(daemonOf('ssh+d').calls.map((call) => call.method)).toEqual(['ssh.removeAuthorizedKey']);
      // the new key signs in before the old line goes, and the batch's own connect leaves the removal to its last step
      expect(daemonOf('ssh+a').calls.map((call) => call.method)).toEqual(['ssh.installAuthorizedKey', 'ssh.removeAuthorizedKey']);
      expect(daemonOf('ssh+b').calls.map((call) => call.method)).toEqual(['ssh.installAuthorizedKey', 'ssh.removeAuthorizedKey']);
      // a was connected and stays so; b and d were not and are disconnected again
      expect(connected.has('ssh+a')).toBe(true);
      expect(disconnect.mock.calls.map(([id]) => id).sort()).toEqual(['b', 'd']);
      expect(['a', 'b', 'c', 'd'].map((id) => store.sshHost(id)!.revokePending === true)).toEqual([false, false, true, false]);
      expect(store.sshHost('a')!.identityFile).toBe(own('a'));
      expect(hosts.shellHosts().filter((host) => host.revokePending).map((host) => host.hostId)).toEqual(['c']);
      // a replaced host shows no oldKeyRemoved: it signs in with its new key
      expect(noticesOf(hosts, 'a')).toEqual([]);
    });

    it('runs Try again for one host alone, and the summary follows', async () => {
      const { hosts, order } = await batchOf(new Set(), new Map(), new Set(['d']));
      await hosts.replaceKeys(['c', 'd']);
      order.length = 0;
      const after = await hosts.retryReplaceKey('d');
      expect(order).toEqual(['d']);
      expect(after.rows.map((row) => [row.hostId, row.state])).toEqual([['c', 'pending'], ['d', 'failed']]);
    });

    it('takes Try again only on a failed row, and not while another row runs', async () => {
      const gates = new Map<string, Promise<void>>();
      const { hosts, order } = await batchOf(new Set(), gates, new Set(['b', 'd']));
      const ended = await hosts.replaceKeys(['a', 'b', 'd']);
      expect(ended.rows.map((row) => row.state)).toEqual(['replaced', 'failed', 'failed']);
      expect(ended.rows[1]!.failure).toMatchObject({ kind: 'oldKey', code: 'writeFailed' });
      await expect(hosts.retryReplaceKey('a')).rejects.toThrow();
      let release!: () => void;
      gates.set('b', new Promise<void>((resolve) => (release = resolve)));
      const retried = hosts.retryReplaceKey('b');
      await vi.waitFor(() => expect(order.at(-1)).toBe('b'));
      await expect(hosts.retryReplaceKey('d')).rejects.toThrow();
      release();
      await retried;
    });

    it('keeps the mark and says the server is too old when the new key works but the old line cannot go', async () => {
      writeHosts({ a: record('a', { retiredKeys: [slot('K')], revokePending: true }) });
      const daemon = keyDaemon(undefined, ['ssh.installAuthorizedKey']);
      const { hosts, store } = await setup({ connection: () => daemon.connection, state: () => 'connected', keySetup: keySetupOf(keys()) });
      const batch = await hosts.replaceKeys(['a']);
      expect(batch.rows[0]).toMatchObject({ state: 'failed', failure: { kind: 'oldKey', code: 'unsupported' } });
      expect(daemon.calls.map((call) => call.method)).toEqual(['ssh.installAuthorizedKey']);
      expect(store.sshHost('a')).toMatchObject({ revokePending: true, identityFile: own('a'), retiredKeys: [slot('K')] });
      expect(noticesOf(hosts, 'a')).toEqual([{ code: 'oldKeyTrusted', params: { failure: 'unsupported', file: FILE } }]);
    });

    it('leaves a connection the user started, or one a project uses, as it is', async () => {
      let release!: () => void;
      const gates = new Map([['b', new Promise<void>((resolve) => (release = resolve))]]);
      const { hosts, connections, disconnect, connected } = await batchOf(new Set(), gates);
      // the user connects b; the batch joins that attempt
      connections.connect('b', false, { user: true });
      const run = hosts.replaceKeys(['b']);
      release();
      // the joined connect removed the old line, and the row still names its file
      expect((await run).rows[0]).toMatchObject({ state: 'replaced', file: FILE });
      expect(disconnect).not.toHaveBeenCalled();
      expect(connected.has('ssh+b')).toBe(true);
      // the batch connects d, and a project opens there meanwhile
      const used = await batchOf(new Set(), new Map(), new Set(), { hasOpenViews: (authority) => authority === 'ssh+d' });
      expect((await used.hosts.replaceKeys(['d'])).rows[0]!.state).toBe('replaced');
      expect(used.disconnect).not.toHaveBeenCalled();
    });

    it('ends a row whose password prompt was cancelled as Later, its host not connected and still marked', async () => {
      writeHosts({ b: record('b', { retiredKeys: [slot('B')], revokePending: true }) });
      const made = await setup(
        {},
        (hostId, connections) => connections.transport(hostId).then(() => undefined),
        (async ({ hooks }: SshStartRequest) => {
          const answer = await hooks.prompt({ kind: 'secret', secretKind: 'password', text: "dev@b.lan's password:" }, new AbortController().signal);
          if (answer === undefined) throw new SshConnectError('cancelled', {}, '');
          return new Promise<never>(() => undefined);
        }) as never,
      );
      const run = made.hosts.replaceKeys(['b']);
      await vi.waitFor(() => expect(made.hosts.replaceKeysState()!.rows[0]!.prompt).toBeDefined());
      made.connections.cancel(made.hosts.replaceKeysState()!.rows[0]!.prompt!.attemptId);
      const batch = await run;
      expect(batch.rows[0]).toMatchObject({ state: 'pending', reason: 'cancelled' });
      expect(made.store.sshHost('b')!.revokePending).toBe(true);
    });

    it('stops after the host that runs when asked, leaving the rest marked and not started', async () => {
      let release!: () => void;
      const { hosts, store, order } = await batchOf(new Set(), new Map([['b', new Promise<void>((resolve) => (release = resolve))]]));
      const run = hosts.replaceKeys(['b', 'c', 'd']);
      await vi.waitFor(() => expect(order).toEqual(['b']));
      hosts.stopReplaceKeys();
      expect(hosts.replaceKeysState()).toMatchObject({ phase: 'running', stopping: true });
      release();
      const batch = await run;
      expect(order).toEqual(['b']);
      expect(batch).toMatchObject({ phase: 'ended', stoppedAfter: 'b' });
      expect(batch.rows.map((row) => row.state)).toEqual(['replaced', 'waiting', 'waiting']);
      expect(['c', 'd'].map((id) => store.sshHost(id)!.revokePending)).toEqual([true, true]);
    });

    it('gives a host whose mark went before its turn a new key too, and ends one that is offline by then as not connected', async () => {
      let release!: () => void;
      const { hosts, store, connected, order } = await batchOf(new Set(), new Map([['b', new Promise<void>((resolve) => (release = resolve))]]));
      const run = hosts.replaceKeys(['b', 'a', 'd']);
      await vi.waitFor(() => expect(order).toEqual(['b']));
      // a reconnect takes the old lines of a and d while b runs, and d drops again
      connected.add('ssh+d');
      for (const id of ['a', 'd']) expect(await hosts.retryOldKey(id)).toEqual({ ok: true, file: FILE });
      connected.delete('ssh+d');
      expect(['a', 'd'].map((id) => store.sshHost(id)!.revokePending)).toEqual([undefined, undefined]);
      release();
      const batch = await run;
      expect(batch.rows.map((row) => [row.hostId, row.state])).toEqual([['b', 'replaced'], ['a', 'replaced'], ['d', 'failed']]);
      expect(batch.rows[1]).toMatchObject({ file: FILE });
      expect(store.sshHost('a')!.identityFile).toBe(own('a'));
      expect(batch.rows[2]!.failure).toEqual({ kind: 'setup', code: 'notConnected', params: {}, oldKey: { ok: true } });
      // a host with no mark left is not connected for its new key
      expect(order).toEqual(['b']);
      connected.add('ssh+d');
      expect((await hosts.retryReplaceKey('d')).rows[2]).toMatchObject({ state: 'replaced' });
      expect(store.sshHost('d')!.identityFile).toBe(own('d'));
    });

    it('leaves out a host forgotten before its turn, and goes on with the next once the running one is forgotten', async () => {
      let release!: () => void;
      const { hosts, order, store } = await batchOf(new Set(), new Map([['b', new Promise<void>((resolve) => (release = resolve))]]));
      const run = hosts.replaceKeys(['b', 'c', 'd']);
      await vi.waitFor(() => expect(order).toEqual(['b']));
      await hosts.forget('c');
      await hosts.forget('b');
      release();
      const batch = await run;
      expect(order).toEqual(['b', 'd']);
      expect(batch.phase).toBe('ended');
      expect(batch.rows.map((row) => [row.hostId, row.state])).toEqual([['d', 'replaced']]);
      expect(store.hosts().map((host) => host.id)).toEqual(['a', 'd']);
    });

    // The batch's dialog over a marked host b whose connect waits on its password, and one after it; end settles the dialog.
    async function openBatch() {
      writeHosts({ b: record('b', { retiredKeys: [slot('B')], revokePending: true }), c: record('c', { retiredKeys: [slot('C')], revokePending: true }) });
      const ends = new Map<string, (err?: Error) => void>();
      const overlay = {
        request: ({ kind }: OverlayRequest) => new Promise<{ kind: 'dismissed' }>((resolve, reject) => ends.set(kind, (err) => (err ? reject(err) : resolve({ kind: 'dismissed' })))),
        send: () => undefined,
        isOpen: () => false,
      };
      const made = await setup(
        { overlay: () => overlay },
        (hostId, connections) => connections.transport(hostId).then(() => undefined),
        (({ hooks, signal }: SshStartRequest) => hooks.prompt({ kind: 'secret', secretKind: 'password', text: "dev@b.lan's password:" }, signal).then(() => {
          throw new SshConnectError('cancelled', {}, '');
        })) as never,
      );
      const opened = made.hosts.openReplaceKeys();
      const { batchId } = made.hosts.replaceKeysState()!;
      const asked = (): Promise<string> => vi.waitFor(() => {
        const prompt = made.hosts.replaceKeysState()!.rows[0]!.prompt;
        expect(prompt).toBeDefined();
        return prompt!.attemptId;
      });
      return { ...made, opened, batchId, asked, asking: (kind: string) => ends.has(kind), end: (err?: Error) => ends.get('replaceKeys')!(err) };
    }

    it('takes Start, Cancel after this host and Try again only for the open batch', async () => {
      const { hosts, batchId, asked } = await openBatch();
      expect(() => hosts.startReplaceKeys('another')).toThrow('No key replacement waits to start');
      expect(hosts.replaceKeysState()!.phase).toBe('ready');
      hosts.startReplaceKeys(batchId);
      const attemptId = await asked();
      expect(() => hosts.startReplaceKeys(batchId)).toThrow('No key replacement waits to start');
      hosts.stopReplaceKeys('another');
      expect(hosts.replaceKeysState()).not.toHaveProperty('stopping');
      hosts.stopReplaceKeys(batchId);
      expect(hosts.replaceKeysState()).toMatchObject({ stopping: true });
      hosts.cancel(attemptId);
      await vi.waitFor(() => expect(hosts.replaceKeysState()!.phase).toBe('ended'));
      await expect(hosts.retryReplaceKey('b', 'another')).rejects.toThrow('No ended key replacement holds this host');
    });

    it('hands the question of a batch whose dialog went away to the sign-in banner, and stops after that host', async () => {
      const { hosts, connections, opened, batchId, asked, end } = await openBatch();
      hosts.startReplaceKeys(batchId);
      const attemptId = await asked();
      expect(connections.signInNeeded('b')).toBe(false);
      end(new Error('The overlay page reloaded'));
      await expect(opened).rejects.toThrow('The overlay page reloaded');
      expect(connections.signInNeeded('b')).toBe(true);
      expect(hosts.replaceKeysState()).toMatchObject({ phase: 'running', stopping: true });
      hosts.cancel(attemptId);
      await vi.waitFor(() => expect(hosts.replaceKeysState()).toMatchObject({ phase: 'ended', stoppedAfter: 'b' }));
      expect(hosts.replaceKeysState()!.rows.map((row) => row.state)).toEqual(['pending', 'waiting']);
    });

    it('leaves the question of a closed batch with the Connect dialog that shows its host', async () => {
      const { hosts, connections, opened, batchId, asked, asking, end } = await openBatch();
      hosts.startReplaceKeys(batchId);
      const attemptId = await asked();
      void hosts.openConnect();
      await vi.waitFor(() => expect(asking('connect')).toBe(true));
      expect(await hosts.start({ hostId: 'b' })).toMatchObject({ attemptId });
      end();
      await opened;
      expect(connections.signInNeeded('b')).toBe(false);
    });

    it('names a running row\'s connect while it is under way, which its Cancel ends', async () => {
      writeHosts({ b: record('b', { retiredKeys: [slot('B')], revokePending: true }) });
      const made = await setup(
        {},
        (hostId, connections) => connections.transport(hostId).then(() => undefined),
        ({ signal }) => new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new SshConnectError('cancelled', {}, '')))),
      );
      const run = made.hosts.replaceKeys(['b']);
      const attemptId = made.connections.attempt('b')!.attemptId;
      expect(made.hosts.replaceKeysState()!.rows[0]).toMatchObject({ state: 'running', step: 'connect', attemptId });
      made.hosts.cancel(attemptId);
      const [row] = (await run).rows;
      expect(row).toMatchObject({ state: 'pending', reason: 'cancelled' });
      expect(row).not.toHaveProperty('attemptId');
    });

    it('names no attempt in a row past its connect', async () => {
      const rows: Array<{ readonly step?: string; readonly attemptId?: string }> = [];
      const overlay = {
        request: async () => ({ kind: 'dismissed' as const }),
        send: (channel: string, payload: unknown) => {
          if (channel === OVERLAY_CHANNELS.replaceKeysState) rows.push(...(payload as { rows: typeof rows }).rows);
        },
        isOpen: (kind: string) => kind === 'replaceKeys',
      };
      const made = await batchOf(new Set(), new Map(), new Set(), { overlay: () => overlay });
      made.wiring.changed = (hostId) => made.hosts.hostChanged(hostId);
      await made.hosts.replaceKeys(['b']);
      expect(rows.some((row) => row.step === 'connect' && row.attemptId !== undefined)).toBe(true);
      expect(rows.filter((row) => row.step !== 'connect' && row.attemptId !== undefined)).toEqual([]);
    });

    it('closes the Connect dialog under an ended batch once a row\'s log opened, and never while a host runs', async () => {
      let release!: () => void;
      const showLogs = vi.fn(async () => undefined);
      const open = new Set<string>();
      const closed: string[] = [];
      const overlay = {
        request: ({ kind }: OverlayRequest, _shown?: () => void, signal?: AbortSignal) => new Promise<{ kind: 'dismissed' }>((resolve) => {
          open.add(kind);
          signal?.addEventListener('abort', () => {
            open.delete(kind);
            closed.push(kind);
            resolve({ kind: 'dismissed' });
          });
        }),
        send: () => undefined,
        isOpen: (kind: string) => open.has(kind),
      };
      const { hosts, order } = await batchOf(new Set(['b']), new Map([['b', new Promise<void>((resolve) => (release = resolve))]]), new Set(), { overlay: () => overlay, showLogs });
      void hosts.openConnect('b', { card: 'show' });
      await vi.waitFor(() => expect(open.has('connect')).toBe(true));
      // the card's own Show log leaves its closing to the dialog
      await hosts.showLog('b');
      expect(closed).toEqual([]);
      void hosts.openReplaceKeys('b');
      const { batchId } = hosts.replaceKeysState()!;
      hosts.startReplaceKeys(batchId);
      await vi.waitFor(() => expect(order).toEqual(['b']));
      await hosts.showLog('b');
      expect(closed).toEqual([]);
      release();
      await vi.waitFor(() => expect(hosts.replaceKeysState()!.phase).toBe('ended'));
      showLogs.mockRejectedValueOnce(new Error('no editor'));
      await expect(hosts.showLog('b')).rejects.toThrow('no editor');
      expect(closed).toEqual([]);
      await hosts.showLog('b');
      expect(closed).toEqual(['connect']);
    });

    it('shows the secret ssh asks for in the running row, answered through the host\'s attempt', async () => {
      writeHosts({ b: record('b', { retiredKeys: [slot('B')], revokePending: true }) });
      const { overlay } = fakeOverlay();
      const pushed: unknown[] = [];
      const send = overlay.send;
      overlay.send = (channel: string, payload: unknown) => {
        if (channel === OVERLAY_CHANNELS.replaceKeysState) pushed.push(payload);
        send(channel, payload);
      };
      overlay.isOpen = (kind: string) => kind === 'replaceKeys';
      const made = await setup(
        { overlay: () => overlay },
        (hostId, connections) => connections.transport(hostId).then(() => undefined),
        (({ hooks }: SshStartRequest) => hooks.prompt({ kind: 'secret', secretKind: 'password', text: "dev@b.lan's password:" }, new AbortController().signal).then(() => new Promise<never>(() => undefined))) as never,
      );
      made.wiring.changed = (hostId) => made.hosts.hostChanged(hostId);
      void made.hosts.replaceKeys(['b']);
      await vi.waitFor(() => expect(made.hosts.replaceKeysState()!.rows[0]!.prompt).toMatchObject({ kind: 'secret', secretKind: 'password', text: "dev@b.lan's password:" }));
      expect(made.hosts.replaceKeysState()!.rows[0]).toMatchObject({ state: 'running', step: 'connect' });
      expect(pushed.length).toBeGreaterThan(0);
    });
  });

  it('keeps an ended run while a Connect dialog or Settings shows, and drops it once neither does, never a running one', async () => {
    const { overlay, open } = fakeOverlay('settings', 'connect');
    overlay.request = async () => {
      open.delete('connect');
      return { kind: 'dismissed' };
    };
    let finish!: (result: { readonly code: number | null; readonly lines: readonly string[] }) => void;
    const runFixedStage = vi.fn(() => new Promise<{ readonly code: number | null; readonly lines: readonly string[] }>((resolve) => (finish = resolve)));
    const connection = removableConnection();
    const { hosts, store } = await setup({ overlay: () => overlay, runFixedStage, connection: () => connection });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.savePlatform(id, { os: 'linux' });
    // no ssh on this computer: the setup fails at once
    expect(await hosts.setUpPasswordless(id)).toEqual({ ok: false, step: 'generate', code: 'configUnreadable', params: {} });
    const removal = hosts.removeServer(id, { removeKey: false, disableLinger: false });
    await vi.waitFor(() => expect(runFixedStage).toHaveBeenCalled());
    // the Connect dialog closes while Settings still shows the host
    await hosts.openConnect(id, { card: 'show' });
    expect(hosts.operations(id)).toMatchObject({ passwordless: { steps: { generate: 'failed' }, result: { code: 'configUnreadable' } }, removal: {} });
    open.clear();
    hosts.dropUnshownRuns();
    expect(hosts.operations(id)).not.toHaveProperty('passwordless');
    expect(hosts.operations(id)).toHaveProperty('removal', {});
    // a run that ends while no page shows goes as it ends
    finish({ code: 0, lines: ['{"kind":"removed"}'] });
    expect(await removal).toEqual({ ok: true, notices: [] });
    expect(hosts.operations(id)).not.toHaveProperty('removal');
  });

  it('runs one removal per host, which a second Remove or Try again joins, with the stage\'s secret in its snapshot', async () => {
    const { overlay, snapshots, open } = fakeOverlay('settings');
    let finish!: (result: { readonly code: number | null; readonly lines: readonly string[] }) => void;
    const runFixedStage = vi.fn(() => new Promise<{ readonly code: number | null; readonly lines: readonly string[] }>((resolve) => (finish = resolve)));
    const connection = removableConnection();
    const { hosts, store, connections } = await setup({ overlay: () => overlay, runFixedStage, connection: () => connection });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.savePlatform(id, { os: 'linux' });
    const first = hosts.removeServer(id, { removeKey: false, disableLinger: false });
    await vi.waitFor(() => expect(runFixedStage).toHaveBeenCalled());
    const second = hosts.removeServer(id, { removeKey: true, disableLinger: true });
    const retry = hosts.retryRemoval(id);
    expect(hosts.operations(id).removal).toEqual({});
    const prompt = { promptId: 'p9', kind: 'secret', secretKind: 'password', text: "deploy@prod-1's password:" } as const;
    const attempt = vi.spyOn(connections, 'attempt').mockReturnValue({ attemptId: 'a9', hostId: id, transport: 'ssh', step: 'authenticating', visited: ['authenticating'], notices: [], prompt });
    hosts.hostChanged(id);
    expect(snapshots.at(-1)).toMatchObject({ hostId: id, removal: { prompt: { attemptId: 'a9', ...prompt } } });
    expect(hosts.operations(id).removal).toEqual({ prompt: { attemptId: 'a9', ...prompt } });
    // a host key question, from a known_hosts cleared meanwhile, shows the same way
    const hostKey = { promptId: 'k9', kind: 'hostKey', host: 'prod-1', keyType: 'ED25519', fingerprint: 'SHA256:abc' } as const;
    attempt.mockReturnValue({ attemptId: 'a9', hostId: id, transport: 'ssh', step: 'authenticating', visited: ['authenticating'], notices: [], prompt: hostKey });
    expect(hosts.operations(id).removal).toEqual({ prompt: { attemptId: 'a9', ...hostKey } });
    attempt.mockReturnValue(undefined);
    hosts.hostChanged(id);
    expect(snapshots.at(-1)!.removal).toEqual({});
    finish({ code: 1, lines: ['{"kind":"fail","code":"daemonRunning","params":{}}'] });
    const result = { ok: false, code: 'daemonRunning', params: {} };
    expect(await first).toEqual(result);
    expect(await second).toEqual(result);
    expect(await retry).toEqual(result);
    expect(runFixedStage).toHaveBeenCalledTimes(1);
    // the ended run stays while Settings shows it, a remount's read included
    hosts.dropUnshownRuns();
    expect(hosts.operations(id).removal).toEqual({ result });
    expect(snapshots.at(-1)!.removal).toEqual({ result });
    // Try again is a new run, which replaces the ended one
    const again = hosts.retryRemoval(id);
    expect(hosts.operations(id).removal).toEqual({});
    finish({ code: 0, lines: ['{"kind":"removed"}'] });
    expect(await again).toEqual({ ok: true, notices: [] });
    expect(runFixedStage).toHaveBeenCalledTimes(2);
    open.clear();
    hosts.dropUnshownRuns();
    expect(hosts.operations(id)).not.toHaveProperty('removal');
  });

  describe('Make private', () => {
    const READ = { folder: '/home/ci/.damocles', exposure: 'read', entry: '/home/ci/.damocles', access: 'read', whoKind: 'group', whoName: 'developers', acl: 0, sshKeys: 1 };
    const DELETED = ['{"kind":"exposed","secret":"sshKey","entry":"ssh/id_ed25519"}', '{"kind":"exposed","secret":"mcp","entry":"mcp/oauth/sha256-a"}', '{"kind":"privated"}'];

    // A host whose first connect stage 1 refused as read, and whose later connects succeed unless reconnect says otherwise.
    async function refusedHost(overrides: Partial<RemoteHostsDeps> = {}, reconnect: () => Promise<void> = async () => undefined, os: 'linux' | 'windows' = 'linux') {
      let connects = 0;
      const order: string[] = [];
      const disconnect = vi.fn(async () => {
        order.push('disconnect');
      });
      const runFixedStage = vi.fn(async (_hostId: string, _script: string) => {
        order.push('stage');
        return { code: 0, lines: DELETED };
      });
      const setupResult = await setup({ disconnect, runFixedStage, ...overrides }, async () => {
        connects += 1;
        if (connects === 1) throw new SshConnectError('folderNotPrivate', READ, '');
        order.push('connect');
        await reconnect();
      });
      const { store, connections } = setupResult;
      const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
      if (!added.ok) throw new Error('setup');
      const id = added.host.id;
      await store.savePlatform(id, os === 'windows' ? { os: 'win32', defaultShell: 'powershell' } : { os: 'linux' });
      await connections.outcome(connections.connect(id, false))?.catch(() => undefined);
      expect(connections.failure(id)?.code).toBe('folderNotPrivate');
      return { ...setupResult, id, order, disconnect, runFixedStage: (overrides.runFixedStage as typeof runFixedStage | undefined) ?? runFixedStage };
    }

    it('stops reconnecting, runs the privatize stage over ssh, connects again, and shows each step and what it deleted', async () => {
      const { overlay, snapshots } = fakeOverlay('connect');
      const { hosts, id, order, runFixedStage, connections } = await refusedHost({ overlay: () => overlay });
      const result = await hosts.makePrivate(id, 'read');
      expect(result).toEqual({ ok: true, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'mcp', entry: 'mcp/oauth/sha256-a' }] });
      expect(order).toEqual(['disconnect', 'stage', 'connect']);
      const script = runFixedStage.mock.calls[0]![1];
      expect(script).toContain("\nD_SECRETS='sshKeys:ssh;piAuth:pi/agent/auth.json;mcpOAuth:mcp/oauth;browserProfile:browser-profile;browserProfiles:browser-profiles;configFile:mcp.json;configFile:pi/agent/models.json'\n");
      expect(script).toContain("\nD_INSTALL_FOLDER=''\n");
      expect(connections.failure(id)).toBeUndefined();
      expect(snapshots[0]!.repair).toEqual({ mode: 'read', folder: '/home/ci/.damocles', steps: { private: 'pending', replace: 'pending', connect: 'pending' } });
      expect(snapshots.map((snapshot) => snapshot.repair?.steps)).toContainEqual({ private: 'done', replace: 'done', connect: 'running' });
      // the ended run keeps its connect's steps as they stood
      expect(hosts.operations(id).repair).toEqual({ mode: 'read', folder: '/home/ci/.damocles', steps: { private: 'done', replace: 'done', connect: 'done' }, connect: { step: 'connected', visited: ['connecting'] }, result });
      expect(hosts.repairLog(id)).toEqual(expect.arrayContaining([expect.stringContaining('deleted ssh/id_ed25519 (sshKey), which other accounts could read'), expect.stringMatching(/ connected$/)]));
    });

    it('runs the Windows stage on a Windows host', async () => {
      const { hosts, id, runFixedStage } = await refusedHost({}, async () => undefined, 'windows');
      await hosts.makePrivate(id, 'read');
      expect(runFixedStage.mock.calls[0]![1]).toContain("\n$D_SECRETS = 'sshKeys:ssh;");
    });

    it('stops at needsFullRepair with the evidence, connecting nothing, and marks the first step failed', async () => {
      const evidence = { ...READ, exposure: 'write', entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 };
      const runFixedStage = vi.fn(async () => ({ code: 1, lines: [JSON.stringify({ kind: 'fail', code: 'needsFullRepair', params: evidence })] }));
      const { overlay } = fakeOverlay('connect');
      const { hosts, id, order } = await refusedHost({ runFixedStage, overlay: () => overlay });
      expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: false, code: 'needsFullRepair', params: evidence });
      expect(order).toEqual(['disconnect']);
      expect(hosts.operations(id).repair?.steps).toEqual({ private: 'failed', replace: 'pending', connect: 'pending' });
      expect(hosts.repairLog(id).join('\n')).toContain('/home/ci/.damocles/hooks.json (change by user bob, ACL)');
    });

    it('keeps what the stage deleted when it then fails, naming each entry in the log, and connects nothing', async () => {
      const notMade = '{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/ci/.damocles","reason":"Operation not permitted"}}';
      const runFixedStage = vi.fn(async () => ({ code: 1, lines: [DELETED[0]!, notMade] }));
      const { overlay } = fakeOverlay('connect');
      const { hosts, id, order } = await refusedHost({ runFixedStage, overlay: () => overlay });
      expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: '/home/ci/.damocles', reason: 'Operation not permitted' }, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] });
      expect(order).toEqual(['disconnect']);
      expect(hosts.repairLog(id).join('\n')).toContain('deleted ssh/id_ed25519 (sshKey), which other accounts could read');
    });

    it('keeps what it deleted when the connect after it fails, with that connect\'s failure', async () => {
      const { overlay } = fakeOverlay('connect');
      const { hosts, id } = await refusedHost({ overlay: () => overlay }, async () => {
        throw new SshConnectError('permissionDenied', {}, '');
      });
      const result = await hosts.makePrivate(id, 'read');
      expect(result).toMatchObject({ ok: false, code: 'connectFailed', failure: { code: 'permissionDenied' }, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'mcp', entry: 'mcp/oauth/sha256-a' }] });
      expect(hosts.operations(id).repair?.steps).toEqual({ private: 'done', replace: 'done', connect: 'failed' });
    });

    // the stage's lines and exit, or the transport's failure once the lines arrived, one per run
    type StageRun = readonly [lines: readonly string[], end: number | null | 'unreachable' | 'cancelled'];
    const stages = (...runs: readonly StageRun[]) => {
      const left = [...runs];
      return vi.fn(async (_hostId: string, _script: string, onLine?: (line: string) => void) => {
        const [lines, end] = left.shift()!;
        for (const line of lines) onLine?.(line);
        if (typeof end === 'string') throw new SshConnectError(end, {}, '');
        return { code: end, lines };
      });
    };
    const fails = (...codes: ReadonlyArray<ConnectFailure['code'] | undefined>) => {
      const left = [...codes];
      return async (): Promise<void> => {
        const code = left.shift();
        if (code !== undefined) throw new SshConnectError(code as 'timedOut', code === 'folderNotPrivate' ? { ...READ, exposure: 'write', entry: '/home/ci/.damocles/hooks.json', access: 'change' } : {}, '');
      };
    };
    const KEPT = '{"kind":"kept","secret":"browserProfile","entry":"browser-profile"}';
    const NOT_DELETED = '{"kind":"fail","code":"notDeleted","params":{}}';
    const key = { secret: 'sshKey', entry: 'ssh/id_ed25519' };
    const mcp = { secret: 'mcp', entry: 'mcp/oauth/sha256-a' };
    const profile = { secret: 'browserProfile', entry: 'browser-profile' };

    it('only connects on Try again once the stage is done, naming what it deleted and going on with the log, until the host connects', async () => {
      const { overlay } = fakeOverlay('connect');
      const runFixedStage = stages([DELETED, 0], [['{"kind":"privated"}'], 0]);
      const { hosts, id, order } = await refusedHost({ overlay: () => overlay, runFixedStage }, fails('timedOut', 'permissionDenied'));
      expect(await hosts.makePrivate(id, 'read')).toMatchObject({ ok: false, code: 'connectFailed', failure: { code: 'timedOut' }, exposed: [key, mcp] });
      expect(await hosts.makePrivate(id, 'read')).toMatchObject({ ok: false, code: 'connectFailed', failure: { code: 'permissionDenied' }, exposed: [key, mcp] });
      // the last failure names no folder, which the run still knows
      expect(hosts.operations(id).repair).toMatchObject({ folder: '/home/ci/.damocles', steps: { private: 'done', replace: 'done', connect: 'failed' } });
      expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: true, exposed: [key, mcp] });
      expect(runFixedStage).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['disconnect', 'connect', 'connect', 'connect']);
      const log = hosts.repairLog(id);
      expect(log[0]).toContain('Make private (read) of /home/ci/.damocles on prod-1');
      expect(log.filter((line) => line.endsWith('Try again (read): only the connect is left'))).toHaveLength(2);
      // a repair after that success is a new one
      expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: true, exposed: [] });
      expect(hosts.repairLog(id).join('\n')).not.toContain('ssh/id_ed25519');
    });

    it('says which entries stay until a run says them gone, never logging one or a config file as deleted', async () => {
      const { overlay } = fakeOverlay('connect');
      const config = { secret: 'configTokens', entry: 'mcp.json' };
      const runFixedStage = stages([[JSON.stringify({ kind: 'exposed', ...config }), DELETED[0]!, KEPT, NOT_DELETED], 1], [[KEPT], 'unreachable'], [['{"kind":"exposed","secret":"browserProfile","entry":"browser-profile"}', '{"kind":"privated"}'], 0]);
      const { hosts, id, order } = await refusedHost({ overlay: () => overlay, runFixedStage });
      expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [config, key], kept: [profile] });
      const log = hosts.repairLog(id).join('\n');
      expect(log).toContain('browser-profile (browserProfile) stays: it could not be deleted');
      expect(log).toContain('other accounts could read mcp.json (configTokens), which stays');
      expect(log).not.toMatch(/deleted (?:browser-profile|mcp\.json)/);
      expect(await hosts.makePrivate(id, 'read')).toMatchObject({ ok: false, code: 'connectFailed', exposed: [config, key], kept: [profile] });
      expect(order).toEqual(['disconnect', 'disconnect']);
      expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: true, exposed: [config, key, profile] });
    });

    it('forgets what earlier runs did once the host connects another way', async () => {
      const { overlay } = fakeOverlay('connect');
      const runFixedStage = stages([[DELETED[0]!, '{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/ci/.damocles","reason":"no"}}'], 1], [['{"kind":"privated"}'], 0]);
      const { hosts, id, connections, wiring } = await refusedHost({ overlay: () => overlay, runFixedStage });
      wiring.changed = (hostId) => hosts.hostChanged(hostId);
      expect(await hosts.makePrivate(id, 'read')).toMatchObject({ exposed: [key] });
      await connections.outcome(connections.connect(id, false));
      expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: true, exposed: [] });
    });

    it('keeps the first run\'s lines when a long rerun fills the log', async () => {
      const { overlay } = fakeOverlay('connect');
      const many = Array.from({ length: 60 }, (_, index) => JSON.stringify({ kind: 'exposed', secret: 'mcp', entry: `mcp/oauth/${index}` }));
      const failed = '{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/ci/.damocles","reason":"no"}}';
      const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage: stages([[DELETED[0]!, failed], 1], ...Array.from({ length: 5 }, (): StageRun => [[...many, failed], 1])) });
      for (let run = 0; run < 6; run++) await hosts.makePrivate(id, 'read');
      const log = hosts.repairLog(id);
      expect(log[0]).toContain('Make private (read)');
      expect(log.join('\n')).toContain('deleted ssh/id_ed25519 (sshKey)');
      expect(log.length).toBeLessThanOrEqual(400);
      expect(log.at(-1)).toContain('the stage failed');
    });

    describe('cancelled for the run, whichever step it is in', () => {
      const cancelled = { ok: false, code: 'cancelled', params: {} };

      it('before the stage starts, which then never does', async () => {
        const { overlay } = fakeOverlay('connect');
        let disconnected!: () => void;
        const { hosts, id, runFixedStage, disconnect } = await refusedHost({ overlay: () => overlay });
        disconnect.mockImplementation(() => new Promise<void>((resolve) => (disconnected = resolve)));
        const running = hosts.makePrivate(id, 'write');
        hosts.cancelRepair(id);
        disconnected();
        expect(await running).toEqual(cancelled);
        expect(runFixedStage).not.toHaveBeenCalled();
        expect(hosts.operations(id).repair).toMatchObject({ steps: { stop: 'failed' }, result: cancelled });
        // nothing runs any more
        expect(() => hosts.cancelRepair(id)).not.toThrow();
        expect(() => hosts.cancelRepair('unknown')).toThrow('No saved host');
      });

      it('in the stage, whose ssh ends, and between the stage and the connect, which then never starts, keeping what the stage did', async () => {
        const { overlay } = fakeOverlay('connect');
        const live: { host?: Awaited<ReturnType<typeof refusedHost>> } = {};
        let atEnd = false;
        const runFixedStage = vi.fn((hostId: string, _script: string, onLine?: (line: string) => void) => live.host!.connections.withPrompts(hostId, async (_prompt, signal) => {
          for (const line of DELETED) onLine?.(line);
          if (atEnd) {
            live.host!.hosts.cancelRepair(hostId);
            return { code: 0, lines: DELETED };
          }
          return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new SshConnectError('cancelled', {}, ''))));
        }));
        const made = live.host = await refusedHost({ overlay: () => overlay, runFixedStage });
        const { hosts } = made;
        const running = hosts.makePrivate(made.id, 'read');
        await vi.waitFor(() => expect(runFixedStage).toHaveBeenCalled());
        hosts.cancelRepair(made.id);
        expect(await running).toEqual({ ...cancelled, exposed: [key, mcp] });
        atEnd = true;
        expect(await hosts.makePrivate(made.id, 'read')).toEqual({ ...cancelled, exposed: [key, mcp] });
        expect(hosts.operations(made.id).repair?.steps).toEqual({ private: 'done', replace: 'done', connect: 'failed' });
        expect(hosts.operations(made.id).repair).not.toHaveProperty('connect');
        expect(made.order).toEqual(['disconnect', 'disconnect']);
        // the refusal it started from is the last failure still, so only the connect is left
        expect(await hosts.makePrivate(made.id, 'read')).toEqual({ ok: true, exposed: [key, mcp] });
        expect(runFixedStage).toHaveBeenCalledTimes(2);
      });

      it('in the connect after the stage', async () => {
        const { overlay } = fakeOverlay('connect');
        let drop: ((err: Error) => void) | undefined;
        const { hosts, id, connections } = await refusedHost({ overlay: () => overlay }, () => new Promise((_resolve, reject) => (drop = reject)));
        const running = hosts.makePrivate(id, 'read');
        await vi.waitFor(() => expect(drop).toBeDefined());
        expect(hosts.operations(id).repair).toMatchObject({ steps: { connect: 'running' }, connect: { step: 'connecting' } });
        hosts.cancelRepair(id);
        drop!(new Error('the transport closed'));
        expect(await running).toEqual({ ...cancelled, exposed: [key, mcp] });
        expect(connections.failure(id)?.code).toBe('cancelled');
      });
    });

    it('joins a second call, shows the stage\'s secret and attempt in its snapshot, and ends cancelled when ssh was cancelled', async () => {
      const { overlay, snapshots } = fakeOverlay('connect');
      let fail!: (err: unknown) => void;
      const runFixedStage = vi.fn(() => new Promise<{ readonly code: number | null; readonly lines: readonly string[] }>((_resolve, reject) => (fail = reject)));
      const { hosts, id, connections } = await refusedHost({ overlay: () => overlay, runFixedStage });
      const first = hosts.makePrivate(id, 'read');
      await vi.waitFor(() => expect(runFixedStage).toHaveBeenCalled());
      const second = hosts.makePrivate(id, 'read');
      const prompt = { promptId: 'p9', kind: 'secret', secretKind: 'password', text: "ci@build-01's password:" } as const;
      const attempt = vi.spyOn(connections, 'attempt').mockReturnValue({ attemptId: 'a9', hostId: id, transport: 'ssh', step: 'authenticating', visited: ['authenticating'], notices: [], prompt });
      hosts.hostChanged(id);
      expect(snapshots.at(-1)!.repair).toMatchObject({ prompt: { attemptId: 'a9', ...prompt } });
      const hostKey = { promptId: 'k9', kind: 'hostKey', host: 'build-01', keyType: 'ED25519', fingerprint: 'SHA256:abc' } as const;
      attempt.mockReturnValue({ attemptId: 'a9', hostId: id, transport: 'ssh', step: 'authenticating', visited: ['authenticating'], notices: [], prompt: hostKey });
      expect(hosts.operations(id).repair).toMatchObject({ prompt: { attemptId: 'a9', ...hostKey } });
      fail(new SshConnectError('cancelled', {}, ''));
      const cancelled = { ok: false, code: 'cancelled', params: {} };
      expect(await first).toEqual(cancelled);
      expect(await second).toEqual(cancelled);
      expect(runFixedStage).toHaveBeenCalledTimes(1);
    });

    describe('and start fresh', () => {
      const QUARANTINE = '/home/ci/.damocles-quarantine-20260714-143207';
      const EVIDENCE = { entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 };
      const step = (name: string): string => JSON.stringify({ kind: 'step', step: name });
      const MOVED = [
        step('stop'), '{"kind":"stopping","pids":"4121 4188"}', '{"kind":"killed","pids":"4188"}', step('private'), step('quarantine'),
        JSON.stringify({ kind: 'quarantine', path: QUARANTINE }), JSON.stringify({ kind: 'evidence', evidence: EVIDENCE }),
        '{"kind":"left","secret":"sshKey","entry":"ssh/id_ed25519"}', '{"kind":"moved"}', '{"kind":"deleted","path":"/opt/new/ci/.staging-repair-3.7.0-linux-x64"}',
      ];
      const DONE = [...MOVED, JSON.stringify({ kind: 'quarantined', path: QUARANTINE })];
      // the stage's lines reach main one by one as ssh delivers them, then its exit
      const streamed = (lines: readonly string[], code: number | null, seen?: (line: string) => void) => vi.fn(async (_hostId: string, _script: string, onLine?: (line: string) => void) => {
        for (const line of lines) {
          onLine?.(line);
          seen?.(line);
        }
        return { code, lines };
      });

      it('disconnects first, runs the repair stage with both install folders, shows each step and the quarantine as the lines stream, then connects as the user', async () => {
        const { overlay, snapshots } = fakeOverlay('connect');
        const order: string[] = [];
        let atQuarantine: HostOperations['repair'];
        const runFixedStage = streamed(DONE, 0, (line) => {
          order.push('line');
          if (line.includes('"kind":"quarantine"')) atQuarantine = snapshots.at(-1)?.repair;
        });
        const { hosts, id, store, connections, disconnect } = await refusedHost({ overlay: () => overlay, runFixedStage });
        disconnect.mockImplementation(async () => {
          order.push('disconnect');
        });
        await store.setInstallFolder(id, '/opt/old');
        await store.installFolderSettled(id);
        await store.setInstallFolder(id, '/opt/new');
        const connect = vi.spyOn(connections, 'connect');
        const result = await hosts.makePrivate(id, 'write');
        expect(result).toEqual({ ok: true, exposed: [], quarantine: QUARANTINE, left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }], evidence: EVIDENCE });
        expect(order[0]).toBe('disconnect');
        const script = runFixedStage.mock.calls[0]![1];
        expect(script).toContain('# Make private and start fresh');
        expect(script).toContain("\nD_INSTALL_FOLDER='/opt/new'\nD_PREVIOUS_FOLDER='/opt/old'\n");
        expect(connect).toHaveBeenCalledWith(id, false, { user: true });
        expect(snapshots[0]!.repair).toEqual({ mode: 'write', folder: '/home/ci/.damocles', installFolder: '/opt/new', steps: { stop: 'pending', private: 'pending', quarantine: 'pending', connect: 'pending' } });
        expect(atQuarantine).toMatchObject({ steps: { stop: 'done', private: 'done', quarantine: 'running', connect: 'pending' } });
        expect(snapshots.map((snapshot) => snapshot.repair?.steps)).toEqual(expect.arrayContaining([
          { stop: 'running', private: 'pending', quarantine: 'pending', connect: 'pending' },
          { stop: 'done', private: 'running', quarantine: 'pending', connect: 'pending' },
          { stop: 'done', private: 'done', quarantine: 'done', connect: 'running' },
        ]));
        expect(snapshots.some((snapshot) => snapshot.repair?.quarantine === QUARANTINE && snapshot.repair.steps.quarantine === 'running')).toBe(true);
        expect(hosts.operations(id).repair).toMatchObject({ quarantine: QUARANTINE, steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, result });
        const log = hosts.repairLog(id).join('\n');
        for (const line of ['stopping 4121 4188', 'killed 4188', `moving the folder to ${QUARANTINE}`, 'deleted /opt/new/ci/.staging-repair-3.7.0-linux-x64', 'left in the quarantine: ssh/id_ed25519 (sshKey)', '/home/ci/.damocles/hooks.json could be changed by user bob (ACL)', `moved the folder to ${QUARANTINE}`]) expect(log).toContain(line);
      });

      it('stops at a failure of the stage, marking its step failed, connecting nothing, with the OS for stillRunning', async () => {
        const { overlay } = fakeOverlay('connect');
        const runFixedStage = streamed([step('stop'), '{"kind":"fail","code":"stillRunning","params":{"pids":"4121 4188"}}'], 1);
        const { hosts, id, order } = await refusedHost({ overlay: () => overlay, runFixedStage });
        expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: false, code: 'stillRunning', params: { pids: '4121 4188', os: 'posix' } });
        expect(order).toEqual(['disconnect']);
        expect(hosts.operations(id).repair?.steps).toEqual({ stop: 'failed', private: 'pending', quarantine: 'pending', connect: 'pending' });
      });

      it('keeps the quarantine on a failure after the move', async () => {
        const { overlay } = fakeOverlay('connect');
        const deleteFailed = streamed([...MOVED, JSON.stringify({ kind: 'fail', code: 'deleteFailed', params: { quarantine: QUARANTINE, installFolder: '/opt/new/ci' } })], 1);
        const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage: deleteFailed });
        expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: false, code: 'deleteFailed', params: { quarantine: QUARANTINE, installFolder: '/opt/new/ci' }, quarantine: QUARANTINE, left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }], evidence: EVIDENCE });
        expect(hosts.operations(id).repair?.steps).toEqual({ stop: 'done', private: 'done', quarantine: 'failed', connect: 'pending' });
      });

      describe('carries the git worktrees that moved', () => {
        const at = (id: string): { readonly from: string; readonly to: string } => ({ from: `/home/ci/.damocles/worktrees/app/${id}`, to: `${QUARANTINE}/worktrees/app/${id}` });
        const line = (id: string, cause: string): string => JSON.stringify({ kind: 'worktree', ...at(id), project: '/srv/app', record: `/srv/app/.git/worktrees/${id}`, branch: `damocles/${id}`, cause });
        const planned = [...MOVED.slice(0, MOVED.indexOf('{"kind":"moved"}')), line('x1', 'changed'), line('y1', 'failed'), '{"kind":"moreWorktrees","count":2}', '{"kind":"moved"}'];
        const stream = [...planned, JSON.stringify({ kind: 'reconnected', path: at('y1').to }), JSON.stringify({ kind: 'quarantined', path: QUARANTINE })];
        const of = (id: string): object => ({ ...at(id), project: '/srv/app', record: `/srv/app/.git/worktrees/${id}`, branch: `damocles/${id}` });
        const worktrees = [{ ...of('y1'), state: 'reconnected' }, { ...of('x1'), state: 'review', cause: 'changed' }];

        it('on a success, the reconnected ones first, and logs each', async () => {
          const { overlay } = fakeOverlay('connect');
          const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage: streamed(stream, 0) });
          expect(await hosts.makePrivate(id, 'write')).toMatchObject({ ok: true, worktrees, moreWorktrees: 2 });
          const log = hosts.repairLog(id).join('\n');
          for (const said of [
            `git worktree ${at('x1').from} of /srv/app (branch damocles/x1) moves to ${at('x1').to}, its record locked for review: changed`,
            `git worktree ${at('y1').from} of /srv/app (branch damocles/y1) moves to ${at('y1').to}, its record locked until it names the new place`,
            '2 more git worktrees move',
            `reconnected the git worktree ${at('y1').to}`,
          ]) expect(log).toContain(said);
        });

        it('on a failed connect after the move', async () => {
          const { overlay } = fakeOverlay('connect');
          const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage: streamed(stream, 0) }, async () => {
            throw new SshConnectError('permissionDenied', {}, '');
          });
          expect(await hosts.makePrivate(id, 'write')).toMatchObject({ ok: false, code: 'connectFailed', worktrees, moreWorktrees: 2 });
        });

        it('on a stage whose transport failed right after the move, each still for review', async () => {
          const { overlay } = fakeOverlay('connect');
          const { hosts, id } = await refusedHost({
            overlay: () => overlay,
            runFixedStage: vi.fn(async (_hostId: string, _script: string, onLine?: (line: string) => void) => {
              for (const sent of planned) onLine?.(sent);
              throw new SshConnectError('unreachable', {}, '');
            }),
          });
          expect(await hosts.makePrivate(id, 'write')).toMatchObject({ ok: false, code: 'connectFailed', quarantine: QUARANTINE, worktrees: [{ ...of('x1'), state: 'review', cause: 'changed' }, { ...of('y1'), state: 'review', cause: 'failed' }], moreWorktrees: 2 });
        });
      });

      it('keeps the quarantine when the connect after the move fails', async () => {
        const { overlay } = fakeOverlay('connect');
        const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage: streamed(DONE, 0) }, async () => {
          throw new SshConnectError('permissionDenied', {}, '');
        });
        expect(await hosts.makePrivate(id, 'write')).toMatchObject({ ok: false, code: 'connectFailed', failure: { code: 'permissionDenied' }, quarantine: QUARANTINE, left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }], evidence: EVIDENCE });
        expect(hosts.operations(id).repair).toMatchObject({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'failed' }, connect: { step: 'failed', visited: ['connecting'] }, versionsDeleted: true });
      });

      describe('goes on from the run before it on Try again', () => {
        const move = { quarantine: QUARANTINE, left: [key], evidence: EVIDENCE };
        const deleteFailed = JSON.stringify({ kind: 'fail', code: 'deleteFailed', params: { quarantine: QUARANTINE, installFolder: '/opt/new/ci' } });
        const planned = MOVED.slice(0, MOVED.indexOf('{"kind":"moved"}'));

        it.each([
          ['failed on its server versions', [[...MOVED, deleteFailed], 1]],
          ['was killed', [MOVED, null]],
          ['lost its connection', [MOVED, 'unreachable']],
          ['did not connect', [DONE, 0]],
        ] as const)('only connecting when that run moved the folder and then %s, with its move in the result', async (_ended, run) => {
          const { overlay } = fakeOverlay('connect');
          const runFixedStage = stages(run);
          const complete = run[1] === 0;
          const { hosts, id, order } = await refusedHost({ overlay: () => overlay, runFixedStage }, complete ? fails('timedOut') : undefined);
          expect(await hosts.makePrivate(id, 'write')).toMatchObject({ ok: false, ...move });
          order.length = 0;
          expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: true, exposed: [], ...move });
          expect(order).toEqual(['connect']);
          expect(runFixedStage).toHaveBeenCalledTimes(1);
          // versions a run could not delete, or never said it did, are not shown as deleted by the run that only connects
          expect(hosts.operations(id).repair).toEqual({ mode: 'write', folder: '/home/ci/.damocles', quarantine: QUARANTINE, ...(complete ? { versionsDeleted: true } : {}), steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, connect: { step: 'connected', visited: ['connecting'] }, result: expect.anything() });
        });

        it('still names the install folder whose versions it deleted once the host\'s settings name another', async () => {
          const { overlay } = fakeOverlay('connect');
          const { hosts, id, store } = await refusedHost({ overlay: () => overlay, runFixedStage: stages([DONE, 0]) }, fails('timedOut'));
          await store.setInstallFolder(id, '/opt/new');
          await hosts.makePrivate(id, 'write');
          await store.setInstallFolder(id, '/opt/other');
          expect(await hosts.makePrivate(id, 'write', true)).toMatchObject({ ok: true });
          expect(hosts.operations(id).repair).toMatchObject({ installFolder: '/opt/new', versionsDeleted: true });
        });

        it('never runs the stage again on Try again, whatever that connect was refused for: the fresh folder moves only once its own repair is confirmed', async () => {
          const { overlay } = fakeOverlay('connect');
          const marker = JSON.stringify({ kind: 'evidence', evidence: { ...EVIDENCE, entry: '/home/ci/.damocles/server/repair-pending', whoName: 'ci' } });
          const second = [...DONE.map((line) => line.replaceAll(QUARANTINE, `${QUARANTINE}-2`)).filter((line) => !line.includes('"evidence"') && !line.includes('"left"'))];
          second.splice(second.indexOf('{"kind":"moved"}'), 0, marker);
          const runFixedStage = stages([DONE, 0], [[step('stop'), '{"kind":"fail","code":"stillRunning","params":{"pids":"7"}}'], 1], [second, 0]);
          const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage }, fails('timedOut', 'folderNotPrivate', 'folderNotPrivate'));
          await hosts.makePrivate(id, 'write');
          for (const _again of [1, 2]) expect(await hosts.makePrivate(id, 'write', true)).toMatchObject({ code: 'connectFailed', failure: { code: 'folderNotPrivate' }, ...move });
          expect(runFixedStage).toHaveBeenCalledTimes(1);
          expect(await hosts.makePrivate(id, 'write')).toMatchObject({ code: 'stillRunning', ...move });
          expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: true, exposed: [], ...move });
          expect(runFixedStage).toHaveBeenCalledTimes(3);
          expect(hosts.repairLog(id).join('\n')).toContain(`moved the folder to ${QUARANTINE}-2`);
        });

        it.each(['absent', 'already'])('takes the planned move of a run the connection cut off right before it said so, once the stage answers %s', async (kind) => {
          const { overlay } = fakeOverlay('connect');
          const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage: stages([planned, 'unreachable'], [[step('stop'), JSON.stringify({ kind })], 0]) });
          const cut = await hosts.makePrivate(id, 'write');
          expect(cut).toMatchObject({ ok: false, code: 'connectFailed', failure: { code: 'unreachable' } });
          expect(cut).not.toHaveProperty('quarantine');
          expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: true, exposed: [], ...move });
        });

        it('names what the read repair before it deleted, and the evidence that stopped that one, not the marker the stage then finds', async () => {
          const { overlay } = fakeOverlay('connect');
          const notMade = '{"kind":"fail","code":"notMadePrivate","params":{"folder":"/home/ci/.damocles","reason":"no"}}';
          const full = JSON.stringify({ kind: 'fail', code: 'needsFullRepair', params: { ...READ, ...EVIDENCE, exposure: 'write' } });
          const marker = JSON.stringify({ kind: 'evidence', evidence: { ...EVIDENCE, entry: '/home/ci/.damocles/server/repair-pending', whoName: 'ci' } });
          // the profile that could not be deleted is still in the folder that moves
          const marked = DONE.flatMap((line) => (line.includes('"evidence"') ? [marker, '{"kind":"left","secret":"browserProfile","entry":"browser-profile"}'] : [line]));
          const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage: stages([[DELETED[1]!, KEPT, notMade], 1], [[full], 1], [[step('stop'), step('private'), '{"kind":"heldOpen"}'], 'cancelled'], [marked, 0]) });
          expect(await hosts.makePrivate(id, 'read')).toMatchObject({ code: 'notMadePrivate', exposed: [mcp], kept: [profile] });
          expect(await hosts.makePrivate(id, 'read')).toMatchObject({ code: 'needsFullRepair', exposed: [mcp], kept: [profile] });
          expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: false, code: 'cancelled', params: {}, exposed: [mcp], kept: [profile], heldOpen: true });
          expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: true, exposed: [mcp], heldOpen: true, ...move, left: [profile, key] });
        });
      });

      it('says that the folder was private already when the refusal was out of date, and only connects, on Try again too', async () => {
        const { overlay } = fakeOverlay('connect');
        const runFixedStage = stages([[step('stop'), '{"kind":"already"}'], 0]);
        const { hosts, id, order } = await refusedHost({ overlay: () => overlay, runFixedStage }, fails('timedOut'));
        expect(await hosts.makePrivate(id, 'write')).toMatchObject({ ok: false, code: 'connectFailed' });
        expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: true, exposed: [], already: true });
        expect(order).toEqual(['disconnect', 'connect', 'connect']);
      });

      describe('carries that another account may still change the permissions (Windows)', () => {
        const HELD = [...DONE.slice(0, 4), '{"kind":"heldOpen"}', ...DONE.slice(4)];
        const AFTER = HELD.slice(0, -1);
        const BEFORE = HELD.slice(0, HELD.indexOf('{"kind":"moved"}'));
        const moved = { heldOpen: true, quarantine: QUARANTINE, left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }], evidence: EVIDENCE };
        const refused = async (): Promise<void> => {
          throw new SshConnectError('permissionDenied', {}, '');
        };
        // the stage's exit, or the failure of its transport once the lines arrived
        const ended = async (lines: readonly string[], end: number | null | 'unreachable' | 'cancelled', connect?: () => Promise<void>) => {
          const { overlay } = fakeOverlay('connect');
          const runFixedStage = vi.fn(async (_hostId: string, _script: string, onLine?: (line: string) => void) => {
            for (const line of lines) onLine?.(line);
            if (typeof end === 'string') throw new SshConnectError(end, {}, '');
            return { code: end, lines };
          });
          const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage }, connect, 'windows');
          return { result: await hosts.makePrivate(id, 'write'), log: hosts.repairLog(id).join('\n') };
        };

        it('with the move on a success, and logs it', async () => {
          const { result, log } = await ended(HELD, 0);
          expect(result).toEqual({ ok: true, exposed: [], ...moved });
          expect(log).toContain('another account may hold a handle that changes the permissions');
        });

        it.each([
          ['deleteFailed', [...AFTER, JSON.stringify({ kind: 'fail', code: 'deleteFailed', params: { quarantine: QUARANTINE, installFolder: '/opt/new/ci' } })], 1, undefined],
          ['stageFailed', AFTER, null, undefined],
          ['connectFailed', AFTER, 'unreachable', undefined],
          ['cancelled', AFTER, 'cancelled', undefined],
          ['connectFailed', HELD, 0, refused],
        ] as const)('with the move on %s after it', async (code, lines, end, connect) => {
          expect((await ended(lines, end, connect)).result).toMatchObject({ ok: false, code, ...moved });
        });

        it.each([
          ['daemonRunning', [...BEFORE, '{"kind":"fail","code":"daemonRunning","params":{}}'], 1],
          ['cancelled', BEFORE, 'cancelled'],
        ] as const)('beside the params of %s before the move', async (code, lines, end) => {
          expect((await ended(lines, end)).result).toEqual({ ok: false, code, params: {}, heldOpen: true });
        });

        it('and not once another repair finished first', async () => {
          expect((await ended([...BEFORE, '{"kind":"already"}'], 0)).result).toEqual({ ok: true, exposed: [], already: true });
        });
      });

      it('runs the Windows stage on a Windows host, naming taskkill\'s OS for stillRunning', async () => {
        const runFixedStage = streamed([step('stop'), '{"kind":"fail","code":"stillRunning","params":{"pids":"4121"}}'], 1);
        const { hosts, id } = await refusedHost({ runFixedStage }, async () => undefined, 'windows');
        expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: false, code: 'stillRunning', params: { pids: '4121', os: 'win32' } });
        expect(runFixedStage.mock.calls[0]![1]).toContain("\n$D_SECRETS = 'sshKeys:ssh;");
      });

      it('feeds the e2e hook\'s lines to the parser in place of the stage, running no ssh', async () => {
        const runFixedStage = streamed([], 0);
        const { hosts, id } = await refusedHost({ runFixedStage, e2eRepairStage: { code: 1, lines: [step('stop'), '{"kind":"fail","code":"stillRunning","params":{"pids":"4121 4188"}}'] } });
        expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: false, code: 'stillRunning', params: { pids: '4121 4188', os: 'posix' } });
        expect(runFixedStage).not.toHaveBeenCalled();
      });

      it('drops the host\'s repair when the host is forgotten', async () => {
        const { overlay } = fakeOverlay('connect');
        const { hosts, id } = await refusedHost({ overlay: () => overlay, runFixedStage: streamed(DONE, 0) });
        await hosts.makePrivate(id, 'write');
        expect(hosts.operations(id).repair?.mode).toBe('write');
        await hosts.forget(id);
        expect(() => hosts.operations(id)).toThrow('No saved host');
        expect(hosts.repairLog(id)).toEqual([]);
      });
    });

    it('drops the host\'s repair when the host is forgotten', async () => {
      const { overlay } = fakeOverlay('connect');
      const { hosts, id } = await refusedHost({ overlay: () => overlay });
      await hosts.makePrivate(id, 'read');
      expect(hosts.operations(id).repair).toBeDefined();
      await hosts.forget(id);
      expect(() => hosts.operations(id)).toThrow('No saved host');
      expect(hosts.repairLog(id)).toEqual([]);
    });
  });

  it('marks a run whose call threw as failed, and forgets a forgotten host\'s runs', async () => {
    const { overlay } = fakeOverlay('settings');
    const connection = {
      features: ['control.shutdownForRemoval'],
      control: { request: vi.fn(async () => { throw new Error('the request timed out'); }) },
      onClose: () => ({ dispose: () => undefined }),
      onLost: () => ({ dispose: () => undefined }),
    } as unknown as RemoteConnection;
    const { hosts, store } = await setup({ overlay: () => overlay, connection: () => connection });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.savePlatform(id, { os: 'linux' });
    await expect(hosts.removeServer(id, { removeKey: false, disableLinger: false })).rejects.toThrow('timed out');
    expect(hosts.operations(id).removal).toEqual({ failed: true });
    await hosts.forget(id);
    expect(() => hosts.operations(id)).toThrow('No saved host');
  });

  it('tells a refused check verifyRefused only when the daemon\'s welcome lists ssh.installAuthorizedKey.unsafePath', async () => {
    const base = keySetupOf(path.join(userData, 'ssh'));
    // the key pair as keySetupOf makes it, then a check sshd refuses
    const keySetup: RemoteHostsDeps['keySetup'] = { ...base, run: (async (spec, options) => (spec.file === '/usr/bin/ssh' ? { exit: { code: 255, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from('Permission denied (publickey).') } : base.run(spec, options))) as RemoteHostsDeps['keySetup']['run'] };
    const outcome = async (features: readonly string[], alias: string, os: 'linux' | 'win32' = 'linux') => {
      const request = vi.fn(async (): Promise<InstallKeyResult> => ({ result: 'installed', path: '/home/dev/.ssh/authorized_keys' }));
      const connection = { features, control: { request }, onClose: () => ({ dispose: () => undefined }) } as unknown as RemoteConnection;
      const { hosts, store } = await setup({ connection: () => connection, keySetup });
      const added = await store.addHost({ destination: { kind: 'alias', alias }, name: alias });
      if (!added.ok) throw new Error('setup');
      await store.savePlatform(added.host.id, { os });
      return hosts.setUpPasswordless(added.host.id);
    };
    const both = ['ssh.installAuthorizedKey', 'ssh.installAuthorizedKey.unsafePath'];
    expect(await outcome(both, 'prod-a')).toEqual({ ok: false, step: 'verify', code: 'verifyRefused', params: {} });
    expect(await outcome(['ssh.installAuthorizedKey'], 'prod-b')).toEqual({ ok: false, step: 'verify', code: 'verifyFailed', params: {} });
    // a Windows daemon judges no folders, so its refusal claims none were checked
    expect(await outcome(both, 'win-c', 'win32')).toEqual({ ok: false, step: 'verify', code: 'verifyFailed', params: {} });
  });

  it('keeps the latest setup\'s steps, result, install reply and ssh -v output for Show log, per host, and Forget drops it', async () => {
    const base = keySetupOf(path.join(userData, 'ssh'));
    const stderr = 'debug1: Sending env LANG = C\ndebug1: Next authentication method: publickey\ndev@prod: Permission denied (publickey).\n';
    const keySetup: RemoteHostsDeps['keySetup'] = { ...base, run: (async (spec, options) => (spec.file === '/usr/bin/ssh' ? { exit: { code: 255, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr) } : base.run(spec, options))) as RemoteHostsDeps['keySetup']['run'] };
    const unsafePath = { path: '/home/dev', problem: 'writable', mode: 0o777 } as const;
    const request = vi.fn(async (): Promise<InstallKeyResult> => ({ result: 'installed', path: '/home/dev/.ssh/authorized_keys', unsafePath }));
    const connection = { features: ['ssh.installAuthorizedKey', 'ssh.installAuthorizedKey.unsafePath'], control: { request }, onClose: () => ({ dispose: () => undefined }) } as unknown as RemoteConnection;
    const { hosts, store } = await setup({ connection: () => connection, keySetup });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod' }, name: 'prod' });
    const other = await store.addHost({ destination: { kind: 'alias', alias: 'prod-2' }, name: 'prod-2' });
    if (!added.ok || !other.ok) throw new Error('setup');
    await store.savePlatform(added.host.id, { os: 'linux' });
    expect(hosts.setupReport(added.host.id)).toBeUndefined();
    const before = Date.now();
    await hosts.setUpPasswordless(added.host.id);
    const report = hosts.setupReport(added.host.id)!;
    expect(report).toEqual({
      at: expect.any(Number),
      steps: { generate: 'done', install: 'done', verify: 'failed' },
      result: { ok: false, step: 'verify', code: 'unsafeWritable', params: { path: '/home/dev', command: "chmod go-w '/home/dev'" } },
      installed: { result: 'installed', path: '/home/dev/.ssh/authorized_keys', unsafePath },
      check: { exit: 255, output: 'debug1: Next authentication method: publickey\ndev@prod: Permission denied (publickey).\n' },
    });
    expect(report.at).toBeGreaterThanOrEqual(before);
    expect(hosts.setupReport(other.host.id)).toBeUndefined();
    // a run that never reached the daemon still says where it stopped
    const offline = await setup({ connection: () => undefined, keySetup });
    const away = await offline.store.addHost({ destination: { kind: 'alias', alias: 'away' }, name: 'away' });
    if (!away.ok) throw new Error('setup');
    await offline.hosts.setUpPasswordless(away.host.id);
    expect(offline.hosts.setupReport(away.host.id)).toMatchObject({ steps: { generate: 'pending', install: 'failed', verify: 'pending' }, result: { ok: false, step: 'install', code: 'notConnected' } });
    expect(offline.hosts.setupReport(away.host.id)).not.toHaveProperty('check');
    // a run whose setup threw replaces the previous report, with the step it stopped in failed
    vi.spyOn(store, 'recordInstalledKey').mockRejectedValueOnce(new Error('EACCES'));
    await expect(hosts.setUpPasswordless(added.host.id)).rejects.toThrow('EACCES');
    expect(hosts.setupReport(added.host.id)).toEqual({
      at: expect.any(Number),
      steps: { generate: 'done', install: 'failed', verify: 'pending' },
      result: { ok: false, step: 'install', code: 'installFailed', params: {} },
    });
    await hosts.forget(added.host.id);
    expect(hosts.setupReport(added.host.id)).toBeUndefined();
  });

  it('tells an install whose connection closed (notConnected) from one the daemon answered with an error (installFailed)', async () => {
    const folder = path.join(userData, 'ssh');
    fs.mkdirSync(folder);
    const keySetup = keySetupOf(folder);
    const outcome = async (closes: boolean) => {
      const closeListeners = new Set<(reason: string) => void>();
      const connection = {
        features: ['ssh.installAuthorizedKey'],
        control: { request: vi.fn(async () => {
          if (!closes) throw new Error('EROFS: read-only file system');
          for (const listener of closeListeners) listener('the socket closed');
          throw new Error('the socket closed');
        }) },
        onClose: (listener: (reason: string) => void) => {
          closeListeners.add(listener);
          return { dispose: () => { closeListeners.delete(listener); } };
        },
      } as unknown as RemoteConnection;
      const { hosts, store } = await setup({ connection: () => connection, keySetup });
      const added = await store.addHost({ destination: { kind: 'alias', alias: `prod-${closes ? 'a' : 'b'}` }, name: `prod-${closes ? 'a' : 'b'}` });
      if (!added.ok) throw new Error('setup');
      const result = await hosts.setUpPasswordless(added.host.id);
      expect(closeListeners.size).toBe(0);
      return result;
    };
    expect(await outcome(true)).toEqual({ ok: false, step: 'install', code: 'notConnected', params: {} });
    expect(await outcome(false)).toEqual({ ok: false, step: 'install', code: 'installFailed', params: {} });
  });

  it('lets go of its close listeners when the daemon refuses to shut down, so a later drop is an ordinary one', async () => {
    const disconnect = vi.fn();
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    };
    const connection = {
      features: ['control.shutdownForRemoval'],
      control: { request: vi.fn(async () => { throw new Error('the request timed out'); }) },
      onClose: subscribe,
      onLost: subscribe,
    } as unknown as RemoteConnection;
    const { hosts, store } = await setup({ connection: () => connection, disconnect });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await store.savePlatform(added.host.id, { os: 'linux' });
    await expect(hosts.removeServer(added.host.id, { removeKey: false, disableLinger: false })).rejects.toThrow('timed out');
    expect(listeners.size).toBe(0);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('forgets a host: disconnects it, deletes its remembered answers and local data, then its record', async () => {
    const order: string[] = [];
    const { hosts, store } = await setup({
      disconnect: async () => void order.push('disconnect'),
      deleteRememberedSecrets: async () => { order.push('secrets'); },
      forgetLocalData: async () => { order.push('local'); },
    });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await hosts.forget(added.host.id);
    expect(order).toEqual(['disconnect', 'secrets', 'local']);
    expect(store.hosts()).toEqual([]);
  });

  it('hands the local data step the host\'s running setup, which ends once the host is disconnected', async () => {
    let refuse!: (err: Error) => void;
    const request = vi.fn(() => new Promise<InstallKeyResult>((_resolve, reject) => (refuse = reject)));
    const connection = { features: ['ssh.installAuthorizedKey'], control: { request }, onClose: () => ({ dispose: () => undefined }) } as unknown as RemoteConnection;
    let setupEnded = false;
    const seen: boolean[] = [];
    const forgetLocalData = vi.fn(async (_hostId: string, setupSettled: Promise<void>) => {
      await setupSettled;
      seen.push(setupEnded);
    });
    const disconnect = vi.fn(async () => refuse(new Error('The connection closed')));
    const { hosts, store } = await setup({ connection: () => connection, keySetup: keySetupOf(path.join(userData, 'ssh')), forgetLocalData, disconnect });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const running = hosts.setUpPasswordless(added.host.id);
    void running.then(() => { setupEnded = true; });
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    await hosts.forget(added.host.id);
    expect(seen).toEqual([true]);
    expect(await running).toMatchObject({ ok: false, step: 'install' });
  });

  it('hands the local data step a setup started while the host was being disconnected', async () => {
    const request = vi.fn(() => new Promise<InstallKeyResult>((resolve) => setTimeout(() => resolve({ result: 'installed', path: '/home/dev/.ssh/authorized_keys' }), 50)));
    const connection = { features: ['ssh.installAuthorizedKey'], control: { request }, onClose: () => ({ dispose: () => undefined }) } as unknown as RemoteConnection;
    let setupEnded = false;
    const seen: boolean[] = [];
    const forgetLocalData = vi.fn(async (_hostId: string, setupSettled: Promise<void>) => {
      await setupSettled;
      seen.push(setupEnded);
    });
    const started: { hosts?: RemoteHosts } = {};
    const disconnect = vi.fn(async (hostId: string) => {
      void started.hosts!.setUpPasswordless(hostId).then(() => { setupEnded = true; });
    });
    const { hosts, store } = await setup({ connection: () => connection, keySetup: keySetupOf(path.join(userData, 'ssh')), forgetLocalData, disconnect });
    started.hosts = hosts;
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await hosts.forget(added.host.id);
    expect(seen).toEqual([true]);
  });

  it('asks about the host\'s unsaved editor text before anything goes, and closes its tabs once its record is gone', async () => {
    const order: string[] = [];
    const { hosts, store } = await setup({
      confirmCloseTabs: async (hostIds) => {
        order.push(`confirm ${hostIds.join(' ')}`);
        return () => void order.push(`close, ${store.hosts().length} hosts left`);
      },
      disconnect: async () => void order.push('disconnect'),
      forgetLocalData: async () => { order.push('local'); },
    });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await hosts.forget(added.host.id);
    expect(order).toEqual([`confirm ${added.host.id}`, 'disconnect', 'local', 'close, 0 hosts left']);
  });

  it('stops before anything goes when the user cancels a question about unsaved editor text, and settles without an error', async () => {
    const disconnect = vi.fn();
    const deleteRememberedSecrets = vi.fn(async () => undefined);
    const forgetLocalData = vi.fn(async () => undefined);
    const { hosts, store } = await setup({ confirmCloseTabs: async () => undefined, disconnect, deleteRememberedSecrets, forgetLocalData });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await expect(hosts.forget(added.host.id)).resolves.toBeUndefined();
    expect(disconnect).not.toHaveBeenCalled();
    expect(deleteRememberedSecrets).not.toHaveBeenCalled();
    expect(forgetLocalData).not.toHaveBeenCalled();
    expect(store.hosts().map((host) => host.id)).toEqual([added.host.id]);
  });

  it('keeps the host\'s tabs open when a step failed, since the host still shows', async () => {
    const close = vi.fn();
    const { hosts, store } = await setup({ confirmCloseTabs: async () => close, deleteRememberedSecrets: async () => { throw new Error('keyring locked'); } });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await expect(hosts.forget(added.host.id)).rejects.toThrow('keyring locked');
    expect(close).not.toHaveBeenCalled();
  });

  // Forget host needs no engine: a halted one refuses every request, holds no browser context, and the profile still goes.
  it('forgets every local datum and the record of a host while the engine is halted', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const releaseBrowser = vi.fn(() => Promise.reject(new Error('The Damocles engine is not running')));
    const deleteRememberedSecrets = vi.fn(async () => undefined);
    const folders = (hostId: string) => ({ mirror: path.join(userData, 'remote', hostId), profile: path.join(userData, 'browser-profiles', `ssh+${hostId}`) });
    const { hosts, store } = await setup({
      deleteRememberedSecrets,
      forgetLocalData: (hostId, setupSettled) => forgetHostData({
        dropEngine: async () => undefined,
        exitControlMaster: async () => undefined,
        mirrorIdle: async () => undefined,
        mirrorFolder: folders(hostId).mirror,
        forgetPorts: () => undefined,
        engineHalted: () => true,
        releaseBrowser,
        profileFolder: folders(hostId).profile,
        forgetChats: () => undefined,
        forgetRemoteState: () => state.forgetAuthority(`ssh+${hostId}`),
        forgetForgeBindings: async () => undefined,
        forgetThemeLooks: async () => undefined,
        setupSettled,
        keyFile: path.join(userData, 'ssh', `id_ed25519-${hostId}`),
        log: () => undefined,
      }),
    });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const { id } = added.host;
    for (const folder of Object.values(folders(id))) fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(path.join(userData, 'ssh'));
    fs.writeFileSync(path.join(userData, 'ssh', `id_ed25519-${id}`), 'private');
    await state.setLastChats(`ssh+${id}`, [{ projectKey: `ssh+${id}|/srv/app`, sessionId: 's1' }]);
    await hosts.forget(id);
    expect(releaseBrowser).not.toHaveBeenCalled();
    expect(deleteRememberedSecrets).toHaveBeenCalledWith(id);
    for (const folder of Object.values(folders(id))) expect(fs.existsSync(folder)).toBe(false);
    expect(fs.readdirSync(path.join(userData, 'ssh'))).toEqual([]);
    expect(state.lastChats(`ssh+${id}`)).toEqual([]);
    expect(store.hosts()).toEqual([]);
  });

  it('keeps the records after a failed step, runs the steps after it, and finishes on a second Forget host', async () => {
    let failing = true;
    const forgotten: string[] = [];
    const deleteRememberedSecrets = vi.fn(async (hostId: string) => {
      if (failing) throw new Error('keyring locked');
      forgotten.push(`secrets ${hostId}`);
    });
    const { hosts, store } = await setup({ deleteRememberedSecrets, forgetLocalData: async (hostId) => void forgotten.push(`local ${hostId}`) });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await expect(hosts.forget(added.host.id)).rejects.toThrow('keyring locked');
    expect(forgotten).toEqual([`local ${added.host.id}`]);
    expect(store.hosts().map((host) => host.id)).toEqual([added.host.id]);
    failing = false;
    await hosts.forget(added.host.id);
    expect(forgotten).toEqual([`local ${added.host.id}`, `secrets ${added.host.id}`, `local ${added.host.id}`]);
    expect(store.hosts()).toEqual([]);
  });

  it('forgets a connecting host: its attempt in flight ends and its connection state goes', async () => {
    const order: string[] = [];
    const { hosts, store, connections } = await setup({
      disconnect: async () => void order.push('disconnect'),
      deleteRememberedSecrets: async () => { order.push('secrets'); },
    });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    connections.connect(added.host.id, false);
    const forget = vi.spyOn(connections, 'forget').mockImplementation((hostId) => {
      order.push('connections');
      forget.mockRestore();
      connections.forget(hostId);
    });
    await hosts.forget(added.host.id);
    expect(order).toEqual(['disconnect', 'connections', 'secrets']);
    expect(connections.attempt(added.host.id)).toBeUndefined();
  });

  it('refuses a saved part the rules no longer accept before ssh starts, and leaves out only the options Damocles sets', () => {
    const log = vi.fn();
    expect(sshDestination({ kind: 'address', host: 'h', options: [{ name: 'Port', value: '22' }, { name: 'Compression', value: 'yes' }, { name: 'ServerAliveInterval', value: '0' }] }, log))
      .toEqual({ kind: 'address', host: 'h', port: 22, options: [{ name: 'Compression', value: 'yes' }] });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ServerAliveInterval'));
    const refusal = (destination: Parameters<typeof sshDestination>[0]): unknown => {
      try {
        sshDestination(destination, log);
      } catch (err) {
        return failureOf(err);
      }
      return undefined;
    };
    for (const [destination, setting] of [
      [{ kind: 'address', host: 'h', options: [{ name: 'ProxyCommand', value: 'evil' }] }, 'ProxyCommand'],
      [{ kind: 'address', host: 'h', options: [{ name: 'IdentityFile', value: 'key.pem' }] }, 'IdentityFile'],
      [{ kind: 'address', host: 'h', user: 'alice', options: [{ name: 'User', value: 'bob' }] }, 'User'],
      [{ kind: 'address', host: 'h', user: 'a;b', options: [] }, 'User'],
      [{ kind: 'alias', alias: '-oProxyCommand=x' }, 'alias'],
    ] as const) {
      const failure = refusal(destination) as ConnectFailure;
      expect(failure, setting).toEqual({ code: 'destinationRefused', params: { setting } });
      expect(permanentFailureOf(failure)).toBe('destination');
    }
  });

  it('shows the watch limit notice on the card of the host whose watcher ran out on this connection', async () => {
    const notice = { code: 'watchLimit', params: { project: 'app', suggested: 524288 } };
    const asked: string[] = [];
    const { hosts, store } = await setup({ watchLimit: (key) => (asked.push(key), notice) });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(hosts.cards()[0]!.notices).toEqual([notice]);
    expect(asked[0]).toBe(`ssh+${added.host.id}`);
  });

  it('shows the shared home notice on the card of the host whose daemon named other machines on this connection', async () => {
    const notice = { code: 'sharedHome', params: { hosts: 'lab-03' } };
    const { hosts, store } = await setup({ sharedHome: (key) => (key.startsWith('ssh+') ? notice : undefined) });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(hosts.cards()[0]!.notices).toEqual([notice]);
  });

  it('shows the server in use notice on the card of the host whose older daemon other computers keep on this connection', async () => {
    const notice = { code: 'serverInUse', params: { version: '3.6.9', devices: 2 } };
    const { hosts, store } = await setup({ serverInUse: (key) => (key.startsWith('ssh+') ? notice : undefined) });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(hosts.cards()[0]!.notices).toEqual([notice]);
  });

  it('shows the host\'s pending switch on its card and in the shell, offers Check for updates on both only while the updater runs, and runs the Update section\'s actions on that host', async () => {
    const update = { source: 'compatible', phase: 'waiting', serverVersion: '3.6.9', targetVersion: '3.7.0', runningAgents: 1, runningTerminals: 2, terminalsSurvive: false, otherDevices: 1, waitingSince: 1 } as const;
    let updater = true;
    const updateAction = vi.fn(async () => undefined);
    const { hosts, store } = await setup({ update: (key) => (key.startsWith('ssh+') ? update : undefined), canCheckForUpdates: () => updater, updateAction });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(hosts.cards()[0]).toMatchObject({ update, canCheckForUpdates: true });
    expect(hosts.shellHosts()[0]).toMatchObject({ update, canCheckForUpdates: true });
    updater = false;
    expect(hosts.cards()[0]!.canCheckForUpdates).toBeUndefined();
    expect(hosts.shellHosts()[0]!.canCheckForUpdates).toBeUndefined();
    await hosts.updateAction(added.host.id, 'switchNow');
    expect(updateAction).toHaveBeenCalledWith(added.host.id, 'switchNow');
    await expect(hosts.updateAction('no-such-host', 'switchNow')).rejects.toThrow('No saved host');
  });

  it('publishes a host whose daemon is of another protocol as not connected, with no failure or reconnect phase, on every surface', async () => {
    const update = { source: 'otherProtocol', phase: 'appOutdated', outdated: 'runs', serverVersion: '3.9.0', targetVersion: '3.7.0', runningAgents: 0, runningTerminals: 0, terminalsSurvive: true, waitingSince: 1 } as const;
    let source: 'otherProtocol' | 'compatible' = 'otherProtocol';
    const reconnect = { phase: 'failed', since: 1, code: 'install' } as const;
    const { hosts, store, connections } = await setup({ state: () => 'failed', update: () => ({ ...update, source }), reconnect: () => reconnect });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    vi.spyOn(connections, 'failure').mockReturnValue({ code: 'handshakeFailed', params: {} });
    expect(hosts.connectionOf(added.host.id)).toBe('offline');
    expect(hosts.shellHosts()[0]).toMatchObject({ connection: 'offline' });
    expect(hosts.shellHosts()[0]!.reconnect).toBeUndefined();
    expect(hosts.cards()[0]).toMatchObject({ connection: 'offline' });
    expect(hosts.cards()[0]!.failure).toBeUndefined();
    expect(hosts.cards()[0]!.reconnect).toBeUndefined();
    expect(hosts.entries()[0]!.connection).toBe('offline');
    expect(hosts.standingFailure(added.host.id)).toBeUndefined();
    source = 'compatible';
    expect(hosts.standingFailure(added.host.id)).toEqual({ code: 'handshakeFailed', params: {} });
    expect(hosts.shellHosts()[0]).toMatchObject({ connection: 'failed', reconnect });
    expect(hosts.cards()[0]).toMatchObject({ connection: 'failed', failure: { code: 'handshakeFailed' }, reconnect });
  });

  it('lets the latest attempt\'s failure stand only while the host shows it: not once cancelled, disconnected or while a new attempt runs', async () => {
    let state: 'offline' | 'connecting' | 'failed' = 'failed';
    const outcomes = [new SshConnectError('glibcxxMissing', {}, ''), new SshConnectError('cancelled', {}, '')];
    const { hosts, store, connections } = await setup({ state: () => state }, () => (outcomes.length > 0 ? Promise.reject(outcomes.shift()!) : new Promise(() => undefined)));
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const { id } = added.host;
    const attempt = (): Promise<void> => connections.outcome(connections.connect(id, false))!.catch(() => undefined);
    expect(hosts.standingFailure(id)).toBeUndefined();
    await attempt();
    expect(hosts.standingFailure(id)).toEqual({ code: 'glibcxxMissing', params: {} });
    state = 'offline';
    expect(hosts.standingFailure(id)).toBeUndefined();
    state = 'failed';
    await attempt();
    expect(hosts.standingFailure(id)).toBeUndefined();
    state = 'connecting';
    void attempt();
    expect(hosts.standingFailure(id)).toBeUndefined();
  });

  it('lists a host\'s terminals with whether this window can open each, and opens one through this window\'s terminals', async () => {
    const live = [{ id: 'term-1', pid: 1, cols: 80, rows: 24 }, { id: 'term-2', pid: 2, cols: 80, rows: 24 }];
    const connection = {
      control: { request: vi.fn(async () => ({ runs: [
        { kind: 'terminal', id: 'term-1', projectKey: '/srv/app', title: 'bash', state: 'running', providers: [] },
        { kind: 'terminal', id: 'term-2', projectKey: '/srv/app', title: 'zsh', state: 'running', providers: [] },
        { kind: 'terminal', id: 'term-3', projectKey: '', title: 'sh', state: 'running', providers: [] },
        { kind: 'chat', id: 'p1', projectKey: '/srv/app', title: 'chat', state: 'running', providers: [] },
      ] })) },
      workspace: { request: vi.fn(async () => live) },
    } as unknown as RemoteConnection;
    const opened: Array<[string, string]> = [];
    const { hosts, store } = await setup({
      connection: () => connection,
      projects: () => [{ key: 'ssh+x|/srv/app', fsPath: '/srv/app', folderKey: '/srv/app' }],
      terminals: {
        canOpen: (authorityKey, terminal) => authorityKey.startsWith('ssh+') && terminal.id === 'term-2',
        open: async (authorityKey, id) => { opened.push([authorityKey, id]); },
        notResponding: () => [],
      },
    });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    expect(await hosts.runs(added.host.id)).toEqual([
      { id: 'term-1', title: 'bash', state: 'running', projectKey: 'ssh+x|/srv/app', canOpen: false },
      { id: 'term-2', title: 'zsh', state: 'running', projectKey: 'ssh+x|/srv/app', canOpen: true },
      // the daemon lists no such terminal any more
      { id: 'term-3', title: 'sh', state: 'running', canOpen: false },
    ]);
    await hosts.openRun(added.host.id, 'term-2');
    expect(opened).toEqual([[`ssh+${added.host.id}`, 'term-2']]);
  });

  it('a killed run is gone from the host\'s list by the time the kill returns', async () => {
    const run = { kind: 'terminal', id: 'term-1', projectKey: '', title: 'bash', state: 'running', providers: [] };
    // the terminal host ends the terminal after the kill was posted, so the first lists still name it
    const lists = [[run], [run], []];
    const emit = vi.fn();
    const connection = {
      control: { request: vi.fn(async () => ({ runs: lists.shift() ?? [] })) },
      workspace: { emit },
    } as unknown as RemoteConnection;
    const { hosts, store } = await setup({ connection: () => connection });
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await hosts.killRun(added.host.id, 'term-1');
    expect(emit).toHaveBeenCalledWith('terminals.post', { request: { type: 'kill', id: 'term-1' } });
    expect(lists).toEqual([]);
  });

  describe('a terminal host that does not answer', () => {
    const runs = ['bash', 'zsh', 'sh'].map((title, index) => ({ kind: 'terminal', id: `term-${index + 1}`, projectKey: '', title, state: 'running', providers: [] }));
    const live = [
      { id: 'term-1', pid: 1, cols: 80, rows: 24, notRespondingHost: 41 },
      { id: 'term-2', pid: 2, cols: 80, rows: 24, notRespondingHost: 41 },
      { id: 'term-3', pid: 3, cols: 80, rows: 24 },
    ];
    const daemon = (features: readonly string[], ended: boolean) => {
      const workspace = vi.fn(async (method: string) => (method === 'terminals.list' ? live : { ended }));
      return { connection: { features, control: { request: vi.fn(async () => ({ runs })) }, workspace: { request: workspace } } as unknown as RemoteConnection, workspace };
    };
    const ends = (workspace: ReturnType<typeof daemon>['workspace']) => workspace.mock.calls.filter(([method]) => method === 'terminals.endHost');

    // its pid stays in main, which End terminal host reads from the daemon again
    it('marks the Running rows of its terminals as not responding, without its pid', async () => {
      const { connection } = daemon(['terminals.notResponding'], true);
      const { hosts, store } = await setup({ connection: () => connection });
      const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
      if (!added.ok) throw new Error('setup');
      const rows = await hosts.runs(added.host.id);
      expect(rows.map((run) => [run.id, run.notResponding])).toEqual([['term-1', true], ['term-2', true], ['term-3', undefined]]);
      expect(rows.flatMap((run) => Object.values(run))).not.toContain(41);
    });

    it('names this window\'s not-responding terminals on the host\'s card', async () => {
      const { hosts, store } = await setup({ terminals: { canOpen: () => false, open: async () => undefined, notResponding: (authorityKey) => (authorityKey.startsWith('ssh+') ? ['term-1'] : []) } });
      const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
      if (!added.ok) throw new Error('setup');
      expect(hosts.cards().map((card) => card.notRespondingTerminals)).toEqual([['term-1']]);
    });

    it('ends it after the user confirms the titles of the terminals it ends, once per host', async () => {
      const { connection, workspace } = daemon(['terminals.notResponding'], true);
      const confirmEndTerminalHost = vi.fn(async () => true);
      const { hosts, store } = await setup({ connection: () => connection, confirmEndTerminalHost });
      const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
      if (!added.ok) throw new Error('setup');
      expect(await hosts.endTerminalHost(added.host.id)).toBe(true);
      expect(confirmEndTerminalHost).toHaveBeenCalledWith(added.host.id, ['bash', 'zsh']);
      expect(ends(workspace)).toEqual([['terminals.endHost', { hostPid: 41 }]]);
    });

    it('ends a host this window has no tab of, listed only by the daemon, beside another, after one confirmation naming every terminal they hold', async () => {
      const withUnseen = [...live, { id: 'term-4', pid: 4, cols: 80, rows: 24, notRespondingHost: 77 }];
      const unseenRuns = [...runs, { kind: 'terminal', id: 'term-4', projectKey: '', title: 'fish', state: 'running', providers: [] }];
      const workspace = vi.fn(async (method: string) => (method === 'terminals.list' ? withUnseen : { ended: true }));
      const connection = { features: ['terminals.notResponding'], control: { request: vi.fn(async () => ({ runs: unseenRuns })) }, workspace: { request: workspace } } as unknown as RemoteConnection;
      const confirmEndTerminalHost = vi.fn(async () => true);
      const { hosts, store } = await setup({ connection: () => connection, confirmEndTerminalHost });
      const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
      if (!added.ok) throw new Error('setup');
      expect((await hosts.runs(added.host.id)).map((run) => [run.id, run.notResponding])).toEqual([['term-1', true], ['term-2', true], ['term-3', undefined], ['term-4', true]]);
      expect(await hosts.endTerminalHost(added.host.id)).toBe(true);
      expect(confirmEndTerminalHost).toHaveBeenCalledTimes(1);
      expect(confirmEndTerminalHost).toHaveBeenCalledWith(added.host.id, ['bash', 'zsh', 'fish']);
      expect(ends(workspace)).toEqual([['terminals.endHost', { hostPid: 41 }], ['terminals.endHost', { hostPid: 77 }]]);
    });

    it('sends nothing when the user cancels, and answers false when the daemon no longer counts the host as not responding', async () => {
      const { connection, workspace } = daemon(['terminals.notResponding'], false);
      const answers = [false, true];
      const { hosts, store } = await setup({ connection: () => connection, confirmEndTerminalHost: async () => answers.shift()! });
      const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
      if (!added.ok) throw new Error('setup');
      expect(await hosts.endTerminalHost(added.host.id)).toBe(false);
      expect(ends(workspace)).toEqual([]);
      expect(await hosts.endTerminalHost(added.host.id)).toBe(false);
      expect(ends(workspace)).toHaveLength(1);
    });

    it('refuses a daemon that does not list terminals.notResponding, asking nothing', async () => {
      const { connection, workspace } = daemon([], true);
      const confirmEndTerminalHost = vi.fn(async () => true);
      const { hosts, store } = await setup({ connection: () => connection, confirmEndTerminalHost });
      const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
      if (!added.ok) throw new Error('setup');
      await expect(hosts.endTerminalHost(added.host.id)).rejects.toThrow('cannot end a terminal host');
      expect(confirmEndTerminalHost).not.toHaveBeenCalled();
      expect(workspace).not.toHaveBeenCalled();
    });
  });
});
