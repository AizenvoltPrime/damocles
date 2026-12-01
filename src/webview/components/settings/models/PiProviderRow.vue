<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { LoaderCircle } from 'lucide-vue-next';
import type { PiProviderView } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { rowStaggerDelay, useSettingsPage } from '../settings-view';
import EndpointLogo from './EndpointLogo.vue';
import { useCredentialStatus } from './provider-status';

// A row of the provider list for one of pi's other providers the user added, marked "From pi".
const props = defineProps<{
  view: PiProviderView;
  /** Saved just now: the row slides in, then its ground flashes once. */
  arrived: boolean;
}>();

const emit = defineEmits<{
  (e: 'manage'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const credentialStatus = useCredentialStatus();
const status = computed(() => credentialStatus(props.view.id));
const manageLabel = computed(() => t('settingsModal.models.actionLabel', { action: t('settingsModal.account.manage'), name: props.view.name }));
const rowDelay = rowStaggerDelay(useSettingsPage().nextIndex());
</script>

<template>
  <li
    class="sm-row relative"
    :class="arrived && 'd-row-arrive d-flash-under after:pointer-events-none after:absolute after:inset-0 after:rounded-8 after:bg-(--d-accent-soft) after:opacity-0 after:content-[\'\']'"
    :style="{ '--sm-row-delay': rowDelay }"
    :data-testid="`pi-provider-row-${view.id}`"
    :data-arrived="arrived ? '' : undefined"
  >
    <div class="sm-row-text flex items-center gap-3">
      <span class="flex size-7 flex-none items-center justify-center rounded-8 border border-(--d-border) bg-(--d-panel) *:size-4">
        <EndpointLogo :provider="view.id" />
      </span>
      <div class="flex min-w-0 flex-col gap-0.5">
        <div class="sm-row-label">
          <span class="wrap-anywhere">{{ view.name }}</span>
          <span
            class="rounded-5 bg-(--d-hover) px-1.5 text-10.5/4 font-medium text-(--d-faint-text)"
            data-testid="pi-provider-origin"
          >{{ t('piProvider.origin') }}</span>
        </div>
        <span
          class="text-12 wrap-anywhere text-(--d-muted)"
          data-testid="pi-provider-meta"
        >{{ rt(view.meta) }}</span>
      </div>
    </div>
    <div class="sm-row-control @max-[28rem]/settings:basis-full @max-[28rem]/settings:justify-start @max-[28rem]/settings:pl-10">
      <div class="sm-account">
        <!-- the live region stays mounted, so each new status is announced; only its content swaps in -->
        <span
          role="status"
          class="flex"
        >
          <span
            v-if="status"
            :key="status.text"
            class="sm-account-status d-swap-in"
            :data-state="status.state"
            data-testid="pi-provider-status"
          >
            <span
              class="sm-account-dot"
              aria-hidden="true"
            />
            {{ status.text }}
            <LoaderCircle
              v-if="status.state === 'busy'"
              class="size-3 d-spinning [--spin-duration:.8s]"
              aria-hidden="true"
            />
          </span>
        </span>
        <button
          type="button"
          class="sm-button"
          :aria-label="manageLabel"
          :data-opener="`piProvider:${view.id}`"
          data-testid="pi-provider-manage"
          @click="emit('manage')"
        >
          {{ t('settingsModal.account.manage') }}
        </button>
      </div>
    </div>
  </li>
</template>
