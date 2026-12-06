import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const partitions: string[] = [];
const fake = vi.hoisted(() => ({ session: undefined as unknown }));

vi.mock('electron', () => ({
  session: {
    fromPartition: (partition: string) => {
      partitions.push(partition);
      return fake.session;
    },
  },
  protocol: { handle: vi.fn() },
}));

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ARTIFACT_PARTITION, MAX_ARTIFACT_DOWNLOAD_BYTES, artifactHeaders, createArtifactSession, placeDownload, serveArtifactRequest, type ArtifactPagePolicyDeps, type ArtifactSessionDeps } from '../artifacts/artifact-session';
import type { ArtifactPageView } from '../artifacts/artifact-bridge';

class FakeSession extends EventEmitter {
  handler: ((request: Request) => Promise<Response>) | undefined;
  beforeRequest: ((details: { url: string }, callback: (response: { cancel: boolean }) => void) => void) | undefined;
  readonly protocol = {
    handle: vi.fn((scheme: string, handler: (request: Request) => Promise<Response>) => {
      expect(scheme).toBe('damocles-artifact');
      this.handler = handler;
    }),
  };
  readonly webRequest = {
    onBeforeRequest: vi.fn((listener: FakeSession['beforeRequest']) => {
      this.beforeRequest = listener;
    }),
  };
  readonly setPermissionRequestHandler = vi.fn<(handler: (contents: unknown, permission: string, callback: (granted: boolean) => void, details: { requestingUrl: string; isMainFrame: boolean }) => void) => void>();
  readonly setPermissionCheckHandler = vi.fn<(handler: (...args: unknown[]) => boolean) => void>();
  readonly setDevicePermissionHandler = vi.fn();
  readonly setSpellCheckerEnabled = vi.fn();
  readonly setProxy = vi.fn(async () => undefined);
}

const TOKEN = '0123456789abcdef0123456789abcdef';
const ARTIFACT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard';
const PAGE = new TextEncoder().encode('<html><body>Dashboard</body></html>');
const FONT = new Uint8Array([0x77, 0x4f, 0x46, 0x32]);
const FONT_SHA = 'a'.repeat(64);
// the plan's page CSP: scripts always on, eval for chart libraries, nothing off the page's origin, and the CSP sandbox
const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
  + "img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; worker-src 'self' blob:; "
  + "connect-src 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; "
  + 'sandbox allow-scripts allow-same-origin allow-downloads';

let session: FakeSession;
let read: ReturnType<typeof vi.fn<ArtifactSessionDeps['read']>>;
let font: ReturnType<typeof vi.fn<ArtifactSessionDeps['font']>>;
const logged: string[] = [];
const VIEW_ORIGIN = `damocles-artifact://${TOKEN}`;
const viewContents = { id: 4, isDestroyed: () => false };
let granted: boolean;
let staging: string;
let saveDir: string;
let askSavePath: Mock<ArtifactPagePolicyDeps['askSavePath']>;
let tooLarge: Mock<ArtifactPagePolicyDeps['tooLarge']>;

beforeEach(() => {
  session = new FakeSession();
  fake.session = session;
  partitions.length = 0;
  logged.length = 0;
  read = vi.fn<ArtifactSessionDeps['read']>(async (_target, relPath) => (relPath === 'index.html' || relPath === 'assets/app.js' ? { bytes: PAGE } : relPath === 'assets/big.png' ? 'tooLarge' : undefined));
  font = vi.fn<ArtifactSessionDeps['font']>(async (sha256, ext) => (sha256 === FONT_SHA && ext === 'woff2' ? { bytes: FONT, mime: 'font/woff2' } : undefined));
  const deps: ArtifactSessionDeps = {
    targetOf: (token) => (token === TOKEN ? { authority: 'ssh:host', panelId: 'view-1', artifactId: ARTIFACT } : undefined),
    read,
    font,
    log: (line) => logged.push(line),
  };
  granted = false;
  staging = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-downloads-'));
  saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-saves-'));
  let staged = 0;
  const view: ArtifactPageView = {
    origin: VIEW_ORIGIN,
    target: { authority: 'ssh:host', panelId: 'view-1', artifactId: ARTIFACT },
    takeGesture: () => {
      const had = granted;
      granted = false;
      return had;
    },
    document: new AbortController().signal,
  };
  askSavePath = vi.fn(async (name: string) => path.join(saveDir, name));
  tooLarge = vi.fn();
  const policy: ArtifactPagePolicyDeps = {
    viewOf: (contents) => (contents === (viewContents as unknown) ? view : undefined),
    stagingPath: () => path.join(staging, `d${++staged}`),
    askSavePath,
    tooLarge,
    log: (line) => logged.push(line),
  };
  void createArtifactSession((request) => serveArtifactRequest(request, deps), policy);
});
afterEach(() => {
  for (const folder of [staging, saveDir]) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

const get = (url: string, method = 'GET'): Promise<Response> => session.handler!(new Request(url, { method }));

describe('the artifact-preview session', () => {
  it('is one in-memory partition with no spellcheck or reachable proxy, cancelling a download from no artifact view', () => {
    expect(partitions).toEqual([ARTIFACT_PARTITION]);
    expect(ARTIFACT_PARTITION).not.toMatch(/^persist:/);
    expect(session.setPermissionRequestHandler).toHaveBeenCalledOnce();
    expect(session.setPermissionCheckHandler).toHaveBeenCalledOnce();
    expect(session.setDevicePermissionHandler).toHaveBeenCalledOnce();
    expect(session.setSpellCheckerEnabled).toHaveBeenCalledWith(false);
    expect(session.setProxy).toHaveBeenCalledWith({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '<-loopback>' });
    const download = { preventDefault: vi.fn() };
    session.emit('will-download', download, new FakeDownload(1), { id: 9, isDestroyed: () => false });
    expect(download.preventDefault).toHaveBeenCalledOnce();
  });

  it('cancels every request on the partition that is not the artifact scheme', () => {
    const verdict = (url: string): boolean => {
      let cancel: boolean | undefined;
      session.beforeRequest!({ url }, (response) => {
        cancel = response.cancel;
      });
      return cancel!;
    };
    for (const url of ['https://example.com/', 'http://127.0.0.1:8080/', 'ws://127.0.0.1:9/', 'wss://example.com/', 'file:///C:/Windows/win.ini', 'app://damocles/shell/index.html', `damocles-design://${TOKEN}/screens/S1.html`, 'blob:damocles-artifact://x/y']) {
      expect(verdict(url), url).toBe(true);
    }
    expect(verdict(`damocles-artifact://${TOKEN}/index.html`)).toBe(false);
  });

  it("serves a live view's file through its host chat's core, with the page CSP and the served headers", async () => {
    const response = await get(`damocles-artifact://${TOKEN}/index.html`);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PAGE);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toBe(CSP);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(read).toHaveBeenCalledWith({ authority: 'ssh:host', panelId: 'view-1', artifactId: ARTIFACT }, 'index.html');
    expect((await get(`damocles-artifact://${TOKEN}/assets/app.js`)).headers.get('content-type')).toBe('text/javascript; charset=utf-8');
  });

  it('refuses another method, an unknown token, a path out of the folder, a malformed escape and an unserved type, reading none', async () => {
    for (const method of ['POST', 'PUT', 'HEAD']) expect((await get(`damocles-artifact://${TOKEN}/index.html`, method)).status).toBe(405);
    expect((await get(`damocles-artifact://${'f'.repeat(32)}/index.html`)).status).toBe(404);
    expect((await get(`damocles-artifact://${TOKEN}/assets%5c..%5c..%5cmeta.json`)).status).toBe(404);
    expect((await get(`damocles-artifact://${TOKEN}/%E0%A4%A.html`)).status).toBe(404);
    expect((await get(`damocles-artifact://${TOKEN}/assets/tool.exe`)).status).toBe(404);
    expect((await get(`damocles-artifact://${TOKEN}/assets/module.wasm`)).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });

  it('decodes the path once, so an escaped escape names a file of that literal name', async () => {
    await get(`damocles-artifact://${TOKEN}/assets/a%2541.js`);
    expect(read).toHaveBeenCalledWith(expect.anything(), 'assets/a%41.js');
  });

  it('carries the CSP and the served headers on every refusal', async () => {
    const refusals = [
      await get(`damocles-artifact://${TOKEN}/index.html`, 'POST'),
      await get(`damocles-artifact://${'f'.repeat(32)}/index.html`),
      await get(`damocles-artifact://${TOKEN}/assets/big.png`),
      await get(`damocles-artifact://${TOKEN}/missing.html`),
      await get(`damocles-artifact://${TOKEN}/_damocles/theme/fonts/${'b'.repeat(64)}.woff2`),
    ];
    read.mockRejectedValueOnce(new Error('The core of ssh:host is not connected'));
    refusals.push(await get(`damocles-artifact://${TOKEN}/index.html`));
    expect(refusals.map((response) => response.status)).toEqual([405, 404, 404, 404, 404, 500]);
    for (const response of refusals) {
      for (const [name, value] of Object.entries(artifactHeaders())) expect(response.headers.get(name), name).toBe(value);
      expect(response.headers.get('content-security-policy')).toBe(CSP);
    }
  });

  it('serves the reserved font path from the theme and app fonts only, never from the core', async () => {
    const served = await get(`damocles-artifact://${TOKEN}/_damocles/theme/fonts/${FONT_SHA}.woff2`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('font/woff2');
    expect(served.headers.get('content-security-policy')).toBe(CSP);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(FONT);
    expect(font).toHaveBeenCalledWith(FONT_SHA, 'woff2');
    for (const pathname of [`${FONT_SHA}.ttf`, `${FONT_SHA.toUpperCase()}.woff2`, `${FONT_SHA}.svg`, `${FONT_SHA.slice(1)}.woff2`, 'x/../index.html', '']) {
      expect((await get(`damocles-artifact://${TOKEN}/_damocles/theme/fonts/${pathname}`)).status, pathname).toBe(404);
    }
    expect(read).not.toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^_damocles\//));
  });

  it('answers 500 and logs the artifact, never the token, when the core read fails', async () => {
    read.mockRejectedValueOnce(new Error('The core of ssh:host is not connected'));
    expect((await get(`damocles-artifact://${TOKEN}/index.html`)).status).toBe(500);
    expect(logged.join('\n')).toContain(ARTIFACT);
    expect(logged.join('\n')).not.toContain(TOKEN);
  });
});

class FakeDownload extends EventEmitter {
  received = 0;
  savePath: string | undefined;
  readonly cancel = vi.fn(() => this.emit('done', {}, 'cancelled'));
  private readonly total: number;
  private readonly name: string;
  constructor(total: number, name = 'report.csv') {
    super();
    this.total = total;
    this.name = name;
  }
  getTotalBytes(): number {
    return this.total;
  }
  getReceivedBytes(): number {
    return this.received;
  }
  getFilename(): string {
    return this.name;
  }
  setSavePath(filePath: string): void {
    this.savePath = filePath;
  }
  // Chromium writes the bytes to the save path, then reports the end
  finish(bytes: Uint8Array): void {
    this.received = bytes.byteLength;
    fs.writeFileSync(this.savePath!, bytes);
    this.emit('done', {}, 'completed');
  }
}

describe('the clipboard permission', () => {
  const ask = (permission: string, details = { requestingUrl: `${VIEW_ORIGIN}/index.html`, isMainFrame: true }, contents: unknown = viewContents): boolean => {
    let answer: boolean | undefined;
    session.setPermissionRequestHandler.mock.calls[0]![0](contents, permission, (allowed) => {
      answer = allowed;
    }, details);
    return answer!;
  };

  it("grants one clipboard-sanitized-write per click, to the view's main frame on its own origin", () => {
    expect(ask('clipboard-sanitized-write')).toBe(false);
    granted = true;
    expect(ask('clipboard-sanitized-write')).toBe(true);
    expect(ask('clipboard-sanitized-write')).toBe(false);
  });

  it('refuses a subframe, another origin, another webContents and every other permission, keeping the click', () => {
    granted = true;
    expect(ask('clipboard-sanitized-write', { requestingUrl: `${VIEW_ORIGIN}/index.html`, isMainFrame: false })).toBe(false);
    expect(ask('clipboard-sanitized-write', { requestingUrl: 'damocles-artifact://ffffffffffffffffffffffffffffffff/index.html', isMainFrame: true })).toBe(false);
    expect(ask('clipboard-sanitized-write', undefined, { id: 9, isDestroyed: () => false })).toBe(false);
    for (const permission of ['clipboard-read', 'media', 'notifications', 'geolocation', 'local-fonts', 'fullscreen']) expect(ask(permission), permission).toBe(false);
    expect(granted).toBe(true);
  });

  it('answers every permission check no, spending no click', () => {
    granted = true;
    expect(session.setPermissionCheckHandler.mock.calls[0]![0](viewContents, 'clipboard-sanitized-write', VIEW_ORIGIN, { isMainFrame: true })).toBe(false);
    expect(granted).toBe(true);
  });
});

describe('a page download', () => {
  const start = (item: FakeDownload): { preventDefault: ReturnType<typeof vi.fn> } => {
    const event = { preventDefault: vi.fn() };
    session.emit('will-download', event, item, viewContents);
    return event;
  };

  it('is cancelled with no click in the page before it, asking nothing', () => {
    expect(start(new FakeDownload(10)).preventDefault).toHaveBeenCalledOnce();
    expect(askSavePath).not.toHaveBeenCalled();
    expect(logged.join('\n')).toContain('no click or key');
  });

  it('opens the Save dialog every time and lands where the user answered, one download per click', async () => {
    granted = true;
    const item = new FakeDownload(3);
    expect(start(item).preventDefault).not.toHaveBeenCalled();
    expect(askSavePath).toHaveBeenCalledWith('report.csv');
    expect(path.dirname(item.savePath!)).toBe(staging);
    item.finish(new Uint8Array([1, 2, 3]));
    await vi.waitFor(() => expect(fs.readdirSync(staging)).toEqual([]));
    expect(fs.readdirSync(saveDir)).toEqual(['report.csv']);
    expect(fs.readFileSync(path.join(saveDir, 'report.csv'))).toEqual(Buffer.from([1, 2, 3]));
    expect(start(new FakeDownload(3)).preventDefault).toHaveBeenCalledOnce();
    expect(askSavePath).toHaveBeenCalledOnce();
  });

  it('is cancelled and saves nothing when the user cancels the Save dialog', async () => {
    granted = true;
    askSavePath.mockResolvedValueOnce(undefined);
    const item = new FakeDownload(3);
    start(item);
    await vi.waitFor(() => expect(item.cancel).toHaveBeenCalled());
    expect(fs.readdirSync(saveDir)).toEqual([]);
  });

  it('is cancelled past 50 MiB by its declared size, or by the bytes received', async () => {
    granted = true;
    expect(start(new FakeDownload(MAX_ARTIFACT_DOWNLOAD_BYTES + 1)).preventDefault).toHaveBeenCalledOnce();
    expect(tooLarge).toHaveBeenCalledOnce();
    granted = true;
    // a size unknown up front (0) is checked as the bytes arrive
    const item = new FakeDownload(0);
    start(item);
    item.received = MAX_ARTIFACT_DOWNLOAD_BYTES + 1;
    item.emit('updated', {}, 'progressing');
    expect(item.cancel).toHaveBeenCalledOnce();
    expect(tooLarge).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(fs.readdirSync(staging)).toEqual([]));
    expect(fs.readdirSync(saveDir)).toEqual([]);
  });

  it('logs the artifact and removes the staged file when the copy to the chosen path fails', async () => {
    granted = true;
    askSavePath.mockResolvedValueOnce(path.join(saveDir, 'no-such-folder', 'report.csv'));
    const item = new FakeDownload(1);
    start(item);
    item.finish(new Uint8Array([7]));
    await vi.waitFor(() => expect(logged.some((line) => line.startsWith(`[artifacts] a download of artifact ${ARTIFACT} failed:`))).toBe(true));
    await vi.waitFor(() => expect(fs.readdirSync(staging)).toEqual([]));
    expect(fs.readdirSync(saveDir)).toEqual([]);
  });

  it('places a download whose chosen name is at the file system bound', async () => {
    const staged = path.join(staging, 'd');
    fs.writeFileSync(staged, 'x');
    const target = path.join(saveDir, `${'a'.repeat(251)}.csv`);
    await placeDownload(staged, target);
    expect(fs.readdirSync(saveDir)).toEqual([path.basename(target)]);
  });

  it.runIf(process.platform === 'win32')('retries the rename while another process holds the chosen file open', async () => {
    const staged = path.join(staging, 'd');
    fs.writeFileSync(staged, 'new');
    const target = path.join(saveDir, 'report.csv');
    fs.writeFileSync(target, 'old');
    const rename = fs.promises.rename;
    const held = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })).mockImplementation(rename);
    try {
      await placeDownload(staged, target);
      expect(held).toHaveBeenCalledTimes(2);
    } finally {
      held.mockRestore();
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(fs.readdirSync(saveDir)).toEqual(['report.csv']);
  });

  it("logs a view's refused downloads once", () => {
    // a fresh webContents, since the log remembers each one for the process
    const contents = { id: 12, isDestroyed: () => false };
    for (let index = 0; index < 3; index++) session.emit('will-download', { preventDefault: vi.fn() }, new FakeDownload(1), contents);
    expect(logged.filter((line) => line.includes('no click or key'))).toHaveLength(1);
  });
});
