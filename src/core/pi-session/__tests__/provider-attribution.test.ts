import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { PiRuntime } from '../pi-runtime';
import { initPiLoader, type PiCodingAgentModule } from '../pi-loader';
import { generateImage } from '../tools/image-tools';
import { isOfferedImageModel } from '../tools/image-tool-specs';
import { installFakePlatform } from '../../../__mocks__/fake-platform';

// pi-ai's provider attribution headers (utils/identity.js `getAttributionHeaders`), lower-cased as the server reads them.
const ATTRIBUTION_HEADERS = ['http-referer', 'x-openrouter-title', 'x-openrouter-categories', 'x-billing-invoke-origin', 'x-opencode-client'];
const PROVIDERS = ['openrouter', 'nvidia', 'opencode'] as const;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

interface Seen {
  provider: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

// What each provider billed, as its image response reports it.
const OPENROUTER_BILLED = 0.0387;
const RADIUS_BILLED = 0.1;

/** The JSON answer of an image request, by API: pi-image (`/image`), OpenRouter's `/images`, or chat completions with `modalities`. */
function imageAnswer(url: string, body: string): unknown {
  if (url.endsWith('/image')) {
    return {
      output: [{ type: 'image', data: PNG, mimeType: 'image/png' }],
      usage: { input: 12, output: 1000, cacheRead: 0, cacheWrite: 0, imageOutput: 1000, totalTokens: 1012, cost: { input: 0, output: RADIUS_BILLED, cacheRead: 0, cacheWrite: 0, total: RADIUS_BILLED, totalFromProvider: true } },
      responseId: 'radius-1',
    };
  }
  const usage = { prompt_tokens: 12, completion_tokens: 1290, completion_tokens_details: { image_tokens: 1290 }, cost: OPENROUTER_BILLED };
  if (url.endsWith('/images')) return { data: [{ b64_json: PNG, media_type: 'image/png' }], usage };
  if (url.endsWith('/chat/completions') && 'modalities' in (JSON.parse(body) as object)) {
    return { id: 'gen-1', choices: [{ finish_reason: 'stop', message: { content: '', images: [{ image_url: { url: `data:image/png;base64,${PNG}` } }] } }], usage };
  }
  return undefined;
}

const chatCompletion = (): string =>
  [
    { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';

/** pi sets its own attribution on every agent request (sdk.js:205); Damocles sends none on any request (D2). */
describe('provider attribution', () => {
  const seen: Seen[] = [];
  const made: string[] = [];
  let server: http.Server;
  let origin: string;
  let pi: PiCodingAgentModule;

  beforeAll(async () => {
    const loaded = await initPiLoader();
    if (!loaded) throw new Error('pi failed to load');
    pi = loaded;
    server = http.createServer((req, res) => {
      const [, provider = '', ...rest] = (req.url ?? '').split('/');
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        seen.push({ provider, url: `/${rest.join('/')}`, headers: req.headers, body });
        const image = imageAnswer(req.url ?? '', body);
        if (image !== undefined) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(image));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(chatCompletion());
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await PiRuntime.disposeInstance();
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    seen.splice(0);
  });

  const tempDir = (prefix: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };

  /** A runtime whose three attributed providers, and Radius when asked, all send to the local server, each under its own path. */
  const runtimeOnLocalServer = async ({ radius = false } = {}): Promise<{ runtime: PiRuntime; workspace: string }> => {
    installFakePlatform();
    const agentDir = tempDir('damocles-attribution-agent-');
    const workspace = tempDir('damocles-attribution-ws-');
    const providers = Object.fromEntries([...PROVIDERS, ...(radius ? ['radius'] : [])].map((provider) => [provider, { baseUrl: `${origin}/${provider}/v1` }]));
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers }));
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('NVIDIA_API_KEY', 'test-nvidia');
    vi.stubEnv('OPENCODE_API_KEY', 'test-opencode');
    if (radius) vi.stubEnv('RADIUS_API_KEY', 'test-radius');
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    return { runtime, workspace };
  };

  const chatModel = (runtime: PiRuntime, provider: string): Model<Api> => {
    const model = runtime.modelRuntime!.getModels(provider).find((candidate) => candidate.api === 'openai-completions');
    if (!model) throw new Error(`no openai-completions model for ${provider}`);
    return model;
  };

  const expectNoAttribution = (provider: string): void => {
    const requests = seen.filter((request) => request.provider === provider);
    expect(requests.length, provider).toBeGreaterThan(0);
    for (const request of requests) {
      expect(Object.keys(request.headers).filter((name) => ATTRIBUTION_HEADERS.includes(name)), `${provider} ${request.url}`).toEqual([]);
    }
  };

  it.each(PROVIDERS)('sends no attribution header to %s in an agent turn', async (provider) => {
    const { runtime, workspace } = await runtimeOnLocalServer();
    const folder = await runtime.folder(workspace);
    const { session } = await pi.createAgentSessionFromServices({
      services: folder.services,
      sessionManager: pi.SessionManager.inMemory(workspace),
      model: chatModel(runtime, provider),
    });
    try {
      await session.prompt('hello');
    } finally {
      session.dispose();
    }
    expect(seen.map((request) => request.url)).toContain('/v1/chat/completions');
    expectNoAttribution(provider);
  }, 30_000);

  it.each(PROVIDERS)('sends no attribution header to %s in runStructuredCompletion', async (provider) => {
    const { runtime } = await runtimeOnLocalServer();
    const model = chatModel(runtime, provider);
    (runtime as unknown as { subCallModelFor: () => unknown }).subCallModelFor = () => ({ model });
    await runtime.runStructuredCompletion({ systemPrompt: 's', userMessage: 'u', outputToolName: 'submit_result', outputToolDescription: 'd', schema: { type: 'object' }, purpose: 'memory-extract' });
    expectNoAttribution(provider);
  }, 30_000);

  // pi 1.8.0 renamed 1.5.2's chat-completions image API to `openrouter-chat-images` and added `openrouter-images` on `/images`.
  it('offers every OpenRouter image model over one of the two image APIs, the 1.5.2 models among them', async () => {
    const { runtime } = await runtimeOnLocalServer();
    const offered = runtime.modelRuntime!.getModelsOfType('image', 'openrouter').filter((model) => isOfferedImageModel(model));
    expect([...new Set(offered.map((model) => model.api))].sort()).toEqual(['openrouter-chat-images', 'openrouter-images']);
    const ids = offered.map((model) => model.id);
    for (const id of ['google/gemini-2.5-flash-image', 'openai/gpt-5-image']) expect(ids).toContain(id);
  }, 30_000);

  // A live OpenRouter or Radius call is never made here: the local server answers in each API's documented shape.
  it.each([
    ['openrouter-images', '/v1/images', { aspect_ratio: '16:9', resolution: '2K' }],
    ['openrouter-chat-images', '/v1/chat/completions', { image_config: { aspect_ratio: '16:9', image_size: '2K' } }],
  ] as const)('sends a 16:9, 2K request over %s with no attribution header, and records what OpenRouter billed', async (api, url, sent) => {
    const { runtime } = await runtimeOnLocalServer();
    const imageModel = runtime.modelRuntime!.getModelsOfType('image', 'openrouter').find((model) => model.api === api && isOfferedImageModel(model));
    if (!imageModel) throw new Error(`no ${api} model`);
    const generation = await generateImage(runtime.modelRuntime, `openrouter/${imageModel.id}`, { prompt: 'a dot', aspectRatio: '16:9', size: '2K', sessionId: 'chat-1' }, undefined);
    expect(generation).toMatchObject({ ok: true, usage: { cost: { total: OPENROUTER_BILLED } } });
    expect(seen.map((request) => request.url)).toEqual([url]);
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ model: imageModel.id, ...sent });
    expectNoAttribution('openrouter');
  }, 30_000);

  it('generates with a Radius image model on a Radius key, sending the chat\'s session id, and records what Radius billed', async () => {
    const { runtime } = await runtimeOnLocalServer({ radius: true });
    const imageModel = runtime.modelRuntime!.getModelsOfType('image', 'radius').find((model) => model.id === 'flux-3-image');
    if (!imageModel || !isOfferedImageModel(imageModel)) throw new Error('flux-3-image is not an offered Radius model');
    const generation = await generateImage(runtime.modelRuntime, 'radius/flux-3-image', { prompt: 'a dot', aspectRatio: '21:9', size: '4K', sessionId: 'chat-1' }, undefined);
    expect(generation).toMatchObject({ ok: true, model: 'flux-3-image', usage: { cost: { total: RADIUS_BILLED, totalFromProvider: true } } });
    expect(seen.map((request) => request.url)).toEqual(['/v1/image']);
    expect(seen[0]!.headers['authorization']).toBe('Bearer test-radius');
    expect(JSON.parse(seen[0]!.body)).toEqual({
      model: 'flux-3-image',
      context: { input: [{ type: 'text', text: 'a dot' }] },
      options: { aspectRatio: '21:9', size: '4K', sessionId: 'chat-1' },
    });
  }, 30_000);
});
