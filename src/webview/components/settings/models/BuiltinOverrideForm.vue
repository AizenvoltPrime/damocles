<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { LoaderCircle, RotateCcw } from 'lucide-vue-next';
import type { BuiltinListedModel, BuiltinModelOverride, UserModelFieldError } from '@shared/user-models';
import type { SegmentedOption } from '@/components/SegmentedToggle.vue';
import { renderText } from '@/composables/useLocalizedText';
import SettingSelect, { type SelectOption } from '../controls/SettingSelect.vue';
import SettingSeg from '../controls/SettingSeg.vue';
import SettingSwitch from '../controls/SettingSwitch.vue';
import SubPageShell from './SubPageShell.vue';
import EndpointField from './EndpointField.vue';
import { provideEndpointErrors } from './endpoint-errors';
import type { BuiltinChange } from './builtin-change';
import { inputText, type NumberInput } from './endpoint-form';
import { useSettingsLeaveGuard } from '../leave-guard';

const props = defineProps<{
  providerName: string;
  change: BuiltinChange;
  /** pi's models of the provider, before any change. */
  listed: readonly BuiltinListedModel[];
  overrides: readonly { modelId: string; override: BuiltinModelOverride }[];
  /** The listed model the page opens on. */
  modelId: string;
}>();

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'saved'): void;
}>();

const { t } = useI18n();
const imageLabelId = useId();

const selected = ref(props.modelId);
const listedModel = computed(() => props.listed.find((model) => model.id === selected.value));
const current = computed(() => props.overrides.find((entry) => entry.modelId === selected.value)?.override);

const name = ref('');
const contextWindow = ref<NumberInput>('');
const maxTokens = ref<NumberInput>('');
const reasoning = ref(false);
const image = ref(false);

// The change as the form showed it when it last filled, which the leave question compares with.
let opened = '';

// Empty text fields keep pi's value; the switches show the model's value with the change applied.
function fill(): void {
  const override = current.value ?? {};
  const base = listedModel.value;
  name.value = override.name ?? '';
  contextWindow.value = override.contextWindow === undefined ? '' : String(override.contextWindow);
  maxTokens.value = override.maxTokens === undefined ? '' : String(override.maxTokens);
  reasoning.value = override.reasoning ?? base?.reasoning ?? false;
  image.value = (override.input ?? base?.input ?? []).includes('image');
  opened = JSON.stringify(overrideOf());
}
fill();

// Another model refills the form, so it asks first about the shown model's unsaved change.
function pick(modelId: string): void {
  leaveThen(() => {
    selected.value = modelId;
    errors.value = [];
    fill();
  });
}

const modelOptions = computed<SelectOption<string>[]>(() => props.listed.map((model) => ({ value: model.id, label: `${model.name} (${model.id})` })));
const thinkingOptions = computed<SegmentedOption<'off' | 'levels'>[]>(() => [
  { value: 'off', label: t('settingsModal.models.endpoint.thinkingOff') },
  { value: 'levels', label: t('settingsModal.models.endpoint.thinkingLevels') },
]);
const placeholder = (value: number | undefined): string | undefined => (value === undefined ? undefined : String(value));

const FIELDS = new Set(['name', 'contextWindow', 'maxTokens']);
const errors = ref<readonly UserModelFieldError[]>([]);
const formErrors = provideEndpointErrors(errors, ref(new Set()));
const unplaced = computed(() => errors.value.filter((error) => error.field === undefined || !FIELDS.has(error.field)).map((error) => renderText(error.message)));

// Only what differs from pi's model is written; a change the form does not show (a thinking level map) is kept.
function overrideOf(): BuiltinModelOverride {
  const base = listedModel.value;
  const next: BuiltinModelOverride = {};
  if (current.value?.thinkingLevelMap !== undefined) next.thinkingLevelMap = current.value.thinkingLevelMap;
  if (name.value.trim() !== '') next.name = name.value.trim();
  if (inputText(contextWindow.value) !== '') next.contextWindow = Number(contextWindow.value);
  if (inputText(maxTokens.value) !== '') next.maxTokens = Number(maxTokens.value);
  if (reasoning.value !== (base?.reasoning ?? false)) next.reasoning = reasoning.value;
  if (image.value !== (base?.input ?? []).includes('image')) next.input = image.value ? ['text', 'image'] : ['text'];
  return next;
}

const form = ref<HTMLFormElement | null>(null);
const saving = computed(() => props.change.pending.value === 'saveOverride');
const resetting = computed(() => props.change.pending.value === 'resetOverride');

/** Resolves whether core applied the change. */
async function settle(sent: ReturnType<BuiltinChange['send']>): Promise<boolean> {
  if (!sent) return false;
  const ack = await sent;
  if (ack.ok) {
    opened = JSON.stringify(overrideOf());
    emit('saved');
    return true;
  }
  errors.value = ack.errors;
  formErrors.seq.value += 1;
  await nextTick();
  const shown = new Set(ack.errors.map((error) => error.field));
  [...(form.value?.querySelectorAll<HTMLElement>('[data-field]') ?? [])].find((element) => shown.has(element.dataset['field']))?.focus();
  return false;
}

async function save(): Promise<boolean> {
  if (!form.value?.reportValidity()) return false;
  const next = overrideOf();
  if (Object.keys(next).length === 0) {
    if (current.value !== undefined) return settle(props.change.send({ kind: 'resetOverride', modelId: selected.value }));
    emit('back');
    return true;
  }
  return settle(props.change.send({ kind: 'saveOverride', modelId: selected.value, override: next }));
}

const leaveThen = useSettingsLeaveGuard({
  get name() {
    return listedModel.value?.name ?? selected.value;
  },
  dirty: () => JSON.stringify(overrideOf()) !== opened,
  canSave: () => true,
  save,
  discard: () => (opened = JSON.stringify(overrideOf())),
});

function reset(): void {
  void settle(props.change.send({ kind: 'resetOverride', modelId: selected.value }));
}
</script>

<template>
  <SubPageShell
    :title="t('settingsModal.models.builtin.changeListed')"
    :back="providerName"
    @back="leaveThen(() => emit('back'))"
  >
    <p class="max-w-[40rem] text-12.5 text-(--d-muted) text-pretty">
      {{ t('settingsModal.models.builtin.emptyKeeps') }}
    </p>
    <form
      ref="form"
      class="mt-3 flex max-w-176 min-w-0 flex-col gap-4"
      novalidate
      data-testid="builtin-override-form"
      @submit.prevent="save"
    >
      <div class="grid grid-cols-1 gap-4 @min-[28rem]/settings:grid-cols-2">
        <div class="sm-field col-span-full mb-0 w-full max-w-80 min-w-0">
          <span class="sm-field-label">{{ t('settingsModal.models.builtin.model') }}</span>
          <SettingSelect
            :model-value="selected"
            :options="modelOptions"
            :label="t('settingsModal.models.builtin.model')"
            @update:model-value="pick"
          />
        </div>
        <EndpointField
          :label="t('settingsModal.models.endpoint.displayName')"
          path="name"
        >
          <template #default="{ id, describedby, invalid }">
            <input
              :id="id"
              v-model="name"
              type="text"
              class="font-sans!"
              autocomplete="off"
              :placeholder="listedModel?.name"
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
              v-model="contextWindow"
              type="number"
              min="1"
              step="1"
              inputmode="numeric"
              :placeholder="placeholder(listedModel?.contextWindow)"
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
              v-model="maxTokens"
              type="number"
              min="1"
              step="1"
              inputmode="numeric"
              :placeholder="placeholder(listedModel?.maxTokens)"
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
        <!-- Built like EndpointField (label row, then a control row) so the switch sits level with the input beside it -->
        <div class="sm-field mb-0 min-w-0">
          <span
            class="sm-field-label invisible"
            aria-hidden="true"
          >&nbsp;</span>
          <div class="flex min-h-8 items-center gap-2.5">
            <SettingSwitch
              v-model="image"
              :aria-labelledby="imageLabelId"
            />
            <span
              :id="imageLabelId"
              class="sm-field-label"
            >{{ t('settingsModal.models.endpoint.imageInput') }}</span>
          </div>
        </div>
      </div>

      <div class="flex flex-col gap-1.5">
        <span class="sm-field-label">{{ t('settingsModal.models.endpoint.thinking') }}</span>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <SettingSeg
            :model-value="reasoning ? 'levels' : 'off'"
            :options="thinkingOptions"
            :label="t('settingsModal.models.endpoint.thinking')"
            @update:model-value="(value) => (reasoning = value === 'levels')"
          />
          <ul
            v-if="reasoning && listedModel && listedModel.effortLevels.length > 0"
            class="d-tuck-in flex flex-wrap gap-1.5"
            :aria-label="t('settingsModal.models.endpoint.thinkingLevelsLabel')"
          >
            <li
              v-for="level in listedModel.effortLevels"
              :key="level"
              class="inline-flex min-h-6.5 items-center rounded-4xl border border-[color-mix(in_srgb,var(--d-accent-fill)_50%,transparent)] bg-(--d-accent-soft) px-2.5 text-12 text-(--d-accent-text)"
            >
              {{ t(`settingsModal.effort.${level}`) }}
            </li>
          </ul>
        </div>
      </div>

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
        <button
          v-if="current"
          type="button"
          class="sm-button sm-button-danger"
          :aria-disabled="resetting ? 'true' : undefined"
          data-testid="builtin-override-reset"
          @click="reset"
        >
          <RotateCcw
            class="size-3.5"
            aria-hidden="true"
          />{{ t('settingsModal.models.builtin.resetToDefault') }}
        </button>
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
          data-testid="builtin-override-save"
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
