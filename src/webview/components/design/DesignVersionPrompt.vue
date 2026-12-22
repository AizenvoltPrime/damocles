<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ListboxItem, ListboxRoot } from 'reka-ui';
import { GitCompareArrows } from 'lucide-vue-next';
import DockPromptOptions from '../DockPromptOptions.vue';
import DesignChangeList from './DesignChangeList.vue';
import { useDesignStore, type DesignVersionPromptView } from '@/stores/useDesignStore';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useDockPromptDigits } from '@/composables/useDockPrompt';
import { useAttentionCard } from '@/composables/useAttention';
import { useDockCardVisibility } from '@/composables/useDockCardVisibility';
import TrustedCheckingNote from '../TrustedCheckingNote.vue';

type Choice = 'replan' | 'finishFirst';

// The version pause (PD-29): the design changed after the plan's approval, and the answer decides how the run starts.
const props = defineProps<{
  /** The dock shows this request now; false draws nothing. */
  visible: boolean;
  request: DesignVersionPromptView;
}>();

const { t } = useI18n();
const store = useDesignStore();
const { postMessage } = usePlatformBridge();

const cardRef = ref<HTMLElement | null>(null);
useAttentionCard(cardRef);
const { isVisible, explain, refuse } = useDockCardVisibility(cardRef, 'designVersion', () => props.request.promptId);

// An approval made before the design's first version recorded none, which core sends as version 0.
const approvedLine = computed(() => {
  const from = props.request.fromVersion;
  return from > 0 ? t('design.versionPrompt.approvedAgainst', { version: from }) : t('design.versionPrompt.approvedUnversioned');
});
const nowLine = computed(() => t(props.request.changes.length > 0 ? 'design.versionPrompt.nowList' : 'design.versionPrompt.now', { version: props.request.toVersion }));

const choices = computed<{ value: Choice; label: string }[]>(() => {
  const from = props.request.fromVersion;
  return [
    { value: 'replan', label: t('design.versionPrompt.replan') },
    { value: 'finishFirst', label: from > 0 ? t('design.versionPrompt.finishFirst', { version: from }) : t('design.versionPrompt.finishFirstUnversioned') },
  ];
});
const selected = ref<Choice>('replan');

function answer(choice: Choice): void {
  const { promptId } = props.request;
  postMessage({ type: 'resolveDesignVersionDecision', promptId, choice });
  store.removeVersionPrompt(promptId);
}

useDockPromptDigits(cardRef, (digit) => {
  const choice = choices.value[digit - 1];
  if (!choice) return false;
  answer(choice.value);
  return true;
}, refuse);
</script>

<template>
  <div
    v-if="visible"
    class="d-dock-shadow rounded-14"
    data-trusted
  >
    <!-- One bounded element that scrolls inside itself, so the whole card always fits the page. -->
    <div
      ref="cardRef"
      class="max-h-[70dvh] overflow-x-hidden overflow-y-auto rounded-14 border border-[color-mix(in_srgb,var(--d-design-fill)_45%,var(--d-border))] bg-(--d-card) text-(--d-text) [--attention-ring:var(--d-design-fill)]"
      role="region"
      :aria-label="t('design.versionPrompt.title')"
      data-dock-prompt
      data-trusted
      data-testid="design-version-card"
      :data-design-id="request.designId"
      :data-from-version="request.fromVersion"
      :data-to-version="request.toVersion"
    >
      <div class="flex items-center gap-2.5 border-b border-(--d-border) bg-linear-to-b from-[color-mix(in_srgb,var(--d-design-fill)_12%,transparent)] to-transparent px-3 py-2">
        <span
          class="d-ring [--tone:var(--d-design-fill)] flex size-6.5 flex-none items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--d-design-fill)_16%,transparent)] text-(--d-design)"
          aria-hidden="true"
        >
          <GitCompareArrows class="size-3.5" />
        </span>
        <div class="min-w-0 flex-1 font-semibold text-pretty">
          {{ t('design.versionPrompt.title') }}
        </div>
      </div>

      <div class="px-3.5 pt-2.5 pb-1 text-12.5">
        <p
          class="text-pretty text-(--d-muted)"
          data-testid="design-version-body"
        >
          {{ `${approvedLine} ${nowLine}` }}
        </p>
        <!-- Scrolls when long; focusable so a keyboard user can scroll it too. -->
        <div
          v-if="request.changes.length > 0"
          class="mt-1.5 max-h-30 overflow-y-auto rounded-md focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-(--d-design-fill)"
          role="region"
          :aria-label="t('design.versionPrompt.changes', { version: request.toVersion })"
          tabindex="0"
          data-testid="design-version-changes"
        >
          <DesignChangeList :changes="request.changes" />
        </div>
      </div>

      <div class="px-1.5 pt-1 pb-1.5">
        <ListboxRoot
          v-model="selected"
          class="flex flex-col focus-visible:outline-hidden"
          orientation="vertical"
        >
          <DockPromptOptions
            :aria-label="t('design.versionPrompt.title')"
            :aria-disabled="!isVisible || undefined"
          >
            <ListboxItem
              v-for="(option, index) in choices"
              :key="option.value"
              :value="option.value"
              class="group flex items-center gap-2.5 rounded-9 px-2.5 py-1.25 transition-colors focus-visible:outline-hidden data-highlighted:bg-[color-mix(in_srgb,var(--d-design-fill)_14%,transparent)] data-highlighted:text-(--d-design-text)"
              :data-testid="`design-version-${option.value}`"
              @select="answer(option.value)"
            >
              <span
                class="flex size-5 flex-none items-center justify-center rounded-md border border-(--d-border2) font-mono text-11 group-data-highlighted:border-(--d-design-fill)"
                aria-hidden="true"
              >{{ index + 1 }}</span>
              <span class="min-w-0 flex-1 truncate font-medium">{{ option.label }}</span>
            </ListboxItem>
          </DockPromptOptions>
        </ListboxRoot>
      </div>
      <TrustedCheckingNote
        overlay
        class="bottom-0"
        :shown="explain"
        :text="t('trusted.checkingVisible')"
      />
    </div>
  </div>
</template>
