import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { DEFAULT_MODELS } from '@shared/types/constants';
import type { ModelInfo } from '@shared/types/settings';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useModelIdentity } from '../useModelIdentity';

const origin = (provider: string, providerName: string): NonNullable<ModelInfo['origin']> => ({ kind: 'user', provider, providerName, preset: 'lmstudio' });
const LMSTUDIO: ModelInfo = { value: 'lmstudio/qwen3-32b', displayName: 'Qwen3 32B', description: '', origin: origin('lmstudio', 'LM Studio') };
const OLLAMA: ModelInfo = { value: 'ollama/qwen3-32b', displayName: 'Qwen3 32B', description: '', origin: origin('ollama', 'Ollama') };

beforeEach(() => {
  setActivePinia(createPinia());
  useSettingsStore().setAvailableModels([...DEFAULT_MODELS, LMSTUDIO, OLLAMA]);
});

describe('useModelIdentity', () => {
  it("names a model by its value with its provider when another provider lists a model of that name", () => {
    expect(useModelIdentity()('ollama/qwen3-32b')?.name).toBe('Qwen3 32B (Ollama)');
    expect(useModelIdentity()('lmstudio/qwen3-32b')?.name).toBe('Qwen3 32B (LM Studio)');
  });

  it('matches a value ahead of an earlier model whose label is that text', () => {
    const named: ModelInfo = { value: 'box/a', displayName: 'box/b', description: '', origin: origin('box', 'Box') };
    const target: ModelInfo = { value: 'box/b', displayName: 'B', description: '', origin: origin('box', 'Box') };
    useSettingsStore().setAvailableModels([named, target]);
    expect(useModelIdentity()('box/b')?.name).toBe('B');
  });

  it('keeps a label two listed models share as written, with no logo of either', () => {
    expect(useModelIdentity()('Qwen3 32B')).toEqual({ name: 'Qwen3 32B', logoProvider: undefined });
    expect(useModelIdentity()('Qwen3 32B (Ollama)')?.logoProvider).toBe('qwen');
  });
});
