// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { ModelInfo } from '@shared/types/settings';
import type { LocalizedText } from '@shared/localized-text';
import type { HostActionResult } from '@shared/connect-failure';

// The model menu of a local desktop chat: models reached through a host, and the reasons a routed model cannot run.
const bridge = vi.hoisted(() => {
  (globalThis as unknown as { window: Record<string, unknown> }).window ??= {};
  return { postMessage: vi.fn(), connectHost: vi.fn<(hostId: string) => Promise<HostActionResult>>() };
});

vi.mock('@/composables/usePlatformBridge', () => ({ usePlatformBridge: () => ({ postMessage: bridge.postMessage, onMessage: () => () => undefined }) }));

window.damoclesBridge = {
  postMessage: vi.fn(),
  onMessage: () => () => undefined,
  getState: () => undefined,
  setState: () => undefined,
  getHost: () => undefined,
  onHost: () => () => undefined,
  // this computer's host store, which names each host Connect may reach
  getHostNames: () => ({ 'h-nas': { name: 'nas-box' }, 'h-gpu': { name: 'gpu-box' } }),
  onHostNames: () => () => undefined,
  getOffline: () => undefined,
  hostAction: () => undefined,
  connectHost: bridge.connectHost,
  getConnection: () => undefined,
  onConnection: () => () => undefined,
  allowYolo: async () => false,
  openForgePage: async () => 'opened' as const,
  queueAction: () => undefined,
  setModalLayers: () => undefined,
  pathsForFiles: () => [],
  importBundle: () => undefined,
  exportArtifact: () => undefined,
  exportDesign: () => undefined,
};

const { default: ModelEffortPopover } = await import('../composer/ModelEffortPopover.vue');
const { useSettingsStore } = await import('@/stores/useSettingsStore');
const { i18n } = await import('@/i18n');

enableAutoUnmount(afterEach);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = (message: string, ...args: string[]): LocalizedText => (args.length > 0 ? { message, args } : { message });
const q = (testId: string, root: ParentNode = document.body): HTMLElement | null => root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const item = (name: string): HTMLElement => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((option) => option.textContent?.includes(name))!;
const row = (name: string): HTMLElement => item(name).parentElement!;
const groupHead = (name: string): HTMLElement => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-group"]')].find((head) => head.textContent?.includes(name))!;

const OPUS: ModelInfo = { value: 'claude-opus-5-5', displayName: 'Claude Opus', description: '' };
const user = (provider: string, providerName: string, id: string, displayName: string, over: Partial<ModelInfo>): ModelInfo => ({
  value: `${provider}/${id}`,
  displayName,
  description: '',
  origin: { kind: 'user', provider, providerName },
  ...over,
});
// core's picker strings, one per direction (docs/custom-models.md "Reach")
const ON_HOST = user('vllm', 'vLLM on gpu-box', 'qwen3-235b', 'Qwen3 235B', {
  reach: text('Runs on {0}. This chat reaches it through {0}.', 'gpu-box'),
  reachChip: text('Through {0}', 'gpu-box'),
});
const OFFLINE_HOST = user('ollama-nas', 'Ollama on nas-box', 'deepseek-r2-14b', 'DeepSeek R2 14B', {
  unavailable: { reason: 'endpoint-host-offline' },
  unavailableDetail: { host: 'nas-box', hostId: 'h-nas' },
});
const GOOGLE = user('vertex', 'Google Vertex AI', 'gemini-3-pro', 'Gemini 3 Pro', {
  unavailable: { reason: 'route-unsupported-api' },
  unavailableDetail: { api: 'Google Generative AI' },
});
const DIRECT = user('openrouter-me', 'My OpenRouter', 'kimi', 'Kimi', {});

async function openMenu(models: ModelInfo[], errorHandler?: (err: unknown) => void): Promise<void> {
  useSettingsStore().setAvailableModels(models);
  useSettingsStore().setModelState('claude-opus-5-5', 'claude-opus-5-5');
  mount(ModelEffortPopover, { attachTo: document.body, global: { plugins: [i18n], ...(errorHandler ? { config: { errorHandler } } : {}) } });
  const trigger = q('composer-model')!;
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  await nextTick();
}

describe('the model menu of a local chat that reaches models through hosts', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    i18n.global.locale.value = 'en';
    bridge.postMessage.mockClear();
    bridge.connectHost.mockReset();
  });

  it("shows core's reach line under a model reached through a host, and its location chip on the group head", async () => {
    await openMenu([OPUS, ON_HOST, DIRECT]);
    expect(q('composer-model-reach', item('Qwen3 235B'))!.textContent!.trim()).toBe('Runs on gpu-box. This chat reaches it through gpu-box.');
    const chip = q('composer-model-group-reach', groupHead('vLLM on gpu-box'))!;
    expect(chip.textContent!.trim()).toBe('Through gpu-box');
    expect(chip.getAttribute('title')).toBe('Through gpu-box');
    // the text is a block of its own inside the flex chip, so a long name ends in an ellipsis
    expect(chip.querySelector(':scope > span.truncate')!.textContent).toBe('Through gpu-box');
    // a direct-location model carries neither
    expect(q('composer-model-reach', item('Kimi'))).toBeNull();
    expect(q('composer-model-group-reach', groupHead('My OpenRouter'))).toBeNull();
    // the line describes the item, and the item stays a pick
    expect(item('Qwen3 235B').getAttribute('aria-disabled')).toBeNull();
    item('Qwen3 235B').click();
    await flush();
    expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'setActiveModel', model: 'vllm/qwen3-235b' });
  });

  it('renders each direction as core words it', async () => {
    const lines: [string, LocalizedText][] = [
      ['A', text('Runs on this computer. This chat reaches it through this computer.')],
      ['B', text('Runs on {0}. This chat reaches it through {0}.', 'gpu-box')],
      ['C', text('Runs on {0}. This chat reaches it directly.', 'gpu-box')],
      ['D', text('Runs on {0}. This chat reaches it through this computer.', 'nas-box')],
    ];
    await openMenu([OPUS, ...lines.map(([name, reach]) => user(`p-${name.toLowerCase()}`, `Provider ${name}`, 'm', `Model ${name}`, { reach }))]);
    expect(lines.map(([name]) => q('composer-model-reach', item(`Model ${name}`))!.textContent!.trim())).toEqual([
      'Runs on this computer. This chat reaches it through this computer.',
      'Runs on gpu-box. This chat reaches it through gpu-box.',
      'Runs on gpu-box. This chat reaches it directly.',
      'Runs on nas-box. This chat reaches it through this computer.',
    ]);
  });

  it("dims a model whose host is not connected, says so, and asks main to connect that host from Connect, keeping the menu open", async () => {
    // main's attempt has not ended yet
    bridge.connectHost.mockReturnValue(new Promise(() => undefined));
    await openMenu([OPUS, OFFLINE_HOST]);
    const model = item('DeepSeek R2 14B');
    expect(model.getAttribute('role')).toBe('menuitemradio');
    expect(model.getAttribute('aria-disabled')).toBe('true');
    expect(q('composer-model-reason', model)!.textContent!.trim()).toBe('nas-box is not connected');
    expect(q('composer-model-reason', model)!.querySelector('bdi')!.textContent).toBe('nas-box');
    expect(model.getAttribute('title')).toBe('nas-box is not connected');
    const connect = q('composer-model-connect', row('DeepSeek R2 14B'))!;
    expect(connect.getAttribute('role')).toBe('menuitem');
    expect(connect.getAttribute('aria-label')).toBe('Connect to nas-box for DeepSeek R2 14B');
    expect(connect.textContent!.trim()).toBe('Connect');

    connect.focus();
    connect.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(bridge.connectHost).toHaveBeenCalledWith('h-nas');
    expect(q('composer-model-menu')).not.toBeNull();
    expect(connect.getAttribute('aria-busy')).toBe('true');
    expect(connect.querySelector('.d-spinning')).not.toBeNull();
    // a second press while main connects asks nothing more
    connect.click();
    await flush();
    expect(bridge.connectHost).toHaveBeenCalledTimes(1);
    expect(bridge.postMessage).not.toHaveBeenCalled();

    // while the attempt runs, the item waits until no model waits on that host, whatever else core republishes
    useSettingsStore().setAvailableModels([OPUS, OFFLINE_HOST, DIRECT]);
    await nextTick();
    expect(connect.getAttribute('aria-busy')).toBe('true');
    // core republishes the models once the host is connected: the row is a pick, with its reach line, and takes the focus
    const { unavailable: _offline, unavailableDetail: _detail, ...online } = OFFLINE_HOST;
    useSettingsStore().setAvailableModels([OPUS, { ...online, reach: text('Runs on {0}. This chat reaches it through {0}.', 'nas-box') }]);
    await flush();
    expect(item('DeepSeek R2 14B').getAttribute('aria-disabled')).toBeNull();
    expect(q('composer-model-connect')).toBeNull();
    expect(q('composer-model-reach', item('DeepSeek R2 14B'))!.textContent!.trim()).toBe('Runs on nas-box. This chat reaches it through nas-box.');
    expect(document.activeElement).toBe(item('DeepSeek R2 14B'));
    item('DeepSeek R2 14B').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    await flush();
    expect(document.activeElement).toBe(item('Claude Opus'));
  });

  it("ends the wait on main's refusal, says so in the row, and offers Connect again", async () => {
    bridge.connectHost.mockRejectedValue(new Error('Only a click or key in the shown chat asks to connect a host'));
    const errors: unknown[] = [];
    await openMenu([OPUS, OFFLINE_HOST], (err) => errors.push(err));
    const connect = q('composer-model-connect')!;
    connect.click();
    await flush();
    expect(errors).toEqual([]);
    expect(connect.getAttribute('aria-busy')).toBeNull();
    expect(connect.querySelector('.d-spinning')).toBeNull();
    expect(q('composer-model-connect-failed', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe("Couldn't start connecting to nas-box.");
    expect(q('composer-model-status')!.textContent!.trim()).toBe("Couldn't start connecting to nas-box.");
    bridge.connectHost.mockReturnValue(new Promise(() => undefined));
    connect.click();
    await flush();
    expect(bridge.connectHost).toHaveBeenCalledTimes(2);
    expect(connect.getAttribute('aria-busy')).toBe('true');
    expect(q('composer-model-connect-failed', row('DeepSeek R2 14B'))).toBeNull();
  });

  it("names the host Connect reaches as this computer names that id, never as core's text does", async () => {
    bridge.connectHost.mockRejectedValue(new Error('refused'));
    const spoofed = user('vllm-gpu', 'vLLM', 'qwen3-235b', 'Qwen3 235B', { unavailable: { reason: 'endpoint-host-offline' }, unavailableDetail: { host: 'nas-box', hostId: 'h-gpu' } });
    await openMenu([OPUS, spoofed]);
    const connect = q('composer-model-connect', row('Qwen3 235B'))!;
    expect(connect.getAttribute('aria-label')).toBe('Connect to gpu-box for Qwen3 235B');
    connect.click();
    await flush();
    expect(bridge.connectHost).toHaveBeenCalledWith('h-gpu');
    expect(q('composer-model-connect-failed', row('Qwen3 235B'))!.textContent!.trim()).toBe("Couldn't start connecting to gpu-box.");
  });

  describe("Connect's attempt", () => {
    function pending(): (result: HostActionResult) => void {
      let answer!: (result: HostActionResult) => void;
      bridge.connectHost.mockReturnValue(new Promise((resolve) => {
        answer = resolve;
      }));
      return (result) => answer(result);
    }

    async function pressConnect(): Promise<HTMLElement> {
      await openMenu([OPUS, OFFLINE_HOST]);
      const connect = q('composer-model-connect', row('DeepSeek R2 14B'))!;
      connect.click();
      await flush();
      expect(connect.getAttribute('aria-busy')).toBe('true');
      return connect;
    }

    it('ends the wait when the attempt main started fails, and says why in the row as the Connect dialog words it', async () => {
      const answer = pending();
      const connect = await pressConnect();
      answer({ ok: false, failure: { code: 'unresolved', params: {} } });
      await flush();
      expect(connect.getAttribute('aria-busy')).toBeNull();
      expect(connect.querySelector('.d-spinning')).toBeNull();
      expect(q('composer-model-connect-failed', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe('The address of nas-box could not be found.');
      expect(q('composer-model-status')!.textContent!.trim()).toBe('The address of nas-box could not be found.');
    });

    it("says main's own reason when the host connected but its engine did not start", async () => {
      const answer = pending();
      const connect = await pressConnect();
      answer({ ok: false, error: text('{0} is not connected.', 'nas-box') });
      await flush();
      expect(connect.getAttribute('aria-busy')).toBeNull();
      expect(q('composer-model-connect-failed', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe('nas-box is not connected.');
    });

    it('ends the wait with no line when main hands the attempt to the Connect dialog', async () => {
      const answer = pending();
      const connect = await pressConnect();
      answer({ ok: false, watched: true });
      await flush();
      expect(connect.getAttribute('aria-busy')).toBeNull();
      expect(q('composer-model-connect-failed')).toBeNull();
      expect(q('composer-model-status')!.textContent!.trim()).toBe('');
    });

    it('ends the wait once the host is connected, before core republishes the models', async () => {
      const answer = pending();
      const connect = await pressConnect();
      answer({ ok: true });
      await flush();
      expect(connect.getAttribute('aria-busy')).toBeNull();
      expect(q('composer-model-connect-failed')).toBeNull();
    });

    it("drops the outcome of an attempt whose menu closed, so a later press waits for its own", async () => {
      const first = pending();
      await pressConnect();
      q('composer-model-menu')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await flush();
      const trigger = q('composer-model')!;
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await flush();
      pending();
      const connect = q('composer-model-connect', row('DeepSeek R2 14B'))!;
      connect.click();
      await flush();
      first({ ok: false, failure: { code: 'refused', params: {} } });
      await flush();
      expect(connect.getAttribute('aria-busy')).toBe('true');
      expect(q('composer-model-connect-failed')).toBeNull();
    });

    it('words the failure in Greek', async () => {
      i18n.global.locale.value = 'el';
      const answer = pending();
      await pressConnect();
      answer({ ok: false, failure: { code: 'unresolved', params: {} } });
      await flush();
      expect(q('composer-model-connect-failed', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe('Δεν βρέθηκε η διεύθυνση του nas-box.');
    });
  });

  it("keeps a long model name readable, with its action under the name's text in a narrow row, and shows the whole name on hover", async () => {
    const name = 'Qwen3 Coder 480B A35B Instruct Q4_K_M';
    await openMenu([OPUS, { ...OFFLINE_HOST, displayName: name }]);
    const option = item(name);
    const connect = q('composer-model-connect', row(name))!;
    // the row is the container: below 24rem the item takes the whole line and the action wraps under it
    expect(row(name).classList).toContain('@container/model-row');
    expect(row(name).classList).toContain('flex-wrap');
    expect(option.classList).toContain('@max-[24rem]/model-row:basis-full');
    expect(option.classList).toContain('basis-44');
    expect(connect.classList).toContain('@max-[24rem]/model-row:ms-8.25');
    const shown = q('composer-model-name', option)!;
    expect(shown.textContent).toBe(name);
    expect(shown.getAttribute('title')).toBe(name);
  });

  it('offers no Connect on a host-offline reason without the host id to connect', async () => {
    await openMenu([OPUS, { ...OFFLINE_HOST, unavailableDetail: { host: 'nas-box' } }]);
    expect(q('composer-model-reason', item('DeepSeek R2 14B'))!.textContent!.trim()).toBe('nas-box is not connected');
    expect(q('composer-model-connect')).toBeNull();
  });

  it("names the API a route can't carry and the offline computer a model needs, with no next step", async () => {
    const device = user('ollama-lap', 'Ollama on laptop-2', 'qwen3-14b', 'Qwen3 14B', { unavailable: { reason: 'endpoint-device-offline' }, unavailableDetail: { computer: 'laptop-2' } });
    await openMenu([OPUS, GOOGLE, device]);
    for (const [name, line] of [['Gemini 3 Pro', "Google Generative AI models can't be reached through another machine"], ['Qwen3 14B', 'Needs laptop-2, which is offline']] as const) {
      expect(item(name).getAttribute('aria-disabled')).toBe('true');
      expect(q('composer-model-reason', item(name))!.textContent!.trim()).toBe(line);
      expect(row(name).querySelectorAll('[role="menuitem"]')).toHaveLength(0);
    }
  });

  it('says it in Greek', async () => {
    i18n.global.locale.value = 'el';
    await openMenu([OPUS, OFFLINE_HOST, GOOGLE]);
    expect(q('composer-model-reason', item('DeepSeek R2 14B'))!.textContent!.trim()).toBe('Το nas-box δεν είναι συνδεδεμένο');
    expect(q('composer-model-connect')!.getAttribute('aria-label')).toBe('Σύνδεση στο nas-box για το DeepSeek R2 14B');
    expect(q('composer-model-connect')!.textContent!.trim()).toBe('Σύνδεση');
    expect(q('composer-model-reason', item('Gemini 3 Pro'))!.textContent!.trim()).toBe('Τα μοντέλα Google Generative AI δεν είναι προσβάσιμα μέσω άλλου μηχανήματος');
  });
});
