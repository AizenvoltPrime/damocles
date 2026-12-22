import { ref } from 'vue';
import { defineStore } from 'pinia';
import type { PendingFormInfo } from '@shared/types/forms';

/**
 * The forms the `BrowserRequestInput` tool waits on, oldest first.
 *
 * SECURITY: This store holds ONLY the form SCHEMA (`PendingFormInfo`). User-entered VALUES never
 * live here — they exist solely as component-local state inside `FormPrompt.vue`, are emitted once
 * via `submit(values)`, and are cleared on submit/cancel. Do not add a values ref to this store.
 */
export const useFormStore = defineStore('form', () => {
  const pendingForms = ref<PendingFormInfo[]>([]);

  function setForm(info: PendingFormInfo) {
    // The extension re-posts every pending prompt when the webview reports ready, so a form this store
    // already holds must not be shown twice against one settled extension promise.
    if (pendingForms.value.some((pending) => pending.toolUseId === info.toolUseId)) return;
    pendingForms.value = [...pendingForms.value, info];
  }

  function removeForm(toolUseId: string) {
    pendingForms.value = pendingForms.value.filter((pending) => pending.toolUseId !== toolUseId);
  }

  function $reset() {
    pendingForms.value = [];
  }

  return { pendingForms, setForm, removeForm, $reset };
});
