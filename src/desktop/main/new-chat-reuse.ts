import type { WorktreeStateData } from '../../shared/types/messages';
import { NEW_CHAT_ID_PREFIX } from '../preload/shell-channels';
import { idleAndEmpty, type ChatHolds } from './chat-pool';

// A daemon's core serves chats.takeNewChatDefaults only when it lists this.
export const NEW_CHAT_DEFAULTS_FEATURE = 'chats.newChatDefaults';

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

/** How a loaded chat's renewal ended: core gave it the defaults, refused or failed (renewNewChat), or it was cut short. */
export type Renewal = 'renewed' | 'refused' | 'aborted';

/** A renewal in flight, which every New Chat that chooses its chat joins. */
export interface RenewalInFlight {
  readonly renewal: Promise<Renewal>;
  // SelectionTurn.current of each New Chat that joined it
  readonly joiners: (() => boolean)[];
  readonly overtaken: AbortController;
}

/** What New Chat weighs of a project's chats, as main holds them. */
export interface NewChatReuseDeps<Chat> {
  // the project's loaded chats of the core's authority, none offline or opening in a worktree; read again once a renewal settled
  readonly loaded: () => readonly Chat[];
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
  // false: the chat did not open; true also once a later selection overtook it
  readonly unpark: (chatId: string) => Promise<boolean>;
  // whether core can give a loaded chat the defaults and model definitions a new chat starts on; without, only a parked one is reused
  readonly renews: boolean;
  // renewNewChat
  readonly renew: (chat: Chat, signal: AbortSignal) => Promise<Renewal>;
  // the renewals in flight, by chat
  readonly renewing: Map<Chat, RenewalInFlight>;
  // SelectionTurn.current of this New Chat
  readonly current: () => boolean;
  // SelectionTurns.overtaking, taken in the same synchronous step that began this New Chat's turn
  readonly overtaken: AbortSignal;
  // CoreHost.ending of the core the chats run on
  readonly ending: AbortSignal;
}

/**
 * For New Chat: shows or unparks the reusable new chat (reusableNewChat), so it gives what a fresh one would: a loaded one shows
 * once core renewed it and it is still reusable, while a parked one's session starts at its unpark. Undefined when New Chat opens
 * a fresh one at once; false when it opens one after a refused renewal, a chat no longer reusable or a parked one that did not
 * open, which only a New Chat no later selection overtook does; true when nothing more opens.
 */
export function reuseNewChat<Chat>(deps: NewChatReuseDeps<Chat>): Promise<boolean> | undefined {
  const loaded = new Map<string, Chat>();
  const candidates = (deps.renews ? deps.loaded() : []).flatMap((chat): NewChatCandidate[] => {
    const candidate = loadedCandidate(deps, chat);
    if (candidate === undefined) return [];
    loaded.set(candidate.chatId, chat);
    return [candidate];
  });
  for (const chat of deps.parked) {
    candidates.push({ chatId: chat.chatId, loaded: false, empty: true, starred: deps.starred(chat.chatId), draft: deps.draft(chat.chatId), attachments: false, setup: chat.setup !== undefined || chat.worktreeId !== undefined, viewedAt: chat.parkedAt });
  }
  const reused = reusableNewChat(candidates);
  if (reused === undefined) return undefined;
  const chat = loaded.get(reused);
  if (chat === undefined) return deps.unpark(reused).then((opened) => opened || !deps.current());
  return joinRenewal(deps, chat).then((renewal) => {
    if (renewal === 'aborted' || !deps.current()) return true;
    if (renewal === 'refused' || !stillReusable(deps, chat)) return false;
    deps.show(chat);
    return true;
  });
}

// none for a chat that is no new chat, or that core has not registered
function loadedCandidate<Chat>(deps: NewChatReuseDeps<Chat>, chat: Chat): NewChatCandidate | undefined {
  const chatId = deps.chatIdOf(chat);
  const entry = deps.entryOf(chat);
  if (!chatId.startsWith(NEW_CHAT_ID_PREFIX) || !entry) return undefined;
  const setup = entry.setup !== undefined || entry.heldPrompt !== undefined || holdsWorktree(deps.worktree(chat));
  return { chatId, loaded: true, empty: idleAndEmpty(deps.holds(chat)), starred: deps.starred(chatId), draft: deps.draft(chatId), attachments: deps.attachments(chat) > 0, setup, viewedAt: deps.viewedAt(chat) };
}

function stillReusable<Chat>(deps: NewChatReuseDeps<Chat>, chat: Chat): boolean {
  const candidate = deps.loaded().includes(chat) ? loadedCandidate(deps, chat) : undefined;
  return candidate !== undefined && reusableNewChat([candidate]) === candidate.chatId;
}

// The chat's renewal in flight, else a new one; aborted once a selection overtook every New Chat that joined it, or the core ends.
function joinRenewal<Chat>(deps: NewChatReuseDeps<Chat>, chat: Chat): Promise<Renewal> {
  let joined = deps.renewing.get(chat);
  if (joined === undefined) {
    const overtaken = new AbortController();
    const started: RenewalInFlight = { renewal: deps.renew(chat, AbortSignal.any([overtaken.signal, deps.ending])), joiners: [], overtaken };
    const forget = (): void => {
      if (deps.renewing.get(chat) === started) deps.renewing.delete(chat);
    };
    started.renewal.then(forget, forget);
    deps.renewing.set(chat, started);
    joined = started;
  }
  const renewal = joined;
  renewal.joiners.push(deps.current);
  // a later New Chat of this chat joins in the same synchronous step that began its turn, so by the microtask it has joined
  deps.overtaken.addEventListener('abort', () => queueMicrotask(() => {
    if (!renewal.joiners.some((current) => current())) renewal.overtaken.abort();
  }), { once: true });
  return renewal.renewal;
}

/** What renewing a loaded chat reads and asks. */
export interface RenewalDeps {
  // the chat's core panel id; undefined before core registered it
  readonly corePanelId: string | undefined;
  readonly isDisposed: () => boolean;
  // a remote core reads this computer's model definitions, settings and sign-ins only as relayed; none for this computer's core
  readonly relay?: () => Promise<unknown>;
  // CoreClient.takeNewChatDefaults
  readonly take: (corePanelId: string, signal: AbortSignal) => Promise<boolean>;
  // the chat's core stopped serving, which fails its requests
  readonly ended: () => boolean;
  readonly log: (line: string) => void;
}

/**
 * A loaded chat's renewal for New Chat: for a remote core, this computer's values relayed as they stand first (a failed relay leaves
 * the host what it holds, which a fresh chat would get too), then core's. Aborted once signal aborts, or a request failed with its core.
 */
export async function renewNewChat(deps: RenewalDeps, signal: AbortSignal): Promise<Renewal> {
  const { corePanelId } = deps;
  if (corePanelId === undefined) return 'refused';
  if (deps.relay) {
    try {
      await untilAborted(deps.relay(), signal);
    } catch (err) {
      if (signal.aborted) return 'aborted';
      deps.log(`relaying this computer's model definitions, settings and sign-ins before renewing it failed, so it renews on what the host holds: ${errorText(err)}`);
    }
  }
  if (signal.aborted) return 'aborted';
  if (deps.isDisposed()) return 'refused';
  try {
    return (await untilAborted(deps.take(corePanelId, signal), signal)) && !deps.isDisposed() ? 'renewed' : 'refused';
  } catch (err) {
    if (signal.aborted || deps.ended()) return 'aborted';
    deps.log(`renewing it with the new chat defaults failed, so New Chat opens another: ${errorText(err)}`);
    return 'refused';
  }
}

// rejects once signal aborts, while work runs on
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
