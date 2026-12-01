// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineComponent, h, nextTick, ref, type Component, type Ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useExtensionUiStore } from '@/stores/useExtensionUiStore';
import { useVoiceJarvisStore } from '@/stores/useVoiceJarvisStore';
import { settingsViewHandlers } from '@/composables/message-handler/handlers/settings-handlers';
import { ACCOUNT_PROVIDER_IDS } from '@shared/settings-sections';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import {
  FORM_APIS,
  type FetchedModel,
  type UserModelFieldError,
  type UserModelProvider,
  type UserModelProviderDraft,
  type UserModelRowModel,
  type UserModelsState,
  type UserModelTestOutcome,
} from '@shared/user-models';
import SettingsModal from '../SettingsModal.vue';
import SettingSelect from '../controls/SettingSelect.vue';
import { provideAttachmentGeneration } from '../attachment-generation';
import { NO_HOST_SETTINGS } from '../settings-rows';

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();

let posted: WebviewToExtensionMessage[] = [];
const mounted: VueWrapper[] = [];

const text = (message: string, ...args: LocalizedText['args'] & unknown[]): LocalizedText => (args.length > 0 ? { message, args } : { message });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const q = <T extends HTMLElement = HTMLElement>(testId: string, root: ParentNode = document): T | null => root.querySelector<T>(`[data-testid="${testId}"]`);
const qa = (testId: string, root: ParentNode = document): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
const field = <T extends HTMLElement = HTMLInputElement>(path: string): T | null => document.querySelector<T>(`[data-field="${path}"]`);

function row(id: string, name: string, over: Partial<UserModelRowModel> = {}): UserModelRowModel {
  return { id, value: `lmstudio/${id}`, name, definition: { id, name }, effortLevels: [], ...over };
}

function provider(over: Partial<UserModelProvider> = {}): UserModelProvider {
  return {
    id: 'lmstudio',
    name: 'LM Studio',
    formName: 'LM Studio',
    origin: { kind: 'user', label: text('Yours') },
    status: { kind: 'noKeyNeeded', text: text('No key needed') },
    meta: text('{0} models', 2),
    pickable: true,
    managed: true,
    preset: 'lmstudio',
    location: { kind: 'direct' },
    baseUrl: 'http://localhost:1234/v1',
    api: 'openai-completions',
    apiKey: 'none',
    keyless: true,
    headers: [],
    models: [row('qwen3-32b', 'Qwen3 32B', { toolCalling: 'yes' }), row('gemma-3-12b', 'Gemma 3 12B', { toolCalling: 'no' })],
    ...over,
  };
}

function state(providers: UserModelProvider[] = [], over: Partial<UserModelsState> = {}): UserModelsState {
  return { providers, chatApis: [...FORM_APIS], reservedIds: ['anthropic', 'openai', ...providers.map((p) => p.id)], builtins: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] }, ...over };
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

// The bridges post with structured clone, which throws on a Vue reactive proxy, so every posted message must clone.
function last<T extends WebviewToExtensionMessage['type']>(type: T): Extract<WebviewToExtensionMessage, { type: T }> {
  const found = posted.filter((m): m is Extract<WebviewToExtensionMessage, { type: T }> => m.type === type).at(-1);
  if (!found) throw new Error(`nothing posted of type ${type}`);
  expect(() => structuredClone(found)).not.toThrow();
  return found;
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

describe('the Providers list', () => {
  it('shows the loading state until core sends the providers, then their rows in core\'s words', async () => {
    await open();
    const loading = q('user-models-loading');
    expect(loading?.getAttribute('role')).toBe('status');
    expect(loading?.textContent).toContain('Loading providers…');

    await setState(state([provider()]));
    expect(q('user-models-loading')).toBeNull();
    const shown = q('user-provider-row-lmstudio')!;
    expect(q('user-provider-origin', shown)?.textContent).toContain('Yours');
    expect(q('user-provider-status', shown)?.textContent).toContain('No key needed');
    expect(q('user-provider-meta', shown)?.textContent).toContain('2 models');
    expect(q('user-models-providers')?.getAttribute('aria-label')).toBe('Providers');
  });

  it('shows the file error with its line and column, copies it through core, and opens the file', async () => {
    await open();
    const detail = text('Line {0}, column {1}: {2}', 14, 9, text('Expected a comma or a closing brace.'));
    await setState(state([provider()], { fileError: { line: 14, column: 9, message: text('Expected a comma or a closing brace.'), detail } }));
    const banner = q('user-models-file-error')!;
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('models.json has an error');
    expect(q('user-models-file-error-detail')?.textContent).toBe('Line 14, column 9: Expected a comma or a closing brace.');

    await click(q('user-models-copy-error'));
    const copy = last('copyUserModelsFileError');
    await respond({ type: 'copyUserModelsFileErrorAck', requestId: copy.requestId, ok: true });
    expect(q('user-models-copy-error')?.textContent).toContain('Copied');

    await click(q('user-models-open-file'));
    expect(last('openUserModelsFile')).toEqual({ type: 'openUserModelsFile' });
  });

  it('says so when core could not copy the error', async () => {
    await open();
    await setState(state([], { fileError: { line: 1, column: 1, message: text('x'), detail: text('Line 1, column 1: x') } }));
    await click(q('user-models-copy-error'));
    await respond({ type: 'copyUserModelsFileErrorAck', requestId: last('copyUserModelsFileError').requestId, ok: false });
    expect(q('user-models-file-error')?.textContent).toContain('Could not copy the error. Select it and copy it yourself.');
    expect(q('user-models-copy-error')?.textContent).toContain('Copy error');
  });

  it('shows core\'s reset notice, whose Review opens the reset provider', async () => {
    await open();
    await setState(state([provider()], { locationReset: { providerIds: ['lmstudio'], notice: text('Location was reset for 1 provider because models.json changed outside Settings. It now runs from the computer that holds the file.') } }));
    const notice = q('user-models-location-reset')!;
    expect(notice.textContent).toContain('Location was reset for 1 provider');
    await click(notice.querySelector('button'));
    expect(q('endpoint-form')).not.toBeNull();
    expect(document.querySelector('h3')?.textContent).toContain('Edit LM Studio');
  });

  // In the app core's state is usually here before the user opens a form, so the form must not wait for a change.
  it.each(['newEndpoint:lmstudio', 'endpoint:lmstudio'])('opens %s at once when core\'s state arrived before it', async (subPage) => {
    useSettingsStore().setUserModels(state([provider()]));
    await open(subPage);
    expect(q('user-models-loading')).toBeNull();
    expect(field('baseUrl')?.value).toBe('http://localhost:1234/v1');
  });

  it('opens a preset\'s form from Add a model with the list already loaded', async () => {
    await open();
    await setState(state());
    await click(q('user-models-add'));
    await click(q('add-model-preset-ollama'));
    expect(field('baseUrl')?.value).toBe('http://localhost:11434/v1');
    expect(document.querySelector('h3')?.textContent).toContain('Add a server');
  });

  it('lands a saved new provider in the list with the arrival motion, core\'s saved line, and focus on its Edit', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    expect(q('endpoint-form')).not.toBeNull();
    await click(q('endpoint-save'));
    const save = last('saveUserModelProvider');
    expect(save.draft).toMatchObject({ id: 'lmstudio', isNew: true, preset: 'lmstudio', baseUrl: 'http://localhost:1234/v1', keyless: true });

    await setState(state([provider()]));
    await respond({ type: 'saveUserModelProviderAck', requestId: save.requestId, ok: true, errors: [], saved: text('Saved. {0} models are in the picker.', 2) });
    expect(q('endpoint-form')).toBeNull();
    expect(q('user-models-saved')?.textContent).toContain('Saved. 2 models are in the picker.');
    const arrived = q('user-provider-row-lmstudio')!;
    expect(arrived.hasAttribute('data-arrived')).toBe(true);
    expect(arrived.classList.contains('d-row-arrive')).toBe(true);
    expect(arrived.classList.contains('d-flash-under')).toBe(true);
    expect(document.activeElement).toBe(q('user-provider-edit', arrived));
  });

  // core escapes the names a view shows; the form saves back the names as models.json holds them
  it('shows core\'s escaped names on the row and the title, and saves the file\'s own names unchanged', async () => {
    const rawProvider = 'Team \u{1F469}\u200D\u{1F4BB}\tLab \u202Eexe.txt';
    const shownProvider = 'Team \u{1F469}\\u200d\u{1F4BB}\\u0009Lab \\u202eexe.txt';
    const rawModel = 'Coder \u{1F468}\u200D\u{1F52C}\tv2 \u202Efdp.exe';
    const shownModel = 'Coder \u{1F468}\\u200d\u{1F52C}\\u0009v2 \\u202efdp.exe';
    const named = provider({ name: shownProvider, formName: rawProvider, models: [row('coder', rawModel, { name: shownModel })] });
    await open();
    await setState(state([named]));
    expect(q('user-provider-row-lmstudio')?.textContent).toContain(shownProvider);

    await click(q('user-provider-edit', q('user-provider-row-lmstudio')!));
    expect(document.querySelector('h3')?.textContent).toContain(shownProvider);
    expect(field('name')?.value).toBe(rawProvider);
    await click(q('endpoint-save'));
    const saved = last('saveUserModelProvider').draft;
    expect(saved.name).toBe(rawProvider);
    expect(saved.models.map((m) => m.name)).toEqual([rawModel]);
  });

  // settings.css loads after motion.css in the same layer, so a lone .d-row-arrive loses to .sm-row's rise
  it('slides an arrived row in over the rows\' rise, and flashes its ground once the slide is done', async () => {
    const css = readFileSync(join(__dirname, '..', 'settings.css'), 'utf8');
    expect(css).toMatch(/\.sm-row\.d-row-arrive\s*\{[^}]*animation:\s*d-slide\b/);
    expect(css).toMatch(/\.sm-row\.d-row-arrive::after\s*\{[^}]*animation-delay:/);
    await open('newEndpoint:lmstudio');
    await setState(state());
    await click(q('endpoint-save'));
    await setState(state([provider()]));
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: true, errors: [], saved: text('Saved. {0} models are in the picker.', 2) });
    expect(q('user-provider-row-lmstudio')!.className).not.toContain('animation-delay');
  });

  it('returns to the list from an edit page core lists no provider for', async () => {
    await open('endpoint:gone');
    await setState(state([provider()]));
    expect(q('endpoint-form')).toBeNull();
    expect(q('user-models-loading')).toBeNull();
    expect(q('user-provider-row-lmstudio')).not.toBeNull();
  });

  it('does not replay the arrival on an edited provider', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await click(q('endpoint-save'));
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: true, errors: [], saved: text('Saved. {0} models are in the picker.', 2) });
    expect(q('user-provider-row-lmstudio')?.hasAttribute('data-arrived')).toBe(false);
  });

  // A userModelsState broadcast can reach a chat page whose Settings never asked for the account statuses.
  it('shows the empty block only once core has published every account status, all off', async () => {
    const ctx = { stores: { settingsStore: useSettingsStore(), uiStore: useUIStore(), extensionUiStore: useExtensionUiStore(), voiceJarvisStore: useVoiceJarvisStore() } };
    await open();
    settingsViewHandlers.userModelsState({ type: 'userModelsState', state: state() }, ctx);
    await nextTick();
    await flush();
    expect(q('user-models-loading')).toBeNull();
    expect(q('user-models-empty')).toBeNull();

    settingsViewHandlers.claudeAuthStatusChanged({ type: 'claudeAuthStatusChanged', mode: 'none' }, ctx);
    settingsViewHandlers.openaiAuthStatusChanged({ type: 'openaiAuthStatusChanged', status: { chatgpt: { signedIn: false }, codex: { signedIn: false }, apikey: { configured: false } }, preferApiKey: false }, ctx);
    const [final, ...rest] = [...ACCOUNT_PROVIDER_IDS].reverse();
    for (const provider of rest) settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider, configured: false, external: null, signedIn: false, preferApiKey: false }, ctx);
    await nextTick();
    expect(q('user-models-empty')).toBeNull();

    settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: final!, configured: false, external: null, signedIn: false, preferApiKey: false }, ctx);
    await nextTick();
    expect(q('user-models-empty')).not.toBeNull();

    settingsViewHandlers.claudeAuthStatusChanged({ type: 'claudeAuthStatusChanged', mode: 'allowance' }, ctx);
    await nextTick();
    expect(q('user-models-empty')).toBeNull();
  });

  it('shows no empty block while a built-in provider has an extra or changed model or a route, though no account has a credential', async () => {
    const ctx = { stores: { settingsStore: useSettingsStore(), uiStore: useUIStore(), extensionUiStore: useExtensionUiStore(), voiceJarvisStore: useVoiceJarvisStore() } };
    await open();
    settingsViewHandlers.claudeAuthStatusChanged({ type: 'claudeAuthStatusChanged', mode: 'none' }, ctx);
    settingsViewHandlers.openaiAuthStatusChanged({ type: 'openaiAuthStatusChanged', status: { chatgpt: { signedIn: false }, codex: { signedIn: false }, apikey: { configured: false } }, preferApiKey: false }, ctx);
    for (const id of ACCOUNT_PROVIDER_IDS) settingsViewHandlers.providerAuthStatusChanged({ type: 'providerAuthStatusChanged', provider: id, configured: false, external: null, signedIn: false, preferApiKey: false }, ctx);
    const anthropic = (over: Partial<UserModelsState['builtins'][number]> = {}): UserModelsState['builtins'][number] => ({
      account: 'anthropic', provider: 'anthropic', providerName: 'Anthropic', supports: { extras: true, overrides: true, route: true }, extras: [], listed: [], overrides: [], credential: text('Anthropic credential'), ...over,
    });
    await setState(state([], { builtins: [anthropic()] }));
    expect(q('user-models-empty')).not.toBeNull();

    await setState(state([], { builtins: [anthropic({ extras: [{ id: 'claude-sonnet-5', value: 'anthropic/claude-sonnet-5', name: 'Sonnet 5', definition: { id: 'claude-sonnet-5' }, effortLevels: [] }] })] }));
    expect(q('user-models-empty')).toBeNull();
    await setState(state([], { builtins: [anthropic({ overrides: [{ modelId: 'claude-sonnet-4-5', override: { contextWindow: 64_000 } }] })] }));
    expect(q('user-models-empty')).toBeNull();
    await setState(state([], { builtins: [anthropic({ route: { baseUrl: 'https://gw.example.com/v1', hostPort: 'gw.example.com', handWritten: false } })] }));
    expect(q('user-models-empty')).toBeNull();
  });
});

describe('deleting a provider', () => {
  it('asks first, and Cancel deletes nothing', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await click(q('endpoint-delete'));
    const dialog = q('endpoint-delete-confirm')!;
    expect(dialog.textContent).toContain('Delete LM Studio?');
    expect(dialog.textContent).toContain('Its models leave every picker. Chats that use them switch to your default model.');
    await click(q('confirm-cancel'));
    expect(q('endpoint-delete-confirm')).toBeNull();
    expect(posted.some((m) => m.type === 'deleteUserModelProvider')).toBe(false);
    expect(q('endpoint-form')).not.toBeNull();
  });

  it('deletes on Delete and returns to the list once core confirms', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await click(q('endpoint-delete'));
    await click(q('confirm-action'));
    const sent = last('deleteUserModelProvider');
    expect(sent.providerId).toBe('lmstudio');
    await setState(state());
    await respond({ type: 'deleteUserModelProviderAck', requestId: sent.requestId, ok: true, errors: [] });
    expect(q('endpoint-form')).toBeNull();
    expect(q('user-provider-row-lmstudio')).toBeNull();
  });

  it('stays on the form with core\'s reason when the delete fails', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await click(q('endpoint-delete'));
    await click(q('confirm-action'));
    await respond({ type: 'deleteUserModelProviderAck', requestId: last('deleteUserModelProvider').requestId, ok: false, errors: [{ message: text('models.json could not be written.') }] });
    expect(q('endpoint-form')).not.toBeNull();
    expect(q('endpoint-form-errors')?.textContent).toContain('models.json could not be written.');
  });
});

describe('a refused save', () => {
  async function refuse(errors: UserModelFieldError[]): Promise<void> {
    await click(q('endpoint-save'));
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: false, errors });
  }

  it('shows each error under its field, shakes it, focuses the first in the form, and lists the rest in the footer', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await refuse([
      { field: 'models', message: text('Add at least one model.') },
      { field: 'baseUrl', message: text('Enter an address that starts with http:// or https://.') },
      { message: text('models.json changed while you edited. Try again.') },
    ]);
    const base = field('baseUrl')!;
    expect(document.activeElement).toBe(base);
    expect(base.getAttribute('aria-invalid')).toBe('true');
    expect(base.closest('.sm-input')?.classList.contains('d-shake')).toBe(true);
    const messages = qa('endpoint-field-error').map((e) => e.textContent?.trim());
    expect(messages).toEqual(expect.arrayContaining(['Enter an address that starts with http:// or https://.', 'Add at least one model.']));
    expect(q('endpoint-form-errors')?.textContent).toContain('models.json changed while you edited. Try again.');
  });

  it('opens a collapsed model row whose field is in error and focuses that field', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    expect(field('models.1.contextWindow')).toBeNull();
    await refuse([{ field: 'models.1.contextWindow', message: text('Enter a whole number of tokens.') }]);
    await flush();
    expect(document.activeElement).toBe(field('models.1.contextWindow'));
  });

  it('focuses the footer alert when no error names a field', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await refuse([{ message: text('Your models change only in the User tab on your computer.') }]);
    expect(document.activeElement).toBe(q('endpoint-form-errors'));
  });
});

describe('Test connection', () => {
  const outcomes: UserModelTestOutcome[] = [
    { kind: 'connected', modelCount: 3, message: text('Connected. The server lists {0} models.', 3) },
    { kind: 'refused', hostPort: 'localhost:1234', message: text("Can't reach {0}: connection refused.", 'localhost:1234') },
    { kind: 'timedOut', hostPort: 'localhost:1234', message: text('No answer from {0} within 10 seconds.', 'localhost:1234') },
    { kind: 'redirects', origin: 'http://127.0.0.1:1234', message: text("The server redirects to {0}. Damocles doesn't follow redirects. Use that address if you trust it.", 'http://127.0.0.1:1234') },
    { kind: 'keyRejected', status: 401, message: text('The server rejected the key ({0}).', 401) },
    { kind: 'wrongApi', api: 'openai-completions', message: text('The server answered, but not with the {0} API.', 'OpenAI Chat Completions') },
  ];
  const lines: Record<UserModelTestOutcome['kind'], string> = {
    connected: 'Connected. The server lists 3 models.',
    refused: "Can't reach localhost:1234: connection refused.",
    timedOut: 'No answer from localhost:1234 within 10 seconds.',
    redirects: "The server redirects to http://127.0.0.1:1234. Damocles doesn't follow redirects. Use that address if you trust it.",
    keyRejected: 'The server rejected the key (401).',
    wrongApi: 'The server answered, but not with the OpenAI Chat Completions API.',
  };

  it.each(outcomes)('shows the $kind outcome in core\'s words', async (outcome) => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await click(q('endpoint-test'));
    expect(q('endpoint-test')?.textContent).toContain('Testing…');
    expect(q('endpoint-probe-track')).not.toBeNull();
    const probe = last('probeUserModelEndpoint');
    expect(probe).toMatchObject({ action: 'test', target: { preset: 'lmstudio', baseUrl: 'http://localhost:1234/v1', api: 'openai-completions', headers: [] } });

    await respond({ type: 'userModelProbeResult', requestId: probe.requestId, result: { action: 'test', outcome } });
    const result = q('endpoint-test-result')!;
    expect(result.getAttribute('data-outcome')).toBe(outcome.kind);
    expect(result.textContent).toContain(lines[outcome.kind]);
    expect(q('endpoint-use-origin') !== null).toBe(outcome.kind === 'redirects');
    expect(q('endpoint-test')?.textContent).toContain('Test connection');
  });

  it('ignores a result for another request', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await click(q('endpoint-test'));
    await respond({ type: 'userModelProbeResult', requestId: 'someone-else', result: { action: 'test', outcome: outcomes[0]! } });
    expect(q('endpoint-test-result')).toBeNull();
  });

  it('puts the redirect\'s origin with the typed path in Base URL on "Use <origin>"', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await click(q('endpoint-test'));
    await respond({ type: 'userModelProbeResult', requestId: last('probeUserModelEndpoint').requestId, result: { action: 'test', outcome: outcomes[3]! } });
    const use = q('endpoint-use-origin')!;
    expect(use.textContent?.trim()).toBe('Use http://127.0.0.1:1234');
    await click(use);
    expect(field('baseUrl')!.value).toBe('http://127.0.0.1:1234/v1');
    expect(document.activeElement).toBe(field('baseUrl'));
    expect(q('endpoint-test-result')).toBeNull();
  });
});

describe('headers', () => {
  it('adds a header row focused on its name, and masks the value once it is secret', async () => {
    await open('newEndpoint:other');
    await setState(state());
    await click(q('endpoint-add-header-headers'));
    const headerRow = qa('endpoint-header-row')[0]!;
    expect(document.activeElement).toBe(field('headers.0.name'));
    const value = q<HTMLInputElement>('endpoint-header-value', headerRow)!;
    expect(value.type).toBe('text');
    await click(q('endpoint-header-secret', headerRow));
    expect(q<HTMLInputElement>('endpoint-header-value', headerRow)!.type).toBe('password');

    await type(field('headers.0.name'), 'X-Secret');
    await type(q<HTMLInputElement>('endpoint-header-value', headerRow), 'hv-typed');
    await click(q('endpoint-test'));
    expect(last('probeUserModelEndpoint').target.headers).toEqual([{ name: 'X-Secret', secret: true, value: 'hv-typed' }]);
  });

  it('shows a stored secret as set without its value, sends it as kept, and shows it unset once the address moves to another origin', async () => {
    await open('endpoint:gateway');
    await setState(state([provider({ id: 'gateway', name: 'Gateway', preset: 'other', baseUrl: 'https://gw.example/v1', apiKey: 'stored', keyless: false, headers: [{ name: 'X-Secret', secret: true, stored: true }, { name: 'X-Org', secret: false, value: 'team' }] })]));
    const secret = q<HTMLInputElement>('endpoint-header-value', qa('endpoint-header-row')[0]!)!;
    expect(secret.type).toBe('password');
    expect(secret.value).toBe('');
    expect(secret.placeholder).toBe('••••••••');
    expect(q<HTMLInputElement>('endpoint-api-key')!.placeholder).toBe('••••••••');
    expect(q('endpoint-key-state')?.textContent).toContain('Key saved');

    await click(q('endpoint-save'));
    const kept = last('saveUserModelProvider').draft;
    expect(kept.headers).toEqual([{ name: 'X-Secret', secret: true }, { name: 'X-Org', secret: false, value: 'team' }]);
    expect(kept).not.toHaveProperty('apiKey');

    await type(field('baseUrl'), 'https://other.example/v1');
    expect(q<HTMLInputElement>('endpoint-header-value', qa('endpoint-header-row')[0]!)!.placeholder).toBe('');
    expect(q<HTMLInputElement>('endpoint-api-key')!.placeholder).toBe('');
    expect(q('endpoint-key-state')?.dataset['state']).toBe('moved');
  });
});

describe('Fetch models', () => {
  async function fetchWith(outcome: Extract<ExtensionToWebviewMessage, { type: 'userModelProbeResult' }>['result']['outcome']): Promise<void> {
    await click(q('endpoint-fetch'));
    const probe = last('probeUserModelEndpoint');
    expect(probe.action).toBe('fetch');
    await respond({ type: 'userModelProbeResult', requestId: probe.requestId, result: { action: 'fetch', outcome } as never });
  }

  it('says the server lists none, with no list', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await fetchWith({ kind: 'models', models: [], capabilitiesReported: false, message: text('The server lists no models. Type a model id below.') });
    expect(q('endpoint-fetch-status')?.textContent?.trim()).toBe('The server lists no models. Type a model id below.');
    expect(q('endpoint-fetched')).toBeNull();
  });

  it('shows why the fetch failed, in the error tone, with no list', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await fetchWith({ kind: 'failed', message: text("Couldn't fetch models: {0}.", 'connection refused') });
    const status = q('endpoint-fetch-status')!;
    expect(status.textContent?.trim()).toBe("Couldn't fetch models: connection refused.");
    expect(status.classList.contains('sm-hint-error')).toBe(true);
    expect(q('endpoint-fetched')).toBeNull();
  });

  it('lists a server that reports no capabilities with no capability chips and no chat-only note', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    const models: FetchedModel[] = [{ id: 'qwen3-32b', contextWindow: 32768 }, { id: 'gemma-3-12b' }];
    await fetchWith({ kind: 'models', models, capabilitiesReported: false, message: text("The server lists {0} models. Tick the ones to add. It doesn't report what each model can do.", 2) });
    expect(q('endpoint-fetch-status')?.textContent).toContain("It doesn't report what each model can do.");
    const list = q('endpoint-fetched')!;
    expect(list.getAttribute('aria-label')).toBe('Models on the server');
    expect(qa('model-chips', list).map((chips) => chips.textContent?.trim())).toEqual(['32K context', '']);
    expect(list.textContent).not.toContain('Tools');
    expect(q('endpoint-fetched-chat-only')).toBeNull();
    expect(q('model-chip-chat-only')).toBeNull();
  });

  it('marks a model its server reports without tool calling Chat only, with the note, and carries the report into the save', async () => {
    await open('newEndpoint:ollama');
    await setState(state());
    const models: FetchedModel[] = [
      { id: 'qwen3:32b', contextWindow: 40960, capabilities: { tools: true, vision: false, thinking: true } },
      { id: 'gemma3:27b', contextWindow: 131072, capabilities: { tools: false, vision: true, thinking: false } },
    ];
    await fetchWith({ kind: 'models', models, capabilitiesReported: true, message: text('The server lists {0} models. Tick the ones to add.', 2) });
    const list = q('endpoint-fetched')!;
    const qwen = list.querySelector<HTMLElement>('[data-model="qwen3:32b"]')!;
    const gemma = list.querySelector<HTMLElement>('[data-model="gemma3:27b"]')!;
    expect(qwen.textContent).toContain('Tools');
    expect(q('model-chip-chat-only', qwen)).toBeNull();
    expect(q('endpoint-fetched-chat-only', qwen)).toBeNull();
    expect(gemma.textContent).not.toContain('Tools');
    expect(q('model-chip-chat-only', gemma)?.textContent).toContain('Chat only');
    expect(q('endpoint-fetched-chat-only', gemma)?.textContent).toContain("Its server says this model can only chat: it can't read or edit your files or run commands for you, so it can't do agent work.");

    for (const fetched of [qwen, gemma]) await click(fetched.querySelector<HTMLElement>('button[role="checkbox"]'));
    const gemmaRow = qa('endpoint-model-row').find((r) => r.getAttribute('data-model') === 'gemma3:27b')!;
    expect(q('endpoint-model-chat-only', gemmaRow)).not.toBeNull();
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft.toolCalling).toEqual({ 'qwen3:32b': 'yes', 'gemma3:27b': 'no' });
  });
});

describe('the models of a provider', () => {
  it('shows the Chat only chip and note on a saved model its server reported without tool calling, and only there', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    const [qwen, gemma] = qa('endpoint-model-row');
    expect(q('model-chip-chat-only', qwen!)).toBeNull();
    expect(q('endpoint-model-chat-only', qwen!)).toBeNull();
    expect(q('model-chip-chat-only', gemma!)?.textContent).toContain('Chat only');
    expect(q('endpoint-model-chat-only', gemma!)?.getAttribute('role')).toBe('note');
  });

  it('adds a model by id as a new open row with its Model id focused', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    expect(q('endpoint-no-models')).not.toBeNull();
    await click(q('endpoint-add-by-id'));
    expect(q('endpoint-no-models')).toBeNull();
    expect(qa('endpoint-model-row')).toHaveLength(1);
    expect(document.activeElement).toBe(field('models.0.id'));
    await type(field('models.0.id'), 'qwen3-8b');
    await click(q('endpoint-save'));
    const sent: UserModelProviderDraft = last('saveUserModelProvider').draft;
    expect(sent.models.map((m) => m.id)).toEqual(['qwen3-8b']);
  });

  // Core keeps the fields the form does not edit from the file entry each model was loaded from, a renamed one's included.
  it('sends each saved model with the id it was loaded under, and an added one with none', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await click(qa('endpoint-model-row')[0]!.querySelector<HTMLElement>('button[aria-expanded]'));
    await type(field('models.0.id'), 'qwen3-32b-renamed');
    await click(q('endpoint-add-by-id'));
    await type(field('models.2.id'), 'added');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft.models.map((m) => [m.id, m.originalId])).toEqual([['qwen3-32b-renamed', 'qwen3-32b'], ['gemma-3-12b', 'gemma-3-12b'], ['added', undefined]]);
  });

  it('says on a model with an address of its own that no stored key goes to it', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider({ models: [row('far', 'Far', { ownAddress: 'gpu.example.com:8443' }), row('near', 'Near')] })]));
    const [far, near] = qa('endpoint-model-row');
    const note = q('endpoint-model-own-address', far!);
    expect(note?.getAttribute('role')).toBe('note');
    expect(note?.textContent).toContain('gpu.example.com:8443');
    expect(q('endpoint-model-own-address', near!)).toBeNull();
  });

  it('opens Advanced with the compatibility flags, counting the flags the model sets', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider({ models: [row('qwen3-32b', 'Qwen3 32B', { definition: { id: 'qwen3-32b', name: 'Qwen3 32B', compat: { supportsDeveloperRole: true } } })] })]));
    const model = qa('endpoint-model-row')[0]!;
    await click(model.querySelector<HTMLElement>('button[aria-expanded]'));
    await flush();
    expect(q('endpoint-model-flag-count')).toBeNull();
    await click(q('endpoint-model-advanced', model));
    await flush();
    expect(model.textContent).toContain('Thinking level map');
    expect(q('endpoint-model-flag-count', model)?.textContent?.trim()).toBe('1 flag set');

    const unset = [...model.querySelectorAll<HTMLElement>('li button[role="checkbox"]')].find((box) => box.getAttribute('aria-checked') === 'false')!;
    await click(unset);
    expect(q('endpoint-model-flag-count', model)?.textContent?.trim()).toBe('2 flags set');
    await click(q('endpoint-save'));
    expect(Object.keys(last('saveUserModelProvider').draft.models[0]!.compat ?? {})).toHaveLength(2);
  });
});

const KEYED = (): UserModelProvider => provider({
  id: 'gateway', name: 'Gateway', formName: 'Gateway', preset: 'other', baseUrl: 'https://gw.example/v1', apiKey: 'stored', keyless: false,
  headers: [{ name: 'X-Secret', secret: true, stored: true }, { name: 'X-Org', secret: false, value: 'team' }],
});

// reka's Select opens no listbox in happy-dom, so a pick is the select's own event
function select(label: string): { emit: (value: string) => Promise<void> } {
  const found = (mounted[0]!.findAllComponents(SettingSelect as Component) as VueWrapper[]).find((candidate) => (candidate.props() as { label?: string }).label === label);
  if (!found) throw new Error(`no select ${label}`);
  return {
    emit: async (value) => {
      found.vm.$emit('update:modelValue', value);
      await nextTick();
      await flush();
    },
  };
}

const locationRadio = (key: string): HTMLElement => q('endpoint-location-' + key)!.querySelector<HTMLElement>('[role="radio"]')!;

describe('the typed API key', () => {
  it('survives a refused save, so the next save sends it and is not keyless', async () => {
    await open('newEndpoint:other');
    await setState(state());
    await type(q<HTMLInputElement>('endpoint-api-key'), 'sk-typed');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ apiKey: 'sk-typed', keyless: false });
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: false, errors: [{ field: 'name', message: text('Enter a display name.') }] });
    expect(q<HTMLInputElement>('endpoint-api-key')!.value).toBe('sk-typed');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ apiKey: 'sk-typed', keyless: false });
  });

  it('keeps one name on the show toggle, says whether it is pressed, and asks the browser not to fill a saved password', async () => {
    await open('newEndpoint:other');
    await setState(state());
    const key = q<HTMLInputElement>('endpoint-api-key')!;
    expect(key.getAttribute('autocomplete')).toBe('new-password');
    const toggle = document.querySelector<HTMLElement>('button[aria-pressed]')!;
    expect(toggle.getAttribute('aria-label')).toBe('Show API key');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await click(toggle);
    expect(toggle.getAttribute('aria-label')).toBe('Show API key');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(key.type).toBe('text');
  });

  it('moves focus to the key on Clear key, says No key needed, and Keep key takes it back', async () => {
    await open('endpoint:gateway');
    await setState(state([KEYED()]));
    await click(q('endpoint-key-state')!.querySelector('button'));
    expect(document.activeElement).toBe(q('endpoint-api-key'));
    expect(q('endpoint-key-state')?.dataset['state']).toBe('cleared');
    expect(q('endpoint-key-state')?.textContent).toContain('No key needed');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ apiKey: null, keyless: true });
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: false, errors: [{ message: text('models.json could not be written.') }] });

    await click(q('endpoint-key-state')!.querySelector('button'));
    expect(q('endpoint-key-state')?.textContent).toContain('Key saved');
    expect(document.activeElement).toBe(q('endpoint-api-key'));
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ keyless: false });
    expect(last('saveUserModelProvider').draft).not.toHaveProperty('apiKey');
  });
});

describe('a saved provider moved to another address or Location', () => {
  const keyLabel = (): string | undefined => document.querySelector(`label[for="${q('endpoint-api-key')!.id}"]`)?.textContent ?? undefined;

  it('asks for the key and each secret header value again as soon as the address leaves the saved origin, and never saves it keyless', async () => {
    await open('endpoint:gateway');
    await setState(state([KEYED()]));
    expect(q('endpoint-header-secret-moved')).toBeNull();
    expect(keyLabel()).toContain('Optional');
    await type(field('baseUrl'), 'https://other.example/v1');
    const note = q('endpoint-key-state')!;
    expect(note.dataset['state']).toBe('moved');
    expect(keyLabel()).not.toContain('Optional');
    expect(note.textContent).toContain("The saved key doesn't move to another address or Location. Enter it again.");
    expect(q('endpoint-header-secret-moved', qa('endpoint-header-row')[0]!)?.textContent).toContain("The saved value doesn't move to another address or Location. Enter it again.");
    expect(q('endpoint-header-secret-moved', qa('endpoint-header-row')[1]!)).toBeNull();

    await click(q('endpoint-save'));
    const moved = last('saveUserModelProvider').draft;
    expect(moved.keyless).toBe(false);
    expect(moved).not.toHaveProperty('apiKey');
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: false, errors: [{ field: 'headers.0.value', message: text('Enter a value for this secret header.') }] });

    await click(q('endpoint-key-state')!.querySelector('button'));
    expect(q('endpoint-key-state')?.dataset['state']).toBe('cleared');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ apiKey: null, keyless: true });
  });

  it('says the same once another Location is picked for the same address', async () => {
    await open('endpoint:gateway');
    await setState(state([KEYED()], { locations: { hosts: [{ id: 'h1', name: 'gpu-box' }] } }));
    expect(q('endpoint-key-state')?.dataset['state']).toBe('stored');
    await click(locationRadio('through'));
    expect(q('endpoint-key-state')?.dataset['state']).toBe('moved');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ location: { kind: 'thisComputer' }, keyless: false });
  });

  it('keeps a provider saved without its key as needing one, unless No key needed is chosen', async () => {
    await open('endpoint:gateway');
    await setState(state([provider({ ...KEYED(), apiKey: 'none', keyless: false, headers: [] })]));
    expect(q('endpoint-key-state')?.dataset['state']).toBe('missing');
    expect(q('endpoint-key-state')?.textContent).toContain('Not set up');
    expect(keyLabel()).not.toContain('Optional');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft.keyless).toBe(false);
  });
});

describe('the preset', () => {
  it('fills Base URL on a new form only while it still holds the previous preset\'s address', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await select('Preset').emit('ollama');
    expect(field('baseUrl')!.value).toBe('http://localhost:11434/v1');
    await type(field('baseUrl'), 'http://gpu.example:8000/v1');
    await select('Preset').emit('vllm');
    expect(field('baseUrl')!.value).toBe('http://gpu.example:8000/v1');
  });

  it('never changes a saved provider\'s address or API', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider({ api: 'anthropic-messages', baseUrl: 'http://localhost:1234/v1' })]));
    await select('Preset').emit('ollama');
    expect(field('baseUrl')!.value).toBe('http://localhost:1234/v1');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ preset: 'ollama', baseUrl: 'http://localhost:1234/v1', api: 'anthropic-messages' });
  });
});

describe('the Base URL field', () => {
  it('is plain text, so an address the browser would refuse still reaches core and its words', async () => {
    await open('newEndpoint:other');
    await setState(state());
    const base = field('baseUrl')!;
    expect(base.type).toBe('text');
    expect(base.getAttribute('inputmode')).toBe('url');
    await type(base, '192.168.1.5:8000/v1');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft.baseUrl).toBe('192.168.1.5:8000/v1');
  });

  it('keeps the Location choices still while the address is typed, and settles them once it is committed', async () => {
    await open('newEndpoint:other');
    await setState(state([], { locations: { hosts: [{ id: 'h1', name: 'gpu-box' }] } }));
    const base = field('baseUrl')!;
    await type(base, 'http://localhost');
    expect(q('endpoint-location')!.querySelector('[data-form]')?.getAttribute('data-form')).toBe('address');
    await type(base, 'http://localhost.example');
    base.dispatchEvent(new Event('change'));
    await nextTick();
    expect(q('endpoint-location')!.querySelector('[data-form]')?.getAttribute('data-form')).toBe('address');
    await type(base, 'http://localhost:1234/v1');
    base.dispatchEvent(new Event('change'));
    await nextTick();
    expect(q('endpoint-location')!.querySelector('[data-form]')?.getAttribute('data-form')).toBe('loopback');
    expect(locationRadio('thisComputer').getAttribute('aria-checked')).toBe('true');
  });
});

describe('Test connection with unsaved changes', () => {
  it('tests the Location the form shows', async () => {
    await open('endpoint:gateway');
    await setState(state([KEYED()], { locations: { hosts: [{ id: 'h1', name: 'gpu-box' }] } }));
    await click(locationRadio('through'));
    await click(q('endpoint-test'));
    expect(last('probeUserModelEndpoint').target).toMatchObject({ providerId: 'gateway', location: { kind: 'thisComputer' } });
  });

  it('holds both probe buttons while either runs, and drops a test whose address was edited since', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await click(q('endpoint-test'));
    expect(q('endpoint-test')?.getAttribute('aria-disabled')).toBe('true');
    expect(q('endpoint-fetch')?.getAttribute('aria-disabled')).toBe('true');
    const stale = last('probeUserModelEndpoint');
    await type(field('baseUrl'), 'http://localhost:4321/v1');
    expect(q('endpoint-test')?.getAttribute('aria-disabled')).toBeNull();
    await respond({ type: 'userModelProbeResult', requestId: stale.requestId, result: { action: 'test', outcome: { kind: 'connected', modelCount: 1, message: text('Connected. The server lists {0} models.', 1) } } });
    expect(q('endpoint-test-result')).toBeNull();

    await click(q('endpoint-fetch'));
    expect(q('endpoint-test')?.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('secret headers', () => {
  it('sends no value for a secret left empty, so core keeps a stored one or asks for it', async () => {
    await open('newEndpoint:other');
    await setState(state());
    await click(q('endpoint-add-header-headers'));
    await type(field('headers.0.name'), 'X-Token');
    await click(q('endpoint-header-secret'));
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft.headers).toEqual([{ name: 'X-Token', secret: true }]);
  });

  it('keeps a stored secret turned plain and secret again as stored', async () => {
    await open('endpoint:gateway');
    await setState(state([KEYED()]));
    const secretRow = qa('endpoint-header-row')[0]!;
    await click(q('endpoint-header-secret', secretRow));
    await click(q('endpoint-header-secret', secretRow));
    expect(q<HTMLInputElement>('endpoint-header-value', secretRow)!.placeholder).toBe('••••••••');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft.headers[0]).toEqual({ name: 'X-Secret', secret: true });
  });

  it('names the header each row\'s switch and Remove act on', async () => {
    await open('endpoint:gateway');
    await setState(state([KEYED()]));
    const [secretRow, plainRow] = qa('endpoint-header-row');
    expect(q('endpoint-header-secret', secretRow!)?.getAttribute('aria-label')).toBe('Secret: X-Secret');
    expect(q('endpoint-header-remove', plainRow!)?.getAttribute('aria-label')).toBe('Remove header X-Org');
  });
});

describe('removing a row', () => {
  it('moves focus to the next header, then the previous, then Add header', async () => {
    await open('endpoint:gateway');
    await setState(state([KEYED()]));
    await click(q('endpoint-header-remove', qa('endpoint-header-row')[0]!));
    expect(document.activeElement).toBe(field('headers.0.name'));
    expect(field<HTMLInputElement>('headers.0.name')!.value).toBe('X-Org');
    await click(q('endpoint-header-remove', qa('endpoint-header-row')[0]!));
    expect(document.activeElement).toBe(q('endpoint-add-header-headers'));
  });

  it('moves focus to the next model, then the previous, then Add model by id', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await click(q('endpoint-model-remove', qa('endpoint-model-row')[0]!));
    expect(document.activeElement).toBe(qa('endpoint-model-row')[0]!.querySelector('button[aria-expanded]'));
    await click(q('endpoint-model-remove', qa('endpoint-model-row')[0]!));
    expect(document.activeElement).toBe(q('endpoint-add-by-id'));
  });
});

describe('errors on every field', () => {
  async function refuse(errors: UserModelFieldError[]): Promise<void> {
    await click(q('endpoint-save'));
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: false, errors });
    await flush();
  }

  it('shows a price error once, beside its field, tied to it with the price hint, and focuses it', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await refuse([{ field: 'models.0.cost.input', message: text('Must be >= 0') }]);
    const input = field('models.0.cost.input')!;
    expect(document.activeElement).toBe(input);
    expect(qa('endpoint-field-error').map((e) => e.textContent?.trim())).toEqual(['Must be >= 0']);
    expect(q('endpoint-form-errors')).toBeNull();
    const described = input.getAttribute('aria-describedby')!.split(' ').map((describer) => document.getElementById(describer)?.textContent?.trim());
    expect(described).toEqual(expect.arrayContaining(['Must be >= 0', "Leave empty if you don't know it. The model then shows as unpriced, which is not the same as free."]));
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('opens Advanced for a sampling error and focuses its field', async () => {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await refuse([{ field: 'models.1.samplingParams.top_p', message: text('Must be <= 1') }]);
    expect(document.activeElement).toBe(field('models.1.samplingParams.top_p'));
    expect(q('endpoint-form-errors')).toBeNull();
  });

  it('ties a Preset or API error to its select, labels the select, and focuses it', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await refuse([{ field: 'api', message: text('"api" must be one of {0}.', 'openai-completions') }]);
    const trigger = field('api')!;
    expect(document.activeElement).toBe(trigger);
    const label = [...document.querySelectorAll('label')].find((element) => element.textContent?.trim() === 'API')!;
    expect(label.htmlFor).toBe(trigger.id);
    expect(trigger.getAttribute('aria-describedby')!.split(' ').map((describer) => document.getElementById(describer)?.textContent?.trim())).toContain('"api" must be one of openai-completions.');
    expect(field('preset')!.id).toBe([...document.querySelectorAll('label')].find((element) => element.textContent?.trim() === 'Preset')!.htmlFor);
  });
});

describe('the Location field', () => {
  it('dims a choice it cannot offer with the disabled token and one background', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state([], { locations: { unavailable: text('Needs the Damocles desktop app') } }));
    const card = q('endpoint-location-thisComputer')!;
    expect(card.className).not.toMatch(/\bbg-\(--d-card\)/);
    expect(card.className).toMatch(/\bbg-\(--d-panel\)/);
    expect(card.innerHTML).not.toContain('opacity-55');
    expect(card.innerHTML).toContain('opacity-(--d-opacity-disabled)');
  });
});

describe('unsaved edits on the endpoint form', () => {
  beforeEach(() => document.documentElement.setAttribute('data-reduced-motion', ''));
  afterEach(() => document.documentElement.removeAttribute('data-reduced-motion'));
  const question = (): HTMLElement | null => q('settings-leave-question');
  const closeButton = (): HTMLElement => document.querySelector<HTMLElement>('button[aria-label="Close (Esc)"]')!;
  const closed = (): number => mounted.at(-1)!.emitted('closed')?.length ?? 0;

  async function edited(): Promise<void> {
    await open('endpoint:lmstudio');
    await setState(state([provider()]));
    await type(field('name'), 'llama.cpp on the desk');
  }

  it('asks before Settings closes once Display name differs from the saved one, and Discard closes it unsaved', async () => {
    await edited();
    await click(closeButton());
    expect(question()!.textContent).toContain('Save your changes to LM Studio?');
    expect(closed()).toBe(0);
    await click(q('settings-leave-discard', question()!));
    expect(closed()).toBe(1);
    expect(posted.some((m) => m.type === 'saveUserModelProvider')).toBe(false);
  });

  it('asks nothing once the edit is typed back to the saved value', async () => {
    await edited();
    await type(field('name'), 'LM Studio');
    await click(closeButton());
    expect(question()).toBeNull();
    expect(closed()).toBe(1);
  });

  it('asks on Back, keeps the form on Keep editing, and asks before another section shows', async () => {
    await edited();
    await click(q('accounts-sub-page-back'));
    await click(q('settings-leave-keep', question()!));
    expect(q('endpoint-form')).not.toBeNull();
    expect(field('name')?.value).toBe('llama.cpp on the desk');
    await click(q('settings-nav-chat'));
    expect(question()).not.toBeNull();
    await click(q('settings-leave-keep', question()!));
    expect(q('endpoint-form')).not.toBeNull();
  });

  it("saves through the form's own save, then closes once core saved it", async () => {
    await edited();
    await click(closeButton());
    await click(q('settings-leave-save', question()!));
    const save = last('saveUserModelProvider');
    expect(save.draft).toMatchObject({ id: 'lmstudio', name: 'llama.cpp on the desk' });
    expect(closed()).toBe(0);
    await respond({ type: 'saveUserModelProviderAck', requestId: save.requestId, ok: true, errors: [], saved: text('Saved. {0} models are in the picker.', 2) });
    expect(closed()).toBe(1);
  });

  it('keeps Settings and the form with core\'s refusal when the save is refused', async () => {
    await edited();
    await click(closeButton());
    await click(q('settings-leave-save', question()!));
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: false, errors: [{ field: 'name', message: text('Enter a display name.') }] });
    expect(question()).toBeNull();
    expect(closed()).toBe(0);
    expect(q('endpoint-form')).not.toBeNull();
    expect(document.body.textContent).toContain('Enter a display name.');
  });

  it('asks in Greek, naming a new server in the nominative', async () => {
    i18n.global.locale.value = 'el';
    try {
      await open('newEndpoint:lmstudio');
      await setState(state());
      await type(field('baseUrl'), 'http://10.0.0.5:1234/v1');
      await click(q('accounts-sub-page-back'));
      expect(question()!.textContent).toContain('Αποθήκευση των αλλαγών σας: νέος διακομιστής;');
      expect(question()!.textContent).toContain('Οι αλλαγές σας (νέος διακομιστής) δεν έχουν αποθηκευτεί.');
    } finally {
      i18n.global.locale.value = 'en';
    }
  });

  it('leaves a new server untouched since its preset filled it in without asking', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await click(q('accounts-sub-page-back'));
    expect(question()).toBeNull();
    expect(q('endpoint-form')).toBeNull();
  });

  it('asks about a new server once it differs from what its preset filled in', async () => {
    await open('newEndpoint:lmstudio');
    await setState(state());
    await type(field('baseUrl'), 'http://10.0.0.5:1234/v1');
    await click(closeButton());
    expect(question()!.textContent).toContain('Save your changes to the new server?');
  });
});

describe('a re-attach of the settings view', () => {
  async function openAttached(generation: Ref<number>, subPage: string): Promise<void> {
    const wrapper = mount(defineComponent({
      setup() {
        provideAttachmentGeneration(generation);
        return () => h(SettingsModal, { host: NO_HOST_SETTINGS, footer: { kind: 'hostSettings' }, backdrop: 'blur', target: { section: 'accounts', subPage } });
      },
    }), { attachTo: document.body, global: { plugins: [i18n] } });
    mounted.push(wrapper);
    await nextTick();
    await flush();
  }

  it('ends every request the old attachment would have answered, and shows none of their late answers', async () => {
    const generation = ref(1);
    await openAttached(generation, 'endpoint:lmstudio');
    await setState(state([provider()]));
    await click(q('endpoint-test'));
    const test = last('probeUserModelEndpoint');
    await click(q('endpoint-save'));
    const save = last('saveUserModelProvider');
    expect(q('endpoint-save')?.getAttribute('aria-disabled')).toBe('true');

    generation.value = 2;
    await nextTick();
    await flush();
    expect(q('endpoint-test')?.textContent).toContain('Test connection');
    expect(q('endpoint-test')?.getAttribute('aria-disabled')).toBeNull();
    expect(q('endpoint-save')?.getAttribute('aria-disabled')).toBeNull();
    expect(q('endpoint-probe-track')).toBeNull();

    await respond({ type: 'userModelProbeResult', requestId: test.requestId, result: { action: 'test', outcome: { kind: 'connected', modelCount: 1, message: text('Connected. The server lists {0} models.', 1) } } });
    expect(q('endpoint-test-result')).toBeNull();
    await respond({ type: 'saveUserModelProviderAck', requestId: save.requestId, ok: true, errors: [] });
    expect(q('endpoint-form')).not.toBeNull();
  });
});
