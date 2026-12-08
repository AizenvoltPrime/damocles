import { ref, computed } from 'vue';
import { defineStore } from 'pinia';
import type { ChatMessage, ToolAbandonReason, ToolCall } from '@shared/types/session';
import { isAgentStopReason, type AgentStopReason, type SubagentState, type SubagentResult } from '@shared/types/subagents';
import type { AgentUsageTotals } from '@shared/usage-accounting';
import type { EffortBadgeLevel } from '@shared/effort-badge';
import type { HistoryAgentMessage, HistoryToolCall, ContentBlock, ImageBlock, ToolUseBlock, TextBlock, ThinkingBlock } from '@shared/types/content';
import { replacesToolStatus, resolveCancelledStatus, TERMINAL_TOOL_STATUSES } from './tool-cancelled-status';
import { extractDenialFeedback, refusedStatus } from '@/composables/message-handler/utils';
import { windDownText } from '@/utils/windDownText';
import { ranInput } from '@/utils/hook-input';
import type { AgentWindDown } from '@shared/types/wind-down';
import type { LocalizedText } from '@shared/localized-text';

export interface StreamingSubagentMessage {
  sdkMessageId: string;
  content: string;
  thinking?: string;
  thinkingDuration?: number;
  isThinkingPhase: boolean;
}

type ToolStatus = { status: ToolCall['status']; result?: string; errorMessage?: string; imageCount?: number; abandonReason?: ToolAbandonReason };

/** The card heading: a resume card names the agent it continues until the agent's own details arrive. */
export function subagentHeading(
  subagent: SubagentState,
  t: (key: string, params: Record<string, unknown>) => string,
): { title: string; resumed: boolean } {
  if (subagent.resume && !subagent.resume.loaded) {
    return { title: t('subagentDisplay.resuming', { id: subagent.resume.agentId.slice(0, 8) }), resumed: false };
  }
  return { title: subagent.description, resumed: subagent.resume !== undefined };
}

/** A running card's status line: a stopped run's wind-down, the wait for a free slot, the retry pi waits out before re-sending a failed call, else the progress summary. */
export function subagentStatusLine(
  subagent: SubagentState,
  t: (key: string, params: Record<string, unknown>) => string,
): string | undefined {
  if (subagent.windDown) return windDownText(subagent.windDown, t);
  if (subagent.queued) return t('subagentDisplay.queued', {});
  if (subagent.retry) return t('status.retrying', { attempt: subagent.retry.attempt, max: subagent.retry.maxAttempts });
  return subagent.progressSummary || undefined;
}

/** The agent's tool count: the recorded one once it ended, else the transcript's calls that ran (an abandoned call never did). */
export function subagentToolCount(subagent: Pick<SubagentState, 'result' | 'toolCalls' | 'messages'>): number {
  const recorded = subagent.result?.totalToolUseCount;
  if (recorded !== undefined) return recorded;
  const calls = [...subagent.toolCalls, ...subagent.messages.flatMap((message) => message.toolCalls ?? [])];
  return calls.filter((call) => call.status !== 'abandoned').length;
}

export type EndedSubagentStatus = Exclude<SubagentState['status'], 'running'>;

/** The card status for an agent's terminal status; the live completion and the reload both read it. */
export function endedSubagentStatus(agentStatus: string): EndedSubagentStatus {
  if (agentStatus === 'error') return 'failed';
  return agentStatus === 'stopped' || agentStatus === 'interrupted' ? 'cancelled' : 'completed';
}

function restoredSubagentStatus(tool: HistoryToolCall): SubagentState['status'] {
  // A joining view's replay of a run that has not ended; the live messages after it end the card.
  if (tool.live === true) return 'running';
  // A refused call ran no agent, and a refused resume writes no invocation entry to carry a status.
  if (tool.isError) return 'failed';
  // Transcripts that predate the persisted status offer only the presence of a result.
  if (!tool.agentStatus) return tool.result ? 'completed' : 'cancelled';
  return endedSubagentStatus(tool.agentStatus);
}

function extractLastTextFromMessages(agentMessages?: HistoryAgentMessage[]): string {
  if (!agentMessages || agentMessages.length === 0) return '';
  for (const msg of [...agentMessages].reverse()) {
    if (msg.role === 'error') continue;
    const texts = msg.contentBlocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && 'text' in b)
      .map(b => b.text);
    if (texts.length > 0) return texts.join('\n');
  }
  return '';
}

function buildChatMessagesFromHistory(
  agentMessages: HistoryAgentMessage[],
  idPrefix: string,
  startTime: number,
  existingToolStatuses?: Map<string, ToolStatus>
): ChatMessage[] {
  return agentMessages.map((msg, idx): ChatMessage => {
    const id = `${idPrefix}-msg-${idx}`;
    if (msg.role === 'error') {
      // A transcript written before errors carried LocalizedText holds the text alone, as written.
      if (msg.error) return { id, role: 'error', content: '', error: msg.error, timestamp: startTime + idx };
      return { id, role: 'error', content: msg.contentBlocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''), timestamp: startTime + idx };
    }
    const contentBlocks: ContentBlock[] = [];
    const toolCalls: ToolCall[] = [];

    for (const block of msg.contentBlocks) {
      if (block.type === 'thinking') {
        contentBlocks.push({ type: 'thinking', thinking: block.thinking } as ThinkingBlock);
      } else if (block.type === 'text') {
        contentBlocks.push({ type: 'text', text: block.text } as TextBlock);
      } else if (block.type === 'image') {
        contentBlocks.push(block);
      } else if (block.type === 'tool_use') {
        contentBlocks.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input } as ToolUseBlock);
        const existing = existingToolStatuses?.get(block.id);
        const result = existing?.result ?? block.result;
        const imageCount = existing?.result !== undefined ? existing.imageCount : block.imageCount;
        const errorMessage = existing?.errorMessage ?? (block.isError ? block.result : undefined);
        const denial = block.isError && block.result !== undefined ? extractDenialFeedback(block.result) : undefined;
        // A block with no recorded result never reached an outcome, unless a joining view's replay marks it `live`:
        // the run still owns it, and the live messages after the replay set it.
        const recorded: ToolCall['status'] = block.live
          ? 'pending'
          : block.abandoned
            ? 'abandoned'
            : block.isError
              ? denial !== undefined ? refusedStatus(denial) : 'failed'
              : block.result === undefined ? 'unrecorded' : 'completed';
        const feedback = denial?.text;
        const tracked = existing?.status;
        const status = resolveCancelledStatus(
          tracked !== undefined && TERMINAL_TOOL_STATUSES.has(tracked) ? tracked : recorded,
          block.metadata,
        );
        const abandonReason = status === 'abandoned' ? existing?.abandonReason ?? block.abandoned : undefined;
        toolCalls.push({
          id: block.id,
          name: block.name,
          input: block.input,
          status,
          ...(abandonReason !== undefined && { abandonReason }),
          ...(result !== undefined && { result }),
          ...(errorMessage !== undefined && { errorMessage }),
          ...(imageCount !== undefined && { imageCount }),
          ...(block.metadata !== undefined && { metadata: block.metadata }),
          ...(block.durationMs !== undefined && { durationMs: block.durationMs }),
          ...(feedback !== undefined && { feedback }),
        });
      }
    }

    return {
      id,
      role: msg.role,
      content: '',
      contentBlocks,
      ...(toolCalls.length > 0 && { toolCalls }),
      timestamp: startTime + idx,
    };
  });
}

/**
 * A subagent's transcript leads with its own prompt as a user message (the mapper keeps it because it
 * also feeds the on-disk transcript). The overlay already surfaces the prompt in its "View prompt"
 * collapsible, so drop the duplicated leading user message here. Drop by role, not text-equality —
 * robust to any IDE-context prefix the mapper merges into the leading user text.
 */
/** A card without its live sub-states (retry wait, wind-down, queue wait), which no ended or restarted run keeps. */
function withoutLiveState(subagent: SubagentState): SubagentState {
  const { retry: _retry, windDown: _windDown, queued: _queued, ...rest } = subagent;
  return rest;
}

function stripLeadingUserMessage(messages: ChatMessage[]): ChatMessage[] {
  return messages[0]?.role === 'user' ? messages.slice(1) : messages;
}

export const useSubagentStore = defineStore('subagent', () => {
  const subagents = ref<Record<string, SubagentState>>({});
  const expandedSubagentId = ref<string | null>(null);
  const streamingMessages = ref<Record<string, StreamingSubagentMessage>>({});
  // Agents the user asked to stop, by the record id the stop names, which is also a background task's
  // `taskId`. A card or task reads as stopping only while it still runs, so its own end clears it.
  const stopRequested = ref<ReadonlySet<string>>(new Set());

  const expandedSubagent = computed((): SubagentState | undefined => {
    if (!expandedSubagentId.value) return undefined;
    return subagents.value[expandedSubagentId.value];
  });

  function registerAgentTool(
    toolId: string,
    input: { description?: string; prompt?: string; subagent_type?: string; run_in_background?: boolean; resume?: string; message?: string }
  ): void {
    if (toolId in subagents.value) return;

    const resumedFrom = typeof input.resume === 'string' ? input.resume : undefined;
    const known = resumedFrom !== undefined ? cardWithDetails(resumedFrom) : undefined;
    const agentType = input.subagent_type || known?.agentType;
    const description = input.description || known?.description || agentType || '';

    subagents.value = {
      ...subagents.value,
      [toolId]: {
        id: toolId,
        ...(agentType !== undefined ? { agentType } : {}),
        description,
        prompt: (resumedFrom !== undefined ? input.message : input.prompt) || '',
        status: 'running',
        startTime: Date.now(),
        messages: [],
        toolCalls: [],
        messagesSealed: false,
        isBackground: input.run_in_background === true,
        ...(resumedFrom !== undefined ? { resume: { agentId: resumedFrom, loaded: known !== undefined } } : {}),
      },
    };
  }

  /** A PreToolUse hook rewrote the Agent call the card registered from: it shows the type, description and prompt the agent gets. */
  function applyAgentHookInput(toolId: string, input: Record<string, unknown>): void {
    const subagent = subagents.value[toolId];
    if (!subagent) return;
    const text = (key: string): string | undefined => {
      const value = input[key];
      return typeof value === 'string' && value !== '' ? value : undefined;
    };
    const agentType = text('subagent_type');
    const description = text('description');
    subagents.value = {
      ...subagents.value,
      [toolId]: {
        ...subagent,
        ...(agentType !== undefined && { agentType }),
        ...(description !== undefined && { description }),
        prompt: text(subagent.resume ? 'message' : 'prompt') ?? '',
      },
    };
  }

  /** A card already showing this agent's own type and description: its spawn card or a loaded resume card. */
  function cardWithDetails(sdkAgentId: string): SubagentState | undefined {
    return Object.values(subagents.value).find(
      s => s.sdkAgentId === sdkAgentId && s.agentType !== undefined && (!s.resume || s.resume.loaded),
    );
  }

  function startSubagent(
    sdkAgentId: string,
    agentType: string,
    toolUseId?: string,
    isBackground?: boolean,
    details?: { description?: string; resumedFrom?: string },
  ): void {
    // A resume reuses the agent's id, so a stop requested of its earlier run must not mark this one.
    clearStopRequest(sdkAgentId);
    if (!toolUseId) return;

    const subagent = subagents.value[toolUseId];
    if (!subagent) return;
    // A resume call's arguments name only the agent, so its type and description arrive here.
    const resumed = details?.resumedFrom !== undefined
      ? {
          agentType,
          description: details.description || subagent.description || agentType,
          resume: { agentId: details.resumedFrom, loaded: true },
        }
      : {};
    // The card's `isBackground` was first derived from the Agent call's params; the extension now sends
    // the resolved flag (which folds in the template's `run_in_background` default), so correct it here.
    subagents.value = {
      ...subagents.value,
      [toolUseId]: {
        ...subagent,
        ...resumed,
        sdkAgentId: subagent.sdkAgentId ?? sdkAgentId,
        ...(isBackground !== undefined ? { isBackground } : {}),
      },
    };
  }

  function stopSubagent(toolUseId: string | undefined, sdkAgentId: string, lastAssistantMessage?: string): void {
    if (!lastAssistantMessage) return;

    const key = toolUseId && subagents.value[toolUseId] ? toolUseId : null;

    const fallbackKey = key ? null : Object.keys(subagents.value).find(
      k => subagents.value[k]?.sdkAgentId === sdkAgentId
    );

    const targetKey = key || fallbackKey;
    if (!targetKey) return;

    const subagent = subagents.value[targetKey];
    if (!subagent) return;
    subagents.value = {
      ...subagents.value,
      [targetKey]: { ...subagent, lastAssistantMessage },
    };
  }

  function markStopRequested(agentId: string): void {
    stopRequested.value = new Set(stopRequested.value).add(agentId);
  }

  function isStopRequested(agentId: string): boolean {
    return stopRequested.value.has(agentId);
  }

  /** The agent began a new run, or the extension stopped nothing because the agent had already finished. */
  function clearStopRequest(agentId: string): void {
    if (!stopRequested.value.has(agentId)) return;
    const kept = new Set(stopRequested.value);
    kept.delete(agentId);
    stopRequested.value = kept;
  }

  function resetToRunning(toolId: string, description?: string, isBackground?: boolean): void {
    const subagent = subagents.value[toolId];
    if (!subagent) return;
    // The stale end time is dropped, not set to undefined, so a later spread cannot resurrect it.
    const { endTime: _clearedEndTime, stopReason: _clearedStopReason, ...withoutEndTime } = withoutLiveState(subagent);
    subagents.value = {
      ...subagents.value,
      [toolId]: {
        ...withoutEndTime,
        status: 'running',
        isBackground: !!isBackground,
        ...(description ? { description } : {}),
      },
    };
  }

  function endSubagent(agentToolId: string, status: EndedSubagentStatus, stopReason?: AgentStopReason): void {
    const subagent = subagents.value[agentToolId];
    if (subagent && subagent.status === 'running') {
      subagents.value = {
        ...subagents.value,
        [agentToolId]: {
          ...withoutLiveState(subagent),
          status,
          ...(status === 'cancelled' && stopReason !== undefined ? { stopReason } : {}),
          endTime: Date.now(),
        },
      };
    }
  }

  function completeSubagent(agentToolId: string): void {
    endSubagent(agentToolId, 'completed');
  }

  function failSubagent(agentToolId: string): void {
    endSubagent(agentToolId, 'failed');
  }

  function cancelRunningSubagents(): void {
    const entries = Object.entries(subagents.value);
    if (entries.length === 0) return;

    const now = Date.now();
    const updated: Record<string, SubagentState> = {};
    let hasChanges = false;

    for (const [id, subagent] of entries) {
      if (subagent.status === 'running') {
        updated[id] = { ...withoutLiveState(subagent), status: 'cancelled', endTime: now };
        hasChanges = true;
      } else {
        updated[id] = subagent;
      }
    }

    if (hasChanges) {
      subagents.value = updated;
      streamingMessages.value = {};
    }
  }

  function setSubagentResult(agentToolId: string, result: SubagentResult): void {
    const subagent = subagents.value[agentToolId];
    if (subagent) {
      subagents.value = {
        ...subagents.value,
        [agentToolId]: {
          ...(subagent.status === 'running' ? { ...withoutLiveState(subagent), status: 'completed' as const, endTime: Date.now() } : subagent),
          result,
          ...(result.sdkAgentId ? { sdkAgentId: result.sdkAgentId } : {}),
        },
      };
    }
  }

  function addMessageToSubagent(parentToolUseId: string, message: ChatMessage): void {
    const subagent = subagents.value[parentToolUseId];
    if (subagent) {
      if (subagent.messagesSealed) return;
      const { [parentToolUseId]: _, ...restStreaming } = streamingMessages.value;
      streamingMessages.value = restStreaming;

      const finalizedToolIds = new Set(
        (message.contentBlocks || [])
          .filter((b): b is ToolUseBlock => b.type === 'tool_use')
          .map(b => b.id)
      );
      const remainingToolCalls = finalizedToolIds.size > 0
        ? subagent.toolCalls.filter(t => !finalizedToolIds.has(t.id))
        : subagent.toolCalls;

      subagents.value = {
        ...subagents.value,
        [parentToolUseId]: {
          ...subagent,
          messages: [...subagent.messages, message],
          toolCalls: remainingToolCalls,
        },
      };
    }
  }

  /** A failed model call pi will not re-run. Its streamed text, if it sealed none, ends with it. */
  function addSubagentError(toolUseId: string, message: LocalizedText): void {
    const subagent = subagents.value[toolUseId];
    if (!subagent || subagent.messagesSealed) return;
    const { [toolUseId]: _, ...restStreaming } = streamingMessages.value;
    streamingMessages.value = restStreaming;
    const error: ChatMessage = { id: `${toolUseId}-error-${Date.now()}-${Math.random().toString(36).slice(2)}`, role: 'error', content: '', error: message, timestamp: Date.now() };
    subagents.value = { ...subagents.value, [toolUseId]: { ...subagent, messages: [...subagent.messages, error] } };
  }

  /** A failed call pi re-runs: what it streamed and sealed under `sdkMessageId` goes, as a reload omits it. */
  function retractSubagentMessage(toolUseId: string, sdkMessageId: string): void {
    const subagent = subagents.value[toolUseId];
    if (!subagent || subagent.messagesSealed) return;
    if (streamingMessages.value[toolUseId]?.sdkMessageId === sdkMessageId) {
      const { [toolUseId]: _, ...restStreaming } = streamingMessages.value;
      streamingMessages.value = restStreaming;
    }
    const messages = subagent.messages.filter((m) => m.sdkMessageId !== sdkMessageId);
    if (messages.length === subagent.messages.length) return;
    subagents.value = { ...subagents.value, [toolUseId]: { ...subagent, messages } };
  }

  /** What a running card's stopped run still waits for, as core published it; null ends it. */
  function setSubagentWindDown(toolUseId: string, windDown: AgentWindDown | null): void {
    const subagent = subagents.value[toolUseId];
    if (!subagent) return;
    const { windDown: _clearedWindDown, ...withoutWindDown } = subagent;
    const next = windDown && subagent.status === 'running' ? { ...withoutWindDown, windDown } : withoutWindDown;
    subagents.value = { ...subagents.value, [toolUseId]: next };
  }

  /** The retry wait of a running card; null ends it. */
  function setSubagentRetry(toolUseId: string, retry: { attempt: number; maxAttempts: number } | null): void {
    const subagent = subagents.value[toolUseId];
    if (!subagent) return;
    const { retry: _clearedRetry, ...withoutRetry } = subagent;
    const next = retry && subagent.status === 'running' ? { ...withoutRetry, retry } : withoutRetry;
    subagents.value = { ...subagents.value, [toolUseId]: next };
  }

  /** A running card's wait for a free slot. Its timer counts the run, so it restarts when the wait ends. */
  function setSubagentQueued(toolUseId: string, queued: boolean): void {
    const subagent = subagents.value[toolUseId];
    if (!subagent || subagent.status !== 'running') return;
    if (queued) {
      subagents.value = { ...subagents.value, [toolUseId]: { ...subagent, queued: true } };
      return;
    }
    if (!subagent.queued) return;
    const { queued: _clearedQueued, ...started } = subagent;
    subagents.value = { ...subagents.value, [toolUseId]: { ...started, startTime: Date.now() } };
  }

  function addUserMessageToSubagent(toolUseId: string, message: string, images?: ImageBlock[]): void {
    const subagent = subagents.value[toolUseId];
    if (!subagent || subagent.messagesSealed) return;

    const userMessage: ChatMessage = {
      // Random suffix so two steers to the same subagent within one millisecond can't collide as v-for keys.
      id: `${toolUseId}-steer-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      role: 'user',
      content: message,
      ...(images?.length ? { contentBlocks: images } : {}),
      timestamp: Date.now(),
    };

    subagents.value = {
      ...subagents.value,
      [toolUseId]: {
        ...subagent,
        messages: [...subagent.messages, userMessage],
      },
    };
  }

  function updateSubagentStreaming(
    parentToolUseId: string,
    sdkMessageId: string,
    updates: {
      content?: string;
      thinking?: string;
      thinkingDuration?: number;
      isThinkingPhase?: boolean;
    }
  ): void {
    const target = subagents.value[parentToolUseId];
    if (!target || target.messagesSealed) return;

    const existing = streamingMessages.value[parentToolUseId];
    if (!existing || existing.sdkMessageId !== sdkMessageId) {
      streamingMessages.value = {
        ...streamingMessages.value,
        [parentToolUseId]: {
          sdkMessageId,
          content: updates.content ?? '',
          ...(updates.thinking !== undefined && { thinking: updates.thinking }),
          ...(updates.thinkingDuration !== undefined && { thinkingDuration: updates.thinkingDuration }),
          isThinkingPhase: updates.isThinkingPhase ?? true,
        },
      };
    } else {
      streamingMessages.value = {
        ...streamingMessages.value,
        [parentToolUseId]: {
          ...existing,
          ...(updates.content !== undefined && { content: updates.content }),
          ...(updates.thinking !== undefined && { thinking: updates.thinking }),
          ...(updates.thinkingDuration !== undefined && { thinkingDuration: updates.thinkingDuration }),
          ...(updates.isThinkingPhase !== undefined && { isThinkingPhase: updates.isThinkingPhase }),
        },
      };
    }
  }

  function getSubagentStreaming(parentToolUseId: string): StreamingSubagentMessage | undefined {
    return streamingMessages.value[parentToolUseId];
  }

  function addToolCallToSubagent(parentToolUseId: string, tool: ToolCall): void {
    const subagent = subagents.value[parentToolUseId];
    if (!subagent) return;
    if (subagent.messagesSealed) return;

    const existsInToolCalls = subagent.toolCalls.some(t => t.id === tool.id);
    if (existsInToolCalls) return;

    const existsInMessages = subagent.messages.some(msg => msg.toolCalls?.some(t => t.id === tool.id));
    if (existsInMessages) return;

    subagents.value = {
      ...subagents.value,
      [parentToolUseId]: {
        ...subagent,
        toolCalls: [...subagent.toolCalls, tool],
      },
    };
  }

  function updateSubagentToolStatus(
    toolUseId: string,
    status: ToolCall['status'],
    result?: string,
    errorMessage?: string,
    durationMs?: number,
    imageCount?: number,
    abandonReason?: ToolAbandonReason,
    feedback?: string
  ): boolean {
    // Live output is view state for a running call, so the keys are dropped rather than set to
    // undefined, which exactOptionalPropertyTypes rejects.
    const applyStatus = (tool: ToolCall): ToolCall => {
      const resolved = resolveCancelledStatus(status, tool.metadata);
      const { liveOutput: _clearedOutput, liveOutputTruncated: _clearedTruncated, cancelRequested: _clearedCancel, ...withoutLiveOutput } = tool;
      const base = TERMINAL_TOOL_STATUSES.has(resolved) ? withoutLiveOutput : tool;
      return {
        ...base,
        status: resolved,
        ...(result !== undefined && { result }),
        ...(errorMessage !== undefined && { errorMessage }),
        ...(durationMs !== undefined && { durationMs }),
        ...(imageCount !== undefined && { imageCount }),
        ...(abandonReason !== undefined && { abandonReason }),
        ...(feedback !== undefined && { feedback }),
      };
    };

    for (const [subagentId, subagent] of Object.entries(subagents.value)) {
      const toolIndex = subagent.toolCalls.findIndex(t => t.id === toolUseId);
      const directTool = toolIndex === -1 ? undefined : subagent.toolCalls[toolIndex];
      if (directTool) {
        if (!replacesToolStatus(directTool.status, status)) return true;

        const updatedToolCalls = [...subagent.toolCalls];
        updatedToolCalls[toolIndex] = applyStatus(directTool);
        subagents.value = {
          ...subagents.value,
          [subagentId]: {
            ...subagent,
            toolCalls: updatedToolCalls,
          },
        };
        return true;
      }

      for (const [msgIdx, msg] of subagent.messages.entries()) {
        if (!msg.toolCalls) continue;
        const msgToolIndex = msg.toolCalls.findIndex(t => t.id === toolUseId);
        const nestedTool = msgToolIndex === -1 ? undefined : msg.toolCalls[msgToolIndex];
        if (!nestedTool) continue;

        if (!replacesToolStatus(nestedTool.status, status)) return true;

        const updatedMsgToolCalls = [...msg.toolCalls];
        updatedMsgToolCalls[msgToolIndex] = applyStatus(nestedTool);
        const updatedMessages = [...subagent.messages];
        updatedMessages[msgIdx] = { ...msg, toolCalls: updatedMsgToolCalls };
        subagents.value = {
          ...subagents.value,
          [subagentId]: {
            ...subagent,
            messages: updatedMessages,
          },
        };
        return true;
      }
    }
    return false;
  }

  /** Replaces the first tool call matching `toolUseId`, in an agent's live list or in one of its
   *  messages, with whatever `replace` returns. Returning a rebuilt call is how a key gets dropped. */
  function replaceSubagentTool(toolUseId: string, replace: (tool: ToolCall) => ToolCall): boolean {
    for (const [subagentId, subagent] of Object.entries(subagents.value)) {
      const toolIndex = subagent.toolCalls.findIndex(t => t.id === toolUseId);
      const directTool = toolIndex === -1 ? undefined : subagent.toolCalls[toolIndex];
      if (directTool) {
        const updatedToolCalls = [...subagent.toolCalls];
        updatedToolCalls[toolIndex] = replace(directTool);
        subagents.value = {
          ...subagents.value,
          [subagentId]: {
            ...subagent,
            toolCalls: updatedToolCalls,
          },
        };
        return true;
      }

      for (const [msgIdx, msg] of subagent.messages.entries()) {
        if (!msg.toolCalls) continue;
        const msgToolIndex = msg.toolCalls.findIndex(t => t.id === toolUseId);
        const nestedTool = msgToolIndex === -1 ? undefined : msg.toolCalls[msgToolIndex];
        if (!nestedTool) continue;

        const updatedMsgToolCalls = [...msg.toolCalls];
        updatedMsgToolCalls[msgToolIndex] = replace(nestedTool);
        const updatedMessages = [...subagent.messages];
        updatedMessages[msgIdx] = { ...msg, toolCalls: updatedMsgToolCalls };
        subagents.value = {
          ...subagents.value,
          [subagentId]: {
            ...subagent,
            messages: updatedMessages,
          },
        };
        return true;
      }
    }
    return false;
  }

  /** `patch` reads the target because a metadata patch merges onto it. */
  function patchSubagentTool(toolUseId: string, patch: (tool: ToolCall) => Partial<ToolCall>): boolean {
    return replaceSubagentTool(toolUseId, tool => ({ ...tool, ...patch(tool) }));
  }

  function updateSubagentToolMetadata(
    toolUseId: string,
    metadata: Record<string, unknown>
  ): boolean {
    return patchSubagentTool(toolUseId, tool => {
      const merged = { ...tool.metadata, ...metadata };
      return { metadata: merged, status: resolveCancelledStatus(tool.status, merged) };
    });
  }

  function updateSubagentToolLiveOutput(toolUseId: string, output: string, truncated: boolean): boolean {
    return patchSubagentTool(toolUseId, () => ({ liveOutput: output, liveOutputTruncated: truncated }));
  }

  function markSubagentToolCancelRequested(toolUseId: string): boolean {
    return patchSubagentTool(toolUseId, () => ({ cancelRequested: true }));
  }

  function clearSubagentToolCancelRequested(toolUseId: string): boolean {
    return replaceSubagentTool(toolUseId, tool => {
      // The key is dropped rather than set to undefined, which exactOptionalPropertyTypes rejects.
      const { cancelRequested: _clearedCancel, ...withoutCancel } = tool;
      return withoutCancel;
    });
  }

  function getSubagent(id: string): SubagentState | undefined {
    return subagents.value[id];
  }

  function hasSubagent(id: string): boolean {
    return id in subagents.value;
  }

  function getSubagentDescription(id: string): string | undefined {
    return subagents.value[id]?.description;
  }

  function getToolCallWithStatus(parentToolUseId: string, toolId: string): ToolCall | undefined {
    return subagents.value[parentToolUseId]?.toolCalls.find(t => t.id === toolId);
  }

  function buildToolCallsWithStatus(parentToolUseId: string, contentBlocks: ContentBlock[]): ToolCall[] {
    const subagent = subagents.value[parentToolUseId];
    if (!subagent) return [];

    return contentBlocks
      .filter((b): b is ToolUseBlock => b.type === 'tool_use')
      .map((block): ToolCall => {
        const existing = subagent.toolCalls.find(t => t.id === block.id);
        // pi seals the assistant message before it starts the tool, so an untracked block has not run
        // yet and any terminal default here is a green check on a tool that is about to execute.
        return {
          id: block.id,
          name: block.name,
          input: block.input,
          status: resolveCancelledStatus(existing?.status ?? 'pending', existing?.metadata),
          ...(existing?.result !== undefined && { result: existing.result }),
          ...(existing?.errorMessage !== undefined && { errorMessage: existing.errorMessage }),
          ...(existing?.imageCount !== undefined && { imageCount: existing.imageCount }),
          ...(existing?.metadata !== undefined && { metadata: existing.metadata }),
        };
      });
  }

  function expandSubagent(id: string): void {
    expandedSubagentId.value = id;
  }

  function collapseSubagent(): void {
    expandedSubagentId.value = null;
  }

  function restoreSubagentFromHistory(tool: HistoryToolCall): void {
    if (tool.id in subagents.value) return;

    const launch = tool.agentLaunch;
    const input = ranInput(tool);
    const resumedFrom = tool.agentResumedFrom ?? (typeof input.resume === 'string' ? input.resume : undefined);
    const known = launch === undefined && resumedFrom !== undefined ? cardWithDetails(resumedFrom) : undefined;
    const description = launch?.description ?? known?.description ?? ((input.description as string) || '');
    const prompt = resumedFrom !== undefined ? (input.message as string) || '' : (input.prompt as string) || '';
    const subagentType = launch?.agentType ?? known?.agentType ?? ((input.subagent_type as string) || undefined);

    const isBackground = launch?.background ?? Boolean(input.run_in_background);
    const status = restoredSubagentStatus(tool);

    // The transcript's persisted final text is authoritative; a background spawn's tool.result is only the
    // async-launch ack, so prefer agentResultText, then the parsed sync result, then the last message.
    // An errored call's result is the refusal, which the live card never shows as the agent's result.
    let result: SubagentResult | undefined;
    if (!tool.isError && (tool.agentResultText !== undefined || tool.result)) {
      let parsed: { content?: Array<{ type: string; text?: string }>; totalDurationMs?: number; totalTokens?: number; totalToolUseCount?: number; agentId?: string } = {};
      if (tool.result) {
        try {
          parsed = JSON.parse(tool.result);
        } catch {
          console.warn('[useSubagentStore] Failed to parse Task tool result from history');
        }
      }
      let contentText = tool.agentResultText?.trim() ? tool.agentResultText : '';
      if (!contentText) {
        contentText = parsed.content
          ?.filter(item => item.type === 'text' && item.text)
          .map(item => item.text)
          .join('\n') || '';
      }
      if (!contentText) contentText = extractLastTextFromMessages(tool.agentMessages);
      const totalToolUseCount = parsed.totalToolUseCount ?? tool.agentToolCount;
      const resultAgentId = tool.sdkAgentId || parsed.agentId;
      result = {
        content: contentText,
        ...(parsed.totalDurationMs !== undefined && { totalDurationMs: parsed.totalDurationMs }),
        ...(parsed.totalTokens !== undefined && { totalTokens: parsed.totalTokens }),
        ...(totalToolUseCount !== undefined && { totalToolUseCount }),
        ...(resultAgentId !== undefined && { sdkAgentId: resultAgentId }),
      };
    }

    const restoredAgentId = tool.sdkAgentId || result?.sdkAgentId;
    const startTime = tool.agentStartTimestamp ?? Date.now();
    const messages = stripLeadingUserMessage(buildChatMessagesFromHistory(tool.agentMessages || [], tool.id, startTime));

    subagents.value = {
      ...subagents.value,
      [tool.id]: {
        id: tool.id,
        ...(subagentType !== undefined ? { agentType: subagentType } : {}),
        description: description || subagentType || '',
        prompt,
        status,
        ...(status === 'cancelled' && isAgentStopReason(tool.agentStopReason) ? { stopReason: tool.agentStopReason } : {}),
        startTime,
        // A card's clock stops at its end time, so a running one has none.
        ...(status === 'running' ? {} : { endTime: tool.agentEndTimestamp ?? Date.now() }),
        messages,
        toolCalls: [],
        ...(result !== undefined && { result }),
        ...(tool.agentModel !== undefined && { model: tool.agentModel }),
        ...(tool.agentEffort !== undefined && { effort: tool.agentEffort }),
        ...(tool.agentTemplatePath !== undefined && { templatePath: tool.agentTemplatePath }),
        ...(tool.agentUsage !== undefined && { usage: tool.agentUsage }),
        ...(tool.agentDollarBilled !== undefined && { dollarBilled: tool.agentDollarBilled }),
        ...(tool.agentEstimatedCharge === true && { estimatedCharge: true }),
        ...(restoredAgentId !== undefined && { sdkAgentId: restoredAgentId }),
        messagesSealed: false,
        ...(isBackground ? { isBackground: true } : {}),
        ...(resumedFrom !== undefined ? { resume: { agentId: resumedFrom, loaded: launch !== undefined || known !== undefined } } : {}),
      },
    };
  }

  function updateProgressSummary(agentToolId: string, summary: string): void {
    const subagent = subagents.value[agentToolId];
    if (subagent && subagent.status === 'running') {
      subagents.value = {
        ...subagents.value,
        [agentToolId]: {
          ...subagent,
          progressSummary: summary,
        },
      };
    }
  }

  function updateSubagentModel(agentToolId: string, model: string | undefined, effort?: EffortBadgeLevel): void {
    const subagent = subagents.value[agentToolId];
    if (subagent) {
      subagents.value = {
        ...subagents.value,
        [agentToolId]: {
          ...subagent,
          ...(model !== undefined && { model }),
          ...(effort !== undefined && { effort }),
        },
      };
    }
  }

  function updateSubagentTemplate(agentToolId: string, templatePath: string): void {
    const subagent = subagents.value[agentToolId];
    if (subagent) {
      subagents.value = {
        ...subagents.value,
        [agentToolId]: {
          ...subagent,
          templatePath,
        },
      };
    }
  }

  function updateSubagentUsage(agentToolId: string, usage: AgentUsageTotals, dollarBilled?: boolean, estimatedCharge?: boolean): void {
    const subagent = subagents.value[agentToolId];
    if (!subagent) return;
    // the billing flags travel together, so a new dollarBilled replaces the held estimatedCharge
    const { estimatedCharge: heldEstimate, ...rest } = subagent;
    const estimated = dollarBilled === undefined ? heldEstimate === true : estimatedCharge === true;
    subagents.value = {
      ...subagents.value,
      [agentToolId]: { ...rest, usage, ...(dollarBilled !== undefined && { dollarBilled }), ...(estimated && { estimatedCharge: true }) },
    };
  }

  function replaceSubagentMessages(agentToolId: string, agentMessages: HistoryAgentMessage[]): void {
    const subagent = subagents.value[agentToolId];
    if (!subagent) return;

    const existingToolStatuses = new Map<string, ToolStatus>();
    const rememberStatus = (tc: ToolCall): void => {
      existingToolStatuses.set(tc.id, {
        status: tc.status,
        ...(tc.result !== undefined && { result: tc.result }),
        ...(tc.errorMessage !== undefined && { errorMessage: tc.errorMessage }),
        ...(tc.imageCount !== undefined && { imageCount: tc.imageCount }),
        ...(tc.abandonReason !== undefined && { abandonReason: tc.abandonReason }),
      });
    };
    for (const tc of subagent.toolCalls) rememberStatus(tc);
    for (const msg of subagent.messages) {
      for (const tc of msg.toolCalls ?? []) rememberStatus(tc);
    }

    const messages = stripLeadingUserMessage(
      buildChatMessagesFromHistory(agentMessages, agentToolId, subagent.startTime, existingToolStatuses),
    );

    const { [agentToolId]: _, ...restStreaming } = streamingMessages.value;
    streamingMessages.value = restStreaming;

    subagents.value = {
      ...subagents.value,
      [agentToolId]: {
        ...subagent,
        messages,
        toolCalls: [],
        messagesSealed: true,
      },
    };
  }

  function $reset() {
    subagents.value = {};
    streamingMessages.value = {};
    expandedSubagentId.value = null;
    stopRequested.value = new Set();
  }

  return {
    subagents,
    expandedSubagentId,
    expandedSubagent,
    streamingMessages,

    registerAgentTool,
    applyAgentHookInput,
    resetToRunning,
    startSubagent,
    stopSubagent,
    markStopRequested,
    isStopRequested,
    clearStopRequest,
    endSubagent,
    completeSubagent,
    failSubagent,
    cancelRunningSubagents,
    setSubagentResult,
    addMessageToSubagent,
    addUserMessageToSubagent,
    addSubagentError,
    retractSubagentMessage,
    setSubagentRetry,
    setSubagentQueued,
    setSubagentWindDown,
    updateSubagentStreaming,
    getSubagentStreaming,
    addToolCallToSubagent,
    updateSubagentToolStatus,
    updateSubagentToolMetadata,
    updateSubagentToolLiveOutput,
    markSubagentToolCancelRequested,
    clearSubagentToolCancelRequested,
    getSubagent,
    hasSubagent,
    getSubagentDescription,
    cardWithDetails,
    getToolCallWithStatus,
    buildToolCallsWithStatus,
    expandSubagent,
    collapseSubagent,
    restoreSubagentFromHistory,
    updateProgressSummary,
    updateSubagentModel,
    updateSubagentTemplate,
    updateSubagentUsage,
    replaceSubagentMessages,
    $reset,
  };
});
