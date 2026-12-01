import { computed, type ComputedRef } from 'vue';
import { storeToRefs } from 'pinia';
import type { ModelInfo } from '@shared/types/settings';
import { isModelVendor, modelVendor } from '@shared/model-vendor';
import { useSettingsStore } from '@/stores/useSettingsStore';

/**
 * The chat's models whose vendor core lists in the picker, every model the user added (core sets `origin` on those), every
 * model of a provider without catalog models (OpenRouter's picked models carry no `origin`, and no picker switch exists for
 * it), plus the chat's current model; every model until core has said.
 */
export function usePickerModels(): ComputedRef<ModelInfo[]> {
  const { availableModels, activeModel, defaultModel, accountInfo } = storeToRefs(useSettingsStore());
  return computed(() => {
    const shown = accountInfo.value?.pickerProviders;
    if (!shown) return availableModels.value;
    const current = activeModel.value || defaultModel.value;
    return availableModels.value.filter((model) => {
      const vendor = modelVendor(model);
      return model.value === current || model.origin !== undefined || !isModelVendor(vendor) || shown.includes(vendor);
    });
  });
}
