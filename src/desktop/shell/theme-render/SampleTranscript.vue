<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef } from 'vue';
import type { ChatMessage } from '@shared/types/session';
import VirtualItemWrapper from '@/components/VirtualItemWrapper.vue';
import ComposerStatusStrip from '@/components/composer/ComposerStatusStrip.vue';
import { ArrowUp, AtSign, Folder, GitBranch, Paperclip } from 'lucide-vue-next';
import { SAMPLE_DRAFT, SAMPLE_SELECTED_NAME, SAMPLE_SELECTED_TITLE, SAMPLE_STATS } from './sample-window';
import { useVirtualizedMessages } from '@/composables/useVirtualizedMessages';
import { getGap } from '@/composables/useScrollEngine';

// The sample chat in the chat view's own rows, built from its messages as the chat view builds them and stacked from their
// measured heights with the list's gaps, over the dock's status strip and message box. Nothing scrolls, streams or arrives.
const props = defineProps<{ messages: readonly ChatMessage[] }>();

const { items } = useVirtualizedMessages({
  messages: shallowRef([...props.messages]),
  compactMarkers: shallowRef(undefined),
  cacheMissNotices: shallowRef(undefined),
  compactionAbortedNotices: shallowRef(undefined),
  thinkingDroppedNotices: shallowRef(undefined),
  streamingMessageId: shallowRef(null),
});

// px by item id, from each row's box
const heights = shallowRef<Readonly<Record<string, number>>>({});
const rows = new Map<Element, string>();
const observer = new ResizeObserver((entries) => {
  const next = { ...heights.value };
  for (const entry of entries) {
    const id = rows.get(entry.target);
    if (id !== undefined) next[id] = (entry.target as HTMLElement).offsetHeight;
  }
  heights.value = next;
});
onBeforeUnmount(() => observer.disconnect());

const CONTROLS = [{ part: 'mention', icon: AtSign }, { part: 'attach', icon: Paperclip }] as const;

function measure(id: string, element: HTMLElement): void {
  rows.set(element, id);
  observer.observe(element);
}

const frame = computed(() => {
  let bottom = 0;
  const tops = items.value.map((item, index) => {
    const previous = items.value[index - 1];
    const top = previous ? bottom + getGap(previous, item) : 0;
    bottom = top + (heights.value[item.id] ?? 0);
    return top;
  });
  return { tops, height: bottom };
});
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col overflow-hidden bg-(--d-pane-chat) text-(--d-text)">
    <!-- The chat header's surface (h-11.5, header background, bottom border), which the chat gutter's top cell continues, with
         ChatHeader.vue's clip box and chatChrome scope root around the sample chat's title and its place line, a safety mark. -->
    <div
      aria-hidden="true"
      class="flex h-11.5 shrink-0 items-center border-b border-(--d-border) bg-(--d-pane-chat-header) ps-3 pe-2.5 text-(--d-text)"
    >
      <div class="header-box flex h-full min-w-0 flex-1 overflow-clip">
        <div
          class="grid h-full min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] grid-rows-[minmax(0,1fr)_--spacing(5)_auto_minmax(0,1fr)] items-center gap-x-2.5 ps-1"
          data-theme-scope="chatChrome"
        >
          <div
            class="col-start-1 row-start-2 flex min-w-0 items-center gap-2"
            data-chat-state="idle"
          >
            <div
              class="truncate text-13.5/5 font-semibold tracking-[-.005em]"
              data-part="title"
            >
              {{ SAMPLE_SELECTED_TITLE }}
            </div>
          </div>
          <div
            class="col-start-1 row-start-3 flex min-w-0 items-center gap-1.5 text-11.5/4 font-normal text-(--d-faint)"
            data-trusted-mark
            data-testid="sample-chat-place"
          >
            <span class="inline-flex min-w-0 items-center gap-1">
              <Folder class="size-2.75 shrink-0" />
              <span class="truncate">{{ SAMPLE_SELECTED_NAME }}</span>
            </span>
            <span class="flex min-w-0 items-center gap-1 font-mono">
              <GitBranch class="size-2.75 shrink-0" />
              <span class="truncate">main</span>
            </span>
          </div>
        </div>
      </div>
    </div>
    <div class="min-h-0 flex-1 overflow-hidden pt-4">
      <div
        class="relative"
        data-testid="sample-transcript"
        :style="{ minHeight: `${frame.height}px` }"
      >
        <VirtualItemWrapper
          v-for="(item, index) in items"
          :key="item.id"
          :item="item"
          :top="frame.tops[index] ?? 0"
          :arriving="false"
          :can-rewind="false"
          :prompt-index="item.message.promptIndex ?? 0"
          @mounted="measure(item.id, $event)"
        />
      </div>
    </div>
    <!-- The dock's status strip and message box, spaced as App.vue's chat dock spaces them, with ChatInput.vue's boxes, the
         chatChrome scope roots around the mention and attach buttons, and the send button's box, which is no root. -->
    <div class="shrink-0 pt-2 pb-3.5">
      <div class="chat-column flex flex-col gap-2">
        <ComposerStatusStrip :stats="SAMPLE_STATS" />
        <div
          aria-hidden="true"
          class="rounded-2xl border border-(--d-border2) bg-(--surface-input) shadow-[0_1px_2px_rgb(0_0_0/.15)]"
          data-testid="sample-composer"
        >
          <div class="px-3.5 pt-3 pb-1.5 text-13.5/draft text-(--d-text)">
            {{ SAMPLE_DRAFT }}
          </div>
          <div class="flex flex-wrap items-center gap-1 px-2 pt-1.5 pb-2">
            <span
              v-for="control in CONTROLS"
              :key="control.part"
              class="control-box flex flex-none size-7 overflow-clip"
            >
              <span
                class="flex size-full"
                data-theme-scope="chatChrome"
              >
                <button
                  type="button"
                  tabindex="-1"
                  class="d-tool-btn size-7 min-w-7 rounded-full px-0"
                  :data-part="control.part"
                >
                  <component
                    :is="control.icon"
                    class="size-3.5"
                  />
                </button>
              </span>
            </span>
            <span
              class="control-box ms-auto flex flex-none size-8 overflow-clip rounded-10 shadow-[0_4px_14px_var(--d-accent-soft)]"
              data-testid="sample-send-box"
            >
              <button
                type="button"
                tabindex="-1"
                class="d-press flex size-8 shrink-0 items-center justify-center rounded-10 bg-(--d-accent-fill) text-(--d-on-accent)"
              >
                <ArrowUp class="size-4" />
              </button>
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
