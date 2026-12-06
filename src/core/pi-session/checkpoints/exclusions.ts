import * as fs from 'fs';
import * as path from 'path';
import { canonicalPath, placementThroughDrives, type PathQueries } from '../../canonical-path';
import { CASELESS, ControlIndex, controlRegistry, excepted, type ControlEntry } from '../../control-files';
import { credentialLinkReads } from '../../link-index';
import { log } from '../../logger';
import { mappedDrivePath, placedReads } from '../../mapped-drives';
import { isWholeFileSystemMount } from '../../mount-points';
import { DAMOCLES_DESIGNS_DIR, DAMOCLES_HOME_DIR, WORKTREES_ROOT_DIR } from '../../paths';
import { pageFolderId } from '../../../shared/page-folder-id';
import { isWorktreeId } from '../../../shared/worktree-id';
import { realFolder, resolvesInPlace, sameFile } from '../../in-place';
import { ownFileMatcher, type OwnFile } from '../../own-file';
import { CATEGORY_CHECKPOINT_EXCLUDES, SECURITY_CHECKPOINT_EXCLUDES } from './types';
import type { ProjectCheckpointsOff, SkippedFile, SkippedPattern, SkippedSummary, SkippedTally, SkipReason } from './types';

export { isOwnFile, ownFileMatcher, type OwnFile } from '../../own-file';

/** Default size cap when the host passes none: `damocles.checkpoints.maxFileSizeMB` defaults to 25. */
export const DEFAULT_MAX_FILE_SIZE_BYTES: number = 25 * 1024 * 1024;

const LFS_SECTION = '# damocles: git lfs patterns from .gitattributes';
const SIZE_SECTION = '# damocles: files over the size cap';
const EMBEDDED_SECTION = '# damocles: embedded repositories with no commit';

/**
 * Commit-message trailers naming what a snapshot left out, read back by every rewind to that commit. A
 * path is a JSON string, so a line break in it cannot split the trailer.
 */
const SKIP_PATH_TRAILER = 'damocles-skip-path: ';
const SKIP_PATTERN_TRAILER = 'damocles-skip-pattern: ';

/**
 * An exclude line matching exactly one work-tree-relative path: anchored with `/` so `big.bin` does not
 * also match `sub/big.bin`, and every glob or comment metacharacter escaped so `[x].bin` matches itself.
 * A line break cannot be escaped in an exclude file, so it becomes `?`, which also matches it.
 */
export function excludeLineForPath(relPath: string): string {
  const escaped = relPath
    .replace(/[\\*?[\]!#]/g, (c) => `\\${c}`)
    .replace(/ $/, '\\ ')
    .replace(/[\r\n]/g, '?');
  return `/${escaped}`;
}

/**
 * The `filter=lfs` patterns of a `.gitattributes` text. Quoted patterns are unquoted; a macro line
 * (`[attr]...`), a pattern whose `filter` is unset (`-filter`, `!filter`), and a negative pattern
 * (`!...`, which gitattributes forbids and an exclude file would read as a re-include) are ignored.
 */
export function parseLfsPatterns(gitattributes: string): string[] {
  const patterns: string[] = [];
  for (const raw of gitattributes.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('[attr]')) continue;
    let pattern: string;
    let rest: string;
    if (line.startsWith('"')) {
      const end = line.indexOf('"', 1);
      if (end < 0) continue;
      pattern = line.slice(1, end).replace(/\\(.)/g, '$1');
      rest = line.slice(end + 1);
    } else {
      const space = line.search(/\s/);
      if (space < 0) continue;
      pattern = line.slice(0, space);
      rest = line.slice(space);
    }
    if (pattern.startsWith('!') || /[\r\n]/.test(pattern)) continue;
    if (rest.split(/\s+/).includes('filter=lfs')) patterns.push(pattern);
  }
  return patterns;
}

/** Read the work tree's root `.gitattributes`; a missing file has no LFS patterns, and an unreadable one is logged and read as none. */
export async function readLfsPatterns(workTree: string): Promise<string[]> {
  const file = path.join(workTree, '.gitattributes');
  try {
    return parseLfsPatterns(await fs.promises.readFile(file, 'utf8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    if (code === 'EISDIR' || code === 'EACCES' || code === 'EPERM') {
      log('[Checkpoints] %s is unreadable (%s); no LFS patterns are excluded', file, code);
      return [];
    }
    throw err;
  }
}

/** The full `info/exclude` of a folder repo: the static set, then the generated LFS, size and embedded-repository sections. */
export function buildExcludeFile(
  staticPatterns: readonly string[],
  lfsPatterns: readonly string[],
  sizePaths: readonly string[],
  embeddedRepos: readonly string[],
): string {
  return (
    [
      ...staticPatterns,
      LFS_SECTION,
      ...lfsPatterns,
      SIZE_SECTION,
      ...sizePaths.map(excludeLineForPath),
      EMBEDDED_SECTION,
      ...embeddedRepos.map((dir) => `${excludeLineForPath(dir)}/`),
    ].join('\n') + '\n'
  );
}

/** Snapshot commit message: a subject, then one trailer per skipped path and LFS pattern. */
export function buildSnapshotMessage(subject: string, skipPaths: readonly string[], lfsPatterns: readonly string[]): string {
  const trailers = [...skipPaths.map((p) => `${SKIP_PATH_TRAILER}${JSON.stringify(p)}`), ...lfsPatterns.map((p) => `${SKIP_PATTERN_TRAILER}${p}`)];
  return trailers.length > 0 ? `${subject}\n\n${trailers.join('\n')}\n` : `${subject}\n`;
}

/** The paths and patterns a snapshot commit recorded as skipped; legacy commits record nothing. A malformed path trailer throws. */
export function skipsFromCommitMessage(message: string): { paths: string[]; patterns: string[] } {
  const paths: string[] = [];
  const patterns: string[] = [];
  for (const line of message.split('\n')) {
    if (line.startsWith(SKIP_PATH_TRAILER)) {
      const value: unknown = JSON.parse(line.slice(SKIP_PATH_TRAILER.length));
      if (typeof value !== 'string') throw new Error(`malformed skip trailer: ${line}`);
      paths.push(value);
    } else if (line.startsWith(SKIP_PATTERN_TRAILER)) {
      patterns.push(line.slice(SKIP_PATTERN_TRAILER.length));
    }
  }
  return { paths, patterns };
}

export interface SizedPath {
  readonly path: string;
  readonly bytes: number;
}

/** A file or link as lstat found it: its size, how many names the file has, and whether it is a link. */
export interface StatedFile {
  readonly bytes: number;
  readonly names: number;
  readonly link: boolean;
}

/** What `statFiles` read: each file and link, the paths gone (or no longer below a folder), and the paths it could not read. */
export interface StatedFiles {
  readonly files: ReadonlyMap<string, StatedFile>;
  readonly missing: ReadonlySet<string>;
  readonly unreadable: readonly string[];
}

// lstat calls one listing makes at once
const LSTAT_CONCURRENCY = 64;

// Paths judged between turns of the event loop.
const PATHS_PER_TURN = 4096;

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Calls `visit` on each of `items` in order, the event loop given a turn every PATHS_PER_TURN of them. */
export async function eachInTurns<T>(items: Iterable<T>, visit: (item: T) => void): Promise<void> {
  let count = 0;
  for (const item of items) {
    if (++count % PATHS_PER_TURN === 0) await turn();
    visit(item);
  }
}

/** Of `items`, those `keep` holds, in order (`eachInTurns`). */
export async function filterInTurns<T>(items: Iterable<T>, keep: (item: T) => boolean): Promise<T[]> {
  const kept: T[] = [];
  await eachInTurns(items, (item) => {
    if (keep(item)) kept.push(item);
  });
  return kept;
}

/** Runs `work` over `items`, at most LSTAT_CONCURRENCY at once. */
async function bounded<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(LSTAT_CONCURRENCY, items.length) }, worker));
}

/**
 * lstat every path (relative to `workTree`) with bounded concurrency, so a link counts as the link, never as its target. A folder
 * or another type of entry is in none of the three.
 */
export async function statFiles(workTree: string, relPaths: Iterable<string>): Promise<StatedFiles> {
  const files = new Map<string, StatedFile>();
  const missing = new Set<string>();
  const unreadable: string[] = [];
  await bounded([...new Set(relPaths)], async (rel) => {
    try {
      const stat = await fs.promises.lstat(path.join(workTree, rel));
      if (stat.isFile() || stat.isSymbolicLink()) files.set(rel, { bytes: stat.size, names: stat.nlink, link: stat.isSymbolicLink() });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') missing.add(rel);
      else if (code !== undefined) unreadable.push(rel);
      else throw err;
    }
  });
  return { files, missing, unreadable };
}

/** The files and links among `relPaths` with their sizes; one that cannot be read is logged and left out. */
export async function lstatFiles(workTree: string, relPaths: Iterable<string>): Promise<SizedPath[]> {
  const stated = await statFiles(workTree, relPaths);
  for (const rel of stated.unreadable) log('[Checkpoints] cannot stat %s; left out of the size check', rel);
  return [...stated.files].map(([rel, { bytes }]) => ({ path: rel, bytes }));
}

/** What lstat found at a path; `unreadable` where it could not tell. */
export type EntryKind = 'file' | 'folder' | 'link' | 'other' | 'unreadable';

/**
 * Each of `relPaths` (below `workTree`, `/`-separated) that exists now, by what lstat finds there, read LSTAT_CONCURRENCY at a time.
 * On Windows a folder that does not resolve to itself (`resolvesInPlace`) is a link, and one whose folder's real path cannot be
 * read is unreadable; junctions lead only from folders, so a file needs no such check.
 */
export async function lstatKinds(workTree: string, relPaths: Iterable<string>): Promise<Map<string, EntryKind>> {
  const kinds = new Map<string, EntryKind>();
  const reals = new Map<string, Promise<string | undefined>>();
  const realOf = (abs: string): Promise<string | undefined> => {
    let real = reals.get(abs);
    if (real === undefined) reals.set(abs, (real = realFolder(abs)));
    return real;
  };
  const folderKind = async (abs: string): Promise<EntryKind> => {
    if (process.platform !== 'win32') return 'folder';
    const parentReal = await realOf(path.dirname(abs));
    if (parentReal === undefined) return 'unreadable';
    return (await resolvesInPlace(parentReal, path.basename(abs), abs)) ? 'folder' : 'link';
  };
  await bounded([...new Set(relPaths)], async (rel) => {
    try {
      const abs = path.join(workTree, rel);
      const stat = await fs.promises.lstat(abs);
      kinds.set(rel, stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? await folderKind(abs) : stat.isFile() ? 'file' : 'other');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === undefined) throw err;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') kinds.set(rel, 'unreadable');
    }
  });
  return kinds;
}

/**
 * Of `candidates` (each a path below `workTree`, `/`-separated, with the spellings a key match says it may share a file with), the
 * paths that name one file with one of their spellings (`sameFile`), read LSTAT_CONCURRENCY at a time.
 */
export async function sameFileAsOneOf(workTree: string, candidates: ReadonlyArray<readonly [string, readonly string[]]>): Promise<Set<string>> {
  const same = new Set<string>();
  await bounded(candidates, async ([rel, spellings]) => {
    for (const other of spellings) {
      if (other !== rel && (await sameFile(path.join(workTree, rel), path.join(workTree, other)))) {
        same.add(rel);
        return;
      }
    }
  });
  return same;
}

/** What lstat finds at a path, `<kind>:<identity, size and times>`, which changes whenever anything replaces or writes it. */
export type Stamp = string;

/** The kind a stamp records: `file`, `folder`, `link`, `other`, or `unreadable` where lstat could not tell. */
export const stampKind = (stamp: Stamp): string => stamp.slice(0, stamp.indexOf(':'));

/** Each of `relPaths` (below `workTree`, `/`-separated) that exists now, by its stamp, read LSTAT_CONCURRENCY at a time. */
export async function lstatStamps(workTree: string, relPaths: Iterable<string>): Promise<Map<string, Stamp>> {
  const stamps = new Map<string, Stamp>();
  await bounded([...new Set(relPaths)], async (rel) => {
    try {
      const stat = await fs.promises.lstat(path.join(workTree, rel), { bigint: true });
      const kind = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : 'other';
      stamps.set(rel, `${kind}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === undefined) throw err;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') stamps.set(rel, 'unreadable:');
    }
  });
  return stamps;
}

/** A link, or a folder that could not be read, on the way to a path. */
export interface OnTheWay {
  // the link or the folder, relative to the work tree
  readonly at: string;
  readonly unchecked: boolean;
}

/**
 * Of `relPaths` (below `workTree`, `/`-separated), each that a link or junction lies on the way to, or a folder on its way that
 * could not be read, by the first such folder from the tree; with `paths` each path that is itself a link too. Each folder is read
 * once (`lstatKinds`); a folder or path that is gone is no link.
 */
export async function linksOnTheWay(workTree: string, relPaths: readonly string[], options: { paths?: boolean } = {}): Promise<Map<string, OnTheWay>> {
  const read = new Set<string>();
  // each folder once: one already read has its own folders read too
  await eachInTurns(relPaths, (rel) => {
    for (let cut = rel.lastIndexOf('/'); cut > 0 && !read.has(rel.slice(0, cut)); cut = rel.lastIndexOf('/', cut - 1)) read.add(rel.slice(0, cut));
    if (options.paths) read.add(rel);
  });
  const kinds = await lstatKinds(workTree, read);
  const found = new Set([...kinds].filter(([, kind]) => kind === 'link' || kind === 'unreadable').map(([at]) => at));
  const onTheWay = new Map<string, OnTheWay>();
  if (found.size === 0) return onTheWay;
  await eachInTurns(relPaths, (rel) => {
    for (let cut = rel.indexOf('/'); ; cut = rel.indexOf('/', cut + 1)) {
      const at = cut < 0 ? rel : rel.slice(0, cut);
      if ((cut >= 0 || options.paths) && found.has(at)) {
        onTheWay.set(rel, { at, unchecked: kinds.get(at) === 'unreadable' });
        break;
      }
      if (cut < 0) break;
    }
  });
  return onTheWay;
}

/** Split a NUL-terminated git listing. */
export function splitNul(stdout: string): string[] {
  return stdout.split('\0').filter((p) => p.length > 0);
}

const CATEGORY_SET = new Set(CATEGORY_CHECKPOINT_EXCLUDES);

export function isCategoryPattern(pattern: string): boolean {
  return CATEGORY_SET.has(pattern);
}

const fold = (s: string, ignoreCase: boolean): string => (ignoreCase ? s.toLowerCase() : s);

/**
 * The category pattern matching `relPath`. Every category pattern is `*.<ext>` (the last component's
 * suffix) or `<name>/` (a directory component), which is all this matcher implements.
 */
export function categoryPatternFor(relPath: string, ignoreCase: boolean): string | null {
  const parts = fold(relPath, ignoreCase).split('/');
  const base = parts[parts.length - 1]!;
  const dirs = new Set(parts.slice(0, -1));
  for (const pattern of CATEGORY_CHECKPOINT_EXCLUDES) {
    const p = fold(pattern, ignoreCase);
    if (p.startsWith('*.') ? base.endsWith(p.slice(1)) : dirs.has(p.slice(0, -1))) return pattern;
  }
  return null;
}

// `target` relative to `folder` with `/` separators, as `target` spells it, when it lies in it ('' when it is the folder), names
// compared as the gate compares them (`CASELESS`).
function within(folder: string, target: string): string | undefined {
  const rel = path.relative(fold(folder, CASELESS), fold(target, CASELESS));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
  if (rel === '') return '';
  const segments = path.resolve(target).split(path.sep);
  return segments.slice(segments.length - rel.split(path.sep).length).join('/');
}

const WHOLE_TREE: OwnFile = { path: '', siblings: false };

/** A path as written and as it resolves through links. */
interface Placed {
  readonly spelled: string;
  readonly resolved: string;
}

const FORMS = ['spelled', 'resolved'] as const;

type Form = (typeof FORMS)[number];

/** `p` as it resolves, a mapped or subst drive letter followed to the folder it opens. */
const resolvedPath = (p: string, queries: PathQueries): string => canonicalPath(p, queries, placementThroughDrives);

/** Each of `paths` as `Placed`, its reads made off the host thread. */
function placedForms(paths: readonly string[]): Promise<Placed[]> {
  return placedReads().settleInWaves(paths.map((p) => (queries: PathQueries) => ({ spelled: path.resolve(p), resolved: resolvedPath(p, queries) })));
}

/** The credential and state entries of the control-file registry as they are now; authority files stay checkpointed. */
async function ownEntries(): Promise<ControlEntry[]> {
  try {
    return (await controlRegistry()).filter((entry) => entry.class !== 'authority');
  } catch (err) {
    throw new Error(`Damocles could not list its own files, so no checkpoint captures or restores anything: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** An absolute path with its key folded as the gate compares names, so a comparison of two costs no `path.relative`. */
interface Keyed {
  readonly at: string;
  readonly key: string;
}

const keyed = (p: string): Keyed => {
  const at = path.resolve(p);
  return { at, key: fold(at, CASELESS) };
};

/** `target` relative to `folder` with `/` separators, as `target` spells it, when it lies in it ('' when it is the folder). */
function relIn(folder: Keyed, target: Keyed): string | undefined {
  if (target.key === folder.key) return '';
  const prefix = folder.key.endsWith(path.sep) ? folder.key : `${folder.key}${path.sep}`;
  if (!target.key.startsWith(prefix)) return undefined;
  const depth = target.key.slice(prefix.length).split(path.sep).length;
  const segments = target.at.split(path.sep);
  return segments.slice(segments.length - depth).join('/');
}

/** An entry's path in one form, with its folder and its folded name, read once per call. */
interface EntryForm {
  readonly at: Keyed;
  readonly parent: Keyed;
  readonly name: string;
}

const entryForm = (p: string): EntryForm => {
  const at = keyed(p);
  return { at, parent: keyed(path.dirname(at.at)), name: fold(path.basename(at.at), CASELESS) };
};

/**
 * The entry at `at` as it lies in `tree`, both in one form. A tree in a folder entry, unless `exempt` or below a path the entry
 * leaves to another entry (`excepted`), or below a name a siblings entry covers, is covered whole; a path the entry leaves out
 * below a folder entry in the tree stays out with it.
 */
function ownIn(tree: Keyed, entry: ControlEntry, at: EntryForm, exempt: boolean): OwnFile | undefined {
  const rel = relIn(tree, at.at);
  if (rel !== undefined) return rel === '' ? WHOLE_TREE : { path: rel, siblings: entry.extent === 'siblings' };
  if (entry.extent === 'folder') {
    const below = relIn(at.at, tree);
    return below === undefined || exempt || excepted(entry, below) ? undefined : WHOLE_TREE;
  }
  if (entry.extent === 'file') return undefined;
  const first = relIn(at.parent, tree)?.split('/')[0];
  return first !== undefined && fold(first, CASELESS).startsWith(at.name) ? WHOLE_TREE : undefined;
}

/** Each own file once, without one that another, not a siblings entry, already covers. */
function outermost(found: readonly OwnFile[]): OwnFile[] {
  const key = (own: OwnFile): string => fold(own.path, CASELESS);
  const unique = [...new Map(found.map((own) => [`${own.siblings}\0${key(own)}`, own])).values()];
  return unique.filter((own) => !unique.some((other) => other !== own && !other.siblings && (key(other) === '' ? key(own) !== '' : key(own).startsWith(`${key(other)}/`))));
}

/** Damocles' own paths in a work tree (`ownPathsIn`). */
export interface OwnPaths {
  readonly own: readonly OwnFile[];
}

/**
 * Damocles' own paths in `workTree`, read now: its data root `DAMOCLES_HOME_DIR`, which holds its checkpoint repos, and each
 * credential and state entry of the control-file registry (`controlRegistry`), by its extent, as the work tree and each of
 * them are spelled and as both resolve. A tree in the data root or in a folder entry is covered whole, except a chat worktree
 * (`<worktrees root>/<project>/<id>`) and a design folder (`<designs folder>/<chat id>/<name>`), which lie there and are
 * checkpointed. Throws when the registry cannot be read.
 */
export async function ownPathsIn(workTree: string): Promise<OwnPaths> {
  const entries: ControlEntry[] = [{ path: DAMOCLES_HOME_DIR, class: 'state', extent: 'folder' }, ...await ownEntries()];
  const [tree, worktrees, designs, ...placed] = await placedForms([workTree, WORKTREES_ROOT_DIR, DAMOCLES_DESIGNS_DIR, ...entries.map((entry) => entry.path)]);
  const keyedForms = (p: Placed): Record<Form, Keyed> => ({ spelled: keyed(p.spelled), resolved: keyed(p.resolved) });
  const [trees, worktreeRoots, designRoots] = [keyedForms(tree!), keyedForms(worktrees!), keyedForms(designs!)];
  const entryForms = placed.map((p): Record<Form, EntryForm> => ({ spelled: entryForm(p.spelled), resolved: entryForm(p.resolved) }));
  // the own files in or at folder `at`, every path in one form
  const ownAt = (at: Keyed, form: Form): OwnFile[] => {
    const [project, worktree] = relIn(worktreeRoots[form], at)?.split('/') ?? [];
    const [chatId, name] = relIn(designRoots[form], at)?.split('/') ?? [];
    const exempt = (project !== undefined && isWorktreeId(worktree)) || (chatId !== undefined && name !== undefined && pageFolderId(chatId, name) !== undefined);
    return entries.flatMap((entry, k) => ownIn(at, entry, entryForms[k]![form], exempt) ?? []);
  };
  return { own: outermost(FORMS.flatMap((form) => ownAt(trees[form], form))) };
}

/**
 * Damocles' own files in `workTree` (`ownPathsIn`): no snapshot lists or holds them and no restore writes or deletes them. Throws
 * when the registry cannot be read, so no operation runs without them.
 */
export async function ownFilesIn(workTree: string): Promise<OwnFile[]> {
  return [...(await ownPathsIn(workTree)).own];
}

/**
 * Why a project folder takes no checkpoints, or undefined: it is home-wide (`isHomeWideFolder`), or Damocles' own files cover
 * it whole (`ownPathsIn`), so a checkpoint of it would hold nothing. Throws when the registry cannot be read.
 */
export async function projectCheckpointsOff(folder: string, home: string): Promise<ProjectCheckpointsOff | undefined> {
  if (isHomeWideFolder(folder, home)) return 'home-folder';
  return (await ownPathsIn(folder)).own.some((own) => own.path === '') ? 'state-folder' : undefined;
}

/** What `linkedOwnFiles` found: every own file, and of them those that could not be read or checked. */
export interface LinkedOwnFiles {
  readonly own: readonly OwnFile[];
  readonly unchecked: readonly string[];
}

/**
 * Of the files `stated` read below `workTree`, each with another name that shares its content with a credential or state file
 * (`ControlIndex.linkedEntry`, the gate's own answer), and each that could not be read or checked, such as one whose credential
 * table is still being built, which is logged by its path: own files a checkpoint never captures, restores or deletes. Throws when
 * the registry cannot be read.
 */
export async function linkedOwnFiles(workTree: string, stated: StatedFiles): Promise<LinkedOwnFiles> {
  const candidates = [...stated.files].filter(([, file]) => file.names > 1).map(([rel]) => rel);
  const unchecked = [...stated.unreadable];
  const linked: string[] = [];
  if (candidates.length > 0) {
    const reads = placedReads(credentialLinkReads());
    let index: ControlIndex;
    try {
      index = await ControlIndex.load(workTree, { entries: reads });
    } catch (err) {
      throw new Error(`Damocles could not list its own files, so no checkpoint captures or restores anything: ${err instanceof Error ? err.message : String(err)}`);
    }
    await bounded(candidates, async (rel) => {
      try {
        const match = await reads.settle((queries) => index.reading(queries).linkedEntry(path.join(workTree, rel)));
        if (match === undefined || match.class === 'authority') return;
        // a credential table being read, remote, oversized or unplaced cannot tell yet whether the file is one
        if (match.indexing === true || match.undecided !== undefined) unchecked.push(rel);
        else linked.push(rel);
      } catch {
        unchecked.push(rel);
      }
    });
  }
  for (const rel of unchecked) log('[Checkpoints] %s could not be checked for another name, so no checkpoint captures, restores or deletes it', rel);
  return { own: [...linked, ...unchecked].sort().map((rel): OwnFile => ({ path: rel, siblings: false })), unchecked: unchecked.sort() };
}

/**
 * Of `relPaths` (below `workTree`, `/`-separated), each in one of `ownFiles` as the file system places it: the deepest folder on
 * its way that exists, read by its real path, then the rest as spelled. A short name (`DAMOCL~1`), a case or normalization the
 * volume folds and a link to an own folder all name it there. A path whose folder resolves outside the tree is left to the check
 * of links on the way.
 */
export async function ownByPlace(workTree: string, relPaths: readonly string[], ownFiles: readonly OwnFile[], ignoreCase: boolean): Promise<Set<string>> {
  const own = new Set<string>();
  if (ownFiles.length === 0 || relPaths.length === 0) return own;
  const isOwn = ownFileMatcher(ownFiles, ignoreCase);
  const treeReal = await realFolder(workTree);
  if (treeReal === undefined) return own;
  const reals = new Map<string, Promise<string | undefined>>();
  const realOf = (rel: string): Promise<string | undefined> => {
    let real = reals.get(rel);
    if (real === undefined) reals.set(rel, (real = realFolder(path.join(workTree, rel))));
    return real;
  };
  await bounded(relPaths, async (rel) => {
    for (let cut = rel.lastIndexOf('/'); cut > 0; cut = rel.lastIndexOf('/', cut - 1)) {
      const real = await realOf(rel.slice(0, cut));
      if (real === undefined) continue;
      const placed = path.relative(treeReal, real);
      if (placed === '..' || placed.startsWith(`..${path.sep}`) || path.isAbsolute(placed)) return;
      const canonical = [...(placed === '' ? [] : placed.split(path.sep)), rel.slice(cut + 1)].join('/');
      if (isOwn(canonical)) own.add(rel);
      return;
    }
  });
  return own;
}

/**
 * Whether `folder` is `home`, holds it, is a filesystem or drive root, or is the mount point of a whole file system
 * (`isWholeFileSystemMount`), as both are spelled or as both resolve: a checkpoint of it would snapshot a whole profile or disk,
 * so it takes none. A subst or mapped drive letter's root is judged as the folder Windows sends its paths to.
 */
export function isHomeWideFolder(folder: string, home: string): boolean {
  return homeWide(folder, home, new Set());
}

// `seen`: the drive letters already followed, so letters pointing at each other end as drive roots.
function homeWide(folder: string, home: string, seen: Set<string>): boolean {
  const spelled = path.resolve(folder);
  if (within(spelled, path.resolve(home)) !== undefined || isRootOf(spelled, home, seen)) return true;
  const queries = placedReads().queries;
  const resolved = resolvedPath(folder, queries);
  if (within(resolved, resolvedPath(home, queries)) !== undefined || isRootOf(resolved, home, seen)) return true;
  return isWholeFileSystemMount([spelled, resolved]);
}

// Whether `folder` is a filesystem or drive root, a subst or mapped letter's judged as its target (`homeWide`).
function isRootOf(folder: string, home: string, seen: Set<string>): boolean {
  if (path.parse(folder).root !== folder) return false;
  if (process.platform !== 'win32' || !/^[A-Za-z]:\\$/.test(folder)) return true;
  const letter = folder[0]!.toUpperCase();
  if (seen.has(letter)) return true;
  let target: string | null;
  try {
    target = mappedDrivePath(folder);
  } catch (err) {
    log('[Checkpoints] cannot read where drive %s leads (%s); it counts as a drive root', folder, err instanceof Error ? err.message : String(err));
    return true;
  }
  // a local volume, or a device path that names no folder to judge
  if (target === null || target.startsWith('\\\\?\\')) return true;
  return homeWide(target, home, new Set([...seen, letter]));
}

/** The exclude line for an own file (`ownFilesIn`): it and everything below it, and for `siblings` each name beside it starting with its name. */
export function ownFileExcludeLine(own: OwnFile): string {
  if (own.path === '') return '/*';
  return own.siblings ? `${excludeLineForPath(own.path)}*` : excludeLineForPath(own.path);
}

/** Whether a security exclude (`.git` anywhere, or an anchored `.damocles` settings path) covers `relPath`. */
export function isSecurityExcluded(relPath: string, ignoreCase: boolean): boolean {
  const rel = fold(relPath, ignoreCase);
  const parts = rel.split('/');
  for (const pattern of SECURITY_CHECKPOINT_EXCLUDES) {
    const p = fold(pattern, ignoreCase);
    if (p.includes('/') ? rel === p || rel.startsWith(`${p}/`) : parts.includes(p)) return true;
  }
  return false;
}

/** One thing a snapshot left out; `pattern` is the exclude line that matched, when the folder's rules name one. */
export interface SkipItem {
  readonly path: string;
  readonly bytes: number | null;
  readonly reason: SkipReason;
  readonly pattern: string | null;
}

/**
 * Summarise what a snapshot left out, and the full list its manifest stores. The first item for a path
 * wins. A directory (path ending in `/`, `bytes` null) counts once and adds no bytes.
 */
export function summarizeSkipped(items: readonly SkipItem[]): { summary: Omit<SkippedSummary, 'manifest'>; files: SkippedFile[] } {
  const seen = new Set<string>();
  const files: SkippedFile[] = [];
  const byReason: { -readonly [R in SkipReason]?: SkippedTally } = {};
  const patterns = new Map<string, SkippedPattern>();
  let totalBytes = 0;
  for (const item of items) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    const bytes = item.bytes ?? 0;
    files.push({ path: item.path, bytes: item.bytes, reason: item.reason });
    totalBytes += bytes;
    const tally = byReason[item.reason] ?? { count: 0, bytes: 0 };
    byReason[item.reason] = { count: tally.count + 1, bytes: tally.bytes + bytes };
    if (item.pattern !== null && (item.reason === 'category' || item.reason === 'lfs')) {
      const key = `${item.reason}\0${item.pattern}`;
      const entry = patterns.get(key) ?? { pattern: item.pattern, reason: item.reason, count: 0, bytes: 0 };
      patterns.set(key, { ...entry, count: entry.count + 1, bytes: entry.bytes + bytes });
    }
  }
  return { summary: { totalCount: files.length, totalBytes, byReason, patterns: [...patterns.values()] }, files };
}
