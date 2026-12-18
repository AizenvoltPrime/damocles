<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { AppWindow, CircleAlert, Info, LoaderCircle, StarOff, Trash2 } from 'lucide-vue-next';
import { Checkbox } from '@/components/ui/checkbox';
import type { OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';

const props = defineProps<{ request: Extract<OverlayRequest, { kind: 'confirm' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();

// The option's box starts unchecked and answers with every choice, Cancel, Escape and the scrim included.
const checked = ref(false);
const optionId = useId();
const noteId = `${optionId}-note`;
const detailLabelId = `${optionId}-detail`;

// A destructive confirmation focuses Cancel first, so Enter alone never confirms it.
const CANCEL = 0;
const buttons = computed((): DialogButton[] => [
  { label: props.request.cancelLabel, variant: 'plain', testId: 'overlay-confirm-cancel' },
  {
    label: props.request.option && checked.value ? props.request.option.checkedConfirmLabel : props.request.confirmLabel,
    variant: 'fill',
    testId: 'overlay-confirm-accept',
    ...(props.request.acceptIcon === 'unstar' ? { icon: StarOff } : props.request.danger ? { icon: Trash2 } : {}),
  },
]);

function choose(index: number): void {
  emit('answer', { kind: 'confirm', confirmed: index !== CANCEL, ...(props.request.option ? { checked: checked.value } : {}) });
}
</script>

<template>
  <OverlayDialog
    :severity="request.danger ? 'danger' : 'info'"
    :title="request.title"
    :message="request.message"
    :buttons="buttons"
    :initial-focus="request.danger ? CANCEL : 1"
    :cancel-index="CANCEL"
    test-id="overlay-confirm"
    @choose="choose"
  >
    <div
      v-if="request.detail || request.warning"
      class="rounded-9 bg-(--d-hover) px-3 py-2.5"
    >
      <template v-if="request.detail">
        <div
          :id="detailLabelId"
          class="mb-0.75 text-11 text-(--d-faint-text)"
        >
          {{ request.detail.label }}
        </div>
        <ul
          v-if="'lines' in request.detail"
          data-testid="overlay-confirm-detail-lines"
          :aria-labelledby="detailLabelId"
          class="max-h-40 list-disc overflow-y-auto ps-4 text-13 wrap-break-word"
        >
          <li
            v-for="(line, index) in request.detail.lines"
            :key="index"
          >
            {{ line }}
          </li>
        </ul>
        <div
          v-else
          class="max-h-40 overflow-y-auto text-13 wrap-break-word whitespace-pre-wrap"
        >
          {{ request.detail.text }}
        </div>
      </template>
      <p
        v-if="request.warning"
        data-testid="overlay-confirm-warning"
        class="flex items-center gap-1.5 text-11.5 text-(--d-warning-text)"
        :class="request.detail ? 'mt-1.5' : ''"
      >
        <LoaderCircle
          v-if="request.warning.running"
          aria-hidden="true"
          class="size-2.75 shrink-0 d-spinning"
        />
        <CircleAlert
          v-else
          aria-hidden="true"
          class="size-2.75 shrink-0"
        />
        {{ request.warning.text }}
      </p>
    </div>
    <div
      v-if="request.option"
      data-testid="overlay-confirm-option"
      :data-checked="checked || undefined"
      class="group/option flex flex-col gap-2"
    >
      <div class="flex items-center gap-2">
        <Checkbox
          :id="optionId"
          :checked="checked"
          :aria-describedby="checked ? undefined : noteId"
          data-testid="overlay-confirm-checkbox"
          class="size-3.75 shrink-0 rounded-xs border-(--d-border2) [&_svg]:size-2.75"
          :class="request.danger
            ? 'data-[state=checked]:border-(--d-danger-fill) data-[state=checked]:bg-(--d-danger-fill) data-[state=checked]:text-(--d-on-danger)'
            : 'data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent)'"
          @update:checked="checked = $event"
        />
        <label
          :for="optionId"
          class="cursor-pointer text-12.5 font-medium"
        >{{ request.option.label }}</label>
      </div>
      <ul
        v-if="request.option.lines.length > 0"
        data-testid="overlay-confirm-lines"
        class="ms-5.75 flex max-h-40 flex-col overflow-y-auto rounded-9 border border-(--d-border) bg-(--d-bg) p-1"
      >
        <li
          v-for="(line, index) in request.option.lines"
          :key="index"
          class="flex min-w-0 items-center gap-2 px-1.5 py-1.25 text-12 not-first:border-t not-first:border-(--d-border)"
        >
          <span
            aria-hidden="true"
            class="flex size-4.5 shrink-0 items-center justify-center rounded-5 bg-(--d-info-fill)/15 text-(--d-info) transition-colors duration-200 ease-out group-data-checked/option:bg-(--d-danger-fill)/15 group-data-checked/option:text-(--d-danger-text)"
          >
            <AppWindow class="size-2.75" />
          </span>
          <span class="min-w-0 truncate transition-colors duration-200 ease-out group-data-checked/option:text-(--d-muted) group-data-checked/option:line-through">{{ line }}</span>
        </li>
      </ul>
      <Transition name="t-tuck">
        <p
          v-if="!checked"
          :id="noteId"
          data-testid="overlay-confirm-note"
          class="ms-5.75 flex items-start gap-1.5 text-11/relaxed text-(--d-muted)"
        >
          <Info
            aria-hidden="true"
            class="mt-0.5 size-2.75 shrink-0"
          />{{ request.option.uncheckedNote }}
        </p>
      </Transition>
    </div>
  </OverlayDialog>
</template>
