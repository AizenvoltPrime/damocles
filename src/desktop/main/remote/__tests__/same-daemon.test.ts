import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreAttach } from '../../../daemon/control-messages';
import type { ForkedChild } from '../../../daemon/process-starts';
import type { HostStarters } from '../../../workspace/host-starters';
import { startInProcessDaemon, type InProcessDaemon } from '../../../daemon/__tests__/in-process-daemon';
import { NotConnectedError } from '../../workspace/workspaces';
import { Authorities, type AuthoritiesDeps } from '../authorities';
import { Reconnector } from '../reconnect';

const NO_HOSTS: HostStarters = {
  startPtyHost: () => { throw new Error('no pty host in this test'); },
  startFormatterHost: () => { throw new Error('no formatter host in this test'); },
};
const CORE_ATTACH: CoreAttach = {
  attach: 1,
  hostId: 'client-host',
  appInfo: { version: '0.0.0-test', host: 'desktop' },
  secretsPersistent: true,
  chatBrowserPane: true,
  mirrors: { trust: { keys: [] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'en' }, clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false } },
};

let daemon: InProcessDaemon;

beforeEach(async () => {
  daemon = await startInProcessDaemon({ starters: NO_HOSTS, forkCore: (): ForkedChild => {
    let exited: (exit: { code: number; signal: string | null; error: string | null }) => void = () => undefined;
    return { pid: 4242, postMessage: () => undefined, onMessage: () => undefined, onExit: (listener) => { exited = listener; }, kill: () => exited({ code: 0, signal: null, error: null }), forceKill: () => undefined };
  } });
});

afterEach(async () => {
  await daemon.shutdown();
});

// This app's connections to two saved hosts that sign in as one account, each with open views, wired as main's index.ts wires them.
function twoHosts(adopt: AuthoritiesDeps['adopt'] = async () => 'kept') {
  const attached: string[] = [];
  const told: Array<{ readonly host: string; readonly by: string }> = [];
  const authorities: Authorities = new Authorities({
    transport: () => daemon.connect(),
    appVersion: '0.0.0-test',
    clientId: 'this-install',
    deviceName: 'laptop',
    terminalIdleDays: () => 7,
    otherProtocol: () => undefined,
    projectOfCwd: () => undefined,
    changed: (key) => reconnector.stateChanged(key),
    adopt,
    attached: (key) => attached.push(key),
    replaced: (key, by) => {
      told.push({ host: key, by });
      reconnector.disconnected(key);
      authorities.disconnect(key);
    },
    notConnected: (key) => new NotConnectedError(`${key} is not connected.`),
    searchUnsupported: () => '',
    log: () => undefined,
  });
  const reconnector: Reconnector = new Reconnector({
    handedOff: () => false,
    state: (key) => authorities.state(key),
    usable: (key) => authorities.connection(key) !== undefined,
    held: (key) => authorities.heldConnection(key),
    hostExists: () => true,
    hasOpenViews: () => true,
    attempt: (key) => ({ joined: false, outcome: authorities.connect(key) }),
    staging: () => false,
    watched: () => false,
    failureOf: (err) => ({ code: 'handshakeFailed', params: { reason: String(err) } }),
    lastFailure: () => undefined,
    signInNeeded: () => false,
    endMaster: async () => undefined,
    online: () => true,
    log: () => undefined,
  });
  return { authorities, attached, told, dispose: () => {
    reconnector.dispose();
    authorities.dispose();
  } };
}

describe('two saved hosts that sign in as the same account', () => {
  it('leave the daemon\'s one connection to the host connected last, the other offline and told by which', async () => {
    const { authorities, attached, told, dispose } = twoHosts();
    try {
      await authorities.connect('ssh+a');
      await authorities.connection('ssh+a')!.control.request('attachCore', CORE_ATTACH);
      await authorities.connect('ssh+b');
      // long enough for a reconnect loop, whose first attempt after a drop waits for nothing, to throw the other out
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(attached).toEqual(['ssh+a', 'ssh+b']);
      expect(told).toEqual([{ host: 'ssh+a', by: 'ssh+b' }]);
      expect([authorities.state('ssh+a'), authorities.state('ssh+b')]).toEqual(['offline', 'connected']);
      // the user goes back to the first
      await authorities.connect('ssh+a');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(told.slice(1)).toEqual([{ host: 'ssh+b', by: 'ssh+a' }]);
      expect(attached).toEqual(['ssh+a', 'ssh+b', 'ssh+a']);
      expect([authorities.state('ssh+a'), authorities.state('ssh+b')]).toEqual(['connected', 'offline']);
    } finally {
      dispose();
    }
  });

  it('settles a connect whose connection the other host\'s took while its daemon\'s version was checked, and leaves that one alone', async () => {
    let checking: (() => void) | undefined;
    let checks = 0;
    const { authorities, attached, told, dispose } = twoHosts(async (key, connection) => {
      if (key !== 'ssh+a' || ++checks !== 2) return 'kept';
      await new Promise<void>((resolve) => (checking = resolve));
      return connection.control.request('listRuns', {}).then(() => 'kept' as const, () => 'kept' as const);
    });
    try {
      await authorities.connect('ssh+a');
      await authorities.connection('ssh+a')!.control.request('attachCore', CORE_ATTACH);
      authorities.disconnect('ssh+a');
      const again = authorities.connect('ssh+a').then(() => 'connected', () => 'ended');
      await vi.waitFor(() => expect(checking).toBeDefined());
      await authorities.connect('ssh+b');
      checking!();
      expect(await again).toBe('ended');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(attached).toEqual(['ssh+a', 'ssh+b']);
      expect(told).toEqual([{ host: 'ssh+a', by: 'ssh+b' }]);
      expect([authorities.state('ssh+a'), authorities.state('ssh+b')]).toEqual(['offline', 'connected']);
    } finally {
      dispose();
    }
  });
});
