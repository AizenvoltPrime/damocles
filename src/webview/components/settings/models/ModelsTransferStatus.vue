<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { CircleAlert, CircleCheck, Upload } from 'lucide-vue-next';
import type { UserModelsExportLeftOut } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import type { TransferNotice } from './models-transfer';

defineProps<{
  notice: TransferNotice | null;
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: 'pickImportFile'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();

const NOTE = 'd-swap-in mt-2 flex items-start gap-2 rounded-9 px-3 py-2.5 text-12 bg-[color-mix(in_srgb,var(--d-success-fill)_11%,transparent)] text-(--d-success-text)';

function leftOutParts(entry: UserModelsExportLeftOut): { text: string; code?: string }[] {
  return [
    ...(entry.apiKey ? [{ text: t('settingsModal.models.json.leftOutApiKey') }] : []),
    ...entry.headers.map((name) => ({ text: t('settingsModal.models.json.leftOutHeader'), code: name })),
    ...(entry.location ? [{ text: t('settingsModal.models.json.leftOutLocation') }] : []),
  ];
}
</script>

<template>
  <div
    class="flex flex-col"
    data-testid="models-transfer"
  >
    <div
      v-if="busy"
      class="d-sweep-bar mt-1 h-0.5 rounded-4xl bg-(--d-hover) [--tone:var(--d-accent-fill)]"
      aria-hidden="true"
    />
    <div role="status">
      <div
        v-if="notice?.kind === 'exported'"
        :class="NOTE"
        data-testid="models-exported"
      >
        <CircleCheck
          class="d-state-icon mt-0.5 size-3.5 flex-none"
          aria-hidden="true"
        />
        <div class="flex min-w-0 flex-1 flex-col gap-1.5">
          <p>{{ t('settingsModal.models.json.exported', { n: notice.count }, notice.count) }}</p>
          <ul
            v-if="notice.leftOut.length > 0"
            class="flex flex-col gap-1 text-(--d-text)"
            :aria-label="t('settingsModal.models.json.leftOut')"
            data-testid="models-left-out"
          >
            <li
              v-for="(entry, index) in notice.leftOut"
              :key="index"
              class="flex flex-wrap items-center gap-x-2 gap-y-1"
            >
              <span class="font-medium">{{ entry.providerName }}</span>
              <span class="text-(--d-muted)">
                <template
                  v-for="(part, partIndex) in leftOutParts(entry)"
                  :key="partIndex"
                >{{ partIndex > 0 ? ', ' : '' }}{{ part.text }}<code
                  v-if="part.code"
                  class="ml-1 rounded-5 bg-(--d-code) px-1 font-mono text-11 text-(--d-text)"
                >{{ part.code }}</code></template>
              </span>
            </li>
          </ul>
        </div>
      </div>
      <p
        v-else-if="notice?.kind === 'imported'"
        :class="NOTE"
        data-testid="models-imported"
      >
        <CircleCheck
          class="d-state-icon mt-0.5 size-3.5 flex-none"
          aria-hidden="true"
        />{{ t('settingsModal.models.json.imported', { n: notice.count }, notice.count) }}
      </p>
    </div>
    <div role="alert">
      <Transition name="t-up">
        <div
          v-if="notice?.kind === 'invalid'"
          class="sm-banner mt-2 mb-0 items-start border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)]"
          data-testid="models-import-invalid"
        >
          <CircleAlert
            class="mt-0.5 size-4 flex-none text-(--d-danger-text)"
            aria-hidden="true"
          />
          <div class="sm-banner-text flex min-w-0 flex-col gap-1">
            <p class="font-semibold wrap-anywhere">
              {{ t('settingsModal.models.json.badFile', { reason: rt(notice.reason) }) }}
            </p>
            <p class="sm-hint font-mono wrap-anywhere">
              {{ notice.fileName }}
            </p>
          </div>
          <button
            type="button"
            class="sm-button"
            data-testid="models-import-again"
            @click="emit('pickImportFile')"
          >
            <Upload
              class="size-3"
              aria-hidden="true"
            />{{ t('settingsModal.models.json.importFile') }}
          </button>
        </div>
        <p
          v-else-if="notice?.kind === 'exportFailed'"
          class="d-swap-in mt-2 flex items-start gap-2 rounded-9 bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2.5 text-12 text-(--d-danger-text)"
          data-testid="models-export-failed"
        >
          <CircleAlert
            class="mt-0.5 size-3.5 flex-none"
            aria-hidden="true"
          />{{ rt(notice.message) }}
        </p>
      </Transition>
    </div>
  </div>
</template>
