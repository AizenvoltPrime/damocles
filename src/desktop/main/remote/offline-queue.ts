import { extractTextFromContent } from '../../../shared/utils';
import type { UserContentBlock } from '../../../shared/types/content';
import type { PanelQueuedMessage } from '../../preload/panel-channels';
import { isPanelToken, parseContent, type HeldPlace, type OfflineEntry, type QueuedPanel } from './remote-state';

// remote-state.json holds every page's messages and is rewritten whole on each change, so a page holds at most this many
export const MAX_HELD_PER_PANEL = 50;
// and every page together at most this many bytes of message content (images are base64 text)
export const MAX_HELD_BYTES: number = 8 * 1024 * 1024;
// core answers a flushed message as it takes it; one unanswered this long while the host stayed connected got an answer
// this queue does not read (an extension command commits no prompt)
export const VERDICT_WAIT_MS = 60_000;
// a page whose session core has not announced, or whose host has not answered HeldFlushesDeps.storedNothing, this long after
// its set-up got an answer this queue does not read (a start that failed, a rejoin that only cleared its conversation), read
// as VERDICT_WAIT_MS reads core's silence on a verdict; what it held for a new chat then goes as flushTarget gives it unconfirmed
export const CONVERSATION_WAIT_MS: number = VERDICT_WAIT_MS;
const CONFIRMED_NONE: ReadonlySet<string> = new Set();

// What a flush hands the chat's relay: the page's own message, naming the conversation it goes to (flushTarget).
export interface QueuedSend {
  readonly type: 'sendMessage' | 'queueMessage';
  readonly content: string | UserContentBlock[];
  readonly sessionId: string | null;
}

// The conversation a chat page shows, as the last sessionStarted core posted it says; stored: it has a session file.
export interface ShownConversation {
  readonly sessionId: string;
  readonly stored: boolean;
}

// What main read of a remote chat page from the core messages relayed to it.
export interface ShownChat {
  readonly conversation?: ShownConversation;
  // workspaceFolderUpdate's panelFolderKey: core's key of the folder the chat works in
  readonly folderKey?: string;
  // worktreeState: the chat works in a chat worktree, or its first send creates one
  readonly worktree?: 'worktree' | 'optIn';
  readonly design?: true;
  // the core attach main read it over (HeldFlushes): a new one once that core ended
  readonly attach?: object;
}

const SHOWN_CHAT_TYPES: ReadonlySet<string> = new Set(['sessionStarted', 'workspaceFolderUpdate', 'worktreeState', 'noWorktreeState', 'designState']);

/** The chat after a core message to its page of `type`; the same object when the message changes nothing main reads. */
export function shownChatAfter(chat: ShownChat | undefined, type: string, json: string): ShownChat | undefined {
  if (!SHOWN_CHAT_TYPES.has(type)) return chat;
  let message: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null || (parsed as { type?: unknown }).type !== type) return chat;
    message = parsed as Record<string, unknown>;
  } catch {
    return chat;
  }
  const base = chat ?? {};
  switch (type) {
    case 'sessionStarted': {
      const { sessionId, stored } = message;
      if (typeof sessionId !== 'string' || sessionId === '') return chat;
      // a replay that failed names a stored conversation without saying so
      return { ...base, conversation: { sessionId, stored: stored !== false } };
    }
    case 'workspaceFolderUpdate': {
      const folderKey = message['panelFolderKey'];
      return typeof folderKey === 'string' && folderKey !== '' ? { ...base, folderKey } : chat;
    }
    case 'designState': {
      const { design: _shown, ...others } = base;
      return typeof message['design'] === 'object' && message['design'] !== null ? { ...others, design: true } : others;
    }
    default: {
      const { worktree: _shown, ...others } = base;
      const { place, phase } = message;
      // a project chat in any phase but none and deleted holds an opt-in, whose first send creates its worktree
      const worktree = type === 'noWorktreeState' ? undefined : place === 'worktree' ? 'worktree' : place === 'project' && phase !== 'none' && phase !== 'deleted' ? 'optIn' : undefined;
      return worktree ? { ...others, worktree } : others;
    }
  }
}

/** Where and as what the chat works, for a held message typed in it; undefined until main read its folder. */
function placeOf(chat: ShownChat | undefined): HeldPlace | undefined {
  if (chat?.folderKey === undefined) return undefined;
  return { folderKey: chat.folderKey, ...(chat.worktree === 'optIn' ? { optIn: true as const } : {}), ...(chat.design ? { design: true as const } : {}) };
}

const samePlace = (a: HeldPlace | undefined, b: HeldPlace | undefined): boolean =>
  a !== undefined && b !== undefined && a.folderKey === b.folderKey && a.optIn === b.optIn && a.design === b.design;

// held: kept for the flush; ignored: not a send this queue holds; tooMany, tooLarge: a send refused past the bounds;
// unsaved: a send refused while remote-state.json takes no writes
export type HoldOutcome = 'held' | 'ignored' | 'tooMany' | 'tooLarge' | 'unsaved';

export interface OfflineQueueDeps {
  // remote-state.json's offlineQueue as the launch read it
  readonly stored: ReadonlyMap<string, QueuedPanel>;
  // writes one page's held messages (undefined removes them)
  readonly save: (panelToken: string, panel: QueuedPanel | undefined) => Promise<void>;
  // false while remote-state.json refuses every write, when a held message would live in memory alone
  readonly canSave: () => boolean;
  // the page's held messages changed: its chips follow
  readonly changed: (panelToken: string) => void;
  readonly newId: () => string;
  readonly report: (err: unknown) => void;
  readonly now?: () => number;
}

// A message a flush handed to core whose verdict has not come back yet. paused: the connection dropped since, so the wait
// for its verdict does not run out.
interface Pending {
  readonly entry: OfflineEntry;
  readonly text: string;
  at: number;
  paused: boolean;
}

interface Delivered {
  readonly authority: string;
  // oldest first
  readonly entries: Pending[];
}

const textOf = (content: string | readonly UserContentBlock[]): string => extractTextFromContent(content as string | UserContentBlock[]);
const bytesOf = (content: string | readonly UserContentBlock[]): number => Buffer.byteLength(JSON.stringify(content));

/** The page's sendMessage or queueMessage with only the fields a held message keeps; undefined for anything else or an empty one. */
function heldSend(message: unknown, shown: ShownChat | undefined): Pick<OfflineEntry, 'content' | 'conversationId' | 'unstored' | 'place'> | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const { type, content, sessionId } = message as { type?: unknown; content?: unknown; sessionId?: unknown };
  if (type !== 'sendMessage' && type !== 'queueMessage') return undefined;
  if (sessionId !== null && (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 256)) return undefined;
  const parsed = parseContent(content);
  if (parsed === undefined || (textOf(parsed).trim() === '' && (typeof parsed === 'string' || !parsed.some((block) => block.type === 'image')))) return undefined;
  const unstored = sessionId !== null && shown?.conversation?.sessionId === sessionId && !shown.conversation.stored;
  const place = sessionId === null || unstored ? placeOf(shown) : undefined;
  return { content: parsed, conversationId: sessionId, ...(unstored ? { unstored: true as const } : {}), ...(place ? { place } : {}) };
}

// Typed in a chat with no stored conversation: the page named none, or a session that ends with its core.
const typedInNewChat = (entry: OfflineEntry): boolean => entry.conversationId === null || entry.unstored === true;

// A message typed in a new chat whose session another empty chat in the same place may take: docs/invariants.md "Desktop host", held messages.
const redirectableTo = (entry: OfflineEntry, shown: ShownChat | undefined): entry is OfflineEntry & { readonly conversationId: string } =>
  entry.unstored === true && entry.conversationId !== null && shown?.conversation !== undefined && !shown.conversation.stored
  && shown.conversation.sessionId !== entry.conversationId && samePlace(entry.place, placeOf(shown));

/**
 * The conversation a flushed message names, undefined when main refuses it itself: docs/invariants.md "Desktop host", held
 * messages. shown: the chat the page shows now; typedOver: the attach a message naming none was typed over; storedNothing:
 * the sessions the host confirmed have no file.
 */
function flushTarget(entry: OfflineEntry, shown: ShownChat | undefined, typedOver: object | undefined, storedNothing: ReadonlySet<string>): string | null | undefined {
  if (!typedInNewChat(entry)) return entry.conversationId;
  const conversation = shown?.conversation;
  // its session ended with its core, and a chat whose start failed reaches no listener, so core would never answer it
  if (conversation === undefined) return undefined;
  if (entry.conversationId === null) {
    // core takes a send naming no conversation into any that has no file, so only the chat it was typed in may take it
    if (typedOver === undefined || typedOver !== shown?.attach || !samePlace(entry.place, placeOf(shown))) return undefined;
    return conversation.stored ? null : conversation.sessionId;
  }
  return redirectableTo(entry, shown) && storedNothing.has(entry.conversationId) ? conversation.sessionId : entry.conversationId;
}

/** The messages remote chat pages sent while their host was away: docs/invariants.md "Desktop host", held messages. */
export class OfflineQueue {
  private readonly deps: OfflineQueueDeps;
  private readonly now: () => number;
  private readonly panels: Map<string, QueuedPanel>;
  private readonly delivered = new Map<string, Delivered>();
  // by entry id: the attach a waiting message naming no conversation was typed over; never saved, so a relaunch forgets it
  private readonly typedOver = new Map<string, object>();

  constructor(deps: OfflineQueueDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.panels = new Map(deps.stored);
  }

  /**
   * Holds the page's send, or refuses it past the bounds; anything else is not this queue's and goes its usual way. shown: the
   * chat the page shows, undefined while main has heard nothing of it.
   */
  hold(authority: string, panelToken: string, message: unknown, shown?: ShownChat): HoldOutcome {
    const held = heldSend(message, shown);
    if (!held || !isPanelToken(panelToken)) return 'ignored';
    if (!this.deps.canSave()) return 'unsaved';
    const entries = this.panels.get(panelToken)?.entries ?? [];
    if (entries.length >= MAX_HELD_PER_PANEL) return 'tooMany';
    const heldBytes = [...this.panels.values()].reduce((sum, panel) => sum + panel.entries.reduce((total, entry) => total + bytesOf(entry.content), 0), 0);
    if (heldBytes + bytesOf(held.content) > MAX_HELD_BYTES) return 'tooLarge';
    const id = this.deps.newId();
    if (held.conversationId === null && shown?.attach !== undefined) this.typedOver.set(id, shown.attach);
    this.set(panelToken, { authority, entries: [...entries, { id, ...held, status: 'queued' }] });
    return 'held';
  }

  /** Whether the page has messages waiting to send, which its own later sends wait behind. */
  waits(panelToken: string): boolean {
    return this.panels.get(panelToken)?.entries.some((entry) => entry.status === 'queued') ?? false;
  }

  /**
   * The sessions the page's waiting messages named that go to the conversation shown instead only once the host confirms they
   * have no file: each typed in a new chat whose session ended, in the place shown works.
   */
  redirectable(panelToken: string, shown: ShownChat | undefined): string[] {
    const waiting = this.panels.get(panelToken)?.entries.filter((entry) => entry.status === 'queued') ?? [];
    return [...new Set(waiting.flatMap((entry) => (redirectableTo(entry, shown) ? [entry.conversationId] : [])))];
  }

  /** The page's chips, in the order it sent them. */
  queued(panelToken: string): PanelQueuedMessage[] {
    return (this.panels.get(panelToken)?.entries ?? []).map((entry) => ({
      id: entry.id,
      text: textOf(entry.content),
      imageCount: typeof entry.content === 'string' ? 0 : entry.content.filter((block) => block.type === 'image').length,
      status: entry.status,
    }));
  }

  /** The panel tokens of the authority with messages waiting to send. */
  waiting(authority: string): string[] {
    return [...this.panels].filter(([, panel]) => panel.authority === authority && panel.entries.some((entry) => entry.status === 'queued')).map(([token]) => token);
  }

  /** Cancel on a waiting chip, Discard on a not-sent one; false when the page has no such entry in that state. */
  remove(panelToken: string, id: string, status: OfflineEntry['status']): boolean {
    const panel = this.panels.get(panelToken);
    if (!panel?.entries.some((entry) => entry.id === id && entry.status === status)) return false;
    this.typedOver.delete(id);
    this.set(panelToken, { ...panel, entries: panel.entries.filter((entry) => entry.id !== id) });
    return true;
  }

  /** Whether a waiting message was typed in a new chat, so its flush waits until main heard which conversation the page shows. */
  awaitsConversation(panelToken: string): boolean {
    return this.panels.get(panelToken)?.entries.some((entry) => entry.status === 'queued' && typedInNewChat(entry)) ?? false;
  }

  /**
   * Hands the page's waiting messages to send, in order, as the page itself posts them: the first as a send unless the
   * chat's turn still runs, the rest queued behind it; one flushTarget refuses becomes not-sent unsent. shown: the chat the
   * page shows now; storedNothing: those of redirectable's sessions the host confirmed have no file. A send that throws
   * handed nothing: that message and every one after it become not-sent unsent, and the error is thrown on.
   */
  flush(panelToken: string, busy: boolean, send: (message: QueuedSend) => void, shown?: ShownChat, storedNothing: ReadonlySet<string> = CONFIRMED_NONE): void {
    const panel = this.panels.get(panelToken);
    const waiting = panel?.entries.filter((entry) => entry.status === 'queued') ?? [];
    if (!panel || waiting.length === 0) return;
    this.set(panelToken, { ...panel, entries: panel.entries.filter((entry) => entry.status !== 'queued') });
    const targets = waiting.map((entry) => ({ entry, sessionId: flushTarget(entry, shown, this.typedOver.get(entry.id), storedNothing) }));
    for (const entry of waiting) this.typedOver.delete(entry.id);
    const sending = targets.flatMap(({ entry, sessionId }) => (sessionId === undefined ? [] : [{ entry, sessionId }]));
    const handed = new Set<OfflineEntry>();
    try {
      for (const [index, { entry, sessionId }] of sending.entries()) {
        send({ type: index === 0 && !busy ? 'sendMessage' : 'queueMessage', content: typeof entry.content === 'string' ? entry.content : [...entry.content], sessionId });
        handed.add(entry);
        const delivered = this.delivered.get(panelToken) ?? { authority: panel.authority, entries: [] };
        this.delivered.set(panelToken, delivered);
        delivered.entries.push({ entry, text: textOf(entry.content), at: this.now(), paused: false });
      }
    } finally {
      this.notSent(panelToken, panel.authority, waiting.filter((entry) => !handed.has(entry)));
    }
  }

  /**
   * The page's flush failed with its host connected, which no later flush follows before a reconnect or a reopen: its waiting
   * messages become not-sent unsent, and its sends no longer wait behind them.
   */
  flushFailed(panelToken: string): void {
    const panel = this.panels.get(panelToken);
    const waiting = panel?.entries.filter((entry) => entry.status === 'queued') ?? [];
    if (!panel || waiting.length === 0) return;
    for (const entry of waiting) this.typedOver.delete(entry.id);
    const kept = panel.entries.filter((entry) => entry.status !== 'queued');
    this.panels.set(panelToken, { ...panel, entries: kept });
    this.notSent(panelToken, panel.authority, waiting);
  }

  /** Whether the page has flushed messages core has not answered, so its next verdicts are worth reading. */
  awaitsVerdict(panelToken: string): boolean {
    this.expire(panelToken);
    return this.delivered.has(panelToken);
  }

  /**
   * A core message on its way to the page, matched to the oldest flushed message of its text, since core answers a page's
   * messages in order. A conversationChanged return of one is taken (true) and that message becomes not-sent; any other
   * verdict on one only settles it, and the page gets it as usual.
   */
  fromCore(panelToken: string, message: unknown): boolean {
    this.expire(panelToken);
    const delivered = this.delivered.get(panelToken);
    if (!delivered || typeof message !== 'object' || message === null) return false;
    const verdict = message as { type?: unknown; reason?: unknown; content?: unknown; message?: { content?: unknown } };
    if (verdict.type !== 'promptReturned' && verdict.type !== 'userMessage' && verdict.type !== 'messageQueued') return false;
    const content = parseContent(verdict.type === 'messageQueued' ? verdict.message?.content : verdict.content);
    // a give-back with no content only drops another device's echo, so it answers none of this page's messages
    if (content === undefined || content.length === 0) return false;
    const text = textOf(content);
    const index = delivered.entries.findIndex((candidate) => candidate.text === text);
    if (index < 0) return false;
    const [settled] = delivered.entries.splice(index, 1);
    if (delivered.entries.length === 0) this.delivered.delete(panelToken);
    if (verdict.type !== 'promptReturned' || verdict.reason !== 'conversationChanged') return false;
    this.notSent(panelToken, delivered.authority, [settled!.entry]);
    return true;
  }

  /** fromCore for the JSON text core posts; text that is not JSON is the page's, whose preload drops it with a warning. */
  fromCoreText(panelToken: string, json: string): boolean {
    let message: unknown;
    try {
      message = JSON.parse(json);
    } catch {
      return false;
    }
    return this.fromCore(panelToken, message);
  }

  /** The host's connection dropped (suspect or lost): the flushed messages wait for its resume, however long it takes. */
  hostLost(authority: string): void {
    for (const pending of this.pendingOf(authority)) pending.paused = true;
  }

  /** The same connection resumed: its replay carries the flushed messages, whose verdicts are awaited again. */
  hostResumed(authority: string): void {
    for (const pending of this.pendingOf(authority)) {
      pending.paused = false;
      pending.at = this.now();
    }
  }

  /**
   * The connection the flushed messages went over ended without resuming (a fresh attach, Disconnect Host, a new core): what
   * core never answered may never have reached it, so it becomes not-sent, never sent again and never dropped unseen.
   */
  connectionEnded(authority: string): void {
    for (const [token, delivered] of [...this.delivered]) {
      if (delivered.authority !== authority) continue;
      this.expire(token);
      const unanswered = this.delivered.get(token);
      if (!unanswered) continue;
      this.delivered.delete(token);
      this.notSent(token, authority, unanswered.entries.map((pending) => pending.entry));
    }
  }

  /** The page closed for good (the user closed the chat): its held messages go with it. */
  forget(panelToken: string): void {
    this.delivered.delete(panelToken);
    for (const entry of this.panels.get(panelToken)?.entries ?? []) this.typedOver.delete(entry.id);
    if (this.panels.has(panelToken)) this.set(panelToken, undefined);
  }

  /** Forget host: every page of the authority lets go of its messages; remote-state.json drops them with the host. */
  forgetAuthority(authority: string): void {
    for (const [token, delivered] of [...this.delivered]) if (delivered.authority === authority) this.delivered.delete(token);
    for (const [token, panel] of [...this.panels]) {
      if (panel.authority !== authority) continue;
      for (const entry of panel.entries) this.typedOver.delete(entry.id);
      this.panels.delete(token);
      this.deps.changed(token);
    }
  }

  private pendingOf(authority: string): Pending[] {
    return [...this.delivered.values()].filter((delivered) => delivered.authority === authority).flatMap((delivered) => delivered.entries);
  }

  // answered in a way this queue does not read: core took it while the connection stayed up
  private expire(panelToken: string): void {
    const delivered = this.delivered.get(panelToken);
    if (!delivered) return;
    const now = this.now();
    const kept = delivered.entries.filter((pending) => pending.paused || now - pending.at < VERDICT_WAIT_MS);
    if (kept.length === delivered.entries.length) return;
    delivered.entries.splice(0, delivered.entries.length, ...kept);
    if (kept.length === 0) this.delivered.delete(panelToken);
  }

  private notSent(panelToken: string, authority: string, entries: readonly OfflineEntry[]): void {
    if (entries.length === 0) return;
    const held = this.panels.get(panelToken)?.entries ?? [];
    this.set(panelToken, { authority, entries: [...held, ...entries.map((entry) => ({ ...entry, status: 'notSent' as const }))] });
  }

  private set(panelToken: string, panel: QueuedPanel | undefined): void {
    const kept = panel && panel.entries.length > 0 ? panel : undefined;
    if (kept) this.panels.set(panelToken, kept);
    else this.panels.delete(panelToken);
    this.deps.save(panelToken, kept).catch(this.deps.report);
    this.deps.changed(panelToken);
  }
}

export interface HeldFlushesDeps<V> {
  // a waiting message of the view's page was typed in a new chat (OfflineQueue.awaitsConversation)
  readonly awaitsConversation: (view: V) => boolean;
  // the sessions whose file decides where the page's waiting messages go in the chat it shows (OfflineQueue.redirectable)
  readonly redirectable: (view: V, shown: ShownChat | undefined) => readonly string[];
  // those of sessionIds the view's host confirms have no file where its chat works; rejects when it cannot tell
  readonly storedNothing: (view: V, sessionIds: readonly string[]) => Promise<ReadonlySet<string>>;
  // hands the page's waiting messages to its relay for the chat it shows (OfflineQueue.flush)
  readonly flush: (view: V, shown: ShownChat | undefined, storedNothing: ReadonlySet<string>) => void;
  // the page's waiting messages become not-sent (OfflineQueue.flushFailed)
  readonly failed: (view: V) => void;
  // runs elapsed after ms unless the returned cancel ran first
  readonly wait: (ms: number, elapsed: () => void) => () => void;
  readonly report: (err: unknown) => void;
}

interface Flushing {
  readonly ticket: number;
  setUp?: true;
  // the host was asked storedNothing
  asked?: true;
  // the bound on the wait for the page's sessionStarted and the host's answer, from the set-up on
  cancel?: () => void;
}

/**
 * When each remote chat page's held messages flush, and the chat main read they go to: docs/invariants.md "Desktop host", held
 * messages. From a flush's start until it hands them over or fails, the page's own sends wait behind them.
 */
export class HeldFlushes<V extends object> {
  private readonly deps: HeldFlushesDeps<V>;
  private readonly chats = new WeakMap<V, ShownChat>();
  private readonly flushing = new Map<V, Flushing>();
  private tickets = 0;

  constructor(deps: HeldFlushesDeps<V>) {
    this.deps = deps;
  }

  /** A core message on its way to the view's page: main's reading of the chat follows it, and a sessionStarted ends the wait. */
  coreMessage(view: V, type: string, json: string): void {
    const before = this.chats.get(view) ?? { attach: {} };
    const after = shownChatAfter(before, type, json);
    if (after === before || after === undefined) return;
    this.chats.set(view, after);
    const flushing = this.flushing.get(view);
    if (type === 'sessionStarted' && after.conversation !== undefined && flushing?.setUp && !flushing.asked) this.proceed(view, flushing);
  }

  /** What main read of the chat the view's page shows. */
  chat(view: V): ShownChat | undefined {
    return this.chats.get(view);
  }

  /** A flush of the page's held messages starts; its ticket names it to setUp and abandon, which ignore an earlier one's. */
  begin(view: V): number {
    this.flushing.get(view)?.cancel?.();
    const ticket = ++this.tickets;
    this.flushing.set(view, { ticket });
    return ticket;
  }

  /**
   * The chat is set up: its messages go now, or once its session starts and the host answered which conversations they were
   * typed in have no file, at most CONVERSATION_WAIT_MS later.
   */
  setUp(view: V, ticket: number): void {
    const flushing = this.flushing.get(view);
    if (flushing?.ticket !== ticket || flushing.setUp) return;
    flushing.setUp = true;
    this.proceed(view, flushing);
  }

  /** The flush cannot go on yet (the host went away, the chat's core is not up): its messages wait for the next one. */
  abandon(view: V, ticket: number): void {
    if (this.flushing.get(view)?.ticket === ticket) this.stop(view);
  }

  /** The flush failed with its host connected and its core up: its messages become not-sent and the page's sends go on. */
  fail(view: V, ticket: number): void {
    if (this.flushing.get(view)?.ticket !== ticket) return;
    this.stop(view);
    this.deps.failed(view);
  }

  /** The page's own sends wait behind its held messages. */
  holdsSends(view: V): boolean {
    return this.flushing.has(view);
  }

  /** The core the page showed its chat from ended: the conversation and the attach ended with it, and nothing flushes to it. */
  coreEnded(view: V): void {
    this.stop(view);
    const chat = this.chats.get(view);
    if (chat === undefined) return;
    const { conversation: _ended, attach: _over, ...place } = chat;
    this.chats.set(view, { ...place, attach: {} });
  }

  /** The page closed. */
  closed(view: V): void {
    this.stop(view);
    this.chats.delete(view);
  }

  private proceed(view: V, flushing: Flushing): void {
    const shown = this.chats.get(view);
    if (shown?.conversation === undefined && this.deps.awaitsConversation(view)) {
      this.bound(view, flushing);
      return;
    }
    const asking = this.deps.redirectable(view, shown);
    if (asking.length === 0) {
      this.hand(view, CONFIRMED_NONE);
      return;
    }
    flushing.asked = true;
    this.bound(view, flushing);
    this.deps.storedNothing(view, asking).then(
      (storedNothing) => {
        if (this.flushing.get(view) === flushing) this.hand(view, storedNothing);
      },
      (err: unknown) => {
        this.deps.report(err);
        if (this.flushing.get(view) === flushing) this.hand(view, CONFIRMED_NONE);
      },
    );
  }

  private bound(view: V, flushing: Flushing): void {
    flushing.cancel ??= this.deps.wait(CONVERSATION_WAIT_MS, () => {
      if (this.flushing.get(view) === flushing) this.hand(view, CONFIRMED_NONE);
    });
  }

  // the state goes first: a flushed message reaches the page's relay as the page's own send, which must not wait again
  private hand(view: V, storedNothing: ReadonlySet<string>): void {
    this.stop(view);
    this.deps.flush(view, this.chats.get(view), storedNothing);
  }

  private stop(view: V): void {
    this.flushing.get(view)?.cancel?.();
    this.flushing.delete(view);
  }
}
