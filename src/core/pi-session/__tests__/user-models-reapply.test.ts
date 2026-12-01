import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PiRuntime } from '../pi-runtime';
import { initPiLoader } from '../pi-loader';
import { userModelSecretKey } from '../user-models';
import { failureText } from '../provider-account';
import { englishText } from '../../../shared/localized-text';
import { installLogSink } from '../../logger';
import { installFakePlatform, type FakePlatform } from '../../../__mocks__/fake-platform';
import type { UserModelProviderDraft } from '../../../shared/user-models';

interface Internals {
  _modelsConfigReload: Promise<void>;
  _userModelsApplied(): Promise<void>;
  _applyAuthFileChange(): Promise<void>;
}

const HEADERS = ['X-Team', 'X-Project', 'X-Tenant'];

const draft = (): UserModelProviderDraft => ({
  id: 'acme',
  isNew: true,
  name: 'Acme',
  preset: 'lmstudio',
  location: { kind: 'direct' },
  baseUrl: 'http://127.0.0.1:9/v1',
  api: 'openai-completions',
  keyless: false,
  headers: HEADERS.map((name) => ({ name, secret: true, value: `${name}-value` })),
  models: [{ id: 'acme-1', name: 'Acme 1' }],
});

/** The user models step: every reapply, each user models notice and each clientAuth notice, from now on. */
function observe(): { reapplies: () => number; models: () => number; clientAuth: () => number; stop: () => void } {
  const reapplies = vi.spyOn(PiRuntime.prototype as unknown as Internals, '_userModelsApplied');
  let models = 0;
  let clientAuth = 0;
  const stops = [PiRuntime.onUserModelsChange(() => void models++), PiRuntime.onClientAuthChange(() => void clientAuth++)];
  return {
    reapplies: () => reapplies.mock.calls.length,
    models: () => models,
    clientAuth: () => clientAuth,
    stop: () => {
      reapplies.mockRestore();
      for (const stop of stops) stop();
    },
  };
}

/** Resolves once nothing more waits on the models chain. */
async function chainSettled(runtime: PiRuntime): Promise<void> {
  const internals = runtime as unknown as Internals;
  let tail: Promise<void>;
  do {
    tail = internals._modelsConfigReload;
    await tail;
  } while (tail !== internals._modelsConfigReload);
}

/** A Settings save of `draft()` as the save handler runs it: the definition, then its secrets, on the models chain. */
async function save(runtime: PiRuntime, fake: FakePlatform, apiKey: string): Promise<void> {
  await runtime.changeUserModels(async () => {
    await runtime.userModels.saveProvider(draft(), { idOwner: () => undefined, secretHeaderStored: () => false });
    await fake.secrets.store(userModelSecretKey('acme', { kind: 'apiKey' }), apiKey);
    for (const name of HEADERS) await fake.secrets.store(userModelSecretKey('acme', { kind: 'header', name }), `${name}-value`);
  });
  await chainSettled(runtime);
}

describe('the user models step', () => {
  const made: string[] = [];

  const tempDir = (prefix: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };

  beforeAll(async () => {
    if (!(await initPiLoader())) throw new Error('pi failed to load');
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await PiRuntime.disposeInstance();
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs one reapply and notifies once for a save that stores a key and three secret headers', async () => {
    const fake = installFakePlatform();
    const runtime = PiRuntime.get(tempDir('damocles-reapply-agent-'));
    await runtime.init();
    const seen = observe();
    try {
      await save(runtime, fake, 'sk-first');
      expect([seen.reapplies(), seen.models(), seen.clientAuth()]).toEqual([1, 1, 1]);
    } finally {
      seen.stop();
    }
  }, 60_000);

  it('notifies nothing for a chat start that finds models.json and the secrets unchanged', async () => {
    const fake = installFakePlatform();
    const runtime = PiRuntime.get(tempDir('damocles-reapply-agent-'));
    await runtime.init();
    await save(runtime, fake, 'sk-first');
    const seen = observe();
    try {
      await runtime.reloadChangedModelsConfig();
      await runtime.reloadChangedModelsConfig();
      await chainSettled(runtime);
      expect([seen.models(), seen.clientAuth()]).toEqual([0, 0]);
    } finally {
      seen.stop();
    }
  }, 60_000);

  it('logs a provider left out of remote hosts when its reason appears or changes, not at each chat start', async () => {
    installFakePlatform();
    const agentDir = tempDir('damocles-reapply-agent-');
    const write = (models: object[]): void => fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
      providers: { llamacpp: { baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'none', models } },
    }));
    const lines: string[] = [];
    installLogSink({ appendLine: (line) => lines.push(line), show: () => undefined, dispose: () => undefined });
    const refusals = (): string[] => lines.filter((line) => line.includes('is not offered to remote hosts')).map((line) => line.replace(/^\[[^\]]+\] /, ''));
    write([{ id: 'a', baseUrl: 'http://127.0.0.1:9/v1' }]);
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    await runtime.reloadChangedModelsConfig();
    await runtime.reloadChangedModelsConfig();
    await chainSettled(runtime);
    expect(refusals()).toEqual(['[UserModels] provider "llamacpp" is not offered to remote hosts: a model address']);

    write([{ id: 'a', baseUrl: 'http://127.0.0.1:9/v1' }, { id: 'b' }]);
    await runtime.reloadChangedModelsConfig();
    await chainSettled(runtime);
    expect(refusals()).toHaveLength(1);

    write([]);
    await runtime.reloadChangedModelsConfig();
    await chainSettled(runtime);
    expect(refusals().slice(1)).toEqual(['[UserModels] provider "llamacpp" is not offered to remote hosts: no models']);
  }, 60_000);

  it("notifies no user models listener for pi's token refresh in auth.json", async () => {
    installFakePlatform();
    const agentDir = tempDir('damocles-reapply-agent-');
    const authFile = path.join(agentDir, 'auth.json');
    const signIn = (access: string, expires: number) => JSON.stringify({ anthropic: { type: 'oauth', access, refresh: `refresh-${access}`, expires } });
    fs.writeFileSync(authFile, signIn('first', Date.now() + 3_600_000));
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    const seen = observe();
    try {
      fs.writeFileSync(authFile, signIn('refreshed', Date.now() + 7_200_000));
      await (runtime as unknown as Internals)._applyAuthFileChange();
      await chainSettled(runtime);
      // the key sync's end publishes the account, which clientAuth carries the new expiry in; the user models step adds nothing
      expect([seen.reapplies(), seen.models(), seen.clientAuth()]).toEqual([1, 0, 1]);
    } finally {
      seen.stop();
    }
  }, 60_000);

  // The key goes in the provider's own Settings form, so the text says that rather than "pick another provider".
  it("names a user provider whose key went missing by its name, and says where its key goes", async () => {
    const fake = installFakePlatform();
    const runtime = PiRuntime.get(tempDir('damocles-reapply-agent-'));
    await runtime.init();
    await save(runtime, fake, 'sk-first');
    expect(englishText(failureText('acme', 'acme-1', 'Provider is not configured: acme'))).toBe(
      'No Acme credential is saved, so acme-1 could not run. Add an API key in Settings › Models & accounts.');
    expect(englishText(failureText('nobody', 'm', 'Provider is not configured: nobody'))).toBe(
      'No credential is set up for nobody, so m could not run. Pick a model from a provider you are signed in to.');
  }, 60_000);

  it('notifies once when a stored key changes, though the model list stays the same', async () => {
    const fake = installFakePlatform();
    const runtime = PiRuntime.get(tempDir('damocles-reapply-agent-'));
    await runtime.init();
    await save(runtime, fake, 'sk-first');
    const seen = observe();
    try {
      await fake.secrets.store(userModelSecretKey('acme', { kind: 'apiKey' }), 'sk-second');
      await chainSettled(runtime);
      expect([seen.reapplies(), seen.models(), seen.clientAuth()]).toEqual([1, 1, 1]);
    } finally {
      seen.stop();
    }
  }, 60_000);
});
