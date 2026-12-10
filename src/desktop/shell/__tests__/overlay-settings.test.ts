// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { installPlatformBridge } from '@/composables/usePlatformBridge';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useSettingWritesStore } from '@/components/settings/settings-writes';
import ExtensionUiDialog from '@/components/ExtensionUiDialog.vue';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import settingsSchema from '@shared/generated/settings-schema.json' with { type: 'json' };
import type { OverlayPrefs, OverlayPrefWrite, OverlaySettingsPage, PopupAnswer, RemoteHostEntry } from '../../preload/overlay-channels';
import OverlayApp from '../overlay/OverlayApp.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { addSettingsMessages } from '../overlay/settings/settings-messages';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, fakeOverlayApi, opened } from './fakes';
import { inGreek } from '../../../__mocks__/greek-locale';

// One overlay page per file, as in the app: the bridge is installed before anything uses it.
const api = fakeOverlayApi();
const settingsBridge = createOverlaySettingsBridge(api);
installPlatformBridge(settingsBridge);
addSettingsMessages();

const mounted: VueWrapper[] = [];
let pinia: Pinia;

function mountOverlay(): VueWrapper {
  const wrapper = mount(OverlayApp, {
    props: { api, settingsBridge },
    global: { plugins: [shellI18n, pinia], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

async function openSettings(generation = 1, section?: 'application' | 'appearance' | 'accounts' | 'remoteHosts', page?: OverlaySettingsPage): Promise<VueWrapper> {
  const wrapper = mountOverlay();
  await flushPromises();
  api.request('s1', { kind: 'settings', generation, ...(section ? { section } : {}), ...(page ? { page } : {}) });
  await flushPromises();
  return wrapper;
}

const sent = (): unknown[][] => vi.mocked(api.settingsSend).mock.calls;
const modal = (): HTMLElement | null => document.querySelector('[data-testid="settings-modal"]');
const press = (key: string, target: EventTarget = document.activeElement ?? document.body): void => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
};

// happy-dom has no Web Animations; the modal's exit awaits Element.animate().finished.
function stubAnimate(animate: (...args: unknown[]) => Animation): void {
  Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true, writable: true });
}


beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  shellI18n.global.locale.value = 'en';
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.mocked(api.settingsSend).mockClear();
  vi.mocked(api.answer).mockClear();
  vi.mocked(api.ack).mockClear();
  vi.mocked(api.setPref).mockClear();
  vi.mocked(api.relaunch).mockClear();
  document.documentElement.removeAttribute('data-reduced-motion');
});

afterEach(() => {
  delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('overlay settings', () => {
  it('renders the modal for a settings request, acknowledges it and asks the attached chat for its state', async () => {
    await openSettings(3);
    expect(modal()).not.toBeNull();
    expect(api.ack).toHaveBeenCalledWith('s1');
    expect(sent()).toContainEqual([3, { type: 'requestSettingsState' }]);
    expect(document.querySelector('.sm-scrim')!.classList.contains('sm-scrim-blur')).toBe(false);
  });

  it('on its first open asks only for the state, and the footer menu offers the files that answer names', async () => {
    await openSettings(1);
    expect(sent()).toEqual([[1, { type: 'requestSettingsState' }]]);
    api.settingsMessage({ type: 'hostCapabilities', capabilities: { ...VSCODE_HOST_CAPABILITIES, settingsInPanel: false, settingsSources: true, monaco: true } });
    api.settingsMessage({ type: 'settingsFileAvailability', files: { user: { available: true }, project: { available: false, reason: 'noProject' }, local: { available: false, reason: 'noProject' } } });
    await flushPromises();
    const footer = document.querySelector<HTMLElement>('[data-testid="settings-footer"]')!;
    footer.focus();
    press('Enter', footer);
    await flushPromises();
    const item = (scope: string): HTMLElement => document.querySelector<HTMLElement>(`[data-testid="settings-edit-json-${scope}"]`)!;
    expect(item('user').hasAttribute('data-disabled')).toBe(false);
    expect(item('project').hasAttribute('data-disabled')).toBe(true);
    expect(item('local').hasAttribute('data-disabled')).toBe(true);
  });

  it('shows none of the previous session\'s values when it opens again', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    await openSettings(1);
    const store = useSettingsStore();
    api.settingsMessage({ type: 'settingsUpdate', settings: { ...store.currentSettings, permissionMode: 'plan' }, workspaceWritable: true });
    await flushPromises();
    document.querySelector<HTMLElement>('[aria-label="Close (Esc)"]')!.click();
    await flushPromises();
    expect(api.answer).toHaveBeenCalledWith('s1', { kind: 'settings', closed: true });

    api.request('s2', { kind: 'settings', generation: 2 });
    await flushPromises();
    const checked = document.querySelector('[data-overlay-id="s2"] [data-testid="settings-row-permission-mode"] button[aria-pressed="true"]')!;
    expect(checked.textContent).not.toContain('Plan mode');
  });

  it('goes to the section and the account sub-page main forwards while it shows', async () => {
    await openSettings(1, 'application');
    api.settingsTarget({ section: 'accounts', account: 'openai' });
    await flushPromises();
    expect(document.querySelector('[data-testid="settings-nav-accounts"]')!.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('[data-testid="builtin-auth-openai"] [data-testid="builtin-auth-toggle"]')!.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows the xAI sign-in in its account row with its strings in English and Greek, and follows the state the chat sends', async () => {
    await openSettings(1, 'accounts');
    api.settingsTarget({ section: 'accounts', account: 'xai' });
    await flushPromises();
    const start = (): Element | null => document.querySelector('[data-testid="provider-sign-in-start"]');
    const status = (): string => document.querySelector('[data-testid="provider-sign-in-status"]')!.textContent!.trim();
    expect(start()!.textContent!.trim()).toBe('Sign in with xAI');

    api.settingsMessage({ type: 'providerSignInState', provider: 'xai', state: { phase: 'finishing' } });
    await flushPromises();
    expect(start()).toBeNull();
    expect(status()).toBe('Finishing…');
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(status()).toBe('Ολοκλήρωση…');
  });

  // The overlay has no clipboard permission (security.ts grants it only to panel views), so the code is copied by core.
  it('copies a device code through core, never the clipboard of its own page, and says when it was copied', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await openSettings(1, 'accounts');
    api.settingsTarget({ section: 'accounts', account: 'xai' });
    api.settingsMessage({ type: 'providerSignInState', provider: 'xai', state: { phase: 'deviceCode', userCode: 'WXYZ-1234', verificationUri: 'https://accounts.x.ai/device' } });
    await flushPromises();
    vi.mocked(api.settingsSend).mockClear();

    document.querySelector<HTMLElement>('[data-testid="provider-sign-in-copy"]')!.click();
    await flushPromises();
    expect(sent().map(([, message]) => message)).toEqual([
      { type: 'providerSignInCopyCode', provider: 'xai' },
      { type: 'providerSignInOpenPage', provider: 'xai' },
    ]);
    expect(writeText).not.toHaveBeenCalled();

    api.settingsMessage({ type: 'providerSignInCopyCodeAck', provider: 'xai', ok: true });
    await flushPromises();
    expect(document.querySelector('[data-testid="provider-sign-in"]')!.textContent).toContain('Code copied');
  });

  // A namespace missing from the overlay's bundle renders its key paths, never its strings.
  it('renders the account rows\' own strings and the active credential label', async () => {
    await openSettings(1, 'accounts');
    api.settingsTarget({ section: 'accounts', account: 'github-copilot' });
    await flushPromises();
    expect(document.querySelector('[data-testid="provider-sign-in-start"]')!.textContent!.trim()).toBe('Sign in with GitHub');

    for (const [account, placeholder] of [['kimi-coding', 'Kimi API key'], ['meta', 'Meta Model API key']] as const) {
      api.settingsMessage({ type: 'providerAuthStatusChanged', provider: account, configured: true, external: null, signedIn: false, preferApiKey: false, active: 'apiKey' });
      api.settingsTarget({ section: 'accounts', account });
      await flushPromises();
      const panel = document.querySelector(`[data-testid="builtin-auth-${account}"]`)!;
      expect(panel.querySelector('input')!.getAttribute('placeholder')).toBe(placeholder);
      expect(panel.querySelector('[data-testid="credential-active"]')!.textContent!.trim()).toBe('Active credential: API key');
    }
  });

  it('keeps the host prompt dialog mounted, so a withdrawn prompt can play its exit', async () => {
    const wrapper = await openSettings(1);
    expect(wrapper.findComponent(ExtensionUiDialog).exists()).toBe(true);
  });

  it('shows what the chat sends back', async () => {
    await openSettings(1);
    const store = useSettingsStore();
    api.settingsMessage({ type: 'settingsUpdate', settings: { ...store.currentSettings, permissionMode: 'plan' }, workspaceWritable: true });
    await flushPromises();
    const plan = [...document.querySelectorAll('[data-testid="settings-row-permission-mode"] button[aria-pressed]')].find((el) => el.textContent?.includes('Plan mode'))!;
    expect(plan.getAttribute('aria-pressed')).toBe('true');
  });

  it('answers main only after the exit, and its own Escape does not dismiss the modal around a search', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    stubAnimate(() => ({ finished }) as unknown as Animation);
    await openSettings();
    const search = document.querySelector<HTMLInputElement>('[data-testid="settings-search"]')!;
    search.value = 'budget';
    search.dispatchEvent(new Event('input'));
    await flushPromises();
    press('Escape', search);
    await flushPromises();
    expect(search.value).toBe('');
    expect(api.answer).not.toHaveBeenCalled();

    press('Escape', search);
    await flushPromises();
    expect(modal()!.hasAttribute('data-leaving')).toBe(true);
    expect(api.answer).not.toHaveBeenCalled();
    finish();
    await flushPromises();
    expect(api.answer).toHaveBeenCalledWith('s1', { kind: 'settings', closed: true });
  });

  it('answers at once under reduced motion', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    await openSettings();
    document.querySelector<HTMLElement>('[aria-label="Close (Esc)"]')!.click();
    await flushPromises();
    expect(api.answer).toHaveBeenCalledWith('s1', { kind: 'settings', closed: true });
  });

  const CHAT_A: OverlaySettingsPage = { authority: 'local', folder: '/work/alpha', chat: 'session-a' };

  it('drops a host prompt and its typed text, and sends with the new generation, when main re-attaches to other settings', async () => {
    await openSettings(1, undefined, CHAT_A);
    api.settingsMessage({ type: 'extensionUiRequest', requestId: 'host-prompt:1', kind: 'input', title: 'API key', password: true });
    await flushPromises();
    const field = document.querySelector<HTMLInputElement>('[data-testid="extension-ui-dialog"] input')!;
    expect(field.type).toBe('password');
    field.value = 'sk-typed-secret';
    field.dispatchEvent(new Event('input'));
    expect(field.getAttribute('value')).toBeNull();

    api.settingsAttached(2, undefined, { ...CHAT_A, chat: 'session-b' });
    await flushPromises();
    expect(document.querySelector('[data-testid="extension-ui-dialog"]')).toBeNull();
    expect(document.body.innerHTML).not.toContain('sk-typed-secret');
    expect(sent()).toContainEqual([2, { type: 'requestSettingsState' }]);
  });

  it('keeps a typed key and its page across a re-attach to the same settings, asks for the state once, and drops host prompts and write markers', async () => {
    await openSettings(1, 'accounts', CHAT_A);
    api.settingsTarget({ section: 'accounts', account: 'kimi-coding' });
    await flushPromises();
    const key = (): HTMLInputElement => document.querySelector<HTMLInputElement>('[data-testid="builtin-auth-kimi-coding"] input')!;
    key().value = 'sk-half-typed';
    key().dispatchEvent(new Event('input'));
    const typed = key();
    api.settingsMessage({ type: 'extensionUiRequest', requestId: 'host-prompt:1', kind: 'input', title: 'API key', password: true });
    api.settingsMessage({ type: 'settingWriteResult', key: 'damocles.explore.model', ok: false, error: { message: 'The file is read-only.' } });
    await flushPromises();
    expect(document.querySelector('[data-testid="extension-ui-dialog"]')).not.toBeNull();
    vi.mocked(api.settingsSend).mockClear();

    api.settingsAttached(2, undefined, CHAT_A);
    await flushPromises();
    expect(key()).toBe(typed);
    expect(key().value).toBe('sk-half-typed');
    expect(sent()).toEqual([[2, { type: 'requestSettingsState' }]]);
    expect(document.querySelector('[data-testid="extension-ui-dialog"]')).toBeNull();
    expect(useSettingWritesStore().feedback).toEqual({});
  });

  it('keeps an open host color picker across a re-attach to the same settings', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    const host: RemoteHostEntry = {
      hostId: 'h1',
      kind: 'ssh',
      authorityKey: 'ssh+h1',
      name: 'prod-1',
      destinationLabel: 'deploy@prod-1',
      os: 'linux',
      detectedOs: 'linux',
      connection: 'connected',
      settings: { allowBypass: false, forwardAgent: false, rememberPassword: false, browserLocalNetwork: false, openLinksWithoutAsking: false },
      facts: { passwordless: false, keyInstalledByDamocles: false, lingerEnabledByDamocles: false, alwaysCredentialHosts: [], alwaysForgeAccounts: [] },
      heldMemoryQueues: [],
    };
    api.remoteHosts.list = [host];
    try {
      await openSettings(1, 'remoteHosts', CHAT_A);
      document.querySelector<HTMLElement>('[data-testid="remote-host"] [data-tone="custom"]')!.click();
      await flushPromises();
      const picker = document.querySelector('[data-testid="host-color-picker"]');
      expect(picker).not.toBeNull();

      api.settingsAttached(2, undefined, CHAT_A);
      await flushPromises();
      expect(document.querySelector('[data-testid="host-color-picker"]')).toBe(picker);

      api.settingsAttached(3, undefined, { ...CHAT_A, authority: 'ssh+h1' });
      await flushPromises();
      expect(document.querySelector('[data-testid="host-color-picker"]')).toBeNull();
    } finally {
      api.remoteHosts.list = [];
    }
  });

  it('writes desktop preferences through main and reverts one main refuses', async () => {
    await openSettings(1, 'appearance');
    await flushPromises();
    const light = [...document.querySelectorAll<HTMLElement>('[data-testid="settings-row-damocles.desktop.theme"] button[aria-pressed]')].find((el) => el.textContent?.includes('Light'))!;
    light.click();
    expect(api.setPref).toHaveBeenCalledWith('damocles.desktop.theme', 'light');
    await flushPromises();
    expect(document.querySelector('[data-testid="settings-row-damocles.desktop.theme"] [data-testid="setting-saved"]')!.getAttribute('title')).toBe('/home/u/.damocles/settings.json');

    vi.mocked(api.setPref).mockResolvedValueOnce(opened({ ok: false, error: 'not allowed' }));
    const motion = document.querySelector<HTMLElement>('[data-testid="settings-row-damocles.desktop.reduceMotion"] [role="switch"]')!;
    motion.click();
    await flushPromises();
    expect(motion.getAttribute('aria-checked')).toBe('false');
    expect(document.querySelector('[data-testid="settings-row-damocles.desktop.reduceMotion"] [data-testid="setting-error"]')!.textContent).toContain('not allowed');
  });

  it('lists Always show tool actions in Appearance, off by default, with its strings in English and Greek, and writes its key', async () => {
    await openSettings(1, 'appearance');
    await flushPromises();
    const row = document.querySelector<HTMLElement>('[data-testid="settings-row-damocles.desktop.sidebar.alwaysShowHeaderActions"]')!;
    expect(row.querySelector('[id^="settings-row-label-"]')!.textContent!.trim()).toBe('Always show tool actions');
    const toggle = row.querySelector<HTMLElement>('[role="switch"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    toggle.click();
    expect(api.setPref).toHaveBeenCalledWith('damocles.desktop.sidebar.alwaysShowHeaderActions', true);
    for (const part of ['label', 'description']) {
      const key = `settingsHost.rows.alwaysShowHeaderActions.${part}`;
      expect(shellI18n.global.te(key, 'en') && shellI18n.global.te(key, 'el'), key).toBe(true);
    }
    // it governs the tool panes' header actions, and the row says what settings.json's schema says
    const description = shellI18n.global.t('settingsHost.rows.alwaysShowHeaderActions.description', {}, { locale: 'en' });
    expect(description).toBe('Controls the visibility of tool actions. A tool\'s actions may either be always visible, or only visible when its pane is focused or hovered over.');
    expect(settingsSchema.user.properties['damocles.desktop.sidebar.alwaysShowHeaderActions'].description).toBe(description);
  });

  it('reverts a preference whose write call fails and says so in the user\'s language, never with the invoke error', async () => {
    await openSettings(1, 'appearance');
    await flushPromises();
    vi.mocked(api.setPref).mockRejectedValueOnce(new Error('Error invoking remote method \'damocles:overlay:prefs:set\': Error: Rejected'));
    const motion = document.querySelector<HTMLElement>('[data-testid="settings-row-damocles.desktop.reduceMotion"] [role="switch"]')!;
    motion.click();
    await flushPromises();
    expect(motion.getAttribute('aria-checked')).toBe('false');
    expect(document.querySelector('[data-testid="settings-row-damocles.desktop.reduceMotion"] [data-testid="setting-error"]')!.textContent!.trim()).toBe('Damocles could not save this setting.');
  });

  it("renders core's and its own setting errors in the language main's state switches to", async () => {
    const coreText = { message: 'Could not open file: {0}', args: ['settings.json'] };
    await openSettings(1, 'appearance');
    await flushPromises();
    vi.mocked(api.setPref).mockRejectedValueOnce(new Error('Rejected'));
    document.querySelector<HTMLElement>('[data-testid="settings-row-damocles.desktop.reduceMotion"] [role="switch"]')!.click();
    await flushPromises();
    api.settingsMessage({ type: 'settingWriteResult', key: 'damocles.desktop.theme', ok: false, error: coreText });
    await flushPromises();
    const error = (key: string): string | undefined => document.querySelector(`[data-testid="settings-row-${key}"] [data-testid="setting-error"]`)?.textContent?.trim();

    try {
      api.pushState({ locale: 'el', platform: 'win32' });
      await flushPromises();
      expect(error('damocles.desktop.reduceMotion')).toBe(shellI18n.global.t('settingsHost.prefWriteFailed', {}, { locale: 'el' }));
      expect(error('damocles.desktop.theme')).toBe(inGreek(coreText));
    } finally {
      api.pushState({ locale: 'en', platform: 'win32' });
      await flushPromises();
    }
  });

  it('says the default layout is back, or that it could not be restored, never with the invoke error', async () => {
    await openSettings(1, 'appearance');
    await flushPromises();
    const row = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="settings-row-restore-default-layout"]')!;
    vi.mocked(api.resetLayout).mockRejectedValueOnce(new Error('Error invoking remote method \'damocles:overlay:layout:reset\': Error: EPERM'));
    row().querySelector('button')!.click();
    await flushPromises();
    expect(row().textContent).toContain('Damocles could not restore the default layout.');
    expect(row().textContent).not.toContain('damocles:overlay');
    row().querySelector('button')!.click();
    await flushPromises();
    expect(row().textContent).toContain('The default layout is back.');
    expect(row().textContent).not.toContain('could not restore');
    vi.mocked(api.resetLayout).mockResolvedValueOnce({ ok: false, reason: 'closed' });
    row().querySelector('button')!.click();
    await flushPromises();
    expect(row().textContent).not.toContain('The default layout is back.');
  });

  it('never lets a late first read overwrite a value set since, and follows a change main pushes', async () => {
    let answer!: (prefs: OverlayPrefs) => void;
    vi.mocked(api.getPrefs).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await openSettings(1, 'appearance');
    const theme = (label: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('[data-testid="settings-row-damocles.desktop.theme"] button[aria-pressed]')].find((el) => el.textContent?.includes(label))!;
    theme('Light').click();
    await flushPromises();
    answer({ values: { 'damocles.desktop.theme': 'dark', 'damocles.desktop.reduceMotion': true }, languageAtLaunch: 'system' });
    await flushPromises();
    expect(theme('Light').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-testid="settings-row-damocles.desktop.reduceMotion"] [role="switch"]')!.getAttribute('aria-checked')).toBe('true');

    api.prefsChanged({ values: { 'damocles.desktop.theme': 'dark' }, languageAtLaunch: 'system' });
    await flushPromises();
    expect(theme('Dark').getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps a value whose write main has not answered when main pushes a change', async () => {
    let written!: (result: PopupAnswer<OverlayPrefWrite>) => void;
    vi.mocked(api.setPref).mockReturnValueOnce(new Promise((resolve) => (written = resolve)));
    await openSettings(1, 'appearance');
    await flushPromises();
    const theme = (label: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('[data-testid="settings-row-damocles.desktop.theme"] button[aria-pressed]')].find((el) => el.textContent?.includes(label))!;
    theme('Light').click();
    api.prefsChanged({ values: { 'damocles.desktop.theme': 'system' }, languageAtLaunch: 'system' });
    await flushPromises();
    expect(theme('Light').getAttribute('aria-pressed')).toBe('true');
    written(opened({ ok: true, file: '/home/u/.damocles/settings.json' }));
    await flushPromises();
    expect(theme('Light').getAttribute('aria-pressed')).toBe('true');
  });

  it('offers no restart for the language this run started with', async () => {
    await openSettings(1, 'application');
    await flushPromises();
    const language = (label: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('[data-testid="settings-row-damocles.desktop.language"] button[aria-pressed]')].find((el) => el.textContent?.trim() === label)!;
    language('Ελληνικά').click();
    await flushPromises();
    expect(document.querySelector('[data-testid="settings-restart-banner"]')).not.toBeNull();
    language('System').click();
    await flushPromises();
    expect(document.querySelector('[data-testid="settings-restart-banner"]')).toBeNull();
  });

  it('offers Restart now once the language is saved', async () => {
    await openSettings(1, 'application');
    await flushPromises();
    const greek = [...document.querySelectorAll<HTMLElement>('[data-testid="settings-row-damocles.desktop.language"] button[aria-pressed]')].find((el) => el.textContent?.trim() === 'Ελληνικά')!;
    greek.click();
    await flushPromises();
    const banner = document.querySelector<HTMLElement>('[data-testid="settings-restart-banner"]')!;
    const restart = [...banner.querySelectorAll('button')].find((el) => el.textContent?.includes('Restart now'))!;
    restart.click();
    expect(api.relaunch).toHaveBeenCalled();
  });

  // Main answers the relaunch once it starts the quit; the user's own Cancel of that quit leaves this banner offering it.
  it('says the restart did not happen when the relaunch call fails, and offers it again', async () => {
    await openSettings(1, 'application');
    await flushPromises();
    const greek = [...document.querySelectorAll<HTMLElement>('[data-testid="settings-row-damocles.desktop.language"] button[aria-pressed]')].find((el) => el.textContent?.trim() === 'Ελληνικά')!;
    greek.click();
    await flushPromises();
    vi.mocked(api.relaunch).mockRejectedValueOnce(new Error('Error invoking remote method \'damocles:overlay:app:relaunch\': Error: Rejected'));
    const restart = (): HTMLElement => [...document.querySelectorAll<HTMLElement>('[data-testid="settings-restart-banner"] button')].find((el) => el.textContent?.includes('Restart now'))!;
    restart().click();
    await flushPromises();
    expect(document.querySelector('[data-testid="settings-restart-banner"]')!.textContent).toContain('Damocles could not restart.');
    restart().click();
    expect(api.relaunch).toHaveBeenCalledTimes(2);
  });
});
