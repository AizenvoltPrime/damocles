import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Model, Api } from '@earendil-works/pi-ai';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { MessageBus } from './message-bus';
import type { Scratchpad } from './scratchpad';
import type { CheckpointWriter } from './checkpoint-writer';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { TeamAgentHistoryMessage, TeamRunSummary, TeamStopReason } from '../../shared/types/team';
import type { AgentWindDown } from '../../shared/types/wind-down';
import type { ImageBlock } from '../../shared/types/content';
import type { UserSteerNote } from '../../shared/steer';
import type { AgentUsageTotals } from '../../shared/usage-accounting';
import type { EffortBadgeLevel } from '../../shared/effort-badge';
import type { NestedMcpToolset } from '../pi-session/tools/mcp-tools';
import type { SubagentSessionStore } from '../pi-session/folder-runtime';
import type { TerminatedCall } from '../pi-session/terminated-calls';
import type { ShowGateDetails } from '../pi-session/permission-gate';
import type { GateDetails } from '../pi-session/gate-details';

/** Selects which role slot a spawned specialist runs under — `implementor` or `reviewer` role settings
 *  (model + reasoning effort), set by the lead on spawn. Re-exported from the resolver, which itself
 *  re-exports the shared single source of truth in `shared/types/settings`. */
export type { SpecialistKind, TeamRole } from '../pi-session/team-model-resolution';
import type { SpecialistKind, TeamRole } from '../pi-session/team-model-resolution';

export type AgentRole = 'lead' | 'specialist';

export interface AgentSpec {
  name: string;
  role: AgentRole;
  specialization?: string;
}

export type TeamPermissionMode = 'default' | 'acceptEdits' | 'plan';

/** Outcome of resolving an agent's pi model: the resolved `Model` + display label, or a blocking error. */
export interface ResolvedTeamModel {
  model?: Model<Api>;
  /** Short display label for the agent card's model line. */
  modelLabel?: string;
  /** Reasoning depth for this agent's session, derived from the role's configured effort setting
   *  (coerced against the resolved model's supported levels); unset when no effort applies. */
  thinkingLevel?: ThinkingLevel;
  /** Whether this role's model bills real dollars, so its cost is a charge rather than an estimate. A
   *  role can run a metered model inside a flat-subscription panel, so the panel value does not answer it. */
  dollarBilled: boolean;
  /** That charge is priced at the provider's own token rates (`CostBilling.estimatedCharge`). */
  estimatedCharge?: true;
  /** Set when a CONFIGURED slot is unavailable / unauthed — a blocking error the caller throws (team
   *  creation for the lead, spawn-tool error for a specialist). Never set for an unset (fail-soft) slot. */
  error?: string;
}

/** Options for building a nested pi team agent session (model/tools/prompt/gate resolved by TeamRunner). */
export interface TeamSessionOptions {
  cwd: string;
  systemPrompt: string;
  /** Selects the plan-mode directive `systemPrompt` carries, for the plan-mode change notice. */
  role: AgentRole;
  model?: Model<Api>;
  thinkingLevel?: ThinkingLevel;
  tools: string[];
  customTools: ToolDefinition[];
  excludeTools?: string[];
  extensionFactory: import('@earendil-works/pi-coding-agent').ExtensionFactory;
  /** The spawn snapshot's Always-loaded `mcp__*` names; every other `mcp__*` name in `tools` starts deferred. */
  directMcpToolNames?: readonly string[];
  /** Where the member's pi session lives: one file per member attempt. */
  store: SubagentSessionStore;
  /** The member's stop: it ends a `reopen`'s read of the file, which then rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * The pi-native engine PiSession supplies the team (US-024d): how to build/dispose a nested agent
 * session, the agent active-set tool names + customTools builder, the gate-routing extension factory
 * (inherit-parent-mode), and the budget cost rollup. Decoupled from PiSession so the runner is testable
 * against a mock engine.
 */
export interface TeamEngine {
  /** Build a nested pi agent session (auto-compaction off, isolated settings). */
  createSession: (opts: TeamSessionOptions) => Promise<AgentSession>;
  /** Dispose and forget a nested team agent session (on completion / abort). */
  forgetSession: (session: AgentSession) => void;
  /**
   * Everything a team agent's session is built from, in ONE call: its active-set tool names (built-ins
   * + module tools, no subagent/team-main tools), its customTools (Edit/PowerShell/Task* +
   * memory/compass/browser + the `team_*` tools, with the MCP definitions already appended), and the
   * frozen MCP snapshot the names/gate/ToolSearch inventory all derive from.
   *
   * One call, not three. The names, the definitions and the gate context used to be read
   * independently inside a single spawn-time object literal, so an `mcp__*` name could reach `tools:`
   * with no matching definition — which pi drops SILENTLY (no error, no warning, no log). A single
   * call makes them structurally incapable of diverging.
   */
  buildAgentToolset: (ctx: AgentMcpContext) => {
    toolNames: string[];
    customTools: ToolDefinition[];
    mcp: NestedMcpToolset;
    /** True when `toolNames` holds no write-category tool; the gate then holds the shell read-only. */
    readOnly: boolean;
    /** What its ToolSearch may load: the loadable deferred tools among `toolNames` and `mcp.names`, nothing they leave out. */
    deferrableToolNames: string[];
    /** The sections its system prompt ends with, from what its ToolSearch may load: the artifacts guidance while that group is loadable. */
    promptSections: string[];
  };
  /** The gate-routing extension factory for a team agent (inherit-parent-mode central gate). Takes the
   *  spawn's frozen `mcp` snapshot so the gate's read-only classifier and the nested ToolSearch
   *  inventory come from the same read as the agent's `tools:`, and the same spawn's `readOnly` and
   *  `deferrableToolNames`. Takes the spawn's context, from which the gate binds the same cancel-note
   *  delivery as the agent's tools. */
  buildExtensionFactory: (agent: AgentMcpContext, mcp: NestedMcpToolset, readOnly: boolean, deferrableToolNames: readonly string[]) => import('@earendil-works/pi-coding-agent').ExtensionFactory;
  /** Roll a team agent session's cost delta (USD) into the panel budget meter. */
  onAgentCost: (deltaUsd: number) => void;
  /** Dispose a team agent's browser tab scope at its run-settle point. `closeTabs` closes its tabs only
   *  on SUCCESS; a failed/cancelled agent keeps its tab open for inspection. Required: every team agent
   *  binds browser tools to a scope, so failing to wire the matching teardown leaks tabs. An engine
   *  running without a browser service supplies a no-op explicitly. Takes the agent's per-attempt
   *  BROWSER SCOPE id (see {@link AgentMcpContext.browserScopeId}) — not its agentId. */
  disposeBrowserScope: (browserScopeId: string, closeTabs: boolean) => void;
  /** Withdraw this team agent's in-flight MCP elicitation dialogs from the parent panel at its
   *  run-settle point. Takes the AGENT ID, not the browser scope id: a dialog is attributed to the
   *  agent the user sees, and a redispatch reuses the agentId while minting a new scope id. Required
   *  for the same reason as `disposeBrowserScope` — every team agent's MCP tools are handed an
   *  attributed dialog bridge, so a missing teardown strands a modal naming a dead agent and hangs
   *  whatever is awaiting it. An engine running without a UI bridge supplies a no-op explicitly. */
  cancelAgentDialogs: (agentId: string) => void;
}

export interface TeamConfig {
  teamId: string;
  toolUseId: string;
  title: string;
  /** The team's authoritative specification — single source of truth (spec / acceptance criteria /
   *  architecture). Seeded verbatim into the lead prompt and the immutable `mission-brief` scratchpad. */
  brief: string;
  agents: AgentSpec[];
  cwd: string;
  persistenceSessionId: string;
  permissionMode: TeamPermissionMode;
  /** Resolve a team role's pi model + reasoning depth from the user's per-role settings (lead /
   *  implementor / reviewer). A configured-but-unresolvable/unauthed slot returns `{ error }`; an unset
   *  slot fails soft to the active panel model. */
  resolveRoleModel: (role: TeamRole) => ResolvedTeamModel;
  /** The pi-native session/tools/gate/cost engine PiSession supplies. */
  engine: TeamEngine;
}

export interface TeamAgent {
  agentId: string;
  teamId: string;
  name: string;
  role: AgentRole;
  /** 0-based launch counter. `redispatchSpecialist` reuses `agentId` (to preserve the card and the
   *  transcript) but every attempt gets its own browser scope, so this disambiguates them. */
  attempt: number;
  specialization: string;
  /** The card's label: the lead's 3-5 word description at spawn. Null until a spawn, and for a log written before labels. */
  description: string | null;
  /** A work field: the task the attempt's `agent-spawned` entry records (`spawnedTask`). Null until a spawn. */
  task: string | null;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'awaiting-review' | 'standby' | 'monitoring';
  model: string;
  profileId: string | null;
  /** The attempt's closed active segments (`shared/team-stopwatch.ts`). */
  activeMs: number;
  /** The open segment's start, the timestamp of the entry that opened it; null while stopped. */
  runningSince: number | null;
  toolCallCount: number;
  /** Tool calls this attempt made before a resume. A resume continues the attempt, a redispatch starts a new one at zero. */
  carriedToolCallCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  /** Spend from the attempts that already finished. A redispatch restarts the run's own counters, so
   *  the totals above are this plus whatever the running attempt reports. */
  carriedUsage: AgentUsageTotals;
  /** Whether this agent's resolved model bills real dollars, so the card labels its cost a charge. */
  dollarBilled: boolean;
  /** That charge is priced at the provider's own token rates (`CostBilling.estimatedCharge`). */
  estimatedCharge?: true;
  /** A work field: the attempt's session's published effort, null until that session exists. */
  effort: EffortBadgeLevel | null;
  finalResponse: string | null;
  /** A work field: the `result` this attempt's latest `agent-completed` entry recorded, which the card shows. Null while the attempt runs or parks. */
  result: string | null;
  error: string | null;
  logFilePath: string | null;
}

export interface TeamMessage {
  messageId: string;
  teamId: string;
  timestamp: number;
  from: string;
  to: string | null;
  content: string;
  /** Structural discriminator for delivery policy. This is the INTERNAL bus type — distinct from the
   *  webview contract type in `shared/types/team.ts`. The team event log records it so a restored bus
   *  keeps its delivery policy; the webview mapper picks fields explicitly, so it never reaches the
   *  webview. Branching on it (rather than on rendered
   *  text) means a peer message mimicking the notice prefix cannot spoof a delivery decision.
   *
   *  - `scratchpad-notice`: a peer wrote a section. Delivered only to a specialist in standby, whose
   *    entire purpose is to wake on peer content.
   *  - `ledger-notice`: a peer recorded a verification run. Delivered to NOBODY. The ledger is a pull
   *    surface by contract (`team_record_verification` returns it, and the prompts tell agents to read
   *    it before a run), and a peer's test run cannot advance a standby agent waiting on findings — so
   *    pushing it would only re-prompt whole conversations to no effect. It is still broadcast so it
   *    reaches persistence, the webview timeline and `team_read_messages`. */
  kind?: 'scratchpad-notice' | 'ledger-notice';
  /** The lead's pending-dispatch nudge, recorded so a resume can tell the lead was nudged. Never read for delivery. */
  pendingDispatchNudge?: true;
}

/** A team event log `agent-message` entry: one bus message. A build that predates a field ignores it. */
export type AgentMessageEntry = {
  type: 'agent-message';
  teamId: string;
  messageId: string;
  from: string;
  to: string | null;
  content: string;
  kind?: TeamMessage['kind'];
  pendingDispatchNudge?: true;
  timestamp: string;
};

export interface ScratchpadEntry {
  section: string;
  content: string;
  author: string;
  version: number;
  timestamp: number;
}

export type TeamStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export type TeamPhase = 'initializing' | 'spawning' | 'working' | 'synthesizing' | 'complete';

export interface Team {
  teamId: string;
  toolUseId: string;
  title: string;
  status: TeamStatus;
  phase: TeamPhase;
  agents: Map<string, TeamAgent>;
  messageBus: MessageBus;
  scratchpad: Scratchpad;
  startTime: number;
  endTime: number | null;
  synthesizedResult: string | null;
}

/** A message queued for an agent that it has not been prompted with yet. `echoed`: the overlay already shows it. */
export interface UndeliveredMessage {
  text: string;
  echoed: boolean;
  images?: ImageBlock[];
  /** Delivery ids: a bus message's `messageId`, or a UUID minted when a steer or note was queued. Absent in checkpoints written before ids. */
  ids?: string[];
  /** Queued before the rejection its run ended on, so it waits until a later message wakes the member. */
  held?: true;
}

/** The data of a member session's `damocles-team-delivered` entry: the delivery ids of the message pi just committed. */
export interface TeamDeliveredData {
  ids: string[];
}

/** A run's user-note sink: echoes the note and queues it for delivery, or returns false when the run cannot take it. */
export type NoteSink = (text: string, images?: ImageBlock[]) => boolean;

/**
 * How a run starts: prompt the session, or wait for a message as if a turn had just ended. `heldBehind` counts the
 * leading `redeliver` entries held behind a rejection, which wait until a later message arrives.
 */
export type AgentStart = { kind: 'prompt'; text: string } | { kind: 'park'; heldBehind?: number };

export interface AgentRunConfig {
  agentId: string;
  name: string;
  role: AgentRole;
  initial: AgentStart;
  /** Queued before the first turn, so a message undelivered at an earlier cancel reaches the new run. */
  redeliver?: UndeliveredMessage[];
  /** Build the nested pi agent session (model/tools/prompt/factory already resolved by TeamRunner). */
  createSession: () => Promise<AgentSession>;
  /** Dispose the nested session when the agent finishes (or aborts). */
  forgetSession: (session: AgentSession) => void;
  abortSignal: AbortSignal;
  messageBus: MessageBus;
  /**
   * Publishes this run's note sink and returns its teardown. The runner registers on start and tears
   * the registration down beside the bus unsubscribe, so a note arriving after the run is refused
   * rather than resolved against a dead session. Required, not an optional hook: a construction site
   * that forgets it is exactly how a user note goes back to vanishing with no echo.
   */
  bindNoteDelivery: (deliver: NoteSink) => () => void;
  /**
   * Publishes this run's undelivered-message taker and peeker and returns their teardown. The taker empties
   * pi's steering and follow-up queues, since an abort landing in a tool call would otherwise let pi deliver
   * them on the way out, and returns them ahead of the runner's pending queue. Call it only right
   * before an abort: a live run never gets the taken messages back. The peeker reads the same messages,
   * and any pi has not yet committed, without taking them, for a live checkpoint.
   */
  bindTakeUndelivered: (take: () => UndeliveredMessage[], peek: () => UndeliveredMessage[]) => () => void;
  /** Publishes this run's transcript reader (`MemberTranscript`) while its session is subscribed, and returns its teardown. */
  bindTranscript?: (source: MemberTranscriptSource) => () => void;
  /** Fired at each member `tool_execution_end`, `turn_end` and `agent_end`, where team state can have changed. */
  onStateBoundary?: () => void;
  onMessage: (msg: ExtensionToWebviewMessage) => void;
  /** What the stopped run's wind-down waits for once it outlasts `WIND_DOWN_NOTICE_MS`, null as it ends; the team runner holds and publishes it. */
  onWindDown: (windDown: AgentWindDown | null) => void;
  teamId: string;
  /**
   * Whether the agent should stay idle-waiting for more peer messages after a turn ends (no SDK keep-
   * alive timers — a pi idle session waits at zero cost). When false at a turn boundary the agent
   * session ends. Re-checked on every turn boundary and on every delivered message.
   */
  keepAlive?: () => boolean;
  /** Called when a turn ends and the agent enters its wait state (emit monitoring/standby/awaiting-review). */
  onTurnEnd?: () => void;
  /**
   * Hook fired at the keepAlive-false boundary, BEFORE the wait loop breaks. It may arm
   * a grace hold that flips keepAlive back true (parking the agent for one more turn instead of ending).
   * The runner re-checks keepAlive immediately after; if still false, the session genuinely ends.
   */
  onReconcileBeforeEnd?: () => void;
  /** Called when a delivered message wakes the agent out of its wait state (emit running). */
  onKeepAliveResume?: () => void;
  /** Filter MessageBus deliveries before re-prompting (e.g. suppress broadcasts to a confirmed-complete
   *  agent, or a scratchpad notice to an agent that is not waiting for peer content). */
  shouldDeliverMessage?: (msg: { from: string; to: string | null; kind?: TeamMessage['kind'] }) => boolean;
  /**
   * The sign-off this agent passed to `team_report_complete`, or null if it never reported. It is the
   * agent's own closing statement, so the runner prefers it over any assistant text when it builds
   * `AgentResult.finalResponse`. Specialist-only: the lead never reports complete.
   */
  getReportedSummary?: () => string | null;
  /** Per-tool-call hook (drives the agent's live tool-count). */
  onToolCall?: (toolName: string, toolCallCount: number) => void;
  /** A run of this agent that pi ended after a call the user or a hook rejected with `terminate` (`rejectionEndingRun`). */
  onRunRejected?: (call: TerminatedCall) => void;
  /** Per-turn usage snapshot (token totals + session cost). */
  onUsageUpdate?: (usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; costUsd: number }) => void;
  /** Roll the agent session's cost delta (USD) into the panel budget meter. */
  onCost?: (deltaUsd: number) => void;
}

/** Why a run failed: its session never opened, its last model call failed once pi stopped retrying, or the run threw. */
export type AgentFailureKind = 'start' | 'model' | 'run';

/** `message` is provider or thrown text, untrusted. */
export interface AgentFailure {
  kind: AgentFailureKind;
  message: string;
}

export interface AgentResult {
  agentId: string;
  status: 'completed' | 'failed' | 'cancelled';
  failure?: AgentFailure;
  /** A failed run's messages it never delivered, read before its hooks were unbound. */
  undelivered?: UndeliveredMessage[];
  finalResponse: string | null;
  toolCallCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

export interface TeamPersistenceWriter {
  /** False when the entry did not reach the log; the failure is collected for `flush()`. */
  appendTeamEntry(entry: Record<string, unknown>): boolean;
  /** The writer of the run checkpoint keyed `key`; its failures are collected for `flush()`. */
  createCheckpointWriter(teamId: string, key: number, snapshot: () => TeamCheckpoint): CheckpointWriter;
  flush(): Promise<void>;
}

/**
 * Why a team stopped before it finished: the user (Stop team or Esc), the parent model's `cancel_team`,
 * its panel closing or switching session, a conversation clear, or a lead run pi ended on a call the user
 * ('denied') or a hook ('hookDenied') rejected. Every stop but 'reset' is resumable.
 */
export type TeamStop = 'user' | 'parent' | 'shutdown' | 'reset' | TeamStopReason;
export type TeamResumableStop = Exclude<TeamStop, 'reset'>;
/** Why a checkpoint was written: a resumable stop, or a lead that failed before any stop. */
export type TeamCheckpointCause = TeamResumableStop | 'failed';

/**
 * `resumable` is false when no content of the run's checkpoint reached disk, which covers a run that wrote none and
 * a write that never landed, and for a 'reset' stop, whose seal no resume accepts.
 */
export type TeamRunResult =
  | { status: 'completed'; text: string }
  | { status: 'cancelled'; text: string; stop: TeamStop; resumable: boolean; rejectedTool?: string }
  | { status: 'failed'; text: string; failure: AgentFailure; resumable: boolean };

/** Reader name to its per-section read versions. Entry arrays, because names are model-chosen. */
export type ScratchpadCursors = Array<[reader: string, sections: Array<[section: string, version: number]>]>;

export interface TeamCheckpointMember {
  agentId: string;
  name: string;
  role: AgentRole;
  attempt: number;
  resumeCount: number;
  /** Status before the stop changed it. */
  status: TeamAgent['status'];
  undelivered: UndeliveredMessage[];
  /** Cumulative totals as of the snapshot, or once a stop's drain settled the run; the resumed run's usage adds to them. */
  usage: AgentUsageTotals;
  /** The attempt's tool calls as of the snapshot, or once the drain settled the run; the resumed run's calls add to them. */
  toolCallCount: number;
}

/**
 * Coordination state no team event records, which `resume_team` continues the team from. Each run keeps one,
 * rewritten live as the team changes and sealed at a stop or a lead failure. A `team-resumed` entry naming
 * its `cancelledAt` marks it used.
 */
export interface TeamCheckpoint {
  version: 1;
  teamId: string;
  /** The run's checkpoint key, epoch ms: also the file name, and unique per team. */
  cancelledAt: number;
  /** Why the team stopped; absent from a live checkpoint and from one written before the cause was recorded. 'reset' is never resumed. */
  stoppedBy?: TeamCheckpointCause | 'reset';
  /**
   * How the lead's last run failed, when the state is the one its failure left: on every `stoppedBy: 'failed'` seal,
   * and on the seal of a resume of one that a stop ended before it launched.
   */
  leadFailure?: AgentFailureKind;
  /** Present until the run seals it, so a live checkpoint whose run is gone reads as interrupted. */
  live?: true;
  /** On a sealed checkpoint: its state is a crashed run's live snapshot, restored by a resume that a stop ended before it launched. */
  interrupted?: true;
  /** Epoch ms the content was taken; absent from a checkpoint written before live checkpoints. */
  asOf?: number;
  /** The `messageId` of the last bus message the undelivered lists account for; absent when none was sent. */
  messagesThrough?: string;
  members: TeamCheckpointMember[];
  readerCursors: ScratchpadCursors;
  review: {
    specialistReviewRounds: Array<[string, number]>;
    reviewedSpecialists: string[];
    confirmedComplete: string[];
    reportedSummaries: Array<[string, string]>;
    pendingStandby: string[];
    owedTerminalAction: string[];
    nudgeDelivered: string[];
    terminalNudgeDelivered: string[];
    briefConflicts: Array<[string, string]>;
    conflictNudges: number;
    leadReviewStalls: number;
    /**
     * The lead was sent the pending-dispatch nudge since its last spawn (`TeamRunner.pendingDispatchNudged`); absent reads as false.
     * A resume ORs it with the event log's marked nudge, which a live snapshot can trail.
     */
    pendingDispatchNudged?: boolean;
    lastReviewRoundNotification: string | null;
    /** Absent in checkpoints written before review coverage existed; their logs declare no pairs. */
    coverage?: ReviewCoverageState;
    /** By name, the call each member's latest run ended on (`TeamRunner.rejections`); absent before rejections were recorded. */
    rejectedCalls?: Array<[string, TerminatedCall]>;
  };
  // `attempt` is optional because checkpoints written before steers recorded it must still load.
  operatorSteers: Array<Omit<OperatorSteer, 'attempt'> & { attempt?: number }>;
}

/** A checkpoint a resume may continue from: never one a reset sealed. */
export type ResumableCheckpoint = TeamCheckpoint & { stoppedBy?: TeamCheckpointCause };

/** An implementor's landed work: its attempt and its revision-round count when it landed. */
export interface ReviewStamp {
  attempt: number;
  round: number;
}

export type ReviewVerdict = 'approve' | 'changes_requested';

export interface ReviewVerdictInput {
  implementor: string;
  verdict: ReviewVerdict;
}

/** A null stamp: the reviewer reported before the implementor had landed anything. */
export interface ReviewSignoff {
  stamp: ReviewStamp | null;
  verdict: ReviewVerdict;
}

/** `why` is fixed when the lead dismisses, since later state can no longer say why the review was unsatisfied. */
export interface ReviewDismissal {
  stamp: ReviewStamp;
  reason: string;
  why: string;
}

/** Checkpointed review coverage. The pairs are not here: restore reads them from each member's latest `agent-spawned`. */
export interface ReviewCoverageState {
  landed: Array<[implementor: string, stamp: ReviewStamp]>;
  signoffs: Array<[reviewer: string, Array<[implementor: string, signoff: ReviewSignoff]>]>;
  dismissals: Array<[reviewer: string, Array<[implementor: string, dismissal: ReviewDismissal]>]>;
  reReviewOwed: string[];
}

/** One user `/steer` a team member's run accepted, and the member attempt that accepted it. */
export type OperatorSteer = UserSteerNote & { memberName: string; attempt: number };

/** One `scratchpad-update` event, replayed to rebuild the scratchpad. */
export interface ScratchpadUpdateEvent extends ScratchpadEntry {
  immutable: boolean;
  appendOnly: boolean;
}

/** One `agent-spawned` event: a member's launch of `attempt`. */
export interface TeamLogSpawn {
  agentId: string;
  name: string;
  role: AgentRole;
  specialization: string;
  description: string | null;
  /** `spawnedTask` of the entry. */
  task: string | null;
  model: string;
  dollarBilled: boolean;
  estimatedCharge?: true;
  profileId: string | null;
  attempt: number;
  timestamp: number;
  /** How many `agent-message` entries the log holds before this spawn: its place among `TeamEventLog.messages`. */
  messagesBefore: number;
  /** Specialists only. */
  kind?: SpecialistKind;
  /** A reviewer's declared implementors, the effective list for this attempt. Absent for an implementor. */
  reviews?: string[];
}

/** What a resume reads back from the team event log. */
export interface TeamEventLog {
  teamId: string;
  toolUseId: string;
  title: string;
  brief: string;
  agents: AgentSpec[];
  startTime: number;
  spawns: TeamLogSpawn[];
  messages: TeamMessage[];
  scratchpad: ScratchpadUpdateEvent[];
  /** Each member's latest `agent-completed` result since its last `agent-spawned`, by name. */
  lastResults: ReadonlyMap<string, string>;
  /** The last `team-completed` status after the last `team-resumed`, or null while none follows it. */
  finalStatus: TeamStatus | null;
  /** The `cancelledAt` of every checkpoint a `team-resumed` entry continued from. */
  resumedCheckpoints: ReadonlySet<number>;
  /** Every run the log records, each ended. */
  runs: TeamRunSummary[];
  /** Each member's effort in its latest attempt, by agentId (`TeamRunLog.memberEffort`). */
  efforts: ReadonlyMap<string, EffortBadgeLevel>;
  /** Each member's active time in its latest attempt, by agentId (`TeamRunLog.memberActiveMs`). */
  activeMs: ReadonlyMap<string, number>;
}

export interface TeamJSONLEntry {
  type: string;
  teamId: string;
  timestamp: string;
  [key: string]: unknown;
}

export interface AgentMcpContext {
  agentId: string;
  /**
   * The browser tab scope this agent's browser tools bind to: `${agentId}#${attempt}`.
   *
   * NOT `agentId`. A failed specialist keeps its tabs open for inspection while its scope entry is
   * dropped, and `redispatchSpecialist` reuses the agentId — so a retry bound to the bare agentId would
   * inherit the dead attempt's tabs (listed but undrivable) and a later success would close them,
   * destroying the very evidence the keep-open-on-failure policy exists to preserve.
   */
  browserScopeId: string;
  agentName: string;
  /** The owning team, carried into this agent's MCP elicitation attribution alongside agentId/agentName. */
  teamId: string;
  role: 'lead' | 'specialist';
  /** Aborted by a Stop of this launch, the team's for the lead; the hook processes its session runs take it. */
  stopSignal: AbortSignal;
  /** The gate's route to this agent's tool cards, which the team's own channel serves. */
  showGateDetails: ShowGateDetails;
  /** A specialist's spawn kind; a `reviewer` gets the read-only toolset and shell. Unset for the lead. */
  kind?: SpecialistKind;
  messageBus: MessageBus;
  scratchpad: Scratchpad;
  /**
   * Delivers a user-authored note straight to this agent's live run, echoing it to the overlay exactly
   * once. Returns false when no live runner consumed it, so the caller can report the failure instead
   * of assuming delivery. Deliberately not the MessageBus: the bus drops a note silently when the run's
   * `unsubscribeBus()` has already fired, and again when the sender token equals this agent's own name.
   */
  deliverUserNote: (text: string) => boolean;
  /** `reviews` is a reviewer's declared implementors: required with `kind: 'reviewer'`, rejected otherwise. */
  startSpecialist: (name: string, description: string, task: string, profileId?: string, kind?: SpecialistKind, reviews?: string[]) => string;
  /** Re-run a failed/cancelled specialist as a fresh attempt (reuses agentId, preserves transcript). An absent `reviews` keeps a reviewer's pairs. */
  redispatchSpecialist: (name: string, description: string, task: string, profileId?: string, kind?: SpecialistKind, reviews?: string[]) => string;
  /** Mechanical read-gate: the lead cannot spawn until it has read the immutable `mission-brief`. */
  checkBriefReadGate: () => { ok: boolean; error?: string };
  /** Whether a message to `name` can be delivered now — false (with guidance) for undeliverable statuses. */
  checkMessageDeliverable: (name: string) => { ok: boolean; error?: string };
  synthesizeResult: (result: string) => void;
  cancelSpecialist: (name: string) => void;
  getActiveSpecialistNames: () => string[];
  getPendingSpecialistNames: () => string[];
  getTeamStatus: () => Record<string, unknown>;
  getAgentNames: () => string[];
  requestRevision: (specialistName: string, feedback: string) => void;
  approveSpecialist: (name: string) => void;
  getUnreviewedSpecialistNames: () => string[];
  isReviewRoundReady: () => boolean;
  getNonSettledSpecialistDetails: () => Array<{name: string; status: TeamAgent['status']; toolCallCount: number}>;
  getAllAgents: () => TeamAgent[];
  enterStandby: (agentName: string) => void;
  /** A reviewer with declared implementors passes one verdict per implementor it reviews that has landed work. */
  reportComplete: (agentName: string, summary: string, verdicts?: ReviewVerdictInput[]) => void;
  /** Lead-only: dismiss a reviewer's unsatisfied review of an implementor's current revision, with a written reason. */
  dismissReview: (reviewer: string, implementor: string, reason: string) => void;
  /** Each unsatisfied required review of an implementor with landed work that is not cancelled or failed, rendered with the move that clears it. */
  getUnsatisfiedReviews: () => string[];
  /**
   * Append one entry to the shared `verification` ledger. The caller supplies only the rendered entry —
   * the tree fingerprint is computed by the tool from git state, never taken from the agent, because a
   * self-reported fingerprint would make a reused result unsound.
   */
  recordVerification: (entry: string) => { version: number };
  /** The current ledger text (empty when nothing has been recorded yet). */
  readVerificationLedger: () => string;
  /** Specialist raises a hard conflict with the authoritative brief (blocks explicit synthesis). */
  flagBriefConflict: (name: string, detail: string) => void;
  /** Lead dismisses a specialist's brief-conflict flag with a written rationale (accountable record). */
  resolveBriefConflict: (name: string, resolution: string) => void;
  /** Open (unresolved) brief conflicts — drives the synthesis tool gate + fail-loud completion. */
  getOpenBriefConflicts: () => Array<{ name: string; detail: string }>;
  recordCancelAttempt?: (name: string) => void;
  getCancelAttemptTimestamp?: (name: string) => number | undefined;
  getRecentlyCancelledNames?: () => string[];
}

/**
 * A running member's transcript read from the messages pi holds, as a reopened member's file maps them, with what it streams
 * now: the open message's text, each running live-output call's latest output, what the gate recorded for each running call,
 * and the result of each ended call pi has not stored. A message the run sent live keeps the id it was sent under, so a
 * re-seal finds it; any other takes the file reader's `<attempt>:<entry id>`.
 */
export interface MemberTranscript {
  readonly messages: readonly TeamAgentHistoryMessage[];
  readonly streaming?: { readonly text: string; readonly thinking: string; readonly isThinkingPhase: boolean };
  readonly outputs: ReadonlyArray<{ readonly toolUseId: string; readonly output: string; readonly outputTruncated: boolean }>;
  readonly decided: ReadonlyArray<{ readonly toolUseId: string; readonly metadata: GateDetails }>;
  readonly results: ReadonlyArray<Extract<ExtensionToWebviewMessage, { type: 'teamAgentToolResult' }>>;
}

/** A subscribed member run's transcript reader, and the attempt its session file records (`TeamMemberFile.attempt`). */
export interface MemberTranscriptSource {
  readonly attempt: number;
  readonly read: () => MemberTranscript;
}
