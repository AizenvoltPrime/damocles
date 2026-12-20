// Reading a zip as hostile input: the central directory's sizes are bounds, never trusted, and every entry is inflated off the
// event loop within the reader's limits. Reading is pure: nothing here writes a file, so no name inside an archive reaches the disk.
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { crc32, inflateRaw as inflateRawCallback } from 'node:zlib';
import { LocalizedError, type LocalizedText } from '../../shared/localized-text';
import { l, verbatim } from '../l10n';
import { nameKey } from '../name-case';
import { MAX_ENTRY_NAME_BYTES, type ArchiveLimits } from './limits';

const inflateRaw = promisify(inflateRawCallback);

/** Why a zip is refused by the checks every reader shares; a reader of one format adds its own reasons. */
export type ZipRefusal =
  | 'tooLarge' | 'notZip' | 'tooManyEntries' | 'uncompressedTooLarge' | 'ratio' | 'symlink' | 'duplicate' | 'badName'
  | 'unexpectedEntry' | 'encrypted' | 'method' | 'corrupt' | 'entryTooLarge';

export class ArchiveRefusedError<Reason extends string = ZipRefusal> extends LocalizedError {
  readonly reason: Reason;

  constructor(reason: Reason, text: LocalizedText, options?: ErrorOptions) {
    super(text, options);
    this.name = 'ArchiveRefusedError';
    this.reason = reason;
  }
}

/** One entry as the central directory lists it, its name as its bytes read one character per byte. */
export interface CentralEntry {
  readonly name: string;
  readonly madeBy: number;
  readonly external: number;
  readonly flags: number;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly localOffset: number;
}

const refused = (reason: ZipRefusal, text: LocalizedText, cause?: unknown): ArchiveRefusedError =>
  new ArchiveRefusedError(reason, text, cause === undefined ? undefined : { cause });
const megabytes = (bytes: number): string => String(Math.round(bytes / 1024 / 1024));
// A size with its unit, so a cap under 1 MB is never worded as 0 MB.
const sizeText = (bytes: number): LocalizedText => (bytes < 1024 * 1024 ? l('{0} KB', String(Math.round(bytes / 1024))) : l('{0} MB', megabytes(bytes)));
const corrupt = (): ArchiveRefusedError => refused('corrupt', l('This file is damaged: its zip structure cannot be read.'));
const notZip = (): ArchiveRefusedError => refused('notZip', l('This file is not a zip archive.'));
// One character per byte.
const entryName = (bytes: Uint8Array, at: number, length: number): string => Buffer.from(bytes.buffer, bytes.byteOffset + at, length).toString('latin1');

// The end of central directory record: its 22 bytes plus a comment of at most 65535 bytes end the file.
function endOfDirectory(data: DataView): number {
  const lowest = Math.max(0, data.byteLength - 22 - 0xffff);
  for (let at = data.byteLength - 22; at >= lowest; at--) {
    if (data.getUint32(at, true) === 0x06054b50) return at;
  }
  throw notZip();
}

/** Why an entry name is refused before its shape is checked: a path that could leave a folder, or a character outside visible ASCII. */
export function unsafeName(name: string): boolean {
  return name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').some((part) => part === '..' || part === '.')
    || /[^\x21-\x7e]/.test(name);
}

/** A bundle entry's name as UTF-8, or undefined when its bytes are not UTF-8 or it could leave a folder or hide a character. */
export function entryText(name: string): string | undefined {
  let text: string;
  try {
    // a leading byte order mark stays, so the name differs from the one it would otherwise decode to
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(name, 'latin1'));
  } catch (err) {
    if (err instanceof TypeError) return undefined;
    throw err;
  }
  // eslint-disable-next-line no-control-regex -- C0, DEL and C1 controls name no file
  if (/[\u0000-\u001f\u007f-\u009f\\]/.test(text) || text.startsWith('/') || /^[A-Za-z]:/.test(text)) return undefined;
  return text.split('/').some((part) => part === '' || part === '.' || part === '..') ? undefined : text;
}

// A bundle travels between hosts, so names are keyed as the widest volume compares them: case folded and composed (NFC).
const sharedKey = (relPath: string): string => nameKey(relPath.normalize('NFC'), true);

/**
 * Why `paths`, '/' separated below one folder, cannot all be written there on every host: two a volume may open as one file
 * (`twins`, their indexes in order), or one that is a file and a folder on another's path (its index); undefined when none.
 */
export function clashingPaths(paths: readonly string[]): { readonly twins: readonly [number, number] } | { readonly fileAndFolder: number } | undefined {
  const byKey = new Map<string, number>();
  for (const [at, relPath] of paths.entries()) {
    const key = sharedKey(relPath);
    const twin = byKey.get(key);
    if (twin !== undefined) return { twins: [twin, at] };
    byKey.set(key, at);
  }
  for (const key of byKey.keys()) {
    const segments = key.split('/');
    for (let depth = 1; depth < segments.length; depth++) {
      const file = byKey.get(segments.slice(0, depth).join('/'));
      if (file !== undefined) return { fileAndFolder: file };
    }
  }
  return undefined;
}

/** `clashingPaths` of a bundle's `paths` in words, each path named as `shown` names it. */
export function pathClash(paths: Iterable<string>, shown: (relPath: string) => LocalizedText): LocalizedText | undefined {
  const list = [...paths];
  const clash = clashingPaths(list);
  if (clash === undefined) return undefined;
  if ('twins' in clash) return l('This bundle names {0} and {1}, which a file system may read as one file.', shown(list[clash.twins[0]]!), shown(list[clash.twins[1]]!));
  return l('This bundle holds {0} both as a file and as a folder.', shown(list[clash.fileAndFolder]!));
}

/** The central directory's entries, names as their bytes read one character per byte; sizes are bounds, never trusted. */
export function directoryEntries(bytes: Uint8Array, maxEntries: number): CentralEntry[] {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22) throw notZip();
  const end = endOfDirectory(data);
  const total = data.getUint16(end + 10, true);
  const directorySize = data.getUint32(end + 12, true);
  const directoryOffset = data.getUint32(end + 16, true);
  if (total === 0xffff || directoryOffset === 0xffffffff) throw refused('corrupt', l('This file uses ZIP64, which Damocles does not read.'));
  if (total > maxEntries) throw refused('tooManyEntries', l('This file holds {0} entries; Damocles reads at most {1}.', String(total), String(maxEntries)));
  if (directoryOffset + directorySize > end) throw corrupt();
  const entries: CentralEntry[] = [];
  let at = directoryOffset;
  for (let i = 0; i < total; i++) {
    if (at + 46 > end || data.getUint32(at, true) !== 0x02014b50) throw corrupt();
    const nameLength = data.getUint16(at + 28, true);
    if (at + 46 + nameLength > end) throw corrupt();
    if (nameLength > MAX_ENTRY_NAME_BYTES) throw refused('badName', l('This file holds an entry whose name is longer than {0} bytes.', String(MAX_ENTRY_NAME_BYTES)));
    entries.push({
      name: entryName(bytes, at + 46, nameLength),
      madeBy: data.getUint16(at + 4, true),
      flags: data.getUint16(at + 8, true),
      method: data.getUint16(at + 10, true),
      crc: data.getUint32(at + 16, true),
      compressedSize: data.getUint32(at + 20, true),
      size: data.getUint32(at + 24, true),
      external: data.getUint32(at + 38, true),
      localOffset: data.getUint32(at + 42, true),
    });
    at += 46 + nameLength + data.getUint16(at + 30, true) + data.getUint16(at + 32, true);
  }
  return entries;
}

/** Refuses a link, a folder or another non-file entry, an encrypted one and a compression method other than stored or deflate. */
export function checkEntryKind(entry: CentralEntry): void {
  const type = (entry.external >>> 16) & 0o170000;
  // a unix mode's file type sits in the upper 16 bits of the external attributes; any maker may set it
  if (type === 0o120000) throw refused('symlink', l('This file holds a symbolic link ({0}), which Damocles refuses.', verbatim(entry.name)));
  if ((entry.madeBy >> 8 === 3 && type !== 0 && type !== 0o100000) || entry.name.endsWith('/')) {
    throw refused('unexpectedEntry', l('This file holds {0}, which is not a file.', verbatim(entry.name)));
  }
  if ((entry.flags & 0x1) !== 0) throw refused('encrypted', l('This file is encrypted, which Damocles does not read.'));
  if (entry.method !== 0 && entry.method !== 8) throw refused('method', l('This file is compressed in a way Damocles does not read.'));
}

/** A zip read entry by entry on demand, within `limits`: each name once exactly, its total inflated size counted across reads. */
export interface ZipReader {
  readonly names: readonly string[];
  readonly entries: readonly CentralEntry[];
  // the entry's bytes, inflated within `cap`; undefined for a name the zip lacks
  read(name: string, cap: number): Promise<Uint8Array | undefined>;
}

export function openZip(bytes: Uint8Array, limits: ArchiveLimits): ZipReader {
  if (bytes.length > limits.archiveBytes) throw refused('tooLarge', l('This file is larger than {0} MB, the most Damocles reads.', megabytes(limits.archiveBytes)));
  const entries = directoryEntries(bytes, limits.entries);
  const byName = new Map<string, CentralEntry>();
  for (const entry of entries) {
    if (byName.has(entry.name)) throw refused('duplicate', l('This file names {0} twice.', verbatim(entry.name)));
    byName.set(entry.name, entry);
  }
  let total = 0;
  // one read at a time, so each inflates within what the reads before it left of the uncompressed total
  let previous: Promise<unknown> = Promise.resolve();
  return {
    names: [...byName.keys()],
    entries,
    read(name, cap) {
      const entry = byName.get(name);
      if (!entry) return Promise.resolve(undefined);
      const content = previous.then(async () => {
        checkEntryKind(entry);
        const inflated = await inflateEntry(storedBytes(bytes, entry), entry, limits, total, cap);
        total += inflated.length;
        return inflated;
      });
      previous = content.then(() => undefined, () => undefined);
      return content;
    },
  };
}

/** The entry's stored bytes, from its local header; the central directory's sizes bound the slice and nothing else. */
export function storedBytes(bytes: Uint8Array, entry: CentralEntry): Uint8Array {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = entry.localOffset;
  if (at + 30 > bytes.length || data.getUint32(at, true) !== 0x04034b50) throw corrupt();
  const nameLength = data.getUint16(at + 26, true);
  const extraLength = data.getUint16(at + 28, true);
  const start = at + 30 + nameLength + extraLength;
  if (nameLength > MAX_ENTRY_NAME_BYTES || start > bytes.length || entryName(bytes, at + 30, nameLength) !== entry.name) throw corrupt();
  if (start + entry.compressedSize > bytes.length) throw corrupt();
  return bytes.subarray(start, start + entry.compressedSize);
}

/**
 * Inflates one entry off the event loop, with the smallest of `cap`, the ratio and the archive's remaining total as the
 * inflater's hard output bound, and refuses with the bound that was passed. The declared size and the central directory's
 * CRC-32 are checked against what came out.
 */
export async function inflateEntry(stored: Uint8Array, entry: CentralEntry, limits: ArchiveLimits, totalBefore: number, cap: number): Promise<Uint8Array> {
  const check = (produced: number): void => {
    if (produced > cap) throw refused('entryTooLarge', l('{0} in this file is larger than {1}.', verbatim(entry.name), sizeText(cap)));
    if (produced > limits.ratio * stored.length) throw refused('ratio', l('{0} in this file inflates more than {1} times its size, which Damocles refuses.', verbatim(entry.name), String(limits.ratio)));
    if (totalBefore + produced > limits.uncompressedBytes) throw refused('uncompressedTooLarge', l('This file holds more than {0} MB once unpacked, the most Damocles reads.', megabytes(limits.uncompressedBytes)));
  };
  let content: Uint8Array;
  if (entry.method === 0) {
    check(stored.length);
    // a copy, so a kept entry does not hold the whole archive in memory
    content = stored.slice();
  } else {
    const bound = Math.min(cap, limits.ratio * stored.length, limits.uncompressedBytes - totalBefore);
    let inflated: Buffer;
    try {
      inflated = await inflateRaw(stored, { maxOutputLength: Math.max(bound, 1) });
    } catch (err) {
      // the output passed the bound: one byte more is what the three refusals are told from
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') check(bound + 1);
      throw refused('corrupt', l('{0} in this file cannot be unpacked.', verbatim(entry.name)), err);
    }
    check(inflated.length);
    // its own buffer: a small result may be a view of the allocation pool
    content = inflated.byteOffset === 0 && inflated.buffer.byteLength === inflated.length ? new Uint8Array(inflated.buffer) : new Uint8Array(inflated);
  }
  if (content.length !== entry.size) throw corrupt();
  if (crc32(content) !== entry.crc) throw refused('corrupt', l('{0} in this file does not match its checksum.', verbatim(entry.name)));
  return content;
}

/** A regular file's bytes, refused past `max` from its size before it is read. */
export async function readCappedFile(file: string, max: number): Promise<Uint8Array> {
  const handle = await fs.open(file, 'r');
  try {
    return await readCappedHandle(handle, file, max);
  } finally {
    await handle.close();
  }
}

/** The open file's bytes: read until its size is reached, since one read may return fewer bytes than asked. */
export async function readCappedHandle(handle: Pick<FileHandle, 'stat' | 'read'>, file: string, max: number): Promise<Uint8Array> {
  const stat = await handle.stat();
  if (!stat.isFile()) throw refused('notZip', l('{0} is not a file.', verbatim(file)));
  if (stat.size > max) throw refused('tooLarge', l('This file is larger than {0} MB, the most Damocles reads.', megabytes(max)));
  const bytes = new Uint8Array(stat.size);
  let total = 0;
  while (total < stat.size) {
    const { bytesRead } = await handle.read(bytes, total, stat.size - total, total);
    if (bytesRead === 0) throw refused('corrupt', l('{0} changed while Damocles read it.', verbatim(file)));
    total += bytesRead;
  }
  return bytes;
}
