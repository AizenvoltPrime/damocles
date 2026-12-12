import type { ToolAbandonReason } from '../../shared/types/session';

/**
 * Why the tool calls of a model call that ended on `stopReason` never ran, or undefined when pi runs them.
 * pi's agent loop returns before executing any tool an errored or aborted message named (`agent-loop.js:148`).
 */
export function abandonReasonOf(stopReason: unknown): ToolAbandonReason | undefined {
  if (stopReason === 'error') return 'failed';
  if (stopReason === 'aborted') return 'stopped';
  return undefined;
}

/**
 * The calls of the assistant message before an aborted one (or an abort's wind-down error, `windDownRecorded`)
 * that pi skipped, which are `stopped`, in a file pi 1.5.2 wrote: it cut a batch after the call it was running, whose result it
 * recorded, and started none after it, so a message none of whose calls has a result is not a batch an abort cut. pi 1.10.0
 * answers every call it skips (`agent-loop.js:481-487`), which the turn-stopped record names instead.
 */
export function skippedToolCalls<T extends { id: string }>(calls: readonly T[], hasResult: (toolCallId: string) => boolean): T[] {
  if (!calls.some((call) => hasResult(call.id))) return [];
  return calls.filter((call) => !hasResult(call.id));
}
