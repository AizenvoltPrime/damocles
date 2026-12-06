// The tool calls whose rich artifact card this page has shown. Module state, never a store: it only decides the entrance.
const shown = new Set<string>();

/** True the first time this page shows the card of `toolUseId`. */
export function firstShowing(toolUseId: string): boolean {
  if (shown.has(toolUseId)) return false;
  shown.add(toolUseId);
  return true;
}
