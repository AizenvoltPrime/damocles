// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ModelEffortPopover from '../composer/ModelEffortPopover.vue';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useUIStore } from '@/stores/useUIStore';
import { i18n } from '@/i18n';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import { DEFAULT_MODELS } from '@shared/types/constants';
import type { ModelInfo } from '@shared/types/settings';

const { postMessage } = vi.hoisted(() => ({ postMessage: vi.fn() }));
vi.mock('@/composables/usePlatformBridge', () => ({ usePlatformBridge: () => ({ postMessage, onMessage: () => () => undefined }) }));

enableAutoUnmount(afterEach);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const CHAT_ONLY_NOTE = "Its server says this model can only chat: it can't read or edit your files or run commands for you, so it can't do agent work.";

const origin = { kind: 'user' as const, provider: 'lmstudio', providerName: 'LM Studio', preset: 'lmstudio' as const };
const gemma: ModelInfo = { value: 'lmstudio/gemma-3-12b', displayName: 'Gemma 3 12B', description: '', origin, pricing: 'unpriced', toolCalling: 'no' };
const qwen: ModelInfo = { value: 'lmstudio/qwen3-32b', displayName: 'Qwen3 32B', description: '', origin, pricing: 'priced' };

async function openMenu(): Promise<void> {
  mount(ModelEffortPopover, { attachTo: document.body, global: { plugins: [i18n] } });
  const trigger = document.body.querySelector<HTMLElement>('[data-testid="composer-model"]');
  if (!trigger) throw new Error('no model chip');
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  await nextTick();
}

const option = (name: string): HTMLElement | undefined =>
  [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((o) => o.textContent?.includes(name));

beforeEach(() => {
  setActivePinia(createPinia());
  postMessage.mockClear();
  const settings = useSettingsStore();
  settings.setAvailableModels([...DEFAULT_MODELS, qwen, gemma]);
  settings.setModelState('claude-opus-5-5', 'claude-opus-5-5');
});

describe('user models in the chat picker', () => {
  it('groups them under their provider\'s name, isolated from the text around it', async () => {
    await openMenu();
    const heads = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-group"]')];
    expect(heads.map((g) => g.textContent?.trim())).toContain('LM Studio');
    expect(heads.find((g) => g.textContent?.includes('LM Studio'))!.querySelector('bdi')!.textContent).toBe('LM Studio');
  });

  it("names the chat's model with its provider on the trigger when another provider lists a model of that name", async () => {
    const ollama: ModelInfo = { ...qwen, value: 'ollama/qwen3-32b', origin: { kind: 'user', provider: 'ollama', providerName: 'Ollama' } };
    const settings = useSettingsStore();
    settings.setAvailableModels([...DEFAULT_MODELS, qwen, ollama]);
    settings.setModelState('ollama/qwen3-32b', 'ollama/qwen3-32b');
    await openMenu();
    expect(document.body.querySelector('[data-testid="composer-model"]')!.textContent).toContain('Qwen3 32B (Ollama)');
    // inside its own group the plain name reads
    expect(option('Qwen3 32B')!.textContent?.trim()).toBe('Qwen3 32B');
  });

  it('shows a chat-only model\'s warning line with the full note as its title, undimmed and selectable', async () => {
    await openMenu();
    const row = option('Gemma 3 12B')!;
    expect(row.querySelector('[data-testid="composer-model-chat-only"]')?.textContent?.trim()).toBe("Chat only: can't edit files or run commands");
    expect(row.getAttribute('title')).toBe(CHAT_ONLY_NOTE);
    expect(row.hasAttribute('data-disabled')).toBe(false);
    expect(row.getAttribute('aria-disabled')).not.toBe('true');
    expect(row.querySelector('.opacity-50')).toBeNull();

    row.click();
    await flush();
    expect(postMessage).toHaveBeenCalledWith({ type: 'setActiveModel', model: 'lmstudio/gemma-3-12b' });
  });

  it('shows no chat-only line on a model without that report', async () => {
    await openMenu();
    expect(option('Qwen3 32B')!.querySelector('[data-testid="composer-model-chat-only"]')).toBeNull();
  });

  it('marks an unpriced model, and only that one', async () => {
    await openMenu();
    const unpriced = option('Gemma 3 12B')!.querySelector<HTMLElement>('[data-testid="composer-model-unpriced"]');
    expect(unpriced?.textContent?.trim()).toBe('Unpriced');
    expect(unpriced?.getAttribute('title')).toBe("No price is set, so Damocles doesn't count this model's cost.");
    expect(option('Qwen3 32B')!.querySelector('[data-testid="composer-model-unpriced"]')).toBeNull();
  });

  it('opens Add a model and Manage models in the panel\'s settings', async () => {
    const ui = useUIStore();
    await openMenu();
    document.body.querySelector<HTMLElement>('[data-testid="composer-add-model"]')!.click();
    await flush();
    expect([ui.showSettingsModal, ui.settingsTarget]).toEqual([true, { section: 'accounts', subPage: 'addModel' }]);
    ui.closeSettingsModal();
    await openMenu();
    document.body.querySelector<HTMLElement>('[data-testid="composer-manage-models"]')!.click();
    await flush();
    expect([ui.showSettingsModal, ui.settingsTarget]).toEqual([true, { section: 'accounts' }]);
  });

  it('asks the desktop app for its settings window where the panel has none', async () => {
    useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, settingsInPanel: false });
    await openMenu();
    document.body.querySelector<HTMLElement>('[data-testid="composer-add-model"]')!.click();
    await flush();
    expect(postMessage).toHaveBeenCalledWith({ type: 'openAppSettings', section: 'accounts', subPage: 'addModel' });
  });

  it('badges an extension provider\'s group with its package and tags its virtual model', async () => {
    const extension = { kind: 'extension' as const, provider: 'smart-router', providerName: 'Smart router', packageName: 'pi-router' };
    const auto: ModelInfo = { value: 'smart-router/auto', displayName: 'Auto', description: '', origin: { ...extension, virtual: true } };
    const fast: ModelInfo = { value: 'smart-router/fast', displayName: 'Fast', description: '', origin: extension };
    const groq: ModelInfo = { value: 'groq/qwen/qwen3-32b', displayName: 'Groq Qwen3 32B', description: '', origin: { kind: 'piProvider', provider: 'groq', providerName: 'Groq' }, pricing: 'priced' };
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, auto, fast, groq]);
    await openMenu();
    const groups = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-group"]')];
    const router = groups.find((group) => group.textContent?.includes('Smart router'))!;
    const badge = router.querySelector<HTMLElement>('[data-testid="composer-model-group-package"]');
    expect(badge?.textContent?.trim()).toBe('From pi-router');
    expect(badge!.querySelector('bdi')!.textContent).toBe('pi-router');
    expect(badge?.getAttribute('title')).toBe('Registered by the pi package pi-router. Read-only.');
    expect(groups.find((group) => group.textContent?.includes('Groq'))!.querySelector('[data-testid="composer-model-group-package"]')).toBeNull();

    const virtual = option('Auto')!.querySelector<HTMLElement>('[data-testid="composer-model-virtual"]');
    expect(virtual?.textContent?.trim()).toBe('Virtual');
    expect(virtual?.getAttribute('title')).toBe('Chooses a real model for each request.');
    expect(option('Fast')!.querySelector('[data-testid="composer-model-virtual"]')).toBeNull();
    // the pi provider's group carries its vendored logo
    expect(groups.find((group) => group.textContent?.includes('Groq'))!.querySelector('[data-testid="provider-logo"]')).not.toBeNull();
  });
});

describe('user models in the VS Code chat picker', () => {
  const vllm = { kind: 'user' as const, provider: 'vllm', providerName: 'vLLM on gpu-box' };

  it('dims a model whose location is not direct with the desktop-app reason and no next step', async () => {
    const located: ModelInfo = { value: 'vllm/qwen3-235b', displayName: 'Qwen3 235B', description: '', origin: vllm, unavailable: { reason: 'needs-desktop' }, unavailableDetail: {} };
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, qwen, located]);
    await openMenu();
    const row = option('Qwen3 235B')!;
    expect(row.getAttribute('role')).toBe('menuitemradio');
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.querySelector('[data-testid="composer-model-reason"]')?.textContent?.trim()).toBe('Needs the Damocles desktop app');
    expect(row.parentElement!.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
    row.click();
    await flush();
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'setActiveModel', model: 'vllm/qwen3-235b' });
    // the direct model beside it stays a pick
    expect(option('Qwen3 32B')!.getAttribute('aria-disabled')).toBeNull();
  });

  it('offers no Connect without the desktop app, even with the host to connect', async () => {
    const offline: ModelInfo = { value: 'vllm/qwen3-235b', displayName: 'Qwen3 235B', description: '', origin: vllm, unavailable: { reason: 'endpoint-host-offline' }, unavailableDetail: { host: 'gpu-box', hostId: 'h-gpu' } };
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, offline]);
    await openMenu();
    expect(option('Qwen3 235B')!.querySelector('[data-testid="composer-model-reason"]')?.textContent?.trim()).toBe('gpu-box is not connected');
    expect(document.body.querySelector('[data-testid="composer-model-connect"]')).toBeNull();
  });
});
