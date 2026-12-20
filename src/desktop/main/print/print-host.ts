// The print host process, started by main with PRINT_HOST_SWITCH: docs/invariants.md "File viewers", The print host
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { app, BrowserWindow, session, webFrameMain, type WebContents } from 'electron';
import { optionArgs } from '../cli';
import { reportFailures } from '../process-failures';
import { PRINT_SCHEME } from '../protocol';
import { MAX_PRINT_REASON_CHARS, parseMainToPrintHost, PRINT_HOST_DATA_PREFIX, PRINT_HOST_DATA_SWITCH, PRINT_HOST_LIFETIME_MS, PRINT_HOST_SWITCH, PRINT_TO_ENV, printOutcome, type PrintHostToMain } from './print-host-protocol';

/** Chromium's PDF viewer, an extension of the browser itself; its files and its frame load from this origin. */
export const PDF_VIEWER_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai';
// the PDF viewer's shared scripts and styles
const CHROME_RESOURCES = 'chrome://resources/';
// no persist: prefix, so the partition lives in memory
export const PRINT_HOST_PARTITION = 'print-host';
export const PRINT_OPTIONS = { silent: false, printBackground: true } as const;

export function isPrintHostLaunch(argv: readonly string[]): boolean {
  return optionArgs(argv).includes(PRINT_HOST_SWITCH);
}

export function printCopyUrl(token: string): string {
  return `${PRINT_SCHEME}://${token}/`;
}

/** Whether a request of the print window may load: the copy's URL and the PDF viewer's own files, nothing else. */
export function printHostRequestAllowed(url: string, token: string): boolean {
  return url === printCopyUrl(token) || url.startsWith(`${PDF_VIEWER_ORIGIN}/`) || url.startsWith(CHROME_RESOURCES);
}

/** Whether a subframe may navigate to url: the PDF viewer's frame, the copy inside it, and the blank frame it starts from. */
export function printHostFrameAllowed(url: string, token: string): boolean {
  return url === printCopyUrl(token) || url === 'about:blank' || url.startsWith(`${PDF_VIEWER_ORIGIN}/`);
}

/** The scheme's handler: the copy's bytes at its one URL, by GET; every other request gets nothing of it. */
export function servePrintCopy(token: string, copy: () => readonly Uint8Array[]): (request: Request) => Response {
  return (request) => {
    if (request.url !== printCopyUrl(token)) return new Response(null, { status: 404 });
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    const chunks = copy();
    let next = 0;
    // one chunk per pull, so the copy is never joined into a second buffer
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        const chunk = chunks[next++];
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/pdf', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } });
  };
}

// A frozen main thread (a classic print dialog's modal loop) never sees a timer fire, so a worker thread ends the process once
// main has gone, and at its ceiling, which the host posts once it has the whole copy.
export const HOST_WATCH = `
const { workerData, parentPort } = require('node:worker_threads');
let deadline = Infinity;
parentPort.on('message', (at) => { deadline = at; });
setInterval(() => {
  let parentGone = false;
  try { process.kill(workerData.parent, 0); } catch { parentGone = true; }
  if (parentGone || Date.now() >= deadline) process.kill(process.pid, 'SIGKILL');
}, 1000);
`;

/** The hidden print window, locked so it navigates nowhere but to the copy inside Chromium's PDF viewer. */
export function openPrintWindow(token: string): BrowserWindow {
  const window = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: {
      partition: PRINT_HOST_PARTITION,
      plugins: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      webviewTag: false,
      devTools: false,
      spellcheck: false,
      disableDialogs: true,
      navigateOnDragDrop: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // main loads the copy itself; a navigation its document asks for goes nowhere
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-frame-navigate', (event) => {
    if (!printHostFrameAllowed(event.url, token)) event.preventDefault();
  });
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  return window;
}

// Resolves once the PDF viewer's frame of the copy loaded, not the main frame, whose load comes before the viewer has the
// document and after which a print opens no dialog and never calls back. Rejects when a frame of the copy fails or the
// renderer goes.
export function copyLoaded(contents: WebContents, token: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const finished = (_event: unknown, isMainFrame: boolean, processId: number, routingId: number): void => {
      if (isMainFrame || webFrameMain.fromId(processId, routingId)?.url !== printCopyUrl(token)) return;
      done();
      resolve();
    };
    const failed = (_event: unknown, _code: number, description: string, url: string, isMainFrame: boolean): void => {
      if (!isMainFrame && url !== printCopyUrl(token)) return;
      done();
      reject(new Error(`The copy did not load: ${description}`));
    };
    const gone = (_event: unknown, details: { readonly reason: string }): void => {
      done();
      reject(new Error(`The print window's renderer ended: ${details.reason}`));
    };
    const done = (): void => {
      contents.off('did-frame-finish-load', finished);
      contents.off('did-fail-load', failed);
      contents.off('render-process-gone', gone);
    };
    contents.on('did-frame-finish-load', finished);
    contents.on('did-fail-load', failed);
    contents.on('render-process-gone', gone);
  });
}

/** Runs this process as the print host; main is the parent whose IPC channel it serves. */
export function runPrintHost(argv: readonly string[]): void {
  const log = (line: string): void => {
    process.stderr.write(`${line.slice(0, MAX_PRINT_REASON_CHARS)}\n`);
  };
  // resolves once the message is written to the channel, so an exit after it never cuts it
  const send = (message: PrintHostToMain): Promise<void> => new Promise<void>((resolve) => {
    if (process.send && process.connected) process.send(message, undefined, undefined, () => resolve());
    else resolve();
  });
  reportFailures(process, 'print-host', log, (code) => app.exit(code));
  const data = optionArgs(argv).find((arg) => arg.startsWith(PRINT_HOST_DATA_SWITCH))?.slice(PRINT_HOST_DATA_SWITCH.length);
  if (!process.send || data === undefined || path.dirname(data) !== path.resolve(os.tmpdir()) || !path.basename(data).startsWith(PRINT_HOST_DATA_PREFIX)) {
    log('[print-host] started without its channel or data folder');
    app.exit(1);
    return;
  }
  app.setPath('userData', data);
  app.dock?.hide();
  process.on('disconnect', () => app.exit(0));
  const watch = new Worker(HOST_WATCH, { eval: true, workerData: { parent: process.ppid } });
  watch.unref();
  app.on('window-all-closed', () => undefined);
  const printTo = app.isPackaged ? undefined : process.env[PRINT_TO_ENV];

  const token = randomBytes(16).toString('hex');
  const copy: Uint8Array[] = [];
  let window: BrowserWindow | undefined;
  let ended: (() => void) | undefined;
  const whole = new Promise<void>((resolve) => {
    ended = resolve;
  });
  process.on('message', (raw: unknown) => {
    const message = parseMainToPrintHost(raw);
    if (!message) {
      log('[print-host] main sent a message outside the contract');
      app.exit(1);
      return;
    }
    if (message.t === 'chunk' && ended) copy.push(message.bytes);
    else if (message.t === 'end') {
      watch.postMessage(Date.now() + PRINT_HOST_LIFETIME_MS);
      ended?.();
      ended = undefined;
    } else if (message.t === 'focus' && window) {
      // main raises Windows' dialog itself (raise-print-dialog-win32.ts); this was measured with no effect on X11
      app.focus({ steal: true });
    }
  });

  void app.whenReady().then(async () => {
    const ses = session.fromPartition(PRINT_HOST_PARTITION);
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.on('will-download', (event) => event.preventDefault());
    ses.webRequest.onBeforeRequest((details, callback) => {
      const allowed = printHostRequestAllowed(details.url, token);
      if (!allowed) log(`[print-host] refused a request of the print window (${details.url.split(':')[0] ?? ''}:)`);
      callback({ cancel: !allowed });
    });
    ses.protocol.handle(PRINT_SCHEME, servePrintCopy(token, () => copy));
    await whole;
    window = openPrintWindow(token);
    const contents = window.webContents;
    const loading = copyLoaded(contents, token);
    await contents.loadURL(printCopyUrl(token));
    await loading;
    if (printTo !== undefined) {
      await fs.writeFile(printTo, copy);
      await send({ t: 'loaded' });
      return;
    }
    await send({ t: 'loaded' });
    contents.print(PRINT_OPTIONS, (success, failureReason) => {
      void send({ t: 'ended', outcome: printOutcome(success, failureReason), reason: failureReason.slice(0, MAX_PRINT_REASON_CHARS) }).then(() => app.exit(0));
    });
  }).catch(async (err: unknown) => {
    const reason = (err instanceof Error ? err.message : String(err)).slice(0, MAX_PRINT_REASON_CHARS);
    log(`[print-host] could not print: ${reason}`);
    await send({ t: 'ended', outcome: 'failed', reason });
    app.exit(1);
  });
}
