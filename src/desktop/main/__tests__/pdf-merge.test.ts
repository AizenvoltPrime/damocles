import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, StandardFonts } from '@cantoo/pdf-lib';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pdfMergeWorkerOptions } from '../../../../esbuild.config.ts';
import { REPO_ROOT } from '../../../__mocks__/source-tree';
import { MAX_MERGED_PDF_BYTES } from '../../../shared/types/bundles';
import { MERGE_CHUNK_BYTES } from '../../pdf-merge-worker/protocol';
import { PdfMergeLimit, startPdfMerge, type PdfMerge, type PdfMeta } from '../design/pdf-merge';

// The merge runs the worker bundle as the app ships it, so it is tested through it.
let workDir: string;
let bundle: string;
const started: Worker[] = [];

beforeAll(async () => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-pdf-merge-'));
  bundle = path.join(workDir, 'pdf-merge-worker.js');
  await build({ ...pdfMergeWorkerOptions, absWorkingDir: REPO_ROOT, outfile: bundle, logLevel: 'silent' });
}, 60_000);

afterAll(async () => {
  await Promise.all(started.map((worker) => worker.terminate()));
  fs.rmSync(workDir, { recursive: true, force: true });
});

const start = (): Worker => {
  const worker = new Worker(bundle);
  started.push(worker);
  return worker;
};

/** A one-page PDF of `width` × `height` CSS px, at 0.75 pt each as Chromium prints it, with `lines` lines of text. */
async function pagePdf(width: number, height: number, label: string, lines = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([width * 0.75, height * 0.75]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let line = 0; line < lines; line++) page.drawText(`${label} line ${line}`, { x: 8, y: height * 0.75 - 16 - (line % 400) * 12, size: 10, font });
  return doc.save();
}

async function saved(merge: PdfMerge, meta: PdfMeta): Promise<{ bytes: Uint8Array; chunks: number[] }> {
  const parts: Uint8Array[] = [];
  for await (const chunk of merge.save(meta)) parts.push(chunk);
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return { bytes, chunks: parts.map((part) => part.byteLength) };
}

interface OutlineItem {
  readonly title: string;
  readonly page: number;
  readonly fit: string;
}

/** The outline's items, First to Next, each checked against its neighbours and its parent, with the index of its page. */
function outlineOf(doc: PDFDocument): { items: OutlineItem[]; count: number; pageMode: string } {
  const root = doc.catalog.lookup(PDFName.of('Outlines'), PDFDict);
  const rootRef = doc.catalog.get(PDFName.of('Outlines')) as PDFRef;
  const pages = doc.getPages().map((page) => page.ref);
  const items: OutlineItem[] = [];
  let ref = root.get(PDFName.of('First')) as PDFRef | undefined;
  let previous: PDFRef | undefined;
  while (ref) {
    const item = doc.context.lookup(ref, PDFDict);
    expect(item.get(PDFName.of('Parent'))).toBe(rootRef);
    expect(item.get(PDFName.of('Prev'))).toBe(previous);
    const dest = item.lookup(PDFName.of('Dest'), PDFArray);
    expect(dest.size()).toBe(2);
    const title = item.lookup(PDFName.of('Title'));
    expect(title).toBeInstanceOf(PDFHexString);
    items.push({ title: (title as PDFHexString).decodeText(), page: pages.indexOf(dest.get(0) as PDFRef), fit: String(dest.get(1)) });
    previous = ref;
    ref = item.get(PDFName.of('Next')) as PDFRef | undefined;
  }
  expect(root.get(PDFName.of('Last'))).toBe(previous);
  expect(String(root.get(PDFName.of('Type')))).toBe('/Outlines');
  return { items, count: (root.lookup(PDFName.of('Count'), PDFNumber)).asNumber(), pageMode: String(doc.catalog.get(PDFName.of('PageMode'))) };
}

const META: PdfMeta = { title: 'Κατάστημα v3', language: 'el', date: Date.UTC(2026, 10, 20, 9, 30) };
// the CSS size pagePdf(390, 800) prints
const PAGE = { width: 390, height: 800 };

describe('the PDF merge worker', () => {
  it('merges each page in order with its size, one bookmark each fitting its page, and the document metadata', async () => {
    const sizes = [[390, 1200], [1280, 16_384], [768, 1]] as const;
    const titles = ['Αρχική · Κινητό 390', 'Cart (empty) · Desktop 1280', 'Ταμείο (σφάλμα) · Tablet 768'];
    const merge = startPdfMerge(start, new AbortController().signal);
    for (const [index, [width, height]] of sizes.entries()) await merge.add(await pagePdf(width, height, `page ${index}`), titles[index]!, { width, height });
    const { bytes } = await saved(merge, META);
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe('%PDF-');
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(doc.getPageCount()).toBe(3);
    expect(doc.getPages().map((page) => { const box = page.getMediaBox(); return [box.width, box.height]; })).toEqual(sizes.map(([width, height]) => [width * 0.75, height * 0.75]));
    expect(outlineOf(doc)).toEqual({ items: titles.map((title, page) => ({ title, page, fit: '/Fit' })), count: 3, pageMode: '/UseOutlines' });
    expect(doc.getTitle()).toBe('Κατάστημα v3');
    const preferences = doc.catalog.lookup(PDFName.of('ViewerPreferences'), PDFDict);
    expect(String(preferences.get(PDFName.of('DisplayDocTitle')))).toBe('true');
    expect((doc.catalog.lookup(PDFName.of('Lang')) as PDFString).decodeText()).toBe('el');
    expect([doc.getCreator(), doc.getProducer(), doc.getAuthor()]).toEqual(['Damocles', 'Damocles', undefined]);
    expect([doc.getCreationDate()?.getTime(), doc.getModificationDate()?.getTime()]).toEqual([META.date, META.date]);
    expect(doc.catalog.get(PDFName.of('StructTreeRoot'))).toBeUndefined();
    expect(doc.catalog.get(PDFName.of('MarkInfo'))).toBeUndefined();
  });

  it("sets each page's box back to its CSS size from Chromium's rounded one, keeping its top left where Chromium drew from", async () => {
    // Chromium prints 390 × 2000 CSS px on a 293.04 × 1500.48 pt page: whole points, then 300 dpi device units
    const doc = await PDFDocument.create();
    doc.addPage([293.04, 1500.48]).drawText('top', { x: 0, y: 1490 });
    const merge = startPdfMerge(start, new AbortController().signal);
    await merge.add(await doc.save(), 'Rounded', { width: 390, height: 2000 });
    const [page] = (await PDFDocument.load((await saved(merge, META)).bytes)).getPages();
    const box = page!.getMediaBox();
    expect([box.x, box.width, box.y + box.height]).toEqual([0, 292.5, 1500.48]);
    expect(box.height).toBeCloseTo(1500, 9);
  });

  // A page main got over IPC is a Buffer viewing the channel's read pool; transferring that pool detached it under Node.
  it("transfers a copy of each page, leaving the caller's bytes and the buffer they view attached", async () => {
    const merge = startPdfMerge(start, new AbortController().signal);
    const page = await pagePdf(390, 800, 'view');
    const pool = new ArrayBuffer(page.byteLength + 16);
    const view = Buffer.from(pool, 8, page.byteLength);
    view.set(page);
    await merge.add(view, 'Pooled', PAGE);
    expect([pool.byteLength, view.byteLength]).toEqual([page.byteLength + 16, page.byteLength]);
    const whole = await pagePdf(390, 800, 'whole');
    await merge.add(whole, 'Whole', PAGE);
    expect(whole.byteLength).toBeGreaterThan(0);
    expect((await PDFDocument.load((await saved(merge, META)).bytes)).getPageCount()).toBe(2);
  });

  it('answers the saved PDF in pieces of at most MERGE_CHUNK_BYTES', async () => {
    const merge = startPdfMerge(start, new AbortController().signal);
    // every page draws its text again, so the merged PDF passes one piece
    const page = await pagePdf(1280, 16_384, 'tall', 4000);
    for (let index = 0; index < 40; index++) await merge.add(page.slice(), `Page ${index}`, { width: 1280, height: 16_384 });
    const { bytes, chunks } = await saved(merge, META);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((size) => size <= MERGE_CHUNK_BYTES)).toBe(true);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(40);
  });

  it('refuses pages that pass the merged bound before holding them, and a saved PDF past it, and ends the worker', async () => {
    const page = await pagePdf(390, 800, 'page');
    const early = startPdfMerge(start, new AbortController().signal, page.byteLength * 2);
    await early.add(page.slice(), 'One', PAGE);
    await early.add(page.slice(), 'Two', PAGE);
    const worker = started.at(-1)!;
    const exited = once(worker, 'exit');
    await expect(early.add(page.slice(), 'Three', PAGE)).rejects.toEqual(new PdfMergeLimit());
    await exited;
    await expect(early.add(page.slice(), 'Four', PAGE)).rejects.toEqual(new PdfMergeLimit());
    // the pages fit, but the outline and the document's own objects take the saved PDF past the bound
    const late = startPdfMerge(start, new AbortController().signal, page.byteLength);
    await late.add(page.slice(), 'Only', PAGE);
    await expect(saved(late, META)).rejects.toEqual(new PdfMergeLimit());
    expect(new PdfMergeLimit().message).toBe(`The merged PDF is larger than ${MAX_MERGED_PDF_BYTES / 1024 / 1024} MiB`);
  });

  it('terminates the worker when the export is cancelled, rejecting the request in flight with the reason', async () => {
    const cancel = new AbortController();
    const merge = startPdfMerge(start, cancel.signal);
    const worker = started.at(-1)!;
    const exited = once(worker, 'exit');
    const adding = merge.add(await pagePdf(390, 800, 'page'), 'Page', PAGE);
    cancel.abort(new Error('Cancel'));
    await expect(adding).rejects.toThrow('Cancel');
    await exited;
    await expect(merge.add(await pagePdf(390, 800, 'page'), 'Again', PAGE)).rejects.toThrow('Cancel');
  });

  it('terminates the worker on close, and starts none for a cancelled export', async () => {
    const merge = startPdfMerge(start, new AbortController().signal);
    const exited = once(started.at(-1)!, 'exit');
    merge.close();
    await exited;
    await expect(merge.add(await pagePdf(390, 800, 'page'), 'Page', PAGE)).rejects.toThrow('The PDF merge ended');
    const count = started.length;
    const cancelled = new AbortController();
    cancelled.abort(new Error('Cancel'));
    expect(() => startPdfMerge(start, cancelled.signal)).toThrow('Cancel');
    expect(started).toHaveLength(count);
  });

  it('fails a page that is not a PDF it can read', async () => {
    const merge = startPdfMerge(start, new AbortController().signal);
    await expect(merge.add(new TextEncoder().encode('%PDF-1.7 not really'), 'Broken', PAGE)).rejects.toThrow(/^The PDF merge failed: /);
  });

  // The acceptance's 1,024-page merge: main's thread only posts pages and writes pieces, so its event loop never blocks near
  // the 1 s a [stall] needs (docs/perf.md).
  it('merges 1,024 pages without blocking the calling thread', async () => {
    const page = await pagePdf(1280, 2400, 'Αρχική', 120);
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    const merge = startPdfMerge(start, new AbortController().signal);
    for (let index = 0; index < 1024; index++) await merge.add(page.slice(), `Οθόνη ${index} · Desktop 1280`, { width: 1280, height: 2400 });
    const { bytes } = await saved(merge, META);
    delay.disable();
    expect(bytes.byteLength).toBeGreaterThan(1024 * page.byteLength * 0.5);
    expect(delay.max / 1e6).toBeLessThan(1000);
  }, 180_000);
});
