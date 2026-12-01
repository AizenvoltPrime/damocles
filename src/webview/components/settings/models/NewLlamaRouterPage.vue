<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import SubPageShell from './SubPageShell.vue';
import EndpointLogo from './EndpointLogo.vue';
import LlamaRouterForm from './LlamaRouterForm.vue';
import { useSettingsLeaveScope } from '../leave-guard';

// Adding a llama.cpp router: the router page's Edit form alone; its page opens once core lists it.
const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'saved', providerId: string): void;
}>();

const { t } = useI18n();
const leavePage = useSettingsLeaveScope();
</script>

<template>
  <SubPageShell
    :title="t('settingsModal.models.chooser.llamaRouterTitle')"
    card
    @back="leavePage(() => emit('back'))"
  >
    <template #logo>
      <span class="flex size-10 flex-none items-center justify-center rounded-10 border border-(--d-border) bg-(--d-panel) *:size-5">
        <EndpointLogo
          preset="llamacpp"
          provider="llamacpp"
        />
      </span>
    </template>
    <template #meta>
      <p class="max-w-[40rem] text-12 text-pretty text-(--d-muted)">
        {{ t('settingsModal.models.chooser.llamaRouterDesc') }}
      </p>
    </template>
    <template #card>
      <div class="border-t border-(--d-border) pt-3">
        <LlamaRouterForm @saved="(providerId: string) => emit('saved', providerId)" />
      </div>
    </template>
  </SubPageShell>
</template>
