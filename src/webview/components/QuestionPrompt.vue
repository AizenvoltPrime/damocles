<script setup lang="ts">
import { ref, computed, watch, nextTick, onBeforeUnmount, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { Bot, Check, ChevronRight, Eye, MessageCircleQuestion, MessageSquare, SendHorizontal } from 'lucide-vue-next';
import { ListboxRoot, ListboxItem } from 'reka-ui';
import DockPromptOptions from './DockPromptOptions.vue';
import QuestionDesignGrid from './QuestionDesignGrid.vue';
import MarkdownRenderer from './MarkdownRenderer.vue';
import { Textarea } from '@/components/ui/textarea';
import SlidingIndicator from './SlidingIndicator.vue';
import { useSlidingIndicator } from '@/composables/useSlidingIndicator';
import { useDockPromptDigits, useShownRequest } from '@/composables/useDockPrompt';
import { useAttentionCard } from '@/composables/useAttention';
import { useDockCardVisibility } from '@/composables/useDockCardVisibility';
import TrustedCheckingNote from './TrustedCheckingNote.vue';
import { useQuestionStore } from '@/stores/useQuestionStore';
import type { Question, QuestionAnnotations, QuestionOption } from '@shared/types/permissions';

const { t } = useI18n();

defineProps<{
  visible: boolean;
}>();

const emit = defineEmits<{
  (e: 'submit', answers: Record<string, string>, annotations?: QuestionAnnotations): void;
  (e: 'cancel'): void;
}>();

const store = useQuestionStore();
const textareaRef = ref<{ $el?: HTMLElement } | null>(null);
const customInputValue = ref('');
const pointerOptionLabel = ref<string | null>(null);
const focusedOptionLabel = ref<string | null>(null);
const previewPaneRef = ref<HTMLElement | null>(null);
const optionsGridRef = ref<HTMLElement | null>(null);
const previewHintId = useId();
const previewTitleId = useId();
const previewOptionId = useId();
const cardRef = ref<HTMLElement | null>(null);
useAttentionCard('question', cardRef);
const { isVisible, explain, refuse } = useDockCardVisibility(cardRef);
const tabRow = ref<HTMLElement | null>(null);
const { box: tabBox, animate: tabAnimate } = useSlidingIndicator(tabRow, '[data-question-tab]', () => store.currentTabIndex);

const hasAgentDescription = computed(() => !!store.pendingQuestion?.agentDescription);
const agentDescription = computed(() => store.pendingQuestion?.agentDescription ?? '');

const currentQuestion = computed(() => store.currentQuestion);
const isOnSubmitTab = computed(() => store.isOnSubmitTab);
const isCustomInputMode = computed(() => store.isCustomInputMode);
const allAnswered = computed(() => store.allAnswered);

const currentSelections = computed(() => store.currentSelections);
const currentCustomInput = computed(() => store.currentCustomInput);

const isMultiSelect = computed(() => currentQuestion.value?.multiSelect ?? false);

type MarkdownOption = QuestionOption & { preview: { kind: 'markdown'; content: string } };

const markdownOptions = computed(() =>
  (currentQuestion.value?.options ?? []).filter((o): o is MarkdownOption => o.preview?.kind === 'markdown'),
);

const hasPreviewPane = computed(() => markdownOptions.value.length > 0);

// Design previews replace the option list with a grid of option cards.
const hasDesignPreviews = computed(() => (currentQuestion.value?.options ?? []).some((o) => o.preview?.kind === 'design'));

const shownPreviewOption = computed<MarkdownOption | null>(() => {
  const options = markdownOptions.value;
  const byLabel = (label: string | null) => (label === null ? undefined : options.find(o => o.label === label));
  return byLabel(pointerOptionLabel.value)
    ?? byLabel(focusedOptionLabel.value)
    ?? options.find(o => currentSelections.value.has(o.label))
    ?? options[0]
    ?? null;
});

const hasCustomInput = computed(() => currentCustomInput.value.trim().length > 0);

const customInputPreview = computed(() => {
  const text = currentCustomInput.value.trim();
  if (text.length > 40) {
    return text.slice(0, 40) + '...';
  }
  return text;
});

const isLastQuestionTab = computed(() =>
  store.currentTabIndex === store.questions.length - 1
);

const tabHeaders = computed(() => {
  const headers = store.questions.map((q, idx) => ({
    index: idx,
    label: q.header || t('question.questionTab', { n: idx + 1 }),
    isComplete: hasAnswerFor(q),
  }));
  headers.push({
    index: store.questions.length,
    label: t('question.submitTab'),
    isComplete: false,
  });
  return headers;
});

function hasAnswerFor(question: Question): boolean {
  const selections = store.selectedOptions.get(question.question);
  const customInput = store.customInputs.get(question.question);
  return Boolean((selections && selections.size > 0) || (customInput && customInput.trim().length > 0));
}

function isOptionSelected(optionLabel: string): boolean {
  return currentSelections.value.has(optionLabel);
}

function optionLabelOf(event: Event): string | null {
  return event.target instanceof Element ? event.target.closest('[data-option-label]')?.getAttribute('data-option-label') ?? null : null;
}

// The pane sits beside or below the list, so the pointer heading for it crosses other rows: it keeps the hovered preview
// over the Other row and in the pane, and moves to another option only once the pointer rests there this long.
const HOVER_INTENT_MS = 120;
let hoverTimer: ReturnType<typeof setTimeout> | undefined;

function setPointerOption(label: string | null) {
  clearTimeout(hoverTimer);
  pointerOptionLabel.value = label;
}

function handleOptionPointer(event: PointerEvent) {
  const label = optionLabelOf(event);
  clearTimeout(hoverTimer);
  if (label === null || label === pointerOptionLabel.value) return;
  if (pointerOptionLabel.value === null) setPointerOption(label);
  else hoverTimer = setTimeout(() => setPointerOption(label), HOVER_INTENT_MS);
}

onBeforeUnmount(() => clearTimeout(hoverTimer));

// A keyboard move outranks where the pointer rests, so the pane always shows the option focus is on.
function handleOptionFocus(event: FocusEvent) {
  if (!(event.target instanceof Element)) return;
  // Focus entering the pane keeps the preview it shows, whatever the pointer does next.
  if (previewPaneRef.value?.contains(event.target)) {
    focusedOptionLabel.value = shownPreviewOption.value?.label ?? null;
    setPointerOption(null);
    return;
  }
  // The list itself takes focus on its way to an option.
  if (!event.target.closest('[role="option"]')) return;
  focusedOptionLabel.value = optionLabelOf(event);
  setPointerOption(null);
}

function handleOptionBlur(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && optionsGridRef.value?.contains(event.relatedTarget)) return;
  focusedOptionLabel.value = null;
}

function handleTabClick(index: number) {
  store.goToTab(index);
}

function handleOptionSelect(optionLabel: string) {
  if (!currentQuestion.value) return;
  store.toggleOption(currentQuestion.value.question, optionLabel, isMultiSelect.value);
}

function handleDesignChoose(optionLabel: string) {
  if (currentQuestion.value) store.chooseOption(currentQuestion.value.question, optionLabel);
}

useDockPromptDigits(cardRef, (digit) => {
  const option = isOnSubmitTab.value || isCustomInputMode.value ? undefined : currentQuestion.value?.options[digit - 1];
  if (!option) return false;
  // The single-select grid keeps a choice on its tab, as its radios do.
  if (hasDesignPreviews.value && !isMultiSelect.value) handleDesignChoose(option.label);
  else handleOptionSelect(option.label);
  return true;
}, refuse);

function handleNextOrSubmit() {
  if (isLastQuestionTab.value) {
    store.goToTab(store.questions.length);
  } else {
    store.nextTab();
  }
}

function handleCustomInputClick() {
  customInputValue.value = currentCustomInput.value;
  store.enterCustomInputMode();
  nextTick(() => {
    textareaRef.value?.$el?.focus();
  });
}

function handleCustomInputKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    if (!event.repeat) handleCustomInputSave();
  } else if (event.key === 'Escape') {
    handleCustomInputBack();
  }
}

// The list advances on Enter, so a held key would answer the next question's list as it takes focus.
function ignoreRepeatedEnter(event: KeyboardEvent) {
  if (!event.repeat) return;
  event.preventDefault();
  event.stopPropagation();
}

function handleCustomInputSave() {
  if (!currentQuestion.value) return;
  store.saveCustomReply(currentQuestion.value.question, customInputValue.value, isMultiSelect.value);
}

function handleCustomInputBack() {
  customInputValue.value = '';
  store.exitCustomInputMode();
}

const showsRequest = useShownRequest(() => store.pendingQuestion?.toolUseId);

function handleSubmit() {
  if (showsRequest()) emit('submit', store.compiledAnswers, store.compiledAnnotations);
}

function handleCancel() {
  if (showsRequest()) emit('cancel');
}

function getAnswerSummary(question: Question): string {
  const selections = store.selectedOptions.get(question.question) ?? new Set();
  const customInput = store.customInputs.get(question.question) ?? '';
  const parts = [...selections];
  if (customInput.trim()) {
    parts.push(customInput.trim());
  }
  return parts.join(', ') || t('question.noAnswer');
}

watch(() => store.currentTabIndex, () => {
  setPointerOption(null);
  focusedOptionLabel.value = null;
});
</script>

<template>
  <div
    v-if="visible && store.pendingQuestion"
    class="d-dock-shadow rounded-14"
    data-trusted
  >
    <!-- One bounded element that scrolls inside itself, so the whole card always fits the page. -->
    <!-- Keyed by the request: the next request is a new element, which starts held (useTrustedVisibility). -->
    <div
      ref="cardRef"
      :key="store.pendingQuestion.toolUseId"
      class="max-h-[70dvh] overflow-x-hidden overflow-y-auto rounded-14 border border-[color-mix(in_srgb,var(--d-accent-fill)_45%,var(--d-border))] bg-(--d-card) text-(--d-text) [--attention-ring:var(--d-accent-fill)]"
      role="region"
      :aria-label="t('question.ariaLabel')"
      data-dock-prompt
      data-trusted
      data-testid="question-card"
    >
      <div class="flex items-center gap-2.5 border-b border-(--d-border) bg-linear-to-b from-[color-mix(in_srgb,var(--d-accent-fill)_10%,transparent)] to-transparent px-3 py-2">
        <span
          class="d-ring [--tone:var(--d-accent-fill)] flex size-6.5 flex-none items-center justify-center rounded-lg bg-(--d-accent-soft) text-(--d-accent)"
          aria-hidden="true"
        >
          <MessageCircleQuestion class="size-3.5" />
        </span>
        <div class="min-w-0 flex-1 font-semibold">
          {{ t('question.title') }}
        </div>
        <span
          class="flex-none text-11 text-(--d-muted)"
          aria-live="polite"
          data-testid="question-waiting"
        >
          <Transition name="t-fade">
            <span v-if="store.waitingCount > 0">{{ t('question.moreWaiting', { n: store.waitingCount }, store.waitingCount) }}</span>
          </Transition>
        </span>
        <span
          v-if="hasAgentDescription"
          class="flex min-w-0 items-center gap-1.5 truncate rounded-full bg-(--d-accent-soft) px-2 py-0.5 text-11 font-medium text-(--d-accent-text)"
        >
          <Bot
            class="size-3 flex-none"
            aria-hidden="true"
          />
          <span class="truncate">{{ agentDescription }}</span>
        </span>
      </div>

      <TrustedCheckingNote
        overlay
        class="bottom-0"
        :shown="explain"
        :text="t('trusted.checkingVisible')"
      />

      <div
        ref="tabRow"
        class="relative flex flex-wrap gap-1.5 px-3 pt-2.5 pb-1"
        role="group"
        :aria-disabled="!isVisible || undefined"
      >
        <SlidingIndicator
          :box="tabBox"
          radius="pill"
          :animate="tabAnimate"
          class="[--tone:var(--d-accent-fill)]"
        />
        <button
          v-for="tab in tabHeaders"
          :key="tab.index"
          type="button"
          data-question-tab
          class="relative rounded-full border px-2.5 py-0.75 text-xs font-medium transition-colors duration-200"
          :class="[
            store.currentTabIndex === tab.index
              ? 'border-transparent text-(--d-on-accent)'
              : tab.isComplete
                ? 'border-[color-mix(in_srgb,var(--d-accent-fill)_45%,var(--d-border))] text-(--d-text) hover:bg-(--d-hover)'
                : 'border-(--d-border) text-(--d-muted) hover:bg-(--d-hover)'
          ]"
          :aria-current="store.currentTabIndex === tab.index ? 'step' : undefined"
          @click="handleTabClick(tab.index)"
        >
          {{ tab.label }}
        </button>
      </div>

      <template v-if="!isOnSubmitTab && currentQuestion">
        <div class="px-3.5 pt-1.5 pb-1 text-13 font-medium text-pretty">
          {{ currentQuestion.question }}
        </div>

        <div
          v-if="!isCustomInputMode && hasDesignPreviews && store.pendingQuestion"
          role="group"
          :aria-disabled="!isVisible || undefined"
          data-testid="question-design-grid"
        >
          <QuestionDesignGrid
            :key="currentQuestion.question"
            :tool-use-id="store.pendingQuestion.toolUseId"
            :question-index="store.currentTabIndex"
            :question="currentQuestion"
            :selected="currentSelections"
            @choose="handleDesignChoose"
            @toggle="handleOptionSelect"
            @confirm="handleNextOrSubmit"
          />
          <div
            class="flex flex-wrap items-center gap-2 px-3 pt-0.5 pb-2.5"
            role="group"
            :aria-disabled="!isVisible || undefined"
          >
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-2 rounded-9 border border-(--d-border) bg-(--d-input) px-2.5 py-1.5 text-left transition-colors focus-visible:outline-hidden hover:border-(--d-border2) focus-visible:border-(--d-accent-fill)"
              data-testid="question-design-other"
              @click="handleCustomInputClick"
            >
              <Check
                v-if="hasCustomInput"
                class="size-3.25 flex-none text-(--d-accent)"
                aria-hidden="true"
              />
              <MessageSquare
                v-else
                class="size-3.25 flex-none text-(--d-faint)"
                aria-hidden="true"
              />
              <span
                class="min-w-0 flex-1 truncate text-12.5"
                :class="hasCustomInput ? 'text-(--d-text)' : 'text-(--d-faint)'"
              >{{ hasCustomInput ? customInputPreview : t('question.customPlaceholder') }}</span>
              <span class="flex-none text-11 text-(--d-faint)">{{ t('question.otherLabel') }}</span>
            </button>
            <button
              type="button"
              class="d-press flex h-7.5 flex-none items-center gap-1.5 rounded-9 bg-(--d-accent-fill) px-3.5 text-12.5 font-semibold text-(--d-on-accent) transition-[filter] hover:brightness-110 disabled:cursor-default disabled:opacity-40 disabled:hover:brightness-100"
              :disabled="!hasAnswerFor(currentQuestion)"
              data-testid="question-design-next"
              @click="handleNextOrSubmit"
            >
              {{ isLastQuestionTab ? t('question.reviewAnswers') : t('question.nextQuestion') }}
              <ChevronRight
                class="size-3.25"
                aria-hidden="true"
              />
            </button>
          </div>
        </div>

        <div
          v-else-if="!isCustomInputMode"
          class="px-1.5 pt-1 pb-1.5"
          :class="hasPreviewPane ? '@container/question' : undefined"
        >
          <div
            ref="optionsGridRef"
            :class="hasPreviewPane ? 'grid gap-1.5 @min-[36rem]/question:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]' : undefined"
            data-testid="question-options"
            @pointerover="handleOptionPointer"
            @pointerleave="setPointerOption(null)"
            @focusin="handleOptionFocus"
            @focusout="handleOptionBlur"
            @keydown.enter.capture="ignoreRepeatedEnter"
          >
            <!-- Keyed by question, so each question's options mount and take focus as dock prompt options do. -->
            <ListboxRoot
              :key="currentQuestion.question"
              class="flex flex-col focus-visible:outline-hidden"
              orientation="vertical"
            >
              <DockPromptOptions
                :aria-label="currentQuestion.question"
                :aria-disabled="!isVisible || undefined"
              >
                <ListboxItem
                  v-for="(option, index) in currentQuestion.options"
                  :key="option.label"
                  :value="option.label"
                  class="group flex items-center gap-2.5 rounded-9 px-2.5 py-1.25 text-left transition-colors focus-visible:outline-hidden data-highlighted:bg-(--d-accent-soft) data-highlighted:text-(--d-accent-text)"
                  :data-option-label="option.label"
                  :aria-describedby="option.preview?.kind === 'markdown' ? previewHintId : undefined"
                  @select="handleOptionSelect(option.label)"
                >
                  <span
                    class="flex size-5 flex-none items-center justify-center border font-mono text-11 transition-colors"
                    :class="[
                      isMultiSelect ? 'rounded-md' : 'rounded-full',
                      isOptionSelected(option.label)
                        ? 'border-(--d-accent-fill) bg-(--d-accent-fill) text-(--d-on-accent)'
                        : 'border-(--d-border2) group-data-highlighted:border-(--d-accent-fill)',
                    ]"
                    aria-hidden="true"
                  >
                    <Check
                      v-if="isOptionSelected(option.label)"
                      class="size-3"
                    />
                    <template v-else>
                      {{ index + 1 }}
                    </template>
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block font-medium">{{ option.label }}</span>
                    <span
                      v-if="option.description"
                      class="block text-xs text-pretty text-(--d-faint) group-data-highlighted:text-(--d-faint-text)"
                    >
                      {{ option.description }}
                    </span>
                  </span>
                  <Eye
                    v-if="option.preview?.kind === 'markdown'"
                    class="size-3.25 flex-none transition-colors"
                    :class="shownPreviewOption?.label === option.label ? 'text-(--d-accent)' : 'text-(--d-faint)'"
                    aria-hidden="true"
                  />
                </ListboxItem>

                <ListboxItem
                  value="__custom__"
                  class="mx-1 mt-0.75 flex items-center gap-2 rounded-9 border border-(--d-border) bg-(--d-input) px-2.5 py-1.5 text-left transition-colors focus-visible:outline-hidden data-highlighted:border-(--d-accent-fill)"
                  @select="handleCustomInputClick"
                >
                  <Check
                    v-if="hasCustomInput"
                    class="size-3.25 flex-none text-(--d-accent)"
                    aria-hidden="true"
                  />
                  <MessageSquare
                    v-else
                    class="size-3.25 flex-none text-(--d-faint)"
                    aria-hidden="true"
                  />
                  <span
                    class="min-w-0 flex-1 truncate text-12.5"
                    :class="hasCustomInput ? 'text-(--d-text)' : 'text-(--d-faint)'"
                  >{{ hasCustomInput ? customInputPreview : t('question.customPlaceholder') }}</span>
                  <span class="flex-none text-11 text-(--d-faint)">{{ t('question.otherLabel') }}</span>
                </ListboxItem>

                <ListboxItem
                  v-if="isMultiSelect"
                  value="__next__"
                  class="mt-1 flex items-center justify-end gap-1.5 rounded-9 px-2.5 py-1.25 text-12.5 font-semibold text-(--d-accent) transition-colors focus-visible:outline-hidden data-highlighted:bg-(--d-accent-soft) data-highlighted:text-(--d-accent-text)"
                  @select="handleNextOrSubmit"
                >
                  {{ isLastQuestionTab ? t('question.reviewAnswers') : t('question.nextQuestion') }}
                  <ChevronRight
                    class="size-3.25"
                    aria-hidden="true"
                  />
                </ListboxItem>
              </DockPromptOptions>
            </ListboxRoot>

            <div
              v-if="shownPreviewOption"
              ref="previewPaneRef"
              class="mx-1 flex h-72 min-w-0 flex-col overflow-hidden rounded-10 border border-(--d-border) bg-(--d-code) @min-[36rem]/question:ms-0"
              data-testid="question-option-preview"
            >
              <div class="flex items-center gap-1.5 border-b border-(--d-border) px-2.5 py-1.25 text-11 font-medium text-(--d-muted)">
                <Eye
                  class="size-3 flex-none"
                  aria-hidden="true"
                />
                <span
                  :id="previewTitleId"
                  class="flex-none"
                >{{ t('question.previewTitle') }}</span>
                <span
                  :id="previewOptionId"
                  class="ms-auto min-w-0 truncate text-(--d-faint)"
                >{{ shownPreviewOption.label }}</span>
              </div>
              <section
                :key="shownPreviewOption.label"
                :aria-labelledby="`${previewTitleId} ${previewOptionId}`"
                tabindex="0"
                class="min-h-0 flex-1 d-swap-in overflow-auto px-3 py-1.5 text-xs focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-inset [&_.markdown-renderer>:first-child]:mt-0! [&_.markdown-renderer>:last-child]:mb-0!"
                data-testid="question-option-preview-body"
              >
                <MarkdownRenderer
                  :content="shownPreviewOption.preview.content"
                  :allow-remote-images="false"
                />
              </section>
            </div>
          </div>
          <span
            v-if="hasPreviewPane"
            :id="previewHintId"
            class="sr-only"
          >{{ t('question.previewHint') }}</span>
        </div>

        <div
          v-else
          class="flex flex-col gap-2 px-3 pt-1 pb-3"
        >
          <Textarea
            ref="textareaRef"
            v-model="customInputValue"
            class="max-h-32 min-h-20 resize-none rounded-10 border-(--d-border2) bg-(--d-input) text-12.5 focus:border-(--d-accent-fill)"
            :placeholder="t('question.customTextareaPlaceholder')"
            @keydown="handleCustomInputKeydown"
          />
          <div
            class="flex justify-end gap-2"
            role="group"
            :aria-disabled="!isVisible || undefined"
          >
            <button
              type="button"
              class="d-press flex h-7.5 items-center rounded-9 px-3 text-12.5 transition-colors hover:bg-(--d-hover)"
              @click="handleCustomInputBack"
            >
              {{ t('common.back') }}
            </button>
            <button
              type="button"
              class="d-press flex h-7.5 items-center rounded-9 bg-(--d-accent-fill) px-3.5 text-12.5 font-semibold text-(--d-on-accent) transition-[filter] hover:brightness-110"
              @click="handleCustomInputSave"
            >
              {{ t('common.save') }}
            </button>
          </div>
        </div>
      </template>

      <template v-else-if="isOnSubmitTab">
        <div class="px-3.5 pt-1.5 pb-2 text-13 font-medium">
          {{ t('question.reviewHeading') }}
        </div>

        <div class="flex flex-col gap-2 px-3 pb-3">
          <div
            v-for="question in store.questions"
            :key="question.question"
            class="rounded-10 border border-(--d-border) bg-(--d-bg) px-3 py-2"
          >
            <div class="mb-1 text-11 font-semibold tracking-[.06em] text-(--d-faint) uppercase">
              {{ question.header || t('question.questionHeader') }}
            </div>
            <div class="max-h-24 overflow-y-auto text-12.5 wrap-break-word whitespace-pre-wrap">
              {{ getAnswerSummary(question) }}
            </div>
            <Textarea
              class="mt-2 h-8 min-h-8 resize-none rounded-lg border-(--d-border) bg-(--d-input) text-xs"
              :placeholder="t('question.notesPlaceholder')"
              :model-value="store.annotationNotes.get(question.question) ?? ''"
              @update:model-value="(v) => store.setAnnotationNotes(question.question, String(v))"
            />
          </div>
        </div>

        <div
          class="sticky bottom-0 flex justify-end gap-2 border-t border-(--d-border) bg-(--d-card) bg-linear-to-b from-(--d-panel) to-(--d-panel) px-3.5 py-2.5"
          role="group"
          :aria-disabled="!isVisible || undefined"
        >
          <button
            type="button"
            class="d-press flex h-7.5 items-center rounded-9 border border-(--d-border2) px-3 text-12.5 transition-colors hover:bg-(--d-hover)"
            @click="handleCancel"
          >
            {{ t('common.cancel') }}
          </button>
          <button
            type="button"
            class="d-press flex h-7.5 items-center gap-1.5 rounded-9 bg-(--d-accent-fill) px-3.5 text-12.5 font-semibold text-(--d-on-accent) transition-[filter] hover:brightness-110 disabled:cursor-default disabled:opacity-40 disabled:hover:brightness-100"
            :disabled="!allAnswered"
            @click="handleSubmit"
          >
            <SendHorizontal
              class="size-3.25"
              aria-hidden="true"
            />
            {{ t('common.submit') }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
