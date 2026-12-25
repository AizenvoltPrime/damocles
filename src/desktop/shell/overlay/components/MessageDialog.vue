<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { Link, Mail } from 'lucide-vue-next';
import { Checkbox } from '@/components/ui/checkbox';
import type { OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';

// A question main asks (D41): the message heads it, the detail explains, Cancel comes first and answers null. A question with
// no cancelLabel (Save or Don't Save) shows its actions only; Escape and the scrim still cancel it.
const props = defineProps<{ request: Extract<OverlayRequest, { kind: 'message' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();

const cancelButton = computed(() => props.request.cancelLabel !== undefined);
// The index Escape and the scrim choose: the Cancel button, or one past the buttons when there is none.
const cancel = computed(() => (cancelButton.value ? 0 : -1));
const firstAction = computed(() => (cancelButton.value ? 1 : 0));
// The filled button is the main action: the first, or in a danger dialog the last, which is the risky one ("Keep running",
// then "End terminals").
const fillIndex = computed(() => (props.request.severity === 'danger' ? props.request.actions.length - 1 : 0));
// An address asks whether to open it, so the filled button is Cancel, the safe answer.
const cancelFilled = computed(() => props.request.address !== undefined && cancelButton.value);
const buttons = computed((): DialogButton[] => [
  ...(props.request.cancelLabel === undefined ? [] : [{ label: props.request.cancelLabel, variant: cancelFilled.value ? 'fill' as const : 'plain' as const, testId: 'overlay-message-cancel' }]),
  ...props.request.actions.map((label, index): DialogButton => ({ label, variant: !cancelFilled.value && index === fillIndex.value ? 'fill' : 'plain', testId: `overlay-message-action-${index}` })),
]);
const addressId = useId();
const addressIcon = computed(() => {
  const { address } = props.request;
  if (address === undefined) return undefined;
  return address.toLowerCase().startsWith('mailto:') ? Mail : Link;
});
// The box answers with every choice, Cancel included; main applies it only with an action.
const checked = ref(props.request.checkbox?.checked ?? false);
const checkboxId = useId();
function choose(index: number): void {
  const action = index === cancel.value ? null : index - firstAction.value;
  emit('answer', { kind: 'message', action, ...(props.request.checkbox ? { checked: checked.value } : {}) });
}
const initialFocus = computed(() => (props.request.defaultAction === undefined ? Math.max(0, cancel.value) : props.request.defaultAction + firstAction.value));

// Main draws a preview's control characters as Control Pictures (U+2400 to U+2426) or <U+XXXX>. They show as warning chips,
// larger than the text, since the fallback font draws them small and they are what the reader most needs to see.
const CONTROL = /([\u2400-\u2426]|<U\+[0-9A-F]{4,6}>)/;
const previewLines = computed(() => (props.request.preview ?? []).map((line) => line.split(CONTROL).filter((text) => text !== '').map((text) => ({ text, control: CONTROL.test(text) }))));
</script>

<template>
  <OverlayDialog
    :severity="request.severity"
    :icon="addressIcon"
    :scroll-description-id="request.address !== undefined ? addressId : undefined"
    :title-only="request.address !== undefined"
    :title="request.message"
    :message="request.detail"
    :buttons="buttons"
    :initial-focus="initialFocus"
    :cancel-index="cancel"
    test-id="overlay-message"
    @choose="choose"
  >
    <!-- The whole address as it will open: wrapped anywhere, never cut, read left to right in every language; a long one
         scrolls between the title and the buttons. -->
    <template
      v-if="request.address !== undefined"
      #scroll
    >
      <p
        :id="addressId"
        dir="ltr"
        translate="no"
        data-testid="overlay-message-address"
        class="rounded-7 border border-(--d-border2) bg-(--d-input) px-2.5 py-2 text-start font-mono text-12/relaxed wrap-anywhere text-(--d-text) select-text"
        v-text="request.address"
      />
    </template>
    <!-- Main bounded the lines and drew their control characters as visible symbols; they show verbatim, as code. -->
    <div
      v-if="previewLines.length > 0"
      data-testid="overlay-message-preview"
      class="max-h-44 overflow-auto rounded-7 border border-(--d-border) bg-(--d-code) px-2.5 py-2 font-mono text-11.5/relaxed text-(--d-text)"
    >
      <div
        v-for="(line, index) in previewLines"
        :key="index"
        class="min-h-lh"
        :class="request.wrapPreview ? 'whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre'"
      >
        <span
          v-for="(part, partIndex) in line"
          :key="partIndex"
          :class="part.control ? 'mx-px rounded-xs bg-(--d-warning-fill)/15 px-0.5 text-13 leading-none text-(--d-warning-text)' : ''"
          :data-control="part.control ? '' : undefined"
          v-text="part.text"
        />
      </div>
    </div>
    <div
      v-if="request.checkbox"
      class="flex items-center gap-2"
    >
      <Checkbox
        :id="checkboxId"
        :checked="checked"
        data-testid="overlay-message-checkbox"
        class="size-3.75 shrink-0 rounded-xs border-(--d-border2) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent) [&_svg]:size-2.75"
        @update:checked="checked = $event"
      />
      <label
        :for="checkboxId"
        class="cursor-pointer text-12.5"
      >{{ request.checkbox.label }}</label>
    </div>
  </OverlayDialog>
</template>
