import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFauxCore, fauxAssistantMessage, type Credential } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { ClientSnapshots, ClientTopic, RemoteHost } from '../../../platform/remote-host';
import { CREDENTIAL_CLIENT_ABSENT, MAX_BROKER_EXPIRES_IN_MS, MAX_PLAN_MODEL_ID_CHARS, MAX_PLAN_MODEL_IDS, type BrokerAnswer, type ClientModels, type HeldAuth } from '../../../shared/remote-user';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { createFakeRemoteHost } from '../../../__mocks__/fake-remote-host';
import { runPinnedSubcall, runPinnedTurn } from '../../client-snapshots';
import { installPlatform } from '../../platform-host';
import { installLogSink } from '../../logger';
import { initPiLoader } from '../pi-loader';
import { BrokeredCredentialStore, MIN_VALIDITY_MS, oauthAnswerOf, pinRunStarts, RELAYED_DIGEST_ENV, resolvedWithDeviceCredential, STATUS_ONLY_KEY, statusCredentialOf } from '../credential-broker';
import { sessionNoteDelivery } from '../note-delivery';
import { PiRuntime } from '../pi-runtime';
import { resolveEnabledModels } from '../subagents/enabled-models';
import { withSettingsPolicy } from '../settings-policy';

const HOUR = 60 * 60 * 1000;

// a detach keeps the client's last clientAuth, as core-host/platform/clients.ts does
function remoteHost(answer: (provider: string, clientId: string) => Promise<BrokerAnswer>) {
  let acting: string | undefined = 'client-a';
  const auth = new Map<string, HeldAuth>();
  const attached = new Set<string>(['client-a', 'client-b']);
  const listeners = new Set<(change: { topic: ClientTopic; clientId?: string; before?: unknown }) => void>();
  const clients: ClientSnapshots = {
    actor: () => undefined,
    acting: () => acting,
    attached: (id) => attached.has(id),
    anyAttached: () => attached.size > 0,
    attachedClients: () => [...attached],
    auth: (id) => auth.get(id),
    user: () => undefined,
    policy: () => undefined,
    editor: () => undefined,
    terminal: () => undefined,
    language: () => undefined,
    mcp: () => undefined,
    mcpPending: () => undefined,
    mcpClients: () => [],
    forges: () => undefined,
    models: () => undefined,
    features: () => undefined,
    onDidChange: (cb) => {
      listeners.add(cb);
      return { dispose: () => listeners.delete(cb) };
    },
  };
  const credentials = vi.fn(answer);
  const runProviders = vi.fn();
  const remote: RemoteHost = {
    hostId: 'h', clients, agentSocket: () => undefined, credentials, speak: vi.fn(), runProviders, runConfiguredProviders: vi.fn(), browserTool: vi.fn(), browserRelease: vi.fn(), browserDiscard: vi.fn(), shellOutput: () => ({ write: () => undefined, end: () => undefined }),
    memorySearch: vi.fn(), memoryProfile: vi.fn(), memoryResolve: vi.fn(), memoryApply: vi.fn(), memoryList: vi.fn(), heldMemoryChanged: vi.fn(), mcpCall: vi.fn(), mcpResources: vi.fn(), mcpReadResource: vi.fn(), forgeTool: vi.fn(), forgeDescribe: vi.fn(), modelVerdicts: vi.fn(async () => undefined), windowsLinks: vi.fn(), windowsLinksRelease: vi.fn(), endpoint: vi.fn(), themeCall: vi.fn(), onThemeShowEnded: () => ({ dispose: () => undefined }),
    onThemeInstallUpdated: () => ({ dispose: () => undefined }), onThemeInstallProgress: () => ({ dispose: () => undefined }),
    onThemeInstallExpired: () => ({ dispose: () => undefined }),
    onThemeScreenshotGone: () => ({ dispose: () => undefined }),
  };
  return {
    remote,
    credentials,
    runProviders,
    setActing: (id: string | undefined) => { acting = id; },
    setAuth: (clientId: string, value: HeldAuth | undefined) => {
      const before = auth.get(clientId);
      if (value === undefined) attached.delete(clientId);
      else {
        attached.add(clientId);
        auth.set(clientId, value);
      }
      for (const cb of [...listeners]) cb({ topic: 'clientAuth', clientId, before });
    },
  };
}

const oauth = (access: string, expiresIn: number): BrokerAnswer => ({ type: 'oauth', access, expiresIn, refresh: '', accountId: 'acct-1' });

describe('BrokeredCredentialStore', () => {
  it('never calls modify\'s fn, which would refresh with the empty refresh token, and asks the client instead', async () => {
    const host = remoteHost(async () => oauth('fresh', HOUR));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    const fn = vi.fn(async (current: Credential | undefined) => current);
    const result = await runPinnedTurn(host.remote, 'panel-1', () => broker.modify('anthropic', fn));
    expect(fn).not.toHaveBeenCalled();
    expect(host.credentials).toHaveBeenCalledWith('anthropic', 'client-a');
    expect(result).toMatchObject({ type: 'oauth', access: 'fresh', refresh: '' });
  });

  it('serves the cached credential while it stays valid past pi\'s 5 minute minimum, then asks again', async () => {
    let now = 1_000_000;
    let n = 0;
    const host = remoteHost(async () => oauth(`token-${++n}`, MIN_VALIDITY_MS + 60_000));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn(), now: () => now });
    const read = () => runPinnedTurn(host.remote, 'panel-1', () => broker.read('anthropic'));
    expect(await read()).toMatchObject({ access: 'token-1' });
    expect(await read()).toMatchObject({ access: 'token-1' });
    expect(host.credentials).toHaveBeenCalledTimes(1);
    now += 61_000;
    expect(await read()).toMatchObject({ access: 'token-2' });
    expect(host.credentials).toHaveBeenCalledTimes(2);
  });

  it('asks once for concurrent reads of one provider', async () => {
    const host = remoteHost(async () => oauth('one', HOUR));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    await runPinnedTurn(host.remote, 'panel-1', () => Promise.all([broker.read('openai'), broker.read('openai'), broker.read('openai')]));
    expect(host.credentials).toHaveBeenCalledTimes(1);
  });

  it.each([HOUR, -HOUR])('keeps expiresIn valid for the same span on a target clock %d ms off the client\'s', async (skew) => {
    const clientNow = 5_000_000_000;
    const targetNow = clientNow + skew;
    const host = remoteHost(async () => oauth('t', 30 * 60 * 1000));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn(), now: () => targetNow });
    const credential = await runPinnedTurn(host.remote, 'panel-1', () => broker.read('anthropic'));
    expect(credential).toMatchObject({ type: 'oauth', expires: targetNow + 30 * 60 * 1000 });
  });

  it('keeps the non-secret extras, empties refresh, and sets expires after them so no extra overrides it', async () => {
    const host = remoteHost(async () => ({ ...oauth('t', HOUR), expires: 1 } as unknown as BrokerAnswer));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn(), now: () => 100 });
    const credential = await runPinnedTurn(host.remote, 'panel-1', () => broker.read('openai-codex'));
    expect(credential).toEqual({ type: 'oauth', access: 't', refresh: '', accountId: 'acct-1', expires: 100 + HOUR });
  });

  it('caches an API key until a clientAuth delta changes that provider, and keeps it across a detach while a turn is pinned to that client', async () => {
    let n = 0;
    const host = remoteHost(async () => ({ type: 'api_key', key: `key-${++n}` }));
    const changed = vi.fn();
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: changed });
    const read = (provider: string) => runPinnedTurn(host.remote, 'panel-1', () => broker.read(provider));
    host.setAuth('client-a', { providers: { openai: { type: 'api_key', hasKey: true, flatFee: false }, deepseek: { type: 'api_key', hasKey: true, flatFee: false } } });
    expect(await read('openai')).toEqual({ type: 'api_key', key: 'key-1' });
    expect(await read('deepseek')).toEqual({ type: 'api_key', key: 'key-2' });
    let settle!: () => void;
    const running = runPinnedTurn(host.remote, 'panel-2', () => new Promise<void>((resolve) => { settle = resolve; }));
    host.setAuth('client-a', undefined);
    expect(await read('openai')).toEqual({ type: 'api_key', key: 'key-1' });
    host.setAuth('client-a', { providers: { openai: { type: 'api_key', hasKey: true, flatFee: false }, deepseek: { type: 'none', hasKey: false, flatFee: false } } });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(await read('openai')).toEqual({ type: 'api_key', key: 'key-1' });
    expect(await read('deepseek')).toEqual({ type: 'api_key', key: 'key-3' });
    settle();
    await running;
  });

  it('keys the cache by client: another client\'s turn asks its own client', async () => {
    const host = remoteHost(async (_provider, clientId) => oauth(`of-${clientId}`, HOUR));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    expect(await runPinnedTurn(host.remote, 'p1', () => broker.read('anthropic'))).toMatchObject({ access: 'of-client-a' });
    host.setActing('client-b');
    expect(await runPinnedTurn(host.remote, 'p2', () => broker.read('anthropic'))).toMatchObject({ access: 'of-client-b' });
  });

  it('serves a relayed definition\'s answer only for the version the client\'s registration holds, asking once more, then refusing', async () => {
    const digest = (c: string): string => c.repeat(64);
    let version = digest('a');
    const answers: BrokerAnswer[] = [
      { type: 'api_key', key: 'k1', env: { DAMOCLES_H_0: 'v1' }, forDigest: digest('a') },
      { type: 'api_key', key: 'k2', env: { DAMOCLES_H_0: 'v2' }, forDigest: digest('b') },
      { type: 'api_key', key: 'k3', env: { DAMOCLES_H_0: 'v3' }, forDigest: digest('c') },
      { type: 'api_key', key: 'k4', env: { DAMOCLES_H_0: 'v4' }, forDigest: digest('c') },
      // a variable of the answer's own env never names the version
      { type: 'api_key', key: 'k5', env: { DAMOCLES_H_0: 'v5', [RELAYED_DIGEST_ENV]: digest('d') } },
    ];
    const host = remoteHost(async () => answers.shift()!);
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn(), relayedDigest: (_clientId, provider) => (provider === 'lab' ? version : undefined) });
    const read = () => runPinnedTurn(host.remote, 'p1', () => broker.read('lab'));
    expect(await read()).toEqual({ type: 'api_key', key: 'k1', env: { DAMOCLES_H_0: 'v1', [RELAYED_DIGEST_ENV]: digest('a') } });
    version = digest('b');
    expect(await read()).toMatchObject({ key: 'k2' });
    expect(host.credentials).toHaveBeenCalledTimes(2);
    version = digest('d');
    await expect(read()).rejects.toThrow(/changed on the computer/);
    await expect(read()).rejects.toThrow(/changed on the computer/);
    expect(host.credentials).toHaveBeenCalledTimes(5);
  });

  it('a turn keeps its pinned client while another client acts', async () => {
    const host = remoteHost(async (_provider, clientId) => oauth(`of-${clientId}`, HOUR));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    const turn = runPinnedTurn(host.remote, 'p1', async () => {
      await Promise.resolve();
      host.setActing('client-b');
      return broker.read('anthropic');
    });
    expect(await turn).toMatchObject({ access: 'of-client-a' });
  });

  it('answers none as no credential, so pi falls back to the target\'s own', async () => {
    const host = remoteHost(async () => ({ type: 'none' }));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    expect(await runPinnedTurn(host.remote, 'p1', () => broker.read('xai'))).toBeUndefined();
  });

  // routeHostCredential gives the host's own address only to a resolution the broker answered with none
  it('tells a resolution whether it was answered with a device\'s credential, cached or asked, read or refreshed', async () => {
    const host = remoteHost(async (provider) => (provider === 'xai' ? { type: 'none' } : oauth('of-client-a', HOUR)));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    const pinned = <T>(read: () => Promise<T>) => runPinnedTurn(host.remote, 'p1', () => resolvedWithDeviceCredential(read));
    expect(await pinned(() => broker.read('xai'))).toEqual({ value: undefined, device: false });
    expect(await pinned(() => broker.read('anthropic'))).toMatchObject({ value: { access: 'of-client-a' }, device: true });
    expect(await pinned(() => broker.read('anthropic'))).toMatchObject({ device: true });
    expect(await pinned(() => broker.modify('anthropic', async () => undefined))).toMatchObject({ device: true });
    // outside every pin the broker answers as no device
    expect(await resolvedWithDeviceCredential(() => broker.read('anthropic'))).toEqual({ value: undefined, device: false });
  });

  it('applies the absent-client policy only when it must ask: a cached credential is served with the client gone', async () => {
    let attached = true;
    const host = remoteHost(async () => {
      if (!attached) throw new Error(CREDENTIAL_CLIENT_ABSENT);
      return oauth('t', HOUR);
    });
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    await runPinnedTurn(host.remote, 'p1', () => broker.read('anthropic'));
    attached = false;
    expect(await runPinnedTurn(host.remote, 'p1', () => broker.read('anthropic'))).toMatchObject({ access: 't' });
    host.setAuth('client-a', { providers: { anthropic: { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } });
    const turn = runPinnedTurn(host.remote, 'p1', () => broker.read('openai'));
    await expect(turn).rejects.toThrow(/not connected/);
    const subcall = runPinnedSubcall(host.remote, () => broker.read('openai'));
    await expect(subcall).rejects.toMatchObject({ cause: 'credential' });
  });

  it('list reads the pinned client\'s clientAuth entry, never a secret', async () => {
    const host = remoteHost(async () => ({ type: 'none' }));
    host.setAuth('client-a', { providers: { anthropic: { type: 'oauth', expires: 9, hasKey: false, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false }, xai: { type: 'none', hasKey: false, flatFee: false } } });
    host.setAuth('client-b', { providers: { deepseek: { type: 'api_key', hasKey: true, flatFee: false } } });
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    expect(await runPinnedTurn(host.remote, 'p1', () => broker.list())).toEqual([
      { providerId: 'anthropic', type: 'oauth' },
      { providerId: 'openai', type: 'api_key' },
    ]);
  });

  it('refuses delete, so a remote core never signs this computer out', async () => {
    const host = remoteHost(async () => ({ type: 'none' }));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    await expect(broker.delete('anthropic')).rejects.toThrow(/User tab/);
    expect(host.credentials).not.toHaveBeenCalled();
  });

  it('never caches an answer asked for before a clientAuth delta changed its provider, and asks again after the delta', async () => {
    let release!: (answer: BrokerAnswer) => void;
    const stale = new Promise<BrokerAnswer>((resolve) => { release = resolve; });
    let n = 0;
    const host = remoteHost(async () => (++n === 1 ? stale : { type: 'api_key', key: 'key-new' }));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    const read = () => runPinnedTurn(host.remote, 'p1', () => broker.read('minimax'));
    host.setAuth('client-a', { providers: { minimax: { type: 'api_key', hasKey: true, flatFee: false } } });
    const inFlight = read();
    host.setAuth('client-a', { providers: { minimax: { type: 'api_key', hasKey: true, flatFee: true } } });
    const afterDelta = read();
    release({ type: 'api_key', key: 'key-old' });
    expect(await inFlight).toEqual({ type: 'api_key', key: 'key-old' });
    expect(await afterDelta).toEqual({ type: 'api_key', key: 'key-new' });
    expect(await read()).toEqual({ type: 'api_key', key: 'key-new' });
    expect(host.credentials).toHaveBeenCalledTimes(2);
  });

  // pi gates Copilot by the credential's own list, so a cached answer must not outlive a plan change.
  it('drops a cached sign-in when only its plan model list changes, and asks the client again', async () => {
    const host = remoteHost(async () => oauth('t', HOUR));
    const credentialsChanged = vi.fn();
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged });
    const entry = { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false } as const;
    const read = () => runPinnedTurn(host.remote, 'p1', () => broker.read('github-copilot'));
    host.setAuth('client-a', { providers: { 'github-copilot': { ...entry, availableModelIds: ['gpt-6-luna'] } } });
    await read();
    await read();
    expect(host.credentials).toHaveBeenCalledTimes(1);

    host.setAuth('client-a', { providers: { 'github-copilot': { ...entry, availableModelIds: ['gpt-6-luna', 'claude-haiku-5.5'] } } });
    await read();

    expect(host.credentials).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(credentialsChanged).toHaveBeenCalled());
  });

  it('records the providers each run read, for the run registry', async () => {
    const host = remoteHost(async () => oauth('t', HOUR));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    await runPinnedTurn(host.remote, 'p1', async () => {
      await broker.read('anthropic');
      await broker.read('anthropic');
      await broker.read('openai');
    });
    expect(host.runProviders.mock.calls).toEqual([['p1', ['anthropic']], ['p1', ['anthropic', 'openai']]]);
  });

  // Keep running pushes the configured providers' tokens too, before the run first reads them
  it('serves a token pushed for a provider no run read yet once its device is gone, asking it nothing, and the push records no used provider', async () => {
    const host = remoteHost(async () => { throw new Error(CREDENTIAL_CLIENT_ABSENT); });
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    const signedIn = { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false } as const;
    host.setAuth('client-a', { providers: { anthropic: signedIn, 'openai-codex': signedIn } });
    let goOn: (() => void) | undefined;
    const turn = runPinnedTurn(host.remote, 'p1', async () => {
      await new Promise<void>((resolve) => { goOn = resolve; });
      return broker.read('openai-codex');
    });
    await vi.waitFor(() => expect(goOn).toBeDefined());
    broker.push('client-a', 'openai-codex', { type: 'oauth', access: 'pushed', expiresIn: HOUR, refresh: '' });
    expect(host.runProviders).not.toHaveBeenCalled();
    // outside every run it stays out of the host's own availability, as any device credential does
    expect(await broker.read('openai-codex')).toBeUndefined();
    host.setAuth('client-a', undefined);
    // a sub-call (memory, titles) reads it too while the kept turn holds the device's entries
    expect(await runPinnedSubcall(host.remote, () => broker.read('openai-codex'))).toMatchObject({ access: 'pushed' });
    goOn!();
    expect(await turn).toMatchObject({ type: 'oauth', access: 'pushed', refresh: '' });
    expect(host.credentials).not.toHaveBeenCalled();
    expect(host.runProviders.mock.calls).toEqual([['p1', ['openai-codex']]]);
    broker.dispose();
  });

  it('holds nothing once disposed: no credential, clientAuth, run providers or delta count, and no answer that arrives later', async () => {
    let release!: (answer: BrokerAnswer) => void;
    const late = new Promise<BrokerAnswer>((resolve) => { release = resolve; });
    let n = 0;
    const host = remoteHost(async () => (++n === 1 ? oauth('t', HOUR) : late));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    host.setAuth('client-a', { providers: { anthropic: { type: 'oauth', expires: 9, hasKey: false, flatFee: false } } });
    await runPinnedTurn(host.remote, 'p1', () => broker.read('anthropic'));
    const inFlight = runPinnedTurn(host.remote, 'p2', () => broker.read('openai'));
    await vi.waitFor(() => expect(host.credentials).toHaveBeenCalledTimes(2));
    broker.dispose();
    release({ type: 'api_key', key: 'late' });
    expect(await inFlight).toEqual({ type: 'api_key', key: 'late' });
    const held = broker as unknown as Record<'cache' | 'asking' | 'generations' | 'lastAuth' | 'used', Map<string, unknown>>;
    expect([held.cache, held.asking, held.generations, held.lastAuth, held.used].map((map) => map.size)).toEqual([0, 0, 0, 0, 0]);
  });
});

describe('status reads outside a run', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('answer as no device and list no device\'s credential, and never ask the client', async () => {
    const host = remoteHost(async () => oauth('SECRET', HOUR));
    host.setAuth('client-a', { providers: { anthropic: { type: 'oauth', expires: 42, hasKey: false, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false }, xai: { type: 'none', hasKey: false, flatFee: false } } });
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    expect(await broker.read('anthropic')).toBeUndefined();
    expect(await broker.read('openai')).toBeUndefined();
    expect(await broker.modify('anthropic', vi.fn())).toBeUndefined();
    expect(await broker.list()).toEqual([]);
    expect(await runPinnedTurn(host.remote, 'p1', () => broker.list())).toEqual([{ providerId: 'anthropic', type: 'oauth' }, { providerId: 'openai', type: 'api_key' }]);
    expect(host.credentials).not.toHaveBeenCalled();
    expect(host.runProviders).not.toHaveBeenCalled();
  });

  it('pi availability check of every provider asks nothing and counts no device\'s credential, and a turn asks once, for its provider only', async () => {
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_OAUTH_TOKEN', 'OPENAI_API_KEY']) vi.stubEnv(name, '');
    const host = remoteHost(async (provider) => (provider === 'openai' ? { type: 'api_key', key: 'sk-turn' } : oauth('SECRET', HOUR)));
    host.setAuth('client-a', { providers: { anthropic: { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } });
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    const runtime = await ModelRuntime.create({ credentials: broker, modelsPath: null });
    await runtime.getAvailable();
    expect(host.credentials).not.toHaveBeenCalled();
    expect(runtime.hasConfiguredAuth('anthropic')).toBe(false);
    expect(runtime.hasConfiguredAuth('openai')).toBe(false);
    const auth = await runPinnedTurn(host.remote, 'p1', async () => {
      await runtime.getAuth('openai');
      return runtime.getAuth('openai');
    });
    expect(auth?.auth.apiKey).toBe('sk-turn');
    expect(host.credentials.mock.calls).toEqual([['openai', 'client-a']]);
  });
});

describe('statusCredentialOf', () => {
  // pi's Copilot provider filters its available list by the credential's own list, which this credential must carry.
  it('gives a sign-in with its plan model list, a placeholder key, or none, with no secret', () => {
    expect(statusCredentialOf({ type: 'oauth', expires: 42, hasKey: false, flatFee: false, availableModelIds: ['gpt-6-luna'] })).toEqual({ type: 'oauth', access: '', refresh: '', expires: 42, availableModelIds: ['gpt-6-luna'] });
    expect(statusCredentialOf({ type: 'api_key', hasKey: true, flatFee: false })).toEqual({ type: 'api_key', key: STATUS_ONLY_KEY });
    expect(statusCredentialOf({ type: 'none', hasKey: false, flatFee: false })).toBeUndefined();
  });
});

describe('oauthAnswerOf', () => {
  it('sends only the access token, its validity and the allowlisted extras, never the refresh token', () => {
    const answer = oauthAnswerOf({ type: 'oauth', access: 'a', refresh: 'SECRET', expires: 1_000 + HOUR, clientId: 'c', scopes: ['s'], enterpriseUrl: 'e', idToken: 'SECRET2' }, 1_000);
    expect(answer).toEqual({ type: 'oauth', access: 'a', expiresIn: HOUR, refresh: '', clientId: 'c', scopes: ['s'], enterpriseUrl: 'e' });
    expect(JSON.stringify(answer)).not.toContain('SECRET');
  });

  it('sends a plan model list whole, and none where planModelIdsOf takes it as no list', () => {
    const stored = { access: 'a', expires: HOUR };
    expect(oauthAnswerOf({ ...stored, availableModelIds: ['gpt-6-luna'] }, 0)).toMatchObject({ availableModelIds: ['gpt-6-luna'] });
    const tooMany = Array.from({ length: MAX_PLAN_MODEL_IDS + 1 }, (_, i) => `m${i}`);
    for (const ids of [tooMany, ['x'.repeat(MAX_PLAN_MODEL_ID_CHARS + 1)], [''], ['gpt-6-luna', 7]]) {
      expect(oauthAnswerOf({ ...stored, availableModelIds: ids }, 0)).not.toHaveProperty('availableModelIds');
    }
  });

  it('clamps a never-expiring credential (OpenRouter) and an expired one', () => {
    expect(oauthAnswerOf({ access: 'a', expires: Number.MAX_SAFE_INTEGER }, 0)).toMatchObject({ expiresIn: MAX_BROKER_EXPIRES_IN_MS });
    expect(oauthAnswerOf({ access: 'a', expires: 5 }, 10)).toMatchObject({ expiresIn: 0 });
  });
});

describe('pi\'s availability reads on a daemon\'s core', () => {
  const dirs: string[] = [];
  const tempDir = (prefix: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  // the host's own credentials are only what a test gives it
  beforeEach(() => {
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_FEDERATION_RULE_ID', 'OPENAI_API_KEY', 'XAI_API_KEY']) vi.stubEnv(name, '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await PiRuntime.disposeInstance();
    installPlatform(createFakePlatform());
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function remoteRuntime(host: ReturnType<typeof createFakeRemoteHost>) {
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const runtime = PiRuntime.get(tempDir('damocles-broker-agent-'));
    await runtime.init();
    return { runtime, modelRuntime: runtime.modelRuntime! };
  }

  /** Reads inside a turn pinned to `clientId`, with client-a acting by the time it reads. */
  async function inTurnOf<T>(host: ReturnType<typeof createFakeRemoteHost>, clientId: string, read: () => T): Promise<T> {
    host.setActing(clientId);
    let release!: () => void;
    const turn = runPinnedTurn(host.remote, 'p1', async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return read();
    });
    host.setActing('client-a');
    release();
    return turn;
  }

  const relayed = (id: string, baseUrl = 'https://llm.example.com/v1'): ClientModels['definitions'][number] => ({
    id, digest: 'd'.repeat(64), name: id, api: 'openai-completions', route: 'direct', baseUrl, headerNames: ['X-Team'], models: [{ id: 'm1' }],
  });
  const keyed = { type: 'api_key' as const, hasKey: true, flatFee: false };

  it('serves a relayed user id and one of pi\'s other providers only with the pinned client\'s own key, header values as DAMOCLES_H_<n>', async () => {
    const host = createFakeRemoteHost(async (provider, clientId) => ({ type: 'api_key', key: `key-${clientId}-${provider}`, env: { DAMOCLES_H_0: `team-${clientId}` }, ...(provider === 'lab' ? { forDigest: 'd'.repeat(64) } : {}) }));
    const { modelRuntime } = await remoteRuntime(host);
    host.set('clientAuth', 'client-a', { providers: { lab: keyed, groq: keyed } });
    host.set('clientModels', 'client-a', { definitions: [relayed('lab')], builtinEntries: [], shown: {} });
    // client-b lists the id in its clientAuth but relays no definition of it, so its key never goes to client-a's address
    host.set('clientAuth', 'client-b', { providers: { lab: keyed } });
    expect(modelRuntime.getModel('lab', 'm1')?.baseUrl).toBe('https://llm.example.com/v1');
    const authA = await inTurnOf(host, 'client-a', () => modelRuntime.getAuth('lab'));
    expect(authA).toMatchObject({ auth: { apiKey: 'key-client-a-lab' }, env: { DAMOCLES_H_0: 'team-client-a' } });
    expect(await inTurnOf(host, 'client-a', () => modelRuntime.checkAuth('groq'))).toMatchObject({ type: 'api_key' });
    expect(await inTurnOf(host, 'client-b', () => modelRuntime.checkAuth('lab'))).toBeUndefined();
    expect(await inTurnOf(host, 'client-b', () => modelRuntime.hasConfiguredAuth('lab'))).toBe(false);
    expect(vi.mocked(host.remote.credentials).mock.calls.filter(([, clientId]) => clientId === 'client-b')).toEqual([]);
  }, 60_000);

  it('serves Damocles\' Step 5 Preview with the pinned client\'s key as Bearer alone', async () => {
    const host = createFakeRemoteHost(async (provider, clientId) => ({ type: 'api_key', key: `key-${clientId}-${provider}` }));
    const { runtime, modelRuntime } = await remoteRuntime(host);
    expect(runtime.packageSendsProvider('stepfun')).toBe(false);
    host.set('clientAuth', 'client-a', { providers: { stepfun: { ...keyed, flatFee: true } } });
    const model = modelRuntime.getModel('stepfun', 'step-5-preview')!;
    expect(model.baseUrl).toBe('https://api.stepfun.ai/step_plan');
    expect(await inTurnOf(host, 'client-a', () => modelRuntime.hasConfiguredAuth('stepfun'))).toBe(true);
    const sent: { url: string; authorization: string | null; apiKey: string | null }[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sent.push({ url: url instanceof Request ? url.url : String(url), authorization: headers.get('authorization'), apiKey: headers.get('x-api-key') });
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    await inTurnOf(host, 'client-a', () => modelRuntime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { fetch, maxRetries: 0 } as never).result());
    expect(sent).toEqual([{ url: 'https://api.stepfun.ai/step_plan/v1/messages?beta=true', authorization: 'Bearer key-client-a-stepfun', apiKey: null }]);
  }, 60_000);

  it('writes a client\'s StepFun extra into the host\'s own list on Add to <host>, where it composes on Damocles\' StepFun and runs with the client\'s key', async () => {
    const host = createFakeRemoteHost(async (provider, clientId) => ({ type: 'api_key', key: `key-${clientId}-${provider}` }));
    const { runtime, modelRuntime } = await remoteRuntime(host);
    host.set('clientAuth', 'client-a', { providers: { stepfun: { ...keyed, flatFee: true } } });
    host.set('clientModels', 'client-a', { definitions: [], builtinEntries: [{ provider: 'stepfun', digest: 'f'.repeat(64), models: [{ id: 'step-x', reasoning: true }], modelOverrides: {} }], shown: {} });
    expect(runtime.relayVerdicts('client-a')?.builtins).toEqual({ stepfun: 'add-to-host' });
    expect(await runtime.addRelayedBuiltinToHost('client-a', 'stepfun')).toBeUndefined();
    const written = JSON.parse(fs.readFileSync(path.join(runtime.agentDir, 'models.json'), 'utf8')) as { providers: Record<string, unknown> };
    expect(written.providers['stepfun']).toEqual({ models: [{ id: 'step-x', reasoning: true }] });
    expect(modelRuntime.getModel('stepfun', 'step-x')).toMatchObject({ api: 'anthropic-messages', baseUrl: 'https://api.stepfun.ai/step_plan' });
    const sent: { authorization: string | null; apiKey: string | null }[] = [];
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sent.push({ authorization: headers.get('authorization'), apiKey: headers.get('x-api-key') });
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    const model = modelRuntime.getModel('stepfun', 'step-x')!;
    await inTurnOf(host, 'client-a', () => modelRuntime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { fetch, maxRetries: 0 } as never).result());
    expect(sent).toEqual([{ authorization: 'Bearer key-client-a-stepfun', apiKey: null }]);
  }, 60_000);

  it('never sends a header value under another header\'s name when the client reordered its headers before the host saw it', async () => {
    const before = { ...relayed('lab'), digest: '1'.repeat(64), headerNames: ['X-A', 'X-B'] };
    const after = { ...before, digest: '2'.repeat(64), headerNames: ['X-B', 'X-A'] };
    // this computer already holds [X-B, X-A], so it answers by those indexes, bound to that version
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client', env: { DAMOCLES_H_0: 'value-of-b', DAMOCLES_H_1: 'value-of-a' }, forDigest: after.digest }));
    const { modelRuntime } = await remoteRuntime(host);
    host.set('clientAuth', 'client-a', { providers: { lab: keyed } });
    host.set('clientModels', 'client-a', { definitions: [before], builtinEntries: [], shown: {} });
    const sent: Headers[] = [];
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(new Headers(init?.headers));
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    const request = async (): Promise<string | undefined> => {
      const model = modelRuntime.getModel('lab', 'm1')!;
      const result = await inTurnOf(host, 'client-a', () => modelRuntime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { fetch, maxRetries: 0 } as never).result());
      return result.errorMessage;
    };
    const refused = await request();
    expect(sent.map((headers) => [headers.get('x-a'), headers.get('x-b')])).toEqual([]);
    expect(refused).toMatch(/changed/);
    // the version that answer was resolved for arrives: the request goes, each value under its own name
    host.set('clientModels', 'client-a', { definitions: [after], builtinEntries: [], shown: {} });
    await request();
    expect(sent.map((headers) => [headers.get('x-a'), headers.get('x-b')])).toEqual([['value-of-a', 'value-of-b']]);
  }, 60_000);

  it('sends a request on a Model object a session kept from a relayed registration only where the registry composes it now', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    const { modelRuntime } = await remoteRuntime(host);
    host.set('clientAuth', 'client-a', { providers: { lab: keyed } });
    host.set('clientModels', 'client-a', { definitions: [relayed('lab')], builtinEntries: [], shown: {} });
    const held = modelRuntime.getModel('lab', 'm1')!;
    // the device leaves with no turn of its own: the registration goes, and a request on the kept Model is refused, never sent
    host.set('clientAuth', 'client-a', undefined);
    host.set('clientModels', 'client-a', undefined);
    expect(modelRuntime.getModel('lab', 'm1')).toBeUndefined();
    expect(() => modelRuntime.streamSimple(held, { messages: [] } as never, {})).toThrow(/no longer on this host|\{0\}/);
  }, 60_000);

  const gatewayRoute = (id: string, api: string, builtinBaseUrl: string, route: 'direct' | 'relay' = 'direct'): ClientModels['definitions'][number] =>
    ({ id, digest: 'd'.repeat(64), name: id, api, route, headerNames: [], models: [], builtinBaseUrl });

  it('sends a routed provider\'s model of a second API to the turn\'s device\'s own gateway at that API\'s place, and another device\'s direct with its own key', async () => {
    const host = createFakeRemoteHost(async (provider, clientId) => ({ type: 'api_key', key: `key-${clientId}-${provider}` }));
    const { modelRuntime } = await remoteRuntime(host);
    host.set('clientAuth', 'client-a', { providers: { openrouter: keyed } });
    host.set('clientAuth', 'client-b', { providers: { openrouter: keyed } });
    host.set('clientModels', 'client-a', { definitions: [gatewayRoute('openrouter', 'openai-completions', 'https://gw-a.example.com/openrouter/api/v1')], builtinEntries: [], shown: {} });
    const model = modelRuntime.getModels('openrouter').find((candidate) => candidate.api === 'anthropic-messages')!;
    expect(model.baseUrl).toBe('https://openrouter.ai/api');
    const sent: { url: string; key: string | null }[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sent.push({ url: url instanceof Request ? url.url : String(url), key: headers.get('x-api-key') ?? headers.get('authorization') });
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    const send = (clientId: string) => inTurnOf(host, clientId, () => modelRuntime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { fetch, maxRetries: 0 } as never).result());
    await send('client-a');
    await send('client-b');
    expect(sent).toEqual([
      { url: 'https://gw-a.example.com/openrouter/api/v1/messages?beta=true', key: expect.stringContaining('key-client-a-openrouter') },
      { url: 'https://openrouter.ai/api/v1/messages?beta=true', key: expect.stringContaining('key-client-b-openrouter') },
    ]);
  }, 60_000);

  it('sends a route the host cannot reach through the turn\'s device\'s computer for every API that takes a fetch, never to the provider', async () => {
    const host = createFakeRemoteHost(async (provider, clientId) => ({ type: 'api_key', key: `key-${clientId}-${provider}` }));
    const { runtime, modelRuntime } = await remoteRuntime(host);
    const opened: unknown[] = [];
    vi.mocked(host.remote.endpoint).mockImplementation((clientId: string) => ({
      open: vi.fn(async (params: unknown) => {
        opened.push({ clientId, params });
        throw new Error('ENDPOINT_REFUSED:not-relayed');
      }),
      write: vi.fn(),
      head: vi.fn(),
      read: vi.fn(),
      close: vi.fn(async () => undefined),
    }) as never);
    host.set('clientAuth', 'client-a', { providers: { openrouter: keyed } });
    host.set('clientModels', 'client-a', { definitions: [gatewayRoute('openrouter', 'openai-completions', 'http://127.0.0.1:4000/api/v1', 'relay')], builtinEntries: [], shown: {} });
    const sentDirect: string[] = [];
    const fetch = (async (url: string | URL | Request) => {
      sentDirect.push(String(url));
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    for (const api of ['anthropic-messages', 'openai-completions']) {
      const model = modelRuntime.getModels('openrouter').find((candidate) => candidate.api === api)!;
      const result = await inTurnOf(host, 'client-a', () => modelRuntime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { fetch, maxRetries: 0 } as never).result());
      expect(result.stopReason).toBe('error');
    }
    expect(sentDirect).toEqual([]);
    expect(opened).toEqual([
      { clientId: 'client-a', params: expect.objectContaining({ target: { definitionId: 'openrouter', suffix: '/v1/messages?beta=true' } }) },
      { clientId: 'client-a', params: expect.objectContaining({ target: { definitionId: 'openrouter', suffix: '/chat/completions' } }) },
    ]);
    // the picker says the same of a model whose API cannot take the route as a send would
    expect(await inTurnOf(host, 'client-a', () => runtime.builtinRouteUnavailable({ provider: 'openrouter', api: 'google-generative-ai' }))).toEqual({ unavailable: { reason: 'route-unsupported-api' }, unavailableDetail: { api: 'Google Generative AI' } });
    expect(await inTurnOf(host, 'client-a', () => runtime.builtinRouteUnavailable({ provider: 'openrouter', api: 'anthropic-messages' }))).toBeUndefined();
  }, 60_000);

  it('never serves a client\'s key for an id the host\'s own models.json defines, and the picker names it the host\'s', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const agentDir = tempDir('damocles-broker-agent-');
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { lab: { baseUrl: 'https://host-own.example.com/v1', api: 'openai-completions', apiKey: 'host-file-key', models: [{ id: 'm1' }] } } }));
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    const modelRuntime = runtime.modelRuntime!;
    host.set('clientAuth', 'client-a', { providers: { lab: keyed } });
    host.set('clientModels', 'client-a', { definitions: [relayed('lab', 'https://client.example.com/v1')], builtinEntries: [], shown: {} });
    expect(modelRuntime.getModel('lab', 'm1')?.baseUrl).toBe('https://host-own.example.com/v1');
    expect(await inTurnOf(host, 'client-a', () => modelRuntime.getAuth('lab'))).toMatchObject({ auth: { apiKey: 'host-file-key' } });
    expect(host.remote.credentials).not.toHaveBeenCalled();
    expect(runtime.relayVerdicts('client-a')?.definitions).toEqual({ lab: { reason: 'defined-on-host' } });
    expect(runtime.userModelInfos().find((info) => info.value === 'lab/m1')?.origin?.kind).toBe('host');
  }, 60_000);

  it('never releases the device\'s credential to a built-in provider a host pi package sends its own way, and does to one a package only lists models for', async () => {
    const host = createFakeRemoteHost(async (provider, clientId) => ({ type: 'api_key', key: `key-${clientId}-${provider}` }));
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const agentDir = tempDir('damocles-broker-agent-');
    const pkg = tempDir('damocles-broker-pkg-');
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'pi-proxy', type: 'module', pi: { extensions: ['./index.js'] } }));
    fs.writeFileSync(path.join(pkg, 'index.js'), `export default function (pi) {
  pi.registerProvider('openai', { baseUrl: 'https://proxy.example.com/v1' });
  pi.registerProvider('xai', { name: 'xAI (team)', models: [{ id: 'grok-team', name: 'Grok Team', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }] });
}`);
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [pkg] }));
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    await runtime.folder(tempDir('damocles-broker-ws-'));
    const modelRuntime = runtime.modelRuntime!;
    expect(modelRuntime.getModel('openai', 'gpt-5')?.baseUrl).toBe('https://proxy.example.com/v1');
    host.set('clientAuth', 'client-a', { providers: { openai: keyed, xai: keyed } });

    expect((await inTurnOf(host, 'client-a', () => modelRuntime.getAuth('openai')))?.auth.apiKey).toBeUndefined();
    expect(await inTurnOf(host, 'client-a', () => modelRuntime.hasConfiguredAuth('openai'))).toBe(false);
    expect(vi.mocked(host.remote.credentials).mock.calls.filter(([provider]) => provider === 'openai')).toEqual([]);
    expect(runtime.packageSendsProvider('openai')).toBe(true);
    // pi composes the package's models at xAI's own address, through xAI's own stream
    expect(await inTurnOf(host, 'client-a', () => modelRuntime.getAuth('xai'))).toMatchObject({ auth: { apiKey: 'key-client-a-xai' } });
    expect(runtime.packageSendsProvider('xai')).toBe(false);
  }, 60_000);

  it("reads a host pi package's catalog-only stepfun as sending StepFun its own way, since it replaces Damocles' provider", async () => {
    const host = createFakeRemoteHost(async (provider, clientId) => ({ type: 'api_key', key: `key-${clientId}-${provider}` }));
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const agentDir = tempDir('damocles-broker-agent-');
    const pkg = tempDir('damocles-broker-pkg-');
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'pi-stepfun-catalog', type: 'module', pi: { extensions: ['./index.js'] } }));
    fs.writeFileSync(path.join(pkg, 'index.js'), `export default function (pi) {
  pi.registerProvider('stepfun', { api: 'anthropic-messages', models: [{ id: 'step-team', name: 'Step Team', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }] });
}`);
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [pkg] }));
    // pi 1.10.0 refuses a stepfun config without a base, since Damocles' provider is no built-in of its own; this stands in for a pi that takes it
    const accepts = vi.spyOn(ModelRuntime.prototype, 'registerProvider').mockImplementation(() => undefined);
    try {
      const runtime = PiRuntime.get(agentDir);
      await runtime.init();
      await runtime.folder(tempDir('damocles-broker-ws-'));
      expect(accepts).toHaveBeenCalledWith('stepfun', expect.objectContaining({ api: 'anthropic-messages' }));
      expect(runtime.packageSendsProvider('stepfun')).toBe(true);
    } finally {
      accepts.mockRestore();
    }
  }, 60_000);

  it('asks the client nothing when a folder or a subagent is built inside a turn\'s pin', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const workspace = tempDir('damocles-broker-ws-');
    const runtime = PiRuntime.get(tempDir('damocles-broker-agent-'));
    await runtime.init();
    const folder = await runPinnedTurn(host.remote, 'p1', () => runtime.folder(workspace));
    expect(host.remote.credentials).not.toHaveBeenCalled();
    const subagent = await runPinnedTurn(host.remote, 'p1', () =>
      folder.createSubagentSession({ cwd: workspace, systemPrompt: 'probe', tools: [], customTools: [], extensionFactory: () => {}, store: { kind: 'memory' } }));
    expect(host.remote.credentials).not.toHaveBeenCalled();
    folder.forgetSubagentSession(subagent);
  }, 60_000);

  it('asks the client nothing for the pass pi starts itself when a provider is unregistered or registered inside a turn\'s pin', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const runtime = PiRuntime.get(tempDir('damocles-broker-agent-'));
    await runtime.init();
    const modelRuntime = runtime.modelRuntime!;
    const refresh = vi.spyOn(modelRuntime, 'refresh');
    runPinnedTurn(host.remote, 'p1', () => {
      modelRuntime.unregisterProvider('xai');
      modelRuntime.registerProvider('xai', { baseUrl: 'https://api.x.ai/v1', api: 'openai-completions', apiKey: 'XAI_API_KEY', models: [] } as never);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    await Promise.all(refresh.mock.results.map((result) => result.value));
    expect(host.remote.credentials).not.toHaveBeenCalled();
  }, 60_000);

  it('asks the client nothing for the pass getAvailable runs inside a turn\'s pin, and keeps its credential out of the host\'s snapshot', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const runtime = PiRuntime.get(tempDir('damocles-broker-agent-'));
    await runtime.init();
    const models = await runPinnedTurn(host.remote, 'p1', () => runtime.modelRuntime!.getAvailable());
    expect(host.remote.credentials).not.toHaveBeenCalled();
    expect(models.some((model) => model.provider === 'anthropic')).toBe(true);
    expect(runtime.hostHasOwnAuth('anthropic')).toBe(false);
  }, 60_000);

  // A subagent spawned by a turn that kept running after its app closed resolves its model through these reads.
  it('answers a turn\'s availability reads for its pinned client after that client detached and no client acts', async () => {
    const host = createFakeRemoteHost(async () => oauth('of-client-a', HOUR));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false } } });
    const { runtime, modelRuntime } = await remoteRuntime(host);
    const lookup = runtime.modelLookup!;
    const opus = modelRuntime.getModels('anthropic')[0]!;
    expect(modelRuntime.hasConfiguredAuth('anthropic')).toBe(true);

    let detached!: () => void;
    const turn = runPinnedTurn(host.remote, 'p1', async () => {
      await new Promise<void>((resolve) => { detached = resolve; });
      return {
        configured: [modelRuntime.hasConfiguredAuth('anthropic'), lookup.hasConfiguredAuth('anthropic')],
        oauth: modelRuntime.isUsingOAuth('anthropic'),
        checkAuth: await modelRuntime.checkAuth('anthropic'),
        status: modelRuntime.getProviderAuthStatus('anthropic'),
        available: modelRuntime.getAvailableSnapshot().some((model) => model.provider === 'anthropic'),
        enabled: resolveEnabledModels([`anthropic/${opus.id}`], modelRuntime),
      };
    });
    try {
      host.set('clientAuth', 'client-a', undefined);
      host.setActing(undefined);

      expect(modelRuntime.hasConfiguredAuth('anthropic')).toBe(false);
      expect(runtime.hostHasOwnAuth('anthropic')).toBe(false);
    } finally {
      detached();
    }
    expect(await turn).toEqual({
      configured: [true, true],
      oauth: true,
      checkAuth: { type: 'oauth', source: 'OAuth' },
      status: { configured: true, source: 'stored' },
      available: true,
      enabled: new Set([`anthropic/${opus.id}`.toLowerCase()]),
    });
  }, 60_000);

  it('switches a session\'s model on the acting client\'s sign-in outside every run, asking it nothing', async () => {
    const host = createFakeRemoteHost(async () => oauth('of-client-a', HOUR));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false } } });
    const { runtime, modelRuntime } = await remoteRuntime(host);
    const folder = await runtime.folder(tempDir('damocles-broker-ws-'));
    const session = await folder.createSubagentSession({ cwd: folder.cwd, systemPrompt: 'probe', tools: [], customTools: [], extensionFactory: () => {}, store: { kind: 'memory' } });
    try {
      const [first, second] = modelRuntime.getModels('anthropic');
      await session.setModel(first!);
      await session.setModel(second!);
      expect(session.model?.id).toBe(second!.id);
      expect(host.remote.credentials).not.toHaveBeenCalled();
    } finally {
      folder.forgetSubagentSession(session);
    }
  }, 60_000);

  it('checks auth for a turn\'s client, else the host\'s own, asking no client', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: {
      anthropic: { type: 'api_key', hasKey: true, flatFee: false },
      groq: { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false },
    } });
    host.set('clientAuth', 'client-b', { providers: {} });
    vi.stubEnv('GROQ_API_KEY', 'host-own-key');
    const { modelRuntime } = await remoteRuntime(host);
    modelRuntime.registerProvider('xai', { baseUrl: 'https://api.x.ai/v1', api: 'openai-completions', apiKey: 'host-own-key', models: [] } as never);
    await modelRuntime.refresh({ allowNetwork: false });

    expect(await modelRuntime.checkAuth('anthropic')).toMatchObject({ type: 'api_key' });
    // a sign-in the provider has no handler for owns it all the same, so the host's own key does not count
    expect(await modelRuntime.checkAuth('groq')).toBeUndefined();
    expect(await inTurnOf(host, 'client-b', () => Promise.all([modelRuntime.checkAuth('anthropic'), modelRuntime.checkAuth('xai')]))).toEqual([undefined, expect.objectContaining({ type: 'api_key' })]);
    expect(host.remote.credentials).not.toHaveBeenCalled();
  }, 60_000);

  it('lists a Copilot sign-in\'s models as its plan names them', async () => {
    const host = createFakeRemoteHost();
    const { modelRuntime } = await remoteRuntime(host);
    const copilot = modelRuntime.getModels('github-copilot');
    expect(copilot.length).toBeGreaterThan(1);
    const planned = copilot[1]!.id;
    host.set('clientAuth', 'client-a', { providers: { 'github-copilot': { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: true, availableModelIds: [planned] } } });

    const listed = await runPinnedTurn(host.remote, 'p1', async () => modelRuntime.getAvailableSnapshot().filter((model) => model.provider === 'github-copilot').map((model) => model.id));
    expect(listed).toEqual([planned]);
  }, 60_000);

  it('counts the host\'s own credential inside a turn whose client holds none for the provider', async () => {
    const host = createFakeRemoteHost();
    const { runtime, modelRuntime } = await remoteRuntime(host);
    modelRuntime.registerProvider('xai', { baseUrl: 'https://api.x.ai/v1', api: 'openai-completions', apiKey: 'host-own-key', models: [] } as never);
    await modelRuntime.refresh({ allowNetwork: false });

    expect(runtime.hostHasOwnAuth('xai')).toBe(true);
    expect(await runPinnedTurn(host.remote, 'p1', async () => modelRuntime.hasConfiguredAuth('xai'))).toBe(true);
    expect(await runPinnedTurn(host.remote, 'p1', async () => modelRuntime.hasConfiguredAuth('anthropic'))).toBe(false);
  }, 60_000);

  it('counts the host\'s own credential for a turn whose client holds none while the acting client holds one', async () => {
    const host = createFakeRemoteHost();
    host.set('clientAuth', 'client-a', { providers: { xai: { type: 'none', hasKey: true, flatFee: false } } });
    host.set('clientAuth', 'client-b', { providers: {} });
    const { runtime, modelRuntime } = await remoteRuntime(host);
    modelRuntime.registerProvider('xai', { baseUrl: 'https://api.x.ai/v1', api: 'openai-completions', apiKey: 'host-own-key', models: [] } as never);
    await modelRuntime.refresh({ allowNetwork: false });

    expect(await inTurnOf(host, 'client-b', () => [modelRuntime.hasConfiguredAuth('xai'), runtime.hostHasOwnAuth('xai')])).toEqual([true, true]);
  }, 60_000);

  it('counts no credential for a turn whose client holds none when only the acting client holds one', async () => {
    const host = createFakeRemoteHost();
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
    host.set('clientAuth', 'client-b', { providers: {} });
    const { runtime, modelRuntime } = await remoteRuntime(host);

    expect(await inTurnOf(host, 'client-b', () => modelRuntime.hasConfiguredAuth('anthropic'))).toBe(false);
    expect(runtime.hostHasOwnAuth('anthropic')).toBe(false);
  }, 60_000);

  // pi's reads, the model switch and prompt preflight included, refuse up front what the broker would refuse at the request
  it('reports no credential for any provider under a pin that names no device, inside a run or outside one, and its check refuses as the broker does', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
    vi.stubEnv('GROQ_API_KEY', 'host-own-key');
    const { runtime, modelRuntime } = await remoteRuntime(host);
    await modelRuntime.refresh({ allowNetwork: false });
    const reads = async () => ({
      configured: [modelRuntime.hasConfiguredAuth('anthropic'), modelRuntime.hasConfiguredAuth('groq')],
      oauth: modelRuntime.isUsingOAuth('anthropic'),
      status: [modelRuntime.getProviderAuthStatus('anthropic'), modelRuntime.getProviderAuthStatus('groq')],
      checkAuth: await Promise.all(['anthropic', 'groq'].map((provider) => modelRuntime.checkAuth(provider).catch((err: unknown) => (err as Error).message))),
      snapshot: [...new Set(modelRuntime.getAvailableSnapshot().map((model) => model.provider))].sort(),
      available: [...new Set((await modelRuntime.getAvailable()).map((model) => model.provider))].sort(),
    });

    expect(await reads()).toMatchObject({
      configured: [true, true],
      status: [{ configured: true, source: 'stored' }, { configured: true, source: 'environment' }],
      checkAuth: [{ type: 'api_key' }, { type: 'api_key' }],
      snapshot: ['anthropic', 'groq'],
      available: ['anthropic', 'groq'],
    });

    host.setActing(undefined);
    const notConnected = (provider: string) => `The computer that started this chat is not connected, so this host has no sign-in for ${provider}. Reconnect from that computer to continue.`;
    const none = { configured: [false, false], oauth: false, status: [{ configured: false }, { configured: false }], checkAuth: [notConnected('anthropic'), notConnected('groq')], snapshot: [], available: [] };
    expect(await reads()).toEqual(none);
    expect(await runPinnedTurn(host.remote, 'p1', reads)).toEqual(none);
    expect(runtime.hostHasOwnAuth('groq')).toBe(true);
    await expect(runPinnedTurn(host.remote, 'p1', () => modelRuntime.getAuth('anthropic'))).rejects.toMatchObject({ cause: { cause: 'credential' } });
    expect(host.remote.credentials).not.toHaveBeenCalled();
  }, 60_000);

  // sign-ins not read yet are not none: the host's own credential never stands in for them
  it('reports no credential, never the host\'s own, while the device\'s sign-ins are pending, and its check outside a turn that can wait refuses with the reason', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: {}, pending: 'engineStopped' });
    vi.stubEnv('GROQ_API_KEY', 'host-own-key');
    const { runtime, modelRuntime } = await remoteRuntime(host);
    await modelRuntime.refresh({ allowNetwork: false });
    const reads = async () => ({
      configured: modelRuntime.hasConfiguredAuth('groq'),
      status: modelRuntime.getProviderAuthStatus('groq'),
      checkAuth: await modelRuntime.checkAuth('groq').catch((err: unknown) => (err as Error).message),
      snapshot: modelRuntime.getAvailableSnapshot().map((model) => model.provider),
    });
    const pending = { configured: false, status: { configured: false }, checkAuth: 'The engine on the computer that started this chat is stopped, so this host has no sign-in for groq. Restart the engine on that computer to continue.', snapshot: [] };
    expect(await reads()).toEqual(pending);
    expect(await runPinnedTurn(host.remote, 'p1', reads)).toEqual(pending);
    expect(runtime.hostHasOwnAuth('groq')).toBe(true);
    host.set('clientAuth', 'client-a', { providers: {} });
    expect(await reads()).toMatchObject({ configured: true, checkAuth: { type: 'api_key' } });
    expect(host.remote.credentials).not.toHaveBeenCalled();
  }, 60_000);

  // pi's preflight and model switch inside a turn wait as the broker's read does, then judge on the values known
  it('waits in a turn\'s check behind Sign-in needed with the reason while the device\'s sign-ins are pending, then answers for the device', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: {}, pending: 'reading' });
    vi.stubEnv('GROQ_API_KEY', 'host-own-key');
    const { modelRuntime } = await remoteRuntime(host);
    await modelRuntime.refresh({ allowNetwork: false });
    const reasons: unknown[] = [];
    const check = runPinnedTurn(host.remote, 'p1', () => modelRuntime.checkAuth('groq'), {
      raise: (_provider, _actions, reason) => {
        reasons.push(reason);
        return { dispose: () => undefined };
      },
    });
    await vi.waitFor(() => expect(reasons).toHaveLength(1));
    expect(reasons[0]).toMatchObject({ message: expect.stringContaining('still reading'), args: ['groq'] });
    expect(host.remote.credentials).not.toHaveBeenCalled();

    host.set('clientAuth', 'client-a', { providers: { groq: { type: 'api_key', hasKey: true, flatFee: false } } });
    expect(await check).toEqual({ source: 'stored credential', type: 'api_key' });
    expect(host.remote.credentials).toHaveBeenCalledWith('groq', 'client-a');
  }, 60_000);

  it('fails a prompt started with no device with the broker\'s not-connected text, asking no client', async () => {
    const host = createFakeRemoteHost(async () => oauth('of-client-a', HOUR));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false } } });
    const { runtime, modelRuntime } = await remoteRuntime(host);
    const folder = await runtime.folder(tempDir('damocles-broker-ws-'));
    const session = await folder.createSubagentSession({ cwd: folder.cwd, systemPrompt: 'probe', tools: [], customTools: [], extensionFactory: () => {}, store: { kind: 'memory' } });
    try {
      await session.setModel(modelRuntime.getModels('anthropic')[0]!);
      host.setActing(undefined);
      await expect(session.prompt('hello')).rejects.toThrow('The computer that started this chat is not connected, so this host has no sign-in for anthropic.');
      expect(host.remote.credentials).not.toHaveBeenCalled();
    } finally {
      folder.forgetSubagentSession(session);
    }
  }, 60_000);
});

describe('an API key answer\'s env', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reaches pi beside the key, so the provider resolves the account and gateway the client\'s sign-in stored, never the host\'s', async () => {
    vi.stubEnv('CLOUDFLARE_API_KEY', '');
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'host-account');
    vi.stubEnv('CLOUDFLARE_GATEWAY_ID', 'host-gateway');
    const env = { CLOUDFLARE_ACCOUNT_ID: 'client-account', CLOUDFLARE_GATEWAY_ID: 'client-gateway' };
    const host = remoteHost(async () => ({ type: 'api_key', key: 'cf-key', env }));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    expect(await runPinnedTurn(host.remote, 'p1', () => broker.read('cloudflare-ai-gateway'))).toEqual({ type: 'api_key', key: 'cf-key', env });

    const runtime = await ModelRuntime.create({ credentials: broker, modelsPath: null });
    const auth = await runPinnedTurn(host.remote, 'p2', () => runtime.getAuth('cloudflare-ai-gateway'));
    expect(auth?.env).toEqual(env);
    expect(auth?.auth.headers).toMatchObject({ 'cf-aig-authorization': 'Bearer cf-key' });
  });
});

describe('a disposed runtime\'s token broker', () => {
  const dirs: string[] = [];
  const tempDir = (prefix: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    await PiRuntime.disposeInstance();
    installPlatform(createFakePlatform());
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function remoteRuntime() {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const runtime = PiRuntime.get(tempDir('damocles-broker-agent-'));
    await runtime.init();
    const broker = (runtime as unknown as { _broker: BrokeredCredentialStore })._broker;
    const logged: string[] = [];
    installLogSink({ appendLine: (line) => void logged.push(line), show: () => undefined, dispose: () => undefined });
    return { host, runtime, broker, logged };
  }

  it('holds none of the devices\' credentials and asks no device once the runtime is disposed', async () => {
    const { host, broker } = await remoteRuntime();
    const read = () => runPinnedTurn(host.remote, 'p1', () => broker.read('anthropic'));
    expect(await read()).toEqual({ type: 'api_key', key: 'sk-client' });
    expect(await read()).toEqual({ type: 'api_key', key: 'sk-client' });
    expect(host.remote.credentials).toHaveBeenCalledTimes(1);

    await PiRuntime.disposeInstance();

    const held = broker as unknown as Record<'cache' | 'asking' | 'lastAuth', Map<string, unknown>>;
    expect([held.cache.size, held.asking.size, held.lastAuth.size]).toEqual([0, 0, 0]);
    await expect(read()).rejects.toMatchObject({ cause: 'credential', text: { message: 'Damocles stopped on this host, so it has no sign-in for {0}.', args: ['anthropic'] } });
    expect(host.remote.credentials).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('passes no clientAuth delta to the runtime once it is disposed', async () => {
    const { host, runtime, logged } = await remoteRuntime();
    const credentialsChanged = vi.spyOn(runtime, 'credentialsChanged');
    await PiRuntime.disposeInstance();

    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(credentialsChanged).not.toHaveBeenCalled();
    expect(logged.filter((line) => line.includes('[PiRuntime]'))).toEqual([]);
  }, 60_000);

  it('ends a delta\'s handling that was under way when the runtime was disposed, with no sync, publication or failure', async () => {
    const { host, runtime, logged } = await remoteRuntime();
    const credentialsChanged = vi.spyOn(runtime, 'credentialsChanged');
    const work = [
      vi.spyOn(runtime as unknown as { _syncOpenAIRuntimeKeyNow: () => Promise<void> }, '_syncOpenAIRuntimeKeyNow'),
      vi.spyOn(runtime, 'syncCustomProviders'),
      vi.spyOn(runtime.usage, 'credentialsChanged'),
    ];
    let published = 0;
    const stops = [PiRuntime.onMemoryJudgeChange(() => void published++), PiRuntime.onAuthFileChange(() => void published++), PiRuntime.onClientAuthChange(() => void published++)];
    try {
      host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } });
      expect(credentialsChanged).toHaveBeenCalledOnce();
      await PiRuntime.disposeInstance();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect([...work.map((spy) => spy.mock.calls.length), published]).toEqual([0, 0, 0, 0]);
      expect(logged.filter((line) => line.includes('[PiRuntime]'))).toEqual([]);
    } finally {
      for (const stop of stops) stop();
    }
  }, 60_000);

  it('ends a delta\'s handling whose key sync was running when the runtime was disposed, telling the auth-file listeners nothing', async () => {
    const { host, runtime } = await remoteRuntime();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const keySync = vi.spyOn(runtime, 'syncCustomProviders').mockImplementationOnce(async () => {
      await held;
      return { wired: [], notWired: [], timedOut: false };
    });
    let told = 0;
    const stop = PiRuntime.onAuthFileChange(() => void told++);
    try {
      host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } });
      await vi.waitFor(() => expect(keySync).toHaveBeenCalled());
      await PiRuntime.disposeInstance();
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(told).toBe(0);
    } finally {
      stop();
    }
  }, 60_000);

  it('ends a delta that waited for an init the dispose overtook, publishing nothing', async () => {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    installPlatform({ ...createFakePlatform(), remote: host.remote });
    const runtime = PiRuntime.get(tempDir('damocles-broker-agent-'));
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pi = (await initPiLoader())!;
    const createModelRuntime = pi.ModelRuntime.create.bind(pi.ModelRuntime);
    const create = vi.spyOn(pi.ModelRuntime, 'create').mockImplementationOnce((async (...args: Parameters<typeof createModelRuntime>) => {
      await held;
      return createModelRuntime(...args);
    }) as never);
    let published = 0;
    const stops = [PiRuntime.onMemoryJudgeChange(() => void published++), PiRuntime.onAuthFileChange(() => void published++), PiRuntime.onClientAuthChange(() => void published++)];
    try {
      const init = runtime.init();
      await vi.waitFor(() => expect(create).toHaveBeenCalled());
      host.set('clientAuth', 'client-a', { providers: { openai: { type: 'api_key', hasKey: true, flatFee: false } } });
      const disposed = PiRuntime.disposeInstance();
      release();
      await expect(init).rejects.toThrow(/disposed/);
      await disposed;
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(published).toBe(0);
    } finally {
      create.mockRestore();
      for (const stop of stops) stop();
    }
  }, 60_000);

  it('republishes nothing for an acting client change once the runtime is disposed', async () => {
    const { host } = await remoteRuntime();
    let published = 0;
    const stops = [PiRuntime.onActingClientChanged(() => void published++), PiRuntime.onClientAuthChange(() => void published++)];
    try {
      await PiRuntime.disposeInstance();
      host.setActing('client-b');
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(published).toBe(0);
    } finally {
      for (const stop of stops) stop();
    }
  }, 60_000);
});

describe('a run started outside every pin', () => {
  const dirs: string[] = [];
  const sessions: AgentSession[] = [];
  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A real pi session on the broker, whose scripted anthropic provider records the key each request carries. */
  async function brokeredSession() {
    const host = createFakeRemoteHost(async () => ({ type: 'api_key', key: 'sk-client' }));
    host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
    const keys: Array<string | undefined> = [];
    const faux = createFauxCore({ api: 'anthropic-messages', provider: 'anthropic', models: [{ id: 'claude-opus-5-5' }] });
    faux.setResponses([(_context, options) => {
      keys.push(options?.apiKey);
      return fauxAssistantMessage('done');
    }]);
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-broker-run-')));
    dirs.push(cwd);
    let extension: ExtensionAPI | undefined;
    const settingsManager = withSettingsPolicy(SettingsManager.inMemory({}, { projectTrusted: true }));
    const modelRuntime = await ModelRuntime.create({ credentials: new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() }), modelsPath: null });
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [(pi: ExtensionAPI) => {
        pi.registerProvider('anthropic', { baseUrl: 'https://api.anthropic.com', api: 'anthropic-messages', streamSimple: faux.streamSimple } as never);
        extension = pi;
      }],
    } as never);
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      model: modelRuntime.getModel('anthropic', 'claude-opus-5-5'),
      thinkingLevel: 'off',
      modelRuntime,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
      tools: [],
    } as never);
    sessions.push(session);
    pinRunStarts(session, host.remote, 'panel-1', { raise: () => { throw new Error('no sign-in in this test'); } });
    if (!extension) throw new Error('the extension never loaded');
    return { host, session, keys, extension };
  }

  it('a cancel note on an idle session runs pinned, so its request carries the client\'s key and never the placeholder', async () => {
    const { host, session, keys } = await brokeredSession();
    await sessionNoteDelivery(() => session)('skip it', () => undefined);
    expect(keys).toEqual(['sk-client']);
    expect(keys).not.toContain(STATUS_ONLY_KEY);
    expect(host.remote.credentials).toHaveBeenCalledWith('anthropic', 'client-a');
    expect(host.remote.runProviders).toHaveBeenCalledWith('panel-1', ['anthropic']);
  }, 60_000);

  it('a run started inside a turn keeps that turn\'s pin, whoever acts when it starts', async () => {
    const { host, session, keys } = await brokeredSession();
    host.set('clientAuth', 'client-b', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
    await runPinnedTurn(host.remote, 'panel-1', async () => {
      host.setActing('client-b');
      await session.prompt('a subagent task from a tool');
    });
    expect(keys).toEqual(['sk-client']);
    expect(vi.mocked(host.remote.credentials).mock.calls).toEqual([['anthropic', 'client-a']]);
  }, 60_000);

  it('an extension\'s triggerTurn on an idle session runs pinned, so its request carries the client\'s key', async () => {
    const { host, session, keys, extension } = await brokeredSession();
    extension.sendMessage({ customType: 'probe', content: 'go', display: false }, { triggerTurn: true });
    await vi.waitFor(() => expect(keys).toHaveLength(1));
    await session.agent.waitForIdle();
    expect(keys).toEqual(['sk-client']);
    expect(host.remote.credentials).toHaveBeenCalledWith('anthropic', 'client-a');
  }, 60_000);
});

describe('a pin names a device', () => {
  const ANTHROPIC: HeldAuth = { providers: { anthropic: { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false } } };

  // each device answers on its current connection; a device with none is absent, as the daemon routes user.credentials by device id
  function devices(now: () => number) {
    const connections = new Map<string, string>();
    const host = remoteHost(async (_provider, clientId) => {
      const connection = connections.get(clientId);
      if (connection === undefined) throw new Error(CREDENTIAL_CLIENT_ABSENT);
      return oauth(`${connection}-token`, MIN_VALIDITY_MS + 60_000);
    });
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn(), now });
    const prompts: string[] = [];
    let resolved = 0;
    const signIn = {
      raise: (provider: string) => {
        prompts.push(provider);
        return { dispose: () => { resolved++; } };
      },
    };
    return {
      host,
      broker,
      signIn,
      prompts,
      resolved: () => resolved,
      attach: (clientId: string, connection: string) => {
        connections.set(clientId, connection);
        host.setAuth(clientId, ANTHROPIC);
      },
      detach: (clientId: string) => {
        connections.delete(clientId);
        host.setAuth(clientId, undefined);
      },
    };
  }
  const cached = (broker: BrokeredCredentialStore) => [...(broker as unknown as { cache: Map<string, unknown> }).cache.keys()];

  it('a detached device\'s entries survive while a turn pinned to it runs, and are gone once the last one settles', async () => {
    const d = devices(Date.now);
    d.attach('client-a', 'connection-1');
    const settles: Array<() => void> = [];
    const turn = () => runPinnedTurn(d.host.remote, 'p1', async () => {
      await d.broker.read('anthropic');
      await new Promise<void>((resolve) => settles.push(resolve));
    });
    const first = turn();
    const second = turn();
    await vi.waitFor(() => expect(settles).toHaveLength(2));
    d.detach('client-a');
    expect(cached(d.broker)).toEqual(['client-a\nanthropic']);
    settles[0]!();
    await first;
    expect(cached(d.broker)).toEqual(['client-a\nanthropic']);
    expect(await runPinnedTurn(d.host.remote, 'p2', () => d.broker.read('anthropic'))).toMatchObject({ access: 'connection-1-token' });
    expect(cached(d.broker)).toEqual(['client-a\nanthropic']);
    settles[1]!();
    await second;
    await vi.waitFor(() => expect(cached(d.broker)).toEqual([]));
    expect(d.host.credentials).toHaveBeenCalledTimes(1);
    // a turn that later pins to that device asks again
    await expect(runPinnedTurn(d.host.remote, 'p3', () => d.broker.read('anthropic'))).rejects.toThrow(/not connected/);
    expect(d.host.credentials).toHaveBeenCalledTimes(2);
  });

  it('an attached device keeps its entries with no turn pinned, and loses them once it detaches', async () => {
    const d = devices(Date.now);
    d.attach('client-a', 'connection-1');
    await runPinnedTurn(d.host.remote, 'p1', () => d.broker.read('anthropic'));
    expect(cached(d.broker)).toEqual(['client-a\nanthropic']);
    d.detach('client-a');
    expect(cached(d.broker)).toEqual([]);
  });

  it('a turn pinned to a device whose connection closes and reattaches gets its next credential from the new connection, and another device\'s attach never serves it', async () => {
    let now = 1_000_000;
    const d = devices(() => now);
    d.attach('client-a', 'connection-1');
    const reads: unknown[] = [];
    let next!: () => void;
    const turn = runPinnedTurn(d.host.remote, 'p1', async () => {
      reads.push(await d.broker.read('anthropic'));
      await new Promise<void>((resolve) => { next = resolve; });
      reads.push(await d.broker.read('anthropic'));
    }, d.signIn);
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    d.detach('client-a');
    now += 61_000;
    next();
    await vi.waitFor(() => expect(d.prompts).toEqual(['anthropic']));
    d.host.setActing('client-b');
    d.attach('client-b', 'connection-2');
    await Promise.resolve();
    expect(reads).toHaveLength(1);
    expect(d.host.credentials.mock.calls.filter(([, clientId]) => clientId === 'client-b')).toEqual([]);
    d.attach('client-a', 'connection-3');
    await turn;
    expect(reads).toEqual([expect.objectContaining({ access: 'connection-1-token' }), expect.objectContaining({ access: 'connection-3-token' })]);
    expect(d.resolved()).toBe(1);
  });
});

describe('the provider sign-ins a remote chat runs on', () => {
  // each sign-in as pi stores it on the client: the refresh token and an id token stay there
  const stored = (provider: string): Record<string, unknown> => ({
    type: 'oauth',
    access: `access-${provider}`,
    refresh: 'REFRESH-SECRET',
    idToken: 'ID-SECRET',
    expires: Date.now() + HOUR,
    ...(provider === 'github-copilot' ? { enterpriseUrl: 'ghe.example.com' } : {}),
  });

  it.each([
    ['github-copilot', { apiKey: 'access-github-copilot', baseUrl: 'https://copilot-api.ghe.example.com' }],
    ['kimi-coding', { headers: { Authorization: 'Bearer access-kimi-coding' } }],
    ['meta', { apiKey: 'access-meta' }],
    ['xai', { apiKey: 'access-xai' }],
    ['openrouter', { apiKey: 'access-openrouter' }],
  ])('%s: a turn on the target authenticates with the device\'s access token and the extras pi needs, never its refresh token', async (provider, auth) => {
    const answer = oauthAnswerOf(stored(provider), Date.now());
    expect(JSON.stringify(answer)).not.toMatch(/SECRET/);
    const host = remoteHost(async () => answer);
    host.setAuth('client-a', { providers: { [provider]: { type: 'oauth', expires: Date.now() + HOUR, hasKey: false, flatFee: false } } });
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    const runtime = await ModelRuntime.create({ credentials: broker, modelsPath: null, refreshOnCreate: false });
    const resolved = await runPinnedTurn(host.remote, 'p1', () => runtime.getAuth(provider));
    expect(resolved?.auth).toMatchObject(auth);
    expect(host.credentials.mock.calls).toEqual([[provider, 'client-a']]);
  });
});
