// pdf.js reads globalThis.pdfjsLib as web/pdf_viewer.mjs evaluates, so pdfjs-dist must be imported first.
import { AnnotationEditorType, AnnotationMode, GlobalWorkerOptions, PasswordResponses, PDFDataRangeTransport, getDocument, type PDFDocumentLoadingTask, type PDFDocumentProxy } from 'pdfjs-dist';
import { EventBus, FindState, GenericL10n, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs';
import {
  MAX_FILE_READS_IN_FLIGHT,
  MAX_VIEWER_COPY_CHUNK_BYTES,
  MAX_PDF_FIND_MATCHES,
  MAX_PDF_PAGES,
  MAX_PDF_ZOOM_PERCENT,
  MIN_PDF_ZOOM_PERCENT,
  PDF_ZOOM_STEP_PERCENTS,
  parseViewerBoot,
  type DamoclesViewerApi,
  type PdfCommand,
  type PdfFormState,
  type PdfReport,
  type PdfRotation,
  type PdfZoomMode,
  type ViewerBoot,
} from '../../shared/file-viewer-api';
import { buildCleanPrintCopy, CleanCopyFailure } from './clean-print-copy';

const FILE_URL = '/file';
/** pdf.js's files, all on the view's own origin; main serves exactly this tree. */
export const PDFJS_BASE = '/pdfjs/';
export const PDFJS_WORKER_URL = '/pdfjs/build/pdf.worker.mjs';
export const PDFJS_LOCALES_URL = '/pdfjs/locale/locale.json';
export const RANGE_CHUNK_BYTES = 262_144;
// the font the print copy draws a field in where pdf.js wrote no appearance; Unicode, unlike the PDF standard fonts
export const PRINT_FONT_URL = '/pdfjs/standard_fonts/LiberationSans-Regular.ttf';
// how often the print copy's page count is reported; the bridge's report bucket refills 10 a second
const PRINT_REPORT_MS = 250;
// pdf.js's PermissionFlag values (ISO 32000-1 table 22)
const MAY_PRINT = 4;
const MAY_PRINT_HIGH = 2048;

/** Every option the page passes to getDocument; anything else is a reviewed change to this list. */
export const DOCUMENT_OPTION_KEYS = [
  'range',
  'rangeChunkSize',
  'disableAutoFetch',
  'disableStream',
  'disableWorkerRendering',
  'enableXfa',
  'useWorkerFetch',
  'cMapUrl',
  'standardFontDataUrl',
  'wasmUrl',
  'iccUrl',
] as const;

// pdf.js's names for the fit modes (PDFViewer.currentScaleValue).
const FIT_VALUES: Readonly<Record<Exclude<PdfZoomMode, 'percent'>, string>> = { 'fit-width': 'page-width', 'fit-page': 'page-fit', actual: 'page-actual' };

function readBoot(doc: Document): Extract<ViewerBoot, { format: 'pdf' }> {
  const text = doc.getElementById('viewer-boot')?.textContent;
  if (text === undefined || text === null) throw new Error('the page has no boot record');
  const boot = parseViewerBoot(JSON.parse(text));
  if (!boot || boot.format !== 'pdf') throw new Error('the boot record is not a PDF page\'s');
  return boot;
}

/** The total length a 206 answer's Content-Range names, else undefined. */
export function contentRangeTotal(header: string | null): number | undefined {
  const match = /^bytes \d+-\d+\/(\d+)$/.exec(header ?? '');
  const total = match ? Number(match[1]) : Number.NaN;
  return Number.isSafeInteger(total) && total > 0 ? total : undefined;
}

class ReadFailure extends Error {}

async function readRange(begin: number, end: number, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(FILE_URL, { headers: { Range: `bytes=${begin}-${end - 1}` }, signal });
  if (response.status !== 206) throw new ReadFailure(`/file answered ${response.status} to a range`);
  return new Uint8Array(await response.arrayBuffer());
}

// A refused range and the count of main's read-again commands when its read started.
type ReadFailed = (error: unknown, range?: { readonly begin: number; readonly end: number; readonly round: number }) => void;

// pdf.js asks for byte ranges, every missing one at once; each is one ranged read of /file, at most MAX_FILE_READS_IN_FLIGHT at a
// time, since main answers 429 past them, and the rest wait their turn. pdf.js never asks again for a range it asked for.
class FileRangeTransport extends PDFDataRangeTransport {
  private readonly failed: ReadFailed;
  private readonly round: () => number;
  private readonly waiting: Array<{ readonly begin: number; readonly end: number }> = [];
  private readonly reading = new Set<AbortController>();
  private aborted = false;

  constructor(length: number, initial: Uint8Array, failed: ReadFailed, round: () => number) {
    super(length, initial);
    this.failed = failed;
    this.round = round;
  }

  override requestDataRange(begin: number, end: number): void {
    if (this.aborted) return;
    this.waiting.push({ begin, end });
    this.readNext();
  }

  // pdf.js calls it as its loading task is destroyed, and wants no range after it.
  override abort(): void {
    this.aborted = true;
    this.waiting.length = 0;
    for (const read of this.reading) read.abort();
  }

  private readNext(): void {
    while (this.reading.size < MAX_FILE_READS_IN_FLIGHT) {
      const next = this.waiting.shift();
      if (next === undefined) return;
      const read = new AbortController();
      this.reading.add(read);
      const range = { ...next, round: this.round() };
      readRange(range.begin, range.end, read.signal).then((bytes) => {
        if (!this.aborted) this.onDataRange(range.begin, bytes);
      }, (error: unknown) => {
        if (!this.aborted) this.failed(error, range);
      }).finally(() => {
        this.reading.delete(read);
        this.readNext();
      });
    }
  }
}

// An external link asks main through openLink, which asks the user; no click on it ever navigates the view.
class ViewerLinkService extends PDFLinkService {
  private readonly open: (url: string) => void;

  constructor(eventBus: EventBus, open: (url: string) => void) {
    super({ eventBus });
    this.open = open;
  }

  override addLinkAttributes(link: HTMLAnchorElement, url: string, newWindow?: boolean): void {
    super.addLinkAttributes(link, url, newWindow);
    link.addEventListener('click', (event) => {
      event.preventDefault();
      this.open(url);
    });
  }
}

const stepAbove = (percent: number): number | undefined => PDF_ZOOM_STEP_PERCENTS.find((step) => step > percent);
const stepBelow = (percent: number): number | undefined => [...PDF_ZOOM_STEP_PERCENTS].reverse().find((step) => step < percent);
const clampPercent = (percent: number): number => Math.min(MAX_PDF_ZOOM_PERCENT, Math.max(MIN_PDF_ZOOM_PERCENT, Math.round(percent)));

interface FindQuery {
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly entireWord: boolean;
}

/** Shows the view's PDF with pdf.js, reports its state to main and runs main's commands. */
export function startPdfPage(doc: Document, viewer: DamoclesViewerApi): void {
  const boot = readBoot(doc);
  const root = doc.getElementById('viewer');
  if (!root) throw new Error('the page has no #viewer');

  const container = doc.createElement('div');
  container.id = 'viewerContainer';
  container.tabIndex = 0;
  container.setAttribute('role', 'document');
  container.setAttribute('aria-label', boot.fileName);
  const pagesElement = doc.createElement('div');
  pagesElement.className = 'pdfViewer';
  container.append(pagesElement);
  root.replaceChildren(container);

  // GenericL10n finds pdf.js's .ftl files through this link; it loads nothing by itself.
  const locales = doc.createElement('link');
  locales.type = 'application/l10n';
  locales.href = PDFJS_LOCALES_URL;
  doc.head.append(locales);

  let report: PdfReport = { format: 'pdf', state: 'loading', page: 0, pages: 0, zoom: 'fit-width', percent: 0, rotation: 0, loadedPercent: 0, find: null, form: 'none' };
  let lastSent = '';
  function update(next: Partial<PdfReport>): void {
    report = { ...report, ...next };
    send();
  }

  // The report leaves the key out once no print copy is built, as the bridge's exact-key parser expects.
  function endPrintPages(): void {
    const { printPages: _ended, ...rest } = report;
    report = rest;
    send();
  }

  function send(): void {
    const sent = JSON.stringify(report);
    if (sent === lastSent) return;
    lastSent = sent;
    viewer.report(report);
  }

  const eventBus = new EventBus();
  const linkService = new ViewerLinkService(eventBus, (url) => viewer.openLink(url));
  const findController = new PDFFindController({ eventBus, linkService });
  const pdfViewer = new PDFViewer({
    container: container as HTMLDivElement,
    viewer: pagesElement as HTMLDivElement,
    eventBus,
    linkService,
    findController,
    l10n: new GenericL10n(doc.documentElement.lang),
    annotationMode: AnnotationMode.ENABLE_FORMS,
    annotationEditorMode: AnnotationEditorType.DISABLE,
  });
  linkService.setViewer(pdfViewer);

  const zoomMode = (): PdfZoomMode => (Object.entries(FIT_VALUES).find(([, value]) => value === pdfViewer.currentScaleValue)?.[0] as PdfZoomMode | undefined) ?? 'percent';
  const viewState = (): Partial<PdfReport> => ({
    page: pdfViewer.currentPageNumber,
    pages: Math.min(pdfViewer.pagesCount, MAX_PDF_PAGES),
    zoom: zoomMode(),
    percent: clampPercent(pdfViewer.currentScale * 100),
    rotation: pdfViewer.pagesRotation as PdfRotation,
  });

  eventBus.on('pagesinit', () => {
    pdfViewer.currentScaleValue = FIT_VALUES['fit-width'];
    update({ state: 'ready', loadedPercent: 100, ...viewState() });
    container.focus({ preventScroll: true });
  });

  // Main shows the view, at its card's size, only once it reports ready, so the pages are laid out at no size first; a fit
  // zoom fits again whenever the card's size changes, and the first size shows page 1. The border box is the card's size: a
  // classic scrollbar the fit adds or removes narrows only the content box, and fitting to that would fit again forever.
  let sized = false;
  new ResizeObserver(([entry]) => {
    const box = entry?.borderBoxSize[0];
    if (report.state !== 'ready' || box === undefined || box.inlineSize === 0 || box.blockSize === 0) return;
    const fit = zoomMode();
    if (fit !== 'percent') pdfViewer.currentScaleValue = FIT_VALUES[fit];
    if (!sized) pdfViewer.currentPageNumber = 1;
    sized = true;
  }).observe(container, { box: 'border-box' });
  for (const name of ['pagechanging', 'scalechanging', 'rotationchanging']) eventBus.on(name, () => { if (report.state === 'ready') update(viewState()); });

  let find: FindQuery | undefined;
  const showMatches = ({ matchesCount }: { matchesCount: { current: number; total: number } }): void => {
    if (find === undefined) return;
    const total = Math.min(Math.max(0, matchesCount.total), MAX_PDF_FIND_MATCHES);
    update({ find: { current: Math.min(Math.max(0, matchesCount.current), total), total } });
  };
  eventBus.on('updatefindmatchescount', showMatches);
  eventBus.on('updatefindcontrolstate', (event: { state: number; matchesCount: { current: number; total: number } }) => {
    if (event.state === FindState.NOT_FOUND) update({ find: find === undefined ? null : { current: 0, total: 0 } });
    else showMatches(event);
  });

  function runFind(command: Extract<PdfCommand, { kind: 'find' }>): void {
    if (command.query === '') {
      closeFind();
      return;
    }
    const next: FindQuery = { query: command.query, caseSensitive: command.caseSensitive, entireWord: command.entireWord };
    const again = find !== undefined && find.query === next.query && find.caseSensitive === next.caseSensitive && find.entireWord === next.entireWord;
    find = next;
    eventBus.dispatch('find', {
      source: null,
      type: again ? 'again' : '',
      query: next.query,
      caseSensitive: next.caseSensitive,
      entireWord: next.entireWord,
      highlightAll: true,
      findPrevious: command.direction === 'prev',
      matchDiacritics: false,
    });
  }

  function closeFind(): void {
    if (find === undefined && report.find === null) return;
    find = undefined;
    eventBus.dispatch('findbarclose', { source: null });
    update({ find: null });
  }

  function zoom(command: Extract<PdfCommand, { kind: 'zoom' }>): void {
    if (command.zoom === 'in' || command.zoom === 'out') {
      const step = command.zoom === 'in' ? stepAbove(report.percent) : stepBelow(report.percent);
      if (step !== undefined) pdfViewer.currentScale = step / 100;
      return;
    }
    pdfViewer.currentScaleValue = FIT_VALUES[command.zoom];
  }

  // pdf.js waits in onPassword until it gets one. The last password it got opened the document, and is kept only to unlock
  // pdf.js's saved bytes for a print copy; it lives as long as this page, which a reload or close ends.
  let answerPassword: ((password: string) => void) | undefined;
  let password: string | undefined;

  function run(command: PdfCommand): void {
    if (command.kind === 'password') {
      const answer = answerPassword;
      answerPassword = undefined;
      if (answer === undefined) return;
      password = command.password;
      // the question stands while pdf.js checks the answer, so a second wrong-password is a change the shell sees
      update({ state: 'password' });
      answer(command.password);
      return;
    }
    if (report.state !== 'ready') return;
    switch (command.kind) {
      case 'goto':
        if (command.page <= pdfViewer.pagesCount) pdfViewer.currentPageNumber = command.page;
        break;
      case 'zoom': zoom(command); break;
      case 'zoom-percent': pdfViewer.currentScale = command.percent / 100; break;
      case 'rotate': pdfViewer.pagesRotation = (pdfViewer.pagesRotation + 90) % 360; break;
      case 'find': runFind(command); break;
      case 'find-close': closeFind(); break;
    }
  }

  let pdfDocument: PDFDocumentProxy | undefined;
  // pdf.js tells only changes of its modified flag, which saveDocument() clears as it settles.
  let edited = false;
  // While saveDocument() runs: its reset says nothing, since an edit made meanwhile sets no flag and is not in the copy.
  let saving = false;
  const formState = (): PdfFormState => (edited ? 'edited' : (pdfDocument?.annotationStorage.size ?? 0) > 0 ? 'filled' : 'none');
  function watchForm(pdf: PDFDocumentProxy): void {
    // pdf.js's types declare both callbacks as null, the value they start with.
    Object.assign(pdf.annotationStorage, {
      onSetModified: (): void => {
        edited = true;
        update({ form: formState() });
      },
      onResetModified: (): void => {
        if (saving) return;
        edited = false;
        update({ form: formState() });
      },
    });
  }

  // The copy's bytes; the form stays edited when a value changed after pdf.js took the values it saves.
  async function saveDocument(pdf: PDFDocumentProxy): Promise<Uint8Array> {
    const storage = pdf.annotationStorage;
    const before = storage.serializable.hash;
    saving = true;
    let saved = false;
    try {
      const bytes = await pdf.saveDocument();
      saved = true;
      return bytes;
    } finally {
      saving = false;
      // a failed save left no copy, so every value is still unsaved
      edited = !saved || storage.serializable.hash !== before;
      update({ form: formState() });
    }
  }

  // The request main issued and has not cancelled; one at a time.
  let copying: string | undefined;

  // Each chunk waits for main to write the one before; undefined when the request was cancelled meanwhile.
  async function sendChunks(requestId: string, bytes: Uint8Array): Promise<number | undefined> {
    let index = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_VIEWER_COPY_CHUNK_BYTES) {
      if (copying !== requestId) return undefined;
      // its own buffer, so no clone on the way to main can carry the whole copy
      await viewer.copyChunk(requestId, index, bytes.slice(offset, offset + MAX_VIEWER_COPY_CHUNK_BYTES));
      index += 1;
    }
    return index;
  }

  async function buildCopy(requestId: string, pdf: PDFDocumentProxy): Promise<Uint8Array | undefined> {
    try {
      return await saveDocument(pdf);
    } catch (error) {
      // pdf.js's message can quote the file, so only its kind is logged.
      console.error(`[pdf viewer] pdf.js could not build the copy: ${error instanceof Error ? error.name : 'unknown error'}`);
      if (copying === requestId) viewer.copyFailed(requestId, 'save-failed');
      return undefined;
    }
  }

  async function sendCopy(requestId: string): Promise<void> {
    const pdf = pdfDocument;
    if (pdf === undefined || report.state !== 'ready') {
      viewer.copyFailed(requestId, 'not-open');
      return;
    }
    // The bytes live only in this callback, so nothing holds them while copyEnd waits for the rename.
    const chunks = await buildCopy(requestId, pdf).then((bytes) => (bytes === undefined ? undefined : sendChunks(requestId, bytes)));
    if (chunks === undefined || copying !== requestId) return;
    await viewer.copyEnd(requestId, chunks);
  }

  let printBuild: AbortController | undefined;

  async function readPrintFont(): Promise<Uint8Array> {
    const response = await fetch(PRINT_FONT_URL);
    if (!response.ok) throw new Error(`${PRINT_FONT_URL} answered ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  // pdf.js's saved bytes; unlike a copy's, the fields stay unsaved, since no copy the user keeps holds them
  async function savedForPrint(pdf: PDFDocumentProxy): Promise<Uint8Array> {
    saving = true;
    try {
      return await pdf.saveDocument();
    } finally {
      saving = false;
    }
  }

  async function buildPrint(requestId: string, pdf: PDFDocumentProxy): Promise<Uint8Array | undefined> {
    const build = new AbortController();
    printBuild = build;
    let reportedAt = Number.NEGATIVE_INFINITY;
    const onPage = (done: number, total: number): void => {
      const now = Date.now();
      if (done !== 1 && done !== total && now - reportedAt < PRINT_REPORT_MS) return;
      reportedAt = now;
      update({ printPages: { done: Math.min(done, MAX_PDF_PAGES), total: Math.min(total, MAX_PDF_PAGES) } });
    };
    try {
      return await buildCleanPrintCopy(await savedForPrint(pdf), { password, font: readPrintFont, onPage, signal: build.signal });
    } catch (error) {
      if (build.signal.aborted || copying !== requestId) return undefined;
      // pdf.js's and pdf-lib's messages can quote the file, so only the error's kind is logged.
      console.error(`[pdf viewer] could not build the print copy: ${error instanceof Error ? error.name : 'unknown error'}`);
      viewer.copyFailed(requestId, error instanceof CleanCopyFailure ? error.reason : 'save-failed');
      return undefined;
    } finally {
      if (printBuild === build) printBuild = undefined;
    }
  }

  async function sendPrint(requestId: string): Promise<void> {
    const pdf = pdfDocument;
    if (pdf === undefined || report.state !== 'ready') {
      viewer.copyFailed(requestId, 'not-open');
      return;
    }
    try {
      const chunks = await buildPrint(requestId, pdf).then((bytes) => (bytes === undefined ? undefined : sendChunks(requestId, bytes)));
      if (chunks === undefined || copying !== requestId) return;
      await viewer.copyEnd(requestId, chunks);
    } finally {
      endPrintPages();
    }
  }

  function startPrint(requestId: string): void {
    copying = requestId;
    // A refused chunk or end has already ended the request in main, which tells the user; the page only stops.
    sendPrint(requestId).catch((error: unknown) => {
      console.error(`[pdf viewer] main ended the print: ${error instanceof Error ? error.name : 'unknown error'}`);
    }).finally(() => {
      if (copying === requestId) copying = undefined;
    });
  }

  function startCopy(requestId: string): void {
    copying = requestId;
    // A refused chunk or end has already ended the request in main, which tells the user; the page only stops.
    sendCopy(requestId).catch((error: unknown) => {
      console.error(`[pdf viewer] main ended the copy: ${error instanceof Error ? error.name : 'unknown error'}`);
    }).finally(() => {
      if (copying === requestId) copying = undefined;
    });
  }

  viewer.onCommand((command) => {
    if (command.kind === 'pause' || command.kind === 'reload' || command.kind === 'exit-fullscreen') return;
    if (command.kind === 'copy') startCopy(command.requestId);
    else if (command.kind === 'print') startPrint(command.requestId);
    else if (command.kind === 'copy-cancel') {
      if (copying !== command.requestId) return;
      copying = undefined;
      printBuild?.abort();
    } else if (command.kind === 'read-again') readAgain();
    else run(command);
  });

  // A read main refused shows as its own state in the shell. Before the document opened the page stops waiting and reports
  // nothing more; once it opened, the document and its filled fields stay, and its refused ranges wait for main's read-again.
  let loadingTask: PDFDocumentLoadingTask | undefined;
  let transport: FileRangeTransport | undefined;
  let readFailed = false;
  const unread: Array<{ readonly begin: number; readonly end: number }> = [];
  // main's read-again commands so far; a read refused after one that followed its request is asked for again at once
  let readRound = 0;
  const onReadFailure: ReadFailed = (error, range) => {
    // A refused answer and a failed fetch say only that; any other error's message could quote the file.
    const told = error instanceof ReadFailure || error instanceof TypeError;
    const message = `[pdf viewer] ${told ? error.message : `a read of /file failed: ${error instanceof Error ? error.name : 'unknown error'}`}`;
    if (pdfDocument !== undefined && range !== undefined) {
      console.error(message);
      if (range.round === readRound) unread.push({ begin: range.begin, end: range.end });
      else transport?.requestDataRange(range.begin, range.end);
      return;
    }
    if (readFailed) return;
    readFailed = true;
    console.error(message);
    void loadingTask?.destroy();
  };

  function readAgain(): void {
    readRound += 1;
    for (const { begin, end } of unread.splice(0)) transport?.requestDataRange(begin, end);
  }

  async function open(): Promise<void> {
    const first = await fetch(FILE_URL, { headers: { Range: `bytes=0-${RANGE_CHUNK_BYTES - 1}` } });
    // An empty file has no byte to range over, and is no PDF.
    if (first.status === 416 && first.headers.get('content-range') === 'bytes */0') {
      update({ state: 'damaged' });
      return;
    }
    const total = first.status === 206 ? contentRangeTotal(first.headers.get('content-range')) : undefined;
    if (total === undefined) throw new ReadFailure(`/file answered ${first.status} to the first range`);
    const range = new FileRangeTransport(total, new Uint8Array(await first.arrayBuffer()), onReadFailure, () => readRound);
    transport = range;

    GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    loadingTask = getDocument({
      range,
      rangeChunkSize: RANGE_CHUNK_BYTES,
      disableAutoFetch: true,
      disableStream: true,
      disableWorkerRendering: true,
      enableXfa: false,
      // pdf.js fetches from its worker only for http(s) URLs unless told; ICC colour needs it
      useWorkerFetch: true,
      cMapUrl: `${PDFJS_BASE}cmaps/`,
      standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
      wasmUrl: `${PDFJS_BASE}wasm/`,
      iccUrl: `${PDFJS_BASE}iccs/`,
    });
    loadingTask.onPassword = (answer: (password: string) => void, reason: number) => {
      answerPassword = answer;
      update({ state: reason === PasswordResponses.INCORRECT_PASSWORD ? 'wrong-password' : 'password' });
    };
    loadingTask.onProgress = ({ loaded, total: length }: { loaded: number; total: number }) => {
      if (report.state === 'loading' && length > 0) update({ loadedPercent: Math.min(100, Math.floor((loaded / length) * 100)) });
    };
    let pdf;
    try {
      pdf = await loadingTask.promise;
    } catch (error) {
      if (readFailed) return;
      // pdf.js rejects a file it cannot parse; its message can quote the file, so only its kind is logged.
      console.error(`[pdf viewer] pdf.js could not open the file: ${error instanceof Error ? error.name : 'unknown error'}`);
      update({ state: 'damaged' });
      return;
    }
    pdfDocument = pdf;
    watchForm(pdf);
    reportPrintPermission(pdf).catch((error: unknown) => {
      console.error(`[pdf viewer] could not read the print permission: ${error instanceof Error ? error.name : 'unknown error'}`);
    });
    try {
      linkService.setDocument(pdf);
      pdfViewer.setDocument(pdf);
    } catch (error) {
      // pdf.js's message can quote the file, so only its kind is logged.
      console.error(`[pdf viewer] pdf.js could not show the file: ${error instanceof Error ? error.name : 'unknown error'}`);
      update({ state: 'damaged' });
    }
  }

  // Known once the document opened; a PDF with no permissions to read allows printing.
  async function reportPrintPermission(pdf: PDFDocumentProxy): Promise<void> {
    const flags = await pdf.getPermissions();
    const printPermission = flags === null ? 'allowed' : !flags.has(MAY_PRINT) ? 'forbidden' : flags.has(MAY_PRINT_HIGH) ? 'allowed' : 'low-quality';
    update({ printPermission });
  }

  viewer.report(report);
  lastSent = JSON.stringify(report);
  open().catch(onReadFailure);
}
