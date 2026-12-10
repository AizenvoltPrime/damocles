// The device, inode and birth time of every regular file in each credential entry's folder, which a hard link anywhere on its
// device shares, for the control-file check off Windows (docs/link-index.md "Credential folders").
import { lstatSync, type BigIntStats, type Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { TreeWatch, TreeWatcherFactory } from '../../platform/tree-watcher';
import { MAX_LINK_HOPS, type HardLinkNames, type HardLinkReads } from '../canonical-path';
import { mountRows, remoteMountAt, type MountRow } from '../mountinfo';
import { CASELESS } from '../name-case';
import { folderIdentity, identityOf, isSameFolder, sameBirth, type FolderIdentity } from './folder-identity';
import { remoteNameReader, type ReadRemoteName, type RemoteName } from './remote-links';
import { inSlot } from './walk-slots';

type Log = (line: string) => void;

// A walk gives the event loop a turn after this many entries of one listing.
const ENTRIES_PER_TURN = 1024;
const GONE_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);
// a folder closed to this user holds nothing this user's programs read through it
const CLOSED_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);
const NO_NAMES: HardLinkNames = { names: [] };
// A failed table is read anew after this delay, doubled per failure up to the maximum, as a tree watch reopens.
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 60_000;
// While no watch keeps a folder, one walk answers the checks that start this long after it started.
export const UNWATCHED_REUSE_MS = 5000;
// A table past this many files and folders is dropped, and the files on its folder's device cannot be vouched for.
export const MAX_TABLE_ENTRIES = 200_000;
// A table dropped for its size is read anew no sooner than this after.
const OVERSIZED_RETRY_MS = 10 * 60_000;

/** A walk found more entries than its budget allows. */
class TableTooLarge extends Error {}

const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException | undefined)?.code ?? '';
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const goneAsUndefined = (err: unknown): undefined => {
  if (GONE_CODES.has(codeOf(err))) return undefined;
  throw err;
};

/** A regular file as a table read it: its identity (`identityOf`) and the times that tell it from a later file given its inode. */
interface FileRead {
  readonly identity: string;
  readonly birthtimeNs: bigint;
  readonly ctimeNs: bigint;
}

/** The regular files below one folder: each one's identity by path, the paths of each identity, and the folders that hold them. */
class FileTree {
  private readonly identities = new Map<string, FileRead>();
  private readonly children = new Map<string, Set<string>>();
  private readonly paths = new Map<string, Set<string>>();
  /** The folders closed to this user, listed again once a change is reported at them. */
  private readonly closed = new Set<string>();
  /** The sets that learn every device a file of the tree lay on, shared with its table: the table's now, and the one a walk gives it. */
  private readonly devices: ReadonlyArray<Set<bigint>>;

  constructor(...devices: Array<Set<bigint>>) {
    this.devices = devices;
  }

  folder(p: string, closed = false): void {
    this.children.get(path.dirname(p))?.add(p);
    if (!this.children.has(p)) this.children.set(p, new Set());
    if (closed) this.closed.add(p);
  }

  file(p: string, stats: BigIntStats): void {
    this.remove(p);
    const identity = identityOf(stats);
    this.identities.set(p, { identity, birthtimeNs: stats.birthtimeNs, ctimeNs: stats.ctimeNs });
    this.children.get(path.dirname(p))?.add(p);
    const same = this.paths.get(identity);
    if (same === undefined) this.paths.set(identity, new Set([p]));
    else same.add(p);
    for (const devices of this.devices) devices.add(stats.dev);
  }

  /** Forgets `p` and everything below it. */
  remove(p: string): void {
    this.closed.delete(p);
    const read = this.identities.get(p);
    if (read !== undefined) {
      this.identities.delete(p);
      const same = this.paths.get(read.identity);
      same?.delete(p);
      if (same?.size === 0) this.paths.delete(read.identity);
    }
    const below = this.children.get(p);
    if (below !== undefined) {
      this.children.delete(p);
      for (const child of below) this.remove(child);
    }
    this.children.get(path.dirname(p))?.delete(p);
  }

  isFolder(p: string): boolean {
    return this.children.has(p);
  }

  /** The files and folders it holds. */
  get size(): number {
    return this.identities.size + this.children.size;
  }

  isClosed(p: string): boolean {
    return this.closed.has(p);
  }

  /** The paths of the file `stats` read, but one read of a removed file whose inode it took: ext4 gives that inode to the next file made. */
  namesOf(stats: BigIntStats): string[] {
    return [...this.paths.get(identityOf(stats)) ?? []].filter((p) => {
      const read = this.identities.get(p);
      return read !== undefined && sameBirth(read, stats);
    });
  }
}

interface ListOptions {
  /** Called before each folder is listed (`TreeWatch.enter`). */
  readonly enter?: ((folder: string) => void) | undefined;
  /** Ends the walk early, its result incomplete, once it answers true. */
  readonly stop?: () => boolean;
  /** Whether a path at or below the real path lies in what the table holds. */
  readonly holds?: ((p: string) => boolean) | undefined;
  /** Entries left before the walk rejects with `TableTooLarge`. */
  readonly budget: { left: number };
}

/**
 * Every regular file below `root` into `tree` that `holds`, none through a link, each folder `enter`ed before it is listed, in a
 * background walk slot; a folder closed to this user is kept with nothing in it. Rejects where a folder cannot be listed for
 * another reason but is there.
 */
async function listRegularFiles(tree: FileTree, root: string, options: ListOptions): Promise<void> {
  const waiting = [root];
  for (let folder = waiting.pop(); folder !== undefined; folder = waiting.pop()) {
    if (options.stop?.() === true) return;
    const listed = folder;
    await inSlot(() => listFolder(tree, listed, waiting, options), true);
  }
}

/** `folder`'s files into `tree` and its folders onto `waiting` (`listRegularFiles`). */
async function listFolder(tree: FileTree, folder: string, waiting: string[], { enter, holds, budget }: ListOptions): Promise<void> {
  enter?.(folder);
  let entries: Dirent[] | undefined;
  try {
    entries = await fs.readdir(folder, { withFileTypes: true });
  } catch (err) {
    if (CLOSED_CODES.has(codeOf(err))) {
      tree.folder(folder, true);
      return;
    }
    if (!GONE_CODES.has(codeOf(err))) throw err;
  }
  if (entries === undefined) {
    tree.remove(folder);
    return;
  }
  tree.folder(folder);
  if (--budget.left < 0) throw new TableTooLarge();
  for (const [k, entry] of entries.entries()) {
    if (k > 0 && k % ENTRIES_PER_TURN === 0) await new Promise((resolve) => setImmediate(resolve));
    const full = path.join(folder, entry.name);
    if (holds?.(full) === false) continue;
    if (entry.isDirectory()) {
      waiting.push(full);
    } else if (entry.isFile()) {
      if (--budget.left < 0) throw new TableTooLarge();
      const stats = await fs.lstat(full, { bigint: true }).catch((err: unknown) => (CLOSED_CODES.has(codeOf(err)) ? undefined : goneAsUndefined(err)));
      if (stats?.isFile() === true) tree.file(full, stats);
    }
  }
}

/**
 * `opening`: it is being placed; `building`: its first walk, or one after its watch missed changes, runs; `unwatched`:
 * no watch keeps it, so a check walks it; `remote`: it lies on another computer, so it keeps no table; `oversized`: it holds more
 * than a table keeps, so it keeps none until it is read anew.
 */
type TableState = 'opening' | 'building' | 'ready' | 'failed' | 'unwatched' | 'missing' | 'remote' | 'oversized';

/**
 * A folder whose files a table holds: every one, or with `names` only the entries directly in it whose name starts with one of
 * them and everything below those, as a `siblings` entry covers its folder.
 */
export interface CredentialFolder {
  readonly folder: string;
  readonly names?: readonly string[];
}

/**
 * Where a path lies: its real path and `lstat`; nowhere; on another computer, with the device its mount shows and its path resolved
 * as far as the links on the way lead (`at`); or `unplaced`, why a name on another computer's mount on the way could not be read.
 * `through`: the path passed a name on another computer's mount, so nothing may read it as written, and a missing one's `at` is
 * how far it resolved.
 */
export type Placement =
  | { readonly real: string; readonly stats: BigIntStats; readonly through?: true }
  | { readonly missing: true; readonly at?: string }
  | { readonly remote: string; readonly device: bigint | undefined; readonly at: string }
  | { readonly unplaced: string };

/** Places paths for one decision, each name on the way read at most once (`CredentialFiles.placer`). */
export type Place = (folder: string) => Promise<Placement>;

const MISSING: Placement = { missing: true };

/** A promise settled by the next `fire`. */
interface Progress {
  readonly wait: Promise<void>;
  readonly fire: () => void;
}

function progress(): Progress {
  let fire = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { wait, fire };
}

interface Table {
  readonly folder: string;
  /** What `indexing` names while the table cannot vouch: the folder, or the first of its names in it, an entry the check knows. */
  readonly entry: string;
  /** Whether a path at or below the real path lies in what the table holds; undefined for every path. */
  holds: ((p: string) => boolean) | undefined;
  readonly names: readonly string[] | undefined;
  state: TableState;
  opening: Promise<void>;
  real: string | undefined;
  root: FolderIdentity | undefined;
  /** The devices its folder and files lie on: the last table's too while it is opened anew and walked, then its placement's and its walk's. */
  devices: Set<bigint>;
  watch: TreeWatch | undefined;
  /** Its watch cannot see every change below it, for good. */
  polled: boolean;
  files: FileTree;
  build: Promise<void> | undefined;
  buildAgain: boolean;
  /** Reported paths not read yet, each with whether any report of it was structural. */
  readonly pending: Map<string, boolean>;
  applying: Promise<void> | undefined;
  /** The generation (`CredentialFiles.generation`) of its latest report, and the one up to which every report is read. */
  reported: number;
  applied: number;
  /** Fired as `applied` moves or the reads stop. */
  progress: Progress;
  /** The latest walk at the time of a check, while `unwatched`, with when it started. */
  walked: { readonly started: number; readonly done: Promise<FileTree | HardLinkNames>; settled: boolean } | undefined;
  /** The walk the checks that started after `walked` did share, once it ends. */
  nextWalk: Promise<FileTree | HardLinkNames> | undefined;
  /** Why it lies on another computer and its mount's device, while `remote`. */
  remote: { readonly reason: string; readonly device: bigint | undefined } | undefined;
  /** The failures since it was last ready, and while `failed` or `oversized`, when it may be read anew (`Date.now()`). */
  failures: number;
  retryAt: number;
  disposed: boolean;
}

/** Fires `table.progress` and arms the next. */
function advance(table: Table): void {
  const { fire } = table.progress;
  table.progress = progress();
  fire();
}

/** Drops `table`'s reports not read yet, which a walk of the whole folder covers. */
function dropPending(table: Table): void {
  table.pending.clear();
  table.applied = table.reported;
  advance(table);
}

const fold = (name: string): string => (CASELESS ? name.toLowerCase() : name);
const folderKey = (folder: string): string => fold(path.resolve(folder));

/** The first name of `p` below `folder`, both keys or both real paths; undefined where `p` is not strictly below it. */
function firstNameBelow(p: string, folder: string): string | undefined {
  const prefix = folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`;
  return p.startsWith(prefix) ? p.slice(prefix.length).split(path.sep, 1)[0] : undefined;
}

const startsAnyOf = (names: readonly string[], name: string): boolean => names.some((kept) => fold(name).startsWith(kept));

/**
 * Each folder of `folders` by its key, with the names its entries keep (folded where names compare without case, none for every
 * file), but one at or below what another keeps, whose table holds its files.
 */
function tableSpecs(folders: readonly CredentialFolder[]): Map<string, { readonly folder: string; readonly names: readonly string[] | undefined }> {
  const byFolder = new Map<string, { readonly folder: string; names: Set<string> | undefined }>();
  for (const { folder, names } of folders) {
    const key = folderKey(folder);
    const known = byFolder.get(key);
    if (known === undefined) byFolder.set(key, { folder, names: names && new Set(names.map(fold)) });
    else if (known.names !== undefined) known.names = names && new Set([...known.names, ...names.map(fold)]);
  }
  const answered = (key: string): boolean => [...byFolder].some(([other, { names }]) => {
    const first = firstNameBelow(key, other);
    return first !== undefined && (names === undefined || startsAnyOf([...names], first));
  });
  const specs = new Map<string, { readonly folder: string; readonly names: readonly string[] | undefined }>();
  for (const [key, { folder, names }] of byFolder) {
    if (answered(key)) continue;
    const sorted = names && [...names].sort();
    specs.set(sorted === undefined ? key : `${key}\0${sorted.join('\0')}`, { folder, names: sorted });
  }
  return specs;
}

// a process with no procfs, or one a sandbox closes, places by lstat alone, as `readMountInfo` in mount-points.ts reads no table
const UNREAD_TABLE_CODES: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'EPERM']);

/**
 * Places paths, each name read at most once per placer. On Linux the mount table is read first, and each name on the way is read
 * with `lstat` and `readlink` only where the mount holding it is this computer's (`remoteMountAt`); on another computer's mount
 * only with `readRemote`, never walked, so links there that lead back to this computer are followed; a table this process may not
 * read (`UNREAD_TABLE_CODES`, told once through `unread`) places by `lstat` alone. Elsewhere `realpath` and `lstat`. A path whose
 * links loop names nothing.
 */
function placer(mountinfo: () => Promise<string>, unread: (code: string) => void, readRemote: ReadRemoteName): Place {
  const lstats = new Map<string, Promise<BigIntStats | undefined>>();
  const lstatOnce = (p: string): Promise<BigIntStats | undefined> => {
    let read = lstats.get(p);
    if (read === undefined) {
      read = fs.lstat(p, { bigint: true }).catch((err: unknown) => (CLOSED_CODES.has(codeOf(err)) ? undefined : goneAsUndefined(err)));
      lstats.set(p, read);
    }
    return read;
  };
  if (process.platform !== 'linux') {
    return async (folder) => {
      const real = await fs.realpath(folder).catch((err: unknown) => (CLOSED_CODES.has(codeOf(err)) ? undefined : goneAsUndefined(err)));
      const stats = real === undefined ? undefined : await lstatOnce(real);
      return real !== undefined && stats !== undefined ? { real, stats } : MISSING;
    };
  }
  const remoteNames = new Map<string, Promise<RemoteName | Error>>();
  const remoteNameOnce = (p: string): Promise<RemoteName | Error> => {
    let read = remoteNames.get(p);
    if (read === undefined) {
      read = readRemote(p).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
      remoteNames.set(p, read);
    }
    return read;
  };
  let rows: Promise<MountRow[]> | undefined;
  return async (folder) => {
    rows ??= mountinfo().then(mountRows, (err: unknown) => {
      if (!UNREAD_TABLE_CODES.has(codeOf(err))) throw err;
      unread(codeOf(err));
      return [];
    });
    const mounts = await rows;
    const segments = (text: string): string[] => text.split('/').filter((name) => name !== '' && name !== '.');
    const rest = segments(path.resolve(folder));
    let real = '/';
    let hops = 0;
    let through = false;
    const missingAt = (p: string): Placement => (through ? { missing: true, at: p } : MISSING);
    for (let name = rest.shift(); name !== undefined; name = rest.shift()) {
      if (name === '..') {
        real = path.posix.dirname(real);
        continue;
      }
      const next = path.posix.join(real, name);
      const remote = remoteMountAt(next, mounts);
      let text: string | undefined;
      if (remote !== undefined) {
        through = true;
        const read = await remoteNameOnce(next);
        if (read instanceof Error) return { unplaced: `${remote.reason}, ${read.message}` };
        if ('missing' in read || ('link' in read && ++hops > MAX_LINK_HOPS)) return missingAt(path.posix.join(next, ...rest));
        if ('plain' in read) {
          real = next;
          continue;
        }
        text = read.link;
      } else {
        const stats = await lstatOnce(next);
        if (stats === undefined) return missingAt(path.posix.join(next, ...rest));
        if (!stats.isSymbolicLink()) {
          real = next;
          continue;
        }
        if (++hops > MAX_LINK_HOPS) return missingAt(path.posix.join(next, ...rest));
        text = await fs.readlink(next).catch(goneAsUndefined);
        if (text === undefined) return missingAt(path.posix.join(next, ...rest));
      }
      if (text.startsWith('/')) real = '/';
      rest.unshift(...segments(text));
    }
    const remote = remoteMountAt(real, mounts);
    if (remote !== undefined) return { remote: remote.reason, device: remote.device, at: real };
    const stats = await lstatOnce(real);
    if (stats === undefined) return missingAt(real);
    return through ? { real, stats, through: true } : { real, stats };
  };
}

interface CredentialFilesOptions {
  readonly watchers: TreeWatcherFactory;
  readonly log: Log;
  /** This process's mount table (Linux `/proc/self/mountinfo`), which places a folder before anything there is read. */
  readonly mountinfo: () => Promise<string>;
  /** Reads a name on another computer's mount (`remoteNameReader` by default). */
  readonly readRemote?: ReadRemoteName;
  readonly unwatchedReuseMs?: number;
  /** The files and folders a table holds at most (`MAX_TABLE_ENTRIES`). */
  readonly maxEntries?: number;
}

/**
 * A table of the regular files in each credential folder it follows, kept by a tree watch, so a file with another name is matched
 * against them by its device and inode (docs/link-index.md "Credential folders").
 */
export class CredentialFiles {
  private readonly tables = new Map<string, Table>();
  /** The reopen of a folder in flight, by key, which every decision meeting it awaits. */
  private readonly reopens = new Map<string, Promise<void>>();
  private readonly watchers: TreeWatcherFactory;
  private readonly log: Log;
  private readonly mountinfo: () => Promise<string>;
  private readonly readRemote: ReadRemoteName;
  private readonly unwatchedReuseMs: number;
  private readonly maxEntries: number;
  /** Counts every report of every table, so a check waits only for those made before it started. */
  private generation = 0;
  private disposed = false;
  private tableUnreadLogged = false;

  constructor({ watchers, log, mountinfo, readRemote = remoteNameReader(), unwatchedReuseMs = UNWATCHED_REUSE_MS, maxEntries = MAX_TABLE_ENTRIES }: CredentialFilesOptions) {
    this.watchers = watchers;
    this.log = log;
    this.mountinfo = mountinfo;
    this.readRemote = readRemote;
    this.unwatchedReuseMs = unwatchedReuseMs;
    this.maxEntries = maxEntries;
  }

  /** A placement of paths for one decision, which reads names on another computer's mount only through `readRemote` (`placer`). */
  placer(): Place {
    return placer(this.mountinfo, (code) => {
      if (this.tableUnreadLogged) return;
      this.tableUnreadLogged = true;
      this.log(`[link-index] the mount table is unreadable (${code}); credential folders are placed with no mount on another computer`);
    }, this.readRemote);
  }

  /**
   * Keeps a table of each of `folders` and drops the others. A folder missing, failed or dropped for its size past its retry time,
   * or no longer the folder its table read, is read anew; settles once each folder is placed with `place`, never waiting for a walk.
   */
  async follow(folders: readonly CredentialFolder[], place: Place = this.placer()): Promise<void> {
    const wanted = tableSpecs(folders);
    for (const [key, table] of this.tables) {
      if (wanted.has(key)) continue;
      this.close(table);
      this.tables.delete(key);
    }
    await Promise.all([...wanted].map(async ([key, spec]) => {
      const reopening = this.reopens.get(key);
      if (reopening !== undefined) return reopening;
      const table = this.tables.get(key);
      if (table?.state === 'failed' || table?.state === 'oversized') return Date.now() >= table.retryAt ? this.reopen(key, spec, table, place) : undefined;
      if (table === undefined || table.state === 'missing' || !(await this.inPlace(table, place))) return this.reopen(key, spec, table, place);
      return table.opening;
    }));
  }

  /**
   * The reads of a check that started at `since`: the names in the tables of a regular file's device, inode and birth time, or the
   * table on its device that is being read; a table no watch keeps is walked once for the checks that start within
   * `UNWATCHED_REUSE_MS` of the walk.
   */
  reads(since: number = performance.now()): HardLinkReads {
    return {
      names: (p) => {
        // eslint-disable-next-line damocles/no-sync -- a caller with no settle reads a file's names on its own thread
        const stats = lstatSync(p, { bigint: true, throwIfNoEntry: false });
        if (stats?.isFile() !== true) return NO_NAMES;
        const names: string[] = [];
        for (const table of this.onDevice(stats)) {
          const unlisted = this.unlisted(table);
          if (unlisted !== undefined) return unlisted;
          // this thread cannot wait for the changes reported but not read yet
          if (table.state !== 'ready' || table.pending.size > 0 || table.applying !== undefined) return { indexing: table.entry };
          names.push(...table.files.namesOf(stats));
        }
        return { names };
      },
      namesLater: async (p) => {
        const asked = this.generation;
        const stats = await fs.lstat(p, { bigint: true }).catch(goneAsUndefined);
        if (stats?.isFile() !== true) return NO_NAMES;
        const names: string[] = [];
        for (const table of this.onDevice(stats)) {
          const tree = await this.current(table, since, asked);
          if (!(tree instanceof FileTree)) return tree;
          names.push(...tree.namesOf(stats));
        }
        return { names };
      },
    };
  }

  /** Closes every watch; a check after it walks each folder it needs at its time. */
  dispose(): void {
    this.disposed = true;
    for (const table of this.tables.values()) this.close(table);
    this.tables.clear();
  }

  /**
   * The tables whose folder, or a file in it, lies on `stats`' device, one being opened again by the devices its last table knew. A
   * filtered folder on another computer is none: the check compares its entries by their own identity (`ControlIndex`).
   */
  private onDevice(stats: { readonly dev: bigint }): Table[] {
    return [...this.tables.values()].filter((table) => {
      if (table.state === 'missing') return false;
      if (table.state === 'remote') return table.names === undefined && (table.remote?.device === undefined || table.devices.has(stats.dev));
      return table.devices.has(stats.dev);
    });
  }

  /** Why `table` holds no list of its files that a check could take or wait for: undecided, or a throw where its files could not be read. */
  private unlisted(table: Table): HardLinkNames | undefined {
    if (table.state === 'failed') throw new Error(`the files of ${table.folder} could not be read`);
    if (table.state === 'remote' || table.state === 'oversized') return { undecided: table.entry, cause: table.state };
    return undefined;
  }

  /**
   * `table`'s files holding every change reported before generation `asked`; `indexing` while it is being read, `undecided` where
   * they are not listed. Rejects where they cannot be read.
   */
  private async current(table: Table, since: number, asked: number): Promise<FileTree | HardLinkNames> {
    for (;;) {
      const unlisted = this.unlisted(table);
      if (unlisted !== undefined) return unlisted;
      if (table.state === 'unwatched') return this.walkedSince(table, since);
      if (table.state !== 'ready') return { indexing: table.entry };
      if (table.applied >= Math.min(asked, table.reported)) return table.files;
      const moved = table.progress.wait;
      this.applyPending(table);
      await moved;
    }
  }

  /**
   * A walk of `table`'s folder that started no earlier than `unwatchedReuseMs` before `since`. One walk of a table runs at a time:
   * the checks that started too late for the one running share the walk after it.
   */
  private walkedSince(table: Table, since: number): Promise<FileTree | HardLinkNames> {
    const last = table.walked;
    if (last !== undefined && last.started >= since - this.unwatchedReuseMs) return last.done;
    if (last === undefined || last.settled) return this.walkNow(table);
    // the running walk's failure is its own checks'; the next waits only for its end
    table.nextWalk ??= last.done.then(() => undefined, () => undefined).then(() => {
      table.nextWalk = undefined;
      return this.walkNow(table);
    });
    return table.nextWalk;
  }

  /** Walks `table`'s folder at the time of a check, past its entries' budget dropping the table for its size, which leaves it undecided. */
  private walkNow(table: Table): Promise<FileTree | HardLinkNames> {
    const devices = new Set([table.root!.dev]);
    const tree = new FileTree(devices, table.devices);
    const listed = listRegularFiles(tree, table.real!, { holds: table.holds, budget: { left: this.maxEntries } }).then((): FileTree | HardLinkNames => {
      table.devices = devices;
      return tree;
    }, (err: unknown) => {
      if (!(err instanceof TableTooLarge)) throw err;
      this.oversize(table);
      return { undecided: table.entry, cause: 'oversized' as const };
    });
    const walk = { started: performance.now(), done: listed, settled: false };
    const settle = (): void => {
      walk.settled = true;
    };
    void listed.then(settle, settle);
    table.walked = walk;
    return listed;
  }

  /** Whether `table`'s folder is still placed where it was, as the folder it read, which no watch reports replaced or renamed everywhere. */
  private async inPlace(table: Table, place: Place): Promise<boolean> {
    await table.opening;
    if (table.state === 'opening') return true;
    const placed = await place(table.folder);
    if ('remote' in placed) return table.remote?.reason === placed.remote && table.remote.device === placed.device;
    if ('unplaced' in placed) return table.remote?.reason === placed.unplaced && table.remote.device === undefined;
    return 'real' in placed && placed.real === table.real && isSameFolder(table.root, placed.stats);
  }

  /** Opens `spec`'s folder anew in place of `previous`, once for every decision that meets it meanwhile. */
  private reopen(key: string, { folder, names }: { readonly folder: string; readonly names: readonly string[] | undefined }, previous: Table | undefined, place: Place): Promise<void> {
    const running = this.reopens.get(key);
    if (running !== undefined) return running;
    const now = this.tables.get(key);
    // another decision opened it since this one read its table
    if (now !== previous && now !== undefined) return now.opening;
    if (previous !== undefined) {
      if (previous.state !== 'missing') this.log(`[link-index] reading the files of ${folder} anew`);
      this.close(previous);
    }
    const table: Table = {
      folder, entry: names === undefined ? folder : path.join(folder, names[0]!), holds: undefined, names,
      state: 'opening', opening: Promise.resolve(), real: undefined, root: undefined, devices: new Set(previous?.devices ?? []), watch: undefined, polled: false,
      files: new FileTree(new Set()), build: undefined, buildAgain: false, pending: new Map(), applying: undefined, reported: 0, applied: 0, progress: progress(),
      walked: undefined, nextWalk: undefined, remote: undefined, failures: previous?.state === 'failed' ? previous.failures : 0, retryAt: 0, disposed: false,
    };
    table.opening = this.open(table, place);
    this.tables.set(key, table);
    const opened = table.opening.finally(() => this.reopens.delete(key));
    this.reopens.set(key, opened);
    return opened;
  }

  /** Places `table`'s folder and opens its watch, whose readiness starts its first walk; a folder on another computer gets neither. */
  private async open(table: Table, place: Place): Promise<void> {
    try {
      const placed = await place(table.folder);
      if (table.disposed) return;
      if ('missing' in placed || ('stats' in placed && !placed.stats.isDirectory())) {
        table.state = 'missing';
        return;
      }
      // a folder whose place could not be read may lie on any device
      if ('unplaced' in placed) {
        this.log(`[link-index] the files of ${table.folder} are not listed: where it lies could not be read (${placed.unplaced})`);
        table.devices = new Set();
        table.remote = { reason: placed.unplaced, device: undefined };
        table.state = 'remote';
        return;
      }
      if ('remote' in placed) {
        this.log(`[link-index] the files of ${table.folder} are not listed: it lies ${placed.remote}`);
        table.devices = new Set(placed.device === undefined ? [] : [placed.device]);
        table.remote = { reason: placed.remote, device: placed.device };
        table.state = 'remote';
        return;
      }
      const { real, stats } = placed;
      table.real = real;
      table.root = folderIdentity(stats);
      table.devices.add(stats.dev);
      table.files = new FileTree(table.devices);
      const names = table.names;
      if (names !== undefined) table.holds = (p) => startsAnyOf(names, firstNameBelow(p, real) ?? '');
      if (this.disposed) {
        table.state = 'unwatched';
        return;
      }
      table.state = 'building';
      table.watch = this.watchers.watchTree(real, {
        changed: (fsPath, structural) => this.changed(table, fsPath, structural),
        rescan: () => void this.rebuild(table),
        unwatched: () => this.unwatched(table),
        unwatchable: () => this.unwatchable(table),
      }, 'credentials', names !== undefined);
      if (table.state === 'building') void this.rebuild(table);
    } catch (err) {
      if (table.disposed) return;
      this.log(`[link-index] the files of ${table.folder} cannot be read: ${messageOf(err)}`);
      this.fail(table);
    }
  }

  /** Marks `table` failed until its retry time, which doubles with each failure since it was last ready. */
  private fail(table: Table): void {
    table.state = 'failed';
    table.retryAt = Date.now() + Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** table.failures);
    table.failures++;
  }

  /** Drops `table`'s files and watch, it holding more than a table keeps, until its retry time. */
  private oversize(table: Table): void {
    if (table.disposed || table.state === 'oversized') return;
    this.log(`[link-index] the files of ${table.folder} are not listed: it holds more than ${this.maxEntries} files and folders`);
    table.watch?.dispose();
    table.watch = undefined;
    table.files = new FileTree(table.devices);
    table.state = 'oversized';
    table.retryAt = Date.now() + OVERSIZED_RETRY_MS;
    dropPending(table);
  }

  private close(table: Table): void {
    table.disposed = true;
    table.watch?.dispose();
    table.watch = undefined;
    dropPending(table);
  }

  /** Walks `table`'s folder whole once its watch is ready, or has the running walk walk again; the table answers nothing meanwhile. */
  private rebuild(table: Table): Promise<void> {
    dropPending(table);
    if (table.disposed || table.polled) return Promise.resolve();
    if (table.build !== undefined) {
      table.buildAgain = true;
      return table.build;
    }
    table.state = 'building';
    const build = (table.watch?.ready ?? Promise.resolve()).then(() => this.walk(table)).finally(() => {
      table.build = undefined;
    });
    table.build = build;
    return build;
  }

  private async walk(table: Table): Promise<void> {
    let tree: FileTree;
    let devices: Set<bigint>;
    do {
      table.buildAgain = false;
      devices = new Set([table.root!.dev]);
      tree = new FileTree(devices, table.devices);
      try {
        await listRegularFiles(tree, table.real!, { enter: table.watch?.enter, stop: () => table.disposed || table.buildAgain || table.state !== 'building', holds: table.holds, budget: { left: this.maxEntries } });
      } catch (err) {
        if (table.disposed || table.state !== 'building') return;
        if (table.buildAgain) continue;
        if (err instanceof TableTooLarge) {
          this.oversize(table);
          return;
        }
        this.log(`[link-index] reading the files of ${table.folder} failed: ${messageOf(err)}`);
        this.fail(table);
        return;
      }
      if (table.disposed || table.state !== 'building') return;
    } while (table.buildAgain);
    if (!tree.isFolder(table.real!)) {
      this.close(table);
      table.state = 'missing';
      return;
    }
    table.files = tree;
    table.devices = devices;
    table.state = 'ready';
    table.failures = 0;
    this.applyPending(table);
  }

  private changed(table: Table, fsPath: string, structural: boolean): void {
    if (table.disposed || table.polled || (table.state !== 'building' && table.state !== 'ready') || table.holds?.(fsPath) === false) return;
    table.pending.set(fsPath, structural || table.pending.get(fsPath) === true);
    table.reported = ++this.generation;
    if (table.state === 'ready') this.applyPending(table);
  }

  private unwatched(table: Table): void {
    if (table.disposed || table.polled) return;
    table.state = 'unwatched';
    table.files = new FileTree(table.devices);
    dropPending(table);
  }

  /** `table`'s watch cannot see every change below it, for good: from now on a check walks it. */
  private unwatchable(table: Table): void {
    if (table.disposed) return;
    this.log(`[link-index] the files of ${table.folder} are read at the time of a check`);
    table.watch?.dispose();
    table.watch = undefined;
    this.unwatched(table);
    table.polled = true;
  }

  /**
   * Reads each reported path, in batches, while the table stays ready, `applied` moving past each batch's reports; a failed read
   * walks the folder again, and one past the table's budget drops it.
   */
  private applyPending(table: Table): void {
    if (table.applying !== undefined || table.pending.size === 0) return;
    const run = async (): Promise<void> => {
      while (table.state === 'ready' && !table.disposed && table.pending.size > 0) {
        const upTo = table.reported;
        const batch = [...table.pending].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        table.pending.clear();
        // a folder walked whole covers the paths reported below it
        const walked: string[] = [];
        for (const [fsPath, structural] of batch) {
          if (walked.some((folder) => fsPath.startsWith(`${folder}${path.sep}`))) continue;
          if (await this.read(table, fsPath, structural)) walked.push(fsPath);
        }
        table.applied = upTo;
        advance(table);
      }
    };
    table.applying = run().catch((err: unknown) => {
      if (err instanceof TableTooLarge) {
        this.oversize(table);
        return;
      }
      this.log(`[link-index] reading a change in ${table.folder} failed: ${messageOf(err)}`);
      if (table.state === 'ready') void this.rebuild(table);
    }).finally(() => {
      table.applying = undefined;
      advance(table);
    });
  }

  /** Brings `table`'s files in line with `fsPath` as it is now; true when it walked the folder there. */
  private async read(table: Table, fsPath: string, structural: boolean): Promise<boolean> {
    const stats = await fs.lstat(fsPath, { bigint: true }).catch(goneAsUndefined);
    const files = table.files;
    if (stats?.isFile() === true) {
      files.file(fsPath, stats);
      return false;
    }
    if (stats?.isDirectory() !== true) {
      files.remove(fsPath);
      return false;
    }
    // a folder closed to this user is listed again at any change reported there, which opening it is
    if (!structural && files.isFolder(fsPath) && !files.isClosed(fsPath)) return false;
    files.remove(fsPath);
    await listRegularFiles(files, fsPath, { enter: table.watch?.enter, stop: () => table.disposed || table.state !== 'ready', holds: table.holds, budget: { left: this.maxEntries - files.size } });
    return true;
  }
}
