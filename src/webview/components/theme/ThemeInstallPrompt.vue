<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ThemeInstallAnswer } from '@shared/themes/install';
import ThemeInstallCard from './ThemeInstallCard.vue';
import { usePromptQueueStore } from '@/stores/usePromptQueueStore';
import type { ThemeInstallPromptView } from '@/stores/useThemePromptStore';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useConnectionStore } from '@/stores/useConnectionStore';
import { installThumbs } from '@/utils/install-thumbs';

// The agent's ThemeSet install, docked above the composer: the install card of one open themeInstall prompt.
const props = defineProps<{
  /** The dock shows this request now; false draws nothing and keeps what the user chose. */
  visible: boolean;
  request: ThemeInstallPromptView;
}>();

const emit = defineEmits<{
  /** The card left while it held focus; the page hands focus on. */
  (e: 'release-focus'): void;
}>();

const queue = usePromptQueueStore();
const settingsStore = useSettingsStore();
const connectionStore = useConnectionStore();
const { postMessage } = usePlatformBridge();

// This view sent the Install. Core closes the card when it takes the answer, and the ThemeSet tool card shows
// the call running until the theme is written. An Install core does not take is answered with the card again, and a preview
// that changed under the press arrives as an update: either clears this, and a progress tick does not.
const installing = ref(false);
watch(() => props.request.preview, () => {
  installing.value = false;
});
// the page's image cache holds the thumbnails, never the store
const thumbs = computed(() => installThumbs(props.request.promptId));

function answer(reply: ThemeInstallAnswer): void {
  const { promptId } = props.request;
  // The card stays until core closes it; core takes Cancel at any time.
  if (reply.choice === 'cancel') {
    postMessage({ type: 'resolveThemeInstall', promptId, choice: 'cancel' });
    return;
  }
  if (installing.value) return;
  postMessage(reply.onClash === undefined
    ? { type: 'resolveThemeInstall', promptId, choice: 'install', useArrangement: reply.useArrangement }
    : { type: 'resolveThemeInstall', promptId, choice: 'install', onClash: reply.onClash, useArrangement: reply.useArrangement });
  installing.value = true;
}

function allowFlash(sha256: string): void {
  postMessage({ type: 'allowThemeInstallFlash', promptId: props.request.promptId, installId: props.request.preview.installId, sha256 });
}
</script>

<template>
  <!-- The card stays mounted while another prompt shows, since it holds what the user chose; its box is then empty. -->
  <div
    class="d-dock-shadow rounded-14 empty:hidden"
    data-trusted
  >
    <ThemeInstallCard
      :hidden="!visible"
      :current="() => queue.isShown('themeInstall', request.promptId)"
      :preview="request.preview"
      variant="dock"
      :gated="settingsStore.hostCapabilities.damoclesTheme"
      :quiet="connectionStore.awayShown"
      :busy="installing"
      :progress="request.progress"
      :thumbs="thumbs"
      :other-device="request.otherDevice"
      @answer="answer"
      @allow-flash="allowFlash"
      @release-focus="emit('release-focus')"
    />
  </div>
</template>
