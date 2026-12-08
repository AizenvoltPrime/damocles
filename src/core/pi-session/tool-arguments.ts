import type { ToolArgumentsProblem } from '@earendil-works/pi-ai';
import { loadPiAi } from './pi-loader';

/** What pi reads of a tool to check a call's arguments (`prepareToolCall` in pi-agent-core's agent-loop.js). */
export interface ToolArgumentsSpec {
  readonly name: string;
  readonly parameters: object;
  readonly prepareArguments?: (args: unknown) => unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `args` as pi makes them before the tool runs: the tool's compatibility shim, then its schema check with pi's coercion
 * (`validateToolArguments`); or why they do not fit, each problem pi found once (a shim's refusal is one `root` problem).
 * Any other failure throws.
 */
export async function piCheckedArguments(tool: ToolArgumentsSpec, args: Record<string, unknown>): Promise<{ readonly input: Record<string, unknown> } | { readonly problems: readonly ToolArgumentsProblem[] }> {
  const piAi = await loadPiAi();
  if (!piAi) throw new Error('pi-ai could not be loaded, so a tool input cannot be checked');
  let prepared: unknown;
  try {
    prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
  } catch (err) {
    return { problems: [{ path: 'root', message: err instanceof Error ? err.message : String(err) }] };
  }
  try {
    const checked: unknown = piAi.validateToolArguments({ name: tool.name, description: '', parameters: tool.parameters }, { type: 'toolCall', id: '', name: tool.name, arguments: prepared as never });
    return isRecord(checked) ? { input: checked } : { problems: [{ path: 'root', message: 'expected object' }] };
  } catch (err) {
    if (err instanceof piAi.ToolArgumentsError) return { problems: err.errors };
    throw err;
  }
}

/** The problems as one line, each as `path: message`, a `root` problem as its message alone. */
export function argumentProblemsText(problems: readonly ToolArgumentsProblem[]): string {
  return problems.map((problem) => (problem.path === 'root' ? problem.message : `${problem.path}: ${problem.message}`)).join('; ');
}
