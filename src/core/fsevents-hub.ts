// The process's macOS FSEvents streams, shared by every shallow, recursive and tree watch (docs/invariants.md "macOS watches share
// a budget of FSEvents streams, never libuv's").
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Disposable } from '../platform/disposable';
import type { SubscribeTree, TreeChanges, TreeWatch } from '../platform/tree-watcher';
import { settlePending } from '../shared/settle-pending';

type Log = (line: string) => void;

// fseventsd refuses a 513th stream of one process and a 1025th of the machine, shared by every app; main, Damocles Core and an
// extension host each hold up to this many.
export const FSEVENTS_STREAM_BUDGET = 64;
// A stream that failed, or a watch whose root is gone or spelled otherwise, is tried again after this delay, doubled per failure up
// to the maximum; a stream live for STABLE_MS starts again from the first delay.
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 60_000;
const STABLE_MS = RETRY_MAX_MS;
// Past parcel's longest debounce (MAX_WAIT_TIME, 500 ms in its Debounce.hh): this long after a stream's last batch its root is
// read again, since parcel stops a stream at its root's removal even where its EventList dropped that delete.
export const PARCEL_QUIET_MS = 1000;
// A live stream's root is read again at least this often, for a removal parcel's EventList dropped with no other event to batch.
const ROOT_RECHECK_MS = 60_000;
// @parcel/watcher's error for a batch in which FSEvents dropped events (MustScanSubDirs, UserDropped, KernelDropped).
const DROPPED_EVENTS = 'must be re-scanned';
const REGEX_SPECIAL = /[\\^$.*+?()[\]{}|]/g;
// The non-ASCII characters JavaScript lower-cases into an ASCII letter (U+0130 to i with a dot above, U+212A KELVIN SIGN to k). A
// pattern names each raw inside an alternation: parcel's std::regex reads its UTF-8 bytes as a sequence, never inside a class.
const FOLDED_FROM_NON_ASCII: Readonly<Record<string, string>> = { i: '\u0130', k: '\u212A' };

export interface FsEvent {
  readonly path: string;
  readonly type: 'create' | 'update' | 'delete';
}

/**
 * What a consumer reads below its root: `children` its direct entries; `tree` everything, or with `names` its direct entries and
 * what lies below those whose name starts with one of them (lower-cased), or with `skip` all but what lies below a folder whose
 * path below the root ends in one of them (`node_modules`, `.git/objects`).
 */
export type FsEventsScope =
  | { readonly kind: 'children' }
  | { readonly kind: 'tree'; readonly names?: readonly string[]; readonly skip?: undefined }
  | { readonly kind: 'tree'; readonly skip: readonly string[]; readonly names?: undefined };

export interface FsEventsConsumer {
  /** A real path. */
  readonly root: string;
  readonly scope: FsEventsScope;
  readonly log: Log;
  /** Events at `root` and those below it its scope keeps; one at a folder above `root` arrives as one at `root`. */
  events(events: readonly FsEvent[]): void;
  /** A live stream feeds the consumer from now on; `again` where a change before it may have gone unreported. */
  fed(again: boolean): void;
  /** No stream feeds the consumer until the next `fed(true)`. */
  down(): void;
}

export type ParcelSubscribe = (root: string, batch: (err: Error | null, events: readonly FsEvent[]) => void, ignore: RegExp | undefined) => Promise<{ unsubscribe(): Promise<void> }>;

/** A folder's real path (its spelling on disk) and identity. */
export interface FolderIdentity {
  readonly real: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** `p`'s identity; undefined where it is no folder. */
export type IdentifyFolder = (p: string) => Promise<FolderIdentity | undefined>;

export interface FsEventsHub {
  attach(consumer: FsEventsConsumer): Disposable;
  /** Settles once no subscribe or unsubscribe runs. */
  idle(): Promise<void>;
}

export interface Want {
  // the consumer's root below the stream's, by name
  readonly rel: readonly string[];
  readonly scope: FsEventsScope;
}

interface Attached {
  readonly consumer: FsEventsConsumer;
  sub: Stream | undefined;
  state: 'new' | 'fed' | 'down';
  // shares a stream past the budget, where its want is its root's parent's whole tree, so its siblings join with no replace
  wide: boolean;
  // its root's identity when it was placed
  identity: Promise<FolderIdentity | undefined>;
  // the checks of its root after events at or above it, one at a time
  checked: Promise<void>;
  // while its root is gone or spelled otherwise, the timer of the next look
  away: { timer: NodeJS.Timeout | undefined; failures: number } | undefined;
  disposed: boolean;
}

interface Stream {
  readonly root: string;
  readonly consumers: Set<Attached>;
  // consumers by root, and by each folder from the stream's root down to above theirs
  readonly at: Map<string, Set<Attached>>;
  readonly above: Map<string, Set<Attached>>;
  // what the native ignore was made from
  wanted: readonly Want[];
  ignore: RegExp | undefined;
  state: 'opening' | 'live' | 'retrying';
  // the subscribe whose batches count
  token: object | undefined;
  handle: Promise<{ unsubscribe(): Promise<void> } | undefined> | undefined;
  // settles once every native stream this stream and those it replaced opened has stopped; `stopping` counts those running
  stopped: Promise<void>;
  stopping: number;
  // its root's identity when it last subscribed
  identity: FolderIdentity | undefined;
  failures: number;
  loggedDelay: number | undefined;
  liveAt: number | undefined;
  timer: NodeJS.Timeout | undefined;
  // the minute's read of its root, and the read once its batches are quiet
  rootCheck: NodeJS.Timeout | undefined;
  quietCheck: NodeJS.Timeout | undefined;
  // a read of its root runs, and another was asked for meanwhile
  checking: boolean;
  checkAgain: boolean;
  // while a run of batches with dropped events lasts, its timer, and whether a batch since its last rescan dropped events
  dropping: NodeJS.Timeout | undefined;
  droppedAgain: boolean;
  outsideLogged: boolean;
  // the log of the last consumer to leave, for an unsubscribe that fails after
  leftLog: Log | undefined;
}

const TREE: FsEventsScope = { kind: 'tree' };

const isInside = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const namesBelow = (p: string, root: string): string[] => (p === root ? [] : path.relative(root, p).split(path.sep));
const escaped = (name: string): string => name.replace(REGEX_SPECIAL, '\\$&');
function anyCase(name: string): string {
  return [...name].map((char) => {
    if (!/[a-z]/i.test(char)) return escaped(char);
    const letters = `[${char.toLowerCase()}${char.toUpperCase()}]`;
    const folded = FOLDED_FROM_NON_ASCII[char.toLowerCase()];
    return folded === undefined ? letters : `(?:${letters}|${folded})`;
  }).join('');
}
const foldable = (names: readonly string[]): boolean => names.every((name) => /^[\x20-\x7e]*$/.test(name));
const startsAny = (names: readonly string[], name: string): boolean => names.some((each) => name.toLowerCase().startsWith(each.toLowerCase()));
const skippedPatterns = new WeakMap<readonly string[], RegExp>();
function skipped(skip: readonly string[]): RegExp {
  let pattern = skippedPatterns.get(skip);
  if (pattern === undefined) skippedPatterns.set(skip, (pattern = new RegExp(`(?:^|/)(?:${skip.map(escaped).join('|')})/`)));
  return pattern;
}

type Reach =
  | { readonly kind: 'children' }
  | { readonly kind: 'all' }
  | { readonly kind: 'names'; readonly names: readonly string[] }
  | { readonly kind: 'skip'; readonly skip: readonly string[] };

/** What a consumer of `scope` reads below its root (`keeps`). */
function reads(scope: FsEventsScope): Reach {
  if (scope.kind === 'children') return { kind: 'children' };
  if (scope.names !== undefined) return { kind: 'names', names: scope.names };
  if (scope.skip !== undefined) return { kind: 'skip', skip: scope.skip };
  return { kind: 'all' };
}

/** What a stream's native ignore lets through below a want of `scope` (`wantPattern`): what `reads` gives, or more. */
function passes(scope: FsEventsScope): Reach {
  if (scope.kind === 'tree' && scope.names !== undefined && !foldable(scope.names)) return { kind: 'all' };
  return reads(scope);
}

/** Whether a consumer of `scope` reads the path whose names below its root are `rel`. */
export function keeps(scope: FsEventsScope, rel: readonly string[]): boolean {
  const reach = reads(scope);
  if (reach.kind === 'children') return rel.length === 1;
  if (reach.kind === 'all' || rel.length === 1) return true;
  if (reach.kind === 'names') return startsAny(reach.names, rel[0]!);
  return !skipped(reach.skip).test(rel.join('/'));
}

/** The pattern of the paths below a stream's root a want reads, `/`-separated; undefined for every path. */
function wantPattern({ rel, scope }: Want): string | undefined {
  const at = rel.map(escaped).join('/');
  const below = rel.length === 0 ? '' : `${at}/`;
  const reach = passes(scope);
  const own = reach.kind === 'children' || (reach.kind === 'names' && reach.names.length === 0)
    ? `${below}[^/]*$`
    : reach.kind === 'names'
      ? `${below}(?:[^/]*$|(?:${reach.names.map(anyCase).join('|')})[^/]*/)`
      : reach.kind === 'skip'
        ? `${below}(?!(?:[^/]*/)*(?:${reach.skip.map(escaped).join('|')})/)`
        : rel.length === 0 ? undefined : below;
  if (own === undefined) return undefined;
  // the folders down to the consumer's root, whose rename or removal moves it
  const folders = rel.map((_name, index) => rel.slice(0, index + 1).map(escaped).join('/'));
  return folders.length === 0 ? own : `(?:${folders.join('|')})$|${own}`;
}

/**
 * The native ignore of a stream: a path below its root, `/`-separated, that no want reads; undefined where one reads every path.
 * No flags: parcel matches it natively (std::regex_match of `^[\s\S]*(?:<source>)[\s\S]*$`, wrapper.js), which reads the
 * lookahead it starts with.
 */
export function ignoreFor(wanted: readonly Want[]): RegExp | undefined {
  const patterns = new Set<string>();
  for (const want of wanted) {
    const pattern = wantPattern(want);
    if (pattern === undefined) return undefined;
    patterns.add(pattern);
  }
  return new RegExp(`^(?!${[...patterns].join('|')})`);
}

// Whether a suffix of `inner` is a leading part of a skipped path of more than one name, whose rest the names below would end.
function straddles(skip: readonly string[], inner: readonly string[]): boolean {
  return skip.some((entry) => {
    const names = entry.split('/');
    for (let count = 1; count < names.length && count <= inner.length; count++) {
      if (names.slice(0, count).every((name, index) => inner[inner.length - count + index] === name)) return true;
    }
    return false;
  });
}

/** Whether `held`'s pattern (`passes`) lets through each path `want` reads (`reads`) and each folder down to its root. */
function holds(held: Want, want: Want): boolean {
  if (held.rel.length > want.rel.length || held.rel.some((name, index) => want.rel[index] !== name)) return false;
  const inner = want.rel.slice(held.rel.length);
  const through = passes(held.scope);
  const read = reads(want.scope);
  switch (through.kind) {
    case 'all':
      return true;
    case 'children':
      return inner.length === 0 && read.kind === 'children';
    case 'names':
      if (inner.length > 0) return startsAny(through.names, inner[0]!);
      if (read.kind === 'children') return true;
      if (read.kind === 'names') return read.names.every((name) => startsAny(through.names, name));
      return through.names.includes('');
    case 'skip': {
      const clear = !skipped(through.skip).test(`${inner.join('/')}/`);
      if (read.kind === 'children') return clear;
      return read.kind === 'skip' && through.skip.every((entry) => read.skip.includes(entry)) && clear && !straddles(through.skip, inner);
    }
  }
}

/** Whether a stream opened for `wanted`, whose native ignore is `ignore`, reports every path `want` reads. */
export function covers(wanted: readonly Want[], ignore: RegExp | undefined, want: Want): boolean {
  return ignore === undefined || wanted.some((held) => holds(held, want));
}

// `/`, a volume's mount point or the folder holding them, whose stream would carry every change of a disk
function isVolumeRoot(p: string): boolean {
  return path.dirname(p) === p || p === '/Volumes' || path.dirname(p) === '/Volumes';
}

// a volume's root where none holds both, as for two Windows drives
function commonFolder(a: string, b: string): string {
  let folder = a;
  while (!isInside(b, folder) && path.dirname(folder) !== folder) folder = path.dirname(folder);
  return folder;
}

const sameFolder = (a: FolderIdentity | undefined, b: FolderIdentity | undefined): boolean => a !== undefined && b !== undefined && a.real === b.real && a.dev === b.dev && a.ino === b.ino;

/** The folder's identity on disk; macOS's realpath gives each name as the volume spells it. */
const identifyOnDisk: IdentifyFolder = (p) => Promise.all([fs.promises.realpath(p), fs.promises.lstat(p, { bigint: true })]).then(
  ([real, stats]) => (stats.isDirectory() ? { real, dev: stats.dev, ino: stats.ino } : undefined),
  () => undefined,
);

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const logSafely = (log: Log, line: string): void => {
  try {
    log(line);
  } catch {
    // a log that throws leaves nowhere to say so
  }
};

// A consumer's callback that throws reaches no other consumer and no step of the hub's own.
function call(consumer: FsEventsConsumer, callback: () => void): void {
  try {
    callback();
  } catch (err) {
    logSafely(consumer.log, `[watcher] a watch of ${consumer.root} threw: ${errorText(err)}`);
  }
}

/** FSEvents streams for consumers, at most `budget` at once (docs/invariants.md "macOS watches share a budget of FSEvents streams, never libuv's"). */
export function createFsEventsHub(subscribe: ParcelSubscribe, budget: number = FSEVENTS_STREAM_BUDGET, identify: IdentifyFolder = identifyOnDisk): FsEventsHub {
  const streams = new Set<Stream>();
  // streams left whose native stream has not stopped, which fseventsd still counts
  const draining = new Set<Stream>();
  // consumers no stream could take, placed again as streams stop or open
  const starved = new Set<Attached>();
  let starvedLogged = false;
  let coalescedLogged = false;
  let retryQueued = false;
  const work = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    work.add(promise);
    const settled = (): void => {
      work.delete(promise);
    };
    promise.then(settled, settled);
    return promise;
  };
  const logsOf = (stream: Stream): Set<Log> => {
    const logs = new Set([...stream.consumers].map(({ consumer }) => consumer.log));
    if (logs.size === 0 && stream.leftLog !== undefined) logs.add(stream.leftLog);
    return logs;
  };
  const logOnce = (stream: Stream, line: string): void => {
    for (const log of logsOf(stream)) logSafely(log, line);
  };

  const feed = (attached: Attached): void => {
    const again = attached.state !== 'new';
    attached.state = 'fed';
    call(attached.consumer, () => attached.consumer.fed(again));
  };
  const setDown = (attached: Attached): void => {
    if (attached.state === 'down') return;
    attached.state = 'down';
    call(attached.consumer, () => attached.consumer.down());
  };

  const index = (stream: Stream, attached: Attached, add: boolean): void => {
    const { root } = attached.consumer;
    const folders: Array<[Map<string, Set<Attached>>, string]> = [[stream.at, root]];
    for (let folder = root; folder !== stream.root;) {
      folder = path.dirname(folder);
      folders.push([stream.above, folder]);
    }
    for (const [map, folder] of folders) {
      let set = map.get(folder);
      if (add) map.set(folder, (set ??= new Set()).add(attached));
      else if (set?.delete(attached) && set.size === 0) map.delete(folder);
    }
  };

  const join = (stream: Stream, attached: Attached): void => {
    attached.sub = stream;
    stream.consumers.add(attached);
    index(stream, attached, true);
    if (stream.state === 'opening') return;
    queueMicrotask(() => {
      if (attached.sub !== stream) return;
      if (stream.state === 'live' && attached.state !== 'fed') feed(attached);
      else if (stream.state === 'retrying') setDown(attached);
    });
  };

  const retrySoon = (): void => {
    if (retryQueued) return;
    retryQueued = true;
    queueMicrotask(() => {
      retryQueued = false;
      for (const waiting of [...starved]) {
        if (!starved.delete(waiting)) continue;
        place(waiting);
      }
      if (starved.size === 0) starvedLogged = false;
    });
  };

  // Stops the stream's native stream, and one still starting once it lands.
  const close = (stream: Stream): Promise<void> => {
    stream.token = undefined;
    for (const timer of [stream.timer, stream.rootCheck, stream.quietCheck, stream.dropping]) clearTimeout(timer);
    stream.timer = stream.rootCheck = stream.quietCheck = stream.dropping = undefined;
    const handle = stream.handle;
    stream.handle = undefined;
    if (handle === undefined) return stream.stopped;
    const logs = logsOf(stream);
    stream.stopping++;
    const stopping = track(handle.then((subscription) => subscription?.unsubscribe())).then(() => undefined, (err: unknown) => {
      for (const log of logs) logSafely(log, `[watcher] could not stop watching ${stream.root}: ${errorText(err)}`);
    }).finally(() => {
      stream.stopping--;
      if (stream.stopping === 0 && draining.delete(stream)) retrySoon();
    });
    stream.stopped = Promise.all([stream.stopped, stopping]).then(() => undefined);
    return stream.stopped;
  };

  // Drops the stream; its slot frees once its native stream has stopped.
  const retire = (stream: Stream): Promise<void> => {
    streams.delete(stream);
    const stopped = close(stream);
    if (stream.stopping > 0) draining.add(stream);
    else retrySoon();
    return stopped;
  };

  const lost = (stream: Stream, err: unknown): void => {
    if (stream.liveAt !== undefined && Date.now() - stream.liveAt >= STABLE_MS) {
      stream.failures = 0;
      stream.loggedDelay = undefined;
    }
    stream.liveAt = undefined;
    const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(stream.failures++, 16));
    if (delay !== stream.loggedDelay) logOnce(stream, `[watcher] watching ${stream.root} failed: ${errorText(err)}; trying again in ${delay / 1000} s`);
    stream.loggedDelay = delay;
    close(stream);
    stream.state = 'retrying';
    for (const attached of [...stream.consumers]) setDown(attached);
    // a consumer that left on being down may have closed the stream
    if (!streams.has(stream)) return;
    stream.timer = setTimeout(() => {
      stream.timer = undefined;
      if (streams.has(stream)) open(stream);
    }, delay);
    stream.timer.unref();
  };

  const holdsRoot = (stream: Stream): boolean => stream.token !== undefined && streams.has(stream);

  // A stream whose root is gone, replaced or spelled otherwise reports nothing more of the folder its consumers read. One read runs
  // at a time, since a share that stops answering holds each in libuv's pool, and one asked for meanwhile follows it.
  const checkRoot = (stream: Stream): void => {
    if (!holdsRoot(stream)) return;
    if (stream.checking) {
      stream.checkAgain = true;
      return;
    }
    const token = stream.token;
    stream.checking = true;
    stream.checkAgain = false;
    void identify(stream.root).catch(() => undefined).then((now) => {
      stream.checking = false;
      const intact = sameFolder(now, stream.identity) && now?.real === stream.root;
      if (stream.token === token && stream.state === 'live' && !intact) {
        lost(stream, new Error(now === undefined ? `${stream.root} is gone` : now.real === stream.root ? `${stream.root} was replaced` : `${stream.root} is now ${now.real}`));
        return;
      }
      if (stream.checkAgain) checkRoot(stream);
    });
  };
  const recheckRoot = (stream: Stream): void => {
    if (!holdsRoot(stream)) return;
    clearTimeout(stream.rootCheck);
    stream.rootCheck = setTimeout(() => {
      checkRoot(stream);
      recheckRoot(stream);
    }, ROOT_RECHECK_MS);
    stream.rootCheck.unref();
  };
  const checkRootWhenQuiet = (stream: Stream): void => {
    if (!holdsRoot(stream)) return;
    clearTimeout(stream.quietCheck);
    stream.quietCheck = setTimeout(() => {
      stream.quietCheck = undefined;
      checkRoot(stream);
    }, PARCEL_QUIET_MS);
    stream.quietCheck.unref();
  };

  // The first batch with dropped events has the stream's consumers read again at once; one within PARCEL_QUIET_MS of the last
  // rescan leaves them down until the next rescan at its end, so a run of such batches costs a rescan a second, logged once.
  const droppedEvents = (stream: Stream, err: Error): void => {
    if (stream.dropping !== undefined) {
      stream.droppedAgain = true;
      for (const attached of [...stream.consumers]) if (attached.sub === stream && attached.state === 'fed') setDown(attached);
      return;
    }
    logOnce(stream, `[watcher] ${stream.root}: ${err.message}`);
    for (const attached of [...stream.consumers]) if (attached.sub === stream && attached.state === 'fed') feed(attached);
    rescanLater(stream);
  };
  const rescanLater = (stream: Stream): void => {
    if (!holdsRoot(stream)) return;
    stream.droppedAgain = false;
    stream.dropping = setTimeout(() => {
      stream.dropping = undefined;
      if (!stream.droppedAgain) return;
      for (const attached of [...stream.consumers]) if (attached.sub === stream && attached.state === 'down') feed(attached);
      rescanLater(stream);
    }, PARCEL_QUIET_MS);
    stream.dropping.unref();
  };

  const awayFor = (attached: Attached): void => {
    const away = attached.away!;
    const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(away.failures++, 16));
    away.timer = setTimeout(() => {
      away.timer = undefined;
      const { root } = attached.consumer;
      void identify(root).then((now) => {
        if (attached.disposed || attached.away !== away) return;
        if (now?.real !== root) {
          awayFor(attached);
          return;
        }
        attached.away = undefined;
        attached.identity = Promise.resolve(now);
        place(attached);
      });
    }, delay);
    away.timer.unref();
  };

  // After an event at or above the consumer's root: a root gone or spelled otherwise (a rename in case only) leaves the consumer
  // down until it is back, since FSEvents names what lies below it by its new spelling; another folder at the root is read again.
  const checkConsumer = (attached: Attached): void => {
    attached.checked = attached.checked.then(async () => {
      const before = await attached.identity;
      const now = await identify(attached.consumer.root);
      if (attached.disposed || attached.away !== undefined) return;
      const { root, log } = attached.consumer;
      if (now?.real !== root) {
        logSafely(log, `[watcher] ${root} ${now === undefined ? 'is gone' : `is now ${now.real}`}; it is not watched until it is back`);
        leave(attached);
        attached.away = { timer: undefined, failures: 0 };
        setDown(attached);
        awayFor(attached);
        return;
      }
      if (sameFolder(before, now)) return;
      attached.identity = Promise.resolve(now);
      if (attached.state !== 'fed') return;
      setDown(attached);
      feed(attached);
    }).catch((err: unknown) => logSafely(attached.consumer.log, `[watcher] checking ${attached.consumer.root} failed: ${errorText(err)}`));
  };

  const dispatch = (stream: Stream, events: readonly FsEvent[]): void => {
    const batches = new Map<Attached, FsEvent[]>();
    // the consumers with an event at or above their root
    const touched = new Set<Attached>();
    const push = (attached: Attached, event: FsEvent): void => {
      let batch = batches.get(attached);
      if (batch === undefined) batches.set(attached, (batch = []));
      batch.push(event);
    };
    for (const event of events) {
      for (const attached of stream.at.get(event.path) ?? []) {
        push(attached, event);
        touched.add(attached);
      }
      for (const attached of stream.above.get(event.path) ?? []) {
        push(attached, { path: attached.consumer.root, type: event.type === 'delete' ? 'delete' : 'update' });
        touched.add(attached);
      }
      for (let folder = event.path; folder !== stream.root;) {
        folder = path.dirname(folder);
        const consumers = stream.at.get(folder);
        if (consumers === undefined) continue;
        const rel = namesBelow(event.path, folder);
        for (const attached of consumers) if (keeps(attached.consumer.scope, rel)) push(attached, event);
      }
    }
    for (const [attached, batch] of batches) if (attached.sub === stream) call(attached.consumer, () => attached.consumer.events(batch));
    for (const attached of touched) if (attached.sub === stream) checkConsumer(attached);
  };

  const wantOf = (attached: Attached, root: string): Want => {
    const rel = namesBelow(attached.consumer.root, root);
    if (!attached.wide || rel.length === 0) return { rel, scope: attached.consumer.scope };
    return { rel: rel.length > 1 ? rel.slice(0, -1) : rel, scope: TREE };
  };

  const open = (stream: Stream): void => {
    const token = {};
    stream.token = token;
    stream.state = 'opening';
    stream.wanted = [...stream.consumers].map((attached) => wantOf(attached, stream.root));
    stream.ignore = ignoreFor(stream.wanted);
    const onBatch = (err: Error | null, events: readonly FsEvent[]): void => {
      if (stream.token !== token) return;
      const inside = events.filter((event) => isInside(event.path, stream.root));
      dispatch(stream, inside);
      if (stream.token !== token) return;
      const outside = events.find((event) => !isInside(event.path, stream.root));
      if (outside !== undefined) {
        if (!stream.outsideLogged) logOnce(stream, `[watcher] FSEvents named ${outside.path}, outside ${stream.root} it watches; its watches are read again from a new stream`);
        stream.outsideLogged = true;
        lost(stream, new Error(`FSEvents named ${outside.path}`));
        return;
      }
      // parcel stops a stream once it reports its root deleted (FSEventsBackend.cc deletedRoot)
      if (inside.some((event) => event.path === stream.root && event.type === 'delete')) {
        lost(stream, new Error(`${stream.root} was removed`));
        return;
      }
      if (err !== null && !err.message.includes(DROPPED_EVENTS)) {
        lost(stream, err);
        return;
      }
      if (err !== null) {
        droppedEvents(stream, err);
        // a consumer may have left, closing the stream, as it was fed
        if (stream.token !== token) return;
      }
      if (inside.some((event) => event.path === stream.root)) checkRoot(stream);
      checkRootWhenQuiet(stream);
    };
    // a stream replaced or closed before its turn never subscribes
    const handle = track(stream.stopped.then(async () => {
      if (stream.token !== token) return undefined;
      const identity = await identify(stream.root);
      if (stream.token !== token) return undefined;
      stream.identity = identity;
      return subscribe(stream.root, onBatch, stream.ignore);
    }));
    stream.handle = handle.catch(() => undefined);
    handle.then(() => {
      if (stream.token !== token) return;
      stream.state = 'live';
      stream.liveAt = Date.now();
      for (const attached of [...stream.consumers]) if (attached.sub === stream) feed(attached);
      if (stream.token !== token) return;
      // the root may have been replaced while the stream started
      checkRoot(stream);
      recheckRoot(stream);
    }, (err: unknown) => {
      if (stream.token === token) lost(stream, err);
    });
  };

  // One stream at `root` for the consumers of `replaced` and `joining`; those fed by a replaced stream miss what changes until it is live.
  const replace = (root: string, replaced: readonly Stream[], joining: readonly Attached[]): void => {
    const stream: Stream = {
      root, consumers: new Set(), at: new Map(), above: new Map(), wanted: [], ignore: undefined, state: 'opening', token: undefined,
      handle: undefined, stopped: Promise.all(replaced.map(retire)).then(() => undefined), stopping: 0, identity: undefined, failures: 0,
      loggedDelay: undefined, liveAt: undefined, timer: undefined, rootCheck: undefined, quietCheck: undefined, checking: false, checkAgain: false,
      dropping: undefined, droppedAgain: false, outsideLogged: false, leftLog: undefined,
    };
    streams.add(stream);
    const moved = replaced.flatMap((old) => [...old.consumers]);
    for (const attached of [...moved, ...joining]) join(stream, attached);
    open(stream);
    // last, as a consumer may attach or leave from here
    for (const attached of moved) if (attached.sub === stream && attached.state === 'fed') setDown(attached);
    if (!streams.has(stream)) return;
    for (const waiting of [...starved]) {
      if (!isInside(waiting.consumer.root, root) || !covers(stream.wanted, stream.ignore, { rel: namesBelow(waiting.consumer.root, root), scope: waiting.consumer.scope })) continue;
      starved.delete(waiting);
      join(stream, waiting);
    }
  };

  const place = (attached: Attached): void => {
    const { root, scope, log } = attached.consumer;
    const covering = [...streams].filter((stream) => isInside(root, stream.root)).sort((a, b) => b.root.length - a.root.length);
    const hosts = covering.filter((stream) => covers(stream.wanted, stream.ignore, { rel: namesBelow(root, stream.root), scope }));
    const host = hosts.find((stream) => stream.state !== 'retrying') ?? hosts[0];
    if (host !== undefined) {
      join(host, attached);
      return;
    }
    const inside = (folder: string): Stream[] => [...streams].filter((stream) => isInside(stream.root, folder));
    const below = inside(root);
    if (below.length > 0 || streams.size + draining.size < budget) {
      replace(root, below, [attached]);
      return;
    }
    // past the budget: the stream nearest the consumer, or the one that does not cover it, widened to their common folder
    let folder: string | undefined = covering[0]?.root;
    if (folder === undefined) {
      for (const stream of streams) {
        const common = commonFolder(root, stream.root);
        if (!isVolumeRoot(common) && (folder === undefined || common.length > folder.length)) folder = common;
      }
    }
    if (folder === undefined) {
      if (!starvedLogged) logSafely(log, `[watcher] the ${budget} FSEvents streams this process takes are in use and none lies in a folder that may hold ${root}; it is not watched until one closes`);
      starvedLogged = true;
      starved.add(attached);
      attached.sub = undefined;
      queueMicrotask(() => {
        if (starved.has(attached)) setDown(attached);
      });
      return;
    }
    const merged = inside(folder);
    if (!coalescedLogged) logSafely(log, `[watcher] the ${budget} FSEvents streams this process takes are in use; from now on a watch past them shares a stream of a folder holding it, first ${root} on ${folder}, replacing ${merged.length} stream${merged.length === 1 ? '' : 's'} there`);
    coalescedLogged = true;
    attached.wide = true;
    replace(folder, merged, [attached]);
  };

  const leave = (attached: Attached): void => {
    if (starved.delete(attached)) {
      if (starved.size === 0) starvedLogged = false;
      return;
    }
    const stream = attached.sub;
    if (stream === undefined) return;
    attached.sub = undefined;
    stream.consumers.delete(attached);
    index(stream, attached, false);
    if (stream.consumers.size > 0) return;
    stream.leftLog = attached.consumer.log;
    void retire(stream);
  };

  return {
    attach: (given) => {
      // every walk up from a path below a root meets the root as path.dirname spells it
      const root = path.resolve(given.root);
      const consumer = root === given.root ? given : { ...given, root };
      const attached: Attached = {
        consumer, sub: undefined, state: 'new', wide: false, identity: identify(consumer.root), checked: Promise.resolve(), away: undefined, disposed: false,
      };
      place(attached);
      // a root given in another spelling than the volume's, which FSEvents uses, would get no event
      void attached.identity.then((now) => {
        if (now !== undefined && now.real !== consumer.root) checkConsumer(attached);
      });
      return {
        dispose: () => {
          if (attached.disposed) return;
          attached.disposed = true;
          clearTimeout(attached.away?.timer);
          leave(attached);
        },
      };
    },
    idle: () => settlePending(() => work),
  };
}

/** @parcel/watcher's FSEvents backend; the others probe for a watchman binary on every subscribe. */
const parcelSubscribe: ParcelSubscribe = async (root, batch, ignore) => (await import('@parcel/watcher')).subscribe(root, batch, { backend: 'fs-events', ...(ignore === undefined ? {} : { ignore: [ignore] }) });

let shared: FsEventsHub | undefined;

/** The process's hub, on @parcel/watcher, which loads at the first subscribe. */
export function sharedFsEventsHub(): FsEventsHub {
  return (shared ??= createFsEventsHub(parcelSubscribe));
}

/** Settles once the process's hub runs no subscribe or unsubscribe; at once where none was made. */
export function sharedFsEventsIdle(): Promise<void> {
  return shared?.idle() ?? Promise.resolve();
}

/** A tree watch on `hub` with `TreeWatcherFactory.watchTree`'s contract, of real path `root` (docs/link-index.md "Watching"). */
export function watchTreeOn(hub: FsEventsHub, root: string, changes: TreeChanges, log: Log, names?: readonly string[]): TreeWatch {
  let markReady = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  let unwatched = false;
  const attached = hub.attach({
    root,
    scope: { kind: 'tree', ...(names === undefined ? {} : { names }) },
    log,
    events: (events) => {
      for (const event of events) if (event.path !== root) changes.changed(event.path, true);
    },
    fed: (again) => {
      unwatched = false;
      if (again) changes.rescan();
      markReady();
    },
    down: () => {
      if (!unwatched) changes.unwatched();
      unwatched = true;
      markReady();
    },
  });
  return {
    ready,
    dispose: () => {
      attached.dispose();
      markReady();
    },
  };
}

/** Tree watches on the process's hub. */
export const subscribeTree: SubscribeTree = (root, changes, log, names) => watchTreeOn(sharedFsEventsHub(), root, changes, log, names);
