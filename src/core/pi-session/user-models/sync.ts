import type { Api, ClientIdentity, Model } from '@earendil-works/pi-ai';
import type { ModelRuntime, ProviderConfig } from '@earendil-works/pi-coding-agent';
import type { UserModelSecretSlot } from '../../../shared/user-models';
import { log } from '../../logger';
import { describeCatalogError, isCredentialSyncError } from '../describe-error';
import { own, type SidecarEntry, type SidecarLocation, type UserModelsApplied } from './definitions-store';
import { routedChatApi } from './route';
import { ownRegistration } from '../package-registrations';

export type ApiStreamSimple = NonNullable<ProviderConfig['streamSimple']>;

export const USER_MODEL_SECRET_PREFIX = 'damocles.userModels.';

/**
 * The SecretsStore key of one secret of a user provider: `<prefix><id, URI-encoded>/apiKey` or `.../header/<name>`. The encoded id
 * holds no "/", so the id ends at the first "/" after the prefix and no two (id, slot) pairs share a key (docs/invariants.md
 * "Agent auth store").
 */
export function userModelSecretKey(providerId: string, slot: UserModelSecretSlot): string {
  const provider = `${USER_MODEL_SECRET_PREFIX}${encodeURIComponent(providerId)}/`;
  return slot.kind === 'apiKey' ? `${provider}apiKey` : `${provider}header/${slot.name}`;
}

/** Every SecretsStore key of `providerId` among `keys`. */
export function userModelSecretKeysOf(providerId: string, keys: readonly string[]): string[] {
  const prefix = `${USER_MODEL_SECRET_PREFIX}${encodeURIComponent(providerId)}/`;
  return keys.filter((key) => key === `${prefix}apiKey` || key.startsWith(`${prefix}header/`));
}

/** pi reports no auth for a provider without a key, so a server that needs none gets this one (pi's models.md). */
export const KEYLESS_PLACEHOLDER_KEY = 'damocles-keyless';

export type UserModelSyncRuntime = Pick<ModelRuntime, 'setRuntimeApiKey' | 'removeRuntimeApiKey' | 'registerProvider' | 'unregisterProvider'>;

export interface SyncUserModelsDeps {
  modelRuntime: UserModelSyncRuntime;
  getSecret: (key: string) => PromiseLike<string | undefined>;
  /** The API provider pi registered for `api` (`@earendil-works/pi-ai/compat` getApiProvider), never the model runtime's own stream. */
  apiStream: (api: string) => ApiStreamSimple | undefined;
  /** Built-in and extension provider ids, whose models.json entries only adjust a provider whose credentials Damocles applies elsewhere. */
  reservedIds: ReadonlySet<string>;
  /**
   * The fetch of a provider located on a host, which runs its requests on that host's engine; absent where a location other
   * than Direct cannot be honored (VS Code, a host's own engine), whose such providers are refused.
   */
  hostFetch?: (hostId: string, providerId: string) => typeof fetch;
  signal?: AbortSignal;
}

export interface UserModelSyncResult {
  /** Providers with a runtime key applied. */
  keyed: string[];
  /** Providers with a secret-header overlay registered. */
  overlays: string[];
  /** Providers whose key or overlay could not be applied. */
  failed: string[];
}

interface AppliedProvider {
  key?: string;
  /** `hostId`: the host whose engine runs the provider's requests. */
  overlay?: { api: string; headers: Record<string, string>; hostId?: string };
  /** The origin the applied stored key or secret header values were saved for; a model addressed elsewhere gets none of them. */
  boundOrigin?: string;
}

interface RuntimeState {
  providers: Map<string, AppliedProvider>;
  /** Providers the last sync found with secret headers or a location other than this machine, which run only through their overlay. */
  needsOverlay: Set<string>;
}

// What each sync applied, per runtime, so an unchanged key or overlay makes no pi call and a gone provider is cleared.
const stateByRuntime = new WeakMap<object, RuntimeState>();

function stateOf(runtime: object): RuntimeState {
  let state = stateByRuntime.get(runtime);
  if (!state) {
    state = { providers: new Map(), needsOverlay: new Set() };
    stateByRuntime.set(runtime, state);
  }
  return state;
}

/** The providers pi has registered that are not Damocles' own secret-header overlays: extensions' (and Damocles' account providers). */
export function extensionProviderIds(runtime: Pick<ModelRuntime, 'getRegisteredProviderIds'>): Set<string> {
  const applied = stateByRuntime.get(runtime)?.providers;
  return new Set(runtime.getRegisteredProviderIds().filter((id) => applied?.get(id)?.overlay === undefined));
}

/** The one API every model of a provider uses, or undefined when they differ or none is named. */
export function singleApiOf(provider: Record<string, unknown>): string | undefined {
  const providerApi = typeof provider['api'] === 'string' ? provider['api'] : undefined;
  const models = Array.isArray(provider['models']) ? (provider['models'] as Record<string, unknown>[]) : [];
  const apis = new Set(models.map((model) => (typeof model['api'] === 'string' ? model['api'] : providerApi)));
  if (models.length === 0) return providerApi;
  const [only] = apis;
  return apis.size === 1 ? only : undefined;
}

/**
 * Why a model must not run: its provider needs the secret-header overlay and the overlay does not cover it, so pi would send the
 * request without the headers. Fails closed while the overlay is not registered, a failed registration included.
 */
export function overlayRefusal(runtime: object, provider: string, model: Pick<Model<Api>, 'api'>): 'uncovered' | undefined {
  const state = stateByRuntime.get(runtime);
  if (!state?.needsOverlay.has(provider)) return undefined;
  const overlay = state.providers.get(provider)?.overlay;
  return overlay !== undefined && overlay.api === model.api ? undefined : 'uncovered';
}

/**
 * Whether a request to `model` must go without its provider's stored key and secret header values: the sync applied them for
 * one origin, and the model's own address is at another (docs/invariants.md "Agent auth store").
 */
export function storedSecretsWithheld(runtime: object, model: Pick<Model<Api>, 'provider' | 'baseUrl'>): boolean {
  const bound = stateByRuntime.get(runtime)?.providers.get(model.provider)?.boundOrigin;
  return bound !== undefined && originOf(model.baseUrl) !== bound;
}

export type RequestMethod = 'stream' | 'streamSimple' | 'streamDeferred' | 'fetchDeferred' | 'cancelDeferred' | 'generateImages' | 'classify';
// every public request method of pi's model runtime, each resolving its auth with `options.apiKey` first (prepareRequest); pinned by builtin-route-drift.test.ts
export const REQUEST_METHODS: readonly RequestMethod[] = ['stream', 'streamSimple', 'streamDeferred', 'fetchDeferred', 'cancelDeferred', 'generateImages', 'classify'];

/** Each of REQUEST_METHODS on `runtime` passes the options `wrap` returns for the request's model; `complete` and `completeSimple` call them. */
function wrapRequestOptions<O>(runtime: Pick<ModelRuntime, RequestMethod>, wrap: (model: Model<Api>, options: O | undefined) => O | undefined): void {
  for (const method of REQUEST_METHODS) {
    const call = (runtime[method] as (model: Model<Api>, input: unknown, options?: O) => unknown).bind(runtime);
    (runtime as Record<RequestMethod, unknown>)[method] = (model: Model<Api>, input: unknown, options?: O) => call(model, input, wrap(model, options));
  }
}

/**
 * Every request of `runtime` without pi's provider attribution headers, which pi's sessions ask for on each request (sdk.js:205)
 * and an identity's `attribution: null` turns off (pi-ai `ClientIdentity`).
 */
export function withoutProviderAttribution(runtime: Pick<ModelRuntime, RequestMethod>): void {
  wrapRequestOptions<{ identity?: ClientIdentity }>(runtime, (_model, options) => ({ ...options, identity: { ...options?.identity, attribution: null } }));
}

/**
 * pi resolves a provider's key for all its models; a request to a model whose own address is at another origin than the stored
 * secrets were saved for names the keyless placeholder as its key, which pi then uses in place of the stored one (Bearer header
 * included). Its secret header values are left out by the overlay (`overlayStream`).
 */
export function bindStoredSecretsToOrigin(runtime: Pick<ModelRuntime, RequestMethod>): void {
  wrapRequestOptions<Record<string, unknown>>(runtime, (model, options) => (storedSecretsWithheld(runtime, model) ? { ...options, apiKey: KEYLESS_PLACEHOLDER_KEY } : options));
}

/** The API key pi's source names for a models.json `apiKey` it resolved (provider-composer.js), pinned by sync.test.ts. */
export const PI_CONFIGURED_KEY_SOURCE = 'configured API key';

export interface UserProviderKeyInputs {
  runtime: Pick<ModelRuntime, 'getAuth'> | null | undefined;
  providerId: string;
  entry: SidecarEntry | undefined;
  definition: Readonly<Record<string, unknown>> | undefined;
  /** The key Settings stored for the provider, read now. */
  storedKey: () => PromiseLike<string | undefined>;
}

/**
 * The key a request to a user provider sends, in pi's order: the stored key, which the sync applies only while it is bound to
 * `definition`, else the file's `apiKey` as pi itself resolves it (`getAuth`, a `$ENV` or `!command` cached by pi's rules). A
 * keyless server sends none. Throws when pi cannot resolve the file's value.
 */
export async function userProviderRequestKey(inputs: UserProviderKeyInputs): Promise<string | undefined> {
  const { runtime, providerId, entry, definition } = inputs;
  if (definition === undefined || entry?.keyless === true) return undefined;
  if (secretsBoundTo(entry, definition)) {
    const stored = await inputs.storedKey();
    if (stored !== undefined && stored !== '') return stored;
  }
  // a runtime key the sync has not removed yet is never a file's value, so it is never taken here
  const resolved = await runtime?.getAuth(providerId);
  const key = resolved?.source === PI_CONFIGURED_KEY_SOURCE ? resolved.auth.apiKey : undefined;
  return key === undefined || key === '' ? undefined : key;
}

/**
 * Applies the stored secrets of every provider in the snapshot to pi, in memory only: the API key as a runtime key (the
 * placeholder for a keyless server), and secret headers through one `registerProvider` overlay whose stream adds them literally.
 * Each register or unregister makes pi re-read the snapshot, so this runs after the snapshot is final.
 */
export async function syncUserModels(applied: UserModelsApplied, deps: SyncUserModelsDeps): Promise<UserModelSyncResult> {
  const runtime = deps.modelRuntime;
  const { providers: state, needsOverlay } = stateOf(runtime);
  const result: UserModelSyncResult = { keyed: [], overlays: [], failed: [] };
  const options = deps.signal ? [{ signal: deps.signal }] as const : [] as const;
  // a reserved id is another provider's now, so what this sync applied under it goes like a provider that left the file
  const plans = [...new Set([...Object.keys(applied.config.providers), ...state.keys()])].flatMap((id) => {
    const provider = deps.reservedIds.has(id) ? undefined : own(applied.config.providers, id);
    if (provider === undefined && !state.has(id)) return [];
    const entry = provider === undefined || applied.sidecar === undefined ? undefined : own(applied.sidecar.providers, id);
    // a stale entry's location reads as Direct, from the machine that holds the file; with no sidecar read nothing can say where it runs
    const location = applied.sidecar === undefined ? { kind: 'unknown' as const } : entry === undefined || applied.stale.includes(id) ? { kind: 'direct' as const } : entry.location;
    // where no host route exists, this computer's own location cannot be told from the machine running the request either
    const routed = location.kind === 'host' || location.kind === 'unknown' || (location.kind === 'thisComputer' && deps.hostFetch === undefined);
    return [{ id, provider, entry, location, routed, needsOverlay: provider !== undefined && ((entry?.secretHeaderNames.length ?? 0) > 0 || routed) }];
  });
  // rebuilt before any await, so overlayRefusal never reads a partial set
  needsOverlay.clear();
  for (const plan of plans) if (plan.needsOverlay) needsOverlay.add(plan.id);
  for (const { id, provider, entry, location, routed } of plans) {
    deps.signal?.throwIfAborted();
    const secretHeaderNames = entry?.secretHeaderNames ?? [];
    const previous = state.get(id) ?? {};
    const next: AppliedProvider = { ...previous };
    try {
      let key: string | undefined;
      const headers: Record<string, string> = {};
      const secretsBound = secretsBoundTo(entry, provider);
      if (provider !== undefined) {
        // a keyless server never gets a stored key, whatever the store still holds
        const stored = entry?.keyless || !secretsBound ? undefined : await deps.getSecret(userModelSecretKey(id, { kind: 'apiKey' }));
        key = entry?.keyless ? KEYLESS_PLACEHOLDER_KEY : stored !== undefined && stored !== '' ? stored : undefined;
        for (const name of secretsBound ? secretHeaderNames : []) {
          const value = await deps.getSecret(userModelSecretKey(id, { kind: 'header', name }));
          if (value !== undefined) headers[name] = value;
        }
      }
      const storedApplied = (key !== undefined && key !== KEYLESS_PLACEHOLDER_KEY) || Object.keys(headers).length > 0;
      const boundOrigin = storedApplied && entry !== undefined ? originOf(entry.baseUrlAtWrite) : undefined;
      if (boundOrigin !== undefined) {
        next.boundOrigin = boundOrigin;
        // in place before the key lands, so no request meanwhile takes it to a model at another origin
        state.set(id, { ...previous, boundOrigin });
      } else delete next.boundOrigin;
      // validation refuses mixed APIs under secret headers or a Location other than Direct; any provider without one API stays refused
      const single = needsOverlay.has(id) && provider !== undefined ? singleApiOf(provider) : undefined;
      const hostId = location.kind === 'host' ? location.hostId : undefined;
      // a routed provider is registered only where its requests can go through the host, and only for an API that takes a fetch
      const api = single !== undefined && (!routed || (hostId !== undefined && deps.hostFetch !== undefined && routedChatApi(single))) ? single : undefined;
      if (key !== previous.key) {
        if (key !== undefined) {
          await applyCredential(() => runtime.setRuntimeApiKey(id, key, ...options));
          next.key = key;
        } else {
          await applyCredential(() => runtime.removeRuntimeApiKey(id, ...options));
          delete next.key;
        }
      }
      if (api !== undefined) {
        if (previous.overlay?.api !== api || previous.overlay.hostId !== hostId) {
          const overlay = { api, headers, ...(hostId !== undefined ? { hostId } : {}) };
          const fetchOf = hostId !== undefined && deps.hostFetch !== undefined ? deps.hostFetch : undefined;
          // the stream reads the headers at each request, so a changed header value needs no new registration
          const secretsOf = (model: Model<Api>): Record<string, string> => (storedSecretsWithheld(runtime, model) ? {} : overlay.headers);
          runtime.registerProvider(id, ownRegistration({ api, streamSimple: overlayStream(secretsOf, deps.apiStream, fetchOf && hostId !== undefined ? () => fetchOf(hostId, id) : undefined) }));
          next.overlay = overlay;
        } else if (previous.overlay) {
          previous.overlay.headers = headers;
          next.overlay = previous.overlay;
        }
      } else if (previous.overlay) {
        runtime.unregisterProvider(id);
        delete next.overlay;
      }
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      result.failed.push(id);
      log('[UserModels] applying the secrets of provider %s failed: %s', id, describeCatalogError(err));
    }
    if (next.key === undefined && next.overlay === undefined) state.delete(id);
    else state.set(id, next);
    if (next.key !== undefined) result.keyed.push(id);
    if (next.overlay !== undefined) result.overlays.push(id);
  }
  return result;
}

/** An address's origin; one that does not parse, or has an opaque origin, counts as itself, so it matches no saved origin. */
function originOf(address: unknown): string {
  if (typeof address !== 'string') return '';
  const trimmed = address.trim();
  const origin = URL.canParse(trimmed) ? new URL(trimmed).origin : 'null';
  return origin === 'null' ? address : origin;
}

/**
 * Whether a provider's stored key and secret header values may go to `definition`'s own address: only at the origin and from
 * the machine (its Location) Settings saved them for (docs/invariants.md "Agent auth store"). A model whose own address is at
 * another origin is judged per request (`storedSecretsWithheld`). `location` is where `definition` is reached, by default the
 * entry's own, which a hand-edited address reads as Direct. No entry, as while the sidecar is unknown, binds none.
 */
export function secretsBoundTo(entry: SidecarEntry | undefined, definition: Readonly<Record<string, unknown>> | undefined, location?: SidecarLocation): boolean {
  if (entry === undefined || definition === undefined) return false;
  const reachedFrom = location ?? (definition['baseUrl'] === entry.baseUrlAtWrite ? entry.location : { kind: 'direct' });
  return sameLocation(entry.location, reachedFrom) && atOrigin(entry.baseUrlAtWrite, definition['baseUrl']);
}

/** Whether two Locations name the same machine; one this version cannot read matches none. */
function sameLocation(a: SidecarLocation, b: SidecarLocation): boolean {
  if (a.kind === 'unknown' || a.kind !== b.kind) return false;
  return a.kind !== 'host' || (b.kind === 'host' && a.hostId === b.hostId);
}

/** Whether `address` has the origin of `savedFor`, the address the secrets were stored for. */
function atOrigin(savedFor: string, address: unknown): boolean {
  if (typeof address !== 'string' || !URL.canParse(savedFor.trim())) return false;
  const origin = new URL(savedFor.trim()).origin;
  return origin !== 'null' && originOf(address) === origin;
}

/** pi commits the credential before a CredentialSynchronizationError, so that error counts as applied. */
async function applyCredential(op: () => Promise<void>): Promise<void> {
  try {
    await op();
  } catch (err) {
    if (!isCredentialSyncError(err)) throw err;
  }
}

function overlayStream(headers: (model: Model<Api>) => Record<string, string>, apiStream: (api: string) => ApiStreamSimple | undefined, fetchOf?: () => typeof fetch): ApiStreamSimple {
  return (model, context, options) => {
    const stream = apiStream(model.api);
    if (!stream) throw new Error(`No API provider registered for api: ${model.api}`);
    // the values go as written: a `$` or a leading `!` in a secret is never read as a reference or a command
    const secret = headers(model);
    const names = new Set(Object.keys(secret).map((name) => name.toLowerCase()));
    const kept = Object.entries(options?.headers ?? {}).filter(([name]) => !names.has(name.toLowerCase()));
    return stream(model, context, { ...options, headers: { ...Object.fromEntries(kept), ...secret }, ...(fetchOf ? { fetch: fetchOf() } : {}) });
  };
}
