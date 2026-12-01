<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { CircleAlert, CircleCheck, Info, LoaderCircle, Plus } from 'lucide-vue-next';
import { useLocalizedText, type ViewText } from '@/composables/useLocalizedText';

export type HostAddState = { state: 'busy' } | { state: 'added'; host: string } | { state: 'failed'; error: ViewText };

defineProps<{
  /** This computer's extra and changed model ids of the built-in provider, which Add to <host> copies. */
  models: readonly string[];
  /** Core's `Not on <host> yet` and `Add to <host>`; absent once the host reports the entry present. */
  reason?: { text: string; action: string } | undefined;
  add?: HostAddState | undefined;
  /** The host is not connected now, so the add would fail. */
  disabled: boolean;
}>();

const emit = defineEmits<{ (e: 'add'): void }>();

const { t } = useI18n();
const { vt } = useLocalizedText();
</script>

<template>
  <div
    class="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-8 border border-(--d-border) bg-(--d-panel) px-2.5 py-2 text-12"
    data-testid="host-add-subrow"
  >
    <span class="font-mono wrap-anywhere text-(--d-text)">{{ models.join(', ') }}</span>
    <span class="flex-1" />
    <span
      role="status"
      class="min-w-0"
    >
      <span
        v-if="add?.state === 'added'"
        class="d-swap-in flex items-center gap-1.5 text-(--d-success-text)"
        data-testid="host-add-done"
      >
        <CircleCheck
          class="d-state-icon size-3.5 flex-none"
          aria-hidden="true"
        />{{ t('settingsModal.models.hosts.added', { host: add.host }) }}
      </span>
      <span
        v-else-if="add?.state === 'failed'"
        class="d-swap-in flex items-start gap-1.5 text-(--d-danger-text)"
        data-testid="host-add-error"
      >
        <CircleAlert
          class="mt-0.5 size-3.5 flex-none"
          aria-hidden="true"
        /><span class="wrap-anywhere">{{ vt(add.error) }}</span>
      </span>
      <span
        v-else-if="reason"
        class="flex items-center gap-1.5 text-(--d-warning-text)"
        data-testid="host-add-reason"
      >
        <Info
          class="size-3.5 flex-none"
          aria-hidden="true"
        />{{ reason.text }}
      </span>
    </span>
    <button
      v-if="reason && add?.state !== 'added'"
      type="button"
      class="sm-button h-6 flex-none px-2 text-11.5"
      :aria-disabled="add?.state === 'busy' || disabled ? 'true' : undefined"
      data-testid="host-add-button"
      @click="add?.state === 'busy' || disabled || emit('add')"
    >
      <LoaderCircle
        v-if="add?.state === 'busy'"
        class="d-spinning size-3"
        aria-hidden="true"
      />
      <Plus
        v-else
        class="size-3"
        aria-hidden="true"
      />{{ reason.action }}
    </button>
  </div>
</template>
