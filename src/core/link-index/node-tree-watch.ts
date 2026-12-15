// Recursive tree watches on Node's fs.watch, and on macOS on a host's SubscribeTree, for the hosts' TreeWatcherFactory
// (docs/link-index.md "Watching").
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SubscribeTree, TreeChanges, TreeWatch, TreeWatcherFactory, WatchPool } from '../../platform/tree-watcher';
import { mountRows, NETWORK_FS } from '../mountinfo';

type Log = (line: string) => void;

// A watch that failed is opened again after this delay, doubled per failure up to the maximum.
const REOPEN_FIRST_MS = 1000;
const REOPEN_MAX_MS = 60_000;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/** `fs.watch` with `recursive`, which Windows gives natively (ReadDirectoryChangesW) and which follows no link. */
export function watchRecursive(root: string, changes: TreeChanges, log: Log): TreeWatch {
  return watchNative(root, changes, log, true);
}

/** One `fs.watch` of `root`, of every folder below it with `recursive`, opened again after a failure. */
function watchNative(root: string, changes: TreeChanges, log: Log, recursive: boolean): TreeWatch {
  let watcher: fs.FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  let failures = 0;
  let disposed = false;
  const open = (): void => {
    const handle = fs.watch(root, { recursive }, (eventType, filename: string | null | undefined) => {
      if (disposed || handle !== watcher) return;
      // libuv reports an overflowed change buffer as a change with no name, never as an error
      if (typeof filename !== 'string' || filename === '') {
        changes.rescan();
        return;
      }
      // and names the watched folder itself, absolute, once it is deleted
      if (path.isAbsolute(filename)) {
        lost(new Error(`${root} was removed`));
        return;
      }
      failures = 0;
      changes.changed(path.join(root, filename), eventType === 'rename');
    });
    handle.on('error', (err) => {
      if (handle === watcher) lost(err);
    });
    // the index keeps no process alive
    handle.unref();
    watcher = handle;
  };
  const lost = (err: unknown): void => {
    watcher?.close();
    watcher = undefined;
    log(`[link-index] watching ${root} failed: ${errorText(err)}`);
    changes.unwatched();
    reopenLater();
  };
  const reopenLater = (): void => {
    if (disposed) return;
    const delay = Math.min(REOPEN_MAX_MS, REOPEN_FIRST_MS * 2 ** failures++);
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed) return;
      try {
        open();
      } catch {
        reopenLater();
        return;
      }
      changes.rescan();
    }, delay);
    timer.unref();
  };
  try {
    open();
  } catch (err) {
    lost(err);
  }
  return {
    ready: Promise.resolve(),
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
      watcher?.close();
      watcher = undefined;
    },
  };
}

// a folder gone or closed to this user holds nothing a walker reads, and its parent's watch reports it
const NOTHING_TO_WATCH: ReadonlySet<string | undefined> = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

/**
 * `root`'s own entries through a watch of it alone, and each folder the consumer enters directly in `root` through a recursive
 * watch of it (Windows). A folder renamed or removed in `root`, or whose watch fails or overflows, loses its watch and is
 * reported, so the consumer's walk of it enters it anew.
 */
function watchEntries(root: string, changes: TreeChanges, log: Log): TreeWatch {
  const below = new Map<string, fs.FSWatcher>();
  let disposed = false;
  const closeBelow = (folder: string): void => {
    below.get(folder)?.close();
    below.delete(folder);
  };
  const own = watchNative(root, {
    ...changes,
    changed: (fsPath, structural) => {
      if (structural) closeBelow(fsPath);
      changes.changed(fsPath, structural);
    },
  }, log, false);
  const lost = (folder: string): void => {
    closeBelow(folder);
    changes.changed(folder, true);
  };
  const dispose = (): void => {
    disposed = true;
    own.dispose();
    for (const folder of [...below.keys()]) closeBelow(folder);
  };
  const enter = (folder: string): void => {
    if (disposed || below.has(folder) || path.dirname(folder) !== root) return;
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(folder, { recursive: true }, (eventType, filename: string | null | undefined) => {
        if (disposed || below.get(folder) !== watcher) return;
        // no name is an overflow, an absolute one the folder itself removed
        if (typeof filename !== 'string' || filename === '' || path.isAbsolute(filename)) {
          lost(folder);
          return;
        }
        changes.changed(path.join(folder, filename), eventType === 'rename');
      });
    } catch (err) {
      if (NOTHING_TO_WATCH.has(codeOf(err))) return;
      log(`[link-index] watching ${folder} failed: ${errorText(err)}`);
      dispose();
      changes.unwatchable();
      return;
    }
    watcher.on('error', () => {
      if (below.get(folder) === watcher) lost(folder);
    });
    watcher.unref();
    below.set(folder, watcher);
  };
  return { ready: Promise.resolve(), enter, dispose };
}

/**
 * Why inotify misses changes below `root`, or undefined where it sees them all: WSL 1, or a mount at or below it of a Windows drive
 * (9p, drvfs, virtiofs) or of a file system served from elsewhere, whose changes made there no watch here sees.
 */
async function inotifyBlindness(root: string): Promise<string | undefined> {
  const release = await fs.promises.readFile('/proc/sys/kernel/osrelease', 'utf8').catch(() => '');
  if (release.trim().endsWith('-Microsoft')) return 'inotify misses changes made from Windows on WSL 1';
  const mountinfo = await fs.promises.readFile('/proc/self/mountinfo', 'utf8');
  let held: { readonly length: number; readonly blind: string | undefined } | undefined;
  for (const row of mountRows(mountinfo)) {
    const windows = row.type === '9p' || row.type === 'drvfs' || (row.type === 'virtiofs' && /^drvfsa?$/.test(row.source));
    const blind = windows ? 'inotify misses changes made from Windows on this file system' : NETWORK_FS.test(row.type) ? `inotify misses changes made elsewhere on a ${row.type} mount` : undefined;
    // each folder takes the watch of its own file system, so a mount below the root counts as the root's own
    if (row.mountPoint.startsWith(`${root}/`)) {
      if (blind !== undefined) return `${blind} (${row.mountPoint})`;
      continue;
    }
    const holds = row.mountPoint === '/' || root === row.mountPoint || root.startsWith(`${row.mountPoint}/`);
    if (holds && (held === undefined || row.mountPoint.length >= held.length)) held = { length: row.mountPoint.length, blind };
  }
  return held?.blind;
}

/** The user's inotify watch limit, or undefined where it cannot be read. */
async function inotifyWatchLimit(): Promise<number | undefined> {
  const text = await fs.promises.readFile('/proc/sys/fs/inotify/max_user_watches', 'utf8').catch(() => '');
  const limit = Number.parseInt(text.trim(), 10);
  return Number.isFinite(limit) && limit > 0 ? limit : undefined;
}

// The share of the user's inotify watches one tree takes at most, and each pool's trees together: half in all per process, each
// process that runs an index holding its own; a tree past either is validated at each use.
const TREE_WATCH_SHARE = 0.25;
const POOL_SHARES: Readonly<Record<WatchPool, number>> = { trees: 0.375, credentials: 0.125 };
const inotifyWatches: Record<WatchPool, number> = { trees: 0, credentials: 0 };

/** One inotify watch per folder (Linux), set as the consumer enters the folder, before it lists it, as inotify(7) prescribes for a subtree. */
export function watchInotifyTree(root: string, changes: TreeChanges, log: Log, pool: WatchPool = 'trees'): TreeWatch {
  // each folder's watcher with the watched folders directly in it, so a removed folder's watches close without a pass over all
  const watched = new Map<string, { readonly watcher: fs.FSWatcher; readonly children: Set<string> }>();
  let disposed = false;
  let stopped = false;
  // the watches this tree may take before it is validated at each use instead, once the limit is read
  let allowed = Infinity;
  let processAllowed = Infinity;
  let markReady = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const closeAll = (): void => {
    for (const { watcher } of watched.values()) watcher.close();
    inotifyWatches[pool] -= watched.size;
    watched.clear();
  };
  const stop = (err: unknown): void => {
    if (stopped || disposed) return;
    stopped = true;
    closeAll();
    log(`[link-index] ${root} is validated at each use: ${errorText(err)}`);
    changes.unwatchable();
    markReady();
  };
  const unwatchBelow = (folder: string): void => {
    const node = watched.get(folder);
    if (node === undefined) return;
    watched.delete(folder);
    inotifyWatches[pool]--;
    node.watcher.close();
    watched.get(path.dirname(folder))?.children.delete(folder);
    for (const child of node.children) unwatchBelow(child);
  };
  const enter = (folder: string): void => {
    if (stopped || disposed || watched.has(folder)) return;
    if (watched.size >= allowed || inotifyWatches[pool] >= processAllowed) {
      stop(new Error('watching each folder would take too many of the user\'s inotify watches'));
      return;
    }
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(folder, (eventType, filename: string | null | undefined) => {
        if (stopped || disposed) return;
        if (typeof filename !== 'string' || filename === '') {
          changes.rescan();
          return;
        }
        const full = path.join(folder, filename);
        // a folder removed, or replaced by another under its name, loses its watches; the consumer's walk of the change enters what is there now
        if (eventType === 'rename') unwatchBelow(full);
        changes.changed(full, eventType === 'rename');
      });
    } catch (err) {
      const code = codeOf(err);
      // a folder gone or closed to this user holds nothing a walker reads; past the watch limit nothing below is seen
      if (folder !== root && (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM')) return;
      stop(err);
      return;
    }
    watcher.on('error', (err) => {
      if (folder === root || codeOf(err) === 'ENOSPC') {
        stop(err);
        return;
      }
      // its parent's events report it gone; otherwise the consumer walks it again, entering it anew
      unwatchBelow(folder);
      changes.changed(folder, true);
    });
    watcher.unref();
    watched.set(folder, { watcher, children: new Set() });
    inotifyWatches[pool]++;
    watched.get(path.dirname(folder))?.children.add(folder);
  };
  void Promise.all([inotifyBlindness(root), inotifyWatchLimit()]).then(([blind, limit]) => {
    if (disposed) return;
    if (blind !== undefined) {
      stop(new Error(blind));
      return;
    }
    if (limit !== undefined) {
      allowed = Math.floor(limit * Math.min(TREE_WATCH_SHARE, POOL_SHARES[pool]));
      processAllowed = Math.floor(limit * POOL_SHARES[pool]);
    }
    enter(root);
    markReady();
  }, (err: unknown) => stop(err));
  return {
    ready,
    enter,
    dispose: () => {
      disposed = true;
      markReady();
      closeAll();
    },
  };
}

/**
 * `subscribe`: the process's shared FSEvents streams, which every macOS tree is watched on, never libuv's (docs/invariants.md
 * "macOS watches share a budget of FSEvents streams, never libuv's"); only a platform given as another may leave it out.
 */
export type NodeTreeWatcherOptions =
  | { readonly subscribe: SubscribeTree; readonly platform?: NodeJS.Platform }
  | { readonly subscribe?: undefined; readonly platform: Exclude<NodeJS.Platform, 'darwin'> };

/**
 * Tree watches on this process's event loop for `platform`; `log` takes one line per watch that fails or cannot see every change.
 * inotify watches each folder entered, a tree kept to names included; macOS each tree on the host's shared streams; elsewhere a
 * tree kept to names watches its root's own entries and each folder entered.
 */
export function nodeTreeWatchers(log: Log, options: NodeTreeWatcherOptions): TreeWatcherFactory {
  const platform = options.platform ?? process.platform;
  return {
    watchTree: (root, changes, pool, names) => {
      if (platform === 'linux') return watchInotifyTree(root, changes, log, pool);
      if (platform === 'darwin') return options.subscribe!(root, changes, log, names);
      return names !== undefined ? watchEntries(root, changes, log) : watchRecursive(root, changes, log);
    },
  };
}
