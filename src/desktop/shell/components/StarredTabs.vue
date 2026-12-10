<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleAlert, LoaderCircle, Star, Unplug, X } from 'lucide-vue-next';
import type { DamoclesShellApi, ShellChat, ShellStarredChat } from '../../preload/shell-channels';
import type { ChatStatus } from '@shared/types/session';
import type { OverlayMenuItem, OverlayRect } from '../../preload/overlay-channels';
import { useOverflowStrip } from '@/composables/useOverflowStrip';
import OverflowSlider from '@/components/OverflowSlider.vue';
import { Button } from '@/components/ui/button';
import { CHAT_LIST_STORE } from '../chat-list-store';
import type { StarPlace } from './star-places';
import { moveItem } from '../layout/reorder';
import { usePointerReorder, type PointerDrag } from '../layout/usePointerReorder';
import { useReorderFeedback } from '../layout/useReorderFeedback';

/**
 * The starred chats of every project and host as quiet underline tabs above the chat: the open chat's tab bold over an accent
 * underline, × unstars. They reorder by drag, Ctrl+Shift+PageUp/PageDown or the tab menu; main owns the order.
 */
const props = defineProps<{
  api: Pick<DamoclesShellApi, 'selectChat' | 'setStarred' | 'moveStarred' | 'requestOverlay'>;
  // ShellState.starred
  starred: readonly ShellStarredChat[];
  // the selected project
  projectKey: string | undefined;
  selectedChatId: string | undefined;
  // by project key, the project's name and, for a project on a host, the host's
  places: ReadonlyMap<string, StarPlace>;
}>();
// leave: Delete unstarred the last tab, so focus needs a place outside the strip
const emit = defineEmits<{ leave: [] }>();
const { t } = useI18n();
const store = inject(CHAT_LIST_STORE, null);

// rem a tab keeps before the strip scrolls, which the tab's min-w-24 must equal, and the gap, which the row's gap-1 must equal
const TAB_MIN_REM = 6;
const TAB_GAP_REM = 0.25;

interface StarredTab {
  readonly id: string;
  readonly title: string;
  // absent while main knows no run state of the chat
  readonly status?: ChatStatus;
  // the project's name, for a chat of a project that is not selected
  readonly project?: string;
  readonly offline: boolean;
  // where the chat is and whether its host is connected, as text: the tooltip's lines after the title, and the description
  readonly details: readonly string[];
}

// A tab names its chat as the shown list does; a chat of another project, or one the list lacks, shows what main published.
const listed = computed((): ReadonlyMap<string, ShellChat> => {
  const list = store?.list.value;
  return list?.projectKey === props.projectKey && list ? new Map(list.chats.map((chat) => [chat.id, chat])) : new Map();
});
const tabs = computed((): StarredTab[] => props.starred.map((star) => {
  const chat = star.projectKey === props.projectKey ? listed.value.get(star.id) : undefined;
  const title = chat ? chat.title : star.title;
  const status = chat?.status ?? star.status;
  const host = props.places.get(star.projectKey)?.host ?? '';
  const elsewhere = star.projectKey !== props.projectKey ? props.places.get(star.projectKey) : undefined;
  return {
    id: star.id,
    title: title ? title : t('chats.newChat'),
    ...(status !== undefined ? { status } : {}),
    ...(elsewhere ? { project: elsewhere.project } : {}),
    offline: star.offline === true,
    details: [
      ...(elsewhere ? [elsewhere.host === undefined ? elsewhere.project : t('chats.starredTabs.place', { project: elsewhere.project, host: elsewhere.host })] : []),
      ...(star.offline ? [t('chats.starredTabs.offline', { host })] : []),
    ],
  };
}));
const order = computed(() => props.starred.map((star) => star.id));
const titleOf = (id: string): string => tabs.value.find((tab) => tab.id === id)?.title ?? '';

const strip = ref<HTMLElement | null>(null);
const content = ref<HTMLElement | null>(null);
const overflow = useOverflowStrip(strip, content);
const { fadeClass, onScroll, onWheel, onPointerEnter, onPointerLeave } = overflow;
// The row is never narrower than every tab at its minimum, so tabs shrink to it and the strip scrolls past it.
const rowMinWidth = computed(() => `calc(${tabs.value.length} * ${TAB_MIN_REM}rem + ${Math.max(0, tabs.value.length - 1)} * ${TAB_GAP_REM}rem)`);

function tabElement(id: string | undefined): HTMLElement | null {
  return id === undefined ? null : content.value?.querySelector<HTMLElement>(`[data-starred-tab][data-chat-id="${CSS.escape(id)}"]`) ?? null;
}

// The keyboard's tab: the one last focused while it is starred, else the open chat's, else the first.
const focusedId = ref<string | undefined>();
const rovingId = computed(() => {
  if (focusedId.value !== undefined && order.value.includes(focusedId.value)) return focusedId.value;
  return props.selectedChatId !== undefined && order.value.includes(props.selectedChatId) ? props.selectedChatId : order.value[0];
});

function focusTab(id: string | undefined): void {
  if (id === undefined) return;
  focusedId.value = id;
  const element = tabElement(id);
  element?.focus();
  element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

watch(() => props.selectedChatId, (id) => void nextTick(() => {
  tabElement(id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  overflow.measure();
}));

const { announcement, ...feedback } = useReorderFeedback({
  scroller: strip,
  axis: 'x',
  order: () => order.value,
  element: tabElement,
  nameOf: titleOf,
  // main publishes the saved order either way, after it answers
  move: (id, toIndex) => props.api.moveStarred(id, toIndex),
  announce: (name, position, count) => t('chats.starredTabs.moved', { name, position, count }),
});

const SETTLE = 'transition-transform duration-260 ease-(--ease-spring)';
const { line, onPointerDown, onClickCapture, onTransitionEnd, itemAttrs, clear } = usePointerReorder({
  container: strip,
  axis: 'x',
  slot: { kind: 'line' },
  pressed: (target) => {
    if (target.closest('[data-unstar]')) return undefined;
    const id = target.closest<HTMLElement>('[data-starred-tab]')?.dataset['chatId'];
    return id === undefined ? undefined : { id };
  },
  drop: (current: PointerDrag) => (moveItem(current.siblings, current.id, current.target) === current.siblings ? Promise.resolve(false) : feedback.move(current.id, current.target)),
  published: () => props.starred,
  settleClass: SETTLE,
});
// after useReorderFeedback's own pre-flush watch, which measures the tabs where the drag left them
watch(() => order.value.join('\n'), () => clear(), { flush: 'pre' });

function open(id: string): void {
  void props.api.selectChat(id);
}

// A Delete's unstar, whose focus waits for the state after main's answer: that state lacks the chat once main unstarred it.
let refocus: { readonly id: string; readonly neighbour: string | undefined; answered: boolean } | undefined;

// Read before the update removes the unstarred tab, which takes focus with it.
const focusInStrip = (): boolean => strip.value?.contains(document.activeElement) === true;

// inside: focus was in the strip before the update; else the user moved on meanwhile
function settleRefocus(inside: boolean): void {
  const pending = refocus;
  if (!pending?.answered) return;
  refocus = undefined;
  // main refused
  if (!inside || order.value.includes(pending.id)) return;
  if (pending.neighbour !== undefined && order.value.includes(pending.neighbour)) focusTab(pending.neighbour);
  else emit('leave');
}
watch(() => props.starred, () => {
  const inside = focusInStrip();
  void nextTick(() => settleRefocus(inside));
});
// The strip leaves with its last star, so its own watcher never sees the empty list.
onBeforeUnmount(() => {
  if (refocus !== undefined && focusInStrip()) emit('leave');
});

function unstar(id: string, withFocus: boolean): void {
  const at = order.value.indexOf(id);
  const pending = withFocus ? { id, neighbour: order.value[at + 1] ?? order.value[at - 1], answered: false } : undefined;
  refocus = pending;
  void props.api.setStarred(id, false).then(() => {
    if (pending === undefined || refocus !== pending) return;
    pending.answered = true;
    // the state can land before the answer, the tab and its focus gone with it
    if (!order.value.includes(id)) settleRefocus(focusInStrip() || document.activeElement === document.body);
  });
}

async function openMenu(id: string, anchor: OverlayRect): Promise<void> {
  const at = order.value.indexOf(id);
  const items: OverlayMenuItem[] = [
    { kind: 'item', id: 'open', label: t('chats.starredTabs.open'), icon: 'message-square' },
    { kind: 'separator' },
    { kind: 'item', id: 'moveLeft', label: t('chats.starredTabs.moveLeft'), disabled: at <= 0 },
    { kind: 'item', id: 'moveRight', label: t('chats.starredTabs.moveRight'), disabled: at === order.value.length - 1 },
    { kind: 'separator' },
    { kind: 'item', id: 'unstar', label: t('chats.starredTabs.unstar'), icon: 'star-off' },
  ];
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('chats.starredTabs.menuLabel', { title: titleOf(id) }), anchor, items });
  if (answer.kind !== 'menu') return;
  if (answer.itemId === 'open') open(id);
  else if (answer.itemId === 'moveLeft') feedback.step(id, -1);
  else if (answer.itemId === 'moveRight') feedback.step(id, 1);
  else if (answer.itemId === 'unstar') unstar(id, false);
}

const rectOf = (element: HTMLElement): OverlayRect => {
  const rect = element.getBoundingClientRect();
  return { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height };
};

function onKeydown(event: KeyboardEvent, id: string): void {
  // taken at either end too, so the menu's Move Tab accelerator never moves an editor tab instead
  if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && (event.key === 'PageUp' || event.key === 'PageDown')) {
    event.preventDefault();
    feedback.step(id, event.key === 'PageUp' ? -1 : 1);
    return;
  }
  const ids = order.value;
  const at = ids.indexOf(id);
  const target = ({ ArrowLeft: ids[(at - 1 + ids.length) % ids.length], ArrowRight: ids[(at + 1) % ids.length], Home: ids[0], End: ids.at(-1) } as Record<string, string | undefined>)[event.key];
  if (target !== undefined) {
    event.preventDefault();
    focusTab(target);
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    open(id);
  } else if (event.key === 'Delete') {
    event.preventDefault();
    unstar(id, true);
  } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    event.preventDefault();
    void openMenu(id, rectOf(event.currentTarget as HTMLElement));
  }
}

function onContextMenu(event: MouseEvent, id: string): void {
  event.preventDefault();
  void openMenu(id, { x: event.clientX, y: event.clientY, width: 0, height: 0 });
}

const KEYS = 'Enter Delete Shift+F10 Control+Shift+PageUp Control+Shift+PageDown';
</script>

<template>
  <div
    class="flex h-9 shrink-0 items-stretch gap-1.5 border-b border-(--d-border) ps-3 pe-2"
    data-testid="starred-tabs"
  >
    <span
      aria-hidden="true"
      class="flex w-5 shrink-0 items-center justify-center text-(--d-warning-text)"
    >
      <Star class="size-3 fill-current" />
    </span>
    <div
      class="relative flex min-w-0 flex-1"
      @pointerenter="onPointerEnter"
      @pointerleave="onPointerLeave"
    >
      <div
        ref="strip"
        role="tablist"
        :aria-label="t('chats.starredTabs.label')"
        class="d-overflow-strip relative flex min-w-0 flex-1 overflow-x-auto overflow-y-hidden"
        :class="fadeClass"
        data-testid="starred-tab-strip"
        @wheel="onWheel"
        @scroll="onScroll"
        @pointerdown="onPointerDown"
        @click.capture="onClickCapture"
        @transitionend="onTransitionEnd"
      >
        <div
          ref="content"
          class="flex w-full shrink-0 items-stretch gap-1"
          :style="{ minWidth: rowMinWidth }"
        >
          <div
            v-for="tab in tabs"
            :key="tab.id"
            v-bind="itemAttrs(tab.id)"
            role="tab"
            data-starred-tab
            data-testid="starred-tab"
            :data-chat-id="tab.id"
            :data-current="tab.id === selectedChatId || undefined"
            :data-chat-state="tab.status"
            :data-offline="tab.offline || undefined"
            :data-elsewhere="tab.project !== undefined || undefined"
            :aria-selected="tab.id === selectedChatId"
            :aria-keyshortcuts="KEYS"
            :aria-description="tab.details.length > 0 ? tab.details.join(', ') : undefined"
            :tabindex="tab.id === rovingId ? 0 : -1"
            :title="[tab.title, ...tab.details].join('\n')"
            class="group/tab relative flex max-w-52 min-w-24 flex-[0_1_auto] cursor-pointer items-center gap-1 ps-2 pe-1 text-12 focus-visible:outline-hidden select-none after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-sm focus-visible:shadow-[inset_0_0_0_1px_var(--d-accent-fill)] data-dragging:z-5 data-dragging:bg-(--d-pane-chat)"
            :class="tab.id === selectedChatId ? 'font-semibold text-(--d-text) after:bg-(--d-accent-fill)' : [tab.offline ? 'text-(--d-faint-text)' : 'text-(--d-muted)', 'hover:text-(--d-text) hover:after:bg-(--d-border2)']"
            @click="open(tab.id)"
            @focus="focusedId = tab.id"
            @keydown="onKeydown($event, tab.id)"
            @contextmenu="onContextMenu($event, tab.id)"
          >
            <Unplug
              v-if="tab.offline"
              aria-hidden="true"
              data-testid="starred-tab-offline"
              class="size-3 shrink-0"
            />
            <CircleAlert
              v-else-if="tab.status === 'waiting'"
              aria-hidden="true"
              class="size-3 shrink-0 d-pulsing text-(--d-warning)"
            />
            <LoaderCircle
              v-else-if="tab.status === 'running'"
              aria-hidden="true"
              class="size-3 shrink-0 d-spinning text-(--d-accent)"
            />
            <span
              class="min-w-0 truncate"
              :class="tab.project !== undefined ? 'flex-[0_1_auto]' : 'flex-1'"
              data-testid="starred-tab-title"
            >{{ tab.title }}</span>
            <!-- shrinks first, so the title keeps its room; the description names the place for a screen reader -->
            <span
              v-if="tab.project !== undefined"
              aria-hidden="true"
              data-testid="starred-tab-project"
              class="min-w-0 flex-[1_999_auto] truncate text-11 font-normal text-(--d-faint-text)"
            >{{ tab.project }}</span>
            <span
              v-if="tab.status === 'running' || tab.status === 'waiting'"
              class="sr-only"
            >, {{ tab.status === 'running' ? t('chats.running') : t('chats.needsYou') }}</span>
            <!-- A mouse shortcut out of the Tab order; the keyboard unstars with Delete or the tab menu. -->
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              tabindex="-1"
              aria-hidden="true"
              data-unstar
              data-testid="starred-tab-unstar"
              class="size-4.5 shrink-0 rounded-5 text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3"
              :class="tab.id === selectedChatId ? '' : 'opacity-0 group-hover/tab:opacity-100 group-focus-visible/tab:opacity-100'"
              :title="t('chats.starredTabs.unstarTitle', { title: tab.title })"
              @click.stop="unstar(tab.id, false)"
            >
              <X class="size-3" />
            </Button>
          </div>
        </div>
        <div
          v-if="line !== null"
          aria-hidden="true"
          data-testid="starred-tab-drop-line"
          class="pointer-events-none absolute inset-y-1 z-6 w-0.5 -translate-x-1/2 rounded-full bg-(--d-accent-fill)"
          :style="{ left: `${line}px` }"
        />
      </div>
      <OverflowSlider
        :strip="overflow"
        data-testid="starred-tab-scrollbar"
      />
    </div>
    <p
      class="sr-only"
      aria-live="polite"
      data-testid="starred-tab-announcement"
    >
      {{ announcement }}
    </p>
  </div>
</template>
