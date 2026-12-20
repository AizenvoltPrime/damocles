// Print a PDF tab (docs/invariants.md "Desktop host", file viewers): one print at a time per tab. The tab's view builds a
// clean print copy and sends it as a print request's chunks, which the bridge checked; main passes each chunk on to a print
// host process as it arrives, never parsing it, holding more than the chunk being written or writing it to disk. The host
// opens the system print dialog, so its modal loop never runs in main.
import { randomUUID } from 'node:crypto';
import type { PdfCopyFailure, ViewerCopyRefusal } from '../../../shared/file-viewer-api';
import type { PdfPrintBand } from '../../preload/shell-channels';
import { PRINT_HOST_LIFETIME_MS, type PrintHostToMain } from '../print/print-host-protocol';
import type { PrintHostChild } from '../print/print-host-start';

export interface PdfPrintsDeps {
  // the tab's PDF; undefined once the tab or its document is gone
  readonly source: (tabId: string) => { readonly name: string; readonly sizeBytes: number; readonly host?: string } | undefined;
  // issues requestId as a print request on the tab's live view and sends it the print command; false with no live view
  readonly requestFromView: (tabId: string, requestId: string) => boolean;
  // ends requestId on the tab's view, which stops building
  readonly cancelInView: (tabId: string, requestId: string) => void;
  // the file's bytes the tab's view has loaded
  readonly loadedBytes: (tabId: string) => number;
  // the tab's PDF can be read: its host is connected, or its view reads a kept original
  readonly reads: (tabId: string) => boolean;
  // whether the file the view reads is the one it opened: current, or kept by main as its original, else changed or deleted
  readonly fileState: (tabId: string) => 'current' | 'changed' | 'deleted';
  readonly startHost: () => Promise<PrintHostChild>;
  // the e2e hooks' host writes the copy at its load and opens no dialog
  readonly printsTo: () => boolean;
  // a danger toast
  readonly error: (message: string) => void;
  // a tab's band changed
  readonly changed: () => void;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  readonly log: (line: string) => void;
}

// running: the tab's print was under way, and its dialog, when open, was asked forward
export type PdfPrintOutcome = 'printed' | 'cancelled' | 'failed' | 'running';

// Why a print stopped short; each but cancelled names its toast's reason.
type StopReason =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'offline' }
  | { readonly kind: 'file'; readonly state: 'changed' | 'deleted' }
  | { readonly kind: 'view'; readonly why: ViewerCopyRefusal | PdfCopyFailure }
  | { readonly kind: 'viewGone' }
  | { readonly kind: 'hostEnded'; readonly description: string }
  | { readonly kind: 'noPrinter' }
  | { readonly kind: 'dialogFailed'; readonly reason: string }
  | { readonly kind: 'ceiling' };

// The PDF a toast names, and its remote host's name; undefined for this computer's file.
interface Subject {
  readonly name: string;
  readonly hostName: string | undefined;
}

interface Print extends Subject {
  readonly tabId: string;
  readonly sizeBytes: number;
  // the view's request while it builds and sends the copy; undefined once the copy ended or the print stopped
  requestId: string | undefined;
  phase: PdfPrintBand['phase'];
  pagesDone: number;
  pagesTotal: number;
  host: Promise<PrintHostChild>;
  // from the copy's end: the dialog's time, never the view's build
  ceiling: ReturnType<typeof setTimeout> | undefined;
  readonly finish: (outcome: Exclude<PdfPrintOutcome, 'running'>) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class PdfPrints {
  private readonly deps: PdfPrintsDeps;
  private readonly prints = new Map<string, Print>();

  constructor(deps: PdfPrintsDeps) {
    this.deps = deps;
  }

  /** The tab's band while its print runs. */
  band(tabId: string): PdfPrintBand | undefined {
    const print = this.prints.get(tabId);
    if (!print) return undefined;
    if (print.phase === 'loading') return { phase: 'loading', bytesDone: Math.min(this.deps.loadedBytes(tabId), print.sizeBytes), bytesTotal: print.sizeBytes };
    if (print.phase === 'preparing') return { phase: 'preparing', pagesDone: print.pagesDone, pagesTotal: print.pagesTotal };
    return { phase: 'opening' };
  }

  running(tabId: string): boolean {
    return this.prints.has(tabId);
  }

  /**
   * Prints the tab's PDF; resolves once the print dialog closed or the print failed, after its toast showed. While the tab's
   * print runs it starts nothing, asks an open dialog forward and resolves at once.
   */
  print(tabId: string): Promise<PdfPrintOutcome> {
    const running = this.prints.get(tabId);
    if (running) {
      if (running.phase === 'opening') void running.host.then((host) => host.bringForward()).catch((err: unknown) => this.deps.log(`[print] asking the print dialog forward failed: ${errorText(err)}`));
      return Promise.resolve('running');
    }
    const source = this.deps.source(tabId);
    if (!source) return Promise.reject(new Error('The tab shows no PDF to print'));
    const subject: Subject = { name: source.name, hostName: source.host };
    // the view could never load the rest of a file that changed or went, nor of one whose host is away, and would wait on it
    // until Cancel
    const file = this.deps.fileState(tabId);
    const loadedAll = this.deps.loadedBytes(tabId) >= source.sizeBytes;
    const refusal: Extract<StopReason, { kind: 'file' | 'offline' }> | undefined = loadedAll ? undefined : file !== 'current' ? { kind: 'file', state: file } : !this.deps.reads(tabId) ? { kind: 'offline' } : undefined;
    if (refusal !== undefined) {
      this.deps.log(`[print] a print of a PDF was refused: ${refusal.kind === 'file' ? `its file ${refusal.state === 'changed' ? 'changed' : 'went'}` : 'its host was away'} before the view loaded all of it`);
      this.deps.error(this.deps.t('Couldn\'t print {0}. {1}', source.name, this.reasonText(subject, refusal)));
      return Promise.resolve('failed');
    }
    const requestId = randomUUID();
    if (!this.deps.requestFromView(tabId, requestId)) {
      this.deps.log('[print] a print of a PDF failed: viewGone');
      this.deps.error(this.deps.t('Couldn\'t print {0}. {1}', source.name, this.reasonText(subject, { kind: 'viewGone' })));
      return Promise.resolve('failed');
    }
    return new Promise<PdfPrintOutcome>((resolve) => {
      const host = this.deps.startHost();
      const print: Print = {
        tabId,
        name: source.name,
        sizeBytes: source.sizeBytes,
        hostName: source.host,
        requestId,
        phase: 'loading',
        pagesDone: 0,
        pagesTotal: 0,
        host,
        ceiling: undefined,
        finish: (outcome) => {
          clearTimeout(print.ceiling);
          void host.then((child) => child.stopDialogWatch(), () => undefined);
          if (this.prints.get(tabId) === print) this.prints.delete(tabId);
          this.deps.changed();
          resolve(outcome);
        },
      };
      this.prints.set(tabId, print);
      this.deps.changed();
      host.then((child) => {
        child.onMessage((message) => this.hostSaid(print, message));
        void child.exited.then((description) => this.stop(print, { kind: 'hostEnded', description }));
      }, (err: unknown) => {
        this.deps.log(`[print] the print host could not start: ${errorText(err)}`);
        this.stop(print, { kind: 'hostEnded', description: 'it could not start' });
      });
    });
  }

  /** The band's Cancel: the view stops building, and the host dies, which closes its dialog. */
  cancel(tabId: string): void {
    const print = this.prints.get(tabId);
    if (print) this.stop(print, { kind: 'cancelled' });
  }

  /** The tab closed: its print stops with no toast. */
  tabClosed(tabId: string): void {
    this.cancel(tabId);
  }

  /** The window closed or the app quits: every print stops with no toast, and every host dies. */
  stopAll(): void {
    for (const print of [...this.prints.values()]) this.stop(print, { kind: 'cancelled' });
  }

  /** The tab's view went: a print whose copy it was still building fails; one already with the host goes on. */
  viewGone(tabId: string): void {
    const print = this.prints.get(tabId);
    if (print?.requestId !== undefined) {
      print.requestId = undefined;
      this.stop(print, { kind: 'viewGone' });
    }
  }

  /** A host went away: a print whose view still loads the file from it fails. */
  connectionsChanged(): void {
    for (const print of [...this.prints.values()]) if (print.phase === 'loading' && !this.deps.reads(print.tabId)) this.stop(print, { kind: 'offline' });
  }

  /** The tab's file changed on disk or went: a print whose view still loads the rest of it fails, since that never comes. */
  documentChanged(tabId: string): void {
    const print = this.prints.get(tabId);
    const file = this.deps.fileState(tabId);
    if (print?.phase === 'loading' && file !== 'current' && this.deps.loadedBytes(tabId) < print.sizeBytes) this.stop(print, { kind: 'file', state: file });
  }

  /** The tab's view loaded more of the file. */
  loaded(tabId: string): void {
    if (this.prints.get(tabId)?.phase === 'loading') this.deps.changed();
  }

  /** The view's report of the pages it embedded in the print copy so far. */
  pages(tabId: string, done: number, total: number): void {
    const print = this.prints.get(tabId);
    if (!print || print.requestId === undefined) return;
    print.phase = 'preparing';
    print.pagesDone = done;
    print.pagesTotal = total;
    this.deps.changed();
  }

  /** A chunk the bridge took for the tab's print request: on to the host; resolves once the host's channel took it. */
  async chunk(tabId: string, requestId: string, bytes: Uint8Array): Promise<void> {
    const print = this.pending(tabId, requestId);
    const host = await print.host;
    this.pending(tabId, requestId);
    await host.send({ t: 'chunk', bytes });
  }

  /** The end the bridge took: the host has the whole copy and opens the dialog; the band says so until the dialog closed. */
  async end(tabId: string, requestId: string): Promise<void> {
    const print = this.pending(tabId, requestId);
    const host = await print.host;
    this.pending(tabId, requestId);
    print.requestId = undefined;
    print.phase = 'opening';
    print.ceiling = setTimeout(() => this.stop(print, { kind: 'ceiling' }), PRINT_HOST_LIFETIME_MS);
    this.deps.changed();
    await host.send({ t: 'end' });
  }

  /** The bridge refused the view's bytes, or the view failed to build them. */
  stopped(tabId: string, requestId: string, why: ViewerCopyRefusal | PdfCopyFailure): void {
    const print = this.prints.get(tabId);
    if (!print || print.requestId !== requestId) return;
    print.requestId = undefined;
    this.stop(print, { kind: 'view', why });
  }

  dispose(): void {
    this.stopAll();
  }

  private pending(tabId: string, requestId: string): Print {
    const print = this.prints.get(tabId);
    if (!print || print.requestId !== requestId) throw new Error('No print of this tab is waiting for these bytes');
    return print;
  }

  private hostSaid(print: Print, message: PrintHostToMain): void {
    if (this.prints.get(print.tabId) !== print) return;
    // the host loads the copy and answers only once it has all of it
    if (print.phase !== 'opening') {
      this.stop(print, { kind: 'hostEnded', description: `it sent ${message.t === 'loaded' ? 'a load' : 'an end'} before it had the whole copy` });
      return;
    }
    if (message.t === 'loaded') {
      if (!this.deps.printsTo()) {
        this.deps.log('[print] the print host loaded the copy and opens the print dialog');
        void print.host.then((host) => host.watchDialog());
        return;
      }
      this.deps.log('[print] the print host loaded the copy and wrote it for the e2e hooks');
      void print.host.then((host) => host.kill());
      print.finish('printed');
      return;
    }
    if (message.outcome === 'printed' || message.outcome === 'cancelled') {
      this.deps.log(`[print] the print dialog closed: ${message.outcome}`);
      print.finish(message.outcome);
      return;
    }
    this.deps.log(`[print] the print dialog failed: ${message.reason}`);
    this.stop(print, message.outcome === 'no-printer' ? { kind: 'noPrinter' } : { kind: 'dialogFailed', reason: message.reason });
  }

  // The first stop wins: the view's request ends, the host dies, and every stop but a cancel shows its toast.
  private stop(print: Print, reason: StopReason): void {
    if (this.prints.get(print.tabId) !== print) return;
    if (print.requestId !== undefined) {
      this.deps.cancelInView(print.tabId, print.requestId);
      print.requestId = undefined;
    }
    void print.host.then((host) => host.kill(), () => undefined);
    if (reason.kind === 'cancelled') {
      print.finish('cancelled');
      return;
    }
    this.deps.log(`[print] a print of a PDF failed: ${reason.kind === 'view' ? `the view (${reason.why})` : reason.kind === 'hostEnded' ? `the print host ended (${reason.description})` : reason.kind === 'file' ? `its file ${reason.state}` : reason.kind}`);
    print.finish('failed');
    this.deps.error(this.deps.t('Couldn\'t print {0}. {1}', print.name, this.reasonText(print, reason)));
  }

  private reasonText(subject: Subject, reason: Exclude<StopReason, { kind: 'cancelled' }>): string {
    const { t } = this.deps;
    switch (reason.kind) {
      case 'offline': return t('{0} went offline before the rest of {1} loaded.', subject.hostName ?? '', subject.name);
      case 'file': return reason.state === 'changed' ? t('It changed on disk before all of it loaded.') : t('It was deleted on disk before all of it loaded.');
      case 'view':
        if (reason.why === 'missing-glyph') return t('A filled field holds a character that can\'t be printed.');
        if (reason.why === 'print-forbidden') return t('This PDF doesn\'t allow printing.');
        return t('The PDF view could not prepare it for printing.');
      case 'viewGone': return t('The PDF view closed before it was ready to print.');
      case 'hostEnded': return t('The print process stopped.');
      case 'noPrinter': return t('No printer was found on this computer.');
      case 'dialogFailed': return t('The print dialog could not print it.');
      case 'ceiling': return t('The print dialog did not answer in time.');
    }
  }
}
