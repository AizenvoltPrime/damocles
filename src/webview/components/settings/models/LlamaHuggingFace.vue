<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleCheck, Download, ExternalLink, LoaderCircle, Lock, Search } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import type { HuggingFaceRepoView, HuggingFaceSearchView, LlamaDownloadView, LlamaRouterAction } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { useOpenerFocus } from '@/composables/useOpenerFocus';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { modelFamilyLogo } from '@/components/icons/provider-logos';
import { IsolatedText } from '@/components/isolated-text';
import SettingSelect from '../controls/SettingSelect.vue';
import LlamaDownloadLine from './LlamaDownloadLine.vue';

// Hugging Face search and downloads onto a llama.cpp router; every line here is core's.
const props = defineProps<{
  search?: HuggingFaceSearchView | undefined;
  downloads: readonly LlamaDownloadView[];
  note: LocalizedText;
  /** Repositories whose download action was sent and core has not published since. */
  pending: ReadonlySet<string>;
}>();

const emit = defineEmits<{
  (e: 'request', action: LlamaRouterAction): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();

const query = ref(props.search?.query ?? '');
const input = ref<HTMLInputElement | null>(null);
const inputId = useId();
const field = ref<HTMLElement | null>(null);
const attention = ref(0);

function submit(): void {
  const text = query.value.trim();
  if (text !== '') emit('request', { kind: 'search', query: text });
}

/** The empty router's "Search Hugging Face" brings the field into view and marks it once. */
async function focusSearch(): Promise<void> {
  attention.value += 1;
  await nextTick();
  input.value?.focus({ preventScroll: true });
  field.value?.scrollIntoView({ block: 'center' });
}
defineExpose({ focusSearch });

const results = computed(() => (props.search?.status === 'done' ? props.search.results : []));
const downloadOf = (repo: string): LlamaDownloadView | undefined => props.downloads.find((entry) => entry.repo === repo);
// Downloads of repositories the shown search does not list keep their progress and Cancel in view.
const otherDownloads = computed(() => props.downloads.filter((entry) => !results.value.some((repo) => repo.repo === entry.repo)));

// The picked file of each result; a repository being downloaded shows the file it downloads.
const picked = ref<Record<string, string>>({});
const fileOf = (repo: HuggingFaceRepoView): string => picked.value[repo.repo] ?? downloadOf(repo.repo)?.file ?? repo.files[0]?.name ?? '';
const fileOptions = (repo: HuggingFaceRepoView) => repo.files.map((file) => ({ value: file.name, label: rt(file.label) }));
// The download a result row shows: the one of its picked file.
const rowDownload = (repo: HuggingFaceRepoView): LlamaDownloadView | undefined => {
  const entry = downloadOf(repo.repo);
  return entry?.file === fileOf(repo) || entry?.state === 'downloading' ? entry : undefined;
};

// A gated repository asks first, with core's title and body; Retry after "Download anyway" does not ask again.
const gatedFor = ref<HuggingFaceRepoView | null>(null);
const returnFocus = useOpenerFocus(() => gatedFor.value !== null);

function download(repo: HuggingFaceRepoView): void {
  if (props.pending.has(repo.repo)) return;
  if (repo.gated) {
    gatedFor.value = repo;
    return;
  }
  emit('request', { kind: 'download', repo: repo.repo, file: fileOf(repo) });
}

function downloadAnyway(): void {
  const repo = gatedFor.value;
  gatedFor.value = null;
  if (repo) emit('request', { kind: 'download', repo: repo.repo, file: fileOf(repo) });
}

function openAccessPage(): void {
  if (gatedFor.value) emit('request', { kind: 'openAccessPage', repo: gatedFor.value.repo });
}

function retry(entry: LlamaDownloadView): void {
  if (!props.pending.has(entry.repo)) emit('request', { kind: 'download', repo: entry.repo, file: entry.file });
}

function cancel(entry: LlamaDownloadView): void {
  if (!props.pending.has(entry.repo)) emit('request', { kind: 'cancelDownload', repo: entry.repo });
}
</script>

<template>
  <section data-testid="llama-hf">
    <div class="sm-group-head flex items-center gap-2">
      <ProviderLogo
        provider="huggingface"
        class="size-3.5"
      />
      <span class="flex-1">{{ t('settingsModal.models.llama.huggingFace') }}</span>
    </div>
    <form
      class="flex flex-wrap items-center gap-2"
      role="search"
      @submit.prevent="submit"
    >
      <div
        ref="field"
        :key="attention"
        class="sm-input sm-input-fill relative min-w-0 flex-[1_1_12rem]"
        :class="attention > 0 && 'd-attention [--attention-ring:var(--d-accent-fill)]'"
      >
        <Search
          class="size-3.5 flex-none text-(--d-faint)"
          aria-hidden="true"
        />
        <label
          :for="inputId"
          class="sr-only"
        >{{ t('settingsModal.models.llama.searchHf') }}</label>
        <input
          :id="inputId"
          ref="input"
          v-model="query"
          type="search"
          :placeholder="t('settingsModal.models.llama.searchHf')"
          autocomplete="off"
          spellcheck="false"
          data-testid="llama-hf-query"
        >
        <span
          v-if="search?.status === 'searching'"
          class="absolute inset-x-2 -bottom-px h-0.5"
          aria-hidden="true"
        >
          <span class="d-sweep-bar block size-full rounded-4xl bg-(--d-hover) [--tone:var(--d-accent-fill)]" />
        </span>
      </div>
      <button
        type="submit"
        class="sm-button"
        data-testid="llama-hf-search"
      >
        {{ t('settingsModal.models.llama.search') }}
      </button>
    </form>
    <p class="sm-hint mt-1.5 mb-2 text-pretty">
      {{ rt(note) }}
    </p>

    <div
      v-if="search?.status === 'searching'"
      aria-busy="true"
      :aria-label="t('settingsModal.models.llama.searching')"
      role="status"
      data-testid="llama-hf-searching"
    >
      <div
        v-for="row in 2"
        :key="row"
        class="flex items-center gap-3 border-b border-(--d-border) py-3"
        :style="{ '--row': row }"
        aria-hidden="true"
      >
        <span class="d-skeleton-bar size-7 flex-none rounded-8 bg-(--d-hover)" />
        <span class="flex min-w-0 flex-1 flex-col gap-1.5">
          <span class="d-skeleton-bar h-2.5 w-48 max-w-full rounded-5 bg-(--d-hover)" />
          <span class="d-skeleton-bar h-2 w-32 max-w-full rounded-5 bg-(--d-hover)" />
        </span>
        <span class="d-skeleton-bar h-2.5 w-24 rounded-5 bg-(--d-hover)" />
      </div>
    </div>
    <p
      v-else-if="search?.status === 'failed'"
      class="d-tuck-in sm-hint sm-hint-error"
      role="alert"
      data-testid="llama-hf-failed"
    >
      {{ rt(search.message) }}
    </p>
    <div
      v-else-if="search?.status === 'done' && search.empty"
      class="d-swap-in flex flex-col items-center gap-1.5 rounded-10 border border-dashed border-(--d-border2) px-4 py-6 text-center text-12.5 text-(--d-muted)"
      role="status"
      data-testid="llama-hf-empty"
    >
      <span class="mb-1 grid size-9 place-items-center rounded-10 bg-(--d-hover) text-(--d-faint)">
        <Search
          class="size-4"
          aria-hidden="true"
        />
      </span>
      <p class="text-pretty">
        {{ rt(search.empty) }}
      </p>
    </div>

    <ul
      v-if="results.length > 0 || otherDownloads.length > 0"
      :aria-label="t('settingsModal.models.llama.results')"
      data-testid="llama-hf-results"
    >
      <li
        v-for="entry in otherDownloads"
        :key="`download:${entry.repo}`"
        class="d-row-reveal flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-(--d-border) py-3"
        :data-repo="entry.repo"
        data-testid="llama-hf-download-row"
      >
        <span class="min-w-0 flex-1 text-13 font-medium wrap-anywhere">{{ entry.repo }}</span>
        <span
          v-if="entry.state === 'done'"
          class="flex items-center gap-1.5 text-12 text-(--d-success-text)"
          role="status"
        >
          <CircleCheck
            class="d-state-icon size-3.5"
            aria-hidden="true"
          />{{ rt(entry.text) }}
        </span>
        <LlamaDownloadLine
          v-else
          :entry="entry"
          :pending="pending.has(entry.repo)"
          @cancel="cancel(entry)"
          @retry="retry(entry)"
        />
      </li>
      <li
        v-for="(repo, index) in results"
        :key="repo.repo"
        class="d-row-reveal flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-(--d-border) py-3"
        :style="{ '--reveal-index': index }"
        :data-repo="repo.repo"
        data-testid="llama-hf-result"
      >
        <div class="flex min-w-0 flex-[1_1_16rem] items-center gap-3">
          <span class="flex size-7 flex-none items-center justify-center rounded-8 border border-(--d-border) bg-(--d-panel) *:size-4">
            <ProviderLogo :provider="modelFamilyLogo(repo.repo) ?? 'huggingface'" />
          </span>
          <div class="flex min-w-0 flex-col gap-0.5">
            <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span class="text-13 font-medium wrap-anywhere">{{ repo.repo }}</span>
              <Badge
                v-if="repo.gated"
                as="span"
                variant="tone"
                class="d-tone-warning gap-1 rounded-5 border-0 bg-(--tone)/14 px-1.5 py-0 text-10.5/4.5 font-medium"
                data-testid="llama-hf-gated"
              >
                <Lock
                  class="size-2.75"
                  aria-hidden="true"
                />{{ t('settingsModal.models.llama.gated') }}
              </Badge>
            </div>
            <span
              class="text-12 text-(--d-muted)"
              data-testid="llama-hf-meta"
            >{{ rt(repo.files.find((file) => file.name === fileOf(repo))?.meta ?? repo.meta) }}</span>
          </div>
        </div>
        <div class="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2 @max-[28rem]/settings:ml-0 @max-[28rem]/settings:basis-full @max-[28rem]/settings:justify-start @max-[28rem]/settings:pl-10">
          <div class="min-w-36 @max-[28rem]/settings:flex-[1_1_9rem]">
            <SettingSelect
              :model-value="fileOf(repo)"
              :options="fileOptions(repo)"
              :label="t('settingsModal.models.llama.fileFor', { repo: repo.repo })"
              :disabled="downloadOf(repo.repo)?.state === 'downloading'"
              @update:model-value="(file: string) => (picked = { ...picked, [repo.repo]: file })"
            />
          </div>
          <span class="inline-flex min-w-30 justify-end @max-[28rem]/settings:min-w-0 @max-[28rem]/settings:justify-start">
            <span
              v-if="rowDownload(repo)?.state === 'done'"
              class="flex items-center gap-1.5 text-12 text-(--d-success-text)"
              role="status"
              data-testid="llama-hf-downloaded"
            >
              <CircleCheck
                class="d-state-icon size-3.5"
                aria-hidden="true"
              />{{ rt(rowDownload(repo)!.text) }}
            </span>
            <button
              v-else-if="rowDownload(repo) === undefined"
              type="button"
              class="sm-button"
              :aria-label="t('settingsModal.models.llama.downloadLabel', { repo: repo.repo })"
              :aria-disabled="pending.has(repo.repo) ? 'true' : undefined"
              data-testid="llama-hf-download-button"
              @click="download(repo)"
            >
              <LoaderCircle
                v-if="pending.has(repo.repo)"
                class="d-spinning size-3.5"
                aria-hidden="true"
              />
              <Download
                v-else
                class="size-3.5"
                aria-hidden="true"
              />{{ t('settingsModal.models.llama.download') }}
            </button>
          </span>
        </div>
        <LlamaDownloadLine
          v-if="rowDownload(repo) && rowDownload(repo)!.state !== 'done'"
          :entry="rowDownload(repo)!"
          :pending="pending.has(repo.repo)"
          @cancel="cancel(rowDownload(repo)!)"
          @retry="retry(rowDownload(repo)!)"
        />
      </li>
    </ul>

    <AlertDialog
      :open="gatedFor !== null"
      @update:open="(next: boolean) => !next && (gatedFor = null)"
    >
      <!-- role dialog: it asks a choice of three, not an alert -->
      <AlertDialogContent
        class="max-w-md gap-0 overflow-hidden p-0"
        role="dialog"
        data-testid="llama-gated-dialog"
        @close-auto-focus="returnFocus"
      >
        <template v-if="gatedFor?.gated">
          <header class="flex flex-col gap-1.5 px-4.5 pt-4.5 pb-3">
            <div class="flex items-start gap-3">
              <span class="flex size-8 flex-none items-center justify-center rounded-10 border border-(--d-border) bg-(--d-panel) *:size-4.5">
                <ProviderLogo provider="huggingface" />
              </span>
              <AlertDialogTitle class="min-w-0 pt-1 text-15 font-semibold tracking-[-.01em] wrap-anywhere">
                <IsolatedText :text="rt(gatedFor.gated.title)" />
              </AlertDialogTitle>
            </div>
            <AlertDialogDescription class="text-12.5 text-pretty text-(--d-muted)">
              {{ rt(gatedFor.gated.body) }}
            </AlertDialogDescription>
          </header>
          <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-(--d-border) bg-(--d-panel) px-3.5 py-2.5">
            <button
              type="button"
              class="sm-button"
              data-testid="llama-gated-cancel"
              @click="gatedFor = null"
            >
              {{ t('settingsModal.models.llama.cancel') }}
            </button>
            <button
              type="button"
              class="sm-button"
              data-testid="llama-gated-open"
              @click="openAccessPage"
            >
              <ExternalLink
                class="size-3.5"
                aria-hidden="true"
              />{{ t('settingsModal.models.llama.openAccessPage') }}
            </button>
            <button
              type="button"
              class="sm-button sm-button-primary"
              data-testid="llama-gated-anyway"
              @click="downloadAnyway"
            >
              {{ t('settingsModal.models.llama.downloadAnyway') }}
            </button>
          </footer>
        </template>
      </AlertDialogContent>
    </AlertDialog>
  </section>
</template>
