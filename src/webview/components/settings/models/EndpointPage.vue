<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { CircleAlert, CircleCheck, Download, Info, LoaderCircle, Lock, Plus, Route, Server, Trash2, TriangleAlert, Zap } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import {
  ENDPOINT_PRESETS,
  FORM_APIS,
  isLoopbackEndpoint,
  type EndpointLocation,
  type EndpointPreset,
  type FetchedModel,
  type UserModelFetchOutcome,
  type UserModelFieldError,
  type UserModelProbeAction,
  type UserModelProbeTarget,
  type UserModelProviderDraft,
  type UserModelsState,
  type UserModelTestOutcome,
} from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { useOpenerFocus } from '@/composables/useOpenerFocus';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { AlertDialog, AlertDialogContent } from '@/components/ui/alert-dialog';
import { Checkbox } from '@/components/ui/checkbox';
import ConfirmDialogLayout from '@/components/ConfirmDialogLayout.vue';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { modelFamilyLogo } from '@/components/icons/provider-logos';
import SettingSelect, { type SelectOption } from '../controls/SettingSelect.vue';
import SubPageShell from './SubPageShell.vue';
import ProvidersSkeleton from './ProvidersSkeleton.vue';
import EndpointLogo from './EndpointLogo.vue';
import EndpointField from './EndpointField.vue';
import EndpointHeaderList from './EndpointHeaderList.vue';
import EndpointLocationField from './EndpointLocationField.vue';
import { useSettingsMachineHost } from '../settings-view';
import { useAttachmentGeneration } from '../attachment-generation';
import EndpointModelRow from './EndpointModelRow.vue';
import ModelChips from './ModelChips.vue';
import { isPlacedPath, provideEndpointErrors } from './endpoint-errors';
import { useLeaveSaveWait, useSettingsLeaveGuard } from '../leave-guard';
import EndpointApiKeyField from './EndpointApiKeyField.vue';
import {
  draftKeyOf,
  draftModelOf,
  formModel,
  formModelOfFetched,
  formModelOfRow,
  headerDrafts,
  headerFromView,
  keylessOf,
  keyStateOf,
  sameLocation,
  sameOrigin,
  type FormHeader,
  type FormModel,
} from './endpoint-form';
import { apiLabel, newRequestId, PRESET_DEFAULTS, suggestedProviderId } from './endpoint-presets';

export type EndpointSubPage = { kind: 'endpoint'; providerId: string } | { kind: 'newEndpoint'; preset: EndpointPreset };

const props = defineProps<{ page: EndpointSubPage }>();

const emit = defineEmits<{
  (e: 'back'): void;
  /** Core saved the provider; `saved` is its "Saved. <n> models are in the picker." line. */
  (e: 'saved', result: { providerId: string; isNew: boolean; saved?: LocalizedText | undefined }): void;
  (e: 'deleted'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const { postMessage, onMessage } = usePlatformBridge();
const { userModels } = storeToRefs(useSettingsStore());

const isNew = props.page.kind === 'newEndpoint';
const existing = computed(() => {
  const shown = props.page;
  return shown.kind === 'endpoint' ? userModels.value?.providers.find((provider) => provider.id === shown.providerId) : undefined;
});

const ready = ref(false);
const preset = ref<EndpointPreset>('other');
const name = ref('');
const providerId = ref('');
const baseUrl = ref('');
const api = ref<string>('openai-completions');
const apiKey = ref('');
const clearKey = ref(false);
const headers = ref<FormHeader[]>([]);
const models = ref<FormModel[]>([]);
const location = ref<EndpointLocation>({ kind: 'direct' });
// A preset fills the name and id until the user types either.
let nameTouched = false;
let idTouched = false;
// A new endpoint's location follows its address until the user picks one: a loopback address is this computer's own server.
let locationTouched = false;

// The host tab edits a host's own list: its models run only on that host, so the form has no Location.
const hostScope = computed(() => userModels.value?.scope === 'host');
const machineHost = useSettingsMachineHost();

// The address the Location field lays out for: the typed one once typing pauses or the field commits, so the choices do not
// re-lay out on every keystroke.
const SETTLE_MS = 400;
const settledBaseUrl = ref('');
let settleTimer: ReturnType<typeof setTimeout> | undefined;

function settleBaseUrl(): void {
  clearTimeout(settleTimer);
  settleTimer = undefined;
  const next = baseUrl.value.trim();
  if (next === settledBaseUrl.value) return;
  settledBaseUrl.value = next;
  suggestLocation();
}
watch(baseUrl, () => {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(settleBaseUrl, SETTLE_MS);
});

function suggestLocation(): void {
  const state = userModels.value;
  if (!isNew || locationTouched || !state || state.scope === 'host') return;
  location.value = isLoopbackEndpoint(settledBaseUrl.value) && 'hosts' in state.locations ? { kind: 'thisComputer' } : { kind: 'direct' };
}

function pickLocation(next: EndpointLocation): void {
  locationTouched = true;
  location.value = next;
  dropTest();
}

// Defaults fill only what the user has not changed, and a saved provider's address and API never change with its preset.
function applyPreset(next: EndpointPreset, reserved: readonly string[]): void {
  const previous = PRESET_DEFAULTS[preset.value];
  preset.value = next;
  if (isNew && baseUrl.value.trim() === previous.baseUrl) baseUrl.value = PRESET_DEFAULTS[next].baseUrl;
  if (!nameTouched) name.value = PRESET_DEFAULTS[next].name;
  if (isNew && !idTouched) providerId.value = suggestedProviderId(next, reserved);
  settleBaseUrl();
  dropTest();
}

function init(state: UserModelsState): void {
  if (props.page.kind === 'newEndpoint') {
    applyPreset(props.page.preset, state.reservedIds);
  } else {
    const provider = existing.value;
    if (!provider) return;
    preset.value = provider.preset ?? 'other';
    name.value = provider.formName;
    providerId.value = provider.id;
    baseUrl.value = provider.baseUrl ?? '';
    api.value = provider.api ?? 'openai-completions';
    headers.value = provider.headers.map(headerFromView);
    models.value = provider.models.map(formModelOfRow);
    location.value = provider.location;
    nameTouched = true;
    idTouched = true;
    settleBaseUrl();
  }
  ready.value = true;
}

let deleting = false;
// A provider removed outside this form (by hand in models.json) leaves nothing to edit.
watch(existing, (provider) => {
  if (ready.value && props.page.kind === 'endpoint' && provider === undefined && !deleting) emit('back');
});

const title = computed(() => (isNew ? t('settingsModal.models.endpoint.addTitle') : t('settingsModal.models.endpoint.editTitle', { name: existing.value?.name ?? providerId.value })));

const presetOptions = computed<SelectOption<EndpointPreset>[]>(() => ENDPOINT_PRESETS.map((value) => ({
  value,
  label: value === 'other' ? t('settingsModal.models.endpoint.presetOther') : PRESET_DEFAULTS[value].name,
})));
// A hand-written definition may use another chat API pi registers; the select keeps it.
const apiOptions = computed<SelectOption<string>[]>(() => {
  const apis: string[] = [...FORM_APIS];
  if (!apis.includes(api.value)) apis.push(api.value);
  return apis.map((value) => ({ value, label: apiLabel(value, t) }));
});

// Core binds stored secrets to the saved origin and Location: a save that changes either keeps none the form leaves empty.
const secretsKept = computed(() => existing.value === undefined || (sameOrigin(baseUrl.value.trim(), existing.value.baseUrl ?? '') && sameLocation(location.value, existing.value.location)));
const keyState = computed(() => keyStateOf(existing.value, clearKey.value, secretsKept.value));
const draftKey = computed(() => draftKeyOf(apiKey.value, clearKey.value));
const keyless = computed(() => keylessOf(draftKey.value, keyState.value));

function probeTarget(): UserModelProbeTarget {
  return {
    ...(existing.value ? { providerId: existing.value.id } : {}),
    location: { ...location.value },
    preset: preset.value,
    baseUrl: baseUrl.value.trim(),
    api: api.value,
    ...(existing.value?.authHeader !== undefined ? { authHeader: existing.value.authHeader } : {}),
    ...(draftKey.value !== undefined ? { apiKey: draftKey.value } : {}),
    headers: headerDrafts(headers.value),
  };
}

// Test connection and Fetch models: one request each at a time; core's message is the line shown.
const testing = ref<string | null>(null);
const testResult = ref<{ requestId: string; outcome: UserModelTestOutcome } | null>(null);
const fetching = ref<string | null>(null);
const fetchResult = ref<{ requestId: string; outcome: UserModelFetchOutcome } | null>(null);
const fetchOpened = ref(false);

// The form opens only once core's state is here, which says whether a key is saved. Runs at once when the state
// is already in the store, so everything init touches is declared above.
watch(userModels, (state) => {
  if (state && !ready.value) init(state);
}, { immediate: true });

const probing = computed(() => testing.value !== null || fetching.value !== null);

// A test answers for the address and Location it was sent with; once either changes its answer is dropped.
function dropTest(): void {
  testing.value = null;
  testResult.value = null;
}

function probe(action: UserModelProbeAction): void {
  if (probing.value) return;
  settleBaseUrl();
  const requestId = newRequestId(`user-model-${action}`);
  if (action === 'test') {
    testing.value = requestId;
    testResult.value = null;
  } else {
    fetching.value = requestId;
    fetchResult.value = null;
    fetchOpened.value = true;
  }
  postMessage({ type: 'probeUserModelEndpoint', requestId, action, target: probeTarget() });
}

function handleProbe(message: Extract<ExtensionToWebviewMessage, { type: 'userModelProbeResult' }>): void {
  const { result } = message;
  if (result.action === 'test' && message.requestId === testing.value) {
    testing.value = null;
    testResult.value = { requestId: message.requestId, outcome: result.outcome };
  } else if (result.action === 'fetch' && message.requestId === fetching.value) {
    fetching.value = null;
    fetchResult.value = { requestId: message.requestId, outcome: result.outcome };
  }
}

// The icon and tone stand for the outcome's kind; its words are core's.
const TEST_LOOK: Readonly<Record<UserModelTestOutcome['kind'], { tone: 'success' | 'warning' | 'error'; icon: typeof CircleCheck }>> = {
  connected: { tone: 'success', icon: CircleCheck },
  refused: { tone: 'error', icon: CircleAlert },
  timedOut: { tone: 'warning', icon: TriangleAlert },
  redirects: { tone: 'warning', icon: Route },
  keyRejected: { tone: 'error', icon: Lock },
  wrongApi: { tone: 'warning', icon: TriangleAlert },
};
const TONE_CLASS = {
  success: 'border-[color-mix(in_srgb,var(--d-success-fill)_35%,transparent)] bg-[color-mix(in_srgb,var(--d-success-fill)_9%,transparent)] [&>svg]:text-(--d-success-text)',
  warning: 'border-[color-mix(in_srgb,var(--d-warning-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-warning-fill)_9%,transparent)] [&>svg]:text-(--d-warning-text)',
  error: 'border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] [&>svg]:text-(--d-danger-text)',
} as const;

const form = ref<HTMLFormElement | null>(null);

// The redirect's own origin, with the path the user typed: Damocles never follows the redirect itself.
async function useOrigin(origin: string): Promise<void> {
  const typed = baseUrl.value.trim();
  const path = URL.canParse(typed) ? new URL(typed).pathname : '';
  baseUrl.value = path === '/' ? origin : `${origin}${path}`;
  settleBaseUrl();
  dropTest();
  await nextTick();
  form.value?.querySelector<HTMLElement>('[data-field="baseUrl"]')?.focus();
}

const fetchedModels = computed<FetchedModel[]>(() => (fetchResult.value?.outcome.kind === 'models' ? fetchResult.value.outcome.models : []));
const savedIds = computed(() => new Set(existing.value?.models.map((model) => model.id) ?? []));
const formIds = computed(() => new Set(models.value.map((model) => model.id.trim())));

function toggleFetched(fetched: FetchedModel, on: boolean): void {
  if (on && !formIds.value.has(fetched.id)) models.value = [...models.value, formModelOfFetched(fetched)];
  if (!on) models.value = models.value.filter((model) => model.id.trim() !== fetched.id);
}

const modelList = ref<HTMLElement | null>(null);
const addByIdButton = ref<HTMLButtonElement | null>(null);

async function addById(): Promise<void> {
  models.value = [...models.value, formModel({ id: '' }, { open: true, arrived: true })];
  await nextTick();
  modelList.value?.querySelector<HTMLInputElement>(`[data-field="models.${models.value.length - 1}.id"]`)?.focus();
}

// Focus stays in the list: the row that takes the removed one's place, else the one before it, else Add model by id.
async function removeModel(key: number): Promise<void> {
  const index = models.value.findIndex((model) => model.key === key);
  models.value = models.value.filter((model) => model.key !== key);
  await nextTick();
  const rows = modelList.value?.querySelectorAll<HTMLElement>(':scope > li') ?? [];
  const next = rows[Math.min(index, rows.length - 1)];
  (next?.querySelector<HTMLElement>('button[aria-expanded]') ?? addByIdButton.value)?.focus();
}

// Save: core validates and answers with errors by field path, or with the saved line.
const errors = ref<readonly UserModelFieldError[]>([]);
const orphanPaths = ref<ReadonlySet<string>>(new Set());
const formErrors = provideEndpointErrors(errors, orphanPaths);
const saving = ref<string | null>(null);
let savingDraft: UserModelProviderDraft | null = null;

function draft(): UserModelProviderDraft {
  const toolCalling = Object.fromEntries(models.value.filter((model) => model.toolCalling !== undefined).map((model) => [model.id.trim(), model.toolCalling!]));
  return {
    id: isNew ? providerId.value.trim() : existing.value!.id,
    isNew,
    name: name.value.trim(),
    preset: preset.value,
    location: location.value,
    baseUrl: baseUrl.value.trim(),
    api: api.value,
    ...(existing.value?.authHeader !== undefined ? { authHeader: existing.value.authHeader } : {}),
    ...(draftKey.value !== undefined ? { apiKey: draftKey.value } : {}),
    keyless: keyless.value,
    headers: headerDrafts(headers.value),
    ...(existing.value?.compat !== undefined ? { compat: existing.value.compat } : {}),
    models: models.value.map(draftModelOf),
    ...(Object.keys(toolCalling).length > 0 ? { toolCalling } : {}),
  };
}

// What a save would change, as the user sees it; dirty while it differs from the form as it opened.
function formState(): string {
  return JSON.stringify({
    preset: preset.value,
    name: name.value.trim(),
    id: providerId.value.trim(),
    baseUrl: baseUrl.value.trim(),
    api: api.value,
    location: location.value,
    key: draftKeyOf(apiKey.value, clearKey.value) ?? '',
    headers: headerDrafts(headers.value),
    models: models.value.map(draftModelOf),
  });
}
const opened = ref<string | null>(null);
watch(ready, (now) => {
  if (now) opened.value = formState();
}, { immediate: true });

const leaveSave = useLeaveSaveWait();
const leaveThen = useSettingsLeaveGuard({
  get name() {
    return isNew ? t('settingsModal.leave.names.newServer') : existing.value?.name ?? providerId.value;
  },
  dirty: () => opened.value !== null && formState() !== opened.value,
  canSave: () => true,
  async save() {
    if (saving.value === null) save();
    // the browser refused a number field, and says why on it
    if (saving.value === null) return false;
    return leaveSave.wait();
  },
  discard: () => (opened.value = formState()),
});

function save(): void {
  if (saving.value !== null || !form.value) return;
  // Number fields the browser cannot read stop the save with the browser's own message.
  if (!form.value.reportValidity()) return;
  settleBaseUrl();
  const requestId = newRequestId('user-model-save');
  saving.value = requestId;
  // The form's models and location are reactive proxies, which the desktop bridge's structured clone refuses; the draft goes as plain JSON data.
  savingDraft = JSON.parse(JSON.stringify(draft())) as UserModelProviderDraft;
  postMessage({ type: 'saveUserModelProvider', requestId, draft: savingDraft });
}

const footerErrors = ref<HTMLElement | null>(null);

// Whether the form holds the row a placed path names (`headers.<i>`, `models.<i>`, `models.<i>.headers.<j>`).
function fieldExists(path: string): boolean {
  const header = /^headers\.(\d+)\./.exec(path);
  if (header) return headers.value[Number(header[1])] !== undefined;
  const model = /^models\.(\d+)\.(?:headers\.(\d+)\.)?/.exec(path);
  if (!model) return true;
  const row = models.value[Number(model[1])];
  return row !== undefined && (model[2] === undefined || row.headers[Number(model[2])] !== undefined);
}

async function showErrors(next: readonly UserModelFieldError[]): Promise<void> {
  errors.value = next;
  formErrors.seq.value += 1;
  formErrors.focusRequest.value = null;
  // A model field in error opens its row (and Advanced for a model header or sampling), so the field can show the error and take focus.
  for (const error of next) {
    const match = /^models\.(\d+)\.(headers\.|samplingParams\.)?/.exec(error.field ?? '');
    const model = match === null ? undefined : models.value[Number(match[1])];
    if (!model) continue;
    model.open = true;
    if (match![2] !== undefined) model.advancedOpen = true;
  }
  // An error whose field is not on the form (a model row removed since) joins the footer list, so it still shows.
  const placed = next.map((error) => error.field).filter((field): field is string => field !== undefined && isPlacedPath(field));
  orphanPaths.value = new Set(placed.filter((path) => !fieldExists(path)));
  const shown = new Set(placed.filter((path) => !orphanPaths.value.has(path)));
  await nextTick();
  // Focus goes to the first field in error in form order; a field in a row that just opened mounts after this render, and
  // EndpointField takes the focus as it mounts. Only such a field can claim a request, so no later mount takes focus.
  const field = [...(form.value?.querySelectorAll<HTMLElement>('[data-field]') ?? [])].find((element) => shown.has(element.dataset['field']!));
  const pending = [...shown].find((path) => /^models\.\d+\./.test(path));
  if (field) field.focus();
  else if (pending !== undefined) formErrors.focusRequest.value = pending;
  else footerErrors.value?.focus();
}

// A refused save keeps the typed key: core stored nothing, and the next save must still send it.
async function handleSaveAck(message: Extract<ExtensionToWebviewMessage, { type: 'saveUserModelProviderAck' }>): Promise<void> {
  if (message.requestId !== saving.value) return;
  saving.value = null;
  const sent = savingDraft!;
  savingDraft = null;
  if (message.ok) {
    apiKey.value = '';
    opened.value = formState();
    leaveSave.settle(true);
    emit('saved', { providerId: sent.id, isNew, saved: message.saved });
    return;
  }
  leaveSave.settle(false);
  await showErrors(message.errors);
}

const confirmingDelete = ref(false);
const deleteRequest = ref<string | null>(null);
const returnFocus = useOpenerFocus(() => confirmingDelete.value);

function confirmDelete(): void {
  confirmingDelete.value = false;
  if (!existing.value || deleteRequest.value !== null) return;
  const requestId = newRequestId('user-model-delete');
  deleteRequest.value = requestId;
  deleting = true;
  postMessage({ type: 'deleteUserModelProvider', requestId, providerId: existing.value.id });
}

async function handleDeleteAck(message: Extract<ExtensionToWebviewMessage, { type: 'deleteUserModelProviderAck' }>): Promise<void> {
  if (message.requestId !== deleteRequest.value) return;
  deleteRequest.value = null;
  if (message.ok) {
    emit('deleted');
    return;
  }
  deleting = false;
  await showErrors(message.errors);
}

// No answer to a request sent under an earlier attachment arrives, so each one waited on ends.
watch(useAttachmentGeneration(), () => {
  testing.value = null;
  fetching.value = null;
  saving.value = null;
  savingDraft = null;
  leaveSave.settle(false);
  deleteRequest.value = null;
  deleting = false;
});

let stop: (() => void) | null = null;
onMounted(() => {
  stop = onMessage((message) => {
    if (message.type === 'userModelProbeResult') handleProbe(message);
    else if (message.type === 'saveUserModelProviderAck') void handleSaveAck(message);
    else if (message.type === 'deleteUserModelProviderAck') void handleDeleteAck(message);
  });
});
onUnmounted(() => {
  stop?.();
  clearTimeout(settleTimer);
});

function openFile(): void {
  postMessage({ type: 'openUserModelsFile' });
}

function onPreset(next: EndpointPreset): void {
  applyPreset(next, userModels.value?.reservedIds ?? []);
}
</script>

<template>
  <SubPageShell
    :title="title"
    @back="leaveThen(() => emit('back'))"
  >
    <template #logo>
      <span class="flex size-9 flex-none items-center justify-center rounded-10 border border-(--d-border) bg-(--d-panel) *:size-5">
        <EndpointLogo
          :key="preset"
          class="d-scale-in"
          :preset="preset"
          :provider="providerId"
        />
      </span>
    </template>
    <template
      v-if="existing"
      #meta
    >
      <p class="text-12 wrap-anywhere text-(--d-muted)">
        <span class="font-mono">{{ existing.id }}</span> · {{ t('settingsModal.models.endpoint.modelCount', { n: existing.models.length }, existing.models.length) }}
      </p>
    </template>

    <ProvidersSkeleton v-if="!ready" />
    <form
      v-else
      ref="form"
      class="flex min-w-0 flex-col"
      novalidate
      data-testid="endpoint-form"
      @submit.prevent
    >
      <p
        v-if="hostScope && machineHost()"
        class="sm-banner mt-3 items-start"
        role="note"
        data-testid="endpoint-host-note"
      >
        <Server
          class="mt-0.5 size-4 flex-none text-(--d-accent-text)"
          aria-hidden="true"
        />
        <span class="sm-banner-text">{{ t('settingsModal.models.hosts.keyNote', { host: machineHost()!.name }) }}</span>
      </p>
      <section class="mt-4 flex flex-col gap-3.5 pt-1">
        <div class="sm-group-head m-0">
          {{ t('settingsModal.models.endpoint.server') }}
        </div>
        <EndpointField
          :label="t('settingsModal.models.endpoint.preset')"
          path="preset"
          bare
        >
          <template #default="{ id, describedby, invalid }">
            <SettingSelect
              :id="id"
              :model-value="preset"
              :options="presetOptions"
              :label="t('settingsModal.models.endpoint.preset')"
              :describedby="describedby"
              :aria-invalid="invalid ? 'true' : undefined"
              data-field="preset"
              @update:model-value="onPreset"
            />
          </template>
        </EndpointField>
        <div class="grid grid-cols-1 gap-x-4 gap-y-3.5 @min-[45rem]/settings:grid-cols-2">
          <EndpointField
            :label="t('settingsModal.models.endpoint.displayName')"
            path="name"
          >
            <template #default="{ id, describedby, invalid }">
              <input
                :id="id"
                v-model="name"
                type="text"
                class="font-sans!"
                autocomplete="off"
                :aria-describedby="describedby"
                :aria-invalid="invalid ? 'true' : undefined"
                data-field="name"
                @input="nameTouched = true"
              >
            </template>
          </EndpointField>
          <EndpointField
            :label="t('settingsModal.models.endpoint.providerId')"
            path="id"
            :hint="t('settingsModal.models.endpoint.providerIdHint')"
          >
            <template #default="{ id, describedby, invalid }">
              <!-- fixed after creation: model values and pins hold it -->
              <input
                :id="id"
                v-model="providerId"
                type="text"
                spellcheck="false"
                autocomplete="off"
                :readonly="!isNew"
                :aria-describedby="describedby"
                :aria-invalid="invalid ? 'true' : undefined"
                data-field="id"
                @input="idTouched = true"
              >
            </template>
          </EndpointField>
        </div>
        <EndpointField
          :label="t('settingsModal.models.endpoint.baseUrl')"
          path="baseUrl"
        >
          <template #default="{ id, describedby, invalid }">
            <!-- text, so core's localized refusal speaks rather than the browser's URL check -->
            <input
              :id="id"
              v-model="baseUrl"
              type="text"
              inputmode="url"
              spellcheck="false"
              autocomplete="off"
              :aria-describedby="describedby"
              :aria-invalid="invalid ? 'true' : undefined"
              data-field="baseUrl"
              @input="dropTest"
              @change="settleBaseUrl"
            >
            <span
              v-if="testing !== null || fetching !== null"
              class="absolute inset-x-2 -bottom-px h-0.5"
              aria-hidden="true"
              data-testid="endpoint-probe-track"
            >
              <span class="d-sweep-bar block size-full rounded-4xl bg-(--d-hover) [--tone:var(--d-accent-fill)]" />
            </span>
          </template>
        </EndpointField>
        <div class="grid grid-cols-1 gap-x-4 gap-y-3.5 @min-[45rem]/settings:grid-cols-2">
          <EndpointField
            :label="t('settingsModal.models.endpoint.api')"
            path="api"
            bare
          >
            <template #default="{ id, describedby, invalid }">
              <SettingSelect
                :id="id"
                v-model="api"
                :options="apiOptions"
                :label="t('settingsModal.models.endpoint.api')"
                :describedby="describedby"
                :aria-invalid="invalid ? 'true' : undefined"
                data-field="api"
              />
            </template>
          </EndpointField>
          <EndpointApiKeyField
            v-model="apiKey"
            v-model:cleared="clearKey"
            :state="keyState"
          />
        </div>
        <EndpointHeaderList
          v-model="headers"
          :label="t('settingsModal.models.endpoint.headers')"
          path="headers"
          :secrets="true"
          :stored-kept="secretsKept"
        />
        <EndpointLocationField
          v-if="userModels && !hostScope"
          :model-value="location"
          :base-url="settledBaseUrl"
          :locations="userModels.locations"
          :chat="userModels.chat"
          @update:model-value="pickLocation"
        />

        <div class="flex flex-col gap-2.5">
          <div>
            <button
              type="button"
              class="sm-button"
              :aria-disabled="probing ? 'true' : undefined"
              data-testid="endpoint-test"
              @click="probe('test')"
            >
              <LoaderCircle
                v-if="testing !== null"
                class="d-spinning size-3.5"
                aria-hidden="true"
              />
              <Zap
                v-else
                class="size-3.5"
                aria-hidden="true"
              />
              {{ testing !== null ? t('settingsModal.models.endpoint.testing') : t('settingsModal.models.endpoint.test') }}
            </button>
          </div>
          <div
            role="status"
            aria-live="polite"
            data-testid="endpoint-test-status"
          >
            <span
              v-if="testing !== null"
              class="sr-only"
            >{{ t('settingsModal.models.endpoint.testing') }}</span>
            <p
              v-else-if="testResult"
              :key="testResult.requestId"
              class="d-swap-in flex flex-wrap items-start gap-x-2.5 gap-y-2 rounded-9 border px-3 py-2.5 text-12 text-(--d-text)"
              :class="TONE_CLASS[TEST_LOOK[testResult.outcome.kind].tone]"
              :data-outcome="testResult.outcome.kind"
              data-testid="endpoint-test-result"
            >
              <component
                :is="TEST_LOOK[testResult.outcome.kind].icon"
                class="d-state-icon mt-0.5 size-3.5 flex-none"
                aria-hidden="true"
              />
              <span class="min-w-0 flex-[1_1_12rem] wrap-anywhere text-pretty">{{ rt(testResult.outcome.message) }}</span>
              <button
                v-if="testResult.outcome.kind === 'redirects'"
                type="button"
                class="sm-button max-w-full text-left whitespace-normal wrap-anywhere"
                data-testid="endpoint-use-origin"
                @click="useOrigin(testResult.outcome.origin)"
              >
                {{ t('settingsModal.models.endpoint.useOrigin', { origin: testResult.outcome.origin }) }}
              </button>
            </p>
          </div>
        </div>
      </section>

      <section class="mt-4 flex flex-col gap-3.5 pt-1">
        <div class="sm-group-head m-0 flex items-center gap-2">
          <span>{{ t('settingsModal.models.endpoint.models') }}</span>
          <span class="rounded-5 bg-(--d-hover) px-1.5 font-mono text-10.5/4 font-normal tracking-normal">{{ models.length }}</span>
        </div>
        <p
          v-if="models.length === 0"
          class="rounded-10 border border-dashed border-(--d-border2) p-4 text-center text-12 text-(--d-muted)"
          data-testid="endpoint-no-models"
        >
          {{ t('settingsModal.models.endpoint.noModels') }}
        </p>
        <ul
          v-else
          ref="modelList"
          class="flex flex-col gap-2"
          :aria-label="t('settingsModal.models.endpoint.providerModels')"
          data-testid="endpoint-models"
        >
          <EndpointModelRow
            v-for="(model, index) in models"
            :key="model.key"
            :model-value="model"
            :index="index"
            :api="api"
            @update:model-value="(next: FormModel) => (models[index] = next)"
            @remove="removeModel(model.key)"
            @open-file="openFile"
          />
        </ul>
        <p
          v-if="formErrors.message('models')"
          :key="formErrors.seq.value"
          class="d-tuck-in flex items-start gap-1.5 text-11.5 text-(--d-danger-text)"
          role="alert"
          data-testid="endpoint-field-error"
        >
          <CircleAlert
            class="mt-0.5 size-3.25 flex-none"
            aria-hidden="true"
          />{{ formErrors.message('models') }}
        </p>
        <div
          :key="formErrors.message('models') ? formErrors.seq.value : 0"
          class="flex flex-wrap items-center gap-2"
          :class="{ 'd-shake': formErrors.message('models') }"
        >
          <button
            type="button"
            class="sm-button"
            :aria-disabled="probing ? 'true' : undefined"
            data-testid="endpoint-fetch"
            @click="probe('fetch')"
          >
            <LoaderCircle
              v-if="fetching !== null"
              class="d-spinning size-3.5"
              aria-hidden="true"
            />
            <Download
              v-else
              class="size-3.5"
              aria-hidden="true"
            />
            {{ fetching !== null ? t('settingsModal.models.endpoint.fetching') : t('settingsModal.models.endpoint.fetch') }}
          </button>
          <button
            ref="addByIdButton"
            type="button"
            class="sm-button"
            data-field="models"
            data-testid="endpoint-add-by-id"
            @click="addById"
          >
            <Plus
              class="size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.endpoint.addById') }}
          </button>
        </div>
        <div
          v-if="fetchOpened"
          class="d-expand flex flex-col gap-2.5 rounded-10 border border-(--d-border2) bg-(--d-panel) p-3"
          data-testid="endpoint-fetch-panel"
        >
          <div
            v-if="fetching !== null"
            class="d-sweep-bar h-0.5 rounded-4xl bg-(--d-hover) [--tone:var(--d-accent-fill)]"
            aria-hidden="true"
          />
          <p
            :key="fetchResult?.requestId"
            class="sm-hint"
            :class="[fetchResult && 'd-swap-in', fetchResult?.outcome.kind === 'failed' && 'sm-hint-error']"
            role="status"
            aria-live="polite"
            data-testid="endpoint-fetch-status"
          >
            {{ fetching !== null ? t('settingsModal.models.endpoint.fetching') : fetchResult ? rt(fetchResult.outcome.message) : '' }}
          </p>
          <ul
            v-if="fetchedModels.length > 0"
            class="border-t border-(--d-border)"
            :aria-label="t('settingsModal.models.endpoint.serverModels')"
            data-testid="endpoint-fetched"
          >
            <li
              v-for="(fetched, index) in fetchedModels"
              :key="fetched.id"
              class="d-row-reveal flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-(--d-border) px-1 py-2"
              :style="{ '--reveal-index': index }"
              :data-model="fetched.id"
            >
              <Checkbox
                :id="`fetched-${fetchResult!.requestId}-${index}`"
                :checked="savedIds.has(fetched.id) || formIds.has(fetched.id)"
                :disabled="savedIds.has(fetched.id)"
                class="border-(--d-border2) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent)"
                @update:checked="(on: boolean) => toggleFetched(fetched, on)"
              />
              <label
                :for="`fetched-${fetchResult!.requestId}-${index}`"
                class="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2.5 gap-y-1.5"
              >
                <span class="flex size-5 flex-none items-center justify-center *:size-4">
                  <ProviderLogo
                    v-if="modelFamilyLogo(fetched.id)"
                    :provider="modelFamilyLogo(fetched.id)!"
                  />
                </span>
                <span class="min-w-0 flex-[1_1_9rem] font-mono text-12 wrap-anywhere">{{ fetched.id }}</span>
                <ModelChips
                  :context-window="fetched.contextWindow"
                  :tools="fetched.capabilities?.tools === true"
                  :vision="fetched.capabilities?.vision === true"
                  :thinking="fetched.capabilities?.thinking === true"
                  :chat-only="fetched.capabilities?.tools === false"
                  :already-added="savedIds.has(fetched.id)"
                />
              </label>
              <p
                v-if="fetched.capabilities?.tools === false"
                class="ml-11 flex basis-full items-start gap-1.5 text-11.5/snug text-pretty text-(--d-warning-text) @max-[28rem]/settings:ml-0"
                role="note"
                data-testid="endpoint-fetched-chat-only"
              >
                <Info
                  class="mt-0.5 size-3 flex-none"
                  aria-hidden="true"
                />
                <span>{{ t('settingsModal.models.endpoint.chatOnlyNote') }}</span>
              </p>
            </li>
          </ul>
        </div>
      </section>

      <div
        v-if="formErrors.unplaced.value.length > 0"
        ref="footerErrors"
        :key="formErrors.seq.value"
        class="d-rise mt-4 flex flex-col gap-1 rounded-9 border border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2.5 text-12 text-(--d-danger-text) focus-visible:outline-hidden"
        role="alert"
        tabindex="-1"
        data-testid="endpoint-form-errors"
      >
        <p
          v-for="(message, index) in formErrors.unplaced.value"
          :key="index"
        >
          {{ message }}
        </p>
      </div>

      <div class="sticky bottom-0 z-1 -mx-1 mt-5 flex flex-wrap items-center gap-2 border-t border-(--d-border) bg-(--d-bg) px-1 py-3">
        <button
          v-if="existing"
          type="button"
          class="sm-button sm-button-danger"
          data-testid="endpoint-delete"
          @click="confirmingDelete = true"
        >
          <Trash2
            class="size-3.5"
            aria-hidden="true"
          />{{ t('settingsModal.models.endpoint.deleteProvider') }}
        </button>
        <span class="flex-1 @max-[28rem]/settings:hidden" />
        <button
          type="button"
          class="sm-button @max-[28rem]/settings:flex-1"
          data-testid="endpoint-cancel"
          @click="emit('back')"
        >
          {{ t('settingsModal.models.endpoint.cancel') }}
        </button>
        <button
          type="button"
          class="sm-button sm-button-primary @max-[28rem]/settings:order-first @max-[28rem]/settings:basis-full"
          :aria-disabled="saving !== null ? 'true' : undefined"
          data-testid="endpoint-save"
          @click="save"
        >
          <LoaderCircle
            v-if="saving !== null"
            class="d-spinning size-3.5"
            aria-hidden="true"
          />
          {{ saving !== null ? t('settingsModal.models.endpoint.saving') : t('settingsModal.models.endpoint.save') }}
        </button>
      </div>
    </form>

    <AlertDialog
      :open="confirmingDelete"
      @update:open="(next: boolean) => !next && (confirmingDelete = false)"
    >
      <AlertDialogContent
        class="max-w-md gap-0 overflow-hidden p-0"
        data-testid="endpoint-delete-confirm"
        @close-auto-focus="returnFocus"
      >
        <ConfirmDialogLayout
          :icon="Trash2"
          tone="danger"
          :title="t('settingsModal.models.endpoint.deleteTitle', { name: existing?.name ?? providerId })"
          :description="t('settingsModal.models.endpoint.deleteBody')"
          :cancel-label="t('settingsModal.models.endpoint.cancel')"
          :confirm-label="t('settingsModal.models.endpoint.delete')"
          danger
          @cancel="confirmingDelete = false"
          @confirm="confirmDelete"
        />
      </AlertDialogContent>
    </AlertDialog>
  </SubPageShell>
</template>
