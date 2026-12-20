import { buildNestedMcpToolset, type NestedMcpToolset } from '../../pi-session/tools/mcp-tools';
import type { McpClientManager } from '../../pi-session/mcp/mcp-client-manager';
import type { McpResourceRuleFilter } from '../../permission-handler/mcp-resource-rule';
import type { PiCodingAgentModule } from '../../pi-session/pi-loader';
import * as piMcp from '@earendil-works/pi-mcp';

/**
 * The MCP snapshot every team-engine fake hands over, and the reason it must NOT be empty.
 *
 * These fakes used to call `buildNestedMcpToolset(pi, null, …)`, which short-circuits to the shared
 * `EMPTY_NESTED_MCP_TOOLSET` — `{ names: [], tools: [] }`. Reaching production's own value looks
 * faithful, but a DEGENERATE value collapses everything downstream of it: with empty arrays,
 * `tools: [...toolNames, ...mcp.names]` and `tools: toolNames` produce the same array, and
 * `customTools: [...mcp.tools]` and `customTools: []` produce the same list. Every mutation the
 * spawn-site invariant exists to catch was green. It also made the identity assertion
 * `factoryMcpSnapshots[0] === toolsetSnapshots[0]` unfalsifiable, because a module singleton is
 * identical to itself across independent reads — the check could not fail, so it proved nothing.
 *
 * Shared from one module rather than copied into each suite: a fixture whose entire purpose is to stop
 * two call sites drifting should not itself exist in three places.
 */

/** `defineTool` is the only `pi` member `buildNestedMcpToolset` touches; the definitions it makes are real. */
export const teamPiStub = { defineTool: (tool: unknown) => tool } as unknown as PiCodingAgentModule;

/** The names the fixture grants. Spawn sites are asserted against these by value. */
export const TEAM_MCP_NAMES = ['mcp__srv__read', 'mcp__srv__write'];

/** The non-MCP half of a fake agent's toolset, so `tools:` can be asserted as a UNION rather than a set. */
export const TEAM_BASE_TOOL_NAMES = ['read', 'bash'];

/** One read-only descriptor and one not, so the snapshot's `isReadOnly` classifier is observable too. */
const teamMcpManager = {
  getAllToolDescriptors: () => [
    {
      piName: 'mcp__srv__read',
      serverName: 'srv',
      serverId: 'test/srv',
      rawToolName: 'read',
      description: 'read a thing',
      inputSchema: { type: 'object', properties: {} },
      readOnly: true,
    },
    {
      piName: 'mcp__srv__write',
      serverName: 'srv',
      serverId: 'test/srv',
      rawToolName: 'write',
      description: 'write a thing',
      inputSchema: { type: 'object', properties: {} },
      readOnly: false,
    },
  ],
  resourceServers: () => [],
} as unknown as McpClientManager;

const NO_RESOURCE_RULES = async (): Promise<McpResourceRuleFilter> => ({ serverCovered: () => false, resourceDenied: () => false, resourceDenyRule: () => undefined, contentCovered: () => false });

/**
 * A FRESH snapshot per call, through the real builder — `buildNestedMcpToolset` allocates, which is
 * what lets object identity distinguish "the spawn threaded one snapshot" from "it read twice".
 */
export function teamMcpSnapshot(): NestedMcpToolset {
  return buildNestedMcpToolset(teamPiStub, piMcp, teamMcpManager, { resourceRuleFilter: NO_RESOURCE_RULES, eligible: new Set(TEAM_MCP_NAMES), disabledEntries: [] });
}

/** What a `TeamEngine.buildAgentToolset` fake returns: the real shape, over a real snapshot. */
export function teamAgentToolset(): { toolNames: string[]; customTools: NestedMcpToolset['tools']; mcp: NestedMcpToolset; readOnly: boolean; deferrableToolNames: string[]; promptSections: string[] } {
  const mcp = teamMcpSnapshot();
  return { toolNames: [...TEAM_BASE_TOOL_NAMES], customTools: [...mcp.tools], mcp, readOnly: false, deferrableToolNames: [...mcp.deferrable], promptSections: [] };
}
