<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { LoaderCircle } from 'lucide-vue-next';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import type { UserModelFieldError, UserModelProvider, UserModelProviderDraft } from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useSettingsStore } from '@/stores/useSettingsStore';
import EndpointField from './EndpointField.vue';
import EndpointApiKeyField from './EndpointApiKeyField.vue';
import { provideEndpointErrors } from './endpoint-errors';
import { draftKeyOf, keylessOf, keyStateOf, sameOrigin } from './endpoint-form';
import { newRequestId, suggestedProviderId } from './endpoint-presets';
import { useAttachmentGeneration } from '../attachment-generation';
import { useLeaveSaveWait, useSettingsLeaveGuard } from '../leave-guard';

// A llama.cpp router's Display name, Base URL and API key, its page's Edit form; without `provider` it creates one.
const props = defineProps<{ provider?: UserModelProvider | undefined }>();

const emit = defineEmits<{
  (e: 'saved', providerId: string): void;
  (e: 'cancel'): void;
}>();

const DEFAULT_SERVER_URL = 'http://localhost:9931';

const { t } = useI18n();
const { postMessage, onMessage } = usePlatformBridge();
const { userModels } = storeToRefs(useSettingsStore());

const name = ref(props.provider?.formName ?? t('settingsModal.models.chooser.llamaRouterTitle'));
const serverUrl = ref(props.provider?.router?.serverUrl ?? DEFAULT_SERVER_URL);
const apiKey = ref('');
const clearKey = ref(false);
// As the endpoint form's: core keeps a stored key only while the router stays on the origin it was saved for.
const secretsKept = computed(() => props.provider === undefined || sameOrigin(serverUrl.value.trim(), props.provider.router?.serverUrl ?? ''));
const keyState = computed(() => keyStateOf(props.provider, clearKey.value, secretsKept.value));
const draftKey = computed(() => draftKeyOf(apiKey.value, clearKey.value));

const FIELDS: ReadonlySet<string> = new Set(['name', 'baseUrl', 'apiKey']);
const errors = ref<readonly UserModelFieldError[]>([]);
// An error on a path this form has no field for (the derived `id`) joins the list under the fields.
const orphans = computed(() => new Set(errors.value.map((error) => error.field).filter((field): field is string => field !== undefined && !FIELDS.has(field))));
const formErrors = provideEndpointErrors(errors, orphans);
const saving = ref<string | null>(null);
// A new router's page opens once core lists it, which may come after the save's acknowledgement.
const awaiting = ref<string | null>(null);
const form = ref<HTMLFormElement | null>(null);
let sentId = '';

function draft(): UserModelProviderDraft {
  const existing = props.provider;
  return {
    id: existing?.id ?? suggestedProviderId('llamacpp', userModels.value?.reservedIds ?? []),
    isNew: existing === undefined,
    name: name.value.trim(),
    preset: 'llamacpp',
    location: existing?.location ?? { kind: 'direct' },
    baseUrl: serverUrl.value.trim(),
    api: 'openai-completions',
    ...(draftKey.value !== undefined ? { apiKey: draftKey.value } : {}),
    keyless: keylessOf(draftKey.value, keyState.value),
    headers: [],
    models: [],
    router: 'llama.cpp',
  };
}

function save(): void {
  if (saving.value !== null || awaiting.value !== null) return;
  const requestId = newRequestId('llama-router-save');
  saving.value = requestId;
  // The location is a reactive proxy, which the desktop bridge's structured clone refuses; the draft goes as plain JSON data.
  const sent = JSON.parse(JSON.stringify(draft())) as UserModelProviderDraft;
  sentId = sent.id;
  postMessage({ type: 'saveUserModelProvider', requestId, draft: sent });
}

const formState = (): string => JSON.stringify([name.value.trim(), serverUrl.value.trim(), draftKey.value ?? '']);
let opened = formState();
const leaveSave = useLeaveSaveWait();
useSettingsLeaveGuard({
  get name() {
    return props.provider?.name ?? t('settingsModal.leave.names.newRouter');
  },
  dirty: () => formState() !== opened,
  canSave: () => true,
  save() {
    if (awaiting.value !== null) return Promise.resolve(true);
    save();
    return leaveSave.wait();
  },
  discard: () => (opened = formState()),
});

// A refused save keeps the typed key: core stored nothing, and the next save must still send it.
async function handleAck(message: Extract<ExtensionToWebviewMessage, { type: 'saveUserModelProviderAck' }>): Promise<void> {
  if (message.requestId !== saving.value) return;
  saving.value = null;
  if (message.ok) {
    apiKey.value = '';
    errors.value = [];
    opened = formState();
    leaveSave.settle(true);
    if (props.provider) emit('saved', sentId);
    else awaiting.value = sentId;
    return;
  }
  leaveSave.settle(false);
  errors.value = message.errors;
  formErrors.seq.value += 1;
  await nextTick();
  const field = message.errors.map((error) => error.field).find((path) => path !== undefined && FIELDS.has(path));
  form.value?.querySelector<HTMLElement>(field === undefined ? '[role="alert"]' : `[data-field="${field}"]`)?.focus();
}

watch(() => (awaiting.value === null ? false : userModels.value?.providers.some((provider) => provider.id === awaiting.value) === true), (listed) => {
  if (listed) emit('saved', awaiting.value!);
});

// No answer to a save sent under an earlier attachment arrives; a new router's listing still opens its page.
watch(useAttachmentGeneration(), () => {
  saving.value = null;
  leaveSave.settle(false);
});

let stop: (() => void) | null = null;
onMounted(() => {
  stop = onMessage((message) => {
    if (message.type === 'saveUserModelProviderAck') void handleAck(message);
  });
});
onUnmounted(() => stop?.());
</script>

<template>
  <form
    ref="form"
    class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-3"
    novalidate
    data-testid="llama-router-form"
    @submit.prevent="save"
  >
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
        >
      </template>
    </EndpointField>
    <EndpointField
      :label="t('settingsModal.models.endpoint.baseUrl')"
      path="baseUrl"
    >
      <template #default="{ id, describedby, invalid }">
        <input
          :id="id"
          v-model="serverUrl"
          type="url"
          spellcheck="false"
          autocomplete="off"
          :aria-describedby="describedby"
          :aria-invalid="invalid ? 'true' : undefined"
          data-field="baseUrl"
        >
      </template>
    </EndpointField>
    <EndpointApiKeyField
      v-model="apiKey"
      v-model:cleared="clearKey"
      :state="keyState"
    />
    <div
      v-if="formErrors.unplaced.value.length > 0"
      :key="formErrors.seq.value"
      class="d-tuck-in col-span-full flex flex-col gap-1 rounded-9 border border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2.5 text-12 text-(--d-danger-text) focus-visible:outline-hidden"
      role="alert"
      tabindex="-1"
      data-testid="llama-router-form-errors"
    >
      <p
        v-for="(message, index) in formErrors.unplaced.value"
        :key="index"
      >
        {{ message }}
      </p>
    </div>
    <div class="col-span-full flex flex-wrap justify-end gap-2 @max-[28rem]/settings:*:flex-1">
      <button
        v-if="provider"
        type="button"
        class="sm-button"
        data-testid="llama-router-form-cancel"
        @click="emit('cancel')"
      >
        {{ t('settingsModal.models.endpoint.cancel') }}
      </button>
      <button
        type="submit"
        class="sm-button sm-button-primary"
        :aria-disabled="saving !== null || awaiting !== null ? 'true' : undefined"
        data-testid="llama-router-form-save"
      >
        <LoaderCircle
          v-if="saving !== null || awaiting !== null"
          class="d-spinning size-3.5"
          aria-hidden="true"
        />
        {{ saving !== null || awaiting !== null ? t('settingsModal.models.endpoint.saving') : t('settingsModal.models.endpoint.save') }}
      </button>
    </div>
  </form>
</template>
