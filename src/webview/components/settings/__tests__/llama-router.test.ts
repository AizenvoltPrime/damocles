// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import {
  FORM_APIS,
  type HuggingFaceRepoView,
  type LlamaDownloadView,
  type LlamaRouterModelView,
  type LlamaRouterState,
  type UserModelProvider,
  type UserModelsState,
} from '@shared/user-models';
import SettingsModal from '../SettingsModal.vue';
import { provideAttachmentGeneration } from '../attachment-generation';
import { NO_HOST_SETTINGS } from '../settings-rows';

// A llama.cpp router in Settings: its page, Hugging Face, its card, adding one, its key and its row, on the components.

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();

let posted: WebviewToExtensionMessage[] = [];
const mounted: VueWrapper[] = [];

const text = (message: string, ...args: LocalizedText['args'] & unknown[]): LocalizedText => (args.length > 0 ? { message, args } : { message });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const q = <T extends HTMLElement = HTMLElement>(testId: string, root: ParentNode = document): T | null => root.querySelector<T>(`[data-testid="${testId}"]`);

function accessibleName(element: Element): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) return labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim() ?? '').join(' ');
  const label = element.getAttribute('aria-label');
  if (label) return label;
  return element.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

const ROLES = { button: 'button:not([role]), [role="button"]', dialog: '[role="dialog"]', heading: 'h1, h2, h3, h4' } as const;

function byRole<T extends HTMLElement = HTMLElement>(role: keyof typeof ROLES, name: string): T | null {
  return [...document.querySelectorAll<T>(ROLES[role])].find((element) => accessibleName(element) === name) ?? null;
}

function byLabel<T extends HTMLElement = HTMLInputElement>(name: string): T | null {
  const labelled = [...document.querySelectorAll<T>('input, button, [role]')].find((element) => element.getAttribute('aria-label') === name);
  if (labelled) return labelled;
  const label = [...document.querySelectorAll<HTMLLabelElement>('label')].find((element) => element.textContent?.trim() === name);
  return label?.htmlFor ? (document.getElementById(label.htmlFor) as T | null) : null;
}

const ROUTER: UserModelProvider = {
  id: 'home',
  name: 'Home llama.cpp',
  formName: 'Home llama.cpp',
  origin: { kind: 'user', label: text('Yours') },
  status: { kind: 'router', text: text('{0} loaded', 1), tone: 'ok' },
  meta: text('Router · {0}', '192.168.1.20:8080'),
  pickable: true,
  managed: true,
  preset: 'llamacpp',
  location: { kind: 'direct' },
  baseUrl: 'http://192.168.1.20:8080/v1',
  api: 'openai-completions',
  apiKey: 'none',
  keyless: true,
  headers: [],
  models: [],
  router: { kind: 'llama.cpp', serverUrl: 'http://192.168.1.20:8080' },
};

function users(providers: UserModelProvider[] = [ROUTER]): UserModelsState {
  return { providers, chatApis: [...FORM_APIS], reservedIds: ['anthropic', 'openai', ...providers.map((p) => p.id)], builtins: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] } };
}

const STATE_TEXT: Record<LlamaRouterModelView['state'], string> = { unloaded: 'Not loaded', loading: 'Loading…', loaded: 'Loaded', sleeping: 'Sleeping', failed: 'Failed: out of memory' };

function model(id: string, name: string, state: LlamaRouterModelView['state'], over: Partial<LlamaRouterModelView> = {}): LlamaRouterModelView {
  return { id, value: `home/${id}`, name, meta: text('{0} · 4.9 GB · 32K context', id), state, stateText: text(STATE_TEXT[state]), ...over };
}

const UNLOAD_FIRST = { title: text('Unload other models first?'), body: text('{0} is loaded. Loading {1} beside it may run out of memory.', 'Qwen3 30B A3B', 'Llama 3.1 8B Instruct') };
const QWEN = model('qwen3-30b', 'Qwen3 30B A3B', 'loaded');
const LLAMA = model('llama-3.1-8b', 'Llama 3.1 8B Instruct', 'unloaded', { unloadFirst: UNLOAD_FIRST });
const MISTRAL = model('mistral-small', 'Mistral Small 3.2 24B', 'failed', { unloadFirst: { ...UNLOAD_FIRST, body: text('Qwen3 30B A3B is loaded.') } });
const GPT = model('gpt-oss-20b', 'GPT OSS 20B', 'unloaded');

function router(over: Partial<LlamaRouterState> = {}): LlamaRouterState {
  return {
    providerId: 'home',
    status: 'ready',
    summary: { text: text('{0} loaded', 1), tone: 'ok' },
    modelsMeta: text('{0} loaded of {1}', 1, 4),
    models: [QWEN, LLAMA, MISTRAL, GPT],
    downloads: [],
    downloadNote: text('Files download to {0} with that computer\'s Hugging Face token.', '192.168.1.20'),
    ...over,
  };
}

const QWEN_REPO: HuggingFaceRepoView = {
  repo: 'Qwen/Qwen3-4B-GGUF',
  meta: text('2.5 GB · 182K downloads'),
  files: [{ name: 'Q4_K_M', label: text('Q4_K_M · 2.5 GB'), meta: text('2.5 GB · 182K downloads') }, { name: 'Q8_0', label: text('Q8_0 · 4.3 GB'), meta: text('4.3 GB · 182K downloads') }],
};
const GEMMA_REPO: HuggingFaceRepoView = {
  repo: 'google/gemma-3-4b-it-qat-q4_0-gguf',
  meta: text('3.2 GB · 96K downloads'),
  files: [{ name: 'Q4_0', label: text('Q4_0 · 3.2 GB'), meta: text('3.2 GB · 96K downloads') }],
  gated: { title: text('{0} is gated', 'google/gemma-3-4b-it-qat-q4_0-gguf'), body: text('Hugging Face lets only accounts that accepted its terms download it.') },
};

async function settle(): Promise<void> {
  await nextTick();
  await flush();
  await nextTick();
}

async function publish(next: LlamaRouterState): Promise<void> {
  useSettingsStore().setLlamaRouterState(next);
  await settle();
}

async function open(subPage: string, providers: UserModelProvider[] = [ROUTER]): Promise<void> {
  useSettingsStore().setUserModels(users(providers));
  const wrapper = mount(SettingsModal, {
    props: { host: NO_HOST_SETTINGS, footer: { kind: 'hostSettings' }, backdrop: 'blur', target: { section: 'accounts', subPage } },
    attachTo: document.body,
    global: { plugins: [i18n] },
  });
  mounted.push(wrapper);
  await settle();
}

async function respond(message: ExtensionToWebviewMessage): Promise<void> {
  window.dispatchEvent(new MessageEvent('message', { data: message }));
  await settle();
}

async function click(element: HTMLElement | null): Promise<void> {
  if (!element) throw new Error('nothing to click');
  element.click();
  await settle();
}

async function type(input: HTMLInputElement | null, value: string): Promise<void> {
  if (!input) throw new Error('no input');
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await nextTick();
}

const routerRequests = (): Extract<WebviewToExtensionMessage, { type: 'llamaRouterRequest' }>[] =>
  posted.filter((m): m is Extract<WebviewToExtensionMessage, { type: 'llamaRouterRequest' }> => m.type === 'llamaRouterRequest');
const actions = () => routerRequests().map((request) => request.action);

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

describe('the router page', () => {
  it('watches while open, shows the loading state until core answers, and unwatches on leaving', async () => {
    await open('llama:home');
    expect(byRole('heading', 'Home llama.cpp')).not.toBeNull();
    expect(actions()).toEqual([{ kind: 'watch' }]);
    expect(routerRequests()[0]!.providerId).toBe('home');
    expect(q('llama-models-loading')?.getAttribute('aria-label')).toBe('Loading the router\'s models');
    expect(q('llama-router-status')).toBeNull();

    await publish(router());
    expect(q('llama-models-loading')).toBeNull();
    expect(q('llama-router-status')?.textContent?.trim()).toBe('1 loaded');
    expect(q('llama-router-meta')?.textContent?.trim()).toBe('Router · 192.168.1.20:8080');
    expect(q('llama-models-meta')?.textContent?.trim()).toBe('1 loaded of 4');
    expect(q('llama-models')?.textContent).toContain('Only loaded and sleeping models can be picked in chats.');
    expect(q('llama-hf')?.textContent).toContain('Files download to 192.168.1.20 with that computer\'s Hugging Face token.');

    await click(q('accounts-sub-page-back'));
    expect(actions().at(-1)).toEqual({ kind: 'unwatch' });
  });

  it('asks before a load core marks unloadFirst, and loads beside the others', async () => {
    await open('llama:home');
    await publish(router());
    await click(byRole('button', 'Load: Llama 3.1 8B Instruct'));
    const dialog = byRole('dialog', 'Unload other models first?');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Qwen3 30B A3B is loaded. Loading Llama 3.1 8B Instruct beside it may run out of memory.');
    expect(actions().filter((action) => action.kind === 'load')).toEqual([]);

    await click(byRole('button', 'Load beside them'));
    expect(byRole('dialog', 'Unload other models first?')).toBeNull();
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'load', modelId: 'llama-3.1-8b' });
    expect(byRole('button', 'Load: Llama 3.1 8B Instruct')?.getAttribute('aria-disabled')).toBe('true');

    await publish(router({ models: [QWEN, model('llama-3.1-8b', 'Llama 3.1 8B Instruct', 'loaded'), MISTRAL, GPT] }));
    expect(byRole('button', 'Unload: Llama 3.1 8B Instruct')).not.toBeNull();
    expect(byRole('button', 'Unload: Llama 3.1 8B Instruct')?.getAttribute('aria-disabled')).toBeNull();
  });

  it('unloads the others first on "Unload and load", and sends nothing on Cancel', async () => {
    await open('llama:home');
    await publish(router());
    await click(byRole('button', 'Load: Llama 3.1 8B Instruct'));
    await click(byRole('button', 'Cancel'));
    expect(byRole('dialog', 'Unload other models first?')).toBeNull();
    expect(actions().filter((action) => action.kind === 'load')).toEqual([]);

    await click(byRole('button', 'Load: Llama 3.1 8B Instruct'));
    await click(byRole('button', 'Unload and load'));
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'load', modelId: 'llama-3.1-8b', unloadOthers: true });
  });

  it('loads at once when core asks nothing first', async () => {
    await open('llama:home');
    await publish(router());
    await click(byRole('button', 'Load: GPT OSS 20B'));
    expect(q('llama-unload-first-dialog')).toBeNull();
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'load', modelId: 'gpt-oss-20b' });
  });

  it('shows a load in progress with its bar, and Cancel unloads it', async () => {
    await open('llama:home');
    await publish(router({ models: [QWEN, model('gpt-oss-20b', 'GPT OSS 20B', 'loading', { stateText: text('Loading… {0}%', 38), progress: 38 })] }));
    const row = document.querySelector<HTMLElement>('[data-testid="llama-model-row"][data-model="gpt-oss-20b"]')!;
    expect(row.querySelector('[data-testid="llama-model-state"]')?.textContent?.trim()).toBe('Loading… 38%');
    const bar = row.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(bar.getAttribute('aria-label')).toBe('Loading GPT OSS 20B');
    expect(bar.getAttribute('aria-valuenow')).toBe('38');
    expect((bar.firstElementChild as HTMLElement).style.transform).toBe('scaleX(0.38)');

    await click(byRole('button', 'Cancel: GPT OSS 20B'));
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'unload', modelId: 'gpt-oss-20b' });

    await publish(router({ models: [QWEN, model('gpt-oss-20b', 'GPT OSS 20B', 'loading', { stateText: text('Loading…') })] }));
    const sweeping = document.querySelector<HTMLElement>('[data-model="gpt-oss-20b"] [role="progressbar"]')!;
    expect(sweeping.classList).toContain('d-sweep-bar');
    expect(sweeping.hasAttribute('aria-valuenow')).toBe(false);
  });

  it('announces a model\'s state changes once each, and its load progress only through the bar', async () => {
    await open('llama:home');
    await publish(router());
    const row = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="llama-model-row"][data-model="gpt-oss-20b"]')!;
    const live = row().querySelector<HTMLElement>('[data-testid="llama-model-announce"]')!;
    expect(live.getAttribute('role')).toBe('status');
    expect(live.textContent?.trim()).toBe('');
    expect(row().querySelector('[data-testid="llama-model-state"]')?.getAttribute('role')).toBeNull();

    await publish(router({ models: [QWEN, LLAMA, MISTRAL, model('gpt-oss-20b', 'GPT OSS 20B', 'loading', { stateText: text('Loading… {0}%', 10), progress: 10 })] }));
    expect(row().querySelector('[data-testid="llama-model-announce"]')).toBe(live);
    expect(live.textContent?.trim()).toBe('Loading GPT OSS 20B');
    await publish(router({ models: [QWEN, LLAMA, MISTRAL, model('gpt-oss-20b', 'GPT OSS 20B', 'loading', { stateText: text('Loading… {0}%', 60), progress: 60 })] }));
    expect(live.textContent?.trim()).toBe('Loading GPT OSS 20B');
    await publish(router({ models: [QWEN, LLAMA, MISTRAL, model('gpt-oss-20b', 'GPT OSS 20B', 'loaded')] }));
    expect(row().querySelector('[data-testid="llama-model-announce"]')).toBe(live);
    expect(live.textContent?.trim()).toBe('GPT OSS 20B: Loaded');
  });

  it('keeps a model busy through publishes about other models, until its own state or core\'s answer arrives', async () => {
    await open('llama:home');
    const loadingQwen = (progress: number) => model('qwen3-30b', 'Qwen3 30B A3B', 'loading', { stateText: text('Loading… {0}%', progress), progress });
    await publish(router({ models: [loadingQwen(10), LLAMA, MISTRAL, GPT] }));
    await click(byRole('button', 'Load: GPT OSS 20B'));
    const busy = (): string | null | undefined => byRole('button', 'Load: GPT OSS 20B')?.getAttribute('aria-disabled');
    expect(busy()).toBe('true');
    await publish(router({ models: [loadingQwen(20), LLAMA, MISTRAL, GPT] }));
    expect(busy()).toBe('true');
    // core answers a request with its state even when nothing changed
    await publish(router({ models: [loadingQwen(20), LLAMA, MISTRAL, GPT] }));
    expect(busy()).toBeNull();

    await click(byRole('button', 'Load: GPT OSS 20B'));
    await publish(router({ models: [loadingQwen(30), LLAMA, MISTRAL, model('gpt-oss-20b', 'GPT OSS 20B', 'loading', { stateText: text('Loading…') })] }));
    expect(byRole('button', 'Cancel: GPT OSS 20B')?.getAttribute('aria-disabled')).toBeNull();
  });

  it('retries an out-of-memory failure through the same unload-first question', async () => {
    await open('llama:home');
    await publish(router());
    const row = document.querySelector<HTMLElement>('[data-testid="llama-model-row"][data-model="mistral-small"]')!;
    expect(row.querySelector('[data-testid="llama-model-state"]')?.textContent?.trim()).toBe('Failed: out of memory');
    await click(byRole('button', 'Retry: Mistral Small 3.2 24B'));
    expect(byRole('dialog', 'Unload other models first?')).not.toBeNull();
    await click(byRole('button', 'Unload and load'));
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'load', modelId: 'mistral-small', unloadOthers: true });
  });

  it('shows an action core refused under the models heading', async () => {
    await open('llama:home');
    await publish(router({ actionError: text('Couldn\'t unload {0}: {1}.', 'Qwen3 30B A3B', 'busy') }));
    expect(q('llama-router-action-error')?.textContent?.trim()).toBe('Couldn\'t unload Qwen3 30B A3B: busy.');
    expect(q('llama-router-action-error')?.getAttribute('role')).toBe('alert');
  });

  it('shows the empty router with a way to search, and the unreachable one with Try again', async () => {
    await open('llama:home');
    await publish(router({ models: [], summary: { text: text('No model loaded'), tone: 'off' } }));
    expect(q('llama-models-empty')?.textContent).toContain('No models on this router yet. Search Hugging Face to download one.');
    await click(q('llama-models-empty-search'));
    expect(document.activeElement).toBe(byLabel('Search Hugging Face'));

    await publish(router({ status: 'unreachable', models: [], summary: { text: text('Not reachable'), tone: 'warn' }, error: text('Can\'t reach the router at {0}: {1}.', 'http://192.168.1.20:8080', 'connection refused') }));
    const banner = q('llama-router-unreachable')!;
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('Can\'t reach the router at http://192.168.1.20:8080: connection refused.');
    expect(q('llama-models')).toBeNull();
    expect(q('llama-hf')).toBeNull();
    expect(q('llama-router-status')?.textContent?.trim()).toBe('Not reachable');

    await click(byRole('button', 'Try again'));
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'refresh' });
    expect(byRole('button', 'Try again')?.getAttribute('aria-disabled')).toBe('true');
    await publish(router());
    expect(q('llama-router-unreachable')).toBeNull();
    expect(byRole('button', 'Load: GPT OSS 20B')).not.toBeNull();
  });
});

describe('Hugging Face on the router page', () => {
  it('searches, downloads a repository, and shows core\'s Downloaded', async () => {
    await open('llama:home');
    await publish(router());
    await type(byLabel('Search Hugging Face'), '4b');
    byLabel('Search Hugging Face')!.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'search', query: '4b' });

    await publish(router({ search: { query: '4b', status: 'searching' } }));
    expect(q('llama-hf-searching')?.getAttribute('aria-label')).toBe('Searching Hugging Face');

    await publish(router({ search: { query: '4b', status: 'done', results: [QWEN_REPO, GEMMA_REPO] } }));
    expect(byLabel('File for Qwen/Qwen3-4B-GGUF')).not.toBeNull();
    expect(q('llama-hf-gated', document.querySelector('[data-repo="google/gemma-3-4b-it-qat-q4_0-gguf"]')!)?.textContent?.trim()).toBe('Gated');
    await click(byRole('button', 'Download: Qwen/Qwen3-4B-GGUF'));
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'download', repo: 'Qwen/Qwen3-4B-GGUF', file: 'Q4_K_M' });

    const downloading: LlamaDownloadView = { repo: 'Qwen/Qwen3-4B-GGUF', file: 'Q4_K_M', state: 'downloading', progress: 40, text: text('1.0 GB of 2.5 GB · 18 MB/s') };
    await publish(router({ search: { query: '4b', status: 'done', results: [QWEN_REPO, GEMMA_REPO] }, downloads: [downloading] }));
    expect(byRole('button', 'Download: Qwen/Qwen3-4B-GGUF')).toBeNull();
    expect(q('llama-hf-download-text')?.textContent).toBe('1.0 GB of 2.5 GB · 18 MB/s');
    expect(document.querySelector('[aria-label="Downloading Qwen/Qwen3-4B-GGUF"]')?.getAttribute('aria-valuenow')).toBe('40');

    await publish(router({
      search: { query: '4b', status: 'done', results: [QWEN_REPO, GEMMA_REPO] },
      downloads: [{ ...downloading, state: 'done', progress: 100, text: text('Downloaded') }],
      models: [QWEN, model('Qwen/Qwen3-4B-GGUF:Q4_K_M', 'Qwen3 4B', 'unloaded')],
    }));
    expect(q('llama-hf-downloaded')?.textContent?.trim()).toBe('Downloaded');
    expect(byRole('button', 'Load: Qwen3 4B')).not.toBeNull();
  });

  it('warns before a gated download; Open access page and Download anyway go to core, and a failed download retries and cancels', async () => {
    await open('llama:home');
    const done = { query: '4b', status: 'done' as const, results: [QWEN_REPO, GEMMA_REPO] };
    await publish(router({ search: done }));

    await click(byRole('button', 'Download: google/gemma-3-4b-it-qat-q4_0-gguf'));
    const dialog = byRole('dialog', 'google/gemma-3-4b-it-qat-q4_0-gguf is gated');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Hugging Face lets only accounts that accepted its terms download it.');
    expect(actions().filter((action) => action.kind === 'download')).toEqual([]);

    await click(byRole('button', 'Cancel'));
    expect(byRole('dialog', 'google/gemma-3-4b-it-qat-q4_0-gguf is gated')).toBeNull();
    expect(actions().filter((action) => action.kind === 'download')).toEqual([]);

    await click(byRole('button', 'Download: google/gemma-3-4b-it-qat-q4_0-gguf'));
    await click(byRole('button', 'Open access page'));
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'openAccessPage', repo: 'google/gemma-3-4b-it-qat-q4_0-gguf' });
    expect(byRole('dialog', 'google/gemma-3-4b-it-qat-q4_0-gguf is gated')).not.toBeNull();
    await click(byRole('button', 'Download anyway'));
    expect(byRole('dialog', 'google/gemma-3-4b-it-qat-q4_0-gguf is gated')).toBeNull();
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'download', repo: 'google/gemma-3-4b-it-qat-q4_0-gguf', file: 'Q4_0' });

    const failed: LlamaDownloadView = { repo: GEMMA_REPO.repo, file: 'Q4_0', state: 'failed', text: text('Download failed: {0}', '403 Forbidden') };
    await publish(router({ search: done, downloads: [failed] }));
    const line = q('llama-hf-download')!;
    expect(line.dataset['state']).toBe('failed');
    expect(line.classList).toContain('d-shake');
    // a failed download works on nothing, so its bar neither sweeps nor reads as progress
    expect(line.querySelector('.d-sweep-bar')).toBeNull();
    expect(line.querySelector('[role="progressbar"]')).toBeNull();
    expect(q('llama-hf-download-text')?.textContent).toBe('Download failed: 403 Forbidden');
    expect(q('llama-hf-download-text')?.getAttribute('role')).toBe('alert');

    await click(byRole('button', 'Retry download: google/gemma-3-4b-it-qat-q4_0-gguf'));
    expect(byRole('dialog', 'google/gemma-3-4b-it-qat-q4_0-gguf is gated')).toBeNull();
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'download', repo: 'google/gemma-3-4b-it-qat-q4_0-gguf', file: 'Q4_0' });

    await publish(router({ search: done, downloads: [{ ...failed, state: 'downloading', progress: 10, text: text('0.3 GB of 3.2 GB · 20 MB/s') }] }));
    expect(q('llama-hf-download')!.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('10');
    await click(byRole('button', 'Cancel download: google/gemma-3-4b-it-qat-q4_0-gguf'));
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'cancelDownload', repo: 'google/gemma-3-4b-it-qat-q4_0-gguf' });
    await publish(router({ search: done }));
    expect(byRole('button', 'Download: google/gemma-3-4b-it-qat-q4_0-gguf')).not.toBeNull();
  });

  it('shows core\'s no-results line and a failed search', async () => {
    await open('llama:home');
    await publish(router({ search: { query: 'zzz', status: 'done', results: [], empty: text('No repository matches "{0}".', 'zzz') } }));
    expect(q('llama-hf-empty')?.textContent).toContain('No repository matches "zzz".');
    await publish(router({ search: { query: 'zzz', status: 'failed', message: text('Hugging Face rate limit reached') } }));
    expect(q('llama-hf-failed')?.textContent?.trim()).toBe('Hugging Face rate limit reached');
  });
});

describe('the router card', () => {
  it('tests the connection at the router\'s chat URL and shows core\'s line', async () => {
    await open('llama:home');
    await publish(router());
    await click(byRole('button', 'Test connection'));
    const probe = last('probeUserModelEndpoint');
    expect(probe.action).toBe('test');
    expect(probe.target).toEqual({ providerId: 'home', preset: 'llamacpp', baseUrl: 'http://192.168.1.20:8080/v1', api: 'openai-completions', headers: [] });
    expect(q('llama-router-test')?.textContent?.trim()).toBe('Testing…');

    await respond({ type: 'userModelProbeResult', requestId: probe.requestId, result: { action: 'test', outcome: { kind: 'refused', hostPort: '192.168.1.20:8080', message: text('Can\'t reach {0}: connection refused.', '192.168.1.20:8080') } } });
    expect(q('llama-router-test-result')?.dataset['outcome']).toBe('refused');
    expect(q('llama-router-test-result')?.textContent?.trim()).toBe('Can\'t reach 192.168.1.20:8080: connection refused.');

    await click(byRole('button', 'Test connection'));
    const again = last('probeUserModelEndpoint');
    await respond({ type: 'userModelProbeResult', requestId: again.requestId, result: { action: 'test', outcome: { kind: 'connected', modelCount: 4, message: text('Connected. The server lists {0} models.', 4) } } });
    expect(q('llama-router-test-result')?.textContent?.trim()).toBe('Connected. The server lists 4 models.');
  });

  it('edits the name and base URL, shows core\'s field error, and closes on a save', async () => {
    await open('llama:home');
    await publish(router());
    const edit = byRole('button', 'Edit')!;
    expect(edit.getAttribute('aria-expanded')).toBe('false');
    await click(edit);
    expect(edit.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(edit.getAttribute('aria-controls')!)?.getAttribute('aria-label')).toBe('Edit router');
    expect(byLabel('Base URL')?.value).toBe('http://192.168.1.20:8080');

    await type(byLabel('Display name'), 'Lab llama.cpp');
    await type(byLabel('Base URL'), 'ftp://lab');
    await click(q('llama-router-form-save'));
    const sent = last('saveUserModelProvider');
    expect(sent.draft).toEqual({
      id: 'home', isNew: false, name: 'Lab llama.cpp', preset: 'llamacpp', location: { kind: 'direct' }, baseUrl: 'ftp://lab',
      api: 'openai-completions', keyless: true, headers: [], models: [], router: 'llama.cpp',
    });
    await respond({ type: 'saveUserModelProviderAck', requestId: sent.requestId, ok: false, errors: [{ field: 'baseUrl', message: text('Enter an address that starts with http:// or https://.') }] });
    expect(q('endpoint-field-error')?.textContent?.trim()).toBe('Enter an address that starts with http:// or https://.');
    expect(document.activeElement).toBe(byLabel('Base URL'));

    await type(byLabel('Base URL'), 'http://lab:8080');
    await click(q('llama-router-form-save'));
    const second = last('saveUserModelProvider');
    expect(second.draft.baseUrl).toBe('http://lab:8080');
    await respond({ type: 'saveUserModelProviderAck', requestId: second.requestId, ok: true, errors: [] });
    expect(q('llama-router-form')).toBeNull();
    expect(document.activeElement).toBe(edit);
  });
});

describe('adding a router', () => {
  it('opens from the chooser card, saves a keyless llama.cpp router, and opens its page once core lists it', async () => {
    await open('addModel', []);
    const card = q('add-model-llama-router-card')!;
    expect(card.textContent).toContain('llama.cpp router');
    expect(card.textContent).toContain('A llama.cpp server that manages many local models. Load, unload and download them from Hugging Face.');
    await click(card);
    expect(byRole('heading', 'llama.cpp router')).not.toBeNull();
    expect(byLabel('Display name')?.value).toBe('llama.cpp router');

    await type(byLabel('Display name'), 'Home llama.cpp');
    await type(byLabel('Base URL'), 'http://192.168.1.20:8080');
    await click(q('llama-router-form-save'));
    const sent = last('saveUserModelProvider');
    expect(sent.draft).toEqual({
      id: 'llamacpp', isNew: true, name: 'Home llama.cpp', preset: 'llamacpp', location: { kind: 'direct' }, baseUrl: 'http://192.168.1.20:8080',
      api: 'openai-completions', keyless: true, headers: [], models: [], router: 'llama.cpp',
    });
    await respond({ type: 'saveUserModelProviderAck', requestId: sent.requestId, ok: true, errors: [] });
    expect(q('llama-router-form-save')?.getAttribute('aria-disabled')).toBe('true');
    expect(actions()).toEqual([]);

    useSettingsStore().setUserModels(users([{ ...ROUTER, id: 'llamacpp' }]));
    await settle();
    expect(byRole('heading', 'Home llama.cpp')).not.toBeNull();
    expect(last('llamaRouterRequest')).toEqual({ type: 'llamaRouterRequest', providerId: 'llamacpp', action: { kind: 'watch' } });
  });

  it('saves a keyed router with its key write-only and masked until shown', async () => {
    await open('addModel', []);
    await click(q('add-model-llama-router-card'));
    const key = q<HTMLInputElement>('endpoint-api-key')!;
    expect(key.type).toBe('password');
    expect(document.querySelector(`label[for="${key.id}"]`)?.textContent).toContain('API key');
    expect(document.getElementById(key.getAttribute('aria-describedby')!)?.textContent?.trim()).toBe('Leave empty for a local server that needs no key.');
    expect(q('endpoint-key-state')).toBeNull();
    await type(key, ' sk-router ');
    await click(byRole('button', 'Show API key'));
    expect(key.type).toBe('text');
    await click(q('llama-router-form-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ isNew: true, apiKey: 'sk-router', keyless: false, headers: [] });
  });
});

describe('a router\'s key', () => {
  const KEYED: UserModelProvider = { ...ROUTER, apiKey: 'stored', keyless: false };

  async function editKeyed(): Promise<HTMLInputElement> {
    await open('llama:home', [KEYED]);
    await publish(router());
    await click(byRole('button', 'Edit'));
    return q<HTMLInputElement>('endpoint-api-key')!;
  }

  it('keeps the stored key unless one is typed, and Clear key saves the router keyless', async () => {
    const key = await editKeyed();
    expect(key.value).toBe('');
    expect(key.placeholder).toBe('••••••••');
    expect(q('endpoint-key-state')?.textContent).toContain('Key saved');
    await click(q('llama-router-form-save'));
    const kept = last('saveUserModelProvider');
    expect(kept.draft.keyless).toBe(false);
    expect('apiKey' in kept.draft).toBe(false);
    // a refused save keeps the form open for the next one
    await respond({ type: 'saveUserModelProviderAck', requestId: kept.requestId, ok: false, errors: [{ message: text('Damocles could not write models.json.') }] });

    await click(byRole('button', 'Clear key'));
    expect(q('endpoint-key-state')?.dataset['state']).toBe('cleared');
    await click(q('llama-router-form-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ apiKey: null, keyless: true });
  });

  it('asks for the key again once the base URL moves to another origin, as core drops it there, and never saves it keyless', async () => {
    const key = await editKeyed();
    await type(byLabel('Base URL'), 'http://192.168.1.20:9090');
    expect(q('endpoint-key-state')?.dataset['state']).toBe('moved');
    expect(key.placeholder).toBe('');
    await click(q('llama-router-form-save'));
    const moved = last('saveUserModelProvider').draft;
    expect(moved.keyless).toBe(false);
    expect('apiKey' in moved).toBe(false);
    await type(byLabel('Base URL'), 'http://192.168.1.20:8080/v1');
    expect(q('endpoint-key-state')?.textContent).toContain('Key saved');
  });

  it('keeps a typed key through a refused first save, so the corrected save is not keyless', async () => {
    await open('addModel', []);
    await click(q('add-model-llama-router-card'));
    await type(q<HTMLInputElement>('endpoint-api-key'), 'sk-router');
    await type(byLabel('Base URL'), 'ftp://lab');
    await click(q('llama-router-form-save'));
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: false, errors: [{ field: 'baseUrl', message: text('Enter an address that starts with http:// or https://.') }] });
    expect(q<HTMLInputElement>('endpoint-api-key')!.value).toBe('sk-router');
    await type(byLabel('Base URL'), 'http://lab:8080');
    await click(q('llama-router-form-save'));
    expect(last('saveUserModelProvider').draft).toMatchObject({ apiKey: 'sk-router', keyless: false });
  });

  it('shows a key the router rejected with core\'s line and Try again', async () => {
    await open('llama:home', [KEYED]);
    await publish(router({ status: 'unreachable', keyRejected: true, models: [], summary: { text: text('Key rejected'), tone: 'warn' }, error: text('The server rejected the key ({0}).', 401) }));
    const banner = q('llama-router-unreachable')!;
    expect(banner.hasAttribute('data-key-rejected')).toBe(true);
    expect(banner.textContent).toContain('The server rejected the key (401).');
    expect(q('llama-router-status')?.textContent?.trim()).toBe('Key rejected');
    await click(byRole('button', 'Try again'));
    expect(last('llamaRouterRequest').action).toEqual({ kind: 'refresh' });
  });
});

describe('unsaved edits on a router form', () => {
  beforeEach(() => document.documentElement.setAttribute('data-reduced-motion', ''));
  afterEach(() => document.documentElement.removeAttribute('data-reduced-motion'));
  const question = (): HTMLElement | null => q('settings-leave-question');
  const closed = (): number => mounted.at(-1)!.emitted('closed')?.length ?? 0;

  it("asks before the router page is left with an edit, and before the Edit toggle drops it; Discard drops it", async () => {
    await open('llama:home');
    await publish(router());
    const edit = byRole('button', 'Edit')!;
    await click(edit);
    await type(byLabel('Display name'), 'Lab llama.cpp');
    await click(edit);
    expect(question()?.textContent).toContain('Save your changes to Home llama.cpp?');
    await click(q('settings-leave-keep', question()!));
    expect(byLabel('Display name')?.value).toBe('Lab llama.cpp');

    await click(q('accounts-sub-page-back'));
    expect(question()).not.toBeNull();
    await click(q('settings-leave-discard', question()!));
    expect(q('user-provider-row-home')).not.toBeNull();
    expect(posted.some((m) => m.type === 'saveUserModelProvider')).toBe(false);
  });

  it("closes the Edit form without asking once its edit is typed back", async () => {
    await open('llama:home');
    await publish(router());
    await click(byRole('button', 'Edit'));
    await type(byLabel('Base URL'), 'http://lab:8080');
    await type(byLabel('Base URL'), 'http://192.168.1.20:8080');
    await click(byRole('button', 'Edit'));
    expect(question()).toBeNull();
    expect(q('llama-router-form')).toBeNull();
  });

  it('leaves a new router untouched since it opened without asking', async () => {
    await open('newLlama', []);
    await click(q('accounts-sub-page-back'));
    expect(question()).toBeNull();
    expect(q('llama-router-form')).toBeNull();
  });

  it("saves a new router from the question, and closes Settings once core saved it", async () => {
    await open('newLlama', []);
    await type(byLabel('Base URL'), 'http://192.168.1.20:8080');
    await click(byRole('button', 'Close (Esc)'));
    expect(question()?.textContent).toContain('Save your changes to the new llama.cpp router?');
    await click(q('settings-leave-save', question()!));
    const sent = last('saveUserModelProvider');
    expect(sent.draft).toMatchObject({ isNew: true, baseUrl: 'http://192.168.1.20:8080', router: 'llama.cpp' });
    expect(closed()).toBe(0);
    await respond({ type: 'saveUserModelProviderAck', requestId: sent.requestId, ok: true, errors: [] });
    expect(closed()).toBe(1);
  });

  it('keeps Settings and the form with core\'s field error when the save is refused', async () => {
    await open('newLlama', []);
    await type(byLabel('Base URL'), 'ftp://lab');
    await click(byRole('button', 'Close (Esc)'));
    await click(q('settings-leave-save', question()!));
    await respond({ type: 'saveUserModelProviderAck', requestId: last('saveUserModelProvider').requestId, ok: false, errors: [{ field: 'baseUrl', message: text('Enter an address that starts with http:// or https://.') }] });
    expect(question()).toBeNull();
    expect(closed()).toBe(0);
    expect(q('endpoint-field-error')?.textContent?.trim()).toBe('Enter an address that starts with http:// or https://.');
  });
});

describe('the router list', () => {
  it('lists a router with Manage, which opens its page', async () => {
    await open('', [ROUTER]);
    const row = q('user-provider-row-home')!;
    expect(q('user-provider-status', row)?.textContent?.trim()).toBe('1 loaded');
    expect(q('user-provider-status', row)?.dataset['state']).toBe('ok');
    await click(byRole('button', 'Manage: Home llama.cpp'));
    expect(byRole('heading', 'Home llama.cpp')).not.toBeNull();
    expect(q('llama-router-test')).not.toBeNull();
  });
});

describe('a re-attach of the settings view', () => {
  it('ends the page\'s requests, ignores their late answers, and watches the router again under the new attachment', async () => {
    const generation = ref(1);
    useSettingsStore().setUserModels(users([{ ...ROUTER, apiKey: 'stored', keyless: false }]));
    mounted.push(mount(defineComponent({
      setup() {
        provideAttachmentGeneration(generation);
        return () => h(SettingsModal, { host: NO_HOST_SETTINGS, footer: { kind: 'hostSettings' }, backdrop: 'blur', target: { section: 'accounts', subPage: 'llama:home' } });
      },
    }), { attachTo: document.body, global: { plugins: [i18n] } }));
    await settle();
    await publish(router());
    await click(byRole('button', 'Load: GPT OSS 20B'));
    await click(byRole('button', 'Test connection'));
    const test = last('probeUserModelEndpoint');
    await click(byRole('button', 'Edit'));
    await click(q('llama-router-form-save'));
    const save = last('saveUserModelProvider');
    const watches = actions().filter((action) => action.kind === 'watch').length;

    generation.value = 2;
    await settle();
    expect(byRole('button', 'Load: GPT OSS 20B')?.getAttribute('aria-disabled')).toBeNull();
    expect(q('llama-router-test')?.getAttribute('aria-disabled')).toBeNull();
    expect(q('llama-router-form-save')?.getAttribute('aria-disabled')).toBeNull();
    expect(actions().filter((action) => action.kind === 'watch')).toHaveLength(watches + 1);

    await respond({ type: 'userModelProbeResult', requestId: test.requestId, result: { action: 'test', outcome: { kind: 'connected', modelCount: 4, message: text('Connected. The server lists {0} models.', 4) } } });
    expect(q('llama-router-test-result')).toBeNull();
    await respond({ type: 'saveUserModelProviderAck', requestId: save.requestId, ok: true, errors: [] });
    expect(q('llama-router-form')).not.toBeNull();
  });
});
