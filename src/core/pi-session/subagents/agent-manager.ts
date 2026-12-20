/**
 * agent-manager.ts — Tracks subagents, background execution with a concurrency cap, steering, abort.
 *
 * Adapted from @tintinweb/pi-subagents `agent-manager.ts` (MIT, © 2026 tintinweb; see
 * THIRD-PARTY-NOTICES.md). Worktree isolation and group-join are dropped. Each subagent runs in its own
 * pi session file under the parent session's `subagents/` folder (see `agent-records.ts`), which is its
 * only message record and what a later resume reopens. The manager is a per-`PiSession` cross-turn
 * singleton, so `run_in_background` agents outlive the spawning turn. The per-spawn run orchestration
 * (prompt build, toolset resolution, session creation, stream bridge) is driven through an injected
 * `SubagentEngine` so model policy + budget rollup stay owned by PiSession.
 */

import type { ForgeToolsPort } from '../tools/forge-tools';
import { randomUUID } from 'node:crypto';
import type { TrustService } from '../../../platform/trust-service';
import type { Model, Api } from '@earendil-works/pi-ai';
import type { AgentSession, ExtensionFactory, SessionEntry, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { PermissionHandler } from '../../permission-handler';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import type { AgentStopReason, SteerTargetInfo } from '../../../shared/types/subagents';
import { buildRejectedResumePrompt, buildResumePrompt, withResumeNote, wrapSteerMessage, type UserAnswerNote } from '../../../shared/steer';
import { TEAM_CREATE_TOOL, TOOL_ASK_USER_QUESTION } from '../../../shared/tool-names';
import { log } from '../../logger';
import { effortBadgeApplies, PI_EXCLUDED_TOOLS } from '../pi-models';
import type { PiCreateSubagentSessionOptions } from '../folder-runtime';
import type { CheckpointBaselineGate, GatePermissionContext } from '../permission-gate';
import type { WorktreeIsolation } from '../worktree-isolation';
import type { DesignScope } from '../../design/design-write-rule';
import type { ArtifactGateScope } from '../../artifacts/artifact-write-rule';
import type { ChatMachine } from '../proven-shell';
import type { ShellCancelRegistry } from '../tools/shell-cancel-registry';
import type { DispatchDeps } from '../hooks';
import { deferredToolNames, loadableToolNames, nestedAgentToolNames } from '../tools/deferred-tools';
import { userScopeReach } from '../../user-scope';
import type { NestedMcpToolset } from '../tools/mcp-tools';
import { COMPASS_PI_TOOL_NAMES } from '../tools/compass-tools';
import { ARTIFACT_GROUP_TOOL_NAMES } from '../../artifacts/tools/artifact-tool-specs';
import { COMPASS_AGENT_PROMPT } from '../../compass/system-prompt';
import { AgentRegistry } from './agent-types';
import { buildAgentPrompt, buildPlanMechanismBlock, type PromptExtras } from './prompts';
import { detectEnv } from './env';
import { preloadSkills } from './skill-loader';
import { nestedLoadableToolNames, resolveAgentToolset, type NestedDesignGrant } from './agent-toolset';
import { DESIGN_PI_TOOL_NAMES } from '../../design/rule-set';
import { nestedDesignSection } from '../../design/guidance';
import {
  agentResultTextOnBranch,
  canResumeSubagent,
  deliveredBackgroundResults,
  findAgentFile,
  latestSubagentInvocations,
  readAgentFile,
  segmentForInvocation,
  subagentBranchIndex,
  subagentLatestState,
  terminalAgentStatus,
  toolCallArgumentsOnBranch,
  type AgentFile,
  type AgentInvocationData,
  type AgentSegmentData,
  type AgentStatusData,
  type LiveAgentStatus,
  type SubagentBranchIndex,
  type SubagentLatestState,
  type SubagentLaunchData,
} from '../agent-records';
import { DAMOCLES_AGENT_LAUNCH_ENTRY, DAMOCLES_AGENT_SEGMENT_ENTRY, DAMOCLES_AGENT_STATUS_ENTRY } from '../session-store/constants';
import { createSubagentExtensionFactory } from './subagent-extension-factory';
import { SubagentStreamBridge, buildAgentResultJson } from './subagent-stream-bridge';
import type { HistoryAgentMessage } from '../../../shared/types/content';
import { runSubagent } from './subagent-runner';
import { noticeWindDown } from '../wind-down-notice';
import { runLifecycleOf, trackRunLifecycle } from '../run-lifecycle';
import { agentFileHeldElsewhere, takeAgentFile, waitForAgentFile, type AgentFileOwner, type AgentFileStore } from '../agent-file-owner';
import type { AgentWindDown } from '../../../shared/types/wind-down';
import type { CostBilling } from '../../../shared/types/settings';
import { getStatusNote, recordOutcomeText } from './status-note';
import { addUsage, getLifetimeTotal } from './usage';
import { PLAN_AGENT_NAME, type AgentConfig, type AgentRecord, type PendingSteer, type SubagentType, type ThinkingLevel } from './types';
import { extractImages } from '../branch-text';
import { nestedRunError } from '../nested-call-failures';
import type { ImageBlock } from '../../../shared/types/content';
import { emptyAgentUsage, type AgentUsageTotals } from '../../../shared/usage-accounting';
import { sessionEffort, type EffortBadgeLevel } from '../../../shared/effort-badge';
import { DEFAULT_SUBAGENT_CONCURRENCY } from '../../../shared/types/constants';
import type { ToolExclusion, ToolGroupInertReason } from '../tools/inert-reason';

/** `randomUUID().slice(0, 17)`: 8 hex, dash, 4 hex, dash, the v4 version nibble and 2 hex. Keep the
 *  pattern in step with `newSubagentId`; ids reach `isSubagentId` from the model. */
const SUBAGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{2}$/;

function newSubagentId(): string {
  return randomUUID().slice(0, 17);
}

export function isSubagentId(id: string): boolean {
  return SUBAGENT_ID.test(id);
}

/**
 * Whether `record` ran the branch's latest invocation of its id. A record whose own invocation entry
 * failed to append still does while its `Agent` call is on the branch, because any later invocation of
 * the id would have replaced the record in the manager.
 */
function ranLatestInvocation(
  record: AgentRecord,
  branch: readonly SessionEntry[],
  index: SubagentBranchIndex,
  latest: ReadonlyMap<string, AgentInvocationData>,
): boolean {
  if (latest.get(record.id)?.toolCallId === record.toolCallId) return true;
  return !index.invocations.some((inv) => inv.toolCallId === record.toolCallId) && toolCallArgumentsOnBranch(branch, record.toolCallId) !== undefined;
}

/** Outcome of resolving a model for a spawn. */
export interface ResolvedSubagentModel {
  model?: Model<Api>;
  /** Short label for the card's model line (e.g. "haiku"), when known. */
  modelLabel?: string;
  thinkingLevel?: ThinkingLevel;
  /** Whether the model bills real dollars. Unset when unknown, so the card falls back to the panel's flag. */
  dollarBilled?: boolean;
  /** The charge is priced at the provider's own token rates (`CostBilling.estimatedCharge`). */
  estimatedCharge?: true;
  /** Set when resolution failed (out-of-scope / unauthed) — the spawn fails soft with this message. */
  error?: string;
}

/** Everything the manager needs to run one subagent, owned by PiSession (decoupled for testability). */
export interface SubagentEngine {
  cwd: string;
  /** Gates the project-scope skills an agent preloads from `cwd`. */
  trust: TrustService;
  registry: AgentRegistry;
  /** Settles once `registry` holds a load of the markdown agents no older than the call (`WorkspaceAgentRegistry.whenLoaded`). */
  registryLoaded: () => Promise<void>;
  createSession: (opts: PiCreateSubagentSessionOptions) => Promise<AgentSession>;
  forgetSession: (session: AgentSession) => void;
  permissionHandler: PermissionHandler;
  isPlanMode: () => boolean;
  /** The parent panel's checkpoint wait, so this agent's file changes never precede the parent turn's baseline. Absent when the panel takes no checkpoints. */
  checkpointBaseline?: CheckpointBaselineGate;
  /** D62: the parent chat's isolation, which its agents share because they run in its folder. */
  worktreeIsolation?: () => WorktreeIsolation | undefined;
  /** A design chat's posture (PD-25), which its agents inherit: the write rule, the shell block, the browser read set. */
  designScope?: () => DesignScope | undefined;
  /** The parent chat's artifact scope, which its agents write under: the parent's own folder and project. */
  artifactScope?: () => ArtifactGateScope;
  /** The artifacts section for an agent that can load the group, naming only the tools among `held` (`SessionArtifacts.agentPromptSection`); undefined while the chat writes no artifacts. */
  artifactsSection?: (held: readonly string[]) => string | undefined;
  /** An append-mode agent's view of the parent chat's linked designs (`nestedDesignLinkSection`); undefined when it links none. */
  designLinkSection?: () => string | undefined;
  /** The machine the parent chat's tools run on, which its agents' tools run on too. */
  machine?: ChatMachine;
  /** The chat's served roots and granted folders: its agents' browser opens use and add to the chat's grants. */
  browserFiles?: GatePermissionContext['browserFiles'];
  /** Present while the panel is a design chat: its subagents get its verification tools, and their answers become its decisions. */
  nestedDesign?: () => NestedDesignGrant | undefined;
  /** The chat's GitHub and GitLab tools, whose target and card the gate resolves for this agent's calls too. */
  forgeTools?: ForgeToolsPort;
  /** The gate's cancel handle for one agent, delivering a note to that agent as its shell tools do. */
  shellCancelFor: (agentId: string) => ShellCancelRegistry;
  postMessage: (message: ExtensionToWebviewMessage) => void;
  /** The parent panel's effective system prompt (for append-mode agents). */
  getParentSystemPrompt: () => string;
  /** The parent panel's session id, which the webview keys streamed subagent events by. */
  getParentSessionId: () => string;
  /** The parent session's `subagents/` folder, where each subagent's pi session file is created. */
  subagentStoreDir: () => string;
  /** Append a `damocles-agent-invocation` entry to the parent session. Called before the agent starts. */
  recordInvocation: (data: AgentInvocationData) => void;
  /** The parent session's current branch: the only index of the agents this conversation invoked. */
  parentBranch: () => readonly SessionEntry[];
  /** Throw the resume error unless the model recorded in the agent session file at `path` is usable. */
  assertResumableModel: (path: string, agentId: string) => Promise<void>;
  /** The parent panel's full active tool-name set (for `*`/general-purpose agents). */
  parentFullToolNames: () => string[];
  /** Build the subagent's customTools (Edit, PowerShell, Task tools, memory/compass/browser) — NOT the
   *  subagent tools — TOGETHER WITH its frozen MCP snapshot, in ONE call. `agentId` binds this
   *  subagent's browser tools to its OWN isolated tab scope AND owns its MCP elicitation dialogs in the
   *  parent panel; `agentName` is what those dialogs are attributed to (untrusted — sanitized where it
   *  is captured, not here); `mcpDisallowed` is the agent's `disallowed_tools` (exact-case) subtracted
   *  from the MCP grant.
   *
   *  One call, not two: the returned `customTools` already contains `mcp.tools`, so the `tools:` names
   *  and the definitions behind them come from a single read and cannot diverge. Two reads is the bug
   *  this shape exists to prevent — an `mcp__*` name reaching `tools:` with no matching definition is
   *  dropped by pi SILENTLY (no error, no warning, no log). */
  buildAgentToolset: (input: {
    agentId: string;
    agentName: string;
    mcpDisallowed: ReadonlySet<string>;
    /** The `Agent` call that started this run, which the agent's question card is attributed to. */
    parentToolUseId: string;
    /** The agent's own model, read from its live session at call time, since a reopened run resolves none before it opens. */
    model: () => Model<Api> | undefined;
    /** The design tools the agent resolved from a design chat's grant; empty elsewhere. */
    designTools: readonly string[];
    /** The user answered the agent's questions; the notes open its result. */
    answered: (notes: readonly UserAnswerNote[]) => void;
  }) => {
    customTools: ToolDefinition[];
    mcp: NestedMcpToolset;
  };
  /** Dispose this subagent's browser tab scope on completion. `closeTabs` closes its tabs only on
   *  SUCCESS; errored/stopped subagents keep their tabs open for inspection. Required: every subagent
   *  binds browser tools to a scope, so failing to wire the matching teardown leaks tabs. A manager
   *  running without a browser service supplies a no-op explicitly. */
  disposeBrowserScope: (agentId: string, closeTabs: boolean) => void;
  /** Withdraw this subagent's in-flight MCP elicitation dialogs from the parent panel at its settle
   *  point. Required for the same reason as `disposeBrowserScope`: every subagent's MCP tools are
   *  handed an attributed dialog bridge, so a missing teardown strands a modal naming a dead agent and
   *  hangs whatever is awaiting it. A manager running without a UI bridge supplies a no-op explicitly. */
  cancelAgentDialogs: (agentId: string) => void;
  /** Resolve a spawn's model per §4.9 (config.model > Explore selection > parent session model). */
  resolveModel: (input: { agentConfig: AgentConfig }) => ResolvedSubagentModel;
  /** How a pi model bills, for a reopened session whose model the runtime restored. */
  modelBilling: (model: Model<Api>) => CostBilling;
  /** Roll a subagent cost delta (USD) into the panel's budget meter. */
  onSubagentCost: (costDeltaUsd: number) => void;
  /** A run was created or settled, so `hasUnsettledRuns()` may have changed. */
  onRunsChanged: () => void;
  /** Configured-hooks dispatch deps (US-008) — fires PreToolUse/PostToolUse/subagent_end for this subagent. */
  getHooksDispatch?: () => DispatchDeps | undefined;
  /** The panel's built-in deferred groups with no eligible tool, with why, read at spawn. */
  deferredInert?: () => ReadonlyMap<string, ToolGroupInertReason>;
  /** The panel's built-in deferred tools excluded by name, with why, read at spawn. */
  deferredExcluded?: () => ReadonlyMap<string, ToolExclusion>;
}

/** A spawn as the `Agent` call asks for it. `toolCallId` is the spawning `Agent` tool-call id (the webview subagent-card key). */
export interface SpawnCall {
  kind: 'spawn';
  type: SubagentType;
  prompt: string;
  description: string;
  toolCallId: string;
  /** The call's `run_in_background`; omitted, the agent template's default applies. */
  runInBackground?: boolean;
  /** The `Agent` call's abort signal: it stops the wait before the spawn, and a foreground agent with the parent turn. */
  signal?: AbortSignal;
}

/** A spawn past its checks, as the queue holds it. */
interface SpawnRequest {
  kind: 'spawn';
  type: SubagentType;
  prompt: string;
  description: string;
  toolCallId: string;
  runInBackground: boolean;
  /** Parent abort signal (foreground spawn only) — aborts this subagent when the parent turn does. */
  signal?: AbortSignal;
}

/** Continue an interrupted subagent under its own id. `toolCallId` is the resuming `Agent` call. */
export interface ResumeRequest {
  kind: 'resume';
  agentId: string;
  message?: string;
  toolCallId: string;
  /** Parent abort signal. Bound only when the resumed agent runs in the foreground. */
  signal?: AbortSignal;
}

/** A subagent this branch invoked, read from the branch and its file rather than from the manager. */
export interface BranchAgent {
  state: SubagentLatestState;
  file: AgentFile | null;
  /** The status entry of the latest invocation's segment. */
  status?: AgentStatusData;
  /** The latest invocation's result as the branch holds it: its results injection, else its foreground `Agent` result. */
  branchResult?: string;
}

/** A validated resume: the agent file to reopen, or null to re-run it fresh from `launch`. */
export interface ResumeTarget {
  agentId: string;
  path: string | null;
  launch: SubagentLaunchData;
  /** Who rejected the call its stopped run ended on, when a rejection stopped it. */
  rejectedBy?: 'user' | 'hook';
}

/** What the queue holds and a start runs: a spawn, or a resume that already passed validation. */
type RunSpec = SpawnRequest | (ResumeRequest & { target: ResumeTarget });

interface QueuedRun {
  id: string;
  spec: RunSpec;
  bridge: SubagentStreamBridge;
}

function runType(spec: RunSpec): SubagentType {
  return spec.kind === 'spawn' ? spec.type : spec.target.launch.agentType;
}

function runInBackground(spec: RunSpec): boolean {
  return spec.kind === 'spawn' ? spec.runInBackground : spec.target.launch.background;
}

/** The system prompt, toolset and gate factory for one run, rebuilt from the current template and mode. */
interface PreparedRun {
  systemPrompt: string;
  eligibleToolNames: string[];
  directMcpToolNames: string[];
  customTools: ToolDefinition[];
  extensionFactory: ExtensionFactory;
}

async function deliverSteer(session: AgentSession, steer: PendingSteer): Promise<void> {
  await (steer.images ? session.steer(steer.text, extractImages(steer.images)) : session.steer(steer.text));
}

function stillActiveError(id: string, status: string): Error {
  return new Error(`Subagent "${id}" is still ${status}; steer it with SteerSubagent or read it with GetSubagentResult.`);
}

function alreadyResumingError(id: string): Error {
  return new Error(`Subagent "${id}" is already being resumed by another Agent call; wait for that call's result.`);
}

function notResumableError(id: string, state: Pick<SubagentLatestState, 'status' | 'stopReason'>): Error {
  if (state.status === 'stopped' && state.stopReason === 'budget') {
    return new Error(`Subagent "${id}" was stopped by the budget limit and cannot be resumed.`);
  }
  if (state.status === 'stopped' && state.stopReason === 'reset') {
    return new Error(`Subagent "${id}" was stopped when its conversation was cleared and cannot be resumed.`);
  }
  return new Error(`Subagent "${id}" finished with status "${state.status}"; only interrupted or failed agents can be resumed.`);
}

function unknownResumeError(id: string): Error {
  return new Error(`No interrupted subagent "${id}" in this conversation.`);
}

export class AgentManager {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly bridges = new Map<string, SubagentStreamBridge>();
  private readonly engine: SubagentEngine;
  private maxConcurrent: number;
  private readonly queue: QueuedRun[] = [];
  /** Ids claimed by a resume between validation and the resumed record being tracked. */
  private readonly resuming = new Set<string>();
  /** Total concurrent subagents (foreground + background) that have started — capped at maxConcurrent. */
  private running = 0;
  /** Resolves each record's lifetime `promise` exactly once at its terminal state. Created at spawn so a
   *  spawn that never reaches `startRecord` (queued, then aborted) still settles its awaiters. */
  // Keyed by record: a resume reuses the id while the stopped run it replaces may still be settling.
  private readonly doneResolvers = new Map<AgentRecord, (text: string) => void>();
  private disposed = false;
  /** Bumped by `abortAll`, so a resume that was validating across an ESC, reset or dispose never starts. */
  private abortEpoch = 0;

  constructor(engine: SubagentEngine, maxConcurrent: number = DEFAULT_SUBAGENT_CONCURRENCY) {
    this.engine = engine;
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  setMaxConcurrent(n: number): void {
    this.maxConcurrent = Math.max(1, n);
    this.drainQueue();
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  getRecord(id: string): AgentRecord | undefined {
    return this.agents.get(id);
  }

  /** The tracked subagent whose latest invocation is the `Agent` call `toolCallId`; its prompts carry that id. */
  agentIdOfToolCall(toolCallId: string): string | undefined {
    for (const record of this.agents.values()) if (record.toolCallId === toolCallId) return record.id;
    return undefined;
  }

  /** The tracked record's status, tied to the invocation it ran for. */
  liveStatus(id: string): LiveAgentStatus | undefined {
    const record = this.agents.get(id);
    if (!record) return undefined;
    return { toolCallId: record.toolCallId, status: record.status, ...(record.stopReason ? { stopReason: record.stopReason } : {}) };
  }

  /** The currently running + queued subagents, for the `/steer` second-stage picker. */
  listActive(): SteerTargetInfo[] {
    return [...this.agents.values()]
      .filter((r) => r.status === 'running' || r.status === 'queued')
      .map((r) => ({
        kind: 'subagent' as const,
        id: r.id,
        agentType: r.type,
        description: r.description,
        status: r.status as 'running' | 'queued',
        isBackground: r.background ?? false,
      }));
  }

  /** Settles as `SubagentEngine.registryLoaded` does; the `Agent` tool's description reads the registry after. */
  whenAgentsLoaded(): Promise<void> {
    return this.engine.registryLoaded();
  }

  /** The spawnable agent types (name + description) for the `Agent` tool's `subagent_type` advertisement. */
  getSpawnableAgents(): { name: string; description: string }[] {
    return this.engine.registry.getAvailableConfigs().map((c) => ({ name: c.name, description: c.description }));
  }

  /**
   * Effective background flag for a spawn. An explicit `run_in_background` on the `Agent` call always
   * wins; when omitted, the agent template's frontmatter default (`run_in_background:`) applies, else
   * foreground. Resolved here (not in the tool) because the sync-vs-async branch is chosen before spawn.
   */
  resolveRunInBackground(type: SubagentType, paramValue: boolean | undefined): boolean {
    if (paramValue !== undefined) return paramValue;
    return this.engine.registry.getAgentConfig(type)?.runInBackground ?? false;
  }

  /**
   * Spawn a subagent once `SubagentEngine.registryLoaded` settles, through the single concurrency cap.
   * Returns once it is running or queued; await `record.promise` for the result. Throws, recording
   * nothing, when the call's signal, an ESC, a reset or a dispose stopped it during that wait, or when
   * the type is not one the registry can spawn.
   */
  async spawn(call: SpawnCall): Promise<AgentRecord> {
    const epoch = this.abortEpoch;
    await this.registryLoadedOrAborted(call.signal);
    if (this.disposed || epoch !== this.abortEpoch || call.signal?.aborted) {
      throw new Error(`The "${call.type}" agent was stopped before it started.`);
    }
    if (!this.engine.registry.isValidType(call.type)) {
      throw new Error(`"${call.type}" is not a subagent type this chat can start. The available types are: ${this.engine.registry.getAvailableTypes().join(', ')}.`);
    }
    const { signal, runInBackground: requested, ...rest } = call;
    const background = this.resolveRunInBackground(call.type, requested);
    const id = newSubagentId();
    this.engine.recordInvocation({ kind: 'subagent', id, toolCallId: call.toolCallId, resume: false });
    return this.enqueueOrStart(id, { ...rest, runInBackground: background, ...(signal && !background ? { signal } : {}) });
  }

  /** Settles when `SubagentEngine.registryLoaded` does, or as `signal` aborts. */
  private async registryLoadedOrAborted(signal: AbortSignal | undefined): Promise<void> {
    if (!signal) return this.engine.registryLoaded();
    if (signal.aborted) return;
    let onAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([this.engine.registryLoaded(), aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Continue an interrupted subagent under its own id, through the same queue and cap as a spawn. Returns
   * once it is running or queued; await `record.promise` for the result. Throws the validation errors
   * verbatim.
   */
  async resume(request: ResumeRequest): Promise<AgentRecord> {
    const epoch = this.abortEpoch;
    const target = await this.resolveResume(request.agentId);
    try {
      if (this.disposed || epoch !== this.abortEpoch) {
        throw new Error(`The resume of subagent "${target.agentId}" was stopped before it started; it can still be resumed.`);
      }
      this.engine.recordInvocation({ kind: 'subagent', id: target.agentId, toolCallId: request.toolCallId, resume: true });
      const { signal, ...rest } = request;
      return this.enqueueOrStart(target.agentId, { ...rest, target, ...(signal && !target.launch.background ? { signal } : {}) });
    } finally {
      this.resuming.delete(target.agentId);
    }
  }

  /**
   * Validate a resume and claim the id. The claim is taken before the first `await`, so of two parallel
   * resumes of one id only the first gets past it. It is released on failure here, or by `resume` once
   * the resumed record is tracked as running or queued.
   */
  private async resolveResume(agentId: string): Promise<ResumeTarget> {
    if (!isSubagentId(agentId)) throw new Error(`"${agentId}" is not a valid subagent id.`);
    const branch = this.engine.parentBranch();
    const index = subagentBranchIndex(branch);
    if (!index.invocations.some((inv) => inv.id === agentId)) throw unknownResumeError(agentId);
    if (this.resuming.has(agentId)) throw alreadyResumingError(agentId);
    const existing = this.agents.get(agentId);
    if (existing && (existing.status === 'running' || existing.status === 'queued')) throw stillActiveError(agentId, existing.status);
    this.resuming.add(agentId);
    try {
      // A stopped run may still be winding down and appending to its file.
      await existing?.promise;
      const path = await findAgentFile(this.engine.subagentStoreDir(), agentId);
      const file = path ? await readAgentFile(path) : null;
      const state = subagentLatestState(index, agentId, file, this.liveStatus(agentId));
      if (!state) throw unknownResumeError(agentId);
      if (state.status === 'running' || state.status === 'queued') throw stillActiveError(agentId, state.status);
      if (!canResumeSubagent(state)) throw notResumableError(agentId, state);
      // Before the launch is rebuilt, whose background default the registry holds.
      await this.engine.registryLoaded();
      let launch: SubagentLaunchData;
      if (file) {
        if (file.launch.kind !== 'subagent') throw unknownResumeError(agentId);
        launch = file.launch;
      } else {
        launch = this.launchFromSpawnCall(agentId, branch, index, state, existing?.background);
      }
      if (!this.engine.registry.getAgentConfig(launch.agentType) || !this.engine.registry.isValidType(launch.agentType)) {
        throw new Error(`Subagent "${agentId}" was a "${launch.agentType}" agent, which is no longer available.`);
      }
      if (agentFileHeldElsewhere(path ? { kind: 'reopen', path, agentId } : { kind: 'file', dir: this.engine.subagentStoreDir(), id: agentId })) {
        throw new Error(`Subagent "${agentId}" cannot be resumed yet: its session file is still open in another Damocles window, whose stopped run has not finished. Wait for that run to stop or close that window, then resume it again.`);
      }
      if (path) await this.engine.assertResumableModel(path, agentId);
      const rejectedBy = state.status !== 'stopped' ? undefined
        : state.stopReason === 'denied' ? 'user' : state.stopReason === 'hookDenied' ? 'hook' : undefined;
      return { agentId, path, launch, ...(rejectedBy ? { rejectedBy } : {}) };
    } catch (err) {
      this.resuming.delete(agentId);
      throw err;
    }
  }

  /** Rebuild the launch of an agent that stopped before its task was committed, so it has no file, from the
   *  arguments of the `Agent` call that spawned it. */
  private launchFromSpawnCall(
    agentId: string,
    branch: readonly SessionEntry[],
    index: SubagentBranchIndex,
    state: SubagentLatestState,
    liveBackground: boolean | undefined,
  ): SubagentLaunchData {
    const args = state.spawn ? toolCallArgumentsOnBranch(branch, state.spawn.toolCallId) : undefined;
    const description = args?.['description'];
    const prompt = args?.['prompt'];
    const agentType = args?.['subagent_type'];
    if (!state.spawn || typeof description !== 'string' || typeof prompt !== 'string' || typeof agentType !== 'string') {
      throw unknownResumeError(agentId);
    }
    const requested = args?.['run_in_background'];
    const spawnDetails = index.toolDetails.get(state.spawn.toolCallId);
    const background =
      liveBackground ??
      (spawnDetails ? spawnDetails.status === 'async_launched' : this.resolveRunInBackground(agentType, typeof requested === 'boolean' ? requested : undefined));
    return {
      agentId,
      kind: 'subagent',
      agentType,
      description,
      prompt,
      background,
    };
  }

  /** Create a record and either start it (slot free) or queue it (at the cap). */
  private enqueueOrStart(id: string, spec: RunSpec): AgentRecord {
    const willQueue = this.running >= this.maxConcurrent;
    const record = this.newRecord(id, spec, willQueue);
    this.agents.set(id, record);
    this.engine.onRunsChanged();
    const bridge = this.createBridge(id, record, spec);
    // Announced before the record can wait in the queue, so its card holds the id a stop names from the start.
    bridge.start();
    if (willQueue) {
      this.queue.push({ id, spec, bridge });
      this.postQueued(record, true);
    } else {
      this.startRecord(id, record, spec, bridge);
    }
    return record;
  }

  private createBridge(id: string, record: AgentRecord, spec: RunSpec): SubagentStreamBridge {
    const type = runType(spec);
    const bridge = new SubagentStreamBridge({
      parentToolUseId: spec.toolCallId,
      agentId: id,
      agentType: this.engine.registry.getAgentConfig(type)?.name ?? type,
      isBackground: runInBackground(spec),
      description: record.description,
      ...(spec.kind === 'resume' ? { resumedFrom: id } : {}),
      getSessionId: this.engine.getParentSessionId,
      postMessage: this.engine.postMessage,
      onUsage: (usage) => this.rollCost(record, usage),
      runAborted: (session) => runLifecycleOf(session).runAborted,
    });
    this.bridges.set(id, bridge);
    return bridge;
  }

  /** Whether a run created here has not settled yet, queued and stopped-but-winding-down runs included. */
  hasUnsettledRuns(): boolean {
    return this.doneResolvers.size > 0;
  }

  /**
   * Steer a running subagent. Returns a status the SteerSubagent tool reports back. The message is
   * tagged with the priority marker before injection so the subagent (guided by its system prompt)
   * treats it as an absolute-priority override of its current task, not an optional note. Applies to
   * both user (`/steer`) and model (`SteerSubagent`) steers — the single delivery chokepoint.
   */
  async steer(id: string, message: string, images?: ImageBlock[]): Promise<'steered' | 'queued' | 'not-found' | 'finished' | 'failed'> {
    const record = this.agents.get(id);
    if (!record) return 'not-found';
    const wrapped = { text: wrapSteerMessage(message), ...(images?.length ? { images } : {}) };
    if (record.status === 'queued') {
      (record.pendingSteers ??= []).push(wrapped);
      return 'queued';
    }
    if (record.status !== 'running') return 'finished';
    if (record.session) {
      // pi settles the task's own run, which takes no more messages and is its last.
      if (record.prompted && record.run?.settling) return 'finished';
      try {
        await deliverSteer(record.session, wrapped);
      } catch (err) {
        log('[AgentManager] steer failed for %s: %O', id, err);
        return 'failed';
      }
      // The run() completion path can settle this record while steer() is in flight; a message handed to
      // an already-finished turn was never processed, so report 'finished' (no chip/parent-note is owed).
      if (record.status !== 'running') return 'finished';
      return 'steered';
    }
    (record.pendingSteers ??= []).push(wrapped);
    return 'queued';
  }

  /**
   * A subagent read from the parent branch and its file, whether or not this manager holds it. Null for
   * a malformed id or one this branch never invoked, even when a file with that id exists.
   */
  async readBranchAgent(id: string): Promise<BranchAgent | null> {
    if (!isSubagentId(id)) return null;
    const branch = this.engine.parentBranch();
    const index = subagentBranchIndex(branch);
    if (!index.invocations.some((inv) => inv.id === id)) return null;
    const path = await findAgentFile(this.engine.subagentStoreDir(), id);
    const file = path ? await readAgentFile(path) : null;
    const state = subagentLatestState(index, id, file, this.liveStatus(id));
    if (!state) return null;
    const status = file ? segmentForInvocation(file, state.latest)?.status : undefined;
    const branchResult = index.injected.get(state.latest.toolCallId)?.result ?? agentResultTextOnBranch(branch, state.latest.toolCallId);
    return { state, file, ...(status ? { status } : {}), ...(branchResult !== undefined ? { branchResult } : {}) };
  }

  /**
   * The tracked record of `id` when it ran this branch's latest invocation of `id`. A record from another
   * branch is never answered for, so the model reaches only agents its own conversation invoked.
   */
  branchRecord(id: string): AgentRecord | undefined {
    const record = this.agents.get(id);
    if (!record) return undefined;
    const branch = this.engine.parentBranch();
    const index = subagentBranchIndex(branch);
    return ranLatestInvocation(record, branch, index, latestSubagentInvocations(index)) ? record : undefined;
  }

  /** Whether any background subagent is still running or queued. */
  hasPendingBackground(): boolean {
    for (const r of this.agents.values()) {
      if (r.background && (r.status === 'running' || r.status === 'queued')) return true;
    }
    return false;
  }

  /** Await every running/queued background subagent to a terminal state (re-checks as the queue drains,
   *  so a queued agent that starts mid-wait is also awaited). Settles on abort too (deferreds resolve). */
  async waitForBackground(): Promise<void> {
    while (true) {
      const pending = [...this.agents.values()]
        .filter((r) => r.background && (r.status === 'running' || r.status === 'queued'))
        .map((r) => r.promise)
        .filter((p): p is Promise<string> => p !== undefined);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  /** Settles once every tracked run has finished writing its session file, including runs `abortAll`
   *  has marked stopped but that are still winding down. Call before `clearCompleted` drops them. */
  whenRunsSettled(): Promise<void> {
    const runs = [...this.agents.values()].map((r) => r.promise).filter((p): p is Promise<string> => p !== undefined);
    return Promise.allSettled(runs).then(() => undefined);
  }

  /**
   * Background records whose result this branch was never handed: terminal, not discarded, the agent's
   * latest invocation on the branch, and not in D(branch). Every push path delivers exactly these.
   */
  deliverableLive(): AgentRecord[] {
    const finished = [...this.agents.values()].filter(
      (r) => r.background && r.status !== 'running' && r.status !== 'queued' && !r.discarded,
    );
    if (finished.length === 0) return [];
    const branch = this.engine.parentBranch();
    const index = subagentBranchIndex(branch);
    const delivered = deliveredBackgroundResults(index);
    const latest = latestSubagentInvocations(index);
    return finished.filter((r) => ranLatestInvocation(r, branch, index, latest) && !delivered.has(r.toolCallId));
  }

  private newRecord(id: string, spec: RunSpec, queued: boolean): AgentRecord {
    const record: AgentRecord = {
      id,
      type: runType(spec),
      description: spec.kind === 'spawn' ? spec.description : spec.target.launch.description,
      status: queued ? 'queued' : 'running',
      toolUses: 0,
      startedAt: Date.now(),
      abortController: new AbortController(),
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
      usage: emptyAgentUsage(),
      compactionCount: 0,
      toolCallId: spec.toolCallId,
      background: runInBackground(spec),
    };
    // The executor runs synchronously, so the resolver is registered before this returns.
    record.promise = new Promise<string>((resolve) => this.doneResolvers.set(record, resolve));
    return record;
  }

  /** Resolve a record's lifetime promise once, with its final result text. No-op if already settled. */
  private settleDone(record: AgentRecord, text: string): void {
    const resolve = this.doneResolvers.get(record);
    if (!resolve) return;
    this.doneResolvers.delete(record);
    resolve(text);
    this.engine.onRunsChanged();
  }

  /** Begin running a subagent record (immediate spawn or queue drain). */
  private startRecord(id: string, record: AgentRecord, spec: RunSpec, bridge: SubagentStreamBridge): void {
    const wasQueued = record.status === 'queued';
    record.status = 'running';
    record.startedAt = Date.now();
    this.running++;
    if (wasQueued) this.postQueued(record, false);

    const type = runType(spec);
    const background = runInBackground(spec);
    const config = this.engine.registry.getAgentConfig(type);

    // A resume validates across awaits and a spawn can wait in the queue, so the parent signal may
    // already have fired. Finish without running: pi ignores a session abort that precedes prompt().
    if (spec.signal?.aborted) {
      this.abort(id, 'user');
      this.afterComplete(id, record, bridge);
      return;
    }

    // Forward the parent foreground signal into this record's controller.
    let detachParent: (() => void) | undefined;
    if (spec.signal) {
      // ESC, budget, reset and dispose all call abortAll with their reason before the turn aborts.
      const onParentAbort = () => this.abort(id, 'user');
      spec.signal.addEventListener('abort', onParentAbort, { once: true });
      detachParent = () => spec.signal?.removeEventListener('abort', onParentAbort);
    }

    // Reject an unknown or explicitly-disabled type with a distinct error rather than silently running
    // it as general-purpose (which would hand a disabled/hallucinated agent the full toolset).
    if (!config || !this.engine.registry.isValidType(type)) {
      this.finalizeError(id, record, bridge, `Unknown or disabled subagent type "${type}".`, detachParent);
      return;
    }

    // A reopened session runs on the model its file recorded, which the runtime resolves.
    const reopening = spec.kind === 'resume' && spec.target.path !== null;
    const resolved: ResolvedSubagentModel = reopening
      ? {
          ...(spec.target.launch.modelLabel ? { modelLabel: spec.target.launch.modelLabel } : {}),
          ...(spec.target.launch.dollarBilled !== undefined ? { dollarBilled: spec.target.launch.dollarBilled } : {}),
          ...(spec.target.launch.estimatedCharge === true ? { estimatedCharge: true } : {}),
        }
      : this.engine.resolveModel({ agentConfig: config });
    bridge.emitModel(resolved.modelLabel);
    if (config.filePath) bridge.emitTemplate(config.filePath);

    if (resolved.error) {
      this.finalizeError(id, record, bridge, resolved.error, detachParent);
      return;
    }

    if (background) this.emitBackgroundTaskStarted(record);

    void this.run(record, spec, config, resolved, bridge)
      .catch((err) => {
        if (record.status !== 'stopped') record.status = 'error';
        record.error = nestedRunError(record.session, err);
        record.completedAt ??= Date.now();
      })
      .finally(() => {
        detachParent?.();
        this.afterComplete(id, record, bridge);
      });
  }

  /**
   * The system prompt, toolset and gate factory for one run. Built from the agent template and the
   * panel as they are now, so a resumed agent picks up template edits and the current permission mode.
   */
  private async prepareRun(record: AgentRecord, config: AgentConfig, parentToolUseId: string): Promise<PreparedRun> {
    const env = detectEnv(this.engine.cwd);
    // Resolve the toolset BEFORE building the prompt: the prompt is capability-gated on what the agent
    // actually ends up holding, so the resolved set is an input to the prompt and not the other way
    // round. Nothing between them reads the prompt, so the order is free to be this way.
    const parentNames = this.engine.parentFullToolNames();
    const grant = this.engine.nestedDesign?.();
    const designChat = this.engine.designScope?.() !== undefined;
    const toolset = resolveAgentToolset(config, parentNames, { designChat, grant });
    const designTools = toolset.names.filter((n) => DESIGN_PI_TOOL_NAMES.has(n));
    const extras: PromptExtras = {};
    if (grant) {
      extras.designBlock = nestedDesignSection(grant.folder, designTools, grant.designerTools, {
        writes: !toolset.readOnly,
        asks: toolset.names.includes(TOOL_ASK_USER_QUESTION),
      });
    }
    const designLinkBlock = this.engine.designLinkSection?.();
    if (designLinkBlock) extras.designLinkBlock = designLinkBlock;
    if (Array.isArray(config.skills)) {
      const loaded = await preloadSkills(config.skills, this.engine.cwd, {
        includeProjectScope: this.engine.trust.isTrusted(this.engine.cwd),
      });
      if (loaded.length > 0) extras.skillBlocks = loaded;
    }
    // Gate on the agent's own CAPABILITY, never the workspace flag: a `tools: *` agent inherits Compass
    // while Explore/Plan's allowlist excludes it even when enabled, so a flag check would brief two
    // agents on tools they cannot call. Membership also self-maintains — no second list to sync.
    if (toolset.names.some((n) => COMPASS_PI_TOOL_NAMES.includes(n))) extras.compassBlock = COMPASS_AGENT_PROMPT;
    if (!toolset.readOnly) extras.writesFiles = true;
    // The Plan agent assigns mechanisms the PARENT will execute, so the team rung is gated on the
    // parent's capability, not this agent's: no subagent can call `create_team` itself. Matched
    // case-insensitively because `AgentRegistry` resolves a spawn that way, so a user `plan.md` takes
    // the role and must take the block with it.
    if (config.name.toLowerCase() === PLAN_AGENT_NAME.toLowerCase()) {
      extras.planMechanismBlock = buildPlanMechanismBlock(parentNames.includes(TEAM_CREATE_TOOL));
    }
    // Bind this subagent's browser tools to its OWN tab scope (keyed by record.id) so concurrent
    // subagents never clobber one another or the primary/main tab.
    //
    // ONE call for customTools AND the MCP snapshot. They used to be derived independently, which let
    // an `mcp__*` name reach `tools:` with no matching definition — pi registers a name only from a
    // definition and drops the mismatch with no error, no warning and no log. A single
    // call is what makes the two structurally incapable of disagreeing.
    const { customTools, mcp } = this.engine.buildAgentToolset({
      agentId: record.id,
      agentName: config.name,
      mcpDisallowed: toolset.mcpDisallowed,
      parentToolUseId,
      model: () => record.session?.model,
      designTools,
      answered: (notes) => {
        if (notes.length > 0) (record.userAnswers ??= []).push(...notes);
      },
    });
    // The agent's whole ELIGIBLE set, composed once and used for both `tools:` and the deferrable set.
    // `deferredToolNames` INTERSECTS its first argument with the deferrable universe, so an `mcp__*`
    // name reaches the ToolSearch port only if it is in this array — `toolset.names` alone has every
    // `mcp__*` stripped and would yield an empty MCP inventory while the runtime still held those tools
    // inactive (it derives its own baseline from `tools:`). One array for both makes
    // `deferrable ⊆ tools:` true by construction rather than by two call sites agreeing; `tools:` then
    // leaves out the built-in deferred tools the agent can never load.
    const allToolNames = [...toolset.names, ...mcp.names];
    const deferrableToolNames = nestedLoadableToolNames(loadableToolNames(deferredToolNames(allToolNames, mcp.deferrable), userScopeReach(), designChat));
    const eligibleToolNames = nestedAgentToolNames(allToolNames, deferrableToolNames);
    // Gated on what its ToolSearch can load, as `compassBlock` is on what it holds.
    if (deferrableToolNames.some((n) => ARTIFACT_GROUP_TOOL_NAMES.includes(n))) {
      const artifactsBlock = this.engine.artifactsSection?.(eligibleToolNames);
      if (artifactsBlock) extras.artifactsBlock = artifactsBlock;
    }
    const systemPrompt = buildAgentPrompt(config, this.engine.cwd, env, this.engine.getParentSystemPrompt(), extras);
    const hooksDispatch = this.engine.getHooksDispatch?.();
    const extensionFactory = createSubagentExtensionFactory({
      permissionHandler: this.engine.permissionHandler,
      isPlanMode: this.engine.isPlanMode,
      ...(this.engine.checkpointBaseline ? { checkpointBaseline: this.engine.checkpointBaseline } : {}),
      ...(this.engine.worktreeIsolation ? { worktreeIsolation: this.engine.worktreeIsolation } : {}),
      ...(this.engine.designScope ? { designScope: this.engine.designScope } : {}),
      ...(this.engine.artifactScope ? { artifactScope: this.engine.artifactScope } : {}),
      ...(this.engine.machine ? { machine: this.engine.machine } : {}),
      ...(this.engine.browserFiles ? { browserFiles: this.engine.browserFiles } : {}),
      ...(this.engine.forgeTools ? { forgeTools: this.engine.forgeTools } : {}),
      shellCancel: this.engine.shellCancelFor(record.id),
      postMessage: this.engine.postMessage,
      showGateDetails: (toolUseId, metadata) => this.engine.postMessage({ type: 'toolMetadata', toolUseId, metadata }),
      // An agent with no write tool (Explore/Plan, or any read-only user agent) keeps that guarantee in
      // the shell too — otherwise its own description promises a read-only mode the runtime never had.
      readOnlyShell: toolset.readOnly,
      parentToolUseId,
      stopSignal: record.abortController!.signal,
      deferrableToolNames,
      ...(this.engine.deferredInert ? { deferredInert: this.engine.deferredInert() } : {}),
      ...(this.engine.deferredExcluded ? { deferredExcluded: this.engine.deferredExcluded() } : {}),
      // Gate parity with the panel: a CLASSIFIER (auto-allow vs `canUseTool`), never a grant filter.
      // Without it `toolCategory('mcp__*')` is 'other' and every nested MCP call, annotated read
      // included, falls through to full approval.
      isMcpReadOnly: mcp.isReadOnly,
      mcpToolIdentity: mcp.identity,
      mcpDescriptions: mcp.descriptions,
      directMcpGroups: mcp.directGroups,
      ...(hooksDispatch ? { hooks: hooksDispatch } : {}),
    });
    return { systemPrompt, eligibleToolNames, directMcpToolNames: [...mcp.direct], customTools, extensionFactory };
  }

  private async run(
    record: AgentRecord,
    spec: RunSpec,
    config: AgentConfig,
    resolved: ResolvedSubagentModel,
    bridge: SubagentStreamBridge,
  ): Promise<string> {
    const prepared = await this.prepareRun(record, config, spec.toolCallId);
    const reopenPath = spec.kind === 'resume' ? spec.target.path : null;
    // A fresh run: a spawn, or a resume of an agent that stopped before its task was committed.
    const fresh = spec.kind === 'spawn'
      ? { description: spec.description, prompt: spec.prompt, background: spec.runInBackground }
      : spec.target.launch;
    const store: AgentFileStore = reopenPath !== null
      ? { kind: 'reopen', path: reopenPath, agentId: record.id }
      : { kind: 'file', dir: this.engine.subagentStoreDir(), id: record.id };
    const openSession = (owner: AgentFileOwner): Promise<AgentSession> => {
      // Released by `afterComplete`, which runs whether or not the session opens.
      record.fileOwner = owner;
      return this.engine.createSession({
        cwd: this.engine.cwd,
        systemPrompt: prepared.systemPrompt,
        ...(reopenPath === null && resolved.model ? { model: resolved.model } : {}),
        ...(reopenPath === null && resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
        // `mcp.names` MUST be here: an MCP definition whose name is missing is unregistered when `tools:`
        // names any `mcp__` entry and otherwise registered but never activatable, both silently. It is also
        // where `createSubagentSession` reads this agent's MCP set back from, for the deferred baseline.
        tools: prepared.eligibleToolNames,
        customTools: prepared.customTools,
        directMcpToolNames: prepared.directMcpToolNames,

        excludeTools: [...PI_EXCLUDED_TOOLS],
        extensionFactory: prepared.extensionFactory,
        store,
        signal: record.abortController!.signal,
      });
    };
    const createSession = (): Promise<AgentSession> => {
      const owner = takeAgentFile(store);
      if (owner) return openSession(owner);
      return waitForAgentFile(store, {
        signal: record.abortController!.signal,
        onWindDown: (windDown) => this.postWindDown(record, windDown),
      }).then(openSession);
    };
    const launch: SubagentLaunchData | null = reopenPath !== null ? null : {
      agentId: record.id,
      kind: 'subagent',
      agentType: config.name,
      description: fresh.description,
      prompt: fresh.prompt,
      background: fresh.background,
      ...(config.filePath ? { templatePath: config.filePath } : {}),
      ...(resolved.modelLabel ? { modelLabel: resolved.modelLabel } : {}),
      ...(resolved.dollarBilled !== undefined ? { dollarBilled: resolved.dollarBilled } : {}),
      ...(resolved.estimatedCharge ? { estimatedCharge: true } : {}),
    };
    const segment = (billing: Partial<CostBilling>, effort: EffortBadgeLevel | undefined): AgentSegmentData | null => spec.kind === 'spawn' ? null : {
      toolCallId: spec.toolCallId,
      ...(spec.message !== undefined ? { message: spec.message } : {}),
      ...(billing.dollarBilled !== undefined ? { dollarBilled: billing.dollarBilled } : {}),
      ...(billing.estimatedCharge ? { estimatedCharge: true } : {}),
      ...(effort ? { effort } : {}),
    };
    let prompt = fresh.prompt;
    if (spec.kind === 'resume') {
      const { rejectedBy } = spec.target;
      prompt = reopenPath === null ? withResumeNote(fresh.prompt, spec.message)
        : rejectedBy ? buildRejectedResumePrompt(rejectedBy, spec.message)
          : buildResumePrompt(spec.message);
    }

    const result = await runSubagent({
      createSession,
      prompt,
      ...(config.maxTurns !== undefined ? { maxTurns: config.maxTurns } : {}),
      signal: record.abortController!.signal,
      onSessionCreated: (session) => {
        record.session = session;
        const run = trackRunLifecycle(session);
        record.run = run;
        record.fileOwner?.watch(run, record.abortController!.signal);
        // A reopened session runs on the model its file recorded, which may bill differently from the launch.
        const billing: Partial<CostBilling> = reopenPath !== null && session.model ? this.engine.modelBilling(session.model) : resolved;
        // The level pi clamped to this session's model, never the requested one.
        const effort = sessionEffort(session, effortBadgeApplies(session.model));
        record.bridgeUnsub = bridge.attach(session, billing.dollarBilled, effort, billing.estimatedCharge);
        record.windDown = noticeWindDown(run, record.abortController!.signal, (windDown) => this.postWindDown(record, windDown));
        // Appended before prompt(), so each entry precedes this run's messages. A new file is only
        // written once pi commits the task prompt; a reopened file takes the entry at once.
        if (launch) session.sessionManager.appendCustomEntry(DAMOCLES_AGENT_LAUNCH_ENTRY, effort ? { ...launch, effort } : launch);
        const segmentData = segment(billing, effort);
        if (segmentData) session.sessionManager.appendCustomEntry(DAMOCLES_AGENT_SEGMENT_ENTRY, segmentData);
        record.outputFile = session.sessionManager.getSessionFile();
        if (record.pendingSteers?.length) {
          for (const msg of record.pendingSteers) {
            void deliverSteer(session, msg).catch((err) => log('[AgentManager] queued steer flush failed for %s: %O', record.id, err));
          }
          record.pendingSteers = undefined;
        }
      },
      onPrompted: () => { record.prompted = true; },
      onToolActivity: (activity) => {
        if (activity.type === 'end') record.toolUses++;
      },
      onAssistantUsage: (usage) => addUsage(record.lifetimeUsage, usage),
    });

    if (record.status !== 'stopped' && result.rejected) {
      record.status = 'stopped';
      record.stopReason = result.rejected.cause === 'user' ? 'denied' : 'hookDenied';
      record.rejectedTool = result.rejected.toolName;
    } else if (record.status !== 'stopped') {
      record.status = result.aborted ? 'aborted' : result.error !== undefined ? 'error' : result.steered ? 'steered' : 'completed';
    }
    if (record.status === 'error') record.error = result.error;
    record.result = result.responseText;
    record.session = result.session;
    record.completedAt ??= Date.now();
    return result.responseText;
  }

  /** The one writer of a card's wind-down, its own run's or the one a resume relays while it waits for the file. */
  private postWindDown(record: AgentRecord, windDown: AgentWindDown | null): void {
    record.shownWindDown = windDown ?? undefined;
    if (this.disposed || this.agents.get(record.id) !== record) return;
    this.engine.postMessage(windDownMessage(record, windDown));
  }

  /** The one writer of a card's queue wait: on at the cap, off when its run starts, and again in a live snapshot. */
  private postQueued(record: AgentRecord, queued: boolean): void {
    if (this.disposed || this.agents.get(record.id) !== record) return;
    this.engine.postMessage(queuedMessage(record, queued));
  }

  /**
   * Each unsettled run as a view that watched it holds it: its card running again, with its Background Tasks row or queue
   * wait and the wind-down it shows, then its bridge's snapshot (the open message, the running calls, the usage), and its
   * transcript from the entries pi stored. Read in one synchronous step, so a view replayed from it misses no later event.
   */
  liveSnapshot(): AgentsLiveSnapshot {
    const messages: ExtensionToWebviewMessage[] = [];
    const transcripts = new Map<string, HistoryAgentMessage[]>();
    if (this.disposed) return { messages, transcripts };
    for (const [id, record] of this.agents) {
      if (!this.doneResolvers.has(record)) continue;
      messages.push({ type: 'taskStarted', taskId: record.id, toolUseId: record.toolCallId, description: record.description, taskType: record.type, isBackground: record.background === true });
      // A queued run has no row until it starts (`startRecord`).
      if (record.status === 'queued') messages.push(queuedMessage(record, true));
      else if (record.background) messages.push(backgroundTaskStartedMessage(record));
      if (record.shownWindDown) messages.push(windDownMessage(record, record.shownWindDown));
      const bridge = this.bridges.get(id)?.liveSnapshot();
      if (!bridge) continue;
      messages.push(...bridge.messages);
      if (bridge.transcript) transcripts.set(record.toolCallId, bridge.transcript);
    }
    return { messages, transcripts };
  }

  /**
   * A file replay of the bound session rebuilt its cards, which end a run that has not settled: this posts each card running
   * again with its bridge's state. The nested calls that replay finalized as unrecorded stay so, since no later message revives
   * one; only a live replay (`liveSnapshot` at its capture) shows them as the watching view does.
   */
  replayLive(): void {
    for (const message of this.liveSnapshot().messages) this.engine.postMessage(message);
  }

  /** Roll this run's cost delta into the parent budget meter, from the reading its bridge published. */
  private rollCost(record: AgentRecord, usage: AgentUsageTotals): void {
    // A record no longer tracked was cleared by reset/clear or replaced by a resume of its id: its spend
    // is already counted, and a late roll would count it again.
    if (this.agents.get(record.id) !== record) return;
    const delta = Math.max(0, usage.costUsd - record.usage.costUsd);
    record.usage = usage;
    if (delta > 0) this.engine.onSubagentCost(delta);
  }

  /** Emit the card resolution + dispose the session + drain the queue. */
  private afterComplete(id: string, record: AgentRecord, bridge: SubagentStreamBridge): void {
    const browserSuccess = record.status === 'completed' || record.status === 'steered';
    // A record `clear()` dropped belongs to a session the panel no longer shows, and its spend is already counted.
    const tracked = !this.disposed && this.agents.get(id) === record;
    record.windDown?.end();
    record.windDown = undefined;
    // Settle before the card resolves: spend that raised no event, such as a cache warm, rolls here.
    if (tracked) bridge.settleUsage();
    if (record.bridgeUnsub) {
      try { record.bridgeUnsub(); } catch { /* ignore */ }
      record.bridgeUnsub = undefined;
    }
    const durationMs = (record.completedAt ?? Date.now()) - record.startedAt;
    const responseText = recordOutcomeText(record);
    const isError = record.status === 'error';
    this.recordStatus(record, responseText);
    const resultJson = buildAgentResultJson({
      responseText,
      agentId: id,
      agentStatus: terminalAgentStatus(record.status),
      agentStopReason: record.stopReason,
      totalDurationMs: durationMs,
      totalTokens: getLifetimeTotal(record.lifetimeUsage),
      totalToolUseCount: record.toolUses,
    });
    if (tracked) {
      bridge.finish({
        ...(record.session ? { session: record.session } : {}),
        responseText,
        resultJson,
        isError,
        durationMs,
      });
    }

    if (record.session) {
      this.engine.forgetSession(record.session);
      record.session = undefined;
    }
    record.run?.dispose();
    record.run = undefined;
    // The run settled and its session is disposed, here or by an earlier `dispose`, so it writes no more.
    record.fileOwner?.release();
    record.fileOwner = undefined;
    // AFTER the session is torn down, so no tool call can still be in flight. An aborted turn resolves
    // its tool call immediately while the underlying browser work keeps running, and a scope disposed
    // while that work is mid-flight would be resurrected by it. Auto-close this subagent's tab(s) ONLY
    // on success — an errored or manually-stopped subagent keeps its tab open so the failed page can be
    // inspected — but drop the scope registry entry either way.
    this.engine.disposeBrowserScope(id, browserSuccess);
    // Same ordering argument as the browser scope: only AFTER the session is torn down can no tool call
    // still be in flight. Unconditional — a subagent that errored or was stopped is exactly the one
    // most likely to have left a prompt on screen, and there is no "keep it open for inspection" case
    // for a modal nobody can answer.
    this.engine.cancelAgentDialogs(id);
    if (tracked) {
      this.bridges.delete(id);
      if (record.background) this.emitBackgroundTaskCompleted(record);
    }
    this.running = Math.max(0, this.running - 1);
    this.settleDone(record, responseText);
    this.drainQueue();
  }

  /** Append the terminal `damocles-agent-status` entry to the agent's own session, once. A session
   *  that never committed a user or assistant message keeps it buffered, so such an agent has no file. */
  private recordStatus(record: AgentRecord, resultText: string): void {
    if (record.statusRecorded || !record.session) return;
    if (record.status === 'queued' || record.status === 'running') return;
    record.statusRecorded = true;
    const data: AgentStatusData = {
      status: record.status,
      ...(record.status === 'stopped' && record.stopReason ? { stopReason: record.stopReason } : {}),
      result: resultText,
    };
    try {
      record.session.sessionManager.appendCustomEntry(DAMOCLES_AGENT_STATUS_ENTRY, data);
    } catch (err) {
      log('[AgentManager] recording the status of %s failed: %O', record.id, err);
    }
  }

  /** Finalize a spawn that failed before running (e.g. model resolution error). */
  private finalizeError(
    id: string,
    record: AgentRecord,
    bridge: SubagentStreamBridge,
    error: string,
    detachParent?: () => void,
  ): void {
    record.status = 'error';
    record.error = error;
    record.completedAt = Date.now();
    detachParent?.();
    // A spawn that failed before running opened no tab; drop any scope entry, never close (closeTabs=false).
    this.engine.disposeBrowserScope(id, false);
    const durationMs = 0;
    if (!this.disposed) {
      bridge.finish({
        responseText: error,
        resultJson: buildAgentResultJson({ responseText: error, agentId: id, agentStatus: 'error', totalDurationMs: 0, totalTokens: 0, totalToolUseCount: 0 }),
        isError: true,
        durationMs,
      });
    }
    this.bridges.delete(id);
    this.running = Math.max(0, this.running - 1);
    this.settleDone(record, error);
    this.drainQueue();
  }

  private drainQueue(): void {
    while (!this.disposed && this.queue.length > 0 && this.running < this.maxConcurrent) {
      const next = this.queue.shift()!;
      const record = this.agents.get(next.id);
      if (!record || record.status !== 'queued') continue;
      this.startRecord(next.id, record, next.spec, next.bridge);
    }
  }

  /** Surface a started background subagent in the Background Tasks panel + the active-task chip. */
  private emitBackgroundTaskStarted(record: AgentRecord): void {
    this.engine.postMessage(backgroundTaskStartedMessage(record));
  }

  /** Resolve the background subagent's Background Tasks panel entry. */
  private emitBackgroundTaskCompleted(record: AgentRecord): void {
    const status = record.status === 'error' ? 'failed'
      : record.status === 'completed' || record.status === 'steered' ? 'completed'
      : 'stopped';
    this.engine.postMessage({ type: 'backgroundTaskCompleted', taskId: record.id, status });
  }

  /** Abort one subagent (queued → dropped; running → session abort). False when it had already finished. */
  abort(id: string, reason: AgentStopReason): boolean {
    const record = this.agents.get(id);
    if (!record) return false;
    const queued = this.queue.find((q) => q.id === id);
    if (queued) {
      this.queue.splice(this.queue.indexOf(queued), 1);
      this.stopQueued(queued, record, reason);
      return true;
    }
    if (record.status !== 'running') return false;
    record.status = 'stopped';
    record.stopReason = reason;
    record.abortController?.abort();
    record.completedAt = Date.now();
    return true;
  }

  /** A queued record never ran, so it ends here, card included, and its settle is all that follows. */
  private stopQueued(queued: QueuedRun, record: AgentRecord, reason: AgentStopReason): void {
    record.status = 'stopped';
    record.stopReason = reason;
    record.completedAt = Date.now();
    // A queued agent never ran, so any steer it holds was never delivered — drop both the undelivered
    // buffer and the parent-awareness note so a stopped record can't carry a phantom "[User steered…]".
    record.pendingSteers = undefined;
    record.userSteers = undefined;
    const responseText = getStatusNote(record.status, reason, record.id);
    if (!this.disposed) {
      queued.bridge.finish({
        responseText,
        resultJson: buildAgentResultJson({ responseText, agentId: record.id, agentStatus: 'stopped', agentStopReason: reason, totalDurationMs: 0, totalTokens: 0, totalToolUseCount: 0 }),
        isError: false,
        durationMs: 0,
      });
    }
    this.bridges.delete(record.id);
    this.settleDone(record, responseText);
  }

  /**
   * Abort all running + queued subagents (interrupt / reset / budget / shutdown). Returns the count
   * aborted. A killed agent has no result to deliver, so its record is discarded and no push path
   * injects it.
   */
  abortAll(reason: AgentStopReason): number {
    this.abortEpoch++;
    let count = 0;
    for (const queued of this.queue.splice(0)) {
      const record = this.agents.get(queued.id);
      if (record) {
        record.discarded = true;
        this.stopQueued(queued, record, reason);
        count++;
      }
    }
    for (const record of this.agents.values()) {
      if (record.status === 'running') {
        record.status = 'stopped';
        record.stopReason = reason;
        record.abortController?.abort();
        record.completedAt = Date.now();
        record.discarded = true;
        count++;
      }
    }
    return count;
  }

  /** Remove completed/stopped/errored records (called on reset/clear). Running/queued are kept. */
  clearCompleted(): void {
    for (const [id, record] of this.agents) {
      if (record.status === 'running' || record.status === 'queued') continue;
      this.agents.delete(id);
      this.bridges.delete(id);
    }
  }

  /**
   * Drop every record, so nothing of a session that is no longer bound stays cached. A run still ending
   * would write its status only after that conversation could be re-bound and scanned, so a stopped
   * record's status is written now, as `dispose` does.
   */
  clear(): void {
    for (const record of this.agents.values()) {
      this.recordStatus(record, recordOutcomeText(record));
    }
    this.agents.clear();
    this.bridges.clear();
  }

  /** Whether any subagent is still running or queued. */
  hasRunning(): boolean {
    return [...this.agents.values()].some((r) => r.status === 'running' || r.status === 'queued');
  }

  dispose(): void {
    this.disposed = true;
    this.abortAll('shutdown');
    // abortAll settles queued records; running ones abort asynchronously and would never reach
    // afterComplete after disposal — settle their awaiters now so no GetSubagentResult/spawnAndWait hangs.
    for (const [, resolve] of this.doneResolvers) resolve('');
    this.doneResolvers.clear();
    for (const record of this.agents.values()) {
      // Written now: a window reload may never run the aborted agents' completion path.
      this.recordStatus(record, recordOutcomeText(record));
      if (record.session) {
        this.engine.forgetSession(record.session);
        record.session = undefined;
      }
      record.run?.dispose();
      record.run = undefined;
    }
    this.agents.clear();
    this.bridges.clear();
  }
}

/** The unsettled runs' live state (`AgentManager.liveSnapshot`); `transcripts` by the spawning `Agent` call id. */
export interface AgentsLiveSnapshot {
  readonly messages: readonly ExtensionToWebviewMessage[];
  readonly transcripts: ReadonlyMap<string, HistoryAgentMessage[]>;
}

function windDownMessage(record: AgentRecord, windDown: AgentWindDown | null): ExtensionToWebviewMessage {
  return { type: 'statusUpdate', status: 'windingDown', windDown, parentToolUseId: record.toolCallId };
}

function queuedMessage(record: AgentRecord, queued: boolean): ExtensionToWebviewMessage {
  return { type: 'statusUpdate', status: 'queued', queued, parentToolUseId: record.toolCallId };
}

function backgroundTaskStartedMessage(record: AgentRecord): ExtensionToWebviewMessage {
  return { type: 'backgroundTaskStarted', task: { taskId: record.id, toolUseId: record.toolCallId, description: record.description, status: 'running' } };
}
