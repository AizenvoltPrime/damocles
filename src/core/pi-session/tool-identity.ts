/**
 * Which tool definitions in a pi session are Damocles' or pi's own, decided by reference. pi copies a package's settings source
 * string verbatim into its tools' `sourceInfo.source`, so no source string tells a package's tool from Damocles' (`sdk`, `inline`)
 * or pi's (`builtin`).
 */

import type { ToolArgumentsSpec } from './tool-arguments';

/** pi's tool registry as an `AgentSession` exposes it. */
export interface ToolRegistry {
  getToolDefinition(name: string): ToolArgumentsSpec | undefined;
  getAllTools(): readonly { readonly name: string; readonly sourceInfo: object }[];
}

const handedToPi = new WeakSet<object>();

/** `definition`, recorded as Damocles' own; every definition Damocles passes pi (`customTools`, `registerTool`) goes through here. */
export function ownDefinition<T extends object>(definition: T): T {
  handedToPi.add(definition);
  return definition;
}

/** `definitions`, each recorded as Damocles' own (`ownDefinition`). */
export function ownDefinitions<T extends object>(definitions: T[]): T[] {
  for (const definition of definitions) handedToPi.add(definition);
  return definitions;
}

/**
 * Whether the definition pi runs under `name` is one Damocles passed it (`ownDefinition`) or one of pi's built-ins. False for no
 * registry and for a name pi has no definition for, so such a tool is judged as an extension's.
 */
export function ownedByDamocles(registry: ToolRegistry | undefined, name: string): boolean {
  const definition = registry?.getToolDefinition(name);
  if (definition === undefined) return false;
  if (handedToPi.has(definition)) return true;
  const sourceInfo = registry!.getAllTools().find((tool) => tool.name === name)?.sourceInfo;
  return sourceInfo !== undefined && piBuiltinSource(sourceInfo as Record<string, unknown>, name);
}

const BUILTIN_SOURCE_KEYS: ReadonlySet<string> = new Set(['path', 'source', 'scope', 'origin', 'baseDir']);

// The metadata `_refreshToolRegistry` gives each built-in (agent-session.js, `createSyntheticSourceInfo` in source-info.js). An
// extension's tool carries its extension's path, which for a file or package is absolute and never `builtin:<tool>`.
function piBuiltinSource(info: Record<string, unknown>, name: string): boolean {
  return info['path'] === `builtin:${name}` && info['source'] === 'builtin' && info['scope'] === 'temporary' && info['origin'] === 'top-level'
    && info['baseDir'] === undefined && Object.keys(info).every((key) => BUILTIN_SOURCE_KEYS.has(key));
}

const nestedRegistries = new WeakMap<object, ToolRegistry>();

/** Makes `session`'s registry the one its extensions' handlers find by their context's session manager (`registryOfSession`). */
export function bindSessionRegistry(session: ToolRegistry & { readonly sessionManager: object }): void {
  nestedRegistries.set(session.sessionManager, session);
}

/** The registry of the session `sessionManager` belongs to (`ExtensionContext.sessionManager`); undefined before it is bound. */
export function registryOfSession(sessionManager: object): ToolRegistry | undefined {
  return nestedRegistries.get(sessionManager);
}
