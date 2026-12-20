// A design version's screens as standalone HTML pages (docs/design-mode.md "Export and import"): built only from that version's
// own files, each page in one state with that state's blocks alone shown, under the policy its preview ran with, zipped through
// core/bundles with an index.
import { createHash } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { isDesignScreenFile, SCREEN_FILE } from '../../shared/design-paths';
import type { LocalizedText } from '../../shared/localized-text';
import {
  MAX_DESIGN_BUNDLE_TITLE_CHARS, MAX_EXPORT_PAGES, MAX_EXPORT_SCREENS, MAX_EXPORT_STATES, MAX_PAGES_ZIP_BYTES, type DesignVersionList, type DesignVersionPages, type DesignVersionScreen,
} from '../../shared/types/bundles';
import { escapeHtml } from '../../shared/utils';
import { boundedVisible } from '../../shared/visible-text';
import { BUNDLE_LIMITS, clashingPaths, entryText, MAX_ENTRY_NAME_BYTES, writeZip, type ZipWriteEntry } from '../bundles';
import { l, verbatim } from '../l10n';
import { log } from '../logger';
import { designServePolicy, standaloneDesignCsp, standalonePage } from '../page-folders';
import { carriedDesignFile, designFileSlug, exportedDesignTitle } from './design-bundle';
import { fidelityOf } from './design-files';
import { DESIGN_DOC_FILE, designStateDirOf, INVENTORY_FILE, MAX_DESIGN_DOC_BYTES, MAX_SCREEN_BYTES } from './design-paths';
import { BASE_WIDTH, checkedWidthsOf, designDocViewports, inventoryBreakpointValues, resolveDesignViewports, screenFactsOf } from './design-preview';
import { readDesignLink, readVersionRecord, versionNumbers, versionObjects, type DesignVersionRecord } from './design-state';
import { versionFiles, type VersionFilesBound } from './version-files';

const DEFAULT_STATE = 'default';
const naturalOrder = new Intl.Collator('en', { numeric: true }).compare;
// a BCP 47 language tag's shape
const LANGUAGE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;

/** A screen of a version as it exports: its file, its title and its states other than default. */
interface VersionPage extends DesignVersionScreen {
  readonly file: string;
}

interface VersionPageFacts {
  readonly pages: readonly VersionPage[];
  readonly sizes: DesignVersionPages['sizes'];
  readonly mainSize: number;
}

type PageSizes = Pick<VersionPageFacts, 'sizes' | 'mainSize'>;

/** A fact file of a version: its size, the SHA-256 that names its bytes when it has one, and a read of those bytes. */
interface FactFile {
  readonly bytes: number;
  readonly sha256?: string;
  readonly read: () => Promise<Uint8Array | undefined>;
}

/** Facts read once per object across the versions of one `design.versions` answer; no bytes are kept past a parse. */
interface FactCache {
  readonly screens: Map<string, Promise<ReturnType<typeof screenFactsOf> | undefined>>;
  readonly sizes: Map<string, Promise<PageSizes | undefined>>;
}

const newFactCache = (): FactCache => ({ screens: new Map(), sizes: new Map() });

// the files the export lists and builds are those it carries, spelled exactly as a bundle carries them, so a listed screen exports
const isFactFile = (relPath: string): boolean => carriedDesignFile(relPath, false) && (relPath === INVENTORY_FILE || relPath === DESIGN_DOC_FILE || isDesignScreenFile(relPath));

// the most a page export reads of a version's files: a bundle's unpacked bytes
const pagesRead = (): VersionFilesBound => ({
  bytes: BUNDLE_LIMITS.uncompressedBytes,
  refusal: () => l('This version\'s files are larger than {0} MB, the most an HTML, PDF or Image export reads.', String(BUNDLE_LIMITS.uncompressedBytes / 1024 / 1024)),
});

// names a screen's stem, title and states, so the versions whose screen has the same facts share one row of the dialog's table
const screenId = (stem: string, title: string, states: readonly string[]): string =>
  `${stem}:${createHash('sha256').update(JSON.stringify([stem, title, states])).digest('hex').slice(0, 12)}`;

/** `make`'s answer, made once per `key` in `cache`; made each time for a file no hash names. */
function once<T>(cache: Map<string, Promise<T>>, key: string | undefined, make: () => Promise<T>): Promise<T> {
  if (key === undefined) return make();
  let made = cache.get(key);
  if (!made) {
    made = make();
    cache.set(key, made);
  }
  return made;
}

/**
 * The pages and sizes of a version from its screen files, inventory.json and design.md by path, each under the bound the preview
 * reads it within; `where` names it in the log. Undefined when a file it reads is not there.
 */
async function pageFactsOf(files: ReadonlyMap<string, FactFile>, where: string, cache: FactCache): Promise<VersionPageFacts | undefined> {
  const screens = [...files].filter(([relPath, file]) => isDesignScreenFile(relPath) && file.bytes <= MAX_SCREEN_BYTES).sort(([a], [b]) => naturalOrder(a, b)).slice(0, MAX_EXPORT_SCREENS);
  const pages: VersionPage[] = [];
  for (const [file, source] of screens) {
    const facts = await once(cache.screens, source.sha256, async () => {
      const bytes = await source.read();
      return bytes && screenFactsOf(bytes);
    });
    if (!facts) return undefined;
    const stem = SCREEN_FILE.exec(file)![1]!;
    const title = facts.title ?? boundedVisible(stem, MAX_DESIGN_BUNDLE_TITLE_CHARS);
    const states = facts.states.filter((state) => state !== DEFAULT_STATE).slice(0, MAX_EXPORT_STATES);
    pages.push({ id: screenId(stem, title, states), stem, title, states, file });
  }
  const inventory = files.get(INVENTORY_FILE);
  const found = files.get(DESIGN_DOC_FILE);
  const doc = found && found.bytes <= MAX_DESIGN_DOC_BYTES ? found : undefined;
  const keyOf = (file: FactFile | undefined): string | undefined => (file === undefined ? '' : file.sha256);
  const [inventoryKey, docKey] = [keyOf(inventory), keyOf(doc)];
  const sizes = await once(cache.sizes, inventoryKey === undefined || docKey === undefined ? undefined : `${inventoryKey}:${docKey}`, async () => {
    const [inventoryBytes, docBytes] = await Promise.all([inventory?.read(), doc?.read()]);
    if ((inventory && !inventoryBytes) || (doc && !docBytes)) return undefined;
    return pageSizesOf(inventoryBytes ? inventoryBreakpointValues(inventoryBytes, where) : {}, docBytes ? designDocViewports(Buffer.from(docBytes).toString('utf8'), where) : undefined);
  });
  return sizes && { pages, ...sizes };
}

/** A version's sizes, its checked widths and its primary one ascending, from inventory.json's breakpoints and design.md's viewports. */
function pageSizesOf(breakpointValues: Readonly<Record<string, number>>, docViewports: Record<string, unknown> | undefined): PageSizes {
  const { viewports } = resolveDesignViewports(breakpointValues, docViewports);
  const widths = new Map(checkedWidthsOf(viewports).map(({ width, breakpoint }) => [width, breakpoint ?? '']));
  if (!widths.has(viewports.primary)) {
    widths.set(viewports.primary, viewports.primary === BASE_WIDTH ? 'base' : viewports.breakpoints.find((breakpoint) => breakpoint.width === viewports.primary)?.name ?? '');
  }
  return { sizes: [...widths].sort(([a], [b]) => a - b).map(([width, name]) => ({ name, width })), mainSize: viewports.primary };
}

/** The fact files among `files`, already read. */
const heldFacts = (files: ReadonlyMap<string, Uint8Array>): Map<string, FactFile> =>
  new Map([...files].filter(([relPath]) => isFactFile(relPath)).map(([relPath, bytes]) => [relPath, { bytes: bytes.length, read: async () => bytes }]));

/**
 * The fact files of `record` (its screens, inventory.json and design.md), each stored object read only when its facts are not
 * yet known; the latest version that predates stored files reads the folder while it holds exactly that version.
 */
async function factFiles(designId: string, record: DesignVersionRecord, latest: boolean, imported: boolean): Promise<Map<string, FactFile> | undefined> {
  if (!record.files) {
    const read = await versionFiles(designId, record, latest, imported, isFactFile, pagesRead());
    return 'unavailable' in read ? undefined : heldFacts(read);
  }
  const store = versionObjects(designStateDirOf(designId));
  return new Map(Object.entries(record.files).filter(([relPath]) => isFactFile(relPath)).map(([relPath, file]) => [relPath, { bytes: file.bytes, sha256: file.sha256, read: () => store.read(file.sha256, file.bytes) }]));
}

/**
 * `list` with the page facts of each version it offers as exportable, and the one table of their screens. A version whose fact
 * files cannot be read gets no pages, so it exports as a bundle only.
 */
export async function versionPageFacts(designId: string, list: DesignVersionList): Promise<DesignVersionList> {
  const stateDir = designStateDirOf(designId);
  const numbers = await versionNumbers(stateDir);
  const imported = (await readDesignLink(stateDir))?.imported !== undefined;
  const cache = newFactCache();
  const table = new Map<string, DesignVersionScreen>();
  const versions: DesignVersionList['versions'][number][] = [];
  for (const choice of list.versions) {
    if ('unavailable' in choice) {
      versions.push(choice);
      continue;
    }
    let facts: VersionPageFacts | undefined;
    try {
      const files = await factFiles(designId, await readVersionRecord(stateDir, choice.version), choice.version === numbers.at(-1), imported);
      facts = files && (await pageFactsOf(files, `${designId} v${choice.version}`, cache));
    } catch (err) {
      log('[DesignPages] the pages of version %d of design %s cannot be read: %s', choice.version, designId, err instanceof Error ? err.message : String(err));
    }
    if (!facts) {
      versions.push(choice);
      continue;
    }
    for (const { id, stem, title, states } of facts.pages) table.set(id, { id, stem, title, states });
    versions.push({ ...choice, pages: { screens: facts.pages.map((page) => page.id), sizes: facts.sizes, mainSize: facts.mainSize } });
  }
  return { ...list, versions, screens: [...table.values()] };
}

export interface DesignPagesOptions {
  readonly version: number;
  /** Ids of the version's screens, as versionPageFacts lists them. */
  readonly screens: readonly string[];
  readonly includeStates: boolean;
  /** After each page: pages built of `total`, and the title of the screen built last. */
  readonly onProgress: (built: number, total: number, page: string) => void;
  readonly signal: AbortSignal;
}

// a state's blocks alone, as the renderer's run sheet shows them; state names are the design alphabet's
const stateSheet = (state: string): string => `<style>html [data-ds-state-only]:not([data-ds-state-only~="${state}"]) { display: none !important; }</style>`;

const pageName = (stem: string, state: string): string => (state === DEFAULT_STATE ? stem : `${stem}.${state}`);
const pageHref = (stem: string, state: string): string => `screens/${encodeURIComponent(pageName(stem, state))}.html`;

/** The language screen `source` declares on its root element, which the index's titles are written in. */
function pageLanguage(source: string): string | undefined {
  const { document } = parseHTML(source) as unknown as { document: { documentElement: { getAttribute(name: string): string | null } | null } };
  const lang = document.documentElement?.getAttribute('lang')?.trim();
  return lang && LANGUAGE_TAG.test(lang) ? lang : undefined;
}

/** The export's index: the design's title and version, and a link to each page, named by the screen's title and its states'. */
function indexPage(title: string, version: number, lang: string, pages: readonly VersionPage[], includeStates: boolean): string {
  const items = pages.map((page) => {
    const states = includeStates ? page.states.map((state) => ` <a href="${pageHref(page.stem, state)}">${escapeHtml(state)}</a>`).join('') : '';
    return `<li><a href="${pageHref(page.stem, DEFAULT_STATE)}">${escapeHtml(page.title)}</a>${states}</li>`;
  }).join('');
  const csp = standaloneDesignCsp(designServePolicy('static'));
  // the guards every standalone page has after its policy: no DNS prefetch, and an icon of its own so no host is asked for one
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}"><meta http-equiv="x-dns-prefetch-control" content="off"><link rel="icon" href="data:,">`;
  return `<!DOCTYPE html>\n<html lang="${escapeHtml(lang)}"><head>${head}<title>${escapeHtml(title)} v${version}</title></head><body><h1>${escapeHtml(title)} v${version}</h1><ul>${items}</ul></body></html>\n`;
}

/** A page of the export: a screen in one state, and its entry name. */
interface PageUnit {
  readonly page: VersionPage;
  readonly state: string;
  readonly name: string;
}

const shownFile = (page: VersionPage): LocalizedText => verbatim(boundedVisible(page.file, 200));
const shownUnit = ({ page, state }: PageUnit): LocalizedText => (state === DEFAULT_STATE ? shownFile(page) : l('{0} in state {1}', shownFile(page), state));

/** Why the units' names cannot all be zip entries a file system writes apart; undefined when they can. */
function unitNamesRefusal(units: readonly PageUnit[]): LocalizedText | undefined {
  const badName = units.find((unit) => Buffer.byteLength(unit.name) > MAX_ENTRY_NAME_BYTES || entryText(Buffer.from(unit.name, 'utf8').toString('latin1')) === undefined);
  if (badName) return l('This design has a screen named {0}, which a zip cannot hold. Rename it, then export again.', shownFile(badName.page));
  // every name is a file of one folder, so none is a folder on another's path
  const clash = clashingPaths(units.map((unit) => unit.name));
  if (clash && 'twins' in clash) {
    return l('The pages of {0} and {1} would have names a file system may read as one file. Rename one of them, then export again.', shownUnit(units[clash.twins[0]]!), shownUnit(units[clash.twins[1]]!));
  }
  return undefined;
}

/**
 * The chosen screens of version `options.version` of design `designId` as standalone pages in a zip, built only from that
 * version's own files: `<slug>-v<n>/index.html`, `screens/<stem>.html` and, with `includeStates`, `screens/<stem>.<state>.html`.
 * Refused, with why, for a version the export dialog offers disabled, a screen it does not have, or a page or zip past its cap.
 * Throws once `options.signal` aborts.
 */
export async function exportDesignPages(designId: string, options: DesignPagesOptions): Promise<{ readonly bytes: Uint8Array; readonly fileName: string } | { readonly refused: LocalizedText }> {
  const { signal } = options;
  const stateDir = designStateDirOf(designId);
  const numbers = await versionNumbers(stateDir);
  if (!numbers.includes(options.version)) return { refused: l('This design has no version {0}.', String(options.version)) };
  let record: DesignVersionRecord;
  try {
    record = await readVersionRecord(stateDir, options.version);
  } catch (err) {
    log('[DesignPages] version %d of design %s cannot be read: %s', options.version, designId, err instanceof Error ? err.message : String(err));
    return { refused: l('Damocles cannot read version {0} of this design, so it cannot be exported.', String(options.version)) };
  }
  const imported = (await readDesignLink(stateDir))?.imported !== undefined;
  const files = await versionFiles(designId, record, options.version === numbers.at(-1), imported, (relPath) => carriedDesignFile(relPath, false), pagesRead(), signal);
  if ('unavailable' in files) return { refused: files.unavailable };
  const facts = await pageFactsOf(heldFacts(files), `${designId} v${options.version}`, newFactCache());
  const chosen = options.screens.map((id) => facts?.pages.find((page) => page.id === id));
  if (chosen.length === 0 || chosen.length > MAX_EXPORT_SCREENS || new Set(options.screens).size !== chosen.length || chosen.some((page) => page === undefined)) {
    return { refused: l('This version does not have the screens chosen. Open the export again.') };
  }
  const pages = chosen as VersionPage[];
  const title = exportedDesignTitle(record.title, designId);
  const root = `${designFileSlug(title)}-v${options.version}`;
  const units = pages.flatMap((page) => [DEFAULT_STATE, ...(options.includeStates ? page.states : [])].map((state): PageUnit => ({ page, state, name: `${root}/screens/${pageName(page.stem, state)}.html` })));
  if (units.length > MAX_EXPORT_PAGES) return { refused: l('These screens make more than {0} pages, the most an HTML, PDF or Image export builds.', String(MAX_EXPORT_PAGES)) };
  const namesRefusal = unitNamesRefusal(units);
  if (namesRefusal) return { refused: namesRefusal };
  const sourceOf = (page: VersionPage): string => Buffer.from(files.get(page.file)!).toString('utf8');
  const index = Buffer.from(indexPage(title, options.version, pageLanguage(sourceOf(pages[0]!)) ?? 'en', pages, options.includeStates));
  const entries: ZipWriteEntry[] = [{ name: `${root}/index.html`, bytes: index }];
  const policy = designServePolicy(fidelityOf(record.decisions));
  const csp = standaloneDesignCsp(policy);
  // only the version's own files, so a page never reads the folder as it is now
  const read = async (relPath: string): Promise<Uint8Array | undefined> => files.get(relPath);
  let unpacked = index.length;
  for (const [at, { page, state, name }] of units.entries()) {
    signal.throwIfAborted();
    const made = await standalonePage(sourceOf(page), { read, entry: page.file, csp, runsScripts: policy.scripts === 'interactive', head: [stateSheet(state)], root: { 'data-damocles-state': state }, charged: files.get(page.file)!.length });
    if ('refused' in made) return made;
    unpacked += made.bytes.length;
    if (unpacked > BUNDLE_LIMITS.uncompressedBytes) return { refused: l('These pages hold more than {0} MB, the most an HTML, PDF or Image export builds.', String(BUNDLE_LIMITS.uncompressedBytes / 1024 / 1024)) };
    entries.push({ name, bytes: made.bytes });
    options.onProgress(at + 1, units.length, page.title);
  }
  signal.throwIfAborted();
  const bytes = await writeZip(entries, signal);
  if (bytes.length > MAX_PAGES_ZIP_BYTES) return { refused: l('These pages would make a zip larger than {0} MB, the most an HTML, PDF or Image export builds.', String(MAX_PAGES_ZIP_BYTES / 1024 / 1024)) };
  return { bytes, fileName: `${root}-html.zip` };
}
