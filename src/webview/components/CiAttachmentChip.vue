<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Workflow, X } from "lucide-vue-next";
import type { CiAttachmentInfo } from "@shared/types/chat-attachment";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HOVER_CLOSE_MS, HOVER_OPEN_MS, useHoverPreview } from "@/composables/useHoverPreview";
import { ciAttachmentLabel, ciAttachmentName, ciAttachmentState } from "@/utils/chat-attachment-label";

// CI the job list or a job log tab attached to a message: a chip naming the pipeline or job and its state that previews the
// end of what it holds on hover or click, removable while it waits in the composer. Its pop-in and exit are the attachment strip's.
const props = defineProps<{ attachment: CiAttachmentInfo; removable?: boolean }>();
const emit = defineEmits<{ remove: [id: string] }>();
const { t, te, locale } = useI18n();

const { open, schedule, onTriggerPress, onOpenChange, onOpenAutoFocus } = useHoverPreview();

const label = computed(() => ciAttachmentLabel(props.attachment, t, te));
const name = computed(() => ciAttachmentName(props.attachment, t));
const state = computed(() => ciAttachmentState(props.attachment, t, te));
const details = computed(() => [props.attachment.serverName, props.attachment.ref ?? ""].filter((part) => part !== "").join(" · "));
const shownLines = computed(() => (props.attachment.preview === "" ? 0 : props.attachment.preview.split("\n").length));
const omitted = computed(() => {
  const n = props.attachment.omittedLines.toLocaleString(locale.value);
  return props.attachment.omittedAtLeast ? t("ciAttachment.omittedAtLeast", { n }) : t("ciAttachment.omitted", { n }, props.attachment.omittedLines);
});
// a job holds the end of its log, a pipeline its jobs' lines
const isJob = computed(() => props.attachment.job !== undefined);
const region = computed(() => t(isJob.value ? "ciAttachment.previewRegionJob" : "ciAttachment.previewRegionPipeline", { name: name.value }));
const TONES: Partial<Record<CiAttachmentInfo["state"], string>> = { failed: "d-tone-danger", passed: "d-tone-success", running: "d-tone-accent" };
const tone = computed(() => TONES[props.attachment.state] ?? "d-tone-info");
</script>

<template>
  <div
    class="ci-attachment-chip group/chip inline-flex h-7 max-w-full min-w-0 items-center rounded-full border border-(--d-border2) bg-(--d-card) text-xs text-(--d-text) transition-colors hover:border-(--d-accent-fill)"
    data-testid="ci-attachment-chip"
    :data-attachment-id="attachment.id"
    :data-state="attachment.state"
  >
    <Popover
      :open="open"
      @update:open="onOpenChange"
    >
      <PopoverTrigger as-child>
        <Button
          variant="ghost"
          class="d-press h-full min-w-0 gap-1.5 rounded-full py-0 ps-0.75 hover:bg-transparent hover:text-(--d-text)"
          :class="removable ? 'pe-1' : 'pe-2.5'"
          :title="label"
          :aria-label="t('ciAttachment.preview', { label })"
          data-testid="ci-attachment-preview-button"
          @pointerenter="schedule(true, HOVER_OPEN_MS)"
          @pointerleave="schedule(false, HOVER_CLOSE_MS)"
          @pointerdown="onTriggerPress"
          @keydown="onTriggerPress"
        >
          <span
            class="flex size-5.5 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--tone)_16%,transparent)]"
            :class="tone"
            aria-hidden="true"
          >
            <Workflow class="size-3" />
          </span>
          <span
            class="max-w-60 min-w-0 truncate"
            aria-hidden="true"
            data-testid="ci-attachment-name"
          >{{ name }}</span>
          <span
            class="shrink-0 text-(--d-muted)"
            aria-hidden="true"
            data-testid="ci-attachment-state"
          >{{ state }}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        class="w-lg max-w-[calc(100vw-2rem)] border-(--d-border2) bg-(--d-card) p-0 text-(--d-text)"
        data-testid="ci-attachment-preview"
        @open-auto-focus="onOpenAutoFocus"
        @pointerenter="schedule(true, 0)"
        @pointerleave="schedule(false, HOVER_CLOSE_MS)"
      >
        <div class="flex items-start gap-2 border-b border-(--d-border) px-3 py-2">
          <Workflow
            class="mt-0.5 size-3.5 shrink-0 text-(--d-muted)"
            aria-hidden="true"
          />
          <div class="min-w-0 flex-1">
            <p class="line-clamp-2 text-11.5 wrap-break-word text-(--d-text)">
              {{ label }}
            </p>
            <p
              v-if="details"
              class="mt-0.5 text-11 text-(--d-muted)"
              data-testid="ci-attachment-details"
            >
              {{ details }}
            </p>
          </div>
        </div>
        <p
          v-if="attachment.omittedLines > 0"
          class="border-b border-(--d-border) px-3 py-1 text-10.5 text-(--d-faint)"
        >
          {{ omitted }}
        </p>
        <p
          v-if="shownLines < attachment.lineCount"
          class="border-b border-(--d-border) px-3 py-1 text-10.5 text-(--d-faint)"
        >
          {{ t("ciAttachment.previewTail", { n: shownLines }, shownLines) }}
        </p>
        <!-- A plain-text pre with native scrolling: its height follows the text up to the cap, which ScrollArea cannot size. -->
        <pre
          tabindex="0"
          :aria-label="region"
          class="max-h-60 overflow-auto px-3 py-2 font-mono text-11/normal whitespace-pre text-(--d-text) focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-inset"
          data-testid="ci-attachment-preview-text"
        >{{ attachment.preview || t(isJob ? "ciAttachment.emptyJob" : "ciAttachment.emptyPipeline") }}</pre>
      </PopoverContent>
    </Popover>
    <Button
      v-if="removable"
      variant="ghost"
      size="icon"
      class="d-press me-0.75 size-5 shrink-0 rounded-full text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3"
      :aria-label="t('ciAttachment.remove', { label })"
      :title="t('ciAttachment.removeTitle')"
      data-testid="ci-attachment-remove"
      @click="emit('remove', attachment.id)"
    >
      <X aria-hidden="true" />
    </Button>
  </div>
</template>
