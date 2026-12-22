// File viewer tabs' views (docs/invariants.md "Desktop host", file viewers): the editor pane owns the tabs, this owns each
// tab's view, its token, what its page last reported, and its layout over the shell's card.
import type { Rectangle, WebContents, WebContentsView } from 'electron';
import type { Disposable } from '../../../platform/disposable';
import { commandFormat, VIEWER_COMMAND_CHANNEL, ViewerCopyIntake, type PdfCommand, type PdfCopyFailure, type PdfFormState, type PdfPrintPermission, type PdfReport, type ViewerCommand, type ViewerCopyPurpose, type ViewerCopyRefusal, type ViewerFormat, type ViewerReport } from '../../../shared/file-viewer-api';
import { visibleText } from '../../../shared/visible-text';
import type { PdfViewerStatus, ShellViewer, ViewerActionRequest, ViewerStatus } from '../../preload/shell-channels';
import { GestureGrant, isActivationKey, isPrimaryClick } from '../clipboard-gestures';
import { isViewerDocument, locationAuthority, type DocumentChange, type DocumentService, type Location, type ViewerDocument, type ViewerRangeRead } from '../documents/document-service';
import type { FileViewerSource } from '../editor-pane';
import { newViewToken } from '../page-views/page-view';
import { replaceThemeSheet, type InsertedSheet } from '../page-views/theme-sheet';
import { frameArea } from '../page-views/view-frame';
import { VIEWER_SCHEME } from '../protocol';
import { mainFrameLoadFailed } from '../security';
import { NotConnectedError } from '../workspace/workspaces';
import { CopyRefused, directPath, PdfCopies, type PdfCopiesDeps, type PdfCopyOutcome } from './pdf-copies';
import { PdfPrints, type PdfPrintOutcome, type PdfPrintsDeps } from './pdf-prints';
import { PdfSnapshots } from './pdf-snapshots';
import type { ViewerBridgeView } from './viewer-bridge';
import { createViewerPages, type ViewerPageView } from './viewer-page';
import type { ViewerSessionDeps } from './viewer-session';

// Beyond this many live views the least recently shown other one is destroyed, and rebuilt when its tab shows again; a playing,
// picture-in-picture, filled, copying or printing one is never destroyed for it.
export const MAX_LIVE_VIEWER_VIEWS = 4;

export interface FileViewersWindow {
  isDestroyed(): boolean;
  getContentBounds(): Rectangle;
  isFullScreen(): boolean;
  isFullScreenable(): boolean;
  isResizable(): boolean;
  setFullScreen(full: boolean): void;
  on(event: 'enter-full-screen' | 'leave-full-screen' | 'show', listener: () => void): unknown;
  removeListener(event: 'enter-full-screen' | 'leave-full-screen' | 'show', listener: () => void): unknown;
  readonly contentView: { addChildView(view: WebContentsView): void; removeChildView(view: WebContentsView): void };
}

// The window's fullscreen as main drives it: entering and leaving last until its own event, which a failed macOS enter may not send.
type WindowScreen =
  | { readonly phase: 'normal' | 'leaving' }
  // owner: the page main asks the window for; started: macOS began that enter
  | { readonly phase: 'entering'; readonly owner: Live; readonly started: boolean }
  // no owner: the user's own fullscreen
  | { readonly phase: 'full'; readonly owner: Live | undefined };

// The app's window is always resizable, and macOS says it is not while it animates into or out of fullscreen.
const windowed = (window: FileViewersWindow): boolean => window.isResizable() && !window.isFullScreen();

export interface FileViewersDeps {
  readonly documents: Pick<DocumentService, 'get' | 'readRange' | 'repin' | 'connected' | 'onDidChange'>;
  // a remote authority's host as this computer names it
  readonly hostLabel: (authority: string) => { readonly hostId: string; readonly name: string };
  // the app's language and its direction, which each page is built in
  readonly language: () => { readonly lang: string; readonly dir: 'ltr' | 'rtl' };
  // the media element's accessible names for a file, localized
  readonly labels: (fileName: string) => Extract<ViewerPageView, { format: 'media' }>['labels'];
  // the shown look's validated palette and the app's fonts, never a theme's custom CSS
  readonly themeCss: () => Promise<string>;
  // a hidden view built on the viewer partition (buildViewerView)
  readonly buildView: (token: string, format: ViewerFormat) => WebContentsView;
  // builds the viewer session once (createViewerSession) and resolves once its proxy is set
  readonly createSession: (deps: ViewerSessionDeps) => Promise<void>;
  // the built page's assets, pdf.js's packed files and the app's fonts (viewer-page.ts)
  readonly asset: (name: string) => Promise<Uint8Array | undefined>;
  readonly pdfjs: (relative: string) => Promise<Uint8Array | undefined>;
  readonly font: (name: string) => Promise<Uint8Array | undefined>;
  // EditorPane.viewersChanged: a tab's published state changed
  readonly changed: () => void;
  // a viewer view that held keyboard focus hid or closed; a hidden view keeps focus, so the owner moves it
  readonly focusAway: () => void;
  // keeps the window's placement as it is now; ownsFullScreen() has it left alone from then on
  readonly savePlacement: () => void;
  // calls the listener as macOS starts to take a window of the app into fullscreen; elsewhere never
  readonly onWillEnterFullScreen: (listener: () => void) => Disposable;
  // the file of a location as this computer's file system reaches it (a WSL distro's through its share); undefined for another host's
  readonly localPath: (location: Location) => string | undefined;
  // Save a copy's dialog, questions, toasts and folders
  readonly copies: Pick<PdfCopiesDeps, 'chooseFile' | 'ask' | 'notify' | 'openCopy' | 'reveal' | 'downloadsDir' | 'joinQuit' | 't'>;
  // Print's process start, and whether its host writes the copy for the e2e hooks instead of opening the dialog
  readonly prints: Pick<PdfPrintsDeps, 'startHost' | 'printsTo'>;
  // this app's own folder for filled PDFs' originals (pdf-snapshots.ts), emptied at startup
  readonly snapshotDir: string;
  // a warning toast and a danger toast
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
  readonly log: (line: string) => void;
  readonly platform?: NodeJS.Platform;
}

interface Live extends ViewerBridgeView {
  readonly token: string;
  readonly view: WebContentsView;
  // the view's own, which view.webContents no longer answers once its page closed itself
  readonly contents: WebContents;
  // the name the page was built with; a rename rebuilds it
  readonly fileName: string;
  // the page's last valid report, of the view's format
  report: ViewerReport | PdfReport | undefined;
  // the page is in HTML fullscreen
  fullscreen: boolean;
  // the page has keyboard focus, which a page that closes itself loses before main hears of it
  focused: boolean;
  hung: boolean;
  // the theme sheet in the current document, after every queued step
  sheet: Promise<InsertedSheet | undefined>;
  // the file's bytes /file served this view
  loadedBytes: number;
  // the page reported ready at least once
  shown: boolean;
  // main sent read-again and no read has worked since
  readingAgain: boolean;
}

interface Viewer {
  readonly tabId: string;
  readonly format: ViewerFormat;
  documentId: string;
  // the view's own state; offline and oldServer come from the document (state)
  status: Exclude<PdfViewerStatus, 'offline' | 'oldServer'>;
  // a read of /file for this view failed, which outranks the page's own error
  readFailed: boolean;
  live: Live | undefined;
  lastShown: number;
  // the document's host was connected when last seen
  connected: boolean;
  // the view holds filled fields no saved copy holds
  filled: boolean;
}

// a playing or picture-in-picture media view is never destroyed to make room
const playsOrFloats = (report: ViewerReport | PdfReport | undefined): boolean => report !== undefined && !('format' in report) && (report.playing || report.pictureInPicture);

const formOf = (report: ViewerReport | PdfReport | undefined): PdfFormState => (report && 'format' in report ? report.form : 'none');

// a media page reports none of a PDF's own states
const mediaStatus = (status: PdfViewerStatus): ViewerStatus => (status === 'password' || status === 'wrong-password' || status === 'damaged' ? 'readError' : status);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class FileViewers implements FileViewerSource, Disposable {
  private readonly deps: FileViewersDeps;
  private readonly viewers = new Map<string, Viewer>();
  private readonly byToken = new Map<string, Viewer>();
  private readonly byContents = new Map<number, Viewer>();
  private readonly subscription: Disposable;
  private readonly enterStarts: Disposable;
  private readonly pages: { handle(request: Request): Promise<Response> };
  private readonly copies: PdfCopies;
  private readonly prints: PdfPrints;
  private readonly snapshots: PdfSnapshots;
  private window: { readonly window: FileViewersWindow; readonly restack: () => void } | undefined;
  private screen: WindowScreen = { phase: 'normal' };
  private activeId: string | null = null;
  // the shell's card of the active viewer tab, in window DIPs; undefined while none shows
  private frame: { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number } | undefined;
  private session: Promise<void> | undefined;
  private shownCount = 0;
  private lastShownId: string | undefined;
  private disposed = false;

  constructor(deps: FileViewersDeps) {
    this.deps = deps;
    this.subscription = deps.documents.onDidChange((change) => this.documentChanged(change));
    this.enterStarts = deps.onWillEnterFullScreen(() => this.enterStarted());
    this.pages = createViewerPages({
      viewOf: (token) => this.pageView(token),
      readRange: (documentId, offset, length, token) => this.readRange(documentId, offset, length, token),
      crowded: (token) => this.readRefused(token, false),
      asset: deps.asset,
      pdfjs: deps.pdfjs,
      font: deps.font,
      log: deps.log,
    });
    this.copies = new PdfCopies({
      ...deps.copies,
      source: (tabId) => this.copySource(tabId),
      requestFromView: (tabId, requestId) => this.requestFromView(tabId, requestId, 'copy'),
      cancelInView: (tabId, requestId) => this.cancelCopy(tabId, requestId),
      loadedBytes: (tabId) => this.viewers.get(tabId)?.live?.loadedBytes ?? 0,
      readRange: (documentId, offset, length) => deps.documents.readRange(documentId, offset, length),
      // a view that reads its kept original needs no host
      reads: (tabId) => this.snapshots.state(tabId) === 'kept' || this.connected(this.viewers.get(tabId)?.documentId ?? ''),
      saved: (tabId) => this.copySaved(tabId),
      retry: (tabId) => this.saveCopy(tabId),
      changed: deps.changed,
      platform: deps.platform ?? process.platform,
      log: deps.log,
    });
    this.prints = new PdfPrints({
      ...deps.prints,
      source: (tabId) => {
        const source = this.copySource(tabId);
        return source ? { name: source.name, sizeBytes: source.sizeBytes, ...(source.host !== undefined ? { host: source.host } : {}) } : undefined;
      },
      requestFromView: (tabId, requestId) => this.requestFromView(tabId, requestId, 'print'),
      cancelInView: (tabId, requestId) => this.cancelCopy(tabId, requestId),
      loadedBytes: (tabId) => this.viewers.get(tabId)?.live?.loadedBytes ?? 0,
      reads: (tabId) => this.snapshots.state(tabId) === 'kept' || this.connected(this.viewers.get(tabId)?.documentId ?? ''),
      fileState: (tabId) => {
        const document = this.deps.documents.get(this.viewers.get(tabId)?.documentId ?? '');
        const disk = document && isViewerDocument(document) ? document.disk : 'current';
        return this.snapshots.state(tabId) === 'kept' ? 'current' : disk;
      },
      error: deps.error,
      changed: deps.changed,
      t: deps.copies.t,
      log: deps.log,
    });
    this.snapshots = new PdfSnapshots({
      dir: deps.snapshotDir,
      readRange: (documentId, offset, length) => deps.documents.readRange(documentId, offset, length),
      connected: (documentId) => this.connected(documentId),
      changed: () => {
        deps.changed();
        this.layout();
      },
      failed: (tabId, message) => {
        const name = this.deps.documents.get(this.viewers.get(tabId)?.documentId ?? '')?.name ?? '';
        deps.error(deps.copies.t('Damocles could not keep the original of {0} while its fields are filled: {1}', name, message));
      },
      log: deps.log,
    });
  }

  /** Removes the filled PDFs' originals an earlier run left; call once at startup. */
  sweepSnapshots(): Promise<void> {
    return this.snapshots.sweep();
  }

  state(tabId: string): ShellViewer {
    const viewer = this.viewers.get(tabId);
    if (!viewer) throw new Error('Unknown viewer tab');
    const document = this.deps.documents.get(viewer.documentId);
    const location = document?.location;
    const authority = location ? locationAuthority(location) : 'local';
    const host = authority !== 'local' ? this.deps.hostLabel(authority) : undefined;
    const hostFields = host ? { hostName: host.name, hostId: host.hostId } : {};
    const viewable = document && isViewerDocument(document) && document.kind === viewer.format ? document : undefined;
    const status = viewable ? this.statusOf(viewer, viewable) : document?.kind === 'offline' ? 'offline' : 'readError';
    const disk = viewable?.disk ?? 'current';
    const sizeFields = viewable?.pinned ? { sizeBytes: viewable.pinned.size } : {};
    const report = viewer.live?.report;
    if (viewer.format === 'pdf') {
      const pdf = viewable && report && 'format' in report ? report : undefined;
      const band = this.copies.band(tabId);
      const print = this.prints.band(tabId);
      const original = this.snapshots.state(tabId);
      return {
        kind: 'pdf',
        status,
        disk,
        page: pdf?.page ?? 0,
        pages: pdf?.pages ?? 0,
        zoom: pdf?.zoom ?? 'fit-width',
        percent: pdf?.percent ?? 0,
        rotation: pdf?.rotation ?? 0,
        loadedPercent: pdf?.loadedPercent ?? 0,
        find: pdf?.find ?? null,
        filled: this.filled(tabId),
        ...(band ? { copy: band } : {}),
        ...(print ? { print } : {}),
        ...(pdf?.printPermission ? { printPermission: pdf.printPermission } : {}),
        ...(original ? { original } : {}),
        ...sizeFields,
        ...hostFields,
      };
    }
    if (!viewable) return { kind: 'media', status: mediaStatus(status), disk: 'current', ...hostFields };
    const mediaReport = report && !('format' in report) ? report : undefined;
    const media = mediaReport && mediaReport.media !== 'unknown' ? mediaReport.media : undefined;
    return {
      kind: 'media',
      status: mediaStatus(status),
      disk,
      ...(media ? { media } : {}),
      ...(media === 'video' ? { width: mediaReport!.width, height: mediaReport!.height } : {}),
      ...(media && mediaReport!.durationMs > 0 ? { durationMs: mediaReport!.durationMs } : {}),
      ...sizeFields,
      ...hostFields,
    };
  }

  viewerTabsChanged(tabs: ReadonlyArray<{ readonly tabId: string; readonly documentId: string; readonly format: ViewerFormat }>, activeTabId: string | null): void {
    const listed = new Set(tabs.map((tab) => tab.tabId));
    for (const viewer of [...this.viewers.values()]) if (!listed.has(viewer.tabId)) this.close(viewer);
    for (const { tabId, documentId, format } of tabs) {
      const viewer = this.viewers.get(tabId);
      if (!viewer) {
        this.viewers.set(tabId, { tabId, format, documentId, status: 'loading', readFailed: false, live: undefined, lastShown: 0, connected: this.connected(documentId), filled: false });
        continue;
      }
      if (viewer.documentId === documentId) continue;
      // an offline placeholder's file opened: the tab shows the new document
      viewer.documentId = documentId;
      this.rebuild(viewer);
    }
    this.activeId = activeTabId;
    this.layout();
  }

  /** The window the views show in; restack moves the overlay above a view just added. */
  attach(window: FileViewersWindow, restack: () => void): void {
    this.unwatchWindow();
    this.window = { window, restack };
    window.on('enter-full-screen', this.enteredFullScreen);
    window.on('leave-full-screen', this.leftFullScreen);
    window.on('show', this.windowShown);
    this.layout();
  }

  /** The window closed: every view goes, the tabs stay and rebuild in the next window. */
  detach(): void {
    this.unwatchWindow();
    // a copy's band, dialog and toast live in the window; the quit waits for each copy's temp file and each kept original to go
    this.copies.stopAll();
    this.prints.stopAll();
    this.deps.copies.joinQuit(this.snapshots.dropAll());
    for (const viewer of this.viewers.values()) {
      if (!viewer.live) continue;
      this.destroyView(viewer);
      // layout() builds a view only for a loading tab; a failed page keeps its card until Retry
      if (viewer.status !== 'readError') viewer.status = 'loading';
    }
    this.window = undefined;
    this.frame = undefined;
    this.lastShownId = undefined;
  }

  /** The shell's card of the active viewer tab, in window DIPs; undefined while none shows. */
  setBounds(frame: { readonly tabId: string; readonly bounds: Rectangle; readonly radius: number } | undefined): void {
    this.frame = frame;
    this.layout();
  }

  /**
   * A user's click or key in the shell: reload pins the file as it is now and builds the view again, once a tab with filled
   * fields was asked about them; a PDF command goes to that
   * tab's live PDF view alone. Every refusal's message is fixed text, since the shell logs it and a command can hold a password.
   */
  async action(request: ViewerActionRequest): Promise<void> {
    const viewer = this.viewers.get(request.tabId);
    if (!viewer) throw new Error('Unknown viewer tab');
    if (request.action !== 'reload' && request.action.kind === 'save-copy') {
      const refusal = this.copyRefusal(request.tabId);
      if (refusal !== undefined) throw refusal;
      await this.copies.save(request.tabId);
      return;
    }
    if (request.action !== 'reload' && request.action.kind === 'print') {
      await this.print(request.tabId);
      return;
    }
    if (request.action !== 'reload' && request.action.kind === 'cancel-print') {
      this.prints.cancel(request.tabId);
      return;
    }
    if (request.action !== 'reload' && request.action.kind === 'cancel-copy') {
      this.copies.cancel(request.tabId);
      return;
    }
    if (request.action !== 'reload') {
      this.command(viewer, request.action);
      return;
    }
    if (!(await this.reloadConfirmed(viewer))) return;
    const documentId = viewer.documentId;
    let pinned: boolean;
    try {
      pinned = await this.deps.documents.repin(documentId);
    } catch (err) {
      if (!(err instanceof NotConnectedError)) throw err;
      pinned = false;
    }
    if (this.viewers.get(request.tabId) !== viewer || viewer.documentId !== documentId) return;
    this.destroyView(viewer);
    viewer.readFailed = false;
    this.setStatus(viewer, pinned ? 'loading' : 'readError');
    this.layout();
  }

  /** A PDF command for the active tab, from a menu key; ignored unless that tab is a PDF tab with a live view. */
  activeCommand(command: Exclude<PdfCommand, { kind: 'password' }>): void {
    const viewer = this.activeId === null ? undefined : this.viewers.get(this.activeId);
    if (viewer?.format === 'pdf' && viewer.live?.format === 'pdf') this.send(viewer.live, command);
  }

  /** Keyboard focus into the tab's page; false while its view is not shown. */
  focusPage(tabId: string): boolean {
    const live = this.viewers.get(tabId)?.live;
    if (!live?.view.getVisible()) return false;
    live.contents.focus();
    return true;
  }

  focused(): boolean {
    const viewer = this.activeId === null ? undefined : this.viewers.get(this.activeId);
    return viewer?.live?.contents.isFocused() ?? false;
  }

  /** Ends the shown page's HTML fullscreen, and the window's with it; its view goes back over its card. */
  exitFullScreen(): void {
    const live = this.shownLive();
    if (live) this.endPageFullScreen(live);
  }

  /** Whether the window's fullscreen is one main took it to for a viewer page, rather than one the user chose. */
  ownsFullScreen(): boolean {
    const screen = this.screen;
    return screen.phase === 'leaving' || ('owner' in screen && screen.owner !== undefined && !this.enterFailed());
  }

  /** The live view whose webContents this is, for the bridge; undefined for any other. */
  viewOf(contents: WebContents): ViewerBridgeView | undefined {
    return this.byContents.get(contents.id)?.live;
  }

  /** The token of the live view of this webContents, for the session's request gate. */
  tokenOf(webContentsId: number): string | undefined {
    return this.byContents.get(webContentsId)?.live?.token;
  }

  /** A report that passed the bridge, from the live view it names. */
  report(view: ViewerBridgeView, report: ViewerReport | PdfReport): void {
    const viewer = this.viewerOf(view);
    const live = viewer?.live;
    if (!viewer || !live) return;
    live.report = report;
    if (report.state === 'ready') live.shown = true;
    viewer.status = report.state;
    if ('format' in report) this.formReported(viewer, report.form);
    if ('format' in report && report.printPages) this.prints.pages(viewer.tabId, report.printPages.done, report.printPages.total);
    this.deps.changed();
    this.layout();
  }

  /** The form and print permission of a PDF report the bridge's rate refused. */
  reportForm(view: ViewerBridgeView, form: PdfFormState, printPermission: PdfPrintPermission | undefined): void {
    const viewer = this.viewerOf(view);
    const report = viewer?.live?.report;
    if (!viewer || !report || !('format' in report)) return;
    const permissionChanged = printPermission !== undefined && printPermission !== report.printPermission;
    viewer.live!.report = { ...report, form, ...(printPermission !== undefined ? { printPermission } : {}) };
    if (this.formReported(viewer, form) || permissionChanged) this.deps.changed();
  }

  /**
   * Whether the tab's PDF holds filled fields a copy could still keep and none holds yet (its dirty marker and its close
   * questions); fields whose original changed before main kept it can never be saved, which the tab's strip says.
   */
  filled(tabId: string): boolean {
    return this.viewers.get(tabId)?.filled === true && this.snapshots.state(tabId) !== 'lost';
  }

  /** Every PDF tab filled() answers true for. */
  filledTabs(): string[] {
    return [...this.viewers.keys()].filter((tabId) => this.filled(tabId));
  }

  /** Save a copy of the tab's PDF, or the one under way: the Save dialog, then the copy; resolves once it ended, rejects with CopyRefused. */
  saveCopy(tabId: string): Promise<PdfCopyOutcome> {
    const refusal = this.copyRefusal(tabId);
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.copies.current(tabId) ?? this.copies.save(tabId);
  }

  /**
   * Print the tab's PDF; resolves once the print dialog closed or the print failed. Refused while the tab saves a copy or for a
   * PDF that allows no printing; while the tab's print runs it asks its open dialog forward and resolves at once.
   */
  print(tabId: string): Promise<PdfPrintOutcome> {
    const refusal = this.printRefusal(tabId);
    if (refusal !== undefined) return Promise.reject(new Error(refusal));
    return this.prints.print(tabId);
  }

  /** Whether the active tab is a PDF tab that takes Print now: its PDF allows printing and no copy of it is being saved. */
  activePrintable(): boolean {
    return this.activeId !== null && this.printRefusal(this.activeId) === undefined;
  }

  /** Whether the active tab is a PDF tab that takes Save a copy now, as its toolbar's button: shown, no copy or print running, original not lost. */
  activeCopyable(): boolean {
    const viewer = this.activeId === null ? undefined : this.viewers.get(this.activeId);
    if (!viewer || this.copyRefusal(viewer.tabId) !== undefined || this.copies.running(viewer.tabId)) return false;
    const document = this.deps.documents.get(viewer.documentId);
    return document !== undefined && isViewerDocument(document) && document.kind === 'pdf' && this.statusOf(viewer, document) === 'ready';
  }

  /** The app quits: every print stops and its host dies. */
  stopPrints(): void {
    this.prints.stopAll();
  }

  /** The File menu's Print: the active PDF tab's print; false when the active tab is no PDF tab. */
  printActive(): boolean {
    const viewer = this.activeId === null ? undefined : this.viewers.get(this.activeId);
    if (viewer?.format !== 'pdf') return false;
    this.print(viewer.tabId).catch((err: unknown) => this.deps.log(`[file-viewer] Print failed: ${errorText(err)}`));
    return true;
  }

  /** Save As routed to the active tab's Save a copy; false when the active tab is no PDF tab. */
  saveActiveCopy(): boolean {
    const viewer = this.activeId === null ? undefined : this.viewers.get(this.activeId);
    if (viewer?.format !== 'pdf') return false;
    if (!this.copies.running(viewer.tabId)) this.saveCopy(viewer.tabId).catch((err: unknown) => this.deps.log(`[file-viewer] Save a copy failed: ${errorText(err)}`));
    return true;
  }

  /** The bridge took a chunk of a copy or print request pending on the view. */
  copyChunk(view: ViewerBridgeView, requestId: string, bytes: Uint8Array, purpose: ViewerCopyPurpose): Promise<void> {
    const viewer = this.viewerOf(view);
    if (!viewer) return Promise.reject(new Error('The view is gone'));
    return purpose === 'print' ? this.prints.chunk(viewer.tabId, requestId, bytes) : this.copies.chunk(viewer.tabId, requestId, bytes);
  }

  /** The bridge took the end of a copy or print request pending on the view. */
  copyEnd(view: ViewerBridgeView, requestId: string, purpose: ViewerCopyPurpose): Promise<void> {
    const viewer = this.viewerOf(view);
    if (!viewer) return Promise.reject(new Error('The view is gone'));
    return purpose === 'print' ? this.prints.end(viewer.tabId, requestId) : this.copies.end(viewer.tabId, requestId);
  }

  /** A copy or print request pending on the view ended by a refusal or the page's failure. */
  copyStopped(view: ViewerBridgeView, requestId: string, why: ViewerCopyRefusal | PdfCopyFailure, purpose: ViewerCopyPurpose): void {
    const viewer = this.viewerOf(view);
    if (!viewer) return;
    if (purpose === 'print') this.prints.stopped(viewer.tabId, requestId, why);
    else this.copies.stopped(viewer.tabId, requestId, why);
  }

  /** The look changed: every live page takes the new sheet. */
  themeChanged(): void {
    for (const viewer of this.viewers.values()) if (viewer.live) this.insertSheet(viewer, viewer.live);
  }

  /** A host connected or went away: a view of a host that came back is built again, since its reads failed meanwhile. */
  connectionsChanged(): void {
    let changed = false;
    for (const viewer of this.viewers.values()) {
      const connected = this.connected(viewer.documentId);
      if (connected === viewer.connected) continue;
      viewer.connected = connected;
      changed = true;
      // a filled view keeps its fields through a disconnect, and asks again for the reads that failed meanwhile
      if (connected && viewer.filled && viewer.live?.format === 'pdf') {
        viewer.live.readingAgain = true;
        this.send(viewer.live, { kind: 'read-again' });
      } else if (connected) this.rebuild(viewer);
    }
    this.copies.connectionsChanged();
    this.prints.connectionsChanged();
    this.snapshots.resume();
    if (!changed) return;
    this.deps.changed();
    this.layout();
  }

  /** The handler of the damocles-viewer scheme. */
  handle(request: Request): Promise<Response> {
    return this.pages.handle(request);
  }

  dispose(): void {
    this.disposed = true;
    this.copies.dispose();
    this.prints.dispose();
    this.deps.copies.joinQuit(this.snapshots.dropAll());
    this.subscription.dispose();
    this.enterStarts.dispose();
    this.unwatchWindow();
    for (const viewer of [...this.viewers.values()]) this.close(viewer);
    this.window = undefined;
  }

  // The window going away leaves its fullscreen as it is.
  private unwatchWindow(): void {
    this.window?.window.removeListener('enter-full-screen', this.enteredFullScreen);
    this.window?.window.removeListener('leave-full-screen', this.leftFullScreen);
    this.window?.window.removeListener('show', this.windowShown);
    this.screen = { phase: 'normal' };
  }

  // A window that cannot go fullscreen ignores the call and sends no event, so main never waits for one.
  private enterFullScreen(owner: Live): void {
    const window = this.window?.window;
    if (!window || window.isDestroyed() || !window.isFullScreenable()) return;
    // before the phase changes, since a placement is never saved while a page owns the window's fullscreen
    this.deps.savePlacement();
    this.screen = { phase: 'entering', owner, started: false };
    window.setFullScreen(true);
  }

  private leaveFullScreen(): void {
    const window = this.window?.window;
    if (!window || window.isDestroyed()) return;
    this.screen = { phase: 'leaving' };
    window.setFullScreen(false);
  }

  // On Linux setFullScreen(false) does nothing while the window is hidden (NativeWindowViews::SetFullScreen), so its next show asks again.
  private readonly windowShown = (): void => {
    if (this.screen.phase === 'leaving' && (this.deps.platform ?? process.platform) === 'linux') this.leaveFullScreen();
  };

  // The active tab's view, while it shows.
  private shownLive(): Live | undefined {
    const live = this.activeId === null ? undefined : this.viewers.get(this.activeId)?.live;
    return live?.view.getVisible() ? live : undefined;
  }

  // A media page in HTML fullscreen leaves it, and pageLeftFullScreen then takes the window along.
  private endPageFullScreen(live: Live): void {
    if (live.fullscreen && live.format === 'media') this.send(live, { kind: 'exit-fullscreen' });
  }

  // An enter, main's or the user's, that ended with the window not fullscreen. macOS alone: elsewhere isResizable() tells of no transition.
  private enterFailed(): boolean {
    const window = this.window?.window;
    return 'owner' in this.screen && (this.deps.platform ?? process.platform) === 'darwin' && window !== undefined && !window.isDestroyed() && windowed(window);
  }

  // One enter ends before the next starts, so a second start while main waits for its own is the user's, and main's failed.
  private enterStarted(): void {
    if (this.screen.phase === 'entering') this.screen = this.screen.started ? { phase: 'full', owner: undefined } : { ...this.screen, started: true };
  }

  // The pages are told before the leave: until this event returns, Electron takes a transition main starts for the page's.
  private readonly enteredFullScreen = (): void => {
    const owner = 'owner' in this.screen ? this.screen.owner : undefined;
    this.screen = { phase: 'full', owner };
    this.layout();
    this.tellPages();
    if (owner && !owner.fullscreen) this.leaveFullScreen();
  };

  // Left without main asking (the green button, the Window menu): the shown page leaves its fullscreen too, as a hidden one was
  // told to when it hid. Left as main asked: the shown page, fullscreen again meanwhile, takes the window back.
  private readonly leftFullScreen = (): void => {
    const asked = this.screen.phase === 'leaving';
    this.screen = { phase: 'normal' };
    this.tellPages();
    const shown = this.shownLive();
    if (shown?.fullscreen && asked) this.enterFullScreen(shown);
    else if (shown) this.endPageFullScreen(shown);
    this.layout();
  };

  // On macOS Electron tells every page it is fullscreen while a page's transition runs, and tells none once it ended.
  private tellPages(): void {
    for (const { live } of this.viewers.values()) if (live) this.tellPage(live);
  }

  // Setting a page's zoom level to its own sends it each visual property that changed, whether it is fullscreen among them.
  private tellPage({ contents }: Live): void {
    if (!contents.isDestroyed()) contents.setZoomLevel(contents.getZoomLevel());
  }

  // A page that left during an enter macOS then failed still takes itself for fullscreen, and no event of the window need come.
  private pageInput(live: Live): void {
    if (live.fullscreen || !this.enterFailed()) return;
    this.screen = { phase: 'normal' };
    this.tellPages();
  }

  // A window already fullscreen or on its way, such as the user's own macOS enter still animating, stays the user's.
  private pageEnteredFullScreen(live: Live): void {
    const window = this.window?.window;
    if (!window || window.isDestroyed() || (this.screen.phase !== 'normal' && !this.enterFailed())) return;
    if (windowed(window)) this.enterFullScreen(live);
    else this.screen = { phase: 'full', owner: undefined };
  }

  // A leave asked while the window enters would run as a transition of the page's (tellPages), so it waits for enteredFullScreen.
  private pageLeftFullScreen(live: Live): void {
    this.layout();
    if (this.screen.phase === 'full' && this.screen.owner === live) this.leaveFullScreen();
  }

  private statusOf(viewer: Viewer, document: ViewerDocument): PdfViewerStatus {
    if (document.updateServer) return 'oldServer';
    if (!this.deps.documents.connected(document.location) && this.snapshots.state(viewer.tabId) !== 'kept') return 'offline';
    return viewer.readFailed ? 'readError' : viewer.status;
  }

  private connected(documentId: string): boolean {
    const location = this.deps.documents.get(documentId)?.location;
    return location !== undefined && this.deps.documents.connected(location);
  }

  private pageView(token: string): ViewerPageView | undefined {
    const viewer = this.byToken.get(token);
    const live = viewer?.live;
    if (!viewer || !live) return undefined;
    const { lang, dir } = this.deps.language();
    const page = { documentId: viewer.documentId, fileName: live.fileName, lang, dir };
    return live.format === 'media' ? { ...page, format: 'media', labels: this.deps.labels(live.fileName) } : { ...page, format: 'pdf' };
  }

  // A view whose original main kept reads that alone, whatever happened to the file since.
  private async readRange(documentId: string, offset: number, length: number, token: string): Promise<ViewerRangeRead> {
    const owner = this.byToken.get(token);
    const read = (owner?.live?.token === token && owner.documentId === documentId ? await this.snapshots.read(owner.tabId, offset, length) : undefined) ?? (await this.deps.documents.readRange(documentId, offset, length));
    if (!read.ok) {
      this.readRefused(token, read.reason === 'unreadable');
      return read;
    }
    const viewer = this.byToken.get(token);
    const live = viewer?.live;
    if (viewer && live?.token === token) {
      live.loadedBytes += read.length;
      this.copies.loaded(viewer.tabId);
      this.prints.loaded(viewer.tabId);
      // the page asked again for the ranges it failed to read, and reading works
      if (live.readingAgain) {
        live.readingAgain = false;
        if (viewer.readFailed) {
          viewer.readFailed = false;
          this.deps.changed();
          this.layout();
        }
      }
    }
    return read;
  }

  // A failed read of the token's live view outranks the error its page reports, and so does any refused read before the page
  // reported ready, since Chromium reports a failed first media fetch as an unsupported format. A shown view whose file changed
  // or went keeps showing what it loaded, under the document's strip.
  private readRefused(token: string, failed: boolean): void {
    const viewer = this.byToken.get(token);
    const live = viewer?.live;
    if (!viewer || live?.token !== token || viewer.readFailed || (!failed && live.shown)) return;
    viewer.readFailed = true;
    this.deps.changed();
    this.layout();
  }

  private documentChanged(change: DocumentChange): void {
    for (const viewer of this.viewers.values()) {
      if (viewer.documentId !== change.documentId) continue;
      this.prints.documentChanged(viewer.tabId);
      const document = this.deps.documents.get(viewer.documentId);
      const live = viewer.live;
      if (!document || !isViewerDocument(document) || !live) continue;
      // a Files rename: the page is built again under the new name, unless that would drop filled fields
      if (document.name !== live.fileName && !viewer.filled) {
        this.rebuild(viewer);
        this.layout();
        continue;
      }
      if (document.disk !== 'current' && live.format === 'media') this.send(live, { kind: 'pause' });
    }
  }

  // A password goes only to a view whose page asked for one; nothing keeps it, so a view built later never receives it.
  private command(viewer: Viewer, command: PdfCommand): void {
    const live = viewer.live;
    if (viewer.format !== 'pdf' || live?.format !== 'pdf') throw new Error('The tab has no PDF view to take the command');
    const state = live.report && 'format' in live.report ? live.report.state : undefined;
    if (command.kind === 'password' && state !== 'password' && state !== 'wrong-password') throw new Error('The PDF did not ask for a password');
    this.send(live, command);
  }

  private send(live: Live, command: ViewerCommand): void {
    if (commandFormat(command) !== live.format) throw new Error('A command for another format of viewer');
    const contents = live.contents;
    if (!contents.isDestroyed()) contents.send(VIEWER_COMMAND_CHANNEL, command);
  }

  private rebuild(viewer: Viewer): void {
    this.destroyView(viewer);
    viewer.readFailed = false;
    this.setStatus(viewer, 'loading');
  }

  private close(viewer: Viewer): void {
    this.copies.tabClosed(viewer.tabId);
    this.prints.tabClosed(viewer.tabId);
    this.destroyView(viewer);
    this.viewers.delete(viewer.tabId);
    if (this.activeId === viewer.tabId) this.activeId = null;
  }

  private setStatus(viewer: Viewer, status: Viewer['status']): void {
    if (viewer.status === status) return;
    viewer.status = status;
    this.deps.changed();
  }

  private sessionReady(): Promise<void> {
    if (!this.session) {
      this.session = this.deps.createSession({
        tokenOf: (webContentsId) => this.tokenOf(webContentsId),
        liveToken: (token) => this.byToken.get(token)?.live?.token === token,
        handle: (request) => this.handle(request),
        log: this.deps.log,
      });
      this.session.catch((err: unknown) => this.deps.log(`[file-viewer] the viewer session's proxy could not be set: ${errorText(err)}`));
    }
    return this.session;
  }

  // Failed: the page crashed, hung or did not load; Retry builds it again.
  private pageFailed(viewer: Viewer, reason: string): void {
    this.deps.log(`[file-viewer] a viewer's page ${reason}`);
    if (viewer.filled) this.deps.warn(this.deps.copies.t('The view of {0} stopped, so its filled fields were lost.', viewer.live?.fileName ?? ''));
    this.destroyView(viewer);
    this.setStatus(viewer, 'readError');
    this.layout();
  }

  private buildView(viewer: Viewer, document: ViewerDocument, window: NonNullable<FileViewers['window']>): Live {
    const token = newViewToken();
    const view = this.deps.buildView(token, document.kind);
    const contents = view.webContents;
    const grant = new GestureGrant<true>();
    const live: Live = { origin: `${VIEWER_SCHEME}://${token}`, format: document.kind, token, view, contents, fileName: document.name, grant, copies: new ViewerCopyIntake(), report: undefined, fullscreen: false, focused: false, hung: false, sheet: Promise.resolve(undefined), loadedBytes: 0, shown: false, readingAgain: false };
    this.byToken.set(token, viewer);
    this.byContents.set(contents.id, viewer);
    // Only input main observed in the view while it shows lets its page open one link.
    const platform = this.deps.platform ?? process.platform;
    const granting = (): boolean => viewer.live === live && view.getVisible();
    contents.on('before-mouse-event', (_event, mouse) => {
      this.pageInput(live);
      if (isPrimaryClick(mouse, platform) && granting()) grant.grant(true);
    });
    contents.on('before-input-event', (_event, input) => {
      this.pageInput(live);
      if (isActivationKey(input) && granting()) grant.grant(true);
    });
    contents.on('focus', () => {
      live.focused = true;
    });
    contents.on('blur', () => {
      grant.clear();
      // a page closing itself blurs once its view let its contents go; that focus went nowhere, and destroyView hands it on
      if ((live.view as { readonly webContents?: WebContents }).webContents !== undefined) live.focused = false;
    });
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame) grant.clear();
    });
    contents.on('did-navigate', () => grant.clear());
    contents.on('dom-ready', () => {
      // insertCSS lasts one document, so each load adds the sheet again
      if (viewer.live === live) {
        live.sheet = Promise.resolve(undefined);
        this.insertSheet(viewer, live);
      }
    });
    contents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (viewer.live === live && mainFrameLoadFailed(errorCode, isMainFrame)) this.pageFailed(viewer, `failed to load: ${errorDescription}`);
    });
    contents.on('render-process-gone', (_event, details) => {
      if (viewer.live === live) this.pageFailed(viewer, `ended: ${details.reason}`);
    });
    contents.on('unresponsive', () => {
      if (viewer.live !== live) return;
      live.hung = true;
      this.pageFailed(viewer, 'stopped responding');
    });
    // The page's fullscreen stays inside the view (disableHtmlFullscreenWindowResize); main takes the window along.
    contents.on('enter-html-full-screen', () => {
      if (viewer.live !== live) return;
      live.fullscreen = true;
      // the view hid while the page's request was on its way
      if (!view.getVisible()) {
        this.endPageFullScreen(live);
        return;
      }
      this.pageEnteredFullScreen(live);
      this.layout();
    });
    contents.on('leave-html-full-screen', () => {
      if (viewer.live !== live) return;
      live.fullscreen = false;
      this.pageLeftFullScreen(live);
    });
    // A page's window.close() destroys its WebContents, and Electron takes the view out of the window: the tab fails, as for a crash.
    contents.on('destroyed', () => {
      if (viewer.live === live) this.pageFailed(viewer, 'closed itself');
    });
    window.window.contentView.addChildView(view);
    window.restack();
    this.sessionReady().then(() => {
      if (viewer.live !== live) return;
      contents.loadURL(`${live.origin}/`).catch((err: unknown) => {
        // destroyView's close of the view rejects the load it was taking. The message names the URL, whose host is the view's
        // token, so only the code is logged.
        if (viewer.live === live) this.deps.log(`[file-viewer] loading a viewer failed (${String((err as { code?: unknown } | undefined)?.code ?? 'no code')})`);
      });
    }, () => {
      if (viewer.live === live) this.setStatus(viewer, 'readError');
    });
    return live;
  }

  // One queue per view, so each step starts from the sheet the step before it left in the page.
  private insertSheet(viewer: Viewer, live: Live): void {
    const contents = live.contents;
    live.sheet = live.sheet.then(async (previous) => {
      if (viewer.live !== live || contents.isDestroyed()) return undefined;
      return replaceThemeSheet(contents, previous, await this.deps.themeCss());
    }).catch((err: unknown) => {
      // destroyView's close of the view rejects the request it was taking
      if (viewer.live === live) this.deps.log(`[file-viewer] theming a viewer's page failed: ${errorText(err)}`);
      return undefined;
    });
  }

  private destroyView(viewer: Viewer): void {
    const live = viewer.live;
    if (!live) return;
    viewer.live = undefined;
    live.grant.clear();
    // the fields, their kept original and any copy the page was sending go with it
    this.copies.viewGone(viewer.tabId);
    this.prints.viewGone(viewer.tabId);
    this.deps.copies.joinQuit(this.snapshots.drop(viewer.tabId));
    if (viewer.filled) {
      viewer.filled = false;
      this.deps.changed();
    }
    this.byToken.delete(live.token);
    const contents = live.contents;
    this.byContents.delete(contents.id);
    const hadFocus = live.focused;
    if (this.window && !this.window.window.isDestroyed()) this.window.window.contentView.removeChildView(live.view);
    if (!contents.isDestroyed()) {
      if (live.hung) contents.forcefullyCrashRenderer();
      contents.close();
    }
    if (hadFocus) this.deps.focusAway();
    // no layout here: during detach it would build a view in the closing window
    live.fullscreen = false;
    if (this.screen.phase === 'full' && this.screen.owner === live) this.leaveFullScreen();
  }

  // Only the active viewer tab's view shows, only while it is ready and the shell reports its card: over that card, or over the
  // window's content while its page is in HTML fullscreen and the window is or goes fullscreen. A view that hides ends its page's
  // fullscreen, so no hidden page holds the window in it.
  private layout(): void {
    const window = this.window;
    if (this.disposed || !window) return;
    const active = this.activeId === null ? undefined : this.viewers.get(this.activeId);
    const document = active ? this.deps.documents.get(active.documentId) : undefined;
    const viewable = active && document && isViewerDocument(document) ? { viewer: active, document } : undefined;
    if (viewable && !viewable.viewer.live && viewable.viewer.status === 'loading' && this.statusOf(viewable.viewer, viewable.document) === 'loading') this.goLive(viewable.viewer, viewable.document, window);
    if (active?.live && active.tabId !== this.lastShownId) active.lastShown = ++this.shownCount;
    this.lastShownId = active?.tabId;
    const live = active?.live;
    const fullscreen = live !== undefined && live.fullscreen && this.screen.phase !== 'normal' && !window.window.isDestroyed();
    const card = active && this.frame?.tabId === active.tabId ? this.frame : undefined;
    const area = card && (fullscreen ? { x: 0, y: 0, width: window.window.getContentBounds().width, height: window.window.getContentBounds().height } : frameArea(card.bounds, window.window));
    const shown = area && viewable && this.statusOf(viewable.viewer, viewable.document) === 'ready' ? active : undefined;
    let lostFocus = false;
    for (const viewer of this.viewers.values()) {
      const viewerLive = viewer.live;
      if (!viewerLive) continue;
      const visible = viewer === shown;
      if (visible) {
        viewerLive.view.setBounds(area!);
        viewerLive.view.setBorderRadius(fullscreen ? 0 : this.frame?.radius ?? 0);
      }
      if (viewerLive.view.getVisible() === visible) continue;
      lostFocus ||= !visible && viewerLive.contents.isFocused();
      if (!visible) {
        viewerLive.grant.clear();
        this.endPageFullScreen(viewerLive);
      }
      if (visible) {
        window.window.contentView.addChildView(viewerLive.view);
        window.restack();
      }
      viewerLive.view.setVisible(visible);
    }
    if (lostFocus) this.deps.focusAway();
  }

  // The tab shown gets a view; past the cap the least recently shown other view goes, unless it plays, is picture-in-picture,
  // holds filled fields, or is saving a copy or printing.
  private goLive(viewer: Viewer, document: ViewerDocument, window: NonNullable<FileViewers['window']>): void {
    viewer.live = this.buildView(viewer, document, window);
    const evictable = [...this.viewers.values()].filter((other) => other !== viewer && other.live && !playsOrFloats(other.live.report) && !other.filled && !this.copies.running(other.tabId) && !this.prints.running(other.tabId));
    let live = [...this.viewers.values()].filter((other) => other.live !== undefined).length;
    for (const oldest of evictable.sort((a, b) => a.lastShown - b.lastShown)) {
      if (live <= MAX_LIVE_VIEWER_VIEWS) break;
      this.destroyView(oldest);
      this.setStatus(oldest, 'loading');
      live--;
    }
  }

  // Reload and Retry drop the view's filled fields, so a filled tab asks the question its close asks: Save a Copy… reloads once a
  // copy holds every field, Cancel or Escape keeps the view.
  private async reloadConfirmed(viewer: Viewer): Promise<boolean> {
    const { t } = this.deps.copies;
    while (this.filled(viewer.tabId)) {
      const name = this.deps.documents.get(viewer.documentId)?.name ?? '';
      const choice = await this.deps.copies.ask({
        severity: 'warning',
        message: t('Do you want to save a copy of {0} with the filled fields?', visibleText(name)),
        detail: t('The original file never changes. The filled fields are lost if you don\'t save a copy.'),
        actions: [t('Save a Copy…'), t('Reload Anyway')],
        cancelLabel: t('Cancel'),
        defaultAction: 0,
      });
      if (choice === undefined || this.viewers.get(viewer.tabId) !== viewer) return false;
      if (choice === 1) return true;
      if ((await this.saveCopy(viewer.tabId)) !== 'saved') return false;
    }
    return this.viewers.get(viewer.tabId) === viewer;
  }

  // Why the tab takes no Save a copy: no PDF, a print under way, or filled fields whose original changed before main kept it.
  private copyRefusal(tabId: string): CopyRefused | undefined {
    const { t } = this.deps.copies;
    if (this.viewers.get(tabId)?.format !== 'pdf') return new CopyRefused('The tab has no PDF to save a copy of', t('The tab no longer shows a PDF.'));
    if (this.prints.running(tabId)) return new CopyRefused('The PDF is being printed', t('It is being printed. Try again once the print ends.'));
    return this.snapshots.state(tabId) === 'lost' ? new CopyRefused('The PDF changed on disk before its original was kept', t('The filled fields can\'t be saved, since the file changed before Damocles kept its original.')) : undefined;
  }

  // Why the tab takes no Print, in fixed text: no PDF, a copy being saved, or a PDF whose permissions allow no printing.
  private printRefusal(tabId: string): string | undefined {
    const viewer = this.viewers.get(tabId);
    if (viewer?.format !== 'pdf') return 'The tab has no PDF to print';
    if (this.copies.running(tabId)) return 'A copy of the PDF is being saved';
    const report = viewer.live?.report;
    return report && 'format' in report && report.printPermission === 'forbidden' ? 'The PDF does not allow printing' : undefined;
  }

  private viewerOf(view: ViewerBridgeView): Viewer | undefined {
    return [...this.viewers.values()].find((candidate) => candidate.live === view);
  }

  // The dirty marker comes on with an edit and goes only when a copy holding the fields is in place (copySaved) or the view goes.
  // The first edit also starts keeping the original, so the view reads on whatever happens to the file.
  private formReported(viewer: Viewer, form: PdfFormState): boolean {
    if (form !== 'edited' || viewer.filled) return false;
    viewer.filled = true;
    const document = this.deps.documents.get(viewer.documentId);
    if (document && isViewerDocument(document) && document.kind === 'pdf' && document.pinned) this.snapshots.keep(viewer.tabId, document.id, document.pinned.size);
    return true;
  }

  // pdf.js marks the form unedited once saveDocument() ran, so only an edit made since keeps the marker.
  private copySaved(tabId: string): void {
    const viewer = this.viewers.get(tabId);
    if (!viewer) return;
    viewer.filled = formOf(viewer.live?.report) === 'edited';
    this.deps.changed();
  }

  private copySource(tabId: string): ReturnType<PdfCopiesDeps['source']> {
    const viewer = this.viewers.get(tabId);
    const document = viewer ? this.deps.documents.get(viewer.documentId) : undefined;
    if (!viewer || viewer.format !== 'pdf' || !document || !isViewerDocument(document) || document.kind !== 'pdf' || !document.pinned) return undefined;
    const authority = locationAuthority(document.location);
    // a WSL distro's drive mount by its drive path, which a stat through the distro's share refuses
    const reached = this.deps.localPath(document.location);
    const localPath = reached === undefined ? undefined : directPath(reached, this.deps.platform ?? process.platform);
    return {
      documentId: document.id,
      name: document.name,
      sizeBytes: document.pinned.size,
      form: formOf(viewer.live?.report),
      ...(localPath !== undefined ? { localPath } : {}),
      ...(authority !== 'local' ? { host: this.deps.hostLabel(authority).name } : {}),
    };
  }

  // A filled copy or a print copy asks the tab's live PDF view for its bytes.
  private requestFromView(tabId: string, requestId: string, purpose: ViewerCopyPurpose): boolean {
    const live = this.viewers.get(tabId)?.live;
    if (live?.format !== 'pdf' || live.contents.isDestroyed()) return false;
    live.copies.issue(requestId, purpose);
    this.send(live, { kind: purpose, requestId });
    return true;
  }

  private cancelCopy(tabId: string, requestId: string): void {
    const live = this.viewers.get(tabId)?.live;
    if (!live?.copies.has(requestId)) return;
    live.copies.end(requestId);
    this.send(live, { kind: 'copy-cancel', requestId });
  }
}
