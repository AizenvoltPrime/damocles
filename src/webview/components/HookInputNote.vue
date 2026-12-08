<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronRight, Webhook } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import type { ToolCall } from '@shared/types/session';

// A call a PreToolUse hook rewrote, at the foot of its card: the card shows the hook's input, this the model's own.
// `status` is the card badge's: the gate records a rewrite before its later checks, so a refused call carries one too.
const props = defineProps<{ modelInput: Record<string, unknown>; status: ToolCall['status'] }>();

// A failed, stopped or unrecorded call may have ended before it ran, so its note claims neither.
const NOTE_KEYS: Record<ToolCall['status'], string> = {
  pending: 'toolCall.hookInputRuns',
  running: 'toolCall.hookInputRuns',
  awaiting_approval: 'toolCall.hookInputRuns',
  approved: 'toolCall.hookInputRuns',
  completed: 'toolCall.hookInputRan',
  blocked: 'toolCall.hookInputNotRun',
  denied: 'toolCall.hookInputNotRun',
  abandoned: 'toolCall.hookInputNotRun',
  failed: 'toolCall.hookInputChanged',
  cancelled: 'toolCall.hookInputChanged',
  unrecorded: 'toolCall.hookInputChanged',
};

const { t } = useI18n();
const open = ref(false);
const modelText = computed(() => JSON.stringify(props.modelInput, null, 2));
</script>

<template>
  <Collapsible
    v-model:open="open"
    class="border-t border-(--d-border) px-3 py-2 text-xs text-(--d-muted)"
    data-testid="tool-card-hook-input"
    @click.stop
  >
    <p class="m-0 flex items-start gap-2 text-pretty">
      <Webhook
        class="mt-0.5 size-3.25 flex-none text-(--d-faint)"
        aria-hidden="true"
      />
      <span class="min-w-0">{{ t(NOTE_KEYS[status]) }}</span>
    </p>
    <CollapsibleTrigger as-child>
      <Button
        type="button"
        variant="ghost"
        class="mt-1 ml-4 h-auto gap-1 px-1 py-0.5 text-xs font-normal text-(--d-muted) hover:text-(--d-text) [&_svg]:size-3"
        data-testid="tool-card-model-input-toggle"
      >
        <ChevronRight
          class="transition-transform duration-200 ease-out"
          :class="open && 'rotate-90'"
          aria-hidden="true"
        />
        {{ t('toolCall.modelInput') }}
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent>
      <pre
        class="mt-1 ml-5.25 max-h-45 overflow-auto rounded-md bg-(--d-code) px-2 py-1.5 font-mono text-11 wrap-anywhere whitespace-pre-wrap text-(--d-text)"
        data-testid="tool-card-model-input"
      >{{ modelText }}</pre>
    </CollapsibleContent>
  </Collapsible>
</template>
