<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { CircleAlert } from 'lucide-vue-next';

// The loader's error, which Vue passes to an async component's error component; the page shows only that it failed.
defineProps<{ error?: unknown }>();

const { t } = useI18n();
</script>

<template>
  <p
    class="d-swap-in flex size-full items-center justify-center gap-2 px-4 text-center text-12 text-(--d-danger-text)"
    role="alert"
    data-testid="models-json-editor-failed"
  >
    <CircleAlert
      class="size-3.5 flex-none"
      aria-hidden="true"
    />{{ t('settingsModal.models.json.editorFailed') }}
  </p>
</template>
