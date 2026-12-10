<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown, Folder, FolderTree, FolderX, LoaderCircle, Palette, Plus, ShieldAlert } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import HostBadge from '@/components/HostBadge.vue';
import { useUpdateClock } from '@/components/host-update-clock';
import { visibleText } from '@shared/visible-text';
import type { DamoclesShellApi, ShellHost, ShellProject } from '../../preload/shell-channels';
import type { OverlayRect } from '../../preload/overlay-channels';
import { hostStateLabel, hostStateTitle } from '../host-label';
import { folderStateWord } from '../folder-state';
import HostStatusDot from './HostStatusDot.vue';

// The work column's head: the selected project's name, where it lives (never its branch), and New chat. The project menu
// is on the rail's avatar.
const props = defineProps<{
  api: Pick<DamoclesShellApi, 'showHostCard' | 'grantTrust' | 'newChat' | 'newChatInWorktree' | 'requestOverlay'>;
  // absent: no project is open, and chats run in the home folder
  project: ShellProject | undefined;
  host?: ShellHost | undefined;
  // the selected project, or the home folder; absent until main knows either
  projectKey: string | undefined;
  newChatShortcut: string;
}>();
const { t } = useI18n();
const clock = useUpdateClock();

const name = computed(() => props.project?.name ?? t('projects.home'));
const remote = computed(() => props.project !== undefined && props.project.authority.kind !== 'local');
const path = computed(() => (props.project ? visibleText(props.project.fsPath) : undefined));
// a folder that is not there says so before its path
const folderWord = computed(() => (props.project ? folderStateWord(props.project, t) : undefined));
const moving = computed(() => props.project?.relocation?.state === 'running');

const labelled = computed(() => {
  const project = props.project;
  return project ? { name: project.authority.name, connection: project.connection, reconnect: props.host?.reconnect, latency: props.host?.latency, update: props.host?.update, removed: props.host?.removed } : undefined;
});
const hostState = computed(() => (labelled.value ? hostStateLabel(labelled.value, t, clock) : ''));
const hostTitle = computed(() => (labelled.value ? hostStateTitle(labelled.value, t, clock) : ''));

function rectOf(element: Element | null | undefined): OverlayRect {
  const rect = element?.getBoundingClientRect();
  return rect ? { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height } : { x: 0, y: 0, width: 0, height: 0 };
}

// Main reads the ssh config before the overlay covers the window, so a second click meanwhile would open a second card.
let hostDetailsOpen = false;
async function openHostDetails(event: MouseEvent): Promise<void> {
  const hostId = props.project?.authority.hostId;
  if (hostId === undefined || hostDetailsOpen) return;
  hostDetailsOpen = true;
  try {
    await props.api.showHostCard(hostId, rectOf(event.currentTarget as Element | null));
  } catch (error) {
    // main shows a failure to open the card itself; a rejection is a refused request
    console.error('[projects] opening the host card failed', error);
  } finally {
    hostDetailsOpen = false;
  }
}

function trust(): void {
  if (props.project) void props.api.grantTrust(props.project.key);
}

function newChat(): void {
  void props.api.newChat();
}

// The split button's menu shows in the overlay, above the chat view; the worktree options load there.
const splitButton = ref<HTMLElement | null>(null);
const newMenuOpen = ref(false);
async function openNewMenu(): Promise<void> {
  const projectKey = props.projectKey;
  if (projectKey === undefined || newMenuOpen.value) return;
  newMenuOpen.value = true;
  try {
    const answer = await props.api.requestOverlay({ kind: 'newChatMenu', anchor: rectOf(splitButton.value), projectKey, projectName: name.value, shortcut: props.newChatShortcut });
    if (answer.kind !== 'newChatMenu') return;
    if (answer.choice === 'plain') await props.api.newChat(projectKey);
    else if (answer.choice === 'continueInWorktree') await props.api.newChatInWorktree({ projectKey, worktreeId: answer.worktreeId });
    else await props.api.newChat(projectKey, { startRef: answer.startRef, bringChanges: answer.bringChanges });
  } finally {
    newMenuOpen.value = false;
  }
}
</script>

<template>
  <!-- The name shares its row with New chat; the where line below takes the header's whole width, so the path keeps room. -->
  <div
    data-testid="project-header"
    :data-project-key="project?.key"
    class="@container/head grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2.5 ps-3 pe-2 pt-2.5 pb-2"
  >
    <div class="flex min-w-0 items-center gap-1.25 leading-tight">
      <h2
        data-testid="project-header-name"
        class="min-w-0 truncate text-13 font-semibold"
      >
        <!-- A rename or another project swaps the old name for the new one. -->
        <Transition
          name="t-swap"
          mode="out-in"
        >
          <span :key="name">{{ name }}</span>
        </Transition>
      </h2>
      <!-- An adopted worktree opened as its own project (AD12) reads apart from its main project. -->
      <FolderTree
        v-if="project?.worktreeOf"
        role="img"
        data-testid="project-worktree"
        class="size-3 shrink-0 text-(--d-accent-text)"
        :aria-label="t('projects.worktreeOf', { project: project.worktreeOf })"
        :title="t('projects.worktreeOf', { project: project.worktreeOf })"
      />
      <Palette
        v-if="project?.look"
        role="img"
        data-testid="project-look-mark"
        :data-look="project.look"
        class="size-3 shrink-0 text-(--d-accent-text)"
        :aria-label="t(`projects.look.mark.${project.look}`)"
        :title="t(`projects.look.mark.${project.look}`)"
      />
      <!-- A safety mark that is also its own action: the trust question opens on a click. -->
      <Button
        v-if="project && !project.trusted && folderWord === undefined"
        type="button"
        variant="ghost"
        data-testid="untrusted-badge"
        data-trusted-mark
        data-mark-action
        class="d-tone-warning flex h-auto shrink-0 gap-1 rounded-5 border-0 bg-(--tone)/15 px-1.5 py-px text-10.5 font-normal text-(--d-warning-text) hover:bg-(--tone)/25 hover:text-(--d-warning-text) [&_svg]:size-2.75"
        :title="t('projects.untrustedTitle')"
        @click="trust"
      >
        <ShieldAlert aria-hidden="true" />
        {{ t('projects.untrusted') }}
      </Button>
    </div>
    <!-- The split button: the main part is plain New Chat, as Ctrl+N; the chevron opens the worktree menu. Each part
         rounds its own outer corners and raises itself while focused, so its focus ring shows whole over its neighbour. -->
    <div
      ref="splitButton"
      role="group"
      :aria-label="t('chats.newGroup')"
      class="flex h-6 shrink-0"
    >
      <Button
        type="button"
        size="sm"
        data-testid="new-chat"
        class="relative h-6 gap-1 rounded-s-md rounded-e-none px-2 text-11.5 hover:bg-[color-mix(in_srgb,var(--d-accent-fill)_88%,var(--d-text))] focus-visible:z-1 [&_svg]:size-3"
        :aria-label="t('chats.newChat')"
        :title="t('chats.newTitle', { shortcut: newChatShortcut })"
        @click="newChat"
      >
        <Plus
          aria-hidden="true"
          class="size-3"
        />
        <span class="@max-[14rem]/head:sr-only">{{ t('chats.new') }}</span>
      </Button>
      <!-- aria-disabled, not disabled: a disabled button shows no tooltip, and this one says why it waits. -->
      <Button
        type="button"
        size="sm"
        data-testid="new-chat-options"
        aria-haspopup="menu"
        :aria-expanded="newMenuOpen"
        class="relative h-6 rounded-s-none rounded-e-md border-s border-[color-mix(in_srgb,var(--d-on-accent)_25%,transparent)] px-1 hover:bg-[color-mix(in_srgb,var(--d-accent-fill)_88%,var(--d-text))] focus-visible:z-1 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-primary [&_svg]:size-2.75"
        :class="newMenuOpen ? 'bg-[color-mix(in_srgb,var(--d-accent-fill)_88%,var(--d-text))]' : ''"
        :aria-disabled="projectKey === undefined || undefined"
        :aria-label="t('chats.newOptions')"
        :title="projectKey === undefined ? t('chats.newOptionsNoProject') : t('chats.newOptions')"
        @click="openNewMenu"
      >
        <ChevronDown
          aria-hidden="true"
          class="size-2.75 transition-transform duration-200"
          :class="newMenuOpen ? 'rotate-180' : ''"
        />
      </Button>
    </div>
    <!-- The path keeps its end: a start-truncating box whose text is isolated left to right, the whole path in its title. The box
           is right to left, so match-parent, not start, aligns a short path with the column's start. -->
    <div
      v-if="project"
      data-testid="project-header-where"
      class="col-span-2 mt-1 flex min-w-0 items-center gap-1.5 text-11 text-(--d-faint-text)"
    >
      <HostBadge
        v-if="remote && project.authority.hostId !== undefined"
        as="button"
        data-testid="host-badge"
        :name="project.authority.name"
        :color="project.authority.color"
        :title="hostTitle"
        :aria-label="t('remote.connect.details', { name: project.authority.name })"
        class="cursor-pointer hover:bg-(--tone)/25"
        @click="openHostDetails"
      >
        <template #leading>
          <HostStatusDot
            :connection="project.connection"
            :reconnect="host?.reconnect"
            :slow="host?.latency?.slow"
            :update="host?.update"
            :label="hostState"
          />
        </template>
      </HostBadge>
      <HostBadge
        v-else-if="remote"
        data-testid="host-badge"
        :name="project.authority.name"
        :color="project.authority.color"
        :title="hostTitle"
      >
        <template #leading>
          <HostStatusDot
            :connection="project.connection"
            :reconnect="host?.reconnect"
            :slow="host?.latency?.slow"
            :update="host?.update"
            :label="hostState"
          />
        </template>
      </HostBadge>
      <Folder
        v-else-if="folderWord === undefined"
        aria-hidden="true"
        class="size-3 shrink-0"
      />
      <span
        v-if="folderWord !== undefined"
        data-testid="project-header-folder"
        :data-state="project.relocation?.state ?? project.presence"
        class="flex shrink-0 items-center gap-1 font-medium text-(--d-warning-text)"
      >
        <span
          v-if="moving"
          aria-hidden="true"
          class="inline-flex d-spinning"
        ><LoaderCircle class="size-3" /></span>
        <FolderX
          v-else
          aria-hidden="true"
          class="size-3"
        />
        {{ folderWord }}
      </span>
      <span
        data-testid="project-header-path"
        dir="rtl"
        class="min-w-0 truncate font-mono [text-align:match-parent]"
        :title="path"
      ><span dir="ltr">{{ visibleText(project.fsPath) }}</span></span>
    </div>
  </div>
</template>
