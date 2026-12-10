<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { FolderX } from 'lucide-vue-next';
import { characterState } from '@shared/themes/characters';
import { visibleText } from '@shared/visible-text';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useUpdateClock } from '@/components/host-update-clock';
import type { ShellHost, ShellProject } from '../../preload/shell-channels';
import { hostStateLabel, hostStateText } from '../host-label';
import { folderStateWord } from '../folder-state';
import { inlineEndSide } from '../inline-end';
import ProjectAvatar from './ProjectAvatar.vue';
import HostStatusDot from './HostStatusDot.vue';

defineOptions({ inheritAttrs: false });

// One project option of the rail's listbox. Options are never focused; the rail opens one tooltip at a time (`open`), under
// the pointer or at the listbox's keyboard position.
const props = defineProps<{
  project: ShellProject;
  selected: boolean;
  // the listbox's active descendant
  active: boolean;
  open: boolean;
  grouped: boolean;
  // the saved host of a remote project, whose reconnect phase and latency its dot shows
  host?: ShellHost | undefined;
}>();
// hover: the pointer opened or left the tooltip, or Escape closed it
const emit = defineEmits<{ hover: [hovered: boolean] }>();
const { t } = useI18n();
const clock = useUpdateClock();

const remote = computed(() => props.project.authority.kind !== 'local');
const state = computed(() => characterState(props.project));
const hostName = computed(() => (remote.value ? props.project.authority.name : t('projects.group.local')));
// a folder that is not there dims the avatar and puts its folder mark in the pip's place
const folderWord = computed(() => folderStateWord(props.project, t));
const moving = computed(() => props.project.relocation?.state === 'running');
const worktreeOf = computed(() => (props.project.worktreeOf === undefined ? undefined : t('projects.worktreeOf', { project: props.project.worktreeOf })));
const hostState = computed(() => hostStateText({ connection: props.project.connection, update: props.host?.update, removed: props.host?.removed }, t, clock));
// In the list view no cap names the host's state, whose dot here is decorative.
const label = computed(() => [
  props.project.name,
  hostName.value,
  ...(remote.value && !props.grouped ? [hostState.value] : []),
  ...(worktreeOf.value === undefined ? [] : [worktreeOf.value]),
  ...(folderWord.value === undefined ? [] : [folderWord.value]),
].join(', '));

const activity = computed(() => [
  ...(props.project.waiting > 0 ? [t('projects.waiting', { count: props.project.waiting })] : []),
  ...(props.project.running > 0 ? [t('projects.running', { count: props.project.running })] : []),
].join(' · '));
// The option's own description, since it overrides the trigger's link to the tooltip.
const descriptionId = useId();
const description = computed(() => [activity.value, visibleText(props.project.fsPath)].filter((part) => part !== '').join(', '));
// The most urgent pip: the folder's mark, else the waiting count, else a breathing dot while a chat runs.
const pip = computed(() => (folderWord.value !== undefined ? 'folder' : props.project.waiting > 0 ? 'waiting' : props.project.running > 0 ? 'running' : undefined));

const dotLabel = computed(() => hostStateLabel({ name: props.project.authority.name, connection: props.project.connection, reconnect: props.host?.reconnect, latency: props.host?.latency, update: props.host?.update, removed: props.host?.removed }, t, clock));

const option = ref<HTMLElement | null>(null);
// read as it opens, so a right-to-left rail tips toward the work column
const tipSide = computed(() => (props.open && option.value ? inlineEndSide(option.value) : 'right'));
</script>

<template>
  <Tooltip
    :open="open"
    :delay-duration="300"
    @update:open="emit('hover', $event)"
  >
    <TooltipTrigger as-child>
      <div
        v-bind="$attrs"
        ref="option"
        role="option"
        :aria-selected="selected"
        :aria-label="label"
        :aria-describedby="descriptionId"
        :data-project-key="project.key"
        data-project-row
        :data-selected="selected ? '' : undefined"
        :data-active="active ? '' : undefined"
        :data-project-state="state"
        :data-offline="remote && project.connection !== 'connected' ? '' : undefined"
        :data-absent="folderWord !== undefined ? '' : undefined"
        data-character-host
        :data-flip="`p:${project.key}`"
        class="group/avatar relative grid size-9 shrink-0 cursor-pointer place-items-center rounded-lg select-none hover:bg-(--d-hover) data-dragging:cursor-grabbing data-dragging:bg-(--d-card) data-dragging:shadow-(--d-shadow) data-dragging:ring-1 data-dragging:ring-(--d-accent-fill) data-theme-stop:z-5"
        :class="active ? 'group-focus-visible/list:outline-2 group-focus-visible/list:-outline-offset-2 group-focus-visible/list:outline-(--d-accent-fill)' : ''"
      >
        <span
          v-if="selected"
          aria-hidden="true"
          data-testid="rail-selected-mark"
          class="absolute inset-y-1.5 -inset-s-1.5 w-0.75 rounded-sm bg-(--d-accent-fill)"
        />
        <ProjectAvatar
          :name="project.name"
          :project-key="project.key"
          :state="state"
          :active="selected"
          :selected="selected"
          decorative
          class="size-7 rounded-lg text-12 group-data-absent/avatar:opacity-50 group-data-offline/avatar:opacity-55"
        />
        <span
          v-if="!grouped && remote"
          aria-hidden="true"
          class="absolute inset-s-0.5 bottom-0.5 inline-flex rounded-full bg-(--rail-ground) p-px"
        >
          <HostStatusDot
            :connection="project.connection"
            :reconnect="host?.reconnect"
            :slow="host?.latency?.slow"
            :update="host?.update"
          />
        </span>
        <Transition name="t-badge">
          <span
            v-if="pip === 'folder'"
            aria-hidden="true"
            data-testid="activity-pip"
            data-pip="folder"
            :data-moving="moving ? '' : undefined"
            class="absolute inset-e-0 bottom-0 grid size-3.75 place-items-center rounded-full border-2 border-(--rail-ground) bg-(--d-warning-fill) text-(--d-on-warning) [&_svg]:size-2.25"
          >
            <!-- the spin sits on its own wrapper, since an endless animation on a Transition's child holds its leave -->
            <span
              class="inline-flex"
              :class="moving ? 'd-spinning' : ''"
            ><FolderX /></span>
          </span>
          <span
            v-else-if="pip === 'waiting'"
            aria-hidden="true"
            data-testid="activity-pip"
            data-pip="waiting"
            class="absolute inset-e-0 bottom-0 flex h-3.75 min-w-3.75 items-center justify-center rounded-full border-2 border-(--rail-ground) bg-(--d-warning-fill) px-0.75 text-[0.5625rem] leading-none font-bold text-(--d-on-warning)"
          >{{ project.waiting }}</span>
          <span
            v-else-if="pip === 'running'"
            aria-hidden="true"
            data-testid="activity-pip"
            data-pip="running"
            class="absolute inset-e-0.5 bottom-0.5 flex size-2.5"
          >
            <span class="size-full rounded-full border-2 border-(--rail-ground) bg-(--d-accent-fill) d-pulsing" />
          </span>
        </Transition>
        <span
          :id="descriptionId"
          class="sr-only"
        >{{ description }}</span>
      </div>
    </TooltipTrigger>
    <TooltipContent
      :side="tipSide"
      data-testid="rail-tooltip"
      class="flex flex-col gap-0.5"
    >
      <span class="font-semibold">{{ project.name }}</span>
      <span
        dir="ltr"
        class="font-mono text-11 text-(--d-muted)"
      >{{ visibleText(project.fsPath) }}</span>
      <span
        v-if="worktreeOf !== undefined"
        data-testid="rail-tooltip-worktree"
        class="text-11 text-(--d-muted)"
      >{{ worktreeOf }}</span>
      <span
        v-if="folderWord !== undefined"
        data-testid="rail-tooltip-folder"
        class="text-11 text-(--d-warning-text)"
      >{{ folderWord }}</span>
      <span class="text-11 text-(--d-muted)">{{ remote ? dotLabel : hostName }}<template v-if="activity"> · {{ activity }}</template></span>
    </TooltipContent>
  </Tooltip>
</template>
