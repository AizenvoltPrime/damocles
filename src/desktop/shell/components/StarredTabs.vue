<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Star } from 'lucide-vue-next';
import type { DamoclesShellApi, ShellChat, ShellStarredChat, ShellStarredGroup, StarredEdit } from '../../preload/shell-channels';
import { MAX_CONFIRM_DETAIL_LINES, type OverlayMenuItem, type OverlayRect } from '../../preload/overlay-channels';
import { tagColorLook, type TagColor } from '@shared/tag-colors';
import { useOverflowStrip } from '@/composables/useOverflowStrip';
import { remPx, spacedRemPx } from '@/composables/useRemPx';
import OverflowSlider from '@/components/OverflowSlider.vue';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import { CHAT_LIST_STORE } from '../chat-list-store';
import type { StarPlace } from './star-places';
import { chatName } from './chat-title';
import { mirrored, runsBackward } from '../layout/reorder';
import { usePointerReorder, type PointerDrag } from '../layout/usePointerReorder';
import { useReorderFeedback } from '../layout/useReorderFeedback';
import StarredGroupChip from './StarredGroupChip.vue';
import StarredTab from './StarredTab.vue';
import { chipName, groupKey, groupMove, groupName, hiddenStatus, rovingKeys, shownTabIds, stripUnits, tabKey, tabMove, type StarredTabView, type StripUnit } from './starred-strip';
import { clipUnder, draggedSpan, gapStart, holdStep, landingEdit, landingGroup, landStep, MERGE_HOLD_MS, shiftMap, startLanding, type DragModel, type DragSpan, type DragUnit, type Hold, type Landing } from './starred-drag';
import { FLARE_REM } from './tab-contour';

/**
 * The starred chats of every project and host as tabs above the chat, on the chat pane's ground: the open chat's tab is raised
 * in the chat header's color, so it and the header read as one surface, and flat tabs sit between thin separators. × unstars.
 * Groups lead their tabs with a chip in their tone and run their line under them; a chip collapses its group. Tabs and
 * groups reorder by drag, Ctrl+Shift+PageUp/PageDown or their menus; main owns the order and the groups. A dragged tab is drawn
 * raised, its neighbours sliding aside, and its drag opens its chat unless its host is offline; a chip drags its whole group, and
 * holding a tab over a loose one makes a group of the two (starred-drag.ts). The root is a chatChrome
 * scope root.
 */
const props = defineProps<{
  api: Pick<DamoclesShellApi, 'selectChat' | 'setStarred' | 'editStarred' | 'requestOverlay'>;
  // ShellState.starred
  starred: readonly ShellStarredChat[];
  // ShellState.starredGroups
  groups: readonly ShellStarredGroup[];
  // ShellState.nextGroupTone, the tone a hold to group makes its group in
  nextGroupTone: TagColor;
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

// --spacing units a tab keeps before the strip scrolls, which StarredTab's min-w-24 must equal, and the row's padding, which its
// px-2.5 must equal: room for the raised first or last tab's flares inside the strip's clip
const TAB_MIN = 24;
const ROW_PAD = 2.5;
// --spacing units a group adds at the least: an unnamed chip's h-5.5 width, its me-3 and the group's mx-1
const GROUP_MIN = 10.5;
// ms of motion.css's d-fold-out, which a collapsing group's tabs play before main hides them
const FOLD_OUT_MS = 180;
// ms of motion.css's d-fold-in
const FOLD_IN_MS = 220;
// rem between the strip's bottom edge and a menu or the group editor, which so never covers the group line or a raised tab
const OVERLAY_GAP_REM = 0.125;
// rem of a group box's margin on each side, its mx-1, and after another group's box, its ms-3.5, at density 1
const GROUP_MARGIN_REM = 0.25;
const GROUP_AFTER_GROUP_REM = 0.875;

// the chat open when a drag's start opened another, kept beside its collapsed chip until the drag ends, so the strip holds still
const keptOpen = ref<string | undefined>();
const units = computed((): StripUnit[] => stripUnits(props.starred, props.groups, props.selectedChatId, keptOpen.value));
const groupUnits = computed(() => units.value.filter((unit): unit is Extract<StripUnit, { kind: 'group' }> => unit.kind === 'group'));
const groupOfTab = computed(() => new Map(groupUnits.value.flatMap((unit) => unit.members.map((id) => [id, unit.group] as const))));
const shownIds = computed(() => shownTabIds(units.value));
const keys = computed(() => rovingKeys(units.value));
const nameOfGroup = (group: ShellStarredGroup): string => groupName(group, t);

// A tab names its chat as the shown list does; a chat of another project, or one the list lacks, shows what main published.
const listed = computed((): ReadonlyMap<string, ShellChat> => {
  const list = store?.list.value;
  return list?.projectKey === props.projectKey && list ? new Map(list.chats.map((chat) => [chat.id, chat])) : new Map();
});
const tabs = computed((): ReadonlyMap<string, StarredTabView> => new Map(props.starred.map((star) => {
  const chat = star.projectKey === props.projectKey ? listed.value.get(star.id) : undefined;
  const status = chat?.status ?? star.status;
  const host = props.places.get(star.projectKey)?.host ?? '';
  const elsewhere = star.projectKey !== props.projectKey ? props.places.get(star.projectKey) : undefined;
  const group = groupOfTab.value.get(star.id);
  const tab: StarredTabView = {
    id: star.id,
    title: chatName(chat ?? star, t),
    ...(status !== undefined ? { status } : {}),
    ...(elsewhere ? { project: elsewhere.project } : {}),
    offline: star.offline === true,
    draft: (chat ? chat.draft : star.draft) === true,
    details: [
      ...(group ? [t('chats.starredGroups.inGroup', { name: nameOfGroup(group) })] : []),
      ...(elsewhere ? [elsewhere.host === undefined ? elsewhere.project : t('chats.starredTabs.place', { project: elsewhere.project, host: elsewhere.host })] : []),
      ...(star.offline ? [t('chats.starredTabs.offline', { host })] : []),
    ],
  };
  return [star.id, tab];
})));
const tabOf = (id: string): StarredTabView => tabs.value.get(id)!;
const titleOf = (id: string): string => tabs.value.get(id)?.title ?? '';

const root = ref<HTMLElement | null>(null);
const strip = ref<HTMLElement | null>(null);
const content = ref<HTMLElement | null>(null);
const overflow = useOverflowStrip(strip, content);
const { fadeClass, onScroll, onWheel, onPointerEnter, onPointerLeave } = overflow;
// The row is never narrower than every tab at its minimum, so tabs shrink to it and the strip scrolls past it.
const rowMinWidth = computed(() => `calc(var(--spacing) * ${shownIds.value.length * TAB_MIN + groupUnits.value.length * GROUP_MIN + 2 * ROW_PAD})`);

function tabElement(id: string | undefined): HTMLElement | null {
  return id === undefined ? null : content.value?.querySelector<HTMLElement>(`[data-starred-tab][data-chat-id="${CSS.escape(id)}"]`) ?? null;
}

function boxElement(groupId: string): HTMLElement | null {
  return content.value?.querySelector<HTMLElement>(`[data-starred-group][data-group-id="${CSS.escape(groupId)}"]`) ?? null;
}

// What a drag moves: a tab by its chat id, or a group's box by its groupKey.
const dragElement = (id: string): HTMLElement | null => (id.startsWith('g:') ? boxElement(id.slice(2)) : tabElement(id));

function stopElement(key: string): HTMLElement | null {
  const id = key.slice(2);
  return key.startsWith('g:') ? content.value?.querySelector<HTMLElement>(`[data-starred-chip][data-group-id="${CSS.escape(id)}"]`) ?? null : tabElement(id);
}

// The keyboard's stop: the one last focused while it shows, else the open chat's tab, else the first.
const focusedKey = ref<string | undefined>();
const rovingKey = computed(() => {
  if (focusedKey.value !== undefined && keys.value.includes(focusedKey.value)) return focusedKey.value;
  const open = props.selectedChatId === undefined ? undefined : tabKey(props.selectedChatId);
  return open !== undefined && keys.value.includes(open) ? open : keys.value[0];
});

function focusStop(key: string | undefined): void {
  if (key === undefined) return;
  focusedKey.value = key;
  const element = stopElement(key);
  element?.focus();
  element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// a drag's start opens its tab's chat, and the drag scrolls the strip itself
watch(() => props.selectedChatId, (id) => void nextTick(() => {
  if (!drag.value?.started) tabElement(id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  overflow.measure();
}));

// a write that failed is a refusal to every caller
function save(edit: StarredEdit): Promise<boolean> {
  return props.api.editStarred(edit).then((result) => result.saved, (error: unknown) => {
    console.error('[shell] a starred edit failed', error);
    return false;
  });
}

// What the strip says for its own edit in place of the order's announcement: a tab joining or leaving a group, or a group's move.
// Main publishes its state after it answers, and publishes others for unrelated changes, so a note the order did not take is said
// at the first state whose placement differs from before the edit; it resolves at the answer, which a drop's settle waits on.
let note: { readonly text: string } | undefined;
const placement = computed(() => props.starred.map((star) => `${star.id}\u0000${star.groupId ?? ''}`).join('\u0001'));
// each returns whether it is done
const afterState: (() => boolean)[] = [];
// after the order's own announcement, which runs before the render
watch(placement, () => {
  const waiting = afterState.splice(0);
  afterState.push(...waiting.filter((each) => !each()));
}, { flush: 'post' });

async function announced(text: string, write: () => Promise<boolean>): Promise<boolean> {
  const own = { text };
  note = own;
  const before = placement.value;
  const saved = await write();
  const said = (): boolean => {
    if (note !== own) return true;
    if (saved && placement.value === before) return false;
    note = undefined;
    if (saved) say(text);
    return true;
  };
  if (!said()) afterState.push(said);
  return saved;
}

// the edit a key or menu move asks for, which feedback.move hands to its `move` so the announcement names the moved tab
let asked: StarredEdit | undefined;
const { announcement, ...feedback } = useReorderFeedback({
  scroller: strip,
  axis: 'x',
  order: () => shownIds.value,
  element: tabElement,
  nameOf: titleOf,
  // main publishes the saved order either way, after it answers
  move: () => {
    const edit = asked;
    asked = undefined;
    return edit ? save(edit) : Promise.resolve(false);
  },
  // a note of the strip's own is said whatever item the order names: a group's move names the tab it passed
  announce: (name, position, count) => {
    const text = note?.text ?? t('chats.starredTabs.moved', { name, position, count });
    note = undefined;
    return text;
  },
});

// emptied first, so the same words are announced again
function say(text: string): void {
  announcement.value = '';
  void nextTick(() => (announcement.value = text));
}

const SETTLE = 'transition-transform duration-260 ease-(--ease-spring)';

// The strip as a drag found it, which its landings are measured in; sign -1 in a right-to-left strip.
const dragModel = shallowRef<{ readonly model: DragModel; readonly sign: 1 | -1 } | undefined>();
let holdTimer: ReturnType<typeof setTimeout> | undefined;

function measureDrag(id: string): void {
  dragModel.value = undefined;
  const container = strip.value;
  if (!container) return;
  const sign = runsBackward(container, 'x') ? -1 : 1;
  let missing = false;
  const span = (element: HTMLElement | null): DragSpan => {
    if (!element) missing = true;
    const rect = element?.getBoundingClientRect() ?? new DOMRect();
    const along = sign < 0 ? mirrored(rect) : rect;
    return { start: along.left, size: along.width };
  };
  const drawn = units.value.map((unit): DragUnit => (unit.kind === 'tab'
    ? { kind: 'tab', id: unit.id, ...span(tabElement(unit.id)) }
    : {
      kind: 'group',
      id: unit.group.id,
      collapsed: unit.group.collapsed,
      ...span(boxElement(unit.group.id)),
      chip: span(stopElement(groupKey(unit.group.id))),
      tabs: unit.shown.map((each) => ({ id: each, ...span(tabElement(each)) })),
      members: unit.members,
    }));
  const group = id.startsWith('g:');
  const dragged = { kind: group ? 'group' as const : 'tab' as const, id: group ? id.slice(2) : id };
  if (missing || !dragElement(id)) return;
  dragModel.value = { model: { units: drawn, dragged, margins: { side: spacedRemPx(GROUP_MARGIN_REM), afterGroup: spacedRemPx(GROUP_AFTER_GROUP_REM) } }, sign };
}

// An armed hold says so; one still counting arms when its time is up, though the pointer rests.
function holdChanged(before: Hold | undefined, after: Hold): void {
  if (after.merge !== null && after.merge !== before?.merge) say(t('chats.starredGroups.releaseToGroup', { title: titleOf(after.merge) }));
  clearTimeout(holdTimer);
  if (after.hover === null || after.merge !== null) return;
  holdTimer = setTimeout(() => {
    const current = drag.value;
    const landing = current?.meta as Landing | undefined;
    if (!current?.started || current.phase !== 'dragging' || !landing) return;
    const hold = holdStep(landing.hold, landing.hold.hover, performance.now());
    if (hold !== landing.hold) current.meta = { ...landing, hold };
    // the timer can fire before performance.now() reads the time as up (whole-ms delays, a coarsened clock); it then counts on
    holdChanged(landing.hold, hold);
  }, Math.max(0, MERGE_HOLD_MS - (performance.now() - after.since)));
}

// The edit a drop asks main for, announced as a key's move is.
async function dropEdit(edit: StarredEdit): Promise<boolean> {
  if (edit.kind === 'newGroup') {
    const result = await props.api.editStarred(edit);
    // as Add to new group does, the editor opens on the group
    if (result.saved && result.groupId !== undefined) void openGroupEditor(result.groupId);
    return result.saved;
  }
  if (edit.kind === 'moveGroup') {
    const group = props.groups.find((each) => each.id === edit.groupId);
    return group ? announced(t('chats.starredGroups.groupMoved', { group: nameOfGroup(group) }), () => save(edit)) : save(edit);
  }
  return edit.kind === 'move' ? moveTab(edit) : false;
}

const { drag, onPointerDown, onClickCapture, clear } = usePointerReorder({
  container: strip,
  axis: 'x',
  slot: { kind: 'room', moveClass: 't-gap-move' },
  // every group box and shown tab
  items: () => units.value.flatMap((unit) => (unit.kind === 'tab' ? [unit.id] : [groupKey(unit.group.id), ...unit.shown]).flatMap((id) => {
    const element = dragElement(id);
    return element ? [{ id, rect: element.getBoundingClientRect() }] : [];
  })),
  pressed: (target) => {
    if (target.closest('[data-unstar]')) return undefined;
    const chip = target.closest<HTMLElement>('[data-starred-chip]')?.dataset['groupId'];
    if (chip !== undefined) return { id: groupKey(chip) };
    const id = target.closest<HTMLElement>('[data-starred-tab]')?.dataset['chatId'];
    return id === undefined ? undefined : { id };
  },
  // the strip draws and drops by the landing it keeps, not by an index among the items
  land: (current, point, dragged) => {
    const found = dragModel.value;
    if (!found) return { index: current.index };
    const before = current.meta as Landing | undefined;
    const landing = landStep(found.model, before ?? startLanding(found.model), { pointer: point.x, left: dragged.left, now: performance.now() });
    holdChanged(before?.hold, landing.hold);
    return { index: current.index, meta: landing };
  },
  drop: (current: PointerDrag) => {
    const found = dragModel.value;
    const landing = current.meta as Landing | undefined;
    const edit = found && landing ? landingEdit(found.model, landing) : undefined;
    if (!found || !landing || !edit) return Promise.resolve(false);
    // a move settles into its gap while main saves it
    if (landing.hold.merge === null && landing.onto === null) current.offset = gapStart(found.model, landing) - draggedSpan(found.model).start;
    return dropEdit(edit);
  },
  published: () => props.starred,
  settleClass: SETTLE,
  // as in Edge the dragged tab is the open one, while a chip opens nothing; an offline host's chat stays shut, so no connect
  // prompt starts mid-drag
  onStart: (current) => {
    measureDrag(current.id);
    if (current.id.startsWith('g:') || current.id === props.selectedChatId || !props.starred.some((star) => star.id === current.id && star.offline !== true)) return;
    keptOpen.value = props.selectedChatId;
    // keyboard focus stays in the shell, where Escape ends the drag
    void props.api.selectChat(current.id, { focus: false });
  },
});
watch(() => drag.value?.phase, (phase) => {
  if (phase === 'dragging') return;
  clearTimeout(holdTimer);
  if (phase !== undefined) return;
  dragModel.value = undefined;
  keptOpen.value = undefined;
});
onBeforeUnmount(() => clearTimeout(holdTimer));

// Each group's chats and shown tabs: a change ends a drag at once. After useReorderFeedback's own pre-flush watch, which
// measures the tabs where the drag left them.
const layoutKey = computed(() => units.value.map((unit) => (unit.kind === 'tab' ? unit.id : `${unit.group.id}[${unit.members.join(',')}|${unit.shown.join(',')}]`)).join('\n'));
watch(layoutKey, () => clear(), { flush: 'pre' });
const draggedId = computed(() => (drag.value?.started && drag.value.phase !== 'returning' ? drag.value.id : undefined));
const raised = (id: string): boolean => id === props.selectedChatId || id === draggedId.value;

// The drag's landing while it is drawn, and every tab's, chip's and box edge's shift for it in client px.
const landing = computed((): Landing | undefined => {
  const current = drag.value;
  return current?.started && current.phase !== 'returning' && dragModel.value ? (current.meta as Landing | undefined) : undefined;
});
const shifts = computed((): ReadonlyMap<string, number> => {
  const found = dragModel.value;
  const now = landing.value;
  return found && now ? new Map([...shiftMap(found.model, now)].map(([key, px]) => [key, found.sign * px])) : new Map();
});
const shift = (key: string): number => shifts.value.get(key) ?? 0;

/** A tab's or group box's drag attributes: its drag id, and while a drag runs, where it is drawn; `group`: a tab's box. */
function dragAttrs(id: string, group?: string): Record<string, unknown> {
  const current = drag.value;
  const found = dragModel.value;
  if (!current?.started || !found) return { 'data-drag-id': id };
  const base = group === undefined ? 0 : shift(groupKey(group));
  if (current.id === id) {
    const returning = current.phase === 'returning';
    return {
      'data-drag-id': id,
      'data-dragging': returning ? undefined : 'true',
      class: returning || (current.phase === 'committing' && !prefersReducedMotion()) ? SETTLE : undefined,
      style: { transform: returning ? '' : `translateX(${found.sign * current.offset - base}px)` },
    };
  }
  const px = shift(id.startsWith('g:') ? id : tabKey(id)) - base;
  return { 'data-drag-id': id, class: prefersReducedMotion() ? undefined : 't-gap-move', style: { transform: px ? `translateX(${px}px)` : '' } };
}

// A group's line reaching over a gap inside it, or short of a tab dragged out of it.
function lineEnd(groupId: string): Record<string, string> | undefined {
  // shift() is physical px, and --line-end an inset-inline-end
  const grow = (dragModel.value?.sign ?? 1) * (shift(`e:${groupId}`) - shift(groupKey(groupId)));
  return grow ? { '--line-end': `${-grow}px` } : undefined;
}

// A grouped tab's contour edge in px.
const GROUP_EDGE_PX = 2;

// The line's two pieces end where the open tab's contour fill starts, GROUP_EDGE_PX inside each flare (tabContour insets it by the edge).
// During a drag the line stays whole: tabs and the open tab move by transform.
const OPEN_TAB_ANCHOR = '[anchor-name:--open-tab]';
const WHOLE_LINE = 'after:inset-s-0 after:rounded-sm';
const CUT_LINE = [
  'before:pointer-events-none before:absolute before:inset-s-0 before:inset-e-(--line-cut-before) before:bottom-0 before:h-0.5 before:rounded-s-sm',
  'before:bg-(--tone) forced-colors:before:bg-[CanvasText] after:inset-s-(--line-cut-after) after:rounded-e-sm',
].join(' ');
const CUT_LINE_STYLE = {
  '--line-cut-before': `calc(anchor(--open-tab start) + ${FLARE_REM}rem - ${GROUP_EDGE_PX}px)`,
  '--line-cut-after': `calc(anchor(--open-tab end) + ${FLARE_REM}rem - ${GROUP_EDGE_PX}px)`,
};
const cutsLine = (unit: Extract<StripUnit, { kind: 'group' }>): boolean =>
  !drag.value?.started && props.selectedChatId !== undefined && unit.shown.includes(props.selectedChatId);

// The look of the dragged tab: the raised member of the group its gap is inside, or of the group an armed hold makes.
const draggedTone = computed((): TagColor | undefined => {
  const found = dragModel.value;
  const now = landing.value;
  if (!found || !now || found.model.dragged.kind !== 'tab') return undefined;
  if (now.hold.merge !== null) return props.nextGroupTone;
  const groupId = landingGroup(found.model, now);
  return props.groups.find((group) => group.id === groupId)?.color;
});

// The hold target's contour, clipped under the dragged tab.
const holdClip = computed((): string | undefined => {
  const found = dragModel.value;
  const now = landing.value;
  const current = drag.value;
  const target = found?.model.units.find((unit) => unit.kind === 'tab' && unit.id === now?.hold.merge);
  if (!found || !now || !current || !target) return undefined;
  const flare = remPx(FLARE_REM);
  const dragged = draggedSpan(found.model);
  // the clip-path's x runs left to right, whichever way the strip does
  const physical = (span: DragSpan): DragSpan => (found.sign > 0 ? span : { start: -(span.start + span.size), size: span.size });
  const start = target.start + found.sign * shift(tabKey(target.id));
  return clipUnder(physical({ start: start - flare, size: target.size + 2 * flare }), physical({ start: dragged.start + current.offset, size: dragged.size }));
});

/**
 * A tab's contour edge and tone: a raised member's in its group's tone, which wraps the group line around it, and the dragged
 * tab's and a hold target's for the drag.
 */
function dragLook(id: string): { readonly edge?: typeof GROUP_EDGE_PX; readonly class?: string; readonly style?: Record<string, string>; readonly holdTarget?: true } {
  const tone = id === draggedId.value ? draggedTone.value : landing.value?.hold.merge === id ? props.nextGroupTone : undefined;
  if (tone === undefined) return id !== draggedId.value && groupOfTab.value.has(id) ? { edge: GROUP_EDGE_PX } : {};
  const look = tagColorLook(tone);
  return { ...(id === draggedId.value ? { edge: GROUP_EDGE_PX } : { holdTarget: true }), class: look.class, ...(look.style ? { style: look.style } : {}) };
}

function open(id: string): void {
  void props.api.selectChat(id);
}

/** A tab's one-step move, announced when it joins or leaves a group. */
function stepTab(id: string, delta: -1 | 1): void {
  const edit = tabMove(units.value, id, delta);
  if (edit?.kind === 'move') void moveTab(edit);
}

/** A tab's move through feedback, which announces where it went, or which group it joined or left. */
function moveTab(edit: Extract<StarredEdit, { kind: 'move' }>): Promise<boolean> {
  const write = (): Promise<boolean> => {
    asked = edit;
    // the index is the edit's, which `asked` carries
    return feedback.move(edit.chatId, -1);
  };
  return edit.groupId === (groupOfTab.value.get(edit.chatId)?.id ?? null) ? write() : saveAcross(edit.chatId, edit.groupId, write);
}

// A tab joining or leaving a group says so, whichever of main's answer and its published order lands first.
function saveAcross(id: string, groupId: string | null, write: () => Promise<boolean>): Promise<boolean> {
  const group = props.groups.find((each) => each.id === groupId);
  const name = titleOf(id);
  return announced(group ? t('chats.starredGroups.movedToGroup', { name, group: nameOfGroup(group) }) : t('chats.starredGroups.leftGroup', { name }), write);
}

function stepGroup(group: ShellStarredGroup, delta: -1 | 1): void {
  const edit = groupMove(units.value, group.id, delta);
  if (edit) void announced(t('chats.starredGroups.groupMoved', { group: nameOfGroup(group) }), () => save(edit));
}

// Groups whose tabs fold away before main collapses them, groups whose tabs unfold, and the group whose count pops in.
const folding = ref<ReadonlySet<string>>(new Set());
const unfolding = ref<ReadonlySet<string>>(new Set());
const popped = ref<string | undefined>();
const withId = (set: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> => {
  const next = new Set(set);
  if (on) next.add(id);
  else next.delete(id);
  return next;
};
// a fold ends once main published the group collapsed
watch(() => props.groups, (groups) => {
  for (const id of folding.value) if (groups.find((group) => group.id === id)?.collapsed !== false) folding.value = withId(folding.value, id, false);
});

function toggleGroup(group: ShellStarredGroup): void {
  if (folding.value.has(group.id)) return;
  const collapsed = !group.collapsed;
  const unit = groupUnits.value.find((each) => each.group.id === group.id);
  const count = unit?.members.length ?? 0;
  const motion = !prefersReducedMotion();
  const send = (): void => {
    void save({ kind: 'setCollapsed', groupId: group.id, collapsed }).then((saved) => {
      if (!saved) {
        folding.value = withId(folding.value, group.id, false);
        unfolding.value = withId(unfolding.value, group.id, false);
        return;
      }
      popped.value = collapsed && motion ? group.id : undefined;
      if (!collapsed) setTimeout(() => (unfolding.value = withId(unfolding.value, group.id, false)), FOLD_IN_MS);
      say(t(collapsed ? 'chats.starredGroups.collapsed' : 'chats.starredGroups.expanded', { name: nameOfGroup(group), n: count }, count));
    });
  };
  if (!motion) send();
  else if (collapsed) {
    folding.value = withId(folding.value, group.id, true);
    setTimeout(send, FOLD_OUT_MS);
  } else {
    unfolding.value = withId(unfolding.value, group.id, true);
    send();
  }
}

function foldClass(unit: Extract<StripUnit, { kind: 'group' }>, id: string): string | undefined {
  if (id === props.selectedChatId) return undefined;
  if (folding.value.has(unit.group.id)) return 'd-fold-out';
  return unfolding.value.has(unit.group.id) ? 'd-fold-in' : undefined;
}

// An overlay's anchor at a tab or chip: its start at the element's, and its bottom, where the overlay opens, OVERLAY_GAP_REM under
// the strip's.
function stripAnchor(element: HTMLElement): OverlayRect {
  const rect = element.getBoundingClientRect();
  const top = Math.max(0, rect.top);
  const bottom = (root.value?.getBoundingClientRect().bottom ?? rect.bottom) + remPx(OVERLAY_GAP_REM);
  return { x: Math.max(0, rect.left), y: top, width: rect.width, height: Math.max(0, bottom - top) };
}

// The group whose editor is open, whose chip shows it.
const editingGroup = ref<string | undefined>();

/**
 * The group editor under the group's chip, its start at the chip's and its top just under the strip. Main shows each
 * edit on the strip and, however the editor closed, commits what it kept before it answers; focus then returns to the chip.
 */
async function openGroupEditor(groupId: string): Promise<void> {
  // main sends the state holding a new group just before its answer, and the chip renders on the tick after
  await nextTick();
  const group = props.groups.find((each) => each.id === groupId);
  const chip = stopElement(groupKey(groupId));
  if (!group || !chip || editingGroup.value !== undefined) return;
  editingGroup.value = groupId;
  try {
    const answer = await props.api.requestOverlay({
      kind: 'starGroupEditor',
      anchor: stripAnchor(chip),
      groupId,
      name: group.name ?? '',
      color: group.color,
    });
    if (answer.kind === 'starGroupEditor') focusStop(groupKey(groupId));
  } finally {
    editingGroup.value = undefined;
  }
}

// An unstar from the keyboard, whose focus waits for the state after main's answer: that state lacks the stop once main
// unstarred its chats.
let refocus: { readonly key: string; readonly neighbour: string | undefined; answered: boolean } | undefined;

// Read before the update removes the unstarred tab, which takes focus with it.
const focusInStrip = (): boolean => strip.value?.contains(document.activeElement) === true;

// inside: focus was in the strip before the update; else the user moved on meanwhile
function settleRefocus(inside: boolean): void {
  const pending = refocus;
  if (!pending?.answered) return;
  refocus = undefined;
  // main refused
  if (!inside || keys.value.includes(pending.key)) return;
  if (pending.neighbour !== undefined && keys.value.includes(pending.neighbour)) focusStop(pending.neighbour);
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

// Runs an unstar of `key`'s chats; withFocus: focus then goes to the stop after them, else before them.
function unstarStop(key: string, last: string, withFocus: boolean, write: () => Promise<unknown>): void {
  const at = keys.value.indexOf(key);
  const after = keys.value.indexOf(last);
  const pending = withFocus ? { key, neighbour: keys.value[after + 1] ?? keys.value[at - 1], answered: false } : undefined;
  refocus = pending;
  void write().then(() => {
    if (pending === undefined || refocus !== pending) return;
    pending.answered = true;
    // the state can land before the answer, the stop and its focus gone with it
    if (!keys.value.includes(key)) settleRefocus(focusInStrip() || document.activeElement === document.body);
  });
}

function unstar(id: string, withFocus: boolean): void {
  unstarStop(tabKey(id), tabKey(id), withFocus, () => props.api.setStarred(id, false));
}

async function confirmUnstarGroup(unit: Extract<StripUnit, { kind: 'group' }>): Promise<void> {
  const n = unit.members.length;
  const name = nameOfGroup(unit.group);
  const answer = await props.api.requestOverlay({
    kind: 'confirm',
    title: t('chats.starredGroups.unstarTitle', { n, name }, n),
    message: t('chats.starredGroups.unstarMessage'),
    detail: { label: t('chats.starredGroups.unstarDetail'), lines: unit.members.slice(0, MAX_CONFIRM_DETAIL_LINES).map(titleOf) },
    confirmLabel: t('chats.starredGroups.unstarConfirm', { n }, n),
    cancelLabel: t('chats.cancel'),
    danger: true,
    acceptIcon: 'unstar',
  });
  if (answer.kind !== 'confirm' || !answer.confirmed) return;
  const lastShown = unit.shown.at(-1);
  unstarStop(groupKey(unit.group.id), lastShown === undefined ? groupKey(unit.group.id) : tabKey(lastShown), true, () => save({ kind: 'unstarGroup', groupId: unit.group.id, chatIds: [...unit.members] }));
}

async function openTabMenu(id: string, anchor: OverlayRect): Promise<void> {
  const own = groupOfTab.value.get(id);
  const others = groupUnits.value.map((unit) => unit.group).filter((group) => group.id !== own?.id);
  const items: OverlayMenuItem[] = [
    { kind: 'item', id: 'open', label: t('chats.starredTabs.open'), icon: 'message-square' },
    { kind: 'separator' },
    { kind: 'item', id: 'moveLeft', label: t('chats.starredTabs.moveLeft'), disabled: tabMove(units.value, id, -1) === undefined },
    { kind: 'item', id: 'moveRight', label: t('chats.starredTabs.moveRight'), disabled: tabMove(units.value, id, 1) === undefined },
    { kind: 'separator' },
    { kind: 'item', id: 'newGroup', label: t('chats.starredGroups.newGroup') },
    ...(others.length > 0
      ? [{ kind: 'submenu' as const, id: 'addToGroup', label: t('chats.starredGroups.addToGroup'), items: others.map((group): OverlayMenuItem => ({ kind: 'item', id: `addToGroup:${group.id}`, label: group.name ?? t('chats.starredGroups.unnamedItem'), dot: group.color })) }]
      : []),
    ...(own ? [{ kind: 'item' as const, id: 'removeFromGroup', label: t('chats.starredGroups.removeFromGroup') }] : []),
    { kind: 'separator' },
    { kind: 'item', id: 'unstar', label: t('chats.starredTabs.unstar'), icon: 'star-off' },
  ];
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('chats.starredTabs.menuLabel', { title: titleOf(id) }), anchor, items });
  if (answer.kind !== 'menu') return;
  const choice = answer.itemId;
  if (choice === 'open') open(id);
  else if (choice === 'moveLeft') stepTab(id, -1);
  else if (choice === 'moveRight') stepTab(id, 1);
  else if (choice === 'newGroup') {
    const result = await props.api.editStarred({ kind: 'newGroup', chatId: id });
    // A new group opens its editor
    if (result.saved && result.groupId !== undefined) await openGroupEditor(result.groupId);
  } else if (choice.startsWith('addToGroup:')) {
    const groupId = choice.slice('addToGroup:'.length);
    await saveAcross(id, groupId, () => save({ kind: 'addToGroup', chatId: id, groupId }));
  } else if (choice === 'removeFromGroup') {
    await saveAcross(id, null, () => save({ kind: 'removeFromGroup', chatId: id }));
  } else if (choice === 'unstar') unstar(id, false);
}

async function openGroupMenu(unit: Extract<StripUnit, { kind: 'group' }>, anchor: OverlayRect): Promise<void> {
  const { group } = unit;
  const items: OverlayMenuItem[] = [
    { kind: 'item', id: 'edit', label: t('chats.starredGroups.edit'), icon: 'pencil', shortcut: 'F2' },
    { kind: 'item', id: 'toggle', label: t(group.collapsed ? 'chats.starredGroups.expand' : 'chats.starredGroups.collapse') },
    { kind: 'separator' },
    { kind: 'item', id: 'moveLeft', label: t('chats.starredTabs.moveLeft'), disabled: groupMove(units.value, group.id, -1) === undefined },
    { kind: 'item', id: 'moveRight', label: t('chats.starredTabs.moveRight'), disabled: groupMove(units.value, group.id, 1) === undefined },
    { kind: 'separator' },
    { kind: 'item', id: 'ungroup', label: t('chats.starredGroups.ungroup') },
    { kind: 'item', id: 'unstarGroup', label: t('chats.starredGroups.unstarGroup'), icon: 'star-off', danger: true },
  ];
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('chats.starredGroups.menuLabel', { name: nameOfGroup(group) }), anchor, items });
  if (answer.kind !== 'menu') return;
  const choice = answer.itemId;
  if (choice === 'edit') await openGroupEditor(group.id);
  else if (choice === 'toggle') toggleGroup(group);
  else if (choice === 'moveLeft') stepGroup(group, -1);
  else if (choice === 'moveRight') stepGroup(group, 1);
  else if (choice === 'ungroup') {
    if (await save({ kind: 'ungroup', groupId: group.id })) say(t('chats.starredGroups.ungrouped', { group: nameOfGroup(group) }));
  } else if (choice === 'unstarGroup') await confirmUnstarGroup(unit);
}


const isMoveKey = (event: KeyboardEvent): boolean => event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && (event.key === 'PageUp' || event.key === 'PageDown');
const isMenuKey = (event: KeyboardEvent): boolean => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);

// Left, Right, Home and End over every stop; true when the key was one of them.
function rove(event: KeyboardEvent, key: string): boolean {
  const all = keys.value;
  const at = all.indexOf(key);
  const target = ({ ArrowLeft: all[(at - 1 + all.length) % all.length], ArrowRight: all[(at + 1) % all.length], Home: all[0], End: all.at(-1) } as Record<string, string | undefined>)[event.key];
  if (target === undefined) return false;
  event.preventDefault();
  focusStop(target);
  return true;
}

function onTabKeydown(event: KeyboardEvent, id: string): void {
  // taken at either end too, so the menu's Move Tab accelerator never moves an editor tab instead
  if (isMoveKey(event)) {
    event.preventDefault();
    stepTab(id, event.key === 'PageUp' ? -1 : 1);
  } else if (rove(event, tabKey(id))) {
    // moved focus
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    open(id);
  } else if (event.key === 'Delete') {
    event.preventDefault();
    unstar(id, true);
  } else if (isMenuKey(event)) {
    event.preventDefault();
    void openTabMenu(id, stripAnchor(event.currentTarget as HTMLElement));
  }
}

function onChipKeydown(event: KeyboardEvent, unit: Extract<StripUnit, { kind: 'group' }>): void {
  if (isMoveKey(event)) {
    event.preventDefault();
    stepGroup(unit.group, event.key === 'PageUp' ? -1 : 1);
  } else if (rove(event, groupKey(unit.group.id))) {
    // moved focus
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    toggleGroup(unit.group);
  } else if (event.key === 'F2') {
    event.preventDefault();
    void openGroupEditor(unit.group.id);
  } else if (isMenuKey(event)) {
    event.preventDefault();
    void openGroupMenu(unit, stripAnchor(event.currentTarget as HTMLElement));
  }
}

function onTabContextMenu(event: MouseEvent, id: string): void {
  event.preventDefault();
  void openTabMenu(id, stripAnchor(event.currentTarget as HTMLElement));
}

function onChipContextMenu(event: MouseEvent, unit: Extract<StripUnit, { kind: 'group' }>): void {
  event.preventDefault();
  void openGroupMenu(unit, stripAnchor(event.currentTarget as HTMLElement));
}

const status = (unit: Extract<StripUnit, { kind: 'group' }>) => hiddenStatus(unit, tabs.value);
const chipLabel = (unit: Extract<StripUnit, { kind: 'group' }>): string => chipName(unit.group, unit.members.length, status(unit), t);
/** A tab's drag attributes and look; `group`: the box it is drawn in. */
function tabBind(id: string, group?: string): Record<string, unknown> {
  const attrs = dragAttrs(id, group);
  const look = dragLook(id);
  return {
    ...attrs,
    class: [attrs['class'], look.class],
    style: [attrs['style'], look.style],
    edge: look.edge,
    dragged: id === draggedId.value,
    holdTarget: look.holdTarget === true,
    clip: look.holdTarget ? holdClip.value : undefined,
  };
}
</script>

<template>
  <div
    ref="root"
    class="flex h-9 shrink-0 items-stretch gap-1.5 ps-3 pe-2"
    data-theme-scope="chatChrome"
    data-testid="starred-tabs"
  >
    <!-- No background or border of its own: the chat pane's ground shows, and the header's color marks where the strip ends. -->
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
      <!-- -mb-0.5 with the bottom padding takes the clip 2px under the chat view's top edge, so the raised tab's fill also covers
           the part-pixel row that main's whole-pixel view placement leaves under the strip -->
      <div
        ref="strip"
        role="tablist"
        :aria-label="t('chats.starredTabs.label')"
        class="d-overflow-strip relative -mb-0.5 flex min-w-0 flex-1 overflow-x-auto overflow-y-hidden py-0.5"
        :class="fadeClass"
        data-testid="starred-tab-strip"
        @wheel="onWheel"
        @scroll="onScroll"
        @pointerdown="onPointerDown"
        @click.capture="onClickCapture"
      >
        <!-- no tab shows a hover fill while a drag runs -->
        <div
          ref="content"
          class="flex w-full shrink-0 items-stretch px-2.5"
          :class="drag?.started ? '[&_[data-starred-tab]:hover]:bg-transparent' : ''"
          :style="{ minWidth: rowMinWidth }"
        >
          <template
            v-for="unit in units"
            :key="unit.kind === 'tab' ? `t:${unit.id}` : `g:${unit.group.id}`"
          >
            <StarredTab
              v-if="unit.kind === 'tab'"
              v-bind="tabBind(unit.id)"
              :tab="tabOf(unit.id)"
              :current="unit.id === selectedChatId"
              :raised="raised(unit.id)"
              :roving="tabKey(unit.id) === rovingKey"
              @unstar="unstar(unit.id, false)"
              @click="open(unit.id)"
              @focus="focusedKey = tabKey(unit.id)"
              @keydown="onTabKeydown($event, unit.id)"
              @contextmenu="onTabContextMenu($event, unit.id)"
            />
            <!-- The group's 2px line runs under its chip and tabs, 0.75rem from the chip to its first tab, groups
                 1.125rem apart; the line stops at the open member's contour outside a drag, the contour's edge climbing around the tab. A drag stretches the line
                 over a gap inside the group, thickens it under a ringed collapsed chip, and a dragged group keeps the band's
                 ground under it. -->
            <div
              v-else
              v-bind="dragAttrs(groupKey(unit.group.id))"
              role="none"
              data-starred-group
              :data-group-id="unit.group.id"
              :data-collapsed="unit.group.collapsed || undefined"
              :data-drop-target="landing?.onto === unit.group.id || undefined"
              class="relative mx-1 flex items-stretch [anchor-scope:--open-tab] [--tone-surface:var(--d-pane-chat)] after:pointer-events-none after:absolute after:inset-e-(--line-end,0px) after:bottom-0 after:h-0.5 after:bg-(--tone) forced-colors:after:bg-[CanvasText] data-drop-target:after:h-0.75 data-dragging:z-5 data-dragging:bg-(--d-pane-chat) [[data-starred-group]+&]:ms-3.5"
              :class="[tagColorLook(unit.group.color).class, drag?.started && !prefersReducedMotion() ? 't-gap-line' : '', cutsLine(unit) ? CUT_LINE : WHOLE_LINE]"
              :style="[tagColorLook(unit.group.color).style, lineEnd(unit.group.id), cutsLine(unit) ? CUT_LINE_STYLE : undefined]"
            >
              <StarredGroupChip
                :group="unit.group"
                :count="unit.members.length"
                :status="status(unit)"
                :label="chipLabel(unit)"
                :roving="groupKey(unit.group.id) === rovingKey"
                :popped="popped === unit.group.id"
                :editing="editingGroup === unit.group.id"
                :drop-target="landing?.onto === unit.group.id"
                :data-dragging="draggedId === groupKey(unit.group.id) || undefined"
                @click="toggleGroup(unit.group)"
                @focus="focusedKey = groupKey(unit.group.id)"
                @keydown="onChipKeydown($event, unit)"
                @contextmenu="onChipContextMenu($event, unit)"
              />
              <StarredTab
                v-for="id in unit.shown"
                :key="id"
                v-bind="tabBind(id, unit.group.id)"
                :tab="tabOf(id)"
                :current="id === selectedChatId"
                :raised="raised(id)"
                :roving="tabKey(id) === rovingKey"
                :class="[foldClass(unit, id), id === selectedChatId ? OPEN_TAB_ANCHOR : '']"
                @unstar="unstar(id, false)"
                @click="open(id)"
                @focus="focusedKey = tabKey(id)"
                @keydown="onTabKeydown($event, id)"
                @contextmenu="onTabContextMenu($event, id)"
              />
            </div>
          </template>
        </div>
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
