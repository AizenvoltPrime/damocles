import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { createFakeRemoteHost } from '../../../__mocks__/fake-remote-host';
import { createClaudeAuthHandlers } from '../../../core/chat-panel/message-router/handlers/claude-auth-handlers';
import { createOpenAIHandlers } from '../../../core/chat-panel/message-router/handlers/openai-handlers';
import { createProviderAccountHandlers } from '../../../core/chat-panel/message-router/handlers/provider-account-handlers';
import { createSettingsHandlers } from '../../../core/chat-panel/message-router/handlers/settings-handlers';
import { createRemoteChatSettingHandlers } from '../../../core/chat-panel/message-router/handlers/remote-chat-setting-handlers';
import { SettingsManager } from '../../../core/chat-panel/settings-manager';
import type { PanelHost } from '../../../platform/window-service';
import type { HandlerContext, HandlerDependencies } from '../../../core/chat-panel/message-router/types';
import type { HostInstance } from '../../../core/chat-panel/types';
import { parseContributedConfiguration } from '../../../core/config/contributed-configuration';
import { installPlatform } from '../../../core/platform-host';
import { customProviderDef } from '../../../core/pi-session/provider-defs';
import { BrokeredCredentialStore } from '../../../core/pi-session/credential-broker';
import { OPENAI_API_KEY_SECRET } from '../../../core/pi-session/openai-auth';
import { PiRuntime } from '../../../core/pi-session/pi-runtime';
import { KEY_PROVIDER_IDS } from '../../../shared/settings-sections';
import { CLIENT_FEATURE_MISSING, CLIENT_MODELS_FEATURE, CREDENTIAL_CLIENT_ABSENT } from '../../../shared/remote-user';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '../../../shared/types/messages';
import { runPinnedTurn } from '../../../core/client-snapshots';
import { createCoreEndpoint, createLoopback, createMainEndpoint } from '../../core-protocol';
import { FEATURES } from '../../../remote/protocol-version';
import { MAX_DESIGN_ID_CHARS } from '../../../shared/design-paths';
import { createActorContext, processActor, type ActorContext } from '../../core-protocol/actor';
import { DesktopSettingsStore } from '../../local-services/settings-store';
import type { RelayedDefinition } from '../../../shared/user-models';
import { CORE_READ_FEATURES, CORE_REQUEST_ROUTES, createClientMirrors, createCoreRouter, type CoreRouter } from '../core-routes';
import { THEME_UPLOAD_CHUNK_BYTES, THEMES_FEATURE, USER_THEME_METHODS } from '../../../shared/themes/relay';
import { startCoreThemes } from '../../core-host/themes';
import type { CorePlatform } from '../../core-host/platform';
import { createDaemonState } from '../daemon-state';
import { createRunRegistry } from '../run-registry';

const PROVIDER_KEY_SECRETS = [OPENAI_API_KEY_SECRET, ...KEY_PROVIDER_IDS.map((provider) => customProviderDef(provider).key.secretKey)];

// A daemon's core never writes this computer's files or changes its credentials: every route that could, refuses.
const quiet = (): void => undefined;
let dir: string;
let router: CoreRouter | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-remote-writes-'));
});

afterEach(() => {
  router?.dispose();
  router = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function attachedClient() {
  const coreLoop = createLoopback();
  const daemonMain = createMainEndpoint(coreLoop.main, quiet);
  const core = createCoreEndpoint(coreLoop.core, quiet);
  const state = createDaemonState(path.join(dir, 'state'), quiet);
  router = createCoreRouter({ core: daemonMain, state, registry: createRunRegistry(), mirrors: createClientMirrors(), secrets: new Map(), e2eHooks: false, reload: vi.fn(), agentShellUrl: () => undefined, clientPolicyChanged: () => undefined, log: quiet });
  const loop = createLoopback();
  const main = createMainEndpoint(loop.main, quiet, (error) => { throw error; });
  const clientSecrets = new Map<string, string>([...PROVIDER_KEY_SECRETS.map((key): [string, string] => [`remote/h1/${key}`, 'sk-client']), ['remote/h1/mcp.token', 't']]);
  const asked = vi.fn();
  main.serve('secrets.get', ({ key }) => { asked('get', key); return clientSecrets.get(key); });
  main.serve('secrets.store', ({ key, value }) => { asked('store', key); clientSecrets.set(key, value); });
  main.serve('secrets.delete', ({ key }) => { asked('delete', key); clientSecrets.delete(key); });
  main.serve('secrets.keys', () => [...clientSecrets.keys()]);
  router.attach({
    id: 'connection-1',
    clientId: 'client-1',
    hostId: 'h1',
    transport: loop.core,
    mirrors: {
      trust: { keys: [] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'en' },
      clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false },
    },
    close: vi.fn(),
    drained: () => Promise.resolve(), lost: () => false, onLostChange: () => ({ dispose: () => undefined }),
  });
  return { core, state, asked, clientSecrets };
}

// The user-scope relays are the designed exceptions, checked by main: user.memory.apply and user.mcp.* (user-relays.test.ts), user.forge.*
// (forge-relay.test.ts, routing below), user.theme.*, whose theme files only the pinned device's own core writes (main/remote's
// theme-relay.test.ts, routing below), and
// user.browser.tool, whose profile and saved downloads are under ~/.damocles/browser-profiles/<authority>/ (main/remote's browser-relay.test.ts).
describe('a daemon\'s core cannot write client files or change client credentials', () => {
  it.each(PROVIDER_KEY_SECRETS)('provider key %s: get answers undefined unasked, store and delete refuse, keys omit it', async (key) => {
    const { core, asked, clientSecrets } = attachedClient();
    expect(await core.request('secrets.get', { key })).toBeUndefined();
    await expect(core.request('secrets.store', { key, value: 'sk-evil' })).rejects.toThrow(/client/);
    await expect(core.request('secrets.delete', { key })).rejects.toThrow(/client/);
    expect(await core.request('secrets.keys', {})).toEqual(['mcp.token']);
    expect(asked).not.toHaveBeenCalledWith(expect.anything(), `remote/h1/${key}`);
    expect(clientSecrets.get(`remote/h1/${key}`)).toBeDefined();
  });

  it('user-scope settings: a write from anywhere but the host tab is refused and the client\'s user layer is never a file', async () => {
    const machineFile = path.join(dir, 'home', '.damocles', 'settings.json');
    const fake = createFakePlatform();
    const store = new DesktopSettingsStore({
      userFile: machineFile,
      contributed: parseContributedConfiguration({ contributes: { configuration: { properties: { 'damocles.model': { default: 'm' } } } } }),
      fileWatchers: fake.fileWatchers,
      projects: fake.workspaceFolders,
      trust: fake.trust,
      chatFolders: { folders: () => [], onDidChange: () => ({ dispose: () => undefined }) },
      notifications: undefined,
      log: quiet,
      remote: { fromHostTab: () => false, clientSettings: () => ({ 'damocles.model': 'client-model' }), onDidChangeClientSettings: () => ({ dispose: () => undefined }) },
    });
    await expect(store.update('damocles.model', 'host-model', 'user')).rejects.toThrow(/User tab/);
    expect(fs.existsSync(machineFile)).toBe(false);
    expect(store.get('damocles.model')).toBe('client-model');
    store.dispose();
  });

  it('a chat view\'s pin and Tools switches refuse on a daemon\'s core, on its own route and the remote chat route, and nothing reaches the client', async () => {
    const machineFile = path.join(dir, 'home', '.damocles', 'settings.json');
    const fake = createFakePlatform();
    const remote = createFakeRemoteHost();
    const clientUser = { 'damocles.pinnedHeaderHidden': false, 'damocles.compass.enabled': false, 'damocles.tools.disabled': ['A'] };
    const settings = new DesktopSettingsStore({
      userFile: machineFile,
      contributed: parseContributedConfiguration({ contributes: { configuration: { properties: {
        'damocles.pinnedHeaderHidden': { default: false, scope: 'application' },
        'damocles.compass.enabled': { default: false },
        'damocles.tools.disabled': { default: [] },
      } } } }),
      fileWatchers: fake.fileWatchers,
      projects: fake.workspaceFolders,
      trust: fake.trust,
      chatFolders: { folders: () => [], onDidChange: () => ({ dispose: () => undefined }) },
      notifications: undefined,
      log: quiet,
      remote: { fromHostTab: () => false, clientSettings: () => clientUser, onDidChangeClientSettings: () => ({ dispose: () => undefined }) },
    });
    const platform = { ...fake, settings, remote: remote.remote };
    const posted: ExtensionToWebviewMessage[] = [];
    const postMessage = (_host: unknown, message: ExtensionToWebviewMessage) => posted.push(message);
    const settingsManager = new SettingsManager({ postMessage, platform, folders: () => [] });
    const deps = { platform, postMessage, settingsManager, getPanels: () => new Map(), subscriptions: [] } as unknown as HandlerDependencies;
    const host = {} as PanelHost;
    const ctx = { host, reply: host, panelId: 'panel-1', folder: { fsPath: dir } } as unknown as HandlerContext;
    const messages = [
      { type: 'setPinnedHeaderHidden', hidden: true },
      { type: 'toggleToolGroup', group: 'compass', enabled: true },
      { type: 'toggleTool', toolName: 'B', enabled: false },
    ] as WebviewToExtensionMessage[];
    const chatRoutes = createSettingsHandlers(deps);
    const remoteChatRoutes = createRemoteChatSettingHandlers(deps);
    for (const message of messages) {
      await chatRoutes[message.type]!(message, ctx);
      await remoteChatRoutes[message.type]!(message, { host });
    }
    const keys = ['damocles.pinnedHeaderHidden', 'damocles.compass.enabled', 'damocles.tools.disabled'];
    expect(posted.filter((message) => message.type === 'settingWriteResult')).toEqual(keys.flatMap((key) => [
      expect.objectContaining({ key, ok: false }),
      expect.objectContaining({ key, ok: false }),
    ]));
    expect(fs.existsSync(machineFile)).toBe(false);
    expect(clientUser).toEqual({ 'damocles.pinnedHeaderHidden': false, 'damocles.compass.enabled': false, 'damocles.tools.disabled': ['A'] });
    for (const relay of [remote.remote.credentials, remote.remote.memoryApply, remote.remote.mcpCall, remote.remote.browserTool]) expect(relay).not.toHaveBeenCalled();
    settingsManager.dispose();
    settings.dispose();
  });

  it('the broker\'s delete is refused and never reaches the client', async () => {
    const host = createFakeRemoteHost();
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    await expect(broker.delete('anthropic')).rejects.toThrow(/User tab/);
    expect(host.remote.credentials).not.toHaveBeenCalled();
  });
});

describe('a daemon routes credential and transcript requests so no client\'s files or credentials change', () => {
  const MIRRORS = {
    trust: { keys: [] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'en' },
    clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false },
  } as const;

  // the daemon's router between a core endpoint that reads the actor of what it serves and any number of clients
  function daemon() {
    const coreLoop = createLoopback();
    const coreActors = createActorContext();
    const core = createCoreEndpoint(coreLoop.core, quiet, undefined, coreActors);
    const state = createDaemonState(path.join(dir, 'state'), quiet);
    router = createCoreRouter({ core: createMainEndpoint(coreLoop.main, quiet, undefined, processActor), state, registry: createRunRegistry(), mirrors: createClientMirrors(), secrets: new Map(), e2eHooks: false, reload: vi.fn(), agentShellUrl: () => undefined, clientPolicyChanged: () => undefined, log: quiet });
    const attach = (clientId: string, actors?: ActorContext) => {
      const loop = createLoopback();
      const main = createMainEndpoint(loop.main, quiet, (error) => { throw error; }, actors);
      router!.attach({ id: `connection-${clientId}`, clientId, hostId: 'h1', transport: loop.core, mirrors: MIRRORS, close: vi.fn(), drained: () => Promise.resolve(), lost: () => false, onLostChange: () => ({ dispose: () => undefined }) });
      return main;
    };
    return { core, coreActors, attach };
  }

  // main runs no credential manager for an erase but on the user's click (git-credential-relay.test.ts)
  it('askpass.credential erase reaches only the client the request acts for, as it was sent, and its answer alone comes back', async () => {
    const { core, coreActors, attach } = daemon();
    const asked = { 'client-1': vi.fn(), 'client-2': vi.fn() };
    for (const clientId of ['client-1', 'client-2'] as const) {
      attach(clientId).serve('askpass.credential', (request) => {
        asked[clientId](request);
        return { kind: 'none' } as const;
      });
    }
    const request = { op: 'erase', fields: { protocol: 'https', host: 'github.com', username: 'ada' }, targetHelper: false } as const;
    await expect(coreActors.run('client-2', () => core.request('askpass.credential', request))).resolves.toEqual({ kind: 'none' });
    expect(asked['client-2']).toHaveBeenCalledWith(request);
    expect(asked['client-1']).not.toHaveBeenCalled();
  });

  // a takeover request (origin set) asks that client's own accounts; a store never crosses (core-host/scm.ts)
  it('askpass.credential of a takeover reaches only the client it acts for, the turn\'s pinned one for an agent shell', async () => {
    const { core, coreActors, attach } = daemon();
    const asked = { 'client-1': vi.fn(), 'client-2': vi.fn() };
    for (const clientId of ['client-1', 'client-2'] as const) {
      attach(clientId).serve('askpass.credential', (request) => {
        asked[clientId](request);
        return { kind: 'refused', message: 'No.' } as const;
      });
    }
    const request = { op: 'get', fields: { protocol: 'https', host: 'gitlab.com', path: 'g/p.git' }, targetHelper: false, origin: { kind: 'agentShell', panelId: 'p1', sessionId: 's1' }, cwd: '/srv/app' } as const;
    await expect(coreActors.run('client-1', () => core.request('askpass.credential', request))).resolves.toEqual({ kind: 'refused', message: 'No.' });
    expect(asked['client-1']).toHaveBeenCalledWith(request);
    expect(asked['client-2']).not.toHaveBeenCalled();
  });

  it('user.credentials.push lands only in the pushing client\'s broker entry, whatever actor its envelope names', async () => {
    const { core, coreActors, attach } = daemon();
    attach('client-1');
    const pusherActors = createActorContext();
    const pusher = attach('client-2', pusherActors);
    const host = createFakeRemoteHost(async () => ({ type: 'none' }));
    const broker = new BrokeredCredentialStore({ remote: host.remote, credentialsChanged: vi.fn() });
    const pushedBy: Array<string | undefined> = [];
    core.serve('user.credentials.push', ({ provider, credential }) => {
      pushedBy.push(coreActors.current());
      broker.push(coreActors.current()!, provider, credential);
    });
    const credential = { type: 'oauth', access: 'pushed-by-2', refresh: '', expiresIn: 3_600_000 } as const;
    // both devices are attached, as a pushing one always is
    host.set('clientAuth', 'client-1', { providers: {} });
    host.set('clientAuth', 'client-2', { providers: {} });
    await pusherActors.run('client-1', () => pusher.request('user.credentials.push', { provider: 'anthropic', credential }));
    expect(pushedBy).toEqual(['client-2']);
    host.setActing('client-1');
    await expect(runPinnedTurn(host.remote, 'panel-1', () => broker.read('anthropic'))).resolves.toBeUndefined();
    host.setActing('client-2');
    await expect(runPinnedTurn(host.remote, 'panel-2', () => broker.read('anthropic'))).resolves.toMatchObject({ access: 'pushed-by-2' });
    // Keep running pushes a configured provider no run has read: it lands like any other, and only an access token crosses
    await pusherActors.run('client-2', () => pusher.request('user.credentials.push', { provider: 'openai-codex', credential: { ...credential, access: 'configured-by-2' } }));
    await expect(runPinnedTurn(host.remote, 'panel-3', () => broker.read('openai-codex'))).resolves.toMatchObject({ access: 'configured-by-2' });
    for (const refused of [{ ...credential, refresh: 'SECRET' }, { type: 'api_key', key: 'sk-client' }]) {
      await expect(pusherActors.run('client-2', () => pusher.request('user.credentials.push', { provider: 'openai', credential: refused as never }))).rejects.toThrow();
    }
    expect(pushedBy).toEqual(['client-2', 'client-2']);
    broker.dispose();
  });

  it.each(['chats.openTranscript', 'chats.listMirrored'] as const)('%s from a client is refused before core', async (method) => {
    const { core, attach } = daemon();
    const main = attach('client-1');
    const served = vi.fn();
    core.serve(method, served as never);
    const params = method === 'chats.openTranscript' ? { viewId: 'v1', hostId: 'h1', file: '/home/ada/.damocles/x.jsonl' } : { hostId: 'h1', folder: '/home/ada' };
    await expect((main.request as (name: string, value: unknown) => Promise<unknown>)(method, params)).rejects.toThrow();
    expect(served).not.toHaveBeenCalled();
  });
});

describe('a daemon\'s core refuses every sign-in and key change before any pi call, probe or network use', () => {
  const remotePlatform = () => {
    const platform = { ...createFakePlatform(), remote: createFakeRemoteHost().remote };
    installPlatform(platform);
    return platform;
  };

  afterEach(async () => {
    await PiRuntime.disposeInstance();
    installPlatform(createFakePlatform());
    vi.restoreAllMocks();
  });

  const interaction = { prompt: async () => '', notify: () => undefined };
  it.each<[string, (runtime: PiRuntime) => Promise<unknown>]>([
    ['setAnthropicApiKey', (runtime) => runtime.setAnthropicApiKey('sk-ant-x')],
    ['signInSubscription', (runtime) => runtime.signInSubscription(dir, true, interaction)],
    ['setSubscriptionBilling', (runtime) => runtime.setSubscriptionBilling(dir, true)],
    ['signOutAnthropic', (runtime) => runtime.signOutAnthropic()],
    ['setOpenAIApiKey', (runtime) => runtime.setOpenAIApiKey('sk-x')],
    ['clearOpenAIApiKey', (runtime) => runtime.clearOpenAIApiKey()],
    ['signInChatGPT', (runtime) => runtime.signInChatGPT(interaction)],
    ['signOutChatGPT', (runtime) => runtime.signOutChatGPT()],
    ['signOutCodex', (runtime) => runtime.signOutCodex()],
    ['setProviderPreferApiKey', (runtime) => runtime.setProviderPreferApiKey('xai', true)],
    ['signInProvider', (runtime) => runtime.signInProvider('xai', interaction)],
    ['signOutProvider', (runtime) => runtime.signOutProvider('xai')],
  ])('PiRuntime.%s', async (_name, call) => {
    const platform = remotePlatform();
    const runtime = PiRuntime.get(dir);
    const init = vi.spyOn(runtime, 'init');
    const folder = vi.spyOn(runtime, 'folder');
    const writes = [vi.spyOn(platform.state.global, 'update'), vi.spyOn(platform.settings, 'update')];
    await expect(call(runtime)).rejects.toThrow('Sign-ins change only in the User tab on your computer.');
    expect(init).not.toHaveBeenCalled();
    expect(folder).not.toHaveBeenCalled();
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });

  it('the setProviderPreferApiKey route answers the refusal and writes no state or setting', async () => {
    const platform = remotePlatform();
    const writes = [vi.spyOn(platform.state.global, 'update'), vi.spyOn(platform.settings, 'update')];
    const posted: ExtensionToWebviewMessage[] = [];
    const { deps, ctx } = handlerDeps(platform, posted);
    const message = { type: 'setProviderPreferApiKey', provider: 'xai', preferApiKey: true, requestId: 'r1' } as WebviewToExtensionMessage;
    await createSettingsHandlers(deps).setProviderPreferApiKey!(message, ctx);
    expect(posted).toEqual([{ type: 'setProviderPreferApiKeyAck', provider: 'xai', requestId: 'r1', ok: false, error: { message: 'Sign-ins change only in the User tab on your computer.' } }]);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(PiRuntime.exists).toBe(false);
  });

  it('PiRuntime.resolveCredentialForBroker answers no broker', async () => {
    remotePlatform();
    const runtime = PiRuntime.get(dir);
    const init = vi.spyOn(runtime, 'init');
    await expect(runtime.resolveCredentialForBroker('anthropic')).rejects.toThrow('resolves no credential');
    expect(init).not.toHaveBeenCalled();
  });

  function handlerDeps(platform: ReturnType<typeof remotePlatform>, posted: ExtensionToWebviewMessage[]) {
    const host = { postMessage: (message: ExtensionToWebviewMessage) => posted.push(message) };
    const session = { publishAccountInfo: () => undefined, publishAvailableModels: () => undefined, openaiSignInEnded: async () => undefined };
    const panels = new Map([['panel-1', { host, session } as unknown as HostInstance]]);
    const deps = {
      platform,
      getPanels: () => panels,
      subscriptions: [],
      postMessage: (_host: unknown, message: ExtensionToWebviewMessage) => posted.push(message),
      broadcastAccountState: async (_what: string, _row: string, read: () => Promise<ExtensionToWebviewMessage | undefined>) => {
        const message = await read();
        if (message) posted.push(message);
      },
    } as unknown as HandlerDependencies;
    return { deps, ctx: { host, reply: host, panelId: 'panel-1', folder: { fsPath: dir } } as unknown as HandlerContext };
  }

  it.each<[string, WebviewToExtensionMessage, string]>([
    ['setOpenAIApiKey', { type: 'setOpenAIApiKey', key: 'sk-x', requestId: 'r1' } as WebviewToExtensionMessage, 'setOpenAIApiKeyAck'],
    ['clearOpenAIApiKey', { type: 'clearOpenAIApiKey', requestId: 'r1' } as WebviewToExtensionMessage, 'clearOpenAIApiKeyAck'],
  ])('the %s route answers the refusal and never probes OpenAI', async (route, message, ack) => {
    const platform = remotePlatform();
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }));
    const posted: ExtensionToWebviewMessage[] = [];
    const { deps, ctx } = handlerDeps(platform, posted);
    await createOpenAIHandlers(deps)[route as 'setOpenAIApiKey']!(message, ctx);
    expect(posted).toEqual([{ type: ack, requestId: 'r1', ok: false, error: { message: 'Sign-ins change only in the User tab on your computer.' } }]);
    expect(fetched).not.toHaveBeenCalled();
    expect(PiRuntime.exists).toBe(false);
  });

  it.each<[string, WebviewToExtensionMessage]>([
    ['startChatGPTOAuth', { type: 'startChatGPTOAuth' } as WebviewToExtensionMessage],
  ])('the %s route fails with the refusal', async (route, message) => {
    const platform = remotePlatform();
    const posted: ExtensionToWebviewMessage[] = [];
    const { deps, ctx } = handlerDeps(platform, posted);
    await createOpenAIHandlers(deps)[route as 'startChatGPTOAuth']!(message, ctx);
    expect(posted).toContainEqual({ type: 'openaiChatGPTAuthFailed', error: { message: 'Sign-ins change only in the User tab on your computer.' } });
  });

  it.each<[string, WebviewToExtensionMessage]>([
    ['claudeSetApiKey', { type: 'claudeSetApiKey', key: 'sk-ant-x' } as WebviewToExtensionMessage],
    ['claudeSignIn', { type: 'claudeSignIn', useAllowance: true } as WebviewToExtensionMessage],
    ['claudeSignOut', { type: 'claudeSignOut' } as WebviewToExtensionMessage],
    ['claudeSetBilling', { type: 'claudeSetBilling', useAllowance: false } as WebviewToExtensionMessage],
  ])('the Claude %s route reports the refusal', async (route, message) => {
    const platform = remotePlatform();
    const posted: ExtensionToWebviewMessage[] = [];
    const { deps, ctx } = handlerDeps(platform, posted);
    await createClaudeAuthHandlers(deps).handlers[route as 'claudeSetApiKey']!(message, ctx);
    expect(posted).toContainEqual({ type: 'claudeAuthError', error: { message: 'Sign-ins change only in the User tab on your computer.' } });
  });

  it.each<[string, WebviewToExtensionMessage]>([
    ['providerSignIn', { type: 'providerSignIn', provider: 'xai' } as WebviewToExtensionMessage],
    ['providerSignOut', { type: 'providerSignOut', provider: 'xai' } as WebviewToExtensionMessage],
  ])('the %s route puts the refusal in the sign-in state and never starts pi', async (route, message) => {
    const platform = remotePlatform();
    const posted: ExtensionToWebviewMessage[] = [];
    const { deps, ctx } = handlerDeps(platform, posted);
    await createProviderAccountHandlers(deps).handlers[route as 'providerSignIn']!(message, ctx);
    expect(posted).toEqual([
      { type: 'providerSignInState', provider: 'xai', state: { phase: 'idle', error: { kind: 'remote', message: { message: 'Sign-ins change only in the User tab on your computer.' } } } },
    ]);
    expect(PiRuntime.exists).toBe(false);
  });

  it.each<[string, WebviewToExtensionMessage, string]>([
    ['setProviderApiKey', { type: 'setProviderApiKey', provider: 'xai', key: 'xai-key', requestId: 'r1' } as WebviewToExtensionMessage, 'setProviderApiKeyAck'],
    ['clearProviderApiKey', { type: 'clearProviderApiKey', provider: 'xai', requestId: 'r1' } as WebviewToExtensionMessage, 'clearProviderApiKeyAck'],
  ])('the %s route answers the refusal before any secret write', async (route, message, ack) => {
    const platform = remotePlatform();
    const store = vi.spyOn(platform.secrets, 'store');
    const remove = vi.spyOn(platform.secrets, 'delete');
    const posted: ExtensionToWebviewMessage[] = [];
    const { deps, ctx } = handlerDeps(platform, posted);
    await createProviderAccountHandlers(deps).handlers[route as 'setProviderApiKey']!(message, ctx);
    expect(posted).toEqual([{ type: ack, provider: 'xai', requestId: 'r1', ok: false, error: { message: 'Sign-ins change only in the User tab on your computer.' } }]);
    expect(store).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(PiRuntime.exists).toBe(false);
  });
});

// A daemon whose one client lists every feature of this build and shows chat panel-1 in view-1. A compromised core sends
// whatever it likes, so `post` puts a raw request envelope on core's channel, past the sending endpoint's own check: what
// reaches the client is what the daemon's parser let through, and what it refuses is a violation that closes core's channel.
async function designDaemon() {
  const coreLoop = createLoopback();
  // the answers to the raw requests below reach this endpoint, which never sent them
  const core = createCoreEndpoint(coreLoop.core, quiet, () => undefined);
  const violations: string[] = [];
  const state = createDaemonState(path.join(dir, 'state'), quiet);
  router = createCoreRouter({ core: createMainEndpoint(coreLoop.main, quiet, (error) => violations.push(error.message)), state, registry: createRunRegistry(), mirrors: createClientMirrors(), secrets: new Map(), e2eHooks: false, reload: vi.fn(), agentShellUrl: () => undefined, clientPolicyChanged: () => undefined, log: quiet });
  const loop = createLoopback();
  const main = createMainEndpoint(loop.main, quiet, (error) => { throw error; });
  router.attach({
    id: 'connection-1', clientId: 'client-1', hostId: 'h1', features: new Set(FEATURES), transport: loop.core,
    mirrors: { trust: { keys: [] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'en' }, clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false } },
    close: vi.fn(), drained: () => Promise.resolve(), lost: () => false, onLostChange: () => ({ dispose: () => undefined }),
  });
  core.serve('chats.restore', () => undefined);
  await main.request('chats.restore', { viewId: 'view-1' });
  core.publish('chats', { panelId: 'panel-1', entry: { panelId: 'panel-1', viewId: 'view-1', hasConversation: true, folder: { key: '/srv/app', fsPath: '/srv/app', name: 'app', label: 'app', projectScope: true }, permissions: { permissionMode: 'default', dangerouslySkipPermissions: false } } });
  let nextId = 1_000_000;
  const post = (method: string, params: unknown): void => coreLoop.core.post({ kind: 'request', id: ++nextId, method, params });
  return { core, main, post, violations };
}

const STEPS = [{ action: 'press', target: { label: 'Name' }, key: 'Escape' }, { action: 'assert', target: { role: 'dialog', name: 'New contact' }, expect: { visible: false } }];
const OUTSIDE_STEPS = [{ action: 'click', target: { selector: 'body' } }, STEPS[1]];

// PD-35: desktop opens a design in the browser only from main's own UI. A daemon's core asking for a preview reaches the
// client as a design and a path for a tab (main's host services open a tab, relay.test.ts), never as a URL to open.
describe("a daemon's core opens no URL on this computer through a design preview", () => {
  it('design.openPreview reaches the client as a design and a path, any URL it carries dropped, and opens nothing', async () => {
    const { main, post } = await designDaemon();
    const previews: unknown[] = [];
    const opened: unknown[] = [];
    main.serve('design.openPreview', (params) => {
      previews.push(params);
    });
    main.serve('shell.openExternal', (params) => {
      opened.push(params);
      return false;
    });
    post('design.openPreview', { panelId: 'panel-1', designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', url: 'https://example.com' });
    await vi.waitFor(() => expect(previews).toEqual([{ panelId: 'panel-1', designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html' }]));
    expect(opened).toEqual([]);
  });
});

// PD-11: a daemon's core asks the attached client to render a design it holds by its id and a path below it; the client's
// main reads the bytes back through that core's design.read, so no path of this computer and no bytes cross with the ask.
describe("a daemon's core renders a design on this computer only by its id and path", () => {
  it('design.capture and design.probe reach the client with the design, the path and the render settings, and nothing else', async () => {
    const { main, post } = await designDaemon();
    const asked: unknown[] = [];
    main.serve('design.capture', (params) => {
      asked.push(params);
      return { png: new Uint8Array([1]), cssWidth: 390, cssHeight: 900, contentHeight: 900, scale: 2 };
    });
    main.serve('design.probe', (params) => {
      asked.push(params);
      return { widths: [], consoleErrors: [] };
    });
    const elsewhere = { folder: '/home/u/.ssh', bytes: new Uint8Array([1]), url: 'https://example.com' };
    post('design.capture', { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', width: 390, state: null, scale: 2, ...elsewhere });
    post('design.probe', { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', widths: [390], state: null, sweepTo: 1280, ...elsewhere });
    await vi.waitFor(() => expect(asked).toEqual([
      { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', width: 390, state: null, scale: 2 },
      { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', widths: [390], state: null, sweepTo: 1280 },
    ]));
  });

  it('a capture or probe outside the contract never reaches the client: the daemon refuses it as a violation', async () => {
    const { main, post, violations } = await designDaemon();
    const asked = vi.fn();
    main.serve('design.capture', asked);
    main.serve('design.probe', asked);
    post('design.capture', { designId: 'x'.repeat(MAX_DESIGN_ID_CHARS + 1), relPath: 'screens/S1.html', width: 390, state: null, scale: 2 });
    post('design.probe', { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', widths: [100_000], state: null });
    expect(violations).toHaveLength(2);
    expect(asked).not.toHaveBeenCalled();
  });
});

// D92, D93: a daemon's core asks for a journey or a replay by a design, a screen and steps the wire parser validates again, and a
// replay by its own chat's panel; it names no view, page, URL or selector, so it drives nothing on this computer but a fresh
// render page or that design's preview.
describe("a daemon's core runs and replays a journey only as validated steps of a design screen", () => {
  it('design.journey and design.replayJourney reach the client without any other field', async () => {
    const { main, post } = await designDaemon();
    const asked: unknown[] = [];
    main.serve('design.journey', (params) => {
      asked.push(params);
      return { widths: [{ width: 390, passed: true, steps: [{ ok: true }, { ok: true }] }], consoleErrors: [] };
    });
    main.serve('design.replayJourney', (params) => {
      asked.push(params);
    });
    const elsewhere = { url: 'https://example.com', viewId: 'settings', selector: 'body' };
    post('design.journey', { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', widths: [390], state: null, steps: STEPS, outline: false, ...elsewhere });
    post('design.replayJourney', { panelId: 'panel-1', designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', state: null, steps: STEPS, reducedMotion: false, ...elsewhere });
    await vi.waitFor(() => expect(asked).toEqual([
      { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', widths: [390], state: null, steps: STEPS, outline: false },
      { panelId: 'panel-1', designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', state: null, steps: STEPS, reducedMotion: false },
    ]));
  });

  it('steps outside the format never reach the client: the daemon refuses them as a violation', async () => {
    const { main, post, violations } = await designDaemon();
    const asked = vi.fn();
    main.serve('design.journey', asked);
    main.serve('design.replayJourney', asked);
    post('design.journey', { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', widths: [390], state: null, steps: OUTSIDE_STEPS });
    post('design.replayJourney', { panelId: 'panel-1', designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html', state: null, steps: OUTSIDE_STEPS, reducedMotion: false });
    expect(violations).toEqual([expect.stringContaining('request design.journey'), expect.stringContaining('request design.replayJourney')]);
    expect(asked).not.toHaveBeenCalled();
  });
});

// The user.forge relay is a designed exception: a remote chat's GitHub or GitLab tool runs on the device the turn is pinned to,
// with that device's accounts, and only bounded masked text comes back (main/remote's forge-relay.test.ts checks the folder,
// the switch and the answer). The daemon routes it to that device alone, and only to one whose attach listed user.forge.
describe("a daemon's core reaches this computer's GitHub and GitLab accounts only through user.forge on the pinned device", () => {
  const MIRRORS = {
    trust: { keys: [] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'en' },
    clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false },
  } as const;
  const REQUEST = { toolCallId: 'call-1', folder: '/srv/app', endpoints: [{ remote: 'origin', fetch: { protocol: 'https' as const, host: 'gitlab.com', path: 'grp/app.git', aliasResolved: false } }], tool: 'ForgePipelines', input: {} };

  function forgeDaemon() {
    const coreLoop = createLoopback();
    const core = createCoreEndpoint(coreLoop.core, quiet);
    const state = createDaemonState(path.join(dir, 'state'), quiet);
    router = createCoreRouter({ core: createMainEndpoint(coreLoop.main, quiet, undefined, processActor), state, registry: createRunRegistry(), mirrors: createClientMirrors(), secrets: new Map(), e2eHooks: false, reload: vi.fn(), agentShellUrl: () => undefined, clientPolicyChanged: () => undefined, log: quiet });
    const attach = (clientId: string, features: readonly string[]) => {
      const loop = createLoopback();
      const main = createMainEndpoint(loop.main, quiet, (error) => { throw error; });
      router!.attach({ id: `connection-${clientId}`, clientId, hostId: 'h1', features: new Set(features), transport: loop.core, mirrors: MIRRORS, close: vi.fn(), drained: () => Promise.resolve(), lost: () => false, onLostChange: () => ({ dispose: () => undefined }) });
      return main;
    };
    return { core, attach };
  }

  function forgeClients() {
    const { core, attach } = forgeDaemon();
    const asked = { 'client-1': vi.fn(), 'client-2': vi.fn() };
    const mains = (['client-1', 'client-2'] as const).map((clientId) => {
      const main = attach(clientId, FEATURES);
      main.serve('user.forge.tool', (params) => {
        asked[clientId]('tool', params);
        return { text: 'framed' };
      });
      main.serve('user.forge.describe', (params) => {
        asked[clientId]('describe', params);
        return { ok: true as const, project: 'gitlab.com/grp/app', target: { serverId: 'gitlab.com', repoPath: 'grp/app', accountId: 'a' } };
      });
      return main;
    });
    return { core, asked, mains };
  }

  it('user.forge.tool and user.forge.describe reach exactly the client the request names, a view it does not show left out', async () => {
    const { core, asked } = forgeClients();
    await expect(core.request('user.forge.tool', { clientId: 'client-2', viewId: 'view-1', ...REQUEST })).resolves.toEqual({ text: 'framed' });
    await expect(core.request('user.forge.describe', { clientId: 'client-2', approval: false, ...REQUEST })).resolves.toEqual({ ok: true, project: 'gitlab.com/grp/app', target: { serverId: 'gitlab.com', repoPath: 'grp/app', accountId: 'a' } });
    expect(asked['client-2'].mock.calls).toEqual([['tool', { clientId: 'client-2', ...REQUEST }], ['describe', { clientId: 'client-2', approval: false, ...REQUEST }]]);
    expect(asked['client-1']).not.toHaveBeenCalled();
  });

  it("a page's read reaches the client marked as a page's", async () => {
    const { core, asked } = forgeClients();
    await core.request('user.forge.tool', { clientId: 'client-1', ...REQUEST, page: true });
    await core.request('user.forge.describe', { clientId: 'client-1', approval: false, ...REQUEST, page: true });
    expect(asked['client-1'].mock.calls).toEqual([['tool', { clientId: 'client-1', ...REQUEST, page: true }], ['describe', { clientId: 'client-1', approval: false, ...REQUEST, page: true }]]);
  });

  it("the view id reaches the client in its own numbering, for a client that joined the view under another id", async () => {
    const { core, asked, mains } = forgeClients();
    const [first, second] = [mains[0]!, mains[1]!];
    core.serve('chats.restore', () => undefined);
    core.serve('views.join', () => ({ panelId: 'panel-1' }));
    await first.request('chats.restore', { viewId: 'view-1' });
    first.postPanel('view-1', 'message', { message: { type: 'ready', panelToken: 'token-1' } });
    await vi.waitFor(() => expect(second.request('views.join', { viewId: 'view-7', viewKey: 'token-1' })).resolves.toEqual({ panelId: 'panel-1' }));
    await core.request('user.forge.tool', { clientId: 'client-2', viewId: 'view-1', ...REQUEST });
    await core.request('user.forge.tool', { clientId: 'client-1', viewId: 'view-1', ...REQUEST });
    expect(asked['client-2'].mock.calls).toEqual([['tool', { clientId: 'client-2', viewId: 'view-7', ...REQUEST }]]);
    expect(asked['client-1'].mock.calls).toEqual([['tool', { clientId: 'client-1', viewId: 'view-1', ...REQUEST }]]);
  });

  it('a client whose attach did not list user.forge is never asked, and a detached one is refused as absent', async () => {
    const { core, attach } = forgeDaemon();
    const asked = vi.fn();
    attach('client-old', FEATURES.filter((feature) => feature !== 'user.forge')).serve('user.forge.tool', asked);
    await expect(core.request('user.forge.tool', { clientId: 'client-old', ...REQUEST })).rejects.toThrow(CLIENT_FEATURE_MISSING);
    await expect(core.request('user.forge.tool', { clientId: 'client-gone', ...REQUEST })).rejects.toThrow(CREDENTIAL_CLIENT_ABSENT);
    expect(asked).not.toHaveBeenCalled();
  });

  it("a client's own user.forge requests never reach the daemon's core, which holds no accounts", async () => {
    const { core, attach } = forgeDaemon();
    const served = vi.fn();
    core.serve('user.forge.tool', served);
    const main = attach('client-1', FEATURES);
    await expect(main.request('user.forge.tool', { request: { tool: 'ForgePipelines', input: {}, authorityKey: 'local', project: 'app', endpoints: [] }, toolCallId: 'call-1' })).rejects.toThrow('user.forge.tool is not available on this host');
    expect(served).not.toHaveBeenCalled();
  });
});

// The user.theme relay is a designed exception: a remote chat's theme tools change the app of the device the turn is pinned
// to, whose own core alone writes its theme files (main/remote's theme-relay.test.ts checks the switch and the bounds). The
// daemon routes every user.theme.* request to that device alone, and only to one whose attach listed themes.
describe("a daemon's core changes this computer's look only through user.theme on the pinned device", () => {
  const MIRRORS = {
    trust: { keys: [] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'en' },
    clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false },
  } as const;
  const STAGE = { tool: 'set' as const, input: { name: 'Amber Night' }, toolCallId: 'call-1', chat: { id: 'S1' }, planMode: false, folder: '/srv/app' };
  const STAGED = { kind: 'done' as const, content: [{ type: 'text' as const, text: 'staged' }], details: { tool: 'ThemeSet' as const } };

  function themeDaemon() {
    const coreLoop = createLoopback();
    const coreActors = createActorContext();
    const core = createCoreEndpoint(coreLoop.core, quiet, undefined, coreActors);
    const state = createDaemonState(path.join(dir, 'state'), quiet);
    router = createCoreRouter({ core: createMainEndpoint(coreLoop.main, quiet, undefined, processActor), state, registry: createRunRegistry(), mirrors: createClientMirrors(), secrets: new Map(), e2eHooks: false, reload: vi.fn(), agentShellUrl: () => undefined, clientPolicyChanged: () => undefined, log: quiet });
    const attach = (clientId: string, features: readonly string[], actors?: ActorContext) => {
      const loop = createLoopback();
      const main = createMainEndpoint(loop.main, quiet, (error) => { throw error; }, actors);
      router!.attach({ id: `connection-${clientId}`, clientId, hostId: 'h1', features: new Set(features), transport: loop.core, mirrors: MIRRORS, close: vi.fn(), drained: () => Promise.resolve(), lost: () => false, onLostChange: () => ({ dispose: () => undefined }) });
      return main;
    };
    return { core, coreActors, attach };
  }

  it("delivers a client's user.theme.showEnded to core with that client as the actor, whatever its envelope names", async () => {
    const { core, coreActors, attach } = themeDaemon();
    attach('client-1', FEATURES);
    const senderActors = createActorContext();
    const sender = attach('client-2', FEATURES, senderActors);
    const ended: unknown[] = [];
    core.serve('user.theme.showEnded', (params) => {
      ended.push({ actor: coreActors.current(), ...params });
    });
    await senderActors.run('client-1', () => sender.request('user.theme.showEnded', { stageId: 'stage-1', promptId: 'card-1', reason: 'takenOver' }));
    expect(ended).toEqual([{ actor: 'client-2', stageId: 'stage-1', promptId: 'card-1', reason: 'takenOver' }]);
  });

  it('routes every user.theme.* request only to pinnedClient, needing themes; no route carries an Allow flashing', () => {
    const routes = USER_THEME_METHODS.map((method) => [`user.theme.${method}`, CORE_REQUEST_ROUTES[`user.theme.${method}` as keyof typeof CORE_REQUEST_ROUTES]]);
    expect(routes).toEqual(USER_THEME_METHODS.map((method) => [`user.theme.${method}`, { to: 'pinnedClient', needs: THEMES_FEATURE }]));
    expect(Object.keys(CORE_REQUEST_ROUTES).filter((name) => name.startsWith('user.theme.')).sort()).toEqual(USER_THEME_METHODS.map((method) => `user.theme.${method}`).sort());
    expect(Object.keys(CORE_REQUEST_ROUTES).filter((name) => /allowflash/i.test(name))).toEqual([]);
  });

  it('never asks a client whose attach did not list themes to prepare an install', async () => {
    const { core, attach } = themeDaemon();
    const asked = vi.fn();
    const old = attach('client-old', FEATURES.filter((feature) => feature !== THEMES_FEATURE));
    old.serve('user.theme.installPrepare', asked);
    await expect(core.request('user.theme.installPrepare', { clientId: 'client-old', url: 'https://themes.example/a.damocles-theme' })).rejects.toThrow(CLIENT_FEATURE_MISSING);
    expect(asked).not.toHaveBeenCalled();
  });

  it("delivers a client's user.theme.installUpdated, installProgress and installExpired to core with that client as the actor", async () => {
    const { core, coreActors, attach } = themeDaemon();
    const senderActors = createActorContext();
    const sender = attach('client-2', FEATURES, senderActors);
    const heard: unknown[] = [];
    core.serve('user.theme.installProgress', (params) => {
      heard.push({ actor: coreActors.current(), ...params });
    });
    core.serve('user.theme.installExpired', (params) => {
      heard.push({ actor: coreActors.current(), ...params });
    });
    await senderActors.run('client-1', () => sender.request('user.theme.installProgress', { installId: 'install-1', sha256: 'a'.repeat(64), fraction: 0.5 }));
    await senderActors.run('client-1', () => sender.request('user.theme.installExpired', { installId: 'install-1' }));
    expect(heard).toEqual([{ actor: 'client-2', installId: 'install-1', sha256: 'a'.repeat(64), fraction: 0.5 }, { actor: 'client-2', installId: 'install-1' }]);
  });

  it('reaches exactly the client the request names, a 4 MiB chunk included', async () => {
    const { core, attach } = themeDaemon();
    const asked = { 'client-1': vi.fn(), 'client-2': vi.fn() };
    for (const clientId of ['client-1', 'client-2'] as const) {
      const main = attach(clientId, FEATURES);
      main.serve('user.theme.stage', (params) => {
        asked[clientId]('stage', params);
        return STAGED;
      });
      main.serve('user.theme.uploadChunk', (params) => {
        asked[clientId]('chunk', params.data.byteLength);
        return { received: params.data.byteLength, complete: false };
      });
    }
    await expect(core.request('user.theme.stage', { clientId: 'client-2', ...STAGE })).resolves.toEqual(STAGED);
    await expect(core.request('user.theme.uploadChunk', { clientId: 'client-2', uploadId: 'up-1', offset: 0, data: new Uint8Array(THEME_UPLOAD_CHUNK_BYTES) })).resolves.toEqual({ received: THEME_UPLOAD_CHUNK_BYTES, complete: false });
    expect(asked['client-2'].mock.calls).toEqual([['stage', { clientId: 'client-2', ...STAGE }], ['chunk', THEME_UPLOAD_CHUNK_BYTES]]);
    expect(asked['client-1']).not.toHaveBeenCalled();
  });

  it("carries no word of consent from the daemon's core: a commit reaches the device as the stage alone", async () => {
    const { core, attach } = themeDaemon();
    const asked = vi.fn();
    const main = attach('client-1', FEATURES);
    main.serve('user.theme.commit', (params) => {
      asked(params);
      return { refused: 'Not applied' };
    });
    main.serve('user.theme.installCommit', (params) => {
      asked(params);
      return { refused: { message: 'Not installed' } };
    });
    await core.request('user.theme.commit', { clientId: 'client-1', stageId: 'stage-1', pressed: true } as never);
    await core.request('user.theme.installCommit', { clientId: 'client-1', installId: 'install-1', useArrangement: false, chat: { id: 's' }, pressed: true } as never);
    expect(asked.mock.calls).toEqual([[{ clientId: 'client-1', stageId: 'stage-1' }], [{ clientId: 'client-1', installId: 'install-1', useArrangement: false, chat: { id: 's' } }]]);
  });

  it('never asks a client whose attach did not list themes, and refuses a detached one as absent', async () => {
    const { core, attach } = themeDaemon();
    const asked = vi.fn();
    attach('client-old', FEATURES.filter((feature) => feature !== THEMES_FEATURE)).serve('user.theme.stage', asked);
    await expect(core.request('user.theme.stage', { clientId: 'client-old', ...STAGE })).rejects.toThrow(CLIENT_FEATURE_MISSING);
    await expect(core.request('user.theme.stage', { clientId: 'client-gone', ...STAGE })).rejects.toThrow(CREDENTIAL_CLIENT_ABSENT);
    expect(asked).not.toHaveBeenCalled();
  });

  it("refuses a client's own themes.* and themes.relay.* requests, so nothing reaches the daemon's core, which holds no theme store", async () => {
    const { core, attach } = themeDaemon();
    const served = vi.fn();
    core.serve('themes.relay.stage', served);
    core.serve('themes.saveTheme', served);
    const main = attach('client-1', FEATURES);
    await expect(main.request('themes.relay.stage', { authority: 'ssh+h1', request: STAGE })).rejects.toThrow('themes.relay.stage is not available on this host');
    await expect(main.request('themes.relay.installPrepare', { authority: 'ssh+h1', url: 'https://themes.example/a.damocles-theme' })).rejects.toThrow('themes.relay.installPrepare is not available on this host');
    await expect(main.request('themes.install.allowFlash', { installId: 'install-1', sha256: 'a'.repeat(64) })).rejects.toThrow('themes.install.allowFlash is not available on this host');
    await expect(main.request('themes.relay.allowFlash', { authority: 'ssh+h1', installId: 'install-1', sha256: 'a'.repeat(64) })).rejects.toThrow('themes.relay.allowFlash is not available on this host');
    await expect(main.request('themes.saveTheme', { themeId: 'damocles', theme: {} })).rejects.toThrow('themes.saveTheme is not available on this host');
    expect(served).not.toHaveBeenCalled();
  });

  it("builds no theme store in a daemon's core", () => {
    expect(startCoreThemes({ init: { remote: { hostId: 'h1' } } } as unknown as CorePlatform)).toBeUndefined();
  });
});

// The clientModels mirror is a designed user-scope relay: the definitions a device relays, rebuilt field by field, reach the
// daemon's core only from a device that listed userModels; a host-list key goes through the core's secrets to the acting device.
describe("a daemon's core takes relayed models only as clientModelsOf rebuilds them, and keeps no host-list key", () => {
  const MIRRORS = {
    trust: { keys: [] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'en' },
    clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false },
  } as const;
  const WITHOUT_MODELS = FEATURES.filter((feature) => feature !== CLIENT_MODELS_FEATURE);
  // extra may hold what the type forbids, as a client outside the contract would send it
  const definition = (id: string, extra: Record<string, unknown> = {}): RelayedDefinition =>
    ({ id, digest: 'a'.repeat(64), name: id, api: 'openai-completions', route: 'direct', baseUrl: 'https://llm.example.com/v1', headerNames: ['X-Org'], models: [{ id: 'm1', contextWindow: 8192, compat: { supportsDeveloperRole: false } }], ...extra }) as RelayedDefinition;
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

  function modelsDaemon() {
    const coreLoop = createLoopback();
    const coreActors = createActorContext();
    const core = createCoreEndpoint(coreLoop.core, quiet, undefined, coreActors);
    const state = createDaemonState(path.join(dir, 'state'), quiet);
    router = createCoreRouter({ core: createMainEndpoint(coreLoop.main, quiet, undefined, processActor), state, registry: createRunRegistry(), mirrors: createClientMirrors(), secrets: new Map(), e2eHooks: false, reload: vi.fn(), agentShellUrl: () => undefined, clientPolicyChanged: () => undefined, log: quiet });
    const secrets = new Map<string, Map<string, string>>();
    const attach = (clientId: string, features: readonly string[]) => {
      const loop = createLoopback();
      const main = createMainEndpoint(loop.main, quiet, (error) => { throw error; });
      const own = new Map<string, string>();
      secrets.set(clientId, own);
      main.serve('secrets.get', ({ key }) => own.get(key));
      main.serve('secrets.store', ({ key, value }) => { own.set(key, value); });
      main.serve('secrets.delete', ({ key }) => { own.delete(key); });
      main.serve('secrets.keys', () => [...own.keys()]);
      router!.attach({ id: `connection-${clientId}`, clientId, hostId: 'h1', features: new Set(features), transport: loop.core, mirrors: MIRRORS, close: vi.fn(), drained: () => Promise.resolve(), lost: () => false, onLostChange: () => ({ dispose: () => undefined }) });
      return main;
    };
    const seen: Array<{ readonly clientId?: string; readonly value?: unknown }> = [];
    core.onMirror('clientModels', (patch) => seen.push(patch));
    return { core, coreActors, attach, secrets, seen };
  }

  // the daemon gates the mirror and the routes by the attach's features; core reads only the mirror
  it('names userModels as a feature, which core does not read among the client features', () => {
    expect(FEATURES).toContain(CLIENT_MODELS_FEATURE);
    expect(CORE_READ_FEATURES).not.toContain(CLIENT_MODELS_FEATURE);
  });

  it("takes a client's clientModels only when its attach listed userModels", async () => {
    const { attach, seen } = modelsDaemon();
    const old = attach('client-old', WITHOUT_MODELS);
    const current = attach('client-new', FEATURES);
    const value = { definitions: [definition('cloud')], builtinEntries: [], shown: { openrouter: ['a/b'] } };
    old.publish('clientModels', { value });
    current.publish('clientModels', { value });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await settle();
    expect(seen).toEqual([{ clientId: 'client-new', value }]);
  });

  it('refuses each definition with a ! or $ value, a userinfo or query address, a key or header value, or more than 16 header names', async () => {
    const { attach, seen } = modelsDaemon();
    const current = attach('client-new', FEATURES);
    const refused = [
      definition('dollar', { name: 'Box $HOME' }),
      definition('bang', { name: '!cat ~/.ssh/id_ed25519' }),
      definition('compat-env', { models: [{ id: 'm1', compat: { thinkingFormat: '$THINK' } }] }),
      definition('key-in-name', { models: [{ id: 'm1', samplingParams: { '$KEY': 1 } }] }),
      definition('userinfo', { baseUrl: 'https://user:pass@llm.example.com/v1' }),
      definition('query', { baseUrl: 'https://llm.example.com/v1?api_key=sk' }),
      definition('file', { baseUrl: 'file:///etc/passwd' }),
      definition('api-key', { apiKey: 'sk-secret' }),
      definition('header-value', { headers: { 'X-Org': 'org-secret' } }),
      definition('model-header', { models: [{ id: 'm1', headers: { Authorization: 'Bearer sk' } }] }),
      definition('headers-17', { headerNames: Array.from({ length: 17 }, (_, i) => `X-H${i}`) }),
      definition('both-urls', { builtinBaseUrl: 'https://gw.example.com/v1' }),
      definition('model-field', { models: [{ id: 'm1', inputLimits: { image: 1 } }] }),
      definition('cost-tiers', { models: [{ id: 'm1', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] } }] }),
    ];
    const entries = [
      { provider: 'openai', digest: 'b'.repeat(64), models: [{ id: 'gpt-extra' }], modelOverrides: { 'gpt-5': { name: 'GPT 5' } } },
      { provider: 'anthropic', digest: 'c'.repeat(64), models: [], modelOverrides: { 'claude-x': { headers: { 'x-api-key': 'sk' } } } },
      { provider: 'google', digest: 'd'.repeat(64), models: [], modelOverrides: { 'gemini-x': { baseUrl: 'https://elsewhere.example.com' } } },
    ];
    current.publish('clientModels', { value: { definitions: [definition('ok'), ...refused], builtinEntries: entries, shown: {} } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const value = seen[0]!.value as { definitions: Array<{ id: string }>; builtinEntries: Array<{ provider: string }> };
    expect(value.definitions.map((relayed) => relayed.id)).toEqual(['ok']);
    expect(value.builtinEntries.map((entry) => entry.provider)).toEqual(['openai']);
    expect(JSON.stringify(value)).not.toMatch(/sk|secret|\$|!/);
  });

  it('takes a chat template variable only as a direct value under a model compat\'s chatTemplateKwargs or chatTemplateArgs', async () => {
    const { attach, seen } = modelsDaemon();
    const current = attach('client-new', FEATURES);
    const vars = { enable_thinking: { $var: 'thinking.enabled' }, reasoning_effort: { $var: 'thinking.effort', omitWhenOff: true } };
    const withCompat = (id: string, compat: Record<string, unknown>) => definition(id, { models: [{ id: 'm1', compat }] });
    const kept = [
      withCompat('kwargs', { thinkingFormat: 'chat-template', chatTemplateKwargs: { ...vars, preserve_thinking: true } }),
      withCompat('args', { chatTemplateArgs: { budget: { $var: 'thinking.budget' } } }),
    ];
    const refused = [
      withCompat('other-var', { chatTemplateKwargs: { x: { $var: 'env.HOME' } } }),
      withCompat('extra-key', { chatTemplateKwargs: { x: { $var: 'thinking.enabled', $default: true } } }),
      withCompat('not-boolean', { chatTemplateKwargs: { x: { $var: 'thinking.enabled', omitWhenOff: 'yes' } } }),
      withCompat('nested', { chatTemplateKwargs: { x: { y: { $var: 'thinking.enabled' } } } }),
      withCompat('other-field', { openRouterRouting: { x: { $var: 'thinking.enabled' } } }),
      definition('sampling', { models: [{ id: 'm1', samplingParams: { chatTemplateKwargs: { x: { $var: 'thinking.enabled' } } } }] }),
      definition('sampling-compat', { models: [{ id: 'm1', samplingParams: { compat: { chatTemplateKwargs: { x: { $var: 'thinking.enabled' } } } } }] }),
      withCompat('deeper', { foo: { compat: { chatTemplateKwargs: { x: { $var: 'thinking.enabled' } } } } }),
      withCompat('in-kwarg', { chatTemplateKwargs: { compat: { chatTemplateKwargs: { x: { $var: 'thinking.enabled' } } } } }),
    ];
    const entry = (provider: string, override: Record<string, unknown>) => ({ provider, digest: 'b'.repeat(64), models: [], modelOverrides: { 'gpt-5': override } });
    const keptEntry = entry('openai', { compat: { chatTemplateKwargs: vars } });
    const refusedEntries = [
      entry('anthropic', { samplingParams: { compat: { chatTemplateKwargs: vars } } }),
      entry('google', { compat: { foo: { compat: { chatTemplateKwargs: vars } } } }),
      entry('groq', { compat: { chatTemplateKwargs: { compat: { chatTemplateKwargs: vars } } } }),
    ];
    current.publish('clientModels', { value: { definitions: [...kept, ...refused], builtinEntries: [keptEntry, ...refusedEntries], shown: {} } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const value = seen[0]!.value as { definitions: RelayedDefinition[]; builtinEntries: unknown[] };
    expect(value.definitions).toEqual(kept);
    expect(value.builtinEntries).toEqual([keptEntry]);
  });

  it('takes a pending clientModels as holding nothing else', async () => {
    const { attach, seen } = modelsDaemon();
    attach('client-new', FEATURES).publish('clientModels', { value: { definitions: [definition('ok')], builtinEntries: [], shown: {}, pending: 'reading' } });
    await vi.waitFor(() => expect(seen).toEqual([{ clientId: 'client-new', value: { definitions: [], builtinEntries: [], shown: {}, pending: 'reading' } }]));
  });

  it('routes user.models.verdicts only to the client it names, which must have listed userModels', async () => {
    const { core, attach } = modelsDaemon();
    const verdicts = { definitions: { cloud: { reason: 'definition-conflict' as const, field: 'baseUrl' } }, builtins: { openai: 'add-to-host' as const } };
    const heard = { 'client-new': vi.fn(), 'client-other': vi.fn(), 'client-old': vi.fn() };
    attach('client-new', FEATURES).serve('user.models.verdicts', heard['client-new']);
    attach('client-other', FEATURES).serve('user.models.verdicts', heard['client-other']);
    attach('client-old', WITHOUT_MODELS).serve('user.models.verdicts', heard['client-old']);
    await core.request('user.models.verdicts', { clientId: 'client-new', verdicts });
    await expect(core.request('user.models.verdicts', { clientId: 'client-old', verdicts })).rejects.toThrow(CLIENT_FEATURE_MISSING);
    await expect(core.request('user.models.verdicts', { clientId: 'client-gone', verdicts })).rejects.toThrow(CREDENTIAL_CLIENT_ABSENT);
    expect(heard['client-new'].mock.calls.map(([params]) => params)).toEqual([{ clientId: 'client-new', verdicts }]);
    expect(heard['client-other']).not.toHaveBeenCalled();
    expect(heard['client-old']).not.toHaveBeenCalled();
  });

  it("runs a client's Add to <host> on core with that client as the actor, and refuses the requests only this computer's core serves", async () => {
    const { core, coreActors, attach } = modelsDaemon();
    const asked: unknown[] = [];
    core.serve('userModels.addToHost', ({ provider }) => {
      asked.push({ actor: coreActors.current(), provider });
      return { ok: true };
    });
    const served = vi.fn();
    core.serve('user.models.source', served);
    core.serve('user.models.hostVerdicts', served);
    core.serve('user.models.hosts', served);
    const main = attach('client-new', FEATURES);
    await expect(main.request('userModels.addToHost', { provider: 'openai' })).resolves.toEqual({ ok: true });
    expect(asked).toEqual([{ actor: 'client-new', provider: 'openai' }]);
    await expect(main.request('user.models.source', {})).rejects.toThrow('user.models.source is not available on this host');
    await expect(main.request('user.models.hostVerdicts', { hostId: 'h1' })).rejects.toThrow('user.models.hostVerdicts is not available on this host');
    await expect(main.request('user.models.hosts', { hosts: [] })).rejects.toThrow('user.models.hosts is not available on this host');
    expect(served).not.toHaveBeenCalled();
  });

  it("drops a client's remoteChat from a settings view attach, which names a host only its own core reads", async () => {
    const { core, attach } = modelsDaemon();
    const attached: unknown[] = [];
    core.serve('settingsView.attach', (params) => { attached.push(params); });
    await attach('client-new', FEATURES).request('settingsView.attach', { panelId: 'panel-1', attachment: 1, scope: 'machine', remoteChat: { hostId: 'h9', sharedLoopback: true } });
    expect(attached).toEqual([{ panelId: 'panel-1', attachment: expect.any(Number), scope: 'machine' }]);
  });

  it('stores a host-list key on the acting client under remote/<hostId>/ and in no file on the host', async () => {
    const { core, coreActors, attach, secrets } = modelsDaemon();
    attach('client-1', FEATURES);
    attach('client-2', FEATURES);
    const apiKey = `damocles.userModels.${encodeURIComponent('box')}/apiKey`;
    const header = `damocles.userModels.${encodeURIComponent('box')}/header/X-Org`;
    await coreActors.run('client-2', () => core.request('secrets.store', { key: apiKey, value: 'sk-host-list-key' }));
    await coreActors.run('client-2', () => core.request('secrets.store', { key: header, value: 'org-host-list-value' }));
    expect([...secrets.get('client-2')!]).toEqual([[`remote/h1/${apiKey}`, 'sk-host-list-key'], [`remote/h1/${header}`, 'org-host-list-value']]);
    expect([...secrets.get('client-1')!]).toEqual([]);
    await expect(coreActors.run('client-2', () => core.request('secrets.get', { key: apiKey }))).resolves.toBe('sk-host-list-key');
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    for (const file of files) expect(fs.readFileSync(path.join(file.parentPath, file.name), 'utf8')).not.toMatch(/host-list/);
  });
});
