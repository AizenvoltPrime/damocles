import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({ webPreferences: [] as unknown[] }));

vi.mock('electron', async () => (await import('./fake-overlay-electron')).fakeOverlayElectron(H.webPreferences));

import { MAX_MESSAGE_ACTIONS, OVERLAY_ACK_TIMEOUT_MS, OVERLAY_CHANNELS, OVERLAY_REQUEST_PUSHES, type CommitFlyoutRequest, type OverlayAnswer, type OverlayRasterRequest, type OverlayRequest, type RasterArt } from '../../preload/overlay-channels';
import { createQuickPickManyAsker, OverlayHost, overlayHtml, parseMessageRequest, parseOverlayAnswer, parseOverlayRequest, parseQuickPickRequest, RASTER_TIMEOUT_MS, type QuickPickAskerDeps } from '../overlay';
import { OVERLAY_PAGE_URL, resolveAppRequest } from '../protocol';
import { fakeOverlayWindow, type FakeOverlayView } from './fake-overlay-electron';
import { pngFixture } from './png-fixture';

type FakeView = FakeOverlayView;

const MENU: OverlayRequest = {
  kind: 'menu',
  label: 'Actions for Fix login',
  anchor: { x: 10, y: 20, width: 100, height: 24 },
  items: [
    { kind: 'item', id: 'open', label: 'Open', icon: 'message-square' },
    { kind: 'separator' },
    { kind: 'item', id: 'delete', label: 'Delete chat', icon: 'trash-2', danger: true },
    { kind: 'item', id: 'off', label: 'Remove tag', disabled: true },
  ],
};

const fakeWindow = fakeOverlayWindow;

let window: ReturnType<typeof fakeWindow>;
let lines: string[];
let focusedOutside: number;
let activations: number;
let closings: number;
let redraws: number;
let host: OverlayHost;

function view(): FakeView {
  return host.view as unknown as FakeView;
}

function own(): { sender: unknown; senderFrame: { url: string; parent: null } } {
  return { sender: view().webContents, senderFrame: { url: OVERLAY_PAGE_URL, parent: null } };
}

function emit(channel: string, event: unknown, ...args: unknown[]): void {
  view().webContents.ipc.emit(channel, event, ...args);
}

function loaded(): void {
  host.load();
  view().webContents.emit('did-finish-load');
}

function sentKinds(): string[] {
  return view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.request).map(([, payload]) => (payload as { request: OverlayRequest }).request.kind);
}

function lastRequestId(): string {
  const sent = view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.request);
  return (sent.at(-1)?.[1] as { requestId: string }).requestId;
}

// The page acknowledges the last request and reports it rendered, as OverlayApp does; resolves its id.
function onScreen(): string {
  const id = lastRequestId();
  emit(OVERLAY_CHANNELS.ack, own(), id);
  emit(OVERLAY_CHANNELS.shown, own(), id);
  return id;
}

function outcome(promise: Promise<unknown>): { value?: unknown; error?: Error } {
  const result: { value?: unknown; error?: Error } = {};
  promise.then((value) => (result.value = value), (err: Error) => (result.error = err));
  return result;
}

function cancelled(): string[] {
  return view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.cancel).map(([, id]) => id as string);
}

// Blocks main's event loop for `ms`: the fake clock jumps and each timer that came due fires once, as Node runs them
// after a block, before the IPC that arrived meanwhile.
function stallMain(ms: number): void {
  (setTimeout as unknown as { clock: { jump: (by: number) => void } }).clock.jump(ms);
}

const returnFocus = { focus: vi.fn(), isDestroyed: () => false };

beforeEach(() => {
  vi.useFakeTimers();
  window = fakeWindow();
  lines = [];
  focusedOutside = 0;
  activations = 0;
  closings = 0;
  redraws = 0;
  returnFocus.focus.mockClear();
  H.webPreferences.length = 0;
  host = new OverlayHost({
    window: window as never,
    preloadPath: 'preload-overlay.js',
    state: () => ({ locale: 'en', platform: 'win32' }),
    focusOutside: () => {
      focusedOutside++;
    },
    awaitActivation: () => {
      activations++;
    },
    modeChanged: () => undefined,
    popupsClosed: () => {
      closings++;
    },
    canRasterize: () => {
      redraws++;
    },
    log: (line) => lines.push(line),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('overlay page', () => {
  it('is served in memory at its exact URL under a nonce CSP with workers only from the shell assets and no remote source', () => {
    expect(OVERLAY_PAGE_URL).toBe('app://damocles/overlay/index.html');
    expect(resolveAppRequest(OVERLAY_PAGE_URL, process.cwd())).toEqual({ kind: 'overlay' });
    expect(resolveAppRequest('app://damocles/overlay/other.html', process.cwd())).toBeUndefined();
    const html = overlayHtml({ kind: 'dark', css: ':root{}', trustedCss: ':root{}', reducedMotion: false, fileIconTheme: 'material' }, 'el', 'overlay');
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(csp).toBe(`default-src 'none'; style-src app://damocles 'unsafe-inline'; script-src 'nonce-${nonce}'; worker-src app://damocles/desktop-shell/assets/; font-src app://damocles; img-src app://damocles data:; base-uri 'none'; form-action 'none';`);
    expect(html).toContain(`<script nonce="${nonce}" type="module" src="app://damocles/desktop-shell/assets/overlay.js"></script>`);
    expect(html).toContain('<link href="app://damocles/desktop-shell/assets/overlay.css" rel="stylesheet">');
    // The page's first script reads the language from here, so a Greek overlay's first dialog is never English.
    expect(html).toContain('<html lang="el" data-file-icon-theme="material">');
  });

  it('serves the notifier and theme editor pages of the same bundle with no worker-src', () => {
    for (const page of ['notifier', 'themeEditor'] as const) {
      const html = overlayHtml({ kind: 'dark', css: ':root{}', trustedCss: ':root{}', reducedMotion: false, fileIconTheme: 'material' }, 'en', page);
      const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
      const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
      expect(csp).toBe(`default-src 'none'; style-src app://damocles 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src app://damocles; img-src app://damocles data:; base-uri 'none'; form-action 'none';`);
      expect(html).toContain(`<script nonce="${nonce}" type="module" src="app://damocles/desktop-shell/assets/overlay.js"></script>`);
    }
  });

  it('runs sandboxed and isolated and never takes focus by loading', () => {
    expect(H.webPreferences[0]).toMatchObject({ preload: 'preload-overlay.js', contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, focusOnNavigation: false });
  });
});

describe('overlay sender check', () => {
  it('accepts IPC only from its own view main frame on the exact overlay URL, on its own webContents.ipc', async () => {
    loaded();
    void host.request(MENU, undefined);
    const requestId = lastRequestId();
    emit(OVERLAY_CHANNELS.answer, { sender: { id: 9 }, senderFrame: { url: OVERLAY_PAGE_URL, parent: null } }, requestId, { kind: 'dismissed' });
    emit(OVERLAY_CHANNELS.answer, { sender: view().webContents, senderFrame: { url: OVERLAY_PAGE_URL, parent: {} } }, requestId, { kind: 'dismissed' });
    emit(OVERLAY_CHANNELS.answer, { sender: view().webContents, senderFrame: { url: 'app://damocles/shell/index.html', parent: null } }, requestId, { kind: 'dismissed' });
    expect(host.isOpen('menu')).toBe(true);
    expect(lines.filter((line) => line.startsWith('[overlay] rejected'))).toHaveLength(3);
    const getState = view().webContents.ipc.handlers.get(OVERLAY_CHANNELS.getState)!;
    await expect(getState({ sender: { id: 9 }, senderFrame: { url: OVERLAY_PAGE_URL, parent: null } })).rejects.toThrow('Rejected');
    await expect(getState(own())).resolves.toEqual({ locale: 'en', platform: 'win32' });
  });

  it('never receives a toast: it sends none to its page and answers none of the toast channels', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await answer;
    const toastChannels: string[] = [OVERLAY_CHANNELS.toast, OVERLAY_CHANNELS.toastDismiss, OVERLAY_CHANNELS.toastsFocus, OVERLAY_CHANNELS.chime];
    expect(view().webContents.send.mock.calls.filter(([channel]) => toastChannels.includes(channel as string))).toEqual([]);
    for (const channel of [OVERLAY_CHANNELS.resolveToast, OVERLAY_CHANNELS.toastHold, OVERLAY_CHANNELS.toastArea, OVERLAY_CHANNELS.toastsLeave]) {
      expect(view().webContents.ipc.listenerCount(channel)).toBe(0);
    }
    expect('show' in host).toBe(false);
  });
});

describe('overlay bounds modes', () => {
  it('is hidden, then covers the whole content area at the shell zoom for a popup, then hides again', async () => {
    loaded();
    expect(host.mode).toBe('hidden');
    expect(view().visible).toBe(false);

    const answer = host.request(MENU, returnFocus as never);
    expect(host.mode).toBe('full');
    expect(view().visible).toBe(true);
    expect(view().bounds).toEqual({ x: 0, y: 0, width: 1200, height: 800 });
    expect(view().webContents.setZoomFactor).toHaveBeenCalledWith(1.25);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await expect(answer).resolves.toEqual({ kind: 'dismissed' });
    expect(host.mode).toBe('hidden');
    expect(view().visible).toBe(false);
  });

  it('follows the content area on resize while a popup is open', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    window.contentBounds = { x: 0, y: 0, width: 900, height: 600 };
    window.emit('resize');
    expect(view().bounds).toEqual({ x: 0, y: 0, width: 900, height: 600 });
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await answer;
  });

  it('restacks itself above every view when it shows, and on request', () => {
    loaded();
    const other = {};
    window.contentView.addChildView(other);
    void host.request(MENU, undefined);
    expect(window.children.at(-1)).toBe(host.view);
    window.contentView.addChildView(other);
    host.restack();
    expect(window.children.at(-1)).toBe(host.view);
  });
});

describe('overlay requests', () => {
  it('focuses the overlay for a popup and returns focus to the page that had it once answered', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    expect(view().webContents.focus).toHaveBeenCalled();
    expect(returnFocus.focus).not.toHaveBeenCalled();
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'menu', itemId: 'delete' });
    await expect(answer).resolves.toEqual({ kind: 'menu', itemId: 'delete' });
    expect(returnFocus.focus).toHaveBeenCalledTimes(1);
  });

  it('hides and rejects a request the overlay does not acknowledge within the timeout', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    const settled = expect(answer).rejects.toThrow('did not respond');
    vi.advanceTimersByTime(OVERLAY_ACK_TIMEOUT_MS);
    await settled;
    expect(host.mode).toBe('hidden');
    expect(returnFocus.focus).toHaveBeenCalled();
    expect(view().webContents.send).toHaveBeenCalledWith(OVERLAY_CHANNELS.cancel, expect.any(String));
  });

  it('never times out a popup the overlay acknowledged, however long the user reads it', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    vi.advanceTimersByTime(OVERLAY_ACK_TIMEOUT_MS * 100);
    expect(host.mode).toBe('full');
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'menu', itemId: 'open' });
    await expect(answer).resolves.toEqual({ kind: 'menu', itemId: 'open' });
  });

  it('dismisses a request whose answer is malformed, so an invisible overlay never covers the window', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'menu', itemId: 'off' });
    await expect(answer).resolves.toEqual({ kind: 'dismissed' });
    expect(host.mode).toBe('hidden');
    expect(returnFocus.focus).toHaveBeenCalled();
  });

  it('ignores an answer to a request that is not open', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    emit(OVERLAY_CHANNELS.answer, own(), 'forged-id', { kind: 'menu', itemId: 'open' });
    expect(host.mode).toBe('full');
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await expect(answer).resolves.toEqual({ kind: 'dismissed' });
  });

  it('dismisses the open popup when a second request arrives, and returns focus once the last closes', async () => {
    loaded();
    const first = host.request(MENU, returnFocus as never);
    const firstId = lastRequestId();
    const second = host.request({ kind: 'confirm', title: 'Delete chat?', message: 'Sure?', confirmLabel: 'Delete', cancelLabel: 'Cancel', danger: true }, undefined);
    await expect(first).resolves.toEqual({ kind: 'dismissed' });
    expect(view().webContents.send).toHaveBeenCalledWith(OVERLAY_CHANNELS.cancel, firstId);
    expect(returnFocus.focus).not.toHaveBeenCalled();
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'confirm', confirmed: true });
    await expect(second).resolves.toEqual({ kind: 'confirm', confirmed: true });
    expect(returnFocus.focus).toHaveBeenCalledTimes(1);
  });

  // a popup main opens would otherwise end the settings modal and its unsaved edits unasked
  it('asks the guard of the open settings before another popup dismisses it, and drops the popup when the page stays', async () => {
    loaded();
    const settings = outcome(host.request({ kind: 'settings', generation: 1, page: { authority: 'local', chat: 'new:p1' } }, returnFocus as never));
    onScreen();
    const answers: Array<(leave: boolean) => void> = [];
    host.guardLeave('settings', () => new Promise((resolve) => answers.push(resolve)));
    const kept = outcome(host.request(MENU, undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(1);
    expect(sentKinds()).toEqual(['settings']);
    answers[0]!(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.value).toEqual({ kind: 'dismissed' });
    expect(settings.value).toBeUndefined();
    expect(host.isOpen('settings')).toBe(true);

    const left = outcome(host.request(MENU, undefined));
    await vi.advanceTimersByTimeAsync(0);
    answers[1]!(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(settings.value).toEqual({ kind: 'dismissed' });
    expect(sentKinds()).toEqual(['settings', 'menu']);
    void left;
  });

  it("asks no guard for main's questions, which stack over the settings", async () => {
    loaded();
    void host.request({ kind: 'settings', generation: 1, page: { authority: 'local', chat: 'new:p1' } }, returnFocus as never);
    onScreen();
    const guard = vi.fn(async () => false);
    host.guardLeave('settings', guard);
    void host.request({ kind: 'message', severity: 'warning', message: 'Quit?', actions: ['Quit'], cancelLabel: 'Cancel' }, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(guard).not.toHaveBeenCalled();
    expect(sentKinds()).toEqual(['settings', 'message']);
  });

  it('dismisses the open request of a kind as its window closes, closing it in the page and leaving a message dialog open', async () => {
    loaded();
    const settings = host.request({ kind: 'settings', generation: 1, page: { authority: 'local', chat: 'new:p1' } }, returnFocus as never);
    const settingsId = lastRequestId();
    const question = host.request({ kind: 'message', severity: 'warning', message: 'Quit?', actions: ['Quit'], cancelLabel: 'Cancel' }, undefined);
    host.dismiss('settings');
    await expect(settings).resolves.toEqual({ kind: 'dismissed' });
    expect(view().webContents.send).toHaveBeenCalledWith(OVERLAY_CHANNELS.cancel, settingsId);
    expect(host.isOpen('message')).toBe(true);
    host.dismiss('menu');
    expect(host.isOpen('message')).toBe(true);
    void question;
  });

  it('withdraws one message dialog by its signal, leaving another question of its kind open', async () => {
    loaded();
    const trust = host.request({ kind: 'message', severity: 'warning', message: 'Trust this folder?', actions: ['Trust'], cancelLabel: 'Cancel' }, undefined);
    const trustId = lastRequestId();
    const withdrawn = new AbortController();
    const hostKey = host.request({ kind: 'message', severity: 'danger', message: 'Continue connecting?', actions: ['Yes'], cancelLabel: 'No' }, undefined, undefined, undefined, withdrawn.signal);
    const hostKeyId = lastRequestId();
    withdrawn.abort();
    await expect(hostKey).resolves.toEqual({ kind: 'dismissed' });
    expect(view().webContents.send).toHaveBeenCalledWith(OVERLAY_CHANNELS.cancel, hostKeyId);
    expect(view().webContents.send).not.toHaveBeenCalledWith(OVERLAY_CHANNELS.cancel, trustId);
    expect(host.isOpen('message')).toBe(true);
    emit(OVERLAY_CHANNELS.answer, own(), trustId, { kind: 'message', action: 0 });
    await expect(trust).resolves.toEqual({ kind: 'message', action: 0 });
    expect(host.mode).toBe('hidden');
  });

  it('sends a theme pushed while the page loads once it has loaded, so the page never keeps the theme it was built with', () => {
    host.load();
    const theme = { kind: 'light', css: ':root{}', trustedCss: ':root{}', reducedMotion: false, fileIconTheme: 'material' } as const;
    host.sendTheme(theme);
    const themes = (): unknown[] => view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.theme).map(([, payload]) => payload);
    expect(themes()).toEqual([]);
    view().webContents.emit('did-finish-load');
    expect(themes()).toEqual([theme]);
  });

  it('answers an already withdrawn request dismissed without showing it, and withdraws a held one before it is sent', async () => {
    loaded();
    const gone = new AbortController();
    gone.abort();
    await expect(host.request(MENU, undefined, undefined, undefined, gone.signal)).resolves.toEqual({ kind: 'dismissed' });
    expect(view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.request)).toEqual([]);
    view().webContents.emit('did-navigate', {}, OVERLAY_PAGE_URL, 200, 'OK');
    const withdrawn = new AbortController();
    const held = host.request(MENU, undefined, undefined, undefined, withdrawn.signal);
    withdrawn.abort();
    await expect(held).resolves.toEqual({ kind: 'dismissed' });
    view().webContents.emit('did-finish-load');
    expect(view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.request)).toEqual([]);
  });

  it('hides and rejects the open request when the overlay crashes, then reloads it and holds a new request for it', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    view().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await expect(answer).rejects.toThrow('stopped');
    expect(host.mode).toBe('hidden');
    expect(view().webContents.loadURL).toHaveBeenCalledTimes(2);
    expect(view().webContents.loadURL).toHaveBeenLastCalledWith(OVERLAY_PAGE_URL);
    const next = host.request(MENU, undefined);
    expect(host.mode).toBe('hidden');
    view().webContents.emit('did-finish-load');
    expect(host.mode).toBe('full');
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await expect(next).resolves.toEqual({ kind: 'dismissed' });
  });

  it('keeps a held request through a crash it reloads from, and rejects it once a page that keeps crashing is left dead', async () => {
    loaded();
    const crash = (): void => {
      view().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    };
    crash();
    let error: Error | undefined;
    host.request(MENU, undefined).catch((err: Error) => (error = err));
    crash();
    crash();
    await vi.advanceTimersByTimeAsync(0);
    expect(error).toBeUndefined();
    crash();
    await vi.advanceTimersByTimeAsync(0);
    expect(error?.message).toBe('The overlay page stopped');
    await expect(host.request(MENU, undefined)).rejects.toThrow('not available');
  });

  it('refuses a request while the page is not loaded', async () => {
    await expect(host.request(MENU, undefined)).rejects.toThrow('not available');
    expect(host.mode).toBe('hidden');
  });

  it('tells a caller when the page has loaded, at once once it has', async () => {
    let ready = false;
    const waiting = host.whenLoaded().then(() => {
      ready = true;
    });
    host.load();
    await Promise.resolve();
    expect(ready).toBe(false);
    view().webContents.emit('did-finish-load');
    await waiting;
    await expect(host.whenLoaded()).resolves.toBeUndefined();
    void host.request(MENU, undefined);
    expect(host.mode).toBe('full');
  });
});

// A reload by any route (DevTools, Ctrl+R, Chromium itself) commits a new document that holds none of the old page's popups.
describe('overlay page reload', () => {
  function reloadCommits(): void {
    view().webContents.emit('did-navigate', {}, OVERLAY_PAGE_URL, 200, 'OK');
  }

  function sentRequests(): number {
    return view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.request).length;
  }

  it('rejects the requests open when the page reloads, as a crash does, and hides the overlay', async () => {
    loaded();
    const shown = vi.fn();
    const settings = outcome(host.request(SETTINGS, returnFocus as never, shown));
    onScreen();
    const question = outcome(host.request(QUESTION, undefined));
    reloadCommits();
    await vi.advanceTimersByTimeAsync(0);
    expect(settings.error?.message).toBe('The overlay page reloaded');
    expect(question.error?.message).toBe('The overlay page reloaded');
    expect(host.mode).toBe('hidden');
    expect(returnFocus.focus).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledTimes(1);
    expect(lines).toContain('[overlay] the page reloaded');
  });

  it('holds a request made while the reloaded page loads and delivers it once the page has loaded', async () => {
    loaded();
    reloadCommits();
    const answer = outcome(host.request(SETTINGS, returnFocus as never));
    await vi.advanceTimersByTimeAsync(OVERLAY_ACK_TIMEOUT_MS * 3);
    expect(sentRequests()).toBe(0);
    expect(host.mode).toBe('hidden');
    expect(answer).toEqual({});

    view().webContents.emit('did-finish-load');
    expect(sentRequests()).toBe(1);
    expect(host.mode).toBe('full');
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'settings', closed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(answer.value).toEqual({ kind: 'settings', closed: true });
    expect(lines.filter((line) => line.includes('did not acknowledge'))).toEqual([]);
  });

  function navigationStarts(details: { isMainFrame?: boolean; isSameDocument?: boolean } = {}): void {
    view().webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: OVERLAY_PAGE_URL, ...details });
  }

  it('holds a request made after a reload starts and before it commits, and sends it once the new page has loaded', async () => {
    loaded();
    navigationStarts();
    const answer = outcome(host.request(SETTINGS, undefined));
    expect(sentRequests()).toBe(0);
    reloadCommits();
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toEqual({});
    expect(sentRequests()).toBe(0);
    view().webContents.emit('did-finish-load');
    expect(sentRequests()).toBe(1);
  });

  it('sends a held request to the old page when the navigation stops without committing', () => {
    loaded();
    navigationStarts();
    void host.request(SETTINGS, undefined);
    expect(sentRequests()).toBe(0);
    view().webContents.emit('did-stop-loading');
    expect(sentRequests()).toBe(1);
    expect(host.isOpen('settings')).toBe(true);
  });

  it('holds nothing for a same-document or subframe navigation', () => {
    loaded();
    navigationStarts({ isSameDocument: true });
    navigationStarts({ isMainFrame: false });
    void host.request(SETTINGS, undefined);
    expect(sentRequests()).toBe(1);
  });

  it('rejects open and held requests when the started navigation fails, and a later finish does not mark the page loaded', async () => {
    loaded();
    const open = outcome(host.request(MENU, undefined));
    navigationStarts();
    const held = outcome(host.request(QUESTION, undefined));
    view().webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', OVERLAY_PAGE_URL, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(open.error).toBeDefined();
    expect(held.error).toBeDefined();
    view().webContents.emit('did-finish-load');
    await expect(host.request(SETTINGS, undefined)).rejects.toThrow('not available');
  });

  it('keeps holding through a superseded navigation until the second one loads', () => {
    loaded();
    navigationStarts();
    void host.request(SETTINGS, undefined);
    navigationStarts();
    reloadCommits();
    expect(sentRequests()).toBe(0);
    view().webContents.emit('did-finish-load');
    expect(sentRequests()).toBe(1);
  });

  // Electron 44 emits did-stop-loading for a renderer that died mid-navigation before render-process-gone, while isCrashed()
  // is still false and the renderer's pid already reads 0 (e2e/desktop/overlay-crash.spec.ts).
  it('keeps a held request through a crash during the navigation and sends it once, to the reloaded page', async () => {
    loaded();
    navigationStarts();
    const answer = outcome(host.request(SETTINGS, undefined));
    view().webContents.osProcessId = 0;
    view().webContents.emit('did-stop-loading');
    view().webContents.crashed = true;
    view().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentRequests()).toBe(0);
    expect(answer).toEqual({});
    expect(host.mode).toBe('hidden');

    view().webContents.crashed = false;
    view().webContents.osProcessId = 4343;
    navigationStarts();
    reloadCommits();
    view().webContents.emit('did-finish-load');
    view().webContents.emit('did-stop-loading');
    expect(sentRequests()).toBe(1);
    expect(host.isOpen('settings')).toBe(true);
  });

  it('holds a request through a second navigation that starts before the first page finished loading, until that one loads', async () => {
    loaded();
    reloadCommits();
    navigationStarts();
    const answer = outcome(host.request(SETTINGS, undefined));
    view().webContents.emit('did-finish-load');
    expect(sentRequests()).toBe(0);
    expect(host.mode).toBe('hidden');
    reloadCommits();
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toEqual({});
    view().webContents.emit('did-finish-load');
    expect(sentRequests()).toBe(1);
    expect(host.isOpen('settings')).toBe(true);
  });

  it('sends a request held through a second navigation to the first page once that navigation stops without committing', () => {
    loaded();
    reloadCommits();
    navigationStarts();
    void host.request(SETTINGS, undefined);
    view().webContents.emit('did-finish-load');
    expect(sentRequests()).toBe(0);
    view().webContents.emit('did-stop-loading');
    expect(sentRequests()).toBe(1);
  });

  it('sends a held request to the old page when an aborted navigation stops, and keeps that page loaded', () => {
    loaded();
    navigationStarts();
    void host.request(SETTINGS, undefined);
    view().webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', OVERLAY_PAGE_URL, true);
    expect(sentRequests()).toBe(0);
    view().webContents.emit('did-stop-loading');
    expect(sentRequests()).toBe(1);
    expect(host.isOpen('settings')).toBe(true);
  });

  it('sends a held request once when the navigation commits and loads, and its later did-stop-loading sends nothing more', () => {
    loaded();
    navigationStarts();
    void host.request(SETTINGS, undefined);
    reloadCommits();
    view().webContents.emit('did-finish-load');
    view().webContents.emit('did-stop-loading');
    expect(sentRequests()).toBe(1);
    void host.request(MENU, undefined);
    expect(sentRequests()).toBe(2);
  });

  it('tells a caller waiting for the page at once while the loaded page navigates, since a request then waits for the next page', async () => {
    loaded();
    navigationStarts();
    await expect(host.whenLoaded()).resolves.toBeUndefined();
    const answer = outcome(host.request(SETTINGS, undefined));
    expect(sentRequests()).toBe(0);
    reloadCommits();
    view().webContents.emit('did-finish-load');
    expect(sentRequests()).toBe(1);
    void answer;
  });

  // Electron emits did-finish-load after a failed load too (electron/electron#5128).
  it('tells a caller waiting for the page when a failed load finishes, and the request it then makes is refused', async () => {
    host.load();
    let ready = false;
    const waiting = host.whenLoaded().then(() => {
      ready = true;
    });
    view().webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', OVERLAY_PAGE_URL, true);
    view().webContents.emit('did-finish-load');
    await waiting;
    expect(ready).toBe(true);
    await expect(host.request(SETTINGS, undefined)).rejects.toThrow('not available');
  });

  it('tells a caller waiting for the page only once the reloaded page has loaded', async () => {
    loaded();
    reloadCommits();
    let ready = false;
    const waiting = host.whenLoaded().then(() => {
      ready = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(false);
    view().webContents.emit('did-finish-load');
    await waiting;
    expect(ready).toBe(true);
  });

  it('keeps one held popup as it keeps one open: a later request dismisses an earlier one, a message dialog stays, and one held after it waits for it', async () => {
    loaded();
    reloadCommits();
    const menu = outcome(host.request(MENU, returnFocus as never));
    const question = outcome(host.request(QUESTION, undefined));
    const settings = outcome(host.request(SETTINGS, undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(menu.value).toEqual({ kind: 'dismissed' });
    expect(sentRequests()).toBe(0);

    view().webContents.emit('did-finish-load');
    expect(sentKinds()).toEqual(['message']);
    expect(host.isOpen('message')).toBe(true);
    expect(host.isOpen('settings')).toBe(false);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'message', action: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(question.value).toEqual({ kind: 'message', action: 0 });
    expect(sentKinds()).toEqual(['message', 'settings']);
    expect(host.isOpen('settings')).toBe(true);
    void settings;
  });

  it('settles a held request its kind\'s dismissal or the window closing ends, and never sends it', async () => {
    loaded();
    reloadCommits();
    const settings = outcome(host.request(SETTINGS, undefined));
    host.dismiss('settings');
    const question = outcome(host.request(QUESTION, undefined));
    host.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(settings.value).toEqual({ kind: 'dismissed' });
    expect(question.error?.message).toBe('The window closed');
    expect(sentRequests()).toBe(0);
  });

  it('rejects a held request when the page fails to load, but not for a load another navigation aborted', async () => {
    loaded();
    reloadCommits();
    const aborted = outcome(host.request(MENU, undefined));
    view().webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', OVERLAY_PAGE_URL, true);
    view().webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'app://damocles/desktop-shell/assets/x.png', false);
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted).toEqual({});
    view().webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', OVERLAY_PAGE_URL, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted.error?.message).toBe('The overlay page did not load');
    await expect(host.request(MENU, undefined)).rejects.toThrow('not available');
  });

  it('drops the images it asked the old page to draw and asks again once the reloaded page has loaded', async () => {
    const art: RasterArt = { width: 16, height: 16, scale: 1, ops: [{ kind: 'svg', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' }] };
    loaded();
    expect(redraws).toBe(1);
    const pending = host.rasterize(art);
    reloadCommits();
    await expect(pending).resolves.toBeUndefined();
    await expect(host.rasterize(art)).resolves.toBeUndefined();
    view().webContents.emit('did-finish-load');
    expect(redraws).toBe(2);
  });

  it('sends nothing to the page between the reload committing and the page loading', () => {
    loaded();
    reloadCommits();
    view().webContents.send.mockClear();
    host.stateChanged();
    host.send(OVERLAY_CHANNELS.settingsTarget, {});
    expect(view().webContents.send).not.toHaveBeenCalled();
  });
});

describe('overlay focus', () => {
  it('moves keyboard focus out when a popup that names no page to return to closes while the overlay holds it', async () => {
    loaded();
    const answer = host.request(MENU, undefined);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await answer;
    expect(host.mode).toBe('hidden');
    expect(focusedOutside).toBe(1);
  });

  // Add to Chat from the job list focuses the composer while the popup is open; its close must not take that focus back
  it('leaves focus where another view of the window took it while the popup was open', async () => {
    loaded();
    const { WebContentsView } = await import('electron');
    const chat = new WebContentsView({ webPreferences: {} }) as unknown as FakeView;
    window.contentView.addChildView(chat);
    const answer = host.request(MENU, returnFocus as never);
    chat.webContents.hasFocus = true;
    view().webContents.hasFocus = false;
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await answer;
    expect(host.mode).toBe('hidden');
    expect(returnFocus.focus).not.toHaveBeenCalled();
    expect(focusedOutside).toBe(0);
    // a later popup that nothing else took focus from returns it as before
    const next = host.request(MENU, returnFocus as never);
    chat.webContents.hasFocus = false;
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await next;
    expect(returnFocus.focus).toHaveBeenCalledTimes(1);
  });

  it('never returns focus to the overlay itself when a popup opened from it closes', async () => {
    loaded();
    const answer = host.request(MENU, view().webContents as never);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await answer;
    expect(view().webContents.focus).toHaveBeenCalledTimes(1);
    expect(focusedOutside).toBe(1);
  });

  it('leaves focus alone for a popup opened while the window is unfocused, and takes it when asked once the window activates', async () => {
    loaded();
    window.focused = false;
    const answer = host.request({ kind: 'message', severity: 'danger', message: 'The window stopped working.', actions: ['Reload Window'], cancelLabel: 'Close' }, undefined);
    expect(host.mode).toBe('full');
    expect(view().webContents.focus).not.toHaveBeenCalled();
    expect(activations).toBe(1);
    host.focus();
    expect(view().webContents.focus).toHaveBeenCalledTimes(1);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'message', action: 0 });
    await expect(answer).resolves.toEqual({ kind: 'message', action: 0 });
    // With no popup open there is nothing to focus.
    host.focus();
    expect(view().webContents.focus).toHaveBeenCalledTimes(1);
  });

  // The window may never activate while the popup is open; what awaited that activation must not outlive the popup.
  it('reports the last popup closing, before it returns focus, whether it is answered or the overlay fails', async () => {
    loaded();
    window.focused = false;
    let closedBeforeFocusReturned: number | undefined;
    returnFocus.focus.mockImplementationOnce(() => {
      closedBeforeFocusReturned = closings;
    });
    const menu = host.request(MENU, returnFocus as never);
    const menuId = onScreen();
    const question = host.request({ kind: 'message', severity: 'danger', message: 'The window stopped working.', actions: ['Reload Window'], cancelLabel: 'Close' }, undefined);
    expect(activations).toBe(2);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'message', action: 0 });
    await question;
    expect(host.mode).toBe('full');
    expect(closings).toBe(0);
    emit(OVERLAY_CHANNELS.answer, own(), menuId, { kind: 'dismissed' });
    await menu;
    expect(host.mode).toBe('hidden');
    expect(closings).toBe(1);
    expect(closedBeforeFocusReturned).toBe(1);

    const failed = host.request(MENU, undefined);
    view().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await expect(failed).rejects.toThrow('The overlay page stopped');
    expect(closings).toBe(2);
  });
});

describe('overlay acknowledgement', () => {
  // A cold or starved renderer can take longer than the deadline to render a popup it has already received.
  it('keeps a request the page acknowledged open while it renders, however long that takes, and reports it shown only once rendered', async () => {
    loaded();
    const shown = vi.fn();
    const answer = host.request(SETTINGS, returnFocus as never, shown);
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    vi.advanceTimersByTime(OVERLAY_ACK_TIMEOUT_MS * 5);
    expect(host.isOpen('settings')).toBe(true);
    expect(host.mode).toBe('full');
    expect(shown).not.toHaveBeenCalled();
    emit(OVERLAY_CHANNELS.shown, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.shown, own(), lastRequestId());
    expect(shown).toHaveBeenCalledTimes(1);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'settings', closed: true });
    await expect(answer).resolves.toEqual({ kind: 'settings', closed: true });
    expect(lines.filter((line) => line.includes('did not acknowledge'))).toEqual([]);
  });

  it('never reports a popup shown that the page did not acknowledge first, or that missed its deadline', async () => {
    loaded();
    const early = vi.fn();
    const answer = host.request(MENU, undefined, early);
    emit(OVERLAY_CHANNELS.shown, own(), lastRequestId());
    expect(early).not.toHaveBeenCalled();
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await answer;

    const missed = vi.fn();
    const unanswered = host.request(MENU, undefined, missed);
    const settled = expect(unanswered).rejects.toThrow('did not respond');
    vi.advanceTimersByTime(OVERLAY_ACK_TIMEOUT_MS);
    await settled;
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.shown, own(), lastRequestId());
    expect(missed).not.toHaveBeenCalled();
  });

  it('logs how long the first popup shown after each page load took to acknowledge and to render, and no later one', async () => {
    loaded();
    const first = host.request(SETTINGS, undefined);
    vi.advanceTimersByTime(5);
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    vi.advanceTimersByTime(2995);
    emit(OVERLAY_CHANNELS.shown, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'settings', closed: true });
    await first;
    const second = host.request(MENU, undefined);
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.shown, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await second;
    loaded();
    const reloaded = host.request(MENU, undefined);
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    vi.advanceTimersByTime(40);
    emit(OVERLAY_CHANNELS.shown, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await reloaded;
    expect(lines.filter((line) => line.includes('acknowledged'))).toEqual([
      `[overlay] the first request since the page loaded (settings) was acknowledged in 5 ms of ${OVERLAY_ACK_TIMEOUT_MS} and shown in 3000 ms`,
      `[overlay] the first request since the page loaded (menu) was acknowledged in 0 ms of ${OVERLAY_ACK_TIMEOUT_MS} and shown in 40 ms`,
    ]);
  });

  it('honors an acknowledgement that arrived while main was blocked past the deadline', async () => {
    loaded();
    const shown = vi.fn();
    const answer = host.request(QUESTION, returnFocus as never, shown);
    stallMain(OVERLAY_ACK_TIMEOUT_MS + 1000);
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    emit(OVERLAY_CHANNELS.shown, own(), lastRequestId());
    expect(shown).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(OVERLAY_ACK_TIMEOUT_MS * 10);
    expect(host.isOpen('message')).toBe(true);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'message', action: 0 });
    await expect(answer).resolves.toEqual({ kind: 'message', action: 0 });
    expect(lines.filter((line) => line.includes('did not acknowledge'))).toEqual([]);
  });

  it('still rejects a request the overlay never acknowledges, by the deadline and after a stall of main', async () => {
    loaded();
    const plain = host.request(MENU, undefined);
    const plainSettled = expect(plain).rejects.toThrow('did not respond');
    vi.advanceTimersByTime(OVERLAY_ACK_TIMEOUT_MS - 1);
    expect(host.isOpen('menu')).toBe(true);
    vi.advanceTimersByTime(1);
    await plainSettled;

    const stalled = host.request(MENU, undefined);
    const stalledSettled = expect(stalled).rejects.toThrow('did not respond');
    stallMain(OVERLAY_ACK_TIMEOUT_MS + 1000);
    expect(host.isOpen('menu')).toBe(true);
    vi.advanceTimersByTime(OVERLAY_ACK_TIMEOUT_MS);
    await stalledSettled;
    expect(host.mode).toBe('hidden');
  });
});

describe('overlay dispose', () => {
  it('stops following the window and its messages, rejects the open request and closes the page', async () => {
    loaded();
    const answer = host.request(MENU, returnFocus as never);
    const settled = expect(answer).rejects.toThrow('window closed');
    const channels = [...view().webContents.ipc.eventNames()];
    expect(channels).toContain(OVERLAY_CHANNELS.answer);
    host.dispose();
    await settled;

    expect(window.listenerCount('resize')).toBe(0);
    for (const channel of channels) expect(view().webContents.ipc.listenerCount(channel)).toBe(0);
    expect(view().webContents.close).toHaveBeenCalledTimes(1);
    host.dispose();
    expect(view().webContents.close).toHaveBeenCalledTimes(1);
  });

  // A window closing while its overlay page starts: the page asks for its state at mount, and a throw in a handler is an error in main.
  it('still answers its page\'s state request after dispose, refuses a foreign sender, and answers a popup channel closed', async () => {
    host.handleWhileOpen('test:popup', () => true, () => 'value');
    host.dispose();
    const getState = view().webContents.ipc.handlers.get(OVERLAY_CHANNELS.getState)!;
    await expect(getState(own())).resolves.toEqual({ locale: 'en', platform: 'win32' });
    await expect(getState({ sender: { id: 9 }, senderFrame: { url: OVERLAY_PAGE_URL, parent: null } })).rejects.toThrow('Rejected');
    await expect(view().webContents.ipc.handlers.get('test:popup')!(own())).resolves.toEqual({ ok: false, reason: 'closed' });
  });

  it('answers a popup channel with its value while the popup is open and closed while it is not', async () => {
    let open = true;
    host.handleWhileOpen('test:popup', () => open, (n: unknown) => (n as number) + 1);
    const call = view().webContents.ipc.handlers.get('test:popup')!;
    await expect(call(own(), 1)).resolves.toEqual({ ok: true, value: 2 });
    open = false;
    await expect(call(own(), 1)).resolves.toEqual({ ok: false, reason: 'closed' });
    await expect(call({ sender: { id: 9 }, senderFrame: { url: OVERLAY_PAGE_URL, parent: null } }, 1)).rejects.toThrow('Rejected');
  });

  it('rejects, rather than answering closed, when an open popup\'s handler fails, and settles only once that call has', async () => {
    let fail!: (err: Error) => void;
    host.handleWhileOpen('test:popup', () => true, () => new Promise<never>((_resolve, reject) => (fail = reject)));
    const call = view().webContents.ipc.handlers.get('test:popup')!(own()) as Promise<unknown>;
    let settled = false;
    const done = host.settled().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    fail(new Error('failed'));
    await expect(call).rejects.toThrow('failed');
    await done;
    expect(settled).toBe(true);
    expect(lines).toContain('[overlay] test:popup failed: failed');
  });

  it('refuses a second handler for a channel, as Electron does', () => {
    host.handleWhileOpen('test:popup', () => true, () => 'value');
    expect(() => host.handle('test:popup', () => 'value')).toThrow('second handler');
  });

  it('settles once every request it was still answering when its page went has been answered, a failed one included', async () => {
    let answer!: (value: string) => void;
    host.handle('test:slow', () => new Promise<string>((resolve) => (answer = resolve)));
    host.handle('test:failing', async () => {
      throw new Error('failed');
    });
    const slow = view().webContents.ipc.handlers.get('test:slow')!(own()) as Promise<unknown>;
    const failing = view().webContents.ipc.handlers.get('test:failing')!(own()) as Promise<unknown>;
    host.dispose();
    let settled = false;
    const done = host.settled().then(() => {
      settled = true;
    });
    await expect(failing).rejects.toThrow('failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    answer('ok');
    await expect(slow).resolves.toBe('ok');
    await done;
    expect(settled).toBe(true);
  });
});

describe('overlay request validation', () => {
  it('rebuilds a valid request without unknown fields', () => {
    const parsed = parseOverlayRequest({ ...MENU, extra: 'x', items: [{ kind: 'item', id: 'a', label: 'A', onclick: 'x' }] });
    expect(parsed).toEqual({ kind: 'menu', label: 'Actions for Fix login', anchor: MENU.anchor, items: [{ kind: 'item', id: 'a', label: 'A' }] });
    const confirm = { kind: 'confirm', title: 'T', message: 'm', confirmLabel: 'OK', cancelLabel: 'No', danger: true };
    expect(parseOverlayRequest({ ...confirm, warning: { text: 'Still running', running: true, extra: 1 } })).toEqual({ ...confirm, warning: { text: 'Still running', running: true } });
  });

  it.each([
    ['an unknown kind', { kind: 'html', html: '<b>' }],
    ['a menu with no accessible name', { ...MENU, label: '' }],
    ['an icon outside the allowlist', { ...MENU, items: [{ kind: 'item', id: 'a', label: 'A', icon: 'skull' }] }],
    ['too many items', { ...MENU, items: Array.from({ length: 101 }, (_, i) => ({ kind: 'item', id: `i${i}`, label: 'x' })) }],
    ['no items', { ...MENU, items: [] }],
    ['a duplicate item id', { ...MENU, items: [{ kind: 'item', id: 'a', label: 'A' }, { kind: 'item', id: 'a', label: 'B' }] }],
    ['a non-finite anchor', { ...MENU, anchor: { x: Number.NaN, y: 0, width: 1, height: 1 } }],
    ['a negative anchor', { ...MENU, anchor: { x: -1, y: 0, width: 1, height: 1 } }],
    ['dialog text over the bound', { kind: 'confirm', title: 'T', message: 'x'.repeat(2001), confirmLabel: 'OK', cancelLabel: 'No', danger: false }],
    ['a dialog with no danger flag', { kind: 'confirm', title: 'T', message: 'm', confirmLabel: 'OK', cancelLabel: 'No' }],
    ['a warning without its running flag', { kind: 'confirm', title: 'T', message: 'm', warning: { text: 'w' }, confirmLabel: 'OK', cancelLabel: 'No', danger: true }],
    ['too many tags', { kind: 'tagPicker', anchor: MENU.anchor, tags: Array.from({ length: 501 }, (_, i) => `t${i}`), placeholder: '' }],
    ['a long tag', { kind: 'tagPicker', anchor: MENU.anchor, tags: ['x'.repeat(51)], placeholder: '' }],
    ['a color of a tag it does not name', { kind: 'tagPicker', anchor: MENU.anchor, tags: ['bug'], placeholder: '', colors: { docs: 'info' } }],
    ['a tag color outside the palette', { kind: 'tagPicker', anchor: MENU.anchor, tags: ['bug'], placeholder: '', colors: { bug: 'teal' } }],
    ['tag colors that are no record', { kind: 'tagPicker', anchor: MENU.anchor, tags: ['bug'], placeholder: '', colors: ['info'] }],
    ['a full-colors flag that is not true', { kind: 'tagPicker', anchor: MENU.anchor, tags: ['bug'], placeholder: '', colorsFull: false }],
  ])('rejects %s', (_name, raw) => {
    expect(parseOverlayRequest(raw)).toBeUndefined();
  });

  it('accepts an answer only of the request kind, with an enabled menu item or a bounded tag', () => {
    expect(parseOverlayAnswer({ kind: 'menu', itemId: 'open' }, MENU)).toEqual({ kind: 'menu', itemId: 'open' });
    expect(parseOverlayAnswer({ kind: 'menu', itemId: 'off' }, MENU)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'menu', itemId: 'nope' }, MENU)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'confirm', confirmed: true }, MENU)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'dismissed' }, MENU)).toEqual({ kind: 'dismissed' });
    const picker = parseOverlayRequest({ kind: 'tagPicker', anchor: MENU.anchor, tags: ['bug'], placeholder: 'Enter tag...' })!;
    expect(parseOverlayAnswer({ kind: 'tagPicker', tag: '  feature ' }, picker)).toEqual({ kind: 'tagPicker', tag: 'feature' });
    expect(parseOverlayAnswer({ kind: 'tagPicker', tag: null }, picker)).toEqual({ kind: 'tagPicker', tag: null });
    expect(parseOverlayAnswer({ kind: 'tagPicker', tag: '   ' }, picker)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'tagPicker', tag: 'x'.repeat(51) }, picker)).toBeUndefined();
  });

  it('carries the tag colors a picker names, and a picked color only with a tag', () => {
    const picker = parseOverlayRequest({ kind: 'tagPicker', anchor: MENU.anchor, current: 'ui', tags: ['bug'], placeholder: '', colors: { bug: 'design', ui: '#00809a99' } })!;
    expect(picker).toMatchObject({ colors: { bug: 'design', ui: '#00809a99' } });
    expect(parseOverlayRequest({ kind: 'tagPicker', anchor: MENU.anchor, tags: ['bug'], placeholder: '', colorsFull: true })).toMatchObject({ colorsFull: true });
    expect(parseOverlayAnswer({ kind: 'tagPicker', tag: ' bug ', color: 'muted' }, picker)).toEqual({ kind: 'tagPicker', tag: 'bug', color: 'muted' });
    expect(parseOverlayAnswer({ kind: 'tagPicker', tag: 'new', color: '#00809a99' }, picker)).toEqual({ kind: 'tagPicker', tag: 'new', color: '#00809a99' });
    for (const color of ['teal', '#00809A99', '#00809a', '#00809a00', 'faint', null]) {
      expect(parseOverlayAnswer({ kind: 'tagPicker', tag: 'bug', color }, picker)).toBeUndefined();
    }
    expect(parseOverlayAnswer({ kind: 'tagPicker', tag: null, color: 'info' }, picker)).toBeUndefined();
  });

  it('asks a multi-select quick pick only with a max of 1 to its selectable items, and takes 1..max distinct offered ids in item order', () => {
    const items = [{ id: 'term-1', label: 'pwsh' }, { id: 'more', label: '2 more not shown', info: true }, { id: 'term-2', label: 'bash' }, { id: 'term-3', label: 'zsh' }];
    for (const max of [0, 4, 1.5, Number.NaN]) expect(parseQuickPickRequest('Join', items, { max })).toBeUndefined();
    const request = parseQuickPickRequest('Join', items, { max: 2 })!;
    expect(request.pickMany).toEqual({ max: 2 });
    expect(parseQuickPickRequest('Join', items)!.pickMany).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'quickPickMany', itemIds: ['term-1', 'term-3'] }, request)).toEqual({ kind: 'quickPickMany', itemIds: ['term-1', 'term-3'] });
    expect(parseOverlayAnswer({ kind: 'quickPickMany', itemIds: ['term-2'] }, request)).toEqual({ kind: 'quickPickMany', itemIds: ['term-2'] });
    for (const itemIds of [[], ['term-1', 'term-2', 'term-3'], ['term-3', 'term-1'], ['term-1', 'term-1'], ['more'], ['term-9'], [1], 'term-1']) {
      expect(parseOverlayAnswer({ kind: 'quickPickMany', itemIds }, request), JSON.stringify(itemIds)).toBeUndefined();
    }
    expect(parseOverlayAnswer({ kind: 'quickPickMany', itemIds: ['term-1'], query: '' }, request)).toBeUndefined();
    // a multi-select pick takes no single answer, and a single pick no multi-select one
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: 'term-1', query: '' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'quickPickMany', itemIds: ['term-1'] }, parseQuickPickRequest('Join', items)!)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'dismissed' }, request)).toEqual({ kind: 'dismissed' });
  });

  it('resolves a multi-select pick\'s ids, undefined for Escape, and asks nothing with a max its items cannot meet', async () => {
    const asked: OverlayRequest[] = [];
    let answer: OverlayAnswer = { kind: 'quickPickMany', itemIds: ['b'] };
    const told: string[] = [];
    const ask = createQuickPickManyAsker({
      overlay: () => ({ request: async (request: OverlayRequest) => { asked.push(request); return answer; } }) as unknown as ReturnType<QuickPickAskerDeps['overlay']>,
      focused: () => undefined,
      unavailable: () => told.push('unavailable'),
      tooLarge: () => told.push('tooLarge'),
      log: (line) => told.push(line),
    });
    const items = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
    expect(await ask('Join', items, 2)).toEqual(['b']);
    expect(asked).toEqual([{ kind: 'quickPick', placeholder: 'Join', items, pickMany: { max: 2 } }]);
    answer = { kind: 'dismissed' };
    expect(await ask('Join', items, 1)).toBeUndefined();
    expect(await ask('Join', items, 3)).toBeUndefined();
    expect(asked).toHaveLength(2);
    expect(told).toEqual(['[quick pick] the request is malformed; nothing asked', 'unavailable']);
  });

  it('takes the Graph ref picker with full refnames only, whether a group failed and how many refs it left out, and an answer naming only refs it offered, at most 50', () => {
    const refs = [{ id: 'refs/heads/main', name: 'main' }, { id: 'refs/remotes/origin/main', name: 'origin/main' }, { id: 'refs/tags/v1', name: 'v1' }];
    const request = { kind: 'refPicker', anchor: MENU.anchor, refs, selected: ['refs/heads/main'], failed: true, omitted: 12 };
    const picker = parseOverlayRequest(request)!;
    expect(picker).toEqual(request);
    for (const malformed of [
      { ...request, extra: 1 },
      { ...request, refs: [{ id: 'main', name: 'main' }] },
      { ...request, refs: [{ id: 'refs/heads/a..b', name: 'a' }] },
      { ...request, refs: [{ id: 'refs/heads/main', name: '' }] },
      { ...request, refs: [{ id: 'refs/heads/main', name: 'main', current: true }] },
      { ...request, refs: [...refs, refs[0]] },
      { ...request, refs: Array.from({ length: 2001 }, (_, i) => ({ id: `refs/heads/b${i}`, name: `b${i}` })) },
      { ...request, selected: ['refs/heads/gone'] },
      { ...request, selected: [] },
      { ...request, selected: 'some' },
      { ...request, failed: 'yes' },
      { ...request, omitted: -1 },
      { ...request, omitted: 1.5 },
      { kind: 'refPicker', anchor: MENU.anchor, refs, selected: 'auto' },
    ]) expect(parseOverlayRequest(malformed)).toBeUndefined();

    expect(parseOverlayAnswer({ kind: 'refPicker', choice: 'auto' }, picker)).toEqual({ kind: 'refPicker', choice: 'auto' });
    expect(parseOverlayAnswer({ kind: 'refPicker', choice: 'all' }, picker)).toEqual({ kind: 'refPicker', choice: 'all' });
    expect(parseOverlayAnswer({ kind: 'refPicker', choice: ['refs/tags/v1', 'refs/heads/main'] }, picker)).toEqual({ kind: 'refPicker', choice: ['refs/tags/v1', 'refs/heads/main'] });
    // a structured clone keeps an array's holes
    const holed = Object.assign(new Array<unknown>(2), ['refs/heads/main']);
    for (const choice of [[], ['refs/heads/other'], ['refs/heads/main', 'refs/heads/main'], 'none', [1], holed]) expect(parseOverlayAnswer({ kind: 'refPicker', choice }, picker)).toBeUndefined();
    expect(parseOverlayRequest({ ...request, selected: holed })).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'refPicker', choice: 'auto', extra: true }, picker)).toBeUndefined();
    const many = Array.from({ length: 51 }, (_, i) => ({ id: `refs/heads/b${i}`, name: `b${i}` }));
    const wide = parseOverlayRequest({ kind: 'refPicker', anchor: MENU.anchor, refs: many, selected: 'auto', failed: false, omitted: 0 })!;
    expect(parseOverlayAnswer({ kind: 'refPicker', choice: many.slice(0, 50).map((ref) => ref.id) }, wide)).toBeDefined();
    expect(parseOverlayAnswer({ kind: 'refPicker', choice: many.map((ref) => ref.id) }, wide)).toBeUndefined();
  });

  it('takes a new-terminal pick only of a reachable project the request offered, with a shell id or the default, and opens that request only from main', () => {
    const request: OverlayRequest = {
      kind: 'newTerminal',
      projects: [
        { key: 'c:\\alpha', name: 'alpha', path: 'C:\\alpha', current: true, authority: { kind: 'local' }, reachable: true },
        { key: 'ssh+h1|/srv/api', name: 'api', path: '/srv/api', current: false, authority: { kind: 'ssh', name: 'prod', color: 'danger' }, reachable: false },
      ],
    };
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'c:\\alpha', profileId: 'pwsh' }, request)).toEqual({ kind: 'newTerminal', projectKey: 'c:\\alpha', profileId: 'pwsh' });
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'c:\\alpha', profileId: null }, request)).toEqual({ kind: 'newTerminal', projectKey: 'c:\\alpha', profileId: null });
    // the project's host is not connected, so the pick lists it disabled and main refuses it
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'ssh+h1|/srv/api', profileId: null }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'C:\\Windows', profileId: 'pwsh' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: null, profileId: 'pwsh' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'c:\\alpha', profileId: '' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'c:\\alpha', profileId: 'x'.repeat(201) }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'c:\\alpha' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'dismissed' }, request)).toEqual({ kind: 'dismissed' });
    expect(parseOverlayRequest(request)).toBeUndefined();
  });

  it('takes the home folder (a null project) for a new-terminal pick only when the request offered no reachable project', () => {
    const none: OverlayRequest = { kind: 'newTerminal', projects: [] };
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: null, profileId: 'pwsh' }, none)).toEqual({ kind: 'newTerminal', projectKey: null, profileId: 'pwsh' });
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'c:\\alpha', profileId: 'pwsh' }, none)).toBeUndefined();
    const offline: OverlayRequest = { kind: 'newTerminal', projects: [{ key: 'ssh+h1|/srv/api', name: 'api', path: '/srv/api', current: true, authority: { kind: 'ssh', name: 'prod' }, reachable: false }] };
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: null, profileId: null }, offline)).toEqual({ kind: 'newTerminal', projectKey: null, profileId: null });
    expect(parseOverlayAnswer({ kind: 'newTerminal', projectKey: 'ssh+h1|/srv/api', profileId: null }, offline)).toBeUndefined();
  });

  it('takes a submenu\'s hint as a second line, cut to the label bound, and refuses an empty one', () => {
    const submenu = (hint: unknown) => ({ kind: 'menu', label: 'New', anchor: MENU.anchor, items: [{ kind: 'submenu', id: 's', label: 'alpha', hint, items: [{ kind: 'item', id: 'a', label: 'bash' }] }] });
    const parsed = parseOverlayRequest(submenu('prod'));
    expect(parsed?.kind === 'menu' ? parsed.items[0] : undefined).toEqual({ kind: 'submenu', id: 's', label: 'alpha', hint: 'prod', items: [{ kind: 'item', id: 'a', label: 'bash' }] });
    const long = parseOverlayRequest(submenu('h'.repeat(500)));
    const cut = long?.kind === 'menu' ? long.items[0] : undefined;
    expect(cut?.kind === 'submenu' ? cut.hint?.length : undefined).toBe(200);
    expect(parseOverlayRequest(submenu(''))).toBeUndefined();
    expect(parseOverlayRequest(submenu(7))).toBeUndefined();
  });
});

const QUESTION: Extract<OverlayRequest, { kind: 'message' }> = {
  kind: 'message',
  severity: 'warning',
  message: 'Do you trust the authors of the files in /w/alpha?',
  detail: 'Until you trust it, only your user-level configuration applies there.',
  actions: ['Trust Folder'],
  cancelLabel: "Don't Trust",
};
const SETTINGS: OverlayRequest = { kind: 'settings', generation: 1, page: { authority: 'local', chat: 'new:p1' } };
const HOST_CARD: OverlayRequest = { kind: 'connect', hostId: 'h1', card: 'show', hosts: [], distros: [], sshConfigAliases: [] };

describe('overlay message dialogs (D41)', () => {
  it('stack above an open request instead of dismissing it, and focus returns once both closed', async () => {
    loaded();
    const settings = host.request(SETTINGS, returnFocus as never);
    const settingsId = onScreen();
    const question = host.request(QUESTION, view().webContents as never);
    const questionId = lastRequestId();
    expect(questionId).not.toBe(settingsId);
    expect(host.isOpen('settings')).toBe(true);
    expect(host.isOpen('message')).toBe(true);

    emit(OVERLAY_CHANNELS.answer, own(), questionId, { kind: 'message', action: 0 });
    await expect(question).resolves.toEqual({ kind: 'message', action: 0 });
    expect(host.mode).toBe('full');
    expect(returnFocus.focus).not.toHaveBeenCalled();

    emit(OVERLAY_CHANNELS.answer, own(), settingsId, { kind: 'settings', closed: true });
    await expect(settings).resolves.toEqual({ kind: 'settings', closed: true });
    expect(returnFocus.focus).toHaveBeenCalledTimes(1);
  });

  it('give account rows to the ask-once dialog they name, under another one or held while the page loads', () => {
    const choose = (requestId: string): OverlayRequest => ({
      kind: 'forgeChooseAccount',
      dialog: { requestId, project: 'damocles', serverId: 'gitlab.com', server: 'gitlab.com', kind: 'gitlab', repoPath: 'grp/proj', operation: 'push', accounts: [], checking: true },
    });
    const rowsSent = (): unknown[] => view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.forgeChooseAccountRows).map(([, rows]) => rows);
    loaded();
    host.request(choose('ask-1'), undefined).catch(() => undefined);
    onScreen();
    host.request(choose('ask-2'), undefined).catch(() => undefined);
    const upperId = lastRequestId();
    const lower = { requestId: 'ask-1', accounts: [], checking: false };
    host.updateForgeChooseAccount(lower);
    expect(rowsSent()).toEqual([lower]);
    // the upper dialog is not shown yet, so its rows wait for it, and none goes to another dialog
    const upper = { requestId: 'ask-2', accounts: [], checking: false };
    host.updateForgeChooseAccount(upper);
    host.updateForgeChooseAccount({ requestId: 'ask-9', accounts: [], checking: false });
    expect(rowsSent()).toEqual([lower]);
    emit(OVERLAY_CHANNELS.ack, own(), upperId);
    emit(OVERLAY_CHANNELS.shown, own(), upperId);
    expect(rowsSent()).toEqual([lower, upper]);

    host.load();
    host.request(choose('ask-3'), undefined).catch(() => undefined);
    const held = { requestId: 'ask-3', accounts: [], checking: false };
    host.updateForgeChooseAccount(held);
    view().webContents.emit('did-finish-load');
    expect(rowsSent()).toEqual([lower, upper]);
    onScreen();
    expect(rowsSent()).toEqual([lower, upper, held]);
  });

  it('hold Allow YOLO above the settings modal that asked, and take a malformed answer as a dismissal', async () => {
    loaded();
    const settings = host.request(SETTINGS, returnFocus as never);
    const settingsId = onScreen();
    const request: OverlayRequest = { kind: 'allowYolo', hostName: 'prod', anchor: { x: 900, y: 400, width: 36, height: 20 } };
    const ask = host.request(request, undefined);
    expect(host.isOpen('settings')).toBe(true);
    expect(host.isOpen('allowYolo')).toBe(true);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'allowYolo', allow: true });
    await expect(ask).resolves.toEqual({ kind: 'allowYolo', allow: true });
    const forged = host.request(request, undefined);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'allowYolo', allow: true, extra: 1 });
    await expect(forged).resolves.toEqual({ kind: 'dismissed' });
    expect(host.isOpen('settings')).toBe(true);
    emit(OVERLAY_CHANNELS.answer, own(), settingsId, { kind: 'settings', closed: true });
    await expect(settings).resolves.toEqual({ kind: 'settings', closed: true });
  });

  // A popup under a question's scrim could not be used, and a click on its margin would answer the question.
  it('keep a popup asked for while one is open waiting, and show it once the last of them settles, with its own focus target and shown', async () => {
    loaded();
    const asker = { focus: vi.fn(), isDestroyed: () => false };
    const question = host.request(QUESTION, returnFocus as never);
    const questionId = lastRequestId();
    const shown = vi.fn();
    const card = host.request(HOST_CARD, asker as never, shown);
    expect(sentKinds()).toEqual(['message']);
    expect(host.isOpen('connect')).toBe(false);
    const second = host.request({ ...QUESTION, message: 'Remove the project?' }, undefined);
    const secondId = lastRequestId();

    emit(OVERLAY_CHANNELS.answer, own(), questionId, { kind: 'message', action: 0 });
    await expect(question).resolves.toEqual({ kind: 'message', action: 0 });
    expect(host.isOpen('connect')).toBe(false);
    emit(OVERLAY_CHANNELS.answer, own(), secondId, { kind: 'message', action: null });
    await expect(second).resolves.toEqual({ kind: 'message', action: null });
    expect(sentKinds()).toEqual(['message', 'message', 'connect']);
    expect(host.isOpen('connect')).toBe(true);
    // the overlay never hid between them, so focus stayed in it
    expect(host.mode).toBe('full');
    expect(closings).toBe(0);
    expect(returnFocus.focus).not.toHaveBeenCalled();

    const cardId = lastRequestId();
    emit(OVERLAY_CHANNELS.ack, own(), cardId);
    emit(OVERLAY_CHANNELS.shown, own(), cardId);
    expect(shown).toHaveBeenCalledTimes(1);
    emit(OVERLAY_CHANNELS.answer, own(), cardId, { kind: 'dismissed' });
    await expect(card).resolves.toEqual({ kind: 'dismissed' });
    expect(host.mode).toBe('hidden');
    expect(asker.focus).toHaveBeenCalledTimes(1);
    expect(returnFocus.focus).not.toHaveBeenCalled();
  });

  it('replace a waiting popup with a later one, settle a withdrawn or dismissed one dismissed, and show none of them', async () => {
    loaded();
    const settings = host.request(SETTINGS, returnFocus as never);
    onScreen();
    const question = host.request(QUESTION, undefined);
    const questionId = lastRequestId();
    const menu = host.request(MENU, undefined);
    await expect(settings).resolves.toEqual({ kind: 'dismissed' });
    const withdrawn = new AbortController();
    const quickOpen = host.request({ kind: 'quickOpen', mode: 'files' }, undefined, undefined, undefined, withdrawn.signal);
    await expect(menu).resolves.toEqual({ kind: 'dismissed' });
    withdrawn.abort();
    await expect(quickOpen).resolves.toEqual({ kind: 'dismissed' });
    const card = host.request(HOST_CARD, undefined);
    host.dismiss('connect');
    await expect(card).resolves.toEqual({ kind: 'dismissed' });
    expect(host.isOpen('message')).toBe(true);

    emit(OVERLAY_CHANNELS.answer, own(), questionId, { kind: 'message', action: 0 });
    await expect(question).resolves.toEqual({ kind: 'message', action: 0 });
    expect(sentKinds()).toEqual(['settings', 'message']);
    expect(host.mode).toBe('hidden');
    expect(returnFocus.focus).toHaveBeenCalledTimes(1);
  });

  it('show a waiting popup when its question is withdrawn', async () => {
    loaded();
    const withdrawn = new AbortController();
    const question = host.request(QUESTION, undefined, undefined, undefined, withdrawn.signal);
    const card = host.request(HOST_CARD, undefined);
    withdrawn.abort();
    await expect(question).resolves.toEqual({ kind: 'dismissed' });
    expect(host.isOpen('connect')).toBe(true);
    expect(host.mode).toBe('full');
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await expect(card).resolves.toEqual({ kind: 'dismissed' });
  });

  // The waiting popup was never sent to the dead page, as a request made after the crash is not.
  it('keep a waiting popup through a crash the page reloads after, and send it to the reloaded page; reject it when none will load', async () => {
    loaded();
    const question = host.request(QUESTION, undefined);
    const shown = vi.fn();
    const card = outcome(host.request(HOST_CARD, returnFocus as never, shown));
    view().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await expect(question).rejects.toThrow('The overlay page stopped');
    expect(card).toEqual({});
    expect(host.isWaiting('connect')).toBe(true);
    view().webContents.emit('did-finish-load');
    expect(sentKinds()).toEqual(['message', 'connect']);
    onScreen();
    expect(shown).toHaveBeenCalledTimes(1);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(card.value).toEqual({ kind: 'dismissed' });

    const next = outcome(host.request(QUESTION, undefined));
    const waiting = outcome(host.request(HOST_CARD, undefined));
    view().webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(next.error?.message).toBe('The overlay page stopped');
    expect(waiting.error?.message).toBe('The overlay page stopped');
  });

  // A question's caller that asks again at once must not find the popup released for the first answer under its next one.
  it('take a popup the page has not shown back behind a question that opens, and send it again once that one settles', async () => {
    loaded();
    const asker = { focus: vi.fn(), isDestroyed: () => false };
    const shown = vi.fn();
    const first = host.request(QUESTION, undefined);
    const firstId = lastRequestId();
    const card = outcome(host.request(HOST_CARD, asker as never, shown));
    let followUpId = '';
    const followUp = first.then(() => {
      const asked = host.request({ ...QUESTION, message: 'Remove the project?' }, undefined);
      followUpId = lastRequestId();
      return asked;
    });
    emit(OVERLAY_CHANNELS.answer, own(), firstId, { kind: 'message', action: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const releasedId = view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.request)[1]![1] as { requestId: string };
    expect(sentKinds()).toEqual(['message', 'connect', 'message']);
    expect(cancelled()).toContain(releasedId.requestId);
    expect(host.isOpen('connect')).toBe(false);
    expect(host.isWaiting('connect')).toBe(true);
    // the page's late reports for the request it was told to drop count for nothing
    emit(OVERLAY_CHANNELS.ack, own(), releasedId.requestId);
    emit(OVERLAY_CHANNELS.shown, own(), releasedId.requestId);
    expect(shown).not.toHaveBeenCalled();

    emit(OVERLAY_CHANNELS.answer, own(), followUpId, { kind: 'message', action: null });
    await expect(followUp).resolves.toEqual({ kind: 'message', action: null });
    expect(sentKinds()).toEqual(['message', 'connect', 'message', 'connect']);
    onScreen();
    expect(shown).toHaveBeenCalledTimes(1);
    expect(host.mode).toBe('full');
    expect(closings).toBe(0);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(card.value).toEqual({ kind: 'dismissed' });
    expect(asker.focus).toHaveBeenCalledTimes(1);
  });

  it('take back a popup the page acknowledged but has not shown, and leave one it has shown under the question', async () => {
    loaded();
    const menu = outcome(host.request(MENU, undefined));
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    void host.request(QUESTION, undefined);
    expect(host.isOpen('menu')).toBe(false);
    expect(host.isWaiting('menu')).toBe(true);
    host.dismiss('message');
    expect(host.isOpen('menu')).toBe(true);

    const shownId = onScreen();
    void host.request(QUESTION, undefined);
    expect(host.isOpen('menu')).toBe(true);
    expect(host.isOpen('message')).toBe(true);
    expect(cancelled()).not.toContain(shownId);
    expect(menu).toEqual({});
  });

  it('settle a popup taken back behind a question dismissed when its signal aborts, and never send it again', async () => {
    loaded();
    const withdrawn = new AbortController();
    const card = outcome(host.request(HOST_CARD, undefined, undefined, undefined, withdrawn.signal));
    const question = host.request(QUESTION, undefined);
    expect(host.isWaiting('connect')).toBe(true);
    withdrawn.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(card.value).toEqual({ kind: 'dismissed' });
    expect(host.isWaiting('connect')).toBe(false);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'message', action: 0 });
    await expect(question).resolves.toEqual({ kind: 'message', action: 0 });
    expect(sentKinds()).toEqual(['connect', 'message']);
    expect(host.mode).toBe('hidden');
  });

  function navigationStarts(): void {
    view().webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: OVERLAY_PAGE_URL });
  }

  it('keep only the newest popup that is not a question when one waits behind a question and another is made during a navigation that stops', async () => {
    loaded();
    const question = host.request(QUESTION, undefined);
    const questionId = lastRequestId();
    const older = outcome(host.request(HOST_CARD, undefined));
    navigationStarts();
    const newer = outcome(host.request(MENU, undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(older.value).toEqual({ kind: 'dismissed' });
    emit(OVERLAY_CHANNELS.answer, own(), questionId, { kind: 'message', action: 0 });
    await expect(question).resolves.toEqual({ kind: 'message', action: 0 });
    expect(newer).toEqual({});
    expect(sentKinds()).toEqual(['message']);
    view().webContents.emit('did-stop-loading');
    expect(sentKinds()).toEqual(['message', 'menu']);
    expect(newer).toEqual({});
  });

  it('keep only the newest popup that is not a question when one waits behind a question and another is made during a navigation that commits', async () => {
    loaded();
    const question = outcome(host.request(QUESTION, undefined));
    const older = outcome(host.request(HOST_CARD, undefined));
    navigationStarts();
    const newer = outcome(host.request(MENU, undefined));
    view().webContents.emit('did-navigate', {}, OVERLAY_PAGE_URL, 200, 'OK');
    await vi.advanceTimersByTimeAsync(0);
    expect(older.value).toEqual({ kind: 'dismissed' });
    expect(question.error?.message).toBe('The overlay page reloaded');
    view().webContents.emit('did-finish-load');
    expect(sentKinds()).toEqual(['message', 'menu']);
    expect(newer).toEqual({});
  });

  it('hold a worktree dialog open as a message, so Quick Open or a menu cannot answer a setup review', async () => {
    loaded();
    const settings = host.request(SETTINGS, returnFocus as never);
    onScreen();
    const review = host.request({ kind: 'worktreeDialog', dialog: 'setupReview', projectName: 'alpha', commands: ['npm ci'] }, undefined);
    const reviewId = lastRequestId();
    expect(host.isOpen('settings')).toBe(true);
    let settled = false;
    void review.then(() => (settled = true));
    const quickOpen = host.request({ kind: 'quickOpen', mode: 'files' }, undefined);
    const menu = host.request(MENU, undefined);
    await expect(quickOpen).resolves.toEqual({ kind: 'dismissed' });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(host.isOpen('worktreeDialog')).toBe(true);
    emit(OVERLAY_CHANNELS.answer, own(), reviewId, { kind: 'worktreeDialog', dialog: 'setupReview', choice: 'run' });
    await expect(review).resolves.toEqual({ kind: 'worktreeDialog', dialog: 'setupReview', choice: 'run' });
    host.dispose();
    await Promise.allSettled([settings, menu]);
  });

  it('reject every open request when the overlay misses an acknowledgement', async () => {
    loaded();
    const settings = host.request(SETTINGS, returnFocus as never);
    onScreen();
    const question = host.request(QUESTION, undefined);
    const both = Promise.allSettled([settings, question]);
    vi.advanceTimersByTime(OVERLAY_ACK_TIMEOUT_MS);
    expect((await both).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(host.mode).toBe('hidden');
  });

  it('accept an answer only for the id main issued, naming one of its actions or Cancel', async () => {
    loaded();
    const question = host.request(QUESTION, undefined);
    emit(OVERLAY_CHANNELS.answer, own(), 'forged', { kind: 'message', action: 0 });
    emit(OVERLAY_CHANNELS.answer, { sender: { id: 9 }, senderFrame: { url: OVERLAY_PAGE_URL, parent: null } }, lastRequestId(), { kind: 'message', action: 0 });
    expect(host.isOpen('message')).toBe(true);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'message', action: 3 });
    await expect(question).resolves.toEqual({ kind: 'dismissed' });
  });
});

describe('message and notification request validation', () => {
  it('rebuilds a message main asks, dropping unknown fields and an empty detail', () => {
    expect(parseMessageRequest({ ...QUESTION, extra: 1 })).toEqual(QUESTION);
    expect(parseMessageRequest({ ...QUESTION, detail: '', defaultAction: 0 })).toEqual({ ...QUESTION, detail: undefined, defaultAction: 0 });
    // A renderer can never open one.
    expect(parseOverlayRequest(QUESTION)).toBeUndefined();
  });

  it.each([
    ['an unknown severity', { ...QUESTION, severity: 'fatal' }],
    ['no message', { ...QUESTION, message: '' }],
    ['a message over the bound', { ...QUESTION, message: 'x'.repeat(2001) }],
    ['a detail over the bound', { ...QUESTION, detail: 'x'.repeat(2001) }],
    ['no cancel label', { ...QUESTION, cancelLabel: '' }],
    ['too many actions', { ...QUESTION, actions: Array.from({ length: MAX_MESSAGE_ACTIONS + 1 }, (_, i) => `a${i}`) }],
    ['an empty action', { ...QUESTION, actions: [''] }],
    ['a default action out of range', { ...QUESTION, defaultAction: 1 }],
    ['a fractional default action', { ...QUESTION, defaultAction: 0.5 }],
  ])('refuses a message with %s', (_name, raw) => {
    expect(parseMessageRequest(raw)).toBeUndefined();
  });

  it('accepts the bell center from the shell with an anchor only, and its answers', () => {
    const center = parseOverlayRequest({ kind: 'notifications', anchor: MENU.anchor, entries: ['forged'] });
    expect(center).toEqual({ kind: 'notifications', anchor: MENU.anchor });
    expect(parseOverlayRequest({ kind: 'notifications', anchor: { x: -1, y: 0, width: 1, height: 1 } })).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'notifications', action: 'open', entryId: 'e1' }, center!)).toEqual({ kind: 'notifications', action: 'open', entryId: 'e1' });
    expect(parseOverlayAnswer({ kind: 'notifications', action: 'preview' }, center!)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'notifications', action: 'open' }, center!)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'notifications', action: 'clear' }, center!)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'notifications', action: 'answer', entryId: 'e1', index: 0, extra: 1 }, center!)).toEqual({ kind: 'notifications', action: 'answer', entryId: 'e1', index: 0 });
    expect(parseOverlayAnswer({ kind: 'notifications', action: 'answer', entryId: 'e1' }, center!)).toBeUndefined();
    for (const index of [-1, 0.5, '0', 'Restart']) expect(parseOverlayAnswer({ kind: 'notifications', action: 'answer', entryId: 'e1', index }, center!)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'message', action: 0 }, center!)).toBeUndefined();
  });

  it('accepts a message answer naming an action index or null for Cancel', () => {
    expect(parseOverlayAnswer({ kind: 'message', action: 0 }, QUESTION)).toEqual({ kind: 'message', action: 0 });
    expect(parseOverlayAnswer({ kind: 'message', action: null }, QUESTION)).toEqual({ kind: 'message', action: null });
    expect(parseOverlayAnswer({ kind: 'message', action: 1 }, QUESTION)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'message', action: '0' }, QUESTION)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'message' }, QUESTION)).toBeUndefined();
  });
});

describe('overlay rasterizing (D52)', () => {
  const ART: RasterArt = { width: 16, height: 16, scale: 1, ops: [{ kind: 'svg', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' }] };

  function lastRaster(): OverlayRasterRequest {
    const sent = view().webContents.send.mock.calls.filter(([channel]) => channel === OVERLAY_CHANNELS.rasterize);
    return sent.at(-1)?.[1] as OverlayRasterRequest;
  }

  it('sends main\'s art under an id main issued and resolves with the PNG once it is valid', async () => {
    loaded();
    const result = host.rasterize(ART);
    const request = lastRaster();
    expect(request.art).toEqual(ART);
    const png = pngFixture(16, 16);
    emit(OVERLAY_CHANNELS.rasterized, own(), request.id, new Uint8Array(png));
    await expect(result).resolves.toEqual(png);
  });

  it('refuses a PNG of another size or a non-PNG answer, and answers from any other page or for an id it never issued', async () => {
    loaded();
    const wrongSize = host.rasterize(ART);
    emit(OVERLAY_CHANNELS.rasterized, own(), lastRaster().id, new Uint8Array(pngFixture(32, 32)));
    await expect(wrongSize).resolves.toBeUndefined();
    const notPng = host.rasterize(ART);
    emit(OVERLAY_CHANNELS.rasterized, own(), lastRaster().id, 'data:image/png;base64,AAAA');
    await expect(notPng).resolves.toBeUndefined();
    expect(lines.filter((line) => line.includes('refused a rasterized image'))).toHaveLength(2);

    const forged = host.rasterize(ART);
    const { id } = lastRaster();
    emit(OVERLAY_CHANNELS.rasterized, { sender: { id: 9 }, senderFrame: { url: OVERLAY_PAGE_URL, parent: null } }, id, new Uint8Array(pngFixture(16, 16)));
    emit(OVERLAY_CHANNELS.rasterized, own(), 'not-issued', new Uint8Array(pngFixture(16, 16)));
    emit(OVERLAY_CHANNELS.rasterized, own(), id, null);
    await expect(forged).resolves.toBeUndefined();
  });

  it('resolves undefined while the page is not loaded, when it misses the deadline, and when it crashes', async () => {
    await expect(host.rasterize(ART)).resolves.toBeUndefined();
    loaded();
    const late = host.rasterize(ART);
    vi.advanceTimersByTime(RASTER_TIMEOUT_MS);
    await expect(late).resolves.toBeUndefined();
    const crashed = host.rasterize(ART);
    view().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await expect(crashed).resolves.toBeUndefined();
  });

  it('accepts an image that arrived while main was blocked past the deadline, and still gives up on one that never arrives', async () => {
    loaded();
    const stalled = host.rasterize(ART);
    stallMain(RASTER_TIMEOUT_MS + 1000);
    const png = pngFixture(16, 16);
    emit(OVERLAY_CHANNELS.rasterized, own(), lastRaster().id, new Uint8Array(png));
    await expect(stalled).resolves.toEqual(png);
    expect(redraws).toBe(1);

    const never = host.rasterize(ART);
    stallMain(RASTER_TIMEOUT_MS + 1000);
    expect(lines.filter((line) => line.includes('did not rasterize'))).toEqual([]);
    vi.advanceTimersByTime(RASTER_TIMEOUT_MS);
    await expect(never).resolves.toBeUndefined();
    expect(lines.filter((line) => line.includes('did not rasterize'))).toHaveLength(1);
  });

  it('tells main each time its page loads, so a badge drawn while it could not draw is drawn again', () => {
    expect(redraws).toBe(0);
    loaded();
    expect(redraws).toBe(1);
    view().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    view().webContents.emit('did-finish-load');
    expect(redraws).toBe(2);
  });

  it('asks for a redraw when the page answers after a deadline, once per page load, and never resolves the missed request', async () => {
    loaded();
    const first = host.rasterize(ART);
    const firstId = lastRaster().id;
    const second = host.rasterize(ART);
    const secondId = lastRaster().id;
    vi.advanceTimersByTime(RASTER_TIMEOUT_MS);
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(redraws).toBe(1);

    emit(OVERLAY_CHANNELS.rasterized, own(), firstId, new Uint8Array(pngFixture(16, 16)));
    expect(redraws).toBe(2);
    emit(OVERLAY_CHANNELS.rasterized, own(), secondId, new Uint8Array(pngFixture(16, 16)));
    expect(redraws).toBe(2);
    expect(lines.filter((line) => line.includes('ignoring a rasterized image'))).toEqual([]);

    view().webContents.emit('did-navigate', {}, OVERLAY_PAGE_URL, 200, 'OK');
    view().webContents.emit('did-finish-load');
    expect(redraws).toBe(3);
    const third = host.rasterize(ART);
    const thirdId = lastRaster().id;
    vi.advanceTimersByTime(RASTER_TIMEOUT_MS);
    await expect(third).resolves.toBeUndefined();
    emit(OVERLAY_CHANNELS.rasterized, own(), thirdId, new Uint8Array(pngFixture(16, 16)));
    expect(redraws).toBe(4);
  });
});

describe('an input box\'s browse button', () => {
  const BOX: OverlayRequest = { kind: 'input', prompt: 'Please provide a worktree path', value: '/r.worktrees/wt', browse: { tooltip: 'Select Worktree Destination' } };
  const browse = (raw: unknown) => view().webContents.ipc.handlers.get(OVERLAY_CHANNELS.inputBrowse)!(own(), raw);

  it('answers closed unless an input box is open, and null for a box without a browse handler', async () => {
    loaded();
    await expect(browse({ value: '' })).resolves.toEqual({ ok: false, reason: 'closed' });
    void host.request({ kind: 'input', prompt: 'Name' }, undefined);
    await expect(browse({ value: 'x' })).resolves.toEqual({ ok: true, value: null });
    await expect(browse({ value: 'x', extra: 1 })).rejects.toThrow('Malformed');
  });

  it('runs the open box\'s handler with its value, gives the overlay focus back and answers the new value', async () => {
    loaded();
    const handler = vi.fn(async (value: string) => ({ value: `${value}-2`, valueSelection: [3, 5] as const }));
    void host.request(BOX, undefined, undefined, handler);
    view().webContents.focus.mockClear();
    await expect(browse({ value: '/a/b' })).resolves.toEqual({ ok: true, value: { value: '/a/b-2', valueSelection: [3, 5] } });
    expect(handler).toHaveBeenCalledWith('/a/b');
    expect(view().webContents.focus).toHaveBeenCalled();
    handler.mockResolvedValueOnce(undefined as never);
    await expect(browse({ value: '/a/b' })).resolves.toEqual({ ok: true, value: null });
  });

  it('takes focus back only while the window is focused, else once it activates', async () => {
    loaded();
    void host.request(BOX, undefined, undefined, async () => ({ value: '/picked' }));
    view().webContents.focus.mockClear();
    window.focused = false;
    const before = activations;
    await expect(browse({ value: '' })).resolves.toEqual({ ok: true, value: { value: '/picked' } });
    expect(view().webContents.focus).not.toHaveBeenCalled();
    expect(activations).toBe(before + 1);
  });

  it('answers null to a second call while the first one\'s dialog is open, and runs the handler again once it closed', async () => {
    loaded();
    let finish!: (result: { value: string }) => void;
    const handler = vi.fn(() => new Promise<{ value: string }>((resolve) => (finish = resolve)));
    void host.request(BOX, undefined, undefined, handler);
    const first = browse({ value: '' });
    await expect(browse({ value: '' })).resolves.toEqual({ ok: true, value: null });
    expect(handler).toHaveBeenCalledTimes(1);
    finish({ value: '/one' });
    await expect(first).resolves.toEqual({ ok: true, value: { value: '/one' } });
    const second = browse({ value: '' });
    finish({ value: '/two' });
    await expect(second).resolves.toEqual({ ok: true, value: { value: '/two' } });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('drops a result that arrives after the box closed, and one beyond the input bounds', async () => {
    loaded();
    let finish!: (result: { value: string }) => void;
    void host.request(BOX, undefined, undefined, () => new Promise((resolve) => (finish = resolve)));
    const late = browse({ value: '' });
    host.dismiss('input');
    finish({ value: '/picked/wt' });
    await expect(late).resolves.toEqual({ ok: true, value: null });
    void host.request(BOX, undefined, undefined, async () => ({ value: '/x', valueSelection: [0, 9] }));
    await expect(browse({ value: '' })).resolves.toEqual({ ok: true, value: null });
    expect(lines.some((line) => line.includes('a browse result exceeds the input bounds'))).toBe(true);
  });

  it('keeps the handler of a box held while the page loads', async () => {
    host.load();
    const handler = vi.fn(async () => ({ value: '/held' }));
    void host.request(BOX, undefined, undefined, handler);
    view().webContents.emit('did-finish-load');
    await expect(browse({ value: '' })).resolves.toEqual({ ok: true, value: { value: '/held' } });
  });
});

// A popup subscribes to its pushes only once it renders, which waits for the page's language to load.
describe('pushes addressed to an open request', () => {
  const PAGE_PUSHES: readonly string[] = [
    OVERLAY_CHANNELS.state,
    OVERLAY_CHANNELS.request,
    OVERLAY_CHANNELS.cancel,
    OVERLAY_CHANNELS.toast,
    OVERLAY_CHANNELS.toastDismiss,
    OVERLAY_CHANNELS.toastsFocus,
    OVERLAY_CHANNELS.theme,
    OVERLAY_CHANNELS.rasterize,
    OVERLAY_CHANNELS.chime,
  ];
  const sentOn = (...channels: string[]): unknown[][] => view().webContents.send.mock.calls.filter(([channel]) => channels.includes(channel as string));

  it('names every main → renderer channel as the page\'s own or as addressed to a request kind', () => {
    const channels: string[] = Object.values(OVERLAY_CHANNELS);
    const toRenderer = channels.slice(channels.indexOf(OVERLAY_CHANNELS.state));
    expect(new Set(toRenderer)).toEqual(new Set([...PAGE_PUSHES, ...OVERLAY_REQUEST_PUSHES.keys()]));
    expect(PAGE_PUSHES.filter((channel) => OVERLAY_REQUEST_PUSHES.has(channel))).toEqual([]);
  });

  it('holds them until the page reports the request shown, then sends every one of a stream and the newest whole state, in order, before shown runs', () => {
    loaded();
    let atShown: unknown[][] = [];
    void host.request(SETTINGS, undefined, () => (atShown = sentOn(OVERLAY_CHANNELS.settingsMessage, OVERLAY_CHANNELS.settingsTarget)));
    const id = lastRequestId();
    emit(OVERLAY_CHANNELS.ack, own(), id);
    host.send(OVERLAY_CHANNELS.settingsMessage, { type: 'm1' });
    host.send(OVERLAY_CHANNELS.settingsTarget, { section: 'appearance' });
    host.send(OVERLAY_CHANNELS.settingsMessage, { type: 'm2' });
    host.send(OVERLAY_CHANNELS.settingsTarget, { section: 'about' });
    expect(sentOn(OVERLAY_CHANNELS.settingsMessage, OVERLAY_CHANNELS.settingsTarget)).toEqual([]);

    emit(OVERLAY_CHANNELS.shown, own(), id);
    expect(atShown).toEqual([
      [OVERLAY_CHANNELS.settingsMessage, { type: 'm1' }],
      [OVERLAY_CHANNELS.settingsMessage, { type: 'm2' }],
      [OVERLAY_CHANNELS.settingsTarget, { section: 'about' }],
    ]);
    host.send(OVERLAY_CHANNELS.settingsTarget, { section: 'editor' });
    expect(sentOn(OVERLAY_CHANNELS.settingsTarget).at(-1)).toEqual([OVERLAY_CHANNELS.settingsTarget, { section: 'editor' }]);
  });

  it('keeps them for a request a question takes back to wait, and drops them with a request that closes unshown', async () => {
    loaded();
    void host.request(HOST_CARD, undefined);
    emit(OVERLAY_CHANNELS.ack, own(), lastRequestId());
    host.send(OVERLAY_CHANNELS.connectHosts, []);
    const question = host.request(QUESTION, undefined);
    const questionId = lastRequestId();
    emit(OVERLAY_CHANNELS.answer, own(), questionId, { kind: 'message', action: 0 });
    await question;
    expect(sentKinds()).toEqual(['connect', 'message', 'connect']);
    expect(sentOn(OVERLAY_CHANNELS.connectHosts)).toEqual([]);
    onScreen();
    expect(sentOn(OVERLAY_CHANNELS.connectHosts)).toEqual([[OVERLAY_CHANNELS.connectHosts, []]]);

    void host.request(SETTINGS, undefined);
    host.send(OVERLAY_CHANNELS.prefsChanged, { values: {} });
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'settings', closed: true });
    expect(sentOn(OVERLAY_CHANNELS.prefsChanged)).toEqual([]);
  });
});

describe('the commit card (panel mode)', () => {
  const HASH = 'a'.repeat(40);
  const OTHER = 'b'.repeat(40);
  // shell CSS px: the 1200 x 800 content area at the shell's 1.25 zoom
  const ANCHOR = { sidebar: { x: 0, y: 40, width: 300, height: 600 }, row: { x: 0, y: 200, width: 300, height: 26 }, dock: { x: 0, y: 400, width: 300, height: 240 }, top: 40, viewport: { width: 960, height: 640 } };
  const content = (hash: string): CommitFlyoutRequest => ({
    repoId: 'repo-1',
    hash,
    anchor: ANCHOR,
    view: {
      commit: { hash, parents: [], author: 'Ada', email: 'ada@example.com', authorDate: 1_700_000_000_000, subject: 'Fix login', refs: [] },
      details: { state: 'loading' },
      status: null,
      merged: null,
    },
  });
  const card = (hash: string): OverlayRequest => ({ kind: 'commitFlyout', ...content(hash) });
  const update = content(HASH);
  const sentOn = (channel: string): unknown[] => view().webContents.send.mock.calls.filter(([sent]) => sent === channel).map(([, payload]) => payload);
  const shell = { focus: vi.fn(), isDestroyed: () => false };

  beforeEach(() => {
    shell.focus.mockClear();
  });

  // The shell keeps focus on its history row, so arrow keys go on moving through the history.
  it('opens without taking focus or drawing attention, stays hidden until the page places the card, then covers only its rect at the shell zoom', () => {
    loaded();
    void host.request(card(HASH), shell as never);
    expect(host.mode).toBe('panel');
    expect(view().visible).toBe(false);
    expect(view().webContents.focus).not.toHaveBeenCalled();
    expect(activations).toBe(0);
    expect(sentKinds()).toEqual(['commitFlyout']);
    onScreen();
    const other = {};
    window.contentView.addChildView(other);
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    expect(view().bounds).toEqual({ x: 385, y: 235, width: 500, height: 375 });
    expect(view().visible).toBe(true);
    expect(window.children.at(-1)).toBe(other);
    // a resize keeps the card's rect, cut to the window, until the page places it again
    window.contentBounds = { x: 0, y: 0, width: 800, height: 500 };
    window.emit('resize');
    expect(view().bounds).toEqual({ x: 385, y: 235, width: 415, height: 265 });
    window.contentBounds = { x: 0, y: 0, width: 300, height: 200 };
    window.emit('resize');
    expect(view().visible).toBe(false);
    expect(view().webContents.focus).not.toHaveBeenCalled();
  });

  it('restacks above every view as it opens', () => {
    loaded();
    const other = {};
    window.contentView.addChildView(other);
    void host.request(card(HASH), shell as never);
    expect(window.children.at(-1)).toBe(host.view);
  });

  it('takes focus only when the shell asks, once it is on screen, gives it back on leave, and returns it to the shell on Escape', async () => {
    loaded();
    const closed = host.request(card(HASH), shell as never);
    onScreen();
    // a Tab right after Enter, before the page placed the card, focuses it as it shows
    host.focusCommitFlyout();
    expect(view().webContents.focus).not.toHaveBeenCalled();
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    expect(view().webContents.focus).toHaveBeenCalledTimes(1);
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutFocus)).toEqual([{}]);
    host.placeCommitFlyout({ x: 308, y: 180, width: 400, height: 300 });
    expect(view().webContents.focus).toHaveBeenCalledTimes(1);
    expect(host.leaveCommitFlyout()).toBe(true);
    expect(shell.focus).toHaveBeenCalledTimes(1);
    expect(host.isOpen('commitFlyout')).toBe(true);
    host.focusCommitFlyout();
    expect(view().webContents.focus).toHaveBeenCalledTimes(2);
    view().webContents.hasFocus = true;
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'commitFlyout', reason: 'escape' });
    await expect(closed).resolves.toEqual({ kind: 'commitFlyout', reason: 'escape' });
    expect(host.mode).toBe('hidden');
    expect(view().visible).toBe(false);
    expect(shell.focus).toHaveBeenCalledTimes(2);
    expect(focusedOutside).toBe(0);
    // the panel started no wait for activation, so it ends none
    expect(closings).toBe(0);
  });

  it('leaves focus where it is when it closes while the overlay does not hold it, and tells the page', async () => {
    loaded();
    const closed = host.request(card(HASH), shell as never);
    const id = onScreen();
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    view().webContents.hasFocus = false;
    host.closeCommitFlyout('focusLost');
    await expect(closed).resolves.toEqual({ kind: 'commitFlyout', reason: 'focusLost' });
    expect(cancelled()).toEqual([id]);
    expect(host.mode).toBe('hidden');
    expect(shell.focus).not.toHaveBeenCalled();
    expect(focusedOutside).toBe(0);
    // nothing open: the shell's close changes nothing
    host.closeCommitFlyout('cleared');
    expect(cancelled()).toEqual([id]);
  });

  it('closes first for any other request, which opens as it does today with its own focus target', async () => {
    loaded();
    const closed = host.request(card(HASH), shell as never);
    const id = onScreen();
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    const menuReturn = { focus: vi.fn(), isDestroyed: () => false };
    const menu = host.request(MENU, menuReturn as never);
    await expect(closed).resolves.toEqual({ kind: 'commitFlyout', reason: 'superseded' });
    expect(cancelled()).toEqual([id]);
    expect(host.mode).toBe('full');
    expect(view().bounds).toEqual({ x: 0, y: 0, width: 1200, height: 800 });
    expect(view().webContents.focus).toHaveBeenCalledTimes(1);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await menu;
    expect(menuReturn.focus).toHaveBeenCalledTimes(1);
    expect(shell.focus).not.toHaveBeenCalled();
    expect(closings).toBe(1);
  });

  // A popup asked by a key while the card holds focus names the overlay as the page that asked.
  it('returns focus to the shell, not the chat, when a popup asked from the focused card closes', async () => {
    loaded();
    void host.request(card(HASH), shell as never);
    onScreen();
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    host.focusCommitFlyout();
    const quickOpen = host.request({ kind: 'quickOpen', mode: 'files' }, view().webContents as never);
    emit(OVERLAY_CHANNELS.answer, own(), lastRequestId(), { kind: 'dismissed' });
    await quickOpen;
    expect(shell.focus).toHaveBeenCalledTimes(1);
    expect(focusedOutside).toBe(0);
  });

  it('drops a focus the shell asked for when the card closes before it shows, and leaves nothing unfocused', () => {
    loaded();
    void host.request(card(HASH), shell as never);
    onScreen();
    host.focusCommitFlyout();
    host.closeCommitFlyout('cleared');
    void host.request(card(OTHER), shell as never);
    onScreen();
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    expect(view().webContents.focus).not.toHaveBeenCalled();
    expect(host.leaveCommitFlyout()).toBe(false);
    expect(shell.focus).not.toHaveBeenCalled();
    host.closeCommitFlyout('cleared');
    host.focusCommitFlyout();
    expect(lines).toContain('[overlay] not focusing a commit card that is not open');
  });

  it('closes for one of main\'s questions too, so the question\'s scrim never sits over it', async () => {
    loaded();
    const closed = host.request(card(HASH), shell as never);
    onScreen();
    void host.request({ kind: 'message', severity: 'warning', message: 'Delete the branch?', actions: ['Delete'], cancelLabel: 'Cancel' }, undefined);
    await expect(closed).resolves.toEqual({ kind: 'commitFlyout', reason: 'superseded' });
    expect(host.isOpen('message')).toBe(true);
    expect(host.mode).toBe('full');
  });

  it('closes a menu that is open as it opens, and the menu\'s focus goes back where it came from', async () => {
    loaded();
    const menuReturn = { focus: vi.fn(), isDestroyed: () => false };
    const menu = host.request(MENU, menuReturn as never);
    onScreen();
    void host.request(card(HASH), shell as never);
    await expect(menu).resolves.toEqual({ kind: 'dismissed' });
    expect(menuReturn.focus).toHaveBeenCalledTimes(1);
    expect(host.mode).toBe('panel');
    expect(view().visible).toBe(false);
  });

  it('puts another commit\'s card in place of the open one, which neither hides nor moves the view', async () => {
    loaded();
    const first = host.request(card(HASH), shell as never);
    const id = onScreen();
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    view().setVisible.mockClear();
    const second = host.request(card(OTHER), shell as never);
    await expect(first).resolves.toEqual({ kind: 'commitFlyout', reason: 'replaced' });
    expect(sentKinds()).toEqual(['commitFlyout']);
    expect(cancelled()).toEqual([]);
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutUpdate)).toEqual([content(OTHER)]);
    expect(view().setVisible.mock.calls.some(([visible]) => visible === false)).toBe(false);
    expect(view().bounds).toEqual({ x: 385, y: 235, width: 500, height: 375 });
    expect(host.openCommitFlyout()?.hash).toBe(OTHER);
    expect(view().webContents.focus).not.toHaveBeenCalled();
    emit(OVERLAY_CHANNELS.answer, own(), id, { kind: 'commitFlyout', reason: 'close' });
    await expect(second).resolves.toEqual({ kind: 'commitFlyout', reason: 'close' });
  });

  it('takes the shell\'s update only for the open card\'s repository and commit', () => {
    loaded();
    void host.request(card(HASH), shell as never);
    onScreen();
    host.updateCommitFlyout({ ...update, hash: OTHER });
    host.updateCommitFlyout({ ...update, repoId: 'repo-2' });
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutUpdate)).toEqual([]);
    expect(lines.filter((line) => line === '[overlay] dropped an update of a commit card that is not open')).toHaveLength(2);
    const ready = { ...update, view: { ...update.view, merged: { kind: 'mergeRequest' as const, number: 4, serverName: 'GitLab' } } };
    host.updateCommitFlyout(ready);
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutUpdate)).toEqual([ready]);
    expect(host.openCommitFlyout()?.view.merged).toEqual(ready.view.merged);
  });

  // the page draws the card at the view's origin, so a view narrower than the card's device px would cut its last column
  it('sizes the view up from the card\'s CSS px at a fractional device scale, so its last column and row show', () => {
    loaded();
    void host.request(card(HASH), shell as never);
    onScreen();
    host.placeCommitFlyout({ x: 310, y: 190, width: 401, height: 301 });
    expect(view().bounds).toEqual({ x: 388, y: 238, width: 502, height: 377 });
  });

  it('pushes a moved anchor of the open card alone, without its view, and drops one of another card', () => {
    loaded();
    void host.request(card(HASH), shell as never);
    onScreen();
    const anchor = { ...ANCHOR, row: { ...ANCHOR.row, y: 240 } };
    host.moveCommitFlyout({ repoId: 'repo-1', hash: OTHER, anchor });
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutMove)).toEqual([]);
    host.moveCommitFlyout({ repoId: 'repo-1', hash: HASH, anchor });
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutMove)).toEqual([{ repoId: 'repo-1', hash: HASH, anchor }]);
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutUpdate)).toEqual([]);
    expect(host.openCommitFlyout()?.anchor).toEqual(anchor);
  });

  it('takes an update and a move of a waiting card of the same repository and commit into the request it sends', () => {
    host.load();
    void host.request(card(HASH), shell as never);
    const ready = { ...update, view: { ...update.view, details: { state: 'failed' as const } } };
    host.updateCommitFlyout(ready);
    const anchor = { ...ANCHOR, row: { ...ANCHOR.row, y: 240 } };
    host.moveCommitFlyout({ repoId: 'repo-1', hash: HASH, anchor });
    host.updateCommitFlyout({ ...update, hash: OTHER });
    view().webContents.emit('did-finish-load');
    expect(sentOn(OVERLAY_CHANNELS.request)).toEqual([{ requestId: lastRequestId(), request: { kind: 'commitFlyout', ...ready, anchor } }]);
  });

  it('carries a focus held for the card it replaces over to the card that takes its place', () => {
    loaded();
    void host.request(card(HASH), shell as never);
    const id = lastRequestId();
    emit(OVERLAY_CHANNELS.ack, own(), id);
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    host.focusCommitFlyout();
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutFocus)).toEqual([]);
    void host.request(card(OTHER), shell as never);
    emit(OVERLAY_CHANNELS.shown, own(), id);
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutFocus)).toEqual([{}]);
    expect(sentOn(OVERLAY_CHANNELS.commitFlyoutUpdate)).toEqual([content(OTHER)]);
  });

  // the shell moves its own focus on from there, in the dock's order on screen
  it('gives focus back to the shell after Tab past the card\'s last control, sending it no key, the card left open', () => {
    const page = { focus: vi.fn(), isDestroyed: () => false, sendInputEvent: vi.fn() };
    loaded();
    void host.request(card(HASH), page as never);
    onScreen();
    host.placeCommitFlyout({ x: 308, y: 188, width: 400, height: 300 });
    host.focusCommitFlyout();
    expect(host.leaveCommitFlyout()).toBe(true);
    expect(page.focus).toHaveBeenCalledTimes(1);
    expect(page.sendInputEvent).not.toHaveBeenCalled();
    expect(host.isOpen('commitFlyout')).toBe(true);
  });

  it('closes a card that waits for the page to load, and rejects with every open request when the page goes', async () => {
    host.load();
    const waiting = host.request(card(HASH), shell as never);
    host.closeCommitFlyout('cleared');
    await expect(waiting).resolves.toEqual({ kind: 'commitFlyout', reason: 'cleared' });
    view().webContents.emit('did-finish-load');
    expect(sentKinds()).toEqual([]);
    const open = host.request(card(HASH), shell as never);
    view().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await expect(open).rejects.toThrow('The overlay page stopped');
    expect(host.mode).toBe('hidden');
  });
});
