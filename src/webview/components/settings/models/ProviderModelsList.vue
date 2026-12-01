<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, CircleAlert, CircleCheck, Cpu, LoaderCircle, RefreshCw, Search, X } from 'lucide-vue-next';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import { PROVIDER_CATALOG_PAGE_MAX, type ProviderCatalogFilter, type ProviderCatalogRow } from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { Checkbox } from '@/components/ui/checkbox';
import { Toggle } from '@/components/ui/toggle';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { hasProviderLogo, modelFamilyLogo } from '@/components/icons/provider-logos';
import ModelChips from './ModelChips.vue';
import { CATALOG_SEARCH_DEBOUNCE_MS, newRequestId } from './endpoint-presets';
import { useLeaveSaveWait, useSettingsLeaveGuard } from '../leave-guard';

// "Models in the picker" over one pi provider's catalog, which core filters and pages.
const props = defineProps<{
  /** The pi provider id the catalog and the shown selection belong to. */
  provider: string;
  providerName: string;
}>();

const emit = defineEmits<{
  (e: 'saved', saved: LocalizedText | undefined): void;
}>();

const { t, locale } = useI18n();
const { rt } = useLocalizedText();
const { postMessage, onMessage } = usePlatformBridge();

const PAGE = 40;
const FILTERS: readonly Exclude<ProviderCatalogFilter, 'all'>[] = ['selected', 'free', 'priced'];

const query = ref('');
const sentQuery = ref('');
const filter = ref<ProviderCatalogFilter>('all');

// `initial` covers the first page and a retry: the list shows its skeleton; a later search keeps the rows and sweeps the field.
const phase = ref<'initial' | 'ready' | 'error'>('initial');
const error = ref<LocalizedText | null>(null);
const searching = ref(false);
const loadingMore = ref(false);
// core's reason a Load more failed; the rows already shown stay
const moreError = ref<LocalizedText | null>(null);
const rows = ref<ProviderCatalogRow[]>([]);
const total = ref(0);
const providerTotal = ref<number | null>(null);
// The first rows of the newest page reveal one after another; rows already shown stay put.
const revealFrom = ref(0);

// The ticks the user is choosing, seeded once from the saved selection the first page carries.
const draft = ref<Set<string>>(new Set());
const saved = ref<Set<string> | null>(null);

interface CatalogRequest { requestId: string; offset: number; refresh: boolean }
// Only the newest request's answer applies; an older one (a search typed over) is dropped.
let current: CatalogRequest | null = null;
// The first page's failure: "Try again" asks for the first page again, a refresh included.
let failed: CatalogRequest | null = null;
// "Selected only" pages against the ticks its first page asked with, so a later untick moves no selected model past an offset.
let pagedSelection: string[] = [];

function request(offset: number, refresh: boolean): void {
  const requestId = newRequestId('provider-catalog');
  current = { requestId, offset, refresh };
  if (offset === 0) pagedSelection = [...draft.value];
  postMessage({
    type: 'requestProviderCatalog',
    requestId,
    provider: props.provider,
    query: sentQuery.value,
    filter: filter.value,
    offset,
    limit: Math.min(PAGE, PROVIDER_CATALOG_PAGE_MAX),
    ...(filter.value === 'selected' ? { selected: [...pagedSelection] } : {}),
    ...(refresh ? { refresh: true } : {}),
  });
}

function refilter(): void {
  loadingMore.value = false;
  moreError.value = null;
  if (phase.value === 'ready') searching.value = true;
  request(0, false);
}

let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(query, (next) => {
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    if (next.trim() === sentQuery.value) return;
    sentQuery.value = next.trim();
    refilter();
  }, CATALOG_SEARCH_DEBOUNCE_MS);
});

function setFilter(next: ProviderCatalogFilter): void {
  if (filter.value === next) return;
  filter.value = next;
  refilter();
}

function retry(): void {
  phase.value = 'initial';
  error.value = null;
  request(0, failed?.refresh ?? false);
}

function loadMore(): void {
  if (loadingMore.value || searching.value) return;
  loadingMore.value = true;
  moreError.value = null;
  request(rows.value.length, false);
}

function handleCatalog(msg: Extract<ExtensionToWebviewMessage, { type: 'providerCatalog' }>): void {
  if (msg.provider !== props.provider || msg.requestId !== current?.requestId) return;
  const answered = current;
  current = null;
  searching.value = false;
  loadingMore.value = false;
  const result = msg.result;
  if (!result.ok && answered.offset > 0) {
    moreError.value = result.error;
    return;
  }
  if (!result.ok) {
    failed = answered;
    error.value = result.error;
    phase.value = 'error';
    return;
  }
  if (saved.value === null) {
    saved.value = new Set(result.shown);
    draft.value = new Set(result.shown);
  }
  providerTotal.value = result.providerTotal;
  total.value = result.total;
  if (answered.offset === 0) {
    rows.value = result.rows;
    revealFrom.value = 0;
  } else {
    revealFrom.value = rows.value.length;
    rows.value = [...rows.value, ...result.rows];
  }
  phase.value = 'ready';
}

const searchId = useId();
const searchLabel = computed(() => (providerTotal.value === null ? t('piProvider.models.searchPending') : t('piProvider.models.search', { n: providerTotal.value }, providerTotal.value)));

const noMatch = computed(() => phase.value === 'ready' && !searching.value && total.value === 0);
const moreLeft = computed(() => phase.value === 'ready' && rows.value.length < total.value);

function clearSearch(): void {
  query.value = '';
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = null;
  if (sentQuery.value === '') return;
  sentQuery.value = '';
  refilter();
}

// Escape empties a typed search here; on an empty field it goes on to the modal, which closes.
function onSearchEscape(event: KeyboardEvent): void {
  if (query.value === '') return;
  event.stopPropagation();
  event.preventDefault();
  clearSearch();
}

function clearNoMatch(): void {
  if (sentQuery.value !== '') clearSearch();
  else setFilter('all');
}

const selectedCount = computed(() => draft.value.size);
const dirty = computed(() => {
  const base = saved.value;
  if (base === null) return false;
  return base.size !== draft.value.size || [...draft.value].some((id) => !base.has(id));
});

function toggle(id: string, on: boolean): void {
  const next = new Set(draft.value);
  if (on) next.add(id);
  else next.delete(id);
  draft.value = next;
  saveResult.value = null;
}

const saving = ref<string | null>(null);
const saveResult = ref<{ ok: true; text: LocalizedText | undefined } | { ok: false; text: LocalizedText | undefined } | null>(null);

function save(): void {
  if (saving.value !== null || !dirty.value) return;
  const requestId = newRequestId('shown-models');
  saving.value = requestId;
  saveResult.value = null;
  postMessage({ type: 'setShownProviderModels', requestId, provider: props.provider, modelIds: [...draft.value] });
}

const leaveSave = useLeaveSaveWait();
useSettingsLeaveGuard({
  get name() {
    return t('settingsModal.leave.names.selection', { provider: props.providerName });
  },
  dirty: () => dirty.value,
  canSave: () => true,
  save() {
    save();
    return saving.value === null ? Promise.resolve(!dirty.value) : leaveSave.wait();
  },
  discard: () => (draft.value = new Set(saved.value ?? [])),
});

function handleSaveAck(msg: Extract<ExtensionToWebviewMessage, { type: 'setShownProviderModelsAck' }>): void {
  if (msg.requestId !== saving.value) return;
  saving.value = null;
  if (msg.ok) {
    saved.value = new Set(draft.value);
    saveResult.value = { ok: true, text: msg.saved };
    emit('saved', msg.saved);
  } else {
    saveResult.value = { ok: false, text: msg.error };
  }
  leaveSave.settle(msg.ok);
}

function handleMessage(msg: ExtensionToWebviewMessage): void {
  if (msg.type === 'providerCatalog') handleCatalog(msg);
  else if (msg.type === 'setShownProviderModelsAck') handleSaveAck(msg);
}

let stop: (() => void) | null = null;
onMounted(() => {
  stop = onMessage(handleMessage);
  // Opening the list is the user's action that refreshes this one provider's catalog over the network.
  request(0, true);
});
onUnmounted(() => {
  stop?.();
  if (searchTimer !== null) clearTimeout(searchTimer);
});

const rowLogo = (row: ProviderCatalogRow): string | undefined => modelFamilyLogo(row.id) ?? (hasProviderLogo(props.provider) ? props.provider : undefined);

// pi's costs in dollars per million tokens: cents, and under ten cents two significant digits, so a fraction of a cent shows.
function money(value: number): string {
  const digits = value > 0 && value < 0.1 ? { maximumSignificantDigits: 2 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return new Intl.NumberFormat(locale.value, { style: 'currency', currency: 'USD', ...digits }).format(value);
}

const FILTER_CHIP = 'h-7 min-w-0 flex-none gap-1 rounded-4xl border border-(--d-border2) px-2.5 text-12 font-normal text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) data-[state=on]:border-[color-mix(in_srgb,var(--d-accent-fill)_55%,transparent)] data-[state=on]:bg-(--d-accent-soft) data-[state=on]:text-(--d-accent-text) [&_svg]:size-3';
</script>

<template>
  <section
    class="flex min-w-0 flex-col"
    :aria-label="t('piProvider.models.title')"
    data-testid="provider-models"
  >
    <div class="sm-group-head">
      {{ t('piProvider.models.title') }}
    </div>
    <div class="sticky top-0 z-2 flex flex-col gap-2 border-b border-(--d-border) bg-(--d-bg) pt-1 pb-2.5">
      <div class="sm-input sm-input-fill relative max-w-md">
        <Search
          class="size-3.5 flex-none text-(--d-faint)"
          aria-hidden="true"
        />
        <label
          :for="searchId"
          class="sr-only"
        >{{ searchLabel }}</label>
        <input
          :id="searchId"
          v-model="query"
          type="search"
          :placeholder="searchLabel"
          autocomplete="off"
          spellcheck="false"
          class="[&::-webkit-search-cancel-button]:appearance-none"
          data-testid="provider-models-search"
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
        <span
          v-if="searching"
          class="absolute inset-x-2 bottom-0 h-0.5"
          aria-hidden="true"
          data-testid="provider-models-searching"
        >
          <span class="d-sweep-bar block size-full rounded-4xl [--tone:var(--d-accent-fill)]" />
        </span>
      </div>
      <div
        class="flex gap-1.5 overflow-x-auto overscroll-x-contain py-0.5 [scrollbar-width:none]"
        role="group"
        :aria-label="t('piProvider.models.filters')"
      >
        <template
          v-for="(chip, index) in FILTERS"
          :key="chip"
        >
          <span
            v-if="index === 1"
            class="m-0.5 w-px flex-none bg-(--d-border2)"
            aria-hidden="true"
          />
          <Toggle
            :model-value="filter === chip"
            :class="FILTER_CHIP"
            :data-testid="`provider-models-filter-${chip}`"
            @update:model-value="(on: boolean) => setFilter(on ? chip : 'all')"
          >
            <Check
              v-if="filter === chip"
              class="d-icon-in"
              aria-hidden="true"
            />{{ t(`piProvider.models.filter.${chip}`) }}
          </Toggle>
        </template>
      </div>
    </div>

    <div
      v-if="phase === 'initial'"
      aria-busy="true"
      data-testid="provider-models-loading"
    >
      <p
        class="sr-only"
        role="status"
      >
        {{ t('piProvider.models.loading', { provider: providerName }) }}
      </p>
      <div
        v-for="index in 4"
        :key="index"
        class="flex items-center gap-3 border-b border-(--d-border) px-2 py-2.75 text-(--d-text)"
        :style="{ '--row': index - 1 }"
        aria-hidden="true"
      >
        <span class="d-skeleton-bar size-4 flex-none rounded-5 bg-(--d-hover)" />
        <span class="d-skeleton-bar size-4.5 flex-none rounded-5 bg-(--d-hover)" />
        <span class="flex min-w-0 flex-1 flex-col gap-1.5">
          <span class="d-skeleton-bar h-2.25 w-32 max-w-full rounded-5 bg-(--d-hover)" />
          <span class="d-skeleton-bar h-2.25 w-48 max-w-full rounded-5 bg-(--d-hover)" />
        </span>
        <span class="d-skeleton-bar h-2.25 w-16 rounded-5 bg-(--d-hover)" />
      </div>
      <p
        class="sm-hint mt-3"
        aria-hidden="true"
      >
        {{ t('piProvider.models.loading', { provider: providerName }) }}
      </p>
    </div>

    <div
      v-else-if="phase === 'error' && error"
      class="sm-banner mt-2 border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)]"
      role="alert"
      data-testid="provider-models-error"
    >
      <CircleAlert
        class="size-4 flex-none text-(--d-danger-text)"
        aria-hidden="true"
      />
      <p class="sm-banner-text font-medium wrap-anywhere">
        {{ rt(error) }}
      </p>
      <button
        type="button"
        class="sm-button"
        data-testid="provider-models-retry"
        @click="retry"
      >
        <RefreshCw
          class="size-3.5"
          aria-hidden="true"
        />{{ t('piProvider.tryAgain') }}
      </button>
    </div>

    <div
      v-else-if="noMatch"
      class="d-swap-in flex flex-col items-center gap-2 px-4 py-6 text-center"
      role="status"
      data-testid="provider-models-none"
    >
      <span class="grid size-9 place-items-center rounded-10 bg-(--d-hover) text-(--d-faint)">
        <Search
          class="size-4"
          aria-hidden="true"
        />
      </span>
      <p class="text-13 font-semibold text-(--d-text) wrap-anywhere">
        {{ providerTotal === 0 ? t('piProvider.models.noModels', { provider: providerName })
          : sentQuery !== '' ? t('piProvider.models.noMatch', { query: sentQuery }) : t('piProvider.models.noMatchFilters') }}
      </p>
      <button
        v-if="providerTotal !== 0"
        type="button"
        class="sm-button"
        @click="clearNoMatch"
      >
        {{ sentQuery !== '' ? t('piProvider.clearSearch') : t('piProvider.models.clearFilters') }}
      </button>
    </div>

    <ul
      v-if="phase === 'ready' && rows.length > 0"
      :aria-label="t('piProvider.models.list')"
      class="flex flex-col"
      data-testid="provider-models-list"
    >
      <li
        v-for="(row, index) in rows"
        :key="row.id"
        class="relative flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--d-border) px-2 py-2.25 transition-colors hover:bg-(--d-hover) has-data-[state=checked]:bg-[color-mix(in_srgb,var(--d-accent-fill)_7%,transparent)] @max-[28rem]/settings:items-start @max-[28rem]/settings:px-1"
        :class="index >= revealFrom && 'd-row-reveal'"
        :style="{ '--reveal-index': index - revealFrom }"
        :data-model="row.id"
        data-testid="provider-models-row"
      >
        <Checkbox
          :id="`catalog-${provider}-${row.id}`"
          :checked="draft.has(row.id)"
          class="relative z-1 border-(--d-border2) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent) d-check-pop"
          @update:checked="(on: boolean) => toggle(row.id, on)"
        />
        <span class="flex size-4.5 flex-none items-center justify-center *:size-4">
          <ProviderLogo
            v-if="rowLogo(row)"
            :provider="rowLogo(row)!"
          />
          <Cpu
            v-else
            class="text-(--d-faint)"
            aria-hidden="true"
          />
        </span>
        <span class="flex min-w-0 flex-[1_1_10rem] flex-col">
          <!-- the label names the checkbox with the model's display name only; its ::after makes the whole row toggle it -->
          <label
            :for="`catalog-${provider}-${row.id}`"
            class="cursor-pointer font-medium wrap-anywhere after:absolute after:inset-0 after:content-['']"
          >{{ row.name }}</label>
          <span
            class="truncate font-mono text-11.5 text-(--d-faint-text)"
            :title="row.value"
          >{{ row.id }}</span>
        </span>
        <span class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 @max-[28rem]/settings:basis-full @max-[28rem]/settings:pl-15">
          <span
            v-if="row.price"
            class="text-11.5 whitespace-nowrap text-(--d-text)"
            data-testid="provider-models-price"
          >{{ t('piProvider.models.price', { input: money(row.price.input), output: money(row.price.output) }) }}</span>
          <span
            v-else
            class="rounded-5 bg-[color-mix(in_srgb,var(--d-success-fill)_14%,transparent)] px-1.5 text-10.5/4 font-medium text-(--d-success-text)"
            data-testid="provider-models-free"
          >{{ t('piProvider.models.free') }}</span>
          <ModelChips
            :context-window="row.contextWindow"
            :tools="false"
            :vision="row.capabilities.vision"
            :thinking="row.capabilities.thinking"
            :chat-only="false"
          />
        </span>
      </li>
    </ul>

    <div
      v-if="moreLeft"
      class="flex flex-wrap items-center justify-center gap-3 pt-4 pb-1"
      data-testid="provider-models-more"
    >
      <p class="sm-hint">
        {{ t('piProvider.models.showing', { n: rows.length, total }) }}
      </p>
      <button
        v-if="!moreError"
        type="button"
        class="sm-button"
        :disabled="loadingMore || searching"
        data-testid="provider-models-load-more"
        @click="loadMore"
      >
        <LoaderCircle
          v-if="loadingMore"
          class="size-3.5 d-spinning"
          aria-hidden="true"
        />{{ t('piProvider.models.loadMore') }}
      </button>
      <p
        v-else
        class="d-tuck-in flex basis-full flex-wrap items-center justify-center gap-x-3 gap-y-2 text-12 text-(--d-danger-text)"
        role="alert"
        data-testid="provider-models-more-error"
      >
        <span class="flex min-w-0 items-start gap-1.5">
          <CircleAlert
            class="mt-0.5 size-3.5 flex-none"
            aria-hidden="true"
          /><span class="wrap-anywhere">{{ rt(moreError) }}</span>
        </span>
        <button
          type="button"
          class="sm-button"
          data-testid="provider-models-more-retry"
          @click="loadMore"
        >
          <RefreshCw
            class="size-3.5"
            aria-hidden="true"
          />{{ t('piProvider.tryAgain') }}
        </button>
      </p>
    </div>

    <div class="sticky bottom-0 z-2 mt-3 flex flex-wrap items-center gap-3 border-t border-(--d-border) bg-(--d-bg) py-2.5 @max-[28rem]/settings:[&>button]:flex-[1_1_100%]">
      <!-- the live region stays mounted, so each count is announced; only the number inside pops -->
      <span
        class="text-12 font-semibold"
        role="status"
        data-testid="provider-models-selected"
      ><span
        :key="selectedCount"
        class="d-badge-pop inline-block"
      >{{ t('piProvider.models.selected', { n: selectedCount }, selectedCount) }}</span></span>
      <p
        v-if="saveResult?.ok && saveResult.text"
        class="d-swap-in flex flex-[1_1_12rem] items-center gap-1.5 text-12 text-(--d-success-text)"
        role="status"
        data-testid="provider-models-saved"
      >
        <CircleCheck
          class="d-state-icon size-3.5 flex-none"
          aria-hidden="true"
        />{{ rt(saveResult.text) }}
      </p>
      <p
        v-else-if="saveResult && !saveResult.ok"
        class="sm-hint sm-hint-error flex-[1_1_12rem]"
        role="alert"
        data-testid="provider-models-save-error"
      >
        {{ saveResult.text ? rt(saveResult.text) : t('piProvider.models.saveFailed') }}
      </p>
      <span
        v-else
        class="flex-1"
      />
      <button
        type="button"
        class="sm-button sm-button-primary"
        :disabled="!dirty || saving !== null"
        data-testid="provider-models-save"
        @click="save"
      >
        <LoaderCircle
          v-if="saving !== null"
          class="size-3.5 d-spinning"
          aria-hidden="true"
        />{{ saving !== null ? t('piProvider.models.saving') : t('piProvider.models.save') }}
      </button>
    </div>
  </section>
</template>
