import { describe, it, expect, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useQuestionStore } from '../useQuestionStore';
import type { PendingQuestionInfo } from '@shared/types/permissions';

const question = (toolUseId: string, ...labels: string[]): PendingQuestionInfo => ({
  toolUseId,
  questions: [{ question: `Which ${toolUseId}?`, header: 'Pick', multiSelect: false, options: labels.map((label) => ({ label, description: '' })) }],
});
const ids = (): string[] => useQuestionStore().pendingQuestions.map((pending) => pending.toolUseId);

describe('useQuestionStore', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('holds every open question in the order they came, until each is answered', () => {
    const store = useQuestionStore();
    for (const id of ['t1', 't2', 't3']) store.setQuestion(question(id, 'A'));
    expect(ids()).toEqual(['t1', 't2', 't3']);

    store.removeQuestion('t2');
    expect(ids()).toEqual(['t1', 't3']);
  });

  it('takes a re-posted question\'s payload in its place, so a withdrawn option cannot linger', () => {
    const store = useQuestionStore();
    store.setQuestion(question('t1', 'A'));
    store.setQuestion(question('t2', 'A', 'B', 'C'));
    store.setQuestion(question('t3', 'A'));

    store.setQuestion(question('t2', 'A', 'B'));

    expect(ids()).toEqual(['t1', 't2', 't3']);
    expect(store.pendingQuestions[1]!.questions[0]!.options.map((option) => option.label)).toEqual(['A', 'B']);
  });

  it('forgets every question on reset', () => {
    const store = useQuestionStore();
    store.setQuestion(question('t1', 'A'));
    store.$reset();
    expect(ids()).toEqual([]);
  });
});
