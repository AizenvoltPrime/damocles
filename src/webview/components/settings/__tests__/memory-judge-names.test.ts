// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { DEFAULT_MODELS } from '@shared/types/constants';
import type { ModelInfo } from '@shared/types/settings';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useMemoryJudgeNames, type MemoryJudgeNames } from '../memory-judge-names';

function names(): MemoryJudgeNames {
  let found: MemoryJudgeNames | undefined;
  mount(defineComponent({ setup: () => { found = useMemoryJudgeNames(); return () => h('div'); } }), { global: { plugins: [i18n] } });
  return found!;
}

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
});

describe('the memory judge status names a model judge', () => {
  it("by the listed model's name for a built-in extra and an OpenRouter model, which carry no origin", () => {
    const extra: ModelInfo = { value: 'deepseek/deepseek-r9', displayName: 'DeepSeek R9', description: '', piProvider: 'deepseek', piModelId: 'deepseek-r9' };
    const openrouter: ModelInfo = { value: 'openrouter/qwen/qwen3-max', displayName: 'Qwen3 Max', description: '', piProvider: 'openrouter', piModelId: 'qwen/qwen3-max' };
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, extra, openrouter]);
    const { judgeText } = names();
    expect(judgeText({ kind: 'model', model: 'deepseek/deepseek-r9' })).toBe('DeepSeek R9');
    expect(judgeText({ kind: 'model', model: 'openrouter/qwen/qwen3-max' })).toBe('Qwen3 Max');
  });

  it("by a user model's own name ahead of a catalog model whose id matches the part after its provider", () => {
    const flash = DEFAULT_MODELS.find((model) => model.displayName === 'DeepSeek V4.1 Flash')!;
    const id = flash.piModelId ?? flash.value;
    const litellm: ModelInfo = { value: `litellm/${id}`, displayName: 'Office Flash', description: '', origin: { kind: 'user', provider: 'litellm', providerName: 'LiteLLM' } };
    useSettingsStore().setAvailableModels([...DEFAULT_MODELS, litellm]);
    expect(names().judgeText({ kind: 'model', model: `litellm/${id}` })).toBe('Office Flash');
  });

  it('by the catalog name for a pi value of a catalog model, and the value itself for an unknown one', () => {
    const { judgeText } = names();
    expect(judgeText({ kind: 'model', model: 'anthropic/claude-haiku-5-5' })).toBe('Haiku 5.5');
    expect(judgeText({ kind: 'model', model: 'nowhere/unknown' })).toBe('nowhere/unknown');
  });
});
