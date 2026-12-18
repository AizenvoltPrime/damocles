<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useVirtualList } from '@vueuse/core';
import { Calendar, ChevronDown, GitBranch, MessageSquareDashed, Search, X } from 'lucide-vue-next';
import { CHAT_GROUPINGS, MAX_FOLDED_GROUPS, MAX_SEARCH_LENGTH, NEW_CHAT_ID_PREFIX, PROJECT_GROUP_KEY, type DamoclesShellApi, type ShellChat, type ShellChatGrouping, type ShellStarredChat, type ShellTagColors, type ShellViewState, type ShellWorktreeGroup, type WorktreeFinishAction } from '../../preload/shell-channels';
import { tagColorOf } from '@shared/tag-colors';
import TagDot from './TagDot.vue';
import { MAX_OVERLAY_ITEMS, tidyMenu, type OverlayMenuItem, type OverlayRect } from '../../preload/overlay-channels';
import { Button } from '@/components/ui/button';
import { remPx } from '@/composables/useRemPx';
import { chatListRowRem, chatListRows, chatOffers as offers, orderedWorktreeGroups, tagCounts, type ChatListRow } from '../chat-list';
import type { ChatListStore } from '../chat-list-store';
import ChatGroupLabel from './ChatGroupLabel.vue';
import { TOOLBAR_BUTTON } from './sidebar-section';
import ChatRow from './ChatRow.vue';
import { chatName } from './chat-title';
import WorktreeGroupRow from './WorktreeGroupRow.vue';
import { finishActionOf, finishMenuItems } from '../worktree-menu';
import { moveItem } from '../layout/reorder';
import { usePointerReorder, type PointerDrag } from '../layout/usePointerReorder';
import { useReorderFeedback } from '../layout/useReorderFeedback';
import { visibleText } from '@shared/visible-text';

type HeaderRow = Extract<ChatListRow, { kind: 'projectGroup' | 'worktreeGroup' }>;

const props = defineProps<{
  api: DamoclesShellApi;
  // the chat list main answered, shared with the other views that list the project's chats
  store: ChatListStore;
  // the selected project, or the home folder when no project is open; absent until main knows either
  projectKey: string | undefined;
  // ShellState.revision of the state projectKey came from
  stateRevision: number;
  projectName: string;
  selectedChatId: string | undefined;
  newChatInWorktreeShortcut: string;
  tagColors: ShellTagColors;
  // ShellState.tagColorsFull
  tagColorsFull?: true | undefined;
  // ShellLayout.chatGrouping, global
  grouping: ShellChatGrouping;
  // ShellViewState.folded: the selected project's folded group keys
  folded: ShellViewState['folded'];
  // ShellState.chatList.worktreeOrder of projectKey
  worktreeOrder: readonly string[];
  // ShellState.starred, of every project; absent: none
  starred?: readonly ShellStarredChat[];
}>();
const emit = defineEmits<{
  grouping: [grouping: ShellChatGrouping];
}>();
const { t } = useI18n();

const SEARCH_DEBOUNCE_MS = 150;
const STATE_ACTION = 'h-auto rounded-7 border-(--d-border2) bg-transparent px-2.5 py-1 text-xs font-normal text-(--d-text) transition-none hover:border-(--d-accent-fill) hover:bg-transparent hover:text-(--d-accent)';

const headingId = useId();
const listId = useId();
const helpId = useId();
const searchId = useId();
const groupingId = useId();
const optionId = (index: number): string => `${listId}-option-${index}`;

const { list, found, now, loadFailed } = props.store;
const searchOpen = ref(false);
const query = ref('');
const tagFilter = ref<string | undefined>();
const renamingId = ref<string | undefined>();

const refresh = (): Promise<void> => props.store.refresh(props.projectKey, props.stateRevision, query.value);

// The list leaves a project at the scroll position it comes back to; pre flush, while the rows are still that project's.
watch(() => props.projectKey, (_key, previous) => {
  const container = containerProps.ref.value;
  if (previous !== undefined && container && list.value?.projectKey === previous) props.store.scrollTops.set(previous, container.scrollTop);
  searchOpen.value = false;
  query.value = '';
  tagFilter.value = undefined;
  renamingId.value = undefined;
  activeKey.value = undefined;
  void refresh();
}, { flush: 'pre' });
watch(() => list.value?.projectKey, (key) => {
  const container = containerProps.ref.value;
  if (key !== undefined && container) container.scrollTop = props.store.scrollTops.get(key) ?? 0;
}, { flush: 'post' });

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(query, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void props.store.search(props.projectKey, props.stateRevision, query.value), SEARCH_DEBOUNCE_MS);
});

let stopChanged: (() => void) | undefined;
onMounted(() => {
  stopChanged = props.api.onChatsChanged((projectKey) => {
    if (projectKey === props.projectKey) void refresh();
  });
  void refresh();
});
onBeforeUnmount(() => {
  stopChanged?.();
  clearTimeout(searchTimer);
  const container = containerProps.ref.value;
  if (container && list.value) props.store.scrollTops.set(list.value.projectKey, container.scrollTop);
  // the starred tabs show only what main published while no list follows the chats
  props.store.release();
});

const allChats = computed(() => list.value?.chats ?? []);
const tags = computed(() => tagCounts(allChats.value));
const shown = computed(() => {
  const source = found.value?.chats ?? allChats.value;
  return tagFilter.value === undefined ? source : source.filter((chat) => chat.tag === tagFilter.value);
});
// A search answer or a tag narrows the chats; the rows group them by the groups of the answer they came from, whose counts
// main takes over all the project's chats.
const filtering = computed(() => found.value !== null || tagFilter.value !== undefined);
// The folded groups the list shows and saves. Main's apply only when the project changes or main changed them (a new
// revision), never on another state push, which may not carry the list's newest save yet.
const foldedKeys = shallowRef<readonly string[]>([]);
watch([() => props.folded?.key, () => props.folded?.revision], () => {
  foldedKeys.value = props.folded?.groups ?? [];
}, { immediate: true });
const rows = computed<ChatListRow[]>(() => {
  const answer = found.value ?? list.value;
  if (!answer) return [];
  return chatListRows(shown.value, answer, now.value, { grouping: props.grouping, order: props.worktreeOrder, folded: foldedKeys.value, filtering: filtering.value });
});

// A design chat that appears after the project's first list slides in once; the first list, and a virtual row scrolled back in, stay still.
const arrived = ref(new Set<string>());
let knownChats: { readonly projectKey: string; readonly ids: ReadonlySet<string> } | undefined;
watch(list, (next) => {
  if (!next) return;
  const ids = new Set(next.chats.map((chat) => chat.id));
  if (knownChats?.projectKey === next.projectKey) {
    const fresh = next.chats.filter((chat) => chat.design !== undefined && !knownChats!.ids.has(chat.id)).map((chat) => chat.id);
    if (fresh.length > 0) arrived.value = new Set([...arrived.value, ...fresh]);
  } else {
    arrived.value = new Set();
  }
  knownChats = { projectKey: next.projectKey, ids };
  // A row that is not rendered never plays its slide, so it must not keep its mark for when it scrolls into view.
  void nextTick(() => {
    const rendered = new Set(visibleRows.value.flatMap(({ data: row }) => (row.kind === 'chat' ? [row.chat.id] : [])));
    if ([...arrived.value].some((id) => !rendered.has(id))) arrived.value = new Set([...arrived.value].filter((id) => rendered.has(id)));
  });
});
function settled(id: string): void {
  if (!arrived.value.has(id)) return;
  const next = new Set(arrived.value);
  next.delete(id);
  arrived.value = next;
}
const rowHeight = (row: ChatListRow | undefined): number => remPx(chatListRowRem(row));
const { list: visibleRows, containerProps, wrapperProps } = useVirtualList(rows, {
  itemHeight: (index) => rowHeight(rows.value[index]),
  overscan: 8,
});

// A worktree group with no chats still lists by worktree, so only the date view is empty without chats.
const isEmpty = computed(() => list.value !== null && allChats.value.length === 0 && (props.grouping === 'date' || list.value.worktrees.length === 0) && !query.value.trim());
const noMatch = computed(() => list.value !== null && !isEmpty.value && rows.value.length === 0);

// A row's identity across refreshes; a day label is never an option.
const headerKey = (row: HeaderRow): string => (row.kind === 'worktreeGroup' ? row.group.key : PROJECT_GROUP_KEY);
function rowKey(row: ChatListRow): string {
  switch (row.kind) {
    case 'chat': return `chat:${row.chat.id}`;
    case 'group': return `day:${row.group}`;
    default: return `group:${headerKey(row)}`;
  }
}
const isHeader = (row: ChatListRow | undefined): row is HeaderRow => row?.kind === 'projectGroup' || row?.kind === 'worktreeGroup';

// Keyboard position by row key, so it survives refreshes; the selection itself is main's.
const activeKey = ref<string | undefined>();
const activeIndex = computed(() => {
  const byKey = (key: string | undefined): number => (key === undefined ? -1 : rows.value.findIndex((row) => rowKey(row) === key));
  const index = byKey(activeKey.value);
  if (index >= 0) return index;
  const selected = byKey(props.selectedChatId === undefined ? undefined : `chat:${props.selectedChatId}`);
  return selected >= 0 ? selected : rows.value.findIndex((row) => row.kind !== 'group');
});
const activeRow = computed(() => rows.value[activeIndex.value]);
// Names only a rendered option: a row virtualized out of view, or one replaced by the rename editor, has no element.
const activeDescendant = computed(() => {
  const row = activeRow.value;
  if (!row || row.kind === 'group' || (row.kind === 'chat' && row.chat.id === renamingId.value) || !visibleRows.value.some((each) => each.index === activeIndex.value)) return undefined;
  return optionId(activeIndex.value);
});

function rowTop(index: number): number {
  let top = 0;
  for (let i = 0; i < index; i++) top += rowHeight(rows.value[i]);
  return top;
}

function reveal(index: number): void {
  const container = containerProps.ref.value;
  if (!container) return;
  const top = rowTop(index);
  const bottom = top + rowHeight(rows.value[index]);
  if (top < container.scrollTop) container.scrollTop = top;
  else if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight;
}

function moveTo(index: number, direction: 1 | -1): void {
  let next = Math.min(Math.max(index, 0), rows.value.length - 1);
  while (rows.value[next]?.kind === 'group') next += direction;
  const row = rows.value[next];
  if (!row) return;
  activeKey.value = rowKey(row);
  reveal(next);
}

function rectOf(element: Element | null | undefined): OverlayRect {
  const rect = element?.getBoundingClientRect();
  return rect ? { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height } : { x: 0, y: 0, width: 0, height: 0 };
}

function select(chat: ShellChat): void {
  activeKey.value = `chat:${chat.id}`;
  void props.api.selectChat(chat.id);
}

function startRename(chat: ShellChat): void {
  activeKey.value = `chat:${chat.id}`;
  renamingId.value = chat.id;
}

async function commitRename(chat: ShellChat, name: string): Promise<void> {
  renamingId.value = undefined;
  focusList();
  const trimmed = name.trim();
  if (trimmed && trimmed !== chat.title) await props.api.renameChat(chat.id, trimmed);
}

function cancelRename(): void {
  renamingId.value = undefined;
  focusList();
}

async function pickTag(chat: ShellChat, anchor: OverlayRect): Promise<void> {
  const tags = list.value?.tags ?? [];
  const named = chat.tag ? [...tags, chat.tag] : tags;
  const answer = await props.api.requestOverlay({
    kind: 'tagPicker',
    anchor,
    ...(chat.tag ? { current: chat.tag } : {}),
    tags,
    placeholder: t('chats.tagPlaceholder'),
    colors: Object.fromEntries(named.filter((tag) => Object.hasOwn(props.tagColors, tag)).map((tag) => [tag, props.tagColors[tag]!])),
    ...(props.tagColorsFull ? { colorsFull: true as const } : {}),
  });
  if (answer.kind !== 'tagPicker') return;
  if (answer.tag !== null && answer.color !== undefined) await props.api.setTagColor(answer.tag, answer.color);
  if (answer.tag !== (chat.tag ?? null)) await props.api.tagChat(chat.id, answer.tag);
}

const tagColor = (tag: string) => tagColorOf(props.tagColors, tag);

// Main publishes the stars; a row shows only what the state says.
const starredIds = computed(() => new Set((props.starred ?? []).map((star) => star.id)));
function toggleStar(chat: ShellChat): void {
  void props.api.setStarred(chat.id, !starredIds.value.has(chat.id));
}

// Every delete entry point comes here, and main asks nothing more: an idle new chat with no draft that holds nothing closes at
// once. A stored chat's artifacts are asked first: with none, or a core that keeps no gallery, the confirmation has no checkbox.
async function confirmDelete(chat: ShellChat): Promise<void> {
  const warning = chat.status === 'idle'
    ? {}
    : { warning: { text: t(chat.status === 'running' ? 'chats.deleteRunning' : 'chats.deleteWaiting'), running: chat.status === 'running' } };
  if (chat.id.startsWith(NEW_CHAT_ID_PREFIX)) {
    const close = chat.draft || chat.holds || chat.status !== 'idle'
      ? await props.api.requestOverlay({
          kind: 'confirm',
          ...(chat.draft
            ? { title: t('chats.discardDraftTitle', { title: chatName(chat, t) }), message: t('chats.discardDraftMessage'), confirmLabel: t('chats.discardDraftConfirm') }
            : { title: t('chats.deleteTitle'), message: t('chats.deleteMessageNew'), detail: { label: t('chats.deleteDetail'), text: chatName(chat, t) }, confirmLabel: t('chats.deleteConfirm') }),
          ...warning,
          cancelLabel: t('chats.cancel'),
          danger: true,
        })
      : undefined;
    if (!close || (close.kind === 'confirm' && close.confirmed)) await props.api.deleteChat(chat.id);
    return;
  }
  // a failed count drops only the checkbox, never the delete
  const artifacts = await props.api.chatArtifacts(chat.id).catch(() => undefined);
  const count = artifacts?.count ?? 0;
  const answer = await props.api.requestOverlay({
    kind: 'confirm',
    title: t('chats.deleteTitle'),
    message: t(chat.draft ? 'chats.deleteMessageDraft' : 'chats.deleteMessage'),
    detail: { label: t('chats.deleteDetail'), text: chatName(chat, t) },
    ...warning,
    confirmLabel: t('chats.deleteConfirm'),
    cancelLabel: t('chats.cancel'),
    danger: true,
    ...(artifacts && count > 0
      ? {
          option: {
            label: t('chats.deleteArtifactsOption', { n: count }, count),
            checkedConfirmLabel: t('chats.deleteArtifactsConfirm', { n: count }, count),
            lines: artifacts.titles.map((title) => visibleText(title)),
            uncheckedNote: t('chats.deleteArtifactsNote', count),
          },
        }
      : {}),
  });
  if (answer.kind !== 'confirm' || !answer.confirmed) return;
  if (answer.checked) await props.api.deleteChat(chat.id, true);
  else await props.api.deleteChat(chat.id);
}

// The chat whose menu is open, so its row keeps the Actions button shown and expanded.
const menuChatId = ref<string | undefined>();

async function openMenu(chat: ShellChat, anchor: OverlayRect, rowElement: Element | null): Promise<void> {
  activeKey.value = `chat:${chat.id}`;
  const edits: OverlayMenuItem[] = [
    ...(offers(chat, 'star')
      ? [starredIds.value.has(chat.id) ? { kind: 'item', id: 'star', label: t('chats.unstar'), icon: 'star-off' } as const : { kind: 'item', id: 'star', label: t('chats.star'), icon: 'star' } as const]
      : []),
    ...(offers(chat, 'rename') ? [{ kind: 'item', id: 'rename', label: t('chats.rename'), icon: 'pencil' } as const] : []),
    ...(offers(chat, 'tag')
      ? [
          { kind: 'item', id: 'tag', label: chat.tag ? t('chats.changeTag') : t('chats.tag'), icon: 'tag' } as const,
          ...(chat.tag ? [{ kind: 'item', id: 'removeTag', label: t('chats.removeTag'), icon: 'x' } as const] : []),
        ]
      : []),
    { kind: 'separator' },
  ];
  // D33: a chat that owns a worktree keeps New chat in this worktree and the finish actions in one Worktree submenu.
  const worktree = chat.worktree;
  const opensHere = canOpenHere(chat);
  // the shortcut acts on the selected chat's worktree, so only that row names it
  const shortcut = chat.id === props.selectedChatId ? { shortcut: props.newChatInWorktreeShortcut } : {};
  const worktreeItems: OverlayMenuItem[] = [
    ...(opensHere ? [{ kind: 'item', id: NEW_IN_WORKTREE, label: t('worktree.newChatHere'), icon: 'plus', ...shortcut } as const, { kind: 'separator' } as const] : []),
    ...(worktree?.worktreeId !== undefined && worktree.finish !== undefined ? finishMenuItems(t, worktree.finish, worktree.baseBranch) : []),
  ];
  const finish: OverlayMenuItem[] = worktreeItems.length > 0
    ? [{ kind: 'submenu', id: 'submenu:worktree', label: t('worktree.submenu'), icon: 'folder-tree', items: tidyMenu(worktreeItems) }, { kind: 'separator' }]
    : [];
  // A design chat exports once it has a finished version.
  const exportsDesign = chat.design?.finishedVersion !== undefined;
  menuChatId.value = chat.id;
  const answer = await props.api.requestOverlay({
    kind: 'menu',
    label: t('chats.menuLabel', { title: chatName(chat, t) }),
    anchor,
    items: tidyMenu([
      { kind: 'item', id: 'open', label: t('chats.open'), icon: 'message-square' },
      { kind: 'separator' },
      ...finish,
      ...edits,
      ...(exportsDesign ? [{ kind: 'item', id: 'exportDesign', label: t('chats.exportDesign'), icon: 'arrow-up-from-line' } as const, { kind: 'separator' } as const] : []),
      ...(offers(chat, 'delete') ? [{ kind: 'item', id: 'delete', label: t('chats.delete'), icon: 'trash-2', danger: true } as const] : []),
    ]),
  }).finally(() => {
    if (menuChatId.value === chat.id) menuChatId.value = undefined;
  });
  if (answer.kind !== 'menu') return;
  if (answer.itemId === NEW_IN_WORKTREE) {
    await newChatHere(chat);
    return;
  }
  const action = finishActionOf(answer.itemId);
  if (action && props.projectKey !== undefined && worktree?.worktreeId !== undefined) {
    await props.api.worktreeFinish({ projectKey: props.projectKey, worktreeId: worktree.worktreeId, action });
    return;
  }
  if (answer.itemId === 'open') select(chat);
  else if (answer.itemId === 'star') toggleStar(chat);
  else if (answer.itemId === 'rename') startRename(chat);
  else if (answer.itemId === 'tag') await pickTag(chat, rectOf(rowElement));
  else if (answer.itemId === 'removeTag') await props.api.tagChat(chat.id, null);
  else if (answer.itemId === 'exportDesign') await props.api.exportDesign(chat.id);
  else if (answer.itemId === 'delete') await confirmDelete(chat);
}

const NEW_IN_WORKTREE = 'newChatInWorktree';

// Main supplies the target only for a live chat worktree of an open, trusted project with no finish action running; the
// row, its menu and the shortcut then start another chat in that worktree, which main lists first.
const canOpenHere = (chat: ShellChat): boolean => chat.worktree?.newChatIn !== undefined;

async function newChatHere(chat: ShellChat): Promise<void> {
  const target = chat.worktree?.newChatIn;
  // A fresh object: a row's data can be a reactive proxy, which the context bridge cannot clone.
  if (target) await props.api.newChatInWorktree({ projectKey: target.projectKey, worktreeId: target.worktreeId });
}

const rowElement = (chat: ShellChat): Element | null => containerProps.ref.value?.querySelector(`[data-chat-id="${CSS.escape(chat.id)}"]`) ?? null;

function onRowMenu(chat: ShellChat, event: MouseEvent): void {
  void openMenu(chat, { x: Math.max(0, event.clientX), y: Math.max(0, event.clientY), width: 0, height: 0 }, event.currentTarget as Element | null);
}

function onRowActions(chat: ShellChat, button: HTMLElement): void {
  void openMenu(chat, rectOf(button), rowElement(chat));
}

// The worktree groups' order as the list shows it, pending ones left out: the one a move rewrites.
const movableOrder = computed(() => (list.value ? orderedWorktreeGroups(list.value.worktrees, props.worktreeOrder).filter((group) => group.status !== 'pending').map((group) => group.key) : []));
// The movable groups the rows show, which a filter can narrow.
const shownMovable = computed(() => rows.value.flatMap((row) => (row.kind === 'worktreeGroup' && row.movable ? [row.group.key] : [])));
const groupOf = (key: string): ShellWorktreeGroup | undefined => list.value?.worktrees.find((group) => group.key === key);
const headerElement = (key: string): HTMLElement | null => containerProps.ref.value?.querySelector<HTMLElement>(`[data-group-key="${CSS.escape(key)}"]`) ?? null;

// Moves `key` to `toIndex` among `among` (groups as the list shows them), next to the same neighbour in the whole order;
// main saves it and the next state shows it. False where main did not save it, or where the whole order lacks the group or
// that neighbour (a search answer newer than the list), which leaves nothing to place it by.
async function moveAmong(among: readonly string[], key: string, toIndex: number): Promise<boolean> {
  const next = moveItem(among, key, toIndex);
  const projectKey = props.projectKey;
  if (next === among || projectKey === undefined || list.value?.projectKey !== projectKey || !movableOrder.value.includes(key)) return false;
  const rest = movableOrder.value.filter((id) => id !== key);
  const after = next[toIndex + 1];
  const neighbour = rest.indexOf(after ?? next[toIndex - 1]!);
  if (neighbour < 0) return false;
  const at = after !== undefined ? neighbour : neighbour + 1;
  return props.api.setWorktreeOrder(projectKey, [...rest.slice(0, at), key, ...rest.slice(at)]);
}

const { announcement: moveAnnouncement, ...feedback } = useReorderFeedback({
  scroller: containerProps.ref,
  axis: 'y',
  order: () => shownMovable.value,
  element: headerElement,
  nameOf: (key) => visibleText(groupOf(key)?.branch ?? key),
  move: (key, toIndex) => moveAmong(shownMovable.value, key, toIndex),
  announce: (name, position, count) => t('chats.group.moved', { name, position, count }),
  // a header moves with the chats under it, which the virtual list places anew
  slide: false,
});

// A movable header drags among the shown ones, rendered or not; one line marks where the group lands, its chats following it.
// The other headers stay, since the chats between them do.
const SETTLE = 'transition-transform duration-260 ease-(--ease-spring)';
const { drag, onPointerDown, onClickCapture, itemAttrs, clear: clearDrag } = usePointerReorder({
  container: containerProps.ref,
  axis: 'y',
  slot: { kind: 'line' },
  items: () => {
    const container = containerProps.ref.value;
    if (!container) return [];
    const box = container.getBoundingClientRect();
    let top = box.top + container.clientTop - container.scrollTop;
    return rows.value.flatMap((row) => {
      const height = rowHeight(row);
      top += height;
      return row.kind === 'worktreeGroup' && row.movable ? [{ id: row.group.key, rect: { left: box.left, top: top - height, width: box.width, height } }] : [];
    });
  },
  pressed: (target) => {
    if (target.closest('button')) return undefined;
    const id = target.closest<HTMLElement>('[data-drag-id]')?.dataset.dragId;
    return id === undefined ? undefined : { id };
  },
  // a drop comes only while its siblings are still the shown groups, which feedback.move moves among
  drop: (current: PointerDrag) => (moveItem(current.siblings, current.id, current.target) === current.siblings ? Promise.resolve(false) : feedback.move(current.id, current.target)),
  published: () => props.worktreeOrder,
  settleClass: SETTLE,
});
watch([() => props.worktreeOrder.join('\n'), () => shownMovable.value.join('\n')], () => clearDrag(), { flush: 'pre' });

const dragAttrs = (row: ChatListRow): Record<string, unknown> => (row.kind === 'worktreeGroup' && row.movable ? itemAttrs(row.group.key) : {});

// Px from the list's top where the dragged group would land, or null where it stays.
const dropLine = computed((): number | null => {
  const current = drag.value;
  if (!current?.started || current.phase !== 'dragging' || current.target === current.index) return null;
  const others = current.siblings.filter((id) => id !== current.id);
  const headerIndex = (key: string | undefined): number => rows.value.findIndex((row) => row.kind === 'worktreeGroup' && row.group.key === key);
  const before = others[current.target];
  if (before !== undefined) return rowTop(headerIndex(before));
  const last = headerIndex(others.at(-1));
  const next = rows.value.findIndex((row, index) => index > last && row.kind === 'worktreeGroup');
  return rowTop(next < 0 ? rows.value.length : next);
});

function toggleFold(row: HeaderRow): void {
  const saved = props.folded;
  if (saved === null) return;
  const key = headerKey(row);
  activeKey.value = `group:${key}`;
  // main keeps the newest MAX_FOLDED_GROUPS
  foldedKeys.value = (foldedKeys.value.includes(key) ? foldedKeys.value.filter((each) => each !== key) : [...foldedKeys.value, key]).slice(-MAX_FOLDED_GROUPS);
  props.api.saveViewState({ kind: 'folded', key: saved.key, revision: saved.revision, groups: [...foldedKeys.value] });
}

function finishGroup(group: ShellWorktreeGroup, action: WorktreeFinishAction): void {
  const projectKey = props.projectKey;
  if (projectKey !== undefined && group.worktreeId !== undefined) void props.api.worktreeFinish({ projectKey, worktreeId: group.worktreeId, action });
}

// Delete worktree as its menu item offers it: never while a chat of it works, nor while its host is away.
function deleteGroup(group: ShellWorktreeGroup): void {
  const item = group.finish ? finishMenuItems(t, group.finish, group.baseBranch).find((each) => each.kind === 'item' && finishActionOf(each.id) === 'delete') : undefined;
  if (item?.kind === 'item' && item.disabled !== true) finishGroup(group, 'delete');
}

function newChatInGroup(row: HeaderRow): void {
  if (row.kind === 'projectGroup') {
    void props.api.newChat(props.projectKey);
    return;
  }
  const target = row.group.newChatIn;
  // A fresh object: a row's data can be a reactive proxy, which the context bridge cannot clone.
  if (target) void props.api.newChatInWorktree({ projectKey: target.projectKey, worktreeId: target.worktreeId });
}

// The header whose menu is open, so it keeps its hover actions shown.
const menuGroupKey = ref<string | undefined>();
const MOVE_UP = 'moveUp';
const MOVE_DOWN = 'moveDown';
const NEW_CHAT = 'newChat';

async function openGroupMenu(row: HeaderRow, anchor: OverlayRect): Promise<void> {
  const key = headerKey(row);
  activeKey.value = `group:${key}`;
  const group = row.kind === 'worktreeGroup' ? row.group : undefined;
  if (group?.status === 'pending') return;
  const at = shownMovable.value.indexOf(key);
  const items: OverlayMenuItem[] = group
    ? [
        ...(group.newChatIn ? [{ kind: 'item', id: NEW_IN_WORKTREE, label: t('worktree.newChatHere'), icon: 'plus' } as const, { kind: 'separator' } as const] : []),
        ...(group.worktreeId !== undefined && group.finish !== undefined ? finishMenuItems(t, group.finish, group.baseBranch) : []),
        { kind: 'separator' },
        { kind: 'item', id: MOVE_UP, label: t('chats.group.moveUp'), disabled: at <= 0 },
        { kind: 'item', id: MOVE_DOWN, label: t('chats.group.moveDown'), disabled: at < 0 || at === shownMovable.value.length - 1 },
      ]
    : [{ kind: 'item', id: NEW_CHAT, label: t('chats.group.newChat'), icon: 'plus' }];
  menuGroupKey.value = key;
  const label = group ? visibleText(group.branch) : t('chats.group.projectFolder');
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('chats.menuLabel', { title: label }), anchor, items: tidyMenu(items) }).finally(() => {
    if (menuGroupKey.value === key) menuGroupKey.value = undefined;
  });
  if (answer.kind !== 'menu') return;
  const action = finishActionOf(answer.itemId);
  if (action && group) finishGroup(group, action);
  else if (answer.itemId === NEW_IN_WORKTREE || answer.itemId === NEW_CHAT) newChatInGroup(row);
  else if (answer.itemId === MOVE_UP) feedback.step(key, -1);
  else if (answer.itemId === MOVE_DOWN) feedback.step(key, 1);
}

function onGroupMenu(row: HeaderRow, event: MouseEvent): void {
  void openGroupMenu(row, { x: Math.max(0, event.clientX), y: Math.max(0, event.clientY), width: 0, height: 0 });
}

function onHeaderKeydown(event: KeyboardEvent, row: HeaderRow, index: number): boolean {
  const group = row.kind === 'worktreeGroup' ? row.group : undefined;
  const folded = foldedKeys.value.includes(headerKey(row));
  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    if (row.kind === 'worktreeGroup' && row.movable) feedback.step(row.group.key, event.key === 'ArrowUp' ? -1 : 1);
  } else if (event.key === 'Enter' || event.key === ' ' || (event.key === 'ArrowRight' && folded) || (event.key === 'ArrowLeft' && !folded)) toggleFold(row);
  else if (event.key === 'Delete' && group) deleteGroup(group);
  else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    reveal(index);
    void openGroupMenu(row, rectOf(headerElement(headerKey(row))));
  } else return false;
  return true;
}

function onChatKeydown(event: KeyboardEvent, chat: ShellChat, index: number): boolean {
  if (event.key === 'Enter' || event.key === ' ') select(chat);
  else if (event.key === 'F2' && offers(chat, 'rename')) startRename(chat);
  else if (event.key === 'Delete' && offers(chat, 'delete')) void confirmDelete(chat);
  else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    reveal(index);
    const element = rowElement(chat);
    void openMenu(chat, rectOf(element), element);
  } else return false;
  return true;
}

function onKeydown(event: KeyboardEvent): void {
  const index = activeIndex.value;
  const row = activeRow.value;
  if (!row || row.kind === 'group') return;
  if (event.key === 'ArrowDown' && !event.altKey) moveTo(index + 1, 1);
  else if (event.key === 'ArrowUp' && !event.altKey) moveTo(index - 1, -1);
  else if (event.key === 'Home') moveTo(0, 1);
  else if (event.key === 'End') moveTo(rows.value.length - 1, -1);
  else if (!(row.kind === 'chat' ? onChatKeydown(event, row.chat, index) : onHeaderKeydown(event, row, index))) return;
  event.preventDefault();
}

function onGroupingKeydown(event: KeyboardEvent): void {
  const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[event.key];
  if (step === undefined) return;
  event.preventDefault();
  const next = CHAT_GROUPINGS[(CHAT_GROUPINGS.indexOf(props.grouping) + step + CHAT_GROUPINGS.length) % CHAT_GROUPINGS.length]!;
  emit('grouping', next);
  void nextTick(() => document.getElementById(`${groupingId}-${next}`)?.focus());
}

function focusList(): void {
  void nextTick(() => containerProps.ref.value?.focus());
}

function toggleSearch(): void {
  searchOpen.value = !searchOpen.value;
  query.value = '';
  if (searchOpen.value) void nextTick(() => document.getElementById(searchId)?.focus());
}

function onSearchKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    searchOpen.value = false;
    query.value = '';
    focusList();
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    focusList();
  }
}

function toggleTagFilter(tag: string): void {
  tagFilter.value = tagFilter.value === tag ? undefined : tag;
}

// The chip row is one line; chips that wrap past it hide and the "all tags" button lists every tag.
const chipRow = ref<HTMLElement | null>(null);
const visibleChips = ref(Number.POSITIVE_INFINITY);
const orderedTags = computed(() => {
  const active = tagFilter.value;
  const byCount = tags.value;
  const pinned = active === undefined ? undefined : byCount.find((entry) => entry.tag === active);
  return pinned ? [pinned, ...byCount.filter((entry) => entry !== pinned)] : byCount;
});
const hiddenChips = computed(() => Math.max(0, orderedTags.value.length - visibleChips.value));

function measureChips(): void {
  const chips = [...(chipRow.value?.children ?? [])] as HTMLElement[];
  const firstTop = chips[0]?.offsetTop ?? 0;
  const fitting = chips.findIndex((chip) => chip.offsetTop > firstTop);
  visibleChips.value = fitting < 0 ? chips.length : fitting;
}
let chipObserver: ResizeObserver | undefined;
watch(chipRow, (element) => {
  chipObserver?.disconnect();
  if (!element) return;
  chipObserver = new ResizeObserver(measureChips);
  chipObserver.observe(element);
});
watch(orderedTags, () => void nextTick(measureChips), { flush: 'post' });
onBeforeUnmount(() => chipObserver?.disconnect());

// Main takes at most MAX_OVERLAY_ITEMS menu items, so the menu lists the most used tags, the active filter among them.
async function openAllTags(event: MouseEvent): Promise<void> {
  const sorted = orderedTags.value.slice(0, MAX_OVERLAY_ITEMS).sort((a, b) => a.tag.localeCompare(b.tag));
  const answer = await props.api.requestOverlay({
    kind: 'menu',
    label: t('chats.allTags'),
    anchor: rectOf(event.currentTarget as Element | null),
    filterPlaceholder: t('chats.filterTags', { count: sorted.length }),
    items: sorted.map((entry, index) => ({
      kind: 'item',
      id: String(index),
      label: entry.tag,
      icon: 'tag',
      shortcut: String(entry.count),
      checked: entry.tag === tagFilter.value,
    })),
  });
  if (answer.kind !== 'menu') return;
  const picked = sorted[Number(answer.itemId)];
  if (picked) toggleTagFilter(picked.tag);
}

function newChat(): void {
  void props.api.newChat();
}

// The current row: the selected chat's, focused through the list; false when the list has no rows.
function focusCurrentRow(): boolean {
  const container = containerProps.ref.value;
  if (!container || rows.value.length === 0) return false;
  activeKey.value = props.selectedChatId === undefined ? undefined : `chat:${props.selectedChatId}`;
  reveal(activeIndex.value);
  container.focus();
  return true;
}

defineExpose({
  focus: focusCurrentRow,
  focusRowOrList: (): void => {
    if (!focusCurrentRow()) containerProps.ref.value?.focus();
  },
});
</script>

<template>
  <!-- The work column's body: always open, it fills the height the header and the dock leave. -->
  <section
    data-testid="sidebar-chats"
    :aria-labelledby="headingId"
    class="flex min-h-0 flex-col"
  >
    <!-- The list bar: the heading, the grouping pair, then search. -->
    <div
      data-testid="chats-list-bar"
      class="flex h-7 shrink-0 items-center gap-1 ps-3 pe-2"
    >
      <h3
        :id="headingId"
        class="flex min-w-0 items-baseline gap-1.5 text-12 font-semibold text-(--d-muted)"
      >
        <span class="truncate">{{ t('chats.heading') }}</span>
        <span
          v-if="list"
          data-testid="chats-count"
          class="font-mono text-10.5 font-normal text-(--d-faint)"
        >{{ allChats.length }}</span>
      </h3>
      <span class="flex-1" />
      <!-- One global choice; a radio pair of icon buttons with roving focus, which no shadcn part draws as icons. -->
      <div
        role="radiogroup"
        data-testid="chat-grouping"
        :aria-label="t('chats.groupBy')"
        class="flex items-center gap-px"
        @keydown="onGroupingKeydown"
      >
        <Button
          v-for="mode in CHAT_GROUPINGS"
          :id="`${groupingId}-${mode}`"
          :key="mode"
          type="button"
          variant="ghost"
          size="icon-sm"
          role="radio"
          data-testid="chat-grouping-option"
          :data-mode="mode"
          :aria-checked="grouping === mode"
          :tabindex="grouping === mode ? 0 : -1"
          :class="[TOOLBAR_BUTTON, grouping === mode ? 'bg-(--d-hover) text-(--d-text)' : '']"
          :aria-label="t(mode === 'worktree' ? 'chats.byWorktree' : 'chats.byDate')"
          :title="t(mode === 'worktree' ? 'chats.byWorktree' : 'chats.byDate')"
          @click="emit('grouping', mode)"
        >
          <GitBranch
            v-if="mode === 'worktree'"
            aria-hidden="true"
          />
          <Calendar
            v-else
            aria-hidden="true"
          />
        </Button>
      </div>
      <span
        aria-hidden="true"
        class="mx-0.5 h-3.5 w-px bg-(--d-border)"
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="chat-search-toggle"
        :class="[TOOLBAR_BUTTON, searchOpen ? 'bg-(--d-hover) text-(--d-text)' : '']"
        :aria-label="t('chats.search')"
        :title="t('chats.search')"
        :aria-expanded="searchOpen"
        :aria-controls="searchId"
        @click="toggleSearch"
      >
        <Search
          aria-hidden="true"
          class="size-3.25"
        />
      </Button>
    </div>
    <!-- The body, not the list bar, is the sidebar scope root. -->
    <div
      data-theme-scope="sidebar"
      class="flex min-h-0 flex-1 flex-col"
    >
      <div
        v-if="searchOpen"
        class="d-pop-in px-2.5 pt-0.5 pb-1.5"
      >
        <!-- The label draws the field around the icon and a bare input; Input's own box would be replaced wholesale. -->
        <label class="flex h-7 items-center gap-1.75 rounded-7 border border-(--d-border2) bg-(--d-input) px-2.25 focus-within:border-(--d-accent-fill)">
          <Search
            aria-hidden="true"
            class="size-3 shrink-0 text-(--d-faint)"
          />
          <input
            :id="searchId"
            v-model="query"
            type="search"
            data-testid="chat-search"
            :maxlength="MAX_SEARCH_LENGTH"
            :aria-label="t('chats.search')"
            :aria-controls="listId"
            :placeholder="t('chats.searchPlaceholder', { project: projectName })"
            class="min-w-0 flex-1 border-0 bg-transparent text-xs text-(--d-text) focus-visible:outline-hidden placeholder:text-(--d-faint)"
            @keydown="onSearchKeydown"
          >
        </label>
      </div>

      <div
        v-if="tags.length > 0"
        class="flex min-w-0 items-center gap-1 px-2.5 pb-1.5"
      >
        <div
          ref="chipRow"
          role="group"
          :aria-label="t('chats.tagFilters')"
          class="flex h-5 min-w-0 flex-1 flex-wrap gap-1 overflow-hidden"
        >
          <Button
            v-for="(entry, index) in orderedTags"
            :key="entry.tag"
            type="button"
            variant="outline"
            size="sm"
            data-testid="tag-chip"
            :data-tag="entry.tag"
            :aria-pressed="entry.tag === tagFilter"
            :aria-label="t('chats.tagChip', { tag: entry.tag, n: entry.count }, entry.count)"
            :title="entry.tag === tagFilter ? t('chats.clearTagFilter') : t('chats.showTagged', { tag: entry.tag })"
            class="flex h-5 shrink-0 justify-start gap-1 rounded-full px-2 text-11 font-normal transition-none hover:border-(--d-accent-fill) [&_svg]:size-2.5"
            :class="[
              entry.tag === tagFilter
                ? 'border-(--d-border2) bg-(--d-hover) text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text)'
                : 'border-(--d-border) bg-transparent text-(--d-muted) hover:bg-transparent hover:text-(--d-muted)',
              index >= visibleChips ? 'invisible' : '',
            ]"
            @click="toggleTagFilter(entry.tag)"
          >
            <TagDot :color="tagColor(entry.tag)" />
            <span class="max-w-20 min-w-0 truncate">{{ entry.tag }}</span>
            <span
              class="shrink-0 font-mono text-10"
              :class="entry.tag === tagFilter ? 'text-(--d-faint-text)' : 'text-(--d-faint)'"
            >{{ entry.count }}</span>
            <X
              v-if="entry.tag === tagFilter"
              aria-hidden="true"
              class="size-2.5 shrink-0"
            />
          </Button>
        </div>
        <Button
          v-if="hiddenChips > 0"
          type="button"
          variant="outline"
          size="sm"
          data-testid="all-tags"
          class="flex h-5 shrink-0 gap-0.75 rounded-full border-(--d-border) bg-transparent px-1.75 text-11 font-normal text-(--d-muted) transition-none hover:border-(--d-accent-fill) hover:bg-transparent hover:text-(--d-text) [&_svg]:size-2.5"
          :aria-label="t('chats.moreTags', { count: hiddenChips })"
          :title="t('chats.allTags')"
          aria-haspopup="menu"
          @click="openAllTags"
        >
          +{{ hiddenChips }}
          <ChevronDown
            aria-hidden="true"
            class="size-2.5"
          />
        </Button>
      </div>

      <p
        v-if="noMatch"
        class="d-fade-in px-4 py-3.5 text-center text-xs text-(--d-faint)"
        data-testid="chats-no-match"
      >
        {{ t('chats.noMatch') }}
      </p>
      <div
        v-if="isEmpty"
        class="flex d-fade-in flex-col items-center gap-2 px-4 py-4.5 text-center text-xs text-(--d-muted)"
        data-testid="chats-empty"
      >
        <MessageSquareDashed
          aria-hidden="true"
          class="size-5.5 text-(--d-faint)"
        />
        {{ t('chats.empty', { project: projectName }) }}
        <Button
          type="button"
          variant="outline"
          :class="STATE_ACTION"
          @click="newChat"
        >
          {{ t('chats.startFirst') }}
        </Button>
      </div>
      <div
        v-if="loadFailed"
        class="flex d-fade-in flex-col items-center gap-2 px-4 py-3.5 text-center text-xs"
        data-testid="chats-load-failed"
      >
        <p
          role="alert"
          class="text-(--d-danger)"
        >
          {{ t('chats.loadFailed') }}
        </p>
        <Button
          type="button"
          variant="outline"
          :class="STATE_ACTION"
          @click="refresh"
        >
          {{ t('chats.retry') }}
        </Button>
      </div>

      <!-- A virtualized listbox with aria-activedescendant; no shadcn part virtualizes its rows. -->
      <div
        v-bind="containerProps"
        :id="listId"
        role="listbox"
        :tabindex="rows.length > 0 ? 0 : -1"
        data-testid="chat-list"
        :aria-label="t('chats.listLabel', { project: projectName })"
        :aria-describedby="helpId"
        :aria-activedescendant="activeDescendant"
        class="group/list relative min-h-0 flex-1 overflow-x-hidden px-1.5 pb-2 focus-visible:outline-hidden"
        @keydown="onKeydown"
        @pointerdown="onPointerDown"
        @click.capture="onClickCapture"
      >
        <div v-bind="wrapperProps">
          <div
            v-for="{ data: row, index } in visibleRows"
            :key="rowKey(row)"
            role="none"
            v-bind="dragAttrs(row)"
            :style="{ height: `${rowHeight(row)}px` }"
            :class="row.kind === 'chat' ? 'py-px' : isHeader(row) ? 'pt-0.5 data-dragging:relative data-dragging:z-5 data-dragging:rounded-lg data-dragging:bg-(--d-card) data-dragging:shadow-(--d-shadow)' : ''"
          >
            <ChatGroupLabel
              v-if="row.kind === 'group'"
              :group="row.group"
            />
            <WorktreeGroupRow
              v-else-if="isHeader(row)"
              :row="row"
              :option-id="optionId(index)"
              :active="index === activeIndex"
              :menu-open="menuGroupKey === headerKey(row)"
              @toggle="toggleFold(row)"
              @menu="onGroupMenu(row, $event)"
              @actions="openGroupMenu(row, rectOf($event))"
              @new-here="newChatInGroup(row)"
              @finish="row.kind === 'worktreeGroup' && finishGroup(row.group, $event)"
            />
            <ChatRow
              v-else
              :chat="row.chat"
              :nested="row.nested"
              :tag-color="row.chat.tag ? tagColor(row.chat.tag) : undefined"
              :option-id="optionId(index)"
              :selected="row.chat.id === selectedChatId"
              :active="index === activeIndex"
              :renaming="row.chat.id === renamingId"
              :opens-here="canOpenHere(row.chat)"
              :menu-open="row.chat.id === menuChatId"
              :starred="starredIds.has(row.chat.id)"
              :class="arrived.has(row.chat.id) ? 'd-row-arrive' : ''"
              @animationend.self="settled(row.chat.id)"
              @select="select(row.chat)"
              @new-here="newChatHere(row.chat)"
              @menu="onRowMenu(row.chat, $event)"
              @actions="onRowActions(row.chat, $event)"
              @star="toggleStar(row.chat)"
              @rename="startRename(row.chat)"
              @tag="pickTag(row.chat, rectOf(rowElement(row.chat)))"
              @delete="confirmDelete(row.chat)"
              @filter-tag="toggleTagFilter"
              @commit-rename="commitRename(row.chat, $event)"
              @cancel-rename="cancelRename"
            />
          </div>
        </div>
        <div
          v-if="dropLine !== null"
          aria-hidden="true"
          data-testid="chat-group-drop-line"
          class="pointer-events-none absolute inset-x-1.5 z-6 h-0.5 -translate-y-1/2 rounded-full bg-(--d-accent-fill)"
          :style="{ top: `${dropLine}px` }"
        />
      </div>
      <p
        :id="helpId"
        class="sr-only"
      >
        {{ t('chats.keyboardHelp') }}
      </p>
      <p
        role="status"
        class="sr-only"
        data-testid="chat-group-moved"
      >
        {{ moveAnnouncement }}
      </p>
    </div>
  </section>
</template>
