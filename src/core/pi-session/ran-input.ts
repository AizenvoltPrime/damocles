import { HOOK_INPUT_DETAIL_KEY } from '../../shared/types/session';
import { normalizeToolInput } from './tool-normalization';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The input a call ran with, in the card's shape (`normalizeToolInput`): the gate's record of a PreToolUse hook's rewrite, else
 * the model's arguments, as the webview's `ranInput` reads it. `details` are the result's as the gate left them
 * (`gate-details.ts`), where only the gate sets the record; never read a file a tool's own details name.
 */
export function ranInputOf(toolName: string, args: Record<string, unknown> | undefined, details: unknown): Record<string, unknown> | undefined {
  const recorded = isRecord(details) ? details[HOOK_INPUT_DETAIL_KEY] : undefined;
  if (isRecord(recorded)) return recorded;
  return args === undefined ? undefined : normalizeToolInput(toolName, args);
}
