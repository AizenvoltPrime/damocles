// The selected chat's artifact tabs (docs/artifacts.md): one sandboxed view per live tab, at most MAX_LIVE_PAGE_VIEWS per
// window, each on its own origin, laid over the page area the shell reports. A tab belongs to the chat it opened in.
import { randomUUID } from 'node:crypto';
import type { NativeImage, Rectangle, WebContents, WebContentsView } from 'electron';
import type { ArtifactFixAnswer } from '../../../shared/artifact-check';
import type { LocalizedText } from '../../../shared/localized-text';
import { parsePageFolderId } from '../../../shared/page-folder-id';
import { MAX_ARTIFACT_THUMBNAIL_BYTES, MAX_ARTIFACT_THUMBNAIL_HEIGHT, MAX_ARTIFACT_THUMBNAIL_WIDTH, MAX_ARTIFACT_TITLE_CHARS, type ArtifactAccess, type ArtifactAsk, type ArtifactHistory, type ArtifactInfo, type ArtifactPruneResult, type ArtifactRestoreResult } from '../../../shared/types/artifacts';
import { boundedVisible, visibleText } from '../../../shared/visible-text';
import { ARTIFACT_ALLOW_PROTECTION_MS, MAX_ARTIFACT_TABS, type ArtifactActionRequest, type ArtifactTabStatus, type ShellArtifact, type ShellEditorTab } from '../../preload/shell-channels';
import type { BrowserTabsEditor } from '../browser-tabs';
import { chatTabKey, parseChatTabKey } from '../chat-tab-keys';
import { GestureGrant, isActivationKey, isPrimaryClick } from '../clipboard-gestures';
import type { PartStep } from '../page-focus';
import { buildPageView, captureLastFrame, evictedViews, frameArea, lastFrameOf, layViews, newViewToken, presentedImage, replaceThemeSheet, type InsertedSheet, type ViewFrame } from '../page-views';
import type { PersistedArtifactTab } from '../panel-state-store';
import { ARTIFACT_SCHEME } from '../protocol';
import { mainFrameLoadFailed } from '../security';
import type { ArtifactPageView, ClosingArtifactView } from './artifact-bridge';
import { ArtifactConsole } from './artifact-console';
import { ARTIFACT_PARTITION, type ArtifactViewTarget } from './artifact-session';

/** The chat a tab belongs to, its host chat: a loaded chat view, by its view id and authority. */
export interface ArtifactChat {
  readonly panelId: string;
  readonly authority: string;
}

// whether the authority's core can serve artifacts now
export type ArtifactSupport = 'yes' | 'updateServer' | 'offline';

// after the first load, so the page has painted what its scripts draw first
const THUMBNAIL_DELAY_MS = 1_000;
// how long a shown page has to present a frame for an ask or a thumbnail before the capture ends with none
const FRAME_MS = 3_000;

export interface ArtifactTabsDeps {
  readonly editor: Pick<BrowserTabsEditor, 'activeTabId' | 'activateBrowserTab' | 'leaveBrowserTab' | 'browserTabsChanged'> & {
    // the chat's tab order keys now name the view its conversation reopened in (EditorPane.rekeyChat)
    rekeyChat(fromPanelId: string, toPanelId: string): void;
  };
  readonly window: { isDestroyed(): boolean; getContentBounds(): Rectangle; readonly contentView: { addChildView(view: WebContentsView): void; removeChildView(view: WebContentsView): void } };
  // the overlay moves above a view just added
  readonly onRestack: () => void;
  readonly support: (authority: string) => ArtifactSupport;
  // artifacts.info, artifacts.watch and artifacts.thumbnailPut on the host chat's own core, which checks the chat may open it
  readonly info: (chat: ArtifactChat, artifactId: string) => Promise<ArtifactInfo | undefined>;
  readonly watch: (chat: ArtifactChat, artifactId: string, lease: boolean) => Promise<void>;
  readonly thumbnailPut: (chat: ArtifactChat, artifactId: string, jpeg: Uint8Array) => Promise<void>;
  // the page sheet of the look the window shows (artifact-theme.ts)
  readonly themeCss: () => Promise<string>;
  readonly setTabs: (chatPanelId: string, tabs: readonly PersistedArtifactTab[]) => void;
  // a host teardown closes every chat and leaves the saved tabs as they were
  readonly retainingStates: () => boolean;
  readonly hostName: (authority: string) => string | undefined;
  readonly copy: (text: string) => Promise<void>;
  // keyboard focus to the host chat's view
  readonly focusHost: (chat: ArtifactChat) => void;
  // the host's server update the update-server card and the status line's saved-state hint offer
  readonly updateServer: (authority: string) => Promise<void>;
  // an artifact view that held keyboard focus closed or hid; a hidden view keeps focus, so the owner moves it
  readonly focusAway: () => void;
  readonly focusPart: (step: PartStep) => void;
  readonly log: (line: string) => void;
  // the artifact session's proxy is set; a view loads only after it, and none loads when it failed
  readonly sessionReady: () => Promise<void>;
  // the artifact page preload, dist/desktop/preload-artifact.js
  readonly preloadPath: string;
  // the authority's core serves artifacts.state now
  readonly stateSupported: (authority: string) => boolean;
  // artifacts.stateKeys and artifacts.stateClear on the host chat's own core
  readonly stateKeys: (chat: ArtifactChat, artifactId: string) => Promise<{ readonly bytes: number }>;
  readonly stateClear: (chat: ArtifactChat, artifactId: string) => Promise<{ readonly bytes: number }>;
  // the user's confirmed Clear saved state failed; the user hears it
  readonly clearStateFailed: () => void;
  // More's Show in gallery and the removed state's Show gallery: the host chat's project's gallery tab
  readonly showGallery: (chat: ArtifactChat) => void;
  // More's Attach to chat and Delete artifact, on the host chat's own core; a delete only after the user confirmed
  readonly attach: (chat: ArtifactChat, artifactId: string) => Promise<void>;
  readonly delete: (chat: ArtifactChat, artifactId: string) => Promise<void>;
  // the authority's core serves artifacts.versions now
  readonly versionsSupported: (authority: string) => boolean;
  // artifacts.history, artifacts.restore, artifacts.pruneVersions and artifacts.userSaved on the host chat's own core
  readonly history: (chat: ArtifactChat, artifactId: string) => Promise<ArtifactHistory | undefined>;
  readonly restore: (chat: ArtifactChat, artifactId: string, version: number) => Promise<ArtifactRestoreResult>;
  readonly prune: (chat: ArtifactChat, artifactId: string, olderThan: number) => Promise<ArtifactPruneResult>;
  readonly userSaved: (chat: ArtifactChat, filePath: string) => Promise<void>;
  // the toast of a restore that landed: version `from` put back as version `to`
  readonly restored: (from: number, to: number) => void;
  // Edit source: index.html, at its path on the chat's machine, in a code tab of the editor
  readonly editSource: (authority: string, filePath: string) => Promise<void>;
  // Export… and Open in browser, users' clicks on the tab's toolbar or More
  readonly exportArtifact: (chat: ArtifactChat, artifactId: string, known: { readonly version?: number; readonly stateBytes?: number }) => Promise<void>;
  readonly openInBrowser: (chat: ArtifactChat, artifactId: string, title: string) => Promise<void>;
  // the window's last tab of the artifact closed: its Open in browser URL stops working
  readonly revoke: (authority: string, artifactId: string) => void;
  // Fix with agent: artifacts.fixWithAgent on the host chat's own core, which decides between a prompt and the composer
  readonly fixWithAgent: (chat: ArtifactChat, artifactId: string, lines: readonly string[]) => Promise<ArtifactFixAnswer>;
  // the core refused a Fix with agent; the user hears its reason
  readonly fixRefused: (text: LocalizedText) => void;
  // the authority's core serves artifacts.actions now
  readonly actionsSupported: (authority: string) => boolean;
  // artifacts.access, artifacts.accessAnswer and artifacts.accessReset on the host chat's own core
  readonly access: (chat: ArtifactChat, artifactId: string) => Promise<{ readonly grants: readonly ArtifactAccess[] }>;
  readonly accessAnswer: (chat: ArtifactChat, promptId: string, allowed: boolean) => Promise<void>;
  readonly accessReset: (chat: ArtifactChat, artifactId: string) => Promise<void>;
  // the user's Got it on an imported artifact's notice, kept in main's own data; undefined until main read it
  readonly importedNoticeDismissed: (authority: string, artifactId: string) => boolean | undefined;
  readonly dismissImportedNotice: (authority: string, artifactId: string) => Promise<void>;
  // the process's closing views, which outlive this window's tabs
  readonly closing: ClosingArtifactViews;
  readonly platform?: NodeJS.Platform;
  // milliseconds on a clock that never goes back
  readonly now?: () => number;
  readonly thumbnailDelayMs?: number;
  readonly frameMs?: number;
}

interface LiveView {
  readonly view: WebContentsView;
  // kept apart from the view, whose webContents reads undefined once the page closed itself
  readonly contents: WebContents;
  // the URL host, which names the tab's artifact: an origin per view
  readonly token: string;
  // the current document finished loading
  loaded: boolean;
  // the main frame failed to load or answered 400 or above; Electron emits did-finish-load after did-fail-load too
  failed: boolean;
  // the page stopped answering; its renderer is crashed before the view closes, so a looping page stops spending CPU
  hung: boolean;
  // each committed document's number, so a sheet step of a document the view left touches nothing
  doc: number;
  // from dom-ready until the next commit
  documentReady: boolean;
  // the theme sheet in the current document, after every queued step
  sheet: Promise<InsertedSheet | undefined>;
  // a primary click or activation key main observed while the view showed, which one page action, download or clipboard write takes
  readonly grant: GestureGrant<true>;
  // aborted when the current document goes, which cancels its model call
  document: AbortController;
  // the capture of a presented frame under way, which a later ask or thumbnail joins, since one debugger session at a time captures
  frame: Promise<NativeImage | undefined> | undefined;
}

// The page's model or tool call asks the user: the bar shows once the view's last frame was taken (framed), and the view hides.
interface AccessAsk {
  readonly id: number;
  readonly promptId: string;
  readonly ask: ArtifactAsk;
  // the view whose call asks, and a tool call's id
  readonly contents: WebContents;
  readonly callId?: string;
  // the view showed, and its last frame is being taken
  capturing: boolean;
  framed: boolean;
  // when the bar was published, which an Allow must come ARTIFACT_ALLOW_PROTECTION_MS after
  framedAt: number;
}

interface ArtifactTab {
  readonly id: string;
  readonly chat: ArtifactChat;
  readonly artifactId: string;
  title: string;
  // index.html's absolute path on the chat's machine, which Copy path, Edit source and saves use; undefined until artifacts.info answered
  path: string | undefined;
  // path as the shell shows it, through visibleText
  shownPath: string | undefined;
  status: ArtifactTabStatus;
  live: LiveView | undefined;
  lastShown: number;
  // the shell fetches the frame by its id (artifactLastFrame), so no editor-state publish carries it
  lastFrame: { readonly id: number; readonly url: string } | undefined;
  // each info request's number, so an older answer never lands over a newer one
  infoRun: number;
  thumbnail: 'due' | 'scheduled' | 'taken';
  thumbnailTimer: NodeJS.Timeout | undefined;
  // the artifact's saved state size as its core last reported it; undefined until then
  stateBytes: number | undefined;
  // the artifact's latest version as its core last reported it; undefined until then
  version: number | undefined;
  // meta.json's imported, as artifacts.info last reported it
  imported: boolean;
  access: AccessAsk | undefined;
  // meta.json's grants as the core last reported them; undefined until then
  grants: readonly ArtifactAccess[] | undefined;
}

interface ChatTabs {
  readonly tabs: ArtifactTab[];
  active: ArtifactTab | undefined;
  // an artifact tab was the active editor tab when the chat was left
  shown: boolean;
  persisted: string | undefined;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A page's capture as the thumbnail core stores: a JPEG within MAX_ARTIFACT_THUMBNAIL_WIDTH × MAX_ARTIFACT_THUMBNAIL_HEIGHT and MAX_ARTIFACT_THUMBNAIL_BYTES; undefined when none fits. */
export function thumbnailJpeg(image: Pick<NativeImage, 'isEmpty' | 'getSize' | 'resize' | 'toJPEG'>): Buffer | undefined {
  const { width, height } = image.getSize();
  if (image.isEmpty() || width === 0 || height === 0) return undefined;
  const scale = Math.min(1, MAX_ARTIFACT_THUMBNAIL_WIDTH / width, MAX_ARTIFACT_THUMBNAIL_HEIGHT / height);
  const fitted = scale < 1 ? image.resize({ width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), quality: 'good' }) : image;
  for (const quality of [80, 60, 40]) {
    const jpeg = fitted.toJPEG(quality);
    if (jpeg.length <= MAX_ARTIFACT_THUMBNAIL_BYTES) return jpeg;
  }
  return undefined;
}

// The name half of the id until meta.json's title arrives.
const nameOf = (artifactId: string): string => parsePageFolderId(artifactId)?.name ?? artifactId;

const viewTarget = (tab: ArtifactTab): ArtifactViewTarget => ({ authority: tab.chat.authority, panelId: tab.chat.panelId, artifactId: tab.artifactId });

/**
 * Artifact views from their close until their webContents is destroyed, whose pages the bridge still answers. One per process,
 * since a window's tabs are disposed before their views are gone.
 */
export class ClosingArtifactViews {
  private readonly views = new Map<WebContents, { readonly origin: string; readonly target: ArtifactViewTarget; state: boolean }>();

  // before the view's close, which may destroy its webContents at once
  add(contents: WebContents, origin: string, target: ArtifactViewTarget): void {
    this.views.set(contents, { origin, target, state: true });
    contents.once('destroyed', () => this.views.delete(contents));
  }

  of(contents: WebContents): ClosingArtifactView | undefined {
    return this.views.get(contents);
  }

  /** A clear of the artifact's saved state is about to be sent: its closing views' saved state calls end. */
  endState(authority: string, artifactId: string): void {
    for (const view of this.views.values()) if (view.target.authority === authority && view.target.artifactId === artifactId) view.state = false;
  }
}

export class ArtifactTabs {
  private readonly deps: ArtifactTabsDeps;
  private readonly chats = new Map<ArtifactChat, ChatTabs>();
  private readonly tokens = new Map<string, ArtifactTab>();
  private selected: ArtifactChat | undefined;
  // the selected chat's saved layout decided whether the editor pane shows (chatSelected)
  private layoutDecided = false;
  private frame: ViewFrame | undefined;
  private shownCount = 0;
  private frameIds = 0;
  private accessIds = 0;
  private readonly now: () => number;
  // the tab layout last showed, so lastShown counts each time a tab is shown, not each layout
  private lastShownId: string | undefined;
  // the tabs of chats closed while their core is replaced, by the key their reopened view is restored under
  private readonly kept = new Map<string, { readonly chatPanelId: string; readonly artifactIds: readonly string[]; readonly active: string | undefined; readonly shown: boolean }>();
  // an artifact's Clear saved state in flight, by `${authority}\n${artifactId}`: its views load once it settled
  private readonly clearing = new Map<string, Promise<void>>();
  private readonly console: ArtifactConsole;

  constructor(deps: ArtifactTabsDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => performance.now());
    this.console = new ArtifactConsole({
      fixWithAgent: deps.fixWithAgent,
      refused: deps.fixRefused,
      changed: (tabId) => {
        const tab = this.allTabs().find((candidate) => candidate.id === tabId);
        if (tab) this.changed(tab);
      },
    });
  }

  /** An artifact scheme request of a live view answered 404: its tab holds the missing asset's line. */
  missingAsset(url: URL): void {
    const tab = this.tokens.get(url.host);
    if (tab) this.console.missing(tab.id, url);
  }

  /** The artifact a live view's token names, for the artifact scheme's handler. */
  targetOf(token: string): ArtifactViewTarget | undefined {
    const tab = this.tokens.get(token);
    return tab ? viewTarget(tab) : undefined;
  }

  /** The live artifact view whose webContents `contents` is, for the page bridge. */
  pageOf(contents: WebContents): ArtifactPageView | undefined {
    const tab = this.allTabs().find((candidate) => candidate.live?.contents === contents);
    const live = tab?.live;
    if (!tab || !live) return undefined;
    return {
      origin: `${ARTIFACT_SCHEME}://${live.token}`,
      target: viewTarget(tab),
      takeGesture: () => live.grant.take() === true,
      document: live.document.signal,
    };
  }

  /** Artifact `artifactId` on `authority` now holds `bytes` of saved state: every open tab of it shows that. */
  stateBytesChanged(authority: string, artifactId: string, bytes: number): void {
    for (const tab of this.tabsOfArtifact(authority, artifactId)) {
      if (tab.stateBytes === bytes) continue;
      tab.stateBytes = bytes;
      this.changed(tab);
    }
  }

  private tabsOfArtifact(authority: string, artifactId: string): ArtifactTab[] {
    return this.allTabs().filter((tab) => tab.chat.authority === authority && tab.artifactId === artifactId);
  }

  /** The selected chat's artifact tabs, in order. */
  tabs(): ShellEditorTab[] {
    const entry = this.selected ? this.chats.get(this.selected) : undefined;
    return (entry?.tabs ?? []).map((tab) => {
      const hostName = tab.chat.authority === 'local' ? undefined : this.deps.hostName(tab.chat.authority);
      const pageErrors = this.console.errorsOf(tab.id);
      const artifact: ShellArtifact = {
        artifactId: tab.artifactId,
        ...(tab.shownPath !== undefined ? { path: tab.shownPath } : {}),
        ...(hostName !== undefined ? { hostName } : {}),
        status: tab.status,
        ...((tab.status === 'reconnecting' || tab.access?.framed) && tab.lastFrame !== undefined ? { lastFrameId: tab.lastFrame.id } : {}),
        ...(tab.access?.framed ? { accessAsk: { id: tab.access.id, ...tab.access.ask } } : {}),
        ...(tab.grants !== undefined ? { grants: tab.grants } : {}),
        ...(tab.imported && this.deps.importedNoticeDismissed(tab.chat.authority, tab.artifactId) === false ? { importedNotice: true as const } : {}),
        ...(tab.stateBytes !== undefined ? { stateBytes: tab.stateBytes } : {}),
        ...(this.deps.support(tab.chat.authority) === 'yes' && !this.deps.stateSupported(tab.chat.authority) ? { stateUpdateServer: true as const } : {}),
        ...(tab.version !== undefined ? { version: tab.version } : {}),
        ...(tab.imported ? { imported: true as const } : {}),
        ...(pageErrors !== undefined ? { pageErrors } : {}),
      };
      return { id: tab.id, kind: 'artifact', title: tab.title, displayPath: tab.shownPath ?? tab.title, dirty: false, readOnly: true, conflict: false, artifact };
    });
  }

  // A chat holding artifact tabs stays loaded, as one holding browser pages does, so retention never drops its tabs.
  holdsTabs(chat: ArtifactChat): boolean {
    return (this.chats.get(chat)?.tabs.length ?? 0) > 0;
  }

  holds(tabId: string): boolean {
    return this.visibleTab(tabId) !== undefined;
  }

  /** The tab order key of an artifact tab of the selected chat; undefined for any other tab. */
  orderKey(tabId: string): string | undefined {
    const tab = this.visibleTab(tabId);
    return tab && chatTabKey('artifact', tab.chat.panelId, tab.artifactId);
  }

  holdsTabKey(key: string): boolean | undefined {
    const parsed = parseChatTabKey(key);
    if (parsed?.kind !== 'artifact') return undefined;
    for (const [chat, entry] of this.chats) if (chat.panelId === parsed.chatPanelId) return entry.tabs.some((tab) => tab.artifactId === parsed.item);
    // a chat closed while its core is replaced holds its tabs until its conversation reopens
    for (const kept of this.kept.values()) if (kept.chatPanelId === parsed.chatPanelId) return kept.artifactIds.includes(parsed.item);
    return undefined;
  }

  focused(): boolean {
    return this.activeTab()?.live?.contents.isFocused() ?? false;
  }

  /** Keyboard focus into the tab's page; false while its view is not shown. */
  focusPage(tabId: string): boolean {
    const live = this.visibleTab(tabId)?.live;
    if (!live?.view.getVisible()) return false;
    live.contents.focus();
    return true;
  }

  /**
   * Opens or shows `artifactId` in its host chat `chat`: its tab becomes the chat's active one, shown when the chat is
   * selected, and keyboard focus stays where it is. The tab's id, or undefined when the chat holds no room for it.
   */
  open(chat: ArtifactChat, artifactId: string): string | undefined {
    const entry = this.entryOf(chat);
    let tab = entry.tabs.find((candidate) => candidate.artifactId === artifactId);
    if (!tab && entry.tabs.length >= MAX_ARTIFACT_TABS) {
      this.deps.log(`[artifacts] refused a tab of artifact ${artifactId}: its chat holds ${MAX_ARTIFACT_TABS} artifact tabs`);
      return undefined;
    }
    if (!tab) {
      tab = this.newTab(chat, artifactId);
      entry.tabs.push(tab);
    }
    entry.active = tab;
    entry.shown = true;
    this.persist(chat);
    if (chat === this.selected) {
      this.deps.editor.browserTabsChanged();
      this.deps.editor.activateBrowserTab(tab.id, { showPane: true });
    }
    this.layout();
    return tab.id;
  }

  /** A relaunch's saved tabs of a restored chat; they come back without taking the active editor tab. */
  restore(chat: ArtifactChat, saved: readonly PersistedArtifactTab[]): void {
    const entry = this.entryOf(chat);
    for (const { artifactId } of saved) {
      if (entry.tabs.length >= MAX_ARTIFACT_TABS) break;
      if (!entry.tabs.some((tab) => tab.artifactId === artifactId)) entry.tabs.push(this.newTab(chat, artifactId));
    }
    entry.active ??= entry.tabs[0];
    this.persist(chat);
    if (chat === this.selected) this.deps.editor.browserTabsChanged();
  }

  private newTab(chat: ArtifactChat, artifactId: string): ArtifactTab {
    const tab: ArtifactTab = {
      id: `artifact-${randomUUID()}`,
      chat,
      artifactId,
      title: nameOf(artifactId),
      path: undefined,
      shownPath: undefined,
      status: 'loading',
      live: undefined,
      lastShown: 0,
      lastFrame: undefined,
      infoRun: 0,
      thumbnail: 'due',
      thumbnailTimer: undefined,
      stateBytes: undefined,
      version: undefined,
      imported: false,
      access: undefined,
      grants: undefined,
    };
    this.lease(tab, true);
    this.loadInfo(tab, false);
    return tab;
  }

  // The core keeps the artifact's file watch while a lease of an open tab holds it; it drops a closed panel's leases itself.
  private lease(tab: ArtifactTab, lease: boolean): void {
    if (this.deps.support(tab.chat.authority) !== 'yes') return;
    this.deps.watch(tab.chat, tab.artifactId, lease).catch((err: unknown) => this.deps.log(`[artifacts] artifacts.watch of ${tab.artifactId} failed: ${errorText(err)}`));
  }

  // artifacts.info, unless the authority's daemon lacks it (updateServer) or is away (reconnecting, until connectionChanged).
  // A page core no longer answers for is removed; one it answers for again reloads, or builds its view when it shows.
  private loadInfo(tab: ArtifactTab, reload: boolean): void {
    // before the support check, so an answer asked for before the host went away never lands after it
    const run = ++tab.infoRun;
    const support = this.deps.support(tab.chat.authority);
    if (support !== 'yes') {
      this.setStatus(tab, support === 'updateServer' ? 'updateServer' : 'reconnecting');
      return;
    }
    this.deps.info(tab.chat, tab.artifactId).then((info) => {
      if (run !== tab.infoRun || !this.tabExists(tab)) return;
      if (!info) {
        this.removed(tab);
        return;
      }
      // a remote core is another trust domain: its title and path reach the shell as visible text
      tab.title = boundedVisible(info.title, MAX_ARTIFACT_TITLE_CHARS).trim() || nameOf(tab.artifactId);
      tab.path = info.path;
      tab.shownPath = visibleText(info.path);
      tab.imported = info.imported === true;
      if (tab.grants === undefined) this.loadGrants(tab);
      if (tab.version === undefined) this.loadVersion(tab);
      if (tab.status === 'removed' || tab.status === 'stopped') {
        this.destroyView(tab);
        tab.status = 'loading';
      } else if (reload && tab.live) {
        tab.live.loaded = false;
        tab.live.contents.reload();
      }
      this.changed(tab);
      this.layout();
    }, (err: unknown) => {
      if (run !== tab.infoRun || !this.tabExists(tab)) return;
      this.deps.log(`[artifacts] artifacts.info of ${tab.artifactId} failed: ${errorText(err)}`);
      this.setStatus(tab, this.deps.support(tab.chat.authority) === 'offline' ? 'reconnecting' : 'stopped');
    });
  }

  private removed(tab: ArtifactTab): void {
    // an artifact made again under its name numbers from v1
    tab.version = undefined;
    this.destroyView(tab);
    this.setStatus(tab, 'removed');
  }

  private tabExists(tab: ArtifactTab): boolean {
    return this.chats.get(tab.chat)?.tabs.includes(tab) === true;
  }

  private setStatus(tab: ArtifactTab, status: ArtifactTabStatus): void {
    if (tab.status === status) return;
    tab.status = status;
    this.changed(tab);
    this.layout();
  }

  // a tab's shown fields changed; republished when it is one of the selected chat's
  private changed(tab: ArtifactTab): void {
    if (tab.chat === this.selected) this.deps.editor.browserTabsChanged();
  }

  /** The shell's page area of the active artifact tab, in window DIP, at the shell's zoom; undefined while none shows. */
  setBounds(frame: ViewFrame | undefined): void {
    this.frame = frame;
    this.layout();
  }

  /** A user's click on the toolbar, the More menu or a status card, for a tab of the selected chat. */
  async action(request: ArtifactActionRequest): Promise<void> {
    const tab = this.tabOf(request.tabId);
    if (request.action === 'reload') this.reload(tab);
    else if (request.action === 'focusHost') this.deps.focusHost(tab.chat);
    else if (request.action === 'copyPath') {
      if (tab.path === undefined) throw new Error('The artifact has not loaded yet');
      await this.deps.copy(tab.path);
    } else if (request.action === 'clearState') await this.clearState(tab);
    else if (request.action === 'showGallery') this.deps.showGallery(tab.chat);
    else if (request.action === 'attach') await this.deps.attach(tab.chat, tab.artifactId);
    else if (request.action === 'delete') await this.deps.delete(tab.chat, tab.artifactId);
    else if (request.action === 'editSource') {
      if (tab.path === undefined) throw new Error('The artifact has not loaded yet');
      await this.deps.editSource(tab.chat.authority, tab.path);
    } else if (request.action === 'export') {
      await this.deps.exportArtifact(tab.chat, tab.artifactId, { ...(tab.version !== undefined ? { version: tab.version } : {}), ...(tab.stateBytes !== undefined ? { stateBytes: tab.stateBytes } : {}) });
    } else if (request.action === 'openInBrowser') await this.deps.openInBrowser(tab.chat, tab.artifactId, tab.title);
    else if (request.action === 'fixWithAgent') await this.console.fix(tab.id, tab.chat, tab.artifactId);
    else if (request.action === 'dismissErrors') this.console.dismiss(tab.id);
    else if (request.action === 'allowAccess' || request.action === 'denyAccess') await this.answerAccess(tab, request.askId, request.action === 'allowAccess');
    else if (request.action === 'resetAccess') await this.resetAccess(tab);
    else if (request.action === 'dismissImportedNotice') await this.dismissImportedNotice(tab);
    else await this.deps.updateServer(tab.chat.authority);
  }

  /**
   * A model or tool call of the page in `contents` asks the user (core's prompt `promptId`; a tool call's with its `callId`): no
   * click counts in the page from now, and once its view showed and its last frame is taken the view hides under the approval
   * bar, so it takes no input. False when no tab holds that page.
   */
  accessRequested(contents: WebContents, promptId: string, asked: ArtifactAsk, callId?: string): boolean {
    const tab = this.allTabs().find((candidate) => candidate.live?.contents === contents);
    const live = tab?.live;
    if (!tab || !live) return false;
    live.grant.clear();
    const behindBar = tab.access?.framed === true;
    const ask: AccessAsk = { id: ++this.accessIds, promptId, ask: asked, contents, ...(callId !== undefined ? { callId } : {}), capturing: false, framed: false, framedAt: 0 };
    tab.access = ask;
    // an ask that replaces a shown bar keeps the frame the view already hides behind
    if (behindBar) this.showBar(tab, ask);
    else this.frameAsk(tab);
    return true;
  }

  // A page asks as it loads, before its view first shows, or from a tab not shown: its ask waits for the view to show, so the
  // bar never covers a page the user has not seen.
  private frameAsk(tab: ArtifactTab): void {
    const ask = tab.access;
    const live = tab.live;
    if (!ask || ask.capturing || ask.framed || !live?.view.getVisible()) return;
    ask.capturing = true;
    this.presentedFrame(live).then((image) => {
      if (tab.access !== ask) return;
      const frame = image ? lastFrameOf(image) : { none: `was not presented within ${this.deps.frameMs ?? FRAME_MS} ms` };
      if ('none' in frame) this.deps.log(`[artifacts] the last frame of artifact ${tab.artifactId} ${frame.none}; none is kept`);
      else tab.lastFrame = { id: ++this.frameIds, url: frame.url };
    }, (err: unknown) => this.deps.log(`[artifacts] capturing the last frame of artifact ${tab.artifactId} failed: ${errorText(err)}`)).finally(() => this.showBar(tab, ask));
  }

  private presentedFrame(live: LiveView): Promise<NativeImage | undefined> {
    live.frame ??= presentedImage(live.contents, this.deps.frameMs ?? FRAME_MS).finally(() => {
      live.frame = undefined;
    });
    return live.frame;
  }

  private showBar(tab: ArtifactTab, ask: AccessAsk): void {
    if (tab.access !== ask) return;
    ask.framed = true;
    ask.framedAt = this.now();
    this.changed(tab);
    this.layout();
  }

  /** Core's access prompt `promptId` of the artifact closed (answered or aborted): its bar goes and the tabs read the grants again. */
  accessClosed(authority: string, artifactId: string, promptId: string): void {
    for (const tab of this.tabsOfArtifact(authority, artifactId)) {
      if (tab.access?.promptId === promptId) this.clearAccess(tab);
      this.loadGrants(tab);
    }
  }

  /** The model call of the page in `contents` settled: an ask of it still shown goes, as when its prompt closed. */
  modelCallSettled(contents: WebContents): void {
    for (const tab of this.allTabs()) if (tab.access?.contents === contents && tab.access.ask.access.kind === 'model') this.clearAccess(tab);
  }

  /** Tool call `callId` of the page in `contents` settled: an ask of it still shown goes, as when its prompt closed. */
  toolCallSettled(contents: WebContents, callId: string): void {
    for (const tab of this.allTabs()) if (tab.access?.contents === contents && tab.access.callId === callId) this.clearAccess(tab);
  }

  private clearAccess(tab: ArtifactTab): void {
    tab.access = undefined;
    if (tab.status !== 'reconnecting') tab.lastFrame = undefined;
    this.changed(tab);
    this.layout();
  }

  // The user's Allow or Deny answers ask `askId` only while the tab still shows it; the bar goes when core closes the prompt.
  private async answerAccess(tab: ArtifactTab, askId: number, allowed: boolean): Promise<void> {
    const ask = tab.access;
    if (!ask?.framed || ask.id !== askId) {
      this.deps.log(`[artifacts] an access answer for ask ${askId} of artifact ${tab.artifactId} came while the tab shows ${ask?.framed ? `ask ${ask.id}` : 'none'}`);
      return;
    }
    // a page that knows where Allow appears cannot have the second click of its own double-click land on it
    if (allowed && this.now() - ask.framedAt < ARTIFACT_ALLOW_PROTECTION_MS) {
      this.deps.log(`[artifacts] ignored an Allow for artifact ${tab.artifactId} within ${ARTIFACT_ALLOW_PROTECTION_MS} ms of its ask`);
      return;
    }
    await this.deps.accessAnswer(tab.chat, ask.promptId, allowed);
  }

  private async resetAccess(tab: ArtifactTab): Promise<void> {
    if (!this.deps.actionsSupported(tab.chat.authority)) throw new Error(`The server of ${tab.chat.authority} cannot reset access approvals`);
    try {
      await this.deps.accessReset(tab.chat, tab.artifactId);
    } finally {
      for (const other of this.tabsOfArtifact(tab.chat.authority, tab.artifactId)) this.loadGrants(other);
    }
  }

  /** Main read which imported notices the user dismissed: the selected chat's tabs show theirs. */
  importedNoticesLoaded(): void {
    if (this.selected) this.deps.editor.browserTabsChanged();
  }

  private async dismissImportedNotice(tab: ArtifactTab): Promise<void> {
    await this.deps.dismissImportedNotice(tab.chat.authority, tab.artifactId);
    for (const other of this.tabsOfArtifact(tab.chat.authority, tab.artifactId)) this.changed(other);
  }

  // The access list the status line shows; none while the host's daemon lacks artifacts.actions.
  private loadGrants(tab: ArtifactTab): void {
    if (!this.deps.actionsSupported(tab.chat.authority)) {
      if (tab.grants === undefined) return;
      tab.grants = undefined;
      this.changed(tab);
      return;
    }
    this.deps.access(tab.chat, tab.artifactId).then(({ grants }) => {
      if (!this.tabExists(tab)) return;
      tab.grants = grants;
      this.changed(tab);
    }, (err: unknown) => this.deps.log(`[artifacts] artifacts.access of ${tab.artifactId} failed: ${errorText(err)}`));
  }

  /** A chat of this window holding a tab of the artifact, which Open in browser reads it through, and the tab's title; undefined once none does. */
  holderOf(authority: string, artifactId: string): { readonly chat: ArtifactChat; readonly title: string } | undefined {
    const tab = this.tabsOfArtifact(authority, artifactId)[0];
    return tab && { chat: tab.chat, title: tab.title };
  }

  /** The versions of a tab's artifact, with the display name of a remote chat's host; undefined while its core cannot tell. */
  async historyOf(tabId: string): Promise<(ArtifactHistory & { readonly host?: string }) | undefined> {
    const tab = this.tabOf(tabId);
    if (!this.deps.versionsSupported(tab.chat.authority)) return undefined;
    const history = await this.deps.history(tab.chat, tab.artifactId);
    if (!history) return undefined;
    const latest = history.rows[0]?.version;
    if (latest !== undefined) this.versionsChanged(tab.chat.authority, tab.artifactId, latest);
    const host = tab.chat.authority === 'local' ? undefined : this.deps.hostName(tab.chat.authority);
    return { ...history, ...(host !== undefined ? { host } : {}) };
  }

  /** Puts version `version` of a tab's artifact back; the toast names the new version. */
  async restoreVersion(tabId: string, version: number): Promise<ArtifactRestoreResult> {
    const tab = this.tabOf(tabId);
    if (!this.deps.versionsSupported(tab.chat.authority)) throw new Error(`The server of ${tab.chat.authority} cannot restore versions`);
    const result = await this.deps.restore(tab.chat, tab.artifactId, version);
    if (result === 'missing') return result;
    this.versionsChanged(tab.chat.authority, tab.artifactId, result.version);
    this.deps.restored(version, result.version);
    return result;
  }

  /** Deletes the versions of a tab's artifact older than `olderThan`. */
  async pruneVersions(tabId: string, olderThan: number): Promise<ArtifactPruneResult> {
    const tab = this.tabOf(tabId);
    if (!this.deps.versionsSupported(tab.chat.authority)) throw new Error(`The server of ${tab.chat.authority} cannot delete versions`);
    return this.deps.prune(tab.chat, tab.artifactId, olderThan);
  }

  /** Artifact `artifactId` on `authority` is now at `version`: every open tab of it shows that; numbers only go up. */
  versionsChanged(authority: string, artifactId: string, version: number): void {
    for (const tab of this.tabsOfArtifact(authority, artifactId)) {
      if (tab.version !== undefined && tab.version >= version) continue;
      tab.version = version;
      this.changed(tab);
    }
  }

  /**
   * The user's editor saved `filePath` on `authority`: the chat holding a tab of the artifact it lies in, else the selected chat
   * when the path runs through `.damocles/artifacts`, hears of it; its core decides whether it is an artifact's file.
   */
  saved(authority: string, filePath: string): void {
    if (!this.deps.versionsSupported(authority)) return;
    const fold = (text: string): string => (authority === 'local' && (this.deps.platform ?? process.platform) !== 'linux' ? text.toLowerCase() : text);
    const saved = fold(filePath);
    const owner = this.allTabs().find((tab) => {
      if (tab.chat.authority !== authority || tab.path === undefined) return false;
      const folder = fold(tab.path.slice(0, Math.max(tab.path.lastIndexOf('/'), tab.path.lastIndexOf('\\'))));
      return folder !== '' && saved.startsWith(folder) && (saved[folder.length] === '/' || saved[folder.length] === '\\');
    });
    const segments = saved.split(/[\\/]/);
    const underArtifacts = segments.some((segment, at) => segment === '.damocles' && segments[at + 1] === 'artifacts');
    const chat = owner?.chat ?? (underArtifacts && this.selected?.authority === authority ? this.selected : undefined);
    if (!chat) return;
    this.deps.userSaved(chat, filePath).catch((err: unknown) => this.deps.log(`[artifacts] artifacts.userSaved for chat ${chat.panelId} failed: ${errorText(err)}`));
  }

  // The latest version the tab's pill shows, read as the tab's facts first load; versionsChanged keeps it current after that.
  private loadVersion(tab: ArtifactTab): void {
    if (!this.deps.versionsSupported(tab.chat.authority)) return;
    this.deps.history(tab.chat, tab.artifactId).then((history) => {
      const latest = history?.rows[0]?.version;
      if (latest !== undefined && this.tabExists(tab)) this.versionsChanged(tab.chat.authority, tab.artifactId, latest);
    }, (err: unknown) => this.deps.log(`[artifacts] artifacts.history of ${tab.artifactId} failed: ${errorText(err)}`));
  }

  // The artifact's views close, and every closing view of it stops saving, before the clear is sent; they load again after it
  // answered, so no page's unload handler or earlier copy saves a cleared value back.
  private async clearState(tab: ArtifactTab): Promise<void> {
    const { authority } = tab.chat;
    const { artifactId } = tab;
    const key = `${authority}\n${artifactId}`;
    const running = this.clearing.get(key);
    if (running) return running;
    if (!this.deps.stateSupported(authority)) {
      this.deps.clearStateFailed();
      throw new Error(`The core of ${authority} cannot clear saved state now`);
    }
    for (const other of this.tabsOfArtifact(authority, artifactId)) {
      if (!other.live) continue;
      this.destroyView(other);
      other.status = 'loading';
      this.changed(other);
    }
    this.deps.closing.endState(authority, artifactId);
    const cleared = this.deps.stateClear(tab.chat, artifactId);
    // the failure is reported below; the views only wait for the answer
    this.clearing.set(key, cleared.then(() => undefined, () => undefined));
    this.layout();
    try {
      this.stateBytesChanged(authority, artifactId, (await cleared).bytes);
    } catch (err) {
      this.deps.log(`[artifacts] clearing the saved state of artifact ${artifactId} failed: ${errorText(err)}`);
      this.deps.clearStateFailed();
      throw err;
    } finally {
      this.clearing.delete(key);
    }
  }

  // Reload builds the view again, so a hung or crashed page recovers, and reads the artifact's facts first.
  private reload(tab: ArtifactTab): void {
    this.destroyView(tab);
    tab.status = 'loading';
    this.changed(tab);
    this.loadInfo(tab, false);
    this.layout();
  }

  close(tabId: string): void {
    const tab = this.tabOf(tabId);
    const entry = this.chats.get(tab.chat)!;
    const index = entry.tabs.indexOf(tab);
    const wasActive = this.deps.editor.activeTabId() === tab.id;
    entry.tabs.splice(index, 1);
    if (entry.active === tab) entry.active = entry.tabs[Math.min(index, entry.tabs.length - 1)];
    if (entry.tabs.length === 0) entry.shown = false;
    this.dropTab(tab);
    this.persist(tab.chat);
    this.deps.editor.browserTabsChanged();
    if (wasActive && entry.active) this.deps.editor.activateBrowserTab(entry.active.id, { showPane: true });
    else if (wasActive) this.deps.editor.leaveBrowserTab();
    this.layout();
  }

  /** The setting turned off: every artifact tab of every chat closes. */
  closeAll(): void {
    this.kept.clear();
    for (const [chat, entry] of this.chats) {
      if (entry.tabs.length === 0) continue;
      const wasActive = entry.tabs.some((tab) => tab.id === this.deps.editor.activeTabId());
      for (const tab of entry.tabs.splice(0)) this.dropTab(tab);
      entry.active = undefined;
      entry.shown = false;
      this.persist(chat);
      if (chat === this.selected) {
        this.deps.editor.browserTabsChanged();
        if (wasActive) this.deps.editor.leaveBrowserTab();
      }
    }
    this.layout();
  }

  // The active editor tab changed: an artifact tab becomes its chat's active one and the one view shown.
  activeChanged(tabId: string | null): void {
    const tab = tabId === null ? undefined : this.visibleTab(tabId);
    if (tab) this.chats.get(tab.chat)!.active = tab;
    // a crashed page is built again at its next show
    if (tab?.status === 'stopped' && !tab.live) {
      tab.status = 'loading';
      this.changed(tab);
    }
    this.layout();
  }

  /**
   * The swap, as browser tabs do it: the chat left keeps whether an artifact tab was active, the one selected shows its tab
   * again. `swapPages` runs the other page tabs' own swap once this selection moved. layoutDecided: the chat's saved layout
   * decided whether the editor pane shows, so activating its tab leaves the pane as it is.
   */
  chatSelected(chat: ArtifactChat | undefined, swapPages: () => void = () => undefined, { layoutDecided }: { readonly layoutDecided: boolean } = { layoutDecided: false }): void {
    this.layoutDecided = layoutDecided;
    const previous = this.selected;
    if (previous === chat) {
      swapPages();
      return;
    }
    const active = this.deps.editor.activeTabId();
    const left = previous ? this.chats.get(previous) : undefined;
    const leftShowing = left?.tabs.some((tab) => tab.id === active) ?? false;
    if (left) left.shown = leftShowing;
    this.selected = chat;
    swapPages();
    const entry = chat ? this.chats.get(chat) : undefined;
    this.deps.editor.browserTabsChanged();
    if (entry?.shown && entry.active) this.deps.editor.activateBrowserTab(entry.active.id, { showPane: !layoutDecided });
    else if (leftShowing && this.deps.editor.activeTabId() === active) this.deps.editor.leaveBrowserTab();
    this.layout();
  }

  // An artifact tab never outlives its host chat.
  // `keptAs` names a chat closed only while its core is replaced, whose conversation reopens in another view (`reopened`):
  // remote-state.json keeps no tabs, so they wait here. Core drops a closed panel's leases itself.
  chatClosed(chat: ArtifactChat, keptAs?: string): void {
    if (chat === this.selected) this.chatSelected(undefined);
    const entry = this.chats.get(chat);
    this.chats.delete(chat);
    for (const tab of entry?.tabs ?? []) this.dropTab(tab, false);
    if (keptAs !== undefined && entry && entry.tabs.length > 0) {
      this.kept.set(keptAs, { chatPanelId: chat.panelId, artifactIds: entry.tabs.map((tab) => tab.artifactId), active: entry.active?.artifactId, shown: entry.shown });
    }
  }

  /**
   * The conversation of a chat closed as `keptAs` reopened in `chat`: its tabs come back there, in their arranged places, the
   * one shown shown again.
   */
  reopened(chat: ArtifactChat, keptAs: string): void {
    const kept = this.kept.get(keptAs);
    if (!kept) return;
    this.kept.delete(keptAs);
    this.deps.editor.rekeyChat(kept.chatPanelId, chat.panelId);
    this.restore(chat, kept.artifactIds.map((artifactId) => ({ artifactId })));
    const entry = this.chats.get(chat)!;
    entry.active = entry.tabs.find((tab) => tab.artifactId === kept.active) ?? entry.active;
    entry.shown ||= kept.shown;
    if (chat === this.selected && entry.shown && entry.active) this.deps.editor.activateBrowserTab(entry.active.id, { showPane: !this.layoutDecided });
    this.layout();
  }

  /** The tabs kept for every chat of `authority`, or only for `keptAs`, are dropped: the host was removed, or a kept chat did not reopen. */
  forgetKept(authority: string, keptAs?: string): void {
    for (const key of [...this.kept.keys()]) if (keptAs === undefined ? key.startsWith(`${authority}\n`) : key === keptAs) this.kept.delete(key);
  }

  /** A file of artifact `artifactId` on `authority` changed or the artifact went: its tabs read their facts again and reload. */
  artifactChanged(authority: string, artifactId: string, removed: boolean): void {
    for (const tab of this.allTabs()) {
      if (tab.chat.authority !== authority || tab.artifactId !== artifactId) continue;
      clearTimeout(tab.thumbnailTimer);
      tab.thumbnailTimer = undefined;
      tab.thumbnail = 'due';
      if (removed) this.removed(tab);
      else this.loadInfo(tab, true);
    }
  }

  /**
   * The authority's connection dropped or came back. A dropped one keeps each live view's last frame for the shell to dim
   * under Reconnecting…, and hides the view; one back holds its watches again, reads each tab's facts and reloads its view.
   */
  connectionChanged(authority: string, connected: boolean): void {
    for (const tab of this.allTabs()) {
      if (tab.chat.authority !== authority) continue;
      if (!connected) {
        if (tab.status === 'reconnecting') continue;
        // asked while the view still shows: a hidden view's surface may already be gone
        if (tab.live?.loaded) this.captureLastFrame(tab, tab.live);
        // the host that comes back may serve no saved state, and its versions may have moved on
        tab.stateBytes = undefined;
        tab.version = undefined;
        tab.grants = undefined;
        this.setStatus(tab, 'reconnecting');
        continue;
      }
      const support = this.deps.support(authority);
      if (support === 'updateServer') {
        this.setStatus(tab, 'updateServer');
        continue;
      }
      // a connection back before its core is ready leaves the frame until the core's chats reopened
      if (support !== 'yes' || (tab.status !== 'reconnecting' && tab.status !== 'updateServer')) continue;
      tab.lastFrame = undefined;
      tab.status = 'loading';
      this.lease(tab, true);
      if (tab.live) {
        tab.live.loaded = false;
        this.loadStateBytes(tab);
      }
      this.loadInfo(tab, true);
      this.changed(tab);
    }
    this.layout();
  }

  private captureLastFrame(tab: ArtifactTab, live: LiveView): void {
    captureLastFrame(live.contents).then((frame) => {
      if (!this.tabExists(tab) || tab.status !== 'reconnecting') return;
      if ('none' in frame) {
        this.deps.log(`[artifacts] the last frame of artifact ${tab.artifactId} ${frame.none}; none is kept`);
        return;
      }
      tab.lastFrame = { id: ++this.frameIds, url: frame.url };
      this.changed(tab);
    }, (err: unknown) => this.deps.log(`[artifacts] capturing the last frame of artifact ${tab.artifactId} failed: ${errorText(err)}`));
  }

  /** The last frame of a reconnecting or asking tab of the selected chat, which `tabs()` names by its id; null when it has none. */
  lastFrame(tabId: string): string | null {
    const tab = this.tabOf(tabId);
    return tab.status === 'reconnecting' || tab.access?.framed ? tab.lastFrame?.url ?? null : null;
  }

  /** The look changed: every live document's theme sheet is replaced. */
  themeChanged(): void {
    for (const tab of this.allTabs()) if (tab.live?.documentReady) this.insertSheet(tab, tab.live);
  }

  /** Closes every view and lets go of every watch; the window is going, and the app may outlive it (macOS). */
  dispose(): void {
    const tabs = this.allTabs();
    this.chats.clear();
    for (const tab of tabs) this.dropTab(tab);
    this.tokens.clear();
    this.kept.clear();
  }

  private allTabs(): ArtifactTab[] {
    return [...this.chats.values()].flatMap((entry) => entry.tabs);
  }

  private entryOf(chat: ArtifactChat): ChatTabs {
    let entry = this.chats.get(chat);
    if (!entry) {
      entry = { tabs: [], active: undefined, shown: false, persisted: undefined };
      this.chats.set(chat, entry);
    }
    return entry;
  }

  private visibleTab(tabId: string): ArtifactTab | undefined {
    return this.selected ? this.chats.get(this.selected)?.tabs.find((tab) => tab.id === tabId) : undefined;
  }

  // A tab id from the shell names one of the selected chat's artifact tabs, or nothing.
  private tabOf(tabId: string): ArtifactTab {
    const tab = this.visibleTab(tabId);
    if (!tab) throw new Error('Unknown artifact tab');
    return tab;
  }

  private activeTab(): ArtifactTab | undefined {
    const active = this.deps.editor.activeTabId();
    return active === null ? undefined : this.visibleTab(active);
  }

  // Called once the tab left its chat's list, so the revoke sees only the tabs that stay.
  private dropTab(tab: ArtifactTab, release = true): void {
    tab.infoRun++;
    clearTimeout(tab.thumbnailTimer);
    this.console.drop(tab.id);
    this.destroyView(tab);
    if (release) this.lease(tab, false);
    if (this.tabsOfArtifact(tab.chat.authority, tab.artifactId).length === 0) this.deps.revoke(tab.chat.authority, tab.artifactId);
  }

  // A remote chat's tabs are not persisted: remote-state.json keeps none.
  private persist(chat: ArtifactChat): void {
    const entry = this.chats.get(chat);
    if (!entry || chat.authority !== 'local' || this.deps.retainingStates()) return;
    const tabs: PersistedArtifactTab[] = entry.tabs.map((tab) => ({ artifactId: tab.artifactId }));
    const persisted = JSON.stringify(tabs);
    if (persisted === entry.persisted) return;
    entry.persisted = persisted;
    this.deps.setTabs(chat.panelId, tabs);
  }

  private buildView(tab: ArtifactTab): LiveView {
    const token = newViewToken();
    const origin = `${ARTIFACT_SCHEME}://${token}`;
    const view = buildPageView({ partition: ARTIFACT_PARTITION, origin, preload: this.deps.preloadPath, focusPart: this.deps.focusPart });
    const contents = view.webContents;
    const grant = new GestureGrant<true>();
    const live: LiveView = { view, contents, token, loaded: false, failed: false, hung: false, doc: 0, documentReady: false, sheet: Promise.resolve(undefined), grant, document: new AbortController(), frame: undefined };
    this.tokens.set(token, tab);
    // A page's window.close() destroys its own WebContents (measured on Electron 45): the tab stops, as for a crash.
    contents.on('destroyed', () => {
      if (tab.live !== live) return;
      this.deps.log(`[artifacts] the page of artifact ${tab.artifactId} closed itself`);
      tab.live = undefined;
      this.tokens.delete(live.token);
      live.document.abort();
      live.grant.clear();
      const shown = live.view.getVisible();
      if (!this.deps.window.isDestroyed()) this.deps.window.contentView.removeChildView(live.view);
      if (shown) this.deps.focusAway();
      this.setStatus(tab, 'stopped');
    });
    // Only input main observed in the view while it shows, and no ask hides it, lets the page act once.
    const platform = this.deps.platform ?? process.platform;
    const granting = (): boolean => tab.live === live && live.view.getVisible() && tab.access === undefined;
    contents.on('before-mouse-event', (_event, mouse) => {
      if (isPrimaryClick(mouse, platform) && granting()) grant.grant(true);
    });
    contents.on('before-input-event', (_event, input) => {
      if (isActivationKey(input) && granting()) grant.grant(true);
    });
    contents.on('blur', () => grant.clear());
    contents.on('did-navigate', (_event, url, httpResponseCode) => {
      if (tab.live !== live) return;
      // the document that asked is gone, so its model call is cancelled and its click spent
      live.document.abort();
      live.document = new AbortController();
      grant.clear();
      live.doc++;
      live.documentReady = false;
      live.sheet = Promise.resolve(undefined);
      // a page's own link to a missing file shows the scheme's "Not found", as a browser would; only its index.html failing stops the tab
      live.failed = httpResponseCode >= 400 && url === `${origin}/index.html`;
    });
    contents.on('dom-ready', () => {
      if (tab.live !== live) return;
      // insertCSS lasts one document, so each load adds the sheet again
      live.documentReady = true;
      this.insertSheet(tab, live);
    });
    contents.on('did-finish-load', () => {
      if (tab.live !== live) return;
      if (live.failed) {
        this.pageFailed(tab);
        return;
      }
      live.loaded = true;
      this.console.loaded(tab.id);
      if (tab.status === 'loading') this.setStatus(tab, 'ready');
      else this.layout();
    });
    // uncaught exceptions and unhandled rejections reach the console as errors too ("Uncaught …")
    contents.on('console-message', (event) => {
      if (tab.live === live && event.level === 'error') this.console.error(tab.id, event.message);
    });
    contents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (tab.live !== live || !mainFrameLoadFailed(errorCode, isMainFrame)) return;
      this.deps.log(`[artifacts] artifact ${tab.artifactId} failed to load: ${errorDescription}`);
      live.loaded = false;
      live.failed = true;
    });
    // Electron emits it about 16 s after a click or key into the hung page goes unanswered; the click that starts the hang does
    // not count in a WebContentsView, the next one does (measured on Electron 45).
    contents.on('unresponsive', () => {
      if (tab.live !== live) return;
      this.deps.log(`[artifacts] the page of artifact ${tab.artifactId} stopped responding`);
      live.hung = true;
      this.setStatus(tab, 'stopped');
    });
    contents.on('responsive', () => {
      if (tab.live !== live || !live.hung) return;
      live.hung = false;
      if (tab.status === 'stopped') this.setStatus(tab, live.loaded ? 'ready' : 'loading');
    });
    contents.on('render-process-gone', (_event, details) => {
      if (tab.live !== live) return;
      this.deps.log(`[artifacts] the page of artifact ${tab.artifactId} ended: ${details.reason}`);
      this.destroyView(tab);
      this.setStatus(tab, 'stopped');
    });
    this.deps.window.contentView.addChildView(view);
    this.deps.onRestack();
    const cleared = this.clearing.get(`${tab.chat.authority}\n${tab.artifactId}`);
    Promise.all([this.deps.sessionReady(), cleared]).then(() => {
      if (tab.live !== live) return;
      this.loadStateBytes(tab);
      contents.loadURL(`${origin}/index.html`).catch((err: unknown) => {
        // a reload or a navigation that replaced this load rejects it too; did-fail-load reports a real failure. The message
        // names the URL, whose host is the view's token, so only the code is logged. destroyView's close rejects it unlogged.
        if (tab.live === live) this.deps.log(`[artifacts] loading artifact ${tab.artifactId} (${String((err as { code?: unknown } | undefined)?.code ?? 'no code')})`);
      });
    }, (err: unknown) => {
      this.deps.log(`[artifacts] the artifact session's proxy could not be set, so artifact ${tab.artifactId} does not load: ${errorText(err)}`);
      if (tab.live === live) this.setStatus(tab, 'stopped');
    });
    return live;
  }

  // The size the status line shows, read as the view loads; a page's own calls keep it current after that.
  private loadStateBytes(tab: ArtifactTab): void {
    if (!this.deps.stateSupported(tab.chat.authority)) return;
    this.deps.stateKeys(tab.chat, tab.artifactId).then(
      ({ bytes }) => this.stateBytesChanged(tab.chat.authority, tab.artifactId, bytes),
      (err: unknown) => this.deps.log(`[artifacts] artifacts.stateKeys of ${tab.artifactId} failed: ${errorText(err)}`),
    );
  }

  // A main-frame load that failed or answered 400 or above: a removed artifact, else a page that cannot show.
  private pageFailed(tab: ArtifactTab): void {
    const run = ++tab.infoRun;
    this.deps.info(tab.chat, tab.artifactId).then((info) => {
      if (run !== tab.infoRun || !this.tabExists(tab)) return;
      if (!info) this.removed(tab);
      else this.setStatus(tab, 'stopped');
    }, (err: unknown) => {
      if (run !== tab.infoRun || !this.tabExists(tab)) return;
      this.deps.log(`[artifacts] artifacts.info of ${tab.artifactId} failed: ${errorText(err)}`);
      this.setStatus(tab, this.deps.support(tab.chat.authority) === 'offline' ? 'reconnecting' : 'stopped');
    });
  }

  // One queue per view, so each step starts from the sheet the step before it left in the page.
  private insertSheet(tab: ArtifactTab, live: LiveView): void {
    const doc = live.doc;
    const contents = live.contents;
    live.sheet = live.sheet.then(async (previous) => {
      if (tab.live !== live || live.doc !== doc || contents.isDestroyed()) return undefined;
      return replaceThemeSheet(contents, previous, await this.deps.themeCss());
    }).catch((err: unknown) => {
      // destroyView's close of the view rejects the request it was taking
      if (tab.live === live) this.deps.log(`[artifacts] theming the page of artifact ${tab.artifactId} failed: ${errorText(err)}`);
      return undefined;
    });
  }

  private destroyView(tab: ArtifactTab): void {
    const live = tab.live;
    if (!live) return;
    tab.live = undefined;
    this.tokens.delete(live.token);
    live.document.abort();
    live.grant.clear();
    const contents = live.contents;
    const hadFocus = !contents.isDestroyed() && contents.isFocused();
    if (!this.deps.window.isDestroyed()) this.deps.window.contentView.removeChildView(live.view);
    if (!contents.isDestroyed()) {
      this.deps.closing.add(contents, `${ARTIFACT_SCHEME}://${live.token}`, viewTarget(tab));
      if (live.hung) contents.forcefullyCrashRenderer();
      contents.close();
    }
    if (hadFocus) this.deps.focusAway();
  }

  // After a tab's page first loaded and showed, and again after each change to the artifact's files: what the user sees becomes its thumbnail.
  private scheduleThumbnail(tab: ArtifactTab, live: LiveView): void {
    tab.thumbnail = 'scheduled';
    tab.thumbnailTimer = setTimeout(() => {
      tab.thumbnailTimer = undefined;
      if (tab.live !== live || !live.loaded || !live.view.getVisible() || this.deps.support(tab.chat.authority) !== 'yes') {
        tab.thumbnail = 'due';
        return;
      }
      tab.thumbnail = 'taken';
      this.presentedFrame(live).then((image) => {
        const jpeg = image && thumbnailJpeg(image);
        if (!jpeg) {
          this.deps.log(`[artifacts] the thumbnail of artifact ${tab.artifactId} ${image ? 'was empty or too large' : `was not presented within ${this.deps.frameMs ?? FRAME_MS} ms`}; none is sent`);
          return undefined;
        }
        return this.deps.thumbnailPut(tab.chat, tab.artifactId, jpeg);
      }).catch((err: unknown) => this.deps.log(`[artifacts] the thumbnail of artifact ${tab.artifactId} failed: ${errorText(err)}`));
    }, this.deps.thumbnailDelayMs ?? THUMBNAIL_DELAY_MS);
  }

  // Only the active artifact tab's view shows, only while its page is ready, and only over the area the shell reports.
  private layout(): void {
    const active = this.activeTab();
    if (active && !active.live && active.path !== undefined && active.status === 'loading') this.goLive(active);
    if (active?.live && active.id !== this.lastShownId) active.lastShown = ++this.shownCount;
    this.lastShownId = active?.id;
    const frame = active && this.frame?.tabId === active.id ? this.frame : undefined;
    const area = frameArea(frame?.bounds, this.deps.window);
    const shown = frame && area && active?.live && active.status === 'ready' && !active.access?.framed ? { view: active.live.view, area, radius: frame.radius, zoomFactor: frame.zoomFactor } : undefined;
    if (layViews(this.allTabs().flatMap((tab) => (tab.live ? [tab.live.view] : [])), shown)) this.deps.focusAway();
    if (shown && active) this.frameAsk(active);
    if (shown && active?.live?.loaded && active.thumbnail === 'due') this.scheduleThumbnail(active, active.live);
  }

  // The tab shown gets a view; past the cap the least recently shown other view goes, and builds again when shown.
  private goLive(tab: ArtifactTab): void {
    tab.live = this.buildView(tab);
    for (const oldest of evictedViews(this.allTabs().filter((other) => other.live !== undefined), tab)) {
      this.destroyView(oldest);
      if (oldest.status === 'ready') oldest.status = 'loading';
    }
    this.changed(tab);
  }
}
