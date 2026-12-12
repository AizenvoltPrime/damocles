<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { ArrowUp, CircleAlert, CircleCheck, Info, LoaderCircle, Plus } from 'lucide-vue-next';
import { useLocalizedText, type ViewText } from '@/composables/useLocalizedText';

/** The row's action: an Add to <host>, or an Update of the host, which is only ever busy or failed. */
export type HostAddState = { state: 'busy' } | { state: 'added'; host: string } | { state: 'failed'; error: ViewText };

/**
 * add-to-host: core's `Not on <host> yet` and `Add to <host>`. needs-update: core's `Needs a newer Damocles on <host>`, and Update
 * where the overlay can run it; label names the host for a screen reader.
 */
export interface HostAddReason {
  kind: 'add-to-host' | 'needs-update';
  text: string;
  action?: string | undefined;
  label?: string | undefined;
}

defineProps<{
  /** This computer's extra and changed model ids of the built-in provider, which Add to <host> copies. */
  models: readonly string[];
  /** Absent once the host reports the entry present. */
  reason?: HostAddReason | undefined;
  add?: HostAddState | undefined;
  /** The host is not connected now, so the action would fail. */
  disabled: boolean;
}>();

const emit = defineEmits<{ (e: 'act'): void }>();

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
        :data-reason="reason.kind"
        data-testid="host-add-reason"
      >
        <component
          :is="reason.kind === 'needs-update' ? ArrowUp : Info"
          class="size-3.5 flex-none"
          aria-hidden="true"
        />{{ reason.text }}
      </span>
    </span>
    <button
      v-if="reason?.action && add?.state !== 'added'"
      type="button"
      class="sm-button h-6 flex-none px-2 text-11.5"
      :aria-label="reason.label"
      :aria-disabled="add?.state === 'busy' || disabled ? 'true' : undefined"
      :data-testid="reason.kind === 'needs-update' ? 'host-add-update' : 'host-add-button'"
      @click="add?.state === 'busy' || disabled || emit('act')"
    >
      <LoaderCircle
        v-if="add?.state === 'busy'"
        class="d-spinning size-3"
        aria-hidden="true"
      />
      <Plus
        v-else-if="reason.kind === 'add-to-host'"
        class="size-3"
        aria-hidden="true"
      />{{ reason.action }}
    </button>
  </div>
</template>
