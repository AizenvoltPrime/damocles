// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { shallowRef } from 'vue';
import App from '@/App.vue';
import { i18n } from '@/i18n';
import type { ChatHost } from '@/composables/useChatHost';
import { SHOWN_HOLD_MS } from '@/composables/trusted-hold';
import { useConnectionStore } from '@/stores/useConnectionStore';
import { CLASH, installPreview } from '@/components/theme/__tests__/install-preview';
import type { ChatConnection } from '@shared/host-connection';
import { BUILTIN_THEME } from '@shared/themes/builtin';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';

// The dock shows one prompt at a time, over every kind, in the order core raised them. The prompts arrive as core posts them.

const holds = vi.hoisted(() => ({ real: false }));
vi.mock('@/composables/trusted-hold', async () => {
  const actual = await vi.importActual<typeof import('@/composables/trusted-hold')>('@/composables/trusted-hold');
  return {
    ...actual,
    afterShownHold: (done: () => void): (() => void) => {
      if (holds.real) return actual.afterShownHold(done);
      done();
      return () => undefined;
    },
  };
});

// the sign-in card names its host, which main's panel init gives a remote chat
const chatHost = shallowRef<ChatHost | undefined>({ name: 'prod-1', computer: 'ALEXIOS-PC' });
vi.mock('@/composables/useChatHost', async (original) => ({ ...(await original<typeof import('@/composables/useChatHost')>()), useChatHost: () => chatHost }));

if (!('fonts' in document)) {
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true });
}

// loaded lazily by the page; compiling them on first use would land inside a test's waits
beforeAll(async () => {
  await Promise.all([
    import('@/components/QuestionPrompt.vue'),
    import('@/components/FormPrompt.vue'),
    import('@/components/SkillApprovalPrompt.vue'),
    import('@/components/theme/ThemeChangePrompt.vue'),
    import('@/components/theme/ThemeScreenshotPrompt.vue'),
    import('@/components/theme/ThemeInstallPrompt.vue'),
  ]);
});

const MAIN = { kind: 'main' } as const;
const RAISE = {
  permission: (id: string): ExtensionToWebviewMessage => ({ type: 'requestPermission', toolUseId: id, toolName: 'Bash', toolInput: { command: id }, command: id, owner: MAIN }),
  question: (id: string): ExtensionToWebviewMessage => ({
    type: 'requestQuestion', toolUseId: id,
    questions: [{ question: `Which ${id}?`, header: 'Pick', multiSelect: true, options: [{ label: 'One', description: '' }, { label: 'Two', description: '' }] }],
    owner: MAIN,
  }),
  form: (id: string): ExtensionToWebviewMessage => ({ type: 'requestForm', toolUseId: id, form: { fields: [{ id: 'name', label: `Name ${id}`, type: 'text', selector: '#name' }] }, owner: MAIN }),
  skill: (id: string): ExtensionToWebviewMessage => ({ type: 'requestSkillApproval', toolUseId: id, skillName: id, owner: MAIN }),
  elicitation: (id: string): ExtensionToWebviewMessage => ({ type: 'requestElicitation', elicitationId: id, serverName: id, message: 'Token?', mode: 'form', requestedSchema: { properties: { token: { type: 'string' } } } }),
  signIn: (id: string): ExtensionToWebviewMessage => ({ type: 'signInRequest', requestId: id, provider: 'anthropic' }),
  designVersion: (id: string): ExtensionToWebviewMessage => ({ type: 'requestDesignVersionDecision', promptId: id, designId: id, fromVersion: 1, toVersion: 2, changes: [], owner: MAIN }),
  designApproval: (id: string): ExtensionToWebviewMessage => ({
    type: 'requestDesignApproval', promptId: id, designId: id, summary: id, previousVersion: null, changes: [], warnings: [], decisions: [], screens: [], hasParent: true, owner: MAIN,
  }),
  themeChange: (id: string): ExtensionToWebviewMessage => ({
    type: 'requestThemeChange', promptId: id, toolUseId: `call-${id}`, action: 'theme', theme: BUILTIN_THEME, themeName: id, looks: ['dark'], isNew: true,
    changes: [], contrast: [], state: 'waiting', planMode: false, canShowInWindow: true, showInWindow: false, owner: MAIN,
  }),
  themeScreenshot: (id: string): ExtensionToWebviewMessage => ({ type: 'requestThemeScreenshot', promptId: id, toolUseId: `call-${id}`, url: 'app://damocles/theme-shot/3f2a9c', width: 1280, height: 800, owner: MAIN }),
  themeInstall: (id: string): ExtensionToWebviewMessage => ({ type: 'requestThemeInstall', promptId: id, toolUseId: `call-${id}`, preview: installPreview({ clash: CLASH }), owner: MAIN }),
} as const;
type Kind = keyof typeof RAISE;
const CARDS: Readonly<Record<Kind, string>> = {
  permission: 'permission-card', question: 'question-card', form: 'form-card', skill: 'skill-card', elicitation: 'elicitation-card', signIn: 'sign-in-card',
  designVersion: 'design-version-card', designApproval: 'design-approval-card', themeChange: 'theme-change-card', themeScreenshot: 'theme-screenshot-card', themeInstall: 'theme-install-card',
};
const KINDS = Object.keys(RAISE) as Kind[];

const mounted: VueWrapper[] = [];
let posted: Array<Record<string, unknown>> = [];
// the page listens to its host for as long as it lives, so an earlier test's page would hear this one's messages
const listening: EventListener[] = [];

beforeEach(() => {
  setActivePinia(createPinia());
  const listen = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'message') listening.push(listener as EventListener);
    listen(type, listener, options);
  });
  holds.real = false;
  posted = [];
  vi.spyOn(acquireVsCodeApi!(), 'postMessage').mockImplementation((message) => void posted.push(message as Record<string, unknown>));
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  for (const listener of listening.splice(0)) window.removeEventListener('message', listener);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The chat page, with Vue's own transitions rather than the stubs the test utils put in their place. */
async function chatPage(): Promise<void> {
  mounted.push(mount(App, { global: { plugins: [i18n], stubs: { transition: false } }, attachTo: document.body }));
  await flushPromises();
}

const post = (message: ExtensionToWebviewMessage): void => void window.dispatchEvent(new MessageEvent('message', { data: message }));
async function raise(...prompts: ReadonlyArray<readonly [Kind, string]>): Promise<void> {
  for (const [kind, id] of prompts) post(RAISE[kind](id));
  await flushPromises();
}

const all = (selector: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(selector)];
const docked = (): string[] => all('[data-dock-prompt]').map((card) => card.dataset.testid ?? '');
const card = (): HTMLElement => all('[data-dock-prompt]')[0]!;
const find = (selector: string): HTMLElement => {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`nothing matches ${selector}`);
  return element;
};
const bar = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="group"][aria-label="Waiting prompts"]');
const barButton = (name: 'Previous prompt' | 'Next prompt'): HTMLButtonElement => bar()!.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const position = (): string | undefined => bar()?.textContent?.trim();
async function press(name: 'Previous prompt' | 'Next prompt'): Promise<void> {
  barButton(name).focus();
  barButton(name).click();
  await flushPromises();
}
const key = (name: string, target: EventTarget = document.body): void => void target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
async function type(selector: string, value: string): Promise<void> {
  const field = find(selector) as HTMLInputElement | HTMLTextAreaElement;
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await flushPromises();
}
const buttonIn = (root: HTMLElement, text: string): HTMLButtonElement => [...root.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)!;

describe('the queue of the dock\'s prompts', () => {
  it('shows the prompt that arrived first, and keeps it as every other kind arrives', async () => {
    await chatPage();
    await raise(['elicitation', 'first']);
    expect(docked()).toEqual(['elicitation-card']);

    for (const kind of KINDS) await raise([kind, `more-${kind}`]);

    expect(docked()).toEqual(['elicitation-card']);
    expect(card().textContent).toContain('first');
    expect(position()).toBe(`1 of ${KINDS.length + 1}`);
  });

  it('walks the prompts of every kind in the order they arrived, and wraps around at both ends', async () => {
    await chatPage();
    const order: Kind[] = [...KINDS].reverse();
    await raise(...order.map((kind) => [kind, kind] as const));

    const walked: string[] = [];
    for (let step = 0; step < order.length; step++) {
      walked.push(docked().join());
      expect(position()).toBe(`${step + 1} of ${order.length}`);
      await press('Next prompt');
    }
    expect(walked).toEqual(order.map((kind) => CARDS[kind]));
    expect(position()).toBe(`1 of ${order.length}`);

    await press('Previous prompt');
    expect(docked()).toEqual([CARDS[order.at(-1)!]]);
    expect(position()).toBe(`${order.length} of ${order.length}`);
  });

  it('shows the one that takes an answered prompt\'s place, else the last', async () => {
    await chatPage();
    await raise(['permission', 'a'], ['skill', 'b'], ['permission', 'c'], ['elicitation', 'd']);
    await press('Next prompt');
    expect(docked()).toEqual(['skill-card']);

    key('3');
    await flushPromises();
    expect(posted).toContainEqual(expect.objectContaining({ type: 'approveSkill', toolUseId: 'b', approved: false }));
    expect(card().textContent).toContain('c');
    expect(position()).toBe('2 of 3');

    await press('Next prompt');
    expect(docked()).toEqual(['elicitation-card']);
    buttonIn(card(), 'Decline').click();
    await flushPromises();
    expect(card().textContent).toContain('c');
    expect(position()).toBe('2 of 2');

    find('[data-testid="permission-option-yes"]').click();
    await flushPromises();
    expect(card().textContent).toContain('a');
    expect(bar()).toBeNull();
  });

  it('keeps the shown prompt when another is withdrawn, and moves on when the shown one is', async () => {
    await chatPage();
    await raise(['permission', 'a'], ['permission', 'b'], ['permission', 'c']);
    await press('Next prompt');
    const shown = card();

    post({ type: 'permissionAutoResolved', toolUseId: 'a' });
    await flushPromises();
    expect(card()).toBe(shown);
    expect(position()).toBe('1 of 2');

    post({ type: 'permissionAutoResolved', toolUseId: 'b' });
    await flushPromises();
    expect(card().textContent).toContain('c');
    expect(card()).not.toBe(shown);
  });

  // An aborted agent's prompt and one answered in another view get no message of their own, only a state that lists them no more.
  it.each(KINDS)('drops a %s prompt core no longer lists, and shows the one it hid', async (kind) => {
    await chatPage();
    await raise([kind, 'closed'], ['permission', 'live']);
    expect(docked()).toEqual([CARDS[kind]]);
    expect(position()).toBe('1 of 2');

    post({ type: 'sessionStateChanged', state: 'requires_action', sessionId: 's', pendingPrompts: [{ id: 'live', owner: MAIN }] });
    await flushPromises();
    expect(docked()).toEqual(['permission-card']);
    expect(card().textContent).toContain('live');
    expect(bar()).toBeNull();
  });

  it('keeps a prompt whose id core listed before it posted the request', async () => {
    await chatPage();
    for (const id of ['first', 'second']) {
      const open = id === 'first' ? ['first'] : ['first', 'second'];
      post({ type: 'sessionStateChanged', state: 'requires_action', sessionId: 's', pendingPrompts: open.map((each) => ({ id: each, owner: MAIN })) });
      await raise(['form', id]);
    }
    expect(position()).toBe('1 of 2');
  });

  it('keeps every skill approval open at once, so a second one never drops the first', async () => {
    await chatPage();
    await raise(['skill', 'first'], ['skill', 'second']);
    expect(position()).toBe('1 of 2');
    key('1');
    await flushPromises();
    key('1');
    await flushPromises();
    expect(posted.filter((message) => message['type'] === 'approveSkill').map((message) => message['toolUseId'])).toEqual(['first', 'second']);
  });

  it('leaves a sign-in out while its card has no host to name, so the dock is never empty with a prompt waiting', async () => {
    const host = chatHost.value;
    chatHost.value = undefined;
    try {
      await chatPage();
      await raise(['signIn', 'a'], ['permission', 'b']);
      expect(docked()).toEqual(['permission-card']);
      expect(bar()).toBeNull();
    } finally {
      chatHost.value = host;
    }
  });
});

describe('the bar over the prompts', () => {
  it('shows only while two or more prompts wait, directly above the card, as trusted UI', async () => {
    await chatPage();
    await raise(['permission', 'a']);
    expect(bar()).toBeNull();
    await raise(['question', 'b']);

    expect(position()).toBe('1 of 2');
    expect(bar()!.closest('[data-trusted]')).not.toBeNull();
    expect(bar()!.closest('[data-theme-scope]')).toBeNull();
    const trusted = bar()!.closest<HTMLElement>('[data-trusted]')!;
    expect(trusted.nextElementSibling?.contains(card())).toBe(true);
    expect(card().textContent).not.toContain('of 2');
  });

  it('announces the position politely from a region that is there before it speaks, and says nothing for one prompt', async () => {
    await chatPage();
    const region = (): HTMLElement => find('[data-testid="prompt-queue-status"]');
    const before = region();
    expect(before.getAttribute('role')).toBe('status');
    expect(before.textContent).toBe('');
    await raise(['permission', 'a']);
    expect(region().textContent).toBe('');

    await raise(['permission', 'b']);
    expect(region()).toBe(before);
    expect(region().textContent).toBe('Prompt 1 of 2');
    await press('Next prompt');
    expect(region().textContent).toBe('Prompt 2 of 2');
    await raise(['form', 'c']);
    expect(region().textContent).toBe('Prompt 2 of 3');
  });

  it.each(KINDS)('keeps focus on the pressed button when it brings up the %s card', async (kind) => {
    await chatPage();
    await raise(['permission', 'a'], [kind, 'b']);
    await press('Next prompt');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(docked()).toEqual([CARDS[kind]]);
    expect(document.activeElement).toBe(barButton('Next prompt'));
  });

  it('hands focus to the composer when it goes while one of its buttons holds it', async () => {
    await chatPage();
    await raise(['permission', 'a'], ['permission', 'b']);
    barButton('Next prompt').focus();
    post({ type: 'permissionAutoResolved', toolUseId: 'b' });
    await flushPromises();
    expect(bar()).toBeNull();
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
  });
});

describe('what the user typed or chose in a prompt', () => {
  const text = (selector: string) => ({
    fill: (value: string) => type(selector, value),
    read: () => (find(selector) as HTMLInputElement).value,
  });
  // How each kind that takes input is filled in, and what it then shows.
  const INPUTS: ReadonlyArray<{ readonly kind: Kind; readonly open?: () => void; readonly fill: (value: string) => Promise<void>; readonly read: () => string }> = [
    { kind: 'permission', ...text('[data-testid="permission-feedback"]') },
    { kind: 'form', ...text('#form-field-name') },
    { kind: 'elicitation', ...text('#elicitation-token') },
    { kind: 'question', open: () => [...card().querySelectorAll<HTMLElement>('[role="option"]')].at(-2)!.click(), ...text('[data-testid="question-card"] textarea') },
    { kind: 'skill', open: () => [...card().querySelectorAll<HTMLElement>('[role="option"]')].at(-1)!.click(), ...text('[data-testid="skill-card"] textarea') },
    { kind: 'designApproval', open: () => find('[data-testid="design-approval-option-changes"]').click(), ...text('[data-testid="design-approval-note"]') },
    { kind: 'themeChange', open: () => find('[data-testid="theme-change-option-change"]').click(), ...text('[data-testid="theme-change-note"]') },
  ];

  it.each(INPUTS)('survives moving to another $kind prompt and back, each keeping its own', async ({ kind, open, fill, read }) => {
    await chatPage();
    await raise([kind, 'a'], [kind, 'b']);
    open?.();
    await flushPromises();
    await fill('mine');
    await press('Next prompt');
    open?.();
    await flushPromises();
    expect(read()).toBe('');
    await fill('yours');

    await press('Previous prompt');
    expect(read()).toBe('mine');
    await press('Next prompt');
    expect(read()).toBe('yours');
  });

  it('survives for a question\'s chosen options and its tab', async () => {
    await chatPage();
    await raise(['question', 'a'], ['question', 'b']);
    key('2');
    await flushPromises();
    all('[data-question-tab]')[1]!.click();
    await flushPromises();
    expect(card().textContent).toContain('Two');

    await press('Next prompt');
    expect(card().querySelector('[data-question-tab][aria-current="step"]')?.textContent?.trim()).toBe('Pick');
    await press('Previous prompt');
    expect(card().textContent).toContain('Review your answers');
    // the last of the two: the review's tab is named Submit too
    [...card().querySelectorAll('button')].filter((button) => button.textContent?.trim() === 'Submit').at(-1)!.click();
    await flushPromises();
    expect(posted).toContainEqual({ type: 'answerQuestion', toolUseId: 'a', answers: { 'Which a?': 'Two' } });
  });

  it('survives for a theme install\'s choice on a name clash and its window arrangement', async () => {
    await chatPage();
    await raise(['themeInstall', 'a'], ['permission', 'b']);
    find('#theme-install-replace').click();
    await flushPromises();
    const install = find('[data-testid="theme-install-go"]').textContent;

    await press('Next prompt');
    await press('Previous prompt');
    expect(find('[data-testid="theme-install-go"]').textContent).toBe(install);
    find('[data-testid="theme-install-go"]').click();
    expect(posted).toContainEqual(expect.objectContaining({ type: 'resolveThemeInstall', promptId: 'a', onClash: 'replace' }));
  });

  it('is dropped once the prompt is answered', async () => {
    await chatPage();
    await raise(['elicitation', 'a'], ['permission', 'b']);
    await type('#elicitation-token', 'secret');
    buttonIn(card(), 'Decline').click();
    await flushPromises();
    await raise(['elicitation', 'a']);
    await press('Next prompt');
    expect((find('#elicitation-token') as HTMLInputElement).value).toBe('');
  });
});

describe('a prompt that is not shown', () => {
  const answers = (): string[] => posted.filter((message) => /^(approve|answer|resolve|continue)/.test(String(message['type']))).map((message) => String(message['toolUseId'] ?? message['promptId'] ?? message['elicitationId'] ?? message['requestId']));

  it('is a new element held for its whole hold each time it is shown', async () => {
    holds.real = true;
    await chatPage();
    vi.useFakeTimers();
    post(RAISE.permission('a'));
    post(RAISE.permission('b'));
    await vi.advanceTimersByTimeAsync(SHOWN_HOLD_MS);
    const first = card();
    expect(first.dataset.trustedReady).toBe('true');

    barButton('Next prompt').click();
    await vi.advanceTimersByTimeAsync(SHOWN_HOLD_MS);
    expect(card().dataset.trustedReady).toBe('true');
    barButton('Previous prompt').click();
    await vi.advanceTimersByTimeAsync(SHOWN_HOLD_MS - 1);
    const again = card();
    expect(again).not.toBe(first);
    expect(again.textContent).toContain('a');
    expect(again.dataset.trustedReady).toBe('false');
    key('1');
    find('[data-testid="permission-option-yes"]').click();
    expect(answers()).toEqual([]);
    await vi.advanceTimersByTimeAsync(SHOWN_HOLD_MS);
    expect(again.dataset.trustedReady).toBe('true');
    key('1');
    expect(answers()).toEqual(['a']);
  });

  it('takes no digit: a digit answers the shown prompt alone', async () => {
    await chatPage();
    await raise(['permission', 'a'], ['designVersion', 'b'], ['themeScreenshot', 'c']);
    await press('Next prompt');
    key('1');
    await flushPromises();
    expect(answers()).toEqual(['b']);
  });

  // the queue moves at once and the page a flush later, so a press in the same tick is still on the card that is going
  it.each([
    ['permission', () => find('[data-testid="permission-option-yes"]')],
    ['skill', () => find('[data-testid="skill-card"] [role="option"]')],
    ['elicitation', () => buttonIn(card(), 'Accept')],
    ['signIn', () => find('[data-testid="sign-in-continue"]')],
    ['form', () => buttonIn(card(), 'Cancel')],
    ['designVersion', () => find('[data-testid="design-version-replan"]')],
    ['designApproval', () => find('[data-testid="design-approval-option-stop"]')],
    ['themeChange', () => find('[data-testid="theme-change-option-discard"]')],
    ['themeScreenshot', () => find('[data-testid="theme-screenshot-option-deny"]')],
    ['themeInstall', () => find('[data-testid="theme-install-cancel"]')],
  ] as ReadonlyArray<readonly [Kind, () => HTMLElement]>)('takes no late press on a %s card: in the tick it goes, or on the element it left', async (kind, control) => {
    await chatPage();
    await raise([kind, 'a'], ['permission', 'b']);
    const late = control();
    barButton('Next prompt').click();
    late.click();
    await flushPromises();
    late.click();
    key('1', late);
    await flushPromises();
    expect(answers()).toEqual([]);

    await press('Previous prompt');
    control().click();
    await flushPromises();
    expect(answers()).toEqual(['a']);
  });

  it('answers a question once by two presses in one tick, and the next prompt not at all', async () => {
    await chatPage();
    await raise(['question', 'a'], ['question', 'b']);
    all('[data-question-tab]')[1]!.click();
    await flushPromises();
    const cancel = buttonIn(card(), 'Cancel');
    cancel.click();
    cancel.click();
    await flushPromises();
    expect(answers()).toEqual(['a']);
  });
});

describe('the dock as its prompts change', () => {
  /** The most dock cards the page ever held at once from now on, sampled at every DOM change. */
  function mostCards(): () => number {
    let most = docked().length;
    const observer = new MutationObserver(() => {
      most = Math.max(most, docked().length);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      return most;
    };
  }
  const slow = (): void => {
    const style = document.createElement('style');
    style.textContent = '.t-up-enter-active,.t-up-leave-active{animation:slide .16s}';
    document.head.append(style);
  };
  afterEach(() => document.head.querySelectorAll('style').forEach((style) => style.remove()));

  it('never holds two cards together while it switches', async () => {
    slow();
    await chatPage();
    await raise(['permission', 'a'], ['question', 'b'], ['form', 'c']);
    const most = mostCards();
    await press('Next prompt');
    await press('Previous prompt');
    key('1');
    await flushPromises();
    await press('Next prompt');
    expect(most()).toBe(1);
  });

  it('plays its entrance from no prompt and its leave back to none, and neither on a switch', async () => {
    slow();
    await chatPage();
    const playing = (name: string): number => all(`.t-up-${name}-active [data-dock-prompt], .t-up-${name}-active[data-dock-prompt]`).length;
    post(RAISE.permission('a'));
    await Promise.resolve();
    expect(playing('enter')).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(playing('enter')).toBe(0);

    post(RAISE.permission('b'));
    await flushPromises();
    barButton('Next prompt').click();
    await Promise.resolve();
    expect([playing('enter'), playing('leave')]).toEqual([0, 0]);
    find('[data-testid="permission-option-yes"]').click();
    await Promise.resolve();
    expect([playing('enter'), playing('leave')]).toEqual([0, 0]);

    find('[data-testid="permission-option-yes"]').click();
    await Promise.resolve();
    expect(playing('leave')).toBe(1);
  });

  it('drops a leaving card at once when the next prompt arrives during its leave', async () => {
    slow();
    await chatPage();
    await raise(['permission', 'a']);
    find('[data-testid="permission-option-yes"]').click();
    await Promise.resolve();
    const leaving = card();
    expect(leaving).toBeDefined();
    await raise(['form', 'b']);
    expect(docked()).toEqual(['form-card']);
    expect(leaving.isConnected).toBe(false);
  });
});

describe('the card of a control-file prompt', () => {
  it('tucks away as it leaves, and an ordinary card drops', async () => {
    await chatPage();
    const box = (): HTMLElement => find('[data-testid="chat-prompts"]');
    await raise(['permission', 'plain']);
    expect(box().classList).not.toContain('d-leave-tuck');
    find('[data-testid="permission-option-no"]').click();
    await flushPromises();

    post({ ...RAISE.permission('rules'), controlFile: { kind: 'permissionRules', path: '/h/.damocles/settings.json', reason: { message: 'r' } } } as ExtensionToWebviewMessage);
    await flushPromises();
    expect(box().classList).toContain('d-leave-tuck');
  });
});

describe('a notification\'s Review', () => {
  const review = async (kind: 'approval' | 'question'): Promise<void> => {
    post({ type: 'focusAttention', kind });
    await flushPromises();
  };

  it('shows the first prompt of the asked kind, brings its card whole into view, focuses it and rings it', async () => {
    await chatPage();
    await raise(['permission', 'a'], ['elicitation', 'b'], ['question', 'c']);
    find('textarea').focus();
    const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    await review('question');

    expect(docked()).toEqual(['elicitation-card']);
    expect(card().contains(document.activeElement)).toBe(true);
    expect(card().classList).toContain('d-attention');
    expect(reveal.mock.contexts).toContain(card());
    expect(reveal).toHaveBeenCalledWith({ block: 'nearest', container: 'nearest' });
  });

  it('stays on the shown prompt when it is of the asked kind, and reveals it again', async () => {
    await chatPage();
    await raise(['permission', 'a'], ['skill', 'b']);
    await press('Next prompt');
    const shown = card();
    const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    await review('approval');

    expect(card()).toBe(shown);
    expect(docked()).toEqual(['skill-card']);
    // the card whole first, so the option reka then scrolls to moves nothing
    expect(reveal.mock.contexts[0]).toBe(shown);
    expect(reveal.mock.contexts.filter((element) => element === shown)).toHaveLength(1);
    expect(shown.contains(document.activeElement)).toBe(true);
    expect(shown.classList).toContain('d-attention');
  });

  it('leaves the shown prompt alone when none of the asked kind waits', async () => {
    await chatPage();
    await raise(['permission', 'a']);
    const shown = card();
    await review('question');
    expect(card()).toBe(shown);
    expect(shown.classList).not.toContain('d-attention');
  });

  it('holds the card again when bringing it into view moved it', async () => {
    holds.real = true;
    await chatPage();
    vi.useFakeTimers();
    post(RAISE.permission('a'));
    await vi.advanceTimersByTimeAsync(SHOWN_HOLD_MS);
    const shown = card();
    expect(shown.dataset.trustedReady).toBe('true');
    let top = -80;
    vi.spyOn(shown, 'getBoundingClientRect').mockImplementation(() => DOMRect.fromRect({ x: 0, y: top, width: 100, height: 200 }));
    vi.spyOn(shown, 'scrollIntoView').mockImplementation(() => {
      top = 12;
    });
    post({ type: 'focusAttention', kind: 'approval' });
    await vi.advanceTimersByTimeAsync(0);
    expect(shown.dataset.trustedReady).toBe('false');
    await vi.advanceTimersByTimeAsync(SHOWN_HOLD_MS);
    expect(shown.dataset.trustedReady).toBe('true');
  });
});

describe('prompts whose host is away', () => {
  it('stay readable and can be walked through, and take no answer', async () => {
    let push: (next: ChatConnection) => void = () => undefined;
    // only what the connection store reads of main's bridge, gone again before the page looks for a desktop
    window.damoclesBridge = {
      getConnection: () => undefined,
      onConnection: (listener: (next: ChatConnection) => void) => {
        push = listener;
        return () => undefined;
      },
    } as unknown as NonNullable<typeof window.damoclesBridge>;
    useConnectionStore().attach();
    delete (window as { damoclesBridge?: unknown }).damoclesBridge;
    await chatPage();
    await raise(['permission', 'a'], ['permission', 'b']);
    push({ state: { phase: 'offline' }, queued: [] } as unknown as ChatConnection);
    await flushPromises();
    expect(card().closest('[inert]')).not.toBeNull();
    expect(bar()!.closest('[inert]')).toBeNull();

    await press('Next prompt');
    expect(card().textContent).toContain('b');
    expect(card().closest('[inert]')).not.toBeNull();
    expect(document.activeElement).toBe(barButton('Next prompt'));
  });
});
