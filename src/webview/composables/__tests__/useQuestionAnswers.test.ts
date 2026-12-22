import { describe, it, expect } from 'vitest';
import { shallowRef } from 'vue';
import { useQuestionAnswers, type QuestionAnswers } from '../useQuestionAnswers';
import type { Question, PendingQuestionInfo } from '@shared/types/permissions';

const opt = (label: string, content?: string) => ({ label, description: `${label} desc`, ...(content && { preview: { kind: 'markdown' as const, content } }) });

const singleSelectQuestion = (overrides: Partial<Question> = {}): Question => ({
  question: 'Which one?',
  header: 'Q1',
  multiSelect: false,
  options: [opt('A'), opt('B'), opt('C', '**preview-c**')],
  ...overrides,
});

const multiSelectQuestion = (overrides: Partial<Question> = {}): Question => ({
  question: 'Which features?',
  header: 'Q2',
  multiSelect: true,
  options: [opt('X', '_preview-x_'), opt('Y'), opt('Z')],
  ...overrides,
});

const pending = (questions: Question[]): PendingQuestionInfo => ({
  toolUseId: 'test-id',
  questions,
});
const answersTo = (questions: Question[]): QuestionAnswers => useQuestionAnswers(pending(questions));

describe('useQuestionAnswers.compiledAnswers', () => {
  it('joins multi-select selections with ", " (matches review display)', () => {
    const q = multiSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'X', true);
    answers.toggleOption(q.question, 'Z', true);
    expect(answers.compiledAnswers[q.question]).toBe('X, Z');
  });

  it('single-select returns the one selected label without separator overhead', () => {
    const q = singleSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'B', false);
    expect(answers.compiledAnswers[q.question]).toBe('B');
  });

  it('appends custom input alongside selections', () => {
    const q = multiSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'Y', true);
    answers.saveCustomReply(q.question, 'something else', true);
    expect(answers.compiledAnswers[q.question]).toBe('Y, something else');
  });

  it('serialization separator matches the review-tab display separator', () => {
    const q = multiSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'X', true);
    answers.toggleOption(q.question, 'Y', true);
    const submitted = answers.compiledAnswers[q.question];
    const displayed = ['X', 'Y'].join(', ');
    expect(submitted).toBe(displayed);
  });
});

describe('useQuestionAnswers.compiledAnnotations', () => {
  it('emits the typed preview of the single-select selected option', () => {
    const q = singleSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'C', false);
    expect(answers.compiledAnnotations).toEqual({
      [q.question]: { preview: { kind: 'markdown', content: '**preview-c**' } },
    });
  });

  it('emits a preview the desktop bridge can structured-clone, as the design grid chooses it without advancing', () => {
    const q = singleSelectQuestion({ options: [{ label: 'Cards', description: '', preview: { kind: 'design', path: 'variants/b/screens/S1.html' } }, opt('B')] });
    const answers = answersTo([q]);
    answers.chooseOption(q.question, 'Cards');

    expect(answers.currentTabIndex).toBe(0);
    const annotations = answers.compiledAnnotations!;
    expect(structuredClone(annotations)).toEqual({ [q.question]: { preview: { kind: 'design', path: 'variants/b/screens/S1.html' } } });
  });

  it('emits every selected multi-select option\'s preview by its label, as structured-cloneable copies', () => {
    const q = multiSelectQuestion({ options: [opt('X', '_preview-x_'), opt('Y'), opt('Z', '_preview-z_')] });
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'X', true);
    answers.toggleOption(q.question, 'Y', true);
    answers.toggleOption(q.question, 'Z', true);
    expect(structuredClone(answers.compiledAnnotations)).toEqual({
      [q.question]: { previews: { X: { kind: 'markdown', content: '_preview-x_' }, Z: { kind: 'markdown', content: '_preview-z_' } } },
    });
  });

  it('emits no multi-select preview when no selected option has one', () => {
    const q = multiSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'Y', true);
    expect(answers.compiledAnnotations).toBeUndefined();
  });

  it('emits notes when user adds them, regardless of selection', () => {
    const q = singleSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'A', false);
    answers.setAnnotationNotes(q.question, 'extra context');
    expect(answers.compiledAnnotations).toEqual({
      [q.question]: { notes: 'extra context' },
    });
  });

  it('combines preview and notes for single-select', () => {
    const q = singleSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'C', false);
    answers.setAnnotationNotes(q.question, 'note');
    expect(answers.compiledAnnotations).toEqual({
      [q.question]: { preview: { kind: 'markdown', content: '**preview-c**' }, notes: 'note' },
    });
  });

  it('returns undefined when no questions have annotations', () => {
    const q = singleSelectQuestion();
    const answers = answersTo([q]);
    answers.toggleOption(q.question, 'A', false);
    expect(answers.compiledAnnotations).toBeUndefined();
  });
});

describe('useQuestionAnswers.saveCustomReply', () => {
  const second = singleSelectQuestion({ question: 'Which size?', header: 'Q2' });

  it('a non-empty single-select reply moves to the next question and leaves custom mode', () => {
    const q = singleSelectQuestion();
    const answers = answersTo([q, second]);
    answers.toggleOption(q.question, 'A', false);
    answers.goToTab(0);
    answers.enterCustomInputMode();

    answers.saveCustomReply(q.question, 'my own', false);

    expect(answers.currentTabIndex).toBe(1);
    expect(answers.isCustomInputMode).toBe(false);
    expect(answers.compiledAnswers[q.question]).toBe('my own');
  });

  it('on the last question it moves to review only once every question is answered', () => {
    const q = singleSelectQuestion();
    const answers = answersTo([q, second]);
    answers.goToTab(1);
    answers.enterCustomInputMode();

    answers.saveCustomReply(second.question, 'large', false);
    expect(answers.currentTabIndex).toBe(1);
    expect(answers.isCustomInputMode).toBe(false);
    expect(answers.compiledAnswers[second.question]).toBe('large');

    answers.goToTab(0);
    answers.toggleOption(q.question, 'B', false);
    answers.enterCustomInputMode();
    answers.saveCustomReply(second.question, 'medium', false);
    expect(answers.isOnSubmitTab).toBe(true);
  });

  it('a multi-select reply never moves on', () => {
    const q = multiSelectQuestion();
    const answers = answersTo([q, second]);
    answers.enterCustomInputMode();

    answers.saveCustomReply(q.question, 'mine', true);

    expect(answers.currentTabIndex).toBe(0);
    expect(answers.isCustomInputMode).toBe(false);
  });

  it('an empty reply clears the earlier one and keeps the tab', () => {
    const q = singleSelectQuestion();
    const answers = answersTo([q, second]);
    answers.saveCustomReply(q.question, 'first', false);
    answers.goToTab(0);
    answers.enterCustomInputMode();

    answers.saveCustomReply(q.question, '  ', false);

    expect(answers.currentTabIndex).toBe(0);
    expect(answers.isCustomInputMode).toBe(false);
    expect(answers.compiledAnswers[q.question]).toBe('');
  });
});

describe('useQuestionAnswers against a re-posted question', () => {
  // Core posts every pending prompt again on webview ready, with the same id.
  it('keeps what the user chose and typed, and drops an option the new payload no longer offers', () => {
    const q = multiSelectQuestion();
    const request = shallowRef(pending([q]));
    const answers = useQuestionAnswers(request);
    answers.toggleOption(q.question, 'X', true);
    answers.saveCustomReply(q.question, 'my own answer', true);
    answers.setAnnotationNotes(q.question, 'a note');
    answers.nextTab();

    request.value = pending([multiSelectQuestion({ options: [opt('X'), opt('Y')] })]);

    expect(answers.compiledAnswers[q.question]).toBe('X, my own answer');
    expect(answers.compiledAnnotations?.[q.question]?.notes).toBe('a note');
    expect(answers.currentTabIndex).toBe(1);
    expect(answers.questions[0]!.options.map((o) => o.label)).toEqual(['X', 'Y']);
  });
});
