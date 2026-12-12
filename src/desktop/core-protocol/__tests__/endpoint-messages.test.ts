import { describe, expect, it } from 'vitest';
import { ENDPOINT_BODY_MAX_BYTES, ENDPOINT_CHUNK_MAX_BYTES, ENDPOINT_HEADER_VALUE_MAX, ENDPOINT_HEADERS_MAX, ENDPOINT_SUFFIX_MAX, ENDPOINT_URL_MAX } from '../../../shared/endpoint-relay';
import { clientModelsOf, MAX_RELAYED_HOST_NAME_CHARS, MAX_RELAYED_TEXT_CHARS } from '../../../shared/remote-user';
import { USER_MODEL_BOUNDS } from '../../../shared/user-models';
import { CORE_TO_MAIN, MAIN_TO_CORE } from '../messages';
import { INVALID } from '../schema';

const HANDLE = '0123456789abcdef0123456789abcdef';
const ASKER = { hostId: 'h1', attachId: 'a'.repeat(32) };
const OPEN = { method: 'POST', headers: [['content-type', 'application/json']], bodyBytes: 10, purpose: 'model' };
const USER_TARGET = { definitionId: 'my-llm', suffix: '/chat/completions' };

// every hop parses with the same shapes, so one table's parser stands for the family
const userOpen = (params: unknown): unknown => CORE_TO_MAIN.requests['user.endpoint.open'].params(params);
const serveOpen = (params: unknown): unknown => MAIN_TO_CORE.requests['endpoint.serve.open'].params(params);
const viaHostOpen = (params: unknown): unknown => CORE_TO_MAIN.requests['endpoint.viaHost.open'].params(params);
const executeOpen = (params: unknown): unknown => MAIN_TO_CORE.requests['endpoint.execute.open'].params(params);
const write = (params: unknown): unknown => MAIN_TO_CORE.requests['endpoint.execute.write'].params(params);
const read = (result: unknown): unknown => CORE_TO_MAIN.requests['user.endpoint.read'].result(result);
const head = (result: unknown): unknown => MAIN_TO_CORE.requests['endpoint.execute.head'].result(result);

describe('the routed-endpoint calls\' schema bounds', () => {
  it('takes an open within its bounds, on every family', () => {
    expect(userOpen({ clientId: 'device-a', target: USER_TARGET, ...OPEN })).not.toBe(INVALID);
    expect(serveOpen({ asker: ASKER, target: USER_TARGET, ...OPEN })).not.toBe(INVALID);
    expect(viaHostOpen({ target: { hostId: 'h1', url: 'http://127.0.0.1:8080/v1/models' }, ...OPEN, purpose: 'probe' })).not.toBe(INVALID);
    expect(viaHostOpen({ target: { hostId: 'h1', url: 'http://127.0.0.1:8080/v1/models', definitionId: 'my-llm', askedBy: 'h2' }, ...OPEN })).toMatchObject({ target: { askedBy: 'h2' } });
    expect(executeOpen({ target: { url: 'http://127.0.0.1:8080/v1/models' }, ...OPEN })).not.toBe(INVALID);
  });

  it('refuses a method outside GET, POST and DELETE, an unknown purpose, a body past 64 MiB and a negative one', () => {
    for (const bad of [{ method: 'PUT' }, { method: 'get' }, { purpose: 'tool' }, { bodyBytes: ENDPOINT_BODY_MAX_BYTES + 1 }, { bodyBytes: -1 }, { bodyBytes: 1.5 }]) {
      expect(userOpen({ clientId: 'device-a', target: USER_TARGET, ...OPEN, ...bad }), JSON.stringify(bad)).toBe(INVALID);
    }
    expect(userOpen({ clientId: 'device-a', target: USER_TARGET, ...OPEN, bodyBytes: ENDPOINT_BODY_MAX_BYTES })).not.toBe(INVALID);
  });

  it('refuses more headers than the bound, a header name that is no token, and a value too long or holding CR, LF or NUL', () => {
    const withHeaders = (headers: unknown): unknown => executeOpen({ target: { url: 'http://h/' }, ...OPEN, headers });
    expect(withHeaders(Array.from({ length: ENDPOINT_HEADERS_MAX }, (_, i) => [`x-h${i}`, 'v']))).not.toBe(INVALID);
    expect(withHeaders(Array.from({ length: ENDPOINT_HEADERS_MAX + 1 }, (_, i) => [`x-h${i}`, 'v']))).toBe(INVALID);
    expect(withHeaders([['x-a', 'v'.repeat(ENDPOINT_HEADER_VALUE_MAX)]])).not.toBe(INVALID);
    for (const bad of [[['x-a', 'v'.repeat(ENDPOINT_HEADER_VALUE_MAX + 1)]], [['bad name', 'v']], [['', 'v']], [['x-a', 'a\r\nInjected: 1']], [['x-a', 'a\u0000']], [['x-a', 'ŝ']], [['x-a']], [['x-a', 'v', 'extra']], [{ name: 'x-a', value: 'v' }]]) {
      expect(withHeaders(bad), JSON.stringify(bad)).toBe(INVALID);
    }
  });

  it('refuses a suffix or URL past its bound, a definition id that is no provider id, and an attach id that is not 32 hex', () => {
    expect(userOpen({ clientId: 'device-a', target: { ...USER_TARGET, suffix: '/'.padEnd(ENDPOINT_SUFFIX_MAX + 1, 'a') }, ...OPEN })).toBe(INVALID);
    expect(userOpen({ clientId: 'device-a', target: { ...USER_TARGET, definitionId: '../x' }, ...OPEN })).toBe(INVALID);
    expect(executeOpen({ target: { url: `http://h/${'a'.repeat(ENDPOINT_URL_MAX)}` }, ...OPEN })).toBe(INVALID);
    expect(executeOpen({ target: { url: '' }, ...OPEN })).toBe(INVALID);
    expect(serveOpen({ asker: { hostId: 'h1', attachId: 'A'.repeat(32) }, target: USER_TARGET, ...OPEN })).toBe(INVALID);
    expect(serveOpen({ target: USER_TARGET, ...OPEN })).toBe(INVALID);
  });

  it('takes a chunk of at most 256 KiB as bytes under a 32-hex handle, and refuses any other handle or a longer chunk', () => {
    expect(write({ handle: HANDLE, offset: 0, data: new Uint8Array(ENDPOINT_CHUNK_MAX_BYTES) })).not.toBe(INVALID);
    expect(write({ handle: HANDLE, offset: 0, data: new Uint8Array(ENDPOINT_CHUNK_MAX_BYTES + 1) })).toBe(INVALID);
    expect(write({ handle: HANDLE, offset: 0, data: 'text' })).toBe(INVALID);
    expect(write({ handle: HANDLE, offset: ENDPOINT_BODY_MAX_BYTES + 1, data: new Uint8Array(1) })).toBe(INVALID);
    for (const handle of [HANDLE.toUpperCase(), HANDLE.slice(1), `${HANDLE}0`, '../etc']) expect(write({ handle, offset: 0, data: new Uint8Array(1) }), handle).toBe(INVALID);
    expect(read({ data: new Uint8Array(ENDPOINT_CHUNK_MAX_BYTES + 1), done: false })).toBe(INVALID);
    expect(read({ data: new Uint8Array(3), done: true })).not.toBe(INVALID);
  });

  it('takes a head as pending, or answered with a status in 100..599 and bounded headers', () => {
    expect(head({ state: 'pending' })).toEqual({ state: 'pending' });
    expect(head({ state: 'answered', status: 200, headers: [['content-type', 'text/event-stream']] })).not.toBe(INVALID);
    expect(head({ state: 'answered', status: 99, headers: [] })).toBe(INVALID);
    expect(head({ state: 'answered', status: 600, headers: [] })).toBe(INVALID);
    expect(head({ state: 'done' })).toBe(INVALID);
  });
});

describe('user.models.located', () => {
  const located = (result: unknown): unknown => MAIN_TO_CORE.requests['user.models.located'].result(result);

  it('takes each host-located definition by provider id, host id and a bounded base, at most 64 of them', () => {
    expect(located([{ id: 'raw-on-x', hostId: 'x', baseUrl: 'http://127.0.0.1:8081/v1' }])).not.toBe(INVALID);
    expect(located([{ id: '../x', hostId: 'x', baseUrl: 'http://h/v1' }])).toBe(INVALID);
    expect(located([{ id: 'a', hostId: 'x', baseUrl: '' }])).toBe(INVALID);
    expect(located([{ id: 'a', hostId: 'x', baseUrl: `http://h/${'a'.repeat(ENDPOINT_URL_MAX)}` }])).toBe(INVALID);
    expect(located(Array.from({ length: 65 }, (_, i) => ({ id: `p${i}`, hostId: 'x', baseUrl: 'http://h/v1' })))).toBe(INVALID);
  });
});

describe('a relayed definition\'s endpointHost', () => {
  const definition = (extra: Record<string, unknown>): Record<string, unknown> =>
    ({ id: 'on-x', digest: 'a'.repeat(64), name: 'On X', api: 'openai-completions', route: 'relay', baseUrl: 'http://127.0.0.1:11434/v1', headerNames: [], models: [], ...extra });
  const kept = (extra: Record<string, unknown>): unknown => clientModelsOf({ definitions: [definition(extra)], builtinEntries: [], shown: {} })?.models.definitions[0];

  it('keeps a bounded host id, name and connected state on a relay route, a $ in the name included', () => {
    expect(kept({ endpointHost: { id: 'x-1', name: 'build $box', connected: false, extra: 1 } })).toMatchObject({ endpointHost: { id: 'x-1', name: 'build $box', connected: false } });
    expect(kept({})).not.toHaveProperty('endpointHost');
  });

  it('keeps it on a direct route too, the receiving host\'s own endpoint', () => {
    expect(kept({ route: 'direct', endpointHost: { id: 'x', name: 'X', connected: true } })).toMatchObject({ route: 'direct', endpointHost: { id: 'x', name: 'X', connected: true } });
  });

  it('refuses the definition for a host on a gateway route, an id that is no host id, a name past its bound or empty, or no connected state', () => {
    for (const bad of [
      { baseUrl: undefined, builtinBaseUrl: 'http://127.0.0.1:4000/v1', endpointHost: { id: 'x', name: 'X', connected: true } },
      { endpointHost: { id: '../x', name: 'X', connected: true } },
      { endpointHost: { id: 'x', name: 'X'.repeat(MAX_RELAYED_HOST_NAME_CHARS + 1), connected: true } },
      { endpointHost: { id: 'x', name: '', connected: true } },
      { endpointHost: { id: 'x', name: 'X' } },
      { endpointHost: 'x' },
    ]) expect(kept(bad), JSON.stringify(bad)).toBeUndefined();
  });
});

describe('a relayed definition\'s router kinds', () => {
  const kept = (routerKinds: unknown): unknown => clientModelsOf({
    definitions: [{ id: 'home', digest: 'a'.repeat(64), name: 'Home', api: 'openai-completions', route: 'direct', baseUrl: 'http://127.0.0.1:8080/v1', headerNames: [], models: [{ id: 'gemma' }, { id: 'g/gemma:Q8_0' }], routerKinds }],
    builtinEntries: [],
    shown: {},
  })?.models.definitions[0];

  it('keeps each kind this version knows of a model of the definition, rebuilt field by field, and drops a kind of an unknown type alone', () => {
    expect(kept({ gemma: { type: 'preset', extra: 1 }, 'g/gemma:Q8_0': { type: 'preset-repo', preset: 'gemma' } })).toMatchObject({
      routerKinds: { gemma: { type: 'preset' }, 'g/gemma:Q8_0': { type: 'preset-repo', preset: 'gemma' } },
    });
    expect((kept({ gemma: { type: 'preset', extra: 1 } }) as { routerKinds: Record<string, unknown> }).routerKinds['gemma']).toEqual({ type: 'preset' });
    expect((kept({ gemma: { type: 'tomorrow' }, 'g/gemma:Q8_0': { type: 'cache' } }) as { routerKinds: unknown }).routerKinds).toEqual({ 'g/gemma:Q8_0': { type: 'cache' } });
    expect(kept({ gemma: { type: 'tomorrow' } })).not.toHaveProperty('routerKinds');
    expect(kept(undefined)).not.toHaveProperty('routerKinds');
  });

  it('refuses the definition for a kind of a model it lacks, a preset name holding $ or ! or past its bound, or a kind with no type', () => {
    for (const bad of [
      { other: { type: 'cache' } },
      { gemma: { type: 'preset-repo', preset: '$HOME' } },
      { gemma: { type: 'preset-draft', preset: '!cmd' } },
      { gemma: { type: 'preset-repo', preset: 'p'.repeat(MAX_RELAYED_TEXT_CHARS + 1) } },
      { gemma: { type: 'preset-repo' } },
      { gemma: 'cache' },
      { gemma: {} },
      ['cache'],
    ]) expect(kept(bad), JSON.stringify(bad)).toBeUndefined();
  });
});

describe('a chat template variable in a relayed definition', () => {
  const kwargs = { x: { $var: 'thinking.enabled' } };
  const kept = (model: Record<string, unknown>): unknown => clientModelsOf({
    definitions: [{ id: 'lab', digest: 'a'.repeat(64), name: 'Lab', api: 'openai-completions', route: 'direct', baseUrl: 'https://llm.example.com/v1', headerNames: [], models: [{ id: 'm1', ...model }] }],
    builtinEntries: [{ provider: 'openai', digest: 'b'.repeat(64), models: [{ id: 'gpt-x', ...model }], modelOverrides: {} }],
    shown: {},
  })?.models;

  it('is kept directly under a model\'s own compat.chatTemplateKwargs, in a definition and a built-in entry', () => {
    expect(kept({ compat: { chatTemplateKwargs: kwargs } })).toMatchObject({ definitions: [{ id: 'lab' }], builtinEntries: [{ provider: 'openai' }] });
  });

  it('refuses the definition and the entry for one under another field of the model, deeper in its compat, or inside a kwarg value', () => {
    for (const bad of [
      { samplingParams: { compat: { chatTemplateKwargs: kwargs } } },
      { compat: { foo: { compat: { chatTemplateKwargs: kwargs } } } },
      { compat: { chatTemplateKwargs: { compat: { chatTemplateKwargs: kwargs } } } },
    ]) expect(kept(bad), JSON.stringify(bad)).toMatchObject({ definitions: [], builtinEntries: [] });
  });
});

describe('a relayed built-in entry\'s model changes', () => {
  const entry = (modelOverrides: Record<string, unknown>): Record<string, unknown> => ({ provider: 'openai', digest: 'b'.repeat(64), models: [], modelOverrides });
  const kept = (modelOverrides: Record<string, unknown>): unknown => clientModelsOf({ definitions: [], builtinEntries: [entry(modelOverrides)], shown: {} })?.models.builtinEntries[0];

  it('keeps a change of the fields a host rebuilds', () => {
    expect(kept({ 'gpt-5': { name: 'Five', contextWindow: 1000, compat: { supportsDeveloperRole: false } } })).toMatchObject({ modelOverrides: { 'gpt-5': { name: 'Five', contextWindow: 1000 } } });
  });

  it('keeps a chat template variable under a change\'s own compat, and refuses the entry for one under another field or deeper', () => {
    const kwargs = { x: { $var: 'thinking.enabled' } };
    expect(kept({ 'gpt-5': { compat: { chatTemplateKwargs: kwargs, chatTemplateArgs: { b: { $var: 'thinking.budget' } } } } }))
      .toMatchObject({ modelOverrides: { 'gpt-5': { compat: { chatTemplateKwargs: kwargs, chatTemplateArgs: { b: { $var: 'thinking.budget' } } } } } });
    for (const bad of [
      { samplingParams: { compat: { chatTemplateKwargs: kwargs } } },
      { compat: { foo: { compat: { chatTemplateKwargs: kwargs } } } },
      { compat: { chatTemplateKwargs: { compat: { chatTemplateKwargs: kwargs } } } },
    ]) expect(kept({ 'gpt-5': bad }), JSON.stringify(bad)).toBeUndefined();
  });

  it('refuses the entry for a change of a field the wire does not carry, or more changes than a provider may have models', () => {
    expect(kept({ 'gpt-5': { name: 'Five', promptCache: { retention: 'long' } } })).toBeUndefined();
    expect(kept(Object.fromEntries(Array.from({ length: USER_MODEL_BOUNDS.modelsPerProvider + 1 }, (_, i) => [`m${i}`, { name: `M${i}` }])))).toBeUndefined();
  });
});
