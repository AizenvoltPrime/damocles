<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, Tag } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { TagColor } from '@shared/tag-colors';
import { MAX_STAR_GROUP_NAME_CHARS } from '../../../preload/shell-channels';
import type { DamoclesOverlayApi, OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import { placePopup } from '../placement';
import { trapTab } from '../focus-trap';
import TagColorSwatches from './TagColorSwatches.vue';

/**
 * A starred group's editor, TagPicker's layout under the group's chip. Each rename and recolor goes to main,
 * which shows it on the strip; Enter, Done, Escape and a click outside all answer what the fields hold, so every close keeps
 * the group, unnamed when the name is empty.
 */
const props = defineProps<{ api: Pick<DamoclesOverlayApi, 'starGroupPreview'>; request: Extract<OverlayRequest, { kind: 'starGroupEditor' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t } = useI18n();

const root = ref<HTMLElement | null>(null);
const name = ref(props.request.name);
const picked = ref<TagColor | undefined>(props.request.color);
const color = computed((): TagColor => picked.value ?? props.request.color);
const pickerOpen = ref(false);
const labelId = useId();
const hintId = useId();
const position = ref<{ left: number; top: number }>({ left: props.request.anchor.x, top: props.request.anchor.y + props.request.anchor.height });

watch([name, color], ([shownName, shownColor]) => {
  void props.api.starGroupPreview(shownName, shownColor);
});

function keep(): void {
  emit('answer', { kind: 'starGroupEditor', name: name.value.trim(), color: color.value });
}

function onInputKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  keep();
}

// The overlay leaves Escape to this panel, so an open color popover takes it first.
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !pickerOpen.value) {
    event.preventDefault();
    keep();
    return;
  }
  if (root.value) trapTab(event, root.value);
}

onMounted(() => {
  const element = root.value;
  if (!element) return;
  // Layout size, not getBoundingClientRect: the entrance animation starts scaled down.
  position.value = placePopup(props.request.anchor, { width: element.offsetWidth, height: element.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
  void nextTick(() => {
    const field = element.querySelector<HTMLInputElement>('input');
    field?.focus();
    field?.select();
  });
});
</script>

<!-- Its own backdrop, so a click outside answers what the fields hold rather than dismissing. -->
<template>
  <div
    data-testid="overlay-star-group-backdrop"
    class="fixed inset-0"
    @click.self="keep"
    @contextmenu.self.prevent="keep"
  >
    <div
      ref="root"
      role="dialog"
      aria-modal="true"
      data-testid="overlay-star-group-editor"
      :aria-label="t('overlay.starGroup.label')"
      :aria-describedby="hintId"
      class="fixed flex w-65 d-pop-in flex-col gap-1.5 rounded-11 border border-(--d-border2) bg-(--d-card) p-1.5 text-(--d-text) shadow-(--d-shadow)"
      :style="{ left: `${position.left}px`, top: `${position.top}px` }"
      @keydown="onKeydown"
    >
      <div class="flex items-center gap-1.5">
        <Tag
          aria-hidden="true"
          class="ms-0.5 size-3 shrink-0 text-(--d-faint)"
        />
        <Input
          v-model="name"
          type="text"
          :maxlength="MAX_STAR_GROUP_NAME_CHARS"
          :aria-label="t('overlay.starGroup.name')"
          :placeholder="t('overlay.starGroup.placeholder')"
          class="h-6 min-w-0 flex-1 rounded-md border-(--d-accent-fill) bg-(--d-input) px-2 py-0 text-xs text-(--d-text) placeholder:text-(--d-faint) focus-visible:ring-0 focus-visible:ring-offset-0"
          @keydown="onInputKeydown"
        />
        <Button
          type="button"
          size="icon-sm"
          class="size-5.5 rounded-md hover:bg-primary [&_svg]:size-3"
          :aria-label="t('overlay.starGroup.done')"
          :title="t('overlay.starGroup.done')"
          @click="keep"
        >
          <Check
            aria-hidden="true"
            class="size-3"
          />
        </Button>
      </div>
      <span
        :id="labelId"
        class="px-1 text-10 font-semibold text-(--d-faint-text)"
      >{{ t('overlay.starGroup.color') }}</span>
      <TagColorSwatches
        v-model:picked="picked"
        v-model:picker-open="pickerOpen"
        :shown="color"
        :labelledby="labelId"
        :transparent-note="t('overlay.starGroup.transparent')"
      />
      <p
        :id="hintId"
        class="m-0 px-1 text-10 text-(--d-faint-text)"
      >
        {{ t('overlay.starGroup.hint') }}
      </p>
    </div>
  </div>
</template>
