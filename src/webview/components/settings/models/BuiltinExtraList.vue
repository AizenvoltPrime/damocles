<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { storeToRefs } from 'pinia';
import { CircleAlert, CircleCheck, Plus, Trash2 } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import type { SettingsAccountId } from '@shared/settings-sections';
import type { UserModelRowModel } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { useSettingsStore } from '@/stores/useSettingsStore';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import ModelChips from './ModelChips.vue';
import { focusLeftOn, type BuiltinChange } from './builtin-change';

const props = defineProps<{
  account: SettingsAccountId;
  extras: readonly UserModelRowModel[];
  /** Every credential of the provider bills flat (`BuiltinProviderModels.flatFee`). */
  flatFee: boolean;
  change: BuiltinChange;
  /** Core's saved line of the last save on this page. */
  saved: LocalizedText | undefined;
}>();

const emit = defineEmits<{
  (e: 'add'): void;
  (e: 'edit', modelId: string): void;
  (e: 'removed'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const { availableModels } = storeToRefs(useSettingsStore());

/** The picker's Unpriced mark, which core sets by the credential's billing; the definition's prices for a model core does not list. */
function unpriced(extra: UserModelRowModel): boolean {
  const published = availableModels.value.find((model) => model.value === extra.value);
  return published ? published.pricing === 'unpriced' : !props.flatFee && extra.definition.cost === undefined;
}
const addButton = ref<HTMLButtonElement | null>(null);
// core's reason the last Remove was refused, until the next one
const refusal = ref<string | null>(null);

async function remove(change: BuiltinChange, modelId: string): Promise<void> {
  const sent = change.send({ kind: 'removeExtra', modelId });
  if (!sent) return;
  refusal.value = null;
  const ack = await sent;
  if (!ack.ok) {
    refusal.value = ack.errors.map((error) => rt(error.message)).join(' ');
    return;
  }
  emit('removed');
  const lost = focusLeftOn(modelId);
  await nextTick();
  if (lost) addButton.value?.focus();
}
</script>

<template>
  <div class="sm-group-head mt-6 flex items-center gap-2">
    <span class="flex-1">{{ t('settingsModal.models.builtin.extraModels') }}</span>
    <button
      ref="addButton"
      type="button"
      class="sm-button tracking-normal normal-case"
      data-opener="builtin-add-extra"
      data-testid="builtin-add-extra"
      @click="emit('add')"
    >
      <Plus
        class="size-3"
        aria-hidden="true"
      />{{ t('settingsModal.models.builtin.addModel') }}
    </button>
  </div>
  <p class="mb-2 text-12 text-(--d-muted) text-pretty">
    {{ t('settingsModal.models.builtin.extraHint') }}
  </p>
  <TransitionGroup
    tag="ul"
    class="border-(--d-border) has-[li]:border-t"
    :aria-label="t('settingsModal.models.builtin.extraModels')"
    enter-active-class="d-row-arrive"
    leave-active-class="t-up-leave-active d-leave-tuck"
    data-testid="builtin-extras"
  >
    <li
      v-for="extra in extras"
      :key="extra.id"
      class="flex flex-wrap items-start gap-x-4 gap-y-2 border-b border-(--d-border) py-3"
      :data-model="extra.id"
    >
      <div class="flex min-w-0 flex-[1_1_15rem] gap-2.5">
        <span class="flex size-6 flex-none items-center justify-center rounded-6 border border-(--d-border) bg-(--d-panel) *:size-3.5">
          <ProviderLogo :provider="account" />
        </span>
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1 font-medium">
            <span class="wrap-anywhere">{{ extra.name }}</span>
            <span
              v-if="extra.definition.name"
              class="font-mono text-11.5 font-normal wrap-anywhere text-(--d-faint-text)"
            >{{ extra.id }}</span>
          </div>
          <ModelChips
            :context-window="extra.definition.contextWindow"
            :tools="false"
            :vision="extra.definition.input?.includes('image') === true"
            :thinking="extra.definition.reasoning === true"
            :chat-only="false"
            :unpriced="unpriced(extra)"
          />
        </div>
      </div>
      <div class="ml-auto flex flex-wrap items-center justify-end gap-1.5 @max-[28rem]/settings:ml-8.5 @max-[28rem]/settings:justify-start">
        <button
          type="button"
          class="sm-button"
          :aria-label="t('settingsModal.models.builtin.editLabel', { name: extra.name })"
          :data-opener="`builtin-extra:${extra.id}`"
          data-testid="builtin-extra-edit"
          @click="emit('edit', extra.id)"
        >
          {{ t('settingsModal.models.edit') }}
        </button>
        <button
          type="button"
          class="sm-icon-button"
          :aria-label="t('settingsModal.models.builtin.removeLabel', { name: extra.name })"
          :title="t('settingsModal.models.builtin.removeLabel', { name: extra.name })"
          :aria-disabled="change.pending.value !== null ? 'true' : undefined"
          data-testid="builtin-extra-remove"
          @click="remove(change, extra.id)"
        >
          <Trash2
            class="size-3.5"
            aria-hidden="true"
          />
        </button>
      </div>
    </li>
  </TransitionGroup>
  <p
    v-if="refusal"
    class="d-tuck-in mt-2 flex items-start gap-1.5 text-12 text-(--d-danger-text)"
    role="alert"
    data-testid="builtin-extras-refused"
  >
    <CircleAlert
      class="mt-0.5 size-3.5 flex-none"
      aria-hidden="true"
    /><span class="min-w-0 wrap-anywhere">{{ refusal }}</span>
  </p>
  <p
    role="status"
    class="text-12 text-(--d-success-text) empty:hidden"
    data-testid="builtin-extras-status"
  >
    <span
      v-if="saved"
      class="d-swap-in mt-2 flex items-center gap-1.5"
    >
      <CircleCheck
        class="d-state-icon size-3.5 flex-none"
        aria-hidden="true"
      />{{ rt(saved) }}
    </span>
  </p>
</template>
