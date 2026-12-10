<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, useId, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { useWindowSize } from '@vueuse/core';
import { Bot, HardDrive, History, Package, Pencil, RotateCcw, Save, Trash2, TriangleAlert } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { remPx } from '@/composables/useRemPx';
import { useOverlayEscape } from '@/composables/useOverlayEscape';
import { MAX_DATE_MS } from '@shared/date-range';
import { visibleText } from '@shared/visible-text';
import type { ArtifactVersionRow, ArtifactVersionSource } from '@shared/types/artifacts';
import type { ArtifactHistoryView, DamoclesOverlayApi, OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import { answerOf } from '../popup-answer';
import { placePanel } from '../placement';
import { trapTab } from '../focus-trap';
import { versionAge } from '../artifact-history';
import { fileSize } from '../../editor/file-size';

// An artifact tab's version history, hung from its version pill: newest first, Restore and Delete older versions per row.
// Main maps the request's tab to its chat and artifact; this page only ever names the tab and a version number.
const props = defineProps<{ api: DamoclesOverlayApi; request: Extract<OverlayRequest, { kind: 'artifactHistory' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t, locale } = useI18n();

// rem: the panel's widest, and the room it keeps from the window's edges
const WIDTH_REM = 24;
const EDGE_REM = 1;

const ids = useId();
const panel = ref<HTMLElement | null>(null);
// undefined: loading; null: the tab's core has no history for the artifact
const history = shallowRef<ArtifactHistoryView | null | undefined>(undefined);
const loadFailed = ref(false);
const now = ref(Date.now());
// Versions newer than the top row before a refetch, which arrive with d-row-arrive.
const arrived = ref<ReadonlySet<number>>(new Set());
// The version whose "Delete versions older than" asks now.
const confirming = ref<number | undefined>(undefined);
const busy = ref(false);
const alert = ref('');
const announcement = ref('');

const rows = computed(() => history.value?.rows ?? []);
// Numbers are taken in turn and a prune removes every lower one, so the kept numbers run unbroken from oldest, unreadable
// manifests included, and a row's older versions are the numbers below it.
const olderThan = (version: number): number => (history.value ? version - history.value.oldest : 0);
const doomed = (version: number): boolean => confirming.value !== undefined && version < confirming.value;
// A version's age shows only for a time a Date holds, which an older core does not bound.
const dated = (createdAt: number): boolean => createdAt <= MAX_DATE_MS;

const size = computed(() => {
  const shown = history.value;
  if (!shown) return '';
  const text = fileSize(shown.bytes, locale.value);
  return shown.host === undefined ? t('editor.artifactHistory.sizeLocal', { size: text }) : t('editor.artifactHistory.sizeRemote', { size: text, host: visibleText(shown.host) });
});

const SOURCE_ICONS: Record<ArtifactVersionSource, Component> = { agent: Bot, user: Pencil, restore: RotateCcw, unrecorded: Save, import: Package };
function rowText(row: ArtifactVersionRow): string {
  switch (row.source) {
    case 'agent': return t('editor.artifactHistory.agent', { chat: visibleText(row.chatTitle) });
    case 'user': return t('editor.artifactHistory.user');
    case 'restore': return row.restoredFrom === undefined ? t('editor.artifactHistory.restoredUnknown') : t('editor.artifactHistory.restored', { n: row.restoredFrom });
    case 'unrecorded': return t('editor.artifactHistory.unrecorded');
    case 'import': return t('editor.artifactHistory.imported');
  }
}

const viewport = useWindowSize();
const placed = computed(() => {
  const width = Math.min(remPx(WIDTH_REM), viewport.width.value - remPx(EDGE_REM));
  const place = placePanel(props.request.anchor, width, { width: viewport.width.value, height: viewport.height.value });
  return {
    style: {
      left: `${place.left}px`,
      width: `${width}px`,
      ...('top' in place ? { top: `${place.top}px` } : { bottom: `${place.bottom}px` }),
      maxHeight: `${place.maxHeight}px`,
    },
    above: !('top' in place),
  };
});

function say(text: string): void {
  announcement.value = '';
  // the region empties first, so the same sentence twice is announced twice
  void nextTick(() => {
    announcement.value = text;
  });
}

async function load(): Promise<void> {
  const before = rows.value[0]?.version;
  let next: ArtifactHistoryView | undefined;
  try {
    const answer = await props.api.artifactHistory(props.request.tabId);
    if (!answer.ok) return;
    next = answer.value;
  } catch (error) {
    console.error('[artifact] main refused the history read', error);
    // rows still shown are stale, so the alert says so beside them
    if (rows.value.length > 0) alert.value = t('editor.artifactHistory.readFailed');
    else loadFailed.value = true;
    return;
  }
  loadFailed.value = false;
  now.value = Date.now();
  arrived.value = new Set(before === undefined ? [] : (next?.rows ?? []).filter((row) => row.version > before).map((row) => row.version));
  history.value = next ?? null;
}

function focusIn(version: number, role: 'restore' | 'older'): void {
  void nextTick(() => {
    const row = panel.value?.querySelector<HTMLElement>(`[data-version="${version}"]`);
    (row?.querySelector<HTMLElement>(`[data-role="${role}"]`) ?? row?.querySelector<HTMLElement>('button') ?? panel.value)?.focus();
  });
}

async function restore(row: ArtifactVersionRow): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  alert.value = '';
  try {
    const result = await answerOf(props.api.artifactRestore(props.request.tabId, row.version));
    if (result === undefined) return;
    if (result === 'missing') alert.value = t('editor.artifactHistory.missing', { n: row.version });
    // main's toast says which version the restore became
    await load();
  } catch (error) {
    console.error(`[artifact] main refused to restore v${row.version}`, error);
    alert.value = t('editor.artifactHistory.restoreFailed', { n: row.version });
  } finally {
    busy.value = false;
  }
}

function askDelete(row: ArtifactVersionRow): void {
  if (busy.value) return;
  alert.value = '';
  confirming.value = row.version;
  void nextTick(() => panel.value?.querySelector<HTMLElement>('[data-testid="artifact-history-cancel"]')?.focus());
}

function cancelDelete(): void {
  const version = confirming.value;
  confirming.value = undefined;
  if (version !== undefined) focusIn(version, 'older');
}

async function deleteOlder(): Promise<void> {
  const version = confirming.value;
  if (version === undefined || busy.value) return;
  busy.value = true;
  try {
    const result = await answerOf(props.api.artifactPrune(props.request.tabId, version));
    if (result === undefined) return;
    confirming.value = undefined;
    if (result === 'missing') alert.value = t('editor.artifactHistory.missing', { n: version });
    else say(t('editor.artifactHistory.deleted', { count: result.deleted }, result.deleted));
    await load();
    focusIn(version, 'restore');
  } catch (error) {
    console.error(`[artifact] main refused to delete the versions older than v${version}`, error);
    confirming.value = undefined;
    alert.value = t('editor.artifactHistory.pruneFailed');
    focusIn(version, 'older');
  } finally {
    busy.value = false;
  }
}

// Escape cancels an open delete confirmation first, then closes the popover; the shell's pill keeps focus for its return.
const { zIndex } = useOverlayEscape(() => {
  if (confirming.value !== undefined) cancelDelete();
  else emit('answer', { kind: 'dismissed' });
}, { root: () => panel.value });

function onKeydown(event: KeyboardEvent): void {
  if (panel.value) trapTab(event, panel.value);
}

onMounted(async () => {
  await nextTick();
  panel.value?.focus();
  await load();
});

const ROW_BUTTON = 'd-press h-6 rounded-7 text-12 focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled) [&_svg]:size-3.5';
</script>

<template>
  <section
    ref="panel"
    role="dialog"
    tabindex="-1"
    data-testid="artifact-history"
    :aria-label="t('editor.artifactHistory.label')"
    :data-placement="placed.above ? 'above' : 'below'"
    class="artifact-history fixed flex flex-col overflow-hidden rounded-11 border border-(--d-border2) bg-(--d-card) text-(--d-text) shadow-(--d-shadow) focus-visible:outline-hidden"
    :style="{ ...placed.style, zIndex }"
    @keydown="onKeydown"
  >
    <header class="flex shrink-0 items-center gap-2 px-3 pt-2.5 pb-1.5">
      <History
        aria-hidden="true"
        class="size-4 text-(--d-faint-text)"
      />
      <h2 class="m-0 text-12 font-semibold">
        {{ t('editor.artifactHistory.heading') }}
      </h2>
      <template v-if="history">
        <span
          aria-hidden="true"
          class="text-11 text-(--d-faint-text)"
        >·</span>
        <Transition
          name="t-swap"
          mode="out-in"
        >
          <span
            :key="history.count"
            data-testid="artifact-history-count"
            class="text-11 text-(--d-faint-text) tabular-nums"
          >{{ t('editor.artifactHistory.count', { n: history.count }, history.count) }}</span>
        </Transition>
      </template>
    </header>

    <ul
      v-if="history && rows.length > 0"
      :aria-label="t('editor.artifactHistory.versions')"
      class="m-0 min-h-0 max-h-70 flex-1 list-none overflow-y-auto px-1 pb-1"
    >
      <li
        v-for="(row, index) in rows"
        :key="row.version"
        data-testid="artifact-history-row"
        :data-version="row.version"
        :data-current="index === 0 || undefined"
        :data-doomed="doomed(row.version) || undefined"
        class="group grid min-h-8.5 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-2 rounded-7 ps-2.5 pe-1.5 text-12 hover:bg-(--d-hover) focus-within:bg-(--d-hover) data-doomed:bg-[color-mix(in_srgb,var(--d-danger-fill)_8%,transparent)]"
        :class="arrived.has(row.version) && 'd-row-arrive'"
      >
        <span class="font-mono text-11 text-(--d-faint-text) tabular-nums group-data-current:font-semibold group-data-current:text-(--d-info-text) group-data-doomed:line-through group-data-doomed:opacity-60">v{{ row.version }}</span>
        <span class="flex min-w-0 items-center gap-1.75 group-data-doomed:line-through group-data-doomed:opacity-60">
          <component
            :is="SOURCE_ICONS[row.source]"
            aria-hidden="true"
            class="size-3.5 flex-none"
            :class="row.source === 'user' ? 'text-(--d-accent-text)' : 'text-(--d-faint)'"
          />
          <span class="min-w-0 truncate">{{ rowText(row) }}</span>
        </span>
        <span class="grid justify-items-end *:[grid-area:1/1]">
          <span
            v-if="index === 0"
            class="rounded-full bg-(--d-info-fill)/15 px-1.5 py-px text-10.5 font-medium text-(--d-info-text)"
          >{{ t('editor.artifactHistory.current') }}</span>
          <template v-else>
            <time
              v-if="dated(row.createdAt)"
              :datetime="new Date(row.createdAt).toISOString()"
              class="pointer-events-none text-11 whitespace-nowrap text-(--d-faint) transition-opacity duration-120 group-hover:opacity-0 group-focus-within:opacity-0"
            >{{ versionAge(row.createdAt, now, locale) }}</time>
            <!-- relative: the actions paint above the age they share a cell with, which stacks on its own while it fades -->
            <span
              data-testid="artifact-history-actions"
              class="relative flex gap-0.5 opacity-0 transition-opacity duration-150 ease-out group-hover:opacity-100 group-focus-within:opacity-100"
            >
              <Button
                type="button"
                variant="outline"
                data-role="restore"
                data-testid="artifact-history-restore"
                :class="[ROW_BUTTON, 'border-(--d-border2) bg-(--d-card) px-2 font-normal text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text)']"
                :aria-label="t('editor.artifactHistory.restoreAria', { n: row.version })"
                :aria-disabled="busy || undefined"
                @click="restore(row)"
              >{{ t('editor.artifactHistory.restore') }}</Button>
              <Button
                v-if="olderThan(row.version) > 0"
                type="button"
                variant="ghost"
                size="icon"
                data-role="older"
                data-testid="artifact-history-delete-older"
                :class="[ROW_BUTTON, 'w-6 text-(--d-muted) hover:bg-(--d-border2) hover:text-(--d-danger-text)']"
                :aria-label="t('editor.artifactHistory.deleteOlder', { n: row.version })"
                :title="t('editor.artifactHistory.deleteOlder', { n: row.version })"
                :aria-disabled="busy || undefined"
                @click="askDelete(row)"
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </span>
          </template>
        </span>
      </li>
    </ul>
    <div
      v-else-if="history === undefined && !loadFailed"
      role="status"
      aria-busy="true"
      data-testid="artifact-history-loading"
      :aria-label="t('editor.artifactHistory.loading')"
      class="grid min-h-8.5 grid-cols-[2.25rem_minmax(0,1fr)_3rem] items-center gap-2 px-3.5 pb-1"
    >
      <span
        v-for="width in ['w-6', 'w-40', 'w-10']"
        :key="width"
        aria-hidden="true"
        class="relative block h-2 max-w-full overflow-hidden rounded-full bg-(--d-border2) text-(--d-text)"
        :class="width"
      ><span class="d-sheen" /></span>
    </div>
    <div
      v-else-if="loadFailed"
      role="alert"
      data-testid="artifact-history-error"
      class="flex flex-col items-start gap-2 px-3 pt-1 pb-3 text-12 text-(--d-muted)"
    >
      <span class="flex items-start gap-1.5">
        <TriangleAlert
          aria-hidden="true"
          class="mt-0.5 size-3.5 shrink-0 text-(--d-warning-text)"
        />{{ t('editor.artifactHistory.readFailed') }}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="artifact-history-retry"
        class="d-press h-7 gap-1.5 rounded-8 border-(--d-border2) bg-transparent px-2.75 text-12 font-normal text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3"
        @click="loadFailed = false; load()"
      >
        <RotateCcw aria-hidden="true" />{{ t('editor.artifactHistory.tryAgain') }}
      </Button>
    </div>
    <p
      v-else
      data-testid="artifact-history-empty"
      class="m-0 px-3 pt-1 pb-3 text-12 text-(--d-muted)"
    >
      {{ t('editor.artifactHistory.empty') }}
    </p>

    <Transition name="t-strip">
      <div
        v-if="confirming !== undefined"
        role="alertdialog"
        :aria-labelledby="`${ids}-confirm`"
        data-testid="artifact-history-confirm"
        class="flex shrink-0 flex-wrap items-center gap-2 border-t border-[color-mix(in_srgb,var(--d-danger-fill)_35%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,var(--d-card))] px-3 py-2.5 text-12"
      >
        <p
          :id="`${ids}-confirm`"
          class="m-0 basis-full"
        >
          {{ t('editor.artifactHistory.deleteConfirm', { count: olderThan(confirming), n: confirming }, olderThan(confirming)) }}
        </p>
        <Button
          type="button"
          variant="outline"
          data-testid="artifact-history-cancel"
          class="d-press ms-auto h-7 rounded-8 border-(--d-border2) bg-transparent px-2.75 text-12 font-normal text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0"
          @click="cancelDelete"
        >
          {{ t('editor.artifactHistory.cancel') }}
        </Button>
        <Button
          type="button"
          data-testid="artifact-history-delete"
          class="d-press h-7 rounded-8 bg-(--d-danger-fill) px-2.75 text-12 font-semibold text-(--d-on-danger) hover:bg-(--d-danger-fill) hover:text-(--d-on-danger) hover:brightness-110 focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled)"
          :aria-disabled="busy || undefined"
          @click="deleteOlder"
        >
          {{ t('editor.artifactHistory.deleteVersions') }}
        </Button>
      </div>
    </Transition>

    <p
      v-if="alert"
      role="alert"
      data-testid="artifact-history-alert"
      class="m-0 shrink-0 border-t border-(--d-border) px-3 py-2 text-11.5 text-(--d-danger-text)"
    >
      {{ alert }}
    </p>

    <footer
      v-if="history"
      data-testid="artifact-history-footer"
      class="flex shrink-0 items-center gap-2 border-t border-(--d-border) bg-(--d-panel) px-3 py-2 text-11 text-(--d-faint-text)"
    >
      <HardDrive
        aria-hidden="true"
        class="size-3.5 flex-none"
      />
      <span
        data-testid="artifact-history-size"
        class="min-w-0 truncate"
      >{{ size }}</span>
    </footer>
    <p
      role="status"
      aria-live="polite"
      data-testid="artifact-history-status"
      class="sr-only"
    >
      {{ announcement }}
    </p>
  </section>
</template>
