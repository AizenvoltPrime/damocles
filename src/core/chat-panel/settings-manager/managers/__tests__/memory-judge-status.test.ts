import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createFakePlatform } from '../../../../../__mocks__/fake-platform';
import { memoryJudgeStatus } from '../memory-judge-status';
import { PiRuntime } from '../../../../pi-session/pi-runtime';
import { PI_AGENT_DIR } from '../../../../pi-session/agent-dir';
import { builtinClassifierModels } from '../../../../pi-session/classifier-model';
import type { ClassifierModelInfo } from '../../../../../shared/types/settings';

/** A runtime whose model runtime is set but which no chat has started. */
function loadedRuntime(): void {
  const runtime = PiRuntime.get();
  (runtime as unknown as { _modelRuntime: unknown })._modelRuntime = {
    settleCredentialWrites: async () => undefined,
    hasConfiguredAuth: () => false,
    getProviderAuthStatus: () => ({ configured: false }),
  };
}

function writeAuthFile(entries: Record<string, unknown>): void {
  fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
  fs.writeFileSync(path.join(PI_AGENT_DIR, 'auth.json'), JSON.stringify(entries));
}
const NO_CREDENTIALS = {
  typesafe: 'no-key', openrouter: 'no-key-or-sign-in', openai: 'no-key', 'github-copilot': 'signed-out', opencode: 'no-key', 'opencode-go': 'no-key', baseten: 'no-key', radius: 'no-key-or-sign-in',
} as const;
const CHATGPT_GRANT = { openai: { type: 'oauth', access: 'a', refresh: 'r', expires: 9_999_999_999_999 } };

describe('memory-judge status', () => {
  let SHIPPED: ClassifierModelInfo[] = [];
  beforeAll(async () => {
    SHIPPED = await builtinClassifierModels();
  });
  beforeEach(() => {
    for (const name of ['TYPESAFE_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'COPILOT_GITHUB_TOKEN', 'OPENCODE_API_KEY', 'BASETEN_API_KEY', 'RADIUS_API_KEY']) vi.stubEnv(name, '');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(path.join(PI_AGENT_DIR, 'auth.json'), { force: true });
    await PiRuntime.disposeInstance();
  });

  it('reads the judge from the stored keys before pi starts', async () => {
    const platform = createFakePlatform({ secrets: { 'damocles.explore.apiKey.openrouter': 'or-key' } });
    expect(await memoryJudgeStatus(platform)).toEqual({
      type: 'memoryJudgeStatus',
      memoryJudge: { kind: 'classifier', via: 'openrouter', id: '~typesafe/jev-latest' },
      classifierCredentials: { ...NO_CREDENTIALS, openrouter: 'ok' },
      classifierModels: SHIPPED,
    });

    await platform.secrets.store('damocles.typesafe.apiKey', 'ts-key');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'typesafe' } });

    await platform.secrets.delete('damocles.typesafe.apiKey');
    await platform.secrets.delete('damocles.explore.apiKey.openrouter');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' } });
  });

  it('counts a stored OpenRouter sign-in before pi starts', async () => {
    const platform = createFakePlatform();
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' }, classifierCredentials: { openrouter: 'no-key-or-sign-in' } });

    writeAuthFile({ openrouter: { type: 'oauth', access: 'a', refresh: 'r', expires: 9_999_999_999_999 } });
    expect(await memoryJudgeStatus(platform)).toEqual({
      type: 'memoryJudgeStatus',
      memoryJudge: { kind: 'classifier', via: 'openrouter', id: '~typesafe/jev-latest' },
      classifierCredentials: { ...NO_CREDENTIALS, openrouter: 'ok' },
      classifierModels: SHIPPED,
    });
  });

  it('counts a stored GitHub Copilot sign-in before pi starts, for the chosen Microsoft-Decision-1 only', async () => {
    const platform = createFakePlatform({ settings: { user: { 'damocles.memory.judge': 'classifier:github-copilot/microsoft-decision-1' } } });
    expect(await memoryJudgeStatus(platform)).toMatchObject({
      memoryJudge: { kind: 'none', forced: { choice: 'classifier:github-copilot/microsoft-decision-1', reason: 'signed-out' } },
      classifierCredentials: { 'github-copilot': 'signed-out' },
    });
    writeAuthFile({ 'github-copilot': { type: 'oauth', access: 'a', refresh: 'r', expires: 9_999_999_999_999 } });
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'github-copilot' }, classifierCredentials: { 'github-copilot': 'ok' } });
    await platform.settings.update('damocles.memory.judge', '', 'user');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' } });
  });

  it('counts the environment keys pi reads before pi starts', async () => {
    const platform = createFakePlatform();
    vi.stubEnv('OPENAI_API_KEY', 'sk-env');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'openai' } });
    vi.stubEnv('OPENROUTER_API_KEY', 'or-env');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'openrouter' } });
    vi.stubEnv('TYPESAFE_API_KEY', 'ts-env');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'typesafe' } });
  });

  it('names GPT-6 Luna before pi starts only while the OpenAI request credential is the API key', async () => {
    const platform = createFakePlatform({ secrets: { 'damocles.openai.apiKey': 'sk-key' } });
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'openai' }, classifierCredentials: { openai: 'ok' } });

    writeAuthFile(CHATGPT_GRANT);
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' }, classifierCredentials: { openai: 'chatgpt-active' } });

    // key-value state holds only a flag the startup migration has not moved yet
    await platform.state.global.update('damocles.openai.preferApiKey', true);
    expect(await memoryJudgeStatus(platform)).toMatchObject({ classifierCredentials: { openai: 'chatgpt-active' } });
    await platform.settings.update('damocles.openai.preferApiKey', true, 'user');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'openai' } });
  });

  it('reports a chosen classifier that cannot run as no judge before pi starts, never another classifier', async () => {
    const platform = createFakePlatform({
      secrets: { 'damocles.explore.apiKey.openrouter': 'or-key' },
      settings: { user: { 'damocles.memory.judge': 'classifier:typesafe/jev-latest' } },
    });
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'none', forced: { choice: 'classifier:typesafe/jev-latest', reason: 'no-key' } } });

    await platform.settings.update('damocles.memory.judge', 'classifier:openrouter/~typesafe/jev-latest', 'user');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'openrouter' } });

    await platform.settings.update('damocles.memory.judge', 'claude-sonnet-5-5', 'user');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' } });
  });

  it('counts a stored OpenCode key before pi starts, for a chosen OpenCode classifier only', async () => {
    const platform = createFakePlatform({
      secrets: { 'damocles.piProvider.opencode/apiKey': 'oc-key' },
      settings: { user: { 'damocles.memory.judge': 'classifier:opencode/jev-1.14' } },
    });
    expect(await memoryJudgeStatus(platform)).toMatchObject({
      memoryJudge: { kind: 'classifier', via: 'opencode', id: 'jev-1.14' },
      classifierCredentials: { opencode: 'ok', 'opencode-go': 'no-key' },
    });
    await platform.settings.update('damocles.memory.judge', 'classifier:opencode-go/jev-1.14', 'user');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'none', forced: { choice: 'classifier:opencode-go/jev-1.14', reason: 'no-key' } } });
    await platform.settings.update('damocles.memory.judge', '', 'user');
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' } });
  });

  it("reports a chosen classifier pi's shipped catalog does not list as not in the catalog before pi starts", async () => {
    const platform = createFakePlatform({
      secrets: { 'damocles.piProvider.baseten/apiKey': 'bt-key' },
      settings: { user: { 'damocles.memory.judge': 'classifier:baseten/no-such-model' } },
    });
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'none', forced: { choice: 'classifier:baseten/no-such-model', reason: 'not-in-catalog' } } });
  });

  it("lists pi's shipped classifiers as the choices before pi starts", async () => {
    const status = await memoryJudgeStatus(createFakePlatform());
    expect(status.classifierModels).toEqual(SHIPPED);
    expect(status.classifierModels).toContainEqual({ provider: 'opencode', id: 'jev-1.14', name: 'Jev 1.14' });
  });

  // the startup rewrite can fail, as on a settings.json with parse errors, and leave the earlier value stored
  it('reads an earlier classifier value as the classifier it migrates to before pi starts', async () => {
    const platform = createFakePlatform({
      secrets: { 'damocles.typesafe.apiKey': 'ts-key', 'damocles.explore.apiKey.openrouter': 'or-key' },
      settings: { user: { 'damocles.memory.judge': 'jev-openrouter' } },
    });
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'classifier', via: 'openrouter', id: '~typesafe/jev-latest' } });
  });

  it('reports a stored judge outside the catalog as unrecognized before pi starts', async () => {
    const platform = createFakePlatform({ settings: { user: { 'damocles.memory.judge': 'claude-opus-1' } } });
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'none', forced: { choice: 'claude-opus-1', reason: 'unrecognized' } } });
  });

  // pi lists the user's models only once it has loaded them, so a value of that form cannot be called unrecognized before.
  it('keeps a chosen user model judge unknown before pi starts, listed or not', async () => {
    const platform = createFakePlatform({ settings: { user: { 'damocles.memory.judge': 'lmstudio/qwen3-32b' } } });
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' } });
    vi.spyOn(PiRuntime, 'currentUserModels').mockReturnValue([{ value: 'lmstudio/qwen3-32b', displayName: 'Qwen3 32B', description: '', origin: { kind: 'user', provider: 'lmstudio', providerName: 'LM Studio' } }]);
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' } });
  });

  it('keeps the judge model unknown while pi is loaded but no chat has started it', async () => {
    const platform = createFakePlatform();
    loadedRuntime();
    expect(await memoryJudgeStatus(platform)).toMatchObject({ memoryJudge: { kind: 'unknown' } });
  });
});
