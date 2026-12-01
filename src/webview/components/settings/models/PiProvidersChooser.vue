<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { ChevronRight, CircleAlert, KeyRound, LogIn, RefreshCw, Search, Terminal, X } from 'lucide-vue-next';
import type { PiProviderView } from '@shared/user-models';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useLocalizedText } from '@/composables/useLocalizedText';
import SubPageShell from './SubPageShell.vue';
import EndpointLogo from './EndpointLogo.vue';

// The chooser over pi's providers that have no row yet: search, then one card per provider.
const props = defineProps<{
  /** The provider whose page the user came back from: its card takes focus instead of the heading. */
  returnTo?: string | undefined;
}>();

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'pick', providerId: string): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const { userModels } = storeToRefs(useSettingsStore());
const { postMessage } = usePlatformBridge();

// Held by the section, so a return from a provider page finds the search the user left.
const query = defineModel<string>('query', { default: '' });
const searchId = useId();
const searchInput = ref<HTMLInputElement | null>(null);

const unlisted = computed<PiProviderView[]>(() => (userModels.value?.piProviders ?? []).filter((view) => !view.listed));
const terms = computed(() => query.value.trim().toLowerCase().split(/\s+/).filter((term) => term !== ''));
const shown = computed(() => unlisted.value.filter((view) => {
  const hay = `${view.name} ${view.id}`.toLowerCase();
  return terms.value.every((term) => hay.includes(term));
}));

// "Try again" asks core for the whole state again; its answer replaces the error or keeps it.
const retrying = ref(false);
watch(userModels, () => {
  retrying.value = false;
});

function retry(): void {
  if (retrying.value) return;
  retrying.value = true;
  postMessage({ type: 'requestUserModels' });
}

onMounted(() => {
  if (props.returnTo === undefined) return;
  // a provider that gained a row meanwhile has no card any more, so the heading takes focus
  const card = document.querySelector<HTMLElement>(`[data-testid="pi-provider-choice-${CSS.escape(props.returnTo)}"]`);
  (card ?? document.querySelector<HTMLElement>('[data-testid="accounts-sub-page"] h3'))?.focus();
});

async function clearSearch(): Promise<void> {
  query.value = '';
  await nextTick();
  searchInput.value?.focus();
}

// Escape empties a typed search here; on an empty field it goes on to the modal, which closes.
function onSearchEscape(event: KeyboardEvent): void {
  if (query.value === '') return;
  event.stopPropagation();
  event.preventDefault();
  query.value = '';
}

const SKELETON_NAMES: readonly string[] = ['w-24', 'w-30', 'w-20', 'w-32', 'w-26', 'w-22'];
const CARD_STAGGER_MS = 30;
const BADGE = 'inline-flex items-center gap-1 rounded-5 bg-(--d-hover) px-1.5 text-10.5/4.5 font-medium text-(--d-faint-text) [&_svg]:size-2.75';
</script>

<template>
  <SubPageShell
    :title="t('piProvider.chooser.title')"
    :focus-heading="returnTo === undefined"
    @back="emit('back')"
  >
    <p class="max-w-[40rem] text-12.5 text-(--d-muted) text-pretty">
      {{ t('settingsModal.models.chooser.piProviderDesc') }}
    </p>
    <div class="sm-input sm-input-fill relative mt-1 max-w-md">
      <Search
        class="size-3.5 flex-none text-(--d-faint)"
        aria-hidden="true"
      />
      <label
        :for="searchId"
        class="sr-only"
      >{{ t('piProvider.chooser.search') }}</label>
      <input
        :id="searchId"
        ref="searchInput"
        v-model="query"
        type="search"
        :placeholder="t('piProvider.chooser.search')"
        autocomplete="off"
        spellcheck="false"
        class="[&::-webkit-search-cancel-button]:appearance-none"
        data-testid="pi-providers-search"
        @keydown.esc="onSearchEscape"
      >
      <button
        v-if="query"
        type="button"
        class="sm-search-clear"
        :aria-label="t('piProvider.clear')"
        :title="t('piProvider.clear')"
        @click="clearSearch"
      >
        <X
          class="size-3"
          aria-hidden="true"
        />
      </button>
    </div>

    <div
      v-if="userModels === null"
      role="status"
      aria-busy="true"
      :aria-label="t('settingsModal.models.loading')"
      data-testid="pi-providers-loading"
    >
      <div
        class="mt-1 grid grid-cols-1 gap-2 @min-[34rem]/settings:grid-cols-2 @min-[48rem]/settings:grid-cols-3"
        aria-hidden="true"
      >
        <div
          v-for="(name, index) in SKELETON_NAMES"
          :key="index"
          class="flex flex-col gap-3 rounded-11 border border-(--d-border) p-3 text-(--d-text)"
          :style="{ '--row': index }"
        >
          <span class="flex items-center gap-2.5">
            <span class="d-skeleton-bar size-7 flex-none rounded-8 bg-(--d-hover)" />
            <span
              class="d-skeleton-bar h-2.5 rounded-5 bg-(--d-hover)"
              :class="name"
            />
          </span>
          <span class="flex gap-2">
            <span class="d-skeleton-bar h-2.5 w-14 rounded-5 bg-(--d-hover)" />
            <span class="d-skeleton-bar h-2.5 w-18 rounded-5 bg-(--d-hover)" />
          </span>
        </div>
      </div>
      <p class="sm-hint mt-3">
        {{ t('settingsModal.models.loading') }}
      </p>
    </div>

    <div
      v-else-if="userModels.piProvidersError"
      class="sm-banner mt-1 border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)]"
      role="alert"
      :aria-busy="retrying ? 'true' : undefined"
      data-testid="pi-providers-error"
    >
      <CircleAlert
        class="size-4 flex-none text-(--d-danger-text)"
        aria-hidden="true"
      />
      <p class="sm-banner-text font-medium wrap-anywhere">
        {{ rt(userModels.piProvidersError) }}
      </p>
      <button
        type="button"
        class="sm-button"
        :disabled="retrying"
        data-testid="pi-providers-retry"
        @click="retry"
      >
        <RefreshCw
          class="size-3.5"
          :class="retrying && 'd-spinning'"
          aria-hidden="true"
        />{{ t('piProvider.tryAgain') }}
      </button>
    </div>

    <div
      v-else-if="shown.length === 0"
      class="d-swap-in flex flex-col items-center gap-2 px-4 py-6 text-center"
      role="status"
      data-testid="pi-providers-none"
    >
      <span class="grid size-9 place-items-center rounded-10 bg-(--d-hover) text-(--d-faint)">
        <Search
          class="size-4"
          aria-hidden="true"
        />
      </span>
      <p class="text-13 font-semibold text-(--d-text) wrap-anywhere">
        {{ terms.length > 0 ? t('piProvider.chooser.noMatch', { query: query.trim() }) : t('piProvider.chooser.allAdded') }}
      </p>
      <button
        v-if="terms.length > 0"
        type="button"
        class="sm-button"
        @click="clearSearch"
      >
        {{ t('piProvider.clearSearch') }}
      </button>
    </div>

    <ul
      v-else
      class="mt-1 grid grid-cols-1 gap-2 @min-[34rem]/settings:grid-cols-2 @min-[48rem]/settings:grid-cols-3"
      :aria-label="t('piProvider.chooser.list')"
      data-testid="pi-providers-list"
    >
      <li
        v-for="(view, index) in shown"
        :key="view.id"
        class="d-rise min-w-0"
        :style="{ '--enter-delay': `${Math.min(index, 8) * CARD_STAGGER_MS}ms` }"
      >
        <button
          type="button"
          class="d-press group flex size-full min-w-0 flex-col gap-2.5 rounded-10 border border-(--d-border2) bg-(--d-card) p-3 text-left hover:border-(--d-accent-fill)"
          :aria-labelledby="`pi-provider-name-${view.id}`"
          :aria-describedby="`pi-provider-foot-${view.id}`"
          :data-testid="`pi-provider-choice-${view.id}`"
          @click="emit('pick', view.id)"
        >
          <span class="flex w-full min-w-0 items-center gap-2.5">
            <span class="flex size-7 flex-none items-center justify-center rounded-8 border border-(--d-border) bg-(--d-panel) *:size-4">
              <EndpointLogo :provider="view.id" />
            </span>
            <span
              :id="`pi-provider-name-${view.id}`"
              class="min-w-0 flex-1 font-semibold wrap-anywhere"
            >{{ view.name }}</span>
            <ChevronRight
              class="size-3.5 flex-none text-(--d-faint) transition-transform group-hover:translate-x-0.5 group-hover:text-(--d-accent-text)"
              aria-hidden="true"
            />
          </span>
          <span
            :id="`pi-provider-foot-${view.id}`"
            class="flex w-full flex-wrap items-center gap-1"
          >
            <span
              v-if="view.auth.oauth"
              :class="BADGE"
            ><LogIn aria-hidden="true" />{{ t('piProvider.chooser.signIn') }}</span>
            <span
              v-if="view.auth.apiKey"
              :class="BADGE"
            ><KeyRound aria-hidden="true" />{{ t('piProvider.chooser.apiKey') }}</span>
            <span
              v-if="view.auth.envVar"
              :class="BADGE"
            ><Terminal aria-hidden="true" />{{ t('piProvider.chooser.environment') }}</span>
            <span class="ml-auto text-11.5 whitespace-nowrap text-(--d-faint-text) @max-[28rem]/settings:ml-0">{{ t('settingsModal.models.endpoint.modelCount', { n: view.total }, view.total) }}</span>
          </span>
        </button>
      </li>
    </ul>
  </SubPageShell>
</template>
