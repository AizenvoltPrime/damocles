<script lang="ts">
// The message's box and type, which its hidden copy carries too, so the two wrap alike.
export const MESSAGE_TEXT = 'px-3 py-2.5 text-12.5/5 wrap-anywhere whitespace-pre-wrap';
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useResizeObserver } from '@vueuse/core';
import { Cloud, Copy, GitBranch, GitCompare, GitMerge, LoaderCircle, MessageSquarePlus, Tag, Target, TriangleAlert, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { useOverlayEscape } from '@/composables/useOverlayEscape';
import { remPx, spacedRemPx } from '@/composables/useRemPx';
import { commitTime } from '@/utils/clock';
import { scanReferences, type ForgeReference } from '@shared/forge/references';
import { visibleLines, visibleText } from '@shared/visible-text';
import type { DamoclesOverlayApi, OverlayAnswer, OverlayRequest, PopupAnswer } from '../../../preload/overlay-channels';
import type { ScmCommitFileChange, ScmHistoryRef } from '../../../preload/scm-channels';
import FileIcon from '../../components/FileIcon.vue';
import StatusLetter from '../../scm/StatusLetter.vue';
import { ciLook, ciStateWord } from '@/components/forge/ci-look';
import { ciPipelineName } from '../../forge/ci-view';
import { LINK, mergedLabel } from '../../forge/history-view';
import { answerOf } from '../popup-answer';
import { flyoutFrame, placeFlyout } from '../placement';

// The Graph's commit details card (D32, D33): non-modal, in the overlay view main sizes to the card's rect, so it never takes
// the window's input. Main shows it without focus; Tab in the history focuses it, and Tab past either end hands focus back.
// Custom markup: no shadcn part is a non-modal anchored card.
const props = defineProps<{ api: DamoclesOverlayApi; request: Extract<OverlayRequest, { kind: 'commitFlyout' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t, locale } = useI18n();
const translate = (key: string, values?: Record<string, unknown>): string => (values ? t(key, values) : t(key));

// ms the "Opened … on …" line stays
const OPENED_MS = 10_000;
const FOCUSABLE = 'button:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';
// A file row's height (--file-row), which fileRowHeight gives in px to place the rows: 6.5 spacing steps, or the 1.5rem hit
// floor (--d-hit-min) a density below 1 gives every button, whichever is taller. Rows drawn beyond those in view on either side.
const FILE_ROW_STEPS = 6.5;
const HIT_FLOOR_REM = 1.5;
const FILE_ROW = `max(calc(var(--spacing) * ${FILE_ROW_STEPS}), ${HIT_FLOOR_REM}rem)`;
const FILE_OVERSCAN = 10;
// file rows the list keeps before the whole middle scrolls. The message's floor is the same height, or its whole height
// when shorter: the two rows grow by equal shares from their floors, so unequal floors would split the room unequally.
const FILE_FLOOR_ROWS = 3;
const rowsTall = (rows: number): string => `calc(var(--file-row) * ${rows})`;

const subjectId = useId();
const card = ref<HTMLElement | null>(null);
const closeButton = ref<InstanceType<typeof Button> | null>(null);
const messageBox = ref<HTMLElement | null>(null);
const fileList = ref<HTMLElement | null>(null);

const target = computed(() => ({ repoId: props.request.repoId, hash: props.request.hash }));
const view = computed(() => props.request.view);
const commit = computed(() => view.value.commit);
const frame = computed(() => flyoutFrame(props.request.anchor));
const side = ref<'beside' | 'over'>(frame.value.side);

const subject = computed(() => visibleText(commit.value.subject));
const author = computed(() => visibleText(commit.value.author));
const date = computed(() => commitTime(commit.value.authorDate, locale.value));
const shortHash = computed(() => commit.value.hash.slice(0, 8));
const details = computed(() => (view.value.details.state === 'ready' ? view.value.details.details : undefined));

const REF_ICONS = { head: Target, branch: GitBranch, remote: Cloud, tag: Tag, base: GitMerge } as const;
// The Graph row's badge colours, from the --d-* tokens.
const REF_TONES = {
  branch: 'bg-(--d-accent-soft) text-(--d-accent-text)',
  current: 'bg-(--d-accent-fill) text-(--d-on-accent) font-semibold',
  remote: 'bg-(--d-hover) text-(--d-muted)',
  tag: 'bg-[color-mix(in_srgb,var(--d-warning-fill)_14%,transparent)] text-(--d-warning-text)',
  base: 'bg-[color-mix(in_srgb,var(--d-info-fill)_14%,transparent)] text-(--d-info-text)',
} as const;
const refs = computed(() => commit.value.refs.map((ref: ScmHistoryRef) => {
  const name = visibleText(ref.name);
  const current = ref.current && (ref.kind === 'branch' || ref.kind === 'head');
  return {
    id: ref.id,
    name,
    icon: current && ref.kind === 'branch' ? Target : REF_ICONS[ref.kind],
    tone: current || ref.kind === 'head' ? REF_TONES.current : REF_TONES[ref.kind],
    label: ref.kind === 'head' ? t('graph.badge.head') : t(`graph.badge.${current ? 'current' : ref.kind}`, { name }),
  };
}));

const messageText = computed(() => (details.value ? visibleLines(details.value.message.trimEnd()) : ''));
// #123, !45 and owner/repo#12 as links on the repository's server, scanned in the escaped text the block shows; in a cut
// message the reference the cut runs into stays text, as main's check of the link does
const messageSegments = computed(() => (view.value.forgeKind === undefined || details.value === undefined
  ? [{ text: messageText.value }]
  : scanReferences(messageText.value, view.value.forgeKind, { cut: details.value.messageTruncated })));
// a message taller than its box scrolls, so it joins the tab order with a name (WCAG 2.1.1)
const messageScrolls = ref(false);

// "Pipeline #4312 passed" with its state's icon and "Merged in !45", or the check still running, or why it failed; with no
// pipeline the merged MR/PR shows alone.
const ci = computed(() => {
  const { status, merged } = view.value;
  if (status?.status === 'loading') return { kind: 'loading' as const, text: t('graph.status.loading') };
  if (status?.status === 'error') return { kind: 'error' as const, text: status.message };
  const pipeline = status === null ? undefined : { text: t('graph.status.pipeline', { name: ciPipelineName(status.pipeline, translate), state: ciStateWord(status.pipeline.state, translate) }), look: ciLook(status.pipeline.state) };
  const label = merged === null ? undefined : mergedLabel(merged);
  if (pipeline === undefined && label === undefined) return undefined;
  const text = new Intl.ListFormat(locale.value, { type: 'unit' }).format([pipeline?.text, label === undefined ? undefined : t('graph.status.merged', { ref: label })].filter((part) => part !== undefined));
  return { kind: 'ready' as const, pipeline, merged: label, text };
});

// git's shortstat: the file count, then insertions and deletions, each left out when it is zero.
const stat = computed(() => {
  const counts = details.value?.stat;
  if (!counts || counts.files === 0) return undefined;
  const { files, insertions, deletions } = counts;
  return [
    { text: t('graph.details.files', files, { named: { n: files } }), tone: '' },
    ...(insertions > 0 ? [{ text: t('graph.details.insertions', insertions, { named: { n: insertions } }), tone: 'text-(--d-success-text)' }] : []),
    ...(deletions > 0 ? [{ text: t('graph.details.deletions', deletions, { named: { n: deletions } }), tone: 'text-(--d-danger-text)' }] : []),
  ];
});

const files = computed<readonly ScmCommitFileChange[]>(() => details.value?.files ?? []);

function fileRow(file: ScmCommitFileChange, index: number) {
  const slash = file.path.lastIndexOf('/');
  const status = t(`graph.details.status.${file.status}`);
  // numstat's counts; a binary file has none
  const counted = file.insertions !== undefined && file.deletions !== undefined;
  const parts = [
    t('graph.details.fileAria', { path: visibleText(file.path), status }),
    ...(file.oldPath === undefined ? [] : [t('graph.details.renamed', { path: visibleText(file.oldPath) })]),
    ...(file.insertions ? [t('graph.details.insertions', file.insertions, { named: { n: file.insertions } })] : []),
    ...(file.deletions ? [t('graph.details.deletions', file.deletions, { named: { n: file.deletions } })] : []),
  ];
  return {
    index,
    path: file.path,
    status: file.status,
    name: visibleText(file.path.slice(slash + 1)),
    dir: visibleText(file.path.slice(0, Math.max(0, slash))),
    insertions: counted ? file.insertions : undefined,
    deletions: counted ? file.deletions : undefined,
    label: parts.join(', '),
    title: file.oldPath === undefined ? visibleText(file.path) : `${visibleText(file.path)}\n${t('graph.details.renamed', { path: visibleText(file.oldPath) })}`,
  };
}

// The file list draws only the rows in view and a few around them, and is one tab stop with a roving tabindex (WAI-ARIA
// APG): the active row is always drawn, wherever the list scrolled, so focus never falls out of it.
const fileRowHeight = computed(() => Math.max(spacedRemPx(FILE_ROW_STEPS / 4), remPx(HIT_FLOOR_REM)));
const fileScroll = ref(0);
const fileViewHeight = ref(0);
const fileChoice = ref(0);
// clamped, so a shorter list of the same commit keeps its one tab stop
const activeFile = computed(() => Math.min(fileChoice.value, Math.max(0, files.value.length - 1)));
const fileRows = computed(() => {
  const height = fileRowHeight.value;
  const first = Math.max(0, Math.floor(fileScroll.value / height) - FILE_OVERSCAN);
  const last = Math.min(files.value.length, Math.ceil((fileScroll.value + fileViewHeight.value) / height) + FILE_OVERSCAN);
  const indices = Array.from({ length: Math.max(0, last - first) }, (_, offset) => first + offset);
  const active = activeFile.value;
  if (active < files.value.length && (active < first || active >= last)) indices.push(active);
  return indices.map((index) => fileRow(files.value[index]!, index));
});

function measureFiles(): void {
  const list = fileList.value;
  fileViewHeight.value = list?.clientHeight ?? 0;
  fileScroll.value = list?.scrollTop ?? 0;
}

// Scrolls the least that shows the row, at once, so its row is drawn before it takes focus.
function revealFile(index: number): void {
  const list = fileList.value;
  if (!list) return;
  const height = fileRowHeight.value;
  const top = index * height;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + height > list.scrollTop + list.clientHeight) list.scrollTop = top + height - list.clientHeight;
  measureFiles();
}

async function focusFile(index: number): Promise<void> {
  const count = files.value.length;
  if (count === 0) return;
  const clamped = Math.min(Math.max(index, 0), count - 1);
  fileChoice.value = clamped;
  revealFile(clamped);
  await nextTick();
  fileList.value?.querySelector<HTMLElement>(`[data-file-index="${clamped}"]`)?.focus({ preventScroll: true });
}

// A focused row the list dropped hands focus to the active row, once the list drew it.
let focusedRow: Element | null = null;
watch(files, () => {
  const active = document.activeElement;
  focusedRow = active && fileList.value?.contains(active) ? active : null;
}, { flush: 'pre' });
watch(files, () => {
  if (focusedRow?.isConnected === false) fileList.value?.querySelector<HTMLElement>(`[data-file-index="${activeFile.value}"]`)?.focus({ preventScroll: true });
  focusedRow = null;
}, { flush: 'post' });

function onFileKeydown(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const page = Math.max(1, Math.floor(fileViewHeight.value / fileRowHeight.value) - 1);
  const at = activeFile.value;
  switch (event.key) {
    case 'ArrowDown': void focusFile(at + 1); break;
    case 'ArrowUp': void focusFile(at - 1); break;
    case 'PageDown': void focusFile(at + page); break;
    case 'PageUp': void focusFile(at - page); break;
    case 'Home': void focusFile(0); break;
    case 'End': void focusFile(files.value.length - 1); break;
    default: return;
  }
  event.preventDefault();
}

// After the pipeline opens in the browser, a polite line says where; a failure says so in an alert.
const opened = ref('');
const openFailed = ref('');
let openedTimer: ReturnType<typeof setTimeout> | undefined;

function act(call: Promise<PopupAnswer<void>>, what: string): void {
  answerOf(call).catch((error: unknown) => console.error(`[graph] main refused the commit card's ${what}`, error));
}

async function openPipeline(): Promise<void> {
  const status = view.value.status;
  if (status?.status !== 'ready') return;
  const thing = ciPipelineName(status.pipeline, translate);
  clearTimeout(openedTimer);
  opened.value = '';
  openFailed.value = '';
  let server: string | null | undefined;
  try {
    server = await answerOf(props.api.commitFlyoutOpenPipeline(target.value));
  } catch (error) {
    console.error('[ci] main refused to open the pipeline', error);
    server = null;
  }
  // undefined: the card closed meanwhile
  if (server === undefined) return;
  if (server === null) {
    openFailed.value = t('graph.status.openFailed');
    return;
  }
  opened.value = t('forge.ci.opened', { thing, server });
  openedTimer = setTimeout(() => (opened.value = ''), OPENED_MS);
}

const openReference = (reference: ForgeReference): void => act(props.api.commitFlyoutOpenReference(target.value, reference), 'reference');

// Try again unmounts as the check starts, so focus waits on the CI line, and the polite region says the outcome once.
const ciLine = ref<HTMLElement | null>(null);
const retryOutcome = ref('');
let retried = false;
function retryStatus(): void {
  retried = true;
  retryOutcome.value = '';
  ciLine.value?.focus();
  act(props.api.commitFlyoutRetryStatus(target.value), 'CI retry');
}
watch(ci, (now) => {
  if (!retried || now?.kind === 'loading') return;
  retried = false;
  retryOutcome.value = now === undefined ? t('graph.status.none') : now.text;
  // with no CI line left, its focus would fall to the page
  if (now === undefined) void nextTick(() => (closeButton.value?.$el as HTMLElement | undefined)?.focus());
});

const close = (reason: 'escape' | 'close'): void => emit('answer', { kind: 'commitFlyout', reason });
const { zIndex } = useOverlayEscape(() => close('escape'), { root: () => card.value, paint: 'none' });

const focusables = (): HTMLElement[] => [...(card.value?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];

// Shift+Tab before the first control goes back to the history row, Tab past the last to the shell's next stop after the
// history; the shell decides whether the card stays open.
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
  const stops = focusables();
  const edge = event.shiftKey ? stops[0] : stops.at(-1);
  if (edge === undefined || document.activeElement !== edge) return;
  event.preventDefault();
  act(props.api.leaveCommitFlyout(target.value, event.shiftKey ? 'backward' : 'forward'), 'leave');
}

// a list shorter than the floor is its whole height, so its row never grows
const filesFloor = computed(() => rowsTall(Math.min(files.value.length, FILE_FLOOR_ROWS)));

function measureMessage(): void {
  const message = messageBox.value;
  messageScrolls.value = message !== null && message.scrollHeight > message.clientHeight;
}

// Main renders a hidden view no frames, so the first rect is measured by layout, not by an observer; the rect is shell CSS px.
let placed = '';
async function place(): Promise<void> {
  await nextTick();
  const element = card.value;
  if (!element) return;
  measureMessage();
  measureFiles();
  const { side: at, ...rect } = placeFlyout(props.request.anchor, element.offsetHeight);
  side.value = at;
  const key = JSON.stringify(rect);
  if (key === placed) return;
  placed = key;
  answerOf(props.api.placeCommitFlyout(target.value, rect)).catch((error: unknown) => console.error('[graph] main refused the commit card\'s place', error));
}

watch(() => props.request, () => void place(), { flush: 'post' });
useResizeObserver(card, () => void place());
useResizeObserver(messageBox, measureMessage);
useResizeObserver(fileList, measureFiles);

// Another commit in the same card starts at the top of its message and files, with no line from the last one.
watch(() => props.request.hash, () => {
  clearTimeout(openedTimer);
  opened.value = '';
  openFailed.value = '';
  retried = false;
  retryOutcome.value = '';
  fileChoice.value = 0;
  messageBox.value?.scrollTo({ top: 0 });
  fileList.value?.scrollTo({ top: 0 });
  measureFiles();
});

const stops: Array<() => void> = [];
onMounted(() => {
  void place();
  stops.push(props.api.onCommitFlyoutFocus(() => {
    const button = closeButton.value?.$el as HTMLElement | undefined;
    button?.focus();
  }));
});
onBeforeUnmount(() => {
  for (const stop of stops) stop();
  clearTimeout(openedTimer);
});

const LINE = 'flex min-w-0 items-center gap-1.25';
const ACTION = 'd-press h-7 gap-1.5 rounded-6 px-2.5 text-12 font-normal focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 [&_svg]:size-3.5';
</script>

<template>
  <section
    ref="card"
    role="dialog"
    data-testid="commit-flyout"
    :data-hash="request.hash"
    :data-side="side"
    :aria-labelledby="subjectId"
    class="commit-flyout d-fade-in fixed top-0 left-0 flex flex-col overflow-hidden rounded-10 border border-(--d-border2) bg-(--d-card) text-12 text-(--d-text)"
    :style="{ width: `${frame.width}px`, maxHeight: `${frame.maxHeight}px`, zIndex }"
    @keydown="onKeydown"
  >
    <header class="flex shrink-0 items-start gap-2 px-3.5 pt-3">
      <h2
        :id="subjectId"
        data-testid="commit-flyout-subject"
        class="m-0 min-w-0 flex-1 text-13/snug font-semibold wrap-anywhere"
      >
        {{ subject }}
      </h2>
      <Button
        ref="closeButton"
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="commit-flyout-close"
        class="d-press -me-1.5 -mt-0.75 size-6 shrink-0 rounded-6 text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 [&_svg]:size-3.5"
        :aria-label="t('graph.details.close')"
        :title="t('graph.details.close')"
        @click="close('close')"
      >
        <X aria-hidden="true" />
      </Button>
    </header>

    <!-- Auto rows grow by equal shares up to their content (docs/desktop-app.md "Source control", the details card).
         content-start is required: the default lets grid's stretch step grow every auto row past its content. No row but
         the message and the file list may be a scrolling box, or it takes a share of the room. -->
    <div
      data-testid="commit-flyout-body"
      class="grid min-h-0 flex-1 grid-cols-1 content-start gap-2.5 overflow-y-auto px-3.5 pt-2 pb-3"
      :style="{ '--file-row': FILE_ROW }"
    >
      <div class="flex flex-wrap items-center gap-1.25 text-11 text-(--d-muted)">
        <span
          data-testid="commit-flyout-author"
          class="min-w-0 truncate text-(--d-text)"
          :title="visibleText(commit.email)"
        >{{ author }}</span>
        <span
          aria-hidden="true"
          class="text-(--d-faint)"
        >·</span>
        <span
          data-testid="commit-flyout-date"
          class="font-mono text-10.5 whitespace-nowrap tabular-nums"
          :title="date.full"
        >{{ date.day }} {{ date.clock }}</span>
        <Button
          type="button"
          variant="ghost"
          data-testid="commit-flyout-copy-id"
          class="d-press ms-auto h-5 gap-1 rounded-5 px-1.5 font-mono text-11 font-normal text-(--d-accent-text) hover:bg-(--d-accent-soft) hover:text-(--d-accent-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 [&_svg]:size-3"
          :title="t('graph.details.copyCommitId')"
          :aria-label="t('graph.details.copyCommitIdAria', { hash: shortHash })"
          @click="act(api.commitFlyoutCopyHash(target), 'copy of the commit ID')"
        >
          <Copy aria-hidden="true" />{{ shortHash }}
        </Button>
      </div>

      <ul
        v-if="refs.length > 0"
        data-testid="commit-flyout-refs"
        :aria-label="t('graph.details.refs')"
        class="m-0 flex list-none flex-wrap gap-1 p-0"
      >
        <li
          v-for="badge in refs"
          :key="badge.id"
          class="flex h-4.5 max-w-full min-w-0 items-center gap-0.75 rounded-5 px-1.25 font-mono text-10"
          :class="badge.tone"
          :title="badge.name"
        >
          <component
            :is="badge.icon"
            aria-hidden="true"
            class="size-2.25 shrink-0"
          />
          <span
            aria-hidden="true"
            class="min-w-0 truncate"
          >{{ badge.name }}</span>
          <span class="sr-only">{{ badge.label }}</span>
        </li>
      </ul>
      <p
        v-if="view.refsOmitted"
        data-testid="commit-flyout-refs-omitted"
        class="m-0 text-11 text-(--d-faint)"
      >
        {{ t('graph.details.refsOmitted', view.refsOmitted, { named: { n: view.refsOmitted.toLocaleString(locale) } }) }}
      </p>

      <p
        v-if="view.details.state !== 'ready'"
        data-testid="commit-flyout-note"
        :data-state="view.details.state"
        :aria-busy="view.details.state === 'loading' || undefined"
        class="m-0 flex items-center gap-1.5 text-11 text-(--d-faint)"
      >
        <LoaderCircle
          v-if="view.details.state === 'loading'"
          aria-hidden="true"
          class="d-spinning size-3 shrink-0"
        />{{ t(view.details.state === 'loading' ? 'graph.details.loading' : 'graph.details.failed') }}
      </p>

      <template v-else-if="details">
        <!-- The subgrid puts both boxes in the body's row, so the hidden copy, clipped at the split's floor, gives the row a
             floor of that or the message's whole height, which the scrolling box alone would not. -->
        <div
          v-if="messageText !== ''"
          class="grid grid-cols-1 grid-rows-subgrid"
        >
          <div
            ref="messageBox"
            data-testid="commit-flyout-message"
            :role="messageScrolls ? 'region' : undefined"
            :aria-label="messageScrolls ? t('graph.details.message') : undefined"
            :tabindex="messageScrolls ? 0 : undefined"
            :class="MESSAGE_TEXT"
            class="col-start-1 row-start-1 overflow-y-auto rounded-8 bg-(--d-text)/4 select-text focus-visible:shadow-[inset_0_0_0_1px_var(--d-accent-fill)] focus-visible:outline-hidden"
          >
            <!-- inline elements only, so pre-wrap keeps the message's whitespace -->
            <template
              v-for="(segment, index) in messageSegments"
              :key="index"
            >
              <button
                v-if="segment.reference"
                type="button"
                role="link"
                data-testid="commit-flyout-message-ref"
                class="text-(--d-accent-text)"
                :class="LINK"
                @click="openReference(segment.reference)"
                v-text="segment.text"
              />
              <span
                v-else
                v-text="segment.text"
              />
            </template>
          </div>
          <div
            data-testid="commit-flyout-message-floor"
            aria-hidden="true"
            :class="MESSAGE_TEXT"
            class="invisible col-start-1 row-start-1 overflow-clip"
            :style="{ maxHeight: rowsTall(FILE_FLOOR_ROWS) }"
          >
            <!-- spans, so nothing here is focusable; a reference breaks lines as its button does, an inline-block that
                 takes the base layer's hit floor -->
            <span
              v-for="(segment, index) in messageSegments"
              :key="index"
              :class="segment.reference ? 'inline-block min-h-(--d-hit-min) min-w-(--d-hit-min)' : undefined"
              v-text="segment.text"
            />
          </div>
        </div>
        <p
          v-if="details.messageTruncated"
          data-testid="commit-flyout-message-truncated"
          class="m-0 text-11 text-(--d-faint)"
        >
          {{ t('graph.details.truncated') }}
        </p>
      </template>

      <div
        v-if="ci"
        ref="ciLine"
        data-testid="commit-flyout-ci"
        tabindex="-1"
        :data-state="ci.kind"
        :aria-busy="ci.kind === 'loading' || undefined"
        class="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-5 text-11 text-(--d-muted) focus-visible:outline-hidden focus-visible:shadow-[0_0_0_1px_var(--d-accent-fill)]"
      >
        <span
          v-if="ci.kind === 'loading'"
          :class="LINE"
          class="text-(--d-faint)"
        >
          <LoaderCircle
            aria-hidden="true"
            class="d-spinning size-3 shrink-0"
          />{{ ci.text }}
        </span>
        <template v-else-if="ci.kind === 'error'">
          <span :class="LINE">
            <TriangleAlert
              aria-hidden="true"
              class="size-3 shrink-0 text-(--d-warning-text)"
            />
            <span class="min-w-0">{{ ci.text }}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            data-testid="commit-flyout-ci-retry"
            class="d-press h-5 shrink-0 rounded-5 px-1.5 text-11 font-normal text-(--d-accent-text) hover:bg-(--d-accent-soft) hover:text-(--d-accent-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0"
            @click="retryStatus"
          >
            {{ t('forge.ci.tryAgain') }}
          </Button>
        </template>
        <template v-else>
          <span
            v-if="ci.pipeline"
            :class="LINE"
          >
            <component
              :is="ci.pipeline.look.icon"
              aria-hidden="true"
              class="size-3 shrink-0"
              :class="ci.pipeline.look.tone"
            />
            <!-- Links by role: each opens on the repository's server as a user click, through main. -->
            <button
              type="button"
              role="link"
              data-testid="commit-flyout-pipeline"
              class="min-w-0 hover:text-(--d-text)"
              :class="LINK"
              @click="openPipeline"
            >{{ ci.pipeline.text }}</button>
          </span>
          <i18n-t
            v-if="ci.merged !== undefined"
            tag="span"
            keypath="graph.status.merged"
            scope="global"
            data-testid="commit-flyout-merged"
            :class="LINE"
          >
            <template #ref>
              <button
                type="button"
                role="link"
                data-testid="commit-flyout-merged-link"
                class="text-(--d-accent-text)"
                :class="LINK"
                @click="act(api.commitFlyoutOpenMerged(target), 'merged change')"
                v-text="ci.merged"
              />
            </template>
          </i18n-t>
        </template>
      </div>
      <p
        role="status"
        data-testid="commit-flyout-opened"
        :class="opened ? 'm-0 text-11 text-(--d-muted)' : 'sr-only'"
      >
        {{ opened || retryOutcome }}
      </p>
      <p
        v-if="openFailed"
        role="alert"
        data-testid="commit-flyout-open-failed"
        class="m-0 text-11 text-(--d-danger-text)"
      >
        {{ openFailed }}
      </p>

      <!-- The stat's -mb-1.5 and the truncation line's -mt-1.5 take the body's gap-2.5 down to 0.25rem beside the list. -->
      <template v-if="details && (stat || files.length > 0)">
        <span
          v-if="stat"
          data-testid="commit-flyout-stat"
          class="-mb-1.5 block text-11 text-(--d-faint-text)"
        ><template
          v-for="(part, index) in stat"
          :key="index"
        >{{ index > 0 ? ', ' : '' }}<span :class="part.tone">{{ part.text }}</span></template></span>
        <!-- Rows sit at their place in the whole list, so only those in view are drawn; the active row is the one tab stop. -->
        <div
          ref="fileList"
          class="-mx-1.5 overflow-y-auto"
          :style="{ minHeight: filesFloor }"
          @scroll.passive="measureFiles"
          @keydown="onFileKeydown"
        >
          <ul
            data-testid="commit-flyout-files"
            :aria-label="t('graph.details.changedFiles')"
            class="relative m-0 list-none p-0"
            :style="{ height: `${files.length * fileRowHeight}px` }"
          >
            <li
              v-for="file in fileRows"
              :key="file.path"
              class="absolute inset-x-0"
              :style="{ top: `${file.index * fileRowHeight}px` }"
              :aria-posinset="file.index + 1"
              :aria-setsize="files.length"
            >
              <button
                type="button"
                data-testid="commit-flyout-file"
                :data-path="file.path"
                :data-file-index="file.index"
                :tabindex="file.index === activeFile ? 0 : -1"
                class="flex h-(--file-row) w-full items-center gap-2 rounded-6 px-1.5 text-start focus-visible:outline-hidden hover:bg-(--d-hover) focus-visible:bg-(--d-hover) focus-visible:shadow-[inset_0_0_0_1px_var(--d-accent-fill)]"
                :aria-label="file.label"
                :title="file.title"
                @focus="fileChoice = file.index"
                @click="act(api.commitFlyoutOpenFile(target, file.path), 'file diff')"
              >
                <StatusLetter :letter="file.status" />
                <FileIcon
                  :path="file.path"
                  class="size-3 shrink-0"
                />
                <span class="max-w-3/5 min-w-0 shrink-0 truncate text-11.5">{{ file.name }}</span>
                <span class="min-w-0 flex-1 truncate text-10.5 text-(--d-faint-text)">{{ file.dir }}</span>
                <span
                  v-if="file.insertions !== undefined"
                  data-testid="commit-flyout-file-counts"
                  class="flex shrink-0 gap-1.25 font-mono text-10"
                >
                  <span
                    v-if="file.insertions > 0"
                    class="text-(--d-success-text)"
                  >+{{ file.insertions }}</span>
                  <span
                    v-if="(file.deletions ?? 0) > 0"
                    class="text-(--d-danger-text)"
                  >-{{ file.deletions }}</span>
                </span>
              </button>
            </li>
          </ul>
        </div>
        <p
          v-if="details.filesTruncated"
          data-testid="commit-flyout-files-truncated"
          class="-mt-1.5 text-11 text-(--d-faint)"
        >
          {{ t('graph.details.filesTruncated', { n: files.length.toLocaleString(locale) }) }}
        </p>
      </template>
    </div>

    <footer class="flex shrink-0 flex-wrap gap-1.5 border-t border-(--d-border) px-3.5 py-2.5">
      <Button
        type="button"
        variant="outline"
        data-testid="commit-flyout-open-changes"
        :class="ACTION"
        class="border-(--d-border2) bg-transparent text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text)"
        @click="act(api.commitFlyoutOpenChanges(target), 'Open Changes')"
      >
        <GitCompare aria-hidden="true" />{{ t('graph.details.openChanges') }}
      </Button>
      <Button
        type="button"
        variant="ghost"
        data-testid="commit-flyout-add-to-chat"
        :class="ACTION"
        class="text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text)"
        @click="act(api.commitFlyoutAddToChat(target), 'Add to Chat')"
      >
        <MessageSquarePlus aria-hidden="true" />{{ t('scm.action.addCommitToChat') }}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="commit-flyout-copy-message"
        :class="ACTION"
        class="size-7 px-0 text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text)"
        :aria-label="t('scm.action.copyCommitMessage')"
        :title="t('scm.action.copyCommitMessage')"
        @click="act(api.commitFlyoutCopyMessage(target), 'copy of the message')"
      >
        <Copy aria-hidden="true" />
      </Button>
    </footer>
  </section>
</template>
