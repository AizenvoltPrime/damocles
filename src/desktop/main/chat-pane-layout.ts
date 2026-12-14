// Main's side of each chat's pane layout: a switch, a shell's report and a close (docs/invariants.md "Each chat keeps its own
// pane layout"). No electron: main's chats, focus and store are given.
import { NEW_CHAT_ID_PREFIX, type ShellLayout, type ShellLayoutScope } from '../preload/shell-channels';
import type { FocusPart } from './menu';
import { samePane, withPaneLayout } from './pane-layouts';
import type { WindowLayoutStore } from './window-layout-store';

type LayoutStore = Pick<WindowLayoutStore, 'sidebar' | 'setSidebar' | 'savePane' | 'paneLayoutFor'>;

export interface ChatScopes<Chat> {
  // a loaded chat by its id, a `new:<panelId>` id by its panel
  readonly loadedChat: (chatId: string) => Chat | undefined;
  // the chat's project as main places it, and its chat id now
  readonly scopeOf: (chat: Chat) => ShellLayoutScope | undefined;
}

/**
 * A shell report made under `scope` (ShellState.selected then), `shown` the chat on screen now. While the report's chat shows,
 * `change` is the shown layout's and that chat's. Otherwise its window-wide parts apply alone, and its per-chat parts go to
 * its chat only while main has that chat loaded, under the project main places it in.
 */
export function layoutReported<Chat>(
  store: LayoutStore,
  chats: ChatScopes<Chat>,
  scope: ShellLayoutScope | null,
  shown: ShellLayoutScope | undefined,
  change: (layout: ShellLayout) => ShellLayout,
): void {
  const chat = scope === null ? undefined : chats.loadedChat(scope.chatId);
  const reported = chat === undefined ? undefined : chats.scopeOf(chat);
  const showing = scope === null ? shown === undefined : reported !== undefined && shown?.projectKey === reported.projectKey && shown.chatId === reported.chatId;
  if (showing) store.setSidebar(change(store.sidebar()), reported);
  else store.savePane(reported, change);
}

export interface ChatSwitch<Chat> {
  readonly store: LayoutStore;
  readonly scopeOf: (chat: Chat) => ShellLayoutScope | undefined;
  // a reset or arrangement made while no chat showed, which the next chat shown records as its own; taking it clears it
  readonly takeOwed: () => boolean;
  readonly focused: () => FocusPart | undefined;
  // the switch changed the shown layout
  readonly shownChanged: (current: ShellLayout, next: ShellLayout) => void;
  readonly focusChat: () => void;
}

/**
 * A chat switch, before its tab swaps: its saved layout, else its project's last-used, shows at once; true when one decided
 * the panes, so the swaps leave the editor pane as it has it.
 */
export function applyChatLayout<Chat>(deps: ChatSwitch<Chat>, chat: Chat | undefined): boolean {
  const scope = chat === undefined ? undefined : deps.scopeOf(chat);
  if (!scope) return false;
  if (deps.takeOwed()) {
    deps.store.setSidebar(deps.store.sidebar(), scope);
    return true;
  }
  const pane = deps.store.paneLayoutFor(scope);
  if (!pane) return false;
  const current = deps.store.sidebar();
  const next = withPaneLayout(current, pane);
  if (samePane(current, next)) return true;
  const focused = deps.focused();
  deps.store.setSidebar(next);
  deps.shownChanged(current, next);
  if (focusAfterSwitch(focused, current, next)) deps.focusChat();
  return true;
}

/** The grid toggle's and Toggle Sidebar's rule: a part that hides while it holds focus gives focus to the chat. */
export function focusAfterSwitch(focused: FocusPart | undefined, current: ShellLayout, next: ShellLayout): boolean {
  if (focused === 'editor' || focused === 'terminal') return !next.grid.visible[focused];
  return focused === 'sidebar' && current.sidebarVisible && !next.sidebarVisible;
}

/** A chat left memory: a new chat with no session file, closed for good rather than kept for a restore, loses its entry. */
export function chatClosed(store: Pick<WindowLayoutStore, 'forgetChat'>, chatId: string, keptForRestore: boolean): void {
  if (chatId.startsWith(NEW_CHAT_ID_PREFIX) && !keptForRestore) store.forgetChat(chatId);
}
