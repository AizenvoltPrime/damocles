<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown, HardDrive, Package, Upload } from 'lucide-vue-next';
import { Checkbox } from '@/components/ui/checkbox';
import type { OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import { fileSize } from '../../editor/file-size';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';

const props = defineProps<{ request: Extract<OverlayRequest, { kind: 'designExport' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t, locale } = useI18n();
const ids = useId();

const exportable = computed(() => props.request.versions.flatMap((choice) => ('unavailable' in choice ? [] : [choice])));
const latest = computed(() => props.request.versions.at(-1)?.version);
// The latest exportable version; main never asks with none.
const version = ref(exportable.value.at(-1)?.version ?? 0);
const chosen = computed(() => exportable.value.find((choice) => choice.version === version.value));

// Off by default, and offered only when opting in would carry any file of the chosen version.
const includeReferences = ref(false);
const referencesOffered = computed(() => (chosen.value?.referencesSize ?? 0) > 0);

const firstVersion = computed(() => props.request.versions[0]?.version ?? 0);
const carries = computed(() => {
  const choice = chosen.value;
  if (!choice) return '';
  return t('designExport.carries', {
    decisions: t('designExport.decisions', { n: choice.decisions }, choice.decisions),
    screens: t('designExport.screens', { n: choice.screens }, choice.screens),
    history: choice.version === firstVersion.value ? t('designExport.version', { n: choice.version }) : t('designExport.history', { from: firstVersion.value, to: choice.version }),
  });
});

const referencesNote = computed(() => {
  const choice = chosen.value;
  if (!choice || !referencesOffered.value) return t('designExport.noReferences');
  return t('designExport.referencesNote', {
    references: t('designExport.referenceImages', { n: choice.references }, choice.references),
    feedback: t('designExport.markupNotes', { n: choice.feedback }, choice.feedback),
  });
});

const size = computed(() => fileSize((chosen.value?.size ?? 0) + (referencesOffered.value && includeReferences.value ? chosen.value!.referencesSize : 0), locale.value));

function optionLabel(choice: Extract<OverlayRequest, { kind: 'designExport' }>['versions'][number]): string {
  if ('unavailable' in choice) return t('designExport.unavailable', { n: choice.version, reason: choice.unavailable });
  return choice.version === latest.value ? t('designExport.latest', { n: choice.version }) : t('designExport.version', { n: choice.version });
}

const CANCEL = 0;
const buttons = computed((): DialogButton[] => [
  { label: t('designExport.cancel'), variant: 'plain', testId: 'design-export-cancel' },
  { label: t('designExport.go'), variant: 'fill', icon: Upload, testId: 'design-export-go' },
]);

function onChoose(index: number): void {
  if (index === CANCEL) emit('answer', { kind: 'dismissed' });
  else emit('answer', { kind: 'designExport', version: version.value, includeReferences: referencesOffered.value && includeReferences.value });
}
</script>

<template>
  <OverlayDialog
    severity="design"
    role="dialog"
    :icon="Upload"
    :title="t('designExport.title', { title: request.title })"
    :message="t('designExport.description')"
    :buttons="buttons"
    :initial-focus="1"
    :cancel-index="CANCEL"
    test-id="design-export"
    @choose="onChoose"
  >
    <template #controls>
      <div class="mt-2 flex flex-col gap-3">
        <div class="flex flex-col gap-1.5">
          <span
            :id="`${ids}-format`"
            class="text-11 font-medium text-(--d-muted)"
          >{{ t('designExport.format') }}</span>
          <div
            role="group"
            :aria-labelledby="`${ids}-format`"
            class="flex min-h-9 items-center gap-2.5 rounded-9 border border-(--d-border) bg-(--d-bg) py-1.5 ps-2 pe-3 text-12"
          >
            <span
              aria-hidden="true"
              class="d-tone-design flex size-5.5 items-center justify-center rounded-6 bg-(--tone)/16"
            >
              <Package class="size-3" />
            </span>
            <span>{{ t('designExport.bundle') }}</span>
            <span
              dir="ltr"
              class="ms-auto font-mono text-11 text-(--d-faint-text)"
            >.damocles-design</span>
          </div>
        </div>
        <div class="flex flex-col gap-1.5">
          <label
            :for="`${ids}-version`"
            class="text-11 font-medium text-(--d-muted)"
          >{{ t('designExport.versionLabel') }}</label>
          <!-- A native select: its value is the version number, which the journey reads. -->
          <span class="grid items-center">
            <select
              :id="`${ids}-version`"
              v-model="version"
              :aria-describedby="`${ids}-carries`"
              data-testid="design-export-version"
              class="col-start-1 row-start-1 h-8 w-full min-w-0 cursor-pointer appearance-none rounded-9 border border-(--d-border2) bg-(--d-input) ps-3 pe-8 text-12 text-(--d-text) focus-visible:outline-hidden hover:border-(--d-accent-fill) focus-visible:border-(--d-accent-fill)"
            >
              <option
                v-for="choice in [...request.versions].reverse()"
                :key="choice.version"
                :value="choice.version"
                :disabled="'unavailable' in choice"
                class="bg-(--d-card) text-(--d-text)"
              >
                {{ optionLabel(choice) }}
              </option>
            </select>
            <ChevronDown
              aria-hidden="true"
              class="pointer-events-none col-start-1 row-start-1 me-2.5 size-3.5 justify-self-end text-(--d-muted)"
            />
          </span>
          <p
            :id="`${ids}-carries`"
            data-testid="design-export-carries"
            class="m-0 text-11 text-(--d-faint-text)"
          >
            {{ carries }}
          </p>
        </div>
        <!-- Only the control and its label dim; the note says why it is off and keeps its contrast. -->
        <div class="flex items-start gap-2">
          <Checkbox
            :id="`${ids}-references`"
            :checked="referencesOffered && includeReferences"
            :disabled="!referencesOffered"
            :aria-describedby="`${ids}-references-note`"
            data-testid="design-export-references"
            class="mt-0.5 size-3.75 rounded-xs border-(--d-border2) disabled:opacity-(--d-opacity-disabled) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent) [&_svg]:size-2.75"
            @update:checked="includeReferences = $event"
          />
          <span class="flex min-w-0 flex-col gap-0.5">
            <label
              :for="`${ids}-references`"
              class="text-12.5 font-medium"
              :class="referencesOffered ? 'cursor-pointer' : 'opacity-(--d-opacity-disabled)'"
            >{{ t('designExport.includeReferences') }}</label>
            <span
              :id="`${ids}-references-note`"
              class="text-11 text-(--d-muted)"
            >{{ referencesNote }}</span>
          </span>
        </div>
        <p class="m-0 flex items-center gap-1.5 text-11 text-(--d-faint-text)">
          <HardDrive
            aria-hidden="true"
            class="size-3 shrink-0"
          />
          <i18n-t
            keypath="designExport.size"
            scope="global"
            tag="span"
            data-testid="design-export-size"
          >
            <template #size>
              <Transition
                name="t-swap"
                mode="out-in"
              >
                <span
                  :key="size"
                  class="text-(--d-muted) tabular-nums"
                >{{ size }}</span>
              </Transition>
            </template>
          </i18n-t>
        </p>
      </div>
    </template>
  </OverlayDialog>
</template>
