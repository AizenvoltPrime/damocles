import { BROWSER_PI_TOOL_NAMES, designBrowserAllows } from './browser-tools';
import { COMPASS_PI_TOOL_NAMES } from './compass-tools';
import { WEB_PI_TOOL_NAMES } from '../web-access/web-tool-specs';
import { IMAGE_PI_TOOL_NAMES } from './image-tool-specs';
import { FORGE_PI_TOOL_NAMES, FORGE_TOOL_GUIDANCE } from './forge-tool-specs';
import { THEME_PI_TOOL_NAMES, THEME_TOOL_GUIDANCE } from './theme-tool-specs';
import { ARTIFACT_GROUP_TOOL_NAMES } from '../../artifacts/tools/artifact-tool-specs';
import { MCP_RESOURCE_TOOL_NAMES, TOOL_IMPORT_ASSET } from '../../../shared/tool-names';
import { relayedToolNames, relayedToolOf, type RelayedTool } from '../mcp/relayed-tool-names';

/**
 * Which tools are deferrable, and what group names address them. A leaf module by design: it composes
 * the existing `*_PI_TOOL_NAMES` exports and imports nothing else from `tools/`, so it can be pulled in
 * from `tool-status.ts` and the ToolSearch tool without joining the eval-time cycle `browser-tools.ts`
 * documents (`permission-gate` → `tool-catalog` → `browser-tools`).
 *
 * The web names come from the declaration leaf, NOT the `web-access` barrel — not for graph weight
 * (this already pulls `browser-tools.ts` and with it `../../browser`), but because the barrel re-exports
 * `./config` and its `vscode` import. Taking it would force the enforcing test to be relaxed to "any
 * import is fine", retiring the guard for every group at once.
 */

export type BuiltinDeferredGroup = 'browser' | 'compass' | 'web' | 'image' | 'forge' | 'theme' | 'artifacts' | 'mcp_resources';

export const MCP_RESOURCES_GROUP: BuiltinDeferredGroup = 'mcp_resources';

/**
 * The built-in deferrable groups, in the order the ToolSearch inventory lists them — what the model
 * reads, so it is pinned by test rather than left to import order. The pin encodes exactly one claim:
 * `web` comes after `browser`, `image` after `web`, `forge` after `image`, `theme` after `forge`, `artifacts` after `theme`, and `mcp_resources` comes last. It is NOT "mirrors
 * `FULL_TOOL_CATALOG`", which runs compass → browser → web → image and so already disagrees. A new group
 * needs a deliberate position and a pin edit.
 */
export const BUILTIN_DEFERRED_GROUPS: readonly { group: BuiltinDeferredGroup; names: readonly string[]; guidance?: string }[] = [
  { group: 'browser', names: BROWSER_PI_TOOL_NAMES },
  { group: 'compass', names: COMPASS_PI_TOOL_NAMES },
  { group: 'web', names: WEB_PI_TOOL_NAMES },
  { group: 'image', names: IMAGE_PI_TOOL_NAMES },
  // the group line is the tools' only guidance; no prompt names them
  { group: 'forge', names: FORGE_PI_TOOL_NAMES, guidance: FORGE_TOOL_GUIDANCE },
  { group: 'theme', names: THEME_PI_TOOL_NAMES, guidance: THEME_TOOL_GUIDANCE },
  { group: 'artifacts', names: ARTIFACT_GROUP_TOOL_NAMES },
  { group: MCP_RESOURCES_GROUP, names: MCP_RESOURCE_TOOL_NAMES },
];

export interface ToolSearchResolution {
  /** Deferrable tool names the entries resolved to, in entry order, de-duplicated. */
  matches: string[];
  /** Entries that named neither a known group nor a deferrable tool, in entry order, de-duplicated. */
  unknown: string[];
  /**
   * Exact names of tools outside the deferrable universe that are already active, such as an
   * Always-loaded MCP tool: callable as they are, so neither loaded nor unknown.
   */
  alreadyActive: string[];
  /** Requested groups with no deferrable tool whose tools are Always loaded (an MCP server, or `mcp_resources`), so already active. */
  alreadyActiveGroups: string[];
  /** Requested built-in group names that also name an MCP server; the built-in won. */
  shadowedGroups: string[];
  /**
   * Requested group names that ARE known groups but hold nothing this caller can activate — the group's
   * subsystem is off, or every tool in it is user-disabled. Distinct from `unknown` (a name that
   * addresses nothing) because the fix differs: an inert group is not a typo to correct but a
   * capability that is switched off, and without this the caller sees a bare "nothing loaded" and
   * cannot tell a disabled subsystem from a misspelling.
   */
  inertGroups: string[];
}

/**
 * The deferrable subset of an eligible set: browser + compass + web + image + forge + the given MCP names, intersected
 * with `eligible`. Callers pass only the MCP tools whose exposure is `deferred`, and the resource tools
 * only while no eligible resource server is Always loaded.
 * Intersecting here is what makes eligibility authoritative — a tool the user disabled via
 * `damocles.tools.disabled`, or whose subsystem is off, is absent from `eligible` and therefore never
 * deferrable, so `ToolSearch` can never resurrect it.
 */
export function deferredToolNames(eligible: Iterable<string>, mcpNames: Iterable<string>, design = false): string[] {
  // The resource tools take their exposure from the resource servers, so only `mcpNames` can defer them.
  const builtin = BUILTIN_DEFERRED_GROUPS.filter((g) => g.group !== MCP_RESOURCES_GROUP).flatMap((g) => builtinGroupNames(g.group, design));
  const deferrable = new Set<string>([...builtin, ...mcpNames]);
  return [...new Set(eligible)].filter((name) => deferrable.has(name));
}

/** A built-in group's tools in a chat; `design`: a design chat, whose ImportAsset is its own design tool and never deferred. */
export function builtinGroupNames(group: BuiltinDeferredGroup, design: boolean): string[] {
  const names = BUILTIN_DEFERRED_GROUPS.find((g) => g.group === group)?.names ?? [];
  return names.filter((name) => !(design && name === TOOL_IMPORT_ASSET));
}

/**
 * Groups whose service is the user's own: the client's browser, which a daemon's core reaches only while a client is
 * attached, and the GitHub and GitLab accounts of the computer the chat's turn is pinned to (this computer's own core: its
 * own accounts), loadable only while one exists, and the desktop app's look, which only this computer's desktop core changes.
 */
const USER_SCOPE_GROUPS = ['browser', 'forge', 'theme'] as const satisfies readonly BuiltinDeferredGroup[];

/** What a core reaches of its client's user scope now (user-scope.ts userScopeReach). */
export interface UserScopeReach {
  readonly browser: boolean;
  readonly forge: boolean;
  readonly theme: boolean;
  readonly relayedTool: (relayed: RelayedTool) => boolean;
}

/** The deferred tools whose user-scope service is unavailable on this core: they stay eligible and deferred, never loadable. */
export function userScopeToolNames(reach: UserScopeReach): ReadonlySet<string> {
  const groups = BUILTIN_DEFERRED_GROUPS.filter((g) => USER_SCOPE_GROUPS.some((scoped) => scoped === g.group && !reach[scoped]));
  const relayed = relayedToolNames().filter((name) => !reach.relayedTool(relayedToolOf(name)!));
  return new Set([...groups.flatMap((g) => [...g.names]), ...relayed]);
}

const FORGE_NAMES: ReadonlySet<string> = new Set(FORGE_PI_TOOL_NAMES);
const THEME_NAMES: ReadonlySet<string> = new Set(THEME_PI_TOOL_NAMES);

/**
 * The loadable snapshot: the deferred tools ToolSearch may list and load, those with an unavailable service left out, and in
 * a design chat or an agent it started (`design`) every browser tool that is not a read (PD-25), every GitHub and GitLab
 * tool and every theme tool.
 */
export function loadableToolNames(deferred: readonly string[], reach: UserScopeReach, design: boolean): string[] {
  const unavailable = userScopeToolNames(reach);
  return deferred.filter((name) => !unavailable.has(name) && (!design || (designBrowserAllows(name) && !FORGE_NAMES.has(name) && !THEME_NAMES.has(name))));
}

/** A nested agent's loadable snapshot: the theme tools change the app's look for the main chat alone. */
export function nestedLoadableToolNames(loadable: readonly string[]): string[] {
  return loadable.filter((name) => !THEME_NAMES.has(name));
}

/**
 * A nested agent's `tools:`: its eligible names without the built-in deferred tools its loadable snapshot (frozen at spawn)
 * leaves out, which would otherwise start active in an agent with no ToolSearch. MCP names all stay.
 */
export function nestedAgentToolNames(eligible: readonly string[], loadable: readonly string[]): string[] {
  const kept = new Set(loadable);
  const unloadable = new Set(deferredToolNames(eligible, []).filter((name) => !kept.has(name)));
  return eligible.filter((name) => !unloadable.has(name));
}

/** `(eligible \ deferred) ∪ (deferred ∩ activated)`, in `eligible` order. */
export function initialActiveToolNames(
  eligible: Iterable<string>,
  deferred: Iterable<string>,
  activated: ReadonlySet<string>,
): string[] {
  const deferredSet = new Set(deferred);
  return [...new Set(eligible)].filter((name) => !deferredSet.has(name) || activated.has(name));
}

/**
 * Resolve `ToolSearch` entries (exact tool names and group names) against a caller's deferrable
 * universe. Every match is intersected with `deferrable`, so a caller can only ever activate inside its
 * own universe. Built-in group names resolve first: an MCP server named `browser`/`compass`/`web` is
 * shadowed and reported, and its tools stay reachable by exact name (the inventory always lists them).
 */
export function resolveToolSearchEntries(
  entries: readonly string[],
  deferrable: Iterable<string>,
  mcpGroups: ReadonlyMap<string, readonly string[]>,
  active: ReadonlySet<string> = new Set(),
  directMcpGroups: ReadonlySet<string> = new Set(),
): ToolSearchResolution {
  const universe = new Set(deferrable);
  const matches: string[] = [];
  const matched = new Set<string>();
  const unknown: string[] = [];
  const unknownSeen = new Set<string>();
  const alreadyActive: string[] = [];
  const alreadyActiveGroups: string[] = [];
  const shadowedGroups: string[] = [];
  const inertGroups: string[] = [];

  const addMatch = (name: string): void => {
    if (!universe.has(name) || matched.has(name)) return;
    matched.add(name);
    matches.push(name);
  };

  /** A group resolved to nothing this caller can activate — record it once so the caller can say why. */
  const noteIfInert = (entry: string, names: readonly string[]): void => {
    if (names.some((name) => universe.has(name)) || inertGroups.includes(entry)) return;
    inertGroups.push(entry);
  };

  for (const entry of entries) {
    const builtin = BUILTIN_DEFERRED_GROUPS.find((g) => g.group === entry);
    if (builtin) {
      if (mcpGroups.has(entry) && !shadowedGroups.includes(entry)) shadowedGroups.push(entry);
      for (const name of builtin.names) addMatch(name);
      if (!builtin.names.some((name) => universe.has(name)) && builtin.names.some((name) => active.has(name))) {
        if (!alreadyActiveGroups.includes(entry)) alreadyActiveGroups.push(entry);
        continue;
      }
      noteIfInert(entry, builtin.names);
      continue;
    }
    const mcpGroup = mcpGroups.get(entry);
    if (mcpGroup) {
      for (const name of mcpGroup) addMatch(name);
      noteIfInert(entry, mcpGroup);
      continue;
    }
    if (universe.has(entry)) {
      addMatch(entry);
      continue;
    }
    if (active.has(entry)) {
      if (!alreadyActive.includes(entry)) alreadyActive.push(entry);
      continue;
    }
    if (directMcpGroups.has(entry)) {
      if (!alreadyActiveGroups.includes(entry)) alreadyActiveGroups.push(entry);
      continue;
    }
    if (!unknownSeen.has(entry)) {
      unknownSeen.add(entry);
      unknown.push(entry);
    }
  }

  return { matches, unknown, alreadyActive, alreadyActiveGroups, shadowedGroups, inertGroups };
}
