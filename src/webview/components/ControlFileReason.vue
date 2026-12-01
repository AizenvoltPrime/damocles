<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { Lock } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import { renderText } from '@/composables/useLocalizedText';

// Why a permission card asks about a control file: the kind, what the file does, and that it always asks.
defineProps<{
  id: string;
  /** The kind's label, with the path on a shell card. */
  kind: string;
  reason: LocalizedText;
  /** The full path, as the kind line's tooltip. */
  pathTitle?: string | undefined;
}>();

const { t } = useI18n();
</script>

<template>
  <div
    :id="id"
    role="note"
    class="d-tuck-in flex items-start gap-2.5 rounded-9 border border-[color-mix(in_srgb,var(--d-warning-fill)_30%,transparent)] bg-[color-mix(in_srgb,var(--d-warning-fill)_8%,transparent)] px-3 py-2.5 [--enter-delay:120ms]"
    data-testid="permission-control-file"
  >
    <span
      class="flex size-5.5 flex-none items-center justify-center rounded-7 bg-[color-mix(in_srgb,var(--d-warning-fill)_16%,transparent)] text-(--d-warning-text)"
      aria-hidden="true"
    >
      <Lock class="size-3" />
    </span>
    <p class="m-0 flex min-w-0 flex-1 flex-col gap-0.5 text-pretty">
      <span
        class="font-semibold wrap-anywhere text-(--d-warning-text)"
        :title="pathTitle"
        data-testid="permission-control-file-kind"
      >{{ kind }}</span>
      <span data-testid="permission-control-file-reason">{{ renderText(reason) }}</span>
      <span class="text-(--d-muted)">{{ t('permission.controlFile.always') }}</span>
    </p>
  </div>
</template>
