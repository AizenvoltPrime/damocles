import { describe, expect, it } from 'vitest';
import { DEFAULT_MODELS } from '@shared/types/constants';
import type { ModelInfo } from '@shared/types/settings';
import { isolated } from '@shared/bidi-isolate';
import { modelOptions, supportsEffort, userModelUnavailableText } from '../model-options';

const t = (key: string): string => key;
const SONNET = DEFAULT_MODELS.find((model) => model.value === 'claude-sonnet-5-5')!;
const QWEN: ModelInfo = {
  value: 'lmstudio/qwen3-32b',
  displayName: 'Qwen3 32B',
  description: '',
  supportedEffortLevels: ['low', 'high'],
  origin: { kind: 'user', provider: 'lmstudio', providerName: 'LM Studio', preset: 'lmstudio' },
  pricing: 'unpriced',
};
const GEMMA: ModelInfo = { ...QWEN, value: 'lmstudio/gemma-3-12b', displayName: 'Gemma 3 12B', toolCalling: 'no', pricing: 'priced' };
const OTHER: ModelInfo = { ...QWEN, value: 'box/llm', displayName: 'llm', origin: { kind: 'user', provider: 'box', providerName: 'Box', preset: 'other' } };

describe('modelOptions', () => {
  it('groups a catalog model under its vendor and a user model under its provider, each with its logo', () => {
    const [sonnet, qwen, other] = modelOptions([SONNET, QWEN, OTHER], t);
    expect(sonnet).toEqual({ value: 'claude-sonnet-5-5', label: 'Sonnet 5.5', group: { key: 'provider:anthropic', label: 'Anthropic', logo: 'anthropic' }, logo: 'anthropic' });
    expect(qwen).toMatchObject({ value: 'lmstudio/qwen3-32b', label: 'Qwen3 32B', group: { key: 'provider:lmstudio', label: 'LM Studio', logo: 'lmstudio' }, logo: 'qwen' });
    // an "Other address" endpoint shows the generic icon
    expect(other).toMatchObject({ group: { key: 'provider:box', label: 'Box', logo: undefined } });
    expect(other).not.toHaveProperty('logo');
  });

  it("puts a user model of a built-in provider in that provider's one group, whatever its origin", () => {
    const kimi = DEFAULT_MODELS.find((model) => model.piProvider === 'kimi-coding')!;
    const extra: ModelInfo = { value: 'kimi-coding/kimi-k3-preview', displayName: 'Kimi K3 Preview', description: '', origin: { kind: 'user', provider: 'kimi-coding', providerName: 'Kimi Code' }, unavailable: { reason: 'add-to-host' } };
    const listed: ModelInfo = { ...extra, value: 'kimi-coding/kimi-k3-host', displayName: 'Kimi K3 Host', origin: { kind: 'host', provider: 'kimi-coding', providerName: 'Kimi Code' } };
    expect(new Set(modelOptions([kimi, extra, listed], t).map((option) => option.group!.key))).toEqual(new Set(['provider:kimi-coding']));
  });

  it('marks an unpriced model and a chat-only one, which stays selectable', () => {
    const [qwen, gemma] = modelOptions([QWEN, GEMMA], t);
    expect(qwen!.tags).toEqual([{ text: 'settingsModal.models.endpoint.unpriced', title: 'settingsModal.models.endpoint.unpricedTitle' }]);
    expect(qwen).not.toHaveProperty('note');
    expect(gemma).not.toHaveProperty('tags');
    expect(gemma!.note).toEqual({ text: 'composer.chatOnly', title: 'settingsModal.models.endpoint.chatOnlyNote' });
    expect(gemma).not.toHaveProperty('disabled');
  });

  it('lists a model the caller names a reason for disabled, with that reason', () => {
    const [qwen] = modelOptions([QWEN], t, () => 'gpu-box is not connected');
    expect(qwen).toMatchObject({ disabled: true, hint: 'gpu-box is not connected', tags: [{ text: 'settingsModal.models.endpoint.unpriced' }] });
  });

  it("names a user model with its provider when another listed model has its name, and leaves a lone one's name plain", () => {
    const ollama: ModelInfo = { ...QWEN, value: 'ollama/qwen3-32b', origin: { kind: 'user', provider: 'ollama', providerName: 'Ollama' } };
    expect(modelOptions([SONNET, QWEN, ollama, GEMMA], t).map((option) => option.label)).toEqual(['Sonnet 5.5', 'Qwen3 32B (LM Studio)', 'Qwen3 32B (Ollama)', 'Gemma 3 12B']);
  });

  it("marks a pi package's group, which shows the puzzle where it has no logo", () => {
    const packaged: ModelInfo = { ...QWEN, value: 'acme/one', origin: { kind: 'extension', provider: 'acme', providerName: 'Acme', packageName: 'pi-acme' } };
    expect(modelOptions([packaged], t)[0]!.group).toEqual({ key: 'provider:acme', label: 'Acme', logo: undefined, extension: true });
  });
});

describe('userModelUnavailableText', () => {
  const named = (key: string, args?: Record<string, unknown>): string => `${key}${args ? JSON.stringify(args) : ''}`;
  const te = (): boolean => true;

  it("isolates each name it puts in the sentence, and stands in the chat's host for a detail without one", () => {
    const offline: ModelInfo = { ...QWEN, unavailable: { reason: 'endpoint-host-offline' }, unavailableDetail: {} };
    const text = userModelUnavailableText(offline, named, te, 'gpu-box');
    expect(text.startsWith('settings.userModelUnavailable.endpointHostOffline')).toBe(true);
    expect(text).toContain(isolated('gpu-box'));
    expect(text).toContain(isolated('lmstudio'));
  });

  it('shows the generic line for a reason this build does not know', () => {
    const unknown = { ...QWEN, unavailable: { reason: 'from-the-future' } } as unknown as ModelInfo;
    expect(userModelUnavailableText(unknown, named, te)).toBe('settings.modelLoopbackEndpointHere');
  });
});

describe('supportsEffort', () => {
  it('reads the effort levels of a listed model, a user model included', () => {
    expect(supportsEffort(QWEN.value, 'high', [SONNET, QWEN])).toBe(true);
    expect(supportsEffort(QWEN.value, 'xhigh', [SONNET, QWEN])).toBe(false);
    expect(supportsEffort(QWEN.value, 'high', [SONNET])).toBe(false);
    expect(supportsEffort('', 'high', [SONNET, QWEN])).toBe(false);
  });
});
