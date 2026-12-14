import { promises as fsp } from 'fs';
import { join } from 'path';
import { get as httpGet } from 'http';
import { localProfileDir, remoteProfileDir } from './profile-dirs';
import type { Platform } from '../../platform/platform';
import type { PanelHost } from '../../platform/window-service';
import type { Disposable } from '../../platform/disposable';
import type { BrowserContext, Page, CDPSession, Dialog, Request } from 'patchright';
import { launchBrowserContext } from './launcher';
import { REMOTE_CONTEXT_CHROME_ARGS, startClientNetworkProxy, type ClientNetworkProxy } from './client-network-proxy';
import { CLOSED_CLIENT_NETWORK, type ClientNetworkPolicy } from './client-network-policy';
import { PageController } from './page-controller';
import { BrowserPanel, type NavigationState, type SavedPageState } from './browser-panel';
import { ScreencastHealth } from './screencast-health';
import { ConsoleCollector, NetworkCollector } from './collectors';
import { ElementPicker } from './element-picker';
import {
  buildConsoleBridgeScript,
  buildCursorObserverScript,
  buildTitleObserverScript,
  createBindingName,
  isolatedBridgeInstaller,
} from './page-scripts';
import { fetchIconPinned, fetchIconThroughContext, resolveFavicon } from './favicon';
import { agentNavigationRefusal, isNavigableUrl } from './net-guard';
import { grantRefusalMessage, installPageNetworkGuard, redirectRefusalMessage, type PageNetworkGuard } from './page-network-guard';
import { httpFallbackUrl } from './https-fallback';
import { keyDownType } from './key-dispatch';
import { typedAddress } from '../../shared/typed-address';
import { isFileUrl, isServedGrantHost } from '../../shared/served-file-url';
import { loadedFileUrl } from './loaded-file-url';
import { DownloadManager } from './downloads';
import { writeLaunchPreferences } from './client-certificate-rules';
import { isClientCertificateOrigin, namesCertificate, type ClientCertificateFilter } from '../../shared/client-certificate';
import { InterceptManager } from './intercept';
import { ScreencastController, MAX_DEVICE_SCALE } from './screencast';
import { BrowserAgentScope, type ScopeTabInfo } from './agent-scope';
import { log } from '../logger';
import { l } from '../l10n';
import { browserUnavailableReason, userScopeRemote } from '../user-scope';
import { LocalizedError } from '../../shared/localized-text';
import { clampWholeNumber, MIB, UPLOAD_FOLDER_MAX_ENTRIES, UPLOAD_FOLDER_MAX_ENTRIES_SETTING, UPLOAD_FOLDER_MAX_SIZE, UPLOAD_FOLDER_MAX_SIZE_SETTING } from '../../shared/types/constants';
import type { BrowserSessionState, InterceptRule, RedactedInterceptRule } from './types';
import type { ElementAttachment, ConsoleEntry, NetworkError, DownloadEntry, BrowserDialogRecord } from '../../shared/types/browser';

export { BrowserAgentScope } from './agent-scope';
export type { ScopeTabInfo } from './agent-scope';

/**
 * A chat's served project, design and granted folder pages: which grant origins it holds, how they map back to their file:
 * addresses and reopen (`ChatServedFiles`; a remote chat's view proxy, its origins as main sent them).
 */
export interface ChatServedPages {
  /** The file: address of a URL served on one of the chat's origins, any other URL unchanged. */
  toFile(url: string): string;
  /** A fresh one-time served URL for a file: address of the chat's roots, or why it does not reopen. */
  restoreTarget(url: string): Promise<{ readonly url: string } | { readonly refused: string }>;
  /** Whether the served grant origin (http://<label>.localhost:<port>) is one of the chat's own. */
  ownsOrigin(origin: string): boolean;
}

/** How a page names its chat in the state a VS Code window reload restores it from: the chat webview's `ready.panelToken`. */
export interface BrowserChatOwners {
  /** The token of the chat's webview, undefined until its first `ready` was handled. */
  tokenOf(chat: PanelHost): string | undefined;
  /** The open chat whose webview readied with `token`. */
  readiedChat(token: string): PanelHost | undefined;
  /** Fires when a chat's first `ready` was handled. */
  onDidChange(listener: () => void): Disposable;
}
export { DOWNLOAD_MAX_BYTES, DOWNLOAD_LAUNCH_MAX_BYTES } from './downloads';
export { PickCancelledError } from './element-picker';
export { STREAM_JPEG_QUALITY, TOOL_JPEG_QUALITY, MAX_DEVICE_SCALE, FRAME_ACK_FALLBACK_MS } from './screencast';

interface ChatPagesToReopen {
  readonly chat: PanelHost;
  readonly urls: string[];
  active: number | undefined;
  // index-aligned with urls
  readonly ids: Array<string | undefined>;
}

/**
 * Per-page state. Each open browser tab is its own VS Code editor tab: the Playwright page, its
 * leak-free CDP session, the PageController facade, the element picker, and the dedicated BrowserPanel
 * (WebviewPanel) that renders THIS page. Screencast follows the panel's visibility, so the last frame
 * and the CDP viewport are tracked per page (panels can differ in size under split view). The favicon
 * token guards this page's icon against a superseded same-page navigation.
 *
 * `ownerScopeId` attributes the tab to the agent scope that opened it (its chat's human scope for the main
 * agent + human, or a subagent/team-agent id) so per-agent tab isolation and success-only auto-close
 * work. The console/network collectors are per-tab (each tab records into its OWN buffers, unconditional
 * of which tab the human is watching), and `pendingUploadPaths` stages this tab's next native chooser.
 */
interface PageEntry {
  page: Page;
  session: CDPSession;
  controller: PageController;
  guard: PageNetworkGuard;
  picker: ElementPicker;
  panel: BrowserPanel;
  /** The last address the main frame loaded; Chromium's error page never replaces it. */
  lastUrl: string | null;
  /** The main frame's last navigation request that failed, until the next main-frame commit. */
  failedLoadUrl: string | null;
  /** The address Chromium's error page stands for while it is shown; the address bar shows it, as Chrome's omnibox does. */
  unreachableUrl: string | null;
  lastTitle: string | null;
  lastFrame: { bytes: Buffer; deviceWidth: number; deviceHeight: number } | null;
  /** Last cursor the page pushed. The cursor binding is push-only, so without remembering it a
   *  re-shown panel would keep the default cursor until the next mouse move. */
  lastCursor: string | null;
  /** This panel is visible and should be streaming. `ready` is asynchronous, so the panel can be
   *  hidden again between the webview posting it and the host handling it; the ready handler consults
   *  this rather than starting a stream into a webview that is already gone. */
  wantsStream: boolean;
  /** The one screencast frame pushed to this panel and not yet acked back to Chromium. See
   *  {@link BrowserService.releasePendingAck} for the state machine that owns this field. */
  pendingAck: { sessionId: number; frameId: number; timer: ReturnType<typeof setTimeout> } | null;
  /** Monotonic frame id allocator; pairs a pushed frame with its `frameRendered` reply. */
  nextFrameId: number;
  /** This tab's OWN stall detector. Per-entry, not service-level: under split view several panels are
   *  visible and streaming at once, and `activePage` only tracks which one the human is focused on. */
  health: ScreencastHealth;
  watchdogFailureStreak: number;
  /** Watchdog ticks this entry must sit out before its next restart attempt. Counted in TICKS, not
   *  wall-clock: the watchdog can only ever act on a tick, so a millisecond deadline that happens to
   *  be an exact multiple of the interval races the tick it is supposed to permit. See
   *  {@link BrowserService.startWatchdog}. */
  watchdogSkipTicks: number;
  /** Debounces this tab's ack-failure-triggered screencast restart. Per-entry so a failure on one tab
   *  never swallows another tab's restart. */
  ackRestartTimer: ReturnType<typeof setTimeout> | null;
  viewport: { width: number; height: number; dpr: number };
  faviconToken: number;
  ownerScopeId: string;
  /** The chat panel that owns this page, fixed at registration. Separate from `ownerScopeId` because a
   *  subagent scope dies while the tabs it kept stay open in its chat. */
  readonly chat: PanelHost;
  /** The page that opened this popup, when it was registered in the same chat. */
  readonly openerPage: Page | undefined;
  /** Back/forward availability and whether the main frame is loading, for a host that draws the chrome. */
  navigation: NavigationState;
  /** HTTP status of the main frame's last navigation response. Chromium sends that response before it answers Page.navigate. */
  documentStatus: number | undefined;
  /** Damocles closed the page or released it; Chromium may still report its requests failing while it closes. */
  closing: boolean;
  consoleCollector: ConsoleCollector;
  networkCollector: NetworkCollector;
  /** Dialogs auto-answered on this tab, bounded at {@link DIALOGS_MAX} (oldest dropped). */
  dialogs: BrowserDialogRecord[];
  /** How many LEADING records have already been reported to the agent. A count, not an index, so the
   *  ring buffer's `shift()` can keep it aligned by decrementing it. */
  dialogsReportedUpTo: number;
  pendingUploadPaths: string[] | null;
  /** The folders holding this tab's folder-upload copies, which Chrome reads lazily by path; removed when the tab or browser closes. */
  uploadCopies: string[];
  /** Serializes this tab's resizes. `resizeEntry` performs several sequential awaits, so two
   *  overlapping invocations could interleave such that the earlier one's `stopScreencast` lands after
   *  the later one's `startScreencast`, leaving the stream dead. Latest-wins trailing run. */
  resizeChain: Promise<void>;
}

interface ScopeState {
  currentPage: Page | null;
  /** The chat panel whose agents use this scope; a scope made with none owns no page. */
  readonly chat: PanelHost | undefined;
}

interface PageOwner {
  readonly scopeId: string;
  readonly chat: PanelHost | undefined;
  readonly openerPage?: Page;
}

interface CdpPageJson {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

/** How long a DevTools endpoint probe may take before it is abandoned. */
const DEVTOOLS_PROBE_TIMEOUT_MS = 2_000;
/** Ceiling on a DevTools endpoint response. `/json` lists every target, so it is not tiny — but it is
 *  also not unbounded, and the process answering may not be Chrome at all. */
const DEVTOOLS_PROBE_MAX_BYTES = 1024 * 1024;

/**
 * GET and parse JSON from the local DevTools endpoint, under a hard time and size bound.
 *
 * BOUNDED BECAUSE THE CALLER HAS ALREADY DECLARED THE PORT SUSPECT. `DevToolsActivePort` survives a
 * crashed launch, so the port it names may now belong to an unrelated local process — which is exactly
 * why the probe exists. An unbounded, untimed request to a port we suspect is not ours hangs
 * `openDevToolsFor` forever the moment that process accepts the connection and never answers, or
 * answers with an endless stream.
 */
function fetchJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > DEVTOOLS_PROBE_MAX_BYTES) {
          req.destroy(new Error(`DevTools endpoint response exceeded ${DEVTOOLS_PROBE_MAX_BYTES} bytes`));
        }
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body) as T);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.setTimeout(DEVTOOLS_PROBE_TIMEOUT_MS, () => {
      req.destroy(new Error(`DevTools endpoint did not respond within ${DEVTOOLS_PROBE_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
  });
}

const GET_SELECTED_TEXT_EXPR = `(() => {
  const el = document.activeElement;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.selectionStart === 'number') {
    return el.value.substring(el.selectionStart, el.selectionEnd);
  }
  return window.getSelection().toString();
})()`;

/**
 * Host-side bounds on the page bridge. Each mirrors an in-page cap that a hostile page can edit out,
 * so these are the ones that actually hold. Sized above the in-page values, so a well-behaved page is
 * never clipped twice and a breach of these is unambiguously a page misbehaving.
 */
const BRIDGE_PAYLOAD_MAX_CHARS = 256 * 1024;
const BRIDGE_DOC_ID_MAX_CHARS = 64;
const BRIDGE_TRACKED_DOCS_MAX = 200;
const BRIDGE_CURSOR_MAX_CHARS = 64;
const BRIDGE_TITLE_MAX_CHARS = 300;
/** Console entries accepted from ONE bridge batch (in-page `MAX_QUEUE` is 50, plus an overflow note). */
const BRIDGE_CONSOLE_BATCH_MAX = 64;
/** A level is one of six known words; the cap only stops a forged one from being unbounded. */
const BRIDGE_CONSOLE_LEVEL_MAX_CHARS = 16;
/** Console batches a page sends before it is registered that are kept for it, the newest ones. */
const BRIDGE_EARLY_CONSOLE_BATCHES = 8;

// A page's bridge reports from before its registration ended: its latest title and cursor and its newest console batches.
interface EarlyBridgeReports {
  title?: string;
  cursor?: string;
  readonly console: string[];
}

// Origin only: a URL's path and query can carry tokens, and a served grant's host is one.
function navigationOrigin(url: string): string {
  if (!URL.canParse(url)) return 'an unparseable address';
  const parsed = new URL(url);
  if (isServedGrantHost(parsed.hostname)) return `a served page on port ${parsed.port}`;
  return parsed.origin === 'null' ? parsed.protocol : parsed.origin;
}

function logFailedNavigation(url: string, errorText: string): void {
  log(`[Browser] Navigation to ${navigationOrigin(url)} did not load (${errorText})`);
}

// The URL Chromium commits its own error page at.
const CHROME_ERROR_PAGE_PREFIX = 'chrome-error://';

// The address a page's address bar and tab show.
function shownUrl(entry: { lastUrl: string | null; unreachableUrl: string | null }): string | null {
  return entry.unreachableUrl ?? entry.lastUrl;
}

/**
 * The context's default user agent with HeadlessChrome rewritten to Chrome, or null when it needs no rewrite. Read
 * over a browser-level CDP session, so no page's JS runs and a page stalled on a dialog cannot hold it up.
 */
async function readCleanUserAgent(context: BrowserContext): Promise<string | null> {
  try {
    // Null only for an Android or Electron context, never for a launched Chromium.
    const session = await context.browser()!.newBrowserCDPSession();
    try {
      const { userAgent } = await session.send('Browser.getVersion');
      return userAgent.includes('HeadlessChrome') ? userAgent.replace(/HeadlessChrome/g, 'Chrome') : null;
    } finally {
      await session.detach();
    }
  } catch (err) {
    log(`[Browser] Reading the browser's user agent failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

// Chromium's answer to a 4xx/5xx response with an empty body, for which it shows its own "HTTP ERROR" page.
const HTTP_RESPONSE_CODE_FAILURE = 'net::ERR_HTTP_RESPONSE_CODE_FAILURE';

/** A navigation that loaded no page, as Playwright's page.goto rejects: a net error (net::ERR_*) or a download. */
class NavigationFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NavigationFailedError';
  }
}

/**
 * Installs Damocles' context-level cursor, title and console observers: the three `exposeBinding`
 * endpoints and the matching init scripts. Extracted so the exact same install path is shared by
 * `launchAndAdopt` and the env-gated integration test (which asserts the observers still fire
 * alongside an active intercept route) — the test drives the REAL scripts rather than duplicating
 * their text. The init scripts run in every current and future page/frame under Patchright (which
 * injects at the HTML-request level, no Runtime.enable).
 *
 * Each binding gets a fresh random name per launch, and the names exist only as locals here: nothing
 * stores, logs or persists them, so no page can find a Damocles-attributable global. `exposeBinding`
 * must precede its `addInitScript` so `globalThis[name]` already exists when our script relocates it.
 *
 * Everything arriving here is page-controlled. The main-world half of the bridge runs in the page's
 * own realm, so its caps and its `kind` tags are the page's to edit — a page that recovers the channel
 * dispatches straight at the isolated listener. Validation and bounding therefore live here, on the
 * host, where the page has no reach. The in-page caps stay as a first line that keeps the common case
 * cheap; this is the one that holds.
 */
export async function installContextObservers(
  context: BrowserContext,
  handlers: {
    onCursor: (page: Page | undefined, cursor: string) => void;
    onTitle: (page: Page | undefined, title: string) => void;
    onConsole: (page: Page | undefined, payloadJson: string) => void;
  },
): Promise<void> {
  const binding = createBindingName();
  const channel = createBindingName();
  // Independent of `channel`: the once-guard registry key is the one bridge name a page can enumerate
  // (via Object.getOwnPropertySymbols), so deriving it from the channel would hand the channel over.
  const guardKey = createBindingName();
  // A page can replay a payload it captured, and the main world re-dispatches its replay buffer on every
  // `_ready`. Envelope ids make both harmless: `doc` is per-document, `seq` is monotonic within it, so
  // anything not strictly newer than what this document has already delivered is dropped.
  const lastSeqByDoc = new Map<string, number>();
  // ONE binding and ONE channel for all three observers. Three of each would be three DOM listeners
  // and three globals for a page to notice; the payload's `kind` tag separates them instead.
  await context.exposeBinding(binding, (source, raw: unknown) => {
    if (typeof raw !== 'string' || raw.length > BRIDGE_PAYLOAD_MAX_CHARS) {
      log('[Browser] Page bridge payload was not a bounded string — ignored.');
      return;
    }
    let message: { doc?: unknown; seq?: unknown; kind?: unknown; value?: unknown };
    try {
      message = JSON.parse(raw) as { doc?: unknown; seq?: unknown; kind?: unknown; value?: unknown };
    } catch (err) {
      log(`[Browser] Page bridge payload parse failed — ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (typeof message.doc !== 'string' || message.doc.length > BRIDGE_DOC_ID_MAX_CHARS || typeof message.seq !== 'number') {
      log('[Browser] Page bridge envelope was malformed — ignored.');
      return;
    }
    const seen = lastSeqByDoc.get(message.doc);
    if (seen !== undefined && message.seq <= seen) return;
    lastSeqByDoc.set(message.doc, message.seq);
    // Documents come and go for the life of the context, so the dedup map is itself a growth surface.
    if (lastSeqByDoc.size > BRIDGE_TRACKED_DOCS_MAX) {
      // Map preserves insertion order, so the oldest document is the first key.
      lastSeqByDoc.delete(lastSeqByDoc.keys().next().value!);
    }
    if (message.kind === 'cursor' && typeof message.value === 'string') {
      handlers.onCursor(source.page, message.value.slice(0, BRIDGE_CURSOR_MAX_CHARS));
    } else if (message.kind === 'title' && typeof message.value === 'string') {
      // The title becomes the editor TAB LABEL, so an unbounded one is a VS Code UI problem, and a
      // newline would let a page forge what looks like separate UI text.
      handlers.onTitle(source.page, message.value.replace(/[\r\n]+/g, ' ').slice(0, BRIDGE_TITLE_MAX_CHARS));
    } else if (message.kind === 'console') {
      handlers.onConsole(source.page, JSON.stringify(message.value));
    } else {
      log('[Browser] Page bridge payload had an unknown kind — ignored.');
    }
  });
  await context.addInitScript(buildCursorObserverScript(channel, guardKey));
  await context.addInitScript(buildTitleObserverScript(channel, guardKey));
  await context.addInitScript(buildConsoleBridgeScript(channel, guardKey));

  // The isolated-world half installs itself for the life of the context, rather than handing the
  // caller a token it must remember to re-apply per page and per navigation. That obligation is
  // invisible at the call site and silently yields a bridge that works only on a page's FIRST
  // document — the exact defect this rewrite fixes, which two of this function's three call sites
  // had already made.
  const install = (page: Page): void => {
    void page.evaluate(isolatedBridgeInstaller(), { binding, channel, guardKey }).catch((err) => {
      // A page that navigates or closes mid-install simply gets the next one; anything else is worth
      // seeing, because a persistently failing install means a silently deaf bridge.
      if (page.isClosed()) return;
      log(`[Browser] Isolated bridge install failed — ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  const tracked = new WeakSet<Page>();
  const track = (page: Page): void => {
    if (tracked.has(page)) return;
    tracked.add(page);
    install(page);
    // A new document is a new isolated world, so the listener must be reinstalled. `addInitScript`
    // cannot do this: init scripts run in the MAIN world, which never holds the binding.
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) install(page);
    });
    // Patchright can surface a popup only through its opener's 'popup' event.
    page.on('popup', track);
  };
  for (const page of context.pages()) track(page);
  context.on('page', track);
}

/** Local chats' profile. */
/** The folder of a browser profile's folder-upload copies, which the browser's own launch sweeps. */
function uploadCopiesRoot(userDataDir: string): string {
  return join(userDataDir, 'damocles-uploads');
}

// Copies hold only regular files and folders Damocles made, so the removal follows no link; one Chrome still holds stays for the next launch's sweep.
async function removeUploadCopies(folders: readonly string[]): Promise<void> {
  await Promise.all(folders.map((folder) => fsp.rm(folder, { recursive: true, force: true }).catch((err: unknown) =>
    log(`[Browser] A folder-upload copy could not be removed (${folder}) — ${err instanceof Error ? err.message : String(err)}`))));
}

export { localProfileDir, remoteProfileDir };

// Ring-buffer cap for auto-answered dialogs retained per tab.
const DIALOGS_MAX = 20;

/** Cap on a stored dialog message. The PAGE controls this string entirely and it is re-emitted into
 *  the model context on every snapshot, so 20 unbounded messages is an unbounded context cost. */
const DIALOG_MESSAGE_MAX = 200;

function jsButtonToCdp(button: number): 'left' | 'middle' | 'right' | 'none' {
  if (button === 0) return 'left';
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'none';
}

export class BrowserService {
  private readonly platform: Platform;
  private readonly profileDir: string | undefined;
  private readonly network: (() => Promise<{ server: string; args: readonly string[] }>) | undefined;

  /** profileDir: this context's own profile (BrowserServices gives each authority one); network: a remote authority's proxy. */
  constructor(platform: Platform, options: { readonly profileDir?: string; readonly network?: () => Promise<{ server: string; args: readonly string[] }> } = {}) {
    this.platform = platform;
    this.profileDir = options.profileDir;
    this.network = options.network;
    // a remote authority's downloads stay inside its profile, so pruning never reaches another context's live launch
    this.downloadManager = new DownloadManager(...(options.profileDir !== undefined ? [join(options.profileDir, 'damocles-downloads')] : []));
  }

  private state: BrowserSessionState = 'disconnected';
  private currentUrl: string | null = null;
  private context: BrowserContext | null = null;
  // Human screencast-panel focus ONLY (which tab the live screencast/watchdog/favicon key off). It is
  // NO LONGER what agent tools read — each scope tracks its own current tab (see `scopes`). Set by panel
  // visibility / presentPanel / a human-driven reveal; NEVER moves a scope's current tab (decision #2).
  private activePage: Page | null = null;
  private pages = new Map<Page, PageEntry>();
  // Per-agent scope registry: id → its current tab. Each chat's human scope is registered on first use;
  // subagent/team scopes are added on demand (createAgentScope) and removed on agent completion
  // (disposeScope). Globally-unique ids never collide on the one shared service.
  private scopes = new Map<string, ScopeState>();
  // Each chat panel's main agent + human share this chat's own scope. Registered for the chat's lifetime and kept across teardown.
  private readonly chatScopeIds = new Map<PanelHost, string>();
  private nextChatScope = 0;
  // A page that registers for a closed chat is closed instead of shown.
  private readonly releasedChats = new WeakSet<PanelHost>();
  // Chats whose dispose releases them here, each hooked once.
  private readonly watchedChats = new WeakSet<PanelHost>();
  // The owner an explicit opener claimed, read by a racing context.on('page') registration before it
  // resolves an owner itself, so the page's panel opens beside the right chat.
  private readonly explicitOwners = new WeakMap<Page, string>();
  // The saved id a restore named for the page it opened, set before the page registers and carried by its panel.
  private readonly restoreIds = new WeakMap<Page, string>();
  // In-flight page registrations keyed by Page. A single popup can surface via BOTH context.on('page')
  // and page.on('popup'), and an explicit openNewTab races context.on('page') for its own page; sharing
  // one registration promise per page keeps registerPage idempotent (one CDPSession, one listener set).
  private pendingRegistrations = new Map<Page, Promise<PageEntry | null>>();
  // A popup's first title can arrive while it still registers (it waits for its opener), and the title observer reports
  // only changes, so reports from a page with no entry yet are held until its registration replays or drops them.
  private earlyBridgeReports = new WeakMap<Page, EarlyBridgeReports>();
  private userDataDir: string | null = null;
  // The editor column the browser tabs live in. Captured from the first tab and reused for the rest, so
  // every browser tab groups together (the "group with active editor" placement).
  private browserColumn: number | undefined = undefined;
  private chatOwners: BrowserChatOwners | undefined;
  private chatOwnersSubscription: Disposable | undefined;
  // Pages a VS Code window reload restored whose chat has not readied yet, each with its chat's token. Kept for the window's
  // life: a background chat tab, and the sidebar, ready only once shown.
  private pendingRestores: Array<{ readonly url: string; readonly owner: string }> = [];
  // Each chat's restore tail, so one chat's restores open their tabs, and reveal their active one, in the order they were asked.
  private readonly restoreChains = new WeakMap<PanelHost, Promise<void>>();
  // The page an element pick armed through pickElement, until that pick settles.
  private armedPick: PageEntry | null = null;
  private broadcastToChat: ((element: ElementAttachment, chat: PanelHost) => void) | null = null;
  // The live context's one user-agent read, started at launch: the clean user agent to apply, or null when none is needed.
  private userAgentCheck: Promise<string | null> | null = null;
  // Most-recent viewport, used to size the NEXT launch context. Deliberately NOT used to seed a new
  // page: it tracks the last resize of whichever tab was resized last, which is a size that page never
  // had.
  private viewport: { width: number; height: number; dpr: number } = { width: 1920, height: 1080, dpr: 1 };
  // The viewport the LIVE context was launched with — the size Playwright actually applies to every
  // page it creates, and therefore the only honest seed for a tab that has not been resized yet.
  private launchViewport: { width: number; height: number; dpr: number } = { width: 1920, height: 1080, dpr: 1 };
  private readonly screencast = new ScreencastController(
    () => this.pages.values(),
    () => this.isConnected(),
    (entry) => this.pages.has(entry.page),
  );
  private iconCacheDir: string | null = null;
  private openChain: Promise<void> = Promise.resolve();
  private closing = false;
  // set by dispose(): nothing launches again, and a launch still in flight closes the context it gets
  private disposed = false;
  private readonly downloadManager: DownloadManager;
  // Active network-interception rules (BrowserIntercept), each its chat's, cleared on cleanup() (close + dispose).
  private readonly interceptManager = new InterceptManager(
    () => this.context,
    (page) => this.pageChat(page),
    (chat, origin) => this.servedPages.get(chat)?.ownsOrigin(origin) === true,
  );
  // The certificate Chrome sends each origin without asking, chosen by the user in this app session; never persisted.
  private readonly clientCertificateRules = new Map<string, ClientCertificateFilter>();
  // each chat's served pages: the grant origins its pages may reach, and for a local chat the reopen a relaunch of the browser
  // alone needs, as a restart of the app does
  private readonly servedPages = new Map<PanelHost, ChatServedPages>();

  /** Registers `chat`'s served pages until the returned binding is disposed. */
  bindServedPages(chat: PanelHost, pages: ChatServedPages): { dispose(): void } {
    this.servedPages.set(chat, pages);
    return { dispose: () => { if (this.servedPages.get(chat) === pages) this.servedPages.delete(chat); } };
  }

  /** The panel manager's chats, which a page names in its saved state and a restored page reopens into. */
  setChatOwners(owners: BrowserChatOwners): void {
    this.chatOwnersSubscription?.dispose();
    this.chatOwners = owners;
    this.chatOwnersSubscription = owners.onDidChange(() => {
      this.settleRestores().catch((err) => log(`[Browser] Restoring a page into its chat failed — ${err instanceof Error ? err.message : String(err)}`));
    });
  }

  isConnected(): boolean {
    return this.state === 'connected';
  }

  private getActiveEntry(): PageEntry | null {
    if (!this.activePage) return null;
    return this.pages.get(this.activePage) ?? null;
  }

  getCdp(): PageController | null {
    return this.getActiveEntry()?.controller ?? null;
  }

  getActivePage(): Page | null {
    return this.activePage;
  }

  getCurrentUrl(): string | null {
    return this.currentUrl;
  }

  // ── Per-agent scope machinery ─────────────────────────────────────────────────────────────────

  /** Register the scope id (if new) and return a thin handle over this service for it. This is the ONLY
   *  place a registry entry is born — see {@link setScopeCurrentPage}. Idempotent, so a rebuild (per
   *  session / per subagent spawn / per team agent) reuses the entry. A chat's human scope comes from {@link chatScope}. */
  createAgentScope(id: string, chat?: PanelHost): BrowserAgentScope {
    // a closed chat's late scope registers nothing, so every call on it fails as disposed
    if (chat && this.releasedChats.has(chat)) return new BrowserAgentScope(this, id);
    if (!this.scopes.has(id)) this.scopes.set(id, { currentPage: null, chat });
    // a remote chat's agent may build its scope before the chat's own, and the chat's close still ends its pages and rules
    if (chat) this.watchChat(chat);
    return new BrowserAgentScope(this, id);
  }

  /** The scope a chat panel's main agent and its human share, the chat's own. */
  chatScope(chat: PanelHost): BrowserAgentScope {
    return new BrowserAgentScope(this, this.humanScopeId(chat));
  }

  /** Get or register the chat's human scope id. A closed chat gets an id nothing registers, so every
   *  mutating call on it fails as disposed. */
  private humanScopeId(chat: PanelHost): string {
    const known = this.chatScopeIds.get(chat);
    if (known !== undefined) return known;
    const id = `chat-${++this.nextChatScope}`;
    if (this.releasedChats.has(chat)) return id;
    this.chatScopeIds.set(chat, id);
    this.scopes.set(id, { currentPage: null, chat });
    this.watchChat(chat);
    return id;
  }

  private watchChat(chat: PanelHost): void {
    if (this.watchedChats.has(chat) || this.releasedChats.has(chat)) return;
    this.watchedChats.add(chat);
    chat.onDispose(() => this.releaseChat(chat));
  }

  /** Every chat's human scope: they follow the human's focus and are never disposed by an agent. */
  private isHumanScope(scopeId: string): boolean {
    return [...this.chatScopeIds.values()].includes(scopeId);
  }

  /** A chat panel closed: its scopes, intercept rules and downloads list go and every page it owns closes with it, including
   *  the tabs a failed subagent kept for inspection, so no page outlives the chat it is shown beside. */
  private releaseChat(chat: PanelHost): void {
    this.releasedChats.add(chat);
    this.chatScopeIds.delete(chat);
    for (const [id, state] of this.scopes) if (state.chat === chat) this.scopes.delete(id);
    this.interceptManager.clear(chat);
    this.downloadManager.forgetChat(chat);
    for (const entry of this.pages.values()) {
      if (entry.chat !== chat) continue;
      entry.closing = true;
      entry.page.close().catch((err) =>
        log(`[Browser] Closing a closed chat's page failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    }
  }

  /**
   * Point a LIVE scope at `page`, reporting whether the scope still exists.
   *
   * Mutating paths must NEVER create the registry entry. A tool call can outlive its agent: `abortableTool`
   * resolves the moment the turn's signal fires while the underlying `openTabForScope` promise keeps
   * running, and `disposeScope` deletes the entry in between. A create-on-demand write here would
   * resurrect the dead scope and strand the tab it just opened, so callers close what they created and
   * fail instead.
   */
  private setScopeCurrentPage(scopeId: string, page: Page | null): boolean {
    const state = this.scopes.get(scopeId);
    if (!state) return false;
    state.currentPage = page;
    return true;
  }

  /** The error a scope-mutating path fails with once its agent has settled and the scope was disposed. */
  private static disposedScopeError(scopeId: string): Error {
    return new Error(`Browser scope ${scopeId} was disposed — its agent has already finished.`);
  }

  /** The scope's own tabs in registration order (index 0-based). */
  private scopeTabs(scopeId: string): Page[] {
    return [...this.pages.keys()].filter((p) => this.pages.get(p)!.ownerScopeId === scopeId);
  }

  /** The PageController the scope's tools drive (null when the scope has no live current tab). */
  getScopeController(scopeId: string): PageController | null {
    const page = this.scopes.get(scopeId)?.currentPage;
    if (!page) return null;
    return this.pages.get(page)?.controller ?? null;
  }

  /** The scope's current live page, or null. */
  getScopePage(scopeId: string): Page | null {
    const page = this.scopes.get(scopeId)?.currentPage ?? null;
    return page && this.pages.has(page) ? page : null;
  }

  /** The scope's current tab URL as its address bar shows it, else the live page url, or null. Reads only a LIVE
   *  tab: `page.url()` on a closed page throws, so an unregistered page reports no url. */
  getScopeCurrentUrl(scopeId: string): string | null {
    const page = this.scopes.get(scopeId)?.currentPage;
    if (!page) return null;
    const entry = this.pages.get(page);
    if (!entry) return null;
    return shownUrl(entry) ?? page.url() ?? null;
  }

  /** Poll the SCOPE's controller readiness (not global isConnected) so a scope waits for its own tab. */
  async waitForController(scopeId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.getScopeController(scopeId)) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) return false;
      await new Promise<void>((r) => setTimeout(r, 200));
      if (this.getScopeController(scopeId)) return true;
    }
    return false;
  }

  getConsoleMessages(scopeId: string): ConsoleEntry[] {
    const page = this.scopes.get(scopeId)?.currentPage;
    if (!page) return [];
    return this.pages.get(page)?.consoleCollector.getMessages() ?? [];
  }

  getNetworkErrors(scopeId: string): NetworkError[] {
    const page = this.scopes.get(scopeId)?.currentPage;
    if (!page) return [];
    return this.pages.get(page)?.networkCollector.getErrors() ?? [];
  }

  /** DRAINING read of this scope's auto-answered dialogs: each caller sees only what happened since the
   *  last call, so a snapshot reports a dialog exactly once instead of repeating it forever. */
  takeUnreportedDialogs(scopeId: string): BrowserDialogRecord[] {
    const page = this.scopes.get(scopeId)?.currentPage;
    if (!page) return [];
    const entry = this.pages.get(page);
    if (!entry) return [];
    const out = entry.dialogs.slice(entry.dialogsReportedUpTo);
    entry.dialogsReportedUpTo = entry.dialogs.length;
    return out;
  }

  /** NON-DRAINING read of this scope's auto-answered dialogs, for an explicit "what happened?" query. */
  getDialogs(scopeId: string): BrowserDialogRecord[] {
    const page = this.scopes.get(scopeId)?.currentPage;
    if (!page) return [];
    return [...(this.pages.get(page)?.dialogs ?? [])];
  }

  /** Snapshot of a SCOPE's own open tabs in registration order (index 0-based). Sync. */
  listTabs(scopeId: string): ScopeTabInfo[] {
    const current = this.scopes.get(scopeId)?.currentPage ?? null;
    const tabs: ScopeTabInfo[] = [];
    let index = 0;
    for (const entry of this.pages.values()) {
      if (entry.ownerScopeId !== scopeId) continue;
      tabs.push({
        index: index++,
        title: entry.lastTitle ?? '',
        url: shownUrl(entry) ?? entry.page.url(),
        active: entry.page === current,
      });
    }
    return tabs;
  }

  /** Switch a scope's current tab by its per-scope index. Only a chat's human scope
   * also reveals the tab: a background subagent switching its own tab must not yank the human's
   * screencast away from whatever they are watching (same rule as `openForScope`). */
  async selectTab(scopeId: string, index: number): Promise<void> {
    const own = this.scopeTabs(scopeId);
    const page = own[index];
    if (!page) {
      throw new Error(`Tab index ${index} out of range (${own.length} tab(s) open)`);
    }
    if (!this.setScopeCurrentPage(scopeId, page)) throw BrowserService.disposedScopeError(scopeId);
    if (!this.isHumanScope(scopeId)) return;
    this.pages.get(page)?.panel.reveal();
    this.setActivePage(page);
  }

  /** Close a scope's tab by its per-scope index. handlePageClosed re-points the scope to another owned
   * tab (most-recent) or null; last tab overall tears the session down. */
  async closeTab(scopeId: string, index: number): Promise<void> {
    const own = this.scopeTabs(scopeId);
    const page = own[index];
    if (!page) {
      throw new Error(`Tab index ${index} out of range (${own.length} tab(s) open)`);
    }
    // Refuse to close the last tab OVERALL: doing so would leave the session with no page (and no live
    // screencast) while still "connected". The agent ends its own tab(s) via BrowserClose instead.
    if (this.pages.size === 1) {
      throw new Error('Cannot close the last remaining tab — use BrowserClose to end the session.');
    }
    await page.close();
  }

  /**
   * Open a new tab OWNED BY `scopeId`, register it, make it that scope's current tab, and optionally
   * navigate it. context.newPage() also fires context.on('page'); registration is idempotent so the tab
   * is set up exactly once, and the explicit scope authoritatively owns it. Only a human scope
   * reveals the new tab to the human (a subagent opening a tab must not steal the screencast).
   * Resolves with the loaded document's HTTP status, when it had one; rejects when the load failed.
   */
  async openNewTab(scopeId: string, url?: string): Promise<number | undefined> {
    if (!this.context) {
      throw new Error('Browser is not connected. Use BrowserOpen first.');
    }
    const page = await this.claimNewTabForScope(scopeId);
    const entry = this.pages.get(page)!;
    if (this.isHumanScope(scopeId)) {
      entry.panel.reveal();
      this.setActivePage(page);
    }
    // A new tab already is about:blank.
    return url && url !== 'about:blank' ? this.navigateEntry(entry, url) : undefined;
  }

  /**
   * Navigates `entry` as Playwright's page.goto does: a Chromium net error (DNS, refused, TLS, aborted) or a
   * download rejects, and any HTTP status counts as loaded and is returned. The rejection names only the origin,
   * since a URL can carry tokens; whoever catches it logs it.
   */
  private async navigateEntry(entry: PageEntry, url: string, signal?: AbortSignal): Promise<number | undefined> {
    if (signal?.aborted) throw new Error('Browser open aborted');
    // Only a browser-initiated load gives a page a file: origin in Chrome, so no spelling Chrome loads as a file is navigated to.
    if (loadedFileUrl(url) !== undefined) throw new Error('The browser opens no file: page; a project or design file opens on its served http address.');
    const refusal = agentNavigationRefusal(url);
    if (refusal !== undefined) throw new Error(refusal);
    // Chrome gets the href the allowlist read, never raw text a second parser could read otherwise
    const target = url === 'about:blank' ? url : new URL(url).href;
    entry.documentStatus = undefined;
    const { errorText, isDownload, loaderId } = await this.raceAbort(entry.controller.navigate(target), signal);
    if (isDownload) {
      throw new NavigationFailedError(`${navigationOrigin(target)} started a download instead of loading a page; BrowserDownloads lists it`);
    }
    const refused = errorText !== undefined ? entry.guard.refusal(loaderId) : undefined;
    if (refused?.kind === 'redirect') throw new NavigationFailedError(redirectRefusalMessage(navigationOrigin(refused.hop), refused));
    if (refused?.kind === 'foreignGrant') throw new NavigationFailedError(grantRefusalMessage(navigationOrigin(refused.url)));
    // An empty-bodied HTTP error still is the server's answer, so its status is reported like any other.
    const answeredByServer = errorText === HTTP_RESPONSE_CODE_FAILURE && entry.documentStatus !== undefined;
    if (errorText !== undefined && !answeredByServer) {
      throw new NavigationFailedError(`Navigation to ${navigationOrigin(target)} failed: ${errorText}`);
    }
    entry.lastUrl = target;
    if (entry.page === this.activePage) this.currentUrl = target;
    return entry.documentStatus;
  }

  /**
   * Create + register a tab and hand it to `scopeId`, or throw if the scope was disposed while the tab
   * was being built. Both `newPage()` and `registerPage()` await, and an agent can settle across either,
   * so the scope is re-checked after each: the early check avoids even creating an editor tab, and the
   * `setScopeCurrentPage` result is the authoritative one. A tab claimed by nobody is closed rather than
   * left behind as an unowned editor tab.
   */
  private async claimNewTabForScope(scopeId: string, restoreId?: string): Promise<Page> {
    const page = await this.context!.newPage();
    if (restoreId !== undefined) this.restoreIds.set(page, restoreId);
    if (!this.scopes.has(scopeId)) {
      await page.close().catch(() => {});
      throw BrowserService.disposedScopeError(scopeId);
    }
    const entry = await this.registerPage(page, scopeId);
    if (!entry) {
      await page.close().catch(() => {});
      throw new Error('Failed to initialise the browser page');
    }
    entry.ownerScopeId = scopeId;
    if (!this.setScopeCurrentPage(scopeId, page)) {
      await page.close().catch(() => {});
      throw BrowserService.disposedScopeError(scopeId);
    }
    return page;
  }

  /** Close ONLY this scope's tab(s) (BrowserClose), keeping its registry entry (the agent may reopen).
   * If that empties `pages`, the existing last-tab teardown fires; the context stays up otherwise. */
  async closeScopeTabs(scopeId: string): Promise<void> {
    const own = this.scopeTabs(scopeId);
    await Promise.all(own.map((p) => p.close().catch(() => {})));
  }

  /**
   * Agent-completion cleanup for a subagent/team-agent scope. When `closeTabs` (SUCCESS), close the
   * scope's tabs; on error/stop the tabs stay open for inspection. ALWAYS remove the scope from the
   * registry — kept tabs live on as owned-by-a-dead-id editor tabs the human closes manually (no leak;
   * handlePageClosed guards on `scopes.get(id)`). Never touches a human scope.
   */
  disposeScope(scopeId: string, closeTabs: boolean): void {
    if (this.isHumanScope(scopeId)) return;
    // Idempotent: an agent can settle down more than one path (its own promise AND the team's
    // drain-timeout sweep). Without this the second call would find no registry entry but still resolve
    // the scope's kept tabs by owner id and close them — destroying the pages kept for inspection.
    if (!this.scopes.has(scopeId)) return;
    const own = closeTabs ? this.scopeTabs(scopeId) : [];
    this.scopes.delete(scopeId);
    for (const p of own) p.close().catch(() => {});
  }

  /**
   * Session teardown counterpart to {@link disposeScope}: release a scope for good — drop its registry
   * entry AND close every tab it owns, including tabs a failed agent deliberately left open.
   *
   * Those kept tabs outlive their scope on purpose so the human can inspect the page that broke, but
   * nothing owns them afterwards. The session that handed out the scope reclaims them when the
   * conversation ends; unlike `disposeScope` this runs even when the entry is already gone. Never
   * touches a human scope.
   */
  discardScope(scopeId: string): void {
    if (this.isHumanScope(scopeId)) return;
    const own = this.scopeTabs(scopeId);
    this.scopes.delete(scopeId);
    for (const p of own) p.close().catch(() => {});
  }

  /** Bring a scope's current tab to the human's screencast focus (BrowserRequestInput reveal). */
  revealScope(scopeId: string): void {
    const page = this.scopes.get(scopeId)?.currentPage;
    if (!page) return;
    const entry = this.pages.get(page);
    if (!entry) return;
    entry.panel.reveal();
    this.setActivePage(page);
  }

  /** Where a folder upload's copy to the SCOPE's current tab goes: the profile's volume, and a fresh folder made on demand. */
  uploadTarget(scopeId: string): { readonly volume: string; readonly create: () => Promise<string> } {
    if (!this.getScopePage(scopeId) || !this.userDataDir) throw new Error('Browser is not connected. Use BrowserOpen first.');
    return { volume: this.userDataDir, create: () => this.newUploadFolder(scopeId) };
  }

  /** The caps a folder upload's copy runs with, read at each call from user settings only (application scope), clamped to their bounds. */
  uploadFolderCaps(): { readonly maxEntries: number; readonly maxBytes: number } {
    const settings = this.platform.settings;
    return {
      maxEntries: clampWholeNumber(settings.get<unknown>(UPLOAD_FOLDER_MAX_ENTRIES_SETTING, UPLOAD_FOLDER_MAX_ENTRIES.default), UPLOAD_FOLDER_MAX_ENTRIES),
      maxBytes: clampWholeNumber(settings.get<unknown>(UPLOAD_FOLDER_MAX_SIZE_SETTING, UPLOAD_FOLDER_MAX_SIZE.default), UPLOAD_FOLDER_MAX_SIZE) * MIB,
    };
  }

  /** A fresh folder for a folder upload's copy to the SCOPE's current tab, removed when that tab or the browser closes. */
  private async newUploadFolder(scopeId: string): Promise<string> {
    const page = this.scopes.get(scopeId)?.currentPage;
    const entry = page ? this.pages.get(page) : undefined;
    if (!entry || !this.userDataDir) throw new Error('Browser is not connected. Use BrowserOpen first.');
    const root = uploadCopiesRoot(this.userDataDir);
    await fsp.mkdir(root, { recursive: true });
    const folder = await fsp.mkdtemp(join(root, 'u-'));
    // the tab may have closed during the awaits, and its copies with it
    if (this.pages.get(page!) !== entry) {
      await removeUploadCopies([folder]);
      throw new Error('The tab closed before the upload started.');
    }
    entry.uploadCopies.push(folder);
    return folder;
  }

  /** Stage (or clear with null) the files a subsequent native file chooser should receive on the SCOPE's
   * current tab. Single-shot: that tab's filechooser handler consumes + clears it. */
  stagePendingUpload(scopeId: string, paths: string[] | null): void {
    const page = this.scopes.get(scopeId)?.currentPage;
    if (!page) return;
    const entry = this.pages.get(page);
    if (entry) entry.pendingUploadPaths = paths;
  }

  /** The downloads the scope's chat made this launch (newest last). */
  getDownloads(scopeId: string): DownloadEntry[] {
    return this.downloadManager.list(this.scopes.get(scopeId)?.chat);
  }

  /** Register a network-interception rule (BrowserIntercept) for the scope's chat, applied to that chat's pages only.
   *  Throws if the scope is gone or has no chat, the browser is not connected or the rule is malformed; returns the new rule id. */
  addInterceptRule(scopeId: string, rule: Omit<InterceptRule, 'id'>): string {
    const state = this.scopes.get(scopeId);
    if (!state) throw BrowserService.disposedScopeError(scopeId);
    if (!state.chat) throw new Error(`Browser scope ${scopeId} belongs to no chat, and an intercept rule applies to its chat's pages.`);
    return this.interceptManager.add(rule, state.chat);
  }

  /** A REDACTED view of the scope's chat's intercept rules — the raw fulfill body is never returned (bodyBytes only). */
  listInterceptRules(scopeId: string): RedactedInterceptRule[] {
    const chat = this.scopes.get(scopeId)?.chat;
    return chat ? this.interceptManager.list(chat) : [];
  }

  /** Remove the scope's chat's intercept rules (unroute each pattern/handler). Null-safe. */
  clearInterceptRules(scopeId: string): void {
    const chat = this.scopes.get(scopeId)?.chat;
    if (chat) this.interceptManager.clear(chat);
  }

  /** The chat that owns `page`; undefined until its registration completes. A route never waits for that registration:
   *  holding a popup's first document while it runs makes the navigation guard's Fetch.enable fail, and the popup close. */
  private pageChat(page: Page): PanelHost | undefined {
    return this.pages.get(page)?.chat;
  }

  onElementPickedFromToolbar(handler: (element: ElementAttachment, pageChat: PanelHost) => void): void {
    this.broadcastToChat = handler;
  }

  private readHeadlessSetting(): boolean {
    try {
      return this.platform.settings.get<boolean>('damocles.browser.headless', true);
    } catch {
      return true;
    }
  }

  private readDevToolsPortSetting(): boolean {
    try {
      return this.platform.settings.get<boolean>('damocles.browser.devToolsPort', false);
    } catch {
      return false;
    }
  }

  /** The live `damocles.browser.enabled` flag. Read at use rather than cached, so disabling the feature
   *  takes effect on the next window reload without a restart. */
  private readEnabledSetting(): boolean {
    try {
      return this.platform.settings.get<boolean>('damocles.browser.enabled', true);
    } catch {
      return false;
    }
  }

  /** Whether a page the chat owns is open. */
  holdsPages(chat: PanelHost): boolean {
    return [...this.pages.values()].some((entry) => entry.chat === chat && !entry.closing);
  }

  /** The human's "open browser" in a chat: reveals the page they watch there at its current address, or opens a
   *  blank page in the chat's human scope, the one its main agent drives, when there is none. */
  async showForChat(chat: PanelHost): Promise<void> {
    const watched = this.watchedEntry(chat);
    if (watched) {
      watched.panel.reveal();
      this.setActivePage(watched.page);
      return;
    }
    await this.openBlankForScope(this.humanScopeId(chat));
  }

  // A page Damocles just created or adopted already is about:blank, so a blank open sends no Page.navigate: one
  // sent after the tab is shown would supersede an address the user typed meanwhile.
  private async openBlankForScope(scopeId: string): Promise<void> {
    await this.ensureContext(scopeId);
    const state = this.scopes.get(scopeId);
    if (!state) throw BrowserService.disposedScopeError(scopeId);
    const current = state.currentPage;
    const page = current && this.pages.has(current) ? current : await this.claimNewTabForScope(scopeId);
    this.pages.get(page)?.panel.reveal();
    this.setActivePage(page);
  }

  /**
   * The human's "new page" beside a chat: a tab in the chat's human scope, blank or at url. A launch this call starts presents
   * its first page as the new one; otherwise, behind any launch in flight, a new tab opens.
   */
  async openNewPageForChat(chat: PanelHost, url?: string): Promise<void> {
    if (!this.readEnabledSetting()) {
      log('[Browser] Not opening a new page: damocles.browser.enabled is off');
      return;
    }
    // the address is a forwarded port's, which main checked, and passes the address bar's check again
    if (url !== undefined && !isNavigableUrl(url)) throw new Error('Not an address the browser opens');
    const scopeId = this.humanScopeId(chat);
    if (!(await this.ensureContext(scopeId))) await this.openNewTab(scopeId, url);
    else if (url !== undefined) await this.openForScope(scopeId, url);
  }

  /**
   * Reopen a chat's saved pages in its human scope after a restart, one tab per saved address in order,
   * then reveal the one at `activeIndex` and make it the scope's current tab. Refused entirely while
   * `damocles.browser.enabled` is off; an address that is not navigable is skipped. A saved `file:` address reopens only
   * at the address `servedTarget` resolves it to, asked as its turn comes, since a served URL is valid once and briefly.
   * `ids`, index-aligned with `urls`: each page's saved id, which the panel of the page reopened for it carries. Resolves with
   * the indexes of the pages it could not try because the browser was off or did not start.
   */
  restoreChatPages(chat: PanelHost, urls: readonly string[], activeIndex: number | undefined, servedTarget?: (url: string) => Promise<{ readonly url: string } | { readonly refused: string }>, ids?: ReadonlyArray<string | undefined>): Promise<number[]> {
    const run = (this.restoreChains.get(chat) ?? Promise.resolve()).then(() => this.restoreChatPagesNow(chat, urls, activeIndex, servedTarget, ids));
    this.restoreChains.set(chat, run.then(() => {}, () => {}));
    return run;
  }

  private async restoreChatPagesNow(chat: PanelHost, urls: readonly string[], activeIndex: number | undefined, servedTarget?: (url: string) => Promise<{ readonly url: string } | { readonly refused: string }>, ids?: ReadonlyArray<string | undefined>): Promise<number[]> {
    if (!this.readEnabledSetting()) return urls.map((_url, index) => index);
    const scopeId = this.humanScopeId(chat);
    const deferred: number[] = [];
    let active: Page | null = null;
    for (const [index, saved] of urls.entries()) {
      try {
        const target = servedTarget && isFileUrl(saved) ? await servedTarget(saved) : { url: saved };
        if ('refused' in target) {
          log(`[Browser] Not restoring a project or design page: ${target.refused}`);
          continue;
        }
        const { url } = target;
        // The saved URL is page-controlled state, so it passes the same check as the address bar.
        if (!isNavigableUrl(url)) {
          log('[Browser] Not restoring a page whose saved address is not http, https or about:blank');
          continue;
        }
        // Only the blank tab this call's launch adopted for the scope is reused; a page the chat already has open is
        // never navigated away.
        const restoreId = ids?.[index];
        let launched: boolean;
        try {
          launched = await this.ensureContext(scopeId, undefined, restoreId);
        } catch (err) {
          log(`[Browser] The browser did not start to restore a page — ${err instanceof Error ? err.message : String(err)}`);
          deferred.push(index);
          continue;
        }
        if (!launched) await this.openTabForScope(scopeId, url, undefined, restoreId);
        else if (url !== 'about:blank') await this.openForScope(scopeId, url);
      } catch (err) {
        // A page whose load failed keeps its tab, showing Chromium's error page when there is one, so it still counts as restored.
        if (!(err instanceof NavigationFailedError)) {
          log(`[Browser] Failed to restore a page — ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        log(`[Browser] A restored page did not load: ${err.message}`);
      }
      if (index === activeIndex) active = this.scopes.get(scopeId)?.currentPage ?? null;
    }
    if (!active || !this.pages.has(active)) return deferred;
    this.setScopeCurrentPage(scopeId, active);
    this.pages.get(active)?.panel.reveal();
    this.setActivePage(active);
    return deferred;
  }

  // Serializes context LAUNCH (double Enter, or Reload during a browser_open tool call) on openChain:
  // without it a second first-open would tear down the first launch's Chrome while the first launch's
  // catch disposes the panel the second is already using. Per-scope tab creation and every per-page CDP
  // action run OUTSIDE this chain, so concurrent scopes open tabs and drive their pages in parallel.
  // Resolves true when this call launched the context, which adopted its first page for launchScopeId (with restoreId's
  // saved id, for a restore).
  private async ensureContext(launchScopeId: string, signal?: AbortSignal, restoreId?: string): Promise<boolean> {
    // the browser is the client's, so a daemon's core neither launches Chrome nor creates a browser profile on its host
    if (userScopeRemote()) throw new LocalizedError(browserUnavailableReason());
    const run = this.openChain.then(() => this.ensureContextInternal(launchScopeId, signal, restoreId));
    this.openChain = run.then(() => {}, () => {});
    return run;
  }

  private async ensureContextInternal(launchScopeId: string, signal?: AbortSignal, restoreId?: string): Promise<boolean> {
    if (this.state === 'connected' && this.context) return false; // idempotent: a concurrent first-open awaited
    try {
      if (this.disposed) throw new Error('The browser service was disposed');
      if (this.context) await this.close(); // lingering/failed context — tear it down before relaunch
      await this.ensureUserDataDir();
      await this.launchAndAdopt(launchScopeId, signal, restoreId);
    } catch (err) {
      // a remote context's launch error reaches the target, and Node's file errors name this computer's paths
      if (!this.network || err instanceof LocalizedError || signal?.aborted) throw err;
      log(`[Browser] The browser could not start for a remote host — ${err instanceof Error ? err.message : String(err)}`);
      throw new LocalizedError(l('The browser could not start on the computer that shows this chat. Damocles\' log there has the details.'), { cause: err });
    }
    return true;
  }

  /**
   * Open a URL for a scope: launch the shared context if needed (the launcher's scope adopts the initial
   * tab in ensureContext), then reuse the scope's current tab (navigate it) or open a fresh tab owned by
   * the scope. Resolves with the loaded document's HTTP status, when it had one; rejects when the load failed.
   */
  async openForScope(scopeId: string, url: string, signal?: AbortSignal): Promise<number | undefined> {
    await this.ensureContext(scopeId, signal);
    // ensureContext awaits a launch that can outlast the calling agent — never re-create the entry here.
    const state = this.scopes.get(scopeId);
    if (!state) throw BrowserService.disposedScopeError(scopeId);
    const current = state.currentPage;
    if (current && this.pages.has(current)) {
      // Reuse: navigate the scope's own current tab. The launcher's first open lands here on the adopted
      // initial page (set by ensureContext), so no orphan blank tab is ever left behind.
      const entry = this.pages.get(current)!;
      // Only a human scope (main agent + human) follows the human's focus on navigate; a subagent
      // navigating its background tab must not steal the human's screencast from a sibling scope.
      const reveal = (): void => {
        if (this.isHumanScope(scopeId)) entry.panel.reveal();
      };
      // A blank page sends no about:blank navigate, which would supersede an address typed into its tab.
      if (url === 'about:blank' && entry.lastUrl === 'about:blank' && entry.unreachableUrl === null) {
        reveal();
        return undefined;
      }
      try {
        const status = await this.navigateEntry(entry, url, signal);
        reveal();
        return status;
      } catch (err) {
        // The human follows a failed load like a loaded one; the tab shows Chromium's error page when there is one.
        if (err instanceof NavigationFailedError) reveal();
        throw err;
      }
    }
    return this.openTabForScope(scopeId, url, signal);
  }

  /**
   * Always context.newPage() (the initial page was already adopted by ensureContext), then register,
   * authoritatively assign the owner, set the scope's current tab, and navigate. Runs OUTSIDE openChain
   * so multiple scopes create tabs concurrently; each holds its OWN resolved page, so the owner
   * assignment never cross-contaminates a sibling create (page identity disambiguates the
   * context.on('page') race). Do NOT serialize tab creation.
   */
  private async openTabForScope(scopeId: string, url: string, signal?: AbortSignal, restoreId?: string): Promise<number | undefined> {
    if (!this.context) throw new Error('Browser is not connected. Use BrowserOpen first.');
    const page = await this.claimNewTabForScope(scopeId, restoreId);
    const entry = this.pages.get(page)!;
    // A new tab already is about:blank.
    return url === 'about:blank' ? undefined : this.navigateEntry(entry, url, signal);
  }

  /**
   * Called once per persisted browser editor tab a VS Code window reload revives, with the token of the chat its state names
   * and, for a served page, the file: address it was saved at. The page reopens in that chat as {@link restoreChatPages}
   * reopens a chat's pages, once the chat's webview readied with the token, however late; until then it waits, with no tab.
   */
  async restorePanel(panel: PanelHost, url: string, owner: string | undefined, file?: string): Promise<void> {
    // Always disposed, never adopted: a panel persisted by an older extension version carries that
    // version's WebviewPanelOptions (notably retainContextWhenHidden), which is fixed at creation time
    // and cannot be reassigned. Recreating costs one flash on window reload and buys exactly one
    // construction path with no version-dependent behaviour.
    panel.close();
    // A persisted tab must not resurrect a feature the user has since turned off. Without this, the
    // first window reload after disabling `damocles.browser.enabled` relaunches Chromium against the
    // logged-in profile — the one thing turning the setting off is meant to prevent.
    if (!this.readEnabledSetting()) return;
    // The persisted URL is page-controlled state, so it passes the same check as the address bar.
    if (!isNavigableUrl(url)) {
      log(`[Browser] Not restoring a browser tab whose saved address is not http, https or about:blank`);
      return;
    }
    if (owner === undefined) {
      log('[Browser] Not restoring a browser tab whose saved state names no chat');
      return;
    }
    this.pendingRestores.push({ url: file !== undefined && isFileUrl(file) ? file : url, owner });
    await this.settleRestores();
  }

  // Each waiting page whose chat readied reopens in it, a served page at a fresh address of its chat's served files.
  private async settleRestores(): Promise<void> {
    const owners = this.chatOwners;
    const claimed = new Map<PanelHost, string[]>();
    const waiting: Array<{ readonly url: string; readonly owner: string }> = [];
    for (const restore of this.pendingRestores) {
      const chat = owners?.readiedChat(restore.owner);
      if (chat) claimed.set(chat, [...(claimed.get(chat) ?? []), restore.url]);
      else waiting.push(restore);
    }
    this.pendingRestores = waiting;
    for (const [chat, urls] of claimed) {
      const served = this.servedPages.get(chat);
      await this.restoreChatPages(chat, urls, urls.length - 1, served ? (url) => served.restoreTarget(url) : undefined);
    }
  }

  async close(): Promise<void> {
    await this.teardown(true);
  }

  /**
   * Chrome sends the certificate `filter` names to `origin` without asking for the rest of this app session. Chrome reads
   * the rule only at launch, so a running browser closes and every chat's pages reopen, each carrying the id `pageIdOf`
   * names for its panel as a restore's page does; a served page's grant dies with the browser's cookies, so it reopens from
   * its file: address through its chat's served files.
   */
  async useClientCertificate(origin: string, filter: ClientCertificateFilter, pageIdOf?: (panel: PanelHost) => string | undefined): Promise<void> {
    if (!isClientCertificateOrigin(origin)) throw new Error('Not an https origin');
    if (!namesCertificate(filter)) throw new Error('The certificate filter names no field');
    this.clientCertificateRules.set(origin, filter);
    const run = this.openChain.then(async () => {
      const reopen = this.chatPages(pageIdOf);
      if (this.context) await this.teardown(true);
      // a profile prepared for a launch that failed is not prepared again
      else if (this.userDataDir) await writeLaunchPreferences(this.userDataDir, this.clientCertificateRules);
      return reopen;
    });
    this.openChain = run.then(() => {}, () => {});
    for (const { chat, urls, active, ids } of await run) {
      const served = this.servedPages.get(chat);
      await this.restoreChatPages(chat, urls, active, served ? (url) => served.restoreTarget(url) : undefined, ids);
    }
  }

  // Each chat's pages in tab order with the one its human scope shows and each page's id, as restoreChatPages takes them.
  private chatPages(pageIdOf: ((panel: PanelHost) => string | undefined) | undefined): ChatPagesToReopen[] {
    const byChat = new Map<PanelHost, ChatPagesToReopen>();
    for (const entry of this.pages.values()) {
      if (entry.closing) continue;
      let pages = byChat.get(entry.chat);
      if (!pages) {
        pages = { chat: entry.chat, urls: [], active: undefined, ids: [] };
        byChat.set(entry.chat, pages);
      }
      const scopeId = this.chatScopeIds.get(entry.chat);
      if (scopeId !== undefined && this.scopes.get(scopeId)?.currentPage === entry.page) pages.active = pages.urls.length;
      const url = shownUrl(entry) ?? 'about:blank';
      pages.urls.push(this.servedPages.get(entry.chat)?.toFile(url) ?? url);
      const panel = entry.panel.host;
      pages.ids.push(panel && pageIdOf ? pageIdOf(panel) : undefined);
    }
    return [...byChat.values()];
  }

  /** Pick on the page the human is watching ({@link BrowserService.watchedEntry}), shown first: in VS Code every chat's
   *  pages share one editor column, so that page may be a background tab. */
  async pickElement(chat: PanelHost): Promise<ElementAttachment> {
    const active = this.watchedEntry(chat);
    if (!active) {
      throw new Error('Browser is not connected — element picking requires an active page');
    }
    active.panel.reveal();
    this.setActivePage(active.page);
    this.armedPick = active;
    try {
      return await active.picker.startPicking();
    } finally {
      if (this.armedPick === active) this.armedPick = null;
    }
  }

  /** The page the human is watching in `chat`, whose own page alone qualifies: the watched page when it is the chat's, else
   *  the chat's current tab. */
  private watchedEntry(chat: PanelHost): PageEntry | null {
    const active = this.getActiveEntry();
    if (active?.chat === chat) return active;
    const current = this.scopes.get(this.humanScopeId(chat))?.currentPage;
    return current ? this.pages.get(current) ?? null : null;
  }

  async cancelPicking(): Promise<void> {
    await this.armedPick?.picker.stopPicking();
  }

  private async ensureUserDataDir(): Promise<void> {
    if (this.userDataDir) return;
    const dir = this.profileDir ?? localProfileDir();
    await fsp.mkdir(dir, { recursive: true });
    // before every launch, the first of an app session included, so a rule another session wrote never applies
    await writeLaunchPreferences(dir, this.clientCertificateRules);
    this.userDataDir = dir;
    const iconDir = join(dir, 'tab-icons');
    await fsp.mkdir(iconDir, { recursive: true });
    this.iconCacheDir = iconDir;

    await this.downloadManager.prepareLaunchDir();
  }

  private async launchAndAdopt(launchScopeId: string, signal?: AbortSignal, restoreId?: string): Promise<void> {
    try {
      if (signal?.aborted) throw new Error('Browser open aborted');
      const headless = this.readHeadlessSetting();
      const devToolsPort = this.readDevToolsPortSetting();

      // Pinned before the launch: every page this context creates gets exactly this size, so it is what
      // a not-yet-resized tab's viewport cache must be seeded with.
      this.launchViewport = { ...this.viewport };
      const contextPromise = launchBrowserContext({
        userDataDir: this.userDataDir!,
        headless,
        viewport: { width: this.launchViewport.width, height: this.launchViewport.height },
        deviceScaleFactor: this.launchViewport.dpr,
        devToolsPort,
        ...(this.network ? { network: await this.network() } : {}),
      });
      // If an ESC aborts the launch, the context may still finish opening in the background; make sure
      // a late-arriving one is torn down rather than leaked.
      if (signal) {
        contextPromise.then(
          (ctx) => { if (signal.aborted || this.closing) ctx.close().catch(() => {}); },
          () => {},
        );
      }
      const context = await this.raceAbort(contextPromise, signal);
      if (this.disposed) {
        await context.close().catch((err: unknown) => log(`[Browser] Context close failed — ${err instanceof Error ? err.message : String(err)}`));
        throw new Error('The browser service was disposed while the browser started');
      }
      this.context = context;
      this.closing = false;
      this.userAgentCheck = readCleanUserAgent(context);
      // Chrome now holds the profile, so no other process's tab reads a copy left in it
      await removeUploadCopies([uploadCopiesRoot(this.userDataDir!)]);

      // Context-level observers: the cursor, title and console bindings and their init scripts install
      // once for every current and future page/frame — no per-page Runtime.addBinding /
      // createIsolatedWorld.
      await installContextObservers(context, {
        onCursor: (page, cursor) => this.onCursorBinding(page, cursor),
        onTitle: (page, title) => this.onTitleBinding(page, title),
        onConsole: (page, payloadJson) => this.onConsoleBinding(page, payloadJson),
      });

      context.on('page', (page) => {
        this.handleNewPage(page).catch((err) =>
          log(`[Browser] handleNewPage failed — ${err instanceof Error ? err.message : String(err)}`),
        );
      });
      context.on('close', () => this.handleContextGone(context));

      // Atomically adopt + register the initial page to the launching scope (still inside the serialized
      // ensureContext section): no orphan blank tab, and by the time this resolves the launcher already
      // owns exactly one tab so no second concurrent caller can re-adopt the initial page.
      const initial = context.pages()[0] ?? await context.newPage();
      if (restoreId !== undefined) this.restoreIds.set(initial, restoreId);
      const entry = await this.registerPage(initial, launchScopeId);
      if (!entry) throw new Error('Failed to initialise the first browser page');
      // The launching agent can settle while Chromium is still starting. The context is up and must keep
      // exactly one live tab (closing the last one tears the session down), so hand the adopted tab to
      // its chat's human scope rather than leaving it owned by a scope that no longer exists.
      const owner = this.setScopeCurrentPage(launchScopeId, initial) ? launchScopeId : this.humanScopeId(entry.chat);
      if (owner !== launchScopeId) this.setScopeCurrentPage(owner, initial);
      entry.ownerScopeId = owner;
      this.setActivePage(initial);

      // NOTE: no navigation here — the caller (openForScope) navigates the adopted tab after this
      // resolves, and a blank open (openBlankForScope) leaves it at about:blank. This keeps launch
      // (serialized on openChain) and navigation (concurrent) separate.
      this.state = 'connected';
      this.screencast.syncWatchdog();
    } catch (err) {
      await this.releaseContext();
      this.closing = false;
      this.state = 'disconnected';
      this.userAgentCheck = null;
      // currentUrl is intentionally preserved: the caller (openForScope) decides
      // whether to clear it, and a kept-alive recovery panel needs it so Reload can relaunch.
      throw err;
    }
  }

  /** Resolve `work`, but reject immediately if `signal` aborts (keeps ESC responsive mid-launch). */
  private raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return work;
    if (signal.aborted) return Promise.reject(new Error('Browser open aborted'));
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(new Error('Browser open aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
        (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
      );
    });
  }

  /**
   * Idempotent, concurrency-safe page registration. A page can arrive via context.on('page'),
   * page.on('popup'), or an explicit openNewTab — sometimes several at once for the same Page. All
   * callers share ONE registration promise, so a page gets exactly one CDPSession and one set of
   * listeners, never a duplicate that would leak a session or double-wire the dialog/download handlers.
   */
  private registerPage(page: Page, ownerScopeId?: string, opener?: PageEntry): Promise<PageEntry | null> {
    if (ownerScopeId) this.explicitOwners.set(page, ownerScopeId);
    const existing = this.pages.get(page);
    if (existing) {
      // An explicit opener (openTabForScope/openNewTab/launch adoption) authoritatively owns its page,
      // overriding any provisional owner a racing context.on('page') registration assigned.
      if (ownerScopeId) existing.ownerScopeId = ownerScopeId;
      return Promise.resolve(existing);
    }
    const inflight = this.pendingRegistrations.get(page);
    if (inflight) {
      return ownerScopeId
        ? inflight.then((e) => { if (e) e.ownerScopeId = ownerScopeId; return e; })
        : inflight;
    }
    const registration = this.doRegisterPage(page, ownerScopeId, opener)
      .then((entry) => {
        if (entry) this.replayEarlyBridgeReports(entry);
        return entry;
      })
      .finally(() => {
        this.pendingRegistrations.delete(page);
        // nothing is held past a registration: replayed into its entry, or dropped when it produced none or rejected
        this.earlyBridgeReports.delete(page);
      });
    this.pendingRegistrations.set(page, registration);
    return registration;
  }

  /**
   * Resolve the owner for a page registered WITHOUT an explicit scope (a spontaneous popup via
   * context.on('page') / page.on('popup')): the popup belongs to the chat whose page spawned it, and to the
   * opener's scope while that scope lives. Undefined when there is no chat to show the page in (opener unknown, or its
   * chat closed), so the caller closes the page instead of re-attributing it.
   */
  private async resolveOwner(page: Page, openerHint: PageEntry | undefined): Promise<PageOwner | undefined> {
    const opener = openerHint ?? await this.openerEntry(page);
    if (!opener) return undefined;
    // Inherit only a LIVE scope. A tab kept open for inspection after its agent failed can still
    // spawn popups; attributing those to the dead id would create a tab nothing can list, drive, or
    // close, so they fall through to the human instead.
    if (this.scopes.has(opener.ownerScopeId)) return { scopeId: opener.ownerScopeId, chat: opener.chat, openerPage: opener.page };
    return this.releasedChats.has(opener.chat) ? undefined : { scopeId: this.humanScopeId(opener.chat), chat: opener.chat, openerPage: opener.page };
  }

  // A popup can open while its opener still registers, so it waits for that registration; undefined when the page has no registered opener.
  private async openerEntry(page: Page): Promise<PageEntry | undefined> {
    let opener: Page | null;
    try {
      opener = await page.opener();
    } catch (err) {
      // opener() rejects on an already-closed opener, which leaves the popup without one.
      log(`[Browser] Popup opener lookup failed — ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
    if (!opener) return undefined;
    const registered = this.pages.get(opener);
    if (registered) return registered;
    const pending = this.pendingRegistrations.get(opener);
    if (!pending) return undefined;
    return (await pending.catch(() => null)) ?? undefined;
  }

  private async doRegisterPage(page: Page, ownerScopeId: string | undefined, openerHint: PageEntry | undefined): Promise<PageEntry | null> {
    const context = this.context;
    if (!context) return null;

    let session: CDPSession;
    try {
      session = await context.newCDPSession(page);
    } catch (err) {
      log(`[Browser] newCDPSession failed — ${err instanceof Error ? err.message : String(err)}`);
      // A page with no session of its own has no guard, so it is never left open.
      await page.close().catch((closeErr) => log(`[Browser] Closing an unguarded page failed — ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`));
      return null;
    }

    const explicit = ownerScopeId ?? this.explicitOwners.get(page);
    // The guard reads the page's chat at each request: until the owner resolves the page holds none and reaches no grant host.
    let chat = explicit !== undefined ? this.scopes.get(explicit)?.chat : undefined;
    const controller = new PageController(page, session);
    // Started before anything else awaits, and awaited before the tab is presented, so every agent navigation and typed
    // address of the page is guarded. A served grant's host is reached only by a page whose own chat holds that grant.
    const guardInstall = installPageNetworkGuard(session, controller, (origin) => chat !== undefined && this.servedPages.get(chat)?.ownsOrigin(origin) === true)
      .catch((err: unknown) => {
        log(`[Browser] Navigation guard did not install — ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
    const owner: PageOwner | undefined = explicit !== undefined ? { scopeId: explicit, chat } : await this.resolveOwner(page, openerHint);
    chat = owner?.chat;

    // Headless Chrome reports HeadlessChrome in its user agent (system Chrome 155 under --headless=new included). The
    // rewrite is applied before the tab is presented, so a typed address's first request carries it.
    const cleanUserAgent = await this.userAgentCheck;
    if (cleanUserAgent) {
      await controller.setUserAgentOverride(cleanUserAgent).catch((err) =>
        log(`[Browser] UA override failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    const guard = await guardInstall;

    // Every await above can straddle a teardown (teardownContext clears `pages` and disposes every
    // panel). Committing now would re-populate the map with an entry nobody will ever dispose and open a
    // fresh editor tab for a page whose context is already gone, so bail once the context has moved on.
    // Nothing awaits from here until the tab is presented.
    if (this.context !== context || this.closing) {
      await session.detach().catch(() => {});
      return null;
    }
    // A page that closed during the awaits already emitted its only 'close', before the listener below exists.
    if (page.isClosed()) {
      await session.detach().catch(() => {});
      return null;
    }
    // A page whose redirects are not checked is never shown.
    if (!guard) {
      await session.detach().catch(() => {});
      await page.close().catch((err) => log(`[Browser] Closing an unguarded page failed — ${err instanceof Error ? err.message : String(err)}`));
      return null;
    }
    // A page belongs to its chat and closes with it, so a page with no open chat is never shown.
    if (!owner || !chat || this.releasedChats.has(chat)) {
      log('[Browser] Closing a page that no open chat owns');
      await session.detach().catch(() => {});
      await page.close().catch((err) => log(`[Browser] Closing an unowned page failed — ${err instanceof Error ? err.message : String(err)}`));
      return null;
    }
    const consoleCollector = new ConsoleCollector();
    const networkCollector = new NetworkCollector();
    const picker = new ElementPicker(controller, consoleCollector, networkCollector);
    const entry: PageEntry = {
      page,
      session,
      controller,
      guard,
      picker,
      panel: new BrowserPanel(this.platform.window),
      lastUrl: page.url() || null,
      failedLoadUrl: null,
      unreachableUrl: null,
      lastTitle: null,
      lastFrame: null,
      lastCursor: null,
      wantsStream: false,
      pendingAck: null,
      nextFrameId: 0,
      health: new ScreencastHealth(),
      watchdogFailureStreak: 0,
      watchdogSkipTicks: 0,
      ackRestartTimer: null,
      // Seeded from the LAUNCH size, not the most-recent resize: this page has been created at the
      // context's viewport and nothing has resized it yet. Seeding it with another tab's size feeds
      // captureScreenshot's SDK_SAFE_MAX_DIMENSION check a viewport this page never had, so a
      // screenshot taken before the first resize could emit a clip sized for a different tab.
      viewport: { ...this.launchViewport },
      faviconToken: 0,
      ownerScopeId: owner.scopeId,
      chat,
      openerPage: owner.openerPage,
      navigation: { loading: false, canGoBack: false, canGoForward: false },
      documentStatus: undefined,
      closing: false,
      consoleCollector,
      networkCollector,
      dialogs: [],
      dialogsReportedUpTo: 0,
      pendingUploadPaths: null,
      uploadCopies: [],
      resizeChain: Promise.resolve(),
    };
    this.pages.set(page, entry);
    controller.setKnownViewport(entry.viewport);

    // Explicit default dialog policy (decision #3): Playwright auto-dismisses dialogs by default,
    // silently changing page behavior and potentially stranding flows. Accept every dialog type
    // (alert/confirm/prompt/beforeunload) so navigation/interaction never hang.
    page.on('dialog', (dialog) => this.handleDialog(entry, dialog));

    // Per-tab collectors: each tab records into its OWN ring buffers unconditionally (no active-page
    // gate) so a scope reads its own tab's console/network regardless of which tab the human is watching.
    // Console is NOT wired here — `page.on('console')` is inert under Patchright and the in-page bridge
    // (onConsoleBinding) is the sole source; wiring both would double-record if Patchright ever restored it.
    page.on('response', (res) => {
      const status = res.status();
      if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) entry.documentStatus = status;
      if (status >= 400) entry.networkCollector.recordResponse(res.url(), status, res.statusText());
    });
    page.on('requestfailed', (req) => {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) entry.failedLoadUrl = req.url();
      entry.networkCollector.recordRequestFailed(req.url(), req.failure()?.errorText ?? 'failed');
    });

    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      this.onMainFrameNavigated(entry, frame.url());
    });
    if (this.platform.window.chatBrowserPane) this.trackNavigation(entry);

    // Screencast frames arrive on this page's own CDP session (only started for the active page).
    session.on('Page.screencastFrame', (frame) => this.screencast.onFrame(entry, frame));
    // Chrome's inspect-overlay click path. Mostly dormant under headless (the panel-click path drives
    // picking), but wired for parity; only fires once Overlay is enabled via picker.startPicking().
    session.on('Overlay.inspectNodeRequested', (p) => {
      if (this.activePage === page && entry.picker.isPicking) {
        entry.picker.handleInspectNodeRequested(p.backendNodeId).catch((err) =>
          log(`[Browser] Inspect node failed — ${err instanceof Error ? err.message : String(err)}`),
        );
      }
    });

    page.on('close', () => this.handlePageClosed(page));

    // Page-initiated popups (window.open AND <a target="_blank"> navigations) surface via the
    // page-scoped 'popup' event in addition to the context-level 'page' event. Route both through
    // handleNewPage so a popup is captured regardless of which event the engine emits — stealth-patched
    // Chromium (Patchright) reliably emits 'popup' for anchor-target navigations that do not always
    // reach context.on('page'). Registration is idempotent, so a popup that fires both is set up once.
    page.on('popup', (popup) => {
      this.handleNewPage(popup, entry).catch((err) =>
        log(`[Browser] handlePopup failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });

    // Native file-chooser safety net. BrowserUpload's primary path is setInputFiles(selector); this
    // handler covers a click-triggered native chooser. Single-shot: consume + clear the staged paths so
    // a later unrelated chooser is not accidentally auto-filled. With nothing staged, setFiles([])
    // resolves the chooser harmlessly instead of leaving the page hung on an open dialog.
    page.on('filechooser', async (chooser) => {
      const staged = entry.pendingUploadPaths;
      entry.pendingUploadPaths = null;
      try {
        await chooser.setFiles(staged ?? []);
      } catch (err) {
        log(`[Browser] filechooser setFiles failed — ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    page.on('download', (download) => this.downloadManager.handleDownload(download, entry.chat));

    // Bind this page's own editor tab (toolbar/input/screencast) and show it. presentPanel adopts a
    // restored panel when one is pending, otherwise opens a new editor tab in the browser column.
    this.wirePanel(entry);
    this.presentPanel(entry);

    return entry;
  }

  // A page surfaced via context.on('page') or page.on('popup') (a spontaneous popup). Registration is
  // idempotent and resolves the owner from the popup's opener (doRegisterPage → resolveOwner; page.on('popup') passes the opener), so
  // the popup belongs to the scope whose page spawned it. It creates its own editor tab and shows it;
  // VS Code reveals the new panel, whose visibility handler starts its screencast and marks it the
  // human's active tab. It is NOT made any scope's current tab (only the opener's tab stays current).
  private async handleNewPage(page: Page, opener?: PageEntry): Promise<void> {
    await this.registerPage(page, undefined, opener);
  }

  // Marks `page` as the primary active page for agent tools + collectors + currentUrl. Screencast
  // start/stop is NOT done here — each page's panel owns its stream via its visibility handler. Sync.
  private setActivePage(page: Page): void {
    this.activePage = page;
    const entry = this.pages.get(page);
    if (!entry) return;
    if (entry.lastUrl) this.currentUrl = entry.lastUrl;
  }

  // A host with chatBrowserPane restores pages from its own record, so only a VS Code page keeps this state.
  private savedPageState(entry: PageEntry, url: string): SavedPageState | undefined {
    if (this.platform.window.chatBrowserPane) return undefined;
    const owner = this.chatOwners?.tokenOf(entry.chat);
    const file = this.servedPages.get(entry.chat)?.toFile(url);
    return { ...(owner !== undefined ? { owner } : {}), ...(file !== undefined && isFileUrl(file) ? { file } : {}) };
  }

  private handlePageClosed(page: Page): void {
    const entry = this.pages.get(page);
    if (!entry) return;
    const ownerScopeId = entry.ownerScopeId;
    // Capture the closed tab's position BEFORE deleting so we can pick its right neighbor as the next
    // active page (survivors after it shift left by one).
    const closedIndex = [...this.pages.keys()].indexOf(page);
    this.pages.delete(page);
    void removeUploadCopies(entry.uploadCopies);
    this.screencast.releasePendingAck(entry, 'drop');
    if (entry.ackRestartTimer) clearTimeout(entry.ackRestartTimer);
    entry.picker.stopPicking().catch(() => {});
    // Dispose this page's editor tab. If the user closed the tab, the panel is already disposing and
    // this is a harmless no-op; if the page closed programmatically (window.close / closeTab), this
    // removes the now-orphaned editor tab.
    entry.panel.dispose();

    // Re-point the OWNING scope's current tab to another tab it owns (most-recent) or null — independent
    // of the human activePage neighbor logic below. Guarded on scopes.get(ownerScopeId) so a kept tab of
    // an already-disposed scope (errored subagent) closes safely with no registry entry.
    const scopeState = this.scopes.get(ownerScopeId);
    if (scopeState && scopeState.currentPage === page) {
      const remainingOwn = this.scopeTabs(ownerScopeId);
      scopeState.currentPage = remainingOwn.length > 0 ? remainingOwn[remainingOwn.length - 1]! : null;
    }

    // Placed before the early returns below so every exit path re-evaluates: this tab may have been the
    // only visible one, in which case the watchdog now has nothing to watch.
    this.screencast.syncWatchdog();

    // Last tab gone → end the whole session (unless we are already tearing down).
    if (this.pages.size === 0) {
      // On openChain, so a launch asked meanwhile waits for this context to close instead of starting Chrome on its profile beside it.
      if (!this.closing) {
        const close = this.openChain.then(() => (this.pages.size === 0 && !this.closing ? this.close() : undefined));
        this.openChain = close.catch((err) =>
          log(`[Browser] Close after last tab failed — ${err instanceof Error ? err.message : String(err)}`),
        );
      }
      return;
    }

    if (this.activePage !== page) return;
    this.activePage = null;
    // A popup hands back to its opener, else the right neighbor (else the new last tab). Bookkeeping only — VS Code
    // focuses an adjacent editor tab on close, and if that is a browser tab its visibility handler re-binds the screencast.
    const remaining = [...this.pages.keys()];
    const opener = entry.openerPage && this.pages.has(entry.openerPage) ? entry.openerPage : undefined;
    const next = opener ?? remaining[closedIndex] ?? remaining[remaining.length - 1];
    if (next) this.setActivePage(next);
  }

  // Loading follows the main frame's navigation request until its load event or failure; back/forward
  // availability is re-read from the page's history after every main-frame navigation.
  private trackNavigation(entry: PageEntry): void {
    const page = entry.page;
    const isMainNavigation = (request: Request): boolean => request.isNavigationRequest() && request.frame() === page.mainFrame();
    page.on('request', (request) => {
      if (isMainNavigation(request)) this.publishNavigation(entry, true);
    });
    page.on('requestfailed', (request) => {
      if (isMainNavigation(request)) this.publishNavigation(entry, false);
    });
    page.on('load', () => this.publishNavigation(entry, false));
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) this.publishNavigation(entry, entry.navigation.loading);
    });
  }

  private publishNavigation(entry: PageEntry, loading: boolean): void {
    if (entry.closing) return;
    entry.navigation = { ...entry.navigation, loading };
    entry.panel.updateNavigationState(entry.navigation);
    entry.controller.navigationHistory().then(({ currentIndex, entries }) => {
      if (!this.pages.has(entry.page)) return;
      entry.navigation = { ...entry.navigation, canGoBack: currentIndex > 0, canGoForward: currentIndex < entries.length - 1 };
      entry.panel.updateNavigationState(entry.navigation);
    }, (err: unknown) => log(`[Browser] Reading the page history failed — ${err instanceof Error ? err.message : String(err)}`));
  }

  private onMainFrameNavigated(entry: PageEntry, url: string): void {
    // Chromium's error page commits after the load failed; the address bar shows the address that failed instead.
    const errorPage = url.startsWith(CHROME_ERROR_PAGE_PREFIX);
    entry.unreachableUrl = errorPage ? entry.failedLoadUrl : null;
    entry.failedLoadUrl = null;
    if (!errorPage) {
      entry.lastUrl = url;
      if (entry.page === this.activePage) this.currentUrl = url;
    }
    // A main-frame navigation invalidates the old title and favicon; clear the title so the URL shows
    // until the title binding reports the new one, and refetch the favicon.
    entry.lastTitle = null;
    const shown = shownUrl(entry) ?? '';
    entry.panel.updateUrl(shown, this.savedPageState(entry, shown));
    this.applyTabIdentity(entry);
    // a remote authority's icons go through its context's proxy, as its pages do; only a local context fetches from Node
    const fetchIcon = this.network ? fetchIconThroughContext(() => this.context?.request) : fetchIconPinned();
    if (this.iconCacheDir) resolveFavicon(this.iconCacheDir, entry, (icon) => entry.panel.setIcon(icon), fetchIcon);
    // `Overlay.setInspectMode` is per-DOCUMENT, so after a navigation `Overlay.inspectNodeRequested`
    // can never fire for an in-flight pick. Left alone, `picking` stays true forever: the toolbar pick
    // button (`if (entry.picker.isPicking) return;`) goes permanently dead for this tab and every
    // programmatic pick throws 'Element picker is already active'.
    entry.picker.stopPicking().catch((err) =>
      log(`[Browser] Picker stop after navigation failed — ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  private handleDialog(entry: PageEntry, dialog: Dialog): void {
    // Read type/message BEFORE accepting: once the accept settles the dialog is answered and gone.
    const type = dialog.type();
    const raw = dialog.message();
    const message = raw.length > DIALOG_MESSAGE_MAX ? `${raw.slice(0, DIALOG_MESSAGE_MAX)}…(truncated)` : raw;
    // See registerPage: accept every dialog so flows never hang. Best-effort — a dialog can be
    // superseded by a navigation before we answer it, which rejects harmlessly but is still recorded:
    // the agent needs to know a dialog appeared even when our answer did not land.
    dialog.accept().then(
      () => this.recordDialog(entry, type, message, 'accepted'),
      (err) => {
        log(`[Browser] Dialog accept failed — ${err instanceof Error ? err.message : String(err)}`);
        this.recordDialog(entry, type, message, 'accept-failed');
      },
    );
  }

  private recordDialog(entry: PageEntry, type: string, message: string, answered: BrowserDialogRecord['answered']): void {
    entry.dialogs.push({ type, message, answered, timestamp: Date.now() });
    if (entry.dialogs.length > DIALOGS_MAX) {
      entry.dialogs.shift();
      // Dropping the oldest record shifts every remaining one down by one slot; without this the
      // watermark would point past already-reported records and re-report or skip them.
      entry.dialogsReportedUpTo = Math.max(0, entry.dialogsReportedUpTo - 1);
    }
  }

  // Held while the page has no entry, or has one but its held reports are not replayed yet, so they never land out of order.
  private earlyReportsOf(page: Page): EarlyBridgeReports | undefined {
    const held = this.earlyBridgeReports.get(page);
    if (held || this.pages.has(page)) return held;
    // a closed page's late flush would be held where no registration replays or deletes it
    if (page.isClosed()) return undefined;
    const early: EarlyBridgeReports = { console: [] };
    this.earlyBridgeReports.set(page, early);
    return early;
  }

  private replayEarlyBridgeReports(entry: PageEntry): void {
    const early = this.earlyBridgeReports.get(entry.page);
    if (!early) return;
    this.earlyBridgeReports.delete(entry.page);
    for (const batch of early.console) this.onConsoleBinding(entry.page, batch);
    if (early.cursor !== undefined) this.onCursorBinding(entry.page, early.cursor);
    if (early.title !== undefined) this.onTitleBinding(entry.page, early.title);
  }

  private onCursorBinding(page: Page | undefined, cursor: string): void {
    if (!page) return;
    const early = this.earlyReportsOf(page);
    if (early) {
      early.cursor = cursor;
      return;
    }
    const entry = this.pages.get(page);
    if (!entry) return;
    entry.lastCursor = cursor;
    entry.panel.setCursor(cursor);
  }

  private onTitleBinding(page: Page | undefined, title: string): void {
    if (!page) return;
    const early = this.earlyReportsOf(page);
    if (early) {
      early.title = title;
      return;
    }
    const entry = this.pages.get(page);
    if (!entry) return;
    entry.lastTitle = title || null;
    this.applyTabIdentity(entry);
  }

  /** Receives one batch from a page's in-page console bridge and records it into THAT tab's collector.
   *  The payload is page-controlled, so every field is validated before it is trusted. */
  private onConsoleBinding(page: Page | undefined, payloadJson: string): void {
    if (!page) {
      log('[Browser] Console bridge payload from an unknown page — ignored.');
      return;
    }
    const early = this.earlyReportsOf(page);
    if (early) {
      early.console.push(payloadJson);
      if (early.console.length > BRIDGE_EARLY_CONSOLE_BATCHES) early.console.shift();
      return;
    }
    const entry = this.pages.get(page);
    if (!entry) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadJson);
    } catch (err) {
      log(`[Browser] Console bridge payload parse failed — ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (!Array.isArray(parsed)) {
      log('[Browser] Console bridge payload was not an array — ignored.');
      return;
    }
    if (parsed.length > BRIDGE_CONSOLE_BATCH_MAX) {
      log(`[Browser] Console bridge batch of ${parsed.length} exceeded the cap — truncated.`);
    }
    for (const item of parsed.slice(0, BRIDGE_CONSOLE_BATCH_MAX)) {
      const { level, text } = (item ?? {}) as { level?: unknown; text?: unknown };
      if (typeof level !== 'string' || typeof text !== 'string') {
        log('[Browser] Console bridge entry had a non-string level/text — skipped.');
        continue;
      }
      // The per-entry text bound belongs to the collector, which caps and redacts on record — that
      // placement is what keeps the bound true for every producer, not just this one.
      entry.consoleCollector.record(level.slice(0, BRIDGE_CONSOLE_LEVEL_MAX_CHARS), text);
    }
  }

  // Bind a page's dedicated editor tab (toolbar/input/screencast) to its OWN entry — every handler
  // acts on `entry`, never a shared "active" panel. Runs once per page in doRegisterPage.
  private wirePanel(entry: PageEntry): void {
    const panel = entry.panel;
    const controller = entry.controller;

    // Closing THIS editor tab closes THIS page. handlePageClosed disposes the panel and, when it was
    // the last tab, ends the whole session.
    panel.onClose(() => {
      entry.closing = true;
      entry.page.close().catch((err) =>
        log(`[Browser] Tab close failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    panel.onMouseDown((x, y, button, buttons, clickCount, modifiers) => {
      if (entry.picker.isPicking) {
        controller.getNodeForLocation(x, y)
          .then(result => entry.picker.handleInspectNodeRequested(result.backendNodeId))
          .catch(err => log(`[Browser] Pick click failed — ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      controller.dispatchMouseEvent('mousePressed', x, y, {
        button: jsButtonToCdp(button),
        clickCount,
        buttons,
        modifiers,
      }).catch(err => log(`[Browser] Mouse down failed — ${err instanceof Error ? err.message : String(err)}`));
    });
    panel.onMouseUp((x, y, button, buttons, clickCount, modifiers) => {
      if (entry.picker.isPicking) return;
      controller.dispatchMouseEvent('mouseReleased', x, y, {
        button: jsButtonToCdp(button),
        clickCount,
        buttons,
        modifiers,
      }).catch(err => log(`[Browser] Mouse up failed — ${err instanceof Error ? err.message : String(err)}`));
    });
    panel.onPaste((text) => {
      controller.insertText(text).catch(err =>
        log(`[Browser] Paste failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    panel.onInsertText((text) => {
      controller.insertText(text).catch(err =>
        log(`[Browser] Composed text insert failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    panel.onCopy(() => {
      // DOM-only read → Patchright's ISOLATED world via page.evaluate (no raw Runtime.evaluate in the
      // main world). page.evaluate returns the value DIRECTLY — no `{ value }` unwrapping.
      controller.getPage().evaluate(GET_SELECTED_TEXT_EXPR)
        .then(async result => {
          const text = typeof result === 'string' ? result : '';
          if (text) await this.platform.clipboard.writeText(text);
        })
        .catch(err => log(`[Browser] Copy failed — ${err instanceof Error ? err.message : String(err)}`));
    });
    panel.onCut(() => {
      controller.getPage().evaluate(GET_SELECTED_TEXT_EXPR)
        .then(async result => {
          const text = typeof result === 'string' ? result : '';
          if (!text) return;
          // The selection is deleted only once it is on the clipboard, so a failed copy loses nothing.
          await this.platform.clipboard.writeText(text);
          // INTENTIONAL ASYMMETRY — do not "tidy" this to page.evaluate like the read above. Reading
          // the selection is a pure DOM read and the DOM is shared across worlds, but execCommand
          // operates on the MAIN world's selection/editing state, which the isolated world does not
          // share. This one stays on the main world because it is a WRITE.
          controller.evaluate("document.execCommand('delete')", false).catch(err =>
            log(`[Browser] Cut delete failed — ${err instanceof Error ? err.message : String(err)}`),
          );
        })
        .catch(err => log(`[Browser] Cut failed — ${err instanceof Error ? err.message : String(err)}`));
    });
    panel.onKey((key, code, text, keyCode, modifiers, phase) => {
      const vk = keyCode || 0;
      // Modifier keys arrive as separate down/up halves so a held Shift stays held for the keys typed
      // under it; synthesising an immediate pair would release it before the next keystroke.
      if (phase === 'down') {
        controller.dispatchKeyEvent('keyDown', { key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
          .catch(err => log(`[Browser] Key down failed — ${err instanceof Error ? err.message : String(err)}`));
      } else if (phase === 'up') {
        controller.dispatchKeyEvent('keyUp', { key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
          .catch(err => log(`[Browser] Key up failed — ${err instanceof Error ? err.message : String(err)}`));
      } else if (key === 'Enter') {
        // Enter must carry text '\r' on keyDown (Puppeteer behavior) so it commits in inputs.
        controller.dispatchKeyEvent('keyDown', { key, code, text: '\r', modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }).then(() =>
          controller.dispatchKeyEvent('keyUp', { key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }),
        ).catch(() => {});
      } else if (text) {
        controller.dispatchKeyEvent('keyDown', { key, code, text, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }).then(() =>
          controller.dispatchKeyEvent('keyUp', { key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }),
        ).catch(() => {});
      } else {
        controller.dispatchKeyEvent(keyDownType(vk, modifiers, process.platform), { key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }).then(() =>
          controller.dispatchKeyEvent('keyUp', { key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }),
        ).catch(() => {});
      }
    });
    panel.onScroll((x, y, deltaX, deltaY) => {
      controller.dispatchWheelEvent(x, y, deltaX, deltaY).catch(() => {});
    });
    panel.onFrameRendered((frameId) => this.screencast.onFrameRendered(entry, frameId));
    // The webview already debounces (ResizeObserver, 150ms), so this runs straight through — but it is
    // serialized per tab: resizeEntry awaits several CDP calls, and two overlapping runs could land A's
    // stopScreencast after B's startScreencast, leaving the stream dead. Latest-wins: sizes requested
    // during an in-flight run collapse into one trailing run at the newest size, so a slow drag costs
    // one extra resize, not one per event. The page-closed guard covers a run that outlived the tab.
    let latestResize: { width: number; height: number; dpr: number } | null = null;
    panel.onResize((width, height, dpr) => {
      latestResize = { width, height, dpr };
      entry.resizeChain = entry.resizeChain.then(() => {
        const target = latestResize;
        latestResize = null;
        if (!target || !this.pages.has(entry.page)) return;
        return this.resizeEntry(entry, target.width, target.height, target.dpr).catch((err) =>
          log(`[Browser] Viewport resize failed — ${err instanceof Error ? err.message : String(err)}`),
        );
      });
    });
    panel.onMouseMove((x, y, buttons) => {
      const button = buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none' as const;
      controller.dispatchMouseEvent('mouseMoved', x, y, { button, buttons }).catch(() => {});
    });
    // Enforced HOST-side, not in the webview's input handler: the webview is the untrusted end of this
    // channel, so a check that lives only there is a check an attacker-controlled message skips.
    panel.onNavigate((typed) => {
      const address = typedAddress(typed);
      if (!address || !isNavigableUrl(address.url)) {
        log(address ? `[Browser] Refused address-bar navigation to a non-web address: ${navigationOrigin(address.url)}` : '[Browser] Refused address-bar text that is not an address');
        const shown = shownUrl(entry) ?? this.currentUrl ?? '';
        panel.updateUrl(shown, this.savedPageState(entry, shown));
        return;
      }
      const navUrl = address.url;
      void (async () => {
        const { errorText } = await controller.navigate(navUrl);
        if (errorText === undefined) return;
        logFailedNavigation(navUrl, errorText);
        const fallback = address.upgraded ? httpFallbackUrl(navUrl, errorText) : undefined;
        if (fallback === undefined) return;
        const { host, hostname } = new URL(navUrl);
        log(`[Browser] ${isServedGrantHost(hostname) ? navigationOrigin(navUrl) : host} did not load over https (${errorText}); loading it over http`);
        const fallbackLoad = await controller.navigate(fallback);
        if (fallbackLoad.errorText !== undefined) logFailedNavigation(fallback, fallbackLoad.errorText);
      })().catch((err) =>
        log(`[Browser] Navigate failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    // Driven through Playwright rather than main-world JS: a page can override history.back /
    // location.reload and hijack the toolbar, and this issues no Runtime.evaluate at all.
    panel.onGoBack(() => {
      entry.page.goBack().catch((err) =>
        log(`[Browser] Back failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    panel.onGoForward(() => {
      entry.page.goForward().catch((err) =>
        log(`[Browser] Forward failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    panel.onReload(() => {
      entry.page.reload().catch((err) =>
        log(`[Browser] Reload failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    panel.onPickElement(() => {
      if (entry.picker.isPicking) return;
      panel.setPickingState(true);
      entry.picker.startPicking()
        .then((attachment) => {
          panel.setPickingState(false);
          panel.showElementInfo({
            selector: attachment.selector,
            tagName: attachment.tagName,
            boundingBox: attachment.boundingBox,
            padding: attachment.computedStyles['padding'] ?? '',
          });
          this.broadcastToChat?.(attachment, entry.chat);
        })
        .catch((err) => {
          panel.setPickingState(false);
          log(`[Browser] Toolbar pick failed — ${err instanceof Error ? err.message : String(err)}`);
        });
    });
    panel.onOpenDevTools(() => {
      this.openDevToolsFor(entry).catch(err =>
        log(`[Browser] DevTools failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    panel.onTabNew(() => {
      // `+` is a HUMAN action, so the tab belongs to the human scope of the page's chat regardless of which
      // scope owns the page it was clicked on. Opening it in the panel's own scope would re-point a running
      // subagent's current tab at a blank page the human, not the agent, asked for.
      this.openNewTab(this.humanScopeId(entry.chat)).catch(err =>
        log(`[Browser] New tab failed — ${err instanceof Error ? err.message : String(err)}`),
      );
    });
    // Visibility records intent. A webview that is not listening (being built, or rebuilt after a host
    // discarded it on hide) would drop every post, so `ready` below is the ordering authority for it.
    // A host that keeps the hidden page (panel.listening stays set) posts no `ready` on show, so the
    // hidden-to-shown edge starts the stream itself.
    panel.onVisibilityChange((visible) => {
      if (!visible) {
        entry.wantsStream = false;
        entry.health.noteStopped();
        // The webview is being torn down asynchronously and the frame we posted may never paint, so
        // settle the outstanding ack here rather than waiting on a frameRendered that will never come.
        this.screencast.releasePendingAck(entry, 'ack');
        controller.stopScreencast().catch((err) =>
          log(`[Browser] Stop screencast on hide failed: ${err instanceof Error ? err.message : String(err)}`),
        );
        this.screencast.syncWatchdog();
        return;
      }
      // Fires on focus changes too, while the stream already runs; only the hidden-to-shown edge starts it.
      const shown = !entry.wantsStream;
      entry.wantsStream = true;
      // Arms the stall clock here, where the intent is formed, not in `start()`. A webview that never
      // posts `ready` would otherwise leave the watchdog with nothing to measure and the panel waiting
      // on frames forever.
      entry.health.noteWanted();
      this.setActivePage(entry.page);
      this.screencast.syncWatchdog();
      if (shown && panel.listening) this.streamToPanel(entry, 'show');
    });
    panel.onReady(() => this.streamToPanel(entry, 'ready'));
  }

  // The webview is listening, so this is the first moment a post can land. Replaying state before starting
  // the stream is what makes "the viewport is known before the first frame" true rather than hoped for.
  private streamToPanel(entry: PageEntry, trigger: 'ready' | 'show'): void {
    this.resyncPanel(entry);
    if (!entry.wantsStream) return;
    this.screencast.start(entry).catch((err) =>
      log(`[Browser] Start screencast on ${trigger} failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  /** Replay every piece of panel state the host owns into a freshly-listening webview. Idempotent:
   *  a panel can go through any number of hide→show→ready cycles. */
  private resyncPanel(entry: PageEntry): void {
    const panel = entry.panel;
    const shown = shownUrl(entry) ?? this.currentUrl ?? '';
    panel.updateUrl(shown, this.savedPageState(entry, shown));
    panel.updateViewport(entry.viewport.width, entry.viewport.height);
    panel.setPickingState(entry.picker.isPicking);
    panel.setCursor(entry.lastCursor ?? 'default');
    if (this.platform.window.chatBrowserPane) panel.updateNavigationState(entry.navigation);
    // A repaint of an already-acked frame, not a live CDP frame: it gets a fresh id but no pendingAck,
    // so its frameRendered reply lands on a null pendingAck and no-ops.
    if (entry.lastFrame) {
      panel.pushFrame(entry.lastFrame.bytes, entry.lastFrame.deviceWidth, entry.lastFrame.deviceHeight, entry.nextFrameId++);
    }
  }

  // The ONLY panel-construction path — a deserialized panel is disposed and rebuilt here rather than
  // adopted, because retainContextWhenHidden is fixed at createWebviewPanel time and cannot be cleared
  // on a live panel. No state is posted and no stream is started: the panel's webview is not listening
  // yet, so both belong to the `ready` handler.
  private presentPanel(entry: PageEntry): void {
    const panel = entry.panel;
    const url = entry.lastUrl ?? this.currentUrl ?? 'about:blank';
    const opener = entry.openerPage ? this.pages.get(entry.openerPage)?.panel.host ?? undefined : undefined;
    panel.show(url, this.browserColumn, entry.chat, this.restoreIds.get(entry.page), opener);
    this.browserColumn = panel.viewColumn ?? this.browserColumn;
    this.applyTabIdentity(entry);
    if (panel.visible) {
      entry.wantsStream = true;
      entry.health.noteWanted();
      this.setActivePage(entry.page);
    }
    this.screencast.syncWatchdog();
  }

  // Opens DevTools for the active tab (used by the extension command). Per-tab toolbar buttons call
  // openDevToolsFor directly with their own entry.
  toggleDevTools(): void {
    const active = this.getActiveEntry();
    if (!active) {
      log('[Browser] Cannot open DevTools — no active page');
      return;
    }
    this.openDevToolsFor(active).catch(err =>
      log(`[Browser] DevTools failed — ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  // Chrome is launched with --remote-debugging-port=0, so it writes the chosen port to the
  // DevToolsActivePort file in the user-data-dir (line 1 = port). Playwright drives its own connection
  // over a pipe, so the port coexists and the external DevTools can attach to the same targets. We read
  // the port from that file (no child_process stderr parse), find the given page's target, and open
  // the localhost DevTools URL — no detach/reattach dance, which is unnecessary now Playwright owns the
  // persistent connection.
  private async openDevToolsFor(entry: PageEntry): Promise<void> {
    // A relaunch is required because --remote-debugging-port is a launch-time Chromium flag: there is
    // no way to open the port on a running browser, and offering a live retry would be a lie.
    if (!this.readDevToolsPortSetting()) {
      const choice = await this.platform.notifications.warn(
        l('DevTools is unavailable because the debugging port is disabled by damocles.browser.devToolsPort. Enable the setting and relaunch the browser. The port is a launch-time flag and cannot be turned on for a running browser.'),
        [l('Open Settings')],
      );
      if (choice === 0) {
        await this.platform.editor.openHostSettings('damocles.browser.devToolsPort', 'integrations');
      }
      return;
    }
    const port = await this.readDevToolsPort();
    if (!port) {
      log('[Browser] Cannot open DevTools — DevToolsActivePort unavailable');
      return;
    }

    let targetId: string | null = null;
    try {
      const targets = await fetchJson<CdpPageJson[]>(`http://127.0.0.1:${port}/json`);
      const currentUrl = entry.page.url();
      const match = targets.find((t) => t.type === 'page' && t.url === currentUrl)
        ?? targets.find((t) => t.type === 'page');
      targetId = match?.id ?? null;
    } catch (err) {
      log(`[Browser] DevTools target lookup failed — ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!targetId) {
      log('[Browser] Cannot open DevTools — no page target found');
      return;
    }

    const devtoolsUrl = `http://127.0.0.1:${port}/devtools/inspector.html?ws=127.0.0.1:${port}/devtools/page/${targetId}`;
    await this.platform.shell.openExternal(devtoolsUrl);
  }

  private async readDevToolsPort(): Promise<number | null> {
    if (!this.userDataDir) return null;
    try {
      const content = await fsp.readFile(join(this.userDataDir, 'DevToolsActivePort'), 'utf8');
      const firstLine = content.split('\n')[0]?.trim();
      const port = firstLine ? parseInt(firstLine, 10) : NaN;
      if (!Number.isFinite(port)) return null;
      // DevToolsActivePort survives a crashed launch, so the port it names may now belong to an
      // unrelated local process that openExternal would aim the user at. Only a Chrome-shaped
      // /json/version payload proves the port is still our browser.
      const version = await fetchJson<{ Browser?: unknown }>(`http://127.0.0.1:${port}/json/version`);
      if (typeof version?.Browser === 'string' && /^(Headless)?Chrome\//.test(version.Browser)) return port;
      log(`[Browser] Ignoring stale DevToolsActivePort ${port} — not a Chrome DevTools endpoint`);
      return null;
    } catch (err) {
      log(`[Browser] DevTools port probe failed — ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  // Sets this page's editor-tab label to its title, falling back to its URL until a title exists.
  private applyTabIdentity(entry: PageEntry): void {
    const url = shownUrl(entry);
    if (!url) return;
    entry.panel.setTabTitle(entry.lastTitle, url);
  }

  // Resize a single page to its own editor tab's size (panels can differ under split view). Restarts
  // that page's screencast at the new size if the panel is visible.
  private async resizeEntry(entry: PageEntry, width: number, height: number, dpr: number): Promise<void> {
    entry.viewport = { width, height, dpr: Math.min(dpr, MAX_DEVICE_SCALE) };
    // Track the most-recent size as the default for the NEXT launch. Not applied to existing tabs or
    // to `launchViewport`, neither of which this resize changes.
    this.viewport = { ...entry.viewport };
    try {
      await entry.controller.setViewport(width, height, entry.viewport.dpr);
    } catch (err) {
      log(`[Browser] Viewport set failed — ${err instanceof Error ? err.message : String(err)}`);
    }
    entry.panel.updateViewport(width, height);
    // Stopping the stream abandons any frame the webview has not painted yet, so settle it first.
    this.screencast.releasePendingAck(entry, 'ack');
    // Guard the stop: a rejected stopScreencast (e.g. the CDP send timed out) must not skip the
    // restart, or the panel would be left with a stale-sized stream and no recovery.
    await entry.controller.stopScreencast().catch((err) =>
      log(`[Browser] Stop screencast on resize failed: ${err instanceof Error ? err.message : String(err)}`),
    );
    if (entry.panel.visible) await this.screencast.start(entry);
  }

  // The persistent context closed on its own (Chrome crashed or was killed externally). With one editor
  // tab per page, there is no single recovery panel to keep alive, so the session is torn down: every
  // browser editor tab closes and the service is reset. The user/agent reopens the browser to recover.
  private handleContextGone(context: BrowserContext): void {
    // Only the LIVE context triggers teardown. A superseded context (torn down, or replaced by a
    // relaunch) firing 'close' must not be misrouted — every intentional teardown nulls/replaces
    // `this.context` before closing.
    if (this.context !== context) return;
    if (this.closing) return;
    log('[Browser] Browser context closed unexpectedly — tearing down the session.');
    // Every browser editor tab is about to vanish; without this the user has no way to tell an
    // unexpected Chrome exit from the extension losing their tabs for no reason.
    this.platform.notifications.warn(l('The browser closed unexpectedly. Open it again to continue.')).catch((err: unknown) =>
      log(`[Browser] Could not show the browser-closed notice — ${err instanceof Error ? err.message : String(err)}`),
    );
    this.close().catch((err) =>
      log(`[Browser] Cleanup after context loss failed — ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  /**
   * Release everything one page owns. Its own method because every teardown path owes the SAME set of
   * obligations — the pending screencast ack, the debounced ack-restart, the picker and the editor tab
   * — and duplicating them is how one path quietly ends up missing one.
   */
  private disposeEntry(entry: PageEntry): void {
    entry.closing = true;
    this.screencast.releasePendingAck(entry, 'drop');
    if (entry.ackRestartTimer) clearTimeout(entry.ackRestartTimer);
    entry.picker.stopPicking().catch(() => {});
    entry.panel.dispose();
  }

  /**
   * The ONE teardown path: every page released, the context closed, the service reset to a reusable
   * disconnected state. `close()`, `dispose()` and the unexpected-exit handler all route through here,
   * so each obligation is written down exactly once.
   *
   * `awaitContextClose` is the only difference between the callers. An explicit `close()` waits for
   * Chrome to actually exit; `dispose()` on extension shutdown also waits, so Chrome does not outlive
   * the extension host — the state reset before it is synchronous either way, so the service is
   * immediately reusable regardless.
   */
  private async teardown(awaitContextClose: boolean): Promise<void> {
    const closed = this.releaseContext();
    this.resetState();
    if (awaitContextClose) await closed;
  }

  /**
   * Release every page and the context itself, WITHOUT resetting the service's own state. Returns the
   * context-close promise so the caller decides whether to wait.
   *
   * Split from {@link BrowserService.resetState} for the failed-launch path alone: that one tears the
   * half-built context down but must keep `currentUrl`, because its caller decides whether to clear it
   * and a recovery panel needs it to relaunch on Reload.
   */
  private releaseContext(): Promise<void> {
    // Marked first so the context 'close' event handler treats this as an intentional teardown rather
    // than a crash to recover from.
    this.closing = true;
    const uploadCopies = [...this.pages.values()].flatMap((entry) => entry.uploadCopies);
    for (const entry of this.pages.values()) this.disposeEntry(entry);
    this.pages.clear();
    this.activePage = null;
    const ctx = this.context;
    this.context = null;
    // The rules are routes on a context that is going away, so drop them WITHOUT unrouting. Done
    // synchronously so listInterceptRules() never reports phantoms while the close settles.
    this.interceptManager.forget();
    if (!ctx) return removeUploadCopies(uploadCopies);
    return ctx.close().catch((err) => log(`[Browser] Context close failed — ${err instanceof Error ? err.message : String(err)}`)).then(() => removeUploadCopies(uploadCopies));
  }

  /** Return the service to a fresh, reusable disconnected state. Synchronous, and never touches the
   *  context or the pages — {@link BrowserService.teardown} owns those. */
  private resetState(): void {
    // Collectors + upload staging are per-tab (disposed with their entries) — nothing service-level to
    // clear. Reset the scope registry to every open chat's human scope, which lives as long as its chat
    // and is built into its agent's tools once; orphaned subagent scopes drop out.
    this.scopes = new Map<string, ScopeState>(
      [...this.chatScopeIds].map(([chat, id]): [string, ScopeState] => [id, { currentPage: null, chat }]),
    );
    this.userAgentCheck = null;
    this.state = 'disconnected';
    // Must follow the state reset above (and teardown's pages.clear()): syncWatchdog reads both, and
    // running it any earlier would see a populated map of visible panels and keep the interval alive
    // across teardown.
    this.screencast.syncWatchdog();
    this.currentUrl = null;
    this.browserColumn = undefined;
    this.userDataDir = null;
    this.iconCacheDir = null;
    this.downloadManager.reset();
    this.closing = false;
  }

  /** Extension shutdown, and a remote authority's release. Awaits the context close so Chrome does not outlive the
   *  extension host — a guarantee that holds only because every caller up to `deactivate` awaits this promise — and a
   *  launch still in flight, whose context closes as it arrives, so nothing holds the profile once this settles. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.chatOwnersSubscription?.dispose();
    this.pendingRestores = [];
    await this.teardown(true);
    await this.openChain;
  }
}

// an authority key as a path segment: `ssh+<hostId>`, `wsl+<distro>`, `container+<hex>` or `loopback`; never ending in '.',
// which Windows strips, so two authorities never share one profile folder
const AUTHORITY_SEGMENT = /^[a-z]+(\+[A-Za-z0-9_.-]{0,127}[A-Za-z0-9_-])?$/;

/** What starts a remote authority's client-network proxy; the proxy module in production, a stand-in in tests. */
export type StartProxy = (policy: ClientNetworkPolicy) => Promise<ClientNetworkProxy>;

/**
 * One BrowserService, and so one Patchright persistent context and profile, per authority on this computer's core: local chats
 * keep ~/.damocles/browser-profile and no proxy; each remote authority gets ~/.damocles/browser-profiles/<authority>/ and
 * its own client-network proxy, kept current from the clientNetwork mirror (docs/invariants.md "Ports and the remote browser").
 */
export class BrowserServices {
  private readonly remote = new Map<string, BrowserService>();
  private readonly policies = new Map<string, ClientNetworkPolicy>();
  private readonly proxies = new Map<string, Promise<ClientNetworkProxy>>();
  private readonly platform: Platform;
  private readonly localService: BrowserService;
  private readonly startProxy: StartProxy;

  constructor(platform: Platform, localService: BrowserService, startProxy: StartProxy = (policy) => startClientNetworkProxy(policy)) {
    this.platform = platform;
    this.localService = localService;
    this.startProxy = startProxy;
  }

  forAuthority(authority: string): BrowserService {
    if (authority === 'local') return this.localService;
    const known = this.remote.get(authority);
    if (known) return known;
    if (!AUTHORITY_SEGMENT.test(authority)) throw new Error(`${JSON.stringify(authority.slice(0, 64))} is not an authority`);
    const service: BrowserService = new BrowserService(this.platform, {
      profileDir: remoteProfileDir(authority),
      network: async () => {
        // a launch its authority's release overtook starts no proxy, which nothing would close
        if (this.remote.get(authority) !== service) throw new Error(`The browser of ${authority} was released`);
        return { server: (await this.proxyOf(authority)).url, args: REMOTE_CONTEXT_CHROME_ARGS };
      },
    });
    this.remote.set(authority, service);
    return service;
  }

  /** A clientNetwork mirror delta: the host's forwarded local ports and its local-network switch. */
  setClientNetwork(authority: string, policy: ClientNetworkPolicy): void {
    this.policies.set(authority, policy);
    void this.proxies.get(authority)?.then((proxy) => proxy.update(policy), () => undefined);
  }

  /** The authority's context and proxy close, so its profile can be removed; a later page starts both again. */
  async release(authority: string): Promise<void> {
    const service = this.remote.get(authority);
    const proxy = this.proxies.get(authority);
    this.remote.delete(authority);
    this.proxies.delete(authority);
    this.policies.delete(authority);
    await service?.dispose();
    await proxy?.then((started) => started.close(), () => undefined);
  }

  private proxyOf(authority: string): Promise<ClientNetworkProxy> {
    let proxy = this.proxies.get(authority);
    if (!proxy) {
      const started = this.startProxy(this.policies.get(authority) ?? CLOSED_CLIENT_NETWORK);
      // a proxy that failed to start is started again by the next launch; a newer one for the authority stays
      started.catch(() => {
        if (this.proxies.get(authority) === started) this.proxies.delete(authority);
      });
      this.proxies.set(authority, started);
      proxy = started;
    }
    return proxy;
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.remote.values()].map((service) => service.dispose()));
    this.remote.clear();
    const proxies = [...this.proxies.values()];
    this.proxies.clear();
    await Promise.all(proxies.map((proxy) => proxy.then((started) => started.close(), () => undefined)));
  }
}
