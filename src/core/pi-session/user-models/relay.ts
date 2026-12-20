// User models in a remote chat (docs/custom-models.md "Your models in a chat on a host"): this computer builds the secret-free
// source main relays to each host, and answers the broker for a relayed id; a remote engine registers what its clients relay.
// docs/invariants.md "Agent auth store".
import { createHash } from 'node:crypto';
import type { Api } from '@earendil-works/pi-ai';
import type { ModelRuntime, ProviderConfig } from '@earendil-works/pi-coding-agent';
import type { Disposable } from '../../../platform/disposable';
import type { RemoteHost } from '../../../platform/remote-host';
import { endpointRefusal, type EndpointRelayCalls, type UserEndpointTarget } from '../../../shared/endpoint-relay';
import { LocalizedError, type LocalizedText } from '../../../shared/localized-text';
import { catalogEntryOfPiModel } from '../../../shared/model-vendor';
import { MAX_BROKER_ENV_VALUE_CHARS, MAX_RELAYED_JSON_DEPTH, MAX_RELAYED_TEXT_CHARS, RELAYED_MODEL_FIELDS, isRelayedTemplateVar, isTemplateVarSlot, placeOfItem, placeUnder, type BrokerAnswer, type ClientModels, type RelayedPlace } from '../../../shared/remote-user';
import { PROVIDER_ID_PATTERN } from '../../../shared/types/messages';
import type { ModelInfo } from '../../../shared/types/settings';
import { DEFAULT_CONTEXT_WINDOW } from '../../../shared/types/constants';
import {
  USER_MODEL_BOUNDS,
  isLoopbackEndpoint,
  type BuiltinModelOverride,
  type BuiltinModelsChange,
  type ClientModelVerdict,
  type ClientModelVerdicts,
  type ClientModelsSource,
  type ClientModelsSourceDefinition,
  type LocatedDefinition,
  type RelayedBuiltinEntry,
  type RelayedDefinition,
  type RouterModelKind,
  type UserModelDefinitionModel,
  type UserModelsState,
} from '../../../shared/user-models';
import { onPinMoved, onPinReleased, pinnedClients, runPin } from '../../client-snapshots';
import { l } from '../../l10n';
import { log } from '../../logger';
import { RELAYED_DIGEST_ENV, RELAYED_HEADER_ENV_PREFIX, relayedVersionChanged } from '../credential-broker';
import { ownRegistration } from '../package-registrations';
import { BUILTIN_ACCOUNTS, routedRequestAddress, unroutedApiRefusal, type BuiltinApiBases, type RequestRoute } from './builtin-models';
import { own, type BuiltinAddresses, type SidecarEntry, type UserModelsApplied } from './definitions-store';
import { routerKindForView, type ModelHost } from './model-info';
import { WITHHELD_PI_PROVIDERS } from '../provider-defs';
import { escapeControlText } from './endpoint-executor';
import { apiDisplayName, builtinRoutedApi, clientServesRoute, routedDefinition, routedFetch } from './route';
import { singleApiOf, userModelSecretKey, type ApiStreamSimple } from './sync';

export { RELAYED_HEADER_ENV_PREFIX };
// n is the header's index in `headerNames`, in its one decimal form; MAX_BROKER_ENV_VARS (16) bounds it to two digits
const RELAYED_HEADER_ENV = new RegExp(`^${RELAYED_HEADER_ENV_PREFIX}(0|[1-9]\\d?)$`);

// pi's compat keys whose objects merge key by key (provider-composer.js mergeCompat)
const NESTED_COMPAT_KEYS = ['openRouterRouting', 'vercelGatewayRouting', 'chatTemplateKwargs', 'chatTemplateArgs'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** JSON with every object's keys sorted, so equal values hash equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/**
 * Why a value must not cross: a string or key that pi would read as a command (`!`) or an environment reference (`$`), a string
 * past the wire's bound, or nesting past its depth; a chat template variable where pi reads one (`isTemplateVarSlot`) may.
 * Undefined when it may. `place`: where `value` stands, 'part' for a whole definition or built-in entry body.
 */
export function relayedValueRefusal(value: unknown, place: RelayedPlace = undefined, depth = 0): string | undefined {
  if (depth > MAX_RELAYED_JSON_DEPTH) return 'nested too deep';
  if (isTemplateVarSlot(place) && isRelayedTemplateVar(value)) return undefined;
  if (typeof value === 'string') {
    if (value.startsWith('!') || value.includes('$')) return 'a command or environment reference';
    return value.length > MAX_RELAYED_TEXT_CHARS ? 'a value too long' : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const refusal = relayedValueRefusal(item, placeOfItem(place), depth + 1);
      if (refusal) return refusal;
    }
    return undefined;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      const refusal = relayedValueRefusal(key, undefined, depth + 1) ?? relayedValueRefusal(item, placeUnder(place, key), depth + 1);
      if (refusal) return refusal;
    }
  }
  return undefined;
}

/** An http(s) address with a host and no user name, password or query; anything else is never relayed. */
export function relayableUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('?') || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '' && url.username === '' && url.password === '';
}

function mergeCompat(base: unknown, override: unknown): Record<string, unknown> | undefined {
  if (!isRecord(override)) return isRecord(base) ? { ...base } : undefined;
  const merged: Record<string, unknown> = { ...(isRecord(base) ? base : {}), ...override };
  for (const key of NESTED_COMPAT_KEYS) {
    const from = isRecord(base) ? base[key] : undefined;
    const to = override[key];
    if (isRecord(from) || isRecord(to)) merged[key] = { ...(isRecord(from) ? from : {}), ...(isRecord(to) ? to : {}) };
  }
  return merged;
}

/** A field of a model the wire would drop (clientModelsOf), which would make the host's model and the digest differ from what crosses. */
function unrelayedModelField(model: Record<string, unknown>): string | undefined {
  return Object.keys(model).find((field) => !RELAYED_MODEL_FIELDS.includes(field));
}

function headerNamesOf(provider: Record<string, unknown>, entry: SidecarEntry | undefined): string[] {
  const names: string[] = [];
  const add = (name: string): void => {
    if (!names.some((known) => known.toLowerCase() === name.toLowerCase())) names.push(name);
  };
  if (isRecord(provider['headers'])) for (const name of Object.keys(provider['headers'])) add(name);
  for (const name of entry?.secretHeaderNames ?? []) add(name);
  return names;
}

/** One user provider of the snapshot as it crosses, or why it does not. Every model carries every field, its provider's compat folded in. */
function relayedUserDefinition(id: string, provider: Record<string, unknown>, entry: SidecarEntry | undefined, stale: boolean): ClientModelsSourceDefinition | string {
  if (!PROVIDER_ID_PATTERN.test(id)) return 'an id that cannot cross';
  for (const field of Object.keys(provider)) {
    if (!['name', 'baseUrl', 'api', 'apiKey', 'headers', 'authHeader', 'compat', 'models'].includes(field)) return `the provider field ${field}`;
  }
  const baseUrl = provider['baseUrl'];
  if (!relayableUrl(baseUrl)) return 'a base URL that is not http(s) or holds a user name, password or query';
  const api = singleApiOf(provider);
  if (api === undefined || api === '') return 'models of several APIs';
  const headerNames = headerNamesOf(provider, entry);
  if (headerNames.length > USER_MODEL_BOUNDS.secretHeaders) return 'more than 16 headers';
  const raw = Array.isArray(provider['models']) ? provider['models'] : [];
  if (raw.length === 0) return 'no models';
  if (raw.length > USER_MODEL_BOUNDS.modelsPerProvider) return 'too many models';
  const models: UserModelDefinitionModel[] = [];
  for (const model of raw) {
    if (!isRecord(model) || typeof model['id'] !== 'string') return 'a malformed model';
    // a model's own headers hold values, and its own address could send the client's key elsewhere
    if (model['headers'] !== undefined) return 'model headers';
    if (model['baseUrl'] !== undefined) return 'a model address';
    const unknown = unrelayedModelField(model);
    if (unknown !== undefined) return `the model field ${unknown}`;
    const compat = mergeCompat(provider['compat'], model['compat']);
    const { compat: _compat, ...fields } = model;
    models.push({ ...(fields as unknown as UserModelDefinitionModel), ...(compat !== undefined && Object.keys(compat).length > 0 ? { compat } : {}) });
  }
  const name = typeof provider['name'] === 'string' && provider['name'] !== '' ? provider['name'] : id;
  const body: Omit<RelayedDefinition, 'route' | 'digest'> = {
    id,
    name,
    api,
    baseUrl,
    ...(typeof provider['authHeader'] === 'boolean' ? { authHeader: provider['authHeader'] } : {}),
    headerNames,
    models,
  };
  const refusal = relayedValueRefusal(body, 'part');
  if (refusal) return refusal;
  // a stale entry reads as pi-native, direct from the machine that holds the file
  const location = entry !== undefined && !stale ? entry.location : { kind: 'direct' as const };
  if (location.kind === 'unknown') return 'a location this version cannot read';
  const routerKinds = stale ? undefined : relayedRouterKinds(entry, models);
  // the kinds stay out of the digest: they are shown only, and the digest decides a host's registration and credential binding
  return { ...body, digest: digestOf(body), ...(routerKinds !== undefined ? { routerKinds } : {}), location, loopback: isLoopbackEndpoint(baseUrl) };
}

/** The kinds a router's entry gives the models that cross, each whose preset name may not cross left out. */
function relayedRouterKinds(entry: SidecarEntry | undefined, models: readonly UserModelDefinitionModel[]): Record<string, RouterModelKind> | undefined {
  if (entry?.routerKinds === undefined) return undefined;
  const kinds = models.flatMap((model) => {
    const kind = own(entry.routerKinds!, model.id);
    return kind !== undefined && relayedValueRefusal(kind) === undefined ? [[model.id, kind] as const] : [];
  });
  return kinds.length > 0 ? Object.fromEntries(kinds) : undefined;
}

/** A gateway route under a built-in provider as it crosses: the route only, never registered on a host. */
function relayedRoute(provider: string, providerName: string, api: string, baseUrl: string): ClientModelsSourceDefinition | string {
  if (!relayableUrl(baseUrl)) return 'a gateway that is not http(s) or holds a user name, password or query';
  const body: Omit<RelayedDefinition, 'route' | 'digest'> = { id: provider, name: providerName, api, headerNames: [], models: [], builtinBaseUrl: baseUrl };
  const refusal = relayedValueRefusal(body, 'part');
  if (refusal) return refusal;
  return { ...body, digest: digestOf(body), location: { kind: 'direct' }, loopback: isLoopbackEndpoint(baseUrl) };
}

/** A built-in provider's extra models and model changes as they cross, or why they do not. */
function relayedBuiltinEntry(provider: string, entry: Record<string, unknown>): RelayedBuiltinEntry | string | undefined {
  const raw = Array.isArray(entry['models']) ? entry['models'] : [];
  const overrides = isRecord(entry['modelOverrides']) ? entry['modelOverrides'] : {};
  if (raw.length === 0 && Object.keys(overrides).length === 0) return undefined;
  if (raw.length > USER_MODEL_BOUNDS.modelsPerProvider) return 'too many models';
  if (Object.keys(overrides).length > USER_MODEL_BOUNDS.modelsPerProvider) return 'too many model changes';
  const models: UserModelDefinitionModel[] = [];
  for (const model of raw) {
    if (!isRecord(model) || typeof model['id'] !== 'string') return 'a malformed model';
    if (model['headers'] !== undefined || model['baseUrl'] !== undefined) return 'model headers or a model address';
    const unknown = unrelayedModelField(model);
    if (unknown !== undefined) return `the model field ${unknown}`;
    models.push(model as unknown as UserModelDefinitionModel);
  }
  const modelOverrides: Record<string, Record<string, unknown>> = {};
  for (const [id, override] of Object.entries(overrides)) {
    if (!isRecord(override) || override['headers'] !== undefined || override['baseUrl'] !== undefined) return 'a model change with headers or an address';
    const unknown = unrelayedModelField(override);
    if (unknown !== undefined) return `the model change field ${unknown}`;
    modelOverrides[id] = override;
  }
  const body = { provider, models, modelOverrides };
  const refusal = relayedValueRefusal(body, 'part');
  if (refusal) return refusal;
  return { ...body, digest: digestOf(body) };
}

export interface ClientModelsSourceInputs {
  /** pi's built-in provider ids and the account providers: an entry under one is a built-in entry or a gateway route, never a new id. */
  builtinIds: ReadonlySet<string>;
  /** The one API a built-in provider's own models use, which its gateway route serves on a host. */
  builtinApi: (provider: string) => string | undefined;
  /** What the last build logged as left out, with its reason; a build logs only what is new or changed and leaves its own here. */
  logged?: Map<string, string>;
}

/**
 * What this computer offers every host from its snapshot: each user provider that may cross (`relayedUserDefinition`), each
 * gateway route, each built-in entry and the shown selection of pi's providers. Never a key, a header value, an address with a
 * user name, password or query, or a value pi would resolve as a command or an environment variable.
 */
export function buildClientModelsSource(applied: UserModelsApplied | undefined, inputs: ClientModelsSourceInputs): ClientModelsSource {
  const source: ClientModelsSource = { definitions: [], builtinEntries: [], shown: {}, routedBuiltins: [] };
  if (!applied) return source;
  const refusals = new Map<string, string>();
  const refused = (what: string, id: string, why: string): void => void refusals.set(`${what} ${JSON.stringify(id.slice(0, 64))}`, why);
  // the routes first: there are fewer of them than the definitions bound, so none is ever pushed out of it
  for (const { provider, providerName, supports } of BUILTIN_ACCOUNTS) {
    const entry = own(applied.config.providers, provider);
    if (!isRecord(entry)) continue;
    const baseUrl = entry['baseUrl'];
    const modelAddress = hasModelAddress(entry);
    if (supports.route && typeof baseUrl === 'string') {
      const api = inputs.builtinApi(provider);
      const route = modelAddress ? 'a model of the provider has an address of its own' : api === undefined ? 'no API of the provider is known' : relayedRoute(provider, providerName, api, baseUrl);
      if (typeof route === 'string') refused('the gateway route of', provider, route);
      else source.definitions.push(route);
    }
    if (supports.extras || supports.overrides) {
      const builtin = relayedBuiltinEntry(provider, entry);
      if (typeof builtin === 'string') refused('the extra models of', provider, builtin);
      else if (builtin !== undefined) source.builtinEntries.push(builtin);
    }
  }
  // with a gateway route or without one: a host would send this computer's key for the provider to the host's own address
  for (const provider of new Set([...BUILTIN_ACCOUNTS.map((account) => account.provider), ...inputs.builtinIds])) {
    const entry = own(applied.config.providers, provider);
    if (isRecord(entry) && (typeof entry['baseUrl'] === 'string' || hasModelAddress(entry))) source.routedBuiltins!.push(provider);
  }
  for (const [id, provider] of Object.entries(applied.config.providers)) {
    if (!isRecord(provider) || inputs.builtinIds.has(id)) continue;
    // with no sidecar read, no definition's Location is known, and one located elsewhere must not cross as Direct
    const built = applied.sidecar === undefined ? 'models.damocles.json could not be read' : relayedUserDefinition(id, provider, own(applied.sidecar.providers, id), applied.stale.includes(id));
    if (typeof built === 'string') refused('provider', id, built);
    else if (source.definitions.length < USER_MODEL_BOUNDS.providers) source.definitions.push(built);
    else refused('provider', id, 'more than 64 definitions');
  }
  for (const [provider, ids] of Object.entries(applied.sidecar?.shown ?? {})) {
    const kept = ids.filter((id) => relayedValueRefusal(id) === undefined);
    if (PROVIDER_ID_PATTERN.test(provider) && inputs.builtinIds.has(provider) && !WITHHELD_PI_PROVIDERS.has(provider) && kept.length > 0) source.shown[provider] = kept.slice(0, USER_MODEL_BOUNDS.modelsPerProvider);
  }
  logRefusals(refusals, inputs.logged);
  return source;
}

/** Whether an extra model or a model change of a built-in provider's entry has an address of its own, which routes that model alone. */
function hasModelAddress(entry: Record<string, unknown>): boolean {
  const models = Array.isArray(entry['models']) ? entry['models'] : [];
  const overrides = isRecord(entry['modelOverrides']) ? Object.values(entry['modelOverrides']) : [];
  return [...models, ...overrides].some((model) => isRecord(model) && model['baseUrl'] !== undefined);
}

/** Logs each refusal `logged` lacks or gives another reason, then leaves `refusals` in `logged`. */
function logRefusals(refusals: ReadonlyMap<string, string>, logged: Map<string, string> | undefined): void {
  for (const [subject, why] of refusals) {
    if (logged?.get(subject) !== why) log('[UserModels] %s is not offered to remote hosts: %s', subject, why);
  }
  if (logged === undefined) return;
  logged.clear();
  for (const [subject, why] of refusals) logged.set(subject, why);
}

/**
 * Every user provider of the snapshot located on a saved host, relayable or not, which this computer's own chats reach through
 * that host: at most 64, each with an http(s) address holding no user name, password or query (those never route).
 */
export function locatedDefinitions(applied: UserModelsApplied | undefined, builtinIds: ReadonlySet<string>): LocatedDefinition[] {
  if (!applied) return [];
  const located: LocatedDefinition[] = [];
  for (const [id, provider] of Object.entries(applied.config.providers)) {
    if (builtinIds.has(id) || !PROVIDER_ID_PATTERN.test(id) || !isRecord(provider) || applied.stale.includes(id)) continue;
    const location = applied.sidecar === undefined ? undefined : own(applied.sidecar.providers, id)?.location;
    const baseUrl = provider['baseUrl'];
    if (location?.kind !== 'host' || !relayableUrl(baseUrl)) continue;
    if (located.length === USER_MODEL_BOUNDS.providers) break;
    located.push({ id, baseUrl, hostId: location.hostId });
  }
  return located;
}

export interface RelayedAnswerInputs {
  providerId: string;
  /** The definition's header names as the source relayed them, in order. */
  headerNames: readonly string[];
  /** The digest of the same definition version as headerNames, which the answer is bound to. */
  digest: string;
  /** The secret header names whose stored values apply, as `syncUserModels` applies them; empty when the secrets are bound elsewhere. */
  storedHeaderNames: readonly string[];
  /** pi's request auth for the provider on this computer: the stored or placeholder key, or a hand-written `$ENV` or `!command` it resolves. */
  auth: () => Promise<{ auth: { apiKey?: string; headers?: Record<string, string | null> } } | undefined>;
  secret: (key: string) => PromiseLike<string | undefined>;
}

// pi's null header value removes the header
function headerValue(headers: Record<string, string | null> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const found = Object.hasOwn(headers, name) ? name : Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return found === undefined ? undefined : headers[found] ?? undefined;
}

/**
 * A relayed user provider's credential as this computer resolves it: pi's key (a keyless server's placeholder included) and the
 * value of each header the definition names; undefined without a key.
 */
export async function relayedCredential(inputs: RelayedAnswerInputs): Promise<{ key: string; headers: (string | undefined)[] } | undefined> {
  const resolved = await inputs.auth();
  const key = resolved?.auth.apiKey;
  if (key === undefined || key === '') return undefined;
  // by the index of each name in headerNames; undefined where no value is set
  const headers: (string | undefined)[] = [];
  for (const name of inputs.headerNames) {
    const stored = inputs.storedHeaderNames.some((secret) => secret.toLowerCase() === name.toLowerCase());
    headers.push(stored ? await inputs.secret(userModelSecretKey(inputs.providerId, { kind: 'header', name })) : headerValue(resolved?.auth.headers, name));
  }
  return { key, headers };
}

/**
 * The broker's answer for a user provider relayed with route `direct`: the key and each header value as `DAMOCLES_H_<n>`, bound
 * to the definition version whose headerNames those indexes read (`forDigest`); none without a key, and none when a header value
 * is past the env bound, so a host never gets part of a header set.
 */
export async function relayedCredentialAnswer(inputs: RelayedAnswerInputs): Promise<BrokerAnswer> {
  const credential = await relayedCredential(inputs);
  if (credential === undefined) return { type: 'none' };
  const { key } = credential;
  const env: Record<string, string> = {};
  for (const [index, value] of credential.headers.entries()) {
    if (value === undefined) continue;
    if (value.length > MAX_BROKER_ENV_VALUE_CHARS) {
      log('[UserModels] the broker answers none for %s: a header value is longer than %d characters', inputs.providerId, MAX_BROKER_ENV_VALUE_CHARS);
      return { type: 'none' };
    }
    env[`${RELAYED_HEADER_ENV_PREFIX}${index}`] = value;
  }
  return { type: 'api_key', key, ...(Object.keys(env).length > 0 ? { env } : {}), forDigest: inputs.digest };
}

/** The definition version a request's header values must have been resolved for. */
export type RelayedVersion = Pick<RelayedDefinition, 'digest' | 'headerNames'>;

/**
 * A relayed provider's stream on a remote engine. With `version` (route `direct`), each `DAMOCLES_H_<n>` of the request's
 * credential env becomes the header `headerNames[n]` of the version the run's own device relays now, as written, and only when
 * the credential was resolved for that version (`forDigest`); else the request is refused and nothing is sent. Without it no
 * such variable becomes a header. None leaves in the env.
 */
export function relayedStream(id: string, version: (() => RelayedVersion | undefined) | undefined, apiStream: (api: string) => ApiStreamSimple | undefined, baseUrl?: string): ApiStreamSimple {
  return (model, context, options) => {
    const stream = apiStream(model.api);
    if (!stream) throw new Error(`No API provider registered for api: ${model.api}`);
    const current = version?.();
    if (version !== undefined && (current === undefined || options?.env?.[RELAYED_DIGEST_ENV] !== current.digest)) {
      log('[relay] refused a request of %s: its credential was resolved for another version of the definition', id);
      throw relayedVersionChanged(id);
    }
    const env: Record<string, string> = {};
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(options?.env ?? {})) {
      const index = RELAYED_HEADER_ENV.exec(name)?.[1];
      const header = index === undefined ? undefined : current?.headerNames[Number(index)];
      // the value goes as written: a `$` or a leading `!` is never read as a reference or a command
      if (header !== undefined) headers[header] = value;
      else if (!name.startsWith(RELAYED_HEADER_ENV_PREFIX)) env[name] = value;
    }
    const names = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    const kept = Object.entries(options?.headers ?? {}).filter(([name]) => !names.has(name.toLowerCase()));
    const { env: _env, ...rest } = options ?? {};
    // the registration's own address, whatever Model object the session still holds
    const target = baseUrl === undefined ? model : { ...model, baseUrl };
    return stream(target, context, { ...rest, ...(Object.keys(env).length > 0 ? { env } : {}), headers: { ...Object.fromEntries(kept), ...headers } });
  };
}

/** How a remote engine reaches the computer of a relayed route: that client's `user.endpoint` calls, and what a refused token drops. */
export interface RouteReach {
  endpoint: (clientId: string) => EndpointRelayCalls<UserEndpointTarget>;
  /** The client's computer refused the token: the credential cached for the id goes, so pi's retry asks again. */
  badToken: (id: string) => void;
}

/**
 * The stream of a definition relayed with route `relay`: every request goes through `routedFetch` to the run's own pinned
 * client, which runs it on its computer with the real key and the headers of its own current definition; outside every pin
 * none can go.
 */
export function routedStream(definition: RelayedDefinition & { baseUrl: string }, apiStream: (api: string) => ApiStreamSimple | undefined, reach: RouteReach): ApiStreamSimple {
  const stream = relayedStream(definition.id, undefined, apiStream, definition.baseUrl);
  const target = { id: definition.id, baseUrl: definition.baseUrl, api: definition.api, modelIds: definition.models.map((model) => model.id) };
  return (model, context, options) => {
    const clientId = runPin()?.clientId;
    if (clientId === undefined) throw endpointRefusal('endpoint-device-offline');
    const fetch = routedFetch(target, reach.endpoint(clientId), (code) => {
      if (code === 'bad-token') reach.badToken(definition.id);
    });
    return stream(model, context, { ...options, fetch });
  };
}

/** pi's registration of a relayed definition: every model with pi's models.json defaults, so it composes as a file entry would. */
function registrationOf(definition: RelayedDefinition, apiStream: (api: string) => ApiStreamSimple | undefined, reach: RouteReach, version: (clientId: string, id: string) => RelayedVersion | undefined): ProviderConfig {
  const baseUrl = definition.baseUrl;
  if (definition.route === 'relay' && baseUrl === undefined) throw new Error(`The relayed route of ${definition.id} names no address`);
  return {
    name: definition.name,
    ...(definition.baseUrl !== undefined ? { baseUrl: definition.baseUrl } : {}),
    api: definition.api as Api,
    ...(definition.authHeader !== undefined ? { authHeader: definition.authHeader } : {}),
    models: definition.models.map((model) => ({
      ...model,
      name: model.name ?? model.id,
      api: (model.api ?? definition.api) as Api,
      reasoning: model.reasoning ?? false,
      input: model.input ?? ['text'],
      cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow ?? 128000,
      maxTokens: model.maxTokens ?? 16384,
    })) as NonNullable<ProviderConfig['models']>,
    streamSimple: definition.route === 'relay' && baseUrl !== undefined
      ? routedStream({ ...definition, baseUrl }, apiStream, reach)
      : relayedStream(definition.id, () => {
        const clientId = runPin()?.clientId;
        return clientId === undefined ? undefined : version(clientId, definition.id);
      }, apiStream, definition.baseUrl),
  };
}

/**
 * The first field in which `next` differs from the registration `base` in a way that changes where a request or a credential goes,
 * or what a shared model is; undefined when they merge. Names are the definition's own fields.
 */
export function conflictField(base: RelayedDefinition, next: RelayedDefinition): string | undefined {
  if (base.api !== next.api) return 'api';
  if (base.route !== next.route) return 'route';
  if (base.baseUrl !== next.baseUrl) return 'baseUrl';
  if (base.authHeader !== next.authHeader) return 'authHeader';
  if (canonicalJson(base.headerNames) !== canonicalJson(next.headerNames)) return 'headers';
  for (const model of next.models) {
    const shared = base.models.find((candidate) => candidate.id === model.id);
    if (!shared) continue;
    const fields = new Set([...Object.keys(shared), ...Object.keys(model)]);
    for (const field of [...fields].sort()) {
      if (canonicalJson((shared as unknown as Record<string, unknown>)[field]) !== canonicalJson((model as unknown as Record<string, unknown>)[field])) return field;
    }
  }
  return undefined;
}

/** `base` with every model of `next` it lacks. */
function merged(base: RelayedDefinition, next: RelayedDefinition): RelayedDefinition {
  const ids = new Set(base.models.map((model) => model.id));
  return { ...base, models: [...base.models, ...next.models.filter((model) => !ids.has(model.id))] };
}

export type RelayRuntime = Pick<ModelRuntime, 'registerProvider' | 'unregisterProvider'>;

export interface RelayRegistrarDeps {
  remote: RemoteHost;
  runtime: RelayRuntime;
  apiStream: (api: string) => ApiStreamSimple | undefined;
  /** How a definition relayed with route `relay` reaches its client's computer. */
  reach: RouteReach;
  /** pi's built-in provider ids and the account providers. */
  builtinIds: () => ReadonlySet<string>;
  /** The host's own models.json snapshot defines the id. */
  hostFileDefines: (id: string) => boolean;
  /** A pi package on the host registered the id. */
  hostExtensionDefines: (id: string) => boolean;
  /** The host's own list as its snapshot holds it, for a built-in entry's presence. */
  hostBuiltinEntry: (provider: string) => Record<string, unknown> | undefined;
  /** A registration changed or went: every credential cached for the id was resolved for another version of it. */
  registrationChanged: (id: string) => void;
  /** The registrations, a client's built-in routes or its verdicts changed: the model lists follow. */
  changed: () => void;
}

interface Registration {
  /** The merged definition pi holds. */
  definition: RelayedDefinition;
  /** The clients whose definition it serves. */
  holders: Set<string>;
  /** `canonicalJson` of what was registered, so an unchanged merge registers nothing. */
  registered: string;
}

/** A client's verdicts as the wire carries them, for a comparison. */
function verdictsKey(verdicts: ClientModelVerdicts): string {
  return canonicalJson(verdicts);
}

/** The models of a relayed definition a host does not run for a client while it runs the definition's others, by definition id, then model id. */
export type ModelVerdicts = Record<string, Record<string, ClientModelVerdict>>;

/** The route kinds the gateway routes of one client take on this host, by built-in provider id. */
type ClientRoutes = Map<string, { baseUrl: string; route: RelayedDefinition['route'] }>;

/**
 * A remote engine's registrations of its clients' relayed definitions: one per id per process, compatible definitions
 * merged and held per client, a contradiction refused for a later client, the host's own file and packages winning, and each
 * client's held while it is attached or a turn pinned to it runs.
 */
export class RelayRegistrar implements Disposable {
  private readonly deps: RelayRegistrarDeps;
  // each client's last relayed value, held while it is attached or pinned
  private readonly held = new Map<string, ClientModels>();
  // clients in the order their definitions first arrived, so the first keeps the registration
  private readonly arrival: string[] = [];
  private readonly registrations = new Map<string, Registration>();
  private readonly verdicts = new Map<string, ClientModelVerdicts>();
  // read only by this host's pickers: `user.models.verdicts` carries a client its definitions' verdicts alone
  private readonly modelVerdicts = new Map<string, ModelVerdicts>();
  // each held client's FEATURES names as its latest attach listed them, kept while it is away
  private readonly features = new Map<string, readonly string[]>();
  // verdictsKey of what each client was last sent
  private readonly sent = new Map<string, string>();
  private readonly routes = new Map<string, ClientRoutes>();
  // canonicalJson of the router kinds each held client relays, which only its model lists read
  private routerKinds = '[]';
  // every id this registrar registered in this process, which a request may still name after the registration went
  private readonly everRegistered = new Set<string>();
  // ids a host pi package registers in a folder that is still loading
  private readonly loading = new Set<string>();
  private readonly subscriptions: Disposable[];
  private disposed = false;

  constructor(deps: RelayRegistrarDeps) {
    this.deps = deps;
    const clients = deps.remote.clients;
    this.subscriptions = [
      clients.onDidChange((change) => {
        if (change.clientId === undefined || (change.topic !== 'clientModels' && change.topic !== 'clientAuth' && change.topic !== 'clientFeatures')) return;
        this.take(change.clientId, change.topic === 'clientModels');
      }),
      onPinReleased((pin) => {
        if (pin.clientId !== undefined) this.take(pin.clientId);
      }),
      // a turn that moved to another device no longer keeps the device it left
      onPinMoved((_pin, previous) => this.take(previous)),
    ];
    for (const clientId of clients.attachedClients()) this.hold(clientId);
    this.recompute(new Set(clients.attachedClients()));
  }

  /**
   * Reads the client's value again and recomputes; `resend`: the client's mirror arrived (an attach), so it is told its verdicts
   * even when they did not change.
   */
  private take(clientId: string, resend = false): void {
    if (this.disposed) return;
    this.hold(clientId);
    this.recompute(resend ? new Set([clientId]) : undefined);
  }

  /** A new value replaces the held one, a pending one keeps it, one without a value goes once no turn is pinned to it. */
  private hold(clientId: string): void {
    const clients = this.deps.remote.clients;
    const attached = clients.attached(clientId);
    const features = attached ? clients.features(clientId) : undefined;
    if (features !== undefined) this.features.set(clientId, features);
    const value = attached ? clients.models(clientId) : undefined;
    if (value !== undefined && value.pending === undefined) {
      this.held.set(clientId, value);
      if (!this.arrival.includes(clientId)) this.arrival.push(clientId);
    } else if (value === undefined && !pinnedClients().has(clientId)) {
      // gone, or attached without the feature or before its clientModels arrived, with no turn of its own left
      this.held.delete(clientId);
      this.features.delete(clientId);
      const at = this.arrival.indexOf(clientId);
      if (at >= 0) this.arrival.splice(at, 1);
    }
  }

  /** Whether the host's own config defines the id, which then wins over every relayed definition. */
  private hostDefines(id: string): boolean {
    return this.deps.hostFileDefines(id) || this.deps.hostExtensionDefines(id) || this.loading.has(id);
  }

  /** Recomputes every registration and verdict from the held values, the host's own config as it is now and the arrival order. */
  recompute(resendTo?: ReadonlySet<string>): void {
    if (this.disposed) return;
    const builtinIds = this.deps.builtinIds();
    const next = new Map<string, { definition: RelayedDefinition; holders: Set<string> }>();
    const verdicts = new Map<string, ClientModelVerdicts>();
    const routes = new Map<string, ClientRoutes>();
    const verdictOf = (clientId: string): ClientModelVerdicts => {
      let found = verdicts.get(clientId);
      if (!found) {
        found = { definitions: {}, builtins: {} };
        verdicts.set(clientId, found);
      }
      return found;
    };
    const deny = (clientId: string, id: string, verdict: ClientModelVerdict): void => {
      verdictOf(clientId).definitions[id] = verdict;
    };
    const modelVerdicts = new Map<string, ModelVerdicts>();
    const routable = new Set(BUILTIN_ACCOUNTS.filter((account) => account.supports.route).map((account) => account.provider));
    for (const clientId of this.arrival) {
      const value = this.held.get(clientId);
      if (!value) continue;
      verdictOf(clientId);
      for (const relayed of value.definitions) {
        let definition = relayed;
        if (definition.builtinBaseUrl !== undefined) {
          if (!routable.has(definition.id)) continue;
          const clientRoutes = routes.get(clientId) ?? new Map();
          clientRoutes.set(definition.id, { baseUrl: definition.builtinBaseUrl, route: definition.route });
          routes.set(clientId, clientRoutes);
          continue;
        }
        // a built-in id here (this host's pi knows a provider the client's does not) is the host's too
        if (builtinIds.has(definition.id) || this.hostDefines(definition.id)) {
          deny(clientId, definition.id, { reason: 'defined-on-host' });
          continue;
        }
        if (definition.route === 'relay') {
          // a relay route runs only through a custom fetch, which only an allowlisted API sends every request through, and only
          // from an app that serves the API's route
          const routedIds = routedDefinition(definition.api, definition.models.map((model) => model.id));
          if (routedIds === undefined || !clientServesRoute(definition.api, this.features.get(clientId))) {
            deny(clientId, definition.id, { reason: 'route-unsupported-api', field: definition.api });
            continue;
          }
          // each request goes to a path its computer confines: a model whose id that path cannot name runs nowhere
          const refused = definition.models.filter((model) => !routedIds.includes(model.id));
          if (refused.length > 0) {
            const clientVerdicts = modelVerdicts.get(clientId) ?? {};
            clientVerdicts[definition.id] = Object.fromEntries(refused.map((model) => [model.id, { reason: 'route-unroutable-model-id' as const, field: model.id }]));
            modelVerdicts.set(clientId, clientVerdicts);
            definition = { ...definition, models: definition.models.filter((model) => routedIds.includes(model.id)) };
            if (definition.models.length === 0) continue;
          }
        }
        if (definition.route === 'relay' && definition.endpointHost?.connected === false) {
          deny(clientId, definition.id, { reason: 'endpoint-host-offline' });
          continue;
        }
        const current = next.get(definition.id);
        if (!current) {
          next.set(definition.id, { definition, holders: new Set([clientId]) });
          continue;
        }
        const field = conflictField(current.definition, definition);
        if (field !== undefined) {
          deny(clientId, definition.id, { reason: 'definition-conflict', field });
          continue;
        }
        current.definition = merged(current.definition, definition);
        current.holders.add(clientId);
      }
      for (const entry of value.builtinEntries) {
        verdictOf(clientId).builtins[entry.provider] = this.hostHolds(entry) ? 'present' : 'add-to-host';
      }
    }
    const routesKey = (all: ReadonlyMap<string, ClientRoutes>): string => canonicalJson(Object.fromEntries([...all].map(([clientId, clientRoutes]) => [clientId, Object.fromEntries(clientRoutes)])));
    // a model list reads the registrations and the routes as well as the verdicts
    let changed = this.apply(next) || routesKey(routes) !== routesKey(this.routes);
    this.routes.clear();
    for (const [clientId, clientRoutes] of routes) this.routes.set(clientId, clientRoutes);
    const modelVerdictsKey = (all: ReadonlyMap<string, ModelVerdicts>): string => canonicalJson(Object.fromEntries(all));
    if (modelVerdictsKey(modelVerdicts) !== modelVerdictsKey(this.modelVerdicts)) changed = true;
    const routerKinds = canonicalJson(this.arrival.flatMap((clientId) => {
      const kinds = (this.held.get(clientId)?.definitions ?? []).flatMap((definition) => (definition.routerKinds === undefined ? [] : [[definition.id, definition.routerKinds]]));
      return kinds.length > 0 ? [[clientId, kinds]] : [];
    }));
    if (routerKinds !== this.routerKinds) changed = true;
    this.routerKinds = routerKinds;
    this.modelVerdicts.clear();
    for (const [clientId, clientVerdicts] of modelVerdicts) this.modelVerdicts.set(clientId, clientVerdicts);
    for (const clientId of new Set([...verdicts.keys(), ...this.verdicts.keys()])) {
      const after = verdicts.get(clientId);
      const before = this.verdicts.get(clientId);
      if (after === undefined) {
        changed = true;
        this.verdicts.delete(clientId);
        this.sent.delete(clientId);
        continue;
      }
      const key = verdictsKey(after);
      if (before === undefined || verdictsKey(before) !== key) {
        changed = true;
        this.verdicts.set(clientId, after);
      }
      // a change made while the client was away reaches it once it is attached again
      if (this.deps.remote.clients.attached(clientId) && (resendTo?.has(clientId) || this.sent.get(clientId) !== key)) this.sendVerdicts(clientId, after, key);
    }
    if (changed) this.deps.changed();
  }

  private sendVerdicts(clientId: string, verdicts: ClientModelVerdicts, key: string): void {
    this.sent.set(clientId, key);
    this.deps.remote.modelVerdicts(clientId, verdicts).catch((err: unknown) => {
      if (this.sent.get(clientId) === key) this.sent.delete(clientId);
      log('[relay] telling %s its model verdicts failed: %s', clientId, err instanceof Error ? err.message : String(err));
    });
  }

  /** Whether the host's own list holds every extra model and model change of the client's entry. */
  private hostHolds(entry: RelayedBuiltinEntry): boolean {
    const host = this.deps.hostBuiltinEntry(entry.provider);
    if (!host) return false;
    const models = Array.isArray(host['models']) ? host['models'].filter(isRecord) : [];
    const overrides = isRecord(host['modelOverrides']) ? host['modelOverrides'] : {};
    return entry.models.every((model) => models.some((held) => held['id'] === model.id)) && Object.keys(entry.modelOverrides).every((id) => Object.hasOwn(overrides, id));
  }

  /** Registers `next` in place of the registrations; whether any registration or its holders changed. */
  private apply(next: Map<string, { definition: RelayedDefinition; holders: Set<string> }>): boolean {
    let changed = false;
    for (const [id, registration] of [...this.registrations]) {
      if (next.has(id)) continue;
      changed = true;
      this.registrations.delete(id);
      this.deps.registrationChanged(id);
      // a pi package's registration that replaced this one is the package's to keep
      if (this.deps.hostExtensionDefines(id)) continue;
      this.deps.runtime.unregisterProvider(id);
      log('[relay] %s is no longer registered (held by %s before)', id, [...registration.holders].join(', '));
    }
    for (const [id, { definition, holders }] of next) {
      // kinds are shown only, so a change of them registers nothing anew
      const registered = canonicalJson({ ...definition, routerKinds: undefined });
      const previous = this.registrations.get(id);
      if (previous === undefined || previous.holders.size !== holders.size || [...holders].some((clientId) => !previous.holders.has(clientId))) changed = true;
      if (previous?.registered !== registered) {
        changed = true;
        try {
          // pi merges a re-registration over the previous one, so a field the merge dropped must go with an unregister first
          if (previous) this.deps.runtime.unregisterProvider(id);
          this.deps.runtime.registerProvider(id, ownRegistration(registrationOf(definition, this.deps.apiStream, this.deps.reach, (clientId, providerId) => this.relayedVersion(clientId, providerId))));
        } catch (err) {
          log('[relay] registering %s failed: %s', id, err instanceof Error ? err.message : String(err));
          this.registrations.delete(id);
          this.deps.registrationChanged(id);
          continue;
        }
        this.everRegistered.add(id);
        this.deps.registrationChanged(id);
        log('[relay] registered %s for %s', id, [...holders].join(', '));
      }
      this.registrations.set(id, { definition, holders, registered });
    }
    return changed;
  }

  /** Whether the client's own credential may serve `providerId`: only through a registration it holds, while the host does not define the id. */
  serves(clientId: string, providerId: string): boolean {
    return this.registrations.get(providerId)?.holders.has(clientId) === true && !this.hostDefines(providerId);
  }

  /**
   * The version of the definition the client relays for a `direct` registration of the id it holds; undefined for any other id.
   * Its header names are the registration's, which every holder's equal (`conflictField`).
   */
  relayedVersion(clientId: string, providerId: string): RelayedVersion | undefined {
    if (this.registrations.get(providerId)?.definition.route !== 'direct' || !this.serves(clientId, providerId)) return undefined;
    const own = this.held.get(clientId)?.definitions.find((definition) => definition.id === providerId && definition.builtinBaseUrl === undefined);
    return own && { digest: own.digest, headerNames: own.headerNames };
  }

  /** The ids registered for some client. */
  registeredIds(): ReadonlySet<string> {
    return new Set(this.registrations.keys());
  }

  /** The verdicts last computed for a client. */
  verdictsOf(clientId: string): ClientModelVerdicts | undefined {
    return this.verdicts.get(clientId);
  }

  /** The models of the client's registered definitions this host does not run for it. */
  modelVerdictsOf(clientId: string): ModelVerdicts | undefined {
    return this.modelVerdicts.get(clientId);
  }

  /** The FEATURES names the client's latest attach listed of those core reads; kept while it is away and held. */
  featuresOf(clientId: string): readonly string[] | undefined {
    return this.features.get(clientId);
  }

  /**
   * Why a model must not run for the client: a relayed id no registration it holds serves, or a model of a built-in provider the
   * client routes through its computer whose API a built-in route does not take (`builtinRoutedApi`) or its app does not serve
   * (`clientServesRoute`), as `pinnedBuiltinRoute` refuses it.
   */
  routeRefusal(clientId: string | undefined, providerId: string, api: string): 'uncovered' | undefined {
    if (this.deps.builtinIds().has(providerId)) {
      const route = clientId === undefined ? undefined : this.routeOf(clientId, providerId);
      if (clientId === undefined || route?.route !== 'relay') return undefined;
      return builtinRoutedApi(api) && clientServesRoute(api, this.features.get(clientId)) ? undefined : 'uncovered';
    }
    if (!this.registrations.has(providerId)) return undefined;
    return clientId !== undefined && this.serves(clientId, providerId) ? undefined : 'uncovered';
  }

  /**
   * A host pi package is about to register these ids: a relayed registration of one goes first, so none of its fields stay
   * under the package's, and each counts as the host's until `extensionsLoaded` names it, since the loading folder is not
   * published yet.
   */
  yieldTo(ids: readonly string[]): void {
    for (const id of ids) {
      // a published folder's reload already answers through hostExtensionDefines
      if (!this.deps.hostExtensionDefines(id)) this.loading.add(id);
      if (!this.registrations.delete(id)) continue;
      this.deps.runtime.unregisterProvider(id);
      this.deps.registrationChanged(id);
      log('[relay] %s yields to the host\'s pi package of the same id', id);
    }
    this.recompute();
  }

  /** A folder whose packages registered these ids is published: from now on `hostExtensionDefines` answers for them. */
  extensionsLoaded(ids: readonly string[]): void {
    for (const id of ids) this.loading.delete(id);
    this.recompute();
  }

  /** Whether the id was a relayed registration in this process that is gone now, so a Model object of it is stale. */
  registrationGone(id: string): boolean {
    return this.everRegistered.has(id) && !this.registrations.has(id);
  }

  /** The gateway a client routes a built-in provider through on this host, with its route kind. */
  routeOf(clientId: string, provider: string): { baseUrl: string; route: RelayedDefinition['route'] } | undefined {
    return this.routes.get(clientId)?.get(provider);
  }

  /** The client's held value, for its model list. */
  valueOf(clientId: string): ClientModels | undefined {
    return this.held.get(clientId);
  }

  /** The client's entry of extra models and model changes for a built-in provider, which Add to <host> writes into the host's list. */
  builtinEntryOf(clientId: string, provider: string): RelayedBuiltinEntry | undefined {
    return this.held.get(clientId)?.builtinEntries.find((entry) => entry.provider === provider);
  }

  dispose(): void {
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.dispose();
    for (const id of this.registrations.keys()) if (!this.deps.hostExtensionDefines(id)) this.deps.runtime.unregisterProvider(id);
    this.registrations.clear();
    this.held.clear();
  }
}

/** The gateway a client routes a built-in provider through on this host, with its route kind. */
export type PinnedRoute = (clientId: string, provider: string) => { baseUrl: string; route: RelayedDefinition['route'] } | undefined;

export interface PinnedBuiltinRouteDeps {
  routeOf: PinnedRoute;
  /** pi's own address of each API the provider's models use. */
  apiBases: (provider: string) => BuiltinApiBases | undefined;
  /** The client's `user.endpoint` calls, which a route through its computer sends each request over. */
  endpoint: (clientId: string) => EndpointRelayCalls<UserEndpointTarget>;
  /** The FEATURES names the client's attach listed, which say what its computer serves (`clientServesRoute`). */
  features: (clientId: string) => readonly string[] | undefined;
}

/**
 * A remote engine's route of a built-in provider, chosen per request by the run's own pin, for every API of the provider: the
 * pinned client's gateway takes the request at its API's place (`routedRequestAddress`), directly, or through the client's
 * computer when only that computer reaches it. Outside every pin no gateway applies, since only a pinned run reads that
 * client's credential.
 */
export function pinnedBuiltinRoute(deps: PinnedBuiltinRouteDeps): RequestRoute {
  return (model) => {
    const clientId = runPin()?.clientId;
    const route = clientId === undefined ? undefined : deps.routeOf(clientId, model.provider);
    if (clientId === undefined || route === undefined) return undefined;
    const baseUrl = routedRequestAddress(route.baseUrl, deps.apiBases(model.provider), model.api);
    if (route.route === 'direct') return { baseUrl };
    if (!builtinRoutedApi(model.api) || !clientServesRoute(model.api, deps.features(clientId))) throw unroutedApiRefusal(model.api);
    return { baseUrl, fetch: routedFetch({ id: model.provider, baseUrl, api: model.api, modelIds: [] }, deps.endpoint(clientId)) };
  };
}

export interface HostCredentialRouteDeps {
  routeOf: PinnedRoute;
  apiBases: (provider: string) => BuiltinApiBases | undefined;
  /** The addresses the host's own models.json gives built-in providers, which its snapshot drops. */
  builtinAddresses: () => BuiltinAddresses | undefined;
  resolvedWithDeviceCredential: <T>(resolve: () => Promise<T>) => Promise<{ value: T; device: boolean }>;
}

/** The refusal of a request of a provider the pinned device routes, whose auth resolved with the host's own credential. */
function deviceRouteRefusal(provider: string): LocalizedError {
  const name = BUILTIN_ACCOUNTS.find((account) => account.provider === provider)?.providerName ?? provider;
  return new LocalizedError(l('Your device routes {0} through a gateway, so it needs its own {0} key or sign-in to run {0} on this host.', name), { cause: 'credential' });
}

/**
 * A remote engine's own route of a built-in provider, for the host's own credential only: a request whose auth pi resolved
 * without a device's credential, and whose pinned device routes the provider nowhere, goes to the address the host's models.json
 * gives the model (`auth.baseUrl`, which pi's request takes over the model's), as `localBuiltinRoute` sends it on this computer.
 * Where the pinned device routes the provider, the device's gateway (`pinnedBuiltinRoute`) takes only the device's credential,
 * and a request that resolved with the host's is refused. A key passed in, whose source cannot be told, keeps pi's address.
 */
export function routeHostCredential(runtime: ModelRuntime, deps: HostCredentialRouteDeps): void {
  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = (async (providerOrModel: Parameters<ModelRuntime['getAuth']>[0], overrides?: Parameters<ModelRuntime['getAuth']>[1]) => {
    if (typeof providerOrModel === 'string' || overrides?.apiKey !== undefined) return getAuth(providerOrModel, overrides);
    const clientId = runPin()?.clientId;
    const entry = own(deps.builtinAddresses() ?? {}, providerOrModel.provider);
    const routed = clientId !== undefined && deps.routeOf(clientId, providerOrModel.provider) !== undefined;
    const address = routed || entry === undefined ? undefined : own(entry.models, providerOrModel.id) ?? (entry.baseUrl === undefined ? undefined : routedRequestAddress(entry.baseUrl, deps.apiBases(providerOrModel.provider), providerOrModel.api));
    if (!routed && address === undefined) return getAuth(providerOrModel, overrides);
    const { value, device } = await deps.resolvedWithDeviceCredential(() => getAuth(providerOrModel, overrides));
    if (value === undefined || device) return value;
    if (routed) throw deviceRouteRefusal(providerOrModel.provider);
    return value.auth.baseUrl !== undefined ? value : { ...value, auth: { ...value.auth, baseUrl: address } };
  }) as ModelRuntime['getAuth'];
}

function relayedModelInfo(provider: string, providerName: string, model: UserModelDefinitionModel, origin: NonNullable<ModelInfo['origin']>['kind'], unavailable: ModelInfo['unavailable'], detail?: ModelInfo['unavailableDetail']): ModelInfo {
  return {
    value: `${provider}/${model.id}`,
    displayName: escapeControlText(model.name || model.id),
    description: '',
    contextWindow: model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    origin: { kind: origin, provider, providerName: escapeControlText(providerName) },
    ...(unavailable ? { unavailable } : {}),
    ...(detail && Object.keys(detail).length > 0 ? { unavailableDetail: detail } : {}),
  };
}

export interface RelayedModelInfosInputs {
  value: ClientModels | undefined;
  verdicts: ClientModelVerdicts | undefined;
  modelVerdicts?: ModelVerdicts | undefined;
  /** The client may run the id through a registration it holds. */
  serves: (providerId: string) => boolean;
  /** pi's composed model of a registered id, as the picker reads it. */
  modelInfo: (provider: string, modelId: string, providerName: string) => ModelInfo | undefined;
  /** Values the host's own lists already show, which keep their entry. */
  shown: ReadonlySet<string>;
  /** The client is attached now; a relay route runs on its computer, so it needs it. */
  attached: boolean;
}

/** The detail of a host's verdict on a relayed definition, as the picker's reason line takes it. */
function verdictDetail(definition: RelayedDefinition, verdict: ClientModelVerdict): ModelInfo['unavailableDetail'] {
  switch (verdict.reason) {
    case 'route-unsupported-api':
      return { api: apiDisplayName(definition.api) };
    // the verdict arises only from `endpointHost.connected` being false
    case 'endpoint-host-offline':
      return definition.endpointHost ? { host: definition.endpointHost.name, hostId: definition.endpointHost.id } : {};
    default:
      return verdict.field !== undefined ? { field: verdict.field } : {};
  }
}

/** The reach line and chip of a relayed definition the host runs, as a chat on this host reaches its endpoint. */
export function relayedReach(definition: RelayedDefinition): Pick<ModelInfo, 'reach' | 'reachChip'> {
  const host = definition.endpointHost;
  if (definition.route === 'relay') {
    return {
      reach: host ? l('Runs on {0}. This chat reaches it through this computer.', host.name) : l('Runs on this computer. This chat reaches it through this computer.'),
      reachChip: l('Through this computer'),
    };
  }
  // a direct route that names a host: the endpoint lives on the host this chat runs on
  return host ? { reach: l('Runs on {0}. This chat reaches it directly.', host.name), reachChip: l('On {0}', host.name) } : {};
}

/**
 * The models a client relays as its view of a remote chat lists them: each model of a definition the host runs for it with its
 * reach, each model the host does not run with its reason, and each extra model of a built-in entry the host lacks (`add-to-host`).
 */
export function relayedModelInfos(inputs: RelayedModelInfosInputs): ModelInfo[] {
  const value = inputs.value;
  if (!value) return [];
  const infos: ModelInfo[] = [];
  const add = (info: ModelInfo | undefined): void => {
    if (info && !inputs.shown.has(info.value) && !infos.some((known) => known.value === info.value)) infos.push(info);
  };
  for (const definition of value.definitions) {
    if (definition.builtinBaseUrl !== undefined) continue;
    // a relay route of a client gone under Keep running cannot run until it is back
    const verdict = inputs.verdicts?.definitions[definition.id] ?? (definition.route === 'relay' && !inputs.attached ? { reason: 'endpoint-device-offline' as const } : undefined);
    for (const model of definition.models) {
      const kind = definition.routerKinds === undefined ? undefined : own(definition.routerKinds, model.id);
      const routerKind = kind === undefined ? {} : { routerKind: routerKindForView(kind) };
      const modelVerdict = inputs.modelVerdicts?.[definition.id]?.[model.id] ?? verdict;
      if (modelVerdict === undefined && inputs.serves(definition.id)) {
        const info = inputs.modelInfo(definition.id, model.id, definition.name);
        add(info && { ...info, ...relayedReach(definition), ...routerKind });
      } else if (modelVerdict !== undefined) add({ ...relayedModelInfo(definition.id, definition.name, model, 'user', { reason: modelVerdict.reason }, verdictDetail(definition, modelVerdict)), ...routerKind });
    }
  }
  for (const entry of value.builtinEntries) {
    if (inputs.verdicts?.builtins[entry.provider] !== 'add-to-host') continue;
    const providerName = BUILTIN_ACCOUNTS.find((account) => account.provider === entry.provider)?.providerName ?? entry.provider;
    for (const model of entry.models) {
      const relayed = relayedModelInfo(entry.provider, providerName, model, 'user', { reason: 'add-to-host' });
      // a catalog model keeps the value the host's own list shows it under (modelValueOfPiModel), so `shown` finds it
      add({ ...relayed, value: catalogEntryOfPiModel(entry.provider, model.id)?.value ?? relayed.value });
    }
  }
  return infos;
}

/**
 * The `changeBuiltin` steps Add to <host> writes for the client's built-in entry: each extra model (replacing one of its id the host's
 * list holds) and each model change, with the fields Settings writes for one.
 */
export function addToHostChanges(entry: RelayedBuiltinEntry, hostExtraIds: ReadonlySet<string>): BuiltinModelsChange[] {
  return [
    ...entry.models.map((model): BuiltinModelsChange => ({ kind: 'saveExtra', model, ...(hostExtraIds.has(model.id) ? { previousId: model.id } : {}) })),
    ...Object.entries(entry.modelOverrides).map(([modelId, override]): BuiltinModelsChange => ({ kind: 'saveOverride', modelId, override: override as BuiltinModelOverride })),
  ];
}

export interface RemoteChatView {
  hostId: string;
  sharedLoopback: boolean;
}

/**
 * This computer's list as the User tab of a remote chat shows it: the chat's host and the reach line of each Location
 * choice, each provider row's reason from that host's verdicts (`needs-update` on each relayed row of a host too old to take
 * them, and on each of `templateVarIds` where its daemon predates chat template variables), and on each built-in row at most one
 * `hostReason`: Update (`needs-update`, its provider in `templateVarIds` under that same daemon, or in the host's
 * `builtinsNeedUpdate` with an extra model or a route, or a model change where the daemon predates user models) or Add to
 * <host> for an entry the host lacks.
 * Verdicts not known (the host away) add no reason. The hosts' names and whether each needs an update come from the saved
 * hosts (`user.models.hosts`), so a rename needs no re-attach.
 */
export function remoteChatModelsState(
  state: UserModelsState,
  chat: RemoteChatView,
  verdicts: ClientModelVerdicts | undefined,
  hosts: readonly ModelHost[],
  computer: string,
  relayedIds: ReadonlySet<string>,
  templateVarIds: ReadonlySet<string> = new Set(),
): UserModelsState {
  const chatHost = hosts.find((known) => known.id === chat.hostId);
  const host = chatHost?.name ?? chat.hostId;
  const directly = l('This chat runs on {0} and reaches the model directly.', host);
  const throughComputer = l('This chat runs on {0} and reaches the model through this computer.', host);
  // an endpoint on another host is reached from this chat's host through this computer, which reaches that host
  const reachHosts = hosts.map((known) => ({ hostId: known.id, text: known.id === chat.hostId ? directly : throughComputer }));
  return {
    ...state,
    chat: {
      hostId: chat.hostId,
      host,
      note: l('This chat runs on {0}.', host),
      reach: { direct: directly, directLoopback: chat.sharedLoopback ? directly : throughComputer, thisComputer: chat.sharedLoopback ? directly : throughComputer, hosts: reachHosts },
    },
    providers: state.providers.map((row) => {
      const location = row.location;
      // an offline reason names the host the endpoint lives on, not the chat's: by its id too, which the chat's host is not
      const endpointHost = location.kind === 'host' ? hosts.find((known) => known.id === location.hostId) : undefined;
      const withheld = chatHost?.needsUpdate === true || (chatHost?.templateVarsNeedUpdate === true && templateVarIds.has(row.id));
      const relayed: ClientModelVerdict | undefined = withheld && relayedIds.has(row.id) ? { reason: 'needs-update' } : verdicts?.definitions[row.id];
      if (!relayed) return row;
      const ofEndpointHost = relayed.reason === 'endpoint-host-offline' && location.kind === 'host';
      const verdict: ClientModelVerdict = ofEndpointHost && endpointHost?.needsUpdate ? { reason: 'needs-update' } : relayed;
      const named = ofEndpointHost ? endpointHost?.name ?? location.hostId : host;
      const detail = verdict.reason === 'route-unsupported-api'
        ? { host, computer, api: apiDisplayName(verdict.field ?? '') }
        : { host: named, ...(ofEndpointHost ? { hostId: location.hostId } : {}), computer, ...(verdict.field !== undefined ? { field: verdict.field } : {}) };
      // the design names the provider by its id, as models.json does
      return { ...row, reason: { reason: verdict.reason, detail, text: verdictText(verdict, row.id, named, computer) } };
    }),
    builtins: state.builtins.map((builtin) => {
      // a daemon that takes user models takes a model change of such a provider, but neither an extra model nor a route
      const changesRefused = chatHost?.needsUpdate === true && builtin.overrides.length > 0;
      const refused = chatHost?.builtinsNeedUpdate?.includes(builtin.provider) === true && (builtin.extras.length > 0 || builtin.route !== undefined || changesRefused);
      if (refused || (chatHost?.templateVarsNeedUpdate === true && templateVarIds.has(builtin.provider))) {
        return { ...builtin, hostReason: { reason: 'needs-update' as const, host, text: verdictText({ reason: 'needs-update' }, builtin.provider, host, computer), action: l('Update') } };
      }
      return verdicts?.builtins[builtin.provider] === 'add-to-host'
        ? { ...builtin, hostReason: { reason: 'add-to-host' as const, host, text: l('Not on {0} yet', host), action: l('Add to {0}', host) } }
        : builtin;
    }),
  };
}

/**
 * The reason line of a provider's row in a remote chat's User tab, as its picker reason line says it; the desktop settings page
 * words a host's state (endpoint-host-offline, needs-update) from main's facts of that host instead.
 */
export function verdictText(verdict: ClientModelVerdict, providerName: string, host: string, computer: string): LocalizedText {
  switch (verdict.reason) {
    case 'endpoint-host-offline':
      return l('{0} is not connected', host);
    case 'endpoint-device-offline':
      return l('Needs {0}, which is offline', computer);
    case 'route-unsupported-api':
      return l('{0} models can\'t be reached through another machine', apiDisplayName(verdict.field ?? ''));
    case 'route-unroutable-model-id':
      return l('Model id {0} can\'t be reached through another machine', verdict.field ?? '');
    case 'definition-conflict':
      return l('Your other device defines {0} differently ({1})', providerName, verdict.field ?? '');
    case 'defined-on-host':
      return l('{0}\'s own list defines {1}', host, providerName);
    case 'add-to-host':
      return l('Not on {0} yet', host);
    case 'needs-desktop':
      return l('Needs the Damocles desktop app');
    case 'needs-update':
      return l('Needs a newer Damocles on {0}', host);
    case 'router-unloaded':
      return l('Not loaded');
  }
}
