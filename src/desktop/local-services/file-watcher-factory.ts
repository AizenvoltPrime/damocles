import * as fs from 'node:fs';
import * as path from 'node:path';
import picomatch from 'picomatch';
import type { Disposable } from '../../platform/disposable';
import type { FileRename, FileWatcher, FileWatcherFactory } from '../../platform/file-watcher';
import type { WorkspaceFolders } from '../../platform/workspace-folders';
import { folderKey } from '../../core/workspace-folders/folder-key';
import { watchRoot } from '../../core/watch-root';
import type { StampEntry, WalkHost } from '../../core/search-walk';
import { settlePending } from '../../shared/settle-pending';
import {
  errorText,
  handlesReturned,
  isRecursiveIgnored,
  linkOffBase,
  lstatLater,
  lstatNow,
  presentBelow,
  RECURSIVE_IGNORE,
  SHALLOW_COALESCE_MS,
  toGlobPath,
  trackIn,
  type FsWatchTreeHost,
  type Log,
  type RawEventType,
  type RawListener,
  type StartedWatch,
} from '../watch-worker/fs-watch-tree';
import { Emitter } from './emitter';
import { PARCEL_QUIET_MS, sharedFsEventsHub, sharedFsEventsIdle, type FsEvent, type FsEventsHub, type FsEventsScope } from '../../core/fsevents-hub';
import { POLL_INTERVAL_MS, startPolling, startShallowPolling } from './polling-watcher';
import { procWatchModeSources, watchModeOf, type WatchModeSources } from './watch-mode';

// Bound on the synthetic create events replayed for a directory that appears after its watch started.
export const REPLAY_LIMIT = 10_000;

// Linux watches recursively with startInotifyTree; @parcel/watcher's inotify backend never lists a directory created or moved in
// after the watch started, so it misses what is inside and never watches its subdirectories (parcel-bundler/watcher#97). A
// root watch-mode.ts marks for polling (WSL 1, a 9p or drvfs mount) polls instead and holds no inotify watch.
const USE_INOTIFY_TREE = process.platform === 'linux';
// Windows watches recursively on the FsWatchTreeHost and never loads @parcel/watcher: its Windows backend frees a subscription
// while its ReadDirectoryChangesW read is still pending (parcel-bundler/watcher#262), which crashed the process on quit and unwatch.
const USE_FS_WATCH_TREE = process.platform === 'win32';

// macOS watches a folder's direct children, and waits for a missing root, on the process's FSEvents hub, as its recursive watches
// do: libuv serves every directory fs.watch of a process from one stream it restarts at each watch's start and stop
// (docs/invariants.md "macOS watches share a budget of FSEvents streams, never libuv's").
const USE_FSEVENTS_HUB = process.platform === 'darwin';
// This long after its last callback, a watch whose root is gone ends even without the root's own delete, which parcel drops when a
// create of the root shares its batch.
export const PARCEL_ROOT_GONE_MS: number = PARCEL_QUIET_MS;
// HFS+ keeps a file's times to the second, so a time within this before a moment counts as after it.
export const TIMESTAMP_SLACK_MS = 1000;
// lstats in flight at once while a folder's children are read (macOS), so a large one leaves libuv's threads to other reads.
const STAT_BATCH = 32;
// A recursive watch's listing that delivers no batch for this long is taken as stuck on a read and cancelled: the walk process sends
// a waiting batch at its next folder once its first path waited WALK_FLUSH_MS, so a listing still finding paths delivers well
// within it. Quick Open holds its worker to the same silence (QUICK_OPEN_WORKER_SILENCE_MS).
export const LISTING_SILENCE_MS = 30_000;
// While no stream feeds a recursive watch, each poll waits about this many times its last listing's duration, at least
// POLL_INTERVAL_MS, so one watch's listings hold a walk process under a tenth of the time however slow its tree lists.
export const LISTING_POLL_FACTOR = 20;
// The folders whose subtrees RECURSIVE_IGNORE leaves out, for the stream's native ignore; with a glob not of the form
// `**/<folder>/**` the stream gets no native skip, and startParcel's own filter drops what RECURSIVE_IGNORE ignores.
const SKIPPED_FOLDERS = RECURSIVE_IGNORE.flatMap((glob) => /^\*\*\/(.+)\/\*\*$/.exec(glob)?.[1] ?? []);
const RECURSIVE_SCOPE: FsEventsScope = SKIPPED_FOLDERS.length === RECURSIVE_IGNORE.length ? { kind: 'tree', skip: SKIPPED_FOLDERS } : { kind: 'tree' };

function ignoredUnder(root: string, fsPath: string): boolean {
  return isRecursiveIgnored(toGlobPath(path.relative(root, fsPath)));
}

function isStrictlyInside(relative: string): boolean {
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function lstatAll(paths: readonly string[], log: Log): Promise<Array<fs.BigIntStats | undefined>> {
  const stats: Array<fs.BigIntStats | undefined> = [];
  for (let at = 0; at < paths.length; at += STAT_BATCH) stats.push(...await Promise.all(paths.slice(at, at + STAT_BATCH).map((each) => lstatLater(each, log))));
  return stats;
}

// Runs poll about every interval() ms, each wait drawn from half to one and a half of it, so the watches a stream left down
// together do not read their folders in step; a wait starts once the poll before settled. Returns the stop.
function pollStaggered(poll: () => unknown, log: Log, interval: () => number = () => POLL_INTERVAL_MS): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const next = (): void => {
    timer = setTimeout(() => {
      void Promise.resolve().then(poll).catch((err: unknown) => log(`[watcher] polling failed: ${errorText(err)}`)).finally(() => {
        if (!stopped) next();
      });
    }, interval() * (0.5 + Math.random()));
  };
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

interface FolderWatch {
  /** Settles at once off macOS; on macOS once a stream feeds the watch or none can. */
  readonly ready: Promise<void>;
  readonly close: () => void;
}

interface FolderEvents {
  /** An event on a direct child, or with no name one on the folder itself or one libuv names nothing. */
  readonly changed: (name: string | undefined) => void;
  /** A watch error (not macOS). */
  readonly error: (err: Error) => void;
  /** macOS: a stream feeds the watch from now on, the first time included, and what changed before can only be read. */
  readonly missed: () => void;
  /** macOS: no stream feeds the watch until the next missed(). */
  readonly down: () => void;
}

/** Events on dir's direct children, on macOS through the process's FSEvents hub. */
function watchFolder(dir: string, on: FolderEvents, log: Log, hub: () => FsEventsHub): FolderWatch {
  if (!USE_FSEVENTS_HUB) {
    const watcher = fs.watch(dir, (_eventType, filename) => on.changed(filename === null ? undefined : filename.toString()));
    watcher.on('error', on.error);
    return { ready: Promise.resolve(), close: () => watcher.close() };
  }
  let markReady = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  let closed = false;
  let attached: Disposable | undefined;
  // FSEvents reports real paths (/var is /private/var on macOS); a folder gone meanwhile is watched as given, which fails as a
  // folder that goes later does. The hub takes a normalized path.
  void fs.promises.realpath(dir).catch(() => path.resolve(dir)).then((real) => {
    if (closed) return;
    attached = hub().attach({
      root: real,
      scope: { kind: 'children' },
      log,
      events: (events) => {
        for (const event of events) on.changed(event.path === real ? undefined : path.basename(event.path));
      },
      fed: () => {
        on.missed();
        markReady();
      },
      down: () => {
        on.down();
        markReady();
      },
    });
  });
  return {
    ready,
    close: () => {
      closed = true;
      attached?.dispose();
      markReady();
    },
  };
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
  hub: () => FsEventsHub,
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
      // on macOS a check about every POLL_INTERVAL_MS while no stream feeds the wait
      let stopPolling: (() => void) | undefined;
      const own = {
        ancestor,
        stop: () => {
          stopPolling?.();
          wait.close();
        },
      };
      const wait = watchFolder(ancestor, {
        changed: () => check(true),
        error: (err) => {
          log(`[watcher] waiting on ${ancestor} for ${dir} failed: ${err.message}`);
          if (waiting !== own) return;
          stopWaiting();
          check(true);
        },
        missed: () => {
          stopPolling?.();
          stopPolling = undefined;
          check(true);
        },
        down: () => {
          stopPolling ??= pollStaggered(() => check(true), log);
          check(true);
        },
      }, log, hub);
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

// A child's identity, size and times, so a re-read tells a child changed with no event from one left alone.
function signature(stats: fs.BigIntStats): string {
  return `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

// The baseline listing is made before this returns, so a change after a read its caller makes once watch() returned is reported.
// On macOS no child is lstat'd on the event loop but one an event names (docs/invariants.md "macOS watches share a budget of
// FSEvents streams, never libuv's"). dir counts as gone once a link below base leads off base's share (presentBelow), checked
// before a batch's paths are touched.
function startShallow(dir: string, base: string, emit: RawListener, lost: () => void, log: Log, hub: () => FsEventsHub): StartedWatch {
  const startedAt = Date.now();
  // each child, with its signature where a re-read compares it (macOS)
  const present = new Map<string, string | undefined>(fs.readdirSync(dir).map((name) => [name, undefined]));
  let disposed = false;
  const readSignatures = async (): Promise<void> => {
    const since = BigInt(startedAt - TIMESTAMP_SLACK_MS) * 1_000_000n;
    const names = [...present.keys()];
    const stats = await lstatAll(names.map((name) => path.join(dir, name)), log);
    if (disposed) return;
    for (const [index, name] of names.entries()) {
      const each = stats[index];
      // a flush since read the child later
      if (each === undefined || !present.has(name) || present.get(name) !== undefined) continue;
      if (each.mtimeNs < since && each.ctimeNs < since) present.set(name, signature(each));
    }
  };
  const baselined = USE_FSEVENTS_HUB ? readSignatures() : Promise.resolve();
  // the children the next flush reads, each named by an event
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  // the children a flush read while a re-read's lstats ran, which that re-read leaves to the flush
  let flushedWhile: Set<string> | undefined;
  const apply = (name: string, stats: fs.BigIntStats | undefined, named: boolean): void => {
    const full = path.join(dir, name);
    if (stats === undefined) {
      if (present.delete(name)) emit('delete', full);
      return;
    }
    const known = present.has(name);
    const before = present.get(name);
    const now = signature(stats);
    present.set(name, now);
    if (!known) emit('create', full);
    // A rename onto an existing name (an atomic write) replaces the file; to a watcher of its path that is a change.
    else if (named || before !== now) emit('change', full);
  };
  const flush = (): void => {
    timer = undefined;
    if (!presentBelow(base, dir)) {
      gone();
      return;
    }
    for (const name of pending) {
      flushedWhile?.add(name);
      // lstat, never a following call: a child link to \\host\share would make Windows connect to that host.
      apply(name, lstatNow(path.join(dir, name), log), true);
    }
    pending.clear();
  };
  const gone = (): void => {
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    for (const name of present.keys()) emit('delete', path.join(dir, name));
    present.clear();
    lost();
  };
  // one at a time, so a re-read's flushedWhile is its own
  let rereads: Promise<void> = Promise.resolve();
  const rereadOnce = async (): Promise<void> => {
    await baselined;
    const listed = await fs.promises.readdir(dir).catch((err: unknown) => {
      log(`[watcher] could not list ${dir}: ${errorText(err)}`);
      return [];
    });
    if (disposed) return;
    if (!presentBelow(base, dir)) {
      gone();
      return;
    }
    const names = [...new Set([...present.keys(), ...listed])];
    const flushed = new Set<string>();
    flushedWhile = flushed;
    let stats: Array<fs.BigIntStats | undefined>;
    try {
      stats = await lstatAll(names.map((name) => path.join(dir, name)), log);
    } finally {
      flushedWhile = undefined;
    }
    if (disposed) return;
    for (const [index, name] of names.entries()) if (!flushed.has(name) && !pending.has(name)) apply(name, stats[index], false);
  };
  const reread = (): Promise<void> => (rereads = rereads.then(rereadOnce).catch((err: unknown) => log(`[watcher] could not read ${dir} again: ${errorText(err)}`)));
  // on macOS a listing about every POLL_INTERVAL_MS while no stream feeds the watch
  let stopPolling: (() => void) | undefined;
  // Windows reports a deleted watched directory as an endless run of rename events naming the directory itself, so every event,
  // one with no name included, leads to a flush, which finds the directory gone.
  const watch = watchFolder(dir, {
    changed: (name) => {
      if (name !== undefined) pending.add(name);
      timer ??= setTimeout(flush, SHALLOW_COALESCE_MS);
    },
    error: (err) => {
      log(`[watcher] ${dir}: ${err.message}`);
      if (!presentBelow(base, dir)) gone();
    },
    missed: () => {
      stopPolling?.();
      stopPolling = undefined;
      void reread();
    },
    down: () => {
      if (disposed) return;
      if (!presentBelow(base, dir)) {
        gone();
        return;
      }
      stopPolling ??= pollStaggered(reread, log);
    },
  }, log, hub);
  return {
    ready: watch.ready,
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
      stopPolling?.();
      watch.close();
    },
  };
}

// A parcel watch's paths below its root, by name, each holding the entries under it.
type KnownDir = Map<string, KnownDir>;

// The paths a parcel watch's consumers may know of, relative to its root: those listed once a stream fed it and those it
// reported since, less those it reported deleted. At most REPLAY_LIMIT are kept; past that, only parcel's own deletes tell.
function knownPaths(): {
  /** False when the record was full, so rel is not kept. */
  add(rel: string): boolean;
  has(rel: string): boolean;
  remove(rel: string): void;
  drain(each: (rel: string) => void): void;
  /** Removes each path `kept` refuses, each entry's own entries before it. */
  prune(kept: (rel: string) => boolean, each: (rel: string) => void): void;
} {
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
          if (size >= REPLAY_LIMIT) return false;
          next = new Map();
          entries.set(name, next);
          size++;
        }
        entries = next;
      }
      return true;
    },
    has: (rel) => {
      let entries: KnownDir | undefined = top;
      for (const name of rel.split(path.sep)) entries = entries?.get(name);
      return entries !== undefined;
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
    prune: (kept, each) => {
      const pruneUnder = (entries: KnownDir, rel: string): void => {
        for (const [name, child] of [...entries]) {
          const childRel = path.join(rel, name);
          if (kept(childRel)) {
            pruneUnder(child, childRel);
            continue;
          }
          entries.delete(name);
          size -= count(child);
          drainUnder(child, childRel, each);
          each(childRel);
        }
      };
      pruneUnder(top, '');
    },
  };
}

// Each path below root, relative, with its stamps, listed in the host's walk process (docs/invariants.md "Grep of a folder and
// Glob walk the folder themselves"), skipping RECURSIVE_IGNORE, at most one past REPLAY_LIMIT; complete is false where a folder or
// entry could not be read (errors) or the tree passes the limit. heard() runs at each batch. Rejects where the listing failed or
// signal aborted it.
async function listStamped(walks: WalkHost, root: string, signal: AbortSignal, heard: () => void): Promise<{ readonly entries: Map<string, StampEntry>; readonly complete: boolean; readonly errors: readonly string[] }> {
  const entries = new Map<string, StampEntry>();
  const stream = walks.stamps({ root, ignore: RECURSIVE_IGNORE, maxEntries: REPLAY_LIMIT + 1 }, signal);
  for await (const batch of stream) {
    heard();
    for (const entry of batch) entries.set(entry.path.split('/').join(path.sep), entry);
  }
  return { entries, complete: stream.errors.length === 0 && entries.size <= REPLAY_LIMIT, errors: stream.errors };
}

// Whether rel or a folder holding it is among the paths reported while a listing ran, which that listing cannot tell the state of.
function reportedWhileListed(reported: ReadonlySet<string>, rel: string): boolean {
  for (let each = rel; each !== '.' && each !== ''; each = path.dirname(each)) if (reported.has(each)) return true;
  return false;
}

// A directory moved in arrives as one create with nothing for what it holds, so it is listed. parcel may report a removed file
// without its delete, so a lost root reports its known paths deleted (docs/invariants.md "Desktop watchers never throw and never die
// quietly"); the re-listings are in "macOS watches share a budget of FSEvents streams, never libuv's".
export function startParcel(dir: string, emit: RawListener, lost: () => void, log: Log, hub: FsEventsHub, walks: WalkHost): StartedWatch {
  // FSEvents reports real paths, so a root under a symlink (/var is /private/var on macOS) is watched at its real path and events map back to dir.
  const real = fs.realpathSync.native(dir);
  const toCaller = (eventPath: string): string => (real === dir ? eventPath : path.join(dir, path.relative(real, eventPath)));
  const isIgnored = (fsPath: string): boolean => ignoredUnder(real, fsPath);
  const known = knownPaths();
  let disposed = false;
  const disposal = new AbortController();
  let goneTimer: NodeJS.Timeout | undefined;
  let stopPolling: (() => void) | undefined;
  // whether a listing succeeded, so known holds what the tree held then
  let baselined = false;
  // whether known refused a path since a complete listing, so a listed path it lacks may have been there all along
  let partial = false;
  let refusals = 0;
  // whether the last listing failed or could not read part of the tree, logged once until one reads it whole
  let troubled = false;
  let lastListingMs = 0;
  // every change before sureAt was reported; batchAt is when the last batch came
  let sureAt = Date.now();
  let batchAt = sureAt;
  // the paths reported while a listing runs
  let reportedWhile: Set<string> | undefined;
  // the listings, one after another, and whether one not yet begun is queued
  let listings: Promise<void> = Promise.resolve();
  let listingQueued = false;
  let markReady = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const keep = (rel: string): void => {
    if (known.add(rel)) return;
    partial = true;
    refusals++;
  };
  const report = (type: RawEventType, eventPath: string): void => {
    const rel = path.relative(real, eventPath);
    if (isStrictlyInside(rel)) {
      reportedWhile?.add(rel);
      if (type === 'delete') known.remove(rel);
      else keep(rel);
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
  const listReporting = async (): Promise<{ readonly entries: Map<string, StampEntry>; readonly complete: boolean; readonly settled: (rel: string) => boolean }> => {
    const reported = new Set<string>();
    reportedWhile = reported;
    const silence = new AbortController();
    let silent: NodeJS.Timeout | undefined;
    const heard = (): void => {
      clearTimeout(silent);
      silent = setTimeout(() => silence.abort(), LISTING_SILENCE_MS);
      silent.unref();
    };
    const startedAt = Date.now();
    heard();
    try {
      const { entries, complete, errors } = await listStamped(walks, real, AbortSignal.any([disposal.signal, silence.signal]), heard);
      if (errors.length > 0 && !troubled && !disposed) for (const error of errors) log(`[watcher] could not list part of ${dir}: ${error}`);
      troubled = errors.length > 0;
      return { entries, complete, settled: (rel) => !reportedWhileListed(reported, rel) };
    } catch (err) {
      if (silence.signal.aborted && !disposal.signal.aborted) throw new Error(`the walk process sent nothing of it for ${LISTING_SILENCE_MS / 1000} s, so it was cancelled`);
      throw err;
    } finally {
      clearTimeout(silent);
      lastListingMs = Date.now() - startedAt;
      reportedWhile = undefined;
    }
  };
  // a listing that failed leaves the known paths as they were
  const queue = (listing: () => Promise<void>): Promise<void> => (listings = listings.then(listing).catch((err: unknown) => {
    if (disposed || troubled) return;
    troubled = true;
    log(baselined ? `[watcher] could not list ${dir} again: ${errorText(err)}` : `[watcher] could not list ${dir} to watch it: ${errorText(err)}`);
  }));
  // Listed once a stream is live or none can be, so a path made meanwhile is listed, reported, or both. Until a listing succeeds,
  // one only records what the tree holds.
  const relist = (): Promise<void> => {
    if (listingQueued) return listings;
    listingQueued = true;
    return queue(async () => {
      listingQueued = false;
      checkRoot();
      if (disposed) return;
      const since = sureAt - TIMESTAMP_SLACK_MS;
      sureAt = batchAt = Date.now();
      const refusedBefore = refusals;
      const { entries, complete, settled } = await listReporting();
      if (disposed) return;
      const unsure = partial || !baselined;
      for (const [rel, stamp] of entries) {
        if (!settled(rel)) continue;
        if (known.has(rel)) {
          if (baselined && !stamp.folder && (stamp.mtimeMs >= since || stamp.ctimeMs >= since)) report('change', path.join(real, rel));
          continue;
        }
        // While known may lack a path, one it lacks counts as made only by its ctime: making a path sets it, nothing sets it back.
        if (!unsure || (baselined && stamp.ctimeMs >= since)) report('create', path.join(real, rel));
        else keep(rel);
      }
      // a listing cut short cannot tell a path gone
      if (baselined && complete) known.prune((rel) => entries.has(rel) || !settled(rel), (rel) => emit('delete', path.join(dir, rel)));
      if (complete && refusals === refusedBefore) partial = false;
      baselined = true;
    });
  };
  const baseline = (): Promise<void> => (baselined ? listings : relist());
  const onEvents = (events: readonly FsEvent[]): void => {
    if (disposed) return;
    sureAt = batchAt;
    batchAt = Date.now();
    const kept = events.filter((event) => event.path === real || !isIgnored(event.path));
    const reported = new Set(kept.map((event) => event.path));
    for (const event of kept) report(event.type === 'update' ? 'change' : event.type, event.path);
    for (const event of kept) {
      if (event.type !== 'create' || !lstatNow(event.path, log)?.isDirectory()) continue;
      replayExisting(event.path, true, (type, fsPath) => {
        if (reported.has(fsPath)) return;
        reported.add(fsPath);
        report(type, fsPath);
      }, log, isIgnored);
    }
    // another folder at the root, or one above it moved, comes as the hub's down and fed(true)
    if (kept.some((event) => event.type === 'delete' && event.path === real)) {
      gone();
      return;
    }
    clearTimeout(goneTimer);
    goneTimer = setTimeout(checkRoot, PARCEL_ROOT_GONE_MS);
  };
  const attached = hub.attach({
    root: real,
    scope: RECURSIVE_SCOPE,
    log,
    events: onEvents,
    fed: (again) => {
      stopPolling?.();
      stopPolling = undefined;
      if (!again) sureAt = batchAt = Date.now();
      void (again ? relist() : baseline()).then(markReady);
    },
    down: () => {
      checkRoot();
      if (disposed) return;
      void baseline().then(markReady);
      stopPolling ??= pollStaggered(relist, log, () => Math.max(POLL_INTERVAL_MS, lastListingMs * LISTING_POLL_FACTOR));
    },
  });
  return {
    ready,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      disposal.abort();
      clearTimeout(goneTimer);
      stopPolling?.();
      attached.dispose();
      markReady();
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
  readonly root: string;
  readonly listeners: Set<RawListener>;
  // the watch, a HeldWatch while pauseBelow holds its root
  source: StartedWatch;
  readonly start: () => StartedWatch;
  // the root's polling snapshots and listings still running
  readonly work: Set<Promise<unknown>>;
}

// A watch pauseBelow holds: nothing is reported until the resume starts one in its place, so nothing is ready before that.
class HeldWatch implements StartedWatch {
  readonly ready: Promise<void>;
  readonly dispose: () => void;

  constructor() {
    let settle = (): void => undefined;
    this.ready = new Promise((resolve) => (settle = resolve));
    this.dispose = () => settle();
  }
}

// how long pauseBelow waits for the stopped watches: past it a hung drive or a stuck scan no longer holds up what moves the folder
const PAUSE_WAIT_MS = 5000;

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
 * (Windows), startInotifyTree (Linux) or startParcel (macOS), for direct-children globs non-recursive fs.watch, on macOS the
 * process's FSEvents hub; a Linux root watch-mode.ts marks polls instead. No watch stats or watches through a link below its base
 * that leads off the base's share (D10, linkOffBase).
 */
export class DesktopFileWatcherFactory implements FileWatcherFactory {
  private readonly roots = new Map<string, RootEntry>();
  // the watched roots whose tree ran out of inotify watches, while they are watched
  private readonly limited = new Set<string>();
  private readonly limitReached: Emitter<[string]>;
  private readonly folders: WorkspaceFolders;
  private readonly log: Log;
  private readonly windowsTree: FsWatchTreeHost;
  private readonly walks: WalkHost;
  // where a Linux root's watch mode is read from
  private readonly modeSources: WatchModeSources | undefined;
  // polling snapshots and listings still running
  private readonly work = new Set<Promise<unknown>>();
  private closed = false;
  // the folders pauseBelow holds
  private readonly paused = new Set<string>();

  // windowsTree runs every recursive watch on Windows; walks, the host's walk processes, list a macOS recursive watch's tree.
  constructor(folders: WorkspaceFolders, log: Log, windowsTree: FsWatchTreeHost, walks: WalkHost, modeSources?: WatchModeSources) {
    this.folders = folders;
    this.log = log;
    this.windowsTree = windowsTree;
    this.walks = walks;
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
   * Stops every watch of folder and below, so this process holds no handle there while folder is renamed (Windows refuses the
   * rename otherwise), until the returned resume starts them again, those made meanwhile included. What changed in between is
   * not reported, and no watch of the folder is ready until the resumed one is. Waits at most PAUSE_WAIT_MS for the handles.
   */
  async pauseBelow(folder: string): Promise<() => void> {
    const base = path.resolve(folder);
    this.paused.add(base);
    const held = [...this.roots.values()].filter((entry) => !(entry.source instanceof HeldWatch) && this.isPaused(entry.root));
    for (const entry of held) {
      const { source } = entry;
      entry.source = new HeldWatch();
      source.dispose();
    }
    const stopped = Promise.all([settlePending(() => held.flatMap((entry) => [...entry.work])), this.windowsTree.released()]).then(handlesReturned);
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.log(`[watcher] the watches below ${base} did not stop within ${PAUSE_WAIT_MS} ms`);
        resolve();
      }, PAUSE_WAIT_MS);
    });
    await Promise.race([stopped, waited]).finally(() => clearTimeout(timer));
    return () => {
      if (!this.paused.delete(base) || this.closed) return;
      for (const entry of this.roots.values()) {
        const { source } = entry;
        if (!(source instanceof HeldWatch) || this.isPaused(entry.root)) continue;
        entry.source = entry.start();
        source.dispose();
      }
    };
  }

  // Once the entry's watch reports every change: a watch that pauseBelow stopped settles too, and the one in its place counts.
  private async readyOf(entry: RootEntry): Promise<void> {
    for (;;) {
      const { source } = entry;
      await source.ready;
      if (entry.source === source) return;
    }
  }

  private isPaused(root: string): boolean {
    return [...this.paused].some((folder) => {
      const relative = path.relative(folder, root);
      return relative === '' || isStrictlyInside(relative);
    });
  }

  /**
   * Stops every watch and settles once the process's FSEvents hub runs no @parcel/watcher subscribe or unsubscribe, no polling
   * work or Windows tree scan is running, and the Windows tree host has stopped; a watch made after it began fires nothing. The
   * quit awaits it: a parcel completion while Node frees its environment aborts the process.
   */
  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.roots.values()) entry.source.dispose();
    this.roots.clear();
    this.limited.clear();
    await Promise.all([settlePending(() => this.work), this.windowsTree.close(), sharedFsEventsIdle()]);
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
      const { log, windowsTree, walks } = this;
      const work = new Set<Promise<unknown>>();
      const track = trackIn(this.work, work);
      const poll = this.modeSources !== undefined && watchModeOf(root, this.modeSources) === 'poll';
      if (poll) log(`[watcher] ${root} is polled every ${POLL_INTERVAL_MS} ms`);
      const start = (): StartedWatch => watchWhileExists(root, base, (appeared, lost, failed) => {
        // Its first scan reports what a root that appeared holds, and the events after it are diffed against that scan.
        if (recursive && USE_FS_WATCH_TREE) return windowsTree.start(root, appeared, emit, lost, base);
        let started: StartedWatch;
        if (!recursive) started = poll ? startShallowPolling(root, emit, lost, failed, log, track) : startShallow(root, base, emit, lost, log, sharedFsEventsHub);
        else if (poll) started = startPolling(root, emit, lost, failed, log, track);
        else started = USE_INOTIFY_TREE ? startInotifyTree(root, emit, lost, log, () => this.reachedLimit(root)) : startParcel(root, emit, lost, log, sharedFsEventsHub(), walks);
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
      }, log, sharedFsEventsHub, poll);
      entry = { root, listeners, source: this.isPaused(root) ? new HeldWatch() : start(), start, work };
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
    return { release, ready: this.readyOf(current) };
  }

  private reachedLimit(root: string): void {
    if (this.limited.has(root)) return;
    this.limited.add(root);
    this.limitReached.fire(root);
  }
}
