<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { Box, FolderX, Monitor, Server, SquareTerminal } from 'lucide-vue-next';
import { hostColorLook } from '@shared/host-colors';
import type { AuthorityKind } from '@shared/project-location';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useUpdateClock } from '@/components/host-update-clock';
import type { ProjectConnection, ShellHost } from '../../preload/shell-channels';
import { hostStateLabel, hostStateText, hostStateTitle } from '../host-label';
import { inlineEndSide } from '../inline-end';
import HostStatusDot from './HostStatusDot.vue';
import HostUpdateTag from './HostUpdateTag.vue';

defineOptions({ inheritAttrs: false });

// One host's projects in the grouped rail: a role="group" of the one listbox, labelled by its name. Its cap is an option the
// listbox moves through, never focusable itself, whose fold and menu the listbox drives.
const props = defineProps<{
  groupKey: string;
  kind: AuthorityKind;
  name: string;
  // absent for this computer, which is always connected
  connection?: ProjectConnection | undefined;
  // the saved host of a remote group, whose reconnect phase and latency its dot shows
  host?: ShellHost | undefined;
  collapsed: boolean;
  capId: string;
  // the listbox's active descendant
  active: boolean;
  // the rail opens one tooltip at a time
  open: boolean;
  count: number;
  // the group's projects whose folder is not there, and their chats waiting and running; a folded group shows the most urgent
  // as its pip
  busy: { readonly absent: number; readonly waiting: number; readonly running: number };
}>();
// hostDetails: the status dot's element, which the host's card hangs from; hover: the pointer opened or left the tooltip, or
// Escape closed it
const emit = defineEmits<{ toggle: []; hostDetails: [dot: HTMLElement]; hover: [hovered: boolean] }>();
const { t } = useI18n();
const clock = useUpdateClock();

const GLYPHS = { local: Monitor, loopback: Server, ssh: Server, wsl: SquareTerminal, container: Box } as const;
const nameId = useId();

// A tone's glyph takes the tone's AA text shade. A custom color has no contrast floor, so its glyph keeps the cap's text
// color, at 3:1 in both palettes (safety-colors.test.ts), and the color shows as a dot on it.
const hostLook = computed(() => (props.host?.color === undefined ? undefined : hostColorLook(props.host.color)));
const iconLook = computed(() => (hostLook.value?.style ? undefined : hostLook.value));
const dotLook = computed(() => (hostLook.value?.style ? hostLook.value : undefined));
const stateText = computed(() => (props.connection ? hostStateText({ connection: props.connection, update: props.host?.update, removed: props.host?.removed }, t, clock) : undefined));
const labelled = computed(() => (props.connection ? { name: props.name, connection: props.connection, reconnect: props.host?.reconnect, latency: props.host?.latency, update: props.host?.update, removed: props.host?.removed } : undefined));
const dotLabel = computed(() => (labelled.value ? hostStateLabel(labelled.value, t, clock) : ''));
const dotTitle = computed(() => (labelled.value ? hostStateTitle(labelled.value, t, clock) : ''));
const busyCount = computed(() => props.busy.waiting + props.busy.running);
// as a project's avatar: a missing folder's mark, else the waiting count, else a breathing dot while a chat runs
const pip = computed(() => {
  if (!props.collapsed) return undefined;
  return props.busy.absent > 0 ? 'folder' : props.busy.waiting > 0 ? 'waiting' : props.busy.running > 0 ? 'running' : undefined;
});
// The cap is an option, whose children are presentational, so its name carries the host's state and the fold.
const capLabel = computed(() => [
  props.name,
  stateText.value,
  t('projects.rail.projectCount', props.count),
  props.collapsed ? t('projects.group.collapsed') : t('projects.group.expanded'),
  props.collapsed && props.busy.absent > 0 ? t('projects.group.absent', props.busy.absent) : undefined,
  props.collapsed && busyCount.value > 0 ? t('projects.group.busy', busyCount.value) : undefined,
].filter((part) => part !== undefined).join(', '));

function openDetails(event: MouseEvent): void {
  if (!props.host) return;
  event.stopPropagation();
  emit('hostDetails', event.currentTarget as HTMLElement);
}

const cap = ref<HTMLElement | null>(null);
// read as it opens, so a right-to-left rail tips toward the work column
const tipSide = computed(() => (props.open && cap.value ? inlineEndSide(cap.value) : 'right'));
</script>

<template>
  <div
    v-bind="$attrs"
    role="group"
    :aria-labelledby="nameId"
    data-testid="project-group"
    :data-group="groupKey"
    :data-collapsed="collapsed || undefined"
    class="relative flex w-full shrink-0 flex-col items-center gap-1.5 rounded-lg transition-[background-color,box-shadow] duration-150 data-dragging:z-5 data-dragging:bg-(--d-card) data-dragging:shadow-(--d-shadow) data-dragging:ring-1 data-dragging:ring-(--d-accent-fill) data-refuse:bg-(--d-danger-fill)/7 data-refuse:ring-1 data-refuse:ring-(--d-danger-fill) data-refuse:ring-inset"
  >
    <span
      :id="nameId"
      class="sr-only"
    >{{ name }}</span>
    <Tooltip
      :open="open"
      :delay-duration="300"
      @update:open="emit('hover', $event)"
    >
      <TooltipTrigger as-child>
        <!-- 0.125rem above its first project while unfolded, the list's gap below it while folded. -->
        <div
          :id="capId"
          ref="cap"
          role="option"
          :aria-selected="false"
          :aria-label="capLabel"
          data-testid="project-group-header"
          :data-group="groupKey"
          :data-kind="kind"
          :data-flip="`g:${groupKey}`"
          class="relative grid size-9 shrink-0 cursor-pointer place-items-center rounded-lg select-none hover:bg-(--d-hover)"
          :class="[collapsed ? '' : '-mb-1', active ? 'group-focus-visible/list:outline-2 group-focus-visible/list:-outline-offset-2 group-focus-visible/list:outline-(--d-accent-fill)' : '']"
          @click="emit('toggle')"
        >
          <!-- The glyph, its tint and its color dot are a safety mark: theme CSS stops at data-trusted-mark. -->
          <span
            data-trusted-mark
            class="absolute inset-0 grid place-items-center rounded-lg text-(--d-muted)"
            :class="[iconLook?.class ?? 'd-tone-muted', collapsed ? 'bg-(--tone)/14' : '']"
          >
            <span class="relative flex">
              <component
                :is="GLYPHS[kind]"
                aria-hidden="true"
                data-testid="project-group-icon"
                class="size-4"
                :class="dotLook && 'mask-[radial-gradient(circle_at_right_--spacing(0.125)_bottom_--spacing(0.375),transparent_calc(var(--spacing)*0.875+0.125rem),black_calc(var(--spacing)*0.875+0.15625rem))] rtl:mask-[radial-gradient(circle_at_left_--spacing(0.125)_bottom_--spacing(0.375),transparent_calc(var(--spacing)*0.875+0.125rem),black_calc(var(--spacing)*0.875+0.15625rem))]'"
              />
              <!-- The glyph's mask cuts a hole at the dot's center, its radius plus a 2px gap, so the dot reads on any cap background. -->
              <span
                v-if="dotLook"
                aria-hidden="true"
                data-testid="project-group-color"
                class="absolute -inset-e-0.75 -bottom-0.5 size-1.75 rounded-full bg-(--tone) transition-[background-color] duration-300 ease-out"
                :class="dotLook.class"
                :style="dotLook.style"
              />
            </span>
          </span>
          <span class="absolute -inset-e-0.5 -top-0.5 flex">
            <HostUpdateTag
              :update="host?.update"
              pip
            />
          </span>
          <!-- An option holds no buttons, so the dot is a pointer shortcut to the host's card; the cap's menu has Details for the keyboard.
               A folded group's pip takes its place; the cap's name and tooltip keep the state. -->
          <span
            v-if="connection && !pip"
            data-testid="project-group-host-details"
            class="absolute inset-e-0.5 bottom-0.5 inline-flex size-3.5 items-center justify-center rounded-full"
            :class="host ? 'cursor-pointer hover:bg-(--d-border2)' : ''"
            :title="dotTitle"
            @click="openDetails"
          >
            <HostStatusDot
              :connection="connection"
              :reconnect="host?.reconnect"
              :slow="host?.latency?.slow"
              :update="host?.update"
              :label="dotLabel"
            />
          </span>
          <Transition name="t-badge">
            <span
              v-if="pip === 'folder'"
              aria-hidden="true"
              data-testid="group-activity-pip"
              data-pip="folder"
              class="absolute inset-e-0 bottom-0 grid size-3.75 place-items-center rounded-full border-2 border-(--rail-ground) bg-(--d-warning-fill) text-(--d-on-warning) [&_svg]:size-2.25"
            >
              <FolderX />
            </span>
            <span
              v-else-if="pip === 'waiting'"
              aria-hidden="true"
              data-testid="group-activity-pip"
              data-pip="waiting"
              class="absolute inset-e-0 bottom-0 flex h-3.75 min-w-3.75 items-center justify-center rounded-full border-2 border-(--rail-ground) bg-(--d-warning-fill) px-0.75 text-[0.5625rem] leading-none font-bold text-(--d-on-warning)"
            >{{ busy.waiting }}</span>
            <span
              v-else-if="pip === 'running'"
              aria-hidden="true"
              data-testid="group-activity-pip"
              data-pip="running"
              class="absolute inset-e-0.5 bottom-0.5 flex size-2.5"
            >
              <span class="size-full rounded-full border-2 border-(--rail-ground) bg-(--d-accent-fill) d-pulsing" />
            </span>
          </Transition>
        </div>
      </TooltipTrigger>
      <TooltipContent
        :side="tipSide"
        data-testid="rail-tooltip"
        class="flex flex-col gap-0.5"
      >
        <span class="font-semibold">{{ name }}</span>
        <span
          v-if="dotTitle"
          class="text-11 whitespace-pre-line text-(--d-muted)"
        >{{ dotTitle }}</span>
        <span class="text-11 text-(--d-muted)">{{ [t('projects.rail.projectCount', count), ...(collapsed ? [t('projects.rail.foldedHint')] : [])].join(' · ') }}</span>
      </TooltipContent>
    </Tooltip>
    <slot />
  </div>
</template>
