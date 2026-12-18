<script setup lang="ts">
import { computed, provide, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useElementSize } from '@vueuse/core';
import { characterState } from '@shared/themes/characters';
import type { RenderAppearance } from '@shared/themes/agent';
import { MIN_SECTION_SIZE, TOOL_IDS, type GridPane, type ShellGridLayout, type ToolId } from '../../preload/shell-channels';
import { shownDock } from '../../preload/sidebar-dock';
import { remPx } from '@/composables/useRemPx';
import { atRootScale, GRID_SASH_REM, paneBounds, SECTION_HEADER_REM, SIDEBAR_CHROME_REM, storedMinimum } from '../layout';
import { COLUMN_MIN_PX, gridAreas, gridTemplate, ROW_MIN_PX, slotOf, slotSizes } from '../layout/layout-model';
import { SIDEBAR_PARTS, sidebarColumn } from '../layout/section-sizes';
import { chatListRowRem, chatRowsByDate } from '../chat-list';
import { createPageCharacters, PAGE_CHARACTERS } from '../characters';
import TitleBar from '../components/TitleBar.vue';
import SidebarFrame from '../components/SidebarFrame.vue';
import ToolsDock from '../components/ToolsDock.vue';
import ToolPane from '../components/ToolPane.vue';
import RailAvatar from '../components/RailAvatar.vue';
import RailCap from '../components/RailCap.vue';
import { RAIL_GROUND } from '../components/sidebar-section';
import ProjectHeader from '../components/ProjectHeader.vue';
import ChatRow from '../components/ChatRow.vue';
import ChatGroupLabel from '../components/ChatGroupLabel.vue';
import StarredTabs from '../components/StarredTabs.vue';
import { starPlaces } from '../components/star-places';
import Sash from '../layout/Sash.vue';
import WallpaperLayer from '../themes/WallpaperLayer.vue';
import { glyphLook } from '../terminal/terminal-icons';
import { inertProjectHeaderApi, inertStarredTabsApi, inertTitleBarApi } from './render-bridge';
import { SAMPLE_SELECTED_CHAT, SAMPLE_SELECTED_NAME, SAMPLE_SELECTED_PROJECT, SAMPLE_STARRED_GROUPS, sampleChats, sampleProjects, sampleStarred, sampleTerminal, sampleTitleBarState } from './sample-window';

// The drawn preview's window: the shell's own title bar, sidebar, wallpaper layer and grid, with sample content, laid out in
// the appearance's arrangement (geometry only). The editor and terminal panes are their themed surfaces; the chat pane holds the
// starred strip above its slot, which takes the sample transcript, which the page mounts as its own app.
const props = defineProps<{ appearance: RenderAppearance; now: number }>();
const { t } = useI18n();

const arrangement = computed(() => props.appearance.arrangement);
const projects = computed(() => sampleProjects(props.appearance.platform));
const chatRows = computed(() => chatRowsByDate(sampleChats(props.now), new Date(props.now)));
const titleBarState = computed(() => ({
  ...sampleTitleBarState(props.appearance.platform, props.appearance.kind, arrangement.value, props.now),
  ...(props.appearance.wallpapers ? { wallpapers: props.appearance.wallpapers } : {}),
}));

const titleBarApi = inertTitleBarApi(props.appearance.platform);
const headerApi = inertProjectHeaderApi(props.appearance.platform);
const starredApi = inertStarredTabsApi();
const starred = computed(() => sampleStarred(props.now));
const places = computed(() => starPlaces(projects.value));
const terminal = computed(() => {
  const sample = sampleTerminal(props.appearance.platform);
  return { ...sample, glyph: glyphLook(sample.icon) };
});

const pageCharacters = createPageCharacters({
  shown: props.appearance.characters,
  states: Object.fromEntries(projects.value.map((project) => [project.key, characterState(project)])),
  selected: SAMPLE_SELECTED_PROJECT,
});
provide(PAGE_CHARACTERS, pageCharacters.characters);

// The rail in its default view, one cap per host.
const selectedSample = computed(() => projects.value.find((project) => project.key === SAMPLE_SELECTED_PROJECT));
const sampleGroups = computed(() => [...new Set(projects.value.map((project) => project.authority.key))].map((key) => {
  const members = projects.value.filter((project) => project.authority.key === key);
  const { authority, connection } = members[0]!;
  const remote = authority.kind !== 'local';
  return { key, kind: authority.kind, name: remote ? authority.name : t('projects.group.local'), connection: remote ? connection : undefined, projects: members };
}));
// The arrangement's tools as the dock shows them; the selected sample project is local, so Ports is no tab.
const SAMPLE_TOOLS: ReadonlySet<ToolId> = new Set(TOOL_IDS.filter((tool) => tool !== 'ports'));
const dock = computed(() => arrangement.value.dock);
const shownTools = computed(() => shownDock(dock.value, SAMPLE_TOOLS));
const paneShown = (tool: ToolId): boolean => !shownTools.value.folded && (shownTools.value.open === tool || shownTools.value.splits.some((split) => split.tool === tool));

// The work column as Sidebar.vue sizes it: the chat list over the dock.
const split = ref<HTMLElement | null>(null);
const { height: splitHeight } = useElementSize(split);
const chatsMin = computed(() => storedMinimum(MIN_SECTION_SIZE));
const dockBody = computed(() => {
  const headers = shownTools.value.folded ? 0 : 1 + shownTools.value.splits.length;
  const { items } = sidebarColumn({
    height: splitHeight.value,
    chrome: remPx(SIDEBAR_CHROME_REM + headers * SECTION_HEADER_REM),
    closed: { chats: false, dock: shownTools.value.folded },
    stored: { dock: dock.value.height },
    min: { chats: chatsMin.value, dock: paneBounds().min * (1 + shownTools.value.splits.length) },
  });
  return items[SIDEBAR_PARTS.indexOf('dock')]!.size;
});

// The grid as LayoutGrid places it, from the same geometry.
const gridRoot = ref<HTMLElement | null>(null);
const { width: gridWidth, height: gridHeight } = useElementSize(gridRoot);
const grid = computed<ShellGridLayout>(() => ({ ...arrangement.value.grid, maximized: null }));
const areas = computed(() => gridAreas(grid.value));
const slots = computed(() => slotSizes(grid.value, gridWidth.value, gridHeight.value, remPx(GRID_SASH_REM), atRootScale(COLUMN_MIN_PX), atRootScale(ROW_MIN_PX)));
const gridStyle = computed(() => gridTemplate(areas.value, GRID_SASH_REM, slots.value.sideWidth, slots.value.bottomHeight));
const area = (pane: GridPane): string => slotOf(grid.value, pane);
const shown = (pane: GridPane): boolean => areas.value[slotOf(grid.value, pane)];

const wallpaperLayer = ref<InstanceType<typeof WallpaperLayer> | null>(null);
const chatSlot = ref<HTMLElement | null>(null);

defineExpose({
  chatSlot,
  // settles once the wallpaper layer has drawn; a window with no wallpaper has nothing to wait for
  whenDrawn: (): Promise<void> => wallpaperLayer.value?.whenDrawn() ?? Promise.resolve(),
});
</script>

<template>
  <!-- isolate: the wallpaper layer paints over this background and under every pane -->
  <div
    class="relative isolate flex h-full min-h-0 flex-col bg-(--d-bg) text-(--d-text)"
    data-testid="sample-window"
  >
    <WallpaperLayer
      v-if="appearance.wallpapers"
      ref="wallpaperLayer"
      :wallpapers="appearance.wallpapers"
      :paused="true"
    />
    <TitleBar
      :api="titleBarApi"
      :state="titleBarState"
    />
    <div class="@container/body relative flex min-h-0 flex-1 overflow-hidden">
      <SidebarFrame
        data-render-region="sidebar"
        data-testid="sample-sidebar"
        :width="arrangement.sidebarWidth"
        :visible="true"
        :resizing="false"
        :instant="false"
      >
        <!-- ProjectRail.vue's rail and list, grouped by host as the view is by default. -->
        <div
          data-testid="sample-rail"
          class="flex w-12 shrink-0 flex-col items-center border-e border-(--d-border) pt-1.5 pb-2"
          :class="RAIL_GROUND"
        >
          <div
            data-theme-scope="sidebar"
            data-theme-scope-paint
            class="flex min-h-0 w-full flex-1 flex-col"
          >
            <div
              role="listbox"
              :aria-label="t('projects.listLabel')"
              class="flex min-h-0 flex-1 flex-col items-center gap-1.5 overflow-hidden"
            >
              <RailCap
                v-for="(group, index) in sampleGroups"
                :key="group.key"
                :group-key="group.key"
                :kind="group.kind"
                :name="group.name"
                :connection="group.connection"
                :collapsed="false"
                :cap-id="`sample-cap-${index}`"
                :active="false"
                :open="false"
                :count="group.projects.length"
                :busy="{ absent: 0, waiting: 0, running: 0 }"
                :class="index > 0 ? 'border-t border-(--d-border) pt-1.5' : ''"
              >
                <RailAvatar
                  v-for="project in group.projects"
                  :key="project.key"
                  :project="project"
                  :selected="project.key === SAMPLE_SELECTED_PROJECT"
                  :active="false"
                  :open="false"
                  :grouped="true"
                />
              </RailCap>
            </div>
          </div>
        </div>
        <div class="flex min-w-0 flex-1 flex-col">
          <ProjectHeader
            :api="headerApi"
            :project="selectedSample"
            :project-key="SAMPLE_SELECTED_PROJECT"
            new-chat-shortcut=""
          />
          <div
            ref="split"
            class="flex min-h-0 flex-1 flex-col"
          >
            <!-- ChatsSection.vue's list bar and body. -->
            <section
              data-testid="sample-section-chats"
              class="flex min-h-0 flex-col"
              :style="{ flex: '1 1 0px', minHeight: `${chatsMin}px` }"
            >
              <div class="flex h-7 shrink-0 items-center gap-1 ps-3 pe-2">
                <h3 class="text-12 font-semibold text-(--d-muted)">
                  {{ t('chats.heading') }}
                </h3>
              </div>
              <div
                data-theme-scope="sidebar"
                class="flex min-h-0 flex-1 flex-col"
              >
                <div
                  role="listbox"
                  :aria-label="t('chats.listLabel', { project: SAMPLE_SELECTED_NAME })"
                  class="min-h-0 flex-1 overflow-hidden px-1.5 pb-2"
                >
                  <div
                    v-for="(row, index) in chatRows"
                    :key="row.kind === 'chat' ? row.chat.id : row.group"
                    role="none"
                    :style="{ height: `${chatListRowRem(row)}rem` }"
                    :class="row.kind === 'chat' ? 'py-px' : ''"
                  >
                    <ChatGroupLabel
                      v-if="row.kind === 'group'"
                      :group="row.group"
                    />
                    <ChatRow
                      v-else
                      :chat="row.chat"
                      :option-id="`sample-chat-${index}`"
                      :selected="row.chat.id === SAMPLE_SELECTED_CHAT"
                      :active="false"
                      :renaming="false"
                    />
                  </div>
                </div>
              </div>
            </section>
            <ToolsDock
              data-testid="sample-dock"
              :api="titleBarApi"
              :dock="dock"
              :available="SAMPLE_TOOLS"
              :body-size="dockBody"
              :sash="{ min: dockBody, max: dockBody, disabled: true }"
            >
              <ToolPane
                v-for="tool in TOOL_IDS"
                :key="tool"
                :tool="tool"
                :collapsed="!paneShown(tool)"
              />
            </ToolsDock>
          </div>
        </div>
      </SidebarFrame>
      <div
        ref="gridRoot"
        data-testid="sample-grid"
        class="layout-grid relative grid min-h-0 min-w-0 flex-1"
        :style="gridStyle"
      >
        <Sash
          v-if="areas.sideSash"
          orientation="vertical"
          class="relative z-2 [grid-area:vs]"
          :label="t('grid.resizeSide')"
          :value="slots.sideWidth"
          :min="slots.sideMin"
          :max="slots.sideMax"
          disabled
        />
        <Sash
          v-if="areas.bottomSash"
          orientation="horizontal"
          class="relative z-2 [grid-area:hs]"
          :label="t('grid.resizeBottom')"
          :value="slots.bottomHeight"
          :min="slots.bottomMin"
          :max="slots.bottomMax"
          disabled
        />
        <div
          v-show="shown('chat')"
          data-testid="sample-pane-chat"
          data-wallpaper-panel="chat"
          :data-slot="area('chat')"
          class="flex min-h-0 min-w-0 flex-col overflow-hidden bg-(--d-pane-chat)"
          :style="{ gridArea: area('chat') }"
        >
          <!-- LayoutGrid.vue's strip above the chat slot, its own chatChrome root. -->
          <StarredTabs
            :api="starredApi"
            :starred="starred"
            :groups="SAMPLE_STARRED_GROUPS"
            next-group-tone="success"
            :project-key="SAMPLE_SELECTED_PROJECT"
            :selected-chat-id="SAMPLE_SELECTED_CHAT"
            :places="places"
          />
          <div class="flex min-h-0 min-w-0 flex-1">
            <!-- The chat gutter's top cell continues the chat header. -->
            <div class="flex w-4 shrink-0 flex-col">
              <span class="h-11.5 shrink-0 border-b border-(--d-border) bg-(--d-pane-chat-header)" />
            </div>
            <main
              ref="chatSlot"
              data-testid="sample-chat-slot"
              class="flex min-h-0 min-w-0 flex-1 flex-col"
            />
          </div>
        </div>
        <section
          v-show="shown('editor')"
          data-testid="sample-pane-editor"
          data-wallpaper-panel="editor"
          :data-slot="area('editor')"
          :aria-label="t('editor.label')"
          class="flex min-h-0 min-w-0 flex-col overflow-hidden bg-(--d-pane-editor)"
          :style="{ gridArea: area('editor') }"
        >
          <div class="flex h-11.5 shrink-0 items-stretch border-b border-(--d-border) bg-(--d-pane-editor-header)">
            <span class="w-4 shrink-0" />
            <div
              data-theme-scope="editorChrome"
              class="relative flex min-w-0 flex-1"
            />
          </div>
        </section>
        <section
          v-show="shown('terminal')"
          data-testid="sample-pane-terminal"
          data-wallpaper-panel="terminal"
          :data-slot="area('terminal')"
          :aria-label="t('grid.terminal.title')"
          class="flex min-h-0 min-w-0 flex-col overflow-hidden bg-(--d-pane-terminal)"
          :style="{ gridArea: area('terminal') }"
        >
          <div class="flex h-11.5 shrink-0 items-stretch border-b border-(--d-border) bg-(--d-pane-terminal-header)">
            <span class="w-4 shrink-0" />
            <!-- TerminalPane.vue's header root with its heading and the one terminal's tab, with their hooks. -->
            <div
              data-theme-scope="terminalChrome"
              class="flex min-w-0 flex-1 items-stretch"
            >
              <h2
                data-part="title"
                class="flex shrink-0 items-center pr-1.5 pl-0.5 text-11 font-semibold tracking-[.07em] text-(--d-muted) uppercase"
              >
                {{ t('grid.terminal.title') }}
              </h2>
              <div class="relative flex min-w-0 flex-1 items-stretch">
                <div class="flex min-w-0 items-stretch">
                  <div
                    data-testid="sample-terminal-tab"
                    data-terminal-tab
                    data-active
                    data-status="running"
                    class="relative flex max-w-60 min-w-0 items-center gap-1.75 border-x border-(--d-border) bg-(--surface-terminal) pr-1.5 pl-3 text-(--d-text) select-none"
                  >
                    <span
                      aria-hidden="true"
                      class="absolute inset-x-0 top-0 h-0.5 bg-(--d-accent-fill)"
                    />
                    <component
                      :is="terminal.glyph.icon"
                      aria-hidden="true"
                      class="terminal-glyph size-3.25 shrink-0"
                      :style="{ color: terminal.glyph.color }"
                    />
                    <span class="truncate text-12.5">{{ terminal.title }}</span>
                    <span class="shrink-0 truncate font-mono text-10.5 text-(--d-faint-text)">{{ SAMPLE_SELECTED_NAME }}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
