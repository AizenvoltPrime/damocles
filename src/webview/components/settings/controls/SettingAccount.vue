<script setup lang="ts">
import { LoaderCircle, TriangleAlert } from 'lucide-vue-next';
import SettingButton from './SettingButton.vue';

// expanded defaults to undefined, not to Vue's false for an absent boolean, so a page-opening action carries no aria-expanded.
withDefaults(defineProps<{
  /** warn: the credential needs the user (a refused token); it shows a warning icon, not the dot. unknown: not published yet; it shows nothing. */
  state: 'ok' | 'off' | 'busy' | 'warn' | 'unknown';
  status: string;
  action: string;
  /** Names the action for assistive technology, e.g. "Manage Anthropic". */
  actionLabel: string;
  /** For an action that expands a panel in place; an action that opens a page passes neither. */
  expanded?: boolean | undefined;
  controls?: string | undefined;
  /** Names the action for focus to return to when the page it opened closes. */
  opener?: string | undefined;
}>(), { expanded: undefined, controls: undefined, opener: undefined });

const emit = defineEmits<{
  (e: 'toggle'): void;
}>();
</script>

<template>
  <div class="sm-account">
    <span
      class="sm-account-status"
      :data-state="state"
      role="status"
    >
      <TriangleAlert
        v-if="state === 'warn'"
        class="size-3"
        aria-hidden="true"
      />
      <span
        v-else-if="state !== 'unknown'"
        class="sm-account-dot"
        aria-hidden="true"
      />
      {{ status }}
      <LoaderCircle
        v-if="state === 'busy'"
        class="size-3 d-spinning [--spin-duration:.8s]"
        aria-hidden="true"
      />
    </span>
    <SettingButton
      :aria-label="actionLabel"
      :aria-expanded="expanded === undefined ? undefined : expanded ? 'true' : 'false'"
      :aria-controls="controls"
      :data-opener="opener"
      @click="emit('toggle')"
    >
      {{ action }}
    </SettingButton>
  </div>
</template>
