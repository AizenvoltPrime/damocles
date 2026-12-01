<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ExtensionProviderView } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { rowStaggerDelay, useSettingsPage } from '../settings-view';
import ExtensionLogo from './ExtensionLogo.vue';

// A read-only row of the provider list for a provider an installed pi package registered.
const props = defineProps<{ view: ExtensionProviderView }>();

const emit = defineEmits<{
  (e: 'view'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const viewLabel = computed(() => t('settingsModal.models.actionLabel', { action: t('piProvider.view'), name: props.view.name }));
const rowDelay = rowStaggerDelay(useSettingsPage().nextIndex());
</script>

<template>
  <li
    class="sm-row"
    :style="{ '--sm-row-delay': rowDelay }"
    :data-testid="`extension-provider-row-${view.id}`"
  >
    <div class="sm-row-text flex items-center gap-3">
      <span class="flex size-7 flex-none items-center justify-center rounded-8 border border-(--d-border) bg-(--d-panel) *:size-4">
        <ExtensionLogo :provider="view.id" />
      </span>
      <div class="flex min-w-0 flex-col gap-0.5">
        <div class="sm-row-label">
          <span class="wrap-anywhere"><bdi>{{ view.name }}</bdi></span>
          <span
            class="max-w-full truncate rounded-5 bg-[color-mix(in_srgb,var(--d-design-fill)_14%,transparent)] px-1.5 text-10.5/4 font-medium text-(--d-design-text)"
            :title="rt(view.badgeTooltip)"
            data-testid="extension-provider-badge"
          >{{ rt(view.badge) }}<span class="sr-only">. {{ rt(view.badgeTooltip) }}</span></span>
        </div>
        <span
          class="text-12 wrap-anywhere text-(--d-muted)"
          data-testid="extension-provider-meta"
        >{{ rt(view.meta) }}</span>
      </div>
    </div>
    <div class="sm-row-control @max-[28rem]/settings:basis-full @max-[28rem]/settings:justify-start @max-[28rem]/settings:pl-10">
      <div class="sm-account">
        <span
          class="sm-account-status"
          data-state="off"
          role="status"
          data-testid="extension-provider-status"
        >
          <span
            class="sm-account-dot"
            aria-hidden="true"
          />{{ rt(view.status) }}
        </span>
        <button
          type="button"
          class="sm-button"
          :aria-label="viewLabel"
          :data-opener="`extension:${view.id}`"
          data-testid="extension-provider-view"
          @click="emit('view')"
        >
          {{ t('piProvider.view') }}
        </button>
      </div>
    </div>
  </li>
</template>
