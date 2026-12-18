<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useElementSize } from '@vueuse/core';
import { Columns2, LoaderCircle, Trash2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import SlidingIndicator from '@/components/SlidingIndicator.vue';
import { remPx } from '@/composables/useRemPx';
import { useSlidingIndicator, type IndicatorBox } from '@/composables/useSlidingIndicator';
import type { DamoclesShellApi, ShellPlatform } from '../../preload/shell-channels';
import { MAX_TERMINAL_GROUP_PANES, TERMINAL_LIST_DEFAULT_REM, TERMINAL_LIST_MAX_REM, TERMINAL_LIST_MIN_REM, type TerminalDropSide, type TerminalGroupInfo, type TerminalInfo } from '../../preload/terminal-channels';
import Sash from '../layout/Sash.vue';
import { GAP_SLIDE_MS } from '../layout/useReorderFeedback';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import { draggedTerminal, endDropped, endTerminalDrag, leavePanelEnd, panelEndDrop, rowDropSide, startTerminalDrag, terminalDragOf, terminalDropOf } from './terminal-drag';
import { terminalGlyph } from './terminal-icons';
import { isShiftF10 } from './terminal-keys';
import { openTabMenu, terminalProjectLabel, terminalStatusLabel } from './terminal-menu';
import { moveLanded, TERMINAL_STORE } from './terminal-store';
import TerminalRename from './TerminalRename.vue';

// The vertical list of two or more terminals beside the active group (VS Code's terminal tabs list, terminalTabsList.ts),
// one row per pane in group order, resizable by its sash.
const props = defineProps<{
  api: DamoclesShellApi;
  platform: ShellPlatform;
  terminals: readonly TerminalInfo[];
  groups: readonly TerminalGroupInfo[];
  activeId: string | null;
  // main's Split Terminal key, which the row menu shows
  splitShortcut: string;
  widthRem: number;
  // px of the panel holding the list and the active terminal
  panelWidth: number;
}>();
const emit = defineEmits<{ select: [id: string]; kill: [id: string]; split: [id: string]; resize: [rem: number] }>();
const { t } = useI18n();
const store = inject(TERMINAL_STORE)!;

// rem the terminal itself keeps beside the list (the reference's 220px).
const TERMINAL_MIN_REM = 13.75;
// rem of the accent bar's inset from the row's top and bottom (the reference's 5px).
const BAR_INSET_REM = 0.3125;

const list = ref<HTMLElement | null>(null);
const dragRem = ref<number | null>(null);
const widthRem = computed(() => dragRem.value ?? props.widthRem);
const minPx = computed(() => remPx(TERMINAL_LIST_MIN_REM));
const maxPx = computed(() => Math.max(minPx.value, Math.min(remPx(TERMINAL_LIST_MAX_REM), props.panelWidth - remPx(TERMINAL_MIN_REM))));
const widthPx = computed(() => Math.min(Math.max(remPx(widthRem.value), minPx.value), maxPx.value));
// Each pane's place in its group, which a row of a multi-pane group draws as a tree and a screen reader hears.
const places = computed(() => {
  const out = new Map<string, { readonly index: number; readonly count: number; readonly groupId: string }>();
  for (const group of props.groups) group.paneIds.forEach((id, index) => out.set(id, { index, count: group.paneIds.length, groupId: group.id }));
  return out;
});
const activeGroupId = computed(() => (props.activeId === null ? undefined : places.value.get(props.activeId)?.groupId));

// VS Code's prefixes: ┌ on a group's first pane, ├ between, └ on its last.
function treeOf(id: string): 'first' | 'middle' | 'last' | null {
  const place = places.value.get(id);
  if (!place || place.count < 2) return null;
  return place.index === 0 ? 'first' : place.index === place.count - 1 ? 'last' : 'middle';
}

const spansProjects = computed(() => new Set(props.terminals.map((terminal) => terminal.projectKey)).size > 1);

function onResize(px: number): void {
  dragRem.value = px / remPx(1);
}

// The dragged width holds until main publishes the width it stored, so the list never snaps back in between.
function onCommit(): void {
  if (dragRem.value !== null) emit('resize', dragRem.value);
}
watch(() => props.widthRem, () => {
  dragRem.value = null;
});

function resetWidth(): void {
  dragRem.value = TERMINAL_LIST_DEFAULT_REM;
  emit('resize', TERMINAL_LIST_DEFAULT_REM);
}

// The active row by its own attribute, never by position: a killed row stays in the list while it leaves.
const ROW = '[data-terminal-row]:not(.terminal-row-leave-active)';
const activeIndex = computed(() => props.terminals.findIndex((terminal) => terminal.id === props.activeId));
const { box, animate, measure } = useSlidingIndicator(list, ROW, activeIndex);
watch(() => props.terminals.map((terminal) => terminal.id).join('\n'), () => void nextTick(measure));
const { width: listWidth } = useElementSize(list);
watch(listWidth, () => void nextTick(measure));
// The reference's active row: a hover-tinted box with a 2px accent bar inset at its left edge; both slide by transform.
const barBox = shallowRef<IndicatorBox | null>(null);
watch(box, (row) => {
  const inset = remPx(BAR_INSET_REM);
  barBox.value = row ? { x: row.x, y: row.y + inset, width: remPx(0.125), height: Math.max(0, row.height - 2 * inset) } : null;
});

function rowElement(id: string | undefined): HTMLElement | null {
  return id === undefined ? null : list.value?.querySelector<HTMLElement>(`[data-terminal-row][data-terminal-id="${CSS.escape(id)}"]`) ?? null;
}

function openMenu(terminal: TerminalInfo, anchor: { x: number; y: number; width: number; height: number }): void {
  void openTabMenu({ api: props.api, store, t, platform: props.platform }, terminal, { panes: places.value.get(terminal.id)?.count ?? 0, shortcut: props.splitShortcut }, anchor);
}

// By layout offsets rather than scrollIntoView, which would measure a moved row where its slide's transform still holds it.
function revealRow(row: HTMLElement): void {
  const scroller = list.value;
  if (!scroller) return;
  const top = row.offsetTop;
  const bottom = top + row.offsetHeight;
  const next = top < scroller.scrollTop ? top : bottom > scroller.scrollTop + scroller.clientHeight ? bottom - scroller.clientHeight : null;
  if (next !== null) scroller.scrollTo({ top: next, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
}

// A move reorders the rows in the DOM, which takes focus from a moved row; the row the keyboard stood on gets it back.
watch(() => props.terminals.map((terminal) => terminal.id).join('\n'), () => {
  const focused = document.activeElement;
  const id = focused instanceof HTMLElement && focused.matches('[data-terminal-row]') && list.value?.contains(focused) ? focused.dataset.terminalId : undefined;
  if (id !== undefined) {
    void nextTick(() => {
      const element = rowElement(id);
      if (!element) return;
      if (document.activeElement !== element) element.focus({ preventScroll: true });
      revealRow(element);
    });
  }
}, { flush: 'pre' });

function onContextMenu(event: MouseEvent, terminal: TerminalInfo): void {
  event.preventDefault();
  openMenu(terminal, { x: event.clientX, y: event.clientY, width: 0, height: 0 });
}

// Arrow keys move focus along the list (roving tabindex); Enter or Space shows the terminal, Delete kills it, F2 renames
// it and Shift+F10 opens its menu under the row. The menu key reaches onContextMenu as the browser's contextmenu event.
function onKeydown(event: KeyboardEvent, index: number, terminal: TerminalInfo): void {
  const count = props.terminals.length;
  // Alt+Up and Alt+Down move the row (VS Code's list has no key for it; the Projects list uses these).
  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    const delta = event.key === 'ArrowUp' ? -1 : 1;
    if (index + delta >= 0 && index + delta < count) void store.move({ kind: 'step', id: terminal.id, delta });
    event.preventDefault();
    return;
  }
  const target = ({ ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: count - 1 } as Record<string, number>)[event.key];
  if (target !== undefined) rowElement(props.terminals[(target + count) % count]?.id)?.focus();
  else if (event.key === 'Enter' || event.key === ' ') emit('select', terminal.id);
  else if (event.key === 'Delete') emit('kill', terminal.id);
  else if (event.key === 'F2' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) store.startRename(terminal.id, 'tab');
  else if (isShiftF10(event)) {
    const row = (event.currentTarget as HTMLElement).getBoundingClientRect();
    openMenu(terminal, { x: row.left, y: row.top, width: row.width, height: row.height });
  } else return;
  event.preventDefault();
}

// Native drag and drop (VS Code's TerminalTabsDragAndDrop): a row dropped on another row's upper or lower half moves before or
// after it, below the last row it leaves its group for one of its own at the end. The rows slide aside to open a gap where it
// lands: beside the target row within its own group, else at the edge of the target's group, which the dragged row's whole
// group moves past as one block.
type ListDrop = { readonly kind: 'reorder'; readonly target: string; readonly side: TerminalDropSide } | { readonly kind: 'detach' };
// y: px from the top of the list's content where the gap opens; drop null: the gap stands at the dragged row's own place
interface ListGap {
  readonly y: number;
  readonly drop: ListDrop | null;
}
const dropGap = shallowRef<ListGap | null>(null);
// the row dropped here, which waits in its gap until main's arrangement or a refusal settles its move
const dropped = shallowRef<string | null>(null);
const movingId = computed(() => draggedTerminal.value ?? dropped.value ?? endDropped.value);

const sameDrop = (a: ListDrop | null, b: ListDrop | null): boolean =>
  a === b || (a !== null && b !== null && a.kind === b.kind && (a.kind === 'detach' || (b.kind === 'reorder' && a.target === b.target && a.side === b.side)));

function rowsInOrder(): HTMLElement[] {
  return [...(list.value?.querySelectorAll<HTMLElement>(ROW) ?? [])];
}

// Px from the top of the list's content, where the rows' layout offsets count from, so a row's slide never moves what is under
// the pointer.
function contentY(clientY: number): number {
  const scroller = list.value;
  return scroller ? clientY - scroller.getBoundingClientRect().top - scroller.clientTop + scroller.scrollTop : clientY;
}

// The row at content px y, or null below the last row.
function rowAt(rows: readonly HTMLElement[], y: number): HTMLElement | null {
  const last = rows.at(-1);
  if (!last || y >= last.offsetTop + last.offsetHeight) return null;
  return rows.find((candidate) => y < candidate.offsetTop + candidate.offsetHeight) ?? rows[0]!;
}

const endY = (rows: readonly HTMLElement[]): number => {
  const last = rows.at(-1);
  return last ? last.offsetTop + last.offsetHeight : 0;
};

// A drop null where it changes nothing (the dragged row's own row, the halves beside its own place, and below the rows for a
// terminal already alone at the end), its gap at the row's own place.
function dropAt(id: string, clientY: number): ListGap | null {
  const rows = rowsInOrder();
  if (rows.length === 0) return null;
  const y = contentY(clientY);
  const row = rowAt(rows, y);
  const own = (): ListGap | null => {
    const element = rowElement(id);
    return element ? { drop: null, y: element.offsetTop } : null;
  };
  if (!row) return moveLanded(store.state.value, { kind: 'detach', id }) ? own() : { drop: { kind: 'detach' }, y: endY(rows) };
  const target = row.dataset.terminalId!;
  const side = rowDropSide({ top: row.offsetTop, height: row.offsetHeight }, y);
  if (moveLanded(store.state.value, { kind: 'reorder', id, target, side })) return own();
  const targetGroup = places.value.get(target)?.groupId;
  const landing = targetGroup === places.value.get(id)?.groupId ? [target] : props.groups.find((group) => group.id === targetGroup)?.paneIds ?? [target];
  const edgeRow = rowElement(side === 'before' ? landing[0] : landing.at(-1)) ?? row;
  return { drop: { kind: 'reorder', target, side }, y: edgeRow.offsetTop + (side === 'before' ? 0 : edgeRow.offsetHeight) };
}

// Over the header strip, and once a terminal is dropped there or on the empty panel, the gap stands at the end of the list, where
// the terminal lands.
const shownGap = computed((): ListGap | null => dropGap.value ?? (panelEndDrop.value === 'header' || endDropped.value !== null ? { y: endY(rowsInOrder()), drop: { kind: 'detach' } } : null));

// The terminals a drop moves: the dragged one, or its whole group when it lands beside another group.
function movedBy(id: string, drop: ListDrop): readonly string[] {
  const group = places.value.get(id)?.groupId;
  if (drop.kind === 'detach' || places.value.get(drop.target)?.groupId === group) return [id];
  return props.groups.find((candidate) => candidate.id === group)?.paneIds ?? [id];
}

// Each row's px down while a gap shows: the rows a drop moves sit in the gap, and the rows between their place and it slide
// aside by their height; a terminal from outside the list opens a gap one row tall. A gap at the row's own place moves none.
const gapShifts = computed((): ReadonlyMap<string, number> => {
  const shown = shownGap.value;
  const id = movingId.value;
  if (!shown?.drop || id === null) return new Map();
  const { y } = shown;
  const rows = rowsInOrder();
  const moved = movedBy(id, shown.drop);
  const block = rows.filter((row) => moved.includes(row.dataset.terminalId!));
  const top = block[0]?.offsetTop;
  const size = block.length > 0 ? block.reduce((sum, row) => sum + row.offsetHeight, 0) : rows[0]?.offsetHeight ?? 0;
  return new Map(rows.map((row) => {
    if (top !== undefined && moved.includes(row.dataset.terminalId!)) return [row.dataset.terminalId!, (top < y ? y - size : y) - top];
    return [row.dataset.terminalId!, (row.offsetTop >= y ? size : 0) - (top !== undefined && row.offsetTop > top ? size : 0)];
  }));
});
const gapStyle = (id: string): Record<string, string> | undefined => (gapShifts.value.get(id) ? { transform: `translateY(${gapShifts.value.get(id)}px)` } : undefined);

// The rows take motion.css's t-gap-move while a gap shows, and until they slid home after it closes.
const gapSliding = ref(false);
let slideTimer: ReturnType<typeof setTimeout> | undefined;
watch(shownGap, (shown) => {
  clearTimeout(slideTimer);
  if (shown) gapSliding.value = !prefersReducedMotion();
  else if (gapSliding.value) slideTimer = setTimeout(() => (gapSliding.value = false), GAP_SLIDE_MS);
});
onBeforeUnmount(() => clearTimeout(slideTimer));

// The dropped row's gap closes: on main's arrangement, which places every row where the gap drew it, with no slide; on a
// move that does not land, the rows sliding home.
function release(settled: boolean): void {
  dropped.value = null;
  endDropped.value = null;
  dropGap.value = null;
  if (!settled) return;
  clearTimeout(slideTimer);
  gapSliding.value = false;
}
// Before the rows render the new order, so the TransitionGroup measures them where the gap drew them.
watch(() => props.groups.map((group) => group.paneIds.join(' ')).join('|'), () => {
  if (dropped.value !== null || endDropped.value !== null) release(true);
}, { flush: 'pre' });

// The active row's marks move with it, and leave with it while the drag image stands for it.
function withGap(shown: IndicatorBox | null): IndicatorBox | null {
  const id = props.activeId;
  if (!shown || id === null) return shown;
  if (shownGap.value && movingId.value === id) return null;
  const shift = gapShifts.value.get(id) ?? 0;
  return shift ? { ...shown, y: shown.y + shift } : shown;
}

// Hovering a row during a drag shows its terminal after a moment, so a pane of another group can take the drop (VS Code's 500 ms).
const REVEAL_MS = 500;
let revealTimer: ReturnType<typeof setTimeout> | undefined;
let revealTarget: string | undefined;

function stopReveal(): void {
  clearTimeout(revealTimer);
  revealTimer = undefined;
  revealTarget = undefined;
}
onBeforeUnmount(stopReveal);

function onDragStart(event: DragEvent, terminal: TerminalInfo): void {
  if (dropped.value !== null) release(false);
  startTerminalDrag(event, terminal.id);
}

// A row dropped here keeps its gap past the drag's end.
function onDragEnd(): void {
  endTerminalDrag();
  if (dropped.value === null) dropGap.value = null;
  stopReveal();
}

// A gap equal to the one shown keeps that one, so the rows are not drawn again.
function showGap(next: ListGap | null): void {
  const now = dropGap.value;
  if (now && next && now.y === next.y && sameDrop(now.drop, next.drop)) return;
  dropGap.value = next;
}

// The area below the rows is a part of the panel's end target; a drop that changes nothing is not taken.
function onListDragOver(event: DragEvent): void {
  const id = terminalDragOf(event);
  if (id === null) return;
  const at = dropAt(id, event.clientY);
  showGap(at);
  if (at?.drop) {
    event.preventDefault();
    event.dataTransfer!.dropEffect = 'move';
  }
  if (at?.drop?.kind === 'detach') panelEndDrop.value = 'list';
  else leavePanelEnd('list');
  const under = rowAt(rowsInOrder(), contentY(event.clientY))?.dataset.terminalId;
  const hovered = under === id ? undefined : under;
  if (hovered === revealTarget) return;
  stopReveal();
  if (hovered === undefined || hovered === props.activeId) return;
  revealTarget = hovered;
  revealTimer = setTimeout(() => {
    revealTimer = undefined;
    props.api.terminal.select(hovered);
  }, REVEAL_MS);
}

function onListDragLeave(event: DragEvent): void {
  if (list.value?.contains(event.relatedTarget as Node | null)) return;
  dropGap.value = null;
  leavePanelEnd('list');
  stopReveal();
}

// The dropped row waits in its gap until main's next arrangement, or a move that does not land, settles it.
function onListDrop(event: DragEvent): void {
  stopReveal();
  const id = terminalDropOf(event);
  if (id === null) {
    dropGap.value = null;
    return;
  }
  event.preventDefault();
  const at = dropAt(id, event.clientY);
  const drop = at?.drop;
  if (drop) {
    showGap(at);
    dropped.value = id;
  } else dropGap.value = null;
  endTerminalDrag();
  if (!drop) return;
  void store.move(drop.kind === 'detach' ? { kind: 'detach', id } : { kind: 'reorder', id, target: drop.target, side: drop.side }).then((landed) => {
    if (!landed && dropped.value === id) release(false);
  });
}

// Main's computed title, the working directory's folder when it is not the project's, and the project.
const rowTitle = (terminal: TerminalInfo): string => [terminal.title, terminal.description, terminalProjectLabel(terminal, t)].filter((part) => part).join(' · ');

// VS Code's splitTerminalAriaLabel: a pane of a multi-pane group says where it sits.
function splitLabel(id: string): string {
  const place = places.value.get(id);
  return place && place.count > 1 ? t('terminal.split.position', { index: place.index + 1, count: place.count }) : '';
}

// role="tab" makes a row's content presentational, so the row names itself without its buttons' labels.
const tabLabel = (terminal: TerminalInfo): string => [terminal.title, terminal.description, spansProjects.value ? terminalProjectLabel(terminal, t) : '', splitLabel(terminal.id), terminalStatusLabel(terminal, t)].filter((part) => part).join(', ');
</script>

<template>
  <div
    data-testid="terminal-list"
    class="relative flex shrink-0 flex-col border-l border-(--d-border) bg-(--d-pane-terminal-header)"
    :style="{ width: `${widthPx}px` }"
  >
    <Sash
      orientation="vertical"
      data-testid="terminal-list-sash"
      class="absolute inset-y-0 -left-[0.15625rem] w-1.25"
      :label="t('terminal.resizeList')"
      :title="t('terminal.resizeListHint')"
      :value="widthPx"
      :min="minPx"
      :max="maxPx"
      @resize="onResize"
      @commit="onCommit"
      @dblclick="resetWidth"
    />
    <!-- The list, not the root with its resize sash, is the terminalChrome scope root. -->
    <div
      ref="list"
      role="tablist"
      data-theme-scope="terminalChrome"
      aria-orientation="vertical"
      :aria-label="t('terminal.listLabel')"
      :data-drop="panelEndDrop ? 'true' : undefined"
      class="terminal-list relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-1"
      @dragenter="onListDragOver"
      @dragover="onListDragOver"
      @dragleave="onListDragLeave"
      @drop="onListDrop"
    >
      <SlidingIndicator
        class="[--tone:var(--d-hover)]"
        :box="withGap(box)"
        :radius="6"
        :animate="animate"
        variant="soft"
      />
      <SlidingIndicator
        class="[--tone:var(--d-accent-fill)]"
        data-testid="terminal-list-indicator"
        :box="withGap(barBox)"
        :radius="1"
        :animate="animate"
      />
      <TransitionGroup name="terminal-row">
        <!-- A vertical tab row: no shadcn part draws a tab with a status mark and a hover-revealed kill button. -->
        <div
          v-for="(terminal, index) in terminals"
          :id="`terminal-row-${terminal.id}`"
          :key="terminal.id"
          data-terminal-row
          data-testid="terminal-row"
          :data-terminal-id="terminal.id"
          :data-status="terminal.status"
          :data-active="terminal.id === activeId ? '' : undefined"
          role="tab"
          :aria-selected="terminal.id === activeId"
          :aria-controls="`terminal-panel-${terminal.id}`"
          :aria-label="tabLabel(terminal)"
          aria-keyshortcuts="Delete F2 Shift+F10 Alt+ArrowUp Alt+ArrowDown"
          :tabindex="terminal.id === activeId || (activeIndex < 0 && index === 0) ? 0 : -1"
          :title="rowTitle(terminal)"
          :draggable="store.renaming.value?.id !== terminal.id"
          :data-dragging="draggedTerminal === terminal.id ? 'true' : undefined"
          :data-lifted="shownGap && movingId === terminal.id ? 'true' : undefined"
          class="terminal-row group/row relative flex h-6.5 items-center gap-1.75 rounded-md pr-1 pl-3 focus-visible:outline-hidden select-none"
          :class="[terminal.id === activeId ? 'text-(--d-text)' : 'text-(--d-muted) hover:bg-[color-mix(in_srgb,var(--d-hover)_55%,transparent)] hover:text-(--d-text)', { 't-gap-move': gapSliding }]"
          :style="gapStyle(terminal.id)"
          @click="emit('select', terminal.id)"
          @keydown="onKeydown($event, index, terminal)"
          @contextmenu="onContextMenu($event, terminal)"
          @dragstart="onDragStart($event, terminal)"
          @dragend="onDragEnd"
        >
          <span
            v-if="treeOf(terminal.id)"
            aria-hidden="true"
            data-testid="terminal-row-tree"
            :data-tree="treeOf(terminal.id)"
            class="terminal-tree absolute inset-y-0 left-1.5 w-1"
            :class="places.get(terminal.id)?.groupId === activeGroupId ? 'text-(--d-muted)' : 'text-(--d-faint)'"
          >
            <span
              class="absolute left-0 w-px bg-current"
              :class="{ first: 'top-1/2 bottom-0', middle: 'inset-y-0', last: 'top-0 bottom-1/2' }[treeOf(terminal.id)!]"
            />
            <span class="absolute top-1/2 left-0 h-px w-full bg-current" />
          </span>
          <span class="relative flex size-3.25 shrink-0 items-center justify-center">
            <LoaderCircle
              v-if="terminal.status === 'starting' || terminal.status === 'reconnecting'"
              aria-hidden="true"
              class="d-spinning size-3.25 text-(--d-muted)"
            />
            <component
              :is="terminalGlyph(terminal).icon"
              v-else
              aria-hidden="true"
              data-testid="terminal-row-icon"
              :data-glyph="terminal.customIcon ?? terminal.icon"
              :data-color="terminal.color ?? undefined"
              class="terminal-glyph size-3.25 mask-[radial-gradient(circle_at_right_--spacing(0.25)_bottom_--spacing(0.25),transparent_calc(var(--spacing)*0.75+0.09375rem),black_calc(var(--spacing)*0.75+0.125rem))]"
              :style="{ color: terminalGlyph(terminal).color }"
            />
            <!-- The glyph's mask cuts a hole at the dot's center, its radius plus a 1.5px gap, so the dot reads on any row background. -->
            <span
              v-if="terminal.status !== 'starting' && terminal.status !== 'reconnecting'"
              aria-hidden="true"
              data-testid="terminal-row-status"
              class="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full"
              :class="terminal.status === 'running' ? 'bg-(--d-success-fill)' : terminal.status === 'notResponding' ? 'bg-(--d-warning-fill)' : terminal.exitCode === 0 ? 'bg-(--d-faint-fill)' : 'bg-(--d-danger-fill)'"
            />
          </span>
          <TerminalRename
            v-if="store.renaming.value?.id === terminal.id"
            :api="api"
            :terminal="terminal"
            class="text-xs"
            @done="rowElement(terminal.id)?.focus()"
          />
          <span
            v-else
            data-testid="terminal-row-title"
            class="min-w-0 flex-1 truncate text-xs"
          >{{ terminal.title }}</span>
          <span
            v-if="terminal.description"
            data-testid="terminal-row-description"
            class="max-w-[40%] shrink-0 truncate text-10.5 text-(--d-muted)"
          >{{ terminal.description }}</span>
          <span
            v-if="splitLabel(terminal.id)"
            class="sr-only"
            data-testid="terminal-row-split"
          >{{ splitLabel(terminal.id) }}</span>
          <span class="sr-only">{{ terminalStatusLabel(terminal, t) }}</span>
          <span
            v-if="spansProjects"
            data-testid="terminal-row-project"
            class="max-w-17 shrink-0 truncate font-mono text-10 text-(--d-faint-text)"
          >{{ terminalProjectLabel(terminal, t) }}</span>
          <Button
            variant="ghost"
            size="icon"
            tabindex="-1"
            data-testid="terminal-row-split-button"
            class="terminal-row-action d-press size-4.5 shrink-0 rounded-5 text-(--d-faint) hover:bg-(--d-border2) hover:text-(--d-text) [&_svg]:size-2.75"
            :disabled="(places.get(terminal.id)?.count ?? 0) >= MAX_TERMINAL_GROUP_PANES"
            :aria-label="t('terminal.split.splitTitle', { title: terminal.title })"
            :title="t('terminal.split.splitHint', { shortcut: splitShortcut })"
            @click.stop="emit('split', terminal.id)"
          >
            <Columns2 aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            tabindex="-1"
            data-testid="terminal-row-kill"
            class="terminal-row-action d-press size-4.5 shrink-0 rounded-5 text-(--d-faint) hover:bg-(--d-border2) hover:text-(--d-text) [&_svg]:size-2.75"
            :aria-label="t('terminal.kill', { title: terminal.title })"
            :title="t('terminal.killTitle')"
            @click.stop="emit('kill', terminal.id)"
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      </TransitionGroup>
    </div>
  </div>
</template>
