<script setup lang="ts">
import { onMounted, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronLeft } from 'lucide-vue-next';

const props = withDefaults(defineProps<{
  title: string;
  /** The back link's text when it leads somewhere other than the section (a nested page names its parent page). */
  back?: string | undefined;
  /** False when the page reappears from a nested page, which returns focus to its own opener. */
  focusHeading?: boolean;
  /** The header sits in a card with the `card` slot under it, as a llama.cpp router's page shows it. */
  card?: boolean;
}>(), { back: undefined, focusHeading: true, card: false });

const emit = defineEmits<{
  (e: 'back'): void;
}>();

const { t } = useI18n();
const heading = ref<HTMLElement | null>(null);
const headingId = useId();

// A sub-page replaces the section's rows, so focus moves to its heading as it opens (design.md Motion, sub-page row).
onMounted(() => {
  if (props.focusHeading) heading.value?.focus();
});
</script>

<template>
  <div
    class="d-pane-in flex min-w-0 flex-col gap-2"
    data-testid="accounts-sub-page"
  >
    <!-- a link back to the section, so it is not drawn as a settings button -->
    <button
      type="button"
      class="inline-flex w-fit items-center gap-1 rounded-6 px-1 text-12 text-(--d-accent-text) hover:bg-(--d-hover)"
      :aria-label="back === undefined ? t('settingsModal.models.backLabel') : t('settingsModal.models.backTo', { name: back })"
      data-testid="accounts-sub-page-back"
      @click="emit('back')"
    >
      <ChevronLeft
        class="size-3.5"
        aria-hidden="true"
      />{{ back ?? t('settingsModal.models.back') }}
    </button>
    <component
      :is="card ? 'section' : 'div'"
      :class="card ? 'd-rise flex min-w-0 flex-col gap-3 rounded-11 border border-(--d-border2) bg-(--d-card) p-3.5' : 'contents'"
      :aria-labelledby="card ? headingId : undefined"
    >
      <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <slot name="logo" />
        <div class="flex min-w-0 flex-1 flex-col gap-0.5">
          <div class="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <h3
              :id="headingId"
              ref="heading"
              tabindex="-1"
              class="text-15 font-semibold tracking-[-.01em] wrap-anywhere focus-visible:outline-hidden"
            >
              <slot name="title">
                {{ title }}
              </slot>
            </h3>
            <slot name="badge" />
          </div>
          <slot name="meta" />
        </div>
        <slot name="aside" />
      </div>
      <slot name="card" />
    </component>
    <slot />
  </div>
</template>
