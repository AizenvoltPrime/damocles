<script setup lang="ts">
// A llama.cpp load or download bar: core's 0 to 100 moves it by scaleX (design.md Motion); without a value it sweeps. A failed
// one works on nothing, so it rests as a still danger track that is no progressbar; its line says why.
defineProps<{
  value?: number | undefined;
  label: string;
  failed?: boolean;
}>();
</script>

<template>
  <div
    v-if="failed"
    class="h-0.75 rounded-4xl bg-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)]"
    aria-hidden="true"
    data-state="failed"
  />
  <div
    v-else
    class="h-0.75 overflow-hidden rounded-4xl bg-(--d-hover)"
    :class="value === undefined && 'd-sweep-bar [--tone:var(--d-accent-fill)]'"
    role="progressbar"
    :aria-label="label"
    aria-valuemin="0"
    aria-valuemax="100"
    :aria-valuenow="value"
  >
    <div
      v-if="value !== undefined"
      class="h-full origin-left rounded-4xl bg-(--d-accent-fill) transition-transform duration-300 ease-out rtl:origin-right"
      :style="{ transform: `scaleX(${value / 100})` }"
    />
  </div>
</template>
