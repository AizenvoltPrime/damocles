import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { findEnvKeys, getProviders } from '@earendil-works/pi-ai/compat';
import { englishText } from '../../../../shared/localized-text';
import { ACCOUNT_PROVIDER_IDS } from '../../../../shared/settings-sections';
import { loadPiAi } from '../../pi-loader';
import { installLogSink } from '../../../logger';
import { resolvePiModel, type ModelLookup } from '../../pi-models';
import {
  extensionModelInfos,
  extensionProviderRows,
  piProviderAuthStatus,
  piProviderRows,
  piProviderSecretKey,
  providerEnvVarsOf,
  shownModelIds,
  shownModelInfos,
  syncPiProviderKeys,
  takesShownSelection,
  type PiProviderRowInputs,
} from '../pi-providers';
import { USER_MODEL_BOUNDS } from '../../../../shared/user-models';

// pi's catalog ids plus the account ids, as PiRuntime reads them at init
const BUILTIN_IDS: ReadonlySet<string> = new Set<string>([...getProviders(), ...ACCOUNT_PROVIDER_IDS]);
const envVars = providerEnvVarsOf(findEnvKeys);
const GROQ_MODEL = 'openai/gpt-oss-120b';
const made: string[] = [];

beforeAll(async () => {
  if (!(await loadPiAi())) throw new Error('pi-ai failed to load');
}, 60_000);

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function runtime(models?: unknown): Promise<ModelRuntime> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-pi-providers-')));
  made.push(dir);
  if (models !== undefined) fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(models));
  return ModelRuntime.create({ authPath: path.join(dir, 'auth.json'), modelsPath: path.join(dir, 'models.json'), refreshOnCreate: false });
}

const inputs = (over: Partial<PiProviderRowInputs> = {}): PiProviderRowInputs => ({
  keyStored: () => false,
  signedIn: () => false,
  shown: {},
  envVars,
  ...over,
});

function lookup(models: ModelRuntime): ModelLookup {
  return {
    getModel: (provider, id) => models.getModel(provider, id),
    hasConfiguredAuth: (provider) => models.hasConfiguredAuth(provider),
    planModelIds: () => undefined,
    routeRefusal: () => undefined,
  };
}

describe("rows of pi's other providers", () => {
  it('lists every built-in provider no Accounts row covers, by name, and none of the eleven', async () => {
    const rows = piProviderRows(await runtime(), BUILTIN_IDS, inputs());
    const ids = rows.map((row) => row.id);
    expect(ids).toEqual(expect.arrayContaining(['groq', 'mistral', 'amazon-bedrock', 'google-vertex', 'radius', 'cerebras']));
    for (const account of ['anthropic', 'openai', 'openai-codex', 'deepseek', 'stepfun', 'minimax', 'xai', 'kimi-coding', 'meta', 'openrouter', 'typesafe', 'github-copilot']) {
      expect(ids).not.toContain(account);
    }
    expect(rows.map((row) => row.name)).toEqual([...rows.map((row) => row.name)].sort((a, b) => a.localeCompare(b, 'en')));
  });

  it("takes the name, auth methods and environment variable from pi's provider", async () => {
    const rows = piProviderRows(await runtime(), BUILTIN_IDS, inputs());
    expect(rows.find((row) => row.id === 'groq')).toMatchObject({ name: 'Groq', auth: { apiKey: true, envVar: 'GROQ_API_KEY' } });
    expect(rows.find((row) => row.id === 'groq')!.auth.oauth).toBeUndefined();
    expect(rows.find((row) => row.id === 'radius')!.auth).toMatchObject({ apiKey: true, oauth: { name: 'Radius' } });
    expect(rows.find((row) => row.id === 'amazon-bedrock')!.auth.envVar).toBeUndefined();
  });

  it('is listed only with a stored key, a sign-in or a saved selection, and counts only models pi lists', async () => {
    const models = await runtime();
    const byId = (over: Partial<PiProviderRowInputs>) => new Map(piProviderRows(models, BUILTIN_IDS, inputs(over)).map((row) => [row.id, row]));
    expect([...byId({}).values()].some((row) => row.listed)).toBe(false);
    expect(byId({ keyStored: (id) => id === 'groq' }).get('groq')!.listed).toBe(true);
    expect(byId({ signedIn: (id) => id === 'radius' }).get('radius')!.listed).toBe(true);
    const shown = byId({ shown: { groq: [GROQ_MODEL, 'no-such-model'], mistral: [] } });
    expect(shown.get('groq')).toMatchObject({ listed: true, shownCount: 1, total: models.getModels('groq').length });
    expect(englishText(shown.get('groq')!.meta)).toBe(`1 of ${models.getModels('groq').length} models shown`);
    expect(shown.get('mistral')!.listed).toBe(false);
  });

  // Settings saves at most 512 per provider; a hand-edited models.damocles.json may hold more, which no published list carries.
  it(`reads at most ${USER_MODEL_BOUNDS.modelsPerProvider} shown models of a provider, the first ones saved`, () => {
    const saved = Array.from({ length: 600 }, (_, i) => `m-${i}`);
    const every = { getModel: () => ({}) } as unknown as Pick<ModelRuntime, 'getModel'>;
    expect(shownModelIds(every, 'groq', { groq: saved })).toEqual(saved.slice(0, USER_MODEL_BOUNDS.modelsPerProvider));
  });
});

// Google allows its AI Ultra plan only in the apps https://ai.dev/connect lists, and Damocles is not one.
describe('Google AI Ultra, which pi ships and Damocles withholds', () => {
  const ULTRA = 'google-ai-ultra';
  const extensionInputs = { builtinIds: BUILTIN_IDS, modelsJsonIds: new Set<string>(), packageOf: () => undefined };

  it('is one of pi\'s built-in providers, with a sign-in', async () => {
    const models = await runtime();
    expect(BUILTIN_IDS.has(ULTRA)).toBe(true);
    expect(models.getProviders().find((provider) => provider.id === ULTRA)?.auth.oauth).toBeDefined();
    expect(models.getModels(ULTRA).length).toBeGreaterThan(0);
  });

  it('has no row, no shown model and no package row, even with a saved selection', async () => {
    const models = await runtime();
    const saved = { [ULTRA]: models.getModels(ULTRA).map((model) => model.id) };
    expect(piProviderRows(models, BUILTIN_IDS, inputs({ shown: saved, signedIn: () => true })).map((row) => row.id)).not.toContain(ULTRA);
    expect(shownModelInfos(models, BUILTIN_IDS, saved).filter((info) => info.value.startsWith(`${ULTRA}/`))).toEqual([]);
    expect(takesShownSelection(models, BUILTIN_IDS, ULTRA)).toBe(false);
    expect(extensionProviderRows(models, extensionInputs).map((row) => row.id)).not.toContain(ULTRA);
    expect(extensionModelInfos(models, extensionInputs).filter((info) => info.value.startsWith(`${ULTRA}/`))).toEqual([]);
  });

  it('seats no chat on one of its models, signed in or not', async () => {
    const models = await runtime();
    const signedIn: ModelLookup = { ...lookup(models), hasConfiguredAuth: () => true };
    expect(models.getModel(ULTRA, 'gemini-4-hydrogen')).toBeDefined();
    expect(resolvePiModel(`${ULTRA}/gemini-4-hydrogen`, signedIn, { chatgpt: false, codex: false, apiKey: false })).toEqual({});
  });
});

describe("a pi provider's auth status", () => {
  const none = { keyStored: false, signIn: undefined, envVars: ['GROQ_API_KEY'] };

  it('shows a key from an environment variable as external and read-only, naming the variable', () => {
    const status = piProviderAuthStatus('groq', { configured: true, source: 'environment', label: 'GROQ_API_KEY' }, none);
    expect(status).toMatchObject({ provider: 'groq', configured: false, external: 'environment', signedIn: false, preferApiKey: false, active: 'external' });
    expect(englishText(status.externalText!)).toBe('Uses GROQ_API_KEY from this computer');
  });

  it("shows AWS and Google Cloud credentials as this computer's own", () => {
    const aws = piProviderAuthStatus('amazon-bedrock', { configured: true, source: 'environment', label: 'AWS_PROFILE' }, { ...none, envVars: [] });
    expect(aws.external).toBe('ambient');
    expect(englishText(aws.externalText!)).toBe("Uses this computer's AWS credentials");
    const gcloud = piProviderAuthStatus('google-vertex', { configured: true, source: 'environment', label: 'gcloud application default credentials' }, { ...none, envVars: ['GOOGLE_CLOUD_API_KEY'] });
    expect(gcloud.external).toBe('ambient');
    expect(englishText(gcloud.externalText!)).toBe("Uses this computer's Google Cloud credentials");
    const vertexKey = piProviderAuthStatus('google-vertex', { configured: true, source: 'environment', label: 'GOOGLE_CLOUD_API_KEY' }, { ...none, envVars: ['GOOGLE_CLOUD_API_KEY'] });
    expect(vertexKey.external).toBe('environment');
  });

  it("shows a key models.json holds as set in pi's configuration, read from pi itself", async () => {
    const models = await runtime({ providers: { groq: { apiKey: 'a-literal-key' } } });
    const status = piProviderAuthStatus('groq', models.getProviderAuthStatus('groq'), none);
    expect(status.external).toBe('piConfig');
    expect(englishText(status.externalText!)).toBe("Set in pi's configuration");
  });

  it('reads no external credential while a sign-in is stored, and none for the key Damocles applied', () => {
    const signedIn = piProviderAuthStatus('radius', { configured: true, source: 'stored' }, { ...none, signIn: { type: 'oauth', expires: 42 } });
    expect(signedIn).toMatchObject({ external: null, signedIn: true, signedInExpiresAt: 42, active: 'signIn' });
    expect(signedIn.externalText).toBeUndefined();
    const keyed = piProviderAuthStatus('groq', { configured: true, source: 'runtime' }, { ...none, keyStored: true });
    expect(keyed).toMatchObject({ configured: true, external: null, active: 'apiKey' });
  });
});

describe('a key saved for one of pi\'s other providers', () => {
  it('applies as pi\'s runtime key, so its chosen models are pickable and resolve as runnable', async () => {
    const models = await runtime();
    const secrets = new Map([[piProviderSecretKey('groq'), 'gsk-test']]);
    const sync = () => syncPiProviderKeys({ modelRuntime: models, providerIds: ['groq'], getSecret: async (key) => secrets.get(key), signedIn: () => false });
    expect(await sync()).toEqual(['groq']);
    expect(models.getProviderAuthStatus('groq')).toMatchObject({ configured: true, source: 'runtime' });
    const infos = shownModelInfos(models, BUILTIN_IDS, { groq: [GROQ_MODEL] });
    expect(infos.map((info) => info.value)).toEqual([`groq/${GROQ_MODEL}`]);
    expect(infos[0]).toMatchObject({ origin: { kind: 'piProvider', provider: 'groq', providerName: 'Groq' }, pricing: 'priced' });
    const resolved = resolvePiModel(`groq/${GROQ_MODEL}`, lookup(models), { chatgpt: false, codex: false, apiKey: false });
    expect(resolved).toMatchObject({ model: { provider: 'groq', id: GROQ_MODEL }, authed: true });
    expect(await sync()).toEqual([]);
    secrets.clear();
    expect(await sync()).toEqual(['groq']);
    expect(models.getProviderAuthStatus('groq').source).not.toBe('runtime');
  });

  it('gives way to a stored sign-in, as an account provider\'s key does', async () => {
    const models = await runtime();
    const getSecret = async () => 'radius-key';
    await syncPiProviderKeys({ modelRuntime: models, providerIds: ['radius'], getSecret, signedIn: () => false });
    expect(models.getProviderAuthStatus('radius').source).toBe('runtime');
    expect(await syncPiProviderKeys({ modelRuntime: models, providerIds: ['radius'], getSecret, signedIn: () => true })).toEqual(['radius']);
    expect(models.getProviderAuthStatus('radius').source).not.toBe('runtime');
  });

  it('logs a key it could not read or apply by the error\'s name, never its text', async () => {
    const lines: string[] = [];
    installLogSink({ appendLine: (line) => void lines.push(line), show: () => undefined, dispose: () => undefined });
    const models = await runtime();
    await syncPiProviderKeys({ modelRuntime: models, providerIds: ['groq'], getSecret: () => Promise.reject(new Error('keyring at /home/me/.secret-path locked')), signedIn: () => false });
    const failing = Object.assign(Object.create(models) as ModelRuntime, { setRuntimeApiKey: () => Promise.reject(new Error('refused gsk-leaked')) });
    await syncPiProviderKeys({ modelRuntime: failing, providerIds: ['groq'], getSecret: async () => 'gsk-leaked', signedIn: () => false });
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toMatch(/secret-path|gsk-leaked/);
  });

  it('leaves the applied key alone when its secret cannot be read', async () => {
    const models = await runtime();
    await syncPiProviderKeys({ modelRuntime: models, providerIds: ['groq'], getSecret: async () => 'gsk-test', signedIn: () => false });
    const changed = await syncPiProviderKeys({ modelRuntime: models, providerIds: ['groq'], getSecret: () => Promise.reject(new Error('keyring locked')), signedIn: () => false });
    expect(changed).toEqual([]);
    expect(models.getProviderAuthStatus('groq').source).toBe('runtime');
  });
});
