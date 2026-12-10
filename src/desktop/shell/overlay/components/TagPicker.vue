<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { FocusOutsideEvent, PointerDownOutsideEvent } from 'reka-ui';
import { Check, Pipette, Tag, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { ColorPicker } from '@/components/ui/color-picker';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { canonicalHexColor, hexColorParts, type HexColor } from '@shared/hex-color';
import { canonicalHostColor, type CustomHostColor } from '@shared/host-colors';
import { TAG_TONES, defaultTagColor, isTagTone, tagColorLook, tagColorOf, type TagColor } from '@shared/tag-colors';
import { hueToken } from '@shared/themes/tokens';
import { TONE_HUES } from '@shared/tone-hues';
import { MAX_TAG_LENGTH } from '../../../preload/shell-channels';
import { MAX_TAG_COLORS, type OverlayAnswer, type OverlayRequest } from '../../../preload/overlay-channels';
import { THEME_PALETTES } from '../../../theme-palettes';
import { hostAppearance } from '../../host-appearance';
import TagDot from '../../components/TagDot.vue';
import { placePopup } from '../placement';
import { trapTab } from '../focus-trap';

const props = defineProps<{ request: Extract<OverlayRequest, { kind: 'tagPicker' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t } = useI18n();

// Suggestions narrow as the user types, so a short list is enough and stays unvirtualized.
const MAX_SUGGESTIONS = 50;

const root = ref<HTMLElement | null>(null);
const input = ref<HTMLInputElement | null>(null);
const listId = useId();
const optionId = (index: number): string => `${listId}-${index}`;
const value = ref(props.request.current ?? '');
const activeIndex = ref(-1);
const position = ref<{ left: number; top: number }>({ left: props.request.anchor.x, top: props.request.anchor.y + props.request.anchor.height });

const colors = computed(() => props.request.colors ?? {});
const colorOf = (tag: string): TagColor => tagColorOf(colors.value, tag);

const suggestions = computed(() => {
  const needle = value.value.trim().toLocaleLowerCase();
  const current = props.request.current;
  return props.request.tags
    .filter((tag) => tag !== current && (!needle || tag.toLocaleLowerCase().includes(needle)))
    .slice(0, MAX_SUGGESTIONS);
});

// The user's own pick, the only color the answer carries; until then the swatches show the color of the tag it would go to,
// the active suggestion's or the typed one's.
const picked = ref<TagColor>();
const typed = computed(() => value.value.trim());
const target = computed(() => suggestions.value[activeIndex.value] ?? typed.value);
// Main keeps at most MAX_TAG_COLORS colors and drops none to make room, so a tag with none can get none.
const lockedFor = (tag: string): boolean => props.request.colorsFull === true && !Object.hasOwn(colors.value, tag);
const locked = computed(() => target.value !== '' && lockedFor(target.value));
const shownColor = computed(() => (picked.value !== undefined && !locked.value ? picked.value : colorOf(target.value)));
const fullNoteId = useId();

function pick(color: TagColor): void {
  if (!locked.value) picked.value = color;
}
const CUSTOM = TAG_TONES.length;
const checkedIndex = computed(() => (isTagTone(shownColor.value) ? TAG_TONES.indexOf(shownColor.value) : CUSTOM));
const custom = computed((): CustomHostColor | undefined => (isTagTone(shownColor.value) ? undefined : shownColor.value));
const customLook = computed(() => custom.value && tagColorLook(custom.value));
const labelId = useId();
const customHintId = useId();
const customValue = computed(() => {
  const color = custom.value;
  return color ? t('overlay.tagColor.customValue', { hex: color.slice(0, 7), opacity: Math.round(hexColorParts(color).alpha * 100) }) : undefined;
});

// An empty tag removes the tag, as the reference's tag editor does.
function save(tag: string): void {
  const trimmed = tag.trim().slice(0, MAX_TAG_LENGTH);
  if (trimmed === '') emit('answer', { kind: 'tagPicker', tag: null });
  else emit('answer', { kind: 'tagPicker', tag: trimmed, ...(picked.value !== undefined && !lockedFor(trimmed) ? { color: picked.value } : {}) });
}

function onInputKeydown(event: KeyboardEvent): void {
  const count = suggestions.value.length;
  if (event.key === 'ArrowDown' && count > 0) activeIndex.value = (activeIndex.value + 1) % count;
  else if (event.key === 'ArrowUp' && count > 0) activeIndex.value = activeIndex.value <= 0 ? count - 1 : activeIndex.value - 1;
  else if (event.key === 'Enter') save(suggestions.value[activeIndex.value] ?? value.value);
  else return;
  event.preventDefault();
}

// The overlay leaves Escape to this panel, so an open color popover takes it first.
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !pickerOpen.value) {
    event.preventDefault();
    emit('answer', { kind: 'dismissed' });
    return;
  }
  if (root.value) trapTab(event, root.value);
}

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
const pickerOpen = ref(false);
const pickerDraft = ref<HexColor>();
let pickedBefore: TagColor | undefined;
let pickerEscaped = false;
let pickerLeftOutside = false;
const pickerTransparent = computed(() => pickerDraft.value !== undefined && hexColorParts(pickerDraft.value).alpha === 0);

// A tone starts from its hue's built-in value of the shown kind; the theme's tuning of it may differ.
function startColor(): HexColor {
  const color = shownColor.value;
  if (!isTagTone(color)) return color;
  const start = canonicalHexColor(THEME_PALETTES[hostAppearance().kind][hueToken(TONE_HUES[color])] ?? '');
  if (!start) throw new Error(`The ${color} tone is not a hex color in the palette`);
  return start;
}

function openPicker(): void {
  if (locked.value) return;
  pickedBefore = picked.value;
  pickerDraft.value = startColor();
  pickerEscaped = false;
  pickerLeftOutside = false;
  pickerOpen.value = true;
}

function takeDraft(draft: HexColor): void {
  if (pickerEscaped) return;
  const color = canonicalHostColor(draft);
  if (color) picked.value = color;
}

function closePicker(): void {
  if (!pickerOpen.value) return;
  pickerOpen.value = false;
  if (pickerEscaped) picked.value = pickedBefore;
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

onMounted(() => {
  const element = root.value;
  if (!element) return;
  // Layout size, not getBoundingClientRect: the entrance animation starts scaled down.
  position.value = placePopup(props.request.anchor, { width: element.offsetWidth, height: element.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
  void nextTick(() => {
    input.value?.focus();
    input.value?.select();
  });
});
</script>

<!-- Popover and Command need their trigger in this document; its anchor is in the shell view, so this panel places itself at the rect it is sent. -->
<template>
  <div
    ref="root"
    role="dialog"
    aria-modal="true"
    data-testid="overlay-tag-picker"
    :aria-label="t('overlay.tagPicker')"
    class="fixed flex w-65 d-pop-in flex-col gap-1.5 rounded-11 border border-(--d-border2) bg-(--d-card) p-1.5 text-(--d-text) shadow-(--d-shadow)"
    :style="{ left: `${position.left}px`, top: `${position.top}px` }"
    @keydown="onKeydown"
  >
    <div class="flex items-center gap-1.5">
      <Tag
        aria-hidden="true"
        class="ml-0.5 size-3 shrink-0 text-(--d-faint)"
      />
      <input
        ref="input"
        v-model="value"
        type="text"
        role="combobox"
        data-testid="overlay-tag-input"
        :maxlength="MAX_TAG_LENGTH"
        :aria-label="t('overlay.tagPicker')"
        :aria-expanded="suggestions.length > 0"
        :aria-controls="listId"
        aria-autocomplete="list"
        :aria-activedescendant="activeIndex >= 0 && activeIndex < suggestions.length ? optionId(activeIndex) : undefined"
        :placeholder="request.placeholder"
        class="h-6 min-w-0 flex-1 rounded-md border border-(--d-accent-fill) bg-(--d-input) px-2 text-xs text-(--d-text) focus-visible:outline-hidden placeholder:text-(--d-faint)"
        @input="activeIndex = -1"
        @keydown="onInputKeydown"
      >
      <Button
        type="button"
        size="icon-sm"
        data-testid="overlay-tag-save"
        class="size-5.5 rounded-md hover:bg-primary [&_svg]:size-3"
        :aria-label="t('overlay.save')"
        :title="t('overlay.save')"
        @click="save(value)"
      >
        <Check
          aria-hidden="true"
          class="size-3"
        />
      </Button>
      <Button
        v-if="request.current"
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="overlay-tag-remove"
        class="size-5.5 rounded-md text-(--d-muted) hover:bg-(--d-border2) hover:text-(--d-text) [&_svg]:size-3"
        :aria-label="t('overlay.removeTag')"
        :title="t('overlay.removeTag')"
        @click="emit('answer', { kind: 'tagPicker', tag: null })"
      >
        <X
          aria-hidden="true"
          class="size-3"
        />
      </Button>
    </div>
    <div class="flex items-center gap-2 px-1">
      <span
        :id="labelId"
        class="min-w-0 flex-1 truncate text-10 font-semibold text-(--d-faint-text)"
      >{{ target ? t('overlay.tagColor.label', { tag: target }) : t('overlay.tagColor.labelNoTag') }}</span>
      <Button
        v-if="target && !locked"
        type="button"
        variant="link"
        data-testid="overlay-tag-color-default"
        class="h-auto shrink-0 rounded-sm p-0 text-10 font-semibold"
        @click="pick(defaultTagColor(target))"
      >
        {{ t('overlay.tagColor.default') }}
      </Button>
    </div>
    <div
      role="radiogroup"
      data-testid="overlay-tag-colors"
      :aria-labelledby="labelId"
      :aria-describedby="locked ? fullNoteId : undefined"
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
            >{{ t('overlay.tagColor.transparent') }}</span>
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
    <p
      v-if="locked"
      :id="fullNoteId"
      data-testid="overlay-tag-colors-full"
      class="px-1 text-11 text-(--d-muted)"
    >
      {{ t('overlay.tagColor.full', { max: MAX_TAG_COLORS }) }}
    </p>
    <div
      v-show="suggestions.length > 0"
      :id="listId"
      role="listbox"
      :aria-label="t('overlay.existingTags')"
      class="max-h-48 overflow-y-auto"
    >
      <div
        v-for="(tag, index) in suggestions"
        :id="optionId(index)"
        :key="tag"
        role="option"
        :aria-selected="index === activeIndex"
        class="flex h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-xs hover:bg-(--d-hover)"
        :class="index === activeIndex ? 'bg-(--d-hover)' : ''"
        @click="save(tag)"
      >
        <TagDot :color="colorOf(tag)" />
        <span class="min-w-0 truncate">{{ tag }}</span>
      </div>
    </div>
  </div>
</template>
