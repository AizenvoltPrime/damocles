// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import type { WebviewToExtensionMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import { FORM_APIS, type BuiltinProviderModels, type UserModelProvider, type UserModelsChatView, type UserModelsState } from '@shared/user-models';
import SettingsModal from '../SettingsModal.vue';
import { NO_HOST_SETTINGS, type SettingsScopeView } from '../settings-rows';

// The Location field, a remote chat's view of this computer's list, and a host's own list in its host tab.
const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();

let posted: WebviewToExtensionMessage[] = [];
const mounted: VueWrapper[] = [];

const text = (message: string, ...args: LocalizedText['args'] & unknown[]): LocalizedText => (args.length > 0 ? { message, args } : { message });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const q = <T extends HTMLElement = HTMLElement>(testId: string, root: ParentNode = document): T | null => root.querySelector<T>(`[data-testid="${testId}"]`);
const field = (path: string): HTMLInputElement | null => document.querySelector<HTMLInputElement>(`[data-field="${path}"]`);

const HOSTS = [{ id: 'h-gpu', name: 'gpu-box' }, { id: 'h-lap', name: 'laptop-2' }];
const CHAT: UserModelsChatView = {
  hostId: 'h-gpu',
  host: 'gpu-box',
  note: text('This chat runs on {0}.', 'gpu-box'),
  reach: {
    direct: text('This chat runs on {0} and reaches the model directly.', 'gpu-box'),
    directLoopback: text('This chat runs on {0} and reaches the model through this computer.', 'gpu-box'),
    thisComputer: text('This chat runs on {0} and reaches the model through this computer.', 'gpu-box'),
    hosts: [
      { hostId: 'h-gpu', text: text('This chat runs on {0} and reaches the model directly.', 'gpu-box') },
      // gpu-box to this computer to laptop-2
      { hostId: 'h-lap', text: text('This chat runs on {0} and reaches the model through this computer.', 'gpu-box') },
    ],
  },
};

function provider(over: Partial<UserModelProvider> = {}): UserModelProvider {
  return {
    id: 'vllm-gpu',
    name: 'vLLM on gpu-box',
    formName: 'vLLM on gpu-box',
    origin: { kind: 'user', label: text('Yours') },
    status: { kind: 'keySaved', text: text('Key saved') },
    meta: text('{0} model', 1),
    pickable: true,
    managed: true,
    preset: 'vllm',
    location: { kind: 'host', hostId: 'h-gpu' },
    locationChip: { text: text('On {0}', 'gpu-box'), tooltip: text('Runs on {0}. This chat reaches it directly.', 'gpu-box') },
    baseUrl: 'http://127.0.0.1:8000/v1',
    api: 'openai-completions',
    apiKey: 'stored',
    keyless: false,
    headers: [],
    models: [{ id: 'qwen3-235b', value: 'vllm-gpu/qwen3-235b', name: 'qwen3-235b', definition: { id: 'qwen3-235b' }, effortLevels: [] }],
    ...over,
  };
}

function state(providers: UserModelProvider[], over: Partial<UserModelsState> = {}): UserModelsState {
  return {
    providers,
    chatApis: [...FORM_APIS],
    reservedIds: ['anthropic', 'openai', ...providers.map((p) => p.id)],
    builtins: [],
    piProviders: [],
    extensionProviders: [],
    scope: 'thisComputer',
    locations: { hosts: HOSTS },
    ...over,
  };
}

async function setState(next: UserModelsState): Promise<void> {
  useSettingsStore().setUserModels(next);
  await nextTick();
  await flush();
}

// A host tab lists no account row, as the desktop overlay's host tab does.
const HOST_TAB_VIEW: SettingsScopeView = { listed: (meta) => !meta.id.startsWith('account-') };

async function open(options: { subPage?: string; host?: string } = {}): Promise<void> {
  const wrapper = mount(SettingsModal, {
    props: {
      host: NO_HOST_SETTINGS,
      footer: { kind: 'hostSettings' },
      backdrop: 'blur',
      target: { section: 'accounts', ...(options.subPage ? { subPage: options.subPage } : {}) },
      ...(options.host ? { machineHost: { name: options.host }, scopeView: HOST_TAB_VIEW } : {}),
    },
    attachTo: document.body,
    global: { plugins: [i18n] },
  });
  mounted.push(wrapper);
  await nextTick();
  await flush();
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!(element instanceof HTMLElement)) throw new Error('nothing to click');
  element.click();
  await nextTick();
  await flush();
}

// Types a value and leaves the field, which commits it: the Location choices follow a committed address.
async function type(input: HTMLInputElement | null, value: string): Promise<void> {
  if (!input) throw new Error('no input');
  input.value = value;
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new Event('change'));
  await nextTick();
  await flush();
}

function last<T extends WebviewToExtensionMessage['type']>(kind: T): Extract<WebviewToExtensionMessage, { type: T }> {
  const found = posted.filter((m): m is Extract<WebviewToExtensionMessage, { type: T }> => m.type === kind).at(-1);
  if (!found) throw new Error(`nothing posted of type ${kind}`);
  expect(() => structuredClone(found)).not.toThrow();
  return found;
}

// Each Location choice as a screen reader meets it: its name, whether it is chosen, whether it can be chosen, and its description.
function radios(): { name: string; checked: boolean; disabled: boolean; description: string }[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="endpoint-location"] [role="radio"]')].map((radio) => ({
    name: document.getElementById(radio.getAttribute('aria-labelledby')!)!.textContent!.trim(),
    checked: radio.getAttribute('aria-checked') === 'true',
    disabled: radio.hasAttribute('disabled') || radio.hasAttribute('data-disabled'),
    description: document.getElementById(radio.getAttribute('aria-describedby')!)!.textContent!.trim(),
  }));
}
const radio = (name: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('[data-testid="endpoint-location"] [role="radio"]')]
  .find((candidate) => document.getElementById(candidate.getAttribute('aria-labelledby')!)!.textContent!.trim() === name)!;
const reach = (): string | undefined => q('endpoint-location-reach')?.textContent?.trim();

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
  posted = [];
  vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message as WebviewToExtensionMessage));
});

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe("a remote chat's User tab", () => {
  it("notes the chat's host and shows each row's location chip with its tooltip on focus, as the chip's description", async () => {
    await open();
    await setState(state([provider()], { chat: CHAT }));
    expect(q('user-models-chat-note')!.textContent!.trim()).toBe('This chat runs on gpu-box.');
    const chip = q('user-provider-location')!;
    // it does nothing when pressed, so it is no button; a keyboard still reaches its tooltip
    expect(chip.tagName).not.toBe('BUTTON');
    expect(chip.getAttribute('tabindex')).toBe('0');
    expect(chip.textContent!.trim()).toBe('On gpu-box');
    chip.focus();
    await nextTick();
    await flush();
    expect(document.getElementById(chip.getAttribute('aria-describedby')!)!.textContent).toContain('Runs on gpu-box. This chat reaches it directly.');
  });

  it("dims a row the host does not run with core's reason, and opens the provider's Edit from Review", async () => {
    await open();
    const lmstudio = provider({
      id: 'lmstudio',
      name: 'LM Studio',
      location: { kind: 'thisComputer' },
      locationChip: { text: text('Through this computer'), tooltip: text('Only this computer reaches this address. Chats on hosts reach it through this computer.') },
      reason: { reason: 'definition-conflict', detail: { field: 'baseUrl' }, text: text('Your other device defines {0} differently ({1})', 'lmstudio', 'baseUrl') },
    });
    await setState(state([lmstudio, provider({ reason: { reason: 'defined-on-host', detail: {}, text: text("{0}'s own list defines {1}", 'gpu-box', 'vllm') } })], { chat: CHAT }));
    const row = q('user-provider-row-lmstudio')!;
    expect(row.hasAttribute('data-unavailable')).toBe(true);
    expect(q('user-provider-reason', row)!.textContent).toContain('Your other device defines lmstudio differently (baseUrl)');
    // Connect and Update are the desktop overlay's; the defined-on-host line offers nothing
    expect(q('user-provider-update')).toBeNull();
    expect(q('user-provider-reason', q('user-provider-row-vllm-gpu')!)!.querySelector('button')).toBeNull();

    const review = q('user-provider-review', row)!;
    expect(review.getAttribute('aria-label')).toBe('Review: LM Studio');
    await click(review);
    expect(document.querySelector('h3')?.textContent).toContain('Edit LM Studio');
  });

  it("offers a loopback address's machines, says how the chat reaches each, and switches to Reach through for any other address", async () => {
    await open({ subPage: 'endpoint:vllm-gpu' });
    await setState(state([provider()], { chat: CHAT }));
    expect(radios()).toEqual([
      { name: 'Direct', checked: false, disabled: false, description: 'Any machine reaches this address.' },
      { name: 'This computer', checked: false, disabled: false, description: 'Only this computer reaches this address. Chats on hosts reach it through this computer.' },
      { name: 'gpu-box', checked: true, disabled: false, description: 'Only gpu-box reaches this address. Other chats reach it through gpu-box.' },
      { name: 'laptop-2', checked: false, disabled: false, description: 'Only laptop-2 reaches this address. Other chats reach it through laptop-2.' },
    ]);
    expect(reach()).toBe('This chat runs on gpu-box and reaches the model directly.');

    await click(radio('This computer'));
    expect(radios().find((choice) => choice.checked)?.name).toBe('This computer');
    expect(reach()).toBe('This chat runs on gpu-box and reaches the model through this computer.');

    // another host: core's line for that choice, whatever it names
    await click(radio('laptop-2'));
    expect(reach()).toBe('This chat runs on gpu-box and reaches the model through this computer.');
    await setState(state([provider()], { chat: { ...CHAT, reach: { ...CHAT.reach, hosts: [CHAT.reach.hosts[0]!, { hostId: 'h-lap', text: text('This chat runs on {0} and reaches the model through {1}.', 'gpu-box', 'laptop-2') }] } } }));
    expect(reach()).toBe('This chat runs on gpu-box and reaches the model through laptop-2.');
    await click(radio('gpu-box'));
    expect(reach()).toBe('This chat runs on gpu-box and reaches the model directly.');
    await click(radio('This computer'));

    // any other address: every machine reaches it, or only one does; the machine chosen stays chosen
    await type(field('baseUrl'), 'http://10.0.4.12:8000/v1');
    expect(radios().map(({ name, checked }) => [name, checked])).toEqual([['Direct', false], ['Reach through', true]]);
    expect(q('endpoint-location-through-machine')).not.toBeNull();
    expect(reach()).toBe('This chat runs on gpu-box and reaches the model through this computer.');

    await click(radio('Direct'));
    expect(reach()).toBe('This chat runs on gpu-box and reaches the model directly.');
    await click(radio('Reach through'));
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ id: 'vllm-gpu', baseUrl: 'http://10.0.4.12:8000/v1', location: { kind: 'thisComputer' } });
  });

  it('starts a new loopback endpoint on This computer, and an address any machine reaches on Direct', async () => {
    await open({ subPage: 'newEndpoint:lmstudio' });
    await setState(state([]));
    expect(radios().find((choice) => choice.checked)?.name).toBe('This computer');
    // no remote chat: no reach line
    expect(reach()).toBeUndefined();
    await type(field('baseUrl'), 'https://llm.example.com/v1');
    expect(radios().find((choice) => choice.checked)?.name).toBe('Direct');
  });
});

describe('the Location field and stored secrets', () => {
  // Core binds a stored key to the machine that reaches the address too, and drops it on a save that changes the Location.
  it('shows the stored key as kept only while the Location is the one it was saved with', async () => {
    await open({ subPage: 'endpoint:vllm-gpu' });
    await setState(state([provider({ headers: [{ name: 'X-Secret', secret: true, stored: true }] })]));
    expect(q('endpoint-key-state')?.textContent).toContain('Key saved');
    await click(radio('laptop-2'));
    expect(q('endpoint-key-state')?.dataset['state']).toBe('moved');
    expect(q<HTMLInputElement>('endpoint-header-value', q('endpoint-header-row')!)!.placeholder).toBe('');
    expect(q('endpoint-header-secret-moved', q('endpoint-header-row')!)).not.toBeNull();
    await click(radio('gpu-box'));
    expect(q('endpoint-key-state')?.textContent).toContain('Key saved');
  });
});

describe('the Location field in VS Code', () => {
  const vscode = { unavailable: text('Needs the Damocles desktop app') };

  it('offers only Direct, every other choice disabled with the reason core gives', async () => {
    await open({ subPage: 'newEndpoint:lmstudio' });
    await setState(state([], { locations: vscode }));
    expect(radios()).toEqual([
      { name: 'Direct', checked: true, disabled: false, description: 'Any machine reaches this address.' },
      { name: 'This computer', checked: false, disabled: true, description: 'Needs the Damocles desktop app' },
    ]);
    await click(radio('This computer'));
    expect(radios().find((choice) => choice.checked)?.name).toBe('Direct');

    await type(field('baseUrl'), 'https://llm.example.com/v1');
    expect(radios()).toEqual([
      { name: 'Direct', checked: true, disabled: false, description: 'Any machine reaches this address.' },
      { name: 'Reach through', checked: false, disabled: true, description: 'Needs the Damocles desktop app' },
    ]);
    expect(q('endpoint-location-through-machine')).toBeNull();
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft.location).toEqual({ kind: 'direct' });
  });
});

describe("a host's own list in its host tab", () => {
  // a host's own list runs only on that host, so its rows carry no location chip
  const { locationChip: _chip, ...vllm } = provider({ id: 'vllm', name: 'vLLM', origin: { kind: 'host', label: text("From {0}'s list", 'gpu-box.lan') }, location: { kind: 'direct' }, apiKey: 'none', keyless: true });

  it('shows the providers skeleton while the host list comes over the wire, under the host heading', async () => {
    await open({ host: 'gpu-box' });
    expect(q('host-list-heading')!.textContent!.trim()).toBe("gpu-box's own list");
    expect(q('user-models-loading')!.textContent).toContain('Loading providers…');
    expect(q('account-anthropic')).toBeNull();
  });

  it("shows the empty block with the host's lede and Add a model when the host defines nothing", async () => {
    await open({ host: 'gpu-box' });
    await setState(state([], { scope: 'host' }));
    const empty = q('user-models-empty')!;
    expect(empty.textContent).toContain('No models yet');
    expect(empty.textContent).toContain('Models defined on gpu-box itself. They apply only to chats on gpu-box.');
    expect(empty.textContent).not.toContain('Sign in to Anthropic');
    expect([...empty.querySelectorAll('button')].map((button) => button.textContent!.trim())).toEqual(['Add a model']);
    expect(q('user-models-providers')).toBeNull();
  });

  const anthropic = (over: Partial<BuiltinProviderModels> = {}): BuiltinProviderModels => ({
    account: 'anthropic',
    provider: 'anthropic',
    providerName: 'Anthropic',
    supports: { extras: true, overrides: true, route: true },
    extras: [],
    listed: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', contextWindow: 200_000, reasoning: true, input: ['text', 'image'], effortLevels: [] }],
    overrides: [],
    credential: text('Anthropic sign-in'),
    ...over,
  });
  const sonnet5 = { id: 'claude-sonnet-5', value: 'anthropic/claude-sonnet-5', name: 'Sonnet 5', definition: { id: 'claude-sonnet-5', name: 'Sonnet 5' }, effortLevels: [] };

  it("lists a built-in provider the host's list adds models to, with no sign-in, and opens its page on Manage", async () => {
    await open({ host: 'gpu-box' });
    await setState(state([], { scope: 'host', builtins: [anthropic({ extras: [sonnet5] }), anthropic({ account: 'openai', provider: 'openai', providerName: 'OpenAI' })] }));
    expect(q('user-models-empty')).toBeNull();
    expect(document.body.textContent).toContain('Models defined on gpu-box itself. They apply only to chats on gpu-box.');
    const list = q('user-models-providers')!;
    expect(list.getAttribute('aria-label')).toBe("gpu-box's own list");
    const shown = q('host-builtin-row-anthropic', list)!;
    expect(q('host-builtin-row-openai')).toBeNull();
    expect(shown.textContent).toContain('Anthropic');
    expect(q('host-builtin-meta', shown)!.textContent!.trim()).toBe('1 extra model');
    // sign-ins and keys stay on the User tab
    expect(shown.querySelector('.sm-account-status')).toBeNull();
    const manage = q('host-builtin-manage', shown)!;
    expect(manage.getAttribute('aria-label')).toBe('Manage: Anthropic');

    await click(manage);
    expect(document.querySelector('h3')?.textContent?.trim()).toBe('Anthropic');
    expect(document.body.textContent).toContain('Sonnet 5');
    expect(q('builtin-auth-anthropic')).toBeNull();
    expect(q('builtin-provider-status')).toBeNull();
    await click(q('accounts-sub-page-back'));
    expect(document.activeElement).toBe(q('host-builtin-manage'));
  });

  it("counts a built-in provider's changed models and shows its route", async () => {
    await open({ host: 'gpu-box' });
    await setState(state([], {
      scope: 'host',
      builtins: [anthropic({
        overrides: [{ modelId: 'claude-sonnet-4-5', override: { contextWindow: 64_000 } }],
        route: { baseUrl: 'https://gw.example.com/v1', hostPort: 'gw.example.com', handWritten: true },
      })],
    }));
    expect(q('user-models-empty')).toBeNull();
    const shown = q('host-builtin-row-anthropic')!;
    expect(q('host-builtin-meta', shown)!.textContent!.trim()).toBe('1 changed');
    expect(shown.textContent).toContain('Routed through gw.example.com');
  });

  it("says a built-in provider's counts in Greek", async () => {
    i18n.global.locale.value = 'el';
    await open({ host: 'gpu-box' });
    await setState(state([], { scope: 'host', builtins: [anthropic({ extras: [sonnet5, { ...sonnet5, id: 'claude-sonnet-5-1' }], overrides: [{ modelId: 'claude-sonnet-4-5', override: { maxTokens: 8000 } }] })] }));
    expect(q('host-builtin-meta')!.textContent!.trim()).toBe('2 επιπλέον μοντέλα · 1 αλλαγμένο');
    expect(q('host-builtin-manage')!.getAttribute('aria-label')).toBe('Διαχείριση: Anthropic');
  });

  it('says it is empty when no built-in provider of the host has an extra or changed model or a route', async () => {
    await open({ host: 'gpu-box' });
    await setState(state([], { scope: 'host', builtins: [anthropic()] }));
    expect(q('user-models-empty')!.textContent).toContain('No models yet');
    expect(q('host-builtin-row-anthropic')).toBeNull();
  });

  it("staggers the rows of the host's own list as the section's other rows rise", async () => {
    await open({ host: 'gpu-box' });
    await setState(state([provider(), provider({ id: 'vllm-2', name: 'vLLM 2', formName: 'vLLM 2' })], { scope: 'host' }));
    const delays = ['vllm-gpu', 'vllm-2'].map((id) => q(`user-provider-row-${id}`)!.style.getPropertyValue('--sm-row-delay'));
    const [first, second] = delays.map((delay) => Number.parseInt(delay, 10));
    expect(delays[0]).toMatch(/^\d+ms$/);
    expect(second! - first!).toBe(25);
  });

  it("names the host as this computer does, and edits a row in the host's own list, whose key stays on this computer", async () => {
    await open({ host: 'gpu-box' });
    await setState(state([vllm], { scope: 'host' }));
    expect(q('user-models-providers')!.getAttribute('aria-label')).toBe("gpu-box's own list");
    expect(q('user-provider-origin')!.textContent!.trim()).toBe("From gpu-box's list");
    expect(q('user-models-more')).toBeNull();

    const edit = q('user-provider-edit')!;
    expect(edit.getAttribute('aria-label')).toBe('Edit: vLLM');
    await click(edit);
    expect(document.querySelector('h3')?.textContent?.trim()).toBe('Edit vLLM');
    expect(q('endpoint-host-note')!.textContent!.trim()).toBe("Saved in gpu-box's own list. The API key is stored on this computer, never on gpu-box.");
    // a host list's models run only on that host
    expect(q('endpoint-location')).toBeNull();

    await type(document.querySelector<HTMLInputElement>('[data-testid="endpoint-api-key"]'), 'sk-host');
    await click(q('endpoint-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ id: 'vllm', isNew: false, apiKey: 'sk-host', location: { kind: 'direct' } });
  });

  it('says it in Greek', async () => {
    i18n.global.locale.value = 'el';
    await open({ host: 'gpu-box' });
    await setState(state([vllm], { scope: 'host' }));
    expect(q('host-list-heading')!.textContent!.trim()).toBe('Η λίστα του gpu-box');
    expect(q('user-provider-origin')!.textContent!.trim()).toBe('Από τη λίστα του gpu-box');
  });
});
