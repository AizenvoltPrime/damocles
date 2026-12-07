<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { Accessibility, BookOpen, Bug, FlaskConical, MonitorSmartphone, ScrollText } from 'lucide-vue-next';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useDesignStore } from '@/stores/useDesignStore';

const emit = defineEmits<{ pick: [prompt: string] }>();

const { t } = useI18n();
const { workspaceFolders, panelWorkspaceFolderKey, hostCapabilities } = storeToRefs(useSettingsStore());
const { design } = storeToRefs(useDesignStore());

const logoUri = ref('');
onMounted(() => {
  logoUri.value = document.getElementById('app')?.dataset.logoUri ?? '';
});

const project = computed(() => workspaceFolders.value.find((f) => f.key === panelWorkspaceFolderKey.value)?.name);

// A superseded design chat has no composer, and one with design mode off refuses sends.
const designCanSend = computed(() => design.value !== null && design.value.enabled && !design.value.superseded);

const title = computed(() => {
  if (design.value) return t('emptyState.design.title', { title: design.value.title });
  return project.value ? t('emptyState.title', { project: project.value }) : t('emptyState.titleNoProject');
});

const subtitle = computed(() => {
  if (!design.value) return hostCapabilities.value.fileMentionDrop ? t('emptyState.subtitleDrag') : t('emptyState.subtitle');
  if (!design.value.enabled) return t('emptyState.design.off');
  if (design.value.superseded) return undefined;
  return design.value.version === null ? t('emptyState.design.subtitleNoVersion') : t('emptyState.design.subtitle', { version: design.value.version });
});

const suggestions = computed(() => {
  if (design.value) {
    return designCanSend.value
      ? [
          { icon: ScrollText, label: t('emptyState.design.summarize') },
          { icon: Accessibility, label: t('emptyState.design.accessibility') },
          { icon: MonitorSmartphone, label: t('emptyState.design.responsive') },
        ]
      : [];
  }
  return [
    { icon: BookOpen, label: t('emptyState.explain') },
    { icon: Bug, label: t('emptyState.fixBug') },
    { icon: FlaskConical, label: t('emptyState.writeTests') },
  ];
});
</script>

<template>
  <!-- The root is the transcript scope root, so the welcome's hook sits on the column inside it. -->
  <div
    class="chat-column pt-[12vh] pb-8"
    data-theme-scope="transcript"
    data-testid="empty-state"
  >
    <div
      class="flex flex-col items-center gap-3.5 text-center"
      data-block="empty"
    >
      <img
        v-if="logoUri"
        :src="logoUri"
        alt=""
        class="size-14 d-rise drop-shadow-[0_6px_24px_color-mix(in_srgb,var(--d-accent-fill)_35%,transparent)]"
      >
      <h2 class="d-rise [--enter-delay:60ms] text-[1.25rem] font-semibold tracking-[-.015em] text-(--d-text)">
        {{ title }}
      </h2>
      <p
        v-if="subtitle"
        class="max-w-105 d-rise [--enter-delay:110ms] text-pretty text-(--d-muted)"
      >
        {{ subtitle }}
      </p>
      <div
        v-if="suggestions.length > 0"
        class="mt-1 flex flex-wrap justify-center gap-2"
      >
        <button
          v-for="(suggestion, index) in suggestions"
          :key="suggestion.label"
          type="button"
          class="d-press flex items-center gap-1.75 rounded-full border border-(--d-border2) bg-(--d-card) px-3.25 py-2 text-(--d-text) transition-colors hover:border-(--d-accent-fill) hover:text-(--d-accent) d-rise"
          :style="{ animationDelay: `${160 + index * 50}ms` }"
          data-testid="empty-state-suggestion"
          @click="emit('pick', suggestion.label)"
        >
          <component
            :is="suggestion.icon"
            class="size-3.25"
            aria-hidden="true"
          />
          {{ suggestion.label }}
        </button>
      </div>
    </div>
  </div>
</template>
