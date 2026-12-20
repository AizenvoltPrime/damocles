import * as crypto from 'crypto';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { piSessionDirOf } from '../pi-session/session-store';
import { teamMemberSessionId, teamMembersDir, type AgentSegmentData, type TeamMemberLaunchData } from '../pi-session/agent-records';
import { DAMOCLES_AGENT_LAUNCH_ENTRY, DAMOCLES_AGENT_SEGMENT_ENTRY } from '../pi-session/session-store/constants';
import { takeAgentFile, waitForAgentFile, type AgentFileOwner, type AgentFileStore } from '../pi-session/agent-file-owner';
import { runLifecycleOf, trackRunLifecycle } from '../pi-session/run-lifecycle';
import { MessageBus } from './message-bus';
import { Scratchpad, VERIFICATION_SECTION, type ScratchpadReadStats } from './scratchpad';
import { AgentRunner, busMessageDelivery } from './agent-runner';
import { TeamPersistence, deliveredIdsInSessionFile } from './persistence';
import type { CheckpointWriter } from './checkpoint-writer';
import type { TeamRunTotals } from './runs';
import { buildFailedResumePrompt, buildInterruptedResumePrompt, buildLeadSystemPrompt, buildPendingDispatchNudge, buildSpecialistSystemPrompt } from './prompts';
import type { DomainProfile } from './prompts';
import {
  checkApprovalReadGate,
  checkBriefReadGate,
  checkReviewerReportGate,
  classifyStrandedStandby,
  classifyTerminalContract,
  formatReviewRoundReadyNotification,
  isDeliverableStatus,
  isSpecialistFinal,
  isSpecialistSettled,
} from './review-gate';
import { AGENT_PROFILE_MAP, AGENT_PROFILE_CATALOG } from './agent-profiles.generated';
import { ReviewCoverage, coverageStateError, formatRevision, type CoverageView, type RosterMember } from './review-coverage';
import { addAgentUsage, emptyAgentUsage, subtractAgentUsage, type AgentUsageTotals } from '../../shared/usage-accounting';
import { sessionEffort } from '../../shared/effort-badge';
import { effortBadgeApplies } from '../pi-session/pi-models';
import { stopStopwatch, stopwatchElapsedMs, type Stopwatch } from '../../shared/team-stopwatch';
import type {
  TeamConfig,
  AgentResult,
  AgentMcpContext,
  TeamAgent,
  TeamPhase,
  TeamStatus,
  SpecialistKind,
  ResolvedTeamModel,
  TeamSessionOptions,
  AgentFailure,
  AgentFailureKind,
  AgentStart,
  ScratchpadEntry,
  TeamCheckpoint,
  TeamCheckpointCause,
  TeamCheckpointMember,
  TeamEventLog,
  TeamLogSpawn,
  TeamMessage,
  TeamRunResult,
  TeamStop,
  UndeliveredMessage,
  OperatorSteer,
  NoteSink,
  ReviewStamp,
  ReviewVerdictInput,
  MemberTranscriptSource,
  AgentMessageEntry,
} from './types';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type {
  TeamState,
  TeamRunSummary,
  TeamStopReason,
  TeamAgent as WebviewTeamAgent,
  TeamMessage as WebviewTeamMessage,
  ScratchpadEntry as WebviewScratchpadEntry,
} from '../../shared/types/team';
import type { SteerTargetInfo } from '../../shared/types/subagents';
import type { AgentWindDown } from '../../shared/types/wind-down';
import type { ImageBlock } from '../../shared/types/content';
import type { TerminatedCall } from '../pi-session/terminated-calls';
import type { ShowGateDetails } from '../pi-session/permission-gate';
import { buildRejectedResumePrompt, buildResumePrompt, withResumeNote, wrapSteerMessage } from '../../shared/steer';

const MAX_AGENTS = 5;
const SPECIALIST_DRAIN_TIMEOUT_MS = 30_000;

/**
 * The lead's delivery policy: direct messages only. Every broadcast (scratchpad notices, ledger
 * appends, rejections) is dropped — the lead drives review from tool results and targeted `system`
 * messages, so a fan-out would re-prompt the largest conversation on the team for content it did not
 * ask for. Exported so tests exercise the real predicate instead of a hand-copied duplicate.
 */
export const leadShouldDeliverMessage = (msg: { to: string | null }): boolean => msg.to !== null;

/**
 * The browser tab scope for one LAUNCH of a team agent. `redispatchSpecialist` deliberately reuses
 * `agentId` so the webview card and the on-disk transcript survive a retry, but tabs must not: a failed
 * attempt keeps its tabs open for inspection with its scope entry already dropped, so a retry reusing
 * the bare agentId would adopt those dead tabs and a later success would close them. Always resolve this
 * at LAUNCH time and capture it in the settle handlers — reading it at settle time would pick up an
 * `attempt` a concurrent redispatch has already bumped. A resume reopens the same attempt, whose
 * cancelled run left its tabs behind, so each resume gets its own `.resumeCount` suffix.
 */
const browserScopeIdFor = (agent: TeamAgent, resumeCount: number): string =>
  resumeCount > 0 ? `${agent.agentId}#${agent.attempt}.${resumeCount}` : `${agent.agentId}#${agent.attempt}`;

/** The lead's opening prompt. Its `agent-spawned` entry records a label instead, so a restart reads this. */
const LEAD_OPENING_TASK =
  'Begin your mission. Research the problem space, establish contracts on the scratchpad, then spawn and coordinate your specialists.';

/**
 * How one member session starts. `fresh` creates the attempt's file and prompts `prompt`; `reopen`
 * continues the attempt's existing file from a resume segment.
 */
type MemberLaunch =
  | { kind: 'fresh'; resolution: ResolvedTeamModel; prompt: string; redeliver: UndeliveredMessage[] }
  | { kind: 'reopen'; path: string; segment: AgentSegmentData; initial: AgentStart; redeliver: UndeliveredMessage[] };

/** What a resume does with one member, fixed by `restore` so every failure surfaces before anything launches. */
type ResumePlan =
  | { mode: 'relaunch'; path: string }
  | { mode: 'park'; path: string }
  | { mode: 'restart'; resolution: ResolvedTeamModel };

function domainProfileFor(profileId: string | null): DomainProfile | undefined {
  if (!profileId) return undefined;
  const agentProfile = AGENT_PROFILE_MAP.get(profileId);
  if (!agentProfile) {
    throw new Error(`Unknown agent profile: "${profileId}". Use a valid profile ID from the catalog.`);
  }
  return {
    name: agentProfile.name,
    identity: agentProfile.identity,
    mission: agentProfile.mission,
    rules: agentProfile.rules,
  };
}

const MAX_SPECIALIST_REVIEW_ROUNDS = 2;
const CONFLICT_NUDGE_MAX = 2;
const LEAD_REVIEW_STALL_MAX = 2;
const FORCE_COMPLETED_WAKE =
  '[TEAM FORCE-COMPLETED] The review round was abandoned after repeated prompts; the team has been ' +
  'force-completed with partial results. This is your final turn — no further team actions are possible.';
const leadReviewStrandedBanner = (n: number): string =>
  `⚠️ REVIEW ROUND ABANDONED — the lead did not review ${n} specialist(s) in awaiting-review after ` +
  `repeated prompts; the team was force-completed. Treat the result below as SUSPECT.`;
/** Exported so the wiring test asserts the delivered text against this constant, not a copy. */
export const STRANDED_STANDBY_NUDGE: string =
  'No peer is still working, so no further peer input is coming. If your work is complete and verified, ' +
  'post any final scratchpad and call team_report_complete now. If you are still blocked, message the ' +
  'lead with team_send_message. Do not call team_standby again.';
export const TERMINAL_CONTRACT_NUDGE: string =
  'You ended a turn without a terminal action. If your work is complete and verified, post your final ' +
  'scratchpad and call `team_report_complete` now. If you are waiting on a peer, call `team_standby`; ' +
  'if blocked, message the lead. A bare turn-end is not allowed — do not end again without one of these.';
const CONFLICT_NUDGE_PREFIX = 'You have UNRESOLVED brief conflicts: ';
const CONFLICT_NUDGE_SUFFIX =
  '. Before ending, resolve each via team_request_revision (fix the task/contract) or ' +
  'team_resolve_brief_conflict (dismiss with a written rationale). This is a hard requirement.';

function rejectionCause(call: TerminatedCall): string {
  return call.cause === 'user'
    ? `the user rejected its ${call.toolName} call and its turn ended there`
    : `a hook rejected its ${call.toolName} call and ended its turn`;
}

/** The lead's notice of a specialist turn pi ended after a rejected call, which parks the specialist until the lead acts. */
function specialistRejectionNote(name: string, call: TerminatedCall): string {
  return `Specialist "${name}": ${rejectionCause(call)}. It is waiting for you: message it with team_send_message to continue, or cancel it with team_cancel_specialist.`;
}

/** A member's outcome in the partial results when its last run ended on a rejected call and it filed no report. */
const rejectionOutcome = (call: TerminatedCall): string => `Stopped: ${rejectionCause(call)}.`;

const stopReasonOf = (call: TerminatedCall): TeamStopReason => (call.cause === 'user' ? 'denied' : 'hookDenied');

export const isRejectionStop = (stop: TeamStop | null): stop is TeamStopReason => stop === 'denied' || stop === 'hookDenied';

/** How many of a restored member's undelivered messages, from the first, its run held behind a rejection. */
const leadingHeld = (undelivered: readonly UndeliveredMessage[]): number => {
  const index = undelivered.findIndex((m) => !m.held);
  return index === -1 ? undelivered.length : index;
};

/**
 * Roll one attempt's usage into the agent's cumulative totals and hand them back for the webview.
 * Money spent under a name is never unspent by a redispatch, so the running attempt's figures add to
 * the finished attempts rather than replacing them.
 */
function applyAttemptUsage(agent: TeamAgent, attemptUsage: AgentUsageTotals): AgentUsageTotals {
  agent.totalInputTokens = agent.carriedUsage.totalInputTokens + attemptUsage.totalInputTokens;
  agent.totalOutputTokens = agent.carriedUsage.totalOutputTokens + attemptUsage.totalOutputTokens;
  agent.cacheReadTokens = agent.carriedUsage.cacheReadTokens + attemptUsage.cacheReadTokens;
  agent.cacheCreationTokens = agent.carriedUsage.cacheCreationTokens + attemptUsage.cacheCreationTokens;
  agent.costUsd = agent.carriedUsage.costUsd + attemptUsage.costUsd;
  return usageTotals(agent);
}

const stopwatchOf = (agent: TeamAgent): Stopwatch => ({ activeMs: agent.activeMs, runningSince: agent.runningSince });

/** The attempt's totals, as a completed member's card and the lead's notice show them. */
const completionTally = (agent: TeamAgent): string => `${agent.toolCallCount} tools, ${Math.round(agent.activeMs / 1000)}s`;

/** Closes the agent's open segment at `at`, the time stamped into the entry that closes it. */
function stopAgentStopwatch(agent: TeamAgent, at: number): void {
  Object.assign(agent, stopStopwatch(agent, at));
}

// Names appear in system-written result blocks, where a line break would forge a line and a format character (bidi) can reorder one.
const UNSAFE_NAME_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** Why a roster name is refused, or null. */
function agentNameError(name: string): string | null {
  if (name.length === 0 || name.length > 50) return `Agent name must be 1-50 characters: "${name}"`;
  if (UNSAFE_NAME_CHARACTERS.test(name)) return `Agent name must be one line with no control or format characters: ${JSON.stringify(name)}`;
  return null;
}

function validateRoster(agents: ReadonlyArray<{ name: string; role: TeamAgent['role'] }>): void {
  const seen = new Set<string>();
  for (const { name } of agents) {
    if (seen.has(name)) throw new Error(`Duplicate agent name: "${name}"`);
    const error = agentNameError(name);
    if (error) throw new Error(error);
    seen.add(name);
  }
  if (!agents.some((a) => a.role === 'lead')) throw new Error('Team must have exactly one lead agent');
}

/** Whether `resume` launches a member with this role and checkpointed status. */
function launchesOnResume(role: TeamAgent['role'], status: TeamAgent['status']): boolean {
  return role === 'lead' || status === 'running' || status === 'standby' || status === 'awaiting-review';
}

/**
 * A live checkpoint's members, each member the log spawned after the snapshot (absent or pending there, or at a
 * newer attempt) taken from its spawn: running, that attempt, work fields at zero, the snapshot's cumulative usage
 * and nothing undelivered. `respawned` names them.
 */
function liveRoster(
  checkpoint: TeamCheckpoint,
  spawns: ReadonlyMap<string, TeamLogSpawn>,
): { members: TeamCheckpointMember[]; respawned: Set<string> } {
  const respawned = new Set<string>();
  const fromSpawn = (spawn: TeamLogSpawn, member: TeamCheckpointMember | undefined): TeamCheckpointMember => {
    respawned.add(spawn.name);
    return {
      agentId: spawn.agentId,
      name: spawn.name,
      role: spawn.role,
      attempt: spawn.attempt,
      resumeCount: 0,
      status: 'running',
      undelivered: [],
      usage: member ? { ...member.usage } : emptyAgentUsage(),
      toolCallCount: 0,
    };
  };
  const members = checkpoint.members.map((member) => {
    const spawn = spawns.get(member.name);
    const newer = spawn !== undefined && spawn.agentId === member.agentId && (member.status === 'pending' || spawn.attempt > member.attempt);
    return newer ? fromSpawn(spawn, member) : member;
  });
  const listed = new Set(members.map((m) => m.name));
  for (const spawn of spawns.values()) if (!listed.has(spawn.name)) members.push(fromSpawn(spawn, undefined));
  return { members, respawned };
}

/**
 * Whether the log's last pending-dispatch nudge has no start of a pending member after it, the start that re-arms the
 * nudge. A pending member is at attempt 0 and a redispatch advances the attempt, so such a start is a specialist's attempt-0 spawn.
 */
function pendingDispatchNudgedInLog(log: TeamEventLog): boolean {
  let last = -1;
  log.messages.forEach((m, i) => { if (m.pendingDispatchNudge) last = i; });
  return last !== -1 && !log.spawns.some((s) => s.role === 'specialist' && s.attempt === 0 && s.messagesBefore > last);
}

function usageTotals(agent: TeamAgent): AgentUsageTotals {
  return {
    totalInputTokens: agent.totalInputTokens,
    totalOutputTokens: agent.totalOutputTokens,
    cacheReadTokens: agent.cacheReadTokens,
    cacheCreationTokens: agent.cacheCreationTokens,
    costUsd: agent.costUsd,
  };
}

export class TeamRunner {
  private readonly config: TeamConfig;
  private readonly onMessage: (msg: ExtensionToWebviewMessage) => void;
  // The finalize's own sends, which follow its `team-completed` entry.
  private readonly emitAtTeamEnd: (msg: ExtensionToWebviewMessage) => void;
  private agentRunner = new AgentRunner();

  private messageBus!: MessageBus;
  private scratchpad!: Scratchpad;
  private persistence!: TeamPersistence;

  private agents = new Map<string, TeamAgent>();
  private specialistPromises = new Map<string, Promise<AgentResult>>();
  private specialistAborts = new Map<string, AbortController>();
  private phase: TeamPhase = 'initializing';
  private status: TeamStatus = 'running';
  // Set with status 'cancelled' by the cancel that stopped the run unfinished; a later cancel keeps it.
  private cancelledBy: TeamStop | null = null;
  // Set with status 'failed' by a lead failure that came before any stop and before the synthesis.
  private leadFailure: AgentFailure | null = null;
  private teamAbort = new AbortController();
  private completionResolve: ((result: string) => void) | null = null;
  private completionResolved = false;
  // Each running agent's note sink, keyed by agentId, registered by its runner and dropped when that
  // run tears down. A missing entry is the honest answer that no live run can take a user note.
  private noteSinks = new Map<string, NoteSink>();
  private cancelAttempts = new Map<string, number>();
  private cancellationTimestamps = new Map<string, number>();
  private specialistReviewRounds = new Map<string, number>();
  private reviewedSpecialists = new Set<string>();
  private pendingStandby = new Set<string>();
  private confirmedComplete = new Set<string>();
  // Each specialist's latest team_report_complete sign-off, which becomes its finalResponse. Overwritten
  // per call so a revision round's sign-off replaces the one it revised.
  private reportedSummaries = new Map<string, string>();
  // A stranded standby is nudged once, then converted only after the nudge was DELIVERED and the agent
  // re-parked. `nudgeScheduled` dedups the microtask; `nudgeDelivered` (set inside the microtask) is the
  // classifier's `alreadyNudged` input, so `convert` cannot fire before the agent got its clean turn.
  private nudgeScheduled = new Set<string>();
  private nudgeDelivered = new Set<string>();
  // A specialist that ends a turn owing a terminal action (no team_report_complete / team_standby) is
  // held (owedTerminalAction flips keepAlive true → the session parks instead of settling as terminal
  // `completed`), nudged once (deferred — the lost-wakeup rule), then converted to awaiting-review if it
  // re-offends. Same nudge-once-then-convert cadence as stranded-standby recovery. `terminalNudgeScheduled`
  // dedups the microtask; `terminalNudgeDelivered` (set inside the microtask, at delivery time) is the
  // classifier's `alreadyNudged` input. owedTerminalAction and pendingStandby are mutually exclusive.
  private owedTerminalAction = new Set<string>();
  private terminalNudgeScheduled = new Set<string>();
  private terminalNudgeDelivered = new Set<string>();
  // By name, the call pi ended a member's latest run on, until it runs again. A live specialist waits for the lead with
  // no nudge (`parkedOnRejection`), and a settled member's stop records it. Synthesis leaves it, so the settle can read it.
  private rejections = new Map<string, TerminatedCall>();
  // Holds the lead's turn end for one nudge about specialists it never started; set only while nothing else keeps it alive.
  private owedDispatchNudge = false;
  // Set when that nudge goes out, and checkpointed, since the nudge promises the next bare turn end completes the
  // team, a resumed run's included. Only startSpecialist clears it, so the roster size bounds the nudges.
  private pendingDispatchNudged = false;
  // Open brief conflicts a specialist raised (name → detail). While non-empty the lead cannot explicitly
  // synthesize; on lead turn-end it is nudged (bounded); any completion with an open flag fails loud.
  private briefConflicts = new Map<string, string>();
  private conflictNudges = 0;
  // Consecutive lead turn-ends that left an actionable review round open with no review progress. Reset on
  // any review action (approveSpecialist / requestRevision) and on synthesis teardown, so a methodical lead
  // approving one specialist per turn never trips the cap — only a lead ignoring the round for
  // LEAD_REVIEW_STALL_MAX consecutive no-progress turns is stranded.
  private leadReviewStalls = 0;
  // The last [REVIEW ROUND READY] text delivered for the currently-open round. notifyLeadIfReviewRoundReady
  // has six call sites (each closing a documented deadlock hole) with no dedup, so the same state was
  // rendered and re-sent several times per round — each duplicate a full re-prompt of the lead's whole
  // conversation. Comparing the RENDERED STRING rather than enumerating invalidation triggers is what makes
  // this safe only while formatReviewRoundReadyNotification is a pure function of its arguments and every
  // input the lead must see is one of them (roster with attempts, per-section versions, the lead's read
  // cursor, pending names, operator steers). Cleared whenever the round is no longer open.
  private lastReviewRoundNotification: string | null = null;
  // Reviewer to implementor pairs and which landed revision each sign-off covers.
  private coverage = new ReviewCoverage();
  // Every `/steer` a member's run accepted, in order: listed in the lead's review-round notification and
  // prefixed onto the team's result so the parent sees the redirect.
  private readonly operatorSteers: OperatorSteer[] = [];
  // Each live run's undelivered-message taker and peeker, keyed by agentId; same ownership rule as noteSinks.
  private undeliveredHooks = new Map<string, { take: () => UndeliveredMessage[]; peek: () => UndeliveredMessage[] }>();
  /** Each running member's transcript reader, by agent id, while its run's session is subscribed. */
  private transcriptReaders = new Map<string, MemberTranscriptSource>();
  // Each open member session's hold on its file, which outlives this run's end while a stopped run is still held.
  private memberFileOwners = new Map<AgentSession, AgentFileOwner>();
  // By agent id, the wind-down each card shows now; in memory only, so a reloaded card is sent it with the team.
  private readonly windDowns = new Map<string, AgentWindDown>();
  // Resumes of a member's current attempt, keyed by name. A redispatch starts a new attempt at zero.
  private resumeCounts = new Map<string, number>();
  // The role slot each specialist was dispatched under, which a restart without a session file resolves again.
  private specialistKinds = new Map<string, SpecialistKind>();
  private leadPromise: Promise<AgentResult> | null = null;
  private startTime = Date.now();
  // Filled by `restore`, consumed once by `resume`.
  private resumePlans = new Map<string, ResumePlan>();
  private restoredUndelivered = new Map<string, UndeliveredMessage[]>();
  // Member session files whose delivery records `dropDeliveredMessages` reads before the resume launches, keyed by name.
  private deliveryReads = new Map<string, string>();
  // The `cancelledAt` of the checkpoint `restore` read, whether a crash interrupted the run it holds, and how its lead
  // failed, which the lead's resume prompt states.
  private restoredCheckpointAt: number | null = null;
  private restoredInterrupted = false;
  private restoredLeadFailure: AgentFailureKind | null = null;
  // This run's checkpoint, opened by `run` or `restore`.
  private checkpointWriter!: CheckpointWriter;
  private checkpointKey = 0;
  // The cause the run's first stop sealed its checkpoint with, and the content sealed, null when it could not be built.
  private sealedCause: TeamCheckpointCause | 'reset' | null = null;
  private sealedCheckpoint: TeamCheckpoint | null = null;
  // The last bus message the event log holds, which a live checkpoint's undelivered lists are anchored to.
  private lastLoggedMessageId: string | undefined;
  // The runs before this one, as the event log `restore` read records them.
  private pastRuns: TeamRunSummary[] = [];
  // Opened by the entry that starts this run. The usage baseline is the team's spend before it.
  private currentRun = { toolUseId: '', startTime: 0, toolCount: 0, baseUsage: emptyAgentUsage() };
  // Fixed by the `team-completed` entry, so a member settling after it cannot move what that entry recorded.
  private endedRun: TeamRunSummary | null = null;

  constructor(
    config: TeamConfig,
    onMessage: (msg: ExtensionToWebviewMessage) => void,
  ) {
    this.config = config;
    // A runner that wrote `team-completed` no longer speaks for the team: a resumed runner may own its cards by then.
    this.onMessage = (msg) => { if (this.endedRun === null) onMessage(msg); };
    this.emitAtTeamEnd = onMessage;
  }

  /** Same rule as `onMessage`: once `team-completed` is written, a late settle appends nothing to the log. False when nothing was logged. */
  private appendEntry(entry: Record<string, unknown>): boolean {
    if (this.endedRun !== null) return false;
    const logged = this.persistence.appendTeamEntry(entry);
    this.scheduleCheckpoint();
    return logged;
  }

  private scheduleCheckpoint(): void {
    if (this.endedRun === null) this.checkpointWriter.schedule();
  }

  /** Opens this run's checkpoint. Its key is unique per team, even in the millisecond of the checkpoint a resume restored. */
  private openCheckpoint(): void {
    this.checkpointKey = Math.max(Date.now(), (this.restoredCheckpointAt ?? -1) + 1);
    this.checkpointWriter = this.persistence.createCheckpointWriter(this.config.teamId, this.checkpointKey, () => this.liveCheckpoint());
  }

  /** Resolves once the checkpoint's latest content landed (true) or failed to (false). */
  flushCheckpoint(): Promise<boolean> {
    return this.checkpointWriter.flush();
  }

  /**
   * Once the writer is idle: whether a resumable stop sealed this run's checkpoint and some content of it is on
   * disk. A failed seal over a landed live snapshot still leaves the team resumable, read as interrupted.
   */
  async resumableCheckpointLanded(): Promise<boolean> {
    await this.flushCheckpoint();
    return this.sealedCause !== null && this.sealedCause !== 'reset' && this.checkpointWriter.hasLanded;
  }

  /** Writes the restored state live under this run's new key, before `team-resumed` marks the old key used. */
  persistResumeCheckpoint(): Promise<boolean> {
    this.checkpointWriter.schedule();
    return this.flushCheckpoint();
  }

  async run(): Promise<TeamRunResult> {
    // Before the event log exists, so a refused roster or lead model leaves no log or checkpoint of a team that never ran.
    validateRoster(this.config.agents);
    const lead = this.config.resolveRoleModel('lead');
    // A blocking lead resolution error must fail team creation up front, not silently degrade the lead
    // to the engine default model (the fail-soft the design forbids for a configured-but-unauthed slot).
    if (lead.error) throw new Error(lead.error);
    this.messageBus = new MessageBus(this.config.teamId);
    this.scratchpad = new Scratchpad();
    this.persistence = new TeamPersistence(this.config.cwd, this.config.persistenceSessionId);

    this.persistence.initTeamFile(this.config.teamId);
    this.openCheckpoint();

    const createdAt = new Date().toISOString();
    this.appendEntry({
      type: 'team-created',
      teamId: this.config.teamId,
      toolUseId: this.config.toolUseId,
      title: this.config.title,
      brief: this.config.brief,
      agents: this.config.agents,
      timestamp: createdAt,
    });
    this.beginRun(this.config.toolUseId, createdAt);

    this.installSubscribers();

    const leadModelValue = lead.modelLabel ?? '';

    for (const spec of this.config.agents) {
      this.agents.set(spec.name, {
        agentId: crypto.randomUUID(),
        teamId: this.config.teamId,
        name: spec.name,
        role: spec.role,
        attempt: 0,
        specialization: spec.specialization ?? '',
        description: spec.role === 'lead' ? `Lead: ${this.config.title}` : null,
        task: null,
        status: 'pending',
        model: spec.role === 'lead' ? leadModelValue : '',
        profileId: null,
        activeMs: 0,
        runningSince: null,
        toolCallCount: 0,
        carriedToolCallCount: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        carriedUsage: { totalInputTokens: 0, totalOutputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 },
        // A specialist's slot is resolved at spawn. Until then bill as a charge, since understating a
        // real cost is the worse error.
        dollarBilled: spec.role === 'lead' ? lead.dollarBilled : true,
        ...(spec.role === 'lead' && lead.estimatedCharge ? { estimatedCharge: true as const } : {}),
        effort: null,
        costUsd: 0,
        finalResponse: null,
        result: null,
        error: null,
        logFilePath: null,
      });
    }

    this.emitTeamStarted();

    // Seed the authoritative brief into an immutable, system-owned scratchpad section AFTER the webview
    // has the team registered (emitTeamStarted) and BEFORE any agent runs, so specialists read it as the
    // single source of truth and no agent can overwrite it. The already-registered scratchpad.subscribe
    // handler persists the scratchpad-update, emits teamScratchpadUpdate, and broadcasts the notice.
    this.scratchpad.seedImmutable('mission-brief', this.config.brief);

    // The shared verification ledger: append-only so every agent can record a full-suite result, and
    // fingerprinted by the extension so a later agent can see that this exact tree state was already
    // verified instead of re-running the suite to be sure.
    this.scratchpad.seedAppendOnly(VERIFICATION_SECTION);

    const completionPromise = this.openCompletion();

    const leadSpec = this.config.agents.find(a => a.role === 'lead')!;

    this.setPhase('spawning');

    const leadAgent = this.agents.get(leadSpec.name)!;

    leadAgent.status = 'running';
    leadAgent.task = LEAD_OPENING_TASK;
    const leadSpawnedAt = new Date();
    leadAgent.activeMs = 0;
    leadAgent.runningSince = leadSpawnedAt.getTime();

    this.appendEntry({
      type: 'agent-spawned',
      teamId: this.config.teamId,
      agentId: leadAgent.agentId,
      name: leadSpec.name,
      role: 'lead',
      specialization: `Lead: ${this.config.title}`,
      description: leadAgent.description,
      task: leadAgent.task,
      model: leadAgent.model,
      dollarBilled: leadAgent.dollarBilled,
      ...(leadAgent.estimatedCharge ? { estimatedCharge: true as const } : {}),
      attempt: leadAgent.attempt,
      timestamp: leadSpawnedAt.toISOString(),
    });

    this.onMessage({
      type: 'teamAgentStatusUpdate',
      teamId: this.config.teamId,
      agentId: leadAgent.agentId,
      status: 'running',
      description: leadAgent.description,
      task: leadAgent.task,
      attempt: leadAgent.attempt,
      ...(leadAgent.model ? { model: leadAgent.model } : {}),
      stopwatch: stopwatchOf(leadAgent),
    });

    this.setPhase('working');

    this.launchLead(leadAgent, { kind: 'fresh', resolution: lead, prompt: LEAD_OPENING_TASK, redeliver: [] });

    return this.awaitCompletionAndFinalize(completionPromise);
  }

  /** The promise `synthesizeResult` resolves. Created before any member launches, since any of them can complete the team. */
  private openCompletion(): Promise<string> {
    return new Promise<string>((resolve) => {
      this.completionResolve = resolve;
    });
  }

  /** Start the lead's run and wire its settle path. The caller owns its status, persistence and emits. */
  private launchLead(leadAgent: TeamAgent, launch: MemberLaunch): void {
    const leadName = leadAgent.name;
    const specialists = this.config.agents.filter(a => a.role === 'specialist');
    const leadPrompt = buildLeadSystemPrompt(this.config.title, this.config.brief, specialists, AGENT_PROFILE_CATALOG || undefined, this.config.permissionMode);

    const leadScopeId = this.browserScopeId(leadAgent);
    const leadCtx = this.buildLeadContext(leadAgent.agentId, leadScopeId, leadName, this.teamAbort.signal);
    const leadAttempt = leadAgent.attempt;
    const leadPromise = this.agentRunner.startAgent({
      agentId: leadAgent.agentId,
      name: leadName,
      role: 'lead',
      initial: launch.kind === 'fresh' ? { kind: 'prompt', text: launch.prompt } : launch.initial,
      redeliver: launch.redeliver,
      createSession: () => this.createMemberSession(leadAgent, leadAttempt, LEAD_OPENING_TASK, launch, this.teamAbort.signal, (store, resolution, signal) => {
        // ONE toolset call per spawn. Names, customTools and the MCP snapshot used to be three
        // separate live reads inside this one object literal, so an `mcp__*` name could reach `tools:`
        // with no matching definition — pi registers a name only from a definition and
        // drops the mismatch with no error, no warning and no log. Called INSIDE this per-spawn arrow
        // (never hoisted to a construction-time local) for the same reason `buildExtensionFactory` is:
        // it must read live panel state at spawn, or a server the user enabled mid-run is missed.
        const { toolNames, customTools, mcp, readOnly, deferrableToolNames, promptSections } = this.config.engine.buildAgentToolset(leadCtx);
        return this.config.engine.createSession({
          cwd: this.config.cwd,
          systemPrompt: [leadPrompt, ...promptSections].join('\n\n'),
          role: 'lead',
          ...(resolution?.model ? { model: resolution.model } : {}),
          ...(resolution?.thinkingLevel ? { thinkingLevel: resolution.thinkingLevel } : {}),
          tools: [...toolNames, ...mcp.names],
          customTools,
          directMcpToolNames: mcp.direct,
          excludeTools: ['edit'],
          extensionFactory: this.config.engine.buildExtensionFactory(leadCtx, mcp, readOnly, deferrableToolNames),
          store,
          signal,
        });
      }),
      forgetSession: (session) => this.forgetMemberSession(session),
      abortSignal: this.teamAbort.signal,
      messageBus: this.messageBus,
      bindNoteDelivery: (deliver) => this.bindNoteDelivery(leadAgent.agentId, deliver),
      bindTakeUndelivered: (take, peek) => this.bindTakeUndelivered(leadAgent.agentId, take, peek),
      bindTranscript: (source) => this.bindTranscript(leadAgent.agentId, source),
      onStateBoundary: () => this.scheduleCheckpoint(),
      onMessage: this.onMessage,
      onWindDown: (windDown) => this.publishWindDown(leadAgent.agentId, windDown),
      teamId: this.config.teamId,
      onTurnEnd: () => {
        leadAgent.status = 'monitoring';
        // The owed nudge wakes the lead at once with nothing running, so its card stays as it is.
        if (!this.owedDispatchNudge) {
          this.onMessage({
            type: 'teamAgentStatusUpdate',
            teamId: this.config.teamId,
            agentId: leadAgent.agentId,
            status: 'monitoring',
            progressSummary: 'Waiting for specialists',
          });
        }
        this.nudgeLeadOnOpenConflicts(leadName);
        this.nudgeLeadOnOpenReviewRound(leadName);
        this.nudgeLeadOnPendingDispatch(leadName);
      },
      onReconcileBeforeEnd: () => this.reconcilePendingDispatch(),
      onKeepAliveResume: () => {
        leadAgent.status = 'running';
        this.onMessage({
          type: 'teamAgentStatusUpdate',
          teamId: this.config.teamId,
          agentId: leadAgent.agentId,
          status: 'running',
        });
      },
      shouldDeliverMessage: leadShouldDeliverMessage,
      // A pending specialist has no run that could wake the lead, so only the owed nudge holds the lead for it.
      keepAlive: () => !this.completionResolved && (this.owedDispatchNudge || this.leadHasSpecialistToAwait()),
      onToolCall: (_toolName, count) => {
        leadAgent.toolCallCount = leadAgent.carriedToolCallCount + count;
        this.currentRun.toolCount++;
      },
      onRunRejected: (call) => this.stopOnLeadRejection(leadName, call),
      onUsageUpdate: (usage) => {
        const totals = applyAttemptUsage(leadAgent, {
          totalInputTokens: usage.inputTokens,
          totalOutputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          costUsd: usage.costUsd,
        });
        this.onMessage({
          type: 'teamAgentUsageUpdate',
          teamId: this.config.teamId,
          agentId: leadAgent.agentId,
          ...totals,
        });
      },
      onCost: (delta) => this.config.engine.onAgentCost(delta),
    });
    this.leadPromise = leadPromise;

    // Set once the settle handler has written this run's `agent-completed`, so the throw path writes no second one.
    let settledAs: AgentResult['status'] | null = null;
    leadPromise.then((result) => {
      // Only a team that completed turns the abort that released its lead into a completion; a stop or a failure does not.
      const effectiveStatus = result.status === 'cancelled'
        && this.completionResolved
        && this.status === 'running'
        ? 'completed'
        : result.status;

      leadAgent.status = effectiveStatus;
      // Auto-close the lead's browser tab(s) only on success; a failed/cancelled lead keeps its tab open
      // for inspection. disposeBrowserScope always drops the scope registry entry (no-op if browser off).
      this.config.engine.disposeBrowserScope(leadScopeId, effectiveStatus === 'completed');
      // Keyed by agentId, not the browser scope id — see TeamEngine.cancelAgentDialogs. Unconditional:
      // unlike a tab, a modal naming a finished agent is never worth keeping open for inspection.
      this.config.engine.cancelAgentDialogs(leadAgent.agentId);
      const completedAt = new Date();
      stopAgentStopwatch(leadAgent, completedAt.getTime());
      leadAgent.toolCallCount = leadAgent.carriedToolCallCount + result.toolCallCount;
      applyAttemptUsage(leadAgent, result);
      leadAgent.finalResponse = result.finalResponse;
      leadAgent.result = result.finalResponse;
      if (result.failure) leadAgent.error = result.failure.message;

      this.appendEntry({
        type: 'agent-completed',
        teamId: this.config.teamId,
        toolUseId: this.currentRun.toolUseId,
        agentId: leadAgent.agentId,
        name: leadAgent.name,
        status: effectiveStatus,
        result: result.finalResponse,
        toolCallCount: leadAgent.toolCallCount,
        totalInputTokens: result.totalInputTokens,
        totalOutputTokens: result.totalOutputTokens,
        cacheReadTokens: result.cacheReadTokens,
        cacheCreationTokens: result.cacheCreationTokens,
        costUsd: result.costUsd,
        ...this.stopReasonField(leadName),
        timestamp: completedAt.toISOString(),
      });
      settledAs = effectiveStatus;

      this.emitSettledStatus(leadAgent, effectiveStatus);

      if (result.status === 'failed') {
        this.stopOnLeadFailure(result.failure ?? { kind: 'run', message: result.finalResponse ?? 'unknown error' }, result.undelivered);
        this.teamAbort.abort();
      }

      if (!this.completionResolved) {
        // A failed lead's text is its error and partial output, never a synthesis, as on its throw path below.
        this.synthesizeResult(result.status === 'failed'
          ? this.buildPartialResults()
          : result.finalResponse ?? 'Lead agent completed without explicit synthesis.');
      }
    }).catch((err) => {
      const error = err instanceof Error ? err.message : String(err);
      leadAgent.error = error;
      if (settledAs !== null) console.error(`[TeamRunner] Settling lead "${leadName}" threw after it settled ${settledAs}:`, err);
      const status = settledAs ?? this.recordThrownSettle(leadAgent);
      this.config.engine.disposeBrowserScope(leadScopeId, false);
      this.config.engine.cancelAgentDialogs(leadAgent.agentId);
      this.emitSettledStatus(leadAgent, status);
      if (status === 'failed') this.stopOnLeadFailure({ kind: 'run', message: error });
      this.teamAbort.abort();
      if (!this.completionResolved) {
        this.synthesizeResult(this.buildPartialResults());
      }
    });
  }

  /** A lead run pi ended on a rejected call stops the team as the user's Stop does, unless a stop, a failure or the synthesis came first. */
  private stopOnLeadRejection(leadName: string, call: TerminatedCall): void {
    if (this.completionResolved) return;
    this.rejections.set(leadName, call);
    this.cancel(stopReasonOf(call));
  }

  /**
   * A lead failure is the run's stop unless a stop or the synthesis came first. It runs before the abort,
   * so the checkpoint records the members' live statuses. `leadUndelivered` is what the failed run read before its
   * hooks went; a run that threw has none.
   */
  private stopOnLeadFailure(failure: AgentFailure, leadUndelivered?: UndeliveredMessage[]): void {
    if (this.cancelledBy !== null || this.leadFailure !== null || this.completionResolved) return;
    this.sealCheckpoint({ stoppedBy: 'failed', leadFailure: failure.kind }, leadUndelivered);
    this.status = 'failed';
    this.leadFailure = failure;
  }

  /** Wait for the synthesis, drain the members, and record the team's end. */
  private async awaitCompletionAndFinalize(completionPromise: Promise<string>): Promise<TeamRunResult> {
    try {
      const synthesizedResult = await completionPromise;

      const allPromises = [...(this.leadPromise ? [this.leadPromise] : []), ...this.specialistPromises.values()];
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const drainTimeout = new Promise<void>(resolve => {
        drainTimer = setTimeout(resolve, SPECIALIST_DRAIN_TIMEOUT_MS);
      });
      await Promise.race([Promise.allSettled(allPromises), drainTimeout]);
      if (drainTimer) clearTimeout(drainTimer);

      const stillRunning = [...this.agents.values()].filter(a => a.status === 'running' || a.status === 'pending' || a.status === 'awaiting-review' || a.status === 'standby');
      if (stillRunning.length > 0 && !this.teamAbort.signal.aborted) {
        this.teamAbort.abort();
        await Promise.race([
          Promise.allSettled(allPromises),
          new Promise<void>(resolve => setTimeout(resolve, 2_000)),
        ]);
      }

      // Force a terminal status on anything the drain timeout left behind. These agents never reached
      // their own settle handler, so this is the ONLY place their browser scope is released — without it
      // a wedged agent's scope entry and tabs outlive the team. Tabs stay OPEN (this is not a real
      // success, and the page is worth inspecting); disposeScope is idempotent, so an agent that later
      // settles anyway does not double-dispose.
      const finalStatus = this.status === 'running' ? 'completed' : this.status;
      const finalized = new Set<TeamAgent>();
      for (const agent of this.agents.values()) {
        if (agent.status === 'pending') {
          agent.status = 'cancelled';
        } else if (agent.status === 'running' || agent.status === 'awaiting-review' || agent.status === 'standby' || agent.status === 'monitoring') {
          agent.status = finalStatus === 'completed' ? 'completed' : 'cancelled';
        } else {
          continue;
        }
        finalized.add(agent);
        this.config.engine.disposeBrowserScope(this.browserScopeId(agent), false);
        this.config.engine.cancelAgentDialogs(agent.agentId);
      }

      this.rewriteCheckpointAfterDrain();
      this.setPhase('complete');
      this.status = finalStatus;

      const completedAt = new Date().toISOString();
      const endedAt = Date.parse(completedAt);
      const endedRun: TeamRunSummary = { ...this.runSummary(), endTime: endedAt };
      for (const agent of this.agents.values()) {
        if (agent.runningSince !== null) finalized.add(agent);
        stopAgentStopwatch(agent, endedAt);
      }
      this.endedRun = endedRun;
      const runTotals = this.runTotals(endedRun);
      this.persistence.appendTeamEntry({
        type: 'team-completed',
        teamId: this.config.teamId,
        status: finalStatus,
        synthesizedResult,
        agentResults: [...this.agents.values()].map(a => ({
          agentId: a.agentId,
          name: a.name,
          status: a.status,
          toolCallCount: a.toolCallCount,
        })),
        run: runTotals,
        timestamp: completedAt,
      });
      // A member that settles after `team-completed` sends nothing, so these are the only updates that bring the
      // card of one finalize forced terminal, or whose segment it closed, to the state that entry recorded.
      // Built before the await, where a late settle can still change the member.
      const finalUpdates: ExtensionToWebviewMessage[] = [...finalized].map((agent) => ({
        type: 'teamAgentStatusUpdate',
        teamId: this.config.teamId,
        agentId: agent.agentId,
        status: agent.status,
        attempt: agent.attempt,
        stopwatch: stopwatchOf(agent),
        stopReason: this.stopReasonField(agent.name).stopReason ?? null,
      }));

      // Before the persistence flush, which reports the writer's failures.
      const resumable = await this.resumableCheckpointLanded();
      try {
        await this.persistence.flush();
      } catch (err) {
        const count = err instanceof AggregateError ? err.errors.length : 1;
        console.error(`[TeamRunner] Persistence flush failed (${count} write error(s)):`, err);
      }

      for (const update of finalUpdates) this.emitAtTeamEnd(update);
      this.emitAtTeamEnd({
        type: 'teamCompleted',
        teamId: this.config.teamId,
        status: finalStatus,
        result: synthesizedResult,
        run: endedRun,
      });

      if (this.cancelledBy !== null) {
        const rejectedTool = isRejectionStop(this.cancelledBy) ? this.rejections.get(this.findLeadName() ?? '')?.toolName : undefined;
        return { status: 'cancelled', text: synthesizedResult, stop: this.cancelledBy, resumable, ...(rejectedTool !== undefined ? { rejectedTool } : {}) };
      }
      if (this.leadFailure !== null) return { status: 'failed', text: synthesizedResult, failure: this.leadFailure, resumable };
      return { status: 'completed', text: synthesizedResult };
    } finally {
      if (!this.teamAbort.signal.aborted) {
        this.teamAbort.abort();
      }
    }
  }

  /**
   * Wire the MessageBus + Scratchpad fan-out: every bus message is persisted as an `agent-message` entry
   * and emitted as a `teamMessage` (the Team Timeline), and every scratchpad mutation is persisted, emitted
   * as a `teamScratchpadUpdate` (the Scratchpad tab), and broadcast as a notice. Installed from `run()`;
   * a test drives it directly to cover the runner<->agent seam without a live pi engine.
   */
  private installSubscribers(): void {
    this.messageBus.subscribe((msg) => {
      const entry: AgentMessageEntry = {
        type: 'agent-message',
        teamId: this.config.teamId,
        messageId: msg.messageId,
        from: msg.from,
        to: msg.to,
        content: msg.content,
        ...(msg.kind ? { kind: msg.kind } : {}),
        ...(msg.pendingDispatchNudge ? { pendingDispatchNudge: true } : {}),
        timestamp: new Date(msg.timestamp).toISOString(),
      };
      const logged = this.appendEntry(entry);
      if (logged) this.lastLoggedMessageId = msg.messageId;

      this.onMessage({
        type: 'teamMessage',
        teamId: this.config.teamId,
        message: this.toWebviewMessage(msg),
      });
    });

    this.scratchpad.subscribe((entry) => {
      this.appendEntry({
        type: 'scratchpad-update',
        teamId: this.config.teamId,
        section: entry.section,
        content: entry.content,
        // `author` is the section's owner: a non-owner write is rejected and a seeded section stays system's.
        author: entry.author,
        immutable: this.scratchpad.isImmutable(entry.section),
        appendOnly: this.scratchpad.isAppendOnly(entry.section),
        version: entry.version,
        timestamp: new Date(entry.timestamp).toISOString(),
      });

      this.onMessage({
        type: 'teamScratchpadUpdate',
        teamId: this.config.teamId,
        entry: this.toWebviewScratchpadEntry(entry),
      });

      // The broadcast still fires for every write: it feeds the `agent-message` JSONL record, the
      // `teamMessage` timeline emission, and `getInbox`/`team_read_messages`. Only DELIVERY is selective
      // — the message kind lets each agent's shouldDeliverMessage decide, so a running agent is never
      // re-prompted mid-task by a peer's write. A ledger append is a distinct kind that reaches no
      // inbox at all: it is pull-only, so waking a standby agent for a peer's test run would re-prompt
      // a whole conversation with content that cannot advance it.
      this.messageBus.broadcast(
        entry.author,
        `[Scratchpad update] "${entry.section}" updated by ${entry.author} (v${entry.version})`,
        this.scratchpad.isAppendOnly(entry.section) ? 'ledger-notice' : 'scratchpad-notice',
      );
    });

    this.scratchpad.subscribeRejection((rejection) => {
      this.appendEntry({
        type: 'scratchpad-ownership-rejected',
        teamId: this.config.teamId,
        section: rejection.section,
        attemptedBy: rejection.attemptedBy,
        owner: rejection.owner,
        reason: rejection.reason,
        timestamp: new Date(rejection.timestamp).toISOString(),
      });
      console.error(
        `[Scratchpad] "${rejection.attemptedBy}" attempted to overwrite "${rejection.section}" owned by "${rejection.owner}" — rejected`,
      );
      this.messageBus.broadcast(
        'system',
        `[Scratchpad] "${rejection.attemptedBy}" attempted to overwrite "${rejection.section}" (owned by "${rejection.owner}") — rejected`,
      );
    });
  }

  startSpecialist(name: string, description: string, task: string, profileId?: string, kind?: SpecialistKind, reviews?: string[]): string {
    // Unlike approve/revision/cancel (whose status guards throw naturally once synthesizeResult released
    // every agent to completed), a pending agent would still pass this method's guards after completion —
    // and launch a real LLM session killed only by the drain window. Fail loud instead.
    if (this.completionResolved) {
      throw new Error('Team already completed — no further team actions are possible');
    }
    const agent = this.agents.get(name);
    if (!agent) {
      throw new Error(`Unknown agent: ${name}`);
    }
    if (agent.status !== 'pending') {
      const reRun = (agent.status === 'failed' || agent.status === 'cancelled')
        ? ' — use team_redispatch_specialist to re-run it'
        : '';
      throw new Error(`Agent "${name}" already spawned (status: ${agent.status})${reRun}`);
    }
    const runningCount = [...this.agents.values()].filter(a => a.status === 'running').length;
    if (runningCount >= MAX_AGENTS) {
      throw new Error(`Max ${MAX_AGENTS} concurrent agents reached`);
    }

    const domainProfile = domainProfileFor(profileId ?? null);
    const declared = this.coverage.validateDeclaration(name, kind ?? 'implementor', reviews, this.reviewRoster(), this.coverageView);

    // Resolve the specialist's model from the role slot (`kind` selects implementor vs reviewer settings)
    // BEFORE mutating agent state. A configured-but-unresolvable/unauthed slot throws — surfaced to the
    // lead as a spawn tool error. Resolving first keeps the agent 'pending' on failure (no ghost 'running'
    // agent that blocks re-spawn, counts as active, and eats a MAX_AGENTS slot).
    const resolution = this.config.resolveRoleModel(kind ?? 'implementor');
    if (resolution.error) throw new Error(resolution.error);

    // Any lead progress action resets the stall budget (consecutive-stall semantics): a lead spawning
    // work is not stranded, even if an open review round outlives this turn.
    this.leadReviewStalls = 0;
    this.pendingDispatchNudged = false;

    agent.specialization = task;
    agent.description = description;
    agent.task = task;
    agent.status = 'running';
    const spawnedAt = new Date();
    agent.activeMs = 0;
    agent.runningSince = spawnedAt.getTime();
    agent.profileId = profileId ?? null;
    this.specialistKinds.set(name, kind ?? 'implementor');
    this.coverage.declare(name, declared);
    agent.model = resolution.modelLabel ?? '';
    agent.dollarBilled = resolution.dollarBilled;
    if (resolution.estimatedCharge) agent.estimatedCharge = true;
    else delete agent.estimatedCharge;

    this.appendEntry({
      type: 'agent-spawned',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      name: agent.name,
      role: 'specialist',
      specialization: task,
      description,
      task,
      model: agent.model,
      dollarBilled: agent.dollarBilled,
      ...(agent.estimatedCharge ? { estimatedCharge: true as const } : {}),
      profileId: agent.profileId,
      attempt: agent.attempt,
      kind: kind ?? 'implementor',
      ...(declared ? { reviews: declared } : {}),
      timestamp: spawnedAt.toISOString(),
    });

    this.onMessage({
      type: 'teamAgentStatusUpdate',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      status: 'running',
      description,
      task,
      dollarBilled: agent.dollarBilled,
      ...(agent.estimatedCharge ? { estimatedCharge: true as const } : {}),
      attempt: agent.attempt,
      ...(agent.model ? { model: agent.model } : {}),
      stopwatch: stopwatchOf(agent),
    });

    this.launchSpecialist(name, agent, { kind: 'fresh', resolution, prompt: task, redeliver: [] }, domainProfile);
    return agent.agentId;
  }

  /**
   * Shared session-launch body for both fresh spawns (`startSpecialist`) and re-runs
   * (`redispatchSpecialist`). PURE extraction — builds the specialist prompt, wires the AbortController +
   * team-abort propagation, constructs the AgentRunConfig closures, starts the runner, and records the
   * promise. Callers own agent-state mutation, persistence, and the `teamAgentStatusUpdate` emit.
   */
  private launchSpecialist(
    name: string,
    agent: TeamAgent,
    launch: MemberLaunch,
    domainProfile: DomainProfile | undefined,
  ): void {
    const task = agent.specialization;
    const leadAgent = [...this.agents.values()].find(a => a.role === 'lead');
    // Every reviewer gets its review assignment, a reviewer of nobody included.
    const reviews = this.specialistKinds.get(name) === 'reviewer' ? this.coverage.declared(name) ?? [] : undefined;
    const specialistPrompt = buildSpecialistSystemPrompt(
      name,
      this.config.title,
      task,
      leadAgent?.name ?? 'lead',
      domainProfile,
      this.config.permissionMode,
      reviews,
    );

    // Resolved ONCE per launch and captured by both settle handlers below: a redispatch bumps
    // `agent.attempt`, so re-reading it at settle time would dispose the NEW attempt's scope.
    const browserScopeId = this.browserScopeId(agent);
    const attempt = agent.attempt;

    const specialistAbort = new AbortController();
    this.specialistAborts.set(name, specialistAbort);
    // Propagate a team-wide abort. If the team already aborted before this specialist spawned, the
    // 'abort' event won't fire again, so abort eagerly; otherwise listen once (auto-removed on fire).
    if (this.teamAbort.signal.aborted) {
      specialistAbort.abort();
    } else {
      this.teamAbort.signal.addEventListener('abort', () => specialistAbort.abort(), { once: true });
    }
    const specialistCtx = this.buildSpecialistContext(agent.agentId, browserScopeId, name, specialistAbort.signal);

    const promise = this.agentRunner.startAgent({
      agentId: agent.agentId,
      name,
      role: 'specialist',
      initial: launch.kind === 'fresh' ? { kind: 'prompt', text: launch.prompt } : launch.initial,
      redeliver: launch.redeliver,
      createSession: () => this.createMemberSession(agent, attempt, task, launch, specialistAbort.signal, (store, resolution, signal) => {
        // ONE toolset call per spawn, inside this per-spawn arrow — see the lead spawn site above for
        // why both properties (single read, live-at-spawn) are load-bearing.
        const { toolNames, customTools, mcp, readOnly, deferrableToolNames, promptSections } = this.config.engine.buildAgentToolset(specialistCtx);
        return this.config.engine.createSession({
          cwd: this.config.cwd,
          systemPrompt: [specialistPrompt, ...promptSections].join('\n\n'),
          role: 'specialist',
          ...(resolution?.model ? { model: resolution.model } : {}),
          ...(resolution?.thinkingLevel ? { thinkingLevel: resolution.thinkingLevel } : {}),
          tools: [...toolNames, ...mcp.names],
          customTools,
          directMcpToolNames: mcp.direct,
          excludeTools: ['edit'],
          extensionFactory: this.config.engine.buildExtensionFactory(specialistCtx, mcp, readOnly, deferrableToolNames),
          store,
          signal,
        });
      }),
      forgetSession: (session) => this.forgetMemberSession(session),
      abortSignal: specialistAbort.signal,
      messageBus: this.messageBus,
      bindNoteDelivery: (deliver) => this.bindNoteDelivery(agent.agentId, deliver),
      bindTakeUndelivered: (take, peek) => this.bindTakeUndelivered(agent.agentId, take, peek),
      bindTranscript: (source) => this.bindTranscript(agent.agentId, source),
      onStateBoundary: () => this.scheduleCheckpoint(),
      onMessage: this.onMessage,
      onWindDown: (windDown) => this.publishWindDown(agent.agentId, windDown),
      teamId: this.config.teamId,
      getReportedSummary: () => this.reportedSummaries.get(name) ?? null,
      keepAlive: () => {
        if (this.completionResolved) return false;
        if (this.parkedOnRejection(name)) return true;
        if (this.pendingStandby.has(name)) return true;
        if (this.owedTerminalAction.has(name)) return true;
        if (this.confirmedComplete.has(name)) {
          const rounds = this.specialistReviewRounds.get(name) ?? 0;
          return rounds < MAX_SPECIALIST_REVIEW_ROUNDS;
        }
        return false;
      },
      shouldDeliverMessage: (msg) => this.specialistShouldDeliver(name, msg),
      onTurnEnd: () => {
        const rejected = this.rejections.get(name);
        if (rejected && this.parkedOnRejection(name)) {
          if (agent.status === 'standby') return;
          agent.status = 'standby';
          this.onMessage({ type: 'teamAgentStatusUpdate', teamId: this.config.teamId, agentId: agent.agentId, status: 'standby', stopReason: stopReasonOf(rejected) });
          // A parked specialist counts as settled for the round, and it can no longer wake a standby peer.
          this.notifyLeadIfReviewRoundReady();
          this.resolveStrandedStandbys();
        } else if (this.confirmedComplete.has(name) && agent.status !== 'awaiting-review') {
          agent.status = 'awaiting-review';
          const rounds = this.specialistReviewRounds.get(name) ?? 0;
          this.onMessage({
            type: 'teamAgentStatusUpdate',
            teamId: this.config.teamId,
            agentId: agent.agentId,
            status: 'awaiting-review',
            progressSummary: `Awaiting review (${rounds}/${MAX_SPECIALIST_REVIEW_ROUNDS} revisions used)`,
          });
          this.notifyLeadIfReviewRoundReady();
          // This specialist just became the last to settle; a PEER may now be stranded in standby with
          // no running agent left to wake it. This settle happens in onTurnEnd (the runner stays parked;
          // its promise.then never fires), so recovery must run here too.
          this.resolveStrandedStandbys();
        } else if (this.pendingStandby.has(name) && agent.status !== 'standby') {
          agent.status = 'standby';
          this.onMessage({
            type: 'teamAgentStatusUpdate',
            teamId: this.config.teamId,
            agentId: agent.agentId,
            status: 'standby',
            progressSummary: 'Waiting for peer input',
          });
          this.resolveStrandedStandbys();
        }
      },
      onReconcileBeforeEnd: () => this.reconcileTerminalContract(name),
      onKeepAliveResume: () => {
        this.pendingStandby.delete(name);
        // Discharge the grace hold on wake (mirror pendingStandby). Do NOT clear the nudge-tracking sets
        // here: the deferred nudge is what woke the agent, so clearing terminalNudgeDelivered would let
        // the classifier re-nudge on the next bare end forever instead of converting.
        this.owedTerminalAction.delete(name);
        const wasParked = this.rejections.delete(name);
        agent.status = 'running';
        this.onMessage({
          type: 'teamAgentStatusUpdate',
          teamId: this.config.teamId,
          agentId: agent.agentId,
          status: 'running',
          ...(wasParked ? { stopReason: null } : {}),
        });
      },
      onToolCall: (_toolName, count) => {
        agent.toolCallCount = agent.carriedToolCallCount + count;
        this.currentRun.toolCount++;
      },
      onRunRejected: (call) => {
        if (this.completionResolved) return;
        // Set before the note, so the lead's keepAlive already counts it parked when the note wakes the lead.
        this.rejections.set(name, call);
        const leadName = this.findLeadName();
        if (leadName) this.messageBus.send('system', leadName, specialistRejectionNote(name, call));
      },
      onUsageUpdate: (usage) => {
        const totals = applyAttemptUsage(agent, {
          totalInputTokens: usage.inputTokens,
          totalOutputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          costUsd: usage.costUsd,
        });
        this.onMessage({
          type: 'teamAgentUsageUpdate',
          teamId: this.config.teamId,
          agentId: agent.agentId,
          ...totals,
        });
      },
      onCost: (delta) => this.config.engine.onAgentCost(delta),
    });

    // Set once the settle handler has written this run's `agent-completed`, so the throw path writes no second one.
    let settledAs: AgentResult['status'] | null = null;
    promise.then((result) => {
      const wasApproved = this.reviewedSpecialists.has(name);
      // Only a team that completed turns the abort that released its member into a completion; a stop, a lead failure or
      // a rejection the member was parked on does not.
      const effectiveStatus = result.status === 'cancelled'
        && (this.completionResolved || wasApproved)
        && this.status === 'running'
        && !this.rejections.has(name)
        ? 'completed'
        : result.status;
      agent.status = effectiveStatus;
      // Auto-close this specialist's browser tab(s) only on success; a failed/cancelled specialist keeps
      // its tab open for inspection. disposeBrowserScope always drops the scope registry entry.
      this.config.engine.disposeBrowserScope(browserScopeId, effectiveStatus === 'completed');
      this.config.engine.cancelAgentDialogs(agent.agentId);
      const completedAt = new Date();
      stopAgentStopwatch(agent, completedAt.getTime());
      agent.toolCallCount = agent.carriedToolCallCount + result.toolCallCount;
      applyAttemptUsage(agent, result);
      agent.finalResponse = result.finalResponse;
      agent.result = result.finalResponse;
      if (result.failure) agent.error = result.failure.message;

      // This entry carries one attempt's own usage, never the running total: the loader sums the
      // entries per agent name, so a cumulative figure here would count the earlier attempts twice.
      this.appendEntry({
        type: 'agent-completed',
        teamId: this.config.teamId,
        toolUseId: this.currentRun.toolUseId,
        agentId: agent.agentId,
        name: agent.name,
        status: effectiveStatus,
        result: result.finalResponse,
        toolCallCount: agent.toolCallCount,
        totalInputTokens: result.totalInputTokens,
        totalOutputTokens: result.totalOutputTokens,
        cacheReadTokens: result.cacheReadTokens,
        cacheCreationTokens: result.cacheCreationTokens,
        costUsd: result.costUsd,
        ...this.stopReasonField(name),
        timestamp: completedAt.toISOString(),
      });
      settledAs = effectiveStatus;

      this.emitSettledStatus(agent, effectiveStatus);
      // An ended run can no longer report, so a re-review it owed is gone with it.
      this.coverage.clearReReview(name);
      // The raw status: an approved or synthesis-released run settles `cancelled`, and synthesis clears the round counts.
      if (result.status === 'completed' && !wasApproved && !this.completionResolved) this.landRevision(name);

      if (!wasApproved) {
        const leadName = [...this.agents.values()].find(a => a.role === 'lead')?.name;
        if (leadName) {
          const failure = effectiveStatus === 'failed' ? result.failure : undefined;
          const statusText = effectiveStatus === 'completed'
            ? `completed (${completionTally(agent)})`
            : failure
              ? `${failure.kind === 'start' ? 'failed to start' : 'failed'}: ${failure.message}`
              : effectiveStatus;
          // Re-running cannot fix a start failure, which is a missing model, sign-in or session setup.
          const reRun = failure && failure.kind !== 'start'
            ? ', and re-run it with team_redispatch_specialist if its work is still needed'
            : '';
          this.messageBus.send('system', leadName,
            `Specialist "${name}" ${statusText}. Read their scratchpad section for findings${reRun}.`,
          );
        }
      }

      this.notifyLeadIfReviewRoundReady();
      this.resolveStrandedStandbys();
    }).catch((err) => {
      agent.error = err instanceof Error ? err.message : String(err);
      if (settledAs !== null) console.error(`[TeamRunner] Settling specialist "${name}" threw after it settled ${settledAs}:`, err);
      const status = settledAs ?? this.recordThrownSettle(agent);
      this.config.engine.disposeBrowserScope(browserScopeId, false);
      this.config.engine.cancelAgentDialogs(agent.agentId);
      this.coverage.clearReReview(name);
      this.emitSettledStatus(agent, status);

      const leadName = [...this.agents.values()].find(a => a.role === 'lead')?.name;
      if (leadName && settledAs === null) {
        this.messageBus.send('system', leadName, `Specialist "${name}" failed: ${agent.error}`);
      }

      this.notifyLeadIfReviewRoundReady();
      this.resolveStrandedStandbys();
    });

    this.specialistPromises.set(name, promise);
  }

  /** A specialist's delivery policy, read live at each delivery and by a resume's replay of the log tail. */
  private specialistShouldDeliver(name: string, msg: { from: string; to: string | null; kind?: TeamMessage['kind'] }): boolean {
    if (this.confirmedComplete.has(name) && msg.to === null) {
      return false;
    }
    // A ledger append never re-prompts anyone: it is a pull surface, and a peer's test run cannot
    // advance an agent parked on someone's findings.
    if (msg.kind === 'ledger-notice') {
      return false;
    }
    // A scratchpad notice re-prompts only an agent that is actually waiting for peer content. A
    // `running` specialist pulls shared state with team_read_scratchpad when it needs it (both
    // specialist prompts require reading peer sections before reporting complete), so pushing every
    // peer write at it only pays for its whole context again. Standby is the state whose entire
    // purpose is to wake on peer content, so it still receives them.
    if (msg.kind === 'scratchpad-notice' && !this.pendingStandby.has(name)) {
      return false;
    }
    // Parked on a rejection, it waits for the lead's own message; a notice the lead's write raised is not one, and a
    // peer's message stays in its inbox for team_read_messages.
    if (this.parkedOnRejection(name)) return msg.kind === undefined && msg.from === this.findLeadName();
    return true;
  }

  /**
   * Re-run a `failed` or `cancelled` specialist as a fresh attempt. REUSES the existing `agentId` so the
   * card survives; the attempt gets its own pi session file beside the earlier ones. `completed`
   * is terminal (redo an approved role via revision, not re-dispatch). Resets all per-attempt bookkeeping
   * so a full fresh review round can run, but does NOT clear open briefConflicts (safety flags are never
   * silently dropped — the lead resolves those via the status-independent team_resolve_brief_conflict).
   */
  redispatchSpecialist(name: string, description: string, task: string, profileId?: string, kind?: SpecialistKind, reviews?: string[]): string {
    // Same post-completion hole as startSpecialist: a failed/cancelled agent passes the status guards
    // after synthesizeResult, so without this a late redispatch would launch a real session.
    if (this.completionResolved) {
      throw new Error('Team already completed — no further team actions are possible');
    }
    const agent = this.agents.get(name);
    if (!agent) {
      throw new Error(`Unknown agent: ${name}`);
    }
    if (agent.role !== 'specialist') {
      throw new Error(`Agent "${name}" is not a specialist`);
    }
    if (agent.status === 'pending') {
      throw new Error(`Agent "${name}" has never been dispatched (status: pending) — use team_spawn_specialist to start it`);
    }
    if (agent.status === 'completed') {
      throw new Error(`Agent "${name}" is completed: its work is final, its session has ended and no tool reopens it. Give follow-up work to a pending roster specialist or record it as remaining work, not a redispatch`);
    }
    if (agent.status !== 'failed' && agent.status !== 'cancelled') {
      throw new Error(`Agent "${name}" is still active (status: ${agent.status}) — only failed or cancelled specialists can be re-dispatched`);
    }
    const runningCount = [...this.agents.values()].filter(a => a.status === 'running').length;
    if (runningCount >= MAX_AGENTS) {
      throw new Error(`Max ${MAX_AGENTS} concurrent agents reached`);
    }

    const domainProfile = domainProfileFor(profileId ?? null);
    const declared = this.coverage.validateDeclaration(name, kind ?? 'implementor', reviews, this.reviewRoster(), this.coverageView);

    // Resolve the role model BEFORE mutating agent state (same fail-safe ordering as startSpecialist):
    // a configured-but-unresolvable/unauthed slot throws here, leaving the agent 'failed'/'cancelled'
    // rather than stranded in a ghost 'running' state that eats a MAX_AGENTS slot and blocks re-dispatch.
    const resolution = this.config.resolveRoleModel(kind ?? 'implementor');
    if (resolution.error) throw new Error(resolution.error);

    // Any lead progress action resets the stall budget: cancel→redispatch recovery must earn the lead a
    // fresh nudge allowance, never burn it toward force-synthesis.
    this.leadReviewStalls = 0;

    this.clearAttemptReview(name);
    // The new attempt has neither landed work nor reviewed any; a kind change may add or drop its pairs.
    this.coverage.resetReviewer(name);
    this.coverage.resetImplementor(name);
    this.coverage.declare(name, declared);

    // Reset agent to a fresh running attempt. KEEP agentId (webview keys cards by it). `attempt` advances
    // so this launch gets its own session file and a clean browser scope instead of inheriting the tabs
    // the failed attempt left open.
    agent.attempt++;
    this.resumeCounts.delete(name);
    this.specialistKinds.set(name, kind ?? 'implementor');
    agent.specialization = task;
    agent.description = description;
    agent.status = 'running';
    const spawnedAt = new Date();
    agent.activeMs = 0;
    agent.runningSince = spawnedAt.getTime();
    agent.error = null;
    agent.finalResponse = null;
    agent.result = null;
    agent.toolCallCount = 0;
    agent.carriedToolCallCount = 0;
    // Work restarts, spend does not: the dead attempt's tokens and dollars were really consumed under
    // this name, so they carry into the totals the next attempt reports.
    agent.carriedUsage = {
      totalInputTokens: agent.totalInputTokens,
      totalOutputTokens: agent.totalOutputTokens,
      cacheReadTokens: agent.cacheReadTokens,
      cacheCreationTokens: agent.cacheCreationTokens,
      costUsd: agent.costUsd,
    };
    agent.profileId = profileId ?? null;
    agent.model = resolution.modelLabel ?? '';
    agent.dollarBilled = resolution.dollarBilled;
    if (resolution.estimatedCharge) agent.estimatedCharge = true;
    else delete agent.estimatedCharge;
    agent.effort = null;

    // The `reattempt: true` marker is informational: the loader's agent-spawned branch re-sets
    // status/agentId and tolerates the extra field (entries are Record<string, unknown>).
    this.appendEntry({
      type: 'agent-spawned',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      name: agent.name,
      role: 'specialist',
      specialization: task,
      description,
      task,
      model: agent.model,
      dollarBilled: agent.dollarBilled,
      ...(agent.estimatedCharge ? { estimatedCharge: true as const } : {}),
      profileId: agent.profileId,
      attempt: agent.attempt,
      kind: kind ?? 'implementor',
      // The effective pairs, kept ones included, so a resume after this redispatch still has them.
      ...(declared ? { reviews: declared } : {}),
      reattempt: true,
      timestamp: spawnedAt.toISOString(),
    });

    // Emit a status update on the EXISTING agentId — no new webview message type (cards are keyed by id).
    // `attempt` advances here, which is what tells the card to start its work fields over.
    this.onMessage({
      type: 'teamAgentStatusUpdate',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      status: 'running',
      description,
      task,
      dollarBilled: agent.dollarBilled,
      ...(agent.estimatedCharge ? { estimatedCharge: true as const } : {}),
      attempt: agent.attempt,
      ...(agent.model ? { model: agent.model } : {}),
      stopwatch: stopwatchOf(agent),
    });

    // launchSpecialist installs a fresh AbortController, re-wires teamAbort propagation, and overwrites
    // specialistPromises — the old controller is already aborted/settled, so overwriting is correct.
    this.launchSpecialist(name, agent, { kind: 'fresh', resolution, prompt: task, redeliver: [] }, domainProfile);
    return agent.agentId;
  }

  /**
   * Clear ALL per-attempt bookkeeping keyed by name, which is what makes a new attempt fresh: the keepAlive /
   * onTurnEnd / shouldDeliverMessage closures capture `name` and read these live maps. briefConflicts is
   * intentionally NOT cleared. Review coverage is the caller's.
   */
  private clearAttemptReview(name: string): void {
    this.specialistReviewRounds.delete(name);
    this.reviewedSpecialists.delete(name);
    this.confirmedComplete.delete(name);
    this.reportedSummaries.delete(name);
    this.pendingStandby.delete(name);
    this.nudgeScheduled.delete(name);
    this.nudgeDelivered.delete(name);
    this.owedTerminalAction.delete(name);
    this.terminalNudgeScheduled.delete(name);
    this.terminalNudgeDelivered.delete(name);
    this.cancelAttempts.delete(name);
    this.cancellationTimestamps.delete(name);
    this.rejections.delete(name);
    // Scratchpad read state is keyed by name as well, and the new attempt has seen none of it.
    this.scratchpad.clearReader(name);
  }

  synthesizeResult(result: string): void {
    if (this.completionResolved) {
      return;
    }
    // TERMINAL GUARANTEE: every completion path funnels through here (explicit synthesis, lead turn-end
    // auto-fallback, lead crash/fail, cancel). If a brief conflict is still open, PREPEND a prominent
    // unresolved block so it can never be silently dropped, and persist the unresolved record.
    let finalResult = result;
    if (this.briefConflicts.size > 0) {
      const list = this.getOpenBriefConflicts().map(c => `- ${c.name}: ${c.detail}`).join('\n');
      finalResult =
        `⚠️ UNRESOLVED BRIEF CONFLICTS — the team completed with brief conflicts that were never reconciled:\n${list}\n\n` +
        `These flagged conflicts with the authoritative mission-brief were NOT resolved via team_request_revision ` +
        `or team_resolve_brief_conflict. Treat the result below as SUSPECT until they are addressed.\n\n---\n\n${result}`;
      this.appendEntry({
        type: 'brief-conflict-unresolved',
        teamId: this.config.teamId,
        conflicts: this.getOpenBriefConflicts(),
        timestamp: new Date().toISOString(),
      });
    }
    // Finalize turns them cancelled. A stopped or failed team keeps them pending in its resumable checkpoint, so only a completion lists them.
    const neverDispatched = this.status === 'running' ? this.getPendingSpecialistNames() : [];
    if (neverDispatched.length > 0) {
      finalResult =
        `Never dispatched (cancelled): the lead never started these roster specialists, so they did no work:\n` +
        `${neverDispatched.map((n) => `- ${n}`).join('\n')}\n\n---\n\n${finalResult}`;
    }
    // Read before the release below turns awaiting-review members into completed ones. The result's reader
    // can no longer act on the team, so it gets each fact without the lead's move.
    const unsatisfied = this.coverage.unsatisfied(this.coverageView).map((u) => this.coverage.describeUnsatisfied(u, this.coverageView).fact);
    if (unsatisfied.length > 0) {
      finalResult =
        `UNSATISFIED REQUIRED REVIEWS (recorded by the system): the team ended with these required reviews unsatisfied:\n` +
        `${unsatisfied.map((u) => `- ${u}`).join('\n')}\n\nTreat the work they cover as unreviewed.\n\n---\n\n${finalResult}`;
    }
    const dismissals = this.coverage.dismissalBlock();
    if (dismissals) finalResult = `${dismissals}\n\n---\n\n${finalResult}`;
    this.completionResolved = true;
    this.setPhase('synthesizing');

    this.pendingStandby.clear();
    this.confirmedComplete.clear();
    this.nudgeScheduled.clear();
    this.nudgeDelivered.clear();
    this.owedTerminalAction.clear();
    this.terminalNudgeScheduled.clear();
    this.terminalNudgeDelivered.clear();
    this.specialistReviewRounds.clear();
    this.reviewedSpecialists.clear();
    this.cancelAttempts.clear();
    this.cancellationTimestamps.clear();
    this.leadReviewStalls = 0;
    this.closeReviewRoundNotification();

    for (const agent of this.agents.values()) {
      const rejected = this.rejections.get(agent.name);
      if (rejected && this.parkedOnRejection(agent.name)) {
        agent.status = 'cancelled';
        this.onMessage({ type: 'teamAgentStatusUpdate', teamId: this.config.teamId, agentId: agent.agentId, status: 'cancelled', stopReason: stopReasonOf(rejected) });
        this.specialistAborts.get(agent.name)?.abort();
      } else if (agent.status === 'awaiting-review' || agent.status === 'standby') {
        agent.status = 'completed';
        this.onMessage({
          type: 'teamAgentStatusUpdate',
          teamId: this.config.teamId,
          agentId: agent.agentId,
          status: 'completed',
          progressSummary: 'Released by synthesis',
        });
        const abort = this.specialistAborts.get(agent.name);
        if (abort) abort.abort();
      }
    }

    if (this.completionResolve) {
      this.completionResolve(finalResult);
    }
  }

  getTeamStatus(): Record<string, unknown> {
    const agentStatuses = [...this.agents.values()].map(a => ({
      name: a.name,
      role: a.role,
      status: a.status,
      toolCallCount: a.toolCallCount,
      durationSec: Math.round(stopwatchElapsedMs(a, Date.now()) / 1000),
    }));

    return {
      teamId: this.config.teamId,
      title: this.config.title,
      phase: this.phase,
      status: this.status,
      agents: agentStatuses,
      messageCount: this.messageBus.getAllMessages().length,
      activeCount: agentStatuses.filter(a => a.status === 'running').length,
      completedCount: agentStatuses.filter(a => a.status === 'completed').length,
    };
  }

  /**
   * Marker-versus-full read counters for the webview and telemetry. Kept off `getTeamStatus`, whose
   * result is serialized straight into an agent's context and holds only what an agent can act on.
   */
  getScratchpadReadStats(): { total: ScratchpadReadStats; byAgent: Array<{ name: string } & ScratchpadReadStats> } {
    return {
      total: this.scratchpad.getReadStats(),
      byAgent: [...this.agents.values()].map(a => ({ name: a.name, ...this.scratchpad.getReadStats(a.name) })),
    };
  }

  cancelSpecialist(name: string): void {
    const agent = this.agents.get(name);
    if (!agent) throw new Error(`Unknown agent: ${name}`);
    if (agent.status !== 'running' && agent.status !== 'pending' && agent.status !== 'awaiting-review' && agent.status !== 'standby') {
      throw new Error(`Agent "${name}" is not active (status: ${agent.status})`);
    }
    // Any lead progress action resets the stall budget — cancelling a specialist settles it (often
    // closing the open round), which is review progress, not a stall.
    this.leadReviewStalls = 0;
    this.pendingStandby.delete(name);
    this.confirmedComplete.delete(name);
    this.nudgeScheduled.delete(name);
    this.nudgeDelivered.delete(name);
    this.owedTerminalAction.delete(name);
    this.terminalNudgeScheduled.delete(name);
    this.terminalNudgeDelivered.delete(name);
    this.reviewedSpecialists.delete(name);
    this.coverage.clearReReview(name);
    // The lead's cancel is the member's stop, not the rejection it was parked on.
    this.rejections.delete(name);
    const abort = this.specialistAborts.get(name);
    if (abort) {
      // Only a run can still write findings after its cancel, so a never-started member holds no synthesis.
      this.cancellationTimestamps.set(name, Date.now());
      abort.abort();
    } else {
      agent.status = 'cancelled';
      agent.result = null;
      const cancelledAt = new Date();
      stopAgentStopwatch(agent, cancelledAt.getTime());
      this.onMessage({
        type: 'teamAgentStatusUpdate',
        teamId: this.config.teamId,
        agentId: agent.agentId,
        status: 'cancelled',
        stopwatch: stopwatchOf(agent),
        result: agent.result,
      });
      this.appendEntry({
        type: 'agent-completed',
        teamId: this.config.teamId,
        toolUseId: this.currentRun.toolUseId,
        agentId: agent.agentId,
        name: agent.name,
        status: 'cancelled',
        result: null,
        toolCallCount: 0,
        timestamp: cancelledAt.toISOString(),
      });
      this.notifyLeadIfReviewRoundReady();
    }
  }

  cancelAgent(agentId: string): void {
    const agent = [...this.agents.values()].find(a => a.agentId === agentId);
    if (!agent) throw new Error('Unknown agent');
    if (agent.status !== 'running' && agent.status !== 'pending' && agent.status !== 'awaiting-review' && agent.status !== 'standby') {
      throw new Error(`Agent "${agent.name}" is not active (status: ${agent.status})`);
    }
    if (agent.role === 'lead') throw new Error(`"${agent.name}" leads the team and stops only with it`);
    this.cancelSpecialist(agent.name);
  }

  getActiveSpecialistNames(): string[] {
    return [...this.agents.values()]
      .filter(a => a.role === 'specialist' && a.status === 'running')
      .filter(a => !this.specialistAborts.get(a.name)?.signal.aborted)
      .map(a => a.name);
  }

  getPendingSpecialistNames(): string[] {
    return [...this.agents.values()]
      .filter(a => a.role === 'specialist' && a.status === 'pending')
      .map(a => a.name);
  }

  /** A specialist raises a hard conflict with the authoritative brief; the lead is woken with the text. */
  flagBriefConflict(name: string, detail: string): void {
    this.briefConflicts.set(name, detail);
    this.appendEntry({
      type: 'brief-conflict-flagged',
      teamId: this.config.teamId,
      name,
      detail,
      timestamp: new Date().toISOString(),
    });
    const leadName = this.findLeadName();
    if (leadName) {
      this.messageBus.send('system', leadName,
        `[BRIEF CONFLICT] Specialist "${name}" flagged a conflict with the authoritative mission-brief: ${detail}\n\n` +
        `Reconcile it via team_request_revision (fix the task/contract) or team_resolve_brief_conflict ` +
        `(dismiss with a written rationale) before synthesizing.`,
      );
    }
  }

  /** The lead dismisses a specialist's brief-conflict flag with an accountable, persisted rationale. */
  resolveBriefConflict(name: string, resolution: string): void {
    if (!this.briefConflicts.has(name)) {
      throw new Error(`No open brief conflict flagged by "${name}"`);
    }
    // Any lead progress action resets the stall budget — resolving a conflict is mandated gate work the
    // lead is instructed to do before reviewing; it must never burn the nudge budget.
    this.leadReviewStalls = 0;
    this.briefConflicts.delete(name);
    this.appendEntry({
      type: 'brief-conflict-resolved',
      teamId: this.config.teamId,
      name,
      resolution,
      timestamp: new Date().toISOString(),
    });
  }

  getOpenBriefConflicts(): Array<{ name: string; detail: string }> {
    return [...this.briefConflicts.entries()].map(([name, detail]) => ({ name, detail }));
  }

  /** The lead bypasses one unsatisfied required review with an accountable reason, which heads the team result. */
  dismissReview(reviewer: string, implementor: string, reason: string): void {
    if (this.completionResolved) {
      throw new Error('Team already completed: no further team actions are possible');
    }
    if (reason.trim().length < 10) {
      throw new Error('Cannot dismiss: give a written reason of at least 10 characters.');
    }
    const dismissal = this.coverage.dismiss(reviewer, implementor, reason, this.coverageView);
    // Dismissing is review progress, like resolving a brief conflict.
    this.leadReviewStalls = 0;
    this.appendEntry({
      type: 'review-dismissed',
      teamId: this.config.teamId,
      reviewer,
      implementor,
      stamp: dismissal.stamp,
      why: dismissal.why,
      reason,
      timestamp: new Date().toISOString(),
    });
  }

  /** Every unsatisfied required review of landed work that is not cancelled or failed, with its move. */
  getUnsatisfiedReviews(): string[] {
    return this.coverage.unsatisfied(this.coverageView).map((u) => {
      const { fact, move } = this.coverage.describeUnsatisfied(u, this.coverageView);
      return `${fact} (${move})`;
    });
  }

  private readonly coverageView: CoverageView = {
    statusOf: (name) => {
      const agent = this.agents.get(name);
      if (!agent) throw new Error(`Unknown agent: ${name}`);
      return agent.status;
    },
    staleReads: (reviewer, implementor) => this.scratchpad.getStaleSectionsFor(reviewer, implementor),
    waitingForLead: (name) => this.parkedOnRejection(name),
  };

  /** A live specialist whose latest run pi ended on a rejected call, waiting for the lead. */
  private parkedOnRejection(name: string): boolean {
    const agent = this.agents.get(name);
    return agent !== undefined && agent.role === 'specialist' && this.rejections.has(name) && !isSpecialistFinal(agent.status);
  }

  /** Settled for the review round: no run of it will report before the lead acts. */
  private settledForReview(agent: TeamAgent): boolean {
    return isSpecialistSettled(agent.status) || this.parkedOnRejection(agent.name);
  }

  /** The `stopReason` a member's settle records when its latest run ended on a rejected call. */
  private stopReasonField(name: string): { stopReason?: TeamStopReason } {
    const rejected = this.rejections.get(name);
    return rejected ? { stopReason: stopReasonOf(rejected) } : {};
  }

  private reviewRoster(): RosterMember[] {
    return [...this.agents.values()].map((a) => ({ name: a.name, role: a.role, kind: this.specialistKinds.get(a.name) ?? null }));
  }

  /** Lands a specialist's work at its current attempt and revision round; each sign-off it invalidates owes a re-review. */
  private landRevision(name: string): void {
    // A reviewer's work is never reviewed, so only implementors land.
    if (this.specialistKinds.get(name) === 'reviewer') return;
    const agent = this.agents.get(name)!;
    const stamp = { attempt: agent.attempt, round: this.specialistReviewRounds.get(name) ?? 0 };
    for (const reviewer of this.coverage.land(name, stamp)) this.requestReReview(reviewer, name, stamp);
  }

  /**
   * Rule A: sends a live reviewer back to review a revision that landed after its sign-off, changing state
   * before the send as requestRevision does. A final reviewer gets nothing; rule B then names its moves.
   */
  private requestReReview(reviewer: string, implementor: string, stamp: ReviewStamp): void {
    const agent = this.agents.get(reviewer)!;
    // A run holds its note sink exactly while it is subscribed to the bus, so a run in its settle gap gets nothing and owes nothing.
    // A reviewer parked on a rejection waits for the lead, whose move the coverage rules name.
    if (this.completionResolved || !this.noteSinks.has(agent.agentId) || this.specialistAborts.get(reviewer)?.signal.aborted || this.parkedOnRejection(reviewer)) return;
    this.confirmedComplete.delete(reviewer);
    this.reportedSummaries.delete(reviewer);
    this.pendingStandby.delete(reviewer);
    this.owedTerminalAction.delete(reviewer);
    this.nudgeScheduled.delete(reviewer);
    this.nudgeDelivered.delete(reviewer);
    this.terminalNudgeScheduled.delete(reviewer);
    this.terminalNudgeDelivered.delete(reviewer);
    this.coverage.oweReReview(reviewer);
    this.closeReviewRoundNotification();
    // Running before the send, since the run's own resume lands a microtask later and a notification raised
    // in this stack would otherwise count the reviewer as settled.
    if (agent.status !== 'running') {
      agent.status = 'running';
      this.onMessage({ type: 'teamAgentStatusUpdate', teamId: this.config.teamId, agentId: agent.agentId, status: 'running' });
    }
    this.messageBus.send('system', reviewer,
      `[RE-REVIEW REQUESTED] "${implementor}" landed ${formatRevision(stamp)} after your review, so your sign-off no longer covers it. ` +
      `Read ${implementor}'s current sections with team_read_scratchpad, update your review, then call team_report_complete again with fresh verdicts.`,
    );
  }

  requestRevision(specialistName: string, feedback: string): void {
    const agent = this.agents.get(specialistName);
    if (!agent || agent.status !== 'awaiting-review') {
      throw new Error(`Specialist "${specialistName}" is not awaiting review`);
    }
    // A review action is progress: reset the stall budget (consecutive-stall semantics, mirrors approveSpecialist).
    this.leadReviewStalls = 0;
    // A revision round IS the reconcile — it clears that specialist's brief-conflict flag.
    this.briefConflicts.delete(specialistName);
    this.reviewedSpecialists.delete(specialistName);
    this.confirmedComplete.delete(specialistName);
    // The revision supersedes the sign-off, so a specialist that dies mid-revision must not end carrying it.
    this.reportedSummaries.delete(specialistName);
    // A new review round earns a fresh nudge: a standby during the revision is a legitimate wait, not a
    // re-park to convert. Clearing here (not in onKeepAliveResume, which the nudge itself triggers) avoids
    // an insta-convert of unfinished revision work.
    this.nudgeScheduled.delete(specialistName);
    this.nudgeDelivered.delete(specialistName);
    this.owedTerminalAction.delete(specialistName);
    this.terminalNudgeScheduled.delete(specialistName);
    this.terminalNudgeDelivered.delete(specialistName);
    const rounds = (this.specialistReviewRounds.get(specialistName) ?? 0) + 1;
    this.specialistReviewRounds.set(specialistName, rounds);
    // A revision reopens work, so the notification for the round it produces is a NEW fact even when it
    // renders identically (a specialist can revise without bumping a section version). Dropping the
    // baseline here keeps suppression from swallowing the "the revision landed" signal.
    this.closeReviewRoundNotification();
    const leadName = [...this.agents.values()].find(a => a.role === 'lead')?.name ?? 'lead';
    this.messageBus.send(leadName, specialistName,
      `[REVISION REQUEST — Round ${rounds}/${MAX_SPECIALIST_REVIEW_ROUNDS}]\n\n${feedback}`
    );
  }

  enterStandby(agentName: string): void {
    const agent = this.agents.get(agentName);
    if (!agent || agent.role !== 'specialist' || agent.status !== 'running') {
      throw new Error(`Agent "${agentName}" cannot enter standby`);
    }
    this.confirmedComplete.delete(agentName);
    // A legitimate terminal action discharges the owed hold (preserves owed/standby mutual exclusion).
    this.owedTerminalAction.delete(agentName);
    this.pendingStandby.add(agentName);
  }

  reportComplete(agentName: string, summary: string, verdicts?: ReviewVerdictInput[]): void {
    const agent = this.agents.get(agentName);
    if (!agent || agent.role !== 'specialist' || agent.status !== 'running') {
      throw new Error(`Agent "${agentName}" cannot report complete`);
    }
    const readGate = checkReviewerReportGate(agentName, this.coverage.reviewsOf(agentName), this.scratchpad);
    if (!readGate.ok) throw new Error(readGate.error);
    const verdictError = this.coverage.checkVerdicts(agentName, verdicts);
    if (verdictError) throw new Error(verdictError);
    const rounds = this.specialistReviewRounds.get(agentName) ?? 0;
    // A re-review is not a lead revision round, so an owed one may report past the cap.
    if (rounds >= MAX_SPECIALIST_REVIEW_ROUNDS && !this.coverage.owesReReview(agentName)) {
      // A final round's work counts, as an implementor's lands when its run settles; a reviewer's work is its verdicts.
      const recorded = this.coverage.reviewsOf(agentName).length > 0 && verdicts !== undefined;
      if (recorded) this.coverage.recordSignoffs(agentName, verdicts);
      throw new Error(
        'Maximum review rounds reached. ' +
        (recorded ? 'Your verdicts are recorded against each implementor\'s current revision. ' : '') +
        'Your session will end when this turn completes. Ensure your final work is in the scratchpad.'
      );
    }
    this.pendingStandby.delete(agentName);
    // A legitimate terminal action discharges the owed hold (preserves owed/standby mutual exclusion).
    this.owedTerminalAction.delete(agentName);
    this.confirmedComplete.add(agentName);
    this.reportedSummaries.set(agentName, summary);
    if (verdicts) this.coverage.recordSignoffs(agentName, verdicts);
    this.landRevision(agentName);
  }

  approveSpecialist(name: string): void {
    const agent = this.agents.get(name);
    if (!agent) throw new Error(`Unknown specialist: ${name}`);
    if (agent.role !== 'specialist') throw new Error(`${name} is not a specialist`);
    if (agent.status !== 'awaiting-review') {
      throw new Error(`Specialist "${name}" is not awaiting review (current: ${agent.status})`);
    }
    if (!this.confirmedComplete.has(name)) {
      throw new Error(`Specialist "${name}" has a pending revision — wait for revision to complete`);
    }
    const leadName = this.findLeadName();
    if (leadName) {
      const decision = checkApprovalReadGate(name, this.scratchpad, leadName);
      if (!decision.ok) throw new Error(decision.error);
    }
    const coverageError = this.coverage.checkApproval(name, this.coverageView);
    if (coverageError) throw new Error(coverageError);
    // A review action is progress: reset the stall budget so the lead earns a fresh nudge allowance for the
    // remaining round (consecutive-stall semantics — a methodical lead never trips the force-synthesis cap).
    this.leadReviewStalls = 0;
    this.reviewedSpecialists.add(name);
    this.confirmedComplete.delete(name);
    agent.status = 'completed';
    this.onMessage({
      type: 'teamAgentStatusUpdate',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      status: 'completed',
      progressSummary: 'Approved by lead',
    });
    const abort = this.specialistAborts.get(name);
    if (abort) abort.abort();
  }

  getUnreviewedSpecialistNames(): string[] {
    return [...this.agents.values()]
      .filter(a => a.role === 'specialist' && a.status === 'awaiting-review' && !this.reviewedSpecialists.has(a.name))
      .map(a => a.name);
  }

  isReviewRoundReady(): boolean {
    const dispatched = [...this.agents.values()]
      .filter(a => a.role === 'specialist' && a.status !== 'pending');
    if (dispatched.length === 0) return false;
    const allSettled = dispatched.every(a => this.settledForReview(a));
    if (!allSettled) return false;
    return dispatched.some(a =>
      a.status === 'awaiting-review'
      && !this.reviewedSpecialists.has(a.name)
      && this.confirmedComplete.has(a.name),
    );
  }

  getNonSettledSpecialistDetails(): Array<{name: string; status: TeamAgent['status']; toolCallCount: number}> {
    return [...this.agents.values()]
      .filter(a => a.role === 'specialist'
        && a.status !== 'pending'
        && !this.settledForReview(a))
      .map(a => ({ name: a.name, status: a.status, toolCallCount: a.toolCallCount }));
  }

  private notifyLeadIfReviewRoundReady(): void {
    const dispatched = [...this.agents.values()]
      .filter(a => a.role === 'specialist' && a.status !== 'pending');
    // Every path that means "no round is open right now" also closes the suppression window, so a later
    // round always earns a fresh notification even if it renders the same text as a previous one.
    if (dispatched.length === 0) return this.closeReviewRoundNotification();
    const allSettled = dispatched.every(a => this.settledForReview(a));
    if (!allSettled) return this.closeReviewRoundNotification();

    const unreviewed = dispatched
      .filter(a => a.status === 'awaiting-review' && !this.reviewedSpecialists.has(a.name));
    const leadName = this.findLeadName();
    if (!leadName) return this.closeReviewRoundNotification();

    const pendingNames = this.getPendingSpecialistNames();
    const notification = formatReviewRoundReadyNotification(
        unreviewed, this.scratchpad, leadName, pendingNames, this.operatorSteers, { model: this.coverage, view: this.coverageView });
    if (!notification) return this.closeReviewRoundNotification();
    // Suppress a notification the lead already holds verbatim: re-prompting a ~200k-token conversation
    // with text identical to the last one buys nothing. This applies ONLY here — nudgeLeadOnOpenReviewRound
    // deliberately re-fires identical text to break a lead stall, and its stall budget is what eventually
    // triggers forceSynthesizeStrandedReview, so suppressing it would let a stalled lead hang forever.
    if (notification === this.lastReviewRoundNotification) return;
    this.lastReviewRoundNotification = notification;
    this.messageBus.send('system', leadName, notification);
  }

  /** Drop the suppression baseline — the round the stored text described is no longer open. */
  private closeReviewRoundNotification(): void {
    this.lastReviewRoundNotification = null;
  }

  /**
   * BEST-EFFORT: re-engage the lead when its turn ends with an open brief conflict. onTurnEnd runs only
   * when keepAlive() is already true (a specialist is still active — see agent-runner.ts:148-150), and
   * the deferred send lands AFTER the wait-resolver is armed, so this reliably wakes the lead for a fresh
   * turn to reconcile. Bounded (CONFLICT_NUDGE_MAX); the tool gate + fail-loud prepend are the hard
   * guarantees, so exhausting the budget never hangs — the team completes fail-loud. Mirrors the
   * stranded-standby nudge idiom but is a SEPARATE mechanism that must not touch standby bookkeeping.
   */
  private nudgeLeadOnOpenConflicts(leadName: string): void {
    if (this.completionResolved || this.briefConflicts.size === 0 || this.conflictNudges >= CONFLICT_NUDGE_MAX) return;
    queueMicrotask(() => {
      // Budget counts DELIVERED nudges, so the increment lives past the guard: if the conflict cleared (or
      // the team completed) during the microtask window, we neither send nor burn budget — a later, distinct
      // conflict still earns its full re-engagement instead of inheriting a wasted count.
      if (this.completionResolved || this.briefConflicts.size === 0 || this.conflictNudges >= CONFLICT_NUDGE_MAX) return;
      this.conflictNudges++;
      const list = this.getOpenBriefConflicts().map(c => `${c.name} (${c.detail})`).join('; ');
      this.messageBus.send('system', leadName, `${CONFLICT_NUDGE_PREFIX}${list}${CONFLICT_NUDGE_SUFFIX}`);
    });
  }

  /**
   * BEST-EFFORT liveness for a stranded review round: re-fire [REVIEW ROUND READY] when the lead's turn ends
   * with an actionable round still open and no review progress made this turn. onTurnEnd runs only when
   * keepAlive() is already true (an awaiting-review specialist keeps the lead parked-alive), and the deferred
   * send lands AFTER the wait-resolver is armed, so it reliably wakes the lead for a fresh review turn.
   * Bounded by LEAD_REVIEW_STALL_MAX CONSECUTIVE no-progress turns — the budget measures STALL, not total
   * nudges, and resets on any review action (approveSpecialist / requestRevision), so a methodical lead
   * approving one of several specialists per turn never trips the cap. When the budget exhausts with the
   * round still open, force a fail-loud synthesis so the team can never hang. SEPARATE mechanism from the
   * conflict nudge; both may run on the same turn-end.
   */
  private nudgeLeadOnOpenReviewRound(leadName: string): void {
    if (this.completionResolved || !this.isReviewRoundReady()) return;
    if (this.leadReviewStalls >= LEAD_REVIEW_STALL_MAX) {
      this.forceSynthesizeStrandedReview(leadName);
      return;
    }
    queueMicrotask(() => {
      // Budget counts DELIVERED nudges over a still-open round, so the increment lives past the guard: if the
      // lead reviewed (round no longer ready) or the team completed during the microtask window, we neither
      // send nor burn budget. The notification is (re)computed HERE, inside the microtask, because the round
      // membership can change in the window — mirror notifyLeadIfReviewRoundReady exactly.
      if (this.completionResolved || !this.isReviewRoundReady()) return;
      const dispatched = [...this.agents.values()]
        .filter(a => a.role === 'specialist' && a.status !== 'pending');
      const unreviewed = dispatched
        .filter(a => a.status === 'awaiting-review' && !this.reviewedSpecialists.has(a.name));
      const pendingNames = this.getPendingSpecialistNames();
      const notification = formatReviewRoundReadyNotification(
        unreviewed, this.scratchpad, leadName, pendingNames, this.operatorSteers, { model: this.coverage, view: this.coverageView });
      if (!notification) return;
      this.leadReviewStalls++;
      this.messageBus.send('system', leadName, notification);
    });
  }

  /** A specialist whose run can still wake the lead. One parked on a rejection waits for the lead instead. */
  private leadHasSpecialistToAwait(): boolean {
    return [...this.agents.values()].some(
      a => a.role === 'specialist' && !this.parkedOnRejection(a.name)
        && (a.status === 'running' || a.status === 'awaiting-review' || a.status === 'standby'),
    );
  }

  /**
   * The lead's keepAlive-false boundary: with nothing to wait for but specialists it never started, it is held for one
   * nudge instead of completing the team. The runner re-checks keepAlive right after, so the hold parks the lead.
   */
  private reconcilePendingDispatch(): void {
    if (this.completionResolved || this.pendingDispatchNudged || this.leadHasSpecialistToAwait()) return;
    if (this.getPendingSpecialistNames().length > 0) this.owedDispatchNudge = true;
  }

  /** Sends the nudge the boundary owed. Deferred, because the lead's wait-resolver is armed only once this turn-end returns. */
  private nudgeLeadOnPendingDispatch(leadName: string): void {
    if (!this.owedDispatchNudge) return;
    this.owedDispatchNudge = false;
    this.pendingDispatchNudged = true;
    const nudge = buildPendingDispatchNudge(this.getPendingSpecialistNames());
    queueMicrotask(() => {
      if (!this.completionResolved) this.messageBus.send('system', leadName, nudge, { pendingDispatchNudge: true });
    });
  }

  /**
   * Fail-loud terminal path when the lead abandons an open review round past the nudge budget: synthesize
   * with a SUSPECT banner + partial results so the run resolves instead of hanging. The banner heads only the
   * text passed in, and synthesizeResult prepends its own blocks above it.
   *
   * Verified concurrency trap: this fires from the lead's onTurnEnd — AFTER the loop's keepAlive check
   * passed, BEFORE the lead parks. synthesizeResult resolves completion but sends the lead nothing, so the
   * lead would park anyway and run()'s drain (which ignores `monitoring`) would stall the full 30s
   * SPECIALIST_DRAIN_TIMEOUT_MS. The deferred wake message lands after the wait-resolver is armed and wakes
   * the lead for one final informational turn; it then exits cleanly because keepAlive is now false
   * (completionResolved). Any late tool calls fail harmlessly against completionResolved guards. We must
   * NEVER abort the lead here — the abort listener is once:true and fires before waitResolve is armed, which
   * leaks the lead runner promise (the lost-wakeup rule).
   */
  private forceSynthesizeStrandedReview(leadName: string): void {
    const n = this.getUnreviewedSpecialistNames().length;
    this.synthesizeResult(leadReviewStrandedBanner(n) + '\n\n' + this.buildPartialResults());
    queueMicrotask(() => this.messageBus.send('system', leadName, FORCE_COMPLETED_WAKE));
  }

  /**
   * Recover any specialist left in `standby` that no event can wake — no peer is still running, so no
   * scratchpad broadcast or direct message will ever arrive. Without this the team hangs until ESC (see
   * the deadlock analysis in the plan). Runs on every settle path that calls notifyLeadIfReviewRoundReady().
   */
  private resolveStrandedStandbys(): void {
    if (this.completionResolved) return;
    for (const name of [...this.pendingStandby]) {
      const decision = classifyStrandedStandby(name, [...this.agents.values()], this.nudgeDelivered.has(name));
      if (decision === 'nudge') {
        if (this.nudgeScheduled.has(name)) continue;
        this.nudgeScheduled.add(name);
        // Defer the send: the standby specialist's agent-runner arms its wait-resolver only AFTER the
        // current synchronous call stack (this settle path) unwinds — see the wait-resolver arming in
        // AgentRunner's run loop. A synchronous send would land before the waiter exists and be lost;
        // queueMicrotask lands after it. `nudgeDelivered` is set HERE (delivery time), not at schedule
        // time, so a second settle in the same microtask batch cannot convert before the clean turn.
        queueMicrotask(() => {
          if (this.completionResolved || !this.pendingStandby.has(name)) return;
          this.nudgeDelivered.add(name);
          this.messageBus.send('system', name, STRANDED_STANDBY_NUDGE);
        });
      } else if (decision === 'convert') {
        this.convertStrandedStandby(name);
      }
    }
  }

  /**
   * Force a stranded, already-nudged standby into awaiting-review — the exact state a clean
   * reportComplete() produces, so the downstream approve/synthesize flow is unchanged. confirmedComplete
   * is set even at the review-round ceiling (where reportComplete() would have thrown): the recovery's job
   * is to make the state ACTIONABLE for the lead, and both approveSpecialist and isReviewRoundReady gate
   * on confirmedComplete — omitting it here would re-strand the LEAD (unable to approve, revise, or
   * synthesize), reintroducing the very hang this recovery exists to prevent.
   */
  private convertStrandedStandby(name: string): void {
    const agent = this.agents.get(name);
    if (!agent) return;
    this.pendingStandby.delete(name);
    this.confirmedComplete.add(name);
    agent.status = 'awaiting-review';
    this.landRevision(name);
    const rounds = this.specialistReviewRounds.get(name) ?? 0;
    this.onMessage({
      type: 'teamAgentStatusUpdate',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      status: 'awaiting-review',
      progressSummary: `Awaiting review (${rounds}/${MAX_SPECIALIST_REVIEW_ROUNDS} revisions used)`,
    });
    this.notifyLeadIfReviewRoundReady();
  }

  /**
   * Handle a specialist that ended a turn owing a terminal action (keepAlive was false — neither
   * confirmedComplete nor pendingStandby). Called from the specialist AgentRunConfig's
   * onReconcileBeforeEnd hook at the keepAlive-false boundary, BEFORE the runner breaks out and settles
   * the session as terminal `completed` (the root deadlock). Same nudge-once-then-convert cadence as
   * resolveStrandedStandbys. The caller (runner) re-checks keepAlive after this returns, so arming
   * owedTerminalAction here parks the agent for a grace turn instead of ending it.
   */
  private reconcileTerminalContract(name: string): void {
    if (this.completionResolved) return;
    const atCap = (this.specialistReviewRounds.get(name) ?? 0) >= MAX_SPECIALIST_REVIEW_ROUNDS;
    const decision = classifyTerminalContract(
      name,
      [...this.agents.values()],
      this.terminalNudgeDelivered.has(name),
      // An owed re-review may still report past the cap, so it still owes that report.
      atCap && !this.coverage.owesReReview(name),
    );
    // keepAlive holds a converted run only below the cap, so at the cap it would settle right after announcing review.
    if (decision === 'convert' && atCap) return;
    if (decision === 'nudge') {
      if (this.terminalNudgeScheduled.has(name)) return;
      this.terminalNudgeScheduled.add(name);
      // owedTerminalAction flips keepAlive true so the re-check in the runner parks the agent instead of
      // ending it. The nudge send MUST be deferred: the wait-resolver is armed only after this settle path
      // unwinds (see resolveStrandedStandbys for the same lost-wakeup reasoning). terminalNudgeDelivered
      // is set INSIDE the microtask (delivery time), so a re-entrant reconcile cannot convert before the
      // agent got its clean grace turn.
      this.owedTerminalAction.add(name);
      queueMicrotask(() => {
        if (this.completionResolved || !this.owedTerminalAction.has(name)) return;
        this.terminalNudgeDelivered.add(name);
        this.messageBus.send('system', name, TERMINAL_CONTRACT_NUDGE);
      });
    } else if (decision === 'convert') {
      this.convertOwedTerminalToReview(name);
    }
  }

  /**
   * Force a specialist that re-offended (ended bare again after its nudge + grace turn) into
   * awaiting-review — the exact state a clean reportComplete() produces. Mirror of convertStrandedStandby.
   * confirmedComplete is set so specialist keepAlive returns true (rounds < MAX): the session STAYS parked
   * and revivable via team_request_revision, rather than settling as terminal `completed`. resolveStrandedStandbys
   * runs too because this convert can be the last settle in the round, stranding a standby peer (mirror the
   * awaiting-review branch of the specialist onTurnEnd).
   */
  private convertOwedTerminalToReview(name: string): void {
    const agent = this.agents.get(name);
    if (!agent) return;
    this.owedTerminalAction.delete(name);
    this.confirmedComplete.add(name);
    agent.status = 'awaiting-review';
    this.landRevision(name);
    const rounds = this.specialistReviewRounds.get(name) ?? 0;
    this.onMessage({
      type: 'teamAgentStatusUpdate',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      status: 'awaiting-review',
      progressSummary: `Awaiting review (${rounds}/${MAX_SPECIALIST_REVIEW_ROUNDS} revisions used)`,
    });
    this.notifyLeadIfReviewRoundReady();
    this.resolveStrandedStandbys();
  }

  private findLeadName(): string | undefined {
    return [...this.agents.values()].find(a => a.role === 'lead')?.name;
  }

  /** Members with a live run that can take a steer, for the `/steer` picker. */
  listSteerTargets(): SteerTargetInfo[] {
    if (this.completionResolved) return [];
    return [...this.agents.values()]
      .filter((a) => this.noteSinks.has(a.agentId))
      .map((a) => ({
        kind: 'team-member' as const,
        id: a.agentId,
        teamId: this.config.teamId,
        teamTitle: this.config.title,
        memberName: a.name,
        role: a.role,
        status: a.status,
      }));
  }

  /**
   * Delivers a user `/steer` through the member's note sink, which echoes it into the overlay and
   * steers mid-stream, wakes an idle run, or holds it for a session still opening. The lead is not
   * prompted; it sees a specialist's steers in that specialist's review-round notification.
   */
  steerMember(agentId: string, message: string, images?: ImageBlock[]): 'steered' | 'finished' | 'not-found' {
    const agent = this.getMember(agentId);
    if (!agent || agent.status === 'pending') return 'not-found';
    const deliver = this.noteSinks.get(agentId);
    if (this.completionResolved || !deliver || !deliver(wrapSteerMessage(message), images)) return 'finished';
    this.operatorSteers.push({
      memberName: agent.name, message, attempt: agent.attempt, ...(images?.length ? { imageCount: images.length } : {}),
    });
    this.scheduleCheckpoint();
    return 'steered';
  }

  getMember(agentId: string): TeamAgent | undefined {
    return [...this.agents.values()].find((a) => a.agentId === agentId);
  }

  getOperatorSteers(): ReadonlyArray<OperatorSteer> {
    return this.operatorSteers;
  }

  getTitle(): string {
    return this.config.title;
  }

  /**
   * True when it stopped an unfinished team. Every stop seals the checkpoint with its cause; no resume
   * accepts a 'reset' seal, since the conversation that could resume the team is gone.
   */
  cancel(stop: TeamStop): boolean {
    this.sealOnCancel(stop);
    // A cancel after the synthesis only cuts the drain short: the team completed, and nothing is left to resume.
    const unfinished = !this.completionResolved;
    if (unfinished) {
      this.status = 'cancelled';
      this.cancelledBy = stop;
      // A reload can kill the drain before `team-completed`, and then this is the run's only record of its work.
      const run = this.runTotals(this.runSummary());
      this.appendEntry({ type: 'team-cancelled', teamId: this.config.teamId, run, ...(isRejectionStop(stop) ? { stopReason: stop } : {}), timestamp: new Date().toISOString() });
    }
    this.teamAbort.abort();
    if (unfinished) {
      this.synthesizeResult(this.buildPartialResults());
    }
    return unfinished;
  }

  /**
   * Runs before the abort changes member state and before the synthesis clears review state, so a reload that kills
   * the drain once the seal landed still leaves it; a kill before then leaves the live snapshot. The synthesis that
   * follows sets completionResolved, which keeps it to one cancel per run.
   */
  private sealOnCancel(stop: TeamStop): void {
    if (this.completionResolved) return;
    this.sealCheckpoint({ stoppedBy: stop });
  }

  /**
   * A resume stopped before it launched: the restored state it wrote stays as resumable as the checkpoint it came
   * from, under the stop's cause, and keeps what ended the lead's last run, which no run has continued from.
   */
  sealUnlaunchedResume(stop: TeamStop): Promise<boolean> {
    this.sealCheckpoint({
      stoppedBy: stop,
      ...(this.restoredInterrupted ? { interrupted: true as const } : {}),
      ...(this.restoredLeadFailure !== null ? { leadFailure: this.restoredLeadFailure } : {}),
    });
    return this.flushCheckpoint();
  }

  /**
   * The one seal of a stop; the caller decides the stop is the run's first. It takes each live member's queued
   * messages, so it runs right before the abort. `leadUndelivered` is a failed lead's, read before its hooks went.
   * A seal whose content cannot be built is reported by the writer and leaves the last live snapshot.
   */
  private sealCheckpoint(
    fields: { stoppedBy: TeamCheckpointCause | 'reset' } & Pick<TeamCheckpoint, 'leadFailure' | 'interrupted'>,
    leadUndelivered?: UndeliveredMessage[],
  ): void {
    this.sealedCause = fields.stoppedBy;
    this.sealedCheckpoint = this.checkpointWriter.seal(() => ({
      ...this.buildCheckpoint((agent) => (agent.role === 'lead' && leadUndelivered) || this.undeliveredHooks.get(agent.agentId)?.take()),
      ...fields,
    }));
  }

  /**
   * The in-flight requests settled in the drain, so their usage and tool calls replace the totals taken at the stop.
   * It writes the seal again, which also retries one that failed to land.
   */
  private rewriteCheckpointAfterDrain(): void {
    const checkpoint = this.sealedCheckpoint;
    if (!checkpoint) return;
    this.checkpointWriter.seal(() => ({
      ...checkpoint,
      members: checkpoint.members.map((m) => {
        const agent = this.agents.get(m.name)!;
        return { ...m, usage: usageTotals(agent), toolCallCount: agent.toolCallCount };
      }),
    }));
  }

  /** The live snapshot: it reads each running member's queued messages without taking them. */
  private liveCheckpoint(): TeamCheckpoint {
    return { ...this.buildCheckpoint((agent) => this.undeliveredHooks.get(agent.agentId)?.peek()), live: true };
  }

  /**
   * Everything a resume needs that no team event records, as of now. `undeliveredOf` reads a member's
   * queued messages, or undefined when it has no live run.
   */
  private buildCheckpoint(undeliveredOf: (agent: TeamAgent) => UndeliveredMessage[] | undefined): TeamCheckpoint {
    // Every message the bus holds has reached each subscribed inbox, since the bus delivers synchronously, so the lists
    // account for every logged message up to the last one and a resume adds only what the log holds after it.
    const messagesThrough = this.lastLoggedMessageId;
    return {
      version: 1,
      teamId: this.config.teamId,
      cancelledAt: this.checkpointKey,
      asOf: Date.now(),
      ...(messagesThrough !== undefined ? { messagesThrough } : {}),
      members: [...this.agents.values()].map((a) => ({
        agentId: a.agentId,
        name: a.name,
        role: a.role,
        attempt: a.attempt,
        resumeCount: this.resumeCounts.get(a.name) ?? 0,
        status: this.statusAtCancel(a),
        // A restored member that has not relaunched yet still owes the messages its checkpoint carried.
        undelivered: undeliveredOf(a) ?? this.restoredUndelivered.get(a.name) ?? [],
        usage: usageTotals(a),
        toolCallCount: a.toolCallCount,
      })),
      readerCursors: this.scratchpad.serializeCursors(),
      review: {
        specialistReviewRounds: [...this.specialistReviewRounds],
        reviewedSpecialists: [...this.reviewedSpecialists],
        confirmedComplete: [...this.confirmedComplete],
        reportedSummaries: [...this.reportedSummaries],
        pendingStandby: [...this.pendingStandby],
        owedTerminalAction: [...this.owedTerminalAction],
        nudgeDelivered: [...this.nudgeDelivered],
        terminalNudgeDelivered: [...this.terminalNudgeDelivered],
        briefConflicts: [...this.briefConflicts],
        conflictNudges: this.conflictNudges,
        leadReviewStalls: this.leadReviewStalls,
        pendingDispatchNudged: this.pendingDispatchNudged,
        lastReviewRoundNotification: this.lastReviewRoundNotification,
        coverage: this.coverage.serialize(),
        rejectedCalls: [...this.rejections].map(([name, call]) => [name, { ...call }]),
      },
      operatorSteers: this.operatorSteers.map((s) => ({ ...s })),
    };
  }

  /** A specialist the lead cancelled keeps an active status until its run settles, but it is not to be resumed. */
  private statusAtCancel(agent: TeamAgent): TeamAgent['status'] {
    const active = agent.status === 'running' || agent.status === 'standby' || agent.status === 'awaiting-review';
    if (agent.role === 'specialist' && active && this.specialistAborts.get(agent.name)?.signal.aborted) return 'cancelled';
    return agent.status;
  }

  /**
   * Rebuild a stopped or failed team from its event log and checkpoint, and decide what `resume` does with each
   * member. `sessionFiles` maps an agentId to its current attempt's session file. Throws, before anything
   * is launched, when a member cannot be resumed. Subscribers are installed last, so nothing restored
   * here is persisted or emitted again.
   */
  restore(log: TeamEventLog, checkpoint: TeamCheckpoint, sessionFiles: ReadonlyMap<string, string>): void {
    const teamId = this.config.teamId;
    const roster = new Set(log.agents.map((a) => a.name));
    const spawns = new Map<string, TeamLogSpawn>();
    for (const spawn of log.spawns) spawns.set(spawn.name, spawn);
    const { members, respawned } = checkpoint.live ? liveRoster(checkpoint, spawns) : { members: checkpoint.members, respawned: new Set<string>() };
    const names = new Set(members.map((m) => m.name));
    const matches = names.size === members.length && names.size === roster.size && [...names].every((n) => roster.has(n))
      && members.filter((m) => m.role === 'lead').length === 1;
    if (!matches) throw new Error(`Team "${teamId}" has a resume checkpoint that does not match its roster.`);
    for (const { name } of log.agents) {
      const error = agentNameError(name);
      if (error) throw new Error(`Team "${teamId}" cannot resume: its event log's roster is invalid. ${error}`);
    }
    const { review } = checkpoint;
    if (review.coverage) {
      const error = coverageStateError(review.coverage, roster);
      if (error) throw new Error(`Team "${teamId}" cannot resume: its resume checkpoint's review state is invalid. ${error}`);
    }
    this.messageBus = new MessageBus(teamId);
    this.messageBus.restore(log.messages);
    this.scratchpad = new Scratchpad();
    this.scratchpad.restore(log.scratchpad);
    this.scratchpad.restoreCursors(checkpoint.readerCursors);
    this.persistence = new TeamPersistence(this.config.cwd, this.config.persistenceSessionId);
    this.startTime = log.startTime;
    this.pastRuns = log.runs;

    const summaries = new Map(review.reportedSummaries);
    for (const name of respawned) summaries.delete(name);
    for (const member of members) {
      const spawn = spawns.get(member.name);
      // A specialist the lead cancelled while still pending was never spawned.
      if (spawn ? spawn.agentId !== member.agentId : launchesOnResume(member.role, member.status)) {
        throw new Error(`Team "${teamId}" has no launch of "${member.name}" in its event log.`);
      }
      this.agents.set(member.name, {
        agentId: member.agentId,
        teamId,
        name: member.name,
        role: member.role,
        attempt: member.attempt,
        specialization: spawn?.specialization ?? '',
        description: spawn?.description ?? null,
        task: spawn?.task ?? null,
        status: member.status,
        model: spawn?.model ?? '',
        profileId: spawn?.profileId ?? null,
        activeMs: log.activeMs.get(member.agentId) ?? 0,
        runningSince: null,
        toolCallCount: member.toolCallCount,
        carriedToolCallCount: member.toolCallCount,
        ...member.usage,
        carriedUsage: { ...member.usage },
        dollarBilled: spawn?.dollarBilled ?? true,
        ...(spawn?.estimatedCharge ? { estimatedCharge: true as const } : {}),
        effort: log.efforts.get(member.agentId) ?? null,
        finalResponse: summaries.get(member.name) ?? log.lastResults.get(member.name) ?? null,
        result: log.lastResults.get(member.name) ?? null,
        error: null,
        logFilePath: sessionFiles.get(member.agentId) ?? null,
      });
      this.resumeCounts.set(member.name, member.resumeCount);
      if (spawn?.kind) this.specialistKinds.set(member.name, spawn.kind);
      this.restoredUndelivered.set(member.name, member.undelivered);
    }

    // The log is untrusted, so its pairs pass a spawn's rules, against every member's kind, before any coverage rule reads them.
    const rosterMembers = this.reviewRoster();
    for (const member of members) {
      const reviews = spawns.get(member.name)?.reviews;
      if (!reviews) continue;
      let declared: string[] | null;
      try {
        declared = this.coverage.validateDeclaration(member.name, 'reviewer', reviews, rosterMembers, this.coverageView);
      } catch (err) {
        throw new Error(`Team "${teamId}" cannot resume: the review pairs its event log records for "${member.name}" are invalid. ${err instanceof Error ? err.message : String(err)}`);
      }
      this.coverage.declare(member.name, declared);
    }

    this.specialistReviewRounds = new Map(review.specialistReviewRounds);
    this.reviewedSpecialists = new Set(review.reviewedSpecialists);
    this.confirmedComplete = new Set(review.confirmedComplete);
    this.reportedSummaries = summaries;
    this.pendingStandby = new Set(review.pendingStandby);
    this.owedTerminalAction = new Set(review.owedTerminalAction);
    this.nudgeDelivered = new Set(review.nudgeDelivered);
    this.terminalNudgeDelivered = new Set(review.terminalNudgeDelivered);
    // A nudge scheduled but not delivered before the cancel was dropped by its completion guard.
    this.nudgeScheduled = new Set(review.nudgeDelivered);
    this.terminalNudgeScheduled = new Set(review.terminalNudgeDelivered);
    this.briefConflicts = new Map(review.briefConflicts);
    this.conflictNudges = review.conflictNudges;
    this.leadReviewStalls = review.leadReviewStalls;
    // A start the log holds after a live snapshot cleared the flag, as startSpecialist does.
    this.pendingDispatchNudged = pendingDispatchNudgedInLog(log) || (review.pendingDispatchNudged === true
      && !checkpoint.members.some((m) => m.status === 'pending' && respawned.has(m.name)));
    this.lastReviewRoundNotification = review.lastReviewRoundNotification;
    this.rejections = new Map(review.rejectedCalls ?? []);
    for (const name of respawned) this.clearAttemptReview(name);
    if (review.coverage) this.coverage.restore(review.coverage);
    else this.landSettledWork();
    for (const name of respawned) {
      this.coverage.resetReviewer(name);
      this.coverage.resetImplementor(name);
    }
    if (checkpoint.live) {
      this.restoreLogTail(log, checkpoint, new Map([...respawned].map((name) => [name, spawns.get(name)!])));
    }
    this.planDeliveryReads(sessionFiles);
    this.restoredInterrupted = checkpoint.live === true || checkpoint.interrupted === true;
    this.restoredLeadFailure = checkpoint.leadFailure ?? null;
    this.restoredCheckpointAt = checkpoint.cancelledAt;
    this.lastLoggedMessageId = log.messages.at(-1)?.messageId;
    // A steer with no recorded attempt is read as the member's attempt at that checkpoint.
    this.operatorSteers.push(...checkpoint.operatorSteers.map((s) => ({
      ...s, attempt: s.attempt ?? this.agents.get(s.memberName)?.attempt ?? 0,
    })));

    for (const agent of this.agents.values()) {
      const plan = this.planResume(agent, sessionFiles.get(agent.agentId));
      if (plan) this.resumePlans.set(agent.name, plan);
    }

    this.openCheckpoint();
    this.installSubscribers();
  }

  /**
   * A live checkpoint can trail the log: bus messages logged after its `messagesThrough` join their recipients'
   * undelivered lists under the live delivery rules.
   */
  private restoreLogTail(log: TeamEventLog, checkpoint: TeamCheckpoint, respawned: ReadonlyMap<string, TeamLogSpawn>): void {
    let tailStart = 0;
    if (checkpoint.messagesThrough !== undefined) {
      const index = log.messages.findIndex((m) => m.messageId === checkpoint.messagesThrough);
      if (index === -1) {
        throw new Error(`Team "${this.config.teamId}" cannot resume: its checkpoint names message ${checkpoint.messagesThrough}, which its event log lacks.`);
      }
      tailStart = index + 1;
    }
    for (const agent of this.agents.values()) {
      // A member restored from a later spawn subscribed only at that spawn, so it gets only what the log holds after it.
      const from = Math.max(tailStart, respawned.get(agent.name)?.messagesBefore ?? 0);
      this.restoredUndelivered.set(agent.name, [
        ...(this.restoredUndelivered.get(agent.name) ?? []),
        ...log.messages.slice(from).filter((m) => this.deliversTo(agent, m)).map(busMessageDelivery),
      ]);
    }
  }

  /**
   * The session files whose delivery records `dropDeliveredMessages` reads: a member the resume launches and that is
   * owed a message with ids. A member the resume leaves as it is never receives its list, so its file is not read.
   */
  private planDeliveryReads(sessionFiles: ReadonlyMap<string, string>): void {
    for (const agent of this.agents.values()) {
      const path = sessionFiles.get(agent.agentId);
      const owed = this.restoredUndelivered.get(agent.name) ?? [];
      if (path !== undefined && launchesOnResume(agent.role, agent.status) && owed.some((m) => m.ids?.length)) this.deliveryReads.set(agent.name, path);
    }
  }

  /**
   * Drops every restored undelivered entry whose ids the recipient's session already records, live or sealed: pi can
   * commit a message after the snapshot read it or after the stop took it. Rejects when a session file cannot be read.
   */
  async dropDeliveredMessages(): Promise<void> {
    for (const [name, path] of this.deliveryReads) {
      const delivered = await deliveredIdsInSessionFile(path);
      const owed = this.restoredUndelivered.get(name) ?? [];
      this.restoredUndelivered.set(name, owed.filter((m) => !(m.ids?.length && m.ids.every((id) => delivered.has(id)))));
    }
    this.deliveryReads.clear();
  }

  /** A run's subscription rule: not its own message, addressed to it or broadcast, and passed by its role's filter. */
  private deliversTo(agent: TeamAgent, msg: TeamMessage): boolean {
    if (msg.from === agent.name || (msg.to !== agent.name && msg.to !== null)) return false;
    return agent.role === 'lead' ? leadShouldDeliverMessage(msg) : this.specialistShouldDeliver(agent.name, msg);
  }

  /**
   * A checkpoint written before review coverage records no landings, so work that was reported or approved
   * lands where it stands; otherwise a reviewer spawned after the resume would face work with no revision.
   */
  private landSettledWork(): void {
    for (const agent of this.agents.values()) {
      if (agent.role !== 'specialist' || this.specialistKinds.get(agent.name) === 'reviewer') continue;
      if (!this.confirmedComplete.has(agent.name) && agent.status !== 'completed') continue;
      this.coverage.land(agent.name, { attempt: agent.attempt, round: this.specialistReviewRounds.get(agent.name) ?? 0 });
    }
  }

  /** The session file of every member `resume` reopens, keyed by agentId, so the caller can check their models first. */
  reopenedSessionFiles(): Array<[agentId: string, path: string]> {
    const out: Array<[string, string]> = [];
    for (const [name, plan] of this.resumePlans) {
      if (plan.mode !== 'restart') out.push([this.agents.get(name)!.agentId, plan.path]);
    }
    return out;
  }

  /** The session file each member `resume` launches opens: its attempt's file, or the new one of a restart. */
  resumedMemberFiles(): Array<{ name: string; store: AgentFileStore }> {
    return [...this.resumePlans].map(([name, plan]) => {
      const agent = this.agents.get(name)!;
      return { name, store: plan.mode === 'restart' ? this.freshMemberStore(agent, agent.attempt) : { kind: 'reopen', path: plan.path, agentId: agent.agentId } };
    });
  }

  private freshMemberStore(agent: TeamAgent, attempt: number): AgentFileStore {
    return {
      kind: 'file',
      dir: teamMembersDir(piSessionDirOf(this.config.cwd, this.config.persistenceSessionId), this.config.persistenceSessionId, this.config.teamId),
      id: teamMemberSessionId(agent.agentId, attempt),
    };
  }

  /**
   * The lead and running specialists relaunch from their session file, awaiting-review and standby
   * specialists reopen parked, and a member with no file restarts from its task. Null leaves a finished
   * or never-dispatched member as it is.
   */
  private planResume(agent: TeamAgent, path: string | undefined): ResumePlan | null {
    if (!launchesOnResume(agent.role, agent.status)) return null;
    const parks = agent.status === 'standby' || agent.status === 'awaiting-review';
    if (agent.role === 'specialist') domainProfileFor(agent.profileId);
    if (path) return parks ? { mode: 'park', path } : { mode: 'relaunch', path };
    // No session file: the member stopped before its task was committed, so it starts over from its task.
    const kind = agent.role === 'lead' ? 'lead' : this.specialistKinds.get(agent.name);
    if (!kind) throw new Error(`Team "${this.config.teamId}" recorded no role slot for "${agent.name}".`);
    const resolution = this.config.resolveRoleModel(kind);
    if (resolution.error) throw new Error(resolution.error);
    return { mode: 'restart', resolution };
  }

  /**
   * Continue a restored team per the plans `restore` made, then wait for its synthesis. Everything up to
   * the first await runs synchronously, so a cancel cannot land between the caller's checks and the launch.
   */
  resume(toolCallId: string, message?: string): Promise<TeamRunResult> {
    const completionPromise = this.openCompletion();
    // The operator's resume is progress, so the lead does not inherit a stall budget it spent before it.
    this.leadReviewStalls = 0;
    const resumedAt = new Date().toISOString();
    this.appendEntry({
      type: 'team-resumed',
      teamId: this.config.teamId,
      toolUseId: toolCallId,
      checkpoint: this.restoredCheckpointAt,
      ...(message !== undefined ? { message } : {}),
      timestamp: resumedAt,
    });
    this.beginRun(toolCallId, resumedAt);

    const launches: Array<{ agent: TeamAgent; launch: MemberLaunch }> = [];
    for (const agent of this.agents.values()) {
      const plan = this.resumePlans.get(agent.name);
      if (!plan) continue;
      const isLead = agent.role === 'lead';
      const redeliver = this.restoredUndelivered.get(agent.name) ?? [];
      // A member parked on a rejection still holds what it held behind it, so only a later message wakes it.
      const heldBehind = plan.mode === 'park' && this.rejections.has(agent.name) ? leadingHeld(redeliver) : 0;
      const segment: AgentSegmentData = { toolCallId, ...(isLead && message !== undefined ? { message } : {}) };
      let launch: MemberLaunch;
      if (plan.mode === 'restart') {
        const task = isLead ? LEAD_OPENING_TASK : agent.specialization;
        const prompt = isLead ? withResumeNote(task, message) : task;
        launch = { kind: 'fresh', resolution: plan.resolution, prompt, redeliver };
      } else if (plan.mode === 'relaunch') {
        const leadRejected = isLead ? this.rejections.get(agent.name) : undefined;
        const prompt = !isLead ? buildResumePrompt()
          : this.restoredInterrupted ? buildInterruptedResumePrompt(message)
            : this.restoredLeadFailure !== null ? buildFailedResumePrompt(message)
              : leadRejected ? buildRejectedResumePrompt(leadRejected.cause, message)
                : buildResumePrompt(message);
        const initial: AgentStart = { kind: 'prompt', text: prompt };
        launch = { kind: 'reopen', path: plan.path, segment, initial, redeliver };
      } else {
        const initial: AgentStart = { kind: 'park', ...(heldBehind > 0 ? { heldBehind } : {}) };
        launch = { kind: 'reopen', path: plan.path, segment, initial, redeliver };
      }

      if (plan.mode !== 'park') {
        agent.status = 'running';
        // A relaunched turn settles its terminal contract afresh at its own end.
        this.owedTerminalAction.delete(agent.name);
        this.rejections.delete(agent.name);
      } else if (redeliver.length > heldBehind) {
        // The run wakes on these at once, the way a live delivery would have woken it.
        this.pendingStandby.delete(agent.name);
        this.owedTerminalAction.delete(agent.name);
        this.rejections.delete(agent.name);
        agent.status = 'running';
      }
      // The stopped run's result ends with it: a launched member is live again, and only a settle records a result.
      agent.result = null;
      const resumedEntryAt = new Date();
      agent.runningSince = resumedEntryAt.getTime();
      const resumeCount = (this.resumeCounts.get(agent.name) ?? 0) + 1;
      this.resumeCounts.set(agent.name, resumeCount);
      this.appendEntry({
        type: 'agent-resumed',
        teamId: this.config.teamId,
        agentId: agent.agentId,
        name: agent.name,
        attempt: agent.attempt,
        resumeCount,
        mode: plan.mode,
        status: agent.status,
        ...this.stopReasonField(agent.name),
        timestamp: resumedEntryAt.toISOString(),
      });
      launches.push({ agent, launch });
    }
    this.resumePlans.clear();
    this.restoredUndelivered.clear();

    this.setPhase('working');
    this.emitTeamStarted();
    for (const { agent, launch } of launches) {
      if (agent.role === 'lead') this.launchLead(agent, launch);
      else this.launchSpecialist(agent.name, agent, launch, domainProfileFor(agent.profileId));
    }
    this.notifyLeadIfReviewRoundReady();
    this.resolveStrandedStandbys();
    return this.awaitCompletionAndFinalize(completionPromise);
  }

  private setPhase(phase: TeamPhase): void {
    this.phase = phase;
    this.onMessage({
      type: 'teamPhaseUpdate',
      teamId: this.config.teamId,
      phase,
    });
  }

  /** The one writer of a card's wind-down, its own run's or the one a resumed member relays while it waits for its file. */
  private publishWindDown(agentId: string, windDown: AgentWindDown | null): void {
    if (windDown) this.windDowns.set(agentId, windDown);
    else this.windDowns.delete(agentId);
    this.onMessage({ type: 'statusUpdate', status: 'windingDown', windDown, parentToolUseId: agentId });
  }

  private findAgentByName(name: string): TeamAgent | undefined {
    return this.agents.get(name);
  }

  /**
   * Open one member attempt's pi session and point the card's log link at its file. A fresh launch
   * creates the file under the team's members dir with the launch as its first entry; a reopen continues
   * the attempt's file from a resume segment, taking its model and thinking level from the file.
   */
  private async createMemberSession(
    agent: TeamAgent,
    attempt: number,
    task: string,
    member: MemberLaunch,
    stop: AbortSignal,
    create: (store: TeamSessionOptions['store'], resolution: ResolvedTeamModel | null, signal: AbortSignal) => Promise<AgentSession>,
  ): Promise<AgentSession> {
    const store: AgentFileStore = member.kind === 'fresh' ? this.freshMemberStore(agent, attempt) : { kind: 'reopen', path: member.path, agentId: agent.agentId };
    const owner = takeAgentFile(store) ?? await waitForAgentFile(store, {
      signal: stop,
      onWindDown: (windDown) => this.publishWindDown(agent.agentId, windDown),
    });
    let session: AgentSession;
    try {
      session = await create(store, member.kind === 'fresh' ? member.resolution : null, stop);
    } catch (err) {
      owner.release();
      throw err;
    }
    owner.watch(trackRunLifecycle(session), stop);
    this.memberFileOwners.set(session, owner);
    let entry: [customType: string, data: unknown];
    if (member.kind === 'fresh') {
      const launch: TeamMemberLaunchData = {
        agentId: agent.agentId,
        kind: 'team-member',
        teamId: this.config.teamId,
        attempt,
        memberName: agent.name,
        role: agent.role,
        task,
      };
      // pi buffers it until it commits the member's task prompt, so it still lands ahead of every message.
      entry = [DAMOCLES_AGENT_LAUNCH_ENTRY, launch];
    } else {
      entry = [DAMOCLES_AGENT_SEGMENT_ENTRY, member.segment];
    }
    try {
      session.sessionManager.appendCustomEntry(...entry);
    } catch (err) {
      // The runner never receives this session, so only here can it be released.
      this.forgetMemberSession(session);
      throw err;
    }
    const logFilePath = session.sessionManager.getSessionFile() ?? null;
    // The level pi clamped to this session's model; `agent-spawned` is written before it exists.
    const effort = sessionEffort(session, effortBadgeApplies(session.model)) ?? null;
    this.appendEntry({
      type: 'agent-session-started',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      attempt,
      effort,
      timestamp: new Date().toISOString(),
    });
    // A redispatch may already have started a newer attempt, whose file and effort the card must keep.
    if (agent.attempt === attempt) {
      agent.logFilePath = logFilePath;
      agent.effort = effort;
      this.onMessage({
        type: 'teamAgentStatusUpdate',
        teamId: this.config.teamId,
        agentId: agent.agentId,
        status: agent.status,
        logFilePath,
        effort,
      });
    }
    return session;
  }

  /** The runner calls it once the member's run settled, so the session writes no more and its file can take its next owner. */
  private forgetMemberSession(session: AgentSession): void {
    this.config.engine.forgetSession(session);
    const owner = this.memberFileOwners.get(session);
    this.memberFileOwners.delete(session);
    owner?.release();
    runLifecycleOf(session).dispose();
  }

  /** Whether a message to `name` can be delivered now. A dead agent unsubscribes from the bus on exit,
   *  so a send to a terminal/pending recipient is silently dropped — this lets the tool fail loud instead. */
  // Role-aware copy: team_spawn_specialist / team_redispatch_specialist are lead-only tools, so the
  // recovery guidance must not send a specialist to a tool that throws for it — specialists route
  // through the lead instead.
  private checkMessageDeliverable(name: string, senderRole: 'lead' | 'specialist'): { ok: boolean; error?: string } {
    const agent = this.agents.get(name);
    if (!agent) {
      return { ok: false, error: `Unknown agent "${name}"` };
    }
    if (isDeliverableStatus(agent.status)) {
      return { ok: true };
    }
    if (agent.status === 'pending') {
      return {
        ok: false,
        error: senderRole === 'lead'
          ? `Cannot message '${name}' — they have not been spawned yet and will not be woken by messages. Spawn them with team_spawn_specialist and put the context in the spawn task.`
          : `Cannot message '${name}' — they have not been spawned yet and will not be woken by messages. Message the lead and ask them to spawn '${name}' with the needed context in the spawn task.`,
      };
    }
    if (agent.status === 'completed') {
      return {
        ok: false,
        error: senderRole === 'lead'
          ? `Cannot message '${name}': they are completed, their session is over and no tool reopens it. Read their scratchpad section with team_read_scratchpad, and give any follow-up work to a pending roster specialist or record it as remaining work.`
          : `Cannot message '${name}': they are completed, their session is over and no tool reopens it. Read their scratchpad section with team_read_scratchpad, and tell the lead if their finished work needs follow-up.`,
      };
    }
    return {
      ok: false,
      error: senderRole === 'lead'
        ? `Cannot message '${name}' — they are ${agent.status} and no longer receiving messages. Read their scratchpad section with team_read_scratchpad, or (if failed/cancelled) re-run them with team_redispatch_specialist.`
        : `Cannot message '${name}' — they are ${agent.status} and no longer receiving messages. Read their scratchpad section with team_read_scratchpad, or message the lead if their work needs to be re-run.`,
    };
  }

  /**
   * Registers one run's note sink. `redispatchSpecialist` reuses the agentId, so the teardown drops the
   * entry only while it is still this run's, never the next attempt's.
   */
  private bindNoteDelivery(agentId: string, deliver: NoteSink): () => void {
    this.noteSinks.set(agentId, deliver);
    return () => {
      if (this.noteSinks.get(agentId) === deliver) this.noteSinks.delete(agentId);
    };
  }

  private bindTakeUndelivered(agentId: string, take: () => UndeliveredMessage[], peek: () => UndeliveredMessage[]): () => void {
    const hooks = { take, peek };
    this.undeliveredHooks.set(agentId, hooks);
    return () => {
      if (this.undeliveredHooks.get(agentId) === hooks) this.undeliveredHooks.delete(agentId);
    };
  }

  private bindTranscript(agentId: string, source: MemberTranscriptSource): () => void {
    this.transcriptReaders.set(agentId, source);
    return () => {
      if (this.transcriptReaders.get(agentId) === source) this.transcriptReaders.delete(agentId);
    };
  }

  /** The transcript reader of a running member, from the messages pi holds; undefined when no run of it is subscribed. */
  memberTranscript(agentId: string): MemberTranscriptSource | undefined {
    return this.transcriptReaders.get(agentId);
  }

  private browserScopeId(agent: TeamAgent): string {
    return browserScopeIdFor(agent, this.resumeCounts.get(agent.name) ?? 0);
  }

  private showGateDetailsOf(agentId: string): ShowGateDetails {
    return (toolUseId, metadata) => this.onMessage({ type: 'teamAgentToolMetadata', teamId: this.config.teamId, agentId, toolUseId, metadata });
  }

  /** The lead's MCP context — full coordination surface (spawn/approve/synthesize/cancel/revise). */
  private buildLeadContext(agentId: string, browserScopeId: string, agentName: string, stopSignal: AbortSignal): AgentMcpContext {
    return {
      agentId,
      browserScopeId,
      agentName,
      teamId: this.config.teamId,
      role: 'lead',
      stopSignal,
      showGateDetails: this.showGateDetailsOf(agentId),
      messageBus: this.messageBus,
      scratchpad: this.scratchpad,
      deliverUserNote: (text) => this.noteSinks.get(agentId)?.(text) ?? false,
      startSpecialist: (name, description, task, profileId, kind, reviews) => this.startSpecialist(name, description, task, profileId, kind, reviews),
      redispatchSpecialist: (name, description, task, profileId, kind, reviews) => this.redispatchSpecialist(name, description, task, profileId, kind, reviews),
      checkBriefReadGate: () => checkBriefReadGate(this.scratchpad, agentName),
      checkMessageDeliverable: (name) => this.checkMessageDeliverable(name, 'lead'),
      synthesizeResult: (result) => this.synthesizeResult(result),
      cancelSpecialist: (name) => this.cancelSpecialist(name),
      getActiveSpecialistNames: () => this.getActiveSpecialistNames(),
      getPendingSpecialistNames: () => this.getPendingSpecialistNames(),
      getTeamStatus: () => this.getTeamStatus(),
      getAgentNames: () => [...this.agents.keys()],
      requestRevision: (name, feedback) => this.requestRevision(name, feedback),
      approveSpecialist: (name) => this.approveSpecialist(name),
      getUnreviewedSpecialistNames: () => this.getUnreviewedSpecialistNames(),
      isReviewRoundReady: () => this.isReviewRoundReady(),
      getNonSettledSpecialistDetails: () => this.getNonSettledSpecialistDetails(),
      getAllAgents: () => [...this.agents.values()],
      enterStandby: () => { throw new Error('Lead cannot enter standby'); },
      reportComplete: () => { throw new Error('Lead cannot report complete'); },
      dismissReview: (reviewer, implementor, reason) => this.dismissReview(reviewer, implementor, reason),
      getUnsatisfiedReviews: () => this.getUnsatisfiedReviews(),
      flagBriefConflict: () => { throw new Error('Only a specialist can flag a brief conflict'); },
      // Deliberately ungated: unlike a specialist's own section, the ledger is NOT wired into
      // checkApprovalReadGate. It is `system`-authored, so it never appears in getSectionsAuthoredBy,
      // and gating on it would re-block the lead's approval every time any agent records any run —
      // including runs irrelevant to the specialist under review. The prompt's "check verification
      // against the ledger" is guidance backed by the tool returning the ledger on every record.
      recordVerification: (entry) => this.scratchpad.appendTo(VERIFICATION_SECTION, entry),
      readVerificationLedger: () => this.scratchpad.get(VERIFICATION_SECTION)?.content ?? '',
      resolveBriefConflict: (name, resolution) => this.resolveBriefConflict(name, resolution),
      getOpenBriefConflicts: () => this.getOpenBriefConflicts(),
      recordCancelAttempt: (name) => this.cancelAttempts.set(name, Date.now()),
      getCancelAttemptTimestamp: (name) => this.cancelAttempts.get(name),
      getRecentlyCancelledNames: () => {
        const now = Date.now();
        return [...this.cancellationTimestamps.entries()]
          .filter(([, ts]) => now - ts < 30_000)
          .map(([name]) => name);
      },
    };
  }

  /** A specialist's MCP context — lead-only coordination tools throw; standby/report-complete allowed. */
  private buildSpecialistContext(agentId: string, browserScopeId: string, agentName: string, stopSignal: AbortSignal): AgentMcpContext {
    return {
      agentId,
      browserScopeId,
      agentName,
      teamId: this.config.teamId,
      role: 'specialist',
      stopSignal,
      showGateDetails: this.showGateDetailsOf(agentId),
      kind: this.specialistKinds.get(agentName) ?? 'implementor',
      messageBus: this.messageBus,
      scratchpad: this.scratchpad,
      deliverUserNote: (text) => this.noteSinks.get(agentId)?.(text) ?? false,
      startSpecialist: () => { throw new Error('Only the lead agent can spawn specialists'); },
      redispatchSpecialist: () => { throw new Error('Only the lead agent can spawn specialists'); },
      checkBriefReadGate: () => { throw new Error('Only the lead agent spawns specialists'); },
      checkMessageDeliverable: (name) => this.checkMessageDeliverable(name, 'specialist'),
      synthesizeResult: () => { throw new Error('Only the lead agent can synthesize results'); },
      cancelSpecialist: () => { throw new Error('Only the lead agent can cancel specialists'); },
      getActiveSpecialistNames: () => [],
      getPendingSpecialistNames: () => [],
      getTeamStatus: () => this.getTeamStatus(),
      getAgentNames: () => [...this.agents.keys()],
      requestRevision: () => { throw new Error('Only lead can request revisions'); },
      approveSpecialist: () => { throw new Error('Only lead can approve specialists'); },
      getUnreviewedSpecialistNames: () => [],
      isReviewRoundReady: () => false,
      getNonSettledSpecialistDetails: () => [],
      getAllAgents: () => [...this.agents.values()],
      enterStandby: (n) => this.enterStandby(n),
      reportComplete: (n, summary, verdicts) => this.reportComplete(n, summary, verdicts),
      dismissReview: () => { throw new Error('Only the lead can dismiss a review'); },
      getUnsatisfiedReviews: () => [],
      recordVerification: (entry) => this.scratchpad.appendTo(VERIFICATION_SECTION, entry),
      readVerificationLedger: () => this.scratchpad.get(VERIFICATION_SECTION)?.content ?? '',
      flagBriefConflict: (name, detail) => this.flagBriefConflict(name, detail),
      resolveBriefConflict: () => { throw new Error('Only the lead can resolve a brief conflict'); },
      getOpenBriefConflicts: () => [],
    };
  }

  private buildPartialResults(): string {
    const parts: string[] = ['## Partial Team Results (team did not complete normally)\n'];

    // A cancel builds this before its aborted members settle, so a report is read from where it was filed.
    for (const agent of this.agents.values()) {
      if (agent.status === 'pending') continue;
      const rejected = this.rejections.get(agent.name);
      const outcome = agent.finalResponse ?? this.reportedSummaries.get(agent.name) ?? (rejected ? rejectionOutcome(rejected) : 'Stopped before reporting.');
      parts.push(`### ${agent.name} (${agent.role}, ${agent.status})\n${outcome}\n`);
    }

    const scratchpadEntries = this.scratchpad.getAll();
    if (scratchpadEntries.length > 0) {
      parts.push('### Scratchpad\n');
      for (const entry of scratchpadEntries) {
        parts.push(`**${entry.section}** (by ${entry.author}):\n${entry.content}\n`);
      }
    }

    return parts.join('\n');
  }

  private toWebviewMessage(msg: TeamMessage): WebviewTeamMessage {
    return {
      messageId: msg.messageId,
      senderAgentId: this.findAgentByName(msg.from)?.agentId ?? '',
      senderName: msg.from,
      recipientAgentId: msg.to ? this.findAgentByName(msg.to)?.agentId ?? null : null,
      recipientName: msg.to,
      content: msg.content,
      timestamp: msg.timestamp,
    };
  }

  private toWebviewScratchpadEntry(entry: ScratchpadEntry): WebviewScratchpadEntry {
    return {
      section: entry.section,
      content: entry.content,
      agentId: this.findAgentByName(entry.author)?.agentId ?? '',
      agentName: entry.author,
      version: entry.version,
      timestamp: entry.timestamp,
    };
  }

  /**
   * Settles a run that threw before its settle handler wrote `agent-completed`: failed, closed at one time
   * stamped into both the entry and the stopwatch, with the usage and tool calls the run had reported.
   */
  private recordThrownSettle(agent: TeamAgent): 'failed' {
    agent.status = 'failed';
    agent.result = null;
    const failedAt = new Date();
    stopAgentStopwatch(agent, failedAt.getTime());
    this.appendEntry({
      type: 'agent-completed',
      teamId: this.config.teamId,
      toolUseId: this.currentRun.toolUseId,
      agentId: agent.agentId,
      name: agent.name,
      status: 'failed',
      result: null,
      toolCallCount: agent.toolCallCount,
      ...subtractAgentUsage(usageTotals(agent), agent.carriedUsage),
      timestamp: failedAt.toISOString(),
    });
    return 'failed';
  }

  /** The one status update a settled run gets, carrying its closed stopwatch and the result its `agent-completed` recorded. */
  private emitSettledStatus(agent: TeamAgent, status: 'completed' | 'failed' | 'cancelled'): void {
    this.onMessage({
      type: 'teamAgentStatusUpdate',
      teamId: this.config.teamId,
      agentId: agent.agentId,
      status,
      ...(status === 'completed' ? { progressSummary: `Completed (${completionTally(agent)})` } : {}),
      stopwatch: stopwatchOf(agent),
      result: agent.result,
      // Null rather than absent: the card may still hold the park a cancel ended.
      stopReason: this.stopReasonField(agent.name).stopReason ?? null,
    });
  }

  /** The whole team as it stands, so a resumed team's card keeps its timeline and scratchpad. */
  private emitTeamStarted(): void {
    this.onMessage({
      type: 'teamStarted',
      team: this.getTeamState(),
    });
  }

  /** The card of this run as it stands, which outranks the event log's for the team while it runs. */
  getTeamState(): TeamState {
    const agentList: WebviewTeamAgent[] = [...this.agents.values()].map(a => ({
      agentId: a.agentId,
      name: a.name,
      role: a.role,
      description: a.description,
      task: a.task,
      model: a.model,
      profileId: a.profileId,
      attempt: a.attempt,
      status: a.status,
      activeMs: a.activeMs,
      runningSince: a.runningSince,
      toolCount: a.toolCallCount,
      lastToolName: null,
      totalInputTokens: a.totalInputTokens,
      totalOutputTokens: a.totalOutputTokens,
      cacheReadTokens: a.cacheReadTokens,
      cacheCreationTokens: a.cacheCreationTokens,
      costUsd: a.costUsd,
      dollarBilled: a.dollarBilled,
      ...(a.estimatedCharge ? { estimatedCharge: true as const } : {}),
      effort: a.effort,
      progressSummary: null,
      result: a.result,
      logFilePath: a.logFilePath,
      ...this.stopReasonField(a.name),
    }));

    return {
      teamId: this.config.teamId,
      toolUseId: this.config.toolUseId,
      title: this.config.title,
      status: this.status,
      phase: this.phase,
      agents: agentList,
      messages: this.messageBus.getAllMessages().map((m) => this.toWebviewMessage(m)),
      scratchpad: this.scratchpad.getAll().map((e) => this.toWebviewScratchpadEntry(e)),
      result: null,
      startTime: this.startTime,
      endTime: null,
      totalToolCount: 0,
      runs: [...this.pastRuns, this.endedRun ?? this.runSummary()],
      // A runner past `team-completed` no longer speaks for the cards, whose settled status cleared them.
      ...(this.endedRun === null && this.windDowns.size > 0 ? { windDowns: Object.fromEntries(this.windDowns) } : {}),
    };
  }

  private teamUsage(): AgentUsageTotals {
    return [...this.agents.values()].reduce<AgentUsageTotals>(addAgentUsage, emptyAgentUsage());
  }

  /** `startedAt` is the timestamp of the entry that opens the run, so the log reads back the same start. */
  private beginRun(toolUseId: string, startedAt: string): void {
    this.currentRun = { toolUseId, startTime: Date.parse(startedAt), toolCount: 0, baseUsage: this.teamUsage() };
  }

  private runSummary(): TeamRunSummary {
    return {
      toolUseId: this.currentRun.toolUseId,
      status: this.status,
      startTime: this.currentRun.startTime,
      endTime: null,
      toolCount: this.currentRun.toolCount,
      usage: subtractAgentUsage(this.teamUsage(), this.currentRun.baseUsage),
      ...(isRejectionStop(this.cancelledBy) ? { stopReason: this.cancelledBy } : {}),
    };
  }

  private runTotals(run: TeamRunSummary): TeamRunTotals {
    return { toolCount: run.toolCount, ...run.usage };
  }
}
