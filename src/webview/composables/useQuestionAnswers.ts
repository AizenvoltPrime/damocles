import { computed, reactive, ref, toValue, type MaybeRefOrGetter } from 'vue';
import type { PendingQuestionInfo, Question, QuestionAnnotations } from '@shared/types/permissions';

/** What the user chose and typed for one question request: its card's own state, which lives as long as the request waits. */
export function useQuestionAnswers(request: MaybeRefOrGetter<PendingQuestionInfo>) {
  const currentTabIndex = ref(0);
  const selectedOptions = ref<Map<string, Set<string>>>(new Map());
  const customInputs = ref<Map<string, string>>(new Map());
  const isCustomInputMode = ref(false);
  const annotationNotes = ref<Map<string, string>>(new Map());

  const questions = computed(() => toValue(request).questions);

  const totalTabs = computed(() => questions.value.length + 1);

  const isOnSubmitTab = computed(() => currentTabIndex.value >= questions.value.length);

  const currentQuestion = computed<Question | null>(() => {
    if (isOnSubmitTab.value) return null;
    return questions.value[currentTabIndex.value] ?? null;
  });

  const currentSelections = computed(() => {
    const q = currentQuestion.value;
    if (!q) return new Set<string>();
    return selectedOptions.value.get(q.question) ?? new Set<string>();
  });

  const currentCustomInput = computed(() => {
    const q = currentQuestion.value;
    if (!q) return '';
    return customInputs.value.get(q.question) ?? '';
  });

  const allAnswered = computed(() => {
    for (const q of questions.value) {
      const selections = selectedOptions.value.get(q.question);
      const customInput = customInputs.value.get(q.question);
      const hasSelection = selections && selections.size > 0;
      const hasCustom = customInput && customInput.trim().length > 0;
      if (!hasSelection && !hasCustom) return false;
    }
    return true;
  });

  const compiledAnswers = computed<Record<string, string>>(() => {
    const result: Record<string, string> = {};
    for (const q of questions.value) {
      const selections = selectedOptions.value.get(q.question) ?? new Set();
      const customInput = customInputs.value.get(q.question) ?? '';

      const parts: string[] = [...selections];
      if (customInput.trim()) {
        parts.push(customInput.trim());
      }

      result[q.question] = parts.join(', ');
    }
    return result;
  });

  const compiledAnnotations = computed<QuestionAnnotations | undefined>(() => {
    const result: QuestionAnnotations = {};
    let hasEntries = false;
    for (const q of questions.value) {
      const selections = selectedOptions.value.get(q.question) ?? new Set();
      const notes = annotationNotes.value.get(q.question);
      // Copies: the desktop bridge structured-clones messages, which refuses the store's reactive proxy.
      const selectedPreviews = q.options.flatMap(o => (selections.has(o.label) && o.preview ? [[o.label, { ...o.preview }] as const] : []));
      const preview = q.multiSelect ? undefined : selectedPreviews[0]?.[1];
      const previews = q.multiSelect && selectedPreviews.length > 0 ? Object.fromEntries(selectedPreviews) : undefined;
      if (preview || previews || notes?.trim()) {
        result[q.question] = {
          ...(preview && { preview }),
          ...(previews && { previews }),
          ...(notes?.trim() && { notes: notes.trim() }),
        };
        hasEntries = true;
      }
    }
    return hasEntries ? result : undefined;
  });

  function setAnnotationNotes(questionText: string, notes: string) {
    annotationNotes.value = new Map(annotationNotes.value).set(questionText, notes);
  }

  function goToTab(index: number) {
    if (index >= 0 && index < totalTabs.value) {
      currentTabIndex.value = index;
      isCustomInputMode.value = false;
    }
  }

  function nextTab() {
    goToTab(currentTabIndex.value + 1);
  }

  function toggleOption(questionText: string, optionLabel: string, isMultiSelect: boolean) {
    const current = selectedOptions.value.get(questionText) ?? new Set();

    if (isMultiSelect) {
      const newSet = new Set(current);
      if (newSet.has(optionLabel)) {
        newSet.delete(optionLabel);
      } else {
        newSet.add(optionLabel);
      }
      selectedOptions.value = new Map(selectedOptions.value).set(questionText, newSet);
    } else {
      const newSet = new Set([optionLabel]);
      selectedOptions.value = new Map(selectedOptions.value).set(questionText, newSet);
      customInputs.value = new Map(customInputs.value).set(questionText, '');
      advanceAfterChoice();
    }
  }

  function advanceAfterChoice() {
    if (isOnSubmitTab.value) return;
    const isLastQuestion = currentTabIndex.value === questions.value.length - 1;
    if (!isLastQuestion || allAnswered.value) nextTab();
  }

  /** A single-select choice that stays on its tab: a design grid's radios check as the arrow keys move. */
  function chooseOption(questionText: string, optionLabel: string) {
    selectedOptions.value = new Map(selectedOptions.value).set(questionText, new Set([optionLabel]));
    customInputs.value = new Map(customInputs.value).set(questionText, '');
  }

  /** A saved non-empty single-select reply moves on as an option click in the list does; an empty one clears the reply and stays. */
  function saveCustomReply(questionText: string, value: string, isMultiSelect: boolean) {
    customInputs.value = new Map(customInputs.value).set(questionText, value);
    isCustomInputMode.value = false;
    if (!isMultiSelect && value.trim()) {
      selectedOptions.value = new Map(selectedOptions.value).set(questionText, new Set());
      advanceAfterChoice();
    }
  }

  function enterCustomInputMode() {
    isCustomInputMode.value = true;
  }

  function exitCustomInputMode() {
    isCustomInputMode.value = false;
  }

  return reactive({
    currentTabIndex,
    selectedOptions,
    customInputs,
    isCustomInputMode,
    questions,
    isOnSubmitTab,
    currentQuestion,
    currentSelections,
    currentCustomInput,
    allAnswered,
    compiledAnswers,
    annotationNotes,
    compiledAnnotations,
    setAnnotationNotes,
    goToTab,
    nextTab,
    toggleOption,
    chooseOption,
    saveCustomReply,
    enterCustomInputMode,
    exitCustomInputMode,
  });
}

export type QuestionAnswers = ReturnType<typeof useQuestionAnswers>;
