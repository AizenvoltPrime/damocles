// A design's pages as standalone HTML, PNG images or one PDF (docs/design-mode.md "Export and import").
import { randomBytes } from 'node:crypto';
import type { Disposable } from '../../../platform/disposable';
import { BUNDLE_LIMITS } from '../../../core/bundles/limits';
import { entryText, openZip, type ZipReader } from '../../../core/bundles/zip-read';
import { zipStream, ZipTooLarge, type ZipWriteEntry } from '../../../core/bundles/zip-write';
import { MAX_PAGES_ZIP_BYTES, MAX_PNG_ZIP_BYTES, MAX_STANDALONE_HTML_BYTES, type ArtifactExportStart, type DesignPagesProgress, type DesignVersionScreen } from '../../../shared/types/bundles';
import type { ArtifactTransfer, ExportWire } from '../artifacts/artifact-transfer';
import { RenderRefused, type RenderRefusal } from './design-renderer-protocol';
import { PdfMergeLimit, type PdfMerge } from './pdf-merge';

export interface PageExportParams {
  readonly designId: string;
  readonly version: number;
  readonly screens: readonly string[];
  readonly includeStates: boolean;
  readonly exportId: string;
}

/** A page rendered as one PNG; `cut` when the screen passed the export's height and the image stops there. */
export interface PageImage {
  readonly png: Uint8Array;
  readonly cut: boolean;
}

/** A page printed as a one-page PDF `cssHeight` CSS px high; `cut` as a PageImage's. */
export interface PagePdf {
  readonly pdf: Uint8Array;
  readonly cssHeight: number;
  readonly cut: boolean;
}

/** One rendered page: a screen at one width, in its default state or a declared one. */
export interface PageUnit {
  readonly stem: string;
  readonly title: string;
  readonly state?: string;
  readonly width: number;
}

export interface PageExportDeps {
  readonly transfer: ArtifactTransfer;
  // design.exportPages on the chat's own core, which ends the build when the signal aborts
  readonly exportPages: (params: PageExportParams, signal: AbortSignal) => Promise<ArtifactExportStart>;
  // every design.exportPages.progress the chat's core sends; one of another export carries another exportId
  readonly onProgress: (listener: (progress: DesignPagesProgress) => void) => Disposable;
  readonly wire: ExportWire;
  // a page core built, rendered in the design renderer at `width` CSS px, which ends the render when the signal aborts
  readonly renderPng: (html: Uint8Array, width: number, signal: AbortSignal) => Promise<PageImage>;
  // a page core built, printed on one page `width` CSS px wide in the design renderer, which ends the print when the signal aborts
  readonly renderPdf: (html: Uint8Array, width: number, signal: AbortSignal) => Promise<PagePdf>;
  // a merge on a worker of its own, which an abort of the signal terminates
  readonly mergePdf: (signal: AbortSignal) => PdfMerge;
  // MAX_PNG_ZIP_BYTES unless set
  readonly maxZipBytes?: number;
}

interface JobBase extends Omit<PageExportParams, 'exportId'> {
  // the path the Save dialog answered: the zip, or the one page's or image's own file
  readonly file: string;
  // each page core reports built, of the export's pages, and the title of the screen it built last
  readonly building: (built: number, total: number, page: string) => void;
  readonly saving: () => void;
}

export interface HtmlJob extends JobBase {
  readonly format: 'html';
  readonly onePage: boolean;
}

interface RenderedJob extends JobBase {
  // the screens `screens` names, in its order
  readonly pages: readonly DesignVersionScreen[];
  // ascending CSS px
  readonly sizes: readonly number[];
  // units rendered of `total`, and the unit in hand, absent once all are rendered
  readonly rendering: (rendered: number, total: number, unit: PageUnit | undefined) => void;
}

export interface PngJob extends RenderedJob {
  readonly format: 'png';
}

export interface PdfJob extends RenderedJob {
  readonly format: 'pdf';
  // the merged document's title and its language, a BCP 47 tag
  readonly title: string;
  readonly language: string;
  // a unit's outline entry
  readonly bookmark: (unit: PageUnit) => string;
}

export type PageExportJob = HtmlJob | PngJob | PdfJob;

const LIMIT_MESSAGES = {
  png: 'An image is larger than the export allows',
  zip: 'The images make a zip larger than the export allows',
  pdfPage: 'A page prints larger than the export allows',
  pdf: 'The pages make a PDF larger than the export allows',
} as const;

/** An export ended by one of its size limits: one PNG, the zip of them, one printed page, or the merged PDF. */
export class PageExportLimit extends Error {
  readonly limit: keyof typeof LIMIT_MESSAGES;

  constructor(limit: keyof typeof LIMIT_MESSAGES) {
    super(LIMIT_MESSAGES[limit]);
    this.limit = limit;
  }
}

export const exportUnitName = (unit: PageUnit): string => `${unit.stem}${unit.state === undefined ? '' : `.${unit.state}`}-${unit.width}.png`;

// a page entry of the export's zip, `<slug>-v<n>/screens/<page>.html`, whose page is `<stem>` or `<stem>.<state>`
const PAGE_ENTRY = /^[^/]+\/screens\/([^/]+)\.html$/;
const pageName = (unit: Pick<PageUnit, 'stem' | 'state'>): string => (unit.state === undefined ? unit.stem : `${unit.stem}.${unit.state}`);

/** The pages of an export's zip by page name, read within the zip readers' bounds. */
function pagesOf(bytes: Uint8Array): { readonly zip: ZipReader; readonly entries: ReadonlyMap<string, string> } {
  const zip = openZip(bytes, BUNDLE_LIMITS);
  const entries = new Map<string, string>();
  for (const name of zip.names) {
    // the reader's names are one character per byte; core writes them in UTF-8, and zip.read takes the raw name
    const text = entryText(name);
    const page = text === undefined ? undefined : PAGE_ENTRY.exec(text)?.[1];
    if (page !== undefined) entries.set(page, name);
  }
  return { zip, entries };
}

async function readPage(zip: ZipReader, entries: ReadonlyMap<string, string>, page: string): Promise<Uint8Array> {
  const entry = entries.get(page);
  const bytes = entry === undefined ? undefined : await zip.read(entry, MAX_STANDALONE_HTML_BYTES);
  if (!bytes) throw new Error(`The export holds no page ${page}`);
  return bytes;
}

/** The one page of an export's zip; throws for a zip that holds any other number of pages. */
async function onlyPage(bytes: Uint8Array): Promise<Uint8Array> {
  const { zip, entries } = pagesOf(bytes);
  if (entries.size !== 1) throw new Error(`The export of one page holds ${entries.size} pages`);
  return readPage(zip, entries, [...entries.keys()][0]!);
}

/** Every page of `job` at every size, page by page: the default state, then each declared state when included. */
function unitsOf(job: RenderedJob): PageUnit[] {
  return job.pages.flatMap((page) => [undefined, ...(job.includeStates ? page.states : [])].flatMap((state) => job.sizes.map((width): PageUnit => ({
    stem: page.stem, title: page.title, ...(state === undefined ? {} : { state }), width,
  }))));
}

// A unit's render, and the renderer's refusal that names the export's limit for one render.
interface Render<T extends { readonly cut: boolean }> {
  readonly render: (html: Uint8Array, width: number, signal: AbortSignal) => Promise<T>;
  readonly refusal: RenderRefusal;
  readonly limit: PageExportLimit['limit'];
}

/**
 * The render of each unit, in order; each page is read from core's zip once, for its first size. `cut` collects the units whose
 * screen was cut at the export's height.
 */
async function* renderedUnits<T extends { readonly cut: boolean }>(job: RenderedJob, render: Render<T>, units: readonly PageUnit[], pages: ReturnType<typeof pagesOf>, cut: PageUnit[], signal: AbortSignal): AsyncGenerator<{ readonly unit: PageUnit; readonly made: T }> {
  let held: { readonly page: string; readonly html: Uint8Array } | undefined;
  for (const [index, unit] of units.entries()) {
    job.rendering(index, units.length, unit);
    const page = pageName(unit);
    if (held?.page !== page) held = { page, html: await readPage(pages.zip, pages.entries, page) };
    let made: T;
    try {
      made = await render.render(held.html, unit.width, signal);
    } catch (err) {
      if (!signal.aborted && err instanceof RenderRefused && err.refusal === render.refusal) throw new PageExportLimit(render.limit);
      throw err;
    }
    signal.throwIfAborted();
    if (made.cut) cut.push(unit);
    yield { unit, made };
  }
  job.rendering(units.length, units.length, undefined);
}

async function* zipEntries(rendered: AsyncIterable<{ readonly unit: PageUnit; readonly made: PageImage }>): AsyncGenerator<ZipWriteEntry> {
  for await (const { unit, made } of rendered) yield { name: exportUnitName(unit), bytes: made.png };
}

/** `chunks` of the merged PDF, with the merge's bound passed as the export's PDF limit. */
async function* mergeLimited(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  try {
    yield* chunks;
  } catch (err) {
    throw err instanceof PdfMergeLimit ? new PageExportLimit('pdf') : err;
  }
}

/** Every unit printed and merged in order with its bookmark, the merged PDF then streamed to `job.file`; the merge ends either way. */
async function savePdf(deps: PageExportDeps, job: PdfJob, units: readonly PageUnit[], pages: ReturnType<typeof pagesOf>, cut: PageUnit[], signal: AbortSignal): Promise<void> {
  const merge = deps.mergePdf(signal);
  try {
    const printed = renderedUnits(job, { render: deps.renderPdf, refusal: 'pdfTooLarge', limit: 'pdfPage' }, units, pages, cut, signal);
    try {
      for await (const { unit, made } of printed) await merge.add(made.pdf, job.bookmark(unit), { width: unit.width, height: made.cssHeight });
    } catch (err) {
      throw err instanceof PdfMergeLimit ? new PageExportLimit('pdf') : err;
    }
    job.saving();
    await deps.transfer.saveStream(job.file, mergeLimited(merge.save({ title: job.title, language: job.language, date: Date.now() })), signal);
  } finally {
    merge.close();
  }
}

/** `chunks`, with the streamed zip's bound passed as the export's zip limit, and `done` once the last chunk is out. */
async function* zipLimited(chunks: AsyncIterable<Uint8Array>, done: () => void): AsyncGenerator<Uint8Array> {
  try {
    yield* chunks;
  } catch (err) {
    throw err instanceof ZipTooLarge ? new PageExportLimit('zip') : err;
  }
  done();
}

/**
 * Builds `job`'s pages on the chat's core and saves them at `job.file`, as HTML, PNG or PDF; one AbortSignal ends the build, the
 * transfer, every render, the merge and the write, whose temp file is removed. Answers the units cut at the export's height (none for HTML),
 * core's refusal, or undefined when the chat may not open the design; throws PageExportLimit for a size limit passed.
 */
export async function exportPagesToFile(deps: PageExportDeps, job: PageExportJob, signal: AbortSignal): Promise<{ readonly cut: readonly PageUnit[] } | Exclude<ArtifactExportStart, { readonly transferId: string }>> {
  const exportId = randomBytes(16).toString('hex');
  const progress = deps.onProgress((event) => {
    if (event.exportId === exportId) job.building(event.built, event.total, event.page ?? '');
  });
  let start: ArtifactExportStart;
  try {
    start = await deps.exportPages({ designId: job.designId, version: job.version, screens: job.screens, includeStates: job.includeStates, exportId }, signal);
  } finally {
    progress.dispose();
  }
  if (start === undefined || 'refused' in start) return start;
  if (job.format === 'html') {
    job.saving();
    if (!job.onePage) await deps.transfer.saveExport(start, MAX_PAGES_ZIP_BYTES, deps.wire, job.file, signal);
    else await deps.transfer.saveBytes(job.file, await onlyPage(await deps.transfer.readExport(start, MAX_PAGES_ZIP_BYTES, deps.wire, signal)), signal);
    return { cut: [] };
  }
  const pages = pagesOf(await deps.transfer.readExport(start, MAX_PAGES_ZIP_BYTES, deps.wire, signal));
  const units = unitsOf(job);
  const cut: PageUnit[] = [];
  if (job.format === 'pdf') {
    await savePdf(deps, job, units, pages, cut, signal);
    return { cut };
  }
  const images = zipEntries(renderedUnits(job, { render: deps.renderPng, refusal: 'fullShotTooLarge', limit: 'png' }, units, pages, cut, signal));
  if (units.length === 1) {
    let png: Uint8Array | undefined;
    for await (const image of images) png = image.bytes;
    job.saving();
    await deps.transfer.saveBytes(job.file, png!, signal);
    return { cut };
  }
  // the zip streams into the temp file as each image is rendered, so the export holds one image at a time
  await deps.transfer.saveStream(job.file, zipLimited(zipStream(images, deps.maxZipBytes ?? MAX_PNG_ZIP_BYTES), job.saving), signal);
  return { cut };
}
