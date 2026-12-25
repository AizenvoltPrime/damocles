<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { GitBranch, Lock } from 'lucide-vue-next';
import type { RepairedWorktree } from '../../preload/overlay-channels';
import { isWindowsPath, reviewedWorktreeCommand } from '../../../shared/repair-commands';
import CommandBox from './CommandBox.vue';

// S13 write's git worktrees that moved with the old folder, in RepairSecretList's layout: each one's project and branch, what
// became of it, its new path to copy and, when it waits for review, the command that reconnects it. more: how many more moved.
// hostName: absent for this computer's own repair, whose projects may be such folders too.
const props = defineProps<{ headingId: string; hostName?: string; worktrees: readonly RepairedWorktree[]; more: number }>();
const { t } = useI18n();

// where the command runs: a Windows worktree's is PowerShell's, which Command Prompt does not read
function where({ to }: RepairedWorktree): string {
  const powerShell = isWindowsPath(to);
  if (props.hostName === undefined) return t(powerShell ? 'local.private.worktrees.inPowerShell' : 'local.private.worktrees.inTerminal');
  return t(powerShell ? 'remote.repair.worktrees.onHostPowerShell' : 'remote.repair.worktrees.onHost', { name: props.hostName });
}

const items = computed(() => props.worktrees.map((worktree) => ({
  to: worktree.to,
  state: worktree.state,
  project: worktree.project === undefined ? undefined : (worktree.project.split(/[\\/]/).filter((part) => part !== '').at(-1) ?? worktree.project),
  folder: worktree.project,
  branch: worktree.branch,
  text: worktree.state === 'reconnected' ? t('remote.repair.worktrees.reconnected') : props.hostName === undefined ? t(`local.private.worktrees.${worktree.cause}`, { where: where(worktree) }) : t(`remote.repair.worktrees.review.${worktree.cause}`, { name: props.hostName, where: where(worktree) }),
  command: reviewedWorktreeCommand(worktree),
})));
</script>

<template>
  <section class="flex flex-col gap-1.5">
    <h3
      :id="headingId"
      class="text-12 font-semibold"
    >
      {{ t('remote.repair.worktrees.heading') }}
    </h3>
    <p
      data-testid="repair-worktrees-check"
      class="text-12 text-(--d-muted)"
    >
      {{ t('remote.repair.worktrees.check') }}
    </p>
    <ul
      v-if="items.length > 0"
      data-testid="repair-worktrees"
      :aria-labelledby="headingId"
      class="flex max-h-72 flex-col overflow-y-auto overscroll-contain rounded-8 border border-(--d-border) px-2.5 py-0.5"
    >
      <li
        v-for="item in items"
        :key="item.to"
        :data-state="item.state"
        class="grid grid-cols-[0.875rem_minmax(0,1fr)] gap-x-2.5 py-2 text-12 not-first:border-t not-first:border-(--d-border)"
      >
        <component
          :is="item.state === 'reconnected' ? GitBranch : Lock"
          aria-hidden="true"
          class="mt-0.5 size-3.5"
          :class="item.state === 'reconnected' ? 'text-(--d-muted)' : 'text-(--d-warning-text)'"
        />
        <span class="flex min-w-0 flex-col gap-1">
          <span
            data-item-part
            :title="item.folder"
            class="font-medium wrap-anywhere"
          >{{ item.project ?? t('remote.repair.worktrees.unnamed') }}<template v-if="item.branch">{{ ' ' }}<span
            dir="ltr"
            class="font-mono text-11 font-normal"
          >{{ item.branch }}</span></template></span>
          <CommandBox
            :command="item.to"
            kind="path"
          />
          <span
            data-item-part
            class="text-(--d-muted)"
          >{{ item.text }}</span>
          <CommandBox
            v-if="item.command"
            :command="item.command"
          />
        </span>
      </li>
    </ul>
    <p
      v-if="more > 0"
      data-testid="repair-worktrees-more"
      class="text-12 text-(--d-muted)"
    >
      {{ t('remote.repair.worktrees.more', more, { named: { count: more } }) }}
    </p>
    <p
      v-if="hostName === undefined"
      class="text-12 text-(--d-muted)"
    >
      {{ t('local.private.worktrees.projects') }}
    </p>
  </section>
</template>
