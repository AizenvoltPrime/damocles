import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { nameKey } from './name-case';

/**
 * Whether `abs`, the entry `name` of a folder whose real path is `parentReal`, opens itself rather than another place. On Windows
 * Node types every reparse point a link in a listing and lstat takes a junction to a volume GUID path, or a mounted volume, for a
 * folder; only the real path tells a cloud placeholder or a deduplicated file, which resolves to itself, from a junction or a mount
 * point. False where the real path cannot be read; a failure outside the file system throws.
 */
export async function resolvesInPlace(parentReal: string, name: string, abs: string): Promise<boolean> {
  let real: string;
  try {
    real = await fs.realpath(abs);
  } catch (err) {
    if (!(err instanceof Error) || (err as NodeJS.ErrnoException).code === undefined) throw err;
    return false;
  }
  if (path.dirname(real) !== parentReal) return false;
  const base = path.basename(real);
  // a key match only says the names may be one entry; a junction to a sibling the key folds onto has one too
  return base === name || (nameKey(base) === nameKey(name) && (await sameFile(abs, real)));
}

// An ino no file system vouches for: none given, or Windows' FILE_INVALID_FILE_ID.
const NO_FILE_ID: ReadonlySet<bigint> = new Set([0n, 0xffff_ffff_ffff_ffffn]);

/** `abs`'s device and ino as lstat reads them, undefined where it cannot be read or the volume gives no file id. */
async function identityOf(abs: string): Promise<string | undefined> {
  try {
    // bigint: a Windows file id (the NTFS file reference) uses all 64 bits, past what a double holds exactly
    const stat = await fs.lstat(abs, { bigint: true });
    return NO_FILE_ID.has(stat.ino) ? undefined : `${stat.dev}:${stat.ino}`;
  } catch (err) {
    if (!(err instanceof Error) || (err as NodeJS.ErrnoException).code === undefined) throw err;
    return undefined;
  }
}

/**
 * Whether `a` and `b` name one file: lstat finds the same device and ino at both. False where either cannot be read or the volume
 * gives no file id; a failure outside the file system throws.
 */
export async function sameFile(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([identityOf(a), identityOf(b)]);
  return first !== undefined && first === second;
}

/** `abs`'s real path, undefined where it cannot be read; a failure outside the file system throws. */
export async function realFolder(abs: string): Promise<string | undefined> {
  try {
    return await fs.realpath(abs);
  } catch (err) {
    if (!(err instanceof Error) || (err as NodeJS.ErrnoException).code === undefined) throw err;
    return undefined;
  }
}
