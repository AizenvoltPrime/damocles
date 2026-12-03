<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { storeToRefs } from 'pinia';
import { Users } from 'lucide-vue-next';
import { useTeamStore } from '@/stores/useTeamStore';

const { t } = useI18n();

const teamStore = useTeamStore();
const { activeTeamCount } = storeToRefs(teamStore);

function openFirstActive(): void {
  const firstActive = teamStore.activeTeams[0];
  if (firstActive) {
    teamStore.openOverlay(firstActive.teamId);
  }
}
</script>

<template>
  <!-- Hover draws an inset ring, never a border, which would make the pill taller than the status strip's box (ComposerStatusStrip.vue). -->
  <button
    v-if="activeTeamCount > 0"
    type="button"
    class="flex shrink-0 items-center gap-1.25 rounded-full bg-(--d-accent-soft) px-2 py-0.5 text-(--d-accent-text) ring-1 ring-transparent ring-inset transition-[color,background-color,box-shadow] hover:ring-(--d-accent-fill)"
    data-testid="composer-team"
    @click="openFirstActive"
  >
    <Users
      class="size-2.75 d-pulsing"
      aria-hidden="true"
    />
    <span class="@max-[43rem]:sr-only">{{ t('team.indicator.label', { n: activeTeamCount }) }}</span>
  </button>
</template>
