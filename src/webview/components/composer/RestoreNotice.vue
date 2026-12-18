<script setup lang="ts">
import { computed, ref, useId, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { AppWindow, CircleAlert, FileText, GitCommitHorizontal, SquareTerminal, Workflow, X } from 'lucide-vue-next';
import type { ChatAttachmentInfo, RestoredAttachmentRefusal } from '@shared/types/chat-attachment';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { focusAfter, refusalHeading, refusalLabel } from './restore-notice';

/**
 * What core refused to re-add when the chat's draft was restored, one dashed chip each with core's reason under it. Core holds
 * the list and republishes it as each chip resolves; the notice leaves with the last chip, a Dismiss, or a send.
 */
const props = defineProps<{
  refusals: readonly RestoredAttachmentRefusal[];
  // the composer holds MAX_PENDING_TERMINAL_ATTACHMENTS, so a Retry would be refused
  full: boolean;
}>();
const emit = defineEmits<{ focusComposer: [] }>();
const { t } = useI18n();
const { rt } = useLocalizedText();
const { postMessage } = usePlatformBridge();

const KIND_ICONS: Record<ChatAttachmentInfo['kind'], Component> = {
  mcpResource: FileText,
  artifact: AppWindow,
  ci: Workflow,
  terminal: SquareTerminal,
  commit: GitCommitHorizontal,
};

const baseId = useId();
const chips = computed(() => props.refusals.map((refusal, index) => {
  const { name, qualifier } = refusalLabel(refusal.attachment, t);
  const attachment = refusal.attachment;
  const reason = refusal.reason
    ? rt(refusal.reason)
    : attachment.kind === 'mcpResource' ? t('restoreNotice.serverRestarted', { server: attachment.server }) : undefined;
  const reattachLabel = refusal.retry === 'reattach' && attachment.kind === 'mcpResource' ? t('restoreNotice.reattach', { name, server: attachment.server }) : undefined;
  return { refusal, name, qualifier, reason, reattachLabel, reasonId: `${baseId}-why-${index}`, tipId: `${baseId}-tip-${index}` };
}));
const heading = computed(() => refusalHeading(props.refusals, t));
const headingId = `${baseId}-heading`;

const root = ref<HTMLElement | null>(null);
// The notice focus last entered, kept while it leaves, so focus on its leaving controls still reads as in the notice.
let focusedNotice: HTMLElement | null = null;
// Where focus last was in the notice: a chip's control (the chip and its place then) or Dismiss (null); undefined once repaired.
let lastFocus: { readonly id: string; readonly index: number } | null | undefined;

function onFocusIn(event: FocusEvent): void {
  focusedNotice = event.currentTarget as HTMLElement;
  const id = (event.target as Element).closest<HTMLElement>('[data-refusal-id]')?.dataset['refusalId'];
  lastFocus = id === undefined ? null : { id, index: props.refusals.findIndex((refusal) => refusal.id === id) };
}

// Focus repair: a control that left with its chip, or with the notice, hands focus on, unless focus is elsewhere (a dialog).
watch(() => props.refusals, (next) => {
  const last = lastFocus;
  if (last === undefined) return;
  if (next.length > 0 && (last === null || next.some((refusal) => refusal.id === last.id))) return;
  lastFocus = undefined;
  const active = document.activeElement;
  if (active !== null && active !== document.body && !focusedNotice?.contains(active)) return;
  const target = last === null ? undefined : focusAfter(next, last.index);
  if (target === undefined) emit('focusComposer');
  else root.value?.querySelector<HTMLElement>(`[data-refusal-id="${CSS.escape(target)}"] button`)?.focus();
}, { flush: 'post' });

function reattach(refusal: RestoredAttachmentRefusal): void {
  const attachment = refusal.attachment;
  if (attachment.kind !== 'mcpResource') return;
  // core binds the server running now and applies the deny rules and the cap, as for the resource picker's own attach
  postMessage({ type: 'attachMcpResource', requestId: crypto.randomUUID(), serverName: attachment.server, uri: attachment.uri, name: attachment.name, ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}) });
}

function retry(refusal: RestoredAttachmentRefusal): void {
  if (props.full) return;
  postMessage({ type: 'retryRestoredAttachment', id: refusal.id });
}

function remove(refusal: RestoredAttachmentRefusal): void {
  postMessage({ type: 'removeRestoredAttachment', id: refusal.id });
}

function dismiss(): void {
  postMessage({ type: 'dismissRestoreNotice' });
}
</script>

<template>
  <Transition name="t-tuck">
    <div
      v-if="refusals.length > 0"
      ref="root"
      role="group"
      :aria-labelledby="headingId"
      data-testid="restore-notice"
      class="mb-2 flex flex-col gap-2 rounded-11 border border-(--d-warning-fill)/35 bg-(--d-warning-fill)/8 px-3 py-2.5"
      @focusin="onFocusIn"
    >
      <div class="flex items-start gap-2 text-12 text-(--d-text)">
        <CircleAlert
          aria-hidden="true"
          class="mt-0.5 size-3.25 shrink-0 text-(--d-warning)"
        />
        <p class="m-0 min-w-0 flex-1 text-pretty">
          <span
            :id="headingId"
            data-testid="restore-notice-heading"
          >{{ heading.heading }}</span>
          <span
            class="block text-11 text-(--d-muted)"
            data-testid="restore-notice-detail"
          >{{ heading.detail }}</span>
        </p>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          class="size-5.5 shrink-0 rounded-md text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3"
          :aria-label="t('restoreNotice.dismiss')"
          :title="t('restoreNotice.dismissTitle')"
          @click="dismiss"
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      <!-- one chip per line in a narrow pane, each reason under its chip; the notice grows rather than scrolls -->
      <div
        role="list"
        :aria-label="t('restoreNotice.listLabel')"
        class="flex flex-wrap items-start gap-x-3 gap-y-2 ps-5.25 @max-[30rem]:flex-col"
      >
        <div
          v-for="chip in chips"
          :key="chip.refusal.id"
          role="listitem"
          :data-refusal-id="chip.refusal.id"
          :data-kind="chip.refusal.attachment.kind"
          :data-failed="chip.refusal.failed ? 'true' : undefined"
          class="flex max-w-full min-w-0 flex-col items-start gap-1"
        >
          <span
            data-testid="restore-chip"
            class="flex h-7 max-w-full min-w-0 items-center gap-1 rounded-full border border-dashed px-0.75 text-12 text-(--d-text)"
            :class="chip.refusal.failed ? 'border-(--d-danger-fill)/60' : 'border-(--d-border2) has-[[data-reattach]:hover]:border-(--d-accent-fill)'"
          >
            <!-- an MCP chip's body is its Re-attach; another chip's is plain text -->
            <Button
              :as="chip.refusal.retry === 'reattach' ? 'button' : 'span'"
              variant="ghost"
              :type="chip.refusal.retry === 'reattach' ? 'button' : undefined"
              :data-reattach="chip.refusal.retry === 'reattach' || undefined"
              :aria-label="chip.reattachLabel"
              :aria-describedby="chip.refusal.retry === 'reattach' && chip.reason !== undefined ? chip.reasonId : undefined"
              class="h-auto min-w-0 justify-start gap-1.5 rounded-full p-0 pe-1 text-12 font-normal text-inherit hover:bg-transparent [&_svg]:size-3"
              :class="chip.refusal.retry === 'reattach' ? 'hover:text-(--d-accent-text)' : 'cursor-default hover:text-inherit'"
              @click="chip.refusal.retry === 'reattach' ? reattach(chip.refusal) : undefined"
            >
              <span
                aria-hidden="true"
                data-testid="restore-chip-icon"
                class="grid size-5.5 shrink-0 place-items-center rounded-full bg-(--d-accent-fill)/16 text-(--d-accent-text)"
              >
                <component :is="KIND_ICONS[chip.refusal.attachment.kind]" />
              </span>
              <span
                class="min-w-0 truncate"
                data-testid="restore-chip-name"
              >{{ chip.name }}</span>
              <span
                class="shrink-0 text-(--d-muted)"
                data-testid="restore-chip-qualifier"
              >{{ chip.qualifier }}</span>
              <span
                v-if="chip.refusal.retry === 'reattach'"
                aria-hidden="true"
                class="flex h-5 shrink-0 items-center rounded-full bg-(--d-accent-fill)/16 px-2 text-11 font-semibold text-(--d-accent-text)"
              >{{ t('restoreNotice.reattachAction') }}</span>
            </Button>
            <!-- aria-disabled keeps a full composer's Retry focusable, so its tooltip is reachable -->
            <Tooltip
              v-if="chip.refusal.retry === 'retry'"
              :disabled="!full"
            >
              <TooltipTrigger as-child>
                <Button
                  type="button"
                  variant="ghost"
                  class="h-5 shrink-0 rounded-full px-2 text-11 font-semibold"
                  :class="full ? 'cursor-not-allowed bg-transparent text-(--d-faint) hover:bg-transparent hover:text-(--d-faint)' : 'bg-(--d-accent-fill)/16 text-(--d-accent-text) hover:bg-(--d-accent-fill)/24 hover:text-(--d-accent-text)'"
                  :aria-label="t('restoreNotice.retry', { name: chip.name })"
                  :aria-disabled="full ? 'true' : undefined"
                  :aria-describedby="[chip.reason !== undefined ? chip.reasonId : '', full ? chip.tipId : ''].filter(Boolean).join(' ') || undefined"
                  @click="retry(chip.refusal)"
                >
                  {{ t('restoreNotice.retryAction') }}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {{ t('restoreNotice.retryFull') }}
              </TooltipContent>
            </Tooltip>
            <span
              v-if="chip.refusal.retry === 'retry' && full"
              :id="chip.tipId"
              class="sr-only"
            >{{ t('restoreNotice.retryFull') }}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              class="size-5 shrink-0 rounded-full text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3"
              :aria-label="t('restoreNotice.remove', { name: chip.name })"
              :aria-describedby="chip.reason !== undefined ? chip.reasonId : undefined"
              @click="remove(chip.refusal)"
            >
              <X aria-hidden="true" />
            </Button>
          </span>
          <p
            v-if="chip.reason !== undefined"
            :id="chip.reasonId"
            class="m-0 max-w-96 ps-1 text-11"
            :class="chip.refusal.failed ? 'text-(--d-danger-text)' : 'text-(--d-muted)'"
          >
            {{ chip.reason }}
          </p>
        </div>
      </div>
    </div>
  </Transition>
</template>
