<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { RefreshCw } from 'lucide-vue-next';
import type { LlamaDownloadView } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import LlamaProgress from './LlamaProgress.vue';

// A download onto the router that is running or failed: core's bar and line, with Cancel or Retry.
const props = defineProps<{
  entry: LlamaDownloadView;
  pending: boolean;
}>();

const emit = defineEmits<{
  (e: 'cancel'): void;
  (e: 'retry'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();

function act(): void {
  if (props.pending) return;
  if (props.entry.state === 'failed') emit('retry');
  else emit('cancel');
}
</script>

<template>
  <!-- keyed by its state, so a failure remounts it and shakes once -->
  <div
    :key="entry.state"
    class="flex basis-full flex-col gap-1.5 pl-10 @max-[28rem]/settings:pl-0"
    :class="entry.state === 'failed' ? 'd-shake' : 'd-tuck-in'"
    :data-state="entry.state"
    data-testid="llama-hf-download"
  >
    <LlamaProgress
      :value="entry.progress"
      :label="t('settingsModal.models.llama.downloadingLabel', { repo: entry.repo })"
      :failed="entry.state === 'failed'"
    />
    <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-11.5 text-(--d-muted)">
      <span
        class="tabular-nums wrap-anywhere"
        :class="entry.state === 'failed' && 'text-(--d-danger-text)'"
        :role="entry.state === 'failed' ? 'alert' : undefined"
        data-testid="llama-hf-download-text"
      >{{ rt(entry.text) }}</span>
      <button
        type="button"
        class="sm-button h-6.5 px-2 text-11.5"
        :aria-label="t(entry.state === 'failed' ? 'settingsModal.models.llama.retryDownload' : 'settingsModal.models.llama.cancelDownload', { repo: entry.repo })"
        :aria-disabled="pending ? 'true' : undefined"
        :data-testid="entry.state === 'failed' ? 'llama-hf-retry' : 'llama-hf-cancel'"
        @click="act"
      >
        <RefreshCw
          v-if="entry.state === 'failed'"
          class="size-3"
          aria-hidden="true"
        />{{ entry.state === 'failed' ? t('settingsModal.models.llama.retry') : t('settingsModal.models.llama.cancel') }}
      </button>
    </div>
  </div>
</template>
