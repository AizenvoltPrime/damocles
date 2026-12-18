<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { FocusOutsideEvent, PointerDownOutsideEvent } from 'reka-ui';
import { Check, Pipette } from 'lucide-vue-next';
import { ColorPicker } from '@/components/ui/color-picker';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { canonicalHexColor, hexColorParts, type HexColor } from '@shared/hex-color';
import { canonicalHostColor, type CustomHostColor } from '@shared/host-colors';
import { TAG_TONES, isTagTone, tagColorLook, type TagColor } from '@shared/tag-colors';
import { hueToken } from '@shared/themes/tokens';
import { TONE_HUES } from '@shared/tone-hues';
import { THEME_PALETTES } from '../../../theme-palettes';
import { hostAppearance } from '../../host-appearance';

/**
 * The tag palette as a radiogroup named by hue, then Custom, whose popover holds the ColorPicker. `shown` is checked; `picked`
 * is the user's own pick, which the swatches and the picker set, and which an Escape out of the picker restores to what it was
 * when the picker opened. locked: no pick is taken. transparentNote: what the picker says at 0% opacity, which picks nothing.
 */
const props = defineProps<{
  shown: TagColor;
  locked?: boolean;
  labelledby: string;
  describedby?: string | undefined;
  transparentNote: string;
}>();
const picked = defineModel<TagColor | undefined>('picked');
// the custom popover is open, which takes Escape first
const pickerOpen = defineModel<boolean>('pickerOpen', { default: false });
const { t } = useI18n();

// The pick as set here, ahead of the parent's props, which follow on its next render; `shown` is the pick unless locked.
let pickNow = picked.value;
watch(picked, (color) => (pickNow = color));
function setPicked(color: TagColor | undefined): void {
  pickNow = color;
  picked.value = color;
}
const shownNow = (): TagColor => (!props.locked && pickNow !== undefined ? pickNow : props.shown);

function pick(color: TagColor): void {
  if (!props.locked) setPicked(color);
}
const CUSTOM = TAG_TONES.length;
const checkedIndex = computed(() => (isTagTone(props.shown) ? TAG_TONES.indexOf(props.shown) : CUSTOM));
const custom = computed((): CustomHostColor | undefined => (isTagTone(props.shown) ? undefined : props.shown));
const customLook = computed(() => custom.value && tagColorLook(custom.value));
const customHintId = useId();
const customValue = computed(() => {
  const color = custom.value;
  return color ? t('overlay.tagColor.customValue', { hex: color.slice(0, 7), opacity: Math.round(hexColorParts(color).alpha * 100) }) : undefined;
});

// The color Custom checks when arrowed onto: the last custom color shown, else the one its picker starts from.
let lastCustom: CustomHostColor | undefined;
watch(custom, (color) => {
  if (color) lastCustom = color;
}, { immediate: true });

// An arrow moves the focus and the check together, so the checked radio stays the group's one tab stop; Enter, Space or a click
// on Custom opens its popover.
function onSwatchKeydown(event: KeyboardEvent, index: number): void {
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
  if (step === 0) return;
  event.preventDefault();
  const next = (index + step + CUSTOM + 1) % (CUSTOM + 1);
  const group = (event.currentTarget as HTMLElement | null)?.parentElement;
  const color = TAG_TONES[next] ?? lastCustom ?? canonicalHostColor(startColor());
  if (color) pick(color);
  void nextTick(() => group?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus());
}

// The popover edits the pick: a commit or a close takes the draft, Escape restores the pick it opened on. Zero opacity is no color.
const customSwatch = ref<HTMLElement | null>(null);
const pickerDraft = ref<HexColor>();
let pickedBefore: TagColor | undefined;
let pickerEscaped = false;
let pickerLeftOutside = false;
const pickerTransparent = computed(() => pickerDraft.value !== undefined && hexColorParts(pickerDraft.value).alpha === 0);

// A tone starts from its hue's built-in value of the shown kind; the theme's tuning of it may differ.
function startColor(): HexColor {
  const color = shownNow();
  if (!isTagTone(color)) return color;
  const start = canonicalHexColor(THEME_PALETTES[hostAppearance().kind][hueToken(TONE_HUES[color])] ?? '');
  if (!start) throw new Error(`The ${color} tone is not a hex color in the palette`);
  return start;
}

function openPicker(): void {
  if (props.locked) return;
  pickedBefore = pickNow;
  pickerDraft.value = startColor();
  pickerEscaped = false;
  pickerLeftOutside = false;
  pickerOpen.value = true;
}

function takeDraft(draft: HexColor): void {
  if (pickerEscaped) return;
  const color = canonicalHostColor(draft);
  if (color) setPicked(color);
}

function closePicker(): void {
  if (!pickerOpen.value) return;
  pickerOpen.value = false;
  if (pickerEscaped) setPicked(pickedBefore);
  else if (pickerDraft.value) takeDraft(pickerDraft.value);
}

// The custom swatch opens and closes the popover itself, so a press on it is no dismissal.
function onPickerOutside(event: PointerDownOutsideEvent | FocusOutsideEvent): void {
  if (customSwatch.value?.contains(event.target as Node | null)) event.preventDefault();
  else pickerLeftOutside = true;
}

// The swatch anchors the popover, so reka has no trigger to refocus; a close by a press elsewhere leaves focus there.
function onPickerCloseFocus(event: Event): void {
  if (pickerLeftOutside) return;
  event.preventDefault();
  customSwatch.value?.focus();
}

const areaValueText = (saturation: number, brightness: number): string => t('colorPicker.areaValue', { saturation, brightness });
const hueValueText = (degrees: number): string => t('colorPicker.hueValue', degrees);
const opacityValueText = (percent: number): string => t('colorPicker.opacityValue', { percent });

// The checked ring and the focus outline take the same band, so focus shows in place of the ring.
const SWATCH = 'relative grid size-5.5 place-items-center rounded-full transition-transform duration-150 hover:scale-110 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:scale-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--d-accent-fill) aria-checked:after:absolute aria-checked:after:-inset-0.5 aria-checked:after:rounded-full aria-checked:after:ring-2 aria-checked:after:ring-(--d-text)';
</script>

<template>
  <div
    role="radiogroup"
    data-testid="overlay-tag-colors"
    :aria-labelledby="labelledby"
    :aria-describedby="describedby"
    class="flex flex-wrap items-center gap-1.5 px-1 py-0.5"
  >
    <button
      v-for="(tone, index) in TAG_TONES"
      :key="tone"
      type="button"
      role="radio"
      data-testid="overlay-tag-color"
      :data-tone="tone"
      :aria-checked="index === checkedIndex"
      :aria-disabled="locked || undefined"
      :aria-label="t(`overlay.tagColor.${TONE_HUES[tone]}`)"
      :title="t(`overlay.tagColor.${TONE_HUES[tone]}`)"
      :tabindex="index === checkedIndex ? 0 : -1"
      :class="[SWATCH, tagColorLook(tone).class, 'bg-[color-mix(in_srgb,var(--tone)_22%,transparent)] text-(--tone) ring-[0.09375rem] ring-(--tone) ring-inset']"
      @click="pick(tone)"
      @keydown="onSwatchKeydown($event, index)"
    >
      <Check
        v-if="index === checkedIndex"
        aria-hidden="true"
        class="size-3 d-icon-in"
      />
    </button>
    <Popover
      :open="pickerOpen"
      @update:open="(open: boolean) => open || closePicker()"
    >
      <PopoverAnchor as-child>
        <button
          ref="customSwatch"
          type="button"
          role="radio"
          data-testid="overlay-tag-color"
          data-tone="custom"
          :aria-checked="checkedIndex === CUSTOM"
          :aria-disabled="locked || undefined"
          :aria-label="t('overlay.tagColor.custom')"
          :aria-describedby="customValue ? `${customHintId}-value ${customHintId}-opens` : `${customHintId}-opens`"
          :title="customValue ? t('overlay.tagColor.customTitle', { value: customValue }) : t('overlay.tagColor.custom')"
          :tabindex="checkedIndex === CUSTOM ? 0 : -1"
          :class="[SWATCH, customLook ? [customLook.class, 'bg-(--tone) text-(--tone-on) ring-1 ring-(--d-border2) ring-inset [--tone-surface:var(--d-card)]'] : 'border border-dashed border-(--d-border2) text-(--d-muted)']"
          :style="customLook?.style"
          @click="pickerOpen ? closePicker() : openPicker()"
          @keydown="onSwatchKeydown($event, CUSTOM)"
        >
          <Check
            v-if="customLook"
            aria-hidden="true"
            class="size-3 d-icon-in"
          />
          <Pipette
            v-else
            aria-hidden="true"
            class="size-3"
          />
        </button>
      </PopoverAnchor>
      <PopoverContent
        align="end"
        data-testid="tag-color-picker"
        :aria-label="t('overlay.tagColor.custom')"
        class="w-60"
        @escape-key-down="pickerEscaped = true"
        @interact-outside="onPickerOutside"
        @close-auto-focus="onPickerCloseFocus"
      >
        <ColorPicker
          v-if="pickerDraft"
          v-model="pickerDraft"
          :area-label="t('colorPicker.area')"
          :area-thumb-label="t('colorPicker.areaThumb')"
          :hue-label="t('colorPicker.hue')"
          :opacity-label="t('colorPicker.opacity')"
          :hex-label="t('colorPicker.hex')"
          :preview-label="t('colorPicker.preview')"
          :area-value-text="areaValueText"
          :hue-value-text="hueValueText"
          :opacity-value-text="opacityValueText"
          @commit="takeDraft"
        />
        <!-- present before its text, so the note is announced when the opacity reaches 0% -->
        <p
          role="status"
          class="text-11 text-(--d-muted)"
        >
          <span
            v-if="pickerTransparent"
            class="block d-fade-in pt-2.5"
          >{{ transparentNote }}</span>
        </p>
      </PopoverContent>
    </Popover>
    <span
      v-if="customValue"
      :id="`${customHintId}-value`"
      class="sr-only"
    >{{ customValue }}</span>
    <span
      :id="`${customHintId}-opens`"
      class="sr-only"
    >{{ t('overlay.tagColor.opensPicker') }}</span>
  </div>
</template>
