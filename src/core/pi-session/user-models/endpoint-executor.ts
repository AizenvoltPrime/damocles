// The one executor of requests to a user's endpoint; it must reach the loopback and private addresses users run models on.
import { randomBytes } from 'node:crypto';
import {
  ENDPOINT_BODY_MAX_BYTES,
  ENDPOINT_BUFFER_HIGH_WATER_BYTES,
  ENDPOINT_CHUNK_MAX_BYTES,
  ENDPOINT_EXPIRED_REMEMBERED,
  ENDPOINT_HANDLE_IDLE_MS,
  ENDPOINT_HANDLE_PATTERN,
  ENDPOINT_HEADERS_MAX,
  ENDPOINT_OPEN_MAX_PER_HOST,
  ENDPOINT_POLL_MS,
  ENDPOINT_REFUSED_PREFIX,
  ENDPOINT_URL_MAX,
  endpointRefusal,
  isEndpointHeader,
  type EndpointHeadResult,
  type EndpointHeaders,
  type EndpointMethod,
  type EndpointOpenParams,
  type EndpointReadResult,
  type EndpointRelayCalls,
  type ExecuteEndpointTarget,
} from '../../../shared/endpoint-relay';
import { hasControlOrBidi, isControlOrBidi } from '../../../shared/user-models';
import { log } from '../../logger';

export interface EndpointRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface ExecutorLimits {
  headersTimeoutMs: number;
  totalTimeoutMs: number;
  maxBodyBytes: number;
}

export const DEFAULT_EXECUTOR_LIMITS: ExecutorLimits = { headersTimeoutMs: 10_000, totalTimeoutMs: 15_000, maxBodyBytes: 2 * 1024 * 1024 };

/** `tls`: the certificate was not trusted; `handshake`: TLS failed before that, as https to a plain http server does. */
export type UnreachableCause = 'refused' | 'notFound' | 'tls' | 'handshake' | 'reset' | 'other';

export type EndpointOutcome =
  | { kind: 'response'; status: number; body: string }
  /** `path`, escaped, only when the redirect stays on the request's origin. */
  | { kind: 'redirect'; status: number; origin: string; path?: string }
  | { kind: 'unreachable'; cause: UnreachableCause; hostPort: string }
  | { kind: 'timedOut'; hostPort: string; afterHeaders: boolean }
  | { kind: 'tooLarge'; hostPort: string }
  | { kind: 'refusedUrl' };

const MAX_ERROR_TEXT = 200;

export { hasControlOrBidi };

function escapedCodePoint(char: string): string {
  const code = char.codePointAt(0)!;
  return isControlOrBidi(code) ? (code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`) : char;
}

/** `text` with every character `hasControlOrBidi` finds escaped as `\uXXXX`, never cut: what the user decides on must be whole. */
export function escapeControlText(text: string): string {
  let out = '';
  for (const char of text) out += escapedCodePoint(char);
  return out;
}

/**
 * `fixedPath` below the base URL, or at its origin when `fromOrigin`. Refuses a base with a user name, password, query or
 * fragment, and a result whose origin is not the base's, so no caller can aim a request elsewhere through its path.
 */
export function endpointUrl(baseUrl: string, fixedPath: string, fromOrigin = false): string | undefined {
  let base: URL;
  try {
    base = new URL(baseUrl.trim());
  } catch {
    return undefined;
  }
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || base.username !== '' || base.password !== '' || base.search !== '' || base.hash !== '') return undefined;
  const prefix = fromOrigin ? base.origin : base.href.replace(/\/+$/, '');
  const composed = `${prefix}${fixedPath}`;
  if (!URL.canParse(composed)) return undefined;
  const url = new URL(composed);
  return url.origin === base.origin ? url.href : undefined;
}

/** Text from an endpoint as a view may show it: at most 200 characters, with control and bidi characters written as `\uXXXX`. */
export function escapeErrorText(text: string): string {
  let out = '';
  for (const char of text) {
    const piece = escapedCodePoint(char);
    if (out.length + piece.length > MAX_ERROR_TEXT) break;
    out += piece;
  }
  return out;
}

/** `host:port` of a URL, with the scheme's default port written out. */
export function hostPortOf(url: URL): string {
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
  return `${url.hostname}:${port}`;
}

function causeCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function unreachableCause(err: unknown): UnreachableCause {
  const code = causeCode(err);
  if (code === undefined) return 'other';
  if (code === 'ECONNREFUSED') return 'refused';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'notFound';
  if (code.startsWith('CERT_') || code.startsWith('ERR_TLS_CERT') || code.includes('SELF_SIGNED') || code.startsWith('UNABLE_TO_')) return 'tls';
  if (code === 'EPROTO' || code.startsWith('ERR_SSL') || code.startsWith('ERR_TLS')) return 'handshake';
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'EPIPE') return 'reset';
  return 'other';
}

class BodyTooLarge extends Error {}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
}

/**
 * Runs one request to a user's endpoint: http and https only, redirects reported and never followed, `headersTimeoutMs` to the
 * response headers, `totalTimeoutMs` in all, and a body read no further than `maxBodyBytes`. A caller's abort rejects.
 */
export async function executeEndpointRequest(
  request: EndpointRequest,
  limits: Partial<ExecutorLimits> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<EndpointOutcome> {
  const bounds = { ...DEFAULT_EXECUTOR_LIMITS, ...limits };
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return { kind: 'refusedUrl' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'refusedUrl' };
  const hostPort = hostPortOf(url);
  const timeout = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, timeout.signal]) : timeout.signal;
  const headersTimer = setTimeout(() => timeout.abort(), bounds.headersTimeoutMs);
  const totalTimer = setTimeout(() => timeout.abort(), bounds.totalTimeoutMs);
  let afterHeaders = false;
  try {
    const response = await fetchImpl(url, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      redirect: 'manual',
      signal,
    });
    clearTimeout(headersTimer);
    afterHeaders = true;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      const target = location === null || !URL.canParse(location, url.href) ? undefined : new URL(location, url);
      if (target !== undefined && target.origin !== 'null') {
        return { kind: 'redirect', status: response.status, origin: target.origin, ...(target.origin === url.origin ? { path: escapeErrorText(target.pathname) } : {}) };
      }
      return { kind: 'response', status: response.status, body: '' };
    }
    const body = await readCapped(response, bounds.maxBodyBytes);
    return { kind: 'response', status: response.status, body };
  } catch (err) {
    if (request.signal?.aborted) throw err;
    if (err instanceof BodyTooLarge) return { kind: 'tooLarge', hostPort };
    if (timeout.signal.aborted || causeCode(err) === 'UND_ERR_CONNECT_TIMEOUT') return { kind: 'timedOut', hostPort, afterHeaders };
    return { kind: 'unreachable', cause: unreachableCause(err), hostPort };
  } finally {
    clearTimeout(headersTimer);
    clearTimeout(totalTimer);
  }
}

/** Why an upstream request failed; it follows the refusal code, so a probe run on another machine keeps its outcome. */
export type UpstreamFailureCause = UnreachableCause | 'timedOut' | 'tooLarge';
const UPSTREAM_FAILURE_CAUSES: readonly UpstreamFailureCause[] = ['refused', 'notFound', 'tls', 'handshake', 'reset', 'other', 'timedOut', 'tooLarge'];

export function upstreamFailure(cause: UpstreamFailureCause): Error {
  return new Error(`${ENDPOINT_REFUSED_PREFIX}upstream-failed ${cause}`);
}

/** The cause an `upstream-failed` refusal names anywhere in an error's text, which an SDK may have wrapped. */
export function upstreamFailureCause(error: unknown): UpstreamFailureCause | undefined {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
  const named = message === undefined ? undefined : /ENDPOINT_REFUSED:upstream-failed (\w+)/.exec(message)?.[1];
  return UPSTREAM_FAILURE_CAUSES.find((cause) => cause === named);
}

// response headers that cross back: what pi's providers read besides the body; fetch already decoded the body, so no encoding or length
const RESPONSE_HEADERS = new Set(['content-type', 'retry-after', 'retry-after-ms', 'x-request-id', 'request-id']);
const RESPONSE_HEADER_PREFIXES = ['x-ratelimit-', 'anthropic-ratelimit-'];

function responseHeaders(headers: Headers, purpose: EndpointStreamRequest['purpose']): EndpointHeaders {
  const kept: EndpointHeaders = [];
  headers.forEach((value, name) => {
    if (kept.length >= ENDPOINT_HEADERS_MAX || !isEndpointHeader(name, value)) return;
    // a probe reports where a redirect goes; a model's request never needs it
    if (RESPONSE_HEADERS.has(name) || RESPONSE_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix)) || (purpose === 'probe' && name === 'location')) kept.push([name, value]);
  });
  return kept;
}

export interface EndpointStreamRequest {
  url: string;
  method: EndpointMethod;
  headers: EndpointHeaders;
  body?: Uint8Array<ArrayBuffer>;
  /** `probe` keeps the 10 s to headers, 15 s in all and 2 MiB body; `model` has no timeout and no cap. */
  purpose: 'model' | 'probe';
}

/** One upstream request as the five calls reach it; `close` aborts it and frees what it holds. */
export interface EndpointUpstream {
  write(offset: number, data: Uint8Array, signal?: AbortSignal): Promise<number>;
  head(signal?: AbortSignal): Promise<EndpointHeadResult>;
  read(signal?: AbortSignal): Promise<EndpointReadResult>;
  close(): void;
}

export interface EndpointStreamOptions {
  fetchImpl?: typeof fetch;
  /** How long a `head` or `read` waits before it answers empty-handed. */
  pollMs?: number;
}

/** Resolves on the next `wake`, after `ms`, or rejects on the signal's abort. */
function waitForWake(wake: Set<() => void>, ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const settle = (): void => {
      clearTimeout(timer);
      wake.delete(woken);
      signal?.removeEventListener('abort', aborted);
    };
    const woken = (): void => {
      settle();
      resolve();
    };
    const aborted = (): void => {
      settle();
      reject(signal!.reason);
    };
    const timer = setTimeout(woken, ms);
    wake.add(woken);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

function wakeAll(wake: Set<() => void>): void {
  for (const woken of [...wake]) woken();
}

function concatBytes(parts: readonly Uint8Array[], size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export type EndpointResponseStream = Omit<EndpointUpstream, 'write'>;

/**
 * Runs one request to an endpoint, http and https only, redirects never followed, and holds its answer for `head` and `read`:
 * the upstream reader pauses while more than 1 MiB waits unread, and each read takes at most 256 KiB.
 */
export function executeEndpointStream(request: EndpointStreamRequest, options: EndpointStreamOptions = {}): EndpointResponseStream {
  const pollMs = options.pollMs ?? ENDPOINT_POLL_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = checkedEndpointUrl(request.url);
  const controller = new AbortController();
  const wake = new Set<() => void>();
  const chunks: Uint8Array[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  let answer: { status: number; headers: EndpointHeaders } | undefined;
  let failure: Error | undefined;
  let buffered = 0;
  let ended = false;
  let closed = false;
  let resume: (() => void) | undefined;
  const stopTimers = (): void => {
    for (const timer of timers) clearTimeout(timer);
  };
  const resumeReader = (): void => {
    const pending = resume;
    resume = undefined;
    pending?.();
  };
  const fail = (cause: UpstreamFailureCause): void => {
    if (failure !== undefined || closed) return;
    failure = upstreamFailure(cause);
    log('[endpoint] the request to %s failed: %s', url.origin, cause);
    stopTimers();
    controller.abort();
    resumeReader();
    wakeAll(wake);
  };
  if (request.purpose === 'probe') {
    timers.push(setTimeout(() => answer === undefined && fail('timedOut'), DEFAULT_EXECUTOR_LIMITS.headersTimeoutMs));
    timers.push(setTimeout(() => !ended && fail('timedOut'), DEFAULT_EXECUTOR_LIMITS.totalTimeoutMs));
  }
  const pump = async (body: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = body.getReader();
    let total = 0;
    for (;;) {
      while (buffered > ENDPOINT_BUFFER_HIGH_WATER_BYTES && !closed && failure === undefined) await new Promise<void>((resolve) => { resume = resolve; });
      // the abort already ended the body
      if (closed || failure !== undefined) return;
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      chunks.push(value);
      buffered += value.byteLength;
      wakeAll(wake);
      if (request.purpose === 'probe' && total > DEFAULT_EXECUTOR_LIMITS.maxBodyBytes) return fail('tooLarge');
    }
    ended = true;
    stopTimers();
    wakeAll(wake);
  };
  fetchImpl(url, {
    method: request.method,
    headers: request.headers,
    ...(request.body !== undefined && request.method !== 'GET' ? { body: request.body } : {}),
    redirect: 'manual',
    signal: controller.signal,
  }).then(async (response) => {
    if (closed || failure !== undefined) return;
    answer = { status: response.status, headers: responseHeaders(response.headers, request.purpose) };
    wakeAll(wake);
    if (response.body === null || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      ended = true;
      stopTimers();
      wakeAll(wake);
      return;
    }
    await pump(response.body);
  }).catch((err: unknown) => {
    // a close or a failure aborted the request; anything else is the upstream's own failure
    if (closed || failure !== undefined) return;
    fail(causeCode(err) === 'UND_ERR_CONNECT_TIMEOUT' ? 'timedOut' : unreachableCause(err));
  });
  const take = (max: number): Uint8Array => {
    const parts: Uint8Array[] = [];
    let size = 0;
    while (chunks.length > 0 && size < max) {
      const first = chunks[0]!;
      const count = Math.min(first.byteLength, max - size);
      parts.push(first.subarray(0, count));
      if (count === first.byteLength) chunks.shift();
      else chunks[0] = first.subarray(count);
      size += count;
    }
    buffered -= size;
    return concatBytes(parts, size);
  };
  return {
    async head(signal) {
      if (answer === undefined && failure === undefined && !closed) await waitForWake(wake, pollMs, signal);
      if (closed) throw endpointRefusal('unknown-handle');
      if (answer !== undefined) return { state: 'answered', status: answer.status, headers: answer.headers };
      if (failure !== undefined) throw failure;
      return { state: 'pending' };
    },
    async read(signal) {
      if (chunks.length === 0 && !ended && failure === undefined && !closed) await waitForWake(wake, pollMs, signal);
      if (closed) throw endpointRefusal('unknown-handle');
      if (chunks.length > 0) {
        const data = take(ENDPOINT_CHUNK_MAX_BYTES);
        if (buffered <= ENDPOINT_BUFFER_HIGH_WATER_BYTES) resumeReader();
        return { data, done: ended && buffered === 0 };
      }
      if (failure !== undefined) throw failure;
      return { data: new Uint8Array(0), done: ended };
    },
    close() {
      if (closed) return;
      closed = true;
      stopTimers();
      controller.abort();
      chunks.length = 0;
      buffered = 0;
      resumeReader();
      wakeAll(wake);
    },
  };
}

/** An upstream on this machine: the body arrives by `write`, and the request starts once it is whole. */
export function localUpstream(request: Omit<EndpointStreamRequest, 'body'>, bodyBytes: number, options: EndpointStreamOptions = {}): EndpointUpstream {
  const pollMs = options.pollMs ?? ENDPOINT_POLL_MS;
  const parts: Uint8Array[] = [];
  const started = new Set<() => void>();
  let received = 0;
  let closed = false;
  let stream = bodyBytes === 0 ? executeEndpointStream(request, options) : undefined;
  const ready = async (signal: AbortSignal | undefined): Promise<EndpointResponseStream | undefined> => {
    if (stream === undefined && !closed) await waitForWake(started, pollMs, signal);
    if (closed) throw endpointRefusal('unknown-handle');
    return stream;
  };
  return {
    async write(_offset, data) {
      if (closed) throw endpointRefusal('unknown-handle');
      parts.push(data.slice());
      received += data.byteLength;
      if (received === bodyBytes) {
        stream = executeEndpointStream({ ...request, body: concatBytes(parts, received) }, options);
        parts.length = 0;
        wakeAll(started);
      }
      return received;
    },
    async head(signal) {
      const current = await ready(signal);
      return current === undefined ? { state: 'pending' } : current.head(signal);
    },
    async read(signal) {
      const current = await ready(signal);
      return current === undefined ? { data: new Uint8Array(0), done: false } : current.read(signal);
    },
    close() {
      closed = true;
      parts.length = 0;
      stream?.close();
      wakeAll(started);
    },
  };
}

/**
 * Who holds a handle: `key` is bound to it, `group` (the asking host or client) bounds how many are open, and `subject` names
 * what the request is for (a definition), so the owner's handles for it can close together.
 */
export interface EndpointOwner {
  key: string;
  group: string;
  subject?: string;
}

interface HeldHandle {
  owner: EndpointOwner;
  bodyBytes: number;
  received: number;
  upstream: EndpointUpstream | undefined;
  /** Calls under way; the idle timer runs only while there are none. */
  pending: number;
  idle: ReturnType<typeof setTimeout> | undefined;
  abort: AbortController;
}

/**
 * The handles of one hop that holds request state: 8 open per group, 64 MiB per body, and expiry 60 s after the last call
 * ended with none under way. A handle answers only its owner's key; any other gets `unknown-handle`. On a host's executor the
 * group is the calling device, whose main admits no more than that (main/remote/endpoint-relay.ts), so this cap does not fire there.
 */
export class EndpointHandles {
  private readonly held = new Map<string, HeldHandle>();
  // expired handle ids and the owner key each was bound to
  private readonly expired = new Map<string, string>();
  private readonly idleMs: number;

  constructor(idleMs: number = ENDPOINT_HANDLE_IDLE_MS) {
    this.idleMs = idleMs;
  }

  openCount(group: string): number {
    let count = 0;
    for (const record of this.held.values()) if (record.owner.group === group) count++;
    return count;
  }

  async open(owner: EndpointOwner, bodyBytes: number, start: () => Promise<EndpointUpstream>): Promise<string> {
    if (!Number.isSafeInteger(bodyBytes) || bodyBytes < 0 || bodyBytes > ENDPOINT_BODY_MAX_BYTES) throw endpointRefusal('body-too-large');
    if (this.openCount(owner.group) >= ENDPOINT_OPEN_MAX_PER_HOST) throw endpointRefusal('too-many-open');
    const handle = randomBytes(16).toString('hex');
    const record: HeldHandle = { owner, bodyBytes, received: 0, upstream: undefined, pending: 1, idle: undefined, abort: new AbortController() };
    this.held.set(handle, record);
    let upstream: EndpointUpstream;
    try {
      upstream = await start();
    } catch (err) {
      this.held.delete(handle);
      throw err;
    }
    // a detach while it opened already dropped the handle
    if (this.held.get(handle) !== record) {
      upstream.close();
      throw endpointRefusal('unknown-handle');
    }
    record.upstream = upstream;
    this.ended(handle, record);
    return handle;
  }

  write(ownerKey: string, handle: string, offset: number, data: Uint8Array, signal?: AbortSignal): Promise<{ received: number }> {
    return this.call(ownerKey, handle, signal, async (record, upstream, combined) => {
      if (!(data instanceof Uint8Array) || data.byteLength > ENDPOINT_CHUNK_MAX_BYTES || record.received + data.byteLength > record.bodyBytes) throw endpointRefusal('body-too-large');
      if (offset !== record.received) throw new Error(`An endpoint write at ${offset} does not continue the body at ${record.received}`);
      record.received += data.byteLength;
      await upstream.write(offset, data, combined);
      return { received: record.received };
    });
  }

  head(ownerKey: string, handle: string, signal?: AbortSignal): Promise<EndpointHeadResult> {
    return this.call(ownerKey, handle, signal, (_record, upstream, combined) => upstream.head(combined));
  }

  read(ownerKey: string, handle: string, signal?: AbortSignal): Promise<EndpointReadResult> {
    return this.call(ownerKey, handle, signal, async (_record, upstream, combined) => {
      const result = await upstream.read(combined);
      if (result.data.byteLength > ENDPOINT_CHUNK_MAX_BYTES) throw new Error('An endpoint read answered more than 256 KiB');
      return result;
    });
  }

  /** Aborts the upstream request and frees the handle; a handle the key does not hold, or none, is already closed. */
  close(ownerKey: string, handle: string): void {
    const record = this.held.get(handle);
    if (record === undefined || record.owner.key !== ownerKey) return;
    this.drop(handle, record);
  }

  /** Closes every handle bound to the key, or only those whose subject `which` picks. */
  closeOwner(ownerKey: string, which?: (subject: string) => boolean): void {
    for (const [handle, record] of [...this.held]) {
      if (record.owner.key === ownerKey && (which === undefined || (record.owner.subject !== undefined && which(record.owner.subject)))) this.drop(handle, record);
    }
  }

  dispose(): void {
    for (const [handle, record] of [...this.held]) this.drop(handle, record);
  }

  private async call<T>(ownerKey: string, handle: string, signal: AbortSignal | undefined, run: (record: HeldHandle, upstream: EndpointUpstream, signal: AbortSignal) => Promise<T>): Promise<T> {
    const record = typeof handle === 'string' && ENDPOINT_HANDLE_PATTERN.test(handle) ? this.held.get(handle) : undefined;
    if (record === undefined || record.owner.key !== ownerKey || record.upstream === undefined) {
      throw endpointRefusal(record === undefined && this.expired.get(handle) === ownerKey ? 'expired' : 'unknown-handle');
    }
    record.pending++;
    clearTimeout(record.idle);
    record.idle = undefined;
    try {
      return await run(record, record.upstream, signal ? AbortSignal.any([signal, record.abort.signal]) : record.abort.signal);
    } finally {
      this.ended(handle, record);
    }
  }

  private ended(handle: string, record: HeldHandle): void {
    record.pending--;
    if (record.pending > 0 || this.held.get(handle) !== record) return;
    record.idle = setTimeout(() => this.expire(handle, record), this.idleMs);
  }

  private expire(handle: string, record: HeldHandle): void {
    if (this.held.get(handle) !== record) return;
    log('[endpoint] a request handle expired after %d ms without a call', this.idleMs);
    this.drop(handle, record);
    this.expired.set(handle, record.owner.key);
    if (this.expired.size > ENDPOINT_EXPIRED_REMEMBERED) this.expired.delete(this.expired.keys().next().value!);
  }

  private drop(handle: string, record: HeldHandle): void {
    this.held.delete(handle);
    clearTimeout(record.idle);
    record.abort.abort();
    record.upstream?.close();
  }
}

const METHODS: readonly EndpointMethod[] = ['GET', 'POST', 'DELETE'];

/** The headers of an open, refused unless each is a bounded, well-formed pair; names in lower case. */
export function checkedHeaders(headers: unknown): EndpointHeaders {
  if (!Array.isArray(headers) || headers.length > ENDPOINT_HEADERS_MAX) throw new Error('An endpoint request holds too many headers');
  return headers.map((pair: unknown): [string, string] => {
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error('An endpoint request header is not a name and a value');
    const [name, value] = pair as unknown[];
    if (typeof name !== 'string' || typeof value !== 'string' || !isEndpointHeader(name, value)) {
      throw new Error('An endpoint request header is malformed');
    }
    return [name.toLowerCase(), value];
  });
}

/** An http(s) URL with no user name, password or fragment, within the wire's bound; anything else is refused `outside-base`. */
export function checkedEndpointUrl(url: unknown): URL {
  if (typeof url !== 'string' || url.length > ENDPOINT_URL_MAX || !URL.canParse(url)) throw endpointRefusal('outside-base');
  const parsed = new URL(url);
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') throw endpointRefusal('outside-base');
  return parsed;
}

export function checkedMethod(method: unknown): EndpointMethod {
  const found = METHODS.find((known) => known === method);
  if (found === undefined) throw new Error('An endpoint request names a method other than GET, POST or DELETE');
  return found;
}

export function checkedPurpose(purpose: unknown): EndpointStreamRequest['purpose'] {
  if (purpose !== 'model' && purpose !== 'probe') throw new Error('An endpoint request names no purpose');
  return purpose;
}

/** `endpoint.execute.*` on the machine where the endpoint lives: the URL as main resolved it, run with this machine's network. */
export interface EndpointExecute extends EndpointRelayCalls<ExecuteEndpointTarget, { caller: string }> {
  /** The client's connection went: its handles close and their requests abort. */
  dropCaller(caller: string): void;
  dispose(): void;
}

export function createEndpointExecute(options: EndpointStreamOptions & { idleMs?: number } = {}): EndpointExecute {
  const handles = new EndpointHandles(options.idleMs);
  const open = async (params: EndpointOpenParams<ExecuteEndpointTarget> & { caller: string }): Promise<{ handle: string }> => {
    const url = checkedEndpointUrl(params.target.url);
    const request = { url: url.href, method: checkedMethod(params.method), headers: checkedHeaders(params.headers), purpose: checkedPurpose(params.purpose) };
    log('[endpoint] executing %s %s (%s)', request.method, url.origin, request.purpose);
    const handle = await handles.open({ key: params.caller, group: params.caller }, params.bodyBytes, async () => localUpstream(request, params.bodyBytes, options));
    return { handle };
  };
  return {
    open,
    write: (params, signal) => handles.write(params.caller, params.handle, params.offset, params.data, signal),
    head: (params, signal) => handles.head(params.caller, params.handle, signal),
    read: (params, signal) => handles.read(params.caller, params.handle, signal),
    close: async (params) => handles.close(params.caller, params.handle),
    dropCaller: (caller) => handles.closeOwner(caller),
    dispose: () => handles.dispose(),
  };
}
