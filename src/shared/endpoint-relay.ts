/**
 * The routed-endpoint transport of docs/custom-models.md "Reach": five calls with one schema, carried by four families.
 * `user.endpoint.*` (remote engine to its pinned client), `endpoint.serve.*` (main to this computer's engine),
 * `endpoint.viaHost.*` (this computer's engine to main) and `endpoint.execute.*` (main to the engine on the endpoint's host).
 * Only `open` differs per family, by how it names the endpoint.
 */

export const ENDPOINT_CALLS = ['open', 'write', 'head', 'read', 'close'] as const;
export type EndpointCall = (typeof ENDPOINT_CALLS)[number];

export const ENDPOINT_CHUNK_MAX_BYTES: number = 256 * 1024;
export const ENDPOINT_BODY_MAX_BYTES: number = 64 * 1024 * 1024;
/** Requests a device may hold open at each host's executor; main admits no more than this to one host, whoever asks. */
export const ENDPOINT_OPEN_MAX_PER_HOST = 8;
/** Of ENDPOINT_OPEN_MAX_PER_HOST, the slots relayed askers never take, so this computer's own chats always have them. */
export const ENDPOINT_OPEN_LOCAL_RESERVED = 2;
/** Requests main holds waiting for a slot at one host, and how long each waits before it is refused `too-many-open`. */
export const ENDPOINT_QUEUE_MAX_PER_HOST = 16;
export const ENDPOINT_QUEUE_WAIT_MS = 15_000;
export const ENDPOINT_HANDLE_IDLE_MS = 60_000;
/** How many expired handles each hop still answers `expired` rather than `unknown-handle`. */
export const ENDPOINT_EXPIRED_REMEMBERED = 256;
/** The executor pauses its upstream reader while more than this is buffered and unread. */
export const ENDPOINT_BUFFER_HIGH_WATER_BYTES: number = 1024 * 1024;
/** A pending `head` or `read` answers empty-handed after this, well inside every hop's call timeout; the caller asks again. */
export const ENDPOINT_POLL_MS = 20_000;
export const ENDPOINT_HEADERS_MAX = 64;
export const ENDPOINT_HEADER_VALUE_MAX = 8192;
export const ENDPOINT_HEADER_NAME_PATTERN: RegExp = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
/** A fetch header value is a ByteString; no CR, LF, NUL or other control but tab. */
export const ENDPOINT_HEADER_VALUE_PATTERN: RegExp = /^[\t\x20-\x7e\x80-\xff]*$/;
export const ENDPOINT_SUFFIX_MAX = 2048;
export const ENDPOINT_URL_MAX = 4096;
export const ENDPOINT_HANDLE_PATTERN: RegExp = /^[0-9a-f]{32}$/;
/** The token this computer's engine answers a relayed route's credential ask with: `dmr_` and 32 random bytes in base64url. */
export const ENDPOINT_TOKEN_PATTERN: RegExp = /^dmr_[A-Za-z0-9_-]{43}$/;
/** An app whose attach lists it serves a relay route of Google Generative AI; a host routes Google through no other app. */
export const USER_ENDPOINT_GOOGLE_FEATURE = 'user.endpoint.google';
/** An app whose attach lists it serves a built-in route's image requests; a host routes an image API through no other app. */
export const USER_ENDPOINT_IMAGES_FEATURE = 'user.endpoint.images';

/**
 * Who asks `endpoint.serve.*`: main sets it on every call from the connection the `user.endpoint.*` call arrived on, never
 * from that call's params. `attachId` changes on each attach of this computer to the host, which ends its tokens.
 */
export interface EndpointAsker { hostId: string; attachId: string }

export type EndpointMethod = 'GET' | 'POST' | 'DELETE';
export type EndpointHeaders = [name: string, value: string][];

/** Whether every hop's parser takes the header; a sender keeps only such headers, since a peer closes the connection on any other. */
export function isEndpointHeader(name: string, value: string): boolean {
  return ENDPOINT_HEADER_NAME_PATTERN.test(name) && value.length <= ENDPOINT_HEADER_VALUE_MAX && ENDPOINT_HEADER_VALUE_PATTERN.test(value);
}

/** `user.endpoint.open`: the remote engine names a definition the pinned client relayed to it, and a path below its base. */
export interface UserEndpointTarget { definitionId: string; suffix: string }
/** `endpoint.serve.open`: the same naming; main adds the asker (see EndpointAsker). */
export type ServeEndpointTarget = UserEndpointTarget;
/**
 * `endpoint.viaHost.open`: this computer's engine names a host and a URL it resolved from its own definition located there.
 * `definitionId` is absent only for a probe of a draft the user has not saved, started from a webview message.
 */
export interface ViaHostEndpointTarget {
  hostId: string;
  url: string;
  definitionId?: string;
  /** The host whose endpoint.serve request this one carries (EndpointAsker.hostId); absent for this computer's own request. */
  askedBy?: string;
}
/** `endpoint.execute.open`: main names the URL on the host it calls. */
export interface ExecuteEndpointTarget { url: string }

export interface EndpointOpenParams<Target> {
  target: Target;
  method: EndpointMethod;
  headers: EndpointHeaders;
  /** The request body's total length; `write` calls deliver exactly this many bytes, in order. */
  bodyBytes: number;
  /** `model` streams without the probe's 15 s total and 2 MiB body caps; `probe` keeps them. */
  purpose: 'model' | 'probe';
}
export interface EndpointOpenResult { handle: string }

export interface EndpointWriteParams { handle: string; offset: number; data: Uint8Array }
export interface EndpointWriteResult { received: number }

export interface EndpointHandleParams { handle: string }

/** `pending` is a poll that ended before the upstream answered; the caller asks again. */
export type EndpointHeadResult =
  | { state: 'pending' }
  | { state: 'answered'; status: number; headers: EndpointHeaders };

/** An empty `data` with `done: false` is a poll that ended without bytes; the caller asks again. */
export interface EndpointReadResult { data: Uint8Array; done: boolean }

/**
 * Why a call was refused. Each hop throws an Error whose message starts with `ENDPOINT_REFUSED:<code>` and the next hop
 * passes it on unchanged, so the remote engine and the picker see the code of the hop that refused.
 */
export const ENDPOINT_REFUSAL_CODES = [
  'not-relayed',
  'outside-base',
  'unknown-handle',
  'expired',
  'too-many-open',
  'body-too-large',
  'bad-token',
  'route-unsupported-api',
  'endpoint-host-offline',
  'endpoint-device-offline',
  'upstream-failed',
] as const;
export type EndpointRefusalCode = (typeof ENDPOINT_REFUSAL_CODES)[number];

export const ENDPOINT_REFUSED_PREFIX = 'ENDPOINT_REFUSED:';

export function endpointRefusal(code: EndpointRefusalCode): Error {
  return new Error(`${ENDPOINT_REFUSED_PREFIX}${code}`);
}

export function endpointRefusalCode(error: unknown): EndpointRefusalCode | undefined {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
  if (message === undefined || !message.startsWith(ENDPOINT_REFUSED_PREFIX)) return undefined;
  const code = message.slice(ENDPOINT_REFUSED_PREFIX.length).split(/\s/, 1)[0];
  return ENDPOINT_REFUSAL_CODES.find((known) => known === code);
}

/** One family's five calls. `Extra` is what the hop adds to every call's params (the asker, for `endpoint.serve.*`). */
export interface EndpointRelayCalls<Target, Extra extends object = object> {
  open(params: EndpointOpenParams<Target> & Extra, signal?: AbortSignal): Promise<EndpointOpenResult>;
  write(params: EndpointWriteParams & Extra, signal?: AbortSignal): Promise<EndpointWriteResult>;
  head(params: EndpointHandleParams & Extra, signal?: AbortSignal): Promise<EndpointHeadResult>;
  read(params: EndpointHandleParams & Extra, signal?: AbortSignal): Promise<EndpointReadResult>;
  close(params: EndpointHandleParams & Extra): Promise<void>;
}
