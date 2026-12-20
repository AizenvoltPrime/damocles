import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

const H = vi.hoisted(() => {
  const fakePi = {
    createAgentSessionServices: vi.fn(),
    ModelRuntime: { create: vi.fn() },
    SettingsManager: { create: vi.fn(() => ({ getOrCreateDeviceId: () => '0b9c2f2e-6a0c-4c5e-9d41-3f1f0e6c2a11', drainErrors: () => [] })) },
    DefaultPackageManager: class {
      getInstalledPath(): string | undefined {
        return undefined;
      }
    },
  };
  return { fakePi, ctrl: { loadable: true } };
});

vi.mock('../pi-loader', () => ({
  initPiLoader: vi.fn(async () => (H.ctrl.loadable ? H.fakePi : null)),
  getPiCodingAgent: vi.fn(() => (H.ctrl.loadable ? H.fakePi : null)),
  loadPiAi: () => import('@earendil-works/pi-ai'),
  PI_MIN_NODE_MAJOR: 22,
  nodeSupportsPi: () => true,
}));

// Only the fs-touching seed is stubbed; `cacheWarmingSetting` stays real so the mode a test configures
// travels the production path.
vi.mock('../agent-dir-setup', () => ({ ensurePiAgentDir: () => undefined }));
vi.mock('../agent-dir', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-dir')>()),
  PI_AGENT_DIR: '/fake/agent',
}));

import type { AuthInteraction } from '@earendil-works/pi-ai';
import { installFakePlatform, type FakePlatform } from '../../../__mocks__/fake-platform';
import { installLogSink } from '../../logger';
import { PiRuntime } from '../pi-runtime';
import {
  OPENAI_API_KEY_SECRET,
  OPENAI_PREFER_API_KEY_SETTING,
  openaiRequestCredentialIsKey,
  openaiRuntimeKeyWanted,
  readOpenAIAuthFromDisk,
} from '../openai-auth';
import type { ClassifierBreakers } from '../classifier-breaker';
import { LocalizedError } from '../../../shared/localized-text';

const LUNA = { provider: 'openai', id: 'gpt-6-luna' };

type Cred = { type: string; key?: string; expires?: number };

const DEVICE_ID = '0b9c2f2e-6a0c-4c5e-9d41-3f1f0e6c2a11';

/**
 * A ModelRuntime mock backed by a real auth.json on disk, so `getOpenAIAuthStatus` observes every
 * login/logout. It models pi's runtime key overlay: `getAuth` returns it before the stored credential,
 * and `logout` drops it.
 */
function makeServices(agentDir: string) {
  const authFile = path.join(agentDir, 'auth.json');
  const readState = (): Record<string, Cred> => {
    try { return JSON.parse(fs.readFileSync(authFile, 'utf8')); } catch { return {}; }
  };
  const writeState = (state: Record<string, Cred>) => fs.writeFileSync(authFile, JSON.stringify(state));
  const runtimeKeys = new Map<string, string>();
  const modelRuntime = {
    registerNativeProvider: vi.fn(),
    runtimeKeys,
    stream: vi.fn(),
    streamSimple: vi.fn(),
    streamDeferred: vi.fn(),
    fetchDeferred: vi.fn(),
    cancelDeferred: vi.fn(),
    generateImages: vi.fn(),
    classify: vi.fn(),
    settleCredentialWrites: async () => undefined,
    login: vi.fn(async (provider: string, type: 'oauth' | 'api_key', interaction: AuthInteraction, _options?: { getDeviceId?: () => string }) => {
      const state = readState();
      // pi's api_key login asks the interaction for the key and replaces the provider's one auth.json slot.
      state[provider] = type === 'api_key'
        ? { type: 'api_key', key: await interaction.prompt({ type: 'text', message: 'API key' } as never) }
        : { type: 'oauth', expires: 123 };
      writeState(state);
      return { type };
    }),
    logout: vi.fn(async (provider: string) => {
      const state = readState();
      delete state[provider];
      writeState(state);
      runtimeKeys.delete(provider);
    }),
    setRuntimeApiKey: vi.fn(async (provider: string, key: string) => {
      runtimeKeys.set(provider, key);
    }),
    removeRuntimeApiKey: vi.fn(async (provider: string) => {
      runtimeKeys.delete(provider);
    }),
    getAuth: vi.fn(async (provider: string) => {
      const override = runtimeKeys.get(provider);
      if (override) return { auth: { apiKey: override }, source: 'runtime' };
      const cred = readState()[provider];
      if (cred?.type === 'oauth') return { auth: { apiKey: `token-${provider}` }, source: 'OAuth' };
      if (cred?.type === 'api_key') return { auth: { apiKey: cred.key }, source: 'stored credential' };
      return undefined;
    }),
    getModel: vi.fn(() => undefined),
    hasConfiguredAuth: vi.fn((provider: string) => provider in readState()),
    getAvailableSnapshot: vi.fn(() => []),
    registerProvider: vi.fn(),
    unregisterProvider: vi.fn(),
    refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
    completeSimple: vi.fn(),
  };
  return { modelRuntime, readState, writeState };
}

function callerInteraction(): AuthInteraction {
  return { prompt: vi.fn(async () => ''), notify: vi.fn() };
}

describe('PiRuntime OpenAI auth', () => {
  let agentDir: string;
  let mock: ReturnType<typeof makeServices>;
  let platform: FakePlatform;

  beforeEach(() => {
    H.ctrl.loadable = true;
    platform = installFakePlatform();
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-oai-rt-'));
    mock = makeServices(agentDir);
    H.fakePi.ModelRuntime.create = vi.fn().mockResolvedValue(mock.modelRuntime);
  });
  afterEach(async () => {
    await PiRuntime.disposeInstance();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it('init moves an auth.json key into the secret store before the auth.json watcher exists, then applies it', async () => {
    mock.writeState({ openai: { type: 'api_key', key: 'sk-plain' } });
    let watcherAtLogout: boolean | undefined;
    mock.modelRuntime.logout.mockImplementationOnce(async (provider: string) => {
      watcherAtLogout = platform.fileWatchers.watchers.some((w) => w.glob === 'auth.json');
      const state = mock.readState();
      delete state[provider];
      mock.writeState(state);
      mock.modelRuntime.runtimeKeys.delete(provider);
    });
    const rt = PiRuntime.get(agentDir);

    await rt.init();

    expect(watcherAtLogout).toBe(false);
    expect(platform.fileWatchers.watchers.some((w) => w.glob === 'auth.json')).toBe(true);
    expect(platform.secrets.entries.get(OPENAI_API_KEY_SECRET)).toBe('sk-plain');
    expect(mock.readState()).toEqual({});
    expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-plain');
    expect(rt.getOpenAIAuthStatus()).toEqual({ apiKey: true, chatgpt: false, codex: false });
  });

  it('tells auth-file listeners after an outside change to auth.json was republished', async () => {
    const rt = PiRuntime.get(agentDir);
    await rt.init();
    const heard = vi.fn();
    const stop = PiRuntime.onAuthFileChange(heard);
    mock.writeState({ anthropic: { type: 'api_key', key: 'sk-ant' } });
    platform.fileWatchers.watcher(agentDir, 'auth.json').fireChange(path.join(agentDir, 'auth.json'));
    await vi.waitFor(() => expect(heard).toHaveBeenCalledOnce());
    stop();
  });

  it('setOpenAIApiKey writes only the secret, never auth.json, and applies the runtime key', async () => {
    const rt = PiRuntime.get(agentDir);
    const status = await rt.setOpenAIApiKey('sk-test');
    expect(platform.secrets.entries.get(OPENAI_API_KEY_SECRET)).toBe('sk-test');
    expect(mock.modelRuntime.login).not.toHaveBeenCalled();
    expect(mock.readState()).toEqual({});
    expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test');
    expect(status).toEqual({ apiKey: true, chatgpt: false, codex: false });
  });

  it('clearOpenAIApiKey deletes the secret and the runtime key and never logs out', async () => {
    const rt = PiRuntime.get(agentDir);
    await rt.setOpenAIApiKey('sk-test');
    const status = await rt.clearOpenAIApiKey();
    expect(platform.secrets.entries.has(OPENAI_API_KEY_SECRET)).toBe(false);
    expect(mock.modelRuntime.runtimeKeys.has('openai')).toBe(false);
    expect(mock.modelRuntime.logout).not.toHaveBeenCalled();
    expect(status).toEqual({ apiKey: false, chatgpt: false, codex: false });
  });

  it('signInChatGPT logs in to openai with the user settings device id, removes the Codex grant and re-applies the rule', async () => {
    mock.writeState({ 'openai-codex': { type: 'oauth', expires: 9 } });
    const rt = PiRuntime.get(agentDir);
    const folder = vi.spyOn(rt, 'folder');
    await rt.setOpenAIApiKey('sk-test');
    expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test');

    const status = await rt.signInChatGPT(callerInteraction());

    const [provider, type, , options] = mock.modelRuntime.login.mock.calls[0]!;
    expect([provider, type]).toEqual(['openai', 'oauth']);
    expect(options?.getDeviceId?.()).toBe(DEVICE_ID);
    // Process-wide: one settings manager mints the id, and no folder runtime is built for it.
    expect(H.fakePi.SettingsManager.create).toHaveBeenCalledWith(agentDir, agentDir, { linkPolicy: (rt as unknown as { _linkPolicy: unknown })._linkPolicy });
    expect(folder).not.toHaveBeenCalled();
    expect(mock.modelRuntime.logout).toHaveBeenCalledWith('openai-codex');
    // pi's login keeps the runtime key; the rule no longer wants it once ChatGPT is signed in.
    expect(mock.modelRuntime.runtimeKeys.has('openai')).toBe(false);
    expect(status).toEqual({ apiKey: true, chatgpt: true, chatgptExpires: 123, codex: false });
  });

  it('signOutChatGPT logs out openai and re-applies the key that the logout dropped', async () => {
    mock.writeState({ openai: { type: 'oauth', expires: 5 } });
    const rt = PiRuntime.get(agentDir);
    await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, true, 'user');
    await rt.setOpenAIApiKey('sk-test');
    expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test');

    const status = await rt.signOutChatGPT();

    expect(mock.modelRuntime.logout).toHaveBeenCalledWith('openai');
    expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test');
    expect(status).toEqual({ apiKey: true, chatgpt: false, codex: false });
  });

  it('signOutCodex removes only the Codex grant', async () => {
    mock.writeState({ openai: { type: 'oauth', expires: 5 }, 'openai-codex': { type: 'oauth', expires: 9 } });
    const rt = PiRuntime.get(agentDir);
    const status = await rt.signOutCodex();
    expect(mock.modelRuntime.logout).toHaveBeenCalledWith('openai-codex');
    expect(mock.modelRuntime.logout).not.toHaveBeenCalledWith('openai');
    expect(status).toEqual({ apiKey: false, chatgpt: true, chatgptExpires: 5, codex: false });
  });

  it('getChatGPTAccessToken returns the grant only while ChatGPT is the active credential, never the API key', async () => {
    mock.writeState({ openai: { type: 'oauth', expires: 5 } });
    const rt = PiRuntime.get(agentDir);
    expect(await rt.getChatGPTAccessToken()).toBe('token-openai');

    await rt.setOpenAIApiKey('sk-test');
    expect(await rt.getChatGPTAccessToken()).toBe('token-openai');

    await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, true, 'user');
    await rt.syncOpenAIRuntimeKey();
    expect(await rt.getChatGPTAccessToken()).toBeUndefined();
  });

  it('getChatGPTAccessToken refuses a non-OAuth resolution', async () => {
    mock.writeState({ openai: { type: 'oauth', expires: 5 } });
    const rt = PiRuntime.get(agentDir);
    await rt.init();
    mock.modelRuntime.runtimeKeys.set('openai', 'sk-stray');
    expect(await rt.getChatGPTAccessToken()).toBeUndefined();
  });

  // A refusal of one OpenAI credential says nothing about the next, but a token refresh keeps the credential.
  it('resets the OpenAI classifier breaker on each OpenAI credential change, never on an auth.json change', async () => {
    const rt = PiRuntime.get(agentDir);
    await rt.init();
    const reset = vi.spyOn((rt as unknown as { _classifierBreakers: { reset: (p: string) => void } })._classifierBreakers, 'reset');
    const openaiResets = (): number => reset.mock.calls.filter(([provider]) => provider === 'openai').length;

    mock.writeState({ openai: { type: 'oauth', expires: 6 } });
    platform.fileWatchers.watcher(agentDir, 'auth.json').fireChange(path.join(agentDir, 'auth.json'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(openaiResets()).toBe(0);

    const steps: Array<[string, () => Promise<unknown>]> = [
      ['set key', () => rt.setOpenAIApiKey('sk-test')],
      ['clear key', () => rt.clearOpenAIApiKey()],
      ['prefer toggle', () => rt.applyOpenAIPreferApiKey()],
      ['ChatGPT sign-in', () => rt.signInChatGPT(callerInteraction())],
      ['ChatGPT sign-out', () => rt.signOutChatGPT()],
    ];
    for (const [step, run] of steps) {
      const before = openaiResets();
      await run();
      expect(openaiResets(), step).toBeGreaterThan(before);
    }

    const before = openaiResets();
    await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-other-window');
    await vi.waitFor(() => expect(openaiResets()).toBeGreaterThan(before));
    expect(reset.mock.calls.every(([provider]) => provider === 'openai')).toBe(true);
  });

  // A judge request claimed before the new key reaches pi goes out with the old key; its refusal must not stand for the new one.
  it("a refusal of a request claimed while another window's key change is still syncing does not hold the breaker open", async () => {
    await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-old');
    const rt = PiRuntime.get(agentDir);
    await rt.init();
    const breakers = (rt as unknown as { _classifierBreakers: ClassifierBreakers })._classifierBreakers;
    let applyNewKey!: () => void;
    mock.modelRuntime.setRuntimeApiKey.mockImplementationOnce(async (provider: string, key: string) => {
      await new Promise<void>((resolve) => { applyNewKey = resolve; });
      mock.modelRuntime.runtimeKeys.set(provider, key);
    });

    await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-new');
    await vi.waitFor(() => expect(mock.modelRuntime.setRuntimeApiKey).toHaveBeenLastCalledWith('openai', 'sk-new'));
    const sentWithOldKey = breakers.claim(LUNA);
    breakers.settle(sentWithOldKey, { kind: 'rejected', reason: 'unauthorized' });
    applyNewKey();

    await vi.waitFor(() => expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-new'));
    await vi.waitFor(() => expect(breakers.rejection(LUNA)).toBeUndefined());
    expect(breakers.admits(LUNA)).toBe(true);
  });

  // The toggle's own write publishes through its Settings handler, so the failure leaves nothing for the settings listener to apply.
  it('puts back the user value when applying the toggle fails, resets the breaker, and the restore resyncs nothing', async () => {
    await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, false, 'user');
    const rt = PiRuntime.get(agentDir);
    await rt.init();
    const breakers = (rt as unknown as { _classifierBreakers: ClassifierBreakers })._classifierBreakers;
    breakers.settle(breakers.claim(LUNA), { kind: 'rejected', reason: 'unauthorized' });
    const sync = vi.spyOn(rt as unknown as { _syncOpenAIRuntimeKeyNow: () => Promise<void> }, '_syncOpenAIRuntimeKeyNow');
    const heard = vi.fn();
    const stop = PiRuntime.onOpenAICredentialChange(heard);
    mock.modelRuntime.removeRuntimeApiKey.mockRejectedValueOnce(new Error('auth.json is locked'));

    await expect(rt.setOpenAIPreferApiKey(true)).rejects.toThrow('auth.json is locked');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(platform.settings.inspect(OPENAI_PREFER_API_KEY_SETTING).userValue).toBe(false);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(heard).not.toHaveBeenCalled();
    expect(breakers.rejection(LUNA)).toBeUndefined();
    stop();
  });

  describe('a prefer setting change', () => {
    const CHATGPT_SIGN_IN = { openai: { type: 'oauth', expires: 5 } };

    async function signedInWithKey() {
      mock.writeState(CHATGPT_SIGN_IN);
      await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-test');
      const rt = PiRuntime.get(agentDir);
      await rt.init();
      expect(mock.modelRuntime.runtimeKeys.has('openai')).toBe(false);
      const session = { publishAccountInfo: vi.fn(), publishAvailableModels: vi.fn() };
      rt.registerSessionMutator('s1', session as never);
      const heard = vi.fn();
      const stops = [PiRuntime.onOpenAICredentialChange(heard)];
      const sync = vi.spyOn(rt as unknown as { _syncOpenAIRuntimeKeyNow: () => Promise<void> }, '_syncOpenAIRuntimeKeyNow');
      return { rt, session, heard, sync, stop: () => stops.forEach((s) => s()) };
    }

    it('from another window re-applies the runtime key and republishes once, and the reads after it only read', async () => {
      const { rt, session, heard, sync, stop } = await signedInWithKey();

      await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, true, 'user');

      await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
      expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test');
      expect(session.publishAccountInfo).toHaveBeenCalledTimes(1);
      expect(rt.preferOpenAIApiKey()).toBe(true);
      expect(rt.preferOpenAIApiKey()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sync).toHaveBeenCalledTimes(1);
      expect(session.publishAccountInfo).toHaveBeenCalledTimes(1);
      expect(heard).toHaveBeenCalledTimes(1);
      stop();
    });

    // A classifier call refused under the old credential is tried again once the other window's flag applied.
    it('from another window clears the OpenAI breaker once its sync settled', async () => {
      const { rt, stop } = await signedInWithKey();
      const breakers = (rt as unknown as { _classifierBreakers: ClassifierBreakers })._classifierBreakers;
      breakers.settle(breakers.claim(LUNA), { kind: 'rejected', reason: 'unauthorized' });
      expect(breakers.rejection(LUNA)).toBeDefined();

      await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, true, 'user');

      await vi.waitFor(() => expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test'));
      await vi.waitFor(() => expect(breakers.rejection(LUNA)).toBeUndefined());
      expect(breakers.admits(LUNA)).toBe(true);
      stop();
    });

    it("from this window's toggle syncs once, and its settings event publishes nothing more", async () => {
      const { rt, session, heard, sync, stop } = await signedInWithKey();

      await rt.setOpenAIPreferApiKey(true);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(platform.settings.inspect(OPENAI_PREFER_API_KEY_SETTING).userValue).toBe(true);
      expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test');
      expect(sync).toHaveBeenCalledTimes(1);
      expect(heard).not.toHaveBeenCalled();
      expect(session.publishAccountInfo).not.toHaveBeenCalled();
      stop();
    });

    // A host may report the change after the write resolved; the chain finds the value the toggle's own sync applied.
    it("from this window's toggle, heard after the toggle settled, syncs and publishes nothing", async () => {
      const late: Array<() => void> = [];
      const listen = platform.settings.onDidChange.bind(platform.settings);
      vi.spyOn(platform.settings, 'onDidChange').mockImplementation((section, cb) => listen(section, (change) => void late.push(() => cb(change))));
      const { rt, session, heard, sync, stop } = await signedInWithKey();

      await rt.setOpenAIPreferApiKey(true);
      expect(late).toHaveLength(1);
      for (const fire of late.splice(0)) fire();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(sync).toHaveBeenCalledTimes(1);
      expect(heard).not.toHaveBeenCalled();
      expect(session.publishAccountInfo).not.toHaveBeenCalled();
      stop();
    });

    // The listener skips every event while this window writes, so the write's end must catch a value its sync never read, before
    // the toggle's Settings handler publishes.
    it("from another window while this window's toggle applies is applied before the toggle resolves, which publishes nothing itself", async () => {
      const { rt, session, heard, sync, stop } = await signedInWithKey();
      let release!: () => void;
      mock.modelRuntime.setRuntimeApiKey.mockImplementationOnce(async (provider: string, key: string) => {
        await new Promise<void>((resolve) => { release = resolve; });
        mock.modelRuntime.runtimeKeys.set(provider, key);
      });

      const toggle = rt.setOpenAIPreferApiKey(true);
      await vi.waitFor(() => expect(release).toBeDefined());
      await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, false, 'user');
      release();
      await toggle;

      expect(mock.modelRuntime.runtimeKeys.has('openai')).toBe(false);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(rt.preferOpenAIApiKey()).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heard).not.toHaveBeenCalled();
      expect(session.publishAccountInfo).not.toHaveBeenCalled();
      stop();
    });

    it("keeps another window's value that landed while this window's failed toggle applied, and applies it before resolving", async () => {
      const { rt, session, heard, sync, stop } = await signedInWithKey();
      let fail!: () => void;
      mock.modelRuntime.setRuntimeApiKey.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { fail = resolve; });
        throw new Error('auth.json is locked');
      });

      const toggle = rt.setOpenAIPreferApiKey(true);
      await vi.waitFor(() => expect(fail).toBeDefined());
      await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, false, 'user');
      const update = vi.spyOn(platform.settings, 'update');
      fail();
      await expect(toggle).rejects.toThrow('auth.json is locked');

      expect(update).not.toHaveBeenCalled();
      expect(platform.settings.inspect(OPENAI_PREFER_API_KEY_SETTING).userValue).toBe(false);
      expect(mock.modelRuntime.runtimeKeys.has('openai')).toBe(false);
      // the flag the setting kept is the one init's sync applied
      expect(sync).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heard).not.toHaveBeenCalled();
      expect(session.publishAccountInfo).not.toHaveBeenCalled();
      stop();
    });

    it('rejects with the settings file and the reason when the toggle cannot write the setting', async () => {
      const { rt, sync, stop } = await signedInWithKey();
      vi.spyOn(platform.settings, 'update').mockRejectedValueOnce(new Error('settings.json has unsaved changes'));

      const error = await rt.setOpenAIPreferApiKey(true).then(() => undefined, (err: unknown) => err);

      expect(error).toBeInstanceOf(LocalizedError);
      expect((error as LocalizedError).text).toStrictEqual({ message: 'Could not save {0}: {1}', args: [{ message: 'your user settings.json' }, { message: '{0}', args: ['settings.json has unsaved changes'] }] });
      expect(sync).not.toHaveBeenCalled();
      stop();
    });

    // The toggle's Settings handler publishes the failure once, so the runtime publishes nothing for it.
    it('logs a restore that fails, applies the value the setting kept before rejecting with the apply error, and publishes nothing', async () => {
      const lines: string[] = [];
      installLogSink({ appendLine: (line) => void lines.push(line), show: () => undefined, dispose: () => undefined });
      const { rt, session, heard, sync, stop } = await signedInWithKey();
      mock.modelRuntime.setRuntimeApiKey.mockRejectedValueOnce(new Error('auth.json is locked'));
      const update = platform.settings.update.bind(platform.settings);
      vi.spyOn(platform.settings, 'update')
        .mockImplementationOnce(update)
        .mockRejectedValueOnce(new Error('settings.json is dirty'));

      await expect(rt.setOpenAIPreferApiKey(true)).rejects.toThrow('auth.json is locked');

      expect(lines.join('\n')).toContain('settings.json is dirty');
      expect(platform.settings.inspect(OPENAI_PREFER_API_KEY_SETTING).userValue).toBe(true);
      expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test');
      expect(sync).toHaveBeenCalledTimes(2);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heard).not.toHaveBeenCalled();
      expect(session.publishAccountInfo).not.toHaveBeenCalled();
      stop();
    });

    it("from another window whose runtime key sync fails is published once, then applied by a retry that publishes nothing more", async () => {
      const { session, heard, stop } = await signedInWithKey();
      const clientAuth = vi.fn();
      const stopClientAuth = PiRuntime.onClientAuthChange(clientAuth);
      mock.modelRuntime.setRuntimeApiKey.mockRejectedValueOnce(new Error('auth.json is locked'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, true, 'user');

        await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
        expect(session.publishAccountInfo).toHaveBeenCalledTimes(1);
        expect(clientAuth).toHaveBeenCalledTimes(1);
        expect(mock.modelRuntime.runtimeKeys.has('openai')).toBe(false);

        await vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test'));
        expect(heard).toHaveBeenCalledTimes(1);
        expect(session.publishAccountInfo).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        stopClientAuth();
        stop();
      }
    });

    // The rows that read the setting show it at once; the sign-in's own resync reads the new flag, and its caller publishes what it applied.
    it('while a ChatGPT sign-in holds the credential chain publishes the started chats at once, and finds the flag applied once the sign-in ends', async () => {
      mock.writeState({});
      await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-test');
      const rt = PiRuntime.get(agentDir);
      await rt.init();
      const session = { publishAccountInfo: vi.fn(), publishAvailableModels: vi.fn() };
      rt.registerSessionMutator('s1', session as never);
      const heard = vi.fn();
      const stop = PiRuntime.onOpenAICredentialChange(heard);
      let finish!: () => void;
      mock.modelRuntime.login.mockImplementationOnce(async (provider: string) => {
        await new Promise<void>((resolve) => { finish = resolve; });
        mock.writeState({ ...mock.readState(), [provider]: { type: 'oauth', expires: 123 } });
        return { type: 'oauth' as const };
      });
      const signIn = rt.signInChatGPT(callerInteraction());
      await vi.waitFor(() => expect(finish).toBeDefined());
      const sync = vi.spyOn(rt as unknown as { _syncOpenAIRuntimeKeyNow: () => Promise<void> }, '_syncOpenAIRuntimeKeyNow');

      await platform.settings.update(OPENAI_PREFER_API_KEY_SETTING, true, 'user');
      expect(session.publishAccountInfo).toHaveBeenCalledTimes(1);
      expect(sync).not.toHaveBeenCalled();

      finish();
      await expect(signIn).resolves.toMatchObject({ apiKey: true, chatgpt: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-test');
      // the sign-in's resync alone
      expect(sync).toHaveBeenCalledTimes(1);
      expect(session.publishAccountInfo).toHaveBeenCalledTimes(1);
      expect(heard).not.toHaveBeenCalled();
      stop();
    });
  });

  it('re-syncs and republishes once when another window changes the key secret', async () => {
    const rt = PiRuntime.get(agentDir);
    await rt.init();
    const session = { publishAccountInfo: vi.fn(), publishAvailableModels: vi.fn() };
    rt.registerSessionMutator('s1', session as never);
    await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-other-window');
    await vi.waitFor(() => expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-other-window'));
    expect(rt.getOpenAIAuthStatus().apiKey).toBe(true);
    await vi.waitFor(() => expect(session.publishAccountInfo).toHaveBeenCalledTimes(1));

    await platform.secrets.delete(OPENAI_API_KEY_SECRET);
    await vi.waitFor(() => expect(mock.modelRuntime.runtimeKeys.has('openai')).toBe(false));
    expect(rt.getOpenAIAuthStatus().apiKey).toBe(false);
    await vi.waitFor(() => expect(session.publishAccountInfo).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.publishAccountInfo).toHaveBeenCalledTimes(2);
  });

  it('a flow abort ends a sign-in that holds the credential chain, and a sign-out queued behind it then runs', async () => {
    const rt = PiRuntime.get(agentDir);
    const abort = new AbortController();
    mock.modelRuntime.login.mockImplementationOnce((_p, _t, interaction) =>
      new Promise((_resolve, reject) => interaction.signal!.addEventListener('abort', () => reject(new Error('Login cancelled')))),
    );
    const signIn = rt.signInChatGPT({ ...callerInteraction(), signal: abort.signal });
    await vi.waitFor(() => expect(mock.modelRuntime.login).toHaveBeenCalled());

    abort.abort();
    await expect(signIn).rejects.toThrow('Login cancelled');
    await expect(rt.signOutChatGPT()).resolves.toEqual({ apiKey: false, chatgpt: false, codex: false });
  });

  // The key presence the account state reads is the sync's, so a publication before it would restate the old state. The sign-in's
  // own resync reads the new key first, and its caller publishes what that resync applied.
  it('applies a key secret change once a pending sign-in frees the chain, publishing nothing before', async () => {
    const rt = PiRuntime.get(agentDir);
    await rt.init();
    const session = { publishAccountInfo: vi.fn(), publishAvailableModels: vi.fn() };
    rt.registerSessionMutator('s1', session as never);
    const abort = new AbortController();
    mock.modelRuntime.login.mockImplementationOnce((_p, _t, interaction) =>
      new Promise((_resolve, reject) => interaction.signal!.addEventListener('abort', () => reject(new Error('Login cancelled')))),
    );
    const signIn = rt.signInChatGPT({ ...callerInteraction(), signal: abort.signal });
    await vi.waitFor(() => expect(mock.modelRuntime.login).toHaveBeenCalled());

    await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-other-window');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.publishAccountInfo).not.toHaveBeenCalled();

    abort.abort();
    await expect(signIn).rejects.toThrow('Login cancelled');
    await vi.waitFor(() => expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-other-window'));
    expect(rt.getOpenAIAuthStatus().apiKey).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.publishAccountInfo).not.toHaveBeenCalled();
  });

  it('reports a sign-in that pi stored before a CredentialSynchronizationError as signed in', async () => {
    mock.writeState({ 'openai-codex': { type: 'oauth', expires: 9 } });
    const rt = PiRuntime.get(agentDir);
    mock.modelRuntime.login.mockImplementationOnce(async (provider: string) => {
      mock.writeState({ ...mock.readState(), [provider]: { type: 'oauth', expires: 123 } });
      throw Object.assign(new Error('Credential login committed for openai, but local synchronization failed'), {
        name: 'CredentialSynchronizationError',
      });
    });

    await expect(rt.signInChatGPT(callerInteraction())).resolves.toEqual({ apiKey: false, chatgpt: true, chatgptExpires: 123, codex: false });
    expect(mock.modelRuntime.logout).toHaveBeenCalledWith('openai-codex');
  });

  it('reports a sign-in as signed in when removing the legacy Codex grant afterwards fails', async () => {
    mock.writeState({ 'openai-codex': { type: 'oauth', expires: 9 } });
    const rt = PiRuntime.get(agentDir);
    mock.modelRuntime.logout.mockRejectedValueOnce(new Error('auth.json is locked'));

    await expect(rt.signInChatGPT(callerInteraction())).resolves.toEqual({
      apiKey: false,
      chatgpt: true,
      chatgptExpires: 123,
      codex: true,
      codexExpires: 9,
    });
  });

  it('keeps the key presence current when pi fails after a secret change from another window', async () => {
    const rt = PiRuntime.get(agentDir);
    await rt.init();
    mock.modelRuntime.setRuntimeApiKey.mockRejectedValueOnce(new Error('refresh failed'));

    await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-other-window');

    await vi.waitFor(() => expect(mock.modelRuntime.setRuntimeApiKey).toHaveBeenCalled());
    await vi.waitFor(() => expect(rt.getOpenAIAuthStatus().apiKey).toBe(true));
  });

  it('applies a secret change made while init reads the secret', async () => {
    let releaseFirstRead!: () => void;
    const firstReadReleased = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    const realGet = platform.secrets.get;
    let reads = 0;
    platform.secrets.get = async (name: string) => {
      const value = await realGet(name);
      if (name === OPENAI_API_KEY_SECRET && reads++ === 0) await firstReadReleased;
      return value;
    };
    const rt = PiRuntime.get(agentDir);
    const init = rt.init();
    await vi.waitFor(() => expect(reads).toBe(1));

    await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-during-init');
    releaseFirstRead();
    await init;

    await vi.waitFor(() => expect(mock.modelRuntime.runtimeKeys.get('openai')).toBe('sk-during-init'));
    expect(rt.getOpenAIAuthStatus().apiKey).toBe(true);
  });

  it('a retried init keeps one key secret listener', async () => {
    const watch = platform.fileWatchers.watch;
    platform.fileWatchers.watch = () => {
      platform.fileWatchers.watch = watch;
      throw new Error('watcher unavailable');
    };
    const rt = PiRuntime.get(agentDir);
    await expect(rt.init()).rejects.toThrow('watcher unavailable');
    await rt.init();
    mock.modelRuntime.setRuntimeApiKey.mockClear();

    await platform.secrets.store(OPENAI_API_KEY_SECRET, 'sk-once');

    await vi.waitFor(() => expect(mock.modelRuntime.setRuntimeApiKey).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mock.modelRuntime.setRuntimeApiKey).toHaveBeenCalledTimes(1);
  });

  describe('with a secret store that is not persistent', () => {
    beforeEach(() => {
      platform = installFakePlatform({ secretsPersistent: false });
    });

    it('init leaves the auth.json key where it is, counts it as configured, and pi keeps using it', async () => {
      mock.writeState({ openai: { type: 'api_key', key: 'sk-plain' } });
      const rt = PiRuntime.get(agentDir);

      await rt.init();

      expect(mock.readState()).toEqual({ openai: { type: 'api_key', key: 'sk-plain' } });
      expect(platform.secrets.entries.size).toBe(0);
      expect(mock.modelRuntime.logout).not.toHaveBeenCalled();
      expect(mock.modelRuntime.runtimeKeys.has('openai')).toBe(false);
      expect(await mock.modelRuntime.getAuth('openai')).toEqual({ auth: { apiKey: 'sk-plain' }, source: 'stored credential' });
      expect(rt.getOpenAIAuthStatus()).toEqual({ apiKey: true, chatgpt: false, codex: false });
    });

    it('setOpenAIApiKey writes the new key to auth.json, so a restart cannot bring back the previous one', async () => {
      mock.writeState({ openai: { type: 'api_key', key: 'sk-old' }, 'openai-codex': { type: 'oauth', expires: 9 } });
      const rt = PiRuntime.get(agentDir);

      const status = await rt.setOpenAIApiKey('sk-new');

      expect(mock.readState()).toEqual({ openai: { type: 'api_key', key: 'sk-new' }, 'openai-codex': { type: 'oauth', expires: 9 } });
      expect(platform.secrets.entries.size).toBe(0);
      expect(await mock.modelRuntime.getAuth('openai')).toEqual({ auth: { apiKey: 'sk-new' }, source: 'stored credential' });
      expect(status.apiKey).toBe(true);
    });

    it('setOpenAIApiKey keeps a ChatGPT grant in auth.json and holds the key for this run only', async () => {
      mock.writeState({ openai: { type: 'oauth', expires: 5 } });
      const rt = PiRuntime.get(agentDir);

      const status = await rt.setOpenAIApiKey('sk-new');

      expect(mock.readState()).toEqual({ openai: { type: 'oauth', expires: 5 } });
      expect(await platform.secrets.get(OPENAI_API_KEY_SECRET)).toBe('sk-new');
      expect(status).toMatchObject({ apiKey: true, chatgpt: true });
    });

    it('clearOpenAIApiKey also removes the key left in auth.json', async () => {
      mock.writeState({ openai: { type: 'api_key', key: 'sk-plain' }, 'openai-codex': { type: 'oauth', expires: 9 } });
      const rt = PiRuntime.get(agentDir);

      const status = await rt.clearOpenAIApiKey();

      expect(mock.readState()).toEqual({ 'openai-codex': { type: 'oauth', expires: 9 } });
      expect(status).toEqual({ apiKey: false, chatgpt: false, codex: true, codexExpires: 9 });
    });
  });
});

describe('openaiRuntimeKeyWanted', () => {
  it.each([
    [false, false, false, false],
    [false, true, true, false],
    [true, false, false, true],
    [true, false, true, true],
    [true, true, false, false],
    [true, true, true, true],
  ])('apiKey=%s chatgpt=%s prefer=%s -> %s', (apiKey, chatgpt, prefer, wanted) => {
    expect(openaiRuntimeKeyWanted({ apiKey, chatgpt }, prefer)).toBe(wanted);
  });
});

/** The Decisions API rejects a ChatGPT token, so GPT-6 Luna judges only while pi sends `openai` an API key. */
describe('openaiRequestCredentialIsKey', () => {
  it.each([
    ['key only', { apiKey: true, chatgpt: false }, false, true, true],
    ['ChatGPT only', { apiKey: false, chatgpt: true }, false, true, false],
    ['ChatGPT plus a key not preferred', { apiKey: true, chatgpt: true }, false, true, false],
    ['ChatGPT plus a key preferred', { apiKey: true, chatgpt: true }, true, true, true],
    ['OPENAI_API_KEY in the environment only', { apiKey: false, chatgpt: false }, false, true, true],
    ['Codex only, which is not the openai provider', { apiKey: false, chatgpt: false }, false, false, false],
  ])('%s', (_case, status, prefer, configured, isKey) => {
    expect(openaiRequestCredentialIsKey(status, prefer, configured)).toBe(isKey);
  });
});

describe('readOpenAIAuthFromDisk', () => {
  it('reads the ChatGPT grant, the Codex grant and a legacy api_key from auth.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-oai-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'auth.json'),
        JSON.stringify({
          openai: { type: 'oauth', expires: 777, access: 'a', refresh: 'r' },
          'openai-codex': { type: 'oauth', expires: 999, access: 'a', refresh: 'r' },
        }),
      );
      expect(readOpenAIAuthFromDisk(dir)).toEqual({ chatgpt: true, chatgptExpires: 777, codex: true, codexExpires: 999, storedApiKey: false });
      fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'sk-x' } }));
      expect(readOpenAIAuthFromDisk(dir)).toEqual({ chatgpt: false, codex: false, storedApiKey: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns all-false when auth.json is missing', () => {
    expect(readOpenAIAuthFromDisk(path.join(os.tmpdir(), 'pi-oai-missing-zzz'))).toEqual({ chatgpt: false, codex: false, storedApiKey: false });
  });
});
