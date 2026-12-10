<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ToolId } from '../../preload/shell-channels';
import { TOOL_LABELS } from './sidebar-section';
import { TOOL_ICONS, type ToolCount } from './tools-dock';

// A dock tab's icon, label and count, drawn alike in the tab and in the strip's measuring copy.
const props = defineProps<{ tool: ToolId; open: boolean; count?: ToolCount | undefined; countId?: string | undefined }>();
const { t } = useI18n();
const icon = computed(() => TOOL_ICONS[props.tool]);
</script>

<template>
  <component
    :is="icon"
    aria-hidden="true"
    class="size-3.25 shrink-0"
  />
  <!-- The sidebar's width (container sb) decides the labels: none below 17rem, the open tab's to 24rem, then every one. -->
  <span
    data-testid="tools-dock-label"
    :class="open ? 'sr-only @min-[17rem]/sb:not-sr-only' : 'sr-only @min-[24rem]/sb:not-sr-only'"
  >{{ t(TOOL_LABELS[tool]) }}</span>
  <template v-if="count !== undefined">
    <span
      aria-hidden="true"
      data-testid="tools-dock-count"
      class="font-mono text-10 font-medium text-(--d-accent-text)"
    >{{ count.value }}</span>
    <!-- Out of the tab's name; its description reads it. -->
    <span
      v-if="countId !== undefined"
      :id="countId"
      hidden
    >{{ count.label }}</span>
  </template>
</template>
