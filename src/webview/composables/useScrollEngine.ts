import { ref, watch, shallowRef, type Ref, type ShallowRef } from 'vue';
import { estimateTextHeight, isReady } from './usePretextMeasurement';
import type { VirtualItem } from './useVirtualizedMessages';
import { USER_PROMPT_FILTER } from './useEnrichedPrompts';
import { remPx } from './useRemPx';
import { CACHE_TTL_MS } from '@shared/types/constants';

export interface FrameItem {
  top: number;
  height: number;
  bottom: number;
}

export interface Frame {
  items: FrameItem[];
  totalHeight: number;
}

const BOTTOM_PADDING_REM = 1;
const OVERSCAN = 5;

const LEVEL_GAPS_REM = [1, 0.75, 0.5] as const;

/** The px between two consecutive transcript rows. */
export function getGap(prev: VirtualItem, curr: VirtualItem): number {
  if (prev.spacingLevel === 0 || curr.spacingLevel === 0) return remPx(LEVEL_GAPS_REM[0]);
  if (prev.sourceMessageId !== curr.sourceMessageId) return remPx(LEVEL_GAPS_REM[0]);
  return remPx(prev.spacingLevel === 1 || curr.spacingLevel === 1 ? LEVEL_GAPS_REM[1] : LEVEL_GAPS_REM[2]);
}

const CARD_HEADER = 34;
const CARD_CONTENT_PADDING = 24;
const CARD_BORDER = 2;
const CARD_IN_LINE = 16;
const CARD_OUT_LINE = 24;

const FILE_OP_TOOLS = new Set(['Edit', 'Write']);

function estimateToolCallHeight(item: VirtualItem): number {
  const toolCall = item.toolCall;
  if (!toolCall) return CARD_HEADER + CARD_CONTENT_PADDING + CARD_IN_LINE + CARD_BORDER;

  const hasResult = !!toolCall.result || !!toolCall.errorMessage;
  const isFileOp = FILE_OP_TOOLS.has(toolCall.name) && hasResult;

  if (isFileOp) return CARD_HEADER + 120 + CARD_BORDER;
  if (hasResult) return CARD_HEADER + CARD_CONTENT_PADDING + CARD_IN_LINE + CARD_OUT_LINE + CARD_BORDER;
  return CARD_HEADER + CARD_CONTENT_PADDING + CARD_IN_LINE + CARD_BORDER;
}

const THINKING_TRIGGER = 30;
const THINKING_CONTENT_OVERHEAD = 10;
const THINKING_MAX_CONTENT = 256;

function estimateThinkingHeight(item: VirtualItem): number {
  const msg = item.message;
  const isStreaming = !!msg.isThinkingPhase;
  const hasContent = !!(msg.thinking || msg.thinkingContent);

  if (isStreaming && hasContent) {
    const text = msg.thinking || msg.thinkingContent || '';
    const estimatedContent = Math.min(text.length * 0.3, THINKING_MAX_CONTENT);
    return THINKING_TRIGGER + THINKING_CONTENT_OVERHEAD + estimatedContent;
  }

  return THINKING_TRIGGER;
}

// An error row's TranscriptNotice with a one-line message: py-2, py-2.25 and pt-0.5, a text-13 title at the root's 1.5
// line height and a text-12.5 line at text-xs's 4/3; AuthFailureNotice's Details adds gap-0.5 and its 1.25rem button.
const ERROR_NOTICE_REM = 1 + 1.125 + 0.125 + 0.8125 * 1.5 + 0.125 + 0.78125 * (4 / 3);
const AUTH_NOTICE_DETAILS_REM = 0.125 + 1.25;
const NOTICE_BORDER_PX = 2;
// DesignResultCard with two decision rows and its action row; DesignBriefNote with a two-line brief.
const DESIGN_RESULT_REM = 11;
const DESIGN_BRIEF_REM = 4.5;
// One collapsed ArtifactCheckNotice line (min-h-7.5, its border, the gap-1.5 after it); a note shows at most one per page.
const ARTIFACT_CHECK_ROW_REM = 1.875 + 0.125 + 0.375;
// ArtifactAccessNote: one text-11 line.
const ARTIFACT_ACCESS_ROW_REM = 0.6875 * 1.5;

function estimateErrorHeight(item: VirtualItem): number {
  const failure = item.message.authFailure;
  const details = failure !== undefined && failure.reason !== 'missing';
  return remPx(ERROR_NOTICE_REM + (details ? AUTH_NOTICE_DETAILS_REM : 0)) + NOTICE_BORDER_PX;
}

function estimateHeight(item: VirtualItem, containerWidth: number): number {
  if (item.type === 'tool-call') return estimateToolCallHeight(item);
  if (item.type === 'thinking-block') return estimateThinkingHeight(item);
  if (item.type === 'compact-marker') return 36;
  // These TranscriptNotice cards draw a title and a text-xs line in the same chrome, plus a line per optional detail.
  if (item.type === 'cache-warming-notice') return 68;
  // The same test as CacheMissNotice's idle hint line.
  if (item.type === 'cache-miss-notice') return item.notice && !item.notice.modelChanged && item.notice.idleMs >= CACHE_TTL_MS ? 86 : 68;
  if (item.type === 'compaction-aborted-notice') return item.compactionAborted?.errorMessage ? 86 : 68;
  if (item.type === 'thinking-dropped-notice') return item.thinkingDropped?.reasons.length ? 86 : 68;
  if (item.type === 'error-message') return estimateErrorHeight(item);
  if (item.type === 'refusal-message') return 110;
  if (item.type === 'background-label') return 32;
  if (item.type === 'design-result') return remPx(DESIGN_RESULT_REM);
  if (item.type === 'design-brief') return remPx(DESIGN_BRIEF_REM);
  if (item.type === 'artifact-check') return remPx(ARTIFACT_CHECK_ROW_REM * Math.max(1, item.message.artifactCheck?.pages.length ?? 1));
  if (item.type === 'artifact-access') return remPx(ARTIFACT_ACCESS_ROW_REM);

  if (!isReady()) {
    if (item.type === 'user-message') return 80;
    return 36;
  }

  const textWidth = Math.max(100, containerWidth - 32);

  if (item.type === 'user-message') {
    const textH = item.text ? estimateTextHeight(item.text, textWidth) : 22;
    const paddingH = 12;
    const imageH = item.imageBlocks?.length ? 40 : 0;
    const badgeH = USER_PROMPT_FILTER(item.message) ? 0 : 24;
    const contextButtonH = 32;
    return textH + paddingH + imageH + badgeH + contextButtonH;
  }

  if (item.type === 'text-block' || item.type === 'streaming-text') {
    return item.text ? estimateTextHeight(item.text, textWidth) : 36;
  }

  return 36;
}

function binarySearchVisibleRange(
  f: Frame,
  scrollTopRelative: number,
  viewportHeight: number,
  topOcclusion: number,
): { start: number; end: number } {
  if (f.items.length === 0) return { start: 0, end: 0 };

  const minY = Math.max(0, scrollTopRelative + topOcclusion);
  const maxY = Math.max(minY, scrollTopRelative + viewportHeight);

  let low = 0;
  let high = f.items.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const item = f.items[mid];
    if (!item || item.bottom > minY) high = mid;
    else low = mid + 1;
  }
  const start = Math.max(0, low - OVERSCAN);

  low = start;
  high = f.items.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const item = f.items[mid];
    if (!item || item.top >= maxY) high = mid;
    else low = mid + 1;
  }
  const end = Math.min(f.items.length, low + OVERSCAN);

  return { start, end };
}

export function useScrollEngine(
  virtualItems: Ref<VirtualItem[]>,
  streamingMessageId: Readonly<Ref<string | null | undefined>>,
  scrollContainer: Ref<HTMLElement | null>,
  canvasRef: Ref<HTMLElement | null>,
  // An element carrying the transcript's column class; rows wrap at its width, not the scroll container's.
  columnRef: Ref<HTMLElement | null>,
) {
  const containerWidth = ref(0);
  const frame: ShallowRef<Frame> = shallowRef({ items: [], totalHeight: 0 });
  const visibleStart = ref(0);
  const visibleEnd = ref(0);
  const stickyHeight = ref(0);
  const frameVersion = ref(0);

  const measuredHeights = new Map<string, number>();
  // What each row showed when last measured; a change means it was streamed into, which grows it at its end.
  const measuredContents = new Map<string, string>();
  const itemIdToIndex = new Map<string, number>();

  let scheduledRaf: number | null = null;
  let lastBuildWidth = 0;
  // Where the view stood when this flush's first compensated resize arrived, and the shift owed since.
  let shiftBase: number | null = null;
  let pendingShift = 0;
  const resizeObservers = new Map<string, ResizeObserver>();

  function getItemHeight(item: VirtualItem, width: number): number {
    const measured = measuredHeights.get(item.id);
    if (measured !== undefined) return measured;
    return estimateHeight(item, width);
  }

  watch(
    [virtualItems, containerWidth],
    ([items, width]) => {
      if (width > 0) {
        if (width !== lastBuildWidth) {
          measuredHeights.clear();
          measuredContents.clear();
        }
        lastBuildWidth = width;

        itemIdToIndex.clear();
        for (const [i, item] of items.entries()) {
          itemIdToIndex.set(item.id, i);
        }

        frame.value = buildFrameWithCache(items, width);
        frameVersion.value++;
        scheduleVisibleRangeUpdate();
      }
    },
    { immediate: true },
  );

  function buildFrameWithCache(items: VirtualItem[], width: number): Frame {
    if (items.length === 0) return { items: [], totalHeight: 0 };

    const frameItems: FrameItem[] = new Array(items.length);
    let y = 0;

    let lastVisible: VirtualItem | null = null;
    for (const [i, item] of items.entries()) {
      const height = getItemHeight(item, width);
      if (height > 0 && lastVisible) {
        y += getGap(lastVisible, item);
      }
      frameItems[i] = { top: y, height, bottom: y + height };
      y += height;
      if (height > 0) lastVisible = item;
    }

    return { items: frameItems, totalHeight: y + remPx(BOTTOM_PADDING_REM) };
  }

  function measureContainerWidth(): void {
    const column = columnRef.value;
    if (column) {
      const w = column.clientWidth;
      if (w !== containerWidth.value) containerWidth.value = w;
    }
  }

  function scheduleVisibleRangeUpdate(): void {
    if (scheduledRaf !== null) return;
    scheduledRaf = requestAnimationFrame(() => {
      scheduledRaf = null;
      updateVisibleRange();
    });
  }

  function updateVisibleRange(): void {
    const container = scrollContainer.value;
    const canvas = canvasRef.value;
    if (!container || !canvas) return;

    const w = columnRef.value?.clientWidth ?? 0;
    if (w > 0 && w !== containerWidth.value) {
      containerWidth.value = w;
      return;
    }

    const viewportHeight = container.clientHeight;
    const scrollTop = container.scrollTop;
    const canvasOffset = canvas.offsetTop;
    const scrollTopRelative = scrollTop - canvasOffset;

    const { start, end } = binarySearchVisibleRange(
      frame.value, scrollTopRelative, viewportHeight, stickyHeight.value,
    );

    visibleStart.value = start;
    visibleEnd.value = end;
  }

  function onScroll(): void {
    scheduleVisibleRangeUpdate();
  }

  function setStickyHeight(h: number): void {
    if (h !== stickyHeight.value) {
      stickyHeight.value = h;
      scheduleVisibleRangeUpdate();
    }
  }

  function onItemResized(itemId: string, newHeight: number): void {
    const wasMeasured = measuredHeights.has(itemId);
    measuredHeights.set(itemId, newHeight);

    const items = virtualItems.value;
    const index = itemIdToIndex.get(itemId);
    if (index === undefined) return;
    const item = items[index];
    const content = `${item?.type}:${item?.text ?? ''}`;
    const streamedInto = wasMeasured && content !== measuredContents.get(itemId);
    measuredContents.set(itemId, content);

    const f = frame.value;
    const resized = f.items[index];
    if (!resized) return;

    const oldHeight = resized.height;
    if (Math.abs(newHeight - oldHeight) < 1) return;

    const newItems = f.items.slice();
    const resizedTop = resized.top;
    newItems[index] = { top: resizedTop, height: newHeight, bottom: resizedTop + newHeight };

    for (let i = index + 1; i < newItems.length; i++) {
      const current = newItems[i];
      const currentItem = items[i];
      if (!current || !currentItem) continue;

      const h = current.height;
      if (h === 0) {
        const top = newItems[i - 1]?.bottom ?? 0;
        newItems[i] = { top, height: 0, bottom: top };
        continue;
      }
      let j = i - 1;
      while (j >= 0 && newItems[j]?.height === 0) j--;
      const prevItem = j >= 0 ? items[j] : undefined;
      const prevFrame = j >= 0 ? newItems[j] : undefined;
      const gap = prevItem ? getGap(prevItem, currentItem) : 0;
      const base = prevFrame ? prevFrame.bottom : 0;
      const top = base + gap;
      newItems[i] = { top, height: h, bottom: top + h };
    }

    const lastItem = newItems[newItems.length - 1];
    const totalHeight = lastItem ? lastItem.bottom + remPx(BOTTOM_PADDING_REM) : 0;

    const container = scrollContainer.value;
    const canvas = canvasRef.value;
    if (container && canvas) {
      const viewTop = (shiftBase ?? container.scrollTop) + pendingShift - canvas.offsetTop;
      // A row the view starts inside moves what it shows only when measured before and not grown at its end (docs/invariants.md#streaming-views).
      const growsAtEnd = streamedInto || (!!streamingMessageId.value && item?.sourceMessageId === streamingMessageId.value);
      if (resized.bottom <= viewTop || (resized.top < viewTop && wasMeasured && !growsAtEnd)) {
        shiftBase ??= container.scrollTop;
        pendingShift += newHeight - oldHeight;
      }
    }

    frame.value = { items: newItems, totalHeight };
    frameVersion.value++;
  }

  // Runs after the canvas height commits and before the view's MutationObserver reads it (docs/invariants.md#streaming-views).
  watch(frame, () => {
    const container = scrollContainer.value;
    if (container && shiftBase !== null) container.scrollTop = shiftBase + pendingShift;
    shiftBase = null;
    pendingShift = 0;
  }, { flush: 'post' });

  function onItemMounted(itemId: string, el: HTMLElement): void {
    if (resizeObservers.has(itemId)) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
        onItemResized(itemId, height);
      }
    });
    observer.observe(el);
    resizeObservers.set(itemId, observer);
  }

  function onItemUnmounted(itemId: string): void {
    const observer = resizeObservers.get(itemId);
    if (observer) {
      observer.disconnect();
      resizeObservers.delete(itemId);
    }
    if (!itemIdToIndex.has(itemId)) {
      measuredHeights.delete(itemId);
      measuredContents.delete(itemId);
    }
  }

  function forceRebuild(): void {
    measureContainerWidth();
  }

  function destroy(): void {
    if (scheduledRaf !== null) {
      cancelAnimationFrame(scheduledRaf);
      scheduledRaf = null;
    }
    for (const observer of resizeObservers.values()) observer.disconnect();
    resizeObservers.clear();
  }

  return {
    frame,
    visibleStart,
    visibleEnd,
    frameVersion,
    stickyHeight,
    onScroll,
    setStickyHeight,
    onItemMounted,
    onItemUnmounted,
    forceRebuild,
    destroy,
    measureContainerWidth,
  };
}
