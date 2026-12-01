<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { Eye, EyeOff, Info, KeyRound } from 'lucide-vue-next';
import EndpointField from './EndpointField.vue';
import type { KeyState } from './endpoint-form';

// The API key of an endpoint or a llama.cpp router: write-only, a stored key never reaches the view.
const props = defineProps<{
  /** What is set now (`keyStateOf`): `stored` shows the dots and Clear key, `file` the models.json note. */
  state: KeyState;
}>();

const typed = defineModel<string>({ required: true });
const cleared = defineModel<boolean>('cleared', { required: true });

const { t } = useI18n();
const showKey = ref(false);
const input = ref<HTMLInputElement | null>(null);
const stateId = useId();

// The line under the field: what is set and the one choice that changes it; a needed key is a warning.
const line = computed(() => {
  switch (props.state) {
    case 'stored': return { text: t('settingsModal.models.endpoint.keySaved'), action: t('settingsModal.models.endpoint.clearKey'), clear: true, warn: false };
    case 'file': return { text: t('settingsModal.models.endpoint.keyInFile'), action: t('settingsModal.models.endpoint.clearKey'), clear: true, warn: false };
    case 'moved': return { text: t('settingsModal.models.endpoint.keyMoved'), action: t('settingsModal.models.endpoint.noKeyNeeded'), clear: true, warn: true };
    case 'missing': return { text: t('settingsModal.models.endpoint.keyMissing'), action: t('settingsModal.models.endpoint.noKeyNeeded'), clear: true, warn: true };
    case 'cleared': return { text: t('settingsModal.models.endpoint.noKeyNeeded'), action: t('settingsModal.models.endpoint.undoNoKey'), clear: false, warn: false };
    default: return undefined;
  }
});

// The choice's button leaves with the line it sits on, so focus goes to the key itself.
async function choose(clear: boolean): Promise<void> {
  cleared.value = clear;
  await nextTick();
  input.value?.focus();
}
</script>

<template>
  <div class="flex min-w-0 flex-col gap-1.5">
    <!-- a needed key is not left empty for No key needed, so its warning replaces the hint and the field is not optional -->
    <EndpointField
      :label="t('settingsModal.models.endpoint.apiKey')"
      path="apiKey"
      :optional="!line?.warn"
      :hint="line?.warn ? undefined : t('settingsModal.models.endpoint.apiKeyHint')"
    >
      <template #default="{ id, describedby, invalid }">
        <KeyRound
          class="size-3.25 flex-none text-(--d-faint)"
          aria-hidden="true"
        />
        <!-- the dots only say a key is set -->
        <input
          :id="id"
          ref="input"
          v-model="typed"
          :type="showKey ? 'text' : 'password'"
          autocomplete="new-password"
          spellcheck="false"
          :placeholder="state === 'stored' ? '••••••••' : undefined"
          :aria-describedby="[describedby, line && typed === '' ? stateId : undefined].filter(Boolean).join(' ') || undefined"
          :aria-invalid="invalid ? 'true' : undefined"
          data-field="apiKey"
          data-testid="endpoint-api-key"
        >
        <button
          type="button"
          class="-mr-1.5 grid size-6 flex-none place-items-center rounded-6 text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text)"
          :aria-label="t('settingsModal.models.endpoint.showKey')"
          :aria-pressed="showKey ? 'true' : 'false'"
          @click="showKey = !showKey"
        >
          <EyeOff
            v-if="showKey"
            class="d-icon-in size-3.5"
            aria-hidden="true"
          />
          <Eye
            v-else
            class="d-icon-in size-3.5"
            aria-hidden="true"
          />
        </button>
      </template>
    </EndpointField>
    <!-- keyed by state, so each change of what is set swaps in -->
    <p
      v-if="line && typed === ''"
      :id="stateId"
      :key="state"
      class="d-tuck-in flex items-start gap-1.5 text-11.5/snug text-pretty"
      :class="line.warn ? 'text-(--d-warning-text)' : 'text-(--d-muted)'"
      :data-state="state"
      data-testid="endpoint-key-state"
    >
      <Info
        v-if="line.warn"
        class="mt-0.5 size-3 flex-none"
        aria-hidden="true"
      />
      <span class="min-w-0">
        {{ line.text }}
        <button
          type="button"
          class="ml-1 hover:underline"
          :class="line.clear && !line.warn ? 'text-(--d-danger)' : 'text-(--d-accent-text)'"
          @click="choose(line.clear)"
        >
          {{ line.action }}
        </button>
      </span>
    </p>
  </div>
</template>
