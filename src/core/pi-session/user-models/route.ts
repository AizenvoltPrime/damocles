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

/**
 * The APIs whose pi-ai stream sends every request through `options.fetch` with the key in a header this computer can swap, and
 * the one path below the base each stream requests (pinned against pi-ai and its SDKs by route-drift.test.ts). An allowlist:
 * an API that ignores a custom fetch (Bedrock's SDK) would send from the wrong machine, one that refuses it (Google's) would
 * fail every request, and any other path would let a host use the key for more than a model call.
 */
export const ROUTED_API_SUFFIXES: Readonly<Record<string, readonly string[]>> = {
  'openai-completions': ['/chat/completions'],
  'openai-responses': ['/responses'],
  'anthropic-messages': ['/v1/messages?beta=true'],
  'mistral-conversations': ['/v1/chat/completions'],
  'pi-messages': ['/messages'],
};

export const ROUTED_APIS: ReadonlySet<string> = new Set(Object.keys(ROUTED_API_SUFFIXES));

/** Whether `suffix` is the request a routed API's stream sends; anything else a host names is refused. */
export function routedSuffix(api: string, suffix: string): boolean {
  return Object.hasOwn(ROUTED_API_SUFFIXES, api) && ROUTED_API_SUFFIXES[api]!.includes(suffix);
}

export function routedApi(api: string): boolean {
  return ROUTED_APIS.has(api);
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

// the one query a routed request may carry: the Anthropic SDK's beta messages call
const ALLOWED_QUERIES: ReadonlySet<string> = new Set(['beta=true']);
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
 * character or a byte from 0x80 up in either case, and no query but `beta=true`; the parsed result must keep the base's origin
 * and stay below its path.
 */
export function confinedUrl(baseUrl: string, suffix: unknown): URL | undefined {
  if (typeof suffix !== 'string' || suffix.length === 0 || suffix.length > ENDPOINT_SUFFIX_MAX || !suffix.startsWith('/')) return undefined;
  for (let index = 0; index < suffix.length; index++) {
    const code = suffix.charCodeAt(index);
    if (code <= 0x20 || code >= 0x7f || code === 0x5c || code === 0x40 || code === 0x23) return undefined;
  }
  const base = baseOf(baseUrl);
  if (base === undefined) return undefined;
  const queryAt = suffix.indexOf('?');
  const path = queryAt === -1 ? suffix : suffix.slice(0, queryAt);
  if (queryAt !== -1 && !ALLOWED_QUERIES.has(suffix.slice(queryAt + 1))) return undefined;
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
/** Where a request carries the token in place of the key: `authorization` as `Bearer <token>`, or `x-api-key`. */
const TOKEN_HEADERS: ReadonlySet<string> = new Set(['authorization', 'x-api-key']);

/** The headers `routedFetch` sends: the allowlist and the token headers, each one the wire carries. */
export function routedRequestHeaders(headers: Headers): EndpointHeaders {
  const kept: EndpointHeaders = [];
  headers.forEach((value, name) => {
    if ((FORWARDED_REQUEST_HEADERS.has(name) || TOKEN_HEADERS.has(name)) && isEndpointHeader(name, value)) kept.push([name, value]);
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
      if (suffix === undefined || confinedUrl(definition.baseUrl, suffix) === undefined || !routedSuffix(definition.api, suffix)) throw endpointRefusal('outside-base');
      return { target: { definitionId: definition.id, suffix }, headers: routedRequestHeaders(headers) };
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

/** The token a header presents: `x-api-key` as the value, `authorization` as `Bearer <token>`. */
function presentedToken(name: string, value: string): string | undefined {
  if (name === 'x-api-key') return value;
  return /^Bearer /i.test(value) ? value.slice('Bearer '.length) : undefined;
}

/** The key as the definition's API places it: Anthropic's `x-api-key` (and `authorization` with authHeader), else a bearer. */
function credentialHeaders(api: string, authHeader: boolean | undefined, key: string): EndpointHeaders {
  if (api === 'anthropic-messages') return authHeader ? [['x-api-key', key], ['authorization', `Bearer ${key}`]] : [['x-api-key', key]];
  return [['authorization', `Bearer ${key}`]];
}

/** A definition of this computer's source as serving reads it. */
export interface ServedDefinition {
  id: string;
  baseUrl: string;
  api: string;
  authHeader?: boolean;
  location: EndpointLocation;
  /**
   * A built-in provider's gateway route: the address of each routed API, which a request's suffix picks. The host holds the
   * device's own credential for a built-in provider, so its request carries it and nothing is swapped.
   */
  builtinBases?: Readonly<Record<string, string>>;
}

/** The routed API whose one request `suffix` is, among those a built-in route serves. */
function builtinApiOf(bases: Readonly<Record<string, string>>, suffix: string): string | undefined {
  return Object.keys(bases).find((api) => routedSuffix(api, suffix));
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
      const url = api === undefined ? undefined : confinedUrl(builtin?.[api] ?? definition.baseUrl, suffix);
      // a host asks only for the model call its API's stream makes: no other path, method or purpose gets the key
      if (api === undefined || url === undefined || !routedSuffix(api, suffix) || params.method !== 'POST' || params.purpose !== 'model') throw endpointRefusal('outside-base');
      const method = 'POST';
      const purpose = 'model';
      const inbound = checkedHeaders(params.headers);
      let headers: EndpointHeaders;
      if (builtin !== undefined) {
        headers = inbound.filter(([name]) => FORWARDED_REQUEST_HEADERS.has(name) || TOKEN_HEADERS.has(name));
      } else {
        const expected = tokens.get(key)?.get(definition.id);
        const presented = inbound.filter(([name]) => TOKEN_HEADERS.has(name));
        if (expected === undefined || presented.length === 0 || !presented.every(([name, value]) => {
          const token = presentedToken(name, value);
          return token !== undefined && tokensEqual(token, expected);
        })) throw endpointRefusal('bad-token');
        const credential = await deps.credential(definition.id);
        // a detach, a relayed set without it or a moved definition while the key resolved: its key never goes to `url`
        const now = routable(params.asker, definition.id);
        if (now === undefined || !sameServedAddress(now, definition)) throw endpointRefusal('not-relayed');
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
      if (definition === undefined || definition.builtinBases !== undefined || !routedApi(definition.api) || (await deps.credential(definition.id)) === undefined) return { type: 'none' };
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
