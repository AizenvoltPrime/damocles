<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, useId, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, ChevronDown, CircleAlert, CircleArrowUp, FileCode, FileText, HardDrive, Image, Layers, LoaderCircle, Monitor, Package, Smartphone, Tablet, Upload } from 'lucide-vue-next';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { DamoclesOverlayApi, DesignExportStart, DesignExportState, OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import { designSizeClass, type DesignSizeClass } from '../../../../shared/design-export';
import { MAX_EXPORT_PAGES, MAX_EXPORT_UNITS } from '../../../../shared/types/bundles';
import { fileSize } from '../../editor/file-size';
import { answerOf } from '../popup-answer';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';

type ExportRequest = Extract<OverlayRequest, { kind: 'designExport' }>;
type Format = 'bundle' | 'html' | 'pdf' | 'png';

const props = defineProps<{ api: DamoclesOverlayApi; request: ExportRequest }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t, locale } = useI18n();
const ids = useId();

const FORMATS: readonly Format[] = ['bundle', 'html', 'pdf', 'png'];
const FORMAT_LOOK: Readonly<Record<Format, { readonly icon: Component; readonly extension: string }>> = {
  bundle: { icon: Package, extension: '.damocles-design' },
  html: { icon: FileCode, extension: '.html / .zip' },
  pdf: { icon: FileText, extension: '.pdf' },
  png: { icon: Image, extension: '.png / .zip' },
};
// Count limits checked before an export starts; main refuses past them too.
const HTML_PAGE_LIMIT = MAX_EXPORT_PAGES;
const RENDER_UNIT_LIMIT = MAX_EXPORT_UNITS;

const count = (value: number): string => value.toLocaleString(locale.value);
const plural = (key: string, value: number): string => t(key, value, { named: { n: count(value) } });

const exportable = computed(() => props.request.versions.flatMap((choice) => ('unavailable' in choice ? [] : [choice])));
const latest = computed(() => props.request.versions.at(-1)?.version);
// The latest exportable version; main never asks with none.
const version = ref(exportable.value.at(-1)?.version ?? 0);
const chosen = computed(() => exportable.value.find((choice) => choice.version === version.value));
const pages = computed(() => chosen.value?.pages);
const pageFormats = computed(() => props.request.pageFormats.available && pages.value !== undefined);
const host = computed(() => (props.request.pageFormats.available ? undefined : props.request.pageFormats.host));
// the note that says why HTML, PDF and Image are off: an old server, or a version with no pages main can offer
const offNote = computed(() => (pageFormats.value ? undefined : host.value !== undefined ? `${ids}-unavailable` : `${ids}-bundle-only`));

const format = ref<Format>('bundle');
const bundle = computed(() => format.value === 'bundle');
const sized = computed(() => format.value === 'pdf' || format.value === 'png');

function choose(next: unknown): void {
  const value = FORMATS.find((candidate) => candidate === next);
  if (value === undefined || (value !== 'bundle' && !pageFormats.value)) return;
  format.value = value;
}

// Off by default, and offered only when opting in would carry any file of the chosen version.
const includeReferences = ref(false);
const referencesOffered = computed(() => (chosen.value?.referencesSize ?? 0) > 0);

const firstVersion = computed(() => props.request.versions[0]?.version ?? 0);
const carries = computed(() => {
  const choice = chosen.value;
  if (!choice) return '';
  if (!bundle.value) return t('designExport.pagesCarry', { n: choice.version });
  return t('designExport.carries', {
    decisions: t('designExport.decisions', { n: choice.decisions }, choice.decisions),
    screens: t('designExport.screens', { n: choice.screens }, choice.screens),
    history: choice.version === firstVersion.value ? t('designExport.version', { n: choice.version }) : t('designExport.history', { from: firstVersion.value, to: choice.version }),
  });
});

const referencesNote = computed(() => {
  const choice = chosen.value;
  if (!choice || !referencesOffered.value) return t('designExport.noReferences');
  return t('designExport.referencesNote', {
    references: t('designExport.referenceImages', { n: choice.references }, choice.references),
    feedback: t('designExport.markupNotes', { n: choice.feedback }, choice.feedback),
  });
});

const size = computed(() => fileSize((chosen.value?.size ?? 0) + (referencesOffered.value && includeReferences.value ? chosen.value!.referencesSize : 0), locale.value));

function optionLabel(choice: ExportRequest['versions'][number]): string {
  if ('unavailable' in choice) return t('designExport.unavailable', { n: choice.version, reason: choice.unavailable });
  return choice.version === latest.value ? t('designExport.latest', { n: choice.version }) : t('designExport.version', { n: choice.version });
}

// main sends only screen ids that its screens table holds
const screensById = computed(() => new Map(props.request.screens.map((screen) => [screen.id, screen])));
const screens = computed(() => (pages.value?.screens ?? []).map((id) => screensById.value.get(id)!));
const ticked = ref<ReadonlySet<string>>(new Set());
const sizes = ref<ReadonlySet<number>>(new Set());
// the user's choice, kept while no ticked screen declares a state
const wantStates = ref(false);

// A version change ticks every screen of that version and its main size; a version with no pages leaves only the bundle.
watch(chosen, (choice) => {
  ticked.value = new Set(choice?.pages?.screens ?? []);
  sizes.value = new Set(choice?.pages ? [choice.pages.mainSize] : []);
  if (!pageFormats.value) format.value = 'bundle';
}, { immediate: true });

const tickedScreens = computed(() => screens.value.filter((screen) => ticked.value.has(screen.id)));
const stateCount = computed(() => tickedScreens.value.reduce((sum, screen) => sum + screen.states.length, 0));
const statesOffered = computed(() => stateCount.value > 0);
const statesOn = computed(() => wantStates.value && statesOffered.value);

function toggle<T>(set: ReadonlySet<T>, value: T, on: boolean): ReadonlySet<T> {
  const next = new Set(set);
  if (on) next.add(value);
  else next.delete(value);
  return next;
}

const allTicked = computed(() => tickedScreens.value.length === screens.value.length);
const noneTicked = computed(() => tickedScreens.value.length === 0);
function tickAll(): void {
  if (!allTicked.value) ticked.value = new Set(screens.value.map((screen) => screen.id));
}
function tickNone(): void {
  if (!noneTicked.value) ticked.value = new Set();
}

const statesNote = computed(() => {
  const example = tickedScreens.value.find((screen) => screen.states.length > 0);
  if (!example) return t('designExport.noStates');
  return t('designExport.statesNote', { example: t('designExport.stateExample', { screen: example.title, state: example.states[0] }), n: count(stateCount.value) });
});

const SIZE_ICONS: Readonly<Record<DesignSizeClass, Component>> = { phone: Smartphone, tablet: Tablet, desktop: Monitor };
// named by device class and width, as main names them in its toasts, never by the breakpoint's own name
const sizeChoices = computed(() => (pages.value?.sizes ?? []).map(({ width }) => {
  const kind = designSizeClass(width);
  return { width, kind, label: t(`designExport.sizeName.${kind}`, { width }) };
}));

// Pages built: one per ticked screen plus one per declared state when included; PDF and PNG render each at each ticked size.
const built = computed(() => tickedScreens.value.length + (statesOn.value ? stateCount.value : 0));
const total = computed(() => (sized.value ? built.value * sizes.value.size : built.value));
const single = computed(() => total.value === 1);

const tickNeed = computed(() => {
  if (bundle.value) return undefined;
  if (noneTicked.value) return t('designExport.need.screen');
  return sized.value && sizes.value.size === 0 ? t('designExport.need.size') : undefined;
});
const need = computed(() => {
  if (tickNeed.value !== undefined || bundle.value) return tickNeed.value;
  if (format.value === 'html') return total.value > HTML_PAGE_LIMIT ? t('designExport.need.limitHtml', { limit: count(HTML_PAGE_LIMIT) }) : undefined;
  return total.value > RENDER_UNIT_LIMIT ? t('designExport.need.limitSized', { limit: count(RENDER_UNIT_LIMIT) }) : undefined;
});

const summary = computed(() => {
  if (bundle.value || tickNeed.value !== undefined) return undefined;
  if (format.value === 'html') return single.value ? t('designExport.summary.htmlOne') : t('designExport.summary.html', { pages: plural('designExport.summary.pages', total.value) });
  if (format.value === 'png' && single.value) return t('designExport.summary.pngOne');
  const screensText = plural('designExport.screens', tickedScreens.value.length);
  const items = statesOn.value ? t('designExport.summary.withStates', { screens: screensText, states: plural('designExport.stateCount', stateCount.value) }) : screensText;
  const bySize = { items, sizes: plural('designExport.summary.sizes', sizes.value.size) };
  return format.value === 'png'
    ? t('designExport.summary.png', { images: plural('designExport.summary.images', total.value), ...bySize })
    : t('designExport.summary.pdf', { pages: plural('designExport.summary.pages', total.value), ...bySize });
});

const goLabel = computed(() => {
  if (format.value === 'html') return t(single.value ? 'designExport.go.htmlOne' : 'designExport.go.html');
  if (format.value === 'png') return t(single.value ? 'designExport.go.pngOne' : 'designExport.go.png');
  return t(`designExport.go.${format.value}`);
});

const state = shallowRef<DesignExportState | undefined>();
// the last counted build, which the later steps still show
const counts = shallowRef<{ readonly built: number; readonly total: number } | undefined>();
// the renders of the running PNG or PDF export: none done until main reports them, of the units counted at Go
const renders = shallowRef<{ readonly rendered: number; readonly total: number } | undefined>();
onScopeDispose(props.api.onDesignExportState((next) => {
  if (next.requestId !== props.request.requestId) return;
  if (next.phase === 'building') counts.value = next.total === undefined ? undefined : { built: next.built ?? 0, total: next.total };
  if (next.phase === 'rendering') {
    if (counts.value) counts.value = { built: counts.value.total, total: counts.value.total };
    renders.value = { rendered: next.rendered, total: next.total };
  }
  if (next.phase === 'saving' && renders.value) renders.value = { rendered: renders.value.total, total: renders.value.total };
  state.value = next;
}));
const phase = computed(() => (state.value === undefined ? 'form' : state.value.phase === 'failed' ? 'failed' : 'running'));
const runningFormat = computed(() => format.value);
const tag = computed(() => ({ title: props.request.title, n: version.value }));

const starting = ref(false);
function startShape(): DesignExportStart {
  const { requestId } = props.request;
  const picked = { version: version.value, screens: tickedScreens.value.map((screen) => screen.id), includeStates: statesOn.value };
  if (format.value === 'html') return { requestId, format: 'html', ...picked };
  if (sized.value) return { requestId, format: format.value === 'pdf' ? 'pdf' : 'png', ...picked, sizes: sizeChoices.value.map((entry) => entry.width).filter((width) => sizes.value.has(width)) };
  return { requestId, format: 'bundle', version: version.value, includeReferences: referencesOffered.value && includeReferences.value };
}

async function start(): Promise<void> {
  if (starting.value || need.value !== undefined) return;
  renders.value = sized.value ? { rendered: 0, total: total.value } : undefined;
  starting.value = true;
  try {
    // started: main pushes the running state; cancelled: the Save dialog was dismissed and the form stays
    await answerOf(props.api.designExportStart(startShape()));
  } catch (error) {
    console.error('[design export] main refused to start the export', error);
  } finally {
    starting.value = false;
  }
}

const cancelling = ref(false);
async function cancel(): Promise<void> {
  if (cancelling.value) return;
  cancelling.value = true;
  await props.api.designExportCancel(props.request.requestId);
}

const needId = `${ids}-need`;
const buttons = computed((): DialogButton[] => {
  if (phase.value === 'failed') return [{ label: t('designExport.close'), variant: 'fill', testId: 'design-export-close' }];
  const cancelButton: DialogButton = { label: t('designExport.cancel'), variant: 'plain', testId: 'design-export-cancel' };
  if (phase.value === 'running') return [cancelButton];
  const blocked = need.value !== undefined;
  return [
    cancelButton,
    { label: goLabel.value, variant: 'fill', icon: Upload, testId: 'design-export-go', ariaDisabled: blocked, ...(need.value === undefined ? {} : { describedBy: needId }) },
  ];
});
// running: only Cancel stops the work, never Escape or the scrim
const cancelIndex = computed(() => (phase.value === 'running' ? -1 : 0));

function onChoose(index: number): void {
  if (index < 0) return;
  if (phase.value === 'running') void cancel();
  else if (phase.value === 'form' && index === 1) void start();
  else emit('answer', { kind: 'dismissed' });
}

const title = computed(() => {
  if (phase.value === 'running') return t(`designExport.running.title.${runningFormat.value}`, tag.value);
  if (phase.value === 'failed') return t('designExport.failed.title', tag.value);
  return t('designExport.title', { title: props.request.title });
});
const message = computed(() => {
  if (phase.value === 'running') return t(`designExport.running.message.${runningFormat.value}`);
  return phase.value === 'failed' ? t('designExport.failed.message') : t('designExport.description');
});

const buildText = computed(() => (counts.value ? t('designExport.running.build', { built: count(counts.value.built), total: count(counts.value.total) }) : ''));
const renderText = computed(() => (renders.value ? t('designExport.running.render', { rendered: count(renders.value.rendered), total: count(renders.value.total) }) : ''));
type StepAt = 'wait' | 'now' | 'done';
const buildAt = computed((): StepAt => (state.value?.phase === 'building' ? 'now' : 'done'));
const renderAt = computed((): StepAt => (state.value?.phase === 'building' ? 'wait' : state.value?.phase === 'rendering' ? 'now' : 'done'));
// the progress bar follows the line that runs: the renders once they started, else the build
const line = computed(() => {
  if (renders.value && renderAt.value !== 'wait') return { done: renders.value.rendered, total: renders.value.total, text: renderText.value };
  return counts.value ? { done: counts.value.built, total: counts.value.total, text: buildText.value } : undefined;
});
const share = computed(() => (line.value && line.value.total > 0 ? line.value.done / line.value.total : 0));
// The live region names only the step, so a screen reader hears each step once; the counts are the progress bar's.
const stepText = computed(() => {
  const now = state.value?.phase;
  return now === 'building' || now === 'rendering' || now === 'saving' ? t(`designExport.running.step.${now}`) : '';
});
const runFile = computed(() => (state.value && state.value.phase !== 'failed' ? state.value.file : ''));
const runPage = computed(() => (state.value?.phase === 'building' || state.value?.phase === 'rendering' ? state.value.page : undefined));
const STEP_TEXT: Readonly<Record<StepAt, string>> = { now: 'font-semibold text-(--d-text)', done: 'text-(--d-muted)', wait: 'text-(--d-faint-text)' };

// A control that goes away hands focus on: Cancel while the export runs, Close once it failed.
const runArea = ref<HTMLElement | null>(null);
watch(phase, async (now) => {
  if (now === 'form') return;
  await nextTick();
  const root = runArea.value?.closest<HTMLElement>('[data-overlay-layer]');
  root?.querySelector<HTMLElement>(`[data-testid="${now === 'failed' ? 'design-export-close' : 'design-export-cancel'}"]`)?.focus();
});

const CHECKBOX = 'mt-0.5 size-3.75 shrink-0 rounded-xs border-(--d-border2) disabled:opacity-(--d-opacity-disabled) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent) [&_svg]:size-2.75';
const LINK = 'd-press h-5.5 rounded-5 px-1.5 text-11 font-medium text-(--d-accent-text) not-aria-disabled:hover:bg-(--d-accent-fill)/12 not-aria-disabled:hover:underline aria-disabled:cursor-default aria-disabled:text-(--d-muted) aria-disabled:opacity-(--d-opacity-disabled)';
</script>

<template>
  <OverlayDialog
    :severity="phase === 'failed' ? 'danger' : 'design'"
    role="dialog"
    :icon="phase === 'failed' ? undefined : Upload"
    :title="title"
    :message="message"
    :buttons="buttons"
    :initial-focus="phase === 'form' ? 1 : 0"
    :cancel-index="cancelIndex"
    :scrim-inert="phase === 'running'"
    wide
    test-id="design-export"
    :data-phase="phase"
    @choose="onChoose"
  >
    <template #controls>
      <span
        role="status"
        class="sr-only"
      >{{ stepText }}</span>
      <div
        v-if="phase === 'running'"
        ref="runArea"
        class="mt-2 flex flex-col gap-2"
      >
        <div class="flex flex-col gap-1.5">
          <template
            v-for="step in [
              { id: 'build', shown: counts !== undefined, at: buildAt, text: buildText },
              { id: 'render', shown: renders !== undefined, at: renderAt, text: renderText },
            ]"
            :key="step.id"
          >
            <p
              v-if="step.shown"
              :data-testid="`design-export-${step.id}-step`"
              :data-at="step.at"
              class="flex items-baseline gap-2 text-12.5"
              :class="STEP_TEXT[step.at]"
            >
              <span
                aria-hidden="true"
                class="inline-flex size-3.5 shrink-0 items-center justify-center self-center"
              >
                <LoaderCircle
                  v-if="step.at === 'now'"
                  class="d-spinning size-3.5"
                />
                <Check
                  v-else-if="step.at === 'done'"
                  class="size-3.5 text-(--d-success-text)"
                />
              </span>
              <span
                :data-testid="`design-export-${step.id}`"
                class="min-w-0 flex-1 tabular-nums wrap-anywhere"
              >{{ step.text }}</span>
              <span
                v-if="step.at === 'now'"
                aria-hidden="true"
                class="shrink-0 text-11 font-normal text-(--d-faint-text) tabular-nums"
              >{{ Math.round(share * 100) }}%</span>
            </p>
          </template>
        </div>
        <div
          role="progressbar"
          :aria-label="t('designExport.running.progress')"
          aria-valuemin="0"
          :aria-valuemax="line?.total"
          :aria-valuenow="line?.done"
          :aria-valuetext="line?.text"
          class="relative h-1 overflow-hidden rounded-full bg-(--d-border)"
          :class="line ? '' : 'd-sweep-bar [--tone:var(--d-accent-fill)]'"
        >
          <span
            v-if="line"
            class="timeline-bar block h-full rounded-full bg-(--d-accent-fill)"
            :style="{ transform: `scaleX(${share})` }"
          />
        </div>
        <p
          v-if="runPage"
          data-testid="design-export-page"
          class="min-w-0 text-11 text-(--d-muted) wrap-anywhere"
        >
          {{ runPage }}
        </p>
        <p
          dir="ltr"
          data-testid="design-export-file"
          class="truncate text-start font-mono text-11 text-(--d-faint-text)"
        >
          {{ runFile }}
        </p>
      </div>
      <p
        v-else-if="state?.phase === 'failed'"
        ref="runArea"
        data-testid="design-export-reason"
        class="mt-1 rounded-7 border border-(--d-border) bg-(--d-code) px-2.5 py-2 text-11 text-(--d-muted) wrap-anywhere"
      >
        {{ state.reason }}
      </p>
    </template>

    <template
      v-if="phase === 'form'"
      #scroll
    >
      <div class="flex flex-col gap-1.5">
        <span
          :id="`${ids}-format`"
          class="text-11 font-medium text-(--d-muted)"
        >{{ t('designExport.format') }}</span>
        <RadioGroup
          :model-value="format"
          :aria-labelledby="`${ids}-format`"
          class="grid grid-cols-1 gap-1.5 @min-[22rem]/scroll:grid-cols-2"
          @update:model-value="choose"
        >
          <label
            v-for="value in FORMATS"
            :key="value"
            :for="`${ids}-${value}`"
            :data-format="value"
            class="grid grid-cols-[auto_1.75rem_minmax(0,1fr)] items-center gap-2.5 rounded-9 border px-2.5 py-2 transition-colors duration-150"
            :class="[
              format === value ? 'border-(--d-accent-fill)/55 bg-(--d-accent-soft) forced-colors:outline-2 forced-colors:-outline-offset-1 forced-colors:outline-[Highlight]' : 'border-(--d-border) bg-(--d-bg)',
              value !== 'bundle' && !pageFormats ? 'cursor-default' : 'cursor-pointer hover:border-(--d-border2)',
            ]"
          >
            <RadioGroupItem
              :id="`${ids}-${value}`"
              :value="value"
              :disabled="value !== 'bundle' && !pageFormats"
              :aria-labelledby="`${ids}-${value}-name`"
              :aria-describedby="value !== 'bundle' && offNote !== undefined ? `${ids}-${value}-desc ${offNote}` : `${ids}-${value}-desc`"
            />
            <span
              aria-hidden="true"
              class="flex size-7 items-center justify-center rounded-7 bg-(--d-hover)"
              :class="[format === value ? 'text-(--d-accent-text)' : 'text-(--d-muted)', value !== 'bundle' && !pageFormats ? 'opacity-(--d-opacity-disabled)' : '']"
            >
              <component
                :is="FORMAT_LOOK[value].icon"
                class="size-3.5"
              />
            </span>
            <span
              class="flex min-w-0 flex-col"
              :class="value !== 'bundle' && !pageFormats ? 'opacity-(--d-opacity-disabled)' : ''"
            >
              <span
                :id="`${ids}-${value}-name`"
                class="truncate text-12.5 font-semibold"
              >{{ t(`designExport.formats.${value}.name`) }}</span>
              <span
                dir="ltr"
                class="self-start font-mono text-11 text-(--d-faint-text)"
              >{{ FORMAT_LOOK[value].extension }}</span>
              <span
                :id="`${ids}-${value}-desc`"
                class="sr-only"
              >{{ t(`designExport.formats.${value}.desc`) }}</span>
            </span>
          </label>
        </RadioGroup>
        <p
          aria-hidden="true"
          data-testid="design-export-format-desc"
          class="text-11 text-pretty text-(--d-muted)"
        >
          {{ t(`designExport.formats.${format}.desc`) }}
        </p>
        <p
          v-if="host !== undefined"
          :id="`${ids}-unavailable`"
          data-testid="design-export-unavailable"
          class="flex items-start gap-2 text-11 text-(--d-warning-text)"
        >
          <CircleArrowUp
            aria-hidden="true"
            class="mt-0.5 size-3 shrink-0"
          />
          <span>{{ t('designExport.pagesUnavailable', { host }) }}</span>
        </p>
        <p
          v-else-if="!pageFormats"
          :id="`${ids}-bundle-only`"
          data-testid="design-export-bundle-only"
          class="flex items-start gap-2 text-11 text-(--d-muted)"
        >
          <Package
            aria-hidden="true"
            class="mt-0.5 size-3 shrink-0"
          />
          <span>{{ t('designExport.bundleOnly') }}</span>
        </p>
      </div>

      <div class="flex flex-col gap-1.5">
        <label
          :for="`${ids}-version`"
          class="text-11 font-medium text-(--d-muted)"
        >{{ t('designExport.versionLabel') }}</label>
        <!-- A native select: its value is the version number, which the journey reads. -->
        <span class="grid items-center">
          <select
            :id="`${ids}-version`"
            v-model="version"
            :aria-describedby="`${ids}-carries`"
            data-testid="design-export-version"
            class="col-start-1 row-start-1 h-8 w-full min-w-0 cursor-pointer appearance-none rounded-9 border border-(--d-border2) bg-(--d-input) ps-3 pe-8 text-12 text-(--d-text) focus-visible:outline-hidden hover:border-(--d-accent-fill) focus-visible:border-(--d-accent-fill)"
          >
            <option
              v-for="choice in [...request.versions].reverse()"
              :key="choice.version"
              :value="choice.version"
              :disabled="'unavailable' in choice"
              class="bg-(--d-card) text-(--d-text)"
            >
              {{ optionLabel(choice) }}
            </option>
          </select>
          <ChevronDown
            aria-hidden="true"
            class="pointer-events-none col-start-1 row-start-1 me-2.5 size-3.5 justify-self-end text-(--d-muted)"
          />
        </span>
        <p
          :id="`${ids}-carries`"
          data-testid="design-export-carries"
          class="m-0 text-11 text-(--d-faint-text)"
        >
          {{ carries }}
        </p>
      </div>

      <div
        v-if="bundle"
        class="flex flex-col gap-3 rounded-9 bg-(--d-hover) p-3"
      >
        <!-- Only the control and its label dim; the note says why it is off and keeps its contrast. -->
        <div class="flex items-start gap-2">
          <Checkbox
            :id="`${ids}-references`"
            :checked="referencesOffered && includeReferences"
            :disabled="!referencesOffered"
            :aria-describedby="`${ids}-references-note`"
            data-testid="design-export-references"
            :class="CHECKBOX"
            @update:checked="includeReferences = $event"
          />
          <span class="flex min-w-0 flex-col gap-0.5">
            <label
              :for="`${ids}-references`"
              class="text-12.5 font-medium"
              :class="referencesOffered ? 'cursor-pointer' : 'opacity-(--d-opacity-disabled)'"
            >{{ t('designExport.includeReferences') }}</label>
            <span
              :id="`${ids}-references-note`"
              class="text-11 text-(--d-muted)"
            >{{ referencesNote }}</span>
          </span>
        </div>
      </div>

      <div
        v-else
        class="flex flex-col gap-3 rounded-9 bg-(--d-hover) p-3"
      >
        <div class="flex flex-col gap-1.5">
          <div class="flex flex-wrap items-baseline gap-2">
            <span
              :id="`${ids}-screens`"
              class="text-11 font-medium text-(--d-muted)"
            >{{ t('designExport.screensLabel') }}</span>
            <span
              :id="`${ids}-screen-count`"
              data-testid="design-export-screen-count"
              class="text-11 text-(--d-faint-text) tabular-nums"
            >{{ t('designExport.screenCount', { on: count(tickedScreens.length), all: count(screens.length) }) }}</span>
            <span class="flex-1" />
            <span class="flex gap-0.5">
              <button
                type="button"
                :aria-disabled="allTicked ? 'true' : 'false'"
                :aria-describedby="`${ids}-screens`"
                :class="LINK"
                @click="tickAll"
              >
                {{ t('designExport.selectAll') }}
              </button>
              <button
                type="button"
                :aria-disabled="noneTicked ? 'true' : 'false'"
                :aria-describedby="`${ids}-screens`"
                :class="LINK"
                @click="tickNone"
              >
                {{ t('designExport.selectNone') }}
              </button>
            </span>
          </div>
          <div
            role="group"
            :aria-labelledby="`${ids}-screens`"
            :aria-describedby="`${ids}-screen-count`"
            data-testid="design-export-screens"
            class="-mx-1 grid max-h-46 grid-cols-1 gap-x-2 overflow-y-auto overscroll-contain rounded-7 border border-(--d-border) bg-(--d-card) px-1 py-0.5 @min-[22rem]/scroll:max-h-37 @min-[22rem]/scroll:grid-cols-2"
          >
            <!-- DOM ids go by index: a screen id may hold a space, which would split an id list. -->
            <label
              v-for="(screen, index) in screens"
              :key="screen.id"
              :for="`${ids}-screen-${index}`"
              class="flex h-7 min-w-0 cursor-pointer items-center gap-2 rounded-5 px-1.5 text-12 hover:bg-(--d-hover)"
            >
              <Checkbox
                :id="`${ids}-screen-${index}`"
                :checked="ticked.has(screen.id)"
                :aria-labelledby="`${ids}-screen-${index}-name`"
                :aria-describedby="screen.states.length > 0 ? `${ids}-screen-${index}-hint` : undefined"
                data-testid="design-export-screen"
                :class="[CHECKBOX, 'mt-0']"
                @update:checked="ticked = toggle(ticked, screen.id, $event)"
              />
              <span
                :id="`${ids}-screen-${index}-name`"
                class="truncate"
              >{{ screen.title }}</span>
              <span
                v-if="screen.states.length > 0"
                :id="`${ids}-screen-${index}-hint`"
                class="ms-auto shrink-0 text-10 text-(--d-faint-text)"
              >{{ plural('designExport.stateCount', screen.states.length) }}</span>
            </label>
          </div>
        </div>

        <div class="flex items-start gap-2">
          <Checkbox
            :id="`${ids}-states`"
            :checked="statesOn"
            :disabled="!statesOffered"
            :aria-describedby="`${ids}-states-note`"
            :class="CHECKBOX"
            @update:checked="wantStates = $event"
          />
          <span class="flex min-w-0 flex-col gap-0.5">
            <label
              :for="`${ids}-states`"
              class="text-12.5 font-medium"
              :class="statesOffered ? 'cursor-pointer' : 'opacity-(--d-opacity-disabled)'"
            >{{ t('designExport.includeStates') }}</label>
            <span
              :id="`${ids}-states-note`"
              class="text-11 text-(--d-muted)"
            >{{ statesNote }}</span>
          </span>
        </div>

        <div
          v-if="sized"
          class="flex flex-col gap-1.5"
        >
          <span
            :id="`${ids}-sizes`"
            class="text-11 font-medium text-(--d-muted)"
          >{{ t('designExport.sizesLabel') }}</span>
          <div
            role="group"
            :aria-labelledby="`${ids}-sizes`"
            data-testid="design-export-sizes"
            class="flex flex-wrap gap-1.5"
          >
            <!-- The box and its check mark, not only the border color, say which sizes are ticked. -->
            <label
              v-for="entry in sizeChoices"
              :key="entry.width"
              :for="`${ids}-size-${entry.width}`"
              :data-size-class="entry.kind"
              class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-7 border bg-(--d-card) ps-2 pe-2.5 text-12 whitespace-nowrap"
              :class="sizes.has(entry.width) ? 'border-(--d-accent-fill) forced-colors:outline-2 forced-colors:-outline-offset-1 forced-colors:outline-[Highlight]' : 'border-(--d-border2)'"
            >
              <Checkbox
                :id="`${ids}-size-${entry.width}`"
                :checked="sizes.has(entry.width)"
                :aria-labelledby="`${ids}-size-${entry.width}-name`"
                :aria-describedby="entry.width === pages?.mainSize ? `${ids}-size-main` : undefined"
                data-testid="design-export-size-chip"
                :class="[CHECKBOX, 'mt-0']"
                @update:checked="sizes = toggle(sizes, entry.width, $event)"
              />
              <component
                :is="SIZE_ICONS[entry.kind]"
                aria-hidden="true"
                class="size-3.5 shrink-0 text-(--d-muted)"
              />
              <span
                :id="`${ids}-size-${entry.width}-name`"
                dir="ltr"
              >{{ entry.label }}</span>
              <span
                v-if="entry.width === pages?.mainSize"
                :id="`${ids}-size-main`"
                class="text-(--d-faint-text)"
              >{{ t('designExport.mainSize') }}</span>
            </label>
          </div>
        </div>
      </div>

      <p
        v-if="bundle"
        class="m-0 flex items-center gap-1.5 text-11 text-(--d-faint-text)"
      >
        <HardDrive
          aria-hidden="true"
          class="size-3 shrink-0"
        />
        <i18n-t
          keypath="designExport.size"
          scope="global"
          tag="span"
          data-testid="design-export-size"
        >
          <template #size>
            <Transition
              name="t-swap"
              mode="out-in"
            >
              <span
                :key="size"
                class="text-(--d-muted) tabular-nums"
              >{{ size }}</span>
            </Transition>
          </template>
        </i18n-t>
      </p>
      <p
        v-if="summary !== undefined"
        class="m-0 flex items-start gap-1.5 text-11 text-(--d-faint-text)"
      >
        <Layers
          aria-hidden="true"
          class="mt-0.5 size-3 shrink-0"
        />
        <span
          aria-live="polite"
          data-testid="design-export-summary"
          class="tabular-nums"
        >{{ summary }}</span>
      </p>
      <p
        v-if="need !== undefined"
        class="m-0 flex items-start gap-1.5 text-11 font-medium text-(--d-warning-text)"
      >
        <CircleAlert
          aria-hidden="true"
          class="mt-0.5 size-3 shrink-0"
        />
        <span
          :id="needId"
          aria-live="polite"
          data-testid="design-export-need"
        >{{ need }}</span>
      </p>
    </template>
  </OverlayDialog>
</template>
