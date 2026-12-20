// A folder of content-addressed objects: each file is named by the SHA-256 of its raw bytes and holds them zlib-compressed.
// Puts and sweeps change the folder; callers hold the folder's lock around both, so a sweep never removes an object a put
// is about to name.
import { createHash } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { deflate, inflate } from 'node:zlib';
import { readFolderFile } from './file-read';
import { writeTextAtomic } from './folder-writes';

const deflateAsync = promisify(deflate);
const inflateAsync = promisify(inflate);

const SHA256 = /^[0-9a-f]{64}$/;

/** What zlib may add to incompressible bytes (5 bytes per 16 KiB stored block), so an object of `n` raw bytes is below n plus this. */
export const DEFLATE_SLACK_BYTES: number = 64 * 1024;

export const isSha256 = (value: unknown): value is string => typeof value === 'string' && SHA256.test(value);

export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// zlib's own failures (`Z_DATA_ERROR`, `Z_BUF_ERROR`) and an output past `maxOutputLength`: bytes no object of that name holds
function isInflateFailure(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && (code.startsWith('Z_') || code === 'ERR_BUFFER_TOO_LARGE');
}

/** An object that is not a file of its own or does not hold the bytes it is named for. */
export class DamagedObjectError extends Error {}

export interface ContentStore {
  /** Whether an object of that hash is there. */
  has(sha256: string): Promise<boolean>;
  /** Stores `bytes` unless an object of that hash is there; answers the hash. Objects are checked when read, never when put. */
  put(bytes: Uint8Array): Promise<string>;
  /** The raw bytes of object `sha256`, at most `maxBytes` of them; undefined when there is none. Throws DamagedObjectError when it does not hash to its name. */
  read(sha256: string, maxBytes: number): Promise<Buffer | undefined>;
  /** Removes every object `keep` does not name, and every leftover temp file; answers how many objects went. */
  sweep(keep: ReadonlySet<string>): Promise<number>;
}

/** The content store in `folder`, created at the first put. A put or sweep throws when `folder` is a link or no folder. */
export function contentStore(folder: string): ContentStore {
  const fileOf = (sha256: string): string => {
    if (!SHA256.test(sha256)) throw new Error(`Not a SHA-256 object name: ${JSON.stringify(sha256.slice(0, 80))}`);
    return path.join(folder, sha256);
  };
  const has = async (sha256: string): Promise<boolean> => {
    try {
      return (await fs.lstat(fileOf(sha256))).isFile();
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  };
  // a junction reads as a link, so neither a put nor a sweep reaches a folder it leads to
  const folderIsThere = async (): Promise<boolean> => {
    let stat;
    try {
      stat = await fs.lstat(folder);
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
    if (!stat.isDirectory()) throw new Error(`${folder} is not a folder of its own, so its objects are not changed`);
    return true;
  };
  /** Object `sha256`'s raw bytes through the confined read; 'wrong' for one that is not a file of its own or does not hash to its name. */
  const load = async (sha256: string, maxBytes: number): Promise<Buffer | 'missing' | 'wrong'> => {
    fileOf(sha256);
    const read = await readFolderFile(folder, sha256, maxBytes + DEFLATE_SLACK_BYTES);
    if (read.kind === 'missing') return 'missing';
    if (read.kind !== 'file') return 'wrong';
    let bytes: Buffer;
    try {
      bytes = await inflateAsync(read.bytes, { maxOutputLength: Math.max(1, maxBytes) });
    } catch (err) {
      if (isInflateFailure(err)) return 'wrong';
      throw err;
    }
    return bytes.length <= maxBytes && sha256Of(bytes) === sha256 ? bytes : 'wrong';
  };
  return {
    has,
    async put(bytes) {
      const sha256 = sha256Of(bytes);
      if (!(await folderIsThere())) await fs.mkdir(folder, { recursive: true });
      else if (await has(sha256)) return sha256;
      await writeTextAtomic(fileOf(sha256), await deflateAsync(bytes), { mode: 0o600, createFolder: false });
      return sha256;
    },
    async read(sha256, maxBytes) {
      const bytes = await load(sha256, maxBytes);
      if (bytes === 'missing') return undefined;
      if (bytes === 'wrong') throw new DamagedObjectError(`The object ${fileOf(sha256)} does not hold the bytes it is named for`);
      return bytes;
    },
    async sweep(keep) {
      if (!(await folderIsThere())) return 0;
      const entries: Dirent[] = await fs.readdir(folder, { withFileTypes: true });
      let removed = 0;
      for (const entry of entries) {
        const { name } = entry;
        if (keep.has(name) || entry.isDirectory()) continue;
        const object = SHA256.test(name);
        if (!object && !name.endsWith('.tmp')) continue;
        // rm unlinks a link and never follows it
        await fs.rm(path.join(folder, name), { force: true });
        if (object) removed++;
      }
      return removed;
    },
  };
}
