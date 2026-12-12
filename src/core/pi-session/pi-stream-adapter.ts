import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { ReasoningDropProvider, ResultMessage, ToolAbandonReason } from '../../shared/types/session';
import { CANCELLED_TOOL_DETAIL_KEY } from '../../shared/types/session';
import type { ContentBlock } from '../../shared/types/content';
import type { ModelInfo, NoticeSettings } from '../../shared/types/settings';
import type { LocalizedText } from '../../shared/localized-text';
import { TOOL_READ, TOOL_GREP, TOOL_GLOB, TOOL_LS, LIVE_OUTPUT_TOOLS } from '../../shared/tool-names';
import { mapPiToolName, normalizeToolInput, normalizeToolDetails } from './tool-normalization';
import { withGateDetails } from './gate-details';
import { detectCacheMiss, isCacheMissSignificant } from './cache-stats';
import { joinResultText, resultImageCount } from './tool-result-text';
import { partialResultText } from './known-secret-masking';
import { ToolOutputCoalescer } from './tool-output-coalescer';
import { log } from '../logger';
import { l, verbatim } from '../l10n';
import { turnOutcomeOfError, type TurnChange, type TurnOutcome } from './session-state';
import { usageOfEntry } from '../../shared/usage-accounting';
import { publishedEffort, type EffortBadgeLevel } from '../../shared/effort-badge';
import { sessionUsageMessage } from './session-usage';
import { CACHE_WARM_USAGE, cacheWarmingNoticeOf, compactionBilling } from './transcript-notices';
import { contextSnapshotOf, emptyContextSnapshot, type ContextSnapshot } from './context-snapshot';
import { failedCallError } from './nested-call-failures';
import { skippedToolCalls } from './abandoned-tool-calls';
import { stoppedOnBranch, windDownRecorded } from './session-store/turn-stopped';
import type { LiveRunClaims } from './session-store/history-loader';
import { effortBadgeApplies } from './pi-models';
import { failureCard, failureText } from './provider-account';

/** A message as pi emits and persists it; the mid-stream marker matches entries to deliveries by its identity. */
type PiMessage = Extract<AgentSessionEvent, { type: 'message_end' }>['message'];

/** A user message pi delivered that was the session's own queued input, owed a mid-stream marker once its entry commits. */
export interface QueuedDelivery {
  /** Runs after the marker, with the entry pi committed for it. */
  onCommitted?(userEntryId: string): void;
}

export interface PiStreamAdapterDeps {
  onMessage: (m: ExtensionToWebviewMessage) => void;
  cwd: string;
  sessionId: () => string;
  modelValue: () => string;
  supportedModels: () => ModelInfo[];
  permissionMode: () => string;
  /** The hard dollar budget to enforce, or `null` when no dollar enforcement applies (US-008). */
  budgetLimit: () => number | null;
  /** The chat's `damocles.notices.*` switches, read at each notice so a change applies to the open chat. */
  notices: () => NoticeSettings;
  /** The conversation's own cumulative cost (USD), to which subagent cost is added for the budget. */
  sessionCost: () => number;
  /** Abort the in-flight turn when the hard budget is crossed mid-turn (US-008). */
  onBudgetStop: () => void;
  /** pi delivered a user message (a steer, a follow-up or a run's opening prompt) — flush the queued-input buffer.
   *  The delivered text is passed because the host injects user messages of its own and must be able to
   *  tell one of those apart from a queued batch, and the message so the host can find the entry pi commits
   *  for it. Returns the delivery when it was a queued batch, a cancel note or a design prompt (so its
   *  mid-stream marker is owed), null for a plain follow-up or an empty buffer. */
  onUserMessageDelivered: (deliveredText: string, message: unknown) => QueuedDelivery | null;
  /** A delivered batch's, cancel note's or design prompt's pi user entry id is now committed to the tree (resolved at
   *  the next assistant message_start). Persist the mid-stream marker keyed to it. */
  onMidStreamEntryCommitted: (userEntryId: string) => void;
  /** The id of the user entry this turn's `prompt()` committed, or null until pi has stored it. */
  promptEntryId: () => string | null;
  /** The turn's own lifecycle moved. PiSession derives and emits `sessionStateChanged` from it, so
   *  the adapter never emits that message itself and a pending prompt can outrank this. */
  onTurnStateChanged: (...change: TurnChange) => void;
  /** Whether the session's turn runs; a Stop, or a send the session gives back or pi refuses, ends it before pi settles the run. */
  turnRunning: () => boolean;
  /** `session`'s open run was aborted (its `RunLifecycle.runAborted`). */
  runAborted: (session: AgentSession) => boolean;
  onAssistantTextFinal?: (text: string) => void;
}

/** The text of a delivered user message, joined the same way the host builds a queued batch's text. */
function userMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Array<{ type?: string; text?: string }>)
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('');
}

interface ToolRecord {
  startedAt: number;
  streamed: boolean;
  /** The pi tool name, kept so a still-running tool can be abandoned (with its webview name) on abort. */
  name: string;
  /** pi emitted `tool_execution_start`, so it will end the call itself. */
  started: boolean;
  /** The card's input once pi started the call, and its latest live output, for a view that joins mid-call. */
  input?: Record<string, unknown>;
  output?: { readonly text: string; readonly truncated: boolean };
}

/** A user message the chat shows before pi stores its entry; `text` is what pi delivers it as when known (a note), else null (a prompt pi may expand). */
export interface UserEcho {
  readonly message: Extract<ExtensionToWebviewMessage, { type: 'userMessage' }>;
  readonly text: string | null;
}

/** What a view that joins mid-turn needs beyond the stored branch, as of the adapter's event `seq` (views.join). */
export interface LiveSnapshot extends LiveRunClaims {
  readonly seq: number;
  readonly messages: readonly ExtensionToWebviewMessage[];
  /** When the open turn began, by this process's clock; `snapshotMessageAtPost` turns it into the duration a view reads. */
  readonly turnStartedAt?: number;
}

/**
 * A snapshot message as it goes out. The turn's elapsed time is read at the post, because the branch replay before it can take
 * seconds, and sent as a duration, because the view may run on another machine.
 */
export function snapshotMessageAtPost(snapshot: LiveSnapshot, message: ExtensionToWebviewMessage): ExtensionToWebviewMessage {
  if (message.type !== 'processing' || !message.isProcessing || snapshot.turnStartedAt === undefined) return message;
  return { ...message, elapsedMs: Date.now() - snapshot.turnStartedAt };
}

/**
 * pi refuses compaction on a session with no summarizable messages by throwing
 * "Nothing to compact (session too small)" (or "Already compacted"). That is a benign no-op, not a
 * failure, so it must surface as a friendly notice rather than a red error. `PiSession.compact()` owns
 * the user-facing notice; the adapter only suppresses the duplicate red error pi attaches to its
 * `compaction_end` event.
 */
export function isNothingToCompact(message: string): boolean {
  return message.includes('Nothing to compact') || message.includes('Already compacted');
}

/**
 * Anthropic's binding-check codes and OpenAI's removal reasons that name the same cause share a sentence.
 * Rendering the raw code makes the user look up an API enum to read their own transcript, so each one
 * gets a sentence. An unrecognized code falls through as itself rather than being hidden.
 */
function explainReasoningDropReason(reason: string | undefined): LocalizedText {
  switch (reason) {
    case undefined:
      return l('unknown reason');
    case 'model_binding_mismatch':
    case 'model_mismatch':
      return l('a different model wrote the reasoning, and the requested model may not read it');
    case 'prefix_binding_mismatch':
    case 'prefix_mismatch':
      return l('the conversation changed since the reasoning was written');
    case 'organization_binding_mismatch':
    case 'organization_mismatch':
      return l('the reasoning was written under a different organization');
    case 'end_user_binding_mismatch':
    case 'end_user_mismatch':
      return l('the reasoning was written for a different end user');
    default:
      return verbatim(reason);
  }
}

interface ReasoningDropDiagnostic {
  provider: ReasoningDropProvider;
  /** Transformation `type` of a withheld block. */
  droppedType: string;
  /** The transformation field that names the same block in every request that re-sends it. */
  keyField: 'path' | 'id';
}

/** Assistant diagnostics that list reasoning a provider withheld from the model, by diagnostic type, as pi's `REASONING_DROP_DIAGNOSTICS`. */
const REASONING_DROP_DIAGNOSTICS: ReadonlyMap<string, ReasoningDropDiagnostic> = new Map([
  // Anthropic's wire-request position (`messages.4.content.0`), stable while history only grows.
  ['anthropic_input_transformations', { provider: 'anthropic', droppedType: 'thinking_dropped', keyField: 'path' }],
  // pi-ai keeps the removed item's id (`openai-responses-shared.js:764`).
  ['openai_input_transformations', { provider: 'openai', droppedType: 'reasoning', keyField: 'id' }],
]);

interface ReasoningDrop {
  /** The withheld block's `keyField` value. */
  key: string | undefined;
  reason: string | undefined;
}

interface DroppedReasoning {
  diagnostic: ReasoningDropDiagnostic;
  drops: ReasoningDrop[];
}

/** The first diagnostic pi copied onto this message that lists withheld reasoning, as pi's `getDroppedReasoning`. */
function droppedReasoningOf(message: AssistantMessage): DroppedReasoning | undefined {
  // pi passes the diagnostic through untouched, so every field here is `unknown` and each one is narrowed.
  for (const entry of message.diagnostics ?? []) {
    const diagnostic = REASONING_DROP_DIAGNOSTICS.get(entry.type);
    const transformations = entry.details?.['transformations'];
    if (!diagnostic || !Array.isArray(transformations)) continue;
    const drops = transformations.flatMap((transformation): ReasoningDrop[] => {
      if (typeof transformation !== 'object' || transformation === null) return [];
      const details = transformation as Record<string, unknown>;
      if (details['type'] !== diagnostic.droppedType) return [];
      const key = details[diagnostic.keyField];
      return [{
        key: typeof key === 'string' ? key : undefined,
        reason: typeof details['reason'] === 'string' ? details['reason'] : undefined,
      }];
    });
    if (drops.length > 0) return { diagnostic, drops };
  }
  return undefined;
}

/**
 * The previous request of this history, read from the persisted branch (pi persists a message after `message_end`, so
 * the branch ends at the previous request). Undefined past anything that renumbers the wire request (a compaction, or a
 * context edit that omits a message), which makes the earlier report incomparable.
 */
function previousRequest(session: AgentSession): AssistantMessage | undefined {
  const sm = session.sessionManager;
  const branch = sm.getBranch(sm.getLeafId() ?? undefined);
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry) continue;
    if (entry.type === 'compaction' || (entry.type === 'context_edit' && entry.replacement === null)) return undefined;
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    // An aborted or failed request carries no diagnostics even when the provider reported drops.
    const { stopReason } = entry.message;
    if (stopReason === 'aborted' || stopReason === 'error' || stopReason === 'pending') continue;
    return entry.message;
  }
  return undefined;
}

/**
 * The drops the previous request had not reported. A withheld block is re-sent and reported again on every later
 * request, so only a key the previous report lacks is news: Anthropic's path, OpenAI's item id.
 */
function newReasoningDrops(dropped: DroppedReasoning, previous: AssistantMessage | undefined): ReasoningDrop[] {
  const before = previous ? droppedReasoningOf(previous) : undefined;
  const earlier = before?.diagnostic === dropped.diagnostic ? before.drops : [];
  const seen = new Set(earlier.flatMap((drop) => (drop.key === undefined ? [] : [drop.key])));
  // An Anthropic drop without a path cannot be matched to an earlier report, so it counts as new; OpenAI items without
  // an id are matched by count against the previous report's.
  let keylessReported = dropped.diagnostic.provider === 'openai' ? earlier.filter((drop) => drop.key === undefined).length : 0;
  return dropped.drops.filter((drop) => {
    if (drop.key !== undefined) return !seen.has(drop.key);
    if (keylessReported === 0) return true;
    keylessReported--;
    return false;
  });
}

/**
 * The id of the latest `compaction` entry on the active branch — the tree node the boundary card
 * branches at (its parent is the last pre-compaction message) for rewind-to-before-compaction. Mirrors
 * pi's `getLatestCompactionEntry`, scanned locally so this module never statically loads the ESM-only
 * pi package (it is `external` and reached via the dynamic loader; a static value import crashes tests).
 */
export function latestCompactionEntryId(session: AgentSession): string | null {
  const sm = session.sessionManager;
  const branch = sm.getBranch(sm.getLeafId() ?? undefined);
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry && entry.type === 'compaction') return entry.id;
  }
  return null;
}

/**
 * Translates a pi `AgentSession` event stream into the exact existing `ExtensionToWebviewMessage`
 * sequence the webview already renders (the SDK path's producer is swapped, not the contract). One
 * adapter instance serves a PiSession across session replacements: `subscribe(session)` is re-called
 * on rebind; per-turn state is reset in `beginTurn`.
 */
export class PiStreamAdapter {
  private _initEmitted = false;
  /** Every message this adapter emitted, counted; a joining view's live snapshot names the count it reflects. */
  private _eventSeq = 0;
  /** A turn's live content is shown: from `beginTurn` until this adapter lowers the spinner; the session's turn can end first (`turnRunning`). */
  private _turnOpen = false;
  /** When the open turn began, by this process's clock; read only while `_turnOpen`. */
  private _turnStartedAt = 0;
  /** An assistant message streams: from its `message_start` until its `message_end`, after which pi has stored it. */
  private _assistantOpen = false;
  private _turnSeq = 0;
  private _assistantSeq = 0;
  private _aborted = false;
  /** This turn's abandoned cards, each settled once, though a Stop and the call it aborted both name it; a joining view gets
   *  them again, since pi records a Stop's only once the run settled. */
  private readonly _abandoned = new Map<string, ExtensionToWebviewMessage>();
  /** The calls in flight when this turn's Stop came, which its turn-stopped record names once the run settled. */
  private readonly _stopNamed = new Set<string>();
  /** The tool calls of the turn's latest assistant message, and every call of the turn pi reported a result for. */
  private _batch: Array<{ id: string; name: string }> = [];
  /** An error stop no Stop preceded, decided at its `turn_end` by the wind-down record (`decideErrorStop`), with the
   *  calls of the batch before it pi left without a result. */
  private _undecidedError: { message: AssistantMessage; skipped: Array<{ id: string; name: string }>; shownId: string | undefined } | null = null;
  /** The turn's failed calls whose card the live view does not show (held for pi's retry decision, or withdrawn by it), each
   *  with the message it sealed while the view still shows that; a joining view's replay leaves them to the snapshot. */
  private readonly _failedCalls = new Map<AssistantMessage, ExtensionToWebviewMessage | null>();
  private readonly _answered = new Set<string>();
  private _currentAssistantId: string | null = null;
  private _streamingText = '';
  /** Ordered content blocks (text + tool_use) committed for the current assistant message, so the
   * webview renders text-before-tool in source order while streaming instead of tool-first. */
  private _streamingBlocks: ContentBlock[] = [];
  /** Length of `_streamingText` already flushed into a `_streamingBlocks` text block. */
  private _committedTextLength = 0;
  private _streamingThinking = '';
  private _thinkingStart: number | null = null;
  private _thinkingDuration: number | null = null;
  private _lastCumulativeCost = 0;
  private _accumulatedCost = 0;
  /** Subagent cost (USD) rolled in from nested sessions — counts toward budget + accumulated cost (Phase 5). */
  private _externalCost = 0;
  /** Whether `budgetExceeded` was already emitted for the current over-limit state. Re-armed per turn in
   *  `beginTurn`, and at turn end once spend is back below the limit. */
  private _budgetExceededEmitted = false;
  /** The error the turn's latest assistant message ended on; a retry that succeeds clears it. */
  private _lastAssistantError: LocalizedText | null = null;
  /** A failed call's card, held until pi either re-runs the call (no card) or moves past it (see `holdFailure`).
   *  `shownId` is the webview id of what the call streamed, which a re-run takes back. */
  private _pendingFailure: { call: AssistantMessage; message: string; provider: string | undefined; model: string | undefined; shownId: string | undefined } | null = null;
  /** pi is waiting out a retry backoff; the retried call's assistant `message_start` ends the wait. */
  private _retrying = false;
  /** The current turn's correlation id, held until the real pi user entry id is known (FR-3). */
  private _pendingCorrelationId: string | undefined;
  /** Whether this turn's `userMessageIdAssigned` (with the pi entry id) has been emitted yet. */
  private _userIdEmitted = false;
  /** Delivered queued batches, cancel notes and design prompts (user message_end) whose entries pi had not committed
   *  yet, in delivery order. Several arrive together when they were pending at one boundary. Resolved at the
   *  next assistant message_start, where the entries are committed. */
  private _midStreamPending: Array<{ message: PiMessage; delivery: QueuedDelivery }> = [];
  /** Whether this adapter has already told the user how the running compaction ended. `PiSession.compact()`
   *  reads it so pi's rethrow does not stack a second card on the one emitted from `compaction_end`. */
  private _compactionReported = false;
  /** Whether a real agent run (LLM turn) was observed since `beginTurn`. An extension command handled
   *  inside `prompt()` runs synchronously and starts no run, so it emits no terminal event to settle the
   *  turn — the host uses this to release the spinner itself (see `endTurnWithoutAgentRun`). */
  private _agentRunObserved = false;
  /** The session this adapter currently serves. A microtask queued for a replaced session checks it
   *  so it cannot publish or trip the budget on the panel's new conversation. */
  private _boundSession: AgentSession | null = null;
  private readonly _tools = new Map<string, ToolRecord>();
  /** Ended calls whose toolResult pi has not stored yet, with the messages that ended their cards: pi stores a parallel batch's results only once every call ended. */
  private readonly _unstoredResults = new Map<string, ExtensionToWebviewMessage[]>();
  /** The turn's user echoes whose user entry pi has not stored yet. */
  private _userEchoes: UserEcho[] = [];
  /** The status line the chat shows from this adapter's `statusUpdate`s, or null. */
  private _status: Extract<ExtensionToWebviewMessage, { type: 'statusUpdate' }> | null = null;
  /** Live shell output frames only. Elapsed-only progress stays uncoalesced so its cadence is unchanged. */
  private readonly _outputCoalescer = new ToolOutputCoalescer<ExtensionToWebviewMessage>((m) => this.emit(m));

  private readonly deps: PiStreamAdapterDeps;

  constructor(deps: PiStreamAdapterDeps) {
    this.deps = deps;
  }

  /** The number of messages emitted so far; each message's own number is the count once it was emitted. */
  get eventSeq(): number {
    return this._eventSeq;
  }

  /**
   * What the stored branch does not hold yet: the user echoes, the status line, the in-flight assistant message as cumulative
   * content, the ended tool cards whose results pi has not stored, the abandoned ones and the running ones with their partial
   * output, and the calls whose outcome the run still owns; a turn's pending prompts are reposted by their own owner.
   */
  liveSnapshot(): LiveSnapshot {
    const messages: ExtensionToWebviewMessage[] = [];
    const running = this.deps.turnRunning();
    if (this._turnOpen) messages.push(...this._userEchoes.map((echo) => echo.message));
    if (running) messages.push({ type: 'processing', isProcessing: true });
    // a lowered spinner ends a retry wait, as `emit` records it
    if (this._status && (running || this._status.status !== 'retrying')) messages.push(this._status);
    if (this._turnOpen) {
      for (const sealed of this._failedCalls.values()) if (sealed) messages.push(sealed);
      if (this._assistantOpen) {
        // a Stop ends the turn the view shows, which stops its thinking indicator while pi winds the call down
        const thinking = running && this._thinkingStart !== null && this._thinkingDuration === null && this._streamingText === '';
        if (this._streamingThinking !== '' || this._streamingText !== '') {
          this.snapshotPartial(messages, {
            ...(this._streamingThinking !== '' ? { streamingThinking: this._streamingThinking } : {}),
            ...(this._streamingText !== '' ? { streamingText: this._streamingText } : {}),
            isThinking: thinking,
            ...(this._thinkingDuration !== null ? { thinkingDuration: this._thinkingDuration } : {}),
          });
        }
        const blocks: ContentBlock[] = [];
        for (const block of this._streamingBlocks) {
          blocks.push(block);
          if (block.type === 'tool_use') messages.push({ type: 'toolStreaming', messageId: this._currentAssistantId ?? '', tool: { id: block.id, name: block.name, input: block.input }, contentBlocks: [...blocks] });
        }
      }
      for (const ended of this._unstoredResults.values()) messages.push(...ended);
      messages.push(...this._abandoned.values());
      for (const [toolUseId, rec] of this._tools) {
        if (!rec.started) continue;
        const toolName = mapPiToolName(rec.name);
        messages.push({ type: 'toolPending', toolUseId, toolName, input: rec.input ?? {}, parentToolUseId: null });
        const decided = withGateDetails(this.deps.sessionId(), toolUseId, undefined);
        if (decided) messages.push({ type: 'toolMetadata', toolUseId, metadata: decided });
        if (rec.output) messages.push({ type: 'toolProgress', toolUseId, toolName, parentToolUseId: null, elapsedTimeSeconds: this.elapsed(toolUseId), output: rec.output.text, outputTruncated: rec.output.truncated });
      }
    }
    const liveToolCallIds = new Set(this._turnOpen ? [...this._tools.keys(), ...this._unstoredResults.keys()] : []);
    const liveFailedCalls = new Set<object>(this._turnOpen ? this._failedCalls.keys() : []);
    return { seq: this._eventSeq, messages, liveToolCallIds, liveFailedCalls, ...(this._turnOpen ? { turnStartedAt: this._turnStartedAt } : {}) };
  }

  private snapshotPartial(into: ExtensionToWebviewMessage[], extra: { streamingText?: string; streamingThinking?: string; isThinking?: boolean; thinkingDuration?: number }): void {
    into.push({ type: 'partial', data: { type: 'partial', content: [], session_id: this.deps.sessionId(), messageId: this._currentAssistantId, ...extra } });
  }

  /** Total per-turn cost summed across the session (host-side reader for `getAccumulatedCost`). */
  get accumulatedCost(): number {
    return this._accumulatedCost;
  }

  /** Cumulative subagent cost rolled in this session (Phase 5), added to the parent session cost for budget. */
  get externalCost(): number {
    return this._externalCost;
  }

  /**
   * Roll a nested subagent's cost delta (USD) into the panel meter (Phase 5). It adds to the accumulated
   * cost and, mid-turn, can trip the hard budget just like the parent's own spend.
   */
  addExternalCost(deltaUsd: number): void {
    if (!(deltaUsd > 0)) return;
    this._externalCost += deltaUsd;
    this._accumulatedCost += deltaUsd;
    const limit = this.deps.budgetLimit();
    if (limit === null || limit <= 0) return;
    const spend = this.deps.sessionCost() + this._externalCost;
    if (spend >= limit && !this._budgetExceededEmitted) {
      this._budgetExceededEmitted = true;
      this.emit({ type: 'budgetExceeded', finalSpend: spend, limit });
      this.deps.onBudgetStop();
    }
  }

  /**
   * Start the cost state of a newly resumed conversation (US-010b). `loadedCost` is its own spend so far,
   * which `getAccumulatedCost` continues from and the first turn's delta in `onSettled` is taken against.
   * The subagent cost and the budget latch belonged to the conversation this one replaced, so both reset.
   */
  seedResumedUsage(loadedCost: number): void {
    this._lastCumulativeCost = loadedCost;
    this._accumulatedCost = loadedCost;
    this._externalCost = 0;
    this._budgetExceededEmitted = false;
  }

  /**
   * Reset every cost baseline when the underlying pi session is replaced (reset/clear → newSession).
   * The fresh session reports cost from zero, so the parent baseline (`_lastCumulativeCost`), the
   * rolled-in subagent cost (`_externalCost`), and the accumulated total must all return to zero — and
   * the budget-exceeded latch re-arm — or the meter mixes stale subagent dollars with a fresh-zero
   * parent and the first new turn's delta is under-counted.
   */
  resetCostBaseline(): void {
    this._lastCumulativeCost = 0;
    this._accumulatedCost = 0;
    this._externalCost = 0;
    this._budgetExceededEmitted = false;
  }

  /** Subscribe the adapter to a pi session; returns the unsubscribe function. */
  subscribe(session: AgentSession): () => void {
    this._boundSession = session;
    const unsubscribe = session.subscribe((event) => this.handle(session, event));
    return () => {
      unsubscribe();
      if (this._boundSession === session) this._boundSession = null;
    };
  }

  /** Release the adapter's timers. Called only when the owning PiSession dies, never on a session
   *  rebind: one adapter serves the panel across session replacements. */
  dispose(): void {
    this._outputCoalescer.dispose();
  }

  /**
   * Mark the start of a user turn: reset streaming state, show the message that opens it, arm processing/running, emit the
   * once-per-session init payloads, and correlate the user message. `startedAt` is when the sending view's clock started.
   */
  beginTurn(correlationId?: string, echo?: UserEcho, startedAt: number = Date.now()): void {
    this._turnSeq += 1;
    this._assistantSeq = 0;
    this._aborted = false;
    // Re-arm in-flight enforcement per turn: the latch is only cleared at turn end when spend is back
    // BELOW the limit, which never happens once crossed — so a session-scoped latch would leave a turn
    // started after the user raised the limit with no in-flight bound at all. The host's pre-prompt gate
    // returns before this, so a still-over-limit session never reaches here and cannot re-emit.
    this._budgetExceededEmitted = false;
    this._lastAssistantError = null;
    this._pendingFailure = null;
    this._retrying = false;
    this._streamingText = '';
    this._streamingBlocks = [];
    this._committedTextLength = 0;
    this._streamingThinking = '';
    this._thinkingStart = null;
    this._thinkingDuration = null;
    this._tools.clear();
    this._unstoredResults.clear();
    this._abandoned.clear();
    this._stopNamed.clear();
    this._batch = [];
    this._answered.clear();
    this._undecidedError = null;
    this._failedCalls.clear();
    // A tool that reached neither tool_execution_end nor markAborted (a session replaced under it, or a
    // turn settled without an agent run) can still hold a frame; emitting it now would repaint a card the
    // webview has already terminalized. Clearing after `_tools` also keeps a held thunk from reading an
    // elapsed time out of the map this turn just emptied.
    this._outputCoalescer.clear();
    const sid = this.deps.sessionId();
    this._currentAssistantId = `${sid}:a:${this._turnSeq}:0`;

    this._agentRunObserved = false;
    this._turnOpen = true;
    this._turnStartedAt = startedAt;
    this._assistantOpen = false;
    this._userEchoes = [];
    if (echo) this.echoUser(echo);
    this.emit({ type: 'processing', isProcessing: true });
    this.deps.onTurnStateChanged('running');
    this.emitSessionStartOnce();

    // Defer userMessageIdAssigned until the real pi user entry id is known. The webview links by
    // correlationId, so timing is decoupled (FR-3); the pi entry id is the single stable key shared by
    // live and replayed turns for checkpoint/rewind.
    this._pendingCorrelationId = correlationId;
    this._userIdEmitted = false;
    // A delivery whose run aborted before its resolving assistant message_start may belong to a replaced session.
    this._midStreamPending = [];
  }

  /** Show a user message pi has accepted but not stored; a joining view is shown it until its user `message_end`. */
  echoUser(echo: UserEcho): void {
    this._userEchoes.push(echo);
    this.emit(echo.message);
  }

  /** The session gave the prompt `correlationId` back to the composer before pi took it, so its echo is no longer shown. */
  withdrawEcho(correlationId: string): void {
    this._userEchoes = this._userEchoes.filter((echo) => echo.message.correlationId !== correlationId);
  }

  /** pi stores a user message right after its `message_end`: a note's echo by its text, else, unless a queued batch, the prompt's. */
  private settleUserEcho(text: string, queued: boolean): void {
    const byText = this._userEchoes.findIndex((echo) => echo.text === text);
    const settled = byText !== -1 || queued ? byText : this._userEchoes.findIndex((echo) => echo.text === null);
    if (settled !== -1) this._userEchoes.splice(settled, 1);
  }

  /**
   * Emit `userMessageIdAssigned` once per turn with the pi user entry id, for every turn (FR-3). Not the
   * branch's last user entry: pi stores the prompt only after its own message_end, so at its
   * message_start that is the previous prompt's entry.
   */
  private emitUserMessageIdOnce(): void {
    if (this._userIdEmitted || !this._pendingCorrelationId) return;
    const userEntryId = this.deps.promptEntryId();
    if (!userEntryId) return;
    this._userIdEmitted = true;
    this.emit({ type: 'userMessageIdAssigned', sdkMessageId: userEntryId, correlationId: this._pendingCorrelationId });
  }

  /**
   * Persist the mid-stream marker of each delivered batch and cancel note once pi has committed its user
   * entry. The delivery event (user message_end) fires before pi commits that entry, and the next
   * assistant message_start is the first point it is committed (where the checkpoint engine also keys
   * its entries). Each entry is found by message identity, since pi persists the delivered message
   * object itself, so a note and a batch delivered at one boundary each get their own marker.
   */
  private resolveMidStreamMarkers(session: AgentSession, role: string): void {
    if (this._midStreamPending.length === 0 || role !== 'assistant') return;
    const sm = session.sessionManager;
    const branch = sm.getBranch(sm.getLeafId() ?? undefined);
    const pending = this._midStreamPending;
    const messages = new Set(pending.map(({ message }) => message));
    const committed = new Map<PiMessage, string>();
    for (let i = branch.length - 1; i >= 0 && committed.size < messages.size; i--) {
      const entry = branch[i];
      if (entry?.type === 'message' && messages.has(entry.message)) committed.set(entry.message, entry.id);
    }
    this._midStreamPending = pending.filter(({ message }) => !committed.has(message));
    for (const { message, delivery } of pending) {
      const id = committed.get(message);
      if (!id) continue;
      this.deps.onMidStreamEntryCommitted(id);
      delivery.onCommitted?.(id);
    }
  }

  /** Whether a real agent run (LLM turn) was observed since the last `beginTurn`. False when `prompt()`
   *  only executed an extension command (handled synchronously, no run). */
  observedAgentRun(): boolean {
    return this._agentRunObserved;
  }

  /** Settle a turn that produced no agent run — e.g. an extension slash command (`/todos`) handled
   *  inside `prompt()`, which emits no terminal event. Releases the spinner and returns the session to
   *  idle without a phantom result card. */
  endTurnWithoutAgentRun(): void {
    this.lowerSpinner({ kind: 'completed' });
  }

  /** The one lifecycle transition every turn-ending path owes the webview, kept in one place so
   *  "lower the spinner exactly once" is greppable rather than restated per path. */
  private lowerSpinner(outcome: TurnOutcome): void {
    this._turnOpen = false;
    this._assistantOpen = false;
    this.emit({ type: 'processing', isProcessing: false });
    this.deps.onTurnStateChanged('idle', outcome);
  }

  /** Read at settle, after the turn-end budget check: a crossed limit outranks the turn's last error. */
  private settledOutcome(): TurnOutcome {
    if (this._budgetExceededEmitted) return { kind: 'budget' };
    return this._lastAssistantError === null ? { kind: 'completed' } : turnOutcomeOfError(this._lastAssistantError);
  }

  /**
   * Whether the adapter reported the compaction that just ended, clearing the flag as it answers. The
   * adapter is the only reporter of a compaction outcome because it is the only one that sees an
   * AUTOMATIC compaction, which pi drives internally with no `compact()` call to catch its rethrow.
   * `PiSession.compact()` calls this in its rejection handler and reports only what the adapter did not.
   */
  takeCompactionReported(): boolean {
    const reported = this._compactionReported;
    this._compactionReported = false;
    return reported;
  }

  /**
   * Mark the turn aborted. A call pi has not started is abandoned now; pi still starts and ends it unexecuted. A started
   * call keeps running until pi ends it under the aborted signal: `onToolEnd` shows the result of one pi executed and
   * abandons one it ended unexecuted, and `onSettled` abandons any whose end never came. `_aborted` also tells `onSettled`
   * to skip the `done`/`stopInfo`, so a cancelled turn never gets a completed result stacked on top of it. Returns every
   * call in flight, for the turn-stopped record.
   */
  markAborted(): string[] {
    this._aborted = true;
    const inFlight = [...this._tools.keys()];
    for (const toolCallId of inFlight) this._stopNamed.add(toolCallId);
    for (const [toolCallId, rec] of [...this._tools]) {
      if (!rec.started) this.abandonTool(toolCallId, rec.name, 'stopped');
    }
    return inFlight;
  }

  /** Whether this turn's Stop record will name the call, so an unexecuted end of it needs no record of its own. */
  stopNames(toolCallId: string): boolean {
    return this._stopNamed.has(toolCallId);
  }

  private abandonTool(toolCallId: string, piName: string, reason: ToolAbandonReason): void {
    this._tools.delete(toolCallId);
    if (this._abandoned.has(toolCallId)) return;
    const abandoned: ExtensionToWebviewMessage = { type: 'toolAbandoned', toolUseId: toolCallId, toolName: mapPiToolName(piName), parentToolUseId: null, reason };
    this._abandoned.set(toolCallId, abandoned);
    // An aborted tool may never emit tool_execution_end, so this is the only cancel on that path.
    this._outputCoalescer.cancel(toolCallId);
    this.emit(abandoned);
  }

  private emit(m: ExtensionToWebviewMessage): void {
    // As the webview's status line: `ready` clears it, and processing ending clears a retry wait.
    if (m.type === 'statusUpdate') this._status = m.status === 'ready' ? null : m;
    else if (m.type === 'processing' && !m.isProcessing && this._status?.status === 'retrying') this._status = null;
    this._eventSeq += 1;
    this.deps.onMessage(m);
  }

  /** Begin a new assistant message: assign its own webview id and reset per-message streaming buffers. */
  private startAssistantMessage(): void {
    this._assistantSeq += 1;
    this._currentAssistantId = `${this.deps.sessionId()}:a:${this._turnSeq}:${this._assistantSeq}`;
    this._streamingText = '';
    this._streamingBlocks = [];
    this._committedTextLength = 0;
    this._streamingThinking = '';
    this._thinkingStart = null;
    this._thinkingDuration = null;
  }

  /** Only state that never needs republishing belongs here: the guard runs this at most once per
   *  adapter, and the adapter outlives every session replacement. */
  private emitSessionStartOnce(): void {
    if (this._initEmitted) return;
    this._initEmitted = true;
    const model = this.deps.modelValue();
    this.emit({
      type: 'systemInit',
      data: {
        model,
        tools: [TOOL_READ, TOOL_GREP, TOOL_GLOB, TOOL_LS],
        mcpServers: [],
        permissionMode: this.deps.permissionMode(),
        slashCommands: [],
        cwd: this.deps.cwd,
      },
    });
    const models = this.deps.supportedModels();
    this.emit({ type: 'availableModels', models });
  }

  private handle(session: AgentSession, event: AgentSessionEvent): void {
    switch (event.type) {
      case 'message_start':
        // Each assistant message in a turn (e.g. tool-call message, then the answer message after the
        // tool result) gets its own webview message id and fresh streaming buffers. Non-assistant
        // messages — notably the `before_agent_start` context-injection custom message
        // (CONTEXT_INJECTION_CUSTOM_TYPE, US-005) — are intentionally not rendered: they are model
        // context, not a visible chat bubble.
        this.showPendingFailure();
        // The first message_start after pi stored the turn's prompt emits its entry id, once per turn.
        this.emitUserMessageIdOnce();
        this.resolveMidStreamMarkers(session, event.message.role);
        if (event.message.role === 'assistant') {
          this.endRetryWait();
          this.startAssistantMessage();
          this._assistantOpen = true;
        }
        break;
      case 'message_update':
        this.handleAssistantEvent(event.assistantMessageEvent);
        break;
      case 'message_end':
        if (usageOfEntry({ type: 'message', message: event.message })) {
          // pi persists the message after notifying listeners, so the spend includes it only from the
          // next microtask. The one reading feeds both the status bar and the in-flight budget.
          queueMicrotask(() => {
            if (this._boundSession !== session) return;
            this.enforceBudgetInFlight(this.emitSessionUsage(session));
          });
        }
        if (event.message.role === 'assistant') {
          this._assistantOpen = false;
          const { stopReason } = event.message;
          this._lastAssistantError = stopReason === 'error' ? failureText(event.message.provider, event.message.model, failedCallError(event.message.errorMessage)) : null;
          const sealed = this.emitAssistantMessage(event.message.content, publishedEffort(event.message.thinkingLevel, effortBadgeApplies(session.model)));
          this.emitContextSnapshot(contextSnapshotOf(event.message));
          this.logRawStopReason(event.message);
          this.maybeEmitCacheMissNotice(session, event.message);
          this.maybeEmitReasoningDroppedNotice(session, event.message);
          // pi reports a failed or aborted model call only here: its agent loop emits no message_update for the stream's error event.
          if (stopReason === 'aborted') {
            for (const call of skippedToolCalls(this._batch, (id) => this._answered.has(id))) this.abandonTool(call.id, call.name, 'stopped');
            this.abandonToolCalls(event.message.content, 'stopped');
            this.onAssistantAborted();
          } else if (stopReason === 'error') {
            this._agentRunObserved = true;
            // A failure after a Stop is its wind-down, and the Stop is why the call's tools never ran.
            if (this._aborted) {
              this.abandonToolCalls(event.message.content, 'stopped');
            } else {
              const skipped = skippedToolCalls(this._batch, (id) => this._answered.has(id));
              this._undecidedError = { message: event.message, skipped, shownId: sealed ? this._currentAssistantId ?? undefined : undefined };
              this._failedCalls.set(event.message, sealed ?? null);
            }
          }
          this._batch = event.message.content.flatMap((block) => (block.type === 'toolCall' ? [{ id: block.id, name: block.name }] : []));
        } else if (event.message.role === 'user') {
          const text = userMessageText(event.message.content);
          // pi emits this for a run's opening prompt too, which the session reports as its own only
          // when a cancel note opened the run. Collapse the queued chips now, and if a real batch or a
          // cancel note was delivered, owe it a mid-stream marker at the next assistant message_start.
          const delivery = this._aborted ? null : this.deps.onUserMessageDelivered(text, event.message);
          if (delivery) this._midStreamPending.push({ message: event.message, delivery });
          this.settleUserEcho(text, delivery !== null);
        } else if (event.message.role === 'toolResult') {
          this._unstoredResults.delete(event.message.toolCallId);
        }
        break;
      case 'tool_execution_start': {
        // pi starts a call under an aborted run only to end it unexecuted (agent-loop.js:481-487), and an abandoned card stays abandoned.
        if (this._abandoned.has(event.toolCallId) || this.deps.runAborted(session)) break;
        const args = (event.args ?? {}) as Record<string, unknown>;
        this.ensureToolStreaming(event.toolCallId, event.toolName, args);
        const input = normalizeToolInput(event.toolName, args);
        this._tools.set(event.toolCallId, { startedAt: Date.now(), streamed: true, name: event.toolName, started: true, input });
        // pi emits this before `beforeToolCall`, where the gate runs, so the card shows running while the
        // gate decides; a prompt moves it to awaiting approval, and the gate reports it running again.
        this.emit({
          type: 'toolPending',
          toolUseId: event.toolCallId,
          toolName: mapPiToolName(event.toolName),
          input,
          parentToolUseId: null,
        });
        break;
      }
      case 'tool_execution_update': {
        const toolName = mapPiToolName(event.toolName);
        if (!LIVE_OUTPUT_TOOLS.has(toolName)) {
          this.emit({ type: 'toolProgress', toolUseId: event.toolCallId, toolName, parentToolUseId: null, elapsedTimeSeconds: this.elapsed(event.toolCallId) });
          break;
        }
        // pi omits `truncation` entirely on an untruncated partial frame, so the boolean is derived, not read.
        const details = (event.partialResult as { details?: { truncation?: { truncated?: boolean } } } | undefined)?.details;
        const running = this._tools.get(event.toolCallId);
        if (running) running.output = { text: partialResultText(event.partialResult), truncated: Boolean(details?.truncation?.truncated) };
        // Built at emit time so a frame held for the whole window reports the elapsed time the card is
        // showing, not the one it had when the frame was pushed.
        this._outputCoalescer.push(event.toolCallId, () => ({
          type: 'toolProgress',
          toolUseId: event.toolCallId,
          toolName,
          parentToolUseId: null,
          elapsedTimeSeconds: this.elapsed(event.toolCallId),
          output: partialResultText(event.partialResult),
          outputTruncated: Boolean(details?.truncation?.truncated),
        }));
        break;
      }
      case 'tool_execution_end':
        // Cancel before anything else: a pending partial landing after toolCompleted would resurrect stale output.
        this._outputCoalescer.cancel(event.toolCallId);
        this._answered.add(event.toolCallId);
        this.onToolEnd(session, event.toolCallId, event.toolName, event.result, event.isError, event.durationMs);
        break;
      // pi emits it after every error stop (`agent-loop.js:146-157`, `agent.js:380-382` in pi-agent-core 1.10.0).
      case 'turn_end':
        this.decideErrorStop(session);
        break;
      // A run that ended on a failure pi will retry: its own backoff events follow.
      case 'agent_end':
        if (event.willRetry) this.withdrawFailure();
        break;
      case 'auto_retry_start':
        this._retrying = true;
        this.emit({ type: 'statusUpdate', status: 'retrying', attempt: event.attempt, maxAttempts: event.maxAttempts });
        break;
      // Reached with the wait still open only when the retry was cancelled or never re-sent the call.
      case 'auto_retry_end':
        this.endRetryWait();
        break;
      // pi emits `agent_end` once per run segment, so a boundary continuation or an internal retry
      // produces several of them for one logical turn. `agent_settled` fires once, after the last one.
      case 'agent_settled':
        this.showPendingFailure();
        this.onSettled(session);
        break;
      // The cache warmer also writes its `usage` entries between runs, where no settle follows to publish the spend.
      case 'entry_appended':
        if (usageOfEntry(event.entry)) this.emitSessionUsage(session);
        // A cosmetic notice, guarded like the others: a throw out of this listener would break pi's subscription chain.
        try {
          const warm = event.entry.type === 'usage' && event.entry.kind === CACHE_WARM_USAGE && this.deps.notices().cacheWarming ? cacheWarmingNoticeOf(event.entry) : undefined;
          if (warm) this.emit(warm);
        } catch {
          // A settings read or a malformed entry must never disrupt the listener.
        }
        break;
      case 'compaction_start': {
        // Scoped to the compaction that is starting, so an outcome reported for an earlier one cannot
        // silence this one's rethrow.
        this._compactionReported = false;
        // `threshold` (the configured percentage was crossed) and `overflow` (pi hit the context ceiling
        // mid-run) are different events, so the trigger reaches the webview as pi reports it.
        const trigger = event.reason;
        // An overflow compaction after a failed call is pi's recovery of that call; its compaction_end reports how it went.
        if (trigger === 'overflow') this.withdrawFailure();
        else this.showPendingFailure();
        this.emit({ type: 'preCompact', trigger });
        this.emit({ type: 'statusUpdate', status: 'compacting' });
        if (trigger !== 'manual') {
          this.emit({ type: 'autoCompactTriggering', percentUsed: session.getContextUsage()?.percent ?? 0, trigger });
        }
        break;
      }
      case 'compaction_end': {
        const trigger = event.reason;
        // pi's report that it could not recover the overflowed call explains that call's failure, so it replaces the card.
        if (trigger === 'overflow' && event.errorMessage && !event.aborted) this.replacePendingFailure();
        else this.showPendingFailure();
        if (event.aborted) {
          // An abort clears both banners, so without this the user sees compaction start, stop, and
          // learns nothing. `errorMessage` is optional on the event, `willRetry` is not.
          // pi hard-codes `willRetry: false` at both sites that can report an abort; both fields are
          // passed through so a later pi that varies them reaches the card without a code change.
          this.emit({
            type: 'compactionAborted',
            trigger,
            willRetry: event.willRetry,
            ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
            timestamp: Date.now(),
          });
          this._compactionReported = true;
        } else if (event.errorMessage && !event.result) {
          if (!isNothingToCompact(event.errorMessage)) {
            // pi compacts on the session's model, so a credential it lacks or the provider refused names that model's account.
            this.emit(failureCard(session.model?.provider, session.model?.id, event.errorMessage));
            this._compactionReported = true;
          }
        } else if (event.result) {
          const result = event.result;
          // Resolve the just-appended compaction entry id so the boundary card can branch the tree at
          // its parent (rewind-to-before-compaction). Conditionally included — never fabricated.
          const compactionEntryId = latestCompactionEntryId(session);
          // The webview owns the threshold below which the dollar figure hides.
          this.emit({
            type: 'compactBoundary',
            preTokens: result.tokensBefore,
            ...(result.estimatedTokensAfter ? { postTokens: result.estimatedTokensAfter } : {}),
            trigger,
            ...(result.summary ? { summary: result.summary } : {}),
            timestamp: Date.now(),
            ...(compactionEntryId ? { entryId: compactionEntryId } : {}),
            ...(this.deps.notices().compactionCosts ? compactionBilling({ type: 'compaction', usage: result.usage ?? null }) : {}),
          });
          if (result.summary) this.emit({ type: 'compactSummary', summary: result.summary });
          this.emitContextSnapshot(emptyContextSnapshot());
          // A manual compaction bills its summary with no turn to settle.
          this.emitSessionUsage(session);
        }
        this.emit({ type: 'statusUpdate', status: 'ready' });
        if (trigger !== 'manual') this.emit({ type: 'autoCompactComplete' });
        break;
      }
      default:
        break;
    }
  }

  private handleAssistantEvent(ame: AssistantMessageEvent): void {
    switch (ame.type) {
      case 'text_delta':
        this._streamingText += ame.delta;
        this.emitPartial({ streamingText: this._streamingText, isThinking: false });
        break;
      case 'thinking_start':
        if (this._thinkingStart === null) this._thinkingStart = Date.now();
        break;
      case 'thinking_delta':
        if (this._thinkingStart === null) this._thinkingStart = Date.now();
        this._streamingThinking += ame.delta;
        this.emitPartial({ streamingThinking: this._streamingThinking, isThinking: true });
        break;
      case 'thinking_end':
        // Seconds, matching the SDK path (the webview renders `thinkingDuration` as seconds).
        if (this._thinkingStart !== null) this._thinkingDuration = Math.round((Date.now() - this._thinkingStart) / 1000);
        this.emitPartial({
          streamingThinking: this._streamingThinking,
          isThinking: false,
          ...(this._thinkingDuration !== null ? { thinkingDuration: this._thinkingDuration } : {}),
        });
        break;
      case 'toolcall_end':
        this.ensureToolStreaming(ame.toolCall.id, ame.toolCall.name, ame.toolCall.arguments);
        break;
      default:
        break;
    }
  }

  private emitPartial(extra: { streamingText?: string; streamingThinking?: string; isThinking?: boolean; thinkingDuration?: number }): void {
    this.emit({
      type: 'partial',
      data: {
        type: 'partial',
        content: [],
        session_id: this.deps.sessionId(),
        messageId: this._currentAssistantId,
        ...extra,
      },
    });
  }

  private ensureToolStreaming(toolCallId: string, piName: string, args: Record<string, unknown>): void {
    const existing = this._tools.get(toolCallId);
    if (existing?.streamed) return;
    this._tools.set(toolCallId, { startedAt: existing?.startedAt ?? Date.now(), streamed: true, name: piName, started: existing?.started ?? false });

    // Commit the streamed text that precedes this tool call as an ordered text block, then the tool_use
    // block, and ship the full ordered `contentBlocks`. Without this the message has no contentBlocks
    // mid-stream, so the webview falls back to a tool-first layout (`flattenFallback`) and the answer
    // text renders below the card until the final assistant message reorders it. Mirrors the SDK
    // assistant-processor so text-before-tool keeps its source order throughout the stream.
    const toolName = mapPiToolName(piName);
    const input = normalizeToolInput(piName, args);
    const uncommitted = this._streamingText.slice(this._committedTextLength);
    if (uncommitted.trim()) {
      this._streamingBlocks.push({ type: 'text', text: uncommitted });
    }
    this._committedTextLength = this._streamingText.length;
    this._streamingBlocks.push({ type: 'tool_use', id: toolCallId, name: toolName, input });

    this.emit({
      type: 'toolStreaming',
      messageId: this._currentAssistantId ?? '',
      tool: { id: toolCallId, name: toolName, input },
      contentBlocks: [...this._streamingBlocks],
    });
  }

  /**
   * `durationMs` is pi's measured `execute()` time: absent when the call never ran (blocked, denied, unknown tool, or ended
   * unexecuted under an aborted run). The last is stopped exactly when a turn-stopped record names it, as a reload reads it:
   * the Stop's, or the one written at this end, which pi commits before listeners get it (`registerAbortSettledCallRecord`,
   * `PiSession.persistAbortSettledCall`).
   */
  private onToolEnd(session: AgentSession, toolCallId: string, piName: string, result: unknown, isError: boolean, durationMs: number | undefined): void {
    if (durationMs === undefined && (this._stopNamed.has(toolCallId) || stoppedOnBranch(session.sessionManager.getBranch()).toolCallIds.has(toolCallId))) {
      this.abandonTool(toolCallId, piName, 'stopped');
      return;
    }
    this._tools.delete(toolCallId);
    const toolName = mapPiToolName(piName);
    const details = (result as { details?: unknown } | undefined)?.details;
    const metadata = withGateDetails(this.deps.sessionId(), toolCallId, details && typeof details === 'object' ? normalizeToolDetails(details as Record<string, unknown>) : undefined);
    const ended = this.toolEndMessages(toolCallId, toolName, result, isError, metadata, durationMs);
    this._unstoredResults.set(toolCallId, ended);
    for (const message of ended) this.emit(message);
  }

  private toolEndMessages(toolUseId: string, toolName: string, result: unknown, isError: boolean, metadata: Record<string, unknown> | undefined, durationMs: number | undefined): ExtensionToWebviewMessage[] {
    const duration = durationMs === undefined ? {} : { durationMs };
    // The details go first, so a card never shows its end status without them (the subagent bridge does the same).
    // A stopped call lands as completed, and its marker alone tells the card apart from a success.
    if (isError && metadata?.[CANCELLED_TOOL_DETAIL_KEY] !== true) {
      // An error result keeps the details a tool returned with it (a thrown error's are empty), and a reload shows them.
      return [
        ...(metadata && Object.keys(metadata).length > 0 ? [{ type: 'toolMetadata' as const, toolUseId, metadata }] : []),
        { type: 'toolFailed', toolUseId, toolName, error: joinResultText(result), ...duration },
      ];
    }
    const imageCount = resultImageCount(result);
    return [
      ...(metadata ? [{ type: 'toolMetadata' as const, toolUseId, metadata }] : []),
      { type: 'toolCompleted', toolUseId, toolName, result: joinResultText(result), ...duration, ...(imageCount > 0 ? { imageCount } : {}) },
    ];
  }

  /**
   * Emit the authoritative final `assistant` message (text + thinking + tool_use blocks), exactly as
   * the SDK path does. This routes the completed turn through the webview's primary
   * `contentBlocks`/`flattenContentBlocks` render path instead of the partial-only fallback — which
   * is why a streamed answer (notably from thinking-heavy models) now renders its text reliably. The
   * webview filters thinking out of `contentBlocks` and reads it via the streamed `thinking` buffer.
   * Returns the message it sent, or undefined when it has nothing to show.
   */
  private emitAssistantMessage(
    content: ReadonlyArray<{ type: string; text?: string; thinking?: string; thinkingSignature?: string; id?: string; name?: string; arguments?: Record<string, unknown> }> | undefined,
    effort?: EffortBadgeLevel,
  ): ExtensionToWebviewMessage | undefined {
    if (!content) return undefined;
    const blocks: ContentBlock[] = [];
    for (const c of content) {
      if (c.type === 'text' && c.text) {
        blocks.push({ type: 'text', text: c.text });
      } else if (c.type === 'thinking') {
        blocks.push({ type: 'thinking', thinking: c.thinking ?? '', ...(c.thinkingSignature ? { signature: c.thinkingSignature } : {}) });
      } else if (c.type === 'toolCall' && c.id && c.name) {
        blocks.push({ type: 'tool_use', id: c.id, name: mapPiToolName(c.name), input: normalizeToolInput(c.name, c.arguments ?? {}) });
      }
    }
    if (blocks.length === 0) return undefined;
    const sealed: ExtensionToWebviewMessage = {
      type: 'assistant',
      data: {
        type: 'assistant',
        message: {
          id: this._currentAssistantId ?? `${this.deps.sessionId()}:a:${this._turnSeq}`,
          role: 'assistant',
          content: blocks,
          model: this.deps.modelValue(),
          stop_reason: null,
          ...(effort ? { effort } : {}),
        },
        session_id: this.deps.sessionId(),
      },
    };
    this.emit(sealed);
    return sealed;
  }

  /** The context meter's last-request snapshot. Billing totals travel only in `sessionUsage`. */
  private emitContextSnapshot(snapshot: ContextSnapshot | undefined): void {
    if (!snapshot) return;
    this.emit({
      type: 'tokenUsageUpdate',
      inputTokens: snapshot.input,
      cacheReadTokens: snapshot.cacheRead,
      cacheCreationTokens: snapshot.cacheWrite,
    });
  }

  /** Publish the status bar's billing totals, and return the conversation's own cost for the budget. */
  private emitSessionUsage(session: AgentSession): number {
    const message = sessionUsageMessage(session.sessionManager);
    this.emit(message);
    return message.usage.costUsd;
  }

  /**
   * Log the provider's own stop-reason string for a message that did not end cleanly. pi maps an
   * unrecognized terminal reason onto `stopReason: 'error'`, which leaves the log with no provider
   * vocabulary to grep for; `rawStopReason` carries the original. Diagnostic only — deliberately never
   * emitted to the webview, which would grow the message contract for a log line.
   */
  private logRawStopReason(message: AssistantMessage): void {
    // Only the reasons that END a turn badly. An allowlist, not a denylist: `toolUse` is the normal
    // outcome of every tool call (Anthropic's `tool_use` maps straight onto it), so excluding reasons
    // one at a time buries the signal under one line per call — the opposite of a diagnostic.
    const raw = message.rawStopReason;
    if (!raw || (message.stopReason !== 'error' && message.stopReason !== 'aborted')) return;
    log('[PiStreamAdapter] stopReason=%s rawStopReason=%s', message.stopReason, raw);
  }

  /**
   * Emit a transcript cache-miss notice when this just-completed assistant message paid for a
   * significant prompt-cache miss. Wrapped in try/catch because it is purely cosmetic and runs in the
   * message_end hot path: a malformed persisted entry (e.g. missing `usage`) must NOT throw out of the
   * listener — that would break pi's subscription chain.
   * The notice is keyed to the message's own timestamp so its id is stable and it sorts correctly.
   */
  private maybeEmitCacheMissNotice(session: AgentSession, message: AssistantMessage): void {
    try {
      // The setting read lives inside the try too, so the no-throw guarantee this comment promises
      // covers the whole cosmetic path — a config-read failure must not break the listener either.
      if (!this.deps.notices().cacheMisses) return;
      // Parity with pi's TUI: the notice is shown only for a cleanly-completed turn. An aborted or
      // provider-errored turn can carry partial usage that looks like a cache miss, so gate it out
      // (modes/interactive/interactive-mode.js:3077-3097 live and :3488-3492 resume in pi-coding-agent 1.10.0 both skip `aborted` and `error`).
      // `'pending'` is pi's initial value for an unresolved streaming message; `message_end` carries a
      // resolved reason so it should never appear here, but the guard is a DENYLIST — an unresolved
      // message's partial usage would otherwise read as a miss and surface a false notice.
      if (message.stopReason === 'aborted' || message.stopReason === 'error' || message.stopReason === 'pending') return;
      const miss = detectCacheMiss(session.sessionManager.getEntries(), message, session.modelRuntime);
      if (!miss || !isCacheMissSignificant(miss)) return;
      this.emit({
        type: 'cacheMissNotice',
        missedTokens: miss.missedTokens,
        missedCost: miss.missedCost,
        idleMs: miss.idleMs,
        modelChanged: miss.modelChanged,
        timestamp: message.timestamp,
      });
    } catch {
      // Cosmetic hint only — a detection failure must never disrupt the turn.
    }
  }

  /**
   * Emit a transcript notice when the provider withheld reasoning the previous request's report did not list.
   * Wrapped in try/catch for the same reason as the cache-miss notice above: a cosmetic notice runs in
   * the message_end hot path and must NOT throw out of the listener, which would break pi's subscription
   * chain. The notice is keyed to the message's own timestamp so its id is stable and it sorts correctly.
   */
  private maybeEmitReasoningDroppedNotice(session: AgentSession, message: AssistantMessage): void {
    try {
      // The setting read lives inside the try too, so a config-read failure cannot break the listener.
      if (!this.deps.notices().reasoningDrops) return;
      const dropped = droppedReasoningOf(message);
      if (!dropped) return;
      // The key is never rendered: it names a wire-request block, not anything the reader can find.
      const fresh = newReasoningDrops(dropped, previousRequest(session));
      if (fresh.length === 0) return;
      const { provider } = dropped.diagnostic;
      // One reason usually drops every block at once, so each distinct code is sent once with its count.
      const byCode = new Map<string | undefined, number>();
      for (const drop of fresh) byCode.set(drop.reason, (byCode.get(drop.reason) ?? 0) + 1);
      log(
        '[PiStreamAdapter] %s dropped %d new reasoning block(s), %d in the request: %s',
        provider,
        fresh.length,
        dropped.drops.length,
        [...byCode].map(([code, count]) => `${code ?? 'no reason'} x${count}`).join(', '),
      );
      this.emit({
        type: 'thinkingDroppedNotice',
        provider,
        count: fresh.length,
        reasons: [...byCode].map(([code, count]) => ({ text: explainReasoningDropReason(code), count })),
        timestamp: message.timestamp,
      });
    } catch {
      // Cosmetic hint only, so a malformed diagnostic must never disrupt the turn.
    }
  }

  /**
   * The turn's single terminal state. This is the only place the adapter lowers the spinner for a turn
   * that ran an agent, so every path out of a run — completion, abort, provider error, budget stop —
   * ends here exactly once. A host-initiated abort lowers it a second time from `PiSession.beginAbort`,
   * which is harmless because the webview handler is idempotent, and the branch below stays because a
   * stream-originated abort reaches no such host path. A failure's card is shown before this, by
   * `showPendingFailure`; only the lifecycle transition belongs here.
   */
  private onSettled(session: AgentSession): void {
    this._agentRunObserved = true;
    // Cost accounting is owed even for an aborted turn, whose partial request was billed, so it runs
    // before the abort early-return.
    const ownCost = this.emitSessionUsage(session);
    this._accumulatedCost += Math.max(0, ownCost - this._lastCumulativeCost);
    this._lastCumulativeCost = ownCost;
    if (this._aborted) {
      for (const [toolCallId, rec] of [...this._tools]) this.abandonTool(toolCallId, rec.name, 'stopped');
      this.lowerSpinner({ kind: 'cancelled' });
      return;
    }

    this.checkBudgetAtTurnEnd(ownCost + this._externalCost);

    const finalText = session.getLastAssistantText();
    this.deps.onAssistantTextFinal?.(finalText ?? '');

    const result: ResultMessage = {
      type: 'result',
      session_id: this.deps.sessionId(),
      is_done: true,
      stop_reason: null,
    };
    this.emit({ type: 'done', data: result });
    this._turnOpen = false;
    this._assistantOpen = false;
    this.emit({ type: 'processing', isProcessing: false });
    this.deps.onTurnStateChanged('idle', this.settledOutcome());
    this.emit({ type: 'stopInfo', ...(finalText ? { lastAssistantMessage: finalText } : {}) });
  }

  /**
   * In-flight budget enforcement (US-008): a single agentic turn can chain many model/tool calls, so
   * the moment the conversation's own cost plus its subagent cost crosses the hard limit mid-turn we emit `budgetExceeded`
   * and ask the session to stop gracefully (via `onBudgetStop`) — the turn is NOT aborted, it runs to
   * the end of the current model round-trip and settles when the run does, on `agent_settled`. Fires at
   * most once per turn (re-armed in `beginTurn`), so every turn is bounded even after the user raises
   * the limit. No-op when no dollar limit applies (subscription/allowance).
   */
  private enforceBudgetInFlight(ownCost: number): void {
    const limit = this.deps.budgetLimit();
    if (limit === null || limit <= 0) return;
    const spend = ownCost + this._externalCost;
    if (spend >= limit && !this._budgetExceededEmitted) {
      this._budgetExceededEmitted = true;
      this.emit({ type: 'budgetExceeded', finalSpend: spend, limit });
      this.deps.onBudgetStop();
    }
  }

  /**
   * Between-turns budget check (US-008): after a turn completes naturally, warn at ≥80% and signal
   * exceeded at ≥100% of the hard limit, reusing the exact SDK message contract. Re-arms the exceeded
   * flag once spend is back below the limit (e.g. after a fresh session); while spend stays above it,
   * `beginTurn` is what re-arms so the next turn is enforced.
   */
  private checkBudgetAtTurnEnd(spend: number): void {
    const limit = this.deps.budgetLimit();
    if (limit === null || limit <= 0) return;
    if (spend >= limit) {
      if (!this._budgetExceededEmitted) {
        this._budgetExceededEmitted = true;
        this.emit({ type: 'budgetExceeded', finalSpend: spend, limit });
      }
      return;
    }
    this._budgetExceededEmitted = false;
    const percentUsed = (spend / limit) * 100;
    if (percentUsed >= 80) {
      this.emit({ type: 'budgetWarning', currentSpend: spend, limit, percentUsed });
    }
  }

  /** An aborted model call. A host Stop already announced the cancel; a stream-originated abort did not. */
  private onAssistantAborted(): void {
    this._agentRunObserved = true;
    if (this._aborted) return;
    this._aborted = true;
    this.emit({ type: 'sessionCancelled' });
  }

  /**
   * Decide an error stop no Stop preceded, from the record a reload reads: `registerWindDownErrorRecord` names it at
   * its `turn_end` boundary when the run was aborted then, whoever aborted it, and pi commits that record before this
   * `turn_end` (`agent-session.js:586`, `:707-712` in pi-coding-agent 1.10.0). A named stop is the abort's wind-down,
   * handled as an aborted stop; any other is a failure.
   */
  private decideErrorStop(session: AgentSession): void {
    const pending = this._undecidedError;
    if (!pending) return;
    this._undecidedError = null;
    const { message } = pending;
    if (windDownRecorded(session.sessionManager.getBranch(), message)) {
      this._failedCalls.delete(message);
      for (const call of pending.skipped) this.abandonTool(call.id, call.name, 'stopped');
      this.abandonToolCalls(message.content, 'stopped');
      this.onAssistantAborted();
      return;
    }
    this.abandonToolCalls(message.content, 'failed');
    this.holdFailure(message, failedCallError(message.errorMessage), pending.shownId);
  }

  /**
   * A failed model call. pi decides whether to re-run it only after its `message_end`, so the card waits
   * for that decision: `agent_end.willRetry` (auto-retry) or an overflow `compaction_start` (overflow
   * recovery) withdraws it (`withdrawFailure`), and the next thing pi does instead shows it
   * (`showPendingFailure`). Both recoveries omit the call from model context, which is how a reload
   * tells them apart (`history-loader.ts`). Settling here would also flash idle in the middle of a retry.
   */
  private holdFailure(call: AssistantMessage, message: string, shownId: string | undefined): void {
    this._pendingFailure = { call, message, provider: call.provider, model: call.model, shownId };
  }

  /**
   * pi ends a turn whose call failed or was aborted before it executes any tool that call named
   * (agent-loop.js), so its cards settle now. A re-run takes them back with the call's message (`withdrawFailure`).
   */
  private abandonToolCalls(content: AssistantMessage['content'], reason: ToolAbandonReason): void {
    for (const block of content) {
      if (block.type === 'toolCall') this.abandonTool(block.id, block.name, reason);
    }
  }

  /** pi re-runs the held call: it shows no card, and what it streamed goes, as a reload omits it. */
  private withdrawFailure(): void {
    const failure = this._pendingFailure;
    if (!failure) return;
    this._pendingFailure = null;
    this._failedCalls.set(failure.call, null);
    if (failure.shownId) this.emit({ type: 'assistantRetracted', messageId: failure.shownId });
  }

  /** pi's report that it could not recover an overflowed call replaces that call's card, which a replay then shows as a reload does. */
  private replacePendingFailure(): void {
    if (this._pendingFailure) this._failedCalls.delete(this._pendingFailure.call);
    this._pendingFailure = null;
  }

  /** pi sends nothing when a retry backoff ends, so the status holds until the retried call starts or the retry ends. */
  private endRetryWait(): void {
    if (!this._retrying) return;
    this._retrying = false;
    this.emit({ type: 'statusUpdate', status: 'ready' });
  }

  /**
   * Show the held failure's card. A refusal arrives as an `error` stop whose message is the refusal
   * text, so it shows as a plain error card (US-023). A refused or missing credential raises the card naming its
   * account (`accountFailureOf`, which a replay reads too).
   */
  private showPendingFailure(): void {
    const failure = this._pendingFailure;
    if (!failure) return;
    this._pendingFailure = null;
    this._failedCalls.delete(failure.call);
    this.emit(failureCard(failure.provider, failure.model, failure.message));
  }

  private elapsed(toolCallId: string): number {
    const rec = this._tools.get(toolCallId);
    if (!rec) return 0;
    return Math.max(0, (Date.now() - rec.startedAt) / 1000);
  }
}
