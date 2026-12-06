import { constants, existsSync, lstatSync, readlinkSync, realpathSync, type BigIntStats, type Stats } from 'node:fs';
import { access, lstat, open, readlink, realpath } from 'node:fs/promises';
import { isIP, isIPv4, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import * as path from 'node:path';
import { isReservedWindowsName } from '../shared/relative-path';
import { TOOL_EDIT, TOOL_GLOB, TOOL_LS, TOOL_READ, TOOL_WRITE } from '../shared/tool-names';
import type { ShareFolder } from './net-shares';
import { dosDeviceTargetPath } from './network-fs';

/** How many links a walk without realpath follows (`canonicalPath`'s dangling links, worktree isolation's link walk, the credential folders' placement), as the OS bounds a link chain. */
export const MAX_LINK_HOPS = 40;

/** Whether a UNC host is this computer: proven so, possibly so (Windows may connect the name to another computer), or not. */
export type HostIdentity = 'this' | 'ambiguous' | 'other';

/**
 * The other names of a regular file that a hard-link reader knows: on Windows all of them, elsewhere those in the credential entries'
 * folders (docs/link-index.md "Credential folders"); `indexing`: a credential entry whose folder's files on the file's device are being read;
 * `undecided`: a credential folder whose files on the file's device are not listed, as it lies on another computer (`remote`) or
 * holds more than a table keeps (`oversized`).
 */
export type HardLinkNames = { readonly names: readonly string[] } | { readonly indexing: string } | { readonly undecided: string; readonly cause: 'remote' | 'oversized' };

/** Where `PathQueries.hardLinkNames` comes from, on the calling thread and off it. */
export interface HardLinkReads {
  names(p: string): HardLinkNames;
  namesLater(p: string): Promise<HardLinkNames>;
}

/** The reads the path functions take: the file system's, where a failed read is null, never a throw, and Windows' placement of hosts, drives and shares. */
export interface PathQueries {
  realpath(p: string): string | null;
  lstat(p: string): Stats | null;
  /** `lstat` with exact device and inode numbers: an NTFS file id passes 2^53, where a Number rounds neighbours together. */
  lstatBigint(p: string): BigIntStats | null;
  readlink(p: string): string | null;
  /** A regular file's text, read as UTF-8 and only off the host thread (`settle`); null for any other file, one past MAX_TEXT_BYTES, or one that cannot be read. */
  readText(p: string): string | null;
  /** Whether `p` exists as `fs.access` finds it, which is how pi's Read picks among the names it tries (`resolveReadPath`). */
  exists(p: string): boolean;
  /** The names of regular file `p` (absolute, as it resolves) a hard-link reader knows (`HardLinkReads`); throws when they cannot be read, or no reader was given. */
  hardLinkNames(p: string): HardLinkNames;
  /** Whether UNC host `host` is this computer (`PathPlacement`); throws when Windows cannot be asked, or for a name when no placement was given. */
  hostIdentity(host: string): HostIdentity;
  /** The object-manager target of DOS device `name` (`Z:`, `PathPlacement`), null when no device has that name; throws when Windows cannot be asked or no placement was given. */
  dosDevice(name: string): string | null;
  /** The folder this computer's share `name` holds (`PathPlacement`); throws when no placement was given. */
  shareFolder(name: string): ShareFolder;
}

/** The `PathQueries` that read the file system; the others ask Windows what a host is and where a drive or a share leads. */
const FILE_READS: ReadonlySet<keyof PathQueries> = new Set(['realpath', 'lstat', 'lstatBigint', 'readlink', 'readText', 'exists', 'hardLinkNames']);

/** Windows' placement of hosts, drives and shares, on the calling thread and off it; `WINDOWS_PLACEMENT` in `mapped-drives.ts` asks Windows. */
export interface PathPlacement {
  hostIdentity(host: string): HostIdentity;
  hostIdentityLater(host: string): Promise<HostIdentity>;
  dosDevice(name: string): string | null;
  dosDeviceLater(name: string): Promise<string | null>;
  shareFolder(name: string): ShareFolder;
  shareFolderLater(name: string): Promise<ShareFolder>;
}

/** What Windows says of this computer that a host name is checked against. */
export interface ComputerFacts {
  /** Every name GetComputerNameExW gives it. */
  readonly names: readonly string[];
  /** Its hosts file's text, undefined when Windows reads none. */
  readonly hostsFile: string | undefined;
}

/**
 * A placement's `hostIdentity` and `hostIdentityLater`, reading `facts` only for a host its spelling does not decide: an address
 * literal or localhost is decided from loopback and the interface addresses alone, with no native call.
 */
export function hostIdentities(facts: () => ComputerFacts, factsLater: () => Promise<ComputerFacts>): Pick<PathPlacement, 'hostIdentity' | 'hostIdentityLater'> {
  return {
    hostIdentity: (host) => literalHostIdentity(host) ?? namedHostIdentity(host, facts()),
    hostIdentityLater: async (host) => literalHostIdentity(host) ?? namedHostIdentity(host, await factsLater()),
  };
}

const unplaced = (): never => {
  throw new Error('These path reads were given no placement of hosts, drives and shares');
};

// koffi stays out of this module, which the workers import (docs/invariants.md "koffi is required lazily"), so placement is given.
const UNPLACED: PathPlacement = {
  ...hostIdentities(unplaced, async () => unplaced()),
  dosDevice: unplaced,
  dosDeviceLater: async () => unplaced(),
  shareFolder: unplaced,
  shareFolderLater: async () => unplaced(),
};

const unlinked = (): never => {
  throw new Error('These path reads were given no reader of hard links');
};

const UNLINKED: HardLinkReads = { names: unlinked, namesLater: async () => unlinked() };

const NO_NAMES: HardLinkNames = { names: [] };

// A text read is a configuration or user database file; past this it is no such file.
const MAX_TEXT_BYTES = 1 << 20;

function orNull<T>(read: (p: string) => T): (p: string) => T | null {
  return (p) => {
    try {
      return read(p);
    } catch {
      return null;
    }
  };
}

const fileSystem: PathQueries = {
  realpath: orNull((p) => realpathSync.native(p)),
  lstat: orNull((p) => lstatSync(p)),
  lstatBigint: orNull((p) => lstatSync(p, { bigint: true })),
  readlink: orNull((p) => readlinkSync(p)),
  readText: () => {
    throw new Error('A file\'s text is read only off the host thread, through RememberedReads.settle or settleInWaves');
  },
  // eslint-disable-next-line damocles/no-sync -- as the reads above, for callers with no settle (worktree isolation, a prompt's synchronous re-check)
  exists: (p) => existsSync(p),
  hardLinkNames: UNLINKED.names,
  hostIdentity: UNPLACED.hostIdentity,
  dosDevice: UNPLACED.dosDevice,
  shareFolder: UNPLACED.shareFolder,
};

/** The target of `linkPath` when it is a link, or null when it is not one or cannot be read. */
function linkTarget(linkPath: string, queries: PathQueries): string | null {
  if (queries.lstat(linkPath)?.isSymbolicLink() !== true) return null;
  const target = queries.readlink(linkPath);
  return target === null ? null : path.resolve(path.dirname(linkPath), target);
}

type AsyncPathQueries = { readonly [K in keyof PathQueries]: (p: string) => Promise<ReturnType<PathQueries[K]>> };

function orNullLater<T>(read: (p: string) => Promise<T>): (p: string) => Promise<T | null> {
  return async (p) => {
    try {
      return await read(p);
    } catch {
      return null;
    }
  };
}

// fs/promises' realpath has realpath.native's semantics.
const fileSystemLater: AsyncPathQueries = {
  realpath: orNullLater((p) => realpath(p)),
  lstat: orNullLater((p) => lstat(p)),
  lstatBigint: orNullLater((p) => lstat(p, { bigint: true })),
  readlink: orNullLater((p) => readlink(p)),
  readText: orNullLater(async (p) => {
    // Opening a FIFO for reading waits for a writer unless it is opened non-blocking (POSIX only).
    const handle = await open(p, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stats = await handle.stat();
      return stats.isFile() && stats.size <= MAX_TEXT_BYTES ? await handle.readFile('utf8') : null;
    } finally {
      await handle.close();
    }
  }),
  exists: (p) => access(p).then(() => true, () => false),
  hardLinkNames: UNLINKED.namesLater,
  hostIdentity: UNPLACED.hostIdentityLater,
  dosDevice: UNPLACED.dosDeviceLater,
  shareFolder: UNPLACED.shareFolderLater,
};

/** Path reads answered once each; answers are never refreshed, so take one per decision or per search pass. */
export interface RememberedReads {
  /** Reads on the calling thread what no answer holds yet. */
  readonly queries: PathQueries;
  /** `compute` over `queries`, each read it lacks made off the host thread and `compute` run again; `compute` must not catch what a query throws. */
  settle<T>(compute: (queries: PathQueries) => T): Promise<T>;
  /**
   * `settle` of each of `computes`, their reads made in waves: each read a run lacks answers as a path that exists as written with
   * no link, or as missing where lstat already answered it missing, and all of them are made at once before the runs that lacked
   * one run again. A host a run lacks is guessed another computer, and a drive to lead to a network server it cannot name, so a
   * guessed run behind `onChatHosts` reads no path its answered run would not, and a wave that guessed a placement takes none of
   * the waves file reads take. Only a run that lacked no read gives a result, since a guess may be wrong. A read that failed off
   * the host thread throws in every run that makes it.
   */
  settleInWaves<T>(computes: ReadonlyArray<(queries: PathQueries) => T>): Promise<T[]>;
  /** Makes read `name` of `p` off the host thread now, for a settle that will make it; never rejects, since what the read throws is thrown only by a run that makes it. */
  ask(name: keyof PathQueries, p: string): Promise<void>;
}

const UNANSWERED = Symbol('unanswered');

interface Attempt {
  lacking?: { readonly name: keyof PathQueries; readonly path: string };
  /** Set by `settleInWaves`: each read the run lacked, answered by `GUESSES`; `placing`: one of them is a host's, a drive's or a share's placement. */
  guessed?: Array<{ readonly name: keyof PathQueries; readonly path: string }>;
  placing?: boolean;
}

// A lacked read's guess: a folder as written, and a host, drive or share off this computer's drives, which `onChatHosts` never reads.
const GUESSED_FOLDER = { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true } as Stats;
const GUESSES: PathQueries = {
  realpath: (p) => p,
  lstat: () => GUESSED_FOLDER,
  lstatBigint: () => null,
  readlink: () => null,
  readText: () => null,
  exists: () => true,
  hardLinkNames: () => NO_NAMES,
  hostIdentity: () => 'other',
  dosDevice: () => '\\Device\\Mup\\',
  shareFolder: () => ({ missing: true }),
};
// Each wave follows the folders the one before spelled otherwise (an 8.3 name, another case); past the last, `settle` goes on.
const MAX_WAVES = 4;

// A read's answer, or what its read off the host thread threw, which every later read of it throws again.
type Answer = { readonly value: unknown } | { readonly error: unknown };

/**
 * The file system's reads, with `placement` answering what a host is and where a drive or a share leads (none by default: an
 * address literal and localhost are still decided, and every other such read throws) and `hardLinks` a file's other names (none
 * by default: every such read throws); `source` replaces them all, for a test's reads.
 */
export function rememberedReads({ source, placement = UNPLACED, hardLinks = UNLINKED }: { readonly source?: PathQueries; readonly placement?: PathPlacement; readonly hardLinks?: HardLinkReads } = {}): RememberedReads {
  const now: PathQueries = source ?? { ...fileSystem, hardLinkNames: hardLinks.names, hostIdentity: placement.hostIdentity, dosDevice: placement.dosDevice, shareFolder: placement.shareFolder };
  const later: AsyncPathQueries = source === undefined ? { ...fileSystemLater, hardLinkNames: hardLinks.namesLater, hostIdentity: placement.hostIdentityLater, dosDevice: placement.dosDeviceLater, shareFolder: placement.shareFolderLater } : {
    realpath: async (p) => source.realpath(p),
    lstat: async (p) => source.lstat(p),
    lstatBigint: async (p) => source.lstatBigint(p),
    readlink: async (p) => source.readlink(p),
    readText: async (p) => source.readText(p),
    exists: async (p) => source.exists(p),
    hardLinkNames: async (p) => source.hardLinkNames(p),
    hostIdentity: async (host) => source.hostIdentity(host),
    dosDevice: async (name) => source.dosDevice(name),
    shareFolder: async (name) => source.shareFolder(name),
  };
  const answers = new Map<string, Answer>();
  const pending = new Map<string, Promise<void>>();
  // a path lstat answered missing is guessed missing for every other file read, so a walk up a long missing path takes one wave
  const missing = (p: string): boolean => {
    const lstat = answers.get(`lstat\0${p}`);
    return lstat !== undefined && 'value' in lstat && lstat.value === null;
  };
  const answered = (answer: Answer): unknown => {
    if ('error' in answer) throw answer.error;
    return answer.value;
  };
  // set only while `settle` or `settleInWaves` runs a compute, which is synchronous, so no other caller's read sees it
  let attempt: Attempt | undefined;
  const query = <K extends keyof PathQueries>(name: K) => (p: string): ReturnType<PathQueries[K]> => {
    const key = `${name}\0${p}`;
    const known = answers.get(key);
    if (known !== undefined) return answered(known) as ReturnType<PathQueries[K]>;
    if (attempt?.guessed !== undefined) {
      attempt.guessed.push({ name, path: p });
      if (!FILE_READS.has(name)) attempt.placing = true;
      else if (missing(p)) return (name === 'exists' ? false : name === 'hardLinkNames' ? NO_NAMES : null) as ReturnType<PathQueries[K]>;
      return GUESSES[name](p) as ReturnType<PathQueries[K]>;
    }
    if (attempt !== undefined) {
      attempt.lacking = { name, path: p };
      throw UNANSWERED;
    }
    const value = now[name](p) as ReturnType<PathQueries[K]>;
    answers.set(key, { value });
    return value;
  };
  const queries: PathQueries = {
    realpath: query('realpath'),
    lstat: query('lstat'),
    lstatBigint: query('lstatBigint'),
    readlink: query('readlink'),
    readText: query('readText'),
    exists: query('exists'),
    hardLinkNames: query('hardLinkNames'),
    hostIdentity: query('hostIdentity'),
    dosDevice: query('dosDevice'),
    shareFolder: query('shareFolder'),
  };
  const fetch = (name: keyof PathQueries, p: string): Promise<void> => {
    const key = `${name}\0${p}`;
    let read = pending.get(key);
    if (read === undefined) {
      read = (later[name](p) as Promise<unknown>).then((value) => ({ value }), (error: unknown) => ({ error })).then((answer: Answer) => {
        answers.set(key, answer);
        pending.delete(key);
      });
      pending.set(key, read);
    }
    return read;
  };
  const settle = async <T>(compute: (queries: PathQueries) => T): Promise<T> => {
    for (;;) {
      const current: Attempt = {};
      attempt = current;
      try {
        return compute(queries);
      } catch (err) {
        if (err !== UNANSWERED || current.lacking === undefined) throw err;
      } finally {
        attempt = undefined;
      }
      await fetch(current.lacking.name, current.lacking.path);
    }
  };
  return {
    queries,
    settle,
    ask: async (name, p) => {
      if (!answers.has(`${name}\0${p}`)) await fetch(name, p);
    },
    async settleInWaves<T>(computes: ReadonlyArray<(queries: PathQueries) => T>): Promise<T[]> {
      const results: T[] = [];
      let open = computes.map((_, k) => k);
      for (let wave = 0; wave < MAX_WAVES && open.length > 0; wave++) {
        const guessed: NonNullable<Attempt['guessed']> = [];
        let placing = false;
        open = open.filter((k) => {
          const before = guessed.length;
          const current: Attempt = { guessed };
          attempt = current;
          try {
            results[k] = computes[k]!(queries);
          } catch (err) {
            // a guess may lead a run astray; a run on answers alone throws as `settle` would
            if (guessed.length === before) throw err;
          } finally {
            attempt = undefined;
          }
          placing ||= current.placing === true;
          return guessed.length > before;
        });
        await Promise.all(guessed.map(({ name, path: p }) => fetch(name, p)));
        // a guessed placement hides the reads below it, which the next wave makes; placements are a bounded set, each answered once
        if (placing) wave--;
      }
      await Promise.all(open.map(async (k) => {
        results[k] = await settle(computes[k]!);
      }));
      return results;
    },
  };
}

/**
 * A UNC host as one comparable name. Windows spells an IPv6 address in a UNC host as
 * `0--1.ipv6-literal.net`, `-` for `:` and `s` before a zone id, and `0::1` and `::1` are one address. An IPv4-mapped
 * address (`::ffff:127.0.0.1`, `::ffff:7f00:1`) is the IPv4 address it maps, and so is an IPv4 address in any form Windows'
 * resolver reads as one (`127.1`, `2130706433`, `0x7f000001`, `0177.0.0.1`), which the WHATWG host parser reads alike. A DNS
 * name's one trailing dot roots it in the DNS tree and names the same host (`localhost.`, `<host>.`).
 */
export function hostKey(host: string): string {
  const rooted = host.replace(/(?<=[^.])\.$/, '');
  const literal = /^(.+)\.ipv6-literal\.net$/i.exec(rooted);
  const name = literal ? literal[1]!.replace(/-/g, ':').replace(/s.*$/i, '') : rooted.replace(/^\[(.*)\]$/, '$1');
  if (!isIPv6(name)) {
    const lower = name.toLowerCase();
    const parsed = /^[0-9a-fx.]+$/.test(lower) && URL.canParse(`http://${lower}`) ? new URL(`http://${lower}`).hostname : '';
    return isIPv4(parsed) ? parsed : lower;
  }
  // a zone id (`fe80::1%12`) names an interface, not another address, and the URL parser refuses it
  const address = new URL(`http://[${name.replace(/%.*$/, '')}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (!mapped) return address;
  const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** Whether `key` (`hostKey`) is an address of this computer: loopback or one of its interface addresses (`interfaceAddresses`). */
function isOwnAddress(key: string, addresses: readonly string[]): boolean {
  if (key === '::1' || (isIPv4(key) && key.startsWith('127.'))) return true;
  return isIP(key) !== 0 && addresses.includes(key);
}

/** This computer's interface addresses as `hostKey` gives them, read at every call (about 5 ms). */
function interfaceAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => hostKey(entry.address)));
}

/** `host`'s identity when its spelling decides it with no native call: an address literal, which Windows never reads as a name, or localhost. */
function literalHostIdentity(host: string): HostIdentity | undefined {
  const key = hostKey(host);
  if (key === 'localhost') return 'this';
  if (isIP(key) === 0) return undefined;
  return isOwnAddress(key, interfaceAddresses()) ? 'this' : 'other';
}

/**
 * A host name's identity from `facts`. `this`: one of this computer's names, or a hosts-file name all of whose addresses are this
 * computer's. `ambiguous`: a hosts-file name with addresses both this computer's and another's, or one of this computer's names
 * under a domain the hosts file does not name (`<name>.<suffix>`), each of which Windows may connect to another computer. Else
 * `other`.
 */
function namedHostIdentity(host: string, facts: ComputerFacts): HostIdentity {
  const key = hostKey(host);
  const names = facts.names.map((name) => name.toLowerCase());
  if (names.includes(key)) return 'this';
  const listed = facts.hostsFile === undefined ? [] : hostsFileAddresses(facts.hostsFile, key);
  if (listed.length === 0) return names.some((name) => key.startsWith(`${name}.`)) ? 'ambiguous' : 'other';
  const addresses = interfaceAddresses();
  const own = listed.map((address) => isOwnAddress(address, addresses));
  if (!own.includes(true)) return 'other';
  return own.includes(false) ? 'ambiguous' : 'this';
}

/** The addresses `key` (`hostKey`) has in the hosts file `text`: each line is an address, then names, then an optional `#` comment. */
function hostsFileAddresses(text: string, key: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const [address, ...names] = line.replace(/^\uFEFF/, '').replace(/#.*$/, '').trim().split(/\s+/);
    return address !== undefined && names.some((name) => hostKey(name) === key) ? [hostKey(address)] : [];
  });
}

/**
 * A POSIX namespace laid over Windows' folders, Git Bash's mount table: `native` gives the Windows path of a namespace path
 * without `.` or `..`, undefined where the namespace cannot place it, and `spelled` the namespace path of a Windows path
 * (`gitBashNamespace`).
 */
export interface PathNamespace {
  native(p: string): string | undefined;
  spelled(native: string): string;
}

/**
 * `target` (absolute) as a POSIX kernel walks it: each `..` leaves the folder its prefix resolves to through links, so `l/..`
 * is the parent of the folder `l` leads to. Win32 collapses `..` as text, so there it is `path.resolve(target)`.
 */
export function physicalPath(target: string, queries: PathQueries = fileSystem): string {
  if (process.platform === 'win32') return path.resolve(target);
  const { root } = path.parse(target);
  let current = root;
  for (const segment of target.slice(root.length).split('/')) {
    if (segment === '' || segment === '.') continue;
    // a prefix that does not resolve is missing, and only a write that creates it (`mkdir -p`) goes on, through it as written
    current = segment === '..' ? path.dirname(queries.realpath(current) ?? current) : path.join(current, segment);
  }
  return current;
}

/**
 * `target` (absolute, `/`-separated) as `namespace`'s runtime walks it (msys2-runtime path.cc `normalize_posix_path`), in the
 * namespace's spelling: each `..` leaves the folder its prefix resolves to, respelled there unless it resolves to itself, so a
 * mount's `..` is its mount point's parent. Undefined where a prefix before a `..` cannot be placed.
 */
export function namespaceWalk(target: string, queries: PathQueries, namespace: PathNamespace): string | undefined {
  let current = '/';
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') {
      current = current.endsWith('/') ? `${current}${segment}` : `${current}/${segment}`;
      continue;
    }
    const named = namespace.native(current);
    if (named === undefined) return undefined;
    // a prefix that does not resolve is missing, and only a write that creates it (`mkdir -p`) goes on, through it as written
    const real = queries.realpath(named);
    current = parentSpelling(real === null || sameFolder(real, named) ? current : namespace.spelled(real));
  }
  return current;
}

/** The folder above namespace path `p`, a share's leading `//` kept (`//server` is above `//server/share`), as the runtime climbs it. */
function parentSpelling(p: string): string {
  const parent = path.posix.dirname(p);
  return p.startsWith('//') && !parent.startsWith('//') ? '//' : parent;
}

/** Whether two Windows paths without `.` or `..` name one folder as text: in any case, a trailing separator aside. */
function sameFolder(a: string, b: string): boolean {
  const key = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase();
  return key(a) === key(b);
}

/**
 * Where a share of this computer opens: its drive path, or why no drive path places it, with the path below the share as
 * written: no disk share of that name (`missingShare`), or a share table Windows did not answer for a share that is no admin
 * share, or a folder on no drive (`unreadableShare`). `unread`: the drive path is an admin share's root, assumed from its name
 * where the share table did not answer, which a share a user made of that name with admin shares off would send elsewhere; the
 * path below the share as written.
 */
export type SharePlacement = { readonly drivePath: string; readonly unread?: string } | { readonly unplaced: 'missingShare' | 'unreadableShare'; readonly below: string };

/**
 * Where a Win32 path naming a drive of this computer under another name opens (`drivePlacement`). A share of a host that may be
 * this computer or another (`ambiguousHost`, the host as written) is unplaced, with where it opens if it is this computer
 * (`ifThisComputer`).
 */
export type DrivePlacement = SharePlacement | { readonly unplaced: 'ambiguousHost'; readonly host: string; readonly ifThisComputer: SharePlacement };

/** How a caller places a share or device path of this computer: `drivePlacement`, or a stricter reading of it (the control-file gate's). */
export type PlacePath = (target: string, queries: PathQueries) => DrivePlacement | undefined;

// a `\\?\` or `\\.\` path names a drive as `C:`, a volume through GLOBALROOT, and a host only through `UNC\`; without a separator
// after the drive or the device, Windows opens the raw volume, never its root folder
const DRIVE_DEVICE_PATH = /^[\\/]{2}([?.])[\\/]([A-Za-z]):([\\/].*)$/;
const VOLUME_DEVICE_PATH = /^[\\/]{2}([?.])[\\/]GLOBALROOT(\\Device\\[^\\/]+)([\\/].*)$/i;
const RAW_DRIVE_DEVICE = /^[\\/]{2}[?.][\\/]([A-Za-z]):$/;
const RAW_VOLUME_DEVICE = /^[\\/]{2}[?.][\\/]GLOBALROOT(\\Device\\[^\\/]+)$/i;
const SHARE_PATH = /^[\\/]{2}(?:([?.])[\\/]UNC[\\/]|(?![?.][\\/]))([^\\/]+)[\\/]([^\\/]+)([\\/].*)?$/i;
const DRIVE_LETTERS = Array.from({ length: 26 }, (_, k) => `${String.fromCharCode(0x41 + k)}:`);
const DRIVE_PREFIX = /^([A-Za-z]:)(?:[\\/]|$)/;
// an admin share is its drive's root by definition, so it places with no share table
const ADMIN_SHARE = /^([A-Za-z])\$$/;

/**
 * On win32, where `target` opens when it names a drive of this computer under another name, else undefined: a drive's device
 * path (`\\?\C:\x`, `\\.\C:\x`) as that drive's path; a volume's GLOBALROOT path (`\\?\GLOBALROOT\Device\HarddiskVolume3\x`) as
 * the path of the drive letter Windows maps to that volume (`queries.dosDevice`); and a share of this computer (`\\<host>\<share>\x`,
 * `\\?\UNC\...`, `\\.\UNC\...`, `queries.hostIdentity`) as the folder its share table gives (`queries.shareFolder`), any share
 * alike (`C$`, `ADMIN$`, one a user made), and an admin share (`C$`) at its drive's root when the table cannot be read. Another
 * host's path is undefined, and nothing of it is read. Win32 rewrites a device path as it opens it unless its prefix is exactly `\\?\`.
 * A device path with no separator after the drive or the device opens the raw volume (`rawVolumeRoot`) and is undefined here.
 */
export function drivePlacement(target: string, queries: PathQueries): DrivePlacement | undefined {
  if (process.platform !== 'win32') return undefined;
  const device = DRIVE_DEVICE_PATH.exec(target);
  if (device) return { drivePath: opened(target, `${device[2]!.toUpperCase()}:${device[3]!}`) };
  const volume = VOLUME_DEVICE_PATH.exec(target);
  if (volume) {
    const drive = volumeDrive(volume[2]!, queries);
    return drive === undefined ? undefined : { drivePath: opened(target, `${drive}${volume[3]!}`) };
  }
  const unc = SHARE_PATH.exec(target);
  const host = unc === null ? 'other' : queries.hostIdentity(unc[2]!);
  if (unc === null || host === 'other') return undefined;
  const [, prefix, , share = '', below = '\\'] = unc;
  const shared = queries.shareFolder(share.toLowerCase());
  const admin = ADMIN_SHARE.exec(share);
  const folder = 'folder' in shared ? shared.folder : 'failed' in shared && admin !== null ? `${admin[1]!}:\\` : undefined;
  const placed: SharePlacement = 'missing' in shared ? { unplaced: 'missingShare', below }
    : folder === undefined || !/^[A-Za-z]:\\/.test(folder) ? { unplaced: 'unreadableShare', below }
      : { drivePath: prefix === undefined ? sharedPath(folder, unc[4]) : opened(target, sharedPath(folder, unc[4])), ...('failed' in shared ? { unread: below } : {}) };
  return host === 'ambiguous' ? { unplaced: 'ambiguousHost', host: unc[2]!, ifThisComputer: placed } : placed;
}

/** The drive letter Windows maps to volume device `device` (`\Device\HarddiskVolume3`), as `C:`; undefined where no letter shows it. */
function volumeDrive(device: string, queries: PathQueries): string | undefined {
  return DRIVE_LETTERS.find((letter) => queries.dosDevice(letter)?.toLowerCase() === device.toLowerCase());
}

/**
 * On win32, the root of the drive whose whole volume `target` opens as a raw device (`\\.\C:`, `\\?\GLOBALROOT\Device\HarddiskVolume3`,
 * with no separator after), which reads every file on it; undefined for any other path and for a volume no drive letter shows.
 */
export function rawVolumeRoot(target: string, queries: PathQueries): string | undefined {
  if (process.platform !== 'win32') return undefined;
  // Win32 drops a last segment's trailing dots and spaces unless the prefix is exactly `\\?\`
  const opened = VERBATIM_PREFIX.test(target) ? target : target.replace(/[. ]+$/, '');
  const drive = RAW_DRIVE_DEVICE.exec(opened);
  if (drive) return `${drive[1]!.toUpperCase()}:\\`;
  const volume = RAW_VOLUME_DEVICE.exec(opened);
  const letter = volume === null ? undefined : volumeDrive(volume[1]!, queries);
  return letter === undefined ? undefined : `${letter}\\`;
}

/**
 * `drivePlacement` of where `target` opens once each drive letter it starts with leads on to where Windows sends that drive
 * (`queries.dosDevice`: a mapped drive's share, a subst drive's target), so a drive mapped onto a share of this computer, or a
 * subst drive onto such a share or onto a drive letter that leads to one, places as the folder the share holds, and a subst drive
 * onto a local folder as that folder's path; a drive's device path (`\\?\Y:\x`) leads on as its drive path does. A path on no such
 * letter that `drivePlacement` leaves, any local drive path, is undefined: the caller judges it as written. The write rules and the
 * control-file gate both place a path through it.
 */
export function placementThroughDrives(target: string, queries: PathQueries): DrivePlacement | undefined {
  if (process.platform !== 'win32') return undefined;
  const device = DRIVE_DEVICE_PATH.test(target) ? drivePlacement(target, queries) : undefined;
  const start = device !== undefined && 'drivePath' in device ? device.drivePath : target;
  let current = start;
  // each hop leads to another drive, so past one per letter the drives loop, which Windows cannot open
  for (let hops = 0; hops < DRIVE_LETTERS.length; hops++) {
    const drive = DRIVE_PREFIX.exec(current)?.[1];
    const dosDevice = drive === undefined ? null : queries.dosDevice(drive.toUpperCase());
    const mapped = dosDevice === null ? null : dosDeviceTargetPath(dosDevice);
    if (mapped === null) return drivePlacement(current, queries) ?? (hops > 0 && drive !== undefined ? { drivePath: current } : start !== target ? { drivePath: start } : undefined);
    current = path.join(mapped, current.slice(2));
  }
  return undefined;
}

/** `below` (as written, with its leading separator) in the drive folder a share holds, a drive's root keeping its separator. */
function sharedPath(folder: string, below: string | undefined): string {
  const trimmed = folder.replace(/\\+$/, '');
  return `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}${below ?? (trimmed.length === 2 ? '\\' : '')}`;
}

/** `local`, the drive path of device path `target`, as `target` opens it: Win32 rewrites it unless the prefix is exactly `\\?\`. */
function opened(target: string, local: string): string {
  return VERBATIM_PREFIX.test(target) ? local : win32Rewritten(local);
}

/** `target` as the drive path it opens when `drivePlacement` places it there, else as it is (an unplaced share of this computer included). */
export function localDrivePath(target: string, queries: PathQueries): string {
  const placed = drivePlacement(target, queries);
  return placed !== undefined && 'drivePath' in placed ? placed.drivePath : target;
}

/**
 * The native realpath of the deepest ancestor that resolves plus the segments below it, so a link, junction, 8.3 name or share
 * of this computer (as `place` places it) resolves even for a file that does not exist yet. Where realpath leads, a link it
 * followed onto a share included, is placed the same way and resolved again, at most MAX_LINK_HOPS times. A walk a link led onto
 * a share `place` leaves unplaced ends at the link's target, so the caller can read its place below the share; the walk still
 * reads that target with `queries`, so a caller whose share may be another computer's passes reads that answer nothing there
 * (the gate's `onChatHosts`). On darwin a path below `/System/Volumes/Data` is given as its firmlinked spelling (`dataVolumeFree`).
 */
export function canonicalPath(target: string, queries: PathQueries, place: PlacePath = drivePlacement): string {
  const placedAt = (p: string): { readonly at: string; readonly unplaced: boolean } => {
    const placed = place(p, queries);
    return placed === undefined ? { at: p, unplaced: false } : 'drivePath' in placed ? { at: placed.drivePath, unplaced: false } : { at: p, unplaced: true };
  };
  const local = placedAt(target).at;
  const missing: string[] = [];
  let current = local;
  let unplacedHop = false;
  for (let hops = 0; ; ) {
    const real = queries.realpath(current);
    if (real !== null) {
      const led = hops < MAX_LINK_HOPS ? placedAt(real) : undefined;
      if (led === undefined || led.unplaced || led.at === real) return path.join(dataVolumeFree(real, queries), ...missing);
      hops++;
      current = led.at;
      continue;
    }
    // A dangling link still leads somewhere: writing through it creates its target.
    const dangling = hops < MAX_LINK_HOPS ? linkTarget(current, queries) : null;
    if (dangling !== null) {
      hops++;
      ({ at: current, unplaced: unplacedHop } = placedAt(dangling));
      continue;
    }
    // Missing, unreadable or looping: a tool opening the path stops at the same segment, and a throw
    // here would block the call through the gate's error fallback instead of applying the rules.
    const parent = path.dirname(current);
    if (parent === current) return unplacedHop ? path.join(current, ...missing) : local;
    missing.unshift(path.basename(current));
    current = parent;
  }
}

// macOS shows each firmlinked folder of the Data volume (`/usr/share/firmlinks`) also below this, a spelling realpath keeps
const DATA_VOLUME = '/System/Volumes/Data';

/**
 * Real path `real` without the `/System/Volumes/Data` prefix on darwin, where the path without it is the same file (same device
 * and inode), so a firmlink's two spellings resolve alike; else `real`. docs/link-index.md "Not covered".
 */
function dataVolumeFree(real: string, queries: PathQueries): string {
  if (process.platform !== 'darwin' || !real.startsWith(`${DATA_VOLUME}/`)) return real;
  const firmlinked = real.slice(DATA_VOLUME.length);
  const [data, linked] = [queries.lstatBigint(real), queries.lstatBigint(firmlinked)];
  return data !== null && linked !== null && data.dev === linked.dev && data.ino === linked.ino ? firmlinked : real;
}

/**
 * How a program opens a path on win32: `node` as written, since Node's fs hands Windows a `\\?\` path, and `win32` as written and
 * as `GetFullPathNameW` rewrites it (ripgrep, PowerShell, cmd and most programs; a Git Bash program opens it as written).
 */
export type PathOpener = 'node' | 'win32';

/** The tools that open their path through Node's fs alone. */
const NODE_OPENED_TOOLS: ReadonlySet<string> = new Set([TOOL_READ, TOOL_WRITE, TOOL_EDIT, TOOL_LS, TOOL_GLOB]);

/** How a tool opens the paths it is given (`PathOpener`); every tool not known to use Node's fs alone is `win32`. */
export function pathOpenerOf(toolName: string): PathOpener {
  return NODE_OPENED_TOOLS.has(toolName) ? 'node' : 'win32';
}

const VERBATIM_PREFIX = /^\\\\\?\\/;
const DEVICE_PREFIX = /^[\\/]{2}\.[\\/]/;

/**
 * `target` as `GetFullPathNameW` rewrites it on win32: a segment before the last loses one trailing `.` that follows another
 * character than `.`, and the last loses all its trailing dots and spaces. A `\\?\` path, and any path elsewhere, is unchanged.
 */
function win32Rewritten(target: string): string {
  if (process.platform !== 'win32' || VERBATIM_PREFIX.test(target)) return target;
  const { root } = path.win32.parse(target);
  // separators at odd indexes, kept as written
  const parts = target.slice(root.length).split(/([\\/])/);
  const last = parts.length - 1;
  return root + parts.map((part, k) => {
    if (k % 2 === 1 || part === '.' || part === '..') return part;
    return k === last ? part.replace(/[. ]+$/, '') : part.replace(/(?<=[^.])\.$/, '');
  }).join('');
}

/**
 * The paths a program `opener` names may open for `target` (absolute or relative): as written, and on win32 for `win32`, or for a
 * `\\.\` path, which Node passes on unchanged, also as Win32 rewrites it. A device name opens the device, never another file, so it
 * adds no form. Judge each, the stricter verdict winning.
 */
export function openedForms(target: string, opener: PathOpener = 'win32'): string[] {
  if (opener === 'node' && !DEVICE_PREFIX.test(target)) return [target];
  const rewritten = win32Rewritten(target);
  return rewritten === target ? [target] : [target, rewritten];
}

/** Whether a win32 program given `target` opens another path than it names: Win32 rewrites a segment, or the last names a device. */
export function opensElsewhere(target: string): boolean {
  if (process.platform !== 'win32' || VERBATIM_PREFIX.test(target)) return false;
  return openedForms(target).length > 1 || isReservedWindowsName(path.win32.basename(target));
}

/**
 * `target` as the file system spells it (8.3 names expanded, stored case, no `\\?\` prefix, a share of this computer as its
 * folder, `localDrivePath`) without following any link: the walk keeps every segment from the first link, or the first segment
 * that does not resolve, as written. `walked` keeps each prefix spelled out for later calls with the same `queries`, whose
 * answers must not change meanwhile.
 */
export function spelledPath(target: string, queries: PathQueries, walked?: Map<string, string>): string {
  const local = localDrivePath(path.resolve(target), queries);
  const { root } = path.parse(local);
  const segments = local.slice(root.length).split(path.sep).filter(Boolean);
  // `ends[k]`: where the first k segments end in `local`, whose prefix there keys `walked`
  const remembers = walked !== undefined && root.endsWith(path.sep) && local === root + segments.join(path.sep);
  const ends = [root.length];
  if (remembers) for (const [k, segment] of segments.entries()) ends.push(ends[k]! + (k === 0 ? 0 : 1) + segment.length);
  let spelled = root;
  let start = 0;
  for (let k = remembers ? segments.length : 0; k > 0; k--) {
    const known = walked!.get(local.slice(0, ends[k]));
    if (known !== undefined) {
      spelled = known;
      start = k;
      break;
    }
  }
  for (let index = start; index < segments.length; index++) {
    const next = path.join(spelled, segments[index]!);
    // A link keeps its spelling; a missing or unreadable segment stops the tool opening the path there too.
    const stats = queries.lstat(next);
    const real = stats !== null && !stats.isSymbolicLink() ? queries.realpath(next) : null;
    if (real === null) return path.join(next, ...segments.slice(index + 1));
    spelled = real;
    if (remembers) walked!.set(local.slice(0, ends[index + 1]), real);
  }
  return spelled;
}
