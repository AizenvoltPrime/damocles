// The Chats list's worktree groups: one per live chat worktree record of the project, chats or not, and one per pending
// chat. Main publishes them with each list answer, so the shell never derives a group fact from its rows.
import type { ChatWorktreeRecord } from '../../../core/worktrees/registry';
import type { CoreClient } from '../core-client';
import { PENDING_GROUP_KEY_PREFIX, type ShellChat, type ShellChatList, type ShellGroupCounts, type ShellWorktreeGroup, type WorktreeMerged } from '../../preload/shell-channels';

// The finish actions, base branch and New chat here of a live chat worktree, as its chats' rows show them.
export type WorktreeGroupActions = Pick<ShellWorktreeGroup, 'baseBranch' | 'finish' | 'newChatIn'>;

/** The group a chat lists under: its pending worktree's, or its live worktree's when that is a group; else the Project folder's. */
export function groupKeyOf(chat: Pick<ShellChat, 'id' | 'worktree'>, groups: ReadonlySet<string>): string | undefined {
  const worktree = chat.worktree;
  if (worktree?.status === 'pending') return `${PENDING_GROUP_KEY_PREFIX}${chat.id}`;
  if ((worktree?.status === 'live' || worktree?.status === 'inProjectFolder') && worktree.worktreeId !== undefined && groups.has(worktree.worktreeId)) return worktree.worktreeId;
  return undefined;
}

function counts(chats: readonly ShellChat[]): ShellGroupCounts {
  return { needsYou: chats.filter((chat) => chat.status === 'waiting').length, running: chats.filter((chat) => chat.status === 'running').length };
}

/**
 * The project's groups, newest first, and its Project folder group, counted over `all`: every chat of the project, each with
 * the groupKey groupKeyOf gave it against the records' ids. merged: a live worktree's merged state, undefined for every
 * record while the host has no connection. project.folders: the project's core's folder targets, whose branch the chat
 * header reads too (D42); undefined while that core is not running.
 */
export function worktreeGroups(
  all: readonly ShellChat[],
  records: readonly ChatWorktreeRecord[],
  actions: (record: ChatWorktreeRecord) => WorktreeGroupActions,
  project: { readonly key: string; readonly folders: Pick<CoreClient, 'branchOf'> | undefined },
  merged: (record: ChatWorktreeRecord) => WorktreeMerged | undefined,
): Pick<ShellChatList, 'worktrees' | 'projectFolder'> {
  const projectBranch = project.folders?.branchOf(project.key);
  const byGroup = new Map<string | undefined, ShellChat[]>();
  for (const chat of all) {
    const chats = byGroup.get(chat.groupKey);
    if (chats) chats.push(chat);
    else byGroup.set(chat.groupKey, [chat]);
  }
  const live = records.map((record): ShellWorktreeGroup => {
    const chats = byGroup.get(record.id) ?? [];
    // a worktree whose every chat was handed back to the project folder
    const handedBack = chats.length > 0 && chats.every((chat) => chat.worktree?.status === 'inProjectFolder');
    const landed = handedBack ? undefined : merged(record);
    return {
      key: record.id,
      worktreeId: record.id,
      branch: record.branch,
      status: handedBack ? 'inProjectFolder' : 'live',
      ...actions(record),
      createdAt: record.createdAt,
      counts: counts(chats),
      ...(landed ? { merged: landed } : {}),
    };
  });
  const pending = all.flatMap((chat): ShellWorktreeGroup[] => {
    if (chat.worktree?.status !== 'pending' || chat.groupKey === undefined) return [];
    const base = chat.worktree.branch;
    return [{ key: chat.groupKey, branch: base, status: 'pending', ...(base !== '' ? { baseBranch: base } : {}), createdAt: chat.timestamp, counts: counts([chat]) }];
  });
  return {
    worktrees: [...pending, ...live].sort((a, b) => b.createdAt - a.createdAt),
    projectFolder: { ...(projectBranch !== undefined ? { branch: projectBranch } : {}), counts: counts(byGroup.get(undefined) ?? []) },
  };
}
