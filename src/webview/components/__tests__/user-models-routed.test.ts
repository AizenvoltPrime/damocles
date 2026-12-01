// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ModelEffortPopover from '../composer/ModelEffortPopover.vue';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { i18n } from '@/i18n';
import { DEFAULT_MODELS } from '@shared/types/constants';
import type { ModelInfo } from '@shared/types/settings';

const { postMessage } = vi.hoisted(() => ({ postMessage: vi.fn() }));
vi.mock('@/composables/usePlatformBridge', () => ({ usePlatformBridge: () => ({ postMessage, onMessage: () => () => undefined }) }));

enableAutoUnmount(afterEach);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const squash = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
const GATEWAY = 'gw.corp.example:8443';

/** The catalog as core publishes it with DeepSeek routed: every DeepSeek model, and its extra, carry the gateway. */
function routedCatalog(): ModelInfo[] {
  const extra: ModelInfo = { value: 'deepseek/deepseek-v5-preview', displayName: 'V5 Preview', description: '', piProvider: 'deepseek', routedThrough: GATEWAY };
  return [...DEFAULT_MODELS.map((model) => (model.piProvider === 'deepseek' ? { ...model, routedThrough: GATEWAY } : model)), extra];
}

function trigger(): HTMLElement {
  const found = document.body.querySelector<HTMLElement>('[data-testid="composer-model"]');
  if (!found) throw new Error('no model trigger');
  return found;
}

async function mountPicker(): Promise<void> {
  mount(ModelEffortPopover, { attachTo: document.body, global: { plugins: [i18n] } });
  await flush();
  await nextTick();
}

async function openMenu(): Promise<void> {
  trigger().focus();
  trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  await nextTick();
}

beforeEach(() => {
  setActivePinia(createPinia());
  postMessage.mockClear();
  useSettingsStore().setAvailableModels(routedCatalog());
});

describe('the routed mark on the chat\'s model trigger', () => {
  it('names the gateway in the trigger\'s accessible name and shows the route icon for a routed model', async () => {
    useSettingsStore().setModelState('deepseek-v4-pro', 'deepseek-v4-pro');
    await mountPicker();
    expect(trigger().getAttribute('aria-label')).toBe(`Model for this chat: DeepSeek V4 Pro, routed through ${GATEWAY}`);
    expect(trigger().querySelector('[data-testid="composer-model-routed"]')).not.toBeNull();
    expect(trigger().getAttribute('title')).toBeNull();
  });

  it('shows "Routed through <host:port>" as the trigger\'s tooltip', async () => {
    useSettingsStore().setModelState('deepseek-v4-pro', 'deepseek-v4-pro');
    await mountPicker();
    trigger().dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
    trigger().dispatchEvent(new FocusEvent('focus'));
    await vi.waitFor(() => expect(squash(document.body.querySelector('[role="tooltip"]')?.textContent)).toBe(`Routed through ${GATEWAY}`));
  });

  it('keeps the plain title and no route icon for a model that is not routed', async () => {
    useSettingsStore().setModelState('claude-opus-5-5', 'claude-opus-5-5');
    await mountPicker();
    expect(trigger().getAttribute('aria-label')).not.toContain('routed through');
    expect(trigger().getAttribute('title')).toBe('Model for this chat');
    expect(trigger().querySelector('[data-testid="composer-model-routed"]')).toBeNull();
  });

  it('marks the routed provider\'s group with the gateway, and no other group', async () => {
    useSettingsStore().setModelState('claude-opus-5-5', 'claude-opus-5-5');
    await mountPicker();
    await openMenu();
    const marks = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-group-routed"]')];
    expect(marks).toHaveLength(1);
    expect(squash(marks[0]!.textContent)).toBe(GATEWAY);
    expect(marks[0]!.getAttribute('title')).toBe(`Routed through ${GATEWAY}`);
    // the address is a block of its own inside the flex mark, so a long one ends in an ellipsis
    expect(marks[0]!.querySelector(':scope > span.truncate')!.textContent).toBe(GATEWAY);
    expect(squash(marks[0]!.closest('[data-testid="composer-model-group"]')?.textContent)).toContain('DeepSeek');
    const extra = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((option) => option.textContent?.includes('V5 Preview'));
    expect(extra).toBeDefined();
  });
});
