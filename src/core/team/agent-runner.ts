import * as crypto from 'crypto';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai';
import type { AgentFailure, AgentRunConfig, AgentResult, MemberTranscript, TeamDeliveredData, TeamMessage, UndeliveredMessage } from './types';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { ImageBlock } from '../../shared/types/content';
import type { ToolAbandonReason } from '../../shared/types/session';
import { LIVE_OUTPUT_TOOLS } from '../../shared/tool-names';
import { STEER_INSTRUCTION_PREFIX } from '../../shared/steer';
import { installTurnDecider, TEAM_TERMINAL_HOOK } from '../pi-session/finish-turn';
import { abortRunAtStart } from '../pi-session/abort-run-at-start';
import { noticeWindDown } from '../pi-session/wind-down-notice';
import { runLifecycleOf } from '../pi-session/run-lifecycle';
import type { PromptDisposition } from '../pi-session/prompt-entry';
import { promptRefusable, RunRefused } from '../pi-session/run-refusal';
import { runUsageMeter, sameAgentUsage } from '../pi-session/session-usage';
import { emptyAgentUsage, usageOfEntry } from '../../shared/usage-accounting';
import { partialResultText } from '../pi-session/known-secret-masking';
import { mapPiToolName, normalizeToolInput } from '../pi-session/tool-normalization';
import { extractImages } from '../pi-session/branch-text';
import { ToolOutputCoalescer } from '../pi-session/tool-output-coalescer';
import { NestedCallFailures, nestedCallError, nestedCallFailure, nestedRunError } from '../pi-session/nested-call-failures';
import { abandonReasonOf } from '../pi-session/abandoned-tool-calls';
import { turnStoppedToolCallIds, windDownRecorded, type TurnStoppedData } from '../pi-session/session-store/turn-stopped';
import { DAMOCLES_TEAM_DELIVERED_ENTRY, DAMOCLES_TURN_STOPPED_ENTRY } from '../pi-session/session-store/constants';
import { failureOutcomeText } from '../pi-session/subagents/status-note';
import { assistantContentBlocks, memberHistoryMessages, skippedCallIds, toolResultBlock, type PiAssistantBlock } from './content-blocks';
import { agentLaunchOf, parseAgentEntries } from '../pi-session/agent-records';
import { rejectionEndingRun, takeTerminatedCalls } from '../pi-session/terminated-calls';
import { withGateDetails } from '../pi-session/gate-details';

/** A delivery handed to pi: its text as pi matches it, and the images and delivery ids it carries. */
interface HandedMessage {
  text: string;
  images?: ImageBlock[];
  ids?: string[];
}

/** Messages queued for one run. `onArrival` is a no-op until the session is open to deliver them. */
interface RunInbox {
  pending: UndeliveredMessage[];
  /**
   * Every message handed to pi as a steer or a follow-up that pi may hold queued, in order, from the hand-off until it
   * starts, opens a run, or pi handles, refuses or rejects it. pi's own queues keep only the text, so this is where a
   * queued message's images survive a cancel.
   */
  steeredIntoPi: HandedMessage[];
  /** Every delivery handed to pi, prompted or steered, whose user entry pi has not committed yet, in order. */
  uncommitted: HandedMessage[];
  /** After a run pi ended on a rejected call: how many leading pending messages arrived before it, which wait until one arrives after it. */
  heldBehind: number | null;
  onArrival: () => void;
}

/** How a bus message reaches a member's run. */
export function busMessageDelivery(msg: TeamMessage): UndeliveredMessage {
  return { text: `[Message from ${msg.from}]: ${msg.content}`, echoed: false, ids: [msg.messageId] };
}

/** Removes and returns the first entry with `text`, the order pi delivers equal texts in. */
function spliceText(list: HandedMessage[], text: string): HandedMessage | undefined {
  const index = list.findIndex((m) => m.text === text);
  return index === -1 ? undefined : list.splice(index, 1)[0];
}

const handedOf = (m: UndeliveredMessage): HandedMessage =>
  ({ text: m.text, ...(m.images ? { images: m.images } : {}), ...(m.ids ? { ids: m.ids } : {}) });

/** A user message's text as pi matches it against its steering queue: text parts joined with no separator. */
function queueMatchText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  if (typeof content === 'string') return content;
  return content.map((part) => (part.type === 'text' ? part.text ?? '' : '')).join('');
}

/**
 * Pairs texts pi hands back from its queues with the images they were steered with. Duplicate texts pair
 * in order, the same order pi keeps them in.
 */
function withSteeredImages(texts: readonly string[], steered: RunInbox['steeredIntoPi']): UndeliveredMessage[] {
  const unclaimed = [...steered];
  return texts.map((text) => {
    const claimed = spliceText(unclaimed, text);
    return { text, echoed: true, ...(claimed?.images ? { images: claimed.images } : {}), ...(claimed?.ids ? { ids: claimed.ids } : {}) };
  });
}

/** The assistant message streaming now: its card id, and whether any of it reached the card. */
interface CurrentCall {
  id: string;
  rendered: boolean;
  /** The latest sealed assistant message, the ids of its calls pi reported a result for, and those an abort settled before they ran. */
  batch: { messageId: string; content: ReadonlyArray<PiAssistantBlock>; answered: Set<string>; unexecuted: Set<string> } | null;
  /** The calls this session's turn-stopped entries name. */
  stopped: Set<string>;
  /** An error stop, sealed at its `turn_end` once the wind-down record decides it. */
  undecidedError: AssistantMessage | null;
  /** The open message's text so far, while one streams. */
  streaming: { text: string; thinking: string; isThinkingPhase: boolean } | null;
  /** The calls pi started and has not ended, with a live-output call's latest output. */
  running: Map<string, { output: string; outputTruncated: boolean } | null>;
  /** The ended calls whose result pi has not stored yet, with the result their end sent. */
  unstored: Map<string, Extract<ExtensionToWebviewMessage, { type: 'teamAgentToolResult' }>>;
  /** The id each message this run sealed was sent under, keyed by the message object pi stores. */
  liveIds: WeakMap<object, string>;
}

/** What `handleSessionEvent` reports a member session's events to. */
interface SessionEventCallbacks {
  onToolUse: (name: string) => void;
  onAssistantText: (text: string) => void;
  /** Called on each assistant `message_end` and `compaction_end`: the points pi's session totals change. */
  onUsage: () => void;
  call: CurrentCall;
  /** The member session's id, which keys the gate's control-file blocks. */
  sessionId: string;
  /** The session's branch, whose turn-stopped record tells an abort's wind-down error from a failure (`windDownRecorded`). */
  branch: () => ReturnType<AgentSession['sessionManager']['getBranch']>;
  /** Whether the run pi is in now was aborted. */
  runAborted: () => boolean;
  /** Each model call's end: its message, if it failed, the card id of what it rendered, and whether it was an abort's wind-down. */
  onCallEnd: (failed: AssistantMessage | undefined, shownId: string | undefined, windDown: boolean) => void;
}

/** Tools whose whole point is that the agent stops here, so the engine ends the turn on their result. */
const TURN_ENDING_TOOLS = new Set(['team_standby', 'team_report_complete']);

/**
 * Pi-native team agent runner (US-024b). Each team agent is a nested `createSubagentSession` driven
 * here. The SDK `query()`/`inputStream()`/keep-alive-timer engine is gone: the runner subscribes to the
 * MessageBus and, on a delivered message, calls `session.prompt(msg, { streamingBehavior: 'steer' })`
 * if the session is streaming, else `session.prompt(msg)` — pi's native steering queue. There are NO
 * keep-alive timers or periodic status pings; a pi idle session waits at zero cost. When a turn ends and
 * `keepAlive()` is false (the agent has nothing left to wait for, e.g. the team synthesized), the loop
 * exits and the session ends. Abort (the team or specialist controller) breaks the wait and ends.
 *
 * Webview streaming is emitted from the session subscription, while the member's messages persist in
 * its own pi session file. The runner returns an `AgentResult` with the final usage totals.
 */
export class AgentRunner {
  async startAgent(config: AgentRunConfig): Promise<AgentResult> {
    const empty = (status: 'cancelled' | 'failed', finalResponse: string | null, failure?: AgentFailure): AgentResult => ({
      agentId: config.agentId,
      status,
      ...(failure ? { failure } : {}),
      finalResponse,
      toolCallCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
    });

    if (config.abortSignal.aborted) return empty('cancelled', null);

    // Subscribed before the session opens, so a message sent while it opens is queued, not lost.
    const inbox: RunInbox = {
      pending: [...(config.redeliver ?? [])],
      steeredIntoPi: [],
      uncommitted: [],
      heldBehind: config.initial.kind === 'park' && config.initial.heldBehind ? config.initial.heldBehind : null,
      onArrival: () => undefined,
    };
    const accept = (message: UndeliveredMessage): void => {
      inbox.pending.push(message);
      inbox.onArrival();
    };
    const unsubscribeBus = config.messageBus.subscribe((msg) => {
      if (msg.from === config.name) return;
      if (msg.to !== config.name && msg.to !== null) return;
      if (config.shouldDeliverMessage && !config.shouldDeliverMessage({ from: msg.from, to: msg.to, ...(msg.kind ? { kind: msg.kind } : {}) })) return;
      accept(busMessageDelivery(msg));
    });
    // A user note reaches the run here rather than through the bus, so no delivery filter, no self-name
    // filter and no post-teardown subscription can drop it without the caller finding out.
    const unbindNote = config.bindNoteDelivery((text, images) => {
      if (config.abortSignal.aborted) return false;
      const withImages = images?.length ? { images } : {};
      this.emitUserMessage(config, text, images);
      accept({ text, echoed: true, ...withImages, ids: [crypto.randomUUID()] });
      return true;
    });
    let opened: AgentSession | null = null;
    /**
     * pi's queues hold text the runner already flushed and echoed, queued before the pending list. A delivery pi
     * has not committed and does not queue is in transit and still owed; it stays in `uncommitted`, so a commit
     * after the stop is still recorded and a resume drops it.
     */
    const undeliveredWith = (queued: readonly string[]): UndeliveredMessage[] => {
      const inTransit = [...inbox.uncommitted];
      for (const text of queued) spliceText(inTransit, text);
      const held = inbox.heldBehind ?? 0;
      return [
        ...inTransit.map((m) => ({ ...m, echoed: true })),
        ...withSteeredImages(queued, inbox.steeredIntoPi),
        ...inbox.pending.map(({ held: _held, ...m }, i): UndeliveredMessage => (i < held ? { ...m, held: true } : m)),
      ];
    };
    const take = (): UndeliveredMessage[] => {
      // Taken, not read: an aborted tool call lets pi deliver its queue on the way out, and the caller then owns these.
      const queued = opened?.clearQueue();
      const taken = undeliveredWith(queued ? [...queued.steering, ...queued.followUp] : []);
      inbox.steeredIntoPi.length = 0;
      return taken;
    };
    const peek = (): UndeliveredMessage[] =>
      undeliveredWith(opened ? [...opened.getSteeringMessages(), ...opened.getFollowUpMessages()] : []);
    const unbindTakeUndelivered = config.bindTakeUndelivered(take, peek);
    const release = (): void => {
      unsubscribeBus();
      unbindNote();
      unbindTakeUndelivered();
    };

    let session: AgentSession;
    try {
      session = await config.createSession();
    } catch (err) {
      // A stop that ends the wait for the member's file is a stop before the session opened.
      if (config.abortSignal.aborted && err === config.abortSignal.reason) {
        release();
        return empty('cancelled', null);
      }
      // Read before its hooks go, as a failed run's queue is, so a failure checkpoint keeps what it was to deliver.
      const undelivered = peek();
      release();
      const errMsg = err instanceof Error ? err.message : String(err);
      config.messageBus.broadcast('system', `Agent "${config.name}" failed to start: ${errMsg}`);
      return { ...empty('failed', `Failed to start: ${errMsg}`, { kind: 'start', message: errMsg }), undelivered };
    }
    // The signal can already be aborted by the time createSession resolves — check up-front before wiring.
    if (config.abortSignal.aborted) {
      release();
      config.forgetSession(session);
      return empty('cancelled', null);
    }
    opened = session;

    // A terminal tool only takes effect if the turn ends, and the model keeps working after calling one
    // unless the engine ends the turn.
    installTurnDecider(session.agent, TEAM_TERMINAL_HOOK, (turn) => {
      // Reads the agent's own queue, not `session.pendingMessageCount`: that counts a mirror which
      // `sendCustomMessage` bypasses, so a queued follow-up reads as zero there. Ending on a stale count
      // costs an extra continuation request, since pi continues on `hasQueuedMessages()` regardless.
      if (session.agent.peekQueuedMessages().length > 0) return undefined;
      // Keyed on the result, not the call: both tools throw for a lead and for a non-running specialist,
      // and the agent needs that same turn to react to the error.
      const terminalCallIds = new Set(
        turn.message.content.flatMap((b) => (b.type === 'toolCall' && TURN_ENDING_TOOLS.has(b.name) ? [b.id] : [])),
      );
      const parked = turn.toolResults.some((r) => terminalCallIds.has(r.toolCallId) && !r.isError);
      return parked ? { action: 'end' } : undefined;
    });

    return this.runAgent(config, session, inbox, release, peek);
  }

  private async runAgent(
    config: AgentRunConfig,
    session: AgentSession,
    inbox: RunInbox,
    release: () => void,
    peek: () => UndeliveredMessage[],
  ): Promise<AgentResult> {
    let toolCallCount = 0;
    let finalResponse: string | null = null;
    let status: 'completed' | 'failed' | 'cancelled' = 'completed';
    /** The error the latest model call ended on; a call pi retries is answered by a later one, which clears it. */
    let callError: string | undefined;
    let failure: AgentFailure | null = null;
    let undelivered: UndeliveredMessage[] | undefined;
    const call: CurrentCall = { id: '', rendered: false, batch: null, stopped: new Set(), undecidedError: null, streaming: null, running: new Map(), unstored: new Map(), liveIds: new WeakMap() };
    const failures = new NestedCallFailures({
      show: (message) => config.onMessage({ type: 'error', message, parentToolUseId: config.agentId }),
      withdraw: (messageId) => config.onMessage({ type: 'assistantRetracted', messageId, parentToolUseId: config.agentId }),
      retrying: (attempt, maxAttempts) => config.onMessage({ type: 'statusUpdate', status: 'retrying', attempt, maxAttempts, parentToolUseId: config.agentId }),
      retryEnded: () => config.onMessage({ type: 'statusUpdate', status: 'ready', parentToolUseId: config.agentId }),
    });
    // pi retries a failed call inside `prompt()`, so once it resolves the latest call's error is final.
    const endedOnFailure = (): boolean => {
      if (callError === undefined || config.abortSignal.aborted) return false;
      failure = { kind: 'model', message: callError };
      return true;
    };
    // A reopened session's stats include the spend of its earlier runs, which were already counted.
    const runUsage = runUsageMeter(session);
    let usage = emptyAgentUsage();
    let lastRolledCost = 0;
    const publishUsage = (): void => {
      const next = runUsage();
      if (sameAgentUsage(next, usage)) return;
      usage = next;
      config.onUsageUpdate?.({
        inputTokens: usage.totalInputTokens,
        outputTokens: usage.totalOutputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        costUsd: usage.costUsd,
      });
      const delta = usage.costUsd - lastRolledCost;
      if (delta > 0) {
        lastRolledCost = usage.costUsd;
        config.onCost?.(delta);
      }
    };

    /**
     * Messages waiting to be delivered, each as its own prompt. `echoed` records whether the overlay has
     * already seen one: a user note is echoed the moment it is accepted (that echo is what the delivery
     * caller is told about), a bus message is echoed when it is handed to pi.
     */
    const pendingMessages = inbox.pending;
    /** Wakes the idle-wait when a message arrives or the agent must terminate (abort). */
    let waitResolve: ((reason: 'message' | 'abort') => void) | null = null;

    const wake = (reason: 'message' | 'abort'): void => {
      if (waitResolve) {
        const r = waitResolve;
        waitResolve = null;
        r(reason);
      }
    };

    // Per-run so a torn-down agent's pending frames can never fire into the next run's cards.
    const outputCoalescer = new ToolOutputCoalescer<ExtensionToWebviewMessage>((msg) => config.onMessage(msg));

    /** pi opened the opening prompt's run, whose first user message is that prompt (`agent-session.js:1612-1616`, `:1785` in pi 1.10.0). */
    let openingRunStarted = false;
    /** pi queued the opening prompt into a run already open, which commits it as a user message of that text. */
    let openingQueued: string | null = null;
    const run = runLifecycleOf(session);

    const unsubscribeSession = session.subscribe((event: AgentSessionEvent) => {
      // Messages queued before the run was streaming (redelivered, sent while the session opened or
      // while pi prepared the prompt) join the run here instead of waiting for it to end.
      if (event.type === 'agent_start') inbox.onArrival();
      // pi drops a started message from its steering queue by the same first-equal-text rule (agent-session.js, `_handleAgentEvent`).
      if (event.type === 'message_start' && event.message.role === 'user') {
        const text = queueMatchText(event.message.content);
        if (text) spliceText(inbox.steeredIntoPi, text);
      }
      if (event.type === 'message_end' && event.message.role === 'user') {
        // A stop before pi commits the opening prompt leaves it in no transcript, so the card shows only what pi committed.
        if (openingRunStarted) {
          openingRunStarted = false;
          this.emitUserMessage(config, queueMatchText(event.message.content));
        } else if (openingQueued !== null && queueMatchText(event.message.content) === openingQueued) {
          openingQueued = null;
          this.emitUserMessage(config, queueMatchText(event.message.content));
        }
        const ids = spliceText(inbox.uncommitted, queueMatchText(event.message.content))?.ids;
        // pi appends the user message synchronously once listeners return, so the record lands right after it.
        if (ids?.length) queueMicrotask(() => this.recordDelivered(config, session, ids));
      }
      failures.observe(event);
      this.handleSessionEvent(event, config, outputCoalescer, {
        onToolUse: (name) => {
          toolCallCount++;
          config.onToolCall?.(name, toolCallCount);
        },
        onAssistantText: (text) => { finalResponse = text; },
        onUsage: publishUsage,
        call,
        sessionId: session.sessionId,
        branch: () => session.sessionManager.getBranch(),
        runAborted: () => run.runAborted,
        onCallEnd: (failed, shownId, windDown) => {
          callError = failed && nestedCallError(failed);
          if (failed && !windDown) failures.hold(nestedCallFailure(failed), shownId);
        },
      });
      // Team tools change review state, summaries and cursors inside a call, so each of these may change the checkpoint.
      if (event.type === 'tool_execution_end' || event.type === 'turn_end' || event.type === 'agent_end') config.onStateBoundary?.();
    });
    // A member session opens with its launch entry, which numbers the attempt its file is listed under.
    const launch = agentLaunchOf(session.sessionManager.getBranch());
    const unbindTranscript = launch?.kind === 'team-member'
      ? config.bindTranscript?.({ attempt: launch.attempt, read: () => memberTranscript(session, call, launch.attempt) })
      : undefined;
    const windDown = noticeWindDown(run, config.abortSignal, config.onWindDown);

    let released = false;
    /**
     * pi opens a prompt's run only after its input handlers return (`agent-session.js:1795` in pi 1.10.0), which neither
     * `abort()` (`:2133-2143`) nor the runner letting go of the session waits for, so the prompt refuses that run then.
     */
    const lateRun = (disposition: PromptDisposition): boolean => disposition === 'started' && (released || config.abortSignal.aborted);

    /** Every prompt handed to pi until it settles; `held` until pi queues it, handles it or opens its run with it. */
    const promptsInFlight = new Set<{ settled: Promise<void>; held: boolean }>();
    /** `settled` rejects only with what `onFailure` rethrows, and only `untilIdle` may await it. */
    const handOff = (send: (preflightResult: (disposition: PromptDisposition) => void) => Promise<void>, onFailure: (err: unknown) => void): void => {
      const handed = { settled: Promise.resolve(), held: true };
      handed.settled = send(() => {
        handed.held = false;
      }).catch(onFailure);
      const forget = (): void => { promptsInFlight.delete(handed); };
      handed.settled.then(forget, forget);
      promptsInFlight.add(handed);
    };
    /** A loop prompt's failure ends the run, unless the runner already let go of the prompt. */
    const failLoop = (err: unknown): void => {
      if (!(released || config.abortSignal.aborted)) throw err;
      console.error(`[AgentRunner] A prompt to "${config.name}" failed after the runner let go of it:`, err);
    };
    const steer = (message: UndeliveredMessage): void => {
      handOff((preflightResult) => promptQueued(message, preflightResult, 'steer'), (err) => {
        console.error(`[AgentRunner] Steering a message to "${config.name}" failed:`, err);
      });
    };

    inbox.onArrival = () => {
      // Mid-stream, each message joins pi's steering queue in delivery order; otherwise wake the
      // idle-wait to re-prompt. A retry's backoff runs inside the run (`agent-session.js:3278` in pi 1.10.0),
      // so a message arriving then steers.
      // A stopped run would commit a steer as delivered with no answer, so after a stop nothing more is handed to pi.
      if (config.abortSignal.aborted) return;
      if (run.streaming) {
        for (let next = takeNext(); next !== undefined; next = takeNext()) steer(next);
      } else {
        wake('message');
      }
    };

    let markAborted!: () => void;
    const aborted = new Promise<void>((resolve) => { markAborted = resolve; });
    // A run no prompt of the runner opens, a user's pi extension's, is stopped at its start even after the session is let go of.
    const onAbort = (): void => { markAborted(); wake('abort'); void abortRunAtStart(session).catch(() => {}); };
    config.abortSignal.addEventListener('abort', onAbort, { once: true });

    /**
     * Every prompt of queued content goes through here. `expandPromptTemplates: false` is the
     * leading-slash guard: a user note is the one queued string that reaches pi without the
     * `[Message from X]:` prefix, and pi would otherwise dispatch a note beginning with `/` as an
     * extension command and return without ever prompting the agent.
     */
    const promptQueued = (
      message: UndeliveredMessage,
      preflightResult: (disposition: PromptDisposition) => void,
      streamingBehavior: 'steer' | 'followUp',
    ): Promise<void> => {
      const handed = handedOf(message);
      inbox.uncommitted.push(handed);
      // Listed from the hand-off: pi's run can take it in the microtask between pi's push and its `queued` report
      // (`agent-session.js:1831-1837` in pi-coding-agent 1.10.0), and its start takes it off by text.
      inbox.steeredIntoPi.push(handed);
      const unlist = (list: HandedMessage[]): boolean => {
        const index = list.indexOf(handed);
        if (index !== -1) list.splice(index, 1);
        return index !== -1;
      };
      // Still uncommitted: pi refused it before committing anything, so it goes back first in line, already echoed.
      const giveBack = (): void => {
        unlist(inbox.steeredIntoPi);
        if (unlist(inbox.uncommitted)) pendingMessages.unshift({ ...message, echoed: true });
      };
      return promptRefusable(session, message.text, {
        streamingBehavior,
        ...(message.images?.length ? { images: extractImages(message.images) } : {}),
        expandPromptTemplates: false,
        preflightResult: (disposition) => {
          preflightResult(disposition);
          // Only a queued message waits in pi's queue: a started one opens the run, and an input handler consumed a handled one.
          if (disposition !== 'queued') unlist(inbox.steeredIntoPi);
          if (lateRun(disposition)) {
            giveBack();
            throw new RunRefused();
          }
          if (disposition === 'handled') unlist(inbox.uncommitted);
        },
      }).then(() => undefined, (err: unknown) => {
        giveBack();
        throw err;
      });
    };

    /**
     * Removes the next message to deliver, steers first, echoing it if the overlay has not seen it.
     * Never merge messages: a steer's authority covers its whole user message, so peer text must not share one.
     */
    const takeNext = (): UndeliveredMessage | undefined => {
      const index = Math.max(0, pendingMessages.findIndex((m) => m.text.startsWith(STEER_INSTRUCTION_PREFIX)));
      const [next] = pendingMessages.splice(index, 1);
      if (!next) return undefined;
      if (!next.echoed) this.emitUserMessage(config, next.text, next.images);
      return next;
    };

    /**
     * pi awaits a prompt's input handlers before it reads the busy flag (`agent-session.js:1795`, `:1768` in pi 1.10.0), so a
     * steer that reads it after its settling run cleared it (`:757`) starts a run of its own, which its prompt awaits and
     * which outlives the prompt the loop awaited. The loop decides only once every prompt settled and pi is idle, whoever
     * opened the run. A stop lets go of a prompt pi still holds, whose run it refuses (`lateRun`), and of a run pi still
     * prepares, stopped at its start (`onAbort`), and waits for a run pi opened, which it aborts.
     */
    const untilIdle = async (): Promise<void> => {
      for (;;) {
        const stopped = config.abortSignal.aborted;
        const owed = [...promptsInFlight].filter((p) => !(stopped && p.held)).map((p) => p.settled);
        if (owed.length > 0) {
          await (stopped ? Promise.all(owed) : Promise.race([Promise.all(owed), aborted]));
          continue;
        }
        const open = stopped ? (run.phase === 'start' ? null : run.untilRunEnds()) : run.untilIdle(config.abortSignal);
        if (!open) return;
        await open;
      }
    };
    /**
     * Reports a run pi ended after a rejected call; the record is read and cleared either way. Synchronous, run right after
     * `await untilIdle()`, so the loop takes no extra hop in which an arrival's wake-up could be missed.
     */
    const reportRejection = (): void => {
      const rejected = rejectionEndingRun(session.messages, takeTerminatedCalls(session.sessionId));
      if (!rejected || config.abortSignal.aborted) return;
      inbox.heldBehind = pendingMessages.length;
      config.onRunRejected?.(rejected);
    };
    /** A message arrived after the rejection, which wakes the member as a parked run's message does. */
    const wokenAfterRejection = (): boolean => inbox.heldBehind !== null && pendingMessages.length > inbox.heldBehind;
    /** A prompt made while another run is open joins that run (`agent-session.js:1768-1770` in pi-coding-agent 1.10.0), so the loop prompts only once pi is idle; false once stopped. */
    const idleForPrompt = async (): Promise<boolean> => {
      await run.untilIdle(config.abortSignal);
      return !config.abortSignal.aborted;
    };

    try {
      // A parked run starts where a turn-end leaves one: waiting, with no prompt and no `running` status.
      let parked = config.initial.kind === 'park';
      if (config.initial.kind === 'prompt' && (await idleForPrompt())) {
        this.emitRunning(config);
        const opening = config.initial.text;
        // A run another prompt opens while pi's input handlers hold this one takes it as a follow-up instead of refusing it.
        handOff((preflightResult) => promptRefusable(session, opening, {
          streamingBehavior: 'followUp',
          preflightResult: (disposition) => {
            preflightResult(disposition);
            // A held opening task never reaches the file, so the member restarts from it.
            if (lateRun(disposition)) throw new RunRefused();
            if (disposition === 'started') openingRunStarted = true;
            if (disposition === 'queued') openingQueued = opening;
          },
        }).then(() => undefined), failLoop);
        await untilIdle();
        reportRejection();
      }

      // Event-driven wait/re-prompt loop — no timers. After each turn: re-prompt with the next pending
      // message; else, if the agent must keep waiting, idle until a message arrives or it must abort.
      while (!config.abortSignal.aborted && !endedOnFailure()) {
        if (!parked) {
          if (!(await idleForPrompt())) break;
          // Reclaims a steer pi accepted after its settling run last checked its queue, which that run left
          // undelivered (`agent-session.js:1564`, `:1673-1675` in pi-coding-agent 1.10.0). It is already echoed, hence `echoed: true`.
          if (session.pendingMessageCount > 0) {
            const queued = session.clearQueue();
            const texts = [...queued.steering, ...queued.followUp];
            for (const text of texts) spliceText(inbox.uncommitted, text);
            pendingMessages.push(...withSteeredImages(texts, inbox.steeredIntoPi));
            if (inbox.heldBehind !== null) inbox.heldBehind += texts.length;
          }
          inbox.steeredIntoPi.length = 0;
          // One message opens the run; the rest of the queue joins it as steers on its `agent_start`.
          const next = inbox.heldBehind === null ? takeNext() : undefined;
          if (next !== undefined) {
            handOff((preflightResult) => promptQueued(next, preflightResult, 'followUp'), failLoop);
            await untilIdle();
            reportRejection();
            continue;
          }
          if (!wokenAfterRejection()) {
            if (!config.keepAlive?.()) {
              config.onReconcileBeforeEnd?.();   // may arm a grace hold
              if (!config.keepAlive?.()) break;  // still nothing to wait for → genuinely done
            }
            config.onTurnEnd?.();
            // The turn-end hooks park the member after pi's last event, so no event boundary covers them.
            config.onStateBoundary?.();
          }
        }
        // A parked run's first message goes through the wake below, so onKeepAliveResume sees it.
        parked = false;
        // Something queued before the wait is armed would never resolve it, so it skips the wait.
        if (pendingMessages.length <= (inbox.heldBehind ?? 0)) {
          const reason = await new Promise<'message' | 'abort'>((resolve) => { waitResolve = resolve; });
          if (reason === 'abort' || config.abortSignal.aborted) break;
        }
        inbox.heldBehind = null;
        // Re-check keepAlive after the wake: a message may have arrived together with a state change
        // (e.g. revision delivered) — but if keepAlive flipped false meanwhile, end rather than re-prompt.
        if (!config.keepAlive?.() && pendingMessages.length === 0) break;
        config.onKeepAliveResume?.();
        config.onStateBoundary?.();
        if (!(await idleForPrompt())) break;
        const woken = takeNext();
        if (woken !== undefined) {
          handOff((preflightResult) => promptQueued(woken, preflightResult, 'followUp'), failLoop);
          await untilIdle();
          reportRejection();
        }
      }
      // The session is let go of only once no run is open in it, whoever opened that run.
      await untilIdle();
      if (config.abortSignal.aborted) status = 'cancelled';
    } catch (err) {
      if (config.abortSignal.aborted) status = 'cancelled';
      else failure = { kind: 'run', message: nestedRunError(session, err) };
    } finally {
      released = true;
      waitResolve = null;
      // A failed run's queue is read before its hooks go, so a failure checkpoint keeps it.
      if (failure !== null && !config.abortSignal.aborted) undelivered = peek();
      release();
      unsubscribeSession();
      unbindTranscript?.();
      windDown.end();
      outputCoalescer.dispose();
      config.abortSignal.removeEventListener('abort', onAbort);
      try {
        // A cut batch the turn decider ended has no aborted call after it to re-seal it (`endCall`).
        const skipped = status === 'cancelled' && call.batch ? this.resealSkipped(call.batch, config) : [];
        if (skipped.length > 0) {
          const record: TurnStoppedData = { toolCallIds: skipped, entryIds: [] };
          session.sessionManager.appendCustomEntry(DAMOCLES_TURN_STOPPED_ENTRY, record);
        }
      } finally {
        config.forgetSession(session);
      }
    }
    // Settle: picks up spend that raised no event, such as a cache warm between turns.
    publishUsage();
    if (failure !== null) {
      status = 'failed';
      config.messageBus.broadcast('system', `Agent "${config.name}" failed: ${failure.message}`);
    }

    // The reported summary is the agent's own sign-off, so it outranks trailing assistant text, which
    // the turn-ending hook means the agent no longer produces. A stopped run's trailing text is narration
    // of a step it never finished, so without a report it has no outcome.
    const reportedSummary = config.getReportedSummary?.() ?? null;
    if (reportedSummary !== null) {
      finalResponse = reportedSummary;
    } else if (status === 'cancelled') {
      finalResponse = null;
    } else if (finalResponse === null) {
      const last = session.getLastAssistantText();
      if (last) finalResponse = last;
    }

    if (failure !== null) {
      return { agentId: config.agentId, status, finalResponse: failureOutcomeText(failure.message, finalResponse), failure, ...(undelivered ? { undelivered } : {}), toolCallCount, ...usage };
    }
    return { agentId: config.agentId, status, finalResponse, toolCallCount, ...usage };
  }

  /** Map one pi session event to the existing `team*` webview messages (no contract change). */
  private handleSessionEvent(
    event: AgentSessionEvent,
    config: AgentRunConfig,
    outputCoalescer: ToolOutputCoalescer<ExtensionToWebviewMessage>,
    cb: SessionEventCallbacks,
  ): void {
    switch (event.type) {
      case 'message_start':
        if (event.message.role === 'assistant') {
          cb.call.id = crypto.randomUUID();
          cb.call.rendered = false;
          cb.call.streaming = null;
        }
        break;
      case 'message_update':
        if (this.handleAssistantDelta(event.assistantMessageEvent, config)) {
          cb.call.rendered = true;
          const ame = event.assistantMessageEvent;
          const streaming = (cb.call.streaming ??= { text: '', thinking: '', isThinkingPhase: false });
          if (ame.type === 'text_delta') streaming.text += ame.delta;
          if (ame.type === 'thinking_delta') streaming.thinking += ame.delta;
          streaming.isThinkingPhase = ame.type === 'thinking_delta';
        }
        break;
      case 'message_end':
        if (event.message.role === 'toolResult') cb.call.unstored.delete(event.message.toolCallId);
        if (event.message.role === 'assistant') {
          cb.call.streaming = null;
          // pi reports a failed call only here; whether it was an abort's wind-down is known at its turn_end.
          if (event.message.stopReason === 'error') cb.call.undecidedError = event.message;
          else this.endCall(event.message, config, cb, false);
        }
        // A tool result carries usage too (GenerateImage's cost). pi persists the message after notifying listeners, so its stats include it only from the next microtask.
        if (usageOfEntry({ type: 'message', message: event.message })) queueMicrotask(cb.onUsage);
        break;
      // pi emits it after every error stop (`agent-loop.js:146-157`, `agent.js:380-382` in pi-agent-core 1.10.0), once it
      // committed the record `registerWindDownErrorRecord` returns at that boundary (`agent-session.js:586`, `:707-712` in pi-coding-agent 1.10.0).
      case 'turn_end': {
        const failed = cb.call.undecidedError;
        if (!failed) break;
        cb.call.undecidedError = null;
        this.endCall(failed, config, cb, windDownRecorded(cb.branch(), failed));
        break;
      }
      case 'compaction_end':
        cb.onUsage();
        break;
      // `registerAbortSettledCallRecord` appends it before listeners get the call's `tool_execution_end`.
      case 'entry_appended':
        for (const id of turnStoppedToolCallIds(event.entry)) cb.call.stopped.add(id);
        break;
      // A call counts when pi starts it: a blocked call is started, a call of a failed, aborted or cut-short batch is not, and
      // pi starts a call under an aborted run only to end it unexecuted (agent-loop.js:481-487 in pi-agent-core 1.10.0).
      case 'tool_execution_start': {
        if (cb.runAborted()) break;
        const toolName = mapPiToolName(event.toolName);
        cb.onToolUse(toolName);
        cb.call.running.set(event.toolCallId, null);
        // normalizeToolInput switches on the raw pi name.
        const toolInput = normalizeToolInput(event.toolName, (event.args ?? {}) as Record<string, unknown>);
        config.onMessage({ type: 'teamAgentToolCall', teamId: config.teamId, agentId: config.agentId, toolName, toolInput });
        break;
      }
      case 'tool_execution_update': {
        // The team path has no elapsed-time progress message, so a non-live tool emits nothing at all.
        if (!LIVE_OUTPUT_TOOLS.has(mapPiToolName(event.toolName))) break;
        if (cb.call.running.has(event.toolCallId)) {
          const truncation = (event.partialResult as { details?: { truncation?: { truncated?: boolean } } } | undefined)?.details?.truncation;
          cb.call.running.set(event.toolCallId, { output: partialResultText(event.partialResult), outputTruncated: Boolean(truncation?.truncated) });
        }
        // A thunk, so a frame the coalescer holds is rendered from the newest partial rather than the
        // one that happened to open the window.
        outputCoalescer.push(event.toolCallId, () => {
          // pi omits `truncation` entirely on an untruncated partial frame, so the boolean is derived, not read.
          const details = (event.partialResult as { details?: { truncation?: { truncated?: boolean } } } | undefined)?.details;
          return {
            type: 'teamAgentToolProgress',
            teamId: config.teamId,
            agentId: config.agentId,
            toolUseId: event.toolCallId,
            output: partialResultText(event.partialResult),
            outputTruncated: Boolean(details?.truncation?.truncated),
          };
        });
        break;
      }
      case 'tool_execution_end': {
        // Cancel before anything else: a pending partial landing after the result would resurrect stale output.
        outputCoalescer.cancel(event.toolCallId);
        cb.call.running.delete(event.toolCallId);
        cb.call.batch?.answered.add(event.toolCallId);
        if (cb.call.stopped.has(event.toolCallId) && event.durationMs === undefined && cb.call.batch) {
          cb.call.batch.unexecuted.add(event.toolCallId);
          this.resealStopped(cb.call.batch, cb.call.batch.unexecuted, config);
          break;
        }
        // The team path has no `toolMetadata` message, so the result's details ride on this one or reach the card never.
        const block = toolResultBlock(event.toolCallId, event.result, event.isError === true);
        // tool_execution_end comes before the message_end that persists the gate's records, so the live card takes them from the record
        const metadata = withGateDetails(cb.sessionId, event.toolCallId, block.metadata);
        const result: Extract<ExtensionToWebviewMessage, { type: 'teamAgentToolResult' }> = {
          type: 'teamAgentToolResult', teamId: config.teamId,
          agentId: config.agentId,
          toolUseId: event.toolCallId,
          result: block.content,
          isError: block.is_error === true,
          ...(block.imageCount !== undefined ? { imageCount: block.imageCount } : {}),
          ...(metadata ? { metadata } : {}),
        };
        // pi stores a parallel batch's results only once all of them ended, so a transcript read before then is sent this end.
        cb.call.unstored.set(event.toolCallId, result);
        config.onMessage(result);
        break;
      }
      default:
        break;
    }
  }

  /**
   * Seal one model call's message and report its end. pi ends its turn before running any tool a failed or aborted call
   * named; `windDown` marks an error stop the turn-stopped record names, handled as an aborted stop.
   */
  private endCall(
    message: AssistantMessage,
    config: AgentRunConfig,
    cb: SessionEventCallbacks,
    windDown: boolean,
  ): void {
    const messageId = cb.call.id || crypto.randomUUID();
    cb.call.id = '';
    const failed = message.stopReason === 'error';
    const abandoned = windDown ? 'stopped' : abandonReasonOf(message.stopReason);
    if (abandoned === 'stopped' && cb.call.batch) this.resealSkipped(cb.call.batch, config);
    const sealed = this.emitAssistant(message.content, config, cb, messageId, failed, abandoned);
    if (sealed) cb.call.liveIds.set(message, messageId);
    cb.call.batch = sealed ? { messageId, content: message.content, answered: new Set(), unexecuted: new Set() } : null;
    cb.onCallEnd(failed ? message : undefined, sealed || cb.call.rendered ? messageId : undefined, windDown);
  }

  /** Stream text/thinking deltas into the agent card via the existing `teamAgentStreamDelta` message. */
  private handleAssistantDelta(
    ame: AssistantMessageEvent,
    config: AgentRunConfig,
  ): boolean {
    if (ame.type === 'text_delta') {
      config.onMessage({ type: 'teamAgentStreamDelta', teamId: config.teamId, agentId: config.agentId, deltaType: 'text', text: ame.delta });
      return true;
    }
    if (ame.type === 'thinking_delta') {
      config.onMessage({ type: 'teamAgentStreamDelta', teamId: config.teamId, agentId: config.agentId, deltaType: 'thinking', text: ame.delta });
      return true;
    }
    return false;
  }

  /**
   * Seal one completed assistant message: emit `teamAgentAssistant`. A failed call's text is not the agent's
   * response; the tool calls of a failed or aborted call never ran, so they show on the card marked not executed.
   */
  private emitAssistant(
    content: ReadonlyArray<PiAssistantBlock> | undefined,
    config: AgentRunConfig,
    cb: { onAssistantText: (text: string) => void },
    messageId: string,
    failed: boolean,
    abandoned: ToolAbandonReason | undefined,
  ): boolean {
    if (!content) return false;

    const blocks = assistantContentBlocks(content, abandoned);
    for (const b of failed ? [] : blocks) {
      if (b.type === 'text') cb.onAssistantText(b.text);
    }
    if (blocks.length === 0) return false;

    config.onMessage({
      type: 'teamAgentAssistant', teamId: config.teamId, agentId: config.agentId,
      messageId,
      content: blocks,
      timestamp: Date.now(),
    });
    return true;
  }

  /** Re-seal a batch an abort cut short, once its skipped calls are known, and return their ids. */
  private resealSkipped(batch: NonNullable<CurrentCall['batch']>, config: AgentRunConfig): string[] {
    const skipped = skippedCallIds(batch.content, (toolCallId) => batch.answered.has(toolCallId));
    if (skipped.size === 0) return [];
    this.resealStopped(batch, new Set([...skipped, ...batch.unexecuted]), config);
    return [...skipped];
  }

  /**
   * Re-send a sealed message under its id with the calls an abort cut short `stopped`: the blocks
   * `memberHistoryMessages` builds for it, so the store's merge matches the live copy.
   */
  private resealStopped(batch: NonNullable<CurrentCall['batch']>, stopped: ReadonlySet<string>, config: AgentRunConfig): void {
    config.onMessage({
      type: 'teamAgentAssistant', teamId: config.teamId, agentId: config.agentId,
      messageId: batch.messageId,
      content: assistantContentBlocks(batch.content, undefined, stopped),
      timestamp: Date.now(),
    });
  }

  /** An unrecorded delivery is only redelivered by a resume, so a failed append is logged, not thrown into pi's event path. */
  private recordDelivered(config: AgentRunConfig, session: AgentSession, ids: string[]): void {
    const record: TeamDeliveredData = { ids };
    try {
      session.sessionManager.appendCustomEntry(DAMOCLES_TEAM_DELIVERED_ENTRY, record);
    } catch (err) {
      console.error(`[AgentRunner] Recording the delivery of ${ids.join(', ')} to "${config.name}" failed:`, err);
    }
  }

  private emitUserMessage(config: AgentRunConfig, content: string, images?: ImageBlock[]): void {
    config.onMessage({
      type: 'teamAgentUserMessage', teamId: config.teamId, agentId: config.agentId, content,
      ...(images?.length ? { images } : {}),
      timestamp: Date.now(),
    });
  }

  // The team runner emits the settled status, with the attempt's stopwatch.
  private emitRunning(config: AgentRunConfig): void {
    config.onMessage({ type: 'teamAgentStatusUpdate', teamId: config.teamId, agentId: config.agentId, status: 'running' });
  }
}

/** A running member's transcript from the session's in-memory entries, read in one synchronous step (`MemberTranscript`). */
function memberTranscript(session: AgentSession, call: CurrentCall, attempt: number): MemberTranscript {
  // Agent sessions never branch, so the branch is the file's entries in order.
  const file = parseAgentEntries(session.sessionManager.getSessionFile() ?? '', session.sessionManager.getBranch());
  const batch = call.batch;
  const owned = batch ? batch.content.flatMap((b) => (b.type === 'toolCall' && b.id && !batch.answered.has(b.id) && !batch.unexecuted.has(b.id) ? [b.id] : [])) : [];
  const live = new Set([...call.running.keys(), ...owned, ...call.unstored.keys()]);
  const ids = new Map([...(file?.entryIds ?? [])].map(([message, id]) => [message, call.liveIds.get(message) ?? `${attempt}:${id}`]));
  const messages = file ? file.segments.flatMap((segment) => memberHistoryMessages(segment.messages, ids, file.stoppedToolCallIds, file.windDownMessages, live)) : [];
  const streaming = call.streaming && (call.streaming.text !== '' || call.streaming.thinking !== '') ? { ...call.streaming } : undefined;
  return {
    messages,
    ...(streaming ? { streaming } : {}),
    outputs: [...call.running].flatMap(([toolUseId, frame]) => (frame ? [{ toolUseId, ...frame }] : [])),
    decided: [...call.running.keys()].flatMap((toolUseId) => {
      const metadata = withGateDetails(session.sessionId, toolUseId, undefined);
      return metadata ? [{ toolUseId, metadata }] : [];
    }),
    results: [...call.unstored.values()],
  };
}
