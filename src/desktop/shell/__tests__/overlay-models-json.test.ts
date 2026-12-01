// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { installPlatformBridge } from '@/composables/usePlatformBridge';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { VSCODE_HOST_CAPABILITIES, type WebviewToExtensionMessage } from '@shared/types/messages';
import { FORM_APIS } from '@shared/user-models';
import type { OverlaySettingsScope } from '../../preload/overlay-channels';
import OverlayApp from '../overlay/OverlayApp.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { addSettingsMessages } from '../overlay/settings/settings-messages';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, fakeOverlayApi } from './fakes';

// Monaco stands in as a textarea with the editor's props and events.
vi.mock('../overlay/settings/ModelsJsonMonaco.vue', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    __esModule: true,
    default: defineComponent({
      props: { modelValue: { type: String, required: true }, label: { type: String, required: true } },
      emits: ['update:modelValue'],
      setup(props, { emit, expose }) {
        expose({ reveal: () => undefined, focus: () => undefined });
        return () => h('textarea', { 'aria-label': props.label, value: props.modelValue, onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value) });
      },
    }),
  };
});

const api = fakeOverlayApi();
const settingsBridge = createOverlaySettingsBridge(api);
installPlatformBridge(settingsBridge);
addSettingsMessages();

const SAVED = '{\n  "providers": {}\n}\n';
const EDITED = '{\n  "providers": {},\n}\n';
const mounted: VueWrapper[] = [];
let pinia: Pinia;

const id = (testId: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
// a closed question stays in the page while its exit plays
const question = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="alertdialog"][data-state="open"]');
const button = (root: ParentNode, name: string): HTMLElement => [...root.querySelectorAll<HTMLElement>('button')].find((element) => element.textContent?.trim() === name)!;
const editor = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="models.json contents"]')!;

function sent<T extends WebviewToExtensionMessage['type']>(type: T): Extract<WebviewToExtensionMessage, { type: T }> {
  const found = vi.mocked(api.settingsSend).mock.calls.map(([, message]) => message).filter((message) => message.type === type).at(-1);
  if (!found) throw new Error(`nothing sent of type ${type}`);
  return found as Extract<WebviewToExtensionMessage, { type: T }>;
}

function press(target: Element, key: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

/** The User tab of a remote chat's Settings on the raw editor, its text edited and checked. */
async function editedOnUserTab(): Promise<void> {
  mounted.push(mount(OverlayApp, {
    props: { api, settingsBridge },
    global: { plugins: [shellI18n, pinia], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  }));
  await flushPromises();
  api.request('s1', { kind: 'settings', generation: 1, section: 'accounts', subPage: 'json', scopes: { host: { name: 'gpu-box', hostId: 'h-gpu', connected: true }, active: 'user' } });
  await flushPromises();
  const store = useSettingsStore();
  api.settingsMessage({ type: 'hostCapabilities', capabilities: { ...VSCODE_HOST_CAPABILITIES, settingsInPanel: false } });
  api.settingsMessage({ type: 'settingsUpdate', settings: store.currentSettings, workspaceWritable: true });
  api.settingsMessage({ type: 'userModelsState', state: { providers: [], chatApis: [...FORM_APIS], reservedIds: [], builtins: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] } } });
  await flushPromises();
  api.settingsMessage({ type: 'userModelsText', requestId: sent('requestUserModelsText').requestId, text: SAVED, digest: 'base-0' });
  await vi.waitFor(async () => {
    await flushPromises();
    expect(editor()).not.toBeNull();
  });
  api.settingsMessage({ type: 'userModelsTextCheck', requestId: sent('checkUserModelsText').requestId, problems: [], modelCount: 0 });
  editor().value = EDITED;
  editor().dispatchEvent(new Event('input'));
  await vi.waitFor(() => expect(sent('checkUserModelsText').text).toBe(EDITED));
  api.settingsMessage({ type: 'userModelsTextCheck', requestId: sent('checkUserModelsText').requestId, problems: [], modelCount: 0 });
  await flushPromises();
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.mocked(api.settingsSend).mockClear();
  vi.mocked(api.answer).mockClear();
  vi.mocked(api.setSettingsScope).mockClear();
  vi.mocked(api.setSettingsScope).mockImplementation(async (scope: OverlaySettingsScope) => ({ ok: true, value: scope }));
  document.documentElement.setAttribute('data-reduced-motion', '');
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('unsaved changes in the desktop raw editor', () => {
  it('asks before a scope tab replaces the page, and switches only once the text is discarded', async () => {
    await editedOnUserTab();
    const hostTab = id('settings-scope-host')!;
    hostTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(squash(question()?.textContent)).toContain('Save your changes to models.json?');
    button(question()!, 'Keep editing').click();
    await flushPromises();
    expect(question()).toBeNull();
    expect(api.setSettingsScope).not.toHaveBeenCalled();
    expect(editor().value).toBe(EDITED);

    hostTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }));
    await flushPromises();
    button(question()!, 'Discard').click();
    await flushPromises();
    expect(api.setSettingsScope).toHaveBeenCalledWith('machine');
  });

  it('keeps Settings open on Escape in the question, and closes it on Escape only once the text is saved', async () => {
    await editedOnUserTab();
    press(editor(), 'Escape');
    await flushPromises();
    expect(question()).not.toBeNull();
    press(document.activeElement!, 'Escape');
    await flushPromises();
    expect(question()).toBeNull();
    expect(id('settings-modal')).not.toBeNull();
    expect(api.answer).not.toHaveBeenCalled();

    press(editor(), 'Escape');
    await flushPromises();
    button(question()!, 'Save').click();
    await flushPromises();
    expect(sent('saveUserModelsText')).toMatchObject({ text: EDITED, baseDigest: 'base-0' });
    api.settingsMessage({ type: 'saveUserModelsTextAck', requestId: sent('saveUserModelsText').requestId, ok: true, errors: [], digest: 'base-1' });
    await flushPromises();
    expect(api.answer).toHaveBeenCalledWith('s1', { kind: 'settings', closed: true });
  });

  // main ends the modal for another popup, or re-attaches it to another chat, only after this answer
  it('tells main it holds unsaved text, and answers main\'s question with the user\'s choice', async () => {
    vi.mocked(api.setSettingsDirty).mockClear();
    vi.mocked(api.answerSettingsLeave).mockClear();
    await editedOnUserTab();
    expect(vi.mocked(api.setSettingsDirty).mock.calls.at(-1)).toEqual([true]);

    api.settingsLeaveAsked(1);
    await flushPromises();
    expect(squash(question()?.textContent)).toContain('Save your changes to models.json?');
    button(question()!, 'Keep editing').click();
    await flushPromises();
    expect(api.answerSettingsLeave).toHaveBeenLastCalledWith(1, false);
    expect(editor().value).toBe(EDITED);

    api.settingsLeaveAsked(2);
    await flushPromises();
    button(question()!, 'Discard').click();
    await flushPromises();
    expect(api.answerSettingsLeave).toHaveBeenLastCalledWith(2, true);
    expect(vi.mocked(api.setSettingsDirty).mock.calls.at(-1)).toEqual([false]);
  });

  // a close or quit waits for the user's answer only once the page took the question, so a page that never does cannot hold it
  it("tells main it took the question at once, and answers a Save only once core wrote the text", async () => {
    vi.mocked(api.takeSettingsLeave).mockClear();
    vi.mocked(api.answerSettingsLeave).mockClear();
    await editedOnUserTab();

    api.settingsLeaveAsked(3);
    expect(api.takeSettingsLeave).toHaveBeenCalledWith(3);
    await flushPromises();
    expect(api.answerSettingsLeave).not.toHaveBeenCalled();
    button(question()!, 'Save').click();
    await flushPromises();
    expect(sent('saveUserModelsText')).toMatchObject({ text: EDITED, baseDigest: 'base-0' });
    expect(api.answerSettingsLeave).not.toHaveBeenCalled();
    api.settingsMessage({ type: 'saveUserModelsTextAck', requestId: sent('saveUserModelsText').requestId, ok: true, errors: [], digest: 'base-1' });
    await flushPromises();
    expect(api.answerSettingsLeave).toHaveBeenCalledWith(3, true);
  });

  it('takes and answers a question that finds nothing unsaved at once', async () => {
    vi.mocked(api.takeSettingsLeave).mockClear();
    vi.mocked(api.answerSettingsLeave).mockClear();
    await editedOnUserTab();
    editor().value = SAVED;
    editor().dispatchEvent(new Event('input'));
    await flushPromises();

    api.settingsLeaveAsked(4);
    await flushPromises();
    expect(api.takeSettingsLeave).toHaveBeenCalledWith(4);
    expect(api.answerSettingsLeave).toHaveBeenCalledWith(4, true);
    expect(question()).toBeNull();
  });
});

function squash(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}
