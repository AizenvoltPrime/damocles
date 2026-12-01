<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronRight, CircleAlert, Pencil } from 'lucide-vue-next';
import type { SettingsAccountId } from '@shared/settings-sections';
import type { BuiltinListedModel, BuiltinModelOverride } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { focusLeftOn, type BuiltinChange } from './builtin-change';
import { tokenCount } from './endpoint-presets';

const props = defineProps<{
  account: SettingsAccountId;
  listed: readonly BuiltinListedModel[];
  overrides: readonly { modelId: string; override: BuiltinModelOverride }[];
  change: BuiltinChange;
}>();

const emit = defineEmits<{
  (e: 'change', modelId: string | undefined): void;
}>();

const { t, locale } = useI18n();
const { rt } = useLocalizedText();
const changeButton = ref<HTMLButtonElement | null>(null);
// core's reason the last Reset was refused, until the next one
const refusal = ref<string | null>(null);

const tokens = (n: number): string => tokenCount(n, t, locale.value);
const onOff = (on: boolean): string => (on ? t('settingsModal.models.builtin.on') : t('settingsModal.models.endpoint.thinkingOff'));

interface Diff {
  label: string;
  was: string;
  now: string;
}

function diffs(model: BuiltinListedModel | undefined, override: BuiltinModelOverride): Diff[] {
  const list: Diff[] = [];
  if (override.name !== undefined) list.push({ label: t('settingsModal.models.endpoint.displayName'), was: model?.name ?? '', now: override.name });
  if (override.contextWindow !== undefined) {
    list.push({ label: t('settingsModal.models.endpoint.contextWindow'), was: model?.contextWindow === undefined ? '' : tokens(model.contextWindow), now: tokens(override.contextWindow) });
  }
  if (override.maxTokens !== undefined) {
    list.push({ label: t('settingsModal.models.endpoint.maxOutput'), was: model?.maxTokens === undefined ? '' : tokens(model.maxTokens), now: tokens(override.maxTokens) });
  }
  if (override.reasoning !== undefined) {
    list.push({ label: t('settingsModal.models.endpoint.thinking'), was: model?.reasoning ? t('settingsModal.models.endpoint.thinkingLevels') : t('settingsModal.models.endpoint.thinkingOff'), now: override.reasoning ? t('settingsModal.models.endpoint.thinkingLevels') : t('settingsModal.models.endpoint.thinkingOff') });
  }
  if (override.input !== undefined) {
    list.push({ label: t('settingsModal.models.endpoint.imageInput'), was: onOff(model?.input.includes('image') === true), now: onOff(override.input.includes('image')) });
  }
  if (override.thinkingLevelMap !== undefined) {
    list.push({ label: t('settingsModal.models.endpoint.thinkingMap'), was: '', now: t('settingsModal.models.builtin.custom') });
  }
  return list;
}

const rows = computed(() => props.overrides.map(({ modelId, override }) => {
  const model = props.listed.find((candidate) => candidate.id === modelId);
  return { modelId, name: model?.name ?? modelId, diffs: diffs(model, override) };
}));

async function reset(modelId: string): Promise<void> {
  const sent = props.change.send({ kind: 'resetOverride', modelId });
  if (!sent) return;
  refusal.value = null;
  const ack = await sent;
  if (!ack.ok) {
    refusal.value = ack.errors.map((error) => rt(error.message)).join(' ');
    return;
  }
  const lost = focusLeftOn(modelId);
  await nextTick();
  if (lost) changeButton.value?.focus();
}
</script>

<template>
  <div class="sm-group-head mt-6 flex items-center gap-2">
    <span class="flex-1">{{ t('settingsModal.models.builtin.changedModels') }}</span>
    <button
      ref="changeButton"
      type="button"
      class="sm-button tracking-normal normal-case"
      :disabled="listed.length === 0"
      data-opener="builtin-change-listed"
      data-testid="builtin-change-listed"
      @click="emit('change', undefined)"
    >
      <Pencil
        class="size-3"
        aria-hidden="true"
      />{{ t('settingsModal.models.builtin.changeListed') }}
    </button>
  </div>
  <p class="mb-2 text-12 text-(--d-muted) text-pretty">
    {{ t('settingsModal.models.builtin.changedHint') }}
  </p>
  <TransitionGroup
    tag="ul"
    class="border-(--d-border) has-[li]:border-t"
    :aria-label="t('settingsModal.models.builtin.changedModels')"
    enter-active-class="d-row-arrive"
    leave-active-class="t-up-leave-active d-leave-tuck"
    data-testid="builtin-changed"
  >
    <li
      v-for="row in rows"
      :key="row.modelId"
      class="flex flex-wrap items-start gap-x-4 gap-y-2 border-b border-(--d-border) py-3"
      :data-model="row.modelId"
    >
      <div class="flex min-w-0 flex-[1_1_15rem] gap-2.5">
        <span class="flex size-6 flex-none items-center justify-center rounded-6 border border-(--d-border) bg-(--d-panel) *:size-3.5">
          <ProviderLogo :provider="account" />
        </span>
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1 font-medium">
            <span class="wrap-anywhere">{{ row.name }}</span>
            <span class="font-mono text-11.5 font-normal wrap-anywhere text-(--d-faint-text)">{{ row.modelId }}</span>
            <!-- an override of keys core does not read has no diff to count -->
            <span class="self-center rounded-5 bg-(--d-hover) px-1.5 text-10.5/4 font-normal text-(--d-muted)">{{ row.diffs.length > 0
              ? t('settingsModal.models.builtin.changedCount', { n: row.diffs.length }, row.diffs.length)
              : t('settingsModal.models.builtin.setInModelsJson') }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <template
              v-for="(diff, index) in row.diffs"
              :key="diff.label"
            >
              <span
                v-if="index > 0"
                class="text-(--d-faint)"
                aria-hidden="true"
              >·</span>
              <span
                class="inline-flex flex-wrap items-center gap-1.25 text-11.5 text-(--d-muted)"
                data-testid="builtin-changed-diff"
              >
                {{ diff.label }}
                <s
                  v-if="diff.was"
                  class="text-(--d-faint)"
                ><span class="sr-only">{{ `${t('settingsModal.models.builtin.was')} ` }}</span>{{ diff.was }}</s>
                <ChevronRight
                  class="size-3"
                  aria-hidden="true"
                />
                <b class="font-semibold text-(--d-text)">{{ diff.now }}</b>
              </span>
            </template>
          </div>
        </div>
      </div>
      <div class="ml-auto flex flex-wrap items-center justify-end gap-1.5 @max-[28rem]/settings:ml-8.5 @max-[28rem]/settings:justify-start">
        <button
          type="button"
          class="sm-button"
          :aria-label="t('settingsModal.models.builtin.editLabel', { name: row.name })"
          :data-opener="`builtin-override:${row.modelId}`"
          data-testid="builtin-changed-edit"
          @click="emit('change', row.modelId)"
        >
          {{ t('settingsModal.models.edit') }}
        </button>
        <button
          type="button"
          class="sm-button border-transparent"
          :aria-label="t('settingsModal.models.builtin.resetLabel', { name: row.name })"
          :aria-disabled="change.pending.value !== null ? 'true' : undefined"
          data-testid="builtin-changed-reset"
          @click="reset(row.modelId)"
        >
          {{ t('settingsModal.models.builtin.resetToDefault') }}
        </button>
      </div>
    </li>
  </TransitionGroup>
  <p
    v-if="refusal"
    class="d-tuck-in mt-2 flex items-start gap-1.5 text-12 text-(--d-danger-text)"
    role="alert"
    data-testid="builtin-changed-refused"
  >
    <CircleAlert
      class="mt-0.5 size-3.5 flex-none"
      aria-hidden="true"
    /><span class="min-w-0 wrap-anywhere">{{ refusal }}</span>
  </p>
</template>
