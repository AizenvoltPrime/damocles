<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { CircleAlert, CircleCheck, Info, Layers, LoaderCircle, Lock, Pencil, Plug, RefreshCw, Search, TriangleAlert, Unplug } from 'lucide-vue-next';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import type { LlamaRouterAction, LlamaRouterModelView, LlamaRouterState, UserModelProvider, UserModelTestOutcome } from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { useOpenerFocus } from '@/composables/useOpenerFocus';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '@/components/ui/alert-dialog';
import SubPageShell from './SubPageShell.vue';
import EndpointLogo from './EndpointLogo.vue';
import LlamaModelRow from './LlamaModelRow.vue';
import LlamaHuggingFace from './LlamaHuggingFace.vue';
import LlamaRouterForm from './LlamaRouterForm.vue';
import { newRequestId } from './endpoint-presets';
import { useAttachmentGeneration } from '../attachment-generation';
import { useSettingsLeaveScope } from '../leave-guard';

// A llama.cpp router. Core publishes its state while the page watches; the page renders it and infers none.
const props = defineProps<{ provider: UserModelProvider }>();

const emit = defineEmits<{
  (e: 'back'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const { postMessage, onMessage } = usePlatformBridge();
const { llamaRouters } = storeToRefs(useSettingsStore());
const leavePage = useSettingsLeaveScope();

const router = computed(() => llamaRouters.value[props.provider.id]);
const status = computed(() => router.value?.status ?? 'loading');
const SUMMARY_TONE = { ok: 'text-(--d-success-text)', off: 'text-(--d-faint-text)', warn: 'text-(--d-warning-text)' } as const;

// What was sent and not yet answered, with what its subject looked like then: a poll's publish about something else leaves it
// busy, and core answers each request with a publish even when nothing changed, which a publish equal to the last one is.
const pending = ref<ReadonlyMap<string, string>>(new Map());
const SUBJECT = /^(model|repo):(.*)$/s;

function subjectOf(key: string, state: LlamaRouterState | undefined): string {
  const match = SUBJECT.exec(key);
  const subject = match === null ? undefined
    : match[1] === 'model' ? state?.models.find((model) => model.id === match[2])?.state
      : state?.downloads.find((download) => download.repo === match[2])?.state;
  return JSON.stringify([state?.status, state?.actionError, subject]);
}

watch(router, (next, previous) => {
  if (pending.value.size === 0) return;
  const answered = JSON.stringify(next) === JSON.stringify(previous);
  pending.value = new Map([...pending.value].filter(([key, seen]) => key !== 'refresh' && !answered && subjectOf(key, next) === seen));
});

function pendingKey(action: LlamaRouterAction): string | undefined {
  switch (action.kind) {
    case 'load':
    case 'unload':
      return `model:${action.modelId}`;
    case 'download':
    case 'cancelDownload':
      return `repo:${action.repo}`;
    case 'refresh':
      return 'refresh';
    default:
      return undefined;
  }
}

function request(action: LlamaRouterAction): void {
  const key = pendingKey(action);
  if (key !== undefined) pending.value = new Map([...pending.value, [key, subjectOf(key, router.value)]]);
  postMessage({ type: 'llamaRouterRequest', providerId: props.provider.id, action });
}

onMounted(() => request({ kind: 'watch' }));
onUnmounted(() => request({ kind: 'unwatch' }));

// Core watches for the view that asked, so a new attachment watches again; nothing sent under the old one is answered.
watch(useAttachmentGeneration(), () => {
  pending.value = new Map();
  testing.value = null;
  request({ kind: 'watch' });
});

const pendingRepos = computed(() => new Set([...pending.value.keys()].filter((key) => key.startsWith('repo:')).map((key) => key.slice('repo:'.length))));

// Load asks first only when core set `unloadFirst` on the model.
const askingFor = ref<LlamaRouterModelView | null>(null);
const returnFocus = useOpenerFocus(() => askingFor.value !== null);

function load(model: LlamaRouterModelView): void {
  if (model.unloadFirst) askingFor.value = model;
  else request({ kind: 'load', modelId: model.id });
}

function answer(unloadOthers: boolean): void {
  const model = askingFor.value;
  askingFor.value = null;
  if (model) request({ kind: 'load', modelId: model.id, ...(unloadOthers ? { unloadOthers: true } : {}) });
}

// Test connection reaches the router's chat URL as the endpoint form's test does; core's message is the line shown.
const testing = ref<string | null>(null);
const testResult = ref<{ requestId: string; outcome: UserModelTestOutcome } | null>(null);

function test(): void {
  if (testing.value !== null) return;
  const requestId = newRequestId('llama-router-test');
  testing.value = requestId;
  testResult.value = null;
  postMessage({
    type: 'probeUserModelEndpoint',
    requestId,
    action: 'test',
    target: { providerId: props.provider.id, preset: 'llamacpp', baseUrl: props.provider.baseUrl ?? '', api: props.provider.api ?? 'openai-completions', headers: [] },
  });
}

function handleProbe(message: Extract<ExtensionToWebviewMessage, { type: 'userModelProbeResult' }>): void {
  if (message.requestId !== testing.value || message.result.action !== 'test') return;
  testing.value = null;
  testResult.value = { requestId: message.requestId, outcome: message.result.outcome };
}

let stop: (() => void) | null = null;
onMounted(() => {
  stop = onMessage((message) => {
    if (message.type === 'userModelProbeResult') handleProbe(message);
  });
});
onUnmounted(() => stop?.());

const editing = ref(false);
const editId = useId();
const editButton = ref<HTMLButtonElement | null>(null);

// Closing the Edit form drops its edits, as leaving the page does.
function toggleEdit(): void {
  if (!editing.value) editing.value = true;
  else leavePage(() => (editing.value = false));
}

async function closeEdit(): Promise<void> {
  editing.value = false;
  await nextTick();
  editButton.value?.focus();
}

const hf = ref<InstanceType<typeof LlamaHuggingFace> | null>(null);
</script>

<template>
  <SubPageShell
    :title="provider.name"
    card
    @back="leavePage(() => emit('back'))"
  >
    <template #logo>
      <span class="flex size-10 flex-none items-center justify-center rounded-10 border border-(--d-border) bg-(--d-panel) *:size-5">
        <EndpointLogo
          preset="llamacpp"
          :provider="provider.id"
        />
      </span>
    </template>
    <template #badge>
      <span
        class="rounded-5 bg-(--d-accent-soft) px-1.5 text-10.5/4.5 font-medium text-(--d-accent-text)"
        data-testid="llama-router-origin"
      >{{ rt(provider.origin.label) }}</span>
    </template>
    <template #meta>
      <p
        class="text-12 wrap-anywhere text-(--d-muted)"
        data-testid="llama-router-meta"
      >
        {{ rt(provider.meta) }}
      </p>
    </template>
    <template #aside>
      <div class="ml-auto flex flex-wrap items-center gap-x-3 gap-y-2 @max-[28rem]/settings:ml-0">
        <span
          v-if="status === 'loading'"
          class="d-skeleton-bar h-2.5 w-18 rounded-5 bg-(--d-hover)"
          aria-hidden="true"
        />
        <span
          v-else-if="router"
          :key="rt(router.summary.text)"
          class="d-swap-in flex items-center gap-1.5 text-12"
          :class="SUMMARY_TONE[router.summary.tone]"
          role="status"
          data-testid="llama-router-status"
        >
          <TriangleAlert
            v-if="router.summary.tone === 'warn'"
            class="size-3"
            aria-hidden="true"
          />
          <span
            v-else
            class="size-1.75 rounded-9 bg-current"
            aria-hidden="true"
          />
          {{ rt(router.summary.text) }}
        </span>
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="sm-button"
            :aria-disabled="testing !== null ? 'true' : undefined"
            data-testid="llama-router-test"
            @click="test"
          >
            <LoaderCircle
              v-if="testing !== null"
              class="d-spinning size-3.5"
              aria-hidden="true"
            />
            <Plug
              v-else
              class="size-3.5"
              aria-hidden="true"
            />
            {{ testing !== null ? t('settingsModal.models.endpoint.testing') : t('settingsModal.models.endpoint.test') }}
          </button>
          <button
            ref="editButton"
            type="button"
            class="sm-button"
            :aria-expanded="editing ? 'true' : 'false'"
            :aria-controls="editId"
            data-testid="llama-router-edit"
            @click="toggleEdit"
          >
            <Pencil
              class="size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.edit') }}
          </button>
        </div>
      </div>
    </template>
    <template #card>
      <span
        v-if="testing !== null"
        class="d-sweep-bar block h-0.5 rounded-4xl bg-(--d-hover) [--tone:var(--d-accent-fill)]"
        aria-hidden="true"
      />
      <p
        role="status"
        aria-live="polite"
        class="empty:hidden"
        data-testid="llama-router-test-status"
      >
        <span
          v-if="testResult"
          :key="testResult.requestId"
          class="flex items-start gap-1.5 text-12"
          :class="testResult.outcome.kind === 'connected' ? 'text-(--d-success-text)' : 'text-(--d-danger-text)'"
          :data-outcome="testResult.outcome.kind"
          data-testid="llama-router-test-result"
        >
          <CircleCheck
            v-if="testResult.outcome.kind === 'connected'"
            class="d-state-icon mt-0.5 size-3.5 flex-none"
            aria-hidden="true"
          />
          <CircleAlert
            v-else
            class="d-state-icon mt-0.5 size-3.5 flex-none"
            aria-hidden="true"
          />
          <span class="d-swap-in min-w-0 wrap-anywhere">{{ rt(testResult.outcome.message) }}</span>
        </span>
      </p>
      <div
        v-if="editing"
        :id="editId"
        class="d-tuck-in border-t border-(--d-border) pt-3"
        role="group"
        :aria-label="t('settingsModal.models.llama.editRouter')"
      >
        <LlamaRouterForm
          :provider="provider"
          @saved="closeEdit"
          @cancel="closeEdit"
        />
      </div>
    </template>

    <div
      v-if="status === 'unreachable' && router"
      class="sm-banner sm-banner-warning mt-1"
      role="alert"
      :data-key-rejected="router.keyRejected ? '' : undefined"
      data-testid="llama-router-unreachable"
    >
      <Lock
        v-if="router.keyRejected"
        class="size-4 flex-none"
        aria-hidden="true"
      />
      <Unplug
        v-else
        class="size-4 flex-none"
        aria-hidden="true"
      />
      <p class="sm-banner-text wrap-anywhere">
        {{ router.error ? rt(router.error) : '' }}
      </p>
      <button
        type="button"
        class="sm-button"
        :aria-disabled="pending.has('refresh') ? 'true' : undefined"
        data-testid="llama-router-retry"
        @click="!pending.has('refresh') && request({ kind: 'refresh' })"
      >
        <RefreshCw
          class="size-3.5"
          :class="pending.has('refresh') && 'd-spinning'"
          aria-hidden="true"
        />{{ t('settingsModal.models.llama.tryAgain') }}
      </button>
    </div>

    <template v-else>
      <section data-testid="llama-models">
        <div class="sm-group-head flex items-center gap-2">
          <span class="flex-1">{{ t('settingsModal.models.llama.models') }}</span>
          <span
            v-if="status === 'ready' && router?.modelsMeta && router.models.length > 0"
            class="text-11.5 font-medium tracking-normal text-(--d-muted) normal-case"
            data-testid="llama-models-meta"
          >{{ rt(router.modelsMeta) }}</span>
        </div>
        <p
          v-if="router?.actionError"
          :key="rt(router.actionError)"
          class="d-tuck-in mb-2 flex items-start gap-1.5 text-12 text-(--d-danger-text)"
          role="alert"
          data-testid="llama-router-action-error"
        >
          <CircleAlert
            class="mt-0.5 size-3.5 flex-none"
            aria-hidden="true"
          /><span class="min-w-0 wrap-anywhere">{{ rt(router.actionError) }}</span>
        </p>
        <div
          v-if="status === 'loading'"
          role="status"
          aria-busy="true"
          :aria-label="t('settingsModal.models.llama.loadingModels')"
          data-testid="llama-models-loading"
        >
          <div
            v-for="row in 3"
            :key="row"
            class="flex items-center gap-3 border-b border-(--d-border) py-3"
            :style="{ '--row': row }"
            aria-hidden="true"
          >
            <span class="d-skeleton-bar size-7 flex-none rounded-8 bg-(--d-hover)" />
            <span class="flex min-w-0 flex-1 flex-col gap-1.5">
              <span class="d-skeleton-bar h-2.5 w-32 max-w-full rounded-5 bg-(--d-hover)" />
              <span class="d-skeleton-bar h-2 w-52 max-w-full rounded-5 bg-(--d-hover)" />
            </span>
            <span class="d-skeleton-bar h-2.5 w-18 rounded-5 bg-(--d-hover)" />
          </div>
        </div>
        <div
          v-else-if="router && router.models.length === 0"
          class="d-rise flex flex-col items-center gap-1.5 rounded-10 border border-dashed border-(--d-border2) px-4 py-6 text-center text-12.5 text-(--d-muted)"
          data-testid="llama-models-empty"
        >
          <span class="d-state-icon mb-1 grid size-9 place-items-center rounded-10 bg-(--d-accent-soft) text-(--d-accent-text)">
            <Layers
              class="size-4"
              aria-hidden="true"
            />
          </span>
          <p class="max-w-md text-pretty">
            {{ t('settingsModal.models.llama.empty') }}
          </p>
          <button
            type="button"
            class="sm-button sm-button-primary mt-2"
            data-testid="llama-models-empty-search"
            @click="hf?.focusSearch()"
          >
            <Search
              class="size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.llama.searchHf') }}
          </button>
        </div>
        <template v-else-if="router">
          <p class="mb-1 flex items-center gap-1.5 text-11.5 text-(--d-muted)">
            <Info
              class="size-3 flex-none"
              aria-hidden="true"
            />{{ t('settingsModal.models.llama.pickableNote') }}
          </p>
          <ul
            :aria-label="t('settingsModal.models.llama.modelsList')"
            data-testid="llama-models-list"
          >
            <LlamaModelRow
              v-for="(model, index) in router.models"
              :key="model.id"
              :model="model"
              :index="index"
              :pending="pending.has(`model:${model.id}`)"
              @load="load(model)"
              @unload="request({ kind: 'unload', modelId: model.id })"
            />
          </ul>
        </template>
      </section>

      <LlamaHuggingFace
        v-if="router"
        ref="hf"
        class="mt-2"
        :search="router.search"
        :downloads="router.downloads"
        :note="router.downloadNote"
        :pending="pendingRepos"
        @request="request"
      />
    </template>

    <AlertDialog
      :open="askingFor !== null"
      @update:open="(next: boolean) => !next && (askingFor = null)"
    >
      <!-- role dialog: it asks a choice of three, not an alert -->
      <AlertDialogContent
        class="max-w-md gap-0 overflow-hidden p-0"
        role="dialog"
        data-testid="llama-unload-first-dialog"
        @close-auto-focus="returnFocus"
      >
        <template v-if="askingFor?.unloadFirst">
          <header class="flex flex-col gap-1.5 px-4.5 pt-4.5 pb-3">
            <AlertDialogTitle class="text-15 font-semibold tracking-[-.01em] wrap-anywhere">
              {{ rt(askingFor.unloadFirst.title) }}
            </AlertDialogTitle>
            <AlertDialogDescription class="text-12.5 text-pretty text-(--d-muted)">
              {{ rt(askingFor.unloadFirst.body) }}
            </AlertDialogDescription>
          </header>
          <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-(--d-border) bg-(--d-panel) px-3.5 py-2.5">
            <button
              type="button"
              class="sm-button"
              data-testid="llama-unload-first-cancel"
              @click="askingFor = null"
            >
              {{ t('settingsModal.models.llama.cancel') }}
            </button>
            <button
              type="button"
              class="sm-button"
              data-testid="llama-unload-first-beside"
              @click="answer(false)"
            >
              {{ t('settingsModal.models.llama.loadBeside') }}
            </button>
            <button
              type="button"
              class="sm-button sm-button-primary"
              data-testid="llama-unload-first-unload"
              @click="answer(true)"
            >
              {{ t('settingsModal.models.llama.unloadAndLoad') }}
            </button>
          </footer>
        </template>
      </AlertDialogContent>
    </AlertDialog>
  </SubPageShell>
</template>
