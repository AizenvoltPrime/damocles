<script setup lang="ts">
import { ref, reactive, computed, watch, watchEffect, onMounted, onUnmounted, nextTick, inject, toRef, type Ref } from 'vue';
import type { ChatMessage, CompactMarker as CompactMarkerType, CacheMissNotice, CompactionAbortedNotice, ThinkingDroppedNotice } from '@shared/types/session';
import type { SubagentState } from '@shared/types/subagents';
import type { ImageBlock } from '@shared/types/content';
import { useSessionStore } from '@/stores/useSessionStore';
import { useUIStore } from '@/stores/useUIStore';
import { useMessageHighlightStore } from '@/stores/useMessageHighlightStore';
import { useDesignStore } from '@/stores/useDesignStore';
import { useVirtualizedMessages } from '@/composables/useVirtualizedMessages';
import { useScrollEngine } from '@/composables/useScrollEngine';
import { useLiveArrivals } from '@/composables/useLiveArrivals';
import { useStickyHeader } from '@/composables/useStickyHeader';
import { initFonts, invalidateLayoutCache } from '@/composables/usePretextMeasurement';
import VirtualItemWrapper from './VirtualItemWrapper.vue';
import StickyUserHeader from './StickyUserHeader.vue';
import ImageLightbox from './ImageLightbox.vue';
import { imageBlockToDataUrl } from '@/utils/imageUtils';
import { holdResultImageUrl } from '@/utils/result-image-cache';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useSettingWrite } from './settings/settings-writes';
import { remPx } from '@/composables/useRemPx';
import { storeToRefs } from 'pinia';

const sessionStore = useSessionStore();
const settingsStore = useSettingsStore();
const uiStore = useUIStore();
const { currentSettings } = storeToRefs(settingsStore);
const writeSetting = useSettingWrite();

const pinnedHeaderHidden = computed(() => currentSettings.value.pinnedHeaderHidden);

function setPinnedHeaderHidden(hidden: boolean): void {
  if (currentSettings.value.pinnedHeaderHidden === hidden) return;
  writeSetting('damocles.pinnedHeaderHidden', { type: 'setPinnedHeaderHidden', hidden }, {
    apply: () => settingsStore.setPinnedHeaderHidden(hidden),
    // core re-posts the settings on every change, so its last post is the current value
    revert: () => settingsStore.restorePinnedHeaderHidden(),
  });
}

const props = defineProps<{
  messages: ChatMessage[];
  streamingMessageId?: string | null;
  compactMarkers?: CompactMarkerType[];
  cacheMissNotices?: CacheMissNotice[];
  compactionAbortedNotices?: CompactionAbortedNotice[];
  thinkingDroppedNotices?: ThinkingDroppedNotice[];
  checkpointMessages?: Set<string>;
  subagents?: Record<string, SubagentState>;
}>();

const emit = defineEmits<{
  (e: 'rewind', message: ChatMessage): void;
  (e: 'rewindToCompaction', entryId: string): void;
  (e: 'expandSubagent', subagentId: string): void;
  (e: 'viewContext', promptIndex: number): void;
}>();

const scrollContainer = inject<Ref<HTMLElement | null>>('messageScrollContainer', ref(null));
const canvasRef = ref<HTMLElement | null>(null);
const columnProbe = ref<HTMLElement | null>(null);
const stickyHeaderRef = ref<InstanceType<typeof StickyUserHeader> | null>(null);
const stickyRef = computed<HTMLElement | null>(() => stickyHeaderRef.value?.rootRef ?? null);

const messagesRef = toRef(props, 'messages');
const compactMarkersRef = toRef(props, 'compactMarkers');
const cacheMissNoticesRef = toRef(props, 'cacheMissNotices');
const compactionAbortedNoticesRef = toRef(props, 'compactionAbortedNotices');
const thinkingDroppedNoticesRef = toRef(props, 'thinkingDroppedNotices');
const streamingIdRef = toRef(props, 'streamingMessageId');
const designStore = useDesignStore();

const { items } = useVirtualizedMessages({
  messages: messagesRef,
  compactMarkers: compactMarkersRef,
  cacheMissNotices: cacheMissNoticesRef,
  compactionAbortedNotices: compactionAbortedNoticesRef,
  thinkingDroppedNotices: thinkingDroppedNoticesRef,
  cacheWarmingNotices: computed(() => sessionStore.cacheWarmingNotices),
  designCards: computed(() => designStore.cards),
  streamingMessageId: streamingIdRef,
});

const engine = useScrollEngine(items, streamingIdRef, scrollContainer, canvasRef, columnProbe);
const sticky = useStickyHeader(items, engine.frame);
const highlightStore = useMessageHighlightStore();

function scrollToPrimary(): void {
  const index = sticky.activeItemIndex.value;
  if (index < 0) return;
  const item = items.value[index];
  if (!item || item.type !== 'user-message') return;

  if (scrollToMessageId(item.message.id)) {
    sticky.setVisitingMessage(item.message.id);
    highlightStore.flashMessage(item.message.id);
  }
}

let scrollGeneration = 0;

function scrollToMessageId(id: string): boolean {
  const all = items.value;
  const targetIdx = all.findIndex((it) => it.type === 'user-message' && it.message.id === id);
  if (targetIdx < 0) return false;

  const container = scrollContainer.value;
  const canvas = canvasRef.value;
  if (!container || !canvas) return false;

  const OFFSET = remPx(1);
  const EPSILON = 1;
  let attempts = 5;
  scrollGeneration++;
  const generation = scrollGeneration;

  const computeTargetTop = (): number | null => {
    const frameItem = engine.frame.value.items[targetIdx];
    if (!frameItem) return null;
    return Math.max(0, canvas.offsetTop + frameItem.top - OFFSET);
  };

  const settle = (): void => {
    if (generation !== scrollGeneration) return;
    const targetTop = computeTargetTop();
    if (targetTop === null) return;
    if (Math.abs(container.scrollTop - targetTop) < EPSILON || attempts <= 0) return;

    container.scrollTo({ top: targetTop, behavior: 'auto' });
    attempts--;
    requestAnimationFrame(() => requestAnimationFrame(settle));
  };

  settle();
  return true;
}

// Empty means no row renders; a count of the store lists would miss a row type added later.
const isEmpty = computed(() => items.value.length === 0);

// The prompt the chat header offers to pin again while the user keeps the pinned header hidden.
const hiddenPin = computed(() => (pinnedHeaderHidden.value ? sticky.activeMessage.value : null));
function restorePin(): void {
  setPinnedHeaderHidden(false);
}

defineExpose({ scrollToMessageId, isEmpty, hiddenPin, restorePin });

watch(() => sessionStore.currentResumedSessionId, () => {
  scrollGeneration++;
  expandedMessages.clear();
});

const lightboxImageUrl = ref<string | null>(null);

const arrivingIds = useLiveArrivals(items);

const visibleItems = computed(() => {
  const start = engine.visibleStart.value;
  const end = engine.visibleEnd.value;
  const all = items.value;
  const frameItems = engine.frame.value.items;
  const result: Array<{ item: typeof all[number]; frameItem: typeof frameItems[number]; index: number }> = [];
  for (let i = start; i < end && i < all.length; i++) {
    const item = all[i];
    const frameItem = frameItems[i];
    if (item && frameItem) result.push({ item, frameItem, index: i });
  }
  return result;
});

const stickyPromptIndex = computed(() => {
  const idx = sticky.activeItemIndex.value;
  if (idx < 0) return 0;
  const item = items.value[idx];
  if (!item || item.type !== 'user-message') return 0;
  return item.message.promptIndex ?? 0;
});

const stickyCanRewind = computed(() => {
  const msg = sticky.activeMessage.value;
  return msg ? canRewindTo(msg) : false;
});

const pinnedMessageId = computed(() => sticky.activeMessage.value?.id ?? null);

const expandedMessages = reactive(new Map<string, boolean>());
function toggleExpanded(messageId: string): void {
  if (expandedMessages.get(messageId)) expandedMessages.delete(messageId);
  else expandedMessages.set(messageId, true);
}
function isExpanded(messageId: string): boolean {
  return expandedMessages.get(messageId) ?? false;
}
// WCAG 2.2 SC 2.4.11 (Focus Not Obscured): the pin yields while it would cover more than half the list, and the
// list's scroll padding keeps focused and scrolled-to rows below it while it shows.
const PIN_MAX_SHARE = 0.5;
const listHeight = ref(0);
// The pin's last measured height, kept while it yields so a taller list can bring it back.
const pinHeight = ref(0);
const pinShown = computed(() => {
  if (pinnedHeaderHidden.value) return false;
  const message = sticky.activeMessage.value;
  // An expansion the user asked for stays until they collapse it.
  if (message && isExpanded(message.id)) return true;
  return pinHeight.value <= listHeight.value * PIN_MAX_SHARE;
});

watchEffect((onCleanup) => {
  const container = scrollContainer.value;
  if (!container) return;
  container.style.scrollPaddingTop = sticky.activeMessage.value && pinShown.value ? `${pinHeight.value}px` : '';
  onCleanup(() => {
    container.style.scrollPaddingTop = '';
  });
});

function toggleStickyExpanded(): void {
  const msg = sticky.activeMessage.value;
  if (msg) toggleExpanded(msg.id);
}
function toggleItemExpanded(item: typeof items.value[number]): void {
  if (item.type === 'user-message') toggleExpanded(item.message.id);
}

function getPromptIndexForMessage(messageIndex: number): number {
  return props.messages[messageIndex]?.promptIndex ?? 0;
}

function canRewindTo(message: ChatMessage): boolean {
  return !uiStore.historyReadOnly && message.role === 'user' && !!message.sdkMessageId && (props.checkpointMessages?.has(message.sdkMessageId) ?? false);
}

let releaseLightboxImage: () => void = () => undefined;

// A tool card's image is a cached object URL, held while the lightbox shows it, since the card's row may unmount meanwhile.
function openLightbox(image: string | ImageBlock): void {
  releaseLightboxImage();
  releaseLightboxImage = typeof image === 'string' ? holdResultImageUrl(image) : () => undefined;
  lightboxImageUrl.value = typeof image === 'string' ? image : imageBlockToDataUrl(image);
}

function closeLightbox(): void {
  releaseLightboxImage();
  releaseLightboxImage = () => undefined;
  lightboxImageUrl.value = null;
}
onUnmounted(() => releaseLightboxImage());

function onScroll(): void {
  engine.onScroll();
  updateSticky();
}

function onUserScrollInput(): void {
  if (sticky.visitingMessageId.value !== null) sticky.setVisitingMessage(null);
}

function onContainerMouseDown(ev: MouseEvent): void {
  if (ev.target === scrollContainer.value) onUserScrollInput();
}

function updateSticky(): void {
  const container = scrollContainer.value;
  const canvas = canvasRef.value;
  if (!container || !canvas) return;
  const stickyEl = stickyRef.value;
  const stickyHeight = stickyEl && sticky.activeMessage.value ? stickyEl.offsetHeight : 0;
  if (stickyHeight > 0) pinHeight.value = stickyHeight;
  sticky.update(container.scrollTop, canvas.offsetTop, stickyHeight);
  updateStickyHeight();
}

function updateStickyHeight(): void {
  const stickyEl = stickyRef.value;
  engine.setStickyHeight(stickyEl && sticky.activeMessage.value ? stickyEl.offsetHeight : 0);
}

let containerResizeObserver: ResizeObserver | null = null;
let stickySlotResizeObserver: ResizeObserver | null = null;

watch(scrollContainer, (container, prev) => {
  if (prev) {
    prev.removeEventListener('scroll', onScroll);
    prev.removeEventListener('wheel', onUserScrollInput);
    prev.removeEventListener('touchstart', onUserScrollInput);
    prev.removeEventListener('keydown', onUserScrollInput);
    prev.removeEventListener('mousedown', onContainerMouseDown);
  }
  if (container) {
    container.addEventListener('scroll', onScroll, { passive: true });
    container.addEventListener('wheel', onUserScrollInput, { passive: true });
    container.addEventListener('touchstart', onUserScrollInput, { passive: true });
    container.addEventListener('keydown', onUserScrollInput, { passive: true });
    container.addEventListener('mousedown', onContainerMouseDown, { passive: true });
    engine.measureContainerWidth();
  }
}, { immediate: true });

watch(canvasRef, (el) => {
  if (el) {
    nextTick(() => engine.forceRebuild());
  }
});

watch(stickyRef, (el, prev) => {
  if (prev && stickySlotResizeObserver) {
    stickySlotResizeObserver.disconnect();
    stickySlotResizeObserver = null;
  }
  if (el) {
    stickySlotResizeObserver = new ResizeObserver(() => updateSticky());
    stickySlotResizeObserver.observe(el);
  }
});

watch(() => sticky.activeMessage.value?.id ?? null, () => updateStickyHeight());

watch(pinShown, () => {
  nextTick(() => updateSticky());
});

onMounted(() => {
  engine.measureContainerWidth();

  initFonts().then(() => {
    engine.forceRebuild();
  });

  const container = scrollContainer.value;
  if (container) {
    listHeight.value = container.clientHeight;
    containerResizeObserver = new ResizeObserver(() => {
      listHeight.value = container.clientHeight;
      invalidateLayoutCache();
      engine.forceRebuild();
    });
    containerResizeObserver.observe(container);
  }
});

onUnmounted(() => {
  engine.destroy();
  containerResizeObserver?.disconnect();
  stickySlotResizeObserver?.disconnect();
  const container = scrollContainer.value;
  if (container) {
    container.removeEventListener('scroll', onScroll);
    container.removeEventListener('wheel', onUserScrollInput);
    container.removeEventListener('touchstart', onUserScrollInput);
    container.removeEventListener('keydown', onUserScrollInput);
    container.removeEventListener('mousedown', onContainerMouseDown);
  }
});
</script>

<template>
  <div
    ref="canvasRef"
    class="relative"
    :style="{ minHeight: engine.frame.value.totalHeight + 'px' }"
  >
    <div
      ref="columnProbe"
      class="chat-column pointer-events-none invisible absolute inset-x-0 top-0 h-0"
      aria-hidden="true"
    />

    <StickyUserHeader
      v-if="sticky.activeMessage.value && pinShown"
      ref="stickyHeaderRef"
      :message="sticky.activeMessage.value"
      :offset="sticky.activeOffset.value"
      :item-index="sticky.activeItemIndex.value"
      :prompt-index="stickyPromptIndex"
      :can-rewind="stickyCanRewind"
      :expanded="isExpanded(sticky.activeMessage.value.id)"
      @rewind="(msg: ChatMessage) => emit('rewind', msg)"
      @open-lightbox="openLightbox"
      @scroll-to-primary="scrollToPrimary"
      @view-context="(idx: number) => emit('viewContext', idx)"
      @toggle-expanded="toggleStickyExpanded"
      @hide-pinned="setPinnedHeaderHidden(true)"
    />

    <VirtualItemWrapper
      v-for="{ item, frameItem } in visibleItems"
      :key="item.id"
      :item="item"
      :top="frameItem.top"
      :arriving="arrivingIds.has(item.id)"
      :can-rewind="item.type === 'user-message' && canRewindTo(item.message)"
      :prompt-index="item.type === 'user-message' ? getPromptIndexForMessage(item.originalMessageIndex) : 0"
      :subagents="subagents"
      :is-pinned-in-sticky="item.type === 'user-message' && item.message.id === pinnedMessageId && pinShown"
      :user-message-expanded="item.type === 'user-message' && isExpanded(item.message.id)"
      @rewind="(msg: ChatMessage) => emit('rewind', msg)"
      @rewind-to-compaction="(entryId: string) => emit('rewindToCompaction', entryId)"
      @expand-subagent="emit('expandSubagent', $event)"
      @view-context="emit('viewContext', $event)"
      @open-lightbox="openLightbox"
      @toggle-user-message-expanded="toggleItemExpanded(item)"
      @mounted="(el: HTMLElement) => engine.onItemMounted(item.id, el)"
      @unmounted="engine.onItemUnmounted(item.id)"
    />

    <ImageLightbox
      :open="lightboxImageUrl !== null"
      :image-url="lightboxImageUrl ?? ''"
      @close="closeLightbox"
    />
  </div>
</template>
