// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { ChatConnection } from '@shared/host-connection';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import type { ModelInfo } from '@shared/types/settings';
import type { HostActionResult } from '@shared/connect-failure';
import type { BridgeHostName } from '@shared/damocles-bridge';

// The chat page of a remote chat on gpu-box: main's init names the host as this computer's host store does.
const bridge = vi.hoisted(() => {
  (globalThis as unknown as { window: Record<string, unknown> }).window ??= {};
  return {
    postMessage: vi.fn(),
    connectHost: vi.fn<(hostId: string) => Promise<HostActionResult>>(),
    hostAction: vi.fn(),
    listeners: new Set<(message: ExtensionToWebviewMessage) => void>(),
    connection: new Set<(connection: ChatConnection) => void>(),
    hostNames: new Set<(names: Readonly<Record<string, BridgeHostName>>) => void>(),
  };
});

vi.mock('@/composables/usePlatformBridge', () => ({
  usePlatformBridge: () => ({
    postMessage: bridge.postMessage,
    onMessage: (listener: (message: ExtensionToWebviewMessage) => void) => {
      bridge.listeners.add(listener);
      return () => bridge.listeners.delete(listener);
    },
  }),
}));

window.damoclesBridge = {
  postMessage: vi.fn(),
  onMessage: () => () => undefined,
  getState: () => undefined,
  setState: () => undefined,
  getHost: () => ({ hostId: 'h1', name: 'gpu-box', computer: 'ALEXIOS-PC' }),
  onHost: () => () => undefined,
  getHostNames: () => undefined,
  onHostNames: (listener) => {
    bridge.hostNames.add(listener);
    return () => bridge.hostNames.delete(listener);
  },
  getOffline: () => undefined,
  hostAction: bridge.hostAction,
  connectHost: bridge.connectHost,
  getConnection: () => undefined,
  onConnection: (listener) => {
    bridge.connection.add(listener);
    return () => bridge.connection.delete(listener);
  },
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

const OPUS: ModelInfo = { value: 'claude-opus-5-5', displayName: 'Claude Opus', description: '' };
// an extra model of this computer's Kimi Code entry, which gpu-box's list does not have yet
const KIMI: ModelInfo = {
  value: 'kimi-coding/kimi-k3-preview',
  displayName: 'Kimi K3 Preview',
  description: '',
  origin: { kind: 'user', provider: 'kimi-coding', providerName: 'Kimi Code' },
  unavailable: { reason: 'add-to-host' },
};
const CONFLICT: ModelInfo = {
  value: 'litellm/gpt-oss-120b',
  displayName: 'gpt-oss-120b',
  description: '',
  origin: { kind: 'user', provider: 'litellm', providerName: 'Office LiteLLM' },
  unavailable: { reason: 'definition-conflict' },
  unavailableDetail: { field: 'baseUrl' },
};
const HOST_LIST: ModelInfo = { value: 'vllm/qwen3-235b', displayName: 'Qwen3 235B', description: '', origin: { kind: 'host', provider: 'vllm', providerName: 'vLLM' } };

// This computer's host store: it names the NAS otherwise than the remote core's text does.
const SAVED: Readonly<Record<string, BridgeHostName>> = { h1: { name: 'gpu-box' }, 'h-nas': { name: 'NAS (home)' } };

async function openMenu(models: ModelInfo[], saved: Readonly<Record<string, BridgeHostName>> = SAVED): Promise<void> {
  useSettingsStore().setAvailableModels(models);
  useSettingsStore().setModelState('claude-opus-5-5', 'claude-opus-5-5');
  mount(ModelEffortPopover, { attachTo: document.body, global: { plugins: [i18n] } });
  for (const listener of bridge.hostNames) listener(saved);
  const trigger = document.body.querySelector<HTMLElement>('[data-testid="composer-model"]')!;
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  await nextTick();
}

async function core(message: ExtensionToWebviewMessage): Promise<void> {
  for (const listener of bridge.listeners) listener(message);
  await nextTick();
}

const q = (testId: string, root: ParentNode = document.body): HTMLElement | null => root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const row = (name: string): HTMLElement => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((option) => option.textContent?.includes(name))!.parentElement!;
const heads = () => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-source"]')].map((head) => head.textContent?.trim());

describe('the model menu of a chat on gpu-box', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    i18n.global.locale.value = 'en';
    bridge.postMessage.mockClear();
    bridge.connectHost.mockReset();
    bridge.hostAction.mockClear();
  });

  it("lists the host's own list under its environment, badged as the host's, apart from what runs through this computer", async () => {
    await openMenu([OPUS, KIMI, HOST_LIST]);
    expect(heads()).toEqual(['Through your computer', "gpu-box's environment"]);
    expect(document.body.querySelector('[data-credential-source="host"]')!.textContent).toContain('Qwen3 235B');
    expect(q('composer-model-group-host-list')!.textContent!.trim()).toBe("From gpu-box's list");
  });

  it('lists an extra waiting for Add to gpu-box under the one heading of its provider, beside that provider\'s catalog models', async () => {
    const catalog: ModelInfo = { value: 'kimi-for-coding', displayName: 'Kimi for Coding', description: '', piProvider: 'kimi-coding' };
    await openMenu([OPUS, catalog, KIMI]);
    const headings = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-group"]')].map((head) => head.textContent!.trim());
    expect(headings).toEqual(['Anthropic', 'Kimi Code']);
    expect(q('composer-model-add-to-host', row('Kimi K3 Preview'))!.textContent!.trim()).toBe('Add to gpu-box');
    expect(q('composer-model-add-to-host', row('Kimi for Coding'))).toBeNull();
  });

  it("words a host this computer forgot without a name, never the remote core's", async () => {
    bridge.connectHost.mockResolvedValue({ ok: false, failure: { code: 'unresolved', params: {} } });
    const offline: ModelInfo = { value: 'ollama-nas/qwen3', displayName: 'Qwen3 14B', description: '', origin: { kind: 'user', provider: 'ollama-nas', providerName: 'Ollama' }, unavailable: { reason: 'endpoint-host-offline' }, unavailableDetail: { host: 'nas-box', hostId: 'h-nas' } };
    await openMenu([OPUS, offline], { h1: { name: 'gpu-box' } });
    expect(q('composer-model-reason', row('Qwen3 14B'))!.textContent!.trim()).toBe('The computer this model runs on is not connected');
    q('composer-model-connect', row('Qwen3 14B'))!.click();
    await flush();
    await flush();
    expect(q('composer-model-connect-failed', row('Qwen3 14B'))!.textContent!.trim()).toBe("Couldn't connect to that model's computer.");
  });

  const NAS: ModelInfo = {
    value: 'ollama-nas/deepseek-r2-14b',
    displayName: 'DeepSeek R2 14B',
    description: '',
    origin: { kind: 'user', provider: 'ollama-nas', providerName: 'Ollama on nas-box' },
    unavailable: { reason: 'endpoint-host-offline' },
    unavailableDetail: { host: 'nas-box', hostId: 'h-nas' },
  };

  it('offers Check for updates, never Connect, for a host this app is too old for, in the update banner\'s words', async () => {
    await openMenu([OPUS, NAS], { ...SAVED, 'h-nas': { name: 'NAS (home)', appOutdated: { outdated: 'floor', serverVersion: '4.2.0' }, canCheckForUpdates: true } });
    expect(q('composer-model-reason', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe('NAS (home) needs Damocles 4.2.0 or later. Update this app to use it.');
    expect(q('composer-model-connect', row('DeepSeek R2 14B'))).toBeNull();
    q('composer-model-check-updates', row('DeepSeek R2 14B'))!.click();
    await flush();
    expect(bridge.hostAction).toHaveBeenCalledWith('checkForUpdates');
    expect(bridge.connectHost).not.toHaveBeenCalled();
  });

  it('offers nothing for a too-new host where the app cannot update itself', async () => {
    await openMenu([OPUS, NAS], { ...SAVED, 'h-nas': { name: 'NAS (home)', appOutdated: { outdated: 'runs', serverVersion: '4.2.0' } } });
    expect(q('composer-model-reason', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe('NAS (home) runs Damocles 4.2.0. Update this app to use it.');
    expect(q('composer-model-connect', row('DeepSeek R2 14B'))).toBeNull();
    expect(q('composer-model-check-updates', row('DeepSeek R2 14B'))).toBeNull();
  });

  it("says a removed server's words and offers Connect, which installs it again", async () => {
    bridge.connectHost.mockResolvedValue({ ok: true });
    await openMenu([OPUS, NAS], { ...SAVED, 'h-nas': { name: 'NAS (home)', removed: { by: 'LAPTOP' } } });
    expect(q('composer-model-reason', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe('The Damocles server on NAS (home) was removed from LAPTOP. Connect to install it again.');
    q('composer-model-connect', row('DeepSeek R2 14B'))!.click();
    await flush();
    expect(bridge.connectHost).toHaveBeenCalledWith('h-nas');
  });

  it('dims a built-in extra gpu-box lacks, names why, and adds it with Add to gpu-box, which keeps the menu open while it waits', async () => {
    await openMenu([OPUS, KIMI]);
    const kimi = row('Kimi K3 Preview');
    const item = kimi.querySelector<HTMLElement>('[data-testid="composer-model-option"]')!;
    expect(item.hasAttribute('data-disabled')).toBe(true);
    expect(item.textContent).toContain('Not on gpu-box yet');
    const add = q('composer-model-add-to-host', kimi)!;
    expect(add.textContent!.trim()).toBe('Add to gpu-box');
    expect(add.getAttribute('aria-label')).toBe('Add Kimi Code to gpu-box');

    add.focus();
    add.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'addUserModelToHost', provider: 'kimi-coding' });
    expect(q('composer-model-menu')).not.toBeNull();
    // reka's menu item owns aria-disabled, and a disabled item drops the focus, so the wait is aria-busy
    expect(add.getAttribute('aria-busy')).toBe('true');
    expect(add.querySelector('.d-spinning')).not.toBeNull();
    // a second press while the host works sends nothing more
    add.click();
    await flush();
    expect(bridge.postMessage.mock.calls.filter(([message]) => message.type === 'addUserModelToHost')).toHaveLength(1);

    await core({ type: 'addUserModelToHostResult', provider: 'kimi-coding', ok: true });
    await flush();
    const done = q('composer-model-host-add', row('Kimi K3 Preview'))!;
    expect(done.textContent!.trim()).toBe('Added to gpu-box.');
    expect(q('composer-model-status')!.textContent!.trim()).toBe('Added to gpu-box.');
    expect(q('composer-model-add-to-host', row('Kimi K3 Preview'))).toBeNull();
    // the gone item's focus stays in the menu, where the arrow keys still move it
    const menu = q('composer-model-menu')!;
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(menu);

    // the host engine republishes the chat's models with the entry in its list: the model is picked like any other
    const { unavailable: _added, ...added } = KIMI;
    useSettingsStore().setAvailableModels([OPUS, added]);
    await nextTick();
    expect(row('Kimi K3 Preview').querySelector('[data-testid="composer-model-option"]')!.hasAttribute('data-disabled')).toBe(false);
  });

  it("shows the host engine's refusal in the row and offers Add to gpu-box again", async () => {
    await openMenu([OPUS, KIMI]);
    q('composer-model-add-to-host', row('Kimi K3 Preview'))!.click();
    await flush();
    await core({ type: 'addUserModelToHostResult', provider: 'kimi-coding', ok: false, error: { message: 'gpu-box could not write its models.json: {0}', args: ['EACCES'] } });
    expect(q('composer-model-host-add', row('Kimi K3 Preview'))!.textContent!.trim()).toBe('gpu-box could not write its models.json: EACCES');
    const again = q('composer-model-add-to-host', row('Kimi K3 Preview'))!;
    expect(again.getAttribute('aria-busy')).toBeNull();
    // an answer for a provider this menu did not ask about changes nothing
    await core({ type: 'addUserModelToHostResult', provider: 'other', ok: true });
    expect(q('composer-model-host-add', row('Kimi K3 Preview'))!.textContent!.trim()).toBe('gpu-box could not write its models.json: EACCES');
  });

  it("says the host's answer once for a provider whose every extra it adds", async () => {
    const k2: ModelInfo = { ...KIMI, value: 'kimi-coding/kimi-k2-turbo', displayName: 'Kimi K2 Turbo' };
    await openMenu([OPUS, KIMI, k2]);
    expect([...document.body.querySelectorAll('[data-testid="composer-model-add-to-host"]')].map((add) => add.getAttribute('aria-label'))).toEqual(['Add Kimi Code to gpu-box', 'Add Kimi Code to gpu-box']);
    q('composer-model-add-to-host', row('Kimi K2 Turbo'))!.click();
    await flush();
    await core({ type: 'addUserModelToHostResult', provider: 'kimi-coding', ok: true });
    expect(document.body.querySelectorAll('[data-testid="composer-model-host-add"]')).toHaveLength(2);
    // one live region for the menu, never one per row
    const live = [...q('composer-model-menu')!.querySelectorAll('[role="status"]')];
    expect(live).toHaveLength(1);
    expect(live[0]!.textContent!.trim()).toBe('Added to gpu-box.');
  });

  it('keeps an add waiting across a close, and ends it when the connection to gpu-box drops before the answer', async () => {
    await openMenu([OPUS, KIMI]);
    q('composer-model-add-to-host', row('Kimi K3 Preview'))!.click();
    await flush();
    const trigger = q('composer-model')!;
    q('composer-model-menu')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    expect(q('composer-model-menu')).toBeNull();
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(q('composer-model-add-to-host', row('Kimi K3 Preview'))!.getAttribute('aria-busy')).toBe('true');

    for (const listener of bridge.connection) listener({ state: { phase: 'suspect', since: 0 }, queued: [] });
    await flush();
    const add = q('composer-model-add-to-host', row('Kimi K3 Preview'))!;
    expect(add.getAttribute('aria-busy')).toBeNull();
    expect(q('composer-model-host-add', row('Kimi K3 Preview'))!.textContent!.trim()).toBe('gpu-box went away before it answered. Try again.');
    for (const listener of bridge.connection) listener({ state: { phase: 'connected' }, queued: [] });
    await flush();
    add.click();
    await flush();
    expect(bridge.postMessage.mock.calls.filter(([message]) => message.type === 'addUserModelToHost')).toHaveLength(2);
  });

  it('names the field another device defines differently, and opens its Edit page from Review', async () => {
    useSettingsStore().setHostCapabilities({ ...(await import('@shared/types/messages')).VSCODE_HOST_CAPABILITIES, settingsInPanel: false });
    await openMenu([OPUS, CONFLICT]);
    const conflict = row('gpt-oss-120b');
    expect(conflict.textContent).toContain('Your other device defines litellm differently (baseUrl)');
    const review = q('composer-model-review', conflict)!;
    expect(review.getAttribute('aria-label')).toBe('Review: litellm');
    review.click();
    await flush();
    expect(bridge.postMessage).toHaveBeenCalledWith({ type: 'openAppSettings', section: 'accounts', subPage: 'endpoint:litellm' });
  });

  it("dims a host pi package's model gpu-box has no credential of its own for, with core's reason", async () => {
    const message = '{0} comes from a pi package installed on this host, so it runs only on a credential set up on this host itself, such as the provider\'s environment variable there.';
    const shown = message.replace('{0}', 'Acme');
    const packaged: ModelInfo = {
      value: 'acme/one',
      displayName: 'Acme One',
      description: '',
      origin: { kind: 'extension', provider: 'acme', providerName: 'Acme', packageName: 'pi-acme' },
      unavailable: { reason: 'host-credential', text: { message, args: ['Acme'] } },
    };
    await openMenu([OPUS, packaged]);
    const item = row('Acme One').querySelector<HTMLElement>('[data-testid="composer-model-option"]')!;
    expect(item.hasAttribute('data-disabled')).toBe(true);
    expect(item.textContent).toContain(shown);
    expect(item.getAttribute('title')).toBe(shown);
  });

  it('says how the chat reaches a model on this computer, and connects the host another model lives on', async () => {
    bridge.connectHost.mockResolvedValue({ ok: true });
    const lmstudio: ModelInfo = {
      value: 'lmstudio/qwen3-32b',
      displayName: 'Qwen3 32B',
      description: '',
      origin: { kind: 'user', provider: 'lmstudio', providerName: 'LM Studio' },
      reach: { message: 'Runs on this computer. This chat reaches it through this computer.' },
      reachChip: { message: 'Through this computer' },
    };
    const nas: ModelInfo = {
      value: 'ollama-nas/deepseek-r2-14b',
      displayName: 'DeepSeek R2 14B',
      description: '',
      origin: { kind: 'user', provider: 'ollama-nas', providerName: 'Ollama on nas-box' },
      unavailable: { reason: 'endpoint-host-offline' },
      unavailableDetail: { host: 'nas-box', hostId: 'h-nas' },
    };
    await openMenu([OPUS, lmstudio, nas, HOST_LIST]);
    const client = q('composer-model-menu')!.querySelector<HTMLElement>('[data-credential-source="client"]')!;
    expect(q('composer-model-reach', row('Qwen3 32B'))!.textContent!.trim()).toBe('Runs on this computer. This chat reaches it through this computer.');
    expect(client.contains(row('Qwen3 32B'))).toBe(true);
    expect(q('composer-model-group-reach', client)!.textContent!.trim()).toBe('Through this computer');

    expect(client.contains(row('DeepSeek R2 14B'))).toBe(true);
    expect(row('DeepSeek R2 14B').querySelector('[role="menuitemradio"]')!.getAttribute('aria-disabled')).toBe('true');
    // the line and its action name the host as this computer's host store does, never as the remote core's text does
    expect(q('composer-model-reason', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe('NAS (home) is not connected');
    const connect = q('composer-model-connect', row('DeepSeek R2 14B'))!;
    expect(connect.getAttribute('aria-label')).toBe('Connect to NAS (home) for DeepSeek R2 14B');
    connect.click();
    await flush();
    // the endpoint's host, never the chat's own
    expect(bridge.connectHost).toHaveBeenCalledWith('h-nas');
    expect(bridge.postMessage).not.toHaveBeenCalled();
  });

  it("ends Connect's wait on main's refusal without naming a host core named", async () => {
    bridge.connectHost.mockRejectedValue(new Error('No model of yours runs on host h-nas'));
    const nas: ModelInfo = {
      value: 'ollama-nas/deepseek-r2-14b',
      displayName: 'DeepSeek R2 14B',
      description: '',
      origin: { kind: 'user', provider: 'ollama-nas', providerName: 'Ollama on nas-box' },
      unavailable: { reason: 'endpoint-host-offline' },
      unavailableDetail: { host: 'nas-box', hostId: 'h-nas' },
    };
    await openMenu([OPUS, nas]);
    const connect = q('composer-model-connect', row('DeepSeek R2 14B'))!;
    connect.click();
    await flush();
    expect(connect.getAttribute('aria-busy')).toBeNull();
    expect(q('composer-model-connect-failed', row('DeepSeek R2 14B'))!.textContent!.trim()).toBe("Couldn't start connecting to NAS (home).");
  });

  it('says it in Greek', async () => {
    i18n.global.locale.value = 'el';
    await openMenu([OPUS, KIMI, HOST_LIST]);
    expect(heads()).toEqual(['Μέσω του υπολογιστή σας', 'Περιβάλλον του gpu-box']);
    expect(q('composer-model-add-to-host')!.textContent!.trim()).toBe('Προσθήκη στο gpu-box');
  });
});
