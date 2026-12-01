<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, useId } from "vue";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { usePlatformBridge } from "@/composables/usePlatformBridge";
import { useLocalizedText, type ViewText } from "@/composables/useLocalizedText";
import { Eye, EyeOff, Trash2, LogOut } from "lucide-vue-next";
import SettingButton from "@/components/settings/controls/SettingButton.vue";
import SettingSwitch from "@/components/settings/controls/SettingSwitch.vue";
import { useLeaveSaveWait, useSettingsLeaveGuard } from "@/components/settings/leave-guard";
import type { ExtensionToWebviewMessage } from "@shared/types/messages";

const { t } = useI18n();
const { rt, vt } = useLocalizedText();
const settingsStore = useSettingsStore();
const {
  openaiAuthStatus,
  openaiPreferApiKey,
  openaiActive,
  openaiChatGPTAuthInFlight,
  openaiChatGPTAuthError,
} = storeToRefs(settingsStore);
const { postMessage, onMessage } = usePlatformBridge();

const apiKeyInput = ref("");
const showKey = ref(false);
const saving = ref(false);
const inlineMessage = ref<{ kind: "success" | "warning" | "error"; text: ViewText } | null>(null);
const pendingRequestId = ref<string | null>(null);

// Until core publishes the status the hints say nothing, and no sign-out or clear acts on a credential core has not reported.
const statusKnown = computed(() => openaiAuthStatus.value !== null);
const apiKeyConfigured = computed(() => openaiAuthStatus.value?.apikey.configured ?? false);
const chatgptSignedIn = computed(() => openaiAuthStatus.value?.chatgpt.signedIn ?? false);
const codexSignedIn = computed(() => openaiAuthStatus.value?.codex.signedIn ?? false);
const canTogglePreference = computed(
  () => apiKeyConfigured.value && (chatgptSignedIn.value || codexSignedIn.value)
);
const canStartChatGPTSignIn = computed(
  () => !openaiChatGPTAuthInFlight.value && !chatgptSignedIn.value
);

function makeRequestId(): string {
  return `openai-auth-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function handleSave() {
  const key = apiKeyInput.value.trim();
  if (!key || saving.value) return;
  const requestId = makeRequestId();
  pendingRequestId.value = requestId;
  saving.value = true;
  inlineMessage.value = null;
  postMessage({ type: "setOpenAIApiKey", key, requestId });
}

const leaveSave = useLeaveSaveWait();
useSettingsLeaveGuard({
  get name() {
    return t("settingsModal.leave.names.apiKey", { provider: t("settingsModal.rows.openai.label") });
  },
  dirty: () => apiKeyInput.value.trim() !== "",
  canSave: () => true,
  save() {
    handleSave();
    return leaveSave.wait();
  },
  discard: () => (apiKeyInput.value = ""),
});

function handleClear() {
  if (!apiKeyConfigured.value || saving.value) return;
  const requestId = makeRequestId();
  pendingRequestId.value = requestId;
  saving.value = true;
  inlineMessage.value = null;
  postMessage({ type: "clearOpenAIApiKey", requestId });
}

const preferLabelId = useId();
const preferHintId = useId();
// Its own request, so a toggle never takes over a key save's acknowledgement; the switch shows the value it sent until then.
const preferPending = ref<{ requestId: string; value: boolean } | null>(null);
const preferError = ref<ViewText | null>(null);
const preferValue = computed(() => preferPending.value?.value ?? openaiPreferApiKey.value);

function handlePreferenceChange(value: boolean) {
  if (!canTogglePreference.value || saving.value) return;
  const requestId = makeRequestId();
  preferPending.value = { requestId, value };
  preferError.value = null;
  postMessage({ type: "setOpenAIPreferApiKey", preferApiKey: value, requestId });
}

function handleChatGPTSignIn() {
  if (!canStartChatGPTSignIn.value) return;
  // Set here, not only on the host's reply, so a second click before that reply sends nothing.
  settingsStore.setChatGPTAuthInFlight(true);
  postMessage({ type: "startChatGPTOAuth" });
}

function handleChatGPTSignOut() {
  if (!chatgptSignedIn.value) return;
  postMessage({ type: "signOutChatGPT" });
}

function handleCodexSignOut() {
  if (!codexSignedIn.value || openaiChatGPTAuthInFlight.value) return;
  postMessage({ type: "signOutCodex" });
}

function handleAck(msg: ExtensionToWebviewMessage) {
  if (msg.type === "setOpenAIApiKeyAck") {
    if (msg.requestId !== pendingRequestId.value) return;
    pendingRequestId.value = null;
    saving.value = false;
    leaveSave.settle(msg.ok);
    if (msg.ok) {
      apiKeyInput.value = "";
      showKey.value = false;
      if (msg.validated) {
        inlineMessage.value = {
          kind: "success",
          text: { key: 'openai.apiKey.validated', named: { count: msg.modelCount ?? 0 } },
        };
      } else {
        inlineMessage.value = {
          kind: "warning",
          text: msg.warning ?? { key: 'openai.apiKey.savedWithoutValidation' },
        };
      }
    } else {
      inlineMessage.value = { kind: "error", text: msg.error ?? { key: 'openai.apiKey.saveFailed' } };
    }
  } else if (msg.type === "clearOpenAIApiKeyAck") {
    if (msg.requestId !== pendingRequestId.value) return;
    pendingRequestId.value = null;
    saving.value = false;
    leaveSave.settle(false);
    if (msg.ok) {
      inlineMessage.value = { kind: "success", text: { key: 'openai.apiKey.cleared' } };
    } else {
      inlineMessage.value = { kind: "error", text: msg.error ?? { key: 'openai.apiKey.clearFailed' } };
    }
  } else if (msg.type === "setOpenAIPreferApiKeyAck") {
    if (msg.requestId !== preferPending.value?.requestId) return;
    preferPending.value = null;
    if (!msg.ok) preferError.value = msg.error ?? { key: 'providerAuth.preferApiKey.failed' };
  }
}

let unsubscribe: (() => void) | null = null;

onMounted(() => {
  unsubscribe = onMessage(handleAck);
});

onUnmounted(() => {
  unsubscribe?.();
});

const messageClass = computed(() => {
  switch (inlineMessage.value?.kind) {
    case "success": return "sm-hint-success";
    case "warning": return "sm-hint-warning";
    case "error": return "sm-hint-error";
    default: return "";
  }
});
</script>

<template>
  <div data-testid="openai-auth-panel">
    <p
      v-if="openaiActive"
      class="sm-hint"
      role="status"
      data-testid="credential-active"
    >
      {{ t(`providerAuth.active.${openaiActive}`) }}
    </p>
    <div class="sm-field">
      <div class="sm-field-label">
        {{ t('openai.chatgpt.label') }}
        <span
          v-if="statusKnown"
          class="sm-hint"
        >{{ chatgptSignedIn ? t('openai.chatgpt.signedIn') : t('openai.chatgpt.notSignedIn') }}</span>
      </div>
      <div class="sm-field-row">
        <SettingButton
          v-if="!chatgptSignedIn"
          variant="primary"
          :disabled="!canStartChatGPTSignIn"
          @click="handleChatGPTSignIn"
        >
          {{ openaiChatGPTAuthInFlight ? t('openai.chatgpt.waiting') : t('openai.chatgpt.signIn') }}
        </SettingButton>
        <SettingButton
          v-else
          variant="danger"
          :aria-label="t('openai.chatgpt.signOutLabel')"
          @click="handleChatGPTSignOut"
        >
          <LogOut
            class="size-3.25"
            aria-hidden="true"
          />
          {{ t('openai.chatgpt.signOut') }}
        </SettingButton>
      </div>
      <p
        v-if="openaiChatGPTAuthInFlight"
        class="sm-hint"
        role="status"
        data-testid="chatgpt-manual-hint"
      >
        {{ t('openai.chatgpt.manualHint') }}
      </p>
      <p
        v-else-if="openaiChatGPTAuthError"
        class="sm-hint sm-hint-error"
        role="alert"
      >
        {{ rt(openaiChatGPTAuthError) }}
      </p>
      <p
        v-else-if="!chatgptSignedIn"
        class="sm-hint"
      >
        {{ t('openai.chatgpt.browserHint') }}
      </p>
    </div>

    <div
      v-if="codexSignedIn"
      class="sm-field"
      data-testid="legacy-codex-row"
    >
      <div class="sm-field-label">
        {{ t('openai.legacyCodex.label') }}
        <span class="sm-hint">{{ t('openai.chatgpt.signedIn') }}</span>
      </div>
      <div class="sm-field-row">
        <SettingButton
          variant="danger"
          :aria-label="t('openai.legacyCodex.signOutLabel')"
          :disabled="openaiChatGPTAuthInFlight"
          @click="handleCodexSignOut"
        >
          <LogOut
            class="size-3.25"
            aria-hidden="true"
          />
          {{ t('openai.chatgpt.signOut') }}
        </SettingButton>
      </div>
      <p class="sm-hint">
        {{ t('openai.legacyCodex.hint') }}
      </p>
    </div>

    <div class="sm-field">
      <div class="sm-field-label">
        {{ t('openai.apiKey.label') }}
        <span
          v-if="statusKnown"
          class="sm-hint"
        >{{ apiKeyConfigured ? t('openai.apiKey.configured') : t('openai.apiKey.notConfigured') }}</span>
      </div>
      <div class="sm-field-row">
        <div class="sm-input sm-input-wide">
          <input
            v-model="apiKeyInput"
            :type="showKey ? 'text' : 'password'"
            autocomplete="new-password"
            spellcheck="false"
            placeholder="sk-..."
            :aria-label="t('openai.apiKey.label')"
            :disabled="saving"
            @keydown.enter.prevent="handleSave"
          >
          <button
            type="button"
            class="sm-search-clear"
            :aria-label="showKey ? t('openai.apiKey.hide') : t('openai.apiKey.show')"
            :title="showKey ? t('openai.apiKey.hide') : t('openai.apiKey.show')"
            @click="showKey = !showKey"
          >
            <EyeOff
              v-if="showKey"
              class="size-3.5"
              aria-hidden="true"
            />
            <Eye
              v-else
              class="size-3.5"
              aria-hidden="true"
            />
          </button>
        </div>
        <SettingButton
          variant="primary"
          :disabled="!apiKeyInput.trim() || saving"
          @click="handleSave"
        >
          {{ saving ? t('openai.apiKey.saving') : t('common.save') }}
        </SettingButton>
        <SettingButton
          v-if="apiKeyConfigured"
          variant="danger"
          :aria-label="t('openai.apiKey.clear')"
          :title="t('openai.apiKey.clear')"
          :disabled="saving"
          @click="handleClear"
        >
          <Trash2
            class="size-3.25"
            aria-hidden="true"
          />
        </SettingButton>
      </div>
      <p
        v-if="inlineMessage"
        class="sm-hint"
        :class="messageClass"
        :role="inlineMessage.kind === 'error' ? 'alert' : 'status'"
      >
        {{ vt(inlineMessage.text) }}
      </p>
      <p
        v-else
        class="sm-hint"
      >
        {{ t('openai.apiKey.validationHint') }}
      </p>
    </div>

    <!-- The whole row toggles the switch; aria-labelledby keeps the hint out of the switch's name. -->
    <label class="sm-field-row">
      <SettingSwitch
        :model-value="preferValue"
        :aria-labelledby="preferLabelId"
        :aria-describedby="preferHintId"
        :disabled="!canTogglePreference || saving"
        data-testid="openai-prefer-api-key"
        @update:model-value="handlePreferenceChange"
      />
      <span class="flex-1">
        <span
          :id="preferLabelId"
          class="sm-field-label"
        >
          {{ t('openai.preferApiKey.label') }}
        </span>
        <span
          :id="preferHintId"
          class="sm-hint block"
        >
          {{ canTogglePreference ? t('openai.preferApiKey.descriptionEnabled') : t('openai.preferApiKey.descriptionDisabled') }}
        </span>
      </span>
    </label>
    <p
      v-if="preferError"
      class="sm-hint sm-hint-error"
      role="alert"
      data-testid="openai-prefer-error"
    >
      {{ vt(preferError) }}
    </p>
  </div>
</template>
