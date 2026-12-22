import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({ session: undefined as unknown, partitions: [] as string[], views: [] as Array<{ options: { webPreferences: Record<string, unknown> } }> }));

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class WebContentsView {
    readonly webContents = Object.assign(new Emitter(), { setWebRTCIPHandlingPolicy: vi.fn() });
    readonly setBackgroundColor = vi.fn();
    readonly setVisible = vi.fn();
    readonly options: { webPreferences: Record<string, unknown> };
    constructor(options: { webPreferences: Record<string, unknown> }) {
      this.options = options;
      H.views.push(this);
    }
  }
  return {
    WebContentsView,
    protocol: { handle: vi.fn() },
    session: { fromPartition: (partition: string) => {
      H.partitions.push(partition);
      return H.session;
    } },
  };
});

import type { WebContents } from 'electron';
import { isPermissionAllowed } from '../../security';
import { buildViewerView, createViewerSession, VIEWER_PARTITION, viewerRequestAllowed, type ViewerRequest } from '../viewer-session';

const TOKEN = '0123456789abcdef0123456789abcdef';

class FakeSession extends EventEmitter {
  beforeRequest: ((details: { url: string; webContentsId?: number }, callback: (response: { cancel: boolean }) => void) => void) | undefined;
  readonly protocol = { handle: vi.fn() };
  readonly webRequest = { onBeforeRequest: vi.fn((listener: FakeSession['beforeRequest']) => { this.beforeRequest = listener; }) };
  readonly setPermissionRequestHandler = vi.fn();
  readonly setPermissionCheckHandler = vi.fn();
  readonly setDevicePermissionHandler = vi.fn();
  readonly setSpellCheckerEnabled = vi.fn();
  readonly setProxy = vi.fn(async () => undefined);
}

describe('viewerRequestAllowed', () => {
  const tokenOf = (id: number): string | undefined => (id === 1 ? TOKEN : undefined);
  const liveToken = (token: string): boolean => token === TOKEN;
  const request = (url: string, webContentsId: number | undefined): ViewerRequest => ({ url, ...(webContentsId !== undefined ? { webContentsId } : {}) });

  it('passes only the requesting view\'s own token on the viewer scheme', () => {
    expect(viewerRequestAllowed(request(`damocles-viewer://${TOKEN}/file`, 1), { tokenOf, liveToken })).toBe(true);
    expect(viewerRequestAllowed(request(`damocles-viewer://${TOKEN}/file`, 2), { tokenOf, liveToken })).toBe(false);
    expect(viewerRequestAllowed(request(`damocles-viewer://${TOKEN}/file`, undefined), { tokenOf, liveToken })).toBe(false);
    expect(viewerRequestAllowed(request('damocles-viewer://ffffffffffffffffffffffffffffffff/file', 1), { tokenOf, liveToken })).toBe(false);
    expect(viewerRequestAllowed(request(`https://${TOKEN}/`, 1), { tokenOf, liveToken })).toBe(false);
    expect(viewerRequestAllowed(request(`blob:damocles-viewer://${TOKEN}/x`, 1), { tokenOf, liveToken })).toBe(false);
    expect(viewerRequestAllowed(request('nonsense', 1), { tokenOf, liveToken })).toBe(false);
  });
});

describe('createViewerSession', () => {
  let session: FakeSession;
  const handle = vi.fn(async () => new Response(null));

  beforeEach(() => {
    session = new FakeSession();
    H.session = session;
    H.partitions.length = 0;
  });

  it('serves the scheme on its in-memory partition only, gates every request, refuses downloads and proxies nowhere', async () => {
    const created = createViewerSession({ tokenOf: (id) => (id === 1 ? TOKEN : undefined), liveToken: () => true, handle, log: () => undefined });
    await created.ready;
    expect(H.partitions).toEqual([VIEWER_PARTITION]);
    expect(VIEWER_PARTITION).not.toMatch(/^persist:/);
    expect(session.protocol.handle).toHaveBeenCalledWith('damocles-viewer', handle);
    const verdicts: boolean[] = [];
    session.beforeRequest!({ url: `damocles-viewer://${TOKEN}/`, webContentsId: 1 }, ({ cancel }) => verdicts.push(cancel));
    session.beforeRequest!({ url: 'https://example.com/', webContentsId: 1 }, ({ cancel }) => verdicts.push(cancel));
    expect(verdicts).toEqual([false, true]);
    const download = { preventDefault: vi.fn() };
    session.emit('will-download', download);
    expect(download.preventDefault).toHaveBeenCalled();
    expect(session.setPermissionRequestHandler).toHaveBeenCalled();
    expect(session.setDevicePermissionHandler).toHaveBeenCalled();
    expect(session.setSpellCheckerEnabled).toHaveBeenCalledWith(false);
    expect(session.setProxy).toHaveBeenCalledWith({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '<-loopback>' });
  });
});

describe('buildViewerView', () => {
  it('builds a page view on the viewer partition with the viewer preload, whose main frame alone may go fullscreen', () => {
    const view = buildViewerView({ token: TOKEN, format: 'media', focusPart: () => undefined });
    const { webPreferences } = H.views.at(-1)!.options;
    expect(webPreferences).toMatchObject({ partition: VIEWER_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, devTools: false });
    expect(String(webPreferences.preload)).toMatch(/[\\/]preload-file-viewer\.js$/);
    const contents = view.webContents as unknown as WebContents;
    expect(isPermissionAllowed({ contents, permission: 'fullscreen', requester: `damocles-viewer://${TOKEN}/`, isMainFrame: true })).toBe(true);
    expect(isPermissionAllowed({ contents, permission: 'fullscreen', requester: `damocles-viewer://${TOKEN}/`, isMainFrame: false })).toBe(false);
  });
});
