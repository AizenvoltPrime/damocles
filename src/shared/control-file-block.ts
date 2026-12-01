import type { ControlFileBlock } from './types/permissions';
import { parseLocalizedText } from './localized-text';

export const CONTROL_FILE_BLOCK_KINDS: readonly ControlFileBlock['kind'][] = ['credential', 'model', 'state', 'authority'];

const KINDS: ReadonlySet<string> = new Set(CONTROL_FILE_BLOCK_KINDS);

/** A control-file block as another process or a stored result holds it; undefined unless its kind and reason are the gate's. */
export function parseControlFileBlock(raw: unknown): ControlFileBlock | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { kind, reason } = raw as Record<string, unknown>;
  if (typeof kind !== 'string' || !KINDS.has(kind)) return undefined;
  const text = parseLocalizedText(reason, Number.POSITIVE_INFINITY);
  return text === undefined ? undefined : { kind: kind as ControlFileBlock['kind'], reason: text };
}
