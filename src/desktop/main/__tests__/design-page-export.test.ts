import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLE_LIMITS, openZip, writeZip } from '../../../core/bundles';
import type { DesignPagesProgress, DesignVersionScreen } from '../../../shared/types/bundles';
import { ArtifactTransfer } from '../artifacts/artifact-transfer';
import { RenderRefused } from '../design/design-renderer-protocol';
import { exportPagesToFile, exportUnitName, PageExportLimit, type PageExportDeps, type PageImage, type PagePdf, type PageUnit, type PdfJob, type PngJob } from '../design/design-page-export';
import { PdfMergeLimit, type PdfMerge, type PdfMeta } from '../design/pdf-merge';

const DESIGN = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.design';
const TRANSFER = '0123456789abcdef0123456789abcdef';
const HOME: DesignVersionScreen = { id: 'S1-home:0123456789ab', stem: 'S1-home', title: 'Home', states: [] };
const CART: DesignVersionScreen = { id: 'S2-cart:0123456789ab', stem: 'S2-cart', title: 'Cart', states: ['empty'] };
const ROOT = 'shop-v3';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'damocles-page-export-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const files = async (): Promise<string[]> => (await fs.readdir(dir)).sort();

/** Core's pages zip: the index and each page, its bytes naming the page. */
async function pagesZip(names: readonly string[]): Promise<Uint8Array> {
  return writeZip([{ name: `${ROOT}/index.html`, bytes: text('<ul></ul>') }, ...names.map((name) => ({ name: `${ROOT}/screens/${name}.html`, bytes: text(`<html>${name}</html>`) }))]);
}

interface World {
  readonly deps: PageExportDeps;
  readonly renders: [string, number][];
  readonly events: string[];
  readonly ended: string[];
}

function setUp(held: Uint8Array, render?: (html: string, width: number, signal: AbortSignal) => Promise<PageImage>, overrides: Partial<PageExportDeps> = {}): World {
  const renders: [string, number][] = [];
  const events: string[] = [];
  const ended: string[] = [];
  const progress: ((event: DesignPagesProgress) => void)[] = [];
  const deps: PageExportDeps = {
    transfer: new ArtifactTransfer({ platform: process.platform, log: () => undefined }),
    exportPages: vi.fn(async (params) => {
      for (const listener of progress) listener({ exportId: params.exportId, built: 3, total: 3, page: 'Cart' });
      return { transferId: TRANSFER, size: held.byteLength, fileName: 'shop-v3-html.zip' };
    }),
    onProgress: (listener) => {
      progress.push(listener);
      return { dispose: () => progress.splice(progress.indexOf(listener), 1) };
    },
    wire: { chunk: async () => ({ bytes: held }), end: async (id) => void ended.push(id) },
    renderPng: async (html, width, signal) => {
      const page = new TextDecoder().decode(html);
      renders.push([page, width]);
      return render ? render(page, width, signal) : { png: text(`${page}@${width}`), cut: false };
    },
    renderPdf: async () => {
      throw new Error('No PDF in this test');
    },
    mergePdf: () => {
      throw new Error('No PDF merge in this test');
    },
    ...overrides,
  };
  return { deps, renders, events, ended };
}

function job(world: World, file: string, overrides: Partial<PngJob> = {}): PngJob {
  const label = (unit: PageUnit | undefined): string => (unit ? `${unit.title}${unit.state ? ` (${unit.state})` : ''} · ${unit.width}` : '-');
  return {
    format: 'png', designId: DESIGN, version: 3, screens: [HOME.id, CART.id], includeStates: true, pages: [HOME, CART], sizes: [390, 1280], file,
    building: (built, total, page) => world.events.push(`building ${built}/${total} ${page}`),
    rendering: (rendered, total, unit) => world.events.push(`rendering ${rendered}/${total} ${label(unit)}`),
    saving: () => world.events.push('saving'),
    ...overrides,
  };
}

describe('a design exported as images', () => {
  it('renders each page core built at each size, in order, and streams them into a stored zip named by screen, state and width', async () => {
    const world = setUp(await pagesZip(['S1-home', 'S2-cart', 'S2-cart.empty']));
    const file = path.join(dir, 'shop-v3-png.zip');
    expect(await exportPagesToFile(world.deps, job(world, file), new AbortController().signal)).toEqual({ cut: [] });
    expect(world.deps.exportPages).toHaveBeenCalledWith({ designId: DESIGN, version: 3, screens: [HOME.id, CART.id], includeStates: true, exportId: expect.stringMatching(/^[0-9a-f]{32}$/) }, expect.any(AbortSignal));
    const order = [['S1-home', 390], ['S1-home', 1280], ['S2-cart', 390], ['S2-cart', 1280], ['S2-cart.empty', 390], ['S2-cart.empty', 1280]] as const;
    expect(world.renders).toEqual(order.map(([name, width]) => [`<html>${name}</html>`, width]));
    const zip = new Uint8Array(await fs.readFile(file));
    const names = order.map(([name, width]) => `${name}-${width}.png`);
    expect(openZip(zip, BUNDLE_LIMITS).entries.map((entry) => [entry.name, entry.method])).toEqual(names.map((name) => [name, 0]));
    const entries = unzipSync(zip);
    expect(new TextDecoder().decode(entries['S2-cart.empty-1280.png'])).toBe('<html>S2-cart.empty</html>@1280');
    expect(world.events).toEqual([
      'building 3/3 Cart',
      'rendering 0/6 Home · 390',
      'rendering 1/6 Home · 1280',
      'rendering 2/6 Cart · 390',
      'rendering 3/6 Cart · 1280',
      'rendering 4/6 Cart (empty) · 390',
      'rendering 5/6 Cart (empty) · 1280',
      'rendering 6/6 -',
      'saving',
    ]);
    expect(world.ended).toEqual([TRANSFER]);
    expect(await files()).toEqual(['shop-v3-png.zip']);
  });

  it('saves one unit as that PNG itself', async () => {
    const world = setUp(await pagesZip(['S1-home']));
    const file = path.join(dir, 'shop-v3-S1-home-768.png');
    await exportPagesToFile(world.deps, job(world, file, { screens: [HOME.id], pages: [HOME], sizes: [768] }), new AbortController().signal);
    expect(await fs.readFile(file, 'utf8')).toBe('<html>S1-home</html>@768');
    expect(await files()).toEqual(['shop-v3-S1-home-768.png']);
  });

  it('names each unit a screen taller than the height limit was cut in', async () => {
    const world = setUp(await pagesZip(['S1-home', 'S2-cart']), async (page, width) => ({ png: text(page), cut: page.includes('cart') && width === 390 }));
    const made = await exportPagesToFile(world.deps, job(world, path.join(dir, 'shop.zip'), { includeStates: false }), new AbortController().signal);
    expect(made).toEqual({ cut: [{ stem: 'S2-cart', title: 'Cart', width: 390 }] });
  });

  it('ends with the PNG limit named when one image is past it, and leaves no file', async () => {
    const world = setUp(await pagesZip(['S1-home', 'S2-cart']), async (page) => {
      if (page.includes('cart')) throw new RenderRefused('fullShotTooLarge');
      return { png: text(page), cut: false };
    });
    const made = exportPagesToFile(world.deps, job(world, path.join(dir, 'shop.zip'), { includeStates: false }), new AbortController().signal);
    await expect(made).rejects.toEqual(new PageExportLimit('png'));
    expect(await files()).toEqual([]);
  });

  it('ends with the zip limit named when the images pass it, and leaves no file', async () => {
    const world = setUp(await pagesZip(['S1-home', 'S2-cart']), undefined, { maxZipBytes: 400 });
    const made = exportPagesToFile(world.deps, job(world, path.join(dir, 'shop.zip'), { includeStates: false }), new AbortController().signal);
    await expect(made).rejects.toEqual(new PageExportLimit('zip'));
    expect(await files()).toEqual([]);
  });

  it('stops the render in hand when cancelled and leaves no file, not even the temp file', async () => {
    const cancel = new AbortController();
    let renderSignal: AbortSignal | undefined;
    const world = setUp(await pagesZip(['S1-home', 'S2-cart']), (page, _width, signal) => {
      if (page.includes('home')) return Promise.resolve({ png: text(page), cut: false });
      renderSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        cancel.abort(new Error('Cancel'));
      });
    });
    await expect(exportPagesToFile(world.deps, job(world, path.join(dir, 'shop.zip'), { includeStates: false }), cancel.signal)).rejects.toThrow('Cancel');
    expect(renderSignal?.aborted).toBe(true);
    expect(await files()).toEqual([]);
  });

  it('fails when core\'s zip lacks a page the export asked for', async () => {
    const world = setUp(await pagesZip(['S1-home']));
    await expect(exportPagesToFile(world.deps, job(world, path.join(dir, 'shop.zip'), { includeStates: false }), new AbortController().signal)).rejects.toThrow('The export holds no page S2-cart');
    expect(await files()).toEqual([]);
  });

  it('finds a page whose screen name is not ASCII, which core\'s zip names in UTF-8', async () => {
    const greek: DesignVersionScreen = { id: 'S1-αρχική:0123456789ab', stem: 'S1-αρχική', title: 'Αρχική', states: [] };
    const world = setUp(await pagesZip(['S1-αρχική']));
    const file = path.join(dir, 'shop-v3-png.zip');
    await exportPagesToFile(world.deps, job(world, file, { screens: [greek.id], pages: [greek], sizes: [390, 1280] }), new AbortController().signal);
    expect(world.renders).toEqual([['<html>S1-αρχική</html>', 390], ['<html>S1-αρχική</html>', 1280]]);
    expect(Object.keys(unzipSync(new Uint8Array(await fs.readFile(file))))).toEqual(['S1-αρχική-390.png', 'S1-αρχική-1280.png']);
  });

  it('names a unit by its screen\'s stem, its state when not the default, and its width', () => {
    expect(exportUnitName({ stem: 'S1-home', title: 'Home', width: 390 })).toBe('S1-home-390.png');
    expect(exportUnitName({ stem: 'S2-cart', title: 'Cart', state: 'empty', width: 1280 })).toBe('S2-cart.empty-1280.png');
  });
});

/** A merge that records what it was given and saves the pages' bytes back to back, in `chunks` pieces. */
function fakeMerge(options: { readonly refuseAt?: number; readonly chunks?: number } = {}) {
  const added: [string, string][] = [];
  const saved: PdfMeta[] = [];
  const sizes: [number, number][] = [];
  let closed = 0;
  const merge = (signal: AbortSignal): PdfMerge => ({
    add: async (pdf, bookmark, size) => {
      signal.throwIfAborted();
      added.push([new TextDecoder().decode(pdf), bookmark]);
      sizes.push([size.width, size.height]);
    },
    save: async function* (meta) {
      saved.push(meta);
      if (options.refuseAt !== undefined && added.length >= options.refuseAt) throw new PdfMergeLimit();
      const whole = added.map(([pdf]) => pdf).join('|');
      const size = Math.ceil(whole.length / (options.chunks ?? 1));
      for (let at = 0; at < whole.length; at += size) yield text(whole.slice(at, at + size));
    },
    close: () => {
      closed++;
    },
  });
  return { merge, added, saved, sizes, closed: () => closed };
}

function pdfJob(world: World, file: string, overrides: Partial<PdfJob> = {}): PdfJob {
  const label = (unit: PageUnit | undefined): string => (unit ? `${unit.title}${unit.state ? ` (${unit.state})` : ''} · ${unit.width}` : '-');
  return {
    format: 'pdf', designId: DESIGN, version: 3, screens: [HOME.id, CART.id], includeStates: true, pages: [HOME, CART], sizes: [390, 1280], file,
    title: 'Shop v3', language: 'el',
    bookmark: (unit) => `${unit.title}${unit.state ? ` (${unit.state})` : ''} · W${unit.width}`,
    building: (built, total, page) => world.events.push(`building ${built}/${total} ${page}`),
    rendering: (rendered, total, unit) => world.events.push(`rendering ${rendered}/${total} ${label(unit)}`),
    saving: () => world.events.push('saving'),
    ...overrides,
  };
}

describe('a design exported as a PDF', () => {
  const printed = (render?: (page: string, width: number, signal: AbortSignal) => Promise<PagePdf>) => ({
    renderPdf: async (html: Uint8Array, width: number, signal: AbortSignal): Promise<PagePdf> => {
      const page = new TextDecoder().decode(html);
      return render ? render(page, width, signal) : { pdf: text(`%PDF-${page}@${width}`), cssHeight: 100 * width, cut: false };
    },
  });

  it('prints each page core built at each size in order, merges them with a bookmark each, and saves the merged file', async () => {
    const merge = fakeMerge({ chunks: 3 });
    const world = setUp(await pagesZip(['S1-home', 'S2-cart', 'S2-cart.empty']), undefined, { ...printed(), mergePdf: merge.merge });
    const file = path.join(dir, 'shop-v3.pdf');
    const before = Date.now();
    expect(await exportPagesToFile(world.deps, pdfJob(world, file), new AbortController().signal)).toEqual({ cut: [] });
    const order = [['S1-home', 390], ['S1-home', 1280], ['S2-cart', 390], ['S2-cart', 1280], ['S2-cart.empty', 390], ['S2-cart.empty', 1280]] as const;
    expect(merge.added.map(([pdf]) => pdf)).toEqual(order.map(([name, width]) => `%PDF-<html>${name}</html>@${width}`));
    expect(merge.added.map(([, bookmark]) => bookmark)).toEqual(['Home · W390', 'Home · W1280', 'Cart · W390', 'Cart · W1280', 'Cart (empty) · W390', 'Cart (empty) · W1280']);
    // each page's box is its width and the height it printed at
    expect(merge.sizes).toEqual(order.map(([, width]) => [width, 100 * width]));
    expect(merge.saved).toEqual([{ title: 'Shop v3', language: 'el', date: expect.any(Number) }]);
    expect(merge.saved[0]!.date).toBeGreaterThanOrEqual(before);
    expect(await fs.readFile(file, 'utf8')).toBe(merge.added.map(([pdf]) => pdf).join('|'));
    expect(world.events).toEqual([
      'building 3/3 Cart',
      'rendering 0/6 Home · 390',
      'rendering 1/6 Home · 1280',
      'rendering 2/6 Cart · 390',
      'rendering 3/6 Cart · 1280',
      'rendering 4/6 Cart (empty) · 390',
      'rendering 5/6 Cart (empty) · 1280',
      'rendering 6/6 -',
      'saving',
    ]);
    expect(merge.closed()).toBe(1);
    expect(world.renders).toEqual([]);
    expect(await files()).toEqual(['shop-v3.pdf']);
  });

  it('merges one unit too, so its one page keeps its bookmark and the document its title', async () => {
    const merge = fakeMerge();
    const world = setUp(await pagesZip(['S1-home']), undefined, { ...printed(), mergePdf: merge.merge });
    const file = path.join(dir, 'shop-v3.pdf');
    await exportPagesToFile(world.deps, pdfJob(world, file, { screens: [HOME.id], pages: [HOME], sizes: [768] }), new AbortController().signal);
    expect(merge.added).toEqual([['%PDF-<html>S1-home</html>@768', 'Home · W768']]);
    expect(merge.saved).toHaveLength(1);
  });

  it('names each unit a screen taller than the height limit was cut in', async () => {
    const merge = fakeMerge();
    const world = setUp(await pagesZip(['S1-home', 'S2-cart']), undefined, { ...printed(async (page, width) => ({ pdf: text('%PDF-'), cssHeight: 1, cut: page.includes('cart') && width === 1280 })), mergePdf: merge.merge });
    const made = await exportPagesToFile(world.deps, pdfJob(world, path.join(dir, 'shop.pdf'), { includeStates: false }), new AbortController().signal);
    expect(made).toEqual({ cut: [{ stem: 'S2-cart', title: 'Cart', width: 1280 }] });
  });

  it('ends with the page limit named when one page prints past it, closes the merge and leaves no file', async () => {
    const merge = fakeMerge();
    const world = setUp(await pagesZip(['S1-home', 'S2-cart']), undefined, {
      ...printed(async (page) => {
        if (page.includes('cart')) throw new RenderRefused('pdfTooLarge');
        return { pdf: text('%PDF-'), cssHeight: 1, cut: false };
      }),
      mergePdf: merge.merge,
    });
    await expect(exportPagesToFile(world.deps, pdfJob(world, path.join(dir, 'shop.pdf'), { includeStates: false }), new AbortController().signal)).rejects.toEqual(new PageExportLimit('pdfPage'));
    expect(merge.closed()).toBe(1);
    expect(await files()).toEqual([]);
  });

  it('ends with the merged limit named when the merge refuses, and leaves no file, not even the temp file', async () => {
    const merge = fakeMerge({ refuseAt: 1 });
    const world = setUp(await pagesZip(['S1-home', 'S2-cart']), undefined, { ...printed(), mergePdf: merge.merge });
    await expect(exportPagesToFile(world.deps, pdfJob(world, path.join(dir, 'shop.pdf'), { includeStates: false }), new AbortController().signal)).rejects.toEqual(new PageExportLimit('pdf'));
    expect(merge.closed()).toBe(1);
    expect(await files()).toEqual([]);
  });

  it('stops the print in hand and the merge when cancelled, and leaves no file', async () => {
    const cancel = new AbortController();
    const merge = fakeMerge();
    let mergeSignal: AbortSignal | undefined;
    const world = setUp(await pagesZip(['S1-home', 'S2-cart']), undefined, {
      ...printed((page, _width, signal) => {
        if (page.includes('home')) return Promise.resolve({ pdf: text('%PDF-'), cssHeight: 1, cut: false });
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          cancel.abort(new Error('Cancel'));
        });
      }),
      mergePdf: (signal) => {
        mergeSignal = signal;
        return merge.merge(signal);
      },
    });
    await expect(exportPagesToFile(world.deps, pdfJob(world, path.join(dir, 'shop.pdf'), { includeStates: false }), cancel.signal)).rejects.toThrow('Cancel');
    expect(mergeSignal?.aborted).toBe(true);
    expect(merge.closed()).toBe(1);
    expect(await files()).toEqual([]);
  });
});
