<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { FileJson, LoaderCircle, Terminal, TriangleAlert } from 'lucide-vue-next';
import type { UserModelFieldError, UserModelsImportPreview, UserModelsImportProvider, UserModelsImportReference } from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { Checkbox } from '@/components/ui/checkbox';
import SubPageShell from './SubPageShell.vue';
import EndpointLogo from './EndpointLogo.vue';
import { newRequestId } from './endpoint-presets';
import { useAttachmentGeneration } from '../attachment-generation';
import { useLeaveSaveWait, useSettingsLeaveGuard } from '../leave-guard';

const props = defineProps<{
  preview: UserModelsImportPreview;
  /** The back link's text: the page the import started from. */
  back: string | undefined;
  /** Core's refusal of a save of the raw editor's text kept while this page is shown. */
  draftErrors: UserModelFieldError[];
}>();

const emit = defineEmits<{
  (e: 'cancel'): void;
  (e: 'imported', count: number): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const { postMessage, onMessage } = usePlatformBridge();
const usesTitleId = useId();

// Core decides each provider's starting state: one that runs a command starts unticked.
const chosen = ref<ReadonlySet<string>>(new Set(props.preview.providers.filter((provider) => provider.defaultChecked).map((provider) => provider.id)));
const count = computed(() => chosen.value.size);

function toggle(id: string, on: boolean): void {
  const next = new Set(chosen.value);
  if (on) next.add(id);
  else next.delete(id);
  chosen.value = next;
}

const referenced = computed(() => props.preview.providers.flatMap((provider) => provider.references.map((reference) => ({ provider, reference }))));

function referenceText(reference: UserModelsImportReference): string {
  return reference.kind === 'command'
    ? t('settingsModal.models.import.command', { command: reference.value })
    : t('settingsModal.models.import.env', { name: reference.value });
}

const badgeText = (provider: UserModelsImportProvider): string => (provider.replaces
  ? t('settingsModal.models.import.replaces', { name: provider.replaces.name })
  : t('settingsModal.models.import.new'));

const importing = ref<string | null>(null);
const errors = ref<UserModelFieldError[]>([]);

function apply(): void {
  if (importing.value !== null || count.value === 0) return;
  const requestId = newRequestId('user-models-import');
  importing.value = requestId;
  errors.value = [];
  // Only the chosen ids travel: core applies them from the file it read and holds under the token.
  const providerIds = props.preview.providers.map((provider) => provider.id).filter((id) => chosen.value.has(id));
  postMessage({ type: 'importUserModels', requestId, token: props.preview.token, providerIds });
}

// The choices are unsaved once they differ from core's starting ticks; the question's Save imports them.
const started = chosen.value;
const leaveSave = useLeaveSaveWait();
const leaveThen = useSettingsLeaveGuard({
  get name() {
    return t('settingsModal.leave.names.import', { file: props.preview.fileName });
  },
  dirty: () => chosen.value.size !== started.size || [...chosen.value].some((id) => !started.has(id)),
  canSave: () => count.value > 0,
  save() {
    apply();
    return importing.value === null ? Promise.resolve(false) : leaveSave.wait();
  },
  discard: () => (chosen.value = started),
});

// No answer to an import sent under an earlier attachment arrives.
watch(useAttachmentGeneration(), () => {
  importing.value = null;
  leaveSave.settle(false);
});

let stop: (() => void) | null = null;
onMounted(() => {
  stop = onMessage((message) => {
    if (message.type !== 'importUserModelsAck' || message.requestId !== importing.value) return;
    importing.value = null;
    leaveSave.settle(message.ok);
    if (message.ok) emit('imported', message.count ?? count.value);
    else errors.value = message.errors;
  });
});
onUnmounted(() => stop?.());
</script>

<template>
  <SubPageShell
    :title="t('settingsModal.models.import.title')"
    :back="back"
    @back="leaveThen(() => emit('cancel'))"
  >
    <p class="max-w-[40rem] text-12.5 text-(--d-muted) text-pretty">
      {{ t('settingsModal.models.import.lede') }}
    </p>
    <p
      class="inline-flex w-fit max-w-full items-center gap-1.5 font-mono text-11.5 wrap-anywhere text-(--d-muted)"
      data-testid="import-file-name"
    >
      <FileJson
        class="size-3 flex-none"
        aria-hidden="true"
      />{{ preview.fileName }}
    </p>

    <div
      v-if="draftErrors.length > 0"
      class="d-rise mt-1 flex flex-col gap-1 rounded-9 border border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2.5 text-12 text-(--d-danger-text)"
      role="alert"
      data-testid="import-draft-errors"
    >
      <p class="font-semibold">
        {{ t('settingsModal.models.import.draftNotSaved') }}
      </p>
      <p
        v-for="(error, index) in draftErrors"
        :key="index"
      >
        {{ rt(error.message) }}
      </p>
    </div>

    <div
      v-if="referenced.length > 0"
      class="d-rise mt-1 flex flex-col gap-2 rounded-10 border border-[color-mix(in_srgb,var(--d-warning-fill)_40%,transparent)] bg-[color-mix(in_srgb,var(--d-warning-fill)_8%,transparent)] p-3"
      role="note"
      :aria-labelledby="usesTitleId"
      data-testid="import-summary"
    >
      <p
        :id="usesTitleId"
        class="font-semibold"
      >
        {{ t('settingsModal.models.import.usesTitle') }}
      </p>
      <ul class="flex flex-col gap-1.5">
        <li
          v-for="({ provider, reference }, index) in referenced"
          :key="index"
          class="flex items-start gap-2 text-12"
          :data-tone="reference.kind === 'command' ? 'danger' : 'warning'"
        >
          <Terminal
            v-if="reference.kind === 'command'"
            class="mt-0.5 size-3.5 flex-none text-(--d-danger-text)"
            aria-hidden="true"
          />
          <TriangleAlert
            v-else
            class="mt-0.5 size-3.5 flex-none text-(--d-warning-text)"
            aria-hidden="true"
          />
          <span class="min-w-0 wrap-anywhere"><b class="font-semibold">{{ provider.name }}</b>: {{ referenceText(reference) }}</span>
        </li>
      </ul>
    </div>

    <ul
      class="mt-3 flex flex-col gap-2.5"
      :aria-label="t('settingsModal.models.import.providersList')"
      data-testid="import-providers"
    >
      <li
        v-for="(provider, index) in preview.providers"
        :key="provider.id"
        class="d-rise flex gap-3 rounded-11 border bg-(--d-card) p-3.5 transition-colors"
        :class="chosen.has(provider.id) ? 'border-[color-mix(in_srgb,var(--d-accent-fill)_55%,transparent)]' : 'border-(--d-border2)'"
        :style="{ '--enter-delay': `${Math.min(index, 8) * 40}ms` }"
        :data-provider="provider.id"
      >
        <Checkbox
          :id="`import-${preview.token}-${index}`"
          :checked="chosen.has(provider.id)"
          class="mt-2 border-(--d-border2) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent)"
          data-testid="import-provider-check"
          @update:checked="(on: boolean) => toggle(provider.id, on)"
        />
        <div class="flex min-w-0 flex-1 flex-col gap-1.5">
          <div
            class="flex flex-wrap items-center gap-2.5 transition-opacity"
            :class="!chosen.has(provider.id) && 'opacity-(--d-opacity-disabled)'"
          >
            <span class="flex size-7 flex-none items-center justify-center rounded-8 border border-(--d-border) bg-(--d-panel) *:size-4">
              <EndpointLogo
                :preset="provider.preset"
                :provider="provider.id"
              />
            </span>
            <label
              :for="`import-${preview.token}-${index}`"
              class="cursor-pointer font-semibold wrap-anywhere"
            ><span class="sr-only">{{ `${t('settingsModal.models.import.importPrefix')} ` }}</span>{{ provider.name }}</label>
            <span
              class="rounded-5 px-1.5 text-10.5/4 font-medium"
              :class="provider.replaces
                ? 'bg-[color-mix(in_srgb,var(--d-warning-fill)_14%,transparent)] text-(--d-warning-text)'
                : 'bg-(--d-accent-soft) text-(--d-accent-text)'"
              data-testid="import-provider-badge"
            >{{ badgeText(provider) }}</span>
          </div>
          <div
            class="flex flex-wrap items-center gap-x-2 gap-y-1 pl-9.5 text-11.5 text-(--d-muted) transition-opacity @max-[28rem]/settings:pl-0"
            :class="!chosen.has(provider.id) && 'opacity-(--d-opacity-disabled)'"
          >
            <span
              v-if="provider.baseUrl"
              class="font-mono wrap-anywhere text-(--d-faint-text)"
            >{{ provider.baseUrl }}</span>
            <span
              v-if="provider.baseUrl"
              aria-hidden="true"
            >·</span>
            <span>{{ t('settingsModal.models.endpoint.modelCount', { n: provider.modelCount }, provider.modelCount) }}</span>
          </div>
          <div
            v-for="(reference, refIndex) in provider.references"
            :key="refIndex"
            class="ml-9.5 flex items-start gap-2 rounded-8 border px-2.5 py-2 text-12 @max-[28rem]/settings:ml-0"
            :class="reference.kind === 'command'
              ? 'border-[color-mix(in_srgb,var(--d-danger-fill)_40%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_10%,transparent)] text-(--d-danger-text)'
              : 'border-[color-mix(in_srgb,var(--d-warning-fill)_35%,transparent)] bg-[color-mix(in_srgb,var(--d-warning-fill)_10%,transparent)] text-(--d-warning-text)'"
            :data-tone="reference.kind === 'command' ? 'danger' : 'warning'"
            data-testid="import-callout"
          >
            <Terminal
              v-if="reference.kind === 'command'"
              class="mt-0.5 size-3.5 flex-none"
              aria-hidden="true"
            />
            <TriangleAlert
              v-else
              class="mt-0.5 size-3.5 flex-none"
              aria-hidden="true"
            />
            <div class="flex min-w-0 flex-1 flex-col gap-1.5">
              <p class="wrap-anywhere">
                {{ referenceText(reference) }}
              </p>
              <!-- core sends commands uncut: the whole line wraps, so nothing pi would run is hidden -->
              <code class="font-mono text-11 break-all whitespace-pre-wrap text-(--d-text) select-text">{{ reference.line }}</code>
            </div>
          </div>
        </div>
      </li>
    </ul>

    <div
      v-if="errors.length > 0"
      class="d-rise mt-3 flex flex-col gap-1 rounded-9 border border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2.5 text-12 text-(--d-danger-text)"
      role="alert"
      data-testid="import-errors"
    >
      <p
        v-for="(error, index) in errors"
        :key="index"
      >
        {{ rt(error.message) }}
      </p>
    </div>

    <div class="sticky bottom-0 z-1 -mx-1 mt-4 flex flex-wrap items-center gap-2 border-t border-(--d-border) bg-(--d-bg) px-1 py-3">
      <span class="flex-1 @max-[28rem]/settings:hidden" />
      <button
        type="button"
        class="sm-button @max-[28rem]/settings:flex-1"
        data-testid="import-cancel"
        @click="emit('cancel')"
      >
        {{ t('settingsModal.models.endpoint.cancel') }}
      </button>
      <button
        type="button"
        class="sm-button sm-button-primary min-w-20 @max-[28rem]/settings:flex-1"
        :disabled="count === 0"
        :aria-disabled="importing !== null ? 'true' : undefined"
        data-testid="import-apply"
        @click="apply"
      >
        <LoaderCircle
          v-if="importing !== null"
          class="d-spinning size-3.5"
          aria-hidden="true"
        />
        <span
          :key="count"
          class="d-swap-in"
        >{{ t('settingsModal.models.import.apply', { n: count }, count) }}</span>
      </button>
    </div>
  </SubPageShell>
</template>
