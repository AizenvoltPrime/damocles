// Writing a zip on fflate, in memory or streamed, yielding to the event loop between chunks so a large file never holds up the
// process's other work.
import { crc32 } from 'node:zlib';
import { Deflate, Zip, ZipPassThrough, type ZipInputFile } from 'fflate';
import { MAX_ENTRY_RATIO } from './limits';

export interface ZipWriteEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
  // already compressed (an image, a font): written as it is
  readonly stored?: boolean;
}

// A fixed time keeps two writes of the same entries byte for byte the same. fflate writes the zone-less DOS time from the
// Date's local fields, so it is built from local fields at each write to read 2020-01-01 00:00:00 in every time zone.
const entryTime = (): Date => new Date(2020, 0, 1);
// Bytes compressed between yields to the event loop.
const WRITE_CHUNK = 256 * 1024;

// Level 9's general purpose flag bits (APPNOTE 4.4.4), as fflate's ZipDeflate writes them.
const LEVEL_9_FLAG = 1;
// The end of central directory record counts entries in 16 bits.
const MAX_ENTRIES = 0xffff;

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** `bytes` deflated at the archive's level a chunk at a time, with their CRC-32; throws once `signal` aborts. */
async function deflated(bytes: Uint8Array, signal: AbortSignal | undefined): Promise<{ readonly chunks: readonly Uint8Array<ArrayBuffer>[]; readonly size: number; readonly crc: number }> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let crc = 0;
  const deflater = new Deflate({ level: 9 }, (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
  });
  for (let at = 0; at < bytes.length; at += WRITE_CHUNK) {
    signal?.throwIfAborted();
    const chunk = bytes.subarray(at, at + WRITE_CHUNK);
    crc = crc32(chunk, crc);
    deflater.push(chunk, at + WRITE_CHUNK >= bytes.length);
    await tick();
  }
  if (bytes.length === 0) deflater.push(bytes, true);
  return { chunks, size, crc };
}

/** A streamed zip would pass its bound with the entry it refused. */
export class ZipTooLarge extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`The zip would be larger than ${maxBytes} bytes`);
    this.maxBytes = maxBytes;
  }
}

// a stored entry's local header (30 bytes and the name), its data descriptor, its central record (46 and the name), and the
// end of the central directory
const LOCAL_HEADER = 30;
const DATA_DESCRIPTOR = 16;
const CENTRAL_RECORD = 46;
const CENTRAL_END = 22;

/**
 * A zip of `entries` as they arrive, every entry stored, its bytes yielded before the next entry is pulled, so it holds one
 * entry at a time. No ZIP64: it throws ZipTooLarge before the entry that would take it past `maxBytes`, which must stay
 * under 4 GiB, and throws before a 65,536th entry.
 */
export async function* zipStream(entries: AsyncIterable<ZipWriteEntry>, maxBytes: number): AsyncGenerator<Uint8Array> {
  let ready: Uint8Array[] = [];
  let failed: Error | undefined;
  const zip = new Zip((err, chunk) => {
    if (err) failed = err;
    else ready.push(chunk);
  });
  const drain = (): Uint8Array[] => {
    if (failed) throw failed;
    const out = ready;
    ready = [];
    return out;
  };
  let written = 0;
  let central = CENTRAL_END;
  let count = 0;
  for await (const { name, bytes } of entries) {
    if (++count > MAX_ENTRIES) throw new Error(`A zip without ZIP64 holds at most ${MAX_ENTRIES.toLocaleString('en')} entries`);
    const nameBytes = Buffer.byteLength(name);
    if (written + LOCAL_HEADER + nameBytes + bytes.length + DATA_DESCRIPTOR + central + CENTRAL_RECORD + nameBytes > maxBytes) throw new ZipTooLarge(maxBytes);
    written += LOCAL_HEADER + nameBytes + bytes.length + DATA_DESCRIPTOR;
    central += CENTRAL_RECORD + nameBytes;
    const file = new ZipPassThrough(name);
    file.mtime = entryTime();
    zip.add(file);
    // the CRC runs on each chunk as it is pushed, so a large entry yields to the event loop between chunks
    for (let at = 0; at < bytes.length; at += WRITE_CHUNK) {
      file.push(bytes.subarray(at, at + WRITE_CHUNK), at + WRITE_CHUNK >= bytes.length);
      yield* drain();
      await tick();
    }
    if (bytes.length === 0) file.push(bytes, true);
    yield* drain();
  }
  zip.end();
  yield* drain();
}

/**
 * A zip of `entries` in their order, each deflated once; an entry that would deflate past the readers' ratio is stored instead.
 * Throws between chunks once `signal` aborts.
 */
export async function writeZip(entries: readonly ZipWriteEntry[], signal?: AbortSignal): Promise<Uint8Array> {
  const out: Uint8Array[] = [];
  let failed: Error | undefined;
  let ended = false;
  const zip = new Zip((err, chunk, final) => {
    if (err) failed = err;
    else out.push(chunk);
    if (final) ended = true;
  });
  for (const { name, bytes, stored: compressed } of entries) {
    const packed = compressed === true ? undefined : await deflated(bytes, signal);
    if (packed && packed.size * MAX_ENTRY_RATIO >= bytes.length) {
      const file: ZipInputFile = { filename: name, size: bytes.length, crc: packed.crc, compression: 8, flag: LEVEL_9_FLAG, mtime: entryTime() };
      zip.add(file);
      packed.chunks.forEach((chunk, at) => file.ondata!(null, chunk, at === packed.chunks.length - 1));
      continue;
    }
    const file = new ZipPassThrough(name);
    file.mtime = entryTime();
    zip.add(file);
    for (let at = 0; at < bytes.length; at += WRITE_CHUNK) {
      signal?.throwIfAborted();
      file.push(bytes.subarray(at, at + WRITE_CHUNK), at + WRITE_CHUNK >= bytes.length);
      await tick();
    }
    if (bytes.length === 0) file.push(bytes, true);
  }
  zip.end();
  if (failed) throw failed;
  if (!ended) throw new Error('The zip did not finish');
  const total = out.reduce((sum, chunk) => sum + chunk.length, 0);
  const archive = new Uint8Array(total);
  let offset = 0;
  for (const chunk of out) {
    archive.set(chunk, offset);
    offset += chunk.length;
  }
  return archive;
}
