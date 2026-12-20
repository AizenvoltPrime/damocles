import * as fs from 'node:fs';
import * as path from 'node:path';
import { deflateSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { englishText } from '../../../shared/localized-text';
import { MAX_BUNDLE_FILE_NAME_CHARS, MAX_DESIGN_BUNDLE_TITLE_CHARS, MAX_EXPORT_STATES, type DesignVersionList } from '../../../shared/types/bundles';
import type { DesignResultDecision } from '../../../shared/types/design';
import { BUNDLE_LIMITS, openZip } from '../../bundles';
import { designVersionList, exportDesignBundle } from '../design-bundle';
import { designContentHash, storeDesignFiles } from '../design-files';
import { exportDesignPages, versionPageFacts, type DesignPagesOptions } from '../design-pages';
import { designFolderOf, designStateDirOf, MAX_DESIGN_DOC_BYTES, MAX_SCREEN_BYTES } from '../design-paths';
import { commitDesignVersion, probeDesignVersion, readVersionRecord, type DesignVersionRecord } from '../design-state';
import { versionFiles } from '../version-files';
import { clearDesigns } from './design-harness';

const limits = vi.hoisted(() => ({ zipBytes: undefined as number | undefined, pages: undefined as number | undefined, unpacked: undefined as number | undefined, parses: 0 }));
vi.mock('../../../shared/types/bundles', async (actual) => {
  const real = await actual<typeof import('../../../shared/types/bundles')>();
  return { ...real, get MAX_PAGES_ZIP_BYTES() { return limits.zipBytes ?? real.MAX_PAGES_ZIP_BYTES; }, get MAX_EXPORT_PAGES() { return limits.pages ?? real.MAX_EXPORT_PAGES; } };
});
vi.mock('../../bundles', async (actual) => {
  const real = await actual<typeof import('../../bundles')>();
  return { ...real, BUNDLE_LIMITS: { ...real.BUNDLE_LIMITS, get uncompressedBytes() { return limits.unpacked ?? real.BUNDLE_LIMITS.uncompressedBytes; } } };
});
vi.mock('../design-preview', async (actual) => {
  const real = await actual<typeof import('../design-preview')>();
  return { ...real, screenFactsOf: (bytes: Uint8Array) => { limits.parses++; return real.screenFactsOf(bytes); } };
});

const CHAT = '0190a0b1-0000-7000-8000-000000000801';
const DESIGN = `${CHAT}.design`;
const DESIGNER = { sessionId: 'design-a', stillCurrent: () => true };
const STATIC: DesignResultDecision[] = [{ id: 'D1', title: 'Fidelity', chosen: 'Static mockup' }];
const INTERACTIVE: DesignResultDecision[] = [{ id: 'D1', title: 'Fidelity', chosen: 'Interactive prototype' }];

const write = (relPath: string, content: string | Uint8Array): void => {
  const file = path.join(designFolderOf(DESIGN), ...relPath.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** Stamps the folder's content as the next version, as an approved FinishDesign does. */
async function finish(decisions: readonly DesignResultDecision[] = STATIC, title = 'Shop'): Promise<DesignVersionRecord> {
  const stateDir = designStateDirOf(DESIGN);
  const folder = designFolderOf(DESIGN);
  const contentHash = await designContentHash(folder);
  const probe = await probeDesignVersion(stateDir, DESIGNER, contentHash, decisions);
  if (probe.kind === 'reuse') return probe.record;
  return commitDesignVersion(stateDir, DESIGNER, probe, (store) => storeDesignFiles(folder, store, contentHash), (version) => ({
    schemaVersion: 1, version, designId: DESIGN, title, sessionId: DESIGNER.sessionId, toolCallId: `call-${version}`, contentHash,
    decisions: [...decisions], screens: ['S1', 'S2'], check: { errors: 0, warnings: [] }, journeys: [], summary: `Version ${version}.`, changedSinceLast: [],
    finishedAt: '2026-11-28T12:00:00.000Z',
  }));
}

const HOME = (heading: string): string => [
  '<!doctype html><html lang="en" data-ds-screen="S1" data-ds-states="default"><head><title>Home</title><link rel="stylesheet" href="../tokens.css"></head>',
  `<body><h1>${heading}</h1><a href="S2-cart.html">Cart</a><a href="S3-checkout.html">Checkout</a><img src="../assets/logo.svg" alt=""></body></html>`,
].join('');
const CART = '<!doctype html><html lang="en" data-ds-screen="S2" data-ds-states="default empty error"><head><title>Cart</title></head><body><p data-ds-state-only="default">3 items</p><p data-ds-state-only="empty">Your cart is empty</p><p data-ds-state-only="error">Could not load</p><a href="S1-home.html">Home</a></body></html>';

/** A shop design: Home and Cart (empty and error states), finished as v1, then Home changed and finished as v2. */
async function shop(): Promise<void> {
  write('design.md', '---\napp: Shop\nviewports:\n  primary: lg\n  checked: [base, md, lg]\n---\n# Shop');
  write('inventory.json', JSON.stringify({ schemaVersion: 1, stack: 'vue', tokens: null, breakpoints: { source: 'tailwind', values: { md: 768, lg: 1280 } }, components: [], screens: [], types: [] }));
  write('tokens.css', ':root{--accent:#0aa}');
  write('assets/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  write('screens/S1-home.html', HOME('Welcome v1'));
  write('screens/S2-cart.html', CART);
  await finish();
  write('screens/S1-home.html', HOME('Welcome v2'));
  await finish();
}

const options = (version: number, screens: readonly string[], extra: Partial<DesignPagesOptions> = {}): DesignPagesOptions => ({
  version, screens, includeStates: false, onProgress: () => undefined, signal: new AbortController().signal, ...extra,
});

async function facts(): Promise<DesignVersionList> {
  return versionPageFacts(DESIGN, await designVersionList(DESIGN));
}

/** The screen ids version `version` lists, by stem. */
async function idsOf(version: number): Promise<Record<string, string>> {
  const list = await facts();
  const choice = list.versions.find((entry) => entry.version === version)!;
  if ('unavailable' in choice) throw new Error('unavailable');
  return Object.fromEntries(choice.pages!.screens.map((id) => [list.screens!.find((screen) => screen.id === id)!.stem, id]));
}

async function exported(version: number, stems: readonly string[], extra: Partial<DesignPagesOptions> = {}): Promise<Map<string, string>> {
  const ids = await idsOf(version);
  const made = await exportDesignPages(DESIGN, options(version, stems.map((stem) => ids[stem]!), extra));
  if ('refused' in made) throw new Error(englishText(made.refused));
  const zip = openZip(made.bytes, BUNDLE_LIMITS);
  const entries = new Map<string, string>();
  for (const name of zip.names) entries.set(name, Buffer.from((await zip.read(name, 64 * 1024 * 1024))!).toString('utf8'));
  return entries;
}

async function refused(version: number, ids: readonly string[], extra: Partial<DesignPagesOptions> = {}): Promise<string> {
  const made = await exportDesignPages(DESIGN, options(version, ids, extra));
  if (!('refused' in made)) throw new Error('not refused');
  return englishText(made.refused);
}

beforeEach(() => {
  clearDesigns();
  Object.assign(limits, { zipBytes: undefined, pages: undefined, unpacked: undefined, parses: 0 });
});

const objectFile = (sha256: string): string => path.join(designStateDirOf(DESIGN), 'versions', 'objects', sha256);
const sha256Of = (record: DesignVersionRecord, relPath: string): string => record.files![relPath]!.sha256;

/** Drops `files` from version `version`'s record, as a version finished before Damocles kept version files has none. */
function predatingFiles(version: number): void {
  const file = path.join(designStateDirOf(DESIGN), 'versions', `v${version}.json`);
  const { files: _dropped, ...legacy } = JSON.parse(fs.readFileSync(file, 'utf8')) as DesignVersionRecord;
  fs.writeFileSync(file, JSON.stringify(legacy));
}

const READ_ALL = { bytes: Number.MAX_SAFE_INTEGER, refusal: () => ({ message: 'never' }) };

describe('a design version\'s page facts', () => {
  it('lists each version\'s screens in design order, their states but default, and its sizes with the primary one as the main size', async () => {
    await shop();
    const list = await facts();
    const [v1, v2] = list.versions;
    if (!v1 || !v2 || 'unavailable' in v1 || 'unavailable' in v2) throw new Error('unavailable');
    expect(v2.pages!.sizes).toEqual([{ name: 'base', width: 390 }, { name: 'md', width: 768 }, { name: 'lg', width: 1280 }]);
    expect(v2.pages!.mainSize).toBe(1280);
    const screens = v2.pages!.screens.map((id) => list.screens!.find((screen) => screen.id === id));
    expect(screens.map((screen) => screen && { stem: screen.stem, title: screen.title, states: screen.states })).toEqual([
      { stem: 'S1-home', title: 'Home', states: [] },
      { stem: 'S2-cart', title: 'Cart', states: ['empty', 'error'] },
    ]);
    // a screen whose facts are the same in both versions is one row of the table
    expect(v1.pages!.screens).toEqual(v2.pages!.screens);
    expect(list.screens).toHaveLength(2);
  });

  it('keeps a screen whose title changed as a row of its own, so each version counts its own states', async () => {
    await shop();
    write('screens/S2-cart.html', CART.replace('<title>Cart</title>', '<title>Basket</title>').replace('default empty error', 'default'));
    await finish();
    const list = await facts();
    expect(list.screens!.filter((screen) => screen.stem === 'S2-cart').map((screen) => [screen.title, screen.states])).toEqual([['Cart', ['empty', 'error']], ['Basket', []]]);
  });

  it('falls back to 1280 as the main size and base as the only checked width without design.md or breakpoints', async () => {
    write('screens/S1-home.html', '<html><body></body></html>');
    await finish();
    const [v1] = (await facts()).versions;
    if (!v1 || 'unavailable' in v1) throw new Error('unavailable');
    expect(v1.pages).toEqual({ screens: [expect.stringMatching(/^S1-home:/)], sizes: [{ name: 'base', width: 390 }, { name: '', width: 1280 }], mainSize: 1280 });
  });

  it('keeps at most 31 states besides default, also when the 32 a screen keeps leave default out', async () => {
    const states = Array.from({ length: 32 }, (_, at) => `a${at + 1}`);
    write('screens/S1-home.html', `<html data-ds-screen="S1" data-ds-states="${states.join(' ')} default"><head><title>Home</title></head></html>`);
    await finish();
    expect((await facts()).screens!.map((screen) => screen.states)).toEqual([states.slice(0, MAX_EXPORT_STATES)]);
  });

  it('titles a screen with no <title> by its file\'s stem, bounded as a title', async () => {
    const stem = 'x'.repeat(MAX_DESIGN_BUNDLE_TITLE_CHARS + 10);
    write(`screens/${stem}.html`, '<html><body></body></html>');
    await finish();
    const [screen] = (await facts()).screens!;
    expect([screen!.stem, screen!.title]).toEqual([stem, 'x'.repeat(MAX_DESIGN_BUNDLE_TITLE_CHARS)]);
  });

  it('lists only the screens it can build: none spelled other than .html, none past 2 MiB, and no design.md past its bound', async () => {
    write('design.md', `---\nviewports:\n  primary: 768\n---\n${'x'.repeat(MAX_DESIGN_DOC_BYTES)}`);
    write('screens/S1-home.html', HOME('Welcome'));
    write('screens/S2-upper.HTML', CART);
    write('screens/S3-big.html', `<html><head><title>Big</title></head><body>${'x'.repeat(MAX_SCREEN_BYTES)}</body></html>`);
    await finish();
    const list = await facts();
    expect(list.screens!.map((screen) => screen.stem)).toEqual(['S1-home']);
    const [v1] = list.versions;
    if (!v1 || 'unavailable' in v1) throw new Error('unavailable');
    expect(v1.pages!.mainSize).toBe(1280);
  });

  it('reads each screen object once, however many versions hold it', async () => {
    await shop();
    limits.parses = 0;
    await facts();
    // Home v1, Home v2 and the one Cart both versions share
    expect(limits.parses).toBe(3);
  });

  it('gives no pages to a version whose screen object is damaged or gone, which then exports as a bundle only', async () => {
    await shop();
    const v2 = await readVersionRecord(designStateDirOf(DESIGN), 2);
    const listed = await designVersionList(DESIGN);
    fs.rmSync(objectFile(sha256Of(v2, 'screens/S1-home.html')));
    const gone = await versionPageFacts(DESIGN, listed);
    expect(gone.versions.map((choice) => 'pages' in choice)).toEqual([true, false]);
    fs.writeFileSync(objectFile(sha256Of(v2, 'screens/S1-home.html')), deflateSync(Buffer.from('not the screen')));
    const damaged = await facts();
    expect(damaged.versions.map((choice) => ('unavailable' in choice ? 'unavailable' : 'pages' in choice))).toEqual([true, false]);
  });

  it('reads the pages of the latest version that predates version files from the folder while it holds exactly that version', async () => {
    await shop();
    predatingFiles(1);
    predatingFiles(2);
    const list = await facts();
    expect(list.versions.map((choice) => ('unavailable' in choice ? englishText(choice.unavailable) : choice.pages?.screens.length))).toEqual(['Finished before Damocles kept version files', 2]);
    expect((await exported(2, ['S1-home'])).get('shop-v2/screens/S1-home.html')).toContain('Welcome v2');
  });
});

describe('a version\'s files', () => {
  it('stop between objects once the signal aborts', async () => {
    await shop();
    const record = await readVersionRecord(designStateDirOf(DESIGN), 2);
    const controller = new AbortController();
    controller.abort();
    await expect(versionFiles(DESIGN, record, true, false, () => true, READ_ALL, controller.signal)).rejects.toThrow(/aborted/i);
    await expect(exportDesignBundle(DESIGN, { version: 2, includeReferences: false, appVersion: '3.8.0', now: 1, signal: controller.signal })).rejects.toThrow(/aborted/i);
  });

  it('refuse a damaged object with why, for pages and for a bundle alike', async () => {
    await shop();
    const v2 = await readVersionRecord(designStateDirOf(DESIGN), 2);
    fs.writeFileSync(objectFile(sha256Of(v2, 'tokens.css')), deflateSync(Buffer.from('not the tokens')));
    const ids = await idsOf(2);
    expect(await refused(2, [ids['S1-home']!])).toBe('The files of this version are damaged.');
    const bundle = await exportDesignBundle(DESIGN, { version: 2, includeReferences: false, appVersion: '3.8.0', now: 1 });
    expect('refused' in bundle && englishText(bundle.refused)).toBe('The files of this version are damaged.');
  });
});

describe('exporting a version as HTML pages', () => {
  it('builds an older version from its own stored files after the folder changed', async () => {
    await shop();
    write('screens/S1-home.html', HOME('Folder now'));
    write('tokens.css', ':root{--accent:#f00}');
    const pages = await exported(1, ['S1-home']);
    const home = pages.get('shop-v1/screens/S1-home.html')!;
    expect(home).toContain('Welcome v1');
    expect(home).toContain(`data:text/css;base64,${Buffer.from(':root{--accent:#0aa}').toString('base64')}`);
    expect((await exported(2, ['S1-home'])).get('shop-v2/screens/S1-home.html')).toContain('Welcome v2');
  });

  it('lays out the zip as the index and one page per screen and state, and links between them work unchanged', async () => {
    await shop();
    const pages = await exported(2, ['S1-home', 'S2-cart'], { includeStates: true });
    expect([...pages.keys()]).toEqual(['shop-v2/index.html', 'shop-v2/screens/S1-home.html', 'shop-v2/screens/S2-cart.html', 'shop-v2/screens/S2-cart.empty.html', 'shop-v2/screens/S2-cart.error.html']);
    expect(pages.get('shop-v2/screens/S1-home.html')).toContain('<a href="S2-cart.html">Cart</a>');
    // a screen left out of the export keeps its link as written
    expect(pages.get('shop-v2/screens/S1-home.html')).toContain('<a href="S3-checkout.html">Checkout</a>');
    expect(pages.get('shop-v2/screens/S2-cart.html')).toContain('<a href="S1-home.html">Home</a>');
    const index = pages.get('shop-v2/index.html')!;
    for (const href of ['screens/S1-home.html', 'screens/S2-cart.html', 'screens/S2-cart.empty.html', 'screens/S2-cart.error.html']) expect(index).toContain(`href="${href}"`);
  });

  it('marks each page with its state and shows only that state\'s blocks', async () => {
    await shop();
    const pages = await exported(2, ['S2-cart'], { includeStates: true });
    for (const [file, state] of [['S2-cart.html', 'default'], ['S2-cart.empty.html', 'empty'], ['S2-cart.error.html', 'error']] as const) {
      const page = pages.get(`shop-v2/screens/${file}`)!;
      expect(/<html [^>]*>/.exec(page)![0]).toContain(` data-damocles-state="${state}"`);
      expect(page).toContain(`<style>html [data-ds-state-only]:not([data-ds-state-only~="${state}"]) { display: none !important; }</style>`);
    }
  });

  it('puts its preview\'s policy first in each page\'s head with the network off: no scripts for a static design, inline and data: ones for an interactive one', async () => {
    await shop();
    const head = (page: string): string => page.slice(page.indexOf('<head>') + '<head>'.length);
    const staticPage = (await exported(2, ['S1-home'])).get('shop-v2/screens/S1-home.html')!;
    expect(head(staticPage)).toMatch(/^<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; [^"]*connect-src 'none'/);
    write('screens/S1-home.html', HOME('Interactive'));
    await finish(INTERACTIVE);
    const interactive = (await exported(3, ['S1-home'])).get('shop-v3/screens/S1-home.html')!;
    expect(head(interactive)).toMatch(/^<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:; [^"]*connect-src 'none'/);
    expect(interactive).not.toContain('unsafe-eval');
  });

  it('reports each page built, with the screen in hand', async () => {
    await shop();
    const seen: unknown[] = [];
    await exported(2, ['S1-home', 'S2-cart'], { includeStates: true, onProgress: (built, total, page) => seen.push([built, total, page]) });
    expect(seen).toEqual([[1, 4, 'Home'], [2, 4, 'Cart'], [3, 4, 'Cart'], [4, 4, 'Cart']]);
  });

  it('refuses a screen the version does not have, a repeated one, none, and a version that is not there', async () => {
    await shop();
    const ids = await idsOf(2);
    expect(await refused(2, ['S9-nope:000000000000'])).toBe('This version does not have the screens chosen. Open the export again.');
    expect(await refused(2, [ids['S1-home']!, ids['S1-home']!])).toBe('This version does not have the screens chosen. Open the export again.');
    expect(await refused(2, [])).toBe('This version does not have the screens chosen. Open the export again.');
    expect(await refused(7, [ids['S1-home']!])).toBe('This design has no version 7.');
  });

  it('refuses a page past 32 MB once inlined, naming the limit', async () => {
    write('assets/photo.png', Buffer.alloc(12 * 1024 * 1024, 7));
    write('screens/S1-home.html', '<html><title>Home</title><body><img src="../assets/photo.png"><img src="../assets/photo.png#a"><img src="../assets/photo.png#b"></body></html>');
    const v1 = await finish();
    const ids = await idsOf(v1.version);
    expect(await refused(1, [ids['S1-home']!])).toBe('This page with its files inlined would be larger than 32 MB, the most a standalone page holds.');
  });

  it('refuses a zip past its limit, naming it', async () => {
    await shop();
    limits.zipBytes = 1024;
    const ids = await idsOf(2);
    expect(await refused(2, [ids['S1-home']!, ids['S2-cart']!], { includeStates: true })).toBe('These pages would make a zip larger than 0.0009765625 MB, the most an HTML, PDF or Image export builds.');
  });

  it('stops once its signal aborts, building no page after', async () => {
    await shop();
    const ids = await idsOf(2);
    const controller = new AbortController();
    const built: number[] = [];
    const run = exportDesignPages(DESIGN, options(2, [ids['S1-home']!, ids['S2-cart']!], { includeStates: true, signal: controller.signal, onProgress: (count) => { built.push(count); controller.abort(); } }));
    await expect(run).rejects.toThrow(/aborted/i);
    expect(built).toEqual([1]);
  });

  it('refuses a version it cannot read whole: one finished before version files, an import\'s earlier one, and one whose object is gone', async () => {
    await shop();
    const ids = await idsOf(1);
    const v1 = await readVersionRecord(designStateDirOf(DESIGN), 1);
    fs.rmSync(objectFile(sha256Of(v1, 'screens/S1-home.html')));
    expect(await refused(1, [ids['S1-home']!])).toBe('The files of this version are missing.');
    predatingFiles(1);
    expect(await refused(1, [ids['S1-home']!])).toBe('Finished before Damocles kept version files');
    fs.writeFileSync(path.join(designStateDirOf(DESIGN), 'link.json'), JSON.stringify({
      schemaVersion: 1, designId: DESIGN, folder: designFolderOf(DESIGN), title: 'Shop', parentSessionId: null, designSessionId: null, superseded: [],
      imported: { file: 'shop-v1.damocles-design', originalDesignId: '0'.repeat(32) },
    }));
    expect(await refused(1, [ids['S1-home']!])).toBe('This version came in a bundle without its files.');
  });

  it('refuses more pages than an export builds, naming the limit for every page format', async () => {
    await shop();
    const ids = await idsOf(2);
    limits.pages = 3;
    expect(await refused(2, [ids['S1-home']!, ids['S2-cart']!], { includeStates: true })).toBe('These screens make more than 3 pages, the most an HTML, PDF or Image export builds.');
  });

  it('refuses a version whose files pass what an export reads, before reading them', async () => {
    await shop();
    const ids = await idsOf(2);
    limits.unpacked = 512;
    expect(await refused(2, [ids['S1-home']!])).toBe('This version\'s files are larger than 0.00048828125 MB, the most an HTML, PDF or Image export reads.');
  });

  it('refuses pages that unpack past the bound, though the files are within it', async () => {
    write('assets/logo.svg', `<svg xmlns="http://www.w3.org/2000/svg"><desc>${'x'.repeat(1000)}</desc></svg>`);
    write('screens/S1-home.html', `<html><head><title>Home</title></head><body>${'<img src="../assets/logo.svg" alt="">'.repeat(10)}</body></html>`);
    const v1 = await finish();
    const ids = await idsOf(1);
    limits.unpacked = Object.values(v1.files!).reduce((sum, file) => sum + file.bytes, 0) + 100;
    expect(await refused(1, [ids['S1-home']!])).toMatch(/^These pages hold more than [\d.e-]+ MB, the most an HTML, PDF or Image export builds\.$/);
  });

  it('refuses pages a file system may read as one before building any, naming the screens', async () => {
    write('screens/a.b.html', '<html><head><title>AB</title></head></html>');
    write('screens/a.html', '<html data-ds-states="default b"><head><title>A</title></head></html>');
    await finish();
    const ids = await idsOf(1);
    const built: number[] = [];
    expect(await refused(1, [ids['a.b']!, ids['a']!], { includeStates: true, onProgress: (count) => built.push(count) }))
      .toBe('The pages of screens/a.b.html and screens/a.html in state b would have names a file system may read as one file. Rename one of them, then export again.');
    expect(built).toEqual([]);
  });

  it('refuses a screen whose page a zip cannot name before building any, naming the screen\'s file', async () => {
    write('screens/S1-home.html', HOME('Welcome'));
    write('screens/S2-\u0085.html', '<html><head><title>Odd</title></head></html>');
    await finish();
    const ids = await idsOf(1);
    const built: number[] = [];
    const text = await refused(1, [ids['S1-home']!, ids['S2-\u0085']!], { onProgress: (count) => built.push(count) });
    expect(text).toMatch(/^This design has a screen named screens\/S2-.+\.html, which a zip cannot hold\. Rename it, then export again\.$/);
    expect(built).toEqual([]);
  });

  it('escapes the design\'s title in the index, and names the export by the design folder when the title is empty', async () => {
    write('screens/S1-home.html', HOME('Welcome'));
    await finish(STATIC, 'Shop <b>& co');
    const index = (await exported(1, ['S1-home'])).get('shop-b-co-v1/index.html')!;
    expect(index).toContain('<title>Shop &lt;b&gt;&amp; co v1</title>');
    expect(index).not.toContain('<b>');
    write('screens/S1-home.html', HOME('Untitled'));
    await finish(STATIC, '');
    const untitled = await exported(2, ['S1-home']);
    expect([...untitled.keys()]).toEqual(['design-v2/index.html', 'design-v2/screens/S1-home.html']);
    expect(untitled.get('design-v2/index.html')).not.toContain(CHAT);
  });

  it('gives the index its language and the network guards every page has, after the policy', async () => {
    write('screens/S1-home.html', HOME('Welcome').replace('lang="en"', 'lang="el"'));
    await finish();
    const index = (await exported(1, ['S1-home'])).get('shop-v1/index.html')!;
    expect(index).toMatch(/^<!DOCTYPE html>\n<html lang="el"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="[^"]+"><meta http-equiv="x-dns-prefetch-control" content="off"><link rel="icon" href="data:,"><title>/);
  });

  it('keeps an export\'s file name within 255 characters for a title that lengthens when lower-cased', async () => {
    write('screens/S1-home.html', HOME('Welcome'));
    await finish(STATIC, '\u0130'.repeat(200));
    const ids = await idsOf(1);
    const pages = await exportDesignPages(DESIGN, options(1, [ids['S1-home']!]));
    const bundle = await exportDesignBundle(DESIGN, { version: 1, includeReferences: false, appVersion: '3.8.0', now: 1 });
    if ('refused' in pages || 'refused' in bundle) throw new Error('refused');
    expect(pages.fileName.length).toBeLessThanOrEqual(MAX_BUNDLE_FILE_NAME_CHARS);
    expect(bundle.fileName.length).toBeLessThanOrEqual(MAX_BUNDLE_FILE_NAME_CHARS);
    expect(pages.fileName).toMatch(/^(?:i-)+i-v1-html\.zip$/);
  });
});
