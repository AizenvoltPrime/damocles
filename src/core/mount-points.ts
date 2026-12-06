// Whether a folder is where a whole file system is mounted (docs/invariants.md "Checkpoints"), read without starting a process.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { log } from './logger';
import { mountRows, windowsDriveMounts } from './mountinfo';

const MOUNTINFO = '/proc/self/mountinfo';

/** This process's mount table; undefined, with a log line, when the system has no procfs or refuses it. */
export function readMountInfo(file: string = MOUNTINFO): string | undefined {
  try {
    // eslint-disable-next-line damocles/no-sync -- a procfs read the kernel answers from memory, for a decision its callers make synchronously
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw err;
    log('[Mounts] %s is unreadable (%s); no folder is taken for a whole file system mount', file, code);
    return undefined;
  }
}

/**
 * Whether any of `folders` (absolute, resolved) is a whole file system's mount point. Linux: the mount table, read at each call
 * since mounts change while the app runs, lists it as a mount point whose root is `/`, so a bind mount of a subfolder is not
 * one, nor a Windows drive mount that shows a folder of its drive (`windowsDriveMounts`). macOS: it sits directly under
 * `/Volumes`, where the system mounts every volume but the startup disk. Elsewhere: none.
 */
export function isWholeFileSystemMount(folders: readonly string[], platform: NodeJS.Platform = process.platform, read: () => string | undefined = readMountInfo): boolean {
  if (platform === 'darwin') return folders.some((folder) => path.posix.dirname(folder) === '/Volumes');
  if (platform !== 'linux') return false;
  const table = read();
  if (table === undefined) return false;
  // a later row mounts over an earlier one at the same point, so the last row is the one a path reaches
  const visible = new Map(mountRows(table).map((row) => [row.mountPoint, row.root]));
  const drives = new Map(windowsDriveMounts(table).map((drive) => [drive.mountPoint, drive.prefix.length]));
  return folders.some((folder) => visible.get(folder) === '/' && !drives.get(folder));
}
