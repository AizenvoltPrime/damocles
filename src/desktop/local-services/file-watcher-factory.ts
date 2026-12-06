import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackendType, Options, subscribe, SubscribeCallback } from '@parcel/watcher';
import picomatch from 'picomatch';
import type { Disposable } from '../../platform/disposable';
import type { FileRename, FileWatcher, FileWatcherFactory } from '../../platform/file-watcher';
import type { WorkspaceFolders } from '../../platform/workspace-folders';
import { folderKey } from '../../core/workspace-folders/folder-key';
import { watchRoot } from '../../core/watch-root';
import { settlePending } from '../../shared/settle-pending';
import {
  errorText,
  isRecursiveIgnored,
  linkOffBase,
  lstatLater,
  lstatNow,
  presentBelow,
  RECURSIVE_IGNORE,
  SHALLOW_COALESCE_MS,
  toGlobPath,
  type FsWatchTreeHost,
  type Log,
  type RawEventType,
  type RawListener,
  type StartedWatch,
  type TrackWork,
} from '../watch-worker/fs-watch-tree';
import { Emitter } from './emitter';
import { POLL_INTERVAL_MS, startPolling, startShallowPolling } from './polling-watcher';
import { procWatchModeSources, watchModeOf, type WatchModeSources } from './watch-mode';

// Bound on the synthetic create events replayed for a directory that appears after its watch started.
const REPLAY_LIMIT = 10_000;

// Linux watches recursively with startInotifyTree; @parcel/watcher's inotify backend never lists a directory created or moved in
// after the watch started, so it misses what is inside and never watches its subdirectories (parcel-bundler/watcher#97). A
// root watch-mode.ts marks for polling (WSL 1, a 9p or drvfs mount) polls instead and holds no inotify watch.
const USE_INOTIFY_TREE = process.platform === 'linux';
// Windows watches recursively on the FsWatchTreeHost and never loads @parcel/watcher: its Windows backend frees a subscription
// while its ReadDirectoryChangesW read is still pending (parcel-bundler/watcher#262), which crashed the process on quit and unwatch.
const USE_FS_WATCH_TREE = process.platform === 'win32';

// @parcel/watcher runs on macOS only, and otherwise probes for a watchman binary on every subscribe.
const PARCEL_BACKEND: BackendType = 'fs-events';
// Past parcel's longest debounce (MAX_WAIT_TIME, 500 ms in its Debounce.hh): this long after its last callback, a watch whose
// root is gone ends even without the root's own delete, which parcel drops when a create of the root shares its batch.
export const PARCEL_ROOT_GONE_MS = 1000;

interface ParcelModule {
  readonly subscribe: typeof subscribe;
}

function ignoredUnder(root: string, fsPath: string): boolean {
  return isRecursiveIgnored(toGlobPath(path.relative(root, fsPath)));
}

function isStrictlyInside(relative: string): boolean {
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function nearestExistingAncestor(dir: string): string | undefined {
  let current = path.dirname(dir);
  while (!fs.existsSync(current)) {
    const up = path.dirname(current);
    if (up === current) return undefined;
    current = up;
  }
  return current;
}

// start(appeared, lost, failed) runs while dir exists; lost() hands the directory back to waiting, so a deleted root resumes once
// recreated, and failed(err) ends a start that failed after it returned as one that threw does.
// Until then a non-recursive watch on its nearest existing ancestor waits for it, or with poll a check every POLL_INTERVAL_MS.
// A link below base that leads off base's share (linkOffBase) counts as dir missing, waited for from the link's folder, so
// nothing stats through it. ready is the first start's, settled at once when dir was missing or that start threw.
function watchWhileExists(
  dir: string,
  base: string,
  start: (appeared: boolean, lost: () => void, failed: (err: unknown) => void) => StartedWatch,
  log: Log,
  poll = false,
): StartedWatch {
  let disposed = false;
  let started: StartedWatch | undefined;
  let waiting: { ancestor: string; stop: () => void } | undefined;
  // the refused link last logged, so a wait logs it once
  let refused: string | undefined;
  const offLink = (): string | undefined => {
    const link = linkOffBase(base, dir);
    if (link !== undefined && link !== refused) log(`[watcher] ${link} is not followed under the network rule (a link onto a network share, WSL or device path off the share of ${base}, or one the check could not follow); ${dir} is not watched through it`);
    refused = link;
    return link;
  };
  const present = (): boolean => offLink() === undefined && fs.existsSync(dir);
  const stopWaiting = (): void => {
    waiting?.stop();
    waiting = undefined;
  };
  const failed = (err: unknown): void => {
    if (disposed || !started) return;
    started.dispose();
    started = undefined;
    log(`[watcher] could not watch ${dir}: ${errorText(err)}`);
  };
  const lost = (): void => {
    if (disposed || !started) return;
    started.dispose();
    started = undefined;
    log(`[watcher] ${dir} is gone; watching for it to come back`);
    check(true);
  };
  const check = (appeared: boolean): void => {
    if (disposed || started) return;
    try {
      const link = offLink();
      if (link === undefined && fs.existsSync(dir)) {
        stopWaiting();
        try {
          started = start(appeared, lost, failed);
          return;
        } catch (err) {
          log(`[watcher] could not watch ${dir}: ${errorText(err)}`);
          // Only a directory that vanished, or came to lie past a link off base's share, while the watch started is waited for
          // again; any other failure stays logged.
          if (present()) return;
        }
      }
      const ancestor = nearestExistingAncestor(refused ?? dir);
      if (ancestor === undefined || ancestor === waiting?.ancestor) return;
      stopWaiting();
      if (poll) {
        const timer = setInterval(() => check(true), POLL_INTERVAL_MS);
        waiting = { ancestor, stop: () => clearInterval(timer) };
        return;
      }
      const watcher = fs.watch(ancestor, () => check(true));
      const own = { ancestor, stop: () => watcher.close() };
      watcher.on('error', (err) => {
        log(`[watcher] waiting on ${ancestor} for ${dir} failed: ${err.message}`);
        if (waiting !== own) return;
        stopWaiting();
        check(true);
      });
      waiting = own;
      // The directory may have appeared between the existence check and the watch.
      if (present()) check(true);
    } catch (err) {
      log(`[watcher] could not watch ${dir}: ${errorText(err)}`);
    }
  };
  check(false);
  let markReady = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  if (started) void started.ready.then(markReady);
  else markReady();
  return {
    ready,
    dispose: () => {
      disposed = true;
      markReady();
      stopWaiting();
      started?.dispose();
      started = undefined;
    },
  };
}

function replayExisting(dir: string, recursive: boolean, emit: RawListener, log: Log, isIgnored: (fsPath: string) => boolean = () => false): void {
  let budget = REPLAY_LIMIT;
  const walk = (current: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      log(`[watcher] could not list ${current}: ${errorText(err)}`);
      return;
    }
    for (const entry of entries) {
      if (budget-- <= 0) return;
      const full = path.join(current, entry.name);
      if (isIgnored(full)) continue;
      emit('create', full);
      if (recursive && entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
}

// ready at once: the watch and the baseline listing are both made before this returns. dir counts as gone once a link below base
// leads off base's share (presentBelow), checked before a batch's paths are touched.
function startShallow(dir: string, base: string, emit: RawListener, lost: () => void, log: Log): StartedWatch {
  const present = new Set(fs.readdirSync(dir));
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  const flush = (): void => {
    timer = undefined;
    if (!presentBelow(base, dir)) {
      gone();
      return;
    }
    for (const name of pending) {
      const full = path.join(dir, name);
      // lstat, never a following call: a child link to \\host\share would make Windows connect to that host.
      if (lstatNow(full, log) === undefined) {
        if (present.delete(name)) emit('delete', full);
      } else if (!present.has(name)) {
        present.add(name);
        emit('create', full);
      } else {
        // A rename onto an existing name (an atomic write) replaces the file; to a watcher of its path that is a change.
        emit('change', full);
      }
    }
    pending.clear();
  };
  const gone = (): void => {
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    for (const name of present) emit('delete', path.join(dir, name));
    present.clear();
    lost();
  };
  // Windows reports a deleted watched directory as an endless run of rename events naming the directory itself, so every event,
  // one with no name included, leads to a flush, which finds the directory gone.
  const watcher = fs.watch(dir, (_eventType, filename) => {
    if (filename !== null) pending.add(filename.toString());
    timer ??= setTimeout(flush, SHALLOW_COALESCE_MS);
  });
  watcher.on('error', (err) => {
    log(`[watcher] ${dir}: ${err.message}`);
    if (!presentBelow(base, dir)) gone();
  });
  return {
    ready: Promise.resolve(),
    dispose: () => {
      clearTimeout(timer);
      watcher.close();
    },
  };
}

// A parcel watch's paths below its root, by name, each holding the entries under it.
type KnownDir = Map<string, KnownDir>;

// The paths a parcel watch's consumers may know of, relative to its root: those listed once its subscribe settled and those it
// reported since, less those it reported deleted. At most REPLAY_LIMIT are kept; past that, only parcel's own deletes tell.
function knownPaths(): { add(rel: string): void; remove(rel: string): void; drain(each: (rel: string) => void): void } {
  const top: KnownDir = new Map();
  let size = 0;
  const count = (entry: KnownDir): number => {
    let total = 1;
    for (const child of entry.values()) total += count(child);
    return total;
  };
  // each entry's own entries before it, as a recursive removal goes
  const drainUnder = (entries: KnownDir, rel: string, each: (rel: string) => void): void => {
    for (const [name, child] of entries) {
      const childRel = path.join(rel, name);
      drainUnder(child, childRel, each);
      each(childRel);
    }
  };
  return {
    add: (rel) => {
      let entries = top;
      for (const name of rel.split(path.sep)) {
        let next = entries.get(name);
        if (!next) {
          if (size >= REPLAY_LIMIT) return;
          next = new Map();
          entries.set(name, next);
          size++;
        }
        entries = next;
      }
    },
    remove: (rel) => {
      const names = rel.split(path.sep);
      const name = names.pop()!;
      let entries: KnownDir | undefined = top;
      for (const each of names) entries = entries?.get(each);
      const entry = entries?.get(name);
      if (!entries || !entry) return;
      entries.delete(name);
      size -= count(entry);
    },
    drain: (each) => {
      drainUnder(top, '', each);
      top.clear();
      size = 0;
    },
  };
}

// The OS watch covers the whole tree, but a directory moved in arrives as one create with nothing for what it holds, so it is listed.
// Every subscribe and unsubscribe goes through track, so the factory's close() can wait for it.
// parcel may report a removed file without its delete, so a lost root reports its known paths deleted; the watch ends at the root's
// own delete, parcel's last event, so past REPLAY_LIMIT the later callbacks' deletes still arrive (docs/invariants.md "Desktop
// watchers never throw and never die quietly").
export function startParcel(dir: string, emit: RawListener, lost: () => void, log: Log, track: TrackWork, parcel: () => Promise<ParcelModule> = () => import('@parcel/watcher')): StartedWatch {
  // FSEvents reports real paths, so a root under a symlink (/var is /private/var on macOS) is watched at its real path and events map back to dir.
  const real = fs.realpathSync.native(dir);
  const toCaller = (eventPath: string): string => (real === dir ? eventPath : path.join(dir, path.relative(real, eventPath)));
  const known = knownPaths();
  let disposed = false;
  let goneTimer: NodeJS.Timeout | undefined;
  const report = (type: RawEventType, eventPath: string): void => {
    const rel = path.relative(real, eventPath);
    if (isStrictlyInside(rel)) {
      if (type === 'delete') known.remove(rel);
      else known.add(rel);
    }
    emit(type, toCaller(eventPath));
  };
  const gone = (): void => {
    known.drain((rel) => emit('delete', path.join(dir, rel)));
    lost();
  };
  const checkRoot = (): void => {
    if (!disposed && !fs.existsSync(dir)) gone();
  };
  const onEvents: SubscribeCallback = (err, events) => {
    if (disposed) return;
    if (err) log(`[watcher] ${dir}: ${err.message}`);
    const reported = new Set(events.map((event) => event.path));
    for (const event of events) report(event.type === 'update' ? 'change' : event.type, event.path);
    for (const event of events) {
      if (event.type !== 'create' || !lstatNow(event.path, log)?.isDirectory()) continue;
      replayExisting(event.path, true, (type, fsPath) => {
        if (reported.has(fsPath)) return;
        reported.add(fsPath);
        report(type, fsPath);
      }, log, (fsPath) => ignoredUnder(real, fsPath));
    }
    if (events.some((event) => event.type === 'delete' && event.path === real)) {
      gone();
      return;
    }
    clearTimeout(goneTimer);
    goneTimer = setTimeout(checkRoot, PARCEL_ROOT_GONE_MS);
  };
  const options: Options = { ignore: RECURSIVE_IGNORE, backend: PARCEL_BACKEND };
  // undefined when the subscribe failed, or was never made because the watch was disposed while the module loaded
  const subscribed = track(parcel().then((loaded) => (disposed ? undefined : loaded.subscribe(real, onEvents, options)))).catch((err: unknown) => {
    log(`[watcher] could not watch ${dir}: ${errorText(err)}`);
    checkRoot();
    return undefined;
  }).then((subscription) => {
    // Listed once the stream is live, so a path made meanwhile is listed, reported, or both.
    if (subscription && !disposed) replayExisting(real, true, (_type, fsPath) => known.add(path.relative(real, fsPath)), log, (fsPath) => ignoredUnder(real, fsPath));
    return subscription;
  });
  return {
    ready: subscribed.then(() => undefined),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(goneTimer);
      // A subscribe still running is unsubscribed once it lands.
      track(subscribed.then((subscription) => subscription?.unsubscribe())).catch((err: unknown) => log(`[watcher] could not stop watching ${dir}: ${errorText(err)}`));
    },
  };
}

interface TreeEntry {
  readonly isDir: boolean;
  // Identity when last reported; absent for a file the startup scan found, so any later event on it is reported as a change.
  readonly ino?: bigint;
  readonly ctimeNs?: bigint;
}

interface TreeDir {
  readonly watcher: fs.FSWatcher;
  readonly entries: Map<string, TreeEntry>;
}

function treeEntry(stat: fs.BigIntStats): TreeEntry {
  return { isDir: stat.isDirectory(), ino: stat.ino, ctimeNs: stat.ctimeNs };
}

// One non-recursive inotify watch per directory. A directory is watched before it is listed, as inotify(7) prescribes for a subtree,
// so nothing created in between is missed. Events are diffed against the entries already reported, so each one names a real change.
// limitReached: a directory got no watch because fs.inotify.max_user_watches is used up (ENOSPC), so its changes go unseen.
// ready settles once every startup listing is done, those of the subdirectories they found included.
export function startInotifyTree(root: string, emit: RawListener, lost: () => void, log: Log, limitReached: () => void, watch: typeof fs.watch = fs.watch): StartedWatch {
  const dirs = new Map<string, TreeDir>();
  // A listing starts its subdirectories' listings before it settles, so the count reaches 0 only once the startup scan is done.
  let startupListings = 0;
  let markReady = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  // Per directory: the names with raw events since the last flush, and whether any of them was a content change.
  const pending = new Map<string, Map<string, boolean>>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const remove = (node: TreeDir, dir: string, name: string): void => {
    const entry = node.entries.get(name);
    if (!entry) return;
    node.entries.delete(name);
    const full = path.join(dir, name);
    if (entry.isDir) unwatch(full);
    emit('delete', full);
  };

  const unwatch = (dir: string): void => {
    const node = dirs.get(dir);
    if (!node) return;
    dirs.delete(dir);
    pending.delete(dir);
    node.watcher.close();
    for (const name of [...node.entries.keys()]) remove(node, dir, name);
  };

  // report: the entry is new since the watch started, so it and everything under it are reported as created.
  const add = (node: TreeDir, dir: string, name: string, entry: TreeEntry, report: boolean): void => {
    node.entries.set(name, entry);
    const full = path.join(dir, name);
    if (report) emit('create', full);
    if (entry.isDir) watchDir(full, report);
  };

  const list = async (node: TreeDir, dir: string, report: boolean): Promise<void> => {
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      log(`[watcher] could not list ${dir}: ${errorText(err)}`);
      return;
    }
    for (const dirent of dirents) {
      const full = path.join(dir, dirent.name);
      if (ignoredUnder(root, full)) continue;
      // The startup scan stats directories only, whose inode tells a replacement apart; a reported entry keeps its identity too.
      let entry: TreeEntry = { isDir: false };
      if (report || dirent.isDirectory()) {
        const stat = await lstatLater(full, log);
        if (!stat) continue;
        entry = treeEntry(stat);
      }
      // An event flushed while the listing awaited may have added the entry already, or removed this directory.
      if (stopped || dirs.get(dir) !== node || node.entries.has(dirent.name)) continue;
      add(node, dir, dirent.name, entry, report);
    }
  };

  const watchDir = (dir: string, report: boolean): void => {
    let watcher: fs.FSWatcher;
    try {
      watcher = watch(dir, (eventType, filename) => queue(dir, eventType, filename));
    } catch (err) {
      const exhausted = (err as NodeJS.ErrnoException).code === 'ENOSPC';
      if (exhausted) limitReached();
      if (dir === root) throw err;
      const limit = exhausted ? '; the inotify watch limit (fs.inotify.max_user_watches) is reached' : '';
      log(`[watcher] could not watch ${dir}: ${errorText(err)}${limit}`);
      return;
    }
    watcher.on('error', (err) => {
      log(`[watcher] ${dir}: ${err.message}`);
      if (dir === root && !fs.existsSync(root)) gone();
    });
    const node: TreeDir = { watcher, entries: new Map() };
    dirs.set(dir, node);
    if (report) {
      void list(node, dir, report);
      return;
    }
    startupListings++;
    const listed = (): void => {
      if (--startupListings === 0) markReady();
    };
    list(node, dir, report).then(listed, listed);
  };

  const reconcile = (node: TreeDir, dir: string, name: string, sawChange: boolean): void => {
    const full = path.join(dir, name);
    if (ignoredUnder(root, full)) return;
    const known = node.entries.get(name);
    const stat = lstatNow(full, log);
    if (!known) {
      if (stat) add(node, dir, name, treeEntry(stat), true);
      // created and deleted within one window: in no listing here, but a listing made meanwhile may show it
      else emit('delete', full);
      return;
    }
    if (!stat || stat.isDirectory() !== known.isDir || (known.isDir && stat.ino !== known.ino)) {
      remove(node, dir, name);
      if (stat) add(node, dir, name, treeEntry(stat), true);
      return;
    }
    if (known.isDir) {
      if (sawChange) emit('change', full);
      return;
    }
    // A rename onto the name (an atomic write) brings a new inode; an event for the file a listing already reported changes nothing.
    const unchanged = stat.ino === known.ino && stat.ctimeNs === known.ctimeNs;
    node.entries.set(name, treeEntry(stat));
    if (sawChange || !unchanged) emit('change', full);
  };

  const flush = (): void => {
    timer = undefined;
    const batch = [...pending];
    pending.clear();
    for (const [dir, names] of batch) {
      for (const [name, sawChange] of names) {
        const node = dirs.get(dir);
        if (node) reconcile(node, dir, name, sawChange);
      }
    }
  };

  const queue = (dir: string, eventType: string, filename: string | Buffer | null): void => {
    if (stopped) return;
    if (dir === root && !fs.existsSync(root)) {
      gone();
      return;
    }
    if (filename === null || !dirs.has(dir)) return;
    let names = pending.get(dir);
    if (!names) pending.set(dir, (names = new Map()));
    const name = filename.toString();
    names.set(name, names.get(name) === true || eventType === 'change');
    timer ??= setTimeout(flush, SHALLOW_COALESCE_MS);
  };

  const gone = (): void => {
    if (stopped) return;
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    unwatch(root);
    stopped = true;
    markReady();
    lost();
  };

  watchDir(root, false);
  return {
    ready,
    dispose: () => {
      stopped = true;
      markReady();
      clearTimeout(timer);
      timer = undefined;
      pending.clear();
      for (const node of dirs.values()) node.watcher.close();
      dirs.clear();
    },
  };
}

interface RootEntry {
  readonly listeners: Set<RawListener>;
  readonly source: StartedWatch;
}

class EventFan implements FileWatcher {
  readonly ready: Promise<void>;
  private readonly markReady: () => void;
  private readonly create: Emitter<[string]>;
  private readonly change: Emitter<[string]>;
  private readonly remove: Emitter<[string]>;
  private readonly release: () => void;

  constructor(log: Log, release: () => void) {
    let markReady = (): void => undefined;
    this.ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    this.markReady = markReady;
    this.create = new Emitter('watcher', log);
    this.change = new Emitter('watcher', log);
    this.remove = new Emitter('watcher', log);
    this.release = release;
  }

  readyWhen(ready: Promise<void>): void {
    void ready.then(this.markReady);
  }

  deliver(type: RawEventType, fsPath: string): void {
    if (type === 'create') this.create.fire(fsPath);
    else if (type === 'change') this.change.fire(fsPath);
    else this.remove.fire(fsPath);
  }

  onDidCreate(cb: (fsPath: string) => void): Disposable {
    return this.create.add(cb);
  }

  onDidChange(cb: (fsPath: string) => void): Disposable {
    return this.change.add(cb);
  }

  onDidDelete(cb: (fsPath: string) => void): Disposable {
    return this.remove.add(cb);
  }

  dispose(): void {
    this.markReady();
    this.release();
    this.create.clear();
    this.change.clear();
    this.remove.clear();
  }
}

/**
 * One watch shared per root (on Windows per base and root), filtered by picomatch: recursive on the Windows tree host
 * (Windows), startInotifyTree (Linux) or @parcel/watcher (macOS), non-recursive fs.watch for direct-children globs; a Linux
 * root watch-mode.ts marks polls instead. No watch stats or watches through a link below its base that leads off the base's
 * share (D10, linkOffBase).
 */
export class DesktopFileWatcherFactory implements FileWatcherFactory {
  private readonly roots = new Map<string, RootEntry>();
  // the watched roots whose tree ran out of inotify watches, while they are watched
  private readonly limited = new Set<string>();
  private readonly limitReached: Emitter<[string]>;
  private readonly folders: WorkspaceFolders;
  private readonly log: Log;
  private readonly windowsTree: FsWatchTreeHost;
  // where a Linux root's watch mode is read from
  private readonly modeSources: WatchModeSources | undefined;
  // @parcel/watcher subscribes and unsubscribes still running.
  private readonly work = new Set<Promise<unknown>>();
  private closed = false;
  private readonly track: TrackWork = (work) => {
    this.work.add(work);
    const settled = (): void => {
      this.work.delete(work);
    };
    work.then(settled, settled);
    return work;
  };

  // windowsTree runs every recursive watch on Windows.
  constructor(folders: WorkspaceFolders, log: Log, windowsTree: FsWatchTreeHost, modeSources?: WatchModeSources) {
    this.folders = folders;
    this.log = log;
    this.windowsTree = windowsTree;
    this.modeSources = USE_INOTIFY_TREE ? (modeSources ?? procWatchModeSources(log)) : undefined;
    this.limitReached = new Emitter('watcher', log);
  }

  /** A watched root's tree ran out of inotify watches (Linux), once per root while it stays watched. */
  onDidReachWatchLimit(listener: (root: string) => void): Disposable {
    return this.limitReached.add(listener);
  }

  watchLimitedRoots(): readonly string[] {
    return [...this.limited];
  }

  // Never throws: a watch that cannot start is logged and fires nothing, as a VS Code watcher on a missing path does.
  watch(base: string, glob: string): FileWatcher {
    let release = (): void => undefined;
    const fan = new EventFan(this.log, () => release());
    try {
      const root = path.resolve(base);
      const matches = picomatch(glob, { dot: true, nocase: process.platform === 'win32' });
      const listener: RawListener = (type, fsPath) => {
        const relative = path.relative(root, fsPath);
        if (isStrictlyInside(relative) && matches(toGlobPath(relative))) fan.deliver(type, fsPath);
      };
      const { root: watched, recursive } = watchRoot(root, glob);
      const subscription = this.subscribe(root, watched, recursive, listener);
      release = subscription.release;
      fan.readyWhen(subscription.ready);
    } catch (err) {
      this.log(`[watcher] could not watch ${glob} under ${base}: ${errorText(err)}`);
      fan.readyWhen(Promise.resolve());
    }
    return fan;
  }

  // The glob is matched against each open project folder's relative paths, following the project list.
  watchWorkspace(glob: string): FileWatcher {
    const perFolder = new Map<string, FileWatcher>();
    const sync = (): void => {
      const wanted = new Map(this.folders.folders().map((folder) => [folderKey(folder.fsPath), folder.fsPath]));
      for (const [key, watcher] of perFolder) {
        if (wanted.has(key)) continue;
        watcher.dispose();
        perFolder.delete(key);
      }
      for (const [key, fsPath] of wanted) {
        if (perFolder.has(key)) continue;
        const watcher = this.watch(fsPath, glob);
        // Disposing the folder's watcher drops these listeners with it.
        watcher.onDidCreate((p) => fan.deliver('create', p));
        watcher.onDidChange((p) => fan.deliver('change', p));
        watcher.onDidDelete((p) => fan.deliver('delete', p));
        perFolder.set(key, watcher);
      }
    };
    const folderSubscription = this.folders.onDidChange(sync);
    const fan = new EventFan(this.log, () => {
      folderSubscription.dispose();
      for (const watcher of perFolder.values()) watcher.dispose();
      perFolder.clear();
    });
    sync();
    fan.readyWhen(Promise.all([...perFolder.values()].map((watcher) => watcher.ready)).then(() => undefined));
    return fan;
  }

  // No rename is reported, the Files section's own included: a rename reaches watchers as delete + create.
  onDidRenameFiles(_cb: (renames: readonly FileRename[]) => void): Disposable {
    return { dispose: () => undefined };
  }

  /**
   * Stops every watch and settles once no @parcel/watcher subscribe or unsubscribe and no Windows tree scan is running, and the
   * Windows tree host has stopped; a watch made after it began fires nothing. The quit awaits it: a parcel completion while Node
   * frees its environment aborts the process.
   */
  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.roots.values()) entry.source.dispose();
    this.roots.clear();
    this.limited.clear();
    await Promise.all([settlePending(() => this.work), this.windowsTree.close()]);
  }

  // The D10 rule judges the links below base, on Windows only, so there one watch of a root is shared only by callers of one base.
  private subscribe(base: string, root: string, recursive: boolean, listener: RawListener): { readonly release: () => void; readonly ready: Promise<void> } {
    if (this.closed) return { release: () => undefined, ready: Promise.resolve() };
    const key = `${recursive ? 'r' : 's'}:${process.platform === 'win32' ? `${folderKey(base)}\0` : ''}${folderKey(root)}`;
    let entry = this.roots.get(key);
    if (!entry) {
      const listeners = new Set<RawListener>();
      const emit: RawListener = (type, fsPath) => {
        for (const each of [...listeners]) each(type, fsPath);
      };
      const { log, track, windowsTree } = this;
      const poll = this.modeSources !== undefined && watchModeOf(root, this.modeSources) === 'poll';
      if (poll) log(`[watcher] ${root} is polled every ${POLL_INTERVAL_MS} ms`);
      const source = watchWhileExists(root, base, (appeared, lost, failed) => {
        // Its first scan reports what a root that appeared holds, and the events after it are diffed against that scan.
        if (recursive && USE_FS_WATCH_TREE) return windowsTree.start(root, appeared, emit, lost, base);
        let started: StartedWatch;
        if (!recursive) started = poll ? startShallowPolling(root, emit, lost, failed, log, track) : startShallow(root, base, emit, lost, log);
        else if (poll) started = startPolling(root, emit, lost, failed, log, track);
        else started = USE_INOTIFY_TREE ? startInotifyTree(root, emit, lost, log, () => this.reachedLimit(root)) : startParcel(root, emit, lost, log, track);
        let live = true;
        // Deferred, so a watcher whose directory appears while watch() runs has its listeners before the replay.
        if (appeared) queueMicrotask(() => {
          if (live) replayExisting(root, recursive, emit, log, (fsPath) => recursive && ignoredUnder(root, fsPath));
        });
        return {
          ready: started.ready,
          dispose: () => {
            live = false;
            started.dispose();
          },
        };
      }, log, poll);
      entry = { listeners, source };
      this.roots.set(key, entry);
    }
    const current = entry;
    current.listeners.add(listener);
    const release = (): void => {
      current.listeners.delete(listener);
      if (current.listeners.size > 0 || this.roots.get(key) !== current) return;
      current.source.dispose();
      this.roots.delete(key);
      if (recursive) this.limited.delete(root);
    };
    return { release, ready: current.source.ready };
  }

  private reachedLimit(root: string): void {
    if (this.limited.has(root)) return;
    this.limited.add(root);
    this.limitReached.fire(root);
  }
}
