import { ref, computed } from 'vue';
import { defineStore } from 'pinia';
import type { TeamState, TeamRunSummary, TeamPhase, TeamAgent, TeamAgentStatus, TeamMessage, ScratchpadEntry, TeamAgentContentBlock, TeamAgentHistoryMessage, TeamStopReason } from '@shared/types/team';
import type { ToolCall } from '@shared/types/session';
import { isImageBlock, type ImageBlock } from '@shared/types/content';
import { resolveCancelledStatus, TERMINAL_TOOL_STATUSES } from './tool-cancelled-status';
import { extractDenialFeedback, refusedStatus, type DenialFeedback } from '@/composables/message-handler/utils';
import { ownEntry } from '@/utils/ownEntry';
import { addAgentUsage, emptyAgentUsage, subtractAgentUsage, type AgentUsageTotals } from '@shared/usage-accounting';
import type { EffortBadgeLevel } from '@shared/effort-badge';
import type { Stopwatch } from '@shared/team-stopwatch';
import type { AgentWindDown } from '@shared/types/wind-down';
import { englishText, type LocalizedText } from '@shared/localized-text';

export interface AgentStreamingState {
  thinking: string;
  text: string;
  isThinkingPhase: boolean;
  messageId: string | null;
}

export interface AgentChatMessage {
  id: string;
  /** `error` is a failed model call pi did not re-run; its text is the provider's message. */
  role: 'user' | 'assistant' | 'error';
  content: string;
  /** An error row's text core sent, which the view renders where it shows the row; `content` is then empty. */
  error?: LocalizedText;
  thinking?: string;
  toolCalls?: ToolCall[];
  contentBlocks?: TeamAgentContentBlock[];
  /** A user message's images, kept out of `contentBlocks` so they never enter `messageKey`. */
  images?: ImageBlock[];
  timestamp: number;
}

type PersistedToolUse = Extract<TeamAgentContentBlock, { type: 'tool_use' }>;
type PersistedToolResult = Extract<TeamAgentContentBlock, { type: 'tool_result' }>;

/**
 * The terminal status a reloaded card carries, derived the same way the live path derives it. A call
 * of a failed or aborted model call never ran; any other call with no persisted result never recorded an outcome,
 * so it reads as `unrecorded` rather than claiming one; `pending` and `running` are pre-terminal and put
 * a spinner and a Stop control on a tool long gone. A running member's transcript marks a call it still owns `live`,
 * which its live messages end.
 */
function restoredToolStatus(call: PersistedToolUse, result: PersistedToolResult | undefined): ToolCall['status'] {
  if (call.abandoned) return 'abandoned';
  if (call.live && !result) return 'running';
  if (!result) return 'unrecorded';
  return resultStatus(result.content, result.is_error === true, result.metadata);
}

/** A result's card status: an error carrying a denial marker is a block or a rejection, as on every other card. */
function resultStatus(result: string, isError: boolean, metadata: Record<string, unknown> | undefined): ToolCall['status'] {
  const denial = denialOf(result, isError);
  return resolveCancelledStatus(isError ? (denial !== undefined ? refusedStatus(denial) : 'failed') : 'completed', metadata);
}

function denialOf(result: string, isError: boolean): DenialFeedback | undefined {
  return isError ? extractDenialFeedback(result) : undefined;
}

/**
 * Live and reloaded cards build their blocks with the same host function, so equal role and blocks mean
 * the same message. A live message has no entry id to match on: pi appends it after its listeners run.
 * Images are excluded, so a live and a reloaded copy of an image steer still match. An error keys on its English text, never
 * a rendering, which is also the text alone that an older transcript holds.
 */
function messageKey(message: AgentChatMessage): string {
  const text = message.error ? englishText(message.error) : message.content;
  return JSON.stringify([message.role, message.contentBlocks ?? [{ type: 'text', text }]]);
}

/**
 * History ahead of live, each message once. Every message the member persisted since this panel began
 * listening also streamed live, so only history's last `live.length` entries can repeat one, and the live
 * copy is kept because its tool statuses are current.
 */
function mergeAgentHistory(history: AgentChatMessage[], live: AgentChatMessage[]): AgentChatMessage[] {
  const unmatched = new Map<string, number>();
  for (const message of live) {
    const key = messageKey(message);
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  const tailStart = history.length - live.length;
  const earlier = history.filter((message, index) => {
    if (index < tailStart) return true;
    const key = messageKey(message);
    const count = unmatched.get(key) ?? 0;
    if (count === 0) return true;
    unmatched.set(key, count - 1);
    return false;
  });
  return [...earlier, ...live];
}

/** Live work counts toward the team's last run only while that run is still running. */
function updateLiveRun(runs: TeamRunSummary[], update: (run: TeamRunSummary) => TeamRunSummary): TeamRunSummary[] {
  const last = runs.at(-1);
  return last?.status === 'running' ? [...runs.slice(0, -1), update(last)] : runs;
}

export const useTeamStore = defineStore('team', () => {
  const teams = ref<Record<string, TeamState>>({});
  const isOverlayOpen = ref(false);
  const selectedTeamId = ref<string | null>(null);
  const activeTab = ref<'agents' | 'timeline' | 'scratchpad' | 'result'>('agents');

  const agentMessages = ref<Record<string, AgentChatMessage[]>>({});
  const agentStreaming = ref<Record<string, AgentStreamingState>>({});
  // Agents whose failed model call pi waits to re-send, by agentId.
  const agentRetry = ref<Record<string, { attempt: number; maxAttempts: number }>>({});
  // Stopped agents whose run outlasted core's notice delay winding down, by agentId. Never persisted.
  const agentWindDown = ref<Record<string, AgentWindDown>>({});
  const agentHistoryLoaded = ref<ReadonlySet<string>>(new Set());
  const selectedAgentId = ref<string | null>(null);
  const isAgentOverlayOpen = ref(false);
  // Teams the user asked to stop, until the run ends or the extension says the stop came too late.
  const cancelRequested = ref<ReadonlySet<string>>(new Set());
  // Members the user asked to stop, with the status each had then. Core answers no refused member stop,
  // so a request holds only until that member's status changes.
  const agentCancelRequested = ref<ReadonlyMap<string, TeamAgentStatus>>(new Map());

  const selectedTeam = computed(() =>
    selectedTeamId.value ? teams.value[selectedTeamId.value] ?? null : null
  );
  const activeTeams = computed(() =>
    Object.values(teams.value).filter(t => t.status === 'running')
  );
  const activeTeamCount = computed(() => activeTeams.value.length);
  const selectedTeamAgents = computed(() => selectedTeam.value?.agents ?? []);
  const selectedTeamMessages = computed(() => selectedTeam.value?.messages ?? []);
  const selectedTeamScratchpad = computed(() => selectedTeam.value?.scratchpad ?? []);
  const hasResult = computed(() => selectedTeam.value?.result !== null && selectedTeam.value?.result !== undefined);

  function openOverlay(teamId: string): void {
    selectedTeamId.value = teamId;
    isOverlayOpen.value = true;
    activeTab.value = 'agents';
  }

  function closeOverlay(): void {
    isOverlayOpen.value = false;
    selectedTeamId.value = null;
  }

  function setActiveTab(tab: typeof activeTab.value): void {
    activeTab.value = tab;
  }

  function registerTeamFromTool(
    toolUseId: string,
    input: { title?: string; agents?: Array<{ name: string; role: string }> },
    historical?: { status: TeamState['status']; result?: string }
  ): void {
    if (Object.values(teams.value).some(t => t.toolUseId === toolUseId)) return;

    const teamId = `pending-${toolUseId}`;
    const agents: TeamAgent[] = (input.agents ?? []).map((a, i) => ({
      agentId: `${teamId}-agent-${i}`,
      name: a.name,
      role: a.role as 'lead' | 'specialist',
      description: null,
      task: null,
      model: '',
      profileId: null,
      attempt: 0,
      status: (historical ? 'completed' : 'pending') as TeamAgentStatus,
      activeMs: 0,
      runningSince: null,
      toolCount: 0,
      lastToolName: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
      // A team registered from a tool call has no model resolution yet, and unknown billing renders as
      // a charge because understating a real cost is the worse error.
      dollarBilled: true,
      effort: null,
      progressSummary: null,
      result: null,
      logFilePath: null,
    }));

    const status = historical?.status ?? 'running';
    const now = Date.now();
    const endTime = historical ? now : null;
    teams.value = {
      ...teams.value,
      [teamId]: {
        teamId,
        toolUseId,
        title: input.title ?? 'Team',
        status,
        phase: historical ? 'complete' : 'initializing',
        agents,
        messages: [],
        scratchpad: [],
        result: historical?.result ?? null,
        startTime: now,
        endTime,
        totalToolCount: 0,
        runs: [{ toolUseId, status, startTime: now, endTime, toolCount: 0, usage: emptyAgentUsage() }],
      },
    };
  }

  /** A PreToolUse hook rewrote the create_team call: a team core has not started yet shows the title and roster it starts with. */
  function applyTeamHookInput(toolUseId: string, input: { title?: string; agents?: Array<{ name: string; role: string }> }): void {
    const { [`pending-${toolUseId}`]: pending, ...rest } = teams.value;
    if (pending === undefined) return;
    teams.value = rest;
    registerTeamFromTool(toolUseId, input);
  }

  function markCancelRequested(teamId: string): void {
    cancelRequested.value = new Set(cancelRequested.value).add(teamId);
  }

  function isCancelPending(teamId: string): boolean {
    return cancelRequested.value.has(teamId) && teams.value[teamId]?.status === 'running';
  }

  function clearCancelRequest(teamId: string): void {
    if (!cancelRequested.value.has(teamId)) return;
    const kept = new Set(cancelRequested.value);
    kept.delete(teamId);
    cancelRequested.value = kept;
  }

  function markAgentCancelRequested(agent: Pick<TeamAgent, 'agentId' | 'status'>): void {
    agentCancelRequested.value = new Map(agentCancelRequested.value).set(agent.agentId, agent.status);
  }

  function isAgentCancelPending(agent: Pick<TeamAgent, 'agentId' | 'status'>): boolean {
    return agentCancelRequested.value.get(agent.agentId) === agent.status;
  }

  function handleTeamStarted(sent: TeamState): void {
    const { windDowns, ...team } = sent;
    // Core sends the wind-down every card of the team shows now, so a reloaded card shows it and a stale one goes.
    for (const agent of team.agents) setAgentWindDown(agent.agentId, windDowns?.[agent.agentId] ?? null);
    const pendingKey = Object.keys(teams.value).find(
      k => k.startsWith('pending-') && teams.value[k]?.toolUseId === team.toolUseId
    );
    if (pendingKey) {
      const { [pendingKey]: _, ...rest } = teams.value;
      teams.value = { ...rest, [team.teamId]: team };
    } else {
      teams.value = { ...teams.value, [team.teamId]: team };
    }
  }

  function handleTeamPhaseUpdate(teamId: string, phase: TeamPhase): void {
    const team = teams.value[teamId];
    if (!team) return;
    teams.value = { ...teams.value, [teamId]: { ...team, phase } };
  }

  // A specialist's billing flag is only known once its role model resolves at spawn, which is after the
  // team list was sent, so an absent field here keeps the agent's current value rather than resetting it.
  // Agent times come only from the extension's stopwatch, never from this clock.
  function handleAgentStatusUpdate(teamId: string, agentId: string, status: TeamAgentStatus, progressSummary?: string, logFilePath?: string | null, model?: string, dollarBilled?: boolean, attempt?: number, effort?: EffortBadgeLevel | null, stopwatch?: Stopwatch, result?: string | null, description?: string | null, task?: string | null, stopReason?: TeamStopReason | null, estimatedCharge?: boolean): void {
    const team = teams.value[teamId];
    if (!team) return;
    // Dropped, not left stale, because a resumed or redispatched member can return to the status it was stopped in.
    const requestedAt = agentCancelRequested.value.get(agentId);
    if (requestedAt !== undefined && requestedAt !== status) {
      const kept = new Map(agentCancelRequested.value);
      kept.delete(agentId);
      agentCancelRequested.value = kept;
    }
    const agents = team.agents.map(previous => {
      if (previous.agentId !== agentId) return previous;
      // `stopReason` is a work field: null ends a rejection's park, and a new attempt starts with none.
      const { stopReason: heldReason, estimatedCharge: heldEstimate, ...a } = previous;
      // the billing flags travel together, so a new dollarBilled replaces the held estimatedCharge
      const estimated = dollarBilled === undefined ? heldEstimate === true : estimatedCharge === true;
      const keptReason = stopReason === undefined && !(attempt !== undefined && attempt > a.attempt) ? heldReason : stopReason ?? undefined;
      // A redispatch reuses the agentId, so the fields describing the current run start over while the
      // usage totals keep every attempt's spend. This reset outranks the deltas above it, and the update's own stopwatch outranks the reset.
      // The new attempt's effort arrives once its session exists, in a later update.
      const relaunched = attempt !== undefined && attempt > a.attempt
        ? { attempt, toolCount: 0, lastToolName: null, activeMs: 0, runningSince: null, result: null, progressSummary: null, effort: effort ?? null, task: task ?? null }
        : {};
      return {
        ...a,
        status,
        ...(progressSummary !== undefined ? { progressSummary } : {}),
        ...(logFilePath !== undefined ? { logFilePath } : {}),
        ...(model ? { model } : {}),
        ...(dollarBilled !== undefined ? { dollarBilled } : {}),
        ...(estimated ? { estimatedCharge: true as const } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(result !== undefined ? { result } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(task !== undefined ? { task } : {}),
        ...relaunched,
        ...(stopwatch ? { activeMs: stopwatch.activeMs, runningSince: stopwatch.runningSince } : {}),
        ...(keptReason ? { stopReason: keptReason } : {}),
      };
    });
    const totalToolCount = agents.reduce((sum, a) => sum + a.toolCount, 0);
    teams.value = { ...teams.value, [teamId]: { ...team, agents, totalToolCount } };
    if (status !== 'running') setAgentRetry(agentId, null);
    // A runner that wrote `team-completed` sends no clear, so a settled status ends the wind-down too.
    if (status === 'completed' || status === 'failed' || status === 'cancelled') setAgentWindDown(agentId, null);
  }

  function handleAgentUsageUpdate(teamId: string, agentId: string, usage: AgentUsageTotals): void {
    const team = teams.value[teamId];
    if (!team) return;
    const previous = team.agents.find(a => a.agentId === agentId);
    if (!previous) return;
    const agents = team.agents.map(a =>
      a === previous
        ? { ...a, totalInputTokens: usage.totalInputTokens, totalOutputTokens: usage.totalOutputTokens, cacheReadTokens: usage.cacheReadTokens, cacheCreationTokens: usage.cacheCreationTokens, costUsd: usage.costUsd }
        : a
    );
    // The usage is the agent's running total, so only its growth since the last update is this run's.
    const growth = subtractAgentUsage(usage, previous);
    const runs = updateLiveRun(team.runs, r => ({ ...r, usage: addAgentUsage(r.usage, growth) }));
    teams.value = { ...teams.value, [teamId]: { ...team, agents, runs } };
  }

  function handleAgentToolCall(teamId: string, agentId: string, toolName: string): void {
    const team = teams.value[teamId];
    if (!team) return;
    const agents = team.agents.map(a =>
      a.agentId === agentId
        ? { ...a, toolCount: a.toolCount + 1, lastToolName: toolName }
        : a
    );
    const totalToolCount = agents.reduce((sum, a) => sum + a.toolCount, 0);
    const runs = updateLiveRun(team.runs, r => ({ ...r, toolCount: r.toolCount + 1 }));
    teams.value = { ...teams.value, [teamId]: { ...team, agents, totalToolCount, runs } };
  }

  function handleTeamMessage(teamId: string, message: TeamMessage): void {
    const team = teams.value[teamId];
    if (!team) return;
    teams.value = { ...teams.value, [teamId]: { ...team, messages: [...team.messages, message] } };
  }

  function handleScratchpadUpdate(teamId: string, entry: ScratchpadEntry): void {
    const team = teams.value[teamId];
    if (!team) return;
    const existing = team.scratchpad.findIndex(s => s.section === entry.section);
    const scratchpad = existing >= 0
      ? team.scratchpad.map((s, i) => i === existing ? entry : s)
      : [...team.scratchpad, entry];
    teams.value = { ...teams.value, [teamId]: { ...team, scratchpad } };
  }

  // The host's summary of the ended run replaces the live tally, so the card reads what a reload reads.
  function handleTeamCompleted(teamId: string, status: TeamState['status'], result: string | null, run: TeamRunSummary): void {
    clearCancelRequest(teamId);
    const team = teams.value[teamId];
    if (!team) return;
    const known = team.runs.some(r => r.toolUseId === run.toolUseId);
    const runs = known ? team.runs.map(r => (r.toolUseId === run.toolUseId ? run : r)) : [...team.runs, run];
    teams.value = { ...teams.value, [teamId]: { ...team, status, result, endTime: Date.now(), phase: 'complete' as const, runs } };
  }

  function restoreTeamFromHistory(team: TeamState): void {
    teams.value = { ...teams.value, [team.teamId]: team };
  }

  function openAgentOverlay(agentId: string): void {
    selectedAgentId.value = agentId;
    isAgentOverlayOpen.value = true;
  }

  function closeAgentOverlay(): void {
    isAgentOverlayOpen.value = false;
    selectedAgentId.value = null;
  }

  const selectedAgent = computed(() => {
    if (!selectedTeam.value || !selectedAgentId.value) return null;
    return selectedTeam.value.agents.find(a => a.agentId === selectedAgentId.value) ?? null;
  });

  const currentAgentMessages = computed(() =>
    selectedAgentId.value ? agentMessages.value[selectedAgentId.value] ?? [] : []
  );

  const currentAgentStreaming = computed(() =>
    selectedAgentId.value ? agentStreaming.value[selectedAgentId.value] ?? null : null
  );

  function handleAgentStreamDelta(agentId: string, deltaType: 'thinking' | 'text', text: string): void {
    if (!agentStreaming.value[agentId]) {
      agentStreaming.value = { ...agentStreaming.value, [agentId]: { thinking: '', text: '', isThinkingPhase: false, messageId: null } };
    }
    const state = { ...agentStreaming.value[agentId]! };
    if (deltaType === 'thinking') {
      state.thinking += text;
      state.isThinkingPhase = true;
    } else {
      state.text += text;
      state.isThinkingPhase = false;
    }
    agentStreaming.value = { ...agentStreaming.value, [agentId]: state };
  }

  function handleAgentAssistant(agentId: string, messageId: string, content: TeamAgentContentBlock[], timestamp: number): void {
    const textContent = content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('');
    const thinkingContent = content.filter(b => b.type === 'thinking').map(b => (b as { thinking: string }).thinking).join('\n\n');
    const toolCalls: ToolCall[] = content
      .filter((b): b is PersistedToolUse => b.type === 'tool_use')
      .map(t => ({
        id: t.id,
        name: t.name,
        input: typeof t.input === 'object' && t.input !== null ? t.input as Record<string, unknown> : {},
        status: t.abandoned ? 'abandoned' as const : 'running' as const,
        ...(t.abandoned && { abandonReason: t.abandoned }),
      }));

    const msg: AgentChatMessage = {
      id: messageId,
      role: 'assistant',
      content: textContent,
      ...(thinkingContent ? { thinking: thinkingContent } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      contentBlocks: content,
      timestamp,
    };

    const current = agentMessages.value[agentId] ?? [];
    // A re-seal of a sealed message replaces its blocks in place; an outcome a call already recorded outranks it.
    const sealedAt = current.findIndex(m => m.id === messageId);
    const earlier = current[sealedAt];
    if (earlier) {
      const resealed: AgentChatMessage = {
        ...earlier,
        contentBlocks: content,
        ...(toolCalls.length > 0 ? {
          toolCalls: toolCalls.map(t => {
            const recorded = earlier.toolCalls?.find(e => e.id === t.id);
            return recorded && (TERMINAL_TOOL_STATUSES.has(recorded.status) || !TERMINAL_TOOL_STATUSES.has(t.status)) ? recorded : t;
          }),
        } : {}),
      };
      agentMessages.value = { ...agentMessages.value, [agentId]: current.map((m, i) => (i === sealedAt ? resealed : m)) };
      return;
    }
    agentMessages.value = { ...agentMessages.value, [agentId]: [...current, msg] };

    const { [agentId]: _, ...rest } = agentStreaming.value;
    agentStreaming.value = rest;
  }

  /** Whether any team holds this agent, so a message naming it as its owner has a transcript to reach. */
  function hasAgent(agentId: string): boolean {
    return Object.values(teams.value).some(t => t.agents.some(a => a.agentId === agentId));
  }

  /** A failed model call pi will not re-run. Its streamed text, if it sealed none, ends with it. */
  function handleAgentError(agentId: string, message: LocalizedText): void {
    const { [agentId]: _, ...rest } = agentStreaming.value;
    agentStreaming.value = rest;
    const msg: AgentChatMessage = { id: crypto.randomUUID(), role: 'error', content: '', error: message, timestamp: Date.now() };
    agentMessages.value = { ...agentMessages.value, [agentId]: [...(agentMessages.value[agentId] ?? []), msg] };
  }

  /** A failed call pi re-runs: what it sealed under `messageId` and what it streamed go, as a reload omits them. */
  function retractAgentMessage(agentId: string, messageId: string): void {
    const { [agentId]: _, ...rest } = agentStreaming.value;
    agentStreaming.value = rest;
    const current = agentMessages.value[agentId];
    if (!current?.some(m => m.id === messageId)) return;
    agentMessages.value = { ...agentMessages.value, [agentId]: current.filter(m => m.id !== messageId) };
  }

  /** The retry wait of a running agent; null ends it. */
  function setAgentRetry(agentId: string, retry: { attempt: number; maxAttempts: number } | null): void {
    if (retry) {
      agentRetry.value = { ...agentRetry.value, [agentId]: retry };
      return;
    }
    if (!(agentId in agentRetry.value)) return;
    const { [agentId]: _, ...rest } = agentRetry.value;
    agentRetry.value = rest;
  }

  /** What a stopped agent's run still waits for, as core published it; null ends it. */
  function setAgentWindDown(agentId: string, windDown: AgentWindDown | null): void {
    if (windDown) {
      agentWindDown.value = { ...agentWindDown.value, [agentId]: windDown };
      return;
    }
    if (!(agentId in agentWindDown.value)) return;
    const { [agentId]: _, ...rest } = agentWindDown.value;
    agentWindDown.value = rest;
  }

  function handleAgentUserMessage(agentId: string, content: string, timestamp: number, images?: ImageBlock[]): void {
    const imageBlocks = images?.filter(isImageBlock) ?? [];
    const msg: AgentChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content,
      ...(imageBlocks.length ? { images: imageBlocks } : {}),
      timestamp,
    };
    const current = agentMessages.value[agentId] ?? [];
    agentMessages.value = { ...agentMessages.value, [agentId]: [...current, msg] };
  }

  function handleAgentToolResult(agentId: string, toolUseId: string, result: string, isError?: boolean, metadata?: Record<string, unknown>, imageCount?: number): void {
    const msgs = agentMessages.value[agentId];
    if (!msgs) return;
    const updated = [...msgs];
    for (let i = updated.length - 1; i >= 0; i--) {
      const m = updated[i];
      if (!m || m.role !== 'assistant' || !m.toolCalls) continue;
      const toolCalls = m.toolCalls;
      if (!toolCalls.some(t => t.id === toolUseId)) continue;

      const updatedTools: ToolCall[] = toolCalls.map(t => {
        if (t.id !== toolUseId) return t;
        // The live-output keys are dropped, not set to undefined, so a later spread cannot resurrect them.
        const { liveOutput: _clearedOutput, liveOutputTruncated: _clearedTruncated, cancelRequested: _clearedCancel, ...withoutLiveOutput } = t;
        const mergedMetadata = metadata === undefined ? t.metadata : { ...t.metadata, ...metadata };
        const feedback = denialOf(result, isError === true)?.text;
        return {
          ...withoutLiveOutput,
          result,
          ...(isError !== undefined && { isError }),
          ...(imageCount !== undefined && { imageCount }),
          ...(mergedMetadata !== undefined && { metadata: mergedMetadata }),
          ...(feedback !== undefined && { feedback }),
          status: resultStatus(result, isError === true, mergedMetadata),
        };
      });
      updated[i] = { ...m, toolCalls: updatedTools };
      break;
    }
    agentMessages.value = { ...agentMessages.value, [agentId]: updated };
  }

  function handleAgentToolMetadata(agentId: string, toolUseId: string, metadata: Record<string, unknown>): void {
    const msgs = agentMessages.value[agentId];
    if (!msgs) return;
    const updated = [...msgs];
    for (let i = updated.length - 1; i >= 0; i--) {
      const m = updated[i];
      if (!m || m.role !== 'assistant' || !m.toolCalls?.some(t => t.id === toolUseId)) continue;
      updated[i] = { ...m, toolCalls: m.toolCalls.map(t => (t.id === toolUseId ? { ...t, metadata: { ...t.metadata, ...metadata } } : t)) };
      agentMessages.value = { ...agentMessages.value, [agentId]: updated };
      return;
    }
  }

  function handleAgentToolProgress(agentId: string, toolUseId: string, output: string, truncated?: boolean): void {
    const msgs = agentMessages.value[agentId];
    if (!msgs) return;
    const updated = [...msgs];
    for (let i = updated.length - 1; i >= 0; i--) {
      const m = updated[i];
      if (!m || m.role !== 'assistant' || !m.toolCalls) continue;
      const toolCalls = m.toolCalls;
      const target = toolCalls.find(t => t.id === toolUseId);
      if (!target) continue;
      // The result path drops the live keys so a later spread cannot resurrect them, and a progress
      // frame that outlived the result would put them straight back.
      if (TERMINAL_TOOL_STATUSES.has(target.status)) return;

      // An empty output string is a real frame: LiveOutputPane shows the waiting state for it.
      const updatedTools: ToolCall[] = toolCalls.map(t => {
        if (t.id !== toolUseId) return t;
        // An absent truncated flag drops the key rather than setting undefined, so a stale true cannot survive.
        const { liveOutputTruncated: _clearedTruncated, ...rest } = t;
        return { ...rest, liveOutput: output, ...(truncated !== undefined && { liveOutputTruncated: truncated }) };
      });
      updated[i] = { ...m, toolCalls: updatedTools };
      break;
    }
    agentMessages.value = { ...agentMessages.value, [agentId]: updated };
  }

  /** Searches every agent because the cancel click carries only the tool id, not the agent it belongs to. */
  function replaceAgentTool(toolUseId: string, replace: (tool: ToolCall) => ToolCall): boolean {
    for (const [agentId, msgs] of Object.entries(agentMessages.value)) {
      const updated = [...msgs];
      for (let i = updated.length - 1; i >= 0; i--) {
        const m = updated[i];
        if (!m || m.role !== 'assistant' || !m.toolCalls) continue;
        const toolCalls = m.toolCalls;
        if (!toolCalls.some(t => t.id === toolUseId)) continue;

        const updatedTools: ToolCall[] = toolCalls.map(t => (t.id === toolUseId ? replace(t) : t));
        updated[i] = { ...m, toolCalls: updatedTools };
        agentMessages.value = { ...agentMessages.value, [agentId]: updated };
        return true;
      }
    }
    return false;
  }

  function markAgentToolCancelRequested(toolUseId: string): boolean {
    return replaceAgentTool(toolUseId, t => ({ ...t, cancelRequested: true }));
  }

  function clearAgentToolCancelRequested(toolUseId: string): boolean {
    return replaceAgentTool(toolUseId, t => {
      // The key is dropped rather than set to undefined, which exactOptionalPropertyTypes rejects.
      const { cancelRequested: _clearedCancel, ...withoutCancel } = t;
      return withoutCancel;
    });
  }

  /** `streaming`: the open message of a running member so far, read with `history`, which the deltas after it extend. */
  function handleAgentDataLoaded(agentId: string, history: TeamAgentHistoryMessage[], streaming?: { text: string; thinking: string; isThinkingPhase: boolean }): void {
    const results = new Map<string, PersistedToolResult>();
    for (const message of history) {
      if (message.role !== 'toolResult') continue;
      for (const block of message.content) {
        if (block.type === 'tool_result') results.set(block.tool_use_id, block);
      }
    }

    const messages: AgentChatMessage[] = [];
    // A result renders on the card of the call it names, and any other role is not one this card shows.
    for (const { id, role, content: turn, error } of history) {
      if (role === 'assistant') {
        const textContent = turn.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('');
        const thinkingContent = turn.filter(b => b.type === 'thinking').map(b => (b as { thinking: string }).thinking).join('\n\n');
        const toolCalls: ToolCall[] = turn
          .filter((b): b is PersistedToolUse => b.type === 'tool_use')
          .map(t => {
            const result = results.get(t.id);
            const feedback = result ? denialOf(result.content, result.is_error === true)?.text : undefined;
            return {
              id: t.id,
              name: t.name,
              input: typeof t.input === 'object' && t.input !== null ? t.input as Record<string, unknown> : {},
              status: restoredToolStatus(t, result),
              ...(t.abandoned && { abandonReason: t.abandoned }),
              ...(result ? { result: result.content, isError: result.is_error === true } : {}),
              ...(feedback !== undefined ? { feedback } : {}),
              ...(result?.imageCount !== undefined ? { imageCount: result.imageCount } : {}),
              ...(result?.metadata ? { metadata: result.metadata } : {}),
            };
          });
        messages.push({
          id,
          role: 'assistant',
          content: textContent,
          ...(thinkingContent ? { thinking: thinkingContent } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          // the live copy of a message carries no `live` mark, and the merge matches the two by their blocks
          contentBlocks: turn.map((block) => {
            if (block.type !== 'tool_use' || !block.live) return block;
            const { live: _live, ...rest } = block;
            return rest;
          }),
          timestamp: Date.now(),
        });
      } else if (role === 'error') {
        // No contentBlocks, the same shape `handleAgentError` builds, so the merge key matches the live copy.
        // A transcript written before errors carried LocalizedText holds the text alone, as written.
        const text = turn.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('');
        messages.push(error ? { id, role: 'error', content: '', error, timestamp: Date.now() } : { id, role: 'error', content: text, timestamp: Date.now() });
      } else if (role === 'user') {
        // No contentBlocks, the same shape `handleAgentUserMessage` builds, so the merge key matches the live copy.
        const userText = turn.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('');
        const images = turn.filter(isImageBlock);
        if (userText || images.length) {
          messages.push({ id, role: 'user', content: userText, ...(images.length ? { images } : {}), timestamp: Date.now() });
        }
      }
    }
    agentMessages.value = { ...agentMessages.value, [agentId]: mergeAgentHistory(messages, agentMessages.value[agentId] ?? []) };
    if (streaming) agentStreaming.value = { ...agentStreaming.value, [agentId]: { ...streaming, messageId: null } };
    agentHistoryLoaded.value = new Set(agentHistoryLoaded.value).add(agentId);
  }

  function isAgentHistoryLoaded(agentId: string): boolean {
    return agentHistoryLoaded.value.has(agentId);
  }

  function getTeamForToolUseId(toolUseId: string): TeamState | undefined {
    return Object.values(teams.value).find(t => t.toolUseId === toolUseId);
  }

  // Keyed by the team_id the call names; an errored or failed call resumed nothing.
  function getTeamForResumeCall(toolCall: Pick<ToolCall, 'input' | 'status' | 'isError'>): TeamState | undefined {
    if (toolCall.isError || toolCall.status === 'failed') return undefined;
    const teamId = toolCall.input['team_id'];
    return typeof teamId === 'string' ? ownEntry(teams.value, teamId) : undefined;
  }

  function failPendingTeamByToolUseId(toolUseId: string): void {
    const entry = Object.entries(teams.value).find(
      ([k, t]) => k.startsWith('pending-') && t.toolUseId === toolUseId
    );
    if (!entry) return;
    const [key, team] = entry;
    const endTime = Date.now();
    teams.value = {
      ...teams.value,
      [key]: { ...team, status: 'failed', phase: 'complete' as const, endTime, runs: updateLiveRun(team.runs, r => ({ ...r, status: 'failed', endTime })) },
    };
  }

  function $reset(): void {
    teams.value = {};
    isOverlayOpen.value = false;
    selectedTeamId.value = null;
    activeTab.value = 'agents';
    agentMessages.value = {};
    agentStreaming.value = {};
    agentRetry.value = {};
    agentWindDown.value = {};
    agentHistoryLoaded.value = new Set();
    selectedAgentId.value = null;
    isAgentOverlayOpen.value = false;
    cancelRequested.value = new Set();
    agentCancelRequested.value = new Map();
  }

  return {
    teams,
    isOverlayOpen,
    selectedTeamId,
    activeTab,
    selectedTeam,
    activeTeams,
    activeTeamCount,
    selectedTeamAgents,
    selectedTeamMessages,
    selectedTeamScratchpad,
    hasResult,
    agentMessages,
    agentStreaming,
    agentRetry,
    agentWindDown,
    selectedAgentId,
    isAgentOverlayOpen,
    selectedAgent,
    currentAgentMessages,
    currentAgentStreaming,
    openOverlay,
    closeOverlay,
    setActiveTab,
    registerTeamFromTool,
    applyTeamHookInput,
    handleTeamStarted,
    markCancelRequested,
    isCancelPending,
    clearCancelRequest,
    markAgentCancelRequested,
    isAgentCancelPending,
    failPendingTeamByToolUseId,
    handleTeamPhaseUpdate,
    handleAgentStatusUpdate,
    handleAgentUsageUpdate,
    handleAgentToolCall,
    handleTeamMessage,
    handleScratchpadUpdate,
    handleTeamCompleted,
    restoreTeamFromHistory,
    openAgentOverlay,
    closeAgentOverlay,
    handleAgentStreamDelta,
    handleAgentAssistant,
    handleAgentUserMessage,
    hasAgent,
    handleAgentError,
    retractAgentMessage,
    setAgentRetry,
    setAgentWindDown,
    handleAgentToolResult,
    handleAgentToolMetadata,
    handleAgentToolProgress,
    markAgentToolCancelRequested,
    clearAgentToolCancelRequested,
    handleAgentDataLoaded,
    isAgentHistoryLoaded,
    getTeamForToolUseId,
    getTeamForResumeCall,
    $reset,
  };
});
