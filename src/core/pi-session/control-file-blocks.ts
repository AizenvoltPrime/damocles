import type { ExtensionAPI, MessageEndEventResult } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '@earendil-works/pi-ai';
import type { ControlFileBlock } from '../../shared/types/permissions';
import { CONTROL_FILE_BLOCK_DETAIL_KEY } from '../../shared/types/session';

// Session id, then tool call id: a provider may reuse call ids across sessions. A record lives from the gate's block to that
// call's toolResult message, or to its session's end for a call no message ends (one a tool runs through executeTool).
const blocks = new Map<string, Map<string, ControlFileBlock>>();

/** The gate blocked call `toolCallId` of session `sessionId` on a credential, model or state file. */
export function recordControlFileBlock(sessionId: string, toolCallId: string, block: ControlFileBlock): void {
  let session = blocks.get(sessionId);
  if (session === undefined) blocks.set(sessionId, (session = new Map()));
  session.set(toolCallId, block);
}

/** The block recorded for a call, which the stream adapters put on the call's metadata at its end. */
export function controlFileBlockOf(sessionId: string, toolCallId: string): ControlFileBlock | undefined {
  return blocks.get(sessionId)?.get(toolCallId);
}

/** A call's end metadata with its recorded block added; `tool_execution_end` reaches the adapters before `message_end` persists it. */
export function withControlFileBlock(sessionId: string, toolCallId: string, metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const block = controlFileBlockOf(sessionId, toolCallId);
  return block === undefined ? metadata : { ...metadata, [CONTROL_FILE_BLOCK_DETAIL_KEY]: block };
}

/** Drops every record of a session that ended: the main chat's at its session_shutdown, a nested one's at `disposeNestedSession`. */
export function clearControlFileBlocks(sessionId: string): void {
  blocks.delete(sessionId);
}

/** pi gives a gate-blocked result empty details and runs no tool_result for it (agent-loop.js:513-514), so message_end persists the block. */
export function registerControlFileBlockDetails(pi: ExtensionAPI): void {
  pi.on('message_end', (event, ctx): MessageEndEventResult | undefined => {
    const message = event.message;
    if (message.role !== 'toolResult') return undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const session = blocks.get(sessionId);
    const block = session?.get(message.toolCallId);
    if (block === undefined) return undefined;
    session!.delete(message.toolCallId);
    if (session!.size === 0) blocks.delete(sessionId);
    const details: unknown = message.details;
    const carried = details !== null && typeof details === 'object' && !Array.isArray(details) ? details : {};
    // A ControlFileBlock is plain JSON, as everything on the wire is; its interfaces lack the index signature JsonObject asks for.
    return { message: { ...message, details: { ...carried, [CONTROL_FILE_BLOCK_DETAIL_KEY]: block as unknown as JsonObject } } };
  });
}
