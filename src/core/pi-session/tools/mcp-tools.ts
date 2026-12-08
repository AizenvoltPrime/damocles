import { Type } from 'typebox';
import type { ToolDefinition, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { PiCodingAgentModule } from '../pi-loader';
import type { McpModule } from '../mcp/mcp-client-loader';
import type { McpToolSource } from '../mcp/tool-source';
import type { McpCallResult } from '../mcp/mcp-client-manager';
import type { McpToolDescriptor } from '../mcp/types';
import type { ElicitationUI } from '../mcp/elicitation-handler';
import type { McpToolIdentity } from '../../permission-handler/types';
import { disabledResourceMatcher, type McpResourceRuleFilter } from '../../permission-handler/mcp-resource-rule';
import { PermissionRulesUnreadable } from '../../permission-handler/permission-settings';
import { MCP_RESOURCE_TOOL_NAMES, TOOL_TOOL_SEARCH, type McpResourceToolName } from '../../../shared/tool-names';
import { NO_RESOURCE_READ, saveMcpOutputToTempFile, transformMcpContent, type ResourceReadReach } from '../mcp/content';
import { failureForLog } from '../mcp/connect-failure';
import { RelayedRefusalError, relayedRefusalResult } from '../mcp/relayed-mcp';
import { resourceToolsExposure } from '../mcp/exposure';
import { abortableTool } from './abortable-tool';
import { mcpToolSearchGroup, type McpToolMenuEntry } from './tool-search-tool';
import { createMcpResourceTools, READ_MCP_RESOURCE_TOOL } from './mcp-resource-tools';
import { log } from '../../logger';
import { ownDefinition } from '../tool-identity';

/** What a resource-link hint reads off a tool call's pi context (`ExtensionToolContext`). */
export interface ToolCallCaller {
  sessionManager?: { getSessionId(): string };
  /** The tools the calling session can call now (pi's `_getCallableTools`): the active ones, since no Damocles tool sets a pi `exposure`. */
  tools?: readonly { name: string }[];
}

/**
 * Binds one call to its caller, before the call while pi's context is live; the returned lookup runs only for a
 * result holding a resource link, and says how `read_mcp_resource` reaches that agent for links from `server`.
 */
export type ResourceReachResolver = (ctx: ToolCallCaller | undefined) => (server: string) => Promise<ResourceReadReach>;

interface McpToolDetails {
  isError: boolean;
  /** The file holding the full text of a result cut to fit the model's context. */
  fullOutputPath?: string;
}

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Build one pi tool for an MCP tool/resource descriptor. The MCP JSON Schema, normalized to an object schema by pi-mcp, is
 * wrapped with `Type.Unsafe` (pi's validator coerces it); `execute` lazily connects + calls the server with the pi
 * `AbortSignal` (real cancellation) and converts the result to pi blocks. Wrapped with `abortableTool`
 * so the pi side also unblocks instantly on abort. A failed call returns a structured result, never a throw.
 *
 * `opts.elicitationUi` is the NESTED route: a subagent/team-agent session never binds the panel's
 * extension UI, so its elicitation bridge has to be handed in explicitly at spawn. Omit it for the
 * panel's own tools, which resolve the bound `ctx.ui` instead.
 *
 * `opts.frozen` says which of the two callers this is, and it changes only the wording of one failure
 * (see the catch below). The panel's registrar leaves it off; `buildNestedMcpToolset` sets it.
 */
export function buildMcpPiTool(
  pi: PiCodingAgentModule,
  mcp: McpModule,
  descriptor: McpToolDescriptor,
  manager: McpToolSource,
  opts: {
    elicitationUi?: ElicitationUI;
    frozen?: boolean;
    /** How a resource link's server reads through `read_mcp_resource` for the calling agent. */
    resourceReach: ResourceReachResolver;
  },
): ToolDefinition {
  // Normalized here only: the metadata cache keeps the schema the server sent.
  const schema = mcp.normalizeMcpInputSchema(isSchemaObject(descriptor.inputSchema) ? descriptor.inputSchema : {});
  const parameters = Type.Unsafe<Record<string, unknown>>(schema);

  const tool = pi.defineTool<typeof parameters, McpToolDetails | undefined>({
    name: descriptor.piName,
    label: descriptor.rawToolName,
    description: descriptor.description || `MCP tool ${descriptor.rawToolName}`,
    parameters,
    execute: async (toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<McpToolDetails | undefined>> => {
      // `ctx.ui` is TRUTHY EVEN WHEN THERE IS NO UI: pi's runner returns a getter that falls back to
      // `noOpUIContext` for any session that never called `bindExtensions` — which is every nested
      // session. That no-op's `select` resolves `undefined`, which `runForm` reads as a user cancel, so
      // the server was told "cancelled" and the model was told nothing at all. `ctx.hasUI` is the ONLY
      // correct predicate here. Never `ctx.ui ? …`, never `ctx.ui !== undefined`.
      //
      // And the key must be OMITTED, not set to `undefined`: `callTool` decides whether to push onto
      // `activeCallUis` by KEY PRESENCE (`opts.elicitationUi ? …`), and pushing a no-op is what strands
      // a server's elicitation on a dead bridge.
      const elicitationUi = opts.elicitationUi ?? (ctx?.hasUI ? ctx.ui : undefined);
      const reachFor = opts.resourceReach(ctx);
      let result: McpCallResult;
      try {
        result = await manager.callTool(
          descriptor.piName,
          (params ?? {}) as Record<string, unknown>,
          {
            ...(signal ? { signal } : {}),
            ...(elicitationUi ? { elicitationUi } : {}),
            // A frozen snapshot's read-only classification belongs to this server, so the name must not reach another.
            ...(opts.frozen ? { expectedServerId: descriptor.serverId } : {}),
          },
        );
      } catch (err) {
        if (err instanceof RelayedRefusalError) return relayedRefusalResult(err, { isError: true }, toolCallId, ctx);
        const message = err instanceof Error ? err.message : String(err);
        log('[McpTools] %s failed: %s', descriptor.piName, failureForLog(err));
        // `callTool` throws when the tool is gone: its descriptor is absent, or (for a frozen snapshot)
        // now belongs to another server. Both are detected by asking the manager for the descriptor
        // rather than by matching the message text: one check, no coupling to wording.
        //
        // Whether that is PERMANENT depends on which caller built this tool, and getting it wrong is a
        // real cost in both directions. For a frozen nested snapshot it is permanent — the agent's
        // descriptor set never refreshes, so a retry loop against a vanished tool is the worst outcome
        // the freeze can produce, and the text has to stop it. For the PANEL it is not: the pi tool
        // stays registered, `rebuildDescriptors` re-adds the descriptor when the server returns, and
        // `callTool` resolves live — so telling a user who toggled a server off and on that a working
        // capability is permanently dead, in wording engineered to prevent retries, is simply false.
        const live = manager.getToolDescriptor(descriptor.piName);
        const gone = live === undefined || (opts.frozen === true && live.serverId !== descriptor.serverId);
        const text = !gone
          ? `MCP tool "${descriptor.piName}" failed: ${message}`
          : opts.frozen
            ? `MCP tool "${descriptor.piName}" is no longer available: its server stopped advertising it. ` +
              `This is permanent for the rest of this agent's life — retrying it will fail the same way. ` +
              `Use a different tool or report the missing capability. (${message})`
            : `MCP tool "${descriptor.piName}" is not currently available: its server stopped advertising it. ` +
              `It may return if the server reconnects. (${message})`;
        return {
          content: [{ type: 'text', text }],
          details: { isError: true },
        };
      }
      const reach = result.content.some((block) => block.type === 'resource_link') ? await readReachAfterCall(reachFor, descriptor.serverName) : NO_RESOURCE_READ;
      const { content, fullOutputPath } = await mcp.limitMcpContent(
        transformMcpContent(result.content, { server: descriptor.serverName, ...reach }),
        saveMcpOutputToTempFile,
      );
      const details: McpToolDetails | undefined =
        result.isError || fullOutputPath
          ? { isError: result.isError, ...(fullOutputPath ? { fullOutputPath } : {}) }
          : undefined;
      return {
        content: content.length > 0 ? content : [{ type: 'text', text: '(no content)' }],
        details,
      };
    },
  });

  return abortableTool(tool);
}

/** How the result's resource links may be read; the call already ran, so rules that cannot be known offer no read and keep the result. */
async function readReachAfterCall(reachFor: (server: string) => Promise<ResourceReadReach>, server: string): Promise<ResourceReadReach> {
  try {
    return await reachFor(server);
  } catch (err) {
    if (err instanceof PermissionRulesUnreadable) return NO_RESOURCE_READ;
    throw err;
  }
}

/**
 * The MCP tool set granted to ONE nested (subagent / team-agent) session, frozen at spawn.
 *
 * Nested sessions build their own pi services and never bind the shared Damocles extension factory,
 * so the MCP registrar never runs for their registry (a deliberate exemption — see `docs/invariants.md`).
 * They receive MCP as plain `customTools` instead, and every downstream derivation — the `tools:`
 * allowlist, the customTool definitions, the deferred baseline, the gate's read-only classifier and the
 * nested ToolSearch blurbs — comes out of THIS one object.
 */
export interface NestedMcpToolset {
  /** pi names, post-filter, order-stable (descriptor order). */
  readonly names: readonly string[];
  /** One definition per name, SAME ORDER. Set-equal to `names` by construction. */
  readonly tools: readonly ToolDefinition[];
  /** The `names` whose exposure is `deferred`, same order: what the agent's ToolSearch may offer. */
  readonly deferrable: readonly string[];
  /** The other `names`, Always loaded: active from the agent's first request. */
  readonly direct: readonly string[];
  /** The ToolSearch groups of the `direct` tools, so asking for such a server is answered as already active. */
  readonly directGroups: ReadonlySet<string>;
  /**
   * Gate parity (brief §3.5) — a CLASSIFIER (auto-allow vs `canUseTool`), NOT a grant filter.
   *
   * A property holding a closure, not a method: every consumer DETACHES it (`isMcpReadOnly:
   * mcp.isReadOnly`), so a method declaration would advertise a `this` binding no caller preserves —
   * type-checking an implementation that would break the moment one used `this`.
   */
  readonly isReadOnly: (piName: string) => boolean;
  /** The server and raw tool name behind each of `names`, for the gate's `mcp__` rules; a closure for the same reason. */
  readonly identity: (piName: string) => McpToolIdentity | undefined;
  /** Blurb and group source for the nested ToolSearch inventory (never read back off pi's registry); deferrable names only. */
  readonly descriptions: ReadonlyMap<string, McpToolMenuEntry>;
}

export interface NestedMcpToolsetOptions {
  /**
   * Panel eligibility — pass `new Set(fullActiveToolNames())`. That already carries the
   * `damocles.mcp.enabled` master switch AND subtracts `damocles.tools.disabled` (`tool-status.ts:65`),
   * so there is deliberately no second gate here: a duplicate gate is a gate that drifts.
   */
  eligible: ReadonlySet<string>;
  /** The agent's `disallowed_tools`, post-`mapName`. Exact-case, exact-name (agent-toolset.ts G1). */
  disallowed?: ReadonlySet<string>;
  /**
   * The panel's `damocles.tools.disabled` entries, read with `eligible`. Its URI-scoped entries, and the
   * agent's own in `disallowed`, turn resources off for this agent's whole life.
   */
  disabledEntries: readonly string[];
  /**
   * The elicitation bridge every tool in this snapshot calls the server with. A nested session never
   * binds the panel's `ExtensionUIContext`, so without this an `elicitation/create` mid-call has no
   * surface to render on and the server is answered `cancel`. Supply
   * `WebviewExtensionUIContext.forAgent(...)` so the prompt renders in the PARENT panel, attributed to
   * this agent. Omitted ⇒ the nested tools carry no UI and elicitation declines, which is the honest
   * degradation, not a silent cancel.
   */
  elicitationUi?: ElicitationUI;
  /** What the settings rules leave out of a resource list, per list call (`PermissionHandler.mcpResourceRuleFilter`). */
  resourceRuleFilter: (toolName: McpResourceToolName) => Promise<McpResourceRuleFilter>;
}

/**
 * For callers with no MCP manager (MCP never initialized). `isReadOnly` is always false.
 *
 * ONE object shared by every no-MCP spawn in the process, so its emptiness has to be real rather than
 * conventional: `Object.freeze` is shallow, and a frozen wrapper around a live `[]` would let any
 * caller's `push` reach every other spawn. The arrays and the map are frozen too.
 */
export const EMPTY_NESTED_MCP_TOOLSET: NestedMcpToolset = Object.freeze({
  names: Object.freeze([]) as readonly string[],
  tools: Object.freeze([]) as readonly ToolDefinition[],
  deferrable: Object.freeze([]) as readonly string[],
  direct: Object.freeze([]) as readonly string[],
  directGroups: new Set<string>() as ReadonlySet<string>,
  isReadOnly: () => false,
  identity: () => undefined,
  descriptions: new Map<string, McpToolMenuEntry>() as ReadonlyMap<string, McpToolMenuEntry>,
});

/**
 * Build the frozen per-spawn MCP snapshot for one nested session.
 *
 * THREE properties this function exists to guarantee:
 *  - **One read.** `getAllToolDescriptors()` and `resourceServers()` are each called exactly ONCE and
 *    every field is derived from those two reads. Three separate live reads inside one spawn is precisely the
 *    divergence that let team agents pass `mcp__*` names into a registry with no matching definitions,
 *    where pi dropped them silently. What ToolSearch advertises is what the session can load, by
 *    construction rather than by agreement.
 *  - **Frozen.** The snapshot is taken at spawn and never refreshed: a server that connects later
 *    reaches the NEXT spawned agent, never this one. Determinism for the agent's whole life; the cost
 *    is stated honestly in the "no longer available" text above. Note this freezes the DESCRIPTOR SET,
 *    not connectivity — a server still connecting but with cached descriptors is in here and callable,
 *    because `callTool` awaits `ensureConnected`.
 *  - **`isReadOnly` classifies, it does not filter.** There is no read-only grant filter (brief §3.4);
 *    this only decides auto-allow vs. routing to `canUseTool`, giving nested sessions the parity the
 *    panel already has. Unknown name ⇒ `false`, i.e. fail-closed to "ask the user".
 */
export function buildNestedMcpToolset(
  pi: PiCodingAgentModule,
  mcp: McpModule,
  manager: McpToolSource | null,
  opts: NestedMcpToolsetOptions,
): NestedMcpToolset {
  if (manager === null) return EMPTY_NESTED_MCP_TOOLSET;

  const names: string[] = [];
  const tools: ToolDefinition[] = [];
  const deferrable: string[] = [];
  const direct: string[] = [];
  const directGroups = new Set<string>();
  const descriptions = new Map<string, McpToolMenuEntry>();
  // Closure-private, never exposed: that is what makes the classification frozen. Built from the
  // snapshot below, never re-read from the manager.
  const readOnlyNames = new Set<string>();
  const identities = new Map<string, McpToolIdentity>();

  // The resource tools reach the servers visible now; one that appears later reaches the next spawn.
  const resourceServers = manager.resourceServers();
  const resourceNames = resourceServers.length > 0
    ? MCP_RESOURCE_TOOL_NAMES.filter((name) => opts.eligible.has(name) && !opts.disallowed?.has(name))
    : [];
  const readGranted = resourceNames.includes(READ_MCP_RESOURCE_TOOL);
  const turnedOff = disabledResourceMatcher([...opts.disabledEntries, ...(opts.disallowed ?? [])]);
  // Active, or loadable through the agent's ToolSearch; an agent without ToolSearch has its resource tools active.
  const resourceReach: ResourceReachResolver = (ctx) => {
    if (!readGranted) return async () => NO_RESOURCE_READ;
    const callable = new Set(ctx?.tools?.map((tool) => tool.name) ?? []);
    const readTool = callable.has(READ_MCP_RESOURCE_TOOL) ? 'direct' : callable.has(TOOL_TOOL_SEARCH) ? 'deferred' : null;
    return async (server) => {
      if (readTool === null || !resourceServers.some((candidate) => candidate.serverName === server)) return NO_RESOURCE_READ;
      const rules = await opts.resourceRuleFilter(READ_MCP_RESOURCE_TOOL);
      return { readTool, unreadable: (uri) => turnedOff(server, uri) || rules.resourceDenied(server, uri) };
    };
  };

  for (const descriptor of manager.getAllToolDescriptors()) {
    if (!opts.eligible.has(descriptor.piName)) continue;
    if (opts.disallowed?.has(descriptor.piName)) continue;
    if (descriptor.exposure === 'off') continue;
    names.push(descriptor.piName);
    // Already `abortableTool`-wrapped inside `buildMcpPiTool` — do not wrap again. `frozen: true` is
    // what earns these tools the permanent-failure wording: this set never refreshes.
    tools.push(
      buildMcpPiTool(pi, mcp, descriptor, manager, {
        frozen: true,
        resourceReach,
        ...(opts.elicitationUi ? { elicitationUi: opts.elicitationUi } : {}),
      }),
    );
    if (descriptor.exposure === 'deferred') {
      deferrable.push(descriptor.piName);
      descriptions.set(descriptor.piName, {
        description: descriptor.description,
        group: mcpToolSearchGroup(descriptor.serverName),
        ...(descriptor.serverDescription ? { serverDescription: descriptor.serverDescription } : {}),
      });
    } else if (descriptor.exposure === 'direct') {
      direct.push(descriptor.piName);
      directGroups.add(mcpToolSearchGroup(descriptor.serverName));
    }
    if (descriptor.readOnly === true) readOnlyNames.add(descriptor.piName);
    identities.set(descriptor.piName, { server: descriptor.serverName, tool: descriptor.rawToolName });
  }

  if (resourceNames.length > 0) {
    // Filed by the widest exposure among the frozen servers: Always loaded if any of them is.
    const exposure = resourceToolsExposure(resourceServers);
    const definitions = createMcpResourceTools({
      mcp,
      source: () => manager,
      ruleFilter: opts.resourceRuleFilter,
      disabledResource: () => turnedOff,
      frozenServers: resourceServers,
      ...(opts.elicitationUi ? { elicitationUi: opts.elicitationUi } : {}),
    });
    for (const definition of definitions) {
      if (!resourceNames.includes(definition.name as McpResourceToolName)) continue;
      names.push(definition.name);
      tools.push(definition);
      if (exposure === 'direct') direct.push(definition.name);
      else deferrable.push(definition.name);
    }
  }

  return {
    names,
    tools,
    deferrable,
    direct,
    directGroups,
    isReadOnly: (piName: string) => readOnlyNames.has(piName),
    identity: (piName: string) => identities.get(piName),
    descriptions,
  };
}

/**
 * Registers MCP tools into every attached Damocles extension instance (US-014.3). Each instance has its
 * own tool registry, so registration is tracked per instance. `attach` runs inside the extension factory
 * and registers the current descriptors; `syncRegistration` tops up every attached instance when a server
 * connects or fires `list_changed`. pi has no `unregisterTool`, so removed tools are excluded from the
 * per-session active set instead.
 *
 * An instance must be detached before pi invalidates it (its `session_shutdown`, or `FolderRuntime`
 * superseding an unbound one): pi's `registerTool` throws on an invalidated instance. See
 * docs/invariants.md "Deferred tools / ToolSearch" for the ownership rules.
 *
 * Limitation (M6): because pi exposes no unregister/replace, a tool re-advertised under the SAME name
 * with a CHANGED `inputSchema` keeps its first-registered schema for the session's lifetime — routing
 * still works, but the model sees the original parameter shape until the session is restarted.
 */
export class McpToolRegistrar {
  private readonly pi: PiCodingAgentModule;
  private readonly mcp: McpModule;
  private readonly manager: McpToolSource;
  /** The folder's tools serve every panel in it, so each call asks the panel whose session made it. */
  private readonly resourceReach: ResourceReachResolver;
  /** Attached instances and the tool names already registered on each. */
  private readonly instances = new Map<ExtensionAPI, Set<string>>();

  constructor(pi: PiCodingAgentModule, mcp: McpModule, manager: McpToolSource, resourceReach: ResourceReachResolver) {
    this.pi = pi;
    this.mcp = mcp;
    this.manager = manager;
    this.resourceReach = resourceReach;
  }

  /** Track `extensionApi`, register the current descriptors on it, and return its detach. */
  attach(extensionApi: ExtensionAPI): () => void {
    const registered = new Set<string>();
    this.instances.set(extensionApi, registered);
    this.registerMissing(extensionApi, registered);
    return () => {
      if (this.instances.get(extensionApi) === registered) this.instances.delete(extensionApi);
    };
  }

  /** Register descriptors not yet registered on each attached instance (cold connect / list_changed). */
  syncRegistration(): void {
    for (const [extensionApi, registered] of this.instances) this.registerMissing(extensionApi, registered);
  }

  /** Forget every attached instance (folder teardown). */
  clear(): void {
    this.instances.clear();
  }

  private registerMissing(extensionApi: ExtensionAPI, registered: Set<string>): void {
    for (const descriptor of this.manager.getAllToolDescriptors()) {
      if (registered.has(descriptor.piName)) continue;
      // Per tool: a server-supplied schema pi rejects must not keep the other servers' tools out.
      try {
        extensionApi.registerTool(ownDefinition(buildMcpPiTool(this.pi, this.mcp, descriptor, this.manager, { resourceReach: this.resourceReach })));
        registered.add(descriptor.piName);
      } catch (err) {
        log('[McpToolRegistrar] failed to register %s: %O', descriptor.piName, err);
      }
    }
  }
}
