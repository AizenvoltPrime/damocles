<script setup lang="ts">
import { computed } from 'vue';
import type { DamoclesOverlayApi, PasswordlessNoticeCode } from '../../../preload/overlay-channels';
import type { ShellPlatform } from '../../../preload/shell-channels';
import { useHostOperations } from '../host-operations';
import PasswordlessSetup from './PasswordlessSetup.vue';

// A host card notice's own passwordless setup: Set up again (keyRefused) or Move to its own key (sharedKey) while connected, then
// the run main holds for that notice, its steps and failure inside the notice, connected or not. The notice leaves once a run
// succeeds.
const props = defineProps<{ api: DamoclesOverlayApi; hostId: string; hostName: string; os?: ShellPlatform | undefined; code: PasswordlessNoticeCode; connected: boolean }>();
const emit = defineEmits<{ showLog: [] }>();

const operations = useHostOperations(props.api, () => props.hostId);
// a run started from another place stays there, and the notice offers no second one beside it
const elsewhere = computed(() => {
  const setup = operations.value?.passwordless;
  return setup !== undefined && setup.notice !== props.code;
});
const run = computed(() => {
  const setup = operations.value?.passwordless;
  return setup?.notice === props.code ? setup : undefined;
});
</script>

<template>
  <PasswordlessSetup
    v-if="!elsewhere && (connected || run !== undefined)"
    class="self-stretch text-(--d-text)"
    :notice="code"
    :api="api"
    :host-id="hostId"
    :host-name="hostName"
    :os="os"
    :run="run"
    @show-log="emit('showLog')"
  />
</template>
