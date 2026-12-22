import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  views: [] as Array<{ readonly options: { readonly webPreferences: Record<string, unknown> }; readonly webContents: unknown }>,
  partitions: [] as string[],
  session: undefined as unknown,
  exposed: [] as Array<[string, unknown]>,
  sent: [] as Array<[string, unknown]>,
  rendererListeners: new Map<string, (...args: unknown[]) => void>(),
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeViewContents extends EventEmitter {
    windowOpen: ((details: { url: string }) => { action: string }) | undefined;
    readonly setWebRTCIPHandlingPolicy = vi.fn();
    setWindowOpenHandler(handler: (details: { url: string }) => { action: string }): void {
      this.windowOpen = handler;
    }
  }
  class WebContentsView {
    readonly webContents = new FakeViewContents();
    readonly setBackgroundColor = vi.fn();
    readonly setVisible = vi.fn();
    readonly options: { readonly webPreferences: Record<string, unknown> };
    constructor(options: { readonly webPreferences: Record<string, unknown> }) {
      this.options = options;
      H.views.push(this);
    }
  }
  return {
    WebContentsView,
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    session: {
      fromPartition: (partition: string) => {
        H.partitions.push(partition);
        return H.session;
      },
    },
    contextBridge: {
      exposeInMainWorld: (key: string, value: unknown) => H.exposed.push([key, value]),
      executeInMainWorld: () => {
        throw new Error('the viewer API is exposed by exposeInMainWorld');
      },
    },
    ipcRenderer: {
      send: (channel: string, value: unknown) => H.sent.push([channel, value]),
      on: (channel: string, listener: (...args: unknown[]) => void) => H.rendererListeners.set(channel, listener),
      invoke: () => {
        throw new Error('the viewer preload only sends');
      },
    },
  };
});

import { EventEmitter } from 'node:events';
import { protocol, type WebContents } from 'electron';
import { MAX_FILE_READS_IN_FLIGHT, MAX_MEDIA_DIMENSION, VIEWER_REPORT_CHANNEL, parseViewerBoot, parseViewerCommand, parseViewerReport, type DamoclesViewerApi, type ViewerReport } from '../../../../shared/file-viewer-api';
import { DESKTOP_FONT_FILES } from '../../desktop-fonts';
import { pinnedReadRefusal } from '../../documents/document-service';
import { buildPageView } from '../../page-views/page-view';
import { senderRefusal } from '../../page-views/sender-refusal';
import { VIEWER_SCHEME } from '../../protocol';
import { hardenWebContents, isPermissionAllowed, registerLocalFontsContents } from '../../security';
import { installViewerBridge } from '../viewer-bridge';
import { FILE_CHUNK_BYTES, FILE_CSP, MEDIA_PAGE_CSP, createViewerPages } from '../viewer-page';
import { VIEWER_PARTITION, buildViewerView, createViewerSession, viewerRequestAllowed, type ViewerRequest } from '../viewer-session';

const TOKEN = '0123456789abcdef0123456789abcdef';
const OTHER_TOKEN = 'fedcba9876543210fedcba9876543210';
const ORIGIN = `damocles-viewer://${TOKEN}`;
const OTHER_ORIGIN = `damocles-viewer://${OTHER_TOKEN}`;
const VIEW_ID = 4;
const OTHER_VIEW_ID = 5;
const MEDIA_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; media-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

// every line main logged during a test; none may name a view's token
const logged: string[] = [];
const log = (line: string): void => {
  logged.push(line);
};

beforeEach(() => {
  logged.length = 0;
});

afterEach(() => {
  for (const line of logged) {
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain(OTHER_TOKEN);
  }
});

type FakeView = { readonly webContents: WebContents & { windowOpen?: (details: { url: string }) => { action: string } } };
const lastView = (): FakeView => H.views[H.views.length - 1] as unknown as FakeView;

describe('view preferences', () => {
  it('builds a sandboxed, isolated view on the in-memory viewer partition with the viewer preload only', () => {
    buildViewerView({ token: TOKEN, format: 'media', focusPart: () => undefined });
    const { webPreferences } = H.views[H.views.length - 1]!.options;
    expect(webPreferences).toEqual({
      partition: VIEWER_PARTITION,
      preload: expect.stringMatching(/[\\/]preload-file-viewer\.js$/),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      javascript: true,
      disableDialogs: true,
      devTools: false,
      spellcheck: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      focusOnNavigation: false,
      disableHtmlFullscreenWindowResize: true,
    });
    expect(VIEWER_PARTITION.startsWith('persist:')).toBe(false);
    expect(lastView().webContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
  });

  it('keeps the view in its own origin: no navigation or popup leaves it, a reload within it passes', () => {
    buildViewerView({ token: TOKEN, format: 'media', focusPart: () => undefined });
    const contents = lastView().webContents;
    const openExternal = vi.fn(async () => true);
    hardenWebContents(contents, openExternal, log);
    const navigate = (url: string): boolean => {
      const event = { url, preventDefault: vi.fn() };
      contents.emit('will-navigate', event);
      return event.preventDefault.mock.calls.length === 0;
    };
    expect(navigate(`${ORIGIN}/`)).toBe(true);
    for (const url of ['https://example.com/', `${OTHER_ORIGIN}/`, 'file:///C:/Windows/win.ini', 'app://damocles/shell/index.html', 'data:text/html,x']) expect(navigate(url)).toBe(false);
    for (const url of ['https://example.com/', `${ORIGIN}/file`, 'mailto:a@example.com']) expect(contents.windowOpen?.({ url })).toEqual({ action: 'deny' });
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('the own-token gate', () => {
  const tokenOf = (id: number): string | undefined => (id === VIEW_ID ? TOKEN : id === OTHER_VIEW_ID ? OTHER_TOKEN : undefined);
  const liveToken = (token: string): boolean => token === TOKEN || token === OTHER_TOKEN;
  const request = (url: string, webContentsId: number | undefined): ViewerRequest => ({ url, ...(webContentsId !== undefined ? { webContentsId } : {}) });
  // a dedicated worker's request: no webContents, the browser's initiator origin
  const worker = (url: string, initiatorOrigin?: string): ViewerRequest => ({ url, ...(initiatorOrigin !== undefined ? { initiatorOrigin } : {}) });

  it('passes a view\'s worker its own token\'s pdf.js files, and nothing else', () => {
    for (const path of ['/pdfjs/build/pdf.worker.mjs', '/pdfjs/cmaps/Add-H.bcmap', '/pdfjs/wasm/jbig2.wasm', '/pdfjs/iccs/CGATS001Compat-v2-micro.icc']) {
      expect(viewerRequestAllowed(worker(`${ORIGIN}${path}`, ORIGIN), { tokenOf, liveToken }), path).toBe(true);
    }
  });

  it.each([
    ['/file', worker(`${ORIGIN}/file`, ORIGIN)],
    ['the page', worker(`${ORIGIN}/`, ORIGIN)],
    ['an asset', worker(`${ORIGIN}/assets/pdf.js`, ORIGIN)],
    ['a dot path out of /pdfjs/ to /file', worker(`${ORIGIN}/pdfjs/../file`, ORIGIN)],
    ['another view\'s pdf.js file', worker(`${OTHER_ORIGIN}/pdfjs/build/pdf.worker.mjs`, ORIGIN)],
    ['no initiator', worker(`${ORIGIN}/pdfjs/build/pdf.worker.mjs`)],
    ['an opaque initiator', worker(`${ORIGIN}/pdfjs/build/pdf.worker.mjs`, 'null')],
    ['another scheme\'s initiator', worker(`${ORIGIN}/pdfjs/build/pdf.worker.mjs`, `damocles-preview://${TOKEN}`)],
    ['a token no live view holds', worker('damocles-viewer://00000000000000000000000000000000/pdfjs/build/pdf.worker.mjs', 'damocles-viewer://00000000000000000000000000000000')],
    ['no token', worker('damocles-viewer:///pdfjs/build/pdf.worker.mjs', 'damocles-viewer://')],
  ])('refuses a worker\'s request for %s', (_name, details) => {
    expect(viewerRequestAllowed(details, { tokenOf, liveToken })).toBe(false);
  });

  it('passes a view its own token\'s page, assets and file', () => {
    for (const path of ['/', '/assets/media.js', '/assets/media.css', '/file']) expect(viewerRequestAllowed(request(`${ORIGIN}${path}`, VIEW_ID), { tokenOf, liveToken })).toBe(true);
  });

  it.each([
    ['another view\'s token', `${OTHER_ORIGIN}/file`, VIEW_ID],
    ['a token no view holds', 'damocles-viewer://00000000000000000000000000000000/file', VIEW_ID],
    ['no token', 'damocles-viewer:///file', VIEW_ID],
    ['a request of no known view', `${ORIGIN}/file`, undefined],
    ['a request of a webContents that is not a viewer', `${ORIGIN}/file`, 9],
    ['https', 'https://example.com/', VIEW_ID],
    ['loopback http', 'http://127.0.0.1:8080/', VIEW_ID],
    ['a websocket', 'wss://example.com/', VIEW_ID],
    ['a local file', 'file:///C:/Windows/win.ini', VIEW_ID],
    ['the app scheme', 'app://damocles/shell/index.html', VIEW_ID],
    ['another page scheme', `damocles-preview://${TOKEN}/index.html`, VIEW_ID],
    ['text that is no URL', 'not a url', VIEW_ID],
  ])('refuses %s', (_name, url, webContentsId) => {
    expect(viewerRequestAllowed(request(url, webContentsId), { tokenOf, liveToken })).toBe(false);
  });
});

class FakeSession extends EventEmitter {
  beforeRequest: ((details: { url: string; webContentsId?: number; initiatorOrigin?: string }, callback: (response: { cancel: boolean }) => void) => void) | undefined;
  permissionRequest: ((contents: unknown, permission: string, callback: (granted: boolean) => void, details: { requestingUrl: string; isMainFrame: boolean }) => void) | undefined;
  permissionCheck: ((contents: unknown, permission: string, origin: string, details: { isMainFrame: boolean }) => boolean) | undefined;
  readonly protocol = { handle: vi.fn() };
  readonly webRequest = {
    onBeforeRequest: vi.fn((listener: FakeSession['beforeRequest']) => {
      this.beforeRequest = listener;
    }),
    onCompleted: vi.fn(),
  };
  readonly setPermissionRequestHandler = vi.fn((handler: FakeSession['permissionRequest']) => {
    this.permissionRequest = handler;
  });
  readonly setPermissionCheckHandler = vi.fn((handler: FakeSession['permissionCheck']) => {
    this.permissionCheck = handler;
  });
  readonly setDevicePermissionHandler = vi.fn();
  readonly setSpellCheckerEnabled = vi.fn();
  readonly setProxy = vi.fn(async () => undefined);
}

describe('the viewer session', () => {
  let session: FakeSession;
  const handle = vi.fn(async () => new Response(null, { status: 204 }));

  beforeEach(() => {
    session = new FakeSession();
    H.session = session;
    H.partitions.length = 0;
    vi.mocked(protocol.handle).mockClear();
    createViewerSession({ tokenOf: (id: number) => (id === VIEW_ID ? TOKEN : undefined), liveToken: () => true, handle, log });
  });

  const gate = (url: string, webContentsId: number | undefined): boolean | undefined => {
    let cancel: boolean | undefined;
    session.beforeRequest!({ url, ...(webContentsId !== undefined ? { webContentsId } : {}) }, (response) => {
      cancel = response.cancel;
    });
    return cancel;
  };

  it('handles the scheme only on its own in-memory partition', () => {
    expect(H.partitions).toEqual([VIEWER_PARTITION]);
    expect(session.protocol.handle).toHaveBeenCalledWith(VIEWER_SCHEME, expect.any(Function));
    expect(protocol.handle).not.toHaveBeenCalled();
  });

  it('cancels another view\'s token and a request with none, and lets the view\'s own token through', () => {
    expect(gate(`${ORIGIN}/file`, VIEW_ID)).toBe(false);
    expect(gate(`${OTHER_ORIGIN}/file`, VIEW_ID)).toBe(true);
    expect(gate('damocles-viewer:///file', VIEW_ID)).toBe(true);
    expect(gate(`${ORIGIN}/file`, undefined)).toBe(true);
    expect(gate('https://example.com/', VIEW_ID)).toBe(true);
  });

  it('lets a dedicated worker, which has no webContents, load its view\'s pdf.js files by the initiator the browser set', () => {
    const verdict = (details: { url: string; initiatorOrigin?: string }): boolean | undefined => {
      let cancel: boolean | undefined;
      session.beforeRequest!(details, (response) => {
        cancel = response.cancel;
      });
      return cancel;
    };
    expect(verdict({ url: `${ORIGIN}/pdfjs/wasm/qcms_bg.wasm`, initiatorOrigin: ORIGIN })).toBe(false);
    expect(verdict({ url: `${ORIGIN}/file`, initiatorOrigin: ORIGIN })).toBe(true);
    expect(verdict({ url: `${ORIGIN}/pdfjs/wasm/qcms_bg.wasm` })).toBe(true);
  });

  it('prevents every download', () => {
    const event = { preventDefault: vi.fn() };
    session.emit('will-download', event, {}, {});
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it('sets the refusing proxy, with loopback not exempt, and turns spellcheck off', () => {
    expect(session.setProxy).toHaveBeenCalledWith({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '<-loopback>' });
    expect(session.setSpellCheckerEnabled).toHaveBeenCalledWith(false);
  });

  it('grants fullscreen through both handlers to a viewer view\'s own main frame only, and denies every device', () => {
    buildViewerView({ token: TOKEN, format: 'media', focusPart: () => undefined });
    const viewer = lastView().webContents;
    const answers: boolean[] = [];
    const ask = (contents: unknown, permission: string, requestingUrl: string, isMainFrame: boolean): void => {
      session.permissionRequest!(contents, permission, (granted) => answers.push(granted), { requestingUrl, isMainFrame });
    };
    ask(viewer, 'fullscreen', `${ORIGIN}/`, true);
    ask(viewer, 'fullscreen', `${ORIGIN}/`, false);
    ask(viewer, 'fullscreen', `${OTHER_ORIGIN}/`, true);
    ask(viewer, 'media', `${ORIGIN}/`, true);
    expect(answers).toEqual([true, false, false, false]);
    expect(session.permissionCheck!(viewer, 'fullscreen', ORIGIN, { isMainFrame: true })).toBe(true);
    expect(session.permissionCheck!(viewer, 'fullscreen', ORIGIN, { isMainFrame: false })).toBe(false);
    expect(session.permissionCheck!(viewer, 'clipboard-sanitized-write', ORIGIN, { isMainFrame: true })).toBe(false);
    const device = session.setDevicePermissionHandler.mock.calls[0]?.[0] as (() => boolean) | undefined;
    expect(device?.()).toBe(false);
  });

  it('refuses fullscreen to a PDF view, whose page never asks for it', () => {
    buildViewerView({ token: TOKEN, format: 'pdf', focusPart: () => undefined });
    const pdf = lastView().webContents;
    const answers: boolean[] = [];
    session.permissionRequest!(pdf, 'fullscreen', (granted) => answers.push(granted), { requestingUrl: `${ORIGIN}/`, isMainFrame: true });
    expect(answers).toEqual([false]);
    expect(session.permissionCheck!(pdf, 'fullscreen', ORIGIN, { isMainFrame: true })).toBe(false);
  });
});

describe('permissions', () => {
  buildViewerView({ token: TOKEN, format: 'media', focusPart: () => undefined });
  const viewer = lastView().webContents;
  // a locked page view that is not a viewer: a design or HTML preview
  buildPageView({ partition: 'design-preview', origin: `damocles-design://${TOKEN}`, focusPart: () => undefined });
  const plainPage = lastView().webContents;
  const dock = { id: 3 } as unknown as WebContents;
  registerLocalFontsContents(dock);
  const query = (contents: WebContents | null, permission: string, requester: string, isMainFrame = true): boolean => isPermissionAllowed({ contents, permission, requester, isMainFrame });

  // permissions.test.ts holds the rest of the fullscreen and exception verdicts
  it.each([
    ['a web origin in the viewer', () => query(viewer, 'fullscreen', 'https://example.com/')],
    ['the app origin in the viewer', () => query(viewer, 'fullscreen', 'app://damocles/')],
    ['a look-alike origin', () => query(viewer, 'fullscreen', `damocles-viewer://${TOKEN}0/`)],
    ['a page view that is not a viewer', () => query(plainPage, 'fullscreen', `damocles-design://${TOKEN}/`)],
    ['the theme editor dock', () => query(dock, 'fullscreen', 'app://damocles/theme-editor/index.html')],
  ])('refuses fullscreen to %s', (_name, verdict) => {
    expect(verdict()).toBe(false);
  });

  it.each([
    'clipboard-read', 'notifications', 'geolocation', 'keyboardLock', 'display-capture',
    'local-fonts', 'midi', 'midiSysex', 'openExternal', 'window-management', 'fileSystem', 'storage-access', 'top-level-storage-access',
    'speaker-selection', 'idle-detection', 'hid', 'serial', 'usb', 'mediaKeySystem', 'unknown',
  ])('refuses %s to a viewer view\'s own main frame', (permission) => {
    expect(query(viewer, permission, `${ORIGIN}/`)).toBe(false);
  });
});

// A file whose byte at position i is i % 251, read lazily in 64 KiB chunks, counting what main pulled from it.
class FakeFile {
  readonly calls: Array<{ readonly documentId: string; readonly offset: number; readonly length: number }> = [];
  produced = 0;
  open = 0;
  refusal: string | undefined;

  readonly size: number;

  constructor(size: number) {
    this.size = size;
  }

  readonly readRange = async (documentId: string, offset: number, length: number): Promise<unknown> => {
    this.calls.push({ documentId, offset, length });
    if (this.refusal !== undefined) return { ok: false, reason: this.refusal };
    const start = offset < 0 ? Math.max(0, this.size + offset) : Math.min(offset, this.size);
    const count = Math.max(0, Math.min(length, this.size - start));
    const chunks: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => {
        let at = start;
        let started = false;
        const end = start + count;
        const finish = (): IteratorReturnResult<undefined> => {
          if (started) this.open -= 1;
          started = false;
          at = end;
          return { done: true, value: undefined };
        };
        return {
          next: async () => {
            if (!started && at < end) {
              started = true;
              this.open += 1;
            }
            if (at >= end) return finish();
            const n = Math.min(64 * 1024, end - at);
            const bytes = Uint8Array.from({ length: n }, (_, k) => (at + k) % 251);
            at += n;
            this.produced += n;
            return { done: false, value: bytes };
          },
          return: async () => finish(),
        };
      },
    };
    return { ok: true, size: this.size, offset: start, length: count, chunks };
  };
}

const expected = (start: number, end: number): number[] => Array.from({ length: end - start + 1 }, (_, k) => (start + k) % 251);
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe('viewer pages and /file', () => {
  const LABELS = { video: 'Video: clip.mp4', audio: 'Audio: clip.mp4' };
  const FONT = DESKTOP_FONT_FILES[0]!.output;
  let file: FakeFile;
  let otherFile: FakeFile;
  let fileName: string;
  let asset: ReturnType<typeof vi.fn<(name: string) => Promise<Uint8Array | undefined>>>;
  let pages: { handle(request: Request): Promise<Response> };

  beforeEach(() => {
    file = new FakeFile(100);
    otherFile = new FakeFile(100);
    fileName = 'clip.mp4';
    asset = vi.fn(async (name: string) => (name === 'media.js' || name === 'media.css' ? new TextEncoder().encode('/* asset */') : undefined));
    pages = createViewerPages({
      viewOf: (token: string) => (token === TOKEN
        ? { documentId: 'doc-1', format: 'media', fileName, lang: 'el', dir: 'ltr', labels: { video: `Video: ${fileName}`, audio: `Audio: ${fileName}` } }
        : token === OTHER_TOKEN ? { documentId: 'doc-2', format: 'media', fileName: 'other.mp3', lang: 'en', dir: 'ltr', labels: LABELS } : undefined),
      readRange: (documentId: string, offset: number, length: number) => (documentId === 'doc-1' ? file.readRange(documentId, offset, length) : otherFile.readRange(documentId, offset, length)),
      crowded: () => undefined,
      asset,
      font: async (name: string) => (name === FONT ? new Uint8Array([0x77, 0x4f, 0x46, 0x32]) : undefined),
      log,
    } as never);
  });

  const get = (path: string, headers: Record<string, string> = {}, method = 'GET', origin = ORIGIN): Promise<Response> => pages.handle(new Request(`${origin}${path}`, { method, headers }));
  const bytesOf = async (response: Response): Promise<number[]> => [...new Uint8Array(await response.arrayBuffer())];

  it('serves the view\'s one file at /file, whatever query or hash the URL carries, through its document only', async () => {
    for (const path of ['/file', '/file?path=../../secret.txt', '/file?name=other.mp3#x']) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await bytesOf(response)).toEqual(expected(0, 99));
    }
    expect(new Set(file.calls.map((call) => call.documentId))).toEqual(new Set(['doc-1']));
    expect(otherFile.calls).toEqual([]);
  });

  it.each(['/file/', '/file/clip.mp4', '/files', '/FILE', '/clip.mp4', '/index.html', '/assets/', '/assets/media.js.map', '/assets/other.js', '/assets/media.js/x', '/pdfjs/pdf.mjs', '/%2e%2e/secret'])('answers %s 404 and reads nothing', async (path) => {
    const response = await get(path);
    expect(response.status).toBe(404);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(file.calls).toEqual([]);
    expect(asset.mock.calls.every(([name]) => name === 'media.js' || name === 'media.css')).toBe(true);
  });

  it('answers a token no live view holds 404 and reads nothing', async () => {
    const response = await get('/file', {}, 'GET', 'damocles-viewer://00000000000000000000000000000000');
    expect(response.status).toBe(404);
    expect(file.calls).toEqual([]);
  });

  it('refuses a method other than GET and HEAD without reading', async () => {
    const response = await get('/file', {}, 'POST');
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(file.calls).toEqual([]);
  });

  it.each(['changed', 'deleted'])('answers 412 once the pinned file is %s', async (reason) => {
    file.refusal = reason;
    const response = await get('/file', { range: 'bytes=0-9' });
    expect(response.status).toBe(412);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('refuses a read whose re-confined path or size differs from the pinned one', () => {
    const pinned = { resolvedPath: 'media/clip.mp4', size: 100 };
    expect(pinnedReadRefusal(pinned, { resolvedPath: 'media/clip.mp4', size: 100 })).toBeUndefined();
    expect(pinnedReadRefusal(pinned, { resolvedPath: 'media/other.mp4', size: 100 })).toBe('changed');
    expect(pinnedReadRefusal(pinned, { resolvedPath: 'media/clip.mp4', size: 101 })).toBe('changed');
    expect(pinnedReadRefusal(pinned, { resolvedPath: 'media/clip.mp4', size: 0 })).toBe('changed');
    expect(pinnedReadRefusal(pinned, { resolvedPath: '.git/config', size: 100 })).toBe('changed');
  });

  it('answers a satisfiable range 206 with its bytes, and an unsatisfiable one 416', async () => {
    const part = await get('/file', { range: 'bytes=10-19' });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 10-19/100');
    expect(part.headers.get('content-length')).toBe('10');
    expect(await bytesOf(part)).toEqual(expected(10, 19));
    const suffix = await get('/file', { range: 'bytes=-5' });
    expect(suffix.status).toBe(206);
    expect(await bytesOf(suffix)).toEqual(expected(95, 99));
    for (const range of ['bytes=100-', 'bytes=1000-2000', 'bytes=-0']) {
      const refused = await get('/file', { range });
      expect(refused.status).toBe(416);
      expect(refused.headers.get('content-range')).toBe('bytes */100');
      expect(refused.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('answers If-Range and several ranges with the whole file, and HEAD with its headers and no byte', async () => {
    const ifRange = await get('/file', { range: 'bytes=10-19', 'if-range': '"x"' });
    expect(ifRange.status).toBe(200);
    expect(await bytesOf(ifRange)).toEqual(expected(0, 99));
    const several = await get('/file', { range: 'bytes=0-1,5-6' });
    expect(several.status).toBe(200);
    await several.body?.cancel();
    file.produced = 0;
    const head = await get('/file', {}, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('100');
    expect(head.headers.get('accept-ranges')).toBe('bytes');
    expect(await bytesOf(head)).toEqual([]);
    expect(file.produced).toBe(0);
  });

  it('declares a 70 MiB file whole and streams it one bounded chunk per pull, releasing the read on cancel', async () => {
    file = new FakeFile(70 * 1024 * 1024);
    const bound = Math.max(FILE_CHUNK_BYTES, 64 * 1024);
    const response = await get('/file');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(70 * 1024 * 1024));
    await settle();
    expect(file.produced).toBeLessThanOrEqual(2 * bound);
    const reader = response.body!.getReader();
    for (let pull = 1; pull <= 3; pull += 1) {
      const step = await reader.read();
      expect(step.done).toBe(false);
      expect(step.value!.byteLength).toBeLessThanOrEqual(FILE_CHUNK_BYTES);
      await settle();
      expect(file.produced).toBeLessThanOrEqual((pull + 2) * bound);
    }
    await reader.cancel();
    await settle();
    const after = file.produced;
    await settle();
    expect(file.produced).toBe(after);
    expect(file.open).toBe(0);
  });

  it(`answers 429 past ${MAX_FILE_READS_IN_FLIGHT} reads in flight per view, and serves again once one ends`, async () => {
    expect(MAX_FILE_READS_IN_FLIGHT).toBe(8);
    file = new FakeFile(10 * 1024 * 1024);
    const open: Response[] = [];
    for (let at = 0; at < MAX_FILE_READS_IN_FLIGHT; at += 1) open.push(await get('/file', { range: `bytes=${at}-` }));
    expect(open.map((response) => response.status)).toEqual(Array.from({ length: MAX_FILE_READS_IN_FLIGHT }, () => 206));
    const past = await get('/file', { range: 'bytes=0-' });
    expect(past.status).toBe(429);
    expect(past.headers.get('x-content-type-options')).toBe('nosniff');
    const otherView = await get('/file', {}, 'GET', OTHER_ORIGIN);
    expect(otherView.status).toBe(200);
    await otherView.body?.cancel();
    await open[0]!.body!.cancel();
    await settle();
    const next = await get('/file', { range: 'bytes=0-9' });
    expect(next.status).toBe(206);
    await bytesOf(next);
    for (const response of open.slice(1)) await response.body!.cancel();
  });

  it('sends /file with nosniff, the sandbox policy and the format table\'s Content-Type, and no download disposition', async () => {
    for (const [name, type] of [['clip.mp4', 'video/mp4'], ['song.FLAC', 'audio/flac'], ['film.mkv', 'video/x-matroska'], ['voice.opus', 'audio/ogg'], ['take.mov', 'video/quicktime']] as const) {
      fileName = name;
      const response = await get('/file', { range: 'bytes=0-0' });
      expect(response.headers.get('content-type')).toBe(type);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(response.headers.get('content-disposition')).toBeNull();
      await response.body?.cancel();
    }
    expect(FILE_CSP).toBe("default-src 'none'; sandbox");
  });

  it('builds the page with its exact CSP, nosniff, lang and dir, and boot JSON no file name can break out of', async () => {
    fileName = '</script><script>alert(1)</script>&\u2028.mp4';
    const response = await get('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/html/);
    expect(response.headers.get('content-security-policy')).toBe(MEDIA_CSP);
    expect(MEDIA_PAGE_CSP).toBe(MEDIA_CSP);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await response.text();
    expect(html).toMatch(/<html[^>]*\slang="el"/);
    expect(html).toMatch(/<html[^>]*\sdir="ltr"/);
    expect(html.match(/<script/g)).toHaveLength(2);
    expect(html).toMatch(/<script type="module" src="\/assets\/media\.js"><\/script>/);
    expect(html).toMatch(/<link rel="?stylesheet"? href="\/assets\/media\.css">/);
    const boot = /<script([^>]*\sid="viewer-boot"[^>]*)>([^<]*)<\/script>/.exec(html);
    expect(boot?.[1]).toContain('type="application/json"');
    expect(parseViewerBoot(JSON.parse(boot![2]!))).toEqual({ format: 'media', fileName, labels: { video: `Video: ${fileName}`, audio: `Audio: ${fileName}` } });
  });

  it('serves only the app\'s own font files by name, as fonts under the sandbox policy', async () => {
    const font = await get(`/desktop-shell/fonts/${FONT}`);
    expect(font.status).toBe(200);
    expect(font.headers.get('content-type')).toBe('font/woff2');
    expect(font.headers.get('x-content-type-options')).toBe('nosniff');
    expect(font.headers.get('content-security-policy')).toBe(FILE_CSP);
    for (const path of ['/desktop-shell/fonts/', '/desktop-shell/fonts/evil.woff2', `/desktop-shell/fonts/${FONT}/x`, '/desktop-shell/fonts/geist-OFL.txt', `/desktop-shell/${FONT}`]) expect((await get(path)).status).toBe(404);
    expect(file.calls).toEqual([]);
  });

  it('serves the two page assets with nosniff and a script or style type', async () => {
    const script = await get('/assets/media.js');
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toMatch(/^text\/javascript/);
    expect(script.headers.get('x-content-type-options')).toBe('nosniff');
    const style = await get('/assets/media.css');
    expect(style.status).toBe(200);
    expect(style.headers.get('content-type')).toMatch(/^text\/css/);
  });
});

const REPORT: ViewerReport = { state: 'ready', media: 'video', width: 1920, height: 1080, durationMs: 141_000, playing: false, pictureInPicture: false, fullscreen: false };

// one wrong field each: an extra key, a missing key, a non-number, a bound passed, an unknown enum
const BAD_REPORTS: ReadonlyArray<readonly [string, unknown]> = [
  ['an extra key', { ...REPORT, url: 'file:///C:/x' }],
  ['a missing key', (({ fullscreen: _fullscreen, ...rest }) => rest)(REPORT)],
  ['a string width', { ...REPORT, width: '1920' }],
  ['a NaN height', { ...REPORT, height: Number.NaN }],
  ['an infinite duration', { ...REPORT, durationMs: Number.POSITIVE_INFINITY }],
  ['a fractional width', { ...REPORT, width: 1.5 }],
  ['a negative height', { ...REPORT, height: -1 }],
  ['a width past the bound', { ...REPORT, width: MAX_MEDIA_DIMENSION + 1 }],
  ['a duration past a safe integer', { ...REPORT, durationMs: 2 ** 53 }],
  ['an unknown state', { ...REPORT, state: 'pwned' }],
  ['an unknown media', { ...REPORT, media: 'image' }],
  ['a flag that is a number', { ...REPORT, playing: 1 }],
  ['an array', [REPORT]],
  ['null', null],
  ['a string', JSON.stringify(REPORT)],
];

describe('the report and command rules', () => {
  it('passes a well-formed report as a new object', () => {
    const parsed = parseViewerReport(REPORT);
    expect(parsed).toEqual(REPORT);
    expect(parsed).not.toBe(REPORT);
  });

  it.each(BAD_REPORTS)('rejects a report with %s', (_name, raw) => {
    expect(parseViewerReport(raw)).toBeUndefined();
  });

  it('rejects a report whose field is a getter or inherited', () => {
    const getter = { ...REPORT };
    Object.defineProperty(getter, 'width', { get: () => 1920, enumerable: true });
    expect(parseViewerReport(getter)).toBeUndefined();
    expect(parseViewerReport(Object.create(REPORT))).toBeUndefined();
  });

  it('passes only the known commands with exactly their keys', () => {
    expect(parseViewerCommand({ kind: 'pause' })).toEqual({ kind: 'pause' });
    expect(parseViewerCommand({ kind: 'reload' })).toEqual({ kind: 'reload' });
    for (const raw of [{ kind: 'eval' }, { kind: 'pause', code: 'x' }, {}, { kind: 1 }, 'pause', null]) expect(parseViewerCommand(raw)).toBeUndefined();
  });
});

describe('window.damoclesViewer', () => {
  let api: DamoclesViewerApi;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    vi.resetModules();
    H.exposed.length = 0;
    H.sent.length = 0;
    H.rendererListeners.clear();
    await import('../../../preload/file-viewer');
    expect(H.exposed.map(([key]) => key)).toEqual(['damoclesViewer']);
    api = H.exposed[0]![1] as DamoclesViewerApi;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // preload/__tests__/file-viewer.test.ts holds the rest of the preload's rules
  it('sends a valid report on the report channel and refuses every malformed one with a TypeError, sending nothing', () => {
    api.report(REPORT);
    for (const [, raw] of BAD_REPORTS) expect(() => api.report(raw as ViewerReport)).toThrow(TypeError);
    expect(H.sent).toEqual([[VIEWER_REPORT_CHANNEL, REPORT]]);
  });
});

interface Frame { detached: boolean; processId: number; routingId: number; url: string; origin: string }

class FakeContents extends EventEmitter {
  destroyed = false;
  readonly mainFrame: Frame = { detached: false, processId: 3, routingId: 1, url: `${ORIGIN}/`, origin: ORIGIN };
  readonly id: number;
  constructor(id: number) {
    super();
    this.id = id;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  getURL(): string {
    return this.mainFrame.url;
  }
}

describe('main\'s end of the bridge', () => {
  let contents: FakeContents;
  let clock: number;
  let listener: (event: unknown, raw: unknown) => void;
  const report = vi.fn();
  const view = { origin: ORIGIN, format: 'media' as const };

  beforeEach(() => {
    contents = new FakeContents(VIEW_ID);
    clock = 1_000;
    report.mockReset();
    const register = (channel: string, handler: (event: unknown, raw: unknown) => void): void => {
      if (channel === VIEWER_REPORT_CHANNEL) listener = handler;
    };
    installViewerBridge({
      ipcMain: { on: register, handle: register },
      viewOf: (sender: unknown) => (sender === contents && !contents.destroyed ? view : undefined),
      report,
      log,
      now: () => clock,
    } as never);
  });

  const frame = (overrides: Partial<Frame> = {}): Frame => ({ ...contents.mainFrame, ...overrides });
  const send = (raw: unknown, senderFrame: Frame | null = frame(), sender: FakeContents = contents): void => {
    listener({ sender, senderFrame }, raw);
  };

  it('takes a valid report from the view\'s main frame', () => {
    send(REPORT);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toBe(view);
    expect(report.mock.calls[0]?.[1]).toEqual(REPORT);
  });

  // viewer-bridge.test.ts holds the subframe, other origin, gone frame, destroyed view and rate cases
  it.each([
    ['another webContents', () => send(REPORT, frame(), new FakeContents(9))],
    ['a detached frame', () => send(REPORT, frame({ detached: true }))],
    ['a frame of another process', () => send(REPORT, frame({ processId: 4 }))],
    ['an opaque origin at the view URL', () => send(REPORT, frame({ origin: 'null' }))],
    ['a blob: document', () => send(REPORT, frame({ url: `blob:${ORIGIN}/0b4c` }))],
  ])('refuses a report from %s', (_name, act) => {
    act();
    expect(report).not.toHaveBeenCalled();
  });

  it.each(BAD_REPORTS)('drops a report with %s', (_name, raw) => {
    send(raw);
    expect(report).not.toHaveBeenCalled();
  });
});

describe('the shared sender check', () => {
  const contents = new FakeContents(VIEW_ID);
  const frame = (overrides: Partial<Frame> = {}): Frame => ({ ...contents.mainFrame, ...overrides });
  const event = (senderFrame: Frame | null) => ({ sender: contents as unknown as WebContents, senderFrame });

  it.each([
    ['no view', event(frame()), undefined, 'not a live viewer'],
    ['a frame that is gone', event(null), { origin: ORIGIN }, 'a frame that is gone'],
    ['a detached frame', event(frame({ detached: true })), { origin: ORIGIN }, 'a frame that is gone'],
    ['a subframe', event(frame({ routingId: 2 })), { origin: ORIGIN }, 'not its main frame'],
    ['another process', event(frame({ processId: 9 })), { origin: ORIGIN }, 'not its main frame'],
    ['another origin by URL', event(frame({ url: `${OTHER_ORIGIN}/` })), { origin: ORIGIN }, 'another origin'],
    ['another security origin', event(frame({ origin: OTHER_ORIGIN })), { origin: ORIGIN }, 'another origin'],
    ['the view\'s own main frame', event(frame()), { origin: ORIGIN }, undefined],
  ] as const)('answers a call from %s with the refusal its rule names, and the view\'s own main frame with none', (_name, call, view, verdict) => {
    expect(senderRefusal(call, view, 'not a live viewer')).toBe(verdict);
  });
});
