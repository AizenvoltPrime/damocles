import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import picomatch from 'picomatch';
import type { Walk } from './walk';
import { MAX_WALK_ERRORS } from './walk-protocol';

/**
 * A recursive watch's listing of its tree (docs/invariants.md "macOS watches share a budget of FSEvents streams, never libuv's"),
 * run in the walk process: every path below the root with its change stamps, read with lstat, no link entered.
 */
export interface StampSpec {
  readonly root: string;
  // picomatch globs (dot: true) against '/'-separated paths below the root: a path one matches is neither listed nor entered
  readonly ignore: readonly string[];
  // the listing ends once it listed this many paths, which its caller counts as cut short
  readonly maxEntries: number;
}

/** A listed path's lstat: modified and changed times in ms, and 1 for a folder. */
export type Stamp = readonly [mtimeMs: number, ctimeMs: number, folder: 0 | 1];

/** A stamp listing's walk: `files` yields one batch a folder, and `stamps` holds each listed path's stamp, set before its batch. */
export interface StampWalk extends Walk {
  readonly stamps: Map<string, Stamp>;
}

// lstats of one folder in flight at once.
const STAT_BATCH = 32;

const errnoCode = (err: unknown): string | undefined => (err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Lists spec.root as `StampSpec` says; rejects where the root cannot be listed. A folder or entry that cannot be read is in `errors`. */
export function listStamps(spec: StampSpec, signal: AbortSignal | undefined): StampWalk {
  const stamps = new Map<string, Stamp>();
  const errors: string[] = [];
  // the end names only the first MAX_WALK_ERRORS
  const failed = (err: unknown): void => {
    if (errors.length < MAX_WALK_ERRORS) errors.push(messageOf(err));
  };
  const ahead = new Set<Promise<unknown>>();
  const ignored = picomatch([...spec.ignore], { dot: true });
  const track = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(() => undefined, () => undefined);
    ahead.add(settled);
    void settled.then(() => ahead.delete(settled));
    return work;
  };
  let budget = spec.maxEntries;
  async function* files(): AsyncGenerator<readonly string[], void, undefined> {
    const pending = [''];
    for (let rel = pending.pop(); rel !== undefined && budget > 0; rel = pending.pop()) {
      const abs = rel === '' ? spec.root : path.join(spec.root, rel);
      let entries: Dirent[];
      try {
        entries = await track(fs.readdir(abs, { withFileTypes: true }));
      } catch (err) {
        if (rel === '' || errnoCode(err) === undefined) throw err;
        // gone or no longer a folder since its parent listed it: nothing below it is there
        if (errnoCode(err) !== 'ENOENT' && errnoCode(err) !== 'ENOTDIR') failed(err);
        continue;
      }
      if (signal?.aborted) throw new Error('Operation aborted');
      const names = entries.map((entry) => (rel === '' ? entry.name : path.join(rel, entry.name))).filter((name) => !ignored(name.split(path.sep).join('/')));
      const listed: string[] = [];
      for (let at = 0; at < names.length && budget > 0; at += STAT_BATCH) {
        const batch = names.slice(at, at + Math.min(STAT_BATCH, budget));
        const stats = await Promise.all(batch.map((name) => track(fs.lstat(path.join(spec.root, name))).catch((err: unknown) => {
          if (errnoCode(err) === undefined) throw err;
          if (errnoCode(err) !== 'ENOENT') failed(err);
          return undefined;
        })));
        if (signal?.aborted) throw new Error('Operation aborted');
        for (const [index, name] of batch.entries()) {
          const each = stats[index];
          if (each === undefined) continue;
          const folder = each.isDirectory();
          stamps.set(name, [each.mtimeMs, each.ctimeMs, folder ? 1 : 0]);
          listed.push(name);
          budget--;
          if (folder) pending.push(name);
        }
      }
      yield listed;
    }
  }
  return { files: files(), errors, modified: new Map(), stamps, readsAhead: () => ahead.size, readsSettled: () => Promise.all(ahead).then(() => undefined) };
}
