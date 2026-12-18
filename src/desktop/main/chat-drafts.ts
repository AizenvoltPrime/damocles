import type { DraftPart, DraftRecord, DraftStatus } from '../../shared/damocles-bridge';
import type { ChatAttachmentInput } from '../../shared/types/chat-attachment';
import type { UserContentBlock } from '../../shared/types/content';
import type { ChatEntry } from '../core-protocol';
import { MAX_ID_LENGTH, NEW_CHAT_ID_PREFIX } from '../preload/shell-channels';
import { panelTitle } from './chat-title';
import type { DraftStore } from './draft-store';
import { draftChars, draftFits, emptyDraft, heldPromptId, isEmptyDraft, joinedDraft, movedDraft, parseDraftPart, storedElements, storedImages, withUndelivered, type StoredDraft, type WithBlobs } from './draft-parts';
import { MAX_HELD_PROMPT_CHARS, parseHeldPrompt } from './panel-state-store';

// A daemon's core serves chats.restoreSetup and chats.restoreAttachments, publishes chatAttachments and emits chat.cleared only when
// its welcome lists this name.
export const DRAFTS_FEATURE = 'chats.drafts';

/** A chat panel as the drafts know it; its authority is main's own, never the page's. */
export interface DraftPanel {
  readonly panelId: string;
  readonly authority: string;
}

export interface ChatDraftsDeps {
  readonly store: Pick<DraftStore, 'changed' | 'remove' | 'flush' | 'keepBlobs' | 'page'>;
  // the shell state changed; called at most once per frame
  readonly publish: () => void;
  readonly frame: (run: () => void) => void;
  readonly sendStatus: (panelId: string, status: DraftStatus) => void;
  // the project a loaded chat lists in
  readonly projectOf: (panelId: string) => string | undefined;
  readonly log: (line: string) => void;
}

/** What the Chats row and the starred tab show of a chat's draft. */
export interface DraftShown {
  readonly draft: true;
  // a new chat's: its draft's first non-empty line
  readonly draftTitle?: string;
}

/** Core's pending and refused attachments of a chat, as the chatAttachments mirror carries them. */
export interface HeldAttachments {
  readonly pending: readonly ChatAttachmentInput[];
  readonly refused?: readonly ChatAttachmentInput[];
}

type Unsaved = Partial<Pick<StoredDraft, 'text' | 'images' | 'elements' | 'pending' | 'refused'>>;

interface PanelDrafts {
  readonly authority: string;
  // the conversation core bound the panel to, by the chat key its draft is filed under
  current?: string;
  // the current conversation's other names: 'same' for the unwritten session its page names and, after its first write,
  // new:<panelId>; 'cleared' for a conversation a clear replaced, whose crossing posts land here but whose reads never do
  aliases: Map<string, 'same' | 'cleared'>;
  // the composer's changes the stored draft lacks, because with them it would not fit (draftFits)
  unsaved: Unsaved;
  // part kinds the page posted past a bound of their own; the stored draft lacks them until a part of the kind fits
  refused: Set<DraftPart['kind']>;
  tooLarge: boolean;
  // restores handing the stored attachments back to core, whose publishes meanwhile do not replace them
  holds: number;
  // a hand-back failed: core lacks the stored attachments, so its publishes do not replace them until one lands
  owes: boolean;
  // the page's one read still waiting for core to bind its conversation; a newer read or the panel's close ends it
  waiter: ((held: boolean) => void) | undefined;
}

const draftKey = (authority: string, chatKey: string): string => `${authority}\n${chatKey}`;
const newChatKey = (panelId: string): string => `${NEW_CHAT_ID_PREFIX}${panelId}`;

/** A new chat's title from its draft: the first non-empty line, escaped and cut as a row's title. */
function titleOf(draft: StoredDraft): string | undefined {
  if (!draft.chatKey.startsWith(NEW_CHAT_ID_PREFIX)) return undefined;
  const line = draft.text.split('\n').find((candidate) => candidate.trim() !== '');
  return line === undefined ? undefined : panelTitle(line);
}

/**
 * The single publisher of every chat's composer draft. A page posts its own parts; core's attachments are copied from the
 * chatAttachments mirror. Drafts are keyed by authority and chat key (a session id, or new:<panelId>), and a panel reads and
 * writes only the conversation core bound it to. Nothing here reaches a core: text goes page -> main -> page.
 */
export class ChatDrafts {
  private readonly deps: ChatDraftsDeps;
  private readonly drafts = new Map<string, StoredDraft>();
  private readonly panels = new Map<string, PanelDrafts>();
  // by draftKey: presence and title as last published
  private readonly published = new Map<string, string>();
  private publishPending = false;
  // projects whose complete list a prune read, until their core says their chats changed
  private readonly pruned = new Set<string>();

  constructor(deps: ChatDraftsDeps) {
    this.deps = deps;
  }

  /** The drafts the store kept, at launch before any chat posts. */
  load(drafts: readonly StoredDraft[]): void {
    for (const draft of drafts) this.drafts.set(draftKey(draft.authority, draft.chatKey), draft);
    for (const [key, draft] of this.drafts) this.published.set(key, JSON.stringify(this.shownOf(draft)));
  }

  /**
   * Core bound the panel to a conversation (its session id, or new:<panelId>), as its entry names it: `liveSessionId`, the
   * unwritten session a new chat's page names in its posts, and `sessionBinding`, why the session bound. A new chat's first write
   * moves its draft along; a new chat's resume joins it into the resumed conversation's. True for a resume to another conversation,
   * whose stored attachments core must take in place of the ones it holds; a panel's first conversation, a first write and a clear
   * keep what core holds.
   */
  bound(panel: DraftPanel, chatKey: string, entry: Pick<ChatEntry, 'liveSessionId' | 'sessionBinding'> = {}): boolean {
    const state = this.stateOf(panel);
    const previous = state.current;
    const { liveSessionId: liveId, sessionBinding } = entry;
    const project = this.deps.projectOf(panel.panelId);
    const draft = this.drafts.get(draftKey(panel.authority, chatKey));
    if (draft && project !== undefined && draft.projectKey !== project) this.put({ ...draft, projectKey: project });
    const named = liveId !== undefined && liveId !== chatKey && !state.aliases.has(liveId);
    if (named || previous !== chatKey) this.deps.log(`[drafts] chat ${panel.panelId} holds ${chatKey}${liveId !== undefined ? `, named ${liveId} by its page` : ''}`);
    if (previous === chatKey) {
      if (named) {
        state.aliases.set(liveId, 'same');
        this.wake(state);
      }
      return false;
    }
    const newChat = newChatKey(panel.panelId);
    const resumed = sessionBinding === 'resume' && previous !== undefined;
    const firstWrite = !resumed && previous === newChat && !chatKey.startsWith(NEW_CHAT_ID_PREFIX);
    // a conversation the panel left is none of its names, so its posts and reads no longer reach it
    state.aliases = firstWrite ? new Map([...state.aliases, [newChat, 'same']]) : new Map();
    if (liveId !== undefined && liveId !== chatKey) state.aliases.set(liveId, 'same');
    state.current = chatKey;
    if (resumed) {
      // the page swaps in the resumed conversation's composer, so what the last one's draft lacked is not this one's
      state.unsaved = {};
      state.refused.clear();
      state.owes = false;
      this.status(panel.panelId, state);
      if (previous === newChat) this.join(panel, state, newChat, chatKey);
    } else if (firstWrite) this.move(panel.authority, newChat, chatKey);
    this.wake(state);
    return resumed;
  }

  /**
   * A clear replaced `from` in the panel's chat, now on `to`: its new conversation, or the session a first write since gave it. The
   * draft moves along, part by part under any draft `to` holds, and a post still naming `from` lands on `to`.
   */
  rename(panel: DraftPanel, from: string, to: string): void {
    if (from === to) return;
    const state = this.stateOf(panel);
    // the clear's event came before core's entry naming its new conversation
    if (state.current === from) {
      state.current = to;
      state.aliases = new Map();
    }
    if (state.current === to) state.aliases.set(from, 'cleared');
    this.move(panel.authority, from, to);
    this.wake(state);
  }

  /** One part a chat page posted, unchecked: filed under the conversation it names, once core bound the panel to it. */
  post(panel: DraftPanel, raw: unknown): void {
    const parsed = parseDraftPart(raw);
    if (!parsed) {
      this.deps.log(`[drafts] chat ${panel.panelId}: dropped a malformed draft part`);
      return;
    }
    const kind = 'part' in parsed ? parsed.part.kind : parsed.overBound;
    const state = this.panels.get(panel.panelId);
    const key = state ? this.filed(state, panel, 'part' in parsed ? parsed.part.sessionId : parsed.sessionId, false) : undefined;
    if (!state || key === undefined) {
      this.deps.log(`[drafts] chat ${panel.panelId}: dropped a ${kind} part for a conversation it does not hold`);
      return;
    }
    if (!('part' in parsed)) {
      this.refusePart(panel, kind);
      return;
    }
    const before = this.draftOf(panel, key);
    if (!before) {
      this.deps.log(`[drafts] chat ${panel.panelId}: not keeping a ${kind} change while its project is unknown`);
      this.refuse(panel.panelId, state, kind);
      return;
    }
    state.refused.delete(kind);
    const { value, blobs } = partFields(parsed.part);
    this.deps.store.keepBlobs(blobs);
    this.change(panel, before, value, `a ${kind} change`);
  }

  /** A part of the chat's composer passed a bound of its own (views.ts: the message bound); the page hears it too large. */
  refusePart(panel: DraftPanel, kind: DraftPart['kind']): void {
    const state = this.panels.get(panel.panelId);
    if (!state || state.authority !== panel.authority || state.current === undefined) return;
    this.deps.log(`[drafts] chat ${panel.panelId}: not keeping a ${kind} change past its bound`);
    this.refuse(panel.panelId, state, kind);
  }

  /**
   * The page-held parts of the conversation the page names, null when it has none: the stored draft with the composer's changes
   * still waiting over it, which the page's composer becomes. A read before core bound the chat to that conversation waits for the
   * bind, however long the chat takes to open; the panel's close or a newer read of its page answers it with none.
   */
  async read(panel: DraftPanel, sessionId: unknown): Promise<DraftRecord | null> {
    if (sessionId !== null && (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_ID_LENGTH)) throw new Error('A draft read names no conversation');
    // a read its page replaced, or one of a chat that closed, answers none: the page has moved past it
    if (!(await this.whenCurrent(panel, sessionId))) {
      this.deps.log(`[drafts] chat ${panel.panelId}: read no draft for a conversation it does not hold, closed or replaced by a newer read`);
      return null;
    }
    const state = this.panels.get(panel.panelId)!;
    const key = state.current!;
    // a part refused past its bound never reached main, so the composer this answers lacks it
    state.refused.clear();
    this.status(panel.panelId, state, true);
    const { pending: _pending, refused: _refused, ...waiting } = state.unsaved;
    const stored = this.drafts.get(draftKey(panel.authority, key));
    if (!stored && Object.keys(waiting).length === 0) return null;
    const { record, missing } = await this.deps.store.page({ ...(stored ?? emptyDraft(panel.authority, key, '')), ...waiting });
    if (missing > 0) this.deps.log(`[drafts] chat ${panel.panelId}: ${missing} of its draft's images and screenshots could not be read; the page gets the rest`);
    return record;
  }

  /** Core's pending and refused attachments of the panel's chat, copied into its draft; ignored while a restore holds them or one is owed. */
  attachments(panel: DraftPanel, held: HeldAttachments): void {
    const state = this.panels.get(panel.panelId);
    if (!state || state.current === undefined || state.holds > 0 || state.owes) return;
    const before = this.draftOf(panel, state.current);
    if (!before) {
      this.deps.log(`[drafts] chat ${panel.panelId}: not copying its attachments while its project is unknown`);
      return;
    }
    const fields = { pending: held.pending, refused: held.refused ?? [] };
    const kept = [state.unsaved.pending ?? before.pending, state.unsaved.refused ?? before.refused];
    if (JSON.stringify(kept) === JSON.stringify([fields.pending, fields.refused])) return;
    this.change(panel, before, fields, `${fields.pending.length + fields.refused.length} attachments`);
  }

  /** A restore or a resume hands the stored attachments back to core: until each hold is released, core's publishes do not replace them. */
  holdAttachments(panel: DraftPanel): void {
    this.stateOf(panel).holds += 1;
  }

  /** What a chat's stored draft holds for its core to re-add, by the chat key main's own record names. */
  storedAttachments(authority: string, chatKey: string): { readonly pending: readonly ChatAttachmentInput[]; readonly refused: readonly ChatAttachmentInput[] } {
    const draft = this.drafts.get(draftKey(authority, chatKey));
    return { pending: draft?.pending ?? [], refused: draft?.refused ?? [] };
  }

  /** What the composer of the conversation the panel resumed holds for its core to take: the stored set, or a join still waiting. */
  resumedAttachments(panel: DraftPanel): { readonly pending: readonly ChatAttachmentInput[]; readonly refused: readonly ChatAttachmentInput[] } {
    const state = this.panels.get(panel.panelId);
    const stored = state?.current === undefined ? { pending: [], refused: [] } : this.storedAttachments(panel.authority, state.current);
    return { pending: state?.unsaved.pending ?? stored.pending, refused: state?.unsaved.refused ?? stored.refused };
  }

  /** The conversation whose stored attachments core still lacks after a failed hand-back, once no other hand-back runs. */
  owedAttachments(panelId: string): string | undefined {
    const state = this.panels.get(panelId);
    return state?.owes === true && state.holds === 0 ? state.current : undefined;
  }

  /** A core that cannot take a draft's attachments back: the draft keeps the rest. */
  dropAttachments(authority: string, chatKey: string): void {
    const draft = this.drafts.get(draftKey(authority, chatKey));
    if (draft) this.put({ ...draft, pending: [], refused: [] });
  }

  /**
   * A hand-back is over: `handed` false when core did not take the attachments, which are then owed. Once no other holds and none
   * is owed, core's set as it stands now, when it published one, is the draft's from here.
   */
  releaseAttachments(panel: DraftPanel, held: HeldAttachments | undefined, handed = true): void {
    const state = this.panels.get(panel.panelId);
    if (!state || state.holds === 0) return;
    state.holds -= 1;
    state.owes = !handed;
    if (held) this.attachments(panel, held);
  }

  /**
   * A chat's first prompt kept across a close (rule 6) joins the draft of the chat main restores, by main's own record of it, once:
   * a draft that took that prompt already keeps it as it is. False, keeping nothing, when the draft would pass its bound.
   */
  keepPrompt(authority: string, chatKey: string, projectKey: string, blocks: readonly UserContentBlock[]): boolean {
    const before = this.drafts.get(draftKey(authority, chatKey)) ?? emptyDraft(authority, chatKey, projectKey);
    const heldPrompt = heldPromptId(blocks);
    if (before.heldPrompt === heldPrompt) return true;
    const { draft, droppedImages, blobs } = withUndelivered(before, blocks);
    if (!draftFits({ ...draft, heldPrompt }) || droppedImages > 0) {
      this.deps.log(`[drafts] chat ${chatKey}: its kept first prompt does not fit its draft`);
      return false;
    }
    this.deps.store.keepBlobs(blobs);
    this.put({ ...draft, heldPrompt });
    return true;
  }

  /** A quit's undelivered queue joins the draft of the panel's conversation. */
  keepUndelivered(panel: DraftPanel, raw: readonly unknown[]): void {
    const key = this.panels.get(panel.panelId)?.current;
    if (key === undefined || raw.length === 0) return;
    const blocks = parseHeldPrompt(raw);
    if (!blocks) {
      this.deps.log(`[drafts] chat ${panel.panelId}: not keeping ${raw.length} queued blocks, malformed or too large`);
      return;
    }
    const before = this.draftOf(panel, key);
    if (!before) {
      this.deps.log(`[drafts] chat ${panel.panelId}: not keeping ${blocks.length} queued blocks while its project is unknown`);
      return;
    }
    const { draft, droppedImages, blobs } = withUndelivered(before, blocks);
    if (!draftFits(draft)) {
      this.deps.log(`[drafts] chat ${panel.panelId}: not keeping ${blocks.length} queued blocks, the draft would be too large`);
      return;
    }
    if (droppedImages > 0) this.deps.log(`[drafts] chat ${panel.panelId}: kept the queued messages without ${droppedImages} images past a message's limit`);
    this.deps.store.keepBlobs(blobs);
    this.put(draft);
  }

  /** The chat's composer holds a change its stored draft lacks, which only its page keeps: retention leaves it loaded. */
  holdsUnsaved(panelId: string): boolean {
    const state = this.panels.get(panelId);
    return state !== undefined && (Object.keys(state.unsaved).length > 0 || state.refused.size > 0);
  }

  /** Writes the panel's draft now, before a park or an unload closes its page. */
  async flush(panel: DraftPanel): Promise<void> {
    const key = this.panels.get(panel.panelId)?.current;
    if (key !== undefined) await this.deps.store.flush(panel.authority, key);
  }

  /** The panel left memory; its drafts stay, and a read still waiting answers none. */
  closed(panelId: string): void {
    const state = this.panels.get(panelId);
    if (!state) return;
    this.panels.delete(panelId);
    state.waiter?.(false);
  }

  /** A send, a close of a new chat or a delete: the chat's draft goes. */
  drop(authority: string, chatKey: string): void {
    const key = draftKey(authority, chatKey);
    if (!this.drafts.delete(key)) return;
    this.deps.store.remove(authority, chatKey);
    this.changed(key, undefined);
  }

  forgetAuthority(authority: string): void {
    for (const draft of [...this.drafts.values()]) if (draft.authority === authority) this.drop(draft.authority, draft.chatKey);
  }

  forgetProjects(gone: (projectKey: string) => boolean): void {
    for (const draft of [...this.drafts.values()]) if (gone(draft.projectKey)) this.drop(draft.authority, draft.chatKey);
  }

  relocate(from: string, to: string): void {
    for (const draft of [...this.drafts.values()]) if (draft.projectKey === from) this.put({ ...draft, projectKey: to });
  }

  /** A new chat's draft goes once the chat is neither loaded nor parked. */
  pruneNewChats(listed: (authority: string, chatKey: string) => boolean): void {
    for (const draft of [...this.drafts.values()]) {
      if (draft.chatKey.startsWith(NEW_CHAT_ID_PREFIX) && !listed(draft.authority, draft.chatKey)) this.drop(draft.authority, draft.chatKey);
    }
  }

  /** A project's stored chats were listed: a draft of a session its core no longer lists, and no chat holds, goes. */
  async prune(projectKey: string, rows: readonly { readonly id: string }[], completeList: () => Promise<readonly { readonly id: string }[]>, loaded: (chatKey: string) => boolean): Promise<void> {
    const stored = (): StoredDraft[] => [...this.drafts.values()].filter((draft) => draft.projectKey === projectKey && !draft.chatKey.startsWith(NEW_CHAT_ID_PREFIX));
    const listed = new Set(rows.map((row) => row.id));
    if (this.pruned.has(projectKey) || stored().every((draft) => listed.has(draft.chatKey))) return;
    this.pruned.add(projectKey);
    const kept = new Set((await completeList()).map((row) => row.id));
    for (const draft of stored()) {
      if (kept.has(draft.chatKey) || loaded(draft.chatKey)) continue;
      this.deps.log(`[drafts] dropping the draft of ${draft.chatKey}, whose session is gone`);
      this.drop(draft.authority, draft.chatKey);
    }
  }

  /** A core says a project's chats changed, or every project of its authority when projectKey is undefined. */
  catalogChanged(authority: string, projectKey: string | undefined, authorityOf: (key: string) => string): void {
    for (const key of [...this.pruned]) if (projectKey === undefined ? authorityOf(key) === authority : key === projectKey) this.pruned.delete(key);
  }

  has(authority: string, chatKey: string): boolean {
    return this.drafts.has(draftKey(authority, chatKey));
  }

  /** What a row or a tab shows of the chat's draft; undefined when it has none. */
  shown(authority: string, chatKey: string): DraftShown | undefined {
    const draft = this.drafts.get(draftKey(authority, chatKey));
    return draft ? this.shownOf(draft) : undefined;
  }

  private shownOf(draft: StoredDraft): DraftShown {
    const title = titleOf(draft);
    return { draft: true, ...(title !== undefined ? { draftTitle: title } : {}) };
  }

  // The panel's current conversation when the page names it or, for a post, any of its aliases; a read never follows a clear's.
  private filed(state: PanelDrafts, panel: DraftPanel, sessionId: string | null, read: boolean): string | undefined {
    const name = sessionId ?? newChatKey(panel.panelId);
    if (state.authority !== panel.authority || state.current === undefined) return undefined;
    const alias = state.aliases.get(name);
    return name === state.current || alias === 'same' || (!read && alias === 'cleared') ? state.current : undefined;
  }

  // The draft a change starts from: the stored one, else an empty one in the chat's project; none while that is unknown.
  private draftOf(panel: DraftPanel, chatKey: string): StoredDraft | undefined {
    const stored = this.drafts.get(draftKey(panel.authority, chatKey));
    if (stored) return stored;
    const projectKey = this.deps.projectOf(panel.panelId);
    return projectKey === undefined ? undefined : emptyDraft(panel.authority, chatKey, projectKey);
  }

  // A clear's or a first write's move: part by part, `to`'s own parts kept; a move that would not fit leaves `from` as it is.
  private move(authority: string, from: string, to: string): void {
    const source = this.drafts.get(draftKey(authority, from));
    if (!source) return;
    const moved = movedDraft(this.drafts.get(draftKey(authority, to)), source, to);
    if (!draftFits(moved)) {
      this.deps.log(`[drafts] the draft of ${from} does not fit beside the draft of ${to}, so it stays under its key`);
      return;
    }
    this.drop(authority, from);
    this.put(moved);
  }

  // A new chat's resume: its draft joins the resumed conversation's, and a join that would not fit waits as the composer's change.
  private join(panel: DraftPanel, state: PanelDrafts, from: string, to: string): void {
    const source = this.drafts.get(draftKey(panel.authority, from));
    if (!source) return;
    this.drop(panel.authority, from);
    const joined = joinedDraft(this.drafts.get(draftKey(panel.authority, to)) ?? emptyDraft(panel.authority, to, this.deps.projectOf(panel.panelId) ?? source.projectKey), source);
    if (draftFits(joined)) {
      this.put(joined);
      return;
    }
    this.deps.log(`[drafts] chat ${panel.panelId}: the new chat's draft joined into ${to} would hold ${draftChars(joined)} characters (at most ${MAX_HELD_PROMPT_CHARS}), so it waits`);
    const { text, images, elements, pending, refused } = joined;
    state.unsaved = { text, images, elements, pending, refused };
    this.status(panel.panelId, state);
  }

  private stateOf(panel: DraftPanel): PanelDrafts {
    let state = this.panels.get(panel.panelId);
    if (!state) {
      state = { authority: panel.authority, aliases: new Map(), unsaved: {}, refused: new Set(), tooLarge: false, holds: 0, owes: false, waiter: undefined };
      this.panels.set(panel.panelId, state);
    }
    return state;
  }

  private whenCurrent(panel: DraftPanel, sessionId: string | null): Promise<boolean> {
    const state = this.stateOf(panel);
    // a page's newer read replaces this one, so a page holds at most one read here
    state.waiter?.(false);
    const current = (): boolean => this.filed(state, panel, sessionId, true) !== undefined;
    if (current()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = (held: boolean): void => {
        if (held && !current()) return;
        if (state.waiter === waiter) state.waiter = undefined;
        resolve(held);
      };
      state.waiter = waiter;
    });
  }

  private wake(state: PanelDrafts): void {
    state.waiter?.(true);
  }

  // A composer change stores the composer whole, every change still waiting included, or none of it: the stored draft is always
  // one the composer held, and one a launch reads back. The page hears whether any change waits.
  private change(panel: DraftPanel, before: StoredDraft, fields: Unsaved, what: string): void {
    const state = this.stateOf(panel);
    const unsaved = { ...state.unsaved, ...fields };
    const next = { ...before, ...unsaved };
    if (!draftFits(next)) {
      this.deps.log(`[drafts] chat ${panel.panelId}: not keeping ${what}: the draft would hold ${draftChars(next)} characters (at most ${MAX_HELD_PROMPT_CHARS}), ${next.images.length} images, ${next.elements.length} element picks and ${next.pending.length + next.refused.length} attachments`);
      state.unsaved = unsaved;
      this.status(panel.panelId, state);
      return;
    }
    state.unsaved = {};
    this.status(panel.panelId, state);
    this.put(next);
  }

  private refuse(panelId: string, state: PanelDrafts, kind: DraftPart['kind']): void {
    state.refused.add(kind);
    this.status(panelId, state);
  }

  // tooLarge while a change waits or a refused part's kind has not fit since; sent on each change of it, and on each read. A
  // change also publishes the shell state: holdsUnsaved, which it mirrors, is in it (ShellChat.holds).
  private status(panelId: string, state: PanelDrafts, always = false): void {
    const tooLarge = Object.keys(state.unsaved).length > 0 || state.refused.size > 0;
    if (state.tooLarge === tooLarge && !always) return;
    if (state.tooLarge !== tooLarge) this.publishSoon();
    state.tooLarge = tooLarge;
    this.deps.sendStatus(panelId, { tooLarge });
  }

  private put(draft: StoredDraft): void {
    const key = draftKey(draft.authority, draft.chatKey);
    if (isEmptyDraft(draft)) {
      this.drop(draft.authority, draft.chatKey);
      return;
    }
    this.drafts.set(key, draft);
    this.deps.store.changed(draft);
    this.changed(key, draft);
  }

  // Presence and title only: a keystroke that changes neither publishes nothing.
  private changed(key: string, draft: StoredDraft | undefined): void {
    const shown = draft ? JSON.stringify(this.shownOf(draft)) : undefined;
    if (this.published.get(key) === shown) return;
    if (shown === undefined) this.published.delete(key);
    else this.published.set(key, shown);
    this.publishSoon();
  }

  private publishSoon(): void {
    if (this.publishPending) return;
    this.publishPending = true;
    this.deps.frame(() => {
      this.publishPending = false;
      this.deps.publish();
    });
  }
}

function partFields(part: DraftPart): WithBlobs<Partial<StoredDraft>> {
  if (part.kind === 'text') return { value: { text: part.text }, blobs: new Map() };
  if (part.kind === 'images') {
    const { value, blobs } = storedImages(part.images);
    return { value: { images: value }, blobs };
  }
  const { value, blobs } = storedElements(part.elements);
  return { value: { elements: value }, blobs };
}
