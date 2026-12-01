<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Route } from 'lucide-vue-next';

const props = defineProps<{
  /** The gateway's `host:port`. */
  hostPort: string;
  /** The full gateway address, which the tooltip names. */
  url: string;
}>();

const { t } = useI18n();
const tip = computed(() => t('settingsModal.models.builtin.routedTip', { url: props.url }));
</script>

<template>
  <!-- pops only through a t-badge Transition at its use, so a page that mounts with the route in place shows it still -->
  <span
    class="inline-flex max-w-[min(100%,22rem)] items-center gap-1 rounded-4xl border border-[color-mix(in_srgb,var(--d-warning-fill)_45%,transparent)] bg-[color-mix(in_srgb,var(--d-warning-fill)_10%,transparent)] px-2 text-11/5 text-(--d-warning-text)"
    :title="tip"
    data-testid="routed-chip"
  >
    <Route
      class="size-3 flex-none"
      aria-hidden="true"
    />
    <span class="truncate">{{ t('settingsModal.models.builtin.routedThrough', { hostPort }) }}</span>
    <span class="sr-only">{{ tip }}</span>
  </span>
</template>
