// ImportAsset (PD-46, D101): copies a font or image into a design's or an artifact's assets/, and a script, stylesheet or JSON
// library into an artifact's, from a project file, a file of the chat's machine or an https URL.
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { namesAvifBrand } from '../../shared/themes/image-header';
import type { ImportAssetDetails } from '../../shared/types/design';
import { FetchRefusedError, readBodyCapped, RedirectRefusedError, safeFetch } from '../pi-session/web-access/safe-fetch';
import { resolveReadPathAsync, resolveToCwd } from '../pi-session/tools/search-tools';
import type { ProjectFiles } from './citations';
import { ASSETS_DIR, MAX_DESIGN_FILES } from './design-paths';
import { readFolderFile, statFolderFile, withFolderWrite, writeNewFile } from '../page-folders';
import { designAssetAllowsWrite } from './design-places';
import { asciiFolded } from '../name-case';
import { isUnsafeWindowsName } from '../../shared/relative-path';

export const MAX_ASSET_BYTES: number = 5 * 1024 * 1024;
export const ASSET_EXTENSIONS: ReadonlySet<string> = new Set(['woff', 'woff2', 'ttf', 'otf', 'png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'svg', 'ico']);
/** The library types only an artifact takes, checked by their name's extension since text cannot be sniffed; each is a type the page is served. */
const LIBRARY_EXTENSIONS: ReadonlySet<string> = new Set(['js', 'mjs', 'css', 'json']);
const ARTIFACT_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([...ASSET_EXTENSIONS, ...LIBRARY_EXTENSIONS]);
const FETCH_TIMEOUT_MS = 30_000;

/** Where ImportAsset copies: a design takes fonts and images only, an artifact libraries too. */
export type AssetTarget = 'design' | 'artifact';

/** The source extensions ImportAsset copies into `target`. */
export const assetExtensionsOf = (target: AssetTarget): ReadonlySet<string> => (target === 'artifact' ? ARTIFACT_ASSET_EXTENSIONS : ASSET_EXTENSIONS);
const typesOf = (target: AssetTarget): string => (target === 'artifact' ? 'font, image or library' : 'font or image');

/** Thrown for a source ImportAsset refuses; its message is a clause without end punctuation, which callers build sentences on. */
export class AssetRefusedError extends Error {}

/** Thrown for a source not copied, such as for a permission or write rule's refusal; its message is complete sentences. */
export class AssetRefusedSentenceError extends Error {}

/** A file type `sniffAsset` recognises by its bytes. */
export type AssetKind = 'png' | 'jpeg' | 'gif' | 'webp' | 'avif' | 'ico' | 'woff' | 'woff2' | 'sfnt' | 'svg';

/** The extensions each sniffed type may carry, the first one given to a name that has none; each is in ASSET_EXTENSIONS. */
const KIND_EXTENSIONS: Readonly<Record<AssetKind, readonly string[]>> = {
  png: ['png'], jpeg: ['jpg', 'jpeg'], gif: ['gif'], webp: ['webp'], avif: ['avif'], ico: ['ico'], woff: ['woff'], woff2: ['woff2'], sfnt: ['ttf', 'otf'], svg: ['svg'],
};

const ascii = (bytes: Uint8Array, start: number, end: number): string => Buffer.from(bytes.subarray(start, end)).toString('latin1');

const SVG_PROLOG_PART = /^(?:\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s[^>]*>)/i;

/** `bytes` decoded as UTF-8, or undefined when they are not valid UTF-8. */
function utf8Text(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch (err) {
    if (err instanceof TypeError) return undefined;
    throw err;
  }
}

/** Whether `bytes` are UTF-8 XML whose root element is `<svg>`: declarations, comments and a doctype may come first. */
function isSvg(bytes: Uint8Array): boolean {
  const text = utf8Text(bytes);
  if (text === undefined) return false;
  let rest = text;
  for (let match = SVG_PROLOG_PART.exec(rest); match && match[0].length > 0; match = SVG_PROLOG_PART.exec(rest)) rest = rest.slice(match[0].length);
  return /^<svg[\s/>]/.test(rest);
}

/** The type `bytes` hold by their magic bytes, or undefined for any other content. */
export function sniffAsset(bytes: Uint8Array): AssetKind | undefined {
  const head = ascii(bytes, 0, 12);
  if (bytes.length >= 8 && bytes[0] === 0x89 && head.slice(1, 8) === 'PNG\r\n\x1a\n') return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (namesAvifBrand(bytes) === true) return 'avif';
  // an icon directory with at least one image
  if (bytes.length >= 6 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0 && (bytes[4]! | bytes[5]!) !== 0) return 'ico';
  if (head.startsWith('wOFF')) return 'woff';
  if (head.startsWith('wOF2')) return 'woff2';
  if (head.startsWith('OTTO') || head.startsWith('true') || (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0)) return 'sfnt';
  return isSvg(bytes) ? 'svg' : undefined;
}

/** A name safe as one file of assets/: letters, digits, `.`, `-` and `_`. */
function assetName(source: string): string {
  const base = path.basename(source).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[.-]+/, '');
  return base === '' ? 'asset' : base;
}

/** Refuses `bytes` (named `shown`) unless they are UTF-8 text with no NUL byte, as the library type `extension` names. */
function checkLibrary(bytes: Uint8Array, extension: string, shown: string): void {
  if (bytes.includes(0) || utf8Text(bytes) === undefined) throw new AssetRefusedError(`${shown} is named .${extension} but is not UTF-8 text without NUL bytes, so it was not copied`);
}

/**
 * The assets/ name of `bytes` from source name `name` (named `shown` to the model): their sniffed type must be one of
 * ImportAsset's and match the name's extension, and a name with no extension takes the sniffed type's. For an artifact, a
 * library's extension decides it, as UTF-8 text with no NUL byte, and needs to be in the name, since text is not sniffed.
 */
function sniffedName(bytes: Uint8Array, name: string, shown: string, target: AssetTarget): string {
  const safe = assetName(name);
  const extension = path.extname(safe).slice(1).toLowerCase();
  if (target === 'artifact' && LIBRARY_EXTENSIONS.has(extension)) {
    checkLibrary(bytes, extension, shown);
    return safe;
  }
  const kind = sniffAsset(bytes);
  if (!kind && target === 'artifact' && extension === '') {
    throw new AssetRefusedError(`${shown} has no extension and holds no font or image; a script, stylesheet or JSON file needs its extension in the name (${[...LIBRARY_EXTENSIONS].map((text) => `.${text}`).join(', ')}), since text is not sniffed`);
  }
  if (!kind) throw new AssetRefusedError(`${shown} holds no ${typesOf(target)} ImportAsset copies (${[...assetExtensionsOf(target)].join(', ')}); its bytes are no such file`);
  if (extension === '') return `${safe}.${KIND_EXTENSIONS[kind][0]!}`;
  if (!KIND_EXTENSIONS[kind].includes(extension)) throw new AssetRefusedError(`${shown} is named .${extension} but holds ${kind === 'sfnt' ? 'a TrueType or OpenType font' : `a ${kind.toUpperCase()} file`}, so it was not copied`);
  return safe;
}

/**
 * The bytes of source `source` (named `file` in the refusal), read through one handle whose identity matches the walked entry:
 * a regular file, not a link unless `follow`, with one hard link and at most `maxBytes` bytes. `follow` reads where a link leads,
 * as pi's Read does, for a path whose target the gate judged.
 */
export async function readAssetSource(source: string, file: string, maxBytes: number = MAX_ASSET_BYTES, follow = false): Promise<Buffer> {
  const tooLarge = (): AssetRefusedError => new AssetRefusedError(`${file} is larger than ${maxBytes / 1024 / 1024} MiB`);
  let linked: BigIntStats;
  try {
    linked = follow ? await fs.stat(source, { bigint: true }) : await fs.lstat(source, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') throw new AssetRefusedError(`${file} does not exist`);
    throw err;
  }
  if (!linked.isFile()) throw new AssetRefusedError(`${file} is not a regular file`);
  let handle: FileHandle;
  try {
    // O_NOFOLLOW is POSIX only; on win32 the identity check below catches a link swapped in after the lstat.
    handle = await fs.open(source, constants.O_RDONLY | (follow ? 0 : constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new AssetRefusedError(`${file} is not a regular file`);
    throw err;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== linked.dev || opened.ino !== linked.ino) throw new AssetRefusedError(`${file} is not a regular file`);
    // A hard link shares its bytes with a name outside the project, which no path check sees.
    if (opened.nlink !== 1n) throw new AssetRefusedError(`${file} has more than one hard link`);
    if (opened.size > BigInt(maxBytes)) throw tooLarge();
    // One byte past the size the handle gave, so a file that grew after the stat is refused, never read whole.
    const size = Number(opened.size);
    const buffer = Buffer.allocUnsafe(size + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > size) throw new AssetRefusedError(`${file} changed while it was read`);
    }
    return buffer.subarray(0, total);
  } finally {
    await handle.close();
  }
}

/** A file read for ImportAsset: the assets/ name it asks for, its bytes, and its source as the call named it. */
export interface AssetBytes {
  readonly name: string;
  readonly bytes: Buffer;
  readonly source: string;
}

/** The file ImportAsset copied, its size and its source, as a design's result names them. */
export type CopiedAsset = Required<Omit<ImportAssetDetails, 'sha256'>>;

/** What `storeAsset` did: the file it names, and whether it wrote it rather than reusing an identical one. */
export type StoredAsset = CopiedAsset & { readonly written: boolean };

const detailsOf = ({ asset, bytes, source }: StoredAsset): CopiedAsset => ({ asset, bytes, source });

// With a `-<n>` number and writeNewFile's `.<uuid>.tmp` suffix after it, a name stays within a file system's 255 bytes.
const MAX_ASSET_NAME_CHARS = 200;

/**
 * The identity of `<folder>/assets`, a folder of its own at that place below `folder`'s real path, never a link, and named
 * `assets` exactly, the one spelling pages load and bundles carry; undefined while it is missing.
 */
async function assetsFolderIdentity(folder: string): Promise<BigIntStats | undefined> {
  const dir = path.join(folder, ASSETS_DIR);
  let identity: BigIntStats;
  try {
    identity = await fs.lstat(dir, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const [real, folderReal] = await Promise.all([fs.realpath(dir), fs.realpath(folder)]);
  if (!identity.isDirectory() || asciiFolded(path.relative(folderReal, real)) !== ASSETS_DIR) throw new AssetRefusedError(`${ASSETS_DIR}/ is a link or leads out of its folder, so nothing was copied into it`);
  // a case-insensitive volume names another spelling of the folder `assets` too
  const entries = await fs.readdir(folder);
  if (!entries.includes(ASSETS_DIR)) {
    const spelled = entries.find((entry) => asciiFolded(entry, true) === ASSETS_DIR) ?? ASSETS_DIR;
    throw new AssetRefusedError(`${spelled}/ is spelled in another case than ${ASSETS_DIR}/, which pages load and bundles carry, so nothing was copied into it; rename it to ${ASSETS_DIR}/`);
  }
  return identity;
}

/** Whether the file system names an entry `file` in any spelling it takes as the same name. */
async function entryAt(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Whether `relPath` of `folder` is a regular file of one name in place there (`statFolderFile`) holding `bytes`, read only at their size. */
async function holdsBytes(folder: string, relPath: string, bytes: Buffer): Promise<boolean> {
  const held = await statFolderFile(folder, relPath, bytes.length);
  if (held.kind !== 'file' || held.size !== bytes.length) return false;
  const read = await readFolderFile(folder, relPath, bytes.length);
  return read.kind === 'file' && read.bytes.equals(bytes);
}

/**
 * Writes `asset` as `<folder>/assets/<name>`, a `.jpeg` name as `.jpg`, which the serve policy of every app version serves, cut to
 * MAX_ASSET_NAME_CHARS: a regular file of the same name and bytes is reused, and a name taken in any case by another entry, one the
 * file system takes as an entry's in its own comparison, or one Windows reads as a device, gives a numbered name, so no version
 * holds two names differing only in case. `admit` runs on the folder-relative path it writes, before `assets/` is made and again
 * once it is in place, and refuses it by throwing; the write goes through a temp file linked into that same `assets/`
 * (`writeNewFile`), which never replaces a file, so a name taken meanwhile gives the next number.
 */
export async function storeAsset(folder: string, asset: AssetBytes, admit?: (relPath: string) => Promise<void>): Promise<StoredAsset> {
  const { bytes, source } = asset;
  const named = asset.name.replace(/\.jpeg$/i, '.jpg');
  const ext = path.extname(named);
  const stem = named.slice(0, named.length - ext.length).slice(0, MAX_ASSET_NAME_CHARS - ext.length);
  const name = `${stem}${ext}`;
  const dir = path.join(folder, ASSETS_DIR);
  let listed = await assetsFolderIdentity(folder);
  const taken = new Map(listed === undefined ? [] : (await fs.readdir(dir)).map((entry) => [asciiFolded(entry, true), entry]));
  for (let n = 1; n <= MAX_DESIGN_FILES; n++) {
    const candidate = n === 1 ? name : `${stem}-${n}${ext}`;
    if (isUnsafeWindowsName(candidate)) continue;
    const relPath = `${ASSETS_DIR}/${candidate}`;
    const held = taken.get(asciiFolded(candidate, true));
    if (held === candidate && (await holdsBytes(folder, relPath, bytes))) return { asset: relPath, bytes: bytes.length, source, written: false };
    if (held !== undefined || (listed !== undefined && (await entryAt(path.join(dir, candidate))))) continue;
    await admit?.(relPath);
    if (listed === undefined) await fs.mkdir(dir, { recursive: true });
    const placed = await assetsFolderIdentity(folder);
    if (placed === undefined || (listed !== undefined && (placed.dev !== listed.dev || placed.ino !== listed.ino))) throw new AssetRefusedError(`${ASSETS_DIR}/ changed while ${candidate} was written, so nothing was copied into it`);
    listed = placed;
    await admit?.(relPath);
    if (await writeNewFile(path.join(dir, candidate), bytes)) return { asset: relPath, bytes: bytes.length, source, written: true };
  }
  throw new AssetRefusedError(`assets/ already holds ${MAX_DESIGN_FILES} other files named like ${name}`);
}

/**
 * Project file `file` (relative to the working folder, resolved through the host's confinement rule): a regular file with one
 * link, of an extension `target` takes, at most 5 MiB; a library must hold what its extension names.
 */
export async function projectAsset(files: ProjectFiles, file: string, target: AssetTarget = 'design'): Promise<AssetBytes> {
  const resolved = await files.resolve(file);
  if (!resolved.ok) throw new AssetRefusedError(resolved.reason);
  const extension = path.extname(resolved.path).slice(1).toLowerCase();
  if (!assetExtensionsOf(target).has(extension)) throw new AssetRefusedError(`${file} is not a ${typesOf(target)} ImportAsset copies (${[...assetExtensionsOf(target)].join(', ')})`);
  const bytes = await readAssetSource(resolved.path, file);
  if (LIBRARY_EXTENSIONS.has(extension)) checkLibrary(bytes, extension, file);
  return { name: assetName(resolved.path), bytes, source: file };
}

/**
 * Stores `asset` into design folder `folder`'s assets/ (`storeAsset`) in the folder's write lane (D65), admitting only a file of that
 * design's own assets/ in place below the designs folder (`designAssetAllowsWrite`).
 */
export async function storeDesignAsset(folder: string, asset: AssetBytes): Promise<CopiedAsset> {
  return detailsOf(await withFolderWrite(folder, () => storeAsset(folder, asset, async (relPath) => {
    if (!designAssetAllowsWrite(folder, path.join(folder, ...relPath.split('/')))) throw new AssetRefusedError(`${relPath} does not lie in this design's own assets/ in the designs folder, through a link or another hard link`);
  })));
}

/**
 * `file`, a path on the chat's machine: a regular file with one link, at most 5 MiB, whose type is one ImportAsset copies into
 * `target` and matches its name. A symbolic link is followed as pi's Read follows it.
 */
export async function fileAsset(file: string, cwd: string, target: AssetTarget = 'design'): Promise<AssetBytes> {
  // The file pi's Read opens for `file`, which the gate's Read rules and control-file check judged where it leads (D101).
  const source = await resolveReadPathAsync(resolveToCwd(file, cwd));
  const bytes = await readAssetSource(source, file, MAX_ASSET_BYTES, true);
  return { name: sniffedName(bytes, source, file, target), bytes, source: file };
}

/**
 * Downloads https `url` through the SSRF-guarded fetch, which refuses a private-network address and http at every redirect: at
 * most 5 MiB, whose type is one ImportAsset copies into `target` and matches the URL's name. A redirect off the URL's host to a
 * host `hostRefused` names is not followed (D101). Only `signal` aborts; a refusal or the timeout is refused.
 */
export async function urlAsset(url: string, signal: AbortSignal, hostRefused: (url: string) => boolean, target: AssetTarget = 'design'): Promise<AssetBytes> {
  if (!URL.canParse(url)) throw new AssetRefusedError(`${url} is not a URL`);
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new AssetRefusedError(`${url} is not an https URL`);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const redirectRefused = (location: string): boolean => new URL(location).hostname !== parsed.hostname && hostRefused(location);
  let bytes: Buffer;
  try {
    const response = await safeFetch(parsed.href, { signal: AbortSignal.any([signal, timeout]) }, { httpsOnly: true, redirectRefused });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AssetRefusedError(`${url} answered HTTP ${response.status}`);
    }
    bytes = Buffer.from(await readBodyCapped(response, MAX_ASSET_BYTES));
  } catch (err) {
    if (signal.aborted || err instanceof AssetRefusedError) throw err;
    if (err instanceof RedirectRefusedError) {
      throw new AssetRefusedError(`${url} redirects to ${err.location}, whose host a WebFetch rule in the user's permission settings covers, so it was not followed; import that URL as its own call, which the rules judge`);
    }
    if (err instanceof FetchRefusedError) throw new AssetRefusedError(err.message);
    if (timeout.aborted) throw new AssetRefusedError(`${url} did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds`);
    throw err;
  }
  const name = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1);
  return { name: sniffedName(bytes, name, url, target), bytes, source: url };
}
