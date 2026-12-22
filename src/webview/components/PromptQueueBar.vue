<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronLeft, ChevronRight } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { usePromptQueueStore } from '@/stores/usePromptQueueStore';

// Says that more prompts wait behind the card under it and moves between them. It answers nothing, so it is never held.
const emit = defineEmits<{
  /** The bar left while it held focus; the page hands focus on. */
  (e: 'release-focus'): void;
}>();

const { t } = useI18n();
const queue = usePromptQueueStore();
const barRef = ref<HTMLElement | null>(null);

function releaseFocus(): void {
  if (barRef.value?.contains(document.activeElement)) emit('release-focus');
}
// Both run before the bar's DOM changes, so focus is still inside a bar that is leaving.
watch(() => queue.total > 1, releaseFocus, { flush: 'pre' });
onBeforeUnmount(releaseFocus);

const STEPS = [
  { by: -1, label: 'prompts.queue.previous', icon: ChevronLeft },
  { by: 1, label: 'prompts.queue.next', icon: ChevronRight },
] as const;
</script>

<template>
  <!-- The live region is mounted before its text: one inserted together with its text is often not announced. -->
  <p
    role="status"
    class="sr-only"
    data-testid="prompt-queue-status"
  >
    {{ queue.total > 1 ? t('prompts.queue.announcement', { position: queue.position, total: queue.total }) : '' }}
  </p>
  <div
    v-if="queue.total > 1"
    ref="barRef"
    role="group"
    :aria-label="t('prompts.queue.label')"
    class="flex h-7 items-center gap-0.5 rounded-10 border border-(--d-border) bg-(--d-card) ps-3 pe-0.5 text-(--d-text)"
    data-prompt-queue
    data-trusted
    data-testid="prompt-queue"
  >
    <span class="min-w-0 flex-1 truncate text-11.5 font-medium text-(--d-muted) tabular-nums">{{ t('prompts.queue.position', { position: queue.position, total: queue.total }) }}</span>
    <Button
      v-for="{ by, label, icon } in STEPS"
      :key="label"
      type="button"
      variant="ghost"
      class="size-6 rounded-7 p-0 text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 [&_svg]:size-3.5"
      :aria-label="t(label)"
      :title="t(label)"
      @click="queue.step(by)"
    >
      <component
        :is="icon"
        aria-hidden="true"
      />
    </Button>
  </div>
</template>
