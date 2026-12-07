// Routed endpoints (docs/custom-models.md "Reach"): the fetch a relayed provider's requests go through, and this
// computer's serving of the requests a host sends for a definition it relayed with route `relay`.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ENDPOINT_BODY_MAX_BYTES,
  ENDPOINT_CHUNK_MAX_BYTES,
  ENDPOINT_HEADERS_MAX,
  ENDPOINT_REFUSAL_CODES,
  ENDPOINT_SUFFIX_MAX,
  ENDPOINT_URL_MAX,
  USER_ENDPOINT_GOOGLE_FEATURE,
  USER_ENDPOINT_IMAGES_FEATURE,
  endpointRefusal,
  isEndpointHeader,
  type EndpointAsker,
  type EndpointHeaders,
  type EndpointMethod,
  type EndpointRefusalCode,
  type EndpointRelayCalls,
  type ServeEndpointTarget,
  type UserEndpointTarget,
  type ViaHostEndpointTarget,
} from '../../../shared/endpoint-relay';
import type { BrokerAnswer } from '../../../shared/remote-user';
import type { EndpointLocation } from '../../../shared/user-models';
import { log } from '../../logger';
import {
  EndpointHandles,
  checkedHeaders,
  checkedMethod,
  localUpstream,
  upstreamFailureCause,
  type EndpointStreamOptions,
  type EndpointStreamRequest,
  type EndpointUpstream,
  type UpstreamFailureCause,
} from './endpoint-executor';

/** The one request a routed API's stream sends, the query it carries, and the headers its key travels in. */
export interface RouteRule {
  /** The path below the base: the same for every model, or composed from a model id (undefined for an id it cannot be). */
  path: string | ((modelId: string) => string | undefined);
  /** The request's query, the only one a request of the API may carry. */
  query?: string;
  /**
   * Where the key travels. A user definition's request carries the token there, which this computer swaps for the key; on a
   * built-in route they only mark which of the request's own credential headers pass.
   */
  tokenHeaders: readonly string[];
  /** An image API: only a built-in route takes it, and only for a provider pi's catalog gives image models of it. */
  images?: true;
  /** The FEATURES name an app's attach lists when its computer serves the API's route; a host routes it through no other app. */
  feature?: string;
}

const BEARER_OR_KEY: readonly string[] = ['authorization', 'x-api-key'];
// the ids @google/genai puts in the path as `models/<id>` unchanged: `tModel` passes `models/…` and `tunedModels/…` verbatim and refuses `..`
const GOOGLE_MODEL_ID = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The APIs whose pi-ai stream or image request sends every request through `options.fetch` with the key in a header, and the
 * one request each makes (pinned against pi-ai and its SDKs by route-drift.test.ts). An allowlist: an API that ignores a custom
 * fetch (Bedrock's SDK) would send from the wrong machine, and any other path or query would let a host use the key for more
 * than a model call.
 */
export const ROUTE_RULES: Readonly<Record<string, RouteRule>> = {
  'openai-completions': { path: '/chat/completions', tokenHeaders: BEARER_OR_KEY },
  'openai-responses': { path: '/responses', tokenHeaders: BEARER_OR_KEY },
  'anthropic-messages': { path: '/v1/messages', query: 'beta=true', tokenHeaders: BEARER_OR_KEY },
  'mistral-conversations': { path: '/v1/chat/completions', tokenHeaders: BEARER_OR_KEY },
  'pi-messages': { path: '/messages', tokenHeaders: BEARER_OR_KEY },
  'google-generative-ai': {
    path: (modelId) => (GOOGLE_MODEL_ID.test(modelId) ? `/models/${modelId}:streamGenerateContent` : undefined),
    query: 'alt=sse',
    tokenHeaders: ['x-goog-api-key'],
    feature: USER_ENDPOINT_GOOGLE_FEATURE,
  },
  // pi-ai's `postJsonRequest`: one POST with the key as a bearer and the model id in the body only
  'openrouter-chat-images': { path: '/chat/completions', tokenHeaders: ['authorization'], images: true, feature: USER_ENDPOINT_IMAGES_FEATURE },
  'openrouter-images': { path: '/images', tokenHeaders: ['authorization'], images: true, feature: USER_ENDPOINT_IMAGES_FEATURE },
};

export const ROUTED_APIS: ReadonlySet<string> = new Set(Object.keys(ROUTE_RULES));

function ruleOf(api: string): RouteRule | undefined {
  return Object.hasOwn(ROUTE_RULES, api) ? ROUTE_RULES[api] : undefined;
}

/** A rule's request for `modelId`, path and query; undefined for an id its path cannot name or a suffix past ENDPOINT_SUFFIX_MAX. */
function ruleSuffix(rule: RouteRule, modelId: string): string | undefined {
  const path = typeof rule.path === 'string' ? rule.path : rule.path(modelId);
  if (path === undefined) return undefined;
  const suffix = rule.query === undefined ? path : `${path}?${rule.query}`;
  return suffix.length <= ENDPOINT_SUFFIX_MAX ? suffix : undefined;
}

/** Whether `suffix` is the request a routed API's stream sends for one of `modelIds`; anything else a host names is refused. */
export function routedSuffix(api: string, suffix: string, modelIds: readonly string[]): boolean {
  const rule = ruleOf(api);
  if (rule === undefined) return false;
  return typeof rule.path === 'string' ? ruleSuffix(rule, '') === suffix : modelIds.some((id) => ruleSuffix(rule, id) === suffix);
}

/** Any routed API, a chat stream or an image request, whose request this computer serves for a host. */
export function routedApi(api: string): boolean {
  return ROUTED_APIS.has(api);
}

/** A routed chat API: its stream takes `options.fetch`, so a user definition of it can send through another machine. */
export function routedChatApi(api: string): boolean {
  const rule = ruleOf(api);
  return rule !== undefined && rule.images !== true;
}

/**
 * The model ids of a user definition of `api` whose requests can go through another machine, each composing a confined suffix;
 * undefined for an API no relay route takes.
 */
export function routedDefinition(api: string, modelIds: readonly string[]): string[] | undefined {
  const rule = ruleOf(api);
  if (rule === undefined || rule.images === true) return undefined;
  return modelIds.filter((id) => ruleSuffix(rule, id) !== undefined);
}

/** A routed API whose request names no model, which a built-in provider's gateway route takes, since it relays no model list. */
export function builtinRoutedApi(api: string): boolean {
  return typeof ruleOf(api)?.path === 'string';
}

/** The one request of a routed API whose request names no model; undefined for any other API. */
export function builtinRequestOf(api: string): string | undefined {
  const rule = ruleOf(api);
  return rule === undefined || typeof rule.path !== 'string' ? undefined : ruleSuffix(rule, '');
}

/** Whether an app whose attach listed `features` serves a route of `api` on its computer (`RouteRule.feature`). */
export function clientServesRoute(api: string, features: readonly string[] | undefined): boolean {
  const feature = ruleOf(api)?.feature;
  return feature === undefined || features?.includes(feature) === true;
}

/** A routed image API, which a built-in route serves only for a provider pi's catalog gives image models of it. */
export function routedImageApi(api: string): boolean {
  return ruleOf(api)?.images === true;
}

function tokenHeadersOf(api: string): readonly string[] {
  return ruleOf(api)?.tokenHeaders ?? [];
}

const API_NAMES: Readonly<Record<string, string>> = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'openai-codex-responses': 'OpenAI Codex Responses',
  'azure-openai-responses': 'Azure OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Generative AI',
  'google-vertex': 'Google Vertex AI',
  'bedrock-converse-stream': 'Amazon Bedrock',
  'mistral-conversations': 'Mistral',
};

/** An API's name as the reason lines show it; an API Damocles does not name shows as its id. */
export function apiDisplayName(api: string): string {
  return API_NAMES[api] ?? api;
}

// percent escapes a suffix may not hold: `.`, `/`, `\`, `@`, `%`
const FORBIDDEN_ESCAPES: ReadonlySet<number> = new Set([0x2e, 0x2f, 0x5c, 0x40, 0x25]);

/** The base an endpoint's requests stay below: an http(s) address with no user name, password, query or fragment. */
function baseOf(baseUrl: string): { origin: string; prefix: string } | undefined {
  if (!URL.canParse(baseUrl)) return undefined;
  const base = new URL(baseUrl);
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || base.username !== '' || base.password !== '' || base.search !== '' || base.hash !== '') return undefined;
  return { origin: base.origin, prefix: base.pathname.replace(/\/+$/, '') };
}

function belowPrefix(pathname: string, prefix: string): boolean {
  return pathname.startsWith(`${prefix}/`);
}

/** Whether a path segment holds a dot segment, a malformed escape or an escape of a character a suffix may not name. */
function segmentRefused(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return true;
  for (let at = segment.indexOf('%'); at !== -1; at = segment.indexOf('%', at + 1)) {
    const hex = segment.slice(at + 1, at + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return true;
    const byte = Number.parseInt(hex, 16);
    // a byte from 0x80 up could be part of an overlong UTF-8 form of `.` or `/` (%c0%ae) that a server decodes leniently
    if (byte < 0x20 || byte >= 0x7f || FORBIDDEN_ESCAPES.has(byte)) return true;
  }
  return false;
}

/**
 * The URL a host's request names: `suffix` below the definition's base, or undefined. A suffix starts with `/`, holds only
 * printable ASCII without `\`, `@` or `#`, no empty, `.` or `..` segment, no escape of `.`, `/`, `\`, `@`, `%`, a control
 * character or a byte from 0x80 up in either case, and no query but the one `api`'s rule names; the parsed result must keep the
 * base's origin and stay below its path.
 */
export function confinedUrl(baseUrl: string, suffix: unknown, api: string): URL | undefined {
  if (typeof suffix !== 'string' || suffix.length === 0 || suffix.length > ENDPOINT_SUFFIX_MAX || !suffix.startsWith('/')) return undefined;
  for (let index = 0; index < suffix.length; index++) {
    const code = suffix.charCodeAt(index);
    if (code <= 0x20 || code >= 0x7f || code === 0x5c || code === 0x40 || code === 0x23) return undefined;
  }
  const base = baseOf(baseUrl);
  if (base === undefined) return undefined;
  const queryAt = suffix.indexOf('?');
  const path = queryAt === -1 ? suffix : suffix.slice(0, queryAt);
  if (queryAt !== -1 && suffix.slice(queryAt + 1) !== ruleOf(api)?.query) return undefined;
  if (path.slice(1).split('/').some(segmentRefused)) return undefined;
  const composed = `${base.origin}${base.prefix}${suffix}`;
  if (composed.length > ENDPOINT_URL_MAX || !URL.canParse(composed)) return undefined;
  const url = new URL(composed);
  if (url.origin !== base.origin || url.username !== '' || url.password !== '' || url.hash !== '' || !belowPrefix(url.pathname, base.prefix)) return undefined;
  return url;
}

/** The suffix of a request URL pi composed from a definition's base, or undefined when it leaves the base. */
export function suffixOf(baseUrl: string, url: URL): string | undefined {
  const base = baseOf(baseUrl);
  if (base === undefined || url.origin !== base.origin || url.username !== '' || url.password !== '' || url.hash !== '' || !belowPrefix(url.pathname, base.prefix)) return undefined;
  return `${url.pathname.slice(base.prefix.length)}${url.search}`;
}

/** The request headers a host's request keeps; everything else, a header named like a configured header included, is dropped. */
export const FORWARDED_REQUEST_HEADERS: ReadonlySet<string> = new Set(['content-type', 'accept', 'anthropic-version', 'anthropic-beta', 'openai-beta', 'user-agent']);
/** The headers `routedFetch` sends: the allowlist and the API's token headers, each one the wire carries. */
export function routedRequestHeaders(api: string, headers: Headers): EndpointHeaders {
  const tokenHeaders = tokenHeadersOf(api);
  const kept: EndpointHeaders = [];
  headers.forEach((value, name) => {
    if ((FORWARDED_REQUEST_HEADERS.has(name) || tokenHeaders.includes(name)) && isEndpointHeader(name, value)) kept.push([name, value]);
  });
  return kept;
}

// hop-by-hop and length headers, which the executing machine's fetch sets itself
const HOP_HEADERS: ReadonlySet<string> = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection']);

function ownRequestHeaders(headers: Headers): EndpointHeaders {
  const kept: EndpointHeaders = [];
  headers.forEach((value, name) => {
    if (!HOP_HEADERS.has(name)) kept.push([name, value]);
  });
  if (kept.length > ENDPOINT_HEADERS_MAX || kept.some(([name, value]) => !isEndpointHeader(name, value))) throw new Error('A request to an endpoint on a host holds headers the relay does not carry');
  return kept;
}

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

// the transport error code each upstream cause reads as, so a probe through another machine classifies it as one here
const CAUSE_CODES: Readonly<Record<UpstreamFailureCause, string | undefined>> = {
  refused: 'ECONNREFUSED',
  notFound: 'ENOTFOUND',
  tls: 'ERR_TLS_CERT_ALTNAME_INVALID',
  handshake: 'EPROTO',
  reset: 'ECONNRESET',
  timedOut: 'UND_ERR_CONNECT_TIMEOUT',
  tooLarge: undefined,
  other: undefined,
};

/** The refusal code an error's text carries anywhere, which pi's SDK wrappers keep in their message. */
export function refusalCodeIn(error: unknown): EndpointRefusalCode | undefined {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
  const named = message === undefined ? undefined : /ENDPOINT_REFUSED:([a-z-]+)/.exec(message)?.[1];
  return ENDPOINT_REFUSAL_CODES.find((code) => code === named);
}

function relayError(err: unknown, refused: ((code: EndpointRefusalCode) => void) | undefined): unknown {
  const code = refusalCodeIn(err);
  if (code !== undefined) refused?.(code);
  const cause = upstreamFailureCause(err);
  const transport = cause === undefined ? undefined : CAUSE_CODES[cause];
  if (transport === undefined || !(err instanceof Error)) return err;
  return Object.assign(new Error(err.message, { cause: err }), { code: transport });
}

interface RelayFetchSpec<Target> {
  calls: EndpointRelayCalls<Target>;
  purpose: EndpointStreamRequest['purpose'];
  /** The target and headers of a request to `url`; throws a refusal for one that must not leave. */
  prepare: (url: URL, headers: Headers) => { target: Target; headers: EndpointHeaders };
  refused?: (code: EndpointRefusalCode) => void;
}

/**
 * A fetch that runs each request through the five calls: open, the body in chunks of at most 256 KiB, `head` until answered,
 * then a body fed by one non-empty `read` per pull. The caller's abort and a cancel of the body send `close`.
 */
function relayFetch<Target>(spec: RelayFetchSpec<Target>): typeof fetch {
  const { calls } = spec;
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const signal = request.signal;
    signal.throwIfAborted();
    const method: EndpointMethod = checkedMethod(request.method.toUpperCase());
    const { target, headers } = spec.prepare(new URL(request.url), request.headers);
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength > ENDPOINT_BODY_MAX_BYTES) throw endpointRefusal('body-too-large');
    let handle: string;
    try {
      ({ handle } = await calls.open({ target, method, headers, bodyBytes: body.byteLength, purpose: spec.purpose }, signal));
    } catch (err) {
      throw relayError(err, spec.refused);
    }
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', close);
      calls.close({ handle }).catch((err: unknown) => log('[endpoint] closing a routed request failed: %s', err instanceof Error ? err.message : String(err)));
    };
    signal.addEventListener('abort', close, { once: true });
    try {
      signal.throwIfAborted();
      for (let offset = 0; offset < body.byteLength; offset += ENDPOINT_CHUNK_MAX_BYTES) {
        await calls.write({ handle, offset, data: body.subarray(offset, offset + ENDPOINT_CHUNK_MAX_BYTES) }, signal);
      }
      let head = await calls.head({ handle }, signal);
      while (head.state === 'pending') head = await calls.head({ handle }, signal);
      if (NULL_BODY_STATUSES.has(head.status)) {
        close();
        return new Response(null, { status: head.status, headers: head.headers });
      }
      const stream = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            for (;;) {
              const { data, done } = await calls.read({ handle }, signal);
              if (data.byteLength > 0) controller.enqueue(data);
              if (done) {
                controller.close();
                close();
                return;
              }
              if (data.byteLength > 0) return;
            }
          } catch (err) {
            close();
            throw relayError(err, spec.refused);
          }
        },
        cancel: () => close(),
      }, { highWaterMark: 0 });
      return new Response(stream, { status: head.status, headers: head.headers });
    } catch (err) {
      close();
      throw relayError(err, spec.refused);
    }
  };
}

export interface RoutedDefinition {
  id: string;
  /** The relayed base URL pi composes each request URL from. */
  baseUrl: string;
  api: string;
  /** The model ids a request of an API whose path names the model may name. */
  modelIds: readonly string[];
}

/**
 * A remote engine's fetch for a definition its client relayed with route `relay`: each request names the definition and its
 * path below the relayed base (refused before anything is sent unless it is the API's own model call), with the allowlisted
 * headers and the token; the client's computer runs it. `refused` hears each refusal code, `bad-token` among them.
 */
export function routedFetch(definition: RoutedDefinition, calls: EndpointRelayCalls<UserEndpointTarget>, refused?: (code: EndpointRefusalCode) => void): typeof fetch {
  return relayFetch({
    calls,
    purpose: 'model',
    prepare: (url, headers) => {
      const suffix = suffixOf(definition.baseUrl, url);
      if (suffix === undefined || confinedUrl(definition.baseUrl, suffix, definition.api) === undefined || !routedSuffix(definition.api, suffix, definition.modelIds)) throw endpointRefusal('outside-base');
      return { target: { definitionId: definition.id, suffix }, headers: routedRequestHeaders(definition.api, headers) };
    },
    ...(refused ? { refused } : {}),
  });
}

/**
 * This computer's fetch for its own definition located on a host, or a probe of a draft located there: the URL and the headers
 * this computer's pi composed, run by the engine on that host. Main checks the URL against the definition before it forwards.
 */
export function viaHostFetch(hostId: string, definitionId: string | undefined, calls: EndpointRelayCalls<ViaHostEndpointTarget>, purpose: EndpointStreamRequest['purpose']): typeof fetch {
  return relayFetch({
    calls,
    purpose,
    prepare: (url, headers) => ({ target: { hostId, url: url.href, ...(definitionId !== undefined ? { definitionId } : {}) }, headers: ownRequestHeaders(headers) }),
  });
}

/** An upstream that is another hop's handle: each call passes through, and only the caller's abort stops one. */
export async function relayUpstream<Target>(calls: EndpointRelayCalls<Target>, open: Parameters<EndpointRelayCalls<Target>['open']>[0], signal?: AbortSignal): Promise<EndpointUpstream> {
  const { handle } = await calls.open(open, signal);
  const close = (): void => {
    calls.close({ handle }).catch((err: unknown) => log('[endpoint] closing a request on a host failed: %s', err instanceof Error ? err.message : String(err)));
  };
  if (signal?.aborted) {
    close();
    throw signal.reason;
  }
  return {
    write: async (offset, data, signal) => (await calls.write({ handle, offset, data }, signal)).received,
    head: (signal) => calls.head({ handle }, signal),
    read: (signal) => calls.read({ handle }, signal),
    close,
  };
}

/** A relayed route's token in place of the key, of the form ENDPOINT_TOKEN_PATTERN takes. */
export function mintEndpointToken(): string {
  return `dmr_${randomBytes(32).toString('base64url')}`;
}

function tokensEqual(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The token a header presents: `x-api-key` and `x-goog-api-key` as the value, `authorization` as `Bearer <token>`. */
function presentedToken(name: string, value: string): string | undefined {
  if (name === 'x-api-key' || name === 'x-goog-api-key') return value;
  return /^Bearer /i.test(value) ? value.slice('Bearer '.length) : undefined;
}

/**
 * The key as the definition's API places it: Anthropic's `x-api-key` and Google's `x-goog-api-key`, each with `authorization`
 * too under authHeader (pi's `withConfiguredAuth` adds the bearer for any API), else a bearer.
 */
function credentialHeaders(api: string, authHeader: boolean | undefined, key: string): EndpointHeaders {
  const own = api === 'anthropic-messages' ? 'x-api-key' : api === 'google-generative-ai' ? 'x-goog-api-key' : undefined;
  if (own !== undefined) return authHeader ? [[own, key], ['authorization', `Bearer ${key}`]] : [[own, key]];
  return [['authorization', `Bearer ${key}`]];
}

/** A definition of this computer's source as serving reads it. */
export interface ServedDefinition {
  id: string;
  baseUrl: string;
  api: string;
  authHeader?: boolean;
  location: EndpointLocation;
  /** The ids of this computer's copy of the definition's models; absent on a built-in route, whose APIs' requests name no model. */
  modelIds?: readonly string[];
  /**
   * A built-in provider's gateway route: the address of each routed API, which a request's suffix picks. The host holds the
   * device's own credential for a built-in provider, so its request carries it and nothing is swapped.
   */
  builtinBases?: Readonly<Record<string, string>>;
}

/**
 * The routed API whose one request `suffix` is, among those a built-in route serves. A suffix names one API, so APIs sharing a
 * request share an address: `servedBuiltinBases` serves only the first of them in ROUTE_RULES.
 */
function builtinApiOf(bases: Readonly<Record<string, string>>, suffix: string): string | undefined {
  return Object.keys(bases).find((api) => builtinRequestOf(api) === suffix);
}

/** What this computer sends with a definition's requests: the key pi resolves (the keyless placeholder included) and each configured header. */
export interface ServedCredential {
  key: string;
  headers: EndpointHeaders;
}

export interface EndpointServeDeps {
  /** This computer's relayed definition by id, as its source offers it to hosts. */
  definition: (id: string) => ServedDefinition | undefined;
  /** The definition's key and configured headers on this computer; undefined when it has no key. */
  credential: (id: string) => Promise<ServedCredential | undefined>;
  /** The engine on the host a definition is located on, through main; absent outside the desktop app. */
  viaHost: EndpointRelayCalls<ViaHostEndpointTarget> | undefined;
  stream?: EndpointStreamOptions & { idleMs?: number };
}

/** `endpoint.serve.*` on this computer, with what main tells it of each attach. */
export interface EndpointServe extends EndpointRelayCalls<ServeEndpointTarget, { asker: EndpointAsker }> {
  /** The definitions main last relayed to the attach with route `relay`; a token of one no longer listed ends. */
  relayed(asker: EndpointAsker, definitionIds: readonly string[]): void;
  /** The broker's answer for a relayed route: the attach's token for the definition, or none. */
  token(asker: EndpointAsker, definitionId: string): Promise<BrokerAnswer>;
  /** The attach ended: its tokens end and its requests close. */
  detach(asker: EndpointAsker): void;
  dispose(): void;
}

function askerKey(asker: EndpointAsker): string {
  return JSON.stringify([asker.hostId, asker.attachId]);
}

/** Whether two reads of a definition send its key to the same address, the same way, from the same machine. */
function sameServedAddress(a: ServedDefinition, b: ServedDefinition): boolean {
  const host = (location: EndpointLocation): string | undefined => (location.kind === 'host' ? location.hostId : undefined);
  return a.baseUrl === b.baseUrl && a.api === b.api && a.authHeader === b.authHeader && a.location.kind === b.location.kind && host(a.location) === host(b.location);
}

/**
 * Serves a host's requests for this computer's definitions: only a definition relayed to that attach with route `relay`,
 * only a path below its base, only the allowlisted headers and only with that attach's token, which is swapped here for the
 * real key and configured headers. Runs the request here, or on the host the definition is located on through `viaHost`.
 */
export function createEndpointServe(deps: EndpointServeDeps): EndpointServe {
  const handles = new EndpointHandles(deps.stream?.idleMs);
  const relayedIds = new Map<string, ReadonlySet<string>>();
  const tokens = new Map<string, Map<string, string>>();
  const routable = (asker: EndpointAsker, definitionId: unknown): ServedDefinition | undefined => {
    if (typeof definitionId !== 'string' || relayedIds.get(askerKey(asker))?.has(definitionId) !== true) return undefined;
    return deps.definition(definitionId);
  };
  return {
    async open(params, signal) {
      const key = askerKey(params.asker);
      const definition = routable(params.asker, params.target.definitionId);
      if (definition === undefined) throw endpointRefusal('not-relayed');
      const suffix = params.target.suffix;
      const builtin = definition.builtinBases;
      const api = builtin === undefined ? definition.api : builtinApiOf(builtin, suffix);
      if (api !== undefined && !routedApi(api)) throw endpointRefusal('route-unsupported-api');
      const url = api === undefined ? undefined : confinedUrl(builtin?.[api] ?? definition.baseUrl, suffix, api);
      // a host asks only for the model call its API's stream makes: no other path, method or purpose gets the key, nor a model
      // outside this computer's copy where the API's path names it (Google); other APIs carry the model in the body, unchecked
      if (api === undefined || url === undefined || !routedSuffix(api, suffix, definition.modelIds ?? []) || params.method !== 'POST' || params.purpose !== 'model') throw endpointRefusal('outside-base');
      const method = 'POST';
      const purpose = 'model';
      const inbound = checkedHeaders(params.headers);
      const tokenHeaders = tokenHeadersOf(api);
      let headers: EndpointHeaders;
      if (builtin !== undefined) {
        headers = inbound.filter(([name]) => FORWARDED_REQUEST_HEADERS.has(name) || tokenHeaders.includes(name));
      } else {
        const expected = tokens.get(key)?.get(definition.id);
        const presented = inbound.filter(([name]) => tokenHeaders.includes(name));
        if (expected === undefined || presented.length === 0 || !presented.every(([name, value]) => {
          const token = presentedToken(name, value);
          return token !== undefined && tokensEqual(token, expected);
        })) throw endpointRefusal('bad-token');
        const credential = await deps.credential(definition.id);
        // a detach, a relayed set without it or a moved definition while the key resolved: its key never goes to `url`
        const now = routable(params.asker, definition.id);
        if (now === undefined || !sameServedAddress(now, definition)) throw endpointRefusal('not-relayed');
        // nor for a model the definition dropped meanwhile
        if (!routedSuffix(api, suffix, now.modelIds ?? [])) throw endpointRefusal('outside-base');
        if (tokens.get(key)?.get(definition.id) !== expected) throw endpointRefusal('bad-token');
        // the key went since the token was minted: the host's next ask is answered none
        if (credential === undefined) throw endpointRefusal('bad-token');
        const configured = new Set(credential.headers.map(([name]) => name.toLowerCase()));
        headers = [
          ...inbound.filter(([name]) => FORWARDED_REQUEST_HEADERS.has(name) && !configured.has(name)),
          ...credentialHeaders(definition.api, definition.authHeader, credential.key).filter(([name]) => !configured.has(name)),
          ...credential.headers,
        ];
      }
      const location = definition.location;
      log('[endpoint] serving %s for host %s: %s %s%s', definition.id, params.asker.hostId, method, url.origin, location.kind === 'host' ? ` on host ${location.hostId}` : '');
      const handle = await handles.open({ key, group: params.asker.hostId, subject: definition.id }, params.bodyBytes, async () => {
        if (location.kind !== 'host') return localUpstream({ url: url.href, method, headers, purpose }, params.bodyBytes, deps.stream);
        if (deps.viaHost === undefined) throw endpointRefusal('endpoint-host-offline');
        const target = { hostId: location.hostId, url: url.href, definitionId: definition.id, askedBy: params.asker.hostId };
        return relayUpstream(deps.viaHost, { target, method, headers, bodyBytes: params.bodyBytes, purpose }, signal);
      });
      return { handle };
    },
    write: (params, signal) => handles.write(askerKey(params.asker), params.handle, params.offset, params.data, signal),
    head: (params, signal) => handles.head(askerKey(params.asker), params.handle, signal),
    read: (params, signal) => handles.read(askerKey(params.asker), params.handle, signal),
    close: async (params) => handles.close(askerKey(params.asker), params.handle),
    relayed(asker, definitionIds) {
      const key = askerKey(asker);
      const ids = new Set(definitionIds);
      relayedIds.set(key, ids);
      const held = tokens.get(key);
      for (const id of [...(held?.keys() ?? [])]) if (!ids.has(id)) held!.delete(id);
      // a request already running for a definition no longer relayed stops with it
      handles.closeOwner(key, (subject) => !ids.has(subject));
    },
    async token(asker, definitionId) {
      const definition = routable(asker, definitionId);
      const routedIds = definition === undefined ? undefined : routedDefinition(definition.api, definition.modelIds ?? []);
      // a definition whose path names the model needs one model it can confine; `open` refuses each other model's request
      if (definition === undefined || definition.builtinBases !== undefined || routedIds === undefined || (!builtinRoutedApi(definition.api) && routedIds.length === 0)) return { type: 'none' };
      if ((await deps.credential(definition.id)) === undefined) return { type: 'none' };
      // the attach may have ended or the set changed while the credential resolved
      if (routable(asker, definitionId) === undefined) return { type: 'none' };
      const key = askerKey(asker);
      let held = tokens.get(key);
      if (held === undefined) {
        held = new Map();
        tokens.set(key, held);
      }
      let token = held.get(definition.id);
      if (token === undefined) {
        token = mintEndpointToken();
        held.set(definition.id, token);
      }
      return { type: 'api_key', key: token };
    },
    detach(asker) {
      const key = askerKey(asker);
      relayedIds.delete(key);
      tokens.delete(key);
      handles.closeOwner(key);
    },
    dispose() {
      relayedIds.clear();
      tokens.clear();
      handles.dispose();
    },
  };
}
