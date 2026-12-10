import { catalogEntryOfPiModel, modelLabel as catalogModelLabel } from '@shared/model-vendor';
import { PROJECT_GROUP_KEY, type ShellChat, type ShellChatAction, type ShellChatList, type ShellChatView, type ShellGroupCounts, type ShellWorktreeGroup } from '../preload/shell-channels';

export type ChatGroup = 'today' | 'yesterday' | 'earlier';

// A nested row's tree line continues to the next child of the same parent, or ends at this one.
export type ChatNesting = 'continues' | 'ends';

export type ChatRow = { readonly kind: 'chat'; readonly chat: ShellChat; readonly nested?: ChatNesting };
export type DateRow = { readonly kind: 'group'; readonly group: ChatGroup } | ChatRow;

export type ChatListRow =
  | DateRow
  // "Project folder · {branch}"; folded: its chats are not listed
  | { readonly kind: 'projectGroup'; readonly branch?: string; readonly counts: ShellGroupCounts; readonly folded: boolean }
  // movable: in the saved order's reach, so it drags and moves; a pending worktree is not
  | { readonly kind: 'worktreeGroup'; readonly group: ShellWorktreeGroup; readonly folded: boolean; readonly movable: boolean };

/** How the list groups its chats: the global grouping, this project's saved group order and folded groups, and whether a search or tag filter narrows the chats. */
export interface ChatListView {
  readonly grouping: ShellChatView['grouping'];
  // ShellState.chatList.worktreeOrder: worktree ids, the first on top
  readonly order: readonly string[];
  // group keys, PROJECT_GROUP_KEY for the Project folder
  readonly folded: readonly string[];
  readonly filtering: boolean;
}

const GROUP_ORDER: readonly ChatGroup[] = ['today', 'yesterday', 'earlier'];

// Fixed row heights in rem; the virtual list positions rows from their px.
const GROUP_ROW_REM = 1.625;
// WorktreeGroupRow.vue's h-7 plus the pt-0.5 of its wrapper in ChatsSection.vue
const HEADER_ROW_REM = 1.875;
// WorktreeGroupRow.vue's merged line, h-5
const MERGED_LINE_REM = 1.25;
const CHAT_ROW_REM = 2.875;
const NESTED_ROW_REM = 2;

/** A row's height in rem: a day label, a worktree or Project folder header (a live merged one with its merged line), a nested design chat or a chat. */
export function chatListRowRem(row: ChatListRow | undefined): number {
  if (row?.kind === 'group') return GROUP_ROW_REM;
  if (row?.kind === 'worktreeGroup' && row.group.status === 'live' && row.group.merged) return HEADER_ROW_REM + MERGED_LINE_REM;
  if (row?.kind === 'projectGroup' || row?.kind === 'worktreeGroup') return HEADER_ROW_REM;
  return row?.nested ? NESTED_ROW_REM : CHAT_ROW_REM;
}

// Day boundaries are local midnights, so a chat from 23:50 yesterday is not "Today".
export function chatGroupOf(timestamp: number, now: Date): ChatGroup {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (timestamp >= startOfToday) return 'today';
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  return timestamp >= startOfYesterday ? 'yesterday' : 'earlier';
}

/** The worktree groups top to bottom: those the saved order does not name first, newest first, then the saved order's. */
export function orderedWorktreeGroups(groups: readonly ShellWorktreeGroup[], order: readonly string[]): ShellWorktreeGroup[] {
  const rank = new Map(order.map((key, index) => [key, index]));
  const missing = groups.filter((group) => !rank.has(group.key)).sort((a, b) => b.createdAt - a.createdAt);
  const saved = groups.filter((group) => rank.has(group.key)).sort((a, b) => rank.get(a.key)! - rank.get(b.key)!);
  return [...missing, ...saved];
}

/**
 * The top-level chats, and their rows with their design chats: a design chat follows its parent's row, nested, whatever its own
 * date or group, the ones a rewind superseded after the others; one whose parent is not listed, or is itself nested, stays top
 * level.
 */
function nesting(chats: readonly ShellChat[]): { readonly topLevel: ShellChat[]; readonly withChildren: (members: readonly ShellChat[]) => ChatRow[] } {
  const listed = new Set(chats.map((chat) => chat.id));
  const nestsUnder = (chat: ShellChat): string | undefined => {
    const parentId = chat.design?.parentId;
    return parentId !== undefined && parentId !== chat.id && listed.has(parentId) ? parentId : undefined;
  };
  const topLevelIds = new Set(chats.filter((chat) => nestsUnder(chat) === undefined).map((chat) => chat.id));
  const children = new Map<string, ShellChat[]>();
  const superseded = (chat: ShellChat): number => (chat.design?.superseded === true ? 1 : 0);
  const childrenOf = (id: string): ShellChat[] => [...(children.get(id) ?? [])].sort((a, b) => superseded(a) - superseded(b));
  const topLevel: ShellChat[] = [];
  for (const chat of chats) {
    const parent = nestsUnder(chat);
    if (parent !== undefined && topLevelIds.has(parent)) children.set(parent, [...(children.get(parent) ?? []), chat]);
    else topLevel.push(chat);
  }
  const withChildren = (members: readonly ShellChat[]): ChatRow[] => members.flatMap((chat): ChatRow[] => [
    { kind: 'chat', chat },
    ...childrenOf(chat.id).map((child, index, siblings): ChatRow => ({ kind: 'chat', chat: child, nested: index < siblings.length - 1 ? 'continues' : 'ends' })),
  ]);
  return { topLevel, withChildren };
}

/** The chats under Today / Yesterday / Earlier headers, each keeping the given order, empty days left out, design chats nested. */
export function chatRowsByDate(chats: readonly ShellChat[], now: Date): DateRow[] {
  const { topLevel, withChildren } = nesting(chats);
  return GROUP_ORDER.flatMap((group): DateRow[] => {
    const members = topLevel.filter((chat) => chatGroupOf(chat.timestamp, now) === group);
    return members.length === 0 ? [] : [{ kind: 'group', group }, ...withChildren(members)];
  });
}

/**
 * The chats as rows. By date: chatRowsByDate, which ignores the groups, their order and folds. By worktree: the Project folder
 * group, then the worktree groups in the saved order, each chat under the group its groupKey names (main's, never derived
 * here); a worktree group shows with no chats, the Project folder only with one. A filter hides the groups without a match and
 * shows a folded group's matches; a folded group otherwise lists only its header. Design chats nest as chatRowsByDate's do.
 */
export function chatListRows(chats: readonly ShellChat[], list: Pick<ShellChatList, 'worktrees' | 'projectFolder'>, now: Date, view: ChatListView): ChatListRow[] {
  if (view.grouping === 'date') return chatRowsByDate(chats, now);
  const { topLevel, withChildren } = nesting(chats);
  const byGroup = new Map<string, ShellChat[]>();
  for (const chat of topLevel) {
    const key = chat.groupKey ?? PROJECT_GROUP_KEY;
    const group = byGroup.get(key);
    if (group) group.push(chat);
    else byGroup.set(key, [chat]);
  }
  const folded = new Set(view.folded);
  // a filter lists a folded group's matches; the saved fold applies again once it clears
  const foldedNow = (key: string): boolean => !view.filtering && folded.has(key);
  const body = (key: string): ChatListRow[] => (foldedNow(key) ? [] : withChildren(byGroup.get(key) ?? []));

  const projectChats = byGroup.get(PROJECT_GROUP_KEY) ?? [];
  const { branch, counts } = list.projectFolder;
  const project: ChatListRow[] = projectChats.length === 0
    ? []
    : [{ kind: 'projectGroup', ...(branch !== undefined ? { branch } : {}), counts, folded: foldedNow(PROJECT_GROUP_KEY) }, ...body(PROJECT_GROUP_KEY)];
  const worktrees = orderedWorktreeGroups(list.worktrees, view.order).flatMap((group): ChatListRow[] => {
    if (view.filtering && !byGroup.has(group.key)) return [];
    return [{ kind: 'worktreeGroup', group, folded: foldedNow(group.key), movable: group.status !== 'pending' }, ...body(group.key)];
  });
  return [...project, ...worktrees];
}

/** Tag → number of chats carrying it, most used first, then alphabetical. */
export function tagCounts(chats: readonly ShellChat[]): Array<{ readonly tag: string; readonly count: number }> {
  const counts = new Map<string, number>();
  for (const chat of chats) if (chat.tag) counts.set(chat.tag, (counts.get(chat.tag) ?? 0) + 1);
  return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** Whether main offers the action on the chat's row; its menu, buttons and keys all ask this. */
export function chatOffers(chat: ShellChat, action: ShellChatAction): boolean {
  return chat.actions.includes(action);
}

/** A chat's recorded pi model as the model lists name it: core's name, else the catalog's, else its pi id. */
export function modelLabel(model: NonNullable<ShellChat['model']>): string {
  if (model.name !== undefined) return model.name;
  const entry = catalogEntryOfPiModel(model.provider, model.id);
  return entry ? catalogModelLabel(entry) : model.id;
}
