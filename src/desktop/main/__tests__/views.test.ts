import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({ webContentsOptions: [] as unknown[], seeThrough: false }));

vi.mock('electron', async () => (await import('./fake-views-electron')).fakeViewsElectron(H.webContentsOptions));
// the chat panel shows a wallpaper only in the see-through cases; the chat pane's color differs from the window's
vi.mock('../theme', async (original) => ({
  ...(await original<typeof import('../theme')>()), chatSeeThrough: () => H.seeThrough, shownBackground: () => '#101820', shownChatBackground: () => '#241a40',
}));

import type { PanelOptions } from '../../../platform/window-service';
import { PANEL_CHANNELS } from '../../preload/panel-channels';
import type { PanelStateStore } from '../panel-state-store';
import { MAX_MESSAGE_JSON_CHARS, PanelViews, type DesktopPanel, type PagesHost } from '../views';
import { ERROR_PAGE_STRINGS } from '../../../shared/panel-html';
import type { BrowserPageStrings } from '../../../shared/browser-page-html';
import type { HostActionResult } from '../../../shared/connect-failure';
import { MAX_MODAL_SCRIMS, NO_MODAL_LAYERS } from '../../../shared/damocles-bridge';
import { contentsOf, fakeStates, fakeWindow, viewOf } from './fake-views-electron';

const BROWSER_STRINGS: BrowserPageStrings = { back: 'Back', forward: 'Forward', reload: 'Reload', pickElement: 'Pick', devTools: 'Tools', newTab: 'New Tab', urlPlaceholder: 'URL', notSecure: 'Not secure', notSecureDetail: 'Detail', waiting: 'Waiting' };
const CHAT: PanelOptions = { kind: 'chat', title: 'Damocles', localResourceRoots: [] };
const CONNECT_OUTCOME: HostActionResult = { ok: false, failure: { code: 'unresolved', params: {} } };

function pageOptions(owner: unknown): PanelOptions {
  return { kind: 'browser', title: 'page', localResourceRoots: [], owner: owner as DesktopPanel };
}

let states: PanelStateStore;
let gaveUp: DesktopPanel[];
let lines: string[];
let window: ReturnType<typeof fakeWindow>;
let restacks: number;
let revealed: DesktopPanel[];
let savedSessionChanges: DesktopPanel[];
let modalChanges: string[];
let themeAcks: string[];
let pageEvents: string[];
let popupOpen: boolean;
// the chats main withholds, read at every layout
let withheld: Set<DesktopPanel>;
let hostActions: string[];
let connectedHosts: string[];
let allowYoloAsks: Array<{ authority: string; anchor: unknown; window: object }>;
// the forge pages this computer's core built and main opened; its core holds gitlab.com alone
let forgeOpens: unknown[];
let queueActions: string[];
let bundleCalls: string[];
let remoteLinks: string[];

// What PanelViews tells the browser tabs, in order; browser-tabs.test.ts covers what they do with it.
const pages: PagesHost = {
  pageAdded: (page) => pageEvents.push(`added:${page.panelId}`),
  pageRemoved: (page) => pageEvents.push(`removed:${page.panelId}`),
  pageChanged: (page) => pageEvents.push(`changed:${page.panelId}`),
  pageRevealed: (page) => pageEvents.push(`revealed:${page.panelId}`),
  chatSelected: (chat) => pageEvents.push(`selected:${chat?.panelId ?? 'none'}`),
  chatClosed: (chat) => pageEvents.push(`closed:${chat.panelId}`),
};

function views(width = 1200): PanelViews {
  window = fakeWindow(width);
  return new PanelViews({
    window: window as never,
    preloadPath: 'preload-panel.js',
    resourceRoot: '/app',
    pageStrings: () => ({ error: ERROR_PAGE_STRINGS, browser: BROWSER_STRINGS }),
    language: () => 'el',
    hostLabel: () => undefined,
    hostNames: () => ({}),
    onHostAction: (panel, action) => hostActions.push(`${panel.authority}:${action}`),
    connectHost: async (hostId) => {
      if (hostId !== 'h1') throw new Error(`No saved host ${hostId}`);
      connectedHosts.push(hostId);
      return CONNECT_OUTCOME;
    },
    onAllowYolo: async (panel, anchor) => {
      allowYoloAsks.push({ authority: panel.authority, anchor, window: panel.windowRect(anchor as { x: number; y: number; width: number; height: number }) });
      return true;
    },
    openForgePage: async (_panel, target) => {
      if (target.serverId !== 'gitlab.com') return 'unknownServer';
      forgeOpens.push(target);
      return 'opened';
    },
    connection: (panel) => (panel.authority === 'local' ? undefined : { state: { phase: 'offline' }, queued: [] }),
    onQueueAction: (panel, action) => queueActions.push(`${panel.authority}:${action.action}:${action.id}`),
    onArtifactImport: (panel, filePath) => bundleCalls.push(`${panel.authority}:import:${filePath ?? 'pick'}`),
    onArtifactExport: (panel, artifactId) => bundleCalls.push(`${panel.authority}:export:${artifactId}`),
    onDesignExport: (panel, designId) => bundleCalls.push(`${panel.authority}:design:${designId}`),
    star: (panel) => (panel.authority === 'local' ? { starred: true } : null),
    onToggleStar: (panel) => bundleCalls.push(`${panel.authority}:toggleStar`),
    onDraft: (panel, part) => bundleCalls.push(`${panel.authority}:draft:${JSON.stringify(part)}`),
    onDraftTooLarge: (panel, kind) => bundleCalls.push(`${panel.authority}:draftTooLarge:${kind}`),
    readDraft: async (panel, sessionId) => {
      bundleCalls.push(`${panel.authority}:readDraft:${String(sessionId)}`);
      return { text: 'kept', images: [], elements: [] };
    },
    takeCoreMessage: (_panel, type, json) => (type === 'promptReturned' ? undefined : type === 'requestThemeChange' ? JSON.stringify({ type, rebuilt: true }) : json),
    openRemoteLink: (authority, url) => remoteLinks.push(`${authority} ${url}`),
    states,
    pages,
    log: (line) => lines.push(line),
    onChange: () => undefined,
    onRestack: () => {
      restacks++;
    },
    onReveal: (chat) => revealed.push(chat),
    onRendererGaveUp: (panel) => gaveUp.push(panel),
    onRendererGone: () => undefined,
    onSavedSessionChange: (chat) => savedSessionChanges.push(chat),
    onThemeApplied: (panel, revision) => themeAcks.push(`${panel.panelId}:${revision}`),
    onDocumentGone: (panel) => themeAcks.push(`${panel.panelId}:gone`),
    onModalChange: (chat) => modalChanges.push(`${chat.panelId}:${chat.modalLayers.open}:${chat.modalLayers.scrims}`),
    popupOpen: () => popupOpen,
    withholds: (chat) => withheld.has(chat),
  }, (p) => p);
}

// A chat as the owner opens one: created hidden, then selected and focused.
function open(tabs: PanelViews, restore?: { panelId: string; state: unknown }): DesktopPanel {
  const chat = tabs.create({ options: CHAT, ...(restore ? { restore } : {}) });
  tabs.show(chat.panelId, { focus: true });
  return chat;
}

beforeEach(() => {
  states = fakeStates();
  hostActions = [];
  connectedHosts = [];
  allowYoloAsks = [];
  forgeOpens = [];
  queueActions = [];
  bundleCalls = [];
  remoteLinks = [];
  gaveUp = [];
  lines = [];
  restacks = 0;
  revealed = [];
  savedSessionChanges = [];
  modalChanges = [];
  themeAcks = [];
  pageEvents = [];
  popupOpen = false;
  withheld = new Set();
  H.webContentsOptions.length = 0;
  H.seeThrough = false;
});

describe('PanelViews teardown', () => {
  it('keeps every persisted chat while states are retained and focuses nothing', () => {
    const tabs = views();
    const [home, alpha, beta, fork] = ['home', 'alpha', 'beta', 'fork'].map((panelId) => tabs.create({ options: CHAT, restore: { panelId, state: null } }));
    tabs.show(beta!.panelId, { focus: true });
    const forkFocus = contentsOf(fork!).focus.mock.calls.length;
    tabs.retainStatesOnClose(true);
    expect(tabs.retainingStates).toBe(true);

    for (const panel of [home!, beta!, alpha!, fork!]) panel.close();

    expect(states.list().map((p) => p.panelId)).toEqual(['home', 'alpha', 'beta', 'fork']);
    expect(contentsOf(fork!).focus.mock.calls.length).toBe(forkFocus);
  });

  it('clears the selection when the selected chat closes and selects no other chat itself', () => {
    const tabs = views();
    const [, beta, fork] = ['alpha', 'beta', 'fork'].map((panelId) => tabs.create({ options: CHAT, restore: { panelId, state: null } }));
    tabs.show(beta!.panelId, { focus: true });
    beta!.close();
    expect(tabs.selected()).toBeUndefined();
    expect(fork!.visible).toBe(false);
    expect(states.get('beta')).toBeUndefined();
    expect(pageEvents.at(-1)).toBe('closed:beta');
  });

  it('opens no chat and no page while the chats close with their states kept', () => {
    const tabs = views();
    const chat = open(tabs);
    tabs.retainStatesOnClose(true);
    const before = states.list().map((saved) => saved.panelId);

    expect(() => tabs.create({ options: CHAT })).toThrow('closing');
    expect(() => tabs.create({ options: pageOptions(chat) })).toThrow('closing');

    expect(tabs.chats()).toEqual([chat]);
    expect(states.list().map((saved) => saved.panelId)).toEqual(before);
    expect(pageEvents.filter((event) => event.startsWith('added:'))).toEqual([]);
  });

  it('keeps a parked chat\'s panels.json entry when its view closes, and drops an unparked one\'s', () => {
    const base = fakeStates();
    states = { ...base, get: (id: string) => {
      const saved = base.get(id);
      return saved && id === 'parked' ? { ...saved, parked: true } : saved;
    } } as PanelStateStore;
    const tabs = views();
    const [parked, other] = ['parked', 'other'].map((panelId) => tabs.create({ options: CHAT, restore: { panelId, state: null } }));
    parked!.close();
    other!.close();
    expect(base.list().map((saved) => saved.panelId)).toEqual(['parked']);
  });

  it('refuses to open a panel id that is already open', () => {
    const tabs = views();
    tabs.create({ options: CHAT, restore: { panelId: 'alpha', state: null } });
    expect(() => tabs.create({ options: CHAT, restore: { panelId: 'alpha', state: null } })).toThrow('already open');
  });

  it('refuses an id core issued that is already open or that its page URL cannot carry, and keeps one entry per chat', () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT, panelId: 'core-1' });
    expect(() => tabs.create({ options: CHAT, panelId: 'core-1' })).toThrow('already open');
    expect(() => tabs.create({ options: pageOptions(chat), panelId: 'core-1' })).toThrow('already open');
    for (const panelId of ['../x', 'a/b', 'a b', 'é']) expect(() => tabs.create({ options: CHAT, panelId })).toThrow('cannot carry');
    expect(tabs.panelIds()).toEqual(['core-1']);
    expect(tabs.panel('core-1')).toBe(chat);
  });
});

// The CSPs main builds, pinned in src/shared/__tests__/panel-html.test.ts to core's at 6dd3c95d, with main's own parts.
describe('PanelViews pages', () => {
  const csp = (html: string | undefined): string => /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html ?? '')![1]!.replace(/'nonce-[^']+'/g, "'nonce-NONCE'");

  it('builds the chat, error and browser pages itself, with a fresh nonce each time', () => {
    const tabs = views();
    const chat = open(tabs);
    chat.showPage({ kind: 'chat' });
    const first = tabs.htmlFor(chat.panelId);
    expect(csp(first)).toBe("default-src 'none'; style-src app://damocles 'unsafe-inline'; script-src 'nonce-NONCE' 'wasm-unsafe-eval'; font-src app://damocles; img-src app://damocles data: blob: https:; form-action 'none'; worker-src app://damocles/webview/assets/;");
    expect(first).toContain('<html lang="el">');
    chat.showPage({ kind: 'chat' });
    expect(tabs.htmlFor(chat.panelId)).not.toBe(first);
    chat.showPage({ kind: 'error' });
    expect(csp(tabs.htmlFor(chat.panelId))).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src app://damocles;");
    const page = tabs.create({ options: pageOptions(chat) });
    page.showPage({ kind: 'browser', toolbar: false });
    expect(csp(tabs.htmlFor(page.panelId))).toBe("default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-NONCE';");
  });

  // retention parks an empty chat right after core showed its page, and the unload closes its view under the load
  it('logs a page load that failed, but not one its panel\'s close cancelled', async () => {
    const tabs = views();
    const aborted = (): Error => Object.assign(new Error("ERR_FAILED (-2) loading 'app://damocles/panel/x/index.html'"), { errno: -2, code: 'ERR_FAILED' });
    const failed = open(tabs);
    contentsOf(failed).loadURL.mockRejectedValueOnce(aborted());
    failed.showPage({ kind: 'chat' });
    await vi.waitFor(() => expect(lines).toEqual([`[views] panel ${failed.panelId} failed to load: ERR_FAILED (-2) loading 'app://damocles/panel/x/index.html'`]));
    const parked = open(tabs);
    let cancel!: () => void;
    contentsOf(parked).loadURL.mockImplementationOnce(() => new Promise((_resolve, reject) => (cancel = () => reject(aborted()))));
    parked.showPage({ kind: 'chat' });
    parked.close();
    cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lines).toHaveLength(1);
  });

  it('paints a chat view in the chat pane\'s color before its page does, see-through over a chat wallpaper, and a browser page in the window\'s, as the page does', () => {
    const tabs = views();
    const chat = open(tabs);
    const page = tabs.create({ options: pageOptions(chat) });
    expect(viewOf(chat).setBackgroundColor).toHaveBeenLastCalledWith('#241a40');
    expect(viewOf(page).setBackgroundColor).toHaveBeenLastCalledWith('#101820');
    H.seeThrough = true;
    tabs.broadcastTheme();
    expect(viewOf(chat).setBackgroundColor).toHaveBeenLastCalledWith('#00000000');
    expect(viewOf(page).setBackgroundColor).toHaveBeenLastCalledWith('#101820');
  });

  it('refuses a page of another panel kind, and loads no HTML a core produced', () => {
    const tabs = views();
    const chat = open(tabs);
    const page = tabs.create({ options: pageOptions(chat) });
    expect(() => chat.showPage({ kind: 'browser', toolbar: true })).toThrow('cannot show');
    expect(() => page.showPage({ kind: 'chat' })).toThrow('cannot show');
    expect(() => chat.showPage({ kind: 'script' } as never)).toThrow('cannot show');
    expect(() => chat.setHtml()).toThrow('showPage');
    expect(tabs.htmlFor(chat.panelId)).toBeUndefined();
  });

  it('keeps a remote chat out of panels.json and closes it as a detach while its authority is retained', () => {
    const tabs = views();
    const remote = tabs.create({ options: CHAT, restore: { panelId: 'remote-1', state: { sessionId: 's', panelToken: '6f1c2a9e-0d4b-4c1e-9a1f-1b2c3d4e5f60' } }, authority: 'loopback' });
    expect(states.get('remote-1')).toBeUndefined();
    expect(remote.panelToken).toBe('6f1c2a9e-0d4b-4c1e-9a1f-1b2c3d4e5f60');
    expect(remote.closeReason).toBe('user');
    tabs.retainAuthorityOnClose('loopback', true);
    expect(remote.closeReason).toBe('detach');
    expect(() => tabs.create({ options: CHAT, authority: 'loopback' })).toThrow('closing');
    expect(tabs.create({ options: CHAT }).closeReason).toBe('user');
  });
});

describe('PanelViews chats', () => {
  it('creates a chat hidden and unselected, and selects and focuses it only when shown', () => {
    const tabs = views();
    const first = open(tabs);
    const created = tabs.create({ options: CHAT, restore: { panelId: 'saved', state: { sessionId: 's' } } });
    created.showPage({ kind: 'chat' });
    expect(tabs.selected()).toBe(first);
    expect(created.visible).toBe(false);
    expect(contentsOf(created).focus).not.toHaveBeenCalled();
    expect(tabs.chats()).toEqual([first, created]);
    tabs.show(created.panelId, { focus: true });
    expect(tabs.selected()).toBe(created);
    expect(created.visible).toBe(true);
    expect(first.visible).toBe(false);
    expect(contentsOf(created).focus).toHaveBeenCalled();
    expect(pageEvents).toEqual([`selected:${first.panelId}`, 'selected:saved']);
  });

  // A renderer drops focus it is given before its page commits, and a chat never takes focus when it navigates.
  it('focuses a chat shown before its page committed once it commits, unless focus went elsewhere first', () => {
    const tabs = views();
    const first = open(tabs);
    first.showPage({ kind: 'chat' });
    const created = tabs.create({ options: CHAT });
    tabs.show(created.panelId, { focus: true });
    expect(contentsOf(created).focus).not.toHaveBeenCalled();
    created.showPage({ kind: 'chat' });
    expect(contentsOf(created).focus).toHaveBeenCalledTimes(1);

    const unfocused = tabs.create({ options: CHAT });
    tabs.show(unfocused.panelId, { focus: true });
    tabs.focused(contentsOf(first));
    unfocused.showPage({ kind: 'chat' });
    expect(contentsOf(unfocused).focus).not.toHaveBeenCalled();

    const replaced = tabs.create({ options: CHAT });
    tabs.show(replaced.panelId, { focus: true });
    tabs.show(first.panelId, { focus: true });
    replaced.showPage({ kind: 'chat' });
    expect(contentsOf(replaced).focus).not.toHaveBeenCalled();
    expect(tabs.selected()).toBe(first);
  });

  // A selection can land after an overlay popup opened over it, as a drag's opened chat under the group editor its drop opens.
  it("leaves focus with an overlay popup open when a selection's chat is shown or commits, but not a focus main gives", () => {
    const tabs = views();
    const loaded = open(tabs);
    loaded.showPage({ kind: 'chat' });
    const other = tabs.create({ options: CHAT });
    other.showPage({ kind: 'chat' });
    contentsOf(loaded).focus.mockClear();
    popupOpen = true;
    tabs.show(other.panelId, { focus: true });
    expect(contentsOf(other).focus).not.toHaveBeenCalled();

    const shownUnder = tabs.create({ options: CHAT });
    tabs.show(shownUnder.panelId, { focus: true });
    shownUnder.showPage({ kind: 'chat' });
    expect(contentsOf(shownUnder).focus).not.toHaveBeenCalled();

    popupOpen = false;
    const openedOver = tabs.create({ options: CHAT });
    tabs.show(openedOver.panelId, { focus: true });
    popupOpen = true;
    openedOver.showPage({ kind: 'chat' });
    expect(contentsOf(openedOver).focus).not.toHaveBeenCalled();

    tabs.focusChat();
    expect(contentsOf(openedOver).focus).toHaveBeenCalledTimes(1);
    const added = tabs.create({ options: CHAT });
    tabs.show(added.panelId, { focus: false });
    tabs.focusChat();
    added.showPage({ kind: 'chat' });
    expect(contentsOf(added).focus).toHaveBeenCalledTimes(1);
  });

  // Electron focuses the window's own page as the window activates, before it reports the window's 'focus'.
  it('keeps a chat\'s focus on commit through the window activating, but not through the window\'s own page taking focus later', () => {
    const tabs = views();
    const activating = tabs.create({ options: CHAT });
    tabs.show(activating.panelId, { focus: true });
    tabs.focused(window.webContents as never);
    window.emit('focus');
    activating.showPage({ kind: 'chat' });
    expect(contentsOf(activating).focus).toHaveBeenCalledTimes(1);

    const left = tabs.create({ options: CHAT });
    tabs.show(left.panelId, { focus: true });
    tabs.focused(window.webContents as never);
    left.showPage({ kind: 'chat' });
    expect(contentsOf(left).focus).not.toHaveBeenCalled();

    window.emit('blur');
    const reactivating = tabs.create({ options: CHAT });
    tabs.show(reactivating.panelId, { focus: true });
    tabs.focused(window.webContents as never);
    window.emit('focus');
    reactivating.showPage({ kind: 'chat' });
    expect(contentsOf(reactivating).focus).toHaveBeenCalledTimes(1);
  });

  // X11 activates a window only after the focus that asked for it, and the activation focuses the window's own page.
  it('holds a chat\'s focus on commit while the window is unfocused, until the window is focused', () => {
    const tabs = views();
    window.isFocused = () => false;
    const chat = tabs.create({ options: CHAT });
    tabs.show(chat.panelId, { focus: true });
    chat.showPage({ kind: 'chat' });
    expect(contentsOf(chat).focus).not.toHaveBeenCalled();

    window.isFocused = () => true;
    tabs.focused(window.webContents as never);
    window.emit('focus');
    expect(contentsOf(chat).focus).toHaveBeenCalledTimes(1);
  });

  // The window's activation focuses the window's own page, so only the user's input or main's own focus drops a launch's.
  it('focuses a chat a launch shows once, when its page is ready in a focused window, whatever focus did meanwhile', () => {
    const tabs = views();
    const other = open(tabs);
    const chat = tabs.create({ options: CHAT });
    tabs.show(chat.panelId, { focus: 'whenReady' });
    tabs.focused(contentsOf(other));
    expect(contentsOf(chat).focus).not.toHaveBeenCalled();
    chat.showPage({ kind: 'chat' });
    expect(contentsOf(chat).focus).toHaveBeenCalledTimes(1);

    window.emit('focus');
    contentsOf(chat).emit('dom-ready');
    expect(contentsOf(chat).focus).toHaveBeenCalledTimes(1);
  });

  it("holds a launch's focus until the window is focused", () => {
    const tabs = views();
    window.isFocused = () => false;
    const chat = tabs.create({ options: CHAT });
    tabs.show(chat.panelId, { focus: 'whenReady' });
    chat.showPage({ kind: 'chat' });
    expect(contentsOf(chat).focus).not.toHaveBeenCalled();

    window.isFocused = () => true;
    window.emit('focus');
    expect(contentsOf(chat).focus).toHaveBeenCalledTimes(1);
  });

  // webContents.focus() activates, and so restores, its window on Linux.
  it("holds a launch's focus while the window is minimized, until it is restored and focused", () => {
    const tabs = views();
    window.isMinimized = () => true;
    const chat = tabs.create({ options: CHAT });
    tabs.show(chat.panelId, { focus: 'whenReady' });
    chat.showPage({ kind: 'chat' });
    window.emit('focus');
    expect(contentsOf(chat).focus).not.toHaveBeenCalled();

    window.isMinimized = () => false;
    window.emit('restore');
    expect(contentsOf(chat).focus).toHaveBeenCalledTimes(1);
  });

  it("drops a launch's focus on the user's first key or click, before the page is ready or the window focused", () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT });
    tabs.show(chat.panelId, { focus: 'whenReady' });
    tabs.userInput();
    chat.showPage({ kind: 'chat' });
    expect(contentsOf(chat).focus).not.toHaveBeenCalled();

    window.isFocused = () => false;
    const reopened = tabs.create({ options: CHAT });
    tabs.show(reopened.panelId, { focus: 'whenReady' });
    reopened.showPage({ kind: 'chat' });
    tabs.userInput();
    window.isFocused = () => true;
    window.emit('focus');
    expect(contentsOf(reopened).focus).not.toHaveBeenCalled();
  });

  it("drops a launch's focus for another selection, a popup holding focus, or a focus main gives, which takes focus once", () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT });
    tabs.show(chat.panelId, { focus: 'whenReady' });
    const other = tabs.create({ options: CHAT });
    tabs.show(other.panelId, { focus: false });
    tabs.show(chat.panelId, { focus: false });
    chat.showPage({ kind: 'chat' });
    expect(contentsOf(chat).focus).not.toHaveBeenCalled();

    popupOpen = true;
    tabs.show(other.panelId, { focus: 'whenReady' });
    other.showPage({ kind: 'chat' });
    popupOpen = false;
    window.emit('focus');
    expect(contentsOf(other).focus).not.toHaveBeenCalled();

    const asked = tabs.create({ options: CHAT });
    tabs.show(asked.panelId, { focus: 'whenReady' });
    tabs.focusChat();
    asked.showPage({ kind: 'chat' });
    window.emit('focus');
    expect(contentsOf(asked).focus).toHaveBeenCalledTimes(1);
  });

  it('places the selected chat on the chat slot the shell reports, and hides it under the focus overlay or in an empty slot', () => {
    const tabs = views(1200);
    const chat = open(tabs);
    tabs.setContentBounds({ x: 264, y: 40, width: 936, height: 760 });
    expect(viewOf(chat).bounds).toEqual({ x: 264, y: 40, width: 936, height: 760 });
    tabs.setFocusOverlay(true);
    expect(chat.visible).toBe(false);
    tabs.setFocusOverlay(false);
    expect(chat.visible).toBe(true);
    tabs.setContentBounds({ x: 264, y: 40, width: 0, height: 760 });
    expect(chat.visible).toBe(false);
  });

  it('hides the selected chat once main withholds it, and shows it again once main no longer does', () => {
    const tabs = views(1200);
    const chat = open(tabs);
    tabs.setContentBounds({ x: 264, y: 40, width: 936, height: 760 });
    withheld.add(chat);
    tabs.withholdingChanged();
    expect(chat.visible).toBe(false);
    withheld.delete(chat);
    tabs.withholdingChanged();
    expect(chat.visible).toBe(true);
    expect(viewOf(chat).bounds).toEqual({ x: 264, y: 40, width: 936, height: 760 });
  });

  it('judges a chat as it is shown, so a withheld one never appears', () => {
    const tabs = views();
    const first = open(tabs);
    const kept = tabs.create({ options: CHAT });
    withheld.add(kept);
    tabs.show(kept.panelId, { focus: false });
    expect(tabs.selected()).toBe(kept);
    expect(kept.visible).toBe(false);
    expect(first.visible).toBe(false);
  });

  // A hidden view keeps keyboard focus, so keys would reach the hidden composer.
  it('moves focus from a withheld chat to the window page, and gives the window page the focus a withheld chat is asked to take', () => {
    const tabs = views();
    const chat = open(tabs);
    chat.showPage({ kind: 'chat' });
    expect(contentsOf(chat).focused).toBe(true);
    withheld.add(chat);
    tabs.withholdingChanged();
    expect(window.webContents.focus).toHaveBeenCalledTimes(1);

    contentsOf(chat).focused = false;
    tabs.focusChat();
    expect(window.webContents.focus).toHaveBeenCalledTimes(2);
    const launched = tabs.create({ options: CHAT });
    withheld.add(launched);
    tabs.show(launched.panelId, { focus: 'whenReady' });
    launched.showPage({ kind: 'chat' });
    window.emit('focus');
    expect(contentsOf(launched).focus).not.toHaveBeenCalled();
    expect(contentsOf(chat).focus).toHaveBeenCalledTimes(1);
  });

  it('asks the owner to restack the overlay after every view it adds', () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT, restore: { panelId: 'chat', state: null } });
    expect(restacks).toBe(1);
    tabs.show(chat.panelId, { focus: false });
    tabs.create({ options: pageOptions(chat) });
    expect(restacks).toBe(2);
  });

  it('hands a chat core reveals to the owner, which selects it', () => {
    const tabs = views();
    const first = open(tabs);
    const second = open(tabs);
    first.reveal();
    expect(revealed).toEqual([first]);
    expect(tabs.selected()).toBe(second);
  });
});

describe('a switch between chats over a chat wallpaper', () => {
  const SLOT = { x: 264, y: 40, width: 936, height: 760 };
  // the slot's size with only its top-left pixel inside the 1200 x 800 window
  const PARKED = { x: 1199, y: 799, width: 936, height: 760 };
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  // The chat's page is loaded, and renders its first frames only when the test says so.
  function painting(chat: DesktopPanel): () => void {
    let paint: () => void = () => undefined;
    contentsOf(chat).mainFrame.url = 'app://damocles/panel/loaded/index.html';
    contentsOf(chat).executeJavaScriptInIsolatedWorld.mockImplementation(() => new Promise<void>((resolve) => { paint = resolve; }));
    return () => paint();
  }

  function shownOverWallpaper(): { tabs: PanelViews; first: DesktopPanel } {
    const tabs = views(1200);
    const first = open(tabs);
    tabs.setContentBounds(SLOT);
    H.seeThrough = true;
    return { tabs, first };
  }

  it('shows the new chat parked while the previous one keeps the slot, and swaps them once the new one has painted', async () => {
    const { tabs, first } = shownOverWallpaper();
    const second = tabs.create({ options: CHAT });
    const paint = painting(second);
    tabs.show(second.panelId, { focus: false });
    expect(tabs.selected()).toBe(second);
    expect(second.visible).toBe(true);
    expect(viewOf(second).bounds).toEqual(PARKED);
    expect(first.visible).toBe(true);
    expect(viewOf(first).bounds).toEqual(SLOT);
    expect(tabs.leaving(first)).toBe(true);
    expect(tabs.leaving(second)).toBe(false);
    expect(tabs.inSlot()).toBe(first);
    // the slot stays the previous chat's while the new one is parked
    tabs.setContentBounds(SLOT);
    expect(viewOf(second).bounds).toEqual(PARKED);

    paint();
    await settle();
    expect(first.visible).toBe(false);
    expect(second.visible).toBe(true);
    expect(viewOf(second).bounds).toEqual(SLOT);
    expect(tabs.leaving(first)).toBe(false);
    expect(tabs.inSlot()).toBe(second);
  });

  it('asks a page that is still loading for its frames only once it has loaded: two animation frames, in a world of main\'s own', async () => {
    const { tabs, first } = shownOverWallpaper();
    const second = tabs.create({ options: CHAT });
    const paint = painting(second);
    contentsOf(second).loading = true;
    tabs.show(second.panelId, { focus: false });
    await settle();
    expect(contentsOf(second).executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
    expect(viewOf(second).bounds).toEqual(PARKED);
    expect(viewOf(first).bounds).toEqual(SLOT);
    expect(first.visible).toBe(true);

    contentsOf(second).loading = false;
    contentsOf(second).emit('did-finish-load');
    await settle();
    expect(contentsOf(second).executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(1);
    const [world, scripts] = contentsOf(second).executeJavaScriptInIsolatedWorld.mock.calls[0] as unknown as [number, { code: string }[]];
    // 0 is the page's own world and 999 the preload's; main waits in neither
    expect(world).toBeGreaterThanOrEqual(1000);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.code.match(/requestAnimationFrame\(/g)).toHaveLength(2);
    // asked for, not rendered yet: nothing has swapped
    expect(viewOf(second).bounds).toEqual(PARKED);
    expect(first.visible).toBe(true);

    paint();
    await settle();
    expect(first.visible).toBe(false);
    expect(viewOf(second).bounds).toEqual(SLOT);
    expect(tabs.inSlot()).toBe(second);
  });

  it('leaves the slot to the first chat when a newer switch supersedes a parked one, whose own swap never runs', async () => {
    const { tabs, first } = shownOverWallpaper();
    const second = tabs.create({ options: CHAT });
    const third = tabs.create({ options: CHAT });
    const paintSecond = painting(second);
    const paintThird = painting(third);
    tabs.show(second.panelId, { focus: false });
    tabs.show(third.panelId, { focus: false });
    expect(tabs.inSlot()).toBe(first);
    expect(viewOf(third).bounds).toEqual(PARKED);

    paintSecond();
    await settle();
    expect(first.visible).toBe(true);
    expect(viewOf(first).bounds).toEqual(SLOT);
    expect(viewOf(second).bounds).toEqual(PARKED);

    paintThird();
    await settle();
    expect(first.visible).toBe(false);
    expect(second.visible).toBe(false);
    expect(third.visible).toBe(true);
    expect(viewOf(third).bounds).toEqual(SLOT);
    expect(tabs.inSlot()).toBe(third);
  });

  it('ends the switch when the parked chat closes: the previous chat leaves the screen and the next selection is laid out', async () => {
    const { tabs, first } = shownOverWallpaper();
    const second = tabs.create({ options: CHAT });
    const paint = painting(second);
    tabs.show(second.panelId, { focus: false });
    second.close();
    expect(tabs.selected()).toBeUndefined();
    expect(first.visible).toBe(false);
    expect(tabs.leaving(first)).toBe(false);
    expect(tabs.inSlot()).toBeUndefined();
    paint();
    await settle();
    expect(first.visible).toBe(false);

    tabs.show(first.panelId, { focus: false });
    expect(first.visible).toBe(true);
    expect(viewOf(first).bounds).toEqual(SLOT);
    expect(tabs.inSlot()).toBe(first);
  });

  it('names no chat in the slot once the chat that kept it closes during the switch', async () => {
    const { tabs, first } = shownOverWallpaper();
    const second = tabs.create({ options: CHAT });
    const paint = painting(second);
    tabs.show(second.panelId, { focus: false });
    first.close();
    expect(tabs.inSlot()).toBeUndefined();
    paint();
    await settle();
    expect(viewOf(second).bounds).toEqual(SLOT);
    expect(tabs.inSlot()).toBe(second);
  });

  it('switches at once under the focus overlay and to a withheld chat, which show no view to wait for', () => {
    const { tabs, first } = shownOverWallpaper();
    const second = tabs.create({ options: CHAT });
    tabs.setFocusOverlay(true);
    tabs.setFocusOverlay(false);
    withheld.add(second);
    tabs.show(second.panelId, { focus: false });
    expect(first.visible).toBe(false);
    expect(second.visible).toBe(false);
    expect(tabs.leaving(first)).toBe(false);
    expect(contentsOf(second).executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();

    withheld.delete(second);
    tabs.withholdingChanged();
    tabs.setFocusOverlay(true);
    const third = tabs.create({ options: CHAT });
    tabs.show(third.panelId, { focus: false });
    expect(second.visible).toBe(false);
    expect(third.visible).toBe(false);
    expect(contentsOf(third).executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
  });

  it('waits once for a chat that is still loading, however often it is switched to meanwhile', () => {
    const { tabs, first } = shownOverWallpaper();
    const second = tabs.create({ options: CHAT });
    contentsOf(second).loading = true;
    const before = contentsOf(second).listenerCount('did-finish-load');
    for (let round = 0; round < 3; round++) {
      tabs.show(second.panelId, { focus: false });
      tabs.show(first.panelId, { focus: false });
    }
    expect(contentsOf(second).listenerCount('did-finish-load')).toBe(before + 1);
  });
});

describe('panel IPC', () => {
  it('carries no panel id to the renderer and listens only on the view\'s own webContents.ipc', async () => {
    const tabs = views();
    const panel = open(tabs);
    expect(H.webContentsOptions.every((options) => !Object.hasOwn(options as object, 'additionalArguments'))).toBe(true);
    panel.showPage({ kind: 'chat' });
    await Promise.resolve();
    const contents = contentsOf(panel);
    const received = vi.fn();
    panel.onMessage(received);

    contents.ipc.emit(PANEL_CHANNELS.post, { sender: contents, senderFrame: contents.mainFrame }, { type: 'ready' });
    expect(received).toHaveBeenCalledWith({ type: 'ready' });

    const other = contentsOf(tabs.create({ options: CHAT }));
    contents.ipc.emit(PANEL_CHANNELS.post, { sender: other, senderFrame: contents.mainFrame }, { type: 'injected' });
    contents.ipc.emit(PANEL_CHANNELS.post, { sender: contents, senderFrame: { url: contents.mainFrame.url, parent: {} } }, { type: 'from a subframe' });
    const init = { sender: contents, senderFrame: { url: 'app://damocles/panel/other/index.html', parent: null }, returnValue: undefined as unknown };
    contents.ipc.emit(PANEL_CHANNELS.init, init);
    expect(received).toHaveBeenCalledTimes(1);
    expect(init.returnValue).toBeNull();
    expect(lines.filter((line) => line.includes(`panel ${panel.panelId}: rejected ${PANEL_CHANNELS.post}`))).toHaveLength(2);

    panel.close();
    expect(contents.ipc.listenerCount(PANEL_CHANNELS.post)).toBe(0);
  });

  it("opens a link clicked in a remote chat's page in main, never through its core, and leaves a local chat's to its core", () => {
    const tabs = views();
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const local = tabs.create({ options: CHAT });
    const toCore: Array<[string, unknown]> = [];
    remote.onMessage((message) => toCore.push(['remote', message]));
    local.onMessage((message) => toCore.push(['local', message]));
    const post = (panel: DesktopPanel, payload: unknown): void => {
      const contents = contentsOf(panel);
      contents.ipc.emit(PANEL_CHANNELS.post, { sender: contents, senderFrame: { url: panel.pageUrl, parent: null } }, payload);
    };
    post(remote, { type: 'openExternalUrl', url: 'http://localhost:5173/' });
    post(remote, { type: 'openExternalUrl', url: 7 });
    post(remote, { type: 'ready' });
    post(local, { type: 'openExternalUrl', url: 'https://example.test/' });
    expect(remoteLinks).toEqual(['ssh+h1 http://localhost:5173/']);
    expect(toCore).toEqual([['remote', { type: 'ready' }], ['local', { type: 'openExternalUrl', url: 'https://example.test/' }]]);
    expect(lines.filter((line) => line.includes('dropped an openExternalUrl without a URL'))).toHaveLength(1);
  });

  it("names a remote chat's authority by its page's webContents, for its window.open and navigations, and no other page's", () => {
    const tabs = views();
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const local = tabs.create({ options: CHAT });
    const page = tabs.create({ options: pageOptions(remote) });
    expect(tabs.remoteChatAuthority(remote.webContents)).toBe('ssh+h1');
    expect(tabs.remoteChatAuthority(local.webContents)).toBeUndefined();
    expect(tabs.remoteChatAuthority(page.webContents)).toBeUndefined();
    const contents = remote.webContents;
    remote.close();
    expect(tabs.remoteChatAuthority(contents)).toBeUndefined();
  });

  it("takes a held message's Cancel or Discard only from a remote chat's own page, well formed", () => {
    const tabs = views();
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const local = tabs.create({ options: CHAT });
    const send = (panel: DesktopPanel, payload: unknown): void => {
      const contents = contentsOf(panel);
      contents.ipc.emit(PANEL_CHANNELS.queueAction, { sender: contents, senderFrame: { url: panel.pageUrl, parent: null } }, payload);
    };
    send(remote, { action: 'cancel', id: 'q1' });
    send(remote, { action: 'discard', id: 'q2', extra: 'ignored' });
    send(remote, { action: 'send', id: 'q3' });
    send(remote, { action: 'cancel', id: 'x'.repeat(65) });
    send(remote, 'cancel');
    send(local, { action: 'cancel', id: 'q1' });
    expect(queueActions).toEqual(['ssh+h1:cancel:q1', 'ssh+h1:discard:q2']);
    expect(lines.filter((line) => line.includes('dropped a malformed queue action'))).toHaveLength(4);
  });

  it("takes a chat page's bundle import and artifact export only with exactly their fields, for that page's own chat", () => {
    const tabs = views();
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const send = (channel: string, payload: unknown): void => {
      const contents = contentsOf(remote);
      contents.ipc.emit(channel, { sender: contents, senderFrame: { url: remote.pageUrl, parent: null } }, payload);
    };
    const artifactId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard';
    send(PANEL_CHANNELS.artifactImport, {});
    send(PANEL_CHANNELS.artifactImport, { path: '/home/u/a.damocles-artifact' });
    send(PANEL_CHANNELS.artifactImport, { path: '' });
    send(PANEL_CHANNELS.artifactImport, { path: '/a', extra: 1 });
    send(PANEL_CHANNELS.artifactImport, { path: 'x'.repeat(32_768) });
    send(PANEL_CHANNELS.artifactExport, { artifactId });
    send(PANEL_CHANNELS.artifactExport, { artifactId: '../etc' });
    send(PANEL_CHANNELS.artifactExport, artifactId);
    expect(bundleCalls).toEqual(['ssh+h1:import:pick', 'ssh+h1:import:/home/u/a.damocles-artifact', `ssh+h1:export:${artifactId}`]);
    expect(lines.filter((line) => line.includes('dropped a malformed bundle import'))).toHaveLength(3);
    expect(lines.filter((line) => line.includes('dropped a malformed artifact export'))).toHaveLength(2);
  });

  it("takes a chat page's design export only as exactly a design id of the wire's shape", () => {
    const tabs = views();
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const contents = contentsOf(remote);
    const send = (payload: unknown): void => {
      contents.ipc.emit(PANEL_CHANNELS.designExport, { sender: contents, senderFrame: { url: remote.pageUrl, parent: null } }, payload);
    };
    const designId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.design';
    send({ designId });
    send({ designId: '../etc' });
    send({ designId: 'x'.repeat(129) });
    send({ designId, extra: 1 });
    send(designId);
    expect(bundleCalls).toEqual([`ssh+h1:design:${designId}`]);
    expect(lines.filter((line) => line.includes('dropped a malformed design export'))).toHaveLength(4);
  });

  it("gives a chat page its star at init and after a change, and takes its star button only as a bare toggle from a chat page", () => {
    const tabs = views();
    const local = tabs.create({ options: CHAT });
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const page = tabs.create({ options: pageOptions(local) });
    const initOf = (panel: DesktopPanel): unknown => {
      const contents = contentsOf(panel);
      const init = { sender: contents, senderFrame: { url: panel.pageUrl, parent: null }, returnValue: undefined as unknown };
      contents.ipc.emit(PANEL_CHANNELS.init, init);
      return init.returnValue;
    };
    expect(initOf(local)).toMatchObject({ star: { starred: true } });
    expect(initOf(remote)).toMatchObject({ star: null });
    expect(initOf(page)).not.toHaveProperty('star');
    local.sendStar({ starred: false });
    expect(contentsOf(local).send).toHaveBeenCalledWith(PANEL_CHANNELS.star, { starred: false });
    const toggle = (panel: DesktopPanel, ...payload: unknown[]): void => {
      const contents = contentsOf(panel);
      contents.ipc.emit(PANEL_CHANNELS.toggleStar, { sender: contents, senderFrame: { url: panel.pageUrl, parent: null } }, ...payload);
    };
    toggle(local);
    toggle(local, { starred: true });
    toggle(page);
    expect(bundleCalls).toEqual(['local:toggleStar']);
    expect(lines.filter((line) => line.includes('dropped a malformed star toggle'))).toHaveLength(2);
  });

  it("takes a chat page's draft parts and reads only from its own main frame, never from a browser page, and relays none to core", async () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT });
    const page = tabs.create({ options: pageOptions(chat) });
    const relayed: unknown[] = [];
    chat.onMessage((message) => relayed.push(message));
    const post = (panel: DesktopPanel, payload: unknown, frame: { url: string; parent: unknown } = { url: panel.pageUrl, parent: null }): void => {
      const contents = contentsOf(panel);
      contents.ipc.emit(PANEL_CHANNELS.draft, { sender: contents, senderFrame: frame }, payload);
    };
    const part = { kind: 'text', sessionId: null, text: 'half a thought' };
    post(chat, part);
    post(chat, part, { url: chat.pageUrl, parent: {} });
    post(chat, part, { url: 'https://example.com/', parent: null });
    post(page, part);
    expect(bundleCalls).toEqual([`local:draft:${JSON.stringify(part)}`]);
    expect(relayed).toEqual([]);
    expect(lines.filter((line) => line.includes('dropped a draft'))).toHaveLength(1);
    const read = (panel: DesktopPanel, payload: unknown, frame: { url: string; parent: unknown } = { url: panel.pageUrl, parent: null }): Promise<unknown> => {
      const contents = contentsOf(panel);
      return contents.ipc.handlers.get(PANEL_CHANNELS.readDraft)!({ sender: contents, senderFrame: frame }, payload) as Promise<unknown>;
    };
    expect(await read(chat, { sessionId: null })).toEqual({ text: 'kept', images: [], elements: [] });
    // a closing page's read at mount gets an answer rather than Electron's missing-handler error
    const closing = tabs.create({ options: CHAT });
    closing.close();
    expect(await read(closing, { sessionId: null })).toBeNull();
    await expect(read(chat, { sessionId: null }, { url: chat.pageUrl, parent: {} })).rejects.toThrow('Rejected sender');
    await expect(read(page, { sessionId: null })).rejects.toThrow();
    await expect(read(chat, 'not an object')).rejects.toThrow();
    expect(bundleCalls.filter((call) => call.includes('readDraft'))).toEqual(['local:readDraft:null']);
    chat.sendDraftStatus({ tooLarge: true });
    expect(contentsOf(chat).send).toHaveBeenCalledWith(PANEL_CHANNELS.draftStatus, { tooLarge: true });
  });

  it("reports a chat page's draft part past the message bound by its kind, so the page hears it too large", () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT });
    const contents = contentsOf(chat);
    const post = (payload: unknown): void => {
      contents.ipc.emit(PANEL_CHANNELS.draft, { sender: contents, senderFrame: { url: chat.pageUrl, parent: null } }, payload);
    };
    post({ kind: 'text', sessionId: null, text: 'x'.repeat(MAX_MESSAGE_JSON_CHARS) });
    post({ kind: 'audio', sessionId: null, text: 'x'.repeat(MAX_MESSAGE_JSON_CHARS) });
    expect(bundleCalls).toEqual(['local:draftTooLarge:text']);
    expect(lines.filter((line) => line.includes('dropped a draft'))).toHaveLength(1);
  });

  it("takes a page's theme acknowledgement as a non-negative safe integer from its own frame, and says when its document goes", () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT });
    const contents = contentsOf(chat);
    const ack = (payload: unknown, sender: unknown = contents): void => {
      contents.ipc.emit(PANEL_CHANNELS.themeApplied, { sender, senderFrame: { url: chat.pageUrl, parent: null } }, payload);
    };
    ack(2, contentsOf(tabs.create({ options: CHAT })));
    for (const malformed of [-1, 2.5, '2', Number.MAX_SAFE_INTEGER + 1, null]) ack(malformed);
    expect(themeAcks).toEqual([]);
    expect(lines.filter((line) => line.includes('dropped a malformed theme acknowledgement'))).toHaveLength(5);
    ack(0);
    ack(2);
    contents.emit('did-start-navigation', { url: chat.pageUrl, isMainFrame: false, isSameDocument: false });
    contents.emit('did-start-navigation', { url: `${chat.pageUrl}#x`, isMainFrame: true, isSameDocument: true });
    contents.emit('did-start-navigation', { url: chat.pageUrl, isMainFrame: true, isSameDocument: false });
    contents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(themeAcks).toEqual([`${chat.panelId}:0`, `${chat.panelId}:2`, `${chat.panelId}:gone`, `${chat.panelId}:gone`]);
  });

  it("follows a chat page's modal layers from its own reports, each change once, and drops them when the page navigates, fails to load or goes away", () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT });
    const page = tabs.create({ options: pageOptions(chat) });
    const send = (panel: DesktopPanel, payload: unknown): void => {
      const contents = contentsOf(panel);
      contents.ipc.emit(PANEL_CHANNELS.modal, { sender: contents, senderFrame: { url: panel.pageUrl, parent: null } }, payload);
    };
    const malformed = [
      true, 'yes', null, { open: 'yes', scrims: 1 }, { open: true }, { open: true, scrims: '1' }, { open: true, scrims: Number.NaN }, { open: true, scrims: Number.POSITIVE_INFINITY },
      { open: true, scrims: -1 }, { open: true, scrims: 1.5 }, { open: true, scrims: MAX_MODAL_SCRIMS + 1 }, { open: false, scrims: 1 },
    ];
    send(chat, { open: true, scrims: 1 });
    send(chat, { open: true, scrims: 1 });
    for (const payload of malformed) send(chat, payload);
    send(page, { open: true, scrims: 1 });
    expect(chat.modalLayers).toEqual({ open: true, scrims: 1 });
    expect(page.modalLayers).toEqual(NO_MODAL_LAYERS);
    expect(lines.filter((line) => line.includes('dropped a malformed modal report'))).toHaveLength(malformed.length + 1);
    send(chat, { open: true, scrims: 2 });
    send(chat, { open: true, scrims: 0 });
    send(chat, { open: false, scrims: 0 });
    send(chat, { open: true, scrims: MAX_MODAL_SCRIMS });
    contentsOf(chat).emit('did-navigate');
    send(chat, { open: true, scrims: 1 });
    // an aborted load is replaced by another that loads, and a subframe's failure leaves the page; neither drops the layers
    contentsOf(chat).emit('did-fail-load', {}, -3, 'ERR_ABORTED', chat.pageUrl, true);
    contentsOf(chat).emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://a.example/', false);
    contentsOf(chat).emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', chat.pageUrl, true);
    send(chat, { open: true, scrims: 1 });
    contentsOf(chat).emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    const id = chat.panelId;
    expect(modalChanges).toEqual([
      `${id}:true:1`, `${id}:true:2`, `${id}:true:0`, `${id}:false:0`, `${id}:true:${MAX_MODAL_SCRIMS}`, `${id}:false:0`, `${id}:true:1`, `${id}:false:0`, `${id}:true:1`, `${id}:false:0`,
    ]);
  });

  // a remote chat's picker names the host an endpoint lives on as this computer does, never as the remote core does
  it("gives every chat page the saved hosts' names at init and after each change", () => {
    const tabs = views();
    const local = tabs.create({ options: CHAT });
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const initOf = (panel: DesktopPanel): unknown => {
      const contents = contentsOf(panel);
      const init = { sender: contents, senderFrame: { url: panel.pageUrl, parent: null }, returnValue: undefined as unknown };
      contents.ipc.emit(PANEL_CHANNELS.init, init);
      return init.returnValue;
    };
    expect(initOf(local)).toMatchObject({ hostNames: {} });
    expect(initOf(remote)).toMatchObject({ hostNames: {} });
    const renamed = { h1: { name: 'billing-prod', color: 'danger' as const } };
    tabs.broadcastHostNames(renamed);
    expect(contentsOf(local).send).toHaveBeenCalledWith(PANEL_CHANNELS.hostNames, renamed);
    expect(contentsOf(remote).send).toHaveBeenCalledWith(PANEL_CHANNELS.hostNames, renamed);
  });

  it('gives a remote chat page its connection at init and keeps from it the core messages main takes', () => {
    const tabs = views();
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const contents = contentsOf(remote);
    const init = { sender: contents, senderFrame: { url: remote.pageUrl, parent: null }, returnValue: undefined as unknown };
    contents.ipc.emit(PANEL_CHANNELS.init, init);
    expect(init.returnValue).toMatchObject({ connection: { state: { phase: 'offline' }, queued: [] } });
    remote.postJson('promptReturned', '{"type":"promptReturned"}');
    remote.postJson('userMessage', '{"type":"userMessage"}');
    expect(contents.send).toHaveBeenCalledWith(PANEL_CHANNELS.message, '{"type":"userMessage"}');
    expect(contents.send).not.toHaveBeenCalledWith(PANEL_CHANNELS.message, '{"type":"promptReturned"}');
    // main's own text of a message reaches the page, never the core's
    remote.postJson('requestThemeChange', '{"type":"requestThemeChange","themeName":"from the remote core"}');
    expect(contents.send).toHaveBeenCalledWith(PANEL_CHANNELS.message, '{"type":"requestThemeChange","rebuilt":true}');
    expect(contents.send).not.toHaveBeenCalledWith(PANEL_CHANNELS.message, expect.stringContaining('from the remote core'));
    const local = tabs.create({ options: CHAT });
    local.postJson('requestThemeChange', '{"type":"requestThemeChange","themeName":"own core"}');
    expect(contentsOf(local).send).toHaveBeenCalledWith(PANEL_CHANNELS.message, '{"type":"requestThemeChange","themeName":"own core"}');
  });

  it("takes a host action only from a remote chat's own page, and only Reconnect, Sign in, Show log, Edit host or an update banner's switch; Check for updates from any chat", () => {
    const tabs = views();
    const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
    const local = tabs.create({ options: CHAT });
    const send = (panel: DesktopPanel, action: unknown): void => {
      const contents = contentsOf(panel);
      contents.ipc.emit(PANEL_CHANNELS.hostAction, { sender: contents, senderFrame: { url: panel.pageUrl, parent: null } }, action);
    };
    send(remote, 'reconnect');
    send(remote, 'signIn');
    send(remote, 'showLog');
    send(remote, 'editHost');
    send(remote, 'switchWhenIdle');
    send(remote, 'switchNow');
    send(remote, 'disconnect');
    send(local, 'reconnect');
    // the app's own updater, which a local chat's picker offers for an endpoint host too new for this app
    send(local, 'checkForUpdates');
    expect(hostActions).toEqual(['ssh+h1:reconnect', 'ssh+h1:signIn', 'ssh+h1:showLog', 'ssh+h1:editHost', 'ssh+h1:switchWhenIdle', 'ssh+h1:switchNow', 'local:checkForUpdates']);
    expect(lines.filter((line) => line.includes('dropped a host action'))).toHaveLength(2);
  });

  describe('Connect a host', () => {
    const ask = (panel: DesktopPanel, payload: unknown): Promise<unknown> => {
      const handler = contentsOf(panel).ipc.handlers.get(PANEL_CHANNELS.connectHost)!;
      return Promise.resolve().then(() => handler({ sender: contentsOf(panel), senderFrame: { url: panel.pageUrl, parent: null } }, payload));
    };
    const click = (panel: DesktopPanel): void => {
      contentsOf(panel).emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', modifiers: [] });
    };

    it('connects a saved host for a shown local or remote chat page after a click, refusing a malformed or unknown id and a page that is not a chat', async () => {
      const tabs = views();
      const remote = tabs.create({ options: CHAT, authority: 'ssh+h2' });
      const local = tabs.create({ options: CHAT });
      const page = tabs.create({ options: pageOptions(local) });
      tabs.show(local.panelId, { focus: true });
      click(local);
      // the page hears how the attempt main started ended
      await expect(ask(local, { hostId: 'h1' })).resolves.toEqual(CONNECT_OUTCOME);
      tabs.show(remote.panelId, { focus: true });
      click(remote);
      await expect(ask(remote, { hostId: 'h1' })).resolves.toEqual(CONNECT_OUTCOME);
      tabs.show(local.panelId, { focus: true });
      for (const payload of [{ hostId: 'a b' }, { hostId: 'x'.repeat(65) }, { hostId: 'h1', extra: 1 }, 'h1']) {
        click(local);
        await expect(ask(local, payload)).rejects.toThrow('may not ask to connect');
      }
      click(local);
      await expect(ask(local, { hostId: 'h9' })).rejects.toThrow('No saved host h9');
      click(page);
      await expect(ask(page, { hostId: 'h1' })).rejects.toThrow('may not ask to connect');
      expect(connectedHosts).toEqual(['h1', 'h1']);
    });

    it('refuses without a gesture, a second ask on one gesture, after the page lost focus, in a hidden chat and while a popup is open', async () => {
      const tabs = views();
      const local = tabs.create({ options: CHAT });
      const other = tabs.create({ options: CHAT });
      tabs.show(local.panelId, { focus: true });
      await expect(ask(local, { hostId: 'h1' })).rejects.toThrow('Only a click or key in the shown chat');
      contentsOf(local).emit('before-input-event', {}, { type: 'keyDown', code: 'Enter', shift: false, control: false, alt: false, meta: false, isComposing: false });
      await expect(ask(local, { hostId: 'h1' })).resolves.toEqual(CONNECT_OUTCOME);
      await expect(ask(local, { hostId: 'h1' })).rejects.toThrow('Only a click or key in the shown chat');
      click(local);
      contentsOf(local).emit('blur');
      await expect(ask(local, { hostId: 'h1' })).rejects.toThrow('Only a click or key in the shown chat');
      click(other);
      await expect(ask(other, { hostId: 'h1' })).rejects.toThrow('Only a click or key in the shown chat');
      popupOpen = true;
      click(local);
      await expect(ask(local, { hostId: 'h1' })).rejects.toThrow('Only a click or key in the shown chat');
      expect(connectedHosts).toEqual(['h1']);
    });
  });

  describe('a forge card row', () => {
    const target = { serverId: 'gitlab.com', repoPath: 'grp/app', page: 'mergeRequest', id: 45 };
    const ask = (panel: DesktopPanel, payload: unknown): Promise<unknown> => {
      const handler = contentsOf(panel).ipc.handlers.get(PANEL_CHANNELS.openForgePage)!;
      return Promise.resolve().then(() => handler({ sender: contentsOf(panel), senderFrame: { url: panel.pageUrl, parent: null } }, payload));
    };
    const click = (panel: DesktopPanel): void => {
      contentsOf(panel).emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', modifiers: [] });
    };
    const key = (panel: DesktopPanel): void => {
      contentsOf(panel).emit('before-input-event', {}, { type: 'keyDown', code: 'Enter', shift: false, control: false, alt: false, meta: false, isComposing: false });
    };

    it('openForgePage opens only after a click or key main observed in the shown chat', async () => {
      const tabs = views();
      const local = tabs.create({ options: CHAT });
      const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
      const page = tabs.create({ options: pageOptions(local) });
      tabs.show(local.panelId, { focus: true });
      await expect(ask(local, target)).rejects.toThrow('Only a click or key in the shown chat');
      click(local);
      await expect(ask(local, target)).resolves.toBe('opened');
      await expect(ask(local, target)).rejects.toThrow('Only a click or key in the shown chat');
      key(local);
      await expect(ask(local, { ...target, page: 'issue', id: 12 })).resolves.toBe('opened');
      click(local);
      contentsOf(local).emit('blur');
      await expect(ask(local, target)).rejects.toThrow('Only a click or key in the shown chat');
      // a hidden chat, and a popup over the shown one
      click(remote);
      await expect(ask(remote, target)).rejects.toThrow('Only a click or key in the shown chat');
      popupOpen = true;
      click(local);
      await expect(ask(local, target)).rejects.toThrow('Only a click or key in the shown chat');
      popupOpen = false;
      click(page);
      await expect(ask(page, target)).rejects.toThrow('may not open that forge page');
      // a remote chat's card opens on this computer as a local one's does
      tabs.show(remote.panelId, { focus: true });
      click(remote);
      await expect(ask(remote, target)).resolves.toBe('opened');
      expect(forgeOpens).toEqual([target, { ...target, page: 'issue', id: 12 }, target]);
    });

    it('a malformed target is refused', async () => {
      const tabs = views();
      const local = open(tabs);
      for (const payload of [{ ...target, id: 0 }, { ...target, id: '45' }, { ...target, id: 2 ** 53 }, { ...target, repoPath: 'grp/../etc' }, { ...target, repoPath: 'grp' }, { ...target, page: 'commit' }, { ...target, pipelineId: 4312 }, { ...target, page: 'job', pipelineId: 0 }, { ...target, serverId: 'https://evil.example' }, 'https://gitlab.com/grp/app/-/merge_requests/45', null]) {
        click(local);
        await expect(ask(local, payload)).rejects.toThrow('may not open that forge page');
      }
      // the refused ask took its gesture
      await expect(ask(local, target)).rejects.toThrow('Only a click or key in the shown chat');
      click(local);
      await expect(ask(local, { ...target, url: 'https://evil.example' })).resolves.toBe('opened');
      const job = { ...target, page: 'job', id: 9102, pipelineId: 4312 };
      click(local);
      await expect(ask(local, job)).resolves.toBe('opened');
      expect(forgeOpens).toEqual([target, job]);
    });

    it('a target whose server this computer lacks answers unknownServer and opens nothing', async () => {
      const tabs = views();
      const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
      tabs.show(remote.panelId, { focus: true });
      click(remote);
      await expect(ask(remote, { ...target, serverId: 'gitlab.other.example' })).resolves.toBe('unknownServer');
      expect(forgeOpens).toEqual([]);
    });
  });

  describe('Allow YOLO', () => {
    const anchor = { x: 100, y: 500, width: 40, height: 20 };
    const ask = (panel: DesktopPanel, payload: unknown, sender: unknown = contentsOf(panel)): Promise<unknown> => {
      const handler = contentsOf(panel).ipc.handlers.get(PANEL_CHANNELS.allowYolo)!;
      return Promise.resolve().then(() => handler({ sender, senderFrame: { url: panel.pageUrl, parent: null } }, payload));
    };
    const click = (panel: DesktopPanel): void => {
      contentsOf(panel).emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', modifiers: [] });
    };

    it("asks only for a remote chat's own page, after a click main observed, with its anchor in the window's DIPs", async () => {
      const tabs = views();
      const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
      const local = tabs.create({ options: CHAT });
      tabs.show(remote.panelId, { focus: true });
      viewOf(remote).bounds = { x: 300, y: 40, width: 800, height: 600 };
      contentsOf(remote).zoom = 1.25;

      click(remote);
      await expect(ask(remote, { anchor })).resolves.toBe(true);
      expect(allowYoloAsks).toEqual([{ authority: 'ssh+h1', anchor, window: { x: 425, y: 665, width: 50, height: 25 } }]);
      click(local);
      await expect(ask(local, { anchor })).rejects.toThrow('may not ask to allow YOLO');
      click(remote);
      await expect(ask(remote, { anchor, more: 1 })).rejects.toThrow('may not ask to allow YOLO');
      click(remote);
      await expect(ask(remote, { anchor }, contentsOf(local))).rejects.toThrow('Rejected sender');
      expect(allowYoloAsks).toHaveLength(1);
      expect(lines.filter((line) => line.includes(`${PANEL_CHANNELS.allowYolo} failed`))).toHaveLength(2);
    });

    it('takes an activation key as the gesture, and each gesture allows one ask', async () => {
      const tabs = views();
      const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
      tabs.show(remote.panelId, { focus: true });
      contentsOf(remote).emit('before-input-event', {}, { type: 'keyDown', code: 'Enter', shift: false, control: false, alt: false, meta: false, isComposing: false });
      await expect(ask(remote, { anchor })).resolves.toBe(true);
      await expect(ask(remote, { anchor })).rejects.toThrow('Only a click or key in the shown chat');
      expect(allowYoloAsks).toHaveLength(1);
    });

    it('refuses without a gesture, after the page lost focus, in a hidden chat and while a popup is open', async () => {
      const tabs = views();
      const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
      const other = tabs.create({ options: CHAT, authority: 'ssh+h2' });
      tabs.show(remote.panelId, { focus: true });
      await expect(ask(remote, { anchor })).rejects.toThrow('Only a click or key in the shown chat');
      click(remote);
      contentsOf(remote).emit('blur');
      await expect(ask(remote, { anchor })).rejects.toThrow('Only a click or key in the shown chat');
      click(other);
      await expect(ask(other, { anchor })).rejects.toThrow('Only a click or key in the shown chat');
      popupOpen = true;
      click(remote);
      await expect(ask(remote, { anchor })).rejects.toThrow('Only a click or key in the shown chat');
      expect(allowYoloAsks).toEqual([]);
    });

    it("refuses a browser page of a remote chat, which carries the chat's authority", async () => {
      const tabs = views();
      const chat = tabs.create({ options: CHAT, authority: 'ssh+h1' });
      tabs.show(chat.panelId, { focus: true });
      const page = tabs.create({ options: pageOptions(chat) });
      expect(page.authority).toBe('ssh+h1');
      click(page);
      await expect(ask(page, { anchor })).rejects.toThrow('may not ask to allow YOLO');
      expect(allowYoloAsks).toEqual([]);
    });

    it('removes its handler when the chat closes', () => {
      const tabs = views();
      const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
      const contents = contentsOf(remote);
      expect(contents.ipc.handlers.has(PANEL_CHANNELS.allowYolo)).toBe(true);
      remote.close();
      expect(contents.ipc.handlers.has(PANEL_CHANNELS.allowYolo)).toBe(false);
    });

    it("converts the page's CSS pixels to the overlay's at the page's and the shell's zoom", () => {
      const tabs = views();
      const remote = tabs.create({ options: CHAT, authority: 'ssh+h1' });
      viewOf(remote).bounds = { x: 300, y: 40, width: 800, height: 600 };
      contentsOf(remote).zoom = 1.5;
      // DIPs: (300 + 100 * 1.5, 40 + 200 * 1.5) = (450, 340), 60 x 30; at a shell zoom of 1.25, 4/5 of each
      expect(remote.overlayRect({ x: 100, y: 200, width: 40, height: 20 }, 1.25)).toEqual({ x: 360, y: 272, width: 48, height: 24 });
      expect(remote.overlayRect({ x: 100, y: 200, width: 40, height: 20 }, 1)).toEqual({ x: 450, y: 340, width: 60, height: 30 });
    });
  });

  it('reads the saved session from the restore state, then from each webview state, and reports only a change of it', () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT, restore: { panelId: 'saved', state: { sessionId: 's1', workspaceFolderKey: 'k' } } });
    expect(chat.savedSessionId).toBe('s1');
    const contents = contentsOf(chat);
    const setState = (state: unknown): void => {
      contents.ipc.emit(PANEL_CHANNELS.setState, { sender: contents, senderFrame: { url: chat.pageUrl, parent: null } }, state);
    };

    setState({ sessionId: 's1', workspaceFolderKey: 'other' });
    expect(savedSessionChanges).toEqual([]);
    setState({ workspaceFolderKey: 'other' });
    expect(chat.savedSessionId).toBeUndefined();
    expect(savedSessionChanges).toEqual([chat]);
    setState({ sessionId: 's2' });
    expect(chat.savedSessionId).toBe('s2');
    expect(states.get('saved')?.state).toEqual({ sessionId: 's2' });
    expect(savedSessionChanges).toEqual([chat, chat]);
    setState({ sessionId: 42 });
    expect(chat.savedSessionId).toBeUndefined();
    expect(savedSessionChanges).toHaveLength(3);
    // a remote chat's record is saved by its page token, which its page keeps only once ready
    setState({ sessionId: 42, panelToken: 't1' });
    expect(savedSessionChanges).toHaveLength(4);
    setState({ sessionId: 42, panelToken: 't1', workspaceFolderKey: 'k' });
    expect(savedSessionChanges).toHaveLength(4);
  });

  // the page saves that it left the conversation only once it hears of the clear, which can come after main's
  it('drops a cleared session from the saved state before the page does, saving and reporting it once', () => {
    const tabs = views();
    const chat = tabs.create({ options: CHAT, restore: { panelId: 'saved', state: { sessionId: 's1', sessionName: 'Old', workspaceFolderKey: 'k' } } });
    chat.dropClearedSession('other');
    expect(chat.savedSessionId).toBe('s1');
    expect(savedSessionChanges).toEqual([]);

    chat.dropClearedSession('s1');
    expect(chat.savedSessionId).toBeUndefined();
    expect(states.get('saved')?.state).toEqual({ workspaceFolderKey: 'k' });
    expect(savedSessionChanges).toEqual([chat]);
    chat.dropClearedSession('s1');
    expect(savedSessionChanges).toEqual([chat]);
    contentsOf(chat).ipc.emit(PANEL_CHANNELS.setState, { sender: contentsOf(chat), senderFrame: { url: chat.pageUrl, parent: null } }, { workspaceFolderKey: 'k' });
    expect(savedSessionChanges).toEqual([chat]);
  });
});

describe('renderer crashes', () => {
  it('reloads a crashed chat until the crash limit, then reports it once and can be restarted', async () => {
    const tabs = views();
    const panel = open(tabs);
    panel.showPage({ kind: 'chat' });
    const contents = contentsOf(panel);
    const crash = (): void => {
      contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    };

    for (let i = 0; i < 3; i++) crash();
    expect(contents.loadURL).toHaveBeenCalledTimes(4);
    expect(gaveUp).toEqual([]);

    crash();
    expect(contents.loadURL).toHaveBeenCalledTimes(4);
    expect(gaveUp).toEqual([panel]);

    panel.restart();
    expect(contents.loadURL).toHaveBeenCalledTimes(5);
  });
});

describe('browser pages of a chat', () => {
  it('createPage keeps an opener only among the same chat\'s pages', () => {
    const tabs = views();
    const a = open(tabs);
    const b = open(tabs);
    const pageA = tabs.create({ options: pageOptions(a) });
    const pageB = tabs.create({ options: pageOptions(b) });
    expect(tabs.create({ options: { ...pageOptions(a), opener: pageA } }).opener).toBe(pageA);
    expect(tabs.create({ options: { ...pageOptions(a), opener: pageB } }).opener).toBeUndefined();
    expect(tabs.create({ options: { ...pageOptions(a), opener: a } }).opener).toBeUndefined();
  });

  it('opens a page only in a loaded chat', () => {
    const tabs = views();
    const chat = open(tabs);
    expect(() => tabs.create({ options: pageOptions(undefined) })).toThrow('in a loaded chat');
    expect(() => tabs.create({ options: pageOptions({ panelId: chat.panelId }) })).toThrow('in a loaded chat');
    const page = tabs.create({ options: pageOptions(chat) });
    expect(() => tabs.create({ options: pageOptions(page) })).toThrow('in a loaded chat');
    chat.close();
    expect(() => tabs.create({ options: pageOptions(chat) })).toThrow('in a loaded chat');
  });

  it('creates a page hidden, as a view that never takes focus when it navigates, as no chat does, and never moves focus or the selected chat', () => {
    const tabs = views();
    const chat = open(tabs);
    const focusBefore = contentsOf(chat).focus.mock.calls.length;
    const page = tabs.create({ options: pageOptions(chat) });

    expect(page.visible).toBe(false);
    expect(contentsOf(page).focus).not.toHaveBeenCalled();
    expect(contentsOf(chat).focus.mock.calls.length).toBe(focusBefore);
    expect(tabs.selected()).toBe(chat);
    expect(tabs.chats()).toEqual([chat]);
    expect(page.chat).toBe(chat);
    const [chatPreferences, pagePreferences] = H.webContentsOptions as Array<Record<string, unknown>>;
    expect(pagePreferences).toMatchObject({ preload: 'preload-panel.js', focusOnNavigation: false, sandbox: true, contextIsolation: true, nodeIntegration: false });
    expect(chatPreferences).toMatchObject({ focusOnNavigation: false });
  });

  it('tells the browser tabs about each page: added, changed by core, revealed, removed', () => {
    const tabs = views();
    const chat = open(tabs);
    pageEvents.length = 0;
    const page = tabs.create({ options: pageOptions(chat) });
    page.postJson('urlChanged', JSON.stringify({ type: 'urlChanged', url: 'https://a.example/' }));
    page.postJson('urlChanged', JSON.stringify({ type: 'urlChanged', url: 'https://a.example/' }));
    page.setTitle('A page');
    page.reveal();
    page.close();
    const id = page.panelId;
    expect(pageEvents).toEqual([`added:${id}`, `changed:${id}`, `changed:${id}`, `revealed:${id}`, `removed:${id}`]);
    expect(page.page?.url).toBe('https://a.example/');
    expect(revealed).toEqual([]);
  });

  it('forwards core\'s JSON text to the page unparsed, parsing only the page-state types it persists, and a frame as a clone', () => {
    const tabs = views();
    const chat = open(tabs);
    const page = tabs.create({ options: pageOptions(chat) });
    const parse = vi.spyOn(JSON, 'parse');
    const history = JSON.stringify({ type: 'assistantReplay', content: 'x'.repeat(1000) });
    chat.postJson('assistantReplay', history);
    expect(parse).not.toHaveBeenCalled();
    page.postJson('urlChanged', JSON.stringify({ type: 'urlChanged', url: 'https://a.example/' }));
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockRestore();
    const frame = { type: 'frame', frameId: 1, width: 1, height: 1, bytes: new Uint8Array([7]).buffer };
    void page.postMessage(frame);
    expect(contentsOf(chat).send).toHaveBeenLastCalledWith(PANEL_CHANNELS.message, history);
    expect(vi.mocked(contentsOf(page).send).mock.calls.map((call) => call[1])).toEqual([JSON.stringify({ type: 'urlChanged', url: 'https://a.example/' }), frame]);
  });

  it('closes every page of a chat that closes, after telling the browser tabs, and forgets them', () => {
    const tabs = views();
    const chat = open(tabs);
    const created = [0, 1].map(() => tabs.create({ options: pageOptions(chat) }));
    pageEvents.length = 0;
    // The browser tabs close a closing chat's pages (browser-tabs.ts chatClosed).
    const closing: PagesHost['chatClosed'] = () => {
      for (const page of created) page.close();
    };
    pages.chatClosed = closing;
    try {
      chat.close();
    } finally {
      pages.chatClosed = (closed) => pageEvents.push(`closed:${closed.panelId}`);
    }
    expect(created.every((page) => page.isDisposed)).toBe(true);
    expect(states.get(chat.panelId)).toBeUndefined();
    expect(tabs.panel(created[0]!.panelId)).toBeUndefined();
    expect(pageEvents).toEqual(created.map((page) => `removed:${page.panelId}`));
  });

  it('persists nothing from the page renderer', () => {
    const tabs = views();
    const chat = open(tabs);
    const page = tabs.create({ options: pageOptions(chat) });
    const contents = contentsOf(page);
    contents.ipc.emit(PANEL_CHANNELS.setState, { sender: contents, senderFrame: { url: page.pageUrl, parent: null } }, { url: 'file:///etc/passwd' });
    expect(states.get(page.panelId)).toBeUndefined();
    expect(states.get(chat.panelId)?.browser).toEqual({ pages: [] });
  });
});
