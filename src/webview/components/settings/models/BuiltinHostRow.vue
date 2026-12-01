<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { BuiltinProviderModels } from '@shared/user-models';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { rowStaggerDelay, useSettingsPage } from '../settings-view';
import RoutedChip from './RoutedChip.vue';

// A built-in provider of a host's own list, which adds, changes or routes its models; its sign-in and key stay on the User tab.
const props = defineProps<{
  entry: BuiltinProviderModels;
  name: string;
}>();

const emit = defineEmits<{
  (e: 'manage'): void;
}>();

const { t } = useI18n();
const meta = computed(() => {
  const extras = props.entry.extras.length;
  const changed = props.entry.overrides.length;
  return [
    extras > 0 ? t('settingsModal.models.builtin.extraCount', { n: extras }, extras) : undefined,
    changed > 0 ? t('settingsModal.models.builtin.changedCount', { n: changed }, changed) : undefined,
  ].filter((part) => part !== undefined).join(' · ');
});
const manageLabel = computed(() => t('settingsModal.models.actionLabel', { action: t('settingsModal.account.manage'), name: props.name }));
const rowDelay = rowStaggerDelay(useSettingsPage().nextIndex());
</script>

<template>
  <li
    class="sm-row"
    :style="{ '--sm-row-delay': rowDelay }"
    :data-testid="`host-builtin-row-${entry.account}`"
  >
    <div class="sm-row-text flex items-center gap-3">
      <span class="flex size-7 flex-none items-center justify-center rounded-8 border border-(--d-border) bg-(--d-panel) *:size-4">
        <ProviderLogo :provider="entry.account" />
      </span>
      <div class="flex min-w-0 flex-col gap-0.5">
        <div class="sm-row-label">
          <span class="wrap-anywhere">{{ name }}</span>
          <RoutedChip
            v-if="entry.route"
            :host-port="entry.route.hostPort"
            :url="entry.route.baseUrl"
          />
        </div>
        <span
          v-if="meta !== ''"
          class="text-12 wrap-anywhere text-(--d-muted)"
          data-testid="host-builtin-meta"
        >{{ meta }}</span>
      </div>
    </div>
    <div class="sm-row-control @max-[28rem]/settings:basis-full @max-[28rem]/settings:justify-start @max-[28rem]/settings:pl-10">
      <button
        type="button"
        class="sm-button"
        :aria-label="manageLabel"
        :data-opener="`builtin:${entry.account}`"
        data-testid="host-builtin-manage"
        @click="emit('manage')"
      >
        {{ t('settingsModal.account.manage') }}
      </button>
    </div>
  </li>
</template>
