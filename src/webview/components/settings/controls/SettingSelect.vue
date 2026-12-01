<script setup lang="ts" generic="T extends string">
import { computed, ref, useId } from 'vue';
import { ChevronsUpDown, Globe, Puzzle } from 'lucide-vue-next';
import {
  SelectContent,
  SelectGroup,
  SelectLabel,
  SelectPortal,
  SelectRoot,
  SelectTrigger,
  SelectViewport,
} from 'reka-ui';
import { usePopperZIndex } from '@/composables/useOverlayEscape';
import { remPx } from '@/composables/useRemPx';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { closeWhenSettingsBusy } from '../settings-view';
import { IsolatedText } from '../../isolated-text';
import SettingSelectOption from './SettingSelectOption.vue';

/** The heading options list under; every option with one `key` lists under it, where the first of them comes. */
export interface SelectOptionGroup {
  key: string;
  label: string;
  /** The ProviderLogo key of the heading; undefined shows the generic icon, or the puzzle for a pi package's provider. */
  logo: string | undefined;
  extension?: true;
}

export interface SelectOption<V extends string> {
  value: V;
  // a user's name inside it is marked with isolated(), and shows as a bdi element
  label: string;
  // marked like the label
  hint?: string;
  disabled?: boolean;
  group?: SelectOptionGroup;
  /** The ProviderLogo key of the option; undefined shows the generic model icon under a group heading, else none. */
  logo?: string;
  /** Short marks ("Unpriced"), each on a line of its own under the label, with its tooltip. */
  tags?: readonly { text: string; title: string }[];
  /** A warning-tone second line of a selectable option (a chat-only model), with its full text as the tooltip. */
  note?: { text: string; title: string };
}

// reka reserves '' for "no selection", so an unset setting needs a non-empty sentinel value of its own.
const props = defineProps<{
  modelValue: T;
  options: readonly SelectOption<T>[];
  label: string;
  placeholder?: string;
  disabled?: boolean;
  /** Emits a pick of the option already selected too. */
  reselectable?: boolean;
  /** The id of the text that describes the control. */
  describedby?: string | undefined;
  /** The trigger's id, which a `<label for>` names. */
  id?: string | undefined;
}>();

// reka's SelectRoot renders no element of its own, so attributes (`data-field`, `aria-invalid`) go to the trigger
defineOptions({ inheritAttrs: false });

const emit = defineEmits<{
  (e: 'update:modelValue', value: T): void;
}>();

const popperZIndex = usePopperZIndex();
const open = ref(false);
closeWhenSettingsBusy(open);
const selected = computed(() => props.options.find((option) => option.value === props.modelValue));
// A disabled option's hint is why it cannot run, so the trigger keeps showing it while that option stays selected.
const selectedReason = computed(() => (selected.value?.disabled ? selected.value.hint : undefined));
const reasonId = useId();
const optionIdBase = (index: number): string => `${reasonId}-option-${index}`;

interface Section {
  group: SelectOptionGroup | undefined;
  entries: { option: SelectOption<T>; index: number }[];
}

// A group's key is its section's Vue key, so a group never splits into two sections, however its options are ordered.
const sections = computed(() => {
  const out: Section[] = [];
  const grouped = new Map<string, Section>();
  props.options.forEach((option, index) => {
    const entry = { option, index };
    const group = option.group;
    const section = group === undefined ? (out.at(-1)?.group === undefined ? out.at(-1) : undefined) : grouped.get(group.key);
    if (section !== undefined) {
      section.entries.push(entry);
      return;
    }
    const created: Section = { group, entries: [entry] };
    if (group !== undefined) grouped.set(group.key, created);
    out.push(created);
  });
  return out;
});

function onUpdate(value: unknown): void {
  if (typeof value !== 'string' || (value === props.modelValue && !props.reselectable)) return;
  const option = props.options.find((candidate) => candidate.value === value);
  if (option && !option.disabled) emit('update:modelValue', option.value);
}
</script>

<template>
  <SelectRoot
    v-model:open="open"
    :model-value="modelValue"
    :disabled="disabled ?? false"
    @update:model-value="onUpdate"
  >
    <SelectTrigger
      v-bind="$attrs"
      :id="id"
      class="sm-select"
      :aria-label="label"
      :aria-describedby="[describedby, selectedReason ? reasonId : undefined].filter(Boolean).join(' ') || undefined"
    >
      <span class="sm-select-value"><IsolatedText :text="selected?.label ?? placeholder ?? modelValue" /></span>
      <span
        v-if="selectedReason"
        :id="reasonId"
        class="sm-select-hint"
      ><IsolatedText :text="selectedReason" /></span>
      <ChevronsUpDown
        class="size-3.25 sm-select-chevron"
        aria-hidden="true"
      />
    </SelectTrigger>
    <SelectPortal>
      <SelectContent
        position="popper"
        side="bottom"
        align="end"
        :side-offset="remPx(0.25)"
        class="sm-popper"
        :style="popperZIndex === undefined ? undefined : { zIndex: popperZIndex }"
      >
        <SelectViewport class="sm-popper-viewport">
          <template
            v-for="(section, sectionIndex) in sections"
            :key="section.group?.key ?? `ungrouped-${sectionIndex}`"
          >
            <SelectGroup v-if="section.group">
              <SelectLabel
                class="flex items-center gap-1.5 px-2 pb-0.5 pt-1.5 text-10 text-(--d-faint)"
                data-testid="setting-select-group"
              >
                <ProviderLogo
                  v-if="section.group.logo"
                  :provider="section.group.logo"
                  class="size-3"
                />
                <Puzzle
                  v-else-if="section.group.extension"
                  class="size-3 shrink-0"
                  aria-hidden="true"
                />
                <Globe
                  v-else
                  class="size-3 shrink-0"
                  aria-hidden="true"
                />
                <IsolatedText :text="section.group.label" />
              </SelectLabel>
              <SettingSelectOption
                v-for="entry in section.entries"
                :key="entry.option.value"
                :option="entry.option"
                :id-base="optionIdBase(entry.index)"
              />
            </SelectGroup>
            <template v-else>
              <SettingSelectOption
                v-for="entry in section.entries"
                :key="entry.option.value"
                :option="entry.option"
                :id-base="optionIdBase(entry.index)"
              />
            </template>
          </template>
        </SelectViewport>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>
