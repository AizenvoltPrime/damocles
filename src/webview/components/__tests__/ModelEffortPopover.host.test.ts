// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { ModelInfo } from '@shared/types/settings';

type Label = { hostId: string; name: string; computer: string };

// A remote chat's page: main's init names its host as this computer's host store does, and a rename reaches it on onHost.
const page = vi.hoisted(() => {
  const state: { label: Label | undefined; listener: ((label: Label) => void) | undefined } = { label: { hostId: 'h1', name: 'prod-1', computer: 'ALEXIOS-PC' }, listener: undefined };
  (globalThis as unknown as { window: Record<string, unknown> }).window ??= {};
  return state;
});

vi.mock('@/composables/usePlatformBridge', () => ({ usePlatformBridge: () => ({ postMessage: vi.fn(), onMessage: () => () => undefined }) }));

window.damoclesBridge = {
  postMessage: vi.fn(),
  onMessage: () => () => undefined,
  getState: () => undefined,
  setState: () => undefined,
  getHost: () => page.label,
  onHost: (listener) => {
    page.listener = listener;
    return () => undefined;
  },
  getHostNames: () => undefined,
  onHostNames: () => () => undefined,
  getOffline: () => undefined,
  hostAction: () => undefined,
  connectHost: async () => ({ ok: true }),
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

const OPUS: ModelInfo = { value: 'claude-opus-5-5', displayName: 'Claude Opus', description: '' };
const GPT: ModelInfo = { value: 'gpt-6', displayName: 'GPT-6', description: '', backend: 'openai' };
const HOSTED: ModelInfo = { value: 'gpt-6-host', displayName: 'GPT-6 mini', description: '', backend: 'openai', credentialSource: 'host' };

async function openMenu(models: ModelInfo[]): Promise<void> {
  useSettingsStore().setAvailableModels(models);
  useSettingsStore().setModelState('claude-opus-5-5', 'claude-opus-5-5');
  mount(ModelEffortPopover, { attachTo: document.body, global: { plugins: [i18n] } });
  const trigger = document.body.querySelector<HTMLElement>('[data-testid="composer-model"]');
  if (!trigger) throw new Error('no model chip');
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  await nextTick();
}

const heads = () => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-source"]')].map((head) => [head.dataset['credentialSource'], head.textContent?.trim()]);
const optionsIn = (source: string) => [...document.body.querySelectorAll<HTMLElement>(`[role="group"][data-credential-source="${source}"] [data-testid="composer-model-option"]`)].map((option) => option.querySelector('.truncate')?.textContent?.trim());

describe('the model menu of a remote chat whose host runs some models on its own credentials', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    i18n.global.locale.value = 'en';
  });

  it('groups what runs through this computer and the host\'s environment, the host named as this computer names it, with the host model\'s hint', async () => {
    await openMenu([OPUS, GPT, HOSTED]);
    expect(heads()).toEqual([['client', 'Through your computer'], ['host', 'prod-1\'s environment']]);
    expect(optionsIn('client')).toEqual(['Claude Opus', 'GPT-6']);
    expect(optionsIn('host')).toEqual(['GPT-6 mini']);
    const hints = [...document.body.querySelectorAll('[data-testid="composer-model-hint"]')].map((hint) => hint.textContent?.trim());
    expect(hints).toEqual(['Uses prod-1\'s OpenAI credentials. Spend counts under prod-1.']);
    // a host model is picked like any other
    expect(document.body.querySelector('[data-credential-source="host"] [data-testid="composer-model-option"]')?.hasAttribute('data-disabled')).toBe(false);
  });

  it('names the host again after a rename on this computer', async () => {
    await openMenu([OPUS, HOSTED]);
    page.listener?.({ hostId: 'h1', name: 'staging', computer: 'ALEXIOS-PC' });
    await nextTick();
    expect(heads()).toEqual([['client', 'Through your computer'], ['host', 'staging\'s environment']]);
    expect(document.body.querySelector('[data-testid="composer-model-hint"]')?.textContent?.trim()).toBe('Uses staging\'s OpenAI credentials. Spend counts under staging.');
    page.listener?.({ hostId: 'h1', name: 'prod-1', computer: 'ALEXIOS-PC' });
  });

  it('is unchanged while no model comes from the host', async () => {
    await openMenu([OPUS, GPT]);
    expect(heads()).toEqual([]);
    expect(document.body.querySelector('[data-testid="composer-model-hint"]')).toBeNull();
    expect([...document.body.querySelectorAll('[data-testid="composer-model-option"]')]).toHaveLength(2);
  });

  it('says it in Greek', async () => {
    i18n.global.locale.value = 'el';
    await openMenu([OPUS, HOSTED]);
    expect(heads()).toEqual([['client', 'Μέσω του υπολογιστή σας'], ['host', 'Περιβάλλον του prod-1']]);
  });

  // main withholds this computer's OpenAI key from a host that would send it past this computer's OpenAI route
  it('marks a model of a provider whose key main withholds from the host as needing its update, with Update starting the host\'s switch', async () => {
    const hostAction = vi.spyOn(window.damoclesBridge!, 'hostAction');
    page.listener?.({ hostId: 'h1', name: 'prod-1', computer: 'ALEXIOS-PC', keysWithheld: ['openai'], update: { phase: 'offer', serverVersion: '3.6.0' } } as Label);
    try {
      await openMenu([OPUS, GPT, HOSTED]);
      const gpt = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((option) => option.textContent?.includes('GPT-6') && !option.textContent.includes('mini'));
      expect(gpt?.dataset['unavailable']).toBe('needs-update');
      expect(gpt?.querySelector('[data-testid="composer-model-reason"]')?.textContent?.replace(/[\u2066-\u2069]/g, '').trim()).toBe('Needs a newer Damocles on prod-1');
      // the host's own credential still runs its model
      expect(document.body.querySelector('[data-credential-source="host"] [data-testid="composer-model-option"]')?.hasAttribute('data-disabled')).toBe(false);
      const updates = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-update-host"]')];
      expect(updates).toHaveLength(1);
      updates[0]!.click();
      await flush();
      expect(hostAction).toHaveBeenCalledWith('switchNow');
    } finally {
      hostAction.mockRestore();
      page.listener?.({ hostId: 'h1', name: 'prod-1', computer: 'ALEXIOS-PC' });
    }
  });
});
