<script setup lang="ts">
import { modelInputOf, ranInput } from '@/utils/hook-input';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { AppWindow, Image } from 'lucide-vue-next';
import type { ToolCall } from '@shared/types/session';
import type { ImageBlock } from '@shared/types/content';
import { parseArtifactScreenshotDetails, parseOpenArtifactDetails } from '@shared/artifact-check';
import { TOOL_ARTIFACT_SCREENSHOT } from '@shared/tool-names';
import { visibleText } from '@shared/visible-text';
import { useUIStore } from '@/stores/useUIStore';
import ToolCardFrame from '../ToolCardFrame.vue';
import ToolErrorStrip from '../ToolErrorStrip.vue';
import ToolBlockedReason from '../ToolBlockedReason.vue';
import ToolResultImages from '../ToolResultImages.vue';

// ArtifactScreenshot and OpenArtifact; the screenshot's images stay in the page's result-image cache, fetched by imageCount.
const props = defineProps<{ toolCall: ToolCall }>();
const emit = defineEmits<{ openLightbox: [image: string | ImageBlock] }>();
const { t } = useI18n();
const uiStore = useUIStore();

const SESSION_OWNER = { kind: 'session' } as const;
const INFO_TILE = 'bg-[color-mix(in_srgb,var(--d-info-fill)_15%,transparent)] text-(--d-info-text)';

const isScreenshot = computed(() => props.toolCall.name === TOOL_ARTIFACT_SCREENSHOT);
// Details reach the card only on a result; before it, the card names the artifact as the call did.
const details = computed(() => (props.toolCall.status === 'completed' ? props.toolCall.metadata : undefined));
const screenshot = computed(() => (isScreenshot.value ? parseArtifactScreenshotDetails(details.value) : undefined));
const opened = computed(() => (isScreenshot.value ? undefined : parseOpenArtifactDetails(details.value)));

const arg = computed(() => {
  const title = screenshot.value?.title ?? opened.value?.title;
  if (title !== undefined) return visibleText(title);
  const named = ranInput(props.toolCall)['artifact'];
  return typeof named === 'string' ? visibleText(named) : undefined;
});

// One caption per image, in the result's image order: one image per width.
const captions = computed(() => (screenshot.value?.widths ?? []).map((width) => (screenshot.value?.version === undefined
  ? t('artifacts.screenshot.size', { width: width.width, height: width.cssHeight })
  : t('artifacts.screenshot.sizeVersion', { width: width.width, height: width.cssHeight, n: screenshot.value.version }))));
const sizes = computed(() => (screenshot.value?.widths ?? []).map((width) => ({ width: width.width, height: width.cssHeight })));
const imageCount = computed(() => props.toolCall.imageCount ?? 0);
</script>

<template>
  <ToolCardFrame
    :tool="toolCall.name"
    :icon="isScreenshot ? Image : AppWindow"
    :name="toolCall.name"
    :arg="arg"
    :status="toolCall.status"
    :tile-class="INFO_TILE"
    expandable
    :duration-ms="toolCall.durationMs"
    status-note
    :abandon-reason="toolCall.abandonReason"
    :model-input="modelInputOf(toolCall)"
    data-testid="artifact-tool-card"
    @expand="uiStore.expandTool(toolCall.id, 'session')"
  >
    <div
      v-if="screenshot && imageCount > 0"
      class="flex flex-wrap items-end gap-3 border-t border-(--d-border) px-3 pt-2.5 pb-3"
      data-testid="artifact-screenshot"
      @click.stop
    >
      <ToolResultImages
        :tool="toolCall"
        :owner="SESSION_OWNER"
        :captions="captions"
        :sizes="sizes"
        @open="emit('openLightbox', $event)"
      />
      <span class="text-11 text-(--d-faint-text)">{{ t('artifacts.screenshot.sent', imageCount) }}</span>
    </div>
    <ToolErrorStrip
      v-if="toolCall.status === 'failed' && toolCall.errorMessage"
      :message="toolCall.errorMessage"
    />
    <ToolBlockedReason
      v-else-if="toolCall.status === 'blocked' && toolCall.feedback"
      :reason="toolCall.feedback"
      data-testid="tool-card-blocked-reason"
    />
    <div
      v-if="toolCall.status === 'running'"
      class="d-sweep-bar h-0.5 bg-(--d-hover) [--tone:var(--d-info-fill)]"
      aria-hidden="true"
    />
  </ToolCardFrame>
</template>
