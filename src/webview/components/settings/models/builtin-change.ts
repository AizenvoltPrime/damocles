import { onMounted, onUnmounted, ref, type Ref } from 'vue';
import type { LocalizedText } from '@shared/localized-text';
import type { SettingsAccountId } from '@shared/settings-sections';
import type { BuiltinModelsChange, UserModelFieldError } from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { newRequestId } from './endpoint-presets';

export interface BuiltinChangeAck {
  ok: boolean;
  errors: UserModelFieldError[];
  /** Core's "Saved. <n> models are in the picker." line. */
  saved?: LocalizedText | undefined;
}

export interface BuiltinChange {
  /** The change core is applying, so its control shows the wait; null while none is out. */
  readonly pending: Ref<BuiltinModelsChange['kind'] | null>;
  /** Sends one change at a time; undefined while another is out. */
  send(change: BuiltinModelsChange): Promise<BuiltinChangeAck> | undefined;
}

/**
 * Whether focus is where a change to the row of `modelId` left it, on the page or in that row, so moving it after the ack
 * takes it from nothing the user went on to.
 */
export function focusLeftOn(modelId: string): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active.closest(`[data-model="${CSS.escape(modelId)}"]`) !== null;
}

/** `changeBuiltinModels` for one built-in account, answered by core's ack. */
export function useBuiltinChange(account: () => SettingsAccountId): BuiltinChange {
  const { postMessage, onMessage } = usePlatformBridge();
  const pending = ref<BuiltinModelsChange['kind'] | null>(null);
  let requestId: string | null = null;
  let settle: ((ack: BuiltinChangeAck) => void) | null = null;

  let stop: (() => void) | null = null;
  onMounted(() => {
    stop = onMessage((message) => {
      if (message.type !== 'changeBuiltinModelsAck' || message.requestId !== requestId) return;
      const done = settle;
      requestId = null;
      settle = null;
      pending.value = null;
      done?.({ ok: message.ok, errors: message.errors, saved: message.saved });
    });
  });
  onUnmounted(() => stop?.());

  return {
    pending,
    send(change) {
      if (requestId !== null) return undefined;
      requestId = newRequestId('builtin-models');
      pending.value = change.kind;
      // A form's model is a reactive proxy, which the desktop bridge's structured clone refuses.
      postMessage({ type: 'changeBuiltinModels', requestId, account: account(), change: JSON.parse(JSON.stringify(change)) as BuiltinModelsChange });
      return new Promise((resolve) => (settle = resolve));
    },
  };
}
