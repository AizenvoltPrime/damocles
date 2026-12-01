<script setup lang="ts" generic="T extends string">
import { computed } from 'vue';
import { Check, Cpu } from 'lucide-vue-next';
import { SelectItem, SelectItemIndicator, SelectItemText } from 'reka-ui';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { IsolatedText } from '../../isolated-text';
import type { SelectOption } from './SettingSelect.vue';

const props = defineProps<{
  option: SelectOption<T>;
  /** Prefix of the ids the option's hint lines take. */
  idBase: string;
}>();

const tagId = (index: number): string => `${props.idBase}-tag-${index}`;
const hintId = computed(() => `${props.idBase}-hint`);
const noteId = computed(() => `${props.idBase}-note`);
const describedby = computed(() => {
  const ids = [
    ...(props.option.tags ?? []).map((_, index) => tagId(index)),
    ...(props.option.hint ? [hintId.value] : []),
    ...(props.option.note ? [noteId.value] : []),
  ];
  return ids.length > 0 ? ids.join(' ') : undefined;
});

// reka skips a disabled item in keyboard navigation, which would hide its reason, so an unavailable option stays focusable and only its pick is cancelled.
function cancelPick(event: Event): void {
  if (props.option.disabled) event.preventDefault();
}
</script>

<template>
  <!-- as-child: reka's own aria-disabled would override one passed as an attribute; the child's props win. -->
  <SelectItem
    :value="option.value"
    as-child
    @select="cancelPick"
  >
    <div
      class="sm-option"
      :aria-disabled="option.disabled ? 'true' : undefined"
      :data-unavailable="option.disabled ? '' : undefined"
      :aria-describedby="describedby"
    >
      <ProviderLogo
        v-if="option.logo"
        :provider="option.logo"
        class="sm-option-logo size-3.75"
      />
      <Cpu
        v-else-if="option.group"
        class="sm-option-logo size-3.75 shrink-0 text-(--d-faint)"
        aria-hidden="true"
      />
      <span class="sm-option-text">
        <SelectItemText><IsolatedText :text="option.label" /></SelectItemText>
        <span
          v-for="(tag, index) in option.tags"
          :id="tagId(index)"
          :key="tag.text"
          class="sm-option-hint"
          :title="tag.title"
        >{{ tag.text }}</span>
        <span
          v-if="option.hint"
          :id="hintId"
          class="sm-option-hint"
        ><IsolatedText :text="option.hint" /></span>
        <!-- never dims the option: a chat-only model stays a valid pick -->
        <span
          v-if="option.note"
          :id="noteId"
          class="sm-option-hint sm-option-note"
          :title="option.note.title"
          data-testid="setting-select-note"
        >{{ option.note.text }}</span>
      </span>
      <SelectItemIndicator class="sm-option-check">
        <Check
          class="size-3.5"
          aria-hidden="true"
        />
      </SelectItemIndicator>
    </div>
  </SelectItem>
</template>
