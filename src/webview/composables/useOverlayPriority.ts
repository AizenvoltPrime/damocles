import { computed, type ComputedRef } from "vue";
import { useUIStore } from "@/stores";
import { usePromptNavigatorStore } from "@/stores/usePromptNavigatorStore";
import { usePromptQueueStore } from "@/stores/usePromptQueueStore";
import { openOverlayCount } from "@/composables/useOverlayEscape";

/** Whether a foreground surface other than the prompt navigator is up, which the navigator's toggle must leave alone. */
export function isForegroundOverlayOpen(): boolean {
  // Every full overlay registers in the overlay stack, the navigator's own entry and the rewind confirmation included.
  const navigatorEntries = usePromptNavigatorStore().isOpen ? 1 : 0;
  if (openOverlayCount() > navigatorEntries) return true;

  // Foreground surfaces outside this page's stack: the prompts sit in the composer dock, and desktop renders the settings
  // modal in its own overlay page.
  return useUIStore().showSettingsModal || usePromptQueueStore().shown !== null;
}

export function useForegroundOverlayOpen(): ComputedRef<boolean> {
  return computed(() => isForegroundOverlayOpen());
}
