<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useResizeObserver } from '@vueuse/core';
import { Check, ChevronRight, Ellipsis, Folder, FolderGit2, GitBranch, GitMerge, Plus, Trash2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { spacedRemPx } from '@/composables/useRemPx';
import { visibleText } from '@shared/visible-text';
import type { OverlayMenuItem } from '../../preload/overlay-channels';
import { PROJECT_GROUP_KEY, type WorktreeFinishAction } from '../../preload/shell-channels';
import type { ChatListRow } from '../chat-list';
import { fitActions } from '../layout/action-fit';
import { finishActionOf, finishMenuItems } from '../worktree-menu';

// A chat list's group header: the Project folder or a chat worktree, with main's counts and the group's hover actions.
const props = defineProps<{
  row: Extract<ChatListRow, { kind: 'projectGroup' | 'worktreeGroup' }>;
  optionId: string;
  // the listbox's keyboard position
  active: boolean;
  // the header's menu is open, so its hover actions stay shown
  menuOpen: boolean;
}>();
const emit = defineEmits<{
  toggle: [];
  menu: [event: MouseEvent];
  actions: [button: HTMLElement];
  newHere: [];
  finish: [action: WorktreeFinishAction];
}>();
const { t } = useI18n();

const ROW_ACTION = 'size-5.5 rounded-md text-(--d-muted) hover:bg-(--d-border2) hover:text-(--d-accent) disabled:opacity-40 [&_svg]:size-3';

const worktree = computed(() => (props.row.kind === 'worktreeGroup' ? props.row.group : undefined));
const counts = computed(() => (props.row.kind === 'worktreeGroup' ? props.row.group.counts : props.row.counts));
const projectBranch = computed(() => (props.row.kind === 'projectGroup' && props.row.branch !== undefined ? visibleText(props.row.branch) : undefined));

// What the header reads as: the Project folder with its branch, a worktree's branch, or a pending worktree's start.
const name = computed(() => {
  const group = worktree.value;
  if (!group) return projectBranch.value === undefined ? t('chats.group.projectFolder') : t('chats.group.project', { branch: projectBranch.value });
  return group.status === 'pending' ? t('worktree.row.newFrom', { branch: visibleText(group.branch) }) : visibleText(group.branch);
});

const finishItems = computed((): OverlayMenuItem[] => {
  const group = worktree.value;
  return group?.worktreeId !== undefined && group.finish !== undefined ? finishMenuItems(t, group.finish, group.baseBranch) : [];
});
// Merge and Delete as the menu offers them, the hover shortcuts of the finish actions.
const shortcut = (action: WorktreeFinishAction) => {
  const item = finishItems.value.find((each) => each.kind === 'item' && finishActionOf(each.id) === action);
  return item?.kind === 'item' ? item : undefined;
};
const merge = computed(() => shortcut('merge'));
const remove = computed(() => shortcut('delete'));
const opensHere = computed(() => (worktree.value ? worktree.value.newChatIn !== undefined : true));
const pending = computed(() => worktree.value?.status === 'pending');

// VS Code's action bar with overflow, ranked New chat here, Merge, Delete: what the header's measured width cannot hold beside
// a 3rem branch folds from the end into a worktree's menu button, which offers them all. The Project folder has no menu.
// rem of ROW_ACTION's size-5.5, the chevron's size-3, the icon's size-3.25 and the line's gap-1.25
const ACTION_REM = 1.375;
const BESIDE_REM = 0.75 + 0.8125 + 4 * 0.3125;
const NAME_MIN_REM = 3;
const head = ref<HTMLElement | null>(null);
// the header's content box, unmeasured until its first layout
const headWidth = ref(Number.POSITIVE_INFINITY);
useResizeObserver(head, (entries) => {
  headWidth.value = entries[0]?.contentRect.width ?? Number.POSITIVE_INFINITY;
});
const actions = computed(() => [...(opensHere.value ? ['new' as const] : []), ...(merge.value ? ['merge' as const] : []), ...(remove.value ? ['delete' as const] : [])]);
const fit = computed(() => {
  const button = spacedRemPx(ACTION_REM);
  // 1: the actions' gap-px
  return fitActions(actions.value.map(() => button), { room: headWidth.value - spacedRemPx(BESIDE_REM + NAME_MIN_REM), gap: 1, more: worktree.value ? button : Number.POSITIVE_INFINITY, moreAlways: worktree.value !== undefined });
});
const actionShown = (action: (typeof actions.value)[number]): boolean => actions.value.indexOf(action) < fit.value.shown;

// A live worktree whose branch landed in the project folder's branch; Clean up opens Delete worktree.
const merged = computed(() => (worktree.value?.status === 'live' ? worktree.value.merged : undefined));
const mergedInto = computed(() => (merged.value ? visibleText(merged.value.into) : ''));

const label = computed(() => [
  name.value,
  ...(merged.value ? [t('chats.group.mergedLabel', { branch: mergedInto.value })] : []),
  ...(counts.value.needsYou > 0 ? [t('chats.group.needsYou', { n: counts.value.needsYou }, counts.value.needsYou)] : []),
  ...(counts.value.running > 0 ? [t('chats.group.running', { n: counts.value.running }, counts.value.running)] : []),
  props.row.folded ? t('chats.group.collapsed') : t('chats.group.expanded'),
].join(', '));
</script>

<template>
  <div
    :id="optionId"
    ref="head"
    role="option"
    aria-selected="false"
    :aria-label="label"
    data-testid="chat-group"
    :data-group-key="worktree?.key ?? PROJECT_GROUP_KEY"
    :data-group-status="worktree?.status"
    :data-folded="row.folded || undefined"
    class="group/head flex h-full cursor-pointer flex-col justify-center rounded-lg ps-1 pe-1.5 select-none hover:bg-(--d-hover)"
    :class="active ? 'group-focus-visible/list:outline group-focus-visible/list:-outline-offset-1 group-focus-visible/list:outline-(--d-accent-fill)' : ''"
    @click="emit('toggle')"
    @contextmenu.prevent="emit('menu', $event)"
  >
    <div class="flex h-7 shrink-0 items-center gap-1.25">
      <ChevronRight
        aria-hidden="true"
        class="size-3 shrink-0 text-(--d-faint) transition-transform duration-150 ease-out motion-reduce:transition-none"
        :class="row.folded ? '' : 'rotate-90'"
      />
      <component
        :is="worktree ? (worktree.status === 'pending' ? FolderGit2 : GitBranch) : Folder"
        aria-hidden="true"
        class="size-3.25 shrink-0"
        :class="worktree ? 'text-(--d-accent)' : 'text-(--d-faint-text)'"
      />
      <span
        v-if="!worktree"
        data-testid="chat-group-name"
        class="min-w-0 truncate text-11.5 font-medium text-(--d-muted)"
        :title="name"
      >
        {{ t('chats.group.projectFolder') }}<template v-if="projectBranch !== undefined">
          · <span
            class="font-mono text-10.5"
            dir="ltr"
          >{{ projectBranch }}</span>
        </template>
      </span>
      <span
        v-else
        data-testid="chat-group-name"
        class="min-w-0 truncate text-11.5 font-medium text-(--d-muted)"
        :class="pending ? 'italic' : 'font-mono'"
        :dir="pending ? undefined : 'ltr'"
        :title="name"
      >{{ name }}</span>
      <span
        aria-hidden="true"
        class="flex shrink-0 items-center gap-1"
        :class="menuOpen ? 'hidden' : 'group-hover/head:hidden'"
      >
        <span
          v-if="counts.needsYou > 0"
          data-testid="chat-group-needs-you"
          class="flex items-center gap-1 rounded-full bg-(--d-warning-fill)/15 px-1.5 text-10 text-(--d-warning-text)"
        >
          <span class="size-1.25 rounded-full bg-(--d-warning-fill)" />
          <span class="@max-[17rem]/sb:hidden">{{ t('chats.group.needsYou', { n: counts.needsYou }, counts.needsYou) }}</span>
          <span class="hidden @max-[17rem]/sb:inline">{{ counts.needsYou }}</span>
        </span>
        <span
          v-if="counts.running > 0"
          data-testid="chat-group-running"
          class="flex items-center gap-1 rounded-full bg-(--d-accent-soft) px-1.5 text-10 text-(--d-accent-text)"
        >
          <span class="size-1.25 d-pulsing rounded-full bg-(--d-accent-fill)" />
          <span class="@max-[17rem]/sb:hidden">{{ t('chats.group.running', { n: counts.running }, counts.running) }}</span>
          <span class="hidden @max-[17rem]/sb:inline">{{ counts.running }}</span>
        </span>
      </span>
      <span class="flex-1" />
      <!-- Mouse shortcuts, out of the Tab order and hidden like a chat row's; keyboard users have the header's menu and Delete. -->
      <span
        v-if="!pending"
        aria-hidden="true"
        class="shrink-0 d-actions-in items-center gap-px"
        :class="menuOpen ? 'flex' : 'hidden group-hover/head:flex'"
      >
        <Button
          v-if="opensHere"
          v-show="actionShown('new')"
          type="button"
          variant="ghost"
          size="icon-sm"
          tabindex="-1"
          data-testid="chat-group-new"
          :class="ROW_ACTION"
          :title="worktree ? t('worktree.newChatHere') : t('chats.group.newChat')"
          @click.stop="emit('newHere')"
        >
          <Plus aria-hidden="true" />
        </Button>
        <Button
          v-if="merge"
          v-show="actionShown('merge')"
          type="button"
          variant="ghost"
          size="icon-sm"
          tabindex="-1"
          data-testid="chat-group-merge"
          :class="ROW_ACTION"
          :disabled="merge.disabled === true"
          :title="merge.disabled ? `${merge.label} (${merge.disabledReason})` : merge.label"
          @click.stop="emit('finish', 'merge')"
        >
          <GitMerge aria-hidden="true" />
        </Button>
        <Button
          v-if="remove"
          v-show="actionShown('delete')"
          type="button"
          variant="ghost"
          size="icon-sm"
          tabindex="-1"
          data-testid="chat-group-delete"
          class="size-5.5 rounded-md text-(--d-danger) opacity-80 hover:bg-(--d-danger-fill)/15 hover:text-(--d-danger) hover:opacity-100 disabled:opacity-40 [&_svg]:size-3"
          :disabled="remove.disabled === true"
          :title="remove.disabled ? `${remove.label} (${remove.disabledReason})` : remove.label"
          @click.stop="emit('finish', 'delete')"
        >
          <Trash2 aria-hidden="true" />
        </Button>
        <Button
          v-if="worktree"
          v-show="fit.more"
          type="button"
          variant="ghost"
          size="icon-sm"
          tabindex="-1"
          data-testid="chat-group-menu"
          :class="[ROW_ACTION, menuOpen && 'bg-(--d-border2) text-(--d-accent)']"
          :title="t('chats.more')"
          aria-haspopup="menu"
          :aria-expanded="menuOpen"
          @click.stop="emit('actions', $event.currentTarget as HTMLElement)"
        >
          <Ellipsis aria-hidden="true" />
        </Button>
      </span>
    </div>
    <!-- Clean up is a mouse shortcut of Delete worktree, as the hover actions are; keyboard users have Delete and the menu. -->
    <div
      v-if="merged"
      data-testid="chat-group-merged"
      :data-via="merged.via"
      :data-into="merged.into"
      class="flex h-5 min-w-0 shrink-0 items-center gap-1 ps-4.25 text-11 text-(--d-success-text)"
    >
      <Check
        aria-hidden="true"
        class="size-3 shrink-0"
      />
      <span
        class="min-w-0 truncate"
        :title="t('chats.group.merged', { branch: mergedInto })"
      >{{ t('chats.group.merged', { branch: mergedInto }) }}</span>
      <template v-if="remove">
        <span aria-hidden="true">·</span>
        <Button
          type="button"
          variant="link"
          size="sm"
          tabindex="-1"
          data-testid="chat-group-clean-up"
          class="h-auto shrink-0 px-0 text-11 font-normal text-(--d-accent-text)"
          :disabled="remove.disabled === true"
          :title="remove.disabled ? remove.disabledReason : undefined"
          @click.stop="emit('finish', 'delete')"
        >
          {{ t('chats.group.cleanUp') }}
        </Button>
      </template>
    </div>
  </div>
</template>
