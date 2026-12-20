<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useResizeObserver } from '@vueuse/core';
import { FileText } from 'lucide-vue-next';
import type { OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';

// A close or quit while PDFs hold filled fields no copy saved: each PDF with its folder or host, Save Copies… focused first.
const props = defineProps<{ request: Extract<OverlayRequest, { kind: 'quitPdfs' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t } = useI18n();

const count = computed(() => props.request.pdfs.length);
const CHOICES = ['cancel', 'discard', 'save'] as const;
const SAVE = 2;
const buttons = computed((): DialogButton[] => [
  { label: t('quitPdfs.cancel'), variant: 'plain', testId: 'quit-pdfs-cancel' },
  { label: t('quitPdfs.discard'), variant: 'plain', testId: 'quit-pdfs-discard' },
  { label: t('quitPdfs.save', count.value), variant: 'fill', testId: 'quit-pdfs-save' },
]);

function choose(index: number): void {
  emit('answer', { kind: 'quitPdfs', choice: CHOICES[index] ?? 'cancel' });
}

// A list that scrolls takes a Tab stop, so the keyboard can scroll it.
const list = ref<HTMLElement | null>(null);
const scrolls = ref(false);
useResizeObserver(list, () => {
  const element = list.value;
  scrolls.value = element !== null && element.scrollHeight > element.clientHeight + 1;
});
</script>

<template>
  <OverlayDialog
    severity="warning"
    :title="t('quitPdfs.title', { n: count }, count)"
    :message="t('quitPdfs.message', count)"
    :buttons="buttons"
    :initial-focus="SAVE"
    :cancel-index="0"
    test-id="quit-pdfs"
    @choose="choose"
  >
    <template #controls>
      <ul
        ref="list"
        data-testid="quit-pdfs-list"
        :aria-label="t('quitPdfs.listLabel')"
        :tabindex="scrolls ? 0 : undefined"
        class="mt-1 flex max-h-38 min-h-14 shrink-0 flex-col overflow-auto rounded-7 border border-(--d-border) bg-(--d-panel) focus-visible:outline-offset-1"
      >
        <li
          v-for="(pdf, index) in request.pdfs"
          :key="index"
          data-testid="quit-pdfs-row"
          class="flex items-start gap-2 px-2.5 py-2 not-first:border-t not-first:border-(--d-border)"
        >
          <FileText
            aria-hidden="true"
            class="mt-0.5 size-3.5 shrink-0 text-(--d-faint)"
          />
          <span class="flex min-w-0 flex-col gap-0.5">
            <span class="text-12 font-semibold wrap-anywhere">{{ pdf.name }}</span>
            <i18n-t
              v-if="pdf.where.kind === 'folder'"
              keypath="quitPdfs.inFolder"
              tag="span"
              scope="global"
              class="text-11.5 wrap-anywhere text-(--d-muted)"
            >
              <!-- An atomic box, so a wrapped path never splits around "in" in right-to-left text. -->
              <template #path>
                <span
                  dir="ltr"
                  class="inline-block max-w-full font-mono break-all"
                >{{ pdf.where.path }}</span>
              </template>
            </i18n-t>
            <span
              v-else
              class="text-11.5 wrap-anywhere text-(--d-muted)"
            >{{ t('quitPdfs.onHost', { host: pdf.where.host }) }}</span>
          </span>
        </li>
      </ul>
    </template>
  </OverlayDialog>
</template>
