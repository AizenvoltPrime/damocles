import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SessionOptions } from '../../session-types';
import { PiSession } from '../pi-session';
import { PiRuntime } from '../pi-runtime';
import { initPiLoader } from '../pi-loader';
import { installFakePlatform } from '../../../__mocks__/fake-platform';

const ENDPOINT = 'http://127.0.0.1:9/v1';
const MODELS = {
  providers: {
    openai: {
      baseUrl: ENDPOINT,
      api: 'openai-completions',
      models: [{ id: 'gpt-6-luna', name: 'Own endpoint', reasoning: false, input: ['text'], contextWindow: 272000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    },
  },
};

/** pi's models.json is read when a chat starts, so a provider entry written while the engine runs reaches the next chat. */
describe("a chat's start and pi's models.json", () => {
  const made: string[] = [];
  const sessions: PiSession[] = [];

  const tempDir = (prefix: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };

  const chat = (platform: SessionOptions['platform'], cwd: string, model = 'gpt-6-luna', onModelChange?: SessionOptions['onModelChange']): PiSession => {
    const session = new PiSession({
      cwd,
      settingsFolder: undefined,
      projectScope: true,
      platform,
      model,
      ...(onModelChange ? { onModelChange } : {}),
      permissionHandler: { getPermissionMode: () => 'default', turnPermissionMode: () => 'default', setPermissionRequiredNotifier: () => {}, setPlanContentResolver: () => {}, setPendingPromptsListener: () => {}, setPromptOwnerResolver: () => {}, pendingPrompts: () => [], endScreenshotGrantUnless: () => {} } as unknown as SessionOptions['permissionHandler'],
      onMessage: () => {},
      resolveThinking: () => ({ thinkingDisabled: false, effort: null }),
    });
    sessions.push(session);
    return session;
  };

  const modelOf = (session: PiSession): unknown => (session as unknown as { runtime: { session: { model: unknown } } | null }).runtime?.session.model;

  beforeAll(async () => {
    if (!(await initPiLoader())) throw new Error('pi failed to load');
  }, 60_000);

  afterEach(async () => {
    for (const session of sessions.splice(0)) await session.dispose();
    await PiRuntime.disposeInstance();
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs a chat started after models.json named an endpoint on that endpoint, in a folder another chat already runs in', async () => {
    const platform = installFakePlatform();
    const workspace = tempDir('damocles-models-ws-');
    const agentDir = tempDir('damocles-models-agent-');
    PiRuntime.get(agentDir);

    const first = chat(platform, workspace);
    await first.initializeEarly();
    expect(modelOf(first)).toMatchObject({ provider: 'openai', id: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1' });

    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify(MODELS));
    const second = chat(platform, workspace);
    await second.initializeEarly();
    expect(modelOf(second)).toMatchObject({ provider: 'openai', id: 'gpt-6-luna', baseUrl: ENDPOINT, api: 'openai-completions', reasoning: false });
    expect(PiRuntime.get().folders()).toHaveLength(1);
  }, 60_000);

  // a keyless local server, so its models run with no sign-in
  const local = (baseUrl: string): object => ({
    providers: {
      llamacpp: {
        baseUrl,
        api: 'openai-completions',
        apiKey: 'none',
        models: ['m1', 'm2'].map((id) => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
      },
    },
  });

  const piOf = (session: PiSession): { model: unknown; setModel: (model: unknown) => Promise<void>; prompt: (...args: unknown[]) => Promise<void> } =>
    (session as unknown as { runtime: { session: { model: unknown; setModel: (model: unknown) => Promise<void>; prompt: (...args: unknown[]) => Promise<void> } } }).runtime.session;
  const desiredOf = (session: PiSession): unknown => (session as unknown as { desiredModel: unknown }).desiredModel;
  const unchosen = (): boolean => true;

  const emptyChat = async (model = 'llamacpp/m1', onModelChange?: SessionOptions['onModelChange']): Promise<{ chat: PiSession; agentDir: string; write: (models: object) => void }> => {
    const platform = installFakePlatform();
    const workspace = tempDir('damocles-models-ws-');
    const agentDir = tempDir('damocles-models-agent-');
    const write = (models: object): void => fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify(models));
    write(local('http://127.0.0.1:9/v1'));
    PiRuntime.get(agentDir);
    const empty = chat(platform, workspace, model, onModelChange);
    await empty.initializeEarly();
    return { chat: empty, agentDir, write };
  };

  // a definition that cannot run: its key names a variable nothing sets
  const keyless = (baseUrl: string): object => {
    const models = local(baseUrl) as { providers: { llamacpp: Record<string, unknown> } };
    return { providers: { llamacpp: { ...models.providers.llamacpp, apiKey: '$DAMOCLES_TEST_UNSET_KEY' } } };
  };

  it('gives an empty chat the model a chat started now would get: the default it is given, on the model definitions read again', async () => {
    const published: Array<{ model: string; committed: boolean }> = [];
    const { chat: empty, write } = await emptyChat('llamacpp/m1', (model, _window, committed) => void published.push({ model, committed }));
    expect(modelOf(empty)).toMatchObject({ provider: 'llamacpp', id: 'm1', baseUrl: 'http://127.0.0.1:9/v1' });

    write(local('http://127.0.0.1:8/v1'));
    published.length = 0;
    expect(await empty.takeNewChatModel('llamacpp/m2', unchosen)).toBe(true);

    expect(modelOf(empty)).toMatchObject({ provider: 'llamacpp', id: 'm2', baseUrl: 'http://127.0.0.1:8/v1' });
    expect(empty.currentModel).toBe('llamacpp/m2');
    expect(published.at(-1)).toEqual({ model: 'llamacpp/m2', committed: true });
  }, 60_000);

  it('hands pi the same model on a new address, and leaves pi alone when it already runs that definition', async () => {
    const { chat: empty, write } = await emptyChat();
    const setModel = vi.spyOn(piOf(empty), 'setModel');

    expect(await empty.takeNewChatModel('llamacpp/m1', unchosen)).toBe(true);
    expect(setModel).not.toHaveBeenCalled();

    write(local('http://127.0.0.1:8/v1'));
    expect(await empty.takeNewChatModel('llamacpp/m1', unchosen)).toBe(true);
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(modelOf(empty)).toMatchObject({ provider: 'llamacpp', id: 'm1', baseUrl: 'http://127.0.0.1:8/v1' });
  }, 60_000);

  it('hands pi the definition read again once a model the take could not run can run, at the adoption', async () => {
    const { chat: empty, write } = await emptyChat();
    write(keyless('http://127.0.0.1:8/v1'));
    expect(await empty.takeNewChatModel('llamacpp/m1', unchosen)).toBe(true);
    expect(desiredOf(empty)).toBeUndefined();
    expect(modelOf(empty)).toMatchObject({ baseUrl: 'http://127.0.0.1:9/v1' });

    write(local('http://127.0.0.1:8/v1'));
    await PiRuntime.get().reloadChangedModelsConfig();
    await empty.setModel('llamacpp/m1');
    expect(modelOf(empty)).toMatchObject({ provider: 'llamacpp', id: 'm1', baseUrl: 'http://127.0.0.1:8/v1' });
  }, 60_000);

  it('falls back from a factory default that cannot run to a signed-in model, which it commits', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_OAUTH_TOKEN', '');
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-test-only');
    try {
      const published: Array<{ model: string; committed: boolean }> = [];
      const { chat: empty } = await emptyChat('llamacpp/m1', (model, _window, committed) => void published.push({ model, committed }));
      published.length = 0;
      expect(await empty.takeNewChatModel(undefined, unchosen)).toBe(true);
      expect(empty.currentModel).toBe('deepseek-v4-pro');
      expect(modelOf(empty)).toMatchObject({ provider: 'deepseek', id: 'deepseek-v4-pro' });
      expect(published.at(-1)).toEqual({ model: 'deepseek-v4-pro', committed: true });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('keeps the model a rejection left pi on, and runs none when pi kept the one it had', async () => {
    const { chat: empty, write } = await emptyChat();
    const pi = piOf(empty);
    const setModel = pi.setModel.bind(pi);
    write(local('http://127.0.0.1:8/v1'));
    // a model_select hook that throws rejects after pi adopted the model
    vi.spyOn(pi, 'setModel').mockImplementationOnce(async (model) => {
      await setModel(model);
      throw new Error('a model_select hook failed');
    });
    expect(await empty.takeNewChatModel('llamacpp/m2', unchosen)).toBe(true);
    expect(modelOf(empty)).toMatchObject({ id: 'm2', baseUrl: 'http://127.0.0.1:8/v1' });
    expect(desiredOf(empty)).toBe(modelOf(empty));

    // pi's own auth check rejects before it adopts anything
    vi.spyOn(pi, 'setModel').mockRejectedValueOnce(new Error('No API key for llamacpp/m1'));
    expect(await empty.takeNewChatModel('llamacpp/m1', unchosen)).toBe(true);
    expect(modelOf(empty)).toMatchObject({ id: 'm2' });
    expect(empty.currentModel).toBe('llamacpp/m1');
    expect(desiredOf(empty)).toBeUndefined();
  }, 60_000);

  it('refuses a chat whose pick was requested before the take, which then stays the chat\'s model', async () => {
    const { chat: empty } = await emptyChat();
    const picked = empty.setModel('llamacpp/m2');
    const claim = vi.fn(() => empty.currentModel === 'llamacpp/m1');
    expect(await empty.takeNewChatModel('llamacpp/m1', claim)).toBe(false);
    await picked;
    expect(claim).toHaveBeenCalledTimes(1);
    expect(empty.currentModel).toBe('llamacpp/m2');
    expect(modelOf(empty)).toMatchObject({ id: 'm2' });
  }, 60_000);

  it('refuses a chat holding an OpenAI pick that waits for a sign-in, which it keeps', async () => {
    const { chat: empty } = await emptyChat();
    const held = empty as unknown as { pendingOpenAIPick: string | null };
    held.pendingOpenAIPick = 'gpt-6.2-sol';
    const claim = vi.fn(unchosen);
    expect(await empty.takeNewChatModel('llamacpp/m2', claim)).toBe(false);
    expect(claim).not.toHaveBeenCalled();
    expect(held.pendingOpenAIPick).toBe('gpt-6.2-sol');
    expect(empty.currentModel).toBe('llamacpp/m1');
  }, 60_000);

  it('applies a pick requested after the take once the take landed, so the pick is the model the chat runs', async () => {
    const { chat: empty } = await emptyChat();
    const taken = empty.takeNewChatModel('llamacpp/m2', unchosen);
    const picked = empty.setModel('llamacpp/m1');
    expect(await taken).toBe(true);
    await picked;
    expect(empty.currentModel).toBe('llamacpp/m1');
    expect(modelOf(empty)).toMatchObject({ id: 'm1' });
  }, 60_000);

  it('runs a prompt sent while pi applies the taken model on that model', async () => {
    const { chat: empty, write } = await emptyChat();
    const pi = piOf(empty);
    const setModel = pi.setModel.bind(pi);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let applying!: () => void;
    const started = new Promise<void>((resolve) => { applying = resolve; });
    vi.spyOn(pi, 'setModel').mockImplementationOnce(async (model) => {
      applying();
      await held;
      await setModel(model);
    });
    const prompted: unknown[] = [];
    vi.spyOn(pi, 'prompt').mockImplementation(async () => { prompted.push(pi.model); });
    write(local('http://127.0.0.1:8/v1'));

    const taken = empty.takeNewChatModel('llamacpp/m2', unchosen);
    await started;
    const sent = empty.sendMessage('hello', undefined, 'c1', { content: 'hello' });
    release();
    expect(await taken).toBe(true);
    await sent;
    expect(prompted).toHaveLength(1);
    expect(prompted[0]).toMatchObject({ id: 'm2', baseUrl: 'http://127.0.0.1:8/v1' });
  }, 60_000);

  it('answers false for a chat disposed while pi applied the taken model', async () => {
    const { chat: empty, write } = await emptyChat();
    const pi = piOf(empty);
    const setModel = pi.setModel.bind(pi);
    let applying!: () => void;
    const started = new Promise<void>((resolve) => { applying = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(pi, 'setModel').mockImplementationOnce(async (model) => {
      applying();
      await held;
      await setModel(model);
    });
    write(local('http://127.0.0.1:8/v1'));
    const taken = empty.takeNewChatModel('llamacpp/m2', unchosen);
    await started;
    const disposed = empty.dispose();
    release();
    expect(await taken).toBe(false);
    await disposed;
  }, 60_000);

  it('waits for a session replacement requested before it and gives the replacement the model', async () => {
    const { chat: empty, write } = await emptyChat();
    const before = piOf(empty);
    write(local('http://127.0.0.1:8/v1'));
    empty.reset();
    expect(await empty.takeNewChatModel('llamacpp/m2', unchosen)).toBe(true);
    expect(piOf(empty)).not.toBe(before);
    expect(modelOf(empty)).toMatchObject({ id: 'm2', baseUrl: 'http://127.0.0.1:8/v1' });
  }, 60_000);

  it('leaves a chat with a conversation on its model', async () => {
    const { chat: busy, write } = await emptyChat();
    vi.spyOn(busy, 'hasConversation').mockReturnValue(true);

    write(local('http://127.0.0.1:8/v1'));
    expect(await busy.takeNewChatModel('llamacpp/m2', unchosen)).toBe(false);

    expect(modelOf(busy)).toMatchObject({ provider: 'llamacpp', id: 'm1', baseUrl: 'http://127.0.0.1:9/v1' });
    expect(busy.currentModel).toBe('llamacpp/m1');
  }, 60_000);

  it('relays to hosts the definitions models.json holds when asked, before its watch applied them', async () => {
    installFakePlatform();
    const agentDir = tempDir('damocles-models-agent-');
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    expect((await runtime.clientModelsSource()).definitions.map((definition) => definition.id)).not.toContain('llamacpp');

    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify(local('https://lab.example.com/v1')));
    expect((await runtime.clientModelsSource()).definitions.map((definition) => definition.id)).toContain('llamacpp');
  }, 60_000);

  it('runs the user models step for hosts only when models.json changed the snapshot', async () => {
    installFakePlatform();
    const agentDir = tempDir('damocles-models-agent-');
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    const step = vi.spyOn(runtime as unknown as { _userModelsApplied: () => Promise<void> }, '_userModelsApplied');

    await runtime.clientModelsSource();
    expect(step).not.toHaveBeenCalled();

    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify(local('https://lab.example.com/v1')));
    await runtime.clientModelsSource();
    expect(step).toHaveBeenCalledTimes(1);
  }, 60_000);

  // a models.json extra under `stepfun` names no API or address, which only Damocles' native base provider supplies
  it('composes a StepFun extra models.json holds on Damocles\' StepFun, keeping Step 5 Preview', async () => {
    installFakePlatform();
    const agentDir = tempDir('damocles-models-agent-');
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { stepfun: { models: [{ id: 'step-x', reasoning: true }] } } }));
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    expect(runtime.modelRuntime!.getModels('stepfun').map((model) => [model.id, model.api, model.baseUrl])).toEqual([
      ['step-5-preview', 'anthropic-messages', 'https://api.stepfun.ai/step_plan'],
      ['step-x', 'anthropic-messages', 'https://api.stepfun.ai/step_plan'],
    ]);
  }, 60_000);

  it('marks Step 5 Preview routed through a StepFun gateway models.json gives, and sends its request there', async () => {
    installFakePlatform();
    const agentDir = tempDir('damocles-models-agent-');
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { stepfun: { baseUrl: 'https://gw.example.com/stepfun' } } }));
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    expect(runtime.supportedModels().find((info) => info.value === 'step-5-preview')?.routedThrough).toBe('gw.example.com:443');
    await runtime.modelRuntime!.setRuntimeApiKey('stepfun', 'sk-step');
    const urls: string[] = [];
    const fetch = (async (url: string | URL | Request) => {
      urls.push(url instanceof Request ? url.url : String(url));
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    const model = runtime.modelRuntime!.getModel('stepfun', 'step-5-preview')!;
    await runtime.modelRuntime!.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { fetch, maxRetries: 0 } as never).result();
    expect(urls).toEqual(['https://gw.example.com/stepfun/v1/messages?beta=true']);
  }, 60_000);

  // pi loads an empty config when models.json fails to parse, which would drop every provider mid-edit.
  it('keeps the providers of the last valid models.json when an edit breaks its syntax', async () => {
    const platform = installFakePlatform();
    const workspace = tempDir('damocles-models-ws-');
    const agentDir = tempDir('damocles-models-agent-');
    const withLocal = {
      providers: {
        ...MODELS.providers,
        lmstudio: {
          baseUrl: 'http://127.0.0.1:9/v1',
          api: 'openai-completions',
          apiKey: 'lm-studio',
          models: [{ id: 'qwen3-32b', name: 'Qwen3 32B', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        },
      },
    };
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify(withLocal, null, 2));
    PiRuntime.get(agentDir);

    const first = chat(platform, workspace);
    await first.initializeEarly();
    expect(modelOf(first)).toMatchObject({ provider: 'openai', id: 'gpt-6-luna', baseUrl: ENDPOINT });
    expect(PiRuntime.get().modelRuntime?.getModel('lmstudio', 'qwen3-32b')).toMatchObject({ name: 'Qwen3 32B' });

    fs.writeFileSync(path.join(agentDir, 'models.json'), '{\n  "providers": {\n    "lmstudio": {\n      "baseUrl": "http://127.0.0.1:9/v1",\n');
    const second = chat(platform, workspace);
    await second.initializeEarly();
    expect(modelOf(second)).toMatchObject({ provider: 'openai', id: 'gpt-6-luna', baseUrl: ENDPOINT });
    expect(PiRuntime.get().modelRuntime?.getModel('lmstudio', 'qwen3-32b')).toMatchObject({ name: 'Qwen3 32B', baseUrl: 'http://127.0.0.1:9/v1' });
  }, 60_000);
});
