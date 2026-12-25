<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, FileText, FolderPlus, LoaderCircle, Lock, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { FOLDER_REPAIR_STEPS, type ConnectFailure, type ConnectStep, type ConnectStepEvent, type DamoclesOverlayApi, type FolderRepairMode, type FolderRepairResult, type FolderRepairRun, type FolderRepairStep, type PasswordlessStepState } from '../../../preload/overlay-channels';
import { useHostOperations } from '../host-operations';
import { answerOf } from '../popup-answer';
import { connectStepLabel, connectSteps, endProcessesCommand, failureEvidence, failureText, folderRepairMode, pastEvidence } from '../connect-text';
import { isolated, withoutIsolates } from '@shared/bidi-isolate';
import { privateFolderCommands } from '../../../../shared/repair-commands';
import CommandBox from '../../components/CommandBox.vue';
import { PathText } from '../../components/path-text';
import HostKeyDialog from './HostKeyDialog.vue';
import SecretPrompt from './SecretPrompt.vue';
import TimelineStepRow from './TimelineStepRow.vue';
import RepairSecretList from '../../components/RepairSecretList.vue';
import RepairWorktreeList from '../../components/RepairWorktreeList.vue';
import type { ExposedSecret } from '../../../../shared/exposed-secrets';
import { repairSecretItems, secretsAndConfigs, type RepairSecretItem } from '../../repair-items';
import { folderFix, folderReason } from '../../repair-reason';

type RowState = 'pending' | 'active' | 'done' | 'failed';
// stageFailed's codes of a repair, each with a text; any other reads as protocol
const STAGE_CODES = ['exit', 'killed', 'protocol', 'runKey', 'userName'] as const;

// S13: Make private's run in the Connect dialog. Main owns the run: it starts once mounted (and again on Try again), and its
// steps, prompt and result come from the host's operations, so a view mounted mid-run shows the same run. folder: the refused
// ~/.damocles; transport: how the host is reached, whose steps its connect shows; os: the host's, whose command a failure names.
const props = defineProps<{ api: DamoclesOverlayApi; hostId: string; hostName: string; transport: ConnectStepEvent['transport']; os: 'win32' | 'darwin' | 'linux' | undefined; mode: FolderRepairMode; folder: string }>();
// running: whether the header's Cancel has a run to end, and once it ended its result; repair: the repair the folder needs now, for
// its confirmation, with the refusal
const emit = defineEmits<{ running: [running: boolean, result: FolderRepairResult | undefined]; repair: [mode: FolderRepairMode, failure: ConnectFailure]; showLog: []; openFolder: []; answer: [attemptId: string, promptId: string, answer: string | null, remember: boolean] }>();
const { t, locale } = useI18n();

const operations = useHostOperations(props.api, () => props.hostId);
// a start whose run main has not shown yet: an ended run of an earlier start shows nothing meanwhile
const starting = ref(false);
const failedCall = ref(false);
const startedSteps = (): FolderRepairRun['steps'] => Object.fromEntries(FOLDER_REPAIR_STEPS[props.mode].map((step, index) => [step, index === 0 ? 'running' : 'pending']));
const run = computed((): FolderRepairRun => {
  const shown = operations.value?.repair;
  if (shown && shown.mode === props.mode && !(starting.value && (shown.result || shown.failed))) return shown;
  return { mode: props.mode, folder: props.folder, steps: startedSteps() };
});
watch(() => operations.value?.repair, (shown) => {
  if (shown && !shown.result && !shown.failed) starting.value = false;
});

async function start(again: boolean): Promise<void> {
  starting.value = true;
  failedCall.value = false;
  try {
    // main answers when its run ends, which its snapshots show; a run already going is joined
    await answerOf(props.api.makePrivate(props.hostId, props.mode, again));
  } catch {
    failedCall.value = true;
  } finally {
    starting.value = false;
  }
}
onMounted(() => void start(false));

// the question the run's ssh waits on: a secret in the active step's row, or a host key
const secret = computed(() => (run.value.prompt?.kind === 'secret' ? run.value.prompt : undefined));
const hostKey = computed(() => (run.value.prompt?.kind === 'hostKey' ? run.value.prompt : undefined));

const write = computed(() => props.mode === 'write');
const shownFolder = computed(() => run.value.folder);
// a path as PathText sets it; every sentence the page shows marks its paths so
const markedPath = (value: string | number | undefined): string => isolated(String(value ?? shownFolder.value));
const result = computed(() => run.value.result);
const running = computed(() => !failedCall.value && run.value.result === undefined && run.value.failed !== true);
watch(running, (now) => emit('running', now, result.value), { immediate: true });

const stepState = (state: PasswordlessStepState | undefined): RowState => (state === 'running' ? 'active' : state ?? 'pending');
const failedStep = computed((): FolderRepairStep | undefined => FOLDER_REPAIR_STEPS[props.mode].find((step) => run.value.steps[step] === 'failed') ?? (failedCall.value || run.value.failed ? FOLDER_REPAIR_STEPS[props.mode][0] : undefined));
// the stage found the folder private already, so of the steps only the connect ran
const already = computed(() => result.value?.ok === true && result.value.already === true);
// the steps after a failure are not shown
const rows = computed(() => {
  const steps = already.value ? ['connect' as const] : FOLDER_REPAIR_STEPS[props.mode];
  const end = failedStep.value === undefined ? steps.length : steps.indexOf(failedStep.value) + 1;
  return steps.slice(0, end).map((step) => ({ step, state: step === failedStep.value ? 'failed' as const : stepState(run.value.steps[step]) }));
});
// write's connect installs a fresh server, read's keeps the installed one
const stepLabel = (step: FolderRepairStep): string => t(`remote.repair.step.${write.value && step === 'connect' && !already.value ? 'connectFresh' : step}`, { name: props.hostName, folder: markedPath(shownFolder.value) });
const done = computed(() => result.value?.ok === true);
const doneCount = computed(() => rows.value.filter((row) => row.state === 'done').length);
// a failure at the first step still shows its color
const progress = computed(() => Math.max(done.value ? 1 : doneCount.value / FOLDER_REPAIR_STEPS[props.mode].length, failedStep.value ? 0.04 : 0));
const active = computed(() => rows.value.find((row) => row.state === 'active')?.step);
const valueText = computed(() => {
  if (done.value) return t('remote.repair.repaired');
  if (failedStep.value) return withoutIsolates(t('remote.timeline.failedAt', { step: stepLabel(failedStep.value) }));
  return withoutIsolates(stepLabel(active.value ?? FOLDER_REPAIR_STEPS[props.mode][0]!));
});
// said politely, from a region that outlives every state: the step, then how the run ended; a failure's own text is an alert
const said = computed(() => {
  if (running.value) return active.value ? t(`remote.repair.said.${active.value}`, { name: props.hostName, folder: shownFolder.value }) : '';
  return withoutIsolates([done.value ? doneText.value : '', oldHeldOpen.value ?? ''].filter((text) => text !== '').join(' '));
});

// The connect the run started, as the compact list of its steps; the container the stage ran in runs, so it builds none. A run
// that ended before its connect started has none.
const connectRows = computed((): Array<{ name: ConnectStep; state: RowState }> => {
  const connect = run.value.connect;
  const state = run.value.steps.connect;
  if (state === undefined || state === 'pending' || (state === 'failed' && connect === undefined)) return [];
  const steps = connectSteps(props.transport).filter((name) => name !== 'building' && (name !== 'installing' || connect?.visited.includes('installing')));
  if (state === 'done') return steps.map((name) => ({ name, state: 'done' }));
  const current = connect?.step === 'connected' || connect?.step === 'failed' ? connect.visited.at(-1) : connect?.step;
  return steps.map((name) => {
    if (connect?.visited.includes(name) && name !== current) return { name, state: 'done' };
    if (name === current) return { name, state: connect?.step === 'failed' ? 'failed' : 'active' };
    return { name, state: 'pending' };
  });
});

const hostList = (hosts: readonly string[]): string => new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(hosts);
const spaced = (value: string | number | undefined): string[] => String(value ?? '').split(' ').filter((part) => part !== '');

// The run's failure, worded: the stage's own codes, ssh's or the connect's failure, or a call that failed.
const failure = computed((): { readonly code: string; readonly text: string; readonly evidence?: string; readonly commands?: readonly string[] } | undefined => {
  if (failedCall.value || run.value.failed) return { code: 'call', text: t('remote.repair.failure.call', { name: props.hostName }) };
  const current = result.value;
  if (!current || current.ok) return undefined;
  const named = { name: props.hostName, folder: markedPath(shownFolder.value) };
  // Another account may still change the unmoved folder's permissions (Windows): no text says it is private, and each of the
  // stage's own failures says so.
  const held = current.heldOpen === true && current.quarantine === undefined && current.code !== 'cancelled' && current.code !== 'connectFailed';
  const worded = failureWorded(current, named, held);
  return held && worded !== undefined ? { ...worded, text: `${worded.text} ${t('remote.repair.failure.heldOpen', named)}` } : worded;
});

function failureWorded(
  current: Extract<FolderRepairResult, { readonly ok: false }>,
  named: { readonly name: string; readonly folder: string },
  held: boolean,
): { readonly code: string; readonly text: string; readonly evidence?: string; readonly commands?: readonly string[] } | undefined {
  const params = current.params;
  switch (current.code) {
    case 'needsFullRepair': {
      const cause = failureEvidence({ code: 'folderNotPrivate', params: { ...params, entry: markedPath(params['entry']) } }, t);
      return { code: current.code, text: t('remote.repair.failure.needsFullRepair', named), ...(cause !== undefined ? { evidence: cause } : {}) };
    }
    case 'notMadePrivate': {
      const reason = folderReason(params, t);
      const fix = folderFix(params, t);
      if (write.value) return { code: current.code, text: [t('remote.repair.failure.notMadePrivateWrite', { ...named, folder: markedPath(params['folder']), reason }), fix].filter(Boolean).join(' ') };
      const commands = privateFolderCommands(shownFolder.value, props.os ?? 'linux', params['cause']);
      // Windows has no command: only the repair's own pass closes the folder there
      const next = fix ?? (commands.length > 0 ? t('remote.repair.failure.runThis', named) : t('local.private.tryAgainCloses'));
      return { code: current.code, text: `${t('remote.repair.failure.notMadePrivate', { ...named, reason })} ${next}`, commands };
    }
    case 'notDeleted':
      return { code: current.code, text: t('remote.repair.failure.notDeleted', named) };
    case 'stageFailed': {
      const code = STAGE_CODES.find((known) => known === params['code']) ?? 'protocol';
      return { code: current.code, text: t(`remote.repair.failure.stageFailed.${code}`, { ...named, exitCode: String(params['exitCode'] ?? '') }) };
    }
    case 'stillRunning': {
      const pids = spaced(params['pids']);
      return { code: current.code, text: t('remote.repair.failure.stillRunning', pids.length, { named: { ...named, pids: pids.join(', ') } }), commands: [endProcessesCommand(params['os'], pids, true)] };
    }
    case 'otherMachines': {
      // ? is a live record that names no host
      const hosts = spaced(params['hosts']).map((host) => (host === '?' ? t('remote.repair.failure.anotherMachine') : host));
      return { code: current.code, text: t(held ? 'remote.repair.failure.otherMachinesHeld' : 'remote.repair.failure.otherMachines', hosts.length, { named: { ...named, hosts: hostList(hosts) } }) };
    }
    case 'daemonRunning':
    case 'installInProgress':
      return { code: current.code, text: t(`remote.repair.failure.${current.code}`, named) };
    case 'quarantineFailed':
      return { code: current.code, text: t(held ? 'remote.repair.failure.quarantineFailedHeld' : 'remote.repair.failure.quarantineFailed', { ...named, folder: markedPath(params['folder']), quarantine: markedPath(params['quarantine'] ?? ''), reason: folderReason(params, t) }) };
    case 'deleteFailed':
      return { code: current.code, text: t('remote.repair.failure.deleteFailed', { ...named, quarantine: markedPath(params['quarantine'] ?? ''), installFolder: markedPath(params['installFolder'] ?? '') }) };
    case 'connectFailed':
      return { code: current.code, text: current.failure ? failureText(current.failure, props.hostName, t, locale.value) : t('remote.repair.failure.call', named) };
    case 'cancelled':
      return { code: current.code, text: t('remote.repair.failure.cancelled') };
  }
  return undefined;
}

// What the folder needs in place of Try again: the write repair once another account could change it, or the repair of the refusal
// the connect met.
const refused = computed((): { readonly mode: FolderRepairMode; readonly failure: ConnectFailure } | undefined => {
  const current = result.value;
  if (!current || current.ok) return undefined;
  const refusal: ConnectFailure | undefined = current.code === 'needsFullRepair' ? { code: 'folderNotPrivate', params: current.params } : current.code === 'connectFailed' ? current.failure : undefined;
  const mode = folderRepairMode(refusal);
  return refusal && mode && { mode, failure: refusal };
});

const listed = (secrets: readonly ExposedSecret[] | undefined, moved: boolean): Record<'secrets' | 'configs', RepairSecretItem[]> => {
  const parts = secretsAndConfigs(secrets ?? []);
  const itemsOf = (part: readonly ExposedSecret[]): RepairSecretItem[] => repairSecretItems(part, moved ? 'revokeNext' : 'next', moved ? '.damocles' : '~/.damocles', props.hostName, t);
  return { secrets: itemsOf(parts.secrets), configs: itemsOf(parts.configs) };
};
// what this run and those before it deleted, could not delete, or found readable and left
const exposed = computed(() => listed(result.value?.exposed, false));
const keptItems = computed(() => repairSecretItems(result.value?.kept ?? [], 'next', '~/.damocles', props.hostName, t, t('remote.repair.keptSshKey', { name: props.hostName })));
// the old folder, once moved, with what is left in it and why it moved; on a failure after the move too
const moved = computed(() => (result.value?.quarantine !== undefined ? result.value : undefined));
const left = computed(() => listed(moved.value?.left, true));
const oldHeldOpen = computed(() => (moved.value?.heldOpen ? t('remote.repair.oldHeldOpen', { name: props.hostName }) : undefined));
const doneText = computed(() => {
  const named = { folder: markedPath(shownFolder.value), name: props.hostName };
  if (already.value) return t('remote.repair.doneAlready', named);
  if (write.value) return t(oldHeldOpen.value ? 'remote.repair.doneFreshHeld' : 'remote.repair.doneFresh', named);
  const nothing = exposed.value.secrets.length === 0 && exposed.value.configs.length === 0 && keptItems.value.length === 0;
  return t(nothing ? 'remote.repair.doneNothing' : 'remote.repair.done', named);
});
const evidence = computed(() => (moved.value?.evidence ? pastEvidence({ ...moved.value.evidence, entry: markedPath(moved.value.evidence.entry) }, t) : undefined));
// deleteFailed's text names the old folder itself
const quarantineBox = computed(() => (moved.value && !(moved.value.ok === false && moved.value.code === 'deleteFailed') ? moved.value.quarantine : undefined));
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6 pt-3 pb-4">
      <div
        role="progressbar"
        data-testid="repair-progress"
        :aria-label="t('remote.repair.label', { name: hostName })"
        aria-valuemin="0"
        :aria-valuemax="FOLDER_REPAIR_STEPS[mode].length"
        :aria-valuenow="done ? FOLDER_REPAIR_STEPS[mode].length : doneCount"
        :aria-valuetext="valueText"
        class="h-1 max-w-xl overflow-hidden rounded-full bg-(--d-border)"
      >
        <span
          class="timeline-bar block h-full rounded-full"
          :class="failedStep ? 'bg-(--d-danger-fill)' : 'bg-(--d-accent-fill)'"
          :style="{ transform: `scaleX(${progress})` }"
        />
      </div>
      <ol
        :aria-label="t('remote.timeline.steps')"
        class="flex max-w-xl flex-col"
      >
        <TimelineStepRow
          v-for="(row, index) in rows"
          :key="row.step"
          :data-repair-step="row.step"
          :step="row.step"
          :state="row.state"
          :index="index"
          :last="index === rows.length - 1"
        >
          <template #label>
            <span data-step-label><PathText :text="stepLabel(row.step)" /></span>
          </template>
          <template v-if="row.step === 'quarantine'">
            <i18n-t
              v-if="run.quarantine"
              keypath="remote.repair.sub.to"
              scope="global"
              tag="span"
              data-repair-sub
              class="text-12 text-(--d-muted) wrap-anywhere"
            >
              <template #quarantine>
                <span
                  dir="ltr"
                  class="font-mono text-11.5"
                >{{ run.quarantine }}</span>
              </template>
            </i18n-t>
            <i18n-t
              v-if="run.installFolder && run.versionsDeleted && row.state === 'done'"
              keypath="remote.repair.sub.versionsDeleted"
              scope="global"
              tag="span"
              data-repair-sub
              class="text-12 text-(--d-muted) wrap-anywhere"
            >
              <template #installFolder>
                <span
                  dir="ltr"
                  class="font-mono text-11.5"
                >{{ run.installFolder }}</span>
              </template>
            </i18n-t>
          </template>
          <SecretPrompt
            v-if="row.state === 'active' && secret"
            :key="secret.promptId"
            class="timeline-grow mt-2"
            :prompt="secret"
            @answer="(answer, remember) => emit('answer', secret!.attemptId, secret!.promptId, answer, remember)"
          />
          <ol
            v-if="row.step === 'connect' && connectRows.length > 0"
            data-repair-connect
            :aria-label="t('remote.timeline.label', { name: hostName })"
            class="mt-2 flex flex-col gap-1"
          >
            <li
              v-for="sub in connectRows"
              :key="sub.name"
              :data-state="sub.state"
              class="flex items-center gap-2 text-12"
              :class="sub.state === 'pending' ? 'text-(--d-faint-text)' : sub.state === 'failed' ? 'text-(--d-danger-text)' : 'text-(--d-text)'"
            >
              <span
                aria-hidden="true"
                class="grid size-3.5 shrink-0 place-items-center"
              >
                <Check
                  v-if="sub.state === 'done'"
                  class="size-3 text-(--d-success-text)"
                />
                <LoaderCircle
                  v-else-if="sub.state === 'active'"
                  class="size-3 d-spinning text-(--d-accent-text)"
                />
                <X
                  v-else-if="sub.state === 'failed'"
                  class="size-3"
                />
                <span
                  v-else
                  class="size-1.5 rounded-full bg-(--d-border2)"
                />
              </span>
              <span>{{ connectStepLabel(sub.name, transport, hostName, t) }}<span
                v-if="sub.state === 'failed'"
                class="sr-only"
              >{{ `, ${t('remote.repair.stepFailed')}` }}</span></span>
            </li>
          </ol>
          <div
            v-if="row.state === 'failed' && failure"
            class="timeline-grow mt-1.5 flex flex-col gap-2.5"
          >
            <!-- The commands stay out of the alert, which would read itself out again when Copy changes to Copied. -->
            <div
              data-testid="repair-failure"
              :data-code="failure.code"
              class="flex flex-col gap-2 rounded-8 bg-(--d-danger-fill)/12 px-2.5 py-2 text-12 text-(--d-danger-text) wrap-anywhere"
            >
              <div
                role="alert"
                class="flex flex-col gap-2"
              >
                <p><PathText :text="failure.text" /></p>
                <p
                  v-if="failure.evidence"
                  data-testid="failure-evidence"
                >
                  <PathText :text="failure.evidence" />
                </p>
              </div>
              <CommandBox
                v-for="command in failure.commands"
                :key="command"
                :command="command"
              />
            </div>
            <span
              data-failure-actions
              class="flex flex-wrap items-center gap-1.5"
            >
              <Button
                v-if="refused"
                type="button"
                size="sm"
                class="h-6 rounded-7 px-2 text-11 font-semibold"
                @click="emit('repair', refused.mode, refused.failure)"
              >
                {{ refused.mode === 'read' ? t('remote.repair.makePrivate') : t('remote.repair.startFresh') }}
              </Button>
              <Button
                v-else
                type="button"
                size="sm"
                class="h-6 rounded-7 px-2 text-11 font-semibold"
                @click="start(true)"
              >
                {{ t('remote.repair.tryAgain') }}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="h-6 rounded-7 border-(--d-border2) bg-(--d-card) px-2 text-11"
                @click="emit('showLog')"
              >
                {{ t('remote.card.showLog') }}
              </Button>
            </span>
          </div>
        </TimelineStepRow>
      </ol>
      <p
        aria-live="polite"
        data-testid="repair-said"
        class="sr-only"
      >
        {{ said }}
      </p>
      <!-- The result: every list here has buttons or a scroll box of its own, so none is in a live region. -->
      <div
        v-if="result"
        class="flex max-w-xl flex-col gap-3"
      >
        <p
          v-if="done"
          data-testid="repair-done"
          class="flex items-start gap-2 rounded-8 bg-(--d-success-fill)/12 px-2.5 py-2 text-12 text-(--d-success-text) wrap-anywhere"
        >
          <Lock
            aria-hidden="true"
            class="mt-0.5 size-3.5 shrink-0"
          />
          <span><PathText :text="doneText" /></span>
        </p>
        <RepairSecretList
          v-if="keptItems.length > 0"
          data-testid="repair-kept"
          :heading-id="`repair-kept-${hostId}`"
          :heading="t('local.private.keptHeading')"
          :items="keptItems"
        />
        <RepairSecretList
          v-if="exposed.secrets.length > 0"
          data-testid="repair-deleted"
          :heading-id="`repair-deleted-${hostId}`"
          :heading="t('remote.repair.deleted')"
          :items="exposed.secrets"
        />
        <RepairSecretList
          v-if="exposed.configs.length > 0"
          data-testid="repair-configs"
          :heading-id="`repair-configs-${hostId}`"
          :heading="t('remote.repair.configRead')"
          :items="exposed.configs"
        />
        <template v-if="moved">
          <section
            v-if="quarantineBox"
            class="flex flex-col gap-1.5"
          >
            <p
              data-testid="repair-quarantine-heading"
              class="text-12"
            >
              {{ t(oldHeldOpen ? 'remote.repair.quarantineHeld' : 'remote.repair.quarantine') }}
            </p>
            <div data-testid="repair-quarantine">
              <CommandBox
                :command="quarantineBox"
                kind="path"
              />
            </div>
          </section>
          <p
            v-if="oldHeldOpen"
            data-testid="repair-held-open"
            class="text-12 text-(--d-warning-text) wrap-anywhere"
          >
            {{ oldHeldOpen }}
          </p>
          <p
            v-if="evidence"
            data-testid="repair-evidence"
            class="text-12 text-(--d-muted) wrap-anywhere"
          >
            <PathText :text="evidence" />
          </p>
          <RepairSecretList
            v-if="left.secrets.length > 0"
            data-testid="repair-revoke"
            :heading-id="`repair-revoke-${hostId}`"
            :heading="t('remote.repair.revoke')"
            :items="left.secrets"
          />
          <RepairSecretList
            v-if="left.configs.length > 0"
            data-testid="repair-moved-configs"
            :heading-id="`repair-moved-configs-${hostId}`"
            :heading="t('remote.repair.configMoved')"
            :items="left.configs"
          />
          <RepairWorktreeList
            v-if="moved.worktrees || moved.moreWorktrees"
            :heading-id="`repair-worktrees-${hostId}`"
            :host-name="hostName"
            :worktrees="moved.worktrees ?? []"
            :more="moved.moreWorktrees ?? 0"
          />
        </template>
      </div>
    </div>
    <div
      v-if="done"
      class="flex flex-wrap items-center gap-2 border-t border-(--d-border) px-4.5 py-3"
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        class="h-7.5 rounded-8 border-(--d-border2) bg-(--d-card) px-3 text-12"
        @click="emit('showLog')"
      >
        <FileText aria-hidden="true" />
        {{ t('remote.card.showLog') }}
      </Button>
      <Button
        type="button"
        size="sm"
        data-view-focus
        class="ms-auto h-7.5 rounded-8 px-3 text-12 font-semibold"
        :aria-label="t('remote.card.openFolder', { name: hostName })"
        @click="emit('openFolder')"
      >
        <FolderPlus aria-hidden="true" />
        {{ write ? t('remote.card.openFolder', { name: hostName }) : t('remote.card.openFolderShort') }}
      </Button>
    </div>
    <HostKeyDialog
      :unknown="running ? hostKey : undefined"
      :host-name="hostName"
      @answer="hostKey && emit('answer', hostKey.attemptId, hostKey.promptId, $event, false)"
    />
  </div>
</template>
