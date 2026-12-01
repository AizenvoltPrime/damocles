<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { Cpu } from 'lucide-vue-next';
import type { ExtensionProviderView } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { modelFamilyLogo } from '@/components/icons/provider-logos';
import SubPageShell from './SubPageShell.vue';
import ExtensionLogo from './ExtensionLogo.vue';
import ModelChips from './ModelChips.vue';

// A provider an installed pi package registered: read-only, every model in the pickers (docs/custom-models.md "Models from installed pi packages").
defineProps<{ view: ExtensionProviderView }>();

const emit = defineEmits<{
  (e: 'back'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
</script>

<template>
  <SubPageShell
    :title="view.name"
    @back="emit('back')"
  >
    <!-- a package names its provider and models, so each name keeps its own direction -->
    <template #title>
      <bdi>{{ view.name }}</bdi>
    </template>
    <template #logo>
      <span class="flex size-10 flex-none items-center justify-center rounded-10 border border-(--d-border) bg-(--d-panel) *:size-5">
        <ExtensionLogo :provider="view.id" />
      </span>
    </template>
    <template #badge>
      <span
        class="max-w-full truncate rounded-5 bg-[color-mix(in_srgb,var(--d-design-fill)_14%,transparent)] px-1.5 text-10.5/4.5 font-medium text-(--d-design-text)"
        :title="rt(view.badgeTooltip)"
        data-testid="extension-provider-badge"
      >{{ rt(view.badge) }}<span class="sr-only">. {{ rt(view.badgeTooltip) }}</span></span>
    </template>
    <template #meta>
      <p class="flex min-w-0 flex-wrap items-center gap-x-2 text-12 text-(--d-muted)">
        <span class="font-mono">{{ view.id }}</span>
        <span aria-hidden="true">·</span>
        <span>{{ rt(view.meta) }}</span>
      </p>
    </template>
    <template #aside>
      <span
        class="sm-account-status"
        data-state="off"
        role="status"
      >
        <span
          class="sm-account-dot"
          aria-hidden="true"
        />{{ rt(view.status) }}
      </span>
    </template>
    <div class="sm-group-head">
      {{ t('settingsModal.models.endpoint.models') }}
    </div>
    <ul
      :aria-label="t('settingsModal.models.endpoint.models')"
      data-testid="extension-provider-models"
    >
      <li
        v-for="(model, index) in view.models"
        :key="model.id"
        class="d-row-reveal flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--d-border) px-2 py-2.25"
        :style="{ '--reveal-index': index }"
        data-testid="extension-provider-model"
      >
        <span class="flex size-4.5 flex-none items-center justify-center *:size-4">
          <ProviderLogo
            v-if="modelFamilyLogo(model.id)"
            :provider="modelFamilyLogo(model.id)!"
          />
          <Cpu
            v-else
            class="text-(--d-faint)"
            aria-hidden="true"
          />
        </span>
        <span class="flex min-w-0 flex-[1_1_10rem] flex-col">
          <span class="flex min-w-0 flex-wrap items-center gap-1.5 font-medium">
            <span class="wrap-anywhere"><bdi>{{ model.name }}</bdi></span>
            <span
              v-if="model.virtual"
              class="rounded-5 border border-(--d-border2) px-1.25 text-10/4 font-normal text-(--d-faint-text)"
              :title="t('piProvider.virtualTitle')"
              data-testid="extension-model-virtual"
            >{{ t('piProvider.virtual') }}<span class="sr-only">. {{ t('piProvider.virtualTitle') }}</span></span>
          </span>
          <span
            class="truncate font-mono text-11.5 text-(--d-faint-text)"
            :title="model.value"
          >{{ model.value }}</span>
        </span>
        <ModelChips
          :context-window="model.contextWindow"
          :tools="false"
          :vision="false"
          :thinking="false"
          :chat-only="false"
        />
      </li>
    </ul>
  </SubPageShell>
</template>
