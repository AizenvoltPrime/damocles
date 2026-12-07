<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { CacheWarmingNotice as CacheWarmingNoticeType } from '@shared/types/session';
import { formatCost } from '@/composables/useTeamFormatting';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { Flame } from 'lucide-vue-next';
import TranscriptNotice from './TranscriptNotice.vue';

const { t, locale } = useI18n();
const { rt } = useLocalizedText();

const props = defineProps<{
  notice: CacheWarmingNoticeType;
}>();

const title = computed(() => (props.notice.note ? t('cacheWarmed.titleNote', { note: rt(props.notice.note) }) : t('cacheWarmed.title')));
</script>

<template>
  <TranscriptNotice
    kind="cache-warming"
    tone="info"
    :icon="Flame"
    :title="title"
  >
    <span>{{ t('cacheWarmed.detail', { cost: formatCost(notice.cost, locale) }) }}</span>
  </TranscriptNotice>
</template>
