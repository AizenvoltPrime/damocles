<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { LoaderCircle } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import type { PiProviderView } from '@shared/user-models';
import CustomProviderAuthPanel from '@/components/CustomProviderAuthPanel.vue';
import SubPageShell from './SubPageShell.vue';
import EndpointLogo from './EndpointLogo.vue';
import ProviderModelsList from './ProviderModelsList.vue';
import { useCredentialStatus } from './provider-status';
import { useSettingsLeaveScope } from '../leave-guard';

// One of pi's other providers: its account, then the models of its catalog that show in the pickers.
const props = defineProps<{
  view: PiProviderView;
  /** The back link's text when the page was opened from the chooser. */
  back?: string | undefined;
}>();

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'saved', saved: LocalizedText | undefined): void;
}>();

const { t } = useI18n();
const credentialStatus = useCredentialStatus();
const status = computed(() => credentialStatus(props.view.id));
const leavePage = useSettingsLeaveScope();
</script>

<template>
  <SubPageShell
    :title="view.name"
    :back="back"
    @back="leavePage(() => emit('back'))"
  >
    <template #logo>
      <span class="flex size-10 flex-none items-center justify-center rounded-10 border border-(--d-border) bg-(--d-panel) *:size-6">
        <EndpointLogo :provider="view.id" />
      </span>
    </template>
    <template #badge>
      <span
        class="rounded-5 bg-(--d-hover) px-1.5 text-10.5/4.5 font-medium text-(--d-faint-text)"
        data-testid="pi-provider-origin"
      >{{ t('piProvider.origin') }}</span>
    </template>
    <template #meta>
      <p class="flex min-w-0 flex-wrap items-center gap-x-2 text-12 text-(--d-muted)">
        <span class="font-mono">{{ view.id }}</span>
        <span aria-hidden="true">·</span>
        <span>{{ t('settingsModal.models.endpoint.modelCount', { n: view.total }, view.total) }}</span>
      </p>
    </template>
    <template #aside>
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
    </template>
    <div class="sm-group-head">
      {{ t('piProvider.account') }}
    </div>
    <CustomProviderAuthPanel
      :id="`settings-account-${view.id}`"
      :provider="view.id"
      :pi-provider="view"
    />
    <!-- a save keeps the page and its saved line (WCAG 3.2.5); the list shows the new row once the user goes back -->
    <ProviderModelsList
      :provider="view.id"
      :provider-name="view.name"
      @saved="(saved) => emit('saved', saved)"
    />
  </SubPageShell>
</template>
