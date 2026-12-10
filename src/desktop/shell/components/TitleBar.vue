<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Bell, BellOff, ChevronRight, Moon, PanelBottom, PanelLeft, PanelRight, Search, Settings, Sun } from 'lucide-vue-next';
import type { TitleBarApi, TitleBarState } from './title-bar-api';
import { hostStateLabel, hostStateTitle } from '../host-label';
import { chatTitleText } from './chat-title';
import EnginePill from './EnginePill.vue';
import HostStatusDot from './HostStatusDot.vue';
import HostUpdateTag from './HostUpdateTag.vue';
import { useUpdateClock } from '@/components/host-update-clock';
import ProjectAvatar from './ProjectAvatar.vue';
import UpdatePill from './UpdatePill.vue';
import WindowControls from './WindowControls.vue';
import { ariaKeyshortcuts } from '../overlay/quick-pick';
import { hostColorDataTone, hostColorLook } from '@shared/host-colors';
import { characterState } from '@shared/themes/characters';

const props = defineProps<{ api: TitleBarApi; state: TitleBarState }>();
const { t } = useI18n();
const clock = useUpdateClock();

// Served by protocol.ts beside the shell; a bound URL, so vite does not treat it as a module import.
const LOGO_URL = 'app://damocles/resources/icon.png';
const APP_NAME = 'Damocles';

const logo = ref<HTMLElement | null>(null);
const selectedProject = computed(() => props.state.projects.find((entry) => entry.key === props.state.selected.projectKey));
const projectName = computed(() => selectedProject.value?.name ?? t('projects.home'));
// The safety stripe of the selected project's host, shown only once the host has a color.
const stripe = computed(() => {
  const authority = selectedProject.value?.authority;
  return authority?.color === undefined ? undefined : { key: authority.key, color: authority.color, look: hostColorLook(authority.color) };
});
// The selected remote project's host chip: its state and name, on its tone once it has a color; a click opens its card.
const host = computed(() => {
  const project = selectedProject.value;
  const hostId = project?.authority.hostId;
  if (!project || hostId === undefined) return undefined;
  const saved = props.state.hosts.find((entry) => entry.authorityKey === project.authority.key);
  const state = { name: project.authority.name, connection: project.connection, reconnect: saved?.reconnect, latency: saved?.latency, update: saved?.update, removed: saved?.removed };
  const { color } = project.authority;
  return { ...state, key: project.authority.key, hostId, color, look: color === undefined ? undefined : hostColorLook(color) };
});
// Strings of their own: a deadline's text reads the clock each second, and the bar renders only when the text changes.
const hostLabel = computed(() => (host.value ? hostStateLabel(host.value, t, clock) : ''));
const hostTitle = computed(() => (host.value ? hostStateTitle(host.value, t, clock) : ''));
const hostChip = ref<HTMLElement | null>(null);
const hostCardOpen = ref(false);

async function openHostCard(): Promise<void> {
  const rect = hostChip.value?.getBoundingClientRect();
  if (!rect || !host.value || hostCardOpen.value) return;
  hostCardOpen.value = true;
  try {
    await props.api.showHostCard(host.value.hostId, { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height });
  } finally {
    hostCardOpen.value = false;
  }
}
const chatTitle = computed(() => chatTitleText(props.state.selectedChat, t));
const sidebarTitle = computed(() => t('titleBar.toggleSidebar', { shortcut: props.state.shortcuts.toggleSidebar }));
const settingsTitle = computed(() => t('titleBar.settings', { shortcut: props.state.shortcuts.settings }));
const themeTitle = computed(() => (props.state.effectiveTheme === 'dark' ? t('titleBar.themeToLight') : t('titleBar.themeToDark')));
const terminalTitle = computed(() => t('titleBar.toggleTerminal', { shortcut: props.state.shortcuts.toggleTerminal }));
const grid = computed(() => props.state.layout.grid);

function openAppMenu(): void {
  const rect = logo.value?.getBoundingClientRect();
  void props.api.openAppMenu({ x: Math.max(0, Math.round(rect?.left ?? 0)), y: Math.max(0, Math.round(rect?.bottom ?? 0)) });
}

const bell = ref<HTMLElement | null>(null);
const centerOpen = ref(false);
const bellState = computed(() => props.state.notifications);
const quiet = computed(() => bellState.value.doNotDisturb || bellState.value.popupsOff);
const BELL_TEXT = {
  on: { title: 'titleBar.notifications', unseen: 'titleBar.notificationsUnseen' },
  dnd: { title: 'titleBar.notificationsDnd', unseen: 'titleBar.notificationsUnseenDnd' },
  off: { title: 'titleBar.notificationsOff', unseen: 'titleBar.notificationsUnseenOff' },
} as const;
const bellText = computed(() => BELL_TEXT[bellState.value.doNotDisturb ? 'dnd' : bellState.value.popupsOff ? 'off' : 'on']);
const bellTitle = computed(() => t(bellText.value.title));
// The label keeps the pop-up state the title shows, with the count when there is one.
const bellLabel = computed(() => {
  const { unseen } = bellState.value;
  return unseen > 0 ? t(bellText.value.unseen, { count: unseen }, unseen) : bellTitle.value;
});

// The badge pops when the count rises and the bell rings for a new entry that asks for the user; each re-keys its
// element so the one-shot animation plays again. Nothing plays for the state the page loads with.
const badgePops = ref(0);
const rings = ref(0);
watch(() => bellState.value.unseen, (count, previous) => {
  if (count > previous) badgePops.value++;
});
watch(() => bellState.value.attention, (count, previous) => {
  if (count > previous) rings.value++;
});

async function openCenter(): Promise<void> {
  const rect = bell.value?.getBoundingClientRect();
  if (!rect || centerOpen.value) return;
  centerOpen.value = true;
  try {
    await props.api.requestOverlay({
      kind: 'notifications',
      anchor: { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height },
    });
  } finally {
    centerOpen.value = false;
  }
}

const sidebarToggle = ref<HTMLElement | null>(null);
defineExpose({ focusSidebarToggle: (): void => sidebarToggle.value?.focus() });
</script>

<template>
  <header
    data-testid="title-bar"
    data-shell-region="title-bar"
    data-wallpaper-panel="titlebar"
    class="title-bar relative flex h-10 shrink-0 items-center border-b border-(--d-border) bg-(--d-pane-titlebar)"
    :class="state.platform === 'darwin' ? 'title-bar-darwin' : ''"
  >
    <!-- A trusted root never fades (its opacity is pinned), so the stripe shows at once and eases only its color, between hosts too. -->
    <div
      v-if="stripe"
      aria-hidden="true"
      data-testid="title-bar-stripe"
      data-trusted
      :data-tone="hostColorDataTone(stripe.color)"
      class="pointer-events-none absolute inset-x-0 top-0 h-0.5 bg-(--tone) transition-[background-color] duration-300 ease-out"
      :class="stripe.look.class"
      :style="stripe.look.style"
    />
    <!-- The brand and the breadcrumb are titlebar scope roots, each inside an unscoped box that clips it to the bar and bounds
         its width, so theme padding or margin never pushes the host chip or the window controls out of the window, nor paints over
         the banners below. The brand's box pads 0.25rem so the button's focus ring stays inside the clip, and it is the box that is
         exempt from window dragging: a theme can resize the button inside the scope, never this box. -->
    <div
      class="title-bar-control flex h-full max-w-40 shrink-0 items-center overflow-clip px-1"
      data-testid="title-bar-brand"
    >
      <div
        data-theme-scope="titlebar"
        class="flex items-center"
      >
        <button
          ref="logo"
          type="button"
          data-testid="app-menu"
          data-part="brand"
          class="flex h-7.5 shrink-0 items-center gap-2.25 rounded-7 pr-3 pl-3.5 hover:bg-(--d-hover)"
          :aria-label="t('titleBar.appMenu', { app: APP_NAME })"
          :title="t('titleBar.appMenu', { app: APP_NAME })"
          aria-haspopup="menu"
          @click="openAppMenu"
        >
          <img
            :src="LOGO_URL"
            alt=""
            class="size-4.5"
          >
          <span class="font-semibold tracking-[-.01em]">{{ APP_NAME }}</span>
        </button>
      </div>
    </div>
    <!-- A trusted root never fades (its opacity is pinned), so the chip swaps at once; a recolor eases its colors in place.
         Named by its dot ("prod-1 · 38 ms"), so the visible name is not read twice; always on the opaque trusted --d-pane-titlebar, since it is the host's safety mark. -->
    <button
      v-if="host"
      ref="hostChip"
      type="button"
      data-testid="title-bar-host"
      data-trusted
      :data-tone="host.color === undefined ? undefined : hostColorDataTone(host.color)"
      class="title-bar-control mr-1 inline-flex h-7 max-w-52 shrink-0 items-center gap-1.75 rounded-7 bg-(--d-pane-titlebar) px-2 hover:bg-(--d-hover) aria-expanded:bg-(--d-hover)"
      :title="hostTitle"
      aria-haspopup="dialog"
      :aria-expanded="hostCardOpen"
      @click="openHostCard"
    >
      <HostStatusDot
        :connection="host.connection"
        :reconnect="host.reconnect"
        :slow="host.latency?.slow"
        :update="host.update"
        :label="hostLabel"
      />
      <!-- A rename swaps the old name for the new one. -->
      <Transition
        name="t-swap"
        mode="out-in"
      >
        <span
          :key="host.name"
          aria-hidden="true"
          data-testid="title-bar-host-name"
          class="min-w-0 truncate"
          :class="host.look ? ['rounded px-1.5 py-px text-10 font-bold tracking-[.05em] bg-(--tone) text-(--tone-on) transition-[background-color,color] duration-300 ease-out', host.look.class] : 'text-12 font-medium text-(--d-text)'"
          :style="host.look?.style"
        >{{ host.name }}</span>
      </Transition>
      <HostUpdateTag :update="host.update" />
    </button>
    <div class="flex h-full min-w-0 items-center overflow-clip">
      <nav
        data-testid="breadcrumb"
        data-theme-scope="titlebar"
        :aria-label="t('titleBar.breadcrumb')"
        class="flex min-w-0 items-center gap-1.5 text-12.5 text-(--d-muted)"
      >
        <span
          data-part="project"
          class="flex min-w-0 items-center gap-1.5 rounded-7 bg-(--d-hover) px-2 py-0.75"
        >
          <ProjectAvatar
            :name="projectName"
            :project-key="selectedProject?.key"
            :state="selectedProject ? characterState(selectedProject) : 'idle'"
            :active="true"
            decorative
            class="size-3.5 rounded text-[0.5625rem]"
          />
          <span
            class="truncate"
            data-testid="breadcrumb-project"
          >{{ projectName }}</span>
        </span>
        <!-- the chat's crumb waits for its title, then fades in, so no stand-in name shows first -->
        <Transition enter-active-class="d-fade-in">
          <span
            v-if="chatTitle !== undefined"
            class="flex min-w-0 items-center gap-1.5"
          >
            <ChevronRight
              aria-hidden="true"
              class="size-3 shrink-0 text-(--d-faint)"
            />
            <span
              class="max-w-85 truncate text-(--d-text)"
              data-testid="breadcrumb-chat"
              data-part="chat"
              aria-current="page"
            >{{ chatTitle }}</span>
          </span>
        </Transition>
      </nav>
    </div>
    <div class="@container/quickopen flex h-full min-w-14 flex-1 items-center justify-center px-3">
      <button
        type="button"
        data-testid="quick-open-box"
        class="title-bar-control flex h-6.5 w-full max-w-90 min-w-0 items-center gap-2 overflow-hidden rounded-7 border border-(--d-border2) bg-(--d-input) px-2.5 text-xs text-(--d-faint) transition-colors duration-150 hover:border-(--d-accent-fill) hover:text-(--d-muted)"
        :title="t('titleBar.quickOpenTitle', { shortcut: state.shortcuts.quickOpen })"
        :aria-label="t('titleBar.quickOpen')"
        :aria-keyshortcuts="ariaKeyshortcuts(state.shortcuts.quickOpen)"
        @click="api.openQuickOpen()"
      >
        <Search
          aria-hidden="true"
          class="size-3.25 shrink-0"
        />
        <span class="min-w-0 flex-1 truncate text-left">{{ t('titleBar.quickOpen') }}</span>
        <kbd class="shrink-0 rounded-5 @max-[10rem]/quickopen:hidden border border-(--d-border2) px-1.25 font-mono text-10.5">{{ state.shortcuts.quickOpen }}</kbd>
      </button>
    </div>
    <div class="flex shrink-0 items-center gap-0.5 px-2">
      <button
        ref="sidebarToggle"
        type="button"
        data-testid="toggle-sidebar"
        class="title-bar-control flex h-7 w-7.5 items-center justify-center rounded-7 transition-all duration-150 hover:bg-(--d-hover)"
        :class="state.layout.sidebarVisible ? 'text-(--d-accent)' : 'text-(--d-muted)'"
        :aria-label="t('titleBar.toggleSidebarName')"
        :title="sidebarTitle"
        :aria-pressed="state.layout.sidebarVisible"
        @click="api.toggleSidebar()"
      >
        <PanelLeft
          aria-hidden="true"
          class="size-3.75"
        />
      </button>
      <button
        type="button"
        data-testid="toggle-terminal"
        class="title-bar-control flex h-7 w-7.5 items-center justify-center rounded-7 transition-all duration-150 hover:bg-(--d-hover)"
        :class="grid.visible.terminal ? 'text-(--d-accent)' : 'text-(--d-muted)'"
        :aria-label="t('titleBar.toggleTerminalName')"
        :title="terminalTitle"
        :aria-pressed="grid.visible.terminal"
        @click="api.toggleTerminal()"
      >
        <PanelBottom
          aria-hidden="true"
          class="size-3.75"
        />
      </button>
      <button
        type="button"
        data-testid="toggle-editor"
        class="title-bar-control flex h-7 w-7.5 items-center justify-center rounded-7 transition-all duration-150 hover:bg-(--d-hover)"
        :class="grid.visible.editor ? 'text-(--d-accent)' : 'text-(--d-muted)'"
        :aria-label="t('titleBar.toggleEditor')"
        :title="t('titleBar.toggleEditor')"
        :aria-pressed="grid.visible.editor"
        @click="api.toggleEditor()"
      >
        <PanelRight
          aria-hidden="true"
          class="size-3.75"
        />
      </button>
      <div
        aria-hidden="true"
        class="mx-1.5 h-4 w-px bg-(--d-border2)"
      />
      <EnginePill
        :api="api"
        :halted="state.engineHalted"
        :engines="state.engines"
      />
      <UpdatePill
        :api="api"
        :platform="state.platform"
      />
      <button
        ref="bell"
        type="button"
        data-testid="notification-bell"
        class="title-bar-control relative flex h-7 w-7.5 items-center justify-center rounded-7 transition-colors duration-150 hover:bg-(--d-hover) hover:text-(--d-text)"
        :class="[bellState.unseen > 0 ? 'text-(--d-text)' : 'text-(--d-muted)', centerOpen ? 'bg-(--d-hover)' : '']"
        :aria-label="bellLabel"
        :title="bellTitle"
        aria-haspopup="dialog"
        :aria-expanded="centerOpen"
        @click="openCenter"
      >
        <span
          :key="rings"
          data-testid="notification-bell-icon"
          class="flex"
          :class="rings > 0 ? 'bell-ring' : ''"
        >
          <BellOff
            v-if="quiet"
            aria-hidden="true"
            class="size-3.75"
          />
          <Bell
            v-else
            aria-hidden="true"
            class="size-3.75"
          />
        </span>
        <span
          v-if="bellState.unseen > 0"
          :key="badgePops"
          aria-hidden="true"
          data-testid="notification-badge"
          class="absolute top-0.5 right-0.75 flex h-3.75 min-w-3.75 items-center justify-center rounded-full border-2 border-[rgb(from_var(--d-pane-titlebar)_r_g_b/1)] bg-(--d-warning-fill) px-0.75 text-[0.5625rem] leading-none font-bold text-(--d-on-warning)"
          :class="badgePops > 0 ? 'bell-badge-pop' : ''"
        >{{ bellState.unseen > 99 ? '99+' : bellState.unseen }}</span>
      </button>
      <button
        type="button"
        data-testid="toggle-theme"
        class="title-bar-control flex h-7 w-7.5 items-center justify-center rounded-7 text-(--d-muted) transition-all duration-150 hover:bg-(--d-hover) hover:text-(--d-text)"
        :aria-label="themeTitle"
        :title="themeTitle"
        @click="api.toggleTheme()"
      >
        <Sun
          v-if="state.effectiveTheme === 'dark'"
          aria-hidden="true"
          class="size-3.75"
        />
        <Moon
          v-else
          aria-hidden="true"
          class="size-3.75"
        />
      </button>
      <button
        type="button"
        data-testid="open-settings"
        class="title-bar-control flex h-7 w-7.5 items-center justify-center rounded-7 text-(--d-muted) transition-all duration-150 hover:bg-(--d-hover) hover:text-(--d-text)"
        :aria-label="t('titleBar.settingsName')"
        :title="settingsTitle"
        @click="api.openSettings()"
      >
        <Settings
          aria-hidden="true"
          class="size-3.75"
        />
      </button>
    </div>
    <WindowControls
      v-if="state.platform !== 'darwin' && state.windowState !== 'fullScreen'"
      :api="api"
      :window-state="state.windowState"
      :backdrop="state.wallpapers?.find((region) => region.panel === 'titlebar')?.trustedBackdrop ?? 1"
    />
  </header>
</template>
