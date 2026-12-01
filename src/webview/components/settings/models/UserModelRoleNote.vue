<script setup lang="ts">
import { TriangleAlert } from 'lucide-vue-next';

defineProps<{ shown: boolean; text: string }>();
</script>

<template>
  <!-- the live region stays mounted, so the note is announced when it appears -->
  <div role="status">
    <Transition name="t-tuck">
      <p
        v-if="shown"
        class="mt-1.5 flex max-w-130 items-start gap-1.5 text-11.5 text-(--d-warning-text)"
        data-testid="user-model-role-note"
      >
        <TriangleAlert
          class="mt-0.5 size-3.25 shrink-0"
          aria-hidden="true"
        />
        <span>{{ text }}</span>
      </p>
    </Transition>
  </div>
</template>
