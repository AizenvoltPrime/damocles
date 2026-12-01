<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { tokenCount } from './endpoint-presets';

// Each chip shows a fact core or the form holds; `chatOnly` only where the server reported no tool calling.
const props = defineProps<{
  contextWindow?: number | undefined;
  tools: boolean;
  vision: boolean;
  thinking: boolean;
  chatOnly: boolean;
  unpriced?: boolean;
  alreadyAdded?: boolean;
}>();

const { t, locale } = useI18n();

const contextText = computed(() => (props.contextWindow !== undefined && Number.isFinite(props.contextWindow) && props.contextWindow > 0
  ? t('settingsModal.models.endpoint.contextChip', { n: tokenCount(props.contextWindow, t, locale.value) })
  : undefined));

const CHIP = 'max-w-full truncate rounded-5 px-1.5 text-10.5/4';
const PLAIN = `${CHIP} bg-(--d-hover) text-(--d-muted)`;
const WARNING = `${CHIP} bg-[color-mix(in_srgb,var(--d-warning-fill)_14%,transparent)] text-(--d-warning-text)`;
</script>

<template>
  <span
    class="flex min-w-0 max-w-full flex-wrap gap-1"
    data-testid="model-chips"
  >
    <span
      v-if="contextText"
      :class="PLAIN"
      :title="contextText"
    >{{ contextText }}</span>
    <span
      v-if="tools"
      :class="PLAIN"
    >{{ t('settingsModal.models.endpoint.tools') }}</span>
    <span
      v-if="vision"
      :class="PLAIN"
    >{{ t('settingsModal.models.endpoint.vision') }}</span>
    <span
      v-if="thinking"
      :class="PLAIN"
    >{{ t('settingsModal.models.endpoint.thinking') }}</span>
    <span
      v-if="chatOnly"
      :class="WARNING"
      :title="t('settingsModal.models.endpoint.chatOnlyNote')"
      data-testid="model-chip-chat-only"
    >{{ t('settingsModal.models.endpoint.chatOnly') }}</span>
    <span
      v-if="unpriced"
      :class="WARNING"
      :title="t('settingsModal.models.endpoint.unpricedTitle')"
    >{{ t('settingsModal.models.endpoint.unpriced') }}</span>
    <span
      v-if="alreadyAdded"
      :class="`${CHIP} bg-[color-mix(in_srgb,var(--d-success-fill)_14%,transparent)] text-(--d-success-text)`"
    >{{ t('settingsModal.models.endpoint.alreadyAdded') }}</span>
  </span>
</template>
