import { randomUUID } from 'node:crypto';
import type { Rectangle, WebContents } from 'electron';
import { isNavigableUrl } from '../../core/browser/net-guard';
import { servedToFile, type ServedMapping } from '../../shared/served-file-url';
import { MAX_BROWSER_URL_LENGTH, typedAddress } from '../../shared/typed-address';
import type { BrowserAction, ShellBrowserPage, ShellEditorTab } from '../preload/shell-channels';
import type { PersistedPages } from './panel-state-store';
import { chatTabKey, parseChatTabKey } from './chat-tab-keys';
import type { FocusAsk } from './open-focus';
import { leavePageOnPartKeys, type PartStep } from './page-focus';
import { isHttpUrl } from './security';
import type { DesktopPanel, PagesHost } from './views';

/**
 * Whether the address bar's text is one core will open: bounded, and a navigable URL as Chrome reads a typed address
 * (`typedAddress`). Core reads the text again with the same rule.
 */
export function isTypedAddress(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const address = typedAddress(raw);
  return address !== undefined && isNavigableUrl(address.url);
}

// a forward listens on this computer's loopback, so only a loopback page can be one
const LOOPBACK_PAGE_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const onLoopback = (url: string): boolean => URL.canParse(url) && LOOPBACK_PAGE_HOSTS.has(new URL(url).hostname);

// An owner of a kind of chat page tab, answering for the chats it holds.
export interface ChatTabKeyOwner {
  // true: it holds the tab; false: it holds the key's chat and that chat has no such tab; undefined: not its kind, or it
  // does not know that chat now
  holdsTabKey(key: string): boolean | undefined;
}

/**
 * Whether the chat page tab `key` names is closed for good: an owner holding its chat has no such tab, or no owner knows its
 * chat and the chat is neither loaded nor saved (`chatKnown`). A tab of a chat not shown, or still restoring, is not.
 */
export function chatTabGone(key: string, owners: readonly ChatTabKeyOwner[], chatKnown: (chatPanelId: string) => boolean): boolean {
  const parsed = parseChatTabKey(key);
  if (!parsed) return false;
  for (const owner of owners) {
    const held = owner.holdsTabKey(key);
    if (held !== undefined) return !held;
  }
  return !chatKnown(parsed.chatPanelId);
}

// The editor pane as the browser tabs drive it; every call leaves keyboard focus where it is, except focusTab.
export interface BrowserTabsEditor {
  activeTabId(): string | null;
  // activates a page tab, and with showPane shows the editor pane when it is hidden
  activateBrowserTab(tabId: string, options: { readonly showPane: boolean }): void;
  // the active tab was a page tab that is gone or hidden now: a file tab takes its place
  leaveBrowserTab(): void;
  // the tab list changed; republished to the shell
  browserTabsChanged(): void;
  // the user asked for a tab this action first waits for (EditorPane.askFocus)
  askFocus(): FocusAsk;
  // a user's action opened tabId: the shell focuses it; ask: the one made before the wait, given up once the user moved on
  focusTab(tabId: string, ask?: FocusAsk): void;
}

export interface BrowserTabsDeps {
  readonly editor: BrowserTabsEditor;
  readonly window: { isDestroyed(): boolean; isFocused(): boolean; isMinimized(): boolean; getContentBounds(): Rectangle };
  // the view holding keyboard focus (webContents.getFocusedWebContents)
  readonly focusedContents: () => WebContents | undefined;
  readonly setPages: (chatPanelId: string, pages: PersistedPages) => void;
  // a host teardown closes every page and leaves the saved pages as they were
  readonly retainingStates: () => boolean;
  readonly browserEnabled: () => boolean;
  // a blank page in the chat's human scope (core refuses it while the browser is off)
  readonly newPage: (chat: DesktopPanel) => Promise<void>;
  // core reopens the chat's saved pages, each carrying its id; answers the indexes it could not try because the browser was
  // off or did not start
  readonly restorePages: (chat: DesktopPanel, pages: PersistedPages) => Promise<readonly number[]>;
  readonly restoreFailed: (err: unknown) => void;
  // ShellService.openExternal, which opens only canonical http and https
  readonly openExternal: (url: string) => Promise<boolean>;
  // Open in system browser was refused or failed: one toast tells the user
  readonly openExternalFailed: () => void;
  readonly copy: (text: string) => Promise<void>;
  // a page view that held keyboard focus closed or hid; a hidden view keeps focus, so the owner moves it
  readonly focusAway: () => void;
  // Focus Next or Previous Part, from the editor part a focused page view belongs to
  readonly focusPart: (step: PartStep) => void;
  // a remote chat's typed address in its local form, forwarded and checked by the client-network guard; undefined when the
  // guard refused it, which the user was told
  readonly remoteAddress: (chat: DesktopPanel, url: string) => Promise<string | undefined>;
  // a remote chat's page on a forwarded port: the host and the address in the target's form, for the tab's chip
  readonly forwardedFrom: (chat: DesktopPanel, url: string) => ShellBrowserPage['forwardedFrom'];
  // the origins of the roots this local chat's view was granted, with each root's path (ServedRoots.mappings)
  readonly servedMappings: (chat: DesktopPanel) => readonly ServedMapping[];
}

// A saved page no restore has brought back this run, by its address and the id its tab order key names.
interface SavedPage {
  readonly url: string;
  readonly id: string;
}

// One chat's pages in tab order.
interface ChatPages {
  readonly pages: DesktopPanel[];
  // each page's id, saved with it (PersistedPages.ids), which its tab order key names
  readonly ids: Map<DesktopPanel, string>;
  // the saved pages that have not come back, in saved order, kept in panels.json after the open ones until a restore with the
  // browser on settles without them
  saved: SavedPage[];
  // the id of the saved page panels.json marks active, while it has not come back
  savedActive: string | undefined;
  // the ids a running restore handed out that no page named yet
  restoreIds: Set<string>;
  // the ids a browser restart handed out that no page named yet
  restartIds: Set<string>;
  // the page its tabs show first, and the one panels.json marks
  activePage: DesktopPanel | undefined;
  // a page tab was the active editor tab when the chat was last left, or core revealed one since: selecting the chat activates it
  shown: boolean;
  // a restore runs: restored pages arrive and leave the active editor tab alone
  restoring: boolean;
  // JSON of the pages last handed to setPages; a change that leaves them as they are writes nothing
  persisted: string | undefined;
}

/**
 * The selected chat's browser pages as editor tabs (D14): main's page views, placed on the page area the shell reports while
 * a page tab is the active editor tab. Switching chats swaps the pages, and each chat returns to the page it showed. A page
 * view takes keyboard focus from here only as a popup's focus follows its opener's (pageAdded, pageRemoved).
 */
export class BrowserTabs implements PagesHost {
  private readonly deps: BrowserTabsDeps;
  private readonly chats = new Map<DesktopPanel, ChatPages>();
  private selected: DesktopPanel | undefined;
  // a popup about to take keyboard focus: hiding its focused opener moves no focus away, which would land after it
  private focusTaker: DesktopPanel | undefined;
  // DIP rectangle of the active browser tab's page area; undefined while the shell shows none
  private bounds: Rectangle | undefined;
  // DIP corner radius of the card the page area sits in
  private radius = 0;
  // each page's latest typed address, so a remote one whose forward resolves after a later one navigates nothing
  private readonly typed = new WeakMap<DesktopPanel, number>();
  private typedCount = 0;

  constructor(deps: BrowserTabsDeps) {
    this.deps = deps;
  }

  /** The selected chat's pages as tabs, in order; none while the browser is off. */
  tabs(): ShellEditorTab[] {
    const chat = this.selected;
    const entry = chat && this.deps.browserEnabled() ? this.chats.get(chat) : undefined;
    return (entry?.pages ?? []).map((page) => {
      const observed = page.page!;
      const url = this.shownUrl(page).slice(0, MAX_BROWSER_URL_LENGTH);
      const forwardedFrom = chat && chat.authority !== 'local' && onLoopback(url) ? this.deps.forwardedFrom(chat, url) : undefined;
      return {
        id: page.panelId,
        kind: 'browser',
        title: page.title,
        displayPath: url,
        dirty: false,
        readOnly: false,
        conflict: false,
        browser: {
          url,
          loading: observed.loading,
          canGoBack: observed.canGoBack,
          canGoForward: observed.canGoForward,
          picking: observed.picking,
          ...(page.iconDataUrl !== undefined ? { iconDataUrl: page.iconDataUrl } : {}),
          ...(forwardedFrom ? { forwardedFrom } : {}),
        },
      };
    });
  }

  /** The active editor tab's page, while it is one of the selected chat's and the browser is on. */
  activePage(): DesktopPanel | undefined {
    return this.visiblePage(this.deps.editor.activeTabId());
  }

  focused(): boolean {
    return this.activePage()?.webContents.isFocused() ?? false;
  }

  /** Keyboard focus into the tab's page; false while its view is not shown (another tab active, no page area reported). */
  focusPage(tabId: string): boolean {
    const page = this.visiblePage(tabId);
    if (!page?.view.getVisible()) return false;
    page.webContents.focus();
    return true;
  }

  // A chat holding pages, or saved pages that have not come back, stays loaded.
  holdsPages(chat: DesktopPanel): boolean {
    const entry = this.chats.get(chat);
    return entry !== undefined && (entry.pages.length > 0 || entry.restoring || entry.saved.length > 0);
  }

  /**
   * A launch's saved pages of a chat, before its restore runs (restorePages): each keeps its saved id, or gets one, which only
   * the restored page that names it takes (DesktopPanel.restoreId), and its tab order key answers unknown until then.
   */
  restoreSaved(chat: DesktopPanel, saved: PersistedPages): void {
    if (saved.pages.length === 0) return;
    const entry = this.entryOf(chat);
    entry.saved = saved.pages.map((url, index) => ({ url, id: saved.ids?.[index] ?? randomUUID() }));
    entry.savedActive = saved.activePage === undefined ? undefined : entry.saved[saved.activePage]?.id;
    entry.restoring = true;
    entry.persisted = JSON.stringify(this.persistedPages(entry));
  }

  /**
   * Core reopens the chat's saved pages that have not come back, under their saved ids, without taking the active editor tab.
   * A page core could not try because the browser was off or did not start stays saved, its key unknown, until the next
   * restore (reconcile); one it tried and did not reopen is gone once the restore settles, so the editor drops its key.
   */
  async restorePages(chat: DesktopPanel): Promise<void> {
    const entry = this.chats.get(chat);
    if (!entry || chat.isDisposed) return;
    const request = entry.saved;
    if (request.length === 0) {
      this.settleRestore(entry, false);
      return;
    }
    const active = entry.activePage === undefined && entry.savedActive !== undefined ? request.findIndex((saved) => saved.id === entry.savedActive) : -1;
    entry.restoring = true;
    entry.restoreIds = new Set(request.map((saved) => saved.id));
    // a restore that failed never ran with the browser on, so it settles none of them
    let waiting: ReadonlySet<string> = new Set(entry.restoreIds);
    try {
      const deferred = await this.deps.restorePages(chat, { pages: request.map((saved) => saved.url), ids: request.map((saved) => saved.id), ...(active >= 0 ? { activePage: active } : {}) });
      waiting = new Set(deferred.flatMap((index) => request[index]?.id ?? []));
    } catch (err) {
      this.deps.restoreFailed(err);
    }
    if (this.chats.get(chat) !== entry) return;
    entry.saved = entry.saved.filter((saved) => waiting.has(saved.id));
    if (entry.savedActive !== undefined && !waiting.has(entry.savedActive)) entry.savedActive = undefined;
    this.settleRestore(entry, true);
    this.persist(chat);
  }

  // The restore of a chat settled: the ids it handed out are not handed out any more, and the editor drops the keys it left gone.
  private settleRestore(entry: ChatPages, changed: boolean): void {
    const settled = entry.restoring;
    entry.restoring = false;
    entry.restoreIds = new Set();
    if (settled || changed) this.deps.editor.browserTabsChanged();
  }

  /**
   * The restore a launch runs, for each chat whose saved pages have not come back, once the browser can take them: turned on,
   * or up after a launch that failed.
   */
  private reconcile(): void {
    if (!this.deps.browserEnabled()) return;
    for (const [chat, entry] of this.chats) if (!entry.restoring && entry.saved.length > 0) void this.restorePages(chat);
  }

  /**
   * A browser restart that reopens every chat's pages (a client certificate's rule): restart gets the id of each page view to
   * send core, and each id waits for the page core reopens for it, as a restore's saved ids do, until restart settles; a page
   * core did not reopen is gone then, so the editor drops its order key.
   */
  async restart(restart: (pageIds: Readonly<Record<string, string>>) => Promise<void>): Promise<void> {
    const pageIds: Record<string, string> = {};
    for (const entry of this.chats.values()) {
      for (const [page, id] of entry.ids) {
        pageIds[page.panelId] = id;
        entry.restartIds.add(id);
      }
    }
    try {
      await restart(pageIds);
    } finally {
      for (const entry of this.chats.values()) for (const id of Object.values(pageIds)) entry.restartIds.delete(id);
      this.deps.editor.browserTabsChanged();
    }
  }

  /** The tab order key of a page tab of the selected chat; undefined for any other tab. */
  orderKey(tabId: string): string | undefined {
    const page = this.visiblePage(tabId);
    const id = page && this.chats.get(page.chat!)?.ids.get(page);
    return id === undefined ? undefined : chatTabKey('page', page!.chat!.panelId, id);
  }

  // Unknown while the browser is off, while a chat's pages are restored or a restart reopens them, and for a saved page no
  // restore with the browser on has settled yet, which the restore turning the browser on runs (reconcile).
  holdsTabKey(key: string): boolean | undefined {
    const parsed = parseChatTabKey(key);
    if (parsed?.kind !== 'page' || !this.deps.browserEnabled()) return undefined;
    let entry: ChatPages | undefined;
    for (const [chat, candidate] of this.chats) if (chat.panelId === parsed.chatPanelId) entry = candidate;
    if (!entry || entry.restoring || entry.restartIds.has(parsed.item) || entry.saved.some((saved) => saved.id === parsed.item)) return undefined;
    for (const id of entry.ids.values()) if (id === parsed.item) return true;
    return false;
  }

  setBounds(bounds: Rectangle | undefined, radius = 0): void {
    this.bounds = bounds;
    this.radius = radius;
    this.layout();
  }

  // The active tab changed: a page tab becomes its chat's active page and the one page view shown.
  activeChanged(tabId: string | null): void {
    const page = this.visiblePage(tabId);
    if (page) {
      const chat = page.chat!;
      this.chats.get(chat)!.activePage = page;
      this.persist(chat);
    }
    this.layout();
  }

  close(tabId: string): void {
    this.pageOf(tabId).close();
  }

  // The browser feature was turned on or off: every page tab hides or shows with it, and turned on, the saved pages come back.
  enabledChanged(): void {
    const active = this.deps.editor.activeTabId();
    const entry = this.selected ? this.chats.get(this.selected) : undefined;
    this.deps.editor.browserTabsChanged();
    if (!this.deps.browserEnabled() && entry?.pages.some((page) => page.panelId === active)) this.deps.editor.leaveBrowserTab();
    this.layout();
    this.reconcile();
  }

  async action(tabId: string, action: BrowserAction): Promise<void> {
    const page = this.pageOf(tabId);
    const url = page.page!.url;
    switch (action) {
      case 'back':
        page.deliver({ type: 'goBack' });
        return;
      case 'forward':
        page.deliver({ type: 'goForward' });
        return;
      case 'reload':
        page.deliver({ type: 'reload' });
        return;
      case 'pickElement':
        page.deliver({ type: 'pickElement' });
        return;
      case 'devTools':
        page.deliver({ type: 'openDevTools' });
        return;
      case 'openExternal':
        if (!isHttpUrl(url) || !(await this.deps.openExternal(url))) this.deps.openExternalFailed();
        return;
      case 'copyUrl':
        if (url !== '') await this.deps.copy(this.shownUrl(page));
        return;
    }
  }

  /**
   * Navigates the page to the typed address; false, and nothing navigates, when isNavigableUrl refuses it, or for a remote
   * chat's page when the client-network guard does. A remote chat's address goes to its local forward first.
   */
  async navigate(tabId: string, raw: unknown): Promise<boolean> {
    const page = this.pageOf(tabId);
    if (!isTypedAddress(raw)) return false;
    const typed = ++this.typedCount;
    this.typed.set(page, typed);
    const chat = page.chat;
    if (!chat || chat.authority === 'local') {
      page.deliver({ type: 'navigate', url: raw.trim() });
      return true;
    }
    const local = await this.deps.remoteAddress(chat, typedAddress(raw)!.url);
    if (local === undefined || page.isDisposed || this.typed.get(page) !== typed) return false;
    page.deliver({ type: 'navigate', url: local });
    return true;
  }

  /**
   * New Browser Page, a user's command: the blank page's tab takes focus, so its address field is ready. A chat page's own
   * open browser names its chat, and opens nothing once another chat is selected.
   */
  async newPage(from?: DesktopPanel): Promise<void> {
    const chat = this.selected;
    if (!chat || (from !== undefined && from !== chat) || !this.deps.browserEnabled()) return;
    const ask = this.deps.editor.askFocus();
    await this.deps.newPage(chat);
    const page = this.activePage();
    if (page && this.selected === chat) this.deps.editor.focusTab(page.panelId, ask);
  }

  pageAdded(page: DesktopPanel): void {
    leavePageOnPartKeys(page.webContents, this.deps.focusPart);
    const chat = page.chat!;
    const entry = this.entryOf(chat);
    let after = page.opener ? entry.pages.indexOf(page.opener) : -1;
    // as Chrome places a tab after the tabs its opener opened before it
    while (after >= 0 && entry.pages[after + 1]?.opener === page.opener) after++;
    if (after >= 0) entry.pages.splice(after + 1, 0, page);
    else entry.pages.push(page);
    const restoreId = page.restoreId;
    const restored = restoreId !== undefined && entry.restoreIds.delete(restoreId);
    const taken = restored || (restoreId !== undefined && entry.restartIds.delete(restoreId));
    entry.ids.set(page, taken ? restoreId! : randomUUID());
    if (restored) {
      entry.saved = entry.saved.filter((saved) => saved.id !== restoreId);
      if (entry.savedActive === restoreId) entry.savedActive = undefined;
    }
    if (!entry.restoring || entry.activePage === undefined) entry.activePage = page;
    if (!entry.restoring) entry.shown = true;
    this.persist(chat);
    // As a browser focuses a popup opened from its focused window; an agent's click while the user works elsewhere takes none.
    const takesFocus = chat === this.selected && page.opener?.webContents.isFocused() === true;
    if (takesFocus) this.focusTaker = page;
    try {
      if (chat === this.selected) {
        this.deps.editor.browserTabsChanged();
        if (!entry.restoring && this.deps.browserEnabled()) this.deps.editor.activateBrowserTab(page.panelId, { showPane: true });
      }
      this.layout();
    } finally {
      this.focusTaker = undefined;
    }
    if (takesFocus) this.focusWhenReady(page);
    // this computer's browser is up, so saved pages a launch that failed could not reopen come back now
    if (chat.authority === 'local') this.reconcile();
  }

  // A view's focus holds only once its page is up (pageAdded runs before showPage loads it). Hiding the focused opener can leave
  // no view focused, so the popup takes focus then unless another view took it meanwhile or the window left.
  private focusWhenReady(page: DesktopPanel): void {
    page.webContents.once('dom-ready', () => {
      const opener = page.opener!;
      const focused = this.deps.focusedContents();
      if (focused !== undefined && focused !== opener.webContents) return;
      const window = this.deps.window;
      if (window.isDestroyed() || !window.isFocused() || window.isMinimized()) return;
      // a hidden view keeps focus, so a popup that no longer shows moves it out of its hidden opener
      if (!this.focusPage(page.panelId) && focused !== undefined && !opener.view.getVisible()) this.deps.focusAway();
    });
  }

  pageRemoved(page: DesktopPanel): void {
    const chat = page.chat!;
    // undefined while the chat itself closes
    const entry = this.chats.get(chat);
    const index = entry ? entry.pages.indexOf(page) : -1;
    if (!entry || index < 0) return;
    const hadFocus = !page.webContents.isDestroyed() && page.webContents.isFocused();
    const wasActive = chat === this.selected && this.deps.editor.activeTabId() === page.panelId;
    entry.pages.splice(index, 1);
    entry.ids.delete(page);
    // a popup hands back to its opener
    const back = page.opener && entry.pages.includes(page.opener) ? page.opener : undefined;
    if (entry.activePage === page) entry.activePage = back ?? entry.pages[Math.min(index, entry.pages.length - 1)];
    if (entry.pages.length === 0) entry.shown = false;
    this.persist(chat);
    if (chat === this.selected) {
      this.deps.editor.browserTabsChanged();
      if (wasActive && entry.activePage) this.deps.editor.activateBrowserTab(entry.activePage.panelId, { showPane: true });
      else if (wasActive) this.deps.editor.leaveBrowserTab();
    }
    this.layout();
    if (!hadFocus) return;
    if (!back || !this.focusPage(back.panelId)) this.deps.focusAway();
  }

  pageChanged(page: DesktopPanel): void {
    const chat = page.chat!;
    if (!this.chats.has(chat)) return;
    this.persist(chat);
    if (chat === this.selected) this.deps.editor.browserTabsChanged();
  }

  // Core revealed a page: its tab is the chat's active one, activated now when the chat is selected; a restore leaves it at that.
  pageRevealed(page: DesktopPanel): void {
    const chat = page.chat!;
    const entry = this.chats.get(chat);
    if (!entry?.pages.includes(page)) return;
    entry.activePage = page;
    this.persist(chat);
    if (entry.restoring) return;
    entry.shown = true;
    if (chat === this.selected && this.deps.browserEnabled()) this.deps.editor.activateBrowserTab(page.panelId, { showPane: true });
  }

  // The swap (D14): the chat left keeps whether a page tab was active, and the chat selected shows its page again; layoutDecided:
  // the chat's saved layout decided whether the editor pane shows, so activating its page leaves the pane as it is.
  chatSelected(chat: DesktopPanel | undefined, { layoutDecided }: { readonly layoutDecided: boolean } = { layoutDecided: false }): void {
    const previous = this.selected;
    if (previous === chat) return;
    const active = this.deps.editor.activeTabId();
    const left = previous ? this.chats.get(previous) : undefined;
    const leftShowing = left?.pages.some((page) => page.panelId === active) ?? false;
    if (left) left.shown = leftShowing;
    this.selected = chat;
    const entry = chat ? this.chats.get(chat) : undefined;
    this.deps.editor.browserTabsChanged();
    if (entry?.shown && entry.activePage && this.deps.browserEnabled()) this.deps.editor.activateBrowserTab(entry.activePage.panelId, { showPane: !layoutDecided });
    else if (leftShowing) this.deps.editor.leaveBrowserTab();
    this.layout();
  }

  // A page never outlives its chat.
  chatClosed(chat: DesktopPanel): void {
    if (chat === this.selected) this.chatSelected(undefined);
    const entry = this.chats.get(chat);
    this.chats.delete(chat);
    if (!entry) return;
    const hadFocus = entry.pages.some((page) => !page.webContents.isDestroyed() && page.webContents.isFocused());
    for (const page of [...entry.pages]) page.close();
    if (hadFocus) this.deps.focusAway();
  }

  private entryOf(chat: DesktopPanel): ChatPages {
    let entry = this.chats.get(chat);
    if (!entry) {
      entry = { pages: [], ids: new Map(), saved: [], savedActive: undefined, restoreIds: new Set(), restartIds: new Set(), activePage: undefined, shown: false, restoring: false, persisted: undefined };
      this.chats.set(chat, entry);
    }
    return entry;
  }

  private visiblePage(tabId: string | null): DesktopPanel | undefined {
    if (tabId === null || !this.selected || !this.deps.browserEnabled()) return undefined;
    return this.chats.get(this.selected)?.pages.find((page) => page.panelId === tabId);
  }

  // A tab id from the shell names one of the selected chat's pages, or nothing.
  private pageOf(tabId: string): DesktopPanel {
    const page = this.visiblePage(tabId);
    if (!page) throw new Error('Unknown page');
    return page;
  }

  private persist(chat: DesktopPanel): void {
    const entry = this.chats.get(chat);
    if (!entry || this.deps.retainingStates()) return;
    const pages = this.persistedPages(entry);
    const persisted = JSON.stringify(pages);
    if (persisted === entry.persisted) return;
    entry.persisted = persisted;
    this.deps.setPages(chat.panelId, pages);
  }

  // The open pages, then the saved ones that have not come back.
  private persistedPages(entry: ChatPages): PersistedPages {
    const open = entry.activePage ? entry.pages.indexOf(entry.activePage) : -1;
    const saved = entry.savedActive === undefined ? -1 : entry.saved.findIndex((page) => page.id === entry.savedActive);
    const active = open >= 0 ? open : saved >= 0 ? entry.pages.length + saved : -1;
    return {
      pages: [...entry.pages.map((page) => this.shownUrl(page)), ...entry.saved.map((page) => page.url)],
      ids: [...entry.pages.map((page) => entry.ids.get(page)!), ...entry.saved.map((page) => page.id)],
      ...(active >= 0 ? { activePage: active } : {}),
    };
  }

  // A local chat's page on an origin its own view was granted as its file:// address, which a restore reopens through the chat's
  // own roots; any other address as loaded, another chat's served origin and a user's own loopback server included.
  private shownUrl(page: DesktopPanel): string {
    const url = page.page!.url;
    const chat = page.chat;
    if (chat?.authority !== 'local' || !URL.canParse(url)) return url;
    const mappings = this.deps.servedMappings(chat);
    const { origin } = new URL(url);
    return mappings.some((mapping) => mapping.origin === origin) ? servedToFile(url, mappings) : url;
  }

  // The shell's report can lag a resize by a frame, so a page view never extends past the window.
  private area(): Rectangle | undefined {
    const reported = this.bounds;
    if (!reported || this.deps.window.isDestroyed()) return undefined;
    const { width, height } = this.deps.window.getContentBounds();
    const x = Math.min(reported.x, width);
    const y = Math.min(reported.y, height);
    const area = { x, y, width: Math.min(reported.width, width - x), height: Math.min(reported.height, height - y) };
    return area.width > 0 && area.height > 0 ? area : undefined;
  }

  // Only the active page tab's view shows, and only over the page area the shell reports.
  private layout(): void {
    const area = this.area();
    const shown = area ? this.activePage() : undefined;
    let lostFocus = false;
    for (const entry of this.chats.values()) {
      for (const page of entry.pages) {
        const visible = page === shown;
        if (visible) {
          page.view.setBounds(area!);
          page.view.setBorderRadius(this.radius);
        }
        if (page.view.getVisible() === visible) continue;
        lostFocus ||= !visible && !page.webContents.isDestroyed() && page.webContents.isFocused();
        page.view.setVisible(visible);
        page.fireViewState();
      }
    }
    if (lostFocus && this.focusTaker === undefined) this.deps.focusAway();
  }
}
