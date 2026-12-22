import { ref } from 'vue';
import { defineStore } from 'pinia';
import type { PendingQuestionInfo } from '@shared/types/permissions';

/** The questions core holds open, oldest first. What the user answers lives in each question's card (`useQuestionAnswers`). */
export const useQuestionStore = defineStore('question', () => {
  const pendingQuestions = ref<PendingQuestionInfo[]>([]);

  // Core posts every pending prompt again when the webview reports ready, so a known id is that same question, as it is now.
  function setQuestion(info: PendingQuestionInfo) {
    const known = pendingQuestions.value.some((pending) => pending.toolUseId === info.toolUseId);
    pendingQuestions.value = known
      ? pendingQuestions.value.map((pending) => (pending.toolUseId === info.toolUseId ? info : pending))
      : [...pendingQuestions.value, info];
  }

  function removeQuestion(toolUseId: string) {
    pendingQuestions.value = pendingQuestions.value.filter((pending) => pending.toolUseId !== toolUseId);
  }

  function $reset() {
    pendingQuestions.value = [];
  }

  return { pendingQuestions, setQuestion, removeQuestion, $reset };
});
