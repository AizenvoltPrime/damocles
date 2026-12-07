import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { isHostId } from '../../shared/host-id';
import { MIRROR_CLOCK_FILE, MIRROR_SUBCALLS_FILE, isMirrorWorktreeFolder, parseMirrorClock } from '../../shared/remote-mirror';
import { hostNoProjectKey, hostProjectKey, NO_PROJECT_KEY } from '../../shared/types/usage-stats';
import type { UsageDatabase } from './database';
import { normalizeModelKey, parseLedgerLine, parseSessionLine, type UsageLine } from './entry-parser';
import type { UsageStatsModel, UsageStatsProgress } from './worker-protocol';
import { currentHostPathOf, currentPathOf, NO_ALIASES, type RelocationAliases } from '../project-relocation/aliases';

export type FileKind = 'main' | 'subagent' | 'team' | 'background';

export type SessionPathClass =
  | { kind: 'main' }
  | { kind: 'subagent'; parentSessionId: string }
  | { kind: 'team'; parentSessionId: string; teamId: string }
  | { kind: 'skip' };

const SKIP_PATH: SessionPathClass = { kind: 'skip' };

/**
 * Classify a file under pi's sessions dir by the layout `agent-records.ts` builds. Team event logs
 * (`<parent>/teams/<teamId>.jsonl`), checkpoints and anything else are skipped.
 */
export function classifySessionPath(sessionsDir: string, filePath: string, mirror = false): SessionPathClass {
  const relative = path.relative(sessionsDir, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return SKIP_PATH;
  const parts = relative.split(/[\\/]/);
  // A host mirror keeps a project's worktree chats in its folder under worktree.<id>/ or adopted.<id>/, laid out as a session folder.
  if (mirror && parts.length > 2 && isMirrorWorktreeFolder(parts[1]!)) parts.splice(1, 1);
  if (!parts[parts.length - 1]!.endsWith('.jsonl')) return SKIP_PATH;
  if (parts.length === 2) return { kind: 'main' };
  if (parts.length === 4 && parts[2] === 'subagents') return { kind: 'subagent', parentSessionId: parts[1]! };
  if (parts.length === 6 && parts[2] === 'teams' && parts[4] === 'members') {
    return { kind: 'team', parentSessionId: parts[1]!, teamId: parts[3]! };
  }
  return SKIP_PATH;
}

/** Header `cwd`, resolved, and lowercased on win32 where paths are case-insensitive. */
export function projectKeyOf(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface IndexUsageOptions {
  db: UsageDatabase;
  sessionsDir: string;
  ledgerPath: string;
  /** `<userData>/remote`: each `<hostId>/mirror` folder is indexed too, its projects keyed per host and its times moved onto this computer's clock. */
  remoteMirrorsDir?: string;
  models: readonly UsageStatsModel[];
  /** Moved project folders: a recorded path, local or a host's, counts for the folder it moved to. */
  aliases?: RelocationAliases;
  onProgress?: (progress: UsageStatsProgress) => void;
  log: (message: string) => void;
}

export interface IndexUsageSummary {
  filesTotal: number;
  filesRead: number;
  filesFailed: number;
}

interface FileRow {
  file_id: number;
  kind: FileKind;
  session_id: string | null;
  agent_session_id: string | null;
  session_started_ms: number | null;
  project_key: string | null;
  detail: string | null;
  model_provider: string | null;
  model_id: string | null;
  size: number;
  mtime_ms: number;
  byte_offset: number;
  tail_hash: string | null;
  missing: number;
  parse_errors: number;
  client_providers: string | null;
}

interface Target {
  path: string;
  kind: FileKind;
  parentSessionId?: string;
  /** A file of a remote host's mirror: its project keys are host-qualified and its cwd is the host's path. */
  hostId?: string;
  /** The host's clock minus this computer's, as its mirror's clock file holds it when this scan listed it. */
  clockSkewMs?: number;
}

/** Mutable per-file state carried across incremental reads through the `files` row. */
interface FileState {
  sessionId: string | null;
  agentSessionId: string | null;
  startedMs: number | null;
  projectKey: string | null;
  detail: string | null;
  modelProvider: string | null;
  modelId: string | null;
  parseErrors: number;
  /** The latest credential-source entry's providers; null before one, which a local core never writes. */
  clientProviders: string[] | null;
  /** False until a session file's header line has been read; ledger lines ignore it. */
  attributed: boolean;
}

const TAIL_BYTES = 1024;
const CHUNK_BYTES = 1 << 20;
const PROGRESS_INTERVAL_MS = 100;

function listSessionFiles(sessionsDir: string, host: Pick<Target, 'hostId' | 'clockSkewMs'> = {}): Target[] {
  let names: string[];
  try {
    names = fs.readdirSync(sessionsDir, { recursive: true, encoding: 'utf8' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const main: Target[] = [];
  const nested: Target[] = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const filePath = path.join(sessionsDir, name);
    const cls = classifySessionPath(sessionsDir, filePath, host.hostId !== undefined);
    if (cls.kind === 'main') main.push({ path: filePath, kind: 'main', ...host });
    else if (cls.kind !== 'skip') nested.push({ path: filePath, kind: cls.kind, parentSessionId: cls.parentSessionId, ...host });
  }
  const byPath = (a: Target, b: Target) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  // Main files first, so a nested file finds its parent session's start time already indexed.
  return [...main.sort(byPath), ...nested.sort(byPath)];
}

/**
 * The session files of every host's mirror under `<remoteMirrorsDir>/<hostId>/mirror`, which share pi's sessions layout, and
 * the host's sub-call ledger beside them, each with the host's recorded clock skew. A folder that cannot be listed is logged
 * and left for a later scan, so it holds back no other host and none of this computer's files.
 */
function listMirrorFiles(remoteMirrorsDir: string, log: (message: string) => void): Target[] {
  const failed = (what: string, err: unknown): Target[] => {
    log(`[UsageStats] Could not list ${what}; retrying on the next scan: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  };
  let hosts: fs.Dirent[];
  try {
    hosts = fs.readdirSync(remoteMirrorsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return failed('the hosts\' mirrors', err);
  }
  return hosts
    .filter((entry) => entry.isDirectory() && isHostId(entry.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => {
      const mirror = path.join(remoteMirrorsDir, entry.name, 'mirror');
      const clockSkewMs = clockSkewOf(mirror, entry.name, log);
      if (clockSkewMs === undefined) return [];
      const host = { hostId: entry.name, clockSkewMs };
      try {
        const ledger = path.join(mirror, MIRROR_SUBCALLS_FILE);
        const ledgers: Target[] = isRegularFile(ledger) ? [{ path: ledger, kind: 'background', ...host }] : [];
        return [...listSessionFiles(mirror, host), ...ledgers];
      } catch (err) {
        return failed(`${entry.name}'s mirror`, err);
      }
    });
}

/**
 * A host's recorded clock skew, 0 until a connection that measured one synced the mirror; undefined, and the host's files wait
 * for a later scan, while the clock file cannot be read, since a row keeps the time its first index gave it.
 */
function clockSkewOf(mirror: string, hostId: string, log: (message: string) => void): number | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(mirror, MIRROR_CLOCK_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    log(`[UsageStats] Could not read the clock file of ${hostId}'s mirror; retrying on the next scan: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
  const skewMs = parseMirrorClock(text);
  if (skewMs === undefined) log(`[UsageStats] The clock file of ${hostId}'s mirror holds no skew; retrying on the next scan`);
  return skewMs;
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** A target's project key for a header or worktree path: a host's path as written, under its host; this computer's resolved. */
function targetProjectKey(target: Target, cwd: string): string {
  return target.hostId === undefined ? projectKeyOf(cwd) : hostProjectKey(target.hostId, cwd);
}

const RELOCATIONS_META_KEY = 'relocations_applied';

/** The journal and its last local and host move seqs whose re-key the index holds. */
interface AppliedRelocations {
  readonly journal?: string;
  readonly local: number;
  readonly host: number;
}

function journalThrough(aliases: RelocationAliases): AppliedRelocations {
  return {
    ...(aliases.journal !== undefined ? { journal: aliases.journal } : {}),
    local: Math.max(aliases.localSeq ?? 0, ...aliases.moves.map((move) => move.seq)),
    host: Math.max(0, ...aliases.hosts.map((move) => move.seq)),
  };
}

function appliedRelocations(db: UsageDatabase): AppliedRelocations {
  const stored = db.prepare('SELECT value FROM meta WHERE key = ?').get(RELOCATIONS_META_KEY) as { value: string } | undefined;
  if (stored === undefined) return { local: 0, host: 0 };
  const parsed = JSON.parse(stored.value) as Partial<AppliedRelocations>;
  return { ...(typeof parsed.journal === 'string' ? { journal: parsed.journal } : {}), local: Number(parsed.local ?? 0), host: Number(parsed.host ?? 0) };
}

// Rows indexed after a move hold its mapping; an index whose re-key went past this journal's would get rows that miss it. Another
// journal's seqs say nothing about this one's: it replaced that one, whose moves the rows already hold.
function aheadOf(applied: AppliedRelocations, through: AppliedRelocations): boolean {
  return applied.journal === through.journal && (applied.local > through.local || applied.host > through.host);
}

function sameRelocations(applied: AppliedRelocations, through: AppliedRelocations): boolean {
  return applied.journal === through.journal && applied.local === through.local && applied.host === through.host;
}

/**
 * Re-keys the rows the index holds to each move the index has not applied yet, in seq order, in one `BEGIN IMMEDIATE`
 * transaction with the record of the moves applied: a row under the move's old folder, dated before the move began, goes to
 * its new folder (docs/invariants.md "Project relocation", the alias rule; a row is dated by its session's start, a ledger row
 * by its own time). Rows indexed while the move was known already hold it, so each move is applied once; every move of a
 * journal that replaced the applied one is new. An old project row goes once nothing refers to it. False when the index
 * applied moves this journal does not hold yet.
 */
function rekeyRelocatedProjects(db: UsageDatabase, aliases: RelocationAliases): boolean {
  const through = journalThrough(aliases);
  const seen = appliedRelocations(db);
  if (aheadOf(seen, through)) return false;
  if (sameRelocations(seen, through)) return true;
  db.exec('BEGIN IMMEDIATE');
  try {
    const applied = appliedRelocations(db);
    if (aheadOf(applied, through)) {
      db.exec('ROLLBACK');
      return false;
    }
    const after = applied.journal === through.journal ? applied : { local: 0, host: 0 };
    const moves = [
      ...aliases.moves.filter((move) => move.seq > after.local).map(({ from, to, startedAt }) => ({ fromKey: projectKeyOf(from), toKey: projectKeyOf(to), to, startedAt, hostId: null })),
      ...aliases.hosts.filter((move) => move.seq > after.host).map(({ hostId, from, to, startedAt }) => ({ fromKey: hostProjectKey(hostId, from), toKey: hostProjectKey(hostId, to), to, startedAt, hostId })),
    ];
    for (const { fromKey, toKey, to, startedAt, hostId } of moves) {
      if (fromKey === toKey) continue;
      const before = startedAt ?? Number.MAX_SAFE_INTEGER;
      let moved = 0;
      for (const [table, dated] of [['entries', 'session_started_ms'], ['sessions', 'started_ms'], ['files', 'session_started_ms']] as const) {
        moved += Number(db.prepare(`UPDATE ${table} SET project_key = ? WHERE project_key = ? AND ${dated} < ?`).run(toKey, fromKey, before).changes);
      }
      if (moved > 0) db.prepare('INSERT INTO projects (project_key, cwd, host_id) VALUES (?, ?, ?) ON CONFLICT(project_key) DO NOTHING').run(toKey, to, hostId);
      db.prepare(`DELETE FROM projects WHERE project_key = ? AND NOT EXISTS (SELECT 1 FROM entries WHERE project_key = ?)
        AND NOT EXISTS (SELECT 1 FROM sessions WHERE project_key = ?) AND NOT EXISTS (SELECT 1 FROM files WHERE project_key = ?)`).run(fromKey, fromKey, fromKey, fromKey);
    }
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(RELOCATIONS_META_KEY, JSON.stringify(through));
    db.exec('COMMIT');
    return true;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

function tailHash(fd: number, end: number): string {
  const start = Math.max(0, end - TAIL_BYTES);
  const buf = Buffer.alloc(end - start);
  const read = fs.readSync(fd, buf, 0, buf.length, start);
  return createHash('sha1').update(buf.subarray(0, read)).digest('hex');
}

/** Calls `onLine` for each complete line in `[start, end)` and returns the offset after the last one. */
function readCompleteLines(fd: number, start: number, end: number, onLine: (line: string) => void): number {
  let pos = start;
  let consumed = start;
  let carry = Buffer.alloc(0);
  while (pos < end) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - pos));
    const read = fs.readSync(fd, chunk, 0, chunk.length, pos);
    if (read === 0) break;
    pos += read;
    const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
    let lineStart = 0;
    for (let nl = data.indexOf(0x0a, lineStart); nl !== -1; nl = data.indexOf(0x0a, lineStart)) {
      const lineEnd = nl > lineStart && data[nl - 1] === 0x0d ? nl - 1 : nl;
      if (lineEnd > lineStart) onLine(data.toString('utf8', lineStart, lineEnd));
      lineStart = nl + 1;
    }
    carry = data.subarray(lineStart);
    consumed = pos - carry.length;
  }
  return consumed;
}

const ENTRY_COLUMNS = [
  'entry_key', 'ts_ms', 'session_id', 'agent_session_id', 'session_started_ms', 'project_key', 'origin', 'kind', 'detail',
  'provider', 'model', 'model_key', 'input', 'output', 'cache_read', 'cache_write', 'cache_write_1h', 'reasoning',
  'cost_input', 'cost_output', 'cost_cache_read', 'cost_cache_write', 'cost_total', 'stop_reason', 'file_id', 'credential_source',
  'image_output',
] as const;

// A copied entry belongs to the oldest top-level session; equal start times fall back to session id, the
// nested file's own session id, then file path, so every scan order converges on the same row.
const UPSERT_ENTRY_SQL = `
INSERT INTO entries (${ENTRY_COLUMNS.join(', ')}) VALUES (${ENTRY_COLUMNS.map(() => '?').join(', ')})
ON CONFLICT(entry_key) DO UPDATE SET ${ENTRY_COLUMNS.filter((c) => c !== 'entry_key').map((c) => `${c} = excluded.${c}`).join(', ')}
WHERE (excluded.session_started_ms, coalesce(excluded.session_id, ''), coalesce(excluded.agent_session_id, ''), ?)
    < (entries.session_started_ms, coalesce(entries.session_id, ''), coalesce(entries.agent_session_id, ''),
       (SELECT path FROM files WHERE files.file_id = entries.file_id))`;

interface Statements {
  selectFile: StatementSync;
  insertFile: StatementSync;
  updateFile: StatementSync;
  upsertEntry: StatementSync;
  fillImageOutput: StatementSync;
  upsertProject: StatementSync;
  selectSession: StatementSync;
  upsertSession: StatementSync;
  setTitle: StatementSync;
  adoptNestedFiles: StatementSync;
  adoptNestedEntries: StatementSync;
  reattributeSession: StatementSync;
  reattributeEntries: StatementSync;
  reattributeFiles: StatementSync;
}

function prepareStatements(db: UsageDatabase): Statements {
  return {
    selectFile: db.prepare('SELECT * FROM files WHERE path = ?'),
    insertFile: db.prepare('INSERT INTO files (path, kind) VALUES (?, ?) RETURNING file_id'),
    updateFile: db.prepare(`UPDATE files SET session_id = ?, agent_session_id = ?, session_started_ms = ?, project_key = ?, detail = ?,
      model_provider = ?, model_id = ?, size = ?, mtime_ms = ?, byte_offset = ?, tail_hash = ?, missing = 0, parse_errors = ?,
      client_providers = ? WHERE file_id = ?`),
    upsertEntry: db.prepare(UPSERT_ENTRY_SQL),
    // A row an older build indexed without image_output (MIGRATION_V4) takes its split; the upsert never rewrites it.
    fillImageOutput: db.prepare('UPDATE entries SET image_output = ? WHERE entry_key = ? AND image_output = 0'),
    upsertProject: db.prepare('INSERT INTO projects (project_key, cwd, host_id) VALUES (?, ?, ?) ON CONFLICT(project_key) DO NOTHING'),
    selectSession: db.prepare('SELECT started_ms, project_key FROM sessions WHERE session_id = ?'),
    upsertSession: db.prepare(`INSERT INTO sessions (session_id, project_key, title, started_ms, file_id, missing) VALUES (?, ?, NULL, ?, ?, 0)
      ON CONFLICT(session_id) DO UPDATE SET project_key = excluded.project_key, started_ms = excluded.started_ms,
      file_id = excluded.file_id, missing = 0`),
    setTitle: db.prepare('UPDATE sessions SET title = ? WHERE session_id = ?'),
    // A nested file indexed before its parent's main file fell back to its own header; re-anchor it to the parent.
    adoptNestedFiles: db.prepare(`UPDATE files SET session_started_ms = ?, project_key = ?
      WHERE session_id = ? AND kind IN ('subagent', 'team') AND (session_started_ms IS NOT ? OR project_key IS NOT ?)`),
    adoptNestedEntries: db.prepare(`UPDATE entries SET session_started_ms = ?, project_key = ?
      WHERE session_id = ? AND origin IN ('subagent', 'team') AND (session_started_ms <> ? OR project_key <> ?)`),
    reattributeSession: db.prepare('UPDATE sessions SET project_key = ? WHERE session_id = ?'),
    reattributeEntries: db.prepare('UPDATE entries SET project_key = ? WHERE session_id = ?'),
    reattributeFiles: db.prepare('UPDATE files SET project_key = ? WHERE session_id = ?'),
  };
}

function emptyState(): FileState {
  return {
    sessionId: null, agentSessionId: null, startedMs: null, projectKey: null, detail: null,
    modelProvider: null, modelId: null, parseErrors: 0, clientProviders: null, attributed: false,
  };
}

function stateFromRow(row: FileRow): FileState {
  return {
    sessionId: row.session_id,
    agentSessionId: row.agent_session_id,
    startedMs: row.session_started_ms,
    projectKey: row.project_key,
    detail: row.detail,
    modelProvider: row.model_provider,
    modelId: row.model_id,
    parseErrors: row.parse_errors,
    clientProviders: row.client_providers === null ? null : (JSON.parse(row.client_providers) as string[]),
    attributed: row.session_started_ms !== null,
  };
}

class Indexer {
  private readonly db: UsageDatabase;
  private readonly stmts: Statements;
  readonly registryKeys: ReadonlySet<string>;
  private readonly aliases: RelocationAliases;
  private readonly through: AppliedRelocations;
  /** Set once another scan re-keyed the index to moves this scan's journal does not hold; the scan then writes nothing more. */
  behind = false;

  constructor(db: UsageDatabase, models: readonly UsageStatsModel[], aliases: RelocationAliases) {
    this.db = db;
    this.stmts = prepareStatements(db);
    this.registryKeys = new Set(models.map((m) => m.key));
    this.aliases = aliases;
    this.through = journalThrough(aliases);
  }

  /**
   * A path recorded at `recordedAt` (epoch ms, a host's on its own clock) as its folder is now: a project a relocation moved,
   * here or on its host, counts for its new folder.
   */
  private recorded(target: Target, folder: string, recordedAt: number | undefined): string {
    return target.hostId === undefined ? currentPathOf(this.aliases, folder, recordedAt) : currentHostPathOf(this.aliases, target.hostId, folder, recordedAt);
  }

  /** Returns false when the file vanished before it could be read, or another scan re-keyed the index to moves this scan's journal does not hold (`behind`). */
  indexFile(target: Target): boolean {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    const unchanged = (row: FileRow | undefined, of: fs.Stats) =>
      row !== undefined && row.missing === 0 && row.size === of.size && row.mtime_ms === Math.floor(of.mtimeMs);
    if (unchanged(this.stmts.selectFile.get(target.path) as FileRow | undefined, stat)) return true;

    const fd = fs.openSync(target.path, 'r');
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // Re-read the row and the size under the write lock: another window's scan may have indexed this file since the check above.
        if (!sameRelocations(appliedRelocations(this.db), this.through)) {
          this.behind = true;
          this.db.exec('ROLLBACK');
          return false;
        }
        const locked = fs.fstatSync(fd);
        const existing = this.stmts.selectFile.get(target.path) as FileRow | undefined;
        if (!unchanged(existing, locked)) this.readInto(target, existing, fd, locked.size, Math.floor(locked.mtimeMs));
        this.db.exec('COMMIT');
      } catch (err) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw err;
      }
    } finally {
      fs.closeSync(fd);
    }
    return true;
  }

  private readInto(target: Target, existing: FileRow | undefined, fd: number, size: number, mtimeMs: number): void {
    const fileId = existing?.file_id ?? Number((this.stmts.insertFile.get(target.path, target.kind) as { file_id: number }).file_id);
    // A shrink, a changed tail or a reappearing file is a rewrite: reparse from byte 0; upserts make it idempotent.
    const resume =
      existing !== undefined &&
      existing.missing === 0 &&
      size >= existing.byte_offset &&
      existing.tail_hash === tailHash(fd, existing.byte_offset);
    const start = resume ? existing.byte_offset : 0;
    const state = resume ? stateFromRow(existing) : emptyState();

    const onLine: (line: string, first: boolean) => void = target.kind === 'background'
      ? (line) => this.ledgerLine(line, state, fileId, target)
      : (line, first) => this.sessionLine(line, first, state, fileId, target);
    let first = start === 0;
    const end = readCompleteLines(fd, start, size, (line) => {
      onLine(line, first);
      first = false;
    });

    this.stmts.updateFile.run(
      state.sessionId, state.agentSessionId, state.startedMs, state.projectKey, state.detail,
      state.modelProvider, state.modelId, size, mtimeMs, end, tailHash(fd, end), state.parseErrors,
      state.clientProviders === null ? null : JSON.stringify(state.clientProviders), fileId,
    );
  }

  private sessionLine(line: string, first: boolean, state: FileState, fileId: number, target: Target): void {
    const parsed = parseSessionLine(line);
    if (first) {
      if (parsed.kind !== 'header') {
        state.parseErrors++;
        return;
      }
      this.attribute(parsed, state, fileId, target);
      return;
    }
    switch (parsed.kind) {
      case 'error':
        state.parseErrors++;
        return;
      case 'title':
        if (target.kind === 'main' && state.sessionId !== null) this.stmts.setTitle.run(parsed.name, state.sessionId);
        return;
      case 'launch':
        state.detail = parsed.detail;
        return;
      case 'project':
        this.attributeToProject(parsed.projectPath, parsed.recordedAt, state, target);
        return;
      case 'model':
        state.modelProvider = parsed.provider;
        state.modelId = parsed.model;
        return;
      case 'credentialSource':
        state.clientProviders = parsed.clientProviders;
        return;
      case 'usage': {
        if (!state.attributed) return;
        if (parsed.entryKind === 'assistant' && parsed.provider && parsed.model) {
          state.modelProvider = parsed.provider;
          state.modelId = parsed.model;
        }
        const provider = parsed.provider ?? state.modelProvider;
        this.upsertEntry(parsed, {
          sessionId: state.sessionId,
          agentSessionId: state.agentSessionId,
          startedMs: state.startedMs!,
          projectKey: state.projectKey!,
          origin: target.kind,
          detail: state.detail,
          provider,
          model: parsed.model ?? state.modelId,
          credentialSource: state.clientProviders !== null && provider !== null && !state.clientProviders.includes(provider) ? 'host' : null,
          fileId,
          target,
        });
        return;
      }
      default:
        return;
    }
  }

  private attribute(header: Extract<ReturnType<typeof parseSessionLine>, { kind: 'header' }>, state: FileState, fileId: number, target: Target): void {
    const cwd = this.recorded(target, header.cwd, header.startedMs);
    const ownProjectKey = targetProjectKey(target, cwd);
    this.stmts.upsertProject.run(ownProjectKey, cwd, target.hostId ?? null);
    state.attributed = true;
    if (target.kind === 'main') {
      state.sessionId = header.id;
      state.startedMs = header.startedMs;
      state.projectKey = ownProjectKey;
      this.stmts.upsertSession.run(header.id, ownProjectKey, header.startedMs, fileId);
      this.stmts.adoptNestedFiles.run(header.startedMs, ownProjectKey, header.id, header.startedMs, ownProjectKey);
      this.stmts.adoptNestedEntries.run(header.startedMs, ownProjectKey, header.id, header.startedMs, ownProjectKey);
      return;
    }
    const parent = this.stmts.selectSession.get(target.parentSessionId!) as { started_ms: number; project_key: string } | undefined;
    state.sessionId = target.parentSessionId!;
    state.agentSessionId = header.id;
    state.startedMs = parent?.started_ms ?? header.startedMs;
    state.projectKey = parent?.project_key ?? ownProjectKey;
  }

  // A worktree chat's header names its working folder; its worktree entry names the project its spend belongs to.
  private attributeToProject(recordedPath: string, recordedAt: number | undefined, state: FileState, target: Target): void {
    if (target.kind !== 'main' || state.sessionId === null) return;
    const projectPath = this.recorded(target, recordedPath, recordedAt);
    const projectKey = targetProjectKey(target, projectPath);
    if (state.projectKey === projectKey) return;
    this.stmts.upsertProject.run(projectKey, projectPath, target.hostId ?? null);
    this.stmts.reattributeSession.run(projectKey, state.sessionId);
    this.stmts.reattributeEntries.run(projectKey, state.sessionId);
    this.stmts.reattributeFiles.run(projectKey, state.sessionId);
    state.projectKey = projectKey;
  }

  private ledgerLine(line: string, state: FileState, fileId: number, target: Target): void {
    const parsed = parseLedgerLine(line);
    if (parsed.kind === 'error') {
      state.parseErrors++;
      return;
    }
    if (parsed.kind !== 'usage') return;
    const cwd = parsed.cwd !== null ? this.recorded(target, parsed.cwd, parsed.tsMs) : null;
    const projectKey = cwd !== null ? targetProjectKey(target, cwd) : target.hostId === undefined ? NO_PROJECT_KEY : hostNoProjectKey(target.hostId);
    this.stmts.upsertProject.run(projectKey, cwd, target.hostId ?? null);
    this.upsertEntry(parsed, {
      sessionId: parsed.sessionId,
      agentSessionId: null,
      // Ledger ids are unique per record, so the dedupe order never compares them.
      startedMs: parsed.tsMs,
      projectKey,
      origin: 'background',
      detail: parsed.purpose,
      provider: parsed.provider,
      model: parsed.model,
      credentialSource: parsed.credentialSource,
      fileId,
      target,
    });
  }

  private upsertEntry(
    line: UsageLine,
    at: {
      sessionId: string | null; agentSessionId: string | null; startedMs: number; projectKey: string; origin: FileKind;
      detail: string | null; provider: string | null; model: string | null; credentialSource: 'host' | null; fileId: number; target: Target;
    },
  ): void {
    const u = line.usage;
    const modelKey = at.provider && at.model ? normalizeModelKey(at.provider, at.model, this.registryKeys) : null;
    // A row keeps the time this write gave it: the upsert never rewrites a row from its own file, so a later skew moves only
    // rows indexed after it. session_started_ms stays the host's own clock, an ordering key compared only within one host.
    const tsMs = line.tsMs - (at.target.clockSkewMs ?? 0);
    const entryKey = `${line.id}|${line.timestamp}`;
    this.stmts.upsertEntry.run(
      entryKey, tsMs, at.sessionId, at.agentSessionId, at.startedMs, at.projectKey, at.origin,
      line.entryKind, at.detail, at.provider, at.model, modelKey, u.input, u.output, u.cacheRead, u.cacheWrite,
      u.cacheWrite1h, u.reasoning, u.cost.input, u.cost.output, u.cost.cacheRead, u.cost.cacheWrite, u.cost.total,
      line.stopReason, at.fileId, at.credentialSource, line.imageOutput, at.target.path,
    );
    if (line.imageOutput > 0) this.stmts.fillImageOutput.run(line.imageOutput, entryKey);
  }

  /** Spend rows stay; a vanished conversation loses its title and reads as deleted. */
  markMissing(seen: ReadonlySet<string>): void {
    const rows = this.db.prepare('SELECT file_id, path, kind, session_id FROM files WHERE missing = 0').all() as Array<{
      file_id: number; path: string; kind: FileKind; session_id: string | null;
    }>;
    const markFile = this.db.prepare('UPDATE files SET missing = 1 WHERE file_id = ?');
    const markSession = this.db.prepare('UPDATE sessions SET missing = 1, title = NULL WHERE session_id = ? AND file_id = ?');
    let clearedTitle = false;
    for (const row of rows) {
      if (seen.has(row.path)) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // `seen` comes from a listing taken at scan start; another window may have indexed a file created since.
        if (isGone(row.path)) {
          markFile.run(row.file_id);
          if (row.kind === 'main' && row.session_id !== null) {
            clearedTitle = Number(markSession.run(row.session_id, row.file_id).changes) > 0 || clearedTitle;
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw err;
      }
    }
    // secure_delete zeroes the database pages, but older WAL frames still hold the title until the WAL is truncated.
    if (clearedTitle) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
}

function isGone(filePath: string): boolean {
  try {
    fs.statSync(filePath);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

const MODEL_REGISTRY_META_KEY = 'model_registry';

/**
 * Re-normalizes every row's `model_key` when the registry differs from the one the index was keyed with,
 * so one model never splits across a dated and a base key. Keys depend only on registry keys.
 */
function rekeyModels(db: UsageDatabase, registryKeys: ReadonlySet<string>): void {
  const fingerprint = createHash('sha1').update([...registryKeys].sort().join('\n')).digest('hex');
  const selectStored = db.prepare('SELECT value FROM meta WHERE key = ?');
  const isCurrent = () => (selectStored.get(MODEL_REGISTRY_META_KEY) as { value: string } | undefined)?.value === fingerprint;
  if (isCurrent()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Another window with the same registry may have re-keyed since the check above.
    if (!isCurrent()) {
      const pairs = db.prepare('SELECT DISTINCT provider, model FROM entries WHERE provider IS NOT NULL AND model IS NOT NULL').all() as Array<{
        provider: string; model: string;
      }>;
      db.exec('CREATE TEMP TABLE IF NOT EXISTS model_keys (provider TEXT NOT NULL, model TEXT NOT NULL, model_key TEXT NOT NULL, PRIMARY KEY (provider, model))');
      db.exec('DELETE FROM temp.model_keys');
      const insert = db.prepare('INSERT INTO temp.model_keys (provider, model, model_key) VALUES (?, ?, ?)');
      for (const { provider, model } of pairs) insert.run(provider, model, normalizeModelKey(provider, model, registryKeys));
      db.exec(`UPDATE entries SET model_key = k.model_key FROM temp.model_keys k
        WHERE k.provider = entries.provider AND k.model = entries.model AND entries.model_key IS NOT k.model_key`);
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(MODEL_REGISTRY_META_KEY, fingerprint);
    }
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * One incremental scan of `sessionsDir` and the ledger into `db`. Each file commits in its own
 * `BEGIN IMMEDIATE` transaction, so a second window's scan serializes on the write lock. A file that
 * fails is logged and retried on the next scan; the rest still index. So do the re-key and the tail
 * steps, which must not turn an indexed scan into an error.
 */
export async function indexUsage(options: IndexUsageOptions): Promise<IndexUsageSummary> {
  const { db, sessionsDir, ledgerPath, remoteMirrorsDir, models, onProgress, log } = options;
  const aliases = options.aliases ?? NO_ALIASES;
  const failSoft = (step: string, run: () => void) => {
    try {
      run();
    } catch (err) {
      log(`[UsageStats] Could not ${step}; retrying on the next scan: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const targets = listSessionFiles(sessionsDir);
  if (remoteMirrorsDir !== undefined) targets.push(...listMirrorFiles(remoteMirrorsDir, log));
  if (fs.existsSync(ledgerPath)) targets.push({ path: ledgerPath, kind: 'background' });
  const indexer = new Indexer(db, models, aliases);
  failSoft('re-key models for the current registry', () => rekeyModels(db, indexer.registryKeys));
  let rekeyed: boolean | undefined;
  failSoft('re-key moved projects', () => {
    rekeyed = rekeyRelocatedProjects(db, aliases);
  });
  // A row indexed now holds every move of this journal, so it goes only into an index that applied exactly those.
  if (rekeyed !== true) {
    if (rekeyed === false) log('[UsageStats] The index holds project moves this scan\'s relocation journal does not yet; the next scan indexes');
    return { filesTotal: targets.length, filesRead: 0, filesFailed: 0 };
  }
  const seen = new Set<string>();
  const summary: IndexUsageSummary = { filesTotal: targets.length, filesRead: 0, filesFailed: 0 };
  let lastProgressAt = 0;
  onProgress?.({ filesDone: 0, filesTotal: targets.length });

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!;
    try {
      if (indexer.indexFile(target)) {
        seen.add(target.path);
        summary.filesRead++;
      } else if (indexer.behind) {
        log('[UsageStats] Another scan applied project moves this scan\'s relocation journal does not hold yet; the next scan indexes the rest');
        return summary;
      }
    } catch (err) {
      seen.add(target.path);
      summary.filesFailed++;
      log(`[UsageStats] Could not index ${target.path}; retrying on the next scan: ${err instanceof Error ? err.message : String(err)}`);
    }
    const now = Date.now();
    if (onProgress && (i === targets.length - 1 || now - lastProgressAt >= PROGRESS_INTERVAL_MS)) {
      lastProgressAt = now;
      onProgress({ filesDone: i + 1, filesTotal: targets.length });
    }
    // Yield so the worker answers filter queries between files.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  failSoft('mark vanished files missing', () => indexer.markMissing(seen));
  failSoft('record the scan time', () => {
    db.prepare("INSERT INTO meta (key, value) VALUES ('indexed_at_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(Date.now()));
  });
  return summary;
}
