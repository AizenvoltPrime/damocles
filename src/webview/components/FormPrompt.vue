<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onBeforeUnmount } from 'vue';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { IconLock } from '@/components/icons';
import { useI18n } from 'vue-i18n';
import { Bot, FormInput, SendHorizontal } from 'lucide-vue-next';
import { usePermissionStore } from '@/stores/usePermissionStore';
import type { FormFieldSchema, FormValues, PendingFormInfo } from '@shared/types/forms';
import { useAttentionCard } from '@/composables/useAttention';
import { useDockCardVisibility } from '@/composables/useDockCardVisibility';
import { mayTakeFocus } from '@/composables/useDockPrompt';
import TrustedCheckingNote from './TrustedCheckingNote.vue';

const props = defineProps<{
  /** The dock shows this request now; false draws nothing and keeps the values the user entered. */
  visible: boolean;
  request: PendingFormInfo;
}>();

const emit = defineEmits<{
  (e: 'submit', values: FormValues): void;
  (e: 'cancel'): void;
}>();

const { t } = useI18n();
const permissionStore = usePermissionStore();

const form = computed(() => props.request.form);
const fields = computed<FormFieldSchema[]>(() => form.value.fields);
const submitLabel = computed(() => form.value.submitLabel ?? t('form.submit'));

// SECURITY: entered values live ONLY here, in component-local reactive state. They are never
// written to a store, logged, or rendered as raw text. They are emitted once via `submit` and
// cleared on submit/cancel/unmount.
const values = reactive<Record<string, string | boolean | string[]>>(Object.fromEntries(fields.value.map((field) => [field.id, defaultValueFor(field)])));
// Tracks which required fields the user attempted to submit while empty (drives inline hints).
const showErrors = ref(false);

function defaultValueFor(field: FormFieldSchema): string | boolean {
  return field.type === 'checkbox' ? false : '';
}

function clearValues() {
  for (const key of Object.keys(values)) {
    delete values[key];
  }
}

function isFilled(field: FormFieldSchema): boolean {
  const v = values[field.id];
  if (field.type === 'checkbox') return v === true;
  if (Array.isArray(v)) return v.length > 0;
  return typeof v === 'string' && v.trim().length > 0;
}

function isMissing(field: FormFieldSchema): boolean {
  return !!field.required && !isFilled(field);
}

const canSubmit = computed(() => fields.value.every((f) => !isMissing(f)));

// Map the schema field type onto the native <input type> attribute.
function inputType(field: FormFieldSchema): string {
  switch (field.type) {
    case 'password':
      return 'password';
    case 'number':
      return 'number';
    case 'date':
      return 'date';
    case 'email':
      return 'email';
    case 'url':
      return 'url';
    case 'tel':
      return 'tel';
    default:
      return 'text';
  }
}

const inputFieldTypes = new Set([
  'text',
  'password',
  'number',
  'date',
  'email',
  'url',
  'tel',
]);

function stringModel(field: FormFieldSchema): string {
  const v = values[field.id];
  return typeof v === 'string' ? v : '';
}

const rootRef = ref<HTMLElement | null>(null);
useAttentionCard(rootRef);
const { isVisible, explain } = useDockCardVisibility(rootRef, 'form', () => props.request.toolUseId);

// The first field takes focus as the card shows, by the rule of a dock prompt's options list.
watch(rootRef, (card) => {
  if (!card || !mayTakeFocus(card)) return;
  // Include [role=checkbox]: a shadcn Checkbox renders a <button role="checkbox">, not an <input>,
  // so a leading checkbox field would otherwise be skipped by the initial focus.
  card.querySelector<HTMLElement>('input, textarea, select, [role="checkbox"]')?.focus();
}, { flush: 'post' });

function focusField(id: string) {
  nextTick(() => {
    const esc = CSS.escape(id);
    rootRef.value?.querySelector<HTMLElement>(`#form-field-${esc}, [name="form-field-${esc}"]`)?.focus();
  });
}

function handleSubmit() {
  showErrors.value = true;
  if (!canSubmit.value) {
    // Click-surfaces-errors model: reveal the inline errors and move focus to the first invalid field
    // so the user (and a screen reader) is told exactly what is missing.
    const firstMissing = fields.value.find((f) => isMissing(f));
    if (firstMissing) focusField(firstMissing.id);
    return;
  }
  // Build the FormValues payload keyed by field.id (contract: string for text-like/select/radio,
  // boolean for checkbox).
  const payload: FormValues = {};
  for (const field of fields.value) {
    payload[field.id] = values[field.id] ?? defaultValueFor(field);
  }
  emit('submit', payload);
  clearValues();
  showErrors.value = false;
}

function handleCancel() {
  clearValues();
  showErrors.value = false;
  emit('cancel');
}

// Keyboard is handled by a @keydown bound on the form ROOT (not window): the event bubbles from the
// focused field to the root and is handled there, before it can reach window — VS Code webviews sandbox
// native <form> submission and a window listener is beaten by any ancestor that stops propagation, so
// element-scoped handling is the reliable pattern (matches ChatInput). Enter submits (identical to
// clicking Submit); Escape cancels. A <textarea> keeps Enter for newlines; a focused <button> keeps its
// native activation; an in-progress IME composition is left alone.
function onRootKeydown(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === 'Enter') {
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === 'TEXTAREA' || tag === 'BUTTON') return;
    event.preventDefault();
    handleSubmit();
    return;
  }
  if (event.key === 'Escape') {
    // Escape never cancels a form under the open plan overlay.
    if (permissionStore.pendingPlanApproval && permissionStore.isPlanOverlayVisible) return;
    event.preventDefault();
    handleCancel();
  }
}

onBeforeUnmount(() => {
  // Defense in depth: never leave entered values in memory after the prompt is torn down.
  clearValues();
});

const nativeControlClass =
  'flex h-8.5 w-full rounded-10 border border-(--d-border2) bg-(--d-input) px-2.75 text-12.5 text-(--d-text) placeholder:text-(--d-faint) focus-visible:border-(--d-accent-fill) focus-visible:outline-hidden disabled:cursor-default disabled:opacity-50';
</script>

<template>
  <div
    v-if="visible"
    class="d-dock-shadow rounded-14"
    data-trusted
  >
    <!-- One bounded element that scrolls inside itself under its answers, so the whole card always fits the page. -->
    <div
      ref="rootRef"
      class="max-h-[70dvh] overflow-x-hidden overflow-y-auto rounded-14 border border-[color-mix(in_srgb,var(--d-accent-fill)_45%,var(--d-border))] bg-(--d-card) text-(--d-text) [--attention-ring:var(--d-accent-fill)]"
      role="region"
      :aria-label="t('form.ariaLabel')"
      data-dock-prompt
      data-trusted
      data-testid="form-card"
      @keydown="onRootKeydown"
    >
      <header class="flex items-center gap-2.5 border-b border-(--d-border) bg-linear-to-b from-[color-mix(in_srgb,var(--d-accent-fill)_10%,transparent)] to-transparent px-3 py-2">
        <span
          class="d-ring [--tone:var(--d-accent-fill)] flex size-6.5 flex-none items-center justify-center rounded-lg bg-(--d-accent-soft) text-(--d-accent)"
          aria-hidden="true"
        >
          <FormInput class="size-3.5" />
        </span>
        <div class="min-w-0 flex-1">
          <div class="truncate font-semibold">
            {{ form.title || t('form.ariaLabel') }}
          </div>
          <div
            v-if="form.description"
            class="text-xs text-pretty text-(--d-muted)"
          >
            {{ form.description }}
          </div>
        </div>
        <span
          v-if="request.agentDescription"
          class="flex min-w-0 items-center gap-1.5 truncate rounded-full bg-(--d-accent-soft) px-2 py-0.5 text-11 font-medium text-(--d-accent-text)"
        >
          <Bot
            class="size-3 flex-none"
            aria-hidden="true"
          />
          <span class="truncate">{{ request.agentDescription }}</span>
        </span>
      </header>
      <TrustedCheckingNote
        overlay
        class="bottom-0"
        :shown="explain"
        :text="t('trusted.checkingVisible')"
      />

      <div class="space-y-3 px-3.5 py-3">
        <div
          v-for="field in fields"
          :key="field.id"
          class="flex flex-col gap-1"
        >
          <label
            :for="field.type === 'radio' ? undefined : `form-field-${field.id}`"
            class="flex items-center gap-1.5 text-xs font-medium text-(--d-muted)"
          >
            <IconLock
              v-if="field.sensitive || field.type === 'password'"
              class="size-3 shrink-0 text-(--d-faint)"
            />
            <span>{{ field.label }}</span>
            <span
              v-if="field.required"
              class="text-(--d-danger)"
              aria-hidden="true"
            >*</span>
          </label>

          <!-- text / password / number / date / email / url / tel -->
          <Input
            v-if="inputFieldTypes.has(field.type)"
            :id="`form-field-${field.id}`"
            :type="inputType(field)"
            :model-value="stringModel(field)"
            :placeholder="field.placeholder"
            :aria-invalid="showErrors && isMissing(field)"
            autocomplete="off"
            :class="showErrors && isMissing(field) ? 'border-(--d-danger-fill) focus-visible:ring-(--d-danger-fill)' : ''"
            @update:model-value="(v: string | number) => (values[field.id] = String(v))"
          />

          <!-- textarea -->
          <Textarea
            v-else-if="field.type === 'textarea'"
            :id="`form-field-${field.id}`"
            :model-value="stringModel(field)"
            :placeholder="field.placeholder"
            :aria-invalid="showErrors && isMissing(field)"
            class="min-h-20 max-h-40 resize-none"
            :class="showErrors && isMissing(field) ? 'border-(--d-danger-fill) focus-visible:ring-(--d-danger-fill)' : ''"
            @update:model-value="(v) => (values[field.id] = String(v))"
          />

          <!-- select -->
          <select
            v-else-if="field.type === 'select'"
            :id="`form-field-${field.id}`"
            :value="stringModel(field)"
            :aria-invalid="showErrors && isMissing(field)"
            :class="[nativeControlClass, showErrors && isMissing(field) ? 'border-(--d-danger-fill) focus-visible:ring-(--d-danger-fill)' : '']"
            @change="(e) => (values[field.id] = (e.target as HTMLSelectElement).value)"
          >
            <option
              value=""
              disabled
            >
              {{ field.placeholder ?? t('form.selectPlaceholder') }}
            </option>
            <option
              v-for="opt in field.options ?? []"
              :key="opt.value"
              :value="opt.value"
            >
              {{ opt.label }}
            </option>
          </select>

          <!-- checkbox -->
          <div
            v-else-if="field.type === 'checkbox'"
            class="flex items-center gap-2"
          >
            <Checkbox
              :id="`form-field-${field.id}`"
              :checked="values[field.id] === true"
              @update:checked="(v: boolean) => (values[field.id] = v)"
            />
            <label
              :for="`form-field-${field.id}`"
              class="text-xs text-(--d-text) cursor-pointer"
            >
              {{ field.placeholder ?? field.label }}
            </label>
          </div>

          <!-- radio group -->
          <div
            v-else-if="field.type === 'radio'"
            class="flex flex-col gap-1.5"
            role="radiogroup"
            :aria-label="field.label"
          >
            <label
              v-for="opt in field.options ?? []"
              :key="opt.value"
              class="flex items-center gap-2 text-xs text-(--d-text) cursor-pointer"
            >
              <input
                type="radio"
                :name="`form-field-${field.id}`"
                :value="opt.value"
                :checked="values[field.id] === opt.value"
                class="cursor-pointer accent-(--d-accent-fill)"
                @change="() => (values[field.id] = opt.value)"
              >
              <span>{{ opt.label }}</span>
            </label>
          </div>

          <!-- required hint -->
          <span
            v-if="showErrors && isMissing(field)"
            class="text-xs text-(--d-danger)"
          >
            {{ t('form.requiredField') }}
          </span>
        </div>
      </div>

      <div class="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-(--d-border) bg-(--d-card) bg-linear-to-b from-(--d-panel) to-(--d-panel) px-3.5 py-2.5">
        <button
          type="button"
          class="d-press flex h-7.5 items-center rounded-9 border border-(--d-border2) px-3 text-12.5 transition-colors hover:bg-(--d-hover)"
          :aria-disabled="!isVisible || undefined"
          @click="handleCancel"
        >
          {{ t('form.cancel') }}
        </button>
        <button
          type="button"
          class="d-press flex h-7.5 items-center gap-1.5 rounded-9 bg-(--d-accent-fill) px-3.5 text-12.5 font-semibold text-(--d-on-accent) transition-[filter] hover:brightness-110"
          :aria-disabled="!isVisible || undefined"
          @click="handleSubmit"
        >
          <SendHorizontal
            class="size-3.25"
            aria-hidden="true"
          />
          {{ submitLabel }}
        </button>
      </div>
    </div>
  </div>
</template>
