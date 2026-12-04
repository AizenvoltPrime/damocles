// The links below each open project and chat folder and the folders their links lead into, for the control-file check of walkers that follow links (docs/link-index.md).
import type { BigIntStats, Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Disposable } from '../../platform/disposable';
import type { TreeWatch, TreeWatcherFactory } from '../../platform/tree-watcher';
import type { WorkspaceFolders } from '../../platform/workspace-folders';
import { mappedDrivePathLater } from '../mapped-drives';
import { mountRows, windowsDriveMount, type MountRow } from '../mountinfo';

/** A symbolic link, junction or other name-surrogate reparse point, as found below a folder. */
export interface IndexedLink {
  readonly path: string;
  /** What the link names, resolved against its folder as text; undefined when it could not be read. */
  readonly target: string | undefined;
  /** Its text climbs (`..`) after a name, which the system climbs from where that name leads when it is a link, so `target` may not be where the link leads. */
  readonly climbs: boolean;
}

/** The links below a folder could not all be read, so no check can tell where a walker that follows them goes. */
export class LinksUnknown extends Error {}

type Log = (line: string) => void;

// The folders walked at the time of one check, outside every indexed root, stop at this many entries and decide nothing.
export const MAX_WALKED_ENTRIES = 200_000;
// A kept folder's walk stops at this many entries and the folder is not kept, so a link to a whole drive holds no check for long.
export const MAX_KEPT_ENTRIES = 1_000_000;
// Listings and link reads in flight at once across every walk of the process: half of libuv's default pool of four, so the checks' own reads still get threads.
const WALK_CONCURRENCY = 2;
// A walk gives the event loop a turn after this many entries of one listing.
const ENTRIES_PER_TURN = 1024;
// A folder this user may not open holds nothing a walker of this user reads; a removed one holds nothing.
const CLOSED_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);
// Folders kept for the links that lead into them or the checks that name them, at most; past it a check walks such a folder at its time.
export const MAX_KEPT_FOLDERS = 256;
// A kept folder no link leads into any more is dropped this long after the change that removed the link.
const SWEEP_DELAY_MS = 10_000;
// A folder kept for the checks that name it is dropped once none has read it for this long.
export const NAMED_IDLE_MS = 300_000;
// A folder modified this close before its listing may change again within its time stamp's precision, so its validation lists it again.
const RACY_MS = 2_000;
// Linux file systems served from outside this system, whose changes made there inotify never sees.
export const NETWORK_FS: RegExp = /^(?:nfs4?|cifs|smb3?|smbfs|ncpfs|afs|ceph|glusterfs|9p|virtiofs|davfs|fuse\.(?:sshfs|rclone|s3fs|davfs|glusterfs))$/;

const CASELESS = process.platform === 'win32' || process.platform === 'darwin';

/**
 * An absolute path with `/` for every separator, no trailing separator but a root's and a drive letter in upper case, its other
 * case kept: names differing only in case may be two folders (a case-sensitive NTFS folder or APFS volume).
 */
export function linkKey(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/');
  const slashed = process.platform === 'win32' ? resolved.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : resolved;
  return slashed.endsWith('/') && !/^(?:[A-Za-z]:)?\/$/.test(slashed) ? slashed.slice(0, -1) : slashed;
}

const prefixOf = (key: string): string => (key.endsWith('/') ? key : `${key}/`);
const atOrBelow = (key: string, folder: string): boolean => key === folder || key.startsWith(prefixOf(folder));

/** The key of the folder holding `key`; undefined for a root. */
export function parentKey(key: string): string | undefined {
  const at = key.lastIndexOf('/');
  if (at < 0 || at === key.length - 1) return undefined;
  const parent = key.slice(0, at);
  return parent === '' ? '/' : /^[a-z]:$/i.test(parent) ? `${parent}/` : parent;
}

/** Whether link text climbs (`..`) after a name: the system climbs from where that name leads, which the text alone does not tell. */
export function climbsPastName(text: string, platform: NodeJS.Platform = process.platform): boolean {
  // Windows applies a link's `..` to its text before following anything (measured on Windows 11)
  if (platform === 'win32') return false;
  let named = false;
  for (const segment of text.split('/')) {
    if (segment === '..') {
      if (named) return true;
    } else if (segment !== '' && segment !== '.') {
      named = true;
    }
  }
  return false;
}

/** Why `real` lies on another computer, as a share, a mapped or substituted drive, or a Linux network mount; undefined when local. */
export async function remoteReason(real: string): Promise<string | undefined> {
  if (process.platform === 'win32') {
    if (/^[\\/]{2}/.test(real)) return 'a network path';
    if (!/^[A-Za-z]:/.test(real)) return 'not on a drive';
    return (await mappedDrivePathLater(real.slice(0, 3))) === null ? undefined : 'on a mapped drive';
  }
  if (process.platform !== 'linux') return undefined;
  const held = holdingMount(real, await fs.readFile('/proc/self/mountinfo', 'utf8'));
  return held !== undefined && NETWORK_FS.test(held.type) ? `on a ${held.type} mount` : undefined;
}

/** The deepest mount holding Linux path `real`; a later row over the same mount point hides the earlier one. */
function holdingMount(real: string, mountinfo: string): MountRow | undefined {
  let held: MountRow | undefined;
  for (const row of mountRows(mountinfo)) {
    const holds = row.mountPoint === '/' || real === row.mountPoint || real.startsWith(`${row.mountPoint}/`);
    if (holds && (held === undefined || row.mountPoint.length >= held.mountPoint.length)) held = row;
  }
  return held;
}

/** Whether names below `real` compare without case: this platform's, or on Linux a Windows drive WSL mounts, which finds a name in any case and keeps the spelling asked. */
async function foldsCase(real: string, mountinfo: () => Promise<string>): Promise<boolean> {
  if (CASELESS) return true;
  const held = holdingMount(real, await mountinfo().catch(() => ''));
  return held !== undefined && windowsDriveMount(held) !== undefined;
}

const readMountinfo = (): Promise<string> => (process.platform === 'linux' ? fs.readFile('/proc/self/mountinfo', 'utf8') : Promise.resolve(''));

const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException | undefined)?.code ?? '';
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `full` as a link, as a folder to walk (a reparse point that names nothing, such as a cloud placeholder), or neither. */
async function readEntry(full: string): Promise<IndexedLink | 'folder' | undefined> {
  try {
    const text = await fs.readlink(full);
    return { path: full, target: path.resolve(path.dirname(full), text), climbs: climbsPastName(text) };
  } catch {
    const stats = await fs.lstat(full).catch(() => undefined);
    if (stats === undefined) return undefined;
    if (stats.isSymbolicLink()) return { path: full, target: undefined, climbs: false };
    return stats.isDirectory() ? 'folder' : undefined;
  }
}

// Windows retargets a junction or symbolic link in place (FSCTL_SET_REPARSE_POINT) with no watch event and no change to its
// folder (measured), so an index's links are read again at each use there; elsewhere a link changes only by a new one, which is reported.
export const RETARGETS_IN_PLACE: boolean = process.platform === 'win32';

// Links one answer reads again at once: enough to keep libuv's four threads busy, few enough that another read queues behind few (docs/perf.md).
const REREAD_CONCURRENCY = 8;

/** One decision's reads of links, by path, so a link below several folders it asks about is read once. */
export type LinkRereads = Map<string, Promise<IndexedLink | undefined>>;

/**
 * `links` as each reads now where a link may have been retargeted unreported (`always`: wherever they lie), each read once in
 * `rereads`; one gone since is left out.
 */
async function reread(links: readonly IndexedLink[], always = false, rereads: LinkRereads = new Map()): Promise<readonly IndexedLink[]> {
  if ((!RETARGETS_IN_PLACE && !always) || links.length === 0) return links;
  const now: Array<IndexedLink | undefined> = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let at = next++; at < links.length; at = next++) {
      const { path: p } = links[at]!;
      let read = rereads.get(p);
      if (read === undefined) {
        read = readEntry(p).then((entry) => (entry === 'folder' ? { path: p, target: undefined, climbs: false } : entry));
        rereads.set(p, read);
      }
      now[at] = await read;
    }
  };
  await Promise.all(Array.from({ length: Math.min(REREAD_CONCURRENCY, links.length) }, worker));
  return now.filter((link): link is IndexedLink => link !== undefined);
}

/** `links` as each reads now, each read once in `rereads`; one gone since is left out. */
export const readLinksAgain = (links: readonly IndexedLink[], rereads: LinkRereads): Promise<readonly IndexedLink[]> => reread(links, true, rereads);

/** Whether `fsPath`'s last name is spelled as its folder lists it: where names compare without case, a path reported before a rename in case only names the entry under its new name too. */
async function spelledAsListed(fsPath: string, listings: Map<string, Promise<ReadonlySet<string> | undefined>>): Promise<boolean> {
  if (!CASELESS) return true;
  const folder = path.dirname(fsPath);
  // one listing serves a batch: a rename after it is reported again, into the next batch
  let listing = listings.get(folder);
  if (listing === undefined) {
    listing = fs.readdir(folder).then((names) => new Set(names), () => undefined);
    listings.set(folder, listing);
  }
  const names = await listing;
  return names === undefined || names.has(path.basename(fsPath));
}

/** A folder's or link's identity and change times, which change with every entry made, removed or renamed in a folder. */
interface Stamp {
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly folder: boolean;
}

/** `p`'s stamp, not following a link; undefined where it is gone or closed to this user. */
async function stampOf(p: string): Promise<Stamp | undefined> {
  const stats = await fs.lstat(p, { bigint: true }).catch((err: unknown) => {
    if (CLOSED_CODES.has(codeOf(err))) return undefined;
    throw err;
  });
  return stats === undefined ? undefined : { ino: stats.ino, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs, folder: stats.isDirectory() };
}

/**
 * A folder's device, inode (on Windows the file ID) and birth time. ext4 gives a folder made where one was removed the freed
 * inode again, so only the birth time tells the two apart there.
 */
interface FolderIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}

const isFolder = (identity: FolderIdentity | undefined, stats: BigIntStats): boolean =>
  identity !== undefined && stats.dev === identity.dev && stats.ino === identity.ino && stats.birthtimeNs === identity.birthtimeNs;

const sameStamp = (a: Stamp, b: Stamp | undefined): boolean => b !== undefined && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.folder === b.folder;

// Slots a background index (another computer's folders, `LinkIndexOptions.background`) holds at most, so this computer's checks keep one.
const BACKGROUND_SLOTS = 1;
let freeSlots = WALK_CONCURRENCY;
let backgroundBusy = 0;
const slotWaiters: Array<() => void> = [];
const backgroundWaiters: Array<() => void> = [];

/** Hands free slots to the waiting reads, this computer's first. */
function grantSlots(): void {
  while (freeSlots > 0) {
    const next = slotWaiters.shift();
    if (next !== undefined) {
      freeSlots--;
      next();
      continue;
    }
    if (backgroundBusy >= BACKGROUND_SLOTS) return;
    const background = backgroundWaiters.shift();
    if (background === undefined) return;
    freeSlots--;
    backgroundBusy++;
    background();
  }
}

/** Runs `read` in one of the process's WALK_CONCURRENCY slots, first come first served, a `background` read only once no other waits. */
async function inSlot<T>(read: () => Promise<T>, background = false): Promise<T> {
  await new Promise<void>((resolve) => {
    (background ? backgroundWaiters : slotWaiters).push(resolve);
    grantSlots();
  });
  try {
    return await read();
  } finally {
    freeSlots++;
    if (background) backgroundBusy--;
    grantSlots();
  }
}

interface Stamped {
  readonly path: string;
  readonly stamp: Stamp;
  readonly listedAt: number;
}

/** A polled folder's stamps by exact key, each folder's with when it was listed, and by the folder that holds them. */
class Stamps {
  private readonly entries = new Map<string, Stamped>();
  private readonly children = new Map<string, Set<string>>();

  get size(): number {
    return this.entries.size;
  }

  get(key: string): Stamped | undefined {
    return this.entries.get(key);
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  values(): IterableIterator<Stamped> {
    return this.entries.values();
  }

  set(key: string, stamped: Stamped): void {
    this.entries.set(key, stamped);
    const parent = parentKey(key);
    if (parent === undefined) return;
    const siblings = this.children.get(parent);
    if (siblings === undefined) this.children.set(parent, new Set([key]));
    else siblings.add(key);
  }

  /** The stamped entries directly in the folder at `key`. */
  childrenOf(key: string): readonly string[] {
    return [...this.children.get(key) ?? []];
  }

  /** Forgets the stamp at `key` and every stamp below it. */
  deleteBelow(key: string): void {
    const parent = parentKey(key);
    if (parent !== undefined) this.children.get(parent)?.delete(key);
    const waiting = [key];
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      this.entries.delete(next);
      const below = this.children.get(next);
      if (below === undefined) continue;
      this.children.delete(next);
      waiting.push(...below);
    }
  }
}

interface WalkOptions {
  /** Entries left before the walk stops undecided. */
  readonly budget?: { left: number } | undefined;
  /** The links below a folder an index already holds, which the walk takes instead of entering it. */
  readonly known?: ((folder: string) => readonly IndexedLink[] | undefined) | undefined;
  /** Lists `root` alone, for a reader or lister that goes no deeper. */
  readonly shallow?: boolean;
  /** Called before each folder is listed (`TreeWatch.enter`). */
  readonly entering?: ((folder: string) => void) | undefined;
  /** Ends the walk early, its result incomplete, once it answers true. */
  readonly stop?: () => boolean;
  /** Takes each folder's and link's stamp before reading it, for a folder validated at each use. */
  readonly stamps?: Stamps | undefined;
  /** Called with each folder closed to this user, which may open later. */
  readonly closed?: ((folder: string) => void) | undefined;
  /** Its listings wait for every other walk's (`inSlot`). */
  readonly background?: boolean;
}

/** Every link below `root`, none entered, each handed to `found`; rejects when a folder cannot be listed for a reason other than `CLOSED_CODES`. */
async function walkLinks(root: string, found: (link: IndexedLink) => void, { budget, known, shallow, entering, stop, stamps, closed, background = false }: WalkOptions = {}): Promise<void> {
  const stats = await fs.stat(root).catch((err: unknown) => {
    if (CLOSED_CODES.has(codeOf(err)) || codeOf(err) === 'ELOOP') return undefined;
    throw err;
  });
  if (stats?.isDirectory() !== true) return;
  // depth first, from one stack of names, so a wide tree keeps few folders waiting and no listing past the ones being read
  const waiting = [root];
  const visit = async (folder: string): Promise<void> => {
    entering?.(folder);
    const stamp = stamps === undefined ? undefined : await stampOf(folder);
    if (stamps !== undefined && stamp === undefined) return;
    const listedAt = Date.now();
    let entries: Dirent[];
    try {
      entries = await fs.readdir(folder, { withFileTypes: true });
    } catch (err) {
      if (!CLOSED_CODES.has(codeOf(err))) throw err;
      if (codeOf(err) === 'EACCES' || codeOf(err) === 'EPERM') closed?.(folder);
      return;
    }
    if (stamp !== undefined) stamps!.set(linkKey(folder), { path: folder, stamp, listedAt });
    for (const [k, entry] of entries.entries()) {
      if (stop?.() === true) return;
      if (budget !== undefined && --budget.left < 0) throw new LinksUnknown(`more entries lie below ${root} than a walk reads`);
      if (k > 0 && k % ENTRIES_PER_TURN === 0) await new Promise((resolve) => setImmediate(resolve));
      const full = path.join(folder, entry.name);
      // Windows marks every reparse point a link here, a junction included
      if (entry.isSymbolicLink()) {
        // stamped before it is read, so a link replaced meanwhile fails its next validation
        const linkStamp = stamps === undefined ? undefined : await stampOf(full);
        const read = await readEntry(full);
        if (read === 'folder') {
          if (shallow !== true) waiting.push(full);
        } else if (read !== undefined) {
          if (linkStamp !== undefined) stamps!.set(linkKey(full), { path: full, stamp: linkStamp, listedAt });
          found(read);
        }
      } else if (entry.isDirectory() && shallow !== true) {
        const held = known?.(full);
        if (held === undefined) waiting.push(full);
        else held.forEach(found);
      }
    }
  };
  let listing = 0;
  let failure: { readonly error: unknown } | undefined;
  const sleeping: Array<() => void> = [];
  const wakeAll = (): void => {
    for (const wake of sleeping.splice(0)) wake();
  };
  const worker = async (): Promise<void> => {
    while (failure === undefined && stop?.() !== true) {
      const folder = waiting.pop();
      if (folder === undefined) {
        if (listing === 0) break;
        await new Promise<void>((resolve) => sleeping.push(resolve));
        continue;
      }
      listing++;
      try {
        await inSlot(() => visit(folder), background);
      } catch (error) {
        failure ??= { error };
      } finally {
        listing--;
        wakeAll();
      }
    }
    wakeAll();
  };
  await Promise.all(Array.from({ length: WALK_CONCURRENCY }, worker));
  if (failure !== undefined) throw failure.error;
}

type SortedKey = readonly [folded: string, exact: string];

const compareKeys = (a: SortedKey, b: SortedKey): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

const lowerCase = (key: string): string => key.toLowerCase();
const asIs = (key: string): string => key;

/**
 * Links by their exact key, sorted by the key the file system compares (`caseless`: without case), so a lookup by folder
 * matches as it does and two names differing only in case both stay.
 */
class LinkSet {
  private readonly links = new Map<string, IndexedLink>();
  private sorted: SortedKey[] = [];
  private readonly fold: (key: string) => string;

  constructor(caseless: boolean = CASELESS) {
    this.fold = caseless ? lowerCase : asIs;
  }

  static of(links: readonly IndexedLink[], caseless: boolean = CASELESS): LinkSet {
    const set = new LinkSet(caseless);
    for (const link of links) set.links.set(linkKey(link.path), link);
    set.sorted = [...set.links.keys()].map((exact): SortedKey => [set.fold(exact), exact]).sort(compareKeys);
    return set;
  }

  private lowerBound(key: SortedKey): number {
    let low = 0;
    let high = this.sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareKeys(this.sorted[middle]!, key) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  set(link: IndexedLink): void {
    const exact = linkKey(link.path);
    if (!this.links.has(exact)) this.sorted.splice(this.lowerBound([this.fold(exact), exact]), 0, [this.fold(exact), exact]);
    this.links.set(exact, link);
  }

  /** Removes the link at exact key `exact`. */
  delete(exact: string): void {
    if (this.links.delete(exact)) this.sorted.splice(this.lowerBound([this.fold(exact), exact]), 1);
  }

  /** Removes the link at exact key `exact` unless `strictly`, and every link below it, by its exact spelling. */
  removeBelow(exact: string, strictly: boolean): void {
    if (!strictly) this.delete(exact);
    const prefix = prefixOf(exact);
    const folded = this.fold(prefix);
    const from = this.lowerBound([folded, '']);
    const others: SortedKey[] = [];
    let to = from;
    for (; to < this.sorted.length && this.sorted[to]![0].startsWith(folded); to++) {
      const entry = this.sorted[to]!;
      if (entry[1].startsWith(prefix)) this.links.delete(entry[1]);
      else others.push(entry);
    }
    if (to > from) this.sorted.splice(from, to - from, ...others);
  }

  /** The link at exact key `exact`. */
  at(exact: string): IndexedLink | undefined {
    return this.links.get(exact);
  }

  values(): IterableIterator<IndexedLink> {
    return this.links.values();
  }

  /** The links below the folder whose `linkKey` is `key`, compared as the set compares; `shallow`: only those directly in it. */
  below(key: string, shallow = false): IndexedLink[] {
    const folded = this.fold(key);
    const prefix = prefixOf(folded);
    const found: IndexedLink[] = [];
    for (let k = this.lowerBound([prefix, '']); k < this.sorted.length && this.sorted[k]![0].startsWith(prefix); k++) {
      if (!shallow || parentKey(this.sorted[k]![0]) === folded) found.push(this.links.get(this.sorted[k]![1])!);
    }
    return found;
  }

  get size(): number {
    return this.links.size;
  }
}

/** `missing`: a tracked folder whose real path could not be read, tried again by the next check it may hold; `refused`: a folder the index may not keep. */
type RootState = 'scanning' | 'ready' | 'failed' | 'unwatched' | 'refused' | 'missing';

/** A polled folder's walk or validation: when it started, and the folder (`linkKey`) whose stamps it read, with those of the folders on the way to it. */
interface Validation {
  readonly started: number;
  readonly scope: string;
  readonly done: Promise<void>;
}

// The validations of a polled folder a later use may take, as one decision's lookups of several folders.
const RECENT_VALIDATIONS = 16;

/** Whether `root` may answer for the folders in it, after a walk if it needs one. */
const answers = (root: Root): boolean => root.state === 'scanning' || root.state === 'ready' || root.state === 'failed';

/** Whether `root`'s links hold every change reported so far, with no validation or answer to wait for. */
const isCurrent = (root: Root): boolean => !root.polled && !root.relayed && root.state === 'ready' && root.pending.size === 0 && root.applying === undefined;

interface Root {
  /** The folder as tracked, or as the link or check that keeps it names it. */
  readonly folder: string;
  /** Tracks held (open projects, chat folders). */
  refs: number;
  /** Its names compare without case: this platform's, or a Windows drive WSL mounts (`foldsCase`). */
  caseless: boolean;
  /** Entries its walk reads before it is refused, where its track set them. */
  readonly entries: number | undefined;
  /** Links it may hold before it is refused, where its track set them. */
  readonly maxLinks: number | undefined;
  /** Entries its last full walk read. */
  walked: number | undefined;
  /** Why the index refused it, while `refused`, and the bound it passed, if that was why. */
  refusal: string | undefined;
  refusedBound: 'entries' | 'links' | undefined;
  /** Indexed for the links in other indexed folders that lead into it (`link`) or for the checks that read it (`named`), while they do (`sweep`). */
  readonly kept: false | 'link' | 'named';
  /** When a check last read its links. */
  usedAt: number;
  /** A root holding this one, whose walk takes this one's links instead of entering it; this one is dropped once that walk is done. */
  into: Root | undefined;
  /** What the links name outside this root, by key; rebuilt after its links change. */
  outward: ReadonlyMap<string, string> | undefined;
  /** Settles once `real` and `key` are known, or the folder is known not indexed. */
  resolved: Promise<void>;
  real?: string;
  key?: string | undefined;
  /** The identity of the folder watched (`FolderIdentity`), which a watch does not see deleted, replaced or renamed everywhere. */
  identity?: FolderIdentity;
  /** When a check last found the folder watched still at `real` (`performance.now()`). */
  checkedAt: number;
  /** Folders below it closed to this user when walked, by exact key, walked again once a change is reported there or, polled, at each validation. */
  unreadable: Map<string, string>;
  watch?: TreeWatch | undefined;
  state: RootState;
  links: LinkSet;
  /** The full walk running while `scanning`. */
  scan: Promise<void> | undefined;
  /** A rescan was asked for while a walk ran, which may have passed what changed. */
  scanAgain: boolean;
  /** Reported paths not read yet, by exact key, each with whether any report of it was structural. */
  readonly pending: Map<string, { readonly fsPath: string; readonly structural: boolean }>;
  applying: Promise<void> | undefined;
  disposed: boolean;
  /** No watch sees every change below it, so each use first validates its links by the stamps its walk took (`validate`). */
  polled: boolean;
  stamps: Stamps;
  /** A polled folder's latest walk and validations, newest last, at most RECENT_VALIDATIONS. */
  validations: Validation[];
  /** The other process that may answer where its links are, in place of a watch (docs/link-index.md "Folders on a Windows drive"). */
  remote: RemoteFolder | undefined;
  /** Its links are `remote`'s last answer, so no watch or stamp of this process keeps them; false while it is polled instead. */
  relayed: boolean;
  /** The digest of `remote`'s answer its links hold. */
  remoteDigest: string | undefined;
  /** When `remote` last gave no answer (`performance.now()`); the root is polled until a later ask is answered. */
  remoteFailedAt: number;
  /** The latest ask of `remote`, with when it started. */
  remoteSync: { readonly started: number; readonly done: Promise<void> } | undefined;
}

/** A folder another process indexes, which answers where the links below it are (docs/link-index.md "Folders on a Windows drive"). */
export interface RemoteFolder {
  /**
   * Every link location strictly below the folder, as `/`-separated paths below it, holding every change made before the call;
   * `paths` is absent when `digest` equals `known`. Rejects where no answer can be had.
   */
  sync(known: string | undefined): Promise<{ readonly digest: string; readonly paths?: readonly string[] }>;
  /** The index asks no more for the folder. */
  release(): void;
}

/** Where link locations may come from instead of a watch of this process. */
export interface RemoteLinkSource {
  /** The remote folder that answers for the folder at real path `real`, or undefined where none may. */
  place(real: string): Promise<RemoteFolder | undefined>;
}

// A folder whose remote gave no answer is polled, and its remote asked again at the first use this long after.
export const REMOTE_RETRY_MS = 30_000;

interface LinkIndexOptions {
  readonly watchers: TreeWatcherFactory;
  readonly folders?: WorkspaceFolders;
  readonly log: Log;
  /** The entries a kept folder's walk reads before the folder is not kept; MAX_KEPT_ENTRIES by default. */
  readonly keptEntries?: number;
  /** Given, a tracked folder's walk reads at most this many entries too, past which the folder is refused. */
  readonly trackedEntries?: number;
  /** Given, a tracked folder holding more links than this is refused. */
  readonly trackedLinks?: number;
  /** Answers the link locations of the folders it places, in place of a watch. */
  readonly remote?: RemoteLinkSource;
  readonly remoteRetryMs?: number;
  /** Linux's mount table (`/proc/self/mountinfo`), which tells a Windows drive WSL mounts, whose names compare without case. */
  readonly mountinfo?: () => Promise<string>;
  /** Why a tracked folder whose real path is `real` may not be indexed, asked at every resolution of its real path. */
  readonly trackRefusal?: (real: string) => Promise<string | undefined>;
  /** Its walks wait for every other index's (`inSlot`): it serves another computer. */
  readonly background?: boolean;
}

/** How `LinkIndex.links` reads. */
export interface LinksOptions {
  /** Only the links directly in the folder, for a reader or lister that goes no deeper. */
  readonly shallow?: boolean;
  /** When the decision started (`performance.now()`), by default the call: a polled folder is validated no earlier. */
  readonly since?: number;
  /** The credential entries' paths, spelled and resolved; given, a folder outside every indexed one is kept where it may be (`keep`). */
  readonly credentials?: readonly string[] | undefined;
  /** The decision's reads of links again, shared by its calls. */
  readonly rereads?: LinkRereads;
}

/** A tracked folder the index refused: past its bounds (`bound`: which one), or no longer where it may be indexed. */
export class LinksRefused extends LinksUnknown {
  readonly bound: 'entries' | 'links' | undefined;

  constructor(message: string, bound?: 'entries' | 'links') {
    super(message);
    this.bound = bound;
  }
}

/** The links below each tracked and kept folder, and below any other folder at the time of the check (docs/link-index.md). */
export class LinkIndex {
  /** By the folder's key as tracked: as written for a track, as the link or check names it for a kept folder. */
  private readonly roots = new Map<string, Root>();
  /** The roots by `Root.key`, so a lookup climbs a path's folders instead of passing every root. */
  private readonly byKey = new Map<string, Set<Root>>();
  /** The roots whose names compare without case, by their key in lower case: one answers for a path in another case only once it is the same folder (`holderOf`). */
  private readonly byFoldedKey = new Map<string, Set<Root>>();
  private readonly watchers: TreeWatcherFactory;
  private readonly log: Log;
  private readonly keptEntries: number;
  private readonly trackedEntries: number | undefined;
  private readonly trackedLinks: number | undefined;
  private readonly remote: RemoteLinkSource | undefined;
  private readonly remoteRetryMs: number;
  private readonly mountinfo: () => Promise<string>;
  private readonly trackRefusal: ((real: string) => Promise<string | undefined>) | undefined;
  private readonly background: boolean;
  /** What every root's links name outside their own root, by key; rebuilt after any root's links change. */
  private targets: ReadonlyMap<string, string> | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly folderTracks = new Map<string, Disposable>();
  private readonly folderSubscription: Disposable | undefined;
  private disposed = false;

  constructor({ watchers, folders, log, keptEntries = MAX_KEPT_ENTRIES, trackedEntries, trackedLinks, remote, remoteRetryMs = REMOTE_RETRY_MS, mountinfo = readMountinfo, trackRefusal, background = false }: LinkIndexOptions) {
    this.watchers = watchers;
    this.log = log;
    this.keptEntries = keptEntries;
    this.trackedEntries = trackedEntries;
    this.trackedLinks = trackedLinks;
    this.remote = remote;
    this.remoteRetryMs = remoteRetryMs;
    this.mountinfo = mountinfo;
    this.trackRefusal = trackRefusal;
    this.background = background;
    if (folders !== undefined) {
      const sync = (): void => {
        const open = new Set(folders.folders().map((folder) => folder.fsPath));
        for (const [folder, track] of this.folderTracks) {
          if (open.has(folder)) continue;
          track.dispose();
          this.folderTracks.delete(folder);
        }
        for (const folder of open) if (!this.folderTracks.has(folder)) this.folderTracks.set(folder, this.track(folder));
      };
      this.folderSubscription = folders.onDidChange(sync);
      sync();
    }
  }

  /**
   * Indexes `folder` (absolute) until the handle is disposed; a folder tracked twice shares one index, its first track's
   * `entries` bounding its walks and `links` the links it holds. Once the index is disposed, tracks nothing.
   */
  track(folder: string, { entries, links }: { readonly entries?: number; readonly links?: number } = {}): Disposable {
    if (this.disposed) return { dispose: () => undefined };
    const written = linkKey(folder);
    let root = this.roots.get(written);
    if (root === undefined) {
      root = this.start(folder, false, undefined, entries, links);
      this.roots.set(written, root);
    }
    root.refs++;
    const held = root;
    let released = false;
    return {
      dispose: () => {
        if (released) return;
        released = true;
        if (--held.refs > 0 || this.roots.get(written) !== held) return;
        if (!held.kept) this.drop(written, held);
        this.linksChanged(held);
      },
    };
  }

  /** Stops following the open projects and closes every watch; a check then walks what it needs at its time. */
  dispose(): void {
    this.disposed = true;
    clearTimeout(this.sweepTimer);
    clearTimeout(this.idleTimer);
    this.folderSubscription?.dispose();
    this.folderTracks.clear();
    for (const root of this.roots.values()) {
      root.disposed = true;
      root.watch?.dispose();
      root.remote?.release();
    }
    this.roots.clear();
    this.byKey.clear();
    this.byFoldedKey.clear();
  }

  /**
   * The links strictly below `folder` (absolute, resolved), none entered (docs/link-index.md "The links below a folder"). Rejects
   * with `LinksUnknown`, or the walk's error, where they cannot all be read.
   */
  async links(folder: string, budget: { left: number }, { shallow = false, since = performance.now(), credentials, rereads }: LinksOptions = {}): Promise<readonly IndexedLink[]> {
    const key = linkKey(folder);
    // only a root whose folder as written holds this one may answer for it before its real path is known
    const above: Root[] = [];
    for (let at: string | undefined = key; at !== undefined; at = parentKey(at)) {
      const root = this.roots.get(at);
      if (root !== undefined) above.push(root);
    }
    for (const root of above) {
      if (root.state === 'missing' && !this.disposed) this.reopen(root);
      await root.resolved;
    }
    if (!shallow && credentials !== undefined && (await this.holderOf(key)) === undefined) await this.keep(key, folder, credentials)?.resolved;
    for (let root = await this.holderOf(key); root !== undefined; root = await this.holderOf(key)) {
      if (await this.current(root, since, key)) {
        root.usedAt = Date.now();
        // a remote's answer gives where links are; what each names is read here, as this process reads it
        return reread(root.links.below(key, shallow), root.relayed, rereads);
      }
      // dropped while awaited, as a kept folder another walk took in is
      if (!root.disposed) break;
    }
    const links: IndexedLink[] = [];
    const taken: IndexedLink[] = [];
    await walkLinks(folder, (link) => links.push(link), {
      budget,
      shallow,
      known: (below) => {
        const held = this.known(below);
        taken.push(...held ?? []);
        return held === undefined ? undefined : [];
      },
    });
    return [...links, ...await reread(taken, false, rereads)];
  }

  /**
   * `links` answered from memory, where `folder` lies in a tracked or kept folder that holds every change reported and, given
   * `since`, that `checkRoots` found in its place no earlier; undefined where only `links` can tell. Where links are retargeted
   * in place (`RETARGETS_IN_PLACE`), what each link names is as it was read, which `links` and `readLinksAgain` read again.
   */
  linksNow(folder: string, shallow = false, since?: number): readonly IndexedLink[] | undefined {
    const key = linkKey(folder);
    const root = this.holder(key);
    if (root === undefined || !isCurrent(root) || (since !== undefined && root.checkedAt < since)) return undefined;
    root.usedAt = Date.now();
    return root.links.below(key, shallow);
  }

  /** Checks that each watched folder whose links are current is still the folder at its path, one `lstat` each, so `linksNow` may answer from it. */
  async checkRoots(): Promise<void> {
    await Promise.all([...this.roots.values()].filter(isCurrent).map((root) => this.checkRoot(root)));
  }

  /**
   * The links strictly below tracked folder `folder` (a real path), as `/`-separated paths below it, from its index once it
   * holds every change reported before `since`, none read again (docs/link-index.md "Folders on a Windows drive"). Rejects
   * with `LinksRefused` where the folder is refused or its real path is no longer `folder`, and with `LinksUnknown` where its
   * index cannot answer now: unwatched, missing or gone.
   */
  async locations(folder: string, since: number = performance.now()): Promise<readonly string[]> {
    const root = this.roots.get(linkKey(folder));
    if (root === undefined || root.refs === 0) throw new LinksUnknown(`${folder} is not tracked`);
    if (root.state === 'missing' && !this.disposed) this.reopen(root);
    await root.resolved;
    const current = await this.current(root, since, root.key ?? linkKey(folder));
    if (root.state === 'refused') throw new LinksRefused(`${folder} is not indexed: ${root.refusal ?? 'refused'}`, root.refusedBound);
    if (!current || root.key === undefined || root.real === undefined) throw new LinksUnknown(`the links below ${folder} cannot be read now`);
    // a junction on the way, made since the folder was placed, leads elsewhere
    if (root.real !== folder) throw new LinksRefused(`${folder} now leads to ${root.real}`);
    const maxLinks = root.maxLinks ?? this.trackedLinks;
    if (maxLinks !== undefined && root.links.size > maxLinks) {
      this.refuse(root, `more than ${maxLinks} links lie below it`, 'links');
      throw new LinksRefused(`more than ${maxLinks} links lie below ${folder}`, 'links');
    }
    const prefix = root.real.endsWith(path.sep) ? root.real : `${root.real}${path.sep}`;
    return root.links.below(root.key).map((link) => {
      if (!link.path.startsWith(prefix)) throw new LinksUnknown(`${link.path} is not spelled below ${root.real}`);
      return link.path.slice(prefix.length).split(path.sep).join('/');
    });
  }

  /** The entries the last full walk of tracked folder `folder` read; undefined before one ended. */
  entriesOf(folder: string): number | undefined {
    return this.roots.get(linkKey(folder))?.walked;
  }

  /** The links tracked folder `folder` holds once a full walk of it ended; undefined before. */
  linksOf(folder: string): number | undefined {
    const root = this.roots.get(linkKey(folder));
    return root?.walked === undefined ? undefined : root.links.size;
  }

  /** Whether `root` is still the folder at its path; one that is gone or another is opened again and walked anew (docs/link-index.md "Watching"). */
  private async checkRoot(root: Root): Promise<void> {
    const started = performance.now();
    const real = root.real;
    const stats = real === undefined ? undefined : await fs.lstat(real, { bigint: true }).catch(() => undefined);
    if (root.disposed || root.real !== real) return;
    if (stats?.isDirectory() === true && isFolder(root.identity, stats)) {
      root.checkedAt = Math.max(root.checkedAt, started);
      return;
    }
    if (root.state !== 'ready') return;
    this.log(`[link-index] ${root.folder} is no longer the folder watched; indexing it anew`);
    root.watch?.dispose();
    root.watch = undefined;
    this.unplace(root);
    root.pending.clear();
    root.links = new LinkSet(root.caseless);
    this.linksChanged(root);
    // a kept folder is kept again by the next check that needs it, given that check's credentials
    const written = root.refs === 0 && root.kept !== false ? [...this.roots].find(([, other]) => other === root)?.[0] : undefined;
    if (written !== undefined) this.drop(written, root);
    else this.reopen(root);
  }

  /** Starts keeping the folder that answers for `key` where the index may (docs/link-index.md "Kept folders"); undefined where it may not. */
  private keep(key: string, folder: string, credentials: readonly string[]): Root | undefined {
    if (this.disposed) return undefined;
    const target = this.targetAbove(key);
    const kept = target === undefined ? 'named' : 'link';
    const anchor = linkKey(target ?? folder);
    const existing = this.roots.get(anchor);
    if (existing !== undefined) {
      existing.usedAt = Date.now();
      return existing;
    }
    let inside = 0;
    for (const [written, root] of this.roots) {
      const at = root.key ?? written;
      if (atOrBelow(anchor, at) || (root.refs > 0 && atOrBelow(at, anchor))) return undefined;
      if (atOrBelow(at, anchor) && root.state !== 'refused') inside++;
    }
    const full = (): boolean => this.keptCount() - inside >= MAX_KEPT_FOLDERS;
    if (full()) this.sweep();
    if (full()) return undefined;
    const root = this.start(target ?? folder, kept, credentials);
    this.roots.set(anchor, root);
    if (kept === 'named') this.sweepWhenIdle();
    return root;
  }

  /** The kept folders that hold a watch or a walk: one the index refused holds neither. */
  private keptCount(): number {
    let count = 0;
    for (const root of this.roots.values()) if (root.refs === 0 && root.state !== 'refused') count++;
    return count;
  }

  /** The path a link in an indexed folder names, outside its own folder, at or above `key`, the deepest such. */
  private targetAbove(key: string): string | undefined {
    if (this.targets === undefined) {
      const targets = new Map<string, string>();
      for (const root of this.roots.values()) for (const [at, target] of this.outwardOf(root)) targets.set(at, target);
      this.targets = targets;
    }
    for (let at: string | undefined = key; at !== undefined; at = parentKey(at)) {
      const target = this.targets.get(at);
      if (target !== undefined) return target;
    }
    return undefined;
  }

  private outwardOf(root: Root): ReadonlyMap<string, string> {
    if (root.outward === undefined) {
      const outward = new Map<string, string>();
      for (const link of root.links.values()) {
        if (link.target === undefined) continue;
        const at = linkKey(link.target);
        if (root.key === undefined || !atOrBelow(at, root.key)) outward.set(at, link.target);
      }
      root.outward = outward;
    }
    return root.outward;
  }

  /** `root`'s links changed, or it went: what links lead to is worked out again, and kept folders no link leads into are dropped later. */
  private linksChanged(root: Root): void {
    root.outward = undefined;
    this.targets = undefined;
    if (this.sweepTimer !== undefined || this.disposed || this.keptCount() === 0) return;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined;
      this.sweep();
    }, SWEEP_DELAY_MS);
    this.sweepTimer.unref();
  }

  /** Sweeps once the folder kept for checks that was read longest ago has gone NAMED_IDLE_MS unread. */
  private sweepWhenIdle(): void {
    if (this.idleTimer !== undefined || this.disposed) return;
    let oldest = Infinity;
    for (const root of this.roots.values()) if (root.kept === 'named') oldest = Math.min(oldest, root.usedAt);
    if (oldest === Infinity) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.sweep();
    }, Math.max(0, oldest + NAMED_IDLE_MS - Date.now()) + 1);
    this.idleTimer.unref();
  }

  /** Drops each kept folder no check read for NAMED_IDLE_MS and no link leads into from a tracked or such a folder, directly or through other kept folders. */
  private sweep(): void {
    const now = Date.now();
    const waiting = new Map<string, readonly [string, Root]>();
    const reached: Root[] = [];
    for (const [written, root] of this.roots) {
      if (root.refs > 0 || (root.kept === 'named' && now - root.usedAt < NAMED_IDLE_MS)) reached.push(root);
      else waiting.set(written, [written, root]);
    }
    for (let k = 0; k < reached.length && waiting.size > 0; k++) {
      for (const target of this.outwardOf(reached[k]!).keys()) {
        for (let at: string | undefined = target; at !== undefined; at = parentKey(at)) {
          const found = waiting.get(at);
          if (found === undefined) continue;
          waiting.delete(at);
          reached.push(found[1]);
        }
      }
    }
    for (const [written, root] of waiting.values()) this.drop(written, root);
    this.sweepWhenIdle();
  }

  private drop(written: string, root: Root): void {
    this.roots.delete(written);
    this.keyRoot(root, undefined);
    root.disposed = true;
    root.watch?.dispose();
    this.unplace(root);
    this.targets = undefined;
    for (const other of this.roots.values()) if (other.into === root) other.into = undefined;
  }

  /** The deepest tracked folder at or above `key`, by its exact spelling, whose index may answer for it. */
  private holder(key: string): Root | undefined {
    for (let at: string | undefined = key; at !== undefined; at = parentKey(at)) {
      for (const root of this.byKey.get(at) ?? []) if (answers(root)) return root;
    }
    return undefined;
  }

  /**
   * `holder`, or a root whose names compare without case at a folder above `key` spelled in another case, once an `lstat` of
   * that folder as spelled finds the root's own device and inode: in a case-sensitive folder such a spelling is another folder.
   */
  private async holderOf(key: string): Promise<Root | undefined> {
    for (let at: string | undefined = key; at !== undefined; at = parentKey(at)) {
      for (const root of this.byKey.get(at) ?? []) if (answers(root)) return root;
      const folded = [...this.byFoldedKey.get(at.toLowerCase()) ?? []].filter((root) => root.key !== at && answers(root));
      if (folded.length === 0) continue;
      const stats = await fs.lstat(at, { bigint: true }).catch(() => undefined);
      if (stats?.isDirectory() !== true) continue;
      const same = folded.find((root) => isFolder(root.identity, stats));
      if (same !== undefined && answers(same)) return same;
    }
    return undefined;
  }

  /** A current tracked folder's links, taken by a walk that reaches it from outside instead of entering it. */
  private known(folder: string): readonly IndexedLink[] | undefined {
    const key = linkKey(folder);
    for (const root of this.byKey.get(key) ?? []) if (isCurrent(root)) return root.links.below(key);
    return undefined;
  }

  /** Sets `root.key`, keeping `byKey` and `byFoldedKey` in step; undefined takes it out. */
  private keyRoot(root: Root, key: string | undefined): void {
    const index = (map: Map<string, Set<Root>>, at: string, add: boolean): void => {
      const same = map.get(at);
      if (add && same === undefined) map.set(at, new Set([root]));
      else if (add) same!.add(root);
      else if (same?.delete(root) === true && same.size === 0) map.delete(at);
    };
    if (root.key !== undefined) {
      index(this.byKey, root.key, false);
      index(this.byFoldedKey, root.key.toLowerCase(), false);
    }
    root.key = key;
    if (key === undefined) return;
    index(this.byKey, key, true);
    if (root.caseless) index(this.byFoldedKey, key.toLowerCase(), true);
  }

  /**
   * Waits until `root` holds every change reported so far, or for a polled one, every change made before `since` at and below
   * `scope` (a `linkKey` at or below the root); false where it answers for nothing, so the caller walks instead.
   */
  private async current(root: Root, since: number, scope: string): Promise<boolean> {
    let rescanned = false;
    let rechecked = false;
    for (;;) {
      if (root.disposed || !answers(root)) return false;
      const asking = root.remote !== undefined && (root.relayed || performance.now() - root.remoteFailedAt >= this.remoteRetryMs);
      if (asking) {
        await this.asked(root, since);
        if (root.disposed) return false;
      }
      if (root.relayed) {
        if (root.state !== 'ready') return false;
        // no answer tells the folder itself replaced or renamed
        if (root.checkedAt < since) {
          if (rechecked) return false;
          rechecked = true;
          await this.checkRoot(root);
          continue;
        }
        return true;
      }
      if (root.state === 'failed') {
        if (rescanned) throw new LinksUnknown(`the links below ${root.real} could not be read`);
        rescanned = true;
        this.rescan(root);
      }
      if (root.state === 'scanning') {
        // a folder reopened is walked only once `resolve` opened its watch and took its identity, and it starts that walk
        await root.resolved;
        if (root.disposed || root.state !== 'scanning') continue;
        const scan = root.scan ?? this.rescan(root);
        const retryIn = root.remote === undefined || root.relayed ? 0 : root.remoteFailedAt + this.remoteRetryMs - performance.now();
        // a polled walk standing in for a remote's answer gives way to the remote once it may be asked again
        if (retryIn > 0) {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([scan, new Promise<void>((resolve) => void (timer = setTimeout(resolve, retryIn)).unref())]).finally(() => clearTimeout(timer));
        } else if (asking || root.remote === undefined || root.relayed) {
          await scan;
        }
        // otherwise the retry fell due after this pass's clock read, and the next pass asks
        continue;
      }
      if (root.polled) {
        // stamps are kept per folder, so the folders on the way to `scope` and below it say whether anything it holds changed
        const fold = root.caseless ? lowerCase : asIs;
        let covering = root.validations.find((validation) => validation.started >= since && atOrBelow(fold(scope), fold(validation.scope)));
        if (covering === undefined) {
          const previous = root.validations.at(-1)?.done ?? Promise.resolve();
          covering = { started: performance.now(), scope, done: previous.then(() => this.validate(root, scope)) };
          root.validations = [...root.validations.slice(1 - RECENT_VALIDATIONS), covering];
        }
        await covering.done;
        if (root.state !== 'ready') continue;
        return true;
      }
      if (root.pending.size > 0) this.applyPending(root);
      if (root.applying !== undefined) {
        await root.applying;
        continue;
      }
      // no watch reports its own folder deleted, replaced or renamed everywhere (Linux reports a rename once, Windows nothing)
      if (root.checkedAt < since) {
        if (rechecked) return false;
        rechecked = true;
        await this.checkRoot(root);
        continue;
      }
      return true;
    }
  }

  private start(folder: string, kept: false | 'link' | 'named', credentials?: readonly string[], entries?: number, maxLinks?: number): Root {
    const root: Root = {
      folder, refs: 0, caseless: CASELESS, entries, maxLinks, walked: undefined, refusal: undefined, refusedBound: undefined, kept, usedAt: Date.now(), into: undefined, outward: undefined, resolved: Promise.resolve(), checkedAt: -Infinity, unreadable: new Map(), state: 'scanning',
      links: new LinkSet(), scan: undefined, scanAgain: false, pending: new Map(), applying: undefined, disposed: false, polled: false, stamps: new Stamps(), validations: [],
      remote: undefined, relayed: false, remoteDigest: undefined, remoteFailedAt: -Infinity, remoteSync: undefined,
    };
    root.resolved = this.resolve(root, credentials);
    return root;
  }

  /** Asks `root`'s remote once for every use that started at `since` or before, after the ask before it. */
  private async asked(root: Root, since: number): Promise<void> {
    // an ask that failed is made again once the retry is due, within one use too
    if (root.remoteSync === undefined || root.remoteSync.started < since || root.remoteFailedAt >= root.remoteSync.started) {
      const previous = root.remoteSync?.done ?? Promise.resolve();
      root.remoteSync = { started: performance.now(), done: previous.then(() => this.askRemote(root)) };
    }
    await root.remoteSync.done;
  }

  /** Takes the remote's answer as `root`'s links; with none, polls `root` until a later ask is answered. */
  private async askRemote(root: Root): Promise<void> {
    const remote = root.remote;
    if (remote === undefined || root.disposed) return;
    try {
      const known = root.relayed ? root.remoteDigest : undefined;
      const answer = await remote.sync(known);
      if (root.disposed || root.remote !== remote) return;
      if (answer.paths === undefined && answer.digest !== known) throw new Error('the answer changed and named no links');
      const links = answer.paths === undefined ? undefined : await this.remoteLinks(root, answer.paths);
      if (root.disposed || root.remote !== remote) return;
      if (!root.relayed) {
        this.log(`[link-index] ${root.folder} takes its link locations from its remote again`);
        // a polled walk still running stops at its next entry, as the state is no longer scanning
        root.relayed = true;
        root.polled = false;
        root.stamps = new Stamps();
        root.validations = [];
        root.unreadable = new Map();
      }
      root.remoteDigest = answer.digest;
      if (links !== undefined) root.links = links;
      if (root.state !== 'ready') {
        root.state = 'ready';
        for (const [written, other] of this.roots) {
          if (other.into !== root) continue;
          if (other.refs === 0) this.drop(written, other);
          else other.into = undefined;
        }
      }
      if (links !== undefined) this.linksChanged(root);
    } catch (err) {
      if (root.disposed || root.remote !== remote) return;
      root.remoteFailedAt = performance.now();
      root.remoteDigest = undefined;
      if (!root.relayed) return;
      this.log(`[link-index] ${root.folder} has no answer from its remote (${messageOf(err)}); validating it at each use`);
      root.relayed = false;
      this.poll(root);
    }
  }

  /** The links at `paths` below `root`, each read here unless `root` holds it already; a location read here as a folder holds what no answer covers. */
  private async remoteLinks(root: Root, paths: readonly string[]): Promise<LinkSet> {
    const links = await Promise.all(paths.map((relative) => inSlot(async (): Promise<IndexedLink | undefined> => {
      const full = path.join(root.real!, relative);
      const held = root.links.at(linkKey(full));
      if (held !== undefined) return held;
      const read = await readEntry(full);
      if (read === 'folder') throw new LinksUnknown(`${full} is a link to the remote and a folder here`);
      return read;
    })));
    return LinkSet.of(links.filter((link): link is IndexedLink => link !== undefined), root.caseless);
  }

  /** `root` takes no more answers from its remote, which may release the folder. */
  private unplace(root: Root): void {
    root.remote?.release();
    root.remote = undefined;
    root.relayed = false;
    root.remoteDigest = undefined;
    root.remoteSync = undefined;
  }

  /** A tracked folder missing when tracked, or no longer the folder watched, looked for again, so it is indexed once it is there. */
  private reopen(root: Root): void {
    root.state = 'scanning';
    root.resolved = this.resolve(root);
  }

  /** Reads `root`'s real path and opens its watch, whose readiness starts its first walk; a kept folder is refused first where it may not be kept. */
  private async resolve(root: Root, credentials: readonly string[] = []): Promise<void> {
    try {
      const real = await fs.realpath(root.folder);
      const refused = root.kept === false ? await this.trackRefusal?.(real) : await refusal(root.folder, real, credentials);
      if (refused !== undefined) throw new LinksRefused(refused);
      // taken before the watch opens, so a folder replaced meanwhile fails the next check
      const checked = performance.now();
      const stats = await fs.lstat(real, { bigint: true });
      const caseless = await foldsCase(real, this.mountinfo);
      const remote = await this.remote?.place(real).catch((err: unknown) => {
        this.log(`[link-index] placing ${real} with its remote failed: ${messageOf(err)}`);
        return undefined;
      });
      root.real = real;
      root.identity = { dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
      root.checkedAt = checked;
      if (root.caseless !== caseless) {
        root.caseless = caseless;
        root.links = new LinkSet(caseless);
      }
      if (root.disposed) {
        remote?.release();
        return;
      }
      this.keyRoot(root, linkKey(real));
      const key = linkKey(real);
      // kept folders inside this one are dropped once its walk, which takes their links, is done
      for (const [written, other] of this.roots) {
        if (other !== root && other.refs === 0 && atOrBelow(other.key ?? written, key)) other.into = root;
      }
      // its remote's first answer stands for its first walk, which the first use asks for
      if (remote !== undefined) {
        root.remote = remote;
        root.relayed = true;
        return;
      }
      root.watch = this.watchers.watchTree(real, {
        changed: (fsPath, structural) => this.changed(root, fsPath, structural),
        rescan: () => void this.rescan(root),
        unwatched: () => this.unwatched(root),
        unwatchable: () => this.poll(root),
      });
      if (root.state === 'scanning' && root.scan === undefined) this.rescan(root);
    } catch (err) {
      // a check walks what it names below a folder missing or closed now, or one the index may not keep
      this.log(`[link-index] ${root.folder} is not indexed: ${messageOf(err)}`);
      root.state = root.kept === false && !(err instanceof LinksRefused) ? 'missing' : 'refused';
      root.refusal = messageOf(err);
      root.refusedBound = undefined;
      if (root.state === 'refused') this.trimRefused();
    }
  }

  /** Drops the folders refused longest unread past MAX_KEPT_FOLDERS of them, so the refusals a check meets stay bounded. */
  private trimRefused(): void {
    const refused = [...this.roots].filter(([, root]) => root.refs === 0 && root.state === 'refused');
    if (refused.length <= MAX_KEPT_FOLDERS) return;
    refused.sort(([, a], [, b]) => a.usedAt - b.usedAt);
    for (const [written, root] of refused.slice(0, refused.length - MAX_KEPT_FOLDERS)) this.drop(written, root);
  }

  /** Starts a full walk once the watch is ready, or asks the running one to walk again; settles when the walk ends. */
  private rescan(root: Root): Promise<void> {
    root.pending.clear();
    if (root.scan !== undefined) {
      root.scanAgain = true;
      return root.scan;
    }
    root.state = 'scanning';
    const scan = (root.watch?.ready ?? Promise.resolve()).then(() => this.scan(root)).finally(() => {
      root.scan = undefined;
    });
    root.scan = scan;
    return scan;
  }

  private async scan(root: Root): Promise<void> {
    let links: IndexedLink[] = [];
    let stamps: Stamps | undefined;
    let unreadable = new Map<string, string>();
    let started = 0;
    const tracked = root.entries ?? this.trackedEntries;
    // a polled folder holds a stamp per folder and link, so it is bounded as a kept one is
    const entries = root.kept === false && !root.polled ? tracked : Math.min(this.keptEntries, tracked ?? Infinity);
    const budget = { left: entries ?? Number.MAX_SAFE_INTEGER };
    const maxLinks = root.kept === false ? root.maxLinks ?? this.trackedLinks : undefined;
    const found = (link: IndexedLink): void => {
      links.push(link);
      if (maxLinks !== undefined && links.length > maxLinks) throw new LinksRefused(`more than ${maxLinks} links lie below it`, 'links');
    };
    // a kept folder inside this one, current, gives its links instead of being walked again
    const known = (folder: string): readonly IndexedLink[] | undefined => {
      const key = linkKey(folder);
      for (const other of this.byKey.get(key) ?? []) if (other.into === root && isCurrent(other)) return other.links.below(key);
      return undefined;
    };
    do {
      root.scanAgain = false;
      links = [];
      unreadable = new Map();
      started = performance.now();
      stamps = root.polled ? new Stamps() : undefined;
      budget.left = entries ?? Number.MAX_SAFE_INTEGER;
      // a watch that watches each folder the walk enters must see every folder entered, so it takes no other root's links
      const entering = root.polled ? undefined : root.watch?.enter;
      try {
        await walkLinks(root.real!, found, {
          known: stamps !== undefined || entering !== undefined ? undefined : known,
          entering,
          stamps,
          closed: (folder) => unreadable.set(linkKey(folder), folder),
          budget,
          stop: () => root.disposed || root.scanAgain || root.state !== 'scanning',
          background: this.background,
        });
      } catch (err) {
        if (root.disposed || root.state !== 'scanning') return;
        if (root.scanAgain) continue;
        if (err instanceof LinksUnknown) {
          if (err instanceof LinksRefused) this.refuse(root, err.message, err.bound);
          else this.refuse(root, `more than ${entries} entries lie below it`, 'entries');
          return;
        }
        this.log(`[link-index] walking ${root.real} failed: ${messageOf(err)}`);
        root.state = 'failed';
        return;
      }
      if (root.disposed || root.state !== 'scanning') return;
    } while (root.scanAgain);
    root.links = LinkSet.of(links, root.caseless);
    root.walked = (entries ?? Number.MAX_SAFE_INTEGER) - budget.left;
    root.unreadable = unreadable;
    root.stamps = stamps ?? new Stamps();
    root.validations = stamps === undefined ? [] : [{ started, scope: linkKey(root.real!), done: Promise.resolve() }];
    root.state = 'ready';
    for (const [written, other] of this.roots) {
      if (other.into !== root) continue;
      if (other.refs === 0) this.drop(written, other);
      else other.into = undefined;
    }
    this.linksChanged(root);
    this.applyPending(root);
  }

  /** A kept folder the index may not keep after all: a check walks what it needs below it at its time. */
  private refuse(root: Root, reason: string, bound?: 'entries' | 'links'): void {
    this.log(`[link-index] ${root.folder} is not indexed: ${reason}`);
    root.state = 'refused';
    root.refusal = reason;
    root.refusedBound = bound;
    root.watch?.dispose();
    root.links = new LinkSet(root.caseless);
    root.stamps = new Stamps();
    root.unreadable = new Map();
    for (const other of this.roots.values()) if (other.into === root) other.into = undefined;
    this.linksChanged(root);
    this.trimRefused();
  }

  private changed(root: Root, fsPath: string, structural: boolean): void {
    if (root.disposed || root.polled || !answers(root)) return;
    const key = linkKey(fsPath);
    root.pending.set(key, { fsPath, structural: structural || root.pending.get(key)?.structural === true });
    if (root.state === 'ready') this.applyPending(root);
    // a change the holding root's walk may have taken from this one's links before it was read
    if (root.into?.state === 'scanning') this.changed(root.into, fsPath, structural);
  }

  private unwatched(root: Root): void {
    if (root.polled || !answers(root)) return;
    root.state = 'unwatched';
    root.pending.clear();
    root.links = new LinkSet(root.caseless);
    this.linksChanged(root);
  }

  /** `root`'s watch cannot see every change below it, for good: from now on each use validates its walk (`validate`). */
  private poll(root: Root): void {
    if (root.disposed || root.polled) return;
    this.log(`[link-index] ${root.folder} is validated at each use`);
    root.polled = true;
    root.watch?.dispose();
    root.pending.clear();
    root.links = new LinkSet(root.caseless);
    this.linksChanged(root);
    if (answers(root) || root.state === 'unwatched') this.rescan(root);
  }

  /** Brings a polled root's links in line with its folders as they are now (docs/link-index.md "Watching"). */
  private async validate(root: Root, scope: string): Promise<void> {
    if (root.disposed || !root.polled || root.state !== 'ready') return;
    try {
      const changed: string[] = [];
      const relinked: string[] = [];
      // a lookup in another case reaches the same folders where names compare without case
      const fold = root.caseless ? lowerCase : asIs;
      const folded = fold(scope);
      const covered = (p: string): boolean => {
        const key = fold(linkKey(p));
        return atOrBelow(key, folded) || atOrBelow(folded, key);
      };
      if (!root.stamps.has(linkKey(root.real!))) changed.push(root.real!);
      // a folder closed when walked holds no stamp, so it is tried again each time
      changed.push(...[...root.unreadable.values()].filter(covered));
      await Promise.all([...root.stamps.values()].filter(({ path: p }) => covered(p)).map(({ path: p, stamp, listedAt }) => inSlot(async () => {
        const racy = Number((stamp.folder ? stamp.mtimeNs : stamp.ctimeNs) / 1_000_000n) > listedAt - RACY_MS;
        if (!racy && sameStamp(stamp, await stampOf(p))) return;
        (stamp.folder ? changed : relinked).push(p);
      }, this.background)));
      if (root.disposed || !root.polled || root.state !== 'ready') return;
      for (const p of relinked) await this.relink(root, p);
      const done: string[] = [];
      for (const p of changed.sort()) {
        const key = linkKey(p);
        if (done.some((folder) => atOrBelow(key, folder))) continue;
        if (await this.relist(root, p)) done.push(key);
      }
      this.linksChanged(root);
      if (root.stamps.size > this.keptEntries && !root.disposed && root.state === 'ready') this.refuse(root, `it holds more than ${this.keptEntries} folders and links`);
    } catch (err) {
      this.log(`[link-index] validating ${root.real} failed: ${messageOf(err)}`);
      if (!root.disposed && root.state === 'ready') root.state = 'failed';
    }
  }

  /** A polled link whose stamp changed, read again; a link that is gone or no longer one is forgotten, and its folder's stamp lists what replaced it. */
  private async relink(root: Root, p: string): Promise<void> {
    const key = linkKey(p);
    const stamp = await stampOf(p);
    const read = stamp === undefined || stamp.folder ? undefined : await readEntry(p);
    root.links.delete(key);
    root.stamps.deleteBelow(key);
    if (read === undefined || read === 'folder') return;
    root.links.set(read);
    root.stamps.set(key, { path: p, stamp: stamp!, listedAt: Date.now() });
  }

  /** Forgets what a polled root holds at and below each of `keys` (exact). */
  private forget(root: Root, keys: ReadonlySet<string>): void {
    for (const key of keys) {
      root.links.removeBelow(key, false);
      root.stamps.deleteBelow(key);
    }
  }

  /** Records a folder below `root` closed to this user, to walk it again later. */
  private closedIn(root: Root): (folder: string) => void {
    return (folder) => root.unreadable.set(linkKey(folder), folder);
  }

  /** Lists polled folder `p` again; true when it was forgotten or walked whole, which covers every folder below it. */
  private async relist(root: Root, p: string): Promise<boolean> {
    const key = linkKey(p);
    const recorded = root.stamps.get(key);
    const stamp = await stampOf(p);
    root.unreadable.delete(key);
    const walk = async (): Promise<boolean> => {
      this.forget(root, new Set([key]));
      if (stamp?.folder === true) await walkLinks(p, (link) => root.links.set(link), { stamps: root.stamps, closed: this.closedIn(root), stop: () => root.disposed || !root.polled, background: this.background });
      return true;
    };
    if (stamp?.folder !== true || recorded === undefined || recorded.stamp.ino !== stamp.ino) return walk();
    const listedAt = Date.now();
    const entries = await fs.readdir(p, { withFileTypes: true }).catch((err: unknown) => {
      if (!CLOSED_CODES.has(codeOf(err))) throw err;
      if (codeOf(err) === 'EACCES' || codeOf(err) === 'EPERM') this.closedIn(root)(p);
      return undefined;
    });
    if (entries === undefined) {
      this.forget(root, new Set([key]));
      return true;
    }
    root.stamps.set(key, { path: p, stamp, listedAt });
    const present = new Map(entries.map((entry) => [linkKey(path.join(p, entry.name)), entry]));
    const gone = new Set<string>();
    for (const other of [...root.stamps.childrenOf(key), ...root.links.below(linkKey(p), true).map((link) => linkKey(link.path))]) {
      if (parentKey(other) !== key) continue;
      const entry = present.get(other);
      const was = root.links.at(other) !== undefined ? 'link' : 'folder';
      const now = entry?.isSymbolicLink() ? 'link' : entry?.isDirectory() ? 'folder' : undefined;
      if (now !== was) gone.add(other);
    }
    this.forget(root, gone);
    for (const [other, entry] of present) {
      const full = path.join(p, entry.name);
      if (root.stamps.has(other) || (!entry.isSymbolicLink() && !entry.isDirectory())) continue;
      if (entry.isSymbolicLink()) {
        const linkStamp = await stampOf(full);
        const read = await readEntry(full);
        if (read !== 'folder') {
          if (read !== undefined && linkStamp !== undefined) {
            root.links.set(read);
            root.stamps.set(other, { path: full, stamp: linkStamp, listedAt });
          }
          continue;
        }
      }
      await walkLinks(full, (link) => root.links.set(link), { stamps: root.stamps, closed: this.closedIn(root), stop: () => root.disposed || !root.polled, background: this.background });
    }
    return false;
  }

  /** Reads each reported path, in batches, while the root stays ready; a failed read makes the root walk again before its next use. */
  private applyPending(root: Root): void {
    if (root.applying !== undefined) return;
    const run = async (): Promise<void> => {
      while (root.state === 'ready' && !root.disposed && root.pending.size > 0) {
        const batch = [...root.pending].map(([key, change]) => ({ ...change, key })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        root.pending.clear();
        // a folder walked whole covers the paths reported below it
        const walked: string[] = [];
        const listings = new Map<string, Promise<ReadonlySet<string> | undefined>>();
        try {
          for (const { fsPath, structural, key } of batch) {
            if (walked.some((folder) => atOrBelow(key, folder))) continue;
            if (await this.read(root, fsPath, key, structural, listings)) walked.push(key);
          }
        } finally {
          this.linksChanged(root);
        }
      }
    };
    root.applying = run().catch((err: unknown) => {
      this.log(`[link-index] reading a change below ${root.real} failed: ${messageOf(err)}`);
      if (root.state === 'ready') root.state = 'failed';
    }).finally(() => {
      root.applying = undefined;
    });
  }

  /** Brings `root`'s links in line with `fsPath` (exact key `key`) as it is now; true when it walked the folder there. */
  private async read(root: Root, fsPath: string, key: string, structural: boolean, listings: Map<string, Promise<ReadonlySet<string> | undefined>>): Promise<boolean> {
    const links = root.links;
    // a folder closed when walked changes only its attributes as it opens (inotify's IN_ATTRIB), so it is walked again
    const retry = root.unreadable.delete(key);
    const stats = await fs.lstat(fsPath).catch(() => undefined);
    const spelled = stats === undefined || (!stats.isSymbolicLink() && !(stats.isDirectory() && (structural || retry))) || (await spelledAsListed(fsPath, listings));
    if (stats?.isSymbolicLink() && spelled) {
      const read = await readEntry(fsPath);
      if (read !== 'folder') {
        links.removeBelow(key, false);
        if (read !== undefined) links.set(read);
        return false;
      }
    } else if (stats?.isDirectory() !== true || !spelled) {
      links.removeBelow(key, false);
      return false;
    }
    links.delete(key);
    if (!structural && !retry) return false;
    // a folder created, moved in or replaced: what it holds now
    links.removeBelow(key, true);
    await walkLinks(fsPath, (link) => links.set(link), { entering: root.watch?.enter, closed: this.closedIn(root), stop: () => root.disposed || root.state !== 'ready', background: this.background });
    return true;
  }
}

/** Why the index may not keep `real`, the real path of `folder`: off this computer, or at, in or above one of `credentials`. */
async function refusal(folder: string, real: string, credentials: readonly string[]): Promise<string | undefined> {
  const remote = await remoteReason(real);
  if (remote !== undefined) return remote;
  // compared without case, which refuses a folder in any case that may hold one
  const forms = [linkKey(folder).toLowerCase(), linkKey(real).toLowerCase()];
  const held = credentials.some((credential) => {
    const key = linkKey(credential).toLowerCase();
    return forms.some((form) => atOrBelow(key, form) || atOrBelow(form, key));
  });
  return held ? 'a credential lies at or below it' : undefined;
}
