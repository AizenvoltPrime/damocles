<script setup lang="ts">
import { computed } from 'vue';
import { tagColorLook, type TagColor } from '@shared/tag-colors';

const props = defineProps<{ color: TagColor }>();
const look = computed(() => tagColorLook(props.color));
</script>

<!-- A tag's color mark beside its neutral name; the name says the tag, so the dot stays out of the accessible name. Forced
     colors replace its color with the canvas, so there it is a system color, the one mark of a tag whose name is hidden. -->
<template>
  <span
    aria-hidden="true"
    data-testid="tag-dot"
    :data-tag-color="color"
    class="size-1.75 shrink-0 rounded-full bg-(--tone) forced-colors:bg-[CanvasText]"
    :class="look.class"
    :style="look.style"
  />
</template>
