import { catalogEntryOfPiModel, modelLabel as catalogModelLabel } from '@shared/model-vendor';
import type { ShellChat, ShellChatAction } from '../preload/shell-channels';

export type ChatGroup = 'today' | 'yesterday' | 'earlier';

// A nested row's tree line continues to the next child of the same parent, or ends at this one.
export type ChatNesting = 'continues' | 'ends';

export type ChatListRow =
  | { readonly kind: 'group'; readonly group: ChatGroup }
  | { readonly kind: 'chat'; readonly chat: ShellChat; readonly nested?: ChatNesting };

const GROUP_ORDER: readonly ChatGroup[] = ['today', 'yesterday', 'earlier'];

// Fixed row heights in rem; the virtual list positions rows from their px.
const GROUP_ROW_REM = 1.625;
const CHAT_ROW_REM = 2.875;
const NESTED_ROW_REM = 2;

/** A row's height in rem: a group header, a nested design chat or a chat. */
export const chatListRowRem = (row: ChatListRow | undefined): number => (row?.kind === 'group' ? GROUP_ROW_REM : row?.nested ? NESTED_ROW_REM : CHAT_ROW_REM);

// Day boundaries are local midnights, so a chat from 23:50 yesterday is not "Today".
export function chatGroupOf(timestamp: number, now: Date): ChatGroup {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (timestamp >= startOfToday) return 'today';
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  return timestamp >= startOfYesterday ? 'yesterday' : 'earlier';
}

/**
 * The chats under Today / Yesterday / Earlier headers, each group keeping the given order and empty groups left out. A design
 * chat follows its parent's row, nested, whatever its own date, the ones a rewind superseded after the others; one whose parent
 * is not listed, or is itself nested, stays top level.
 */
export function chatListRows(chats: readonly ShellChat[], now: Date): ChatListRow[] {
  const listed = new Set(chats.map((chat) => chat.id));
  const nestsUnder = (chat: ShellChat): string | undefined => {
    const parentId = chat.design?.parentId;
    return parentId !== undefined && parentId !== chat.id && listed.has(parentId) ? parentId : undefined;
  };
  const topLevelIds = new Set(chats.filter((chat) => nestsUnder(chat) === undefined).map((chat) => chat.id));
  const children = new Map<string, ShellChat[]>();
  const superseded = (chat: ShellChat): number => (chat.design?.superseded === true ? 1 : 0);
  const childrenOf = (id: string): ShellChat[] => [...(children.get(id) ?? [])].sort((a, b) => superseded(a) - superseded(b));
  const byGroup = new Map<ChatGroup, ShellChat[]>(GROUP_ORDER.map((group) => [group, []]));
  for (const chat of chats) {
    const parent = nestsUnder(chat);
    if (parent !== undefined && topLevelIds.has(parent)) children.set(parent, [...(children.get(parent) ?? []), chat]);
    else byGroup.get(chatGroupOf(chat.timestamp, now))?.push(chat);
  }
  return GROUP_ORDER.flatMap((group): ChatListRow[] => {
    const members = byGroup.get(group) ?? [];
    if (members.length === 0) return [];
    return [{ kind: 'group', group }, ...members.flatMap((chat): ChatListRow[] => [
      { kind: 'chat', chat },
      ...childrenOf(chat.id).map((child, index, siblings): ChatListRow => ({ kind: 'chat', chat: child, nested: index < siblings.length - 1 ? 'continues' : 'ends' })),
    ])];
  });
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
