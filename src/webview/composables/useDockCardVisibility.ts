import { toValue, type MaybeRefOrGetter } from 'vue';
import { useConnectionStore } from '@/stores/useConnectionStore';
import { usePromptQueueStore, type PromptKind } from '@/stores/usePromptQueueStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useKeepWholeInView } from './useKeepWholeInView';
import { useTrustedVisibility, type TrustedVisibility } from './useTrustedVisibility';

/**
 * The gate of a docked prompt's card, `kind` and `id` naming it in the queue: held from the moment the queue shows another
 * prompt or none, and quiet while the host is away, when the page says above the dimmed prompts why they are held.
 */
export function useDockCardVisibility(target: MaybeRefOrGetter<HTMLElement | null | undefined>, kind: PromptKind, id: MaybeRefOrGetter<string>): TrustedVisibility {
  const settings = useSettingsStore();
  const connection = useConnectionStore();
  const queue = usePromptQueueStore();
  const visibility = useTrustedVisibility(target, () => settings.hostCapabilities.damoclesTheme, {
    quiet: () => connection.awayShown,
    current: () => queue.isShown(kind, toValue(id)),
  });
  useKeepWholeInView(target, visibility.restartHold);
  return visibility;
}
