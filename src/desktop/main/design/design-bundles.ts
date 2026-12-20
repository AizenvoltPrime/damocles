// Design export as main runs it for a user's click (docs/design-mode.md "Export and import"): main names a chat and a design id,
// the chat's core resolves and checks both, and a local file is written only at the path a Save dialog answered.
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { Disposable } from '../../../platform/disposable';
import type { LocalizedText } from '../../../shared/localized-text';
import { DESIGN_BUNDLE_EXTENSION, MAX_BUNDLE_BYTES, MAX_DESIGN_BUNDLE_TITLE_CHARS, MAX_EXPORT_PAGE_PDF_BYTES, MAX_EXPORT_PNG_BYTES, MAX_MERGED_PDF_BYTES, MAX_PNG_ZIP_BYTES, type ArtifactExportStart, type DesignPagesProgress, type DesignVersionList, type DesignVersionScreen } from '../../../shared/types/bundles';
import { slugify } from '../../../shared/utils';
import { boundedVisible, visibleText } from '../../../shared/visible-text';
import { MAX_OVERLAY_LABEL_LENGTH, MAX_OVERLAY_TEXT_LENGTH, MAX_REMOTE_PATH_LENGTH, type DesignExportStart, type DesignExportState } from '../../preload/overlay-channels';
import type { ArtifactTransfer, ExportWire } from '../artifacts/artifact-transfer';
import { offerServerUpdate, type BundleChat } from '../artifacts/artifact-bundles';
import { designExportRequest, type DesignExportRequest } from '../artifacts/bundle-overlays';
import { CHAT_NOT_LOADED } from '../../core-protocol/messages';
import { MAX_EXPORT_HEIGHT } from '../../../shared/design-render';
import { designSizeClass } from '../../../shared/design-export';
import { exportPagesToFile, exportUnitName, PageExportLimit, type PageExportParams, type PageImage, type PagePdf, type PageUnit } from './design-page-export';
import type { PdfMerge } from './pdf-merge';
import { SaveFileError, SessionFileRefusedError } from '../platform/save-file';

export interface DesignBundlesDeps {
  readonly transfer: ArtifactTransfer;
  // the chat's core serves `bundles` and `design.bundles` now
  readonly served: (authority: string) => boolean;
  // the chat's core serves `design.exportPages` now
  readonly pagesServed: (authority: string) => boolean;
  // design.versions, design.exportStart and design.exportPages on the chat's own core, which checks the chat may open the design
  readonly versions: (chat: BundleChat, designId: string) => Promise<DesignVersionList | undefined>;
  readonly exportStart: (chat: BundleChat, designId: string, version: number, includeReferences: boolean) => Promise<ArtifactExportStart>;
  readonly exportPages: (chat: BundleChat, params: PageExportParams, signal: AbortSignal) => Promise<ArtifactExportStart>;
  readonly onPagesProgress: (chat: BundleChat, listener: (progress: DesignPagesProgress) => void) => Disposable;
  readonly exportWire: (chat: BundleChat) => ExportWire;
  // a page the chat's core built, rendered in the design renderer at `width` CSS px, queued as that core's runs are
  readonly renderPng: (chat: BundleChat, html: Uint8Array, width: number, signal: AbortSignal) => Promise<PageImage>;
  // the same page printed on one page `width` CSS px wide, queued the same way
  readonly renderPdf: (chat: BundleChat, html: Uint8Array, width: number, signal: AbortSignal) => Promise<PagePdf>;
  // a PDF export's merge on a worker of its own, which an abort of the signal terminates
  readonly mergePdf: (signal: AbortSignal) => PdfMerge;
  // shows the export dialog until it closes, which an aborted signal makes it do; rejects when it cannot be shown
  readonly showDialog: (request: DesignExportRequest, signal: AbortSignal) => Promise<void>;
  // the open dialog's running export
  readonly pushState: (state: DesignExportState) => void;
  readonly pickSavePath: (defaultName: string, filter: { readonly name: string; readonly extension: string }) => Promise<string | undefined>;
  // a toast; resolves the action chosen, if any
  readonly notify: (severity: 'info' | 'error', message: string, actions?: readonly string[]) => Promise<string | undefined>;
  // the chat's remote host as this computer names it; undefined for this computer
  readonly hostName: (authority: string) => string | undefined;
  // the host's server update an outdated server's toast offers
  readonly updateServer: (authority: string) => Promise<void>;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  // the app's language, for the numbers a toast shows and a PDF's language
  readonly language: () => string;
  readonly render: (text: LocalizedText) => string;
  readonly log: (line: string) => void;
}

// An open export dialog: what main holds of it, which the dialog only names by requestId.
interface OpenExport {
  readonly chat: BundleChat;
  readonly designId: string;
  readonly title: string;
  readonly list: DesignVersionList;
  readonly request: DesignExportRequest;
  // aborted, the dialog closes
  readonly close: AbortController;
  // from Go until its export ends, so a second Go never runs beside it
  busy: boolean;
  // the running export's build, transfer and write
  running?: AbortController | undefined;
}

// each state as main builds it, before the dialog's requestId is added
type StateWithoutId = { [P in DesignExportState['phase']]: Omit<Extract<DesignExportState, { readonly phase: P }>, 'requestId'> }[DesignExportState['phase']];

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
// a file name part from a screen's file name, which another host's file system may allow characters this one does not
const fileNamePart = (text: string): string => visibleText(text).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');

export class DesignBundles {
  private readonly deps: DesignBundlesDeps;
  private readonly open = new Map<string, OpenExport>();

  constructor(deps: DesignBundlesDeps) {
    this.deps = deps;
  }

  /** Export design…: the export dialog, which runs each export it starts until it closes. */
  async exportDesign(chat: BundleChat, designId: string): Promise<void> {
    const { t } = this.deps;
    let title = designId;
    try {
      if (!this.deps.served(chat.authority)) return this.unserved(chat.authority, title);
      const list = await this.deps.versions(chat, designId);
      if (!list) return this.failed(title, t('The chat cannot open this design.'));
      title = visibleText(list.title).slice(0, MAX_DESIGN_BUNDLE_TITLE_CHARS) || designId;
      if (!list.versions.some((choice) => 'size' in choice)) {
        const latest = list.versions.at(-1);
        return this.failed(title, latest && 'unavailable' in latest ? this.deps.render(latest.unavailable) : t('This design has no finished version yet.'));
      }
      const pageFormats: DesignExportRequest['pageFormats'] = this.deps.pagesServed(chat.authority) ? { available: true } : { available: false, host: this.deps.hostName(chat.authority) ?? '' };
      const request = designExportRequest(list, this.deps.render, randomUUID(), pageFormats);
      if (!request) {
        this.deps.log(`[bundles] the design export dialog of ${designId} could not be shown: its request is outside the overlay bounds`);
        return void this.deps.notify('error', t('The export dialog could not be shown. Try again.'));
      }
      const open: OpenExport = { chat, designId, title, list, request, close: new AbortController(), busy: false };
      this.open.set(request.requestId, open);
      try {
        await this.deps.showDialog(request, open.close.signal);
      } finally {
        // a dialog that closed while its export ran ends that export
        open.running?.abort();
        this.open.delete(request.requestId);
      }
    } catch (err) {
      this.deps.log(`[bundles] exporting design ${designId} failed: ${errorText(err)}`);
      this.failed(title, err instanceof Error && err.message === CHAT_NOT_LOADED ? t('The chat is not loaded.') : t('The design could not be exported.'));
    }
  }

  /**
   * Go in the open dialog of `start.requestId`: the Save dialog first, so core holds nothing while the user picks a place, then the
   * export runs while the dialog follows it. 'cancelled' when the Save dialog was dismissed.
   */
  async start(start: DesignExportStart): Promise<'started' | 'cancelled'> {
    const open = this.open.get(start.requestId);
    if (!open) throw new Error('The design export dialog is not open');
    if (open.busy) throw new Error('The design export dialog already runs an export');
    open.busy = true;
    let filePath: string | undefined;
    try {
      filePath = await this.deps.pickSavePath(this.fileName(open, start), this.filterOf(open, start));
    } finally {
      if (filePath === undefined) open.busy = false;
    }
    if (filePath === undefined) return 'cancelled';
    // the dialog closed while the Save dialog was up (a Cancel, or its overlay crashed or reloaded), and nothing follows an export now
    if (this.open.get(start.requestId) !== open) {
      open.busy = false;
      return 'cancelled';
    }
    const running = new AbortController();
    open.running = running;
    void this.run(open, start, filePath, running.signal).finally(() => {
      open.busy = false;
      open.running = undefined;
    });
    return 'started';
  }

  /** Cancel in the open dialog of `requestId`: ends its export, whichever step it is in, and closes the dialog. */
  cancel(requestId: string): void {
    const open = this.open.get(requestId);
    open?.running?.abort();
    open?.close.abort();
  }

  // the ticked screens as the version's screens table has them, in the order ticked
  private pagesOf(open: OpenExport, start: Exclude<DesignExportStart, { format: 'bundle' }>): DesignVersionScreen[] {
    return start.screens.map((id) => open.list.screens!.find((entry) => entry.id === id)!);
  }

  // one page with no state pages, or one image, saves as that file itself; a PDF is one file however many pages it holds
  private onePage(open: OpenExport, start: Exclude<DesignExportStart, { format: 'bundle' | 'pdf' }>): boolean {
    const one = start.screens.length === 1 && (!start.includeStates || this.pagesOf(open, start)[0]!.states.length === 0);
    return one && (start.format === 'html' || start.sizes.length === 1);
  }

  private fileName(open: OpenExport, start: DesignExportStart): string {
    const stem = `${slugify(open.title) || 'design'}-v${start.version}`;
    if (start.format === 'bundle') return `${stem}${DESIGN_BUNDLE_EXTENSION}`;
    if (start.format === 'pdf') return `${stem}.pdf`;
    if (!this.onePage(open, start)) return `${stem}-${start.format}.zip`;
    const screen = this.pagesOf(open, start)[0]!;
    const part = fileNamePart(screen.stem) || 'page';
    return start.format === 'html' ? `${stem}-${part}.html` : `${stem}-${exportUnitName({ stem: part, title: screen.title, width: start.sizes[0]! })}`;
  }

  private filterOf(open: OpenExport, start: DesignExportStart): { readonly name: string; readonly extension: string } {
    const { t } = this.deps;
    if (start.format === 'bundle') return { name: t('Damocles design bundle'), extension: DESIGN_BUNDLE_EXTENSION.slice(1) };
    if (start.format === 'pdf') return { name: t('PDF document'), extension: 'pdf' };
    if (!this.onePage(open, start)) return { name: t('ZIP archive'), extension: 'zip' };
    return start.format === 'html' ? { name: t('HTML page'), extension: 'html' } : { name: t('PNG image'), extension: 'png' };
  }

  // a size as the dialog names it: its device class and width
  private sizeName(width: number): string {
    const { t } = this.deps;
    const kind = designSizeClass(width);
    return kind === 'phone' ? t('Phone {0}', width) : kind === 'tablet' ? t('Tablet {0}', width) : t('Desktop {0}', width);
  }

  // the screen's title and state are core's
  private pageLabel(unit: PageUnit): string {
    return visibleText(unit.state === undefined ? unit.title : `${unit.title} (${unit.state})`);
  }

  private savedText(open: OpenExport, version: number, filePath: string, cut: readonly PageUnit[]): string {
    const { t } = this.deps;
    const file = path.basename(filePath);
    if (cut.length === 0) return t('Exported {0} v{1} to {2}', open.title, version, file);
    const height = new Intl.NumberFormat(this.deps.language()).format(MAX_EXPORT_HEIGHT);
    const pages = cut.map((unit) => `${this.pageLabel(unit)} (${this.sizeName(unit.width)})`).join(', ');
    return cut.length === 1
      ? t('Exported {0} v{1} to {2}. 1 page was cut at {3} px: {4}.', open.title, version, file, height, pages)
      : t('Exported {0} v{1} to {2}. {3} pages were cut at {4} px: {5}.', open.title, version, file, cut.length, height, pages);
  }

  private limitText(limit: PageExportLimit['limit']): string {
    const { t } = this.deps;
    switch (limit) {
      case 'png': return t('An image is larger than {0} MB, the most one PNG of an export holds.', MAX_EXPORT_PNG_BYTES / 1024 / 1024);
      case 'zip': return t('The images would make a zip larger than {0} GB, the most a PNG export holds.', MAX_PNG_ZIP_BYTES / 1024 / 1024 / 1024);
      case 'pdfPage': return t('A page is larger than {0} MB, the most one page of a PDF export holds.', MAX_EXPORT_PAGE_PDF_BYTES / 1024 / 1024);
      case 'pdf': return t('The pages would make a PDF larger than {0} MB, the most a PDF export holds.', MAX_MERGED_PDF_BYTES / 1024 / 1024);
    }
  }

  // a unit's page, state and size, as its rendering line and its PDF bookmark name it; the screen's title is core's
  private unitLabel(unit: PageUnit): string {
    return boundedVisible(`${this.pageLabel(unit)} · ${this.sizeName(unit.width)}`, MAX_OVERLAY_LABEL_LENGTH);
  }

  private push(open: OpenExport, state: StateWithoutId): void {
    this.deps.pushState({ ...state, requestId: open.request.requestId });
  }

  // The export after Go: built on the chat's core, then saved through a temp file; the dialog closes on success and shows why on failure.
  private async run(open: OpenExport, start: DesignExportStart, filePath: string, signal: AbortSignal): Promise<void> {
    const { t } = this.deps;
    const file = boundedVisible(filePath, MAX_REMOTE_PATH_LENGTH);
    const offered = open.request.versions.find((choice) => choice.version === start.version);
    const screens = offered && !('unavailable' in offered) ? offered.pages?.screens.length : undefined;
    // the phase the dialog shows, for the log; a failure's text comes from its error, since the work overlaps the phases
    const shown: { phase: 'building' | 'rendering' | 'saving' } = { phase: 'building' };
    const saving = (): void => {
      shown.phase = 'saving';
      this.push(open, { phase: 'saving', file });
    };
    let cut: readonly PageUnit[] = [];
    try {
      if (start.format === 'bundle') {
        this.push(open, { phase: 'building', file, ...(screens !== undefined ? { built: 0, total: screens } : {}) });
        const made = await this.deps.exportStart(open.chat, open.designId, start.version, start.includeReferences);
        if (made === undefined) return this.refused(open, t('The chat cannot open this design.'));
        if ('refused' in made) return this.refused(open, this.deps.render(made.refused));
        if (screens !== undefined) this.push(open, { phase: 'building', file, built: screens, total: screens });
        saving();
        await this.deps.transfer.saveExport(made, MAX_BUNDLE_BYTES, this.deps.exportWire(open.chat), filePath, signal);
      } else {
        const total = start.screens.reduce((sum, id) => sum + 1 + (start.includeStates ? open.request.screens.find((screen) => screen.id === id)!.states.length : 0), 0);
        this.push(open, { phase: 'building', file, built: 0, total });
        const common = {
          designId: open.designId, version: start.version, screens: start.screens, includeStates: start.includeStates, file: filePath,
          building: (built: number, of: number, page: string) => this.push(open, { phase: 'building', file, built, total: of, ...(page !== '' ? { page: boundedVisible(page, MAX_OVERLAY_LABEL_LENGTH) } : {}) }),
          saving,
        };
        const rendered = start.format === 'html' ? undefined : {
          pages: this.pagesOf(open, start), sizes: start.sizes,
          rendering: (done: number, of: number, unit: PageUnit | undefined) => {
            shown.phase = 'rendering';
            const page = unit && this.unitLabel(unit);
            this.push(open, { phase: 'rendering', file, rendered: done, total: of, ...(page ? { page } : {}) });
          },
        };
        const made = await exportPagesToFile({
          transfer: this.deps.transfer,
          exportPages: (params, pagesSignal) => this.deps.exportPages(open.chat, params, pagesSignal),
          onProgress: (listener) => this.deps.onPagesProgress(open.chat, listener),
          wire: this.deps.exportWire(open.chat),
          renderPng: (html, width, renderSignal) => this.deps.renderPng(open.chat, html, width, renderSignal),
          renderPdf: (html, width, renderSignal) => this.deps.renderPdf(open.chat, html, width, renderSignal),
          mergePdf: (mergeSignal) => this.deps.mergePdf(mergeSignal),
        }, start.format === 'html'
          ? { ...common, format: 'html', onePage: this.onePage(open, start) }
          : start.format === 'png'
            ? { ...common, ...rendered!, format: 'png' }
            : { ...common, ...rendered!, format: 'pdf', title: `${open.title} v${start.version}`, language: this.deps.language(), bookmark: (unit) => this.unitLabel(unit) }, signal);
        if (made === undefined) return this.refused(open, t('The chat cannot open this design.'));
        if ('refused' in made) return this.refused(open, this.deps.render(made.refused));
        cut = made.cut;
      }
      open.close.abort();
      void this.deps.notify('info', this.savedText(open, start.version, filePath, cut));
    } catch (err) {
      if (signal.aborted) {
        this.deps.log(`[bundles] the export of design ${open.designId} was cancelled while its dialog showed ${shown.phase}`);
        return;
      }
      this.deps.log(`[bundles] exporting design ${open.designId} failed while its dialog showed ${shown.phase}: ${errorText(err)}`);
      if (err instanceof PageExportLimit) return this.refused(open, this.limitText(err.limit));
      this.refused(open, err instanceof SessionFileRefusedError ? t('It is a Damocles chat file, which only the Damocles engine that owns it saves.') : err instanceof SaveFileError ? t('The file could not be written.') : err instanceof Error && err.message === CHAT_NOT_LOADED ? t('The chat is not loaded.') : t('The design could not be exported.'));
    }
  }

  private refused(open: OpenExport, reason: string): void {
    this.push(open, { phase: 'failed', reason: boundedVisible(reason, MAX_OVERLAY_TEXT_LENGTH) });
  }

  // A remote core without the bundle features is an outdated server: the toast names its host and offers the update.
  private unserved(authority: string, subject: string): void {
    const { t } = this.deps;
    const host = this.deps.hostName(authority);
    if (host === undefined) return this.failed(subject, t('The chat is not loaded.'));
    offerServerUpdate(this.deps, authority, t('Could not export {0}: {1}', subject, t('Update the Damocles server on {0} to import and export designs.', host)));
  }

  private failed(subject: string, reason: string): void {
    void this.deps.notify('error', this.deps.t('Could not export {0}: {1}', subject, reason));
  }
}
