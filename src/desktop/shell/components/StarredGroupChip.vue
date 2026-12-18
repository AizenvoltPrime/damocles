<script setup lang="ts">
import type { ShellStarredGroup } from '../../preload/shell-channels';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import type { HiddenStatus } from './starred-strip';

/**
 * A starred group's chip: filled in the group's --tone, which its group box sets; its name, or a dot when unnamed; while
 * collapsed, its chat count and the corner badge of what its hidden chats are doing. StarredTabs owns its keys and
 * clicks through the root's listeners.
 */
defineProps<{
  group: ShellStarredGroup;
  count: number;
  status: HiddenStatus | undefined;
  // chipName's text
  label: string;
  // the strip's one tab stop
  roving: boolean;
  // the count pops in, as the user collapsed the group
  popped: boolean;
  // its editor is open, in the overlay where focus went
  editing?: boolean;
  // a dragged tab's pointer is on it, collapsed, so the tab joins its group: ringed in its tone
  dropTarget?: boolean;
}>();

const KEYS = 'Enter Shift+F10 F2 Control+Shift+PageUp Control+Shift+PageDown';
</script>

<template>
  <div
    role="tab"
    data-starred-chip
    data-testid="starred-group-chip"
    :data-group-id="group.id"
    :data-drop-target="dropTarget || undefined"
    aria-selected="false"
    :aria-expanded="!group.collapsed"
    :aria-label="label"
    :aria-keyshortcuts="KEYS"
    :tabindex="roving ? 0 : -1"
    :title="label"
    class="relative me-3 flex h-5.5 max-w-34 shrink-0 cursor-pointer items-center self-center rounded-6 bg-(--tone) text-11 font-semibold whitespace-nowrap text-(--tone-on) select-none hover:bg-[color-mix(in_srgb,var(--tone)_85%,var(--d-text))] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-(--d-accent-fill) forced-colors:border forced-colors:border-[CanvasText] forced-colors:bg-[Canvas] forced-colors:text-[CanvasText] forced-colors:focus-visible:outline-[Highlight]"
    :class="[group.name !== undefined ? 'px-2' : group.collapsed ? 'px-1.25' : 'w-5.5 justify-center', editing ? 'outline-2 outline-offset-1 outline-(--d-accent-fill) forced-colors:outline-[Highlight]' : '', dropTarget ? 'shadow-[0_0_0_0.125rem_var(--d-pane-chat),0_0_0_0.21875rem_var(--tone)] forced-colors:outline-2 forced-colors:outline-[Highlight]' : '']"
  >
    <span
      v-if="group.name !== undefined"
      class="min-w-0 truncate"
    >{{ group.name }}</span>
    <span
      v-else
      aria-hidden="true"
      data-testid="starred-group-dot"
      class="size-2 shrink-0 rounded-full bg-(--tone-on) forced-color-adjust-none forced-colors:bg-[CanvasText]"
    />
    <!-- the count's ms-1.25 stands in for a gap, so its leave folds it with its width; its colors are the label's pair reversed,
         which reaches AA as the label does (a custom color's text is the color as it shows over the strip, --tone-solid) -->
    <Transition
      name="t-count"
      :css="!prefersReducedMotion()"
    >
      <span
        v-if="group.collapsed"
        aria-hidden="true"
        data-testid="starred-group-count"
        class="ms-1.25 min-w-4 shrink-0 rounded-full bg-(--tone-on) px-1 text-center text-10 leading-4 text-(--tone-solid,var(--tone)) tabular-nums forced-color-adjust-none forced-colors:bg-[CanvasText] forced-colors:text-[Canvas]"
        :class="popped ? 'd-badge-pop' : ''"
      >{{ count }}</span>
    </Transition>
    <!-- ringed in the strip's ground, so it reads apart from the chip -->
    <span
      v-if="status"
      aria-hidden="true"
      data-testid="starred-group-badge"
      :data-badge="status.kind"
      class="absolute -inset-e-1 -top-1 size-2.5 rounded-full ring-2 ring-(--d-pane-chat) forced-color-adjust-none forced-colors:bg-[CanvasText]"
      :class="status.kind === 'waiting' ? 'bg-(--d-warning-fill) d-pulsing' : 'bg-(--d-accent-fill)'"
    />
  </div>
</template>
