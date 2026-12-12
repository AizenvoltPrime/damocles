import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { failureText, modelFailureText } from './provider-account';
import type { LocalizedText } from '../../shared/localized-text';

/** A failed call's own error text, '' when pi recorded none: `failureText` and `modelFailureText` word that case. */
export function failedCallError(errorMessage: unknown): string {
  return typeof errorMessage === 'string' ? errorMessage : '';
}

type FailedCall = { errorMessage?: unknown; provider?: unknown; model?: unknown } | Readonly<Record<string, unknown>>;

/** A subagent's or team agent's failed call as its transcript shows it, live and reloaded, which has no account card (`failureText`). */
export function nestedCallFailure(message: FailedCall): LocalizedText {
  return failureText(typeof message.provider === 'string' ? message.provider : undefined, typeof message.model === 'string' ? message.model : undefined, failedCallError(message.errorMessage));
}

/** A subagent's or team agent's failed call as the model its outcome reaches reads it. */
export function nestedCallError(message: FailedCall): string {
  return modelFailureText(typeof message.provider === 'string' ? message.provider : undefined, typeof message.model === 'string' ? message.model : undefined, failedCallError(message.errorMessage));
}

/** A subagent's or team agent's run that threw, such as a prompt pi refused, as the model its outcome reaches reads it. */
export function nestedRunError(session: Pick<AgentSession, 'model'> | undefined, err: unknown): string {
  return modelFailureText(session?.model?.provider, session?.model?.id, err instanceof Error ? err.message : String(err));
}

/**
 * An error stop that ended while its run's signal was aborted: the abort's wind-down, which every transcript treats as
 * an aborted stop, with no error card. `runSignal` is the extension context's signal at the stop's `turn_end`, the
 * run's own (`agent.js:217-219` in pi-agent-core 1.10.0). Only `registerWindDownErrorRecord` reads it; transcripts read
 * the record it writes, so live and reload decide from one observation.
 */
export function isWindDownError(stopReason: unknown, runSignal: AbortSignal | undefined): boolean {
  return stopReason === 'error' && runSignal?.aborted === true;
}

/** Where a nested agent's transcript receives the decisions of `NestedCallFailures`. */
export interface NestedFailureSink {
  /** A failed model call pi will not re-run. */
  show: (message: LocalizedText) => void;
  /** pi re-runs the failed call, so what the transcript rendered for it under `shownId` goes. */
  withdraw: (shownId: string) => void;
  retrying: (attempt: number, maxAttempts: number) => void;
  retryEnded: () => void;
}

/**
 * The failed-call rule of a subagent or team agent transcript (see "Engine and message contract" in
 * `docs/invariants.md`). A call's error shows only while pi keeps the call in model context: a call pi
 * re-runs, by auto-retry or overflow recovery, is withdrawn with what it rendered whatever the recovery's
 * outcome, because pi omits it from context and a reload (`parseAgentEntries`) drops it.
 */
export class NestedCallFailures {
  private pending: { message: LocalizedText; shownId: string | undefined } | null = null;
  private waitingOnRetry = false;
  private readonly sink: NestedFailureSink;

  constructor(sink: NestedFailureSink) {
    this.sink = sink;
  }

  /** Every session event, before the caller renders it. */
  observe(event: AgentSessionEvent): void {
    switch (event.type) {
      case 'message_start':
        this.show();
        // pi sends nothing when a retry backoff ends, so the retried call's start ends the wait.
        if (event.message.role === 'assistant') this.endRetryWait();
        break;
      case 'agent_end':
        if (event.willRetry) this.withdraw();
        break;
      case 'auto_retry_start':
        this.waitingOnRetry = true;
        this.sink.retrying(event.attempt, event.maxAttempts);
        break;
      case 'auto_retry_end':
        this.endRetryWait();
        break;
      case 'compaction_start':
        if (event.reason === 'overflow') this.withdraw();
        else this.show();
        break;
      case 'compaction_end':
      case 'agent_settled':
        this.show();
        break;
      default:
        break;
    }
  }

  /** A call that ended on an error stop, rendered under `shownId`, or undefined when it rendered nothing. */
  hold(message: LocalizedText, shownId: string | undefined): void {
    this.pending = { message, shownId };
  }

  private show(): void {
    const failure = this.pending;
    if (!failure) return;
    this.pending = null;
    this.sink.show(failure.message);
  }

  private withdraw(): void {
    const shownId = this.pending?.shownId;
    this.pending = null;
    if (shownId) this.sink.withdraw(shownId);
  }

  private endRetryWait(): void {
    if (!this.waitingOnRetry) return;
    this.waitingOnRetry = false;
    this.sink.retryEnded();
  }
}
