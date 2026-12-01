import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakePlatform, type FakePanelHost } from '../../../../__mocks__/fake-platform';
import type { Disposable } from '../../../../platform/disposable';
import { createCoreEndpoint, createLoopback, createMainEndpoint } from '../../../core-protocol';
import { createDesktopKeyValueState } from '../../../local-services/key-value-state';
import type { EndpointRelayCalls, UserEndpointTarget, ViaHostEndpointTarget } from '../../../../shared/endpoint-relay';
import { createHostServices, NO_USER_RELAYS, type RelayView } from '../host-services';
import { hostExtras } from './host-deps';

const dirs: string[] = [];
const cleanups: Disposable[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup.dispose();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const OPEN = { method: 'POST' as const, headers: [] as [string, string][], bodyBytes: 0, purpose: 'model' as const };
const HANDLE = '0123456789abcdef0123456789abcdef';

// a core's endpoint on main's host services: viaHost as this computer's core gets it, endpoint as a host attach serves it
function served(options: { readonly viaHost?: EndpointRelayCalls<ViaHostEndpointTarget>; readonly endpoint?: EndpointRelayCalls<UserEndpointTarget> }): ReturnType<typeof createCoreEndpoint> {
  const main = createFakePlatform({ chatBrowserPane: true, folders: [] });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'endpoint-services-'));
  dirs.push(userData);
  const loopback = createLoopback();
  const endpoint = createMainEndpoint(loopback.main, () => undefined);
  const extras = hostExtras();
  const host = createHostServices({
    endpoint,
    platform: main,
    trust: { trustedKeys: () => [], onDidChange: () => ({ dispose: () => undefined }), requestTrust: async () => false },
    state: createDesktopKeyValueState(userData, () => undefined),
    terminalToggle: () => ({ shown: false, shortcut: 'Ctrl+`' }),
    resolveProxy: async () => 'DIRECT',
    createView: (panelId, create) => Object.assign(main.window.createPanel(create) as FakePanelHost, { panelId, postJson: () => undefined, showPage: () => undefined, closeReason: 'user' as const }) satisfies RelayView,
    git: { available: true },
    e2eHooks: false,
    ...extras,
    user: { ...NO_USER_RELAYS, ...(options.endpoint ? { endpoint: options.endpoint } : {}) },
    ...(options.viaHost ? { viaHost: options.viaHost } : {}),
    log: () => undefined,
  });
  const core = createCoreEndpoint(loopback.core, () => undefined);
  cleanups.push({ dispose: () => endpoint.close('closed') }, host);
  return core;
}

describe("main's host services for the routed-endpoint calls", () => {
  it("serves endpoint.viaHost only on the endpoint of this computer's core, never on a remote core's", async () => {
    const asked: unknown[] = [];
    const viaHost: EndpointRelayCalls<ViaHostEndpointTarget> = {
      open: async (params) => {
        asked.push(params.target);
        return { handle: HANDLE };
      },
      write: async () => ({ received: 0 }),
      head: async () => ({ state: 'pending' }),
      read: async () => ({ data: new Uint8Array([7]), done: false }),
      close: async () => undefined,
    };
    const local = served({ viaHost });
    const target = { hostId: 'x', url: 'http://127.0.0.1:11434/v1/chat/completions', definitionId: 'on-x' };
    expect(await local.request('endpoint.viaHost.open', { ...OPEN, target })).toEqual({ handle: HANDLE });
    expect(await local.request('endpoint.viaHost.read', { handle: HANDLE })).toEqual({ data: new Uint8Array([7]), done: false });
    expect(asked).toEqual([target]);
    const remote = served({});
    await expect(remote.request('endpoint.viaHost.open', { ...OPEN, target })).rejects.toThrow("Only this computer's core reaches an endpoint through a host");
  });

  it("serves user.endpoint only through a host attach's forwarding, and refuses it on this computer's own core", async () => {
    const asked: unknown[] = [];
    const endpoint: EndpointRelayCalls<UserEndpointTarget> = {
      open: async (params) => {
        asked.push(params);
        return { handle: HANDLE };
      },
      write: async ({ data }) => ({ received: data.byteLength }),
      head: async () => ({ state: 'pending' }),
      read: async () => ({ data: new Uint8Array(), done: true }),
      close: async () => undefined,
    };
    const remote = served({ endpoint });
    const target = { definitionId: 'mine', suffix: '/chat/completions' };
    expect(await remote.request('user.endpoint.open', { clientId: 'device-a', ...OPEN, target })).toEqual({ handle: HANDLE });
    // the daemon's client id stays on the host's side; the asker is added from the attach, not from these params
    expect(asked).toEqual([{ ...OPEN, target }]);
    expect(await remote.request('user.endpoint.write', { clientId: 'device-a', handle: HANDLE, offset: 0, data: new Uint8Array(4) })).toEqual({ received: 4 });
    const local = served({});
    await expect(local.request('user.endpoint.open', { clientId: 'device-a', ...OPEN, target })).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
  });
});
