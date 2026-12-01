import { computed, defineAsyncComponent, inject, onScopeDispose, provide, shallowRef, watch, type Component, type InjectionKey, type Ref } from 'vue';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import ModelsJsonEditorLoading from './ModelsJsonEditorLoading.vue';
import ModelsJsonEditorFailed from './ModelsJsonEditorFailed.vue';
import { newRequestId } from './endpoint-presets';
import { useAttachmentGeneration } from '../attachment-generation';

/** Unsaved editor text and the digest of the file text it was edited from, which its save names as its base. */
export interface ModelsJsonDraft {
  text: string;
  baseDigest: string;
  /** Whether core's check of this text found no problems; absent while no check of it has answered. */
  valid?: boolean;
}

export type ModelsJsonSaveAck = Extract<ExtensionToWebviewMessage, { type: 'saveUserModelsTextAck' }>;

/**
 * The raw editor's save: core checks `text` and writes it only while the file is still the text `baseDigest` names. One save at
 * a time, a second call joining the first. Resolves with core's answer, or null once none can arrive (a re-attach, the
 * caller's scope ending).
 */
export function useModelsJsonSave(): { saving: Readonly<Ref<boolean>>; save(draft: ModelsJsonDraft): Promise<ModelsJsonSaveAck | null> } {
  const { postMessage, onMessage } = usePlatformBridge();
  const pending = shallowRef<{ requestId: string; answer: Promise<ModelsJsonSaveAck | null>; resolve(ack: ModelsJsonSaveAck | null): void } | null>(null);

  function settle(ack: ModelsJsonSaveAck | null): void {
    const done = pending.value;
    pending.value = null;
    done?.resolve(ack);
  }

  const stop = onMessage((message) => {
    if (message.type === 'saveUserModelsTextAck' && message.requestId === pending.value?.requestId) settle(message);
  });
  watch(useAttachmentGeneration(), () => settle(null));
  onScopeDispose(() => {
    stop();
    settle(null);
  });

  function save(draft: ModelsJsonDraft): Promise<ModelsJsonSaveAck | null> {
    if (pending.value) return pending.value.answer;
    const requestId = newRequestId('user-models-save');
    let resolve: (ack: ModelsJsonSaveAck | null) => void = () => undefined;
    const answer = new Promise<ModelsJsonSaveAck | null>((done) => (resolve = done));
    pending.value = { requestId, answer, resolve };
    postMessage({ type: 'saveUserModelsText', requestId, text: draft.text, baseDigest: draft.baseDigest });
    return answer;
  }

  return { saving: computed(() => pending.value !== null), save };
}

export interface ModelsJsonEditorHandle {
  reveal(line: number, column: number): void;
  focus(): void;
}

const KEY: InjectionKey<Component> = Symbol('modelsJsonEditor');

/**
 * The editor surface of the raw models.json page: `modelValue` text with `update:modelValue`, `label` its accessible name, and an
 * exposed `reveal(line, column)` that moves the cursor there. Only the desktop settings overlay provides one, as an async
 * component: the webview bundle loads Monaco only through EditorOverlayHost (vite.config.ts MONACO_ENTRY).
 */
export function provideModelsJsonEditor(editor: Component): void {
  provide(KEY, editor);
}

/** The inline editor, or null where the host opens models.json in its own editor (VS Code). */
export function useModelsJsonEditor(): Component | null {
  return inject(KEY, null);
}

/**
 * An editor whose code loads on first use: the page's loading bar until it loads, and a notice if it cannot. A failed import
 * stays failed in the document's module map, so the notice offers no retry. delay 0: the bar follows the text's without a gap.
 */
export function lazyModelsJsonEditor(loader: () => Promise<Component | { default: Component }>): Component {
  return defineAsyncComponent({ loader, loadingComponent: ModelsJsonEditorLoading, errorComponent: ModelsJsonEditorFailed, delay: 0 });
}
