// The editor's saved tab order (PersistedEditor.order) names a chat's page tab by its kind, its chat and the item its owner
// saves with the tab; a chat panel id holds no ':'.
export type ChatTabKind = 'page' | 'design' | 'artifact';

const CHAT_TAB_KINDS: ReadonlySet<string> = new Set<ChatTabKind>(['page', 'design', 'artifact']);

export function chatTabKey(kind: ChatTabKind, chatPanelId: string, item: string): string {
  return `${kind}:${chatPanelId}:${item}`;
}

/** The kind, chat and item of a chat tab key; undefined for any other key. */
export function parseChatTabKey(key: string): { readonly kind: ChatTabKind; readonly chatPanelId: string; readonly item: string } | undefined {
  const first = key.indexOf(':');
  const second = first < 0 ? -1 : key.indexOf(':', first + 1);
  const kind = key.slice(0, first);
  if (second < 0 || !CHAT_TAB_KINDS.has(kind) || second === first + 1 || second === key.length - 1) return undefined;
  return { kind: kind as ChatTabKind, chatPanelId: key.slice(first + 1, second), item: key.slice(second + 1) };
}
