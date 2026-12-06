import { lstatSync, type BigIntStats } from 'node:fs';

/**
 * A watched folder's identity: device, inode (on Windows the file ID) and birth time. ext4 gives a removed folder's inode to the
 * next one made, so only the birth time tells them apart there (docs/link-index.md "Watching").
 */
export interface FolderIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly ctimeNs: bigint;
}

/** A file's exact identity, device and inode, as hard links share it; an NTFS file id passes 2^53. */
export const identityOf = (stats: { readonly dev: bigint; readonly ino: bigint }): string => `${stats.dev}:${stats.ino}`;

export const folderIdentity = (stats: BigIntStats): FolderIdentity => ({ dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs, ctimeNs: stats.ctimeNs });

// procfs keeps no birth time, so statx gives it as 0, while libuv's fallback where statx is refused gives the change time
const STATX_PROBE = '/proc/self/stat';
// libuv stops calling statx for good once it is refused, so a refusal seen once holds for the process's life
let statxRefused = false;

/**
 * Whether this process's reads give birth times: off Linux always; on Linux unless libuv falls back from a refused statx (an old
 * seccomp profile), told by a procfs file, whose birth time statx gives as 0. Taken after a reading, a `true` holds for it too.
 */
export function birthTimesRead(): boolean {
  if (process.platform !== 'linux' || statxRefused) return !statxRefused;
  // eslint-disable-next-line damocles/no-sync -- a procfs read the kernel answers from memory, for a decision its callers make synchronously
  const probe = lstatSync(STATX_PROBE, { bigint: true, throwIfNoEntry: false });
  statxRefused = probe !== undefined && probe.birthtimeNs === probe.ctimeNs;
  return !statxRefused;
}

/** A reading's birth and change times, which tell apart the files or folders one inode held in turn. */
type Times = { readonly birthtimeNs: bigint; readonly ctimeNs: bigint };

// only a birth time equal to the change time in both readings may be libuv's stand-in
export const sameBirth = (identity: Times, stats: Times, read: () => boolean = birthTimesRead): boolean =>
  stats.birthtimeNs === identity.birthtimeNs || (identity.birthtimeNs === identity.ctimeNs && stats.birthtimeNs === stats.ctimeNs && !read());

/** Whether `stats` is the folder `identity` was taken of; `read` (`birthTimesRead`) is asked after `stats` was read. */
export const isSameFolder = (identity: FolderIdentity | undefined, stats: BigIntStats | undefined, read: () => boolean = birthTimesRead): boolean =>
  identity !== undefined && stats?.isDirectory() === true && stats.dev === identity.dev && stats.ino === identity.ino && sameBirth(identity, stats, read);
