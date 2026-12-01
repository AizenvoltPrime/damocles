<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleAlert, CircleCheck, Download, LoaderCircle, Upload } from 'lucide-vue-next';
import { englishText, type LocalizedText } from '@shared/localized-text';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import type { UserModelFieldError, UserModelsTextProblem } from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useLocalizedText } from '@/composables/useLocalizedText';
import SubPageShell from './SubPageShell.vue';
import { useModelsJsonEditor, useModelsJsonSave, type ModelsJsonDraft, type ModelsJsonEditorHandle } from './models-json-editor';
import { newRequestId } from './endpoint-presets';
import { useAttachmentGeneration } from '../attachment-generation';
import { useSettingsLeaveGuard } from '../leave-guard';

const props = defineProps<{
  /** Unsaved text kept while another page (the import preview) is shown; null when the editor matches the file. */
  draft: ModelsJsonDraft | null;
  /** An import or export is running. */
  transferBusy: boolean;
}>();

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'update:draft', draft: ModelsJsonDraft | null): void;
  (e: 'import'): void;
  (e: 'export'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const { postMessage, onMessage } = usePlatformBridge();
const editor = useModelsJsonEditor();
// An editor whose code failed to load exposes neither call.
const editorRef = ref<Partial<ModelsJsonEditorHandle> | null>(null);
const hintId = useId();

// Core's checks run 250 ms after typing stops, as Monaco's own validation does.
const CHECK_DELAY_MS = 250;

let loadRequest = '';
const loaded = ref(false);
const loadError = ref<LocalizedText | null>(null);
const savedText = ref('');
// Core's digest of savedText, and of the file text the edit started from, which a save names so core refuses a file changed since.
const savedDigest = ref('');
const baseDigest = ref('');
const text = ref('');
// The problems answer the text they were checked for; text typed since leaves them stale until the next answer.
const check = ref<{ requestId: string; text: string; problems: UserModelsTextProblem[] } | null>(null);
let checkSent: { requestId: string; text: string } | null = null;
let checkTimer: ReturnType<typeof setTimeout> | null = null;
const { saving, save: saveText } = useModelsJsonSave();
let saveRun: Promise<void> | null = null;
const saveErrors = ref<UserModelFieldError[]>([]);
const savedLine = ref<LocalizedText | null>(null);

function runCheck(): void {
  checkTimer = null;
  checkSent = { requestId: newRequestId('user-models-check'), text: text.value };
  postMessage({ type: 'checkUserModelsText', requestId: checkSent.requestId, text: checkSent.text });
}

function draftOf(now: string): ModelsJsonDraft | null {
  if (now === savedText.value) return null;
  return { text: now, baseDigest: baseDigest.value, ...(check.value?.text === now ? { valid: check.value.problems.length === 0 } : {}) };
}

watch(text, (next) => {
  if (!loaded.value) return;
  savedLine.value = null;
  emit('update:draft', draftOf(next));
  if (checkTimer !== null) clearTimeout(checkTimer);
  checkTimer = checkSent?.text === next ? null : setTimeout(runCheck, CHECK_DELAY_MS);
});

const dirty = computed(() => loaded.value && text.value !== savedText.value);
const problems = computed(() => check.value?.problems ?? []);
// Keyed by place and message, so a problem the next check still finds keeps its row and does not enter again.
const problemRows = computed(() => {
  const seen = new Map<string, number>();
  return problems.value.map((problem) => {
    const base = `${problem.line}:${problem.column}:${englishText(problem.message)}`;
    const repeat = seen.get(base) ?? 0;
    seen.set(base, repeat + 1);
    return { problem, key: repeat === 0 ? base : `${base}#${repeat}` };
  });
});
// Save waits for core's check of the text as it stands: a check still running, or one that found problems, holds it.
const saveBlocked = computed(() => !dirty.value || saving.value || check.value?.text !== text.value || problems.value.length > 0);
const statusText = computed(() => (problems.value.length === 0 ? t('settingsModal.models.json.valid') : t('settingsModal.models.json.problems', { n: problems.value.length }, problems.value.length)));

function handle(message: ExtensionToWebviewMessage): void {
  if (message.type === 'userModelsText' && message.requestId === loadRequest) {
    // A file core cannot read is never replaced from here: the page shows why and offers no editor.
    if (message.error) {
      loadError.value = message.error;
      return;
    }
    // a load again after a re-attach keeps the unsaved text and its base, as one after the import preview does
    const draft = dirty.value ? { text: text.value, baseDigest: baseDigest.value } : props.draft;
    loadError.value = null;
    savedText.value = message.text;
    savedDigest.value = message.digest ?? '';
    baseDigest.value = draft?.baseDigest ?? savedDigest.value;
    text.value = draft?.text ?? message.text;
    loaded.value = true;
    runCheck();
  } else if (message.type === 'userModelsTextCheck' && message.requestId === checkSent?.requestId) {
    check.value = { requestId: message.requestId, text: checkSent.text, problems: message.problems };
    if (loaded.value && check.value.text === text.value) emit('update:draft', draftOf(text.value));
  }
}

async function runSave(sent: string): Promise<void> {
  saveErrors.value = [];
  const ack = await saveText({ text: sent, baseDigest: baseDigest.value });
  if (!ack) return;
  saveErrors.value = ack.errors;
  if (!ack.ok) return;
  savedText.value = sent;
  savedDigest.value = ack.digest ?? '';
  baseDigest.value = savedDigest.value;
  savedLine.value = ack.saved ?? null;
  emit('update:draft', draftOf(text.value));
}

function save(): Promise<void> {
  if (saveBlocked.value) return saveRun ?? Promise.resolve();
  const run = runSave(text.value).finally(() => {
    if (saveRun === run) saveRun = null;
  });
  saveRun = run;
  return run;
}

function dropEdit(): void {
  baseDigest.value = savedDigest.value;
  text.value = savedText.value;
  saveErrors.value = [];
}

function revert(): void {
  dropEdit();
  editorRef.value?.focus?.();
}

// Resolves once `done` holds, or with false when the page goes first.
const waits = new Set<() => void>();
function settled(done: () => boolean): Promise<boolean> {
  if (done()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const end = (ok: boolean): void => {
      stopWatch();
      waits.delete(cancel);
      resolve(ok);
    };
    const cancel = (): void => end(false);
    const stopWatch = watch(done, (now) => now && end(true));
    waits.add(cancel);
  });
}

// The modal's Save before leaving: core's check of the text as it stands first, then the page's own save, base digest included.
async function saveBeforeLeaving(): Promise<boolean> {
  if (!loaded.value) return props.draft === null || await saveKeptDraft(props.draft);
  if (!dirty.value) return true;
  if (check.value?.text !== text.value) {
    if (checkTimer !== null) clearTimeout(checkTimer);
    if (checkSent?.text !== text.value) runCheck();
    else checkTimer = null;
    if (!(await settled(() => check.value?.text === text.value))) return false;
  }
  await save();
  return !dirty.value;
}

// The text kept from before the page mounted, while the load that shows it has not answered.
async function saveKeptDraft(draft: ModelsJsonDraft): Promise<boolean> {
  const ack = await saveText(draft);
  if (!ack) return false;
  saveErrors.value = ack.errors;
  if (ack.ok && props.draft === draft) emit('update:draft', null);
  return ack.ok;
}

const leaveThen = useSettingsLeaveGuard({
  name: 'models.json',
  dirty: () => dirty.value || (!loaded.value && props.draft !== null),
  canSave: () => (loaded.value ? check.value?.text !== text.value || problems.value.length === 0 : props.draft?.valid !== false),
  save: saveBeforeLeaving,
  discard() {
    dropEdit();
    emit('update:draft', null);
  },
});

function load(): void {
  loadRequest = newRequestId('user-models-text');
  postMessage({ type: 'requestUserModelsText', requestId: loadRequest });
}

// No answer to a request sent under an earlier attachment arrives: the save ends, and the text and its check are asked again.
watch(useAttachmentGeneration(), () => {
  checkSent = null;
  if (checkTimer !== null) clearTimeout(checkTimer);
  checkTimer = null;
  load();
});

let stop: (() => void) | null = null;
onMounted(() => {
  stop = onMessage(handle);
  load();
});
onUnmounted(() => {
  stop?.();
  if (checkTimer !== null) clearTimeout(checkTimer);
  for (const cancel of [...waits]) cancel();
});
</script>

<template>
  <SubPageShell
    :title="t('settingsModal.models.json.title')"
    @back="leaveThen(() => emit('back'))"
  >
    <template #badge>
      <span
        role="status"
        data-testid="models-json-status"
      >
        <span
          v-if="check"
          :key="statusText"
          class="d-swap-in inline-flex min-h-5.5 items-center gap-1.25 rounded-4xl px-2.25 text-11.5 font-medium whitespace-nowrap"
          :class="problems.length === 0
            ? 'bg-[color-mix(in_srgb,var(--d-success-fill)_14%,transparent)] text-(--d-success-text)'
            : 'bg-[color-mix(in_srgb,var(--d-danger-fill)_14%,transparent)] text-(--d-danger-text)'"
        >
          <CircleCheck
            v-if="problems.length === 0"
            class="d-state-icon size-3"
            aria-hidden="true"
          />
          <CircleAlert
            v-else
            class="d-state-icon size-3"
            aria-hidden="true"
          />
          <span>{{ statusText }}</span>
        </span>
      </span>
    </template>
    <template #aside>
      <div class="ml-auto flex flex-wrap gap-2 @max-[28rem]/settings:ml-0 @max-[28rem]/settings:w-full">
        <button
          type="button"
          class="sm-button"
          :aria-disabled="transferBusy ? 'true' : undefined"
          data-testid="models-json-import"
          @click="!transferBusy && emit('import')"
        >
          <Upload
            class="size-3"
            aria-hidden="true"
          />{{ t('settingsModal.models.json.importFile') }}
        </button>
        <button
          type="button"
          class="sm-button"
          :aria-disabled="transferBusy ? 'true' : undefined"
          data-testid="models-json-export"
          @click="!transferBusy && emit('export')"
        >
          <Download
            class="size-3"
            aria-hidden="true"
          />{{ t('settingsModal.models.json.exportFile') }}
        </button>
      </div>
    </template>
    <p class="max-w-[40rem] text-12.5 text-(--d-muted) text-pretty">
      {{ t('settingsModal.models.json.lede') }}
    </p>
    <slot name="transfer" />

    <p
      v-if="loadError"
      class="d-rise mt-1 flex items-start gap-2 rounded-9 border border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2.5 text-12 text-(--d-danger-text)"
      role="alert"
      data-testid="models-json-load-error"
    >
      <CircleAlert
        class="mt-0.5 size-3.5 flex-none"
        aria-hidden="true"
      />{{ rt(loadError) }}
    </p>
    <div
      v-else
      class="mt-1 h-88 min-w-0 overflow-hidden rounded-10 border bg-(--d-code) transition-colors focus-within:border-(--d-accent-fill) @max-[28rem]/settings:h-72"
      :class="problems.length > 0 ? 'border-[color-mix(in_srgb,var(--d-danger-fill)_60%,transparent)]' : 'border-(--d-border2)'"
      :aria-busy="!loaded || saving ? 'true' : undefined"
      data-testid="models-json-editor"
    >
      <div
        v-if="!loaded"
        class="d-sweep-bar h-0.5 bg-(--d-hover) [--tone:var(--d-accent-fill)]"
        aria-hidden="true"
      />
      <component
        :is="editor"
        v-else-if="editor"
        ref="editorRef"
        v-model="text"
        :label="t('settingsModal.models.json.contents')"
      />
    </div>

    <ul
      v-if="problems.length > 0"
      class="mt-2 flex flex-col gap-0.5"
      :aria-label="t('settingsModal.models.json.problemsList')"
      data-testid="models-json-problems"
    >
      <li
        v-for="({ problem, key }, index) in problemRows"
        :key="key"
      >
        <button
          type="button"
          class="d-tuck-in flex w-full items-start gap-2 rounded-7 px-2 py-1.5 text-left text-12 text-(--d-danger-text) hover:bg-[color-mix(in_srgb,var(--d-danger-fill)_10%,transparent)]"
          :style="{ '--enter-delay': `${Math.min(index, 2) * 30}ms` }"
          data-testid="models-json-problem"
          @click="editorRef?.reveal?.(problem.line, problem.column)"
        >
          <CircleAlert
            class="mt-0.5 size-3.5 flex-none"
            aria-hidden="true"
          />
          <span class="min-w-0 wrap-anywhere">{{ t('settingsModal.models.json.problemLine', { line: problem.line, message: rt(problem.message) }) }}</span>
        </button>
      </li>
    </ul>

    <div
      v-if="saveErrors.length > 0"
      class="d-rise mt-2 flex flex-col gap-1 rounded-9 border border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2.5 text-12 text-(--d-danger-text)"
      role="alert"
      data-testid="models-json-save-errors"
    >
      <p
        v-for="(error, index) in saveErrors"
        :key="index"
      >
        {{ rt(error.message) }}
      </p>
    </div>

    <div class="mt-3 flex flex-wrap items-center gap-2">
      <p
        :id="hintId"
        class="sm-hint min-w-0 flex-[1_1_10rem]"
        :class="problems.length > 0 && 'sm-hint-error'"
        data-testid="models-json-hint"
      >
        {{ problems.length > 0 ? t('settingsModal.models.json.fixToSave') : t('settingsModal.models.json.hint') }}
      </p>
      <button
        type="button"
        class="sm-button"
        :disabled="!dirty"
        data-testid="models-json-revert"
        @click="revert"
      >
        {{ t('settingsModal.models.json.revert') }}
      </button>
      <button
        type="button"
        class="sm-button sm-button-primary min-w-20 @max-[28rem]/settings:flex-1"
        :disabled="saveBlocked"
        :aria-describedby="hintId"
        data-testid="models-json-save"
        @click="save"
      >
        <LoaderCircle
          v-if="saving"
          class="d-spinning size-3.5"
          aria-hidden="true"
        />{{ saving ? t('settingsModal.models.endpoint.saving') : t('settingsModal.models.endpoint.save') }}
      </button>
    </div>
    <p
      role="status"
      class="mt-2 text-12 text-(--d-success-text) empty:hidden"
      data-testid="models-json-saved"
    >
      <span
        v-if="savedLine"
        class="d-swap-in flex items-center gap-1.5"
      >
        <CircleCheck
          class="d-state-icon size-3.5 flex-none"
          aria-hidden="true"
        />{{ rt(savedLine) }}
      </span>
    </p>
  </SubPageShell>
</template>
