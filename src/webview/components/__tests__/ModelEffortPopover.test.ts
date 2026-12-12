// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { nextTick } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import ModelEffortPopover from '../composer/ModelEffortPopover.vue';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useUIStore } from '@/stores/useUIStore';
import { settingsViewHandlers, type SettingsHandlerContext } from '@/composables/message-handler/handlers/settings-handlers';
import { i18n } from '@/i18n';
import type { ModelInfo } from '@shared/types/settings';

const { postMessage } = vi.hoisted(() => ({ postMessage: vi.fn() }));
vi.mock('@/composables/usePlatformBridge', () => ({ usePlatformBridge: () => ({ postMessage, onMessage: () => () => undefined }) }));

enableAutoUnmount(afterEach);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const options = () => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-effort-option"]')];

/** Reka opens a menu on Enter and portals its content to `document.body`. */
async function openMenu(): Promise<void> {
  mount(ModelEffortPopover, { attachTo: document.body, global: { plugins: [i18n] } });
  const trigger = document.body.querySelector<HTMLElement>('[data-testid="composer-model"]');
  if (!trigger) throw new Error('no model chip');
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  await nextTick();
}

describe('ModelEffortPopover reasoning effort', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    postMessage.mockClear();
    const settings = useSettingsStore();
    settings.setModelState('claude-opus-5-5', 'claude-opus-5-5');
    settings.setPanelThinking({ thinkingDisabled: false, effort: 'high' }, 'claude-opus-5-5');
  });

  it('renders the levels as one radio group of pills with the selected one checked', async () => {
    await openMenu();
    const pills = options();
    expect(pills.map((pill) => pill.textContent?.trim())).toEqual(['Low', 'Medium', 'High', 'Extra High', 'Max', 'Ultracode']);
    expect(pills.every((pill) => pill.getAttribute('role') === 'menuitemradio')).toBe(true);
    expect(pills.filter((pill) => pill.getAttribute('aria-checked') === 'true').map((pill) => pill.textContent?.trim())).toEqual(['High']);
    expect(pills[0]?.closest('[role="group"]')?.getAttribute('aria-label')).toBe('Reasoning effort');
  });

  it('offers None as the leftmost level on GPT-6 Luna', async () => {
    const settings = useSettingsStore();
    settings.setModelState('gpt-6-luna', 'gpt-6-luna');
    settings.setPanelThinking({ thinkingDisabled: false, effort: 'none' }, 'gpt-6-luna');
    await openMenu();
    const pills = options();
    expect(pills.map((pill) => pill.textContent?.trim())).toEqual(['None', 'Low', 'Medium', 'High', 'Extra High', 'Max']);
    expect(pills[0]?.getAttribute('aria-checked')).toBe('true');
  });

  it('offers a router model\'s non-adjacent levels as they are, the indicator on the picked one', async () => {
    const settings = useSettingsStore();
    const qwen: ModelInfo = {
      value: 'home/qwen3.8', displayName: 'Qwen3.8', description: '', pricing: 'unpriced', supportsEffort: true, supportsAdaptiveThinking: true,
      supportedEffortLevels: ['low', 'medium', 'xhigh'], origin: { kind: 'user', provider: 'home', providerName: 'Home llama.cpp', preset: 'llamacpp' },
    };
    settings.setAvailableModels([...settings.availableModels, qwen]);
    settings.setModelState('home/qwen3.8', 'home/qwen3.8');
    settings.setPanelThinking({ thinkingDisabled: false, effort: 'xhigh' }, 'home/qwen3.8');
    await openMenu();
    const pills = options();
    expect(pills.map((pill) => pill.textContent?.trim())).toEqual(['Low', 'Medium', 'Extra High']);
    expect(pills.filter((pill) => pill.getAttribute('aria-checked') === 'true').map((pill) => pill.textContent?.trim())).toEqual(['Extra High']);
    pills[1]?.click();
    await flush();
    expect(postMessage).toHaveBeenCalledWith({ type: 'setPanelEffort', effort: 'medium', model: 'home/qwen3.8' });
  });

  it('posts setPanelEffort for the picked level and keeps the menu open', async () => {
    await openMenu();
    options()[3]?.click();
    await flush();
    expect(postMessage).toHaveBeenCalledWith({ type: 'setPanelEffort', effort: 'xhigh', model: 'claude-opus-5-5' });
    expect(document.body.querySelector('[data-testid="composer-model-menu"]')).not.toBeNull();
  });

  it('shows a picked model only once core reports it committed, so a refused pick never reaches the label', async () => {
    const settings = useSettingsStore();
    const trigger = () => document.body.querySelector<HTMLElement>('[data-testid="composer-model"]');
    const label = () => trigger()?.textContent?.trim();
    await openMenu();
    const pick = async (name: string) => {
      if (!document.body.querySelector('[data-testid="composer-model-menu"]')) {
        trigger()?.focus();
        trigger()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await flush();
        await nextTick();
      }
      [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((option) => option.textContent?.trim() === name)?.click();
      await flush();
    };
    const commit = async (activeModel: string) => {
      settingsViewHandlers.modelUpdate(
        { type: 'modelUpdate', activeModel, defaultModel: 'claude-opus-5-5', contextWindowSize: 1_000_000 },
        { stores: { settingsStore: settings } } as unknown as SettingsHandlerContext,
      );
      await nextTick();
    };

    await pick('Step 5 Preview');
    expect(postMessage).toHaveBeenCalledWith({ type: 'setActiveModel', model: 'step-5-preview' });
    expect(label()).toMatch(/^Opus 5\.5/);
    await commit('claude-opus-5-5');
    expect(label()).toMatch(/^Opus 5\.5/);

    await pick('Haiku 5.5');
    expect(postMessage).toHaveBeenCalledWith({ type: 'setActiveModel', model: 'claude-haiku-5-5' });
    expect(label()).toMatch(/^Opus 5\.5/);
    await commit('claude-haiku-5-5');
    expect(label()).toMatch(/^Haiku 5\.5/);
  });

  it('keeps a model core marks unreachable listed, muted and not pickable, with the reason under its name', async () => {
    const settings = useSettingsStore();
    const opus = settings.availableModels.find((model) => model.value === 'claude-opus-5-5')!;
    const haiku = settings.availableModels.find((model) => model.value === 'claude-haiku-5-5')!;
    settings.setAvailableModels([opus, { ...haiku, unavailable: { reason: 'loopback-endpoint', endpoint: 'http://127.0.0.1:4000/v1' } }]);
    await openMenu();
    const marked = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((option) => option.textContent?.includes('Haiku 5.5'));
    expect(marked?.getAttribute('data-unavailable')).toBe('loopback-endpoint');
    expect(marked?.hasAttribute('data-disabled')).toBe(true);
    expect(marked?.textContent).toContain('Not reachable here');
    expect(marked?.getAttribute('title')).toContain('http://127.0.0.1:4000/v1');
    // only the name dims; the reason keeps its token's contrast
    const spans = [...marked!.querySelectorAll('span')];
    expect(marked!.classList).toContain('data-disabled:opacity-100');
    expect(spans.find((span) => span.textContent === 'Haiku 5.5')!.classList).toContain('opacity-50');
    for (let el: HTMLElement | null = spans.find((span) => span.textContent === 'Not reachable here')!; el && el !== marked; el = el.parentElement) {
      expect(el.classList.contains('opacity-50')).toBe(false);
    }
    marked?.click();
    await flush();
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'setActiveModel', model: 'claude-haiku-5-5' });
  });

  it('sends a pick of the model the chat already runs on, which withdraws an earlier refused pick in core', async () => {
    await openMenu();
    [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((option) => option.textContent?.trim() === 'Opus 5.5')?.click();
    await flush();
    expect(postMessage).toHaveBeenCalledWith({ type: 'setActiveModel', model: 'claude-opus-5-5' });
  });

  it('draws the selection as one indicator, never a ring bound to pointer highlight', async () => {
    await openMenu();
    expect(document.body.querySelectorAll('[data-testid="composer-model-menu"] [data-testid="sliding-indicator"]')).toHaveLength(1);
    for (const pill of options()) expect(pill.className).not.toMatch(/data-\[highlighted\]:ring/);
  });
});

describe('ModelEffortPopover provider filter', () => {
  const groupNames = () => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-group"]')].map((group) => group.textContent?.trim());
  const modelOptions = () => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')];
  const pickerProviders = (providers: string[] | undefined) =>
    useSettingsStore().setAccountInfo({ dollarBilled: true, ...(providers ? { pickerProviders: providers as never } : {}) });

  beforeEach(() => {
    setActivePinia(createPinia());
    postMessage.mockClear();
    useSettingsStore().setModelState('claude-opus-5-5', 'claude-opus-5-5');
  });

  it('lists every group until core reports the picker providers', async () => {
    pickerProviders(undefined);
    await openMenu();
    expect(groupNames()).toEqual(['Anthropic', 'OpenAI', 'StepFun', 'DeepSeek', 'MiniMax', 'xAI', 'Kimi Code', 'Meta', 'GitHub Copilot']);
  });

  // Copilot's own group keeps the plain names; only flat lists qualify them.
  it('lists GitHub Copilot\'s twelve models in a group of their own, by their plain names', async () => {
    pickerProviders(['github-copilot']);
    await openMenu();
    expect(groupNames()).toEqual(['Anthropic', 'GitHub Copilot']);
    expect(modelOptions().slice(1).map((option) => option.textContent?.trim())).toEqual(['Fable 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'GPT-6.2 Astra', 'GPT-6.2 Sol', 'GPT-6 Astra', 'GPT-6.1 Sol', 'GPT-6 Luna', 'Gemini 4 Carbon', 'Gemini 4 Neon', 'Gemini 4 Hydrogen']);
  });

  it('keeps a model outside the user\'s plan listed, muted and not pickable, naming the plan', async () => {
    const settings = useSettingsStore();
    const sol = settings.availableModels.find((model) => model.value === 'github-copilot/gpt-6.1-sol')!;
    const luna = settings.availableModels.find((model) => model.value === 'github-copilot/gpt-6-luna')!;
    settings.setAvailableModels([luna, { ...sol, unavailable: { reason: 'not-in-plan', provider: 'github-copilot' } }]);
    await openMenu();
    const marked = modelOptions().find((option) => option.textContent?.includes('GPT-6.1 Sol'));
    expect(marked?.getAttribute('data-unavailable')).toBe('not-in-plan');
    expect(marked?.hasAttribute('data-disabled')).toBe(true);
    expect(marked?.textContent).toContain('Not in your plan');
    expect(marked?.getAttribute('title')).toBe('Your GitHub Copilot plan does not include GPT-6.1 Sol.');
    marked?.click();
    await flush();
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'setActiveModel', model: 'github-copilot/gpt-6.1-sol' });
  });

  it('offers low, medium and high on GitHub Copilot\'s Gemini 4 Carbon', async () => {
    const settings = useSettingsStore();
    settings.setModelState('github-copilot/gemini-4-carbon', 'github-copilot/gemini-4-carbon');
    settings.setPanelThinking({ thinkingDisabled: false, effort: null }, 'github-copilot/gemini-4-carbon');
    await openMenu();
    expect(document.body.querySelectorAll('[data-testid="composer-effort-option"]')).toHaveLength(3);
  });

  it('lists only the groups core shows', async () => {
    pickerProviders(['anthropic']);
    await openMenu();
    expect(groupNames()).toEqual(['Anthropic']);
    expect(modelOptions().map((option) => option.textContent?.trim())).toEqual(['Fable 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);
  });

  // OpenRouter has no catalog model and so no picker switch: the models picked on its page are the selection.
  it("lists OpenRouter's picked models and a user model whatever vendors core shows, and hides a hidden vendor's extra", async () => {
    const settings = useSettingsStore();
    const openrouter: ModelInfo = { value: 'openrouter/qwen/qwen3-max', displayName: 'Qwen3 Max', description: '', piProvider: 'openrouter', piModelId: 'qwen/qwen3-max' };
    const deepseekExtra: ModelInfo = { value: 'deepseek/deepseek-r9', displayName: 'DeepSeek R9', description: '', piProvider: 'deepseek', piModelId: 'deepseek-r9' };
    const lmstudio: ModelInfo = { value: 'lmstudio/qwen3-32b', displayName: 'Qwen3 32B', description: '', origin: { kind: 'user', provider: 'lmstudio', providerName: 'LM Studio' } };
    settings.setAvailableModels([...settings.availableModels, openrouter, deepseekExtra, lmstudio]);
    pickerProviders(['anthropic']);
    await openMenu();
    expect(groupNames()).toEqual(['Anthropic', 'OpenRouter', 'LM Studio']);
    expect(modelOptions().map((option) => option.textContent?.trim()).slice(-2)).toEqual(['Qwen3 Max', 'Qwen3 32B']);
  });

  it('keeps the current model listed and checked when its group is hidden', async () => {
    pickerProviders(['deepseek']);
    await openMenu();
    expect(groupNames()).toEqual(['Anthropic', 'DeepSeek']);
    const listed = modelOptions();
    expect(listed.map((option) => option.textContent?.trim())).toEqual(['Opus 5.5', 'DeepSeek V4 Pro', 'DeepSeek V4.1 Flash']);
    expect(listed[0]?.getAttribute('aria-checked')).toBe('true');
  });

  it('says so when no group is shown', async () => {
    useSettingsStore().setModelState('retired-model', 'retired-model');
    pickerProviders([]);
    await openMenu();
    expect(groupNames()).toEqual([]);
    const note = document.body.querySelector<HTMLElement>('[data-testid="composer-no-providers"]')!;
    expect(note.textContent?.trim()).toBe('No providers are shown. Turn one on in Models & accounts.');
    // arrow keys reach only menu items, so the item they reach carries the note
    expect(note.getAttribute('role')).toBe('presentation');
    expect(document.body.querySelector('[data-testid="composer-manage-models"]')?.getAttribute('aria-describedby')).toBe(note.id);
  });

  it('describes Manage models with nothing while groups are shown', async () => {
    await openMenu();
    expect(document.body.querySelector('[data-testid="composer-manage-models"]')?.hasAttribute('aria-describedby')).toBe(false);
  });

  it('ends with Manage models, which opens Models & accounts in the panel', async () => {
    await openMenu();
    const items = [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-menu"] [role^="menuitem"]')];
    const manage = items.at(-1);
    expect(manage?.getAttribute('data-testid')).toBe('composer-manage-models');
    expect(manage?.textContent?.trim()).toBe('Manage models…');
    manage?.click();
    await flush();
    expect(useUIStore().settingsTarget).toEqual({ section: 'accounts' });
  });

  it('asks the host for Models & accounts where settings are not in the panel', async () => {
    const settings = useSettingsStore();
    settings.setHostCapabilities({ ...settings.hostCapabilities, settingsInPanel: false });
    await openMenu();
    document.body.querySelector<HTMLElement>('[data-testid="composer-manage-models"]')?.click();
    await flush();
    expect(postMessage).toHaveBeenCalledWith({ type: 'openAppSettings', section: 'accounts' });
  });
});

describe('ModelEffortPopover llama.cpp router rows', () => {
  const routerModel = (id: string, name: string, routerState: NonNullable<ModelInfo['routerState']>): ModelInfo => ({
    value: `home/${id}`,
    displayName: name,
    description: name,
    origin: { kind: 'user', provider: 'home', providerName: 'Home llama.cpp', preset: 'llamacpp' },
    pricing: 'unpriced',
    routerState,
    ...(routerState.state === 'loaded' || routerState.state === 'sleeping' ? {} : { unavailable: { reason: 'router-unloaded' as const } }),
  });
  const option = (name: string) => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].find((item) => item.textContent?.includes(name));

  beforeEach(() => {
    setActivePinia(createPinia());
    postMessage.mockClear();
    const settings = useSettingsStore();
    settings.setModelState('claude-opus-5-5', 'claude-opus-5-5');
    const opus = settings.availableModels.find((model) => model.value === 'claude-opus-5-5')!;
    settings.setAvailableModels([
      opus,
      routerModel('llama-3.3-70b', 'Llama 3.3 70B', { state: 'unloaded', detail: { message: 'Not loaded' } }),
      routerModel('mistral-small', 'Mistral Small 3.2', { state: 'failed', detail: { message: 'Failed: {0}', args: ['out of memory'] } }),
      routerModel('gemma-3-27b', 'Gemma 3 27B', { state: 'sleeping', detail: { message: 'Sleeping' }, tooltip: { message: 'Wakes on the next message.' } }),
    ]);
  });

  it('loads an unloaded model with nothing but the model id, keeps the menu open, and shows the load until core reports it loaded', async () => {
    await openMenu();
    expect(option('Llama 3.3 70B')?.hasAttribute('data-disabled')).toBe(true);
    expect(option('Llama 3.3 70B')?.querySelector('[data-testid="composer-model-router-state"]')?.textContent?.trim()).toBe('Not loaded');
    const load = document.body.querySelector<HTMLElement>('[aria-label="Load Llama 3.3 70B"]')!;
    expect(load.getAttribute('role')).toBe('menuitem');
    load.click();
    await flush();
    expect(postMessage.mock.calls.map(([message]) => message)).toEqual([{ type: 'llamaRouterRequest', providerId: 'home', action: { kind: 'load', modelId: 'llama-3.3-70b' } }]);
    expect(document.body.querySelector('[data-testid="composer-model-menu"]')).not.toBeNull();

    const settings = useSettingsStore();
    const others = settings.availableModels.filter((model) => !model.value.endsWith('llama-3.3-70b'));
    settings.setAvailableModels([...others, routerModel('llama-3.3-70b', 'Llama 3.3 70B', { state: 'loading', progress: 38, detail: { message: 'Loading… {0}%', args: [38] } })]);
    await flush();
    const loading = option('Llama 3.3 70B')!;
    expect(loading.querySelector('[data-testid="composer-model-router-state"]')?.textContent?.trim()).toBe('Loading… 38%');
    expect(loading.querySelector('.d-pulsing')).not.toBeNull();
    expect(loading.querySelector<HTMLElement>('[role="progressbar"] > div')?.style.transform).toBe('scaleX(0.38)');
    expect(document.body.querySelector('[aria-label="Load Llama 3.3 70B"]')).toBeNull();

    settings.setAvailableModels([...others, routerModel('llama-3.3-70b', 'Llama 3.3 70B', { state: 'loaded', detail: { message: 'Loaded' } })]);
    await flush();
    const loaded = option('Llama 3.3 70B')!;
    expect(loaded.hasAttribute('data-disabled')).toBe(false);
    expect(loaded.textContent?.replace(/\s+/g, ' ').trim()).toBe('Llama 3.3 70BUnpricedLoaded');
    expect(loaded.querySelector('.d-badge-pop')).not.toBeNull();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('waits on a Load from the keyboard through other republishes, then keeps focus in the menu once the item goes', async () => {
    await openMenu();
    const settings = useSettingsStore();
    const load = document.body.querySelector<HTMLElement>('[aria-label="Load Llama 3.3 70B"]')!;
    load.focus();
    load.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(postMessage).toHaveBeenCalledTimes(1);
    // the wait is aria-busy with the spinner: reka's own aria-disabled would make the arrow keys skip the item
    expect(load.getAttribute('aria-busy')).toBe('true');
    expect(load.hasAttribute('aria-disabled')).toBe(false);
    expect(load.querySelector('.d-spinning')).not.toBeNull();

    // a republish about another model leaves the Load waiting, and a second press sends nothing
    const republish = (value: string, next: ModelInfo): void =>
      settings.setAvailableModels(settings.availableModels.map((model) => (model.value === value ? next : model)));
    republish('home/gemma-3-27b', routerModel('gemma-3-27b', 'Gemma 3 27B', { state: 'loaded', detail: { message: 'Loaded' } }));
    await flush();
    expect(load.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(load);
    load.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(postMessage).toHaveBeenCalledTimes(1);

    republish('home/llama-3.3-70b', routerModel('llama-3.3-70b', 'Llama 3.3 70B', { state: 'loading', progress: 5, detail: { message: 'Loading… {0}%', args: [5] } }));
    await flush();
    expect(load.isConnected).toBe(false);
    const menu = document.body.querySelector<HTMLElement>('[data-testid="composer-model-menu"]')!;
    const focused = document.activeElement as HTMLElement;
    expect(menu.contains(focused)).toBe(true);
    expect(focused.hasAttribute('data-disabled')).toBe(false);
    focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await flush();
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(focused);
  });

  it('pops the dot only of a model that turned Loaded while the menu was open', async () => {
    const settings = useSettingsStore();
    const others = settings.availableModels.filter((model) => !model.value.endsWith('llama-3.3-70b'));
    mount(ModelEffortPopover, { attachTo: document.body, global: { plugins: [i18n] } });
    settings.setAvailableModels([...others, routerModel('llama-3.3-70b', 'Llama 3.3 70B', { state: 'loaded', detail: { message: 'Loaded' } })]);
    await flush();
    const trigger = document.body.querySelector<HTMLElement>('[data-testid="composer-model"]')!;
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    await nextTick();
    expect(option('Llama 3.3 70B')!.querySelector('.d-badge-pop')).toBeNull();
  });

  it('lists a router\'s models loaded first, then by kind, tags each beside its name, and reorders when one loads', async () => {
    const settings = useSettingsStore();
    const opus = settings.availableModels.find((model) => model.value === 'claude-opus-5-5')!;
    const kinded = (id: string, routerKind: NonNullable<ModelInfo['routerKind']>, state: 'unloaded' | 'loaded' | 'sleeping'): ModelInfo =>
      ({ ...routerModel(id, id, { state, detail: { message: state } }), routerKind });
    const qwenCopy = kinded('unsloth/Qwen-GGUF:Q4_K_M', { type: 'preset-repo', preset: 'qwen' }, 'unloaded');
    const cached = kinded('bartowski/Llama-GGUF:Q4_K_M', { type: 'cache' }, 'unloaded');
    const listed = [
      opus,
      qwenCopy,
      kinded('qwen', { type: 'preset' }, 'unloaded'),
      kinded('z-lab/Draft-GGUF:Q4_K_M', { type: 'preset-draft', preset: 'qwen' }, 'unloaded'),
      cached,
      kinded('mine', { type: 'models-dir' }, 'sleeping'),
      kinded('plain', { type: 'unknown' }, 'unloaded'),
    ];
    settings.setAvailableModels(listed);
    await openMenu();
    const rows = () => [...document.body.querySelectorAll<HTMLElement>('[data-testid="composer-model-option"]')].filter((item) => item.querySelector('[data-testid="composer-model-router-state"]'));
    const names = () => rows().map((item) => item.querySelector('[data-testid="composer-model-name"]')?.textContent);
    expect(names()).toEqual(['mine', 'plain', 'qwen', 'bartowski/Llama-GGUF:Q4_K_M', 'unsloth/Qwen-GGUF:Q4_K_M', 'z-lab/Draft-GGUF:Q4_K_M']);
    expect(rows().map((item) => item.querySelector('[data-testid="composer-model-router-kind"]')?.textContent ?? null)).toEqual([
      'models dir', null, 'preset', 'hf cache', 'hf cache · same repo as qwen', 'hf cache · draft for qwen',
    ]);
    const copyTag = rows()[4]!.querySelector('[data-testid="composer-model-router-kind"]')!;
    expect(copyTag.querySelector('bdi')?.textContent).toBe('qwen');
    expect(copyTag.getAttribute('title')).toBe('hf cache · same repo as qwen');

    settings.setAvailableModels(listed.map((model) => (model === cached ? kinded(cached.displayName, { type: 'cache' }, 'loaded') : model)));
    await flush();
    expect(names()).toEqual(['mine', 'bartowski/Llama-GGUF:Q4_K_M', 'plain', 'qwen', 'unsloth/Qwen-GGUF:Q4_K_M', 'z-lab/Draft-GGUF:Q4_K_M']);
  });

  it('opens the router page from a failed row, and offers no action on a sleeping one', async () => {
    await openMenu();
    expect(option('Mistral Small 3.2')?.textContent).toContain('Failed: out of memory');
    expect(document.body.querySelector('[aria-label="Load Gemma 3 27B"]')).toBeNull();
    expect(option('Gemma 3 27B')?.hasAttribute('data-disabled')).toBe(false);
    expect(option('Gemma 3 27B')?.getAttribute('title')).toBe('Wakes on the next message.');
    document.body.querySelector<HTMLElement>('[aria-label="Details: Mistral Small 3.2"]')!.click();
    await flush();
    expect(useUIStore().settingsTarget).toEqual({ section: 'accounts', subPage: 'llama:home' });
  });
});
