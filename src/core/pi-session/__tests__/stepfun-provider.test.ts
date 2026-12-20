import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createProvider, type Api, type Credential, type CredentialStore, type Model } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { STEPFUN_THINKING_LEVEL_MAP, type BuiltinModelsChange } from '../../../shared/user-models';
import { builtinChangeErrors } from '../user-models/builtin-models';
import { UserModelsStore } from '../user-models/definitions-store';
import { ownRegistration, packageSendsProvider, trackPackageRegistrations } from '../package-registrations';
import { STEPFUN_BASE_URL, STEPFUN_MODELS, STEPFUN_PROVIDER_ID, stepfunProvider } from '../stepfun-provider';

interface Recorded {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const recorded: Recorded[] = [];
let server: http.Server;
let origin = '';
const dirs: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      recorded.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> });
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"recorded"}}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  recorded.length = 0;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const parts = { createProvider, anthropicMessagesApi: () => anthropicMessagesApi() };

function agentDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-stepfun-')));
  dirs.push(dir);
  return dir;
}

const store = (dir: string) => new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => ['anthropic-messages', 'openai-completions'] });

/** A runtime on `dir`'s applied snapshot with Damocles' StepFun installed, as `PiRuntime` installs it. */
async function stepfunRuntime(dir: string, credentials?: CredentialStore) {
  const runtime = await ModelRuntime.create({
    ...(credentials ? { credentials } : { authPath: path.join(dir, 'auth.json') }),
    modelsPath: path.join(dir, 'models.applied.json'),
    modelsStorePath: path.join(dir, 'models-store.json'),
  });
  const registrations = trackPackageRegistrations(runtime, () => undefined);
  runtime.registerNativeProvider(ownRegistration(stepfunProvider(parts)));
  await runtime.refresh({ allowNetwork: false });
  return { runtime, registrations };
}

// sends pi's StepFun address to the recording server, so every byte of the request crosses a real socket
const toServer = (async (url: string | URL | Request, init?: RequestInit) =>
  fetch(String(url instanceof Request ? url.url : url).replace(new URL(STEPFUN_BASE_URL).origin, origin), init)) as typeof fetch;

async function send(runtime: ModelRuntime, model: Model<Api>, viaServer = true): Promise<Recorded> {
  const before = recorded.length;
  await runtime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { ...(viaServer ? { fetch: toServer } : {}), maxRetries: 0, reasoning: 'medium' } as never).result();
  expect(recorded.length).toBe(before + 1);
  return recorded[before]!;
}

function expectBearerAndAdaptive(request: Recorded, key: string): void {
  expect(request.headers['authorization']).toBe(`Bearer ${key}`);
  expect(request.headers['x-api-key']).toBeUndefined();
  expect(request.body['thinking']).toMatchObject({ type: 'adaptive' });
  expect(request.body['output_config']).toEqual({ effort: 'medium' });
}

const saveExtra = (dir: string, change: BuiltinModelsChange) =>
  store(dir).changeBuiltin(STEPFUN_PROVIDER_ID, change, (extraIds) =>
    builtinChangeErrors(change, { supports: { extras: true, overrides: true, route: true }, listedIds: new Set(['step-5-preview']), extraIds }));

describe('STEPFUN_MODELS', () => {
  // step_plan rejects the token-budget `thinking.budget_tokens` shape, and StepFun cannot turn thinking off
  it('lists Step 5 Preview with adaptive thinking at low, medium and high only, at the step-plan address', () => {
    expect(STEPFUN_MODELS).toEqual([
      expect.objectContaining({
        id: 'step-5-preview',
        name: 'StepFun Step 5 Preview',
        api: 'anthropic-messages',
        provider: 'stepfun',
        baseUrl: 'https://api.stepfun.ai/step_plan',
        reasoning: true,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 64_000,
        compat: { forceAdaptiveThinking: true },
        thinkingLevelMap: { off: null, minimal: null, xhigh: null, max: null },
      }),
    ]);
  });
});

describe('Damocles\' StepFun on a real pi ModelRuntime', () => {
  it('lists Step 5 Preview with no key, unconfigured', async () => {
    const { runtime } = await stepfunRuntime(agentDir());
    expect(runtime.getModels(STEPFUN_PROVIDER_ID).map((model) => model.id)).toEqual(['step-5-preview']);
    expect(runtime.getModel(STEPFUN_PROVIDER_ID, 'step-5-preview')).toMatchObject({ api: 'anthropic-messages', baseUrl: STEPFUN_BASE_URL, thinkingLevelMap: STEPFUN_THINKING_LEVEL_MAP });
    expect(runtime.hasConfiguredAuth(STEPFUN_PROVIDER_ID)).toBe(false);
  });

  it('sends a runtime key as Bearer alone, with adaptive effort, and configures auth while the key is set', async () => {
    const { runtime } = await stepfunRuntime(agentDir());
    await runtime.setRuntimeApiKey(STEPFUN_PROVIDER_ID, 'sk-step');
    expect(runtime.hasConfiguredAuth(STEPFUN_PROVIDER_ID)).toBe(true);
    const request = await send(runtime, runtime.getModel(STEPFUN_PROVIDER_ID, 'step-5-preview')!);
    expect(request.url).toBe('/step_plan/v1/messages?beta=true');
    expectBearerAndAdaptive(request, 'sk-step');
    expect(request.body['thinking']).not.toHaveProperty('budget_tokens');
    await runtime.removeRuntimeApiKey(STEPFUN_PROVIDER_ID);
    expect(runtime.hasConfiguredAuth(STEPFUN_PROVIDER_ID)).toBe(false);
    expect(runtime.getModels(STEPFUN_PROVIDER_ID).map((model) => model.id)).toEqual(['step-5-preview']);
  });

  it('composes an extra saveExtra writes with Step 5\'s API and address, Bearer and adaptive effort, and drops it once removed', async () => {
    const dir = agentDir();
    await saveExtra(dir, { kind: 'saveExtra', model: { id: 'step-x', reasoning: true, thinkingLevelMap: STEPFUN_THINKING_LEVEL_MAP } });
    const written = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')) as { providers: Record<string, unknown> };
    expect(written.providers[STEPFUN_PROVIDER_ID]).toEqual({ models: [{ id: 'step-x', reasoning: true, thinkingLevelMap: STEPFUN_THINKING_LEVEL_MAP }] });
    const { runtime } = await stepfunRuntime(dir);
    expect(runtime.getModels(STEPFUN_PROVIDER_ID).map((model) => model.id)).toEqual(['step-5-preview', 'step-x']);
    const extra = runtime.getModel(STEPFUN_PROVIDER_ID, 'step-x')!;
    expect(extra).toMatchObject({ api: 'anthropic-messages', baseUrl: STEPFUN_BASE_URL, reasoning: true, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    expect(extra.compat).toBeUndefined();
    await runtime.setRuntimeApiKey(STEPFUN_PROVIDER_ID, 'sk-step');
    expectBearerAndAdaptive(await send(runtime, extra), 'sk-step');
    await saveExtra(dir, { kind: 'removeExtra', modelId: 'step-x' });
    await runtime.refresh({ allowNetwork: false });
    expect(runtime.getModels(STEPFUN_PROVIDER_ID).map((model) => model.id)).toEqual(['step-5-preview']);
    expect(runtime.hasConfiguredAuth(STEPFUN_PROVIDER_ID)).toBe(true);
  });

  it('applies a model change to Step 5 Preview', async () => {
    const dir = agentDir();
    await saveExtra(dir, { kind: 'saveOverride', modelId: 'step-5-preview', override: { name: 'Step Five', contextWindow: 500_000 } });
    const { runtime } = await stepfunRuntime(dir);
    expect(runtime.getModel(STEPFUN_PROVIDER_ID, 'step-5-preview')).toMatchObject({ name: 'Step Five', contextWindow: 500_000, baseUrl: STEPFUN_BASE_URL, compat: { forceAdaptiveThinking: true } });
  });

  // step_plan refuses the budget shape, so a hand-written `false` in models.json never reaches the request
  it('sends adaptive effort over a forceAdaptiveThinking false that models.json sets for the provider or in a model change', async () => {
    const dir = agentDir();
    const providers = { [STEPFUN_PROVIDER_ID]: { compat: { forceAdaptiveThinking: false }, models: [{ id: 'step-x', reasoning: true }], modelOverrides: { 'step-5-preview': { compat: { forceAdaptiveThinking: false } } } } };
    fs.writeFileSync(path.join(dir, 'models.applied.json'), JSON.stringify({ providers }));
    const { runtime } = await stepfunRuntime(dir);
    await runtime.setRuntimeApiKey(STEPFUN_PROVIDER_ID, 'sk-step');
    for (const id of ['step-5-preview', 'step-x']) {
      const model = runtime.getModel(STEPFUN_PROVIDER_ID, id)!;
      expect(model.compat).toMatchObject({ forceAdaptiveThinking: false });
      const request = await send(runtime, model);
      expectBearerAndAdaptive(request, 'sk-step');
      expect(request.body['thinking']).not.toHaveProperty('budget_tokens');
    }
  });

  it('sends Step 5 and an extra to a provider-level gateway route with Bearer', async () => {
    const dir = agentDir();
    await saveExtra(dir, { kind: 'saveExtra', model: { id: 'step-x', reasoning: true } });
    await saveExtra(dir, { kind: 'setRoute', baseUrl: `${origin}/stepfun` });
    const { runtime } = await stepfunRuntime(dir);
    await runtime.setRuntimeApiKey(STEPFUN_PROVIDER_ID, 'sk-step');
    for (const id of ['step-5-preview', 'step-x']) {
      const model = runtime.getModel(STEPFUN_PROVIDER_ID, id)!;
      expect(model.baseUrl).toBe(`${origin}/stepfun`);
      const request = await send(runtime, model, false);
      expect(request.url).toBe('/stepfun/v1/messages?beta=true');
      expectBearerAndAdaptive(request, 'sk-step');
    }
  });

  it('keeps the native provider across a full refresh', async () => {
    const { runtime } = await stepfunRuntime(agentDir());
    await runtime.refresh({ allowNetwork: false });
    expect(runtime.getModel(STEPFUN_PROVIDER_ID, 'step-5-preview')).toBeDefined();
  });

  // PiRuntime.packageSendsProvider passes no built-in APIs for stepfun: a package's registration replaces Damocles' provider whole
  it('reads Damocles\' own registration as no package\'s, and a package\'s registerProvider as replacing it until it is installed again', async () => {
    const { runtime, registrations } = await stepfunRuntime(agentDir());
    expect(packageSendsProvider(registrations(STEPFUN_PROVIDER_ID), undefined)).toBe(false);
    runtime.registerProvider(STEPFUN_PROVIDER_ID, { baseUrl: 'https://pkg.example.com/v1', api: 'openai-completions', apiKey: 'pkg', models: [{ id: 'pkg-model', name: 'Pkg', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }] });
    expect(runtime.getModels(STEPFUN_PROVIDER_ID).map((model) => model.id)).toEqual(['pkg-model']);
    expect(packageSendsProvider(registrations(STEPFUN_PROVIDER_ID), undefined)).toBe(true);
    runtime.unregisterProvider(STEPFUN_PROVIDER_ID);
    runtime.registerNativeProvider(ownRegistration(stepfunProvider(parts)));
    expect(runtime.getModels(STEPFUN_PROVIDER_ID).map((model) => model.id)).toEqual(['step-5-preview']);
    expect(packageSendsProvider(registrations(STEPFUN_PROVIDER_ID), undefined)).toBe(false);
  });

  it('sends a key a broker-like credential store holds as Bearer alone', async () => {
    const held: Credential = { type: 'api_key', key: 'sk-device' };
    const credentials: CredentialStore = {
      read: async (providerId) => (providerId === STEPFUN_PROVIDER_ID ? held : undefined),
      list: async () => [{ providerId: STEPFUN_PROVIDER_ID, type: 'api_key' }],
      modify: async (providerId) => (providerId === STEPFUN_PROVIDER_ID ? held : undefined),
      delete: async () => { throw new Error('refused'); },
    };
    const { runtime } = await stepfunRuntime(agentDir(), credentials);
    expect(runtime.hasConfiguredAuth(STEPFUN_PROVIDER_ID)).toBe(true);
    expectBearerAndAdaptive(await send(runtime, runtime.getModel(STEPFUN_PROVIDER_ID, 'step-5-preview')!), 'sk-device');
  });
});
