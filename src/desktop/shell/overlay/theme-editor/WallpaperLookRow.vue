<script setup lang="ts">
import { computed, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { AlertTriangle, Check, Copy } from 'lucide-vue-next';
import SettingSlider from '@/components/settings/controls/SettingSlider.vue';
import { Button } from '@/components/ui/button';
import { isHeaderPanel } from '@shared/themes/limits';
import type { Panel, PanelLook } from '@shared/themes/schema';
import { DIM_RANGE } from '@shared/themes/wallpapers';
import { useEditorFormat } from './format';
import type { LookChange } from './wallpaper-edits';

// One panel's look over its wallpaper in the Wallpapers section: its dim, blur and header dim, how its plain and header text
// read and how many text colors Advanced overrides hold below them, and in a span the action that copies this look to every
// spanned panel.
export interface Reading { readonly ok: boolean; readonly text: string }
const props = defineProps<{
  panel: Panel;
  look: PanelLook;
  maxBlur: number;
  readOnly: boolean;
  reading?: Reading | undefined;
  // how many faint or colored text colors Advanced overrides hold below plain text over the image (shortTexts)
  textShort?: number | undefined;
  headerReading?: Reading | undefined;
  applyAll: boolean;
  // the panel shows its own image, so this look under the spanning image waits until that image is removed
  ownImage?: boolean;
}>();
const emit = defineEmits<{ change: [change: LookChange]; applyAll: []; removeOwn: [] }>();
const { t } = useI18n();
const format = useEditorFormat();
const headingId = useId();
const applyId = useId();
const notesId = useId();
const headerNoteId = useId();

const name = computed(() => t(`themeEditor.wallpapers.panels.${props.panel}`));
const percent = (value: number): string => format.percent(Math.round(value * 100) / 100);
const pixels = (value: number): string => t('themeEditor.units.value', { n: format.number(value), unit: 'px' });
const headerPercent = (value: number): string => (value === 0 ? t('themeEditor.wallpapers.looks.headerOff') : percent(value));
const hasHeader = computed(() => isHeaderPanel(props.panel));
// `about` names the slider each note describes
const readings = computed(() => [
  ...(props.reading ? [{ reading: props.reading, testId: 'wallpaper-readability', about: 'dim' as const }] : []),
  ...(props.textShort ? [{ reading: { ok: false, text: t('themeEditor.wallpapers.looks.textShort', { count: props.textShort }, props.textShort) }, testId: 'wallpaper-text-short', about: 'dim' as const }] : []),
  ...(props.headerReading ? [{ reading: props.headerReading, testId: 'wallpaper-header-readability', about: 'header' as const }] : []),
].map((line) => ({ ...line, id: `${notesId}-${line.testId}` })));
const describedBy = (about: 'dim' | 'header', ...always: string[]): string | undefined => {
  const ids = [...always, ...readings.value.filter((line) => line.about === about).map((line) => line.id)];
  return ids.length > 0 ? ids.join(' ') : undefined;
};
function change(next: LookChange): void {
  if (!props.readOnly) emit('change', next);
}
function applyToAll(): void {
  if (!props.readOnly) emit('applyAll');
}
function removeOwn(): void {
  if (!props.readOnly) emit('removeOwn');
}
</script>

<template>
  <li class="@container/row min-w-0">
    <div
      role="group"
      :aria-labelledby="headingId"
      class="flex min-w-0 flex-col gap-2 rounded-8 border border-(--d-border2) p-2.5"
      :data-panel="panel"
      data-testid="wallpaper-look-row"
    >
      <span
        :id="headingId"
        class="text-12 font-medium"
      >{{ name }}</span>
      <p
        v-if="ownImage"
        class="text-11 text-(--d-muted)"
      >
        {{ t('themeEditor.wallpapers.looks.ownImage', { panel: name }) }}{{ ' ' }}<Button
          type="button"
          variant="link"
          class="h-auto p-0 text-11 font-normal whitespace-normal underline"
          :disabled="readOnly"
          :aria-label="t('themeEditor.wallpapers.looks.removeOwnLabel', { panel: name })"
          data-testid="wallpaper-remove-own"
          @click="removeOwn"
        >
          {{ t('themeEditor.wallpapers.looks.removeOwn') }}
        </Button>
      </p>
      <div class="grid min-w-0 grid-cols-1 gap-x-4 gap-y-2 @min-[28rem]/row:grid-cols-2">
        <div class="flex min-w-0 flex-col gap-1">
          <span class="text-11.5 text-(--d-muted)">{{ t('themeEditor.wallpapers.dim') }}</span>
          <SettingSlider
            :model-value="look.dim"
            :min="DIM_RANGE.min"
            :max="DIM_RANGE.max"
            class="max-w-full"
            :step="0.05"
            :label="t('themeEditor.wallpapers.looks.dim', { panel: name })"
            :format="percent"
            :disabled="readOnly"
            :described-by="describedBy('dim')"
            live
            @update:model-value="(value: number) => change({ dim: Math.round(value * 100) / 100 })"
          />
        </div>
        <div class="flex min-w-0 flex-col gap-1">
          <span class="text-11.5 text-(--d-muted)">{{ t('themeEditor.wallpapers.blur') }}</span>
          <SettingSlider
            :model-value="Math.min(look.blur, maxBlur)"
            :min="0"
            :max="maxBlur"
            class="max-w-full"
            :step="1"
            :label="t('themeEditor.wallpapers.looks.blur', { panel: name })"
            :format="pixels"
            :disabled="readOnly"
            live
            @update:model-value="(value: number) => change({ blur: value })"
          />
        </div>
        <div
          v-if="hasHeader"
          class="flex min-w-0 flex-col gap-1"
        >
          <span class="text-11.5 text-(--d-muted)">{{ t('themeEditor.wallpapers.looks.headerDim') }}</span>
          <SettingSlider
            :model-value="look.headerDim ?? 0"
            :min="DIM_RANGE.min"
            :max="DIM_RANGE.max"
            class="max-w-full"
            :step="0.05"
            :label="t('themeEditor.wallpapers.looks.headerDimLabel', { panel: name })"
            :format="headerPercent"
            :disabled="readOnly"
            :described-by="describedBy('header', headerNoteId)"
            live
            @update:model-value="(value: number) => change({ headerDim: Math.round(value * 100) / 100 })"
          />
        </div>
      </div>
      <p
        v-if="hasHeader"
        :id="headerNoteId"
        class="text-11 text-(--d-muted)"
      >
        {{ t('themeEditor.wallpapers.looks.headerNote', { panel: name }) }}
      </p>
      <!-- one live region mounted with the row, so a note that joins it is announced; the negative margin takes back the gap while it is empty -->
      <div
        aria-live="polite"
        class="flex flex-col gap-2 empty:-mt-2"
        data-testid="wallpaper-row-notes"
      >
        <p
          v-for="line in readings"
          :id="line.id"
          :key="line.testId"
          class="flex items-start gap-2 rounded-8 px-2 py-1.5 text-11.5"
          :class="line.reading.ok ? 'bg-(--d-success-fill)/10 text-(--d-success-text)' : 'bg-(--d-warning-fill)/10 text-(--d-warning-text)'"
          :data-testid="line.testId"
        >
          <component
            :is="line.reading.ok ? Check : AlertTriangle"
            class="mt-0.5 size-3.5 flex-none"
            aria-hidden="true"
          />
          <span class="min-w-0">{{ line.reading.text }}</span>
        </p>
      </div>
      <template v-if="applyAll">
        <Button
          type="button"
          variant="outline"
          size="sm"
          class="h-auto max-w-full self-start px-2 py-1 text-11.5 whitespace-normal [&_svg]:size-3"
          :disabled="readOnly"
          :aria-describedby="applyId"
          data-testid="wallpaper-apply-all"
          @click="applyToAll"
        >
          <Copy aria-hidden="true" />{{ t('themeEditor.wallpapers.looks.applyAll') }}
        </Button>
        <span
          :id="applyId"
          class="sr-only"
        >{{ t('themeEditor.wallpapers.looks.applyAllLabel', { panel: name }) }}</span>
      </template>
    </div>
  </li>
</template>
