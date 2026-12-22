import type { Api, Model } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { LocalizedError, type LocalizedText } from '../../../shared/localized-text';
import { MODEL_VENDOR_NAMES, catalogEntryOfPiModel, modelVendor } from '../../../shared/model-vendor';
import { SETTINGS_ACCOUNT_IDS, type ExternalKeySource, type ProviderCredentialActive, type SettingsAccountId } from '../../../shared/settings-sections';
import type { ModelInfo } from '../../../shared/types/settings';
import {
  gatewayAddress,
  type BuiltinListedModel,
  type BuiltinModelOverride,
  type BuiltinModelsChange,
  type BuiltinProviderModels,
  type UserModelDefinitionModel,
  type UserModelFieldError,
  type UserModelRowModel,
} from '../../../shared/user-models';
import { l } from '../../l10n';
import { openaiResolvesToCodex, openaiRuntimeKeyWanted, type OpenAIAuthStatus } from '../openai-auth';
import type { ClaudeAuthMode } from '../subscription';
import { headerValueForView, own, type UserModelsApplied } from './definitions-store';
import { escapeControlText, hasControlOrBidi, hostPortOf } from './endpoint-executor';
import { userModelEffortLevels, userModelInfo } from './model-info';
import { apiDisplayName, builtinRequestOf, routedImageApi, ROUTED_APIS } from './route';
import { baseUrlRefusal } from './validate';
import { SHOWN_ACCOUNT_PROVIDERS } from './pi-providers';
import { providerAlwaysBillsFlat, providerBillsFlat } from '../provider-defs';

export interface BuiltinSupports {
  extras: boolean;
  overrides: boolean;
  route: boolean;
}

export interface BuiltinAccount {
  account: SettingsAccountId;
  /** The pi provider id its models.json entries are written under. */
  provider: string;
  providerName: string;
  supports: BuiltinSupports;
}

/**
 * What pi honors per account (docs/custom-models.md "Built-in providers"): GitHub Copilot's sign-in sets the base URL of every
 * request, and TypeSafe serves classifiers only, so its page holds only the shown selection.
 */
function supportsOf(account: SettingsAccountId): BuiltinSupports {
  if (account === 'typesafe') return { extras: false, overrides: false, route: false };
  if (account === 'github-copilot') return { extras: true, overrides: true, route: false };
  return { extras: true, overrides: true, route: true };
}

/** Every account's built-in pi provider, which takes extra models, model changes and a gateway route where `supports` says so, in account order. */
export const BUILTIN_ACCOUNTS: readonly BuiltinAccount[] = SETTINGS_ACCOUNT_IDS.map((account): BuiltinAccount => ({ account, provider: account, providerName: MODEL_VENDOR_NAMES[account], supports: supportsOf(account) }));

export function builtinAccountOf(account: SettingsAccountId): BuiltinAccount | undefined {
  return BUILTIN_ACCOUNTS.find((entry) => entry.account === account);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** pi's model id of a catalog entry. */
function piIdOf(info: ModelInfo): string {
  return info.openaiModelId ?? info.piModelId ?? info.value;
}

/** The pi model ids Damocles' catalog lists for an account. */
export function listedModelIds(account: SettingsAccountId, catalog: readonly ModelInfo[]): Set<string> {
  return new Set(catalog.filter((info) => modelVendor(info) === account).map(piIdOf));
}

function overrideOf(value: unknown): BuiltinModelOverride | undefined {
  if (!isRecord(value)) return undefined;
  const override: BuiltinModelOverride = {};
  if (typeof value['name'] === 'string') override.name = value['name'];
  if (typeof value['contextWindow'] === 'number') override.contextWindow = value['contextWindow'];
  if (typeof value['maxTokens'] === 'number') override.maxTokens = value['maxTokens'];
  if (typeof value['reasoning'] === 'boolean') override.reasoning = value['reasoning'];
  if (isRecord(value['thinkingLevelMap'])) override.thinkingLevelMap = value['thinkingLevelMap'] as NonNullable<BuiltinModelOverride['thinkingLevelMap']>;
  if (Array.isArray(value['input'])) override.input = value['input'].filter((item): item is 'text' | 'image' => item === 'text' || item === 'image');
  return override;
}

/** The extra models of a built-in provider's models.json entry. */
export function extrasOf(provider: Record<string, unknown> | undefined): UserModelDefinitionModel[] {
  const models = Array.isArray(provider?.['models']) ? provider['models'] : [];
  return models.filter((model): model is UserModelDefinitionModel => isRecord(model) && typeof model['id'] === 'string');
}

/** An http(s) address as Settings shows it: no user name, password, query or fragment; undefined for any other. */
function shownAddress(baseUrl: string): { baseUrl: string; hostPort: string } | undefined {
  if (!URL.canParse(baseUrl.trim())) return undefined;
  const url = new URL(baseUrl.trim());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const clean = url.username === '' && url.password === '' && url.search === '' && url.hash === '' && !baseUrl.includes('?') && !baseUrl.includes('#');
  if (clean) return { baseUrl: baseUrl.trim(), hostPort: hostPortOf(url) };
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return { baseUrl: url.href, hostPort: hostPortOf(url) };
}

/**
 * The provider-level gateway of each routed built-in provider in the applied file, by provider id, with the address as written;
 * a remote engine's snapshot drops it, so its own list reads it from `builtinAddresses` of the same version.
 */
export function builtinRoutes(applied: UserModelsApplied | undefined): Map<string, { baseUrl: string; hostPort: string; written: string }> {
  const routes = new Map<string, { baseUrl: string; hostPort: string; written: string }>();
  if (!applied) return routes;
  for (const { provider, supports } of BUILTIN_ACCOUNTS) {
    const written = applied.builtinAddresses === undefined ? own(applied.config.providers, provider)?.['baseUrl'] : own(applied.builtinAddresses, provider)?.baseUrl;
    const shown = supports.route && typeof written === 'string' ? shownAddress(written) : undefined;
    if (shown && typeof written === 'string') routes.set(provider, { ...shown, written });
  }
  return routes;
}

/** The API most of a built-in provider's own models use, whose address a gateway route stands for. */
export function mainApiOf(models: readonly Pick<Model<Api>, 'api'>[]): string | undefined {
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.api, (counts.get(model.api) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** pi's own address of each API a built-in provider's models use, and its main API. */
export interface BuiltinApiBases {
  mainApi: string;
  bases: ReadonlyMap<string, string>;
}

/**
 * The addresses pi's catalog gives a built-in provider's chat models and its other models (images), per API the most common, the
 * main API the chat models'; undefined for a provider with no chat model.
 */
export function builtinApiBases(chat: readonly Pick<Model<Api>, 'api' | 'baseUrl'>[], other: readonly RoutedModel[] = []): BuiltinApiBases | undefined {
  const mainApi = mainApiOf(chat);
  if (mainApi === undefined) return undefined;
  const counts = new Map<string, Map<string, number>>();
  for (const { api, baseUrl } of [...chat, ...other]) {
    const byBase = counts.get(api) ?? new Map<string, number>();
    byBase.set(baseUrl, (byBase.get(baseUrl) ?? 0) + 1);
    counts.set(api, byBase);
  }
  const bases = new Map([...counts].map(([api, byBase]) => [api, [...byBase].sort((a, b) => b[1] - a[1])[0]![0]]));
  return { mainApi, bases };
}

/** Where a gateway route sends a request of `api`: an API pi addresses beside the main one keeps its place on the gateway. */
export function routedRequestAddress(gateway: string, bases: BuiltinApiBases | undefined, api: string): string {
  const main = bases?.bases.get(bases.mainApi);
  return main === undefined ? gateway : gatewayAddress(gateway, main, bases!.bases.get(api) ?? main);
}

/**
 * Where this computer serves a host's request on a built-in provider's gateway route, per routed API whose request names no
 * model (`builtinRoutedApi`): the address `pinnedBuiltinRoute` gives that API on the host, which also routes a host model of a
 * chat API outside pi's catalog. An image API only where pi's catalog has the provider's image models of it, since the host's
 * models.json adds no image model. Of APIs sharing a request, only the first: its address serves them all.
 */
export function servedBuiltinBases(gateway: string, bases: BuiltinApiBases): Record<string, string> {
  const served = new Map<string, string>();
  for (const api of ROUTED_APIS) {
    const request = builtinRequestOf(api);
    if (request === undefined || [...served.values()].includes(request) || (routedImageApi(api) && !bases.bases.has(api))) continue;
    served.set(api, request);
  }
  return Object.fromEntries([...served.keys()].map((api) => [api, routedRequestAddress(gateway, bases, api)]));
}

/** A request's address and transport in place of those pi composed; undefined leaves the request as it is. Throws a refusal. */
export type RequestRoute = (model: RoutedModel) => { baseUrl: string; fetch?: typeof fetch } | undefined;

/** What a route reads of a request's model, chat, image or classifier. */
export interface RoutedModel {
  provider: string;
  api: string;
  baseUrl: string;
}

/** The refusal of a request a route would send through another machine, whose API's stream that route cannot take. */
export function unroutedApiRefusal(api: string): LocalizedError {
  return new LocalizedError(l('{0} models can\'t be reached through another machine', apiDisplayName(api)), { cause: 'credential' });
}

/** Reads what the fetch a request goes through answers, never sending anything itself. */
export type FetchWrapper = (send: typeof fetch) => typeof fetch;

/** `generateImages` options `routeRequests` reads: `wrapFetch` wraps the fetch the request goes through, a route's transport or the global one. */
export interface RoutedImagesOptions {
  wrapFetch?: FetchWrapper;
}

/**
 * Every request pi's model runtime makes, whatever the provider or API, goes where `route` says: pi's public request methods
 * all take the model first, and each passes it to the provider after its auth (`prepareRequest`, pinned by
 * builtin-route-drift.test.ts). A routed transport reaches only the streams and image generation, which take `options.fetch`;
 * any other request a route would send through another machine is refused.
 */
export function routeRequests(runtime: ModelRuntime, route: RequestRoute): void {
  const streamed = <M extends RoutedModel, O>(model: M, options: O): [M, O] => {
    const to = route(model);
    if (to === undefined) return [model, options];
    return [{ ...model, baseUrl: to.baseUrl }, to.fetch === undefined ? options : ({ ...options, fetch: to.fetch } as O)];
  };
  const addressed = <M extends RoutedModel>(model: M): M => {
    const to = route(model);
    if (to?.fetch !== undefined) throw unroutedApiRefusal(model.api);
    return to === undefined ? model : { ...model, baseUrl: to.baseUrl };
  };
  const stream = runtime.stream.bind(runtime);
  const streamSimple = runtime.streamSimple.bind(runtime);
  const streamDeferred = runtime.streamDeferred.bind(runtime);
  const fetchDeferred = runtime.fetchDeferred.bind(runtime);
  const cancelDeferred = runtime.cancelDeferred.bind(runtime);
  const generateImages = runtime.generateImages.bind(runtime);
  const classify = runtime.classify.bind(runtime);
  runtime.stream = ((model, context, options) => {
    const [to, routed] = streamed(model, options);
    return stream(to, context, routed);
  }) as ModelRuntime['stream'];
  runtime.streamSimple = (model, context, options) => {
    const [to, routed] = streamed(model, options);
    return streamSimple(to, context, routed);
  };
  runtime.streamDeferred = (model, handle, options) => streamDeferred(addressed(model), handle, options);
  runtime.fetchDeferred = (model, handle, options) => fetchDeferred(addressed(model), handle, options);
  runtime.cancelDeferred = (model, handle, options) => cancelDeferred(addressed(model), handle, options);
  runtime.generateImages = (model, context, options?: Parameters<ModelRuntime['generateImages']>[2] & RoutedImagesOptions) => {
    const [to, routed] = streamed(model, options);
    if (routed?.wrapFetch === undefined) return generateImages(to, context, routed);
    const { wrapFetch, ...rest } = routed;
    return generateImages(to, context, { ...rest, fetch: wrapFetch(rest.fetch ?? globalThis.fetch) });
  };
  runtime.classify = (model, context, options) => classify(addressed(model), context, options);
}

/** The model-level addresses models.json writes under a built-in provider, in its extras and its model changes. */
function modelLevelAddresses(applied: UserModelsApplied | undefined, provider: string): Set<string> {
  const entry = applied === undefined ? undefined : own(applied.config.providers, provider);
  const overrides = isRecord(entry?.['modelOverrides']) ? Object.values(entry['modelOverrides']) : [];
  const models = Array.isArray(entry?.['models']) ? (entry['models'] as unknown[]) : [];
  return new Set([...models, ...overrides].flatMap((model) => (isRecord(model) && typeof model['baseUrl'] === 'string' ? [model['baseUrl']] : [])));
}

/**
 * This computer's route of a built-in provider, as pi composes a provider-level `baseUrl` for every model: a model pi addresses
 * at neither one of its own catalog addresses nor a model-level address of models.json went to a gateway, the route now or the
 * one an open chat's model was composed with, and goes to that gateway's address of its own API (`routedRequestAddress`).
 */
export function localBuiltinRoute(
  applied: () => UserModelsApplied | undefined,
  basesOf: (provider: string) => BuiltinApiBases | undefined,
  catalogAddresses: (provider: string) => ReadonlySet<string>,
): RequestRoute {
  return (model) => {
    if (BUILTIN_ACCOUNTS.find((builtin) => builtin.provider === model.provider)?.supports.route !== true) return undefined;
    const catalog = catalogAddresses(model.provider);
    if (catalog.size === 0 || catalog.has(model.baseUrl) || modelLevelAddresses(applied(), model.provider).has(model.baseUrl)) return undefined;
    const baseUrl = routedRequestAddress(model.baseUrl, basesOf(model.provider), model.api);
    return baseUrl === model.baseUrl ? undefined : { baseUrl };
  };
}

/** The ModelInfo fields that put a built-in extra in its account's picker group, as its catalog models are. */
function vendorFields(account: SettingsAccountId, id: string): Partial<ModelInfo> {
  if (account === 'anthropic') return {};
  if (account === 'openai') return { backend: 'openai', openaiModelId: id };
  return account === 'typesafe' ? {} : { piProvider: account, piModelId: id };
}

/**
 * The billing fields of a built-in extra, as its provider's catalog models carry them: `flatFee` where the provider bills flat,
 * and its pricing only where a credential can bill it dollars, which `markUnpricedSpend` reads.
 */
function billingFields(provider: string, pricing: ModelInfo['pricing']): Partial<ModelInfo> {
  if (providerAlwaysBillsFlat(provider)) return { flatFee: true };
  return { ...(providerBillsFlat(provider) ? { flatFee: true } : {}), ...(pricing !== undefined ? { pricing } : {}) };
}

export interface BuiltinModelInfosInputs {
  catalog: readonly ModelInfo[];
  /** pi's composed model, models.json applied. */
  piModel: (provider: string, modelId: string) => Model<Api> | undefined;
  /** The addresses pi's own catalog gives a built-in provider's models, before any models.json layer. */
  builtinAddresses: (provider: string) => ReadonlySet<string>;
}

/**
 * The picker's view of built-in providers' extras, changes and routes: the catalog with each override's name and context window, each built-in extra pi
 * holds (valued `<provider>/<id>` unless the catalog lists it), and on every model whose composed address is not pi's own the
 * gateway it goes to, whether the route is provider-level or a hand-written model's.
 */
export function builtinModelInfos(applied: UserModelsApplied | undefined, inputs: BuiltinModelInfosInputs): { catalog: ModelInfo[]; extras: ModelInfo[] } {
  // a provider whose credential sets the address of every request (GitHub Copilot's sign-in) is never routed through models.json
  const gatewayOf = (builtin: BuiltinAccount, model: Model<Api> | undefined): string | undefined => {
    if (!builtin.supports.route || !model) return undefined;
    const own = inputs.builtinAddresses(builtin.provider);
    return own.size === 0 || own.has(model.baseUrl) ? undefined : shownAddress(model.baseUrl)?.hostPort;
  };
  const catalog = inputs.catalog.map((info): ModelInfo => {
    const builtin = builtinAccountOf(modelVendor(info));
    if (!builtin || !applied) return info;
    const provider = own(applied.config.providers, builtin.provider);
    const override = builtin.supports.overrides && isRecord(provider?.['modelOverrides']) ? overrideOf(own(provider['modelOverrides'], piIdOf(info))) : undefined;
    const gateway = gatewayOf(builtin, inputs.piModel(builtin.provider, piIdOf(info)));
    if (!override && gateway === undefined) return info;
    return {
      ...info,
      ...(override?.name !== undefined ? { displayName: escapeControlText(override.name) } : {}),
      ...(override?.contextWindow !== undefined ? { contextWindow: override.contextWindow } : {}),
      ...(gateway !== undefined ? { routedThrough: gateway } : {}),
    };
  });
  const extras: ModelInfo[] = [];
  for (const builtin of BUILTIN_ACCOUNTS) {
    if (!applied || !builtin.supports.extras) continue;
    const { account, provider } = builtin;
    for (const definition of extrasOf(own(applied.config.providers, provider))) {
      const model = inputs.piModel(provider, definition.id);
      if (!model || catalogEntryOfPiModel(provider, definition.id)) continue;
      const { origin: _origin, pricing, ...info } = userModelInfo(model, { kind: 'piProvider', provider, providerName: MODEL_VENDOR_NAMES[account] });
      const gateway = gatewayOf(builtin, model);
      extras.push({ ...info, ...vendorFields(account, definition.id), ...billingFields(provider, pricing), ...(gateway !== undefined ? { routedThrough: gateway } : {}) });
    }
  }
  return { catalog, extras };
}

export interface BuiltinCredentialInputs {
  claudeMode: ClaudeAuthMode;
  openai: OpenAIAuthStatus;
  preferOpenAIApiKey: boolean;
  /** Where pi's credential for a provider comes from when Damocles did not apply it (`PiRuntime.externalKeySource`). */
  externalKeySource: (provider: string) => ExternalKeySource | null;
  /** A key provider's active credential (`providerAuthStatus`); undefined when the secret store did not answer. */
  providerStatus: (account: SettingsAccountId) => { active?: ProviderCredentialActive; external: ExternalKeySource | null } | undefined;
}

/** The credential pi sends with an account's requests now, as the gateway dialog names it after "your". */
export function builtinCredential(account: SettingsAccountId, inputs: BuiltinCredentialInputs): LocalizedText {
  const name = MODEL_VENDOR_NAMES[account];
  const external = (source: ExternalKeySource | null): LocalizedText => {
    if (source === 'environment') return l('{0} key from an environment variable', name);
    if (source === 'piConfig') return l("{0} key from pi's configuration", name);
    return l('{0} credential', name);
  };
  if (account === 'anthropic') {
    if (inputs.claudeMode === 'allowance' || inputs.claudeMode === 'extra') return l('Claude sign-in');
    return inputs.claudeMode === 'apikey' ? l('{0} API key', name) : external(inputs.externalKeySource(account));
  }
  if (account === 'openai') {
    const status = inputs.openai;
    // GPT requests go to `openai-codex` then, which a route never reaches (setRoute is refused)
    if (openaiResolvesToCodex(status, inputs.preferOpenAIApiKey)) return l('Codex sign-in');
    // the key Damocles applies as pi's runtime key wins over a ChatGPT grant only under "Prefer API key"
    if (openaiRuntimeKeyWanted(status, inputs.preferOpenAIApiKey)) return l('{0} API key', name);
    if (status.chatgpt) return l('ChatGPT sign-in');
    return status.apiKey ? l('{0} API key', name) : external(inputs.externalKeySource(account));
  }
  const status = inputs.providerStatus(account);
  switch (status?.active) {
    case 'apiKey': return l('{0} API key', name);
    case 'signIn': return l('{0} sign-in', name);
    case 'external': return external(status.external);
    default: return l('{0} credential', name);
  }
}

export interface BuiltinProvidersInputs {
  catalog: readonly ModelInfo[];
  /** pi's catalog model before any models.json layer. */
  baseModel: (provider: string, modelId: string) => Model<Api> | undefined;
  /** pi's composed model. */
  piModel: (provider: string, modelId: string) => Model<Api> | undefined;
  /** The credential pi sends with the account's requests now. */
  credential: (account: SettingsAccountId) => LocalizedText;
  /** pi's own address of each API the provider's models use. */
  apiBases: (provider: string) => BuiltinApiBases | undefined;
}

/** The main API's address, then each API pi addresses elsewhere, which a route sends to its own place; undefined when none is. */
function apiAddressesOf(bases: BuiltinApiBases | undefined): BuiltinProviderModels['apiAddresses'] {
  const main = bases?.bases.get(bases.mainApi);
  if (bases === undefined || main === undefined) return undefined;
  const elsewhere = [...bases.bases].filter(([, baseUrl]) => baseUrl !== main).sort(([a], [b]) => a.localeCompare(b));
  if (elsewhere.length === 0) return undefined;
  return [[bases.mainApi, main] as const, ...elsewhere].map(([api, baseUrl]) => ({ api, name: apiDisplayName(api), baseUrl }));
}

/** `UserModelsState.builtins`: each supporting account's extras, listed models, overrides and route from the snapshot. */
export function builtinProvidersState(applied: UserModelsApplied, inputs: BuiltinProvidersInputs): BuiltinProviderModels[] {
  const routes = builtinRoutes(applied);
  return BUILTIN_ACCOUNTS.map(({ account, provider, providerName, supports }): BuiltinProviderModels => {
    const entry = own(applied.config.providers, provider);
    const extras: UserModelRowModel[] = extrasOf(entry).map((definition) => {
      const model = inputs.piModel(provider, definition.id);
      const headers = definition.headers === undefined ? undefined : Object.fromEntries(Object.entries(definition.headers).map(([name, value]) => [name, headerValueForView(name, value)]));
      return {
        id: definition.id,
        value: catalogEntryOfPiModel(provider, definition.id)?.value ?? `${provider}/${definition.id}`,
        name: escapeControlText(definition.name || definition.id),
        definition: headers === undefined ? definition : { ...definition, headers },
        effortLevels: model ? userModelEffortLevels(model) : [],
      };
    });
    const listed: BuiltinListedModel[] = [];
    for (const info of inputs.catalog) {
      const id = piIdOf(info);
      if (modelVendor(info) !== account || listed.some((model) => model.id === id)) continue;
      const base = inputs.baseModel(provider, id);
      listed.push({
        id,
        name: base?.name ?? info.displayName,
        ...(base?.contextWindow !== undefined ? { contextWindow: base.contextWindow } : info.contextWindow !== undefined ? { contextWindow: info.contextWindow } : {}),
        ...(base?.maxTokens !== undefined ? { maxTokens: base.maxTokens } : {}),
        reasoning: base?.reasoning ?? info.supportsEffort === true,
        input: base ? [...base.input].filter((item): item is 'text' | 'image' => item === 'text' || item === 'image') : info.imageInput === false ? ['text'] : ['text', 'image'],
        effortLevels: base ? userModelEffortLevels(base) : [...(info.supportedEffortLevels ?? [])],
      });
    }
    const overrides = isRecord(entry?.['modelOverrides'])
      ? Object.entries(entry['modelOverrides']).flatMap(([modelId, value]) => {
          const override = overrideOf(value);
          return override ? [{ modelId, override }] : [];
        })
      : [];
    const route = routes.get(provider);
    const apiAddresses = supports.route ? apiAddressesOf(inputs.apiBases(provider)) : undefined;
    return {
      account,
      provider,
      providerName,
      supports,
      extras,
      listed,
      overrides,
      ...(route ? { route: { baseUrl: route.baseUrl, hostPort: route.hostPort, handWritten: (applied.sidecar === undefined ? undefined : own(applied.sidecar.routes, provider))?.baseUrl !== route.written } } : {}),
      ...(apiAddresses ? { apiAddresses } : {}),
      credential: inputs.credential(account),
      ...((SHOWN_ACCOUNT_PROVIDERS as readonly string[]).includes(account) ? { shownModels: true as const } : {}),
      ...(providerAlwaysBillsFlat(provider) ? { flatFee: true as const } : {}),
    };
  });
}

export interface BuiltinChangeContext {
  supports: BuiltinSupports;
  /** pi model ids the account lists in Damocles' catalog. */
  listedIds: ReadonlySet<string>;
  /** The extra model ids models.json holds under the provider now. */
  extraIds: ReadonlySet<string>;
}

function positiveNumberError(field: 'contextWindow' | 'maxTokens', value: number | undefined): UserModelFieldError[] {
  return value === undefined || (Number.isFinite(value) && value > 0) ? [] : [{ field, message: l('Enter a number above 0.') }];
}

/** Field errors of a built-in provider change, before anything is written. */
export function builtinChangeErrors(change: BuiltinModelsChange, context: BuiltinChangeContext): UserModelFieldError[] {
  const unsupported = [{ message: l('This provider does not support that change.') }];
  switch (change.kind) {
    case 'saveExtra': {
      if (!context.supports.extras) return unsupported;
      const id = change.model.id.trim();
      const errors: UserModelFieldError[] = [];
      if (id === '') errors.push({ field: 'id', message: l('Enter a model id.') });
      else if (hasControlOrBidi(id)) errors.push({ field: 'id', message: l('A model id cannot contain control or text direction characters.') });
      else if (context.listedIds.has(id)) errors.push({ field: 'id', message: l('Use a model id Damocles does not list yet.') });
      else if (id !== change.previousId && context.extraIds.has(id)) errors.push({ field: 'id', message: l('This model id is already in the list.') });
      if (change.previousId !== undefined && !context.extraIds.has(change.previousId)) errors.push({ field: 'id', message: l('This model is no longer in models.json.') });
      if (change.model.name !== undefined && hasControlOrBidi(change.model.name)) errors.push({ field: 'name', message: l('A name cannot contain control or text direction characters.') });
      return [...errors, ...positiveNumberError('contextWindow', change.model.contextWindow), ...positiveNumberError('maxTokens', change.model.maxTokens)];
    }
    case 'removeExtra':
      return context.supports.extras ? [] : unsupported;
    case 'saveOverride': {
      if (!context.supports.overrides) return unsupported;
      const errors: UserModelFieldError[] = [];
      if (!context.listedIds.has(change.modelId)) errors.push({ field: 'id', message: l('Choose a model Damocles lists.') });
      const name = change.override.name;
      if (name !== undefined && name.trim() === '') errors.push({ field: 'name', message: l('Enter a display name.') });
      else if (name !== undefined && hasControlOrBidi(name)) errors.push({ field: 'name', message: l('A name cannot contain control or text direction characters.') });
      return [...errors, ...positiveNumberError('contextWindow', change.override.contextWindow), ...positiveNumberError('maxTokens', change.override.maxTokens)];
    }
    case 'resetOverride':
      return context.supports.overrides ? [] : unsupported;
    case 'setRoute': {
      if (!context.supports.route) return unsupported;
      const refusal = baseUrlRefusal(change.baseUrl);
      return refusal ? [{ field: 'baseUrl', message: refusal }] : [];
    }
    case 'stopRouting':
      return context.supports.route ? [] : unsupported;
  }
}
