<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { AppWindow, X } from 'lucide-vue-next';
import type { ArtifactAttachmentInfo } from '@shared/types/chat-attachment';
import { Button } from '@/components/ui/button';

// An artifact attached to a message: core reads its page and saved state when the message is sent. Removable while it
// waits in the composer.
defineProps<{ attachment: ArtifactAttachmentInfo; removable?: boolean }>();
const emit = defineEmits<{ remove: [id: string] }>();
const { t } = useI18n();
</script>

<template>
  <div
    class="inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full border border-(--d-border2) bg-(--d-card) ps-0.75 text-xs text-(--d-text) transition-colors hover:border-(--d-info-fill)"
    :class="removable ? 'pe-0.75' : 'pe-2.5'"
    :title="attachment.title"
    data-testid="artifact-attachment-chip"
    :data-attachment-id="attachment.id"
  >
    <span
      class="d-tone-info flex size-5.5 shrink-0 items-center justify-center rounded-full bg-(--tone)/16"
      aria-hidden="true"
    >
      <AppWindow class="size-3" />
    </span>
    <span class="max-w-60 min-w-0 truncate">{{ attachment.title }}</span>{{ ' ' }}<span
      v-if="attachment.version !== undefined"
      class="shrink-0 font-mono text-11 text-(--d-muted) tabular-nums"
      data-testid="artifact-attachment-version"
    >v{{ attachment.version }}</span>
    <Button
      v-if="removable"
      variant="ghost"
      size="icon"
      class="d-press size-5 shrink-0 rounded-full text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3"
      :aria-label="t('artifacts.chip.remove', { title: attachment.title })"
      :title="t('artifacts.chip.removeTitle')"
      data-testid="artifact-attachment-remove"
      @click="emit('remove', attachment.id)"
    >
      <X aria-hidden="true" />
    </Button>
  </div>
</template>
