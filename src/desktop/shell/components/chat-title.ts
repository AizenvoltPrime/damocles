import type { ShellState } from '../../preload/shell-channels';

/** The selected chat's name in the title bar and the focus overlay: undefined until main has read its title. */
export function chatTitleText(chat: ShellState['selectedChat'], t: (key: string) => string): string | undefined {
  if (chat?.title === undefined) return undefined;
  return chat.title || t('chats.newChat');
}

/** A chat's name in a row, a tab or a question about it: its title, else a new chat's draft's first line, else "New chat". */
export function chatName(chat: { readonly title?: string | undefined; readonly draftTitle?: string | undefined }, t: (key: string) => string): string {
  return chat.title || chat.draftTitle || t('chats.newChat');
}
