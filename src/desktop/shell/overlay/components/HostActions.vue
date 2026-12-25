<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { LoaderCircle, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import type { DamoclesOverlayApi, HostCardInfo, PopupAnswer, RemovalInfo, RemoveServerOptions, RemoveServerResult } from '../../../preload/overlay-channels';
import type { ProjectConnection, ShellPlatform } from '../../../preload/shell-channels';
import { useHostOperations } from '../host-operations';
import { answerOf, ran } from '../popup-answer';
import { endProcessesCommand } from '../connect-text';
import ForgetHostDialog from './ForgetHostDialog.vue';
import HostKeyDialog from './HostKeyDialog.vue';
import PasswordlessRemovals from './PasswordlessRemovals.vue';
import PasswordlessSetup from './PasswordlessSetup.vue';
import RemoveServerDialog from './RemoveServerDialog.vue';
import SecretPrompt from './SecretPrompt.vue';

// A saved host's actions, the same on its card and in Settings, Remote hosts: Set up passwordless login, Remove Damocles server
// and Forget host, which offers the removal first while the host is reachable. Its confirmations are reka alert dialogs, so
// opened over the Connect dialog they take the pointer and focus as nested layers. Main owns both operations' runs, so a view
// mounted mid-run, or again after one ended, shows the same steps and results.
const props = defineProps<{
  api: DamoclesOverlayApi;
  hostId: string;
  hostName: string;
  // a WSL host signs in through wsl.exe, so it has no passwordless setup
  kind: HostCardInfo['kind'];
  connection: ProjectConnection;
  passwordless: boolean;
  os?: ShellPlatform | undefined;
  // container records name this SSH host as the one they run on, so Forget host forgets them too
  containers: boolean;
  // a card notice holds the passwordless setup (NoticeSetup) or the key replacement (OldKeyNotice), so it shows nowhere here
  setupInNotice?: boolean;
}>();
// busy: a setup or removal runs here, whose progress the page shows; showLog: the page opens the host's log
const emit = defineEmits<{ busy: [busy: boolean]; showLog: [] }>();
const { t } = useI18n();

const connected = computed(() => props.connection === 'connected');
const operations = useHostOperations(props.api, () => props.hostId);
// A setup main holds stays shown, so its finished steps show after main reports the key.
const setup = computed(() => operations.value?.passwordless);
const setupRunning = computed(() => setup.value !== undefined && setup.value.result === undefined && setup.value.failed !== true);
// the notice holds the setup unless this place started the run it shows
const inNotice = computed(() => props.setupInNotice === true && (setup.value === undefined || setup.value.notice !== undefined));
// a notice's run that worked: the notice left, and this says so in its place
const setupDoneAgain = computed(() => !props.setupInNotice && setup.value?.notice !== undefined && setup.value.result?.ok === true);
const removalRun = computed(() => operations.value?.removal);
const removing = computed(() => removalRun.value !== undefined && removalRun.value.result === undefined && removalRun.value.failed !== true);
const removed = computed(() => removalRun.value?.result);
watch(() => removing.value || setupRunning.value, (busy) => emit('busy', busy));

// the removal dialog's facts while it is open
const removal = shallowRef<RemovalInfo | undefined>();
const forgetting = ref(false);
// a call that failed before main answered: which one
const failedCall = ref<'removalInfo' | 'remove' | 'forget' | undefined>();
const failed = computed(() => failedCall.value ?? (removalRun.value?.failed ? 'remove' : undefined));
// a removal asked from Forget host forgets the host once it succeeded
let forgetAfterRemoval = false;
// The removal stage's own ssh may ask for a secret or about a host key; main holds the question in the removal's run. An
// answered one hides at once.
const answered = ref<string | undefined>();
const asked = computed(() => {
  const prompt = removalRun.value?.prompt;
  return prompt && prompt.promptId !== answered.value ? prompt : undefined;
});

// null: Cancel, which ssh takes as no answer
async function answerAsked(answer: string | null, remember: boolean): Promise<void> {
  const prompt = asked.value;
  if (!prompt) return;
  answered.value = prompt.promptId;
  try {
    await ran(props.api.answerConnect(prompt.attemptId, prompt.promptId, answer, remember));
  } catch {
    failedCall.value = 'remove';
  }
}

async function askRemoval(thenForget: boolean): Promise<void> {
  failedCall.value = undefined;
  forgetAfterRemoval = thenForget;
  try {
    const info = await answerOf(props.api.removalInfo(props.hostId));
    if (info) removal.value = info;
  } catch {
    failedCall.value = 'removalInfo';
  }
}

async function remove(options: RemoveServerOptions | null): Promise<void> {
  removal.value = undefined;
  if (!options) return;
  await runRemoval(() => props.api.removeServer(props.hostId, options));
}

// Try again after daemonRunning or terminalHostRunning: main runs the same removal stage over ssh, with no connection to the
// host needed.
async function retryRemoval(): Promise<void> {
  failedCall.value = undefined;
  await runRemoval(() => props.api.retryRemoval(props.hostId));
}

async function runRemoval(call: () => Promise<PopupAnswer<RemoveServerResult>>): Promise<void> {
  const thenForget = forgetAfterRemoval;
  try {
    const result = await answerOf(call());
    if (result?.ok && thenForget) await forget();
  } catch {
    failedCall.value = 'remove';
  }
}

async function forget(): Promise<void> {
  try {
    await ran(props.api.forgetHost(props.hostId));
  } catch {
    failedCall.value = 'forget';
  }
}

function chooseForget(choice: 'cancel' | 'removeFirst' | 'forget'): void {
  forgetting.value = false;
  if (choice === 'removeFirst') void askRemoval(true);
  else if (choice === 'forget') void forget();
}

const removedText = computed(() => {
  const result = removed.value;
  if (!result) return undefined;
  if (!result.ok && result.code === 'stageFailed') return t(`remote.removeServer.stageFailed.${String(result.params['code'])}`, { name: props.hostName, ...result.params });
  if (!result.ok && result.code === 'terminalHostRunning') {
    const pids = String(result.params['pids']).split(' ');
    const key = result.params['os'] === 'win32' ? 'terminalHostRunningWindows' : 'terminalHostRunning';
    return t(`remote.removeServer.failure.${key}`, pids.length, { named: { name: props.hostName, pids: pids.join(' '), command: endProcessesCommand(result.params['os'], pids) } });
  }
  if (!result.ok) return t(`remote.removeServer.failure.${result.code}`, { name: props.hostName, ...result.params });
  return [
    t('remote.removeServer.done', { name: props.hostName }),
    ...result.notices.map((notice) => t(`remote.removeServer.notice.${notice.code === 'floorKept' ? `floorKept.${notice.params['files']}` : notice.code}`, { name: props.hostName, ...notice.params })),
  ].join(' ');
});
</script>

<template>
  <div class="flex flex-col gap-2">
    <!-- present from the notice's run start, so its line is announced -->
    <div
      v-if="setup?.notice !== undefined"
      aria-live="polite"
      data-testid="passwordless-result"
      class="flex flex-col gap-1 empty:-mt-2"
    >
      <template v-if="setupDoneAgain && setup.result?.ok">
        <p
          data-testid="passwordless-done"
          class="text-12 text-(--d-success-text)"
        >
          {{ setup.notice === 'sharedKey' ? t('remote.passwordless.ownKey', { name: hostName }) : t('remote.passwordless.doneAgain', { name: hostName }) }}
        </p>
        <PasswordlessRemovals
          :removals="setup.result.removals ?? []"
          :host-name="hostName"
        />
      </template>
    </div>
    <PasswordlessSetup
      v-if="kind === 'ssh' && !inNotice && !setupDoneAgain && (setup || (!passwordless && connected))"
      :api="api"
      :host-id="hostId"
      :host-name="hostName"
      :os="os"
      :run="setup"
      @show-log="emit('showLog')"
    />
    <div class="flex flex-wrap items-center gap-2">
      <!-- The removal stage runs over ssh, so a WSL or container host has none. -->
      <Button
        v-if="kind === 'ssh'"
        type="button"
        variant="outline"
        size="sm"
        data-testid="remove-server"
        class="h-7.5 rounded-8 border-(--d-border2) bg-(--d-card) px-3 text-12"
        :disabled="!connected || removing"
        :title="connected ? undefined : t('remote.removeServer.needsConnection', { name: hostName })"
        @click="askRemoval(false)"
      >
        <LoaderCircle
          v-if="removing"
          aria-hidden="true"
          class="d-spinning"
        />
        {{ t('remote.removeServer.open') }}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="forget-host"
        class="h-7.5 rounded-8 px-3 text-12 text-(--d-muted) hover:text-(--d-danger-text)"
        :disabled="removing"
        @click="forgetting = true"
      >
        <X aria-hidden="true" />
        {{ t('remote.forget.open') }}
      </Button>
    </div>
    <div aria-live="polite">
      <p
        v-if="removing"
        data-testid="remove-server-progress"
        class="text-12 text-(--d-muted)"
      >
        {{ t('remote.removeServer.running', { name: hostName }) }}
      </p>
      <p
        v-else-if="removed?.ok"
        role="status"
        data-testid="remove-server-result"
        class="text-12 text-(--d-success-text)"
      >
        {{ removedText }}
      </p>
    </div>
    <HostKeyDialog
      :unknown="removing && asked?.kind === 'hostKey' ? asked : undefined"
      :host-name="hostName"
      @answer="answerAsked($event, false)"
    />
    <SecretPrompt
      v-if="removing && asked?.kind === 'secret'"
      :key="asked.promptId"
      :prompt="asked"
      cancellable
      @answer="answerAsked"
      @cancel="answerAsked(null, false)"
    />
    <div
      v-if="removed && !removed.ok"
      class="flex flex-wrap items-center gap-2 rounded-8 bg-(--d-danger-fill)/12 px-2.5 py-2"
    >
      <p
        role="alert"
        data-testid="remove-server-result"
        class="text-12 text-(--d-danger-text)"
      >
        {{ removedText }}
      </p>
      <Button
        v-if="removed.code === 'daemonRunning' || removed.code === 'terminalHostRunning'"
        type="button"
        variant="outline"
        size="sm"
        data-testid="remove-server-retry"
        class="h-7 rounded-8 border-(--d-border2) bg-(--d-card) px-3 text-12"
        @click="retryRemoval"
      >
        {{ t('remote.removeServer.retry') }}
      </Button>
    </div>
    <p
      v-if="failed"
      role="alert"
      data-testid="host-action-failed"
      class="text-12 text-(--d-danger-text)"
    >
      {{ t(`remote.hostActions.failed.${failed}`, { name: hostName }) }}
    </p>
    <RemoveServerDialog
      :host-name="hostName"
      :info="removal"
      @choose="remove"
    />
    <ForgetHostDialog
      :open="forgetting"
      :host-name="hostName"
      :kind="kind"
      :offer-removal="connected && kind === 'ssh'"
      :containers="containers"
      @choose="chooseForget"
    />
  </div>
</template>
