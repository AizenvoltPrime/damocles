/**
 * subagent-extension-factory.ts — Per-subagent gate-routing extension (Phase 5, US-018.5).
 *
 * New for the Damocles port. Each nested subagent session is created with its OWN extension factory
 * (passed via `createSubagentSession`'s `resourceLoaderOptions.extensionFactories`). It owns a single
 * `tool_call` hook that routes the subagent's tool calls through the SAME central permission gate as
 * the primary agent — using the PARENT panel's `permissionHandler` and current mode (inherit-parent-
 * mode) — and stamps the spawning `Agent` tool-call id as `parentToolUseId` so any approval prompt
 * attaches to the subagent card rather than the primary stream.
 *
 * Unlike the primary path, this does NOT route through `FolderRuntime._panelRegistry` (a subagent session
 * is not a panel); the gate context is captured directly in the closure. When configured-hooks dispatch
 * deps are supplied (US-008), the same factory also fires PreToolUse/PostToolUse for the subagent's tool
 * calls and `subagent_end` (= Claude Code SubagentStop) on completion — reusing the primary helpers.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { log } from '../../logger';
import { runPermissionGate, gateErrorFallback, type GatePermissionContext, type PreToolUseHookGate, type ShowGateDetails } from '../permission-gate';
import { ownDefinition, ownedByDamocles, registryOfSession } from '../tool-identity';
import { mapPiToolName, normalizeToolInput } from '../tool-normalization';
import {
  buildHookCommon,
  buildToolResultPatch,
  createPreToolUseContextStash,
  stashPreToolUseContext,
  takePreToolUseContext,
  clearSessionPreToolUseContext,
  type DispatchDeps,
  type PreToolUseContextStash,
} from '../hooks';
import { dispatchToolCall, dispatchObserveOnly } from '../hooks/dispatch';
import { buildAgentEndPayload } from '../hooks/payload';
import { registerTurnEndImagePruning, registerAgentStartImageReconcile } from '../context-image-pruning';
import { registerAbortSettledCallRecord, registerStoppedToolResultMarker, registerWindDownErrorRecord } from '../stopped-tool-result';
import { registerGateDetails } from '../gate-details';
import { registerKnownSecretMasking } from '../known-secret-masking';
import { createToolSearchTool, mcpGroupsOf, type McpToolMenuEntry, type ToolActivationPort } from '../tools/tool-search-tool';
import type { ToolExclusion, ToolGroupInertReason } from '../tools/inert-reason';

/** The state a subagent's gate hook routes to: the parent handler + mode reader + the spawning tool id. */
export interface SubagentGateContext extends GatePermissionContext {
  /** The spawning `Agent` tool-call id — stamped on nested approval messages + the SubagentStop payload. */
  parentToolUseId: string;
  showGateDetails: ShowGateDetails;
  /** Configured-hooks dispatch deps (US-008). When present, subagent tool/Stop hooks fire; else they don't. */
  hooks?: DispatchDeps;
  /**
   * Aborted by a Stop of this agent. The PostToolUse and SubagentStop hooks take it, because pi awaits them in the
   * stopped run's wind-down and gives an `agent_settled` handler no signal (`agent.js:217-219` in pi-agent-core 1.10.0).
   */
  stopSignal: AbortSignal;
  /** This agent's deferrable universe: the names ToolSearch may activate. Empty ⇒ nothing deferred. */
  deferrableToolNames: readonly string[];
  /** The panel's built-in deferred groups with no eligible tool at spawn, with why. */
  deferredInert?: ReadonlyMap<string, ToolGroupInertReason>;
  /** The panel's built-in deferred tools excluded by name at spawn, with why. */
  deferredExcluded?: ReadonlyMap<string, ToolExclusion>;
  /**
   * `mcp__*` name → menu facts, from the agent's frozen `NestedMcpToolset` snapshot. The ONLY blurb and
   * group source for the nested ToolSearch inventory (constraint §4.3: never read pi's registry for this).
   */
  mcpDescriptions?: ReadonlyMap<string, McpToolMenuEntry>;
  /** The ToolSearch groups of the snapshot's Always-loaded tools (`NestedMcpToolset.directGroups`). */
  directMcpGroups?: ReadonlySet<string>;
  /**
   * Frozen read-only classifier from the same snapshot (`NestedMcpToolset.isReadOnly`). Satisfies the
   * field `GatePermissionContext` already Picks, so the gate needs no plumbing of its own — without it
   * every nested MCP call, annotated read included, falls through to full `canUseTool` approval.
   */
  isMcpReadOnly?: (piToolName: string) => boolean;
}

/**
 * The nested session's activation port, straight over pi's own API — unlike the panel's port in
 * `damocles-extension.ts`, which routes through `PiSession` to keep a durable activated set. A nested
 * session has no `PiSession`, no settings-driven recompute, and nothing that ever re-applies its active
 * set, so there is no clobber to defend against and nothing to remember across turns. That the two
 * differ is the whole reason `ToolActivationPort` exists.
 *
 * The `sessionId` both `deferrable` and `activate` receive is unused: one factory is built per agent
 * spawn and the deferrable names are captured in the closure, so there is no per-session registry to
 * consult.
 */
function buildSubagentActivationPort(
  pi: ExtensionAPI,
  deferrableToolNames: readonly string[],
  mcpDescriptions: ReadonlyMap<string, McpToolMenuEntry> | undefined,
  directMcpGroups: ReadonlySet<string> | undefined,
  design: () => boolean,
  inert: ReadonlyMap<string, ToolGroupInertReason> | undefined,
  excluded: ReadonlyMap<string, ToolExclusion> | undefined,
): ToolActivationPort {
  // Groups come from the snapshot's menu facts (the descriptor's server), the same rule as the panel's
  // `deferrableToolsSnapshot()`. Computed once per spawn: this agent's universe is frozen.
  const mcpGroups = mcpGroupsOf(deferrableToolNames, mcpDescriptions);
  return {
    // One factory per spawn, so the agent's own universe IS the inventory — an agent is never offered
    // a group its own allowlist cannot reach. Fixed for the agent's lifetime by design: its allowlist
    // is frozen at spawn, unlike the panel's live config.
    //
    // MCP blurbs come from `mcpDescriptions`, the agent's frozen snapshot — NEVER from pi's registry.
    // `pi.getAllTools()` materializes `description` for every registered tool, ToolSearch included, so
    // reading it from inside ToolSearch's description getter re-enters that getter and recurses until
    // the stack blows. `buildDescription` renders these through `mcpInventoryLines`, which already
    // applies the whole sanitization contract (control-char flattening, 120-char blurb cap, over-long
    // names omitted rather than truncated) — this path must keep flowing through it rather than
    // formatting untrusted third-party text itself.
    inventory: () => ({ names: [...deferrableToolNames], ...(mcpDescriptions ? { mcpDescriptions } : {}) }),
    // No `pendingMcpServers`, deliberately: the panel's "its server is still connecting; try again in
    // a moment" hint would be a lie to a nested agent, whose descriptor set is frozen at spawn — a
    // server that connects later reaches the NEXT spawned agent, never this one. Note the freeze is
    // over the DESCRIPTOR SET, not over connectivity: a server that is merely still connecting but
    // already had cached descriptors at spawn IS in this universe and IS callable, because `callTool`
    // awaits `McpClientManager.ensureConnected`.
    deferrable: () => ({
      names: [...deferrableToolNames],
      loaded: new Set(pi.getActiveTools()),
      mcpGroups,
      ...(directMcpGroups?.size ? { directMcpGroups } : {}),
      ...(design() ? { design: true } : {}),
      inert: inert ?? new Map(),
      ...(excluded?.size ? { excluded } : {}),
      nested: true,
    }),
    // Additive only: pi diffs the active set around `execute`, and any REMOVAL forces its safe fallback
    // of resending the full active set.
    activate: (_sessionId, names) => pi.setActiveTools([...new Set([...pi.getActiveTools(), ...names])]),
  };
}

/** A subagent has no webview, so hook `systemMessage`(s) go to the transparency log. */
function logSubagentSystemMessages(messages: readonly string[]): void {
  for (const message of messages) log('[Hooks] subagent systemMessage: %s', message);
}

/** Build the per-subagent PreToolUse gate (Section 3.3). Notices are log-only — a subagent has no webview. */
function buildSubagentPreToolUseGate(
  deps: DispatchDeps,
  ctx: ExtensionContext,
  contextStash: PreToolUseContextStash,
): PreToolUseHookGate {
  const common = buildHookCommon(ctx);
  return {
    run: (event, signal) =>
      dispatchToolCall(deps, {
        common,
        toolName: mapPiToolName(event.toolName),
        toolInput: normalizeToolInput(event.toolName, event.input as Record<string, unknown>),
      }, signal),
    onDecision: (toolName, decision, reason) =>
      log('[Hooks] subagent PreToolUse %s for %s%s', decision, toolName, reason ? `: ${reason}` : ''),
    notify: logSubagentSystemMessages,
    stashContext: (toolCallId, context) => stashPreToolUseContext(contextStash, common.session_id, toolCallId, context),
  };
}

/** Register the configured subagent hooks (PostToolUse + SubagentStop). Fail-soft; never breaks teardown. */
function registerSubagentHooks(
  pi: ExtensionAPI,
  ctx: SubagentGateContext,
  deps: DispatchDeps,
  contextStash: PreToolUseContextStash,
): void {
  pi.on('tool_result', async (event, hookCtx) => {
    const preToolUseContext = takePreToolUseContext(contextStash, event.toolCallId);
    if (!deps.config.hasEntries('tool_result') && !preToolUseContext?.length) return undefined;
    try {
      return await buildToolResultPatch(deps, buildHookCommon(hookCtx), event, {
        ...(preToolUseContext?.length ? { preToolUseContext } : {}),
        notify: logSubagentSystemMessages,
        signal: ctx.stopSignal,
      });
    } catch (err) {
      log('[SubagentExtension] tool_result (PostToolUse) hook failed: %O', err);
      return undefined;
    }
  });

  // Kept on the per-segment event rather than moved to `agent_settled` with the dispatch below: the
  // sweep is idempotent, so the earlier cadence reclaims sooner and costs nothing.
  pi.on('agent_end', async (_event, hookCtx) => {
    clearSessionPreToolUseContext(contextStash, hookCtx.sessionManager.getSessionId());
  });

  // `agent_end` fires once per run segment, so a pi retry would report one subagent as finishing several
  // times. `agent_settled` fires once per run, and this pi instance serves exactly one subagent session,
  // so it marks that subagent's own completion. It carries no messages, so the transcript comes from the
  // session projection.
  pi.on('agent_settled', async (_event, hookCtx) => {
    if (!deps.config.hasEntries('subagent_end')) return;
    try {
      const { messages } = hookCtx.sessionManager.buildSessionProjection();
      await dispatchObserveOnly(
        deps,
        'subagent_end',
        hookCtx.cwd,
        buildAgentEndPayload(buildHookCommon(hookCtx), messages, { subagent: true, parentToolUseId: ctx.parentToolUseId }),
        ctx.stopSignal,
        hookCtx.sessionManager.getSessionId(),
      );
    } catch (err) {
      log('[SubagentExtension] subagent_end (SubagentStop) hook failed: %O', err);
    }
  });
}

/** Build a per-subagent extension factory whose `tool_call` hook inherits the parent's gate + mode. */
export function createSubagentExtensionFactory(ctx: SubagentGateContext): ExtensionFactory {
  return (pi) => {
    // First of every tool_result handler, the configured hooks' included, as in damocles-extension.ts.
    registerKnownSecretMasking(pi);
    // Nothing here is retired: `createSubagentSession` gives each spawn its own services and resource
    // loader, so this instance serves exactly one session and dies with it. A nested session is also
    // disposed directly, never through an `AgentSessionRuntime`, so pi never emits its shutdown event.

    // PreToolUse `additionalContext` awaiting delivery on its tool's result (keyed by toolCallId).
    const preToolUseContextStash = createPreToolUseContextStash();

    // Subagent/team sessions can inherit browser tools, so they must prune stale screenshots too
    // (this factory is the ONLY one they register — the main factory's handlers would not cover them).
    // btw sessions register the pruner directly via their inline factory in pi-session.ts.
    registerTurnEndImagePruning(pi);
    registerAgentStartImageReconcile(pi);
    registerStoppedToolResultMarker(pi);
    registerAbortSettledCallRecord(pi);
    registerWindDownErrorRecord(pi);
    registerGateDetails(pi);

    if (ctx.deferrableToolNames.length > 0) {
      try {
        pi.registerTool(
          ownDefinition(createToolSearchTool(buildSubagentActivationPort(pi, ctx.deferrableToolNames, ctx.mcpDescriptions, ctx.directMcpGroups, () => ctx.designScope?.() !== undefined, ctx.deferredInert, ctx.deferredExcluded))),
        );
      } catch (err) {
        log('[SubagentExtension] ToolSearch registration failed: %O', err);
      }
    }

    pi.on('tool_call', async (event, hookCtx) => {
      const preToolUse =
        ctx.hooks && ctx.hooks.config.hasEntries('tool_call')
          ? buildSubagentPreToolUseGate(ctx.hooks, hookCtx, preToolUseContextStash)
          : undefined;
      // `ExtensionAPI` exposes no tool definitions, so they are read from the session `createSubagentSession` bound
      const registry = registryOfSession(hookCtx.sessionManager);
      const gate: SubagentGateContext = { ...ctx, ownTool: (name) => ownedByDamocles(registry, name), toolDefinition: (name) => registry?.getToolDefinition(name) };
      try {
        return await runPermissionGate(event, gate, hookCtx.signal, ctx.parentToolUseId, preToolUse, { id: hookCtx.sessionManager.getSessionId(), recordsTerminated: true });
      } catch (err) {
        log('[SubagentExtension] permission gate threw for %s: %O', event.toolName, err);
        return gateErrorFallback();
      }
    });

    // A `tool_call` handler of another extension can block a call this gate allowed, so pi never executes it.
    pi.on('tool_execution_end', (event) => {
      ctx.shellCancel.releaseAdmitted(event.toolCallId);
    });

    if (ctx.hooks) registerSubagentHooks(pi, ctx, ctx.hooks, preToolUseContextStash);
  };
}
