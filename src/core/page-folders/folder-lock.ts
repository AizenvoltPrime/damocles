// The cross-process lock of a page or state folder (docs/invariants.md "Design mode", "Artifacts"): two processes can share a
// home (`control.sharedHome`), so a read-modify-write of a core-owned file there runs under it.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as lockfile from 'proper-lockfile';

// The stale and wait settings of memory-outbox.ts: a holder that stops refreshing for 20 s is gone; waits run past that.
const LOCK_STALE_MS = 20_000;
const LOCK_UPDATE_MS = 2_000;
const LOCK_WAIT = { retries: 150, factor: 1.3, minTimeout: 5, maxTimeout: 250, randomize: true };

/**
 * Runs `body` holding `dir`'s lock, the sibling `<dir>.lock` folder, creating `dir` first unless `create` is false; then a
 * missing `dir` stays missing, and the lock fails (ENOENT) only when `dir`'s parent is gone too.
 */
export async function withFolderLock<T>(dir: string, body: () => Promise<T>, { create = true }: { readonly create?: boolean } = {}): Promise<T> {
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  // proper-lockfile retries every failure, a gone parent's ENOENT included, so that is told before it
  else await fs.access(path.dirname(dir));
  let compromised: Error | undefined;
  const release = await lockfile.lock(dir, {
    realpath: false,
    stale: LOCK_STALE_MS,
    update: LOCK_UPDATE_MS,
    retries: LOCK_WAIT,
    onCompromised: (err) => {
      compromised = err;
    },
  });
  try {
    const result = await body();
    if (compromised) throw new Error(`The lock on ${dir} was lost while it was held: ${compromised.message}`);
    return result;
  } finally {
    if (!compromised) await release();
  }
}
