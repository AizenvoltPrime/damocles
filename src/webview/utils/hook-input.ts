import { HOOK_INPUT_DETAIL_KEY, type ToolCall } from '@shared/types/session';

/** The input a PreToolUse hook rewrote the model's into, which the call runs with if it runs; undefined when no hook did. */
export function hookInputOf(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const input = metadata?.[HOOK_INPUT_DETAIL_KEY];
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
}

/** What a call did is read from the input it ran with, never from the model's own once a hook rewrote it. */
export function ranInput(toolCall: Pick<ToolCall, 'input' | 'metadata'>): Record<string, unknown> {
  return hookInputOf(toolCall.metadata) ?? toolCall.input;
}

/** The model's own input of a call a hook rewrote, which its card offers beside what ran; undefined when no hook did. */
export function modelInputOf(toolCall: Pick<ToolCall, 'input' | 'metadata'>): Record<string, unknown> | undefined {
  return hookInputOf(toolCall.metadata) === undefined ? undefined : toolCall.input;
}
