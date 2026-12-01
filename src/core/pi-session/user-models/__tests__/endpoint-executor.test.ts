import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { isEndpointHeader } from '../../../../shared/endpoint-relay';
import {
  EndpointHandles,
  createEndpointExecute,
  endpointUrl,
  escapeErrorText,
  executeEndpointRequest,
  executeEndpointStream,
  localUpstream,
  type EndpointRequest,
  type EndpointStreamRequest,
  type EndpointUpstream,
} from '../endpoint-executor';

interface Served {
  origin: string;
  hostPort: string;
  hits: string[];
}

const servers: http.Server[] = [];

async function serve(handler: http.RequestListener): Promise<Served> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, hostPort: `127.0.0.1:${port}`, hits };
}

/** A port nothing listens on: bound once, then closed. */
async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const get = (url: string): EndpointRequest => ({ url, method: 'GET', headers: {} });

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('executeEndpointRequest', () => {
  it('answers the status and body of a server on this computer, sending the request headers', async () => {
    let seen: http.IncomingHttpHeaders = {};
    const server = await serve((req, res) => {
      seen = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[]}');
    });
    const outcome = await executeEndpointRequest({ url: `${server.origin}/v1/models`, method: 'GET', headers: { authorization: 'Bearer k', 'x-org': 'o' } });
    expect(outcome).toEqual({ kind: 'response', status: 200, body: '{"data":[]}' });
    expect(seen['authorization']).toBe('Bearer k');
    expect(seen['x-org']).toBe('o');
  });

  it('reports a redirect with its origin and never follows it', async () => {
    const target = await serve((_req, res) => res.end('{}'));
    const server = await serve((_req, res) => {
      res.writeHead(302, { location: `${target.origin}/elsewhere/models` });
      res.end();
    });
    expect(await executeEndpointRequest(get(`${server.origin}/v1/models`))).toEqual({ kind: 'redirect', status: 302, origin: target.origin });
    expect(target.hits).toEqual([]);
  });

  it('names the path of a redirect that stays on the same origin, escaped', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(308, { location: '/v1/models/' });
      res.end();
    });
    expect(await executeEndpointRequest(get(`${server.origin}/v1/models`))).toEqual({ kind: 'redirect', status: 308, origin: server.origin, path: '/v1/models/' });
  });

  it('tells a TLS handshake that failed, as https to a plain http server does, from an untrusted certificate', async () => {
    const server = await serve((_req, res) => res.end('{}'));
    const outcome = await executeEndpointRequest(get(`https://${server.hostPort}/v1/models`));
    expect(outcome).toEqual({ kind: 'unreachable', cause: 'handshake', hostPort: server.hostPort });
  });

  it.each([301, 307, 308])('does not follow a %s either', async (status) => {
    const target = await serve((_req, res) => res.end('{}'));
    const server = await serve((_req, res) => {
      res.writeHead(status, { location: `${target.origin}/v1/models` });
      res.end();
    });
    expect(await executeEndpointRequest(get(`${server.origin}/v1/models`))).toMatchObject({ kind: 'redirect', status, origin: target.origin });
    expect(target.hits).toEqual([]);
  });

  it('names the host and port of a refused connection', async () => {
    const port = await closedPort();
    expect(await executeEndpointRequest(get(`http://127.0.0.1:${port}/v1/models`))).toEqual({ kind: 'unreachable', cause: 'refused', hostPort: `127.0.0.1:${port}` });
  });

  it('times out a server that never sends headers', async () => {
    const server = await serve(() => {});
    expect(await executeEndpointRequest(get(`${server.origin}/v1/models`), { headersTimeoutMs: 100 })).toEqual({ kind: 'timedOut', hostPort: server.hostPort, afterHeaders: false });
  });

  it('times out a body that never ends, after the headers arrived', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":[');
    });
    expect(await executeEndpointRequest(get(`${server.origin}/v1/models`), { totalTimeoutMs: 300 })).toEqual({ kind: 'timedOut', hostPort: server.hostPort, afterHeaders: true });
  });

  it('stops reading a body past the cap', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(1025));
    });
    expect(await executeEndpointRequest(get(`${server.origin}/v1/models`), { maxBodyBytes: 1024 })).toEqual({ kind: 'tooLarge', hostPort: server.hostPort });
  });

  it('caps the body at 2 MiB by default, a body of exactly 2 MiB passing', async () => {
    const size = 2 * 1024 * 1024;
    const server = await serve((req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('x'.repeat(req.url === '/over' ? size + 1 : size));
    });
    expect(await executeEndpointRequest(get(`${server.origin}/over`))).toEqual({ kind: 'tooLarge', hostPort: server.hostPort });
    const exact = await executeEndpointRequest(get(`${server.origin}/exact`));
    expect(exact.kind).toBe('response');
    expect(exact.kind === 'response' && exact.body.length).toBe(size);
  });

  // A server that never ends its stream must not hold the cap open: the cap counts bytes, not a declared length.
  it('stops a chunked body without a content-length past the cap', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const timer = setInterval(() => res.write('y'.repeat(512)), 1);
      res.on('close', () => clearInterval(timer));
    });
    expect(await executeEndpointRequest(get(`${server.origin}/v1/models`), { maxBodyBytes: 4096, totalTimeoutMs: 10_000 })).toEqual({ kind: 'tooLarge', hostPort: server.hostPort });
  });

  it.each(['file:///etc/passwd', 'ftp://127.0.0.1/models', 'javascript:alert(1)', 'data:text/plain,hi', 'ws://127.0.0.1:1/models'])('refuses %s without a request', async (url) => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await executeEndpointRequest(get(url), undefined, fetchImpl)).toEqual({ kind: 'refusedUrl' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks the transport not to follow redirects', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    await executeEndpointRequest(get('http://127.0.0.1:1234/v1/models'), undefined, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
  });

  describe('default time limits', () => {
    const hanging: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
      });

    it('waits 10 s for headers', async () => {
      vi.useFakeTimers();
      let settled: unknown;
      void executeEndpointRequest(get('http://127.0.0.1:1234/v1/models'), undefined, hanging).then((outcome) => (settled = outcome));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toEqual({ kind: 'timedOut', hostPort: '127.0.0.1:1234', afterHeaders: false });
    });

    it('waits 15 s in total for a body that keeps the stream open', async () => {
      vi.useFakeTimers();
      const stalled: typeof fetch = async (_input, init) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"data":['));
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      };
      let settled: unknown;
      void executeEndpointRequest(get('http://127.0.0.1:1234/v1/models'), undefined, stalled).then((outcome) => (settled = outcome));
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toEqual({ kind: 'timedOut', hostPort: '127.0.0.1:1234', afterHeaders: true });
    });
  });
});

describe('endpointUrl', () => {
  it.each([
    ['http://h:1/v1', '/models', false, 'http://h:1/v1/models'],
    ['http://h:1/v1/', '/models', false, 'http://h:1/v1/models'],
    ['https://h/base', '/api/show', true, 'https://h/api/show'],
    ['http://h:1', '/props?model=a', false, 'http://h:1/props?model=a'],
  ])('puts %s and %s below the base', (base, fixedPath, fromOrigin, expected) => {
    expect(endpointUrl(base, fixedPath, fromOrigin)).toBe(expected);
  });

  it.each([
    ['a user name', 'http://user@h:1/v1', '/models'],
    ['a password', 'http://user:pw@h:1/v1', '/models'],
    ['a query', 'http://h:1/v1?key=k', '/models'],
    ['a fragment', 'http://h:1/v1#x', '/models'],
    ['another scheme', 'file:///etc', '/passwd'],
    ['no URL', 'not a url', '/models'],
    ['a path that leaves the origin', 'http://h:1', '@evil.example/models'],
    ['a path that names another host', 'http://h:1', '.evil.example/models'],
  ])('refuses a base or result with %s', (_name, base, fixedPath) => {
    expect(endpointUrl(base, fixedPath)).toBeUndefined();
  });
});

const KIB = 1024;
const MIB = 1024 * 1024;

/** A fetch whose body yields `chunk`-byte pieces on demand and counts what the reader pulled. */
function pulledBody(chunk: number, total = Number.POSITIVE_INFINITY): { fetchImpl: typeof fetch; pulled: () => number } {
  let pulled = 0;
  const fetchImpl: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) return controller.close();
      pulled += chunk;
      controller.enqueue(new Uint8Array(chunk));
    },
  }, { highWaterMark: 0 }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  return { fetchImpl, pulled: () => pulled };
}

describe('executeEndpointStream', () => {
  const model = (url = 'http://127.0.0.1:1234/v1/chat/completions'): EndpointStreamRequest => ({ url, method: 'POST', headers: [], body: new Uint8Array(0), purpose: 'model' });

  it('pauses its upstream reader once more than 1 MiB waits unread, and reads on as the caller takes it', async () => {
    const { fetchImpl, pulled } = pulledBody(64 * KIB);
    const stream = executeEndpointStream(model(), { fetchImpl, pollMs: 50 });
    expect(await stream.head()).toMatchObject({ state: 'answered', status: 200 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const paused = pulled();
    expect(paused).toBeGreaterThan(MIB);
    expect(paused).toBeLessThanOrEqual(MIB + 64 * KIB);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pulled()).toBe(paused);
    const read = await stream.read();
    expect(read.data.byteLength).toBe(256 * KIB);
    expect(read.done).toBe(false);
    await vi.waitFor(() => expect(pulled()).toBeGreaterThan(paused));
    expect(pulled()).toBeLessThanOrEqual(MIB + 64 * KIB + 256 * KIB);
    stream.close();
  });

  it('answers each read with at most 256 KiB, then done once the body ended', async () => {
    const { fetchImpl } = pulledBody(600 * KIB, 600 * KIB);
    const stream = executeEndpointStream(model(), { fetchImpl, pollMs: 50 });
    const sizes: number[] = [];
    for (;;) {
      const { data, done } = await stream.read();
      if (data.byteLength > 0) sizes.push(data.byteLength);
      if (done) break;
    }
    expect(sizes).toEqual([256 * KIB, 256 * KIB, 88 * KIB]);
  });

  it('aborts the upstream request within one read of a close', async () => {
    let closed = false;
    const server = await serve((req, res) => {
      req.on('close', () => { closed = true; });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const tick = setInterval(() => res.write('data: x\n\n'), 10);
      res.on('close', () => clearInterval(tick));
    });
    const stream = executeEndpointStream({ ...model(`${server.origin}/v1/chat/completions`), body: new TextEncoder().encode('{}') }, { pollMs: 1_000 });
    expect(await stream.head()).toMatchObject({ state: 'answered', status: 200 });
    const first = await stream.read();
    expect(new TextDecoder().decode(first.data)).toContain('data: x');
    stream.close();
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2_000 });
    await expect(stream.read()).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
  });

  it('keeps only the response headers a provider reads, a redirect\'s location only for a probe', async () => {
    const fetchImpl: typeof fetch = async () => new Response(null, { status: 307, headers: { location: 'http://elsewhere.example.com/', 'set-cookie': 'a=1', 'retry-after': '3', 'x-ratelimit-remaining': '9', server: 'x' } });
    const asModel = executeEndpointStream(model(), { fetchImpl });
    expect(await asModel.head()).toEqual({ state: 'answered', status: 307, headers: [['retry-after', '3'], ['x-ratelimit-remaining', '9']] });
    expect(await asModel.read()).toEqual({ data: new Uint8Array(0), done: true });
    const asProbe = executeEndpointStream({ ...model(), method: 'GET', purpose: 'probe' }, { fetchImpl });
    expect(await asProbe.head()).toEqual({ state: 'answered', status: 307, headers: [['location', 'http://elsewhere.example.com/'], ['retry-after', '3'], ['x-ratelimit-remaining', '9']] });
  });

  it('keeps no response header value the wire would refuse', async () => {
    const fetchImpl: typeof fetch = async () => new Response(null, { status: 200, headers: { 'x-request-id': 'a\u0001b', 'x-ratelimit-limit': '\u001b[31m9', 'retry-after': '3' } });
    const stream = executeEndpointStream(model(), { fetchImpl });
    const head = await stream.head();
    expect(head.state === 'answered' && head.headers).toEqual([['retry-after', '3']]);
    expect(head.state === 'answered' && head.headers.every(([name, value]) => isEndpointHeader(name, value))).toBe(true);
    stream.close();
  });

  it('gives a probe 10 s to its headers and names the cause, while a model\'s request waits as long as it takes', async () => {
    vi.useFakeTimers();
    const silent: typeof fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    const probe = executeEndpointStream({ ...model(), method: 'GET', purpose: 'probe' }, { fetchImpl: silent, pollMs: 20_000 });
    const answered = probe.head().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(String(await answered)).toContain('ENDPOINT_REFUSED:upstream-failed timedOut');
    const waiting = executeEndpointStream(model(), { fetchImpl: silent, pollMs: 20_000 });
    for (let poll = 0; poll < 10; poll++) {
      const head = waiting.head();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await head).toEqual({ state: 'pending' });
    }
    waiting.close();
  });

  it('refuses a URL that is not http(s)', () => {
    expect(() => executeEndpointStream(model('file:///etc/passwd'))).toThrow('ENDPOINT_REFUSED:outside-base');
  });
});

describe('EndpointHandles', () => {
  const owner = (key: string, group = key) => ({ key, group });
  const upstream = (overrides: Partial<EndpointUpstream> = {}): EndpointUpstream => ({
    write: vi.fn(async (offset: number, data: Uint8Array) => offset + data.byteLength),
    head: vi.fn(async () => ({ state: 'pending' as const })),
    read: vi.fn(async () => ({ data: new Uint8Array(0), done: false })),
    close: vi.fn(),
    ...overrides,
  });

  it('opens at most 8 per group, bounds the body at 64 MiB declared and written, and each chunk at 256 KiB', async () => {
    const handles = new EndpointHandles();
    const opened: string[] = [];
    for (let index = 0; index < 8; index++) opened.push(await handles.open(owner(`attach-${index % 2}`, 'host-a'), 0, async () => upstream()));
    await expect(handles.open(owner('attach-0', 'host-a'), 0, async () => upstream())).rejects.toThrow('ENDPOINT_REFUSED:too-many-open');
    await handles.open(owner('attach-9', 'host-b'), 0, async () => upstream());
    handles.close('attach-0', opened[0]!);
    await handles.open(owner('attach-0', 'host-a'), 0, async () => upstream());
    await expect(handles.open(owner('big'), 64 * MIB + 1, async () => upstream())).rejects.toThrow('ENDPOINT_REFUSED:body-too-large');
    const body = await handles.open(owner('big'), 300 * KIB, async () => upstream());
    await expect(handles.write('big', body, 0, new Uint8Array(256 * KIB + 1))).rejects.toThrow('ENDPOINT_REFUSED:body-too-large');
    await handles.write('big', body, 0, new Uint8Array(256 * KIB));
    await expect(handles.write('big', body, 256 * KIB, new Uint8Array(44 * KIB + 1))).rejects.toThrow('ENDPOINT_REFUSED:body-too-large');
    await expect(handles.write('big', body, 0, new Uint8Array(1))).rejects.toThrow('does not continue the body');
    expect(await handles.write('big', body, 256 * KIB, new Uint8Array(44 * KIB))).toEqual({ received: 300 * KIB });
    handles.dispose();
  });

  it('answers a handle only to its owner, and closes it idempotently', async () => {
    const handles = new EndpointHandles();
    const held = upstream();
    const handle = await handles.open(owner('attach-a', 'host-a'), 0, async () => held);
    await expect(handles.read('attach-b', handle)).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    handles.close('attach-b', handle);
    expect(held.close).not.toHaveBeenCalled();
    handles.close('attach-a', handle);
    handles.close('attach-a', handle);
    expect(held.close).toHaveBeenCalledTimes(1);
    await expect(handles.read('attach-a', 'not-a-handle')).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
  });

  it('expires a handle 60 s after its last call and aborts its upstream', async () => {
    vi.useFakeTimers();
    const handles = new EndpointHandles();
    const held = upstream();
    const handle = await handles.open(owner('attach-a'), 0, async () => held);
    await vi.advanceTimersByTimeAsync(59_999);
    await handles.head('attach-a', handle);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(held.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(held.close).toHaveBeenCalledTimes(1);
    await expect(handles.read('attach-a', handle)).rejects.toThrow('ENDPOINT_REFUSED:expired');
    await expect(handles.read('attach-b', handle)).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
  });

  it('keeps a handle whose first byte comes after 2 minutes alive while a read is pending, and delivers it', async () => {
    vi.useFakeTimers();
    const handles = new EndpointHandles();
    // a model that loads for 2 minutes before its first byte
    const slow: typeof fetch = async (_input, init) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response('data: first\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })), 120_000);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(init.signal?.reason);
      });
    });
    const handle = await handles.open(owner('attach-a'), 0, async () => localUpstream({ url: 'http://127.0.0.1:1234/v1/chat/completions', method: 'POST', headers: [], purpose: 'model' }, 0, { fetchImpl: slow }));
    let head = await (async () => {
      const pending = handles.head('attach-a', handle);
      await vi.advanceTimersByTimeAsync(20_000);
      return pending;
    })();
    while (head.state === 'pending') {
      const pending = handles.head('attach-a', handle);
      await vi.advanceTimersByTimeAsync(20_000);
      head = await pending;
    }
    expect(head).toMatchObject({ state: 'answered', status: 200 });
    const read = await handles.read('attach-a', handle);
    expect(new TextDecoder().decode(read.data)).toBe('data: first\n\n');
    handles.dispose();
  });

  it('closes every handle of an owner, as a detach does', async () => {
    const handles = new EndpointHandles();
    const kept = upstream();
    const dropped = [upstream(), upstream()];
    await handles.open(owner('attach-a', 'host'), 0, async () => dropped[0]!);
    await handles.open(owner('attach-a', 'host'), 0, async () => dropped[1]!);
    const other = await handles.open(owner('attach-b', 'host'), 0, async () => kept);
    handles.closeOwner('attach-a');
    for (const held of dropped) expect(held.close).toHaveBeenCalledTimes(1);
    expect(kept.close).not.toHaveBeenCalled();
    expect(handles.openCount('host')).toBe(1);
    await handles.head('attach-b', other);
    handles.dispose();
    expect(kept.close).toHaveBeenCalledTimes(1);
  });
});

describe('createEndpointExecute', () => {
  it('runs the URL main names for its caller only, and drops a caller\'s requests when its connection goes', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return new Response('ok', { status: 200 });
    };
    const execute = createEndpointExecute({ fetchImpl, pollMs: 50 });
    await expect(execute.open({ caller: 'c1', target: { url: 'file:///etc/passwd' }, method: 'GET', headers: [], bodyBytes: 0, purpose: 'model' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(execute.open({ caller: 'c1', target: { url: 'http://u:p@127.0.0.1/' }, method: 'GET', headers: [], bodyBytes: 0, purpose: 'model' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(execute.open({ caller: 'c1', target: { url: 'http://127.0.0.1/' }, method: 'GET', headers: [['bad name', 'v']], bodyBytes: 0, purpose: 'model' })).rejects.toThrow('malformed');
    const { handle } = await execute.open({ caller: 'c1', target: { url: 'http://127.0.0.1:1234/v1/models' }, method: 'GET', headers: [['Authorization', 'Bearer k']], bodyBytes: 0, purpose: 'probe' });
    await expect(execute.head({ caller: 'c2', handle })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    expect(await execute.head({ caller: 'c1', handle })).toMatchObject({ state: 'answered', status: 200 });
    expect(seen).toEqual([{ url: 'http://127.0.0.1:1234/v1/models', headers: { authorization: 'Bearer k' } }]);
    execute.dropCaller('c1');
    await expect(execute.read({ caller: 'c1', handle })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    execute.dispose();
  });
});

describe('escapeErrorText', () => {
  const isUnsafe = (code: number): boolean =>
    code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x61c || code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
  const unsafeIn = (text: string): string[] => [...text].filter((ch) => isUnsafe(ch.codePointAt(0)!));
  const stripped = (text: string): string => [...text].filter((ch) => !isUnsafe(ch.codePointAt(0)!)).join('');

  it('keeps plain text as it is', () => {
    expect(escapeErrorText('model not found: qwen3-32b')).toBe('model not found: qwen3-32b');
  });

  it('cuts text to 200 characters', () => {
    const escaped = escapeErrorText('x'.repeat(500));
    expect(escaped.length).toBeLessThanOrEqual(200);
    expect(escaped.startsWith('x'.repeat(150))).toBe(true);
  });

  it.each([
    ['a newline', 'line one\nline two'],
    ['an ANSI escape', 'red \u001b[31mtext\u001b[0m'],
    ['a NUL', 'a\u0000b'],
    ['a right-to-left override', 'file\u202egnp.exe'],
    ['an isolate', 'a\u2066b\u2069c'],
    ['a left-to-right mark', 'a\u200eb'],
  ])('escapes %s visibly rather than dropping it', (_name, text) => {
    const escaped = escapeErrorText(text);
    expect(unsafeIn(escaped)).toEqual([]);
    expect(escaped).not.toBe(stripped(text));
  });

  it('stays within 200 characters when escaping lengthens the text', () => {
    const escaped = escapeErrorText('\u202e'.repeat(300));
    expect(escaped.length).toBeLessThanOrEqual(200);
    expect(unsafeIn(escaped)).toEqual([]);
  });
});
