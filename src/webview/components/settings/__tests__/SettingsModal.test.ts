// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, shallowRef } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Palette } from 'lucide-vue-next';
import { applyLocale, i18n, initLocaleMessaging } from '@/i18n';
import { inGreek } from '../../../../__mocks__/greek-locale';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { VSCODE_HOST_CAPABILITIES, type WebviewToExtensionMessage } from '@shared/types/messages';
import { ACCOUNT_PROVIDER_IDS, KEY_PROVIDER_IDS, type SettingsSectionId } from '@shared/settings-sections';
import { DEFAULT_MODELS } from '@shared/types/constants';
import { NOTICE_KINDS, type ClassifierModelInfo, type EffortLevel, type ModelInfo } from '@shared/types/settings';
import { settingsViewHandlers, type SettingsHandlerContext } from '@/composables/message-handler/handlers/settings-handlers';
import { useUIStore } from '@/stores/useUIStore';
import { useExtensionUiStore } from '@/stores/useExtensionUiStore';
import { useVoiceJarvisStore } from '@/stores/useVoiceJarvisStore';
import type { WorkspaceFolderInfo } from '@shared/types/workspace-folders';
import SettingsModal from '../SettingsModal.vue';
import SettingsRow from '../SettingsRow.vue';
import { NO_HOST_SETTINGS, type HostSettings } from '../settings-rows';
import { PANEL_HOST_SETTINGS } from '../panel-host-settings';
import { provideAllowHostYolo, type AllowHostYolo } from '../settings-view';

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();

let posted: WebviewToExtensionMessage[] = [];
const mounted: VueWrapper[] = [];

const t = (key: string, named?: Record<string, unknown>): string => (named ? i18n.global.t(key, named) : i18n.global.t(key));

async function open(host: HostSettings = NO_HOST_SETTINGS, section?: SettingsSectionId, footer: 'hostSettings' | 'settingsFiles' = 'hostSettings'): Promise<VueWrapper> {
  const wrapper = mount(SettingsModal, {
    props: { host, footer: { kind: footer }, backdrop: 'blur', target: section ? { section } : undefined },
    attachTo: document.body,
    global: { plugins: [i18n] },
  });
  mounted.push(wrapper);
  await nextTick();
  return wrapper;
}

const USER_QWEN: ModelInfo = {
  value: 'lmstudio/qwen3-32b',
  displayName: 'Qwen3 32B',
  description: '',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'high'],
  origin: { kind: 'user', provider: 'lmstudio', providerName: 'LM Studio', preset: 'lmstudio' },
  pricing: 'unpriced',
  toolCalling: 'no',
};

const modal = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="settings-modal"]')!;
const row = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="settings-row-${id}"]`);

// A built-in account's action (Manage, Sign in, Add key) opens its sub-page, from the list again when another one is open;
// its "Sign-in and key" group opens when it starts collapsed. Returns the group.
async function manage(provider: string): Promise<HTMLElement> {
  const back = document.querySelector<HTMLElement>('[data-testid="accounts-sub-page-back"]');
  if (back) {
    back.click();
    await nextTick();
  }
  row(`account-${provider}`)!.querySelector<HTMLElement>('.sm-account button')!.click();
  await nextTick();
  const panel = document.querySelector<HTMLElement>(`[data-testid="builtin-auth-${provider}"]`)!;
  const toggle = panel.querySelector<HTMLElement>('[data-testid="builtin-auth-toggle"]')!;
  if (toggle.getAttribute('aria-expanded') !== 'true') {
    toggle.click();
    await flush();
  }
  return panel;
}
const search = (): HTMLInputElement => document.querySelector<HTMLInputElement>('[data-testid="settings-search"]')!;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function type(text: string): Promise<void> {
  const input = search();
  input.value = text;
  input.dispatchEvent(new Event('input'));
  await nextTick();
  await nextTick();
}

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.activeElement ?? document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function context(): SettingsHandlerContext {
  return { stores: { settingsStore: useSettingsStore(), uiStore: useUIStore(), extensionUiStore: useExtensionUiStore(), voiceJarvisStore: useVoiceJarvisStore() } };
}

// Core's account statuses with nothing set up; until they arrive every account is unknown, not signed out.
function signOutEverywhere(): void {
  const ctx = context();
  settingsViewHandlers.claudeAuthStatusChanged({ type: 'claudeAuthStatusChanged', mode: 'none' }, ctx);
  settingsViewHandlers.openaiAuthStatusChanged({ type: 'openaiAuthStatusChanged', status: { chatgpt: { signedIn: false }, codex: { signedIn: false }, apikey: { configured: false } }, preferApiKey: false }, ctx);
  for (const provider of ACCOUNT_PROVIDER_IDS) settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider, configured: false, external: null, signedIn: false, preferApiKey: false }, ctx);
}

// happy-dom has no Web Animations; the modal's exit awaits Element.animate().finished.
function stubAnimate(animate: (...args: unknown[]) => Animation): void {
  Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true, writable: true });
}

beforeEach(() => {
  setActivePinia(createPinia());
  posted = [];
  vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message as WebviewToExtensionMessage));
  document.documentElement.removeAttribute('data-reduced-motion');
});

afterEach(() => {
  delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('SettingsModal structure', () => {
  it('is a labelled modal dialog with a vertical tablist and opens on This chat', async () => {
    await open();
    expect(modal().getAttribute('role')).toBe('dialog');
    expect(modal().getAttribute('aria-modal')).toBe('true');
    const tablist = document.querySelector('[role="tablist"]')!;
    expect(tablist.getAttribute('aria-orientation')).toBe('vertical');
    expect(document.querySelector('[data-testid="settings-nav-chat"]')!.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('.sm-title')!.textContent).toContain(t('settingsModal.sectionsMeta.chat.label'));
    expect(row('permission-mode')).not.toBeNull();
    expect(document.querySelector(`[aria-label="${t('settingsModal.close')}"]`)).not.toBeNull();
  });

  it('shows host sections only when the host passes them in', async () => {
    const AppearanceRows = defineComponent({ setup: () => () => h(SettingsRow, { id: 'damocles.desktop.theme' }) });
    const host: HostSettings = {
      sections: [{
        id: 'appearance',
        label: 'settingsModal.title',
        subtitle: 'settingsModal.title',
        icon: Palette,
        component: AppearanceRows,
        rows: [{ id: 'damocles.desktop.theme', section: 'appearance', label: 'settingsModal.title', keys: ['damocles.desktop.theme'] }],
      }],
      rows: [],
    };
    await open();
    expect(document.querySelector('[data-testid="settings-nav-appearance"]')).toBeNull();
    mounted.pop()!.unmount();

    await open(host);
    document.querySelector<HTMLElement>('[data-testid="settings-nav-appearance"]')!.click();
    await nextTick();
    expect(row('damocles.desktop.theme')).not.toBeNull();
  });

  it('under a scope tab, shows a group heading only over its listed rows, and an empty page points to the User tab', async () => {
    const withFilter = async (listed: (meta: { id: string }) => boolean): Promise<string[]> => {
      mounted.push(mount(SettingsModal, {
        props: { host: NO_HOST_SETTINGS, footer: { kind: 'hostSettings' }, backdrop: 'blur', scopeView: { listed } },
        attachTo: document.body,
        global: { plugins: [i18n] },
      }));
      await nextTick();
      await nextTick();
      return [...document.querySelectorAll('.sm-group-head')].map((el) => el.textContent?.trim() ?? '');
    };
    expect(await withFilter((meta) => meta.id === 'permission-mode')).toEqual([t('settingsModal.groups.model')]);
    expect(document.querySelector('[data-testid="settings-scope-empty"]')).toBeNull();
    mounted.pop()!.unmount();

    expect(await withFilter(() => false)).toEqual([]);
    expect(document.querySelector('[data-testid="settings-scope-empty"]')!.textContent).toContain(t('settingsModal.emptyScope'));
  });

  it('names the settings container on the content column, never on the panel that also holds the nav', async () => {
    await open();
    expect(document.querySelector('[role="tabpanel"]')!.classList.contains('@container/settings')).toBe(true);
    expect(modal().classList.contains('@container/settings')).toBe(false);
  });

  // Chromium insets a sticky box's constraint rectangle by its scroll container's padding, so rows would show past a stuck bar.
  it('pads the page inside its scrollport, never the scrollport itself', async () => {
    await open();
    const scroller = document.querySelector<HTMLElement>('.sm-content')!;
    expect([...scroller.children].map((child) => child.className)).toEqual(['sm-content-body']);
    expect(scroller.querySelector(':scope > .sm-content-body > section')).not.toBeNull();
    const css = readFileSync(join(__dirname, '..', 'settings.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const declarations = (pattern: RegExp): string[] => [...css.matchAll(pattern)].map((match) => match[1]!);
    const scrollport = declarations(/\.sm-content\s*\{([^}]*)\}/g);
    expect(scrollport.length).toBeGreaterThan(0);
    expect(scrollport.filter((body) => /\bpadding\b/.test(body))).toEqual([]);
    expect(declarations(/\.sm-content-body\s*\{([^}]*)\}/g).some((body) => /\bpadding\b/.test(body))).toBe(true);
  });

  // The narrow layout stacks the panel in a column, where a flex item's automatic minimum height is its whole content.
  it('lets the content column shrink below its content, so the narrow layout scrolls its page', () => {
    const css = readFileSync(join(__dirname, '..', 'settings.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/\n\.sm-main\s*\{[^}]*\bmin-height:\s*0;/);
  });

  it('moves between sections with Up and Down', async () => {
    await open();
    const chat = document.querySelector<HTMLElement>('[data-testid="settings-nav-chat"]')!;
    chat.focus();
    press('ArrowDown', {}, chat);
    await nextTick();
    await nextTick();
    expect(document.querySelector('[data-testid="settings-nav-defaults"]')!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement?.getAttribute('data-testid')).toBe('settings-nav-defaults');
  });

  it('staggers only the first 12 rows a query shows', async () => {
    useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, voice: true });
    useSettingsStore().setVoiceConfig({ ...useSettingsStore().voiceConfig, mode: 'wake-word' }, false);
    await open();
    await type('zzzz');
    await type('e');
    const delays = [...document.querySelectorAll<HTMLElement>('.sm-row')].map((el) => el.style.getPropertyValue('--sm-row-delay'));
    expect(delays.length).toBeGreaterThan(12);
    expect(delays.slice(0, 3)).toEqual(['0ms', '25ms', '50ms']);
    expect(delays[11]).toBe('275ms');
    expect(delays.slice(12).every((delay) => delay === '0s')).toBe(true);
  });
});

describe('state', () => {
  it('asks once for the whole state, and shows each collapsed account row from the answer', async () => {
    await open(NO_HOST_SETTINGS, 'accounts');
    expect(posted).toEqual([{ type: 'requestSettingsState' }]);
    const ctx = context();
    settingsViewHandlers.claudeAuthStatusChanged({ type: 'claudeAuthStatusChanged', mode: 'allowance' }, ctx);
    settingsViewHandlers.openaiAuthStatusChanged({ type: 'openaiAuthStatusChanged', status: { chatgpt: { signedIn: true }, codex: { signedIn: false }, apikey: { configured: false } }, preferApiKey: false }, ctx);
    for (const provider of KEY_PROVIDER_IDS) settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider, configured: true, external: null, signedIn: false, preferApiKey: false }, ctx);
    settingsViewHandlers.memoryJudgeStatus({
      type: 'memoryJudgeStatus',
      memoryJudge: { kind: 'unknown' },
      classifierCredentials: { typesafe: 'ok', openrouter: 'ok', openai: 'no-key', 'github-copilot': 'signed-out', opencode: 'no-key', 'opencode-go': 'no-key', baseten: 'no-key', radius: 'no-key' },
      classifierModels: [],
    }, ctx);
    await nextTick();
    const status = (provider: string): string => row(`account-${provider}`)!.querySelector('[role="status"]')!.textContent!.trim();
    expect(status('anthropic')).toBe(t('claudeAuth.status.allowance'));
    expect(status('openai')).toBe(t('settingsModal.account.signedIn'));
    for (const provider of KEY_PROVIDER_IDS) expect(status(provider)).toBe(t('settingsModal.account.keySaved'));
    expect([...document.querySelectorAll('[aria-expanded="true"]')]).toEqual([]);
    expect(posted).toEqual([{ type: 'requestSettingsState' }]);
  });

  it('shows no status on an account row until core publishes it, never Not set up', async () => {
    await open(NO_HOST_SETTINGS, 'accounts');
    const status = (provider: string): Element => row(`account-${provider}`)!.querySelector('[role="status"]')!;
    for (const provider of ['anthropic', 'openai', ...ACCOUNT_PROVIDER_IDS]) {
      expect(status(provider).getAttribute('data-state')).toBe('unknown');
      expect(status(provider).textContent!.trim()).toBe('');
      expect(status(provider).querySelector('.sm-account-dot')).toBeNull();
    }

    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'deepseek', configured: false, external: null, signedIn: false, preferApiKey: false }, context());
    settingsViewHandlers.claudeAuthStatusChanged({ type: 'claudeAuthStatusChanged', mode: 'none' }, context());
    await nextTick();
    expect(status('deepseek').getAttribute('data-state')).toBe('off');
    expect(status('deepseek').textContent!.trim()).toBe(t('settingsModal.account.notSetUp'));
    expect(status('anthropic').getAttribute('data-state')).toBe('off');
    expect(status('openai').getAttribute('data-state')).toBe('unknown');
  });

  it('keeps the results page mounted while the query changes, so nothing is asked for per keystroke', async () => {
    await open();
    await type('budget');
    const budget = row('damocles.maxBudgetUsd');
    await type('budge');
    await type('budg');
    expect(row('damocles.maxBudgetUsd')).toBe(budget);
    expect(posted).toEqual([{ type: 'requestSettingsState' }]);
  });

  it('asks again for a new attachment of the same page without remounting it, and remounts for a new page', async () => {
    const wrapper = await open();
    await wrapper.setProps({ pageKey: 'chat-a', attachment: 1 });
    await type('budget');
    posted = [];
    const budget = row('damocles.maxBudgetUsd');
    expect(budget).not.toBeNull();

    await wrapper.setProps({ attachment: 2 });
    expect(posted).toEqual([{ type: 'requestSettingsState' }]);
    expect(row('damocles.maxBudgetUsd')).toBe(budget);

    await wrapper.setProps({ pageKey: 'chat-b', attachment: 3 });
    expect(posted).toEqual([{ type: 'requestSettingsState' }, { type: 'requestSettingsState' }]);
    expect(row('damocles.maxBudgetUsd')).not.toBe(budget);
  });
});

describe('a request while the modal shows', () => {
  it('goes to the section and opens the sub-page of the account it names, with its sign-in shown, again after the user went back', async () => {
    const wrapper = await open(NO_HOST_SETTINGS, 'chat');
    await type('budget');
    const target = { section: 'accounts', account: 'openai' } as const;
    await wrapper.setProps({ target: { ...target } });
    await nextTick();
    expect(search().value).toBe('');
    expect(document.querySelector('[data-testid="settings-nav-accounts"]')!.getAttribute('aria-selected')).toBe('true');
    const toggle = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="builtin-auth-openai"] [data-testid="builtin-auth-toggle"]')!;
    expect(toggle().getAttribute('aria-expanded')).toBe('true');

    document.querySelector<HTMLElement>('[data-testid="accounts-sub-page-back"]')!.click();
    await nextTick();
    expect(document.querySelector('[data-testid="builtin-auth-openai"]')).toBeNull();
    expect(row('account-openai')).not.toBeNull();
    await wrapper.setProps({ target: { ...target } });
    await nextTick();
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('does not open the sub-page again when the user comes back to Accounts on their own', async () => {
    const wrapper = await open();
    await wrapper.setProps({ target: { section: 'accounts', account: 'openai' } });
    await nextTick();
    document.querySelector<HTMLElement>('[data-testid="settings-nav-defaults"]')!.click();
    await nextTick();
    document.querySelector<HTMLElement>('[data-testid="settings-nav-accounts"]')!.click();
    await nextTick();
    expect(document.querySelector('[data-testid="builtin-auth-openai"]')).toBeNull();
    expect(row('account-openai')).not.toBeNull();
  });
});

describe('search', () => {
  it('filters every section, groups results under section headers and highlights the match', async () => {
    await open();
    await type('budget');
    expect(document.querySelector('.sm-title')!.textContent).toContain(t('settingsModal.searchResults'));
    expect(row('damocles.maxBudgetUsd')).not.toBeNull();
    expect(row('damocles.taskBudget')).not.toBeNull();
    expect(row('permission-mode')).toBeNull();
    const heads = [...document.querySelectorAll('h3.sm-group-head')].map((el) => el.textContent?.trim());
    expect(heads).toContain(t('settingsModal.sectionsMeta.workspace.label'));
    expect(row('damocles.maxBudgetUsd')!.querySelector('mark')!.textContent!.toLowerCase()).toBe('budget');
    expect(document.querySelector('.sm-pill')?.classList.contains('sm-pill-hidden') ?? true).toBe(true);
  });

  it('matches a setting key, as VS Code matches setting ids', async () => {
    await open();
    await type('damocles.cacheWarming');
    expect(row('damocles.cacheWarming')).not.toBeNull();
    expect(document.querySelectorAll('.sm-row')).toHaveLength(1);
  });

  it('shows the empty state for a query nothing matches', async () => {
    await open();
    await type('zzzz');
    expect(document.querySelector('.sm-empty')!.textContent).toContain(t('settingsModal.empty', { q: 'zzzz' }));
  });

  it('focuses the search on Ctrl+F', async () => {
    await open();
    (document.querySelector('[data-testid="settings-nav-chat"]') as HTMLElement).focus();
    const event = press('f', { ctrlKey: true }, document);
    await nextTick();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search());
  });
});

describe('Escape', () => {
  it('clears a non-empty query first and closes only on an empty one', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    const wrapper = await open();
    await type('budget');
    press('Escape', {}, search());
    await nextTick();
    expect(search().value).toBe('');
    expect(wrapper.emitted('closed')).toBeUndefined();

    press('Escape', {}, search());
    await nextTick();
    expect(wrapper.emitted('closed')).toHaveLength(1);
  });

  it('plays the exit before it reports closed when motion is allowed', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const animate = vi.fn(() => ({ finished }) as unknown as Animation);
    stubAnimate(animate);
    const wrapper = await open();
    document.querySelector<HTMLElement>(`[aria-label="${t('settingsModal.close')}"]`)!.click();
    await nextTick();
    expect(modal().hasAttribute('data-leaving')).toBe(true);
    expect(animate).toHaveBeenCalledWith([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.98)' }], expect.objectContaining({ duration: 160 }));
    expect(wrapper.emitted('closed')).toBeUndefined();
    finish();
    await flush();
    expect(wrapper.emitted('closed')).toHaveLength(1);
  });

  it('reports closed even when the exit animation is cancelled', async () => {
    stubAnimate(() => {
      const finished = Promise.reject(new DOMException('cancelled', 'AbortError'));
      // The Web Animations spec marks a cancelled animation's finished promise as handled.
      finished.catch(() => undefined);
      return { finished } as unknown as Animation;
    });
    const wrapper = await open();
    document.querySelector<HTMLElement>(`[aria-label="${t('settingsModal.close')}"]`)!.click();
    await flush();
    expect(wrapper.emitted('closed')).toHaveLength(1);
  });

  it('leaves Escape to a text field holding an edit, which reverts it', async () => {
    useSettingsStore().setBudgetLimit(5);
    const wrapper = await open(NO_HOST_SETTINGS, 'workspace');
    const input = row('damocles.maxBudgetUsd')!.querySelector('input')!;
    input.value = '9';
    input.dispatchEvent(new Event('input'));
    press('Escape', {}, input);
    await nextTick();
    expect(input.value).toBe('5');
    expect(wrapper.emitted('closed')).toBeUndefined();
    expect(modal().hasAttribute('data-leaving')).toBe(false);
  });
});

describe('controls write their messages', () => {
  it('a switch writes the default YOLO setting', async () => {
    await open(NO_HOST_SETTINGS, 'defaults');
    row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[role="switch"]')!.click();
    expect(posted).toContainEqual({ type: 'setDefaultDangerouslySkipPermissions', enabled: true });
    expect(useSettingsStore().currentSettings.defaultDangerouslySkipPermissions).toBe(true);
  });

  describe("the default YOLO on a remote host's tab that refuses YOLO", () => {
    async function openRefused(allow: () => AllowHostYolo | undefined): Promise<void> {
      useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, bypassPermissions: false });
      // the desktop overlay provides the ask; a VS Code host never refuses YOLO
      const Host = defineComponent({
        setup() {
          provideAllowHostYolo(allow);
          return () => h(SettingsModal, { host: NO_HOST_SETTINGS, footer: { kind: 'settingsFiles' }, backdrop: 'blur', target: { section: 'defaults' }, chatHost: 'prod-1' });
        },
      });
      mounted.push(mount(Host, { attachTo: document.body, global: { plugins: [i18n] } }));
      await nextTick();
    }
    const yoloSwitch = (): HTMLElement => row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[role="switch"]')!;
    const note = (): HTMLElement | null => row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[data-testid="default-yolo-refused"]');
    const yoloWrites = (): WebviewToExtensionMessage[] => posted.filter((message) => message.type === 'setDefaultDangerouslySkipPermissions');

    it('says the host refuses it, asks hung from the switch, and writes the default only once allowed', async () => {
      const allow = vi.fn<AllowHostYolo>(async () => true);
      await openRefused(() => allow);
      expect(note()!.textContent!.trim()).toBe(t('settingsModal.rows.defaultYolo.refused', { host: 'prod-1' }));
      yoloSwitch().click();
      await flush();
      expect(allow).toHaveBeenCalledTimes(1);
      expect(Object.keys(allow.mock.calls[0]![0]).sort()).toEqual(['height', 'width', 'x', 'y']);
      expect(posted).toContainEqual({ type: 'setDefaultDangerouslySkipPermissions', enabled: true });
    });

    it('writes nothing when the user declines, and turns the default off without asking', async () => {
      const allow = vi.fn<AllowHostYolo>(async () => false);
      await openRefused(() => allow);
      yoloSwitch().click();
      await flush();
      expect(yoloWrites()).toEqual([]);
      useSettingsStore().setDefaultDangerouslySkipPermissions(true);
      await nextTick();
      expect(note()!.textContent).toContain(t('settingsModal.rows.defaultYolo.refusedOn', { host: 'prod-1' }));
      yoloSwitch().click();
      await flush();
      expect(allow).toHaveBeenCalledTimes(1);
      expect(posted).toContainEqual({ type: 'setDefaultDangerouslySkipPermissions', enabled: false });
    });

    it('writes nothing when the ask fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const allow = vi.fn<AllowHostYolo>(async () => {
        throw new Error('the overlay is unavailable');
      });
      await openRefused(() => allow);
      yoloSwitch().click();
      await flush();
      expect(allow).toHaveBeenCalledTimes(1);
      expect(yoloWrites()).toEqual([]);
      expect(yoloSwitch().getAttribute('aria-checked')).toBe('false');
      expect(yoloSwitch().hasAttribute('aria-disabled')).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('asks once while the question is open, keeping the switch focusable', async () => {
      let answer!: (allowed: boolean) => void;
      const allow = vi.fn<AllowHostYolo>(() => new Promise<boolean>((resolve) => (answer = resolve)));
      await openRefused(() => allow);
      yoloSwitch().focus();
      yoloSwitch().click();
      await flush();
      expect(yoloSwitch().getAttribute('aria-disabled')).toBe('true');
      expect(yoloSwitch().hasAttribute('disabled')).toBe(false);
      expect(document.activeElement).toBe(yoloSwitch());
      yoloSwitch().click();
      await flush();
      expect(allow).toHaveBeenCalledTimes(1);
      answer(true);
      await flush();
      expect(yoloWrites()).toEqual([{ type: 'setDefaultDangerouslySkipPermissions', enabled: true }]);
    });

    it('offers Allow YOLO on a default already on, which asks and changes no default', async () => {
      const allow = vi.fn<AllowHostYolo>(async () => true);
      await openRefused(() => allow);
      useSettingsStore().setDefaultDangerouslySkipPermissions(true);
      await nextTick();
      note()!.querySelector<HTMLElement>('[data-testid="default-yolo-allow"]')!.click();
      await flush();
      expect(allow).toHaveBeenCalledTimes(1);
      expect(yoloWrites()).toEqual([]);
    });

    it('says nothing once the host allows YOLO', async () => {
      await openRefused(() => vi.fn<AllowHostYolo>(async () => true));
      useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, bypassPermissions: true });
      await nextTick();
      expect(note()).toBeNull();
    });

    it('notes nothing and writes without asking where the desktop host cannot ask', async () => {
      await openRefused(() => undefined);
      expect(note()).toBeNull();
      yoloSwitch().click();
      await flush();
      expect(yoloWrites()).toEqual([{ type: 'setDefaultDangerouslySkipPermissions', enabled: true }]);
    });

    it('follows the ask the attached tab offers', async () => {
      const allow = vi.fn<AllowHostYolo>(async () => false);
      const offered = shallowRef<AllowHostYolo | undefined>(undefined);
      await openRefused(() => offered.value);
      expect(note()).toBeNull();
      offered.value = allow;
      await nextTick();
      expect(note()).not.toBeNull();
      yoloSwitch().click();
      await flush();
      expect(allow).toHaveBeenCalledTimes(1);
      offered.value = undefined;
      await nextTick();
      expect(note()).toBeNull();
    });
  });

  it('a segmented control writes cache warming', async () => {
    await open(NO_HOST_SETTINGS, 'application');
    // idle is the default, so the control writes the other mode
    const streaming = [...row('damocles.cacheWarming')!.querySelectorAll<HTMLElement>('button[aria-pressed]')].find((el) => el.textContent?.includes(t('settingsModal.cacheWarming.streaming')))!;
    streaming.click();
    expect(posted).toContainEqual({ type: 'setCacheWarming', mode: 'streaming' });
  });

  it('a select writes the default model', async () => {
    await open(NO_HOST_SETTINGS, 'defaults');
    const trigger = row('damocles.model')!.querySelector<HTMLElement>('button[role="combobox"]')!;
    press('Enter', {}, trigger);
    await flush();
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => !el.hasAttribute('data-state') || el.getAttribute('data-state') !== 'checked')!;
    press('Enter', {}, option);
    await flush();
    expect(posted.some((message) => message.type === 'setDefaultModel')).toBe(true);
  });

  it('the chat model row sends a pick of the model it already shows, which withdraws an earlier refused pick in core', async () => {
    useSettingsStore().setModelState('claude-opus-5-5', 'claude-opus-5-5');
    await open(NO_HOST_SETTINGS, 'chat');
    const trigger = row('model')!.querySelector<HTMLElement>('button[role="combobox"]')!;
    press('Enter', {}, trigger);
    await flush();
    const current = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.getAttribute('data-state') === 'checked')!;
    press('Enter', {}, current);
    await flush();
    expect(posted).toContainEqual({ type: 'setActiveModel', model: 'claude-opus-5-5' });
  });

  it('a slider saves on release, not on every input event', async () => {
    useSettingsStore().updateAutoCompactConfig({ enabled: true, triggerPercent: 80 });
    await open(NO_HOST_SETTINGS, 'workspace');
    const range = row('damocles.autoCompact.triggerPercent')!.querySelector<HTMLInputElement>('input[type="range"]')!;
    range.value = '70';
    range.dispatchEvent(new Event('input'));
    await nextTick();
    expect(row('damocles.autoCompact.triggerPercent')!.querySelector('output')!.textContent).toBe('70%');
    expect(posted.filter((message) => message.type === 'setAutoCompact')).toHaveLength(0);
    range.dispatchEvent(new Event('change'));
    expect(posted).toContainEqual({ type: 'setAutoCompact', config: { enabled: true, triggerPercent: 70 } });
  });

  it('a text input saves on Enter and shows an inline error for invalid input', async () => {
    await open(NO_HOST_SETTINGS, 'workspace');
    const input = row('damocles.maxBudgetUsd')!.querySelector('input')!;
    input.value = 'abc';
    input.dispatchEvent(new Event('input'));
    press('Enter', {}, input);
    await nextTick();
    expect(row('damocles.maxBudgetUsd')!.querySelector('[data-testid="setting-invalid"]')).not.toBeNull();
    expect(posted.filter((message) => message.type === 'setBudgetLimit')).toHaveLength(0);

    input.value = '2.50';
    input.dispatchEvent(new Event('input'));
    press('Enter', {}, input);
    expect(posted).toContainEqual({ type: 'setBudgetLimit', budgetUsd: 2.5 });
  });

  it('disables the Workspace rows in a folder core cannot write, and offers the chat\'s trust action', async () => {
    useSettingsStore().setWorkspaceWritable(false);
    await open(NO_HOST_SETTINGS, 'workspace');
    expect(row('damocles.maxBudgetUsd')!.querySelector('input')!.disabled).toBe(true);
    expect(row('damocles.taskBudget')!.querySelector('input')!.disabled).toBe(true);
    expect(row('damocles.autoCompact')!.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
    expect(row('damocles.subagents.maxConcurrent')!.querySelector('input')!.disabled).toBe(true);
    for (const notice of NOTICE_KINDS) expect(row(`damocles.notices.${notice}`)!.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
    const notice = document.querySelector<HTMLElement>('[data-testid="settings-workspace-untrusted"]')!;
    expect(notice.textContent).toContain(t('settingsModal.workspaceUntrusted'));
    notice.querySelector('button')!.click();
    expect(posted).toContainEqual({ type: 'setProjectTrusted' });
  });

  it('points the desktop modal, which may not send the trust request, at the Projects list', async () => {
    const store = useSettingsStore();
    store.setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, settingsInPanel: false });
    store.setWorkspaceWritable(false);
    await open(NO_HOST_SETTINGS, 'workspace');
    const notice = document.querySelector<HTMLElement>('[data-testid="settings-workspace-untrusted"]')!;
    expect(notice.textContent).toContain(t('settingsModal.workspaceUntrustedProjects'));
    expect(notice.querySelector('button')).toBeNull();
  });

  it('an account row opens its sub-page, whose sign-in panel has a password field', async () => {
    signOutEverywhere();
    await open(NO_HOST_SETTINGS);
    document.querySelector<HTMLElement>('[data-testid="settings-nav-accounts"]')!.click();
    await nextTick();
    const button = row('account-deepseek')!.querySelector<HTMLElement>('.sm-account button')!;
    expect(button.hasAttribute('aria-expanded')).toBe(false);
    button.click();
    await nextTick();
    // a provider with no key opens with "Sign-in and key" shown
    const panel = document.querySelector<HTMLElement>('[data-testid="builtin-auth-deepseek"]')!;
    expect(panel.querySelector('[data-testid="builtin-auth-toggle"]')!.getAttribute('aria-expanded')).toBe('true');
    expect(panel.querySelector<HTMLInputElement>('input')!.type).toBe('password');
    expect(document.activeElement?.tagName).toBe('H3');
  });
});

describe('save feedback', () => {
  it('names the scope a confirmed write landed in, with the file in its title', async () => {
    await open(NO_HOST_SETTINGS, 'defaults');
    row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[role="switch"]')!.click();
    settingsViewHandlers.settingWriteResult({ type: 'settingWriteResult', key: 'damocles.dangerouslySkipPermissions', ok: true, scope: 'user', file: '/home/u/.damocles/settings.json' }, context());
    await nextTick();
    const saved = row('damocles.dangerouslySkipPermissions')!.querySelector('[data-testid="setting-saved"]')!;
    expect(saved.textContent).toContain(t('settingsModal.savedTo', { file: t('settingsModal.scopeFile.user') }));
    expect(saved.getAttribute('title')).toBe('/home/u/.damocles/settings.json');
    expect(saved.closest('[aria-live="polite"]')).not.toBeNull();
  });

  it('reverts the control and shows the error when the write fails', async () => {
    await open(NO_HOST_SETTINGS, 'defaults');
    const toggle = row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[role="switch"]')!;
    toggle.click();
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    settingsViewHandlers.settingWriteResult({ type: 'settingWriteResult', key: 'damocles.dangerouslySkipPermissions', ok: false, error: { message: 'EACCES' } }, context());
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(row('damocles.dangerouslySkipPermissions')!.querySelector('[data-testid="setting-error"]')!.textContent).toContain('EACCES');
  });

  it("renders a failed write's reason in the language the view switches to", async () => {
    const coreText = { message: 'Could not open file: {0}', args: ['settings.json'] };
    await open(NO_HOST_SETTINGS, 'defaults');
    const toggle = row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[role="switch"]')!;
    toggle.click();
    await nextTick();
    settingsViewHandlers.settingWriteResult({ type: 'settingWriteResult', key: 'damocles.dangerouslySkipPermissions', ok: false, error: coreText }, context());
    await nextTick();
    const error = (): string | null | undefined => row('damocles.dangerouslySkipPermissions')!.querySelector('[data-testid="setting-error"]')?.textContent?.trim();
    expect(error()).toBe('Could not open file: settings.json');

    try {
      await applyLocale('el');
      await nextTick();
      expect(error()).toBe(inGreek(coreText));
    } finally {
      await applyLocale('en');
    }
  });

  it('settles two quick writes to one key in order, keeping the confirmed value when the second fails', async () => {
    await open(NO_HOST_SETTINGS, 'defaults');
    const toggle = row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[role="switch"]')!;
    toggle.click();
    await nextTick();
    toggle.click();
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    const ctx = context();
    settingsViewHandlers.settingWriteResult({ type: 'settingWriteResult', key: 'damocles.dangerouslySkipPermissions', ok: true, scope: 'user', file: '/home/u/.damocles/settings.json' }, ctx);
    settingsViewHandlers.settingWriteResult({ type: 'settingWriteResult', key: 'damocles.dangerouslySkipPermissions', ok: false, error: { message: 'EACCES' } }, ctx);
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('when the first of two quick writes fails, the second decides, and both failing restores the value before them', async () => {
    await open(NO_HOST_SETTINGS, 'defaults');
    const toggle = row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[role="switch"]')!;
    toggle.click();
    await nextTick();
    toggle.click();
    await nextTick();
    const fail = { type: 'settingWriteResult', key: 'damocles.dangerouslySkipPermissions', ok: false, error: { message: 'EACCES' } } as const;
    settingsViewHandlers.settingWriteResult(fail, context());
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    settingsViewHandlers.settingWriteResult(fail, context());
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(useSettingsStore().currentSettings.defaultDangerouslySkipPermissions).toBe(false);
  });

  it('names a project file that supplies a value in the source badge', async () => {
    const store = useSettingsStore();
    store.updateSettings(store.currentSettings, { 'damocles.maxBudgetUsd': { scope: 'local', path: '/w/a/.damocles/settings.local.json', value: 4 } });
    await open(NO_HOST_SETTINGS, 'workspace');
    expect(row('damocles.maxBudgetUsd')!.querySelector('[data-testid="setting-source"]')!.textContent).toContain('.damocles/settings.local.json');
  });
});

describe('VS Code host rows', () => {
  it('switches the chat panel language at once and stores the choice through the extension', async () => {
    const before = i18n.global.locale.value;
    initLocaleMessaging((message) => void posted.push(message));
    try {
      await open(PANEL_HOST_SETTINGS, 'application');
      await vi.waitFor(() => expect(row('chat-panel-language')).not.toBeNull());
      const greek = [...row('chat-panel-language')!.querySelectorAll<HTMLElement>('button[aria-pressed]')].find((el) => el.textContent?.includes('Ελληνικά'))!;
      greek.click();
      await nextTick();
      expect(i18n.global.locale.value).toBe('el');
      expect(posted).toContainEqual({ type: 'setLanguagePreference', locale: 'el' });
    } finally {
      i18n.global.locale.value = before;
    }
  });
});

const DESKTOP_CAPABILITIES = { ...VSCODE_HOST_CAPABILITIES, voice: false, hostSpeechExtensions: false, hostSettingsEditor: false, settingsSources: true, monaco: true, ideContext: false, settingsInPanel: false } as const;

describe('shared controls', () => {
  it('draws the nav pill and the segmented thumb with the shared sliding indicator', async () => {
    await open(NO_HOST_SETTINGS, 'application');
    expect(document.querySelector('[role="tablist"] [data-testid="sliding-indicator"]')).not.toBeNull();
    expect(row('damocles.cacheWarming')!.querySelector('[data-testid="sliding-indicator"]')).not.toBeNull();
  });

  it('renders each settings switch as the shared switch', async () => {
    await open(NO_HOST_SETTINGS, 'defaults');
    const toggle = row('damocles.dangerouslySkipPermissions')!.querySelector<HTMLElement>('[role="switch"]')!;
    expect(toggle.getAttribute('data-state')).toBe('unchecked');
    expect(toggle.getAttribute('aria-label')).toBe(t('settingsModal.rows.defaultYolo.label'));
  });
});

describe('subagent, notice and source rows', () => {
  it('the subagent slider saves its whole number on release, not while dragging, within 1 to 16', async () => {
    await open(NO_HOST_SETTINGS, 'workspace');
    const range = row('damocles.subagents.maxConcurrent')!.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect([range.min, range.max, range.value]).toEqual(['1', '16', '4']);
    range.value = '9';
    range.dispatchEvent(new Event('input'));
    await nextTick();
    expect(posted.filter((m) => m.type === 'setSubagentsMaxConcurrent')).toEqual([]);
    range.dispatchEvent(new Event('change'));
    expect(posted).toContainEqual({ type: 'setSubagentsMaxConcurrent', count: 9 });
    expect(useSettingsStore().currentSettings.subagentsMaxConcurrent).toBe(9);
  });

  it('the four notice switches each write their own notice', async () => {
    await open(NO_HOST_SETTINGS, 'workspace');
    for (const notice of NOTICE_KINDS) row(`damocles.notices.${notice}`)!.querySelector<HTMLElement>('[role="switch"]')!.click();
    expect(posted.filter((m) => m.type === 'setNoticeEnabled')).toEqual([
      { type: 'setNoticeEnabled', notice: 'cacheMisses', enabled: true },
      { type: 'setNoticeEnabled', notice: 'cacheWarming', enabled: true },
      { type: 'setNoticeEnabled', notice: 'compactionCosts', enabled: true },
      { type: 'setNoticeEnabled', notice: 'reasoningDrops', enabled: false },
    ]);
    expect(useSettingsStore().currentSettings.notices).toEqual({ cacheMisses: true, cacheWarming: true, compactionCosts: true, reasoningDrops: false });
  });

  it('the preferred source segment writes the precedence it shows', async () => {
    await open(NO_HOST_SETTINGS, 'application');
    const codex = [...row('damocles.assetSourcePrecedence')!.querySelectorAll<HTMLElement>('button[aria-pressed]')].find((el) => el.textContent?.includes('.codex'))!;
    codex.click();
    expect(posted).toContainEqual({ type: 'setAssetSourcePrecedence', precedence: 'codex' });
    expect(useSettingsStore().currentSettings.assetSourcePrecedence).toBe('codex');
  });
});

describe('integration sub-rows', () => {
  function groups(memory: boolean, browser: boolean): void {
    useSettingsStore().setToolsSnapshot({
      groups: [
        { group: 'memory', enabled: memory, available: true },
        { group: 'browser', enabled: browser, available: true },
      ],
      tools: [],
    });
  }

  it('shows the memory and browser rows only while their feature is on', async () => {
    groups(true, false);
    await open(NO_HOST_SETTINGS, 'integrations');
    expect(row('damocles.memory.autoExtract.enabled')).not.toBeNull();
    expect(row('damocles.memory.profile.enabled')).not.toBeNull();
    expect(row('damocles.memory.rerank.injectMode')).not.toBeNull();
    expect(row('damocles.browser.headless')).toBeNull();

    groups(false, true);
    await nextTick();
    expect(row('damocles.memory.autoExtract.enabled')).toBeNull();
    expect(row('damocles.memory.profile.enabled')).toBeNull();
    expect(row('damocles.memory.rerank.injectMode')).toBeNull();
    expect(row('damocles.browser.headless')).not.toBeNull();
  });

  it('each switch writes its own setting', async () => {
    groups(true, true);
    await open(NO_HOST_SETTINGS, 'integrations');
    row('damocles.memory.autoExtract.enabled')!.querySelector<HTMLElement>('[role="switch"]')!.click();
    row('damocles.memory.profile.enabled')!.querySelector<HTMLElement>('[role="switch"]')!.click();
    row('damocles.memory.rerank.injectMode')!.querySelector<HTMLElement>('[role="switch"]')!.click();
    row('damocles.browser.headless')!.querySelector<HTMLElement>('[role="switch"]')!.click();
    expect(posted).toContainEqual({ type: 'setMemoryAutoExtract', enabled: false });
    expect(posted).toContainEqual({ type: 'setMemoryProfile', enabled: false });
    expect(posted).toContainEqual({ type: 'setMemoryInjectRerank', enabled: true });
    expect(posted).toContainEqual({ type: 'setBrowserHeadless', headless: false });
  });

  it('shows the folder upload caps beside the headless row only while the browser is on', async () => {
    groups(false, false);
    await open(NO_HOST_SETTINGS, 'integrations');
    expect(row('damocles.browser.uploadFolderMaxEntries')).toBeNull();
    expect(row('damocles.browser.uploadFolderMaxSize')).toBeNull();

    groups(false, true);
    await nextTick();
    expect(row('damocles.browser.uploadFolderMaxEntries')!.querySelector('input')!.value).toBe('10000');
    expect(row('damocles.browser.uploadFolderMaxSize')!.querySelector('input')!.value).toBe('500');
  });

  it('each folder upload cap saves a whole number in its range on Enter, and shows an inline error otherwise', async () => {
    groups(false, true);
    await open(NO_HOST_SETTINGS, 'integrations');
    const enter = async (id: string, text: string): Promise<void> => {
      const input = row(id)!.querySelector('input')!;
      input.value = text;
      input.dispatchEvent(new Event('input'));
      press('Enter', {}, input);
      await nextTick();
    };
    await enter('damocles.browser.uploadFolderMaxEntries', '100001');
    await enter('damocles.browser.uploadFolderMaxSize', '0');
    expect(row('damocles.browser.uploadFolderMaxEntries')!.querySelector('[data-testid="setting-invalid"]')!.textContent).toContain('100000');
    expect(row('damocles.browser.uploadFolderMaxSize')!.querySelector('[data-testid="setting-invalid"]')!.textContent).toContain('10240');
    expect(posted.filter((m) => m.type === 'setBrowserUploadFolderMaxEntries' || m.type === 'setBrowserUploadFolderMaxSize')).toEqual([]);

    await enter('damocles.browser.uploadFolderMaxEntries', '25000');
    await enter('damocles.browser.uploadFolderMaxSize', '2048');
    expect(posted).toContainEqual({ type: 'setBrowserUploadFolderMaxEntries', count: 25000 });
    expect(posted).toContainEqual({ type: 'setBrowserUploadFolderMaxSize', mebibytes: 2048 });
    expect(useSettingsStore().currentSettings.browserUploadFolderMaxEntries).toBe(25000);
    expect(useSettingsStore().currentSettings.browserUploadFolderMaxSize).toBe(2048);
  });

  it('the design mode switch shows once core lists the group and toggles its tool group', async () => {
    groups(false, false);
    await open(NO_HOST_SETTINGS, 'integrations');
    expect(row('damocles.design.enabled')).toBeNull();

    useSettingsStore().setToolsSnapshot({ groups: [{ group: 'design', enabled: false, available: true }], tools: [] });
    await nextTick();
    row('damocles.design.enabled')!.querySelector<HTMLElement>('[role="switch"]')!.click();
    expect(posted).toContainEqual({ type: 'toggleToolGroup', group: 'design', enabled: true });
  });
});

describe('auto-compact rows', () => {
  it('shows the setting\'s Saved hint and source badge on its own row only, and the slider\'s chip names its field', async () => {
    const store = useSettingsStore();
    store.updateAutoCompactConfig({ enabled: true, triggerPercent: 80 });
    store.updateSettings(store.currentSettings, { 'damocles.autoCompact': { scope: 'local', path: '/w/a/.damocles/settings.local.json', value: { enabled: true } } });
    await open(NO_HOST_SETTINGS, 'workspace');
    const setting = row('damocles.autoCompact')!;
    const slider = row('damocles.autoCompact.triggerPercent')!;
    const chip = (el: HTMLElement): string => el.querySelector('.sm-badge:not(.sm-badge-file)')!.textContent!.trim();
    expect(chip(setting)).toBe('damocles.autoCompact');
    expect(chip(slider)).toBe('damocles.autoCompact.triggerPercent');
    expect(setting.querySelector('[data-testid="setting-source"]')).not.toBeNull();
    expect(slider.querySelector('[data-testid="setting-source"]')).toBeNull();

    const range = slider.querySelector<HTMLInputElement>('input[type="range"]')!;
    range.value = '70';
    range.dispatchEvent(new Event('input'));
    range.dispatchEvent(new Event('change'));
    settingsViewHandlers.settingWriteResult({ type: 'settingWriteResult', key: 'damocles.autoCompact', ok: true, scope: 'local', file: '/w/a/.damocles/settings.local.json' }, context());
    await nextTick();
    expect(setting.querySelector('[data-testid="setting-saved"]')).not.toBeNull();
    expect(slider.querySelector('[data-testid="setting-saved"]')).toBeNull();
  });
});

describe('values from settings files', () => {
  const PROJECT = '/w/a/.damocles/settings.json';

  it('lists in Workspace each file value no shown row writes, with its value and file, and opens the file as the footer does', async () => {
    const store = useSettingsStore();
    store.setHostCapabilities(DESKTOP_CAPABILITIES);
    store.updateSettings(store.currentSettings, {
      'damocles.maxIndexedFiles': { scope: 'project', path: PROJECT, value: 7000 },
      'damocles.maxBudgetUsd': { scope: 'local', path: '/w/a/.damocles/settings.local.json', value: 3 },
      'damocles.voice.mode': { scope: 'project', path: PROJECT, value: 'wake-word' },
    });
    const wrapper = await open(NO_HOST_SETTINGS, 'workspace', 'settingsFiles');
    const entries = [...document.querySelectorAll<HTMLElement>('[data-testid="settings-file-value"]')];
    // Voice has rows, but its section is hidden on a host without a voice path.
    expect(entries.map((entry) => entry.dataset['key'])).toEqual(['damocles.maxIndexedFiles', 'damocles.voice.mode']);
    expect(entries[0]!.textContent).toContain('7000');
    expect(entries[1]!.textContent).toContain('"wake-word"');
    expect(entries[0]!.querySelector('[data-testid="setting-source"]')!.textContent).toContain('.damocles/settings.json');
    expect(row('damocles.maxBudgetUsd')!.querySelector('[data-testid="setting-source"]')).not.toBeNull();

    const openFile = entries[0]!.querySelector<HTMLButtonElement>('button')!;
    expect(openFile.textContent).toContain(t('settingsModal.fileValues.open'));
    expect(openFile.textContent).toContain(PROJECT);
    openFile.click();
    expect(wrapper.emitted('editSettingsFile')).toEqual([['project']]);
  });

  it('shows no list when every file value has a row, nor while a search runs', async () => {
    const store = useSettingsStore();
    store.setHostCapabilities(DESKTOP_CAPABILITIES);
    store.updateSettings(store.currentSettings, { 'damocles.maxBudgetUsd': { scope: 'local', path: '/w/a/.damocles/settings.local.json', value: 3 } });
    await open(NO_HOST_SETTINGS, 'workspace');
    expect(document.querySelector('[data-testid="settings-file-values"]')).toBeNull();

    store.updateSettings(store.currentSettings, { 'damocles.maxIndexedFiles': { scope: 'project', path: PROJECT, value: 7000 } });
    await nextTick();
    expect(document.querySelector('[data-testid="settings-file-values"]')).not.toBeNull();
    await type('budget');
    expect(document.querySelector('[data-testid="settings-file-values"]')).toBeNull();
  });
});

describe('Edit settings.json menu', () => {
  const footer = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="settings-footer"]')!;
  const item = (scope: string): HTMLElement => document.querySelector<HTMLElement>(`[data-testid="settings-edit-json-${scope}"]`)!;

  async function openMenu(): Promise<void> {
    footer().focus();
    press('Enter', {}, footer());
    await flush();
  }

  function availability(project: 'available' | 'untrusted', local: 'available' | 'noProject'): void {
    settingsViewHandlers.settingsFileAvailability({
      type: 'settingsFileAvailability',
      files: {
        user: { available: true },
        project: project === 'available' ? { available: true } : { available: false, reason: 'untrusted' },
        local: local === 'available' ? { available: true } : { available: false, reason: 'noProject' },
      },
    }, context());
  }

  beforeEach(() => useSettingsStore().setHostCapabilities(DESKTOP_CAPABILITIES));

  it('disables a file the host says does not apply, with its reason, and enables it again on the next update', async () => {
    availability('untrusted', 'noProject');
    await open(NO_HOST_SETTINGS, 'chat', 'settingsFiles');
    await openMenu();
    expect(item('project').getAttribute('aria-disabled') === 'true').toBe(true);
    expect(item('project').textContent).toContain(t('settings.jsonFiles.untrusted'));
    expect(item('local').textContent).toContain(t('settings.jsonFiles.noProject'));
    expect(item('user').getAttribute('aria-disabled') === 'true').toBe(false);

    availability('available', 'available');
    await nextTick();
    expect(item('project').getAttribute('aria-disabled') === 'true').toBe(false);
    expect(item('project').textContent).not.toContain(t('settings.jsonFiles.untrusted'));
  });

  it('dims an unavailable file\'s label but never its reason, so the reason keeps its contrast', async () => {
    availability('untrusted', 'noProject');
    await open(NO_HOST_SETTINGS, 'chat', 'settingsFiles');
    await openMenu();
    const reason = item('project').querySelector('.sm-option-hint')!;
    // Every class from the reason up to its menu item: none may lower the opacity the reason is drawn at.
    const dimming: string[] = [];
    for (let node: Element | null = reason; node && node.getAttribute('role') !== 'menu'; node = node.parentElement) {
      dimming.push(...[...node.classList].filter((name) => /^(data-disabled:)?opacity-(?!100\b)/.test(name)));
    }
    expect(dimming).toEqual([]);
    expect(item('project').querySelector('.sm-option-text > span:not(.sm-option-hint)')?.classList.contains('opacity-50')).toBe(true);
    expect(item('user').querySelector('.sm-option-text > span')?.classList.contains('opacity-50')).toBe(false);
  });

  it('moves with the arrow keys and by type-ahead, and opens the chosen file', async () => {
    availability('available', 'available');
    const wrapper = await open(NO_HOST_SETTINGS, 'chat', 'settingsFiles');
    await openMenu();
    expect(document.activeElement).toBe(item('user'));
    press('ArrowDown');
    await nextTick();
    expect(document.activeElement).toBe(item('project'));
    press('e');
    await nextTick();
    expect(document.activeElement).toBe(item('local'));
    press('Enter');
    await flush();
    expect(wrapper.emitted('editSettingsFile')).toEqual([['local']]);
  });

  it('closes on a press outside it', async () => {
    availability('available', 'available');
    await open(NO_HOST_SETTINGS, 'chat', 'settingsFiles');
    await openMenu();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    // reka listens for an outside press only from the task after the menu opens.
    await flush();
    document.querySelector<HTMLElement>('.sm-title')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    await flush();
    await flush();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});

describe('image generation', () => {
  const IMAGE = { enabled: false, model: 'a/img', imageModels: [{ id: 'a/img', name: 'Image A' }, { id: 'b/img', name: 'Image B' }], openRouterConfigured: true };

  it('shows its rows only once core sends the settings, without asking for them itself', async () => {
    await open(NO_HOST_SETTINGS, 'integrations');
    expect(row('damocles.imageGeneration.enabled')).toBeNull();
    expect(row('damocles.imageGeneration.model')).toBeNull();
    settingsViewHandlers.imageGenerationSettings({ type: 'imageGenerationSettings', settings: IMAGE }, context());
    await nextTick();
    expect(row('damocles.imageGeneration.enabled')).not.toBeNull();
    expect(row('damocles.imageGeneration.model')).not.toBeNull();
    expect(posted).toEqual([{ type: 'requestSettingsState' }]);
  });

  it('posts the model chosen with the keyboard', async () => {
    useSettingsStore().setImageGeneration(IMAGE);
    await open(NO_HOST_SETTINGS, 'integrations');
    const trigger = row('damocles.imageGeneration.model')!.querySelector<HTMLElement>('button[role="combobox"]')!;
    trigger.focus();
    press('Enter', {}, trigger);
    await flush();
    press('ArrowDown');
    await flush();
    press('Enter');
    await flush();
    expect(posted).toContainEqual({ type: 'setImageGenerationModel', model: 'b/img' });
  });

  it('names a model the catalog lacks and says when an OpenRouter key is needed', async () => {
    useSettingsStore().setImageGeneration({ ...IMAGE, model: 'gone/img', openRouterConfigured: false });
    await open(NO_HOST_SETTINGS, 'integrations');
    expect(row('damocles.imageGeneration.model')!.textContent).toContain(t('settings.imageGeneration.unknownModel', { model: 'gone/img' }));
    expect(row('damocles.imageGeneration.enabled')!.textContent).toContain(t('settingsModal.imageNeedsKey'));
  });

  it('lists the models under their providers, and says when the chosen model\'s provider has no key or sign-in', async () => {
    useSettingsStore().setImageGeneration({
      enabled: true,
      model: 'radius/flux-3-image',
      imageModels: [
        { id: 'openrouter/google/gemini-image', name: 'Gemini Image', provider: 'openrouter', providerName: 'OpenRouter' },
        { id: 'radius/flux-3-image', name: 'FLUX 3 Image', provider: 'radius', providerName: 'Radius' },
      ],
      openRouterConfigured: true,
      radiusConfigured: false,
    });
    await open(NO_HOST_SETTINGS, 'integrations');
    expect(row('damocles.imageGeneration.enabled')!.textContent).toContain(t('settingsModal.imageNeedsProviderKey', { provider: 'Radius' }));
    const trigger = row('damocles.imageGeneration.model')!.querySelector<HTMLElement>('button[role="combobox"]')!;
    trigger.focus();
    press('Enter', {}, trigger);
    await flush();
    expect([...document.querySelectorAll('[data-testid="setting-select-group"]')].map((group) => group.textContent?.trim())).toEqual(['OpenRouter', 'Radius']);
  });
});

describe('workspace folder rows', () => {
  const A: WorkspaceFolderInfo = { key: '/w/a', name: 'a', label: 'alpha', path: '/w/a' };
  const B: WorkspaceFolderInfo = { key: '/w/b', name: 'b', label: 'beta', path: '/w/b' };
  const folderSelect = (): HTMLButtonElement => row('workspace-folder')!.querySelector<HTMLButtonElement>('button[role="combobox"]')!;

  it('hides the chat folder row with no folder, and with one folder disables it and hides the default folder row', async () => {
    await open();
    expect(row('workspace-folder')).toBeNull();
    mounted.pop()!.unmount();

    useSettingsStore().setWorkspaceFolders([A], A.key, A.key);
    await open();
    expect(folderSelect().disabled).toBe(true);
    document.querySelector<HTMLElement>('[data-testid="settings-nav-defaults"]')!.click();
    await nextTick();
    expect(row('default-workspace-folder')).toBeNull();
  });

  it('keeps showing the old folder until core confirms the switch, and allows no second switch meanwhile', async () => {
    const store = useSettingsStore();
    store.setWorkspaceFolders([A, B], A.key, A.key);
    await open();
    folderSelect().focus();
    press('Enter', {}, folderSelect());
    await flush();
    press('ArrowDown');
    await flush();
    press('Enter');
    await flush();
    expect(posted).toContainEqual({ type: 'setPanelWorkspaceFolder', folderKey: B.key });
    expect(folderSelect().textContent).toContain('alpha');
    expect(folderSelect().disabled).toBe(true);
    store.requestPanelWorkspaceFolder(A.key);
    expect(posted.filter((message) => message.type === 'setPanelWorkspaceFolder')).toHaveLength(1);

    settingsViewHandlers.workspaceFolderUpdate({ type: 'workspaceFolderUpdate', folders: [A, B], panelFolderKey: B.key, defaultFolderKey: A.key }, context());
    await nextTick();
    expect(folderSelect().textContent).toContain('beta');
    expect(folderSelect().disabled).toBe(false);
  });
});

describe('Models & accounts model and effort rows', () => {
  const PAIRS = [
    { name: 'Background', id: 'damocles.background.model', model: 'Background model', effort: 'Background reasoning effort', modelMessage: 'setBackgroundModel', effortMessage: 'setBackgroundEffort', modelKey: 'damocles.background.model' },
    { name: 'Explore', id: 'damocles.explore.model', model: 'Explore model', effort: 'Explore reasoning effort', modelMessage: 'setExploreModel', effortMessage: 'setExploreEffort', modelKey: 'damocles.explore.model' },
    { name: 'Memory judge', id: 'damocles.memory.judge', model: 'Memory judge', effort: 'Memory judge reasoning effort', modelMessage: 'setMemoryJudge', effortMessage: 'setMemoryJudgeEffort', modelKey: 'damocles.memory.judge' },
  ] as const;
  type Pair = (typeof PAIRS)[number];

  function setPair(pair: Pair, model: string, effort: EffortLevel | null): void {
    const store = useSettingsStore();
    if (pair.name === 'Background') store.setBackgroundSettings({ model, effort });
    else if (pair.name === 'Explore') store.setExploreSettings({ model, effort });
    else store.setJudgeSettings({ choice: model, effort });
  }

  function readPair(pair: Pair): { model: string; effort: EffortLevel | null } {
    const settings = useSettingsStore().currentSettings;
    if (pair.name === 'Background') return { ...settings.background };
    if (pair.name === 'Explore') return { ...settings.explore };
    return { model: settings.judge.choice, effort: settings.judge.effort };
  }

  function signInEverywhere(): void {
    const store = useSettingsStore();
    store.setClaudeAuthMode('apikey');
    store.setOpenAIAuthStatus({ chatgpt: { signedIn: true }, codex: { signedIn: false }, apikey: { configured: false } }, false);
    for (const provider of KEY_PROVIDER_IDS) store.setKeyProviderStatus(provider, { configured: true, external: null, signedIn: false, preferApiKey: false });
  }

  const trigger = (rowId: string, label: string): HTMLElement => row(rowId)!.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!;
  const optionLabel = (el: HTMLElement): string => el.querySelector('.sm-option-text > span')!.textContent!.trim();
  const listed = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  const option = (label: string): HTMLElement => listed().find((el) => optionLabel(el) === label)!;

  async function openSelect(rowId: string, label: string): Promise<void> {
    const button = trigger(rowId, label);
    button.focus();
    press('Enter', {}, button);
    await flush();
  }

  async function choose(rowId: string, label: string, choice: string): Promise<void> {
    await openSelect(rowId, label);
    press('Enter', {}, option(choice));
    await flush();
  }

  it.each(PAIRS)('$name: a model change clears an effort the new model lacks and keeps one it takes', async (pair) => {
    signInEverywhere();
    setPair(pair, 'claude-sonnet-5-5', 'xhigh');
    await open(NO_HOST_SETTINGS, 'accounts');
    await choose(pair.id, pair.model, 'Step 5 Preview');
    expect(readPair(pair)).toEqual({ model: 'step-5-preview', effort: null });
    expect(posted.filter((message) => message.type === pair.effortMessage)).toEqual([]);

    await choose(pair.id, pair.effort, t('settingsModal.effort.high'));
    expect(readPair(pair)).toEqual({ model: 'step-5-preview', effort: 'high' });
    await choose(pair.id, pair.model, 'Sonnet 5.5');
    expect(readPair(pair)).toEqual({ model: 'claude-sonnet-5-5', effort: 'high' });
    expect(trigger(pair.id, pair.effort).textContent).toContain(t('settingsModal.effort.high'));
    expect(posted.filter((message) => message.type === pair.modelMessage)).toHaveLength(2);
  });

  // A user model has no sign-in row, so only core's unavailable mark disables it.
  it.each(PAIRS)('$name: lists a user model with nothing signed in, offers its effort levels and posts its value', async (pair) => {
    signOutEverywhere();
    const store = useSettingsStore();
    store.setAvailableModels([...DEFAULT_MODELS, USER_QWEN, { ...USER_QWEN, value: 'lmstudio/gone', displayName: 'Gone', unavailable: { reason: 'endpoint-host-offline' }, unavailableDetail: { host: 'gpu-box' } }]);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect(pair.id, pair.model);
    expect(option('Qwen3 32B').getAttribute('aria-disabled')).toBeNull();
    expect(option('Gone').getAttribute('aria-disabled')).toBe('true');
    expect(option('Sonnet 5.5').getAttribute('aria-disabled')).toBe('true');
    press('Enter', {}, option('Qwen3 32B'));
    await flush();
    expect(readPair(pair)).toEqual({ model: USER_QWEN.value, effort: null });
    expect(posted.filter((message) => message.type === pair.modelMessage).at(-1)).toMatchObject(pair.name === 'Memory judge' ? { judge: USER_QWEN.value } : { model: USER_QWEN.value });
    await openSelect(pair.id, pair.effort);
    expect(listed().map(optionLabel).slice(1)).toEqual([t('settingsModal.effort.low'), t('settingsModal.effort.high')]);
  });

  // A hand-edited file can hold `none`, which these settings refuse even for a model that takes it in a chat.
  it.each(PAIRS)('$name: a model change drops a None effort, even for a model whose chat effort takes it', async (pair) => {
    signInEverywhere();
    setPair(pair, 'claude-sonnet-5-5', 'none');
    await open(NO_HOST_SETTINGS, 'accounts');
    await choose(pair.id, pair.model, 'GPT-6 Luna');
    expect(readPair(pair)).toEqual({ model: 'gpt-6-luna', effort: null });
  });

  it.each(PAIRS)('$name: a failed model write puts back only the fields it changed', async (pair) => {
    signInEverywhere();
    setPair(pair, 'claude-sonnet-5-5', 'high');
    await open(NO_HOST_SETTINGS, 'accounts');
    await choose(pair.id, pair.model, 'Step 5 Preview');
    await choose(pair.id, pair.effort, t('settingsModal.effort.low'));
    settingsViewHandlers.settingWriteResult({ type: 'settingWriteResult', key: pair.modelKey, ok: false, error: { message: 'EACCES' } }, context());
    await nextTick();
    expect(readPair(pair)).toEqual({ model: 'claude-sonnet-5-5', effort: 'low' });

    setPair(pair, 'claude-sonnet-5-5', 'xhigh');
    await choose(pair.id, pair.model, 'Step 5 Preview');
    settingsViewHandlers.settingWriteResult({ type: 'settingWriteResult', key: pair.modelKey, ok: false, error: { message: 'EACCES' } }, context());
    await nextTick();
    expect(readPair(pair)).toEqual({ model: 'claude-sonnet-5-5', effort: 'xhigh' });
  });

  it.each(PAIRS)('$name: a model whose provider is signed out is listed disabled with the reason, and shows it when selected', async (pair) => {
    signOutEverywhere();
    useSettingsStore().setKeyProviderStatus('stepfun', { configured: true, external: null, signedIn: false, preferApiKey: false });
    setPair(pair, 'claude-sonnet-5-5', null);
    await open(NO_HOST_SETTINGS, 'accounts');
    const selected = trigger(pair.id, pair.model);
    expect(selected.textContent).toContain('Sonnet 5.5');
    expect(selected.textContent).toContain(t('settings.modelNotSignedIn'));
    expect(document.getElementById(selected.getAttribute('aria-describedby')!)!.textContent).toBe(t('settings.modelNotSignedIn'));

    await openSelect(pair.id, pair.model);
    for (const name of ['Sonnet 5.5', 'GPT-6 Luna', 'DeepSeek V4 Pro']) {
      expect(option(name).getAttribute('aria-disabled') === 'true').toBe(true);
      expect(option(name).textContent).toContain(t('settings.modelNotSignedIn'));
    }
    expect(option('Step 5 Preview').getAttribute('aria-disabled') === 'true').toBe(false);

    useSettingsStore().setClaudeAuthMode('allowance');
    await nextTick();
    expect(option('Sonnet 5.5').getAttribute('aria-disabled') === 'true').toBe(false);
    expect(trigger(pair.id, pair.model).textContent).not.toContain(t('settings.modelNotSignedIn'));
  });

  it.each(PAIRS)('$name: a GitHub Copilot model core marks outside the plan is listed disabled with that reason', async (pair) => {
    signInEverywhere();
    const store = useSettingsStore();
    store.setKeyProviderStatus('github-copilot', { configured: false, external: null, signedIn: true, preferApiKey: false });
    store.setAvailableModels(DEFAULT_MODELS.map((model) => (model.value === 'github-copilot/gpt-6-luna' ? { ...model, unavailable: { reason: 'not-in-plan', provider: 'github-copilot' } } : model)));
    setPair(pair, 'claude-sonnet-5-5', null);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect(pair.id, pair.model);
    expect(option('GPT-6 Luna (GitHub Copilot)').getAttribute('aria-disabled')).toBe('true');
    expect(option('GPT-6 Luna (GitHub Copilot)').textContent).toContain(t('settings.modelNotInPlan'));
    expect(option('Haiku 5.5 (GitHub Copilot)').getAttribute('aria-disabled') === 'true').toBe(false);
  });

  it.each([
    ['a remote chat names its host', 'devbox', 'Not reachable from devbox'],
    ['a local chat names no host', undefined, 'Not reachable here'],
  ] as const)('a model on a loopback endpoint: %s', async (_case, chatHost, hint) => {
    signInEverywhere();
    const store = useSettingsStore();
    store.setAvailableModels(DEFAULT_MODELS.map((model) => (model.value === 'step-5-preview' ? { ...model, unavailable: { reason: 'loopback-endpoint', endpoint: 'http://127.0.0.1:8080' } } : model)));
    setPair(PAIRS[0]!, 'claude-sonnet-5-5', null);
    mounted.push(mount(SettingsModal, {
      props: { host: NO_HOST_SETTINGS, footer: { kind: 'hostSettings' }, backdrop: 'blur', target: { section: 'accounts' }, chatHost },
      attachTo: document.body,
      global: { plugins: [i18n] },
    }));
    await nextTick();
    await openSelect(PAIRS[0]!.id, PAIRS[0]!.model);
    expect(option('Step 5 Preview').getAttribute('aria-disabled')).toBe('true');
    expect(option('Step 5 Preview').textContent).toContain(hint);
  });

  it('keeps an unavailable option reachable by keyboard, announces its reason, and never selects it', async () => {
    signOutEverywhere();
    useSettingsStore().setKeyProviderStatus('stepfun', { configured: true, external: null, signedIn: false, preferApiKey: false });
    setPair(PAIRS[0]!, 'step-5-preview', null);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect(PAIRS[0]!.id, PAIRS[0]!.model);
    const sonnet = option('Sonnet 5.5');
    expect(sonnet.getAttribute('tabindex')).toBe('-1');
    expect(document.getElementById(sonnet.getAttribute('aria-describedby')!)!.textContent).toBe(t('settings.modelNotSignedIn'));

    press('Enter', {}, sonnet);
    await flush();
    expect(readPair(PAIRS[0]!).model).toBe('step-5-preview');
    expect(posted.filter((message) => message.type === PAIRS[0]!.modelMessage)).toEqual([]);
  });

  it('never marks a model Not signed in while its provider\'s status is unpublished', async () => {
    setPair(PAIRS[0]!, 'claude-sonnet-5-5', null);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect(PAIRS[0]!.id, PAIRS[0]!.model);
    expect(option('Sonnet 5.5').textContent).not.toContain(t('settings.modelNotSignedIn'));
    expect(option('DeepSeek V4 Pro').textContent).not.toContain(t('settings.modelNotSignedIn'));
  });

  const { toolCalling: _chatOnly, ...USER_TOOLS } = USER_QWEN;
  const USER_OTHER: ModelInfo = { ...USER_TOOLS, value: 'office/mixtral', displayName: 'Mixtral', pricing: 'priced', origin: { kind: 'user', provider: 'office', providerName: 'Office box', preset: 'other' } };
  const USER_GONE: ModelInfo = { ...USER_TOOLS, value: 'lmstudio/gone', displayName: 'Gone', unavailable: { reason: 'endpoint-host-offline' }, unavailableDetail: { host: 'gpu-box' } };
  const groups = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.sm-popper [role="group"]')];
  const groupName = (group: HTMLElement): string => document.getElementById(group.getAttribute('aria-labelledby')!)!.textContent!.trim();
  const hints = (el: HTMLElement): string[] => [...el.querySelectorAll<HTMLElement>('.sm-option-hint')].map((hint) => hint.textContent!.trim());

  it('lists each model under its provider heading with its logo, and a generic icon for an "Other address" endpoint', async () => {
    signInEverywhere();
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, USER_QWEN, USER_GONE, USER_OTHER]);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect('damocles.explore.model', 'Explore model');
    const names = groups().map(groupName);
    expect(names.slice(0, 2)).toEqual(['Anthropic', 'OpenAI']);
    expect(names.slice(-2)).toEqual(['LM Studio', 'Office box']);
    // Default runs outside every group
    expect(listed()[0]!.closest('[role="group"]')).toBeNull();
    const lmStudio = groups().find((group) => groupName(group) === 'LM Studio')!;
    expect([...lmStudio.querySelectorAll<HTMLElement>('[role="option"]')].map(optionLabel)).toEqual(['Qwen3 32B', 'Gone']);
    expect(lmStudio.querySelector('[data-testid="setting-select-group"] [data-testid="provider-logo"]')).not.toBeNull();
    const office = groups().find((group) => groupName(group) === 'Office box')!;
    expect(office.querySelector('[data-testid="setting-select-group"] [data-testid="provider-logo"]')).toBeNull();
    expect(office.querySelector('[data-testid="setting-select-group"] svg')).not.toBeNull();
    expect(option('Sonnet 5.5').querySelector('.sm-option-logo')).not.toBeNull();
  });

  // core lists the catalog, then user providers, then built-in extras: an extra joins its provider's heading wherever it comes
  it('lists a built-in extra under its provider\'s one heading when a user provider comes between, and a package\'s group with the puzzle', async () => {
    signInEverywhere();
    const extra: ModelInfo = { value: 'deepseek/deepseek-r9', displayName: 'DeepSeek R9', description: '', piProvider: 'deepseek', piModelId: 'deepseek-r9' };
    const packaged: ModelInfo = { value: 'acme/one', displayName: 'Acme One', description: '', origin: { kind: 'extension', provider: 'acme', providerName: 'Acme', packageName: 'pi-acme' } };
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, USER_QWEN, extra, packaged]);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect('damocles.explore.model', 'Explore model');
    const names = groups().map(groupName);
    expect(names.filter((name) => name === 'DeepSeek')).toHaveLength(1);
    const deepseek = groups().find((group) => groupName(group) === 'DeepSeek')!;
    expect([...deepseek.querySelectorAll<HTMLElement>('[role="option"]')].map(optionLabel)).toEqual(['DeepSeek V4 Pro', 'DeepSeek V4.1 Flash', 'DeepSeek R9']);
    const acme = groups().find((group) => groupName(group) === 'Acme')!;
    expect(acme.querySelector('[data-testid="setting-select-group"] .lucide-puzzle')).not.toBeNull();
  });

  it('names the selected model with its provider when another provider lists a model of that name', async () => {
    const { toolCalling: _chatOnly, ...qwen } = USER_QWEN;
    const ollama: ModelInfo = { ...qwen, value: 'ollama/qwen3-32b', origin: { kind: 'user', provider: 'ollama', providerName: 'Ollama' } };
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, qwen, ollama]);
    setPair(PAIRS[0]!, 'ollama/qwen3-32b', null);
    await open(NO_HOST_SETTINGS, 'accounts');
    expect(trigger(PAIRS[0]!.id, PAIRS[0]!.model).textContent).toContain('Qwen3 32B (Ollama)');
  });

  it('marks an unpriced model with its tag and tooltip, and lists an unavailable user model disabled with its reason', async () => {
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, USER_QWEN, USER_GONE, USER_OTHER]);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect('damocles.background.model', 'Background model');
    const unpriced = option('Qwen3 32B').querySelector<HTMLElement>('.sm-option-hint')!;
    expect(unpriced.textContent!.trim()).toBe(t('settingsModal.models.endpoint.unpriced'));
    expect(unpriced.title).toBe(t('settingsModal.models.endpoint.unpricedTitle'));
    expect(option('Qwen3 32B').getAttribute('aria-describedby')!.split(' ')).toContain(unpriced.id);
    expect(hints(option('Mixtral'))).toEqual([]);

    const gone = option('Gone');
    expect(gone.getAttribute('aria-disabled')).toBe('true');
    expect(hints(gone)).toEqual([t('settingsModal.models.endpoint.unpriced'), 'gpu-box is not connected']);
    expect(gone.querySelector('[data-testid="setting-select-note"]')).toBeNull();
    press('Enter', {}, gone);
    await flush();
    expect(posted.filter((message) => message.type === 'setBackgroundModel')).toEqual([]);
  });

  // The hint never dims the option, which stays a valid pick.
  it.each([PAIRS[1], PAIRS[0]])('$name: lists a chat-only model with the short line as its second hint, in warning tone, and keeps it selectable', async (pair) => {
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, USER_QWEN]);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect(pair.id, pair.model);
    const qwen = option('Qwen3 32B');
    expect(hints(qwen)).toEqual([t('settingsModal.models.endpoint.unpriced'), t('composer.chatOnly')]);
    const note = qwen.querySelector<HTMLElement>('[data-testid="setting-select-note"]')!;
    expect(note.classList.contains('sm-option-note')).toBe(true);
    expect(note.title).toBe(t('settingsModal.models.endpoint.chatOnlyNote'));
    expect(qwen.getAttribute('aria-describedby')!.split(' ')).toContain(note.id);
    expect(qwen.getAttribute('aria-disabled')).toBeNull();
    expect(qwen.hasAttribute('data-unavailable')).toBe(false);
    press('Enter', {}, qwen);
    await flush();
    expect(readPair(pair).model).toBe(USER_QWEN.value);
  });

  it.each([
    { pair: PAIRS[0], noteKey: 'settings.background.userModelNote', descriptionKey: 'settingsModal.rows.backgroundModel.description' },
    { pair: PAIRS[2], noteKey: 'settings.memoryJudge.userModelNote', descriptionKey: 'settingsModal.rows.memoryJudge.description' },
  ] as const)('$pair.name: shows its note while a model the user added is chosen, and says Automatic never picks one', async ({ pair, noteKey, descriptionKey }) => {
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, USER_QWEN]);
    setPair(pair, 'claude-sonnet-5-5', null);
    await open(NO_HOST_SETTINGS, 'accounts');
    const note = (): HTMLElement | null => row(pair.id)!.querySelector<HTMLElement>('[data-testid="user-model-role-note"]');
    expect(row(pair.id)!.querySelector('.sm-row-desc')!.textContent).toContain('Automatic never picks a model you added.');
    expect(t(descriptionKey)).toContain('Automatic never picks a model you added.');
    expect(note()).toBeNull();

    await choose(pair.id, pair.model, 'Qwen3 32B');
    expect(note()!.textContent!.trim()).toBe(t(noteKey));
    expect(note()!.closest('[role="status"]')).not.toBeNull();
    expect(row(PAIRS[1].id)!.querySelector('[data-testid="user-model-role-note"]')).toBeNull();

    setPair(pair, 'claude-sonnet-5-5', null);
    await flush();
    await flush();
    expect(note()).toBeNull();
  });

  // pi runs a model on a key from the environment or its own config, and Automatic picks it, so the choices count it as signed in.
  it('counts a key pi reads outside Damocles as signed in, and names where it comes from apart from a saved key', async () => {
    signOutEverywhere();
    const ctx = context();
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'minimax', configured: false, external: 'environment', signedIn: false, preferApiKey: false }, ctx);
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'stepfun', configured: false, external: 'piConfig', signedIn: false, preferApiKey: false }, ctx);
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'xai', configured: true, external: 'environment', signedIn: false, preferApiKey: false }, ctx);
    setPair(PAIRS[0]!, 'claude-sonnet-5-5', null);
    await open(NO_HOST_SETTINGS, 'accounts');
    const status = (provider: string): Element => row(`account-${provider}`)!.querySelector('[role="status"]')!;
    expect(status('minimax').textContent!.trim()).toBe(t('settingsModal.account.keyFromEnvironment'));
    expect(status('minimax').getAttribute('data-state')).toBe('ok');
    expect(status('stepfun').textContent!.trim()).toBe(t('settingsModal.account.keyFromPiConfig'));
    expect(status('stepfun').getAttribute('data-state')).toBe('ok');
    expect(status('xai').textContent!.trim()).toBe(t('settingsModal.account.keySaved'));
    expect(status('deepseek').getAttribute('data-state')).toBe('off');

    await openSelect(PAIRS[0]!.id, PAIRS[0]!.model);
    expect(option('MiniMax M3.1 Flash').getAttribute('aria-disabled') === 'true').toBe(false);
    expect(option('Grok 4.7').getAttribute('aria-disabled') === 'true').toBe(false);
    expect(option('DeepSeek V4 Pro').getAttribute('aria-disabled') === 'true').toBe(true);
  });

  it('counts a stored sign-in as signed in, and names the saved key only while it is the active credential', async () => {
    const ctx = context();
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'stepfun', configured: false, external: null, signedIn: true, preferApiKey: false, active: 'signIn' }, ctx);
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'xai', configured: true, external: null, signedIn: true, preferApiKey: false, active: 'signIn' }, ctx);
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'minimax', configured: true, external: null, signedIn: true, preferApiKey: true, active: 'apiKey' }, ctx);
    setPair(PAIRS[0]!, 'claude-sonnet-5-5', null);
    await open(NO_HOST_SETTINGS, 'accounts');
    const status = (provider: string): Element => row(`account-${provider}`)!.querySelector('[role="status"]')!;
    expect(status('stepfun').textContent!.trim()).toBe(t('settingsModal.account.signedIn'));
    expect(status('stepfun').getAttribute('data-state')).toBe('ok');
    expect(status('xai').textContent!.trim()).toBe(t('settingsModal.account.signedIn'));
    expect(status('minimax').textContent!.trim()).toBe(t('settingsModal.account.keySaved'));

    await openSelect(PAIRS[0]!.id, PAIRS[0]!.model);
    expect(option('Step 5 Preview').getAttribute('aria-disabled') === 'true').toBe(false);
  });

  it('shows a sign-in provider row as busy while its flow runs, and its credential once the flow ends', async () => {
    const ctx = context();
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'xai', configured: true, external: null, signedIn: false, preferApiKey: false }, ctx);
    settingsViewHandlers.providerSignInState({ type: 'providerSignInState', provider: 'xai', state: { phase: 'deviceCode', userCode: 'ABCD-1234', verificationUri: 'https://accounts.x.ai/device' } }, ctx);
    await open(NO_HOST_SETTINGS, 'accounts');
    const status = (): Element => row('account-xai')!.querySelector('[role="status"]')!;
    expect(status().getAttribute('data-state')).toBe('busy');
    expect(status().textContent!.trim()).toBe(t('settingsModal.account.signingIn'));

    settingsViewHandlers.providerSignInState({ type: 'providerSignInState', provider: 'xai', state: { phase: 'idle' } }, ctx);
    await flush();
    expect(status().getAttribute('data-state')).toBe('ok');
    expect(status().textContent!.trim()).toBe(t('settingsModal.account.keySaved'));
  });

  const JUDGE_CLASSIFIERS: ClassifierModelInfo[] = [
    { provider: 'typesafe', id: 'jev-latest', name: 'Jev' },
    { provider: 'openrouter', id: '~typesafe/jev-latest', name: 'TypeSafe: Jev Latest' },
    { provider: 'openai', id: 'gpt-6-luna', name: 'GPT-6 Luna' },
    { provider: 'github-copilot', id: 'microsoft-decision-1', name: 'Microsoft-Decision-1' },
    { provider: 'opencode', id: 'jev-1.14', name: 'Jev 1.14' },
    { provider: 'radius', id: 'jev', name: 'Jev' },
  ];
  const judgeOption = (group: string, label: string): HTMLElement =>
    [...groups().find((candidate) => groupName(candidate) === group)!.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => optionLabel(el) === label)!;
  const disabled = (el: HTMLElement): boolean => el.getAttribute('aria-disabled') === 'true';

  it('lists each catalog classifier by its catalog name under its provider, and one whose credential cannot serve it as disabled with the reason', async () => {
    const credentials = { typesafe: 'no-key', openrouter: 'ok', openai: 'chatgpt-active', 'github-copilot': 'signed-out', opencode: 'ok', 'opencode-go': 'no-key', baseten: 'no-key', radius: 'no-key-or-sign-in' } as const;
    useSettingsStore().setMemoryJudgeStatus({ kind: 'unknown' }, credentials, JUDGE_CLASSIFIERS);
    await open(NO_HOST_SETTINGS, 'accounts');
    await openSelect('damocles.memory.judge', 'Memory judge');
    expect(optionLabel(listed()[0]!)).toBe('Automatic');
    expect(listed()[0]!.closest('[role="group"]')).toBeNull();
    expect(groups().map(groupName).slice(0, 6)).toEqual([
      'TypeSafe classifiers', 'OpenRouter classifiers', 'OpenAI classifiers', 'GitHub Copilot classifiers', 'OpenCode Zen classifiers', 'Radius classifiers',
    ]);
    expect(disabled(judgeOption('TypeSafe classifiers', 'Jev'))).toBe(true);
    expect(judgeOption('TypeSafe classifiers', 'Jev').textContent).toContain(t('settings.memoryJudge.unavailable.no-key'));
    expect(disabled(judgeOption('OpenRouter classifiers', 'TypeSafe: Jev Latest'))).toBe(false);
    expect(disabled(judgeOption('OpenAI classifiers', 'GPT-6 Luna'))).toBe(true);
    expect(judgeOption('OpenAI classifiers', 'GPT-6 Luna').textContent).toContain(t('settings.memoryJudge.unavailable.chatgpt-active'));
    expect(judgeOption('GitHub Copilot classifiers', 'Microsoft-Decision-1').textContent).toContain('Sign in to GitHub Copilot');
    expect(disabled(judgeOption('OpenCode Zen classifiers', 'Jev 1.14'))).toBe(false);
    expect(disabled(judgeOption('Radius classifiers', 'Jev'))).toBe(true);
    expect(judgeOption('Radius classifiers', 'Jev').textContent).toContain('No key or sign-in');
  });

  it('chooses a classifier as classifier:<provider>/<id>', async () => {
    const credentials = { typesafe: 'no-key', openrouter: 'no-key', openai: 'no-key', 'github-copilot': 'signed-out', opencode: 'ok', 'opencode-go': 'no-key', baseten: 'no-key', radius: 'no-key' } as const;
    useSettingsStore().setMemoryJudgeStatus({ kind: 'unknown' }, credentials, JUDGE_CLASSIFIERS);
    await open(NO_HOST_SETTINGS, 'accounts');
    await choose('damocles.memory.judge', 'Memory judge', 'Jev 1.14');
    expect(posted).toContainEqual({ type: 'setMemoryJudge', judge: 'classifier:opencode/jev-1.14' });
  });

  it('shows a chosen classifier the catalog does not list as unavailable', async () => {
    const store = useSettingsStore();
    const credentials = { typesafe: 'ok', openrouter: 'ok', openai: 'ok', 'github-copilot': 'ok', opencode: 'ok', 'opencode-go': 'ok', baseten: 'ok', radius: 'ok' } as const;
    store.setJudgeSettings({ choice: 'classifier:opencode/jev-1.13-free', effort: null });
    store.setMemoryJudgeStatus({ kind: 'none', forced: { choice: 'classifier:opencode/jev-1.13-free', reason: 'not-in-catalog' } }, credentials, JUDGE_CLASSIFIERS);
    await open(NO_HOST_SETTINGS, 'accounts');
    expect(trigger('damocles.memory.judge', 'Memory judge').textContent).toContain(t('settings.memoryJudge.unavailable.not-in-catalog'));
    expect(row('damocles.memory.judge')!.querySelector('[data-testid="memory-judge-warning"]')!.textContent!.trim()).toBe(
      "Memory judge: none. jev-1.13-free on OpenCode Zen is the chosen judge but cannot run: pi's model catalog does not include its model. Merges and reranks wait until it can.",
    );
    await openSelect('damocles.memory.judge', 'Memory judge');
    expect(disabled(judgeOption('OpenCode Zen classifiers', 'jev-1.13-free'))).toBe(true);
  });

  it('says in the Memory judge row why the chosen judge cannot run', async () => {
    const store = useSettingsStore();
    const credentials = { typesafe: 'no-key', openrouter: 'ok', openai: 'ok', 'github-copilot': 'signed-out', opencode: 'no-key', 'opencode-go': 'no-key', baseten: 'no-key', radius: 'no-key' } as const;
    store.setJudgeSettings({ choice: 'classifier:typesafe/jev-latest', effort: null });
    store.setMemoryJudgeStatus({ kind: 'none', forced: { choice: 'classifier:typesafe/jev-latest', reason: 'no-key' } }, credentials, JUDGE_CLASSIFIERS);
    await open(NO_HOST_SETTINGS, 'accounts');
    const warning = (): HTMLElement | null => row('damocles.memory.judge')!.querySelector<HTMLElement>('[role="status"][data-testid="memory-judge-warning"]');
    expect(warning()!.textContent!.trim()).toBe(
      'Memory judge: none. Jev on TypeSafe is the chosen judge but cannot run: its key is not set. Merges and reranks wait until it can.',
    );
    expect(trigger('damocles.memory.judge', 'Memory judge').textContent).toContain(t('settings.memoryJudge.unavailable.no-key'));

    store.setJudgeSettings({ choice: 'claude-sonnet-5-5', effort: null });
    store.setMemoryJudgeStatus({ kind: 'none', forced: { choice: 'claude-sonnet-5-5', reason: 'signed-out' } }, credentials, JUDGE_CLASSIFIERS);
    await nextTick();
    expect(warning()!.textContent).toContain('Sonnet 5.5 is the chosen judge but cannot run: its provider is signed out.');

    store.setJudgeSettings({ choice: 'claude-opus-1', effort: null });
    store.setMemoryJudgeStatus({ kind: 'none', forced: { choice: 'claude-opus-1', reason: 'unrecognized' } }, credentials, JUDGE_CLASSIFIERS);
    await nextTick();
    expect(warning()!.textContent).toContain('claude-opus-1 is the chosen judge but cannot run: this version of Damocles does not offer it.');

    store.setMemoryJudgeStatus({ kind: 'classifier', via: 'openrouter', id: '~typesafe/jev-latest' }, credentials, JUDGE_CLASSIFIERS);
    await nextTick();
    expect(warning()!.textContent!.trim()).toBe('');
  });

  it('labels the Explore effort Default with the level it runs at', async () => {
    signInEverywhere();
    useSettingsStore().setExploreSettings({ model: 'claude-sonnet-5-5', effort: null });
    await open(NO_HOST_SETTINGS, 'accounts');
    expect(trigger('damocles.explore.model', 'Explore reasoning effort').textContent!.trim()).toBe('Default (Medium)');
  });

  it('shows the Explore description it searches', async () => {
    await open(NO_HOST_SETTINGS, 'accounts');
    expect(row('damocles.explore.model')!.querySelector('.sm-row-desc')!.textContent!.trim()).toBe(t('settingsModal.rows.exploreModel.description'));
    await type('haiku 5.5 for claude');
    expect(row('damocles.explore.model')).not.toBeNull();
  });
});

describe('always-thinking models', () => {
  const thinking = { thinkingDisabled: false, effort: null };

  it.each(['step-5-preview', 'claude-sonnet-5-5', 'MiniMax-M3.1-Flash', 'grok-4.7'])('This chat disables the thinking switch for %s and says why', async (model) => {
    const store = useSettingsStore();
    store.setModelState(model, model);
    store.setPanelThinking(thinking, model);
    await open(NO_HOST_SETTINGS, 'chat');
    const toggle = row('disable-thinking')!.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.disabled).toBe(true);
    expect(row('disable-thinking')!.querySelector('.sm-row-desc')!.textContent).toContain(t('settings.thinkingAlwaysOn'));
  });

  it.each(['step-5-preview', 'claude-sonnet-5-5', 'MiniMax-M3.1-Flash', 'grok-4.7'])('Defaults disables the thinking switch for %s and says why', async (model) => {
    const store = useSettingsStore();
    store.setModelState('', model);
    store.setDefaultThinking(thinking, model);
    await open(NO_HOST_SETTINGS, 'defaults');
    const toggle = row('damocles.thinkingDisabled')!.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.disabled).toBe(true);
    expect(row('damocles.thinkingDisabled')!.querySelector('.sm-row-desc')!.textContent).toContain(t('settings.thinkingAlwaysOn'));
  });

  it.each(['deepseek-v4-pro', 'claude-haiku-5-5'])('leaves the switch on for %s, which can stop thinking', async (model) => {
    const store = useSettingsStore();
    store.setModelState(model, model);
    store.setPanelThinking(thinking, model);
    await open(NO_HOST_SETTINGS, 'chat');
    expect(row('disable-thinking')!.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(false);
    expect(row('disable-thinking')!.textContent).not.toContain(t('settings.thinkingAlwaysOn'));
  });
});

describe('This chat model', () => {
  it('stays on the committed model after a pick until core reports the change', async () => {
    const store = useSettingsStore();
    store.setModelState('claude-opus-5-5', 'claude-opus-5-5');
    await open(NO_HOST_SETTINGS, 'chat');
    const trigger = row('model')!.querySelector<HTMLElement>('button[role="combobox"]')!;
    press('Enter', {}, trigger);
    await flush();
    const sonnet = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.trim() === 'Sonnet 5.5')!;
    press('Enter', {}, sonnet);
    await flush();
    expect(posted).toContainEqual({ type: 'setActiveModel', model: 'claude-sonnet-5-5' });
    expect(trigger.textContent).toContain('Opus 5.5');

    store.setModelState('claude-sonnet-5-5', 'claude-opus-5-5');
    await nextTick();
    expect(trigger.textContent).toContain('Sonnet 5.5');
  });
});

describe('Prefer API key', () => {
  it('toggles from its label text, which names the switch', async () => {
    await open(NO_HOST_SETTINGS, 'accounts');
    settingsViewHandlers.openaiAuthStatusChanged({ type: 'openaiAuthStatusChanged', status: { chatgpt: { signedIn: true }, codex: { signedIn: false }, apikey: { configured: true } }, preferApiKey: false }, context());
    await manage('openai');
    const toggle = document.querySelector<HTMLElement>('[data-testid="openai-prefer-api-key"]')!;
    expect(toggle.hasAttribute('aria-label')).toBe(false);
    const label = document.getElementById(toggle.getAttribute('aria-labelledby')!)!;
    expect(label.textContent!.trim()).toBe(t('openai.preferApiKey.label'));
    label.click();
    expect(posted).toContainEqual(expect.objectContaining({ type: 'setOpenAIPreferApiKey', preferApiKey: true }));
  });
});

describe('Show in model picker', () => {
  const pickerSwitch = (provider: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="model-picker-switch-${provider}"]`);
  const expand = async (provider: string): Promise<void> => {
    await manage(provider);
  };

  it("shows core's visibility, sends a toggle, and holds it until core acknowledges", async () => {
    const store = useSettingsStore();
    store.setAccountInfo({ dollarBilled: true, pickerProviders: ['anthropic'] });
    await open(NO_HOST_SETTINGS, 'accounts');
    await expand('deepseek');
    const toggle = pickerSwitch('deepseek')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(document.getElementById(toggle.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe(t('settingsModal.account.showInPicker'));

    toggle.click();
    await nextTick();
    const sent = posted.find((message) => message.type === 'setModelPickerProvider');
    expect(sent).toEqual({ type: 'setModelPickerProvider', provider: 'deepseek', shown: true, requestId: expect.any(String) });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    store.setAccountInfo({ dollarBilled: true, pickerProviders: ['anthropic', 'deepseek'] });
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'setModelPickerProviderAck', provider: 'deepseek', requestId: (sent as { requestId: string }).requestId, ok: true } }));
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it("returns to core's value when the write fails", async () => {
    useSettingsStore().setAccountInfo({ dollarBilled: true, pickerProviders: ['anthropic'] });
    await open(NO_HOST_SETTINGS, 'accounts');
    await expand('anthropic');
    const toggle = pickerSwitch('anthropic')!;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    toggle.click();
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    const sent = posted.find((message) => message.type === 'setModelPickerProvider') as { requestId: string };
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'setModelPickerProviderAck', provider: 'anthropic', requestId: sent.requestId, ok: false } }));
    await nextTick();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('is offered only for a provider with chat models, GitHub Copilot included', async () => {
    useSettingsStore().setAccountInfo({ dollarBilled: true, pickerProviders: ['anthropic'] });
    await open(NO_HOST_SETTINGS, 'accounts');
    await expand('openai');
    expect(pickerSwitch('openai')).not.toBeNull();
    await expand('kimi-coding');
    expect(pickerSwitch('kimi-coding')).not.toBeNull();
    await expand('meta');
    expect(pickerSwitch('meta')).not.toBeNull();
    // offered signed out too, off until a sign-in or a choice turns it on
    await expand('github-copilot');
    expect(pickerSwitch('github-copilot')!.getAttribute('aria-checked')).toBe('false');
    await expand('openrouter');
    expect(pickerSwitch('openrouter')).toBeNull();
    await expand('typesafe');
    expect(pickerSwitch('typesafe')).toBeNull();
  });
});

describe('Show in model picker before core has said', () => {
  const pickerSwitch = (provider: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="model-picker-switch-${provider}"]`);
  const expand = async (provider: string): Promise<void> => {
    await manage(provider);
  };

  // core leaves pickerProviders out until pi has started; a guessed value would snap back after the ack
  it('waits for the picker providers core publishes', async () => {
    const store = useSettingsStore();
    store.setAccountInfo({ dollarBilled: true });
    await open(NO_HOST_SETTINGS, 'accounts');
    await expand('deepseek');
    expect(pickerSwitch('deepseek')).toBeNull();

    store.setAccountInfo({ dollarBilled: true, pickerProviders: ['deepseek'] });
    await nextTick();
    expect(pickerSwitch('deepseek')!.getAttribute('aria-checked')).toBe('true');
  });

  it('is hidden on a scope that cannot write the picker setting', async () => {
    const store = useSettingsStore();
    store.setAccountInfo({ dollarBilled: true, pickerProviders: ['deepseek'] });
    store.setWritableKeys(['damocles.model']);
    await open(NO_HOST_SETTINGS, 'accounts');
    await expand('deepseek');
    expect(document.querySelector('[data-testid="builtin-auth-deepseek"] [data-testid="deepseek-auth-panel"]')).not.toBeNull();
    expect(pickerSwitch('deepseek')).toBeNull();

    store.setWritableKeys(['damocles.model', 'damocles.modelPicker.providers']);
    await nextTick();
    expect(pickerSwitch('deepseek')).not.toBeNull();
  });
});

describe('account row status', () => {
  const ctx = (): SettingsHandlerContext => context();
  const status = (provider: string): Element => row(`account-${provider}`)!.querySelector('[role="status"]')!;

  // A daemon's core omits `active`; the row then names what exists without choosing the active credential.
  it('names both a sign-in and a saved key when core does not say which is active', async () => {
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'xai', configured: true, external: null, signedIn: true, preferApiKey: true }, ctx());
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'meta', configured: false, external: null, signedIn: true, preferApiKey: false }, ctx());
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'deepseek', configured: true, external: null, signedIn: false, preferApiKey: false }, ctx());
    await open(NO_HOST_SETTINGS, 'accounts');
    expect(status('xai').textContent!.trim()).toBe(t('settingsModal.account.signedInAndKeySaved'));
    expect(status('meta').textContent!.trim()).toBe(t('settingsModal.account.signedIn'));
    expect(status('deepseek').textContent!.trim()).toBe(t('settingsModal.account.keySaved'));
  });

  it('announces a finished sign-in in one live region only', async () => {
    await open(NO_HOST_SETTINGS, 'accounts');
    await manage('xai');
    settingsViewHandlers.providerSignInState({ type: 'providerSignInState', provider: 'xai', state: { phase: 'finishing' } }, ctx());
    await nextTick();
    settingsViewHandlers.providerSignInState({ type: 'providerSignInState', provider: 'xai', state: { phase: 'idle' } }, ctx());
    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: 'xai', configured: false, external: null, signedIn: true, preferApiKey: false, active: 'signIn' }, ctx());
    await nextTick();
    const page = document.querySelector<HTMLElement>('[data-testid="accounts-sub-page"]')!;
    const announcing = [...page.querySelectorAll('[role="status"], [aria-live]')].filter((region) => region.textContent!.trim() === t('settingsModal.account.signedIn'));
    expect(announcing).toHaveLength(1);
    expect(page.querySelector('[data-testid="provider-sign-in-signed-in"]')!.textContent!.trim()).toBe(t('providerAuth.signIn.signedIn'));
  });
});

describe('GPT-6 Luna effort None', () => {
  const thinking = { thinkingDisabled: false, effort: null };
  const segments = (rowId: string): string[] => [...row(rowId)!.querySelectorAll('button')].map((button) => button.textContent!.trim());

  async function selectOptions(rowId: string, label: string): Promise<string[]> {
    const button = row(rowId)!.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!;
    button.focus();
    press('Enter', {}, button);
    await flush();
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((el) => el.querySelector('.sm-option-text > span')!.textContent!.trim());
    press('Escape', {}, document.activeElement ?? document.body);
    await flush();
    return options;
  }

  it('is offered in This chat', async () => {
    const store = useSettingsStore();
    store.setModelState('gpt-6-luna', 'gpt-6-luna');
    store.setPanelThinking(thinking, 'gpt-6-luna');
    await open(NO_HOST_SETTINGS, 'chat');
    expect(segments('effort')[0]).toBe(t('settingsModal.effort.none'));
  });

  it('is offered in Defaults', async () => {
    const store = useSettingsStore();
    store.setModelState('', 'gpt-6-luna');
    store.setDefaultThinking(thinking, 'gpt-6-luna');
    await open(NO_HOST_SETTINGS, 'defaults');
    expect(segments('damocles.effortByModel')[0]).toBe(t('settingsModal.effort.none'));
  });

  it('lists a user model for a team role, with the effort levels it offers', async () => {
    const store = useSettingsStore();
    store.setAvailableModels([...DEFAULT_MODELS, USER_QWEN]);
    store.setTeamSettings({ ...store.currentSettings.team, leadModel: USER_QWEN.value });
    await open(NO_HOST_SETTINGS, 'teams');
    expect(await selectOptions('damocles.team.leadModel', t('settingsModal.rows.teamLead.label'))).toContain('Qwen3 32B');
    const efforts = await selectOptions('damocles.team.leadModel', t('settingsModal.rows.teamEffort.label', { role: t('settingsModal.rows.teamLead.label') }));
    expect(efforts.slice(1)).toEqual([t('settingsModal.effort.low'), t('settingsModal.effort.high')]);
  });

  it('is not offered to a team role', async () => {
    const store = useSettingsStore();
    store.setTeamSettings({ ...store.currentSettings.team, leadModel: 'gpt-6-luna' });
    await open(NO_HOST_SETTINGS, 'teams');
    const options = await selectOptions('damocles.team.leadModel', t('settingsModal.rows.teamEffort.label', { role: t('settingsModal.rows.teamLead.label') }));
    expect(options).toContain(t('settingsModal.effort.low'));
    expect(options).not.toContain(t('settingsModal.effort.none'));
  });

  it.each([
    ['Explore', 'damocles.explore.model', 'Explore reasoning effort'],
    ['Background', 'damocles.background.model', 'Background reasoning effort'],
    ['Memory judge', 'damocles.memory.judge', 'Memory judge reasoning effort'],
  ] as const)('is not offered to %s', async (name, rowId, label) => {
    const store = useSettingsStore();
    if (name === 'Explore') store.setExploreSettings({ model: 'gpt-6-luna', effort: null });
    else if (name === 'Background') store.setBackgroundSettings({ model: 'gpt-6-luna', effort: null });
    else store.setJudgeSettings({ choice: 'gpt-6-luna', effort: null });
    await open(NO_HOST_SETTINGS, 'accounts');
    const options = await selectOptions(rowId, label);
    expect(options).toContain(t('settingsModal.effort.low'));
    expect(options).not.toContain(t('settingsModal.effort.none'));
  });
});

describe('This chat model list', () => {
  it("lists the picker providers' models and the chat's current one", async () => {
    const store = useSettingsStore();
    store.setModelState('claude-opus-5-5', 'claude-opus-5-5');
    store.setAccountInfo({ dollarBilled: true, pickerProviders: ['deepseek'] });
    await open(NO_HOST_SETTINGS, 'chat');
    press('Enter', {}, row('model')!.querySelector<HTMLElement>('button[role="combobox"]')!);
    await flush();
    const names = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((el) => el.textContent?.trim());
    expect(names).toEqual(['Opus 5.5', 'DeepSeek V4 Pro', 'DeepSeek V4.1 Flash']);
  });
});

describe('Remove all voice files', () => {
  async function voiceFiles(): Promise<HTMLElement> {
    const store = useSettingsStore();
    store.setVoiceConfig({ ...store.voiceConfig, mode: 'push-to-talk' }, false);
    await open(NO_HOST_SETTINGS, 'voice');
    const remove = document.querySelector<HTMLElement>('[data-testid="voice-remove-all"]')!;
    remove.focus();
    remove.click();
    await flush();
    await flush();
    return remove;
  }

  it('asks in an alert dialog that takes focus and hands it back on Cancel', async () => {
    const remove = await voiceFiles();
    const dialog = document.querySelector<HTMLElement>('[data-testid="voice-remove-all-confirm"]')!;
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    dialog.querySelector<HTMLElement>('[data-testid="confirm-cancel"]')!.click();
    await flush();
    await flush();
    expect(document.querySelector('[data-testid="voice-remove-all-confirm"]')).toBeNull();
    expect(document.activeElement).toBe(remove);
    expect(posted.some((message) => message.type === 'voiceRemoveAllFiles')).toBe(false);
  });

  it('removes the files only once confirmed', async () => {
    await voiceFiles();
    document.querySelector<HTMLElement>('[data-testid="voice-remove-all-confirm"] [data-testid="confirm-action"]')!.click();
    expect(posted).toContainEqual({ type: 'voiceRemoveAllFiles' });
  });
});

describe('wake phrase row', () => {
  async function openVoice(mode: 'push-to-talk' | 'wake-word'): Promise<void> {
    const store = useSettingsStore();
    store.setVoiceConfig({ ...store.voiceConfig, mode, wakeWord: 'hey jarvis' }, false);
    await open(NO_HOST_SETTINGS, 'voice');
  }

  function edit(input: HTMLInputElement, text: string): void {
    input.value = text;
    input.dispatchEvent(new Event('input'));
  }

  it('shows the saved phrase only in wake word mode', async () => {
    await openVoice('push-to-talk');
    expect(row('damocles.voice.wakeWord')).toBeNull();
    while (mounted.length) mounted.pop()!.unmount();
    await openVoice('wake-word');
    const input = row('damocles.voice.wakeWord')!.querySelector('input')!;
    expect(input.value).toBe('hey jarvis');
    expect(input.getAttribute('aria-label')).toBe(t('jarvisSettings.wakePhraseLabel'));
  });

  it('saves the normalized phrase on blur, not per keystroke', async () => {
    await openVoice('wake-word');
    const input = row('damocles.voice.wakeWord')!.querySelector('input')!;
    edit(input, '  OK_House   Robot ');
    await nextTick();
    expect(posted.filter((message) => message.type === 'setVoiceWakeWord')).toHaveLength(0);
    input.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(posted).toContainEqual({ type: 'setVoiceWakeWord', wakeWord: 'ok house robot' });
    expect(useSettingsStore().voiceConfig.wakeWord).toBe('ok house robot');
    expect(input.value).toBe('ok house robot');
  });

  it.each(['hey-jarvis', 'jarvis2', 'one two three four five', 'C:\\models\\custom.onnx', '   '])('refuses %j on Enter with an inline error', async (text) => {
    await openVoice('wake-word');
    const input = row('damocles.voice.wakeWord')!.querySelector('input')!;
    edit(input, text);
    press('Enter', {}, input);
    await nextTick();
    const error = row('damocles.voice.wakeWord')!.querySelector('[data-testid="setting-invalid"]')!;
    expect(error.textContent!.trim()).toBe(t('settingsModal.invalid.wakePhrase'));
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(posted.filter((message) => message.type === 'setVoiceWakeWord')).toHaveLength(0);
  });
});

describe('busy', () => {
  async function openBusy(): Promise<VueWrapper> {
    const wrapper = mount(SettingsModal, {
      props: { host: NO_HOST_SETTINGS, footer: { kind: 'settingsFiles' }, backdrop: 'dim', target: { section: 'defaults' }, busy: false },
      slots: { away: '<button type="button" data-testid="away-action">Show</button>' },
      attachTo: document.body,
      global: { plugins: [i18n] },
    });
    mounted.push(wrapper);
    await nextTick();
    return wrapper;
  }
  const content = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="settings-content"]')!;
  const away = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="away-action"]')!;

  it('keeps the page mounted but inert and busy, outside the away slot, and disables the footer, until it is no longer busy', async () => {
    const wrapper = await openBusy();
    const field = row('model')!;
    await wrapper.setProps({ busy: true });
    expect(content().hasAttribute('inert')).toBe(true);
    expect(content().getAttribute('aria-busy')).toBe('true');
    expect(content().classList.contains('opacity-(--d-opacity-disabled)')).toBe(true);
    expect(document.querySelector('[role="tabpanel"]')!.hasAttribute('aria-busy')).toBe(false);
    expect(away().closest('[aria-busy], [inert]')).toBeNull();
    expect(document.querySelector<HTMLButtonElement>('[data-testid="settings-footer"]')!.disabled).toBe(true);
    expect(row('model')).toBe(field);

    await wrapper.setProps({ busy: false });
    expect(content().hasAttribute('inert')).toBe(false);
    expect(content().hasAttribute('aria-busy')).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[data-testid="settings-footer"]')!.disabled).toBe(false);
  });

  it('moves focus out of the page as it turns inert', async () => {
    const wrapper = await openBusy();
    const control = content().querySelector<HTMLElement>('button')!;
    control.focus();
    await wrapper.setProps({ busy: true });
    expect(document.activeElement).toBe(modal());
  });

  it('moves focus off the footer as it turns disabled', async () => {
    const wrapper = await openBusy();
    const footer = document.querySelector<HTMLButtonElement>('[data-testid="settings-footer"]')!;
    footer.focus();
    expect(document.activeElement).toBe(footer);
    await wrapper.setProps({ busy: true });
    expect(document.activeElement).toBe(modal());
  });

  it('shows the away slot once in the narrow layout, on its section list as on a section page', async () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(600);
    try {
      mounted.push(mount(SettingsModal, {
        props: { host: NO_HOST_SETTINGS, footer: { kind: 'settingsFiles' }, backdrop: 'dim', busy: true },
        slots: { away: '<p role="status" data-testid="away-status">Reconnecting</p><button type="button" data-testid="away-action">Show</button>' },
        attachTo: document.body,
        global: { plugins: [i18n] },
      }));
      await nextTick();
      expect(modal().parentElement!.classList.contains('sm-narrow')).toBe(true);
      expect(document.querySelector('[data-testid="settings-nav-defaults"]')).not.toBeNull();
      expect(document.querySelector('[role="tabpanel"]')).toBeNull();
      expect(document.querySelectorAll('[data-testid="away-status"]')).toHaveLength(1);
      expect(away().closest('[aria-busy], [inert]')).toBeNull();

      document.querySelector<HTMLElement>('[data-testid="settings-nav-defaults"]')!.click();
      await nextTick();
      expect(document.querySelector('[role="tabpanel"]')).not.toBeNull();
      expect(document.querySelectorAll('[data-testid="away-status"]')).toHaveLength(1);
      expect(away().closest('[aria-busy], [inert]')).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });

  describe('with a section that shows the busy state itself', () => {
    async function openAway(section: SettingsSectionId): Promise<void> {
      mounted.push(mount(SettingsModal, {
        props: { host: NO_HOST_SETTINGS, footer: { kind: 'settingsFiles' }, backdrop: 'dim', target: { section }, busy: true, awaySection: 'accounts' },
        slots: { away: '<button type="button" data-testid="away-action">Show</button>' },
        attachTo: document.body,
        global: { plugins: [i18n] },
      }));
      await nextTick();
    }
    const usable = (): boolean => !content().hasAttribute('inert') && !content().hasAttribute('aria-busy');
    async function select(section: SettingsSectionId): Promise<void> {
      document.querySelector<HTMLElement>(`[data-testid="settings-nav-${section}"]`)!.click();
      await nextTick();
    }

    it('keeps that section usable and every other section inert', async () => {
      await openAway('accounts');
      expect(usable()).toBe(true);
      await select('defaults');
      expect(content().hasAttribute('inert')).toBe(true);
      expect(content().getAttribute('aria-busy')).toBe('true');
      await select('accounts');
      expect(usable()).toBe(true);
    });

    it('turns the page inert while a search lists every section, that one included', async () => {
      await openAway('accounts');
      await type('model');
      expect(document.querySelector('.sm-title')!.textContent).toContain(t('settingsModal.searchResults'));
      expect(content().hasAttribute('inert')).toBe(true);
      expect(content().getAttribute('aria-busy')).toBe('true');
      await type('');
      expect(usable()).toBe(true);
    });

    it('leaves every other section usable again once the tab is no longer busy', async () => {
      await openAway('defaults');
      expect(content().hasAttribute('inert')).toBe(true);
      await mounted.at(-1)!.setProps({ busy: false });
      expect(usable()).toBe(true);
    });
  });

  it('traps Tab and Shift+Tab among the controls outside the inert page', async () => {
    const wrapper = await openBusy();
    await wrapper.setProps({ busy: true });
    away().focus();
    expect(press('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search());
    expect(press('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(away());
  });
});
