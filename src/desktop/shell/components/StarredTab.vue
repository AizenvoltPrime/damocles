<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { CircleAlert, LoaderCircle, Unplug, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import TabContour from './TabContour.vue';
import type { StarredTabView } from './starred-strip';

/**
 * One tab of the starred strip (StarredTabs owns its keys, clicks and drag through the root's listeners and attributes, and its
 * tone through the root's class): flat between separators, or raised in the chat header's color, edged in its group's tone
 * inside a group. × unstars.
 */
defineProps<{
  tab: StarredTabView;
  // the open chat's tab
  current: boolean;
  // drawn as the open tab: the open chat's, or a dragged one
  raised: boolean;
  // the contour's edge, in the group's --tone
  edge?: 2 | undefined;
  // dragged: forced colors stroke its contour rather than outline it
  dragged?: boolean;
  // a hold to group's target: flat, under a 1px unfilled contour, clipped by `clip` under the dragged tab
  holdTarget?: boolean;
  clip?: string | undefined;
  // the strip's one tab stop
  roving: boolean;
}>();
const emit = defineEmits<{ unstar: [] }>();
const { t } = useI18n();

// what the tab's name adds after its title: its run state, then its draft
function spoken(tab: StarredTabView): string {
  const state = tab.status === 'running' ? t('chats.starredTabs.running') : tab.status === 'waiting' ? t('chats.starredTabs.needsYou') : undefined;
  return [state, tab.draft ? t('chats.starredTabs.draft') : undefined].filter((part) => part !== undefined).map((part) => `, ${part}`).join('');
}

const KEYS = 'Enter Delete Shift+F10 Control+Shift+PageUp Control+Shift+PageDown';
// The open chat's tab and a dragged one reach the strip's bottom edge above their neighbours, the flares over them; forced
// colors outline them, since the contour paints Canvas there.
const RAISED = 'z-2 rounded-t-8 font-semibold text-(--d-text)';
const OPEN_OUTLINE = 'forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]';
// A flat tab's separator is its ::before at its start, hidden at the strip's start, after a group's chip, beside a hovered tab,
// after the raised one, after a group whose last tab is raised and beside a hold to group's target, which stacks its contour.
const FLAT = [
  'mb-1 rounded-7 hover:bg-(--d-hover) hover:text-(--d-text)',
  'before:bg-(--d-border2) forced-colors:before:bg-[CanvasText] first:before:bg-transparent hover:before:bg-transparent [:hover+&]:before:bg-transparent [[aria-selected=true]+&]:before:bg-transparent',
  '[[data-starred-chip]+&]:before:bg-transparent [[data-starred-group]:has(>[aria-selected=true]:last-child)+&]:before:bg-transparent',
  'data-hold-target:z-1 data-hold-target:before:bg-transparent [[data-hold-target]+&]:before:bg-transparent',
].join(' ');
</script>

<template>
  <div
    role="tab"
    data-starred-tab
    data-testid="starred-tab"
    :data-chat-id="tab.id"
    :data-current="current || undefined"
    :data-chat-state="tab.status"
    :data-offline="tab.offline || undefined"
    :data-elsewhere="tab.project !== undefined || undefined"
    :data-hold-target="holdTarget || undefined"
    :aria-selected="current"
    :aria-keyshortcuts="KEYS"
    :aria-description="tab.details.length > 0 ? tab.details.join(', ') : undefined"
    :tabindex="roving ? 0 : -1"
    :title="[tab.title, ...tab.details].join('\n')"
    class="group/tab relative mt-1 flex max-w-52 min-w-24 flex-[0_1_auto] cursor-pointer items-center gap-1 ps-2 pe-1 text-12 focus-visible:outline-hidden select-none before:absolute before:inset-y-1.5 before:inset-s-0 before:w-px focus-visible:shadow-[inset_0_0_0_1px_var(--d-accent-fill)] data-dragging:z-5"
    :class="raised ? [RAISED, dragged ? '' : OPEN_OUTLINE] : [FLAT, tab.offline ? 'text-(--d-faint-text)' : 'text-(--d-muted)']"
  >
    <TabContour
      v-if="raised || holdTarget"
      :edge="holdTarget ? 1 : edge"
      :hollow="holdTarget === true && !raised"
      :clip="clip"
      :forced-edge="dragged === true"
    />
    <Unplug
      v-if="tab.offline"
      aria-hidden="true"
      data-testid="starred-tab-offline"
      class="size-3 shrink-0"
    />
    <CircleAlert
      v-else-if="tab.status === 'waiting'"
      aria-hidden="true"
      class="size-3 shrink-0 d-pulsing text-(--d-warning)"
    />
    <LoaderCircle
      v-else-if="tab.status === 'running'"
      aria-hidden="true"
      class="size-3 shrink-0 d-spinning text-(--d-accent)"
    />
    <span
      class="min-w-0 truncate"
      :class="tab.project !== undefined ? 'flex-[0_1_auto]' : 'flex-1'"
      data-testid="starred-tab-title"
    >{{ tab.title }}</span>
    <!-- shrinks first, so the title keeps its room; the description names the place for a screen reader -->
    <span
      v-if="tab.project !== undefined"
      aria-hidden="true"
      data-testid="starred-tab-project"
      class="min-w-0 flex-[1_999_auto] truncate text-11 font-normal text-(--d-faint-text)"
    >{{ tab.project }}</span>
    <span
      v-if="tab.status === 'running' || tab.status === 'waiting' || tab.draft"
      class="sr-only"
    >{{ spoken(tab) }}</span>
    <!-- A mouse shortcut out of the Tab order; the keyboard unstars with Delete or the tab menu. -->
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      tabindex="-1"
      aria-hidden="true"
      data-unstar
      data-testid="starred-tab-unstar"
      class="size-4.5 shrink-0 rounded-5 text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3"
      :class="[raised || tab.draft ? '' : 'opacity-0 group-hover/tab:opacity-100 group-focus-visible/tab:opacity-100', tab.draft ? 'relative' : '']"
      :title="t('chats.starredTabs.unstarTitle', { title: tab.title })"
      @click.stop="emit('unstar')"
    >
      <!-- The unsaved dot holds the close slot until hover or focus shows × -->
      <span
        v-if="tab.draft"
        aria-hidden="true"
        data-testid="starred-tab-draft-dot"
        class="absolute inset-1.25 rounded-full bg-(--d-text) opacity-75 forced-color-adjust-none forced-colors:bg-[CanvasText] group-hover/tab:opacity-0 group-focus-visible/tab:opacity-0"
      />
      <X
        class="size-3"
        :class="tab.draft ? 'opacity-0 group-hover/tab:opacity-100 group-focus-visible/tab:opacity-100' : ''"
      />
    </Button>
  </div>
</template>
