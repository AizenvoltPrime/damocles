import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { HostStore } from '../host-store';
import { RemoteConnections } from '../connections';
import { OVERLAY_CHANNELS, type HostOperations, type OverlayRequest, type WslDistroInfo } from '../../../preload/overlay-channels';
import { RemoteHosts, type RemoteHostsDeps } from '../remote-hosts';
import { parseSshCommand, SshConnectError } from '../ssh';
import type { RemoteConnection } from '../connection';
import type { WslListResult } from '../wsl/wsl-list';

let userData: string;
beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-remote-hosts-wsl-'));
});
afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

const UBUNTU: WslDistroInfo = { distro: 'Ubuntu-24.04', state: 'running', version: 2, isDefault: false };
const OLD: WslDistroInfo = { distro: 'damocles-e2e-wsl1', state: 'stopped', version: 1, isDefault: false };

async function setup(overrides: Partial<RemoteHostsDeps> = {}, connect: () => Promise<void> = async () => undefined) {
  const store = await HostStore.open(userData, () => undefined);
  let listed: WslListResult = { ok: true, distros: [UBUNTU, OLD] };
  const order: string[] = [];
  const started: string[] = [];
  const connections = new RemoteConnections({
    host: (id) => store.host(id),
    startSsh: () => new Promise(() => undefined),
    startWsl: () => new Promise(() => undefined),
    startContainer: () => new Promise(() => undefined),
    savePlatform: async () => undefined,
    installFolderSettled: async () => undefined,
    connect: async () => {
      started.push('connect');
      order.push('reconnect');
      await connect();
    },
    connection: () => undefined,
    changed: () => undefined,
    keyRefused: () => undefined,
    log: () => undefined,
  });
  const sent: Array<[string, unknown]> = [];
  const open = new Set<string>(['connect']);
  const hosts = new RemoteHosts({
    store,
    connections,
    heldMemory: () => undefined,
    update: () => undefined,
    state: () => 'connected',
    connection: () => undefined,
    workspace: () => undefined,
    terminals: { canOpen: () => false, open: async () => undefined, notResponding: () => [] },
    projects: () => [],
    pickRoots: () => [],
    hostName: () => 'Ubuntu-24.04',
    parse: (input) => parseSshCommand(input),
    sshConfigAliases: async () => [],
    validInstallFolder: () => true,
    addProject: async () => 'key',
    showLogs: async () => undefined,
    writeClipboard: vi.fn(),
    overlay: () => ({ request: async (_request: OverlayRequest) => ({ kind: 'dismissed' as const }), send: (channel, payload) => void sent.push([channel, payload]), isOpen: (kind) => open.has(kind) }),
    renamed: vi.fn(),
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
    disconnect: vi.fn(async () => void order.push('disconnect')),
    hasOpenViews: () => false,
    openSettings: vi.fn(),
    keySetup: { folder: path.join(userData, 'ssh'), clientName: 'laptop', resolveKeygen: async () => undefined, resolveSsh: async () => undefined, run: vi.fn(), sshQuery: vi.fn(), askpass: vi.fn(), sshVersion: vi.fn(), env: {}, log: () => undefined },
    runFixedStage: vi.fn(async () => ({ code: 0, lines: [] })),
    exitControlMaster: vi.fn(async () => undefined),
    listDistros: async () => listed,
    setWslVersion: async (_distro, line) => {
      order.push('convert');
      line('The operation completed successfully.');
      return 0;
    },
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
  return { store, hosts, connections, sent, order, started, setList: (next: WslListResult) => { listed = next; } };
}

describe('WSL distros as hosts', () => {
  it('records a distro on its first connect under the name the user gave, keyed wsl+<distro>, and lists it with its host id', async () => {
    const { hosts, store, started } = await setup();
    await hosts.refreshDistros();
    expect(hosts.distroInfos()).toEqual([UBUNTU, OLD]);
    const result = await hosts.start({ distro: 'Ubuntu-24.04', name: 'Ubuntu-24.04' });
    if (!result.ok) throw new Error('start');
    expect(store.authorityOf(result.hostId)).toBe('wsl+Ubuntu-24.04');
    expect(store.hostIdOf('wsl+Ubuntu-24.04')).toBe(result.hostId);
    expect(hosts.distroInfos()[0]).toEqual({ ...UBUNTU, hostId: result.hostId });
    expect(hosts.cards()[0]).toMatchObject({ hostId: result.hostId, kind: 'wsl', destinationLabel: 'Ubuntu-24.04', wsl: { distro: 'Ubuntu-24.04', version: 2, state: 'running', isDefault: false }, passwordless: false });
    expect(hosts.entries()[0]).toMatchObject({ kind: 'wsl', authorityKey: 'wsl+Ubuntu-24.04', destinationLabel: 'Ubuntu-24.04' });
    expect(started).toEqual(['connect']);
    // the same distro again connects its record; the name is checked like any host's
    const again = await hosts.start({ distro: 'Ubuntu-24.04', name: 'other' });
    expect(again).toMatchObject({ ok: true, hostId: result.hostId });
    expect(await hosts.start({ distro: 'damocles-e2e-wsl1', name: 'ubuntu-24.04' })).toEqual({ ok: false, reason: 'name', check: { ok: false, reason: 'taken', clashWith: 'Ubuntu-24.04' } });
  });

  it('refuses a distro wsl.exe does not list, and a WSL host an ssh-only action', async () => {
    const { hosts } = await setup();
    await expect(hosts.start({ distro: 'Debian', name: 'Debian' })).rejects.toThrow('lists no such distro');
    const result = await hosts.start({ distro: 'Ubuntu-24.04', name: 'Ubuntu-24.04' });
    if (!result.ok) throw new Error('start');
    expect(await hosts.setUpPasswordless(result.hostId)).toMatchObject({ ok: false, code: 'unsupported' });
    expect(await hosts.removeServer(result.hostId, { removeKey: false, disableLinger: false })).toEqual({ ok: false, code: 'unsupported', params: {} });
  });

  it('pushes the distros with the host cards to an open Connect dialog', async () => {
    const { hosts, sent } = await setup();
    await hosts.refreshDistros();
    hosts.hostsChanged();
    expect(sent.map(([channel]) => channel)).toEqual([OVERLAY_CHANNELS.connectHosts, OVERLAY_CHANNELS.connectDistros, OVERLAY_CHANNELS.hostsEntries]);
    expect(sent[1]![1]).toEqual([UBUNTU, OLD]);
  });

  it('shares the loopback of this computer only with a distro the list shows on WSL 1', async () => {
    const { hosts, store } = await setup();
    await store.addWslHost('damocles-e2e-wsl1', 'old');
    await store.addWslHost('Ubuntu-24.04', 'Ubuntu-24.04');
    await hosts.refreshDistros();
    expect(hosts.sharesClientLoopback('wsl+damocles-e2e-wsl1')).toBe(true);
    expect(hosts.sharesClientLoopback('wsl+Ubuntu-24.04')).toBe(false);
    expect(hosts.sharesClientLoopback('loopback')).toBe(false);
  });

  it('finds a distro for Reopen in WSL regardless of case, as Windows resolves a \\\\wsl.localhost path, under the list\'s spelling', async () => {
    const { hosts, store } = await setup();
    const typed = await hosts.distroHost('ubuntu-24.04');
    expect(typed).toMatchObject({ kind: 'wsl', distro: 'Ubuntu-24.04' });
    expect(store.authorityOf(typed!.id)).toBe('wsl+Ubuntu-24.04');
    expect((await hosts.distroHost('UBUNTU-24.04'))?.id).toBe(typed!.id);
    expect(await hosts.distroHost('Debian')).toBeUndefined();
  });

  it('says whether wsl.exe lists a distro now, telling a failed list apart from a distro that is gone', async () => {
    const { hosts } = await setup();
    expect(await hosts.distroListing('Ubuntu-24.04')).toBe('listed');
    expect(await hosts.distroListing('Debian')).toBe('notListed');
    const failing = await setup({ listDistros: async () => ({ ok: false, reason: 'wsl.exe --list did not answer in time' }) });
    expect(await failing.hosts.distroListing('Ubuntu-24.04')).toBe('listFailed');
  });

  it('logs a failed list and shows no distros', async () => {
    const logs: string[] = [];
    const { hosts } = await setup({ listDistros: async () => ({ ok: false, reason: 'wsl.exe did not start: ENOENT' }), log: (line) => logs.push(line) });
    expect(await hosts.refreshDistros()).toEqual([]);
    expect(logs).toEqual(['[remote] listing the WSL distros failed: wsl.exe did not start: ENOENT']);
  });
});

describe('Make private on a WSL distro', () => {
  const FOLDER = '/home/me/.damocles';
  const refusal = (exposure: 'read' | 'write') => new SshConnectError('folderNotPrivate', { folder: FOLDER, exposure, entry: FOLDER, access: 'read', whoKind: 'everyone', whoName: '', acl: 0, sshKeys: 0 }, '');
  const QUARANTINE = '/home/me/.damocles-quarantine-20260714-143207';
  const FRESH = ['{"kind":"step","step":"stop"}', '{"kind":"step","step":"private"}', '{"kind":"step","step":"quarantine"}', JSON.stringify({ kind: 'quarantine', path: QUARANTINE }), '{"kind":"moved"}', JSON.stringify({ kind: 'quarantined', path: QUARANTINE })];

  // A distro whose first connect stage 1 refused, and whose later ones succeed.
  async function refusedDistro(exposure: 'read' | 'write', runFixedStage: RemoteHostsDeps['runFixedStage']) {
    let connects = 0;
    const made = await setup({ runFixedStage }, async () => {
      connects += 1;
      if (connects === 1) throw refusal(exposure);
    });
    const added = await made.store.addWslHost('Ubuntu-24.04', 'Ubuntu-24.04');
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await made.connections.outcome(made.connections.connect(id, false))?.catch(() => undefined);
    expect(made.connections.failure(id)?.code).toBe('folderNotPrivate');
    made.order.length = 0;
    return { ...made, id };
  }

  it('makes a read-class folder private in the distro, then connects again as the user', async () => {
    const stage = vi.fn<RemoteHostsDeps['runFixedStage']>(async () => ({ code: 0, lines: ['{"kind":"privated"}'] }));
    const { hosts, id, order, connections } = await refusedDistro('read', stage);
    const connect = vi.spyOn(connections, 'connect');
    expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: true, exposed: [] });
    expect(order).toEqual(['disconnect', 'reconnect']);
    expect(stage.mock.calls[0]).toEqual([id, expect.stringContaining('# Make private\'s stage on a POSIX target'), expect.any(Function)]);
    expect(connect).toHaveBeenCalledWith(id, false, { user: true });
  });

  it('starts a write-class folder fresh with the distro\'s install folders, whose records of other machines all count', async () => {
    const stage = vi.fn<RemoteHostsDeps['runFixedStage']>(async () => ({ code: 0, lines: FRESH }));
    const { hosts, id, order, store } = await refusedDistro('write', stage);
    await store.setInstallFolder(id, '/opt/old');
    await store.installFolderSettled(id);
    await store.setInstallFolder(id, '/opt/new');
    // the stage named no evidence, which the refusal did
    expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: true, exposed: [], quarantine: QUARANTINE, left: [], evidence: { entry: FOLDER, access: 'read', whoKind: 'everyone', whoName: '', acl: 0 } });
    expect(order).toEqual(['disconnect', 'reconnect']);
    expect(stage.mock.calls[0]![1]).toContain("\nD_INSTALL_FOLDER='/opt/new'\nD_PREVIOUS_FOLDER='/opt/old'\nD_UNSHARED_FOLDER=''\n");
  });

  it('connects nothing after a stage failure, naming the POSIX command\'s OS', async () => {
    const { hosts, id, order } = await refusedDistro('write', async () => ({ code: 1, lines: ['{"kind":"step","step":"stop"}', '{"kind":"fail","code":"stillRunning","params":{"pids":"41"}}'] }));
    expect(await hosts.makePrivate(id, 'write')).toEqual({ ok: false, code: 'stillRunning', params: { pids: '41', os: 'posix' } });
    expect(order).toEqual(['disconnect']);
  });

  it('still names what the stage deleted before a cancel ended it, which no later run can tell', async () => {
    const { hosts, id } = await refusedDistro('read', (_hostId, _script, onLine) => {
      onLine?.('{"kind":"exposed","secret":"sshKey","entry":"ssh/id_ed25519"}');
      return Promise.reject(new SshConnectError('cancelled', {}, ''));
    });
    expect(await hosts.makePrivate(id, 'read')).toEqual({ ok: false, code: 'cancelled', params: {}, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] });
    expect(hosts.repairLog(id).join('\n')).toContain('deleted ssh/id_ed25519 (sshKey), which other accounts could read');
  });

  it('ends cancelled when Cancel ended wsl.exe, and names a distro WSL no longer lists, in either repair', async () => {
    for (const mode of ['read', 'write'] as const) {
      const cancelled = await refusedDistro(mode, () => Promise.reject(new SshConnectError('cancelled', {}, '')));
      expect(await cancelled.hosts.makePrivate(cancelled.id, mode)).toEqual({ ok: false, code: 'cancelled', params: {} });
      expect(cancelled.order).toEqual(['disconnect']);
      fs.rmSync(userData, { recursive: true, force: true });
      fs.mkdirSync(userData);
      const gone = await refusedDistro(mode, () => Promise.reject(new SshConnectError('distroNotListed', { distro: 'Ubuntu-24.04' }, 'the list named others\n')));
      expect(await gone.hosts.makePrivate(gone.id, mode)).toEqual({ ok: false, code: 'connectFailed', params: {}, failure: { code: 'distroNotListed', params: { distro: 'Ubuntu-24.04' } } });
      expect(gone.order).toEqual(['disconnect']);
      // the failure's text sends the user to Show log, which holds what the program wrote
      expect(gone.hosts.repairLog(gone.id).join('\n')).toContain('the list named others');
      fs.rmSync(userData, { recursive: true, force: true });
      fs.mkdirSync(userData);
    }
  });
});

describe('Convert to WSL 2 as a host operation', () => {
  it('lists the running work, then shuts the daemon down, converts and reconnects; a second call joins the run', async () => {
    const control = vi.fn(async (command: string) => (command === 'listRuns' ? { runs: [{ kind: 'terminal', id: 't1', projectKey: '', title: 'bash', state: 'running', providers: [] }] } : {}));
    const handlers: Array<() => void> = [];
    const holder: { connection?: RemoteConnection } = {};
    const made = await setup({ connection: () => holder.connection });
    const { hosts, store, order, sent } = made;
    holder.connection = {
      features: [],
      devices: () => [],
      control: { request: vi.fn(async (command: string) => {
        const answer = await control(command);
        if (command === 'shutdownNow') {
          order.push('shut down');
          queueMicrotask(() => handlers.forEach((handler) => handler()));
        }
        return answer;
      }) },
      onClose: (handler: () => void) => { handlers.push(handler); return { dispose: () => undefined }; },
      onLost: () => ({ dispose: () => undefined }),
    } as unknown as RemoteConnection;
    const added = await store.addWslHost('damocles-e2e-wsl1', 'old');
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    expect(await hosts.conversionInfo(id)).toEqual({ runs: [{ kind: 'terminal', id: 't1', title: 'bash', state: 'running' }] });
    const first = hosts.convertToWsl2(id);
    const second = hosts.convertToWsl2(id);
    await Promise.all([first, second]);
    expect(order).toEqual(['shut down', 'disconnect', 'convert', 'reconnect']);
    const snapshots = sent.filter(([channel]) => channel === OVERLAY_CHANNELS.hostsOperationsChanged).map(([, payload]) => payload as HostOperations);
    expect(snapshots.at(-1)?.conversion).toEqual({ steps: { stopping: 'done', converting: 'done', reconnecting: 'done' }, output: ['The operation completed successfully.'], result: { ok: true } });
    expect(hosts.operations(id).conversion?.result).toEqual({ ok: true });
  });

  it('refuses a distro the list shows on WSL 2, and an SSH host', async () => {
    const { hosts, store } = await setup();
    const added = await store.addWslHost('Ubuntu-24.04', 'Ubuntu-24.04');
    if (!added.ok) throw new Error('setup');
    await expect(hosts.convertToWsl2(added.host.id)).rejects.toThrow('is not a WSL 1 distro');
    const ssh = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!ssh.ok) throw new Error('setup');
    await expect(hosts.conversionInfo(ssh.host.id)).rejects.toThrow('is no WSL distro');
  });
});
