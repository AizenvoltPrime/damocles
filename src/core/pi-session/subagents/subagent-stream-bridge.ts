/**
 * subagent-stream-bridge.ts — Map a nested subagent session's events to the existing webview contract.
 *
 * New for the Damocles port (US-018.4). The webview already renders subagent cards from the
 * `subagent*` messages + the `parentToolUseId` field on tool messages (no contract change). This bridge
 * subscribes to a nested `AgentSession` and emits, all via the PARENT panel's `postMessage`:
 *   - `subagentStart` when the record is created, queued or not, `subagentModelUpdate` once it runs, and
 *     `subagentModelUpdate` with the effort at attach,
 *   - per nested tool: `toolPending` → `toolProgress` → `toolCompleted`/`toolFailed`, or `toolAbandoned` for a
 *     call a turn-stopped entry names, stamped with `parentToolUseId = <Agent tool-call id>` so they land on the subagent card,
 *   - per failed or aborted model call, stamped the same way: `toolAbandoned` for each tool it named (an
 *     aborted one, or an abort's wind-down error the turn-stopped record names at its `turn_end` (`windDownRecorded`),
 *     also for the calls its abort skipped, `skippedToolCalls`), and for any other failed one `error`,
 *     `assistantRetracted` and the `statusUpdate` retry wait, by the rule of `NestedCallFailures`,
 *   - at completion: a final (sealing) `subagentMessagesUpdate` built by `piMessagesToHistoryAgentMessages`,
 *     and `subagentStop`.
 *
 * Card completion: `finish` always emits the `toolCompleted{toolName:'Agent'}` (or `toolFailed`) that
 * flips the card to completed/failed and sets its result — for BOTH foreground and background spawns. A
 * foreground call also yields a real `toolCompleted{Agent}` from the parent stream, but that event does
 * not reliably land while the card is still showing (it doesn't survive a non-YOLO approval gap), and the
 * webview completion is idempotent (acts only while the card is `running`). Self-synthesizing here makes
 * the card's resolution independent of the parent stream; the later real event is a harmless no-op.
 */

import type { AgentSession, AgentSessionEvent, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessageEvent } from '@earendil-works/pi-ai';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import type { ContentBlock, HistoryAgentMessage } from '../../../shared/types/content';
import { parseAgentEntries, segmentForInvocation, type AgentTerminalStatus } from '../agent-records';
import type { AgentStopReason } from '../../../shared/types/subagents';
import { TOOL_AGENT, LIVE_OUTPUT_TOOLS } from '../../../shared/tool-names';
import { mapPiToolName, normalizeToolInput, normalizeToolDetails } from '../tool-normalization';
import { joinResultText, resultImageCount } from '../tool-result-text';
import { partialResultText } from '../known-secret-masking';
import { ToolOutputCoalescer } from '../tool-output-coalescer';
import { piMessagesToHistoryAgentMessages } from './message-mapper';
import { NestedCallFailures, nestedCallFailure } from '../nested-call-failures';
import { skippedToolCalls } from '../abandoned-tool-calls';
import { turnStoppedToolCallIds, windDownRecorded } from '../session-store/turn-stopped';
import type { ToolAbandonReason } from '../../../shared/types/session';
import { CANCELLED_TOOL_DETAIL_KEY } from '../../../shared/types/session';
import { withGateDetails } from '../gate-details';
import { runUsageMeter, sameAgentUsage } from '../session-usage';
import { emptyAgentUsage, usageOfEntry, type AgentUsageTotals } from '../../../shared/usage-accounting';
import type { EffortBadgeLevel } from '../../../shared/effort-badge';
import type { CostBilling } from '../../../shared/types/settings';

export interface SubagentStreamBridgeDeps {
  /** The spawning `Agent` tool-call id — the webview key for this subagent card. */
  parentToolUseId: string;
  /** The manager-assigned subagent id. */
  agentId: string;
  /** The agent type name (e.g. "Explore"). */
  agentType: string;
  /** The resolved background flag (param-or-frontmatter) — corrects the card's param-derived badge. */
  isBackground: boolean;
  /** The agent's task description, which a resume call's own arguments do not carry. */
  description?: string;
  /** Set when this run resumes the agent of that id on a new card. */
  resumedFrom?: string;
  /** The parent panel's session id — stamped on emitted `assistant`/`partial` (`setCurrentSession`). */
  getSessionId: () => string;
  postMessage: (message: ExtensionToWebviewMessage) => void;
  /** Each changed reading of this run's usage, the same one the card is sent. */
  onUsage: (usage: AgentUsageTotals) => void;
  /** `session`'s open run was aborted (its `RunLifecycle.runAborted`). */
  runAborted: (session: AgentSession) => boolean;
}

/**
 * What a joining or reloaded view needs of a running subagent beyond its card (`SubagentStreamBridge.liveSnapshot`):
 * the transcript of its run so far, the open message, its running calls and its usage, read at one moment.
 */
export interface SubagentLiveSnapshot {
  readonly messages: readonly ExtensionToWebviewMessage[];
  /** The calls whose outcome the run still owns: running, or of its latest batch with no result yet. */
  readonly liveToolCallIds: ReadonlySet<string>;
  /** The run's stored messages as a reload maps them, its live calls marked `live`; absent before the run's session exists. */
  readonly transcript?: HistoryAgentMessage[];
}

/** Build the JSON result string the webview's Agent-completion path parses (mirrors the SDK shape). */
export function buildAgentResultJson(opts: {
  responseText: string;
  agentId: string;
  agentStatus: AgentTerminalStatus;
  /** Why a `stopped` agent stopped. */
  agentStopReason?: AgentStopReason | undefined;
  totalDurationMs: number;
  totalTokens: number;
  totalToolUseCount: number;
}): string {
  return JSON.stringify({
    content: [{ type: 'text', text: opts.responseText }],
    totalDurationMs: opts.totalDurationMs,
    totalTokens: opts.totalTokens,
    totalToolUseCount: opts.totalToolUseCount,
    agentId: opts.agentId,
    // Not `status`: the webview reads that key as the async_launched acknowledgement.
    agentStatus: opts.agentStatus,
    ...(opts.agentStatus === 'stopped' && opts.agentStopReason ? { agentStopReason: opts.agentStopReason } : {}),
  });
}

export class SubagentStreamBridge {
  private readonly deps: SubagentStreamBridgeDeps;
  private readonly toolStarts = new Map<string, number>();
  /** The ended calls whose result pi has not stored yet, with the messages their end sent. */
  private readonly unstored = new Map<string, readonly ExtensionToWebviewMessage[]>();
  /** The calls pi started and has not ended, with their normalized input and latest output. */
  private readonly running = new Map<string, { name: string; input: Record<string, unknown>; output?: { text: string; truncated: boolean } }>();
  /** Live shell output frames only. Elapsed-only progress stays uncoalesced so its cadence is unchanged. */
  private readonly outputCoalescer = new ToolOutputCoalescer<ExtensionToWebviewMessage>((m) => this.emit(m));
  private emittedModel: { model: string | undefined; effort: EffortBadgeLevel | undefined } | undefined;
  private emittedTemplate: string | undefined;
  /** Per-assistant-message streaming state — mirrors PiStreamAdapter so the card streams text/thinking. */
  private assistantSeq = 0;
  private currentMsgId = '';
  private streamingText = '';
  private streamingThinking = '';
  private thinkingStart: number | null = null;
  private thinkingDuration: number | undefined;
  /** Whether the current assistant message has reached the card, so a re-run must take it back. */
  private currentRendered = false;
  /** The tool calls of the latest assistant message, and every call pi reported a result for. */
  private batch: Array<{ id: string; name: string }> = [];
  private readonly answered = new Set<string>();
  /** The calls this session's turn-stopped entries name: its aborted run settled them before they ran. */
  private readonly stopped = new Set<string>();
  /** The calls whose card this bridge abandoned. */
  private readonly abandoned = new Set<string>();
  /** An error stop, decided at its `turn_end` by the wind-down record (`decideErrorStop`). */
  private undecidedError: {
    message: { errorMessage?: string; provider?: string; model?: string };
    calls: Array<{ id: string; name: string }>;
    skipped: Array<{ id: string; name: string }>;
    shownId: string | undefined;
  } | null = null;
  private branch: () => readonly SessionEntry[] = () => [];
  private session: AgentSession | undefined;
  private readonly failures = new NestedCallFailures({
    show: (message) => this.emit({ type: 'error', message, parentToolUseId: this.deps.parentToolUseId }),
    withdraw: (messageId) => this.emit({ type: 'assistantRetracted', messageId, parentToolUseId: this.deps.parentToolUseId }),
    retrying: (attempt, maxAttempts) => this.emit({ type: 'statusUpdate', status: 'retrying', attempt, maxAttempts, parentToolUseId: this.deps.parentToolUseId }),
    retryEnded: () => this.emit({ type: 'statusUpdate', status: 'ready', parentToolUseId: this.deps.parentToolUseId }),
  });
  /** This run's usage; the baseline is taken at attach, so a reopened session's earlier runs are excluded. */
  private runUsage?: () => AgentUsageTotals;
  private publishedUsage = emptyAgentUsage();
  private dollarBilled: boolean | undefined;
  private estimatedCharge: true | undefined;

  constructor(deps: SubagentStreamBridgeDeps) {
    this.deps = deps;
  }

  private emit(m: ExtensionToWebviewMessage): void {
    this.deps.postMessage(m);
  }

  /** Emit `subagentStart`, which registers the card's sdkAgentId; the model and template follow once the run starts. */
  start(): void {
    this.emit({
      type: 'subagentStart',
      agentId: this.deps.agentId,
      agentType: this.deps.agentType,
      toolUseId: this.deps.parentToolUseId,
      isBackground: this.deps.isBackground,
      ...(this.deps.description !== undefined ? { description: this.deps.description } : {}),
      ...(this.deps.resumedFrom !== undefined ? { resumedFrom: this.deps.resumedFrom } : {}),
    });
  }

  /** Emit `subagentModelUpdate` once per (model, effort) pair: the model at start, then its effort once the session exists. */
  emitModel(model: string | undefined, effort?: EffortBadgeLevel): void {
    if (!model && !effort) return;
    if (this.emittedModel && this.emittedModel.model === model && this.emittedModel.effort === effort) return;
    this.emittedModel = { model, effort };
    this.emit(this.modelMessage(this.emittedModel));
  }

  private modelMessage({ model, effort }: { model: string | undefined; effort: EffortBadgeLevel | undefined }): ExtensionToWebviewMessage {
    return { type: 'subagentModelUpdate', agentToolId: this.deps.parentToolUseId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }

  /** Emit `subagentTemplateUpdate` once for the agent's markdown template file path. */
  emitTemplate(templatePath: string): void {
    if (this.emittedTemplate !== undefined || !templatePath) return;
    this.emittedTemplate = templatePath;
    this.emit({ type: 'subagentTemplateUpdate', agentToolId: this.deps.parentToolUseId, templatePath });
  }

  /**
   * Subscribe to the nested session and stream per-tool events to the card. `dollarBilled` labels the
   * run's cost, with `estimatedCharge`; unset means unknown, and the card falls back to the panel's flag. `effort` is the
   * session's published effort, sent beside the model the card already shows. Returns unsubscribe.
   */
  attach(session: AgentSession, dollarBilled?: boolean, effort?: EffortBadgeLevel, estimatedCharge?: true): () => void {
    this.dollarBilled = dollarBilled;
    this.estimatedCharge = dollarBilled === undefined ? undefined : estimatedCharge;
    if (effort) this.emitModel(this.emittedModel?.model, effort);
    this.session = session;
    this.branch = () => session.sessionManager.getBranch();
    this.runUsage = runUsageMeter(session);
    const unsubscribe = session.subscribe((event: AgentSessionEvent) => this.handle(session, event));
    return () => {
      unsubscribe();
      // The bridge dies with its subagent, so its pending timers must die here or they fire into a dead card.
      this.outputCoalescer.dispose();
    };
  }

  private handle(session: AgentSession, event: AgentSessionEvent): void {
    const parentToolUseId = this.deps.parentToolUseId;
    this.failures.observe(event);
    switch (event.type) {
      case 'message_start':
        if (event.message.role === 'assistant') this.startAssistantMessage();
        break;
      case 'message_update':
        this.handleAssistantEvent(event.assistantMessageEvent);
        break;
      case 'message_end':
        if (event.message.role === 'toolResult') this.unstored.delete(event.message.toolCallId);
        if (event.message.role === 'assistant') {
          const messageId = this.assistantMessageId();
          const sealed = this.emitAssistantMessage(event.message.content);
          // pi ends the turn before it executes any tool a failed or aborted call named; a re-run takes the cards back with the message.
          const calls = event.message.content.flatMap((block) => (block.type === 'toolCall' ? [{ id: block.id, name: block.name }] : []));
          const skipped = skippedToolCalls(this.batch, (id) => this.answered.has(id));
          this.batch = calls;
          // pi reports a failed call only here, and decides whether to re-run it after this event.
          if (event.message.stopReason === 'error') {
            this.undecidedError = { message: event.message, calls, skipped, shownId: sealed || this.currentRendered ? messageId : undefined };
          } else if (event.message.stopReason === 'aborted') {
            for (const call of [...skipped, ...calls]) this.emitAbandoned(call, 'stopped');
          }
        }
        // A tool result carries usage too (GenerateImage's cost). pi persists the message after notifying listeners, so its stats include it only from the next microtask.
        if (usageOfEntry({ type: 'message', message: event.message })) queueMicrotask(() => this.emitUsage());
        break;
      // pi emits it after every error stop (`agent-loop.js:146-157`, `agent.js:380-382` in pi-agent-core 1.10.0).
      case 'turn_end':
        this.decideErrorStop();
        break;
      case 'compaction_end':
        this.emitUsage();
        break;
      // `registerAbortSettledCallRecord` appends it before listeners get the call's `tool_execution_end`.
      case 'entry_appended':
        for (const id of turnStoppedToolCallIds(event.entry)) this.stopped.add(id);
        break;
      case 'tool_execution_start': {
        // pi starts a call under an aborted run only to end it unexecuted (agent-loop.js:481-487), and an abandoned card stays abandoned.
        if (this.abandoned.has(event.toolCallId) || this.deps.runAborted(session)) break;
        this.toolStarts.set(event.toolCallId, Date.now());
        const input = normalizeToolInput(event.toolName, (event.args ?? {}) as Record<string, unknown>);
        this.running.set(event.toolCallId, { name: event.toolName, input });
        this.emit({ type: 'toolPending', toolUseId: event.toolCallId, toolName: mapPiToolName(event.toolName), input, parentToolUseId });
        break;
      }
      case 'tool_execution_update': {
        const toolName = mapPiToolName(event.toolName);
        if (!LIVE_OUTPUT_TOOLS.has(toolName)) {
          this.emit({ type: 'toolProgress', toolUseId: event.toolCallId, toolName, parentToolUseId, elapsedTimeSeconds: this.elapsed(event.toolCallId) });
          break;
        }
        // pi omits `truncation` entirely on an untruncated partial frame, so the boolean is derived, not read.
        const details = (event.partialResult as { details?: { truncation?: { truncated?: boolean } } } | undefined)?.details;
        const call = this.running.get(event.toolCallId);
        if (call) call.output = { text: partialResultText(event.partialResult), truncated: Boolean(details?.truncation?.truncated) };
        // Built at emit time so a frame held for the whole window reports the elapsed time the card is
        // showing, not the one it had when the frame was pushed.
        this.outputCoalescer.push(event.toolCallId, () => ({
          type: 'toolProgress',
          toolUseId: event.toolCallId,
          toolName,
          parentToolUseId,
          elapsedTimeSeconds: this.elapsed(event.toolCallId),
          output: partialResultText(event.partialResult),
          outputTruncated: Boolean(details?.truncation?.truncated),
        }));
        break;
      }
      case 'tool_execution_end': {
        // Cancel before anything else: a pending partial landing after toolCompleted would resurrect stale output.
        this.outputCoalescer.cancel(event.toolCallId);
        this.answered.add(event.toolCallId);
        // pi's measured `execute()` time, absent when the call never ran (blocked, denied, unknown tool).
        const duration = event.durationMs === undefined ? {} : { durationMs: event.durationMs };
        const toolName = mapPiToolName(event.toolName);
        this.toolStarts.delete(event.toolCallId);
        this.running.delete(event.toolCallId);
        const ended: ExtensionToWebviewMessage[] = [];
        if (this.stopped.has(event.toolCallId) && event.durationMs === undefined) {
          ended.push(this.abandonedMessage({ id: event.toolCallId, name: event.toolName }, 'stopped'));
        } else {
          const resultText = joinResultText(event.result);
          const details = (event.result as { details?: unknown } | undefined)?.details;
          const metadata = withGateDetails(this.session?.sessionId ?? '', event.toolCallId, details && typeof details === 'object' ? normalizeToolDetails(details as Record<string, unknown>) : undefined);
          // The details go first, so a card never shows its end status without them, as in the main chat's adapter.
          // A stopped call lands as completed, and its marker alone tells the card apart from a success.
          if (event.isError && metadata?.[CANCELLED_TOOL_DETAIL_KEY] !== true) {
            // An error result keeps the details a tool returned with it (a thrown error's are empty), and a reload shows them.
            if (metadata && Object.keys(metadata).length > 0) ended.push({ type: 'toolMetadata', toolUseId: event.toolCallId, metadata });
            ended.push({ type: 'toolFailed', toolUseId: event.toolCallId, toolName, error: resultText, parentToolUseId, ...duration });
          } else {
            const imageCount = resultImageCount(event.result);
            if (metadata) ended.push({ type: 'toolMetadata', toolUseId: event.toolCallId, metadata });
            ended.push({ type: 'toolCompleted', toolUseId: event.toolCallId, toolName, result: resultText, parentToolUseId, ...duration, ...(imageCount > 0 ? { imageCount } : {}) });
          }
        }
        // pi stores a parallel batch's results only once all of them ended, so a view joining before then is sent the end.
        this.unstored.set(event.toolCallId, ended);
        for (const message of ended) this.emit(message);
        break;
      }
      default:
        break;
    }
  }

  /**
   * Decide an error stop from the record a reload reads: `registerWindDownErrorRecord` names it at its `turn_end`
   * boundary when the run was aborted then, and pi commits that record before this `turn_end` (`agent-session.js:586`,
   * `:707-712` in pi-coding-agent 1.10.0). A named stop is the abort's wind-down, handled as an aborted stop.
   */
  private decideErrorStop(): void {
    const pending = this.undecidedError;
    if (!pending) return;
    this.undecidedError = null;
    if (windDownRecorded(this.branch(), pending.message)) {
      for (const call of [...pending.skipped, ...pending.calls]) this.emitAbandoned(call, 'stopped');
      return;
    }
    for (const call of pending.calls) this.emitAbandoned(call, 'failed');
    this.failures.hold(nestedCallFailure(pending.message), pending.shownId);
  }

  private emitAbandoned(call: { id: string; name: string }, reason: ToolAbandonReason): void {
    this.emit(this.abandonedMessage(call, reason));
  }

  private abandonedMessage(call: { id: string; name: string }, reason: ToolAbandonReason): ExtensionToWebviewMessage {
    this.abandoned.add(call.id);
    return { type: 'toolAbandoned', toolUseId: call.id, toolName: mapPiToolName(call.name), parentToolUseId: this.deps.parentToolUseId, reason };
  }

  /** Begin a new nested assistant message: assign its own webview id and reset streaming buffers. */
  private startAssistantMessage(): void {
    this.assistantSeq += 1;
    this.currentMsgId = `${this.deps.agentId}:a:${this.assistantSeq}`;
    this.streamingText = '';
    this.streamingThinking = '';
    this.thinkingStart = null;
    this.thinkingDuration = undefined;
    this.currentRendered = false;
  }

  private assistantMessageId(): string {
    return this.currentMsgId || `${this.deps.agentId}:a:${this.assistantSeq}`;
  }

  /** Stream text/thinking deltas into the card as `partial` messages (stamped with parentToolUseId). */
  private handleAssistantEvent(ame: AssistantMessageEvent): void {
    if (!this.currentMsgId) this.startAssistantMessage();
    switch (ame.type) {
      case 'text_delta':
        this.streamingText += ame.delta;
        this.emitPartial({ streamingText: this.streamingText, isThinking: false });
        break;
      case 'thinking_start':
        if (this.thinkingStart === null) this.thinkingStart = Date.now();
        break;
      case 'thinking_delta':
        if (this.thinkingStart === null) this.thinkingStart = Date.now();
        this.streamingThinking += ame.delta;
        this.emitPartial({ streamingThinking: this.streamingThinking, isThinking: true });
        break;
      case 'thinking_end': {
        const thinkingDuration = this.thinkingStart !== null ? Math.round((Date.now() - this.thinkingStart) / 1000) : undefined;
        this.thinkingDuration = thinkingDuration;
        this.emitPartial({ streamingThinking: this.streamingThinking, isThinking: false, ...(thinkingDuration !== undefined ? { thinkingDuration } : {}) });
        break;
      }
      default:
        break;
    }
  }

  private emitPartial(extra: { streamingText?: string; streamingThinking?: string; isThinking?: boolean; thinkingDuration?: number }): void {
    this.currentRendered = true;
    this.emit({
      type: 'partial',
      data: { type: 'partial', content: [], session_id: this.deps.getSessionId(), messageId: this.currentMsgId, ...extra },
      parentToolUseId: this.deps.parentToolUseId,
    });
  }

  /** Seal one completed nested assistant message into the card (clears the live streaming buffer). */
  private emitAssistantMessage(
    content: ReadonlyArray<{ type: string; text?: string; thinking?: string; thinkingSignature?: string; id?: string; name?: string; arguments?: Record<string, unknown> }> | undefined,
  ): boolean {
    if (!content) return false;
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
    if (blocks.length === 0) return false;
    this.emit({
      type: 'assistant',
      data: {
        type: 'assistant',
        message: { id: this.assistantMessageId(), role: 'assistant', content: blocks, model: '', stop_reason: null },
        session_id: this.deps.getSessionId(),
      },
      parentToolUseId: this.deps.parentToolUseId,
    });
    this.currentMsgId = '';
    return true;
  }

  /** Read the run's usage once more at its end, for spend that raised no event, such as a cache warm. */
  settleUsage(): void {
    this.emitUsage();
  }

  private billing(): Partial<CostBilling> {
    if (this.dollarBilled === undefined) return {};
    return this.estimatedCharge ? { dollarBilled: this.dollarBilled, estimatedCharge: true } : { dollarBilled: this.dollarBilled };
  }

  /** Publish this run's usage when it changed. A no-op before a session is attached. */
  private emitUsage(): void {
    if (!this.runUsage) return;
    const usage = this.runUsage();
    if (sameAgentUsage(usage, this.publishedUsage)) return;
    this.publishedUsage = usage;
    this.deps.onUsage(usage);
    this.emit({
      type: 'subagentUsageUpdate',
      agentToolId: this.deps.parentToolUseId,
      usage,
      ...this.billing(),
    });
  }

  /**
   * The run as a view that watched it holds it beyond its stored messages, modelled on `PiStreamAdapter.liveSnapshot`: the
   * model, effort and template the card was sent, which its file holds only once pi committed the task, the open message's
   * text, each running call with its latest output, the ended calls pi has not stored, and the usage the card was last sent.
   * Read in one synchronous step with the transcript, so every event after it is one the view has not seen.
   */
  liveSnapshot(): SubagentLiveSnapshot {
    const parentToolUseId = this.deps.parentToolUseId;
    const messages: ExtensionToWebviewMessage[] = [];
    if (this.emittedModel) messages.push(this.modelMessage(this.emittedModel));
    if (this.emittedTemplate !== undefined) messages.push({ type: 'subagentTemplateUpdate', agentToolId: parentToolUseId, templatePath: this.emittedTemplate });
    if (this.currentMsgId && (this.streamingText !== '' || this.streamingThinking !== '')) {
      messages.push({
        type: 'partial',
        data: {
          type: 'partial',
          content: [],
          session_id: this.deps.getSessionId(),
          messageId: this.currentMsgId,
          ...(this.streamingThinking !== '' ? { streamingThinking: this.streamingThinking } : {}),
          ...(this.streamingText !== '' ? { streamingText: this.streamingText } : {}),
          isThinking: this.thinkingStart !== null && this.thinkingDuration === undefined && this.streamingText === '',
          ...(this.thinkingDuration !== undefined ? { thinkingDuration: this.thinkingDuration } : {}),
        },
        parentToolUseId,
      });
    }
    for (const [toolUseId, call] of this.running) {
      const toolName = mapPiToolName(call.name);
      messages.push({ type: 'toolPending', toolUseId, toolName, input: call.input, parentToolUseId });
      const decided = withGateDetails(this.session?.sessionId ?? '', toolUseId, undefined);
      if (decided) messages.push({ type: 'toolMetadata', toolUseId, metadata: decided });
      if (call.output) messages.push({ type: 'toolProgress', toolUseId, toolName, parentToolUseId, elapsedTimeSeconds: this.elapsed(toolUseId), output: call.output.text, outputTruncated: call.output.truncated });
    }
    for (const ended of this.unstored.values()) messages.push(...ended);
    if (this.runUsage && !sameAgentUsage(this.publishedUsage, emptyAgentUsage())) {
      messages.push({ type: 'subagentUsageUpdate', agentToolId: parentToolUseId, usage: this.publishedUsage, ...this.billing() });
    }
    const liveToolCallIds = new Set([...this.running.keys(), ...this.unstored.keys(), ...this.batch.flatMap((call) => (this.answered.has(call.id) ? [] : [call.id]))]);
    const session = this.session;
    return {
      messages,
      liveToolCallIds,
      ...(session ? { transcript: this.transcript(session, liveToolCallIds) } : {}),
    };
  }

  /**
   * This run's card transcript from the entries pi stored, read as a reload reads the agent file (`parseAgentEntries`, the
   * segment of this run's invocation), so a compaction or a reopened file's earlier runs cannot change it.
   */
  private transcript(session: AgentSession, liveToolCallIds?: ReadonlySet<string>): HistoryAgentMessage[] {
    const file = parseAgentEntries(session.sessionManager.getSessionFile() ?? '', session.sessionManager.getBranch());
    const segment = file && segmentForInvocation(file, { toolCallId: this.deps.parentToolUseId, resume: this.deps.resumedFrom !== undefined });
    return file && segment ? piMessagesToHistoryAgentMessages(segment.messages, file.stoppedToolCallIds, file.windDownMessages, liveToolCallIds) : [];
  }

  /** Emit the final (sealing) message snapshot for the card. */
  emitMessages(session: AgentSession): void {
    this.emit({ type: 'subagentMessagesUpdate', agentToolId: this.deps.parentToolUseId, messages: this.transcript(session) });
  }

  /**
   * Resolve the card at completion: emit the final messages snapshot, then the
   * `toolCompleted{toolName:'Agent'}` / `toolFailed` that flips the card to completed/failed and sets its
   * result, then `subagentStop`. The completion is synthesized for BOTH foreground and background spawns
   * (see the file header) so the card never depends on the parent stream's `tool_execution_end{Agent}`.
   */
  finish(opts: {
    session?: AgentSession;
    responseText: string;
    resultJson: string;
    isError: boolean;
    durationMs: number;
  }): void {
    if (opts.session) this.emitMessages(opts.session);
    if (opts.isError) {
      this.emit({ type: 'toolFailed', toolUseId: this.deps.parentToolUseId, toolName: TOOL_AGENT, error: opts.responseText, durationMs: opts.durationMs });
    } else {
      this.emit({ type: 'toolCompleted', toolUseId: this.deps.parentToolUseId, toolName: TOOL_AGENT, result: opts.resultJson, durationMs: opts.durationMs });
    }
    this.emit({
      type: 'subagentStop',
      agentId: this.deps.agentId,
      toolUseId: this.deps.parentToolUseId,
      ...(opts.responseText ? { lastAssistantMessage: opts.responseText } : {}),
    });
  }

  private elapsed(toolCallId: string): number {
    const started = this.toolStarts.get(toolCallId);
    if (started === undefined) return 0;
    return Math.max(0, (Date.now() - started) / 1000);
  }
}
