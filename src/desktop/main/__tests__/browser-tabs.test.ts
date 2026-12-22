import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', async () => (await import('./fake-views-electron')).fakeViewsElectron());

import type { PanelOptions } from '../../../platform/window-service';
import type { ServedMapping } from '../../../shared/served-file-url';
import { AS_TYPED, HTTP_AT_ONCE, REFUSED, UPGRADED } from '../../../shared/__tests__/typed-address-cases';
import { BrowserTabs, chatTabGone, isTypedAddress, type BrowserTabsEditor } from '../browser-tabs';
import { chatTabKey, parseChatTabKey } from '../chat-tab-keys';
import type { PanelStateStore, PersistedPages } from '../panel-state-store';
import type { FocusAsk } from '../open-focus';
import { PanelViews, type DesktopPanel } from '../views';
import { contentsOf, fakeStates, fakeWindow, viewOf } from './fake-views-electron';

const CHAT: PanelOptions = { kind: 'chat', title: 'Damocles', localResourceRoots: [] };
const FILE_TAB = 'file-tab';
const AREA = { x: 700, y: 120, width: 500, height: 600 };

let states: PanelStateStore;
let browserEnabled: boolean;
let opened: string[];
let opens: boolean;
let openFailures: number;
let copied: string[];
let newPages: DesktopPanel[];
let focusAway: number;
// each Focus Next (1) or Previous (-1) Part a page's key asked for
let partSteps: number[];
// the typed addresses a remote chat's page asked main to move to their forward, and what main answers
let remoteAddresses: string[];
let remoteAddressAnswer: (url: string) => string | undefined | Promise<string | undefined>;
// the served roots each local chat's view holds, by chat panel id, as ServedRoots.mappings('local', viewId) lists them
let served: (chatPanelId: string) => ServedMapping[];
// each restore main asked core for, which the test settles with the indexes core could not try
let pageRestores: Array<{ readonly chat: DesktopPanel; readonly pages: PersistedPages; settle(deferred?: readonly number[]): Promise<void>; fail(err: Error): Promise<void> }>;
let restoreFailures: unknown[];
// whether the selected chat's saved layout decided the editor pane, as index.ts's chatSelected tells the swap
let layoutDecided: boolean;

// The editor pane as far as the browser tabs see it: one active tab, a file tab to fall back to, and the shell's focus requests.
function fakeEditor(): BrowserTabsEditor & { active: string | null; focused: string[]; shown: number; republished: number; tabs: BrowserTabs | undefined; activateFile(): void; set(tabId: string | null): void; asks: number } {
  const editor = {
    active: null as string | null,
    focused: [] as string[],
    shown: 0,
    republished: 0,
    tabs: undefined as BrowserTabs | undefined,
    activeTabId: () => editor.active,
    activateBrowserTab: (tabId: string, { showPane }: { readonly showPane: boolean }) => {
      if (showPane) editor.shown++;
      editor.set(tabId);
    },
    leaveBrowserTab: () => editor.set(FILE_TAB),
    browserTabsChanged: () => {
      editor.republished++;
    },
    asks: 0,
    askFocus: () => ({ serial: ++editor.asks }),
    focusTab: (tabId: string, ask?: FocusAsk) => {
      editor.focused.push(ask === undefined ? tabId : `${tabId} for ask ${ask.serial}`);
    },
    activateFile: () => editor.set(FILE_TAB),
    set: (tabId: string | null) => {
      if (editor.active === tabId) return;
      editor.active = tabId;
      editor.tabs?.activeChanged(tabId);
    },
  };
  return editor;
}

function setup(width = 1200) {
  const window = fakeWindow(width);
  const editor = fakeEditor();
  // The browser tabs and the views each need the other, as index.ts wires them.
  const owner: { views?: PanelViews } = {};
  // every chat and page created, for the view holding keyboard focus
  const created: DesktopPanel[] = [];
  const tabs = new BrowserTabs({
    focusedContents: () => created.find((panel) => contentsOf(panel).focused)?.webContents,
    editor,
    window: window as never,
    setPages: (chatPanelId, pages) => states.setPages(chatPanelId, pages),
    retainingStates: () => owner.views?.retainingStates ?? false,
    browserEnabled: () => browserEnabled,
    newPage: async (chat) => {
      newPages.push(chat);
      owner.views!.create({ options: { kind: 'browser', title: 'about:blank', localResourceRoots: [], owner: chat } });
    },
    restorePages: (chat, pages) => new Promise((resolve, reject) => {
      const settled = (): Promise<void> => new Promise((done) => setImmediate(done));
      pageRestores.push({
        chat,
        pages,
        settle: (deferred = []) => {
          resolve(deferred);
          return settled();
        },
        fail: (err) => {
          reject(err);
          return settled();
        },
      });
    }),
    restoreFailed: (err) => {
      restoreFailures.push(err);
    },
    openExternal: async (url) => {
      opened.push(url);
      return opens;
    },
    openExternalFailed: () => {
      openFailures++;
    },
    copy: async (text) => {
      copied.push(text);
    },
    focusAway: () => {
      focusAway++;
    },
    focusPart: (step) => {
      partSteps.push(step);
    },
    remoteAddress: async (_chat, url) => {
      remoteAddresses.push(url);
      return remoteAddressAnswer(url);
    },
    forwardedFrom: (_chat, url) => ({ hostId: 'host-1', hostName: 'prod-1', targetUrl: url.replace(':5174', ':5173') }),
    servedMappings: (chat) => served(chat.panelId),
  });
  editor.tabs = tabs;
  const views = new PanelViews({
    window: window as never,
    preloadPath: 'preload-panel.js',
    resourceRoot: '/app',
    pageStrings: () => { throw new Error('no page is built here'); },
    language: () => 'en',
    hostLabel: () => undefined,
    hostNames: () => ({}),
    onHostAction: () => undefined,
    connectHost: async () => ({ ok: true }),
    onAllowYolo: async () => false,
    openForgePage: async () => 'opened',
    connection: () => undefined,
    onQueueAction: () => undefined,
    onArtifactImport: () => undefined,
    onArtifactExport: () => undefined,
    onDesignExport: () => undefined,
    star: () => null,
    onToggleStar: () => undefined,
    onDraft: () => undefined,
    onDraftTooLarge: () => undefined,
    readDraft: async () => null,
    takeCoreMessage: (_panel, _type, json) => json,
    openRemoteLink: () => undefined,
    states,
    pages: {
      pageAdded: (added) => {
        created.push(added);
        tabs.pageAdded(added);
      },
      pageRemoved: (removed) => tabs.pageRemoved(removed),
      pageChanged: (changed) => tabs.pageChanged(changed),
      pageRevealed: (revealed) => tabs.pageRevealed(revealed),
      chatSelected: (selected) => tabs.chatSelected(selected, { layoutDecided }),
      chatClosed: (closed) => tabs.chatClosed(closed),
    },
    log: () => undefined,
    onChange: () => undefined,
    onRestack: () => undefined,
    onReveal: () => undefined,
    onRendererGaveUp: () => undefined,
    onRendererGone: () => undefined,
    onSavedSessionChange: () => undefined,
    onThemeApplied: () => undefined,
    onDocumentGone: () => undefined,
    onModalChange: () => undefined,
    popupOpen: () => false,
    withholds: () => false,
  }, (p) => p);
  owner.views = views;
  const chat = (): DesktopPanel => {
    const opened = views.create({ options: CHAT });
    created.push(opened);
    views.show(opened.panelId, { focus: true });
    return opened;
  };
  // restoreId: the saved id core echoes on a page its restore reopened
  const page = (owner: DesktopPanel, url?: string, restoreId?: string): DesktopPanel => {
    const created = views.create({ options: { kind: 'browser', title: 'page', localResourceRoots: [], owner, ...(restoreId !== undefined ? { restoreId } : {}) } });
    if (url !== undefined) created.postJson('urlChanged', JSON.stringify({ type: 'urlChanged', url }));
    return created;
  };
  return { tabs, views, editor, window, chat, page, select: (target: DesktopPanel) => views.show(target.panelId, { focus: false }) };
}

const ids = (tabs: BrowserTabs): string[] => tabs.tabs().map((tab) => tab.id);

beforeEach(() => {
  states = fakeStates();
  browserEnabled = true;
  opened = [];
  opens = true;
  openFailures = 0;
  copied = [];
  newPages = [];
  focusAway = 0;
  partSteps = [];
  remoteAddresses = [];
  remoteAddressAnswer = (url) => url;
  served = () => [];
  pageRestores = [];
  restoreFailures = [];
  layoutDecided = false;
});

// A launch's restore of a chat's saved pages, as index.ts runs it: the last restore asked is the one to settle.
function launchRestore(tabs: BrowserTabs, chat: DesktopPanel, saved: PersistedPages): void {
  tabs.restoreSaved(chat, saved);
  void tabs.restorePages(chat);
}

const lastRestore = () => pageRestores.at(-1)!;

describe('ownership', () => {
  it('lists only the selected chat\'s pages, resolves only their ids, and closes a chat\'s pages with it', async () => {
    const { tabs, chat, page, select } = setup();
    const a = chat();
    const aPage = page(a, 'https://a.example/');
    const b = chat();
    const bPage = page(b, 'https://b.example/');

    expect(ids(tabs)).toEqual([bPage.panelId]);
    expect(tabs.tabs()[0]).toMatchObject({ kind: 'browser', title: 'page', displayPath: 'https://b.example/', browser: { url: 'https://b.example/', loading: false } });
    await expect(tabs.action(aPage.panelId, 'reload')).rejects.toThrow('Unknown page');
    await expect(tabs.navigate(aPage.panelId, 'https://x.example/')).rejects.toThrow('Unknown page');
    expect(() => tabs.close(aPage.panelId)).toThrow('Unknown page');
    expect(aPage.isDisposed).toBe(false);

    expect(tabs.holdsPages(a)).toBe(true);
    a.close();
    expect(aPage.isDisposed).toBe(true);
    expect(tabs.holdsPages(a)).toBe(false);
    select(b);
    expect(ids(tabs)).toEqual([bPage.panelId]);
  });

  it('keeps a chat with saved pages on their way back or waiting for the browser, and only then', async () => {
    const { tabs, chat } = setup();
    const a = chat();
    expect(tabs.holdsPages(a)).toBe(false);
    launchRestore(tabs, a, { pages: ['https://one.example/', 'https://two.example/'] });
    expect(tabs.holdsPages(a)).toBe(true);
    await lastRestore().settle([1]);
    expect(tabs.holdsPages(a)).toBe(true);
    tabs.enabledChanged();
    await lastRestore().settle();
    expect(tabs.holdsPages(a)).toBe(false);
  });

  it('persists each chat\'s page addresses from what core reports, with the page its tabs show first', () => {
    const { chat, page, editor } = setup();
    const a = chat();
    const first = page(a, 'https://one.example/');
    page(a, 'https://two.example/');
    editor.set(first.panelId);
    expect(states.get(a.panelId)?.browser).toMatchObject({ pages: ['https://one.example/', 'https://two.example/'], activePage: 0 });
  });

  it('writes the saved pages only when an address or the active page changes, never for a title, load or pick', () => {
    const { chat, page, editor } = setup();
    const a = chat();
    const first = page(a, 'https://a.example/');
    const second = page(a, 'https://b.example/');
    const writes = vi.spyOn(states, 'setPages');
    second.postJson('navigationState', JSON.stringify({ type: 'navigationState', loading: true, canGoBack: true, canGoForward: false }));
    second.postJson('pickingStateChanged', JSON.stringify({ type: 'pickingStateChanged', picking: true }));
    second.setTitle('A page');
    second.setTitle('Another title');
    editor.set(second.panelId);
    expect(writes).not.toHaveBeenCalled();
    second.postJson('urlChanged', JSON.stringify({ type: 'urlChanged', url: 'https://b.example/next' }));
    editor.set(first.panelId);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(states.get(a.panelId)?.browser).toMatchObject({ pages: ['https://a.example/', 'https://b.example/next'], activePage: 0 });
  });

  it('saves and shows a local chat\'s page on a served root as its file:// address, and any other address as loaded', async () => {
    served = () => [{ origin: 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000', displayRoot: 'C:\\work\\my proj' }, { origin: 'http://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.localhost:5001', displayRoot: '/home/u/.damocles/designs/d1' }];
    const { tabs, chat, page, editor } = setup();
    const a = chat();
    const project = page(a, 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000/docs/a.html?tab=2#intro');
    const design = page(a, 'http://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.localhost:5001/screens/S1.html');
    // a one-time open still in flight: the file it opens with its query and fragment, never its token
    page(a, 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000/__damocles_preview/open?t=secret&p=b.html&q=x%3D1#top');
    // a user's own loopback server, and a served port no local chat holds
    page(a, 'http://127.0.0.1:5173/app');
    page(a, 'http://localhost:5002/x.html');
    editor.set(design.panelId);
    const saved = ['file:///C:/work/my%20proj/docs/a.html?tab=2#intro', 'file:///home/u/.damocles/designs/d1/screens/S1.html', 'file:///C:/work/my%20proj/b.html?x=1#top', 'http://127.0.0.1:5173/app', 'http://localhost:5002/x.html'];
    expect(states.get(a.panelId)?.browser).toMatchObject({ pages: saved, activePage: 1 });
    expect(tabs.tabs().map((tab) => [tab.displayPath, tab.browser?.url])).toEqual(saved.map((url) => [url, url]));
    await tabs.action(project.panelId, 'copyUrl');
    expect(copied).toEqual([saved[0]]);
    // the address bar still refuses the file:// form it shows
    const delivered: unknown[] = [];
    project.onMessage((message) => delivered.push(message));
    expect(await tabs.navigate(project.panelId, saved[0])).toBe(false);
    expect(delivered).toEqual([]);
  });

  it('saves and shows a page on another chat\'s served origin as loaded, so a restore never reopens that chat\'s file there', () => {
    const { tabs, chat, page } = setup();
    const a = chat();
    const b = chat();
    served = (chatPanelId) => (chatPanelId === a.panelId ? [{ origin: 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000', displayRoot: '/home/u/proj' }] : []);
    page(b, 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000/web/served.html');
    expect(states.get(b.panelId)?.browser).toMatchObject({ pages: ['http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000/web/served.html'], activePage: 0 });
    expect(tabs.tabs()[0]?.browser?.url).toBe('http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000/web/served.html');
    page(a, 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000/web/served.html');
    expect(states.get(a.panelId)?.browser).toMatchObject({ pages: ['file:///home/u/proj/web/served.html'], activePage: 0 });
  });

  it('shows a remote chat\'s page on a local served port as loaded', () => {
    served = () => [{ origin: 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000', displayRoot: '/home/u/proj' }];
    const { tabs, views, page } = setup();
    const remote = views.create({ options: CHAT, authority: 'ssh+host-1' });
    views.show(remote.panelId, { focus: true });
    page(remote, 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000/a.html');
    expect(tabs.tabs()[0]?.browser?.url).toBe('http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:5000/a.html');
  });

  it('keeps the saved pages as they were while a host teardown closes them', () => {
    const { chat, page, views } = setup();
    const a = chat();
    page(a, 'https://kept.example/');
    views.retainStatesOnClose(true);
    a.close();
    expect(states.get(a.panelId)?.browser).toMatchObject({ pages: ['https://kept.example/'], activePage: 0 });
  });
});

describe('tab order keys', () => {
  it('reads a chat tab key back, and judges one gone by the owner holding its chat, else by whether its chat is loaded or saved', () => {
    expect(parseChatTabKey(chatTabKey('artifact', 'chat-1', 'c.page:x'))).toEqual({ kind: 'artifact', chatPanelId: 'chat-1', item: 'c.page:x' });
    for (const key of ['file:abc', 'terminal:term-1', 'page:chat-1', 'page::x', 'page:chat-1:', 'other:chat-1:x']) expect(parseChatTabKey(key), key).toBeUndefined();
    const owner = (answer: boolean | undefined) => ({ holdsTabKey: () => answer });
    const known = (chatPanelId: string): boolean => chatPanelId === 'chat-1';
    expect(chatTabGone('page:chat-2:x', [owner(undefined), owner(false)], known)).toBe(true);
    expect(chatTabGone('page:chat-2:x', [owner(true), owner(false)], known)).toBe(false);
    expect(chatTabGone('page:chat-1:x', [owner(undefined)], known)).toBe(false);
    expect(chatTabGone('page:chat-2:x', [owner(undefined)], known)).toBe(true);
    expect(chatTabGone('terminal:x', [owner(false)], known)).toBe(false);
  });

  it('keys each page by its chat and an id saved with it, which a restored page names itself in whatever order core reopens it', async () => {
    const { tabs, chat, page } = setup();
    const a = chat();
    const first = page(a, 'https://one.example/');
    const second = page(a, 'https://two.example/');
    const saved = states.get(a.panelId)!.browser.ids!;
    expect(saved).toHaveLength(2);
    expect(new Set(saved).size).toBe(2);
    expect([first, second].map((shown) => tabs.orderKey(shown.panelId))).toEqual(saved.map((id) => chatTabKey('page', a.panelId, id)));
    expect(tabs.orderKey('unknown')).toBeUndefined();

    const b = chat();
    launchRestore(tabs, b, { pages: ['https://one.example/', 'https://two.example/'], ids: saved });
    expect(lastRestore().pages).toEqual({ pages: ['https://one.example/', 'https://two.example/'], ids: saved });
    const two = page(b, 'https://two.example/', saved[1]);
    const one = page(b, 'https://one.example/', saved[0]);
    await lastRestore().settle();
    const later = page(b, 'https://three.example/');
    expect([one, two].map((shown) => tabs.orderKey(shown.panelId))).toEqual(saved.map((id) => chatTabKey('page', b.panelId, id)));
    expect(saved).not.toContain(states.get(b.panelId)!.browser.ids![2]);
    expect(tabs.orderKey(later.panelId)).toBe(chatTabKey('page', b.panelId, states.get(b.panelId)!.browser.ids![2]!));
  });

  it('keeps a skipped page\'s key until the restore settles, then tells it gone, and gives every other restored page its own id', async () => {
    const { tabs, editor, chat, page } = setup();
    const a = chat();
    const saved = ['0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a', '5d3c1e2f-8a7b-4c6d-9e0f-1a2b3c4d5e6f', '9f8e7d6c-5b4a-4321-8fed-cba987654321'];
    const keyOf = (id: string): string => chatTabKey('page', a.panelId, id);
    launchRestore(tabs, a, { pages: ['https://one.example/', 'https://two.example/', 'https://three.example/'], ids: saved });
    // core skipped the first page, then reopened the second
    const second = page(a, 'https://two.example/', saved[1]);
    expect(tabs.orderKey(second.panelId)).toBe(keyOf(saved[1]!));
    // a core that names no saved id, one naming an id main did not hand out, and one naming an id taken already
    const unnamed = page(a, 'https://three.example/');
    const foreign = page(a, 'https://four.example/', 'not-a-saved-id');
    const repeated = page(a, 'https://five.example/', saved[1]);
    const fresh = [unnamed, foreign, repeated].map((shown) => tabs.orderKey(shown.panelId)!);
    expect(new Set(fresh).size).toBe(3);
    for (const key of fresh) expect(saved.map(keyOf)).not.toContain(key);
    expect(tabs.holdsTabKey(keyOf(saved[0]!))).toBeUndefined();
    const republished = editor.republished;
    await lastRestore().settle();
    expect(editor.republished).toBeGreaterThan(republished);
    expect(tabs.holdsTabKey(keyOf(saved[0]!))).toBe(false);
    expect(tabs.holdsTabKey(keyOf(saved[2]!))).toBe(false);
    expect(tabs.holdsTabKey(keyOf(saved[1]!))).toBe(true);
    // the ids left over are not handed out once the restore settled
    const late = page(a, 'https://six.example/', saved[0]);
    expect(tabs.orderKey(late.panelId)).not.toBe(keyOf(saved[0]!));
  });

  it('keeps each page\'s key through a browser restart, as unknown while its page is away, and gives it back to the page core reopens for it', async () => {
    const { tabs, chat, page, editor, select } = setup();
    const a = chat();
    const b = chat();
    const first = page(a, 'https://one.example/');
    const second = page(a, 'https://two.example/');
    const other = page(b, 'https://three.example/');
    select(a);
    const keys = [first, second].map((shown) => tabs.orderKey(shown.panelId)!);
    const ids = states.get(a.panelId)!.browser.ids!;
    const otherId = states.get(b.panelId)!.browser.ids![0]!;
    let sent: Readonly<Record<string, string>> = {};
    let republished = 0;
    await tabs.restart(async (pageIds) => {
      sent = pageIds;
      // the browser closes every page, then reopens them in whatever order it reopens them
      for (const shown of [first, second, other]) shown.close();
      for (const key of keys) expect(tabs.holdsTabKey(key)).toBeUndefined();
      expect(chatTabGone(keys[0]!, [tabs], () => true)).toBe(false);
      const two = page(a, 'https://two.example/', pageIds[second.panelId]);
      const one = page(a, 'https://one.example/', pageIds[first.panelId]);
      // each id goes to one page, never to a page that did not leave
      const late = page(a, 'https://four.example/', pageIds[first.panelId]);
      expect([one, two].map((shown) => tabs.orderKey(shown.panelId))).toEqual(keys);
      expect(tabs.orderKey(late.panelId)).not.toBe(keys[0]);
      republished = editor.republished;
    });
    expect(sent).toEqual({ [first.panelId]: ids[0], [second.panelId]: ids[1], [other.panelId]: otherId });
    expect(editor.republished).toBeGreaterThan(republished);
    for (const key of keys) expect(tabs.holdsTabKey(key)).toBe(true);
    // the page of chat b did not come back: its key is gone once the restart settled
    expect(tabs.holdsTabKey(chatTabKey('page', b.panelId, otherId))).toBe(false);
    expect(states.get(a.panelId)!.browser.ids!.slice(0, 2)).toEqual([ids[1], ids[0]]);
  });

  it('reopens the saved pages of a launch with the browser off once it is turned on, in their places, and drops no key meanwhile', async () => {
    browserEnabled = false;
    const { tabs, chat, page } = setup();
    const a = chat();
    const saved = ['0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a', '5d3c1e2f-8a7b-4c6d-9e0f-1a2b3c4d5e6f'];
    const keys = saved.map((id) => chatTabKey('page', a.panelId, id));
    const urls = ['https://one.example/', 'https://two.example/'];
    launchRestore(tabs, a, { pages: urls, ids: saved, activePage: 1 });
    // core restores nothing while the browser is off
    const writes = vi.spyOn(states, 'setPages');
    await lastRestore().settle([0, 1]);
    expect(writes).not.toHaveBeenCalled();
    for (const key of keys) expect(chatTabGone(key, [tabs], () => true)).toBe(false);

    browserEnabled = true;
    tabs.enabledChanged();
    for (const key of keys) expect(tabs.holdsTabKey(key)).toBeUndefined();
    expect(pageRestores).toHaveLength(2);
    expect(lastRestore().pages).toEqual({ pages: urls, ids: saved, activePage: 1 });
    const two = page(a, urls[1], saved[1]);
    const one = page(a, urls[0], saved[0]);
    await lastRestore().settle();
    expect([one, two].map((shown) => tabs.orderKey(shown.panelId))).toEqual(keys);
    for (const key of keys) expect(tabs.holdsTabKey(key)).toBe(true);
    expect(pageRestores).toHaveLength(2);
  });

  it('drops only the key of a saved page the restore turning the browser on did not reopen', async () => {
    browserEnabled = false;
    const { tabs, chat, page } = setup();
    const a = chat();
    const saved = ['0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a', '5d3c1e2f-8a7b-4c6d-9e0f-1a2b3c4d5e6f'];
    const keys = saved.map((id) => chatTabKey('page', a.panelId, id));
    launchRestore(tabs, a, { pages: ['https://refused.example/', 'https://two.example/'], ids: saved });
    await lastRestore().settle([0, 1]);
    browserEnabled = true;
    tabs.enabledChanged();
    // core refused the first address
    page(a, 'https://two.example/', saved[1]);
    await lastRestore().settle();
    expect(tabs.holdsTabKey(keys[0]!)).toBe(false);
    expect(tabs.holdsTabKey(keys[1]!)).toBe(true);
    expect(states.get(a.panelId)?.browser).toEqual({ pages: ['https://two.example/'], ids: [saved[1]], activePage: 0 });
  });

  it('keeps a saved page a browser that did not start could not take, saved and unknown, and reopens it once the browser is up', async () => {
    const { tabs, chat, page, select } = setup();
    const a = chat();
    const b = chat();
    const saved = ['0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a', '5d3c1e2f-8a7b-4c6d-9e0f-1a2b3c4d5e6f'];
    const keys = saved.map((id) => chatTabKey('page', a.panelId, id));
    launchRestore(tabs, a, { pages: ['https://one.example/', 'https://two.example/'], ids: saved });
    page(a, 'https://two.example/', saved[1]);
    await lastRestore().settle([0]);
    expect(tabs.holdsTabKey(keys[0]!)).toBeUndefined();
    expect(states.get(a.panelId)?.browser).toMatchObject({ pages: ['https://two.example/', 'https://one.example/'], ids: [saved[1], saved[0]] });
    expect(tabs.holdsPages(a)).toBe(true);

    // a page of another chat opens: the browser is up
    select(b);
    page(b, 'https://three.example/');
    expect(lastRestore().pages).toEqual({ pages: ['https://one.example/'], ids: [saved[0]] });
    const one = page(a, 'https://one.example/', saved[0]);
    await lastRestore().settle();
    select(a);
    expect(tabs.orderKey(one.panelId)).toBe(keys[0]);
    expect(tabs.holdsTabKey(keys[0]!)).toBe(true);
    expect(pageRestores).toHaveLength(2);
  });

  it('keeps a browser restart\'s ids when a launch restore of the same chat settles while it runs', async () => {
    const { tabs, chat, page } = setup();
    const a = chat();
    const saved = ['0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a', '5d3c1e2f-8a7b-4c6d-9e0f-1a2b3c4d5e6f'];
    const key = chatTabKey('page', a.panelId, saved[0]!);
    launchRestore(tabs, a, { pages: ['https://one.example/', 'https://two.example/'], ids: saved });
    const one = page(a, 'https://one.example/', saved[0]);
    const launch = lastRestore();
    await tabs.restart(async (pageIds) => {
      one.close();
      await launch.settle();
      expect(tabs.holdsTabKey(key)).toBeUndefined();
      const back = page(a, 'https://one.example/', pageIds[one.panelId]);
      expect(tabs.orderKey(back.panelId)).toBe(key);
    });
    expect(tabs.holdsTabKey(key)).toBe(true);
  });

  it('counts a restore that failed as none that ran, and keeps its pages for the next', async () => {
    const { tabs, chat } = setup();
    const a = chat();
    const key = chatTabKey('page', a.panelId, '0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a');
    launchRestore(tabs, a, { pages: ['https://one.example/'], ids: ['0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a'] });
    await lastRestore().fail(new Error('core went away'));
    expect(restoreFailures).toEqual([new Error('core went away')]);
    expect(tabs.holdsTabKey(key)).toBeUndefined();
    expect(tabs.holdsPages(a)).toBe(true);
  });

  it("tells a closed page's key apart from one of a chat it does not know or of pages still on their way back", async () => {
    const { tabs, chat, page } = setup();
    const a = chat();
    const shown = page(a, 'https://one.example/');
    const key = tabs.orderKey(shown.panelId)!;
    expect(tabs.holdsTabKey(key)).toBe(true);
    shown.close();
    expect(tabs.holdsTabKey(key)).toBe(false);
    expect(tabs.holdsTabKey(chatTabKey('page', 'other-chat', '0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a'))).toBeUndefined();
    expect(tabs.holdsTabKey(chatTabKey('design', a.panelId, '0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a'))).toBeUndefined();
    launchRestore(tabs, a, { pages: ['https://two.example/'] });
    expect(tabs.holdsTabKey(key)).toBeUndefined();
    await lastRestore().settle();
    expect(tabs.holdsTabKey(key)).toBe(false);
    browserEnabled = false;
    expect(tabs.holdsTabKey(key)).toBeUndefined();
  });
});

describe('the page area', () => {
  it('rounds the shown page view to the corner radius the shell reports, so it sits inside its rounded card', () => {
    const { tabs, chat, page } = setup();
    tabs.setBounds(AREA, 9);
    const a = chat();
    const shown = page(a, 'https://a.example/');
    expect(viewOf(shown).setBounds).toHaveBeenLastCalledWith(AREA);
    expect(viewOf(shown).setBorderRadius).toHaveBeenLastCalledWith(9);
    tabs.setBounds({ ...AREA, width: 400 }, 14);
    expect(viewOf(shown).setBorderRadius).toHaveBeenLastCalledWith(14);
  });
});

describe('the swap on selection (D14)', () => {
  it('activates a new page of the selected chat, swaps the pages on a chat switch and returns each chat to its page', () => {
    const { tabs, editor, chat, page, select } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const aPage = page(a, 'https://a.example/');
    expect(editor.active).toBe(aPage.panelId);
    expect(aPage.visible).toBe(true);

    const b = chat();
    // Leaving a chat on its page tab gives the editor back a file tab; B has no pages.
    expect(editor.active).toBe(FILE_TAB);
    expect(ids(tabs)).toEqual([]);
    expect(aPage.visible).toBe(false);
    const bPage = page(b, 'https://b.example/');
    expect(bPage.visible).toBe(true);

    select(a);
    expect(ids(tabs)).toEqual([aPage.panelId]);
    expect(editor.active).toBe(aPage.panelId);
    expect(aPage.visible).toBe(true);
    expect(bPage.visible).toBe(false);

    select(b);
    expect(editor.active).toBe(bPage.panelId);
    expect(bPage.visible).toBe(true);
    expect(aPage.visible).toBe(false);
  });

  it('a switch whose layout decided activates the chat\'s page without showing the pane', () => {
    const { tabs, editor, chat, page, select } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const aPage = page(a, 'https://a.example/');
    const b = chat();
    expect(editor.active).toBe(FILE_TAB);
    const shown = editor.shown;
    layoutDecided = true;
    select(a);
    expect(editor.active).toBe(aPage.panelId);
    expect(editor.shown).toBe(shown);
    // with no saved layout, the page shows the pane as before
    layoutDecided = false;
    select(b);
    select(a);
    expect(editor.active).toBe(aPage.panelId);
    expect(editor.shown).toBe(shown + 1);
  });

  it('leaves a chat that was left on a file tab on its file tab, and reveals a background chat\'s page for its next selection', () => {
    const { tabs, editor, chat, page, select } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const aPage = page(a, 'https://a.example/');
    editor.activateFile();
    const b = chat();
    select(a);
    expect(editor.active).toBe(FILE_TAB);

    select(b);
    const second = page(a, 'https://a2.example/');
    expect(editor.active).toBe(FILE_TAB);
    expect(second.visible).toBe(false);
    aPage.reveal();
    expect(editor.active).toBe(FILE_TAB);
    select(a);
    expect(editor.active).toBe(aPage.panelId);
  });

  it('activates the neighbour when the active page closes, and a file tab after the last', () => {
    const { tabs, editor, chat, page } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const [one, two, three] = [1, 2, 3].map((n) => page(a, `https://${n}.example/`));
    editor.set(two!.panelId);
    tabs.close(two!.panelId);
    expect(editor.active).toBe(three!.panelId);
    tabs.close(three!.panelId);
    expect(editor.active).toBe(one!.panelId);
    one!.close();
    expect(editor.active).toBe(FILE_TAB);
    expect(ids(tabs)).toEqual([]);
  });

  it('leaves the active editor tab alone while saved pages come back, and reveals the saved one only as the chat\'s page', async () => {
    const { tabs, editor, chat, page, select } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    editor.activateFile();
    launchRestore(tabs, a, { pages: ['https://one.example/', 'https://two.example/'], activePage: 1 });
    const [firstId, secondId] = lastRestore().pages.ids!;
    expect(lastRestore().pages.activePage).toBe(1);
    const first = page(a, 'https://one.example/', firstId);
    const second = page(a, 'https://two.example/', secondId);
    second.reveal();
    await lastRestore().settle();
    expect(editor.active).toBe(FILE_TAB);
    expect(editor.shown).toBe(0);
    expect(first.visible || second.visible).toBe(false);
    expect(states.get(a.panelId)?.browser.activePage).toBe(1);
    const b = chat();
    select(a);
    expect(editor.active).toBe(FILE_TAB);
    select(b);
  });
});

describe('page bounds', () => {
  it('lays only the active page tab\'s view over the reported page area, clamped to the window', () => {
    const { tabs, editor, chat, page } = setup(1000);
    const a = chat();
    const [one, two] = [page(a, 'https://1.example/'), page(a, 'https://2.example/')];
    expect(two.visible).toBe(false);
    tabs.setBounds(AREA);
    expect(two.visible).toBe(true);
    expect(viewOf(two).bounds).toEqual({ x: 700, y: 120, width: 300, height: 600 });
    expect(one.visible).toBe(false);
    editor.set(one.panelId);
    expect(one.visible).toBe(true);
    expect(two.visible).toBe(false);
  });

  it('shows no page while a file tab is the active editor tab, while the shell reports no page area, or while the browser is off', () => {
    const { tabs, editor, chat, page } = setup();
    const a = chat();
    const shown = page(a, 'https://a.example/');
    tabs.setBounds(AREA);
    expect(shown.visible).toBe(true);

    editor.activateFile();
    expect(shown.visible).toBe(false);
    tabs.setBounds(AREA);
    expect(shown.visible).toBe(false);
    expect(tabs.activePage()).toBeUndefined();

    editor.set(shown.panelId);
    expect(shown.visible).toBe(true);
    tabs.setBounds(undefined);
    expect(shown.visible).toBe(false);
    tabs.setBounds({ ...AREA, width: 0 });
    expect(shown.visible).toBe(false);

    tabs.setBounds(AREA);
    browserEnabled = false;
    tabs.enabledChanged();
    expect(shown.visible).toBe(false);
    expect(editor.active).toBe(FILE_TAB);
    expect(ids(tabs)).toEqual([]);
    expect(tabs.activePage()).toBeUndefined();
    browserEnabled = true;
    tabs.enabledChanged();
    expect(ids(tabs)).toEqual([shown.panelId]);
  });
});

describe('focus', () => {
  it('never focuses a page on creation, navigation, reveal, selection or a chat switch', () => {
    const { tabs, chat, page, select } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const shown = page(a, 'https://a.example/');
    shown.postJson('navigationState', JSON.stringify({ type: 'navigationState', loading: true, canGoBack: true, canGoForward: false }));
    shown.reveal();
    const b = chat();
    select(a);
    select(b);
    select(a);
    expect(contentsOf(shown).focus).not.toHaveBeenCalled();
  });

  it('focuses a page only while its view shows, and F6 and Shift+F6 there move focus a part on or back, unseen by the page', () => {
    const { tabs, editor, chat, page } = setup();
    const a = chat();
    const first = page(a, 'https://1.example/');
    const second = page(a, 'https://2.example/');
    // no page area reported yet
    expect(tabs.focusPage(second.panelId)).toBe(false);
    tabs.setBounds(AREA);
    expect([tabs.focusPage(first.panelId), tabs.focusPage('no-such-page')]).toEqual([false, false]);
    expect(tabs.focusPage(second.panelId)).toBe(true);
    expect(contentsOf(second).focus).toHaveBeenCalledOnce();
    expect(contentsOf(first).focus).not.toHaveBeenCalled();
    editor.set(first.panelId);
    const press = (target: DesktopPanel, shift: boolean): boolean => {
      const event = { preventDefault: vi.fn() };
      contentsOf(target).emit('before-input-event', event, { type: 'keyDown', key: 'F6', shift, control: false, alt: false, meta: false });
      return event.preventDefault.mock.calls.length > 0;
    };
    expect([press(first, false), press(second, true)]).toEqual([true, true]);
    expect(partSteps).toEqual([1, -1]);
  });

  it('moves focus away from a page view that closes or hides while it holds focus', () => {
    const { tabs, editor, chat, page } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const first = page(a, 'https://1.example/');
    const second = page(a, 'https://2.example/');
    contentsOf(second).focused = true;
    expect(tabs.focused()).toBe(true);
    editor.set(first.panelId);
    expect(focusAway).toBe(1);
    contentsOf(second).focused = false;
    contentsOf(first).focused = true;
    first.close();
    expect(focusAway).toBe(2);
  });

  it('opens a chat page\'s own blank page in that chat only while it is still selected', async () => {
    const { tabs, chat } = setup();
    const a = chat();
    const b = chat();
    await tabs.newPage(a);
    expect(newPages).toEqual([]);
    await tabs.newPage(b);
    expect(newPages).toEqual([b]);
  });

  it('focuses the tab of a blank page a user asked for, and only that one', async () => {
    const { tabs, editor, chat } = setup();
    const a = chat();
    const opening = tabs.newPage();
    // asked before core makes the page
    expect(editor.asks).toBe(1);
    await opening;
    expect(newPages).toEqual([a]);
    expect(editor.focused).toEqual([`${editor.active} for ask 1`]);
    browserEnabled = false;
    await tabs.newPage();
    expect(newPages).toEqual([a]);
  });
});

describe('popups', () => {
  const popup = (views: PanelViews, owner: DesktopPanel, opener: DesktopPanel): DesktopPanel =>
    views.create({ options: { kind: 'browser', title: 'popup', localResourceRoots: [], owner, opener } });

  it('a popup\'s tab opens right after its opener\'s and the popups that opener opened before it', () => {
    const { tabs, views, chat, page } = setup();
    const a = chat();
    const first = page(a, 'https://1.example/');
    const second = page(a, 'https://2.example/');
    const opened = popup(views, a, first);
    expect(ids(tabs)).toEqual([first.panelId, opened.panelId, second.panelId]);
    expect(opened.opener).toBe(first);
    const next = popup(views, a, first);
    expect(ids(tabs)).toEqual([first.panelId, opened.panelId, next.panelId, second.panelId]);
  });

  it('a popup takes focus only when its opener\'s view had it', () => {
    const { tabs, views, editor, chat, page } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const opener = page(a, 'https://1.example/');
    const byAgent = popup(views, a, opener);
    contentsOf(byAgent).emit('dom-ready');
    expect(editor.active).toBe(byAgent.panelId);
    expect(contentsOf(byAgent).focus).not.toHaveBeenCalled();
    // the user clicks in the opener's page, which shows again
    editor.set(opener.panelId);
    contentsOf(opener).focused = true;
    const byUser = popup(views, a, opener);
    expect(editor.active).toBe(byUser.panelId);
    // a view's focus holds only once its page is up
    expect(contentsOf(byUser).focus).not.toHaveBeenCalled();
    contentsOf(byUser).emit('dom-ready');
    expect(contentsOf(byUser).focus).toHaveBeenCalledOnce();
    // hiding the focused opener moves no focus away, which would land after the popup's
    expect(focusAway).toBe(0);

    // Electron's hidden opener can lose focus to no view at all, which still leaves it to the popup
    editor.set(opener.panelId);
    contentsOf(byUser).focused = false;
    contentsOf(opener).focused = true;
    const unfocused = popup(views, a, opener);
    contentsOf(opener).focused = false;
    contentsOf(unfocused).emit('dom-ready');
    expect(contentsOf(unfocused).focus).toHaveBeenCalledOnce();
  });

  it('a popup whose page comes up after another view took focus, the window left or it stopped showing, takes no focus', () => {
    const { tabs, views, editor, window, chat, page } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const opener = page(a, 'https://1.example/');
    const other = page(a, 'https://2.example/');
    editor.set(opener.panelId);
    contentsOf(opener).focused = true;
    // the user moves to the chat's composer before the popup's page is up
    const left = popup(views, a, opener);
    contentsOf(opener).focused = false;
    contentsOf(a).focused = true;
    contentsOf(left).emit('dom-ready');
    expect(contentsOf(left).focus).not.toHaveBeenCalled();
    expect(focusAway).toBe(0);
    contentsOf(a).focused = false;

    // the user leaves the window before the popup's page is up
    editor.set(opener.panelId);
    contentsOf(opener).focused = true;
    const away = popup(views, a, opener);
    window.isFocused = () => false;
    contentsOf(away).emit('dom-ready');
    window.isFocused = () => true;
    expect(contentsOf(away).focus).not.toHaveBeenCalled();
    expect(focusAway).toBe(0);

    // another tab shows before the popup's page is up: the hidden opener keeps focus, so it moves away
    editor.set(opener.panelId);
    contentsOf(opener).focused = true;
    const hidden = popup(views, a, opener);
    editor.set(other.panelId);
    contentsOf(hidden).emit('dom-ready');
    expect(contentsOf(hidden).focus).not.toHaveBeenCalled();
    expect(focusAway).toBe(1);

    // the opener's own tab shows again: it keeps the focus it holds
    editor.set(opener.panelId);
    contentsOf(opener).focused = true;
    const back = popup(views, a, opener);
    editor.set(opener.panelId);
    contentsOf(back).emit('dom-ready');
    expect(contentsOf(back).focus).not.toHaveBeenCalled();
    expect(focusAway).toBe(1);
  });

  it('closing a popup that did not have focus makes its opener active without focusing it', () => {
    const { tabs, views, editor, chat, page } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const opener = page(a, 'https://1.example/');
    page(a, 'https://2.example/');
    const opened = popup(views, a, opener);
    opened.close();
    expect(editor.active).toBe(opener.panelId);
    expect(contentsOf(opener).focus).not.toHaveBeenCalled();
    expect(focusAway).toBe(0);
  });

  it('closing a popup returns to its opener, with focus when the popup had it', () => {
    const { tabs, views, editor, chat, page } = setup();
    tabs.setBounds(AREA);
    const a = chat();
    const opener = page(a, 'https://1.example/');
    page(a, 'https://2.example/');
    const opened = popup(views, a, opener);
    contentsOf(opened).focused = true;
    opened.close();
    expect(editor.active).toBe(opener.panelId);
    expect(contentsOf(opener).focus).toHaveBeenCalledOnce();
    expect(focusAway).toBe(0);
  });
});

describe('navigation bar and tab actions', () => {
  it('turns each action into the webview message the page\'s own toolbar would post', async () => {
    const { tabs, chat, page } = setup();
    const a = chat();
    const shown = page(a, 'https://a.example/');
    const delivered: unknown[] = [];
    shown.onMessage((message) => delivered.push(message));
    for (const action of ['back', 'forward', 'reload', 'pickElement', 'devTools'] as const) await tabs.action(shown.panelId, action);
    expect(await tabs.navigate(shown.panelId, 'example.com/x')).toBe(true);
    expect(delivered).toEqual([
      { type: 'goBack' },
      { type: 'goForward' },
      { type: 'reload' },
      { type: 'pickElement' },
      { type: 'openDevTools' },
      { type: 'navigate', url: 'example.com/x' },
    ]);
    delivered.length = 0;
    expect(await tabs.navigate(shown.panelId, 'devbox:8080')).toBe(true);
    expect(await tabs.navigate(shown.panelId, 'https://example.com/y')).toBe(true);
    expect(delivered).toEqual([{ type: 'navigate', url: 'devbox:8080' }, { type: 'navigate', url: 'https://example.com/y' }]);
  });

  it('refuses whatever isNavigableUrl refuses and navigates nothing then', async () => {
    const { tabs, chat, page } = setup();
    const a = chat();
    const shown = page(a, 'https://a.example/');
    const delivered: unknown[] = [];
    shown.onMessage((message) => delivered.push(message));
    for (const refused of ['file:///c:/Windows/win.ini', 'javascript:alert(1)', 'data:text/html,x', 'chrome://settings', '   ', 'x'.repeat(8193)]) {
      expect(await tabs.navigate(shown.panelId, refused)).toBe(false);
    }
    expect(delivered).toEqual([]);
  });

  // Core reads the text it is sent with the same rule (src/core/browser/__tests__/panel-wiring.test.ts runs the same table).
  it.each([...UPGRADED, ...HTTP_AT_ONCE, ...AS_TYPED])('sends %s to core as typed', async (_kind, typed) => {
    const { tabs, chat, page } = setup();
    const shown = page(chat(), 'https://a.example/');
    const delivered: unknown[] = [];
    shown.onMessage((message) => delivered.push(message));
    expect(isTypedAddress(typed)).toBe(true);
    expect(await tabs.navigate(shown.panelId, typed)).toBe(true);
    expect(delivered).toEqual([{ type: 'navigate', url: typed.trim() }]);
  });

  it('moves a remote chat\'s typed address to its forward and navigates nothing when the guard refuses it', async () => {
    const { tabs, views, page } = setup();
    const remote = views.create({ options: CHAT, authority: 'ssh+host-1' });
    views.show(remote.panelId, { focus: true });
    const shown = page(remote, 'http://localhost:5174/');
    const delivered: unknown[] = [];
    shown.onMessage((message) => delivered.push(message));
    remoteAddressAnswer = (url) => url.replace(':5173', ':5174');
    expect(await tabs.navigate(shown.panelId, 'localhost:5173/app')).toBe(true);
    remoteAddressAnswer = () => undefined;
    expect(await tabs.navigate(shown.panelId, '192.168.1.1')).toBe(false);
    expect(remoteAddresses).toEqual(['http://localhost:5173/app', 'http://192.168.1.1/']);
    expect(delivered).toEqual([{ type: 'navigate', url: 'http://localhost:5174/app' }]);
  });

  it('navigates a remote chat\'s page to its latest typed address when an earlier one\'s forward resolves later', async () => {
    const { tabs, views, page } = setup();
    const remote = views.create({ options: CHAT, authority: 'ssh+host-1' });
    views.show(remote.panelId, { focus: true });
    const shown = page(remote, 'http://localhost:5174/');
    const delivered: unknown[] = [];
    shown.onMessage((message) => delivered.push(message));
    const answers = new Map<string, (local: string) => void>();
    remoteAddressAnswer = (url) => new Promise((resolve) => answers.set(url, resolve));
    const first = tabs.navigate(shown.panelId, 'localhost:3000/');
    const second = tabs.navigate(shown.panelId, 'localhost:4000/');
    answers.get('http://localhost:4000/')!('http://localhost:4001/');
    answers.get('http://localhost:3000/')!('http://localhost:3001/');
    expect(await second).toBe(true);
    expect(await first).toBe(false);
    expect(delivered).toEqual([{ type: 'navigate', url: 'http://localhost:4001/' }]);
  });

  it('marks a remote chat\'s page with the host it is forwarded from and its address there, and no local one', () => {
    const { tabs, views, page, chat } = setup();
    const remote = views.create({ options: CHAT, authority: 'ssh+host-1' });
    views.show(remote.panelId, { focus: true });
    page(remote, 'http://localhost:5174/app');
    expect(tabs.tabs()[0]?.browser?.forwardedFrom).toEqual({ hostId: 'host-1', hostName: 'prod-1', targetUrl: 'http://localhost:5173/app' });
    page(remote, 'http://example.com:5174/app');
    expect(tabs.tabs()[1]?.browser?.forwardedFrom).toBeUndefined();
    page(chat(), 'http://localhost:5174/app');
    expect(tabs.tabs()[0]?.browser?.forwardedFrom).toBeUndefined();
  });

  it('refuses what core would refuse, and an address past the length bound or not a string', () => {
    for (const typed of [...REFUSED, 'x'.repeat(8193), 42]) expect(isTypedAddress(typed)).toBe(false);
  });

  it('opens only an http or https page in the system browser, tells the user once when it cannot, and copies the address main observed', async () => {
    const { tabs, chat, page } = setup();
    const a = chat();
    const shown = page(a, 'about:blank');
    await tabs.action(shown.panelId, 'openExternal');
    expect(opened).toEqual([]);
    expect(openFailures).toBe(1);
    shown.postJson('urlChanged', JSON.stringify({ type: 'urlChanged', url: 'https://a.example/x' }));
    await tabs.action(shown.panelId, 'openExternal');
    expect(openFailures).toBe(1);
    opens = false;
    await tabs.action(shown.panelId, 'openExternal');
    expect(openFailures).toBe(2);
    await tabs.action(shown.panelId, 'copyUrl');
    expect(opened).toEqual(['https://a.example/x', 'https://a.example/x']);
    expect(copied).toEqual(['https://a.example/x']);
  });

  it('shows what core reports about the page on its tab', () => {
    const { tabs, editor, chat, page } = setup();
    const a = chat();
    const shown = page(a, 'https://a.example/');
    const before = editor.republished;
    shown.postJson('navigationState', JSON.stringify({ type: 'navigationState', loading: true, canGoBack: true, canGoForward: false }));
    shown.postJson('pickingStateChanged', JSON.stringify({ type: 'pickingStateChanged', picking: true }));
    shown.setTitle('A page');
    expect(editor.republished).toBe(before + 3);
    expect(tabs.tabs()[0]).toMatchObject({ title: 'A page', browser: { url: 'https://a.example/', loading: true, canGoBack: true, canGoForward: false, picking: true } });
  });
});
