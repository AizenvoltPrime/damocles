<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Box, ChevronRight, Plug, Route, SquarePlus, Upload } from 'lucide-vue-next';
import type { SettingsAccountId } from '@shared/settings-sections';
import { ENDPOINT_PRESETS, type BuiltinProviderModels, type EndpointPreset } from '@shared/user-models';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import SubPageShell from './SubPageShell.vue';
import EndpointLogo from './EndpointLogo.vue';
import { PRESET_DEFAULTS } from './endpoint-presets';

const props = defineProps<{
  /** The built-in accounts whose models.json entries core writes (extra models, changes, a route). */
  builtins: readonly { account: SettingsAccountId; name: string; supports: BuiltinProviderModels['supports'] }[];
}>();

// Each built-in card offers the accounts that take what it leads to.
const cards = computed(() => [
  { key: 'builtinModel' as const, accounts: props.builtins.filter((entry) => entry.supports.extras || entry.supports.overrides) },
  { key: 'builtinRoute' as const, accounts: props.builtins.filter((entry) => entry.supports.route) },
].filter((card) => card.accounts.length > 0));

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'preset', preset: EndpointPreset): void;
  (e: 'builtin', account: SettingsAccountId): void;
  (e: 'piProviders'): void;
  (e: 'llamaRouter'): void;
  (e: 'import'): void;
}>();

const { t } = useI18n();

const presetLabel = (preset: EndpointPreset): string => (preset === 'other' ? t('settingsModal.models.chooser.otherAddress') : PRESET_DEFAULTS[preset].name);
</script>

<template>
  <SubPageShell
    :title="t('settingsModal.models.chooser.title')"
    @back="emit('back')"
  >
    <p class="max-w-[40rem] text-12.5 text-(--d-muted) text-pretty">
      {{ t('settingsModal.models.chooser.lede') }}
    </p>
    <slot />
    <!-- One card per source; the server card spans the grid. -->
    <div class="mt-2 grid grid-cols-1 gap-2.5 @min-[34rem]/settings:grid-cols-2 @min-[48rem]/settings:grid-cols-3">
      <section
        class="d-rise col-span-full flex min-w-0 flex-col gap-1.5 rounded-10 border border-(--d-border2) bg-(--d-card) p-3.5"
        :aria-label="t('settingsModal.models.chooser.serverTitle')"
        data-testid="add-model-server-card"
      >
        <h4 class="flex items-center gap-2 text-13 font-semibold">
          <span class="grid size-7 flex-none place-items-center rounded-8 bg-(--d-accent-soft) text-(--d-accent-text)">
            <Plug
              class="size-3.5"
              aria-hidden="true"
            />
          </span>
          {{ t('settingsModal.models.chooser.serverTitle') }}
        </h4>
        <p class="text-12 text-(--d-muted) text-pretty">
          {{ t('settingsModal.models.chooser.serverDesc') }}
        </p>
        <div
          class="mt-1.5 flex flex-wrap gap-1.5"
          role="group"
          :aria-label="t('settingsModal.models.chooser.presets')"
        >
          <button
            v-for="preset in ENDPOINT_PRESETS"
            :key="preset"
            type="button"
            class="d-press inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-4xl border border-(--d-border2) px-2.5 text-12 text-(--d-muted) hover:border-(--d-accent-fill) hover:text-(--d-text) [&_svg]:size-3.5 [&>span:first-child]:size-3.5"
            :data-testid="`add-model-preset-${preset}`"
            @click="emit('preset', preset)"
          >
            <EndpointLogo
              :preset="preset"
              :provider="preset"
            />
            <span class="truncate">{{ presetLabel(preset) }}</span>
          </button>
        </div>
      </section>
      <button
        type="button"
        class="d-rise d-press flex min-w-0 flex-col gap-1.5 rounded-10 border border-(--d-border2) bg-(--d-card) p-3.5 text-left hover:border-(--d-accent-fill)"
        data-opener="piProviders"
        data-testid="add-model-pi-provider-card"
        @click="emit('piProviders')"
      >
        <span class="flex w-full items-center gap-2 text-13 font-semibold">
          <span class="grid size-7 flex-none place-items-center rounded-8 bg-(--d-accent-soft) text-(--d-accent-text)">
            <Box
              class="size-3.5"
              aria-hidden="true"
            />
          </span>
          <span class="flex-1">{{ t('settingsModal.models.chooser.piProviderTitle') }}</span>
          <ChevronRight
            class="size-3.5 text-(--d-faint)"
            aria-hidden="true"
          />
        </span>
        <span class="text-12 text-(--d-muted) text-pretty">{{ t('settingsModal.models.chooser.piProviderDesc') }}</span>
      </button>
      <button
        type="button"
        class="d-rise d-press flex min-w-0 flex-col gap-1.5 rounded-10 border border-(--d-border2) bg-(--d-card) p-3.5 text-left hover:border-(--d-accent-fill)"
        data-testid="add-model-llama-router-card"
        @click="emit('llamaRouter')"
      >
        <span class="flex w-full items-center gap-2 text-13 font-semibold">
          <span class="grid size-7 flex-none place-items-center rounded-8 bg-(--d-accent-soft) *:size-3.5">
            <EndpointLogo
              preset="llamacpp"
              provider="llamacpp"
            />
          </span>
          <span class="flex-1">{{ t('settingsModal.models.chooser.llamaRouterTitle') }}</span>
          <ChevronRight
            class="size-3.5 text-(--d-faint)"
            aria-hidden="true"
          />
        </span>
        <span class="text-12 text-(--d-muted) text-pretty">{{ t('settingsModal.models.chooser.llamaRouterDesc') }}</span>
      </button>
      <section
        v-for="card in cards"
        :key="card.key"
        class="d-rise flex min-w-0 flex-col gap-1.5 rounded-10 border bg-(--d-card) p-3.5"
        :class="card.key === 'builtinRoute' ? 'border-[color-mix(in_srgb,var(--d-warning-fill)_40%,var(--d-border2))]' : 'border-(--d-border2)'"
        :aria-label="t(`settingsModal.models.chooser.${card.key}Title`)"
        :data-testid="`add-model-${card.key}-card`"
      >
        <h4 class="flex items-center gap-2 text-13 font-semibold">
          <span
            class="grid size-7 flex-none place-items-center rounded-8"
            :class="card.key === 'builtinRoute' ? 'bg-[color-mix(in_srgb,var(--d-warning-fill)_14%,transparent)] text-(--d-warning-text)' : 'bg-(--d-accent-soft) text-(--d-accent-text)'"
          >
            <Route
              v-if="card.key === 'builtinRoute'"
              class="size-3.5"
              aria-hidden="true"
            />
            <SquarePlus
              v-else
              class="size-3.5"
              aria-hidden="true"
            />
          </span>
          {{ t(`settingsModal.models.chooser.${card.key}Title`) }}
        </h4>
        <p class="text-12 text-(--d-muted) text-pretty">
          {{ t(`settingsModal.models.chooser.${card.key}Desc`) }}
        </p>
        <div class="mt-1.5 flex flex-wrap gap-1.5">
          <button
            v-for="builtin in card.accounts"
            :key="builtin.account"
            type="button"
            class="d-press inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-4xl border border-(--d-border2) px-2.5 text-12 text-(--d-muted) hover:border-(--d-accent-fill) hover:text-(--d-text)"
            :data-testid="`add-model-${card.key}-${builtin.account}`"
            @click="emit('builtin', builtin.account)"
          >
            <ProviderLogo
              :provider="builtin.account"
              class="size-3.5"
            />
            <span class="truncate">{{ builtin.name }}</span>
          </button>
        </div>
      </section>
      <button
        type="button"
        class="d-rise d-press flex min-w-0 flex-col gap-1.5 rounded-10 border border-(--d-border2) bg-(--d-card) p-3.5 text-left hover:border-(--d-accent-fill)"
        data-testid="add-model-import-card"
        @click="emit('import')"
      >
        <span class="flex w-full items-center gap-2 text-13 font-semibold">
          <span class="grid size-7 flex-none place-items-center rounded-8 bg-(--d-accent-soft) text-(--d-accent-text)">
            <Upload
              class="size-3.5"
              aria-hidden="true"
            />
          </span>
          <span class="flex-1">{{ t('settingsModal.models.chooser.importTitle') }}</span>
          <ChevronRight
            class="size-3.5 text-(--d-faint)"
            aria-hidden="true"
          />
        </span>
        <span class="text-12 text-(--d-muted) text-pretty">{{ t('settingsModal.models.chooser.importDesc') }}</span>
      </button>
    </div>
    <p class="sm-hint mt-2">
      {{ t('settingsModal.models.chooser.footer') }}
    </p>
  </SubPageShell>
</template>
