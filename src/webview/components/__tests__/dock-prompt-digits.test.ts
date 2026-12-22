// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import DockPrompts from '../DockPrompts.vue';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { useQuestionStore } from '@/stores/useQuestionStore';
import { i18n } from '@/i18n';

/**
 * One batch can raise a question beside a permission. The dock shows one of them, and a digit answers that one alone,
 * wherever focus is outside a text field, so "1" meant for the question never approves the command.
 */

const posted = vi.hoisted(() => [] as unknown[]);
vi.mock('@/composables/usePlatformBridge', () => ({ usePlatformBridge: () => ({ postMessage: (message: unknown) => void posted.push(message), onMessage: () => () => {} }) }));

// the dock loads these cards on their first use, which would land inside a test's waits
beforeAll(async () => {
  await Promise.all([import('../QuestionPrompt.vue'), import('../SkillApprovalPrompt.vue')]);
});

let dock: VueWrapper | null = null;

const permission = (): void => usePermissionStore().addPermission('p-1', { owner: { kind: 'main' }, toolName: 'Bash', command: 'rm -rf build' });
const question = (): void => useQuestionStore().setQuestion({
  toolUseId: 'q-1',
  questions: [{ question: 'Which branch?', header: 'Branch', multiSelect: false, options: [{ label: 'main', description: '' }, { label: 'dev', description: '' }] }],
});
const skill = (): void => usePermissionStore().addSkillApproval({ toolUseId: 's-1', skillName: 'deploy' });

async function docked(...raise: Array<() => void>): Promise<VueWrapper> {
  dock = mount(DockPrompts, { global: { plugins: [i18n] }, attachTo: document.body });
  for (const prompt of raise) prompt();
  await flushPromises();
  return dock;
}

async function press(key: string, target: EventTarget = document.body): Promise<void> {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await flushPromises();
}

beforeEach(() => {
  setActivePinia(createPinia());
  posted.length = 0;
});

afterEach(() => {
  dock?.unmount();
  dock = null;
  document.body.innerHTML = '';
});

describe('digits with a question waiting beside a permission', () => {
  it('answer the shown question, never the permission behind it', async () => {
    const card = await docked(question, permission);

    await press('1', card.get('[data-question-tab]').element);

    expect(posted).toEqual([]);
    expect(card.get('[data-testid="question-card"]').text()).toContain('Review your answers');
    expect(card.get('[data-testid="question-card"]').text()).toContain('main');
  });

  it.each([
    ['in the card', '[data-testid="permission-options"]'],
    ['on the bar that moves between the prompts', '[data-testid="prompt-queue"] button'],
  ])('answer the shown permission, never the question behind it, while focus is %s', async (_where, focused) => {
    const card = await docked(permission, question);

    await press('1', card.get(focused).element);

    expect(posted).toEqual([{ type: 'approveEdit', toolUseId: 'p-1', approved: true }]);
    expect(card.get('[data-testid="question-card"]').text()).toContain('Which branch?');
  });

  it('answer the shown permission while focus is outside the dock', async () => {
    await docked(permission, question);

    await press('2');

    expect(posted).toEqual([{ type: 'approveEdit', toolUseId: 'p-1', approved: false }]);
  });
});

describe('digits on a lone card', () => {
  it('pick the numbered option of a question from anywhere outside a text field', async () => {
    const card = await docked(question);

    await press('2');

    expect(card.get('[data-testid="question-card"]').text()).toContain('dev');
    expect(card.get('[data-testid="question-card"]').text()).not.toContain('main');
  });

  it('answer a skill approval from anywhere outside a text field', async () => {
    await docked(skill);

    await press('3');

    expect(posted).toEqual([{ type: 'approveSkill', toolUseId: 's-1', approved: false }]);
  });
});
