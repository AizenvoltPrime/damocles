import { isUtf8 } from 'buffer';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { log } from '../../logger';
import { gitExecutable } from '../../git-executable';
import { windowsSystemTool } from '../../system-tools';
import { folderKey } from '../../workspace-folders/folder-key';
import { writeFileAtomic, writeFileAtomicIfChanged } from './atomic-write';
import { exec, execSafe, ExecExitError, type TrackChild } from './exec';
import { LockWaitAbortedError, pidAlive, withRepoLock, type LockOptions } from './lock';
import { CASELESS } from '../../control-files';
import { nameKey } from '../../name-case';
import { parseDiffStats } from './diff-parser';
import {
  buildExcludeFile,
  buildSnapshotMessage,
  categoryPatternFor,
  eachInTurns,
  excludeLineForPath,
  filterInTurns,
  isCategoryPattern,
  isSecurityExcluded,
  linkedOwnFiles,
  linksOnTheWay,
  lstatFiles,
  lstatKinds,
  lstatStamps,
  type OnTheWay,
  ownByPlace,
  ownFileExcludeLine,
  ownFileMatcher,
  ownFilesIn,
  type OwnFile,
  readLfsPatterns,
  sameFileAsOneOf,
  skipsFromCommitMessage,
  splitNul,
  type Stamp,
  stampKind,
  statFiles,
  type StatedFile,
  summarizeSkipped,
  type SizedPath,
  type SkipItem,
} from './exclusions';
import { CHECKPOINT_EXCLUDE_VERSION_KEY, FOLDER_CHECKPOINT_EXCLUDE_SET, isHexCommit } from './types';
import type { CheckpointExcludeSet, ExecEnv, FileChange, LinkLeft, SafeCheckoutResult, SkippedFile, SkippedSummary } from './types';
import { listWorkTree, type WorkTreeListing } from './work-tree-listing';

/** Identity stamped on every checkpoint commit — purely cosmetic; these repos are never pushed. */
const COMMITTER_EMAIL = 'checkpoints@damocles.local';
const COMMITTER_NAME = 'Damocles Checkpoints';

/**
 * Config forced on every invocation against a checkpoint repo, and on the rewind preview. No line-ending
 * rewriting and no path quoting; executable bits are tracked except on win32, where the file system has
 * none, and a link a checkpoint holds is checked out as a link except on win32, where it is a file. The
 * user's global excludes, fsmonitor daemon and hooks never apply: snapshots and restores must not depend
 * on the machine, and an `update-ref` must not run a `reference-transaction` hook.
 */
export const PORTABLE_CONFIG: readonly string[] = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.safecrlf=false',
  ...(process.platform === 'win32' ? ['-c', 'core.filemode=false'] : []),
  '-c',
  `core.symlinks=${process.platform === 'win32' ? 'false' : 'true'}`,
  '-c',
  'core.quotepath=false',
  '-c',
  'core.longpaths=true',
  '-c',
  'core.excludesFile=',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
];

/**
 * Stage every blob over one byte straight into one pack per `add` instead of one loose object file
 * each, which costs about 5 ms per file on Windows. Only ever passed to `add` and `update-index`: set in
 * the repo config it would also switch off delta compression when gc repacks.
 */
export const BULK_ADD_CONFIG: readonly string[] = ['-c', 'core.bigFileThreshold=1'];

/**
 * `$GIT_DIR/info/attributes` of a folder repo, the highest-precedence attributes: the project's
 * `.gitattributes` never converts line endings, expands `$Id$` or runs a filter on a snapshot or a
 * restore, so both are byte-exact. `diff` is left alone so numstat still counts lines.
 */
export const FOLDER_REPO_ATTRIBUTES = '* -text -eol -ident -filter -working-tree-encoding\n';

/** The size state records every file over this many bytes, the smallest cap `maxFileSizeMB` allows. */
const SIZE_FLOOR_BYTES = 1024 * 1024;

/** A folder repo with this many packs gets a geometric repack after its next snapshot. */
export const PACK_COUNT_LIMIT = 50;

/** Registry of git processes spawned under the folder lock, one file per pid (`clearStaleGitLocks`). */
const GIT_PROCS_DIR = 'git-procs';

/** No checkpoint git command runs this long, so an older registry entry names a reused pid. */
const GIT_PROC_MAX_AGE_MS = 24 * 3_600_000;

/** Git lock files that only a command under the folder lock creates, relative to the git dir. */
const FOLDER_LOCKED_GIT_FILES = ['packed-refs.lock', 'HEAD.lock', 'config.lock', 'shallow.lock', 'gc.pid'];

const INIT_TMP_PREFIX = '.git-init-';

/** Repos whose geometric repack is running in this process. */
const consolidating = new Set<string>();

/**
 * The folder repo's record of file sizes: every file seen over `floorBytes`, so the size section for any
 * cap at or above the floor is derived without a rescan, and the embedded repositories that have no commit.
 */
interface SizeState {
  readonly floorBytes: number;
  readonly files: ReadonlyMap<string, number>;
  readonly embedded: readonly string[];
  // `attributesStamp` as the last stage of the shared index read it
  readonly attributes: string | undefined;
}

/** What `stageSnapshot` staged into the shared index and what it left out. */
export interface StagedSnapshot {
  readonly sizeSkips: readonly SizedPath[];
  readonly lfsPatterns: readonly string[];
  readonly files: number;
  // the project's tracked files the stage left out
  readonly trackedSkips: readonly SkipItem[];
  // what the listing's ignore rules left out, each folder with a '/' after it
  readonly ignored: readonly string[];
  // what could not be read or checked: files, names that are not valid text, folders that could not be listed (with a '/')
  readonly unreadable: readonly SkipItem[];
  // the files sharing a credential or state file's content, or that could not be read or checked
  readonly leftOut: readonly OwnFile[];
  // of `leftOut`, the files that could not be read or checked
  readonly unchecked: readonly string[];
}

/** What `stageTree` staged into an index, read from one listing of the work tree. */
interface StagedTree {
  readonly listing: WorkTreeListing;
  // the index's paths once staged
  readonly indexed: ReadonlySet<string>;
  // the files and links read during the stage: new to the index, changed in it, tracked by the project, or asked for
  readonly stated: ReadonlyMap<string, StatedFile>;
  // listed files over the cap, which the index never holds
  readonly overCap: readonly SizedPath[];
  // files sharing a credential or state file's content (`linkedOwnFiles`), or that could not be read or checked, git's add included
  readonly leftOut: readonly OwnFile[];
  // of `leftOut`, those that could not be read or checked
  readonly unchecked: readonly string[];
  // the project's tracked files the listing left out and the index holds all the same
  readonly tracked: ReadonlySet<string>;
  readonly trackedSkips: readonly SkipItem[];
  // repositories in the tree with no commit, which no index can hold
  readonly embedded: readonly string[];
  // `attributesStamp` as this stage read it
  readonly attributes: string;
}

/** Off Windows git stores a link as a link; Git for Windows takes a junction for a folder, so there no link is staged. */
const STAGES_LINKS = process.platform !== 'win32';

/** Matches the `core.ignorecase` a folder repo is created with, and the gate's case rule its own-file rule follows. */
const IGNORE_CASE = CASELESS;

/** A path as a key the spellings the volume opens as it share (`nameKey`). */
const key = (rel: string): string => nameKey(rel, IGNORE_CASE);

const parentOf = (rel: string): string => rel.slice(0, Math.max(0, rel.lastIndexOf('/')));

/** Whether a path is, or lies below, one of `folders`, names compared by `key`. */
function within(folders: Iterable<string>): (rel: string) => boolean {
  const keys = new Set([...folders].map(key));
  return (rel) => {
    if (keys.size === 0) return false;
    for (let at = key(rel); at !== ''; at = parentOf(at)) if (keys.has(at)) return true;
    return false;
  };
}

/** Whether a path is, or lies below, a folder `listing` left out whole: an ignored folder, a repository, one it could not list. */
function leftWhole(listing: WorkTreeListing): (rel: string) => boolean {
  return within([...listing.ignored.filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1)), ...listing.repositories, ...listing.unreadable]);
}

// One `ls-files -s -z` entry: `<mode> <oid> <stage>\t<path>`.
interface IndexEntry {
  readonly mode: string;
  readonly oid: string;
  readonly line: string;
}

function indexEntries(lines: readonly string[]): Map<string, IndexEntry> {
  const entries = new Map<string, IndexEntry>();
  for (const line of lines) {
    const tab = line.indexOf('\t');
    const [mode, oid] = line.slice(0, tab).split(' ');
    entries.set(line.slice(tab + 1), { mode: mode!, oid: oid!, line });
  }
  return entries;
}

/**
 * Git output split at `separator` into its records that are valid UTF-8, decoded, and the others as git wrote them. An older
 * `add -A` snapshot stored names that are not valid text, which decode to U+FFFD and so match no path; only their bytes name them.
 */
function textRecords(bytes: Buffer, separator: number): { readonly records: string[]; readonly invalid: Buffer[] } {
  const records: string[] = [];
  const invalid: Buffer[] = [];
  for (let start = 0; start < bytes.length; ) {
    const end = bytes.indexOf(separator, start);
    const record = bytes.subarray(start, end < 0 ? bytes.length : end);
    start = end < 0 ? bytes.length : end + 1;
    if (record.length === 0) continue;
    if (isUtf8(record)) records.push(record.toString('utf8'));
    else invalid.push(record);
  }
  return { records, invalid };
}

const nulBytes = (names: readonly Buffer[]): Buffer => Buffer.concat(names.flatMap((name) => [name, Buffer.from([0])]));

const LINK_MODE = '120000';

/** What `checkIgnore` puts before each path it gives git, and git echoes back. */
const CHECKED_PREFIX = './';
const echoedPath = (echoed: string): string => echoed.slice(CHECKED_PREFIX.length);

/** The empty blob's id, which an index entry entered by name before git reads its file holds (`addByName`). */
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** Whether git holds `entry` as a link, so a link at its path is the entry itself rather than a way out of the tree. */
const heldAsLink = (entry: { readonly mode: string } | undefined): boolean => STAGES_LINKS && entry?.mode === LINK_MODE;

interface Blob {
  readonly mode: string;
  readonly oid: string;
}

/** A path an index and a tree differ at: its entry in the tree (`target`) and in the index, either absent. */
interface IndexChange {
  readonly target: Blob | undefined;
  readonly index: Blob | undefined;
}

// `diff-index -z --cached <tree>` raw records: `:<tree mode> <index mode> <tree oid> <index oid> <status>`, then the path.
function indexChanges(stdout: string): Map<string, IndexChange> {
  const entry = (mode: string, oid: string): Blob | undefined => (/^0+$/.test(mode) ? undefined : { mode, oid });
  const changes = new Map<string, IndexChange>();
  const fields = stdout.split('\0');
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [targetMode, indexMode, targetOid, indexOid] = fields[at]!.slice(1).split(' ');
    changes.set(fields[at + 1]!, { target: entry(targetMode!, targetOid!), index: entry(indexMode!, indexOid!) });
  }
  return changes;
}

// win32 writes a link as a file holding its target (`core.symlinks=false`) and tracks no executable bit, so there the oid alone tells
const sameBlob = (a: Blob, b: Blob): boolean => a.oid === b.oid && (process.platform === 'win32' || a.mode === b.mode);

/**
 * Of `rels`, each naming one file with another spelling in `pool` that shares its key (`sameFileAsOneOf`), since a key match alone
 * does not; none where names compare with case, since a key is then its path.
 */
async function sameAsSpelling(workTree: string, rels: readonly string[], pool: Iterable<string>): Promise<Set<string>> {
  if (!IGNORE_CASE || rels.length === 0) return new Set();
  const spellings = new Map(rels.map((rel) => [key(rel), [] as string[]]));
  await eachInTurns(pool, (p) => spellings.get(key(p))?.push(p));
  return sameFileAsOneOf(workTree, rels.map((rel) => [rel, spellings.get(key(rel))!] as const).filter(([, others]) => others.length > 0));
}

export interface SnapshotResult {
  readonly commit: string;
  readonly files: number;
  readonly skipped: SkippedSummary;
}

/**
 * What one operation captures by: the project's own tracked files, whether LFS classification applies to them, and Damocles'
 * own files in the work tree (`ownFilesIn`) as the operation read them at its start, so an entry the registry gains later
 * reaches the next operation and never changes one halfway.
 */
interface TrackedView {
  readonly paths: ReadonlySet<string>;
  readonly lfsActive: boolean;
  readonly ownFiles: readonly OwnFile[];
  // whether no snapshot ever captures a path, even one the project tracks: a security exclude or one of `ownFiles`
  readonly neverCaptured: (rel: string) => boolean;
}

function neverCapturedBy(ownFiles: readonly OwnFile[]): (rel: string) => boolean {
  const own = ownFileMatcher(ownFiles, IGNORE_CASE);
  return (rel) => isSecurityExcluded(rel, IGNORE_CASE) || own(rel);
}

/** Set the committer identity on a freshly created bare repo. */
async function configureIdentity(gitDir: string): Promise<void> {
  await exec(gitExecutable, [`--git-dir=${gitDir}`, 'config', 'user.email', COMMITTER_EMAIL]);
  await exec(gitExecutable, [`--git-dir=${gitDir}`, 'config', 'user.name', COMMITTER_NAME]);
}

function nulList(paths: Iterable<string>): string {
  return [...paths].map((p) => `${p}\0`).join('');
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The index file of the git repository containing `workTree`, found the way git discovers it: the
 * nearest `.git` directory, or a `.git` file's `gitdir:`. Null when no ancestor has one.
 */
async function projectIndexFile(workTree: string): Promise<string | null> {
  let dir = path.resolve(workTree);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let stat: fs.Stats | null = null;
    try {
      stat = await fs.promises.stat(dotGit);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    }
    if (stat?.isDirectory()) return path.join(dotGit, 'index');
    if (stat?.isFile()) {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.promises.readFile(dotGit, 'utf8'));
      if (match) return path.join(path.resolve(dir, match[1]!), 'index');
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The project's tracked list per work tree, reused while its index file is unchanged. */
const trackedCache = new Map<string, { stamp: string; paths: ReadonlySet<string> }>();

/**
 * Every path the project's own git tracks under `workTree`, relative to it. Read-only: `ls-files` never
 * writes the index or a ref, and fsmonitor stays off. No enclosing repository means an empty set; a
 * failed read is logged and read as empty. Submodule entries are directories, which no caller stages.
 */
async function projectTrackedFiles(workTree: string): Promise<ReadonlySet<string>> {
  const indexFile = await projectIndexFile(workTree);
  if (indexFile === null) return new Set();
  let stamp = `${indexFile}|none`;
  try {
    const stat = await fs.promises.stat(indexFile);
    stamp = `${indexFile}|${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const key = folderKey(workTree);
  const cached = trackedCache.get(key);
  if (cached?.stamp === stamp) return cached.paths;
  let paths: ReadonlySet<string>;
  try {
    paths = new Set(splitNul((await exec(gitExecutable, ['-C', workTree, '-c', 'core.fsmonitor=false', 'ls-files', '-z'], undefined, workTree)).stdout));
  } catch (err) {
    log('[Checkpoints] reading the tracked files of %s failed, so none are captured beyond the exclude rules: %s', workTree, errorText(err));
    return new Set();
  }
  trackedCache.set(key, { stamp, paths });
  return paths;
}

/** The executable name of process `pid`, or null when no such process runs. */
async function processImage(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      return (await fs.promises.readFile(`/proc/${pid}/comm`, 'utf8')).trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
  if (process.platform === 'win32') {
    const out = (await exec(windowsSystemTool('tasklist'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])).stdout;
    const match = /^"([^"]+)","(\d+)"/m.exec(out);
    return match && Number(match[2]) === pid ? match[1]! : null;
  }
  // only macOS and the BSDs get here, and each installs ps at /bin/ps
  const result = await execSafe('/bin/ps', ['-p', String(pid), '-o', 'comm=']);
  return result.ok && result.value.stdout.trim() ? path.basename(result.value.stdout.trim()) : null;
}

/** Whether a registered git child may still be running: its pid is alive and runs a git executable. */
async function gitProcessMayRun(pid: number): Promise<boolean> {
  if (!pidAlive(pid)) return false;
  let image: string | null;
  try {
    image = await processImage(pid);
  } catch (err) {
    log('[Checkpoints] cannot tell what process %d runs, so it counts as a live git: %s', pid, errorText(err));
    return true;
  }
  return image !== null && /^git(\.exe)?$/i.test(image);
}

/**
 * Owns one bare checkpoint repo whose work tree is the user's project directory: a legacy per-session
 * repo or a shared folder repo. Every git call is pinned to that repo via `GIT_DIR`/`GIT_WORK_TREE`/
 * `GIT_INDEX_FILE` and a fixed portable config, and runs with cwd set to the work tree. Mutating
 * operations run inside `withLock` so concurrent sessions and processes never interleave on the index.
 */
export class RepoManager {
  private readonly gitDir: string;
  private readonly workTree: string;
  private readonly repoDir: string;
  private readonly env: ExecEnv;
  /** Set while this instance holds the repo lock: its git children are then registered. */
  private holdsLock = false;
  /** Folder repos capture the project's tracked files; a legacy repo is never widened, so it captures none. */
  private readonly capturesTracked: boolean;
  /** A legacy per-session repo, which is never migrated: no size state is written into it. */
  private readonly legacy: boolean;
  constructor(gitDir: string, indexFile: string, workTree: string, options?: { capturesTracked?: boolean; legacy?: boolean }) {
    this.gitDir = gitDir;
    this.workTree = workTree;
    this.repoDir = path.dirname(gitDir);
    this.env = { GIT_DIR: gitDir, GIT_WORK_TREE: workTree, GIT_INDEX_FILE: indexFile };
    this.capturesTracked = options?.capturesTracked ?? false;
    this.legacy = options?.legacy ?? false;
  }

  /** Run a git subcommand against this repo with the portable config and pinned environment; `dropStdout` keeps none of its output. */
  private git(
    args: string[],
    options?: { input?: string | Buffer; env?: ExecEnv; config?: readonly string[]; cwd?: string; dropStdout?: boolean },
  ): Promise<{ stdout: string; bytes: Buffer; stderr: string }> {
    return exec(
      gitExecutable,
      [...PORTABLE_CONFIG, ...(options?.config ?? []), ...args],
      options?.env ?? this.env,
      options?.cwd ?? this.workTree,
      undefined,
      options?.input,
      this.holdsLock ? this.trackChild : undefined,
      undefined,
      options?.dropStdout,
    );
  }

  /** Register a git child spawned under the lock for as long as it runs; the next holder reads the leftovers. */
  private readonly trackChild: TrackChild = (pid) => {
    const dir = path.join(this.repoDir, GIT_PROCS_DIR);
    const file = path.join(dir, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `${process.pid}\n`);
    return () => {
      try {
        fs.rmSync(file, { force: true });
      } catch (err) {
        log('[Checkpoints] could not deregister git process %d: %s', pid, errorText(err));
      }
    };
  };

  /**
   * Serialize `fn` against this repo's on-disk lock so index/commit operations never interleave. Leftover
   * git locks are cleared first (`clearStaleGitLocks`). `signal` bounds only the wait for the lock.
   */
  withLock<T>(fn: () => Promise<T>, options?: Pick<LockOptions, 'signal'>): Promise<T> {
    return withRepoLock(
      this.repoDir,
      async (hold) => {
        this.holdsLock = true;
        try {
          await this.clearStaleGitLocks(hold.tookOver);
          return await fn();
        } finally {
          this.holdsLock = false;
        }
      },
      options,
    );
  }

  /**
   * Remove git lock files no live git process can hold. Every git command that creates the index,
   * ref, `packed-refs`, `HEAD`, `config` or `shallow` lock of this repo runs under the repo lock, which
   * we now hold, and is registered in `git-procs` while it runs. A holder that released normally awaited
   * all of its children, so a lock file is stale unless a registered child of a dead holder still runs;
   * then nothing is removed. `refs/**.lock` is walked only on evidence of a dead holder: a takeover or a
   * leftover registration.
   */
  private async clearStaleGitLocks(tookOver: boolean): Promise<void> {
    const procsDir = path.join(this.repoDir, GIT_PROCS_DIR);
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(procsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    let deadHolder = tookOver;
    const running: number[] = [];
    for (const name of names) {
      const file = path.join(procsDir, name);
      const pid = Number(name);
      let age: number;
      try {
        age = Date.now() - (await fs.promises.stat(file)).mtimeMs;
      } catch (err) {
        // A git spawned by this instance off the lock (a pack roll-up) deregisters when it exits.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      if (Number.isInteger(pid) && pid > 0 && age < GIT_PROC_MAX_AGE_MS && (await gitProcessMayRun(pid))) {
        running.push(pid);
        continue;
      }
      await fs.promises.rm(file, { force: true });
      deadHolder = true;
    }
    if (running.length > 0) {
      log('[Checkpoints] git processes %s of an earlier lock holder of %s still run; leftover git locks are kept', running.join(', '), this.repoDir);
      return;
    }
    const candidates = [`${this.env.GIT_INDEX_FILE}.lock`, ...FOLDER_LOCKED_GIT_FILES.map((name) => path.join(this.gitDir, name))];
    if (deadHolder) {
      try {
        const refs = await fs.promises.readdir(path.join(this.gitDir, 'refs'), { recursive: true });
        candidates.push(...refs.filter((rel) => rel.endsWith('.lock')).map((rel) => path.join(this.gitDir, 'refs', rel)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    for (const file of candidates) {
      let mtimeMs: number;
      try {
        mtimeMs = (await fs.promises.lstat(file)).mtimeMs;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      await fs.promises.rm(file, { force: true });
      log('[Checkpoints] removed the stale git lock %s (%d s old): no git process that could hold it is running', file, Math.round((Date.now() - mtimeMs) / 1000));
    }
  }

  /** True once `git init --bare` has produced a usable repo (HEAD present). */
  private isInitialized(): boolean {
    return fs.existsSync(path.join(this.gitDir, 'HEAD'));
  }

  /**
   * `ensureReady`, `seedFromSourceRepo` and `checkpoint` build the per-session layout that v2 entries
   * point into. No production path creates one any more; they are kept as the legacy fixture builder.
   *
   * Lazily create a per-session bare repo on first use: `git init --bare`, stamp the committer
   * identity, and write the exclude patterns into `info/exclude`. Idempotent — once the repo exists
   * this only refreshes the exclude file when patterns are supplied.
   *
   * A plain array is written verbatim. A `CheckpointExcludeSet` is version-gated: a repo this call
   * creates is stamped with the set's version and gets `patterns`, and every older repo gets
   * `legacyPatterns`. Widening an existing repo's exclude set is not safe, because a rewind to a
   * checkpoint taken under the older set deletes whatever the newer set started tracking.
   */
  async ensureReady(exclude?: readonly string[] | CheckpointExcludeSet): Promise<void> {
    let created = false;
    if (!this.isInitialized()) {
      await fs.promises.mkdir(this.gitDir, { recursive: true });
      await exec(gitExecutable, ['init', '--bare', this.gitDir]);
      await configureIdentity(this.gitDir);
      await this.tuneForLargeRepos(this.gitDir);
      await this.seedFromSourceRepo();
      created = true;
    }
    if (exclude === undefined) return;
    const patterns = 'patterns' in exclude ? await this.resolveExcludeSet(exclude, created) : exclude;
    await this.writeExcludeFile(`${patterns.join('\n')}\n`);
  }

  /**
   * Create the shared folder repo on first use and return its static exclude patterns. Unlike a
   * per-session repo it borrows nothing from the work tree's own git repo: no alternates, because the
   * user's gc could drop an object a checkpoint still needs, and no seeded index, because the user's
   * index records clean-filtered blobs (LFS pointers, autocrlf) against the smudged file's stat.
   *
   * The repo is built in a temp dir and renamed into place, so `isInitialized` never accepts one whose
   * identity, version stamp or attributes are missing. The caller holds the lock.
   */
  async ensureFolderRepo(folderPath: string): Promise<readonly string[]> {
    if (!this.isInitialized()) await this.initFolderRepo();
    const patterns = await this.resolveExcludeSet(FOLDER_CHECKPOINT_EXCLUDE_SET, false);
    await writeFileAtomicIfChanged(path.join(this.gitDir, 'info', 'attributes'), FOLDER_REPO_ATTRIBUTES);
    const folderJson = path.join(this.repoDir, 'folder.json');
    if (!fs.existsSync(folderJson)) {
      await writeFileAtomic(folderJson, `${JSON.stringify({ path: path.resolve(folderPath), layout: 1 }, null, 2)}\n`);
    }
    return patterns;
  }

  private async initFolderRepo(): Promise<void> {
    await fs.promises.mkdir(this.repoDir, { recursive: true });
    for (const name of await fs.promises.readdir(this.repoDir)) {
      if (!name.startsWith(INIT_TMP_PREFIX)) continue;
      log('[Checkpoints] removing %s, left by an interrupted folder repo init', path.join(this.repoDir, name));
      await fs.promises.rm(path.join(this.repoDir, name), { recursive: true, force: true });
    }
    const tmp = await fs.promises.mkdtemp(path.join(this.repoDir, INIT_TMP_PREFIX));
    await exec(gitExecutable, ['init', '--bare', '--quiet', tmp]);
    await configureIdentity(tmp);
    await this.tuneForLargeRepos(tmp);
    // Excludes and paths match case-insensitively where the file system does.
    if (IGNORE_CASE) await exec(gitExecutable, [`--git-dir=${tmp}`, 'config', 'core.ignorecase', 'true']);
    await exec(gitExecutable, [`--git-dir=${tmp}`, 'config', '--local', CHECKPOINT_EXCLUDE_VERSION_KEY, String(FOLDER_CHECKPOINT_EXCLUDE_SET.version)]);
    await writeFileAtomic(path.join(tmp, 'info', 'attributes'), FOLDER_REPO_ATTRIBUTES);
    await fs.promises.rename(tmp, this.gitDir);
  }

  private async writeExcludeFile(content: string): Promise<void> {
    const infoDir = path.join(this.gitDir, 'info');
    await fs.promises.mkdir(infoDir, { recursive: true });
    await writeFileAtomicIfChanged(path.join(infoDir, 'exclude'), content);
  }

  /**
   * Pick the exclude patterns a version-gated set allows for this repo. On a repo this call just
   * created, stamp the version and use the current patterns. Otherwise read the stamp back: a missing
   * key makes `git config --get` exit non-zero, and an unparseable or older value is treated the same
   * way, so absence can never read as present. `--local` confines both to this repo's own config,
   * so a stray system or user setting cannot decide it.
   */
  private async resolveExcludeSet(set: CheckpointExcludeSet, created: boolean): Promise<readonly string[]> {
    if (created) {
      await exec(gitExecutable, [`--git-dir=${this.gitDir}`, 'config', '--local', CHECKPOINT_EXCLUDE_VERSION_KEY, String(set.version)]);
      return set.patterns;
    }
    const probe = await execSafe(gitExecutable, [`--git-dir=${this.gitDir}`, 'config', '--local', '--get', CHECKPOINT_EXCLUDE_VERSION_KEY]);
    if (!probe.ok) return set.legacyPatterns;
    const raw = probe.value.stdout.trim();
    // Digits only, so nothing this code could not have written reads as a stamp. A lenient parse would
    // accept `1.5` and `0x10` as version 1 and 16, handing the narrow set to a repo that never earned it.
    const stamped = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    return stamped >= set.version ? set.patterns : set.legacyPatterns;
  }

  /**
   * Index/scan tuning that keeps `git add -A` bounded on very large work trees, applied once to a
   * freshly created repo. `feature.manyFiles` switches on the compact v4 index plus the untracked
   * cache; `index.threads` parallelises index work. Best-effort — an old git that rejects a key just
   * leaves that knob at its default.
   */
  private async tuneForLargeRepos(gitDir: string): Promise<void> {
    const config: ReadonlyArray<readonly [string, string]> = [
      ['feature.manyFiles', 'true'],
      ['core.untrackedCache', 'true'],
      ['index.threads', 'true'],
    ];
    for (const [key, value] of config) {
      await execSafe(gitExecutable, [`--git-dir=${gitDir}`, 'config', key, value]);
    }
  }

  /**
   * Share the work tree's real git object database so the first snapshot reuses already-hashed blobs
   * instead of re-hashing the entire tree — the cost that makes a cold checkpoint on a large repo take
   * many seconds. When the work tree is itself a git repo, point this bare repo's
   * `objects/info/alternates` at its object store (chasing the source's own alternates) and seed our
   * index from the source's so unchanged files are skipped via git's stat cache. Pure optimization:
   * any failure (no git repo, old git without `--path-format`, unreadable index) silently falls back
   * to a full hash on the next `git add`.
   */
  private async seedFromSourceRepo(): Promise<void> {
    const probe = await execSafe(
      gitExecutable,
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      undefined,
      this.workTree,
    );
    if (!probe.ok) return;
    const sourceGitDir = probe.value.stdout.trim();
    if (!sourceGitDir) return;
    const sourceObjects = path.join(sourceGitDir, 'objects');
    if (!fs.existsSync(sourceObjects)) return;

    let chained: string[] = [];
    try {
      const altText = await fs.promises.readFile(path.join(sourceObjects, 'info', 'alternates'), 'utf8');
      chained = altText.split('\n').map((line) => line.trim()).filter(Boolean);
    } catch {
      // No chained alternates declared by the source; the source object store alone is enough.
    }
    const alternates = [sourceObjects, ...chained].filter((dir) => fs.existsSync(dir));
    if (alternates.length === 0) return;

    const objectsInfo = path.join(this.gitDir, 'objects', 'info');
    await fs.promises.mkdir(objectsInfo, { recursive: true });
    await fs.promises.writeFile(path.join(objectsInfo, 'alternates'), `${alternates.join('\n')}\n`, 'utf8');

    // Seed the stat cache from the source index, but ONLY when the source uses a plain monolithic
    // index. A split-index source (`index.splitIndex=true`) keeps most entries in a `sharedindex.*`
    // companion that our bare repo doesn't have — copying just the `index` link file would leave a
    // dangling reference that fails the next `git add`. In that case we skip the seed (alternates
    // still give us object reuse; only the stat-cache fast path is forgone).
    const sourceIndex = path.join(sourceGitDir, 'index');
    const indexFile = this.env.GIT_INDEX_FILE;
    if (fs.existsSync(sourceIndex) && !fs.existsSync(indexFile) && !this.sourceUsesSplitIndex(sourceGitDir)) {
      await fs.promises.copyFile(sourceIndex, indexFile).catch(() => undefined);
    }
  }

  /** A split-index repo has one or more `sharedindex.<hash>` files alongside its `index`. */
  private sourceUsesSplitIndex(sourceGitDir: string): boolean {
    try {
      return fs.readdirSync(sourceGitDir).some((name) => name.startsWith('sharedindex.'));
    } catch {
      return false;
    }
  }

  /** Per-session repos only: stage every change in the work tree (additions, modifications, deletions). */
  async stageAll(): Promise<void> {
    await this.git(['add', '-A'], { config: BULK_ADD_CONFIG });
  }

  /**
   * Per-session repos only: commit the work tree on HEAD and return the new hash. The folder repo never
   * commits on HEAD, since a shared chain would keep every conversation's commits alive; it uses
   * `snapshot`.
   */
  async checkpoint(entryId: string): Promise<string> {
    await this.git(['add', '-A']);
    await this.git(['commit', '--allow-empty', '-m', `checkpoint ${entryId}`]);
    const head = await this.git(['rev-parse', 'HEAD']);
    return head.stdout.trim();
  }

  /**
   * Numstat diff of the staged index against `commitHash` (the staged-vs-commit delta). `--no-renames`
   * keeps each side of a rename as a separate add/delete with real line counts, rather than a single
   * `{old => new}` path that would leak into the rewind UI as a literal string.
   */
  async diffAgainst(commitHash: string): Promise<string> {
    const result = await this.git(['diff', '--no-renames', '--numstat', '--cached', commitHash]);
    return result.stdout;
  }

  private sizeStatePath(): string {
    return path.join(this.repoDir, 'size-excludes.json');
  }

  /** The size state, or null (a full rescan) when it is missing or unreadable; an unreadable one is logged. */
  private async readSizeState(): Promise<SizeState | null> {
    let text: string;
    try {
      text = await fs.promises.readFile(this.sizeStatePath(), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let parsed: { floorBytes?: unknown; files?: unknown; embedded?: unknown; attributes?: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch (err) {
      log('[Checkpoints] %s is not JSON, so every tracked file is rescanned: %s', this.sizeStatePath(), errorText(err));
      return null;
    }
    const files = parsed.files;
    const embedded = parsed.embedded;
    if (
      typeof parsed.floorBytes !== 'number' ||
      !Array.isArray(files) ||
      !files.every((f) => Array.isArray(f) && f.length === 2 && typeof f[0] === 'string' && typeof f[1] === 'number') ||
      !Array.isArray(embedded) ||
      !embedded.every((p) => typeof p === 'string') ||
      (parsed.attributes !== undefined && typeof parsed.attributes !== 'string')
    ) {
      log('[Checkpoints] %s is malformed, so every tracked file is rescanned', this.sizeStatePath());
      return null;
    }
    return { floorBytes: parsed.floorBytes, files: new Map(files as Array<[string, number]>), embedded: embedded as string[], attributes: parsed.attributes };
  }

  /** The project's tracked files, none for a legacy repo. */
  private async projectTracked(): Promise<ReadonlySet<string>> {
    return this.capturesTracked ? projectTrackedFiles(this.workTree) : new Set();
  }

  /** The project's tracked files (none for a legacy repo), whether LFS classification applies to them, and `ownFiles`. */
  private async trackedView(lfsPatterns: readonly string[], ownFiles: readonly OwnFile[]): Promise<TrackedView> {
    return { paths: await this.projectTracked(), lfsActive: lfsPatterns.length > 0, ownFiles, neverCaptured: neverCapturedBy(ownFiles) };
  }

  /**
   * What every stage reads the size of, whatever its state (`stageTree`'s `known`): the files the size state recorded, or every
   * listed file without a readable state or below a lower cap than the state's floor.
   */
  private async sizesToRead(capBytes: number): Promise<{ readonly previous: SizeState | null; readonly floorBytes: number; readonly known: Iterable<string> | 'all' }> {
    const previous = await this.readSizeState();
    const known = previous === null || capBytes < previous.floorBytes ? 'all' : previous.files.keys();
    return { previous, floorBytes: Math.min(SIZE_FLOOR_BYTES, capBytes), known };
  }

  /**
   * Record every file of `sizes` over `floorBytes`, the repositories with no commit and `attributes` as the size state; a legacy repo,
   * which is never widened, records none.
   */
  private async writeSizeState(floorBytes: number, sizes: Iterable<readonly [string, number]>, embedded: readonly string[], attributes: string | undefined): Promise<Map<string, number>> {
    const files = new Map([...sizes].filter(([, bytes]) => bytes > floorBytes));
    if (!this.legacy) await writeFileAtomic(this.sizeStatePath(), `${JSON.stringify({ floorBytes, files: [...files], embedded: [...embedded].sort(), attributes })}\n`);
    return files;
  }

  /** The lines of this repo's `info/exclude` as its last snapshot wrote them, none when it has none. */
  private async excludeLines(): Promise<string[]> {
    try {
      return (await fs.promises.readFile(path.join(this.gitDir, 'info', 'exclude'), 'utf8')).split('\n');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /**
   * Stage the work tree into the index `env` names (the shared index without one) from one listing of it by the walk process, git
   * given each file by name (docs/invariants.md "Checkpoints"). `known`: the paths whose size is read whatever their state, or 'all'
   * for every one; `attributes`: the stamp the last stage recorded (`attributesStamp`).
   */
  private async stageTree(o: {
    readonly excludes: readonly string[];
    readonly view: TrackedView;
    readonly capBytes: number;
    readonly known: Iterable<string> | 'all';
    readonly attributes: string | undefined;
    readonly protect?: ReadonlySet<string>;
    readonly env?: ExecEnv;
  }): Promise<StagedTree> {
    const options = o.env ? { env: o.env } : {};
    const never = o.view.neverCaptured;
    const listing = await listWorkTree(this.workTree, o.excludes, o.view.ownFiles, IGNORE_CASE);
    const listed = await filterInTurns([...listing.files, ...(STAGES_LINKS ? listing.links : [])], (p) => !never(p));
    const listedSet = new Set(listed);
    const repositories = listing.repositories.filter((p) => !never(p));
    const inRepository = within(repositories);
    const shadowed = within(listing.unreadable);
    // the project may spell a listed file in another case than the disk
    const unlisted = await filterInTurns(o.view.paths, (p) => !listedSet.has(p));
    const listedAlias = await sameAsSpelling(this.workTree, unlisted, listed);
    const tracked = await filterInTurns(unlisted, (p) => !listedAlias.has(p) && !inRepository(p) && !shadowed(p) && !never(p) && !o.protect?.has(p));
    const trackedThroughLink = await linksOnTheWay(this.workTree, tracked);
    const named = tracked.filter((p) => !trackedThroughLink.has(p));
    const index = textRecords((await this.git(['ls-files', '-z', '--cached'], options)).bytes, 0);
    await this.removeFromIndex(index.invalid, o.env);
    const initial = index.records;
    const keep = new Set([...listed, ...named, ...repositories]);
    const stale = await filterInTurns(initial, (p) => !keep.has(p) && !shadowed(p));
    // before git reads a file's state, so it never reads one the listing left out
    await this.removeFromIndex(stale, o.env);
    const indexed = new Set(await filterInTurns(initial, (p) => keep.has(p) || shadowed(p)));
    // a file whose stat changed and content did not gets its stat back, so neither the next stage nor a `read-tree -u` reads it again
    await this.refreshIndex(options);
    const changed = await filterInTurns(splitNul((await this.git(['diff-files', '-z', '--name-only', '--no-renames', '--ignore-submodules=dirty'], options)).stdout), (p) => !shadowed(p));
    const fresh = await filterInTurns(keep, (p) => !indexed.has(p));
    // a tracked file the index holds unchanged keeps the rules it was staged under, unless the attributes that decide LFS changed
    const attributes = await this.attributesStamp(named);
    const changedSet = new Set(changed);
    const namedRead = o.known === 'all' || attributes !== o.attributes ? named : await filterInTurns(named, (p) => !indexed.has(p) || changedSet.has(p));
    const namedSet = new Set(named);
    const known = o.known === 'all' ? [...listed, ...named] : await filterInTurns(o.known, (p) => listedSet.has(p) || namedSet.has(p));
    const stated = await statFiles(this.workTree, [...fresh, ...changed, ...namedRead, ...known]);
    const linked = await linkedOwnFiles(this.workTree, stated);
    const left = new Set(linked.own.map((own) => own.path));
    // Git for Windows takes a junction for a folder, so there no link is staged, whichever way it entered the stage
    const windowsLinks = new Set<string>();
    if (!STAGES_LINKS) {
      await eachInTurns(stated.files, ([p, file]) => {
        if (file.link) windowsLinks.add(p);
      });
    }
    const repositorySet = new Set(repositories);
    const embedded: string[] = [];
    for (const dir of new Set([...fresh, ...changed].filter((p) => repositorySet.has(p)))) {
      if (!(await this.embeddedHasCommit(dir))) embedded.push(dir);
    }
    const skipped = new Set([...left, ...embedded, ...windowsLinks]);
    const overCap = (await filterInTurns(stated.files, ([p, file]) => listedSet.has(p) && !left.has(p) && file.bytes > o.capBytes)).map(([p, file]) => ({ path: p, bytes: file.bytes }));
    for (const file of overCap) skipped.add(file.path);
    const trackedSkips: SkipItem[] = [];
    const present = named.filter((p) => stated.files.has(p) && !left.has(p) && !windowsLinks.has(p));
    const lfs = await this.projectLfsPaths(o.view, present.filter((p) => categoryPatternFor(p, IGNORE_CASE) === null));
    for (const p of present) {
      const bytes = stated.files.get(p)!.bytes;
      const pattern = categoryPatternFor(p, IGNORE_CASE);
      const skip: SkipItem | undefined = pattern !== null ? { path: p, bytes, reason: 'category', pattern } : lfs.has(p) ? { path: p, bytes, reason: 'lfs', pattern: null } : bytes > o.capBytes ? { path: p, bytes, reason: 'size', pattern: null } : undefined;
      if (skip === undefined) continue;
      trackedSkips.push(skip);
      skipped.add(p);
    }
    // a path gone is recorded as deleted where the index holds it; one that became a folder and no repository is dropped
    const staging = await filterInTurns(new Set([...fresh, ...changed]), (p) => !skipped.has(p) && (stated.files.has(p) || repositorySet.has(p) || (stated.missing.has(p) && indexed.has(p))));
    const stagingSet = new Set(staging);
    const throughLink = await linksOnTheWay(this.workTree, staging);
    const dropped = [...new Set([...skipped, ...throughLink.keys(), ...changed.filter((p) => !stagingSet.has(p))])].filter((p) => indexed.has(p));
    await this.removeFromIndex(dropped, o.env);
    for (const p of dropped) indexed.delete(p);
    // in git's byte order (UTF-16 order differs only past U+FFFF, which costs speed alone), so the index appends each new entry
    const adds = (await filterInTurns(staging, (p) => !throughLink.has(p))).sort();
    let passed = new Map<string, OnTheWay>();
    let added: { readonly indexed: Set<string>; readonly unread: readonly string[] } = { indexed, unread: [] };
    if (adds.length > 0) {
      added = await this.addByName(adds, indexed, o.env);
      // a folder replaced by a link while git read below it: what git took there goes again
      passed = await linksOnTheWay(this.workTree, adds);
      await this.removeFromIndex([...passed.keys()], o.env);
      for (const p of passed.keys()) added.indexed.delete(p);
    }
    for (const link of new Set([...trackedThroughLink.values(), ...throughLink.values(), ...passed.values()].map((found) => found.at))) {
      log('[Checkpoints] %s is a link or junction, or could not be read, so nothing below it is staged', link);
    }
    for (const rel of added.unread) log('[Checkpoints] git could not read %s, so no checkpoint captures, restores or deletes it', rel);
    const final = added.indexed;
    return {
      listing,
      indexed: final,
      stated: stated.files,
      overCap,
      leftOut: [...linked.own, ...added.unread.map((p): OwnFile => ({ path: p, siblings: false }))],
      unchecked: [...linked.unchecked, ...added.unread].sort(),
      tracked: new Set(named.filter((p) => final.has(p))),
      trackedSkips,
      embedded,
      attributes,
    };
  }

  /** The stamp of each `.gitattributes` on the way to `paths`, the root's included, which decide whether git takes one for LFS. */
  private async attributesStamp(paths: readonly string[]): Promise<string> {
    const files = new Set(['.gitattributes']);
    await eachInTurns(paths, (p) => {
      for (let at = parentOf(p); at !== '' && !files.has(`${at}/.gitattributes`); at = parentOf(at)) files.add(`${at}/.gitattributes`);
    });
    return JSON.stringify([...(await lstatStamps(this.workTree, files))].sort());
  }

  /**
   * Give git `adds` by name through its error-tolerant add, so a file it cannot read is left out and the rest are taken. Each path
   * `indexed` lacks is entered first without its content, so every name matches an entry and git hashes it, or drops it once it is
   * gone. Returns the index as git leaves it, without each path git could not read or refused (`unread`), which still exists.
   */
  private async addByName(adds: readonly string[], indexed: ReadonlySet<string>, env?: ExecEnv): Promise<{ readonly indexed: Set<string>; readonly unread: readonly string[] }> {
    const options = env ? { env } : {};
    const fresh = adds.filter((p) => !indexed.has(p));
    let given = adds;
    if (fresh.length > 0) {
      await this.git(['update-index', '-z', '--index-info'], { input: nulList(fresh.map((p) => `100644 ${EMPTY_BLOB}\t${p}`)), ...options });
      // git enters no name it refuses, and such a name would fail the add once its file is gone
      const entered = new Set(splitNul((await this.git(['ls-files', '-z', '--cached'], options)).stdout));
      given = adds.filter((p) => entered.has(p));
    }
    let failed = false;
    try {
      // names compare as written, so git never files a file under another entry's spelling
      if (given.length > 0) await this.git(['--literal-pathspecs', 'add', '-u', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: nulList(given), config: [...BULK_ADD_CONFIG, '-c', 'core.ignorecase=false'], ...options });
    } catch (err) {
      // exit 1: git could not add some file, which the index read back must name
      if (!(err instanceof ExecExitError && err.exitCode === 1)) throw err;
      failed = true;
    }
    const held = new Set(splitNul((await this.git(['ls-files', '-z', '--cached'], options)).stdout));
    const stale = new Set(splitNul((await this.git(['diff-files', '-z', '--name-only', '--no-renames', '--ignore-submodules=dirty'], options)).stdout));
    const absent = await lstatKinds(this.workTree, adds.filter((p) => !held.has(p)));
    // an entry still stale holds no content git read now; a name the index lacks that still names a file git refused
    const unread = adds.filter((p) => (held.has(p) ? stale.has(p) : absent.has(p) && absent.get(p) !== 'folder'));
    if (failed && unread.length === 0) throw new Error('git could not add a file to the checkpoint, yet the index holds every file it was given as it is now');
    const out = unread.filter((p) => held.has(p));
    await this.removeFromIndex(out, env);
    for (const p of out) held.delete(p);
    return { indexed: held, unread };
  }

  /** Of `paths`, those an LFS filter covers by the project's own attributes (`check-attr`, read-only). */
  private async projectLfsPaths(view: TrackedView, paths: readonly string[]): Promise<Set<string>> {
    if (!view.lfsActive || paths.length === 0) return new Set();
    const out = await exec(
      gitExecutable,
      ['-C', this.workTree, '-c', 'core.fsmonitor=false', 'check-attr', '-z', '--stdin', 'filter'],
      undefined,
      this.workTree,
      undefined,
      nulList(paths),
    );
    const fields = out.stdout.split('\0');
    const lfs = new Set<string>();
    for (let i = 0; i + 2 < fields.length; i += 3) {
      if (fields[i + 2] === 'lfs') lfs.add(fields[i]!);
    }
    return lfs;
  }

  /**
   * Of `paths` (index entries the repo's exclude rules ignore), those a snapshot captures anyway: the
   * project tracks them, no security, category, LFS or `protectedPaths` rule covers them, and the file
   * is a file or symlink not over `capBytes` now, or absent.
   */
  private async capturableAmong(view: TrackedView, paths: readonly string[], protectedPaths: ReadonlySet<string>, capBytes: number): Promise<Set<string>> {
    const tracked = paths.filter(
      (p) => view.paths.has(p) && !protectedPaths.has(p) && !view.neverCaptured(p) && categoryPatternFor(p, IGNORE_CASE) === null,
    );
    const excluded = new Set<string>();
    const files = await lstatFiles(this.workTree, tracked);
    for (const f of files) if (f.bytes > capBytes) excluded.add(f.path);
    // A directory now stands where the entry is; what it holds is not the tracked file.
    const fileSet = new Set(files.map((f) => f.path));
    for (const p of await this.existing(tracked)) if (!fileSet.has(p)) excluded.add(p);
    const lfs = await this.projectLfsPaths(view, tracked);
    return new Set(tracked.filter((p) => !lfs.has(p) && !excluded.has(p)));
  }

  /** Whether the git repository at `rel` (an embedded one) has a commit checked out; git looks for none above it. */
  private async embeddedHasCommit(rel: string): Promise<boolean> {
    const dir = path.join(this.workTree, rel);
    try {
      await exec(gitExecutable, ['-C', dir, '-c', 'core.fsmonitor=false', 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { GIT_CEILING_DIRECTORIES: path.dirname(dir) });
      return true;
    } catch (err) {
      if (err instanceof ExecExitError) return false;
      throw err;
    }
  }

  /**
   * Folder repo, under the lock: stage the work tree into the shared index (`stageTree`), the listing read under the static set,
   * Damocles' own files and the project's `filter=lfs` patterns, then regenerate `info/exclude` with the size and embedded
   * repository sections, which the later git reads of the snapshot, a restore and the preview take.
   *
   * Sizes are read for the files new to the index or changed in it (an unchanged one still has the size it was staged at) and for
   * every file the size state recorded; a missing state reads every listed file. The state records sizes above a floor, so a
   * different cap needs no rescan. Only lstat is used; no file is read.
   */
  async stageSnapshot(folderPatterns: readonly string[], capBytes: number): Promise<StagedSnapshot> {
    const own = await ownFilesIn(this.workTree);
    const lfsPatterns = await readLfsPatterns(this.workTree);
    const sizes = await this.sizesToRead(capBytes);
    const staticPatterns = [...folderPatterns, ...own.map(ownFileExcludeLine)];
    const view = await this.trackedView(lfsPatterns, own);
    const staged = await this.stageTree({ excludes: buildExcludeFile(staticPatterns, lfsPatterns, [], []).split('\n'), view, capBytes, known: sizes.known, attributes: sizes.previous?.attributes });
    const embedded = [...staged.embedded].sort();
    for (const dir of embedded) if (!sizes.previous?.embedded.includes(dir)) log('[Checkpoints] %s is a git repository with no commit, so snapshots leave it out', dir);
    const files = await this.writeSizeState(sizes.floorBytes, [...staged.stated].map(([p, file]) => [p, file.bytes] as const), embedded, staged.attributes);
    const sizePaths = [...files].filter(([, bytes]) => bytes > capBytes).map(([p]) => p).sort();
    await this.writeExcludeFile(buildExcludeFile([...folderPatterns, ...[...own, ...staged.leftOut].map(ownFileExcludeLine)], lfsPatterns, sizePaths, embedded));
    return {
      sizeSkips: staged.overCap,
      lfsPatterns,
      files: staged.indexed.size,
      trackedSkips: staged.trackedSkips,
      ignored: staged.listing.ignored,
      unreadable: RepoManager.unreadableSkips(staged),
      leftOut: staged.leftOut,
      unchecked: staged.unchecked,
    };
  }

  /** What a stage could not read or check, as skips: files and names, then folders it could not list. */
  private static unreadableSkips(staged: StagedTree): SkipItem[] {
    const { listing, stated } = staged;
    return [
      ...staged.unchecked.map((p): SkipItem => ({ path: p, bytes: stated.get(p)?.bytes ?? null, reason: 'unreadable', pattern: null })),
      ...listing.unnamed.map((p): SkipItem => ({ path: p, bytes: null, reason: 'unreadable', pattern: null })),
      ...listing.unreadable.map((p): SkipItem => ({ path: `${p}/`, bytes: null, reason: 'unreadable', pattern: null })),
    ];
  }

  /**
   * Drop the given paths from an index; the work tree is never touched. `update-index --force-remove`
   * rather than `rm --cached`, which refuses a path whose staged content differs from the file.
   */
  private async removeFromIndex(paths: ReadonlyArray<string | Buffer>, env?: ExecEnv): Promise<void> {
    if (paths.length === 0) return;
    await this.git(['update-index', '-z', '--force-remove', '--stdin'], { input: nulBytes(paths.map((p) => (typeof p === 'string' ? Buffer.from(p) : p))), ...(env ? { env } : {}) });
  }

  /**
   * Every file a snapshot left out that a restore to it keeps as it is, recorded in its commit (`targetSkips`): over the cap, listed or
   * tracked, or one that could not be read or checked, which a later stage may read and the index then hold.
   */
  private static skipPaths(staged: StagedSnapshot): string[] {
    return [...staged.sizeSkips.map((f) => f.path), ...staged.trackedSkips.filter((s) => s.reason === 'size').map((s) => s.path), ...staged.unchecked];
  }

  /**
   * Write the index `stageSnapshot` staged as a parentless commit without touching HEAD, plus the manifest blob of everything the
   * snapshot left out. Only refs the caller writes keep either alive.
   */
  async snapshot(subject: string, staged: StagedSnapshot): Promise<SnapshotResult> {
    const tree = (await this.git(['write-tree'])).stdout.trim();
    const message = buildSnapshotMessage(subject, RepoManager.skipPaths(staged), staged.lfsPatterns);
    const commit = (await this.git(['commit-tree', tree, '-F', '-'], { input: message })).stdout.trim();
    const items: SkipItem[] = [
      ...[...staged.sizeSkips].sort((a, b) => b.bytes - a.bytes).map((f): SkipItem => ({ path: f.path, bytes: f.bytes, reason: 'size', pattern: null })),
      ...(await this.listIgnored(staged.lfsPatterns, staged.ignored)),
      ...staged.trackedSkips,
      ...staged.unreadable,
    ];
    const { summary, files } = summarizeSkipped(items);
    const manifest = files.length > 0 ? await this.writeManifest(files) : null;
    return { commit, files: staged.files, skipped: { ...summary, manifest } };
  }

  /** Store the full skipped list as a blob; a ref the caller writes keeps it alive. */
  private async writeManifest(files: readonly SkippedFile[]): Promise<string> {
    return (await this.git(['hash-object', '-w', '--stdin'], { input: JSON.stringify({ v: 1, files }) })).stdout.trim();
  }

  /**
   * The skipped list a manifest blob holds. Runs without the lock: the blob is only read, and the ref
   * the caller's entry names keeps it alive. A blob of any other shape is an error.
   */
  async readManifest(manifest: string): Promise<SkippedFile[]> {
    if (!isHexCommit(manifest)) throw new Error(`not an object id: ${JSON.stringify(manifest)}`);
    const text = (await this.git(['cat-file', 'blob', manifest])).stdout;
    const parsed = JSON.parse(text) as { v?: unknown; files?: unknown };
    const files = parsed.files;
    const isRow = (f: unknown): f is SkippedFile => {
      if (typeof f !== 'object' || f === null) return false;
      const row = f as Record<string, unknown>;
      return (
        typeof row['path'] === 'string' &&
        (row['bytes'] === null || (typeof row['bytes'] === 'number' && Number.isFinite(row['bytes']))) &&
        (row['reason'] === 'size' || row['reason'] === 'category' || row['reason'] === 'lfs' || row['reason'] === 'unreadable')
      );
    };
    if (parsed.v !== 1 || !Array.isArray(files) || !files.every(isRow)) throw new Error(`manifest ${manifest} has an unexpected shape`);
    return files;
  }

  /** Commit the index `stageSnapshot` staged with `parent`; used for a turn's after-state. */
  async commitIndex(subject: string, staged: StagedSnapshot, parent: string): Promise<string> {
    const tree = (await this.git(['write-tree'])).stdout.trim();
    const message = buildSnapshotMessage(subject, RepoManager.skipPaths(staged), staged.lfsPatterns);
    return (await this.git(['commit-tree', tree, '-p', parent, '-F', '-'], { input: message })).stdout.trim();
  }

  /** Every path a snapshot's staging left out, whatever the reason; a change list must not report one as deleted. */
  static leftOutPaths(staged: StagedSnapshot): Set<string> {
    return new Set([...RepoManager.skipPaths(staged), ...staged.trackedSkips.map((s) => s.path), ...staged.unreadable.map((s) => s.path), ...staged.leftOut.map((own) => own.path)]);
  }

  /**
   * Every category or LFS skip among the paths the listing's ignore rules left out (`ignored`, each folder with a '/' after it),
   * with the pattern that matched it. Only a match whose source is this repo's `info/exclude` counts, so a project `.gitignore` line
   * such as `*.mp4` is the project's own ignore, not a skip. A folder a pattern matches is listed once (`bytes` null).
   */
  private async listIgnored(lfsPatterns: readonly string[], ignored: readonly string[]): Promise<SkipItem[]> {
    const lfs = new Set(lfsPatterns);
    const matched: Array<{ path: string; pattern: string; reason: 'category' | 'lfs' }> = [];
    const fields = ignored.length === 0 ? [] : (await this.checkIgnore(['-v', '--non-matching'], ignored)).split('\0');
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const source = fields[i]!.replace(/\\/g, '/');
      const pattern = fields[i + 2]!;
      if (!pattern || pattern.startsWith('!') || !source.endsWith('/info/exclude')) continue;
      const reason = isCategoryPattern(pattern) ? 'category' : lfs.has(pattern) ? 'lfs' : null;
      if (reason) matched.push({ pattern, path: echoedPath(fields[i + 3]!), reason });
    }
    const sizes = new Map((await lstatFiles(this.workTree, matched.filter((m) => !m.path.endsWith('/')).map((m) => m.path))).map((f) => [f.path, f.bytes]));
    return matched.map((m) => ({ path: m.path, reason: m.reason, pattern: m.pattern, bytes: m.path.endsWith('/') ? null : (sizes.get(m.path) ?? 0) }));
  }

  /**
   * `update-index --refresh`, which writes the refreshed index and exits 1 when some file's content changed, which is an answer.
   * Never `-q`: under it a held `index.lock` exits 128 with no message. Its stdout names each changed file and is kept nowhere.
   */
  private async refreshIndex(options: { env?: ExecEnv }): Promise<void> {
    try {
      await this.git(['update-index', '--refresh'], { ...options, dropStdout: true });
    } catch (err) {
      if (!(err instanceof ExecExitError && err.exitCode === 1)) throw err;
    }
  }

  /**
   * `check-ignore -z --no-index --stdin` output for `paths`, each echoed with a leading `./` (`CHECKED_PREFIX`); exit 1 means none
   * matched, which is an answer. `excludesOf`: a git dir whose `info/exclude` is read instead of this repo's.
   */
  private async checkIgnore(flags: readonly string[], paths: readonly string[], config?: readonly string[], excludesOf?: string): Promise<string> {
    const env = excludesOf === undefined ? {} : { env: { ...this.env, GIT_DIR: excludesOf } };
    const caseConfig = excludesOf === undefined ? [] : ['-c', `core.ignorecase=${IGNORE_CASE}`];
    try {
      // check-ignore reads each line as a pathspec, so `:memo` would be `memo` and `:!x` a magic it dies on; `./` makes it a name
      return (await this.git(['check-ignore', '-z', ...flags, '--no-index', '--stdin'], { input: nulList(paths.map((p) => `${CHECKED_PREFIX}${p}`)), config: [...caseConfig, ...(config ?? [])], ...env })).stdout;
    } catch (err) {
      if (err instanceof ExecExitError && err.exitCode === 1) return '';
      throw err;
    }
  }

  /** Point each ref at its object in one transaction. */
  async updateRefs(updates: ReadonlyArray<{ ref: string; commit: string }>): Promise<void> {
    if (updates.length === 0) return;
    for (const u of updates) {
      if (!isHexCommit(u.commit)) throw new Error(`refusing to point ${u.ref} at a non-object: ${u.commit}`);
    }
    await this.git(['update-ref', '--stdin'], { input: updates.map((u) => `update ${u.ref} ${u.commit}\n`).join('') });
  }

  async deleteRefs(refs: readonly string[]): Promise<void> {
    if (refs.length === 0) return;
    await this.git(['update-ref', '--stdin'], { input: refs.map((r) => `delete ${r}\n`).join('') });
  }

  /** Refs under `prefix` with their object and committer time (unix seconds; 0 for a ref to a blob). */
  async listRefs(prefix: string): Promise<Array<{ ref: string; commit: string; committedAt: number }>> {
    const out = await this.git(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(committerdate:unix)', prefix]);
    return out.stdout
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => {
        const [ref, commit, time] = line.split('\0');
        return { ref: ref!, commit: commit!, committedAt: Number(time) || 0 };
      });
  }

  /** Whether `id` names an object of `type` in this repo. */
  async objectExists(id: string, type: 'commit' | 'blob'): Promise<boolean> {
    if (!isHexCommit(id)) return false;
    try {
      await this.git(['cat-file', '-e', `${id}^{${type}}`]);
      return true;
    } catch (err) {
      if (err instanceof ExecExitError) return false;
      throw err;
    }
  }

  async commitExists(commit: string): Promise<boolean> {
    return this.objectExists(commit, 'commit');
  }

  /**
   * Maintenance under the lock, before the repack: keep the shared index's objects alive through one ref
   * (the index is also a reachability root, since every git call names it) and pack the loose refs.
   */
  async prepareCollection(): Promise<void> {
    const tree = (await this.git(['write-tree'])).stdout.trim();
    const indexCommit = (await this.git(['commit-tree', tree, '-m', 'damocles shared index'])).stdout.trim();
    await this.updateRefs([{ ref: 'refs/damocles/index', commit: indexCommit }]);
    await this.git(['pack-refs', '--all', '--prune']);
  }

  /**
   * Without the repo lock: pack every reachable object into one pack and turn unreachable packed objects
   * loose. Deletes no object that is not in the new pack or loose (docs/invariants.md, "Checkpoints").
   */
  async repackAll(): Promise<void> {
    await withRepoLock(path.join(this.repoDir, 'repack'), async () => {
      await this.git(['repack', '-A', '-d', '-l', '-q']);
    });
  }

  /** Under the repo lock, where no writer runs: delete unreachable loose objects older than an hour. */
  async pruneUnreachable(): Promise<void> {
    await this.git(['prune', '--expire=1.hour.ago']);
  }

  /**
   * Without the repo lock: roll small packs up geometrically once there are `PACK_COUNT_LIMIT` of them.
   * Copies every object of the packs it replaces, so it deletes none. Failures are logged.
   */
  async consolidatePacksIfCrowded(): Promise<void> {
    const key = folderKey(this.repoDir);
    if (consolidating.has(key)) return;
    let packs: number;
    try {
      packs = (await fs.promises.readdir(path.join(this.gitDir, 'objects', 'pack'))).filter((f) => f.endsWith('.pack')).length;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (packs < PACK_COUNT_LIMIT) return;
    consolidating.add(key);
    try {
      await withRepoLock(path.join(this.repoDir, 'repack'), async () => {
        await this.git(['repack', '-d', '-l', '-q', '--geometric=2']);
      });
      log('[Checkpoints] rolled up %d packs of %s', packs, this.repoDir);
    } catch (err) {
      log('[Checkpoints] rolling up the packs of %s failed: %s', this.repoDir, errorText(err));
    } finally {
      consolidating.delete(key);
    }
  }

  /**
   * Clone an existing bare checkpoint repo to a new location (used when forking a session), then
   * restamp the committer identity so future checkpoints on the fork are attributed consistently.
   */
  static async cloneFrom(srcGitDir: string, dstGitDir: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(dstGitDir), { recursive: true });
    await exec(gitExecutable, ['clone', '--local', '--bare', srcGitDir, dstGitDir]);
    await configureIdentity(dstGitDir);
  }

  /**
   * Null when this folder repo's `folder.json` names `cwd`, else why it does not. A restore or a manifest
   * read runs only for the folder the repo was made for.
   */
  async folderMismatch(cwd: string): Promise<string | null> {
    const file = path.join(this.repoDir, 'folder.json');
    let recorded: unknown;
    try {
      recorded = (JSON.parse(await fs.promises.readFile(file, 'utf8')) as { path?: unknown }).path;
    } catch (err) {
      return `the folder checkpoint repo has no readable folder.json (${errorText(err)})`;
    }
    if (typeof recorded !== 'string') return `${file} names no folder`;
    return folderKey(recorded) === folderKey(cwd) ? null : `the folder checkpoint repo belongs to ${recorded}, not ${cwd}`;
  }

  /** The skip paths and patterns `targetCommit` recorded, and the exclude lines protecting them. */
  private async targetSkips(targetCommit: string): Promise<{ paths: string[]; lines: string[] }> {
    const raw = (await this.git(['cat-file', 'commit', targetCommit])).stdout;
    const { paths, patterns } = skipsFromCommitMessage(raw.slice(raw.indexOf('\n\n') + 2));
    return { paths, lines: [...paths.map(excludeLineForPath), ...patterns] };
  }

  /** Paths of `paths` that exist in the work tree now, as any file type. */
  private async existing(paths: readonly string[]): Promise<string[]> {
    return [...(await lstatKinds(this.workTree, paths)).keys()];
  }

  /**
   * The first path of `targetTree` (whose entries' modes `targetModes` holds by `key`) that `read-tree -u` would clear something
   * the stage left out of the index to write: a path the index lacks where a folder holding any of it stands (`staged.listing`,
   * `kept`, a repository however the index holds it), or a file where the path needs a folder; or a path at or above a repository
   * the index holds as a gitlink, unless the target holds a gitlink there too, since git removes the whole repository in its way.
   * A link, or a folder that cannot be read, on the way is left to the check of links on the way, which keeps what lies past it.
   */
  private async blockedByUntracked(targetTree: string, staged: StagedTree, kept: readonly OwnFile[], targetModes: ReadonlyMap<string, string>): Promise<string | null> {
    const { listing, indexed } = staged;
    for (const gitlink of listing.repositories.filter((p) => indexed.has(p))) {
      for (let at = gitlink; at !== ''; at = parentOf(at)) {
        const mode = targetModes.get(key(at));
        if (mode !== undefined && !(at === gitlink && mode === '160000')) return at;
      }
    }
    const missing = splitNul((await this.git(['diff-index', '-z', '--cached', '--name-only', '--no-renames', '--diff-filter=D', targetTree])).stdout);
    if (missing.length === 0) return null;
    const repositories = new Set(listing.repositories);
    // each path the index lacks, and every folder above one
    const held = new Set<string>();
    await eachInTurns([...listing.files, ...listing.links, ...listing.ignored, ...listing.repositories, ...listing.unreadable, ...listing.unnamed, ...listing.others, ...kept.map((own) => own.path)], (entry) => {
      if (indexed.has(entry) && !repositories.has(entry)) return;
      for (let at = key(entry.endsWith('/') ? entry.slice(0, -1) : entry); at !== '' && !held.has(at); at = parentOf(at)) held.add(at);
    });
    const ways = new Set<string>();
    for (const rel of missing) {
      ways.add(rel);
      for (let cut = rel.indexOf('/'); cut > 0; cut = rel.indexOf('/', cut + 1)) ways.add(rel.slice(0, cut));
    }
    const kinds = await lstatKinds(this.workTree, ways);
    const whole = leftWhole(listing);
    const isKept = ownFileMatcher(kept, IGNORE_CASE);
    for (const rel of missing) {
      for (let cut = rel.indexOf('/'); cut > 0; cut = rel.indexOf('/', cut + 1)) {
        const kind = kinds.get(rel.slice(0, cut));
        if (kind === 'link' || kind === 'unreadable') break;
        if (kind !== undefined && kind !== 'folder' && !indexed.has(rel.slice(0, cut))) return rel;
      }
      // a folder the listing never entered may hold anything
      if (kinds.get(rel) === 'folder' && (held.has(key(rel)) || whole(rel) || isKept(rel))) return rel;
    }
    return null;
  }

  /**
   * Make the index `env` names hold at each of `paths` what the shared index holds there, or nothing where it holds nothing, so an
   * apply of it leaves each as it is.
   */
  private async keepAsIndexed(paths: ReadonlySet<string>, env: ExecEnv): Promise<void> {
    if (paths.size === 0) return;
    await this.removeFromIndex([...paths], env);
    const lines = [...indexEntries(splitNul((await this.git(['ls-files', '-s', '-z'])).stdout))].filter(([p]) => paths.has(p)).map(([, entry]) => entry.line);
    if (lines.length > 0) await this.git(['update-index', '-z', '--index-info'], { input: nulList(lines), env });
  }

  /** Where the shared index and `tree` differ (`indexChanges`). */
  private async indexChangesTo(tree: string): Promise<Map<string, IndexChange>> {
    return indexChanges((await this.git(['diff-index', '--cached', '-z', '--no-renames', tree])).stdout);
  }

  /**
   * After a failed apply, which leaves the shared index as the stage made it, put back each path of `changes` the apply wrote, and
   * only those: one whose file now holds its entry in target', or one where `before` found a file or link and nothing or a folder
   * stands now. A path at or past a link (but one git holds as a link at its own path), or a path the index lacks that names one file
   * with a spelling of `indexed`, is left as it is, and so is every other path, so an edit made meanwhile is never overwritten.
   * Returns the paths left that are past a link or hold neither the content the index nor the one target' has for them.
   */
  private async rollBack(changes: ReadonlyMap<string, IndexChange>, before: ReadonlyMap<string, Stamp>, indexed: ReadonlySet<string>, tmpDir: string): Promise<string[]> {
    const paths = [...changes.keys()];
    const change = (p: string): IndexChange => changes.get(p)!;
    const passed = [...await linksOnTheWay(this.workTree, paths, { paths: true })].filter(([p, found]) => !(found.at === p && (heldAsLink(change(p).index) || heldAsLink(change(p).target)))).map(([p]) => p);
    const aliases = await sameAsSpelling(this.workTree, paths.filter((p) => change(p).index === undefined), indexed);
    const skipped = new Set([...passed, ...aliases]);
    const open = paths.filter((p) => !skipped.has(p));
    const after = await lstatStamps(this.workTree, open);
    const left = [...passed];
    const reset = new Set<string>();
    const read: string[] = [];
    for (const p of open) {
      const was = before.get(p);
      const now = after.get(p);
      if (now === was) continue;
      const kind = now === undefined ? 'gone' : stampKind(now);
      const wasKind = was === undefined ? 'gone' : stampKind(was);
      if (kind === 'file' || kind === 'link') read.push(p);
      else if (kind !== 'gone' && kind !== 'folder') left.push(p);
      else if ((wasKind === 'file' || wasKind === 'link') && change(p).index !== undefined) reset.add(p);
    }
    // what the apply left at each path, hashed from the work tree as git reads it
    const appliedEnv: ExecEnv = { ...this.env, GIT_INDEX_FILE: path.join(tmpDir, 'applied-index') };
    if (read.length > 0) {
      await this.git(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input: nulList(read), env: appliedEnv });
      const found = indexEntries(splitNul((await this.git(['ls-files', '-s', '-z'], { env: appliedEnv })).stdout));
      const unwritten: string[] = [];
      for (const p of read) {
        const entry = found.get(p);
        const { target, index } = change(p);
        if (entry !== undefined && target !== undefined && sameBlob(entry, target)) {
          reset.add(p);
          continue;
        }
        unwritten.push(p);
        if (entry === undefined || index === undefined || !sameBlob(entry, index)) left.push(p);
      }
      await this.removeFromIndex(unwritten, appliedEnv);
    }
    if (reset.size === 0) return left;
    const backEnv: ExecEnv = { ...this.env, GIT_INDEX_FILE: path.join(tmpDir, 'rollback-index') };
    const lines = [...reset].flatMap((p) => {
      const entry = change(p).index;
      return entry === undefined ? [] : [`${entry.mode} ${entry.oid}\t${p}`];
    });
    if (lines.length > 0) await this.git(['update-index', '-z', '--index-info'], { input: nulList(lines), env: backEnv });
    const back = (await this.git(['write-tree'], { env: backEnv })).stdout.trim();
    // one-way and never `--reset`, which would also rewrite every entry whose stat changed and clear any untracked file in its way
    await this.git(['read-tree', '-u', '-m', back], { env: appliedEnv });
    return left;
  }

  /**
   * Writes `commit`'s tree into the empty folder `workTree` through the throwaway index `indexFile`, never the shared
   * index or this repo's own work tree. The caller holds the lock.
   */
  async checkoutTreeLocked(commit: string, workTree: string, indexFile: string): Promise<void> {
    if (!isHexCommit(commit)) throw new Error(`refusing to check out a non-commit ref: ${commit}`);
    const env: ExecEnv = { GIT_DIR: this.gitDir, GIT_WORK_TREE: workTree, GIT_INDEX_FILE: indexFile };
    await this.git(['read-tree', commit], { env, cwd: workTree });
    await this.git(['checkout-index', '--all'], { env, cwd: workTree });
  }

  /** `safeCheckoutLocked` under this repo's lock. */
  safeCheckout(targetCommit: string, options: { maxFileSizeBytes: number }): Promise<SafeCheckoutResult> {
    return this.withLock(() => this.safeCheckoutLocked(targetCommit, options));
  }

  /**
   * Restore the work tree to `targetCommit` without ever modifying, deleting or restoring a protected file (docs/invariants.md
   * "Checkpoints"). The caller holds the lock; HEAD is never moved.
   */
  async safeCheckoutLocked(targetCommit: string, options: { maxFileSizeBytes: number }): Promise<SafeCheckoutResult> {
    if (!isHexCommit(targetCommit)) {
      return { ok: false, reason: 'checkout-failed', error: `refusing to reset to a non-commit ref: ${targetCommit}` };
    }
    const capBytes = options.maxFileSizeBytes;
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'damocles-restore-'));
    try {
      let targetTree: string;
      let linksLeft: LinkLeft[];
      let changes: Map<string, IndexChange>;
      let before: Map<string, Stamp>;
      let indexed: ReadonlySet<string>;
      try {
        const own = await ownFilesIn(this.workTree);
        const target = await this.targetSkips(targetCommit);
        const view = await this.trackedView(await readLfsPatterns(this.workTree), own);
        const sizes = await this.sizesToRead(capBytes);
        const staged = await this.stageTree({ excludes: [...(await this.excludeLines()), ...target.lines], view, capBytes, known: sizes.known, attributes: sizes.previous?.attributes, protect: new Set(target.paths) });

        const tmpEnv: ExecEnv = { ...this.env, GIT_INDEX_FILE: path.join(tmpDir, 'index') };
        await this.git(['read-tree', targetCommit], { env: tmpEnv });
        const listedTarget = textRecords((await this.git(['ls-files', '-s', '-z'], { env: tmpEnv })).bytes, 0);
        // no name that is not valid text is written, as the stage left none in the index to delete
        await this.removeFromIndex(listedTarget.invalid.map((record) => record.subarray(record.indexOf(0x09) + 1)), tmpEnv);
        const entries = indexEntries(listedTarget.records);
        const targetPaths = [...entries.keys()];
        const targetSet = new Set(targetPaths);
        // an own file or a security exclude is kept out of the target, ignored or not and even when absent now, so a restore never recreates one
        const kept = [...own, ...staged.leftOut];
        const spelled = new Set(await filterInTurns(targetPaths, neverCapturedBy(kept)));
        const placed = await ownByPlace(this.workTree, targetPaths.filter((p) => !spelled.has(p) && !staged.indexed.has(p)), kept, IGNORE_CASE);
        const writes = targetPaths.filter((p) => !spelled.has(p) && !placed.has(p));
        // a file the stage left out, or a folder in what it left out whole, keeps what it holds; any other folder there blocks below.
        // A path the index holds in another spelling is that file only when both name one file.
        const unindexed = await filterInTurns(writes, (p) => !staged.indexed.has(p));
        const indexedAlias = await sameAsSpelling(this.workTree, unindexed, staged.indexed);
        const whole = leftWhole(staged.listing);
        const outside = [...await lstatKinds(this.workTree, unindexed.filter((p) => !indexedAlias.has(p)))].filter(([p, kind]) => kind !== 'folder' || whole(p)).map(([p]) => p);
        const removed = new Set([...spelled, ...placed, ...outside]);
        await this.removeFromIndex([...removed], tmpEnv);
        // git neither writes nor deletes below a folder the listing could not list
        const shadowed = within(staged.listing.unreadable);
        const unlisted = new Set(await filterInTurns([...targetPaths, ...staged.indexed], shadowed));
        await this.keepAsIndexed(unlisted, tmpEnv);
        targetTree = (await this.git(['write-tree'], { env: tmpEnv })).stdout.trim();
        // A tracked file the exclude rules drop and the target lacks may simply not have been tracked, or
        // not been readable, when the target was taken, so the restore leaves it where it is.
        await this.removeFromIndex([...staged.tracked].filter((p) => !targetSet.has(p)));
        const targetModes = new Map([...entries].filter(([p]) => !removed.has(p) && !unlisted.has(p)).map(([p, entry]) => [key(p), entry.mode]));
        const blocked = await this.blockedByUntracked(targetTree, staged, kept, targetModes);
        if (blocked !== null) {
          return { ok: false, reason: 'checkout-failed', error: `cannot restore ${blocked}: files this checkpoint does not restore are in its way` };
        }
        changes = await this.indexChangesTo(targetTree);
        const touched = [...changes.keys()];
        // a file the restore writes is sized again by the next stage, whatever its stat says then
        const written = await this.blobSizes(touched.flatMap((p) => (targetSet.has(p) && !removed.has(p) ? [[p, entries.get(p)!] as const] : [])));
        await this.writeSizeState(sizes.floorBytes, [...[...staged.stated].map(([p, file]) => [p, file.bytes] as const), ...written], staged.embedded, staged.attributes);
        // the paths kept out of target' as found past a link are checked too, so the report names every link a path was left at
        const onTheWay = [...await linksOnTheWay(this.workTree, [...touched, ...placed, ...outside], { paths: true })].filter(([p, found]) => !(found.at === p && heldAsLink(changes.get(p)?.index)));
        linksLeft = [...new Map(onTheWay.map(([, found]) => [found.at, found.unchecked ? { link: found.at, unchecked: true as const } : { link: found.at }])).values()].sort((a, b) => (a.link < b.link ? -1 : 1));
        if (onTheWay.length > 0) {
          await this.keepAsIndexed(new Set(onTheWay.map(([p]) => p)), tmpEnv);
          targetTree = (await this.git(['write-tree'], { env: tmpEnv })).stdout.trim();
          changes = await this.indexChangesTo(targetTree);
          for (const left of linksLeft) log('[Checkpoints] the restore to %s leaves what lies past %s as it is: it is a link or junction, or could not be read', targetCommit, left.link);
        }
        before = await lstatStamps(this.workTree, changes.keys());
        indexed = staged.indexed;
      } catch (err) {
        return { ok: false, reason: 'checkout-failed', error: errorText(err) };
      }

      try {
        await this.git(['read-tree', '-u', '-m', targetTree]);
      } catch (err) {
        const error = errorText(err);
        try {
          const left = await this.rollBack(changes, before, indexed, tmpDir);
          if (left.length === 0) return { ok: false, reason: 'checkout-failed', error };
          return { ok: false, reason: 'checkout-failed', error, rollbackError: `the rollback left ${left.sort().join(', ')} as they are: a link or junction stands on the way, or the file changed while the restore ran` };
        } catch (rollbackErr) {
          return { ok: false, reason: 'checkout-failed', error, rollbackError: errorText(rollbackErr) };
        }
      }
      const notDeleted = await this.notDeleted(changes);
      for (const rel of notDeleted) log('[Checkpoints] the restore to %s could not delete %s', targetCommit, rel);
      return { ok: true, ...(linksLeft.length > 0 ? { linksLeft } : {}), ...(notDeleted.length > 0 ? { notDeleted } : {}) };
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * Of the paths an applied restore was to delete (`changes` holds them in the index, not in target'), each a file or link still
   * stands at that is no spelling of a file target' wrote (`sameFileAsOneOf`): git only warns when it cannot delete a file.
   */
  private async notDeleted(changes: ReadonlyMap<string, IndexChange>): Promise<string[]> {
    const deletes = [...changes].filter(([, change]) => change.target === undefined).map(([p]) => p);
    const standing = [...await lstatKinds(this.workTree, deletes)].filter(([, kind]) => kind !== 'folder').map(([p]) => p);
    const renamed = await sameAsSpelling(this.workTree, standing, [...changes].filter(([, change]) => change.target !== undefined).map(([p]) => p));
    return standing.filter((p) => !renamed.has(p)).sort();
  }

  /** The size of each blob `entries` names, read from git; a gitlink has none. */
  private async blobSizes(entries: ReadonlyArray<readonly [string, IndexEntry]>): Promise<Array<readonly [string, number]>> {
    const blobs = entries.filter(([, entry]) => entry.mode !== '160000');
    if (blobs.length === 0) return [];
    const sizes = (await this.git(['cat-file', '--batch-check=%(objectsize)'], { input: blobs.map(([, entry]) => `${entry.oid}\n`).join('') })).stdout.split('\n');
    return blobs.map(([p], k) => [p, Number(sizes[k])] as const);
  }

  /**
   * The rewind preview (docs/invariants.md "Checkpoints"): for each of `commits` the files a rewind to it changes, none for a commit
   * the repo lacks. Null when `signal` ended the wait for the folder lock, which only its stage holds.
   */
  async previewDiffs(commits: readonly string[], capBytes: number, signal?: AbortSignal): Promise<FileChange[][] | null> {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'damocles-rewind-'));
    try {
      const env: ExecEnv = { ...this.env, GIT_INDEX_FILE: path.join(tmpDir, 'index') };
      let held: { readonly kept: OwnFile[]; readonly excludes: string[] };
      try {
        held = await this.withLock(async () => {
          try {
            await fs.promises.copyFile(this.env.GIT_INDEX_FILE, env.GIT_INDEX_FILE);
          } catch (err) {
            // no shared index yet: the stage reads every file
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
          const own = await ownFilesIn(this.workTree);
          const view = await this.trackedView(await readLfsPatterns(this.workTree), own);
          const sizes = await this.sizesToRead(capBytes);
          const lines = await this.excludeLines();
          const attributes = sizes.previous?.attributes;
          const staged = await this.stageTree({ excludes: lines, view, capBytes, known: sizes.known, attributes, env });
          // the stamp stays the shared index's, which this stage did not touch
          await this.writeSizeState(sizes.floorBytes, [...staged.stated].map(([p, file]) => [p, file.bytes] as const), staged.embedded, attributes);
          return { kept: [...own, ...staged.leftOut], excludes: lines };
        }, signal ? { signal } : undefined);
      } catch (err) {
        if (err instanceof LockWaitAbortedError) return null;
        throw err;
      }
      const { kept, excludes } = held;
      // a repository holding nothing but the excludes the stage read, which no later snapshot rewrites
      const excludesOf = path.join(tmpDir, 'excludes.git');
      await exec(gitExecutable, ['init', '--bare', '--quiet', '--template=', excludesOf]);
      await fs.promises.mkdir(path.join(excludesOf, 'info'), { recursive: true });
      await fs.promises.writeFile(path.join(excludesOf, 'info', 'exclude'), excludes.join('\n'), 'utf8');
      const diffs: FileChange[][] = [];
      for (const commit of commits) {
        if (!isHexCommit(commit) || !(await this.commitExists(commit))) {
          diffs.push([]);
          continue;
        }
        // a name that is not valid text matches no path, and the restore drops it from target'
        const changes = parseDiffStats(textRecords((await this.git(['diff', '-R', '--no-renames', '--numstat', '--cached', commit], { env })).bytes, 0x0a).records.join('\n'));
        const left = await this.protectedAmong(commit, changes.map((c) => c.path), capBytes, kept, excludesOf, env);
        diffs.push(changes.filter((c) => !left.has(c.path)));
      }
      return diffs;
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * For the rewind preview: of `paths` (each changed between the work tree and `targetCommit`), the ones a rewind to it leaves
   * alone, `ownFiles` being the preview's own and left-out files, spelled or placed (`ownByPlace`). Read-only. `excludesOf`: a git
   * dir whose `info/exclude` stands for this repo's; `env`: the index the preview staged.
   */
  async protectedAmong(targetCommit: string, paths: readonly string[], capBytes: number, ownFiles: readonly OwnFile[], excludesOf?: string, env?: ExecEnv): Promise<Set<string>> {
    // as `safeCheckoutLocked` leaves them, before git reads any path below a link
    const onTheWay = [...await linksOnTheWay(this.workTree, paths, { paths: true })];
    const linkAtPath = STAGES_LINKS && onTheWay.some(([p, found]) => found.at === p);
    const entries = linkAtPath ? indexEntries(splitNul((await this.git(['ls-files', '-s', '-z'], { env: env ?? this.env })).stdout)) : new Map<string, IndexEntry>();
    const passed = new Set(onTheWay.filter(([p, found]) => !(found.at === p && heldAsLink(entries.get(p)))).map(([p]) => p));
    const open = paths.filter((p) => !passed.has(p));
    const never = neverCapturedBy(ownFiles);
    const spelled = open.filter(never);
    const ownAmong = [...passed, ...spelled, ...await ownByPlace(this.workTree, open.filter((p) => !never(p)), ownFiles, IGNORE_CASE)];
    const present = await this.existing(open);
    if (present.length === 0) return new Set(ownAmong);
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'damocles-preview-'));
    try {
      const overCap = (await lstatFiles(this.workTree, present)).filter((f) => f.bytes > capBytes).map((f) => f.path);
      const target = await this.targetSkips(targetCommit);
      const protectFile = path.join(tmpDir, 'protect').replace(/\\/g, '/');
      await fs.promises.writeFile(protectFile, target.lines.join('\n') + '\n', 'utf8');
      const ignored = splitNul(await this.checkIgnore([], present, ['-c', `core.excludesFile=${protectFile}`], excludesOf)).map(echoedPath);
      const view = await this.trackedView(await readLfsPatterns(this.workTree), ownFiles);
      const captured = await this.capturableAmong(view, ignored, new Set([...overCap, ...target.paths]), capBytes);
      // As in `safeCheckoutLocked`: a captured tracked file the target lacks is left where it is.
      const inTarget = captured.size === 0 ? new Set<string>() : new Set(splitNul((await this.git(['ls-tree', '-r', '-z', '--name-only', targetCommit])).stdout));
      return new Set([...overCap, ...ownAmong, ...ignored.filter((p) => !captured.has(p) || !inTarget.has(p))]);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  }
}
