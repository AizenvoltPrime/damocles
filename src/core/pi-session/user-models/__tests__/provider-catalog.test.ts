import { beforeAll, describe, expect, it } from 'vitest';
import type { Api, Model, Provider } from '@earendil-works/pi-ai';
import { PROVIDER_CATALOG_PAGE_MAX } from '../../../../shared/user-models';
import { loadPiAi } from '../../pi-loader';
import { providerCatalogPage, shownModelInfos, type PiProvidersRuntime, type ProviderCatalogRequest } from '../pi-providers';

beforeAll(async () => {
  if (!(await loadPiAi())) throw new Error('pi-ai failed to load');
}, 60_000);

const PROVIDER = 'bigcloud';
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// every third model is free; the rest priced, one by its cache-read price alone
function model(i: number): Model<Api> {
  const id = `model-${String(i).padStart(3, '0')}`;
  const cost = i % 3 === 0 ? ZERO : i === 1 ? { ...ZERO, cacheRead: 0.1 } : { input: i / 100, output: i / 50, cacheRead: 0, cacheWrite: 0 };
  return {
    id,
    name: i % 50 === 7 ? `Coder ${i}` : `Model ${i}`,
    provider: PROVIDER,
    api: 'openai-completions',
    baseUrl: 'https://big.example/v1',
    reasoning: i % 2 === 0,
    input: i % 4 === 0 ? ['text', 'image'] : ['text'],
    cost,
    contextWindow: 128_000,
    maxTokens: 8192,
  } as Model<Api>;
}

const MODELS = Array.from({ length: 400 }, (_, i) => model(i));
const request = (over: Partial<ProviderCatalogRequest> = {}): ProviderCatalogRequest => ({ query: '', filter: 'all', offset: 0, limit: 50, ...over });

function fakeRuntime(): PiProvidersRuntime {
  const provider = { id: PROVIDER, name: 'Big Cloud', auth: { apiKey: { name: 'Big Cloud API key' } } } as unknown as Provider;
  return {
    getProviders: () => [provider],
    getModels: (id?: string) => (id === PROVIDER ? MODELS : []),
    getModel: (id: string, modelId: string) => (id === PROVIDER ? MODELS.find((m) => m.id === modelId) : undefined),
  };
}

describe("a provider's catalog of 400 models", () => {
  it('pages in pi order, totals the matches and the whole provider, and seeds the saved selection', () => {
    const first = providerCatalogPage(PROVIDER, MODELS, request(), ['model-010']);
    expect(first.rows.map((row) => row.id)).toEqual(MODELS.slice(0, 50).map((m) => m.id));
    expect(first).toMatchObject({ total: 400, providerTotal: 400, shown: ['model-010'] });
    const third = providerCatalogPage(PROVIDER, MODELS, request({ offset: 100 }), []);
    expect(third.rows[0]!.id).toBe('model-100');
    const last = providerCatalogPage(PROVIDER, MODELS, request({ offset: 380 }), []);
    expect(last.rows).toHaveLength(20);
    expect(providerCatalogPage(PROVIDER, MODELS, request({ offset: 400 }), []).rows).toEqual([]);
  });

  it(`returns at most ${PROVIDER_CATALOG_PAGE_MAX} rows whatever limit is asked`, () => {
    expect(providerCatalogPage(PROVIDER, MODELS, request({ limit: 400 }), []).rows).toHaveLength(PROVIDER_CATALOG_PAGE_MAX);
  });

  it('filters Free as every cost zero and Priced as any cost non-zero, a cache price included', () => {
    const free = providerCatalogPage(PROVIDER, MODELS, request({ filter: 'free', limit: 100 }), []);
    expect(free.total).toBe(134);
    expect(free.rows.every((row) => row.price === undefined)).toBe(true);
    const priced = providerCatalogPage(PROVIDER, MODELS, request({ filter: 'priced', limit: 100 }), []);
    expect(priced.total).toBe(266);
    expect(priced.rows[0]).toMatchObject({ id: 'model-001', price: { input: 0, output: 0 } });
    expect(priced.rows[1]).toMatchObject({ id: 'model-002', price: { input: 0.02, output: 0.04 } });
  });

  it('matches the query against id or name, ignoring case, within the filter', () => {
    const byName = providerCatalogPage(PROVIDER, MODELS, request({ query: '  cODER ' }), []);
    expect(byName.rows.map((row) => row.name)).toEqual(['Coder 7', 'Coder 57', 'Coder 107', 'Coder 157', 'Coder 207', 'Coder 257', 'Coder 307', 'Coder 357']);
    expect(byName.total).toBe(8);
    expect(providerCatalogPage(PROVIDER, MODELS, request({ query: 'MODEL-39' }), []).rows.map((row) => row.id)).toEqual(Array.from({ length: 10 }, (_, i) => `model-39${i}`));
    expect(providerCatalogPage(PROVIDER, MODELS, request({ query: 'coder', filter: 'free' }), []).total).toBe(3);
  });

  it("filters Selected by the page's ticks, else by the saved selection", () => {
    const ticked = providerCatalogPage(PROVIDER, MODELS, request({ filter: 'selected', selected: ['model-399', 'model-005'] }), ['model-001']);
    expect(ticked.rows.map((row) => row.id)).toEqual(['model-005', 'model-399']);
    expect(providerCatalogPage(PROVIDER, MODELS, request({ filter: 'selected' }), ['model-001']).rows.map((row) => row.id)).toEqual(['model-001']);
  });

  it('describes each row by its context window and capabilities', () => {
    expect(providerCatalogPage(PROVIDER, MODELS, request({ limit: 2 }), []).rows).toEqual([
      { id: 'model-000', value: 'bigcloud/model-000', name: 'Model 0', contextWindow: 128_000, capabilities: { vision: true, thinking: true } },
      { id: 'model-001', value: 'bigcloud/model-001', name: 'Model 1', contextWindow: 128_000, price: { input: 0, output: 0 }, capabilities: { vision: false, thinking: false } },
    ]);
  });

  it('puts only the saved selection in the model list, never the rest of the catalog', () => {
    const infos = shownModelInfos(fakeRuntime(), new Set([PROVIDER]), { [PROVIDER]: ['model-003', 'model-200', 'gone'] });
    expect(infos.map((info) => info.value)).toEqual(['bigcloud/model-003', 'bigcloud/model-200']);
    expect(infos.map((info) => info.pricing)).toEqual(['unpriced', 'priced']);
    expect(shownModelInfos(fakeRuntime(), new Set([PROVIDER]), {})).toEqual([]);
  });
});
