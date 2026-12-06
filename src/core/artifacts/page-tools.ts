// A page's read-only tool calls (docs/artifacts.md "Live data"): a GitHub or GitLab read or a read-only MCP tool, checked against
// its own schema and the settings rules as the gate reads them, behind the user's access answer, run through the chat's own
// forge port or MCP client. No PreToolUse hook runs: hooks belong to agent turns.
import { jsonDepthWithin, MAX_ARTIFACT_TOOL_INPUT_BYTES, MAX_STATE_DEPTH, utf8Bytes } from '../../shared/artifact-page-api';
import type { LocalizedText } from '../../shared/localized-text';
import { FORGE_READ_TOOLS, FORGE_WRITE_TOOLS } from '../../shared/tool-names';
import { isArtifactToolName, MAX_ARTIFACT_TOOL_RESULT_BYTES, type ArtifactToolAnswer, type ArtifactToolAsk } from '../../shared/types/artifacts';
import { boundedVisible } from '../../shared/visible-text';
import { knownSecrets } from '../forge/known-secrets';
import { l, verbatim } from '../l10n';
import { log } from '../logger';
import { transformMcpContent } from '../pi-session/mcp/content';
import { loadMcpClient } from '../pi-session/mcp/mcp-client-loader';
import type { McpToolSource } from '../pi-session/mcp/tool-source';
import type { PageToolCall } from '../pi-session/permission-gate';
import { loadPiAi } from '../pi-session/pi-loader';
import type { ForgeToolsPort } from '../pi-session/tools/forge-tools';
import { FORGE_TOOL_SPECS } from '../pi-session/tools/forge-tool-specs';
import { cutUtf8 } from './page-actions';

export interface PageToolDeps {
  /** Whether the chat's agent may use the tool now: its group's switch, the disabled list, an MCP tool's exposure. */
  readonly eligible: (name: string) => boolean;
  readonly designChat: () => boolean;
  /** The chat's GitHub and GitLab port; absent: none run. */
  readonly forge: ForgeToolsPort | undefined;
  /** The chat's MCP tools, routed to the manager that serves each; null before the chat has a folder. */
  readonly mcp: McpToolSource | null;
  /** Why a tool whose user-scope service this core cannot reach is refused (`userScopeRefusal`). */
  readonly unreachable: (name: string) => LocalizedText | undefined;
  /** The settings rules on the call (`pageToolVerdict`). */
  readonly verdict: (call: PageToolCall) => Promise<{ readonly kind: 'refused'; readonly reason: LocalizedText } | { readonly kind: 'ask' } | { readonly kind: 'grant' }>;
  /** True when meta.json grants the access (never under `everyCall`), else the user's answer; rejects once `signal` aborted. */
  readonly access: (ask: ArtifactToolAsk, signal: AbortSignal) => Promise<boolean>;
}

export interface PageToolRequest {
  readonly artifactId: string;
  /** Names the call to the forge port, as an agent's tool call id does. */
  readonly callId: string;
  /** A GitHub or GitLab read's name, or an MCP tool's pi name. */
  readonly name: string;
  /** The input's JSON text. */
  readonly input: string;
}

type PageTool =
  | { readonly kind: 'forge'; readonly name: string; readonly parameters: unknown }
  | { readonly kind: 'mcp'; readonly name: string; readonly server: string; readonly tool: string; readonly serverId: string; readonly inputSchema: unknown };

const refused = (reason: LocalizedText): ArtifactToolAnswer => ({ refused: reason });
const shown = (name: string): string => boundedVisible(name, 128);

/** The tool a page names, when it is one a page may use: a GitHub or GitLab read, or an MCP tool its client reports read-only. */
function qualified(deps: PageToolDeps, name: string): PageTool | { readonly refused: LocalizedText } {
  if (FORGE_WRITE_TOOLS.has(name)) return { refused: l('{0} changes GitHub or GitLab, so a page cannot use it. The page can send a request to the chat instead.', name) };
  if (FORGE_READ_TOOLS.has(name)) {
    if (deps.designChat()) return { refused: l('A design chat cannot use the GitHub and GitLab tools.') };
    const spec = FORGE_TOOL_SPECS.find((candidate) => candidate.name === name);
    if (!deps.forge || !spec || !deps.eligible(name)) return { refused: l('The GitHub and GitLab tools are off or not available in this chat.') };
    return { kind: 'forge', name, parameters: spec.parameters };
  }
  const descriptor = name.startsWith('mcp__') ? deps.mcp?.getToolDescriptor(name) : undefined;
  if (name.startsWith('mcp__') && (!descriptor || !deps.eligible(name))) return { refused: l('This chat has no MCP tool {0}.', shown(name)) };
  if (!descriptor) return { refused: l('A page can use only GitHub and GitLab reads and read-only MCP tools, and {0} is neither.', shown(name)) };
  if (!descriptor.readOnly) {
    return { refused: l('The MCP tool {0} ({1}) is not marked read-only, so a page cannot use it. The page can send a request to the chat instead.', shown(descriptor.rawToolName), shown(descriptor.serverName)) };
  }
  // the access prompt and meta.json name the tool and server, so each must be one a grant may hold
  if (!isArtifactToolName(descriptor.rawToolName) || !isArtifactToolName(descriptor.serverName)) {
    return { refused: l('The MCP tool {0} ({1}) has a name a page cannot be granted.', shown(descriptor.rawToolName), shown(descriptor.serverName)) };
  }
  return { kind: 'mcp', name, server: descriptor.serverName, tool: descriptor.rawToolName, serverId: descriptor.serverId, inputSchema: descriptor.inputSchema };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const normalizedSchemas = new WeakMap<object, object>();

/** The input pi's own argument check makes of `input` against the tool's schema (coerced as for the agent), or why it does not fit. */
async function checkedInput(tool: PageTool, input: Record<string, unknown>): Promise<{ readonly input: Record<string, unknown> } | { readonly error: string }> {
  const piAi = await loadPiAi();
  if (!piAi) throw new Error('pi-ai could not be loaded, so a tool input cannot be checked');
  let parameters = tool.kind === 'forge' ? tool.parameters : undefined;
  if (tool.kind === 'mcp') {
    const client = await loadMcpClient();
    if (!client) throw new Error('The MCP client could not be loaded, so a tool input cannot be checked');
    const raw = isRecord(tool.inputSchema) ? tool.inputSchema : {};
    // one normalized object per server schema, so pi's validator, cached by schema object, compiles it once
    parameters = normalizedSchemas.get(raw) ?? client.mcp.normalizeMcpInputSchema(raw);
    normalizedSchemas.set(raw, parameters as object);
  }
  try {
    const checked: unknown = piAi.validateToolArguments({ name: tool.name, description: '', parameters: parameters as object }, { type: 'toolCall', id: 'page', name: tool.name, arguments: input as never });
    return isRecord(checked) ? { input: checked } : { error: 'the input is not an object' };
  } catch (err) {
    // pi's message ends with the arguments as received, which the page already has
    const message = err instanceof Error ? err.message : String(err);
    return { error: message.split('\n\nReceived arguments:')[0]! };
  }
}

/** An MCP result as a page gets it: its blocks as the agent reads them in text, images dropped. */
function mcpText(content: Parameters<typeof transformMcpContent>[0]): string {
  return transformMcpContent(content.filter((block) => block.type !== 'image')).flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

/**
 * A page's tool call: the tool must qualify and its user-scope service be reachable, its input fit its schema, then a forge read's
 * target resolves and the settings rules decide (a deny refuses, an ask asks on every call and stores no grant), then the grant
 * or the user's answer, then the tool runs with its own timeout and its text comes back within MAX_ARTIFACT_TOOL_RESULT_BYTES.
 * Rejects once `signal` aborted.
 */
export async function pageToolCall(deps: PageToolDeps, request: PageToolRequest, signal: AbortSignal): Promise<ArtifactToolAnswer> {
  if (utf8Bytes(request.input) > MAX_ARTIFACT_TOOL_INPUT_BYTES) throw new Error(`A tool input is at most ${MAX_ARTIFACT_TOOL_INPUT_BYTES} bytes`);
  const tool = qualified(deps, request.name);
  if ('refused' in tool) return refused(tool.refused);
  const unreachable = deps.unreachable(tool.name);
  if (unreachable !== undefined) return refused(unreachable);
  // the scan bounds the nesting before the one parse, which recurses
  if (!jsonDepthWithin(request.input, MAX_STATE_DEPTH)) return refused(l('The tool input is not a JSON object.'));
  let parsed: unknown;
  try {
    parsed = JSON.parse(request.input);
  } catch {
    // the preload sends JSON.stringify's text, so only a page reaching main some other way gets here
    return refused(l('The tool input is not a JSON object.'));
  }
  if (!isRecord(parsed)) return refused(l('The tool input is not a JSON object.'));
  const checked = await checkedInput(tool, parsed);
  if ('error' in checked) return refused(l('The input does not fit the tool {0}: {1}', shown(tool.name), checked.error));
  return tool.kind === 'forge' ? forgeRead(deps, deps.forge!, tool.name, checked.input, request, signal) : mcpRead(deps, tool, checked.input, request, signal);
}

/** The grant or the user's answer, after the rules' verdict; the refusal to answer when there is none. */
async function asked(deps: PageToolDeps, verdict: Awaited<ReturnType<PageToolDeps['verdict']>>, ask: (everyCall: { readonly everyCall?: true }) => ArtifactToolAsk, denied: LocalizedText, signal: AbortSignal): Promise<ArtifactToolAnswer | undefined> {
  if (verdict.kind === 'refused') return refused(verdict.reason);
  if (!(await deps.access(ask(verdict.kind === 'ask' ? { everyCall: true } : {}), signal))) return refused(denied);
  signal.throwIfAborted();
  return undefined;
}

/** A GitHub or GitLab read: its target first, which its rules name and its ask's host comes from; a call that does not run lets its target go. */
async function forgeRead(deps: PageToolDeps, port: ForgeToolsPort, name: string, input: Record<string, unknown>, request: PageToolRequest, signal: AbortSignal): Promise<ArtifactToolAnswer> {
  const call = { tool: name, input, toolCallId: request.callId, page: true as const };
  let ran = false;
  try {
    const target = await port.target(call, signal);
    signal.throwIfAborted();
    if (!target.ok) return refused(verbatim(target.answer.text));
    const forge = target.forge;
    if (forge === undefined) return refused(l('The computer that shows this chat cannot tell whether this page reads GitHub or GitLab. Update Damocles there.'));
    const verdict = await deps.verdict({ name, input, forgeProject: target.project });
    const refusal = await asked(deps, verdict, (everyCall) => ({ access: { kind: 'tool', name }, forge, ...everyCall }), l('The user denied this page the tool {0}.', name), signal);
    if (refusal) return refusal;
    ran = true;
    const answer = await port.run(call, signal);
    return { text: cutUtf8(answer.text, MAX_ARTIFACT_TOOL_RESULT_BYTES), ...(answer.isError === true ? { isError: true as const } : {}) };
  } finally {
    if (!ran) port.release(request.callId);
  }
}

/** A read-only MCP tool through the chat's client, read-only again once its server connected; known secrets masked in its text. */
async function mcpRead(deps: PageToolDeps, tool: Extract<PageTool, { kind: 'mcp' }>, input: Record<string, unknown>, request: PageToolRequest, signal: AbortSignal): Promise<ArtifactToolAnswer> {
  const verdict = await deps.verdict({ name: tool.name, input, mcpTool: { server: tool.server, tool: tool.tool } });
  const denied = l('The user denied this page the MCP tool {0} ({1}).', shown(tool.tool), shown(tool.server));
  const refusal = await asked(deps, verdict, (everyCall) => ({ access: { kind: 'tool', name: tool.tool, server: tool.server }, ...everyCall }), denied, signal);
  if (refusal) return refusal;
  if (!deps.mcp) throw new Error('The chat has no MCP client');
  const secrets = knownSecrets();
  try {
    // the server's own timeout applies; expectedServerId keeps a renamed tool of another server from answering
    const result = await deps.mcp.callTool(tool.name, input, { signal, expectedServerId: tool.serverId, requireReadOnly: true });
    return { text: cutUtf8(secrets.mask(mcpText(result.content)), MAX_ARTIFACT_TOOL_RESULT_BYTES), ...(result.isError ? { isError: true as const } : {}) };
  } catch (err) {
    signal.throwIfAborted();
    // the error can quote the server's answer, so only its name is logged
    log('[PageTools] the MCP call %s of artifact %s failed: %s', request.callId, request.artifactId, err instanceof Error ? err.name : typeof err);
    return { text: cutUtf8(secrets.mask(`The MCP tool failed: ${err instanceof Error ? err.message : String(err)}`), MAX_ARTIFACT_TOOL_RESULT_BYTES), isError: true };
  }
}
