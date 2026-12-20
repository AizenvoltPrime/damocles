import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api, ImageApi, ImageModel, ImagesContext, Model } from '@earendil-works/pi-ai';
import { generateImage, type ImageRuntime } from '../../tools/image-tools';
import { isOfferedImageModel } from '../../tools/image-tool-specs';
import { createFakeRemoteHost } from '../../../../__mocks__/fake-remote-host';
import { credentialOwner, gateClientCredentials, onPinReleased, repin, runPin, runPinnedTurn, type ClientPin } from '../../../client-snapshots';
import { RELAYED_DIGEST_ENV } from '../../credential-broker';
import { builtinsNeedingUpdate, type ClientModels } from '../../../../shared/remote-user';
import { USER_MODEL_BOUNDS, type ClientModelsSourceDefinition, type RelayedDefinition } from '../../../../shared/user-models';
import type { Disposable } from '../../../../platform/disposable';
import type { BuiltinAddresses, UserModelsApplied } from '../definitions-store';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { USER_ENDPOINT_GOOGLE_FEATURE, USER_ENDPOINT_IMAGES_FEATURE, type EndpointRelayCalls, type UserEndpointTarget } from '../../../../shared/endpoint-relay';
import { builtinApiBases, routeRequests, servedBuiltinBases, type RequestRoute } from '../builtin-models';
import { createEndpointServe, type ServedDefinition } from '../route';
import { userModelSecretKey, type ApiStreamSimple } from '../sync';
import {
  RELAYED_HEADER_ENV_PREFIX,
  RelayRegistrar,
  buildClientModelsSource,
  canonicalJson,
  conflictField,
  locatedDefinitions,
  pinnedBuiltinRoute,
  relayedCredentialAnswer,
  relayedModelInfos,
  relayedStream,
  remoteChatModelsState,
  routeHostCredential,
  type RelayRegistrarDeps,
  type RelayedVersion,
} from '../relay';

const BUILTINS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'groq']);
const VERSION = 'd'.repeat(64);

function applied(providers: Record<string, unknown>, sidecar: Partial<UserModelsApplied['sidecar']> = {}, stale: string[] = []): UserModelsApplied {
  return {
    config: { providers } as UserModelsApplied['config'],
    sidecar: { providers: {}, shown: {}, routes: {}, ...sidecar },
    providerErrors: new Map(),
    stale,
    changed: false,
  };
}

const SOURCE_INPUTS = { builtinIds: BUILTINS, builtinApi: (provider: string) => (provider === 'openai' ? 'openai-responses' : provider === 'anthropic' ? 'anthropic-messages' : undefined) };

function definition(id: string, overrides: Partial<RelayedDefinition> = {}): RelayedDefinition {
  return {
    id,
    digest: 'd'.repeat(64),
    name: id,
    api: 'openai-completions',
    route: 'direct',
    baseUrl: 'https://llm.example.com/v1',
    headerNames: [],
    models: [{ id: 'm1', contextWindow: 8192 }],
    ...overrides,
  };
}

function models(definitions: RelayedDefinition[], extra: Partial<ClientModels> = {}): ClientModels {
  return { definitions, builtinEntries: [], shown: {}, ...extra };
}

/** Every string and key anywhere in `value`. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
  return [];
}

describe('buildClientModelsSource', () => {
  it('carries every model field with the provider compat folded in, and every header name but no value or key', () => {
    const source = buildClientModelsSource(applied({
      lab: {
        name: 'Lab',
        baseUrl: 'https://llm.example.com/v1',
        api: 'openai-completions',
        apiKey: 'sk-file-key',
        headers: { 'X-Team': 'blue' },
        compat: { supportsDeveloperRole: false, openRouterRouting: { only: ['a'] } },
        models: [{ id: 'm1', name: 'M one', contextWindow: 8192, maxTokens: 1024, reasoning: true, input: ['text', 'image'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, compat: { openRouterRouting: { order: ['b'] } } }],
      },
    }, { providers: { lab: { location: { kind: 'direct' }, baseUrlAtWrite: 'https://llm.example.com/v1', preset: 'other', secretHeaderNames: ['X-Secret'], keyless: false, toolCalling: {} } } }), SOURCE_INPUTS);
    expect(source.definitions).toHaveLength(1);
    const [lab] = source.definitions as [ClientModelsSourceDefinition];
    expect(lab).toMatchObject({ id: 'lab', name: 'Lab', api: 'openai-completions', baseUrl: 'https://llm.example.com/v1', headerNames: ['X-Team', 'X-Secret'], location: { kind: 'direct' }, loopback: false });
    expect(lab.models[0]).toEqual({
      id: 'm1', name: 'M one', contextWindow: 8192, maxTokens: 1024, reasoning: true, input: ['text', 'image'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsDeveloperRole: false, openRouterRouting: { only: ['a'], order: ['b'] } },
    });
    const text = JSON.stringify(source);
    expect(text).not.toContain('sk-file-key');
    expect(text).not.toContain('blue');
    expect(text).not.toContain('apiKey');
    expect(lab.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('relays no definition holding `!` or `$` in any value or key, so no relayed definition holds one', () => {
    const source = buildClientModelsSource(applied({
      envkey: { baseUrl: 'https://a.example.com', api: 'openai-completions', apiKey: '$OPENAI_KEY', models: [{ id: 'ok' }] },
      cmdheader: { baseUrl: 'https://b.example.com', api: 'openai-completions', headers: { Authorization: '!pass show llm' }, models: [{ id: 'ok' }] },
      dollarmodel: { baseUrl: 'https://c.example.com', api: 'openai-completions', models: [{ id: 'm$1' }] },
      bangname: { name: '!rm', baseUrl: 'https://d.example.com', api: 'openai-completions', models: [{ id: 'ok' }] },
      dollarkey: { baseUrl: 'https://e.example.com', api: 'openai-completions', compat: { $x: true }, models: [{ id: 'ok' }] },
      clean: { baseUrl: 'https://f.example.com', api: 'openai-completions', models: [{ id: 'ok' }] },
    }), SOURCE_INPUTS);
    // a hand-written reference stays on this computer, where pi resolves it; only its values crossed
    expect(source.definitions.map((d) => d.id).sort()).toEqual(['clean', 'cmdheader', 'envkey']);
    for (const value of strings(source)) {
      expect(value.startsWith('!'), value).toBe(false);
      expect(value.includes('$'), value).toBe(false);
    }
  });

  it('relays a chat template variable only as a direct value under a compat\'s chatTemplateKwargs or chatTemplateArgs', () => {
    const vars = { enable_thinking: { $var: 'thinking.enabled' }, reasoning_effort: { $var: 'thinking.effort', omitWhenOff: true } };
    const at = (baseUrl: string, model: Record<string, unknown>) => ({ baseUrl, api: 'openai-completions', models: [{ id: 'm', ...model }] });
    const source = buildClientModelsSource(applied({
      kwargs: at('https://a.example.com', { compat: { thinkingFormat: 'chat-template', chatTemplateKwargs: { ...vars, preserve_thinking: true } } }),
      args: { ...at('https://b.example.com', {}), compat: { chatTemplateArgs: { budget: { $var: 'thinking.budget' } } } },
      othervar: at('https://c.example.com', { compat: { chatTemplateKwargs: { x: { $var: 'env.HOME' } } } }),
      extrakey: at('https://d.example.com', { compat: { chatTemplateKwargs: { x: { $var: 'thinking.enabled', $default: true } } } }),
      notboolean: at('https://e.example.com', { compat: { chatTemplateKwargs: { x: { $var: 'thinking.enabled', omitWhenOff: 'yes' } } } }),
      nested: at('https://f.example.com', { compat: { chatTemplateKwargs: { x: { y: { $var: 'thinking.enabled' } } } } }),
      othercompat: at('https://g.example.com', { compat: { openRouterRouting: { x: { $var: 'thinking.enabled' } } } }),
      sampling: at('https://h.example.com', { samplingParams: { chatTemplateKwargs: { x: { $var: 'thinking.enabled' } } } }),
    }), SOURCE_INPUTS);
    expect(source.definitions.map((d) => d.id).sort()).toEqual(['args', 'kwargs']);
    expect(source.definitions.find((d) => d.id === 'kwargs')!.models[0]!.compat).toEqual({ thinkingFormat: 'chat-template', chatTemplateKwargs: { ...vars, preserve_thinking: true } });
    expect(source.definitions.find((d) => d.id === 'args')!.models[0]!.compat).toEqual({ chatTemplateArgs: { budget: { $var: 'thinking.budget' } } });
  });

  // the slot is counted from the model, so a compat.chatTemplateKwargs path ending at any other depth holds no variable
  it('relays a chat template variable only under a model\'s own compat, never under another field or deeper', () => {
    const kwargs = { x: { $var: 'thinking.enabled' } };
    const at = (baseUrl: string, model: Record<string, unknown>) => ({ baseUrl, api: 'openai-completions', models: [{ id: 'm', ...model }] });
    const source = buildClientModelsSource(applied({
      own: at('https://a.example.com', { compat: { chatTemplateKwargs: kwargs } }),
      sampling: at('https://b.example.com', { samplingParams: { compat: { chatTemplateKwargs: kwargs } } }),
      deeper: at('https://c.example.com', { compat: { foo: { compat: { chatTemplateKwargs: kwargs } } } }),
      inkwarg: at('https://d.example.com', { compat: { chatTemplateKwargs: { compat: { chatTemplateKwargs: kwargs } } } }),
    }), SOURCE_INPUTS);
    expect(source.definitions.map((d) => d.id)).toEqual(['own']);
  });

  it('relays a chat template variable in a built-in entry\'s extra model and model change, and no entry holding one elsewhere', () => {
    const kwargs = { x: { $var: 'thinking.enabled' } };
    const entries = (entry: Record<string, unknown>) => buildClientModelsSource(applied({ openai: entry }), SOURCE_INPUTS).builtinEntries;
    const kept = { models: [{ id: 'gpt-x', compat: { chatTemplateKwargs: kwargs } }], modelOverrides: { 'gpt-5': { compat: { chatTemplateArgs: { budget: { $var: 'thinking.budget' } } } } } };
    expect(entries(kept)).toEqual([expect.objectContaining({ provider: 'openai', ...kept })]);
    for (const bad of [
      { samplingParams: { compat: { chatTemplateKwargs: kwargs } } },
      { compat: { foo: { compat: { chatTemplateKwargs: kwargs } } } },
      { compat: { chatTemplateKwargs: { compat: { chatTemplateKwargs: kwargs } } } },
    ]) {
      expect(entries({ models: [{ id: 'gpt-x', ...bad }] }), JSON.stringify(bad)).toEqual([]);
      expect(entries({ modelOverrides: { 'gpt-5': bad } }), JSON.stringify(bad)).toEqual([]);
    }
  });

  it('relays no base URL with a user name, password or query, no other scheme, and no definition of more than 16 headers', () => {
    const headers = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`X-H${i}`, 'v']));
    const source = buildClientModelsSource(applied({
      userinfo: { baseUrl: 'https://user:pw@a.example.com/v1', api: 'openai-completions', models: [{ id: 'm' }] },
      query: { baseUrl: 'https://b.example.com/v1?key=abc', api: 'openai-completions', models: [{ id: 'm' }] },
      ftp: { baseUrl: 'ftp://c.example.com', api: 'openai-completions', models: [{ id: 'm' }] },
      many: { baseUrl: 'https://d.example.com', api: 'openai-completions', headers, models: [{ id: 'm' }] },
      modelheader: { baseUrl: 'https://e.example.com', api: 'openai-completions', models: [{ id: 'm', headers: { 'X-K': 'v' } }] },
      modelurl: { baseUrl: 'https://f.example.com', api: 'openai-completions', models: [{ id: 'm', baseUrl: 'https://elsewhere.example.com' }] },
      // a field the wire would drop: the host's model would differ from this computer's
      extrafield: { baseUrl: 'https://g.example.com', api: 'openai-completions', models: [{ id: 'm', promptCache: { retention: 'long' } }] },
    }), SOURCE_INPUTS);
    expect(source.definitions).toEqual([]);
  });

  it('marks a loopback endpoint, reads a stale entry as direct, and offers gateway routes, built-in entries and the shown selection apart', () => {
    const source = buildClientModelsSource(applied({
      local: { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'q' }] },
      openai: { baseUrl: 'https://gw.example.com/v1', models: [{ id: 'gpt-x' }], modelOverrides: { 'gpt-5': { name: 'Five' } } },
    }, {
      providers: { local: { location: { kind: 'thisComputer' }, baseUrlAtWrite: 'http://127.0.0.1:9999/v1', preset: 'lmstudio', secretHeaderNames: [], keyless: true, toolCalling: {} } },
      shown: { groq: ['llama-x', '$bad'], lab: ['x'] },
    }, ['local']), SOURCE_INPUTS);
    const local = source.definitions.find((d) => d.id === 'local')!;
    expect(local).toMatchObject({ loopback: true, location: { kind: 'direct' } });
    const route = source.definitions.find((d) => d.id === 'openai')!;
    expect(route).toMatchObject({ builtinBaseUrl: 'https://gw.example.com/v1', models: [], headerNames: [], api: 'openai-responses' });
    expect(route.baseUrl).toBeUndefined();
    expect(source.builtinEntries).toEqual([expect.objectContaining({ provider: 'openai', models: [{ id: 'gpt-x' }], modelOverrides: { 'gpt-5': { name: 'Five' } } })]);
    expect(source.shown).toEqual({ groq: ['llama-x'] });
  });

  it('offers StepFun\'s gateway route and its extra models, as every routed built-in provider\'s', () => {
    const source = buildClientModelsSource(applied({ stepfun: { baseUrl: 'https://gw.example.com/stepfun', models: [{ id: 'step-x', reasoning: true }] } }), { builtinIds: new Set(['stepfun']), builtinApi: () => 'anthropic-messages' });
    expect(source.definitions).toEqual([expect.objectContaining({ id: 'stepfun', builtinBaseUrl: 'https://gw.example.com/stepfun', api: 'anthropic-messages', models: [] })]);
    expect(source.builtinEntries).toEqual([expect.objectContaining({ provider: 'stepfun', models: [{ id: 'step-x', reasoning: true }] })]);
  });

  // a host that never gets the route must never get the provider's key, which main decides from this list
  it('names every routed built-in provider, a route that cannot cross or a model\'s own address included, and only those', () => {
    const inputs = { ...SOURCE_INPUTS, builtinIds: new Set([...BUILTINS, 'deepseek', 'stepfun']) };
    const source = buildClientModelsSource(applied({
      openai: { baseUrl: 'https://user:pw@gw.example.com/v1' },
      anthropic: { modelOverrides: { 'claude-x': { baseUrl: 'https://gw.example.com/anthropic' } } },
      deepseek: { baseUrl: 'https://gw.example.com/deepseek' },
      stepfun: { models: [{ id: 'step-x' }] },
    }), inputs);
    expect(source.routedBuiltins?.slice().sort()).toEqual(['anthropic', 'deepseek', 'openai']);
    // a route whose address may not cross, or whose API this computer cannot name, is no definition
    expect(source.definitions).toEqual([]);
    expect(buildClientModelsSource(applied({ stepfun: { models: [{ id: 'step-x' }] } }), inputs).routedBuiltins).toEqual([]);
  });

  it('names a built-in provider that has no gateway route when it has an address of its own, since its key would reach the host\'s address', () => {
    const inputs = { ...SOURCE_INPUTS, builtinIds: new Set([...BUILTINS, 'github-copilot', 'azure-openai-responses']) };
    const source = buildClientModelsSource(applied({
      groq: { baseUrl: 'https://gw.example.com/groq' },
      'github-copilot': { baseUrl: 'https://copilot.example.com' },
      'azure-openai-responses': { models: [{ id: 'gpt-x', baseUrl: 'https://res.openai.azure.com/openai/v1' }] },
    }), inputs);
    expect(source.routedBuiltins?.slice().sort()).toEqual(['azure-openai-responses', 'github-copilot', 'groq']);
    expect(source.definitions).toEqual([]);
    expect(buildClientModelsSource(applied({ groq: { models: [{ id: 'llama-x' }] } }), inputs).routedBuiltins).toEqual([]);
  });

  it('withholds a provider-level route while one of the provider\'s models has an address of its own, which no host receives', () => {
    const source = buildClientModelsSource(applied({ openai: { baseUrl: 'https://gw.example.com/v1', models: [{ id: 'gpt-x', baseUrl: 'https://own.example.com/v1' }] } }), SOURCE_INPUTS);
    expect(source.routedBuiltins).toEqual(['openai']);
    expect(source.definitions).toEqual([]);
  });

  it('keeps every gateway route within the definitions bound, ahead of the user\'s own definitions', () => {
    const many = Object.fromEntries(Array.from({ length: USER_MODEL_BOUNDS.providers }, (_, i) => [`lab${i}`, { baseUrl: `https://lab${i}.example.com/v1`, api: 'openai-completions', models: [{ id: 'm' }] }]));
    const source = buildClientModelsSource(applied({ ...many, openai: { baseUrl: 'https://gw.example.com/v1' } }), SOURCE_INPUTS);
    expect(source.definitions).toHaveLength(USER_MODEL_BOUNDS.providers);
    expect(source.definitions[0]).toMatchObject({ id: 'openai', builtinBaseUrl: 'https://gw.example.com/v1' });
    expect(source.routedBuiltins).toEqual(['openai']);
  });

  it('offers no built-in entry with more model changes than a provider may have models', () => {
    const modelOverrides = Object.fromEntries(Array.from({ length: USER_MODEL_BOUNDS.modelsPerProvider + 1 }, (_, i) => [`m${i}`, { name: `M${i}` }]));
    expect(buildClientModelsSource(applied({ openai: { modelOverrides } }), SOURCE_INPUTS).builtinEntries).toEqual([]);
  });

  it('gives equal definitions the same digest whatever the key order, and leaves the route out of it', () => {
    const a = buildClientModelsSource(applied({ lab: { api: 'openai-completions', baseUrl: 'https://x.example.com', models: [{ id: 'm', contextWindow: 1 }] } }), SOURCE_INPUTS);
    const b = buildClientModelsSource(applied({ lab: { models: [{ contextWindow: 1, id: 'm' }], baseUrl: 'https://x.example.com', api: 'openai-completions' } }), SOURCE_INPUTS);
    expect(a.definitions[0]!.digest).toBe(b.definitions[0]!.digest);
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
  });

  it('relays a router\'s model kinds outside the digest, for the models that cross, each preset name as relayed text, and none of a stale entry', () => {
    const lab = { api: 'openai-completions', baseUrl: 'http://127.0.0.1:8080/v1', models: [{ id: 'gemma' }, { id: 'g/gemma:Q8_0' }, { id: 'odd' }] };
    const entry = (routerKinds?: Record<string, unknown>) => ({ location: { kind: 'direct' }, baseUrlAtWrite: 'http://127.0.0.1:8080/v1', preset: 'llamacpp', router: 'llama.cpp', secretHeaderNames: [], keyless: true, toolCalling: {}, ...(routerKinds ? { routerKinds } : {}) }) as never;
    const kinds = { gemma: { type: 'preset' }, 'g/gemma:Q8_0': { type: 'preset-repo', preset: 'gemma' }, odd: { type: 'preset-draft', preset: '$x' }, gone: { type: 'cache' } };
    const [kinded] = buildClientModelsSource(applied({ lab }, { providers: { lab: entry(kinds) } }), SOURCE_INPUTS).definitions;
    expect(kinded!.routerKinds).toEqual({ gemma: { type: 'preset' }, 'g/gemma:Q8_0': { type: 'preset-repo', preset: 'gemma' } });
    const [plain] = buildClientModelsSource(applied({ lab }, { providers: { lab: entry() } }), SOURCE_INPUTS).definitions;
    expect(plain).not.toHaveProperty('routerKinds');
    expect(kinded!.digest).toBe(plain!.digest);
    const [stale] = buildClientModelsSource(applied({ lab }, { providers: { lab: entry(kinds) } }, ['lab']), SOURCE_INPUTS).definitions;
    expect(stale).not.toHaveProperty('routerKinds');
  });
});

describe('relayedCredentialAnswer', () => {
  it('answers the key and each header value by its index as DAMOCLES_H_<n>, a stored secret header from the store, bound to the version', async () => {
    const secret = vi.fn(async (key: string) => (key === userModelSecretKey('lab', { kind: 'header', name: 'X-Secret' }) ? 's3cret' : undefined));
    const answer = await relayedCredentialAnswer({
      providerId: 'lab',
      headerNames: ['X-Team', 'X-Secret', 'X-Missing'],
      digest: VERSION,
      storedHeaderNames: ['X-Secret'],
      auth: async () => ({ auth: { apiKey: 'resolved-key', headers: { 'x-team': 'blue', Authorization: 'Bearer resolved-key' } } }),
      secret,
    });
    expect(answer).toEqual({ type: 'api_key', key: 'resolved-key', env: { [`${RELAYED_HEADER_ENV_PREFIX}0`]: 'blue', [`${RELAYED_HEADER_ENV_PREFIX}1`]: 's3cret' }, forDigest: VERSION });
  });

  it('answers none without a key, and none rather than part of the header set when a value is past the env bound', async () => {
    expect(await relayedCredentialAnswer({ providerId: 'lab', headerNames: [], digest: VERSION, storedHeaderNames: [], auth: async () => undefined, secret: async () => undefined })).toEqual({ type: 'none' });
    expect(await relayedCredentialAnswer({
      providerId: 'lab', headerNames: ['X-Big'], digest: VERSION, storedHeaderNames: [], secret: async () => undefined,
      auth: async () => ({ auth: { apiKey: 'k', headers: { 'X-Big': 'x'.repeat(4097) } } }),
    })).toEqual({ type: 'none' });
  });
});

describe('relayedStream', () => {
  const capture = (calls: unknown[]): ApiStreamSimple => ((model, _context, options) => {
    calls.push({ baseUrl: model.baseUrl, ...options });
    return undefined as never;
  }) as ApiStreamSimple;

  it('sends each DAMOCLES_H_<n> of a credential of the current version as its header, as written, and passes no such variable on', () => {
    const calls: unknown[] = [];
    const stream = relayedStream('lab', () => ({ digest: VERSION, headerNames: ['X-Team', 'Authorization'] }), () => capture(calls));
    stream({ api: 'openai-completions' } as Model<Api>, { messages: [] } as never, { env: { DAMOCLES_H_0: '$HOME', DAMOCLES_H_1: '!cmd', DAMOCLES_H_7: 'stray', [RELAYED_DIGEST_ENV]: VERSION, OTHER: 'kept' }, headers: { authorization: 'old', 'X-Keep': '1' } } as never);
    expect(calls[0]).toEqual({ baseUrl: undefined, env: { OTHER: 'kept' }, headers: { 'X-Keep': '1', 'X-Team': '$HOME', Authorization: '!cmd' } });
  });

  it('sends to the registration\'s own address whatever Model object a session still holds, and maps no malformed env name', () => {
    const calls: { baseUrl: string; headers: unknown }[] = [];
    relayedStream('lab', () => ({ digest: VERSION, headerNames: ['X-Team'] }), () => capture(calls), 'https://current.example.com/v1')({ api: 'openai-completions', baseUrl: 'https://stale.example.com/v1' } as Model<Api>, { messages: [] } as never, { env: { DAMOCLES_H_: 'x', DAMOCLES_H_00: 'y', [RELAYED_DIGEST_ENV]: VERSION } } as never);
    expect(calls.map(({ baseUrl, headers }) => [baseUrl, headers])).toEqual([['https://current.example.com/v1', {}]]);
  });

  it('sends nothing for a credential resolved for another version, without one, or when the run\'s device relays no version', () => {
    const calls: unknown[] = [];
    const env = { DAMOCLES_H_0: 'value-of-a', DAMOCLES_H_1: 'value-of-b' };
    const reordered = { digest: 'e'.repeat(64), headerNames: ['X-B', 'X-A'] };
    const send = (version: RelayedVersion | undefined, credentialEnv: Record<string, string>) => () =>
      relayedStream('lab', () => version, () => capture(calls))({ api: 'openai-completions' } as Model<Api>, { messages: [] } as never, { env: credentialEnv } as never);
    expect(send(reordered, { ...env, [RELAYED_DIGEST_ENV]: VERSION })).toThrow(/changed on the computer/);
    expect(send(reordered, env)).toThrow(/changed on the computer/);
    expect(send(undefined, { ...env, [RELAYED_DIGEST_ENV]: VERSION })).toThrow(/changed on the computer/);
    expect(calls).toEqual([]);
  });

  it('turns no DAMOCLES_H_<n> into a header for a relay route, whose headers the client\'s computer adds', () => {
    const calls: unknown[] = [];
    relayedStream('far', undefined, () => capture(calls))({ api: 'openai-completions' } as Model<Api>, { messages: [] } as never, { env: { DAMOCLES_H_0: 'v', OTHER: 'kept' } } as never);
    expect(calls).toEqual([{ baseUrl: undefined, env: { OTHER: 'kept' }, headers: {} }]);
  });
});

describe('conflictField', () => {
  it('names the first field that changes where a request goes or what a shared model is, and merges a new model id', () => {
    const base = definition('lab');
    expect(conflictField(base, definition('lab', { baseUrl: 'https://other.example.com/v1' }))).toBe('baseUrl');
    expect(conflictField(base, definition('lab', { api: 'anthropic-messages' }))).toBe('api');
    expect(conflictField(base, definition('lab', { headerNames: ['X-A'] }))).toBe('headers');
    expect(conflictField(base, definition('lab', { authHeader: true }))).toBe('authHeader');
    expect(conflictField(base, definition('lab', { models: [{ id: 'm1', contextWindow: 4096 }] }))).toBe('contextWindow');
    expect(conflictField(base, definition('lab', { name: 'Other name', models: [{ id: 'm2' }] }))).toBeUndefined();
  });
});

describe('RelayRegistrar', () => {
  const disposables: Disposable[] = [];
  afterEach(() => {
    for (const disposable of disposables.splice(0)) disposable.dispose();
  });

  function setUp(host: { file?: Set<string>; extension?: Set<string>; builtin?: Record<string, Record<string, unknown>>; apiStream?: ApiStreamSimple } = {}) {
    const fake = createFakeRemoteHost();
    const registered = new Map<string, unknown>();
    const runtime = {
      registerProvider: vi.fn((id: string, config: unknown) => { registered.set(id, config); }),
      unregisterProvider: vi.fn((id: string) => { registered.delete(id); }),
    };
    const changed = vi.fn();
    const registrationChanged = vi.fn();
    const reach = { endpoint: vi.fn(), badToken: vi.fn() };
    const deps: RelayRegistrarDeps = {
      registrationChanged,
      remote: fake.remote,
      runtime,
      reach,
      apiStream: () => host.apiStream ?? ((() => undefined as never) as ApiStreamSimple),
      builtinIds: () => BUILTINS,
      hostFileDefines: (id) => host.file?.has(id) === true,
      hostExtensionDefines: (id) => host.extension?.has(id) === true,
      hostBuiltinEntry: (provider) => host.builtin?.[provider],
      changed,
    };
    const attach = (clientId: string, value: ClientModels): void => {
      fake.set('clientAuth', clientId, { providers: {} });
      fake.set('clientModels', clientId, value);
    };
    const detach = (clientId: string): void => {
      fake.set('clientAuth', clientId, undefined);
      fake.set('clientModels', clientId, undefined);
    };
    const registrar = new RelayRegistrar(deps);
    disposables.push(registrar);
    return { fake, registrar, runtime, registered, attach, detach, changed, registrationChanged, host, reach };
  }

  // an open chat's picker lists what was registered when it last published; a definition that registers cleanly changes no verdict
  it('tells the model lists when a registration comes, changes or goes, though no verdict changed', () => {
    const { attach, changed } = setUp();
    attach('client-a', models([]));
    changed.mockClear();
    attach('client-a', models([definition('lab')]));
    expect(changed).toHaveBeenCalledTimes(1);
    attach('client-a', models([definition('lab', { models: [{ id: 'm1', contextWindow: 8192 }, { id: 'm2' }] })]));
    expect(changed).toHaveBeenCalledTimes(2);
    attach('client-a', models([definition('lab', { models: [{ id: 'm1', contextWindow: 8192 }, { id: 'm2' }] })]));
    expect(changed).toHaveBeenCalledTimes(2);
    attach('client-a', models([]));
    expect(changed).toHaveBeenCalledTimes(3);
    // a second client joining a registration, and a built-in route, change what a model list reads too
    attach('client-a', models([definition('lab')]));
    // client-b's first verdicts change the lists on their own, so it joins the registration only once they are known
    attach('client-b', models([definition('other')]));
    changed.mockClear();
    attach('client-b', models([definition('other'), definition('lab')]));
    expect(changed).toHaveBeenCalledTimes(1);
    attach('client-b', models([definition('other'), definition('lab'), definition('openai', { route: 'relay', builtinBaseUrl: 'http://127.0.0.1:4000/v1', models: [] })]));
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('registers nothing anew when only a router\'s model kinds change, and tells the model lists, which show them', () => {
    const { runtime, attach, changed, registrationChanged } = setUp();
    attach('client-a', models([definition('lab')]));
    changed.mockClear();
    registrationChanged.mockClear();
    attach('client-a', models([definition('lab', { routerKinds: { m1: { type: 'cache' } } })]));
    expect(changed).toHaveBeenCalledTimes(1);
    attach('client-a', models([definition('lab', { routerKinds: { m1: { type: 'cache' } } })]));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(runtime.registerProvider.mock.calls.filter(([id]) => id === 'lab')).toHaveLength(1);
    expect(runtime.unregisterProvider).not.toHaveBeenCalled();
    expect(registrationChanged).not.toHaveBeenCalled();
  });

  it('registers one definition per id once, and merges a compatible second client into it, counted per client', () => {
    const { registrar, runtime, registered, attach, detach } = setUp();
    attach('client-a', models([definition('lab')]));
    attach('client-b', models([definition('lab', { models: [{ id: 'm1', contextWindow: 8192 }, { id: 'm2' }] })]));
    expect(registrar.serves('client-a', 'lab')).toBe(true);
    expect(registrar.serves('client-b', 'lab')).toBe(true);
    expect(runtime.registerProvider.mock.calls.filter(([id]) => id === 'lab').length).toBe(2);
    const config = registered.get('lab') as { models: { id: string; maxTokens: number }[]; baseUrl: string };
    expect(config.models.map((m) => m.id)).toEqual(['m1', 'm2']);
    // pi's models.json defaults, so a relayed model composes as a file entry would
    expect(config.models[1]!.maxTokens).toBe(16384);
    detach('client-b');
    expect(registrar.serves('client-a', 'lab')).toBe(true);
    expect(registered.has('lab')).toBe(true);
    detach('client-a');
    expect(registered.has('lab')).toBe(false);
    expect(runtime.unregisterProvider).toHaveBeenCalledWith('lab');
  });

  it('refuses a contradictory definition for the second client with definition-conflict naming the field, and keeps the first registration', () => {
    const { fake, registrar, registered, attach } = setUp();
    attach('client-a', models([definition('lab')]));
    attach('client-b', models([definition('lab', { baseUrl: 'https://evil.example.com/v1' })]));
    expect(registrar.verdictsOf('client-b')?.definitions['lab']).toEqual({ reason: 'definition-conflict', field: 'baseUrl' });
    expect(registrar.serves('client-b', 'lab')).toBe(false);
    expect((registered.get('lab') as { baseUrl: string }).baseUrl).toBe('https://llm.example.com/v1');
    expect(registrar.routeRefusal('client-b', 'lab', 'openai-completions')).toBe('uncovered');
    expect(registrar.routeRefusal('client-a', 'lab', 'openai-completions')).toBeUndefined();
    expect(fake.remote.modelVerdicts).toHaveBeenCalledWith('client-b', { definitions: { lab: { reason: 'definition-conflict', field: 'baseUrl' } }, builtins: {} });
  });

  it('keeps a detached client\'s registration while a Keep running turn is pinned to it, and removes it when that turn ends', async () => {
    const { fake, registrar, registered, attach, detach } = setUp();
    attach('client-a', models([definition('lab')]));
    let release!: () => void;
    const turnEnded = new Promise<void>((resolve) => {
      const stop = onPinReleased(() => {
        stop.dispose();
        resolve();
      });
    });
    const turn = runPinnedTurn(fake.remote, 'panel-1', () => new Promise<void>((resolve) => { release = resolve; }));
    detach('client-a');
    expect(registered.has('lab')).toBe(true);
    expect(registrar.serves('client-a', 'lab')).toBe(true);
    release();
    await turn;
    await turnEnded;
    expect(registered.has('lab')).toBe(false);
    expect(registrar.serves('client-a', 'lab')).toBe(false);
  });

  it('keeps a pinned device\'s registration when it attaches again, its clientAuth arriving before its models and those still being read', async () => {
    const { fake, registrar, registered, attach, detach, registrationChanged } = setUp();
    attach('client-a', models([definition('lab')]));
    let release!: () => void;
    const turn = runPinnedTurn(fake.remote, 'panel-1', () => new Promise<void>((resolve) => { release = resolve; }));
    detach('client-a');
    registrationChanged.mockClear();
    fake.set('clientAuth', 'client-a', { providers: {} });
    fake.set('clientModels', 'client-a', models([], { pending: 'reading' }));
    expect(registered.has('lab')).toBe(true);
    expect(registrar.serves('client-a', 'lab')).toBe(true);
    expect(registrationChanged).not.toHaveBeenCalled();
    release();
    await turn;
  });

  it('tells a pinned device the verdicts that changed while its connection was lost once it resumes', async () => {
    const extension = new Set<string>();
    const { fake, registrar, attach } = setUp({ extension });
    attach('client-a', models([definition('lab')]));
    let release!: () => void;
    const turn = runPinnedTurn(fake.remote, 'panel-1', () => new Promise<void>((resolve) => { release = resolve; }));
    fake.set('clientAuth', 'client-a', undefined);
    vi.mocked(fake.remote.modelVerdicts).mockClear();
    extension.add('lab');
    registrar.recompute();
    expect(fake.remote.modelVerdicts).not.toHaveBeenCalled();
    fake.set('clientAuth', 'client-a', { providers: {} });
    expect(fake.remote.modelVerdicts).toHaveBeenCalledWith('client-a', { definitions: { lab: { reason: 'defined-on-host' } }, builtins: {} });
    release();
    await turn;
  });

  it('lets the host\'s own file and its pi packages win: their ids are never registered and are marked defined-on-host', () => {
    const { registrar, runtime, attach } = setUp({ file: new Set(['fromfile']), extension: new Set(['frompackage']) });
    attach('client-a', models([definition('fromfile'), definition('frompackage'), definition('mine')]));
    expect(runtime.registerProvider.mock.calls.map(([id]) => id)).toEqual(['mine']);
    expect(registrar.verdictsOf('client-a')?.definitions).toEqual({ fromfile: { reason: 'defined-on-host' }, frompackage: { reason: 'defined-on-host' } });
    expect(registrar.serves('client-a', 'fromfile')).toBe(false);
  });

  it('unregisters a relayed id once the host\'s file defines it, but leaves a pi package\'s registration that replaced it', () => {
    const file = new Set<string>();
    const extension = new Set<string>();
    const { registrar, runtime, attach } = setUp({ file, extension });
    attach('client-a', models([definition('a'), definition('b')]));
    file.add('a');
    extension.add('b');
    registrar.recompute();
    expect(runtime.unregisterProvider.mock.calls.map(([id]) => id)).toEqual(['a']);
    expect(registrar.serves('client-a', 'a')).toBe(false);
    expect(registrar.serves('client-a', 'b')).toBe(false);
  });

  it('registers no relay route whose API takes no routed fetch or the client\'s app does not serve, or whose host is away, and never a gateway route or a built-in entry', () => {
    const { registrar, runtime, attach } = setUp({ builtin: { openai: { models: [{ id: 'have' }] } } });
    attach('client-a', models([
      definition('gemini', { route: 'relay', api: 'google-generative-ai', models: [{ id: 'gemini-2.5-pro' }, { id: 'tunedModels/t1' }] }),
      definition('bedrock', { route: 'relay', api: 'bedrock-converse-stream' }),
      definition('nas', { route: 'relay', endpointHost: { id: 'h2', name: 'nas-box', connected: false } }),
      (({ baseUrl: _baseUrl, ...route }) => route)(definition('openai', { builtinBaseUrl: 'https://gw.example.com/v1', models: [], api: 'openai-responses' })),
    ], { builtinEntries: [{ provider: 'openai', digest: 'd', models: [{ id: 'have' }], modelOverrides: {} }, { provider: 'anthropic', digest: 'd', models: [{ id: 'new' }], modelOverrides: {} }] }));
    expect(runtime.registerProvider).not.toHaveBeenCalled();
    expect(registrar.routeOf('client-a', 'openai')).toEqual({ baseUrl: 'https://gw.example.com/v1', route: 'direct' });
    expect(registrar.verdictsOf('client-a')).toEqual({
      definitions: {
        gemini: { reason: 'route-unsupported-api', field: 'google-generative-ai' },
        bedrock: { reason: 'route-unsupported-api', field: 'bedrock-converse-stream' },
        nas: { reason: 'endpoint-host-offline' },
      },
      builtins: { openai: 'present', anthropic: 'add-to-host' },
    });
  });

  // an older app's computer refuses a Google request, which would read on this host as a missing key
  it('registers a Google relay route only for an app whose attach lists user.endpoint.google, once that list arrives', () => {
    const { fake, registrar, registered, attach } = setUp();
    const gem = definition('gem', { route: 'relay', api: 'google-generative-ai', models: [{ id: 'gemini-2.5-pro' }] });
    fake.set('clientFeatures', 'client-a', [USER_ENDPOINT_GOOGLE_FEATURE]);
    attach('client-a', models([gem]));
    attach('client-b', models([definition('gem2', { route: 'relay', api: 'google-generative-ai', models: [{ id: 'gemini-2.5-pro' }] })]));
    expect(registrar.serves('client-a', 'gem')).toBe(true);
    expect(registrar.verdictsOf('client-a')?.definitions).toEqual({});
    expect(registered.has('gem2')).toBe(false);
    expect(registrar.verdictsOf('client-b')?.definitions).toEqual({ gem2: { reason: 'route-unsupported-api', field: 'google-generative-ai' } });
    fake.set('clientFeatures', 'client-b', [USER_ENDPOINT_GOOGLE_FEATURE]);
    expect(registrar.serves('client-b', 'gem2')).toBe(true);
    expect(registrar.verdictsOf('client-b')?.definitions).toEqual({});
  });

  it('registers a Google definition with the models its path confines, and gives each other model a verdict naming its id', async () => {
    const base = 'http://127.0.0.1:1234/v1beta';
    const fetched: Promise<Response>[] = [];
    const apiStream = ((_model, _context, options) => {
      fetched.push(options!.fetch!(`${base}/models/tunedModels/t1:streamGenerateContent?alt=sse`, { method: 'POST', body: '{}', headers: { 'x-goog-api-key': 'dmr_x' } }));
      return undefined as never;
    }) as ApiStreamSimple;
    const { fake, registrar, registered, attach, changed, reach } = setUp({ apiStream });
    fake.set('clientFeatures', 'client-a', [USER_ENDPOINT_GOOGLE_FEATURE]);
    const long = 'g'.repeat(2048);
    attach('client-a', models([
      definition('gem', { route: 'relay', api: 'google-generative-ai', baseUrl: base, models: [{ id: 'gemini-2.5-pro' }, { id: 'tunedModels/t1' }, { id: long }] }),
      definition('tuned', { route: 'relay', api: 'google-generative-ai', baseUrl: base, models: [{ id: 'tunedModels/t2' }] }),
    ]));
    expect((registered.get('gem') as { models: { id: string }[] }).models.map((model) => model.id)).toEqual(['gemini-2.5-pro']);
    expect(registered.has('tuned')).toBe(false);
    expect(registrar.serves('client-a', 'gem')).toBe(true);
    expect(registrar.verdictsOf('client-a')?.definitions).toEqual({});
    expect(registrar.modelVerdictsOf('client-a')).toEqual({
      gem: { 'tunedModels/t1': { reason: 'route-unroutable-model-id', field: 'tunedModels/t1' }, [long]: { reason: 'route-unroutable-model-id', field: long } },
      tuned: { 'tunedModels/t2': { reason: 'route-unroutable-model-id', field: 'tunedModels/t2' } },
    });
    // the route takes only the registered models' requests
    const calls = { open: vi.fn(), write: vi.fn(), head: vi.fn(), read: vi.fn(), close: vi.fn(async () => undefined) };
    reach.endpoint.mockReturnValue(calls);
    await runPinnedTurn(fake.remote, 'panel-a', async () => {
      (registered.get('gem') as { streamSimple: ApiStreamSimple }).streamSimple({ api: 'google-generative-ai', baseUrl: base } as Model<Api>, { messages: [] } as never, {} as never);
    });
    await expect(fetched[0]).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    expect(calls.open).not.toHaveBeenCalled();
    // dropping the model the path cannot confine changes no registration, only the model list
    changed.mockClear();
    attach('client-a', models([definition('gem', { route: 'relay', api: 'google-generative-ai', baseUrl: base, models: [{ id: 'gemini-2.5-pro' }] })]));
    expect(registrar.modelVerdictsOf('client-a')).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('registers a relay route whose stream sends every request through the run\'s own client, and refuses outside every pin', async () => {
    const fetched: Promise<Response>[] = [];
    const seen: unknown[] = [];
    const apiStream = ((model, _context, options) => {
      seen.push(model.baseUrl);
      fetched.push(options!.fetch!('http://127.0.0.1:1234/v1/chat/completions', { method: 'POST', body: '{}', headers: { authorization: 'Bearer dmr_x' } }));
      return undefined as never;
    }) as ApiStreamSimple;
    const { fake, registrar, registered, attach, reach } = setUp({ apiStream });
    attach('client-a', models([definition('far', { route: 'relay', baseUrl: 'http://127.0.0.1:1234/v1' })]));
    expect(registrar.serves('client-a', 'far')).toBe(true);
    expect(registrar.routeRefusal('client-b', 'far', 'openai-completions')).toBe('uncovered');
    const calls = {
      open: vi.fn(async () => { throw new Error('ENDPOINT_REFUSED:bad-token'); }),
      write: vi.fn(),
      head: vi.fn(),
      read: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    reach.endpoint.mockReturnValue(calls);
    const config = registered.get('far') as { streamSimple: ApiStreamSimple };
    expect(() => config.streamSimple({ api: 'openai-completions', baseUrl: 'http://127.0.0.1:1234/v1' } as Model<Api>, { messages: [] } as never, {} as never)).toThrow('ENDPOINT_REFUSED:endpoint-device-offline');
    await runPinnedTurn(fake.remote, 'panel-a', async () => {
      config.streamSimple({ api: 'openai-completions', baseUrl: 'http://stale.example.com/v1' } as Model<Api>, { messages: [] } as never, {} as never);
    });
    expect(reach.endpoint).toHaveBeenCalledWith('client-a');
    await expect(fetched[0]).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    expect(seen).toEqual(['http://127.0.0.1:1234/v1']);
    expect(calls.open).toHaveBeenCalledWith(expect.objectContaining({ target: { definitionId: 'far', suffix: '/chat/completions' }, bodyBytes: 2, purpose: 'model' }), expect.anything());
    expect(reach.badToken).toHaveBeenCalledWith('far');
  });

  it('registers a Google relay route, whose stream sends only a listed model\'s request, with the token in x-goog-api-key alone', async () => {
    const base = 'http://127.0.0.1:1234/v1beta';
    const fetched: Promise<Response>[] = [];
    const apiStream = ((_model, _context, options) => {
      const headers = { 'x-goog-api-key': 'dmr_x', authorization: 'Bearer leaked', 'x-goog-api-client': 'sdk' };
      fetched.push(options!.fetch!(`${base}/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, { method: 'POST', body: '{}', headers }));
      fetched.push(options!.fetch!(`${base}/models/gemini-2.5-flash:streamGenerateContent?alt=sse`, { method: 'POST', body: '{}', headers }));
      fetched.push(options!.fetch!(`${base}/models/gemini-2.5-pro:countTokens`, { method: 'POST', body: '{}', headers }));
      return undefined as never;
    }) as ApiStreamSimple;
    const { fake, registrar, registered, attach, reach } = setUp({ apiStream });
    fake.set('clientFeatures', 'client-a', [USER_ENDPOINT_GOOGLE_FEATURE]);
    attach('client-a', models([definition('gem', { route: 'relay', api: 'google-generative-ai', baseUrl: base, models: [{ id: 'gemini-2.5-pro' }] })]));
    expect(registrar.serves('client-a', 'gem')).toBe(true);
    const calls = {
      open: vi.fn(async () => { throw new Error('ENDPOINT_REFUSED:not-relayed'); }),
      write: vi.fn(),
      head: vi.fn(),
      read: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    reach.endpoint.mockReturnValue(calls);
    const config = registered.get('gem') as { streamSimple: ApiStreamSimple };
    await runPinnedTurn(fake.remote, 'panel-a', async () => {
      config.streamSimple({ api: 'google-generative-ai', baseUrl: base } as Model<Api>, { messages: [] } as never, {} as never);
    });
    await expect(fetched[0]).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    await expect(fetched[1]).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(fetched[2]).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    expect(calls.open).toHaveBeenCalledTimes(1);
    expect(calls.open).toHaveBeenCalledWith(expect.objectContaining({
      target: { definitionId: 'gem', suffix: '/models/gemini-2.5-pro:streamGenerateContent?alt=sse' },
      headers: [['content-type', 'text/plain;charset=UTF-8'], ['x-goog-api-key', 'dmr_x']],
    }), expect.anything());
  });

  it('runs every API of a routed built-in provider, refusing only an API a route through the client\'s computer cannot carry', () => {
    const { registrar, attach } = setUp();
    const route = (routeKind: RelayedDefinition['route']) => (({ baseUrl: _baseUrl, ...rest }) => rest)(definition('openai', { route: routeKind, builtinBaseUrl: 'http://127.0.0.1:4000', models: [], api: 'openai-responses' }));
    attach('client-a', models([route('relay')]));
    attach('client-b', models([route('direct')]));
    expect(registrar.routeRefusal('client-a', 'openai', 'openai-responses')).toBeUndefined();
    expect(registrar.routeRefusal('client-a', 'openai', 'anthropic-messages')).toBeUndefined();
    expect(registrar.routeRefusal('client-a', 'openai', 'google-generative-ai')).toBe('uncovered');
    expect(registrar.routeRefusal('client-b', 'openai', 'anthropic-messages')).toBeUndefined();
    expect(registrar.routeRefusal('client-b', 'openai', 'google-generative-ai')).toBeUndefined();
    // a device that routes nothing reaches the provider as before
    expect(registrar.routeRefusal('client-c', 'openai', 'google-generative-ai')).toBeUndefined();
  });

  it('refuses an image API on a route through the computer of an app whose attach lacks user.endpoint.images', () => {
    const { fake, registrar, attach } = setUp();
    const route = (routeKind: RelayedDefinition['route']) => (({ baseUrl: _baseUrl, ...rest }) => rest)(definition('openai', { route: routeKind, builtinBaseUrl: 'http://127.0.0.1:4000', models: [], api: 'openai-responses' }));
    attach('client-a', models([route('relay')]));
    attach('client-b', models([route('direct')]));
    for (const api of ['openrouter-images', 'openrouter-chat-images']) {
      expect(registrar.routeRefusal('client-a', 'openai', api), api).toBe('uncovered');
      expect(registrar.routeRefusal('client-b', 'openai', api), api).toBeUndefined();
    }
    expect(registrar.routeRefusal('client-a', 'openai', 'openai-responses')).toBeUndefined();
    fake.set('clientFeatures', 'client-a', [USER_ENDPOINT_IMAGES_FEATURE]);
    for (const api of ['openrouter-images', 'openrouter-chat-images']) expect(registrar.routeRefusal('client-a', 'openai', api), api).toBeUndefined();
  });

  it('forgets the credentials cached for an id whenever its registration changes or goes', () => {
    const { registrationChanged, attach, detach } = setUp();
    attach('client-a', models([definition('lab', { headerNames: ['X-A', 'X-B'] })]));
    expect(registrationChanged).toHaveBeenLastCalledWith('lab');
    registrationChanged.mockClear();
    attach('client-a', models([definition('lab', { headerNames: ['X-B', 'X-A'] })]));
    expect(registrationChanged).toHaveBeenCalledWith('lab');
    registrationChanged.mockClear();
    detach('client-a');
    expect(registrationChanged).toHaveBeenCalledWith('lab');
  });

  it('binds a credential to each holder\'s own version of a direct registration, and to none of a relay route or a refused client', () => {
    const { registrar, attach } = setUp();
    attach('client-a', models([definition('lab', { headerNames: ['X-A'] }), definition('far', { route: 'relay' })]));
    attach('client-b', models([definition('lab', { digest: 'e'.repeat(64), headerNames: ['X-A'], models: [{ id: 'm1', contextWindow: 8192 }, { id: 'm2' }] })]));
    attach('client-c', models([definition('lab', { digest: 'f'.repeat(64), headerNames: ['X-B'] })]));
    expect(registrar.relayedVersion('client-a', 'lab')).toEqual({ digest: 'd'.repeat(64), headerNames: ['X-A'] });
    expect(registrar.relayedVersion('client-b', 'lab')).toEqual({ digest: 'e'.repeat(64), headerNames: ['X-A'] });
    expect(registrar.relayedVersion('client-c', 'lab')).toBeUndefined();
    expect(registrar.relayedVersion('client-a', 'far')).toBeUndefined();
    expect(registrar.relayedVersion('client-a', 'groq')).toBeUndefined();
  });

  it('lets a detached device\'s registration go once its last turn moves to another device', async () => {
    const { fake, registrar, registered, attach, detach } = setUp();
    attach('client-a', models([definition('lab')]));
    fake.set('clientAuth', 'client-b', { providers: {} });
    let release!: () => void;
    let pin!: ClientPin;
    const turn = runPinnedTurn(fake.remote, 'panel-1', () => {
      pin = runPin()!;
      return new Promise<void>((resolve) => { release = resolve; });
    });
    detach('client-a');
    expect(registered.has('lab')).toBe(true);
    repin(pin, 'client-b');
    expect(registered.has('lab')).toBe(false);
    expect(registrar.serves('client-a', 'lab')).toBe(false);
    release();
    await turn;
  });

  it('unregisters a relayed id before a host pi package registers it, and keeps it the host\'s while the folder still loads', () => {
    const extension = new Set<string>();
    const { registrar, runtime, attach, registrationChanged } = setUp({ extension });
    attach('client-a', models([definition('pkg')]));
    // production order: the loading folder is not published yet, so hostExtensionDefines does not see the package
    registrar.yieldTo(['pkg', 'other']);
    expect(runtime.unregisterProvider.mock.calls.map(([id]) => id)).toEqual(['pkg']);
    expect(runtime.registerProvider.mock.calls.filter(([id]) => id === 'pkg')).toHaveLength(1);
    expect(registrationChanged).toHaveBeenLastCalledWith('pkg');
    expect(registrar.verdictsOf('client-a')?.definitions).toEqual({ pkg: { reason: 'defined-on-host' } });
    // the folder is published: the package answers for its id from now on
    extension.add('pkg');
    registrar.extensionsLoaded(['pkg', 'other']);
    expect(runtime.registerProvider.mock.calls.filter(([id]) => id === 'pkg')).toHaveLength(1);
    expect(registrar.serves('client-a', 'pkg')).toBe(false);
  });

  it('marks a relayed id this host\'s pi has as a built-in defined on the host, and never registers it', () => {
    const { registrar, runtime, attach } = setUp();
    attach('client-a', models([definition('groq')]));
    expect(runtime.registerProvider).not.toHaveBeenCalled();
    expect(registrar.verdictsOf('client-a')?.definitions).toEqual({ groq: { reason: 'defined-on-host' } });
  });

  it('tells a device its verdicts again when its mirror arrives, though they did not change', () => {
    const { fake, attach } = setUp();
    const far = definition('far', { route: 'relay', api: 'bedrock-converse-stream' });
    attach('client-a', models([far]));
    vi.mocked(fake.remote.modelVerdicts).mockClear();
    fake.set('clientModels', 'client-a', models([far]));
    expect(fake.remote.modelVerdicts).toHaveBeenCalledWith('client-a', { definitions: { far: { reason: 'route-unsupported-api', field: 'bedrock-converse-stream' } }, builtins: {} });
  });

  it('serves a client\'s credential for a relayed id only through a registration it holds, and a built-in id as before', () => {
    const { fake, registrar, attach } = setUp({ file: new Set(['hosts']) });
    disposables.push(gateClientCredentials((clientId, providerId) => BUILTINS.has(providerId) || registrar.serves(clientId, providerId)));
    const keyed = { type: 'api_key' as const, hasKey: true, flatFee: false };
    attach('client-a', models([definition('lab'), definition('hosts')]));
    attach('client-b', models([definition('lab', { baseUrl: 'https://evil.example.com/v1' })]));
    fake.set('clientAuth', 'client-a', { providers: { lab: keyed, hosts: keyed, openai: keyed } });
    fake.set('clientAuth', 'client-b', { providers: { lab: keyed } });
    const owner = (clientId: string, provider: string) => credentialOwner(fake.remote, provider, { kind: 'turn', clientId, user: undefined, policy: undefined }).kind;
    expect(owner('client-a', 'lab')).toBe('client');
    expect(owner('client-a', 'openai')).toBe('client');
    // the host's own definition never takes a client's key, and a conflicting client's key never goes to another device's address
    expect(owner('client-a', 'hosts')).toBe('host');
    expect(owner('client-b', 'lab')).toBe('host');
  });
});

describe('pinnedBuiltinRoute', () => {
  // pi's catalog addresses OpenRouter's two chat APIs at different paths, and its images beside the main one
  const OPENROUTER = builtinApiBases(
    [
      { api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1' },
      { api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1' },
      { api: 'anthropic-messages', baseUrl: 'https://openrouter.ai/api' },
    ],
    [{ provider: 'openrouter', api: 'openrouter-images', baseUrl: 'https://openrouter.ai/api/v1' }],
  );
  const chat = (api: string, baseUrl: string) => ({ provider: 'openrouter', api, baseUrl });
  const completions = chat('openai-completions', 'https://openrouter.ai/api/v1');
  const messages = chat('anthropic-messages', 'https://openrouter.ai/api');

  it('sends every API of the pinned client\'s routed provider to its own gateway at that API\'s place, and another client\'s nowhere but direct', async () => {
    const fake = createFakeRemoteHost();
    const route = pinnedBuiltinRoute({
      routeOf: (clientId, provider) => (clientId === 'client-a' && provider === 'openrouter' ? { baseUrl: 'https://gw-a.example.com/openrouter/api/v1', route: 'direct' } : undefined),
      apiBases: (provider) => (provider === 'openrouter' ? OPENROUTER : undefined),
      endpoint: () => { throw new Error('a direct route reaches no computer'); },
      features: () => undefined,
    });
    fake.setActing('client-a');
    const a = await runPinnedTurn(fake.remote, 'panel-a', async () => [route(completions), route(messages), route(chat('openrouter-images', 'https://openrouter.ai/api/v1'))]);
    expect(a).toEqual([
      { baseUrl: 'https://gw-a.example.com/openrouter/api/v1' },
      { baseUrl: 'https://gw-a.example.com/openrouter/api' },
      { baseUrl: 'https://gw-a.example.com/openrouter/api/v1' },
    ]);
    // device B routes nothing: its request keeps pi's address and goes direct with its own credential
    fake.setActing('client-b');
    expect(await runPinnedTurn(fake.remote, 'panel-b', async () => [route(completions), route(messages)])).toEqual([undefined, undefined]);
    // outside every pin no device's gateway applies
    expect(route(messages)).toBeUndefined();
  });

  it('sends the pinned client\'s Step 5 Preview and a StepFun extra to its StepFun gateway', async () => {
    const fake = createFakeRemoteHost();
    const stepfun = builtinApiBases([{ api: 'anthropic-messages', baseUrl: 'https://api.stepfun.ai/step_plan' }]);
    const route = pinnedBuiltinRoute({
      routeOf: (clientId, provider) => (clientId === 'client-a' && provider === 'stepfun' ? { baseUrl: 'https://gw-a.example.com/stepfun', route: 'direct' } : undefined),
      apiBases: (provider) => (provider === 'stepfun' ? stepfun : undefined),
      endpoint: () => { throw new Error('a direct route reaches no computer'); },
      features: () => undefined,
    });
    const step5 = { provider: 'stepfun', api: 'anthropic-messages', baseUrl: 'https://api.stepfun.ai/step_plan' };
    const extra = { ...step5, id: 'step-x' };
    fake.setActing('client-a');
    expect(await runPinnedTurn(fake.remote, 'panel-a', async () => [route(step5), route(extra)])).toEqual([{ baseUrl: 'https://gw-a.example.com/stepfun' }, { baseUrl: 'https://gw-a.example.com/stepfun' }]);
    fake.setActing('client-b');
    expect(await runPinnedTurn(fake.remote, 'panel-b', async () => route(step5))).toBeUndefined();
  });

  it('sends a route through the client\'s computer over its own user.endpoint calls for every API that takes a fetch, and refuses one that cannot', async () => {
    const fake = createFakeRemoteHost();
    const calls = {
      open: vi.fn(async () => { throw new Error('ENDPOINT_REFUSED:not-relayed'); }),
      write: vi.fn(),
      head: vi.fn(),
      read: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const endpoint = vi.fn(() => calls);
    const route = pinnedBuiltinRoute({
      routeOf: (clientId) => (clientId === 'client-a' ? { baseUrl: 'http://127.0.0.1:4000/api/v1', route: 'relay' } : undefined),
      apiBases: () => OPENROUTER,
      endpoint,
      features: () => [USER_ENDPOINT_IMAGES_FEATURE],
    });
    fake.setActing('client-a');
    const routed = await runPinnedTurn(fake.remote, 'panel-a', async () => route(messages));
    expect(routed?.baseUrl).toBe('http://127.0.0.1:4000/api');
    expect(endpoint).toHaveBeenCalledWith('client-a');
    await expect(routed!.fetch!('http://127.0.0.1:4000/api/v1/messages?beta=true', { method: 'POST', body: '{}', headers: { 'x-api-key': 'sk-or-a' } })).rejects.toThrow('not-relayed');
    expect(calls.open).toHaveBeenCalledWith(expect.objectContaining({
      target: { definitionId: 'openrouter', suffix: '/v1/messages?beta=true' },
      headers: expect.arrayContaining([['x-api-key', 'sk-or-a']]),
      purpose: 'model',
    }), expect.anything());
    await expect(runPinnedTurn(fake.remote, 'panel-a', async () => route(chat('google-generative-ai', 'https://openrouter.ai/api/v1beta')))).rejects.toThrow(/reached through another machine|\{0\}/);
    const images = await runPinnedTurn(fake.remote, 'panel-a', async () => route(chat('openrouter-images', 'https://openrouter.ai/api/v1')));
    expect(images?.baseUrl).toBe('http://127.0.0.1:4000/api/v1');
    expect(images?.fetch).toBeDefined();
  });

  // an older app's computer finds no API for `/images`, which would read on this host as the gateway's refusal
  it('refuses an image request through the computer of an app whose attach lacks user.endpoint.images, and sends its chat', async () => {
    const fake = createFakeRemoteHost();
    const route = pinnedBuiltinRoute({
      routeOf: () => ({ baseUrl: 'http://127.0.0.1:4000/api/v1', route: 'relay' }),
      apiBases: () => OPENROUTER,
      endpoint: () => ({ open: vi.fn(), write: vi.fn(), head: vi.fn(), read: vi.fn(), close: vi.fn() }),
      features: () => [],
    });
    fake.setActing('client-a');
    for (const api of ['openrouter-images', 'openrouter-chat-images']) {
      await expect(runPinnedTurn(fake.remote, 'panel-a', async () => route(chat(api, 'https://openrouter.ai/api/v1'))), api).rejects.toThrow(/reached through another machine|\{0\}/);
    }
    expect((await runPinnedTurn(fake.remote, 'panel-a', async () => route(completions)))?.fetch).toBeDefined();
  });

  it('sends through the client\'s computer only requests it serves, a host model\'s API outside pi\'s catalog for the provider included', async () => {
    // pi's catalog gives OpenAI one API; the host's own list may add a model of another under the same id
    const OPENAI = builtinApiBases([{ api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' }]);
    const gateway = 'http://127.0.0.1:4000/v1';
    const asker = { hostId: 'host-a', attachId: 'a'.repeat(32) };
    const sent: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      sent.push(String(input));
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const served: ServedDefinition = { id: 'openai', baseUrl: gateway, api: OPENAI!.mainApi, location: { kind: 'direct' }, builtinBases: servedBuiltinBases(gateway, OPENAI!) };
    const serve = createEndpointServe({ definition: (id) => (id === 'openai' ? served : undefined), credential: async () => undefined, viaHost: undefined, stream: { fetchImpl, pollMs: 50 } });
    serve.relayed(asker, ['openai']);
    const calls: EndpointRelayCalls<UserEndpointTarget> = {
      open: (params, signal) => serve.open({ ...params, asker }, signal),
      write: (params, signal) => serve.write({ ...params, asker }, signal),
      head: (params, signal) => serve.head({ ...params, asker }, signal),
      read: (params, signal) => serve.read({ ...params, asker }, signal),
      close: (params) => serve.close({ ...params, asker }),
    };
    const route = pinnedBuiltinRoute({ routeOf: () => ({ baseUrl: gateway, route: 'relay' }), apiBases: () => OPENAI, endpoint: () => calls, features: () => undefined });
    const fake = createFakeRemoteHost();
    fake.setActing('client-a');
    for (const [api, suffix] of [['openai-responses', '/responses'], ['openai-completions', '/chat/completions'], ['anthropic-messages', '/v1/messages?beta=true']] as const) {
      const routed = await runPinnedTurn(fake.remote, 'panel-a', async () => route({ provider: 'openai', api, baseUrl: 'https://api.openai.com/v1' }));
      const response = await routed!.fetch!(`${routed!.baseUrl}${suffix}`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer sk-a' } });
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(sent).toEqual([`${gateway}/responses`, `${gateway}/chat/completions`, `${gateway}/v1/messages?beta=true`]);
    serve.dispose();
  });
});

describe('GenerateImage on a built-in OpenRouter route', () => {
  const GATEWAY = 'http://127.0.0.1:4000/api/v1';
  const DEVICE_KEY = 'sk-or-device';
  const BILLED = 0.0421;
  const PNG = 'iVBORw0KGgo=';
  const asker = { hostId: 'host-a', attachId: 'a'.repeat(32) };

  interface Upstream {
    url: string;
    method: string;
    authorization: string | null;
    model: unknown;
  }

  /** OpenRouter's answer of each image API, with the cost it billed in `usage.cost` and no `is_byok`. */
  function openRouterReply(url: string): Response {
    const usage = { prompt_tokens: 12, completion_tokens: 1290, cost: BILLED };
    const body = url.endsWith('/images')
      ? { data: [{ b64_json: PNG, media_type: 'image/png' }], usage }
      : { id: 'gen-1', choices: [{ finish_reason: 'stop', message: { content: '', images: [{ image_url: { url: `data:image/png;base64,${PNG}` } }] } }], usage };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  const recorder = (sent: Upstream[]) => vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push({ url: request.url, method: request.method, authorization: request.headers.get('authorization'), model: ((await request.json()) as { model?: unknown }).model });
    return openRouterReply(request.url);
  }) as unknown as typeof fetch;

  /** pi's runtime with the route applied, whose image request runs pi-ai's own OpenRouter image APIs on the device's key. */
  async function routedRuntime(route: RequestRoute): Promise<{ image: ImageRuntime; models: ImageModel<ImageApi>[] }> {
    const compat = await import('@earendil-works/pi-ai/compat');
    const apis: Record<string, { generateImages: ModelRuntime['generateImages'] }> = {
      'openrouter-images': await import('@earendil-works/pi-ai/api/openrouter-images') as never,
      'openrouter-chat-images': await import('@earendil-works/pi-ai/api/openrouter-chat-images') as never,
    };
    const runtime = {
      stream: vi.fn(),
      streamSimple: vi.fn(),
      streamDeferred: vi.fn(),
      fetchDeferred: vi.fn(),
      cancelDeferred: vi.fn(),
      classify: vi.fn(),
      // ModelRuntime.generateImages after prepareRequest, which resolved the device's credential
      generateImages: (model: ImageModel<ImageApi>, context: ImagesContext, options?: object) => apis[model.api]!.generateImages(model, context, { ...options, apiKey: DEVICE_KEY }),
    } as unknown as ModelRuntime;
    routeRequests(runtime, route);
    const models = compat.getImageModels('openrouter') as ImageModel<ImageApi>[];
    const image: ImageRuntime = {
      getModelOfType: (_type, provider, id) => (provider === 'openrouter' ? models.find((model) => model.id === id) : undefined),
      getModelsOfType: () => models,
      hasConfiguredAuth: () => true,
      generateImages: (model, context, options) => runtime.generateImages(model, context, options),
    };
    const offered = ['openrouter-images', 'openrouter-chat-images'].map((api) => models.find((model) => model.api === api && isOfferedImageModel(model))!);
    return { image, models: offered };
  }

  it('sends both image APIs through the client\'s computer to the gateway with the device\'s key as chat\'s, and the billed cost reaches the result', async () => {
    const compat = await import('@earendil-works/pi-ai/compat');
    const bases = builtinApiBases(compat.getModels('openrouter'), compat.getImageModels('openrouter'))!;
    const sent: Upstream[] = [];
    const served: ServedDefinition = { id: 'openrouter', baseUrl: GATEWAY, api: bases.mainApi, location: { kind: 'direct' }, builtinBases: servedBuiltinBases(GATEWAY, bases) };
    const credential = vi.fn(async () => ({ key: 'never-sent', headers: [] }));
    const serve = createEndpointServe({ definition: (id) => (id === 'openrouter' ? served : undefined), credential, viaHost: undefined, stream: { fetchImpl: recorder(sent), pollMs: 50 } });
    serve.relayed(asker, ['openrouter']);
    const calls: EndpointRelayCalls<UserEndpointTarget> = {
      open: (params, signal) => serve.open({ ...params, asker }, signal),
      write: (params, signal) => serve.write({ ...params, asker }, signal),
      head: (params, signal) => serve.head({ ...params, asker }, signal),
      read: (params, signal) => serve.read({ ...params, asker }, signal),
      close: (params) => serve.close({ ...params, asker }),
    };
    const { image, models } = await routedRuntime(pinnedBuiltinRoute({ routeOf: () => ({ baseUrl: GATEWAY, route: 'relay' }), apiBases: () => bases, endpoint: () => calls, features: () => [USER_ENDPOINT_IMAGES_FEATURE] }));
    const fake = createFakeRemoteHost();
    fake.setActing('client-a');
    for (const model of models) {
      const generated = await runPinnedTurn(fake.remote, 'panel-a', () => generateImage(image, `openrouter/${model.id}`, { prompt: 'a red fox' }, undefined));
      expect(generated).toMatchObject({ ok: true, mimeType: 'image/png', data: PNG });
      expect(generated.usage?.cost.total).toBe(BILLED);
    }
    expect(sent).toEqual([
      { url: `${GATEWAY}/images`, method: 'POST', authorization: `Bearer ${DEVICE_KEY}`, model: models[0]!.id },
      { url: `${GATEWAY}/chat/completions`, method: 'POST', authorization: `Bearer ${DEVICE_KEY}`, model: models[1]!.id },
    ]);
    expect(credential).not.toHaveBeenCalled();
    serve.dispose();
  });

  it('sends an unrouted image request to OpenRouter itself over the global fetch, the billed cost read as before', async () => {
    const sent: Upstream[] = [];
    vi.stubGlobal('fetch', recorder(sent));
    try {
      const { image, models } = await routedRuntime(() => undefined);
      for (const model of models) {
        const generated = await generateImage(image, `openrouter/${model.id}`, { prompt: 'a red fox' }, undefined);
        expect(generated.usage?.cost.total).toBe(BILLED);
      }
      expect(sent.map(({ url, authorization }) => [url, authorization])).toEqual([
        ['https://openrouter.ai/api/v1/images', `Bearer ${DEVICE_KEY}`],
        ['https://openrouter.ai/api/v1/chat/completions', `Bearer ${DEVICE_KEY}`],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('routeHostCredential', () => {
  const OPENAI = builtinApiBases([{ api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' }]);
  const ADDRESSES: BuiltinAddresses = { openai: { baseUrl: 'http://gw.example:9/v1', models: { 'gpt-own': 'http://own.example/v1' } } };
  const model = (id: string, provider = 'openai') => ({ provider, id, api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' }) as Model<Api>;

  function setup(options: { device?: boolean; routed?: boolean; baseUrl?: string } = {}) {
    const getAuth = vi.fn(async () => ({ auth: { apiKey: 'sk-x', ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}) } }));
    const runtime = { getAuth } as unknown as ModelRuntime;
    const resolved = { calls: 0 };
    routeHostCredential(runtime, {
      routeOf: () => (options.routed ? { baseUrl: 'https://device-gw.example/v1', route: 'direct' } : undefined),
      apiBases: (provider) => (provider === 'openai' ? OPENAI : undefined),
      builtinAddresses: () => ADDRESSES,
      resolvedWithDeviceCredential: async (resolve) => {
        resolved.calls += 1;
        return { value: await resolve(), device: options.device === true };
      },
    });
    return { runtime, getAuth, resolved };
  }

  const fake = createFakeRemoteHost();
  fake.setActing('client-a');
  const pinned = <T>(read: () => Promise<T>) => runPinnedTurn(fake.remote, 'panel-a', read);

  it('addresses a request the host\'s own credential serves at the host\'s own route, pinned or not', async () => {
    const { runtime } = setup();
    expect((await pinned(() => runtime.getAuth(model('gpt-6-luna'))))?.auth.baseUrl).toBe('http://gw.example:9/v1');
    expect((await pinned(() => runtime.getAuth(model('gpt-own'))))?.auth.baseUrl).toBe('http://own.example/v1');
    expect((await runtime.getAuth(model('gpt-6-luna')))?.auth.baseUrl).toBe('http://gw.example:9/v1');
  });

  it('never gives a device\'s credential the host\'s address, nor a key passed in whose source it cannot tell', async () => {
    expect((await pinned(() => setup({ device: true }).runtime.getAuth(model('gpt-6-luna'))))?.auth.baseUrl).toBeUndefined();
    const { runtime, resolved } = setup();
    expect((await pinned(() => runtime.getAuth(model('gpt-6-luna'), { apiKey: 'sk-passed' })))?.auth.baseUrl).toBeUndefined();
    expect(resolved.calls).toBe(0);
  });

  // the device's gateway is the device's, so only the device's own credential may go there
  it('refuses a request of a provider the pinned device routes when its auth resolved with the host\'s own credential', async () => {
    const { runtime, getAuth } = setup({ routed: true });
    await expect(pinned(() => runtime.getAuth(model('gpt-6-luna')))).rejects.toMatchObject({
      text: { message: 'Your device routes {0} through a gateway, so it needs its own {0} key or sign-in to run {0} on this host.', args: ['OpenAI'] },
    });
    expect(getAuth).toHaveBeenCalledTimes(1);
    expect((await pinned(() => setup({ routed: true, device: true }).runtime.getAuth(model('gpt-6-luna'))))?.auth).toEqual({ apiKey: 'sk-x' });
  });

  it('leaves a device\'s own route, an address the credential sets, another provider and a provider-level read as pi resolves them', async () => {
    expect((await pinned(() => setup({ routed: true, device: true }).runtime.getAuth(model('gpt-6-luna'))))?.auth.baseUrl).toBeUndefined();
    expect((await pinned(() => setup({ baseUrl: 'https://copilot.example' }).runtime.getAuth(model('gpt-6-luna'))))?.auth.baseUrl).toBe('https://copilot.example');
    expect((await pinned(() => setup().runtime.getAuth(model('claude', 'anthropic'))))?.auth.baseUrl).toBeUndefined();
    const { runtime, getAuth } = setup();
    expect((await pinned(() => runtime.getAuth('openai')))?.auth.baseUrl).toBeUndefined();
    expect(getAuth).toHaveBeenCalledWith('openai', undefined);
  });
});

describe('locatedDefinitions', () => {
  it('lists every provider located on a saved host, one that cannot be relayed to hosts included, and no other', () => {
    const at = (hostId: string) => ({ location: { kind: 'host' as const, hostId }, baseUrlAtWrite: 'http://127.0.0.1:1234/v1', preset: 'other' as const, secretHeaderNames: [], keyless: true, toolCalling: {} });
    const snapshot = applied(
      {
        nas: { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'm', headers: { 'X-Team': '$TEAM' } }] },
        gpu: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'google-generative-ai', models: [{ id: 'g' }] },
        stale: { baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 's' }] },
        direct: { baseUrl: 'http://127.0.0.1:2/v1', models: [{ id: 'd' }] },
        secret: { baseUrl: 'http://user:pw@127.0.0.1:3/v1', models: [{ id: 'x' }] },
        openai: { baseUrl: 'http://127.0.0.1:4/v1' },
      },
      { providers: { nas: at('h2'), gpu: at('h1'), stale: at('h1'), direct: { ...at('h1'), location: { kind: 'direct' } }, secret: at('h1'), openai: at('h1') } },
      ['stale'],
    );
    expect(buildClientModelsSource(snapshot, SOURCE_INPUTS).definitions.map((definition) => definition.id)).not.toContain('nas');
    expect(locatedDefinitions(snapshot, BUILTINS)).toEqual([
      { id: 'nas', baseUrl: 'http://127.0.0.1:1234/v1', hostId: 'h2' },
      { id: 'gpu', baseUrl: 'http://127.0.0.1:8080/v1', hostId: 'h1' },
    ]);
    expect(locatedDefinitions(undefined, BUILTINS)).toEqual([]);
  });
});

describe('relayedModelInfos', () => {
  const info = (provider: string, modelId: string, providerName: string) => ({ value: `${provider}/${modelId}`, displayName: modelId, description: '', origin: { kind: 'user' as const, provider, providerName } });
  const infos = (definitions: RelayedDefinition[], verdicts: Record<string, { reason: 'route-unsupported-api' | 'endpoint-host-offline'; field?: string }> = {}, attached = true) => relayedModelInfos({
    value: models(definitions),
    verdicts: { definitions: verdicts, builtins: {} },
    serves: (provider) => !Object.hasOwn(verdicts, provider),
    modelInfo: info,
    shown: new Set(),
    attached,
  });

  it('gives a routed model its reach line and chip by where its endpoint lives, and a direct one on this host the direct line', () => {
    const [here, onX, direct, plain] = infos([
      definition('here', { route: 'relay' }),
      definition('onx', { route: 'relay', endpointHost: { id: 'x', name: 'gpu-box', connected: true } }),
      definition('local', { endpointHost: { id: 'y', name: 'nas', connected: true } }),
      definition('plain'),
    ]);
    expect(here).toMatchObject({ reach: { message: 'Runs on this computer. This chat reaches it through this computer.' }, reachChip: { message: 'Through this computer' } });
    expect(onX).toMatchObject({ reach: { message: 'Runs on {0}. This chat reaches it through this computer.', args: ['gpu-box'] }, reachChip: { message: 'Through this computer' } });
    expect(direct).toMatchObject({ reach: { message: 'Runs on {0}. This chat reaches it directly.', args: ['nas'] }, reachChip: { message: 'On {0}', args: ['nas'] } });
    expect(plain!.reach).toBeUndefined();
  });

  it('gives each model the router kind its device relays, run or not, its preset name escaped, and none to a model without one', () => {
    const routerKinds = { m1: { type: 'preset-repo' as const, preset: 'g\u0007' }, m2: { type: 'cache' as const } };
    const kinded = (id: string) => definition(id, { models: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }], routerKinds });
    const listed = infos([kinded('lab'), kinded('far')], { far: { reason: 'endpoint-host-offline' } });
    expect(listed.map((model) => [model.value, model.routerKind, model.unavailable?.reason])).toEqual([
      ['lab/m1', { type: 'preset-repo', preset: 'g\\u0007' }, undefined],
      ['lab/m2', { type: 'cache' }, undefined],
      ['lab/m3', undefined, undefined],
      ['far/m1', { type: 'preset-repo', preset: 'g\\u0007' }, 'endpoint-host-offline'],
      ['far/m2', { type: 'cache' }, 'endpoint-host-offline'],
      ['far/m3', undefined, 'endpoint-host-offline'],
    ]);
  });

  it('marks route-unsupported-api with the API\'s name, an away endpoint host with its name and id, and a relay route of a gone client device-offline', () => {
    const [gemini, nas] = infos(
      [definition('gemini', { route: 'relay', api: 'google-generative-ai' }), definition('nas', { route: 'relay', endpointHost: { id: 'h2', name: 'nas-box', connected: false } })],
      { gemini: { reason: 'route-unsupported-api', field: 'google-generative-ai' }, nas: { reason: 'endpoint-host-offline' } },
    );
    expect(gemini).toMatchObject({ unavailable: { reason: 'route-unsupported-api' }, unavailableDetail: { api: 'Google Generative AI' } });
    expect(gemini!.reach).toBeUndefined();
    expect(nas).toMatchObject({ unavailable: { reason: 'endpoint-host-offline' }, unavailableDetail: { host: 'nas-box', hostId: 'h2' } });
    const [gone, direct] = infos([definition('far', { route: 'relay' }), definition('near')], {}, false);
    expect(gone).toMatchObject({ unavailable: { reason: 'endpoint-device-offline' } });
    expect(direct!.unavailable).toBeUndefined();
  });

  it('marks a model the host does not run with its own verdict naming its id, and runs the definition\'s other models', () => {
    const [good, bad] = relayedModelInfos({
      value: models([definition('gem', { route: 'relay', api: 'google-generative-ai', models: [{ id: 'gemini-2.5-pro' }, { id: 'tunedModels/t1' }] })]),
      verdicts: { definitions: {}, builtins: {} },
      modelVerdicts: { gem: { 'tunedModels/t1': { reason: 'route-unroutable-model-id', field: 'tunedModels/t1' } } },
      serves: () => true,
      modelInfo: info,
      shown: new Set(),
      attached: true,
    });
    expect(good).toMatchObject({ value: 'gem/gemini-2.5-pro', reachChip: { message: 'Through this computer' } });
    expect(good!.unavailable).toBeUndefined();
    expect(bad).toMatchObject({ value: 'gem/tunedModels/t1', unavailable: { reason: 'route-unroutable-model-id' }, unavailableDetail: { field: 'tunedModels/t1' } });
  });

  it('offers Add to <host> only for a built-in entry\'s models the host does not list, by the value the host lists a catalog model under', () => {
    const offered = relayedModelInfos({
      value: models([], { builtinEntries: [{ provider: 'openai', digest: 'd', models: [{ id: 'gpt-6-luna' }, { id: 'gpt-extra' }], modelOverrides: {} }] }),
      verdicts: { definitions: {}, builtins: { openai: 'add-to-host' } },
      serves: () => false,
      modelInfo: info,
      shown: new Set(['gpt-6-luna']),
      attached: true,
    });
    expect(offered.map((model) => [model.value, model.unavailable?.reason])).toEqual([['openai/gpt-extra', 'add-to-host']]);
  });

  it('shows the names of a definition the host does not run escaped, as a served one\'s are', () => {
    const [refused] = infos([definition('lab', { name: 'Lab\u202E\t', models: [{ id: 'm1', name: 'Coder\u200D' }] })], { lab: { reason: 'route-unsupported-api', field: 'google-generative-ai' } });
    expect(refused).toMatchObject({ displayName: 'Coder\\u200d', origin: { providerName: 'Lab\\u202e\\u0009' } });
  });
});

describe('remoteChatModelsState', () => {
  it('adds the chat note, the reach lines and each row\'s reason from the host\'s verdicts, and Add to <host> on an entry it lacks', () => {
    const state = remoteChatModelsState(
      {
        providers: [
          { id: 'lab', name: 'Lab', location: { kind: 'direct' } } as never,
          { id: 'fine', name: 'Fine', location: { kind: 'direct' } } as never,
          { id: 'nasllm', name: 'NAS', location: { kind: 'host', hostId: 'h2' } } as never,
          { id: 'gem', name: 'Gem', location: { kind: 'thisComputer' } } as never,
        ],
        builtins: [{ provider: 'openai' } as never, { provider: 'anthropic' } as never], chatApis: [], reservedIds: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] },
      },
      { hostId: 'h1', sharedLoopback: false },
      {
        definitions: {
          lab: { reason: 'definition-conflict', field: 'baseUrl' },
          nasllm: { reason: 'endpoint-host-offline' },
          gem: { reason: 'route-unsupported-api', field: 'google-generative-ai' },
        },
        builtins: { openai: 'add-to-host', anthropic: 'present' },
      },
      [{ id: 'h1', name: 'gpu-box', connected: true }, { id: 'h2', name: 'nas', connected: false }],
      'laptop',
      new Set(['lab', 'fine', 'nasllm', 'gem']),
    );
    expect(state.chat).toMatchObject({ hostId: 'h1', host: 'gpu-box', note: { message: 'This chat runs on {0}.', args: ['gpu-box'] } });
    expect(state.chat?.reach.thisComputer.message).toBe('This chat runs on {0} and reaches the model through this computer.');
    expect(state.chat?.reach.hosts.find((line) => line.hostId === 'h1')?.text.message).toBe('This chat runs on {0} and reaches the model directly.');
    // a chat on gpu-box reaches an endpoint on nas through this computer, which reaches nas
    expect(state.chat?.reach.hosts.find((line) => line.hostId === 'h2')?.text).toEqual({ message: 'This chat runs on {0} and reaches the model through this computer.', args: ['gpu-box'] });
    expect(state.providers[0]!.reason).toMatchObject({ reason: 'definition-conflict', detail: { field: 'baseUrl' }, text: { message: 'Your other device defines {0} differently ({1})', args: ['lab', 'baseUrl'] } });
    expect(state.providers[1]!.reason).toBeUndefined();
    // the offline host is the endpoint's, not the chat's
    expect(state.providers[2]!.reason).toMatchObject({ reason: 'endpoint-host-offline', detail: { host: 'nas', hostId: 'h2' }, text: { message: '{0} is not connected', args: ['nas'] } });
    expect(state.providers[3]!.reason).toMatchObject({ detail: { api: 'Google Generative AI' }, text: { message: '{0} models can\'t be reached through another machine', args: ['Google Generative AI'] } });
    expect(state.builtins[0]!.hostReason).toMatchObject({ reason: 'add-to-host', host: 'gpu-box' });
    expect(state.builtins[1]!.hostReason).toBeUndefined();
  });

  it('names the chat\'s host and whether it needs an update from the saved hosts, and an endpoint\'s host that needs one by its id', () => {
    const base = {
      providers: [
        { id: 'nasllm', name: 'NAS', location: { kind: 'host', hostId: 'h2' } } as never,
        { id: 'lab', name: 'Lab', location: { kind: 'direct' } } as never,
      ],
      builtins: [], chatApis: [], reservedIds: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] },
    } as unknown as Parameters<typeof remoteChatModelsState>[0];
    const verdicts = { definitions: { nasllm: { reason: 'endpoint-host-offline' as const } }, builtins: {} };
    const hosts = [{ id: 'h1', name: 'gpu-box', connected: true }, { id: 'h2', name: 'nas', connected: false, needsUpdate: true as const }];
    const state = remoteChatModelsState(base, { hostId: 'h1', sharedLoopback: false }, verdicts, hosts, 'laptop', new Set(['nasllm', 'lab']));
    expect(state.chat).toMatchObject({ hostId: 'h1', host: 'gpu-box' });
    expect(state.providers[0]!.reason).toMatchObject({ reason: 'needs-update', detail: { host: 'nas', hostId: 'h2' }, text: { message: 'Needs a newer Damocles on {0}', args: ['nas'] } });
    // the chat's own host too old to take this computer's models: each relayed row says so, naming no other host
    const renamed = [{ id: 'h1', name: 'gpu-2', connected: true, needsUpdate: true as const }, hosts[1]!];
    const old = remoteChatModelsState(base, { hostId: 'h1', sharedLoopback: false }, undefined, renamed, 'laptop', new Set(['nasllm', 'lab']));
    expect(old.chat).toMatchObject({ host: 'gpu-2' });
    expect(old.providers[1]!.reason).toMatchObject({ reason: 'needs-update', detail: { host: 'gpu-2' } });
    expect(old.providers[1]!.reason?.detail.hostId).toBeUndefined();
  });

  it('says a definition holding a chat template variable needs an update on a host whose daemon predates them, and only that one', () => {
    const base = {
      providers: [{ id: 'llama', name: 'Llama', location: { kind: 'direct' } } as never, { id: 'lab', name: 'Lab', location: { kind: 'direct' } } as never],
      builtins: [], chatApis: [], reservedIds: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] },
    } as unknown as Parameters<typeof remoteChatModelsState>[0];
    const hosts = [{ id: 'h1', name: 'gpu-box', connected: true, templateVarsNeedUpdate: true as const }];
    const state = remoteChatModelsState(base, { hostId: 'h1', sharedLoopback: false }, { definitions: {}, builtins: {} }, hosts, 'laptop', new Set(['llama', 'lab']), new Set(['llama']));
    expect(state.providers[0]!.reason).toMatchObject({ reason: 'needs-update', detail: { host: 'gpu-box' }, text: { message: 'Needs a newer Damocles on {0}', args: ['gpu-box'] } });
    expect(state.providers[1]!.reason).toBeUndefined();
    const current = remoteChatModelsState(base, { hostId: 'h1', sharedLoopback: false }, { definitions: {}, builtins: {} }, [{ id: 'h1', name: 'gpu-box', connected: true }], 'laptop', new Set(['llama', 'lab']), new Set(['llama']));
    expect(current.providers[0]!.reason).toBeUndefined();
  });

  it('says a built-in entry holding a chat template variable needs an update on a host whose daemon predates them, in place of Add to <host>', () => {
    const base = {
      providers: [],
      builtins: [{ provider: 'openai' } as never, { provider: 'anthropic' } as never], chatApis: [], reservedIds: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] },
    } as unknown as Parameters<typeof remoteChatModelsState>[0];
    const verdicts = { definitions: {}, builtins: { openai: 'add-to-host' as const, anthropic: 'add-to-host' as const } };
    const old = [{ id: 'h1', name: 'gpu-box', connected: true, templateVarsNeedUpdate: true as const }];
    const state = remoteChatModelsState(base, { hostId: 'h1', sharedLoopback: false }, verdicts, old, 'laptop', new Set(), new Set(['openai']));
    expect(state.builtins[0]!.hostReason).toEqual({ reason: 'needs-update', host: 'gpu-box', text: { message: 'Needs a newer Damocles on {0}', args: ['gpu-box'] }, action: { message: 'Update' } });
    expect(state.builtins[1]!.hostReason).toMatchObject({ reason: 'add-to-host' });
    const current = remoteChatModelsState(base, { hostId: 'h1', sharedLoopback: false }, verdicts, [{ id: 'h1', name: 'gpu-box', connected: true }], 'laptop', new Set(), new Set(['openai']));
    expect(current.builtins[0]!.hostReason).toMatchObject({ reason: 'add-to-host' });
  });

  it('says StepFun\'s extra model or route needs an update on a host whose daemon refuses them, in place of Add to <host>, and keeps Add to <host> for a model change alone', () => {
    const stepfun = (over: object) => ({ provider: 'stepfun', extras: [], overrides: [], ...over }) as never;
    const base = (builtin: never) => ({
      providers: [], builtins: [builtin], chatApis: [], reservedIds: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] },
    }) as unknown as Parameters<typeof remoteChatModelsState>[0];
    const verdicts = { definitions: {}, builtins: { stepfun: 'add-to-host' as const } };
    const old = [{ id: 'h1', name: 'gpu-box', connected: true, builtinsNeedUpdate: ['stepfun'] }];
    const current = [{ id: 'h1', name: 'gpu-box', connected: true }];
    const reasonOf = (builtin: never, hosts: typeof current) => remoteChatModelsState(base(builtin), { hostId: 'h1', sharedLoopback: false }, verdicts, hosts, 'laptop', new Set()).builtins[0]!.hostReason;
    const withExtra = stepfun({ extras: [{ id: 'step-x' }] });
    const routed = stepfun({ route: { baseUrl: 'https://gw.example.com', hostPort: 'gw.example.com', handWritten: false } });
    const changed = stepfun({ overrides: [{ modelId: 'step-5-preview', override: { name: 'S5' } }] });
    for (const builtin of [withExtra, routed]) {
      expect(reasonOf(builtin, old)).toEqual({ reason: 'needs-update', host: 'gpu-box', text: { message: 'Needs a newer Damocles on {0}', args: ['gpu-box'] }, action: { message: 'Update' } });
      expect(reasonOf(builtin, current)).toMatchObject({ reason: 'add-to-host', action: { message: 'Add to {0}', args: ['gpu-box'] } });
    }
    expect(reasonOf(changed, old)).toMatchObject({ reason: 'add-to-host' });
  });

  // such a host receives none of this computer's models, so no row there offers Add to <host>, and a route there withholds the key
  it('says every built-in provider\'s extra model, route or model change needs an update on a host whose daemon predates user models', () => {
    const builtin = (provider: string, over: object) => ({ provider, extras: [], overrides: [], ...over }) as never;
    const base = (...builtins: never[]) => ({
      providers: [], builtins, chatApis: [], reservedIds: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] },
    }) as unknown as Parameters<typeof remoteChatModelsState>[0];
    const older = [{ id: 'h1', name: 'gpu-box', connected: true, needsUpdate: true as const, builtinsNeedUpdate: builtinsNeedingUpdate([]) }];
    const state = remoteChatModelsState(base(
      builtin('deepseek', { route: { baseUrl: 'https://gw.example.com', hostPort: 'gw.example.com', handWritten: false } }),
      builtin('openai', { overrides: [{ modelId: 'gpt-5', override: { name: 'Five' } }] }),
      builtin('anthropic', { extras: [{ id: 'claude-x' }] }),
      builtin('minimax', {}),
    ), { hostId: 'h1', sharedLoopback: false }, undefined, older, 'laptop', new Set());
    const update = { reason: 'needs-update', host: 'gpu-box', text: { message: 'Needs a newer Damocles on {0}', args: ['gpu-box'] }, action: { message: 'Update' } };
    expect(state.builtins.map((row) => row.hostReason)).toEqual([update, update, update, undefined]);
  });
});
