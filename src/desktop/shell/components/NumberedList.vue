<script setup lang="ts">
// What a confirmation does, in order: each item in the slot takes its number in a round badge at its start.
</script>

<template>
  <ol class="flex flex-col gap-2.5 text-12.5/relaxed [counter-reset:step] *:relative *:ps-7 *:wrap-anywhere *:[counter-increment:step] *:before:absolute *:before:inset-s-0 *:before:top-0.25 *:before:grid *:before:size-4.5 *:before:place-items-center *:before:rounded-full *:before:bg-(--d-border) *:before:text-10 *:before:leading-none *:before:font-semibold *:before:text-(--d-muted) *:before:content-[counter(step)]">
    <slot />
  </ol>
</template>
