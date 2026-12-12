import type { McpTool, McpToolAnnotations } from './types';

/**
 * Arrays and objects each count one level; the `schemaTooDeep` text in the webview locales names this number, and it stays at
 * least 8 below the remote codec's depth so a relayed schema fits its clientMcp frame (relayed-mcp-frame.test.ts).
 */
export const MAX_INPUT_SCHEMA_DEPTH = 48;

/** Whether `value` nests arrays and objects deeper than `limit` levels; walks without recursion and stops once past it. */
function nestsDeeperThan(value: unknown, limit: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    const [node, depth] = entry;
    if (typeof node !== 'object' || node === null) continue;
    if (depth > limit) return true;
    for (const child of Array.isArray(node) ? node : Object.values(node)) stack.push([child, depth + 1]);
  }
  return false;
}

/**
 * A tool from a server's list or the metadata cache, either any JSON, kept as only the fields Damocles reads, none nested past
 * what its recursive walks take; a deeper input schema becomes an empty one marked `schemaTooDeep` (docs/invariants.md, MCP).
 */
export function boundedTool(tool: { name: string; title?: unknown; description?: unknown; inputSchema?: unknown; annotations?: unknown; schemaTooDeep?: unknown }): McpTool {
  const { name, title, description, inputSchema, annotations } = tool;
  const tooDeep = tool.schemaTooDeep === true || nestsDeeperThan(inputSchema, MAX_INPUT_SCHEMA_DEPTH);
  return {
    name,
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof description === 'string' ? { description } : {}),
    // annotations are a title and flags
    ...(typeof annotations === 'object' && annotations !== null && !nestsDeeperThan(annotations, 1) ? { annotations: annotations as McpToolAnnotations } : {}),
    ...(tooDeep ? { inputSchema: { type: 'object' }, schemaTooDeep: true as const } : inputSchema !== undefined ? { inputSchema } : {}),
  };
}
