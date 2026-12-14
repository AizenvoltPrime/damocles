<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';

// The sidebar: its width, its slide out of view, and the pane ground under the rail and work column the slot holds.
const props = defineProps<{
  // CSS px
  width: number;
  visible: boolean;
  // the user drags its edge, so the width follows the pointer with no transition
  resizing: boolean;
  // a chat switch brought the width and visibility, which show at once
  instant: boolean;
}>();
// The panes beside the sidebar take every width in between while it slides; a transition inside it bubbles here too.
const emit = defineEmits<{ slide: [running: boolean] }>();
const { t } = useI18n();

const root = ref<HTMLElement | null>(null);
// Reference motion: the sidebar slides out by its own width.
const slideStyle = computed(() => ({
  width: `${props.width}px`,
  marginLeft: props.visible ? '0px' : `-${props.width}px`,
  transition: props.resizing || props.instant ? 'none' : 'margin-left .28s var(--ease-out)',
}));

function onSlide(event: TransitionEvent, running: boolean): void {
  if (event.target === root.value && event.propertyName === 'margin-left') emit('slide', running);
}

defineExpose({ root });
</script>

<template>
  <nav
    ref="root"
    data-wallpaper-panel="sidebar"
    :aria-label="t('sidebar.label')"
    :inert="!visible"
    class="@container/sb relative flex shrink-0 overflow-hidden border-r border-(--d-border) bg-(--d-pane-sidebar) [reading-flow:flex-visual]"
    :style="slideStyle"
    @transitionrun="onSlide($event, true)"
    @transitionend="onSlide($event, false)"
    @transitioncancel="onSlide($event, false)"
  >
    <slot />
  </nav>
</template>
