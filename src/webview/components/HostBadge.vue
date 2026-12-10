<script setup lang="ts">
import { Badge } from '@/components/ui/badge';
import { computed } from 'vue';
import { HOST_TINT, hostColorDataTone, hostColorLook } from '@shared/host-colors';
import type { HostColor } from '@shared/host-colors';

// A remote host's name as this computer's host store names it, tinted with its safety color. leading: a part before the name,
// such as the Projects list's status dot, which then names the host to assistive technology itself. as="button": the badge is
// itself the control, a mark that acts (data-mark-action), never wrapped in a Button, whose icon rule resizes the dot.
const props = defineProps<{ name: string; title?: string | undefined; color?: HostColor | undefined; as?: 'span' | 'button' | undefined }>();
defineSlots<{ leading?: () => unknown }>();
const look = computed(() => hostColorLook(props.color));
</script>

<template>
  <Badge
    :as="as ?? 'span'"
    :type="as === 'button' ? 'button' : undefined"
    variant="tone"
    data-testid="host-name-badge"
    data-trusted-mark
    :data-mark-action="as === 'button' ? '' : undefined"
    class="inline-flex h-4.5 max-w-27 shrink-0 border-0 px-1.5 align-middle text-10 font-semibold transition-colors duration-200"
    :class="[HOST_TINT, look.class, $slots.leading && 'gap-1.25 pl-1.25']"
    :style="look.style"
    :data-tone="color ? hostColorDataTone(color) : undefined"
    :title="title ?? name"
  >
    <slot name="leading" />
    <!-- An ancestor's text decoration reaches a flex item's text but never an inline-block inside a block box, so the name sits in one. -->
    <span class="block min-w-0">
      <!-- A rename swaps the old name for the new one. -->
      <Transition
        name="t-swap"
        mode="out-in"
      >
        <span
          :key="name"
          class="inline-block max-w-full truncate align-top"
          :aria-hidden="$slots.leading ? 'true' : undefined"
        >{{ name }}</span>
      </Transition>
    </span>
  </Badge>
</template>
