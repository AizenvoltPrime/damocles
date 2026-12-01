<script setup lang="ts">
import { computed, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { Cpu, KeyRound, Layers, Lock } from 'lucide-vue-next';
import type { ControlFileBlock } from '@shared/types/permissions';
import { Button } from '@/components/ui/button';
import { renderText } from '@/composables/useLocalizedText';
import { useOpenSettings } from '@/composables/useOpenSettings';

// Why the gate refused a call on a control file (ControlFileBlock), at the foot of its tool card.
const props = defineProps<{ block: ControlFileBlock }>();

const { t } = useI18n();
const openSettings = useOpenSettings();

const ICONS: Record<ControlFileBlock['kind'], Component> = { credential: KeyRound, model: Cpu, state: Layers, authority: Lock };
const icon = computed(() => ICONS[props.block.kind]);

function openModels(): void {
  openSettings('accounts');
}
</script>

<template>
  <p
    class="m-0 flex items-start gap-2 border-t border-(--d-border) px-3 py-2 text-xs text-pretty text-(--d-text)"
    :data-kind="block.kind"
    data-testid="tool-card-control-file-block"
  >
    <component
      :is="icon"
      class="mt-0.5 size-3.25 flex-none text-(--d-danger-text)"
      aria-hidden="true"
    />
    <span class="min-w-0">
      {{ renderText(block.reason) }}
      <Button
        v-if="block.kind === 'model'"
        type="button"
        variant="link"
        class="h-auto p-0 align-baseline text-xs whitespace-normal text-(--d-accent-text)"
        data-testid="tool-card-open-models"
        @click.stop="openModels"
      >{{ t('toolCall.openModelsAndAccounts') }}</Button>
    </span>
  </p>
</template>
