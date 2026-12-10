<script setup lang="ts">
import { computed, inject, nextTick, provide, ref, shallowRef, toRaw, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useElementSize, useWindowSize } from '@vueuse/core';
import { boundChatView, boundGraphChoices, boundRepositoryViewStates, MAX_SEARCH_VIEW_STATES, MIN_SECTION_SIZE, MIN_SIDEBAR_WIDTH, TOOL_IDS, type DamoclesShellApi, type FileRef, type GraphRefChoice, type SearchViewState, type ShellChatView, type ShellDockLayout, type ShellLayout, type ScmViewOptions, type ShellSidebarLayout, type ShellStarredChat, type ShellState, type ToolId } from '../../preload/shell-channels';
import { CHAT_LIST_STORE } from '../chat-list-store';
import { projectHost } from '../project-host';
import { revealTool, setDockHeight, shownDock } from '../../preload/sidebar-dock';
import { remPx } from '@/composables/useRemPx';
import { useHostConnection } from '@/composables/useHostConnection';
import { atRootScale, GRID_SASH_REM, paneBounds, SASH_KEY_STEP_REM, SECTION_HEADER_REM, SIDEBAR_CHROME_REM, storedMinimum } from '../layout';
import ProjectRail from './ProjectRail.vue';
import ProjectHeader from './ProjectHeader.vue';
import SidebarNotices from './SidebarNotices.vue';
import FolderCard from './FolderCard.vue';
import type { RailNotices } from './sidebar-notices';
import { folderAbsent } from '../folder-state';
import SidebarFrame from './SidebarFrame.vue';
import ChatsSection from './ChatsSection.vue';
import ToolsDock from './ToolsDock.vue';
import FilesSection from './FilesSection.vue';
import PortsSection from './PortsSection.vue';
import { createWslReopens, wslNoticeDistro } from './wsl-reopen';
import SearchSection from '../search/SearchSection.vue';
import ScmSection from '../scm/ScmSection.vue';
import RepositoriesSection from '../scm/RepositoriesSection.vue';
import GraphSection from '../graph/GraphSection.vue';
import { ALWAYS_SHOW_SECTION_ACTIONS } from './sidebar-section';
import { COLUMN_MIN_PX, gridAreas, gridMinWidth } from '../layout/layout-model';
import { moveSash, sashRange, sidebarColumn, yieldTo, type SidebarPart, type SizedPart, type SplitItem } from '../layout/section-sizes';

defineOptions({ name: 'ShellSidebar' });

const props = defineProps<{ api: DamoclesShellApi; state: ShellState }>();
const { t } = useI18n();
provide(ALWAYS_SHOW_SECTION_ACTIONS, computed(() => props.state.sidebar.alwaysShowHeaderActions));

// What the rail has to say, which the work column's notices card shows, and the reopens in WSL both start.
const railNotices = shallowRef<RailNotices>({ lookSaved: '' });
const wslReopens = createWslReopens(props.api);

const frame = ref<InstanceType<typeof SidebarFrame> | null>(null);
const root = computed(() => frame.value?.root ?? null);
const projects = ref<InstanceType<typeof ProjectRail> | null>(null);
const chats = ref<InstanceType<typeof ChatsSection> | null>(null);
const files = ref<InstanceType<typeof FilesSection> | null>(null);
// The chat list and the dock below it, which share this box's height.
const split = ref<HTMLElement | null>(null);
const { width: windowWidth } = useWindowSize();
const { height: splitHeight } = useElementSize(split);

// The sidebar owns its width, tools dock, chat view and Search states: it edits them here and reports them, and main's
// replace them only when main replaced the layout itself, so a state push carrying older ones never undoes a change.
// Shallow and raw: every change replaces the whole object, and the context bridge cannot clone a Vue proxy.
const sidebarPart = (state: ShellLayout): ShellSidebarLayout => {
  const { sidebarWidth, dock, search, scm, repositories, graph, chatView } = toRaw(state);
  return { sidebarWidth, dock, search, scm, repositories, graph, chatView };
};
const layout = shallowRef<ShellSidebarLayout>(sidebarPart(props.state.layout));
watch(() => props.state.layoutRevision, () => {
  layout.value = sidebarPart(props.state.layout);
});
const dragging = ref<{ pointerId: number; startX: number; startWidth: number } | null>(null);

const selectedProject = computed(() => props.state.projects.find((project) => project.key === props.state.selected.projectKey));
// The selected project's host as its banner shows it: away once a drop outlasted the grace, or while it is not connected at all.
const selectedHost = computed(() => projectHost(props.state.hosts, selectedProject.value));
const portsHost = computed(() => (selectedProject.value && selectedProject.value.authority.kind !== 'local' ? selectedHost.value : undefined));
// Ports forwards for a remote project whose host main forwards ports for, as PortsSection reads it.
const portsOffered = ref(false);
const available = computed(() => new Set<ToolId>(TOOL_IDS.filter((tool) => tool !== 'ports' || (portsHost.value !== undefined && portsOffered.value))));
// What the dock shows for this project; derived, never stored.
const shown = computed(() => shownDock(layout.value.dock, available.value));
const toolCollapsed = (tool: ToolId): boolean => shown.value.folded || (shown.value.open !== tool && !shown.value.splits.some((split) => split.tool === tool));
// A folder that is not there, or one whose move is under way or was refused, shows its folder card in the chat list's place.
const locating = computed(() => (selectedProject.value && folderAbsent(selectedProject.value) ? selectedProject.value : undefined));
// Focus in a folder card that goes (Remove project, another project, the folder back) moves to the rail, else the current
// row; pre flush reads it while the card is still there.
const folderCard = ref<HTMLElement | null>(null);
watch(() => locating.value?.key, async (now, before) => {
  if (before === undefined || now === before || !folderCard.value?.contains(document.activeElement)) return;
  await nextTick();
  if (!projects.value?.focus()) focusCurrentRow();
}, { flush: 'pre' });

// The layout main stores is px; its minimums are px at the default font, so they follow the root font and density here.
const minWidth = computed(() => storedMinimum(MIN_SIDEBAR_WIDTH));
const minSection = computed(() => storedMinimum(MIN_SECTION_SIZE));
const gridMin = computed(() => gridMinWidth(gridAreas(props.state.layout.grid), atRootScale(COLUMN_MIN_PX), remPx(GRID_SASH_REM)));
const maxWidth = computed(() => Math.max(minWidth.value, windowWidth.value - gridMin.value));
const width = computed(() => Math.min(Math.max(layout.value.sidebarWidth, minWidth.value), maxWidth.value));
// The sash's value and bounds are whole px in one rounding, so End's value equals aria-valuemax; the stored width keeps its fraction.
const sashMin = computed(() => Math.ceil(minWidth.value));
const sashMax = computed(() => Math.max(sashMin.value, Math.floor(maxWidth.value)));
const sashNow = computed(() => Math.min(Math.max(Math.round(width.value), sashMin.value), sashMax.value));

// The chat list over the dock; the dock's size is its pane bodies, one minimum each.
const closed = computed((): Record<SidebarPart, boolean> => ({ chats: false, dock: shown.value.folded }));
const minimums = computed((): Record<SidebarPart, number> => ({ chats: minSection.value, dock: paneBounds().min * (1 + shown.value.splits.length) }));
const paneHeaders = computed(() => (shown.value.folded ? 0 : 1 + shown.value.splits.length));
const column = computed(() => sidebarColumn({
  height: splitHeight.value,
  chrome: remPx(SIDEBAR_CHROME_REM + paneHeaders.value * SECTION_HEADER_REM),
  closed: closed.value,
  stored: { dock: layout.value.dock.height },
  min: minimums.value,
}));
const sizes = computed(() => column.value.sizes);
const dockBody = computed(() => column.value.items[1]!.size);
const emit = defineEmits<{ slide: [running: boolean] }>();

// VS Code's SplitView (`splitview.ts`): the sash between the chat list and the dock moves the height between them, and is
// disabled when neither side has any to give.
const splitItems = computed(() => column.value.items);
// The dock's sash, whose value is the dock's pane bodies.
const dockSash = computed(() => {
  const size = Math.round(dockBody.value);
  const range = sashRange(splitItems.value, 0);
  return { min: size - range.max, max: size - range.min, disabled: range.min >= 0 && range.max <= 0 };
});
// The parts when a sash drag started: the drag moves from them, so dragging back restores what it took.
let dragBase: readonly SplitItem[] | undefined;

const wslNotice = computed(() => {
  const project = selectedProject.value;
  const distro = project && wslNoticeDistro(project);
  return project && distro !== undefined ? { projectKey: project.key, projectName: project.name, distro } : undefined;
});
// D31: Files, Search, Source control and Repositories read the folder shown for the selected project, by its root key.
const shownFolder = computed(() => (selectedProject.value ? props.state.shownFolders[selectedProject.value.key] : undefined));
const viewKey = computed(() => shownFolder.value?.rootKey ?? selectedProject.value?.key);
// a worktree's folder of a project that is not there may still be there
const filesPresence = computed(() => (viewKey.value === selectedProject.value?.key ? selectedProject.value?.presence : undefined));
const hostView = useHostConnection(() => (selectedHost.value ? { hostId: selectedHost.value.hostId, connected: selectedHost.value.connection === 'connected', reconnect: selectedHost.value.reconnect } : undefined));
const filesAway = computed(() => {
  const project = selectedProject.value;
  if (!project || project.authority.kind === 'local') return false;
  return selectedHost.value?.reconnect ? hostView.shown.value !== undefined : project.connection !== 'connected';
});

// A folded dock keeps the size it had, so it unfolds at that size even after the sidebar got shorter.
function report(): void {
  layout.value = { ...layout.value, sidebarWidth: width.value, dock: setDockHeight(layout.value.dock, sizes.value.dock) };
  props.api.reportSidebarLayout(layout.value);
}

function setDockSize(size: number): void {
  layout.value = { ...layout.value, dock: setDockHeight(layout.value.dock, Math.round(size)) };
}

// The dock as its tabs, menus, panes and sashes change it; an unfold makes room for it, keeping its stored height.
function changeDock(dock: ShellDockLayout, done: boolean): void {
  const before = sizes.value;
  const wasFolded = shown.value.folded;
  layout.value = { ...layout.value, dock };
  if (wasFolded && !dock.folded && splitHeight.value > 0 && column.value.fixed.includes('dock')) {
    setDockSize(yieldTo<SizedPart>(before, column.value.fixed, column.value.room, minimums.value, 'dock', dock.height).dock);
  }
  if (done) report();
}

// A tool's expand (Find in Folder, Reveal in Files, a Source control focus, Search): its tab opens unless it shows already.
function reveal(tool: ToolId): void {
  const dock = revealTool(layout.value.dock, tool, available.value);
  if (dock !== layout.value.dock) changeDock(dock, true);
}

function startRowDrag(): void {
  dragBase = splitItems.value;
}

function endRowDrag(): void {
  dragBase = undefined;
  report();
}

// The dock sash's value is the dock's size, which grows as it moves up; it moves from where its drag started, so dragging
// back restores what it took.
function resizeDock(size: number): void {
  const items = dragBase ?? splitItems.value;
  const next = moveSash(items, 0, Math.round(items[1]!.size) - size);
  if (column.value.fixed.includes('dock')) setDockSize(next[1]!);
}

// The project's Search query and toggles; the most recently saved projects stay within MAX_SEARCH_VIEW_STATES.
function saveSearchView(projectKey: string, state: SearchViewState): void {
  const { [projectKey]: _previous, ...others } = layout.value.search;
  const kept = Object.entries(others).slice(-(MAX_SEARCH_VIEW_STATES - 1));
  layout.value = { ...layout.value, search: { ...Object.fromEntries(kept), [projectKey]: state } };
  report();
}

// The Repositories rows the user expanded in a project (AD8), that project now the newest; main takes the report only within
// the bounds boundRepositoryViewStates keeps.
function saveRepositoryRows(projectKey: string, rows: readonly string[]): void {
  const { [projectKey]: _previous, ...others } = layout.value.repositories;
  layout.value = { ...layout.value, repositories: boundRepositoryViewStates({ ...others, [projectKey]: rows }) };
  report();
}

// The Graph's ref choice for a repository (AD8), that repository now the newest; main takes the report only within the bounds
// boundGraphChoices keeps.
function saveGraphChoice(root: string, choice: GraphRefChoice): void {
  const { [root]: _previous, ...others } = layout.value.graph;
  layout.value = { ...layout.value, graph: boundGraphChoices({ ...others, [root]: choice }) };
  report();
}

// The chat list's grouping, one choice for every project; main takes the report only within boundChatView's bounds.
function saveChatView(view: ShellChatView): void {
  layout.value = { ...layout.value, chatView: boundChatView(view) };
  report();
}

// A project's folded chat groups, that project now the newest.
function saveFoldedGroups(projectKey: string, folded: readonly string[]): void {
  const { [projectKey]: _previous, ...others } = layout.value.chatView.folded;
  saveChatView({ grouping: layout.value.chatView.grouping, folded: { ...others, [projectKey]: folded } });
}

// App.vue's, which the starred tabs share
const chatListStore = inject(CHAT_LIST_STORE);
if (!chatListStore) throw new Error('No page provides CHAT_LIST_STORE');
const selectedChatList = computed(() => (props.state.chatList?.projectKey === props.state.selected.projectKey ? props.state.chatList : undefined));
// one empty list each, so a render does not hand the chat list a new order to settle a drag on
const NO_STARS: readonly ShellStarredChat[] = [];
const NO_KEYS: readonly string[] = [];

// Source control's View & Sort, one choice for every project as in VS Code.
function saveScmView(patch: Partial<ScmViewOptions>): void {
  layout.value = { ...layout.value, scm: { ...layout.value.scm, ...patch } };
  report();
}

function setWidth(next: number): void {
  layout.value = { ...layout.value, sidebarWidth: Math.round(Math.min(Math.max(next, minWidth.value), maxWidth.value)) };
}

function onSashDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  event.preventDefault();
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  dragging.value = { pointerId: event.pointerId, startX: event.clientX, startWidth: width.value };
}

function onSashMove(event: PointerEvent): void {
  if (dragging.value?.pointerId !== event.pointerId) return;
  setWidth(dragging.value.startWidth + event.clientX - dragging.value.startX);
}

function onSashUp(event: PointerEvent): void {
  if (dragging.value?.pointerId !== event.pointerId) return;
  dragging.value = null;
  report();
}

function onSashKeydown(event: KeyboardEvent): void {
  const step = remPx(SASH_KEY_STEP_REM);
  const next = ({ ArrowLeft: width.value - step, ArrowRight: width.value + step, Home: minWidth.value, End: maxWidth.value } as Record<string, number>)[event.key];
  if (next === undefined) return;
  event.preventDefault();
  setWidth(next);
  report();
}

// F6 parts: focus anywhere in the sidebar is the sidebar part; leaving it (to the title bar or a chat view) is none.
function onFocusIn(): void {
  props.api.reportFocusedPart('sidebar');
}

function onFocusOut(event: FocusEvent): void {
  if (event.relatedTarget instanceof Node && root.value?.contains(event.relatedTarget)) return;
  props.api.reportFocusedPart(null);
}

// F6 lands on the current row: the selected chat, or the selected project's avatar when the chat list cannot take focus.
function focusCurrentRow(): void {
  if (chats.value?.focus()) return;
  if (projects.value?.focus()) return;
  root.value?.querySelector<HTMLElement>('button')?.focus();
}

defineExpose({
  focusCurrentRow,
  // a stable place for focus whose control went: the Chats list's current row, else the list itself, else the current row
  focusChats: (): void => {
    if (chats.value) chats.value.focusRowOrList();
    else focusCurrentRow();
  },
  // Reveal in Files: the editor tab's file, selected and scrolled into view in the tree.
  revealFile: (file: FileRef): Promise<void> | undefined => files.value?.reveal(file),
});
</script>

<template>
  <SidebarFrame
    ref="frame"
    data-testid="sidebar"
    data-shell-region="sidebar"
    :width="width"
    :visible="state.layout.sidebarVisible"
    :resizing="dragging !== null"
    @slide="emit('slide', $event)"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
  >
    <ProjectRail
      ref="projects"
      :api="api"
      :projects="state.projects"
      :selected-key="state.selected.projectKey"
      :hosts="state.hosts"
      :view="state.projectsView"
      :groups="state.projectGroups"
      :platform="state.platform"
      :relocation-notice="state.relocationNotice"
      :wsl-reopens="wslReopens"
      @notices="railNotices = $event"
    />
    <!-- The work column: everything about the selected project. Logical properties, so it mirrors in a right-to-left page. -->
    <div
      data-testid="work-column"
      class="flex min-w-0 flex-1 flex-col"
    >
      <ProjectHeader
        :api="api"
        :project="selectedProject"
        :host="selectedHost"
        :project-key="state.selected.projectKey"
        :new-chat-shortcut="state.shortcuts.newChat"
      />
      <!-- While the sidebar is hidden, the chat's own banner names the host instead. -->
      <SidebarNotices
        :api="api"
        :host="state.layout.sidebarVisible ? selectedHost : undefined"
        :rail="railNotices"
        :wsl="wslNotice"
        :wsl-reopens="wslReopens"
        @yield-focus="focusCurrentRow"
      />
      <div
        ref="split"
        data-testid="sidebar-split"
        class="flex min-h-0 flex-1 flex-col"
      >
        <div
          v-if="locating"
          ref="folderCard"
          data-testid="folder-card-scroll"
          class="overflow-y-auto px-2 pb-2"
          :style="{ flex: '1 1 0px', minHeight: `${minSection}px` }"
        >
          <FolderCard
            :key="locating.key"
            :api="api"
            :project="locating"
          />
        </div>
        <ChatsSection
          v-else
          ref="chats"
          :api="api"
          :store="chatListStore"
          :project-key="state.selected.projectKey"
          :state-revision="state.revision"
          :project-name="selectedProject?.name ?? t('projects.home')"
          :selected-chat-id="state.selected.chatId"
          :new-chat-in-worktree-shortcut="state.shortcuts.newChatInWorktree"
          :tag-colors="state.tagColors"
          :tag-colors-full="state.tagColorsFull"
          :grouping="layout.chatView.grouping"
          :folded="state.selected.projectKey !== undefined ? layout.chatView.folded[state.selected.projectKey] ?? NO_KEYS : NO_KEYS"
          :worktree-order="selectedChatList?.worktreeOrder ?? NO_KEYS"
          :starred="selectedChatList?.starred ?? NO_STARS"
          :style="{ flex: '1 1 0px', minHeight: `${minSection}px` }"
          @grouping="saveChatView({ ...layout.chatView, grouping: $event })"
          @folded="saveFoldedGroups"
        />
        <ToolsDock
          :api="api"
          :dock="layout.dock"
          :available="available"
          :body-size="dockBody"
          :sash="dockSash"
          @change="changeDock"
          @sash-start="startRowDrag()"
          @sash-resize="resizeDock"
          @sash-commit="endRowDrag()"
        >
          <!-- Files lists an open project; the home folder a chat may run in is no project, so it shows the open-a-project hint. -->
          <FilesSection
            ref="files"
            :api="api"
            :project-key="viewKey"
            :shown="shownFolder"
            :new-chat-in-worktree-shortcut="state.shortcuts.newChatInWorktree"
            :project-name="selectedProject?.name ?? t('projects.home')"
            :platform="state.platform"
            :project-platform="selectedProject?.platform ?? state.platform"
            :trash="selectedProject?.trash ?? true"
            :collapsed="toolCollapsed('files')"
            :away="filesAway"
            :remote="selectedProject !== undefined && selectedProject.authority.kind !== 'local'"
            :offline="selectedProject?.connection !== 'connected'"
            :transfers-unsupported-on="selectedProject?.transfersUnsupported ? selectedProject.authority.name : undefined"
            :presence="filesPresence"
            @expand="reveal('files')"
          />
          <ScmSection
            :api="api"
            :project-key="viewKey"
            :shown="shownFolder"
            :new-chat-in-worktree-shortcut="state.shortcuts.newChatInWorktree"
            :project-name="selectedProject?.name ?? t('projects.home')"
            :platform="state.platform"
            :view-mode="layout.scm.viewMode"
            :sort-key="layout.scm.sortKey"
            :collapsed="toolCollapsed('scm')"
            :sidebar-shown="state.layout.sidebarVisible"
            @expand="reveal('scm')"
            @view-options="saveScmView"
          />
          <GraphSection
            :api="api"
            :project-key="viewKey"
            :platform="state.platform"
            :choices="layout.graph"
            :collapsed="toolCollapsed('graph')"
            :sidebar-shown="state.layout.sidebarVisible"
            @choice="saveGraphChoice"
          />
          <RepositoriesSection
            :api="api"
            :project-key="viewKey"
            :platform="state.platform"
            :expanded="selectedProject ? layout.repositories[selectedProject.key] : undefined"
            :collapsed="toolCollapsed('repos')"
            @expanded="selectedProject && saveRepositoryRows(selectedProject.key, $event)"
          />
          <SearchSection
            :api="api"
            :project-key="viewKey"
            :project-name="selectedProject?.name ?? t('projects.home')"
            :platform="state.platform"
            :saved="selectedProject ? layout.search[selectedProject.key] : undefined"
            :settings="state.search"
            :shortcuts="state.shortcuts"
            :collapsed="toolCollapsed('search')"
            @expand="reveal('search')"
            @view-state="selectedProject && saveSearchView(selectedProject.key, $event)"
            @reveal-in-files="files?.reveal($event)"
          />
          <!-- A remote project's forwarded ports. -->
          <PortsSection
            v-if="selectedProject && portsHost"
            :api="api"
            :project-key="selectedProject.key"
            :host-id="portsHost.hostId"
            :host-name="portsHost.name"
            :collapsed="toolCollapsed('ports')"
            @offered="portsOffered = $event"
            @vue:unmounted="portsOffered = false"
          />
        </ToolsDock>
      </div>
    </div>
    <!-- A sash: no shadcn part covers a resize handle. -->
    <div
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      data-testid="sidebar-sash"
      :aria-label="t('sidebar.resize')"
      :aria-valuenow="sashNow"
      :aria-valuemin="sashMin"
      :aria-valuemax="sashMax"
      :aria-valuetext="t('sidebar.sizeValue', { size: sashNow })"
      class="absolute inset-y-0 right-0 z-5 w-1.25 cursor-col-resize touch-none hover:bg-(--d-accent-soft) focus-visible:bg-(--d-accent-soft)"
      @pointerdown="onSashDown"
      @pointermove="onSashMove"
      @pointerup="onSashUp"
      @pointercancel="onSashUp"
      @keydown="onSashKeydown"
    />
  </SidebarFrame>
</template>
