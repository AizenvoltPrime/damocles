import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { WebContentsView, type BrowserWindow, type IpcMainEvent, type Rectangle, type WebContents } from 'electron';
import type { Disposable } from '../../platform/disposable';
import type { PanelHost, PanelOptions } from '../../platform/window-service';
import { restoredWorkspaceFolderKey } from '../../shared/restored-folder-key';
import { browserPageHtml, type BrowserPageStrings } from '../../shared/browser-page-html';
import { chatPageHtml, errorPageHtml, type ErrorPageStrings, type PageSpec } from '../../shared/panel-html';
import type { HostActionResult } from '../../shared/connect-failure';
import { parseForgePageTarget, type ForgePageOpen, type ForgePageTarget } from '../../shared/forge/tool-details';
import { MAX_MODAL_SCRIMS, NO_MODAL_LAYERS, type DraftPart, type DraftRecord, type DraftStatus, type ModalLayers } from '../../shared/damocles-bridge';
import { CHAT_WORKER_SRC } from '../app-urls';
import { PAGE_STATE_TYPES } from '../core-protocol';
import { HOST_ID } from '../daemon/control-messages';
import { isArtifactId } from '../../shared/types/artifacts';
import { isDesignId } from '../../shared/design-paths';
import { PANEL_CHANNELS, PANEL_HOST_ACTIONS, type PanelArtifactExport, type PanelArtifactImport, type PanelConnection, type PanelDesignExport, type PanelHostAction, type PanelHostLabel, type PanelHostNames, type PanelInit, type PanelQueueAction, type PanelStar, type PanelTheme } from '../preload/panel-channels';
import { MAX_COPY_IN_PATH_LENGTH } from '../preload/shell-channels';
import { onWindowActivated, onWindowDeactivated } from './activation-focus';
import { GestureGrant, isActivationKey, isPrimaryClick } from './clipboard-gestures';
import type { PanelStateStore } from './panel-state-store';
import { APP_ORIGIN, isPanelId, panelPageUrl } from './protocol';
import { loadAppPage, loggableUrl, mainFrameLoadFailed, registerPanelContents } from './security';
import { chatSeeThrough, currentTheme, shownBackground, shownChatBackground } from './theme';
import { parkedBounds, revealAfterPaint } from './chat-reveal';
import { isDraftPartKind } from './draft-parts';

export interface SenderEvent {
  readonly sender: unknown;
  readonly senderFrame: { readonly url: string; readonly parent: unknown } | null;
}

/** An IPC message is accepted only from the panel's own view, from its main frame, on its own app:// page. */
export function isPanelSender(event: SenderEvent, contents: unknown, pageUrl: string): boolean {
  const frame = event.senderFrame;
  return event.sender === contents && frame !== null && frame.parent === null && frame.url === pageUrl;
}

// Messages carry pasted images as base64; the state is a few ids and is rewritten to panels.json on every change.
export const MAX_MESSAGE_JSON_CHARS: number = 64 * 1024 * 1024;
export const MAX_STATE_JSON_CHARS: number = 64 * 1024;

/**
 * IPC delivers structured clones (BigInt, Map, cycles …); a JSON round trip gives core exactly the JSON-shaped
 * value the VS Code webview delivers. Undefined when the payload has no JSON form or exceeds maxChars.
 */
export function asJsonValue(payload: unknown, maxChars: number): { readonly value: unknown } | undefined {
  let json: string | undefined;
  try {
    json = JSON.stringify(payload);
  } catch {
    return undefined;
  }
  if (json === undefined) return { value: undefined };
  if (json.length > maxChars) return undefined;
  return { value: JSON.parse(json) as unknown };
}

// Every webview→host message in the contract is an object with a string `type`.
export function isWebviewMessage(value: unknown): value is { readonly type: string } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as { type?: unknown }).type === 'string';
}

// The webview persists a plain object (session id, folder key) or clears it.
export function isWebviewState(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'object' && !Array.isArray(value));
}

const exactKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** `{}` or `{path}` with one bounded string; the path is still unchecked text, which the bundle path rule checks before any read. */
export function parsePanelArtifactImport(payload: unknown): PanelArtifactImport | undefined {
  if (exactKeys(payload, [])) return {};
  const filePath = exactKeys(payload, ['path']) ? payload['path'] : undefined;
  return typeof filePath === 'string' && filePath.length > 0 && filePath.length <= MAX_COPY_IN_PATH_LENGTH ? { path: filePath } : undefined;
}

/** Exactly `{artifactId}` with an artifact id's shape; core checks the chat may open it. */
export function parsePanelArtifactExport(payload: unknown): PanelArtifactExport | undefined {
  const artifactId = exactKeys(payload, ['artifactId']) ? payload['artifactId'] : undefined;
  return isArtifactId(artifactId) ? { artifactId } : undefined;
}

/** Exactly `{designId}` with a design id's wire shape; core checks the chat may open it. */
export function parsePanelDesignExport(payload: unknown): PanelDesignExport | undefined {
  const designId = exactKeys(payload, ['designId']) ? payload['designId'] : undefined;
  return typeof designId === 'string' && isDesignId(designId) ? { designId } : undefined;
}

// A page that kills its renderer on every load is left dead rather than reloaded in a loop.
const MAX_CRASHES_IN_WINDOW = 3;
const CRASH_WINDOW_MS = 60_000;
// A see-through chat view's background: the shell's wallpaper shows wherever its page paints nothing.
const SEE_THROUGH = '#00000000';
// An isolated world of main's own, apart from the preload's, where it waits for a page's frames.
const PAINT_WORLD_ID = 1001;

// one wait per page, so every switch to a chat that is still loading shares its listener
const firstFrames = new WeakMap<WebContents, Promise<void>>();

/** Settles once the page has loaded and rendered two frames since: the second one is on screen. */
function firstFrame(contents: WebContents): Promise<void> {
  const pending = firstFrames.get(contents);
  if (pending) return pending;
  const wait = awaitFirstFrame(contents).finally(() => firstFrames.delete(contents));
  firstFrames.set(contents, wait);
  return wait;
}

async function awaitFirstFrame(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) return;
  if (contents.isLoadingMainFrame() || contents.getURL() === '') await new Promise<void>((resolve) => contents.once('did-finish-load', () => resolve()));
  if (contents.isDestroyed()) return;
  await contents.executeJavaScriptInIsolatedWorld(PAINT_WORLD_ID, [{ code: 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))' }]);
}

export { CHAT_WORKER_SRC };

// A favicon larger than this is not inlined into the editor state that is resent on every change.
export const MAX_ICON_BYTES: number = 32 * 1024;

const ICON_MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

/**
 * The data: URL of an icon file, or undefined for an unknown type or a file over MAX_ICON_BYTES. Reads through original-fs, so
 * a file packed in app.asar needs resource-fs.ts instead.
 */
export async function iconDataUrl(iconPath: string): Promise<string | undefined> {
  const mime = ICON_MIME_TYPES[path.extname(iconPath).toLowerCase()];
  if (mime === undefined) return undefined;
  const stat = await fs.stat(iconPath);
  if (!stat.isFile() || stat.size > MAX_ICON_BYTES) return undefined;
  return `data:${mime};base64,${(await fs.readFile(iconPath)).toString('base64')}`;
}

class Listeners<A extends unknown[]> {
  private readonly set = new Set<(...args: A) => void>();

  add(listener: (...args: A) => void): Disposable {
    this.set.add(listener);
    return { dispose: () => { this.set.delete(listener); } };
  }

  fire(...args: A): void {
    for (const listener of [...this.set]) listener(...args);
  }

  clear(): void {
    this.set.clear();
  }
}

// The page state its editor tab shows, read from the host messages core posts to the page (urlChanged, navigationState,
// pickingStateChanged); the page renderer is never asked.
export interface ObservedPage {
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  picking: boolean;
}

/** Folds one host→page message into the observed page state; true when it changed. */
export function observePageMessage(page: ObservedPage, message: unknown): boolean {
  const data = message as { type?: unknown; url?: unknown; loading?: unknown; canGoBack?: unknown; canGoForward?: unknown; picking?: unknown } | null;
  if (typeof data !== 'object' || data === null) return false;
  if (data.type === 'urlChanged' && typeof data.url === 'string') {
    if (data.url === page.url) return false;
    page.url = data.url;
    return true;
  }
  if (data.type === 'navigationState' && typeof data.loading === 'boolean' && typeof data.canGoBack === 'boolean' && typeof data.canGoForward === 'boolean') {
    if (data.loading === page.loading && data.canGoBack === page.canGoBack && data.canGoForward === page.canGoForward) return false;
    page.loading = data.loading;
    page.canGoBack = data.canGoBack;
    page.canGoForward = data.canGoForward;
    return true;
  }
  if (data.type === 'pickingStateChanged' && typeof data.picking === 'boolean') {
    if (data.picking === page.picking) return false;
    page.picking = data.picking;
    return true;
  }
  return false;
}

// Where a chat's browser pages show: the editor's browser tabs (browser-tabs.ts), which own every page view's placement.
export interface PagesHost {
  pageAdded(page: DesktopPanel): void;
  pageRemoved(page: DesktopPanel): void;
  pageChanged(page: DesktopPanel): void;
  pageRevealed(page: DesktopPanel): void;
  chatSelected(chat: DesktopPanel | undefined): void;
  chatClosed(chat: DesktopPanel): void;
}

// The localized text main builds the error and browser pages with.
export interface PageStrings {
  readonly error: ErrorPageStrings;
  readonly browser: BrowserPageStrings;
}

interface PanelViewsDeps {
  readonly window: BrowserWindow;
  // the root holding dist/webview and resources, which a chat page loads its bundle and logo from
  readonly resourceRoot: string;
  readonly pageStrings: () => PageStrings;
  // this device's language, the one its views get in languageChange, so a chat page first renders in it
  readonly language: () => string;
  // the host of a remote chat's authority as this computer's host store names it, never as its core does; undefined for a local chat
  readonly hostLabel: (authority: string) => PanelHostLabel | undefined;
  // every saved host's name, color and away facts by host id, which chat pages name a host by id with
  readonly hostNames: () => PanelHostNames;
  // a remote chat page's banner asked to reconnect, sign in, show the log or edit its own host
  readonly onHostAction: (panel: DesktopPanel, action: PanelHostAction) => void;
  // a chat page's Connect on a saved host by its id (the picker's offline endpoint host), answered with how the attempt ended;
  // throws for an id that names none
  readonly connectHost: (hostId: string) => Promise<HostActionResult>;
  // a remote chat page's locked YOLO asked to allow YOLO on its own host, anchor as the page sent it; resolves whether it is allowed
  readonly onAllowYolo: (panel: DesktopPanel, anchor: unknown) => Promise<boolean>;
  // a forge card row's page, opened by this computer's core and main whatever core the chat is on; a job row of a repository
  // open here opens its log tab, the chat's project's repositories first
  readonly openForgePage: (panel: DesktopPanel, target: ForgePageTarget) => Promise<ForgePageOpen>;
  // a remote chat's connection and held messages, which its page reads at init; undefined for a local chat
  readonly connection: (panel: DesktopPanel) => PanelConnection | undefined;
  // a chip's Cancel or Discard on one of the page's held messages
  readonly onQueueAction: (panel: DesktopPanel, action: PanelQueueAction) => void;
  // a chat page's gallery panel Import (no path) or a file dropped on it (an unchecked path), and a row's Export…
  readonly onArtifactImport: (panel: DesktopPanel, path: string | undefined) => void;
  readonly onArtifactExport: (panel: DesktopPanel, artifactId: string) => void;
  // a design chat header's Export design…
  readonly onDesignExport: (panel: DesktopPanel, designId: string) => void;
  // a chat's star for its page's init; null: the chat cannot be starred
  readonly star: (panel: DesktopPanel) => PanelStar | null;
  // a chat header's star button
  readonly onToggleStar: (panel: DesktopPanel) => void;
  // one part of a chat page's composer draft, unchecked; main keeps it and never relays it to a core
  readonly onDraft: (panel: DesktopPanel, part: unknown) => void;
  // a chat page's draft part past the message bound, by its kind, which its page hears as too large to keep
  readonly onDraftTooLarge: (panel: DesktopPanel, kind: DraftPart['kind']) => void;
  // the stored draft of the conversation a chat page names (unchecked), once the chat holds it
  readonly readDraft: (panel: DesktopPanel, sessionId: unknown) => Promise<DraftRecord | null>;
  // a core message on its way to a remote chat's page: the text the page gets, which main may have built again from its own
  // record (a theme card), or undefined when main took it (a held message core refused) or delivers none
  readonly takeCoreMessage: (panel: DesktopPanel, type: string, json: string) => string | undefined;
  // a link the user clicked in a remote chat's page (OpenUrl.userClick); a local chat's goes to its core, which opens it
  readonly openRemoteLink: (authority: string, url: string) => void;
  readonly preloadPath: string;
  readonly states: PanelStateStore;
  readonly pages: PagesHost;
  readonly log: (line: string) => void;
  // A chat was added, removed or selected, its project may have changed, or a page was added or removed.
  readonly onChange: () => void;
  // A view was added; the overlay restacks above it.
  readonly onRestack: () => void;
  // core revealed a chat (a host dialog, a file shown to it); the owner selects it
  readonly onReveal: (chat: DesktopPanel) => void;
  // The chat's page crashed more than MAX_CRASHES_IN_WINDOW times within CRASH_WINDOW_MS and is left dead.
  readonly onRendererGaveUp: (panel: DesktopPanel) => void;
  // A chat's page went away other than by a clean exit (the theme crash loop counts it); its restart follows as before.
  readonly onRendererGone: (panel: DesktopPanel) => void;
  // The stored session or the page token a chat's saved state names changed.
  readonly onSavedSessionChange: (chat: DesktopPanel) => void;
  // A page painted the theme of this revision (PANEL_CHANNELS.themeApplied).
  readonly onThemeApplied: (panel: DesktopPanel, revision: number) => void;
  // A page's document is going: a navigation of its main frame to another document started, or its renderer ended.
  readonly onDocumentGone: (panel: DesktopPanel) => void;
  // A chat's page's modal layers changed (DesktopPanel.modalLayers).
  readonly onModalChange: (chat: DesktopPanel) => void;
  // An overlay popup is open, and so holds keyboard focus.
  readonly popupOpen: () => boolean;
  // The selected chat is another project's, kept while that project's host needs the user: its view hides (keptChatWithheld).
  readonly withholds: (chat: DesktopPanel) => boolean;
}

/** A page's modal report as main keeps it, or undefined for anything else: a scrim count no layer is open for is malformed. */
function modalLayersOf(payload: unknown): ModalLayers | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { open, scrims } = payload as { open?: unknown; scrims?: unknown };
  if (typeof open !== 'boolean' || !Number.isSafeInteger(scrims)) return undefined;
  const count = scrims as number;
  return count >= 0 && count <= MAX_MODAL_SCRIMS && (open || count === 0) ? { open, scrims: count } : undefined;
}

// true moves keyboard focus into the chat's page now (once it commits), unless an overlay popup is open then; 'whenReady' once,
// when its page is ready in the focused window, unless the user's input comes first; false leaves focus where it is.
export type ShowFocus = boolean | 'whenReady';

export interface CreatePanelRequest {
  readonly options: PanelOptions;
  // present when restoring a persisted panel
  readonly restore?: { readonly panelId: string; readonly state: unknown };
  // the id core issued for a panel it created
  readonly panelId?: string;
  // the authority whose core serves the panel; absent for the local core
  readonly authority?: string;
  // a remote chat shown read-only from its session mirror while its host is not connected
  readonly offline?: { readonly hostId: string; readonly hostName: string };
  // a mirrored transcript of a saved chat: that chat's panel token, whose held messages the transcript shows
  readonly heldFor?: string;
}

/** The stored session a chat's saved state names. */
export function savedSessionIdOf(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null || !Object.hasOwn(state, 'sessionId')) return undefined;
  const sessionId = (state as { sessionId: unknown }).sessionId;
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined;
}

export class DesktopPanel implements PanelHost {
  readonly panelId: string;
  readonly kind: PanelOptions['kind'];
  // 'local', or the authority key of the remote core serving the panel; only a local chat persists to panels.json
  readonly authority: string;
  // a mirrored transcript this computer's core shows read-only (CreatePanelRequest.offline)
  readonly offline: { readonly hostId: string; readonly hostName: string } | undefined;
  private readonly heldFor: string | undefined;
  readonly pageUrl: string;
  // Monaco's workers load from the built webview assets; only a chat renders editors.
  readonly workerSrc?: string;
  readonly view: WebContentsView;
  html: string | undefined;
  title: string;
  // browser pages only: the chat that owns the page, and what its editor tab shows about it
  readonly chat: DesktopPanel | undefined;
  readonly page: ObservedPage | undefined;
  // a browser page a restore reopened: the saved id core says it reopened it for (PanelOptions.restoreId)
  readonly restoreId: string | undefined;
  // a popup: the page of the same chat that opened it (PanelOptions.opener)
  readonly opener: DesktopPanel | undefined;
  iconDataUrl: string | undefined;
  private iconRequest = 0;
  private state: unknown;
  private disposed = false;
  private crashes: number[] = [];
  private readonly messages = new Listeners<[unknown]>();
  private readonly disposes = new Listeners<[]>();
  private readonly viewStates = new Listeners<[]>();
  private readonly ipcHandlers: Array<[string, (event: IpcMainEvent, ...args: unknown[]) => void]> = [];
  private readonly invokeChannels: string[] = [];
  // a click or activation key main observed in a remote chat's page, which its Allow YOLO ask takes
  private readonly yoloGesture = new GestureGrant<true>();
  private readonly connectGesture = new GestureGrant<true>();
  private readonly forgeGesture = new GestureGrant<true>();
  // the chat's page's modal layers (PANEL_CHANNELS.modal); none again once its page navigates or goes away
  private modal: ModalLayers = NO_MODAL_LAYERS;
  private readonly owner: PanelViews;
  private readonly deps: PanelViewsDeps;

  constructor(owner: PanelViews, deps: PanelViewsDeps, request: CreatePanelRequest, chat: DesktopPanel | undefined, opener?: DesktopPanel) {
    this.owner = owner;
    this.deps = deps;
    this.panelId = request.restore?.panelId ?? request.panelId ?? randomUUID();
    this.kind = request.options.kind;
    this.authority = request.authority ?? chat?.authority ?? 'local';
    this.offline = request.offline;
    this.heldFor = request.heldFor;
    this.title = request.options.title;
    this.state = request.restore?.state ?? null;
    this.chat = chat;
    this.page = this.kind === 'browser' ? { url: '', loading: false, canGoBack: false, canGoForward: false, picking: false } : undefined;
    this.restoreId = this.kind === 'browser' ? request.options.restoreId : undefined;
    this.opener = opener;
    this.pageUrl = panelPageUrl(this.panelId);
    if (this.kind === 'chat') this.workerSrc = CHAT_WORKER_SRC;
    this.view = new WebContentsView({
      webPreferences: {
        preload: deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        // Electron focuses a WebContents when it navigates; a chat or page loading must leave focus where it is.
        focusOnNavigation: false,
      },
    });
    registerPanelContents(this.view.webContents);
    this.view.setBackgroundColor(this.background());
    this.view.setVisible(false);

    this.onIpc(PANEL_CHANNELS.init, (event) => {
      const host = this.authority === 'local' ? undefined : deps.hostLabel(this.authority);
      const connection = this.kind === 'chat' && this.authority !== 'local' ? deps.connection(this) : undefined;
      const hostNames = this.kind === 'chat' ? deps.hostNames() : undefined;
      const star = this.kind === 'chat' ? deps.star(this) : undefined;
      const init: PanelInit = { state: this.state, theme: this.theme(), ...(host ? { host } : {}), ...(this.offline ? { offline: this.offline } : {}), ...(connection ? { connection } : {}), ...(hostNames ? { hostNames } : {}), ...(star !== undefined ? { star } : {}) };
      event.returnValue = init;
    }, (event) => { event.returnValue = null; });
    this.onIpc(PANEL_CHANNELS.post, (_event, payload) => {
      const message = asJsonValue(payload, MAX_MESSAGE_JSON_CHARS)?.value;
      if (!isWebviewMessage(message)) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed webview message`);
        return;
      }
      // a remote core would open it on this computer only after asking, and forwards no port for it
      if (this.kind === 'chat' && this.authority !== 'local' && message.type === 'openExternalUrl') {
        const { url } = message as { readonly url?: unknown };
        if (typeof url === 'string') deps.openRemoteLink(this.authority, url);
        else deps.log(`[views] panel ${this.panelId}: dropped an openExternalUrl without a URL`);
        return;
      }
      this.messages.fire(message);
    });
    this.onIpc(PANEL_CHANNELS.hostAction, (_event, action) => {
      const ownHost = action !== 'checkForUpdates';
      if (this.kind !== 'chat' || (ownHost && this.authority === 'local') || !(PANEL_HOST_ACTIONS as readonly unknown[]).includes(action)) {
        deps.log(`[views] panel ${this.panelId}: dropped a host action it may not ask for`);
        return;
      }
      deps.onHostAction(this, action as PanelHostAction);
    });
    this.handleIpc(PANEL_CHANNELS.connectHost, async (payload) => {
      const gesture = this.connectGesture.take() === true;
      const hostId = typeof payload === 'object' && payload !== null && !Array.isArray(payload) && Object.keys(payload).length === 1 ? (payload as { hostId?: unknown }).hostId : undefined;
      if (this.kind !== 'chat' || typeof hostId !== 'string' || !HOST_ID.test(hostId)) throw new Error('This page may not ask to connect a host');
      if (!gesture || !this.visible || deps.popupOpen()) throw new Error('Only a click or key in the shown chat asks to connect a host');
      return deps.connectHost(hostId);
    });
    this.handleIpc(PANEL_CHANNELS.allowYolo, async (payload) => {
      const gesture = this.yoloGesture.take() === true;
      const anchor = typeof payload === 'object' && payload !== null && !Array.isArray(payload) && Object.keys(payload).length === 1 ? (payload as { anchor?: unknown }).anchor : undefined;
      if (this.kind !== 'chat' || this.authority === 'local' || anchor === undefined) throw new Error('This page may not ask to allow YOLO');
      if (!gesture || !this.visible || deps.popupOpen()) throw new Error('Only a click or key in the shown chat asks to allow YOLO');
      return deps.onAllowYolo(this, anchor);
    });
    this.handleIpc(PANEL_CHANNELS.openForgePage, async (payload) => {
      const gesture = this.forgeGesture.take() === true;
      const target = parseForgePageTarget(payload);
      if (this.kind !== 'chat' || target === undefined) throw new Error('This page may not open that forge page');
      if (!gesture || !this.visible || deps.popupOpen()) throw new Error('Only a click or key in the shown chat opens a forge page');
      return deps.openForgePage(this, target);
    });
    this.onIpc(PANEL_CHANNELS.queueAction, (_event, payload) => {
      const { action, id } = (typeof payload === 'object' && payload !== null ? payload : {}) as { action?: unknown; id?: unknown };
      if (this.kind !== 'chat' || this.authority === 'local' || (action !== 'cancel' && action !== 'discard') || typeof id !== 'string' || id.length > 64) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed queue action`);
        return;
      }
      deps.onQueueAction(this, { action, id });
    });
    this.onIpc(PANEL_CHANNELS.artifactImport, (_event, payload) => {
      const request = parsePanelArtifactImport(payload);
      if (this.kind !== 'chat' || !request) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed bundle import`);
        return;
      }
      deps.onArtifactImport(this, request.path);
    });
    this.onIpc(PANEL_CHANNELS.artifactExport, (_event, payload) => {
      const request = parsePanelArtifactExport(payload);
      if (this.kind !== 'chat' || !request) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed artifact export`);
        return;
      }
      deps.onArtifactExport(this, request.artifactId);
    });
    this.onIpc(PANEL_CHANNELS.designExport, (_event, payload) => {
      const request = parsePanelDesignExport(payload);
      if (this.kind !== 'chat' || !request) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed design export`);
        return;
      }
      deps.onDesignExport(this, request.designId);
    });
    this.onIpc(PANEL_CHANNELS.toggleStar, (_event, payload) => {
      if (this.kind !== 'chat' || payload !== undefined) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed star toggle`);
        return;
      }
      deps.onToggleStar(this);
    });
    this.onIpc(PANEL_CHANNELS.draft, (_event, payload) => {
      const part = this.kind === 'chat' ? asJsonValue(payload, MAX_MESSAGE_JSON_CHARS) : undefined;
      if (part) {
        deps.onDraft(this, part.value);
        return;
      }
      const kind = this.kind === 'chat' ? (payload as { kind?: unknown } | null | undefined)?.kind : undefined;
      if (isDraftPartKind(kind) && asJsonValue(payload, Infinity)) {
        deps.log(`[views] panel ${this.panelId}: a ${kind} draft part passed the message bound`);
        deps.onDraftTooLarge(this, kind);
        return;
      }
      deps.log(`[views] panel ${this.panelId}: dropped a draft from a page that is not a chat, or that has no JSON form`);
    });
    this.handleIpc(PANEL_CHANNELS.readDraft, async (payload) => {
      const request = typeof payload === 'object' && payload !== null && !Array.isArray(payload) && Object.keys(payload).length === 1 ? payload as { sessionId?: unknown } : undefined;
      if (this.kind !== 'chat' || request === undefined || !Object.hasOwn(request, 'sessionId')) throw new Error('This page may not read a draft');
      // a closed chat's page reads nothing more
      if (this.disposed) return null;
      return deps.readDraft(this, request.sessionId);
    });
    this.onIpc(PANEL_CHANNELS.themeApplied, (_event, payload) => {
      if (!Number.isSafeInteger(payload) || (payload as number) < 0) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed theme acknowledgement`);
        return;
      }
      deps.onThemeApplied(this, payload as number);
    });
    this.onIpc(PANEL_CHANNELS.modal, (_event, payload) => {
      const layers = this.kind === 'chat' ? modalLayersOf(payload) : undefined;
      if (!layers) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed modal report`);
        return;
      }
      this.setModal(layers);
    });
    this.onIpc(PANEL_CHANNELS.setState, (_event, payload) => {
      const normalized = asJsonValue(payload, MAX_STATE_JSON_CHARS);
      const state = normalized?.value;
      if (!normalized || !isWebviewState(state)) {
        deps.log(`[views] panel ${this.panelId}: dropped a malformed webview state`);
        return;
      }
      const savedSession = this.savedSessionId;
      const savedToken = this.panelToken;
      this.state = state ?? null;
      // A page's address persists from what core reports (observePageMessage), never from the page renderer.
      if (this.kind !== 'chat') return;
      if (this.persists) deps.states.set({ panelId: this.panelId, state: this.state });
      if (this.savedSessionId !== savedSession || this.panelToken !== savedToken) deps.onSavedSessionChange(this);
    });

    const contents = this.view.webContents;
    if (this.kind === 'chat') {
      const remote = this.authority !== 'local';
      // Only input the browser process routes reaches these: page script's synthetic events never do.
      contents.on('before-input-event', (_event, input) => {
        if (!isActivationKey(input)) return;
        this.connectGesture.grant(true);
        this.forgeGesture.grant(true);
        if (remote) this.yoloGesture.grant(true);
      });
      contents.on('before-mouse-event', (_event, mouse) => {
        if (!isPrimaryClick(mouse, process.platform)) return;
        this.connectGesture.grant(true);
        this.forgeGesture.grant(true);
        if (remote) this.yoloGesture.grant(true);
      });
      contents.on('blur', () => {
        this.connectGesture.clear();
        this.forgeGesture.clear();
        this.yoloGesture.clear();
      });
    }
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) deps.onDocumentGone(this);
    });
    contents.on('did-navigate', () => {
      this.setModal(NO_MODAL_LAYERS);
      owner.committed(this);
    });
    // an error page commits without did-navigate, and the page that reported the layers is gone
    contents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
      if (mainFrameLoadFailed(errorCode, isMainFrame)) this.setModal(NO_MODAL_LAYERS);
    });
    contents.on('dom-ready', () => owner.domReady(this));
    contents.on('render-process-gone', (_event, details) => {
      deps.log(`[views] panel ${this.panelId} renderer gone (${details.reason})`);
      deps.onDocumentGone(this);
      this.setModal(NO_MODAL_LAYERS);
      if (this.disposed || details.reason === 'clean-exit') return;
      if (this.kind === 'chat') deps.onRendererGone(this);
      const now = Date.now();
      this.crashes = [...this.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
      if (this.crashes.length > MAX_CRASHES_IN_WINDOW) {
        deps.log(`[views] panel ${this.panelId} crashed ${this.crashes.length} times within ${CRASH_WINDOW_MS / 1000} s; not recreating it`);
        deps.onRendererGaveUp(this);
        return;
      }
      this.load();
    });
    if (this.persists) deps.states.set({ panelId: this.panelId, state: this.state });
  }

  // A remote chat is kept in remote-state.json instead, which an older version never misreads.
  private get persists(): boolean {
    return this.kind === 'chat' && this.authority === 'local';
  }

  // The token the chat's page keeps in its state (its `ready.panelToken`), which a rejoin names it by.
  get panelToken(): string | undefined {
    const state = this.state;
    if (typeof state !== 'object' || state === null || !Object.hasOwn(state, 'panelToken')) return undefined;
    const token = (state as { panelToken: unknown }).panelToken;
    return typeof token === 'string' && token !== '' ? token : undefined;
  }

  // The panel token whose held messages this remote chat page shows: its own, or a mirrored transcript's saved chat's.
  get heldToken(): string | undefined {
    if (this.kind !== 'chat' || this.authority === 'local') return undefined;
    return this.offline ? this.heldFor : this.panelToken;
  }

  get closeReason(): 'user' | 'detach' {
    return this.owner.retaining(this) ? 'detach' : 'user';
  }

  get webContents(): WebContents {
    return this.view.webContents;
  }

  get visible(): boolean {
    return !this.disposed && this.view.getVisible();
  }

  get active(): boolean {
    return this.visible && this.deps.window.isFocused();
  }

  get modalLayers(): ModalLayers {
    return this.modal;
  }

  private setModal(layers: ModalLayers): void {
    if (this.disposed || (this.modal.open === layers.open && this.modal.scrims === layers.scrims)) return;
    this.modal = layers;
    this.deps.onModalChange(this);
  }

  // A hidden view keeps its page running.
  get retainsContextWhenHidden(): boolean {
    return true;
  }

  get column(): number | undefined {
    return undefined;
  }

  get cspSource(): string {
    return APP_ORIGIN;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  // The stored session the chat's saved state names, which its webview's `ready` asks core to restore.
  get savedSessionId(): string | undefined {
    return this.kind === 'chat' ? savedSessionIdOf(this.state) : undefined;
  }

  // A restore its lease refused waits to retry (ChatEntry.restoring) while the page shows an empty chat: the saved state names
  // that session again, so the next core restores it if this one ends first.
  keepRestoreTarget(sessionId: string): void {
    if (this.kind !== 'chat' || this.disposed || this.savedSessionId === sessionId) return;
    const base = typeof this.state === 'object' && this.state !== null && !Array.isArray(this.state) ? this.state : {};
    this.state = { ...base, sessionId };
    if (this.persists) this.deps.states.set({ panelId: this.panelId, state: this.state });
  }

  // A clear replaced the conversation the saved state names, which the page drops only once it hears of the clear, after main
  // may have: the state names none from now, as the page's save will, and the change is reported as that save's would be.
  dropClearedSession(sessionId: string): void {
    if (this.kind !== 'chat' || this.disposed || this.savedSessionId !== sessionId) return;
    const { sessionId: _sessionId, sessionName: _sessionName, ...kept } = this.state as Record<string, unknown>;
    this.state = kept;
    if (this.persists) this.deps.states.set({ panelId: this.panelId, state: this.state });
    this.deps.onSavedSessionChange(this);
  }

  // The folder key the chat's saved state names, which core restores it into.
  get savedFolderKey(): string | undefined {
    return restoredWorkspaceFolderKey(this.state);
  }

  themeCssSource(): string {
    return currentTheme().css;
  }

  // PanelHost's, which only the VS Code host serves: no HTML a core produced is loaded here.
  setHtml(): void {
    throw new Error('A desktop page is built by main (showPage)');
  }

  showPage(page: PageSpec): void {
    this.html = this.owner.pageHtml(this, page);
    this.load();
  }

  // A message holding binary (a browser page's frame), sent as a structured clone.
  postMessage(message: unknown): Promise<boolean> {
    return Promise.resolve(this.send(message));
  }

  // A core message as JSON text, forwarded unparsed: the panel preload parses it.
  postJson(type: string, json: string): void {
    // A folder update may move the chat to another project.
    if (this.kind === 'chat' && type === 'workspaceFolderUpdate') this.owner.changed();
    if (this.page && PAGE_STATE_TYPES.has(type) && observePageMessage(this.page, JSON.parse(json))) this.owner.pageChanged(this);
    const delivered = this.kind === 'chat' && this.authority !== 'local' ? this.deps.takeCoreMessage(this, type, json) : json;
    if (delivered !== undefined) this.send(delivered);
  }

  // A crashed renderer has no frame to receive it; the reload's ready replays what the page needs.
  private send(payload: unknown): boolean {
    if (this.disposed || this.webContents.isDestroyed() || this.webContents.isCrashed()) return false;
    this.webContents.send(PANEL_CHANNELS.message, payload);
    return true;
  }

  // A message delivered to core as the page itself would post it: a browser tab's toolbar action, a chat's held send.
  deliver(message: { readonly type: string; readonly url?: string }): void {
    if (!this.disposed) this.messages.fire(message);
  }

  // A chat view is see-through over its slot while the chat panel shows a wallpaper, which the shell draws under it. A browser
  // page paints --d-bg (browser-page-html.ts), so its view does too.
  private background(): string {
    if (this.kind === 'browser') return shownBackground();
    return chatSeeThrough() ? SEE_THROUGH : shownChatBackground();
  }

  // A chat page gets the transcript's custom CSS; a browser page gets none.
  private theme(): PanelTheme {
    return this.kind === 'chat' ? currentTheme('region', 'chat') : currentTheme();
  }

  sendTheme(): void {
    this.view.setBackgroundColor(this.background());
    if (!this.webContents.isDestroyed() && !this.webContents.isCrashed()) this.webContents.send(PANEL_CHANNELS.theme, this.theme());
  }

  // the chat's host was renamed or recolored on this computer
  sendHost(host: PanelHostLabel): void {
    if (!this.webContents.isDestroyed() && !this.webContents.isCrashed()) this.webContents.send(PANEL_CHANNELS.host, host);
  }

  // a saved host was added, renamed, recolored or forgotten
  sendHostNames(hostNames: PanelHostNames): void {
    if (!this.webContents.isDestroyed() && !this.webContents.isCrashed()) this.webContents.send(PANEL_CHANNELS.hostNames, hostNames);
  }

  // the chat's draft was refused as too large, or kept again
  sendDraftStatus(status: DraftStatus): void {
    if (!this.webContents.isDestroyed() && !this.webContents.isCrashed()) this.webContents.send(PANEL_CHANNELS.draftStatus, status);
  }

  // the chat's star or its session changed
  sendStar(star: PanelStar | null): void {
    if (!this.webContents.isDestroyed() && !this.webContents.isCrashed()) this.webContents.send(PANEL_CHANNELS.star, star);
  }

  // the chat's host changed phase, or its held messages changed
  sendConnection(connection: PanelConnection): void {
    if (!this.webContents.isDestroyed() && !this.webContents.isCrashed()) this.webContents.send(PANEL_CHANNELS.connection, connection);
  }

  onMessage(listener: (message: unknown) => void): Disposable {
    return this.messages.add(listener);
  }

  onDispose(listener: () => void): Disposable {
    return this.disposes.add(listener);
  }

  onDidChangeViewState(listener: () => void): Disposable {
    return this.viewStates.add(listener);
  }

  fireViewState(): void {
    this.viewStates.fire();
  }

  asResourceUri(absolutePath: string): string {
    return this.owner.resourceUri(absolutePath);
  }

  // Only a browser page shows an icon (its favicon, on its editor tab).
  setIcon(iconPath: string | undefined): void {
    if (this.kind !== 'browser') return;
    const request = ++this.iconRequest;
    const apply = (url: string | undefined): void => {
      if (request !== this.iconRequest || this.disposed || url === this.iconDataUrl) return;
      this.iconDataUrl = url;
      this.owner.pageChanged(this);
    };
    if (iconPath === undefined) {
      apply(undefined);
      return;
    }
    iconDataUrl(iconPath).then(apply, (err: unknown) => {
      this.deps.log(`[views] panel ${this.panelId}: could not read its icon: ${err instanceof Error ? err.message : String(err)}`);
      apply(undefined);
    });
  }

  setTitle(title: string): void {
    if (title === this.title) return;
    this.title = title;
    if (this.page) this.owner.pageChanged(this);
    else this.owner.changed();
  }

  // The shell shows every chat under its project, so the folder label adds nothing here.
  setFolderLabel(): void {}

  // A chat is selected and focused; a browser page becomes its chat's active tab and takes no focus.
  reveal(): void {
    if (this.disposed) return;
    if (this.chat) this.owner.revealPage(this);
    else this.owner.reveal(this);
  }

  // After the page gave up crashing, at the user's request: a fresh crash budget and a new load.
  restart(): void {
    if (this.disposed) return;
    this.crashes = [];
    this.load();
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.connectGesture.clear();
    this.forgeGesture.clear();
    this.yoloGesture.clear();
    if (!this.webContents.isDestroyed()) {
      for (const [channel, handler] of this.ipcHandlers) this.webContents.ipc.removeListener(channel, handler);
      // a page reads its draft on its own at mount, which a closing page may still do: that handler goes with the page, and answers none
      for (const channel of this.invokeChannels) if (channel !== PANEL_CHANNELS.readDraft) this.webContents.ipc.removeHandler(channel);
    }
    this.owner.removed(this);
    if (!this.webContents.isDestroyed()) this.webContents.close();
    this.disposes.fire();
    this.messages.clear();
    this.disposes.clear();
    this.viewStates.clear();
  }

  private load(): void {
    if (this.html === undefined || this.webContents.isDestroyed()) return;
    loadAppPage(this.webContents, this.pageUrl).catch((err: unknown) => {
      // close() closes the page under a load still running, which rejects it
      if (!this.disposed) this.deps.log(`[views] panel ${this.panelId} failed to load: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private onIpc(
    channel: string,
    handler: (event: IpcMainEvent, payload: unknown) => void,
    onRejected?: (event: IpcMainEvent) => void,
  ): void {
    // webContents.ipc receives only this view's messages; the sender check still pins them to its main frame and page.
    const guarded = (event: IpcMainEvent, ...args: unknown[]): void => {
      if (!isPanelSender(event, this.webContents, this.pageUrl)) {
        this.deps.log(`[views] panel ${this.panelId}: rejected ${channel} from ${event.senderFrame ? loggableUrl(event.senderFrame.url) : 'a destroyed frame'} (webContents ${event.sender.id})`);
        onRejected?.(event);
        return;
      }
      handler(event, args[0]);
    };
    this.webContents.ipc.on(channel, guarded);
    this.ipcHandlers.push([channel, guarded]);
  }

  private handleIpc<T>(channel: string, handler: (payload: unknown) => Promise<T>): void {
    this.webContents.ipc.handle(channel, async (event, ...args: unknown[]) => {
      if (!isPanelSender(event, this.webContents, this.pageUrl)) {
        this.deps.log(`[views] panel ${this.panelId}: rejected ${channel} from ${event.senderFrame ? loggableUrl(event.senderFrame.url) : 'a destroyed frame'} (webContents ${event.sender.id})`);
        throw new Error('Rejected sender');
      }
      try {
        return await handler(args[0]);
      } catch (err) {
        this.deps.log(`[views] panel ${this.panelId}: ${channel} failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    });
    this.invokeChannels.push(channel);
  }

  /** A rectangle in this page's CSS pixels, in the window's content DIPs. */
  windowRect(rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): Rectangle {
    const bounds = this.view.getBounds();
    const zoom = this.webContents.getZoomFactor();
    return { x: bounds.x + rect.x * zoom, y: bounds.y + rect.y * zoom, width: rect.width * zoom, height: rect.height * zoom };
  }

  /** A rectangle in this page's CSS pixels, in the overlay's CSS pixels, which the overlay draws at the shell's zoom. */
  overlayRect(rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }, shellZoom: number): Rectangle {
    const dip = this.windowRect(rect);
    return { x: dip.x / shellZoom, y: dip.y / shellZoom, width: dip.width / shellZoom, height: dip.height / shellZoom };
  }
}

/**
 * One WebContentsView per loaded chat, placed on the chat slot rectangle the shell reports; only the selected chat is
 * visible. A chat's browser pages are views it owns, which its editor tabs place (PagesHost). A page view never takes
 * keyboard focus from main.
 */
export class PanelViews {
  private readonly panels = new Map<string, DesktopPanel>();
  // loaded chats in load order; browser pages belong to their chat
  private order: string[] = [];
  private selectedId: string | undefined;
  // A chat asked to take keyboard focus before its page committed, whose renderer would drop it: it takes focus once committed
  // in a focused window, unless focus went anywhere else first; the window's own page taking focus as the window activates
  // does not count.
  private focusOnCommit: { readonly panel: DesktopPanel; committed: boolean; readonly selected: boolean } | undefined;
  private windowActive = false;
  // The chat a launch shows, which takes keyboard focus once. Only the user's input, another selection or focus main gives
  // drops it, never a focus change: the window's activation focuses the window's own page.
  private launchFocus: { readonly panel: DesktopPanel; ready: boolean } | undefined;
  private retainStates = false;
  // remote authorities whose chats close with their states kept while their core is replaced
  private readonly retainedAuthorities = new Set<string>();
  // chats closed with their states kept while their project moves to a new folder
  private readonly retainedPanels = new WeakSet<DesktopPanel>();
  // DIP rectangle of the chat slot; undefined until the shell first reports it
  private contentBounds: Rectangle | undefined;
  // a see-through switch: the chat shown parked until it has painted, and the chat that keeps the slot until then
  private revealing: { readonly chat: DesktopPanel; readonly from: DesktopPanel | undefined } | undefined;
  // The editor's focus overlay covers the window, so the chat view hides under the shell's scrim.
  private focusOverlay = false;
  private readonly deps: PanelViewsDeps;
  private readonly resourceUriFor: (absolutePath: string) => string;

  constructor(deps: PanelViewsDeps, resourceUri: (absolutePath: string) => string) {
    this.deps = deps;
    this.resourceUriFor = resourceUri;
    const window = deps.window;
    window.on('resize', () => this.layout());
    onWindowActivated(window, () => {
      this.windowActive = true;
      this.takeLaunchFocus();
      this.takeCommitFocus();
    });
    onWindowDeactivated(window, () => {
      this.windowActive = false;
    });
    window.on('focus', () => this.selected()?.fireViewState());
    window.on('blur', () => this.selected()?.fireViewState());
  }

  // A browser page must name its loaded chat as owner. A chat is created hidden; the caller selects it. A restored
  // chat lays out when first shown: Chromium sends a view's size to its page only once the view has been visible.
  create(request: CreatePanelRequest): DesktopPanel {
    // A closing window, a quit or a core reload closes every chat with its state kept; nothing may open in between.
    if (this.retainStates || this.retainedAuthorities.has(request.authority ?? 'local')) throw new Error('The chats are closing');
    // A restored id comes from panels.json, an issued one from core; either names the page URL and the panels map.
    const named = request.restore?.panelId ?? request.panelId;
    if (named !== undefined && !isPanelId(named)) throw new Error(`Panel id ${JSON.stringify(named.slice(0, 64))} has characters a page URL cannot carry`);
    if (named !== undefined && this.panels.has(named)) throw new Error(`Panel ${named} is already open`);
    if (request.options.kind === 'browser') return this.createPage(request);
    const panel = new DesktopPanel(this, this.deps, request, undefined);
    this.panels.set(panel.panelId, panel);
    this.order.push(panel.panelId);
    this.deps.window.contentView.addChildView(panel.view);
    this.deps.onRestack();
    this.deps.onChange();
    return panel;
  }

  htmlFor(panelId: string): string | undefined {
    return this.panels.get(panelId)?.html;
  }

  panel(panelId: string): DesktopPanel | undefined {
    return this.panels.get(panelId);
  }

  // loaded chats in load order
  panelIds(): readonly string[] {
    return [...this.order];
  }

  /** The authority of the remote chat whose page `contents` is; undefined for a local chat and every other page. */
  remoteChatAuthority(contents: WebContents): string | undefined {
    const chat = [...this.panels.values()].find((panel) => panel.kind === 'chat' && panel.webContents === contents);
    return chat && chat.authority !== 'local' ? chat.authority : undefined;
  }

  // In load order.
  chats(): readonly DesktopPanel[] {
    return this.order.flatMap((panelId) => this.panels.get(panelId) ?? []);
  }

  selected(): DesktopPanel | undefined {
    return this.selectedId === undefined ? undefined : this.panels.get(this.selectedId);
  }

  /** The chat on screen in the chat slot: during a see-through switch the one stepping aside, else the selected one. */
  inSlot(): DesktopPanel | undefined {
    return this.revealing ? this.revealing.from : this.selected();
  }

  show(panelId: string, options: { readonly focus: ShowFocus }): void {
    const next = this.panels.get(panelId);
    if (!next || next.chat) return;
    this.launchFocus = undefined;
    const previous = this.selected();
    this.selectedId = panelId;
    const shownOther = this.chats().some((chat) => chat !== next && chat.view.getVisible());
    if (shownOther && !next.view.getVisible() && chatSeeThrough() && !this.focusOverlay && !this.deps.withholds(next)) this.revealPainted(next, previous);
    else {
      this.revealing = undefined;
      if (previous && previous !== next) {
        previous.view.setVisible(false);
        previous.fireViewState();
      }
      // a parked view a newer switch superseded hides too
      for (const chat of this.chats()) {
        if (chat === next || chat === previous || !chat.view.getVisible()) continue;
        chat.view.setVisible(false);
        chat.fireViewState();
      }
      next.view.setVisible(true);
      this.layout();
    }
    this.deps.pages.chatSelected(next);
    if (options.focus === true) this.focus(next, true);
    else if (options.focus === 'whenReady') this.launchFocus = { panel: next, ready: false };
    next.fireViewState();
    this.deps.onChange();
  }

  // A chat core reveals is selected through the owner, which tracks the selected project.
  reveal(chat: DesktopPanel): void {
    this.deps.onReveal(chat);
  }

  // Over a wallpaper the new chat view would show an empty frame before its page paints, so it renders parked first and swaps in.
  private revealPainted(next: DesktopPanel, previous: DesktopPanel | undefined): void {
    // a switch that supersedes one still parked leaves the slot to the chat that already has it
    this.revealing = { chat: next, from: this.revealing ? this.revealing.from : previous };
    void revealAfterPaint({
      park: () => {
        const area = this.area();
        if (this.deps.window.isDestroyed() || !area) return;
        const { width, height } = this.deps.window.getContentBounds();
        next.view.setBounds(parkedBounds(area, { width, height }));
        next.view.setVisible(true);
      },
      painted: () => firstFrame(next.webContents),
      current: () => this.revealing?.chat === next && this.selected() === next && !next.webContents.isDestroyed(),
      swap: () => {
        this.revealing = undefined;
        this.layout();
        for (const chat of this.chats()) {
          if (chat === next || (chat !== previous && !chat.view.getVisible())) continue;
          chat.view.setVisible(false);
          chat.fireViewState();
        }
        // retention may unload the chat that stepped aside now
        this.deps.onChange();
      },
    });
  }

  /** The chat still shown while a see-through switch waits for the new one to paint; retention keeps it until the swap. */
  leaving(chat: DesktopPanel): boolean {
    return this.revealing !== undefined && chat !== this.revealing.chat && chat.view.getVisible();
  }

  setContentBounds(bounds: Rectangle): void {
    this.contentBounds = bounds;
    this.layout();
  }

  setFocusOverlay(open: boolean): void {
    if (this.focusOverlay === open) return;
    this.focusOverlay = open;
    this.layout();
  }

  // What `withholds` reads changed: the selected project, its host's connection or sign-in, or the selected chat.
  withholdingChanged(): void {
    this.layout();
  }

  /** Every chat page of the authority hears its host's new label. */
  broadcastHost(authority: string, host: PanelHostLabel): void {
    for (const panel of this.panels.values()) if (panel.kind === 'chat' && panel.authority === authority) panel.sendHost(host);
  }

  /** Every chat page hears the saved hosts' new names, colors and away facts. */
  broadcastHostNames(hostNames: PanelHostNames): void {
    for (const panel of this.panels.values()) if (panel.kind === 'chat') panel.sendHostNames(hostNames);
  }

  broadcastTheme(): void {
    // the window's closed handler ends a transient preview after the window is destroyed
    if (this.deps.window.isDestroyed()) return;
    this.deps.window.setBackgroundColor(shownBackground());
    for (const panel of this.panels.values()) panel.sendTheme();
  }

  // Chats closed while the host tears down keep their persisted state, so the next start restores them.
  retainStatesOnClose(retain: boolean): void {
    this.retainStates = retain;
  }

  get retainingStates(): boolean {
    return this.retainStates;
  }

  // A remote authority's chats close with their states kept while its core is replaced; the local ones are unaffected.
  retainAuthorityOnClose(authority: string, retain: boolean): void {
    if (retain) this.retainedAuthorities.add(authority);
    else this.retainedAuthorities.delete(authority);
  }

  retaining(panel: DesktopPanel): boolean {
    return this.retainedPanels.has(panel) || this.retainingAuthority(panel.authority);
  }

  /** Closes the chat as a core restart does: its saved state stays, and core detaches it instead of closing it for good. */
  closeKeepingState(panel: DesktopPanel): void {
    this.retainedPanels.add(panel);
    panel.close();
  }

  retainingAuthority(authority: string): boolean {
    return this.retainStates || this.retainedAuthorities.has(authority);
  }

  // The kind is checked against the panel's own: a chat shows the chat or error page, a browser page its toolbar or none.
  pageHtml(panel: DesktopPanel, page: PageSpec): string {
    const uri = (...parts: string[]): string => this.resourceUriFor(path.join(this.deps.resourceRoot, ...parts));
    const theme = currentTheme();
    const themeCss = theme.css;
    if (panel.kind === 'chat' && page.kind === 'chat') {
      return chatPageHtml({
        lang: this.deps.language(),
        cspSource: APP_ORIGIN,
        workerSrc: CHAT_WORKER_SRC,
        nonce: randomBytes(16).toString('base64'),
        scriptUri: uri('dist', 'webview', 'assets', 'index.js'),
        styleUri: uri('dist', 'webview', 'assets', 'index.css'),
        logoUri: uri('resources', 'icon.png'),
        themeCss,
        trustedCss: theme.trustedCss,
      });
    }
    if (panel.kind === 'chat' && page.kind === 'error') {
      return errorPageHtml({ cspSource: APP_ORIGIN, logoUri: uri('resources', 'icon.png'), themeCss, strings: this.deps.pageStrings().error });
    }
    if (panel.kind === 'browser' && page.kind === 'browser' && typeof page.toolbar === 'boolean') {
      return browserPageHtml({ nonce: randomBytes(16).toString('base64'), strings: this.deps.pageStrings().browser, toolbar: page.toolbar, themeCss });
    }
    throw new Error(`A ${panel.kind} panel cannot show a ${String((page as { kind?: unknown }).kind)} page`);
  }

  resourceUri(absolutePath: string): string {
    return this.resourceUriFor(absolutePath);
  }

  changed(): void {
    this.deps.onChange();
  }

  chatFocused(): boolean {
    return this.selected()?.webContents.isFocused() ?? false;
  }

  // A withheld chat is hidden, and a hidden view keeps keyboard focus, so the window's own page takes it instead.
  focusChat(): void {
    const selected = this.selected();
    if (!selected) return;
    if (this.deps.withholds(selected)) {
      this.launchFocus = undefined;
      this.focusOnCommit = undefined;
      this.deps.window.webContents.focus();
    } else this.focus(selected);
  }

  // Electron focuses the window's own page before it reports the window's 'focus' (activation-focus.ts).
  focused(contents: WebContents): void {
    if (!this.focusOnCommit || this.focusOnCommit.panel.webContents === contents) return;
    if (contents === this.deps.window.webContents && !this.windowActive) return;
    this.focusOnCommit = undefined;
  }

  // A key pressed or a button pressed in any of the app's pages, as main observed it.
  userInput(): void {
    this.launchFocus = undefined;
  }

  domReady(panel: DesktopPanel): void {
    if (this.launchFocus?.panel !== panel) return;
    this.launchFocus.ready = true;
    this.takeLaunchFocus();
  }

  committed(panel: DesktopPanel): void {
    if (this.focusOnCommit?.panel !== panel) return;
    this.focusOnCommit.committed = true;
    this.takeCommitFocus();
  }

  // X11 activates a window only after the focus that asked for it, and the activation focuses the window's own page.
  private takeCommitFocus(): void {
    const pending = this.focusOnCommit;
    if (!pending?.committed || !this.deps.window.isFocused() || this.deps.window.isMinimized()) return;
    this.focusOnCommit = undefined;
    if (this.selected() === pending.panel && !(pending.selected && this.deps.popupOpen()) && !this.deps.withholds(pending.panel)) pending.panel.webContents.focus();
  }

  // A popup open meanwhile keeps focus, and returns it where it was when it closes.
  private takeLaunchFocus(): void {
    const launch = this.launchFocus;
    if (!launch?.ready || !this.deps.window.isFocused() || this.deps.window.isMinimized()) return;
    this.launchFocus = undefined;
    if (this.selected() === launch.panel && !this.deps.popupOpen() && !this.deps.withholds(launch.panel)) launch.panel.webContents.focus();
  }

  // selected: a selection's focus, which can land after a popup opened and yields to it; a focus main gives (Add to Chat) does not.
  private focus(panel: DesktopPanel, selected = false): void {
    this.launchFocus = undefined;
    this.focusOnCommit = undefined;
    if (panel.webContents.getURL() === '') this.focusOnCommit = { panel, committed: false, selected };
    else if (!selected || !this.deps.popupOpen()) panel.webContents.focus();
  }

  revealPage(page: DesktopPanel): void {
    this.deps.pages.pageRevealed(page);
  }

  pageChanged(page: DesktopPanel): void {
    this.deps.pages.pageChanged(page);
  }

  removed(panel: DesktopPanel): void {
    this.panels.delete(panel.panelId);
    if (panel.chat) {
      // before its view leaves the window, which takes the view's keyboard focus with it
      this.deps.pages.pageRemoved(panel);
      if (!this.deps.window.isDestroyed()) this.deps.window.contentView.removeChildView(panel.view);
      this.deps.onChange();
      return;
    }
    if (!this.deps.window.isDestroyed()) this.deps.window.contentView.removeChildView(panel.view);
    const index = this.order.indexOf(panel.panelId);
    if (index >= 0) this.order.splice(index, 1);
    // a parked chat keeps its entry until it is closed (ParkedChats)
    if (!this.retaining(panel) && panel.authority === 'local' && this.deps.states.get(panel.panelId)?.parked !== true) this.deps.states.delete(panel.panelId);
    if (this.selectedId === panel.panelId) this.selectedId = undefined;
    if (panel === this.revealing?.chat) this.endReveal();
    else if (panel === this.revealing?.from) this.revealing = { chat: this.revealing.chat, from: undefined };
    this.deps.pages.chatClosed(panel);
    this.deps.onChange();
  }

  // The parked chat closed before it painted, so its swap never runs: the chats it was replacing leave the screen.
  private endReveal(): void {
    this.revealing = undefined;
    for (const chat of this.chats()) {
      if (!chat.view.getVisible()) continue;
      chat.view.setVisible(false);
      chat.fireViewState();
    }
  }

  private createPage(request: CreatePanelRequest): DesktopPanel {
    const owner = request.options.owner;
    const chat = [...this.panels.values()].find((panel) => panel === owner && panel.kind === 'chat');
    if (!chat) throw new Error('A browser page opens only in a loaded chat');
    const opener = [...this.panels.values()].find((panel) => panel === request.options.opener && panel.kind === 'browser' && panel.chat === chat);
    const page = new DesktopPanel(this, this.deps, request, chat, opener);
    this.panels.set(page.panelId, page);
    this.deps.window.contentView.addChildView(page.view);
    this.deps.onRestack();
    this.deps.pages.pageAdded(page);
    this.deps.onChange();
    return page;
  }

  private area(): Rectangle | undefined {
    if (this.deps.window.isDestroyed()) return undefined;
    const { width, height } = this.deps.window.getContentBounds();
    const reported = this.contentBounds ?? { x: 0, y: 0, width, height };
    // The shell's report can lag a resize by a frame, so a view never extends past the window.
    const x = Math.min(reported.x, width);
    const y = Math.min(reported.y, height);
    return { x, y, width: Math.min(reported.width, width - x), height: Math.min(reported.height, height - y) };
  }

  // An empty chat slot (a maximized editor fills the grid) or the focus overlay hides the chat view, so neither the eye nor
  // a screen reader finds it under them; a withheld chat hides under the shell's placeholder.
  private layout(): void {
    const chat = this.selected();
    // a parked chat takes its slot when its reveal swaps
    if (!chat || chat === this.revealing?.chat) return;
    const area = this.area();
    const withheld = this.deps.withholds(chat);
    const shown = !this.focusOverlay && !withheld && area !== undefined && area.width > 0 && area.height > 0;
    if (shown) chat.view.setBounds(area);
    // a hidden view keeps keyboard focus, so keys never reach a withheld chat's composer
    if (withheld && chat.webContents.isFocused()) this.deps.window.webContents.focus();
    if (chat.view.getVisible() === shown) return;
    chat.view.setVisible(shown);
    chat.fireViewState();
  }
}
