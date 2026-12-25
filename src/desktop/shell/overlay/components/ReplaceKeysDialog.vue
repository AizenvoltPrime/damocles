<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, CircleX, FileText, Info, KeyRound, LoaderCircle, TriangleAlert } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { isolated } from '@shared/bidi-isolate';
import CommandBox from '../../components/CommandBox.vue';
import { PathText } from '../../components/path-text';
import { visibleText } from '@shared/visible-text';
import { KEY_REPLACEMENT_STEPS, type DamoclesOverlayApi, type KeyReplacementBatch, type KeyReplacementRow, type KeyReplacementStep, type OverlayAnswer, type OverlayRequest } from '../../../preload/overlay-channels';
import { failureText, markedPaths, passwordlessCauseText, passwordlessFailureKey } from '../connect-text';
import { answerOf } from '../popup-answer';
import HostKeyDialog from './HostKeyDialog.vue';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';
import SecretPrompt from './SecretPrompt.vue';

// Replace the keys on {count} hosts (D14): main runs the hosts one at a time and pushes the whole batch after each change;
// this dialog shows each host's row, the running row's steps and the question its ssh asks, and the summary at the end.
const props = defineProps<{ api: DamoclesOverlayApi; request: Extract<OverlayRequest, { kind: 'replaceKeys' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t, locale } = useI18n();

const batch = shallowRef<KeyReplacementBatch>(props.request.batch);
let stop: (() => void) | undefined;
onMounted(() => {
  stop = props.api.onReplaceKeysState((next) => {
    if (next.batchId === batch.value.batchId && next.revision > batch.value.revision) batch.value = next;
  });
});
onBeforeUnmount(() => stop?.());

const rows = computed(() => batch.value.rows);
const count = computed(() => rows.value.length);
const phase = computed(() => batch.value.phase);
const countOf = (state: KeyReplacementRow['state']): number => rows.value.filter((row) => row.state === state).length;
const hasEnded = (row: KeyReplacementRow): boolean => row.state === 'replaced' || row.state === 'pending' || row.state === 'failed';
const finished = computed(() => rows.value.filter(hasEnded).length);
const running = computed(() => rows.value.find((row) => row.state === 'running'));
const nameOf = (hostId: string | undefined): string => rows.value.find((row) => row.hostId === hostId)?.name ?? '';
// the row whose Try again main has not answered, which it does once the row's run ended
const retrying = ref<string | undefined>();
// a retry runs one row while the batch has ended
const busy = computed(() => phase.value === 'running' || running.value !== undefined || retrying.value !== undefined);

const buttons = computed((): DialogButton[] => {
  if (phase.value === 'ready') return [{ label: t('remote.replaceKeys.cancel'), variant: 'outline', testId: 'replace-keys-cancel' }, { label: t('remote.replaceKeys.start'), variant: 'fill', testId: 'replace-keys-start' }];
  if (phase.value === 'running') {
    const stopping = batch.value.stopping === true;
    return [{ label: stopping ? t('remote.replaceKeys.stopping', { name: running.value?.name ?? '' }) : t('remote.replaceKeys.stop'), variant: 'outline', testId: 'replace-keys-stop', ariaDisabled: stopping }];
  }
  return [{ label: t('remote.replaceKeys.close'), variant: 'fill', testId: 'replace-keys-close', ariaDisabled: busy.value }];
});

// Escape and the scrim choose index 0: Cancel before Start, Cancel after this host while it runs, Close at the end. Escape while a
// row tried again connects is that row's Cancel.
function choose(index: number): void {
  if (phase.value === 'ready') {
    if (index === 1) void answerOf(props.api.startReplaceKeys(batch.value.batchId)).catch(() => undefined);
    else emit('answer', { kind: 'dismissed' });
    return;
  }
  if (phase.value === 'running') {
    if (batch.value.stopping !== true) void answerOf(props.api.stopReplaceKeys(batch.value.batchId)).catch(() => undefined);
    return;
  }
  if (busy.value) cancelConnect(running.value?.attemptId);
  else emit('answer', { kind: 'dismissed' });
}

async function retry(hostId: string): Promise<void> {
  if (busy.value) return;
  retrying.value = hostId;
  try {
    await answerOf(props.api.retryReplaceKey(batch.value.batchId, hostId));
  } catch {
    // main refused it; the row shows what main holds
  } finally {
    retrying.value = undefined;
  }
}

// The log opens as editor tabs behind this dialog, so an ended batch makes way for them.
async function showLog(hostId: string): Promise<void> {
  try {
    await answerOf(props.api.showHostLog(hostId));
  } catch {
    return;
  }
  if (phase.value === 'ended' && !busy.value) emit('answer', { kind: 'dismissed' });
}

function answerPrompt(row: KeyReplacementRow, answer: string, remember: boolean): void {
  if (!row.prompt) return;
  void answerOf(props.api.answerConnect(row.prompt.attemptId, row.prompt.promptId, answer, remember)).catch(() => undefined);
}

// Cancel in a row or its prompt ends that host's attempt; main then shows the row as Later, not connected.
function cancelConnect(attemptId: string | undefined): void {
  if (attemptId === undefined) return;
  void answerOf(props.api.cancelConnect(attemptId)).catch(() => undefined);
}

function stepLabel(row: KeyReplacementRow, step: KeyReplacementStep): string {
  const windows = row.os === 'win32';
  switch (step) {
    case 'connect':
      return t('remote.replaceKeys.step.connect', { name: row.name });
    case 'install':
      return t(windows ? 'remote.replaceKeys.step.installWindows' : 'remote.replaceKeys.step.install', { name: row.name });
    case 'remove':
      return t(windows ? 'remote.passwordless.step.removeOldWindows' : 'remote.passwordless.step.removeOld', { name: row.name });
    default:
      return t(`remote.passwordless.step.${step}`);
  }
}
function stepState(row: KeyReplacementRow, step: KeyReplacementStep): 'done' | 'running' | 'pending' {
  const at = KEY_REPLACEMENT_STEPS.indexOf(row.step ?? 'connect');
  const index = KEY_REPLACEMENT_STEPS.indexOf(step);
  return index < at ? 'done' : index === at ? 'running' : 'pending';
}
function stateWord(row: KeyReplacementRow): string {
  if (row.state === 'running') return t(`remote.replaceKeys.word.${row.step ?? 'connect'}`);
  if (row.state === 'waiting' && phase.value === 'ended' && batch.value.stoppedAfter !== undefined) return t('remote.replaceKeys.state.notStarted');
  return t(`remote.replaceKeys.state.${row.state}`);
}

const PENDING_REASONS: ReadonlySet<string> = new Set(['timedOut', 'refused', 'unresolved', 'unreachable']);
function pendingText(row: KeyReplacementRow): string {
  if (row.reason === 'hostKeyRefused') return t('remote.replaceKeys.pendingHostKey', { name: row.name });
  if (row.reason === 'cancelled') return t('remote.replaceKeys.pendingCancelled', { name: row.name });
  const reason = row.reason !== undefined && PENDING_REASONS.has(row.reason) ? t(`remote.replaceKeys.reason.${row.reason}`) : t('remote.replaceKeys.reason.unreachable');
  return t('remote.replaceKeys.pending', { name: row.name, reason });
}
// the user turned down the question its ssh asked
const declined = (row: KeyReplacementRow): boolean => row.state === 'pending' && (row.reason === 'cancelled' || row.reason === 'hostKeyRefused');

// a path the host sent, as PathText sets it
const markedPath = (path: string | undefined): string => isolated(visibleText(path ?? ''));

// D23's text of an old line that stayed, and the command that fixes it.
function oldKeyText(row: KeyReplacementRow, code: string, params: Readonly<Record<string, string>>): { readonly text: string; readonly command?: string } {
  const command = params['command'];
  const manual = code === 'ownership' && command === undefined;
  return {
    text: t(`remote.oldKey.failure.${code}${manual ? 'Manual' : ''}`, { name: row.name, file: markedPath(params['file']), other: markedPath(params['other']), reason: params['reason'] ?? t('remote.oldKey.noReason') }),
    ...(command !== undefined ? { command } : {}),
  };
}

// A failed row's lines, as the card and S15 word them, each with the command that fixes it: the cause, then for a failed
// setup how the removal of the old lines after it ended.
function failureOf(row: KeyReplacementRow): ReadonlyArray<{ readonly text: string; readonly command?: string }> {
  const failure = row.failure;
  if (!failure || failure.kind === 'threw') return [{ text: t('remote.replaceKeys.threw', { name: row.name }) }];
  if (failure.kind === 'connect') return [{ text: failureText(markedPaths(failure.failure), row.name, t, locale.value) }];
  if (failure.kind === 'oldKey') return [oldKeyText(row, failure.code, failure.params)];
  const command = failure.params['command'];
  const cause = { text: t(passwordlessFailureKey(failure), { name: row.name, path: markedPath(failure.params['path']), hop: isolated(failure.params['hop'] ?? ''), cause: passwordlessCauseText(failure, row.name, t), reason: failure.params['reason'] ?? '' }), ...(command !== undefined ? { command } : {}) };
  const oldKey = failure.oldKey;
  if (oldKey === undefined) return [cause];
  if (!oldKey.ok) return [cause, oldKeyText(row, oldKey.code, oldKey.params)];
  return oldKey.file === undefined ? [cause] : [cause, { text: t('remote.passwordless.removedShared', { file: markedPath(oldKey.file) }) }];
}
// the old lines went although the setup failed: the host is no longer marked, and its card offers the setup instead
const retryable = (row: KeyReplacementRow): boolean => !(row.failure?.kind === 'setup' && row.failure.oldKey?.ok === true);

// The summary at the end: success when every host was replaced, warning otherwise; a stopped batch says where it stopped. A line
// for each other outcome follows.
const summary = computed(() => {
  if (phase.value !== 'ended') return undefined;
  const replaced = countOf('replaced');
  const notConnected = rows.value.filter(declined).length;
  const pending = countOf('pending') - notConnected;
  const failed = rows.value.filter((row) => row.state === 'failed' && retryable(row)).length;
  const noNewKey = countOf('failed') - failed;
  const all = replaced === count.value;
  // every host the stop left out may be forgotten since
  const stoppedAfter = countOf('waiting') > 0 ? batch.value.stoppedAfter : undefined;
  const lead = stoppedAfter !== undefined
    ? t('remote.replaceKeys.summaryCancelled', { name: nameOf(stoppedAfter), replaced, count: count.value })
    : all
      ? t('remote.replaceKeys.summaryAll', count.value, { named: { count: count.value, name: rows.value[0]?.name ?? '' } })
      : t('remote.replaceKeys.summary', { replaced, count: count.value });
  const more = [
    ...(pending > 0 ? [t('remote.replaceKeys.summaryPending', pending, { named: { count: pending } })] : []),
    ...(notConnected > 0 ? [t('remote.replaceKeys.summaryNotConnected', notConnected, { named: { count: notConnected } })] : []),
    ...(failed > 0 ? [t('remote.replaceKeys.summaryFailed', failed, { named: { count: failed } })] : []),
    ...(noNewKey > 0 ? [t('remote.replaceKeys.summaryNoNewKey', noNewKey, { named: { count: noNewKey } })] : []),
  ];
  return { all, lead, more };
});

// One polite line per host as it ends, then one for the summary; a host tried again takes its line back until it ends anew.
const lastEnded = ref<string | undefined>();
const hostSaid = computed(() => {
  const row = rows.value.find((shown) => shown.hostId === lastEnded.value);
  return row && hasEnded(row) ? t(`remote.replaceKeys.said.${declined(row) ? 'notConnected' : row.state}`, { name: row.name }) : '';
});
const summarySaid = ref('');
let seen = new Map(props.request.batch.rows.map((row) => [row.hostId, row.state]));
watch(rows, (now) => {
  for (const row of now) if (seen.get(row.hostId) !== row.state && hasEnded(row)) lastEnded.value = row.hostId;
  seen = new Map(now.map((row) => [row.hostId, row.state]));
});
watch([summary, busy], ([shown, working]) => {
  summarySaid.value = shown && !working ? [shown.lead, ...shown.more].join(' ') : '';
});

// Start, a prompt's Continue and a retry hand focus on: to Cancel after this host while the batch runs, to Close once it ended.
const buttonOf = (testId: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="replace-keys"] [data-testid="${testId}"]`);
const focusLost = (): boolean => {
  const active = document.activeElement;
  // reka's focus trap puts a removed element's focus on the panel itself
  return active === null || active === document.body || !active.isConnected || active.matches('[data-testid="replace-keys"]') || active.closest('[data-testid="replace-keys"]') === null;
};
watch(phase, async (now) => {
  await nextTick();
  if (now === 'ended') buttonOf('replace-keys-close')?.focus();
  else if (now === 'running' && focusLost()) buttonOf('replace-keys-stop')?.focus();
});
watch(() => running.value?.prompt?.promptId, async (now, before) => {
  if (before === undefined || now !== undefined) return;
  await nextTick();
  if (focusLost()) (buttonOf('replace-keys-stop') ?? buttonOf('replace-keys-close'))?.focus();
});
// a retry's Try again goes as its row runs, its Cancel as its connect ends
watch([() => running.value?.hostId, () => running.value?.attemptId], async () => {
  if (phase.value !== 'ended') return;
  await nextTick();
  if (focusLost()) buttonOf('replace-keys-close')?.focus();
});
</script>

<template>
  <OverlayDialog
    severity="warning"
    :icon="KeyRound"
    :title="t('remote.replaceKeys.title', count, { named: { count } })"
    :message="t('remote.replaceKeys.description')"
    :buttons="buttons"
    :initial-focus="phase === 'ready' ? 1 : 0"
    :cancel-index="0"
    :scrim-inert="busy"
    role="dialog"
    title-only
    widest
    test-id="replace-keys"
    @choose="choose"
  >
    <template #scroll>
      <div
        v-if="summary"
        data-testid="replace-keys-summary"
        class="flex items-start gap-2 rounded-8 px-2.5 py-2 text-12"
        :class="summary.all ? 'bg-(--d-success-fill)/12 text-(--d-success-text)' : 'bg-(--d-warning-fill)/12 text-(--d-warning-text)'"
      >
        <Check
          v-if="summary.all"
          aria-hidden="true"
          class="mt-0.5 size-3.5 shrink-0"
        />
        <TriangleAlert
          v-else
          aria-hidden="true"
          class="mt-0.5 size-3.5 shrink-0"
        />
        <div class="flex min-w-0 flex-col gap-1">
          <p class="font-semibold">
            {{ summary.lead }}
          </p>
          <p
            v-for="line in summary.more"
            :key="line"
            class="text-(--d-text)"
          >
            {{ line }}
          </p>
        </div>
      </div>
      <ol
        :aria-label="t('remote.replaceKeys.hosts')"
        data-testid="replace-keys-hosts"
        class="flex flex-col rounded-10 border border-(--d-border)"
      >
        <li
          v-for="row in rows"
          :key="row.hostId"
          data-testid="replace-keys-host"
          :data-host="row.hostId"
          :data-state="row.state"
          class="flex flex-col gap-2 px-3 py-2.5 not-first:border-t not-first:border-(--d-border)"
          :class="row.state === 'running' ? 'bg-(--d-accent-fill)/6' : ''"
        >
          <div class="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden="true"
              class="grid size-5 shrink-0 place-items-center"
            >
              <LoaderCircle
                v-if="row.state === 'running'"
                class="d-spinning size-3.75 text-(--d-accent-text)"
              />
              <Check
                v-else-if="row.state === 'replaced'"
                class="size-3.75 text-(--d-success-text)"
              />
              <Info
                v-else-if="row.state === 'pending'"
                class="size-3.75 text-(--d-muted)"
              />
              <CircleX
                v-else-if="row.state === 'failed'"
                class="size-3.75 text-(--d-danger-text)"
              />
              <span
                v-else
                class="size-1.5 rounded-full bg-(--d-border2)"
              />
            </span>
            <span class="flex min-w-0 flex-1 flex-col">
              <strong
                class="text-13 font-semibold wrap-anywhere"
                :class="row.state === 'waiting' ? 'text-(--d-muted)' : ''"
              >{{ row.name }}</strong>
              <span
                dir="ltr"
                class="font-mono text-11 wrap-anywhere text-(--d-faint-text)"
              >{{ row.destinationLabel }}</span>
            </span>
            <span
              data-testid="replace-keys-state"
              class="max-w-[45%] text-end text-12 text-balance"
              :class="row.state === 'running' ? 'text-(--d-accent-text)' : row.state === 'replaced' ? 'text-(--d-success-text)' : row.state === 'failed' ? 'text-(--d-danger-text)' : 'text-(--d-muted)'"
            >{{ stateWord(row) }}</span>
          </div>
          <div
            v-if="row.state !== 'waiting' && !(row.state === 'replaced' && row.file === undefined)"
            class="flex flex-col gap-2 ps-7.5"
          >
            <template v-if="row.state === 'running'">
              <ol
                :aria-label="t('remote.replaceKeys.steps', { name: row.name })"
                class="flex flex-col gap-1.5"
              >
                <li
                  v-for="step in KEY_REPLACEMENT_STEPS"
                  :key="step"
                  data-testid="replace-keys-step"
                  :data-step="step"
                  :data-state="stepState(row, step)"
                  class="flex items-center gap-2 text-12"
                  :class="stepState(row, step) === 'pending' ? 'text-(--d-faint-text)' : 'text-(--d-text)'"
                >
                  <span
                    aria-hidden="true"
                    class="grid size-4 shrink-0 place-items-center"
                  >
                    <LoaderCircle
                      v-if="stepState(row, step) === 'running'"
                      class="d-spinning size-3.5 text-(--d-accent-text)"
                    />
                    <Check
                      v-else-if="stepState(row, step) === 'done'"
                      class="size-3.5 text-(--d-success-text)"
                    />
                    <span
                      v-else
                      class="size-1.5 rounded-full bg-(--d-border2)"
                    />
                  </span>
                  <span class="min-w-0 wrap-anywhere">{{ stepLabel(row, step) }}</span>
                  <span class="sr-only">{{ t(`remote.passwordless.state.${stepState(row, step)}`) }}</span>
                </li>
              </ol>
              <HostKeyDialog
                :unknown="row.prompt?.kind === 'hostKey' ? row.prompt : undefined"
                :host-name="row.name"
                @answer="answerPrompt(row, $event, false)"
              />
              <SecretPrompt
                v-if="row.prompt?.kind === 'secret'"
                :key="row.prompt.promptId"
                :prompt="row.prompt"
                class="[&_input]:w-64"
                cancellable
                @answer="(answer, remember) => answerPrompt(row, answer, remember)"
                @cancel="cancelConnect(row.prompt?.attemptId)"
              />
              <!-- while the batch runs, Cancel after this host stands in the footer -->
              <Button
                v-else-if="phase === 'ended' && row.attemptId !== undefined"
                type="button"
                variant="outline"
                size="sm"
                data-testid="replace-keys-cancel-retry"
                class="h-6 self-start rounded-7 border-(--d-border2) bg-(--d-card) px-2 text-11 text-(--d-text)"
                :aria-label="t('remote.replaceKeys.cancelOn', { name: row.name })"
                @click="cancelConnect(row.attemptId)"
              >
                {{ t('remote.replaceKeys.cancel') }}
              </Button>
            </template>
            <i18n-t
              v-else-if="row.state === 'replaced'"
              tag="p"
              keypath="remote.passwordless.removedShared"
              scope="global"
              data-testid="replace-keys-removed"
              class="text-12 wrap-anywhere text-(--d-muted)"
            >
              <template #file>
                <span
                  dir="ltr"
                  class="font-mono text-11"
                >{{ visibleText(row.file ?? '') }}</span>
              </template>
            </i18n-t>
            <p
              v-else-if="row.state === 'pending'"
              data-testid="replace-keys-pending"
              class="text-12 wrap-anywhere text-(--d-muted)"
            >
              {{ pendingText(row) }}
            </p>
            <div
              v-else-if="row.state === 'failed'"
              data-testid="replace-keys-failure"
              :data-code="row.failure?.kind === 'setup' || row.failure?.kind === 'oldKey' ? row.failure.code : row.failure?.kind"
              class="flex flex-col gap-2 rounded-8 bg-(--d-danger-fill)/12 px-2.5 py-2 text-12 wrap-anywhere"
            >
              <template
                v-for="(line, index) in failureOf(row)"
                :key="index"
              >
                <p :class="index === 0 ? 'text-(--d-danger-text)' : 'text-(--d-text)'">
                  <PathText :text="line.text" />
                </p>
                <CommandBox
                  v-if="line.command"
                  :command="line.command"
                />
              </template>
              <div class="flex flex-wrap items-center gap-1.5">
                <Button
                  v-if="retryable(row)"
                  type="button"
                  variant="outline"
                  size="sm"
                  class="h-6 gap-1.5 rounded-7 border-(--d-border2) bg-(--d-card) px-2 text-11 text-(--d-text) aria-disabled:cursor-default aria-disabled:opacity-50 [&_svg]:size-3"
                  :aria-label="t('remote.replaceKeys.tryAgainOn', { name: row.name })"
                  :aria-busy="retrying === row.hostId || undefined"
                  :aria-disabled="busy || undefined"
                  @click="retry(row.hostId)"
                >
                  <LoaderCircle
                    v-if="retrying === row.hostId"
                    aria-hidden="true"
                    class="d-spinning"
                  />
                  {{ t('remote.passwordless.retry') }}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  class="h-6 gap-1.5 rounded-7 border-(--d-border2) bg-(--d-card) px-2 text-11 text-(--d-text) [&_svg]:size-3.25"
                  :aria-label="t('remote.replaceKeys.showLogFor', { name: row.name })"
                  @click="showLog(row.hostId)"
                >
                  <FileText aria-hidden="true" />
                  {{ t('remote.card.showLog') }}
                </Button>
              </div>
            </div>
          </div>
        </li>
      </ol>
      <p
        class="sr-only"
        aria-live="polite"
        data-testid="replace-keys-host-said"
      >
        {{ hostSaid }}
      </p>
      <p
        class="sr-only"
        aria-live="polite"
        data-testid="replace-keys-summary-said"
      >
        {{ summarySaid }}
      </p>
    </template>
    <template #footnote>
      <span
        v-if="phase !== 'ended'"
        data-testid="replace-keys-count"
      >{{ phase === 'ready' ? t('remote.replaceKeys.count', count, { named: { count } }) : t('remote.replaceKeys.progress', { done: finished, count }) }}</span>
    </template>
  </OverlayDialog>
</template>
