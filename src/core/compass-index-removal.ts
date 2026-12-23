import type { Dirent } from 'node:fs';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { log } from './logger';

/** The folder older versions keep the indexes of the removed Compass feature in, which `removeCompassIndex` deletes. */
export function compassIndexRoot(): string {
  return path.join(os.homedir(), '.damocles', 'compass');
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Deletes this computer's Compass indexes; never rejects. What cannot be deleted, as an index an older Damocles holds open on
 * Windows, stays for the next start.
 */
export async function removeCompassIndex(): Promise<void> {
  const root = compassIndexRoot();
  try {
    await fs.lstat(root);
    const entry = (await fs.readdir(path.dirname(root), { withFileTypes: true })).find(({ name }) => name === path.basename(root));
    if (!entry) return;
    const failures: unknown[] = [];
    await removeEntry(path.dirname(root), entry, failures);
    if (failures.length > 0) log('[CompassIndexRemoval] %d entries of %s stay until the next start, the first: %s', failures.length, root, failures[0]);
    else log('[CompassIndexRemoval] deleted %s', root);
  } catch (err) {
    if (!isMissing(err)) log('[CompassIndexRemoval] %s stays: %s', root, err);
  }
}

// Never fs.rm: after an EPERM on Windows it chmods and lists through a link. readdir calls every reparse point a link, so only a
// real folder is walked, and a link goes as itself.
async function removeEntry(parent: string, entry: Dirent, failures: unknown[]): Promise<void> {
  const target = path.join(parent, entry.name);
  try {
    if (entry.isDirectory()) {
      const before = failures.length;
      for (const child of await fs.readdir(target, { withFileTypes: true })) await removeEntry(target, child, failures);
      if (failures.length === before) await fs.rmdir(target);
    } else {
      await fs.unlink(target);
    }
  } catch (err) {
    if (!isMissing(err)) failures.push(err);
  }
}
