import type { WorktreeStateData } from '../../shared/types/messages';
import { NEW_CHAT_ID_PREFIX } from '../preload/shell-channels';
import { idleAndEmpty, type ChatHolds } from './chat-pool';

/** A new chat of the project New Chat looks at: a loaded one, or a parked one. */
export interface NewChatCandidate {
  readonly chatId: string;
  readonly loaded: boolean;
  // idleAndEmpty: no conversation and nothing that keeps it loaded (a parked one holds none)
  readonly empty: boolean;
  readonly starred: boolean;
  // main keeps a composer draft for it
  readonly draft: boolean;
  // core holds attachments in its composer, or a restore refused some
  readonly attachments: boolean;
  // a worktree choice, a worktree it works in or a first prompt held for one (holdsWorktree), or a model, effort or thinking of its own
  readonly setup: boolean;
  // higher = viewed more recently
  readonly viewedAt: number;
}

/**
 * The empty new chat New Chat focuses or unparks instead of opening another, the most recently viewed, a loaded one first.
 * A starred chat is never repurposed, nor one holding a draft, attachments or a setup. Undefined: open a fresh one.
 */
export function reusableNewChat(candidates: readonly NewChatCandidate[]): string | undefined {
  const reusable = candidates.filter((chat) => chat.empty && !chat.starred && !chat.draft && !chat.attachments && !chat.setup);
  reusable.sort((a, b) => Number(b.loaded) - Number(a.loaded) || b.viewedAt - a.viewedAt);
  return reusable[0]?.chatId;
}

/** Core's worktree state names an opt-in, a creation or a worktree; a plain chat of a trusted git project has phase none in its project. */
export function holdsWorktree(state: Pick<WorktreeStateData, 'phase' | 'place'> | undefined): boolean {
  return state !== undefined && (state.place === 'worktree' || state.phase !== 'none');
}

/** What New Chat weighs of a project's chats, as main holds them. */
export interface NewChatReuseDeps<Chat> {
  // the project's loaded chats of the core's authority, none offline or opening in a worktree
  readonly loaded: readonly Chat[];
  // the project's parked new chats of the core's authority that are not loaded
  readonly parked: readonly { readonly chatId: string; readonly setup?: object; readonly worktreeId?: string; readonly parkedAt: number }[];
  readonly chatIdOf: (chat: Chat) => string;
  // core's entry of the chat: its setup and a first prompt it holds for a worktree; undefined before core registered it
  readonly entryOf: (chat: Chat) => { readonly setup?: object; readonly heldPrompt?: readonly unknown[] } | undefined;
  // the attachments core holds in the chat's composer or a restore refused
  readonly attachments: (chat: Chat) => number;
  readonly holds: (chat: Chat) => ChatHolds;
  // core's worktree state of the chat; undefined where core reports none
  readonly worktree: (chat: Chat) => Pick<WorktreeStateData, 'phase' | 'place'> | undefined;
  readonly viewedAt: (chat: Chat) => number;
  readonly starred: (chatId: string) => boolean;
  readonly draft: (chatId: string) => boolean;
  readonly show: (chat: Chat) => void;
  // false: the chat did not open
  readonly unpark: (chatId: string) => Promise<boolean>;
}

/**
 * For New Chat: shows or unparks the reusable new chat (reusableNewChat); undefined when New Chat opens a fresh one, and false
 * once a parked one did not open, when it does too.
 */
export function reuseNewChat<Chat>(deps: NewChatReuseDeps<Chat>): Promise<boolean> | undefined {
  const loaded = new Map<string, Chat>();
  const candidates = deps.loaded.flatMap((chat): NewChatCandidate[] => {
    const chatId = deps.chatIdOf(chat);
    const entry = deps.entryOf(chat);
    if (!chatId.startsWith(NEW_CHAT_ID_PREFIX) || !entry) return [];
    loaded.set(chatId, chat);
    const setup = entry.setup !== undefined || entry.heldPrompt !== undefined || holdsWorktree(deps.worktree(chat));
    return [{ chatId, loaded: true, empty: idleAndEmpty(deps.holds(chat)), starred: deps.starred(chatId), draft: deps.draft(chatId), attachments: deps.attachments(chat) > 0, setup, viewedAt: deps.viewedAt(chat) }];
  });
  for (const chat of deps.parked) {
    candidates.push({ chatId: chat.chatId, loaded: false, empty: true, starred: deps.starred(chat.chatId), draft: deps.draft(chat.chatId), attachments: false, setup: chat.setup !== undefined || chat.worktreeId !== undefined, viewedAt: chat.parkedAt });
  }
  const reused = reusableNewChat(candidates);
  if (reused === undefined) return undefined;
  if (loaded.has(reused)) {
    deps.show(loaded.get(reused) as Chat);
    return Promise.resolve(true);
  }
  return deps.unpark(reused);
}
