// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { toast } from 'vue-sonner';
import App from '@/App.vue';
import VirtualItemWrapper from '@/components/VirtualItemWrapper.vue';
import type { VirtualItem } from '@/composables/useVirtualizedMessages';
import { i18n } from '@/i18n';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { useElicitationStore } from '@/stores/useElicitationStore';
import { useThemePromptStore } from '@/stores/useThemePromptStore';
import { useQuestionStore } from '@/stores/useQuestionStore';
import { useFormStore } from '@/stores/useFormStore';
import { useDesignStore } from '@/stores/useDesignStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useStreamingStore } from '@/stores/useStreamingStore';
import { usePromptQueueStore } from '@/stores/usePromptQueueStore';
import { useExtensionUiStore } from '@/stores/useExtensionUiStore';
import { useUIStore } from '@/stores/useUIStore';
import { BUILTIN_THEME } from '@shared/themes/builtin';
import { VSCODE_HOST_CAPABILITIES, type WorktreeStateData } from '@shared/types/messages';
import ChatHeader from '@/components/chat-header/ChatHeader.vue';
import { installVisibilityObserver } from './visibility-observer';
import { installResizeObserver, type FakeResize } from './resize-observer';
import type { ChatMessage, ToolCall } from '@shared/types/session';
import type { DesignChatStateView } from '@shared/types/design';
import { installPreview } from '@/components/theme/__tests__/install-preview';
import type { ChatHost } from '@/composables/useChatHost';
import { HELD_EVENTS } from '@/composables/useTrustedVisibility';

// A remote chat's host, which the sign-in card needs: main's panel init names it, and a test sets it here.
const chatHost = await vi.hoisted(async () => (await import('vue')).shallowRef<ChatHost | undefined>(undefined));
vi.mock('@/composables/useChatHost', async (original) => ({ ...(await original<typeof import('@/composables/useChatHost')>()), useChatHost: () => chatHost }));

// Theme CSS reaches only [data-theme-scope] roots, and its @scope stops at [data-trusted]; a trusted card under a scope
// root, or a scope root inside a trusted card, would let a theme restyle consent UI.

if (!('fonts' in document)) {
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true });
}

// App.vue imports these cards lazily; compiling them on first use would land inside a test's waits
beforeAll(async () => {
  await Promise.all([
    import('@/components/QuestionPrompt.vue'),
    import('@/components/FormPrompt.vue'),
    import('@/components/SkillApprovalPrompt.vue'),
    import('@/components/PlanApprovalOverlay.vue'),
    import('@/components/theme/ThemeChangePrompt.vue'),
    import('@/components/theme/ThemeScreenshotPrompt.vue'),
    import('@/components/theme/ThemeInstallPrompt.vue'),
    import('@/components/theme/ThemeScreenshotGrantStrip.vue'),
  ]);
});

const mounted: VueWrapper[] = [];
beforeEach(() => setActivePinia(createPinia()));
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  chatHost.value = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Every [data-trusted] element with a scope root above it, and every scope root inside a trusted region. */
function crossings(root: ParentNode): string[] {
  const found: string[] = [];
  for (const trusted of root.querySelectorAll('[data-trusted]')) {
    if (trusted.parentElement?.closest('[data-theme-scope]')) found.push(`trusted under scope: ${trusted.outerHTML.slice(0, 120)}`);
  }
  for (const scope of root.querySelectorAll('[data-theme-scope]')) {
    if (scope.closest('[data-trusted]')) found.push(`scope inside trusted: ${scope.outerHTML.slice(0, 120)}`);
  }
  return found;
}

const MESSAGE: ChatMessage = { id: 'a1', role: 'assistant', content: 'Hello', timestamp: 1 };

function call(name: string, input: Record<string, unknown>, status: ToolCall['status'] = 'completed'): ToolCall {
  return { id: `call-${name}`, name, input, status };
}

function item(type: VirtualItem['type'], extra: Partial<VirtualItem> = {}): VirtualItem {
  return { id: `${type}-1`, type, message: MESSAGE, originalMessageIndex: 0, sourceMessageId: 'a1', spacingLevel: 0, ...extra };
}

// One row of each content block kind the transcript draws, with the element that must be its scope root.
// `inside`: an element a theme styles as a whole, which must be a strict descendant of the root, since @scope rules reach
// only the root's descendants.
const ROWS: readonly { readonly name: string; readonly item: VirtualItem; readonly root: string; readonly inside?: string }[] = [
  { name: 'user bubble', item: item('user-message', { message: { id: 'u1', role: 'user', content: 'hi', timestamp: 1 } }), root: '[data-theme-scope]', inside: '[data-block="user"]' },
  { name: 'markdown block', item: item('text-block', { text: '**done**' }), root: ':scope > [data-theme-scope]', inside: '[data-block="reply"]' },
  { name: 'streaming markdown', item: item('streaming-text', { text: 'typing' }), root: ':scope > [data-theme-scope]', inside: '[data-block="reply"]' },
  { name: 'thinking block', item: item('thinking-block', { message: { ...MESSAGE, thinking: 'hmm', thinkingDuration: 2 } }), root: ':scope > [data-theme-scope]', inside: '[data-thinking]' },
  { name: 'tool card', item: item('tool-call', { toolCall: call('Bash', { command: 'ls' }) }), root: '[data-theme-scope]', inside: '[data-tool-card]' },
  { name: 'compaction marker', item: item('compact-marker', { marker: { id: 'm1', timestamp: 1, trigger: 'manual', preTokens: 100 } }), root: ':scope > [data-theme-scope]', inside: '[data-block="compaction"]' },
  { name: 'cache miss notice', item: item('cache-miss-notice', { notice: { id: 'n1', missedTokens: 10, missedCost: 0.1, idleMs: 400_000, modelChanged: false, timestamp: 1 } }), root: ':scope > [data-theme-scope]', inside: '[data-block="notice"]' },
  { name: 'compaction aborted notice', item: item('compaction-aborted-notice', { compactionAborted: { id: 'n2', trigger: 'threshold', willRetry: true, timestamp: 1 } }), root: ':scope > [data-theme-scope]', inside: '[data-block="notice"]' },
  { name: 'thinking dropped notice', item: item('thinking-dropped-notice', { thinkingDropped: { id: 'n3', provider: 'anthropic', count: 1, reasons: [{ text: { message: 'unknown reason' }, count: 1 }], timestamp: 1 } }), root: ':scope > [data-theme-scope]', inside: '[data-block="notice"]' },
  { name: 'cache warming notice', item: item('cache-warming-notice', { cacheWarming: { id: 'n4', cost: 0.002, timestamp: 1, afterMessageId: null } }), root: ':scope > [data-theme-scope]', inside: '[data-block="notice"]' },
  { name: 'error notice', item: item('error-message', { message: { ...MESSAGE, role: 'error', content: 'broke' } }), root: ':scope > [data-theme-scope]', inside: '[data-block="notice"]' },
  { name: 'auth failure notice', item: item('error-message', { message: { ...MESSAGE, role: 'error', content: '401', authFailure: { account: 'deepseek', reason: 'rejected' } } }), root: ':scope > [data-theme-scope]', inside: '[data-block="notice"]' },
  { name: 'refusal notice', item: item('refusal-message', { message: { ...MESSAGE, role: 'refusal', refusalExplanation: 'no' } }), root: ':scope > [data-theme-scope]', inside: '[data-block="notice"]' },
  { name: 'background label', item: item('background-label', { text: 'Task result' }), root: ':scope > [data-theme-scope]', inside: '[data-block="background"]' },
  {
    name: 'design result card', root: ':scope > [data-theme-scope]', inside: '[data-block="design-result"]',
    item: item('design-result', { designCard: { kind: 'result', entryId: 'e1', afterMessageId: 'a1', afterTimestamp: 1, live: false, result: { designId: 'contacts-1a2b3c4d', version: 1, folder: '/designs/contacts-1a2b3c4d', title: 'Contacts', screens: ['S1'], decisions: [], check: { errors: 0, warnings: [] }, journeys: [], previousVersion: null, changes: [] } } }),
  },
  {
    name: 'design brief note', root: ':scope > [data-theme-scope]', inside: '[data-block="notice"]',
    item: item('design-brief', { designCard: { kind: 'brief', entryId: 'e2', afterMessageId: 'a1', afterTimestamp: 1, live: false, brief: { briefId: 'b1', text: 'Design the contacts page', reopened: false } } }),
  },
  {
    name: 'artifact check', root: ':scope > [data-theme-scope]', inside: '[data-block="artifact-check"]',
    item: item('artifact-check', { message: { ...MESSAGE, artifactCheck: { round: 1, rounds: 2, pages: [{ artifactId: 'chat-1.page', title: 'Page', errors: [], violations: [] }] } } }),
  },
  {
    name: 'artifact access note', root: ':scope > [data-theme-scope]', inside: '[data-block="artifact-access"]',
    item: item('artifact-access', { message: { ...MESSAGE, artifactAccess: { artifactId: 'chat-1.page', title: 'Page', access: { kind: 'model' }, allowed: true } } }),
  },
];

function row(virtual: VirtualItem): VueWrapper {
  const wrapper = mount(VirtualItemWrapper, {
    props: { item: virtual, top: 0, arriving: false, canRewind: false, promptIndex: 0 },
    global: { plugins: [i18n] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

describe('the transcript', () => {
  it.each(ROWS)('makes the $name its own transcript scope root, never the row', async ({ item: virtual, root, inside }) => {
    const wrapper = row(virtual);
    await flushPromises();
    const element = wrapper.element as HTMLElement;
    expect(element.hasAttribute('data-theme-scope')).toBe(false);
    const scope = element.querySelector(root);
    expect(scope?.getAttribute('data-theme-scope')).toBe('transcript');
    if (inside !== undefined) {
      const styled = scope!.querySelector(inside);
      expect(styled).not.toBeNull();
      expect(styled!.hasAttribute('data-theme-scope')).toBe(false);
    }
    expect(crossings(element)).toEqual([]);
  });

  it('leaves the plan card, which is trusted UI, with no scope root above or inside it', async () => {
    usePermissionStore().setPendingPlanApproval({ toolUseId: 'call-ExitPlanMode', planContent: '# Plan' });
    const wrapper = row(item('tool-call', { toolCall: call('ExitPlanMode', {}, 'awaiting_approval') }));
    await flushPromises();
    const card = wrapper.get('[data-testid="plan-card"]').element;
    expect(card.hasAttribute('data-trusted')).toBe(true);
    expect(card.parentElement?.closest('[data-theme-scope]')).toBeNull();
    expect(wrapper.element.querySelector('[data-theme-scope]')).toBeNull();
  });
});

const button = (card: string, text: string): HTMLElement => [...document.querySelectorAll<HTMLElement>(`[data-testid="${card}"] button`)].find((candidate) => candidate.textContent?.trim() === text)!;
/** Whether the question card took an answer to its one question, which moves it to its review. */
const reviewed = (): boolean => byTestId('question-card').textContent!.includes('Review your answers');
const byTestId = (testId: string): HTMLElement => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;

const DESIGN: DesignChatStateView = {
  designId: 'contacts-1a2b3c4d', title: 'Design · Contacts', folder: '/designs/contacts-1a2b3c4d', parentSessionId: 'parent-1', parentTitle: 'Contacts',
  status: 'draft', version: null, fidelity: 'interactive', ruleSet: 'full', enabled: true, superseded: false, supersededBy: null, decisions: [],
};

// Every card of the dock whose one press is the answer: how core's message raises it, the control a click answers it on, the
// message that answer posts, and whether digits answer it. `digit` cards answer 1 from the document, past their own root.
const GATED_CARDS: readonly { readonly card: string; readonly raise: () => void; readonly press: () => HTMLElement; readonly answer: string; readonly digit: boolean }[] = [
  {
    card: 'permission-card', answer: 'approveEdit', digit: true,
    raise: () => usePermissionStore().addPermission('e1', { owner: { kind: 'main' }, toolName: 'Bash', toolInput: { command: 'rm -rf build' }, command: 'rm -rf build' }),
    press: () => byTestId('permission-option-no'),
  },
  {
    card: 'skill-card', answer: 'approveSkill', digit: true,
    raise: () => usePermissionStore().addSkillApproval({ toolUseId: 's1', skillName: 'deploy' }),
    press: () => document.querySelector<HTMLElement>('[data-testid="skill-card"] [role="option"]')!,
  },
  {
    card: 'elicitation-card', answer: 'answerElicitation', digit: false,
    raise: () => useElicitationStore().addElicitation({ serverName: 'jira', message: 'Token?', mode: 'form', elicitationId: 'el1', requestedSchema: { properties: { token: { type: 'string' } } } }),
    press: () => button('elicitation-card', 'Decline'),
  },
  {
    card: 'sign-in-card', answer: 'continueWithMySignIn', digit: false,
    raise: () => {
      chatHost.value = { name: 'prod-1', computer: 'ALEXIOS-PC' };
      usePermissionStore().addSignIn({ requestId: 'si-1', provider: 'anthropic' });
    },
    press: () => byTestId('sign-in-continue'),
  },
  {
    card: 'form-card', answer: 'answerForm', digit: false,
    raise: () => useFormStore().setForm({ toolUseId: 'f1', form: { fields: [{ id: 'name', label: 'Name', type: 'text', selector: '#name' }] } }),
    press: () => button('form-card', 'Cancel'),
  },
  {
    card: 'design-version-card', answer: 'resolveDesignVersionDecision', digit: true,
    raise: () => useDesignStore().addVersionPrompt({ promptId: 'dv-1', designId: 'contacts-1a2b3c4d', fromVersion: 1, toVersion: 2, changes: [] }),
    press: () => byTestId('design-version-replan'),
  },
  {
    card: 'design-approval-card', answer: 'resolveDesignApproval', digit: true,
    raise: () => useDesignStore().addApprovalPrompt({ promptId: 'da-1', designId: 'contacts-1a2b3c4d', summary: 'The contacts list', previousVersion: null, changes: [], warnings: [], decisions: [], screens: [], hasParent: true }),
    press: () => byTestId('design-approval-option-stop'),
  },
  {
    card: 'theme-change-card', answer: 'resolveThemeChange', digit: true,
    raise: () => useThemePromptStore().setChangePrompt({
      promptId: 'tc-1', toolUseId: 'call_1', action: 'theme', theme: BUILTIN_THEME, themeName: 'Amber', looks: ['dark'], isNew: true,
      changes: [], contrast: [], state: 'waiting', planMode: false, canShowInWindow: true, showInWindow: false, owner: { kind: 'main' },
    }),
    press: () => byTestId('theme-change-option-discard'),
  },
  {
    card: 'theme-screenshot-card', answer: 'resolveThemeScreenshot', digit: true,
    raise: () => useThemePromptStore().setScreenshotPrompt({ promptId: 'ts-1', toolUseId: 'call_2', url: 'app://damocles/theme-shot/3f2a9c', width: 1280, height: 800, owner: { kind: 'main' } }),
    press: () => byTestId('theme-screenshot-option-deny'),
  },
  {
    card: 'theme-install-card', answer: 'resolveThemeInstall', digit: true,
    raise: () => useThemePromptStore().setInstallPrompt({ promptId: 'ti-1', toolUseId: 'call_3', preview: installPreview(), owner: { kind: 'main' } }),
    press: () => byTestId('theme-install-cancel'),
  },
];
const ANSWERS: ReadonlySet<string> = new Set(GATED_CARDS.map((gated) => gated.answer));
const raiseQuestion = (): void => useQuestionStore().setQuestion({ toolUseId: 'q1', questions: [{ question: 'Which layout?', header: 'Layout', multiSelect: false, options: [{ label: 'Grid', description: '' }, { label: 'List', description: '' }] }] });
// Every card the dock can show, the question's among them, whose answer takes a review and a Submit.
const DOCK_CARDS: readonly { readonly card: string; readonly raise: () => void }[] = [...GATED_CARDS, { card: 'question-card', raise: raiseQuestion }];

/** Raises every kind of prompt, one of each. */
function raiseAll(): void {
  for (const { raise } of DOCK_CARDS) raise();
}
/** Walks the dock through every waiting prompt, one card at a time, and hands each to `visit` once it is drawn. */
async function eachCard(visit: (card: HTMLElement) => void | Promise<void>): Promise<void> {
  const queue = usePromptQueueStore();
  const seen: string[] = [];
  for (let step = 0; step < DOCK_CARDS.length; step++) {
    await vi.waitFor(() => expect(document.querySelectorAll('[data-dock-prompt]')).toHaveLength(1));
    const card = document.querySelector<HTMLElement>('[data-dock-prompt]')!;
    seen.push(card.dataset.testid!);
    await visit(card);
    queue.step(1);
    await flushPromises();
  }
  expect(seen.sort()).toEqual(DOCK_CARDS.map(({ card }) => card).sort());
}

async function chatPage(visible: boolean): Promise<{ visibility: ReturnType<typeof installVisibilityObserver>; answers: () => string[] }> {
  const visibility = installVisibilityObserver(visible);
  useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, damoclesTheme: true });
  // the setup's VS Code stub, which usePlatformBridge posts through
  const posted = vi.spyOn(acquireVsCodeApi!(), 'postMessage');
  mounted.push(mount(App, { global: { plugins: [i18n] }, attachTo: document.body }));
  await flushPromises();
  return { visibility, answers: () => posted.mock.calls.map(([message]) => (message as { type: string }).type).filter((type) => ANSWERS.has(type)) };
}

describe('the chat page', () => {
  it('keeps every trusted card of the dock and the plan overlay out of every scope root, with the empty state scoped', async () => {
    raiseAll();
    usePermissionStore().setPendingPlanApproval({ toolUseId: 'p1', planContent: '# Plan' });
    useThemePromptStore().setScreenshotGrant(true);
    mounted.push(mount(App, { global: { plugins: [i18n] }, attachTo: document.body }));
    await flushPromises();
    await vi.waitFor(() => expect(byTestId('theme-screenshot-grant')).not.toBeNull());

    for (const testId of ['prompt-queue', 'theme-screenshot-grant', 'plan-ready-banner']) expect(byTestId(testId)?.hasAttribute('data-trusted'), testId).toBe(true);
    expect(document.querySelector('[role="dialog"][data-trusted]')).not.toBeNull();
    expect(document.querySelector('[data-testid="empty-state"]')?.getAttribute('data-theme-scope')).toBe('transcript');
    expect(document.querySelector('[data-testid="empty-state"] [data-block="empty"]')).not.toBeNull();
    await eachCard((card) => {
      expect(card.hasAttribute('data-trusted'), card.dataset.testid).toBe(true);
      expect(crossings(document), card.dataset.testid).toEqual([]);
    });
  });

  // The banner takes no decision: its one button opens the overlay, whose footer is the gated surface.
  it('opens the plan overlay from the banner while the banner is covered, and never observes the banner', async () => {
    usePermissionStore().setPendingPlanApproval({ toolUseId: 'p1', planContent: '# Plan' });
    // the plan arrives with its overlay open; closed, the banner's Review is what opens it again
    usePermissionStore().hidePlanOverlay();
    const { visibility } = await chatPage(false);
    await vi.waitFor(() => expect(byTestId('plan-ready-banner')).not.toBeNull());
    const banner = byTestId('plan-ready-banner');

    expect(visibility.observed()).not.toContain(banner);
    expect(banner.hasAttribute('data-trusted-ready')).toBe(false);
    expect(banner.hasAttribute('data-trusted')).toBe(true);
    expect(banner.querySelector('button')!.hasAttribute('aria-disabled')).toBe(false);
    expect(banner.querySelector('[role="status"]')).toBeNull();

    banner.querySelector('button')!.click();
    await flushPromises();
    expect(usePermissionStore().isPlanOverlayVisible).toBe(true);
  });

  // Revoke is a decision of the chat's grant, so the strip holds it like a card; its note covers its one row of text.
  it('holds the screenshot grant strip\'s Revoke while the strip is covered, outside the dimmed prompts', async () => {
    useThemePromptStore().setScreenshotGrant(true);
    const visibility = installVisibilityObserver(false);
    useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, damoclesTheme: true });
    const posted = vi.spyOn(acquireVsCodeApi!(), 'postMessage');
    mounted.push(mount(App, { global: { plugins: [i18n] }, attachTo: document.body }));
    await flushPromises();
    await vi.waitFor(() => expect(byTestId('theme-screenshot-grant')).not.toBeNull());
    const strip = byTestId('theme-screenshot-grant');
    const revokes = (): unknown[] => posted.mock.calls.map(([message]) => message).filter((message) => (message as { type: string }).type === 'revokeThemeScreenshotGrant');

    expect(strip.closest('[data-testid="chat-prompts"]')).toBeNull();
    expect(visibility.observed()).toContain(strip);
    const note = [...strip.querySelectorAll<HTMLElement>('p[role="status"]')].filter((region) => region.classList.contains('absolute'));
    expect(note).toHaveLength(1);
    expect([...note[0]!.classList]).toEqual(expect.arrayContaining(['pointer-events-none', 'absolute', 'inset-0']));
    expect(note[0]!.parentElement!.querySelector('button')).toBeNull();
    byTestId('theme-screenshot-grant-revoke').click();
    await flushPromises();
    expect(revokes()).toEqual([]);

    visibility.report(true);
    await flushPromises();
    byTestId('theme-screenshot-grant-revoke').click();
    await flushPromises();
    expect(revokes()).toEqual([{ type: 'revokeThemeScreenshotGrant' }]);

    // the grant ends while Revoke holds focus: the composer takes it, not the body
    byTestId('theme-screenshot-grant-revoke').focus();
    useThemePromptStore().setScreenshotGrant(false);
    await flushPromises();
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
  });

  it.each(GATED_CARDS)('gates $card on its own whole visibility, answering no click while covered', async ({ card, raise, press, answer }) => {
    raise();
    const { visibility, answers } = await chatPage(false);
    await vi.waitFor(() => expect(byTestId(card)).not.toBeNull());

    expect(visibility.observed()).toContain(byTestId(card));
    expect(byTestId(card).getAttribute('data-trusted-ready')).toBe('false');
    for (const init of visibility.inits) expect(init).toEqual({ threshold: 1, trackVisibility: true, delay: 100 });
    press().click();
    await flushPromises();
    expect(answers()).toEqual([]);

    // a card with a part out of view is not answered either, whatever else the observer says of it
    visibility.report(true, 0.9);
    await flushPromises();
    press().click();
    await flushPromises();
    expect(answers()).toEqual([]);

    visibility.report(true);
    await flushPromises();
    expect(byTestId(card).getAttribute('data-trusted-ready')).toBe('true');
    press().click();
    await flushPromises();
    expect(answers()).toEqual([answer]);
  });

  it('gates a question\'s options on the card\'s own whole visibility', async () => {
    raiseQuestion();
    const { visibility } = await chatPage(false);
    await vi.waitFor(() => expect(byTestId('question-card')).not.toBeNull());
    const pick = (): void => document.querySelector<HTMLElement>('[data-testid="question-card"] [data-option-label="Grid"]')?.click();
    for (const ratio of [0, 0.9]) {
      visibility.report(ratio > 0, ratio);
      await flushPromises();
      pick();
      await flushPromises();
      expect(reviewed(), String(ratio)).toBe(false);
    }
    visibility.report(true);
    await flushPromises();
    pick();
    await flushPromises();
    expect(reviewed()).toBe(true);
  });

  // A digit is heard on the document, past the card's own root, so each card's digit rule asks the card's gate itself.
  it.each(GATED_CARDS.filter((gated) => gated.digit))('answers no digit on a lone $card while it is covered', async ({ card, raise, answer }) => {
    raise();
    const { visibility, answers } = await chatPage(false);
    await vi.waitFor(() => expect(byTestId(card)).not.toBeNull());
    const one = (): boolean => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));

    one();
    await flushPromises();
    expect(answers()).toEqual([]);
    expect(byTestId(card)).not.toBeNull();

    visibility.report(true);
    await flushPromises();
    one();
    await flushPromises();
    expect(answers()).toEqual([answer]);
  });

  it('answers no digit on a lone question card while it is covered', async () => {
    raiseQuestion();
    const { visibility } = await chatPage(false);
    await vi.waitFor(() => expect(byTestId('question-card')).not.toBeNull());
    const one = (): boolean => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));

    one();
    await flushPromises();
    expect(reviewed()).toBe(false);

    visibility.report(true);
    await flushPromises();
    one();
    await flushPromises();
    expect(reviewed()).toBe(true);
    expect(byTestId('question-card').textContent).toContain('Grid');
  });

  it('gates the always-allow step of the permission card, which writes the rule, on its own dialog', async () => {
    usePermissionStore().addPermission('e1', {
      owner: { kind: 'main' }, toolName: 'Bash', toolInput: { command: 'ls' }, command: 'ls',
      suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }] }],
    });
    const { visibility, answers } = await chatPage(true);
    await vi.waitFor(() => expect(byTestId('permission-option-always-allow')).not.toBeNull());
    byTestId('permission-option-always-allow').click();
    await flushPromises();
    const dialog = byTestId('permission-destination-picker');
    const surface = byTestId('permission-destination-surface');
    expect(dialog.hasAttribute('data-trusted')).toBe(true);
    expect(dialog.closest('[data-theme-scope]')).toBeNull();
    expect(visibility.observed()).toContain(surface);

    visibility.report(false);
    await flushPromises();
    expect(surface.getAttribute('data-trusted-ready')).toBe('false');
    byTestId('permission-destination-projectSettings').click();
    await flushPromises();
    expect(answers()).toEqual([]);
    expect(byTestId('permission-destination-picker')).not.toBeNull();

    visibility.report(true);
    await flushPromises();
    byTestId('permission-destination-projectSettings').click();
    await flushPromises();
    expect(answers()).toEqual(['approveEdit']);
  });

  it.each(DOCK_CARDS)('shows the reason in a live region $card holds from the start, laid over the card so that it moves nothing', async ({ card, raise }) => {
    raise();
    await chatPage(false);
    await vi.waitFor(() => expect(byTestId(card)).not.toBeNull());
    const regions = [...byTestId(card).querySelectorAll<HTMLElement>('p[role="status"]')].filter((region) => region.classList.contains('absolute'));
    expect(regions).toHaveLength(1);
    expect(regions[0]!.textContent).toBe('');
    expect([...regions[0]!.classList]).toEqual(expect.arrayContaining(['pointer-events-none', 'absolute', 'inset-x-0']));
    await vi.waitFor(() => expect(regions[0]!.querySelector('[data-testid="trusted-checking"]')?.textContent)
      .toBe('This card must be fully visible before you can answer. Scroll it into view or move what covers it.'));
  });

  // IntersectionObserver v2 counts any paint over a card, a shadow included, so what floats over the transcript must stay
  // inside its clipped frame, never reaching the dock below it.
  it('positions the jump-to-latest button and the toaster in the transcript frame, which clips them, outside the dock', async () => {
    const app = mount(App, { global: { plugins: [i18n] }, attachTo: document.body });
    mounted.push(app);
    useStreamingStore().addToolCall({ id: 'b1', name: 'Bash', input: { command: 'ls' } });
    await flushPromises();
    const frame = document.querySelector<HTMLElement>('[data-testid="transcript-frame"]')!;
    const view = frame.querySelector<HTMLElement>('.message-container')!;
    Object.defineProperty(view, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(view, 'clientHeight', { configurable: true, value: 100 });
    view.scrollTop = 900;
    view.dispatchEvent(new Event('scroll'));
    view.scrollTop = 100;
    view.dispatchEvent(new Event('scroll'));
    toast.info('Saved');
    await flushPromises();

    const jump = document.querySelector<HTMLElement>('[data-testid="scroll-to-bottom"]');
    const toaster = document.querySelector<HTMLElement>('[data-sonner-toaster]');
    expect(jump?.classList).toContain('absolute');
    expect(toaster).not.toBeNull();
    expect(frame.classList).toContain('relative');
    expect(frame.classList).toContain('overflow-clip');
    expect(frame.contains(jump)).toBe(true);
    expect(frame.contains(toaster)).toBe(true);
    expect(frame.contains(document.querySelector('[data-testid="chat-dock"]'))).toBe(false);
  });

  // A shadow's blur reaches its blur radius past the offset box; a clipping box closer than that cuts the glow in a hard line.
  it("keeps the jump-to-latest button's glow inside the box that clips it, in the transcript and in an overlay", () => {
    const glow = /shadow-\[0_([\d.]+)rem_([\d.]+)rem_color-mix/.exec(readFileSync(join(WEBVIEW, 'components/JumpToLatestButton.vue'), 'utf8'));
    expect(glow).not.toBeNull();
    const [offsetY, blur] = [Number(glow![1]), Number(glow![2])];
    for (const parent of ['App.vue', 'components/OverlayShell.vue']) {
      const classes = /<JumpToLatestButton[^>]*?\sclass="([^"]*)"/.exec(readFileSync(join(WEBVIEW, parent), 'utf8'))?.[1] ?? '';
      // a Tailwind spacing step is 0.25rem
      const inset = (side: string): number => Number(new RegExp(`(?:^| )${side}-([\\d.]+)(?: |$)`).exec(classes)?.[1] ?? Number.NaN) * 0.25;
      expect(offsetY + blur, parent).toBeLessThanOrEqual(inset('bottom'));
      expect(blur, parent).toBeLessThanOrEqual(inset('inset-e'));
    }
  });
});

// IntersectionObserver v2 counts a shadow over a card as covering it, and a card's shadow reaches past the gap to the next
// one, so every dock item draws its shadow on one layer under every item's body.
const WEBVIEW = join(__dirname, '..');
const DOCK_ITEM_SOURCES = [
  'components/DockBanner.vue',
  'components/PermissionPrompt.vue',
  'components/QuestionPrompt.vue',
  'components/FormPrompt.vue',
  'components/SkillApprovalPrompt.vue',
  'components/ElicitationPrompt.vue',
  'components/SignInPrompt.vue',
  'components/PlanReadyBanner.vue',
  'components/design/DesignVersionPrompt.vue',
  'components/design/DesignApprovalPrompt.vue',
  'components/theme/ThemeChangePrompt.vue',
  'components/theme/ThemeScreenshotPrompt.vue',
  'components/theme/ThemeInstallPrompt.vue',
  'components/theme/ThemeScreenshotGrantStrip.vue',
] as const;
/** The declarations of the first rule written `<selector> {` in `css`. */
function ruleBody(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThan(-1);
  return css.slice(at + selector.length, css.indexOf('}', at));
}

describe('the dock', () => {
  it('draws the shadow layer under the bodies from the class alone, whatever --d-shadow holds', () => {
    const css = readFileSync(join(WEBVIEW, 'style.css'), 'utf8');
    // the wrapper makes no stacking context, so its layer resolves in the dock's
    const wrapper = ruleBody(css, '.d-dock-shadow');
    expect(wrapper).toContain('position: relative;');
    expect(wrapper).not.toMatch(/z-index|isolation|transform|opacity|filter|contain/);
    const layer = ruleBody(css, '.d-dock-shadow::before');
    for (const declaration of ['position: absolute;', 'inset: 0;', 'z-index: -1;', 'border-radius: inherit;', 'box-shadow: var(--d-shadow);', 'pointer-events: none;']) {
      expect(layer).toContain(declaration);
    }
    const body = ruleBody(css, '.d-dock-shadow > *');
    expect(body).toContain('position: relative;');
    expect(body).toContain('z-index: 1;');
  });

  it.each(DOCK_ITEM_SOURCES)('%s draws its shadow through .d-dock-shadow, never on its body', (file) => {
    const source = readFileSync(join(WEBVIEW, file), 'utf8');
    expect(source).toContain('d-dock-shadow');
    expect(source).not.toContain('shadow-(--d-shadow)');
  });

  it('is isolated, and each raised item is the only child of a shadow wrapper that shares its trust', async () => {
    raiseAll();
    usePermissionStore().setPendingPlanApproval({ toolUseId: 'p1', planContent: '# Plan' });
    useThemePromptStore().setScreenshotGrant(true);
    useUIStore().setAuthFailure({ account: 'xai', reason: 'noApiAccess' });
    mounted.push(mount(App, { global: { plugins: [i18n] }, attachTo: document.body }));
    await flushPromises();
    const strips = ['auth-banner', 'plan-ready-banner', 'theme-screenshot-grant'];
    await vi.waitFor(() => {
      for (const testId of strips) expect(byTestId(testId), testId).not.toBeNull();
    });

    const dock = byTestId('chat-dock');
    expect(dock.classList).toContain('isolate');
    const wrapped = (item: HTMLElement): void => {
      const wrapper = item.parentElement!;
      expect([...wrapper.classList].filter((name) => name !== 'empty:hidden'), item.dataset.testid).toEqual(['d-dock-shadow', 'rounded-14']);
      expect(wrapper.children, item.dataset.testid).toHaveLength(1);
      expect(wrapper.hasAttribute('data-trusted'), item.dataset.testid).toBe(item.hasAttribute('data-trusted'));
    };
    for (const testId of strips) wrapped(byTestId(testId));
    // every prompt of the dock takes an answer, so each is trusted UI, and so is the wrapper that draws its shadow
    await eachCard((card) => {
      expect(dock.contains(card), card.dataset.testid).toBe(true);
      expect(card.hasAttribute('data-trusted'), card.dataset.testid).toBe(true);
      wrapped(card);
      // the install card's wrapper stays, empty and out of the layout, while another prompt shows
      const shadows = [...dock.querySelectorAll('.d-dock-shadow')].filter((wrapper) => wrapper.children.length > 0 || !wrapper.classList.contains('empty:hidden'));
      expect(shadows, card.dataset.testid).toHaveLength(strips.length + 1);
      const ownShadows = [...dock.querySelectorAll('[class]')].filter((element) => element.getAttribute('class')!.includes('shadow-(--d-shadow)'));
      expect(ownShadows.map((element) => element.outerHTML.slice(0, 120)), card.dataset.testid).toEqual([]);
    });
  });

  // Theme CSS can grow only what is inside a scope root, so each box, sized by its own class, keeps the dock's height.
  it('holds the run status row\'s and the status strip\'s scope roots in unscoped clip boxes that are items of the dock\'s column', async () => {
    // a real Transition, whose stub element would sit between the row's box and the column
    mounted.push(mount(App, { global: { plugins: [i18n], stubs: { transition: false } }, attachTo: document.body }));
    useUIStore().setProcessing(true);
    await flushPromises();
    const roots = [...document.querySelectorAll<HTMLElement>('[data-theme-scope~="composerStatus"]')];
    expect(roots.map((root) => root.parentElement!.dataset.testid)).toEqual(['run-status-box', 'composer-status-box']);
    for (const [root, sizing] of roots.map((root, index) => [root, ['run-status-box', 'status-box'][index]!] as const)) {
      const box = root.parentElement!;
      expect([...box.classList]).toEqual(expect.arrayContaining([sizing, 'overflow-clip']));
      expect(box.closest('[data-theme-scope]')).toBeNull();
      const column = box.parentElement!;
      expect(column.closest('[data-testid="chat-dock"]')).not.toBeNull();
      expect([...column.classList]).toEqual(expect.arrayContaining(['flex-col', 'gap-2']));
    }
  });

  // The message box grows with its text and its toolbar row wraps, so only a control of a fixed size is a root, alone in a box of
  // that size; what states safety or runs the chat (the mode control, YOLO, the refused notice and its host badge, the IDE
  // context, model and send or stop controls) sits outside every root.
  it('holds the chat header\'s and each message box button\'s chatChrome root in an unscoped box of a fixed size, and keeps the safety and run controls outside every root', async () => {
    chatHost.value = { name: 'prod-1', computer: 'ALEXIOS-PC' };
    useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, voice: true, ideContext: true });
    mounted.push(mount(App, { global: { plugins: [i18n], stubs: { transition: false } }, attachTo: document.body }));
    await flushPromises();
    useSettingsStore().setDangerouslySkipPermissions(true);
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'permissionModeRefused', mode: 'dangerouslySkipPermissions', reason: 'remote-host' } }));
    await flushPromises();

    const roots = [...document.querySelectorAll<HTMLElement>('[data-theme-scope~="chatChrome"]')];
    expect(roots.map((root) => root.parentElement!.dataset.testid)).toEqual(['chat-header-box', 'composer-mention-box', 'composer-attach-box']);
    for (const root of roots) expect(root.parentElement!.closest('[data-theme-scope]'), root.parentElement!.dataset.testid).toBeNull();
    // the header's box is as tall as the header, whose height is fixed
    const headerBox = byTestId('chat-header-box');
    expect([...headerBox.classList]).toEqual(expect.arrayContaining(['header-box', 'h-full', 'overflow-clip']));
    // the title row's track is the title's leading, which density scales
    expect(headerBox.querySelector('[data-theme-scope]')!.classList).toContain('grid-rows-[minmax(0,1fr)_--spacing(5)_auto_minmax(0,1fr)]');
    expect(byTestId('chat-header-title').classList).toContain('text-13.5/5');
    expect(headerBox.parentElement!.dataset.testid).toBe('chat-header');
    expect(headerBox.parentElement!.classList).toContain('h-11.5');
    // each button's box takes the button's own size
    for (const name of ['mention', 'attach', 'send']) {
      const box = byTestId(`composer-${name}-box`);
      const size = [...byTestId(`composer-${name}`).classList].find((token) => /^size-[\d.]+$/.test(token));
      expect(size, name).toBeDefined();
      expect([...box.classList], name).toEqual(expect.arrayContaining(['control-box', 'overflow-clip', 'flex-none', size!]));
      expect(box.querySelectorAll('button'), name).toHaveLength(1);
    }
    for (const testId of ['composer-mode', 'composer-yolo', 'yolo-refused', 'composer-ide', 'composer-model', 'composer-voice', 'composer-send', 'composer']) {
      expect(byTestId(testId).closest('[data-theme-scope]'), testId).toBeNull();
    }
    expect(byTestId('yolo-refused').querySelector('[data-trusted-mark]')).not.toBeNull();
    expect(crossings(document.body)).toEqual([]);
  });

  // The worktree chip states worktree isolation (D62), so the whole line under the title is a mark a theme cannot dress up, and
  // a child of the root itself; chatChrome takes paint properties only, so no themed element beside it moves or narrows it.
  it('makes the chat header\'s folder, branch and worktree line one safety mark, a child of the chatChrome root', async () => {
    const FOLDERS = [{ key: 'c:\\w\\app', name: 'app', label: 'app', path: 'C:\\w\\app', branch: 'main' }, { key: 'c:\\w\\api', name: 'api', label: 'api', path: 'C:\\w\\api' }];
    const places: ReadonlyArray<{ readonly name: string; readonly worktree: WorktreeStateData | null; readonly parts: readonly string[] }> = [
      { name: 'folder picker and branch', worktree: null, parts: ['workspace-folder-chip', 'chat-header-branch'] },
      { name: 'live worktree', worktree: { phase: 'ready', place: 'worktree', canHandOff: true, branch: 'damocles/fix', baseBranch: 'main', behind: 2 }, parts: ['workspace-folder-chip', 'chat-header-worktree', 'chat-header-worktree-note'] },
      { name: 'deleted worktree', worktree: { phase: 'deleted', place: 'worktree', canHandOff: false, projectName: 'app' }, parts: ['chat-header-folder', 'chat-header-worktree'] },
    ];
    for (const { name, worktree, parts } of places) {
      setActivePinia(createPinia());
      useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, folderPickerInPanel: true });
      if (worktree?.phase !== 'deleted') useSettingsStore().setWorkspaceFolders(FOLDERS, FOLDERS[0]!.key, FOLDERS[0]!.key);
      useUIStore().worktree = worktree;
      const wrapper = mount(ChatHeader, { global: { plugins: [i18n], stubs: { transition: false } }, attachTo: document.body });
      try {
        await flushPromises();

        const place = byTestId('chat-header-place');
        expect(place.hasAttribute('data-trusted-mark'), name).toBe(true);
        expect(place.parentElement!.getAttribute('data-theme-scope'), name).toBe('chatChrome');
        for (const part of parts) expect(byTestId(part)?.closest('[data-trusted-mark]'), `${name}: ${part}`).toBe(place);
        expect(place.querySelectorAll('[data-part]'), name).toHaveLength(0);
        if (worktree?.phase === 'ready') expect([...place.querySelectorAll('button')].map((button) => button.dataset.testid), name).toContain('chat-header-worktree');
        // the picker's -ms-1 ring overhang lies within the root's ps-1, so the 4px clip margin holds its whole focus ring
        if (parts.includes('workspace-folder-chip')) {
          expect(byTestId('workspace-folder-chip').classList, name).toContain('-ms-1');
          expect(place.parentElement!.classList, name).toContain('ps-1');
        }
      } finally {
        wrapper.unmount();
        document.body.innerHTML = '';
      }
    }
  });

  // A menu inside the root would sit under its paint clip and within reach of theme CSS.
  it('opens the chat header\'s menus outside the chatChrome root', async () => {
    mounted.push(mount(ChatHeader, { global: { plugins: [i18n], stubs: { transition: false } }, attachTo: document.body }));
    await flushPromises();
    const trigger = byTestId('chat-header-more');
    expect(trigger.closest('[data-theme-scope~="chatChrome"]')).not.toBeNull();
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushPromises();
    const menu = byTestId('chat-header-more-menu');
    expect(menu).not.toBeNull();
    expect(menu.closest('[data-theme-scope]')).toBeNull();
  });
});

// The visibility check needs the whole card in view, so a card must always fit the page: each is one element of at most
// 70dvh that scrolls inside itself, and the page scrolls when the dock outgrows it.
describe('a dock card always fits the page', () => {
  it('bounds every prompt of the dock at 70dvh, with its content scrolling inside it, on a page that scrolls', async () => {
    raiseAll();
    await chatPage(true);
    await eachCard((card) => {
      expect([...card.classList], card.dataset.testid).toEqual(expect.arrayContaining(['max-h-[70dvh]', 'overflow-x-hidden', 'overflow-y-auto']));
    });
    const page = byTestId('chat-page');
    // the page's scrollbar takes no width: at the narrowest panel the chat column has none to give
    expect([...page.classList]).toEqual(expect.arrayContaining(['flex', 'flex-col', 'min-h-0', 'overflow-x-hidden', 'overflow-y-auto', '[scrollbar-width:none]']));
    // a change of layout leaves the scroll where the user put it, so what it moves is seen to move
    expect([...page.classList]).toContain('[overflow-anchor:none]');
    expect(byTestId('chat-dock').classList).toContain('shrink-0');
  });

  // A dock that outgrows the page would otherwise squeeze the transcript to nothing, leaving the row a prompt is about
  // (a subagent's card, the call an Open diff reveals) out of reach. The floor follows the card in the page, so an answered
  // card's leave keeps it, and what docks no card (a modal dialog, the grant strip) never sets it.
  it('keeps a quarter of the page for the transcript by the prompt card in the dock beside it, and by nothing else', async () => {
    useThemePromptStore().setScreenshotGrant(true);
    useExtensionUiStore().setRequest({ requestId: 'x1', kind: 'confirm', title: 'Go on?' } as never);
    await chatPage(true);
    await vi.waitFor(() => expect(byTestId('theme-screenshot-grant')).not.toBeNull());
    const frame = byTestId('transcript-frame');
    expect([...frame.classList]).toEqual(expect.arrayContaining(['min-h-0', 'has-[+div_[data-dock-prompt]]:min-h-[25dvh]']));
    expect(frame.nextElementSibling).toBe(byTestId('chat-dock'));
    expect(byTestId('chat-dock').querySelector('[data-dock-prompt]')).toBeNull();

    GATED_CARDS[0]!.raise();
    await flushPromises();
    expect(byTestId('chat-dock').querySelector('[data-dock-prompt]')).toBe(byTestId('permission-card'));
  });

  // The reveal measures a card mid-entrance, shifted down by d-up's slide (motion.css, 10px): a top-aligned card would end
  // that far cut off once it settles.
  it('keeps a revealed card clear of the page edge by more than its entrance slide', async () => {
    await chatPage(true);
    expect(byTestId('chat-dock').querySelector(':scope > .chat-column')!.classList).toContain('**:data-trusted-ready:scroll-my-[0.75rem]');
  });

  // At scroll 0 a page the dock outgrows cuts off a card shown low in it, which holds it until the user finds the scroll.
  it('brings each newly shown card whole into view, scrolling only the page', async () => {
    const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    raiseAll();
    useThemePromptStore().setScreenshotGrant(true);
    await chatPage(true);
    await vi.waitFor(() => expect(byTestId('theme-screenshot-grant')).not.toBeNull());
    const revealed = (item: HTMLElement): void => {
      const calls = reveal.mock.contexts.flatMap((element, index) => (element === item ? [reveal.mock.calls[index]![0]] : []));
      expect(calls, item.dataset.testid).toEqual([{ block: 'nearest', container: 'nearest' }]);
    };
    await eachCard(revealed);
    revealed(byTestId('theme-screenshot-grant'));
  });

  /**
   * The chat page with the permission card docked, scrolling as the browser does: `place` gives an item its offset in the page
   * and its height, and a reveal scrolls the 600px page to bring it whole into view.
   */
  async function scrollingPage(raise: () => void = GATED_CARDS[0]!.raise): Promise<{ resizes: FakeResize; page: HTMLElement; place: (item: HTMLElement, top: number, height: number) => void; whole: (item: HTMLElement) => boolean }> {
    const resizes = installResizeObserver();
    await chatPage(true);
    const page = byTestId('chat-page');
    page.style.overflowY = 'auto';
    Object.defineProperty(page, 'clientHeight', { configurable: true, value: 600 });
    const layout = new Map<Element, { top: number; height: number }>();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const box = layout.get(this);
      return DOMRect.fromRect({ x: 0, y: box ? box.top - page.scrollTop : 0, width: 100, height: box?.height ?? 0 });
    });
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) {
      const box = layout.get(this);
      if (box && box.top + box.height > page.scrollTop + 600) page.scrollTop = box.top + box.height - 600;
      else if (box && box.top < page.scrollTop) page.scrollTop = box.top;
    });
    raise();
    await flushPromises();
    return {
      resizes, page,
      place: (item, top, height) => {
        layout.set(item, { top, height });
        Object.defineProperty(item, 'offsetTop', { configurable: true, get: () => layout.get(item)!.top });
      },
      whole: (item) => layout.get(item)!.top >= page.scrollTop && layout.get(item)!.top + layout.get(item)!.height <= page.scrollTop + 600,
    };
  }

  // A card's own step (Change… opening its note, a question moving to its review) grows it past the fold it sat on; the page's
  // rows and the dock's own boxes are what else can move it.
  it('watches the card and every box that holds it, up to the page that scrolls, and brings a card that grows whole into view', async () => {
    const { resizes, page, place, whole } = await scrollingPage();
    const card = byTestId('permission-card');
    const boxes = [card, card.parentElement!, byTestId('chat-prompts'), byTestId('chat-dock'), byTestId('chat-page-content'), page];
    for (const box of boxes) expect(resizes.optionsOf(box), box.dataset.testid).toEqual([{ box: 'border-box' }]);
    expect(resizes.observed()).not.toContain(page.parentElement);

    place(card, 380, 200);
    resizes.resize(card);
    place(card, 380, 300);
    resizes.resize(card, byTestId('chat-dock'), byTestId('chat-page-content'));
    expect(whole(card)).toBe(true);
    expect(page.scrollTop).toBe(80);
  });

  // The strip under a prompt is gated too: what the prompt's reveal, or a row mounting above both, brings under a still
  // pointer is held like the prompt.
  it('holds the prompt card and the screenshot grant strip again, both mounted, when a row above the transcript moves them', async () => {
    const { resizes, page, place, whole } = await scrollingPage(() => {
      GATED_CARDS[0]!.raise();
      useThemePromptStore().setScreenshotGrant(true);
    });
    await vi.waitFor(() => expect(byTestId('theme-screenshot-grant')).not.toBeNull());
    const [card, strip, content] = [byTestId('permission-card'), byTestId('theme-screenshot-grant'), byTestId('chat-page-content')];
    place(card, 300, 200);
    place(strip, 508, 50);
    resizes.resize(content, card, strip);
    const held: string[] = [];
    for (const item of [card, strip]) {
      const set = item.setAttribute.bind(item);
      vi.spyOn(item, 'setAttribute').mockImplementation((name, value) => {
        if (name === 'data-trusted-ready' && value === 'false') held.push(item.dataset.testid!);
        set(name, value);
      });
    }

    useDesignStore().setState(DESIGN, null);
    await flushPromises();
    expect(byTestId('design-header').parentElement).toBe(content);
    place(card, 370, 200);
    place(strip, 578, 50);
    resizes.resize(content);
    expect([whole(card), whole(strip)]).toEqual([true, true]);
    expect(page.scrollTop).toBe(28);
    expect(new Set(held)).toEqual(new Set(['permission-card', 'theme-screenshot-grant']));
  });

  // The page's own box keeps the window's height however tall its content grows, so the dock can move within the page only
  // as a box of the content sees it: it sits on the bottom of the content box, under the one row that takes the room left.
  it('stacks the page\'s rows in one box that grows with them, the transcript frame its one flexible row and the dock its last', async () => {
    useDesignStore().setState(DESIGN, null);
    GATED_CARDS[0]!.raise();
    await chatPage(true);
    await vi.waitFor(() => expect(byTestId('permission-card')).not.toBeNull());
    const content = byTestId('chat-page-content');
    const page = content.parentElement!;
    expect(page.dataset.wallpaperPanel).toBe('chat');
    // the overlays beside it, closed here, are fixed to the window
    expect([...page.children].filter((child) => child.localName !== 'transition-stub')).toEqual([content]);
    expect([...content.classList]).toEqual(expect.arrayContaining(['flex', 'flex-col', 'grow', 'shrink-0']));
    const rows = [...content.children] as HTMLElement[];
    // the connection banner's root is display: contents, so its strips are rows of the content box
    expect(rows.map((row) => row.dataset.testid ?? row.className)).toEqual(['chat-header', 'design-header', 'contents', 'transcript-frame', 'chat-dock']);
    // a percentage basis would size the frame by the whole transcript while the content box measures its content
    expect([...byTestId('transcript-frame').classList]).toEqual(expect.arrayContaining(['grow', 'basis-0']));
    for (const row of rows.filter((row) => row.dataset.testid !== 'transcript-frame')) {
      expect([...row.classList].filter((name) => /^(grow|flex-1|flex-auto)$/.test(name)), row.dataset.testid).toEqual([]);
    }
  });

  // An observer the replaced card left running would hold its element and call back into a card no longer shown.
  it('stops observing a card once the next request replaces it', async () => {
    const { resizes } = await scrollingPage();
    const card = byTestId('permission-card');
    usePermissionStore().addPermission('e2', { owner: { kind: 'main' }, toolName: 'Bash', toolInput: { command: 'ls' }, command: 'ls' });
    expect(resizes.observed()).toContain(card);

    usePermissionStore().removePermission('e1');
    await flushPromises();
    const next = byTestId('permission-card');
    expect(next).not.toBe(card);
    expect(resizes.observed()).not.toContain(card);
    expect(resizes.observed()).toContain(next);
  });
});

/** Every .vue file under `directory`, as paths relative to the webview's components. */
function vueFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'ui' ? [] : vueFiles(path);
    return entry.name.endsWith('.vue') ? [relative(join(WEBVIEW, 'components'), path).replaceAll('\\', '/')] : [];
  });
}

// Why a dialog of the chat page that asks something is not trusted UI: nothing but the user's own press, a moment before
// and in this page, raises it, so no agent, extension, host or theme decides when it appears or what it asks.
const OWN_ACTION = 'confirms an action the user started in this page';
const NO_DECISION = 'shows or edits and decides nothing';

// Every surface of the chat page that takes a decision is trusted UI: it carries data-trusted and its answers pass the
// visibility gate. A file that docks a prompt or opens a dialog is listed here, as trusted or with the reason it is not.
const SURFACES: Readonly<Record<string, 'trusted' | { readonly exempt: string }>> = {
  'PermissionPrompt.vue': 'trusted',
  'PermissionDestinationPicker.vue': 'trusted',
  'QuestionPrompt.vue': 'trusted',
  'FormPrompt.vue': 'trusted',
  'SkillApprovalPrompt.vue': 'trusted',
  'ElicitationPrompt.vue': 'trusted',
  'SignInPrompt.vue': 'trusted',
  'design/DesignVersionPrompt.vue': 'trusted',
  'design/DesignApprovalPrompt.vue': 'trusted',
  'theme/ThemeChangePrompt.vue': 'trusted',
  'theme/ThemeScreenshotPrompt.vue': 'trusted',
  'theme/ThemeInstallCard.vue': 'trusted',
  'theme/ThemeScreenshotGrantStrip.vue': 'trusted',
  'PlanApprovalOverlay.vue': 'trusted',
  // an extension's own question (select, confirm, input, editor): its answer leaves the page, so it is gated like core's
  'ExtensionUiDialog.vue': 'trusted',
  'ConfirmDialogLayout.vue': { exempt: 'the layout of a confirmation, which the dialog that uses it answers for' },
  'CompactionRewindConfirm.vue': { exempt: OWN_ACTION },
  'DeleteSessionModal.vue': { exempt: OWN_ACTION },
  'artifacts/ArtifactGalleryPanel.vue': { exempt: OWN_ACTION },
  'RewindConfirmModal.vue': { exempt: OWN_ACTION },
  'StopTeamConfirm.vue': { exempt: OWN_ACTION },
  'MemoryPanel.vue': { exempt: OWN_ACTION },
  'JarvisSettings.vue': { exempt: OWN_ACTION },
  'settings/forge/ForgeHostingGroup.vue': { exempt: OWN_ACTION },
  'settings/forge/ForgeServerForm.vue': { exempt: OWN_ACTION },
  'settings/models/BuiltinRoute.vue': { exempt: OWN_ACTION },
  'settings/models/EndpointPage.vue': { exempt: OWN_ACTION },
  'settings/models/LlamaHuggingFace.vue': { exempt: OWN_ACTION },
  'settings/models/LlamaRouterPage.vue': { exempt: OWN_ACTION },
  'settings/sections/VoiceSection.vue': { exempt: OWN_ACTION },
  'settings/SettingsLeaveDialog.vue': { exempt: 'asks about the user\'s own unsaved edits as Settings leaves their page; it only saves or drops them' },
  'CompassHelpDialog.vue': { exempt: NO_DECISION },
  'ImageLightboxLayer.vue': { exempt: NO_DECISION },
};
const ASKS = /data-dock-prompt|<AlertDialog\b|<Dialog(Root)?\b|ConfirmDialogLayout|useTrustedVisibility\(|useDockCardVisibility\(/;
const GATE = /use(TrustedVisibility|DockCardVisibility)\(/;
// The events that reach listeners outside a held card: a decision bound to one would pass the hold.
const UNHELD = /@(pointer(down|up|cancel)|mouse(down|up)|touch(start|end|cancel)|contextmenu)\b/;

describe('the decision surfaces of the chat page', () => {
  const components = join(WEBVIEW, 'components');
  const sources = new Map(vueFiles(components).map((file) => [file, readFileSync(join(components, file), 'utf8')]));

  it('lists every file that docks a prompt or opens a dialog, as trusted or with the reason it is not', () => {
    const asking = [...sources].filter(([, source]) => ASKS.test(source)).map(([file]) => file);
    expect(asking.filter((file) => !(file in SURFACES))).toEqual([]);
    expect(Object.keys(SURFACES).filter((file) => !sources.has(file))).toEqual([]);
    for (const verdict of Object.values(SURFACES)) {
      if (verdict !== 'trusted') expect(verdict.exempt.length).toBeGreaterThan(10);
    }
  });

  const trusted = Object.entries(SURFACES).filter(([, verdict]) => verdict === 'trusted').map(([file]) => file);

  it.each(trusted)('%s takes the trusted palette and passes its answers through the visibility gate', (file) => {
    const source = sources.get(file)!;
    expect(source).toContain('data-trusted');
    expect(source).toMatch(GATE);
  });

  it.each(trusted)('%s binds no decision to an event the hold lets through', (file) => {
    expect(sources.get(file)!.match(UNHELD)).toBeNull();
  });

  it('holds exactly the events a card may decide on, so the list above names every other way to press', () => {
    expect([...HELD_EVENTS]).toEqual(['click', 'dblclick', 'auxclick', 'submit', 'keydown', 'keyup']);
  });

  it.each([...sources].filter(([, source]) => source.includes('useDockPromptDigits(')).map(([file]) => file))('%s asks its own gate before a digit answers', (file) => {
    const source = sources.get(file)!;
    expect(source).toMatch(/const \{[^}]*\brefuse\b[^}]*\} = use(TrustedVisibility|DockCardVisibility)\(/);
    expect(source).toMatch(/useDockPromptDigits\([\s\S]*?\n\}, refuse\);/);
  });

  it('draws each card as a new element each time its request is shown, so it starts held', () => {
    // one component per request, which draws its card only while the dock shows it
    expect(sources.get('DockPrompts.vue')).toMatch(/v-for="prompt in queue\.prompts"\s+:key="prompt\.key"/);
    const shown: Readonly<Record<string, string>> = {
      ...Object.fromEntries(DOCK_ITEM_SOURCES.filter((file) => /Prompt\.vue$/.test(file)).map((file) => [file.replace('components/', ''), 'v-if="visible'])),
      'theme/ThemeInstallPrompt.vue': ':hidden="!visible"',
      'theme/ThemeInstallCard.vue': 'v-if="!hidden"',
      // these keep their element's place in one component, so its key is the request
      'PlanApprovalOverlay.vue': ':key="requestId"',
      'ExtensionUiDialog.vue': ':key="shown.requestId"',
    };
    for (const [file, rule] of Object.entries(shown)) expect(sources.get(file), file).toContain(rule);
    const app = readFileSync(join(WEBVIEW, 'App.vue'), 'utf8');
    expect(app).toContain(':request-id="`${pendingPlanApproval.toolUseId}:${pendingPlanApproval.planVersion ?? 0}`"');
  });
});

describe('the attention animation', () => {
  // A scale on the card, up or down, holds its visibility check: a downscale is distortion, an upscale leaves the ratio under 1.
  it('plays on a ring inside the card and never animates the card itself, so the card it plays on stays answerable', () => {
    const motion = readFileSync(join(WEBVIEW, 'styles', 'motion.css'), 'utf8');
    expect(motion.match(/\.d-attention\{[^}]*\}/)?.[0]).toBe('.d-attention{position:relative}');
    expect(motion).not.toContain('@keyframes d-attention{');
    const ring = motion.match(/\.d-attention::after\{[^}]*\}/)?.[0] ?? '';
    expect(ring).toContain('inset:0');
    expect(ring).toContain('animation:d-attention-ring');
    expect(motion.match(/@keyframes d-attention-ring\{.*\}\}/)?.[0]).not.toMatch(/transform|filter/);
  });
});
