// Recursive tree watches on Node's fs.watch, for the hosts' TreeWatcherFactory (docs/link-index.md "Watching").
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TreeChanges, TreeWatch, TreeWatcherFactory } from '../../platform/tree-watcher';
import { mountRows } from '../mountinfo';
import { NETWORK_FS } from './link-index';

type Log = (line: string) => void;

// A watch that failed is opened again after this delay, doubled per failure up to the maximum.
const REOPEN_FIRST_MS = 1000;
const REOPEN_MAX_MS = 60_000;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/** `fs.watch` with `recursive`, which Windows (ReadDirectoryChangesW) and macOS (FSEvents) give natively and which follows no link. */
export function watchRecursive(root: string, changes: TreeChanges, log: Log): TreeWatch {
  let watcher: fs.FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  let failures = 0;
  let disposed = false;
  const open = (): void => {
    const handle = fs.watch(root, { recursive: true }, (eventType, filename: string | null | undefined) => {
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

// One tree takes at most this share of the user's inotify watches, and all trees together twice it, leaving the rest to the
// user's other watchers (VS Code's own among them); past it the tree is validated at each use.
const TREE_WATCH_SHARE = 0.25;
let inotifyWatches = 0;

/** One inotify watch per folder (Linux), set as the consumer enters the folder, before it lists it, as inotify(7) prescribes for a subtree. */
export function watchInotifyTree(root: string, changes: TreeChanges, log: Log): TreeWatch {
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
    inotifyWatches -= watched.size;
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
    inotifyWatches--;
    node.watcher.close();
    watched.get(path.dirname(folder))?.children.delete(folder);
    for (const child of node.children) unwatchBelow(child);
  };
  const enter = (folder: string): void => {
    if (stopped || disposed || watched.has(folder)) return;
    if (watched.size >= allowed || inotifyWatches >= processAllowed) {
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
    inotifyWatches++;
    watched.get(path.dirname(folder))?.children.add(folder);
  };
  void Promise.all([inotifyBlindness(root), inotifyWatchLimit()]).then(([blind, limit]) => {
    if (disposed) return;
    if (blind !== undefined) {
      stop(new Error(blind));
      return;
    }
    if (limit !== undefined) {
      allowed = Math.floor(limit * TREE_WATCH_SHARE);
      processAllowed = Math.floor(limit * TREE_WATCH_SHARE * 2);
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

/** Tree watches on this process's event loop; `log` takes one line per watch that fails or cannot see every change. */
export function nodeTreeWatchers(log: Log): TreeWatcherFactory {
  return {
    watchTree: (root, changes) => (process.platform === 'linux' ? watchInotifyTree(root, changes, log) : watchRecursive(root, changes, log)),
  };
}
