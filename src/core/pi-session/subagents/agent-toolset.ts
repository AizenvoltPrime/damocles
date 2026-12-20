/**
 * agent-toolset.ts — Map an agent definition's `tools:` to the Damocles active-set tool names.
 *
 * New for the Damocles port (no upstream equivalent). Frontmatter `tools:` uses pi-native lowercase
 * names (read/bash/edit/write/grep/find/ls/powershell). Damocles' active set is mixed-case and excludes pi's
 * native `edit` (replaced by the custom `Edit`; see PI_EXCLUDED_TOOLS) and `powershell` (never active;
 * the custom `PowerShell` stands in). This maps frontmatter names → Damocles names so a subagent gets
 * the right tools:
 *  - read/bash/write/grep/find/ls → kept pi-native (those ARE the Damocles active-set names)
 *  - edit → Edit (custom), powershell → PowerShell (custom)
 *  - `*` / `all` / omitted (builtinToolNames === undefined) → mirror the parent's full active set
 *  - an explicit list is intersected with the parent's available set: EVERY named tool only resolves
 *    when it is actually active in the panel. This matters most for switchable tools (web search/fetch,
 *    memory/compass/browser), but applies to all — a tool the panel has disabled (e.g. `write`) is
 *    dropped even if the agent names it, matching the `*`-inherit case and the panel's own gating
 *  - ToolSearch is always added when the parent has it — it is a capability of the harness, not a tool
 *    an agent opts into, the exact converse of the strip-rules below. Added after the explicit-list
 *    intersection so an agent need not name it (Explore/Plan's EXPLORE_TOOL_NAMES spells out the 25
 *    browser names but not ToolSearch), and before the disallowed_tools subtraction so an agent can
 *    still opt out — one rule here covers every user agent with an explicit `tools:` list too
 *  - MCP (`mcp__*`) mirrors ToolSearch exactly: also a uniformly-granted harness capability, opt-out
 *    only. It is NOT resolved through `names` at all — the panel's full eligible MCP set is granted to
 *    every agent type and mode from the per-spawn `NestedMcpToolset` snapshot (tools/mcp-tools.ts), so
 *    `names` keeps stripping `mcp__*` (see the filter below) and this function's only MCP output is
 *    `mcpDisallowed`. Uniform because MCP names are deployment-specific: `mcp__git__status` exists only
 *    where that server is configured, so no agent author can name it in frontmatter without hardcoding
 *    a name that breaks when the config changes — an explicit-list agent (Explore/Plan) would otherwise
 *    get none
 *  - disallowed_tools subtracts (mapped) from the resolved set
 *  - every `MAIN_CHAT_ONLY_TOOL_KINDS` tool is always removed, and so is every design tool but those a design chat grants
 *    its subagents (`grant.designTools`, at most `SUBAGENT_DESIGN_TOOLS`), which reach every agent type the panel holds
 *    them for, minus disallowed_tools, as ToolSearch does; ImportAsset and DesignParity stay outside a design chat (`nestedAgentMayHold`)
 *  - `readOnlyToolset` decides `readOnly` and removes `NESTED_WRITE_ONLY_TOOLS` from a read-only agent
 *
 * `excludeTools: ['edit']` is applied separately at session creation (PI_EXCLUDED_TOOLS); the customTools
 * (Edit, PowerShell, Task tools, memory/compass/browser) are built and passed separately by the caller.
 */

import {
  TOOL_EDIT,
  TOOL_POWERSHELL,
  TOOL_TOOL_SEARCH,
  SUBAGENT_TOOLS,
  PLAN_MODE_TOOLS,
  TEAM_CREATE_TOOL,
  TEAM_MANAGEMENT_TOOLS,
  TOOL_GENERATE_IMAGE,
  TOOL_START_DESIGN,
  TOOL_DESIGN_PARITY,
  TOOL_DESIGN_CHECK,
  TOOL_DESIGN_SCREENSHOT,
  TOOL_PREVIEW_JOURNEY,
  THEME_TOOLS,
  TOOL_IMPORT_ASSET,
} from '../../../shared/tool-names';
import { mapPiToolName, toolCategory } from '../tool-normalization';
import { DESIGN_PI_TOOL_NAMES, type DesignRuleSet } from '../../design/rule-set';
import { isNestedMcpName } from '../mcp/naming';
import type { AgentConfig } from './types';

/** The design tools a design chat's subagents may hold: the ones that verify; deciding and finishing stay the designer's. */
export const SUBAGENT_DESIGN_TOOLS: ReadonlySet<string> = new Set([TOOL_DESIGN_CHECK, TOOL_DESIGN_SCREENSHOT, TOOL_PREVIEW_JOURNEY]);

/** A design chat's grant to its subagents (D99): its folder, the verification tools its rule set builds for them, and the rest. */
export interface NestedDesignGrant {
  readonly folder: string;
  readonly designTools: readonly string[];
  /** The design chat's design tools its subagents never get. */
  readonly designerTools: readonly string[];
}

/** The grant of a design chat whose folder is `folder` and whose own design tools are `ruleSet`'s. */
export function nestedDesignGrantOf(folder: string, ruleSet: DesignRuleSet): NestedDesignGrant {
  return {
    folder,
    designTools: ruleSet.designTools.filter((name) => SUBAGENT_DESIGN_TOOLS.has(name)),
    designerTools: ruleSet.designTools.filter((name) => !SUBAGENT_DESIGN_TOOLS.has(name)),
  };
}

/** A kind of tool only the main chat holds; `label` is what an agent cannot do without it, never naming a deferred tool. */
export interface MainChatOnlyToolKind {
  readonly label: string;
  readonly names: readonly string[];
}

/** The tools no nested agent holds: the three strip sites and `nestedAgentsLackLine` all read this list. */
export const MAIN_CHAT_ONLY_TOOL_KINDS: readonly MainChatOnlyToolKind[] = [
  // a nested agent never enters or exits plan mode, which belongs to the main chat
  { label: 'enter plan mode', names: [...PLAN_MODE_TOOLS] },
  // no recursion (FR-11)
  { label: 'start agents or teams', names: [...SUBAGENT_TOOLS, TEAM_CREATE_TOOL, ...TEAM_MANAGEMENT_TOOLS] },
  { label: 'call StartDesign', names: [TOOL_START_DESIGN] },
  { label: 'use the theme tools', names: [...THEME_TOOLS] },
];

export const MAIN_CHAT_ONLY_TOOLS: ReadonlySet<string> = new Set(MAIN_CHAT_ONLY_TOOL_KINDS.flatMap((kind) => kind.names));

/** The sentence the Agent and create_team descriptions carry, so the main chat keeps work that needs these tools. */
export function nestedAgentsLackLine(): string {
  const labels = MAIN_CHAT_ONLY_TOOL_KINDS.map((kind) => kind.label);
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} or ${labels.at(-1)}` : labels.join('');
  return `Nested agents cannot ${list}: keep work that needs them in this chat.`;
}

/**
 * Whether a nested agent of a chat may hold `name`: never a main-chat-only tool; ImportAsset and DesignParity only outside a
 * design chat (`designChat`, as the gate's `designScope` reads it), where ImportAsset writes an artifact and DesignParity
 * compares against the parent's design; any other design tool only where the design chat's grant names it.
 */
export function nestedAgentMayHold(name: string, designChat: boolean, grant?: NestedDesignGrant): boolean {
  if (MAIN_CHAT_ONLY_TOOLS.has(name)) return false;
  if (name === TOOL_IMPORT_ASSET || name === TOOL_DESIGN_PARITY) return !designChat;
  return !DESIGN_PI_TOOL_NAMES.has(name) || (SUBAGENT_DESIGN_TOOLS.has(name) && (grant?.designTools.includes(name) ?? false));
}

/** The tools a nested agent holds only while it may write: the rest of its names decide that, and these never do. */
export const NESTED_WRITE_ONLY_TOOLS: ReadonlySet<string> = new Set([TOOL_IMPORT_ASSET, TOOL_GENERATE_IMAGE]);

/**
 * A nested agent's names and whether it is read-only, which its gate holds its shell to: decided by its write-category
 * tools alone, so naming a `NESTED_WRITE_ONLY_TOOLS` tool never lifts it, and a read-only agent loses those tools.
 */
export function readOnlyToolset(names: readonly string[]): { names: string[]; readOnly: boolean } {
  const readOnly = !names.some((n) => !NESTED_WRITE_ONLY_TOOLS.has(n) && toolCategory(mapPiToolName(n)) === 'write');
  return { names: readOnly ? names.filter((n) => !NESTED_WRITE_ONLY_TOOLS.has(n)) : [...names], readOnly };
}

/** A nested agent's loadable snapshot: the deferred tools a main-chat-only kind holds are left out. */
export function nestedLoadableToolNames(loadable: readonly string[]): string[] {
  return loadable.filter((name) => !MAIN_CHAT_ONLY_TOOLS.has(name));
}

/** pi-native frontmatter tool name → Damocles active-set name. */
const FRONTMATTER_TO_ACTIVE: Readonly<Record<string, string>> = {
  read: 'read',
  bash: 'bash',
  write: 'write',
  grep: 'grep',
  find: 'find',
  ls: 'ls',
  edit: TOOL_EDIT,
  powershell: TOOL_POWERSHELL,
};

/**
 * Map a single frontmatter tool name to its Damocles active-set name (unknown names pass through).
 *
 * The lowercasing applies ONLY to the lookup key, so anything outside FRONTMATTER_TO_ACTIVE — every
 * mixed-case Damocles name and every `mcp__*` name — passes through byte-for-byte. That makes MCP
 * opt-out via `disallowed_tools` **case-sensitive and exact**: `mcp__git__status` denies that tool,
 * `MCP__Git__Status` denies nothing, and there is no prefix/wildcard form. Deliberate — a pi tool name
 * is an identifier the server's prefix map produced, and case-folding it here would silently break
 * every MCP denial the moment someone "helpfully" lowercases this function.
 */
function mapName(name: string): string {
  return FRONTMATTER_TO_ACTIVE[name.toLowerCase()] ?? name;
}

export interface ResolvedToolset {
  /** The active-set tool names the subagent may use (subagent tools removed; deduped). */
  names: string[];
  /**
   * True when the resolved set contains no write-category tool — i.e. the agent is declared read-only
   * (Explore/Plan, or any user agent with a read-only `tools:` list). The permission gate then holds its
   * shell to the same fail-closed read-only classifier plan mode uses, so a denied `Edit`/`Write` cannot
   * be worked around with `echo > file`, a heredoc, `tee`, or `cp`.
   *
   * Unaffected by MCP: `toolCategory` classifies every `mcp__*` name as `'other'`, never `'write'`, so
   * granting MCP cannot flip an agent out of read-only.
   */
  readOnly: boolean;
  /**
   * The agent's `disallowed_tools` after `mapName`, passed through verbatim as the MCP opt-out set —
   * the ONE way an agent declines part of the uniformly-granted MCP set. Not pre-filtered to `mcp__*`:
   * the snapshot builder only ever tests it against MCP names, and pre-filtering here would just be a
   * second place to keep the prefix in sync. Exact-case, exact-name (see `mapName`).
   */
  mcpDisallowed: Set<string>;
}

/** The parent chat's design standing, which decides the design tools and ImportAsset an agent may hold. */
export interface AgentToolsetParent {
  /** Whether the parent is a design chat, its role readable or not. */
  readonly designChat: boolean;
  /** A design chat's grant; absent elsewhere, where no design tool but ImportAsset and DesignParity survives. */
  readonly grant?: NestedDesignGrant | undefined;
}

/**
 * Resolve an agent's active tool-name allowlist.
 *
 * @param config             The agent definition.
 * @param parentFullToolNames The parent panel's `fullActiveToolNames()` — used for the "all" case.
 */
export function resolveAgentToolset(config: AgentConfig, parentFullToolNames: readonly string[], { designChat, grant }: AgentToolsetParent): ResolvedToolset {
  // `undefined` builtinToolNames means "all available tools" (omitted `tools:` or `tools: *`).
  // An explicit list is intersected with what the panel actually has active, so an opt-in tool it
  // names (e.g. WebSearch) only resolves when that capability is enabled — always-on native/custom
  // tools pass through unchanged since they are always in the parent set.
  const available = new Set(parentFullToolNames);
  let names: string[] =
    config.builtinToolNames === undefined
      ? [...parentFullToolNames]
      : config.builtinToolNames.map(mapName).filter((n) => available.has(n));

  if (available.has(TOOL_TOOL_SEARCH)) names = [...names, TOOL_TOOL_SEARCH];
  names = [...names, ...[...SUBAGENT_DESIGN_TOOLS].filter((n) => nestedAgentMayHold(n, designChat, grant) && available.has(n))];

  const denied = new Set((config.disallowedTools ?? []).map(mapName));
  if (denied.size) names = names.filter((n) => !denied.has(n));

  // Stripped before `readOnly` is computed, so naming a stripped tool cannot lift a read-only agent's shell restriction.
  names = names.filter((n) => nestedAgentMayHold(n, designChat, grant));

  // MCP names never travel through `names`. A nested session gets its MCP tools from the per-spawn
  // `NestedMcpToolset` snapshot (tools/mcp-tools.ts), which is the SINGLE source for the agent's MCP
  // `tools:` entries, its customTool definitions, its deferred baseline, its gate classifier and its
  // ToolSearch blurbs. Letting a `tools: *` agent inherit `mcp__…` here would put a second, unrelated
  // list of MCP names into the same spawn — exactly the divergence that used to make team agents pass
  // names the nested registry had no definitions for, which pi drops silently. The caller concatenates
  // `[...names, ...mcp.names]`; this filter keeps that concatenation the only source. The MCP resource
  // tools come from the same snapshot, frozen to the resource servers visible at spawn.
  names = names.filter((n) => !isNestedMcpName(n));

  const { names: held, readOnly } = readOnlyToolset([...new Set(names)]);
  return { names: held, readOnly, mcpDisallowed: denied };
}
