<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, CircleX, KeyRound, LoaderCircle, TriangleAlert } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { visibleText } from '@shared/visible-text';
import CommandBox from '../../components/CommandBox.vue';
import type { DamoclesOverlayApi, PasswordlessNoticeCode, PasswordlessRun, PasswordlessStep } from '../../../preload/overlay-channels';
import PasswordlessRemovals from './PasswordlessRemovals.vue';
import type { ShellPlatform } from '../../../preload/shell-channels';
import { passwordlessCauseText, passwordlessFailureKey } from '../connect-text';
import { answerOf } from '../popup-answer';

// Set up passwordless login: main generates a key for Damocles, installs it on the host and signs in with it; each step
// shows inline from main's run, finishing with a check, then the removal of an old key line when the record held one. A failure
// names its cause, with Try again and Show log.
// notice: the card notice it sits in, which offers its own start and leaves on success, so the done line shows elsewhere.
const props = defineProps<{ api: DamoclesOverlayApi; hostId: string; hostName: string; os?: ShellPlatform | undefined; run?: PasswordlessRun | undefined; notice?: PasswordlessNoticeCode | undefined }>();
const emit = defineEmits<{ showLog: [] }>();
const { t } = useI18n();

const STEPS: readonly PasswordlessStep[] = ['generate', 'install', 'verify'];
const states = computed(() => props.run?.steps);
const remove = computed(() => props.run?.remove);
const again = computed(() => props.notice !== undefined);
const result = computed(() => props.run?.result);
// the call itself failed, before main answered
const callFailed = ref(false);
// from Try again until main answers, so the old result is gone before main's first snapshot of the new run
const retrying = ref(false);
const running = computed(() => retrying.value || (props.run !== undefined && result.value === undefined && props.run.failed !== true));
const stepsList = ref<HTMLElement | null>(null);
const retryButton = ref<InstanceType<typeof Button> | null>(null);
const startButton = ref<InstanceType<typeof Button> | null>(null);

// The start button leaving under focus hands it to the steps that replace it.
watch(running, async (now) => {
  const button = startButton.value?.$el as HTMLElement | undefined;
  if (!now || !button || document.activeElement !== button) return;
  await nextTick();
  stepsList.value?.focus();
});

async function start(): Promise<void> {
  callFailed.value = false;
  try {
    // main answers when its run ends, which its snapshots show
    await answerOf(props.api.setUpPasswordless(props.hostId));
  } catch {
    callFailed.value = true;
  }
}

async function retry(): Promise<void> {
  retrying.value = true;
  await nextTick();
  stepsList.value?.focus();
  try {
    await start();
  } finally {
    retrying.value = false;
  }
}

const stepLabel = (step: PasswordlessStep): string => (step === 'install'
  ? t(props.os === 'win32' ? 'remote.passwordless.step.installWindows' : 'remote.passwordless.step.install', { name: props.hostName })
  : t(`remote.passwordless.step.${step}`));
// the fourth step, as S7 names it: the shared key, or the record's own earlier key
const removeStep = computed(() => (remove.value?.key === 'shared' ? 'removeShared' : 'removeOld'));
const removeLabel = computed(() => t(`remote.passwordless.step.${removeStep.value}${props.os === 'win32' ? 'Windows' : ''}`, { name: props.hostName }));

const failure = computed(() => {
  if (retrying.value) return undefined;
  if (callFailed.value || props.run?.failed) return { key: 'remote.passwordless.callFailed', code: undefined, path: undefined, command: undefined, hop: undefined, reason: undefined, cause: '' };
  const current = result.value;
  if (!current || current.ok) return undefined;
  const { path, command, hop, reason } = current.params;
  return { key: passwordlessFailureKey(current), code: current.code, path: path && visibleText(path), command, hop, reason, cause: passwordlessCauseText(current, props.hostName, t) };
});

// Focus left on the steps by Try again moves to the next Try again once the result is back.
watch(failure, async (shown) => {
  if (!shown || document.activeElement !== stepsList.value) return;
  await nextTick();
  (retryButton.value?.$el as HTMLElement | undefined)?.focus();
});
</script>

<template>
  <div
    class="flex flex-col gap-2"
    data-testid="passwordless"
  >
    <Button
      v-if="!running && !result && !failure && again"
      ref="startButton"
      type="button"
      variant="outline"
      size="sm"
      :data-testid="notice === 'sharedKey' ? 'host-notice-move-to-own-key' : 'host-notice-set-up-again'"
      class="h-6 self-start rounded-7 border-(--d-border2) bg-(--d-card) px-2 text-11 text-(--d-text)"
      @click="start"
    >
      {{ notice === 'sharedKey' ? t('remote.notice.moveToOwnKey') : t('remote.notice.setUpAgain') }}
    </Button>
    <Button
      v-else-if="!running && !result && !failure"
      ref="startButton"
      type="button"
      size="sm"
      data-testid="passwordless-start"
      class="h-7.5 self-start rounded-8 px-3 text-12 font-semibold"
      @click="start"
    >
      <KeyRound aria-hidden="true" />
      {{ t('remote.passwordless.start') }}
    </Button>
    <ol
      v-if="states"
      ref="stepsList"
      tabindex="-1"
      :aria-label="t('remote.passwordless.steps', { name: hostName })"
      :aria-busy="running ? 'true' : undefined"
      class="flex flex-col gap-1.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--d-accent-fill)"
    >
      <li
        v-for="step in STEPS"
        :key="step"
        data-testid="passwordless-step"
        :data-step="step"
        :data-state="states[step]"
        class="flex items-center gap-2 text-12"
        :class="states[step] === 'pending' ? 'text-(--d-faint-text)' : 'text-(--d-text)'"
      >
        <span
          aria-hidden="true"
          class="grid size-4 shrink-0 place-items-center"
        >
          <LoaderCircle
            v-if="states[step] === 'running'"
            class="size-3.5 d-spinning text-(--d-accent-text)"
          />
          <Check
            v-else-if="states[step] === 'done'"
            class="size-3.5 d-icon-in text-(--d-success-text)"
          />
          <CircleX
            v-else-if="states[step] === 'failed'"
            class="size-3.5 d-icon-in text-(--d-danger-text)"
          />
          <span
            v-else
            class="size-1.5 rounded-full bg-(--d-border2)"
          />
        </span>
        <span class="min-w-0 wrap-anywhere">{{ stepLabel(step) }}</span>
        <span class="sr-only">{{ t(`remote.passwordless.state.${states[step]}`) }}</span>
      </li>
      <li
        v-if="remove"
        data-testid="passwordless-step"
        :data-step="removeStep"
        :data-state="remove.state"
        class="flex items-center gap-2 text-12"
        :class="remove.state === 'pending' ? 'text-(--d-faint-text)' : 'text-(--d-text)'"
      >
        <span
          aria-hidden="true"
          class="grid size-4 shrink-0 place-items-center"
        >
          <LoaderCircle
            v-if="remove.state === 'running'"
            class="size-3.5 d-spinning text-(--d-accent-text)"
          />
          <Check
            v-else-if="remove.state === 'done'"
            class="size-3.5 d-icon-in text-(--d-success-text)"
          />
          <TriangleAlert
            v-else-if="remove.state === 'unfinished'"
            class="size-3.5 d-icon-in text-(--d-warning-text)"
          />
          <span
            v-else
            class="size-1.5 rounded-full bg-(--d-border2)"
          />
        </span>
        <span class="min-w-0 wrap-anywhere">{{ removeLabel }}</span>
        <span class="sr-only">{{ t(`remote.passwordless.state.${remove.state}`) }}</span>
      </li>
    </ol>
    <div
      aria-live="polite"
      data-testid="passwordless-result"
      class="flex flex-col gap-1 empty:-mt-2"
    >
      <template v-if="result?.ok && !again">
        <p
          data-testid="passwordless-done"
          class="text-12 text-(--d-success-text)"
        >
          {{ t('remote.passwordless.done', { name: hostName }) }}
        </p>
        <PasswordlessRemovals
          :removals="result.removals ?? []"
          :host-name="hostName"
        />
      </template>
    </div>
    <div
      v-if="failure"
      role="alert"
      data-testid="passwordless-failure"
      :data-code="failure.code"
      class="flex flex-col gap-2 rounded-8 bg-(--d-danger-fill)/12 px-2.5 py-2 text-12 text-(--d-danger-text) wrap-anywhere"
    >
      <i18n-t
        tag="p"
        data-testid="passwordless-failure-text"
        :keypath="failure.key"
        scope="global"
      >
        <template #name>
          {{ hostName }}
        </template>
        <template #path>
          <span
            dir="ltr"
            class="font-mono text-11.5"
          >{{ failure.path }}</span>
        </template>
        <template #hop>
          <span
            dir="ltr"
            class="font-mono text-11.5"
          >{{ failure.hop }}</span>
        </template>
        <template #cause>
          {{ failure.cause }}
        </template>
        <template #reason>
          {{ failure.reason }}
        </template>
      </i18n-t>
      <CommandBox
        v-if="failure.command"
        :command="failure.command"
      />
      <p
        v-if="notice === 'sharedKey'"
        data-testid="passwordless-shared-untouched"
        class="text-(--d-text)"
      >
        {{ t('remote.passwordless.sharedUntouched', { name: hostName }) }}
      </p>
      <div class="flex flex-wrap items-center gap-1.5">
        <Button
          ref="retryButton"
          type="button"
          size="sm"
          data-testid="passwordless-retry"
          class="h-6 rounded-7 px-2 text-11 font-semibold"
          @click="retry"
        >
          {{ t('remote.passwordless.retry') }}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          class="h-6 rounded-7 border-(--d-border2) bg-(--d-card) px-2 text-11 text-(--d-text)"
          @click="emit('showLog')"
        >
          {{ t('remote.card.showLog') }}
        </Button>
      </div>
    </div>
  </div>
</template>
