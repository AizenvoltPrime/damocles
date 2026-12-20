// Main's end of a file viewer page's `window.damoclesViewer` (docs/invariants.md "Desktop host", file viewers): every report,
// link and copy byte is hostile until its sender, shape and rate pass, and then only acts for its own view.
import type { IpcMain, WebContents } from 'electron';
import { MAIN_VIEWER_REPORT_HEADROOM, MAX_VIEWER_LINK_CHARS, parsePdfCopyFailure, parsePdfReport, parseViewerLink, parseViewerReport, VIEWER_COPY_CHUNK_CHANNEL, VIEWER_COPY_END_CHANNEL, VIEWER_COPY_FAILED_CHANNEL, VIEWER_LINK_CHANNEL, VIEWER_REPORT_CHANNEL, ViewerRateBucket, type PdfCopyFailure, type PdfFormState, type PdfPrintPermission, type PdfReport, type ViewerCopyAnswer, type ViewerCopyIntake, type ViewerCopyPurpose, type ViewerCopyRefusal, type ViewerFormat, type ViewerReport } from '../../../shared/file-viewer-api';
import { webUrlHref } from '../../../core/web-url';
import type { GestureGrant } from '../clipboard-gestures';
import type { MessageQuestion } from '../message-dialog';
import { safeMailHref } from '../platform/mail-link';
import { senderRefusal, type PageCallEvent } from '../page-views/sender-refusal';

/** A live viewer view: its own `damocles-viewer://<token>` origin, the format of the page it loads, and its file's name. */
export interface ViewerBridgeView {
  readonly origin: string;
  readonly format: ViewerFormat;
  readonly fileName: string;
  // a primary click or activation key main observed in the shown view; one link spends it
  readonly grant: GestureGrant<true>;
  // the copies main asked this view's page for; dies with the view
  readonly copies: ViewerCopyIntake;
}

export interface ViewerBridgeDeps {
  readonly ipcMain: Pick<IpcMain, 'on' | 'handle'>;
  // the live viewer view whose webContents this is, else undefined
  readonly viewOf: (contents: WebContents) => ViewerBridgeView | undefined;
  // a report that passed, for the view viewOf answered
  readonly report: (view: ViewerBridgeView, report: ViewerReport | PdfReport) => void;
  // a PDF report the rate refused: its form and print permission still count, since the page sends each once
  readonly reportForm: (view: ViewerBridgeView, form: PdfFormState, printPermission: PdfPrintPermission | undefined) => void;
  // a chunk the rules took, for a request pending on the view, with what main issued it for; resolves once the owner took it
  readonly copyChunk: (view: ViewerBridgeView, requestId: string, bytes: Uint8Array, purpose: ViewerCopyPurpose) => Promise<void>;
  // the end the rules took; resolves once the copy is in place or handed on
  readonly copyEnd: (view: ViewerBridgeView, requestId: string, purpose: ViewerCopyPurpose) => Promise<void>;
  // a pending request a rule or the page ended
  readonly copyStopped: (view: ViewerBridgeView, requestId: string, why: ViewerCopyRefusal | PdfCopyFailure, purpose: ViewerCopyPurpose) => void;
  // asks the user to open href, shown whole; resolves true only for Open
  readonly confirmLink: (view: ViewerBridgeView, href: string) => Promise<boolean>;
  // ShellService.openExternal and DesktopShellService.openMail
  readonly openExternal: (href: string) => Promise<boolean>;
  readonly openMail: (href: string) => Promise<boolean>;
  readonly log: (line: string) => void;
  // milliseconds on a clock that never goes back
  readonly now?: () => number;
}

// A link's scheme in lower case, the only part of it a log names; undefined when the text has none.
function schemeOf(url: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9+.-]{0,31}):/.exec(url);
  return match ? `${match[1]!.toLowerCase()}:` : undefined;
}

const named = (scheme: string | undefined): string => (scheme === undefined ? 'a link with no scheme' : `a ${scheme} link`);

const TAKEN: ViewerCopyAnswer = { ok: true };
const REFUSED: ViewerCopyAnswer = { ok: false, error: 'refused' };
const ENDED: ViewerCopyAnswer = { ok: false, error: 'ended' };

/** The confirmation of a PDF's link: the whole address as it will open, Open, and Cancel focused first so Enter opens nothing. */
export function linkQuestion(t: (message: string, ...args: string[]) => string, fileName: string, href: string): MessageQuestion {
  return { severity: 'info', message: t('Open this address from {0}?', fileName), address: href, actions: [t('Open')], cancelLabel: t('Cancel') };
}

/**
 * Registers the one listener of the report, link and copy-failed channels and the one handler of the copy-chunk and copy-end
 * channels. Call once per process.
 */
export function installViewerBridge(deps: ViewerBridgeDeps): void {
  const now = deps.now ?? (() => performance.now());
  // a view's bucket lives as long as its webContents and only stops a flood; each view logs its first refusal only
  const buckets = new WeakMap<WebContents, ViewerRateBucket>();
  const logged = { 'a report': new WeakSet<WebContents>(), 'a link': new WeakSet<WebContents>(), 'a copy': new WeakSet<WebContents>() };
  // views with a link question open, which ask no second one
  const asking = new WeakSet<WebContents>();
  const refused = (contents: WebContents, what: keyof typeof logged, reason: string): void => {
    if (logged[what].has(contents)) return;
    logged[what].add(contents);
    // never the frame's URL: its host is the view's token
    deps.log(`[file-viewer] refused ${what} from webContents ${contents.id}: ${reason}; this view's further refusals of one are not logged`);
  };
  // The live view that sent this, its own main frame; undefined, logged, for any other sender.
  const senderView = (event: unknown, what: keyof typeof logged): { readonly contents: WebContents; readonly view: ViewerBridgeView } | undefined => {
    const callEvent = event as PageCallEvent;
    const contents = callEvent.sender;
    const view = contents.isDestroyed() ? undefined : deps.viewOf(contents);
    const refusal = senderRefusal(callEvent, view, 'not a live viewer view');
    if (refusal !== undefined || !view) {
      refused(contents, what, refusal ?? 'not a live viewer view');
      return undefined;
    }
    return { contents, view };
  };

  deps.ipcMain.on(VIEWER_REPORT_CHANNEL, (event, raw: unknown) => {
    const sender = senderView(event, 'a report');
    if (!sender) return;
    const { contents, view } = sender;
    const report = view.format === 'pdf' ? parsePdfReport(raw) : parseViewerReport(raw);
    if (!report) {
      refused(contents, 'a report', `a ${view.format} report that does not parse`);
      return;
    }
    let bucket = buckets.get(contents);
    if (!bucket) {
      bucket = new ViewerRateBucket(now(), MAIN_VIEWER_REPORT_HEADROOM);
      buckets.set(contents, bucket);
    }
    if (!bucket.take(now())) {
      refused(contents, 'a report', 'past its report rate');
      if ('format' in report) deps.reportForm(view, report.form, report.printPermission);
      return;
    }
    deps.report(view, report);
  });

  deps.ipcMain.on(VIEWER_LINK_CHANNEL, (event, raw: unknown) => {
    const sender = senderView(event, 'a link');
    if (!sender) return;
    const { contents, view } = sender;
    if (view.format !== 'pdf') {
      refused(contents, 'a link', `a ${view.format} view opens no link`);
      return;
    }
    // any call spends the grant, so one click opens at most one question
    const granted = view.grant.take() === true;
    const url = parseViewerLink(raw);
    if (url === undefined) {
      refused(contents, 'a link', 'a link that is no string within its bound');
      return;
    }
    if (!granted) {
      refused(contents, 'a link', `${named(schemeOf(url))} with no click or key main saw in the view`);
      return;
    }
    if (asking.has(contents)) {
      refused(contents, 'a link', 'a link while its last one is still asked about');
      return;
    }
    const scheme = schemeOf(url);
    const web = scheme === 'http:' || scheme === 'https:';
    const href = web ? webUrlHref(url) : scheme === 'mailto:' ? safeMailHref(url) : undefined;
    if (href === undefined || href.length > MAX_VIEWER_LINK_CHARS) {
      deps.log(`[file-viewer] not opening ${named(scheme)} from a PDF: ${web || scheme === 'mailto:' ? 'it does not parse, or is too long to show whole' : 'only http, https and mailto open'}`);
      return;
    }
    asking.add(contents);
    void (async () => {
      try {
        if (!(await deps.confirmLink(view, href))) return;
        const opened = await (web ? deps.openExternal(href) : deps.openMail(href));
        if (!opened) deps.log(`[file-viewer] ${named(scheme)} from a PDF did not open`);
      } finally {
        asking.delete(contents);
      }
    })().catch((err: unknown) => deps.log(`[file-viewer] asking to open ${named(scheme)} failed: ${err instanceof Error ? err.message : String(err)}`));
  });

  // A PDF view's sender, else undefined, logged.
  const copySender = (event: unknown): { readonly contents: WebContents; readonly view: ViewerBridgeView } | undefined => {
    const sender = senderView(event, 'a copy');
    if (sender && sender.view.format !== 'pdf') {
      refused(sender.contents, 'a copy', `a ${sender.view.format} view makes no copy`);
      return undefined;
    }
    return sender;
  };
  // A broken rule ends the copy it names only when that copy is pending on the view; an id never issued there ends nothing.
  const refuseCopy = (contents: WebContents, view: ViewerBridgeView, requestId: unknown, why: ViewerCopyRefusal): ViewerCopyAnswer => {
    refused(contents, 'a copy', `a copy's bytes that break a rule (${why})`);
    const purpose = view.copies.purpose(requestId);
    if (purpose !== undefined) {
      view.copies.end(requestId as string);
      deps.copyStopped(view, requestId as string, why, purpose);
    }
    return REFUSED;
  };

  // Answered, never thrown: Electron logs every throwing handler, and a Cancel while a chunk is on its way is routine.
  deps.ipcMain.handle(VIEWER_COPY_CHUNK_CHANNEL, async (event, requestId: unknown, index: unknown, bytes: unknown): Promise<ViewerCopyAnswer> => {
    const sender = copySender(event);
    if (!sender) return REFUSED;
    const { contents, view } = sender;
    const purpose = view.copies.purpose(requestId);
    const refusal = view.copies.chunk(requestId, index, bytes);
    if (refusal !== undefined || purpose === undefined) return refuseCopy(contents, view, requestId, refusal ?? 'not-issued');
    const id = requestId as string;
    try {
      await deps.copyChunk(view, id, bytes as Uint8Array, purpose);
    } catch (err) {
      view.copies.end(id);
      // the page learns only that the copy ended, never a path or a disk error
      deps.log(`[file-viewer] a copy's chunk was not written: ${err instanceof Error ? err.message : String(err)}`);
      return ENDED;
    }
    view.copies.written(id);
    return TAKEN;
  });

  deps.ipcMain.handle(VIEWER_COPY_END_CHANNEL, async (event, requestId: unknown, chunks: unknown): Promise<ViewerCopyAnswer> => {
    const sender = copySender(event);
    if (!sender) return REFUSED;
    const { contents, view } = sender;
    const purpose = view.copies.purpose(requestId);
    const refusal = view.copies.finish(requestId, chunks);
    if (refusal !== undefined || purpose === undefined) return refuseCopy(contents, view, requestId, refusal ?? 'not-issued');
    try {
      await deps.copyEnd(view, requestId as string, purpose);
    } catch (err) {
      deps.log(`[file-viewer] a copy was not put in place: ${err instanceof Error ? err.message : String(err)}`);
      return ENDED;
    }
    return TAKEN;
  });

  deps.ipcMain.on(VIEWER_COPY_FAILED_CHANNEL, (event, requestId: unknown, reason: unknown) => {
    const sender = copySender(event);
    if (!sender) return;
    const { contents, view } = sender;
    const purpose = view.copies.purpose(requestId);
    if (purpose === undefined) {
      refused(contents, 'a copy', 'a failure for no copy pending on the view');
      return;
    }
    const failure = parsePdfCopyFailure(reason);
    if (failure === undefined) refused(contents, 'a copy', 'a failure with a reason the viewer does not take');
    view.copies.end(requestId as string);
    deps.copyStopped(view, requestId as string, failure ?? 'save-failed', purpose);
  });
}
