import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { CANCELLED_TOOL_DETAIL_KEY } from '../../shared/types/session';
import { DAMOCLES_TURN_STOPPED_ENTRY } from './session-store/constants';
import type { TurnStoppedData } from './session-store/turn-stopped';
import { isWindDownError } from './nested-call-failures';

/**
 * Mark an error result that ended while its run was aborted, on the `details` pi persists, so every
 * transcript shows the call stopped rather than failed. pi runs `tool_result` only for a call it executed
 * (`agent-loop.js:598-639` in pi-agent-core 1.10.0), never for one its gate or an abort settled before
 * `execute`, and `ctx.signal` is the run's own signal (`agent-session.js:2979`).
 */
export function registerStoppedToolResultMarker(pi: ExtensionAPI): void {
  pi.on('tool_result', (event, ctx) => {
    if (!event.isError || ctx.signal?.aborted !== true) return undefined;
    const details: unknown = event.details;
    const carried = details !== null && typeof details === 'object' && !Array.isArray(details) ? details : {};
    return { details: { ...carried, [CANCELLED_TOOL_DETAIL_KEY]: true } };
  });
}

/**
 * Record, as a turn-stopped entry, each call an aborted run settled before `execute` (no `durationMs`,
 * `agent-loop.js:506-510`, `:481-487`, `:435-438`). Nested sessions only: a main chat records these through its
 * panel (`PiSession.persistAbortSettledCall`), since the folder extension is process-global. pi appends it, and emits its `entry_appended`, before listeners get this `tool_execution_end`
 * (`agent-session.js:828-829`, `:2940-2945` in pi-coding-agent 1.10.0), so a live transcript reads the same entry a reload does.
 */
export function registerAbortSettledCallRecord(pi: ExtensionAPI): void {
  pi.on('tool_execution_end', (event, ctx) => {
    if (event.durationMs !== undefined || ctx.signal?.aborted !== true) return;
    const record: TurnStoppedData = { toolCallIds: [event.toolCallId], entryIds: [] };
    pi.appendEntry(DAMOCLES_TURN_STOPPED_ENTRY, record);
  });
}

/**
 * Record, as a turn-stopped entry, an error stop whose `turn_end` arrives while its run's signal is aborted: the abort's
 * wind-down, whatever aborted the run. pi-ai reports a request setup that rejects under that signal as an aborted stop
 * (`lazy.js:57-65` in pi-ai 1.10.0), so this names only a provider that reports the abort as an error. pi dispatches
 * `turn_end` once it persisted the message (`agent-session.js:831-843` in pi-coding-agent 1.10.0,
 * `:578-580`), so the entry id is known, and commits the draft with its `entry_appended` before listeners get that
 * `turn_end` (`:586`, `:707-712`). Every transcript, live and reloaded, decides the stop from this entry alone
 * (`windDownRecorded`, `stoppedOnBranch`), so they cannot disagree.
 */
export function registerWindDownErrorRecord(pi: ExtensionAPI): void {
  pi.on('turn_end', (event, ctx) => {
    const message = event.message;
    if (message.role !== 'assistant' || !isWindDownError(message.stopReason, ctx.signal)) return undefined;
    const record: TurnStoppedData = { toolCallIds: [], entryIds: [event.messageEntryId] };
    // Spread: pi replaces the draft list with what this returns, so a bare list drops earlier handlers' drafts.
    return { entries: [...event.entries, { type: 'custom', customType: DAMOCLES_TURN_STOPPED_ENTRY, data: record }] };
  });
}
