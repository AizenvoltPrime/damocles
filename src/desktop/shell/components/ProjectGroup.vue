<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown, Laptop, Server } from 'lucide-vue-next';
import { Badge } from '@/components/ui/badge';
import { hostColorLook } from '@shared/host-colors';
import type { NameCheck } from '../../preload/overlay-channels';
import type { ProjectConnection, ShellHost } from '../../preload/shell-channels';
import { hostStateLabel, hostStateTitle, withUpdatePhrase } from '../host-label';
import HostNameField from '../overlay/components/HostNameField.vue';
import HostStatusDot from './HostStatusDot.vue';
import HostUpdateTag from './HostUpdateTag.vue';
import { useUpdateClock } from '@/components/host-update-clock';

// One authority's projects in the grouped Projects view: a role="group" of the one listbox, labelled by its name. Its header
// is an option row the listbox moves through, never focusable itself, whose disclosure and menu the listbox drives.
const props = defineProps<{
  groupKey: string;
  name: string;
  // absent for this computer, which is always connected
  connection?: ProjectConnection | undefined;
  // the saved host of a remote group, whose reconnect phase and latency its dot shows
  host?: ShellHost | undefined;
  collapsed: boolean;
  headerId: string;
  // the listbox's active descendant
  active: boolean;
  // chats running or waiting in the group's projects; waiting when any of them waits
  busy: { readonly count: number; readonly waiting: boolean };
  renaming: boolean;
}>();
// hostDetails: the status dot's element, which the host's card hangs from
const emit = defineEmits<{ toggle: []; renameSubmit: [name: string]; renameBlur: [name: string]; renameCancel: []; hostDetails: [dot: HTMLElement] }>();
const { t } = useI18n();
const clock = useUpdateClock();

const nameId = useId();
const draft = ref('');
const field = ref<InstanceType<typeof HostNameField> | null>(null);

// A tone's icon takes the tone's AA text shade. A custom color has no contrast floor, so its icon keeps the header's text
// color, at 3:1 in both palettes (safety-colors.test.ts), and the color shows as a dot on it.
const hostLook = computed(() => (props.host?.color === undefined ? undefined : hostColorLook(props.host.color)));
const iconLook = computed(() => (hostLook.value?.style ? undefined : hostLook.value));
const dotLook = computed(() => (hostLook.value?.style ? hostLook.value : undefined));
const stateText = computed(() => {
  if (!props.connection) return undefined;
  const state = t(`projects.connection.${props.connection}`);
  return withUpdatePhrase(props.host?.removed ? `${state}, ${t('projects.removed')}` : state, props.host?.update, t, clock);
});
const labelled = computed(() => (props.connection ? { name: props.name, connection: props.connection, reconnect: props.host?.reconnect, latency: props.host?.latency, update: props.host?.update, removed: props.host?.removed } : undefined));
const dotLabel = computed(() => (labelled.value ? hostStateLabel(labelled.value, t, clock) : ''));
const dotTitle = computed(() => (labelled.value ? hostStateTitle(labelled.value, t, clock) : ''));
// The header is an option, whose children are presentational, so its name carries the host's state and the disclosure.
const headerLabel = computed(() => [
  props.name,
  stateText.value,
  props.collapsed ? t('projects.group.collapsed') : t('projects.group.expanded'),
  props.collapsed && props.busy.count > 0 ? t('projects.group.busy', props.busy.count) : undefined,
].filter((part) => part !== undefined).join(', '));

function openDetails(event: MouseEvent): void {
  if (!props.host) return;
  event.stopPropagation();
  emit('hostDetails', event.currentTarget as HTMLElement);
}

watch(() => props.renaming, async (renaming) => {
  if (!renaming) return;
  draft.value = props.name;
  await nextTick();
  field.value?.focus();
  field.value?.select();
}, { immediate: true });

defineExpose({
  refuse: (check: Extract<NameCheck, { ok: false }>): Promise<void> | undefined => field.value?.refuse(check),
  saveFailed: (): void => field.value?.saveFailed(),
});
</script>

<template>
  <div
    role="group"
    :aria-labelledby="nameId"
    data-testid="project-group"
    :data-group="groupKey"
    :data-collapsed="collapsed || undefined"
    class="flex shrink-0 flex-col gap-px rounded-lg transition-[background-color,box-shadow] duration-150 data-dragging:relative data-dragging:z-5 data-dragging:bg-(--d-card) data-dragging:shadow-(--d-shadow) data-dragging:ring-1 data-dragging:ring-(--d-accent-fill) data-refuse:bg-(--d-danger-fill)/7 data-refuse:ring-1 data-refuse:ring-(--d-danger-fill) data-refuse:ring-inset"
  >
    <div
      :id="headerId"
      :role="renaming ? undefined : 'option'"
      :aria-label="renaming ? undefined : headerLabel"
      data-testid="project-group-header"
      :data-group="groupKey"
      :data-flip="`g:${groupKey}`"
      class="mt-1 flex min-h-7 d-fade-in cursor-pointer items-center gap-1.5 rounded-7 pr-1 pl-1.5 text-11 font-semibold text-(--d-muted) select-none hover:bg-(--d-hover) hover:text-(--d-text)"
      :class="active ? 'group-focus-visible/list:outline group-focus-visible/list:-outline-offset-1 group-focus-visible/list:outline-(--d-accent-fill)' : ''"
      @click="renaming || emit('toggle')"
    >
      <ChevronDown
        aria-hidden="true"
        data-testid="project-group-chevron"
        class="size-3 shrink-0 text-(--d-faint) transition-transform duration-200 ease-out"
        :class="collapsed ? '-rotate-90' : ''"
      />
      <!-- The host's icon and color dot are a safety mark: theme CSS stops at data-trusted-mark. -->
      <span
        class="relative flex shrink-0"
        data-trusted-mark
      >
        <component
          :is="connection ? Server : Laptop"
          aria-hidden="true"
          data-testid="project-group-icon"
          class="size-3"
          :class="[iconLook?.class, dotLook && 'mask-[radial-gradient(circle_at_right_--spacing(0.125)_bottom_--spacing(0.375),transparent_calc(var(--spacing)*0.875+0.125rem),black_calc(var(--spacing)*0.875+0.15625rem))]']"
        />
        <!-- The icon's mask cuts a hole at the dot's center, its radius plus a 2px gap, so the dot reads on any header background. -->
        <span
          v-if="dotLook"
          aria-hidden="true"
          data-testid="project-group-color"
          class="absolute -right-0.75 -bottom-0.5 size-1.75 rounded-full bg-(--tone) transition-[background-color] duration-300 ease-out"
          :class="dotLook.class"
          :style="dotLook.style"
        />
      </span>
      <template v-if="renaming">
        <span
          :id="nameId"
          class="sr-only"
        >{{ name }}</span>
        <span
          class="min-w-0 flex-1 py-0.5"
          @focusout="emit('renameBlur', draft)"
        >
          <HostNameField
            ref="field"
            v-model="draft"
            :label="t('remote.card.renameLabel')"
            class="h-6 rounded-md px-1.5 text-11"
            @submit="emit('renameSubmit', $event)"
            @cancel="emit('renameCancel')"
          />
        </span>
      </template>
      <span
        v-else
        :id="nameId"
        data-testid="project-group-name"
        class="min-w-0 truncate"
      >
        <!-- A rename swaps the old name for the new one. -->
        <Transition
          name="t-swap"
          mode="out-in"
        >
          <span :key="name">{{ name }}</span>
        </Transition>
      </span>
      <HostUpdateTag
        v-if="!renaming"
        :update="host?.update"
      />
      <!-- An option holds no buttons, so the dot is a pointer shortcut to the host's card; the header's menu has Details for the keyboard. -->
      <span
        v-if="connection && !renaming"
        data-testid="project-group-host-details"
        class="-my-1 inline-flex size-5 shrink-0 items-center justify-center rounded-5"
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
        <Badge
          v-if="collapsed && busy.count > 0 && !renaming"
          variant="tone"
          data-testid="group-activity-badge"
          :class="['flex shrink-0 border-0 bg-(--tone)/15 px-1.5 py-px font-mono text-10.5 font-normal', busy.waiting ? 'd-tone-warning' : 'd-tone-accent']"
          :title="t('projects.group.busy', busy.count)"
        >
          <span
            aria-hidden="true"
            class="d-pulsing size-1.25 rounded-full bg-(--tone)"
          />
          {{ busy.count }}
        </Badge>
      </Transition>
    </div>
    <div class="flex flex-col gap-px pl-2">
      <slot />
    </div>
  </div>
</template>
