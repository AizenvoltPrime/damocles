// An artifact as one standalone HTML file (docs/artifacts.md "Export and import"): its local stylesheets, scripts, images and
// fonts inlined as data URLs, a meta CSP that keeps the network off in any browser, a `window.damocles` whose saved state lives in
// memory, starting at each load from the artifact's saved state when the export carries it, and the theme's variables with font
// family names only. The CSP is what keeps the network off; inlining only keeps the page whole.
import { parseHTML } from 'linkedom';
import type { ArtifactStateSnapshot } from '../../shared/artifact-check';
import { ARTIFACT_THEME_VARS } from '../../shared/artifact-theme-vars';
import {
  ARTIFACT_PAGE_API_VERSION, ARTIFACT_PAGE_OPS, MAX_STATE_DEPTH, MAX_STATE_KEY_CHARS, MAX_STATE_KEYS, pageApiChecks, QUOTA_EXCEEDED_ERROR_NAME, STATE_QUOTA_BYTES,
  type PageApiChecks,
} from '../../shared/artifact-page-api';
import type { LocalizedText } from '../../shared/localized-text';
import { parsePageFolderId } from '../../shared/page-folder-id';
import { isValidTokenValue } from '../../shared/themes/tokens';
import { MAX_STANDALONE_HTML_BYTES, type ArtifactExportLook } from '../../shared/types/bundles';
import { l } from '../l10n';
import {
  cssResourceRefs, declarationsOf, MAX_SERVED_FILE_BYTES, pageRefPath, readFolderFile, refAttributes, servedContentType, srcsetUrls, STANDALONE_CSP, stylesheetRefs,
  type RefElement,
} from '../page-folders';
import { artifactFolderOf, INDEX_FILE, isAgentArtifactRelative } from './artifact-paths';
import { exportedState, releaseArtifactState } from './artifact-state';
import { underLock } from './artifact-versions';

const NOT_AVAILABLE = 'not available outside Damocles';
// stylesheets followed through @import, as the render inputs follow them
const MAX_IMPORT_DEPTH = 8;
// link relations that ask the browser to reach a host before any fetch, which a CSP does not stop; Firefox prefetches `next`
const NETWORK_HINTS: ReadonlySet<string> = new Set(['dns-prefetch', 'preconnect', 'prefetch', 'prerender', 'preload', 'modulepreload', 'next']);
const URL_PATTERN = /url\(([^()]*)\)/gi;
const ATTRIBUTE_NAME = /^[A-Za-z_:][-A-Za-z0-9_:.]*$/;
// an `@import` in its string form; its `url()` form is URL_PATTERN's
const IMPORT_STRING = /@import\s+(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/gi;

type Element = RefElement & {
  readonly attributes: ArrayLike<{ readonly name: string; readonly value: string }>;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  remove(): void;
};

interface StubConfig {
  readonly version: number;
  readonly ops: readonly string[];
  readonly maxKeyChars: number;
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly quotaBytes: number;
  readonly quotaErrorName: string;
  readonly unavailable: string;
}

/**
 * Defines a frozen `window.damocles` whose saved state lives in memory with the app's limits, starting from each entry of `seed`
 * that `set` would take; every other call rejects. The page runs this function from its source text, so its body names nothing
 * outside itself but the page's globals.
 */
function installStandaloneApi(makeChecks: (maxKeyChars: number) => PageApiChecks, config: StubConfig, seed: ArtifactStateSnapshot = []): void {
  const { isStateKey, jsonDepthWithin, stateEntryBytes } = makeChecks(config.maxKeyChars);
  const freeze = Object.freeze;
  const { parse, stringify } = JSON;
  const values = new Map<string, string>();
  let bytes = 0;
  const keyOf = (key: unknown): string => {
    if (!isStateKey(key)) throw new TypeError('The saved state key or value is not allowed.');
    return key;
  };
  // the depth is checked before the parse, as JSON.stringify of the parsed value recurses
  const put = (name: string, json: string): void => {
    if (!jsonDepthWithin(json, config.maxDepth)) throw new TypeError('The saved state key or value is not allowed.');
    const kept = stringify(parse(json));
    const before = values.get(name);
    const next = bytes - (before === undefined ? 0 : stateEntryBytes(name, before)) + stateEntryBytes(name, kept);
    if (next > config.quotaBytes || (before === undefined && values.size >= config.maxKeys)) {
      throw new DOMException('The artifact\'s saved state has no room for this value.', config.quotaErrorName);
    }
    values.set(name, kept);
    bytes = next;
  };
  for (const [key, json] of seed) {
    try {
      put(keyOf(key), json);
    } catch {
      // an entry set would refuse is left out
    }
  }
  const state: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    get: async (key) => {
      const json = values.get(keyOf(key));
      return json === undefined ? undefined : parse(json);
    },
    set: async (key, value) => {
      const name = keyOf(key);
      let json: string | undefined;
      try {
        json = stringify(value);
      } catch (err) {
        throw new TypeError('The value has no JSON form.', { cause: err });
      }
      if (json === undefined) throw new TypeError('The value has no JSON form.');
      put(name, json);
    },
    remove: async (key) => {
      const name = keyOf(key);
      const before = values.get(name);
      if (before !== undefined) bytes -= stateEntryBytes(name, before);
      values.delete(name);
    },
    keys: async () => [...values.keys()],
  };
  const unavailable = async (): Promise<never> => Promise.reject(new Error(config.unavailable));
  const api: Record<string, unknown> = { version: config.version };
  const groups: Record<string, Record<string, unknown>> = {};
  // `group.call` sits in a group object, a call with no dot on window.damocles itself
  for (const op of config.ops) {
    const [group = '', call] = op.split('.');
    if (call === undefined) {
      api[group] = freeze(unavailable);
      continue;
    }
    const local = group === 'state' ? state[call] : undefined;
    (groups[group] ??= (api[group] = {}) as Record<string, unknown>)[call] = freeze(local ?? unavailable);
  }
  for (const calls of Object.values(groups)) freeze(calls);
  Object.defineProperty(globalThis, 'damocles', { value: freeze(api), enumerable: true });
}

/**
 * `value` as JSON a script element may hold: every `<` escaped, so no string in it ends the element or opens a comment, and
 * U+2028 and U+2029, which engines before ES2019 read as line ends in a string.
 */
const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/[<\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * The stub's script text for the page API's calls `ops`, its saved state starting from `seedJson` (`scriptJson` of the entries)
 * when given; it holds no `</script` or `<!--`, which would end or bend the element it sits in.
 */
function stubScript(ops: readonly string[], seedJson: string | undefined): string {
  const config: StubConfig = {
    version: ARTIFACT_PAGE_API_VERSION, ops, maxKeyChars: MAX_STATE_KEY_CHARS, maxDepth: MAX_STATE_DEPTH, maxKeys: MAX_STATE_KEYS,
    quotaBytes: STATE_QUOTA_BYTES, quotaErrorName: QUOTA_EXCEEDED_ERROR_NAME, unavailable: NOT_AVAILABLE,
  };
  const seed = seedJson === undefined ? '' : `, ${seedJson}`;
  const script = `(${installStandaloneApi.toString()})((${pageApiChecks.toString()}), ${JSON.stringify(config)}${seed});`;
  if (/<\/script|<!--/i.test(script)) throw new Error('The standalone stub holds text that would end its script element');
  return script;
}

/** The stub's script text for the page API's calls `ops`, its saved state starting from `seed`'s entries. */
export function standaloneStub({ ops = ARTIFACT_PAGE_OPS, seed }: { readonly ops?: readonly string[]; readonly seed?: ArtifactStateSnapshot } = {}): string {
  return stubScript(ops, seed === undefined ? undefined : scriptJson(seed));
}

/** The theme's `:root` rule: `color-scheme` and every --damocles-* variable; throws when a value is outside its token's strict format. */
export function standaloneThemeCss(look: ArtifactExportLook): string {
  const declarations = ARTIFACT_THEME_VARS.map(([name, token]) => {
    const value = look.palette[token];
    if (value === undefined || !isValidTokenValue(token, value)) throw new Error(`${token}: ${JSON.stringify(value)} is not a valid token value`);
    return `${name}: ${value};`;
  });
  return `:root { color-scheme: ${look.kind === 'dark' ? 'dark' : 'light'}; ${declarations.join(' ')} }`;
}

const escapeAttribute = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const unquoted = (inner: string): string => {
  const trimmed = inner.trim();
  return trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0] ? trimmed.slice(1, -1) : trimmed;
};
const fragmentOf = (ref: string): string => {
  const hash = ref.indexOf('#');
  return hash === -1 ? '' : ref.slice(hash);
};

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

class TooLarge extends Error {}

/** Reads and encodes each of the artifact's local files once, charging the page's cap at every place one lands. */
function inliner(folder: string) {
  const cache = new Map<string, Promise<string | undefined>>();
  let total = 0;
  const charge = (chars: number): void => {
    total += chars;
    if (total > MAX_STANDALONE_HTML_BYTES) throw new TooLarge();
  };
  const read = async (relPath: string): Promise<Buffer | undefined> => {
    if (!isAgentArtifactRelative(relPath)) return undefined;
    const file = await readFolderFile(folder, relPath, MAX_SERVED_FILE_BYTES);
    if (file.kind === 'tooLarge') throw new TooLarge();
    return file.kind === 'file' ? file.bytes : undefined;
  };
  const dataUrl = (mime: string, bytes: Uint8Array): string => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;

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
        return dataUrl(mime, Buffer.from(await css(bytes.toString('utf8'), relPath, depth)));
      })();
      cache.set(key, url);
    }
    return url.then((found) => (found === undefined ? undefined : `${found}${fragmentOf(ref)}`));
  };

  return { css, urlOf, placed, charge };
}

/** The artifact's saved state read as a bundle reads it, under its lock once its pending change was written; undefined when it has none. */
async function savedState(artifactId: string): Promise<ArtifactStateSnapshot | undefined> {
  await releaseArtifactState(artifactId);
  return underLock(artifactId, () => exportedState(artifactId));
}

export interface StandaloneOptions {
  /** The window's look, for the theme's variables. */
  readonly look?: ArtifactExportLook;
  /** The page's saved state starts at each load from the artifact's. */
  readonly includeState: boolean;
}

/**
 * Artifact `artifactId`'s index.html as one standalone file, from its files as they are now and, with `includeState`, its saved
 * state; undefined when it has no index.html; refused past MAX_STANDALONE_HTML_BYTES.
 */
export async function standaloneHtml(artifactId: string, options: StandaloneOptions): Promise<{ readonly bytes: Uint8Array; readonly fileName: string } | { readonly refused: LocalizedText } | undefined> {
  const folder = artifactFolderOf(artifactId);
  const seed = options.includeState ? await savedState(artifactId) : undefined;
  const index = await readFolderFile(folder, INDEX_FILE, MAX_SERVED_FILE_BYTES);
  if (index.kind !== 'file') return undefined;
  const themeCss = options.look === undefined ? undefined : standaloneThemeCss(options.look);
  const tooLarge = { refused: l('This page with its files inlined would be larger than {0} MB, the most a standalone page holds.', String(MAX_STANDALONE_HTML_BYTES / 1024 / 1024)) };
  const files = inliner(folder);
  const seedJson = seed === undefined ? undefined : scriptJson(seed);
  let html: string;
  try {
    files.charge(index.bytes.length);
    if (seedJson !== undefined) files.charge(Buffer.byteLength(seedJson));
    html = await inlinedPage(index.bytes.toString('utf8'), files, stubScript(ARTIFACT_PAGE_OPS, seedJson), themeCss);
  } catch (err) {
    if (err instanceof TooLarge) return tooLarge;
    throw err;
  }
  const bytes = Buffer.from(html, 'utf8');
  if (bytes.length > MAX_STANDALONE_HTML_BYTES) return tooLarge;
  return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), fileName: `${parsePageFolderId(artifactId)!.name}.html` };
}

type ParsedPage = { readonly documentElement: (Element & { readonly childNodes: ArrayLike<{ readonly nodeName: string; readonly innerHTML?: string; toString(): string }> }) | null; querySelectorAll(selector: string): ArrayLike<Element> };

/** `source` parsed with an `<html>` root, which linkedom gives only a document that has one. */
function parsedPage(source: string): ParsedPage {
  const parsed = (parseHTML(source) as unknown as { document: ParsedPage }).document;
  if (parsed.documentElement?.tagName.toLowerCase() === 'html') return parsed;
  return (parseHTML(`<html>${source.replace(/^\s*<!doctype[^>]*>/i, '')}</html>`) as unknown as { document: ParsedPage }).document;
}

async function inlinedPage(source: string, files: ReturnType<typeof inliner>, stub: string, themeCss: string | undefined): Promise<string> {
  const document = parsedPage(source);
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
        const url = await files.urlOf(ref, INDEX_FILE, 0);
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
    if (style !== null) element.setAttribute('style', await files.css(style, INDEX_FILE, 0, true));
    if (tag === 'style') element.textContent = await files.css(element.textContent ?? '', INDEX_FILE, 0);
  }
  const root = document.documentElement!;
  // only plain attribute names, so nothing written on the root element can close it before the policy
  const attributes = Array.from(root.attributes).filter((attribute) => ATTRIBUTE_NAME.test(attribute.name)).map((attribute) => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`).join('');
  // first in head, so the policy covers every element after it and the stub runs before any page script
  const prefix = [
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(STANDALONE_CSP)}">`,
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    // an icon of its own, so a browser asks no host for /favicon.ico
    '<link rel="icon" href="data:,">',
    `<script>${stub}</script>`,
    ...(themeCss === undefined ? [] : [`<style>${themeCss}</style>`]),
  ].join('');
  const children = Array.from(root.childNodes);
  const head = children.find((node) => node.nodeName.toLowerCase() === 'head');
  const rest = children.filter((node) => node !== head).map((node) => node.toString()).join('');
  // a byte order mark: a browser's encoding sniff reads it before any declaration, and the root's attributes can push the meta
  // charset past the 1024 bytes its prescan reads
  return `\uFEFF<!DOCTYPE html>\n<html${attributes}><head>${prefix}${head?.innerHTML ?? ''}</head>${rest}</html>\n`;
}
