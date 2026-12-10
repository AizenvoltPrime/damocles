<script setup lang="ts">
import { computed, nextTick, provide, ref, shallowRef, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useResizeObserver } from '@vueuse/core';
import { ChevronDown } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import type { DamoclesShellApi, ShellDockLayout, ToolId } from '../../preload/shell-channels';
import type { OverlayMenuItem } from '../../preload/overlay-channels';
import { hideTool, moveTool, openTool, resetOrder, resizePane, setFolded, shownDock, splitBelow, unsplit, visibleTools } from '../../preload/sidebar-dock';
import { DOCK_TABS_REM, paneBounds, ROW_SASH_OVERLAP_REM, ROW_SASH_REM, SECTION_HEADER_REM } from '../layout';
import Sash from '../layout/Sash.vue';
import { fitSections, moveSash, sashRange, type SplitItem } from '../layout/section-sizes';
import { moveItem, runsBackward } from '../layout/reorder';
import { usePointerReorder, type PointerDrag } from '../layout/usePointerReorder';
import { useReorderFeedback } from '../layout/useReorderFeedback';
import { TOOL_LABELS, TOOLBAR_BUTTON } from './sidebar-section';
import { overflowTools, TOOLS_DOCK, type PanePlacement, type ToolCount } from './tools-dock';
import ToolTabFace from './ToolTabFace.vue';

const props = defineProps<{
  api: Pick<DamoclesShellApi, 'requestOverlay'>;
  dock: ShellDockLayout;
  // the tools the selected project offers: Ports only for a remote one
  available: ReadonlySet<ToolId>;
  // CSS px of the pane bodies together, as the sidebar fits the dock
  bodySize: number;
  // the dock sash, whose value is bodySize
  sash: { readonly min: number; readonly max: number; readonly disabled: boolean };
}>();
const emit = defineEmits<{
  // the shell's dock after a user change; report: the change is done (not a sash drag still moving)
  change: [dock: ShellDockLayout, report: boolean];
  sashStart: [];
  sashResize: [size: number];
  sashCommit: [];
}>();
const { t } = useI18n();
const labelOf = (tool: ToolId): string => t(TOOL_LABELS[tool]);

const dockId = useId();
const bodyId = `${dockId}-body`;
const shown = computed(() => shownDock(props.dock, props.available));
const visible = computed(() => visibleTools(props.dock, props.available));
const isSplit = (tool: ToolId): boolean => shown.value.splits.some((split) => split.tool === tool);

const announcement = ref('');
function announce(message: string): void {
  // emptied first, so the same sentence twice is announced twice
  announcement.value = '';
  void nextTick(() => (announcement.value = message));
}

function apply(next: ShellDockLayout, message?: string): void {
  if (next === props.dock) return;
  emit('change', next, true);
  if (message !== undefined) announce(message);
}

// The open pane takes what the splits leave; the splits keep their sizes, shrinking in proportion when short.
const bounds = computed(() => paneBounds());
const splitSizes = computed(() => {
  const { min, max } = bounds.value;
  const tools = shown.value.splits.map((split) => split.tool);
  const stored = Object.fromEntries(shown.value.splits.map((split) => [split.tool, Math.min(split.size, max)])) as Record<ToolId, number>;
  const mins = Object.fromEntries(tools.map((tool) => [tool, min])) as Record<ToolId, number>;
  return fitSections(stored, tools, props.bodySize - min, mins);
});
const paneItems = computed((): SplitItem[] => {
  const { min, max } = bounds.value;
  const splits = shown.value.splits.map((split) => splitSizes.value[split.tool]);
  const open = props.bodySize - splits.reduce((sum, size) => sum + size, 0);
  return [{ size: open, min, max: Number.POSITIVE_INFINITY }, ...splits.map((size) => ({ size, min, max }))];
});

function placement(tool: ToolId): PanePlacement | undefined {
  if (shown.value.folded) return undefined;
  if (tool === shown.value.open) return { kind: 'open', order: 0 };
  const index = shown.value.splits.findIndex((split) => split.tool === tool);
  if (index < 0) return undefined;
  const size = paneItems.value[index + 1]!.size;
  // the sash above the split moves the height between the pane above it and the split
  const range = sashRange(paneItems.value, index);
  return { kind: 'split', order: index + 1, size, sash: { value: Math.round(size), min: Math.round(size - range.max), max: Math.round(size - range.min), disabled: range.min >= 0 && range.max <= 0 } };
}

// The panes and their sizes when a pane sash drag started: the drag moves from them, so dragging back restores what it took.
let paneDragBase: { tool: ToolId; items: readonly SplitItem[] } | undefined;
// The dock the last resize emitted, which the commit reports before the shell passes it back down.
let resized: ShellDockLayout | undefined;

function resizeSplit(tool: ToolId, size: number): void {
  const index = shown.value.splits.findIndex((split) => split.tool === tool);
  if (index < 0) return;
  const items = paneDragBase?.tool === tool ? paneDragBase.items : paneItems.value;
  const next = moveSash(items, index, Math.round(items[index + 1]!.size) - size);
  const dock = shown.value.splits.reduce((current, split, at) => resizePane(current, split.tool, Math.round(next[at + 1]!)), props.dock);
  if (dock === props.dock) return;
  resized = dock;
  emit('change', dock, false);
}

const counts = shallowRef<Partial<Record<ToolId, ToolCount>>>({});

const paneId = (tool: ToolId): string => `${dockId}-${tool}`;
const tabId = (tool: ToolId): string => `${dockId}-tab-${tool}`;

provide(TOOLS_DOCK, {
  placement,
  paneId,
  tabId,
  focusTab,
  focusAfter,
  setCount: (tool, count) => {
    const current = counts.value[tool];
    if (current?.value === count?.value && current?.label === count?.label) return;
    const { [tool]: _previous, ...others } = counts.value;
    counts.value = count === undefined ? others : { ...others, [tool]: count };
  },
  openSplitMenu,
  openMenu: async ({ label, anchor, items }) => {
    const answer = await props.api.requestOverlay({ kind: 'menu', label, anchor, items });
    return answer.kind === 'menu' ? answer.itemId : undefined;
  },
  unsplit: (tool) => {
    apply(unsplit(props.dock, tool), t('dock.unsplitDone', { tool: labelOf(tool) }));
    void nextTick(() => focusTab(tool));
  },
  startPaneResize: (tool) => {
    paneDragBase = { tool, items: paneItems.value };
  },
  resizePane: resizeSplit,
  commitPaneResize: () => {
    paneDragBase = undefined;
    emit('change', resized ?? props.dock, true);
    resized = undefined;
  },
});

async function openSplitMenu(anchor: { x: number; y: number; width: number; height: number }): Promise<void> {
  const free = visible.value.filter((tool) => tool !== shown.value.open && !isSplit(tool));
  const items: OverlayMenuItem[] = free.length > 0
    ? free.map((tool) => ({ kind: 'item', id: tool, label: labelOf(tool) }))
    : [{ kind: 'item', id: 'none', label: t('dock.everyToolOpen'), disabled: true }];
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('dock.splitBelow'), anchor, items });
  const tool = answer.kind === 'menu' ? free.find((each) => each === answer.itemId) : undefined;
  if (tool) apply(splitBelow(props.dock, tool), t('dock.splitDone', { tool: labelOf(tool), open: labelOf(shown.value.open) }));
}

const row = ref<HTMLElement | null>(null);
const strip = ref<HTMLElement | null>(null);
const fold = ref<{ $el: HTMLElement } | null>(null);
const copy = ref<HTMLElement | null>(null);
const moreCopy = ref<{ $el: HTMLElement } | null>(null);
const faces = ref<HTMLElement[]>([]);
const tabElement = (tool: ToolId): HTMLElement | null => strip.value?.querySelector<HTMLElement>(`[role="tab"][data-dock-tool="${tool}"]`) ?? null;

// The strip's copy draws every tab and "+N" as wide as they are, with the open tab's label as the sidebar's width shows it, so
// each is measured without moving one; each face is observed, since a label moving to another tab can leave the row's width as it was.
const measured = shallowRef<{ readonly room: number; readonly gap: number; readonly moreRoom: number; readonly widths: ReadonlyMap<ToolId, number> }>(
  { room: Number.POSITIVE_INFINITY, gap: 0, moreRoom: 0, widths: new Map() },
);
function measure(): void {
  const line = row.value;
  const faceRow = copy.value;
  const chevron = fold.value?.$el;
  const moreFace = moreCopy.value?.$el;
  if (!line || !faceRow || !chevron || !moreFace) return;
  const rects = [...faceRow.querySelectorAll<HTMLElement>('[data-dock-tool]')].map((face) => [face.dataset.dockTool as ToolId, face.getBoundingClientRect()] as const);
  const [first, second] = [rects[0]?.[1], rects[1]?.[1]];
  // the second tab sits after the first on the inline axis, which runs leftward in a mirrored sidebar
  const gap = first && second ? Math.max(second.left - first.right, first.left - second.right) : 0;
  const style = getComputedStyle(line);
  const px = (value: string): number => Number.parseFloat(value) || 0;
  const rowGap = px(style.columnGap);
  // the strip's room as if "+N" were absent, so whether "+N" shows never feeds back into what fits
  const room = line.getBoundingClientRect().width - px(style.paddingInlineStart) - px(style.paddingInlineEnd) - chevron.getBoundingClientRect().width - rowGap;
  measured.value = { room, gap, moreRoom: moreFace.getBoundingClientRect().width + rowGap, widths: new Map(rects.map(([tool, rect]) => [tool, rect.width])) };
}
useResizeObserver(() => [row.value, copy.value, moreCopy.value?.$el ?? null, ...faces.value].filter((element) => element !== null), measure);

const hiddenTools = computed(() => props.dock.order.filter((tool) => props.dock.hidden.includes(tool) && props.available.has(tool)));
const overflow = computed((): readonly ToolId[] => {
  const fit = measured.value;
  return overflowTools({ ...fit, tools: visible.value.filter((tool) => fit.widths.has(tool)), hiddenCount: hiddenTools.value.length, open: shown.value.open });
});

const fitted = computed(() => visible.value.filter((tool) => !overflow.value.includes(tool)));
const more = computed(() => [...overflow.value.filter((tool) => visible.value.includes(tool)), ...hiddenTools.value]);

// Roving focus: one tab is in the tab order, the open one until arrows move it.
const focused = ref<ToolId | null>(null);
const rovingTool = computed(() => (focused.value !== null && fitted.value.includes(focused.value) ? focused.value : shown.value.open));

function onTabClick(tool: ToolId): void {
  focused.value = tool;
  if (tool === shown.value.open) apply(setFolded(props.dock, !props.dock.folded));
  else apply(openTool(props.dock, tool));
}

function focusTab(tool: ToolId): void {
  const target = fitted.value.includes(tool) ? tool : shown.value.open;
  focused.value = target;
  tabElement(target)?.focus();
}

const dockRoot = ref<HTMLElement | null>(null);
const TAB_STOP = 'a[href], button, input, select, textarea, [tabindex]';
const tabStops = (root: Element | Document): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(TAB_STOP)].filter((element) =>
  element.tabIndex >= 0 && (element as { disabled?: boolean }).disabled !== true && element.closest('[inert]') === null
  && element.checkVisibility({ visibilityProperty: true }));

// Moved explicitly, as VS Code moves focus between views: Chromium's Tab from inside a pane can skip the body's reading-flow order.
function focusAfter(tool: ToolId): void {
  const panes = shown.value.folded ? [] : [shown.value.open, ...shown.value.splits.map((split) => split.tool)];
  const at = panes.indexOf(tool);
  for (const next of at < 0 ? [] : panes.slice(at + 1)) {
    const pane = document.getElementById(paneId(next));
    const stop = pane ? tabStops(pane)[0] : undefined;
    if (stop) {
      stop.focus();
      return;
    }
  }
  const dock = dockRoot.value;
  if (!dock) return;
  // past the dock in the page, else wrapping to the page's first stop
  const stops = tabStops(document);
  const after = stops.find((element) => !dock.contains(element) && (dock.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
  (after ?? stops[0])?.focus();
}

function onTabKeydown(event: KeyboardEvent, tool: ToolId): void {
  const tabs = fitted.value;
  const at = tabs.indexOf(tool);
  const [before, after] = [tabs[(at - 1 + tabs.length) % tabs.length], tabs[(at + 1) % tabs.length]];
  // the arrows follow the strip as drawn, whose tabs run leftward in a right-to-left page
  const [left, right] = strip.value && runsBackward(strip.value, 'x') ? [after, before] : [before, after];
  const next = ({ ArrowLeft: left, ArrowRight: right, Home: tabs[0], End: tabs.at(-1) } as Record<string, ToolId | undefined>)[event.key];
  if (next !== undefined) {
    event.preventDefault();
    focusTab(next);
  } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    event.preventDefault();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    void openTabMenu(tool, { x: rect.left, y: rect.top, width: rect.width, height: rect.height });
  }
}

function onTabContextMenu(event: MouseEvent, tool: ToolId): void {
  event.preventDefault();
  void openTabMenu(tool, { x: event.clientX, y: event.clientY, width: 0, height: 0 });
}

// Moves `tool` to `toIndex` among `among` (tabs as the strip lists them), next to the same neighbour in the whole order;
// false where that moves nothing.
function moveAmong(among: readonly ToolId[], tool: ToolId, toIndex: number): boolean {
  const next = moveItem(among, tool, toIndex);
  if (next === among) return false;
  const rest = props.dock.order.filter((id) => id !== tool);
  const after = next[toIndex + 1];
  const at = after !== undefined ? rest.indexOf(after) : rest.indexOf(next[toIndex - 1]!) + 1;
  const dock = moveTool(props.dock, tool, at);
  if (dock === props.dock) return false;
  apply(dock);
  return true;
}

const { announcement: moveAnnouncement, ...feedback } = useReorderFeedback({
  scroller: strip,
  axis: 'x',
  order: () => fitted.value,
  element: (id) => tabElement(id as ToolId),
  nameOf: (id) => labelOf(id as ToolId),
  // the sidebar applies the dock at once
  move: (id, toIndex) => Promise.resolve(moveAmong(fitted.value, id as ToolId, toIndex)),
  announce: (name, position, count) => t('dock.moved', { tool: name, position, count }),
});

async function openTabMenu(tool: ToolId, anchor: { x: number; y: number; width: number; height: number }): Promise<void> {
  const at = fitted.value.indexOf(tool);
  const split = isSplit(tool);
  const items: OverlayMenuItem[] = [
    { kind: 'item', id: 'moveLeft', label: t('dock.moveLeft'), disabled: at <= 0 },
    { kind: 'item', id: 'moveRight', label: t('dock.moveRight'), disabled: at === fitted.value.length - 1 },
    { kind: 'item', id: 'resetOrder', label: t('dock.resetOrder'), disabled: resetOrder(props.dock) === props.dock },
    { kind: 'separator' },
    split
      ? { kind: 'item', id: 'unsplit', label: t('dock.unsplit') }
      : { kind: 'item', id: 'split', label: t('dock.splitBelow'), disabled: tool === shown.value.open },
    { kind: 'separator' },
    { kind: 'item', id: 'hide', label: t('dock.hide', { tool: labelOf(tool) }), disabled: hideTool(props.dock, tool, props.available) === props.dock },
    { kind: 'item', id: 'fold', label: props.dock.folded ? t('dock.unfold') : t('dock.fold') },
  ];
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('dock.tabMenu', { tool: labelOf(tool) }), anchor, items });
  if (answer.kind !== 'menu') return;
  const name = labelOf(tool);
  switch (answer.itemId) {
    case 'moveLeft': feedback.step(tool, -1); break;
    case 'moveRight': feedback.step(tool, 1); break;
    case 'resetOrder': apply(resetOrder(props.dock), t('dock.orderReset')); break;
    case 'split': apply(splitBelow(props.dock, tool), t('dock.splitDone', { tool: name, open: labelOf(shown.value.open) })); break;
    case 'unsplit': apply(unsplit(props.dock, tool), t('dock.unsplitDone', { tool: name })); break;
    case 'hide':
      apply(hideTool(props.dock, tool, props.available), t('dock.hidden', { tool: name }));
      void nextTick(() => focusTab(shown.value.open));
      break;
    case 'fold': apply(setFolded(props.dock, !props.dock.folded)); break;
  }
}

const moreOpen = ref(false);
async function openMore(event: MouseEvent): Promise<void> {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const items: OverlayMenuItem[] = more.value.map((tool) => ({
    kind: 'item',
    id: tool,
    label: props.dock.hidden.includes(tool) ? t('dock.hiddenTab', { tool: labelOf(tool) }) : labelOf(tool),
  }));
  moreOpen.value = true;
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('dock.more'), anchor: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }, items }).finally(() => {
    moreOpen.value = false;
  });
  const tool = answer.kind === 'menu' ? more.value.find((each) => each === answer.itemId) : undefined;
  if (!tool) return;
  apply(openTool(props.dock, tool));
  void nextTick(() => focusTab(tool));
}

// Drag a tab along the strip; a drop moves it next to the same neighbour in the whole order.
const SETTLE = 'transition-transform duration-260 ease-(--ease-spring)';
const { onPointerDown, onClickCapture, onTransitionEnd, itemAttrs, clear } = usePointerReorder({
  container: strip,
  axis: 'x',
  slot: { kind: 'room', moveClass: 't-row-move' },
  pressed: (target) => {
    const tool = target.closest<HTMLElement>('[role="tab"]')?.dataset.dockTool;
    return tool === undefined ? undefined : { id: tool };
  },
  drop: (current: PointerDrag) => (moveItem(current.siblings, current.id, current.target) === current.siblings ? Promise.resolve(false) : feedback.move(current.id, current.target)),
  published: () => props.dock.order,
  settleClass: SETTLE,
});
// after useReorderFeedback's own pre-flush watch, which measures the tabs where the drag left them
watch(() => props.dock.order.join(), () => clear(), { flush: 'pre' });

const TAB = 'relative inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1.25 rounded-6 px-1.75 text-11 whitespace-nowrap select-none @max-[17rem]/sb:px-1.25';
const tabClass = (tool: ToolId): string[] => [
  TAB,
  // the selected look follows aria-selected, folded or not; aria-expanded tells the fold
  tool === shown.value.open ? 'bg-(--d-text)/7 font-semibold text-(--d-text)' : 'text-(--d-muted)',
  isSplit(tool) && !shown.value.folded ? 'after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-sm after:bg-(--d-border2)' : '',
];

// tabular-nums give every one-digit count (at most six tools) one width, so the copy's "+N" is as wide as the shown one
const MORE = 'h-6.5 shrink-0 gap-0.75 rounded-6 px-1.5 text-11 tabular-nums text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) aria-expanded:bg-(--d-hover) aria-expanded:text-(--d-text)';

const headers = computed(() => (shown.value.folded ? 0 : 1 + shown.value.splits.length));
</script>

<template>
  <div
    ref="dockRoot"
    data-testid="tools-dock"
    data-shell-region="tools-dock"
    :data-folded="dock.folded"
    class="relative flex shrink-0 flex-col border-t border-(--d-border)"
  >
    <!-- Its value is the pane bodies' height, which grows as the sash moves up. -->
    <Sash
      v-if="!shown.folded"
      orientation="horizontal"
      data-testid="tools-dock-sash"
      class="absolute inset-x-0 top-0 z-3"
      :style="{ height: `${ROW_SASH_REM}rem`, marginTop: `-${ROW_SASH_OVERLAP_REM}rem` }"
      :label="t('dock.resize')"
      :value="Math.round(bodySize)"
      :min="sash.min"
      :max="sash.max"
      :disabled="sash.disabled"
      @start="emit('sashStart')"
      @resize="emit('sashResize', $event)"
      @commit="emit('sashCommit')"
    />
    <div
      ref="row"
      data-testid="tools-dock-row"
      class="relative flex shrink-0 items-center gap-0.5 px-1.5"
      :style="{ height: `${DOCK_TABS_REM}rem` }"
    >
      <div
        ref="strip"
        role="tablist"
        data-testid="tools-dock-tabs"
        :aria-label="t('dock.tools')"
        class="flex min-w-0 flex-1 gap-0.5 overflow-hidden"
        @pointerdown="onPointerDown"
        @click.capture="onClickCapture"
        @transitionend="onTransitionEnd"
      >
        <button
          v-for="tool in fitted"
          :id="tabId(tool)"
          :key="tool"
          v-bind="itemAttrs(tool)"
          type="button"
          role="tab"
          data-testid="tools-dock-tab"
          :data-dock-tool="tool"
          :aria-selected="tool === shown.open"
          :aria-expanded="tool === shown.open ? !shown.folded : undefined"
          :aria-controls="paneId(tool)"
          :aria-describedby="counts[tool] !== undefined ? `${dockId}-${tool}-count` : undefined"
          :tabindex="tool === rovingTool ? 0 : -1"
          :title="labelOf(tool)"
          :class="tabClass(tool)"
          class="focus-visible:outline-hidden hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:shadow-[inset_0_0_0_1px_var(--d-accent-fill)] data-dragging:z-5 data-dragging:bg-(--d-card) data-dragging:shadow-(--d-shadow)"
          @click="onTabClick(tool)"
          @keydown="onTabKeydown($event, tool)"
          @contextmenu="onTabContextMenu($event, tool)"
        >
          <ToolTabFace
            :tool="tool"
            :open="tool === shown.open"
            :count="counts[tool]"
            :count-id="`${dockId}-${tool}-count`"
          />
        </button>
      </div>
      <!-- Every visible tab and "+N" at their own widths, for the fit; never seen, focused or read. -->
      <div
        ref="copy"
        aria-hidden="true"
        inert
        class="pointer-events-none invisible absolute inset-s-0 top-0 flex w-max gap-0.5"
      >
        <span
          v-for="tool in visible"
          ref="faces"
          :key="tool"
          :data-dock-tool="tool"
          :class="tabClass(tool)"
        >
          <ToolTabFace
            :tool="tool"
            :open="tool === shown.open"
            :count="counts[tool]"
          />
        </span>
        <Button
          ref="moreCopy"
          as="span"
          variant="ghost"
          data-testid="tools-dock-more-copy"
          :class="MORE"
        >
          +{{ more.length }}
          <ChevronDown class="size-2.75" />
        </Button>
      </div>
      <Button
        v-if="more.length > 0"
        type="button"
        variant="ghost"
        data-testid="tools-dock-more"
        aria-haspopup="menu"
        :aria-expanded="moreOpen"
        :aria-label="t('dock.moreCount', more.length)"
        :title="t('dock.more')"
        :class="MORE"
        @click="openMore"
      >
        +{{ more.length }}
        <ChevronDown
          aria-hidden="true"
          class="size-2.75"
        />
      </Button>
      <Button
        ref="fold"
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="tools-dock-fold"
        :class="[TOOLBAR_BUTTON, 'shrink-0']"
        :aria-label="dock.folded ? t('dock.unfold') : t('dock.fold')"
        :title="dock.folded ? t('dock.unfold') : t('dock.fold')"
        :aria-expanded="!dock.folded"
        :aria-controls="bodyId"
        @click="apply(setFolded(dock, !dock.folded))"
      >
        <ChevronDown
          aria-hidden="true"
          class="transition-transform duration-200"
          :class="dock.folded ? 'rotate-180' : ''"
        />
      </Button>
    </div>
    <!-- The panes keep their DOM order and show in the dock's through CSS `order`, so opening one never moves a node. -->
    <div
      v-show="!shown.folded"
      :id="bodyId"
      data-testid="tools-dock-body"
      class="flex min-h-0 flex-col [reading-flow:flex-visual]"
      :style="{ height: `calc(${bodySize}px + ${headers * SECTION_HEADER_REM}rem)` }"
    >
      <slot />
    </div>
    <p
      data-testid="tools-dock-announcement"
      class="sr-only"
      role="status"
      aria-live="polite"
    >
      {{ announcement }}
    </p>
    <p
      data-testid="tools-dock-move-announcement"
      class="sr-only"
      aria-live="polite"
    >
      {{ moveAnnouncement }}
    </p>
  </div>
</template>
