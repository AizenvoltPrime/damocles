import { constants, existsSync, lstatSync, readlinkSync, realpathSync, type BigIntStats, type Stats } from 'node:fs';
import { access, lstat, open, readlink, realpath } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import * as path from 'node:path';
import { isReservedWindowsName } from '../shared/relative-path';
import { TOOL_EDIT, TOOL_GLOB, TOOL_LS, TOOL_READ, TOOL_WRITE } from '../shared/tool-names';
import type { ShareFolder } from './net-shares';

/** How many links a walk without realpath follows (`canonicalPath`'s dangling links, worktree isolation's link walk), as the OS bounds a link chain. */
export const MAX_LINK_HOPS = 40;

/** The reads the path functions take: the file system's, where a failed read is null, never a throw, and Windows' placement of drives and shares. */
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
  /** The object-manager target of DOS device `name` (`Z:`, `PathPlacement`), null when no device has that name; throws when Windows cannot be asked or no placement was given. */
  dosDevice(name: string): string | null;
  /** The folder this computer's share `name` holds (`PathPlacement`); throws when no placement was given. */
  shareFolder(name: string): ShareFolder;
}

/** The `PathQueries` that read the file system; the others ask Windows where a drive or a share leads. */
const FILE_READS: ReadonlySet<keyof PathQueries> = new Set(['realpath', 'lstat', 'lstatBigint', 'readlink', 'readText', 'exists']);

/** Windows' placement of drives and shares, on the calling thread and off it; `WINDOWS_PLACEMENT` in `mapped-drives.ts` asks Windows. */
export interface PathPlacement {
  dosDevice(name: string): string | null;
  dosDeviceLater(name: string): Promise<string | null>;
  shareFolder(name: string): ShareFolder;
  shareFolderLater(name: string): Promise<ShareFolder>;
}

const unplaced = (): never => {
  throw new Error('These path reads were given no placement of drives and shares');
};

// koffi stays out of this module, which the workers import (docs/invariants.md "koffi is required lazily"), so placement is given.
const UNPLACED: PathPlacement = { dosDevice: unplaced, dosDeviceLater: async () => unplaced(), shareFolder: unplaced, shareFolderLater: async () => unplaced() };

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
   * one run again. A drive whose placement a run lacks is guessed to lead to a network server it cannot name, so a guessed run reads
   * nothing on it, and a wave that guessed one takes none of the waves file reads take. Only a run that lacked no read gives a
   * result, since a guess may be wrong. A read that failed off the host thread throws in every run that makes it.
   */
  settleInWaves<T>(computes: ReadonlyArray<(queries: PathQueries) => T>): Promise<T[]>;
  /** Makes read `name` of `p` off the host thread now, for a settle that will make it; never rejects, since what the read throws is thrown only by a run that makes it. */
  ask(name: keyof PathQueries, p: string): Promise<void>;
}

const UNANSWERED = Symbol('unanswered');

interface Attempt {
  lacking?: { readonly name: keyof PathQueries; readonly path: string };
  /** Set by `settleInWaves`: each read the run lacked, answered by `GUESSES`; `placing`: one of them is a drive's or a share's placement. */
  guessed?: Array<{ readonly name: keyof PathQueries; readonly path: string }>;
  placing?: boolean;
}

// `settleInWaves`' answers for a read it lacks: an existing folder, spelled as written, that is no link; a drive Windows sends to a
// network redirector whose server it cannot name, so no guessed run reads, for real, a path on it that may be another computer's;
// and a share of this computer that holds no folder, so its paths are read as the loopback paths they are.
const GUESSED_FOLDER = { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true } as Stats;
const GUESSES: PathQueries = {
  realpath: (p) => p,
  lstat: () => GUESSED_FOLDER,
  lstatBigint: () => null,
  readlink: () => null,
  readText: () => null,
  exists: () => true,
  dosDevice: () => '\\Device\\Mup\\',
  shareFolder: () => ({ missing: true }),
};
// Each wave follows the folders the one before spelled otherwise (an 8.3 name, another case); past the last, `settle` goes on.
const MAX_WAVES = 4;

// A read's answer, or what its read off the host thread threw, which every later read of it throws again.
type Answer = { readonly value: unknown } | { readonly error: unknown };

/**
 * The file system's reads, with `placement` answering where a drive or a share leads (none by default: each such read throws);
 * `source` replaces both, for a test's reads.
 */
export function rememberedReads({ source, placement = UNPLACED }: { readonly source?: PathQueries; readonly placement?: PathPlacement } = {}): RememberedReads {
  const now: PathQueries = source ?? { ...fileSystem, dosDevice: placement.dosDevice, shareFolder: placement.shareFolder };
  const later: AsyncPathQueries = source === undefined ? { ...fileSystemLater, dosDevice: placement.dosDeviceLater, shareFolder: placement.shareFolderLater } : {
    realpath: async (p) => source.realpath(p),
    lstat: async (p) => source.lstat(p),
    lstatBigint: async (p) => source.lstatBigint(p),
    readlink: async (p) => source.readlink(p),
    readText: async (p) => source.readText(p),
    exists: async (p) => source.exists(p),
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
      else if (missing(p)) return (name === 'exists' ? false : null) as ReturnType<PathQueries[K]>;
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

/** `rememberedReads().queries`: every read on the calling thread, with no placement of drives and shares. */
export function rememberedPathQueries(): PathQueries {
  return rememberedReads().queries;
}

/**
 * A UNC host as one comparable name. Windows spells an IPv6 address in a UNC host as
 * `0--1.ipv6-literal.net`, `-` for `:` and `s` before a zone id, and `0::1` and `::1` are one address.
 */
function hostKey(host: string): string {
  const literal = /^(.+)\.ipv6-literal\.net$/i.exec(host);
  const name = literal ? literal[1]!.replace(/-/g, ':').replace(/s.*$/i, '') : host.replace(/^\[(.*)\]$/, '$1');
  return isIPv6(name) ? new URL(`http://[${name}]`).hostname.slice(1, -1) : name.toLowerCase();
}

/** The names a UNC path can reach this machine by: localhost, its host name and every interface address. */
function localHostNames(): Set<string> {
  const names = new Set(['localhost', hostname().toLowerCase()]);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) names.add(hostKey(entry.address));
  }
  return names;
}

/** Whether a UNC host names this machine: a name `localHostNames` holds, any 127/8 address, or its host name with a domain. */
export function thisComputer(host: string): boolean {
  const name = host.toLowerCase();
  return localHostNames().has(hostKey(host)) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name) || name.startsWith(`${hostname().toLowerCase()}.`);
}

/** On win32, a UNC path to a share of this machine other than a drive's admin share: the share's name and the path below it. */
export function loopbackShare(target: string): { readonly share: string; readonly below: string } | undefined {
  if (process.platform !== 'win32') return undefined;
  const match = /^[\\/]{2}(?:[?.][\\/]UNC[\\/])?([^\\/]+)[\\/]([^\\/]+)([\\/].*)?$/i.exec(target);
  if (!match) return undefined;
  const [, host = '', share = '', below] = match;
  return /^[A-Za-z]\$$/.test(share) || !thisComputer(host) ? undefined : { share, below: below ?? '\\' };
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
 * On win32, a drive's admin share on this machine (`\\localhost\C$\x`, `\\127.0.0.1\c$\x`,
 * `\\?\UNC\<host>\C$\x`) as the drive path `C:\x`, which realpath leaves as a network path.
 */
export function localDrivePath(target: string): string {
  if (process.platform !== 'win32') return target;
  const match = /^\\\\(?:[?.]\\UNC\\)?([^\\]+)\\([A-Za-z])\$(\\.*)?$/i.exec(target);
  if (!match) return target;
  const [, host = '', drive = '', rest] = match;
  return localHostNames().has(hostKey(host)) ? `${drive.toUpperCase()}:${rest ?? '\\'}` : target;
}

/**
 * The native realpath of the deepest ancestor that resolves plus the segments below it, so a link,
 * junction, 8.3 name or loopback admin share resolves even for a file that does not exist yet.
 */
export function canonicalPath(target: string, queries: PathQueries = fileSystem): string {
  const local = localDrivePath(target);
  const missing: string[] = [];
  let current = local;
  for (let hops = 0; ; ) {
    const real = queries.realpath(current);
    if (real !== null) return path.join(real, ...missing);
    // A dangling link still leads somewhere: writing through it creates its target.
    const dangling = hops < MAX_LINK_HOPS ? linkTarget(current, queries) : null;
    if (dangling !== null) {
      hops++;
      current = localDrivePath(dangling);
      continue;
    }
    // Missing, unreadable or looping: a tool opening the path stops at the same segment, and a throw
    // here would block the call through the gate's error fallback instead of applying the rules.
    const parent = path.dirname(current);
    if (parent === current) return local;
    missing.unshift(path.basename(current));
    current = parent;
  }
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
 * `target` as the file system spells it (8.3 names expanded, stored case, no `\\?\` prefix, a loopback
 * admin share as its drive) without following any link: the walk keeps every segment from the first
 * link, or the first segment that does not resolve, as written. `walked` keeps each prefix spelled out for later calls with
 * the same `queries`, whose answers must not change meanwhile.
 */
export function spelledPath(target: string, queries: PathQueries = fileSystem, walked?: Map<string, string>): string {
  const local = localDrivePath(path.resolve(target));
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
