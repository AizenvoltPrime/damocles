<script setup lang="ts">
import { computed, ref, useId, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { FileCode, FileText, Image, Info, Package, Upload } from 'lucide-vue-next';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { ARTIFACT_EXPORT_DIALOG_FORMATS, type ArtifactExportDialogFormat, type OverlayAnswer, type OverlayRequest } from '../../../preload/overlay-channels';
import { fileSize } from '../../editor/file-size';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';

const props = defineProps<{ request: Extract<OverlayRequest, { kind: 'artifactExport' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t, locale } = useI18n();
const ids = useId();

const FORMATS: Readonly<Record<ArtifactExportDialogFormat, { readonly icon: Component; readonly extension: string }>> = {
  bundle: { icon: Package, extension: '.damocles-artifact' },
  html: { icon: FileCode, extension: '.html' },
  pdf: { icon: FileText, extension: '.pdf' },
  png: { icon: Image, extension: '.png' },
};

const format = ref<ArtifactExportDialogFormat>('bundle');
// Off by default, and only a bundle with something saved carries the saved state.
const includeState = ref(false);
const stateOffered = computed(() => format.value === 'bundle' && props.request.stateBytes !== 0);

function choose(next: unknown): void {
  if (!(ARTIFACT_EXPORT_DIALOG_FORMATS as readonly unknown[]).includes(next)) return;
  format.value = next as ArtifactExportDialogFormat;
  if (next !== 'bundle') includeState.value = false;
}

const stateNote = computed(() => {
  if (format.value !== 'bundle') return t('artifactExport.stateOnlyBundle');
  const bytes = props.request.stateBytes;
  if (bytes === 0) return t('artifactExport.stateNone');
  return bytes === undefined ? t('artifactExport.stateUnknownSize') : t('artifactExport.stateSize', { size: fileSize(bytes, locale.value) });
});

const CANCEL = 0;
const buttons = computed((): DialogButton[] => [
  { label: t('artifactExport.cancel'), variant: 'plain', testId: 'artifact-export-cancel' },
  { label: t(`artifactExport.go.${format.value}`), variant: 'fill', icon: Upload, testId: 'artifact-export-go' },
]);

function onChoose(index: number): void {
  if (index === CANCEL) emit('answer', { kind: 'dismissed' });
  else emit('answer', { kind: 'artifactExport', format: format.value, includeState: stateOffered.value && includeState.value });
}
</script>

<template>
  <OverlayDialog
    severity="artifact"
    role="dialog"
    :icon="Upload"
    :title="t('artifactExport.title', { title: request.title })"
    :message="request.version === undefined ? undefined : t('artifactExport.version', { n: request.version })"
    :buttons="buttons"
    :initial-focus="1"
    :cancel-index="CANCEL"
    test-id="artifact-export"
    @choose="onChoose"
  >
    <template #controls>
      <div class="mt-2 flex flex-col gap-3">
        <RadioGroup
          :model-value="format"
          :aria-labelledby="`${ids}-format`"
          class="flex flex-col gap-1.5"
          data-testid="artifact-export-formats"
          @update:model-value="choose"
        >
          <span
            :id="`${ids}-format`"
            class="mb-0.5 text-11 text-(--d-faint-text)"
          >{{ t('artifactExport.format') }}</span>
          <label
            v-for="value in ARTIFACT_EXPORT_DIALOG_FORMATS"
            :key="value"
            :for="`${ids}-${value}`"
            :data-format="value"
            data-testid="artifact-export-format"
            class="grid cursor-pointer grid-cols-[auto_1.75rem_minmax(0,1fr)] items-center gap-2.5 rounded-9 border px-3 py-2.5 transition-colors duration-150"
            :class="format === value ? 'border-(--d-accent-fill)/55 bg-(--d-accent-soft)' : 'border-(--d-border) bg-(--d-bg) hover:border-(--d-border2)'"
          >
            <RadioGroupItem
              :id="`${ids}-${value}`"
              :value="value"
              :aria-labelledby="`${ids}-${value}-name`"
              :aria-describedby="`${ids}-${value}-desc`"
            />
            <span
              aria-hidden="true"
              class="flex size-7 items-center justify-center rounded-7 bg-(--d-hover) text-(--d-muted)"
            >
              <component
                :is="FORMATS[value].icon"
                class="size-3.5"
              />
            </span>
            <span class="flex min-w-0 flex-col gap-0.5">
              <span class="flex flex-wrap items-baseline gap-2 text-12.5 font-semibold">
                <span :id="`${ids}-${value}-name`">{{ t(`artifactExport.formats.${value}.name`) }}</span>
                <span
                  dir="ltr"
                  class="font-mono text-11 font-normal text-(--d-faint-text)"
                >{{ FORMATS[value].extension }}</span>
              </span>
              <span
                :id="`${ids}-${value}-desc`"
                class="text-11 text-(--d-muted)"
              >{{ t(`artifactExport.formats.${value}.desc`) }}</span>
            </span>
          </label>
        </RadioGroup>
        <div
          data-testid="artifact-export-options"
          :data-off="stateOffered ? undefined : ''"
          class="flex flex-col gap-2 rounded-9 bg-(--d-hover) p-3"
        >
          <div class="flex items-start gap-2">
            <Checkbox
              :id="`${ids}-state`"
              :checked="includeState"
              :disabled="!stateOffered"
              :aria-describedby="`${ids}-state-note`"
              data-testid="artifact-export-state"
              class="mt-0.5 size-3.75 rounded-xs border-(--d-border2) disabled:opacity-(--d-opacity-disabled) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent) [&_svg]:size-2.75"
              @update:checked="includeState = $event"
            />
            <span class="flex min-w-0 flex-col gap-0.5">
              <label
                :for="`${ids}-state`"
                class="text-12.5 font-medium"
                :class="stateOffered ? 'cursor-pointer' : 'opacity-(--d-opacity-disabled)'"
              >{{ t('artifactExport.includeState') }}</label>
              <span
                :id="`${ids}-state-note`"
                data-testid="artifact-export-state-note"
                class="text-11 text-(--d-muted)"
              >{{ stateNote }}</span>
            </span>
          </div>
          <Transition name="t-tuck">
            <p
              v-if="format === 'html'"
              data-testid="artifact-export-html-note"
              class="m-0 flex items-start gap-2 text-11 text-(--d-warning-text)"
            >
              <Info
                aria-hidden="true"
                class="mt-0.5 size-3 shrink-0"
              />{{ t('artifactExport.htmlNote') }}
            </p>
          </Transition>
        </div>
      </div>
    </template>
  </OverlayDialog>
</template>
