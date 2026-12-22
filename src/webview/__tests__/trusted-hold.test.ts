// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import App from '@/App.vue';
import { i18n } from '@/i18n';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { useElicitationStore } from '@/stores/useElicitationStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';

// the setup file ends the shown hold at once; this file is about the real one, in the chat page as VS Code hosts it
vi.unmock('@/composables/trusted-hold');

if (!('fonts' in document)) {
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true });
}

const mounted: VueWrapper[] = [];
beforeEach(() => setActivePinia(createPinia()));
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const card = (testId: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const ready = (testId: string): string | null | undefined => card(testId)?.getAttribute('data-trusted-ready');
const button = (testId: string, text: string): HTMLElement | undefined => [...(card(testId)?.querySelectorAll<HTMLElement>('button') ?? [])].find((candidate) => candidate.textContent?.trim() === text);
const isReady = (testId: string): Promise<void> => vi.waitFor(() => expect(ready(testId)).toBe('true'), { timeout: 3000, interval: 20 });

function bash(id: string, command: string): void {
  usePermissionStore().addPermission(id, { owner: { kind: 'main' }, toolName: 'Bash', toolInput: { command }, command });
}

const elicit = (id: string): void => useElicitationStore().addElicitation({ serverName: 'jira', message: id, mode: 'url', elicitationId: id, url: `https://example.test/${id}` });
const yes = (): HTMLElement => card('permission-card')!.querySelector<HTMLElement>('[data-testid="permission-option-yes"]')!;
const accept = (): HTMLElement => button('elicitation-card', 'Accept')!;

/** The chat page as VS Code hosts it, and the ids of the requests answered on it. */
async function chatPage(): Promise<() => string[]> {
  useSettingsStore().setHostCapabilities(VSCODE_HOST_CAPABILITIES);
  const posted = vi.spyOn(acquireVsCodeApi!(), 'postMessage');
  mounted.push(mount(App, { global: { plugins: [i18n] }, attachTo: document.body }));
  await flushPromises();
  return () => posted.mock.calls.map(([message]) => message as { type: string; toolUseId?: string; elicitationId?: string })
    .filter((message) => message.type === 'approveEdit' || message.type === 'answerElicitation')
    .map((message) => message.toolUseId ?? message.elicitationId ?? '');
}

describe('a request just shown, where the host checks no visibility', () => {
  it.each([
    ['permission-card', () => bash('e1', 'ls'), yes],
    ['elicitation-card', () => elicit('el1'), accept],
  ] as const)('takes no answer on a %s for its first 500 ms', async (testId, raise, answer) => {
    raise();
    const answered = await chatPage();

    expect(ready(testId)).toBe('false');
    expect(answer().closest('[aria-disabled="true"]')).not.toBeNull();
    answer().click();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(answered()).toEqual([]);

    await isReady(testId);
    expect(answer().closest('[aria-disabled="true"]')).toBeNull();
  });

  it('holds the request that replaces an answered one, of its kind or another, so the second click of a double-click answers nothing', async () => {
    bash('e1', 'ls');
    bash('e2', 'rm -rf build');
    elicit('el1');
    elicit('el2');
    const answered = await chatPage();
    const order = [['e1', 'permission-card', yes], ['e2', 'permission-card', yes], ['el1', 'elicitation-card', accept], ['el2', 'elicitation-card', accept]] as const;

    for (const [index, [id, testId, answer]] of order.entries()) {
      await isReady(testId);
      const shown = card(testId);
      const pressed = answer();
      pressed.click();
      // the second click, on the card the page still draws and on whatever it draws next
      pressed.click();
      await flushPromises();
      pressed.click();
      const done = order.slice(0, index + 1).map(([done]) => done);
      expect(answered(), id).toEqual(done);

      const next = order[index + 1];
      if (!next) break;
      expect(card(next[1]), next[0]).not.toBe(shown);
      expect(ready(next[1]), next[0]).toBe('false');
      next[2]().click();
      await flushPromises();
      expect(answered(), next[0]).toEqual(done);
    }
  });
});
