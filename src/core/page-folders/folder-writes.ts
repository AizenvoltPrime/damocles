// Core's writes to one page folder, or to one state folder, run one at a time in call order (D65). Across processes the folder's
// lock (`folder-lock.ts`) orders them; in one process this lane does, since a chat's subagents run in its process.
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { renameWithRetry } from '../config/json-config-write';

const lanes = new Map<string, Promise<unknown>>();

// Case-insensitive volumes spell one folder many ways.
function laneKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

/**
 * Runs `fn` once every write queued before it on `dir`'s lane settled. `fn` never calls another `withFolderWrite` on the same
 * lane, which would wait for itself.
 */
export function withFolderWrite<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = laneKey(dir);
  const run = (lanes.get(key) ?? Promise.resolve()).then(fn);
  const settled = run.then(() => undefined, () => undefined);
  lanes.set(key, settled);
  void settled.then(() => {
    if (lanes.get(key) === settled) lanes.delete(key);
  });
  return run;
}

/** Writes `value` as JSON through a temporary file and a rename, so a reader never sees half a file. */
export function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  return writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Writes `text` through a temporary file and a rename. `mode` is the new file's, before the umask; `createFolder: false` refuses
 * (ENOENT) a folder that is gone instead of creating it. A failed write leaves no temporary file.
 */
export async function writeTextAtomic(file: string, text: string | Uint8Array, options: { readonly mode?: number; readonly createFolder?: boolean } = {}): Promise<void> {
  if (options.createFolder !== false) await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, text, options.mode === undefined ? undefined : { mode: options.mode });
    await renameWithRetry(temp, file);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
}

/**
 * Writes `bytes` as `file` in an existing folder through a temporary file and a hard link, which never replaces a file the file
 * system names `file` in any spelling; false where one is there. A reader never sees half a file, and no temporary file is left.
 */
export async function writeNewFile(file: string, bytes: Uint8Array, { mode }: { readonly mode?: number } = {}): Promise<boolean> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, bytes, { mode });
    await fs.link(temp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    await fs.rm(temp, { force: true });
  }
}
