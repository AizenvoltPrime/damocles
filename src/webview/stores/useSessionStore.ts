import { ref, computed } from 'vue';
import { defineStore } from 'pinia';
import type { StoredSession, FileEntry, CompactMarker, CacheMissNotice, CacheWarmingNotice, CompactionAbortedNotice, CompactionTrigger, ThinkingDroppedNotice, ThinkingDroppedReason, ReasoningDropProvider, SessionStats } from '@shared/types/session';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import type { PendingPromptOwner } from '@shared/types/permissions';
import type { AgentWindDown } from '@shared/types/wind-down';
import { TOOL_READ, TOOL_EDIT, TOOL_WRITE, TOOL_GENERATE_IMAGE } from '@shared/tool-names';
import { DEFAULT_CONTEXT_WINDOW } from '@shared/types/constants';
import { emptyAgentUsage } from '@shared/usage-accounting';

// Derived from the message union so a fourth state added there fails this file rather than reaching the UI as a string.
export type SessionState = Extract<ExtensionToWebviewMessage, { type: 'sessionStateChanged' }>['state'];

const DEFAULT_SESSION_STATS: SessionStats = {
  ...emptyAgentUsage(),
  numTurns: 0,
  contextInputTokens: 0,
  contextCacheReadTokens: 0,
  contextCacheWriteTokens: 0,
  contextWindowSize: DEFAULT_CONTEXT_WINDOW,
};

export const useSessionStore = defineStore('session', () => {
  const currentSessionId = ref<string | null>(null);
  const selectedSessionId = ref<string | null>(null);
  const selectedSessionName = ref<string | null>(null);
  const currentResumedSessionId = ref<string | null>(null);
  const storedSessions = ref<StoredSession[]>([]);

  const hasMoreSessions = ref(false);
  const nextSessionsOffset = ref(0);
  const loadingMoreSessions = ref(false);

  const accessedFiles = ref<Record<string, FileEntry>>({});
  const checkpointMessages = ref<Set<string>>(new Set());
  const compactMarkers = ref<CompactMarker[]>([]);
  const cacheMissNotices = ref<CacheMissNotice[]>([]);
  const compactionAbortedNotices = ref<CompactionAbortedNotice[]>([]);
  const thinkingDroppedNotices = ref<ThinkingDroppedNotice[]>([]);
  const cacheWarmingNotices = ref<CacheWarmingNotice[]>([]);
  // Monotonic counter so two cache-miss notices sharing a timestamp still get distinct ids.
  let cacheMissSeq = 0;
  // Two aborts inside one retry loop can land on the same millisecond, so the id needs its own counter.
  let compactionAbortedSeq = 0;
  // The notice timestamp is the assistant message's, so two drops on one turn would collide without this.
  let thinkingDroppedSeq = 0;
  let cacheWarmingSeq = 0;
  const sessionStats = ref<SessionStats>({ ...DEFAULT_SESSION_STATS });
  const lastAssistantMessage = ref<string | null>(null);
  const sessionState = ref<SessionState>('idle');
  const pendingPrompts = ref<readonly PendingPromptOwner[]>([]);
  /** What the main chat's stopped run still waits for, as the published session state carries it. */
  const windDown = ref<AgentWindDown | null>(null);

  /**
   * The conversation a send names (docs/invariants.md "A send names its conversation"): the last `sessionStarted`'s, else the
   * stored one the panel shows before its session starts (a restore's saved one, a `resumeAccepted`'s, a replay's), else none.
   */
  const sendTargetSessionId = computed(() => currentSessionId.value ?? currentResumedSessionId.value);

  const selectedSession = computed(() => {
    if (!selectedSessionId.value) return null;
    return storedSessions.value.find(s => s.id === selectedSessionId.value) ?? null;
  });

  const selectedSessionDisplayName = computed(() => {
    if (!selectedSessionId.value) return null;
    // Prefer name from sessions list (source of truth)
    if (selectedSession.value) {
      return selectedSession.value.customTitle || selectedSession.value.aiTitle || selectedSession.value.preview;
    }
    // Fall back to stored name (for when session isn't in list yet)
    return selectedSessionName.value;
  });

  const lastAccessedFile = computed(() => {
    const files = Object.values(accessedFiles.value);
    return files[files.length - 1]?.path;
  });

  const isAwaitingUserAction = computed(() => sessionState.value === 'requires_action');

  /** The members of each team, by team id, that have a prompt waiting on the user. */
  const teamAgentsAwaitingUser = computed(() => {
    const byTeam = new Map<string, Set<string>>();
    for (const { owner } of pendingPrompts.value) {
      if (owner.kind !== 'team') continue;
      const agents = byTeam.get(owner.teamId) ?? new Set<string>();
      agents.add(owner.agentId);
      byTeam.set(owner.teamId, agents);
    }
    return byTeam as ReadonlyMap<string, ReadonlySet<string>>;
  });

  function setCurrentSession(id: string | null) {
    currentSessionId.value = id;
  }

  function setSelectedSession(id: string | null, name?: string | null) {
    selectedSessionId.value = id;
    selectedSessionName.value = name ?? null;
  }

  function setResumedSession(id: string | null) {
    currentResumedSessionId.value = id;
  }

  function updateStoredSessions(
    sessions: StoredSession[],
    isFirstPage: boolean,
    hasMore: boolean,
    nextOffset: number
  ) {
    if (isFirstPage) {
      storedSessions.value = sessions;
    } else {
      const existingIds = new Set(storedSessions.value.map(s => s.id));
      const newSessions = sessions.filter(s => !existingIds.has(s.id));
      storedSessions.value = [...storedSessions.value, ...newSessions];
    }
    hasMoreSessions.value = hasMore;
    nextSessionsOffset.value = nextOffset;
    loadingMoreSessions.value = false;
  }

  function setLoadingMoreSessions(loading: boolean) {
    loadingMoreSessions.value = loading;
  }

  function trackFileAccess(toolName: string, input: Record<string, unknown>) {
    const filePath = input.file_path as string | undefined;
    if (!filePath) return;

    let operation: FileEntry['operation'];
    switch (toolName) {
      case TOOL_READ:
        operation = 'read';
        break;
      case TOOL_EDIT:
        operation = 'edit';
        break;
      case TOOL_WRITE:
        operation = filePath in accessedFiles.value ? 'write' : 'create';
        break;
      case TOOL_GENERATE_IMAGE:
        operation = 'create';
        break;
      default:
        return;
    }

    accessedFiles.value = {
      ...accessedFiles.value,
      [filePath]: { path: filePath, operation },
    };
  }

  function setCheckpointMessages(messageIds: string[]) {
    checkpointMessages.value = new Set(messageIds);
  }

  function addCompactMarker(trigger: CompactionTrigger, preTokens: number, postTokens?: number, summary?: string, timestamp?: number, messageCutoffTimestamp?: number, entryId?: string, billedTokens?: number, billedCost?: number) {
    const ts = timestamp ?? Date.now();
    const marker: CompactMarker = {
      id: `compact-${ts}`,
      timestamp: ts,
      trigger,
      preTokens,
      ...(postTokens !== undefined && { postTokens }),
      ...(summary !== undefined && { summary }),
      ...(messageCutoffTimestamp !== undefined && { messageCutoffTimestamp }),
      ...(entryId !== undefined && { entryId }),
      ...(billedTokens !== undefined && { billedTokens }),
      ...(billedCost !== undefined && { billedCost }),
    };
    compactMarkers.value = [...compactMarkers.value, marker];
  }

  function updateLastCompactMarkerSummary(summary: string) {
    if (compactMarkers.value.length === 0) return;
    const markers = [...compactMarkers.value];
    const lastIndex = markers.length - 1;
    const last = markers[lastIndex];
    if (!last) return;
    markers[lastIndex] = { ...last, summary };
    compactMarkers.value = markers;
  }

  function clearCompactMarkers() {
    compactMarkers.value = [];
  }

  function addCacheMissNotice(missedTokens: number, missedCost: number, idleMs: number, modelChanged: boolean, timestamp: number) {
    const notice: CacheMissNotice = {
      // Id is the raw store id; the virtualizer namespaces it (`cache-miss-${id}`). Keep it prefix-free
      // here so the two don't stack into `cache-miss-cache-miss-…`. A `_seq` disambiguates two misses
      // that share a timestamp (possible when idleMs is derived, not wall-clock).
      id: `${timestamp}-${cacheMissSeq++}`,
      missedTokens,
      missedCost,
      idleMs,
      modelChanged,
      timestamp,
    };
    cacheMissNotices.value = [...cacheMissNotices.value, notice];
  }


  function addCompactionAbortedNotice(trigger: CompactionTrigger, willRetry: boolean, timestamp: number, errorMessage?: string) {
    const notice: CompactionAbortedNotice = {
      // Prefix-free, like the cache-miss id: the virtualizer adds its own `compaction-aborted-` prefix.
      id: `${timestamp}-${compactionAbortedSeq++}`,
      trigger,
      willRetry,
      timestamp,
      ...(errorMessage !== undefined && { errorMessage }),
    };
    compactionAbortedNotices.value = [...compactionAbortedNotices.value, notice];
  }


  function addThinkingDroppedNotice(provider: ReasoningDropProvider, count: number, reasons: ThinkingDroppedReason[], timestamp: number) {
    const notice: ThinkingDroppedNotice = {
      // Prefix-free, like the cache-miss id: the virtualizer adds its own `thinking-dropped-` prefix.
      id: `${timestamp}-${thinkingDroppedSeq++}`,
      provider,
      count,
      reasons,
      timestamp,
    };
    thinkingDroppedNotices.value = [...thinkingDroppedNotices.value, notice];
  }

  function addCacheWarmingNotice(cost: number, note: LocalizedText | undefined, timestamp: number, afterMessageId: string | null) {
    const notice: CacheWarmingNotice = {
      id: `${timestamp}-${cacheWarmingSeq++}`,
      cost,
      ...(note !== undefined && { note }),
      timestamp,
      afterMessageId,
    };
    cacheWarmingNotices.value = [...cacheWarmingNotices.value, notice];
  }

  // These notices annotate messages, so they go when a compaction removes the messages they sit against.
  function dropTruncatedNotices(cutoffTimestamp: number) {
    cacheMissNotices.value = cacheMissNotices.value.filter(n => n.timestamp > cutoffTimestamp);
    thinkingDroppedNotices.value = thinkingDroppedNotices.value.filter(n => n.timestamp > cutoffTimestamp);
    cacheWarmingNotices.value = cacheWarmingNotices.value.filter(n => n.timestamp > cutoffTimestamp);
  }

  function updateStats(updates: Partial<SessionStats>) {
    sessionStats.value = { ...sessionStats.value, ...updates };
  }

  function clearContextStats() {
    const { contextTotalTokens, contextMaxTokens, contextPercentage, ...rest } = sessionStats.value;
    sessionStats.value = rest;
  }

  function setLastAssistantMessage(message: string) {
    lastAssistantMessage.value = message;
  }

  // The extension derives both from its own pending-prompt maps, so the webview stores them as sent and never infers them.
  function setSessionState(state: SessionState, prompts: readonly PendingPromptOwner[], shownWindDown: AgentWindDown | null = null) {
    sessionState.value = state;
    pendingPrompts.value = prompts;
    windDown.value = shownWindDown;
  }

  function clearSessionData() {
    accessedFiles.value = {};
    checkpointMessages.value = new Set();
    compactMarkers.value = [];
    cacheMissNotices.value = [];
    compactionAbortedNotices.value = [];
    thinkingDroppedNotices.value = [];
    cacheWarmingNotices.value = [];
    sessionStats.value = { ...DEFAULT_SESSION_STATS, contextWindowSize: sessionStats.value.contextWindowSize };
    lastAssistantMessage.value = null;
  }

  function $reset() {
    currentSessionId.value = null;
    selectedSessionId.value = null;
    selectedSessionName.value = null;
    currentResumedSessionId.value = null;
    storedSessions.value = [];
    hasMoreSessions.value = false;
    nextSessionsOffset.value = 0;
    loadingMoreSessions.value = false;
    accessedFiles.value = {};
    checkpointMessages.value = new Set();
    compactMarkers.value = [];
    cacheMissNotices.value = [];
    compactionAbortedNotices.value = [];
    thinkingDroppedNotices.value = [];
    cacheWarmingNotices.value = [];
    sessionStats.value = { ...DEFAULT_SESSION_STATS, contextWindowSize: sessionStats.value.contextWindowSize };
    lastAssistantMessage.value = null;
  }

  return {
    currentSessionId,
    selectedSessionId,
    selectedSessionName,
    currentResumedSessionId,
    sendTargetSessionId,
    storedSessions,
    hasMoreSessions,
    nextSessionsOffset,
    loadingMoreSessions,
    accessedFiles,
    checkpointMessages,
    compactMarkers,
    cacheMissNotices,
    compactionAbortedNotices,
    thinkingDroppedNotices,
    cacheWarmingNotices,
    sessionStats,
    lastAssistantMessage,
    sessionState,
    pendingPrompts,
    windDown,
    teamAgentsAwaitingUser,
    selectedSession,
    selectedSessionDisplayName,
    lastAccessedFile,
    isAwaitingUserAction,
    setCurrentSession,
    setSelectedSession,
    setResumedSession,
    updateStoredSessions,
    setLoadingMoreSessions,
    trackFileAccess,
    setCheckpointMessages,
    addCompactMarker,
    updateLastCompactMarkerSummary,
    clearCompactMarkers,
    addCacheMissNotice,
    addCompactionAbortedNotice,
    addThinkingDroppedNotice,
    addCacheWarmingNotice,
    dropTruncatedNotices,
    updateStats,
    clearContextStats,
    setLastAssistantMessage,
    setSessionState,
    clearSessionData,
    $reset,
  };
});
