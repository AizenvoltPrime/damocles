// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { installPlatformBridge } from '@/composables/usePlatformBridge';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import { FORM_APIS, type BuiltinProviderModels, type UserModelProvider, type UserModelsState } from '@shared/user-models';
import type { OverlayHostActionResult, OverlaySettingsHost, OverlaySettingsScope, OverlaySettingsScopes, PopupAnswer } from '../../preload/overlay-channels';
import OverlayApp from '../overlay/OverlayApp.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { addSettingsMessages } from '../overlay/settings/settings-messages';
import { shellI18n } from '../i18n';
import webviewEl from '@/i18n/locales/el.json' with { type: 'json' };
import shellEl from '../locales/el.json' with { type: 'json' };
import { FakeResizeObserver, fakeOverlayApi } from './fakes';

// The desktop settings overlay of a chat on gpu-box: the host tab's disconnected block, Connect, Update and
// Add to gpu-box, which main runs, and the scope tabs' arrow keys.
const api = fakeOverlayApi();
const settingsBridge = createOverlaySettingsBridge(api);
installPlatformBridge(settingsBridge);
addSettingsMessages();

const HOST = 'gpu-box';
type HostFacts = Omit<OverlaySettingsHost, 'name'>;
// gpu-box has a saved record on this computer, so main connects it
const ONLINE: HostFacts = { hostId: 'h-gpu', connected: true };
const OFFLINE: HostFacts = { hostId: 'h-gpu', connected: false, attention: 'offline' };
const scopes = (active: OverlaySettingsScope, host: HostFacts = ONLINE): OverlaySettingsScopes => ({ host: { name: HOST, ...host }, active });
const pushHost = (host: HostFacts): void => api.settingsScopeHost({ name: HOST, ...host });
const mounted: VueWrapper[] = [];
let pinia: Pinia;

const text = (message: string, ...args: LocalizedText['args'] & unknown[]): LocalizedText => (args.length > 0 ? { message, args } : { message });
const q = (selector: string): HTMLElement | null => document.querySelector<HTMLElement>(selector);
const id = (testId: string): HTMLElement | null => q(`[data-testid="${testId}"]`);
const tab = (name: 'user' | 'host' | 'project'): HTMLElement => id(`settings-scope-${name}`)!;
// a provider row's reason line, without its action
const reasonLine = (row: string): string => q(`[data-testid="user-provider-row-${row}"] [data-testid="user-provider-reason"] > span`)!.textContent!.trim();
const press = (target: HTMLElement, key: string): void => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
};
const choose = (target: HTMLElement): void => {
  target.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }));
};

// the frames a leaving reason's transition waits for before it finishes
async function frames(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await flushPromises();
  }
}

// A call main has not answered yet, answered by the test.
function held<T>(): { promise: Promise<PopupAnswer<T>>; answer: (value: T) => void } {
  let answer!: (value: T) => void;
  const promise = new Promise<PopupAnswer<T>>((resolve) => { answer = (value) => resolve({ ok: true, value }); });
  return { promise, answer };
}

async function openOn(active: OverlaySettingsScope, host?: HostFacts): Promise<void> {
  mounted.push(mount(OverlayApp, {
    props: { api, settingsBridge },
    global: { plugins: [shellI18n, pinia], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  }));
  await flushPromises();
  api.request('s1', { kind: 'settings', generation: 1, section: 'accounts', scopes: scopes(active, host) });
  await flushPromises();
}

// core's first messages to the attached view: the keys its tab may write, then its list of models
async function core(writableKeys: string[] | undefined, models: UserModelsState): Promise<void> {
  const store = useSettingsStore();
  api.settingsMessage({ type: 'hostCapabilities', capabilities: { ...VSCODE_HOST_CAPABILITIES, settingsInPanel: false } });
  api.settingsMessage({ type: 'settingsUpdate', settings: store.currentSettings, workspaceWritable: true, ...(writableKeys ? { writableKeys } : {}) });
  api.settingsMessage({ type: 'userModelsState', state: models });
  await flushPromises();
}

function provider(over: Partial<UserModelProvider>): UserModelProvider {
  return {
    id: 'vllm',
    name: 'vLLM',
    formName: 'vLLM',
    origin: { kind: 'user', label: text('Yours') },
    status: { kind: 'noKeyNeeded', text: text('No key needed') },
    meta: text('{0} models', 2),
    pickable: true,
    managed: true,
    preset: 'vllm',
    location: { kind: 'direct' },
    baseUrl: 'http://10.0.4.20:8000/v1',
    api: 'openai-completions',
    apiKey: 'none',
    keyless: true,
    headers: [],
    models: [],
    ...over,
  };
}

const KIMI: BuiltinProviderModels = {
  account: 'kimi-coding',
  provider: 'kimi-coding',
  providerName: 'Kimi Code',
  supports: { extras: true, overrides: true, route: true },
  extras: [{ id: 'kimi-k3-preview', value: 'kimi-coding/kimi-k3-preview', name: 'kimi-k3-preview', definition: { id: 'kimi-k3-preview' }, effortLevels: [] }],
  listed: [],
  overrides: [],
  credential: text('Kimi Code key'),
  hostReason: { reason: 'add-to-host', host: HOST, text: text('Not on {0} yet', HOST), action: text('Add to {0}', HOST) },
};
// the same extras, held back from gpu-box's daemon, which predates their chat template variables
const WAITING_KIMI: BuiltinProviderModels = { ...KIMI, hostReason: { reason: 'needs-update', host: HOST, text: text('Needs a newer Damocles on {0}', HOST), action: text('Update') } };

function state(providers: UserModelProvider[], over: Partial<UserModelsState> = {}): UserModelsState {
  return { providers, chatApis: [...FORM_APIS], reservedIds: [], builtins: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [{ id: 'h-gpu', name: HOST }] }, ...over };
}

const userTab = (over: Partial<UserModelsState> = {}): UserModelsState => state([
  provider({
    id: 'lab',
    name: 'Office LiteLLM',
    reason: { reason: 'endpoint-host-offline', detail: { host: HOST }, text: text('{0} is not connected', HOST) },
  }),
  provider({
    id: 'llama',
    name: 'Home llama.cpp',
    reason: { reason: 'needs-update', detail: { host: HOST }, text: text('Needs a newer Damocles on {0}', HOST) },
  }),
], {
  builtins: [KIMI],
  chat: { hostId: 'h-gpu', host: HOST, note: text('This chat runs on {0}.', HOST), reach: { direct: text('d'), directLoopback: text('l'), thisComputer: text('t'), hosts: [] } },
  ...over,
});

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  for (const method of [api.setSettingsScope, api.connectScopeHost, api.updateScopeHost, api.addToScopeHost, api.signInScopeHost]) vi.mocked(method).mockClear();
  vi.mocked(api.setSettingsScope).mockImplementation(async (scope) => ({ ok: true, value: scope }));
  document.documentElement.setAttribute('data-reduced-motion', '');
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe("the host tab's own list while its host is not connected", () => {
  it('shows the Connect block in place of the waiting list, keeps it usable, and lands on the list once main attached the tab again', async () => {
    await openOn('machine');
    await core(['damocles.explore.model'], state([provider({ origin: { kind: 'host', label: text('From this host') } })], { scope: 'host' }));
    expect(id('host-list-heading')!.textContent!.trim()).toBe("gpu-box's own list");

    api.settingsAway('offline');
    pushHost(OFFLINE);
    await flushPromises();
    const block = id('host-list-disconnected')!;
    expect(block.textContent).toContain("gpu-box's own list");
    expect(block.textContent).toContain('Connect to gpu-box to see and edit its list.');
    expect(id('settings-scope-host-dot')!.hasAttribute('data-off')).toBe(true);
    // the block says it, so Models & accounts shows no banner over a dimmed page; the announcement stays
    expect(id('settings-scope-away')).toBeNull();
    expect(id('settings-scope-away-announcement')!.textContent!.trim()).toBe('gpu-box is offline.');
    expect(id('settings-content')!.hasAttribute('inert')).toBe(false);
    expect(id('user-provider-row-vllm')).toBeNull();

    const call = held<OverlayHostActionResult>();
    vi.mocked(api.connectScopeHost).mockReturnValueOnce(call.promise);
    const connect = id('host-list-connect')!;
    expect(connect.getAttribute('aria-label')).toBe('Connect: gpu-box');
    connect.click();
    await flushPromises();
    expect(api.connectScopeHost).toHaveBeenCalledTimes(1);
    expect(connect.getAttribute('aria-disabled')).toBe('true');
    expect(connect.querySelector('.d-spinning')).not.toBeNull();
    connect.click();
    await flushPromises();
    expect(api.connectScopeHost).toHaveBeenCalledTimes(1);

    // main re-attaches the waiting tab by itself once the host's core is ready
    call.answer({ ok: true });
    pushHost(ONLINE);
    api.settingsAttached(2, scopes('machine'), { authority: 'local', chat: 'chat-1' });
    api.settingsAway(null);
    await core(['damocles.explore.model'], state([provider({ origin: { kind: 'host', label: text('From this host') } })], { scope: 'host' }));
    expect(id('host-list-disconnected')).toBeNull();
    expect(id('user-provider-row-vllm')).not.toBeNull();
    expect(document.activeElement).toBe(id('host-list-heading'));
    expect(api.setSettingsScope).not.toHaveBeenCalled();
  });

  it('shows the block on the host tab of a modal that opened while its host was offline, attaches the tab once Connect answers, and lands on its list', async () => {
    await openOn('user', OFFLINE);
    await core(undefined, userTab());
    choose(tab('host'));
    await flushPromises();
    expect(api.setSettingsScope).not.toHaveBeenCalled();
    expect(tab('host').getAttribute('aria-selected')).toBe('true');
    expect(id('host-list-disconnected')).not.toBeNull();
    // the User tab's list belongs to the attached core, never shown under the host tab
    expect(id('user-provider-row-lab')).toBeNull();
    expect(id('settings-scope-banner')).toBeNull();
    // the host tab's file is its host's, which no attach reaches yet
    expect(id('settings-footer')).toBeNull();

    // main says the host is connected before it answers, and attaches the tab before it answers that
    vi.mocked(api.connectScopeHost).mockImplementationOnce(async () => {
      pushHost(ONLINE);
      return { ok: true, value: { ok: true } };
    });
    vi.mocked(api.setSettingsScope).mockImplementationOnce(async (scope) => {
      api.settingsAttached(2, scopes('machine'), { authority: 'local', chat: 'chat-1' });
      return { ok: true, value: scope };
    });
    id('host-list-connect')!.click();
    await flushPromises();
    expect(api.connectScopeHost).toHaveBeenCalledTimes(1);
    expect(api.setSettingsScope).toHaveBeenCalledTimes(1);
    expect(api.setSettingsScope).toHaveBeenCalledWith('machine');
    await core(['damocles.explore.model'], state([provider({ origin: { kind: 'host', label: text('From this host') } })], { scope: 'host' }));
    expect(id('user-provider-row-vllm')).not.toBeNull();
    expect(document.activeElement).toBe(id('host-list-heading'));
    expect(id('settings-footer')).not.toBeNull();
  });

  it('goes back to the User tab and its list from the host tab shown without an attach', async () => {
    await openOn('user', OFFLINE);
    await core(undefined, userTab());
    choose(tab('host'));
    await flushPromises();
    choose(tab('user'));
    await flushPromises();
    expect(api.setSettingsScope).not.toHaveBeenCalled();
    expect(tab('user').getAttribute('aria-selected')).toBe('true');
    expect(id('user-provider-row-lab')).not.toBeNull();
  });

  // a Connect could only fail with belowFloor, so the block offers what mends it, in the update banner's words
  it('offers Check for updates instead of Connect for a host this app is too old for', async () => {
    const outdated: HostFacts = { ...OFFLINE, appOutdated: { outdated: 'floor', serverVersion: '4.2.0' }, canCheckForUpdates: true };
    await openOn('user', outdated);
    await core(undefined, userTab());
    expect(id('user-provider-row-lab')).not.toBeNull();
    expect(id('user-provider-connect')).toBeNull();
    choose(tab('host'));
    await flushPromises();
    expect(id('host-list-away')!.dataset.state).toBe('appOutdated');
    expect(id('host-list-away-text')!.textContent!.trim()).toBe('gpu-box needs Damocles 4.2.0 or later. Update this app to use it.');
    expect(id('host-list-connect')).toBeNull();
    vi.mocked(api.hostUpdateAction).mockClear();
    id('host-list-checkForUpdates')!.click();
    await flushPromises();
    expect(api.hostUpdateAction).toHaveBeenCalledWith('h-gpu', 'checkForUpdates');
    expect(api.connectScopeHost).not.toHaveBeenCalled();
  });

  it("says a removed server's words with Connect, which installs it again", async () => {
    await openOn('user', { ...OFFLINE, removed: { by: 'LAPTOP' } });
    await core(undefined, userTab());
    choose(tab('host'));
    await flushPromises();
    expect(id('host-list-away-text')!.textContent!.trim()).toBe('The Damocles server on gpu-box was removed from LAPTOP. Connect to install it again.');
    vi.mocked(api.connectScopeHost).mockResolvedValueOnce({ ok: true, value: { ok: true } });
    id('host-list-connect')!.click();
    await flushPromises();
    expect(api.connectScopeHost).toHaveBeenCalledTimes(1);
  });
});

describe('the host as the main window shows it, after the grace', () => {
  const hostList = (): UserModelsState => state([provider({ origin: { kind: 'host', label: text('From this host') } })], { scope: 'host' });
  const dot = (): HTMLElement => id('settings-scope-host-dot')!;
  const described = (): string | undefined => {
    const ref = tab('host').getAttribute('aria-describedby');
    return ref === null ? undefined : document.getElementById(ref)!.textContent!.trim();
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows nothing for a heartbeat blip shorter than OFFLINE_GRACE_MS, keeping an open host provider's page; past it changes the tab once, and a resume restores it once", async () => {
    await openOn('machine');
    await core(['damocles.explore.model'], hostList());
    id('user-provider-edit')!.click();
    await flushPromises();
    expect(id('endpoint-form')).not.toBeNull();
    const states: string[] = [];
    const sample = (): void => {
      const shown = dot().dataset.state!;
      if (states.at(-1) !== shown) states.push(shown);
    };
    sample();

    // main publishes the raw suspect phase and its raw wait at once
    const since = Date.now();
    pushHost({ ...ONLINE, connected: false, reconnect: { phase: 'suspect', since } });
    api.settingsAway('reconnecting');
    await flushPromises();
    for (let step = 0; step < 19; step++) {
      await vi.advanceTimersByTimeAsync(100);
      sample();
    }
    expect(states).toEqual(['connected']);
    expect(id('settings-scope-away')).toBeNull();
    expect(id('settings-scope-away-announcement')!.textContent!.trim()).toBe('');
    expect(id('settings-content')!.hasAttribute('inert')).toBe(false);
    expect(described()).toBeUndefined();
    expect(id('endpoint-form')).not.toBeNull();

    // past the grace: main's reconnecting state, never Connect, and the page stays under it
    await vi.advanceTimersByTimeAsync(100);
    sample();
    pushHost({ ...ONLINE, connected: false, reconnect: { phase: 'waiting', since, retryAt: Date.now() + 3000 } });
    await flushPromises();
    for (let step = 0; step < 10; step++) {
      await vi.advanceTimersByTimeAsync(300);
      sample();
    }
    expect(states).toEqual(['connected', 'reconnecting']);
    expect(dot().classList.contains('d-pulsing')).toBe(true);
    expect(id('settings-scope-away')!.dataset.state).toBe('reconnecting');
    expect(id('settings-scope-away-text')!.textContent!.trim()).toBe('Reconnecting to gpu-box…');
    expect(described()).toBe('Reconnecting to gpu-box…');
    expect(id('host-list-disconnected')).toBeNull();
    expect(id('endpoint-form')).not.toBeNull();

    pushHost(ONLINE);
    api.settingsAway(null);
    await flushPromises();
    sample();
    await vi.advanceTimersByTimeAsync(3000);
    sample();
    expect(states).toEqual(['connected', 'reconnecting', 'connected']);
    expect(described()).toBeUndefined();
    expect(id('endpoint-form')).not.toBeNull();
  });

  it("keeps Add to gpu-box usable through a blip on the User tab, and holds it only once the host shows away", async () => {
    await openOn('user');
    await core(undefined, userTab());
    const add = id('host-add-button')!;
    pushHost({ ...ONLINE, connected: false, reconnect: { phase: 'suspect', since: Date.now() } });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1999);
    expect(add.getAttribute('aria-disabled')).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(add.getAttribute('aria-disabled')).toBe('true');
    pushHost(ONLINE);
    await flushPromises();
    expect(add.getAttribute('aria-disabled')).toBeNull();
  });

  it("shows the host tab of a host that is away with the host's own state, its countdown, and main's actions for it", async () => {
    const since = Date.now() - 10_000;
    await openOn('user', { ...ONLINE, connected: false, reconnect: { phase: 'waiting', since, retryAt: Date.now() + 5000 } });
    await core(undefined, userTab());
    choose(tab('host'));
    await flushPromises();
    expect(api.setSettingsScope).not.toHaveBeenCalled();
    expect(id('host-list-disconnected')).not.toBeNull();
    // a running reconnect is main's to finish: its words, no Connect
    expect(id('host-list-away')!.dataset.state).toBe('reconnecting');
    expect(id('host-list-away-text')!.textContent!.trim()).toBe('Reconnecting to gpu-box in 5 s');
    expect(id('host-list-connect')).toBeNull();
    expect(id('settings-scope-away-announcement')!.textContent!.trim()).toBe('Reconnecting to gpu-box…');
    expect(described()).toBe('Reconnecting to gpu-box…');
    await vi.advanceTimersByTimeAsync(1000);
    expect(id('host-list-away-text')!.textContent!.trim()).toBe('Reconnecting to gpu-box in 4 s');

    // each state's words swap in once the last ones left
    pushHost({ ...ONLINE, connected: false, reconnect: { phase: 'signIn', since } });
    await frames();
    expect(id('host-list-away')!.dataset.state).toBe('signIn');
    id('host-list-signIn')!.click();
    await flushPromises();
    expect(api.signInScopeHost).toHaveBeenCalledTimes(1);

    pushHost({ ...ONLINE, connected: false, reconnect: { phase: 'failed', since, code: 'authFailed' } });
    await frames();
    expect(id('host-list-away-text')!.textContent!.trim()).toBe("Couldn't reconnect to gpu-box");
    expect(described()).toBe("Couldn't reconnect to gpu-box");

    // a failed attempt says its code as the Connect dialog does, in the language shown
    vi.mocked(api.connectScopeHost).mockResolvedValueOnce({ ok: true, value: { ok: false, failure: { code: 'permissionDenied', params: {} } } });
    id('host-list-connect')!.click();
    await flushPromises();
    expect(id('host-list-connect-failed')!.textContent!.trim()).toBe('gpu-box refused the sign-in. Check your key, agent or password.');
    expect(id('host-list-connect')!.getAttribute('aria-disabled')).toBeNull();
    shellI18n.global.mergeLocaleMessage('el', shellEl);
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(id('host-list-connect-failed')!.textContent!.trim()).toBe('Το gpu-box απέρριψε τη σύνδεση χρήστη. Ελέγξτε το κλειδί, τον agent ή τον κωδικό σας.');
    shellI18n.global.locale.value = 'en';
    // a pending repair in the words for the count of hosts it names, their list joined in the language shown
    const pending = { code: 'repairPending', params: { folder: '/home/ci/.damocles', hosts: 'build-02 build-03' } } as const;
    for (const [locale, said] of [['en', 'build-02 and build-03 still run Damocles from the folder'], ['el', 'Τα build-02 και build-03 εκτελούν ακόμη το Damocles από τον φάκελο']] as const) {
      shellI18n.global.locale.value = locale;
      vi.mocked(api.connectScopeHost).mockResolvedValueOnce({ ok: true, value: { ok: false, failure: pending } });
      id('host-list-connect')!.click();
      await flushPromises();
      expect(id('host-list-connect-failed')!.textContent, locale).toContain(said);
    }
    shellI18n.global.locale.value = 'en';
    // main's own refusal is its text
    vi.mocked(api.connectScopeHost).mockResolvedValueOnce({ ok: true, value: { ok: false, error: text('The settings are re-attaching to another chat.') } });
    id('host-list-connect')!.click();
    await flushPromises();
    expect(id('host-list-connect-failed')!.textContent!.trim()).toBe('The settings are re-attaching to another chat.');
    vi.mocked(api.connectScopeHost).mockResolvedValueOnce({ ok: true, value: { ok: false } });
    id('host-list-connect')!.click();
    await flushPromises();
    expect(id('host-list-connect-failed')!.textContent!.trim()).toBe("Couldn't connect to gpu-box.");

    // the log opens as editor tabs behind the modal, which makes way for them
    vi.mocked(api.showHostLog).mockClear();
    id('host-list-showLog')!.click();
    await flushPromises();
    expect(api.showHostLog).toHaveBeenCalledWith('h-gpu');
  });

  it("keeps main's failure and its actions inside the Connect block of the attached host tab", async () => {
    await openOn('machine');
    await core(['damocles.explore.model'], hostList());
    pushHost({ ...ONLINE, connected: false, reconnect: { phase: 'failed', since: Date.now() - 60_000, code: 'authFailed' } });
    api.settingsAway('failed');
    await flushPromises();
    expect(id('settings-scope-away')).toBeNull();
    expect(id('host-list-away')!.dataset.state).toBe('failed');
    expect(id('host-list-connect')).not.toBeNull();
    expect(id('host-list-showLog')).not.toBeNull();

    // Edit host is the host's row in Remote hosts, which the User tab lists
    id('host-list-editHost')!.click();
    await flushPromises();
    expect(api.setSettingsScope).toHaveBeenCalledWith('user');
    expect(tab('user').getAttribute('aria-selected')).toBe('true');
  });
});

describe("the User tab of a chat on gpu-box", () => {
  it("connects the host from a row's reason, every Connect busy until main answers", async () => {
    await openOn('user', OFFLINE);
    await core(undefined, userTab());
    expect(id('user-models-chat-note')!.textContent!.trim()).toBe('This chat runs on gpu-box.');
    const row = id('user-provider-row-lab')!;
    expect(row.querySelector('[data-testid="user-provider-reason"]')!.textContent).toContain('gpu-box is not connected');
    const call = held<OverlayHostActionResult>();
    vi.mocked(api.connectScopeHost).mockReturnValueOnce(call.promise);
    const connect = row.querySelector<HTMLElement>('[data-testid="user-provider-connect"]')!;
    expect(connect.getAttribute('aria-label')).toBe('Connect: gpu-box');
    connect.click();
    await flushPromises();
    expect(connect.getAttribute('aria-disabled')).toBe('true');
    expect(connect.querySelector('.d-spinning')).not.toBeNull();
    // the host turns connected before main answers, and main re-attaches the User tab for it: Connect stays busy
    pushHost(ONLINE);
    api.settingsAttached(2, scopes('user'), { authority: 'local', chat: 'chat-1' });
    await core(undefined, userTab());
    expect(id('user-provider-connect')!.getAttribute('aria-disabled')).toBe('true');

    call.answer({ ok: true });
    await flushPromises();
    expect(connect.getAttribute('aria-disabled')).toBeNull();
    // core's next list drops the reason, and the row's name is no longer dimmed
    api.settingsMessage({ type: 'userModelsState', state: userTab({ providers: [provider({ id: 'lab', name: 'Office LiteLLM' })] }) });
    await frames();
    expect(id('user-provider-row-lab')!.hasAttribute('data-unavailable')).toBe(false);
    expect(id('user-provider-reason')).toBeNull();
  });

  it("keeps Update busy from main's start of the update until the host's newer daemon answers", async () => {
    await openOn('user', { ...ONLINE, needsUpdate: true });
    await core(undefined, userTab());
    const update = id('user-provider-update')!;
    expect(update.getAttribute('aria-label')).toBe('Update: gpu-box');
    update.click();
    await flushPromises();
    expect(api.updateScopeHost).toHaveBeenCalledTimes(1);
    // main answered that the old daemon stopped; the new one has not answered yet
    expect(update.getAttribute('aria-disabled')).toBe('true');
    expect(update.querySelector('.d-spinning')).not.toBeNull();
    update.click();
    await flushPromises();
    expect(api.updateScopeHost).toHaveBeenCalledTimes(1);

    pushHost(ONLINE);
    await flushPromises();
    expect(update.getAttribute('aria-disabled')).toBeNull();
  });

  it('offers Update again when the user keeps the old daemon', async () => {
    await openOn('user', { ...ONLINE, needsUpdate: true });
    await core(undefined, userTab());
    vi.mocked(api.updateScopeHost).mockResolvedValueOnce({ ok: true, value: { outcome: 'kept' } });
    const update = id('user-provider-update')!;
    update.click();
    await flushPromises();
    expect(update.getAttribute('aria-disabled')).toBeNull();
    expect(id('user-provider-action-failed')).toBeNull();
  });

  it("stops Update's spinner when main says the host already runs this build, though the row still says it needs one", async () => {
    await openOn('user', { ...ONLINE, needsUpdate: true });
    await core(undefined, userTab());
    vi.mocked(api.updateScopeHost).mockResolvedValueOnce({ ok: true, value: { outcome: 'current' } });
    const update = id('user-provider-update')!;
    update.click();
    await flushPromises();
    expect(update.getAttribute('aria-disabled')).toBeNull();
    expect(update.querySelector('.d-spinning')).toBeNull();
  });

  it("shows main's reason an Update failed under its row, and offers it again", async () => {
    await openOn('user', { ...ONLINE, needsUpdate: true });
    await core(undefined, userTab());
    vi.mocked(api.updateScopeHost).mockResolvedValueOnce({ ok: true, value: { outcome: 'failed', error: text('{0} did not stop its old server.', HOST) } });
    const update = id('user-provider-update')!;
    update.click();
    await flushPromises();
    expect(update.getAttribute('aria-disabled')).toBeNull();
    expect(id('user-provider-action-failed')!.textContent!.trim()).toBe('gpu-box did not stop its old server.');
  });

  it("says a refused Connect failed under its row and frees every Connect, rather than leaving the rejection unhandled", async () => {
    await openOn('user', OFFLINE);
    await core(undefined, userTab());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.connectScopeHost).mockRejectedValueOnce(new Error('No handler'));
    const connect = id('user-provider-connect')!;
    connect.click();
    await flushPromises();
    expect(connect.getAttribute('aria-disabled')).toBeNull();
    expect(id('user-provider-action-failed')!.textContent!.trim()).toBe("Couldn't connect to gpu-box.");
    expect(errors).toHaveBeenCalledWith('[settings] main refused the Connect', expect.any(Error));
    errors.mockRestore();
  });

  it("says why a row's Connect attempt failed in the Connect dialog's words, in Greek too", async () => {
    await openOn('user', OFFLINE);
    await core(undefined, userTab());
    vi.mocked(api.connectScopeHost).mockResolvedValueOnce({ ok: true, value: { ok: false, failure: { code: 'permissionDenied', params: {} } } });
    id('user-provider-connect')!.click();
    await flushPromises();
    expect(id('user-provider-action-failed')!.textContent!.trim()).toBe('gpu-box refused the sign-in. Check your key, agent or password.');
    shellI18n.global.mergeLocaleMessage('el', shellEl);
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(id('user-provider-action-failed')!.textContent!.trim()).toBe('Το gpu-box απέρριψε τη σύνδεση χρήστη. Ελέγξτε το κλειδί, τον agent ή τον κωδικό σας.');
  });

  it("offers no Connect for a host this computer has no saved record of, which main cannot connect", async () => {
    await openOn('user', { connected: false, attention: 'offline' });
    await core(undefined, userTab());
    expect(id('user-provider-reason')).not.toBeNull();
    expect(id('user-provider-connect')).toBeNull();
    choose(tab('host'));
    await flushPromises();
    expect(id('host-list-disconnected')).not.toBeNull();
    expect(id('host-list-connect')).toBeNull();
  });

  it("offers a row's Connect only for the scope host, never for a reason that names another host", async () => {
    await openOn('user', OFFLINE);
    await core(undefined, userTab({
      providers: [provider({ id: 'lab', name: 'Office LiteLLM', reason: { reason: 'endpoint-host-offline', detail: { host: 'laptop-2', hostId: 'h-lap' }, text: text('{0} is not connected', 'laptop-2') } })],
    }));
    expect(id('user-provider-reason')).not.toBeNull();
    expect(id('user-provider-connect')).toBeNull();
  });

  it("words a row whose host this app is too old for as the Connect block does, with this computer's name and no Connect", async () => {
    await openOn('user', { ...OFFLINE, appOutdated: { outdated: 'runs', serverVersion: '9.1.0' } });
    // the engine names the host as it last heard of it, and never knows this app is too old for it
    await core(undefined, userTab({
      providers: [provider({ id: 'lab', name: 'Office LiteLLM', reason: { reason: 'endpoint-host-offline', detail: { host: 'old-name' }, text: text('{0} is not connected', 'old-name') } })],
    }));
    expect(reasonLine('lab')).toBe('gpu-box runs Damocles 9.1.0. Update this app to use it.');
    expect(id('user-provider-connect')).toBeNull();

    pushHost({ ...OFFLINE, appOutdated: { outdated: 'floor', serverVersion: '9.2.0' } });
    await flushPromises();
    expect(reasonLine('lab')).toBe('gpu-box needs Damocles 9.2.0 or later. Update this app to use it.');
    shellI18n.global.mergeLocaleMessage('el', shellEl);
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(reasonLine('lab')).toBe('Το gpu-box χρειάζεται Damocles 9.2.0 ή νεότερο. Ενημερώστε αυτή την εφαρμογή για να το χρησιμοποιήσετε.');
  });

  it("words a row whose host's server was removed with the removal, and offers Connect, which installs it again", async () => {
    await openOn('user', { ...OFFLINE, removed: { by: 'laptop-2' } });
    await core(undefined, userTab());
    expect(reasonLine('lab')).toBe('The Damocles server on gpu-box was removed from laptop-2. Connect to install it again.');
    expect(id('user-provider-connect')).not.toBeNull();
  });

  it("names an offline row's host as this computer does, never as the engine last heard of it", async () => {
    await openOn('user', OFFLINE);
    await core(undefined, userTab({
      providers: [provider({ id: 'lab', name: 'Office LiteLLM', reason: { reason: 'endpoint-host-offline', detail: { host: 'old-name' }, text: text('{0} is not connected', 'old-name') } })],
    }));
    expect(reasonLine('lab')).toBe('gpu-box is not connected');
    expect(id('user-provider-connect')!.getAttribute('aria-label')).toBe('Connect: gpu-box');
  });

  it("words a row whose endpoint lives on another saved host from main's facts of that host, and a forgotten host unnamed", async () => {
    await openOn('user');
    api.settingsHostNames({ 'h-gpu': { name: HOST }, 'h-lap': { name: 'laptop-2', appOutdated: { outdated: 'runs', serverVersion: '9.1.0' } } });
    await core(undefined, userTab({
      providers: [
        provider({ id: 'lab', name: 'Office LiteLLM', reason: { reason: 'endpoint-host-offline', detail: { host: 'lap', hostId: 'h-lap' }, text: text('{0} is not connected', 'lap') } }),
        provider({ id: 'gone', name: 'Gone vLLM', reason: { reason: 'endpoint-host-offline', detail: { host: 'gone-box', hostId: 'h-gone' }, text: text('{0} is not connected', 'gone-box') } }),
      ],
    }));
    expect(reasonLine('lab')).toBe('laptop-2 runs Damocles 9.1.0. Update this app to use it.');
    expect(reasonLine('gone')).toBe('The computer this model runs on is not connected');

    api.settingsHostNames({ 'h-gpu': { name: HOST }, 'h-lap': { name: 'laptop-2', removed: {} } });
    await flushPromises();
    expect(reasonLine('lab')).toBe('The Damocles server was removed from laptop-2. Connect to install it again.');
    api.settingsHostNames({ 'h-gpu': { name: HOST }, 'h-lap': { name: 'Laptop 2' } });
    await flushPromises();
    expect(reasonLine('lab')).toBe('Laptop 2 is not connected');
  });

  it("words a host that needs a newer Damocles with this computer's name for it", async () => {
    await openOn('user', { ...ONLINE, needsUpdate: true });
    await core(undefined, userTab({
      providers: [provider({ id: 'llama', name: 'Home llama.cpp', reason: { reason: 'needs-update', detail: { host: 'old-name' }, text: text('Needs a newer Damocles on {0}', 'old-name') } })],
    }));
    expect(reasonLine('llama')).toBe('Needs a newer Damocles on gpu-box');
    expect(id('user-provider-update')!.getAttribute('aria-label')).toBe('Update: gpu-box');
  });

  it("adds this computer's Kimi Code extras to gpu-box's own list from its row, and says so", async () => {
    await openOn('user');
    await core(undefined, userTab());
    const subrow = id('host-add-subrow')!;
    expect(subrow.textContent).toContain('kimi-k3-preview');
    expect(subrow.textContent).toContain('Not on gpu-box yet');
    const call = held<OverlayHostActionResult>();
    vi.mocked(api.addToScopeHost).mockReturnValueOnce(call.promise);
    const add = id('host-add-button')!;
    expect(add.textContent!.trim()).toBe('Add to gpu-box');
    add.click();
    await flushPromises();
    expect(api.addToScopeHost).toHaveBeenCalledWith('kimi-coding');
    expect(add.getAttribute('aria-disabled')).toBe('true');

    call.answer({ ok: true });
    await flushPromises();
    expect(id('host-add-done')!.textContent!.trim()).toBe('Added to gpu-box.');
    expect(id('host-add-button')).toBeNull();
    // core's next list reports the entry present; the answer stays on the row
    const { hostReason: _present, ...present } = KIMI;
    api.settingsMessage({ type: 'userModelsState', state: userTab({ builtins: [present] }) });
    await flushPromises();
    expect(id('host-add-done')!.textContent!.trim()).toBe('Added to gpu-box.');
    // main re-attaches the User tab when the host's facts change; the same page stays, with the answer on it
    api.settingsAttached(2, scopes('user'), { authority: 'local', chat: 'chat-1' });
    await core(undefined, userTab({ builtins: [present] }));
    expect(id('host-add-done')!.textContent!.trim()).toBe('Added to gpu-box.');
  });

  it("says this computer's Kimi Code extras wait for gpu-box's update, and runs Update from the row as a provider row does", async () => {
    await openOn('user', { ...ONLINE, needsUpdate: true });
    await core(undefined, userTab({ builtins: [WAITING_KIMI] }));
    const subrow = id('host-add-subrow')!;
    expect(subrow.textContent).toContain('kimi-k3-preview');
    expect(id('host-add-reason')!.textContent!.trim()).toBe('Needs a newer Damocles on gpu-box');
    expect(id('host-add-button')).toBeNull();
    vi.mocked(api.updateScopeHost).mockResolvedValueOnce({ ok: true, value: { outcome: 'failed', error: text('{0} did not stop its old server.', HOST) } });
    const update = id('host-add-update')!;
    expect(update.textContent!.trim()).toBe('Update');
    expect(update.getAttribute('aria-label')).toBe('Update: gpu-box');
    update.click();
    await flushPromises();
    expect(api.updateScopeHost).toHaveBeenCalledTimes(1);
    expect(api.addToScopeHost).not.toHaveBeenCalled();
    expect(id('host-add-error')!.textContent!.trim()).toBe('gpu-box did not stop its old server.');

    // main started the update: every Update of the page is busy until the newer daemon answers
    id('host-add-update')!.click();
    await flushPromises();
    expect(api.updateScopeHost).toHaveBeenCalledTimes(2);
    expect(id('host-add-update')!.getAttribute('aria-disabled')).toBe('true');
    expect(id('user-provider-update')!.getAttribute('aria-disabled')).toBe('true');
    pushHost(ONLINE);
    await flushPromises();
    expect(id('host-add-update')!.getAttribute('aria-disabled')).toBeNull();
  });

  it("offers no Update on a built-in row for a host this computer has no saved record of", async () => {
    await openOn('user', { connected: true, needsUpdate: true });
    await core(undefined, userTab({ builtins: [WAITING_KIMI] }));
    expect(id('host-add-reason')!.textContent!.trim()).toBe('Needs a newer Damocles on gpu-box');
    expect(id('host-add-update')).toBeNull();
  });

  it("shows main's refusal of the add and offers it again", async () => {
    await openOn('user');
    await core(undefined, userTab());
    vi.mocked(api.addToScopeHost).mockResolvedValueOnce({ ok: true, value: { ok: false, error: text('{0} runs a Damocles without user models.', HOST) } });
    id('host-add-button')!.click();
    await flushPromises();
    expect(id('host-add-error')!.textContent!.trim()).toBe('gpu-box runs a Damocles without user models.');
    expect(id('host-add-button')!.getAttribute('aria-disabled')).toBeNull();
  });

  it('says a refused add failed in the language shown, also after the language changes', async () => {
    await openOn('user');
    await core(undefined, userTab());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.addToScopeHost).mockRejectedValueOnce(new Error('No handler'));
    id('host-add-button')!.click();
    await flushPromises();
    expect(id('host-add-error')!.textContent!.trim()).toBe("Couldn't add to gpu-box.");
    expect(id('host-add-button')!.getAttribute('aria-disabled')).toBeNull();
    expect(errors).toHaveBeenCalledWith('[settings] main refused Add to host', expect.any(Error));
    errors.mockRestore();
    shellI18n.global.mergeLocaleMessage('el', { settingsModal: webviewEl.settingsModal });
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(id('host-add-error')!.textContent!.trim()).toBe('Δεν ήταν δυνατή η προσθήκη στο gpu-box.');
  });

  it('frees Add once main answers that the modal is leaving', async () => {
    await openOn('user');
    await core(undefined, userTab());
    vi.mocked(api.addToScopeHost).mockResolvedValueOnce({ ok: false, reason: 'closed' });
    const add = id('host-add-button')!;
    add.click();
    await flushPromises();
    expect(add.getAttribute('aria-disabled')).toBeNull();
    expect(id('host-add-error')).toBeNull();
  });

  it('moves between the scope tabs with the arrow keys, wrapping at the ends, and attaches only the tab chosen', async () => {
    await openOn('user');
    await core(undefined, userTab());
    tab('user').focus();
    press(tab('user'), 'ArrowRight');
    await flushPromises();
    expect(document.activeElement).toBe(tab('host'));
    press(tab('host'), 'ArrowRight');
    await flushPromises();
    expect(document.activeElement).toBe(tab('project'));
    press(tab('project'), 'ArrowRight');
    await flushPromises();
    expect(document.activeElement).toBe(tab('user'));
    press(tab('user'), 'ArrowLeft');
    await flushPromises();
    expect(document.activeElement).toBe(tab('project'));
    press(tab('project'), 'ArrowLeft');
    await flushPromises();
    expect(document.activeElement).toBe(tab('host'));
    expect(api.setSettingsScope).not.toHaveBeenCalled();
    expect(tab('user').getAttribute('aria-selected')).toBe('true');
    press(tab('host'), 'Enter');
    await flushPromises();
    expect(api.setSettingsScope).toHaveBeenCalledWith('machine');
  });
});
