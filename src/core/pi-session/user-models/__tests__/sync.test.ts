import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { installLogSink } from '../../../logger';
import { loadPiAi } from '../../pi-loader';
import type { UserModelsApplied, UserModelsSidecar, SidecarEntry } from '../definitions-store';
import {
  KEYLESS_PLACEHOLDER_KEY,
  bindStoredSecretsToOrigin,
  overlayRefusal,
  secretsBoundTo,
  storedSecretsWithheld,
  syncUserModels,
  userModelSecretKey,
  userModelSecretKeysOf,
  userProviderRequestKey,
  type SyncUserModelsDeps,
  type UserModelSyncRuntime,
} from '../sync';

type ProviderConfigInput = Parameters<ModelRuntime['registerProvider']>[1];
type StreamSimple = NonNullable<ProviderConfigInput['streamSimple']>;

function fakeRuntime() {
  return {
    setRuntimeApiKey: vi.fn(async () => {}),
    removeRuntimeApiKey: vi.fn(async () => {}),
    registerProvider: vi.fn(),
    unregisterProvider: vi.fn(),
  } satisfies { [K in keyof UserModelSyncRuntime]: unknown };
}

const entry = (over: Partial<SidecarEntry> = {}): SidecarEntry => ({
  location: { kind: 'direct' },
  baseUrlAtWrite: 'http://127.0.0.1:1234/v1',
  preset: 'lmstudio',
  secretHeaderNames: [],
  keyless: false,
  toolCalling: {},
  ...over,
});

const provider = (api = 'openai-completions') => ({ baseUrl: 'http://127.0.0.1:1234/v1', api, models: [{ id: 'qwen3-32b' }] });

function applied(providers: Record<string, ReturnType<typeof provider>>, sidecar: UserModelsSidecar['providers']): UserModelsApplied {
  return { config: { providers }, sidecar: { providers: sidecar, shown: {}, routes: {} }, providerErrors: new Map(), stale: [], changed: false };
}

function deps(runtime: ReturnType<typeof fakeRuntime>, secrets: Record<string, string>, stream: StreamSimple = vi.fn() as unknown as StreamSimple): SyncUserModelsDeps {
  return {
    modelRuntime: runtime as unknown as UserModelSyncRuntime,
    getSecret: async (key) => secrets[key],
    apiStream: () => stream as never,
    reservedIds: new Set(['openai']),
  };
}

describe('userModelSecretKey', () => {
  it('keys the API key and each secret header under the provider id', () => {
    expect(userModelSecretKey('lmstudio', { kind: 'apiKey' })).toBe('damocles.userModels.lmstudio/apiKey');
    expect(userModelSecretKey('lmstudio', { kind: 'header', name: 'X-Secret' })).toBe('damocles.userModels.lmstudio/header/X-Secret');
  });

  // Ids may hold "." and a hand-written id any character; the encoded id ends at the first "/".
  it('gives no two provider and slot pairs one key', () => {
    const pairs: [string, Parameters<typeof userModelSecretKey>[1]][] = [
      ['a', { kind: 'header', name: 'apiKey' }],
      ['a.header', { kind: 'apiKey' }],
      ['a', { kind: 'header', name: 'b.header.c' }],
      ['a.header.b', { kind: 'header', name: 'c' }],
      ['a/header', { kind: 'apiKey' }],
    ];
    expect(new Set(pairs.map(([id, slot]) => userModelSecretKey(id, slot))).size).toBe(pairs.length);
  });
});

describe('userModelSecretKeysOf', () => {
  it('names only the provider\'s own keys, never those of an id that extends it', () => {
    const keys = ['damocles.userModels.a/apiKey', 'damocles.userModels.a/header/X-Secret', 'damocles.userModels.a.header/apiKey', 'damocles.userModels.ab/apiKey', 'damocles.userModels.b/apiKey', 'damocles.userModels.a%2Fheader/apiKey'];
    expect([...userModelSecretKeysOf('a', keys)].sort()).toEqual(['damocles.userModels.a/apiKey', 'damocles.userModels.a/header/X-Secret']);
    expect(userModelSecretKeysOf('a/header', keys)).toEqual(['damocles.userModels.a%2Fheader/apiKey']);
  });
});

describe('syncUserModels', () => {
  // pi's error text can quote the key it failed to apply
  it('logs a provider whose secrets were not applied by the error\'s name, never its text', async () => {
    const lines: string[] = [];
    installLogSink({ appendLine: (line) => void lines.push(line), show: () => undefined, dispose: () => undefined });
    const runtime = fakeRuntime();
    runtime.setRuntimeApiKey.mockRejectedValueOnce(Object.assign(new Error('refused key sk-local'), { name: 'ModelsError' }));
    const result = await syncUserModels(applied({ lmstudio: provider() }, { lmstudio: entry() }), deps(runtime, { 'damocles.userModels.lmstudio/apiKey': 'sk-local' }));
    expect(result.failed).toEqual(['lmstudio']);
    expect(lines.join('\n')).toContain('ModelsError');
    expect(lines.join('\n')).not.toContain('sk-local');
  });

  it('applies a stored API key in memory', async () => {
    const runtime = fakeRuntime();
    const result = await syncUserModels(applied({ lmstudio: provider() }, { lmstudio: entry() }), deps(runtime, { 'damocles.userModels.lmstudio/apiKey': 'sk-local' }));
    expect(runtime.setRuntimeApiKey).toHaveBeenCalledWith('lmstudio', 'sk-local');
    expect(result.keyed).toContain('lmstudio');
  });

  it('gives a keyless server the placeholder key, since pi reports no auth without one', async () => {
    const runtime = fakeRuntime();
    await syncUserModels(applied({ ollama: provider() }, { ollama: entry({ preset: 'ollama', keyless: true }) }), deps(runtime, {}));
    expect(runtime.setRuntimeApiKey).toHaveBeenCalledWith('ollama', KEYLESS_PLACEHOLDER_KEY);
  });

  it('sends a keyless server the placeholder even when a key is stored for its id', async () => {
    const runtime = fakeRuntime();
    await syncUserModels(applied({ ollama: provider() }, { ollama: entry({ preset: 'ollama', keyless: true }) }), deps(runtime, { 'damocles.userModels.ollama/apiKey': 'sk-stale' }));
    expect(runtime.setRuntimeApiKey).toHaveBeenCalledWith('ollama', KEYLESS_PLACEHOLDER_KEY);
    expect(runtime.setRuntimeApiKey).not.toHaveBeenCalledWith('ollama', 'sk-stale');
  });

  // A hand edit that points the provider at another machine must not carry the stored secrets there.
  it('applies no stored secret to a provider whose file moved it to another origin, and still applies them after a path change', async () => {
    const secrets = { 'damocles.userModels.gateway/apiKey': 'sk-bound', 'damocles.userModels.gateway/header/X-Secret': 'hv-bound' };
    const moved = fakeRuntime();
    const stream = vi.fn((() => 'stream') as unknown as StreamSimple);
    await syncUserModels(applied({ gateway: { ...provider(), baseUrl: 'http://192.168.1.20:1234/v1' } }, { gateway: entry({ secretHeaderNames: ['X-Secret'] }) }), deps(moved, secrets, stream));
    expect(moved.setRuntimeApiKey).not.toHaveBeenCalledWith('gateway', 'sk-bound');
    for (const [, config] of moved.registerProvider.mock.calls as unknown as [string, ProviderConfigInput][]) {
      config.streamSimple?.({ id: 'qwen3-32b', provider: 'gateway', api: 'openai-completions' } as never, { messages: [] } as never, {} as never);
    }
    expect(JSON.stringify(stream.mock.calls)).not.toContain('hv-bound');

    const samePlace = fakeRuntime();
    await syncUserModels(applied({ gateway: { ...provider(), baseUrl: 'http://127.0.0.1:1234/api/v1' } }, { gateway: entry({ secretHeaderNames: ['X-Secret'] }) }), deps(samePlace, secrets));
    expect(samePlace.setRuntimeApiKey).toHaveBeenCalledWith('gateway', 'sk-bound');
  });

  // pi sends a model with its own baseUrl there (`definition.baseUrl ?? providerConfig.baseUrl`), with the provider's key.
  it('keeps the stored secrets for the models at their origin and withholds them from a model whose own address is at another', async () => {
    const runtime = fakeRuntime();
    const stream = vi.fn((() => 'stream') as unknown as StreamSimple);
    const split = { ...provider(), models: [{ id: 'near' }, { id: 'path', baseUrl: 'http://127.0.0.1:1234/other/v1' }, { id: 'far', baseUrl: 'https://elsewhere.example/v1' }] } as unknown as ReturnType<typeof provider>;
    const secrets = { 'damocles.userModels.lmstudio/apiKey': 'sk-bound', 'damocles.userModels.lmstudio/header/X-Secret': 'hv-bound' };
    await syncUserModels(applied({ lmstudio: split }, { lmstudio: entry({ secretHeaderNames: ['X-Secret'] }) }), deps(runtime, secrets, stream));
    expect(runtime.setRuntimeApiKey).toHaveBeenCalledWith('lmstudio', 'sk-bound');
    const model = (id: string, baseUrl: string) => ({ id, provider: 'lmstudio', api: 'openai-completions', baseUrl });
    const near = model('near', 'http://127.0.0.1:1234/v1');
    const path = model('path', 'http://127.0.0.1:1234/other/v1');
    const far = model('far', 'https://elsewhere.example/v1');
    expect([near, path, far, model('bad', 'not a url')].map((m) => storedSecretsWithheld(runtime, m))).toEqual([false, false, true, true]);
    expect(storedSecretsWithheld(runtime, { provider: 'other', baseUrl: 'https://elsewhere.example/v1' })).toBe(false);

    const config = runtime.registerProvider.mock.calls[0]![1] as ProviderConfigInput;
    for (const target of [near, far]) config.streamSimple!(target as never, { messages: [] } as never, { headers: { 'X-Plain': 'p' } } as never);
    const sent = stream.mock.calls.map((call) => ((call as unknown[])[2] as { headers: Record<string, string> }).headers);
    expect(sent).toEqual([{ 'X-Plain': 'p', 'X-Secret': 'hv-bound' }, { 'X-Plain': 'p' }]);
  });

  it('withholds nothing from a keyless provider or one whose stored secrets are not applied', async () => {
    const runtime = fakeRuntime();
    const far = { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'far', baseUrl: 'https://elsewhere.example/v1' }] } as unknown as ReturnType<typeof provider>;
    await syncUserModels(applied({ ollama: far, moved: { ...far, baseUrl: 'http://192.168.1.20:1234/v1' } }, { ollama: entry({ keyless: true }), moved: entry() }), deps(runtime, {
      'damocles.userModels.ollama/apiKey': 'sk-stale',
      'damocles.userModels.moved/apiKey': 'sk-bound',
    }));
    expect(storedSecretsWithheld(runtime, { provider: 'ollama', baseUrl: 'https://elsewhere.example/v1' })).toBe(false);
    expect(storedSecretsWithheld(runtime, { provider: 'moved', baseUrl: 'https://elsewhere.example/v1' })).toBe(false);
    expect(runtime.setRuntimeApiKey).not.toHaveBeenCalledWith('moved', 'sk-bound');
  });

  // A key with no entry was never bound to an origin, and while the sidecar is unknown nothing says what it was saved for.
  it('applies no stored secret to a provider with no sidecar entry, or while the sidecar is unknown', async () => {
    const secrets = { 'damocles.userModels.lmstudio/apiKey': 'sk-bound', 'damocles.userModels.lmstudio/header/X-Secret': 'hv-bound' };
    const noEntry = fakeRuntime();
    await syncUserModels(applied({ lmstudio: provider() }, {}), deps(noEntry, secrets));
    expect(noEntry.setRuntimeApiKey).not.toHaveBeenCalled();
    const unknown = fakeRuntime();
    await syncUserModels({ ...applied({ lmstudio: provider() }, {}), sidecar: undefined }, deps(unknown, secrets));
    expect(unknown.setRuntimeApiKey).not.toHaveBeenCalled();
  });

  // A hand edit of the address reads a located provider as Direct, so another machine would reach that origin.
  it('applies no stored secret saved for this computer or a host once a hand edit reads the provider as Direct', async () => {
    const secrets = { 'damocles.userModels.lmstudio/apiKey': 'sk-bound' };
    const hostFetch = vi.fn(() => (async () => new Response()) as typeof fetch);
    for (const location of [{ kind: 'thisComputer' }, { kind: 'host', hostId: 'h1' }] as const) {
      const runtime = fakeRuntime();
      const state = { ...applied({ lmstudio: { ...provider(), baseUrl: 'http://127.0.0.1:1234/api/v1' } }, { lmstudio: entry({ location }) }), stale: ['lmstudio'] };
      await syncUserModels(state, { ...deps(runtime, secrets), hostFetch });
      expect(runtime.setRuntimeApiKey).not.toHaveBeenCalled();
    }
  });

  // An extension that registers the id afterwards owns that provider, so the user's key must not stay its runtime key.
  it('removes the key it applied once the provider id is reserved', async () => {
    const runtime = fakeRuntime();
    const state = applied({ lmstudio: provider() }, { lmstudio: entry() });
    const secrets = { 'damocles.userModels.lmstudio/apiKey': 'k' };
    await syncUserModels(state, deps(runtime, secrets));
    const result = await syncUserModels(state, { ...deps(runtime, secrets), reservedIds: new Set(['openai', 'lmstudio']) });
    expect(runtime.removeRuntimeApiKey).toHaveBeenCalledWith('lmstudio');
    expect(result.keyed).toEqual([]);
  });

  it('never applies a stored secret under a built-in or extension provider id', async () => {
    const runtime = fakeRuntime();
    await syncUserModels(applied({ openai: provider() }, {}), deps(runtime, { 'damocles.userModels.openai/apiKey': 'sk-planted' }));
    expect(runtime.setRuntimeApiKey).not.toHaveBeenCalled();
    expect(runtime.removeRuntimeApiKey).not.toHaveBeenCalled();
  });

  it('applies no key to a provider that needs one and has none stored', async () => {
    const runtime = fakeRuntime();
    await syncUserModels(applied({ lmstudio: provider() }, { lmstudio: entry() }), deps(runtime, {}));
    expect(runtime.setRuntimeApiKey).not.toHaveBeenCalled();
  });

  it('registers no overlay for a provider without secret headers', async () => {
    const runtime = fakeRuntime();
    const result = await syncUserModels(applied({ lmstudio: provider() }, { lmstudio: entry() }), deps(runtime, { 'damocles.userModels.lmstudio/apiKey': 'k' }));
    expect(runtime.registerProvider).not.toHaveBeenCalled();
    expect(result.overlays).toEqual([]);
  });

  // A `$` or leading `!` in a stored value is the user's literal text, never an env reference or a command.
  it('adds secret header values literally through one overlay on the provider', async () => {
    const runtime = fakeRuntime();
    const stream = vi.fn((() => 'stream') as unknown as StreamSimple);
    const secrets = {
      'damocles.userModels.gateway/header/X-Env': '$HOME',
      'damocles.userModels.gateway/header/X-Cmd': '!echo pwned',
    };
    const result = await syncUserModels(applied({ gateway: provider() }, { gateway: entry({ secretHeaderNames: ['X-Env', 'X-Cmd'] }) }), deps(runtime, secrets, stream));
    expect(result.overlays).toEqual(['gateway']);
    expect(runtime.registerProvider).toHaveBeenCalledTimes(1);
    const [id, config] = runtime.registerProvider.mock.calls[0] as unknown as [string, ProviderConfigInput];
    expect(id).toBe('gateway');
    expect(config.api).toBe('openai-completions');
    expect(config).not.toHaveProperty('models');

    const model = { id: 'qwen3-32b', provider: 'gateway', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1234/v1' };
    expect(config.streamSimple!(model as never, { messages: [] } as never, { headers: { 'X-Plain': 'p' } } as never)).toBe('stream');
    const options = (stream.mock.calls[0] as unknown[])[2] as { headers: Record<string, string> };
    expect(options.headers).toEqual({ 'X-Plain': 'p', 'X-Env': '$HOME', 'X-Cmd': '!echo pwned' });
  });

  it('makes no pi call on a second sync with nothing changed', async () => {
    const runtime = fakeRuntime();
    const state = applied({ gateway: provider() }, { gateway: entry({ secretHeaderNames: ['X-Secret'] }) });
    const secrets = { 'damocles.userModels.gateway/apiKey': 'k', 'damocles.userModels.gateway/header/X-Secret': 's' };
    await syncUserModels(state, deps(runtime, secrets));
    const calls = () => [runtime.setRuntimeApiKey, runtime.removeRuntimeApiKey, runtime.registerProvider, runtime.unregisterProvider].map((fn) => fn.mock.calls.length);
    const before = calls();
    await syncUserModels(state, deps(runtime, secrets));
    expect(calls()).toEqual(before);
  });

  it('applies a changed key', async () => {
    const runtime = fakeRuntime();
    const state = applied({ lmstudio: provider() }, { lmstudio: entry() });
    await syncUserModels(state, deps(runtime, { 'damocles.userModels.lmstudio/apiKey': 'old' }));
    await syncUserModels(state, deps(runtime, { 'damocles.userModels.lmstudio/apiKey': 'new' }));
    expect(runtime.setRuntimeApiKey).toHaveBeenLastCalledWith('lmstudio', 'new');
  });

  it('removes the key and the overlay of a provider that is gone', async () => {
    const runtime = fakeRuntime();
    const secrets = { 'damocles.userModels.gateway/apiKey': 'k', 'damocles.userModels.gateway/header/X-Secret': 's' };
    await syncUserModels(applied({ gateway: provider() }, { gateway: entry({ secretHeaderNames: ['X-Secret'] }) }), deps(runtime, secrets));
    await syncUserModels(applied({}, {}), deps(runtime, {}));
    expect(runtime.removeRuntimeApiKey).toHaveBeenCalledWith('gateway');
    expect(runtime.unregisterProvider).toHaveBeenCalledWith('gateway');
  });

  it('removes the key of a provider whose stored key was cleared', async () => {
    const runtime = fakeRuntime();
    const state = applied({ lmstudio: provider() }, { lmstudio: entry() });
    await syncUserModels(state, deps(runtime, { 'damocles.userModels.lmstudio/apiKey': 'k' }));
    await syncUserModels(state, deps(runtime, {}));
    expect(runtime.removeRuntimeApiKey).toHaveBeenCalledWith('lmstudio');
  });
});

describe('secretsBoundTo', () => {
  const at = (baseUrl: string, models: Record<string, unknown>[] = [{ id: 'm' }]) => ({ baseUrl, models });
  const host = (hostId: string) => ({ kind: 'host' as const, hostId });

  it('binds the stored secrets to the origin and the Location they were saved with', () => {
    expect(secretsBoundTo(entry(), at('http://127.0.0.1:1234/v1'))).toBe(true);
    expect(secretsBoundTo(entry({ location: host('h1') }), at('http://127.0.0.1:1234/v1'))).toBe(true);
    expect(secretsBoundTo(entry(), at('http://127.0.0.1:1234/other'), { kind: 'direct' })).toBe(true);
    expect(secretsBoundTo(entry(), at('http://127.0.0.1:5678/v1'))).toBe(false);
  });

  // such a model is judged at each request (storedSecretsWithheld), so it does not unbind the provider's other models
  it('judges the provider by its own address, not a model\'s own address elsewhere', () => {
    expect(secretsBoundTo(entry(), at('http://127.0.0.1:1234/v1', [{ id: 'm', baseUrl: 'https://far.example/v1' }]))).toBe(true);
  });

  // The same origin reached from another machine is another server.
  it.each([
    ['Direct to a host', { kind: 'direct' }, host('h1')],
    ['a host to Direct', host('h1'), { kind: 'direct' }],
    ['one host to another', host('h1'), host('h2')],
    ['this computer to Direct', { kind: 'thisComputer' }, { kind: 'direct' }],
  ] as const)('binds none across a Location change from %s', (_name, saved, now) => {
    expect(secretsBoundTo(entry({ location: saved }), at('http://127.0.0.1:1234/v1'), now)).toBe(false);
  });

  it('binds none without an entry, to an unknown Location, or to a located provider a hand edit reads as Direct', () => {
    expect(secretsBoundTo(undefined, at('http://127.0.0.1:1234/v1'))).toBe(false);
    expect(secretsBoundTo(entry({ location: { kind: 'unknown' } }), at('http://127.0.0.1:1234/v1'))).toBe(false);
    expect(secretsBoundTo(entry({ location: host('h1') }), at('http://127.0.0.1:1234/api/v1'))).toBe(false);
    expect(secretsBoundTo(entry(), at('http://127.0.0.1:1234/api/v1'))).toBe(true);
    expect(secretsBoundTo(entry(), undefined)).toBe(false);
  });
});

describe('overlayRefusal', () => {
  it('refuses a model of another API on a provider whose overlay covers one API, and only there', async () => {
    const runtime = fakeRuntime();
    await syncUserModels(
      applied({ gateway: provider(), lmstudio: provider() }, { gateway: entry({ secretHeaderNames: ['X-Secret'] }), lmstudio: entry() }),
      deps(runtime, { 'damocles.userModels.gateway/header/X-Secret': 's' }),
    );
    const pi = runtime as unknown as UserModelSyncRuntime;
    expect(overlayRefusal(pi, 'gateway', { api: 'openai-completions' })).toBeUndefined();
    expect(overlayRefusal(pi, 'gateway', { api: 'anthropic-messages' })).toBe('uncovered');
    expect(overlayRefusal(pi, 'lmstudio', { api: 'anthropic-messages' })).toBeUndefined();
  });

  it('sends a provider located on a host through that host\'s fetch, and fails closed where none exists or its API takes no fetch', async () => {
    const runtime = fakeRuntime();
    const stream = vi.fn((() => 'stream') as unknown as StreamSimple);
    const hostFetch = vi.fn(() => (async () => new Response()) as typeof fetch);
    const state = applied(
      { nas: provider(), gem: provider('google-generative-ai'), bedrock: provider('bedrock-converse-stream'), here: provider(), plain: provider() },
      { nas: entry({ location: { kind: 'host', hostId: 'h2' } }), gem: entry({ location: { kind: 'host', hostId: 'h2' } }), bedrock: entry({ location: { kind: 'host', hostId: 'h2' } }), here: entry({ location: { kind: 'thisComputer' } }), plain: entry() },
    );
    const result = await syncUserModels(state, { ...deps(runtime, {}, stream), hostFetch });
    expect(result.overlays).toEqual(['nas', 'gem']);
    const config = runtime.registerProvider.mock.calls[0]![1] as ProviderConfigInput;
    config.streamSimple!({ id: 'qwen3-32b', provider: 'nas', api: 'openai-completions' } as never, { messages: [] } as never, {} as never);
    expect(hostFetch).toHaveBeenCalledWith('h2', 'nas');
    expect((stream.mock.calls[0] as unknown[])[2]).toHaveProperty('fetch');
    const pi = runtime as unknown as UserModelSyncRuntime;
    expect(overlayRefusal(pi, 'nas', { api: 'openai-completions' })).toBeUndefined();
    expect(overlayRefusal(pi, 'gem', { api: 'google-generative-ai' })).toBeUndefined();
    expect(overlayRefusal(pi, 'bedrock', { api: 'bedrock-converse-stream' })).toBe('uncovered');
    expect(overlayRefusal(pi, 'here', { api: 'openai-completions' })).toBeUndefined();
    expect(overlayRefusal(pi, 'plain', { api: 'openai-completions' })).toBeUndefined();

    // VS Code and a host's own engine reach no host: every location but Direct runs nowhere
    const bare = fakeRuntime();
    await syncUserModels(state, deps(bare, {}, stream));
    expect(bare.registerProvider).not.toHaveBeenCalled();
    const unrouted = bare as unknown as UserModelSyncRuntime;
    expect(overlayRefusal(unrouted, 'nas', { api: 'openai-completions' })).toBe('uncovered');
    expect(overlayRefusal(unrouted, 'here', { api: 'openai-completions' })).toBe('uncovered');
    expect(overlayRefusal(unrouted, 'plain', { api: 'openai-completions' })).toBeUndefined();
  });

  it('forgets the refusal of a provider that left the file or whose id became reserved', async () => {
    const runtime = fakeRuntime();
    const here = entry({ location: { kind: 'thisComputer' } });
    await syncUserModels(applied({ here: provider(), gone: provider() }, { here, gone: here }), deps(runtime, {}));
    const pi = runtime as unknown as UserModelSyncRuntime;
    expect(overlayRefusal(pi, 'here', { api: 'openai-completions' })).toBe('uncovered');
    expect(overlayRefusal(pi, 'gone', { api: 'openai-completions' })).toBe('uncovered');
    await syncUserModels(applied({ here: provider() }, { here }), { ...deps(runtime, {}), reservedIds: new Set(['here']) });
    expect(overlayRefusal(pi, 'here', { api: 'openai-completions' })).toBeUndefined();
    expect(overlayRefusal(pi, 'gone', { api: 'openai-completions' })).toBeUndefined();
  });

  // Without the sidecar a host's loopback endpoint would read as Direct and run on this computer's loopback.
  it('refuses every user provider while the sidecar is unknown, and one whose location this version cannot read', async () => {
    const runtime = fakeRuntime();
    const hostFetch = vi.fn(() => (async () => new Response()) as typeof fetch);
    const unknown: UserModelsApplied = { ...applied({ nas: provider(), plain: provider() }, {}), sidecar: undefined };
    await syncUserModels(unknown, { ...deps(runtime, {}), hostFetch });
    const pi = runtime as unknown as UserModelSyncRuntime;
    expect(overlayRefusal(pi, 'nas', { api: 'openai-completions' })).toBe('uncovered');
    expect(overlayRefusal(pi, 'plain', { api: 'openai-completions' })).toBe('uncovered');

    const newer = fakeRuntime();
    await syncUserModels(applied({ cluster: provider(), plain: provider() }, { cluster: entry({ location: { kind: 'unknown' } }), plain: entry() }), { ...deps(newer, {}), hostFetch });
    expect(newer.registerProvider).not.toHaveBeenCalled();
    expect(overlayRefusal(newer as unknown as UserModelSyncRuntime, 'cluster', { api: 'openai-completions' })).toBe('uncovered');
    expect(overlayRefusal(newer as unknown as UserModelSyncRuntime, 'plain', { api: 'openai-completions' })).toBeUndefined();
  });
});

describe('stored secrets in pi\'s own requests', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A real pi model runtime over `providers` as models.applied.json, with Damocles' sync and request binding applied. */
  async function piRuntime(providers: Record<string, unknown>, sidecar: UserModelsSidecar['providers'], secrets: Readonly<Record<string, string>>) {
    if (!(await loadPiAi())) throw new Error('pi-ai failed to load');
    const dir = mkdtempSync(join(tmpdir(), 'damocles-sync-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'models.applied.json'), JSON.stringify({ providers }));
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: join(dir, 'models.applied.json'), refreshOnCreate: false });
    const compat = await import('@earendil-works/pi-ai/compat');
    const state = { config: { providers }, sidecar: { providers: sidecar, shown: {}, routes: {} }, providerErrors: new Map(), stale: [], changed: false } as unknown as UserModelsApplied;
    await syncUserModels(state, { modelRuntime: runtime, getSecret: async (key) => secrets[key], apiStream: (api) => compat.getApiProvider(api as never)?.streamSimple as never, reservedIds: new Set() });
    bindStoredSecretsToOrigin(runtime);
    return runtime;
  }

  /** Every header value of each request pi sends for `models`, by model id. */
  async function sentHeaders(runtime: ModelRuntime, provider: string, models: readonly string[]): Promise<Record<string, string[]>> {
    const sent: Record<string, string[]> = {};
    for (const id of models) {
      const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
        (sent[id] ??= []).push(...[...headers].map(([name, value]) => `${name}: ${value}`));
        return new Response('{}', { status: 500 });
      }) as typeof globalThis.fetch;
      const model = runtime.getModel(provider, id)!;
      await runtime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { fetch, maxRetries: 0 } as never).result();
    }
    return sent;
  }

  it.each([
    ['as pi\'s API client sends it', {}],
    ['as an authHeader bearer', { authHeader: true }],
  ])('sends the stored key and secret header values to the provider\'s origin only, %s', async (_label, extra) => {
    const runtime = await piRuntime(
      { lan: { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', ...extra, models: [{ id: 'near' }, { id: 'far', baseUrl: 'https://elsewhere.example/v1', headers: { 'X-Own': 'own' } }] } },
      { lan: entry({ secretHeaderNames: ['X-Secret'] }) },
      { 'damocles.userModels.lan/apiKey': 'sk-bound', 'damocles.userModels.lan/header/X-Secret': 'hv-bound' },
    );
    const sent = await sentHeaders(runtime, 'lan', ['near', 'far']);
    expect(sent['near']).toEqual(expect.arrayContaining(['authorization: Bearer sk-bound', 'x-secret: hv-bound']));
    expect(sent['far']).toEqual(expect.arrayContaining(['x-own: own']));
    expect(sent['far']!.join('\n')).not.toMatch(/sk-bound|hv-bound/);
  }, 60_000);

  it('resolves a router\'s key as pi resolves a request\'s: the stored key, else the file\'s, and the file\'s alone once the stored one is not bound', async () => {
    vi.stubEnv('LLAMA_ROUTER_TEST_KEY', 'sk-env');
    const router = { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions', apiKey: '$LLAMA_ROUTER_TEST_KEY', models: [{ id: 'm' }] };
    const moved = { ...router, baseUrl: 'http://192.168.1.20:8080/v1' };
    const saved = entry({ baseUrlAtWrite: router.baseUrl });
    const secrets = { 'damocles.userModels.stored/apiKey': 'sk-stored', 'damocles.userModels.moved/apiKey': 'sk-stored' };
    const runtime = await piRuntime(
      { stored: router, file: router, moved, keyless: router },
      { stored: saved, file: saved, moved: saved, keyless: entry({ baseUrlAtWrite: router.baseUrl, keyless: true }) },
      secrets,
    );
    const key = (providerId: string, definition: Record<string, unknown>, over: Partial<SidecarEntry> = {}) => userProviderRequestKey({
      runtime, providerId, entry: { ...saved, ...over }, definition, storedKey: async () => (secrets as Record<string, string>)[`damocles.userModels.${providerId}/apiKey`],
    });
    expect(await key('stored', router)).toBe('sk-stored');
    expect(await key('file', router)).toBe('sk-env');
    expect(await key('moved', moved)).toBe('sk-env');
    expect(await key('keyless', router, { keyless: true })).toBeUndefined();
    // pi's chat request resolves the same keys
    expect((await runtime.getAuth('stored'))?.auth.apiKey).toBe('sk-stored');
    expect((await runtime.getAuth('file'))?.auth.apiKey).toBe('sk-env');
    expect((await runtime.getAuth('moved'))?.auth.apiKey).toBe('sk-env');
  }, 60_000);

  // a runtime key the sync has not yet removed after the address moved
  it('takes no stored credential from pi for an address the stored key is not bound to', async () => {
    const stale = { getAuth: async () => ({ auth: { apiKey: 'sk-stored' }, source: 'stored credential' }) } as unknown as Pick<ModelRuntime, 'getAuth'>;
    const key = (baseUrl: string, runtime: Pick<ModelRuntime, 'getAuth'> | null = stale) =>
      userProviderRequestKey({ runtime, providerId: 'r', entry: entry(), definition: { baseUrl }, storedKey: async () => 'sk-stored' });
    expect(await key('http://192.168.1.20:1234/v1')).toBeUndefined();
    expect(await key('http://127.0.0.1:1234/v1')).toBe('sk-stored');
    expect(await key('http://192.168.1.20:1234/v1', null)).toBeUndefined();
  });
});
