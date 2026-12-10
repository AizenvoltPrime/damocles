// The worktree registry (AD12): one record per worktree a chat created (`chat`) or the user opened as a project (`adopted`),
// kept in <rootDir>/registry.json. Reads are synchronous from a cache; writes go through writeJsonConfig, whose lock spans
// processes, and the file is watched so another process's write reaches this one (slice 12a rule 22).
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Disposable } from '../../platform/disposable';
import type { FileWatcher, FileWatcherFactory } from '../../platform/file-watcher';
import { writeJsonConfig } from '../config/json-config-write';
import { checkConfigPathSync } from '../config/local-config-path';
import { folderKey } from '../workspace-folders/folder-key';
import { isRelocationPending } from '../project-relocation/current';
import { folderContains, isAbsolutePath, liveChatRecordAt, liveChatRecords, relocatedRepositoryRoot, validRecord, worktreeFolderFor } from './records';

export type WorktreeId = string;
export const REGISTRY_FILE = 'registry.json';
const REGISTRY_VERSION = 1;

interface RecordBase {
  id: WorktreeId;
  repositoryRoot: string;
  worktreeRoot: string;
  /** The worktree's copy of the project folder: worktreeRoot itself, or the same subfolder when the project is one (D30). */
  workingFolder: string;
  createdAt: number;
  deletedAt?: number;
}

export interface ChatWorktreeRecord extends RecordBase {
  kind: 'chat';
  projectPath: string;
  branch: string;
  index: number;
  baseCommit: string;
  lastAppliedTree?: string;
  /** A conflicted Merge, Update or Rebase's base, which replaces baseCommit only once git finished that operation with it. */
  pendingBase?: PendingBase;
  /** The worktree commit a finished Merge into took into the project folder, which also became baseCommit then. */
  landedCommit?: string;
  /** When a chat first worked in it, or the user chose to keep it without one; a worktree with neither is a leftover. */
  usedAt?: number;
  /** The project path the worktree's folder was named for (worktreeFolderFor), once a relocation moved the project elsewhere. */
  namedFor?: string;
}

/** `side` is the folder whose HEAD must contain `commit`: the project folder for Merge into, the worktree for Update and Rebase. */
export interface PendingBase {
  commit: string;
  side: 'project' | 'worktree';
}

export interface AdoptedWorktreeRecord extends RecordBase {
  kind: 'adopted';
  /** The open project holding the main worktree; none while that project is not open (slice 12a rule 16). */
  projectPath?: string;
  branch?: string;
}

export type WorktreeRecord = ChatWorktreeRecord | AdoptedWorktreeRecord;

/** `lastAppliedTree: undefined` and `pendingBase: undefined` clear them. */
export interface ChatRecordPatch {
  baseCommit?: string;
  branch?: string;
  landedCommit?: string;
  lastAppliedTree?: string | undefined;
  pendingBase?: PendingBase | undefined;
}

export interface AdoptInput {
  worktreeRoot: string;
  workingFolder: string;
  repositoryRoot: string;
  projectPath?: string;
  branch?: string;
}

export interface WorktreeRegistryOptions {
  rootDir: string;
  watcherFactory: FileWatcherFactory;
  log: (line: string) => void;
  // what an earlier instance last read (a restarted Damocles Core's predecessor), served while the file does not parse
  lastRecords?: readonly unknown[];
}

// 252 is the largest multiple of 36 a byte holds, so drawing again above it keeps every character equally likely.
const UNBIASED_BYTE_LIMIT = 252;

export function newWorktreeId(): WorktreeId {
  let id = '';
  while (id.length < 8) {
    for (const byte of crypto.randomBytes(8 - id.length)) if (byte < UNBIASED_BYTE_LIMIT) id += (byte % 36).toString(36);
  }
  return id;
}

export class WorktreeRegistry implements Disposable {
  readonly rootDir: string;
  readonly file: string;
  private cache: WorktreeRecord[] = [];
  private foreign: readonly unknown[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly unreadableListeners = new Set<(error: string) => void>();
  private readonly watcher: FileWatcher;
  private readonly subscriptions: Disposable[] = [];
  private readonly log: (line: string) => void;
  private disposed = false;
  // Why registry.json last failed to parse or was refused; the cache keeps the records it last parsed meanwhile.
  private readError: string | undefined;

  constructor(options: WorktreeRegistryOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.file = path.join(this.rootDir, REGISTRY_FILE);
    this.log = options.log;
    fs.mkdirSync(this.rootDir, { recursive: true });
    const read = this.readSync();
    if (read) {
      this.cache = read.records;
      this.foreign = read.foreign;
    } else if (options.lastRecords) {
      this.cache = validRecords(options.lastRecords, this.rootDir, this.log).records;
    }
    this.watcher = options.watcherFactory.watch(this.rootDir, REGISTRY_FILE);
    const reload = (): void => this.reload();
    this.subscriptions.push(this.watcher.onDidCreate(reload), this.watcher.onDidChange(reload), this.watcher.onDidDelete(reload));
  }

  records(): readonly WorktreeRecord[] {
    return this.cache;
  }

  /** The `worktreeRoot` of each record this version cannot read, as written; another app version may still use those folders. */
  foreignWorktreeRoots(): string[] {
    return this.foreign.flatMap((raw) => {
      const root = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['worktreeRoot'] : undefined;
      return isAbsolutePath(root) ? [root] : [];
    });
  }

  get(id: WorktreeId): WorktreeRecord | undefined {
    return this.cache.find((r) => r.id === id);
  }

  /** The chat record, live or deleted, whose working folder or worktree root holds `folder`. */
  chatRecordFor(folder: string): ChatWorktreeRecord | undefined {
    for (const record of this.cache) {
      if (record.kind !== 'chat') continue;
      if (folderContains(record.workingFolder, folder) || folderContains(record.worktreeRoot, folder)) return record;
    }
    return undefined;
  }

  /** The live chat record whose working folder is exactly `folder`. */
  liveChatRecordAt(folder: string): ChatWorktreeRecord | undefined {
    return liveChatRecordAt(this.cache, folder);
  }

  /** The project of the chat worktree holding `folder`; never derived from path text, and adopted records have none here (AD12). */
  projectOf(folder: string): string | undefined {
    return this.chatRecordFor(folder)?.projectPath;
  }

  /** AD12 Listing: the records whose session directories the project's Chats list reads (recordsListedUnder). */
  recordsOfProject(projectPath: string): readonly WorktreeRecord[] {
    return recordsListedUnder(this.cache, projectPath, (folder) => fs.existsSync(folder));
  }

  /** Live chat records of the project. */
  liveChatRecords(projectPath: string): readonly ChatWorktreeRecord[] {
    return liveChatRecords(this.cache, projectPath);
  }

  /** Adds a chat record, re-checking its index against the file under the lock; resolves the record as written. */
  async addChat(record: Omit<ChatWorktreeRecord, 'index'>): Promise<ChatWorktreeRecord> {
    let written: ChatWorktreeRecord | undefined;
    await this.mutate((records, foreign) => {
      if (records.some((r) => r.id === record.id)) throw new Error(`A worktree record ${record.id} already exists`);
      const key = folderKey(record.projectPath);
      const live = records.filter((r): r is ChatWorktreeRecord => r.kind === 'chat' && r.deletedAt === undefined && folderKey(r.projectPath) === key);
      written = { ...record, index: smallestFreeIndex([...live.map((r) => r.index), ...foreignIndexes(foreign, key)]) };
      return [...records, written];
    });
    return written!;
  }

  async update(id: WorktreeId, patch: ChatRecordPatch): Promise<void> {
    await this.mutate((records) => records.map((r) => {
      if (r.id !== id) return r;
      if (r.kind !== 'chat') throw new Error(`Worktree ${id} is not a chat worktree`);
      const { lastAppliedTree, pendingBase, ...rest } = r;
      const next: ChatWorktreeRecord = { ...rest, ...(patch.baseCommit !== undefined ? { baseCommit: patch.baseCommit } : {}), ...(patch.branch !== undefined ? { branch: patch.branch } : {}), ...(patch.landedCommit !== undefined ? { landedCommit: patch.landedCommit } : {}) };
      const tree = 'lastAppliedTree' in patch ? patch.lastAppliedTree : lastAppliedTree;
      const pending = 'pendingBase' in patch ? patch.pendingBase : pendingBase;
      return { ...next, ...(tree !== undefined ? { lastAppliedTree: tree } : {}), ...(pending !== undefined ? { pendingBase: pending } : {}) };
    }));
  }

  /** Ends the pending base `commit` if it is still the record's: taken in, it becomes baseCommit (and landedCommit for a Merge into) and lastAppliedTree clears. */
  async settlePendingBase(id: WorktreeId, commit: string, taken: boolean): Promise<void> {
    await this.mutate((records) => records.map((r) => {
      if (r.id !== id || r.kind !== 'chat' || r.pendingBase?.commit !== commit) return r;
      const { pendingBase: settled, lastAppliedTree, ...rest } = r;
      if (!taken) return { ...rest, ...(lastAppliedTree !== undefined ? { lastAppliedTree } : {}) };
      return { ...rest, baseCommit: commit, ...(settled.side === 'project' ? { landedCommit: commit } : {}) };
    }));
  }

  /** Records that a chat works in the chat worktree, or that the user keeps it with none; written once. */
  async markUsed(id: WorktreeId, at: number = Date.now()): Promise<void> {
    const current = this.get(id);
    if (current?.kind !== 'chat' || current.usedAt !== undefined) return;
    await this.mutate((records) => records.map((r) => (r.id === id && r.kind === 'chat' && r.usedAt === undefined ? { ...r, usedAt: at } : r)));
  }

  /** Keeps the record's paths, so its chats stay listed read-only (AD12 Listing). */
  async markDeleted(id: WorktreeId, at: number = Date.now()): Promise<void> {
    await this.mutate((records) => records.map((r) => (r.id === id && r.deletedAt === undefined ? { ...r, deletedAt: at } : r)));
  }

  /** Only for a creation that never produced a folder. */
  async remove(id: WorktreeId): Promise<void> {
    await this.mutate((records) => records.filter((r) => r.id !== id));
  }

  /** Drops the deleted records among `ids` once no chat lists from or names them (AD12 Listing); a live one stays. */
  async removeDeleted(ids: readonly WorktreeId[]): Promise<void> {
    const named = new Set(ids);
    // A relocation in flight moves the session files that keep a deleted record (docs/invariants.md "Project relocation").
    const moving = (r: WorktreeRecord): boolean => isRelocationPending(r.workingFolder) || (r.projectPath !== undefined && isRelocationPending(r.projectPath));
    await this.mutate((records) => records.filter((r) => !(named.has(r.id) && r.deletedAt !== undefined && !moving(r))));
  }

  /**
   * Removes the folder under rootDir that held the record's worktree once it is empty. Taken under the registry's lock, where a
   * creation writes its record before `git worktree add` makes a folder there, so a folder another process is about to fill is
   * never removed.
   */
  async removeEmptyProjectFolder(record: Pick<ChatWorktreeRecord, 'worktreeRoot'>): Promise<void> {
    const folder = path.dirname(record.worktreeRoot);
    await this.mutate((records) => {
      if (records.some((r) => r.kind === 'chat' && r.deletedAt === undefined && folderContains(folder, r.worktreeRoot))) return records;
      try {
        fs.rmdirSync(folder);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw err;
      }
      return records;
    });
  }

  /**
   * A relocated project's records (docs/invariants.md "Project relocation"), in one write: each chat record of a pair's `from`
   * names `to` as its project, with its repository root, while its worktree stays where it is, `namedFor` the path its folder
   * was named for; an adopted one names `to` as its project. A moved live record whose index a live record of `to` holds takes
   * the smallest free one. A record already at `to` is left as it is, so a rerun writes nothing new. Throws, writing nothing,
   * when a moved record would fail validRecord.
   */
  async relocateProject(pairs: ReadonlyArray<{ readonly from: string; readonly to: string }>): Promise<void> {
    const targets = new Map(pairs.map((pair) => [folderKey(pair.from), pair.to]));
    await this.mutate((records, foreign) => {
      const moved = new Set<WorktreeId>();
      const next = records.map((r): WorktreeRecord => {
        const to = r.projectPath === undefined ? undefined : targets.get(folderKey(r.projectPath));
        if (to === undefined) return r;
        if (r.kind === 'adopted') return { ...r, projectPath: to };
        const repositoryRoot = relocatedRepositoryRoot(r.repositoryRoot, r.projectPath, to);
        if (repositoryRoot === undefined) throw new Error(`${to} does not lie in its repository as ${r.projectPath} did`);
        moved.add(r.id);
        const { namedFor: _named, ...rest } = r;
        const namedFor = r.namedFor ?? r.projectPath;
        return { ...rest, projectPath: to, repositoryRoot, ...(folderKey(worktreeFolderFor(this.rootDir, to, r.id)) === folderKey(r.worktreeRoot) ? {} : { namedFor }) };
      });
      for (const to of new Set(targets.values())) {
        const key = folderKey(to);
        const live = next.filter((r): r is ChatWorktreeRecord => r.kind === 'chat' && r.deletedAt === undefined && folderKey(r.projectPath) === key);
        const taken = [...live.filter((r) => !moved.has(r.id)).map((r) => r.index), ...foreignIndexes(foreign, key)];
        const colliding: ChatWorktreeRecord[] = [];
        for (const record of live.filter((r) => moved.has(r.id)).sort((a, b) => a.index - b.index)) {
          if (taken.includes(record.index)) colliding.push(record);
          else taken.push(record.index);
        }
        // only a colliding index changes, so a re-pointed worktree keeps its DAMOCLES_WORKTREE_INDEX wherever it can
        for (const record of colliding) {
          record.index = smallestFreeIndex(taken);
          taken.push(record.index);
        }
      }
      for (const record of next) {
        if (moved.has(record.id) && validRecord(record, this.rootDir) === undefined) throw new Error(`The relocated worktree record ${record.id} would not be valid`);
      }
      return next;
    });
  }

  /** Records a worktree opened as a project; an existing record for the same root is updated, and a deleted one revived. */
  async upsertAdopted(input: AdoptInput): Promise<AdoptedWorktreeRecord> {
    let result: AdoptedWorktreeRecord | undefined;
    await this.mutate((records) => {
      const key = folderKey(input.worktreeRoot);
      const existing = records.find((r) => folderKey(r.worktreeRoot) === key && r.deletedAt === undefined)
        ?? records.find((r) => r.kind === 'adopted' && folderKey(r.worktreeRoot) === key);
      if (existing?.kind === 'chat') throw new Error(`${input.worktreeRoot} is a chat worktree`);
      const base: AdoptedWorktreeRecord = existing?.kind === 'adopted'
        ? { ...existing }
        : { id: freshId(records), kind: 'adopted', repositoryRoot: input.repositoryRoot, worktreeRoot: input.worktreeRoot, workingFolder: input.workingFolder, createdAt: Date.now() };
      delete base.deletedAt;
      base.repositoryRoot = input.repositoryRoot;
      base.workingFolder = input.workingFolder;
      if (input.projectPath !== undefined) base.projectPath = input.projectPath;
      if (input.branch !== undefined) base.branch = input.branch;
      result = base;
      return existing ? records.map((r) => (r === existing ? base : r)) : [...records, base];
    });
    return result!;
  }

  onDidChange(listener: () => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  dispose(): void {
    this.disposed = true;
    for (const s of this.subscriptions) s.dispose();
    this.watcher.dispose();
    this.listeners.clear();
    this.unreadableListeners.clear();
  }

  /** Why registry.json does not parse, or is refused by the network rule, now; while set, the records are the ones last parsed and every write is refused. */
  unreadable(): string | undefined {
    return this.readError;
  }

  /** Fires once each time registry.json goes from parsing to not parsing or being refused by the network rule. */
  onDidBecomeUnreadable(listener: (error: string) => void): Disposable {
    this.unreadableListeners.add(listener);
    return { dispose: () => { this.unreadableListeners.delete(listener); } };
  }

  /** Re-reads the file; a watcher event and tests call it. */
  reload(): void {
    if (this.disposed) return;
    const next = this.readSync();
    if (next === undefined) return;
    this.foreign = next.foreign;
    if (JSON.stringify(next.records) === JSON.stringify(this.cache)) return;
    this.cache = next.records;
    this.emit();
  }

  // Records this version cannot read are written back unchanged, so another app version's records survive its writes. The
  // cache is then read back from the file, so it holds only validated records and never an older state than the file's.
  private async mutate(change: (records: WorktreeRecord[], foreign: readonly unknown[]) => WorktreeRecord[]): Promise<void> {
    await writeJsonConfig(this.file, (current) => {
      const parsed = current === undefined ? { records: [], foreign: [] } : parseRegistry(current, this.rootDir, this.log);
      const written = change(parsed.records, parsed.foreign);
      return `${JSON.stringify({ version: REGISTRY_VERSION, records: [...written, ...parsed.foreign] }, null, 2)}\n`;
    }, { baseFolder: this.rootDir });
    this.reload();
  }

  // undefined keeps the cache: the file could not be read, links off the store folder's share, or does not parse (the
  // settings store's rule for a broken file).
  private readSync(): { records: WorktreeRecord[]; foreign: unknown[] } | undefined {
    let text: string;
    try {
      // eslint-disable-next-line damocles/no-sync -- right before the synchronous read below, judged from the store's own folder
      if (checkConfigPathSync(this.rootDir, this.file) !== 'ok') {
        this.log(`[WorktreeRegistry] ${this.file} links to a network share or WSL path, so it is not read`);
        this.unreadableNow('it links to a network share or WSL path');
        return undefined;
      }
      text = fs.readFileSync(this.file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.readError = undefined;
        return { records: [], foreign: [] };
      }
      this.log(`[WorktreeRegistry] Could not read ${this.file}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
    try {
      const parsed = parseRegistry(text, this.rootDir, this.log);
      this.readError = undefined;
      return parsed;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`[WorktreeRegistry] ${message}; keeping the records last read and refusing writes`);
      this.unreadableNow(message);
      return undefined;
    }
  }

  private unreadableNow(error: string): void {
    const first = this.readError === undefined;
    this.readError = error;
    if (first) this.emitUnreadable(error);
  }

  private emitUnreadable(error: string): void {
    for (const listener of [...this.unreadableListeners]) {
      try {
        listener(error);
      } catch (err) {
        this.log(`[WorktreeRegistry] unreadable listener failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (err) {
        this.log(`[WorktreeRegistry] change listener failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

function smallestFreeIndex(takenIndexes: readonly number[]): number {
  const taken = new Set(takenIndexes);
  let index = 1;
  while (taken.has(index)) index++;
  return index;
}

// A record another app version wrote may still hold an index of the project's live worktrees, so none is reused.
function foreignIndexes(foreign: readonly unknown[], projectKey: string): number[] {
  const out: number[] = [];
  for (const raw of foreign) {
    if (typeof raw !== 'object' || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (r['deletedAt'] !== undefined || typeof r['projectPath'] !== 'string' || folderKey(r['projectPath']) !== projectKey) continue;
    if (typeof r['index'] === 'number' && Number.isInteger(r['index']) && r['index'] >= 1) out.push(r['index']);
  }
  return out;
}

/**
 * AD12 Listing: the records whose session folders the project's Chats list reads, every chat record of it, live or deleted,
 * whether or not its working folder is open as a project too, and every adopted record of it that is deleted or whose folder
 * `exists` does not find. Which sessions there are the project's is per session (docs/invariants.md "Worktree chats",
 * Ownership). The live list and the session mirror both read it.
 */
export function recordsListedUnder(records: readonly WorktreeRecord[], projectPath: string, exists: (folder: string) => boolean): WorktreeRecord[] {
  const key = folderKey(projectPath);
  return records.filter((r) => {
    if (r.projectPath === undefined || folderKey(r.projectPath) !== key) return false;
    return r.kind === 'chat' || r.deletedAt !== undefined || !exists(r.workingFolder);
  });
}

function freshId(records: readonly WorktreeRecord[]): WorktreeId {
  for (;;) {
    const id = newWorktreeId();
    if (!records.some((r) => r.id === id)) return id;
  }
}

/**
 * The records this version reads, and the raw ones it does not (`foreign`). The file lives in the user's home, but any process
 * can write it, so a chat record is valid only at the one folder its project and id name under `rootDir`; an invalid or
 * unknown record is never used, only carried through writes. Throws when the file is not a registry at all.
 */
export function parseRegistry(text: string, rootDir: string, log: (line: string) => void): { records: WorktreeRecord[]; foreign: unknown[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`registry.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const list = (parsed as { records?: unknown } | null)?.records;
  if (!Array.isArray(list)) throw new Error('registry.json holds no records list');
  return validRecords(list, rootDir, log);
}

// The first record of each id that passes validRecord, and every other one as it was.
function validRecords(list: readonly unknown[], rootDir: string, log: (line: string) => void): { records: WorktreeRecord[]; foreign: unknown[] } {
  const records: WorktreeRecord[] = [];
  const foreign: unknown[] = [];
  const ids = new Set<string>();
  for (const raw of list) {
    const record = validRecord(raw, rootDir);
    if (!record || ids.has(record.id)) {
      log(`[WorktreeRegistry] Not using a record this version cannot read: ${JSON.stringify(raw)?.slice(0, 300)}`);
      foreign.push(raw);
      continue;
    }
    ids.add(record.id);
    records.push(record);
  }
  return { records, foreign };
}
