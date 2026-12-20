// One page of a page folder as a standalone HTML file (docs/invariants.md D115): its local stylesheets, scripts, images and
// fonts inlined as data URLs, its module scripts' imports of the folder's files mapped through one import map, and a meta CSP
// first in its head. The caller's read gate decides which files a page may inline; the CSP keeps the network off.
import { init as lexerReady, parse as lexModule } from 'es-module-lexer/js';
import { parseHTML } from 'linkedom';
import type { LocalizedText } from '../../shared/localized-text';
import { MAX_STANDALONE_HTML_BYTES } from '../../shared/types/bundles';
import { l } from '../l10n';
import { log } from '../logger';
import { cssResourceRefs, declarationsOf } from './css-scan';
import { pageRefPath, refAttributes, srcsetUrls, stylesheetRefs, type RefElement } from './page-refs';
import { servedContentType } from './serve-policy';

// stylesheets followed through @import and modules through their imports, as the render inputs follow stylesheets
const MAX_IMPORT_DEPTH = 8;
const MAX_PAGE_MODULES = 256;
// a module's import map key; a key is a bare specifier, so the map alone resolves it, also from a data: URL module
const MODULE_KEY = '@page/';
// link relations that ask the browser to reach a host before any fetch, which a CSP does not stop; Firefox prefetches `next`
const NETWORK_HINTS: ReadonlySet<string> = new Set(['dns-prefetch', 'preconnect', 'prefetch', 'prerender', 'preload', 'modulepreload', 'next']);
const URL_PATTERN = /url\(([^()]*)\)/gi;
const ATTRIBUTE_NAME = /^[A-Za-z_:][-A-Za-z0-9_:.]*$/;
// an `@import` in its string form; its `url()` form is URL_PATTERN's
const IMPORT_STRING = /@import\s+(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/gi;
const MODULE_TYPES: ReadonlyMap<string, string> = new Map([
  ['text/javascript; charset=utf-8', 'text/javascript'],
  ['application/json; charset=utf-8', 'application/json'],
  ['text/css; charset=utf-8', 'text/css'],
]);

type Element = RefElement & {
  readonly attributes: ArrayLike<{ readonly name: string; readonly value: string }>;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  remove(): void;
};

/** Thrown by a read gate for a file past its own bound, and by the builder past MAX_STANDALONE_HTML_BYTES. */
export class PageTooLarge extends Error {}
class GraphTooLarge extends Error {}

/** A file of the page folder by its folder-relative path; undefined for one the page may not inline or that is not there. */
export type PageRead = (relPath: string) => Promise<Uint8Array | undefined>;

export interface StandalonePageOptions {
  readonly read: PageRead;
  /** The page's own folder-relative path, which its refs resolve against. */
  readonly entry: string;
  /** The meta policy, first in the head. */
  readonly csp: string;
  /** Damocles' own elements after the policy, before the import map and every element of the page. */
  readonly head: readonly string[];
  /** Attributes set on the root element. */
  readonly root?: Readonly<Record<string, string>>;
  /** Whether `csp` runs the page's scripts; a page that runs none gets no import map. */
  readonly runsScripts: boolean;
  /** Bytes the caller already counted against the cap: the page's source and anything it adds. */
  readonly charged: number;
}

/**
 * `value` as JSON a script element may hold: every `<` escaped, so no string in it ends the element or opens a comment, and
 * U+2028 and U+2029, which engines before ES2019 read as line ends in a string.
 */
export const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/[<\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

const escapeAttribute = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const unquoted = (inner: string): string => {
  const trimmed = inner.trim();
  return trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0] ? trimmed.slice(1, -1) : trimmed;
};
const fragmentOf = (ref: string): string => {
  const hash = ref.indexOf('#');
  return hash === -1 ? '' : ref.slice(hash);
};
const dataUrl = (mime: string, bytes: Uint8Array): string => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;

/** `value`, a `srcset`, with each candidate URL `inlined` maps put in its place and everything else as written. */
function inlinedSrcset(value: string, inlined: (url: string) => string | undefined): string {
  let out = '';
  let from = 0;
  for (const { url, start } of srcsetUrls(value)) {
    const replacement = inlined(url);
    if (replacement === undefined) continue;
    out += value.slice(from, start) + replacement;
    from = start + url.length;
  }
  return out + value.slice(from);
}

/** Reads and encodes each of the page's local files once, charging the page's cap at every place one lands. */
function inliner(gate: PageRead) {
  const cache = new Map<string, Promise<string | undefined>>();
  const reads = new Map<string, Promise<Uint8Array | undefined>>();
  let total = 0;
  const charge = (chars: number): void => {
    total += chars;
    if (total > MAX_STANDALONE_HTML_BYTES) throw new PageTooLarge();
  };
  const read = (relPath: string): Promise<Uint8Array | undefined> => {
    let bytes = reads.get(relPath);
    if (!bytes) {
      bytes = gate(relPath);
      reads.set(relPath, bytes);
    }
    return bytes;
  };

  /**
   * `css` (of file `from`; a style attribute's declarations when `declarations`) with every local file its scanner finds as a
   * data URL, an imported stylesheet's own refs included.
   */
  const css = async (text: string, from: string, depth: number, declarations = false): Promise<string> => {
    const { imports, resources } = declarations ? { imports: [], resources: declarationsOf(text, 1).flatMap((declaration) => cssResourceRefs(declaration.value)) } : stylesheetRefs(text);
    const mapped = new Map<string, string>();
    for (const ref of [...imports, ...resources]) {
      const url = await urlOf(ref, from, imports.includes(ref) ? depth + 1 : depth);
      if (url !== undefined) mapped.set(ref, url);
    }
    if (mapped.size === 0) return text;
    return text
      .replace(URL_PATTERN, (whole, inner: string) => {
        const url = mapped.get(unquoted(inner));
        return url === undefined ? whole : `url("${placed(url)}")`;
      })
      .replace(IMPORT_STRING, (whole, _quote: string, inner: string) => {
        const url = mapped.get(inner);
        return url === undefined ? whole : `@import "${placed(url)}"`;
      });
  };

  // charged at each placement, so text naming a file many times passes the cap before the page is assembled
  const placed = (url: string): string => {
    charge(url.length);
    return url;
  };

  /** The data URL of the local file `ref` (from file `from`) names, its fragment kept; undefined for anything else. */
  const urlOf = (ref: string, from: string, depth: number): Promise<string | undefined> => {
    const relPath = pageRefPath(from, ref);
    const mime = relPath === undefined ? undefined : servedContentType(relPath)?.replace(/; charset=utf-8$/, '');
    if (relPath === undefined || mime === undefined || mime === 'text/html' || depth > MAX_IMPORT_DEPTH) return Promise.resolve(undefined);
    const key = `${relPath}\n${depth}`;
    let url = cache.get(key);
    if (!url) {
      url = (async () => {
        const bytes = await read(relPath);
        if (!bytes) return undefined;
        if (mime !== 'text/css') return dataUrl(mime, bytes);
        return dataUrl(mime, Buffer.from(await css(Buffer.from(bytes).toString('utf8'), relPath, depth)));
      })();
      cache.set(key, url);
    }
    return url.then((found) => (found === undefined ? undefined : `${found}${fragmentOf(ref)}`));
  };

  return { css, urlOf, placed, charge, read };
}

type Files = ReturnType<typeof inliner>;

// percent-escaped segment by segment, and `'` too, so a key ends no string or element it is written into
const moduleKey = (relPath: string): string => MODULE_KEY + relPath.split('/').map((segment) => encodeURIComponent(segment).replace(/'/g, '%27')).join('/');

/** The file of the folder a module's `specifier` names from file `from`: only a `./` or `../` path, which a page resolves from its own URL. */
const modulePath = (from: string, specifier: string): string | undefined =>
  specifier.startsWith('./') || specifier.startsWith('../') ? pageRefPath(from, specifier) : undefined;

/** A module's text with each import of a module file `found` finds rewritten to its key, and those files in source order. */
async function rewrittenModule(text: string, from: string, found: (relPath: string) => Promise<boolean>): Promise<{ readonly text: string; readonly imports: readonly string[] }> {
  await lexerReady();
  let lexed: ReturnType<typeof lexModule>[0];
  try {
    [lexed] = lexModule(text);
  } catch (err) {
    // the page's own module fails to parse in the preview too
    log('[StandalonePage] a module script of %s does not parse, so its imports stay as written: %s', from, err instanceof Error ? err.message : String(err));
    return { text, imports: [] };
  }
  let out = '';
  let at = 0;
  const imports: string[] = [];
  for (const entry of [...lexed].sort((a, b) => a.start - b.start)) {
    if (entry.type === 'import-meta' || entry.specifier === undefined || (entry.type === 'dynamic' && entry.glob)) continue;
    const relPath = modulePath(from, entry.specifier);
    if (relPath === undefined || !MODULE_TYPES.has(servedContentType(relPath) ?? '') || !(await found(relPath))) continue;
    imports.push(relPath);
    // a dynamic import's range holds its quotes, a static one's only the specifier
    out += text.slice(at, entry.start) + (entry.type === 'dynamic' ? `"${moduleKey(relPath)}"` : moduleKey(relPath));
    at = entry.end;
  }
  return { text: out + text.slice(at), imports };
}

interface ModuleScript {
  readonly element: Element;
  // the rewritten inline text, or an import of the file's module key
  readonly replacement: string;
}

// the length of the data URL of `bytes` bytes of type `mime`, before a module's imports are rewritten
const dataUrlLength = (mime: string, bytes: number): number => `data:${mime};base64,`.length + Math.ceil(bytes / 3) * 4;

/**
 * The page's module scripts as they load through the import map, and the map's data URLs by key; nothing when no module
 * imports a file, so such a page keeps its scripts as they are. Each module file is charged to the cap as soon as it is read, so
 * a graph past the cap stops there; with no map the charge is given back, since each script's own data URL is charged then.
 */
async function moduleGraph(elements: readonly Element[], entry: string, files: Files): Promise<{ readonly scripts: readonly ModuleScript[]; readonly map: Readonly<Record<string, string>> } | undefined> {
  const scripts: ModuleScript[] = [];
  const queue: { readonly relPath: string; readonly depth: number }[] = [];
  const reserved = new Map<string, number>();
  let importsAFile = false;
  // a module file of the folder, read and charged once; MAX_PAGE_MODULES holds once the page imports a file
  const found = async (relPath: string): Promise<boolean> => {
    if (reserved.has(relPath)) return true;
    const bytes = await files.read(relPath);
    if (!bytes) return false;
    const chars = dataUrlLength(MODULE_TYPES.get(servedContentType(relPath)!)!, bytes.length);
    files.charge(chars);
    reserved.set(relPath, chars);
    if (importsAFile && reserved.size > MAX_PAGE_MODULES) throw new GraphTooLarge();
    return true;
  };
  // only an import of a file the gate returns makes the page import a file
  const imported = async (relPath: string): Promise<boolean> => {
    if (!(await found(relPath))) return false;
    importsAFile = true;
    if (reserved.size > MAX_PAGE_MODULES) throw new GraphTooLarge();
    return true;
  };
  for (const element of elements) {
    if (element.tagName.toLowerCase() !== 'script' || (element.getAttribute('type') ?? '').trim().toLowerCase() !== 'module') continue;
    const src = element.getAttribute('src');
    if (src === null) {
      const { text, imports } = await rewrittenModule(element.textContent ?? '', entry, imported);
      scripts.push({ element, replacement: text });
      queue.push(...imports.map((relPath) => ({ relPath, depth: 1 })));
      continue;
    }
    const relPath = pageRefPath(entry, src);
    if (relPath === undefined || servedContentType(relPath) !== 'text/javascript; charset=utf-8' || !(await found(relPath))) continue;
    scripts.push({ element, replacement: `import "${moduleKey(relPath)}";` });
    queue.push({ relPath, depth: 0 });
  }
  const modules = new Map<string, string>();
  // breadth first from the scripts' own files, so each module is first reached at its least depth
  queue.sort((a, b) => a.depth - b.depth);
  for (let next = queue.shift(); next; next = queue.shift()) {
    if (modules.has(next.relPath)) continue;
    if (next.depth > MAX_IMPORT_DEPTH) throw new GraphTooLarge();
    const bytes = (await files.read(next.relPath))!;
    const mime = MODULE_TYPES.get(servedContentType(next.relPath)!)!;
    let text = Buffer.from(bytes).toString('utf8');
    if (mime === 'text/javascript') {
      const rewritten = await rewrittenModule(text, next.relPath, imported);
      text = rewritten.text;
      queue.push(...rewritten.imports.map((relPath) => ({ relPath, depth: next!.depth + 1 })));
    } else if (mime === 'text/css') text = await files.css(text, next.relPath, 0);
    modules.set(next.relPath, mime === 'application/json' ? dataUrl(mime, bytes) : dataUrl(mime, Buffer.from(text)));
  }
  const held = [...reserved.values()].reduce((sum, chars) => sum + chars, 0);
  if (!importsAFile) {
    files.charge(-held);
    return undefined;
  }
  if (modules.size > MAX_PAGE_MODULES) throw new GraphTooLarge();
  const map: Record<string, string> = {};
  for (const [relPath, url] of modules) map[moduleKey(relPath)] = url;
  // each rewritten module's own length in place of what its read reserved
  files.charge([...modules.values()].reduce((sum, url) => sum + url.length, 0) - held);
  return { scripts, map };
}

type ParsedPage = { readonly documentElement: (Element & { readonly childNodes: ArrayLike<{ readonly nodeName: string; readonly innerHTML?: string; toString(): string }> }) | null; querySelectorAll(selector: string): ArrayLike<Element> };

/** `source` parsed with an `<html>` root, which linkedom gives only a document that has one. */
function parsedPage(source: string): ParsedPage {
  const parsed = (parseHTML(source) as unknown as { document: ParsedPage }).document;
  if (parsed.documentElement?.tagName.toLowerCase() === 'html') return parsed;
  return (parseHTML(`<html>${source.replace(/^\s*<!doctype[^>]*>/i, '')}</html>`) as unknown as { document: ParsedPage }).document;
}

async function inlinedPage(source: string, files: Files, options: StandalonePageOptions): Promise<string> {
  const { entry } = options;
  const document = parsedPage(source);
  const graph = options.runsScripts ? await moduleGraph(Array.from(document.querySelectorAll('script')), entry, files) : undefined;
  for (const { element, replacement } of graph?.scripts ?? []) {
    element.removeAttribute('src');
    element.textContent = replacement;
  }
  for (const element of Array.from(document.querySelectorAll('*'))) {
    const tag = element.tagName.toLowerCase();
    const rel = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
    const equiv = (element.getAttribute('http-equiv') ?? '').trim().toLowerCase();
    if (tag === 'base' || (tag === 'meta' && equiv === 'refresh') || (tag === 'link' && rel.some((name) => NETWORK_HINTS.has(name)))) {
      element.remove();
      continue;
    }
    for (const { name, refs } of refAttributes(element)) {
      const value = element.getAttribute(name)!;
      const mapped = new Map<string, string>();
      for (const ref of refs) {
        const url = await files.urlOf(ref, entry, 0);
        if (url !== undefined) mapped.set(ref, url);
      }
      if (mapped.size === 0) continue;
      const next = name === 'srcset'
        ? inlinedSrcset(value, (ref) => {
          const url = mapped.get(ref);
          return url === undefined ? undefined : files.placed(url);
        })
        : files.placed(mapped.get(value)!);
      element.setAttribute(name, next);
    }
    // an icon left on a host would be the browser's own fetch, which no page policy is sure to cover
    if (tag === 'link' && rel.some((name) => name === 'icon' || name.endsWith('-icon')) && !(element.getAttribute('href') ?? '').trim().toLowerCase().startsWith('data:')) {
      element.remove();
      continue;
    }
    const style = element.getAttribute('style');
    if (style !== null) element.setAttribute('style', await files.css(style, entry, 0, true));
    if (tag === 'style') element.textContent = await files.css(element.textContent ?? '', entry, 0);
  }
  const root = document.documentElement!;
  for (const [name, value] of Object.entries(options.root ?? {})) root.setAttribute(name, value);
  // only plain attribute names, so nothing written on the root element can close it before the policy, and no inline handler
  // where the policy runs no scripts, since the root precedes the policy
  const kept = (name: string): boolean => ATTRIBUTE_NAME.test(name) && (options.runsScripts || !/^on/i.test(name));
  const attributes = Array.from(root.attributes).filter((attribute) => kept(attribute.name)).map((attribute) => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`).join('');
  // first in head, so the policy covers every element after it, Damocles' parts run before any page script, and the import map
  // comes before any module loads
  const prefix = [
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(options.csp)}">`,
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    // an icon of its own, so a browser asks no host for /favicon.ico
    '<link rel="icon" href="data:,">',
    ...options.head,
    ...(graph ? [`<script type="importmap">${scriptJson({ imports: graph.map })}</script>`] : []),
  ].join('');
  const children = Array.from(root.childNodes);
  const head = children.find((node) => node.nodeName.toLowerCase() === 'head');
  const rest = children.filter((node) => node !== head).map((node) => node.toString()).join('');
  // a byte order mark: a browser's encoding sniff reads it before any declaration, and the root's attributes can push the meta
  // charset past the 1024 bytes its prescan reads
  return `\uFEFF<!DOCTYPE html>\n<html${attributes}><head>${prefix}${head?.innerHTML ?? ''}</head>${rest}</html>\n`;
}

/** The size refusal of a standalone page, naming the cap. */
const standalonePageTooLarge = (): LocalizedText => l('This page with its files inlined would be larger than {0} MB, the most a standalone page holds.', String(MAX_STANDALONE_HTML_BYTES / 1024 / 1024));

/** `source`, the page at `options.entry`, as one standalone file; refused past MAX_STANDALONE_HTML_BYTES or the module graph's bounds. */
export async function standalonePage(source: string, options: StandalonePageOptions): Promise<{ readonly bytes: Uint8Array } | { readonly refused: LocalizedText }> {
  const files = inliner(options.read);
  let html: string;
  try {
    files.charge(options.charged);
    html = await inlinedPage(source, files, options);
  } catch (err) {
    if (err instanceof PageTooLarge) return { refused: standalonePageTooLarge() };
    if (err instanceof GraphTooLarge) {
      return { refused: l('This page\'s module scripts import more than {0} files or nest imports deeper than {1}, the most a standalone page maps.', String(MAX_PAGE_MODULES), String(MAX_IMPORT_DEPTH)) };
    }
    throw err;
  }
  const bytes = Buffer.from(html, 'utf8');
  if (bytes.length > MAX_STANDALONE_HTML_BYTES) return { refused: standalonePageTooLarge() };
  return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length) };
}
