import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FEATURES } from '../../../../remote/protocol-version';
import { CLIENT_MODEL_STEPFUN_FEATURE, CLIENT_MODEL_TEMPLATE_VARS_FEATURE, CLIENT_MODELS_FEATURE, MAX_BROKER_ENV_VALUE_CHARS, MAX_BROKER_ENV_VARS, MAX_BROKER_EXPIRES_IN_MS, MAX_PLAN_MODEL_ID_CHARS, MAX_PLAN_MODEL_IDS, type BrokerAnswer, type ClientModels, type HeldAuth } from '../../../../shared/remote-user';
import { fileURLToPath } from 'node:url';
import { readContributedConfiguration } from '../../../../core/config/read-contributed-configuration';
import { PREFER_API_KEY_SETTINGS } from '../../../../core/pi-session/provider-auth';
import { BROKER_ENV_FEATURE, brokerAnswerOf, CLIENT_PENDING_FEATURE, checkProvider, clientAuthOf, clientModelsFor, clientUserOf, relayedUserSettingKeys, relayRouteIds, routeFor, RULES_REREAD_MS, UserRelays, type UserRelaysDeps, type LocalUserScope } from '../user-relays';
import type { ClientModelsSource, ClientModelsSourceDefinition } from '../../../../shared/user-models';
import type { LocalizedText } from '../../../../shared/localized-text';
import { OFFLINE_GRACE_MS, type HostReconnect } from '../../../../shared/host-connection';
import { EndpointRelay } from '../endpoint-relay';

const EMPTY_SOURCE: ClientModelsSource = { definitions: [], builtinEntries: [], shown: {} };
const KNOWN: HeldAuth = { providers: { anthropic: { type: 'oauth', expires: 1, hasKey: false, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } };

describe('brokerAnswerOf', () => {
  it('keeps exactly the three answer types, field by field', () => {
    expect(brokerAnswerOf({ type: 'none', key: 'leak' })).toEqual({ type: 'none' });
    expect(brokerAnswerOf({ type: 'api_key', key: 'sk-1', refresh: 'r', extra: 1 })).toEqual({ type: 'api_key', key: 'sk-1' });
    expect(brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: 1000, refresh: '', accountId: 'acct', scopes: ['x'], id_token: 'secret' }))
      .toEqual({ type: 'oauth', access: 'a', expiresIn: 1000, refresh: '', accountId: 'acct', scopes: ['x'] });
    expect(() => brokerAnswerOf({ type: 'refresh' })).toThrow('unknown type');
    expect(() => brokerAnswerOf(null)).toThrow('not an object');
  });

  it('refuses a non-empty refresh token', () => {
    expect(() => brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: 1, refresh: 'rt' })).toThrow('refresh token');
    expect(() => brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: 1 })).toThrow('refresh token');
  });

  it('bounds expiresIn: finite, non-negative, clamped to the broker maximum', () => {
    expect(() => brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: -1, refresh: '' })).toThrow('expiresIn');
    expect(() => brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: Number.NaN, refresh: '' })).toThrow('expiresIn');
    expect(() => brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: '5', refresh: '' })).toThrow('expiresIn');
    const answer = brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: Number.MAX_SAFE_INTEGER, refresh: '' }) as Extract<BrokerAnswer, { type: 'oauth' }>;
    expect(answer.expiresIn).toBe(MAX_BROKER_EXPIRES_IN_MS);
  });

  it('refuses empty or unbounded secret strings and unbounded extras', () => {
    expect(() => brokerAnswerOf({ type: 'api_key', key: '' })).toThrow('bounded');
    expect(() => brokerAnswerOf({ type: 'api_key', key: 'k'.repeat(64 * 1024 + 1) })).toThrow('bounded');
    expect(() => brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: 1, refresh: '', clientId: 7 })).toThrow('clientId');
    expect(() => brokerAnswerOf({ type: 'oauth', access: 'a', expiresIn: 1, refresh: '', scopes: Array.from({ length: 600 }, () => 's') })).toThrow('scopes');
  });

  it('keeps an API key\'s env only for a daemon that takes it, and refuses one brokerEnvOf would not keep', () => {
    const env = { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_GATEWAY_ID: 'gw' };
    expect(brokerAnswerOf({ type: 'api_key', key: 'cf', env }, true)).toEqual({ type: 'api_key', key: 'cf', env });
    expect(brokerAnswerOf({ type: 'api_key', key: 'cf', env })).toEqual({ type: 'api_key', key: 'cf' });
    expect(brokerAnswerOf({ type: 'api_key', key: 'cf' }, true)).toEqual({ type: 'api_key', key: 'cf' });
    const tooMany = Object.fromEntries(Array.from({ length: MAX_BROKER_ENV_VARS + 1 }, (_, i) => [`VAR_${i}`, 'v']));
    for (const bad of [tooMany, { lower: 'v' }, { LONG: 'v'.repeat(MAX_BROKER_ENV_VALUE_CHARS + 1) }, { NUMBER: 7 }, 'A=b']) {
      expect(() => brokerAnswerOf({ type: 'api_key', key: 'cf', env: bad }, true)).toThrow('env');
    }
  });

  it('keeps an API key\'s forDigest when it is a definition digest and its env goes with it, and refuses any other', () => {
    const forDigest = 'a'.repeat(64);
    expect(brokerAnswerOf({ type: 'api_key', key: 'k', env: { DAMOCLES_H_0: 'v' }, forDigest }, true)).toEqual({ type: 'api_key', key: 'k', env: { DAMOCLES_H_0: 'v' }, forDigest });
    expect(brokerAnswerOf({ type: 'api_key', key: 'k', forDigest })).toEqual({ type: 'api_key', key: 'k', forDigest });
    // without its header values the answer is not that digest's, so the host's check refuses it rather than send no headers
    expect(brokerAnswerOf({ type: 'api_key', key: 'k', env: { DAMOCLES_H_0: 'v' }, forDigest })).toEqual({ type: 'api_key', key: 'k' });
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 7, '']) {
      expect(() => brokerAnswerOf({ type: 'api_key', key: 'k', forDigest: bad })).toThrow('forDigest');
    }
  });

  // One rule with every other reader and sender of the list, so its bounds can move in one place.
  it('keeps a plan model list exactly when planModelIdsOf does, and refuses any other', () => {
    const oauth = { type: 'oauth', access: 'a', expiresIn: 1, refresh: '' };
    const fits = Array.from({ length: MAX_PLAN_MODEL_IDS }, (_, i) => `m${i}`.padEnd(MAX_PLAN_MODEL_ID_CHARS, 'x'));
    expect(brokerAnswerOf({ ...oauth, availableModelIds: fits })).toEqual({ ...oauth, availableModelIds: fits });
    for (const ids of [[...fits, 'one-more'], ['x'.repeat(MAX_PLAN_MODEL_ID_CHARS + 1)], [''], ['gpt-6-luna', 7], 'gpt-6-luna']) {
      expect(() => brokerAnswerOf({ ...oauth, availableModelIds: ids })).toThrow('availableModelIds');
    }
  });
});

describe('checkProvider', () => {
  it('allows only a provider this computer lists', () => {
    expect(() => checkProvider('anthropic', KNOWN)).not.toThrow();
    expect(() => checkProvider('evil', KNOWN)).toThrow('not a provider this computer knows');
    expect(() => checkProvider('__proto__', KNOWN)).toThrow();
    expect(() => checkProvider('../x', KNOWN)).toThrow();
  });
});

describe('clientAuthOf', () => {
  it('keeps type, OAuth expiry, hasKey, flatFee and allowance, never a token or key', () => {
    const raw = { providers: { anthropic: { type: 'oauth', expires: 5, hasKey: false, flatFee: 'yes', access: 'a', refresh: 'r' }, minimax: { type: 'api_key', hasKey: true, flatFee: true, key: 'sk-cp-1' } } } as unknown as HeldAuth;
    expect(clientAuthOf(raw)).toEqual({ providers: { anthropic: { type: 'oauth', expires: 5, hasKey: false, flatFee: false }, minimax: { type: 'api_key', hasKey: true, flatFee: true } } });
  });

  it('keeps keySaved when the client said it, as a boolean, and adds none when it did not', () => {
    const raw = { providers: { xai: { type: 'oauth', hasKey: false, keySaved: true, flatFee: false }, deepseek: { type: 'none', hasKey: false, keySaved: false, flatFee: false }, meta: { type: 'none', hasKey: false, keySaved: 'yes', flatFee: false }, minimax: { type: 'none', hasKey: true, flatFee: false } } } as unknown as HeldAuth;
    expect(clientAuthOf(raw)).toEqual({ providers: {
      xai: { type: 'oauth', hasKey: false, keySaved: true, flatFee: false },
      deepseek: { type: 'none', hasKey: false, keySaved: false, flatFee: false },
      meta: { type: 'none', hasKey: false, flatFee: false },
      minimax: { type: 'none', hasKey: true, flatFee: false },
    } });
  });

  it('keeps preferApiKey only when the client said true', () => {
    const raw = { providers: { openai: { type: 'oauth', hasKey: true, flatFee: false, preferApiKey: true }, xai: { type: 'none', hasKey: true, flatFee: false, preferApiKey: 'yes' }, deepseek: { type: 'none', hasKey: true, flatFee: false, preferApiKey: false } } } as unknown as HeldAuth;
    expect(clientAuthOf(raw)).toEqual({ providers: {
      openai: { type: 'oauth', hasKey: true, flatFee: false, preferApiKey: true },
      xai: { type: 'none', hasKey: true, flatFee: false },
      deepseek: { type: 'none', hasKey: true, flatFee: false },
    } });
  });

  it('keeps tokenBilled only when the client said true', () => {
    const raw = { providers: { 'github-copilot': { type: 'oauth', hasKey: false, flatFee: false, tokenBilled: true }, xai: { type: 'oauth', hasKey: false, flatFee: false, tokenBilled: 'yes' }, meta: { type: 'none', hasKey: false, flatFee: false, tokenBilled: false } } } as unknown as HeldAuth;
    expect(clientAuthOf(raw)).toEqual({ providers: {
      'github-copilot': { type: 'oauth', hasKey: false, flatFee: false, tokenBilled: true },
      xai: { type: 'oauth', hasKey: false, flatFee: false },
      meta: { type: 'none', hasKey: false, flatFee: false },
    } });
  });

  it('keeps allowance only on an OAuth sign-in', () => {
    const raw = { providers: { anthropic: { type: 'oauth', hasKey: false, flatFee: false, allowance: true }, deepseek: { type: 'api_key', hasKey: true, flatFee: false, allowance: true } } } as HeldAuth;
    expect(clientAuthOf(raw)).toEqual({ providers: { anthropic: { type: 'oauth', hasKey: false, flatFee: false, allowance: true }, deepseek: { type: 'api_key', hasKey: true, flatFee: false } } });
  });

  // A daemon's core gates as this computer's does: a list the wire cannot carry whole is no list there, as it is here.
  it('sends an OAuth sign-in\'s plan model list whole, or no list when it is outside the wire\'s bounds', () => {
    const fits = Array.from({ length: MAX_PLAN_MODEL_IDS }, (_, i) => `m${i}`);
    const sent = (ids: unknown) =>
      clientAuthOf({ providers: { 'github-copilot': { type: 'oauth', hasKey: false, flatFee: false, availableModelIds: ids } } } as unknown as HeldAuth).providers['github-copilot'];
    expect(sent(fits)?.availableModelIds).toEqual(fits);
    for (const ids of [[...fits, 'one-more'], ['x'.repeat(MAX_PLAN_MODEL_ID_CHARS + 1)], [''], ['gpt-6-luna', 7]]) {
      expect(sent(ids)).toEqual({ type: 'oauth', hasKey: false, flatFee: false });
    }
    const keyOnly = clientAuthOf({ providers: { xai: { type: 'api_key', hasKey: true, flatFee: false, availableModelIds: ['grok-4.7'] } } } as unknown as HeldAuth).providers;
    expect(keyOnly['xai']).toEqual({ type: 'api_key', hasKey: true, flatFee: false });
  });
});

describe('clientUserOf', () => {
  it('carries only the permission rules and the given setting values, never env, apiKeyHelper, hooks or tokens', () => {
    const files = [
      { dir: '.damocles' as const, settings: { permissions: { allow: ['Bash(npm test)'], deny: ['Read(./.env)', 3], ask: [], defaultMode: 'bypassPermissions', additionalDirectories: ['/'] }, env: { ANTHROPIC_API_KEY: 'LEAK-ENV' }, apiKeyHelper: 'LEAK-HELPER', hooks: { PreToolUse: ['LEAK-HOOK'] } } },
      { dir: '.claude' as const, settings: { permissions: { ask: ['Bash(git push:*)'] }, oauthToken: 'LEAK-TOKEN' } },
    ];
    const user = clientUserOf(files, new Map<string, unknown>([['damocles.language', 'el'], ['damocles.unset', undefined]]));
    expect(user).toEqual({ settings: { 'damocles.language': 'el' }, permissionRules: [{ allow: ['Bash(npm test)'], ask: [], deny: ['Read(./.env)'], dir: '.damocles' }, { allow: [], ask: ['Bash(git push:*)'], deny: [], dir: '.claude' }] });
    const text = JSON.stringify(user);
    for (const leak of ['LEAK-', 'ANTHROPIC_API_KEY', 'apiKeyHelper', 'PreToolUse', 'oauthToken', 'bypassPermissions', 'additionalDirectories']) expect(text).not.toContain(leak);
  });
});

describe('clientUserOf per file', () => {
  it('keeps the lists of each file apart, so a carve-out never reaches the deny of another', () => {
    const user = clientUserOf([
      { dir: '.damocles', settings: { permissions: { deny: ['Bash(rm:*)'] } } },
      { dir: '.claude', settings: { permissions: {} } },
      { dir: '.claude', settings: { permissions: { deny: ['!Bash(rm:*)'], ask: ['Bash(git push:*)'] } } },
    ], new Map());
    expect(user.permissionRules).toEqual([
      { allow: [], ask: [], deny: ['Bash(rm:*)'], dir: '.damocles' },
      { allow: [], ask: ['Bash(git push:*)'], deny: ['!Bash(rm:*)'], dir: '.claude' },
    ]);
  });
});

describe('relayedUserSettingKeys', () => {
  const contributed = readContributedConfiguration(fileURLToPath(new URL('../../../../../', import.meta.url)));

  // A second copy beside clientAuth could disagree with it, and only the client's core applies the flag.
  it('relays every user-layer key but the machine scoped ones and the Prefer API key settings', () => {
    const keys = relayedUserSettingKeys(contributed);
    for (const key of PREFER_API_KEY_SETTINGS) expect(contributed.keys).toContain(key);
    for (const key of [...PREFER_API_KEY_SETTINGS, ...contributed.hostKeys, ...contributed.clientMachineKeys]) expect(keys).not.toContain(key);
    expect(keys).toContain('damocles.memory.judge');
  });

  it("relays the theme tools' switch, which a remote core reads as this computer's before it reaches the theme tools", () => {
    expect(relayedUserSettingKeys(contributed)).toContain('damocles.desktop.themes.agentTools');
  });

  it('relays the artifacts switch, so a remote core refuses artifact writes while this computer has artifacts off', () => {
    expect(relayedUserSettingKeys(contributed)).toContain('damocles.desktop.artifacts.enabled');
  });
});

describe('UserRelays', () => {
  const homes: string[] = [];
  afterEach(async () => {
    for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true });
  });

  // the four first reads each local core start makes (main/index.ts startCoreServices)
  const firstReads = (user: UserRelays): Promise<unknown> => Promise.all([user.authChanged(), user.userChanged(), user.mcpChanged(), user.forgesChanged(), user.modelsChanged()]);
  // a daemon that reads no pending value
  // every mirror but clientModels, whose own tests below cover it
  const CURRENT = FEATURES.filter((feature) => feature !== CLIENT_MODELS_FEATURE);
  const OLDER = CURRENT.filter((feature) => feature !== CLIENT_PENDING_FEATURE);
  const ASKER = { hostId: 'h1', attachId: 'a'.repeat(32) };

  async function relays(overrides: Partial<UserRelaysDeps> = {}): Promise<{ relays: UserRelays; lines: string[]; warnings: LocalizedText[]; home: string }> {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'user-relays-'));
    homes.push(home);
    await fs.mkdir(path.join(home, '.claude'));
    await fs.writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] }, env: { TOKEN: 'x' } }));
    const lines: string[] = [];
    const warnings: LocalizedText[] = [];
    return {
      home,
      warnings,
      relays: new UserRelays({
        notifications: { warn: async (message) => { warnings.push(message); return undefined; } },
        resolveCredential: async () => ({ type: 'oauth', access: 'a', expiresIn: 60_000, refresh: '' }),
        forges: async () => [],
        clientAuth: async () => KNOWN,
        voice: true,
        homedir: home,
        userSettingKeys: () => ['damocles.language'],
        userValue: () => 'en',
        hostPolicy: () => ({ allowBypass: false }),
        savedHost: () => true,
        hostIdOf: (authority) => (authority === 'ssh+h1' ? 'h1' : undefined),
        hostVerdicts: async () => undefined,
        endpointHost: () => undefined,
        relayed: async () => undefined,
        relayToken: async () => ({ type: 'none' }),
        engineHalted: () => false,
        local: { mcpServers: async () => [], modelsSource: async () => ({ definitions: [], builtinEntries: [], shown: {} }) } as unknown as LocalUserScope,
        log: (line) => lines.push(line),
        ...overrides,
      }),
      lines,
    };
  }

  it('answers a known provider with this computer\'s checked credential, logging the provider and never the secret', async () => {
    const { relays: user, lines } = await relays();
    await expect(user.credentials('loopback', 'anthropic')).resolves.toEqual({ type: 'oauth', access: 'a', expiresIn: 60_000, refresh: '' });
    await expect(user.credentials('loopback', 'evil')).rejects.toThrow('not a provider');
    expect(lines).toEqual(['[remote] user.credentials anthropic for loopback']);
  });

  it('judges an ask that arrives while the local core start\'s sign-in read is under way against that read, never the empty snapshot', async () => {
    let loaded: ((auth: HeldAuth) => void) | undefined;
    const { relays: user } = await relays({ clientAuth: () => new Promise<HeldAuth>((resolve) => { loaded = resolve; }) });
    // the local core became ready and its runtime is still loading this computer's sign-ins
    const startup = user.authChanged();
    await vi.waitFor(() => expect(loaded).toBeDefined());
    const asked = user.credentials('ssh+h1', 'openai');
    loaded!(KNOWN);
    await startup;
    await expect(asked).resolves.toEqual({ type: 'oauth', access: 'a', expiresIn: 60_000, refresh: '' });
  });

  it('sends an API key\'s env only to a daemon whose welcome lists the feature', async () => {
    const env = { CLOUDFLARE_ACCOUNT_ID: 'acct' };
    const { relays: user } = await relays({ resolveCredential: async () => ({ type: 'api_key', key: 'cf', env }) });
    await expect(user.credentials('ssh+h1', 'openai', [BROKER_ENV_FEATURE])).resolves.toEqual({ type: 'api_key', key: 'cf', env });
    await expect(user.credentials('ssh+h1', 'openai', [])).resolves.toEqual({ type: 'api_key', key: 'cf' });
    expect(FEATURES).toContain(BROKER_ENV_FEATURE);
  });

  it('starts an attach at once with the sign-ins, user files and managed servers pending, makes them known as their reads land, and sends the servers once read', async () => {
    let loaded: ((auth: HeldAuth) => void) | undefined;
    let mcpLoaded: (() => void) | undefined;
    const SERVER = { name: 'notes', tools: [], resources: false };
    const { relays: user } = await relays({
      clientAuth: () => new Promise<HeldAuth>((resolve) => { loaded = resolve; }),
      local: { mcpServers: () => new Promise((resolve) => { mcpLoaded = () => resolve([SERVER]); }), modelsSource: async () => EMPTY_SOURCE } as unknown as LocalUserScope,
    });
    const published: Array<[string, unknown]> = [];
    const mirrors = await user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors;
    expect(mirrors.clientAuth).toEqual({ providers: {}, pending: 'reading' });
    expect(mirrors.clientUser).toEqual({ settings: {}, permissionRules: [], pending: 'reading' });
    // a core would read no personal servers as none and no managed servers as no account, so they are marked not read yet
    expect(published).toEqual([['clientMcp', { servers: [], pending: 'reading' }], ['clientForges', { servers: [], pending: true }]]);
    const startup = firstReads(user);
    await vi.waitFor(() => expect(loaded && mcpLoaded).toBeDefined());
    loaded!({ providers: {} });
    mcpLoaded!();
    await startup;
    // known with no provider is a value of its own, which replaces the pending one
    expect(published).toHaveLength(6);
    expect(published.slice(2)).toEqual(expect.arrayContaining([
      ['clientAuth', { providers: {} }],
      ['clientUser', { settings: { 'damocles.language': 'en' }, permissionRules: [{ allow: [], ask: [], deny: ['Bash(rm:*)'], dir: '.claude' }] }],
      ['clientMcp', { servers: [SERVER] }],
      ['clientForges', { servers: [] }],
    ]));
    loaded = undefined;
    const again = user.authChanged();
    await vi.waitFor(() => expect(loaded).toBeDefined());
    loaded!({ providers: {} });
    await again;
    expect(published).toHaveLength(6);
  });

  // a daemon's core read the empty values a failed read left as no sign-in, so a send billed the host's own credential
  it('keeps the sign-ins pending after a failed read, saying why, until a read lands', async () => {
    let halted = true;
    let answer: () => Promise<HeldAuth> = () => Promise.reject(new Error('Damocles Core is not running'));
    const { relays: user } = await relays({ clientAuth: () => answer(), engineHalted: () => halted });
    await Promise.all([user.userChanged(), user.mcpChanged(), user.forgesChanged(), user.modelsChanged()]);
    const published: Array<[string, unknown]> = [];
    const older: Array<[string, unknown]> = [];
    await user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors;
    const auth = () => published.filter(([topic]) => topic === 'clientAuth').map(([, value]) => value);
    await expect(user.authChanged()).rejects.toThrow('not running');
    expect(auth()).toEqual([{ providers: {}, pending: 'engineStopped' }]);
    // an older daemon would read a pending value as none, so it never hears one
    expect((await user.attach((topic, value) => older.push([topic, value]), 'ssh+h2', false, OLDER, ASKER).mirrors).clientAuth).toEqual({ providers: {} });
    halted = false;
    user.engineHaltedChanged();
    expect(auth()).toEqual([{ providers: {}, pending: 'engineStopped' }, { providers: {}, pending: 'readFailed' }]);
    answer = async () => KNOWN;
    await user.authChanged();
    expect(auth()).toEqual([
      { providers: {}, pending: 'engineStopped' },
      { providers: {}, pending: 'readFailed' },
      { providers: {}, pending: 'reading' },
      { providers: { anthropic: { type: 'oauth', expiresIn: 0, hasKey: false, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } },
    ]);
    expect(older.filter(([topic]) => topic === 'clientAuth')).toEqual([['clientAuth', auth()[3]]]);
    // a later failed read keeps the known value
    answer = () => Promise.reject(new Error('Damocles Core is not running'));
    await expect(user.authChanged()).rejects.toThrow('not running');
    expect(auth()).toHaveLength(4);
  });

  // a relaunch reattaches a remote core before the local core is ready; a core that started from the empty snapshot refused every send as signed out
  it('starts an older daemon\'s attach made before the first reads from what they read, never the empty snapshots', async () => {
    let loaded: ((auth: HeldAuth) => void) | undefined;
    const { relays: user } = await relays({ clientAuth: () => new Promise<HeldAuth>((resolve) => { loaded = resolve; }) });
    const published: Array<[string, unknown]> = [];
    const attach = user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, OLDER, ASKER);
    const startup = firstReads(user);
    await vi.waitFor(() => expect(loaded).toBeDefined());
    loaded!(KNOWN);
    await startup;
    const mirrors = await attach.mirrors;
    expect(mirrors.clientAuth).toEqual({ providers: { anthropic: { type: 'oauth', expiresIn: 0, hasKey: false, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } });
    expect(mirrors.clientUser).toEqual({ settings: { 'damocles.language': 'en' }, permissionRules: [{ allow: [], ask: [], deny: ['Bash(rm:*)'], dir: '.claude' }] });
    // nothing reaches it as a delta: it starts from the values themselves
    expect(published).toEqual([['clientMcp', { servers: [] }], ['clientForges', { servers: [] }]]);
  });

  it('starts an older daemon\'s attach from the empty snapshot once the first sign-in read failed, since it reads no pending value', async () => {
    const { relays: user } = await relays({ clientAuth: () => Promise.reject(new Error('Damocles Core is not running')) });
    const attach = user.attach(() => undefined, 'ssh+h1', false, OLDER, ASKER);
    await expect(user.authChanged()).rejects.toThrow('not running');
    await Promise.all([user.userChanged(), user.mcpChanged(), user.forgesChanged(), user.modelsChanged()]);
    expect((await attach.mirrors).clientAuth).toEqual({ providers: {} });
  });

  // a relaunch reattached a remote core before the local core read its personal MCP servers and forge files: the remote core
  // saw no personal servers and no forge account, so the forge tool group was not loadable and no git takeover applied
  it('starts an older daemon\'s attach made before the first reads from the real clientMcp and clientForges, with no update ahead of them', async () => {
    const SERVER = { name: 'notes', tools: [], resources: false };
    const FORGE = { id: 'gitlab.com', webUrl: 'https://gitlab.com', gitHosts: ['gitlab.com'], hasAccount: true };
    let mcpLoaded: (() => void) | undefined;
    let forgesLoaded: (() => void) | undefined;
    const { relays: user } = await relays({
      local: { mcpServers: () => new Promise((resolve) => { mcpLoaded = () => resolve([SERVER]); }), modelsSource: async () => EMPTY_SOURCE } as unknown as LocalUserScope,
      forges: () => new Promise((resolve) => { forgesLoaded = () => resolve([FORGE]); }),
    });
    const published: Array<[string, unknown]> = [];
    let settled = false;
    const attach = user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, OLDER, ASKER);
    void attach.mirrors.then(() => (settled = true));
    const startup = firstReads(user);
    await vi.waitFor(() => expect(mcpLoaded && forgesLoaded).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 0));
    // the sign-ins and user files are read; the personal servers and forge files are not yet
    expect(settled).toBe(false);
    expect(published).toEqual([]);
    mcpLoaded!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    forgesLoaded!();
    await startup;
    await attach.mirrors;
    expect(published).toEqual([['clientMcp', { servers: [SERVER] }], ['clientForges', { servers: [FORGE] }]]);
  });

  it('starts an older daemon\'s attach once the first MCP and forge reads failed, never waiting on them', async () => {
    const { relays: user } = await relays({
      local: { mcpServers: () => Promise.reject(new Error('Damocles Core is not running')), modelsSource: async () => EMPTY_SOURCE } as unknown as LocalUserScope,
      forges: () => Promise.reject(new Error('Damocles Core is not running')),
    });
    const published: Array<[string, unknown]> = [];
    const attach = user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, OLDER, ASKER);
    await Promise.all([user.authChanged(), user.userChanged(), user.modelsChanged()]);
    await expect(user.mcpChanged()).rejects.toThrow('not running');
    await expect(user.forgesChanged()).rejects.toThrow('not running');
    await attach.mirrors;
    expect(published).toEqual([['clientMcp', { servers: [] }], ['clientForges', { servers: [] }]]);
  });

  it('refuses an answer the local core sent with a refresh token', async () => {
    const { relays: user } = await relays({ resolveCredential: async () => ({ type: 'oauth', access: 'a', expiresIn: 1, refresh: 'rt' }) as unknown as BrokerAnswer });
    await expect(user.credentials('loopback', 'anthropic')).rejects.toThrow('refresh token');
  });

  it('starts each attach from its values and publishes later changes to every attach, with YOLO refused', async () => {
    let auth = KNOWN;
    let language = 'en';
    const { relays: user } = await relays({ clientAuth: async () => auth, userValue: () => language });
    await firstReads(user);
    const published: Array<[string, unknown]> = [];
    const attach = user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER);
    expect((await attach.mirrors).clientPolicy).toEqual({ voice: true, allowBypass: false });
    // a host on this computer reaches this computer's loopback endpoints
    expect((await user.attach(() => undefined, 'loopback', true, CURRENT, ASKER).mirrors).clientPolicy).toEqual({ voice: true, allowBypass: false, sharedLoopback: true });
    // the relayed MCP servers go with every attach, none here
    expect(published).toEqual([['clientMcp', { servers: [] }], ['clientForges', { servers: [] }]]);
    auth = { providers: { openai: { type: 'api_key', hasKey: true, flatFee: false } } };
    language = 'el';
    await user.authChanged();
    await user.userChanged();
    expect(published.slice(2)).toEqual([
      ['clientAuth', { providers: { openai: { type: 'api_key', hasKey: true, flatFee: false } } }],
      ['clientUser', { settings: { 'damocles.language': 'el' }, permissionRules: [{ allow: [], ask: [], deny: ['Bash(rm:*)'], dir: '.claude' }] }],
    ]);
    await user.authChanged();
    expect(published).toHaveLength(4);
    attach.subscription.dispose();
    language = 'en';
    await user.userChanged();
    expect(published).toHaveLength(4);
  });

  it('publishes a Prefer API key change in clientAuth, which the local core reads from the setting, and never in clientUser', async () => {
    const setting = new Map<string, unknown>([['damocles.language', 'en']]);
    const { relays: user } = await relays({
      clientAuth: async () => ({ providers: { openai: { type: 'api_key', hasKey: true, flatFee: false, ...(setting.get('damocles.openai.preferApiKey') === true ? { preferApiKey: true } : {}) } } }),
      userSettingKeys: () => relayedUserSettingKeys({ keys: [...PREFER_API_KEY_SETTINGS, 'damocles.language'], clientMachineKeys: new Set(), hostKeys: new Set() }),
      userValue: (key) => setting.get(key),
    });
    const published: Array<[string, unknown]> = [];
    await firstReads(user);
    const mirrors = await user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors;

    setting.set('damocles.openai.preferApiKey', true);
    await user.authChanged();
    await user.userChanged();

    const sent = (topic: string) => published.filter(([t]) => t === topic).map(([, value]) => value);
    expect(mirrors.clientAuth).toEqual({ providers: { openai: { type: 'api_key', hasKey: true, flatFee: false } } });
    expect(sent('clientAuth')).toEqual([{ providers: { openai: { type: 'api_key', hasKey: true, flatFee: false, preferApiKey: true } } }]);
    expect(mirrors.clientUser).toEqual({ settings: { 'damocles.language': 'en' }, permissionRules: [{ allow: [], ask: [], deny: ['Bash(rm:*)'], dir: '.claude' }] });
    expect(sent('clientUser')).toEqual([]);
  });

  it('gives each attach its host\'s configured policy and publishes a change only to that host\'s attaches', async () => {
    const settings = new Map<string, { allowBypass: boolean; defaultPermissionMode?: 'plan' | 'acceptEdits'; agentForwarding?: boolean }>([
      ['ssh+prod', { allowBypass: false, defaultPermissionMode: 'plan' }],
      ['ssh+dev', { allowBypass: true, agentForwarding: true }],
    ]);
    const { relays: user } = await relays({ hostPolicy: (authority) => settings.get(authority) ?? { allowBypass: false } });
    await firstReads(user);
    const prod: Array<[string, unknown]> = [];
    const dev: Array<[string, unknown]> = [];
    expect((await user.attach((topic, value) => prod.push([topic, value]), 'ssh+prod', false, CURRENT, ASKER).mirrors).clientPolicy).toEqual({ voice: true, allowBypass: false, defaultPermissionMode: 'plan' });
    expect((await user.attach((topic, value) => dev.push([topic, value]), 'ssh+dev', false, CURRENT, ASKER).mirrors).clientPolicy).toEqual({ voice: true, allowBypass: true, agentForwarding: true });
    settings.set('ssh+prod', { allowBypass: true, defaultPermissionMode: 'acceptEdits' });
    user.policyChanged('ssh+prod');
    // an unchanged policy publishes nothing
    user.policyChanged('ssh+dev');
    expect(prod).toEqual([['clientMcp', { servers: [] }], ['clientForges', { servers: [] }], ['clientPolicy', { voice: true, allowBypass: true, defaultPermissionMode: 'acceptEdits' }]]);
    expect(dev).toEqual([['clientMcp', { servers: [] }], ['clientForges', { servers: [] }]]);
  });

  it('publishes the snapshot read last when refreshes overlap, however their reads finish', async () => {
    const older: HeldAuth = { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } };
    const newer: HeldAuth = { providers: { openai: { type: 'api_key', hasKey: true, flatFee: false } } };
    let current = older;
    const reads: Array<() => void> = [];
    const { relays: user } = await relays({
      clientAuth: () => {
        const snapshot = current;
        return new Promise((resolve) => reads.push(() => resolve(snapshot)));
      },
    });
    const startup = firstReads(user);
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    reads.pop()!();
    await startup;
    const published: unknown[] = [];
    await user.attach((_topic, value) => published.push(value), 'ssh+h1', false, CURRENT, ASKER).mirrors;
    let settled = 0;
    const first = user.authChanged().then(() => settled++);
    current = newer;
    const second = user.authChanged().then(() => settled++);
    // the newest read in flight answers first, as when the earlier one is slow
    while (settled < 2) {
      reads.pop()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all([first, second]);
    expect(published.at(-1)).toEqual({ providers: { openai: { type: 'api_key', hasKey: true, flatFee: false } } });
  });

  it('publishes clientForges only to a daemon that lists it, with ids, URLs, git hosts and account-exists alone', async () => {
    let servers: Array<Record<string, unknown>> = [];
    const { relays: user } = await relays({ forges: async () => servers as never });
    await firstReads(user);
    const listing: Array<[string, unknown]> = [];
    const older: Array<[string, unknown]> = [];
    await user.attach((topic, value) => listing.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors;
    await user.attach((topic, value) => older.push([topic, value]), 'ssh+h2', false, CURRENT.filter((feature) => feature !== 'clientForges'), ASKER).mirrors;
    servers = [{ id: 'gitlab.com', webUrl: 'https://gitlab.com', gitHosts: ['gitlab.com'], hasAccount: true, login: 'alexios-s', token: 'glpat-x' }];
    await Promise.all([user.forgesChanged(), user.forgesChanged()]);
    expect(listing.filter(([topic]) => topic === 'clientForges')).toEqual([['clientForges', { servers: [] }], ['clientForges', { servers: [{ id: 'gitlab.com', webUrl: 'https://gitlab.com', gitHosts: ['gitlab.com'], hasAccount: true }] }]]);
    expect(JSON.stringify(listing)).not.toMatch(/alexios-s|glpat/);
    expect(older.filter(([topic]) => topic === 'clientForges')).toEqual([]);
  });

  it('publishes no clientForges to an authority without a saved host, whose git relay answers nothing', async () => {
    const { relays: user } = await relays({ savedHost: (authority) => authority !== 'loopback', forges: async () => [{ id: 'gitlab.com', webUrl: 'https://gitlab.com', gitHosts: ['gitlab.com'], hasAccount: true }] });
    await firstReads(user);
    const loopback: Array<[string, unknown]> = [];
    await user.attach((topic, value) => loopback.push([topic, value]), 'loopback', false, CURRENT, ASKER).mirrors;
    await user.forgesChanged();
    expect(loopback.filter(([topic]) => topic === 'clientForges')).toEqual([]);
  });

  it('keeps the managed servers marked not read yet after a failed read, until a read lands', async () => {
    const FORGE = { id: 'gitlab.com', webUrl: 'https://gitlab.com', gitHosts: ['gitlab.com'], hasAccount: true };
    let answer: () => Promise<never[] | Array<typeof FORGE>> = () => Promise.reject(new Error('Damocles Core is not running'));
    const { relays: user } = await relays({ forges: () => answer() });
    const published: Array<[string, unknown]> = [];
    await user.attach((topic, value) => { if (topic === 'clientForges') published.push([topic, value]); }, 'ssh+h1', false, CURRENT, ASKER).mirrors;
    await expect(user.forgesChanged()).rejects.toThrow('not running');
    expect(published).toEqual([['clientForges', { servers: [], pending: true }]]);
    answer = async () => [FORGE];
    await user.forgesChanged();
    expect(published).toEqual([['clientForges', { servers: [], pending: true }], ['clientForges', { servers: [FORGE] }]]);
  });

  // a daemon's core read the empty list a failed read left as no personal servers, so a first prompt ran without them
  it('keeps the personal MCP servers marked not read yet after a failed read, saying why, until a read lands, and only toward a daemon that reads the mark', async () => {
    const SERVER = { name: 'notes', tools: [], resources: false };
    let answer: () => Promise<Array<typeof SERVER>> = () => Promise.reject(new Error('Damocles Core is not running'));
    const { relays: user } = await relays({ local: { mcpServers: () => answer(), modelsSource: async () => EMPTY_SOURCE } as unknown as LocalUserScope });
    await Promise.all([user.authChanged(), user.userChanged(), user.forgesChanged(), user.modelsChanged()]);
    const published: Array<[string, unknown]> = [];
    const older: Array<[string, unknown]> = [];
    await user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors;
    const mcp = () => published.filter(([topic]) => topic === 'clientMcp').map(([, value]) => value);
    expect(mcp()).toEqual([{ servers: [], pending: 'reading' }]);
    await expect(user.mcpChanged()).rejects.toThrow('not running');
    expect(mcp()).toEqual([{ servers: [], pending: 'reading' }, { servers: [], pending: 'readFailed' }]);
    // an older daemon would read the mark as none, so it hears the list alone
    await user.attach((topic, value) => older.push([topic, value]), 'ssh+h2', false, OLDER, ASKER).mirrors;
    answer = async () => [SERVER];
    await user.mcpChanged();
    expect(mcp()).toEqual([{ servers: [], pending: 'reading' }, { servers: [], pending: 'readFailed' }, { servers: [], pending: 'reading' }, { servers: [SERVER] }]);
    expect(older.filter(([topic]) => topic === 'clientMcp')).toEqual([['clientMcp', { servers: [] }], ['clientMcp', { servers: [SERVER] }]]);
    // a later failed read keeps the list last read
    answer = () => Promise.reject(new Error('Damocles Core is not running'));
    await expect(user.mcpChanged()).rejects.toThrow('not running');
    expect(mcp()).toHaveLength(4);
  });

  it('leaves out a git host the takeover cannot name, which the daemon would refuse', async () => {
    const { relays: user } = await relays({ forges: async () => [{ id: 'git.example.com', webUrl: 'https://git.example.com', gitHosts: ['git.example.com', '[::1]:8443'], hasAccount: true }] });
    await firstReads(user);
    const published: Array<[string, unknown]> = [];
    await user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors;
    expect(published.find(([topic]) => topic === 'clientForges')).toEqual(['clientForges', { servers: [{ id: 'git.example.com', webUrl: 'https://git.example.com', gitHosts: ['git.example.com'], hasAccount: true }] }]);
  });

  it('registers nothing for an attach disposed before its first reads settled', async () => {
    for (const features of [CURRENT, OLDER]) {
      let forgesLoaded: (() => void) | undefined;
      let reads = 0;
      const FORGE = { id: 'gitlab.com', webUrl: 'https://gitlab.com', gitHosts: ['gitlab.com'], hasAccount: true };
      const { relays: user } = await relays({ forges: () => (++reads === 1 ? new Promise((resolve) => { forgesLoaded = () => resolve([]); }) : Promise.resolve([FORGE])) });
      const published: Array<[string, unknown]> = [];
      const attach = user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, features, ASKER);
      const startup = firstReads(user);
      attach.subscription.dispose();
      await vi.waitFor(() => expect(forgesLoaded).toBeDefined());
      forgesLoaded!();
      await startup;
      await attach.mirrors;
      // a later change reaches every registered attach; one that starts at once heard only the marker it started with
      await user.forgesChanged();
      expect(published).toEqual(features === CURRENT ? [['clientMcp', { servers: [], pending: 'reading' }], ['clientForges', { servers: [], pending: true }]] : []);
    }
  });

  it('sends each OAuth expiry as the ms left on this computer\'s clock, never the time itself', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const held: HeldAuth = { providers: { anthropic: { type: 'oauth', expires: 1_000_000 + 3_600_000, hasKey: false, flatFee: false } } };
    const { relays: user } = await relays({ clientAuth: async () => held });
    const published: unknown[] = [];
    await firstReads(user);
    const attach = user.attach((_topic, value) => published.push(value), 'ssh+h1', false, CURRENT, ASKER);
    expect((await attach.mirrors).clientAuth).toEqual({ providers: { anthropic: { type: 'oauth', expiresIn: 3_600_000, hasKey: false, flatFee: false } } });
    now.mockReturnValue(1_000_000 + 60_000);
    expect((await user.attach(() => undefined, 'ssh+h1', false, CURRENT, ASKER).mirrors).clientAuth).toEqual({ providers: { anthropic: { type: 'oauth', expiresIn: 3_540_000, hasKey: false, flatFee: false } } });
    expect(published).toEqual([{ servers: [] }, { servers: [] }]);
    now.mockRestore();
  });

  describe('a user rules file that cannot be read', () => {
    const RULES = [{ allow: [], ask: [], deny: ['Bash(rm:*)'], dir: '.claude' }];
    // a folder where the file was: it exists, and reading it fails with EISDIR on every platform
    const breakFile = async (file: string): Promise<void> => {
      await fs.rm(file, { force: true });
      await fs.mkdir(file);
    };
    const mendFile = async (file: string, deny: string[]): Promise<void> => {
      await fs.rm(file, { recursive: true, force: true });
      await fs.writeFile(file, JSON.stringify({ permissions: { deny } }));
    };
    const user = (published: Array<[string, unknown]>) => published.filter(([topic]) => topic === 'clientUser').map(([, value]) => value);
    const messages = (warnings: LocalizedText[]) => warnings.map((warning) => warning.message);

    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps sending the rules it last read, with one notice while it fails and another when it fails again', async () => {
      const { relays: relay, home, warnings } = await relays();
      const file = path.join(home, '.claude', 'settings.json');
      await relay.userChanged();
      const published: Array<[string, unknown]> = [];
      expect((await relay.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors).clientUser).toEqual({ settings: { 'damocles.language': 'en' }, permissionRules: RULES });

      await breakFile(file);
      await relay.userChanged();
      await relay.userChanged();
      expect(user(published)).toEqual([]);
      expect(warnings).toEqual([{ message: expect.stringContaining('keeps the rules it last read'), args: [file, { message: 'error {0}', args: ['EISDIR'] }] }]);

      await mendFile(file, ['Bash(git push:*)']);
      await relay.userChanged();
      expect(user(published)).toEqual([{ settings: { 'damocles.language': 'en' }, permissionRules: [{ ...RULES[0], deny: ['Bash(git push:*)'] }] }]);

      await breakFile(file);
      await relay.userChanged();
      expect(user(published)).toHaveLength(1);
      expect(messages(warnings)).toHaveLength(2);
      relay.dispose();
    });

    it('logs a failing file once while it fails for the same reason, and again once it fails after a read', async () => {
      const { relays: relay, home, lines } = await relays();
      const file = path.join(home, '.claude', 'settings.json');
      const failures = (): string[] => lines.filter((line) => line.startsWith(`[remote] ${file} could not be read`));
      await breakFile(file);
      await relay.userChanged();
      await relay.userChanged();
      await relay.userChanged();
      expect(failures()).toHaveLength(1);

      await mendFile(file, ['Bash(rm:*)']);
      await relay.userChanged();
      await breakFile(file);
      await relay.userChanged();
      expect(failures()).toHaveLength(2);
      relay.dispose();
    });

    it('marks a file never read as unreadable, naming it and why, and drops the mark once it reads', async () => {
      const { relays: relay, home, warnings } = await relays();
      const file = path.join(home, '.claude', 'settings.json');
      await breakFile(file);
      await relay.userChanged();
      const published: Array<[string, unknown]> = [];
      const unreadable = { file, reason: { message: 'error {0}', args: ['EISDIR'] } };
      expect((await relay.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors).clientUser).toEqual({ settings: { 'damocles.language': 'en' }, permissionRules: [], unreadable });
      expect(warnings).toEqual([{ message: expect.stringContaining('blocks every tool call'), args: [file, unreadable.reason] }]);

      await mendFile(file, ['Bash(rm:*)']);
      await relay.userChanged();
      expect(user(published)).toEqual([{ settings: { 'damocles.language': 'en' }, permissionRules: RULES }]);
      relay.dispose();
    });

    it('reads a missing file as no rules, with no mark and no notice', async () => {
      const { relays: relay, home, warnings } = await relays();
      await fs.rm(path.join(home, '.claude', 'settings.json'));
      await relay.userChanged();
      expect((await relay.attach(() => undefined, 'ssh+h1', false, CURRENT, ASKER).mirrors).clientUser).toEqual({ settings: { 'damocles.language': 'en' }, permissionRules: [] });
      expect(warnings).toEqual([]);
      relay.dispose();
    });

    it('reads a failing file again on its own, since no watcher reports a drive that answers again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { relays: relay, home } = await relays();
      const file = path.join(home, '.claude', 'settings.json');
      await breakFile(file);
      await relay.userChanged();
      const published: Array<[string, unknown]> = [];
      await relay.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, CURRENT, ASKER).mirrors;

      await mendFile(file, ['Bash(rm:*)']);
      await vi.advanceTimersByTimeAsync(RULES_REREAD_MS);
      await vi.waitFor(() => expect(user(published)).toEqual([{ settings: { 'damocles.language': 'en' }, permissionRules: RULES }]));
      // nothing fails now, so nothing is read again
      expect(vi.getTimerCount()).toBe(0);
      relay.dispose();
    });
  });

  describe('clientModels', () => {
    const definition = (id: string, location: ClientModelsSourceDefinition['location'], loopback = false, baseUrl = 'https://llm.example.com/v1'): ClientModelsSourceDefinition =>
      ({ id, digest: 'a'.repeat(64), name: id, api: 'openai-completions', baseUrl, headerNames: ['X-Org'], models: [{ id: 'm1', contextWindow: 8192 }], location, loopback });
    const SOURCE: ClientModelsSource = {
      definitions: [definition('cloud', { kind: 'direct' }), definition('mine', { kind: 'thisComputer' }, true, 'http://127.0.0.1:1234/v1'), definition('on-h1', { kind: 'host', hostId: 'h1' }, true, 'http://localhost:8080/v1')],
      builtinEntries: [{ provider: 'openai', digest: 'b'.repeat(64), models: [{ id: 'gpt-extra' }], modelOverrides: {} }],
      shown: { openrouter: ['a/b'] },
    };
    const routes = (models: ClientModels | undefined): Record<string, string> => Object.fromEntries((models?.definitions ?? []).map((relayed) => [relayed.id, relayed.route]));
    const lastModels = (published: Array<[string, unknown]>): ClientModels | undefined => published.filter(([topic]) => topic === 'clientModels').at(-1)?.[1] as ClientModels | undefined;

    it('classifies each route for the host it goes to', () => {
      expect(routeFor({ kind: 'direct' }, false, 'h1', false)).toBe('direct');
      // a loopback address reaches only the machine running the request, which is this computer's on a host sharing its loopback
      expect(routeFor({ kind: 'direct' }, true, 'h1', false)).toBe('relay');
      expect(routeFor({ kind: 'direct' }, true, 'h1', true)).toBe('direct');
      expect(routeFor({ kind: 'host', hostId: 'h1' }, true, 'h1', false)).toBe('direct');
      expect(routeFor({ kind: 'host', hostId: 'h1' }, false, 'h2', false)).toBe('relay');
      expect(routeFor({ kind: 'host', hostId: 'h1' }, false, undefined, true)).toBe('relay');
      expect(routeFor({ kind: 'thisComputer' }, true, 'h1', true)).toBe('direct');
      expect(routeFor({ kind: 'thisComputer' }, true, 'h1', false)).toBe('relay');
    });

    it('strips the location and loopback, so each host learns its route and only the saved host an endpoint lives on', () => {
      const { models } = clientModelsFor(SOURCE, 'h1', false, (id) => (id === 'h1' ? { name: 'build box', connected: false } : undefined));
      expect(routes(models)).toEqual({ cloud: 'direct', mine: 'relay', 'on-h1': 'direct' });
      expect(JSON.stringify(models)).not.toMatch(/location|loopback/);
      // the receiving host's own endpoint names it, as the host that reaches it directly
      expect(models.definitions.map((relayed) => relayed.endpointHost)).toEqual([undefined, undefined, { id: 'h1', name: 'build box', connected: true }]);
      expect(routes(clientModelsFor(SOURCE, 'h2', false).models)).toEqual({ cloud: 'direct', mine: 'relay', 'on-h1': 'relay' });
      expect(routes(clientModelsFor(SOURCE, undefined, true).models)).toEqual({ cloud: 'direct', mine: 'direct', 'on-h1': 'relay' });
    });

    it('sends a built-in provider\'s gateway on this computer\'s loopback directly to a host that shares that loopback, else through this computer', () => {
      const gateway: ClientModelsSourceDefinition = { id: 'openai', digest: 'c'.repeat(64), name: 'OpenAI', api: 'openai-responses', builtinBaseUrl: 'http://127.0.0.1:4000/v1', headerNames: [], models: [], location: { kind: 'direct' }, loopback: true };
      const source = { ...SOURCE, definitions: [gateway] };
      expect(routes(clientModelsFor(source, undefined, true).models)).toEqual({ openai: 'direct' });
      expect(relayRouteIds(clientModelsFor(source, undefined, true).models)).toEqual([]);
      expect(routes(clientModelsFor(source, 'h1', false).models)).toEqual({ openai: 'relay' });
    });

    it('publishes pending reading at once, then each attach its own host\'s value, and nothing to a daemon without userModels', async () => {
      const { relays: user } = await relays({ local: { mcpServers: async () => [], modelsSource: async () => SOURCE } as unknown as LocalUserScope });
      const h1: Array<[string, unknown]> = [];
      const loopback: Array<[string, unknown]> = [];
      const older: Array<[string, unknown]> = [];
      await user.attach((topic, value) => h1.push([topic, value]), 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await user.attach((topic, value) => loopback.push([topic, value]), 'loopback', true, FEATURES, ASKER).mirrors;
      await user.attach((topic, value) => older.push([topic, value]), 'ssh+h2', false, CURRENT, ASKER).mirrors;
      expect(lastModels(h1)).toEqual({ definitions: [], builtinEntries: [], shown: {}, pending: 'reading' });
      await user.modelsChanged();
      expect(routes(lastModels(h1))).toEqual({ cloud: 'direct', mine: 'relay', 'on-h1': 'direct' });
      expect(routes(lastModels(loopback))).toEqual({ cloud: 'direct', mine: 'direct', 'on-h1': 'relay' });
      expect(lastModels(h1)?.builtinEntries).toEqual(SOURCE.builtinEntries);
      expect(lastModels(h1)?.shown).toEqual(SOURCE.shown);
      expect(older.some(([topic]) => topic === 'clientModels')).toBe(false);
      // a read that changes nothing publishes nothing
      const count = h1.length;
      await user.modelsChanged();
      expect(h1).toHaveLength(count);
    });

    it('withholds a definition or entry holding a chat template variable from a daemon without userModels.templateVars', async () => {
      const llama: ClientModelsSourceDefinition = { ...definition('llama', { kind: 'direct' }), models: [{ id: 'q', compat: { thinkingFormat: 'chat-template', chatTemplateKwargs: { enable_thinking: { $var: 'thinking.enabled' } } } }] };
      const entry = { provider: 'anthropic', digest: 'd'.repeat(64), models: [{ id: 'x', compat: { chatTemplateKwargs: { effort: { $var: 'thinking.effort' } } } }], modelOverrides: {} };
      const source: ClientModelsSource = { ...SOURCE, definitions: [...SOURCE.definitions, llama], builtinEntries: [...SOURCE.builtinEntries, entry] };
      const { relays: user } = await relays({ local: { mcpServers: async () => [], modelsSource: async () => source } as unknown as LocalUserScope });
      const current: Array<[string, unknown]> = [];
      const older: Array<[string, unknown]> = [];
      await user.attach((topic, value) => current.push([topic, value]), 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await user.attach((topic, value) => older.push([topic, value]), 'ssh+h2', false, FEATURES.filter((feature) => feature !== CLIENT_MODEL_TEMPLATE_VARS_FEATURE), ASKER).mirrors;
      await user.modelsChanged();
      expect(Object.keys(routes(lastModels(current)))).toEqual(['cloud', 'mine', 'on-h1', 'llama']);
      expect(lastModels(current)?.builtinEntries.map((kept) => kept.provider)).toEqual(['openai', 'anthropic']);
      expect(Object.keys(routes(lastModels(older)))).toEqual(['cloud', 'mine', 'on-h1']);
      expect(lastModels(older)?.builtinEntries.map((kept) => kept.provider)).toEqual(['openai']);
    });

    // a daemon without userModels.stepfun ignores a StepFun route, so this computer's key would go to StepFun past it
    it('withholds the StepFun key from a daemon without userModels.stepfun only while this computer routes StepFun', async () => {
      const auth: HeldAuth = { providers: { ...KNOWN.providers, stepfun: { type: 'api_key', hasKey: true, flatFee: true } } };
      const gateway: ClientModelsSourceDefinition = { id: 'stepfun', digest: 'e'.repeat(64), name: 'StepFun', api: 'anthropic-messages', builtinBaseUrl: 'https://gw.example.com/stepfun', headerNames: [], models: [], location: { kind: 'direct' }, loopback: false };
      let source: ClientModelsSource = { ...SOURCE, definitions: [gateway] };
      const { relays: user, lines } = await relays({
        clientAuth: async () => auth,
        resolveCredential: async () => ({ type: 'api_key', key: 'sk-step' }),
        local: { mcpServers: async () => [], modelsSource: async () => source } as unknown as LocalUserScope,
      });
      await user.authChanged();
      const older = FEATURES.filter((feature) => feature !== CLIENT_MODEL_STEPFUN_FEATURE);
      const stepfunOf = (published: Array<[string, unknown]>): unknown => (published.filter(([topic]) => topic === 'clientAuth').at(-1)?.[1] as HeldAuth | undefined)?.providers['stepfun'];
      const current: Array<[string, unknown]> = [];
      const old: Array<[string, unknown]> = [];
      const currentMirrors = await user.attach((topic, value) => current.push([topic, value]), 'ssh+h1', false, FEATURES, ASKER).mirrors;
      const oldMirrors = await user.attach((topic, value) => old.push([topic, value]), 'ssh+h2', false, older, ASKER).mirrors;
      // before this computer's definitions are read, a route may exist
      expect(currentMirrors.clientAuth.providers['stepfun']).toBeDefined();
      expect(oldMirrors.clientAuth.providers['stepfun']).toBeUndefined();
      await user.modelsChanged();
      expect(old.filter(([topic]) => topic === 'clientAuth')).toEqual([]);
      await expect(user.credentials('ssh+h2', 'stepfun', older)).resolves.toEqual({ type: 'none' });
      expect(lines.at(-1)).toContain('answered none');
      await expect(user.credentials('ssh+h1', 'stepfun', FEATURES)).resolves.toEqual({ type: 'api_key', key: 'sk-step' });
      // with the route stopped the older daemon gets the key again, as before StepFun took routes
      source = { ...SOURCE, definitions: [] };
      await user.modelsChanged();
      expect(stepfunOf(old)).toEqual({ type: 'api_key', hasKey: true, flatFee: true });
      expect(current.filter(([topic]) => topic === 'clientAuth')).toEqual([]);
      await expect(user.credentials('ssh+h2', 'stepfun', older)).resolves.toEqual({ type: 'api_key', key: 'sk-step' });
      source = { ...SOURCE, definitions: [gateway] };
      await user.modelsChanged();
      expect(stepfunOf(old)).toBeUndefined();
      expect(Object.keys((old.filter(([topic]) => topic === 'clientAuth').at(-1)?.[1] as HeldAuth).providers)).toEqual(['anthropic', 'openai']);
    });

    // a daemon without userModels never receives clientModels, so it ignores every route this computer sets
    it('withholds the key of every routed built-in provider from a daemon without userModels, and only while it is routed', async () => {
      const auth: HeldAuth = { providers: { ...KNOWN.providers, deepseek: { type: 'api_key', hasKey: true, flatFee: false } } };
      const gateway: ClientModelsSourceDefinition = { id: 'deepseek', digest: 'e'.repeat(64), name: 'DeepSeek', api: 'openai-completions', builtinBaseUrl: 'https://gw.example.com/deepseek', headerNames: [], models: [], location: { kind: 'direct' }, loopback: false };
      let source: ClientModelsSource = { ...SOURCE, definitions: [gateway], routedBuiltins: ['deepseek'] };
      const changed: string[] = [];
      const { relays: user } = await relays({
        clientAuth: async () => auth,
        resolveCredential: async () => ({ type: 'api_key', key: 'sk-deep' }),
        local: { mcpServers: async () => [], modelsSource: async () => source } as unknown as LocalUserScope,
        withheldChanged: (authority) => changed.push(authority),
      });
      await user.authChanged();
      await user.modelsChanged();
      const old: Array<[string, unknown]> = [];
      const oldMirrors = await user.attach((topic, value) => old.push([topic, value]), 'ssh+h2', false, CURRENT, ASKER).mirrors;
      const currentMirrors = await user.attach(() => undefined, 'ssh+h1', false, FEATURES, ASKER).mirrors;
      expect(Object.keys(oldMirrors.clientAuth.providers)).toEqual(['anthropic', 'openai']);
      expect(currentMirrors.clientAuth.providers['deepseek']).toBeDefined();
      await expect(user.credentials('ssh+h2', 'deepseek', CURRENT)).resolves.toEqual({ type: 'none' });
      await expect(user.credentials('ssh+h1', 'deepseek', FEATURES)).resolves.toEqual({ type: 'api_key', key: 'sk-deep' });
      await expect(user.keyWithheld('ssh+h2', 'deepseek')).resolves.toBe(true);
      await expect(user.keyWithheld('ssh+h1', 'deepseek')).resolves.toBe(false);
      // only the route an update would carry to that host names the provider for an update there
      expect(user.withheldUntilUpdate('ssh+h2')).toEqual(['deepseek']);
      expect(user.withheldUntilUpdate('ssh+h1')).toEqual([]);
      expect(changed).toEqual(['ssh+h2']);
      // a provider this computer does not route keeps its key there
      await expect(user.credentials('ssh+h2', 'anthropic', CURRENT)).resolves.toEqual({ type: 'api_key', key: 'sk-deep' });
      source = { ...SOURCE, definitions: [], routedBuiltins: [] };
      await user.modelsChanged();
      expect((old.filter(([topic]) => topic === 'clientAuth').at(-1)?.[1] as HeldAuth).providers['deepseek']).toEqual({ type: 'api_key', hasKey: true, flatFee: false });
      await expect(user.credentials('ssh+h2', 'deepseek', CURRENT)).resolves.toEqual({ type: 'api_key', key: 'sk-deep' });
      expect(user.withheldUntilUpdate('ssh+h2')).toEqual([]);
      expect(changed).toEqual(['ssh+h2', 'ssh+h2']);
    });

    // a route whose address or bound keeps it from crossing would leave every host sending the key past it
    it('withholds the key of a routed built-in provider whose route no host receives from every host', async () => {
      const auth: HeldAuth = { providers: { ...KNOWN.providers, deepseek: { type: 'api_key', hasKey: true, flatFee: false } } };
      const { relays: user } = await relays({
        clientAuth: async () => auth,
        resolveCredential: async () => ({ type: 'api_key', key: 'sk-deep' }),
        local: { mcpServers: async () => [], modelsSource: async () => ({ ...SOURCE, routedBuiltins: ['deepseek'] }) } as unknown as LocalUserScope,
      });
      await user.authChanged();
      const mirrors = await user.attach(() => undefined, 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await user.modelsChanged();
      await expect(user.credentials('ssh+h1', 'deepseek', FEATURES)).resolves.toEqual({ type: 'none' });
      expect(mirrors.clientAuth.providers['deepseek']).toBeDefined();
      // an update would not carry the route, so it names no update
      expect(user.withheldUntilUpdate('ssh+h1')).toEqual([]);
    });

    // its clientAuth is still pending, and the read that lands replaces it with the withholding already applied
    it('publishes no clientAuth for a changed withholding to an attach whose sign-ins are still pending, and withholds in the value that replaces it', async () => {
      const gateway: ClientModelsSourceDefinition = { id: 'openai', digest: 'e'.repeat(64), name: 'OpenAI', api: 'openai-responses', builtinBaseUrl: 'https://gw.example.com/v1', headerNames: [], models: [], location: { kind: 'direct' }, loopback: false };
      let loaded: ((auth: HeldAuth) => void) | undefined;
      const { relays: user } = await relays({
        clientAuth: () => new Promise<HeldAuth>((resolve) => { loaded = resolve; }),
        local: { mcpServers: async () => [], modelsSource: async () => ({ ...SOURCE, definitions: [gateway], routedBuiltins: ['openai'] }) } as unknown as LocalUserScope,
      });
      const published: Array<[string, unknown]> = [];
      const mirrors = await user.attach((topic, value) => published.push([topic, value]), 'ssh+h2', false, CURRENT, ASKER).mirrors;
      expect(mirrors.clientAuth).toEqual({ providers: {}, pending: 'reading' });
      const reading = user.authChanged();
      await user.modelsChanged();
      expect(published.filter(([topic]) => topic === 'clientAuth')).toEqual([]);
      await vi.waitFor(() => expect(loaded).toBeDefined());
      loaded!(KNOWN);
      await reading;
      expect(published.filter(([topic]) => topic === 'clientAuth').map(([, value]) => Object.keys((value as HeldAuth).providers))).toEqual([['anthropic']]);
    });

    // such a daemon's core marks a StepFun extra Add to <host> and then refuses the change, and drops a StepFun route
    it('withholds StepFun\'s extra models and gateway route from a daemon without userModels.stepfun, and sends it StepFun\'s model changes', async () => {
      const gateway: ClientModelsSourceDefinition = { id: 'stepfun', digest: 'e'.repeat(64), name: 'StepFun', api: 'anthropic-messages', builtinBaseUrl: 'http://127.0.0.1:4000/stepfun', headerNames: [], models: [], location: { kind: 'direct' }, loopback: true };
      const extras = { provider: 'stepfun', digest: 'f'.repeat(64), models: [{ id: 'step-x' }], modelOverrides: { 'step-5-preview': { name: 'Step Five' } } };
      const changes = { provider: 'stepfun', digest: '1'.repeat(64), models: [], modelOverrides: { 'step-5-preview': { name: 'Step Five' } } };
      let source: ClientModelsSource = { ...SOURCE, definitions: [...SOURCE.definitions, gateway], builtinEntries: [...SOURCE.builtinEntries, extras] };
      const reported: Array<[string, readonly string[]]> = [];
      const { relays: user } = await relays({
        local: { mcpServers: async () => [], modelsSource: async () => source } as unknown as LocalUserScope,
        relayed: async (asker, ids) => void reported.push([asker.attachId, ids]),
      });
      const current: Array<[string, unknown]> = [];
      const older: Array<[string, unknown]> = [];
      const OLD_ASKER = { hostId: 'h2', attachId: 'b'.repeat(32) };
      await user.attach((topic, value) => current.push([topic, value]), 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await user.attach((topic, value) => older.push([topic, value]), 'ssh+h2', false, FEATURES.filter((feature) => feature !== CLIENT_MODEL_STEPFUN_FEATURE), OLD_ASKER).mirrors;
      await user.modelsChanged();
      expect(routes(lastModels(current))).toEqual({ cloud: 'direct', mine: 'relay', 'on-h1': 'direct', stepfun: 'relay' });
      expect(lastModels(current)?.builtinEntries.map((kept) => kept.provider)).toEqual(['openai', 'stepfun']);
      expect(routes(lastModels(older))).toEqual({ cloud: 'direct', mine: 'relay', 'on-h1': 'relay' });
      expect(lastModels(older)?.builtinEntries.map((kept) => kept.provider)).toEqual(['openai']);
      // this computer's core serves that attach no StepFun route
      expect(reported.filter(([attachId]) => attachId === OLD_ASKER.attachId).at(-1)?.[1]).toEqual(['mine', 'on-h1']);
      source = { ...source, builtinEntries: [...SOURCE.builtinEntries, changes] };
      await user.modelsChanged();
      expect(lastModels(older)?.builtinEntries).toEqual([...SOURCE.builtinEntries, changes]);
    });

    it('marks a failed read readFailed, or engineStopped while the engine is halted, and keeps a value once read', async () => {
      let halted = false;
      let fail = true;
      const { relays: user } = await relays({
        engineHalted: () => halted,
        local: { mcpServers: async () => [], modelsSource: async () => { if (fail) throw new Error('core down'); return SOURCE; } } as unknown as LocalUserScope,
      });
      const published: Array<[string, unknown]> = [];
      await user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await expect(user.modelsChanged()).rejects.toThrow('core down');
      expect(lastModels(published)?.pending).toBe('readFailed');
      halted = true;
      user.engineHaltedChanged();
      expect(lastModels(published)).toEqual({ definitions: [], builtinEntries: [], shown: {}, pending: 'engineStopped' });
      halted = false;
      fail = false;
      await user.modelsChanged();
      expect(lastModels(published)?.pending).toBeUndefined();
      fail = true;
      await expect(user.modelsChanged()).rejects.toThrow('core down');
      expect(routes(lastModels(published))).toEqual({ cloud: 'direct', mine: 'relay', 'on-h1': 'direct' });
    });

    it('refuses a definition holding a $ or ! value and drops past the size bound, logging only the counts', async () => {
      const huge = definition('huge', { kind: 'direct' });
      const source: ClientModelsSource = {
        definitions: [definition('ok', { kind: 'direct' }), { ...definition('env', { kind: 'direct' }), name: '$SECRET_NAME' }, { ...huge, models: Array.from({ length: 512 }, (_, i) => ({ id: `m${i}`, name: 'x'.repeat(2048) })) }],
        builtinEntries: [],
        shown: {},
      };
      const { relays: user, lines } = await relays({ local: { mcpServers: async () => [], modelsSource: async () => source } as unknown as LocalUserScope });
      const published: Array<[string, unknown]> = [];
      await user.attach((topic, value) => published.push([topic, value]), 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await user.modelsChanged();
      expect(routes(lastModels(published))).toEqual({ ok: 'direct' });
      expect(lines).toContain('[remote] clientModels: 1 definitions, entries or shown lists refused, 1 dropped past the size bound');
      expect(lines.join('\n')).not.toContain('SECRET_NAME');
    });

    it('drops shown lists last to fit the size bound, so a value always fits', () => {
      // about 0.52 MB of JSON each, so two fit in 1 MiB and three do not
      const shown = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`provider-${i}`, Array.from({ length: 512 }, (_unused, n) => `${n}-${'x'.repeat(1000)}`)]));
      const { models, dropped } = clientModelsFor({ definitions: [], builtinEntries: [], shown }, 'h1', false);
      expect(Object.keys(models.shown)).toEqual(['provider-0', 'provider-1']);
      expect(dropped).toBe(2);
    });

    it('hands this computer\'s core only the verdicts on ids this host was sent, and forgets them when the attach goes', async () => {
      const told: Array<[string, unknown]> = [];
      const { relays: user } = await relays({
        hostVerdicts: async (hostId, verdicts) => { told.push([hostId, verdicts]); },
        local: { mcpServers: async () => [], modelsSource: async () => SOURCE } as unknown as LocalUserScope,
      });
      await user.modelsChanged();
      const attach = user.attach(() => undefined, 'ssh+h1', false, FEATURES, ASKER);
      await attach.mirrors;
      await user.modelVerdicts('ssh+h1', { definitions: { cloud: { reason: 'definition-conflict', field: 'baseUrl' }, other: { reason: 'defined-on-host' } }, builtins: { openai: 'add-to-host', anthropic: 'present' } });
      expect(told).toEqual([['h1', { definitions: { cloud: { reason: 'definition-conflict', field: 'baseUrl' } }, builtins: { openai: 'add-to-host' } }]]);
      await user.resendVerdicts();
      expect(told).toHaveLength(2);
      attach.subscription.dispose();
      await vi.waitFor(() => expect(told.at(-1)).toEqual(['h1', undefined]));
      await expect(user.modelVerdicts('ssh+h1', { definitions: {}, builtins: {} })).rejects.toThrow('not attached');
    });

    it('lets a relayed provider\'s broker answer with header env and its version through unchanged', async () => {
      const answer: BrokerAnswer = { type: 'api_key', key: 'sk-endpoint', env: { DAMOCLES_H_0: 'org-1', DAMOCLES_H_1: 'x'.repeat(MAX_BROKER_ENV_VALUE_CHARS) }, forDigest: 'a'.repeat(64) };
      const { relays: user } = await relays({ clientAuth: async () => ({ providers: { mine: { type: 'api_key', hasKey: true, flatFee: false } } }), resolveCredential: async () => answer });
      await expect(user.credentials('ssh+h1', 'mine', FEATURES)).resolves.toEqual(answer);
    });

    it("answers a relayed definition's key only to a host its clientModels carried it to with route direct, and a relay route the engine's token", async () => {
      const answer: BrokerAnswer = { type: 'api_key', key: 'sk-endpoint', env: { DAMOCLES_H_0: 'org-1' } };
      const providers = Object.fromEntries(['cloud', 'mine', 'on-h1', 'openai'].map((id) => [id, { type: 'api_key' as const, hasKey: true, flatFee: false }]));
      const resolved: string[] = [];
      const minted: Array<[unknown, string]> = [];
      const token = `dmr_${'A'.repeat(43)}`;
      const { relays: user, lines } = await relays({
        clientAuth: async () => ({ providers }),
        resolveCredential: async (provider) => { resolved.push(provider); return answer; },
        relayToken: async (asker, definitionId) => { minted.push([asker, definitionId]); return { type: 'api_key', key: token, env: { DAMOCLES_H_0: 'org-1' } }; },
        local: { mcpServers: async () => [], modelsSource: async () => SOURCE } as unknown as LocalUserScope,
      });
      await user.modelsChanged();
      await user.attach(() => undefined, 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await user.attach(() => undefined, 'ssh+h2', false, CURRENT, ASKER).mirrors;
      await expect(user.credentials('ssh+h1', 'cloud', FEATURES)).resolves.toEqual(answer);
      await expect(user.credentials('ssh+h1', 'on-h1', FEATURES)).resolves.toEqual(answer);
      // this computer's loopback endpoint routes relay for h1: the host gets the attach's token, never the key or a header value
      await expect(user.credentials('ssh+h1', 'mine', FEATURES)).resolves.toEqual({ type: 'api_key', key: token });
      expect(minted).toEqual([[ASKER, 'mine']]);
      // h2's daemon was sent no clientModels at all
      await expect(user.credentials('ssh+h2', 'cloud', CURRENT)).resolves.toEqual({ type: 'none' });
      // a provider no definition of this computer names is answered as before
      await expect(user.credentials('ssh+h2', 'openai', CURRENT)).resolves.toEqual(answer);
      expect(resolved).toEqual(['cloud', 'on-h1', 'openai']);
      expect(lines).toContain('[remote] user.credentials mine for ssh+h1: a relay route\'s token');
      expect(lines).toContain('[remote] user.credentials cloud for ssh+h2: answered none, a definition that host was not sent');
      expect(lines.join('\n')).not.toContain(token);
    });

    it('mints the token for the attach the ask arrived on, while an older attach of the same host is still going', async () => {
      const minted: unknown[] = [];
      const { relays: user } = await relays({
        clientAuth: async () => ({ providers: { mine: { type: 'api_key', hasKey: true, flatFee: false } } }),
        relayToken: async (asker) => { minted.push(asker); return { type: 'api_key', key: `dmr_${'B'.repeat(43)}` }; },
        local: { mcpServers: async () => [], modelsSource: async () => SOURCE } as unknown as LocalUserScope,
      });
      await user.modelsChanged();
      const newer = { hostId: 'h1', attachId: 'c'.repeat(32) };
      await user.attach(() => undefined, 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await user.attach(() => undefined, 'ssh+h1', false, FEATURES, newer).mirrors;
      await user.credentials('ssh+h1', 'mine', FEATURES, newer.attachId);
      await user.credentials('ssh+h1', 'mine', FEATURES, ASKER.attachId);
      expect(minted).toEqual([newer, ASKER]);
      // an attach that ended answers its late ask nothing
      await expect(user.credentials('ssh+h1', 'mine', FEATURES, 'd'.repeat(32))).resolves.toEqual({ type: 'none' });
    });

    it('refuses to pass on anything but a token for a relay route, so a key never reaches the host by that path', async () => {
      const { relays: user } = await relays({
        clientAuth: async () => ({ providers: { mine: { type: 'api_key', hasKey: true, flatFee: false } } }),
        relayToken: async () => ({ type: 'api_key', key: 'sk-the-real-key' }),
        local: { mcpServers: async () => [], modelsSource: async () => SOURCE } as unknown as LocalUserScope,
      });
      await user.modelsChanged();
      await user.attach(() => undefined, 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await expect(user.credentials('ssh+h1', 'mine', FEATURES)).rejects.toThrow('something other than a token');
    });

    it('tells this computer\'s core the relay route ids each attach was sent, again for a new core, and names the host an endpoint lives on', async () => {
      const reported: Array<[unknown, readonly string[]]> = [];
      let connected = false;
      const { relays: user } = await relays({
        relayed: async (asker, ids) => { reported.push([asker, ids]); },
        endpointHost: (hostId) => (hostId === 'h1' ? { name: 'build box', connected } : undefined),
        local: { mcpServers: async () => [], modelsSource: async () => SOURCE } as unknown as LocalUserScope,
      });
      const h2 = { hostId: 'h2', attachId: 'b'.repeat(32) };
      const published: Array<[string, unknown]> = [];
      await user.attach((topic, value) => published.push([topic, value]), 'ssh+h2', false, FEATURES, h2).mirrors;
      await user.modelsChanged();
      expect(reported).toEqual([[h2, []], [h2, ['mine', 'on-h1']]]);
      expect(lastModels(published)?.definitions.find((relayed) => relayed.id === 'on-h1')?.endpointHost).toEqual({ id: 'h1', name: 'build box', connected: false });
      expect(lastModels(published)?.definitions.find((relayed) => relayed.id === 'mine')?.endpointHost).toBeUndefined();
      connected = true;
      user.endpointHostsChanged();
      expect(lastModels(published)?.definitions.find((relayed) => relayed.id === 'on-h1')?.endpointHost).toEqual({ id: 'h1', name: 'build box', connected: true });
      // the same ids are not reported twice, but a new core hears them again
      expect(reported).toHaveLength(2);
      user.resendRelayed();
      expect(reported.at(-1)).toEqual([h2, ['mine', 'on-h1']]);
    });

    it('changes no registration for a heartbeat blip of the endpoint\'s host shorter than the grace, once for a loss past it and once for the resume', async () => {
      const reported: Array<readonly string[]> = [];
      const endpoints: { relay?: EndpointRelay } = {};
      const { relays: user } = await relays({
        relayed: async (_asker, ids) => { reported.push(ids); },
        endpointHost: (hostId) => (hostId === 'h1' ? { name: 'build box', connected: endpoints.relay!.connected('h1') } : undefined),
        local: { mcpServers: async () => [], modelsSource: async () => SOURCE } as unknown as LocalUserScope,
      });
      const refused = async (): Promise<never> => { throw new Error('unused'); };
      const relay = new EndpointRelay({ serve: { open: refused, write: refused, head: refused, read: refused, close: refused }, serveDetach: async () => undefined, located: async () => [], hostsChanged: () => user.endpointHostsChanged(), log: () => undefined });
      endpoints.relay = relay;
      const h1: { reconnect: HostReconnect | undefined; usable: boolean } = { reconnect: undefined, usable: true };
      relay.attached({ asker: ASKER, executes: true, templateVars: true, builtinsNeedUpdate: [], ready: () => true, usable: () => h1.usable, reconnect: () => h1.reconnect, execute: { open: refused, write: refused, head: refused, read: refused, close: refused } });
      const away = (reconnect: HostReconnect | undefined): void => {
        h1.usable = false;
        h1.reconnect = reconnect;
      };
      const back = (): void => {
        h1.usable = true;
        h1.reconnect = undefined;
      };
      const published: Array<[string, unknown]> = [];
      await user.attach((topic, value) => published.push([topic, value]), 'ssh+h2', false, FEATURES, { hostId: 'h2', attachId: 'b'.repeat(32) }).mirrors;
      await user.modelsChanged();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const models = () => published.filter(([topic]) => topic === 'clientModels');
        const onH1 = () => lastModels(published)?.definitions.find((relayed) => relayed.id === 'on-h1')?.endpointHost?.connected;
        const before = { models: models().length, reported: reported.length };
        expect(onH1()).toBe(true);
        away({ phase: 'suspect', since: Date.now() });
        relay.reconnectChanged();
        await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1);
        back();
        relay.reconnectChanged();
        await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS * 2);
        expect({ models: models().length, reported: reported.length }).toEqual(before);
        away({ phase: 'suspect', since: Date.now() });
        relay.reconnectChanged();
        await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);
        expect(models()).toHaveLength(before.models + 1);
        expect(onH1()).toBe(false);
        back();
        relay.reconnectChanged();
        expect(models()).toHaveLength(before.models + 2);
        expect(onH1()).toBe(true);
        // a loss the reconnect loop keeps no phase for (no open views) reads away at once, once
        away(undefined);
        relay.reconnectChanged();
        relay.reconnectChanged();
        expect(models()).toHaveLength(before.models + 3);
        expect(onH1()).toBe(false);
        // the relay route ids never moved: only the host's connected state did
        expect(reported).toHaveLength(before.reported);
      } finally {
        relay.dispose();
        vi.useRealTimers();
      }
    });

    it('tells this computer\'s core a built-in provider\'s gateway route on its loopback, whose credential stays the device\'s own key', async () => {
      const reported: Array<[unknown, readonly string[]]> = [];
      const gateway: ClientModelsSourceDefinition = { id: 'openrouter', digest: 'c'.repeat(64), name: 'OpenRouter', api: 'openai-completions', builtinBaseUrl: 'http://127.0.0.1:4000/api/v1', headerNames: [], models: [], location: { kind: 'direct' }, loopback: true };
      const { relays: user } = await relays({
        clientAuth: async () => ({ providers: { openrouter: { type: 'api_key', hasKey: true, flatFee: false } } }),
        resolveCredential: async () => ({ type: 'api_key', key: 'sk-or' }),
        relayToken: async () => { throw new Error('a built-in route takes no token'); },
        relayed: async (asker, ids) => { reported.push([asker, ids]); },
        local: { mcpServers: async () => [], modelsSource: async () => ({ ...SOURCE, definitions: [...SOURCE.definitions, gateway] }) } as unknown as LocalUserScope,
      });
      await user.attach(() => undefined, 'ssh+h1', false, FEATURES, ASKER).mirrors;
      await user.modelsChanged();
      expect(reported.at(-1)).toEqual([ASKER, ['mine', 'openrouter']]);
      await expect(user.credentials('ssh+h1', 'openrouter', FEATURES, ASKER.attachId)).resolves.toEqual({ type: 'api_key', key: 'sk-or' });
    });

    it('answers no credential while it does not know which ids are its own definitions, and reads them again first', async () => {
      const resolved: string[] = [];
      let fail = true;
      const { relays: user } = await relays({
        clientAuth: async () => ({ providers: { cloud: { type: 'api_key', hasKey: true, flatFee: false }, openai: { type: 'api_key', hasKey: true, flatFee: false } } }),
        resolveCredential: async (provider) => { resolved.push(provider); return { type: 'api_key', key: 'sk' }; },
        local: { mcpServers: async () => [], modelsSource: async () => { if (fail) throw new Error('core down'); return SOURCE; } } as unknown as LocalUserScope,
      });
      await expect(user.modelsChanged()).rejects.toThrow('core down');
      await user.attach(() => undefined, 'ssh+h1', false, FEATURES, ASKER).mirrors;
      // a user id and a built-in alike: the ask reads the definitions again and fails with that read
      await expect(user.credentials('ssh+h1', 'cloud', FEATURES)).rejects.toThrow('core down');
      await expect(user.credentials('ssh+h1', 'openai', FEATURES)).rejects.toThrow('core down');
      expect(resolved).toEqual([]);
      fail = false;
      await expect(user.credentials('ssh+h1', 'cloud', FEATURES)).resolves.toEqual({ type: 'api_key', key: 'sk' });
      expect(resolved).toEqual(['cloud']);
    });
  });
});
