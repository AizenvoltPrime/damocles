<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { FLARE_REM, tabContour, type TabContourPaths } from './tab-contour';

/**
 * A raised starred tab's shape, drawn under the tab's content in the chat header's color so the tab and the header read as one
 * surface. Its parent is the tab, which must be positioned and stack its children (a z-index), and whose box it measures.
 */
const props = defineProps<{
  // the edge's stroke width in px, in the inherited --tone; absent: the fill alone
  edge?: 1 | 2 | undefined;
  // the edge alone, unfilled: a hold to group's target
  hollow?: boolean;
  // a clip-path hiding what lies under the dragged tab
  clip?: string | undefined;
  // with no edge, forced colors still stroke one, as they do around a dragged tab
  forcedEdge?: boolean;
}>();

// the fill's inset when no edge shows, as the 2px edge sets it
const DEFAULT_EDGE = 2;

const svg = ref<SVGSVGElement | null>(null);
// as wide as the tab's top corners' radius, so a theme's change of the radius alone resizes it
const radiusProbe = ref<HTMLElement | null>(null);
const paths = shallowRef<TabContourPaths | undefined>();
let observer: ResizeObserver | undefined;
const style = computed(() => ({ insetInlineStart: `-${FLARE_REM}rem`, ...(props.clip ? { clipPath: props.clip } : {}) }));

function measure(): void {
  const tab = svg.value?.parentElement;
  const probe = radiusProbe.value;
  if (!tab || !probe || tab.getClientRects().length === 0) {
    paths.value = undefined;
    return;
  }
  // unrounded sizes: a whole-pixel height leaves a sliver under the tab
  const box = getComputedStyle(tab);
  const width = Number.parseFloat(box.width);
  const height = Number.parseFloat(box.height) + (Number.parseFloat(box.marginBottom) || 0);
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const radius = Number.parseFloat(getComputedStyle(probe).width);
  if (![width, height, rem, radius].every(Number.isFinite)) {
    paths.value = undefined;
    return;
  }
  paths.value = tabContour({ width, height, rem, radius, edge: props.edge ?? DEFAULT_EDGE });
}

onMounted(() => {
  measure();
  const tab = svg.value?.parentElement;
  if (!tab || !radiusProbe.value) return;
  observer = new ResizeObserver(measure);
  observer.observe(tab);
  observer.observe(radiusProbe.value);
});
onBeforeUnmount(() => observer?.disconnect());
watch(() => props.edge, measure);
</script>

<template>
  <svg
    ref="svg"
    aria-hidden="true"
    focusable="false"
    data-testid="tab-contour"
    class="pointer-events-none absolute top-0 -z-1 overflow-visible forced-color-adjust-none"
    :style="style"
    :width="paths?.width ?? 0"
    :height="paths?.height ?? 0"
    :viewBox="paths ? `0 0 ${paths.width} ${paths.height}` : undefined"
  >
    <template v-if="paths">
      <path
        v-if="!hollow"
        :d="paths.fill"
        data-testid="tab-contour-fill"
        class="fill-(--d-pane-chat-header) forced-colors:fill-[Canvas]"
      />
      <path
        v-if="edge !== undefined || forcedEdge"
        :d="paths.edge"
        :stroke-width="edge ?? DEFAULT_EDGE"
        stroke-linejoin="round"
        data-testid="tab-contour-edge"
        class="fill-none stroke-(--tone) forced-colors:stroke-[Highlight]"
        :class="edge === undefined ? 'hidden forced-colors:inline' : ''"
      />
    </template>
  </svg>
  <!-- the tab's rounded-t-8 -->
  <span
    ref="radiusProbe"
    aria-hidden="true"
    data-testid="tab-contour-radius"
    class="pointer-events-none invisible absolute top-0 h-0 w-(--radius-8)"
  />
</template>
