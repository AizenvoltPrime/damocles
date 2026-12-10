import type { CatalogResult } from '../../core/chat-panel/session-catalog';
import { visibleText } from '../../shared/visible-text';
import { MAX_WORKTREE_DIALOG_CHATS } from '../preload/overlay-channels';
import { NEW_CHAT_ID_PREFIX, type ChatMutationResult, type ShellChat } from '../preload/shell-channels';
import type { CoreClient } from './core-client';
import type { WorktreeChat } from './worktrees/worktree-controller';

export interface DeleteToast {
  readonly count: number;
  readonly title: string;
}

export interface DeletingCore {
  readonly authority: string;
  readonly client: Pick<CoreClient, 'deleteSession'>;
}

export interface StoredChatDeleteDeps<Core extends DeletingCore, Holder> {
  // the authority's core host's run, which fails when the host has no core
  readonly onCore: <T>(authority: string, work: (core: Core) => Promise<T>) => Promise<T>;
  // the chat's work queue: runs after the work queued for that chat before
  readonly inChatQueue: <T>(chatId: string, work: () => Promise<T>) => Promise<T>;
  readonly galleryServed: (authority: string) => boolean;
  readonly loadedChat: (chatId: string) => Holder | undefined;
  // the artifacts the chat has and its title, asked before the delete for the toast alone
  readonly toastOf: (core: Core, chatId: string, holder: Holder | undefined) => Promise<DeleteToast | undefined>;
  // core deleted the chat: main forgets it and closes the holder it had before the delete
  readonly deleted: (chatId: string, holder: Holder | undefined) => void;
}

export interface StoredChatDeleted<Core> {
  readonly result: ChatMutationResult;
  readonly toast?: DeleteToast;
  readonly core: Core;
}

/**
 * Delete Chat's core for one stored chat, in the chat's work queue on its core. Core takes the session lease first and detaches
 * every holder; deleteArtifacts reaches core only when it serves the gallery. withToast: the artifacts are counted for the toast.
 * quiet: core announces no refused lease, for a caller that names the chats that stayed itself.
 */
export function deleteStoredChat<Core extends DeletingCore, Holder>(
  deps: StoredChatDeleteDeps<Core, Holder>,
  authority: string,
  chatId: string,
  deleteArtifacts: true | undefined,
  outcome: (result: CatalogResult) => ChatMutationResult,
  withToast: boolean,
  quiet?: true,
): Promise<StoredChatDeleted<Core>> {
  return deps.onCore(authority, (core) => deps.inChatQueue(chatId, async () => {
    const holder = deps.loadedChat(chatId);
    const served = deps.galleryServed(core.authority);
    const toast = served && withToast ? await deps.toastOf(core, chatId, holder) : undefined;
    const result = outcome(await core.client.deleteSession(chatId, served ? deleteArtifacts : undefined, quiet));
    if (result.ok) deps.deleted(chatId, holder);
    return { result, ...(toast ? { toast } : {}), core };
  }));
}

/**
 * The chats a worktree's Delete lists and deletes: each chat whose own group is the worktree, a design chat by its own binding
 * (PD-50), never by the parent row the shell's chat-list.ts nests it under.
 */
export function chatsGroupedUnder(chats: readonly ShellChat[], worktreeId: string): WorktreeChat[] {
  return chats.filter((chat) => chat.groupKey === worktreeId).map((chat) => ({ id: chat.id, title: chat.title, busy: chat.status !== 'idle' }));
}

export interface WorktreeChatsDeleteDeps {
  // the host lists its chats from the session mirror, which no delete reaches
  readonly mirrorListed: boolean;
  // a chat with no session file, which closing its worktree closed already
  readonly closeNewChat: (chatId: string) => void;
  // deleteStoredChat with no notice of its own: a refusal answers failed or leased, a chat already gone missing
  readonly deleteChat: (chatId: string, deleteArtifacts: true | undefined) => Promise<ChatMutationResult>;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  readonly log: (line: string) => void;
  readonly error: (message: string) => void;
}

/**
 * A removed worktree's chats the user chose to delete with it, one after another; one notice names each chat that stays (a
 * failure, a refused lease, a core that stopped, a host with no connection). A chat already gone counts as deleted. Answers
 * the chats that stay.
 */
export async function deleteRemovedWorktreeChats(deps: WorktreeChatsDeleteDeps, chats: readonly WorktreeChat[], deleteArtifacts: boolean): Promise<readonly WorktreeChat[]> {
  const kept: WorktreeChat[] = [];
  if (deps.mirrorListed) kept.push(...chats);
  else {
    for (const chat of chats) {
      if (chat.id.startsWith(NEW_CHAT_ID_PREFIX)) {
        deps.closeNewChat(chat.id);
        continue;
      }
      try {
        const result = await deps.deleteChat(chat.id, deleteArtifacts ? true : undefined);
        if (!result.ok && result.reason !== 'missing') kept.push(chat);
      } catch (err) {
        deps.log(`[chats] deleting chat ${chat.id} of a deleted worktree failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
        kept.push(chat);
      }
    }
  }
  if (kept.length > 0) deps.error(keptChatsMessage(deps.t, kept));
  return kept;
}

/** The one notice naming the chats of a deleted worktree that stayed. */
export function keptChatsMessage(t: (message: string, ...args: Array<string | number>) => string, kept: readonly WorktreeChat[]): string {
  const shown = kept.slice(0, MAX_WORKTREE_DIALOG_CHATS).map((chat) => (chat.title === '' ? t('New chat') : visibleText(chat.title)));
  const names = kept.length > shown.length ? t('{0} and {1} more', shown.join(', '), kept.length - shown.length) : shown.join(', ');
  return kept.length === 1 ? t('The chat {0} could not be deleted with its worktree.', names) : t('{0} chats could not be deleted with their worktree: {1}', kept.length, names);
}
