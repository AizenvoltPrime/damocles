<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleAlert, Cpu, LoaderCircle, Moon, RefreshCw } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import type { LlamaModelState, LlamaRouterModelView } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { modelFamilyLogo } from '@/components/icons/provider-logos';
import LlamaProgress from './LlamaProgress.vue';

// One model of a llama.cpp router: core's state line, and the one action its state takes.
const props = defineProps<{
  model: LlamaRouterModelView;
  index: number;
  /** An action on this model was sent and core has not published since. */
  pending: boolean;
}>();

const emit = defineEmits<{
  (e: 'load'): void;
  (e: 'unload'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();

// Unload is also Cancel while loading; Retry loads again.
const ACTIONS: Readonly<Record<LlamaModelState, { key: 'load' | 'unload' | 'retry' | 'cancel'; emits: 'load' | 'unload' }>> = {
  unloaded: { key: 'load', emits: 'load' },
  loading: { key: 'cancel', emits: 'unload' },
  loaded: { key: 'unload', emits: 'unload' },
  sleeping: { key: 'unload', emits: 'unload' },
  failed: { key: 'retry', emits: 'load' },
};
const TONE: Readonly<Record<LlamaModelState, string>> = {
  unloaded: 'text-(--d-faint-text)',
  loading: 'text-(--d-accent-text)',
  loaded: 'text-(--d-success-text)',
  sleeping: 'text-(--d-info-text)',
  failed: 'text-(--d-danger-text)',
};

const action = computed(() => ACTIONS[props.model.state]);
const actionText = computed(() => t(`settingsModal.models.llama.${action.value.key}`));
const logo = computed(() => modelFamilyLogo(props.model.id));

// A model that turns Loaded while the page shows it pops its dot once (design.md Motion, llama.cpp state dot).
const arrived = ref(false);
// What the row's live region says: each change of state once, never the load percent, which the bar's value carries.
const changed = ref<{ state: LlamaModelState; text: LocalizedText } | null>(null);
watch(() => props.model.state, (next, previous) => {
  arrived.value = next === 'loaded' && previous !== 'loaded';
  changed.value = { state: next, text: props.model.stateText };
});
const announced = computed(() => {
  const shown = changed.value;
  if (shown === null) return '';
  return shown.state === 'loading'
    ? t('settingsModal.models.llama.loadingLabel', { name: props.model.name })
    : t('settingsModal.models.llama.stateChanged', { name: props.model.name, state: rt(shown.text) });
});

function act(): void {
  if (props.pending) return;
  if (action.value.emits === 'load') emit('load');
  else emit('unload');
}
</script>

<template>
  <li
    class="sm-row relative gap-y-2"
    :style="{ '--sm-row-delay': `${Math.min(index, 8) * 30}ms` }"
    :data-state="model.state"
    :data-model="model.id"
    data-testid="llama-model-row"
  >
    <div class="sm-row-text flex items-center gap-3">
      <span class="flex size-7 flex-none items-center justify-center rounded-8 border border-(--d-border) bg-(--d-panel) *:size-4">
        <ProviderLogo
          v-if="logo"
          :provider="logo"
        />
        <Cpu
          v-else
          class="text-(--d-faint)"
          aria-hidden="true"
        />
      </span>
      <div class="flex min-w-0 flex-col gap-0.5">
        <div
          class="sm-row-label wrap-anywhere"
          :class="model.state === 'failed' && 'text-(--d-muted)'"
        >
          {{ model.name }}
        </div>
        <div class="text-12 wrap-anywhere text-(--d-muted)">
          {{ rt(model.meta) }}
        </div>
      </div>
    </div>
    <div class="ml-auto flex min-h-7.5 min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1.5 @max-[28rem]/settings:ml-0 @max-[28rem]/settings:basis-full @max-[28rem]/settings:justify-start @max-[28rem]/settings:pl-10">
      <span
        class="sr-only"
        role="status"
        data-testid="llama-model-announce"
      >{{ announced }}</span>
      <span
        :key="model.state"
        class="d-swap-in flex min-w-0 items-center gap-1.5 text-12"
        :class="TONE[model.state]"
        :title="model.stateTooltip ? rt(model.stateTooltip) : undefined"
        data-testid="llama-model-state"
      >
        <LoaderCircle
          v-if="model.state === 'loading'"
          class="d-spinning size-3.5"
          aria-hidden="true"
        />
        <Moon
          v-else-if="model.state === 'sleeping'"
          class="size-3.5"
          aria-hidden="true"
        />
        <CircleAlert
          v-else-if="model.state === 'failed'"
          class="size-3.5"
          aria-hidden="true"
        />
        <span
          v-else
          class="size-1.75 flex-none rounded-9 bg-current"
          :class="arrived && 'd-badge-pop'"
          aria-hidden="true"
        />
        <span class="wrap-anywhere">{{ rt(model.stateText) }}</span>
        <span
          v-if="model.stateTooltip"
          class="sr-only"
        >{{ rt(model.stateTooltip) }}</span>
      </span>
      <button
        type="button"
        class="sm-button min-w-19"
        :aria-label="t('settingsModal.models.actionLabel', { action: actionText, name: model.name })"
        :aria-disabled="pending ? 'true' : undefined"
        :data-action="action.key"
        data-testid="llama-model-action"
        @click="act"
      >
        <LoaderCircle
          v-if="pending"
          class="d-spinning size-3.5"
          aria-hidden="true"
        />
        <RefreshCw
          v-else-if="action.key === 'retry'"
          class="size-3.5"
          aria-hidden="true"
        />
        {{ actionText }}
      </button>
    </div>
    <div
      v-if="model.state === 'loading'"
      class="d-tuck-in basis-full pl-10 @max-[28rem]/settings:pl-0"
    >
      <LlamaProgress
        :value="model.progress"
        :label="t('settingsModal.models.llama.loadingLabel', { name: model.name })"
      />
    </div>
  </li>
</template>
