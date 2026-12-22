import { describe, expect, it } from 'vitest';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { DEFAULT_MODELS } from '../../../../shared/types/constants';
import type { ModelInfo } from '../../../../shared/types/settings';
import { resolvePiModel, type ModelLookup } from '../../pi-models';
import { earlierModelRuns } from '../model-runs';

const entry = (value: Record<string, unknown>): SessionEntry => value as unknown as SessionEntry;
const modelChange = (provider: string, modelId: string) => entry({ type: 'model_change', provider, modelId });
const user = () => entry({ type: 'message', message: { role: 'user', content: 'hi' } });
const reply = (provider: string, model: string, stopReason = 'stop') =>
  entry({ type: 'message', message: { role: 'assistant', provider, model, stopReason, content: [] } });

const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const ADDED = 'anthropic/claude-opus-5-6';
const addedReply = () => reply('anthropic', 'claude-opus-5-6');
const listed = (value: string): ModelInfo => ({ value, displayName: value.toUpperCase(), description: '' });

describe("the models that wrote a branch's replies before its latest switch", () => {
  it('no switch gives no earlier runs', () => {
    expect(earlierModelRuns([], SONNET)).toEqual([]);
    expect(earlierModelRuns([user(), reply('anthropic', SONNET), user(), reply('anthropic', SONNET)], SONNET)).toEqual([]);
  });

  it("Sonnet then Haiku names Sonnet, before and after Haiku's reply", () => {
    const beforeHaiku = [user(), reply('anthropic', SONNET), modelChange('anthropic', HAIKU), user()];

    expect(earlierModelRuns(beforeHaiku, HAIKU)).toEqual([SONNET]);
    expect(earlierModelRuns([...beforeHaiku, reply('anthropic', HAIKU), user(), reply('anthropic', HAIKU)], HAIKU)).toEqual([SONNET]);
  });

  it('a switch away and back before any prompt gives none', () => {
    const branch = [user(), reply('anthropic', SONNET), modelChange('anthropic', HAIKU), modelChange('anthropic', SONNET), user()];

    expect(earlierModelRuns(branch, SONNET)).toEqual([]);
  });

  it('a return to a model after another replied names both, oldest first', () => {
    const branch = [user(), reply('anthropic', SONNET), user(), reply('anthropic', HAIKU), modelChange('anthropic', SONNET), user()];

    expect(earlierModelRuns(branch, SONNET)).toEqual([SONNET, HAIKU]);
    expect(earlierModelRuns([...branch, reply('anthropic', SONNET)], SONNET)).toEqual([SONNET, HAIKU]);
  });

  // pi-ai drops an errored or aborted assistant message from the next request, so the model never reads it.
  it('errored and aborted replies are no runs', () => {
    const branch = [user(), reply('anthropic', SONNET), user(), reply('anthropic', HAIKU, 'error'), user(), reply('anthropic', HAIKU, 'aborted'), user(), reply('anthropic', SONNET)];

    expect(earlierModelRuns(branch, HAIKU)).toEqual([SONNET]);
    expect(earlierModelRuns(branch, SONNET)).toEqual([]);
  });

  it('an OpenAI model on its key and on the ChatGPT sign-in is one run', () => {
    const branch = [user(), reply('anthropic', SONNET), user(), reply('openai', 'gpt-6.1-sol'), user(), reply('openai-codex', 'gpt-6.1-sol')];

    expect(earlierModelRuns(branch, HAIKU)).toEqual([SONNET, 'gpt-6.1-sol']);
  });

  it('a model outside the catalog is named by its pi id', () => {
    expect(earlierModelRuns([user(), reply('ollama', 'llama-local')], HAIKU)).toEqual(['llama-local']);
  });

  it.each([
    { on: 'a built-in provider', current: ADDED, own: addedReply },
    { on: "the user's own provider", current: 'ollama/llama-local', own: () => reply('ollama', 'llama-local') },
  ])("an added model on $on gives no earlier runs for its own replies, and keeps the switch to it", ({ current, own }) => {
    for (const userModels of [[], [listed(current)]]) {
      expect(earlierModelRuns([user(), own(), user(), own(), user(), own()], current, userModels)).toEqual([]);

      const beforeOwn = [user(), reply('anthropic', SONNET), user()];
      expect(earlierModelRuns(beforeOwn, current, userModels)).toEqual([SONNET]);
      expect(earlierModelRuns([...beforeOwn, own(), user(), own()], current, userModels)).toEqual([SONNET]);
    }
  });

  it('a switch from an added model names it by its value while the user lists it, else by its pi id', () => {
    const branch = [user(), addedReply(), user(), addedReply(), modelChange('anthropic', SONNET), user()];

    for (const after of [branch, [...branch, reply('anthropic', SONNET), user()]]) {
      expect(earlierModelRuns(after, SONNET, [listed(ADDED)])).toEqual([ADDED]);
      expect(earlierModelRuns(after, SONNET)).toEqual(['claude-opus-5-6']);
    }
  });

  it('one model id under two providers is two models', () => {
    const before = [user(), reply('lmstudio', 'llama-local'), user()];
    const after = [...before, reply('ollama', 'llama-local'), user()];

    for (const branch of [before, after]) {
      expect(earlierModelRuns(branch, 'ollama/llama-local', [listed('lmstudio/llama-local'), listed('ollama/llama-local')])).toEqual(['lmstudio/llama-local']);
      expect(earlierModelRuns(branch, 'ollama/llama-local')).toEqual(['llama-local']);
    }
    expect(earlierModelRuns([user(), reply('openrouter', SONNET), user()], SONNET)).toEqual([SONNET]);
  });

  // `keyOfModelValue` must read a value as `resolvePiModel` does, whichever OpenAI credential serves it.
  it.each([
    ...DEFAULT_MODELS.map((info) => info.value),
    ADDED,
    'anthropic/claude-opus-5-5',
    'openai/gpt-next',
    'openai/gpt-6.2-astra',
    'github-copilot/gemini-4-argon',
    'openrouter/meta/llama-4',
    'claude-opus-4-8',
  ])('the replies pi records for %s are its own', (value) => {
    const anyModel = { getModel: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true, planModelIds: () => undefined, routeRefusal: () => undefined } as unknown as ModelLookup;
    for (const openai of [{ apiKey: true, chatgpt: false, codex: false }, { apiKey: false, chatgpt: false, codex: true }]) {
      const model = resolvePiModel(value, anyModel, openai).model!;
      expect(earlierModelRuns([user(), reply(model.provider, model.id), user()], value)).toEqual([]);
    }
  });

  // pi's `getBranch()` still lists the entries a compaction summarized.
  it('compaction entries change nothing', () => {
    const before = [user(), reply('anthropic', SONNET), user(), reply('anthropic', HAIKU)];
    const compaction = entry({ type: 'compaction', summary: 'earlier work', firstKeptEntryId: 'e4', tokensBefore: 90_000 });

    expect(earlierModelRuns([...before.slice(0, 2), compaction, ...before.slice(2)], HAIKU)).toEqual(earlierModelRuns(before, HAIKU));
    expect(earlierModelRuns([...before, compaction], HAIKU)).toEqual([SONNET]);
  });

  // A session file is untrusted input.
  it('malformed entries are skipped', () => {
    const malformed = [
      entry({}),
      entry({ type: 'message' }),
      entry({ type: 'message', message: null }),
      entry({ type: 'message', message: { role: 'assistant', provider: 7, model: HAIKU } }),
      entry({ type: 'message', message: { role: 'assistant', provider: 'anthropic' } }),
      entry({ type: 'custom_message', message: { role: 'assistant', provider: 'anthropic', model: HAIKU } }),
    ];

    expect(earlierModelRuns([user(), reply('anthropic', SONNET), ...malformed, modelChange('anthropic', 'claude-opus-5-5')], 'claude-opus-5-5')).toEqual([SONNET]);
  });
});
