// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import { FORM_APIS, type BuiltinProviderModels, type UserModelFieldError, type UserModelsState } from '@shared/user-models';
import SettingsModal from '../SettingsModal.vue';
import { NO_HOST_SETTINGS } from '../settings-rows';

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();

let posted: WebviewToExtensionMessage[] = [];
const mounted: VueWrapper[] = [];

const text = (message: string, ...args: LocalizedText['args'] & unknown[]): LocalizedText => (args.length > 0 ? { message, args } : { message });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const squash = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();

/** The accessible name a screen reader gives `element`: aria-labelledby, aria-label, a <label for>, then its text. */
function accessibleName(element: Element): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) return squash(labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' '));
  const label = element.getAttribute('aria-label');
  if (label) return squash(label);
  if (element.id) {
    const forLabel = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
    if (forLabel) return squash(forLabel.textContent);
  }
  return squash(element.textContent);
}

const ROLE_SELECTORS: Record<string, string> = {
  button: 'button, [role="button"]',
  textbox: 'input:not([type="checkbox"]):not([type="radio"]), textarea, [role="textbox"]',
  heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
  alertdialog: '[role="alertdialog"]',
  alert: '[role="alert"]',
  status: '[role="status"]',
  checkbox: '[role="checkbox"]',
};

function allByRole(role: string, name: string | RegExp, root: ParentNode = document): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(ROLE_SELECTORS[role]!)].filter((element) => (typeof name === 'string' ? accessibleName(element) === name : name.test(accessibleName(element))));
}

function byRole<T extends HTMLElement = HTMLElement>(role: string, name: string | RegExp, root: ParentNode = document): T {
  const found = allByRole(role, name, root);
  if (found.length !== 1) throw new Error(`expected one ${role} named ${String(name)}, found ${found.length}`);
  return found[0] as T;
}

/** The element `name` labels through aria-label; test-utils stubs a TransitionGroup list as its own tag. */
function labelled(name: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[aria-label="${name}"]:not(button)`);
  if (!found) throw new Error(`nothing labelled ${name}`);
  return found;
}

/** The error a field shows under it, through its aria-describedby. */
function fieldError(input: HTMLElement): string {
  const ids = (input.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
  return squash(ids.map((id) => document.getElementById(id)).filter((element) => element?.getAttribute('role') === 'alert' || element?.id.endsWith('-error')).map((element) => element?.textContent).join(' '));
}

const LISTED: BuiltinProviderModels['listed'] = [
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 65_536, reasoning: true, input: ['text'], effortLevels: ['high', 'max'] },
  { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000, maxTokens: 65_536, reasoning: true, input: ['text'], effortLevels: ['low', 'high', 'max'] },
];

function builtin(over: Partial<BuiltinProviderModels> = {}): BuiltinProviderModels {
  return {
    account: 'deepseek',
    provider: 'deepseek',
    providerName: 'DeepSeek',
    supports: { extras: true, overrides: true, route: true },
    extras: [],
    listed: LISTED,
    overrides: [],
    credential: text('DeepSeek API key'),
    ...over,
  };
}

const extra = (id: string, name: string) => ({ id, value: `deepseek/${id}`, name, definition: { id, name }, effortLevels: [] });

function state(builtins: BuiltinProviderModels[]): UserModelsState {
  return { providers: [], chatApis: [...FORM_APIS], reservedIds: ['anthropic', 'openai', 'deepseek'], builtins, piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] } };
}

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

async function click(element: HTMLElement): Promise<void> {
  element.click();
  await nextTick();
  await flush();
}

async function type(input: HTMLElement, value: string): Promise<void> {
  (input as HTMLInputElement).value = value;
  input.dispatchEvent(new Event('input'));
  await nextTick();
}

// The bridges post with structured clone, which throws on a Vue reactive proxy, so every posted message must clone.
function last<T extends WebviewToExtensionMessage['type']>(kind: T): Extract<WebviewToExtensionMessage, { type: T }> {
  const found = posted.filter((m): m is Extract<WebviewToExtensionMessage, { type: T }> => m.type === kind).at(-1);
  if (!found) throw new Error(`nothing posted of type ${kind}`);
  expect(() => structuredClone(found)).not.toThrow();
  return found;
}

async function ack(errors: UserModelFieldError[] = [], saved?: LocalizedText): Promise<void> {
  await respond({ type: 'changeBuiltinModelsAck', requestId: last('changeBuiltinModels').requestId, ok: errors.length === 0, errors, ...(saved ? { saved } : {}) });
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

describe('changed models', () => {
  it('changes a listed model\'s context window, then resets it to the default', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await click(byRole('button', 'Change a listed model'));
    expect(byRole('heading', 'Change a listed model')).toBeTruthy();
    await type(byRole('textbox', 'Context window'), '64000');
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels')).toMatchObject({ account: 'deepseek', change: { kind: 'saveOverride', modelId: 'deepseek-v4-pro', override: { contextWindow: 64000 } } });

    await setState(state([builtin({ overrides: [{ modelId: 'deepseek-v4-pro', override: { contextWindow: 64000 } }] })]));
    await ack();
    expect(allByRole('heading', 'Change a listed model')).toHaveLength(0);
    const changed = labelled('Changed models');
    expect(squash(changed.textContent)).toContain('DeepSeek V4 Pro');
    expect(squash(changed.textContent)).toContain('64K');

    await click(byRole('button', 'Reset to default: DeepSeek V4 Pro'));
    expect(last('changeBuiltinModels').change).toEqual({ kind: 'resetOverride', modelId: 'deepseek-v4-pro' });
    await setState(state([builtin()]));
    await ack();
    expect(squash(labelled('Changed models').textContent)).not.toContain('DeepSeek V4 Pro');
  });

  it('writes token counts exactly below a thousand and in K or M above, as the model chips do', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ overrides: [{ modelId: 'deepseek-v4-pro', override: { contextWindow: 2_000_000, maxTokens: 256 } }] })]));
    const diffs = [...labelled('Changed models').querySelectorAll('[data-testid="builtin-changed-diff"]')]
      .map((diff) => [diff.querySelector('s')?.lastChild?.textContent, diff.querySelector('b')?.textContent]);
    expect(diffs).toEqual([['1M', '2M'], ['64K', '256']]);
  });

  it('describes a change the form does not show, and never an empty "0 changed"', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ overrides: [
      { modelId: 'deepseek-v4-pro', override: { thinkingLevelMap: { high: 'deep' } } },
      { modelId: 'deepseek-flash', override: {} },
    ] })]));
    const changed = squash(labelled('Changed models').textContent);
    expect(changed).toContain('Thinking level map Custom');
    expect(changed).toContain('Set in models.json');
    expect(changed).not.toContain('0 changed');
  });

  it('keeps a thinking level map the form does not show when it saves the model', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ overrides: [{ modelId: 'deepseek-v4-pro', override: { thinkingLevelMap: { high: 'deep' } } }] })]));
    await click(byRole('button', 'Edit DeepSeek V4 Pro'));
    await type(byRole('textbox', 'Context window'), '64000');
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels').change).toEqual({ kind: 'saveOverride', modelId: 'deepseek-v4-pro', override: { thinkingLevelMap: { high: 'deep' }, contextWindow: 64000 } });
  });

  it('shows core\'s refusal of Reset beside the list, and leaves focus where it was', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ overrides: [{ modelId: 'deepseek-v4-pro', override: { contextWindow: 64000 } }] })]));
    const reset = byRole('button', 'Reset to default: DeepSeek V4 Pro');
    reset.focus();
    await click(reset);
    await ack([{ message: text('models.json has an error, so nothing was reset.') }]);
    expect(squash(byRole('alert', /nothing was reset/).textContent)).toBe('models.json has an error, so nothing was reset.');
    expect(document.activeElement).toBe(reset);
  });
});

describe('the page', () => {
  it('says what it loads in the provider\'s own words until core\'s state arrives', async () => {
    await open('builtin:deepseek');
    const loading = document.querySelector<HTMLElement>('[data-testid="user-models-loading"]')!;
    expect(squash(loading.textContent)).toContain('Loading DeepSeek\'s models…');
    expect(squash(loading.textContent)).not.toContain('Loading providers…');
  });

  it('names Sign-in and key on its disclosure button, which animates its height', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    const toggle = document.querySelector<HTMLElement>('[data-testid="builtin-auth-toggle"]')!;
    expect(accessibleName(toggle)).toMatch(/^Sign-in and key (Show|Hide)$/);
    expect(document.querySelector('[data-testid="builtin-auth-deepseek"] .d-collapsible-height')).not.toBeNull();
  });

  const authShown = (): boolean => document.querySelector('[data-testid="builtin-auth-deepseek"]')?.getAttribute('data-state') === 'open';
  const NO_KEY = { configured: false, external: null, signedIn: false, preferApiKey: false };

  it('opens Sign-in and key once the status arrives and says the account has no credential', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    expect(authShown()).toBe(false);
    useSettingsStore().setKeyProviderStatus('deepseek', NO_KEY);
    await nextTick();
    await flush();
    expect(authShown()).toBe(true);
  });

  it('keeps the user\'s own toggle made before the status arrived', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await click(document.querySelector<HTMLElement>('[data-testid="builtin-auth-toggle"]')!);
    await click(document.querySelector<HTMLElement>('[data-testid="builtin-auth-toggle"]')!);
    useSettingsStore().setKeyProviderStatus('deepseek', NO_KEY);
    await nextTick();
    await flush();
    expect(authShown()).toBe(false);
  });

  it('keeps the ticked models of its list, and asks for no second refresh, across a nested form', async () => {
    await open('builtin:openrouter');
    await setState(state([builtin({ account: 'openrouter', provider: 'openrouter', providerName: 'OpenRouter', shownModels: true })]));
    const asked = last('requestProviderCatalog');
    await respond({
      type: 'providerCatalog',
      requestId: asked.requestId,
      provider: 'openrouter',
      result: { ok: true, rows: [{ id: 'qwen/qwen3-32b', value: 'openrouter/qwen/qwen3-32b', name: 'Qwen3 32B', capabilities: { vision: false, thinking: false } }], total: 1, providerTotal: 1, shown: [] },
    });
    await click(byRole('checkbox', 'Qwen3 32B'));
    await click(byRole('button', 'Add model'));
    expect(byRole('heading', 'Add model')).toBeTruthy();
    await click(byRole('button', 'Cancel'));
    expect(byRole('checkbox', 'Qwen3 32B').getAttribute('aria-checked')).toBe('true');
    expect(posted.filter((m) => m.type === 'requestProviderCatalog')).toHaveLength(1);
    expect(document.activeElement).toBe(byRole('button', 'Add model'));
  });

  it('returns focus to its account row\'s button on Back', async () => {
    await open();
    await setState(state([builtin()]));
    await click(document.querySelector<HTMLElement>('[data-testid="settings-row-account-deepseek"] .sm-account button')!);
    expect(byRole('heading', 'DeepSeek')).toBeTruthy();
    await click(document.querySelector<HTMLElement>('[data-testid="accounts-sub-page-back"]')!);
    expect(document.activeElement).toBe(document.querySelector('[data-testid="settings-row-account-deepseek"] .sm-account button'));
  });
});

describe('extra models', () => {
  it('shows core\'s "Enter a model id." under Model id when the id is empty, and focuses it', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    expect(squash(document.body.textContent)).toContain('Use a model id Damocles does not list yet.');
    await click(byRole('button', 'Add model'));
    expect(byRole('heading', 'Add model')).toBeTruthy();
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels').change).toMatchObject({ kind: 'saveExtra', model: { id: '' } });
    await ack([{ field: 'id', message: text('Enter a model id.') }]);
    const id = byRole('textbox', 'Model id');
    expect(id.getAttribute('aria-invalid')).toBe('true');
    expect(fieldError(id)).toBe('Enter a model id.');
    expect(document.activeElement).toBe(id);
  });

  it('adds an extra model and shows core\'s saved line on the provider page', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await click(byRole('button', 'Add model'));
    await type(byRole('textbox', 'Model id'), 'deepseek-v5-preview');
    await type(byRole('textbox', 'Context window'), '128000');
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels').change).toMatchObject({ kind: 'saveExtra', model: { id: 'deepseek-v5-preview', contextWindow: 128000 } });
    await setState(state([builtin({ extras: [extra('deepseek-v5-preview', 'deepseek-v5-preview')] })]));
    await ack([], text('Saved. {0} models are in the picker.', 3));
    await flush();
    expect(squash(document.body.textContent)).toContain('Saved. 3 models are in the picker.');
    expect(squash(labelled('Extra models').textContent)).toContain('deepseek-v5-preview');
  });

  it('maps the thinking levels an extra model offers, under Advanced', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await click(byRole('button', 'Add model'));
    await type(byRole('textbox', 'Model id'), 'claude-sonnet-5');
    expect(document.querySelector('[data-testid="thinking-map-xhigh"]')).toBeNull();
    await click(document.querySelector<HTMLElement>('[data-testid="builtin-extra-advanced"]')!);
    await type(document.querySelector<HTMLElement>('[data-testid="thinking-map-xhigh"]')!, 'xhigh');
    await type(document.querySelector<HTMLElement>('[data-testid="thinking-map-max"]')!, 'max');
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels').change).toMatchObject({ kind: 'saveExtra', model: { id: 'claude-sonnet-5', thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } } });
  });

  it('keeps an extra model\'s saved thinking level map when it is edited', async () => {
    await open('builtin:deepseek');
    const saved = { ...extra('claude-sonnet-5', 'Sonnet 5'), definition: { id: 'claude-sonnet-5', name: 'Sonnet 5', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } } };
    await setState(state([builtin({ extras: [saved] })]));
    await click(byRole('button', 'Edit Sonnet 5'));
    await click(document.querySelector<HTMLElement>('[data-testid="builtin-extra-advanced"]')!);
    expect((document.querySelector('[data-testid="thinking-map-xhigh"]') as HTMLInputElement).value).toBe('xhigh');
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels').change).toMatchObject({ kind: 'saveExtra', previousId: 'claude-sonnet-5', model: { thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } } });
  });

  it('removes an extra model and returns focus to Add model', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ extras: [extra('deepseek-v5-preview', 'V5 Preview')] })]));
    const remove = byRole('button', 'Remove V5 Preview');
    remove.focus();
    await click(remove);
    expect(last('changeBuiltinModels')).toMatchObject({ account: 'deepseek', change: { kind: 'removeExtra', modelId: 'deepseek-v5-preview' } });
    await setState(state([builtin()]));
    await ack();
    expect(allByRole('button', 'Remove V5 Preview')).toHaveLength(0);
    expect(document.activeElement).toBe(byRole('button', 'Add model'));
  });

  it('leaves focus where the user moved it while a removal was out', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ extras: [extra('deepseek-v5-preview', 'V5 Preview')] })]));
    const remove = byRole('button', 'Remove V5 Preview');
    remove.focus();
    await click(remove);
    const address = byRole('textbox', 'Gateway address');
    address.focus();
    await setState(state([builtin()]));
    await ack();
    expect(document.activeElement).toBe(address);
  });

  it('shows core\'s refusal of Remove beside the list, and keeps the model', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ extras: [extra('deepseek-v5-preview', 'V5 Preview')] })]));
    await click(byRole('button', 'Remove V5 Preview'));
    await ack([{ message: text('models.json has an error, so nothing was removed.') }]);
    expect(squash(byRole('alert', /nothing was removed/).textContent)).toBe('models.json has an error, so nothing was removed.');
    expect(byRole('button', 'Remove V5 Preview')).toBeTruthy();
  });

  it('saves an edited model under its old id even when it leaves models.json while the form is open', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ extras: [extra('deepseek-v5-preview', 'V5 Preview')] })]));
    await click(byRole('button', 'Edit V5 Preview'));
    await setState(state([builtin()]));
    expect(allByRole('heading', 'Add model')).toHaveLength(0);
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels').change).toMatchObject({ kind: 'saveExtra', previousId: 'deepseek-v5-preview', model: { id: 'deepseek-v5-preview' } });
  });

  it('takes a refusal that lands after Cancel without an error', async () => {
    const failures: unknown[] = [];
    const onError = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void failures.push(...args));
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await click(byRole('button', 'Add model'));
    await type(byRole('textbox', 'Model id'), 'deepseek-v5');
    await click(byRole('button', 'Save'));
    await click(byRole('button', 'Cancel'));
    await ack([{ field: 'id', message: text('This id is already used.') }]);
    await flush();
    expect(failures.filter((failure) => failure instanceof Error)).toEqual([]);
    onError.mockRestore();
  });
});

describe('route through a gateway', () => {
  it('refuses an address that is not http or https on the field, without asking', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    const address = byRole('textbox', 'Gateway address');
    await type(address, 'gw.corp.example:8443');
    await click(byRole('button', 'Route'));
    expect(allByRole('alertdialog', /.*/)).toHaveLength(0);
    const refused = byRole('textbox', 'Gateway address');
    expect(refused.getAttribute('aria-invalid')).toBe('true');
    expect(fieldError(refused)).toBe('Enter an address that starts with http:// or https://.');
    expect(posted.some((m) => m.type === 'changeBuiltinModels')).toBe(false);
  });

  it.each([
    ['a password', 'https://me:pw@gw.corp.example:8443/v1', 'Remove the user name and password from the address. Put a key in API key or in a secret header.'],
    ['a query', 'https://gw.corp.example:8443/v1?key=sk-1', 'Remove the query from the address. Put a key in API key or in a secret header.'],
    ['a fragment', 'https://gw.corp.example:8443/v1#models', 'Remove spaces, "#" and "\\" from the address.'],
  ])('refuses an address with %s on the field in core\'s words, without asking or echoing it', async (_name, url, refusal) => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await type(byRole('textbox', 'Gateway address'), url);
    await click(byRole('button', 'Route'));
    expect(allByRole('alertdialog', /.*/)).toHaveLength(0);
    const shown = byRole('textbox', 'Gateway address');
    expect(shown.getAttribute('aria-invalid')).toBe('true');
    expect(fieldError(shown)).toBe(refusal);
    expect(posted.some((m) => m.type === 'changeBuiltinModels')).toBe(false);
  });

  it('shows core\'s refusal of a confirmed address under the field', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await type(byRole('textbox', 'Gateway address'), 'https://gw.corp.example:8443/v1');
    await click(byRole('button', 'Route'));
    await click(byRole('button', 'Route through gateway'));
    expect(last('changeBuiltinModels').change).toEqual({ kind: 'setRoute', baseUrl: 'https://gw.corp.example:8443/v1' });
    await ack([{ field: 'baseUrl', message: text('models.json has an error, so nothing was routed.') }]);
    const shown = byRole('textbox', 'Gateway address');
    expect(shown.getAttribute('aria-invalid')).toBe('true');
    expect(fieldError(shown)).toBe('models.json has an error, so nothing was routed.');
  });

  it('asks nothing while another change is out, so no confirmed route is dropped', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ extras: [extra('deepseek-v5-preview', 'V5 Preview')] })]));
    await click(byRole('button', 'Remove V5 Preview'));
    await type(byRole('textbox', 'Gateway address'), 'https://gw.corp.example:8443/v1');
    const route = byRole('button', 'Route');
    expect(route.getAttribute('aria-disabled')).toBe('true');
    await click(route);
    expect(allByRole('alertdialog', /.*/)).toHaveLength(0);
  });

  it('shows core\'s refusal of Stop routing on the routed card', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ route: { baseUrl: 'https://gw.corp.example:8443/v1', hostPort: 'gw.corp.example:8443', handWritten: false } })]));
    await click(byRole('button', 'Stop routing'));
    await ack([{ message: text('models.json has an error, so routing did not stop.') }]);
    expect(squash(byRole('alert', /routing did not stop/).textContent)).toBe('models.json has an error, so routing did not stop.');
    expect(squash(document.body.textContent)).toContain('Routed through gw.corp.example:8443');
  });

  it('names the provider, address and credential in the confirmation, follows a credential change, routes and stops', async () => {
    await open('builtin:openai');
    await setState(state([builtin({ account: 'openai', provider: 'openai', providerName: 'OpenAI', listed: [], credential: text('ChatGPT sign-in') })]));
    await type(byRole('textbox', 'Gateway address'), 'https://gw.corp.example:8443/v1');
    await click(byRole('button', 'Route'));
    const dialog = byRole('alertdialog', 'Route OpenAI through gw.corp.example:8443?');
    expect(squash(dialog.textContent)).toContain('Every OpenAI chat request, with your ChatGPT sign-in, goes to https://gw.corp.example:8443/v1 instead of OpenAI. Only continue if you run or trust this gateway.');

    // Prefer API key changes what pi sends; core republishes the credential and the open dialog follows it
    await setState(state([builtin({ account: 'openai', provider: 'openai', providerName: 'OpenAI', listed: [], credential: text('OpenAI API key') })]));
    expect(squash(byRole('alertdialog', 'Route OpenAI through gw.corp.example:8443?').textContent)).toContain('Every OpenAI chat request, with your OpenAI API key, goes to');

    await click(byRole('button', 'Route through gateway'));
    expect(last('changeBuiltinModels')).toMatchObject({ account: 'openai', change: { kind: 'setRoute', baseUrl: 'https://gw.corp.example:8443/v1' } });
    const route = { baseUrl: 'https://gw.corp.example:8443/v1', hostPort: 'gw.corp.example:8443', handWritten: false };
    await setState(state([builtin({ account: 'openai', provider: 'openai', providerName: 'OpenAI', listed: [], credential: text('OpenAI API key'), route })]));
    await ack();
    expect(squash(document.body.textContent)).toContain('Routed through gw.corp.example:8443');
    expect(squash(document.body.textContent)).not.toContain('Set in models.json');

    await click(byRole('button', 'Stop routing'));
    expect(last('changeBuiltinModels').change).toEqual({ kind: 'stopRouting' });
    await ack();
    await setState(state([builtin({ account: 'openai', provider: 'openai', providerName: 'OpenAI', listed: [], credential: text('OpenAI API key') })]));
    await flush();
    expect(squash(byRole('status', /Requests go to OpenAI directly again\./).textContent)).toBe('Requests go to OpenAI directly again.');
    expect(byRole('textbox', 'Gateway address')).toBeTruthy();
  });

  it('marks a hand-written route "Set in models.json", offering Open models.json instead of Stop routing', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ route: { baseUrl: 'http://10.0.0.5:4000', hostPort: '10.0.0.5:4000', handWritten: true } })]));
    expect(squash(document.body.textContent)).toContain('Set in models.json');
    expect(squash(document.body.textContent)).toContain('Routed through 10.0.0.5:4000');
    expect(allByRole('button', 'Stop routing')).toHaveLength(0);
    await click(byRole('button', 'Open models.json'));
    expect(last('openUserModelsFile')).toEqual({ type: 'openUserModelsFile' });
  });

  it('shows the routed chip with its tooltip on the provider\'s row in the list', async () => {
    await open();
    await setState(state([builtin({ route: { baseUrl: 'https://gw.corp.example:8443/v1', hostPort: 'gw.corp.example:8443', handWritten: false } })]));
    const chip = document.querySelector<HTMLElement>('[data-testid="settings-row-account-deepseek"] [data-testid="routed-chip"]')
      ?? [...document.querySelectorAll<HTMLElement>('[data-testid="routed-chip"]')].find((element) => element.closest('li')?.textContent?.includes('DeepSeek'));
    expect(squash(chip?.textContent)).toContain('Routed through gw.corp.example:8443');
    expect(chip?.getAttribute('title')).toBe('Chat requests and this provider\'s credential go to https://gw.corp.example:8443/v1.');
    // the list mounts with the route in place, which is no route appearing
    expect(chip?.classList.contains('d-badge-pop')).toBe(false);
  });
});

describe('what a provider supports', () => {
  it('leaves out the route section of a provider that takes no route', async () => {
    await open('builtin:github-copilot');
    await setState(state([builtin({ account: 'github-copilot', provider: 'github-copilot', providerName: 'GitHub Copilot', supports: { extras: true, overrides: true, route: false } })]));
    expect(allByRole('textbox', 'Gateway address')).toHaveLength(0);
    expect(squash(document.body.textContent)).not.toContain('Route through a gateway');
    expect(allByRole('button', 'Add model')).toHaveLength(1);
  });

  // Damocles' StepFun provider supplies the address and API, so the change carries the model alone
  it('adds a StepFun model that starts thinking at StepFun\'s levels, sending saveExtra with the model only', async () => {
    await open('builtin:stepfun');
    await setState(state([builtin({ account: 'stepfun', provider: 'stepfun', providerName: 'StepFun', listed: [], credential: text('StepFun API key') })]));
    await click(byRole('button', 'Add model'));
    await type(byRole('textbox', 'Model id'), 'step-x');
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels').change).toEqual({ kind: 'saveExtra', model: { id: 'step-x', reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: null, max: null } } });
  });

  // a price changes nothing on a flat plan; one saved in models.json stays there
  it('offers no price for an extra of a provider that bills every credential flat, keeps a saved one, and marks none Unpriced', async () => {
    await open('builtin:stepfun');
    const priced = { id: 'step-x', value: 'stepfun/step-x', name: 'Step X', definition: { id: 'step-x', name: 'Step X', cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }, effortLevels: [] };
    const bare = { id: 'step-y', value: 'stepfun/step-y', name: 'Step Y', definition: { id: 'step-y', name: 'Step Y' }, effortLevels: [] };
    await setState(state([builtin({ account: 'stepfun', provider: 'stepfun', providerName: 'StepFun', listed: [], flatFee: true, extras: [priced, bare], credential: text('StepFun API key') })]));
    expect(squash(labelled('Extra models').textContent)).not.toContain('Unpriced');
    await click(byRole('button', 'Edit Step X'));
    const form = document.querySelector<HTMLElement>('[data-testid="builtin-extra-form"]')!;
    expect(allByRole('textbox', 'Input', form)).toHaveLength(0);
    expect(squash(form.textContent)).not.toContain('Price per million tokens');
    expect(squash(form.textContent)).toContain('StepFun bills a flat subscription, so this model takes no price.');
    await click(byRole('button', 'Save'));
    expect(last('changeBuiltinModels').change).toMatchObject({ kind: 'saveExtra', previousId: 'step-x', model: { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } });
  });

  // GitHub bills some accounts by tokens, so the form offers prices and the picker's mark follows the account
  it('offers prices for an extra of a provider whose billing follows the account, marking it Unpriced as the published model list does', async () => {
    await open('builtin:github-copilot');
    const next = { id: 'copilot-next', value: 'github-copilot/copilot-next', name: 'Copilot Next', definition: { id: 'copilot-next', name: 'Copilot Next' }, effortLevels: [] };
    await setState(state([builtin({ account: 'github-copilot', provider: 'github-copilot', providerName: 'GitHub Copilot', supports: { extras: true, overrides: true, route: false }, listed: [], extras: [next] })]));
    expect(squash(labelled('Extra models').textContent)).toContain('Unpriced');
    const published = { value: 'github-copilot/copilot-next', displayName: 'Copilot Next', description: '', piProvider: 'github-copilot' as const, flatFee: true };
    useSettingsStore().setAvailableModels([published]);
    await nextTick();
    expect(squash(labelled('Extra models').textContent)).not.toContain('Unpriced');
    useSettingsStore().setAvailableModels([{ ...published, pricing: 'unpriced' }]);
    await nextTick();
    expect(squash(labelled('Extra models').textContent)).toContain('Unpriced');
    await click(byRole('button', 'Edit Copilot Next'));
    expect(squash(document.querySelector<HTMLElement>('[data-testid="builtin-extra-form"]')!.textContent)).toContain('Price per million tokens');
  });

  it('shows only Sign-in and key for an account core lists no built-in entry for', async () => {
    await open('builtin:typesafe');
    await setState(state([builtin()]));
    expect(squash(document.body.textContent)).toContain('Sign-in and key');
    for (const heading of ['Extra models', 'Changed models', 'Route through a gateway']) expect(squash(document.body.textContent)).not.toContain(heading);
  });
});

describe('unsaved edits on a built-in provider page', () => {
  beforeEach(() => document.documentElement.setAttribute('data-reduced-motion', ''));
  afterEach(() => document.documentElement.removeAttribute('data-reduced-motion'));
  const question = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="settings-leave-question"]');
  const closed = (): number => mounted.at(-1)!.emitted('closed')?.length ?? 0;
  const back = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="accounts-sub-page-back"]')!;

  it('asks before a new extra model is left, and Save sends it and closes Settings once core saved it', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await click(byRole('button', 'Add model'));
    await type(byRole('textbox', 'Model id'), 'deepseek-v5-preview');
    await click(back());
    expect(squash(question()!.textContent)).toContain('Save your changes to the new DeepSeek model?');
    await click(byRole('button', 'Keep editing', question()!));
    expect(byRole('heading', 'Add model')).toBeTruthy();

    await click(byRole('button', 'Close (Esc)'));
    await click(byRole('button', 'Save', question()!));
    expect(last('changeBuiltinModels').change).toMatchObject({ kind: 'saveExtra', model: { id: 'deepseek-v5-preview' } });
    expect(closed()).toBe(0);
    await setState(state([builtin({ extras: [extra('deepseek-v5-preview', 'deepseek-v5-preview')] })]));
    await ack([], text('Saved. {0} models are in the picker.', 3));
    expect(closed()).toBe(1);
  });

  it('keeps the extra model form open with core\'s refusal when the save is refused', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await click(byRole('button', 'Add model'));
    await type(byRole('textbox', 'Context window'), '128000');
    await click(byRole('button', 'Close (Esc)'));
    await click(byRole('button', 'Save', question()!));
    await ack([{ field: 'id', message: text('Enter a model id.') }]);
    expect(question()).toBeNull();
    expect(closed()).toBe(0);
    expect(fieldError(byRole('textbox', 'Model id'))).toBe('Enter a model id.');
  });

  it('names an edited extra model, and asks nothing once its edit is typed back', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin({ extras: [extra('deepseek-v5-preview', 'V5 Preview')] })]));
    await click(byRole('button', 'Edit V5 Preview'));
    await type(document.querySelector<HTMLElement>('[data-field="name"]')!, 'V5');
    await click(back());
    expect(squash(question()!.textContent)).toContain('Save your changes to V5 Preview?');
    await click(byRole('button', 'Keep editing', question()!));
    await type(document.querySelector<HTMLElement>('[data-field="name"]')!, 'V5 Preview');
    await click(back());
    expect(question()).toBeNull();
    expect(allByRole('heading', 'Edit V5 Preview')).toHaveLength(0);
  });

  it('asks before a changed listed model is left, and Discard drops the change', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await click(byRole('button', 'Change a listed model'));
    await type(byRole('textbox', 'Context window'), '64000');
    await click(byRole('button', 'Close (Esc)'));
    expect(squash(question()!.textContent)).toContain('Save your changes to DeepSeek V4 Pro?');
    await click(byRole('button', 'Discard', question()!));
    expect(closed()).toBe(1);
    expect(posted.some((m) => m.type === 'changeBuiltinModels')).toBe(false);
  });

  it('asks about a typed gateway address, whose Save asks to confirm the route and keeps Settings open', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await type(byRole('textbox', 'Gateway address'), 'https://gw.corp.example:8443/v1');
    await click(byRole('button', 'Close (Esc)'));
    expect(squash(question()!.textContent)).toContain('Save your changes to the DeepSeek gateway route?');
    await click(byRole('button', 'Save', question()!));
    expect(question()).toBeNull();
    expect(closed()).toBe(0);
    expect(byRole('alertdialog', 'Route DeepSeek through gw.corp.example:8443?')).toBeTruthy();
    expect(posted.some((m) => m.type === 'changeBuiltinModels')).toBe(false);
  });

  it('leaves a nested form without asking about the page under it, and asks about that page as Settings closes', async () => {
    await open('builtin:deepseek');
    await setState(state([builtin()]));
    await type(byRole('textbox', 'Gateway address'), 'https://gw.corp.example:8443/v1');
    await click(byRole('button', 'Add model'));
    await click(back());
    expect(question()).toBeNull();
    expect(byRole<HTMLInputElement>('textbox', 'Gateway address').value).toBe('https://gw.corp.example:8443/v1');

    await click(back());
    expect(squash(question()!.textContent)).toContain('Save your changes to the DeepSeek gateway route?');
    await click(byRole('button', 'Discard', question()!));
    expect(allByRole('heading', 'DeepSeek')).toHaveLength(0);
  });
});
