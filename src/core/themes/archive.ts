// The .damocles-theme file (docs/themes.md "Sharing"): a zip holding theme.json, assets/<sha256>.<ext> and LICENSES/<name>.txt and
// nothing else. Reading is pure: nothing here writes a file, so no name inside an archive ever reaches the disk.
import { LocalizedError, type LocalizedText } from '../../shared/localized-text';
import { MAX_FONT_BYTES, sniffFont } from '../../shared/themes/fonts';
import { MAX_THEME_ASSETS } from '../../shared/themes/limits';
import { MAX_MOVING_BYTES } from '../../shared/themes/wallpapers';
import { l, verbatim } from '../l10n';
import { sniffAsset } from '../design/assets';
import { checkWallpaper } from './assets';
import { sniffVideo } from '../../shared/themes/video-header';
import { sha256Of } from './blobs';
import { FontInfoError, readFontInfo } from './font-info';
import { readSpriteHeader, SpriteHeaderError } from './sprite-header';
import { MAX_THEME_FILE_BYTES } from './store';
import {
  ArchiveRefusedError, checkEntryKind, directoryEntries, inflateEntry, MAX_ENTRY_RATIO, openZip as openSharedZip, readCappedFile, storedBytes, unsafeName, writeZip,
  type ArchiveLimits, type CentralEntry, type ZipReader as SharedZipReader, type ZipRefusal, type ZipWriteEntry,
} from '../bundles';

export { ArchiveRefusedError, MAX_ENTRY_NAME_BYTES, MAX_ENTRY_RATIO, readCappedFile, readCappedHandle, type ArchiveLimits } from '../bundles';

export const MAX_ARCHIVE_BYTES: number = 100 * 1024 * 1024;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES: number = 256 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES: number = MAX_THEME_ASSETS;
export const MAX_LICENSE_BYTES: number = 256 * 1024;

export const ARCHIVE_LIMITS: ArchiveLimits = {
  archiveBytes: MAX_ARCHIVE_BYTES,
  uncompressedBytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  entries: MAX_ARCHIVE_ENTRIES,
  ratio: MAX_ENTRY_RATIO,
};

export const THEME_ENTRY = 'theme.json';
// The asset extensions an archive may carry; each must match what its bytes sniff as.
export const ASSET_EXTENSIONS: readonly string[] = ['png', 'apng', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'mp4', 'm4v', 'webm', 'woff2', 'woff', 'ttf', 'otf', 'svg'];
const FONT_EXTENSIONS: Readonly<Record<string, string>> = { woff2: 'woff2', woff: 'woff', ttf: 'ttf', otf: 'otf' };
const ASSET_ENTRY = /^assets\/([0-9a-f]{64})\.([a-z0-9]{2,5})$/;
const LICENSE_ENTRY = /^LICENSES\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}\.txt$/;

export type ArchiveRefusal = ZipRefusal | 'noTheme' | 'badTheme' | 'hashMismatch' | 'typeMismatch' | 'asset';

export interface ArchiveAsset {
  readonly ext: string;
  readonly bytes: Uint8Array;
}

export interface ThemeArchive {
  // theme.json parsed, not yet validated
  readonly themeJson: unknown;
  readonly assets: ReadonlyMap<string, ArchiveAsset>;
  // LICENSES/<name>.txt by name, as UTF-8 text
  readonly licenses: ReadonlyMap<string, string>;
  readonly uncompressedBytes: number;
}

const refused = (reason: ArchiveRefusal, text: LocalizedText, cause?: unknown): ArchiveRefusedError<ArchiveRefusal> =>
  new ArchiveRefusedError(reason, text, cause === undefined ? undefined : { cause });
const megabytes = (bytes: number): string => String(Math.round(bytes / 1024 / 1024));
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The entries of a theme file: each name safe, a file, one of the three shapes, and named once whatever its case. */
function checkedEntries(entries: readonly CentralEntry[]): readonly CentralEntry[] {
  const seen = new Set<string>();
  for (const entry of entries) {
    const { name } = entry;
    if (unsafeName(name)) throw refused('badName', l('This theme file holds an entry named {0}, which could reach outside it.', verbatim(name.replace(/[^\x20-\x7e]/g, '?'))));
    checkEntryKind(entry);
    if (name !== THEME_ENTRY && !ASSET_ENTRY.test(name) && !LICENSE_ENTRY.test(name)) {
      throw refused('unexpectedEntry', l('This theme file holds {0}; a theme file holds only theme.json, assets/ and LICENSES/.', verbatim(name)));
    }
    const folded = name.toLowerCase();
    if (seen.has(folded)) throw refused('duplicate', l('This file names {0} twice.', verbatim(name)));
    seen.add(folded);
  }
  return entries;
}

/** A zip read entry by entry on demand (a VS Code .vsix): the same bounds as a theme file, its names any shape. */
export interface ZipReader extends SharedZipReader {
  // the zip read whole as a .damocles-theme, from the directory already parsed
  themeArchive(limits?: ArchiveLimits): Promise<ThemeArchive>;
}

export function openZip(bytes: Uint8Array, limits: ArchiveLimits): ZipReader {
  const zip = openSharedZip(bytes, limits);
  return {
    ...zip,
    themeArchive(themeLimits = ARCHIVE_LIMITS) {
      if (zip.entries.length > themeLimits.entries) throw refused('tooManyEntries', l('This file holds {0} entries; Damocles reads at most {1}.', String(zip.entries.length), String(themeLimits.entries)));
      return archiveOf(bytes, zip.entries, themeLimits);
    },
  };
}

/** The cap on one entry's inflated size by its kind: theme.json, a license, an asset (a moving wallpaper is the largest). */
function entryCap(name: string): number {
  if (name === THEME_ENTRY) return MAX_THEME_FILE_BYTES;
  if (LICENSE_ENTRY.test(name)) return MAX_LICENSE_BYTES;
  return MAX_MOVING_BYTES;
}

// What sniffed bytes are called in a refusal: the format's own name, which no language translates.
const FORMAT_NAMES: Readonly<Record<string, string>> = { sfnt: 'TrueType or OpenType', ttf: 'TrueType', otf: 'OpenType', collection: 'TrueType Collection', jpeg: 'JPEG', webp: 'WebP', webm: 'WebM' };
const heldType = (sniffed: string | undefined): LocalizedText => (sniffed === undefined ? l('a file of another type') : l('a {0} file', FORMAT_NAMES[sniffed] ?? sniffed.toUpperCase()));

/** Refuses an asset whose bytes are not the type its extension names, or that fail that type's header checks and caps. */
async function checkAsset(sha256: string, ext: string, bytes: Uint8Array): Promise<void> {
  const name = `assets/${sha256}.${ext}`;
  const fontKind = FONT_EXTENSIONS[ext];
  if (fontKind !== undefined) {
    const sniffed = sniffFont(bytes);
    if (sniffed !== fontKind) throw refused('typeMismatch', l('{0} is named .{1} but holds {2}.', verbatim(name), ext, heldType(sniffed)));
    if (bytes.length > MAX_FONT_BYTES) throw refused('asset', l('{0} is larger than {1} MB, the most a theme bundles.', verbatim(name), megabytes(MAX_FONT_BYTES)));
    try {
      await readFontInfo(bytes);
    } catch (err) {
      if (err instanceof FontInfoError) throw refused('asset', l('{0} is not a font Damocles reads: {1}', verbatim(name), err.text), err);
      throw err;
    }
    return;
  }
  const sniffed = sniffVideo(bytes) ?? sniffAsset(bytes);
  if (sniffed !== SNIFFED_BY_EXTENSION[ext]) throw refused('typeMismatch', l('{0} is named .{1} but holds {2}.', verbatim(name), ext, heldType(sniffed)));
  try {
    if (ext === 'svg') readSpriteHeader(bytes);
    else checkWallpaper(bytes, name);
  } catch (err) {
    if (err instanceof SpriteHeaderError) throw refused('asset', l('{0} was refused: {1}', verbatim(name), err.text), err);
    if (err instanceof LocalizedError) throw refused('asset', l('{0} was refused: {1}', verbatim(name), err.text), err);
    throw err;
  }
}

// What the bytes of each image, video and SVG extension sniff as.
const SNIFFED_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'png', apng: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', avif: 'avif', gif: 'gif', mp4: 'mp4', m4v: 'mp4', webm: 'webm', svg: 'svg',
};

/** Every entry of a .damocles-theme file, checked whole before anything uses it; throws ArchiveRefusedError naming the first refusal. */
export async function readThemeArchive(bytes: Uint8Array, limits: ArchiveLimits = ARCHIVE_LIMITS): Promise<ThemeArchive> {
  if (bytes.length > limits.archiveBytes) throw refused('tooLarge', l('This theme file is larger than {0} MB, the most Damocles reads.', megabytes(limits.archiveBytes)));
  return archiveOf(bytes, directoryEntries(bytes, limits.entries), limits);
}

async function archiveOf(bytes: Uint8Array, listed: readonly CentralEntry[], limits: ArchiveLimits): Promise<ThemeArchive> {
  const entries = checkedEntries(listed);
  let total = 0;
  let themeJson: unknown;
  let hasTheme = false;
  const assets = new Map<string, ArchiveAsset>();
  const licenses = new Map<string, string>();
  for (const entry of entries) {
    // between entries the event loop runs: one entry's copy, hash and checksum is the longest stretch
    await tick();
    const content = await inflateEntry(storedBytes(bytes, entry), entry, limits, total, entryCap(entry.name));
    total += content.length;
    if (entry.name === THEME_ENTRY) {
      try {
        themeJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content));
      } catch (err) {
        throw refused('badTheme', l('theme.json in this theme file is not JSON.'), err);
      }
      hasTheme = true;
      continue;
    }
    const asset = ASSET_ENTRY.exec(entry.name);
    if (asset) {
      const [, sha256, ext] = asset as unknown as [string, string, string];
      if (!ASSET_EXTENSIONS.includes(ext)) throw refused('unexpectedEntry', l('This theme file holds {0}; .{1} is not an asset type a theme carries.', verbatim(entry.name), ext));
      if (assets.has(sha256)) throw refused('duplicate', l('This theme file holds the asset {0} twice.', sha256));
      if (sha256Of(content) !== sha256) throw refused('hashMismatch', l('{0} in this theme file does not match its SHA-256.', verbatim(entry.name)));
      await checkAsset(sha256, ext, content);
      assets.set(sha256, { ext, bytes: content });
      continue;
    }
    try {
      licenses.set(entry.name.slice('LICENSES/'.length), new TextDecoder('utf-8', { fatal: true }).decode(content));
    } catch (err) {
      throw refused('asset', l('{0} in this theme file is not UTF-8 text.', verbatim(entry.name)), err);
    }
  }
  if (!hasTheme) throw refused('noTheme', l('This theme file holds no theme.json.'));
  return { themeJson, assets, licenses, uncompressedBytes: total };
}

/** A picked file read as a .damocles-theme: its size is checked before a byte of it is read. */
export async function readThemeArchiveFile(file: string, limits: ArchiveLimits = ARCHIVE_LIMITS): Promise<ThemeArchive> {
  return readThemeArchive(await readCappedFile(file, limits.archiveBytes), limits);
}

// Types already compressed are stored as they are.
const STORED_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'apng', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'mp4', 'm4v', 'webm', 'woff2', 'woff']);

/** A .damocles-theme file of `themeText`, the assets by sha256 with their extensions, and license texts by name. */
export async function writeThemeArchive(themeText: string, assets: ReadonlyMap<string, ArchiveAsset>, licenses: ReadonlyMap<string, string> = new Map()): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const entries: ZipWriteEntry[] = [{ name: THEME_ENTRY, bytes: encoder.encode(themeText) }];
  for (const [sha256, asset] of assets) {
    if (!/^[0-9a-f]{64}$/.test(sha256) || !ASSET_EXTENSIONS.includes(asset.ext)) throw new Error(`${sha256}.${asset.ext} is not an asset entry`);
    entries.push({ name: `assets/${sha256}.${asset.ext}`, bytes: asset.bytes, stored: STORED_EXTENSIONS.has(asset.ext) });
  }
  for (const [name, text] of licenses) {
    if (!LICENSE_ENTRY.test(`LICENSES/${name}`)) throw new Error(`${name} is not a license entry name`);
    entries.push({ name: `LICENSES/${name}`, bytes: encoder.encode(text) });
  }
  return writeZip(entries);
}
