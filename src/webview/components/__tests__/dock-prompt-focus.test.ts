// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import PermissionPrompt from '../PermissionPrompt.vue';
import QuestionPrompt from '../QuestionPrompt.vue';
import SkillApprovalPrompt from '../SkillApprovalPrompt.vue';
import DockPrompts from '../DockPrompts.vue';
import FormPrompt from '../FormPrompt.vue';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { useQuestionStore } from '@/stores/useQuestionStore';
import type { PendingQuestionInfo } from '@shared/types/permissions';
import { i18n } from '@/i18n';

/** A docked prompt's options take focus as it appears, so arrow keys and Enter answer it without a click. */

const mounted: VueWrapper[] = [];

async function show(wrapper: VueWrapper): Promise<VueWrapper> {
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

const permissionCard = (): Promise<VueWrapper> => show(mount(PermissionPrompt, {
  props: { visible: true, toolUseId: 'p-1', toolName: 'Bash', command: 'rm -rf build' },
  global: { plugins: [i18n], stubs: { PermissionDestinationPicker: true } },
  attachTo: document.body,
}));

const BRANCH: PendingQuestionInfo = {
  toolUseId: 'q-1',
  questions: [{ question: 'Which branch?', header: 'Branch', multiSelect: false, options: [{ label: 'main', description: '' }, { label: 'dev', description: '' }] }],
};
function questionCard(visible = true, request = BRANCH): Promise<VueWrapper> {
  useQuestionStore().setQuestion(request);
  return show(mount(QuestionPrompt, { props: { visible, request }, global: { plugins: [i18n] }, attachTo: document.body }));
}

const formCard = (visible = true): Promise<VueWrapper> => show(mount(FormPrompt, {
  props: { visible, request: { toolUseId: 'f-1', form: { fields: [{ id: 'user', label: 'User', type: 'text', selector: '#user' }] } } },
  global: { plugins: [i18n] },
  attachTo: document.body,
}));

const skillCard = (): Promise<VueWrapper> => show(mount(SkillApprovalPrompt, {
  props: { visible: true, requestId: 's-1', skillName: 'deploy' },
  global: { plugins: [i18n] },
  attachTo: document.body,
}));

function focusedListbox(): HTMLElement | null {
  return document.activeElement?.closest<HTMLElement>('[role="listbox"]') ?? null;
}

function composer(): HTMLTextAreaElement {
  const textarea = document.createElement('textarea');
  document.body.appendChild(textarea);
  textarea.focus();
  return textarea;
}

beforeEach(() => setActivePinia(createPinia()));

afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
  document.body.innerHTML = '';
});

describe('a docked prompt as it appears', () => {
  it('focuses the options of a question card, named by the question', async () => {
    const card = await questionCard();

    expect(focusedListbox()?.getAttribute('aria-label')).toBe('Which branch?');
    expect(card.element.contains(document.activeElement)).toBe(true);
  });

  it('focuses the options of a skill card, named by its title', async () => {
    const card = await skillCard();

    expect(focusedListbox()?.getAttribute('aria-label')).toBe('Use skill "deploy"?');
    expect(card.element.contains(document.activeElement)).toBe(true);
  });

  it('focuses the options of a permission card, named by its title', async () => {
    const card = await permissionCard();

    expect(focusedListbox()?.getAttribute('aria-label')).toBe('Run this command?');
    expect(card.element.contains(document.activeElement)).toBe(true);
  });

  it('leaves focus in the composer the user is typing in', async () => {
    const textarea = composer();

    await questionCard();
    await skillCard();
    await formCard();

    expect(document.activeElement).toBe(textarea);
  });

  it('leaves focus on the bar that brought it up', async () => {
    const bar = document.createElement('div');
    bar.dataset['promptQueue'] = '';
    const next = document.createElement('button');
    bar.append(next);
    document.body.append(bar);
    next.focus();

    await questionCard();
    await formCard();

    expect(document.activeElement).toBe(next);
  });

  it('focuses the next question\'s options when the user picks its tab', async () => {
    const card = await questionCard(true, {
      toolUseId: 'q-2',
      questions: [
        { question: 'Which branch?', header: 'Branch', multiSelect: false, options: [{ label: 'main', description: '' }] },
        { question: 'Which remote?', header: 'Remote', multiSelect: false, options: [{ label: 'origin', description: '' }] },
      ],
    });

    const tab = card.findAll('[data-question-tab]')[1]!;
    (tab.element as HTMLElement).focus();
    await tab.trigger('click');
    await flushPromises();

    expect(focusedListbox()?.getAttribute('aria-label')).toBe('Which remote?');
  });

  // reka's listbox focuses its selected option whenever the selection changes in code; the next request is a new listbox, which mounts under the rule above
  it('leaves focus in the composer when the next request takes the place of one whose selection the user moved', async () => {
    const permissions = usePermissionStore();
    const raise = (id: string): void => permissions.addPermission(id, {
      owner: { kind: 'main' }, toolName: 'Bash', command: 'ls', suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'ls' }] }],
    });
    raise('p-1');
    raise('p-2');
    const card = await show(mount(DockPrompts, { global: { plugins: [i18n], stubs: { PermissionDestinationPicker: true } }, attachTo: document.body }));
    await card.get('[data-testid="permission-option-always-allow"]').trigger('click');
    card.getComponent({ name: 'PermissionDestinationPicker' }).vm.$emit('cancel');
    await flushPromises();
    expect(card.get('[data-testid="permission-option-always-allow"]').attributes('data-state')).toBe('checked');
    const textarea = composer();

    permissions.removePermission('p-1');
    await flushPromises();

    expect(card.get('[data-testid="permission-option-yes"]').attributes('data-state')).toBe('checked');
    expect(document.activeElement).toBe(textarea);
  });

  it('moves no focus while the prompt is not visible', async () => {
    const button = document.createElement('button');
    document.body.appendChild(button);
    button.focus();

    await questionCard(false);
    await formCard(false);

    expect(document.activeElement).toBe(button);
  });
});
