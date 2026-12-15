import { computed, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import type { ArtifactList } from '@shared/types/artifacts';
import { useSettingsStore } from './useSettingsStore';
import { useSessionStore } from './useSessionStore';

// The project's artifact listing as core sent it, which the gallery and the @ picker read.
// Thumbnails never enter this store (utils/artifact-thumbnails.ts).
export const useArtifactsStore = defineStore('artifacts', () => {
  const settingsStore = useSettingsStore();
  const sessionStore = useSessionStore();

  /** The host shows artifacts, the setting is on and the chat writes artifacts (the Tools snapshot's artifacts group). */
  const enabled = computed(() => settingsStore.hostCapabilities.artifacts === true
    && settingsStore.toolsSnapshot.groups.some((group) => group.group === 'artifacts' && group.enabled && group.available));

  const list = shallowRef<ArtifactList | null>(null);

  // a list belongs to the chat it was sent for; the header asks for the new chat's. A new chat's first session starting is the
  // same chat, whose list stays until core answers again.
  watch(() => sessionStore.selectedSessionId, (_next, previous) => {
    if (previous !== null) list.value = null;
  }, { flush: 'sync' });

  function setList(next: ArtifactList): void {
    list.value = next;
  }

  return { enabled, list, setList };
});
