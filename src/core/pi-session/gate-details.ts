import type { ExtensionAPI, MessageEndEventResult } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '@earendil-works/pi-ai';
import type { ControlFileBlock } from '../../shared/types/permissions';
import { CONTROL_FILE_BLOCK_DETAIL_KEY, HOOK_INPUT_DETAIL_KEY } from '../../shared/types/session';
import { knownSecrets } from '../forge/known-secrets';
import { log } from '../logger';
import { maskValue } from './known-secret-masking';

/** What the gate decided about one call that its card shows: a control-file block, the input a hook's rewrite ran. */
export type GateDetails = {
  [CONTROL_FILE_BLOCK_DETAIL_KEY]?: ControlFileBlock;
  [HOOK_INPUT_DETAIL_KEY]?: Record<string, unknown>;
};

// Only these records set the keys on a call's details: a tool's own are dropped wherever its details reach a card or the session file.
const GATE_DETAIL_KEYS: readonly string[] = Object.keys({ [CONTROL_FILE_BLOCK_DETAIL_KEY]: true, [HOOK_INPUT_DETAIL_KEY]: true } satisfies Record<keyof GateDetails, true>);

// Session id, then tool call id: a provider may reuse call ids across sessions. A record lives from the gate's decision to that
// call's toolResult message, or to its session's end for a call no message ends (one a tool runs through executeTool).
const records = new Map<string, Map<string, GateDetails>>();

/**
 * `details` as the card, the session file and memory get them: known secrets masked, as a tool result is (docs/invariants.md
 * "GitHub and GitLab accounts"). A record whose check fails keeps only that a hook rewrote the input, never what it wrote.
 */
function masked(details: GateDetails): GateDetails {
  try {
    return maskValue(details, (text) => knownSecrets().mask(text));
  } catch (err) {
    log('[known-secrets] masking a gate record failed, so its text was withheld: %s', err instanceof Error ? err.name : typeof err);
    return details[HOOK_INPUT_DETAIL_KEY] === undefined ? {} : { [HOOK_INPUT_DETAIL_KEY]: {} };
  }
}

function record(sessionId: string, toolCallId: string, details: GateDetails): GateDetails {
  const kept = masked(details);
  let session = records.get(sessionId);
  if (session === undefined) records.set(sessionId, (session = new Map()));
  session.set(toolCallId, { ...session.get(toolCallId), ...kept });
  return kept;
}

/** Call `toolCallId` of session `sessionId` was blocked on a credential, model or state file: by the gate, or by the computer a relayed call ran on. */
export function recordControlFileBlock(sessionId: string, toolCallId: string, block: ControlFileBlock): void {
  record(sessionId, toolCallId, { [CONTROL_FILE_BLOCK_DETAIL_KEY]: block });
}

/** The gate applied a PreToolUse hook's rewrite to call `toolCallId`, which runs with `input` (the card's shape); returns what its card shows. */
export function recordHookInput(sessionId: string, toolCallId: string, input: Record<string, unknown>): GateDetails {
  return record(sessionId, toolCallId, { [HOOK_INPUT_DETAIL_KEY]: input });
}

/** `details` without the keys only the gate's records set; the same object when it holds none. */
function withoutGateKeys(details: Record<string, unknown>): Record<string, unknown> {
  if (!GATE_DETAIL_KEYS.some((key) => Object.hasOwn(details, key))) return details;
  const own = { ...details };
  for (const key of GATE_DETAIL_KEYS) delete own[key];
  return own;
}

/** A call's metadata with what the gate recorded for it in place of any the tool set; `tool_execution_end` reaches the adapters before `message_end` persists it. */
export function withGateDetails(sessionId: string, toolCallId: string, metadata: Record<string, unknown> | undefined): (Record<string, unknown> & GateDetails) | undefined {
  const own = metadata === undefined ? undefined : withoutGateKeys(metadata);
  const details = records.get(sessionId)?.get(toolCallId);
  return details === undefined ? own : { ...own, ...details };
}

/** Drops every record of a session that ended: the main chat's at its session_shutdown, a nested one's at `disposeNestedSession`. */
export function clearGateDetails(sessionId: string): void {
  records.delete(sessionId);
}

/**
 * pi gives a gate-blocked result empty details and runs no tool_result for it (agent-loop.js:513-514), and a call that ran
 * carries its tool's own details, so message_end persists the records beside whatever else the result holds.
 */
export function registerGateDetails(pi: ExtensionAPI): void {
  pi.on('message_end', (event, ctx): MessageEndEventResult | undefined => {
    const message = event.message;
    if (message.role !== 'toolResult') return undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const session = records.get(sessionId);
    const details = session?.get(message.toolCallId);
    if (details !== undefined) {
      session!.delete(message.toolCallId);
      if (session!.size === 0) records.delete(sessionId);
    }
    const own: unknown = message.details;
    const carried = own !== null && typeof own === 'object' && !Array.isArray(own) ? (own as Record<string, unknown>) : undefined;
    const kept = carried === undefined ? undefined : withoutGateKeys(carried);
    if (details === undefined && kept === carried) return undefined;
    // The details are plain JSON, as everything on the wire is; their types lack the index signature JsonObject asks for.
    return { message: { ...message, details: { ...kept, ...details } as unknown as JsonObject } };
  });
}
