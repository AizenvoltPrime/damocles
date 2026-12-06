import * as fs from 'fs';
import * as path from 'path';
import { DAMOCLES_WORKTREE_ENTRY } from './constants';
import { worktreeFolderOf } from '../../worktrees/personal-config';
import { entryTimeOf } from '../../worktrees/worktree-entry';
import { currentPathOf } from '../../project-relocation/aliases';
import { currentRelocations } from '../../project-relocation/current';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { CheckpointsOffReason, RestorePoint, RewindHistoryItem, SkippedFile, SkippedFilesTarget, SkippedSummary } from '@shared/types/session';
import type { CheckpointEntry, FileChange, Result } from '../checkpoints';
import { initPiLoader } from '../pi-loader';
import { RESTORE_WAIT_MS } from '../checkpoint-service';
import {
  RepoManager,
  folderRepoIdsOf,
  getFolderRepoDir,
  getFolderReposBaseDir,
  getNotRewindableEntries,
  getPreRewindEntries,
  getRepoDir,
  getGitDir,
  getIndexPath,
  readSkippedManifest,
} from '../checkpoints';
import { checkpointCommitFile } from '../checkpoints/blob-reader';
import { log } from '../../logger';
import { resolvePiSessionFile } from './reading';
import { extractOriginalInputs } from './original-input';
import { extractTerminalAttachmentCounts } from './terminal-attachments';
import { storedTypedText } from './prompt-context';
import { promptTest } from './prompt-index';
import { decisionsOnBranch, decisionView, designRoleOf } from '../../design/design-entries';
import { rewindableCheckpoints } from '../../design/design-checkpoints';

/**
 * The TRUE set of files a rewind to each `beforeCommit` would change: the live diff between the
 * current work tree and the target commit — not the turn's own `beforeCommit→afterCommit` diff.
 * This is what makes the preview honest about files the user deleted since (re-added on rewind) and
 * files created since (removed on rewind), matching what `safeCheckout` actually does
 * (`RepoManager.previewDiffs`, under the folder lock, whose wait `signal` ends). Returns null when the repo is gone or the wait
 * ended, so the caller falls back to the static per-turn counts.
 */
async function computeLiveRewindDiffs(
  cwd: string,
  repoDir: string,
  beforeCommits: readonly string[],
  capBytes: number,
  signal: AbortSignal,
): Promise<FileChange[][] | null> {
  if (beforeCommits.length === 0) return [];
  const gitDir = getGitDir(repoDir);
  if (!fs.existsSync(gitDir)) return null;
  // Only a folder repo captures the project's tracked files; a legacy repo is never widened.
  const folder = path.dirname(repoDir) === getFolderReposBaseDir();
  const repo = new RepoManager(gitDir, getIndexPath(repoDir), cwd, { capturesTracked: folder, legacy: !folder });
  return repo.previewDiffs(beforeCommits, capBytes, signal);
}

/** The user entry ids a `damocles-checkpoint` entry on `branch` references, first occurrence order. */
export function rewindableUserIdsOnBranch(branch: readonly unknown[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const cp of rewindableCheckpoints(branch)) {
    if (seen.has(cp.userEntryId)) continue;
    seen.add(cp.userEntryId);
    ids.push(cp.userEntryId);
  }
  return ids;
}

/** The prompt entry ids on `branch`, the rewind points of a chat that takes no file checkpoints. */
export function promptUserIdsOnBranch(branch: readonly SessionEntry[]): string[] {
  return branch.filter(promptTest(branch)).map((entry) => entry.id);
}

/**
 * The `compaction` entries on a branch, in tree order, mapped to compaction rewind anchors
 * (`kind: 'compaction'`). Each one's parent is the last pre-compaction message; selecting it branches
 * the tree there to recover the full pre-compaction context (conversation-only, no file restore).
 */
export function getCompactionRewindItems(
  branch: readonly unknown[],
  cwd?: string,
  checkpointDiffs?: Map<string, readonly FileChange[]>,
): RewindHistoryItem[] {
  const out: RewindHistoryItem[] = [];
  for (const entry of branch) {
    const e = entry as { type?: string; id?: unknown; summary?: unknown; timestamp?: unknown };
    if (e.type !== 'compaction' || typeof e.id !== 'string') continue;
    const base = {
      kind: 'compaction' as const,
      messageId: e.id,
      content: (typeof e.summary === 'string' ? e.summary : '').slice(0, 200),
      timestamp: typeof e.timestamp === 'string' ? Date.parse(e.timestamp) || 0 : 0,
    };
    const changes = checkpointDiffs?.get(e.id);
    if (!changes) {
      out.push({ ...base, filesAffected: 0 });
      continue;
    }
    // Mirror the prompt-item mapping in getPiRewindHistory exactly.
    const files = cwd ? changes.map((fc) => ({ path: path.resolve(cwd, fc.path), displayName: fc.path })) : [];
    const added = changes.reduce((sum, fc) => sum + fc.added, 0);
    const removed = changes.reduce((sum, fc) => sum + fc.removed, 0);
    out.push({
      ...base,
      filesAffected: changes.length,
      ...(files.length > 0 ? { files } : {}),
      ...(added || removed ? { linesChanged: { added, removed } } : {}),
    });
  }
  return out;
}

/** One checkpoint reduced to the fields the rewind partition needs (git/fs already resolved). */
export interface CheckpointRow {
  userEntryId: string;
  changes: readonly FileChange[];
  prompt: string;
  createdAt: string;
  skipped?: SkippedSummary;
}

/**
 * Split checkpoint rows (oldest→newest) into prompt anchors and a compaction-diff map. A checkpoint
 * keyed to a compaction entry enriches that anchor instead of leaking a phantom prompt row; the LAST
 * one per id wins (the shared invariant with `getPiFileCheckpointContent`'s newest-first
 * `.reverse().find`). Pure (no git/fs) so the last-wins ordering is unit-testable. Prompt items come
 * out oldest-first; the caller reverses.
 */
export function partitionCheckpointRows(
  rows: readonly CheckpointRow[],
  compactionIds: ReadonlySet<string>,
  originalInputs: ReadonlyMap<string, string>,
  cwd: string,
): { promptItemsOldestFirst: RewindHistoryItem[]; checkpointDiffsMap: Map<string, readonly FileChange[]> } {
  const promptItemsOldestFirst: RewindHistoryItem[] = [];
  const checkpointDiffsMap = new Map<string, readonly FileChange[]>();
  for (const row of rows) {
    if (compactionIds.has(row.userEntryId)) {
      checkpointDiffsMap.set(row.userEntryId, row.changes);
      continue;
    }
    const files = row.changes.map((fc) => ({ path: path.resolve(cwd, fc.path), displayName: fc.path }));
    const added = row.changes.reduce((sum, fc) => sum + fc.added, 0);
    const removed = row.changes.reduce((sum, fc) => sum + fc.removed, 0);
    promptItemsOldestFirst.push({
      kind: 'prompt' as const,
      messageId: row.userEntryId,
      content: (originalInputs.get(row.userEntryId) ?? row.prompt).slice(0, 200),
      timestamp: Date.parse(row.createdAt) || 0,
      filesAffected: row.changes.length,
      ...(files.length > 0 ? { files } : {}),
      ...(added || removed ? { linesChanged: { added, removed } } : {}),
      ...(row.skipped && row.skipped.totalCount > 0 ? { skipped: row.skipped } : {}),
    });
  }
  return { promptItemsOldestFirst, checkpointDiffsMap };
}

/** Merge prompt and compaction anchors into one newest-first list (stable on equal timestamps). */
export function mergeRewindAnchorsNewestFirst(
  promptItemsNewestFirst: readonly RewindHistoryItem[],
  compactionItems: readonly RewindHistoryItem[],
): RewindHistoryItem[] {
  return [...promptItemsNewestFirst, ...compactionItems].sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * D61: a turn before the latest hand-off made its files in the other folder, so a rewind to it restores the conversation
 * only. A hand-off is a worktree entry whose place differs from the one before it.
 */
export function markHandOffs(items: RewindHistoryItem[], entries: readonly unknown[], cwd?: string): RewindHistoryItem[] {
  let place: string | undefined;
  let conversationSeen = false;
  let handOffIndex = -1;
  // Where the chat worked from each entry index on, for the files of the turns it made there.
  const segments: Array<{ readonly from: number; readonly folder: string | undefined }> = [];
  const order = new Map<string, number>();
  entries.forEach((entry, index) => {
    const e = entry as { id?: unknown; type?: unknown; customType?: unknown; data?: { place?: unknown; projectPath?: unknown; worktreeId?: unknown } };
    if (typeof e.id === 'string') order.set(e.id, index);
    if (e.type === 'message') conversationSeen = true;
    if (e.type !== 'custom' || e.customType !== DAMOCLES_WORKTREE_ENTRY || typeof e.data?.place !== 'string') return;
    // A chat that talked before its first entry began in its project folder.
    if (segments.length === 0 && conversationSeen) segments.push({ from: 0, folder: projectNow(e.data.projectPath, entryTimeOf(entry)) });
    const before = place ?? (conversationSeen ? 'project' : undefined);
    if (before !== undefined && before !== e.data.place) handOffIndex = index;
    place = e.data.place;
    segments.push({ from: index, folder: e.data.place === 'project' ? projectNow(e.data.projectPath, entryTimeOf(entry)) : worktreeFolderOf(stringOr(e.data.worktreeId)) });
  });
  if (handOffIndex < 0) return items;
  const folderAt = (index: number): string | undefined => [...segments].reverse().find((segment) => segment.from <= index)?.folder;
  return items.map((item) => {
    const index = order.get(item.messageId) ?? Infinity;
    if (index >= handOffIndex) return item;
    const folder = folderAt(index);
    const files = item.files && cwd !== undefined && folder !== undefined
      ? item.files.map((file) => ({ ...file, path: rebase(file.path, cwd, folder) }))
      : item.files;
    return { ...item, crossesHandOff: true, ...(files ? { files } : {}) };
  });
}

function stringOr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// A recorded project path names the folder as it was at the entry's time; a relocation since moved it.
function projectNow(value: unknown, recordedAt: number | undefined): string | undefined {
  const projectPath = stringOr(value);
  return projectPath === undefined ? undefined : currentPathOf(currentRelocations().aliases, projectPath, recordedAt);
}

// A turn before a hand-off made its files in the folder it worked in then; its paths are shown there.
function rebase(file: string, from: string, to: string): string {
  const rel = path.relative(from, file);
  return rel.startsWith('..') || path.isAbsolute(rel) ? file : path.join(to, rel);
}

/** Whether the turn `messageId` came before the chat's latest hand-off, so its files are in the other folder (D61). */
export function precedesHandOff(entries: readonly unknown[], messageId: string): boolean {
  return markHandOffs([{ messageId } as RewindHistoryItem], entries)[0]?.crossesHandOff === true;
}

/**
 * Rewind history for a resumed pi session (US-013c): a `RewindHistoryItem` per checkpoint AND per
 * compaction point, newest first. Prompt items carry file-change counts from each checkpoint's
 * `fileChanges` (paths cwd-joined so the diff viewer can fetch before/after content). Compaction items
 * (`kind: 'compaction'`) carry the pi compaction entry id + summary and never restore files — selecting
 * one branches the tree at the compaction's parent to recover the full pre-compaction context.
 * `checkpointsOff` is set for a chat that takes no file checkpoints: every prompt is then a conversation-only
 * anchor and no checkpoint repo is read. `checkpointFolder` is the folder the checkpoints capture, a design chat's design folder
 * (PD-39); `cwd` finds the session file. A design chat's items also name the decisions each rewind removes.
 */
export async function getPiRewindHistory(
  cwd: string,
  sessionId: string,
  maxFileSizeBytes: number,
  checkpointsOff: CheckpointsOffReason | undefined = undefined,
  checkpointFolder: string = cwd,
  stop?: AbortSignal,
): Promise<{ items: RewindHistoryItem[]; restorePoints: RestorePoint[] }> {
  const history = await rewindHistoryOf(cwd, sessionId, maxFileSizeBytes, checkpointsOff, checkpointFolder, stop);
  return { ...history, items: withDesignDecisionsAfter(history.items, history.branch) };
}

/** In a design chat, each item's `designDecisionsAfter`: the branch's decisions at or after its entry, which a rewind there removes. */
export function withDesignDecisionsAfter(items: RewindHistoryItem[], branch: readonly unknown[]): RewindHistoryItem[] {
  if (!designRoleOf(branch)) return items;
  const index = new Map(branch.map((entry, i) => [(entry as { id?: unknown }).id, i]));
  return items.map((item) => {
    const at = index.get(item.messageId);
    const after = at === undefined ? [] : decisionsOnBranch(branch.slice(at));
    return { ...item, designDecisionsAfter: after.map(decisionView) };
  });
}

async function rewindHistoryOf(
  cwd: string,
  sessionId: string,
  maxFileSizeBytes: number,
  checkpointsOff: CheckpointsOffReason | undefined,
  checkpointFolder: string,
  stop: AbortSignal | undefined,
): Promise<{ items: RewindHistoryItem[]; restorePoints: RestorePoint[]; branch: readonly unknown[] }> {
  const none = { items: [], restorePoints: [], branch: [] };
  const pi = await initPiLoader();
  if (!pi) return none;
  const filePath = await resolvePiSessionFile(cwd, sessionId);
  if (!filePath) return none;
  try {
    const sm = await pi.SessionManager.openAsync(filePath, path.dirname(filePath));
    const branch = sm.getBranch(sm.getLeafId() ?? undefined);
    const checkpoints = [...rewindableCheckpoints(branch)];
    // A turn's recorded prompt is pi's expanded slash-command body; show the original typed input when
    // a sidecar recorded it, so the rewind list matches the transcript/up-arrow/preview.
    const originalInputs = extractOriginalInputs(branch);
    const typedText = typedTextOf(branch);
    if (checkpointsOff !== undefined) return { items: markHandOffs(conversationOnlyRewindItems(branch, originalInputs, typedText, checkpointsOff), sm.getEntries(), cwd), restorePoints: [], branch };
    // A checkpoint whose userEntryId matches a compaction entry is a compaction snapshot, not a prompt
    // turn: it must enrich the compaction anchor (below) instead of leaking a phantom empty-prompt row.
    const compactionIds = new Set<string>();
    for (const entry of branch) {
      const e = entry as { type?: string; id?: unknown };
      if (e.type === 'compaction' && typeof e.id === 'string') compactionIds.add(e.id);
    }
    // Restore points of this folder, from every branch: an undo restores files, whichever branch is open.
    const folderIds = folderRepoIdsOf(checkpointFolder);
    const preRewinds = getPreRewindEntries(sm.getEntries()).filter((r) => folderIds.has(r.folderId));
    // Prefer the live diff (what the rewind will actually do); fall back to the static per-turn diff
    // when the checkpoint repo/git is unavailable (e.g. sessions recorded before checkpoints existed).
    const liveDiffs = await liveDiffsPerTarget(
      checkpointFolder,
      [
        ...checkpoints.map((cp) => ({ repoDir: repoDirOf(cp, filePath), commit: cp.beforeCommit })),
        ...preRewinds.map((r) => ({ repoDir: getFolderRepoDir(r.folderId), commit: r.commit })),
      ],
      maxFileSizeBytes,
      stop,
    );

    // Split checkpoints into prompt anchors and a compaction-diff map, preferring each turn's live diff.
    const rows: CheckpointRow[] = checkpoints.map((cp, i) => ({
      userEntryId: cp.userEntryId,
      changes: liveDiffs[i] ?? cp.fileChanges,
      prompt: typedText(cp.userEntryId, cp.prompt),
      createdAt: cp.createdAt,
      ...(cp.v === 3 ? { skipped: cp.skipped } : {}),
    }));
    const { promptItemsOldestFirst, checkpointDiffsMap } = partitionCheckpointRows(rows, compactionIds, originalInputs, checkpointFolder);
    const rewindable = new Set(checkpoints.map((c) => c.userEntryId));
    const notRewindableItems = getNotRewindableEntries(branch)
      .filter((r) => !rewindable.has(r.userEntryId) && !compactionIds.has(r.userEntryId))
      .map((r): RewindHistoryItem => ({
        kind: 'prompt',
        messageId: r.userEntryId,
        content: (originalInputs.get(r.userEntryId) ?? typedText(r.userEntryId, userEntryText(branch, r.userEntryId))).slice(0, 200),
        timestamp: Date.parse(r.createdAt) || 0,
        filesAffected: 0,
        notRewindable: { reason: r.reason, params: r.params },
      }));
    const restorePoints = preRewinds
      .map((r, i): RestorePoint => {
        const changes = liveDiffs[checkpoints.length + i] ?? [];
        const added = changes.reduce((sum, fc) => sum + fc.added, 0);
        const removed = changes.reduce((sum, fc) => sum + fc.removed, 0);
        return {
          id: r.id,
          createdAt: Date.parse(r.createdAt) || 0,
          target: r.target,
          skipped: r.skipped,
          filesAffected: changes.length,
          ...(changes.length > 0 ? { files: changes.map((fc) => ({ path: path.resolve(checkpointFolder, fc.path), displayName: fc.path })) } : {}),
          ...(added || removed ? { linesChanged: { added, removed } } : {}),
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);

    // Merge both anchor kinds newest-first. Prompt items were collected oldest-first (reverse to
    // newest-first); compaction items interleave by timestamp so each lands at its real point in time.
    const items = mergeRewindAnchorsNewestFirst(
      [...promptItemsOldestFirst.reverse(), ...notRewindableItems],
      getCompactionRewindItems(branch, checkpointFolder, checkpointDiffsMap),
    );
    return { items: markHandOffs(items, sm.getEntries(), cwd), restorePoints, branch };
  } catch (err) {
    log('[session-store] getPiRewindHistory failed for %s: %O', sessionId, err);
    return none;
  }
}

/** Every prompt and compaction anchor, none restoring files, for a chat that takes no file checkpoints. Runs no git. */
function conversationOnlyRewindItems(
  branch: readonly SessionEntry[],
  originalInputs: ReadonlyMap<string, string>,
  typedText: (userEntryId: string, stored: string) => string,
  reason: CheckpointsOffReason,
): RewindHistoryItem[] {
  const prompts = branch.filter(promptTest(branch)).map((entry): RewindHistoryItem => ({
    kind: 'prompt',
    messageId: entry.id,
    content: (originalInputs.get(entry.id) ?? typedText(entry.id, userEntryText(branch, entry.id))).slice(0, 200),
    timestamp: Date.parse(entry.timestamp) || 0,
    filesAffected: 0,
    notRewindable: { reason, params: {} },
  }));
  return mergeRewindAnchorsNewestFirst(prompts.reverse(), getCompactionRewindItems(branch));
}

/** A user entry's stored text without the terminal attachment and IDE blocks Damocles put before it, as the transcript shows it. */
function typedTextOf(branch: readonly SessionEntry[]): (userEntryId: string, stored: string) => string {
  const attachmentCounts = extractTerminalAttachmentCounts(branch);
  return (userEntryId, stored) => storedTypedText(stored, attachmentCounts.get(userEntryId) ?? 0);
}

/** The text of the user message entry `id` on `branch`, or '' when it is not there. */
function userEntryText(branch: readonly unknown[], id: string): string {
  for (const entry of branch) {
    const e = entry as { type?: string; id?: unknown; message?: { role?: string; content?: unknown } };
    if (e.type !== 'message' || e.id !== id || e.message?.role !== 'user') continue;
    const content = e.message.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .filter((b): b is { type: 'text'; text: string } => !!b && (b as { type?: string }).type === 'text')
      .map((b) => b.text)
      .join(' ');
  }
  return '';
}

/** The repo dir holding a checkpoint's commits: the legacy per-session repo for v2, the folder repo for v3. */
export function repoDirOf(entry: CheckpointEntry, sessionFile: string): string {
  return entry.v === 3 ? getFolderRepoDir(entry.folderId) : getRepoDir(sessionFile);
}

/**
 * Each target commit's live restore diff, computed once per repo the targets use; null where the repo or
 * git is unavailable, or once the user's wait (`RESTORE_WAIT_MS` for them all) is over or `stop` aborts, so the caller falls
 * back to the static per-turn diff.
 */
async function liveDiffsPerTarget(
  cwd: string,
  targets: ReadonlyArray<{ repoDir: string; commit: string }>,
  maxFileSizeBytes: number,
  stop: AbortSignal | undefined,
): Promise<Array<FileChange[] | null>> {
  const out: Array<FileChange[] | null> = targets.map(() => null);
  const byRepo = new Map<string, number[]>();
  targets.forEach((t, i) => {
    byRepo.set(t.repoDir, [...(byRepo.get(t.repoDir) ?? []), i]);
  });
  const signal = AbortSignal.any([AbortSignal.timeout(RESTORE_WAIT_MS), ...(stop ? [stop] : [])]);
  for (const [repoDir, indices] of byRepo) {
    try {
      const diffs = await computeLiveRewindDiffs(cwd, repoDir, indices.map((i) => targets[i]!.commit), maxFileSizeBytes, signal);
      if (diffs) indices.forEach((i, k) => (out[i] = diffs[k] ?? null));
    } catch (err) {
      log('[session-store] live rewind diff for %s failed: %O', repoDir, err);
    }
  }
  return out;
}

/**
 * The pre-turn content of a file for the rewind diff viewer (US-013c): `git show <beforeCommit>:<path>`
 * from the session's bare checkpoint repo. Returns '' ONLY when the path was genuinely absent from the
 * checkpoint (file created that turn → empty "before"), and null when there is no checkpoint OR the
 * git read failed for any other reason — so the caller falls back to opening the live file instead of
 * rendering the whole current file as added on a transient error (mirrors the SDK path's create vs
 * unknown distinction).
 */
export async function getPiFileCheckpointContent(
  cwd: string,
  sessionId: string,
  userMessageId: string,
  filePath: string,
  checkpointFolder: string = cwd,
): Promise<string | null> {
  const pi = await initPiLoader();
  if (!pi) return null;
  const sessionFile = await resolvePiSessionFile(cwd, sessionId);
  if (!sessionFile) return null;
  try {
    const sm = await pi.SessionManager.openAsync(sessionFile, path.dirname(sessionFile));
    const branch = sm.getBranch(sm.getLeafId() ?? undefined);
    const cp = [...rewindableCheckpoints(branch)].reverse().find((c) => c.userEntryId === userMessageId);
    if (!cp) return null;
    const read = await checkpointCommitFile(repoDirOf(cp, sessionFile), cp.beforeCommit, path.relative(checkpointFolder, filePath).replace(/\\/g, '/'));
    // binary content would render as mojibake in the text diff viewer, so the caller opens the live file instead
    return read.kind === 'text' ? read.text : read.kind === 'absent' ? '' : null;
  } catch {
    return null;
  }
}

/**
 * The full skipped list of a turn's v3 checkpoint (the last on the active branch, as the rewind uses) or
 * of a restore point (from any branch), read from the session file and the folder repo's manifest
 * without the folder lock. A v2 checkpoint records no list.
 */
export async function getPiSkippedFiles(cwd: string, sessionId: string, target: SkippedFilesTarget, checkpointFolder: string = cwd): Promise<Result<SkippedFile[]>> {
  const pi = await initPiLoader();
  if (!pi) return { ok: false, error: 'the pi runtime is unavailable' };
  const sessionFile = await resolvePiSessionFile(cwd, sessionId);
  if (!sessionFile) return { ok: false, error: `no session file for ${sessionId}` };
  try {
    const sm = await pi.SessionManager.openAsync(sessionFile, path.dirname(sessionFile));
    if (target.kind === 'restore-point') {
      const record = getPreRewindEntries(sm.getEntries()).find((r) => r.id === target.id);
      return record ? await readSkippedManifest(record, checkpointFolder) : { ok: false, error: `no restore point ${target.id}` };
    }
    const cp = [...rewindableCheckpoints(sm.getBranch(sm.getLeafId() ?? undefined))].reverse().find((c) => c.userEntryId === target.userEntryId);
    if (!cp) return { ok: false, error: `no checkpoint for ${target.userEntryId}` };
    if (cp.v !== 3) return { ok: false, error: `the checkpoint of ${target.userEntryId} records no skipped list` };
    return await readSkippedManifest(cp, checkpointFolder);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
