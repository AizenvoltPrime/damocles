<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleX, FolderMinus, FolderSearch, FolderX, LoaderCircle, RotateCw } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { visibleText } from '@shared/visible-text';
import type { DamoclesShellApi, ShellProject } from '../../preload/shell-channels';
import type { RelocationStepName } from '../../../core/project-relocation/types';
import { confirmStopMoving } from '../stop-moving';

// A project whose folder is not there, in the chat list's place: why, Locate… first, its move's progress, pause or refusal,
// and Remove project; main renders every reason. The project's menu on its rail avatar has the same actions.
const props = defineProps<{
  api: DamoclesShellApi;
  project: ShellProject;
}>();
const { t } = useI18n();
const titleId = useId();

// In RELOCATION_STEPS order, which the bar counts through.
const STEP_LABELS: Readonly<Record<RelocationStepName, string>> = {
  checkpoints: 'projects.locate.step.checkpoints',
  sessions: 'projects.locate.step.sessions',
  artifacts: 'projects.locate.step.artifacts',
  worktrees: 'projects.locate.step.worktrees',
  repair: 'projects.locate.step.repair',
  memory: 'projects.locate.step.memory',
  compass: 'projects.locate.step.compass',
  hostState: 'projects.locate.step.hostState',
};
const STEPS = Object.keys(STEP_LABELS);

const relocation = computed(() => props.project.relocation);
const state = computed(() => relocation.value?.state ?? 'absent');
const move = computed(() => (relocation.value?.state === 'running' || relocation.value?.state === 'paused' ? relocation.value : undefined));
const abandonable = computed(() => relocation.value?.state === 'paused' && relocation.value.abandonable === true);
const presence = computed(() => props.project.presence ?? 'missing');

const progressText = computed(() => {
  const value = move.value;
  if (!value) return '';
  // a remote core newer than this app may name a step it does not know
  const step = t(Object.hasOwn(STEP_LABELS, value.step) ? STEP_LABELS[value.step] : 'projects.locate.step.other');
  return value.total > 0 ? t('projects.locate.progress', value.total, { named: { step, done: value.done, total: value.total } }) : step;
});
// Each step is an equal share of the bar, and the chats moved fill the current one; null, indeterminate, for a step this app
// does not know.
const percent = computed(() => {
  const value = move.value;
  if (!value) return 0;
  const at = STEPS.indexOf(value.step);
  if (at < 0) return null;
  const within = value.total > 0 ? value.done / value.total : 0;
  return Math.round(((at + within) / STEPS.length) * 100);
});
const spoken = computed(() => (relocation.value?.state === 'refused' || relocation.value?.state === 'paused' ? relocation.value.reason.text : ''));

// One action at a time; the button pressed stays focusable (aria-disabled) while main answers.
const pending = ref<'move' | 'remove'>();
const removeRefusal = ref('');

async function run(kind: 'move' | 'remove', action: () => Promise<void>, what: string): Promise<void> {
  if (pending.value) return;
  removeRefusal.value = '';
  pending.value = kind;
  try {
    await action();
  } catch (error) {
    console.error(`[projects] ${what} failed`, error);
  } finally {
    pending.value = undefined;
  }
}

const locate = (): Promise<void> => run('move', () => props.api.locateProject(props.project.key), 'locating the project');
const retry = (): Promise<void> => run('move', () => props.api.retryRelocation(props.project.key), 'retrying the move');
const stopMoving = (): Promise<void> => run('move', () => confirmStopMoving(props.api, props.project, t), 'stopping the move');
const remove = (): Promise<void> => run('remove', async () => {
  const project = props.project;
  const result = await props.api.removeProject(project.key);
  if (!result.ok) removeRefusal.value = t('projects.removeRefused', { name: project.name, reason: result.reason });
}, 'removing the project');

// A button that goes away under focus as the move starts, pauses or ends hands it to the title.
const root = ref<HTMLElement | null>(null);
const title = ref<HTMLElement | null>(null);
watch(state, async () => {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.value?.contains(active)) return;
  await nextTick();
  if (!active.isConnected) title.value?.focus();
});

const ACTION = 'h-7 gap-1.5 rounded-md px-2.5 text-12 aria-disabled:cursor-default aria-disabled:opacity-50 [&_svg]:size-3.5';
</script>

<template>
  <section
    ref="root"
    data-testid="project-locate"
    :data-project-key="project.key"
    :data-state="state"
    :data-presence="project.presence"
    :aria-labelledby="titleId"
    class="flex min-w-0 flex-col items-start gap-2 rounded-xl border border-(--d-border) bg-(--d-card) p-3.5 text-12 text-(--d-muted)"
  >
    <span
      aria-hidden="true"
      data-testid="project-locate-icon"
      class="grid size-8 place-items-center rounded-lg [&_svg]:size-4.5"
      :class="state === 'running' ? 'bg-(--d-accent-soft) text-(--d-accent-text)' : 'bg-(--d-warning-fill)/16 text-(--d-warning-text)'"
    >
      <LoaderCircle
        v-if="state === 'running'"
        class="d-spinning"
      />
      <FolderSearch v-else-if="move" />
      <FolderX v-else />
    </span>
    <h3
      :id="titleId"
      ref="title"
      tabindex="-1"
      data-testid="project-locate-title"
      class="text-13/snug font-semibold wrap-anywhere text-(--d-text) focus-visible:outline-hidden"
    >
      {{ move ? t('projects.locate.movingTitle', { name: project.name }) : t('content.absent.title', { name: project.name }) }}
    </h3>
    <template v-if="move">
      <p
        data-testid="project-locate-progress"
        :data-step="move.step"
        :data-done="move.done"
        :data-total="move.total"
        class="leading-normal wrap-break-word"
      >
        {{ state === 'paused' ? t('projects.locate.paused', { progress: progressText }) : progressText }}
      </p>
      <!-- an unknown step's bar is indeterminate: the sweep while it runs, its track alone while it waits -->
      <Progress
        data-testid="project-locate-bar"
        :data-percent="percent ?? undefined"
        :model-value="percent"
        :get-value-label="() => progressText"
        class="h-1 bg-(--d-hover) *:duration-200 *:ease-out motion-reduce:*:transition-none"
        :class="[state === 'paused' ? '*:bg-(--d-warning-fill) [--tone:var(--d-warning-fill)]' : '*:bg-(--d-accent-fill) [--tone:var(--d-accent-fill)]', percent === null && state === 'running' ? 'd-sweep-bar' : '']"
      />
      <!-- Each path keeps its end, the folder's name, as the header's does: a start-cutting box around text isolated left to
           right, the whole path in its title. -->
      <p
        data-testid="project-locate-from"
        class="flex max-w-full gap-1.5 text-11 text-(--d-faint-text)"
      >
        <span class="shrink-0">{{ t('projects.locate.from') }}</span>
        <span
          dir="rtl"
          class="min-w-0 truncate font-mono text-(--d-muted) [text-align:match-parent]"
          :title="visibleText(project.fsPath)"
        ><span dir="ltr">{{ visibleText(project.fsPath) }}</span></span>
      </p>
      <p
        data-testid="project-locate-to"
        class="flex max-w-full gap-1.5 text-11 text-(--d-faint-text)"
      >
        <span class="shrink-0">{{ t('projects.locate.to') }}</span>
        <span
          dir="rtl"
          class="min-w-0 truncate font-mono text-(--d-muted) [text-align:match-parent]"
          :title="visibleText(move.to)"
        ><span dir="ltr">{{ visibleText(move.to) }}</span></span>
      </p>
      <p
        v-if="state === 'running' && relocation?.reason"
        data-testid="project-locate-reason"
        :data-code="relocation.reason.code"
        class="leading-normal wrap-break-word"
      >
        {{ relocation.reason.text }}
      </p>
    </template>
    <template v-else>
      <p
        data-testid="project-locate-why"
        class="leading-normal wrap-break-word"
      >
        {{ t(`content.absent.${presence}`) }}
      </p>
      <p
        data-testid="project-locate-path"
        class="flex max-w-full font-mono text-11 text-(--d-faint-text)"
      >
        <span
          dir="rtl"
          class="min-w-0 truncate [text-align:match-parent]"
          :title="visibleText(project.fsPath)"
        ><span dir="ltr">{{ visibleText(project.fsPath) }}</span></span>
      </p>
    </template>
    <!-- A refusal or pause is spoken from a region mounted empty before a reason fills it. -->
    <Teleport to="body">
      <p
        role="alert"
        data-testid="project-locate-alert"
        :data-project-key="project.key"
        class="sr-only"
      >
        {{ spoken }}
      </p>
    </Teleport>
    <div
      v-if="state !== 'running'"
      class="mt-1 flex flex-wrap items-center gap-1.5"
    >
      <!-- aria-disabled, not disabled, while busy, since a disabled button drops the keyboard focus -->
      <template v-if="state === 'paused'">
        <Button
          type="button"
          data-testid="project-locate-retry"
          :class="ACTION"
          :aria-disabled="pending !== undefined || undefined"
          @click="retry"
        >
          <RotateCw aria-hidden="true" />
          {{ t('projects.locate.retry') }}
        </Button>
        <Button
          v-if="abandonable"
          type="button"
          variant="outline"
          data-testid="project-locate-abandon"
          :class="ACTION"
          :aria-disabled="pending !== undefined || undefined"
          @click="stopMoving"
        >
          <CircleX aria-hidden="true" />
          {{ t('projects.locate.abandon') }}
        </Button>
      </template>
      <Button
        v-else-if="state !== 'notLocatable'"
        type="button"
        data-testid="project-locate-button"
        :class="ACTION"
        :aria-busy="pending === 'move' || undefined"
        :aria-disabled="pending !== undefined || undefined"
        :disabled="project.locateUnsupported"
        @click="locate"
      >
        <LoaderCircle
          v-if="pending === 'move'"
          aria-hidden="true"
          class="d-spinning"
        />
        <FolderSearch
          v-else
          aria-hidden="true"
        />
        {{ t('projects.locate.action') }}
      </Button>
      <Button
        type="button"
        variant="ghost"
        data-testid="project-locate-remove"
        :class="[ACTION, 'text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text)']"
        :aria-busy="pending === 'remove' || undefined"
        :aria-disabled="pending !== undefined || undefined"
        @click="remove"
      >
        <FolderMinus aria-hidden="true" />
        {{ t('projects.remove') }}
      </Button>
    </div>
    <p
      v-if="state !== 'running' && relocation?.reason"
      data-testid="project-locate-reason"
      :data-code="relocation.reason.code"
      class="rounded-md bg-(--d-danger-fill)/10 px-2.5 py-2 leading-normal wrap-anywhere text-(--d-danger-text)"
    >
      {{ relocation.reason.text }}
    </p>
    <p
      v-if="(state === 'absent' || state === 'refused') && project.locateUnsupported"
      data-testid="project-locate-unsupported"
      class="text-11/normal wrap-break-word"
    >
      {{ t('projects.locate.unsupported', { host: project.authority.name }) }}
    </p>
    <p
      v-else-if="state === 'absent' || state === 'refused'"
      data-testid="project-locate-hint"
      class="text-11/normal wrap-break-word text-(--d-faint-text)"
    >
      {{ t('projects.locate.hint') }}
    </p>
    <!-- mounted empty, so the refusal that fills it is spoken -->
    <p
      role="alert"
      data-testid="project-locate-remove-refusal"
      class="leading-normal wrap-break-word text-(--d-danger-text)"
      :class="removeRefusal ? '' : 'sr-only'"
    >
      {{ removeRefusal }}
    </p>
  </section>
</template>
