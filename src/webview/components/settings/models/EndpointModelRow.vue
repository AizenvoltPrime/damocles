<script setup lang="ts">
import { computed, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronRight, Cpu, FileJson, Info, Trash2 } from 'lucide-vue-next';
import type { SegmentedOption } from '@/components/SegmentedToggle.vue';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Checkbox } from '@/components/ui/checkbox';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { modelFamilyLogo } from '@/components/icons/provider-logos';
import SettingSeg from '../controls/SettingSeg.vue';
import SettingSwitch from '../controls/SettingSwitch.vue';
import EndpointField from './EndpointField.vue';
import EndpointHeaderList from './EndpointHeaderList.vue';
import ModelChips from './ModelChips.vue';
import { apiLabel } from './endpoint-presets';
import { inputText, OPENAI_COMPLETIONS_FLAGS, PI_THINKING_LEVELS, PRICE_FIELDS, type FormModel, type PriceField } from './endpoint-form';

const props = defineProps<{
  index: number;
  /** The provider's API, which a model without its own `api` uses. */
  api: string;
}>();

const model = defineModel<FormModel>({ required: true });

const emit = defineEmits<{
  (e: 'remove'): void;
  (e: 'openFile'): void;
}>();

const { t } = useI18n();
const thinkingLabelId = useId();
const imageLabelId = useId();
const priceHintId = useId();
const path = computed(() => `models.${props.index}`);

const familyLogo = computed(() => modelFamilyLogo(model.value.id));
const shownName = computed(() => model.value.name.trim() || model.value.id.trim() || t('settingsModal.models.endpoint.newModel'));
const modelApi = computed(() => model.value.base.api ?? props.api);

const thinkingOptions = computed<SegmentedOption<'off' | 'levels'>[]>(() => [
  { value: 'off', label: t('settingsModal.models.endpoint.thinkingOff') },
  { value: 'levels', label: t('settingsModal.models.endpoint.thinkingLevels') },
]);

const PRICE_LABELS: Readonly<Record<PriceField, string>> = {
  input: 'settingsModal.models.endpoint.priceInput',
  output: 'settingsModal.models.endpoint.priceOutput',
  cacheRead: 'settingsModal.models.endpoint.priceCacheRead',
  cacheWrite: 'settingsModal.models.endpoint.priceCacheWrite',
};
const priced = computed(() => PRICE_FIELDS.some((field) => inputText(model.value.price[field]) !== ''));

// The OpenAI Chat Completions flags of the design, plus every boolean flag the definition already sets.
const flags = computed(() => {
  const own = Object.entries(model.value.compat).filter(([, value]) => typeof value === 'boolean').map(([flag]) => flag);
  const offered: readonly string[] = modelApi.value === 'openai-completions' ? OPENAI_COMPLETIONS_FLAGS : [];
  return [...new Set([...offered, ...own])];
});
const flagCount = computed(() => Object.keys(model.value.compat).length);

function setFlag(flag: string, on: boolean): void {
  const next = { ...model.value.compat };
  if (on) next[flag] = true;
  else delete next[flag];
  model.value.compat = next;
}
</script>

<template>
  <li
    class="min-w-0 rounded-10 border border-(--d-border2) bg-(--d-card) transition-colors has-[>[data-state=open]]:border-[color-mix(in_srgb,var(--d-accent-fill)_45%,var(--d-border2))]"
    :class="model.arrived && 'd-row-arrive'"
    data-testid="endpoint-model-row"
    :data-model="model.id"
  >
    <Collapsible v-model:open="model.open">
      <div class="flex items-center gap-1 p-1">
        <CollapsibleTrigger class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-8 px-2 py-1.5 text-left hover:bg-(--d-hover)">
          <ChevronRight
            class="size-3.5 flex-none text-(--d-faint) transition-transform duration-200"
            :class="model.open && 'rotate-90'"
            aria-hidden="true"
          />
          <span class="flex size-5 flex-none items-center justify-center *:size-4">
            <ProviderLogo
              v-if="familyLogo"
              :provider="familyLogo"
            />
            <Cpu
              v-else
              class="text-(--d-faint)"
              aria-hidden="true"
            />
          </span>
          <span class="flex min-w-0 flex-[1_1_9rem] flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span class="font-mono text-12 wrap-anywhere text-(--d-text)">{{ model.id.trim() || t('settingsModal.models.endpoint.newModel') }}</span>
            <span
              v-if="model.name.trim()"
              class="text-12 wrap-anywhere text-(--d-muted)"
            >{{ model.name }}</span>
          </span>
          <ModelChips
            :context-window="inputText(model.contextWindow) === '' ? undefined : Number(model.contextWindow)"
            :tools="model.toolCalling === 'yes'"
            :vision="model.image"
            :thinking="model.reasoning"
            :chat-only="model.toolCalling === 'no'"
            :unpriced="!priced"
          />
        </CollapsibleTrigger>
        <button
          type="button"
          class="sm-icon-button"
          :aria-label="t('settingsModal.models.endpoint.removeModel', { name: shownName })"
          :title="t('settingsModal.models.endpoint.removeModel', { name: shownName })"
          data-testid="endpoint-model-remove"
          @click="emit('remove')"
        >
          <Trash2
            class="size-3.5"
            aria-hidden="true"
          />
        </button>
      </div>
      <p
        v-if="model.toolCalling === 'no'"
        class="d-tuck-in mx-3 mb-2.5 ml-11.5 flex items-start gap-1.5 text-11.5/snug text-pretty text-(--d-warning-text) @max-[28rem]/settings:ml-3"
        role="note"
        data-testid="endpoint-model-chat-only"
      >
        <Info
          class="mt-0.5 size-3 flex-none"
          aria-hidden="true"
        />
        <span>{{ t('settingsModal.models.endpoint.chatOnlyNote') }}</span>
      </p>
      <p
        v-if="model.ownAddress"
        class="d-tuck-in mx-3 mb-2.5 ml-11.5 flex items-start gap-1.5 text-11.5/snug text-pretty text-(--d-muted) @max-[28rem]/settings:ml-3"
        role="note"
        data-testid="endpoint-model-own-address"
      >
        <Info
          class="mt-0.5 size-3 flex-none"
          aria-hidden="true"
        />
        <span class="min-w-0 wrap-anywhere">{{ t('settingsModal.models.endpoint.ownAddressNote', { host: model.ownAddress }) }}</span>
      </p>
      <CollapsibleContent>
        <div class="flex flex-col gap-3.5 border-t border-(--d-border) px-3.5 pt-3.5 pb-4">
          <div class="grid grid-cols-1 gap-x-4 gap-y-3.5 @min-[45rem]/settings:grid-cols-2">
            <EndpointField
              :label="t('settingsModal.models.endpoint.modelId')"
              :path="`${path}.id`"
            >
              <template #default="{ id, describedby, invalid }">
                <input
                  :id="id"
                  v-model="model.id"
                  type="text"
                  spellcheck="false"
                  autocomplete="off"
                  :aria-describedby="describedby"
                  :aria-invalid="invalid ? 'true' : undefined"
                  :data-field="`${path}.id`"
                >
              </template>
            </EndpointField>
            <EndpointField
              :label="t('settingsModal.models.endpoint.displayName')"
              :path="`${path}.name`"
            >
              <template #default="{ id, describedby, invalid }">
                <input
                  :id="id"
                  v-model="model.name"
                  type="text"
                  class="font-sans!"
                  autocomplete="off"
                  :aria-describedby="describedby"
                  :aria-invalid="invalid ? 'true' : undefined"
                  :data-field="`${path}.name`"
                >
              </template>
            </EndpointField>
            <EndpointField
              :label="t('settingsModal.models.endpoint.contextWindow')"
              :path="`${path}.contextWindow`"
            >
              <template #default="{ id, describedby, invalid }">
                <input
                  :id="id"
                  v-model="model.contextWindow"
                  type="number"
                  min="1"
                  step="1"
                  inputmode="numeric"
                  :aria-describedby="describedby"
                  :aria-invalid="invalid ? 'true' : undefined"
                  :data-field="`${path}.contextWindow`"
                >
                <span
                  class="sm-input-affix"
                  aria-hidden="true"
                >{{ t('settingsModal.models.endpoint.tokens') }}</span>
              </template>
            </EndpointField>
            <EndpointField
              :label="t('settingsModal.models.endpoint.maxOutput')"
              :path="`${path}.maxTokens`"
            >
              <template #default="{ id, describedby, invalid }">
                <input
                  :id="id"
                  v-model="model.maxTokens"
                  type="number"
                  min="1"
                  step="1"
                  inputmode="numeric"
                  :aria-describedby="describedby"
                  :aria-invalid="invalid ? 'true' : undefined"
                  :data-field="`${path}.maxTokens`"
                >
                <span
                  class="sm-input-affix"
                  aria-hidden="true"
                >{{ t('settingsModal.models.endpoint.tokens') }}</span>
              </template>
            </EndpointField>
          </div>

          <div class="flex flex-col gap-1.5">
            <span
              :id="thinkingLabelId"
              class="sm-field-label"
            >{{ t('settingsModal.models.endpoint.thinking') }}</span>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
              <SettingSeg
                :model-value="model.reasoning ? 'levels' : 'off'"
                :options="thinkingOptions"
                :label="t('settingsModal.models.endpoint.thinking')"
                @update:model-value="(value) => (model.reasoning = value === 'levels')"
              />
              <!-- core's EffortLevel set for the saved model; other levels are set in the thinking level map under Advanced -->
              <ul
                v-if="model.reasoning && model.effortLevels.length > 0"
                class="d-tuck-in flex flex-wrap gap-1.5"
                :aria-label="t('settingsModal.models.endpoint.thinkingLevelsLabel')"
                data-testid="endpoint-model-levels"
              >
                <li
                  v-for="level in model.effortLevels"
                  :key="level"
                  class="inline-flex min-h-6.5 items-center rounded-4xl border border-[color-mix(in_srgb,var(--d-accent-fill)_50%,transparent)] bg-(--d-accent-soft) px-2.5 text-12 text-(--d-accent-text)"
                >
                  {{ t(`settingsModal.effort.${level}`) }}
                </li>
              </ul>
            </div>
          </div>

          <div class="flex items-center justify-between gap-3">
            <span
              :id="imageLabelId"
              class="sm-field-label"
            >{{ t('settingsModal.models.endpoint.imageInput') }}</span>
            <SettingSwitch
              v-model="model.image"
              :aria-labelledby="imageLabelId"
            />
          </div>

          <fieldset class="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
            <legend class="sm-field-label mb-2 p-0">
              {{ t('settingsModal.models.endpoint.price') }}
            </legend>
            <div class="grid grid-cols-2 gap-x-3 gap-y-2.5 @min-[45rem]/settings:grid-cols-4">
              <EndpointField
                v-for="field in PRICE_FIELDS"
                :key="field"
                :label="t(PRICE_LABELS[field])"
                :path="`${path}.cost.${field}`"
              >
                <template #default="{ id, describedby, invalid }">
                  <span
                    class="text-11.5 text-(--d-faint)"
                    aria-hidden="true"
                  >$</span>
                  <input
                    :id="id"
                    v-model="model.price[field]"
                    type="number"
                    min="0"
                    step="any"
                    inputmode="decimal"
                    :aria-describedby="[describedby, priceHintId].filter(Boolean).join(' ')"
                    :aria-invalid="invalid ? 'true' : undefined"
                    :data-field="`${path}.cost.${field}`"
                  >
                </template>
              </EndpointField>
            </div>
            <p
              :id="priceHintId"
              class="sm-hint"
            >
              {{ t('settingsModal.models.endpoint.priceHint') }}
            </p>
          </fieldset>

          <Collapsible
            v-model:open="model.advancedOpen"
            class="border-t border-dashed border-(--d-border2) pt-2.5"
          >
            <CollapsibleTrigger
              class="-ml-1.5 inline-flex items-center gap-1.5 rounded-6 px-1.5 py-1 text-12 font-medium text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text)"
              data-testid="endpoint-model-advanced"
            >
              <ChevronRight
                class="size-3.5 transition-transform duration-200"
                :class="model.advancedOpen && 'rotate-90'"
                aria-hidden="true"
              />{{ t('settingsModal.models.endpoint.advanced') }}
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div class="mt-3 flex flex-col gap-4">
                <div class="flex flex-col gap-2">
                  <p class="text-12 font-semibold">
                    {{ t('settingsModal.models.endpoint.thinkingMap') }}
                  </p>
                  <div class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-x-4 gap-y-2">
                    <label
                      v-for="level in PI_THINKING_LEVELS"
                      :key="level"
                      class="flex min-w-0 items-center gap-2.5"
                    >
                      <span class="w-14 flex-none font-mono text-11.5 text-(--d-muted)">{{ level }}</span>
                      <span class="sm-input sm-input-fill">
                        <input
                          v-model="model.levelMap[level]"
                          type="text"
                          spellcheck="false"
                          autocomplete="off"
                          :placeholder="level"
                        >
                      </span>
                    </label>
                  </div>
                </div>
                <div class="flex flex-col gap-2">
                  <p class="text-12 font-semibold">
                    {{ t('settingsModal.models.endpoint.sampling') }}
                  </p>
                  <div class="grid grid-cols-1 gap-x-4 gap-y-3 @min-[45rem]/settings:grid-cols-2">
                    <EndpointField
                      :label="t('settingsModal.models.endpoint.temperature')"
                      :path="`${path}.samplingParams.temperature`"
                    >
                      <template #default="{ id, describedby, invalid }">
                        <input
                          :id="id"
                          v-model="model.temperature"
                          type="number"
                          min="0"
                          step="any"
                          inputmode="decimal"
                          placeholder="0.7"
                          :aria-describedby="describedby"
                          :aria-invalid="invalid ? 'true' : undefined"
                          :data-field="`${path}.samplingParams.temperature`"
                        >
                      </template>
                    </EndpointField>
                    <EndpointField
                      :label="t('settingsModal.models.endpoint.topP')"
                      :path="`${path}.samplingParams.top_p`"
                    >
                      <template #default="{ id, describedby, invalid }">
                        <input
                          :id="id"
                          v-model="model.topP"
                          type="number"
                          min="0"
                          max="1"
                          step="any"
                          inputmode="decimal"
                          placeholder="0.95"
                          :aria-describedby="describedby"
                          :aria-invalid="invalid ? 'true' : undefined"
                          :data-field="`${path}.samplingParams.top_p`"
                        >
                      </template>
                    </EndpointField>
                  </div>
                </div>
                <EndpointHeaderList
                  v-model="model.headers"
                  :label="t('settingsModal.models.endpoint.modelHeaders')"
                  :path="`${path}.headers`"
                  :secrets="false"
                />
                <div
                  v-if="flags.length > 0"
                  class="flex flex-col gap-2"
                >
                  <p class="text-12 font-semibold">
                    {{ t('settingsModal.models.endpoint.compatibility') }}
                  </p>
                  <div class="rounded-9 border border-(--d-border) px-3 py-2.5">
                    <div class="mb-2 flex flex-wrap items-center gap-2 text-12">
                      <span>{{ apiLabel(modelApi, t) }}</span>
                      <span
                        class="rounded-5 bg-(--d-accent-soft) px-1.5 text-10.5/4 text-(--d-accent-text)"
                        data-testid="endpoint-model-flag-count"
                      >{{ t('settingsModal.models.endpoint.flagsSet', { n: flagCount }, flagCount) }}</span>
                    </div>
                    <ul class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-4 gap-y-1.5">
                      <li
                        v-for="flag in flags"
                        :key="flag"
                      >
                        <label class="flex min-w-0 items-center gap-2 text-11.5 wrap-anywhere">
                          <Checkbox
                            :checked="model.compat[flag] === true"
                            class="border-(--d-border2) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent)"
                            @update:checked="(on: boolean) => setFlag(flag, on)"
                          />
                          <span class="font-mono">{{ flag }}</span>
                        </label>
                      </li>
                    </ul>
                  </div>
                </div>
                <div>
                  <button
                    type="button"
                    class="inline-flex items-center gap-1.5 text-12 text-(--d-accent-text) hover:underline"
                    @click="emit('openFile')"
                  >
                    <FileJson
                      class="size-3.5"
                      aria-hidden="true"
                    />{{ t('settingsModal.models.endpoint.editAsJson') }}
                  </button>
                </div>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      </CollapsibleContent>
    </Collapsible>
  </li>
</template>
