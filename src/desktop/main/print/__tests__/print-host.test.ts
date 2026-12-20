import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  windows: [] as Array<{ readonly options: { readonly webPreferences: Record<string, unknown> }; readonly webContents: unknown }>,
  frames: new Map<string, { readonly url: string }>(),
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeContents extends EventEmitter {
    windowOpen: ((details: { url: string }) => { action: string }) | undefined;
    readonly setWebRTCIPHandlingPolicy = vi.fn();
    setWindowOpenHandler(handler: (details: { url: string }) => { action: string }): void {
      this.windowOpen = handler;
    }
  }
  class BrowserWindow {
    readonly webContents = new FakeContents();
    readonly options: { readonly webPreferences: Record<string, unknown> };
    constructor(options: { readonly webPreferences: Record<string, unknown> }) {
      this.options = options;
      H.windows.push(this);
    }
  }
  return {
    app: {},
    BrowserWindow,
    webFrameMain: { fromId: (processId: number, routingId: number) => H.frames.get(`${processId}:${routingId}`) },
  };
});

import { MAX_VIEWER_COPY_CHUNK_BYTES } from '../../../../shared/file-viewer-api';
import { PRINT_HOST_LIFETIME_MS, PRINT_HOST_SWITCH, parseMainToPrintHost, parsePrintHostMessage, printHostEnvironment, printOutcome } from '../print-host-protocol';
import { HOST_WATCH, PDF_VIEWER_ORIGIN, PRINT_HOST_PARTITION, PRINT_OPTIONS, copyLoaded, isPrintHostLaunch, openPrintWindow, printCopyUrl, printHostFrameAllowed, printHostRequestAllowed, servePrintCopy } from '../print-host';

const TOKEN = '0123456789abcdef0123456789abcdef';
const OTHER = 'ffffffffffffffffffffffffffffffff';
const COPY = [new TextEncoder().encode('%PDF-1.7\n'), new TextEncoder().encode('1 0 obj\n%%EOF\n')];

beforeEach(() => {
  H.windows.length = 0;
  H.frames.clear();
});

describe('the print host launch', () => {
  it('is the app started with its switch, before any --', () => {
    expect(isPrintHostLaunch(['electron', 'main.js', PRINT_HOST_SWITCH])).toBe(true);
    expect(isPrintHostLaunch(['electron', 'main.js'])).toBe(false);
    expect(isPrintHostLaunch(['damocles', '--', PRINT_HOST_SWITCH])).toBe(false);
  });
});

describe('the print copy\'s one URL', () => {
  const serve = servePrintCopy(TOKEN, () => COPY);
  const body = async (response: Response): Promise<string> => new TextDecoder().decode(await response.arrayBuffer());

  it('serves the copy from memory at its token URL, as a PDF never sniffed', async () => {
    const response = await serve(new Request(printCopyUrl(TOKEN)));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await body(response)).toBe('%PDF-1.7\n1 0 obj\n%%EOF\n');
  });

  it.each([
    ['another token', `damocles-print://${OTHER}/`],
    ['another path', `damocles-print://${TOKEN}/copy.pdf`],
    ['a query', `damocles-print://${TOKEN}/?x=1`],
  ])('answers %s with a 404 and no byte of the copy', async (_name, url) => {
    const response = await serve(new Request(url));
    expect(response.status).toBe(404);
    expect(await body(response)).toBe('');
  });

  it('answers any method but GET with a 405', async () => {
    for (const method of ['POST', 'PUT', 'HEAD']) expect((await serve(new Request(printCopyUrl(TOKEN), { method }))).status).toBe(405);
  });
});

describe('the requests the print host lets out', () => {
  it('passes its token URL and Chromium\'s PDF viewer\'s own files only', () => {
    expect(printHostRequestAllowed(printCopyUrl(TOKEN), TOKEN)).toBe(true);
    expect(printHostRequestAllowed(`${PDF_VIEWER_ORIGIN}/index.html`, TOKEN)).toBe(true);
    expect(printHostRequestAllowed('chrome://resources/js/assert.js', TOKEN)).toBe(true);
  });

  it.each([
    `damocles-print://${OTHER}/`,
    `damocles-print://${TOKEN}/other`,
    'https://example.com/',
    'http://127.0.0.1:8080/',
    'file:///C:/Windows/win.ini',
    'data:application/pdf;base64,JVBERi0=',
    'chrome://settings/',
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/index.html',
    `${PDF_VIEWER_ORIGIN}.example.com/`,
    'damocles-viewer://0123456789abcdef0123456789abcdef/file',
    'app://damocles/index.html',
  ])('refuses %s', (url) => {
    expect(printHostRequestAllowed(url, TOKEN)).toBe(false);
  });
});

describe('the print window', () => {
  const navigation = () => {
    const window = openPrintWindow(TOKEN) as unknown as { readonly webContents: import('node:events').EventEmitter & { windowOpen?: (details: { url: string }) => { action: string } } };
    const fire = (event: string, url: string, extra: Record<string, unknown> = {}): boolean => {
      const prevent = vi.fn();
      window.webContents.emit(event, { url, preventDefault: prevent, ...extra });
      return prevent.mock.calls.length > 0;
    };
    return { window, fire };
  };

  it('is a hidden window on an in-memory partition with plugins on, sandboxed, with no preload', () => {
    openPrintWindow(TOKEN);
    const { webPreferences, ...options } = H.windows[0]!.options as { webPreferences: Record<string, unknown> } & Record<string, unknown>;
    expect(options['show']).toBe(false);
    expect(PRINT_HOST_PARTITION.startsWith('persist:')).toBe(false);
    expect(webPreferences).toMatchObject({ partition: PRINT_HOST_PARTITION, plugins: true, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webSecurity: true, webviewTag: false, devTools: false });
    expect('preload' in webPreferences).toBe(false);
  });

  it('navigates its main frame nowhere, its token URL included, and opens no window', () => {
    const { window, fire } = navigation();
    for (const url of [printCopyUrl(TOKEN), 'https://example.com/', 'about:blank', `${PDF_VIEWER_ORIGIN}/index.html`]) expect(fire('will-navigate', url), url).toBe(true);
    expect(window.webContents.windowOpen!({ url: 'https://example.com/' })).toEqual({ action: 'deny' });
    expect(fire('will-redirect', `${PDF_VIEWER_ORIGIN}/index.html`, { isMainFrame: false })).toBe(true);
  });

  it('lets a frame navigate only to the PDF viewer, its copy and about:blank', () => {
    const { fire } = navigation();
    for (const url of [printCopyUrl(TOKEN), 'about:blank', `${PDF_VIEWER_ORIGIN}/index.html`, `${PDF_VIEWER_ORIGIN}/62bd613b-9c3b-45d8-a4fa-374fa1f5b084`]) expect(fire('will-frame-navigate', url, { isMainFrame: false }), url).toBe(false);
    for (const url of [`damocles-print://${OTHER}/`, 'https://example.com/', 'javascript:alert(1)', 'data:text/html,x', 'chrome://settings/', 'about:srcdoc']) expect(fire('will-frame-navigate', url, { isMainFrame: false }), url).toBe(true);
    expect(printHostFrameAllowed(`${PDF_VIEWER_ORIGIN}/index.html`, TOKEN)).toBe(true);
  });

  it('counts the copy loaded once the PDF viewer\'s frame of its token URL finished, never at the main frame\'s load', async () => {
    const window = openPrintWindow(TOKEN) as unknown as { readonly webContents: import('node:events').EventEmitter };
    let loaded = false;
    const waiting = copyLoaded(window.webContents as never, TOKEN).then(() => { loaded = true; });
    H.frames.set('3:1', { url: printCopyUrl(TOKEN) });
    H.frames.set('3:2', { url: `${PDF_VIEWER_ORIGIN}/index.html` });
    H.frames.set('3:3', { url: printCopyUrl(TOKEN) });
    window.webContents.emit('did-frame-finish-load', {}, true, 3, 1);
    window.webContents.emit('did-frame-finish-load', {}, false, 3, 2);
    await Promise.resolve();
    expect(loaded).toBe(false);
    window.webContents.emit('did-frame-finish-load', {}, false, 3, 3);
    await waiting;
    expect(loaded).toBe(true);
  });

  it('fails the load when the main frame, or the viewer\'s frame of the copy, does not load, or the renderer goes', async () => {
    const window = openPrintWindow(TOKEN) as unknown as { readonly webContents: import('node:events').EventEmitter };
    const main = copyLoaded(window.webContents as never, TOKEN);
    window.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', printCopyUrl(TOKEN), true);
    await expect(main).rejects.toThrow('ERR_FILE_NOT_FOUND');
    const frame = copyLoaded(window.webContents as never, TOKEN);
    window.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://example.com/', false);
    window.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', printCopyUrl(TOKEN), false);
    await expect(frame).rejects.toThrow('ERR_FAILED');
    const renderer = copyLoaded(window.webContents as never, TOKEN);
    window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await expect(renderer).rejects.toThrow('crashed');
  });

  it('prints through the system dialog, never silently', () => {
    expect(PRINT_OPTIONS).toEqual({ silent: false, printBackground: true });
  });
});

describe('the print host\'s lifetime', () => {
  const watch = (parentAlive: () => boolean) => {
    let tick: (() => void) | undefined;
    let post: ((deadline: number) => void) | undefined;
    let clock = 1_000;
    const kills: Array<[number, unknown]> = [];
    runInNewContext(HOST_WATCH, {
      require: (name: string) => {
        if (name !== 'node:worker_threads') throw new Error(`the watch requires ${name}`);
        return { workerData: { parent: 7 }, parentPort: { on: (event: string, listener: (deadline: number) => void) => { if (event === 'message') post = listener; } } };
      },
      setInterval: (callback: () => void) => {
        tick = callback;
      },
      Date: { now: () => clock },
      process: {
        pid: 42,
        kill: (pid: number, signal: unknown) => {
          if (signal === 0) {
            if (!parentAlive()) throw new Error('ESRCH');
            return true;
          }
          kills.push([pid, signal]);
          return true;
        },
      },
    });
    return { kills, at: (ms: number) => { clock = ms; tick!(); }, copyEnded: () => post!(clock + PRINT_HOST_LIFETIME_MS) };
  };

  it('ends at its ceiling, counted from the copy\'s end, killing itself, and not before', () => {
    const { kills, at, copyEnded } = watch(() => true);
    at(1_000 + 3 * PRINT_HOST_LIFETIME_MS);
    expect(kills).toEqual([]);
    copyEnded();
    at(1_000 + 4 * PRINT_HOST_LIFETIME_MS - 1);
    expect(kills).toEqual([]);
    at(1_000 + 4 * PRINT_HOST_LIFETIME_MS);
    expect(kills).toEqual([[42, 'SIGKILL']]);
  });

  it('ends as soon as main is gone', () => {
    let alive = true;
    const { kills, at } = watch(() => alive);
    at(2_000);
    expect(kills).toEqual([]);
    alive = false;
    at(3_000);
    expect(kills).toEqual([[42, 'SIGKILL']]);
  });
});

describe('the channel', () => {
  it('takes main\'s chunks within the copy bound, its end and focus, and nothing else', () => {
    expect(parseMainToPrintHost({ t: 'chunk', bytes: COPY[0] })).toEqual({ t: 'chunk', bytes: COPY[0] });
    expect(parseMainToPrintHost({ t: 'end' })).toEqual({ t: 'end' });
    expect(parseMainToPrintHost({ t: 'focus' })).toEqual({ t: 'focus' });
    for (const raw of [{ t: 'chunk', bytes: new Uint8Array(0) }, { t: 'chunk', bytes: new Uint8Array(MAX_VIEWER_COPY_CHUNK_BYTES + 1) }, { t: 'chunk', bytes: [37] }, { t: 'print' }, null, 'end']) expect(parseMainToPrintHost(raw)).toBeUndefined();
  });

  it('takes the host\'s load and outcome, and refuses an unknown outcome or a long reason', () => {
    expect(parsePrintHostMessage({ t: 'loaded' })).toEqual({ t: 'loaded' });
    expect(parsePrintHostMessage({ t: 'ended', outcome: 'cancelled', reason: 'Print job canceled' })).toEqual({ t: 'ended', outcome: 'cancelled', reason: 'Print job canceled' });
    for (const raw of [{ t: 'ended', outcome: 'exploded', reason: '' }, { t: 'ended', outcome: 'failed', reason: 'x'.repeat(501) }, { t: 'ended', outcome: 'failed' }, { t: 'ready' }, undefined]) expect(parsePrintHostMessage(raw)).toBeUndefined();
  });

  it('gives the host the renderer\'s environment and, off Windows, what the print dialog reads, never a key or token', () => {
    const env = { PATH: '/usr/bin', HOME: '/home/a', DISPLAY: ':0', CUPS_SERVER: 'print.example:631', GTK_THEME: 'Adwaita:dark', XDG_DATA_DIRS: '/usr/share', OPENAI_API_KEY: 'sk-secret', GITHUB_TOKEN: 'ghp_secret', DAMOCLES_CREDENTIAL_NONCE: 'n' };
    expect(printHostEnvironment(env, 'linux')).toEqual({ PATH: '/usr/bin', HOME: '/home/a', DISPLAY: ':0', CUPS_SERVER: 'print.example:631', GTK_THEME: 'Adwaita:dark', XDG_DATA_DIRS: '/usr/share' });
    expect(printHostEnvironment({ Path: 'C:\\Windows', CUPS_SERVER: 'x', OPENAI_API_KEY: 'sk-secret' }, 'win32')).toEqual({ Path: 'C:\\Windows' });
  });

  it('reads Chromium\'s print answers as outcomes', () => {
    expect(printOutcome(true, '')).toBe('printed');
    expect(printOutcome(false, 'Print job canceled')).toBe('cancelled');
    expect(printOutcome(false, 'Failed to enumerate printers')).toBe('no-printer');
    expect(printOutcome(false, 'No printers available on the network')).toBe('no-printer');
    expect(printOutcome(false, 'Print job failed')).toBe('failed');
    expect(printOutcome(false, '')).toBe('failed');
  });
});

describe('the source', () => {
  const SRC = join(__dirname, '..', '..', '..', '..');
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(full);
    return /\.(ts|vue|mts)$/.test(entry.name) ? [full] : [];
  });
  const sources = files(SRC).map((file) => [relative(SRC, file).split(sep).join('/'), readFileSync(file, 'utf8')] as const);

  it('turns on plugins only in the print host', () => {
    expect(sources.filter(([, text]) => /\bplugins\s*:\s*true\b/.test(text)).map(([file]) => file)).toEqual(['desktop/main/print/print-host.ts']);
  });

  it('calls print on a webContents only in the print host, and never silently', () => {
    expect(sources.filter(([, text]) => /\b(?:webContents|contents)\s*\.\s*print\s*\(/.test(text)).map(([file]) => file)).toEqual(['desktop/main/print/print-host.ts']);
    expect(sources.filter(([, text]) => /silent\s*:\s*true/.test(text)).map(([file]) => file)).toEqual([]);
  });
});
