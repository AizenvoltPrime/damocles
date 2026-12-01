<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

const props = defineProps<{
  /** A provider's own page: its model rows load, named by the provider, instead of the provider list. */
  provider?: string | undefined;
}>();

const { t } = useI18n();

const text = computed(() => (props.provider === undefined ? t('settingsModal.models.loading') : t('piProvider.models.loading', { provider: props.provider })));
// Provider rows: logo, name and meta, status. Model rows: a small logo, name and chips, actions.
const ROWS: readonly (readonly [string, string])[] = [['w-28', 'w-44'], ['w-24', 'w-36'], ['w-32', 'w-48'], ['w-20', 'w-40']];
const MODEL_ROWS: readonly string[] = ['w-36', 'w-28', 'w-44'];
</script>

<template>
  <div
    role="status"
    aria-busy="true"
    :aria-label="text"
    data-testid="user-models-loading"
  >
    <template v-if="provider === undefined">
      <div
        v-for="([name, meta], index) in ROWS"
        :key="index"
        class="flex items-center gap-3 border-b border-(--d-border) py-3 text-(--d-text)"
        :style="{ '--row': index }"
        aria-hidden="true"
      >
        <span class="d-skeleton-bar size-7 flex-none rounded-8 bg-(--d-hover)" />
        <span class="flex min-w-0 flex-1 flex-col gap-1.5">
          <span
            class="d-skeleton-bar h-2.5 max-w-full rounded-5 bg-(--d-hover)"
            :class="name"
          />
          <span
            class="d-skeleton-bar h-2 max-w-full rounded-5 bg-(--d-hover)"
            :class="meta"
          />
        </span>
        <span class="d-skeleton-bar h-2.5 w-20 rounded-5 bg-(--d-hover)" />
      </div>
    </template>
    <div
      v-else
      class="mt-6 border-t border-(--d-border)"
      aria-hidden="true"
    >
      <div
        v-for="(name, index) in MODEL_ROWS"
        :key="index"
        class="flex items-start gap-2.5 border-b border-(--d-border) py-3 text-(--d-text)"
        :style="{ '--row': index }"
      >
        <span class="d-skeleton-bar size-6 flex-none rounded-6 bg-(--d-hover)" />
        <span class="flex min-w-0 flex-1 flex-col gap-1.5">
          <span
            class="d-skeleton-bar h-2.5 max-w-full rounded-5 bg-(--d-hover)"
            :class="name"
          />
          <span class="flex gap-1">
            <span class="d-skeleton-bar h-2 w-16 rounded-5 bg-(--d-hover)" />
            <span class="d-skeleton-bar h-2 w-12 rounded-5 bg-(--d-hover)" />
          </span>
        </span>
        <span class="d-skeleton-bar h-6 w-12 flex-none rounded-6 bg-(--d-hover)" />
      </div>
    </div>
    <p class="sm-hint mt-3">
      {{ text }}
    </p>
  </div>
</template>
