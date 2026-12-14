import { ref, watch, type Ref } from 'vue';
import type { ShellState } from '../../preload/shell-channels';

/**
 * True while a layout a chat switch brought is being patched in, so the frame renders it with no transition and no glide. The
 * browser starts a transition from the style it last computed, so the post flush forces a style flush of the document with the
 * new sizes in place before the transition comes back.
 */
export function useInstantLayout(state: () => ShellState): Readonly<Ref<boolean>> {
  const instant = ref(false);
  // the layout and its revision come in one state push: pre flush sets this before the component patches the new sizes
  watch(() => state().layoutRevision, () => {
    if (state().layoutCause === 'switch') instant.value = true;
  }, { flush: 'pre' });
  watch(instant, (now) => {
    if (!now) return;
    void document.documentElement.offsetWidth;
    instant.value = false;
  }, { flush: 'post' });
  return instant;
}
