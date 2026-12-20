import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { englishText } from '../../../../shared/localized-text';
import { DEFAULT_MODELS } from '../../../../shared/types/constants';
import type { BuiltinModelsChange, UserModelFieldError } from '../../../../shared/user-models';
import type { Api, Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { gatewayAddress } from '../../../../shared/user-models';
import {
  builtinAccountOf,
  builtinApiBases,
  builtinChangeErrors,
  builtinCredential,
  builtinModelInfos,
  builtinProvidersState,
  listedModelIds,
  localBuiltinRoute,
  routeRequests,
  type BuiltinApiBases,
  type BuiltinChangeContext,
  type BuiltinCredentialInputs,
} from '../builtin-models';
import { UserModelsStore, UserModelSaveRefused, type UserModelsApplied } from '../definitions-store';
import { baseUrlRefusal } from '../validate';
import { loadPiAi } from '../../pi-loader';
import { dollarBilled } from '../../account-billing';
import { isDollarBilled } from '../../pi-models';

const CHAT_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const LISTED = new Set(['deepseek-v4-pro', 'deepseek-flash']);
const ALL: BuiltinChangeContext = { supports: { extras: true, overrides: true, route: true }, listedIds: LISTED, extraIds: new Set() };
const GATEWAY = 'https://gw.corp.example:8443/v1';
const made: string[] = [];

beforeAll(async () => {
  if (!(await loadPiAi())) throw new Error('pi-ai failed to load');
}, 60_000);

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function agentDir(models?: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-builtin-overrides-')));
  made.push(dir);
  if (models !== undefined) fs.writeFileSync(path.join(dir, 'models.json'), models);
  return dir;
}

const store = (dir: string) => new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS });

/** A built-in change as the handler writes it: validated against the extras models.json holds when the write runs. */
function changeOn(target: UserModelsStore, provider: string, change: BuiltinModelsChange, context: Omit<BuiltinChangeContext, 'extraIds'> = ALL): Promise<UserModelsApplied> {
  return target.changeBuiltin(provider, change, (extraIds) => builtinChangeErrors(change, { ...context, extraIds }));
}
const modelsText = (dir: string) => fs.readFileSync(path.join(dir, 'models.json'), 'utf8');
const models = (dir: string) => parseJsonc(modelsText(dir)) as { providers: Record<string, Record<string, unknown>> };
const snapshot = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'models.applied.json'), 'utf8')) as { providers: Record<string, Record<string, unknown>> };

// Comments a hand-written models.json holds; every Settings write must keep them.
const COMMENTED = [
  '// my models',
  '{',
  '  "providers": {',
  '    /* a local server */',
  '    "lmstudio": {',
  '      "baseUrl": "http://127.0.0.1:1234/v1",',
  '      "api": "openai-completions",',
  '      "models": [{ "id": "qwen3-32b" }] // keep me',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const fields = (errors: UserModelFieldError[]) => errors.map((e) => [e.field, englishText(e.message)]);

async function refusedWith(writing: Promise<unknown>): Promise<UserModelFieldError[]> {
  const error = await writing.then(() => undefined, (err: unknown) => err);
  if (!(error instanceof UserModelSaveRefused)) throw new Error(`expected a refused write, got ${String(error)}`);
  return error.errors;
}

describe('validation of a built-in change', () => {
  it.each(['', '   '])('asks for a model id when an extra has %j', (id) => {
    expect(fields(builtinChangeErrors({ kind: 'saveExtra', model: { id } }, ALL))).toEqual([['id', 'Enter a model id.']]);
  });

  it('refuses an extra whose id the provider already lists', () => {
    expect(fields(builtinChangeErrors({ kind: 'saveExtra', model: { id: 'deepseek-v4-pro' } }, ALL))).toEqual([['id', 'Use a model id Damocles does not list yet.']]);
  });

  it.each([
    ['a user name and password', 'https://me:pw@gw.corp.example/v1'],
    ['a query string', 'https://gw.corp.example/v1?key=sk-1'],
    ['a scheme other than http', 'ftp://gw.corp.example/v1'],
    ['no address at all', 'gw.corp.example'],
  ])('refuses a gateway address with %s, in baseUrlRefusal\'s words', (_label, baseUrl) => {
    const refusal = baseUrlRefusal(baseUrl);
    expect(refusal).toBeDefined();
    expect(fields(builtinChangeErrors({ kind: 'setRoute', baseUrl }, ALL))).toEqual([['baseUrl', englishText(refusal!)]]);
  });

  it.each(['contextWindow', 'maxTokens'] as const)('refuses a %s that is not a number above 0', (key) => {
    for (const value of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const errors = builtinChangeErrors({ kind: 'saveOverride', modelId: 'deepseek-v4-pro', override: { [key]: value } }, ALL);
      expect(fields(errors)).toEqual([[key, 'Enter a number above 0.']]);
    }
  });

  it('accepts a valid extra, override and route', () => {
    const valid: BuiltinModelsChange[] = [
      { kind: 'saveExtra', model: { id: 'deepseek-v5-preview', contextWindow: 128000 } },
      { kind: 'saveOverride', modelId: 'deepseek-v4-pro', override: { contextWindow: 64000, name: 'DS Pro' } },
      { kind: 'setRoute', baseUrl: GATEWAY },
      { kind: 'setRoute', baseUrl: 'http://127.0.0.1:8080' },
      { kind: 'stopRouting' },
    ];
    for (const change of valid) expect(builtinChangeErrors(change, ALL)).toEqual([]);
  });

  it.each([
    ['a route', { kind: 'setRoute', baseUrl: GATEWAY }, { extras: true, overrides: true, route: false }],
    ['an extra', { kind: 'saveExtra', model: { id: 'step-9' } }, { extras: false, overrides: true, route: false }],
    ['an override', { kind: 'saveOverride', modelId: 'deepseek-v4-pro', override: { contextWindow: 1 } }, { extras: true, overrides: false, route: true }],
  ] as const)('refuses %s the provider does not support', (_label, change, supports) => {
    const errors = builtinChangeErrors(change as BuiltinModelsChange, { supports, listedIds: LISTED, extraIds: new Set() });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.field).toBeUndefined();
  });
});

describe('writes of built-in changes', () => {
  it('adds an extra under the provider id, keeping the file\'s comments, and lands it in the snapshot', async () => {
    const dir = agentDir(COMMENTED);
    await changeOn(store(dir), 'deepseek', { kind: 'saveExtra', model: { id: 'deepseek-v5-preview', name: 'V5 Preview', contextWindow: 128000 } });
    const text = modelsText(dir);
    for (const comment of ['// my models', '/* a local server */', '// keep me']) expect(text).toContain(comment);
    expect(models(dir).providers['deepseek']!['models']).toEqual([{ id: 'deepseek-v5-preview', name: 'V5 Preview', contextWindow: 128000 }]);
    expect(snapshot(dir).providers['deepseek']!['models']).toEqual([expect.objectContaining({ id: 'deepseek-v5-preview' })]);
    expect(snapshot(dir).providers['lmstudio']).toBeDefined();
  });

  it('renames an extra in place with previousId, and removes it', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    await changeOn(s, 'deepseek', { kind: 'saveExtra', model: { id: 'a-model' } });
    await changeOn(s, 'deepseek', { kind: 'saveExtra', model: { id: 'b-model' } });
    await changeOn(s, 'deepseek', { kind: 'saveExtra', model: { id: 'a-renamed' }, previousId: 'a-model' });
    expect((models(dir).providers['deepseek']!['models'] as { id: string }[]).map((m) => m.id)).toEqual(['a-renamed', 'b-model']);
    await changeOn(s, 'deepseek', { kind: 'removeExtra', modelId: 'a-renamed' });
    expect((models(dir).providers['deepseek']!['models'] as { id: string }[]).map((m) => m.id)).toEqual(['b-model']);
    expect((snapshot(dir).providers['deepseek']!['models'] as { id: string }[]).map((m) => m.id)).toEqual(['b-model']);
    expect(modelsText(dir)).toContain('// keep me');
  });

  it('refuses a second extra with an id already in the list and leaves the file as it was', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    await changeOn(s, 'deepseek', { kind: 'saveExtra', model: { id: 'a-model' } });
    const before = modelsText(dir);
    const errors = await refusedWith(changeOn(s, 'deepseek', { kind: 'saveExtra', model: { id: 'a-model' } }));
    expect(fields(errors)).toEqual([['id', 'This model id is already in the list.']]);
    expect(modelsText(dir)).toBe(before);
  });

  it('writes a list of changes all at once, or none of them when one is refused', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    const errorsOf = (change: BuiltinModelsChange, extraIds: ReadonlySet<string>) => builtinChangeErrors(change, { ...ALL, extraIds });
    const errors = await refusedWith(s.changeBuiltins('deepseek', [
      { kind: 'saveExtra', model: { id: 'a-model' } },
      { kind: 'saveOverride', modelId: 'not-listed', override: { name: 'X' } },
    ], errorsOf));
    expect(fields(errors)).toEqual([['id', 'Choose a model Damocles lists.']]);
    expect(modelsText(dir)).toBe(COMMENTED);

    await s.changeBuiltins('deepseek', [
      { kind: 'saveExtra', model: { id: 'a-model' } },
      { kind: 'saveExtra', model: { id: 'b-model' } },
      { kind: 'saveOverride', modelId: 'deepseek-flash', override: { name: 'Flash' } },
    ], errorsOf);
    expect((models(dir).providers['deepseek']!['models'] as { id: string }[]).map((m) => m.id)).toEqual(['a-model', 'b-model']);
    expect(models(dir).providers['deepseek']!['modelOverrides']).toEqual({ 'deepseek-flash': { name: 'Flash' } });
  });

  it.each([
    ['an empty id', { kind: 'saveExtra', model: { id: '' } }, 'id'],
    ['a listed id', { kind: 'saveExtra', model: { id: 'deepseek-flash' } }, 'id'],
    ['a gateway with a password', { kind: 'setRoute', baseUrl: 'https://me:pw@gw.corp.example/v1' }, 'baseUrl'],
    ['a gateway with a query', { kind: 'setRoute', baseUrl: 'https://gw.corp.example/v1?token=x' }, 'baseUrl'],
    ['a non-http gateway', { kind: 'setRoute', baseUrl: 'file:///etc/passwd' }, 'baseUrl'],
  ] as const)('refuses %s at write and leaves models.json untouched', async (_label, change, field) => {
    const dir = agentDir(COMMENTED);
    const errors = await refusedWith(changeOn(store(dir), 'deepseek', change as BuiltinModelsChange));
    expect(errors.map((e) => e.field)).toEqual([field]);
    expect(modelsText(dir)).toBe(COMMENTED);
  });

  it('refuses a route on a provider that takes none, writing nothing', async () => {
    const dir = agentDir(COMMENTED);
    const errors = await refusedWith(changeOn(store(dir), 'github-copilot', { kind: 'setRoute', baseUrl: GATEWAY }, { supports: { extras: true, overrides: true, route: false }, listedIds: new Set() }));
    expect(errors).toHaveLength(1);
    expect(errors[0]!.field).toBeUndefined();
    expect(modelsText(dir)).toBe(COMMENTED);
  });

  it('saves and resets an override of a listed model through modelOverrides', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    await changeOn(s, 'deepseek', { kind: 'saveOverride', modelId: 'deepseek-v4-pro', override: { contextWindow: 64000, name: 'DS Pro' } });
    expect(models(dir).providers['deepseek']!['modelOverrides']).toEqual({ 'deepseek-v4-pro': { contextWindow: 64000, name: 'DS Pro' } });
    expect(snapshot(dir).providers['deepseek']!['modelOverrides']).toEqual({ 'deepseek-v4-pro': { contextWindow: 64000, name: 'DS Pro' } });
    await changeOn(s, 'deepseek', { kind: 'resetOverride', modelId: 'deepseek-v4-pro' });
    expect((models(dir).providers['deepseek']?.['modelOverrides'] as Record<string, unknown> | undefined)?.['deepseek-v4-pro']).toBeUndefined();
    expect((snapshot(dir).providers['deepseek']?.['modelOverrides'] as Record<string, unknown> | undefined)?.['deepseek-v4-pro']).toBeUndefined();
    expect(modelsText(dir)).toContain('/* a local server */');
  });

  it('keeps what the extra and change forms do not edit, and a reset takes back only the form\'s fields', async () => {
    const tiers = [{ inputTokensAbove: 200_000, input: 2, output: 4, cacheRead: 0, cacheWrite: 0 }];
    const extra = { id: 'ds-x', name: 'X', inputLimits: { maxRequestBytes: 1000 }, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, tiers }, 'x-note': 'mine' };
    const kept = { cost: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 }, compat: { supportsStore: false }, headers: { 'X-Team': 'a' } };
    const dir = agentDir(JSON.stringify({ providers: { deepseek: { models: [extra], modelOverrides: { 'deepseek-v4-pro': { contextWindow: 64000, ...kept } } } } }, null, 2));
    const s = store(dir);

    await changeOn(s, 'deepseek', { kind: 'saveExtra', model: { id: 'ds-x', name: 'X2', cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }, previousId: 'ds-x' });
    expect(models(dir).providers['deepseek']!['models']).toEqual([{ ...extra, name: 'X2' }]);

    await changeOn(s, 'deepseek', { kind: 'saveOverride', modelId: 'deepseek-v4-pro', override: { name: 'DS Pro' } });
    expect(models(dir).providers['deepseek']!['modelOverrides']).toEqual({ 'deepseek-v4-pro': { ...kept, name: 'DS Pro' } });

    await changeOn(s, 'deepseek', { kind: 'resetOverride', modelId: 'deepseek-v4-pro' });
    expect(models(dir).providers['deepseek']!['modelOverrides']).toEqual({ 'deepseek-v4-pro': kept });
  });

  // pi reads `$NAME` and a leading `!` in a header value; the extra's page shows the text pi reads and sends it back as shown.
  it('keeps an extra\'s header values as written across saves of what its page shows', async () => {
    const headers = { 'X-Env': '$TOKEN', 'X-Lit': 'a$$b', 'X-Cmd': '!op read x' };
    const dir = agentDir(JSON.stringify({ providers: { deepseek: { models: [{ id: 'ds-x', headers }] } } }, null, 2));
    const s = store(dir);
    const shown = (applied: UserModelsApplied) => builtinProvidersState(applied, { catalog: DEFAULT_MODELS, baseModel, piModel: () => undefined, credential: () => ({ message: 'DeepSeek API key' }), apiBases: () => undefined })
      .find((entry) => entry.provider === 'deepseek')!.extras[0]!.definition;
    let applied = await s.applyModelsFile();
    for (let save = 0; save < 2; save++) {
      applied = await changeOn(s, 'deepseek', { kind: 'saveExtra', model: shown(applied), previousId: 'ds-x' });
      expect((models(dir).providers['deepseek']!['models'] as { headers: unknown }[])[0]!.headers).toEqual(headers);
    }
  });

  it('routes a provider through a gateway and stops, keeping its other entries and the comments', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    await changeOn(s, 'deepseek', { kind: 'saveExtra', model: { id: 'a-model' } });
    const routed = await changeOn(s, 'deepseek', { kind: 'setRoute', baseUrl: GATEWAY });
    expect(models(dir).providers['deepseek']!['baseUrl']).toBe(GATEWAY);
    expect(snapshot(dir).providers['deepseek']!['baseUrl']).toBe(GATEWAY);
    expect(routed.config.providers['deepseek']!['baseUrl']).toBe(GATEWAY);

    const stopped = await changeOn(s, 'deepseek', { kind: 'stopRouting' });
    expect(models(dir).providers['deepseek']).not.toHaveProperty('baseUrl');
    expect(snapshot(dir).providers['deepseek']).not.toHaveProperty('baseUrl');
    expect(stopped.config.providers['deepseek']).not.toHaveProperty('baseUrl');
    expect((models(dir).providers['deepseek']!['models'] as { id: string }[]).map((m) => m.id)).toEqual(['a-model']);
    expect(modelsText(dir)).toContain('// keep me');
  });
});

// pi's own addresses of the providers these tests touch; OpenRouter has no Damocles catalog entry
const DIRECT: Readonly<Record<string, string>> = { deepseek: 'https://api.deepseek.com', openrouter: 'https://openrouter.ai/api/v1', stepfun: 'https://api.stepfun.ai/step_plan' };

function model(provider: string, id: string, name: string, baseUrl: string, contextWindow: number): Model<Api> {
  return { id, name, api: 'openai-completions', provider, baseUrl, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens: 8192 } as Model<Api>;
}

/** pi's catalog model before any models.json layer: DeepSeek's listed models at DeepSeek's own address. */
function baseModel(provider: string, id: string): Model<Api> | undefined {
  return provider === 'deepseek' && LISTED.has(id) ? model(provider, id, id, DIRECT['deepseek']!, 1_000_000) : undefined;
}

const builtinAddresses = (provider: string): ReadonlySet<string> => new Set(DIRECT[provider] === undefined ? [] : [DIRECT[provider]]);

// One unpriced extra under each billing kind: flat with every credential, flat by account, flat by key kind, per token.
const EXTRA_PER_PROVIDER = {
  stepfun: { models: [{ id: 'step-x' }] },
  'kimi-coding': { models: [{ id: 'kimi-next' }] },
  'github-copilot': { models: [{ id: 'copilot-next' }] },
  minimax: { models: [{ id: 'MiniMax-Next' }] },
  deepseek: { models: [{ id: 'ds-next' }] },
};

type Entry = { baseUrl?: string; models?: { id: string; name?: string; baseUrl?: string; contextWindow?: number }[]; modelOverrides?: Record<string, { baseUrl?: string }> };

/** pi's composed model once it loaded the snapshot: an extra or a listed model, at the model's own address, else the provider's. */
function piModel(applied: UserModelsApplied) {
  return (provider: string, id: string): Model<Api> | undefined => {
    const entry = applied.config.providers[provider] as Entry | undefined;
    const extra = entry?.models?.find((m) => m.id === id);
    const base = baseModel(provider, id);
    if (!extra && !base) return undefined;
    const baseUrl = extra?.baseUrl ?? entry?.modelOverrides?.[id]?.baseUrl ?? entry?.baseUrl ?? DIRECT[provider] ?? '';
    return model(provider, id, extra?.name ?? id, baseUrl, extra?.contextWindow ?? 128000);
  };
}

describe('what the pickers get', () => {
  const infos = (applied: UserModelsApplied) => builtinModelInfos(applied, { catalog: DEFAULT_MODELS, piModel: piModel(applied), builtinAddresses });
  const pro = (applied: UserModelsApplied) => infos(applied).catalog.find((m) => m.value === 'deepseek-v4-pro')!;

  it('publishes an override\'s context window and name, and the catalog\'s again after a reset', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    const original = DEFAULT_MODELS.find((m) => m.value === 'deepseek-v4-pro')!;
    const changed = await changeOn(s, 'deepseek', { kind: 'saveOverride', modelId: 'deepseek-v4-pro', override: { contextWindow: 64000, name: 'DS Pro' } });
    expect(pro(changed)).toMatchObject({ contextWindow: 64000, displayName: 'DS Pro' });
    expect(infos(changed).catalog.find((m) => m.value === 'deepseek-flash')?.contextWindow).toBe(DEFAULT_MODELS.find((m) => m.value === 'deepseek-flash')!.contextWindow);
    const reset = await changeOn(s, 'deepseek', { kind: 'resetOverride', modelId: 'deepseek-v4-pro' });
    expect(pro(reset)).toMatchObject({ contextWindow: original.contextWindow, displayName: original.displayName });
  });

  it('sets routedThrough to the gateway host:port on every model of a routed provider, its extras included, and only there', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    await changeOn(s, 'deepseek', { kind: 'saveExtra', model: { id: 'deepseek-v5-preview', name: 'V5 Preview' } });
    const routed = await changeOn(s, 'deepseek', { kind: 'setRoute', baseUrl: GATEWAY });
    const published = infos(routed);
    const deepseek = published.catalog.filter((m) => m.piProvider === 'deepseek');
    expect(deepseek.length).toBeGreaterThan(0);
    for (const model of deepseek) expect(model.routedThrough).toBe('gw.corp.example:8443');
    for (const model of published.catalog.filter((m) => m.piProvider !== 'deepseek')) expect(model.routedThrough).toBeUndefined();
    expect(published.extras).toEqual([expect.objectContaining({ value: 'deepseek/deepseek-v5-preview', displayName: 'V5 Preview', routedThrough: 'gw.corp.example:8443' })]);

    const stopped = await changeOn(s, 'deepseek', { kind: 'stopRouting' });
    for (const model of [...infos(stopped).catalog, ...infos(stopped).extras]) expect(model.routedThrough).toBeUndefined();
  });

  it('marks a routed OpenRouter extra, a provider Damocles lists no model of', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    const direct = await changeOn(s, 'openrouter', { kind: 'saveExtra', model: { id: 'acme/model-x', name: 'Model X' } });
    expect(infos(direct).extras).toEqual([expect.objectContaining({ value: 'openrouter/acme/model-x' })]);
    expect(infos(direct).extras[0]!.routedThrough).toBeUndefined();
    const routed = await changeOn(s, 'openrouter', { kind: 'setRoute', baseUrl: GATEWAY });
    expect(infos(routed).extras).toEqual([expect.objectContaining({ value: 'openrouter/acme/model-x', routedThrough: 'gw.corp.example:8443' })]);
  });

  it('marks a route typed into models.json by hand as routed too', async () => {
    const dir = agentDir(JSON.stringify({ providers: { deepseek: { baseUrl: 'http://10.0.0.5:4000' } } }, null, 2));
    const applied = await store(dir).applyModelsFile();
    expect(pro(applied).routedThrough).toBe('10.0.0.5:4000');
  });

  // Damocles' own StepFun provider supplies the API and address an extra composes with
  it('writes a StepFun extra as the model alone, refuses a listed id, and lists the extra as stepfun/<id>, routed with the provider', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    const stepfun = { supports: builtinAccountOf('stepfun')!.supports, listedIds: listedModelIds('stepfun', DEFAULT_MODELS) };
    expect(stepfun.supports).toEqual({ extras: true, overrides: true, route: true });
    const errors = await refusedWith(changeOn(s, 'stepfun', { kind: 'saveExtra', model: { id: 'step-5-preview' } }, stepfun));
    expect(fields(errors)).toEqual([['id', 'Use a model id Damocles does not list yet.']]);
    const added = await changeOn(s, 'stepfun', { kind: 'saveExtra', model: { id: 'step-x', reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: null, max: null } } }, stepfun);
    expect(models(dir).providers['stepfun']).toEqual({ models: [{ id: 'step-x', reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: null, max: null } }] });
    expect(infos(added).extras).toEqual([expect.objectContaining({ value: 'stepfun/step-x', piProvider: 'stepfun', piModelId: 'step-x' })]);
    const routed = await changeOn(s, 'stepfun', { kind: 'setRoute', baseUrl: GATEWAY }, stepfun);
    expect(infos(routed).extras[0]!.routedThrough).toBe('gw.corp.example:8443');
  });

  // the Unpriced mark says Damocles cannot estimate a dollar charge, which a flat plan never makes
  it('gives an extra its provider\'s catalog billing: flatFee where the catalog has it, and no Unpriced mark where every credential bills flat', async () => {
    const applied = await store(agentDir(JSON.stringify({ providers: EXTRA_PER_PROVIDER }))).applyModelsFile();
    const extras = infos(applied).extras;
    const billing = (value: string) => {
      const info = extras.find((m) => m.value === value);
      return info && { flatFee: info.flatFee, pricing: info.pricing };
    };
    expect(billing('stepfun/step-x')).toEqual({ flatFee: true, pricing: undefined });
    expect(billing('kimi-coding/kimi-next')).toEqual({ flatFee: true, pricing: undefined });
    // GitHub bills some accounts by tokens and a MiniMax key may bill per token, so the credential decides their mark
    expect(billing('github-copilot/copilot-next')).toEqual({ flatFee: true, pricing: 'unpriced' });
    expect(billing('minimax/MiniMax-Next')).toEqual({ flatFee: undefined, pricing: 'unpriced' });
    expect(billing('deepseek/ds-next')).toEqual({ flatFee: undefined, pricing: 'unpriced' });
  });

  it('leaves every extra\'s dollar billing as it was without the catalog billing fields, whatever the credential', async () => {
    const applied = await store(agentDir(JSON.stringify({ providers: EXTRA_PER_PROVIDER }))).applyModelsFile();
    const expected: Record<string, (tokenBilled: boolean, flatKey: boolean) => boolean> = {
      'stepfun/step-x': () => false,
      'kimi-coding/kimi-next': () => false,
      'github-copilot/copilot-next': (tokenBilled) => tokenBilled,
      'minimax/MiniMax-Next': (_tokenBilled, flatKey) => !flatKey,
      'deepseek/ds-next': () => true,
    };
    const extras = infos(applied).extras;
    expect(extras.map((m) => m.value).sort()).toEqual(Object.keys(expected).sort());
    for (const info of extras) {
      const { flatFee: _flatFee, ...bare } = { ...info, pricing: 'unpriced' as const };
      for (const tokenBilled of [false, true]) {
        for (const flatKey of [false, true]) {
          for (const claudeAuthMode of ['apikey', 'allowance']) {
            const deps = {
              modelValue: info.value,
              claudeAuthMode,
              openaiAuthStatus: { apiKey: false, chatgpt: false, codex: false },
              preferApiKey: false,
              flatFeeKeyProviders: new Set(flatKey ? ['minimax'] : []),
              tokenBilledProviders: new Set(tokenBilled ? ['github-copilot'] : []),
            };
            const billed = dollarBilled({ ...deps, modelInfo: info });
            expect([info.value, tokenBilled, flatKey, claudeAuthMode, billed]).toEqual([info.value, tokenBilled, flatKey, claudeAuthMode, dollarBilled({ ...deps, modelInfo: bare })]);
            expect([info.value, tokenBilled, flatKey, billed]).toEqual([info.value, tokenBilled, flatKey, expected[info.value]!(tokenBilled, flatKey)]);
          }
        }
      }
      // the catalog rule alone now agrees with the account rule wherever the account does not outrank it
      expect([info.value, isDollarBilled(info, info.piProvider!)]).toEqual([info.value, expected[info.value]!(false, false)]);
    }
  });

  it('marks only the model a hand-written model-level address sends elsewhere', async () => {
    const dir = agentDir(JSON.stringify({ providers: { deepseek: { modelOverrides: { 'deepseek-v4-pro': { baseUrl: 'http://10.0.0.9:7000/v1' } } } } }, null, 2));
    const published = infos(await store(dir).applyModelsFile());
    expect(published.catalog.find((m) => m.value === 'deepseek-v4-pro')?.routedThrough).toBe('10.0.0.9:7000');
    expect(published.catalog.find((m) => m.value === 'deepseek-flash')?.routedThrough).toBeUndefined();
  });
});

describe('the credential the gateway dialog names', () => {
  const NONE = { apiKey: false, chatgpt: false, codex: false };
  const inputs = (over: Partial<BuiltinCredentialInputs> = {}): BuiltinCredentialInputs => ({
    claudeMode: 'none',
    openai: NONE,
    preferOpenAIApiKey: false,
    externalKeySource: () => null,
    providerStatus: () => undefined,
    ...over,
  });

  it.each([
    ['anthropic', 'the Claude allowance', inputs({ claudeMode: 'allowance' }), 'Claude sign-in'],
    ['anthropic', 'extra usage', inputs({ claudeMode: 'extra' }), 'Claude sign-in'],
    ['anthropic', 'an API key', inputs({ claudeMode: 'apikey' }), 'Anthropic API key'],
    ['anthropic', 'an environment key', inputs({ externalKeySource: () => 'environment' }), 'Anthropic key from an environment variable'],
    ['anthropic', 'pi\'s configuration', inputs({ externalKeySource: () => 'piConfig' }), 'Anthropic key from pi\'s configuration'],
    ['anthropic', 'nothing found', inputs(), 'Anthropic credential'],
    ['openai', 'a key only', inputs({ openai: { ...NONE, apiKey: true } }), 'OpenAI API key'],
    ['openai', 'a ChatGPT sign-in only', inputs({ openai: { ...NONE, chatgpt: true } }), 'ChatGPT sign-in'],
    ['openai', 'both', inputs({ openai: { ...NONE, apiKey: true, chatgpt: true } }), 'ChatGPT sign-in'],
    ['openai', 'both under Prefer API key', inputs({ openai: { ...NONE, apiKey: true, chatgpt: true }, preferOpenAIApiKey: true }), 'OpenAI API key'],
    ['openai', 'the Codex grant only', inputs({ openai: { ...NONE, codex: true } }), 'Codex sign-in'],
    ['openai', 'the Codex grant and a key', inputs({ openai: { ...NONE, codex: true, apiKey: true } }), 'Codex sign-in'],
    ['openai', 'the Codex grant and a key under Prefer API key', inputs({ openai: { ...NONE, codex: true, apiKey: true }, preferOpenAIApiKey: true }), 'OpenAI API key'],
    ['openai', 'an environment key', inputs({ externalKeySource: () => 'environment' }), 'OpenAI key from an environment variable'],
    ['deepseek', 'a saved key', inputs({ providerStatus: () => ({ active: 'apiKey', external: null }) }), 'DeepSeek API key'],
    ['xai', 'a sign-in', inputs({ providerStatus: () => ({ active: 'signIn', external: null }) }), 'xAI sign-in'],
    ['deepseek', 'an environment key', inputs({ providerStatus: () => ({ active: 'external', external: 'environment' }) }), 'DeepSeek key from an environment variable'],
    ['minimax', 'pi\'s configuration', inputs({ providerStatus: () => ({ active: 'external', external: 'piConfig' }) }), 'MiniMax key from pi\'s configuration'],
    ['deepseek', 'none', inputs({ providerStatus: () => ({ active: 'none', external: null }) }), 'DeepSeek credential'],
    ['deepseek', 'no answer from the secret store', inputs(), 'DeepSeek credential'],
  ] as const)('%s with %s', (account, _label, given, expected) => {
    expect(englishText(builtinCredential(account, given))).toBe(expected);
  });
});

describe('the extras Settings shows', () => {
  it('masks a literal credential header and shows every other value as pi reads it', async () => {
    const headers = { Authorization: 'Bearer sk-extra', 'X-Api-Key': '$DS_KEY', 'X-Lit': 'a$$b' };
    const applied = await store(agentDir(JSON.stringify({ providers: { deepseek: { models: [{ id: 'ds-x', headers }] } } }))).applyModelsFile();
    const extra = builtinProvidersState(applied, { catalog: DEFAULT_MODELS, baseModel, piModel: () => undefined, credential: () => ({ message: 'DeepSeek API key' }), apiBases: () => undefined })
      .find((entry) => entry.provider === 'deepseek')!.extras[0]!;
    expect(extra.definition.headers).toEqual({ Authorization: '****', 'X-Api-Key': '$DS_KEY', 'X-Lit': 'a$b' });
    expect(JSON.stringify(extra)).not.toContain('sk-extra');
  });

  it('says which providers bill every credential flat, whose extras take no price', async () => {
    const applied = await store(agentDir(JSON.stringify({ providers: EXTRA_PER_PROVIDER }))).applyModelsFile();
    const builtins = builtinProvidersState(applied, { catalog: DEFAULT_MODELS, baseModel, piModel: () => undefined, credential: () => ({ message: 'key' }), apiBases: () => undefined });
    expect(builtins.filter((entry) => entry.flatFee === true).map((entry) => entry.provider)).toEqual(['stepfun', 'kimi-coding']);
  });

  // a hand-written name: Settings refuses these characters in a name it saves
  it('shows a hand-written name escaped, its form keeping it as written, and the picker escapes an override\'s name alike', async () => {
    const applied = await store(agentDir(JSON.stringify({ providers: { deepseek: {
      models: [{ id: 'ds-x', name: 'X\u202E\t' }],
      modelOverrides: { 'deepseek-v4-pro': { name: 'Pro\u200D' } },
    } } }))).applyModelsFile();
    const extra = builtinProvidersState(applied, { catalog: DEFAULT_MODELS, baseModel, piModel: () => undefined, credential: () => ({ message: 'DeepSeek API key' }), apiBases: () => undefined })
      .find((entry) => entry.provider === 'deepseek')!.extras[0]!;
    expect(extra.name).toBe('X\\u202e\\u0009');
    expect(extra.definition.name).toBe('X\u202E\t');
    const pro = builtinModelInfos(applied, { catalog: DEFAULT_MODELS, piModel: piModel(applied), builtinAddresses }).catalog.find((m) => m.value === 'deepseek-v4-pro')!;
    expect(pro.displayName).toBe('Pro\\u200d');
  });
});

describe('the route Settings shows', () => {
  const routeOf = (applied: UserModelsApplied) => builtinProvidersState(applied, {
    catalog: DEFAULT_MODELS,
    baseModel,
    piModel: piModel(applied),
    credential: () => ({ message: 'DeepSeek API key' }),
    apiBases: () => undefined,
  }).find((entry) => entry.provider === 'deepseek')?.route;

  it('reads a route Settings wrote as not hand-written, with its host:port', async () => {
    const dir = agentDir(COMMENTED);
    const routed = await changeOn(store(dir), 'deepseek', { kind: 'setRoute', baseUrl: GATEWAY });
    expect(routeOf(routed)).toEqual({ baseUrl: GATEWAY, hostPort: 'gw.corp.example:8443', handWritten: false });
  });

  it('reads a route typed into models.json, or one edited there after Settings wrote it, as hand-written', async () => {
    const hand = agentDir(JSON.stringify({ providers: { deepseek: { baseUrl: 'http://10.0.0.5:4000' } } }, null, 2));
    expect(routeOf(await store(hand).applyModelsFile())).toEqual({ baseUrl: 'http://10.0.0.5:4000', hostPort: '10.0.0.5:4000', handWritten: true });

    const dir = agentDir(COMMENTED);
    const s = store(dir);
    await changeOn(s, 'deepseek', { kind: 'setRoute', baseUrl: GATEWAY });
    const models = JSON.parse(fs.readFileSync(path.join(dir, 'models.applied.json'), 'utf8')) as { providers: Record<string, Record<string, unknown>> };
    models.providers['deepseek']!['baseUrl'] = 'https://gw.corp.example:9443/v1';
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(models, null, 2));
    expect(routeOf(await s.applyModelsFile())).toMatchObject({ hostPort: 'gw.corp.example:9443', handWritten: true });
  });

  it('shows no route once Settings stopped it', async () => {
    const dir = agentDir(COMMENTED);
    const s = store(dir);
    await changeOn(s, 'deepseek', { kind: 'setRoute', baseUrl: GATEWAY });
    expect(routeOf(await changeOn(s, 'deepseek', { kind: 'stopRouting' }))).toBeUndefined();
  });

  // a host's own list shows its file while its engine's snapshot drops built-in addresses
  const remoteStore = (dir: string) => new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS, remoteEngine: { builtinIds: () => new Set(['deepseek']) } });

  it('lists a host\'s own route and routed model from its file, which its engine\'s snapshot leaves out', async () => {
    const routeOnly = await remoteStore(agentDir(JSON.stringify({ providers: { deepseek: { baseUrl: 'http://127.0.0.1:18731/v1', apiKey: 'sk-host' } } }))).applyModelsFile();
    expect(routeOnly.config.providers['deepseek']).toEqual({ apiKey: 'sk-host' });
    expect(routeOf(routeOnly)).toEqual({ baseUrl: 'http://127.0.0.1:18731/v1', hostPort: '127.0.0.1:18731', handWritten: true });

    const bare = await remoteStore(agentDir(JSON.stringify({ providers: { deepseek: { baseUrl: 'http://127.0.0.1:18731/v1' } } }))).applyModelsFile();
    expect(bare.config.providers).not.toHaveProperty('deepseek');
    expect(routeOf(bare)).toMatchObject({ baseUrl: 'http://127.0.0.1:18731/v1' });

    const modelLevel = await remoteStore(agentDir(JSON.stringify({ providers: { deepseek: { models: [{ id: 'ds-x', baseUrl: 'http://10.0.0.5:4000/v1' }] } } }))).applyModelsFile();
    const deepseek = builtinProvidersState(modelLevel, { catalog: DEFAULT_MODELS, baseModel, piModel: piModel(modelLevel), credential: () => ({ message: 'DeepSeek API key' }), apiBases: () => undefined })
      .find((entry) => entry.provider === 'deepseek')!;
    expect(deepseek.extras.map((model) => model.id)).toEqual(['ds-x']);
    expect(deepseek.route).toBeUndefined();
  });

  it('sets and stops a host\'s own route in its file, shown as Settings wrote it', async () => {
    const dir = agentDir(JSON.stringify({ providers: { deepseek: { baseUrl: 'http://127.0.0.1:18731/v1', apiKey: 'sk-host' } } }));
    const s = remoteStore(dir);
    const routed = await changeOn(s, 'deepseek', { kind: 'setRoute', baseUrl: GATEWAY });
    expect(models(dir).providers['deepseek']).toEqual({ baseUrl: GATEWAY, apiKey: 'sk-host' });
    expect(routed.config.providers['deepseek']).toEqual({ apiKey: 'sk-host' });
    expect(routeOf(routed)).toEqual({ baseUrl: GATEWAY, hostPort: 'gw.corp.example:8443', handWritten: false });
    const stopped = await changeOn(s, 'deepseek', { kind: 'stopRouting' });
    expect(models(dir).providers['deepseek']).toEqual({ apiKey: 'sk-host' });
    expect(routeOf(stopped)).toBeUndefined();
  });

  it('lists pi\'s address of each API a route sends elsewhere, the main one first, only for a provider that has one', () => {
    const state = (bases: BuiltinApiBases | undefined) => builtinProvidersState({ config: { providers: {} }, sidecar: { providers: {}, shown: {}, routes: {} }, providerErrors: new Map(), stale: [], changed: false } as UserModelsApplied, {
      catalog: DEFAULT_MODELS,
      baseModel,
      piModel: () => undefined,
      credential: () => ({ message: 'OpenRouter API key' }),
      apiBases: (provider) => (provider === 'openrouter' ? bases : undefined),
    }).find((entry) => entry.provider === 'openrouter')?.apiAddresses;
    expect(state(OPENROUTER)).toEqual([
      { api: 'openai-completions', name: 'OpenAI Chat Completions', baseUrl: 'https://openrouter.ai/api/v1' },
      { api: 'anthropic-messages', name: 'Anthropic Messages', baseUrl: 'https://openrouter.ai/api' },
    ]);
    expect(state(builtinApiBases([{ api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1' }]))).toBeUndefined();
  });
});

// pi's catalog addresses OpenRouter's chat APIs at two paths of one origin
const OPENROUTER = builtinApiBases([
  { api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1' },
  { api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1' },
  { api: 'anthropic-messages', baseUrl: 'https://openrouter.ai/api' },
]);
const openRouterAddresses = (provider: string): ReadonlySet<string> => new Set(provider === 'openrouter' ? ['https://openrouter.ai/api/v1', 'https://openrouter.ai/api'] : []);

describe('where a gateway route sends each API of a provider', () => {
  it.each([
    ['the main API', 'https://gw.example.com/v1', 'https://openrouter.ai/api/v1', 'https://gw.example.com/v1'],
    ['an API one segment up', 'https://gw.example.com/openrouter/api/v1', 'https://openrouter.ai/api', 'https://gw.example.com/openrouter/api'],
    ['an API one segment up, trailing slash', 'https://gw.example.com/x/v1/', 'https://openrouter.ai/api', 'https://gw.example.com/x'],
    ['an API at the gateway\'s root', 'https://gw.example.com:8443/v1', 'https://openrouter.ai/api', 'https://gw.example.com:8443'],
    ['a gateway that does not end with the main path', 'http://127.0.0.1:4000', 'https://openrouter.ai/api', 'http://127.0.0.1:4000'],
    ['a gateway ending with another segment', 'https://gw.example.com/v2', 'https://openrouter.ai/api', 'https://gw.example.com/v2'],
    ['an API on another origin', 'https://gw.example.com/v1', 'https://other.example.com/api', 'https://gw.example.com/v1'],
  ])('%s', (_label, gateway, apiBase, expected) => {
    expect(gatewayAddress(gateway, 'https://openrouter.ai/api/v1', apiBase)).toBe(expected);
  });

  it('swaps a main path for an API path below their common part', () => {
    expect(gatewayAddress('https://gw.example.com/p/v1', 'https://x.example.com/v1', 'https://x.example.com/anthropic')).toBe('https://gw.example.com/p/anthropic');
  });

  it('sends each OpenRouter API of a Settings route to the path a gateway serves it at, where pi alone sends both to one address', async () => {
    const dir = agentDir(COMMENTED);
    const applied = await changeOn(store(dir), 'openrouter', { kind: 'setRoute', baseUrl: 'https://gw.example.com/openrouter/api/v1' });
    const runtime = await ModelRuntime.create({ authPath: path.join(dir, 'auth.json'), modelsPath: path.join(dir, 'models.applied.json'), refreshOnCreate: false });
    const anthropicApi = runtime.getModels('openrouter').find((candidate) => candidate.api === 'anthropic-messages')!;
    const completionsApi = runtime.getModels('openrouter').find((candidate) => candidate.api === 'openai-completions')!;
    // pi composes the provider-level address onto every model, so its Anthropic path would land below the chat one
    expect(anthropicApi.baseUrl).toBe('https://gw.example.com/openrouter/api/v1');
    const sent: string[] = [];
    const fetch = (async (url: string | URL | Request) => {
      sent.push(url instanceof Request ? url.url : String(url));
      return new Response('{}', { status: 500 });
    }) as typeof globalThis.fetch;
    routeRequests(runtime, localBuiltinRoute(() => applied, (provider) => (provider === 'openrouter' ? OPENROUTER : undefined), openRouterAddresses));
    const ask = (target: Model<Api>) => runtime.streamSimple(target, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { apiKey: 'sk-or', fetch, maxRetries: 0 } as never).result();
    await ask(anthropicApi);
    await ask(completionsApi);
    expect(sent).toEqual(['https://gw.example.com/openrouter/api/v1/messages?beta=true', 'https://gw.example.com/openrouter/api/v1/chat/completions']);
  }, 60_000);

  // An open chat keeps the model it was composed with, at the route it then had.
  it('keeps each API in its place for a model composed before the route changed, and leaves pi\'s own and hand-written addresses alone', () => {
    let applied: UserModelsApplied = { config: { providers: { openrouter: { baseUrl: 'https://gw2.example.com/openrouter/api/v1', models: [{ id: 'own', baseUrl: 'https://own.example.com/api' }] } } }, sidecar: undefined, providerErrors: new Map(), stale: [], changed: false };
    const route = localBuiltinRoute(() => applied, () => OPENROUTER, openRouterAddresses);
    const at = (baseUrl: string, api = 'anthropic-messages') => route({ provider: 'openrouter', api, baseUrl })?.baseUrl;
    expect(at('https://gw.example.com/openrouter/api/v1')).toBe('https://gw.example.com/openrouter/api');
    expect(at('https://gw2.example.com/openrouter/api/v1')).toBe('https://gw2.example.com/openrouter/api');
    expect(at('https://gw.example.com/openrouter/api/v1', 'openai-completions')).toBeUndefined();
    expect(at('https://openrouter.ai/api')).toBeUndefined();
    expect(at('https://own.example.com/api')).toBeUndefined();
    applied = { ...applied, config: { providers: {} } };
    expect(at('https://gw.example.com/openrouter/api/v1')).toBe('https://gw.example.com/openrouter/api');
  });
});
