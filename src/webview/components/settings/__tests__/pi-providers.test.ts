// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { applyLocale, i18n } from '@/i18n';
import { useSettingsStore, type KeyProviderStatus } from '@/stores/useSettingsStore';
import { CATALOG_SEARCH_DEBOUNCE_MS } from '../models/endpoint-presets';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import type { ProviderSignInState } from '@shared/types/settings';
import {
  FORM_APIS,
  PROVIDER_CATALOG_PAGE_MAX,
  type BuiltinProviderModels,
  type ExtensionProviderView,
  type PiProviderView,
  type ProviderCatalogRow,
  type UserModelsState,
} from '@shared/user-models';
import SettingsModal from '../SettingsModal.vue';
import { NO_HOST_SETTINGS } from '../settings-rows';

// pi's other providers in Settings: the chooser, a provider's account panel, Models in the picker and its row, on the components.

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();

let posted: WebviewToExtensionMessage[] = [];
const mounted: VueWrapper[] = [];

const text = (message: string, ...args: LocalizedText['args'] & unknown[]): LocalizedText => (args.length > 0 ? { message, args } : { message });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const q = <T extends HTMLElement = HTMLElement>(testId: string, root: ParentNode = document): T | null => root.querySelector<T>(`[data-testid="${testId}"]`);
const qa = (testId: string, root: ParentNode = document): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];

// The accessible name as the journey's getByRole and getByLabel compute it for the controls these pages use.
function accessibleName(element: Element): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) return labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim() ?? '').join(' ');
  const label = element.getAttribute('aria-label');
  if (label) return label;
  if (element.id) {
    const labelElement = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
    if (labelElement) return labelElement.textContent?.trim() ?? '';
  }
  return element.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

const ROLE_SELECTORS = { button: 'button:not([role]), [role="button"]', checkbox: '[role="checkbox"], input[type="checkbox"]', heading: 'h1, h2, h3, h4' } as const;

function byRole<T extends HTMLElement = HTMLElement>(role: keyof typeof ROLE_SELECTORS, name: string): T | null {
  return [...document.querySelectorAll<T>(ROLE_SELECTORS[role])].find((element) => accessibleName(element) === name) ?? null;
}

function byLabel<T extends HTMLElement = HTMLInputElement>(name: string): T | null {
  const labelled = [...document.querySelectorAll<T>('input, button, [role]')].find((element) => element.getAttribute('aria-label') === name);
  if (labelled) return labelled;
  const label = [...document.querySelectorAll<HTMLLabelElement>('label')].find((element) => element.textContent?.trim() === name);
  return label?.htmlFor ? (document.getElementById(label.htmlFor) as T | null) : null;
}

const hasText = (value: string): boolean => [...document.querySelectorAll<HTMLElement>('body *')].some((element) => element.children.length === 0 && element.textContent?.trim() === value);

function piProvider(over: Partial<PiProviderView> = {}): PiProviderView {
  return {
    id: 'groq',
    name: 'Groq',
    listed: false,
    auth: { apiKey: true, envVar: 'GROQ_API_KEY' },
    meta: text('{0} of {1} models shown', 0, 31),
    shownCount: 0,
    total: 31,
    ...over,
  };
}

const RADIUS = piProvider({ id: 'radius', name: 'Radius', auth: { apiKey: true, oauth: { name: 'Radius' }, envVar: 'RADIUS_API_KEY' }, total: 4, meta: text('{0} of {1} models shown', 0, 4) });
const VERTEX = piProvider({ id: 'google-vertex', name: 'Google Vertex AI', auth: { apiKey: true, envVar: 'GOOGLE_CLOUD_API_KEY' }, total: 41, meta: text('{0} of {1} models shown', 0, 41) });
const MISTRAL = piProvider({ id: 'mistral', name: 'Mistral', auth: { apiKey: true, envVar: 'MISTRAL_API_KEY' }, total: 24 });

const ROUTER: ExtensionProviderView = {
  id: 'smart-router',
  name: 'Smart router',
  packageName: 'pi-router',
  badge: text('From {0}', 'pi-router'),
  badgeTooltip: text('Registered by the pi package {0}. Read-only.', 'pi-router'),
  status: text('Read-only'),
  meta: text('{0} models · {1} virtual', 2, 1),
  models: [
    { id: 'auto', value: 'smart-router/auto', name: 'Auto', virtual: true },
    { id: 'fast', value: 'smart-router/fast', name: 'Fast', virtual: false, contextWindow: 131072 },
  ],
};

function state(over: Partial<UserModelsState> = {}): UserModelsState {
  return { providers: [], chatApis: [...FORM_APIS], reservedIds: ['anthropic', 'openai'], builtins: [], piProviders: [piProvider(), RADIUS, VERTEX, MISTRAL], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] }, ...over };
}

function status(over: Partial<KeyProviderStatus> = {}): KeyProviderStatus {
  return { configured: false, external: null, signedIn: false, preferApiKey: false, ...over };
}

function catalogRow(id: string, name: string, over: Partial<ProviderCatalogRow> = {}): ProviderCatalogRow {
  return { id, value: `groq/${id}`, name, contextWindow: 131072, price: { input: 0.29, output: 0.59 }, capabilities: { vision: false, thinking: false }, ...over };
}

// every cost zero: core sends no price
const { price: _free, ...ALLAM } = catalogRow('allam-2-7b', 'ALLaM 2 7B');

const GROQ_ROWS: ProviderCatalogRow[] = [
  catalogRow('llama-3.3-70b-versatile', 'Llama 3.3 70B'),
  catalogRow('qwen/qwen3-32b', 'Qwen3 32B', { capabilities: { vision: false, thinking: true } }),
  ALLAM,
];

async function setState(next: UserModelsState): Promise<void> {
  useSettingsStore().setUserModels(next);
  await nextTick();
  await flush();
}

async function open(subPage?: string): Promise<void> {
  const wrapper = mount(SettingsModal, {
    props: { host: NO_HOST_SETTINGS, footer: { kind: 'hostSettings' }, backdrop: 'blur', target: { section: 'accounts', ...(subPage ? { subPage } : {}) } },
    attachTo: document.body,
    global: { plugins: [i18n] },
  });
  mounted.push(wrapper);
  await nextTick();
  await flush();
}

async function respond(message: ExtensionToWebviewMessage): Promise<void> {
  window.dispatchEvent(new MessageEvent('message', { data: message }));
  await nextTick();
  await flush();
  await nextTick();
}

// The app's message handler (settings-handlers.ts) stores these two; the modal mounts without it.
async function authStatus(provider: string, next: KeyProviderStatus): Promise<void> {
  useSettingsStore().setKeyProviderStatus(provider, next);
  await nextTick();
  await flush();
}

async function signInState(provider: string, next: ProviderSignInState): Promise<void> {
  useSettingsStore().setProviderSignInState(provider, next);
  await nextTick();
  await flush();
}

async function click(element: HTMLElement | null): Promise<void> {
  if (!element) throw new Error('nothing to click');
  element.click();
  await nextTick();
  await flush();
}

async function type(input: HTMLInputElement | null, value: string): Promise<void> {
  if (!input) throw new Error('no input');
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await nextTick();
}

// Types into the catalog's search and runs its debounce on fake timers.
async function search(input: HTMLInputElement | null, value: string): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await type(input, value);
    await vi.advanceTimersByTimeAsync(CATALOG_SEARCH_DEBOUNCE_MS);
  } finally {
    vi.useRealTimers();
  }
  await nextTick();
}

function escape(target: HTMLElement): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

const ofType = <T extends WebviewToExtensionMessage['type']>(type: T): Extract<WebviewToExtensionMessage, { type: T }>[] =>
  posted.filter((m): m is Extract<WebviewToExtensionMessage, { type: T }> => m.type === type);

// The bridges post with structured clone, which throws on a Vue reactive proxy, so every posted message must clone.
function last<T extends WebviewToExtensionMessage['type']>(type: T): Extract<WebviewToExtensionMessage, { type: T }> {
  const found = ofType(type).at(-1);
  if (!found) throw new Error(`nothing posted of type ${type}`);
  expect(() => structuredClone(found)).not.toThrow();
  return found;
}

async function answerCatalog(rows: ProviderCatalogRow[], over: { total?: number; providerTotal?: number; shown?: string[]; provider?: string } = {}): Promise<void> {
  const asked = last('requestProviderCatalog');
  await respond({
    type: 'providerCatalog',
    requestId: asked.requestId,
    provider: over.provider ?? asked.provider,
    result: { ok: true, rows, total: over.total ?? rows.length, providerTotal: over.providerTotal ?? 31, shown: over.shown ?? [] },
  });
}

// Opens a provider page through the chooser, as the journey does.
async function openProviderPage(name: string): Promise<void> {
  await open('piProviders');
  await setState(state());
  await click(byRole('button', name));
}

beforeEach(() => {
  setActivePinia(createPinia());
  posted = [];
  vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message as WebviewToExtensionMessage));
});

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('adding one of pi\'s other providers, start to finish', () => {
  it('finds Groq through the chooser, saves a key, ticks a model and saves the selection, then lands as a new row', async () => {
    await open('addModel');
    await setState(state());
    await click(q('add-model-pi-provider-card'));
    expect(byRole('heading', 'Add a pi provider')).not.toBeNull();
    expect(hasText('Models from installed pi packages appear in the list by themselves.')).toBe(false);

    await type(byLabel('Search providers'), 'zzz');
    expect(hasText('No provider matches "zzz".')).toBe(true);
    await click(byRole('button', 'Clear search'));
    expect(byRole('button', 'Groq')).not.toBeNull();

    await click(byRole('button', 'Groq'));
    const heading = byRole('heading', 'Groq')!;
    expect(heading).not.toBeNull();
    expect(document.activeElement).toBe(heading);
    expect(q('pi-provider-origin')?.textContent).toBe('From pi');
    expect(q('accounts-sub-page-back')?.textContent?.trim()).toBe('Add a pi provider');

    // opening the list refreshes this one provider, on a page core may fill at most PROVIDER_CATALOG_PAGE_MAX rows of
    const first = last('requestProviderCatalog');
    expect(first).toMatchObject({ provider: 'groq', query: '', filter: 'all', offset: 0, refresh: true });
    expect(first.limit).toBeLessThanOrEqual(PROVIDER_CATALOG_PAGE_MAX);
    expect(first.selected).toBeUndefined();

    await authStatus('groq', status({ active: 'none' }));
    expect(q('pi-provider-status')?.textContent?.trim()).toBe('Not set up');
    expect(hasText("Stored in your system's credential store. Or set GROQ_API_KEY on this computer.")).toBe(true);

    const key = byLabel('API key')!;
    await type(key, 'gsk_test');
    expect(key.value).toBe('gsk_test');
    await click(byRole('button', 'Save'));
    const saveKey = last('setProviderApiKey');
    expect(saveKey).toMatchObject({ provider: 'groq', key: 'gsk_test' });
    await respond({ type: 'setProviderApiKeyAck', provider: 'groq', requestId: saveKey.requestId, ok: true });
    await authStatus('groq', status({ configured: true, active: 'apiKey' }));
    expect(hasText('API key saved')).toBe(true);
    expect(q('pi-provider-status')?.textContent?.trim()).toBe('Key saved');

    await answerCatalog(GROQ_ROWS, { total: 31, providerTotal: 31 });
    const field = byLabel('Search 31 models')!;
    expect(field).not.toBeNull();
    await search(field, 'qwen3');
    const searched = last('requestProviderCatalog');
    expect(searched).toMatchObject({ query: 'qwen3', offset: 0, filter: 'all' });
    expect(searched.refresh).toBeUndefined();
    await answerCatalog([GROQ_ROWS[1]!], { total: 1 });

    const qwen = byRole('checkbox', 'Qwen3 32B')!;
    expect(qwen).not.toBeNull();
    await click(qwen);
    expect(hasText('1 selected')).toBe(true);

    await click(byRole('button', 'Save selection'));
    const save = last('setShownProviderModels');
    expect(save).toMatchObject({ provider: 'groq', modelIds: ['qwen/qwen3-32b'] });
    await respond({ type: 'setShownProviderModelsAck', requestId: save.requestId, ok: true, saved: text('Saved. {0} models are in the picker.', 2) });
    expect(q('provider-models-saved')?.textContent).toContain('models are in the picker');

    // core lists it once a credential or a selection is saved: the page stays, and its back link now leads to the list
    await setState(state({ piProviders: [piProvider({ listed: true, shownCount: 1, meta: text('{0} of {1} models shown', 1, 31) }), RADIUS, VERTEX, MISTRAL] }));
    expect(byRole('heading', 'Groq')).not.toBeNull();
    expect(q('accounts-sub-page-back')?.textContent?.trim()).toBe('Models & accounts');
    expect(q('accounts-sub-page-back')?.getAttribute('aria-label')).toBe('Back to Models & accounts');

    // back on the list it arrives as a new row, with core's saved line
    await click(q('accounts-sub-page-back'));
    const row = q('pi-provider-row-groq')!;
    expect(row).not.toBeNull();
    expect(row.hasAttribute('data-arrived')).toBe(true);
    expect(q('pi-provider-meta', row)?.textContent).toBe('1 of 31 models shown');
    expect(q('pi-provider-status', row)?.textContent?.trim()).toBe('Key saved');
    expect(document.activeElement).toBe(byRole('button', 'Manage: Groq'));
    expect(q('user-models-saved')?.textContent).toContain('Saved. 2 models are in the picker.');
  });

  it('stays on the provider page after a save, however long the user takes', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    await click(byRole('checkbox', 'Llama 3.3 70B'));
    await click(byRole('button', 'Save selection'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'setShownProviderModelsAck', requestId: last('setShownProviderModels').requestId, ok: true, saved: text('Saved. {0} models are in the picker.', 1) } }));
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    await flush();
    expect(byRole('heading', 'Groq')).not.toBeNull();
    expect(q('provider-models-saved')?.textContent).toContain('Saved. 1 models are in the picker.');
    expect(q('pi-provider-row-groq')).toBeNull();
  });

  it('offers the chooser card with the design\'s words and keeps the packages footer', async () => {
    await open('addModel');
    await setState(state());
    const card = q('add-model-pi-provider-card')!;
    expect(card.textContent).toContain('Another pi provider');
    expect(card.textContent).toContain('Groq, Mistral, Google, Bedrock, Azure and about 30 more. Sign in or add a key, then choose which models show.');
    expect(hasText('Models from installed pi packages appear in the list by themselves.')).toBe(true);
  });
});

describe('the chooser\'s states', () => {
  it('shows the loading skeleton until core sends the providers', async () => {
    await open('piProviders');
    const loading = q('pi-providers-loading')!;
    expect(loading.getAttribute('role')).toBe('status');
    expect(loading.getAttribute('aria-busy')).toBe('true');
    expect(loading.textContent).toContain('Loading providers…');
    expect(q('pi-providers-list')).toBeNull();

    await setState(state());
    expect(q('pi-providers-loading')).toBeNull();
    expect(qa('pi-provider-choice-groq')).toHaveLength(1);
  });

  it('lists only the providers without a row, each with its ways to authenticate and its model count', async () => {
    await open('piProviders');
    await setState(state({ piProviders: [piProvider({ listed: true }), RADIUS, VERTEX] }));
    expect(q('pi-provider-choice-groq')).toBeNull();
    const radius = byRole('button', 'Radius')!;
    const foot = document.getElementById(radius.getAttribute('aria-describedby')!)!;
    expect(foot.textContent).toContain('Sign in');
    expect(foot.textContent).toContain('API key');
    expect(foot.textContent).toContain('Environment');
    expect(foot.textContent).toContain('4 models');
    expect(q('provider-logo', byRole('button', 'Google Vertex AI')!)).not.toBeNull();
  });

  it('matches every search term against name and id, and says so when nothing matches', async () => {
    await open('piProviders');
    await setState(state());
    await type(byLabel('Search providers'), 'google vertex');
    expect(byRole('button', 'Google Vertex AI')).not.toBeNull();
    expect(byRole('button', 'Groq')).toBeNull();

    await type(byLabel('Search providers'), 'anyscale');
    const none = q('pi-providers-none')!;
    expect(none.getAttribute('role')).toBe('status');
    expect(none.textContent).toContain('No provider matches "anyscale".');
    await click(byRole('button', 'Clear'));
    expect(byLabel('Search providers')!.value).toBe('');
    expect(document.activeElement).toBe(byLabel('Search providers'));
    expect(qa('pi-providers-list')).toHaveLength(1);
  });

  it('leads back from a provider page to the chooser, focus on the card that opened it, with the search kept', async () => {
    await open('piProviders');
    await setState(state());
    await type(byLabel('Search providers'), 'mis');
    await click(byRole('button', 'Mistral'));
    expect(q('accounts-sub-page-back')?.getAttribute('aria-label')).toBe('Back to Add a pi provider');
    await click(q('accounts-sub-page-back'));
    expect(byRole('heading', 'Add a pi provider')).not.toBeNull();
    expect(byLabel('Search providers')!.value).toBe('mis');
    expect(document.activeElement).toBe(byRole('button', 'Mistral'));
  });

  it('clears a typed search on Escape and keeps the chooser, leaving an empty field\'s Escape to the modal', async () => {
    await open('piProviders');
    await setState(state());
    const heard = vi.fn();
    document.addEventListener('keydown', heard);
    try {
      const field = byLabel('Search providers')!;
      await type(field, 'groq');
      escape(field);
      await nextTick();
      expect(field.value).toBe('');
      expect(heard).not.toHaveBeenCalled();
      expect(byRole('heading', 'Add a pi provider')).not.toBeNull();
    } finally {
      document.removeEventListener('keydown', heard);
    }
  });

  it('says when every pi provider already has a row', async () => {
    await open('piProviders');
    await setState(state({ piProviders: [piProvider({ listed: true })] }));
    expect(q('pi-providers-none')?.textContent).toContain('Every pi provider is in your list already.');
    expect(byRole('button', 'Clear search')).toBeNull();
  });

  it('shows core\'s load error, and Try again asks core for the state again', async () => {
    await open('piProviders');
    await setState(state({ piProviders: [], piProvidersError: text("Couldn't load pi's providers.") }));
    const banner = q('pi-providers-error')!;
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain("Couldn't load pi's providers.");
    await click(byRole('button', 'Try again'));
    expect(ofType('requestUserModels')).toHaveLength(1);
    expect(q<HTMLButtonElement>('pi-providers-retry')!.disabled).toBe(true);
    // a second click while core answers asks nothing more
    await click(q('pi-providers-retry'));
    expect(ofType('requestUserModels')).toHaveLength(1);

    await setState(state());
    expect(q('pi-providers-error')).toBeNull();
    expect(byRole('button', 'Groq')).not.toBeNull();
  });
});

describe('the account panel of a pi provider', () => {
  it('shows no status before core reports one, and never infers one', async () => {
    await openProviderPage('Groq');
    expect(q('pi-provider-status')).toBeNull();
    expect(q('credential-active')).toBeNull();
    expect(q('provider-external-credential')).toBeNull();
  });

  it('runs the sign-in flow of a provider pi signs in to, in core\'s phases', async () => {
    await openProviderPage('Radius');
    await authStatus('radius', status({ active: 'none' }));
    const start = byRole('button', 'Sign in with Radius')!;
    expect(start).not.toBeNull();
    expect(hasText("Opens Radius's sign-in page in your browser.")).toBe(true);
    await click(start);
    expect(last('providerSignIn')).toEqual({ type: 'providerSignIn', provider: 'radius' });

    await signInState('radius', { phase: 'starting' });
    expect(q('provider-sign-in-status')?.textContent?.trim()).toBe('Starting sign-in…');
    expect(q('pi-provider-status')?.textContent?.trim()).toBe('Signing in');
    expect(q('pi-provider-status')?.getAttribute('data-state')).toBe('busy');

    await signInState('radius', { phase: 'browser', paste: false });
    expect(q('provider-sign-in-status')?.textContent?.trim()).toBe('Waiting for the browser. Finish signing in on the page it opened.');
    await click(byRole('button', 'Open page again'));
    expect(last('providerSignInOpenPage')).toEqual({ type: 'providerSignInOpenPage', provider: 'radius' });

    await signInState('radius', { phase: 'deviceCode', userCode: 'WXYZ-1234', verificationUri: 'https://radius.example/device' });
    expect(document.body.textContent).toContain('WXYZ-1234');
    await click(byRole('button', 'Copy code and open page'));
    expect(last('providerSignInCopyCode')).toEqual({ type: 'providerSignInCopyCode', provider: 'radius' });

    await click(byRole('button', 'Cancel'));
    expect(last('providerSignInCancel')).toEqual({ type: 'providerSignInCancel', provider: 'radius' });
    await signInState('radius', { phase: 'idle', error: { kind: 'provider', message: text('Sign-in expired') } });
    expect(q('provider-sign-in-error')?.textContent?.trim()).toBe('Sign-in expired');

    await click(byRole('button', 'Sign in with Radius'));
    await signInState('radius', { phase: 'finishing' });
    expect(q('provider-sign-in-status')?.textContent?.trim()).toBe('Finishing…');
    await signInState('radius', { phase: 'idle' });
    await authStatus('radius', status({ signedIn: true, active: 'signIn' }));
    expect(q('pi-provider-status')?.textContent?.trim()).toBe('Signed in');
    expect(q('provider-sign-in-signed-in')?.textContent).toBe('Signed in');
    await click(q('provider-sign-out'));
    expect(last('providerSignOut')).toEqual({ type: 'providerSignOut', provider: 'radius' });
    // the account providers' prefer-key switch is theirs alone
    expect(q('prefer-api-key')).toBeNull();
  });

  it('shows a key from the environment as external and read-only, in core\'s words', async () => {
    await openProviderPage('Groq');
    await authStatus('groq', status({ external: 'environment', externalText: text('Uses {0} from this computer', 'GROQ_API_KEY'), active: 'external' }));
    const external = q('provider-external-credential')!;
    expect(q('provider-external-text', external)?.textContent?.trim()).toBe('Uses GROQ_API_KEY from this computer');
    expect(external.textContent).toContain('Change it where it is set; Damocles only reads it.');
    expect(external.textContent).toContain('Read-only');
    expect(q('pi-provider-status')?.textContent?.trim()).toBe('Uses GROQ_API_KEY from this computer');
    expect(hasText('A key saved here is used instead of GROQ_API_KEY.')).toBe(true);
    expect(byLabel('API key')).not.toBeNull();
  });

  it('shows the computer\'s cloud credentials as external and read-only', async () => {
    await openProviderPage('Google Vertex AI');
    await authStatus('google-vertex', status({ external: 'ambient', externalText: text("Uses this computer's Google Cloud credentials"), active: 'external' }));
    expect(q('provider-external-text')?.textContent?.trim()).toBe("Uses this computer's Google Cloud credentials");
    expect(q('pi-provider-status')?.textContent?.trim()).toBe("Uses this computer's Google Cloud credentials");
    expect(hasText("Stored in your system's credential store. Or set GOOGLE_CLOUD_API_KEY on this computer.")).toBe(true);
  });

  it('keeps one live region for the status, so each change of it is announced', async () => {
    await openProviderPage('Radius');
    await authStatus('radius', status({ active: 'none' }));
    const region = q('pi-provider-status')!.closest('[role="status"]');
    expect(region).not.toBeNull();
    await signInState('radius', { phase: 'starting' });
    expect(q('pi-provider-status')?.textContent?.trim()).toBe('Signing in');
    expect(q('pi-provider-status')!.closest('[role="status"]')).toBe(region);
  });

  it('shows a refused key in core\'s words', async () => {
    await openProviderPage('Groq');
    await type(byLabel('API key'), 'bad');
    await click(byRole('button', 'Save'));
    const saveKey = last('setProviderApiKey');
    await respond({ type: 'setProviderApiKeyAck', provider: 'groq', requestId: saveKey.requestId, ok: false, error: text('Groq takes no API key here.') });
    expect(document.querySelector('[role="alert"]')?.textContent?.trim()).toBe('Groq takes no API key here.');
  });
});

describe('Models in the picker', () => {
  it('shows the loading line, then rows with context, price and capability chips', async () => {
    await openProviderPage('Groq');
    const loading = q('provider-models-loading')!;
    expect(loading.getAttribute('aria-busy')).toBe('true');
    expect(loading.querySelector('[role="status"]')?.textContent?.trim()).toBe("Loading Groq's models…");
    await answerCatalog(GROQ_ROWS, { shown: ['llama-3.3-70b-versatile'] });
    expect(q('provider-models-loading')).toBeNull();
    const rows = qa('provider-models-row');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain('128K context');
    expect(q('provider-models-price', rows[0])?.textContent).toBe('$0.29 / $0.59 per 1M');
    expect(q('provider-models-free', rows[2])?.textContent).toBe('Free');
    expect(rows[1]!.textContent).toContain('Thinking');
    expect(rows.map((row) => row.style.getPropertyValue('--reveal-index'))).toEqual(['0', '1', '2']);
    // the saved selection seeds the ticks
    expect(byRole('checkbox', 'Llama 3.3 70B')!.getAttribute('aria-checked')).toBe('true');
    expect(hasText('1 selected')).toBe(true);
    expect(q<HTMLButtonElement>('provider-models-save')!.disabled).toBe(true);
  });

  it('filters by Free, Priced and Selected only, one at a time, sending the draft ticks with Selected only', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS, { shown: ['llama-3.3-70b-versatile'] });
    await click(byRole('checkbox', 'Qwen3 32B'));

    const free = q('provider-models-filter-free')!;
    await click(free);
    expect(free.getAttribute('aria-pressed')).toBe('true');
    expect(last('requestProviderCatalog')).toMatchObject({ filter: 'free', offset: 0 });
    expect(last('requestProviderCatalog').selected).toBeUndefined();
    await answerCatalog([GROQ_ROWS[2]!], { total: 1 });
    expect(qa('provider-models-row')).toHaveLength(1);

    await click(q('provider-models-filter-priced'));
    expect(free.getAttribute('aria-pressed')).toBe('false');
    expect(q('provider-models-filter-priced')!.getAttribute('aria-pressed')).toBe('true');
    expect(last('requestProviderCatalog')).toMatchObject({ filter: 'priced' });

    await click(q('provider-models-filter-selected'));
    const selectedOnly = last('requestProviderCatalog');
    expect(selectedOnly.filter).toBe('selected');
    expect([...selectedOnly.selected!].sort()).toEqual(['llama-3.3-70b-versatile', 'qwen/qwen3-32b']);

    await answerCatalog([], { total: 0 });
    const none = q('provider-models-none')!;
    expect(none.textContent).toContain('No model matches these filters.');
    await click(byRole('button', 'Clear filters'));
    expect(last('requestProviderCatalog')).toMatchObject({ filter: 'all' });
    expect(q('provider-models-filter-selected')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('prices a model in the view\'s currency format, keeping a fraction of a cent', async () => {
    await openProviderPage('Groq');
    await answerCatalog([catalogRow('tiny', 'Tiny', { price: { input: 0.0002, output: 0.15 }, contextWindow: 1_000_000 })]);
    expect(q('provider-models-price')?.textContent).toBe('$0.0002 / $0.15 per 1M');
    expect(qa('provider-models-row')[0]!.textContent).toContain('1M context');
  });

  it('counts the ticks and prices the rows in Greek', async () => {
    await applyLocale('el');
    try {
      await openProviderPage('Groq');
      await answerCatalog([catalogRow('tiny', 'Tiny', { price: { input: 0.29, output: 0.59 } })], { shown: ['tiny'] });
      expect(q('provider-models-selected')?.textContent?.trim()).toBe('1 επιλεγμένο');
      expect(q('provider-models-price')?.textContent?.replace(/\u00a0/g, ' ')).toBe('0,29 $ / 0,59 $ ανά 1M');
    } finally {
      await applyLocale('en');
    }
  });

  it('keeps one live region for the selected count, so each tick is announced', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    const count = q('provider-models-selected')!;
    expect(count.getAttribute('role')).toBe('status');
    await click(byRole('checkbox', 'Qwen3 32B'));
    expect(q('provider-models-selected')).toBe(count);
    expect(count.textContent?.trim()).toBe('1 selected');
  });

  it('clears a typed search on Escape without leaving the page', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    const heard = vi.fn();
    document.addEventListener('keydown', heard);
    try {
      const field = byLabel('Search 31 models')!;
      await search(field, 'qwen');
      escape(field);
      await nextTick();
      expect(field.value).toBe('');
      expect(heard).not.toHaveBeenCalled();
      expect(byRole('heading', 'Groq')).not.toBeNull();
      expect(last('requestProviderCatalog')).toMatchObject({ query: '', offset: 0 });
    } finally {
      document.removeEventListener('keydown', heard);
    }
  });

  it('keeps the loaded rows when Load more fails, and Try again asks for that page again', async () => {
    await openProviderPage('Groq');
    await answerCatalog(Array.from({ length: 40 }, (_, index) => catalogRow(`model-${index}`, `Model ${index}`)), { total: 45, providerTotal: 45 });
    await click(byRole('button', 'Load more'));
    const more = last('requestProviderCatalog');
    await respond({ type: 'providerCatalog', requestId: more.requestId, provider: 'groq', result: { ok: false, error: text("Couldn't load the model list: {0}.", 'the request timed out') } });
    expect(qa('provider-models-row')).toHaveLength(40);
    expect(q('provider-models-error')).toBeNull();
    const failed = q('provider-models-more-error')!;
    expect(failed.getAttribute('role')).toBe('alert');
    expect(failed.textContent).toContain("Couldn't load the model list: the request timed out.");
    await click(q('provider-models-more-retry'));
    expect(last('requestProviderCatalog')).toMatchObject({ offset: 40, filter: 'all', query: '' });
  });

  it('pages Selected only against the selection its first page asked for, so an untick hides no selected model', async () => {
    await openProviderPage('Groq');
    const ids = Array.from({ length: 45 }, (_, index) => `model-${index}`);
    const page = ids.slice(0, 40).map((id) => catalogRow(id, id));
    await answerCatalog(page, { total: 45, providerTotal: 45, shown: ids });
    await click(q('provider-models-filter-selected'));
    expect([...last('requestProviderCatalog').selected!].sort()).toEqual([...ids].sort());
    await answerCatalog(page, { total: 45, providerTotal: 45 });
    await click(byRole('checkbox', 'model-0'));
    await click(byRole('button', 'Load more'));
    const more = last('requestProviderCatalog');
    expect(more).toMatchObject({ filter: 'selected', offset: 40 });
    expect([...more.selected!].sort()).toEqual([...ids].sort());
  });

  it('says no model matches a search, and Clear search asks for the whole list again', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    await search(byLabel('Search 31 models'), 'nothing');
    expect(q('provider-models-searching')).not.toBeNull();
    await answerCatalog([], { total: 0 });
    expect(q('provider-models-searching')).toBeNull();
    expect(q('provider-models-none')?.textContent).toContain('No model matches "nothing".');
    await click(byRole('button', 'Clear search'));
    expect(last('requestProviderCatalog')).toMatchObject({ query: '', offset: 0 });
  });

  it('loads more from the next offset and appends, until it shows every match', async () => {
    await openProviderPage('Groq');
    const page = Array.from({ length: 40 }, (_, index) => catalogRow(`model-${index}`, `Model ${index}`));
    await answerCatalog(page, { total: 45, providerTotal: 45 });
    expect(q('provider-models-more')?.textContent).toContain('Showing 40 of 45');
    await click(byRole('button', 'Load more'));
    expect(last('requestProviderCatalog')).toMatchObject({ offset: 40, filter: 'all', query: '' });
    expect(last('requestProviderCatalog').refresh).toBeUndefined();
    await answerCatalog(Array.from({ length: 5 }, (_, index) => catalogRow(`model-${40 + index}`, `Model ${40 + index}`)), { total: 45, providerTotal: 45 });
    const rows = qa('provider-models-row');
    expect(rows).toHaveLength(45);
    expect(rows[0]!.classList.contains('d-row-reveal')).toBe(false);
    expect(rows[40]!.style.getPropertyValue('--reveal-index')).toBe('0');
    expect(q('provider-models-more')).toBeNull();
  });

  it('shows core\'s fetch error, and Try again repeats the refresh', async () => {
    await openProviderPage('Groq');
    const first = last('requestProviderCatalog');
    await respond({ type: 'providerCatalog', requestId: first.requestId, provider: 'groq', result: { ok: false, error: text("Couldn't load the model list: {0}.", 'the request timed out') } });
    const banner = q('provider-models-error')!;
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain("Couldn't load the model list: the request timed out.");
    await click(q('provider-models-retry'));
    const again = last('requestProviderCatalog');
    expect(again.requestId).not.toBe(first.requestId);
    expect(again).toMatchObject({ offset: 0, refresh: true });
    expect(q('provider-models-loading')).not.toBeNull();
    await answerCatalog(GROQ_ROWS);
    expect(qa('provider-models-row')).toHaveLength(3);
  });

  it('drops an answer to a request a newer one replaced', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    await click(q('provider-models-filter-free'));
    const stale = last('requestProviderCatalog');
    await click(q('provider-models-filter-priced'));
    await respond({ type: 'providerCatalog', requestId: stale.requestId, provider: 'groq', result: { ok: true, rows: [GROQ_ROWS[2]!], total: 1, providerTotal: 31, shown: [] } });
    expect(qa('provider-models-row')).toHaveLength(3);
    await answerCatalog([GROQ_ROWS[0]!], { total: 1 });
    expect(qa('provider-models-row')).toHaveLength(1);
  });

  it('shows a refused save in core\'s words and keeps the draft', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    await click(byRole('checkbox', 'Llama 3.3 70B'));
    await click(byRole('button', 'Save selection'));
    expect(byRole('button', 'Saving…')).not.toBeNull();
    const save = last('setShownProviderModels');
    await respond({ type: 'setShownProviderModelsAck', requestId: save.requestId, ok: false, error: text("Couldn't save models.damocles.json.") });
    expect(q('provider-models-save-error')?.textContent?.trim()).toBe("Couldn't save models.damocles.json.");
    expect(hasText('1 selected')).toBe(true);
    expect(q<HTMLButtonElement>('provider-models-save')!.disabled).toBe(false);
  });

  it('holds the same list on OpenRouter\'s built-in page, over its own catalog', async () => {
    const openrouter: BuiltinProviderModels = {
      account: 'openrouter',
      provider: 'openrouter',
      providerName: 'OpenRouter',
      supports: { extras: false, overrides: false, route: false },
      extras: [],
      listed: [],
      overrides: [],
      credential: text('OpenRouter key'),
      shownModels: true,
    };
    await open('builtin:openrouter');
    await setState(state({ builtins: [openrouter] }));
    expect(q('provider-models')).not.toBeNull();
    expect(last('requestProviderCatalog')).toMatchObject({ provider: 'openrouter', refresh: true, offset: 0 });
  });

  it('says so when pi lists no model for the provider, with nothing to clear', async () => {
    await openProviderPage('Groq');
    await answerCatalog([], { total: 0, providerTotal: 0 });
    expect(q('provider-models-none')?.textContent).toContain('pi lists no models for Groq yet.');
    expect(byRole('button', 'Clear filters')).toBeNull();
    expect(byRole('button', 'Clear search')).toBeNull();
  });
});

describe('an unsaved selection', () => {
  beforeEach(() => document.documentElement.setAttribute('data-reduced-motion', ''));
  afterEach(() => document.documentElement.removeAttribute('data-reduced-motion'));
  const question = (): HTMLElement | null => q('settings-leave-question');
  const closed = (): number => mounted.at(-1)!.emitted('closed')?.length ?? 0;

  it('asks before the page is left with ticks that differ from the saved selection, and Discard leaves', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    await click(byRole('checkbox', 'Llama 3.3 70B'));
    await click(q('accounts-sub-page-back'));
    expect(question()?.textContent).toContain('Save your changes to the Groq model selection?');
    await click(q('settings-leave-keep', question()!));
    expect(byRole('heading', 'Groq')).not.toBeNull();
    await click(q('accounts-sub-page-back'));
    await click(q('settings-leave-discard', question()!));
    expect(byRole('heading', 'Groq')).toBeNull();
    expect(posted.some((m) => m.type === 'setShownProviderModels')).toBe(false);
  });

  it('asks about a typed key before the page is left, and Save stores it before leaving', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    await authStatus('groq', status({ active: 'none' }));
    await type(byLabel('API key'), 'gsk_test');
    await click(q('accounts-sub-page-back'));
    expect(question()?.textContent).toContain('Save your changes to the Groq API key?');
    await click(q('settings-leave-save', question()!));
    const saveKey = last('setProviderApiKey');
    expect(saveKey).toMatchObject({ provider: 'groq', key: 'gsk_test' });
    expect(byRole('heading', 'Groq')).not.toBeNull();
    await respond({ type: 'setProviderApiKeyAck', provider: 'groq', requestId: saveKey.requestId, ok: true });
    expect(byRole('heading', 'Groq')).toBeNull();
  });

  it('asks nothing once the ticks are back to the saved selection', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    await click(byRole('checkbox', 'Llama 3.3 70B'));
    await click(byRole('checkbox', 'Llama 3.3 70B'));
    await click(q('accounts-sub-page-back'));
    expect(question()).toBeNull();
    expect(byRole('heading', 'Groq')).toBeNull();
  });

  it('saves the selection from the question, closes Settings once core saved it, and stays when core refuses it', async () => {
    await openProviderPage('Groq');
    await answerCatalog(GROQ_ROWS);
    await click(byRole('checkbox', 'Llama 3.3 70B'));
    await click(byRole('button', 'Close (Esc)'));
    await click(q('settings-leave-save', question()!));
    const refused = last('setShownProviderModels');
    expect(refused).toMatchObject({ provider: 'groq', modelIds: ['llama-3.3-70b-versatile'] });
    await respond({ type: 'setShownProviderModelsAck', requestId: refused.requestId, ok: false, error: text("Couldn't save models.damocles.json.") });
    expect(question()).toBeNull();
    expect(closed()).toBe(0);
    expect(q('provider-models-save-error')?.textContent?.trim()).toBe("Couldn't save models.damocles.json.");

    await click(byRole('button', 'Close (Esc)'));
    await click(q('settings-leave-save', question()!));
    await respond({ type: 'setShownProviderModelsAck', requestId: last('setShownProviderModels').requestId, ok: true, saved: text('Saved. {0} models are in the picker.', 1) });
    expect(closed()).toBe(1);
  });
});

describe('rows of the provider list', () => {
  it('lists an added pi provider with its logo, origin, meta and core\'s status, and Manage opens its page', async () => {
    await open();
    await setState(state({ piProviders: [piProvider({ listed: true, shownCount: 4, meta: text('{0} of {1} models shown', 4, 31) })] }));
    await authStatus('groq', status({ external: 'environment', externalText: text('Uses {0} from this computer', 'GROQ_API_KEY'), active: 'external' }));
    const row = q('pi-provider-row-groq')!;
    expect(q('provider-logo', row)).not.toBeNull();
    expect(q('pi-provider-origin', row)?.textContent).toBe('From pi');
    expect(q('pi-provider-meta', row)?.textContent).toBe('4 of 31 models shown');
    expect(q('pi-provider-status', row)?.textContent?.trim()).toBe('Uses GROQ_API_KEY from this computer');
    expect(row.hasAttribute('data-arrived')).toBe(false);
    const region = q('pi-provider-status', row)!.closest('[role="status"]');
    await authStatus('groq', status({ configured: true, active: 'apiKey' }));
    expect(q('pi-provider-status', row)?.textContent?.trim()).toBe('Key saved');
    expect(q('pi-provider-status', row)!.closest('[role="status"]')).toBe(region);

    await click(byRole('button', 'Manage: Groq'));
    expect(byRole('heading', 'Groq')).not.toBeNull();
    expect(q('accounts-sub-page-back')?.getAttribute('aria-label')).toBe('Back to Models & accounts');
    await click(q('accounts-sub-page-back'));
    expect(document.activeElement).toBe(byRole('button', 'Manage: Groq'));
  });

  it('lists an extension provider read-only, and View opens its models with their Virtual tags', async () => {
    await open();
    await setState(state({ extensionProviders: [ROUTER] }));
    const row = q('extension-provider-row-smart-router')!;
    expect(q('extension-logo-generic', row)).not.toBeNull();
    const badge = q('extension-provider-badge', row)!;
    expect(badge.textContent).toContain('From pi-router');
    expect(badge.getAttribute('title')).toBe('Registered by the pi package pi-router. Read-only.');
    expect(q('extension-provider-status', row)?.textContent?.trim()).toBe('Read-only');
    expect(q('extension-provider-meta', row)?.textContent).toBe('2 models · 1 virtual');
    // a package names its own provider and models, so each name keeps its own direction
    expect(row.querySelector('bdi')?.textContent).toBe('Smart router');

    await click(byRole('button', 'View: Smart router'));
    expect(byRole('heading', 'Smart router')).not.toBeNull();
    expect(byRole('heading', 'Smart router')!.querySelector('bdi')?.textContent).toBe('Smart router');
    const models = qa('extension-provider-model');
    expect(models).toHaveLength(2);
    expect(models.map((model) => model.querySelector('bdi')?.textContent)).toEqual(['Auto', 'Fast']);
    const virtual = q('extension-model-virtual', models[0])!;
    expect(virtual.textContent).toContain('Virtual');
    expect(virtual.getAttribute('title')).toBe('Chooses a real model for each request.');
    expect(q('extension-model-virtual', models[1])).toBeNull();
    expect(models[1]!.textContent).toContain('128K context');
    // read-only: nothing on the page edits it
    expect(document.querySelector('[data-testid="accounts-sub-page"] input')).toBeNull();
  });

  it('returns to the list from a provider page core no longer lists', async () => {
    await open('piProvider:gone');
    await setState(state());
    expect(q('accounts-sub-page')).toBeNull();
    expect(q('user-models-providers')).not.toBeNull();
  });
});
