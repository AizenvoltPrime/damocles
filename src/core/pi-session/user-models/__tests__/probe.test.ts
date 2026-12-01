import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { englishText } from '../../../../shared/localized-text';
import type { EndpointPreset, UserModelFetchOutcome, UserModelProbeResult, UserModelTestOutcome } from '../../../../shared/user-models';
import { probeEndpoint, type ResolvedProbeTarget } from '../probe';

interface Hit {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Served {
  origin: string;
  hostPort: string;
  hits: Hit[];
}

type Route = (hit: Hit) => { status?: number; headers?: Record<string, string>; body?: unknown } | 'hang';

const servers: http.Server[] = [];

async function serve(route: Route): Promise<Served> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => parts.push(chunk));
    req.on('end', () => {
      const hit = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(parts).toString('utf8') };
      hits.push(hit);
      const answer = route(hit);
      if (answer === 'hang') return;
      const body = answer.body === undefined ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
      res.end(body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, hostPort: `127.0.0.1:${port}`, hits };
}

async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const target = (baseUrl: string, over: Partial<ResolvedProbeTarget> = {}): ResolvedProbeTarget => ({ preset: 'other', baseUrl, api: 'openai-completions', headers: {}, ...over });

function testOutcome(result: UserModelProbeResult): UserModelTestOutcome {
  if (result.action !== 'test') throw new Error(`expected a test result, got ${result.action}`);
  return result.outcome;
}

function fetchOutcome(result: UserModelProbeResult): UserModelFetchOutcome {
  if (result.action !== 'fetch') throw new Error(`expected a fetch result, got ${result.action}`);
  return result.outcome;
}

const openaiModels = (ids: string[], extra: Record<string, Record<string, unknown>> = {}) => ({ object: 'list', data: ids.map((id) => ({ id, object: 'model', ...extra[id] })) });

describe('Test connection', () => {
  it('connects and counts the models the server lists', async () => {
    const server = await serve((hit) => (hit.url === '/v1/models' ? { body: openaiModels(['a', 'b', 'c']) } : { status: 404 }));
    const outcome = testOutcome(await probeEndpoint('test', target(`${server.origin}/v1`)));
    expect(outcome).toMatchObject({ kind: 'connected', modelCount: 3 });
    expect(englishText(outcome.message)).toBe('Connected. The server lists 3 models.');
    expect(server.hits.map((hit) => `${hit.method} ${hit.url}`)).toEqual(['GET /v1/models']);
  });

  it('sends the API key as a bearer token and the configured headers', async () => {
    const server = await serve(() => ({ body: openaiModels(['a']) }));
    await probeEndpoint('test', target(`${server.origin}/v1`, { apiKey: 'sk-probe', headers: { 'X-Org': 'team', 'X-Secret': '$HOME' } }));
    const [hit] = server.hits;
    expect(hit!.headers['authorization']).toBe('Bearer sk-probe');
    expect(hit!.headers['x-org']).toBe('team');
    expect(hit!.headers['x-secret']).toBe('$HOME');
  });

  it('sends no authorization to a keyless server', async () => {
    const server = await serve(() => ({ body: openaiModels(['a']) }));
    await probeEndpoint('test', target(`${server.origin}/v1`));
    expect(server.hits[0]!.headers['authorization']).toBeUndefined();
  });

  it('reports a refused connection with host and port', async () => {
    const port = await closedPort();
    const outcome = testOutcome(await probeEndpoint('test', target(`http://127.0.0.1:${port}/v1`)));
    expect(outcome).toMatchObject({ kind: 'refused', hostPort: `127.0.0.1:${port}` });
    expect(englishText(outcome.message)).toBe(`Can't reach 127.0.0.1:${port}: connection refused.`);
  });

  it('reports a server that does not answer in time', async () => {
    const server = await serve(() => 'hang');
    const outcome = testOutcome(await probeEndpoint('test', target(`${server.origin}/v1`), { headersTimeoutMs: 100 }));
    expect(outcome).toMatchObject({ kind: 'timedOut', hostPort: server.hostPort });
    expect(englishText(outcome.message)).toBe(`No answer from ${server.hostPort} within 10 seconds.`);
  });

  it('reports a redirect with its origin and does not follow it', async () => {
    const elsewhere = await serve(() => ({ body: openaiModels(['a']) }));
    const server = await serve(() => ({ status: 302, headers: { location: `${elsewhere.origin}/v1/models` } }));
    const outcome = testOutcome(await probeEndpoint('test', target(`${server.origin}/v1`)));
    expect(outcome).toMatchObject({ kind: 'redirects', origin: elsewhere.origin });
    expect(englishText(outcome.message)).toBe(`The server redirects to ${elsewhere.origin}. Damocles doesn't follow redirects. Use that address if you trust it.`);
    expect(elsewhere.hits).toEqual([]);
  });

  it('names the path of a redirect that stays on the same address, which no other address fixes', async () => {
    const server = await serve(() => ({ status: 301, headers: { location: '/v1/models/' } }));
    const outcome = testOutcome(await probeEndpoint('test', target(`${server.origin}/v1`)));
    expect(outcome.kind).toBe('wrongApi');
    expect(englishText(outcome.message)).toBe('The server redirects to /v1/models/ on the same address. Damocles doesn\'t follow redirects. Check the path of the base URL.');
  });

  it('says when an answer began but did not finish in time', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":[');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const hostPort = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const outcome = testOutcome(await probeEndpoint('test', target(`http://${hostPort}/v1`), { totalTimeoutMs: 150 }));
    expect(outcome).toMatchObject({ kind: 'timedOut', hostPort });
    expect(englishText(outcome.message)).toBe(`${hostPort} did not finish its answer within 15 seconds.`);
  });

  it('tells https to a plain http server from an untrusted certificate', async () => {
    const server = await serve(() => ({ body: openaiModels(['a']) }));
    const outcome = testOutcome(await probeEndpoint('test', target(`https://${server.hostPort}/v1`)));
    expect(englishText(outcome.message)).toBe(`Can't reach ${server.hostPort}: the TLS handshake failed (does the server use http?).`);
  });

  it.each([401, 403])('reports a rejected key (%s)', async (status) => {
    const server = await serve(() => ({ status, body: { error: { message: 'Invalid API key' } } }));
    const outcome = testOutcome(await probeEndpoint('test', target(`${server.origin}/v1`, { apiKey: 'wrong' })));
    expect(outcome).toMatchObject({ kind: 'keyRejected', status });
    expect(englishText(outcome.message)).toBe(`The server rejected the key (${status}).`);
  });

  it.each([
    ['a 404', () => ({ status: 404, body: { error: 'not found' } })],
    ['JSON that is not a model list', () => ({ body: { hello: 'world' } })],
    ['an HTML page', () => ({ headers: { 'content-type': 'text/html' }, body: '<html><body>Welcome</body></html>' })],
  ] as const)('reports the wrong API on %s', async (_name, route) => {
    const server = await serve(route);
    const outcome = testOutcome(await probeEndpoint('test', target(`${server.origin}/v1`)));
    expect(outcome.kind).toBe('wrongApi');
    expect(englishText(outcome.message)).toMatch(/^The server answered, but not with the .+ API\.$/);
  });

  it('keeps no more than the 2 MiB cap of a model list', async () => {
    const server = await serve(() => ({ body: openaiModels(['x'.repeat(2048)]) }));
    const outcome = testOutcome(await probeEndpoint('test', target(`${server.origin}/v1`), { maxBodyBytes: 1024 }));
    expect(outcome.kind).not.toBe('connected');
  });
});

describe('Fetch models', () => {
  it('lists the ids of an OpenAI-compatible server and says it does not report capabilities', async () => {
    const server = await serve(() => ({ body: openaiModels(['qwen3-32b', 'gemma-3-27b-it', 'llama-3.3-70b']) }));
    const outcome = fetchOutcome(await probeEndpoint('fetch', target(`${server.origin}/v1`)));
    expect(outcome).toMatchObject({ kind: 'models', capabilitiesReported: false });
    expect(outcome.kind === 'models' && outcome.models).toEqual([{ id: 'qwen3-32b' }, { id: 'gemma-3-27b-it' }, { id: 'llama-3.3-70b' }]);
    expect(englishText(outcome.message)).toBe("The server lists 3 models. Tick the ones to add. It doesn't report what each model can do.");
  });

  it('says so when the server lists no models', async () => {
    const server = await serve(() => ({ body: openaiModels([]) }));
    const outcome = fetchOutcome(await probeEndpoint('fetch', target(`${server.origin}/v1`)));
    expect(outcome).toMatchObject({ kind: 'models', models: [] });
    expect(englishText(outcome.message)).toBe('The server lists no models. Type a model id below.');
  });

  it('fails with a reason when the server cannot be reached', async () => {
    const port = await closedPort();
    const outcome = fetchOutcome(await probeEndpoint('fetch', target(`http://127.0.0.1:${port}/v1`)));
    expect(outcome.kind).toBe('failed');
    expect(englishText(outcome.message)).toMatch(/^Couldn't fetch models: .+\.$/);
  });

  it('fails rather than following a redirect', async () => {
    const elsewhere = await serve(() => ({ body: openaiModels(['a']) }));
    const server = await serve(() => ({ status: 307, headers: { location: `${elsewhere.origin}/v1/models` } }));
    const outcome = fetchOutcome(await probeEndpoint('fetch', target(`${server.origin}/v1`)));
    expect(outcome.kind).toBe('failed');
    expect(elsewhere.hits).toEqual([]);
  });

  it('keeps only bounded, typed fields of each listed model', async () => {
    const server = await serve(() => ({ body: { data: [{ id: 'ok', owned_by: 'me', secret: 'x' }, { id: 42 }, { name: 'no id' }, 'junk', { id: '' }] } }));
    const outcome = fetchOutcome(await probeEndpoint('fetch', target(`${server.origin}/v1`)));
    expect(outcome.kind === 'models' && outcome.models).toEqual([{ id: 'ok' }]);
  });

  it("reads vLLM's max_model_len as the context window where it is present", async () => {
    const server = await serve(() => ({ body: openaiModels(['big', 'plain'], { big: { max_model_len: 32768 } }) }));
    const outcome = fetchOutcome(await probeEndpoint('fetch', target(`${server.origin}/v1`, { preset: 'vllm' })));
    expect(outcome.kind === 'models' && outcome.models).toEqual([{ id: 'big', contextWindow: 32768 }, { id: 'plain' }]);
  });

  it("reads Ollama's context length and capabilities from /api/show", async () => {
    const shows: Record<string, unknown> = {
      'qwen3:32b': { model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 }, capabilities: ['completion', 'tools', 'thinking'] },
      'gemma3:27b': { model_info: { 'general.architecture': 'gemma3', 'gemma3.context_length': 131072 }, capabilities: ['completion', 'vision'] },
    };
    const server = await serve((hit) => {
      if (hit.method === 'GET' && hit.url === '/v1/models') return { body: openaiModels(Object.keys(shows)) };
      if (hit.method === 'POST' && hit.url === '/api/show') return { body: shows[(JSON.parse(hit.body) as { model: string }).model] };
      return { status: 404 };
    });
    const outcome = fetchOutcome(await probeEndpoint('fetch', target(`${server.origin}/v1`, { preset: 'ollama' })));
    expect(outcome).toMatchObject({ kind: 'models', capabilitiesReported: true });
    expect(outcome.kind === 'models' && outcome.models).toEqual([
      { id: 'qwen3:32b', contextWindow: 40960, capabilities: { tools: true, vision: false, thinking: true } },
      { id: 'gemma3:27b', contextWindow: 131072, capabilities: { tools: false, vision: true, thinking: false } },
    ]);
    expect(englishText(outcome.message)).toBe('The server lists 2 models. Tick the ones to add.');
  });

  it("reads LM Studio's loaded context length, else its maximum, and reports no capabilities", async () => {
    const server = await serve((hit) => {
      if (hit.url === '/v1/models') return { body: openaiModels(['qwen3-32b', 'gemma-3-12b']) };
      if (hit.url === '/api/v0/models') {
        return { body: { object: 'list', data: [
          { id: 'qwen3-32b', type: 'llm', state: 'loaded', loaded_context_length: 8192, max_context_length: 32768 },
          { id: 'gemma-3-12b', type: 'vlm', state: 'not-loaded', max_context_length: 131072 },
        ] } };
      }
      return { status: 404 };
    });
    const outcome = fetchOutcome(await probeEndpoint('fetch', target(`${server.origin}/v1`, { preset: 'lmstudio' })));
    expect(outcome).toMatchObject({ kind: 'models', capabilitiesReported: false });
    expect(outcome.kind === 'models' && outcome.models).toEqual([
      { id: 'qwen3-32b', contextWindow: 8192 },
      { id: 'gemma-3-12b', contextWindow: 131072 },
    ]);
  });

  it.each<EndpointPreset>(['other', 'vllm', 'sglang', 'litellm', 'llamacpp', 'lmstudio', 'ollama'])('asks a %s server only its fixed paths', async (preset) => {
    const server = await serve((hit) => (hit.url.endsWith('/models') ? { body: openaiModels(['m']) } : hit.url === '/api/show' ? { body: { capabilities: [] } } : { status: 404 }));
    await probeEndpoint('fetch', target(`${server.origin}/v1`, { preset }));
    for (const hit of server.hits) expect(['GET /v1/models', 'POST /api/show', 'GET /api/v0/models']).toContain(`${hit.method} ${hit.url}`);
  });
});
