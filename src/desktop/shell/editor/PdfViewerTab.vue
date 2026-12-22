<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleAlert, FileWarning, FileX2, FolderSearch, LoaderCircle, PenLine, RotateCw, Save } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import type { ContentBounds, DamoclesShellApi, ShellEditorTab, ShellPdfViewer, ShellPlatform } from '../../preload/shell-channels';
import { watchContentBounds } from '../content-bounds';
import { EDITOR_STORE } from './editor-store';
import { tabFileName } from './editor-place';
import { fileSize } from './file-size';
import OfflinePlaceholder from './OfflinePlaceholder.vue';
import PageStandIn from './PageStandIn.vue';
import PdfFindBar from './PdfFindBar.vue';
import PdfPasswordCard from './PdfPasswordCard.vue';
import PdfToolbar from './PdfToolbar.vue';
import { pdfKeyshortcuts } from './pdf-keys';

const props = defineProps<{ api: DamoclesShellApi; tab: ShellEditorTab & { viewer: ShellPdfViewer }; platform: ShellPlatform }>();
const { t, locale } = useI18n();
const store = inject(EDITOR_STORE, null);

const viewer = computed(() => props.tab.viewer);
const name = computed(() => tabFileName(props.tab));
const stage = ref<HTMLElement | null>(null);
const card = ref<HTMLElement | null>(null);
const remoteHost = computed(() => viewer.value.status === 'offline' || viewer.value.status === 'oldServer');
const asksPassword = computed(() => viewer.value.status === 'password' || viewer.value.status === 'wrong-password');
const percentText = (percent: number): string => new Intl.NumberFormat(locale.value, { style: 'percent', maximumFractionDigits: 0 }).format(percent / 100);
const saveKeys = computed(() => pdfKeyshortcuts('saveCopy', props.platform));

function focusPages(): void {
  stage.value?.querySelector<HTMLElement>('[data-testid="page-stand-in"]')?.focus();
}

// Focus on what is about to leave goes to the pages rather than to nowhere; call before the render that removes it.
function keepFocusFrom(leaving: Element | null | undefined): void {
  if (leaving?.contains(document.activeElement)) focusPages();
}

// The live region outlives every state of the tab, since screen readers skip a region inserted with its text.
const announcement = ref('');
function announce(text: string): void {
  announcement.value = '';
  void nextTick(() => { announcement.value = text; });
}

watch(() => viewer.value.status, (status, before) => {
  if (status === 'loading') announce(t('editor.pdf.loading', { name: name.value, percent: percentText(viewer.value.loadedPercent) }));
  else if (status === 'damaged') announce(t('editor.pdf.damagedSpoken'));
  else if (status === 'readError') announce(t('editor.loadFailed', { name: name.value }));
  else if (status === 'ready' && (before === 'password' || before === 'wrong-password')) announce(t('editor.pdf.opened', { name: name.value }));
}, { immediate: true });

const loadedText = computed(() => {
  const size = viewer.value.sizeBytes;
  if (size === undefined) return undefined;
  return t('editor.pdf.loadedOf', { loaded: fileSize(Math.round((size * viewer.value.loadedPercent) / 100), locale.value), total: fileSize(size, locale.value) });
});

// The view highlights the matches until find-close, so whatever ends the bar sends it.
const findOpen = ref(false);
const findBar = ref<InstanceType<typeof PdfFindBar> | null>(null);
let findOpener: HTMLElement | undefined;

async function openFind(opener?: HTMLElement): Promise<void> {
  if (viewer.value.status !== 'ready') return;
  if (!findOpen.value) findOpener = opener;
  findOpen.value = true;
  await nextTick();
  findBar.value?.focus();
}

function endFind(): void {
  findOpen.value = false;
  findOpener = undefined;
  void props.api.viewerAction({ tabId: props.tab.id, action: { kind: 'find-close' } }).catch((error: unknown) => {
    console.error('[pdf viewer] main refused find-close', error);
  });
}

function closeFind(): void {
  if (!findOpen.value) return;
  // Back where find was opened from while it still shows (More actions hides Rotate and Find below 40rem), else the pages.
  const opener = findOpener;
  endFind();
  if (opener?.isConnected && opener.offsetParent !== null) opener.focus();
  else focusPages();
}

function toggleFind(opener: HTMLElement): void {
  if (findOpen.value) closeFind();
  else void openFind(opener);
}

let stopCommands: (() => void) | undefined;
onMounted(() => {
  stopCommands = store?.setCommandTarget(props.tab.id, async (command) => {
    if (command === 'findInPdf') await openFind();
  });
});

// A reload in flight keeps its button focusable (aria-disabled) and refuses a second click.
const reloading = ref(false);
async function reload(): Promise<void> {
  if (reloading.value) return;
  reloading.value = true;
  try {
    await props.api.viewerAction({ tabId: props.tab.id, action: 'reload' });
  } catch (error) {
    // Main toasts a failure the user should see.
    console.error('[pdf viewer] main refused reload', error);
  } finally {
    reloading.value = false;
  }
}

// The original never changes, so filled fields live only in the view until a copy holds them.
const strip = ref<HTMLElement | null>(null);
const diskStrip = ref<HTMLElement | null>(null);
const statusCard = ref<HTMLElement | null>(null);
const passwordCard = ref<InstanceType<typeof PdfPasswordCard> | null>(null);
const placeholder = ref<InstanceType<typeof OfflinePlaceholder> | null>(null);

// These run before the render, while what leaves still holds focus.
watch(() => viewer.value.filled, (filled) => {
  if (filled) announce(t('editor.pdf.filledSpoken'));
  else keepFocusFrom(strip.value);
});
watch(() => viewer.value.disk, () => keepFocusFrom(diskStrip.value));
watch(() => viewer.value.status, (status) => {
  keepFocusFrom(statusCard.value);
  if (!asksPassword.value) keepFocusFrom(passwordCard.value?.$el as Element | undefined);
  if (status !== 'ready' && findOpen.value) {
    keepFocusFrom(findBar.value?.$el as Element | undefined);
    endFind();
  }
});
// The pages' stop comes back with the card, after the render that removes the placeholder.
watch(remoteHost, (now) => {
  if (now || !(placeholder.value?.$el as Element | undefined)?.contains(document.activeElement)) return;
  void nextTick(focusPages);
});

// a copy and a print never run together; either disables both until it ends
const copying = computed(() => viewer.value.copy !== undefined || viewer.value.print !== undefined);
// a filled PDF whose file changed before main kept its original has no copy to save
const saveOff = computed(() => viewer.value.status !== 'ready' || copying.value || viewer.value.original === 'lost');
const printOff = computed(() => viewer.value.status !== 'ready' || copying.value || viewer.value.printPermission === 'forbidden');

async function saveCopy(): Promise<void> {
  if (saveOff.value) return;
  try {
    // Resolves once the copy is saved, cancelled or failed; main shows the outcome as a toast.
    await props.api.viewerAction({ tabId: props.tab.id, action: { kind: 'save-copy' } });
  } catch (error) {
    console.error('[pdf viewer] main refused save-copy', error);
  }
}

async function cancelCopy(): Promise<void> {
  announce(t('editor.pdf.cancelled'));
  try {
    await props.api.viewerAction({ tabId: props.tab.id, action: { kind: 'cancel-copy' } });
  } catch (error) {
    console.error('[pdf viewer] main refused cancel-copy', error);
  }
}

const root = ref<HTMLElement | null>(null);

async function print(): Promise<void> {
  // with this tab's print dialog open, main brings that dialog forward
  if (printOff.value && viewer.value.print?.phase !== 'opening') return;
  try {
    // Resolves once the print ended, or at once when it brought an open dialog forward; main toasts a failure.
    await props.api.viewerAction({ tabId: props.tab.id, action: { kind: 'print' } });
  } catch (error) {
    console.error('[pdf viewer] main refused print', error);
  }
}

async function cancelPrint(): Promise<void> {
  announce(t('editor.pdf.cancelled'));
  // Print, or More actions while the pane is too narrow to show it; before the band leaves with focus inside it
  const printButton = root.value?.querySelector<HTMLElement>('[data-testid="pdf-print"]');
  const back = printButton?.offsetParent !== null ? printButton : root.value?.querySelector<HTMLElement>('[data-testid="pdf-more-actions"]');
  back?.focus();
  try {
    await props.api.viewerAction({ tabId: props.tab.id, action: { kind: 'cancel-print' } });
  } catch (error) {
    console.error('[pdf viewer] main refused cancel-print', error);
  }
}

// Said whenever the copy reaches the print host, so a print too quick for the band still says it.
watch(() => viewer.value.print?.phase, (phase) => {
  if (phase === 'opening') announce(t('editor.pdf.printOpening'));
});

// The band, a copy's or a print's progress, shows once the wait passes this, so a quick copy or print never flashes it.
const BAND_DELAY_MS = 300;
const bandShown = ref(false);
const bandTitleId = useId();
let bandTimer: ReturnType<typeof setTimeout> | undefined;
const waiting = computed(() => viewer.value.print !== undefined || (viewer.value.copy !== undefined && viewer.value.copy.phase !== 'choosing'));
const band = ref<HTMLElement | null>(null);
watch(waiting, (now) => {
  clearTimeout(bandTimer);
  bandTimer = undefined;
  if (!now) {
    keepFocusFrom(band.value);
    bandShown.value = false;
    return;
  }
  bandTimer = setTimeout(() => {
    bandShown.value = true;
    // the print dialog's opening was said already
    if (viewer.value.print?.phase !== 'opening') announce(bandStart());
  }, BAND_DELAY_MS);
}, { immediate: true });

const MIB = 1024 * 1024;
const megabytes = (bytes: number, total: number): string => new Intl.NumberFormat(locale.value, { maximumFractionDigits: total < 10 * MIB ? 1 : 0 }).format(bytes / MIB);
const plain = computed(() => new Intl.NumberFormat(locale.value, { useGrouping: false }));

function bandStart(): string {
  const copy = viewer.value.copy;
  const host = viewer.value.hostName;
  if (viewer.value.print !== undefined) return t('editor.pdf.startPrint', { name: name.value });
  if (copy?.phase === 'loading') return host === undefined ? t('editor.pdf.startLoadLocal', { name: name.value }) : t('editor.pdf.startLoad', { name: name.value, host });
  if (copy?.kind === 'plain' && host !== undefined) return t('editor.pdf.startCopy', { name: name.value, host });
  return t('editor.pdf.startSave', { name: name.value });
}

function loadedCount(bytesDone: number, bytesTotal: number): string {
  const counts = { done: megabytes(bytesDone, bytesTotal), total: megabytes(bytesTotal, bytesTotal) };
  const host = viewer.value.hostName;
  return host === undefined ? t('editor.pdf.bandLoadedLocal', counts) : t('editor.pdf.bandLoaded', { ...counts, host });
}

const bandCount = computed(() => {
  const job = viewer.value.print;
  if (job !== undefined) {
    if (job.phase === 'loading') return loadedCount(job.bytesDone, job.bytesTotal);
    if (job.phase === 'preparing') return t('editor.pdf.bandPages', { done: plain.value.format(job.pagesDone), total: plain.value.format(job.pagesTotal) }, job.pagesTotal);
    return t('editor.pdf.printOpening');
  }
  const copy = viewer.value.copy;
  if (copy === undefined) return '';
  const host = viewer.value.hostName;
  if (copy.bytesTotal === undefined) return t('editor.pdf.bandWritten', { done: megabytes(copy.bytesDone, copy.bytesDone) });
  if (copy.phase === 'loading') return loadedCount(copy.bytesDone, copy.bytesTotal);
  const counts = { done: megabytes(copy.bytesDone, copy.bytesTotal), total: megabytes(copy.bytesTotal, copy.bytesTotal) };
  return host === undefined ? t('editor.pdf.bandCopiedLocal', counts) : t('editor.pdf.bandCopied', { ...counts, host });
});
const share = (done: number, total: number): number | undefined => (total > 0 ? Math.min(100, Math.round((done / total) * 100)) : undefined);
const bandPercent = computed(() => {
  const job = viewer.value.print;
  if (job?.phase === 'loading') return share(job.bytesDone, job.bytesTotal);
  if (job?.phase === 'preparing') return share(job.pagesDone, job.pagesTotal);
  if (job !== undefined) return undefined;
  const copy = viewer.value.copy;
  return copy?.bytesTotal ? share(copy.bytesDone, copy.bytesTotal) : undefined;
});

// The card's corner radius inside its border, in CSS px, which main rounds the view's corners to.
function cardInnerRadius(): number {
  const element = card.value;
  if (!element) return 0;
  const style = getComputedStyle(element);
  return Math.max(0, (Number.parseFloat(style.borderTopLeftRadius) || 0) - (Number.parseFloat(style.borderTopWidth) || 0));
}

// Main covers the stage with the view only while the PDF shows and the stage has room; otherwise the shell's state shows,
// and a hidden editor pane (display: none) measures empty.
let lastBounds: ContentBounds | undefined;
function report(): void {
  const bounds = lastBounds;
  const shown = bounds !== undefined && bounds.width > 0 && bounds.height > 0 && viewer.value.status === 'ready';
  props.api.reportViewerBounds(shown ? { tabId: props.tab.id, ...bounds, radius: cardInnerRadius() } : null);
}

let stopBounds: (() => void) | undefined;
let watched: HTMLElement | null | undefined;
function watchStage(element: HTMLElement | null): void {
  if (element === watched) return;
  watched = element;
  stopBounds?.();
  stopBounds = undefined;
  lastBounds = undefined;
  if (!element) {
    report();
    return;
  }
  const neighbours = [...document.querySelectorAll<HTMLElement>('[data-testid="title-bar"], [data-testid="layout-grid"], [data-testid^="grid-pane-"]')];
  stopBounds = watchContentBounds(element, neighbours, (bounds) => {
    lastBounds = bounds;
    report();
  });
}
// The card leaves while the host is offline or too old, and comes back with a new stage.
watch(stage, watchStage, { flush: 'post' });
watch(() => viewer.value.status, report);
onMounted(() => watchStage(stage.value));
onBeforeUnmount(() => {
  // the view stays live behind another tab, and its highlights would show with no bar when this one comes back
  if (findOpen.value) endFind();
  clearTimeout(bandTimer);
  stopCommands?.();
  stopBounds?.();
  props.api.reportViewerBounds(null);
});

// The basis is the message's readable measure: with less room beside it, the buttons wrap below.
const STRIP_MESSAGE = 'flex min-w-0 flex-[1_1_18rem] items-center gap-3';
const STRIP_BUTTON = 'd-press h-6.5 shrink-0 gap-1.5 rounded-7 border-(--d-border2) bg-(--d-card) px-2.5 text-12 hover:border-(--d-accent-fill) hover:bg-(--d-card) aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled) [&_svg]:size-3.25';
const FILL_BUTTON = 'd-press h-6.5 shrink-0 gap-1.5 rounded-7 border border-transparent bg-(--d-accent-fill) px-2.5 text-12 font-semibold text-(--d-on-accent) hover:bg-(--d-accent-fill) hover:brightness-110 aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled) aria-disabled:hover:brightness-100 [&_svg]:size-3.25';
const CARD_BUTTON = 'd-press h-7 gap-1.5 rounded-7 border-(--d-border2) bg-(--d-card) px-3 text-12 hover:border-(--d-accent-fill) hover:bg-(--d-card) aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled) [&_svg]:size-3.5';
</script>

<template>
  <div
    ref="root"
    data-testid="pdf-viewer-tab"
    class="@container/pane absolute inset-0 flex flex-col"
  >
    <p
      role="status"
      data-testid="pdf-viewer-announcer"
      class="sr-only"
    >
      {{ announcement }}
    </p>
    <Transition name="t-up">
      <div
        v-if="viewer.disk === 'changed'"
        ref="diskStrip"
        role="alert"
        data-testid="pdf-viewer-changed"
        class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[color-mix(in_srgb,var(--d-warning-fill)_35%,transparent)] bg-(--strip-warning) px-3.5 py-1.75"
      >
        <div :class="STRIP_MESSAGE">
          <span class="flex size-6 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_srgb,var(--d-warning-fill)_18%,transparent)] text-(--d-warning-text)">
            <FileWarning
              aria-hidden="true"
              class="size-3.5"
            />
          </span>
          <!-- One line, so the space between the sentences survives the template's whitespace condensing. -->
          <p class="min-w-0 flex-1 text-12 wrap-anywhere text-(--d-text)">
            <span class="font-semibold">{{ t('editor.conflict.title', { name }) }}</span> <span class="text-(--d-muted)">{{ t(viewer.original === 'lost' ? 'editor.pdf.lost' : viewer.filled ? 'editor.pdf.changedFilled' : 'editor.pdf.changed') }}</span>
          </p>
        </div>
        <div class="ms-auto flex flex-wrap items-center justify-end gap-1.5">
          <Button
            v-if="viewer.filled"
            size="sm"
            variant="outline"
            data-testid="pdf-viewer-changed-save"
            :class="STRIP_BUTTON"
            :aria-keyshortcuts="saveKeys"
            :aria-disabled="saveOff || undefined"
            :aria-busy="copying || undefined"
            @click="saveCopy"
          >
            <Save aria-hidden="true" />{{ t('editor.pdf.saveACopy') }}
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-testid="pdf-viewer-reload"
            :class="STRIP_BUTTON"
            :aria-disabled="reloading || undefined"
            :aria-busy="reloading || undefined"
            @click="reload"
          >
            <RotateCw aria-hidden="true" />{{ t('editor.pdf.reload') }}
          </Button>
        </div>
      </div>
      <div
        v-else-if="viewer.disk === 'deleted'"
        ref="diskStrip"
        role="alert"
        data-testid="pdf-viewer-deleted"
        class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[color-mix(in_srgb,var(--d-danger-fill)_35%,transparent)] bg-(--strip-danger) px-3.5 py-1.75"
      >
        <div :class="STRIP_MESSAGE">
          <span class="flex size-6 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_srgb,var(--d-danger-fill)_18%,transparent)] text-(--d-danger-text)">
            <FileX2
              aria-hidden="true"
              class="size-3.5"
            />
          </span>
          <p class="min-w-0 flex-1 text-12 wrap-anywhere text-(--d-text)">
            <span class="font-semibold">{{ t('editor.pdf.deleted', { name }) }}</span> <span class="text-(--d-muted)">{{ t(viewer.original === 'lost' ? 'editor.pdf.lost' : 'editor.pdf.deletedDetail') }}</span>
          </p>
        </div>
        <Button
          v-if="viewer.filled"
          size="sm"
          variant="outline"
          data-testid="pdf-viewer-deleted-save"
          :class="[STRIP_BUTTON, 'ms-auto']"
          :aria-keyshortcuts="saveKeys"
          :aria-disabled="saveOff || undefined"
          :aria-busy="copying || undefined"
          @click="saveCopy"
        >
          <Save aria-hidden="true" />{{ t('editor.pdf.saveACopy') }}
        </Button>
      </div>
    </Transition>

    <OfflinePlaceholder
      v-if="remoteHost"
      ref="placeholder"
      class="min-h-0 flex-1"
      :api="api"
      :host-name="viewer.hostName ?? ''"
      :host-id="viewer.hostId"
      :update-text="viewer.status === 'oldServer' ? t('editor.pdf.updateServer', { host: viewer.hostName ?? '' }) : undefined"
    />
    <div
      v-else
      role="group"
      :aria-label="t('editor.pdf.label')"
      class="flex min-h-0 flex-1 flex-col"
    >
      <PdfToolbar
        :api="api"
        :tab-id="tab.id"
        :viewer="viewer"
        :find-open="findOpen"
        :platform="platform"
        @toggle-find="toggleFind"
        @announce="announce"
        @save-copy="saveCopy"
        @print="print"
      />
      <Transition name="t-up">
        <div
          v-if="viewer.filled && viewer.disk === 'current'"
          ref="strip"
          data-testid="pdf-viewer-filled"
          class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-(--d-info-fill)/28 bg-(--strip-info) px-3.5 py-1.75"
        >
          <div :class="STRIP_MESSAGE">
            <span class="flex size-6 shrink-0 items-center justify-center rounded-md bg-(--d-info-fill)/18 text-(--d-info-text)">
              <PenLine
                aria-hidden="true"
                class="size-3.5"
              />
            </span>
            <!-- One line, so the space between the sentences survives the template's whitespace condensing. -->
            <p class="min-w-0 flex-1 text-12 wrap-anywhere text-(--d-text)">
              <strong class="font-semibold">{{ t('editor.pdf.filled') }}</strong> <span class="text-(--d-muted)">{{ viewer.hostName === undefined ? t('editor.pdf.filledLocal') : t('editor.pdf.filledRemote', { host: viewer.hostName }) }}</span>
            </p>
          </div>
          <Button
            size="sm"
            data-testid="pdf-viewer-filled-save"
            :class="[FILL_BUTTON, 'ms-auto']"
            :aria-keyshortcuts="saveKeys"
            :aria-disabled="saveOff || undefined"
            :aria-busy="copying || undefined"
            @click="saveCopy"
          >
            <Save aria-hidden="true" />{{ t('editor.pdf.saveACopy') }}
          </Button>
        </div>
      </Transition>
      <!-- The band: a copy's progress in MB, or a print's in MB loaded then pages, once its wait passes BAND_DELAY_MS. -->
      <Transition name="t-up">
        <div
          v-if="bandShown && (viewer.print ?? viewer.copy) !== undefined"
          ref="band"
          data-testid="pdf-viewer-band"
          :data-kind="viewer.print === undefined ? 'copy' : 'print'"
          :data-phase="(viewer.print ?? viewer.copy)?.phase"
          class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-(--d-info-fill)/28 bg-(--strip-info) px-3.5 py-1.75"
        >
          <div :class="STRIP_MESSAGE">
            <span class="flex size-6 shrink-0 items-center justify-center rounded-md bg-(--d-info-fill)/18 text-(--d-info-text)">
              <LoaderCircle
                aria-hidden="true"
                class="d-spinning size-3.5"
              />
            </span>
            <div class="flex min-w-0 flex-1 flex-col gap-1.5">
              <p class="text-12 wrap-anywhere text-(--d-text)">
                <strong
                  :id="bandTitleId"
                  class="font-semibold"
                >{{ viewer.print === undefined ? t('editor.pdf.band') : t('editor.pdf.bandPrint') }}</strong> <span
                  data-testid="pdf-viewer-band-count"
                  class="text-(--d-muted) tabular-nums"
                >{{ bandCount }}</span>
              </p>
              <!-- Named by the band's title, not by reka's percent label. -->
              <Progress
                :model-value="bandPercent ?? null"
                :get-value-label="() => undefined"
                :get-value-text="() => bandCount"
                :aria-labelledby="bandTitleId"
                class="h-1 bg-(--d-border)"
              />
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            data-testid="pdf-viewer-band-cancel"
            :class="[STRIP_BUTTON, 'ms-auto']"
            @click="viewer.print === undefined ? cancelCopy() : cancelPrint()"
          >
            {{ t('editor.pdf.bandCancel') }}
          </Button>
        </div>
      </Transition>
      <PdfFindBar
        v-if="findOpen"
        ref="findBar"
        :api="api"
        :tab-id="tab.id"
        :find="viewer.find"
        @close="closeFind"
      />
      <!-- The view sits in a rounded card inset from the pane. -->
      <div class="min-h-0 flex-1 bg-(--d-pane-editor) p-3.5">
        <div
          ref="card"
          data-testid="pdf-viewer-card"
          :data-status="viewer.status"
          class="relative size-full overflow-hidden rounded-10 border border-(--d-border) bg-(--d-panel) shadow-[0_0.75rem_2rem_-1.25rem_var(--d-scrim)]"
        >
          <!-- Main lays the view over exactly this element and rounds its corners to the card's; the states below show only
               while main shows no view. -->
          <div
            ref="stage"
            data-testid="pdf-viewer-stage"
            class="absolute inset-0 rounded-[inherit]"
          >
            <PageStandIn
              :api="api"
              :tab-id="tab.id"
              :shows="viewer.status === 'ready'"
            />
            <PdfPasswordCard
              v-if="asksPassword"
              ref="passwordCard"
              :api="api"
              :tab-id="tab.id"
              :name="name"
              :wrong="viewer.status === 'wrong-password'"
            />
            <Transition
              v-else
              name="t-fade"
              mode="out-in"
            >
              <div
                v-if="viewer.status !== 'ready'"
                :key="viewer.status"
                ref="statusCard"
                :aria-hidden="viewer.status === 'loading' ? 'true' : undefined"
                data-testid="pdf-viewer-status"
                :data-status="viewer.status"
                class="absolute inset-0 flex flex-col items-center justify-center gap-2.5 overflow-auto p-6 text-center"
              >
                <span class="d-state-icon flex size-10 shrink-0 items-center justify-center rounded-xl border border-(--d-border) bg-(--d-bg) text-(--d-faint-text)">
                  <LoaderCircle
                    v-if="viewer.status === 'loading'"
                    aria-hidden="true"
                    class="d-spinning size-5"
                  />
                  <FileX2
                    v-else-if="viewer.status === 'damaged'"
                    aria-hidden="true"
                    class="size-5 text-(--d-danger-text)"
                  />
                  <CircleAlert
                    v-else
                    aria-hidden="true"
                    class="size-5 text-(--d-danger-text)"
                  />
                </span>
                <template v-if="viewer.status === 'loading'">
                  <p class="max-w-80 text-12.5 font-medium text-pretty text-(--d-text) tabular-nums">
                    {{ t('editor.pdf.loading', { name, percent: percentText(viewer.loadedPercent) }) }}
                  </p>
                  <div class="h-1 w-full max-w-48 overflow-hidden rounded-full bg-(--d-border)">
                    <div
                      class="h-full rounded-full bg-(--d-accent-fill) transition-[width] duration-300"
                      :style="{ width: `${viewer.loadedPercent}%` }"
                    />
                  </div>
                  <p
                    v-if="loadedText !== undefined"
                    class="text-11.5 text-(--d-muted) tabular-nums"
                  >
                    {{ loadedText }}
                  </p>
                </template>
                <template v-else-if="viewer.status === 'damaged'">
                  <p class="text-12.5 font-medium text-(--d-text)">
                    {{ t('editor.pdf.damaged') }}
                  </p>
                  <p class="max-w-80 text-11.5 text-pretty text-(--d-muted)">
                    {{ t('editor.pdf.damagedDetail') }}
                  </p>
                  <Button
                    v-if="tab.revealable"
                    size="sm"
                    variant="outline"
                    data-testid="pdf-viewer-reveal"
                    :class="['mt-1', CARD_BUTTON]"
                    @click="api.editorTab({ action: 'revealInExplorer', tabId: tab.id })"
                  >
                    <FolderSearch aria-hidden="true" />{{ t('editor.menu.revealInExplorer') }}
                  </Button>
                </template>
                <template v-else>
                  <p class="max-w-80 text-12.5 text-pretty text-(--d-muted)">
                    {{ t('editor.loadFailed', { name }) }}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="pdf-viewer-retry"
                    :class="['mt-1', CARD_BUTTON]"
                    :aria-disabled="reloading || undefined"
                    :aria-busy="reloading || undefined"
                    @click="reload"
                  >
                    <RotateCw aria-hidden="true" />{{ t('editor.pdf.retry') }}
                  </Button>
                </template>
              </div>
            </Transition>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
