<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronRight, LoaderCircle } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import type { SettingsAccountId } from '@shared/settings-sections';
import { newBuiltinExtra, type UserModelFieldError, type UserModelRowModel } from '@shared/user-models';
import type { SegmentedOption } from '@/components/SegmentedToggle.vue';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { renderText } from '@/composables/useLocalizedText';
import SettingSeg from '../controls/SettingSeg.vue';
import SettingSwitch from '../controls/SettingSwitch.vue';
import SubPageShell from './SubPageShell.vue';
import EndpointField from './EndpointField.vue';
import ThinkingLevelMap from './ThinkingLevelMap.vue';
import { provideEndpointErrors } from './endpoint-errors';
import { definitionOf, formModel, formModelOfRow, PRICE_FIELDS, type PriceField } from './endpoint-form';
import type { BuiltinChange } from './builtin-change';
import { useSettingsLeaveGuard } from '../leave-guard';

const props = defineProps<{
  account: SettingsAccountId;
  providerName: string;
  change: BuiltinChange;
  /** The extra model being edited, while core still lists it. */
  extra?: UserModelRowModel | undefined;
  /** The id of the extra model being edited, which a save names even after the model left core's list; a new one when undefined. */
  previousId?: string | undefined;
  /** Every credential of the provider bills flat, so a price counts nothing: none is offered, and a saved one is kept as it is. */
  flatFee: boolean;
}>();

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'saved', saved: LocalizedText | undefined): void;
}>();

const { t } = useI18n();
const imageLabelId = useId();
const priceHintId = useId();

const model = ref(props.extra ? formModelOfRow(props.extra) : formModel(newBuiltinExtra(props.account)));
const title = computed(() => (props.previousId !== undefined
  ? t('settingsModal.models.endpoint.editTitle', { name: props.extra?.name ?? props.previousId })
  : t('settingsModal.models.builtin.addModel')));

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

// Core's error fields this form shows beside a control; any other error shows above the footer.
const FIELDS = new Set(['id', 'name', 'contextWindow', 'maxTokens']);
const errors = ref<readonly UserModelFieldError[]>([]);
const formErrors = provideEndpointErrors(errors, ref(new Set()));
const unplaced = computed(() => errors.value.filter((error) => error.field === undefined || !FIELDS.has(error.field)).map((error) => renderText(error.message)));

const form = ref<HTMLFormElement | null>(null);
const saving = computed(() => props.change.pending.value === 'saveExtra');

let opened = JSON.stringify(definitionOf(model.value));
const leaveThen = useSettingsLeaveGuard({
  get name() {
    return props.previousId !== undefined ? props.extra?.name ?? props.previousId : t('settingsModal.leave.names.newModel', { provider: props.providerName });
  },
  dirty: () => JSON.stringify(definitionOf(model.value)) !== opened,
  canSave: () => true,
  save,
  discard: () => (opened = JSON.stringify(definitionOf(model.value))),
});

/** Resolves whether core saved the model. */
async function save(): Promise<boolean> {
  if (!form.value?.reportValidity()) return false;
  const { previousId } = props;
  const sent = props.change.send({ kind: 'saveExtra', model: definitionOf(model.value), ...(previousId === undefined ? {} : { previousId }) });
  if (!sent) return false;
  const ack = await sent;
  if (ack.ok) {
    opened = JSON.stringify(definitionOf(model.value));
    emit('saved', ack.saved);
    return true;
  }
  errors.value = ack.errors;
  formErrors.seq.value += 1;
  await nextTick();
  const shown = new Set(ack.errors.map((error) => error.field));
  // Cancel or Back during the save unmounts the form before the refusal lands
  [...(form.value?.querySelectorAll<HTMLElement>('[data-field]') ?? [])].find((element) => shown.has(element.dataset['field']))?.focus();
  return false;
}
</script>

<template>
  <SubPageShell
    :title="title"
    :back="providerName"
    @back="leaveThen(() => emit('back'))"
  >
    <p class="flex items-center gap-2 text-12 text-(--d-muted)">
      <span class="flex size-4 flex-none items-center justify-center *:size-3.5">
        <ProviderLogo :provider="account" />
      </span>
      {{ t('settingsModal.models.builtin.usesCredential', { provider: providerName }) }}
    </p>
    <form
      ref="form"
      class="mt-3 flex max-w-176 min-w-0 flex-col gap-4"
      novalidate
      data-testid="builtin-extra-form"
      @submit.prevent="save"
    >
      <div class="grid grid-cols-1 gap-4 @min-[28rem]/settings:grid-cols-2">
        <EndpointField
          :label="t('settingsModal.models.endpoint.modelId')"
          path="id"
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
              data-field="id"
            >
          </template>
        </EndpointField>
        <EndpointField
          :label="t('settingsModal.models.endpoint.displayName')"
          path="name"
          optional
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
              data-field="name"
            >
          </template>
        </EndpointField>
        <EndpointField
          :label="t('settingsModal.models.endpoint.contextWindow')"
          path="contextWindow"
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
              data-field="contextWindow"
            >
            <span
              class="sm-input-affix"
              aria-hidden="true"
            >{{ t('settingsModal.models.endpoint.tokens') }}</span>
          </template>
        </EndpointField>
        <EndpointField
          :label="t('settingsModal.models.endpoint.maxOutput')"
          path="maxTokens"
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
              data-field="maxTokens"
            >
            <span
              class="sm-input-affix"
              aria-hidden="true"
            >{{ t('settingsModal.models.endpoint.tokens') }}</span>
          </template>
        </EndpointField>
      </div>

      <div class="flex flex-col gap-1.5">
        <span class="sm-field-label">{{ t('settingsModal.models.endpoint.thinking') }}</span>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <SettingSeg
            :model-value="model.reasoning ? 'levels' : 'off'"
            :options="thinkingOptions"
            :label="t('settingsModal.models.endpoint.thinking')"
            @update:model-value="(value) => (model.reasoning = value === 'levels')"
          />
          <!-- core's EffortLevel set for the saved model -->
          <ul
            v-if="model.reasoning && model.effortLevels.length > 0"
            class="d-tuck-in flex flex-wrap gap-1.5"
            :aria-label="t('settingsModal.models.endpoint.thinkingLevelsLabel')"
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

      <div class="flex items-center gap-2.5">
        <SettingSwitch
          v-model="model.image"
          :aria-labelledby="imageLabelId"
        />
        <span
          :id="imageLabelId"
          class="sm-field-label"
        >{{ t('settingsModal.models.endpoint.imageInput') }}</span>
      </div>

      <p
        v-if="flatFee"
        class="sm-hint"
        data-testid="builtin-extra-flat-fee"
      >
        {{ t('settingsModal.models.builtin.flatFeeNoPrice', { provider: providerName }) }}
      </p>
      <fieldset
        v-else
        class="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
      >
        <legend class="sm-field-label mb-2 p-0">
          {{ t('settingsModal.models.endpoint.price') }}
        </legend>
        <div class="grid grid-cols-2 gap-x-3 gap-y-2.5 @min-[28rem]/settings:grid-cols-4">
          <EndpointField
            v-for="field in PRICE_FIELDS"
            :key="field"
            :label="t(PRICE_LABELS[field])"
            :path="`cost.${field}`"
          >
            <template #default="{ id }">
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
                :aria-describedby="priceHintId"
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
          data-testid="builtin-extra-advanced"
        >
          <ChevronRight
            class="size-3.5 transition-transform duration-200"
            :class="model.advancedOpen && 'rotate-90'"
            aria-hidden="true"
          />{{ t('settingsModal.models.endpoint.advanced') }}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div class="mt-3">
            <ThinkingLevelMap v-model="model.levelMap" />
          </div>
        </CollapsibleContent>
      </Collapsible>

      <div
        v-if="unplaced.length > 0"
        :key="formErrors.seq.value"
        class="d-rise flex flex-col gap-1 rounded-9 border border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2.5 text-12 text-(--d-danger-text)"
        role="alert"
        data-testid="builtin-form-errors"
      >
        <p
          v-for="(message, index) in unplaced"
          :key="index"
        >
          {{ message }}
        </p>
      </div>

      <div class="sticky bottom-0 z-1 -mx-1 flex flex-wrap items-center gap-2 border-t border-(--d-border) bg-(--d-bg) px-1 py-3">
        <span class="flex-1 @max-[28rem]/settings:hidden" />
        <button
          type="button"
          class="sm-button @max-[28rem]/settings:flex-1"
          @click="emit('back')"
        >
          {{ t('settingsModal.models.endpoint.cancel') }}
        </button>
        <button
          type="submit"
          class="sm-button sm-button-primary min-w-20 @max-[28rem]/settings:flex-1"
          :aria-disabled="saving ? 'true' : undefined"
          data-testid="builtin-extra-save"
        >
          <LoaderCircle
            v-if="saving"
            class="d-spinning size-3.5"
            aria-hidden="true"
          />
          {{ saving ? t('settingsModal.models.endpoint.saving') : t('settingsModal.models.endpoint.save') }}
        </button>
      </div>
    </form>
  </SubPageShell>
</template>
