import { describe, expect, it } from 'vitest';
import { withoutIsolates } from '@shared/bidi-isolate';
import type { ModelInfo } from '@shared/types/settings';
import type { RouterModelKind } from '@shared/user-models';
import { i18n } from '@/i18n';
import { inRouterOrder, routerKindTag } from '../composer/router-model-order';

const model = (id: string, routerKind?: RouterModelKind, state?: NonNullable<ModelInfo['routerState']>['state']): ModelInfo => ({
  value: `home/${id}`,
  displayName: id,
  description: '',
  origin: { kind: 'user', provider: 'home', providerName: 'Home llama.cpp', preset: 'llamacpp' },
  ...(routerKind ? { routerKind } : {}),
  ...(state ? { routerState: { state } } : {}),
});

// pi's test/fixtures/llama-router-catalog.ts as the picker gets it
const CATALOG = [
  model('qwen3.8-27b', { type: 'preset' }, 'unloaded'),
  model('gemma-3-12b', { type: 'preset' }, 'loaded'),
  model('my-finetune', { type: 'models-dir' }, 'unloaded'),
  model('unsloth/Qwen3.8-27B-GGUF:Q4_K_M', { type: 'preset-repo', preset: 'qwen3.8-27b' }, 'unloaded'),
  model('z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M', { type: 'preset-draft', preset: 'qwen3.8-27b' }, 'unloaded'),
  model('ggml-org/gemma-3-12b-it-GGUF:Q4_K_M', { type: 'preset-repo', preset: 'gemma-3-12b' }, 'unloaded'),
  model('ggml-org/gemma-3-12b-it-GGUF:Q8_0', { type: 'preset-repo', preset: 'gemma-3-12b' }, 'unloaded'),
  model('bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M', { type: 'cache' }, 'sleeping'),
];

function tags(locale: 'en' | 'el'): (string | undefined)[] {
  i18n.global.locale.value = locale;
  try {
    return inRouterOrder(CATALOG).map((entry) => {
      const tag = routerKindTag(entry.routerKind, (key, named) => i18n.global.t(key, named ?? {}));
      return tag === undefined ? undefined : withoutIsolates(tag);
    });
  } finally {
    i18n.global.locale.value = 'en';
  }
}

describe('router model order', () => {
  it('lists loaded and sleeping models first, then presets and own files, cache entries, a preset\'s copies and its drafts, ties by id', () => {
    expect(inRouterOrder(CATALOG).map((entry) => entry.displayName)).toEqual([
      'gemma-3-12b',
      'bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M',
      'my-finetune',
      'qwen3.8-27b',
      'ggml-org/gemma-3-12b-it-GGUF:Q4_K_M',
      'ggml-org/gemma-3-12b-it-GGUF:Q8_0',
      'unsloth/Qwen3.8-27B-GGUF:Q4_K_M',
      'z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M',
    ]);
  });

  it('orders a router not asked in this run, whose models carry no state, by kind alone', () => {
    const offline = CATALOG.map(({ routerState: _state, ...rest }) => rest);
    expect(inRouterOrder(offline).map((entry) => entry.displayName).slice(0, 4)).toEqual(['gemma-3-12b', 'my-finetune', 'qwen3.8-27b', 'bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M']);
  });

  it('leaves a group without router kinds as listed, and ranks a kindless model of a router group with unknown sources', () => {
    const plain = [model('b'), model('a')];
    expect(inRouterOrder(plain).map((entry) => entry.displayName)).toEqual(['b', 'a']);
    const mixed = [model('z:Q4_K_M', { type: 'cache' }), model('hand-added'), model('a', { type: 'unknown' })];
    expect(inRouterOrder(mixed).map((entry) => entry.displayName)).toEqual(['a', 'hand-added', 'z:Q4_K_M']);
  });

  it('tags each kind in English and Greek, naming the preset isolated, and tags no model of unknown source', () => {
    expect(tags('en')).toEqual([
      'preset',
      'hf cache',
      'models dir',
      'preset',
      'hf cache · same repo as gemma-3-12b',
      'hf cache · same repo as gemma-3-12b',
      'hf cache · same repo as qwen3.8-27b',
      'hf cache · draft for qwen3.8-27b',
    ]);
    expect(tags('el')).toEqual([
      'προρύθμιση',
      'cache hf',
      'φάκελος μοντέλων',
      'προρύθμιση',
      'cache hf · ίδιο αποθετήριο με το gemma-3-12b',
      'cache hf · ίδιο αποθετήριο με το gemma-3-12b',
      'cache hf · ίδιο αποθετήριο με το qwen3.8-27b',
      'cache hf · μοντέλο προσχεδίου για το qwen3.8-27b',
    ]);
    expect(routerKindTag({ type: 'preset-repo', preset: 'א-preset' }, (key, named) => i18n.global.t(key, named ?? {}))).toBe('hf cache · same repo as \u2068א-preset\u2069');
    expect(routerKindTag({ type: 'unknown' }, (key) => key)).toBeUndefined();
    expect(routerKindTag(undefined, (key) => key)).toBeUndefined();
  });
});
