<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown, ChevronLeft, ChevronRight, Ellipsis, Printer, RotateCw, Save, Search, ZoomIn, ZoomOut } from 'lucide-vue-next';
import { PDF_ZOOM_PRESETS, PDF_ZOOM_STEP_PERCENTS, type PdfCommand } from '@shared/file-viewer-api';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { OverlayMenuItem, OverlayRect } from '../../preload/overlay-channels';
import type { DamoclesShellApi, ShellPdfViewer, ShellPlatform } from '../../preload/shell-channels';
import { TOOLBAR_BUTTON } from './design-toolbar';
import { pdfKeyLabel, pdfKeyshortcuts, type PdfKey } from './pdf-keys';

// The PDF tab's toolbar: every control asks main, which passes the command to the tab's view; the view's report comes back
// as `viewer`. Zoom and More actions are menus of the overlay, since the view covers any menu the shell would draw.
const props = defineProps<{
  api: Pick<DamoclesShellApi, 'viewerAction' | 'requestOverlay'>;
  tabId: string;
  viewer: ShellPdfViewer;
  findOpen: boolean;
  platform: ShellPlatform;
}>();
const emit = defineEmits<{ toggleFind: [opener: HTMLElement]; announce: [text: string]; saveCopy: []; print: [] }>();
const { t, locale } = useI18n();

const keyLabel = (key: PdfKey): string => pdfKeyLabel(key, props.platform);
const keyshortcuts = (key: PdfKey): string => pdfKeyshortcuts(key, props.platform);

const ready = computed(() => props.viewer.status === 'ready');
// A remote PDF's copy is saved on this computer, never beside the original on its host.
const saveLabel = computed(() => t(props.viewer.hostName === undefined ? 'editor.pdf.saveCopy' : 'editor.pdf.saveCopyRemote'));
const saveTitle = computed(() => (props.viewer.hostName === undefined
  ? t('editor.pdf.saveCopyTitle', { shortcut: keyLabel('saveCopy') })
  : t('editor.pdf.saveCopyRemoteTitle', { host: props.viewer.hostName, shortcut: keyLabel('saveCopy') })));
// A copy and a print never run together; either disables both until it ends.
const busy = computed(() => props.viewer.copy !== undefined || props.viewer.print !== undefined);
// a lost original disables Save a copy for good
const saveOff = computed(() => !ready.value || busy.value || props.viewer.original === 'lost');
const printForbidden = computed(() => props.viewer.printPermission === 'forbidden');
const printOff = computed(() => !ready.value || busy.value || printForbidden.value);
// while this tab's print dialog is open, Print asks main to bring that dialog forward instead of starting another
const dialogOpen = computed(() => props.viewer.print?.phase === 'opening');

function saveCopy(): void {
  if (!saveOff.value) emit('saveCopy');
}

function print(): void {
  if (!printOff.value || dialogOpen.value) emit('print');
}
const plain = computed(() => new Intl.NumberFormat(locale.value, { useGrouping: false }));
const percentText = (percent: number): string => new Intl.NumberFormat(locale.value, { style: 'percent', maximumFractionDigits: 0 }).format(percent / 100);

async function send(action: PdfCommand): Promise<void> {
  try {
    await props.api.viewerAction({ tabId: props.tabId, action });
  } catch (error) {
    // Main toasts a failure the user should see.
    console.error(`[pdf viewer] main refused ${action.kind}`, error);
  }
}

// The page field, "4 / 120": a number outside the document keeps the page and says why.
const INVALID_SHOWN_MS = 1200;
const pageField = ref<HTMLInputElement | null>(null);
const pageFieldId = useId();
const pageCountId = useId();
const draft = ref('');
const invalid = ref(false);
// Set from the first key typed until Enter, Escape or leaving the field; otherwise the field follows the view's page.
const dirty = ref(false);
// The page asked for until the view reports a page, so Enter and the change event that follows it ask once.
const requested = ref<number>();
watch(() => props.viewer.page, () => { requested.value = undefined; });
let invalidTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(invalidTimer));
const shownPage = computed(() => (ready.value ? plain.value.format(props.viewer.page) : '–'));
watch(shownPage, (page) => {
  if (!dirty.value && !invalid.value) draft.value = page;
}, { immediate: true });

function commitPage(): void {
  dirty.value = false;
  const value = draft.value.trim();
  if (!ready.value || value === String(requested.value ?? props.viewer.page)) return;
  const page = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(page) || page < 1 || page > props.viewer.pages) {
    invalid.value = true;
    emit('announce', t('editor.pdf.pageOut', { value: value === '' ? '–' : value, total: plain.value.format(props.viewer.pages) }, props.viewer.pages));
    clearTimeout(invalidTimer);
    invalidTimer = setTimeout(() => {
      invalid.value = false;
      draft.value = shownPage.value;
    }, INVALID_SHOWN_MS);
    return;
  }
  goTo(page);
}

function onPageKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault();
    commitPage();
    pageField.value?.select();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    dirty.value = false;
    invalid.value = false;
    draft.value = shownPage.value;
    pageField.value?.select();
  }
}

function goTo(page: number): void {
  requested.value = page;
  void send({ kind: 'goto', page });
  emit('announce', t('editor.pdf.pageOf', { n: plain.value.format(page), total: plain.value.format(props.viewer.pages) }));
}

const current = computed(() => requested.value ?? props.viewer.page);
const atFirst = computed(() => !ready.value || current.value <= 1);
const atLast = computed(() => !ready.value || current.value >= props.viewer.pages);
function step(direction: 1 | -1): void {
  if (direction < 0 ? atFirst.value : atLast.value) return;
  goTo(current.value + direction);
}

const modeWord = computed(() => {
  switch (props.viewer.zoom) {
    case 'fit-width': return t('editor.pdf.fitWidth');
    case 'fit-page': return t('editor.pdf.fitPage');
    case 'actual': return t('editor.pdf.actualSize');
    default: return undefined;
  }
});
const percent = computed(() => (ready.value ? percentText(props.viewer.percent) : '–'));
const zoomLabel = computed(() => (modeWord.value === undefined
  ? t('editor.pdf.zoomNamePercent', { percent: percent.value })
  : t('editor.pdf.zoomName', { mode: modeWord.value, percent: percent.value })));
const minStep = Math.min(...PDF_ZOOM_STEP_PERCENTS);
const maxStep = Math.max(...PDF_ZOOM_STEP_PERCENTS);
const zoomOutOff = computed(() => !ready.value || props.viewer.percent <= minStep);
const zoomInOff = computed(() => !ready.value || props.viewer.percent >= maxStep);

// A zoom or turn the toolbar asked for is spoken once the view reports it.
const speakNext = ref<'zoom' | 'rotation' | undefined>();
watch([() => props.viewer.zoom, () => props.viewer.percent], () => {
  if (speakNext.value !== 'zoom') return;
  speakNext.value = undefined;
  emit('announce', t('editor.pdf.zoomed', { label: modeWord.value ?? percent.value }));
});
watch(() => props.viewer.rotation, (rotation) => {
  if (speakNext.value !== 'rotation') return;
  speakNext.value = undefined;
  emit('announce', t('editor.pdf.rotated', { degrees: plain.value.format(rotation) }));
});

// A zoom to the mode or percent the view shows changes no report, so nothing would say it.
function zoomShown(action: PdfCommand): boolean {
  if (action.kind === 'zoom-percent') return props.viewer.zoom === 'percent' && props.viewer.percent === action.percent;
  return action.kind === 'zoom' && action.zoom === props.viewer.zoom;
}

function zoom(action: PdfCommand): void {
  speakNext.value = zoomShown(action) ? undefined : 'zoom';
  void send(action);
}

function rectOf(element: Element): OverlayRect {
  const rect = element.getBoundingClientRect();
  return { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height };
}

const menuOpen = ref<'zoom' | 'more' | undefined>();
async function menu(which: 'zoom' | 'more', trigger: HTMLElement, label: string, items: OverlayMenuItem[]): Promise<string | undefined> {
  if (!ready.value || menuOpen.value !== undefined) return undefined;
  menuOpen.value = which;
  try {
    const answer = await props.api.requestOverlay({ kind: 'menu', label, anchor: rectOf(trigger), items });
    return answer.kind === 'menu' ? answer.itemId : undefined;
  } finally {
    menuOpen.value = undefined;
  }
}

const FIT_ITEMS = [
  { id: 'fit-width', label: 'editor.pdf.fitWidth', key: 'fitWidth' },
  { id: 'fit-page', label: 'editor.pdf.fitPage' },
  { id: 'actual', label: 'editor.pdf.actualSize' },
] as const;

async function openZoomMenu(event: Event): Promise<void> {
  const { zoom: mode, percent: shown } = props.viewer;
  const items: OverlayMenuItem[] = [
    ...FIT_ITEMS.map((item): OverlayMenuItem => ({
      kind: 'item',
      id: item.id,
      label: t(item.label),
      radio: true,
      checked: mode === item.id,
      ...(item.id === 'actual' ? { shortcut: percentText(100) } : 'key' in item ? { shortcut: keyLabel(item.key) } : {}),
    })),
    { kind: 'separator' },
    ...PDF_ZOOM_PRESETS.map((preset): OverlayMenuItem => ({ kind: 'item', id: String(preset), label: percentText(preset), radio: true, checked: mode === 'percent' && shown === preset })),
  ];
  const picked = await menu('zoom', event.currentTarget as HTMLElement, t('editor.pdf.zoom'), items);
  if (picked === undefined) return;
  if (picked === 'fit-width' || picked === 'fit-page' || picked === 'actual') zoom({ kind: 'zoom', zoom: picked });
  else {
    const preset = PDF_ZOOM_PRESETS.find((each) => String(each) === picked);
    if (preset !== undefined) zoom({ kind: 'zoom-percent', percent: preset });
  }
}

function onZoomKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  void openZoomMenu(event);
}

function rotate(): void {
  if (!ready.value) return;
  speakNext.value = 'rotation';
  void send({ kind: 'rotate' });
}

function toggleFind(event: Event): void {
  if (!ready.value) return;
  emit('toggleFind', event.currentTarget as HTMLElement);
}

async function openMoreMenu(event: Event): Promise<void> {
  const trigger = event.currentTarget as HTMLElement;
  const picked = await menu('more', trigger, t('editor.pdf.moreActions'), [
    { kind: 'item', id: 'rotate', label: t('editor.pdf.rotate'), icon: 'rotate-cw' },
    { kind: 'item', id: 'find', label: t('editor.pdf.find'), icon: 'search', shortcut: keyLabel('find') },
    { kind: 'item', id: 'print', label: t('editor.pdf.printMenu'), disabled: printOff.value && !dialogOpen.value },
    { kind: 'separator' },
    { kind: 'item', id: 'save', label: saveLabel.value, shortcut: keyLabel('saveCopy'), disabled: saveOff.value },
  ]);
  if (picked === 'rotate') rotate();
  else if (picked === 'find') emit('toggleFind', trigger);
  else if (picked === 'print') print();
  else if (picked === 'save') saveCopy();
}

function onMoreKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  void openMoreMenu(event);
}

const ICON_BUTTON = cn(TOOLBAR_BUTTON, 'w-6.5 px-0');
// Below 40rem Rotate, Find, Print and Save a copy move into More actions.
const WIDE = 'flex @max-[40rem]/pane:hidden';
const ICON_ON = 'rtl:-scale-x-100';
</script>

<template>
  <div
    role="group"
    :aria-label="t('editor.pdf.toolbar')"
    data-testid="pdf-toolbar"
    class="relative z-5 flex h-8.5 shrink-0 items-center gap-1 border-b border-(--d-border) bg-(--d-pane-editor-header) px-1.5"
  >
    <Button
      variant="ghost"
      data-testid="pdf-previous-page"
      :class="ICON_BUTTON"
      :aria-label="t('editor.pdf.previousPage')"
      :title="t('editor.pdf.previousPage')"
      :aria-disabled="atFirst || undefined"
      @click="step(-1)"
    >
      <ChevronLeft
        aria-hidden="true"
        :class="ICON_ON"
      />
    </Button>
    <!-- Page numbers read left to right in every language. -->
    <div
      dir="ltr"
      data-testid="pdf-page-box"
      :data-invalid="invalid ? '' : undefined"
      :class="cn(
        'inline-flex h-6.5 shrink-0 items-center gap-1 rounded-7 border border-(--d-border) bg-(--d-input) ps-1 pe-2 font-mono text-11.5 outline outline-transparent transition-[border-color,box-shadow] duration-150 hover:border-(--d-border2) focus-within:border-(--d-accent-fill) focus-within:shadow-[0_0_0_3px_var(--d-accent-soft)]',
        invalid && 'd-shake border-(--d-danger-fill) shadow-[0_0_0_3px_color-mix(in_srgb,var(--d-danger-fill)_18%,transparent)] hover:border-(--d-danger-fill)',
      )"
    >
      <label
        :for="pageFieldId"
        class="sr-only"
      >{{ t('editor.pdf.pageNumber') }}</label>
      <input
        :id="pageFieldId"
        ref="pageField"
        v-model="draft"
        data-testid="pdf-page-input"
        type="text"
        inputmode="numeric"
        autocomplete="off"
        spellcheck="false"
        :disabled="!ready"
        :aria-invalid="invalid || undefined"
        :aria-describedby="pageCountId"
        class="h-full max-w-10 min-w-7 border-0 bg-transparent p-0 text-end text-(--d-text) field-sizing-content focus-visible:outline-hidden disabled:text-(--d-faint)"
        @focus="pageField?.select()"
        @input="dirty = true"
        @blur="dirty = false"
        @keydown="onPageKeydown"
        @change="commitPage"
      >
      <span
        aria-hidden="true"
        class="whitespace-nowrap text-(--d-faint-text)"
      >/ {{ ready ? plain.format(viewer.pages) : '–' }}</span>
    </div>
    <span
      :id="pageCountId"
      class="sr-only"
    >{{ t('editor.pdf.pageCount', { n: plain.format(viewer.pages) }, viewer.pages) }}</span>
    <Button
      variant="ghost"
      data-testid="pdf-next-page"
      :class="ICON_BUTTON"
      :aria-label="t('editor.pdf.nextPage')"
      :title="t('editor.pdf.nextPage')"
      :aria-disabled="atLast || undefined"
      @click="step(1)"
    >
      <ChevronRight
        aria-hidden="true"
        :class="ICON_ON"
      />
    </Button>
    <span
      aria-hidden="true"
      class="mx-0.5 h-4 w-px shrink-0 bg-(--d-border)"
    />
    <Button
      variant="ghost"
      data-testid="pdf-zoom-out"
      :class="ICON_BUTTON"
      :aria-label="t('editor.pdf.zoomOut')"
      :title="t('editor.pdf.zoomOutTitle', { shortcut: keyLabel('zoomOut') })"
      :aria-keyshortcuts="keyshortcuts('zoomOut')"
      :aria-disabled="zoomOutOff || undefined"
      @click="!zoomOutOff && zoom({ kind: 'zoom', zoom: 'out' })"
    >
      <ZoomOut aria-hidden="true" />
    </Button>
    <Button
      variant="ghost"
      data-testid="pdf-zoom-trigger"
      :class="cn(TOOLBAR_BUTTON, 'min-w-0 gap-1')"
      aria-haspopup="menu"
      :aria-expanded="menuOpen === 'zoom'"
      :aria-label="zoomLabel"
      :title="t('editor.pdf.zoom')"
      :aria-disabled="!ready || undefined"
      @click="openZoomMenu"
      @keydown="onZoomKeydown"
    >
      <span class="max-w-32 truncate @max-[24rem]/pane:hidden">{{ modeWord ?? percent }}</span>
      <span class="hidden font-mono tabular-nums @max-[24rem]/pane:inline">{{ percent }}</span>
      <ChevronDown
        aria-hidden="true"
        class="size-3! text-(--d-faint)"
      />
    </Button>
    <Button
      variant="ghost"
      data-testid="pdf-zoom-in"
      :class="ICON_BUTTON"
      :aria-label="t('editor.pdf.zoomIn')"
      :title="t('editor.pdf.zoomInTitle', { shortcut: keyLabel('zoomIn') })"
      :aria-keyshortcuts="keyshortcuts('zoomIn')"
      :aria-disabled="zoomInOff || undefined"
      @click="!zoomInOff && zoom({ kind: 'zoom', zoom: 'in' })"
    >
      <ZoomIn aria-hidden="true" />
    </Button>
    <span
      aria-hidden="true"
      :class="cn('mx-0.5 h-4 w-px shrink-0 bg-(--d-border)', WIDE)"
    />
    <Button
      variant="ghost"
      data-testid="pdf-rotate"
      :class="cn(TOOLBAR_BUTTON, WIDE)"
      :aria-label="t('editor.pdf.rotate')"
      :title="t('editor.pdf.rotateTitle')"
      :aria-disabled="!ready || undefined"
      @click="rotate"
    >
      <RotateCw aria-hidden="true" /><span
        aria-hidden="true"
        class="@max-[64rem]/pane:sr-only"
      >{{ t('editor.pdf.rotate') }}</span>
    </Button>
    <Button
      variant="ghost"
      data-testid="pdf-find"
      :class="cn(TOOLBAR_BUTTON, WIDE, 'aria-pressed:bg-(--d-accent-soft) aria-pressed:text-(--d-accent-text)')"
      :aria-label="t('editor.pdf.find')"
      :title="t('editor.pdf.findTitle', { shortcut: keyLabel('find') })"
      :aria-keyshortcuts="keyshortcuts('find')"
      :aria-pressed="findOpen"
      :aria-disabled="!ready || undefined"
      @click="toggleFind"
    >
      <Search aria-hidden="true" /><span aria-hidden="true">{{ t('editor.pdf.find') }}</span>
    </Button>
    <!-- Print has no shortcut: Ctrl+P is Quick Open. -->
    <Button
      variant="ghost"
      data-testid="pdf-print"
      :class="cn(TOOLBAR_BUTTON, WIDE)"
      :aria-label="t('editor.pdf.printMenu')"
      :title="printForbidden ? t('editor.pdf.printForbidden') : t('editor.pdf.printTitle')"
      :aria-disabled="printOff || undefined"
      :aria-busy="viewer.print !== undefined || undefined"
      @click="print"
    >
      <Printer aria-hidden="true" /><span
        aria-hidden="true"
        class="@max-[64rem]/pane:sr-only"
      >{{ t('editor.pdf.printMenu') }}</span>
    </Button>
    <!-- A longer translation shortens the label before the toolbar overflows. -->
    <Button
      variant="ghost"
      data-testid="pdf-save-copy"
      :class="cn(TOOLBAR_BUTTON, WIDE, 'ms-auto min-w-0 shrink')"
      :aria-label="saveLabel"
      :title="saveTitle"
      :aria-keyshortcuts="keyshortcuts('saveCopy')"
      :aria-disabled="saveOff || undefined"
      :aria-busy="busy || undefined"
      @click="saveCopy"
    >
      <Save aria-hidden="true" /><span
        aria-hidden="true"
        class="truncate"
      >{{ saveLabel }}</span>
    </Button>
    <Button
      variant="ghost"
      data-testid="pdf-more-actions"
      :class="cn(ICON_BUTTON, 'ms-auto hidden @max-[40rem]/pane:inline-flex')"
      aria-haspopup="menu"
      :aria-expanded="menuOpen === 'more'"
      :aria-label="t('editor.pdf.moreActions')"
      :title="t('editor.pdf.moreActions')"
      :aria-disabled="!ready || undefined"
      @click="openMoreMenu"
      @keydown="onMoreKeydown"
    >
      <Ellipsis aria-hidden="true" />
    </Button>
    <!-- The ranged load's line: its width is the share of the file loaded. -->
    <div
      v-if="viewer.status === 'loading'"
      aria-hidden="true"
      data-testid="pdf-load-line"
      class="pointer-events-none absolute inset-x-0 -bottom-px h-0.5 overflow-hidden"
    >
      <div
        class="h-full bg-(--d-accent-fill) transition-[width] duration-300"
        :style="{ width: `${viewer.loadedPercent}%` }"
      />
    </div>
  </div>
</template>
