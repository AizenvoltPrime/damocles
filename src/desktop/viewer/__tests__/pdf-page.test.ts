// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_FILE_READS_IN_FLIGHT, MAX_VIEWER_COPY_CHUNK_BYTES, type DamoclesViewerApi, type PdfCommand, type PdfCopyFailure, type PdfReport, type ViewerCommand } from '../../../shared/file-viewer-api';

// Node has none of the built-ins pdf.js 6 calls (Map#getOrInsertComputed and others), so pdf.js is a fake that records what
// the page asks of it.
const pdfjs = vi.hoisted(() => {
  type Listener = (event: unknown) => void;
  class EventBus {
    readonly listeners = new Map<string, Listener[]>();
    readonly dispatched: Array<{ name: string; event: unknown }> = [];
    on(name: string, listener: Listener): void {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    }
    dispatch(name: string, event: unknown): void {
      this.dispatched.push({ name, event });
      for (const listener of this.listeners.get(name) ?? []) listener(event);
    }
  }
  class PDFLinkService {
    readonly eventBus: EventBus;
    readonly options: unknown;
    pdfViewer: unknown;
    constructor(options: { eventBus: EventBus }) {
      this.eventBus = options.eventBus;
      this.options = options;
    }
    setViewer(viewer: unknown): void { this.pdfViewer = viewer; }
    setDocument(): void {}
    // as pdf.js's own: the link's address and its title
    addLinkAttributes(link: HTMLAnchorElement, url: string): void {
      link.href = url;
      link.title = url;
    }
  }
  class PDFViewer {
    readonly options: Record<string, unknown>;
    currentPageNumber = 1;
    pagesCount = 0;
    currentScale = 1;
    // every value the page set, in order
    readonly scaleValues: string[] = [];
    #scaleValue = 'auto';
    get currentScaleValue(): string { return this.#scaleValue; }
    set currentScaleValue(value: string) {
      this.#scaleValue = value;
      this.scaleValues.push(value);
    }
    pagesRotation = 0;
    document: unknown;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      state.viewer = this;
    }
    setDocument(document: { numPages: number }): void {
      this.document = document;
      this.pagesCount = document.numPages;
    }
  }
  class PDFFindController {
    readonly options: unknown;
    constructor(options: unknown) { this.options = options; }
  }
  class GenericL10n {
    readonly lang: string;
    constructor(lang: string) { this.lang = lang; }
  }
  class PDFDataRangeTransport {
    readonly length: number;
    readonly initialData: Uint8Array;
    readonly ranges: Array<{ begin: number; bytes: Uint8Array }> = [];
    constructor(length: number, initialData: Uint8Array) {
      this.length = length;
      this.initialData = initialData;
    }
    onDataRange(begin: number, bytes: Uint8Array): void { this.ranges.push({ begin, bytes }); }
    requestDataRange(_begin: number, _end: number): void { throw new Error('the page must override requestDataRange'); }
  }
  interface Task {
    promise: Promise<{ numPages: number }>;
    onPassword?: (answer: (password: string) => void, reason: number) => void;
    onProgress?: (progress: { loaded: number; total: number }) => void;
    destroy: () => Promise<void>;
    resolve: (document: { numPages: number }) => void;
    reject: (error: Error) => void;
  }
  const state: { viewer?: PDFViewer | undefined; task?: Task | undefined; options?: Record<string, unknown> } = {};
  const getDocument = (options: Record<string, unknown>): Task => {
    let resolve!: (document: { numPages: number }) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<{ numPages: number }>((ok, fail) => { resolve = ok; reject = fail; });
    const task: Task = { promise, resolve, reject, destroy: vi.fn(async () => {}) };
    state.task = task;
    state.options = options;
    return task;
  };
  return {
    state,
    getDocument: vi.fn(getDocument),
    module: {
      AnnotationEditorType: { DISABLE: -1, NONE: 0 },
      AnnotationMode: { DISABLE: 0, ENABLE: 1, ENABLE_FORMS: 2, ENABLE_STORAGE: 3 },
      GlobalWorkerOptions: { workerSrc: '' } as { workerSrc: string; rendererSrc?: string },
      PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
      PDFDataRangeTransport,
    },
    viewerModule: { EventBus, FindState: { FOUND: 0, NOT_FOUND: 1, WRAPPED: 2, PENDING: 3 }, GenericL10n, PDFFindController, PDFLinkService, PDFViewer },
  };
});

vi.mock('pdfjs-dist', () => ({ ...pdfjs.module, getDocument: pdfjs.getDocument }));
vi.mock('pdfjs-dist/web/pdf_viewer.mjs', () => pdfjs.viewerModule);

// The clean copy's own tests build real copies; here each build waits for the test, which answers it.
const clean = vi.hoisted(() => {
  interface Build {
    readonly saved: Uint8Array;
    readonly options: { readonly password?: string; readonly font: () => Promise<Uint8Array>; readonly onPage: (done: number, total: number) => void; readonly signal: AbortSignal };
    resolve(copy: Uint8Array): void;
    reject(error: Error): void;
  }
  class CleanCopyFailure extends Error {
    readonly reason: string;
    constructor(reason: string) {
      super(reason);
      this.reason = reason;
      this.name = 'CleanCopyFailure';
    }
  }
  const waiting: Array<(build: Build) => void> = [];
  const built: Build[] = [];
  return {
    CleanCopyFailure,
    build: (saved: Uint8Array, options: Build['options']): Promise<Uint8Array> => new Promise((resolve, reject) => {
      const build = { saved, options, resolve, reject };
      const taker = waiting.shift();
      if (taker) taker(build);
      else built.push(build);
    }),
    next: (): Promise<Build> => {
      const ready = built.shift();
      return ready ? Promise.resolve(ready) : new Promise((resolve) => { waiting.push(resolve); });
    },
  };
});
vi.mock('../clean-print-copy', () => ({ buildCleanPrintCopy: clean.build, CleanCopyFailure: clean.CleanCopyFailure }));

const { DOCUMENT_OPTION_KEYS, PDFJS_BASE, contentRangeTotal, startPdfPage } = await import('../pdf-page');

const SENTINEL = 'SENTINEL-pw-7f3a';
const OTHER_PRINT = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const FILE_SIZE = 1_000_000;

type CopyCall =
  | { readonly call: 'chunk'; readonly requestId: string; readonly index: number; readonly bytes: Uint8Array }
  | { readonly call: 'end'; readonly requestId: string; readonly chunks: number }
  | { readonly call: 'failed'; readonly requestId: string; readonly reason: PdfCopyFailure };

interface FakeViewer extends DamoclesViewerApi {
  readonly reports: PdfReport[];
  readonly links: string[];
  readonly copies: CopyCall[];
  // main's answer to each copyChunk and copyEnd; each call waits for it
  answer: () => Promise<void>;
  command(command: ViewerCommand): void;
}

function fakeViewer(): FakeViewer {
  const reports: PdfReport[] = [];
  const links: string[] = [];
  const copies: CopyCall[] = [];
  let listener: ((command: ViewerCommand) => void) | undefined;
  const fake: FakeViewer = {
    reports,
    links,
    copies,
    answer: () => Promise.resolve(),
    report: (state) => { reports.push(state as PdfReport); },
    openLink: (url) => { links.push(url); },
    copyChunk: (requestId, index, bytes) => {
      copies.push({ call: 'chunk', requestId, index, bytes });
      return fake.answer();
    },
    copyEnd: (requestId, chunks) => {
      copies.push({ call: 'end', requestId, chunks });
      return fake.answer();
    },
    copyFailed: (requestId, reason) => { copies.push({ call: 'failed', requestId, reason }); },
    onCommand: (next) => { listener = next; },
    command: (command) => {
      if (!listener) throw new Error('the page took no commands');
      listener(command);
    },
  };
  return fake;
}

// pdf.js's AnnotationStorage as the page uses it: callbacks only when the modified flag changes, and a hash of the values.
class FakeStorage {
  onSetModified: (() => void) | null = null;
  onResetModified: (() => void) | null = null;
  private readonly values = new Map<string, unknown>();
  private modified = false;
  get size(): number { return this.values.size; }
  get serializable(): { hash: string } { return { hash: JSON.stringify([...this.values]) }; }
  setValue(key: string, value: unknown): void {
    this.values.set(key, value);
    if (this.modified) return;
    this.modified = true;
    this.onSetModified?.();
  }
  resetModified(): void {
    if (!this.modified) return;
    this.modified = false;
    this.onResetModified?.();
  }
}

// The opened document: saveDocument() waits for the test, and clears the modified flag as it settles, as pdf.js's does.
function fakeDocument(numPages: number) {
  const annotationStorage = new FakeStorage();
  let settle: { resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void } | undefined;
  const saveDocument = vi.fn(() => new Promise<Uint8Array>((resolve, reject) => { settle = { resolve, reject }; }).finally(() => annotationStorage.resetModified()));
  return {
    numPages,
    annotationStorage,
    saveDocument,
    getPermissions: vi.fn(async (): Promise<ReadonlySet<number> | null> => null),
    saved: (bytes: Uint8Array): void => settle!.resolve(bytes),
    failed: (error: Error): void => settle!.reject(error),
  };
}

function writePage(boot: unknown = { format: 'pdf', fileName: 'lease-agreement.pdf' }): void {
  const script = document.createElement('script');
  script.type = 'application/json';
  script.id = 'viewer-boot';
  script.textContent = JSON.stringify(boot);
  const main = document.createElement('main');
  main.id = 'viewer';
  document.head.replaceChildren();
  document.body.replaceChildren(script, main);
  document.documentElement.lang = 'el';
}

const fetches: Array<{ url: string; range: string | null }> = [];
function serveFile(answer: (range: string | null) => Response): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('range');
    fetches.push({ url, range });
    return answer(range);
  }));
}

function ranged(range: string | null): Response {
  const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
  if (!match) return new Response('', { status: 416 });
  const begin = Number(match[1]);
  const end = Math.min(Number(match[2]), FILE_SIZE - 1);
  return new Response(new Uint8Array(end - begin + 1), { status: 206, headers: { 'Content-Range': `bytes ${begin}-${end}/${FILE_SIZE}` } });
}

const LOADING: PdfReport = { format: 'pdf', state: 'loading', page: 0, pages: 0, zoom: 'fit-width', percent: 0, rotation: 0, loadedPercent: 0, find: null, form: 'none' };

let viewer: FakeViewer;
beforeEach(() => {
  fetches.length = 0;
  pdfjs.getDocument.mockClear();
  pdfjs.state.task = undefined;
  pdfjs.state.viewer = undefined;
  pdfjs.module.GlobalWorkerOptions.workerSrc = '';
  writePage();
  viewer = fakeViewer();
  serveFile(ranged);
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const task = () => {
  if (!pdfjs.state.task) throw new Error('getDocument was not called');
  return pdfjs.state.task;
};
const pdfViewer = () => {
  if (!pdfjs.state.viewer) throw new Error('no PDFViewer was built');
  return pdfjs.state.viewer;
};
const bus = () => pdfViewer().options.eventBus as InstanceType<typeof pdfjs.viewerModule.EventBus>;

async function started(): Promise<void> {
  startPdfPage(document, viewer);
  await vi.waitFor(() => expect(pdfjs.getDocument).toHaveBeenCalledTimes(1));
}

async function opened(numPages = 120): Promise<ReturnType<typeof fakeDocument>> {
  await started();
  const pdf = fakeDocument(numPages);
  task().resolve(pdf);
  await vi.waitFor(() => expect(pdfViewer().document).toBeDefined());
  pdfViewer().currentScale = 1.13;
  bus().dispatch('pagesinit', {});
  return pdf;
}

const command = (next: PdfCommand): void => viewer.command(next);

describe('pdf.js options', () => {
  it('passes exactly the reviewed options: ranged loading of /file, no XFA, no scripting option, every URL on the view\'s origin under /pdfjs/', async () => {
    await started();
    const options = pdfjs.state.options!;
    expect(Object.keys(options).sort()).toEqual([...DOCUMENT_OPTION_KEYS].sort());
    expect(options.range).toBeInstanceOf(pdfjs.module.PDFDataRangeTransport);
    expect(options).toMatchObject({ rangeChunkSize: 262_144, disableAutoFetch: true, disableStream: true, useWorkerFetch: true, disableWorkerRendering: true });
    expect(options.enableXfa).toBe(false);
    for (const key of ['url', 'data', 'docBaseUrl', 'isEvalSupported', 'enableScripting']) expect(options).not.toHaveProperty(key);
    const urls = [options.cMapUrl, options.standardFontDataUrl, options.wasmUrl, options.iccUrl, pdfjs.module.GlobalWorkerOptions.workerSrc];
    for (const url of urls) {
      const resolved = new URL(url as string, location.href);
      expect(resolved.origin).toBe(location.origin);
      expect(resolved.pathname.startsWith(PDFJS_BASE)).toBe(true);
    }
    expect(pdfjs.module.GlobalWorkerOptions.rendererSrc).toBeUndefined();
    // The first range gives pdf.js its length and first chunk.
    expect(fetches[0]).toEqual({ url: '/file', range: 'bytes=0-262143' });
    const range = options.range as InstanceType<typeof pdfjs.module.PDFDataRangeTransport>;
    expect(range.length).toBe(FILE_SIZE);
    expect(range.initialData.byteLength).toBe(262_144);
  });

  it('builds the viewer with fillable forms but no editor, no scripting manager, the page\'s link service and pdf.js\'s strings for <html lang>', async () => {
    await started();
    const options = pdfViewer().options;
    expect(options.annotationMode).toBe(pdfjs.module.AnnotationMode.ENABLE_FORMS);
    expect(options.annotationEditorMode).toBe(pdfjs.module.AnnotationEditorType.DISABLE);
    expect(options).not.toHaveProperty('scriptingManager');
    expect(options).not.toHaveProperty('downloadManager');
    expect(options.linkService).toBeInstanceOf(pdfjs.viewerModule.PDFLinkService);
    expect((options.l10n as InstanceType<typeof pdfjs.viewerModule.GenericL10n>).lang).toBe('el');
    expect(document.querySelector('link[type="application/l10n"]')?.getAttribute('href')).toBe('/pdfjs/locale/locale.json');
    expect(bus().listeners.has('print')).toBe(false);
  });

  it('never imports pdf.js\'s scripting or sandbox from any viewer source', () => {
    const sources = import.meta.glob<string>(['../*.ts', '../*.css'], { query: '?raw', import: 'default', eager: true });
    expect(Object.keys(sources)).toContain('../pdf-page.ts');
    for (const text of Object.values(sources)) {
      for (const specifier of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) expect(specifier[1]).not.toMatch(/sandbox|scripting/i);
      expect(text).not.toContain('PDFScriptingManager');
    }
  });

  it('reads Content-Range totals and nothing else', () => {
    expect(contentRangeTotal('bytes 0-262143/1000000')).toBe(1_000_000);
    for (const header of [null, '', 'bytes */0', 'bytes 0-1/*', 'bytes 0-1/0', 'items 0-1/5']) expect(contentRangeTotal(header)).toBeUndefined();
  });
});

describe('ranged reads', () => {
  it('answers each range pdf.js asks for with one ranged read of /file', async () => {
    await started();
    const range = pdfjs.state.options!.range as InstanceType<typeof pdfjs.module.PDFDataRangeTransport>;
    range.requestDataRange(524_288, 786_432);
    await vi.waitFor(() => expect(range.ranges).toHaveLength(1));
    expect(fetches.at(-1)).toEqual({ url: '/file', range: 'bytes=524288-786431' });
    expect(range.ranges[0]).toMatchObject({ begin: 524_288 });
    expect(range.ranges[0]!.bytes.byteLength).toBe(262_144);
  });

  it('stops pdf.js and reports nothing more when main refuses a later read, which the shell shows as its own state', async () => {
    await started();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    serveFile(() => new Response('The file changed', { status: 412 }));
    const range = pdfjs.state.options!.range as InstanceType<typeof pdfjs.module.PDFDataRangeTransport>;
    range.requestDataRange(262_144, 524_288);
    await vi.waitFor(() => expect(task().destroy).toHaveBeenCalledTimes(1));
    task().reject(new Error('Worker was destroyed'));
    await Promise.resolve();
    expect(viewer.reports).toEqual([LOADING]);
    expect(error).toHaveBeenCalledWith('[pdf viewer] /file answered 412 to a range');
  });

  it('keeps an opened document and its filled fields when main refuses a read, and asks for the refused ranges again on read-again', async () => {
    const pdf = await opened();
    pdf.annotationStorage.setValue('12R', { value: 'Maria' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    serveFile(() => new Response('The host is offline', { status: 503 }));
    const range = pdfjs.state.options!.range as InstanceType<typeof pdfjs.module.PDFDataRangeTransport>;
    range.requestDataRange(262_144, 524_288);
    range.requestDataRange(786_432, 1_000_000);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    expect(task().destroy).not.toHaveBeenCalled();
    expect(range.ranges).toEqual([]);
    expect(viewer.reports.at(-1)).toMatchObject({ state: 'ready', form: 'edited' });
    serveFile(ranged);
    fetches.length = 0;
    viewer.command({ kind: 'read-again' });
    await vi.waitFor(() => expect(range.ranges).toHaveLength(2));
    expect(fetches.map((each) => each.range)).toEqual(['bytes=262144-524287', 'bytes=786432-999999']);
    // each refused range is asked for once
    viewer.command({ kind: 'read-again' });
    await Promise.resolve();
    expect(fetches).toHaveLength(2);
  });

  it('asks again at once for a range refused after a read-again that followed its request', async () => {
    await opened();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let refuse!: () => void;
    // the read is in flight while main's read-again arrives, and its refusal lands after it
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      fetches.push({ url, range: new Headers(init?.headers).get('range') });
      await new Promise<void>((resolve) => { refuse = resolve; });
      return new Response('The host is offline', { status: 503 });
    }));
    const range = pdfjs.state.options!.range as InstanceType<typeof pdfjs.module.PDFDataRangeTransport>;
    fetches.length = 0;
    range.requestDataRange(262_144, 524_288);
    await vi.waitFor(() => expect(fetches).toHaveLength(1));
    viewer.command({ kind: 'read-again' });
    serveFile(ranged);
    refuse();
    await vi.waitFor(() => expect(range.ranges).toHaveLength(1));
    expect(fetches.map((each) => each.range)).toEqual(['bytes=262144-524287', 'bytes=262144-524287']);
    expect(error).toHaveBeenCalledTimes(1);
    expect(task().destroy).not.toHaveBeenCalled();
  });

  it(`keeps at most ${MAX_FILE_READS_IN_FLIGHT} reads of /file in flight, main's cap, and reads the rest in the order pdf.js asked`, async () => {
    await started();
    const range = pdfjs.state.options!.range as InstanceType<typeof pdfjs.module.PDFDataRangeTransport>;
    const answers: Array<() => void> = [];
    let most = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const asked = new Headers(init?.headers).get('range');
      fetches.push({ url, range: asked });
      most = Math.max(most, fetches.length - range.ranges.length);
      await new Promise<void>((resolve) => { answers.push(resolve); });
      return ranged(asked);
    }));
    fetches.length = 0;
    // pdf.js asks for every missing chunk group at once (requestAllChunks, ObjectLoader)
    const begins = Array.from({ length: 3 * MAX_FILE_READS_IN_FLIGHT + 1 }, (_, index) => 262_144 + index * 10_000);
    for (const begin of begins) range.requestDataRange(begin, begin + 10_000);
    await vi.waitFor(() => expect(fetches).toHaveLength(MAX_FILE_READS_IN_FLIGHT));
    for (let job = 0; job < 10; job += 1) await Promise.resolve();
    expect(fetches).toHaveLength(MAX_FILE_READS_IN_FLIGHT);
    for (let done = 1; done <= begins.length; done += 1) {
      answers.shift()!();
      await vi.waitFor(() => expect(range.ranges).toHaveLength(done));
    }
    expect(most).toBe(MAX_FILE_READS_IN_FLIGHT);
    expect(fetches.map((each) => each.range)).toEqual(begins.map((begin) => `bytes=${begin}-${begin + 9_999}`));
    expect(range.ranges.map((each) => each.begin)).toEqual(begins);
  });

  it('drops the queued reads and aborts those in flight when pdf.js aborts the transport, reporting no failure', async () => {
    await started();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      fetches.push({ url, range: new Headers(init?.headers).get('range') });
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      });
    }));
    fetches.length = 0;
    const range = pdfjs.state.options!.range as InstanceType<typeof pdfjs.module.PDFDataRangeTransport> & { abort(): void };
    for (let index = 0; index < MAX_FILE_READS_IN_FLIGHT + 4; index += 1) range.requestDataRange(262_144 + index * 10_000, 272_144 + index * 10_000);
    await vi.waitFor(() => expect(fetches).toHaveLength(MAX_FILE_READS_IN_FLIGHT));
    range.abort();
    for (let job = 0; job < 10; job += 1) await Promise.resolve();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(fetches).toHaveLength(MAX_FILE_READS_IN_FLIGHT);
    range.requestDataRange(0, 10_000);
    for (let job = 0; job < 10; job += 1) await Promise.resolve();
    expect(fetches).toHaveLength(MAX_FILE_READS_IN_FLIGHT);
    expect(error).not.toHaveBeenCalled();
    expect(task().destroy).not.toHaveBeenCalled();
    expect(viewer.reports).toEqual([LOADING]);
  });

  it.each([200, 412])('starts no pdf.js and reports nothing past loading when /file answers the first range %i', async (status) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    serveFile(() => new Response('whole file', { status }));
    startPdfPage(document, viewer);
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(`[pdf viewer] /file answered ${status} to the first range`));
    expect(pdfjs.getDocument).not.toHaveBeenCalled();
    expect(viewer.reports).toEqual([LOADING]);
  });

  it('reports an empty file as damaged without starting pdf.js', async () => {
    serveFile(() => new Response('', { status: 416, headers: { 'Content-Range': 'bytes */0' } }));
    startPdfPage(document, viewer);
    await vi.waitFor(() => expect(viewer.reports.at(-1)?.state).toBe('damaged'));
    expect(pdfjs.getDocument).not.toHaveBeenCalled();
  });

  it('reports loading progress as the share of the file loaded', async () => {
    await started();
    task().onProgress!({ loaded: 380_000, total: FILE_SIZE });
    expect(viewer.reports.at(-1)).toEqual({ ...LOADING, loadedPercent: 38 });
  });
});

describe('opening', () => {
  it('reports loading, then ready at page 1, fit width, the scale shown, and moves focus into the pages', async () => {
    await opened();
    expect(viewer.reports[0]).toEqual(LOADING);
    expect(pdfViewer().currentScaleValue).toBe('page-width');
    expect(viewer.reports.at(-1)).toEqual({ ...LOADING, state: 'ready', page: 1, pages: 120, zoom: 'fit-width', percent: 113, loadedPercent: 100, printPermission: 'allowed' });
    const container = document.getElementById('viewerContainer')!;
    expect(document.activeElement).toBe(container);
    expect(container.getAttribute('aria-label')).toBe('lease-agreement.pdf');
  });

  // As a browser's: an observation fires only when the box it observes changed size. A classic scrollbar narrows the content
  // box and the client width, never the border box.
  function sizeObservers(): (width: number, height: number, scrollbar?: number) => void {
    const observed: Array<{ callback: ResizeObserverCallback; box: ResizeObserverBoxOptions; target: Element; last: string }> = [];
    vi.stubGlobal('ResizeObserver', class {
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) { this.callback = callback; }
      observe(target: Element, options?: ResizeObserverOptions): void {
        observed.push({ callback: this.callback, box: options?.box ?? 'content-box', target, last: '0x0' });
      }
      disconnect(): void {}
    });
    return (width, height, scrollbar = 0) => {
      const container = document.getElementById('viewerContainer')!;
      Object.defineProperty(container, 'clientWidth', { configurable: true, value: width - scrollbar });
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: height });
      for (const observation of observed.filter((each) => each.target === container)) {
        const size = observation.box === 'border-box' ? `${width}x${height}` : `${width - scrollbar}x${height}`;
        if (size === observation.last) continue;
        observation.last = size;
        const entry = {
          target: container,
          borderBoxSize: [{ inlineSize: width, blockSize: height }],
          contentBoxSize: [{ inlineSize: width - scrollbar, blockSize: height }],
          devicePixelContentBoxSize: [{ inlineSize: (width - scrollbar) * 2, blockSize: height * 2 }],
          contentRect: new DOMRectReadOnly(0, 0, width - scrollbar, height),
        } as ResizeObserverEntry;
        observation.callback([entry], {} as ResizeObserver);
      }
    };
  }

  it('fits again when the view gets its size, back at page 1, and on every later size in a fit zoom only', async () => {
    const size = sizeObservers();
    await opened();
    // pdf.js laid the pages out at no size and placed itself on page 2
    pdfViewer().currentPageNumber = 2;
    const sets = pdfViewer().scaleValues;
    expect(sets).toEqual(['page-width']);
    size(800, 0);
    expect(sets).toEqual(['page-width']);
    expect(pdfViewer().currentPageNumber).toBe(2);
    size(800, 500);
    expect(sets).toEqual(['page-width', 'page-width']);
    expect(pdfViewer().currentPageNumber).toBe(1);
    pdfViewer().currentPageNumber = 7;
    pdfViewer().currentScaleValue = 'page-fit';
    size(600, 500);
    expect(sets.at(-1)).toBe('page-fit');
    expect(sets).toHaveLength(4);
    expect(pdfViewer().currentPageNumber).toBe(7);
    pdfViewer().currentScaleValue = '1.5';
    size(700, 500);
    expect(sets).toHaveLength(5);
  });

  it('never fits again when a scrollbar comes or goes, which the fit itself causes when the pages end near the view\'s height', async () => {
    const size = sizeObservers();
    await opened(1);
    size(360, 425);
    const sets = pdfViewer().scaleValues;
    expect(sets).toEqual(['page-width', 'page-width']);
    size(360, 425, 10);
    size(360, 425);
    size(360, 425, 10);
    expect(sets).toEqual(['page-width', 'page-width']);
    size(500, 425, 10);
    expect(sets).toEqual(['page-width', 'page-width', 'page-width']);
  });

  it('reports a file pdf.js cannot parse as damaged, logging only the error\'s kind', async () => {
    await started();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const invalid = new Error('Invalid PDF structure near SECRET-TEXT');
    invalid.name = 'InvalidPDFException';
    task().reject(invalid);
    await vi.waitFor(() => expect(viewer.reports.at(-1)?.state).toBe('damaged'));
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET-TEXT');
  });

  it('reports an opened document pdf.js cannot lay out as damaged, logging only the error\'s kind, and keeps its loading task', async () => {
    await started();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(pdfViewer(), 'setDocument').mockImplementation(() => {
      throw new TypeError('Cannot read the outline SECRET-TEXT');
    });
    task().resolve(fakeDocument(3));
    await vi.waitFor(() => expect(viewer.reports.at(-1)?.state).toBe('damaged'));
    expect(error).toHaveBeenCalledWith('[pdf viewer] pdf.js could not show the file: TypeError');
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET-TEXT');
    expect(task().destroy).not.toHaveBeenCalled();
  });

  it('logs only the error\'s kind when the print permission cannot be read, and leaves it unreported', async () => {
    await started();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pdf = { ...fakeDocument(1), getPermissions: vi.fn(async () => { throw new Error('Worker was destroyed SECRET-TEXT'); }) };
    task().resolve(pdf);
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('[pdf viewer] could not read the print permission: Error'));
    bus().dispatch('pagesinit', {});
    expect(viewer.reports.at(-1)).toMatchObject({ state: 'ready' });
    expect(viewer.reports.at(-1)).not.toHaveProperty('printPermission');
  });
});

describe('password', () => {
  it('asks for a password, hands the command\'s password to pdf.js alone, and reports a wrong one as wrong-password', async () => {
    await started();
    const answers: string[] = [];
    const logged = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log'), vi.spyOn(console, 'info')];
    task().onPassword!((password) => answers.push(password), pdfjs.module.PasswordResponses.NEED_PASSWORD);
    expect(viewer.reports.at(-1)).toEqual({ ...LOADING, state: 'password' });
    command({ kind: 'password', password: SENTINEL });
    expect(answers).toEqual([SENTINEL]);
    task().onPassword!((password) => answers.push(password), pdfjs.module.PasswordResponses.INCORRECT_PASSWORD);
    expect(viewer.reports.at(-1)).toEqual({ ...LOADING, state: 'wrong-password' });
    // A second command with no question pending reaches nothing.
    command({ kind: 'password', password: `${SENTINEL}-again` });
    command({ kind: 'password', password: `${SENTINEL}-right` });
    expect(answers).toEqual([SENTINEL, `${SENTINEL}-again`]);
    expect(JSON.stringify(viewer.reports)).not.toContain(SENTINEL);
    for (const spy of logged) expect(JSON.stringify(spy.mock.calls)).not.toContain(SENTINEL);
  });

  it('reports each wrong try as a change: the question again while pdf.js checks the answer, then wrong-password', async () => {
    await started();
    const ask = (reason: number): void => task().onPassword!(() => {}, reason);
    ask(pdfjs.module.PasswordResponses.NEED_PASSWORD);
    command({ kind: 'password', password: `${SENTINEL}-1` });
    ask(pdfjs.module.PasswordResponses.INCORRECT_PASSWORD);
    command({ kind: 'password', password: `${SENTINEL}-2` });
    ask(pdfjs.module.PasswordResponses.INCORRECT_PASSWORD);
    expect(viewer.reports.map((report) => report.state)).toEqual(['loading', 'password', 'wrong-password', 'password', 'wrong-password']);
  });
});

describe('commands', () => {
  it('goes to a page in the document and ignores one past its end', async () => {
    await opened();
    command({ kind: 'goto', page: 5 });
    expect(pdfViewer().currentPageNumber).toBe(5);
    bus().dispatch('pagechanging', { pageNumber: 5 });
    expect(viewer.reports.at(-1)).toMatchObject({ page: 5 });
    command({ kind: 'goto', page: 300 });
    expect(pdfViewer().currentPageNumber).toBe(5);
  });

  it('zooms to the fit modes, the presets, and steps in and out through the zoom steps', async () => {
    await opened();
    command({ kind: 'zoom', zoom: 'fit-page' });
    expect(pdfViewer().currentScaleValue).toBe('page-fit');
    command({ kind: 'zoom', zoom: 'actual' });
    expect(pdfViewer().currentScaleValue).toBe('page-actual');
    command({ kind: 'zoom-percent', percent: 150 });
    expect(pdfViewer().currentScale).toBe(1.5);
    pdfViewer().currentScaleValue = '1.5';
    bus().dispatch('scalechanging', {});
    expect(viewer.reports.at(-1)).toMatchObject({ zoom: 'percent', percent: 150 });
    command({ kind: 'zoom', zoom: 'in' });
    expect(pdfViewer().currentScale).toBe(2);
    bus().dispatch('scalechanging', {});
    command({ kind: 'zoom', zoom: 'out' });
    expect(pdfViewer().currentScale).toBe(1.5);
    pdfViewer().currentScale = 4;
    bus().dispatch('scalechanging', {});
    command({ kind: 'zoom', zoom: 'in' });
    expect(pdfViewer().currentScale).toBe(4);
    command({ kind: 'zoom', zoom: 'fit-width' });
    expect(pdfViewer().currentScaleValue).toBe('page-width');
    bus().dispatch('scalechanging', {});
    expect(viewer.reports.at(-1)).toMatchObject({ zoom: 'fit-width', percent: 400 });
  });

  it('rotates a quarter turn clockwise each time', async () => {
    await opened();
    for (const expected of [90, 180, 270, 0]) {
      command({ kind: 'rotate' });
      expect(pdfViewer().pagesRotation).toBe(expected);
      bus().dispatch('rotationchanging', {});
      expect(viewer.reports.at(-1)).toMatchObject({ rotation: expected });
    }
  });

  it('runs nothing but a password before the document opened', async () => {
    await started();
    command({ kind: 'rotate' });
    command({ kind: 'goto', page: 2 });
    expect(pdfViewer().pagesRotation).toBe(0);
    expect(pdfViewer().currentPageNumber).toBe(1);
  });
});

describe('find', () => {
  const finds = () => bus().dispatched.filter((entry) => entry.name === 'find').map((entry) => entry.event);

  it('starts a search, moves through matches with the same query, and reports current and total', async () => {
    await opened();
    command({ kind: 'find', query: 'deposit', direction: 'next', caseSensitive: false, entireWord: false });
    command({ kind: 'find', query: 'deposit', direction: 'next', caseSensitive: false, entireWord: false });
    command({ kind: 'find', query: 'deposit', direction: 'prev', caseSensitive: false, entireWord: false });
    command({ kind: 'find', query: 'deposit', direction: 'next', caseSensitive: true, entireWord: true });
    expect(finds()).toEqual([
      { source: null, type: '', query: 'deposit', caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: false, matchDiacritics: false },
      { source: null, type: 'again', query: 'deposit', caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: false, matchDiacritics: false },
      { source: null, type: 'again', query: 'deposit', caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: true, matchDiacritics: false },
      { source: null, type: '', query: 'deposit', caseSensitive: true, entireWord: true, highlightAll: true, findPrevious: false, matchDiacritics: false },
    ]);
    bus().dispatch('updatefindmatchescount', { matchesCount: { current: 3, total: 17 } });
    expect(viewer.reports.at(-1)).toMatchObject({ find: { current: 3, total: 17 } });
    bus().dispatch('updatefindcontrolstate', { state: pdfjs.viewerModule.FindState.FOUND, matchesCount: { current: 4, total: 17 } });
    expect(viewer.reports.at(-1)).toMatchObject({ find: { current: 4, total: 17 } });
    bus().dispatch('updatefindcontrolstate', { state: pdfjs.viewerModule.FindState.NOT_FOUND, matchesCount: { current: 0, total: 0 } });
    expect(viewer.reports.at(-1)).toMatchObject({ find: { current: 0, total: 0 } });
  });

  it('closes the search, clearing pdf.js\'s highlights, on find-close and on an empty query', async () => {
    await opened();
    command({ kind: 'find', query: 'deposit', direction: 'next', caseSensitive: false, entireWord: false });
    bus().dispatch('updatefindmatchescount', { matchesCount: { current: 1, total: 2 } });
    command({ kind: 'find-close' });
    expect(bus().dispatched.at(-1)?.name).toBe('findbarclose');
    expect(viewer.reports.at(-1)).toMatchObject({ find: null });
    // pdf.js's late count after the close is not shown.
    bus().dispatch('updatefindmatchescount', { matchesCount: { current: 1, total: 2 } });
    expect(viewer.reports.at(-1)).toMatchObject({ find: null });
    command({ kind: 'find', query: 'deposit', direction: 'next', caseSensitive: false, entireWord: false });
    command({ kind: 'find', query: '', direction: 'next', caseSensitive: false, entireWord: false });
    expect(bus().dispatched.at(-1)?.name).toBe('findbarclose');
  });
});

describe('links', () => {
  const linkService = () => pdfViewer().options.linkService as InstanceType<typeof pdfjs.viewerModule.PDFLinkService>;

  it('sends an external link to main through openLink once and never lets a click navigate, modifier clicks included', async () => {
    await opened();
    const link = document.createElement('a');
    linkService().addLinkAttributes(link, 'https://example.com/lease/terms?ref=2026-12&section=4');
    document.body.append(link);
    expect(link.getAttribute('href')).toBe('https://example.com/lease/terms?ref=2026-12&section=4');
    const plain = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(true);
    expect(viewer.links).toEqual(['https://example.com/lease/terms?ref=2026-12&section=4']);
    for (const modifier of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }]) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, ...modifier });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
    }
    expect(viewer.links).toHaveLength(4);
  });

  // pdf.js binds a link to a page of the PDF through goToDestination and getDestinationHash (its click returns false); the
  // page changes only external links, so an internal one never reaches openLink (the e2e follows one for real).
  it('changes only how external links open', async () => {
    await opened();
    const own = Object.getOwnPropertyNames(Object.getPrototypeOf(linkService()));
    expect(own.sort()).toEqual(['addLinkAttributes', 'constructor']);
  });
});

describe('filled fields and their copy', () => {
  const ID = '0f8e2b1c-4d5a-4e6f-8a9b-0c1d2e3f4a5b';
  const OTHER = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';
  const pdfBytes = (length: number): Uint8Array => {
    const bytes = new Uint8Array(length);
    bytes.set(new TextEncoder().encode('%PDF-1.7'));
    return bytes;
  };
  const forms = () => viewer.reports.map((report) => report.form);

  it('reports the form as edited on the first change, and as filled once saveDocument() built the copy', async () => {
    const pdf = await opened();
    expect(viewer.reports.at(-1)?.form).toBe('none');
    pdf.annotationStorage.setValue('12R', { value: 'Maria' });
    pdf.annotationStorage.setValue('12R', { value: 'Maria P' });
    expect(viewer.reports.at(-1)?.form).toBe('edited');
    viewer.command({ kind: 'copy', requestId: ID });
    pdf.saved(pdfBytes(10));
    await vi.waitFor(() => expect(viewer.copies.at(-1)).toEqual({ call: 'end', requestId: ID, chunks: 1 }));
    expect(viewer.reports.at(-1)?.form).toBe('filled');
    expect(forms().filter((form, index, all) => form !== all[index - 1])).toEqual(['none', 'edited', 'filled']);
  });

  it('keeps the form edited when a value changes while saveDocument() runs, since that value is not in the copy', async () => {
    const pdf = await opened();
    pdf.annotationStorage.setValue('12R', { value: 'Maria' });
    viewer.command({ kind: 'copy', requestId: ID });
    pdf.annotationStorage.setValue('12R', { value: 'Maria Papadopoulou' });
    pdf.saved(pdfBytes(10));
    await vi.waitFor(() => expect(viewer.copies.at(-1)?.call).toBe('end'));
    expect(viewer.reports.at(-1)?.form).toBe('edited');
    expect(forms()).not.toContain('filled');
  });

  it('sends the copy in order, each chunk its own buffer within the bound, one at a time, then the count', async () => {
    const pdf = await opened();
    pdf.annotationStorage.setValue('12R', { value: 'Maria' });
    let release: (() => void) | undefined;
    viewer.answer = () => new Promise<void>((resolve) => { release = resolve; });
    const length = MAX_VIEWER_COPY_CHUNK_BYTES * 2 + 5;
    const bytes = pdfBytes(length);
    viewer.command({ kind: 'copy', requestId: ID });
    pdf.saved(bytes);
    for (let index = 0; index < 3; index += 1) {
      await vi.waitFor(() => expect(viewer.copies).toHaveLength(index + 1));
      // main has not taken the chunk yet, so the next waits
      await Promise.resolve();
      expect(viewer.copies).toHaveLength(index + 1);
      release!();
    }
    await vi.waitFor(() => expect(viewer.copies).toHaveLength(4));
    const chunks = viewer.copies.filter((call) => call.call === 'chunk');
    expect(chunks.map((call) => [call.index, call.bytes.byteLength])).toEqual([[0, MAX_VIEWER_COPY_CHUNK_BYTES], [1, MAX_VIEWER_COPY_CHUNK_BYTES], [2, 5]]);
    for (const chunk of chunks) expect(chunk.bytes.buffer).not.toBe(bytes.buffer);
    expect(Buffer.concat(chunks.map((chunk) => chunk.bytes)).equals(bytes)).toBe(true);
    expect(viewer.copies.at(-1)).toEqual({ call: 'end', requestId: ID, chunks: 3 });
  });

  it('stops between chunks on copy-cancel and sends nothing more for that request', async () => {
    const pdf = await opened();
    pdf.annotationStorage.setValue('12R', { value: 'Maria' });
    let release: (() => void) | undefined;
    viewer.answer = () => new Promise<void>((resolve) => { release = resolve; });
    viewer.command({ kind: 'copy', requestId: ID });
    pdf.saved(pdfBytes(MAX_VIEWER_COPY_CHUNK_BYTES * 3));
    await vi.waitFor(() => expect(viewer.copies).toHaveLength(1));
    viewer.command({ kind: 'copy-cancel', requestId: OTHER });
    viewer.command({ kind: 'copy-cancel', requestId: ID });
    release!();
    // the loop's next turn is a few promise jobs away
    for (let job = 0; job < 10; job += 1) await Promise.resolve();
    expect(viewer.copies).toHaveLength(1);
  });

  it('stops without copyFailed when main refuses a chunk, since main already ended the request', async () => {
    const pdf = await opened();
    pdf.annotationStorage.setValue('12R', { value: 'Maria' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    viewer.answer = () => Promise.reject(new Error('refused'));
    viewer.command({ kind: 'copy', requestId: ID });
    pdf.saved(pdfBytes(MAX_VIEWER_COPY_CHUNK_BYTES * 2));
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('[pdf viewer] main ended the copy: Error'));
    expect(viewer.copies.map((call) => call.call)).toEqual(['chunk']);
  });

  it('sends copyFailed once when pdf.js cannot build the copy, logging only the error\'s kind, and the form stays edited', async () => {
    const pdf = await opened();
    pdf.annotationStorage.setValue('12R', { value: 'Maria' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    viewer.command({ kind: 'copy', requestId: ID });
    pdf.failed(new Error('could not save SECRET-TEXT'));
    await vi.waitFor(() => expect(viewer.copies).toEqual([{ call: 'failed', requestId: ID, reason: 'save-failed' }]));
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET-TEXT');
    expect(viewer.reports.at(-1)?.form).toBe('edited');
  });

  it('answers a copy asked before the document opened with copyFailed not-open', async () => {
    await started();
    viewer.command({ kind: 'copy', requestId: ID });
    await vi.waitFor(() => expect(viewer.copies).toEqual([{ call: 'failed', requestId: ID, reason: 'not-open' }]));
  });
});

describe('print', () => {
  const ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const pdfBytes = (length: number, mark = 0): Uint8Array => {
    const bytes = new Uint8Array(length).fill(mark);
    bytes.set(new TextEncoder().encode('%PDF-1.7'));
    return bytes;
  };
  const printPages = () => viewer.reports.map((report) => report.printPages);

  it('builds the clean copy from pdf.js\'s saved bytes, reports its pages, then sends it for the print request in bounded chunks', async () => {
    const pdf = await opened(3);
    pdf.annotationStorage.setValue('12R', { value: 'Νίκος' });
    viewer.command({ kind: 'print', requestId: ID });
    const saved = pdfBytes(20);
    pdf.saved(saved);
    const build = await clean.next();
    expect(build.saved).toBe(saved);
    expect(build.options.password).toBeUndefined();
    for (const done of [1, 2, 3]) build.options.onPage(done, 3);
    const copy = pdfBytes(MAX_VIEWER_COPY_CHUNK_BYTES + 7, 1);
    build.resolve(copy);
    await vi.waitFor(() => expect(viewer.copies.at(-1)).toEqual({ call: 'end', requestId: ID, chunks: 2 }));
    const chunks = viewer.copies.filter((call) => call.call === 'chunk');
    expect(chunks.map((call) => [call.requestId, call.index, call.bytes.byteLength])).toEqual([[ID, 0, MAX_VIEWER_COPY_CHUNK_BYTES], [ID, 1, 7]]);
    expect(Buffer.concat(chunks.map((chunk) => chunk.bytes)).equals(copy)).toBe(true);
    // the first page and the last always reach main; the report drops the count once the copy is sent
    expect(printPages()).toContainEqual({ done: 1, total: 3 });
    expect(printPages()).toContainEqual({ done: 3, total: 3 });
    expect(viewer.reports.at(-1)).not.toHaveProperty('printPages');
  });

  it('leaves the filled fields unsaved: a print copy is no copy the user keeps', async () => {
    const pdf = await opened(1);
    pdf.annotationStorage.setValue('12R', { value: 'Maria' });
    viewer.command({ kind: 'print', requestId: ID });
    pdf.saved(pdfBytes(10));
    (await clean.next()).resolve(pdfBytes(10));
    await vi.waitFor(() => expect(viewer.copies.at(-1)?.call).toBe('end'));
    expect(viewer.reports.at(-1)?.form).toBe('edited');
  });

  it('reads the print font from pdf.js\'s standard fonts on the view\'s own origin', async () => {
    const pdf = await opened(1);
    serveFile(() => new Response(new Uint8Array([0, 1, 0, 0]), { status: 200 }));
    viewer.command({ kind: 'print', requestId: ID });
    pdf.saved(pdfBytes(10));
    const build = await clean.next();
    expect(await build.options.font()).toEqual(new Uint8Array([0, 1, 0, 0]));
    expect(fetches.at(-1)).toEqual({ url: '/pdfjs/standard_fonts/LiberationSans-Regular.ttf', range: null });
    serveFile(() => new Response('', { status: 404 }));
    await expect(build.options.font()).rejects.toThrow('/pdfjs/standard_fonts/LiberationSans-Regular.ttf answered 404');
  });

  it('unlocks the saved bytes with the password pdf.js opened the PDF with, and reports or logs it nowhere', async () => {
    await started();
    const logged = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log'), vi.spyOn(console, 'info')];
    task().onPassword!(() => {}, pdfjs.module.PasswordResponses.NEED_PASSWORD);
    command({ kind: 'password', password: `${SENTINEL}-wrong` });
    task().onPassword!(() => {}, pdfjs.module.PasswordResponses.INCORRECT_PASSWORD);
    command({ kind: 'password', password: SENTINEL });
    const pdf = fakeDocument(1);
    task().resolve(pdf);
    await vi.waitFor(() => expect(pdfViewer().document).toBeDefined());
    bus().dispatch('pagesinit', {});
    viewer.command({ kind: 'print', requestId: ID });
    pdf.saved(pdfBytes(10));
    expect((await clean.next()).options.password).toBe(SENTINEL);
    expect(JSON.stringify(viewer.reports)).not.toContain(SENTINEL);
    for (const spy of logged) expect(JSON.stringify(spy.mock.calls)).not.toContain(SENTINEL);
  });

  it('fails with missing-glyph for a value the print font cannot draw, and with save-failed otherwise, logging only the error\'s kind', async () => {
    const pdf = await opened(1);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    viewer.command({ kind: 'print', requestId: ID });
    pdf.saved(pdfBytes(10));
    (await clean.next()).reject(new clean.CleanCopyFailure('missing-glyph'));
    await vi.waitFor(() => expect(viewer.copies).toEqual([{ call: 'failed', requestId: ID, reason: 'missing-glyph' }]));
    viewer.command({ kind: 'print', requestId: OTHER_PRINT });
    pdf.saved(pdfBytes(10));
    (await clean.next()).reject(new Error('bad object SECRET-TEXT'));
    await vi.waitFor(() => expect(viewer.copies.at(-1)).toEqual({ call: 'failed', requestId: OTHER_PRINT, reason: 'save-failed' }));
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET-TEXT');
    expect(viewer.reports.at(-1)).not.toHaveProperty('printPages');
  });

  it('stops building on copy-cancel and sends nothing for that request', async () => {
    const pdf = await opened(2);
    viewer.command({ kind: 'print', requestId: ID });
    pdf.saved(pdfBytes(10));
    const build = await clean.next();
    build.options.onPage(1, 2);
    viewer.command({ kind: 'copy-cancel', requestId: ID });
    expect(build.options.signal.aborted).toBe(true);
    build.reject(build.options.signal.reason as Error);
    for (let job = 0; job < 10; job += 1) await Promise.resolve();
    expect(viewer.copies).toEqual([]);
    expect(viewer.reports.at(-1)).not.toHaveProperty('printPages');
  });

  it('answers a print asked before the document opened with copyFailed not-open', async () => {
    await started();
    viewer.command({ kind: 'print', requestId: ID });
    await vi.waitFor(() => expect(viewer.copies).toEqual([{ call: 'failed', requestId: ID, reason: 'not-open' }]));
  });

  it.each([
    [null, 'allowed'],
    [[4, 2048], 'allowed'],
    [[4], 'low-quality'],
    [[16, 256], 'forbidden'],
  ] as const)('reports permissions %j as printing %s', async (permissions, expected) => {
    await started();
    const pdf = { ...fakeDocument(1), getPermissions: vi.fn(async () => (permissions === null ? null : new Set(permissions))) };
    task().resolve(pdf);
    await vi.waitFor(() => expect(pdfViewer().document).toBeDefined());
    bus().dispatch('pagesinit', {});
    await vi.waitFor(() => expect(viewer.reports.at(-1)?.printPermission).toBe(expected));
  });

  it('never prints from the view: no viewer source calls a print API', () => {
    const sources = import.meta.glob<string>(['../*.ts'], { query: '?raw', import: 'default', eager: true });
    for (const [file, text] of Object.entries(sources)) expect(text, file).not.toMatch(/\bprint\s*\(|\.print\b/);
  });
});
