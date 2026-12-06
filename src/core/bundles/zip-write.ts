// Writing a zip in memory on fflate, yielding to the event loop between chunks so a large file never holds up core's other work.
import { Deflate, Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { MAX_ENTRY_RATIO } from './limits';

export interface ZipWriteEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
  // already compressed (an image, a font): written as it is
  readonly stored?: boolean;
}

// A fixed time keeps two writes of the same entries byte for byte the same.
const ENTRY_TIME = new Date(Date.UTC(2020, 0, 1));
// Bytes compressed between yields to the event loop.
const WRITE_CHUNK = 256 * 1024;

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The size `bytes` deflate to at the level the archive uses, compressed a chunk at a time. */
async function deflatedSize(bytes: Uint8Array): Promise<number> {
  let size = 0;
  const deflater = new Deflate({ level: 9 }, (chunk) => {
    size += chunk.length;
  });
  for (let at = 0; at < bytes.length; at += WRITE_CHUNK) {
    deflater.push(bytes.subarray(at, at + WRITE_CHUNK), at + WRITE_CHUNK >= bytes.length);
    await tick();
  }
  if (bytes.length === 0) deflater.push(bytes, true);
  return size;
}

/** A zip of `entries` in their order; an entry that would deflate past the readers' ratio is stored instead. */
export async function writeZip(entries: readonly ZipWriteEntry[]): Promise<Uint8Array> {
  const out: Uint8Array[] = [];
  let failed: Error | undefined;
  let ended = false;
  const zip = new Zip((err, chunk, final) => {
    if (err) failed = err;
    else out.push(chunk);
    if (final) ended = true;
  });
  for (const { name, bytes, stored: compressed } of entries) {
    const stored = compressed === true || (await deflatedSize(bytes)) * MAX_ENTRY_RATIO < bytes.length;
    const file = stored ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 9 });
    file.mtime = ENTRY_TIME;
    zip.add(file);
    for (let at = 0; at < bytes.length; at += WRITE_CHUNK) {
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
