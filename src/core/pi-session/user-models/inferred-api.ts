import type { ModelsJson } from './validate';

/** pi's own chat models of a built-in provider, before any models.json layer; none for any other provider id. */
export type CatalogModels = (provider: string) => readonly { readonly id: string; readonly api: string }[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** `claude` for `anthropic/claude-opus-5.6`, `claude:batch` for its `:batch` variant; undefined where the last path segment starts with no letter. */
function familyOf(id: string): string | undefined {
  const [, family, variant = ''] = /^([a-z]+)[^:]*(:.*)?$/.exec(id.slice(id.lastIndexOf('/') + 1).toLowerCase()) ?? [];
  return family === undefined ? undefined : family + variant;
}

/** The API every catalog model of an id's family uses, for an id `catalog` lacks; undefined for a family it lacks or that uses several. */
function familyApis(catalog: ReturnType<CatalogModels>): (id: string) => string | undefined {
  const listed = new Set(catalog.map((model) => model.id));
  const byFamily = new Map<string, Set<string>>();
  for (const { id, api } of catalog) {
    const family = familyOf(id);
    if (family !== undefined) byFamily.set(family, (byFamily.get(family) ?? new Set()).add(api));
  }
  return (id) => {
    const family = listed.has(id) ? undefined : familyOf(id);
    const apis = family === undefined ? undefined : byFamily.get(family);
    return apis?.size === 1 ? [...apis][0] : undefined;
  };
}

/** `config` with `change` applied to each extra model of a built-in provider whose entry sets no API, given the API its family uses. */
function mapExtras(config: ModelsJson, catalogOf: CatalogModels, change: (model: Record<string, unknown>, api: string) => Record<string, unknown>): ModelsJson {
  const providers = Object.entries(config.providers).map(([id, provider]) => {
    const catalog = isRecord(provider) && provider['api'] === undefined && Array.isArray(provider['models']) ? catalogOf(id) : [];
    if (catalog.length === 0) return [id, provider] as const;
    const apiOf = familyApis(catalog);
    const models = (provider['models'] as unknown[]).map((model) => {
      // what an address of the model's own serves is not in pi's catalog
      const api = isRecord(model) && typeof model['id'] === 'string' && model['baseUrl'] === undefined ? apiOf(model['id']) : undefined;
      return api === undefined ? model : change(model as Record<string, unknown>, api);
    });
    return [id, { ...provider, models }] as const;
  });
  return { ...config, providers: Object.fromEntries(providers) };
}

/**
 * The config pi loads: each extra model of a built-in provider that names no API gets the one its family uses in pi's catalog,
 * where pi alone takes the provider's first `openai-completions` model as its pattern. docs/custom-models.md "The API of an extra model".
 */
export function withInferredApis(config: ModelsJson, catalogOf: CatalogModels): ModelsJson {
  return mapExtras(config, catalogOf, (model, api) => (model['api'] === undefined ? { ...model, api } : model));
}

/** A snapshot's config as models.json said it; an API the file wrote that equals the inferred one goes too, which changes nothing pi composes. */
export function withoutInferredApis(config: ModelsJson, catalogOf: CatalogModels): ModelsJson {
  return mapExtras(config, catalogOf, (model, api) => {
    if (model['api'] !== api) return model;
    const { api: _inferred, ...rest } = model;
    return rest;
  });
}
