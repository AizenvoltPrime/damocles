<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useSlots, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useMutationObserver, useResizeObserver } from '@vueuse/core';
import { Ellipsis, Rows2, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import type { OverlayMenuItem } from '../../preload/overlay-channels';
import type { ToolId } from '../../preload/shell-channels';
import { ROW_SASH_OVERLAP_REM, ROW_SASH_REM, SECTION_HEADER_REM } from '../layout';
import Sash from '../layout/Sash.vue';
import { fitActions } from '../layout/action-fit';
import { spacedRemPx } from '@/composables/useRemPx';
import { ALWAYS_SHOW_SECTION_ACTIONS, TOOL_LABELS, TOOL_TITLES, TOOLBAR_BUTTON } from './sidebar-section';
import { TOOL_ICONS, TOOLS_DOCK, type ToolCount } from './tools-dock';

const props = defineProps<{
  tool: ToolId;
  count?: ToolCount | undefined;
  // not shown by the dock: a hidden tab, a tab neither open nor split, or a folded dock
  collapsed: boolean;
  // a control shows beside the title; the #chip slot stays passed while its control leaves, so its exit can play
  hasChip?: boolean;
}>();
const { t } = useI18n();
const title = computed(() => t(TOOL_TITLES[props.tool]));
const label = computed(() => t(TOOL_LABELS[props.tool]));
const icon = computed(() => TOOL_ICONS[props.tool]);

const dock = inject(TOOLS_DOCK, null);
// Outside a dock the pane shows on its own, as the open one.
const placement = computed(() => (dock ? dock.placement(props.tool) : { kind: 'open' as const, order: 0 }));
const split = computed(() => placement.value?.kind === 'split');
// The open pane is its tab's tab panel; a split pane, with a title of its own, is a region.
const tabPanel = computed(() => dock !== null && placement.value?.kind === 'open');
const paneStyle = computed(() => {
  const at = placement.value;
  if (at?.kind === 'split') return { order: at.order, flex: `0 0 calc(${at.size}px + ${SECTION_HEADER_REM}rem)` };
  return { order: at?.order ?? 0, flex: '1 1 0px' };
});
watch(() => props.count, (count) => dock?.setCount(props.tool, count), { immediate: true });
onBeforeUnmount(() => dock?.setCount(props.tool, undefined));

const root = ref<HTMLElement | null>(null);
const alwaysShow = inject(ALWAYS_SHOW_SECTION_ACTIONS, ref(false));

// VS Code's paneview.css: the title actions take no space at rest and show while the pane is hovered or holds focus, or
// always with the setting. Focus leaving the page (the overlay, a chat view) hides them as it does in VS Code, except while a
// popup one of them opened is up, so a menu's own button never vanishes under it.
const hovered = ref(false);
const focusWithin = ref(false);
const popups = ref(0);
const actionsShown = computed(() => !props.collapsed && (alwaysShow.value || hovered.value || focusWithin.value || popups.value > 0));

function onFocusChange(event: FocusEvent): void {
  focusWithin.value = event.type === 'focusin' || root.value?.contains(event.relatedTarget as Node | null) === true;
}

const withinPage = (): boolean => document.hasFocus() && root.value?.contains(document.activeElement) === true;

function onPointerLeave(): void {
  hovered.value = false;
  // a focused action that unmounted fires no focusout
  focusWithin.value = withinPage();
}

const onWindowFocusChange = (): void => {
  focusWithin.value = withinPage();
};
onMounted(() => {
  window.addEventListener('blur', onWindowFocusChange);
  window.addEventListener('focus', onWindowFocusChange);
});
onBeforeUnmount(() => {
  window.removeEventListener('blur', onWindowFocusChange);
  window.removeEventListener('focus', onWindowFocusChange);
});

// With a chip beside the title, the actions lie over the chip's tail, so the chip keeps its width and never jumps as they come
// and go. They share the chip's grid cell, whose minimum is theirs plus the chip's head, so they never reach over the title or
// the chip's head. Neither paints a ground, which would show as a patch over a wallpapered sidebar: the chip is masked under
// the actions, ending in a 1rem fade rather than cut mid-letter, and while the chip is pointed at, or focused with the pointer
// out of the header, the actions over it hide instead.
const CHIP_ACTIONS = 'pointer-events-none relative z-1 justify-self-end self-stretch col-start-2 row-start-1 ps-5.5';
// The leading padding of CHIP_ACTIONS (ps-5.5), where the chip's fade runs and no button lies: the two must stay equal.
const ACTIONS_LEAD_REM = 1.375;
// A #chip control's head, which the actions never cover: its margin, inset and icon (FilesBranchChip); CHIP_HEAD_REM is its width.
const CHIP_CELL = 'grid-cols-[1.25rem_1fr]';
const CHIP_HEAD_REM = 1.25;
// The mask's clear part is the actions' box less its 1rem of leading padding, which is where the fade runs.
const CHIP_MASK = 'mask-[linear-gradient(to_left,transparent_calc(var(--actions-w)-1rem),black_var(--actions-w))] rtl:mask-[linear-gradient(to_right,transparent_calc(var(--actions-w)-1rem),black_var(--actions-w))]';
const chipCell = ref<HTMLElement | null>(null);
const chip = ref<HTMLElement | null>(null);
const chipActions = ref<HTMLElement | null>(null);
const chipRoom = ref(0);
const chipWidth = ref(0);
const actionsWidth = ref(0);
useResizeObserver(chipCell, (entries) => {
  chipRoom.value = entries[0]?.contentRect.width ?? 0;
});
useResizeObserver(chip, (entries) => {
  chipWidth.value = entries[0]?.borderBoxSize[0]?.inlineSize ?? 0;
});
useResizeObserver(chipActions, (entries) => {
  actionsWidth.value = entries[0]?.borderBoxSize[0]?.inlineSize ?? 0;
});
const chipPointer = ref(false);
const chipFocus = ref(false);
const headerPointer = ref(false);
// Focus stays on a chip after its menu closes, so focus alone raises it only while the pointer is not in the header: a
// pointer there, off the chip, is on its way to the title or an action, which must stay within its reach.
const chipRaised = computed(() => chipPointer.value || (chipFocus.value && !headerPointer.value));
const chipMasked = computed(() => actionsShown.value && !chipRaised.value);
// Only a chip that reaches under a button: one that ends in the actions' leading padding is whole once its mask is off.
const actionsHidden = computed(() => chipRaised.value && chipWidth.value + actionsWidth.value - spacedRemPx(ACTIONS_LEAD_REM) > chipRoom.value);

// VS Code's action bar: the title's text gives way to the actions, and those the header cannot hold beside everything else and
// the title's icon fold, from the end, under More Actions…, so they never push Unsplit past the header's end, under the
// sidebar's sash. An action its own rule hides (Graph's Pull and Push in a narrow header) takes no room and is listed there too.
const header = ref<HTMLElement | null>(null);
const heading = ref<HTMLElement | null>(null);
// the flex-1 span that keeps the actions at the header's end and gives way to them
const spacer = ref<HTMLElement | null>(null);
const plainActions = ref<HTMLElement | null>(null);
const actionsBar = ref<HTMLElement | null>(null);
// the header's content box
const headerWidth = ref(Number.POSITIVE_INFINITY);
// the index of the first folded action; undefined while every action fits
const foldFrom = ref<number | undefined>();
// TOOLBAR_BUTTON's size-5.5, the header's and the bar's gap-1.5, and a split title's size-3.25 icon
const ACTION_REM = 1.375;
const ACTION_GAP_REM = 0.375;
const TITLE_ICON_REM = 0.8125;
const slots = useSlots();
const overChip = computed(() => props.hasChip === true && slots.chip !== undefined);
// Folded actions leave the flow and the tab order, yet keep a box that a popup they open can anchor to.
const FOLD_FROM = [
  '[&>:nth-child(n+1)]:invisible [&>:nth-child(n+1)]:absolute',
  '[&>:nth-child(n+2)]:invisible [&>:nth-child(n+2)]:absolute',
  '[&>:nth-child(n+3)]:invisible [&>:nth-child(n+3)]:absolute',
  '[&>:nth-child(n+4)]:invisible [&>:nth-child(n+4)]:absolute',
  '[&>:nth-child(n+5)]:invisible [&>:nth-child(n+5)]:absolute',
  '[&>:nth-child(n+6)]:invisible [&>:nth-child(n+6)]:absolute',
] as const;

const displayed = (element: Element): boolean => getComputedStyle(element).display !== 'none';
const outerWidth = (element: Element): number => {
  const style = getComputedStyle(element);
  return element.getBoundingClientRect().width + (Number.parseFloat(style.marginInlineStart) || 0) + (Number.parseFloat(style.marginInlineEnd) || 0);
};

// px the header holds for its actions: its width less its other items, a split title at its icon, and the gaps between them
function actionsRoom(head: HTMLElement): number {
  // the item the actions sit in: their own box, or the chip's cell, where they start past the chip's head and their lead
  const holder = overChip.value ? chipCell.value : plainActions.value;
  let room = headerWidth.value - (overChip.value ? spacedRemPx(CHIP_HEAD_REM + ACTIONS_LEAD_REM) : 0);
  let items = 0;
  for (const child of head.children) {
    if (child === heading.value) {
      // an open pane's heading is sr-only, out of the flex flow
      if (!split.value) continue;
      room -= spacedRemPx(TITLE_ICON_REM);
    } else if (child !== holder) {
      if (!displayed(child)) continue;
      // the spacer and a cell whose chip is leaving give way
      if (child !== spacer.value && child !== chipCell.value) room -= outerWidth(child);
    }
    items++;
  }
  return room - spacedRemPx(ACTION_GAP_REM) * Math.max(0, items - 1);
}

function measureActions(): void {
  const bar = actionsBar.value;
  const head = header.value;
  // only the dock's menu lists folded actions; hidden actions have no widths to measure
  if (!bar || !dock || !head || !actionsShown.value) return;
  const actions = [...bar.children];
  const shown = actions.filter(displayed);
  const fit = fitActions(shown.map((action) => action.getBoundingClientRect().width), { room: actionsRoom(head), gap: spacedRemPx(ACTION_GAP_REM), more: spacedRemPx(ACTION_REM) });
  foldFrom.value = fit.shown < shown.length ? Math.min(actions.indexOf(shown[fit.shown]!), FOLD_FROM.length - 1) : undefined;
}
useResizeObserver(() => [header.value, plainActions.value, chipActions.value].filter((element) => element !== null), (entries) => {
  const own = entries.find((entry) => entry.target === header.value);
  if (own) headerWidth.value = own.contentRect.width;
  measureActions();
});
useMutationObserver(actionsBar, measureActions, { childList: true });
watch(actionsShown, () => void nextTick(measureActions));

// A focused action that folds hands focus to More Actions…, which now holds it, and a focused More Actions… that leaves hands
// it to the last action, which it held (APG toolbar). Read before the render, which removes More Actions…
const overflow = ref<InstanceType<typeof Button> | null>(null);
watch(foldFrom, (from) => {
  const active = document.activeElement;
  const bar = actionsBar.value;
  if (!active || !bar) return;
  const overflowHeld = (overflow.value?.$el as HTMLElement | undefined)?.contains(active) === true;
  void nextTick(() => {
    if (from === undefined) {
      const last = bar.lastElementChild;
      if (overflowHeld) (last instanceof HTMLButtonElement ? last : last?.querySelector('button'))?.focus();
    } else if ([...bar.children].findIndex((action) => action.contains(active)) >= from) (overflow.value?.$el as HTMLElement | undefined)?.focus();
  });
}, { flush: 'pre' });

const overflowOpen = ref(false);
async function openOverflow(event: MouseEvent): Promise<void> {
  const bar = actionsBar.value;
  if (!dock || !bar) return;
  const from = foldFrom.value ?? Number.POSITIVE_INFINITY;
  const folded = ([...bar.children] as HTMLElement[]).filter((action, index) => index >= from || getComputedStyle(action).display === 'none');
  const items = folded.map((action, index): OverlayMenuItem => {
    const disabled = (action instanceof HTMLButtonElement && action.disabled) || action.getAttribute('aria-disabled') === 'true';
    return { kind: 'item', id: String(index), label: action.getAttribute('aria-label') ?? action.title, ...(disabled ? { disabled: true } : {}) };
  });
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  overflowOpen.value = true;
  try {
    const picked = await holdActions(dock.openMenu({ label: t('dock.moreActions'), anchor: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }, items }));
    const action = picked === undefined ? undefined : folded[Number(picked)];
    if (action?.isConnected) action.click();
  } finally {
    overflowOpen.value = false;
  }
}

/** Keeps the title actions shown until `popup` (a menu a title action opened) settles. */
async function holdActions<T>(popup: Promise<T>): Promise<T> {
  popups.value++;
  try {
    return await popup;
  } finally {
    popups.value--;
  }
}

const splitMenuOpen = ref(false);
function openSplitMenu(event: MouseEvent): void {
  if (!dock) return;
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  splitMenuOpen.value = true;
  void holdActions(dock.openSplitMenu({ x: rect.left, y: rect.top, width: rect.width, height: rect.height })).finally(() => {
    splitMenuOpen.value = false;
  });
}

// Focus for a pane whose last focusable row went: its tab, which keeps the dock's roving tab stop.
defineExpose({ holdActions, focusHeader: (): void => dock?.focusTab(props.tool) });
</script>

<template>
  <section
    v-show="!collapsed"
    :id="dock?.paneId(tool)"
    ref="root"
    :role="tabPanel ? 'tabpanel' : 'region'"
    :aria-labelledby="tabPanel ? dock?.tabId(tool) : undefined"
    :aria-label="tabPanel ? undefined : title"
    :data-dock-tool="tool"
    :data-pane="placement?.kind"
    class="tool-pane relative flex min-h-0 flex-col"
    :style="paneStyle"
    @pointerenter="hovered = true"
    @pointerleave="onPointerLeave"
    @focusin="onFocusChange"
    @focusout="onFocusChange"
  >
    <!-- The header and the body clip, not the pane, whose split sash reaches above it; overflow-clip, not hidden, which is
         a scroll container that a focused input or its caret scrolls when the pane is shorter than its content. -->
    <!-- group/ph with data-split: a #chip control folds sooner in a split pane (CHIP_LABEL_FOLD). pe-1.5 stays wider than the
         sidebar's sash (Sidebar.vue w-1.25), which lies over the header's end. -->
    <div
      ref="header"
      data-testid="sidebar-section-header"
      :data-split="split || undefined"
      class="group/ph @container/ph relative flex shrink-0 items-center gap-1.5 overflow-clip ps-2 pe-1.5"
      :class="split ? 'border-t border-(--d-border)' : ''"
      :style="{ height: `${SECTION_HEADER_REM}rem` }"
      @pointerenter="headerPointer = true"
      @pointerleave="headerPointer = false"
    >
      <!-- First in the tab order, so Tab from it reaches the actions it reveals; drawn last. -->
      <template v-if="dock && placement?.kind === 'open'">
        <span
          aria-hidden="true"
          class="order-last mx-0.5 h-3.5 w-px shrink-0 bg-(--d-border2)"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="tool-pane-split"
          aria-haspopup="menu"
          :aria-expanded="splitMenuOpen"
          :class="[TOOLBAR_BUTTON, 'order-last shrink-0']"
          :aria-label="t('dock.splitBelowMore')"
          :title="t('dock.splitBelowMore')"
          @click="openSplitMenu"
        >
          <Rows2 aria-hidden="true" />
        </Button>
      </template>
      <Button
        v-else-if="dock && split"
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="tool-pane-unsplit"
        :class="[TOOLBAR_BUTTON, 'order-last shrink-0']"
        :aria-label="t('dock.unsplitTool', { tool: label })"
        :title="t('dock.unsplitTool', { tool: label })"
        @click="dock.unsplit(tool)"
      >
        <X aria-hidden="true" />
      </Button>
      <!-- The open pane's title is its tab; its heading stays for headings navigation. -->
      <h2
        ref="heading"
        data-testid="tool-pane-heading"
        :class="split ? 'flex min-w-0 shrink items-center gap-1.5 text-(--d-muted)' : 'sr-only'"
      >
        <component
          :is="icon"
          v-if="split"
          aria-hidden="true"
          class="size-3.25 shrink-0 text-(--d-faint)"
        />
        <span
          data-testid="sidebar-section-title"
          class="truncate text-11 font-semibold"
          :class="split ? '@max-[12rem]/ph:sr-only' : ''"
        >{{ label }}</span>
        <template v-if="split && count !== undefined">
          <span
            aria-hidden="true"
            data-testid="tool-pane-count"
            class="font-mono text-10 text-(--d-accent-text)"
          >{{ count.value }}</span>
          <span class="sr-only">{{ count.label }}</span>
        </template>
      </h2>
      <slot name="badge" />
      <!-- A control beside the title (the Files branch chip). -->
      <div
        v-if="$slots.chip"
        ref="chipCell"
        data-testid="sidebar-section-chip-cell"
        class="grid min-w-0 flex-1 items-center self-stretch"
        :class="hasChip ? CHIP_CELL : 'grid-cols-[1fr]'"
      >
        <!-- w-14 min-w-full: the chip fills the cell and adds only 3.5rem to the cell's minimum width (its icon, a letter with
             an ellipsis and its chevron); past that only the actions and the chip's head set the minimum. -->
        <span
          data-testid="sidebar-section-chip-slot"
          class="col-span-full row-start-1 flex min-w-0 self-stretch"
          :class="[hasChip ? 'w-14 min-w-full' : '', hasChip && chipMasked ? CHIP_MASK : '']"
          :style="{ '--actions-w': `${actionsWidth}px` }"
        >
          <span
            ref="chip"
            data-testid="sidebar-section-chip"
            :data-raised="chipRaised || undefined"
            class="flex max-w-full min-w-0 self-center"
            @pointerenter="chipPointer = true"
            @pointerleave="chipPointer = false"
            @focusin="chipFocus = true"
            @focusout="chipFocus = false"
          >
            <slot name="chip" />
          </span>
        </span>
        <div
          v-if="hasChip && $slots.actions"
          v-show="actionsShown"
          ref="chipActions"
          data-testid="sidebar-section-actions"
          class="d-actions-in flex items-center gap-1.5"
          :class="[CHIP_ACTIONS, actionsHidden ? 'opacity-0' : '*:pointer-events-auto']"
        >
          <div
            ref="actionsBar"
            data-testid="sidebar-section-actions-bar"
            class="contents"
            :class="foldFrom !== undefined ? FOLD_FROM[foldFrom] : ''"
          >
            <slot name="actions" />
          </div>
          <Button
            v-if="foldFrom !== undefined && dock"
            ref="overflow"
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="tool-pane-overflow"
            aria-haspopup="menu"
            :aria-expanded="overflowOpen"
            :class="TOOLBAR_BUTTON"
            :aria-label="t('dock.moreActions')"
            :title="t('dock.moreActions')"
            @click="openOverflow"
          >
            <Ellipsis aria-hidden="true" />
          </Button>
        </div>
      </div>
      <span
        v-else
        ref="spacer"
        class="flex-1"
      />
      <!-- display:none at rest takes the buttons out of the tab order; focus in the pane shows them. The header's own child:
           Chromium loses the dock body's reading-flow order for Tab while an animation runs deeper in a header item. -->
      <div
        v-if="$slots.actions && !(hasChip && $slots.chip)"
        v-show="actionsShown"
        ref="plainActions"
        data-testid="sidebar-section-actions"
        class="d-actions-in relative flex shrink-0 items-center gap-1.5"
      >
        <div
          ref="actionsBar"
          data-testid="sidebar-section-actions-bar"
          class="contents"
          :class="foldFrom !== undefined ? FOLD_FROM[foldFrom] : ''"
        >
          <slot name="actions" />
        </div>
        <Button
          v-if="foldFrom !== undefined && dock"
          ref="overflow"
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="tool-pane-overflow"
          aria-haspopup="menu"
          :aria-expanded="overflowOpen"
          :class="TOOLBAR_BUTTON"
          :aria-label="t('dock.moreActions')"
          :title="t('dock.moreActions')"
          @click="openOverflow"
        >
          <Ellipsis aria-hidden="true" />
        </Button>
      </div>
    </div>
    <!-- The body, not the pane with its header, is the sidebar scope root. -->
    <div
      data-theme-scope="sidebar"
      class="flex min-h-0 flex-1 flex-col overflow-clip"
    >
      <slot />
    </div>
    <!-- Its value is the pane's body, which grows as the sash moves up; the pane does not clip it. -->
    <Sash
      v-if="dock && placement?.kind === 'split'"
      orientation="horizontal"
      data-testid="tool-pane-sash"
      :data-dock-tool="tool"
      class="absolute inset-x-0 top-0 z-3"
      :style="{ height: `${ROW_SASH_REM}rem`, marginTop: `-${ROW_SASH_OVERLAP_REM}rem` }"
      :label="t('dock.resizeTool', { tool: label })"
      :value="placement.sash.value"
      :min="placement.sash.min"
      :max="placement.sash.max"
      :disabled="placement.sash.disabled"
      @start="dock.startPaneResize(tool)"
      @resize="dock.resizePane(tool, $event)"
      @commit="dock.commitPaneResize()"
    />
  </section>
</template>
