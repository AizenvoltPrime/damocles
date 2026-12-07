import { computed, type Ref } from 'vue';
import type { ChatMessage, CompactMarker as CompactMarkerType, CacheMissNotice, CacheWarmingNotice, CompactionAbortedNotice, ThinkingDroppedNotice, ToolCall } from '@shared/types/session';
import { isImageBlock, type ContentBlock, type ImageBlock } from '@shared/types/content';
import { englishText } from '@shared/localized-text';
import { TEAM_MANAGEMENT_TOOLS, TEAM_RESUME_TOOL, TOOL_GET_SUBAGENT_RESULT } from '@shared/tool-names';
import type { EffortBadgeLevel } from '@shared/effort-badge';
import type { DesignTranscriptCard } from '@/stores/useDesignStore';

export type VirtualItemType =
  | 'user-message'
  | 'compact-marker'
  | 'cache-miss-notice'
  | 'compaction-aborted-notice'
  | 'thinking-dropped-notice'
  | 'cache-warming-notice'
  | 'thinking-block'
  | 'text-block'
  | 'tool-call'
  | 'error-message'
  | 'refusal-message'
  | 'streaming-text'
  | 'background-label'
  | 'design-result'
  | 'design-brief'
  | 'artifact-check'
  | 'artifact-access';

export interface VirtualItem {
  id: string;
  type: VirtualItemType;
  message: ChatMessage;
  originalMessageIndex: number;
  sourceMessageId: string;
  spacingLevel: 0 | 1 | 2;
  text?: string;
  toolCall?: ToolCall;
  marker?: CompactMarkerType;
  notice?: CacheMissNotice;
  compactionAborted?: CompactionAbortedNotice;
  thinkingDropped?: ThinkingDroppedNotice;
  cacheWarming?: CacheWarmingNotice;
  designCard?: DesignTranscriptCard;
  block?: ContentBlock;
  imageBlocks?: ImageBlock[];
  isStreaming?: boolean;
  /** Set on the one row of a reply that shows its effort badge. */
  effort?: EffortBadgeLevel;
}

function isTextBlock(block: ContentBlock): block is { type: 'text'; text: string } {
  return block.type === 'text';
}

function isToolUseBlock(block: ContentBlock): block is { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> } {
  return block.type === 'tool_use';
}

function isFilteredTool(toolName: string): boolean {
  // GetSubagentResult is the parent's "collect a background subagent's result" call; its result is
  // already shown on that subagent's own card, so the standalone tool card is redundant noise.
  return (
    // resume_team renders the team card it continued, so it is not noise.
    (TEAM_MANAGEMENT_TOOLS.has(toolName) && toolName !== TEAM_RESUME_TOOL) ||
    toolName === TOOL_GET_SUBAGENT_RESULT
  );
}

function getMarkerPositionTimestamp(marker: CompactMarkerType): number {
  return marker.messageCutoffTimestamp ?? marker.timestamp;
}

export interface VirtualizedMessageSources {
  messages: Ref<ChatMessage[]>;
  compactMarkers: Ref<CompactMarkerType[] | undefined>;
  cacheMissNotices: Ref<CacheMissNotice[] | undefined>;
  compactionAbortedNotices: Ref<CompactionAbortedNotice[] | undefined>;
  thinkingDroppedNotices: Ref<ThinkingDroppedNotice[] | undefined>;
  cacheWarmingNotices?: Ref<readonly CacheWarmingNotice[] | undefined>;
  designCards?: Ref<readonly DesignTranscriptCard[] | undefined>;
  streamingMessageId: Ref<string | null | undefined>;
}

interface TranscriptAnnotations {
  markers: CompactMarkerType[];
  cacheMisses: CacheMissNotice[];
  aborts: CompactionAbortedNotice[];
  drops: ThinkingDroppedNotice[];
}

interface TimedRow {
  timestamp: number;
  item: VirtualItem;
}

export function useVirtualizedMessages(sources: VirtualizedMessageSources) {
  const items = computed<VirtualItem[]>(() => {
    const result: VirtualItem[] = [];
    const msgs = sources.messages.value;
    const streamingId = sources.streamingMessageId.value;
    const annotations: TranscriptAnnotations = {
      markers: sources.compactMarkers.value ?? [],
      cacheMisses: sources.cacheMissNotices.value ?? [],
      aborts: sources.compactionAbortedNotices.value ?? [],
      drops: sources.thinkingDroppedNotices.value ?? [],
    };

    const designSource = sources.designCards?.value ?? [];
    const warmSource = sources.cacheWarmingNotices?.value ?? [];
    // `items` recomputes on every streamed chunk, so the id set is built once, and only when a card needs its anchor checked.
    const present = designSource.length > 0 || warmSource.length > 0 ? new Set(msgs.map((msg) => msg.id)) : new Set<string>();
    const designCards = byAnchor(designSource, msgs, present, (card) => card.afterTimestamp);
    const warmings = byAnchor(warmSource, msgs, present, (notice) => notice.timestamp);

    // A processed queue bubble keeps its older timestamp at the end of the array, so each cut runs from the highest timestamp seen so far.
    let maxSeenTimestamp = 0;
    // The effort badge shown last in the current turn; a user message starts a new turn.
    let shownEffort: EffortBadgeLevel | undefined;

    for (const [i, msg] of msgs.entries()) {
      const isStreaming = !!streamingId && msg.id === streamingId;

      const previous = msgs[i - 1];
      result.push(...designRows(designCards, previous?.id ?? null, previous ?? msg, Math.max(0, i - 1)));
      result.push(...gapRows(
        warmings.get(previous?.id ?? null) ?? [],
        previous ?? msg,
        Math.max(0, i - 1),
        collectAnnotations(annotations, maxSeenTimestamp, msg.timestamp, msg, i),
      ));
      maxSeenTimestamp = Math.max(maxSeenTimestamp, msg.timestamp);

      if (msg.role === 'user') {
        // A steer chip addresses a subagent, not this conversation's model, so the turn goes on.
        if (!msg.steerTarget) shownEffort = undefined;
        const imageBlocks = msg.contentBlocks?.filter(isImageBlock);
        result.push({
          id: `user-${msg.id}`,
          type: 'user-message',
          message: msg,
          originalMessageIndex: i,
          sourceMessageId: msg.id,
          spacingLevel: 0,
          text: msg.content,
          ...(imageBlocks?.length ? { imageBlocks } : {}),
        });
        continue;
      }

      if (msg.role === 'error') {
        result.push({
          id: `error-${msg.id}`,
          type: 'error-message',
          message: msg,
          originalMessageIndex: i,
          sourceMessageId: msg.id,
          spacingLevel: 0,
        });
        continue;
      }

      if (msg.role === 'refusal') {
        result.push({
          id: `refusal-${msg.id}`,
          type: 'refusal-message',
          message: msg,
          originalMessageIndex: i,
          sourceMessageId: msg.id,
          spacingLevel: 0,
          text: msg.content,
        });
        continue;
      }

      if (msg.artifactCheck) {
        result.push({
          id: `artifact-check-${msg.id}`,
          type: 'artifact-check',
          message: msg,
          originalMessageIndex: i,
          sourceMessageId: msg.id,
          spacingLevel: 1,
        });
        continue;
      }

      if (msg.artifactAccess) {
        result.push({
          id: `artifact-access-${msg.id}`,
          type: 'artifact-access',
          message: msg,
          originalMessageIndex: i,
          sourceMessageId: msg.id,
          spacingLevel: 1,
        });
        continue;
      }

      const firstOwnItem = result.length;

      if (msg.isBackgroundResult) {
        result.push({
          id: `bg-${msg.id}`,
          type: 'background-label',
          message: msg,
          originalMessageIndex: i,
          sourceMessageId: msg.id,
          spacingLevel: 1,
          ...(msg.backgroundTaskLabel !== undefined && { text: msg.backgroundTaskLabel }),
        });
      }

      if (msg.thinking || msg.thinkingContent || msg.isThinkingPhase || msg.thinkingDuration) {
        result.push({
          id: `thinking-${msg.id}`,
          type: 'thinking-block',
          message: msg,
          originalMessageIndex: i,
          sourceMessageId: msg.id,
          spacingLevel: 1,
        });
      }

      const blocks = msg.contentBlocks;
      if (blocks && blocks.length > 0) {
        flattenContentBlocks(result, msg, blocks, i, isStreaming);
      } else {
        flattenFallback(result, msg, i, isStreaming);
      }

      if (msg.effort && msg.effort !== shownEffort) {
        const anchor = effortAnchor(result, firstOwnItem, msg);
        if (anchor) {
          anchor.effort = msg.effort;
          shownEffort = msg.effort;
        }
      }
    }

    // Trailing annotations outlive the messages they were cut from, so when the list is empty they still
    // need an anchor. The empty id reproduces what consumers already saw and keeps them off undefined.
    const anchor: ChatMessage = msgs[msgs.length - 1] ?? {
      id: '',
      role: 'assistant',
      content: '',
      timestamp: 0,
    };

    result.push(
      ...designRows(designCards, msgs.length > 0 ? anchor.id : null, anchor, msgs.length - 1),
      ...gapRows(
        warmings.get(msgs.length > 0 ? anchor.id : null) ?? [],
        anchor,
        msgs.length - 1,
        collectAnnotations(annotations, maxSeenTimestamp, Number.POSITIVE_INFINITY, anchor, msgs.length - 1),
      ),
    );

    return result;
  });

  return { items };
}

// A compaction, a rewind, `assistantRetracted`, `promptReturned`, `interruptRecovery` and `combineQueuedMessages` can take
// a card's message out of the transcript; the card then follows the nearest earlier message by timestamp, never vanishing.
function byAnchor<T extends { afterMessageId: string | null }>(cards: readonly T[], msgs: readonly ChatMessage[], present: ReadonlySet<string>, timestampOf: (card: T) => number): Map<string | null, T[]> {
  const anchored = new Map<string | null, T[]>();
  for (const card of cards) {
    const anchor = card.afterMessageId === null || present.has(card.afterMessageId) ? card.afterMessageId : nearestEarlier(msgs, timestampOf(card));
    const list = anchored.get(anchor);
    if (list) list.push(card);
    else anchored.set(anchor, [card]);
  }
  return anchored;
}

// The last message before which nothing later than `timestamp` appears, as annotations are placed; null before the first.
function nearestEarlier(msgs: readonly ChatMessage[], timestamp: number): string | null {
  let anchor: string | null = null;
  let maxSeen = 0;
  for (const msg of msgs) {
    maxSeen = Math.max(maxSeen, msg.timestamp);
    if (maxSeen > timestamp) break;
    anchor = msg.id;
  }
  return anchor;
}

function designRows(cards: Map<string | null, DesignTranscriptCard[]>, anchorId: string | null, anchor: ChatMessage, anchorIndex: number): VirtualItem[] {
  return (cards.get(anchorId) ?? []).map((card) => ({
    id: `design-${card.entryId}`,
    type: card.kind === 'result' ? 'design-result' : 'design-brief',
    message: anchor,
    originalMessageIndex: anchorIndex,
    sourceMessageId: anchor.id,
    spacingLevel: 1,
    designCard: card,
  }));
}

const noteKey = (notice: CacheWarmingNotice): string | undefined => (notice.note ? englishText(notice.note) : undefined);

/**
 * A gap's warms, anchored to the message before it, and its annotations, in time order. Back-to-back warms with the same
 * note show as one notice with their summed cost, as pi shows them; an annotation between two warms keeps them apart.
 */
function gapRows(warms: readonly CacheWarmingNotice[], anchor: ChatMessage, anchorIndex: number, annotations: readonly TimedRow[]): VirtualItem[] {
  // A gap holds at most a handful of rows, and the sort is stable, so equal timestamps keep list order, warms first.
  const timed: Array<TimedRow | { timestamp: number; warm: CacheWarmingNotice }> = [...warms.map((warm) => ({ timestamp: warm.timestamp, warm })), ...annotations];
  timed.sort((a, b) => a.timestamp - b.timestamp);
  const rows: VirtualItem[] = [];
  let joined: CacheWarmingNotice | undefined;
  for (const entry of timed) {
    if ('item' in entry) {
      rows.push(entry.item);
      joined = undefined;
      continue;
    }
    const last = rows.at(-1);
    if (joined !== undefined && last !== undefined && noteKey(joined) === noteKey(entry.warm)) {
      joined = { ...joined, cost: joined.cost + entry.warm.cost };
      last.cacheWarming = joined;
      continue;
    }
    joined = entry.warm;
    rows.push({
      id: `cache-warming-${joined.id}`,
      type: 'cache-warming-notice',
      message: anchor,
      originalMessageIndex: anchorIndex,
      sourceMessageId: anchor.id,
      spacingLevel: 0,
      cacheWarming: joined,
    });
  }
  return rows;
}

/** A reply's badge row: its thinking header when `ThinkingIndicator` renders one, else its first text row. */
function effortAnchor(items: VirtualItem[], from: number, msg: ChatMessage): VirtualItem | undefined {
  const own = items.slice(from);
  const thinkingShown = Boolean((msg.thinking || msg.thinkingContent)?.trim() || msg.thinkingDuration || msg.isThinkingPhase);
  return (thinkingShown ? own.find(item => item.type === 'thinking-block') : undefined)
    ?? own.find(item => item.type === 'text-block' || item.type === 'streaming-text');
}

function flattenContentBlocks(
  result: VirtualItem[],
  msg: ChatMessage,
  blocks: ContentBlock[],
  msgIndex: number,
  isStreaming: boolean,
): void {
  for (const [bi, block] of blocks.entries()) {
    if (isTextBlock(block)) {
      result.push({
        id: `text-${msg.id}-${bi}`,
        type: 'text-block',
        message: msg,
        originalMessageIndex: msgIndex,
        sourceMessageId: msg.id,
        spacingLevel: 1,
        text: block.text,
        block,
      });
    } else if (isToolUseBlock(block)) {
      if (isFilteredTool(block.name)) continue;
      const toolCall = msg.toolCalls?.find(t => t.id === block.id);
      if (!toolCall) continue;
      result.push({
        id: `tool-${block.id}`,
        type: 'tool-call',
        message: msg,
        originalMessageIndex: msgIndex,
        sourceMessageId: msg.id,
        spacingLevel: 1,
        toolCall,
        block,
      });
    }
  }

  if (isStreaming) {
    const trailingText = getTrailingStreamingText(msg);
    if (trailingText) {
      result.push({
        // The id of the block this text is committed as, so the row keeps its measured height (docs/invariants.md#streaming-views).
        id: `text-${msg.id}-${blocks.length}`,
        type: 'streaming-text',
        message: msg,
        originalMessageIndex: msgIndex,
        sourceMessageId: msg.id,
        spacingLevel: 1,
        text: trailingText,
        isStreaming: true,
      });
    }
  }
}

function flattenFallback(
  result: VirtualItem[],
  msg: ChatMessage,
  msgIndex: number,
  isStreaming: boolean,
): void {
  if (msg.toolCalls?.length) {
    for (const tool of msg.toolCalls) {
      if (isFilteredTool(tool.name)) continue;
      result.push({
        id: `tool-${tool.id}`,
        type: 'tool-call',
        message: msg,
        originalMessageIndex: msgIndex,
        sourceMessageId: msg.id,
        spacingLevel: 2,
        toolCall: tool,
      });
    }
  }

  if (msg.content) {
    result.push({
      // A streaming message's text arrives before its blocks and is committed as block 0.
      id: `text-${msg.id}-0`,
      type: isStreaming ? 'streaming-text' : 'text-block',
      message: msg,
      originalMessageIndex: msgIndex,
      sourceMessageId: msg.id,
      spacingLevel: 1,
      text: msg.content,
      isStreaming,
    });
  }
}

function getTrailingStreamingText(message: ChatMessage): string {
  if (!message.contentBlocks || message.contentBlocks.length === 0) return '';
  let committedLength = 0;
  for (const block of message.contentBlocks) {
    if (isTextBlock(block)) committedLength += block.text.length;
  }
  if (message.content.length <= committedLength) return '';
  return message.content.slice(committedLength);
}

// One pass owns every timestamp range, so an annotation cannot land in a message gap and in the trailing range both.
function collectAnnotations(
  annotations: TranscriptAnnotations,
  afterTimestamp: number,
  throughTimestamp: number,
  anchor: ChatMessage,
  anchorIndex: number,
): TimedRow[] {
  const anchoring = {
    message: anchor,
    originalMessageIndex: anchorIndex,
    sourceMessageId: anchor.id,
    spacingLevel: 0 as const,
  };

  const inRange = (timestamp: number): boolean =>
    timestamp > afterTimestamp && timestamp <= throughTimestamp;

  const placed: TimedRow[] = [];

  for (const marker of annotations.markers) {
    const timestamp = getMarkerPositionTimestamp(marker);
    if (!inRange(timestamp)) continue;
    placed.push({
      timestamp,
      item: { id: `marker-${marker.id}`, type: 'compact-marker', ...anchoring, marker },
    });
  }

  for (const notice of annotations.cacheMisses) {
    if (!inRange(notice.timestamp)) continue;
    placed.push({
      timestamp: notice.timestamp,
      item: { id: `cache-miss-${notice.id}`, type: 'cache-miss-notice', ...anchoring, notice },
    });
  }

  for (const abort of annotations.aborts) {
    if (!inRange(abort.timestamp)) continue;
    placed.push({
      timestamp: abort.timestamp,
      item: { id: `compaction-aborted-${abort.id}`, type: 'compaction-aborted-notice', ...anchoring, compactionAborted: abort },
    });
  }

  for (const drop of annotations.drops) {
    if (!inRange(drop.timestamp)) continue;
    placed.push({
      timestamp: drop.timestamp,
      item: { id: `thinking-dropped-${drop.id}`, type: 'thinking-dropped-notice', ...anchoring, thinkingDropped: drop },
    });
  }

  return placed;
}
