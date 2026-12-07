import { describe, expect, it, vi } from 'vitest';
import { normalizeContext, type Model } from '@earendil-works/pi-ai';
import { ENDPOINT_SUFFIX_MAX, ENDPOINT_TOKEN_PATTERN, type EndpointAsker, type EndpointHeaders, type EndpointRelayCalls, type UserEndpointTarget, type ViaHostEndpointTarget } from '../../../../shared/endpoint-relay';
import { executeEndpointRequest } from '../endpoint-executor';
import {
  confinedUrl,
  createEndpointServe,
  routedFetch,
  routedDefinition,
  routedRequestHeaders,
  routedSuffix,
  suffixOf,
  type EndpointServeDeps,
  type ServedCredential,
  type ServedDefinition,
} from '../route';

const BASE = 'http://127.0.0.1:1234/v1';

describe('confinedUrl', () => {
  it('composes a path below the base on its origin, and the Anthropic beta query', () => {
    expect(confinedUrl(BASE, '/chat/completions', 'openai-completions')?.href).toBe('http://127.0.0.1:1234/v1/chat/completions');
    expect(confinedUrl(`${BASE}/`, '/models/qwen3:32b', 'openai-completions')?.href).toBe('http://127.0.0.1:1234/v1/models/qwen3:32b');
    expect(confinedUrl('https://api.example.com', '/v1/messages?beta=true', 'anthropic-messages')?.href).toBe('https://api.example.com/v1/messages?beta=true');
    expect(confinedUrl(BASE, '/models/a%20b', 'openai-completions')?.href).toBe('http://127.0.0.1:1234/v1/models/a%20b');
  });

  it.each([
    ['a dot-dot segment', '/../admin'],
    ['a dot segment', '/./chat'],
    ['a trailing dot-dot', '/chat/..'],
    ['an encoded dot-dot', '/%2e%2e/admin'],
    ['a mixed-case encoded dot-dot', '/%2E%2e/admin'],
    ['an encoded dot beside a raw one', '/.%2E/admin'],
    ['an encoded slash', '/a%2fb'],
    ['an upper-case encoded slash', '/a%2Fb'],
    ['an empty segment', '/a//b'],
    ['a leading double slash', '//evil.example.com/x'],
    ['a trailing slash', '/models/'],
    ['an at sign', '/@evil.example.com'],
    ['an encoded at sign', '/%40evil'],
    ['a backslash', '/a\\b'],
    ['a leading backslash', '\\\\evil.example.com'],
    ['an encoded backslash', '/a%5Cb'],
    ['an encoded percent', '/a%252e%252e'],
    ['an encoded control character', '/a%0ab'],
    ['an encoded NUL', '/a%00'],
    ['an overlong UTF-8 dot', '/%c0%ae%c0%ae/admin'],
    ['an escape from 0x80 up', '/a%80'],
    ['an escaped DEL', '/a%7F'],
    ['a malformed escape', '/a%zz'],
    ['a truncated escape', '/a%2'],
    ['a tab', '/a\tb'],
    ['a line feed', '/a\nb'],
    ['a space', '/a b'],
    ['a non-ASCII character', '/caf\u00e9'],
    ['a fullwidth slash', '/a\uff0fb'],
    ['a fragment', '/chat#x'],
    ['another query', '/chat?debug=1'],
    ['an empty query', '/chat?'],
    ['no leading slash', 'chat/completions'],
    ['a scheme', 'http://evil.example.com/x'],
    ['an empty suffix', ''],
    ['a port change through the authority', '/:80@evil.example.com'],
    ['a suffix past its bound', `/${'a'.repeat(2048)}`],
  ])('refuses %s', (_what, suffix) => {
    expect(confinedUrl(BASE, suffix, 'openai-completions')).toBeUndefined();
  });

  it('takes only the query of the suffix\'s own API', () => {
    expect(confinedUrl(BASE, '/models/g:streamGenerateContent?alt=sse', 'google-generative-ai')?.href).toBe('http://127.0.0.1:1234/v1/models/g:streamGenerateContent?alt=sse');
    expect(confinedUrl(BASE, '/models/g:streamGenerateContent?beta=true', 'google-generative-ai')).toBeUndefined();
    expect(confinedUrl(BASE, '/v1/messages?alt=sse', 'anthropic-messages')).toBeUndefined();
    expect(confinedUrl(BASE, '/chat/completions?beta=true', 'openai-completions')).toBeUndefined();
    expect(confinedUrl(BASE, '/chat/completions?alt=sse', 'openai-completions')).toBeUndefined();
    for (const query of ['alt=sse&key=k', 'key=k', 'key=k&alt=sse', 'alt=sse&alt=sse', 'alt=SSE', 'alt=sse&', '']) {
      expect(confinedUrl(BASE, `/models/g:streamGenerateContent?${query}`, 'google-generative-ai'), query).toBeUndefined();
    }
    expect(confinedUrl(BASE, '/chat/completions', 'bedrock-converse-stream')?.href).toBe('http://127.0.0.1:1234/v1/chat/completions');
    expect(confinedUrl(BASE, '/chat/completions?beta=true', 'bedrock-converse-stream')).toBeUndefined();
  });

  it('refuses a base that is not http(s) or holds credentials or a query', () => {
    expect(confinedUrl('file:///etc', '/passwd', 'openai-completions')).toBeUndefined();
    expect(confinedUrl('http://user:pw@127.0.0.1/v1', '/x', 'openai-completions')).toBeUndefined();
    expect(confinedUrl('http://127.0.0.1/v1?key=1', '/x', 'openai-completions')).toBeUndefined();
    expect(confinedUrl(BASE, 42, 'openai-completions')).toBeUndefined();
  });
});

describe('suffixOf', () => {
  it('takes the path below the base and its query, and refuses another origin or a path outside the base', () => {
    expect(suffixOf(BASE, new URL('http://127.0.0.1:1234/v1/chat/completions'))).toBe('/chat/completions');
    expect(suffixOf('https://api.example.com', new URL('https://api.example.com/v1/messages?beta=true'))).toBe('/v1/messages?beta=true');
    expect(suffixOf(BASE, new URL('http://127.0.0.1:1235/v1/chat'))).toBeUndefined();
    expect(suffixOf(BASE, new URL('http://localhost:1234/v1/chat'))).toBeUndefined();
    expect(suffixOf(BASE, new URL('http://127.0.0.1:1234/v2/chat'))).toBeUndefined();
    // a path that only starts with the base's text is outside it
    expect(suffixOf(BASE, new URL('http://127.0.0.1:1234/v1evil'))).toBeUndefined();
    expect(suffixOf(BASE, new URL('http://127.0.0.1:1234/v1'))).toBeUndefined();
  });
});

describe('routedRequestHeaders', () => {
  it('keeps the allowlist and the token headers and drops everything else', () => {
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'x',
      'openai-beta': 'y',
      'user-agent': 'pi',
      authorization: 'Bearer dmr_t',
      'x-api-key': 'dmr_t',
      cookie: 'a=1',
      'x-team': 'secret',
      'x-goog-api-key': 'k',
      'x-forwarded-for': '10.0.0.1',
      host: 'evil.example.com',
    });
    expect(Object.fromEntries(routedRequestHeaders('openai-completions', headers))).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'x',
      'openai-beta': 'y',
      'user-agent': 'pi',
      authorization: 'Bearer dmr_t',
      'x-api-key': 'dmr_t',
    });
    // Google's token travels in x-goog-api-key alone
    expect(Object.fromEntries(routedRequestHeaders('google-generative-ai', headers))).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'x',
      'openai-beta': 'y',
      'user-agent': 'pi',
      'x-goog-api-key': 'k',
    });
  });
});

describe('routedSuffix', () => {
  const GOOGLE_IDS = ['gemini-2.5-pro', 'gemini-3.1-flash-lite'];
  const stream = (id: string): string => `/models/${id}:streamGenerateContent?alt=sse`;

  it('takes each API\'s one request, and Google\'s only for a model the definition lists', () => {
    expect(routedSuffix('openai-completions', '/chat/completions', [])).toBe(true);
    expect(routedSuffix('anthropic-messages', '/v1/messages?beta=true', [])).toBe(true);
    for (const id of GOOGLE_IDS) expect(routedSuffix('google-generative-ai', stream(id), GOOGLE_IDS)).toBe(true);
    expect(routedSuffix('google-generative-ai', stream('gemini-2.5-pro'), [])).toBe(false);
    expect(routedSuffix('bedrock-converse-stream', '/chat/completions', [])).toBe(false);
    expect(routedSuffix('google-vertex', stream('gemini-2.5-pro'), GOOGLE_IDS)).toBe(false);
  });

  it.each([
    ['another model\'s path', stream('gemini-2.5-flash')],
    ['a listed model\'s prefix', stream('gemini-2.5')],
    ['generateContent', '/models/gemini-2.5-pro:generateContent'],
    ['generateContent with the stream query', '/models/gemini-2.5-pro:generateContent?alt=sse'],
    ['countTokens', '/models/gemini-2.5-pro:countTokens'],
    ['the stream without its query', '/models/gemini-2.5-pro:streamGenerateContent'],
    ['an extra query', '/models/gemini-2.5-pro:streamGenerateContent?alt=sse&x=1'],
    ['a key query', '/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=k'],
    ['a key query alone', '/models/gemini-2.5-pro:streamGenerateContent?key=k'],
    ['an encoded slash', '/models/gemini-2.5-pro%2F..%2Ffiles:streamGenerateContent?alt=sse'],
    ['an encoded dot', '/models/gemini-2%2e5-pro:streamGenerateContent?alt=sse'],
    ['an encoded percent', '/models/gemini-2.5-pro%25:streamGenerateContent?alt=sse'],
    ['the model listing', '/models'],
    ['a file upload', '/files'],
    ['a tuned model', '/tunedModels/gemini-2.5-pro:streamGenerateContent?alt=sse'],
    ['an OpenAI path', '/chat/completions'],
  ])('refuses %s on a Google definition', (_what, suffix) => {
    expect(routedSuffix('google-generative-ai', suffix, GOOGLE_IDS)).toBe(false);
  });

  it('never composes a suffix for an id the SDK rewrites, refuses or would let the URL parser rewrite', () => {
    for (const id of ['models/gemini-2.5-pro', 'tunedModels/t1', 'a/b', 'a..b', '..', '.hidden', 'a b', 'a%2fb', 'a%2eb', 'a\\b', 'a?b', 'a#b', 'a&b', 'a:b', 'caf\u00e9', '']) {
      expect(routedSuffix('google-generative-ai', stream(id), [id]), id).toBe(false);
      expect(routedDefinition('google-generative-ai', ['gemini-2.5-pro', id]), id).toEqual(['gemini-2.5-pro']);
    }
    expect(routedDefinition('google-generative-ai', GOOGLE_IDS)).toEqual(GOOGLE_IDS);
    expect(routedDefinition('openai-completions', ['a/b'])).toEqual(['a/b']);
    expect(routedDefinition('bedrock-converse-stream', [])).toBeUndefined();
  });

  it('composes no Google request past the suffix bound, which confinedUrl would refuse', () => {
    const longest = 'g'.repeat(ENDPOINT_SUFFIX_MAX - stream('').length);
    expect(stream(longest)).toHaveLength(ENDPOINT_SUFFIX_MAX);
    expect(routedDefinition('google-generative-ai', [longest, `${longest}g`])).toEqual([longest]);
    expect(routedSuffix('google-generative-ai', stream(longest), [longest])).toBe(true);
    expect(routedSuffix('google-generative-ai', stream(`${longest}g`), [`${longest}g`])).toBe(false);
  });
});

const HOST_A: EndpointAsker = { hostId: 'host-a', attachId: 'a'.repeat(32) };
const HOST_A_AGAIN: EndpointAsker = { hostId: 'host-a', attachId: 'b'.repeat(32) };
const HOST_B: EndpointAsker = { hostId: 'host-b', attachId: 'c'.repeat(32) };

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function serveSetUp(
  definitions: Record<string, ServedDefinition>,
  credential: EndpointServeDeps['credential'] = async () => ({ key: 'real-key', headers: [['X-Team', 'team-secret']] }),
  answer: () => Response = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'a=1' } }),
) {
  const sent: Sent[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body === undefined ? '' : new TextDecoder().decode(init.body as Uint8Array);
    sent.push({ url: String(input), method: init?.method ?? 'GET', headers, body });
    return answer();
  }) as unknown as typeof fetch;
  const viaHost = {
    open: vi.fn(async (_params: unknown, _signal?: AbortSignal): Promise<{ handle: string }> => ({ handle: 'f'.repeat(32) })),
    write: vi.fn(async ({ offset, data }: { offset: number; data: Uint8Array }) => ({ received: offset + data.byteLength })),
    head: vi.fn(async () => ({ state: 'answered' as const, status: 200, headers: [] as EndpointHeaders })),
    read: vi.fn(async () => ({ data: new Uint8Array(0), done: true })),
    close: vi.fn(async () => undefined),
  } satisfies EndpointRelayCalls<ViaHostEndpointTarget>;
  const serve = createEndpointServe({ definition: (id) => definitions[id], credential, viaHost, stream: { fetchImpl, pollMs: 50 } });
  return { serve, sent, fetchImpl, viaHost };
}

const LAB: ServedDefinition = { id: 'lab', baseUrl: BASE, api: 'openai-completions', location: { kind: 'thisComputer' } };

async function tokenOf(serve: ReturnType<typeof createEndpointServe>, asker: EndpointAsker, id: string): Promise<string> {
  const answer = await serve.token(asker, id);
  if (answer.type !== 'api_key') throw new Error(`no token for ${id}`);
  return answer.key;
}

function open(asker: EndpointAsker, definitionId: string, suffix: string, headers: EndpointHeaders, bodyBytes = 0) {
  return { asker, target: { definitionId, suffix }, method: 'POST' as const, headers, bodyBytes, purpose: 'model' as const };
}

describe('createEndpointServe', () => {
  it('mints a dmr_ token per attach and definition, the same on each ask, none for a definition not relayed with route relay', async () => {
    const { serve } = serveSetUp({ lab: LAB, other: { ...LAB, id: 'other' } });
    serve.relayed(HOST_A, ['lab']);
    serve.relayed(HOST_A_AGAIN, ['lab']);
    const token = await tokenOf(serve, HOST_A, 'lab');
    expect(token).toMatch(ENDPOINT_TOKEN_PATTERN);
    expect(await tokenOf(serve, HOST_A, 'lab')).toBe(token);
    expect(await tokenOf(serve, HOST_A_AGAIN, 'lab')).not.toBe(token);
    // relayed to the host with route direct, so main never lists it
    expect(await serve.token(HOST_A, 'other')).toEqual({ type: 'none' });
    expect(await serve.token(HOST_B, 'lab')).toEqual({ type: 'none' });
  });

  it('answers none when this computer holds no key for the definition', async () => {
    const { serve } = serveSetUp({ lab: LAB }, async () => undefined);
    serve.relayed(HOST_A, ['lab']);
    expect(await serve.token(HOST_A, 'lab')).toEqual({ type: 'none' });
  });

  it('swaps the token for the real key and adds the configured headers, dropping every other inbound header', async () => {
    const { serve, sent } = serveSetUp({ lab: LAB });
    serve.relayed(HOST_A, ['lab']);
    const token = await tokenOf(serve, HOST_A, 'lab');
    const body = new TextEncoder().encode('{"model":"m1"}');
    const { handle } = await serve.open(open(HOST_A, 'lab', '/chat/completions', [
      ['authorization', `Bearer ${token}`],
      ['content-type', 'application/json'],
      ['x-team', 'forged'],
      ['cookie', 'a=1'],
      ['x-forwarded-host', 'evil.example.com'],
    ], body.byteLength));
    await serve.write({ asker: HOST_A, handle, offset: 0, data: body });
    const head = await serve.head({ asker: HOST_A, handle });
    expect(head).toEqual({ state: 'answered', status: 200, headers: [['content-type', 'application/json']] });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      url: 'http://127.0.0.1:1234/v1/chat/completions',
      method: 'POST',
      headers: { authorization: 'Bearer real-key', 'content-type': 'application/json', 'x-team': 'team-secret' },
      body: '{"model":"m1"}',
    });
    const read = await serve.read({ asker: HOST_A, handle });
    expect(new TextDecoder().decode(read.data)).toBe('{"ok":true}');
    await serve.close({ asker: HOST_A, handle });
  });

  it('places the key as Anthropic Messages does, in x-api-key, and with authHeader in authorization too', async () => {
    const { serve, sent } = serveSetUp({ ant: { ...LAB, id: 'ant', api: 'anthropic-messages' }, bearer: { ...LAB, id: 'bearer', api: 'anthropic-messages', authHeader: true } }, async () => ({ key: 'real-key', headers: [] }));
    serve.relayed(HOST_A, ['ant', 'bearer']);
    const ant = await tokenOf(serve, HOST_A, 'ant');
    const bearer = await tokenOf(serve, HOST_A, 'bearer');
    const first = await serve.open(open(HOST_A, 'ant', '/v1/messages?beta=true', [['x-api-key', ant], ['anthropic-version', '2023-06-01']]));
    await serve.head({ asker: HOST_A, handle: first.handle });
    const second = await serve.open(open(HOST_A, 'bearer', '/v1/messages?beta=true', [['x-api-key', bearer], ['authorization', `Bearer ${bearer}`]]));
    await serve.head({ asker: HOST_A, handle: second.handle });
    expect(sent[0]!.url).toBe('http://127.0.0.1:1234/v1/v1/messages?beta=true');
    expect(sent[0]!.headers).toEqual({ 'x-api-key': 'real-key', 'anthropic-version': '2023-06-01' });
    expect(sent[1]!.headers).toEqual({ 'x-api-key': 'real-key', authorization: 'Bearer real-key' });
  });

  it('refuses a token of another attach or another host, a missing token, and one header of two that differs', async () => {
    const { serve, fetchImpl } = serveSetUp({ lab: LAB, ant: { ...LAB, id: 'ant', api: 'anthropic-messages', authHeader: true } });
    serve.relayed(HOST_A, ['lab', 'ant']);
    serve.relayed(HOST_A_AGAIN, ['lab']);
    serve.relayed(HOST_B, ['lab']);
    await tokenOf(serve, HOST_A, 'lab');
    const otherAttach = await tokenOf(serve, HOST_A_AGAIN, 'lab');
    const otherHost = await tokenOf(serve, HOST_B, 'lab');
    const ant = await tokenOf(serve, HOST_A, 'ant');
    await expect(serve.open(open(HOST_A, 'lab', '/chat/completions', [['authorization', `Bearer ${otherAttach}`]]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    await expect(serve.open(open(HOST_A, 'lab', '/chat/completions', [['authorization', `Bearer ${otherHost}`]]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    await expect(serve.open(open(HOST_A, 'lab', '/chat/completions', [['content-type', 'application/json']]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    await expect(serve.open(open(HOST_A, 'lab', '/chat/completions', [['authorization', 'Bearer real-key']]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    await expect(serve.open(open(HOST_A, 'ant', '/v1/messages?beta=true', [['x-api-key', ant], ['authorization', `Bearer ${otherAttach}`]]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    // a token of a definition this attach holds no token for yet
    await expect(serve.open(open(HOST_B, 'lab', '/chat/completions', [['authorization', `Bearer ${await tokenOf(serve, HOST_A, 'lab')}`]]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a definition not relayed to the asking attach, one relayed with route direct, and an unknown id', async () => {
    const { serve } = serveSetUp({ lab: LAB, direct: { ...LAB, id: 'direct' } });
    serve.relayed(HOST_A, ['lab']);
    const token = await tokenOf(serve, HOST_A, 'lab');
    const headers: EndpointHeaders = [['authorization', `Bearer ${token}`]];
    await expect(serve.open(open(HOST_B, 'lab', '/chat/completions', headers))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    await expect(serve.open(open(HOST_A_AGAIN, 'lab', '/chat/completions', headers))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    await expect(serve.open(open(HOST_A, 'direct', '/chat/completions', headers))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    await expect(serve.open(open(HOST_A, 'gone', '/chat/completions', headers))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
  });

  it('refuses a path outside the definition\'s base before anything runs, and an API that takes no routed fetch', async () => {
    const { serve, fetchImpl } = serveSetUp({ lab: LAB, bedrock: { ...LAB, id: 'bedrock', api: 'bedrock-converse-stream' }, vertex: { ...LAB, id: 'vertex', api: 'google-vertex', modelIds: ['gemini-2.5-pro'] } });
    serve.relayed(HOST_A, ['lab', 'bedrock', 'vertex']);
    const token = await tokenOf(serve, HOST_A, 'lab');
    const headers: EndpointHeaders = [['authorization', `Bearer ${token}`]];
    for (const suffix of ['/../admin', '/%2e%2E/admin', '//evil.example.com/x', '/@evil.example.com', '/%40evil', '/a\\b', '/a%5cb', 'x']) {
      await expect(serve.open(open(HOST_A, 'lab', suffix, headers))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    }
    await expect(serve.open(open(HOST_A, 'bedrock', '/model/m/converse-stream', headers))).rejects.toThrow('ENDPOINT_REFUSED:route-unsupported-api');
    await expect(serve.open(open(HOST_A, 'vertex', '/models/gemini-2.5-pro:streamGenerateContent?alt=sse', headers))).rejects.toThrow('ENDPOINT_REFUSED:route-unsupported-api');
    expect(await serve.token(HOST_A, 'bedrock')).toEqual({ type: 'none' });
    expect(await serve.token(HOST_A, 'vertex')).toEqual({ type: 'none' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('serves only the routed API\'s own model call: no other path, method or purpose gets the key', async () => {
    const { serve, fetchImpl } = serveSetUp({ lab: LAB, ant: { ...LAB, id: 'ant', api: 'anthropic-messages' } });
    serve.relayed(HOST_A, ['lab', 'ant']);
    const headers: EndpointHeaders = [['authorization', `Bearer ${await tokenOf(serve, HOST_A, 'lab')}`]];
    // a gateway's admin calls (LiteLLM's key minting), a router's management and a listing are paths below the base too
    for (const suffix of ['/key/generate', '/models', '/models/load', '/files', '/chat/completions/x', '/responses', '/v1/messages']) {
      await expect(serve.open(open(HOST_A, 'lab', suffix, headers))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    }
    await expect(serve.open({ ...open(HOST_A, 'lab', '/chat/completions', headers), method: 'GET' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(serve.open({ ...open(HOST_A, 'lab', '/chat/completions', headers), method: 'DELETE' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(serve.open({ ...open(HOST_A, 'lab', '/chat/completions', headers), purpose: 'probe' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(serve.open(open(HOST_A, 'ant', '/v1/messages', [['x-api-key', await tokenOf(serve, HOST_A, 'ant')]]))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('serves a built-in provider\'s gateway route at each routed API\'s own address, passing the request\'s own credential and minting nothing', async () => {
    const credential = vi.fn(async () => ({ key: 'never-sent', headers: [] }));
    const openrouter: ServedDefinition = {
      id: 'openrouter',
      baseUrl: 'http://127.0.0.1:4000/api/v1',
      api: 'openai-completions',
      location: { kind: 'direct' },
      builtinBases: { 'openai-completions': 'http://127.0.0.1:4000/api/v1', 'anthropic-messages': 'http://127.0.0.1:4000/api' },
    };
    const { serve, sent, fetchImpl } = serveSetUp({ openrouter }, credential);
    serve.relayed(HOST_A, ['openrouter']);
    expect(await serve.token(HOST_A, 'openrouter')).toEqual({ type: 'none' });
    const messages = await serve.open(open(HOST_A, 'openrouter', '/v1/messages?beta=true', [['x-api-key', 'sk-or-a'], ['anthropic-version', '2023-06-01'], ['cookie', 'a=1']]));
    await serve.head({ asker: HOST_A, handle: messages.handle });
    const completions = await serve.open(open(HOST_A, 'openrouter', '/chat/completions', [['authorization', 'Bearer sk-or-a']]));
    await serve.head({ asker: HOST_A, handle: completions.handle });
    expect(sent.map(({ url, headers }) => [url, headers])).toEqual([
      ['http://127.0.0.1:4000/api/v1/messages?beta=true', { 'x-api-key': 'sk-or-a', 'anthropic-version': '2023-06-01' }],
      ['http://127.0.0.1:4000/api/v1/chat/completions', { authorization: 'Bearer sk-or-a' }],
    ]);
    expect(credential).not.toHaveBeenCalled();
    // only a routed API's one request, and only for the attach it was relayed to
    await expect(serve.open(open(HOST_A, 'openrouter', '/models', []))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(serve.open(open(HOST_A, 'openrouter', '/responses', []))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(serve.open(open(HOST_B, 'openrouter', '/chat/completions', []))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('serves OpenRouter\'s image request on its built-in route with the request\'s own bearer, and no other path, query, method or purpose', async () => {
    const credential = vi.fn(async () => ({ key: 'never-sent', headers: [] }));
    const gateway = 'http://127.0.0.1:4000/api/v1';
    const openrouter: ServedDefinition = {
      id: 'openrouter',
      baseUrl: gateway,
      api: 'openai-completions',
      location: { kind: 'direct' },
      builtinBases: { 'openai-completions': gateway, 'anthropic-messages': 'http://127.0.0.1:4000/api', 'openrouter-chat-images': gateway, 'openrouter-images': gateway },
    };
    const { serve, sent, fetchImpl } = serveSetUp({ openrouter }, credential);
    serve.relayed(HOST_A, ['openrouter']);
    const images = await serve.open(open(HOST_A, 'openrouter', '/images', [['authorization', 'Bearer sk-or-a'], ['content-type', 'application/json'], ['x-title', 'pi']]));
    await serve.head({ asker: HOST_A, handle: images.handle });
    expect(sent.map(({ url, method, headers }) => [url, method, headers])).toEqual([[`${gateway}/images`, 'POST', { authorization: 'Bearer sk-or-a', 'content-type': 'application/json' }]]);
    expect(credential).not.toHaveBeenCalled();
    for (const suffix of ['/images?model=x', '/images/edits', '/images/generations', '/images/', '/image', '/chat/completions?stream=true', '/generation', '/credits', '/models/user']) {
      await expect(serve.open(open(HOST_A, 'openrouter', suffix, [['authorization', 'Bearer sk-or-a']]))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    }
    await expect(serve.open({ ...open(HOST_A, 'openrouter', '/images', []), method: 'GET' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(serve.open({ ...open(HOST_A, 'openrouter', '/images', []), purpose: 'probe' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(serve.open(open(HOST_B, 'openrouter', '/images', []))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses an image request on a route whose provider has no image API, and on a user definition, which relays chat only', async () => {
    const anthropic: ServedDefinition = { id: 'anthropic', baseUrl: 'http://127.0.0.1:4000', api: 'anthropic-messages', location: { kind: 'direct' }, builtinBases: { 'anthropic-messages': 'http://127.0.0.1:4000', 'openai-completions': 'http://127.0.0.1:4000' } };
    const { serve, fetchImpl } = serveSetUp({ anthropic, lab: LAB });
    serve.relayed(HOST_A, ['anthropic', 'lab']);
    await expect(serve.open(open(HOST_A, 'anthropic', '/images', [['authorization', 'Bearer sk-ant']]))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(serve.open(open(HOST_A, 'lab', '/images', [['authorization', `Bearer ${await tokenOf(serve, HOST_A, 'lab')}`]]))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    // an image API is no user definition's: no token, so not even its own request goes through
    expect(routedDefinition('openrouter-images', ['black-forest-labs/flux-3-image'])).toBeUndefined();
    expect(routedDefinition('openrouter-chat-images', ['google/gemini-2.5-flash-image'])).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('closes an attach\'s running requests for a definition no longer relayed to it, and keeps the rest', async () => {
    const { serve } = serveSetUp({ lab: LAB, kept: { ...LAB, id: 'kept' } });
    serve.relayed(HOST_A, ['lab', 'kept']);
    const lab = await serve.open(open(HOST_A, 'lab', '/chat/completions', [['authorization', `Bearer ${await tokenOf(serve, HOST_A, 'lab')}`]]));
    const kept = await serve.open(open(HOST_A, 'kept', '/chat/completions', [['authorization', `Bearer ${await tokenOf(serve, HOST_A, 'kept')}`]]));
    serve.relayed(HOST_A, ['kept']);
    await expect(serve.head({ asker: HOST_A, handle: lab.handle })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    expect(await serve.head({ asker: HOST_A, handle: kept.handle })).toMatchObject({ state: 'answered' });
    expect(await serve.token(HOST_A, 'lab')).toEqual({ type: 'none' });
  });

  it('sends nothing when the attach detached, the definition left it, or its address or Location changed while the key resolved', async () => {
    const definitions: Record<string, ServedDefinition> = { lab: LAB };
    const credential = vi.fn<EndpointServeDeps['credential']>(async () => ({ key: 'real-key', headers: [] }));
    const { serve, fetchImpl, viaHost } = serveSetUp(definitions, credential);
    for (const meanwhile of [
      () => serve.detach(HOST_A),
      () => serve.relayed(HOST_A, []),
      () => { definitions['lab'] = { ...LAB, baseUrl: 'http://10.0.0.9:1234/v1' }; },
      () => { definitions['lab'] = { ...LAB, location: { kind: 'host', hostId: 'nas-box' } }; },
    ]) {
      definitions['lab'] = LAB;
      serve.relayed(HOST_A, ['lab']);
      const token = await tokenOf(serve, HOST_A, 'lab');
      let resolveKey: ((value: ServedCredential) => void) | undefined;
      credential.mockImplementationOnce(() => new Promise((resolve) => { resolveKey = resolve; }));
      const opening = serve.open(open(HOST_A, 'lab', '/chat/completions', [['authorization', `Bearer ${token}`]]));
      await vi.waitFor(() => expect(resolveKey).toBeDefined());
      meanwhile();
      resolveKey!({ key: 'real-key', headers: [] });
      await expect(opening).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(viaHost.open).not.toHaveBeenCalled();
  });

  it('passes the caller\'s abort to the host\'s open, and closes a handle that opened after it', async () => {
    const { serve, viaHost } = serveSetUp({ nas: { ...LAB, id: 'nas', location: { kind: 'host', hostId: 'nas-box' } } });
    serve.relayed(HOST_A, ['nas']);
    const token = await tokenOf(serve, HOST_A, 'nas');
    const controller = new AbortController();
    let opened: (() => void) | undefined;
    viaHost.open.mockImplementationOnce((_params: unknown, signal?: AbortSignal) => new Promise<{ handle: string }>((resolve) => {
      expect(signal).toBe(controller.signal);
      opened = () => resolve({ handle: 'f'.repeat(32) });
    }));
    const opening = serve.open(open(HOST_A, 'nas', '/chat/completions', [['authorization', `Bearer ${token}`]]), controller.signal);
    await vi.waitFor(() => expect(opened).toBeDefined());
    controller.abort();
    opened!();
    await expect(opening).rejects.toThrow();
    expect(viaHost.close).toHaveBeenCalledWith({ handle: 'f'.repeat(32) });
  });

  it('runs a definition located on a host through that host\'s engine with the resolved URL and the swapped headers', async () => {
    const { serve, viaHost, fetchImpl } = serveSetUp({ nas: { ...LAB, id: 'nas', location: { kind: 'host', hostId: 'nas-box' } } });
    serve.relayed(HOST_A, ['nas']);
    const token = await tokenOf(serve, HOST_A, 'nas');
    const { handle } = await serve.open(open(HOST_A, 'nas', '/chat/completions', [['authorization', `Bearer ${token}`], ['accept', 'text/event-stream']], 2));
    await serve.write({ asker: HOST_A, handle, offset: 0, data: new Uint8Array([123, 125]) });
    expect(viaHost.open).toHaveBeenCalledWith({
      target: { hostId: 'nas-box', url: 'http://127.0.0.1:1234/v1/chat/completions', definitionId: 'nas', askedBy: 'host-a' },
      method: 'POST',
      headers: [['accept', 'text/event-stream'], ['authorization', 'Bearer real-key'], ['X-Team', 'team-secret']],
      bodyBytes: 2,
      purpose: 'model',
    }, undefined);
    expect(viaHost.write).toHaveBeenCalledWith({ handle: 'f'.repeat(32), offset: 0, data: new Uint8Array([123, 125]) }, expect.anything());
    await serve.close({ asker: HOST_A, handle });
    expect(viaHost.close).toHaveBeenCalledWith({ handle: 'f'.repeat(32) });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('binds a handle to its attach, and a detach ends the attach\'s tokens and closes its requests', async () => {
    const { serve } = serveSetUp({ lab: LAB });
    serve.relayed(HOST_A, ['lab']);
    serve.relayed(HOST_A_AGAIN, ['lab']);
    const token = await tokenOf(serve, HOST_A, 'lab');
    const { handle } = await serve.open(open(HOST_A, 'lab', '/chat/completions', [['authorization', `Bearer ${token}`]]));
    await expect(serve.read({ asker: HOST_A_AGAIN, handle })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    await expect(serve.read({ asker: HOST_B, handle })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    serve.detach(HOST_A);
    await expect(serve.read({ asker: HOST_A, handle })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    serve.relayed(HOST_A, ['lab']);
    await expect(serve.open(open(HOST_A, 'lab', '/chat/completions', [['authorization', `Bearer ${token}`]]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    // a token of the attach that ended is never minted again
    expect(await tokenOf(serve, HOST_A, 'lab')).not.toBe(token);
  });

  it('opens at most 8 requests per asking host', async () => {
    const { serve } = serveSetUp({ lab: LAB });
    serve.relayed(HOST_A, ['lab']);
    serve.relayed(HOST_A_AGAIN, ['lab']);
    serve.relayed(HOST_B, ['lab']);
    const opened = async (asker: EndpointAsker) => serve.open(open(asker, 'lab', '/chat/completions', [['authorization', `Bearer ${await tokenOf(serve, asker, 'lab')}`]]));
    const handles = [];
    for (let index = 0; index < 4; index++) handles.push(await opened(HOST_A), await opened(HOST_A_AGAIN));
    await expect(opened(HOST_A)).rejects.toThrow('ENDPOINT_REFUSED:too-many-open');
    await expect(opened(HOST_A_AGAIN)).rejects.toThrow('ENDPOINT_REFUSED:too-many-open');
    await opened(HOST_B);
    await serve.close({ asker: HOST_A, handle: handles[0]!.handle });
    await opened(HOST_A);
    serve.dispose();
  });
});

describe('createEndpointServe for Google AI Studio', () => {
  const GOOGLE_BASE = 'http://127.0.0.1:1234/v1beta';
  const GEM: ServedDefinition = { id: 'gem', baseUrl: GOOGLE_BASE, api: 'google-generative-ai', location: { kind: 'thisComputer' }, modelIds: ['gemini-2.5-pro', 'gemini-3.1-flash-lite'] };
  const stream = (id: string): string => `/models/${id}:streamGenerateContent?alt=sse`;

  async function googleServe(definitions: Record<string, ServedDefinition> = { gem: GEM }, credential?: EndpointServeDeps['credential'], answer?: () => Response) {
    const setUp = serveSetUp(definitions, credential, answer);
    setUp.serve.relayed(HOST_A, Object.keys(definitions));
    const token = await tokenOf(setUp.serve, HOST_A, Object.keys(definitions)[0]!);
    return { ...setUp, token };
  }

  it('sends a listed model\'s stream with this computer\'s key in x-goog-api-key and none of the host\'s auth headers', async () => {
    const { serve, sent, token } = await googleServe();
    for (const id of GEM.modelIds!) {
      const { handle } = await serve.open(open(HOST_A, 'gem', stream(id), [
        ['x-goog-api-key', token],
        ['authorization', 'Bearer host-key'],
        ['x-api-key', 'host-key'],
        ['x-goog-api-client', 'google-genai-sdk/3.6.1'],
        ['content-type', 'application/json'],
      ]));
      await serve.head({ asker: HOST_A, handle });
    }
    expect(sent.map(({ url, method, headers }) => [url, method, headers])).toEqual(GEM.modelIds!.map((id) => [
      `${GOOGLE_BASE}${stream(id)}`,
      'POST',
      { 'content-type': 'application/json', 'x-goog-api-key': 'real-key', 'x-team': 'team-secret' },
    ]));
  });

  it('adds the key as a bearer too for a definition with authHeader, as pi does for any API', async () => {
    const { serve, sent, token } = await googleServe({ gem: { ...GEM, authHeader: true } }, async () => ({ key: 'real-key', headers: [] }));
    const { handle } = await serve.open(open(HOST_A, 'gem', stream('gemini-2.5-pro'), [['x-goog-api-key', token], ['authorization', `Bearer ${token}`]]));
    await serve.head({ asker: HOST_A, handle });
    expect(sent.map(({ headers }) => headers)).toEqual([{ 'x-goog-api-key': 'real-key', authorization: 'Bearer real-key' }]);
  });

  it('serves a Google definition\'s models its path confines and refuses the others, minting no token when none is confinable', async () => {
    const long = 'g'.repeat(ENDPOINT_SUFFIX_MAX);
    const { serve, sent } = serveSetUp({ gem: { ...GEM, modelIds: ['gemini-2.5-pro', 'tunedModels/t1', long] }, tuned: { ...GEM, id: 'tuned', modelIds: ['tunedModels/t1', long] } });
    serve.relayed(HOST_A, ['gem', 'tuned']);
    const token = await tokenOf(serve, HOST_A, 'gem');
    const { handle } = await serve.open(open(HOST_A, 'gem', stream('gemini-2.5-pro'), [['x-goog-api-key', token]]));
    await serve.head({ asker: HOST_A, handle });
    for (const suffix of ['/tunedModels/t1:streamGenerateContent?alt=sse', stream('tunedModels/t1'), stream(long)]) {
      await expect(serve.open(open(HOST_A, 'gem', suffix, [['x-goog-api-key', token]])), suffix).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    }
    expect(sent.map(({ url }) => url)).toEqual([`${GOOGLE_BASE}${stream('gemini-2.5-pro')}`]);
    expect(await serve.token(HOST_A, 'tuned')).toEqual({ type: 'none' });
  });

  it('takes the token only from x-goog-api-key', async () => {
    const { serve, fetchImpl, token } = await googleServe();
    await expect(serve.open(open(HOST_A, 'gem', stream('gemini-2.5-pro'), [['authorization', `Bearer ${token}`]]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    await expect(serve.open(open(HOST_A, 'gem', stream('gemini-2.5-pro'), [['x-api-key', token]]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    await expect(serve.open(open(HOST_A, 'gem', stream('gemini-2.5-pro'), [['x-goog-api-key', 'real-key']]))).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['another model\'s path', stream('gemini-2.5-flash')],
    ['generateContent', '/models/gemini-2.5-pro:generateContent'],
    ['generateContent with the stream query', '/models/gemini-2.5-pro:generateContent?alt=sse'],
    ['countTokens', '/models/gemini-2.5-pro:countTokens'],
    ['an extra query', '/models/gemini-2.5-pro:streamGenerateContent?alt=sse&x=1'],
    ['a key query', '/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=k'],
    ['a key query alone', '/models/gemini-2.5-pro:streamGenerateContent?key=k'],
    ['an encoded slash', '/models/gemini-2.5-pro%2F..%2Fcached:streamGenerateContent?alt=sse'],
    ['an encoded dot', '/models/gemini-2%2E5-pro:streamGenerateContent?alt=sse'],
    ['an encoded percent', '/models/gemini-2.5-pro%25:streamGenerateContent?alt=sse'],
    ['a dot-dot segment', '/models/../files:streamGenerateContent?alt=sse'],
    ['the model listing', '/models'],
    ['a file upload', '/files'],
    ['an OpenAI path', '/chat/completions'],
    ['the Anthropic query', '/models/gemini-2.5-pro:streamGenerateContent?beta=true'],
  ])('refuses %s with outside-base, and nothing reaches Google', async (_what, suffix) => {
    const { serve, fetchImpl, token } = await googleServe();
    await expect(serve.open(open(HOST_A, 'gem', suffix, [['x-goog-api-key', token]]))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a model whose id the SDK sends as a resource name of its own (`models/…`, `tunedModels/…`)', async () => {
    const { serve, fetchImpl } = serveSetUp({ gem: { ...GEM, modelIds: ['models/gemini-2.5-pro', 'tunedModels/t1'] } });
    serve.relayed(HOST_A, ['gem']);
    const token = `dmr_${'a'.repeat(43)}`;
    for (const suffix of [stream('gemini-2.5-pro'), stream('models/gemini-2.5-pro'), '/tunedModels/t1:streamGenerateContent?alt=sse', stream('tunedModels/t1')]) {
      await expect(serve.open(open(HOST_A, 'gem', suffix, [['x-goog-api-key', token]])), suffix).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a model the definition dropped while the key resolved', async () => {
    const definitions: Record<string, ServedDefinition> = { gem: GEM };
    let resolveKey: ((value: ServedCredential) => void) | undefined;
    const { serve, fetchImpl, token } = await googleServe(definitions, vi.fn<EndpointServeDeps['credential']>()
      .mockResolvedValueOnce({ key: 'real-key', headers: [] })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveKey = resolve; })));
    const opening = serve.open(open(HOST_A, 'gem', stream('gemini-2.5-pro'), [['x-goog-api-key', token]]));
    await vi.waitFor(() => expect(resolveKey).toBeDefined());
    definitions['gem'] = { ...GEM, modelIds: ['gemini-3.1-flash-lite'] };
    resolveKey!({ key: 'real-key', headers: [] });
    await expect(opening).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('takes no Google request on a built-in provider\'s gateway route, which relays no model list', async () => {
    const credential = vi.fn(async () => ({ key: 'never-sent', headers: [] }));
    const { serve, fetchImpl } = serveSetUp({
      openrouter: { id: 'openrouter', baseUrl: GOOGLE_BASE, api: 'openai-completions', location: { kind: 'direct' }, builtinBases: { 'openai-completions': GOOGLE_BASE, 'google-generative-ai': GOOGLE_BASE } },
    }, credential);
    serve.relayed(HOST_A, ['openrouter']);
    await expect(serve.open(open(HOST_A, 'openrouter', stream('gemini-2.5-pro'), [['x-goog-api-key', 'device-key']]))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs pi\'s real Google stream from a host through the relay to a fake Google, which sees only this computer\'s key', async () => {
    const reply = 'data: {"candidates":[{"content":{"parts":[{"text":"from this computer"}],"role":"model"},"finishReason":"STOP"}]}\n\n';
    const { serve, sent, token } = await googleServe({ gem: GEM }, async () => ({ key: 'real-key', headers: [] }), () => new Response(reply, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const relayCalls: EndpointRelayCalls<UserEndpointTarget> = {
      open: (params, signal) => serve.open({ ...params, asker: HOST_A }, signal),
      write: (params, signal) => serve.write({ ...params, asker: HOST_A }, signal),
      head: (params, signal) => serve.head({ ...params, asker: HOST_A }, signal),
      read: (params, signal) => serve.read({ ...params, asker: HOST_A }, signal),
      close: (params) => serve.close({ ...params, asker: HOST_A }),
    };
    const { stream: googleStream } = await import('@earendil-works/pi-ai/api/google-generative-ai');
    const fetch = routedFetch({ id: 'gem', baseUrl: GOOGLE_BASE, api: 'google-generative-ai', modelIds: [...GEM.modelIds!] }, relayCalls);
    const model = {
      id: 'gemini-2.5-pro', name: 'Gemini', api: 'google-generative-ai', provider: 'gem', baseUrl: GOOGLE_BASE, reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100,
    } as Model<'google-generative-ai'>;
    const result = await googleStream(model, normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }), { apiKey: token, fetch, maxRetries: 0 }).result();
    expect(result.stopReason, result.errorMessage).toBe('stop');
    expect(result.content).toEqual([expect.objectContaining({ type: 'text', text: 'from this computer' })]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`${GOOGLE_BASE}${stream('gemini-2.5-pro')}`);
    expect(sent[0]!.headers['x-goog-api-key']).toBe('real-key');
    expect(Object.keys(sent[0]!.headers).sort()).toEqual(['content-type', 'user-agent', 'x-goog-api-key']);
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
  });
});

describe('routedFetch', () => {
  const LAB_ROUTE = { id: 'lab', baseUrl: BASE, api: 'openai-completions', modelIds: ['m1'] };

  function calls(overrides: Partial<EndpointRelayCalls<UserEndpointTarget>> = {}) {
    const written: { offset: number; size: number }[] = [];
    const relay = {
      open: vi.fn(async () => ({ handle: 'e'.repeat(32) })),
      write: vi.fn(async ({ offset, data }: { offset: number; data: Uint8Array }) => {
        written.push({ offset, size: data.byteLength });
        return { received: offset + data.byteLength };
      }),
      head: vi.fn(async () => ({ state: 'answered' as const, status: 200, headers: [['content-type', 'text/event-stream']] as EndpointHeaders })),
      read: vi.fn(async () => ({ data: new TextEncoder().encode('data: 1\n\n'), done: true })),
      close: vi.fn(async () => undefined),
      ...overrides,
    };
    return { relay, written };
  }

  it('sends the suffix, the allowlisted headers and the body in chunks of at most 256 KiB, and streams the answer', async () => {
    const { relay, written } = calls({
      head: vi.fn()
        .mockResolvedValueOnce({ state: 'pending' })
        .mockResolvedValueOnce({ state: 'answered', status: 200, headers: [['content-type', 'text/event-stream']] }),
    });
    const fetch = routedFetch(LAB_ROUTE, relay);
    const body = 'x'.repeat(600 * 1024);
    const response = await fetch(`${BASE}/chat/completions`, { method: 'POST', body, headers: { authorization: 'Bearer dmr_t', 'content-type': 'application/json', cookie: 'a=1', 'x-team': 'v' } });
    expect(relay.open).toHaveBeenCalledWith({
      target: { definitionId: 'lab', suffix: '/chat/completions' },
      method: 'POST',
      headers: [['authorization', 'Bearer dmr_t'], ['content-type', 'application/json']],
      bodyBytes: body.length,
      purpose: 'model',
    }, expect.anything());
    expect(written).toEqual([{ offset: 0, size: 262144 }, { offset: 262144, size: 262144 }, { offset: 524288, size: 90112 }]);
    expect(relay.head).toHaveBeenCalledTimes(2);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await response.text()).toBe('data: 1\n\n');
    expect(relay.close).toHaveBeenCalledTimes(1);
  });

  it('refuses a URL outside the relayed base before it opens anything', async () => {
    const { relay } = calls();
    const fetch = routedFetch(LAB_ROUTE, relay);
    await expect(fetch('http://127.0.0.1:1234/v2/chat', { method: 'POST', body: '{}' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(fetch('http://evil.example.com/v1/chat', { method: 'POST', body: '{}' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(fetch(`${BASE}/a%2f..%2fb`, { method: 'POST', body: '{}' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    // below the base but not the API's model call
    await expect(fetch(`${BASE}/key/generate`, { method: 'POST', body: '{}' })).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(fetch(`${BASE}/models`)).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    expect(relay.open).not.toHaveBeenCalled();
  });

  it('reads once per pull, so nothing past what the caller asked for is read ahead', async () => {
    let reads = 0;
    const { relay } = calls({
      read: vi.fn(async () => {
        reads++;
        return { data: new Uint8Array([reads]), done: false };
      }),
    });
    const response = await routedFetch(LAB_ROUTE, relay)(`${BASE}/chat/completions`, { method: 'POST', body: '{}' });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toBe(2);
    await reader.cancel();
    expect(relay.close).toHaveBeenCalledTimes(1);
  });

  it('cancels the pending read and sends close on the caller\'s abort', async () => {
    let readSignal: AbortSignal | undefined;
    const { relay } = calls({
      read: vi.fn((_params, signal?: AbortSignal) => {
        readSignal = signal;
        return new Promise<never>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
      }),
    });
    const controller = new AbortController();
    const response = await routedFetch(LAB_ROUTE, relay)(`${BASE}/chat/completions`, { method: 'POST', body: '{}', signal: controller.signal });
    const reading = response.body!.getReader().read();
    await vi.waitFor(() => expect(relay.read).toHaveBeenCalled());
    controller.abort();
    await expect(reading).rejects.toThrow();
    expect(readSignal?.aborted).toBe(true);
    expect(relay.close).toHaveBeenCalledWith({ handle: 'e'.repeat(32) });
    expect(relay.close).toHaveBeenCalledTimes(1);
  });

  it('closes a handle whose open answers after the caller\'s abort, once it answers, and sends no body', async () => {
    let answer: (() => void) | undefined;
    const { relay } = calls({ open: vi.fn(() => new Promise<{ handle: string }>((resolve) => { answer = () => resolve({ handle: 'e'.repeat(32) }); })) });
    const controller = new AbortController();
    const fetching = routedFetch(LAB_ROUTE, relay)(`${BASE}/chat/completions`, { method: 'POST', body: '{}', signal: controller.signal });
    await vi.waitFor(() => expect(answer).toBeDefined());
    controller.abort();
    answer!();
    await expect(fetching).rejects.toThrow();
    expect(relay.close).toHaveBeenCalledWith({ handle: 'e'.repeat(32) });
    expect(relay.write).not.toHaveBeenCalled();
  });

  it('surfaces a refusal with its code, tells the caller of a bad token, and gives a probe\'s upstream cause a transport code', async () => {
    const refused = vi.fn();
    const { relay } = calls({ open: vi.fn(async () => { throw new Error('ENDPOINT_REFUSED:bad-token'); }) });
    await expect(routedFetch(LAB_ROUTE, relay, refused)(`${BASE}/chat/completions`, { method: 'POST', body: '{}' })).rejects.toThrow('ENDPOINT_REFUSED:bad-token');
    expect(refused).toHaveBeenCalledWith('bad-token');
    const { relay: failing } = calls({ head: vi.fn(async () => { throw new Error('ENDPOINT_REFUSED:upstream-failed refused'); }) });
    const error = await routedFetch(LAB_ROUTE, failing)(`${BASE}/chat/completions`, { method: 'POST', body: '{}' }).catch((err: unknown) => err);
    expect(error).toMatchObject({ message: 'ENDPOINT_REFUSED:upstream-failed refused', code: 'ECONNREFUSED' });
    expect(failing.close).toHaveBeenCalledTimes(1);
  });

  it('gives each upstream cause a transport code this machine reads back as the same cause', async () => {
    for (const cause of ['refused', 'notFound', 'tls', 'handshake', 'reset'] as const) {
      const { relay } = calls({ head: vi.fn(async () => { throw new Error(`ENDPOINT_REFUSED:upstream-failed ${cause}`); }) });
      const error = await routedFetch(LAB_ROUTE, relay)(`${BASE}/chat/completions`, { method: 'POST', body: '{}' }).catch((err: unknown) => err);
      const outcome = await executeEndpointRequest({ url: `${BASE}/models`, method: 'GET', headers: {} }, {}, async () => { throw error; });
      expect(outcome, cause).toMatchObject({ kind: 'unreachable', cause });
    }
  });
});
