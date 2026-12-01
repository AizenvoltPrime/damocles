import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { clampThinkingLevel, type Api, type Model } from '@earendil-works/pi-ai';
import {
  AUTOMATIC_BACKGROUND_MODELS,
  SUBCALL_THINKING,
  resolveBackgroundModel,
  resolvePickedModel,
  subCallLevel,
  subCallReasoning,
  type StructuredSubCallPurpose,
} from '../subcall-model';
import { customProviderDef } from '../provider-defs';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import type { OpenAIAuthStatus } from '../openai-auth';
import type { ModelInfo } from '../../../shared/types/settings';

/** A chat model from a catalog file pi-ai ships, keyed `<api>` then `chat:<id>`. */
function catalogModel(file: string, api: string, id: string): Model<Api> {
  const url = new URL(`../../../../node_modules/@earendil-works/pi-ai/dist/providers/data/${file}`, import.meta.url);
  const catalog = JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as Record<string, Record<string, Model<Api>>>;
  const model = catalog[api]?.[`chat:${id}`];
  if (!model) throw new Error(`${id} is not in pi-ai's ${file}`);
  return model;
}

const haiku = catalogModel('anthropic.json', 'anthropic-messages', 'claude-haiku-5-5');
const luna = catalogModel('openai.json', 'openai-responses', 'gpt-6-luna');
const deepseekPro = catalogModel('deepseek.json', 'openai-completions', 'deepseek-v4-pro');
const nonReasoning = catalogModel('openai.json', 'openai-responses', 'gpt-4.1-mini');
const sonnet = catalogModel('anthropic.json', 'anthropic-messages', 'claude-sonnet-5-5');
const deepseekFlash = catalogModel('deepseek.json', 'openai-completions', 'deepseek-flash');
const stepPreview = customProviderDef('stepfun').key.registerConfig!.models!.find((m) => m.id === 'step-5-preview') as unknown as Model<Api>;
const copilotHaiku = catalogModel('github-copilot.json', 'anthropic-messages', 'claude-haiku-5.5');
const copilotLuna = catalogModel('github-copilot.json', 'openai-responses', 'gpt-6-luna');

describe('SUBCALL_THINKING', () => {
  it('runs the title, lookup and ranking jobs with thinking off and the writing and checking jobs at low', () => {
    expect(SUBCALL_THINKING).toEqual({
      'session-title': 'off',
      'memory-query-expansion': 'off',
      'memory-rerank': 'off',
      'memory-merge': 'off',
      'memory-extract': 'low',
      'memory-profile': 'low',
      'memory-audit': 'low',
      'commit-message': 'low',
      'design-parity': 'low',
      'design-decision-conflicts': 'low',
    });
  });
});

describe('subCallReasoning with pi-ai clampThinkingLevel', () => {
  it('omits reasoning for off on Haiku 5.5 and sends low for low', () => {
    expect(subCallReasoning(clampThinkingLevel, haiku, 'off')).toBeUndefined();
    expect(subCallReasoning(clampThinkingLevel, haiku, 'low')).toBe('low');
  });

  it('sends low for off on Sonnet 5.5, which cannot disable thinking', () => {
    expect(subCallReasoning(clampThinkingLevel, sonnet, 'off')).toBe('low');
  });

  it('omits reasoning for off on GPT-6 Luna and sends low for low', () => {
    expect(subCallReasoning(clampThinkingLevel, luna, 'off')).toBeUndefined();
    expect(subCallReasoning(clampThinkingLevel, luna, 'low')).toBe('low');
  });

  it('omits reasoning on a non-reasoning model', () => {
    expect(nonReasoning.reasoning).toBe(false);
    expect(subCallReasoning(clampThinkingLevel, nonReasoning, 'low')).toBeUndefined();
  });

  it('raises low to high on DeepSeek V4 Pro, whose lowest level is high', () => {
    expect(subCallReasoning(clampThinkingLevel, deepseekPro, 'low')).toBe('high');
  });

  it('raises off to low on Step 5 Preview and keeps high', () => {
    expect(subCallReasoning(clampThinkingLevel, stepPreview, 'off')).toBe('low');
    expect(subCallReasoning(clampThinkingLevel, stepPreview, 'high')).toBe('high');
  });
});

const PURPOSES = Object.keys(SUBCALL_THINKING) as StructuredSubCallPurpose[];
const SIGNED_OUT: OpenAIAuthStatus = { apiKey: false, chatgpt: false, codex: false };
const CHATGPT: OpenAIAuthStatus = { apiKey: false, chatgpt: true, codex: false };

// The registration config names no provider; pi's registry stamps it on.
const stepfunModel = { ...stepPreview, provider: 'stepfun' } as Model<Api>;

/** A model registry holding the four Automatic candidates and Sonnet 5.5, with sign-in per provider. */
function registry(authed: readonly string[], plans: Readonly<Record<string, readonly string[]>> = {}) {
  const models = [haiku, sonnet, luna, stepfunModel, deepseekFlash, copilotHaiku, copilotLuna];
  return {
    getModel: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    hasConfiguredAuth: (provider: string) => authed.includes(provider),
    planModelIds: (provider: string) => (plans[provider] ? new Set(plans[provider]) : undefined),
  };
}

const qwen = { id: 'qwen3-32b', name: 'Qwen3 32B', api: 'openai-completions', provider: 'lmstudio', reasoning: true, input: ['text'] } as unknown as Model<Api>;
const QWEN_INFO: ModelInfo = {
  value: 'lmstudio/qwen3-32b',
  displayName: 'Qwen3 32B',
  description: '',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'high'],
  origin: { kind: 'user', provider: 'lmstudio', providerName: 'LM Studio', preset: 'lmstudio' },
  pricing: 'unpriced',
};

/** The catalog registry plus the user model `qwen`; its overlay route is open. */
function userRegistry(authed: readonly string[]) {
  const base = registry(authed);
  return {
    ...base,
    getModel: (provider: string, id: string) => (provider === qwen.provider && id === qwen.id ? qwen : base.getModel(provider, id)),
    routeRefusal: () => undefined,
  };
}

function settings(user: Record<string, unknown> = {}) {
  return createFakePlatform({ settings: { user } }).settings;
}

describe('resolveBackgroundModel', () => {
  // Existing entries stay first, so a user already on Automatic keeps the model they get.
  it('tries Haiku 5.5, GPT-6 Luna, then each key provider cheap model in declaration order', () => {
    expect(AUTOMATIC_BACKGROUND_MODELS).toEqual(['claude-haiku-5-5', 'gpt-6-luna', 'step-5-preview', 'deepseek-flash', 'MiniMax-M3.1-Flash', 'grok-4.7', 'kimi-for-coding', 'muse-spark-1.3']);
  });

  it('takes the first signed-in candidate on Automatic, and null when none is', () => {
    const pick = (authed: string[], openai: OpenAIAuthStatus) => resolveBackgroundModel(registry(authed), settings(), openai, false)?.model.id ?? null;
    expect(pick(['anthropic', 'stepfun', 'deepseek'], CHATGPT)).toBe('claude-haiku-5-5');
    expect(pick(['stepfun', 'deepseek'], CHATGPT)).toBe('gpt-6-luna');
    expect(pick(['stepfun', 'deepseek'], SIGNED_OUT)).toBe('step-5-preview');
    expect(pick(['deepseek'], SIGNED_OUT)).toBe('deepseek-flash');
    expect(pick([], SIGNED_OUT)).toBeNull();
  });

  // Damocles never chooses a GitHub Copilot model on its own: it bills the user's plan, which they picked it for.
  it('never lists or picks a GitHub Copilot model on Automatic, even when Copilot is the only sign-in', () => {
    expect(AUTOMATIC_BACKGROUND_MODELS.filter((value) => value.startsWith('github-copilot/'))).toEqual([]);
    expect(resolveBackgroundModel(registry(['github-copilot']), settings(), SIGNED_OUT, false)).toBeNull();
  });

  it('runs a picked GitHub Copilot model, which is the user\'s explicit choice', () => {
    const user = { 'damocles.background.model': 'github-copilot/gpt-6-luna' };
    expect(resolveBackgroundModel(registry(['github-copilot']), settings(user), SIGNED_OUT, false)).toEqual({ model: copilotLuna });
  });

  it('ignores a stored effort on Automatic', () => {
    expect(resolveBackgroundModel(registry(['anthropic']), settings({ 'damocles.background.effort': 'high' }), SIGNED_OUT, false)).toEqual({ model: haiku });
  });

  it('gives null for a picked model whose provider is signed out, never another provider', () => {
    const user = { 'damocles.background.model': 'step-5-preview' };
    expect(resolveBackgroundModel(registry(['anthropic', 'deepseek']), settings(user), CHATGPT, false)).toBeNull();
    expect(resolveBackgroundModel(registry(['stepfun']), settings(user), SIGNED_OUT, false)).toEqual({ model: stepfunModel });
  });

  it('gives null for a picked value outside the catalog', () => {
    expect(resolveBackgroundModel(registry(['anthropic']), settings({ 'damocles.background.model': 'claude-3-opus' }), SIGNED_OUT, false)).toBeNull();
  });

  it('reads a retired id as its successor', () => {
    const user = { 'damocles.background.model': 'step-3.7-flash', 'damocles.background.effort': 'high' };
    expect(resolveBackgroundModel(registry(['stepfun']), settings(user), SIGNED_OUT, false)).toEqual({ model: stepfunModel, effort: 'high' });
  });

  it('keeps a supported effort for a picked model and drops one the model lacks', () => {
    expect(resolveBackgroundModel(registry(['anthropic']), settings({ 'damocles.background.model': 'claude-sonnet-5-5', 'damocles.background.effort': 'high' }), SIGNED_OUT, false))
      .toEqual({ model: sonnet, effort: 'high' });
    expect(resolveBackgroundModel(registry(['stepfun']), settings({ 'damocles.background.model': 'step-5-preview', 'damocles.background.effort': 'max' }), SIGNED_OUT, false))
      .toEqual({ model: stepfunModel });
  });
});

describe('resolvePickedModel', () => {
  it('says why a picked model cannot run: outside the catalog, signed out, or outside the plan', () => {
    expect(resolvePickedModel('claude-3-opus', '', registry(['anthropic']), SIGNED_OUT, false)).toEqual({ unavailable: 'unrecognized' });
    expect(resolvePickedModel('step-5-preview', '', registry([]), SIGNED_OUT, false)).toEqual({ unavailable: 'signed-out' });
    const plan = registry(['github-copilot'], { 'github-copilot': ['claude-haiku-5.5'] });
    expect(resolvePickedModel('github-copilot/gpt-6-luna', '', plan, SIGNED_OUT, false)).toEqual({ unavailable: 'not-in-plan' });
    expect(resolvePickedModel('github-copilot/claude-haiku-5.5', '', plan, SIGNED_OUT, false)).toEqual({ model: copilotHaiku });
  });

  it('runs a user model the published list holds, with an effort it supports, and refuses one it does not hold', () => {
    const reg = userRegistry(['lmstudio']);
    expect(resolvePickedModel(QWEN_INFO.value, 'high', reg, SIGNED_OUT, false, [QWEN_INFO])).toEqual({ model: qwen, effort: 'high' });
    expect(resolvePickedModel(QWEN_INFO.value, 'max', reg, SIGNED_OUT, false, [QWEN_INFO])).toEqual({ model: qwen });
    expect(resolvePickedModel(QWEN_INFO.value, '', reg, SIGNED_OUT, false, [])).toEqual({ unavailable: 'unrecognized' });
    expect(resolvePickedModel('lmstudio/other', '', reg, SIGNED_OUT, false, [QWEN_INFO])).toEqual({ unavailable: 'unrecognized' });
  });

  it('says signed-out for a user model pi does not hold or whose route is refused', () => {
    expect(resolvePickedModel(QWEN_INFO.value, '', userRegistry([]), SIGNED_OUT, false, [QWEN_INFO])).toEqual({ unavailable: 'signed-out' });
    const refused = { ...userRegistry(['lmstudio']), routeRefusal: () => 'uncovered' as const };
    expect(resolvePickedModel(QWEN_INFO.value, '', refused, SIGNED_OUT, false, [QWEN_INFO])).toEqual({ unavailable: 'signed-out' });
  });
});

describe('a user model and Automatic', () => {
  // Automatic never picks a model the user added, even when it is the only one that can run.
  it('resolves Automatic to none with every catalog provider signed out and one user model defined', () => {
    expect(resolveBackgroundModel(userRegistry(['lmstudio']), settings(), SIGNED_OUT, false, [QWEN_INFO])).toBeNull();
  });

  it('runs the user model once Background names it', () => {
    const user = { 'damocles.background.model': QWEN_INFO.value, 'damocles.background.effort': 'low' };
    expect(resolveBackgroundModel(userRegistry(['lmstudio']), settings(user), SIGNED_OUT, false, [QWEN_INFO])).toEqual({ model: qwen, effort: 'low' });
  });
});

describe('subCallLevel', () => {
  it('runs every purpose at an explicit effort, clamped by pi', () => {
    for (const purpose of PURPOSES) {
      expect(subCallReasoning(clampThinkingLevel, sonnet, subCallLevel(purpose, 'high')), purpose).toBe('high');
      expect(subCallReasoning(clampThinkingLevel, stepPreview, subCallLevel(purpose, 'ultracode')), purpose).toBe('high');
      expect(subCallReasoning(clampThinkingLevel, deepseekFlash, subCallLevel(purpose, 'medium')), purpose).toBe('high');
    }
  });

  it('uses the per-job table, clamped, on Per job', () => {
    for (const purpose of PURPOSES) {
      expect(subCallLevel(purpose, undefined), purpose).toBe(SUBCALL_THINKING[purpose]);
      expect(subCallReasoning(clampThinkingLevel, stepPreview, subCallLevel(purpose, undefined)), purpose).toBe('low');
    }
  });
});
