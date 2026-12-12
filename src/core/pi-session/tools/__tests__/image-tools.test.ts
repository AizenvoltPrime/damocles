import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { link, open } from 'fs/promises';
import type { AssistantImages, ImageApi, ImageModel, Usage } from '@earendil-works/pi-ai';
import type { PiCodingAgentModule } from '../../pi-loader';

const { logSpy } = vi.hoisted(() => ({ logSpy: vi.fn() }));
vi.mock('../../../logger', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../../logger')>()), log: logSpy }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, link: vi.fn(actual.link), open: vi.fn(actual.open) };
});

import { createGenerateImageTool, imageAvailability, IMAGE_TIMEOUT_MS, type ImageRuntime, type ImageToolDetails } from '../image-tools';
import { isOfferedImageModel } from '../image-tool-specs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString('base64');

type Cost = { input: number; output: number; cacheRead?: number; cacheWrite?: number; imageOutput?: number; perImage?: unknown };

function imageModel(id: string, cost: Cost, provider = 'openrouter', api = 'openrouter-images'): ImageModel<ImageApi> {
  return {
    id, name: id, provider, api, type: 'image', output: ['image'],
    cost: { cacheRead: 0, cacheWrite: 0, ...cost },
  } as unknown as ImageModel<ImageApi>;
}

/** pi prices this model from its catalog, image tokens at `imageOutput` and the rest of the output at `output`; the call records what OpenRouter billed. */
const MODEL = imageModel('google/gemini-image', { input: 0.3, output: 2.5, imageOutput: 30 });
/** A negative price: a models.json entry, or OpenRouter's -1 router price before pi maps it to 0 (`openRouterCost`). */
const AUTO = imageModel('openrouter/auto', { input: -1_000_000, output: -1_000_000 });
/** No token price at all, so a spend pi estimated would read as $0. */
const UNPRICED = imageModel('black-forest-labs/flux', { input: 0, output: 0 });
/** Prompt tokens priced, the image itself not: the recorded spend would leave the image out. */
const PROMPT_ONLY = imageModel('microsoft/mai-image-2.5', { input: 5, output: 0 });
/** Billed per image by OpenRouter, priced in pi's catalog at its image token rate alone. */
const IMAGE_TOKENS_ONLY = imageModel('black-forest-labs/flux-3-image', { input: 0, output: 0, imageOutput: 9.82 });
/** A negative or non-finite image price, which pi would turn into a negative or NaN cost. */
const NEGATIVE_IMAGE = imageModel('x/negative-image', { input: 0.3, output: 2.5, imageOutput: -1 });
const NAN_IMAGE = imageModel('x/nan-image', { input: 0.3, output: 2.5, imageOutput: Number.NaN });
const CATALOG = [MODEL, AUTO, UNPRICED, PROMPT_ONLY, IMAGE_TOKENS_ONLY, NEGATIVE_IMAGE, NAN_IMAGE];
/** Radius's FLUX, as its `/v1/config` lists it: no output token price, an image token price and a `perImage` table pi-ai 1.10.0 does not read. */
const RADIUS_FLUX = imageModel('flux-3-image', { input: 0, output: 0, imageOutput: 9.82, perImage: { default: 0.048, bySize: { '1k': 0.048, '2k': 0.1, '4k': 0.607 } } }, 'radius', 'pi-image');
const RADIUS_CATALOG = [RADIUS_FLUX];

/** pi's `usage` for one image: tokens priced from MODEL's catalog entry (parseUsage in openrouter-images.js). */
const USAGE: Usage = {
  input: 12, output: 1290, cacheRead: 0, cacheWrite: 0, totalTokens: 1302,
  cost: { input: 0.0000036, output: 0.003225, cacheRead: 0, cacheWrite: 0, total: 0.0032286, totalFromProvider: false },
};
/** What OpenRouter billed for the same image, as `usage.cost` on the response body. */
const BILLED = 0.0387;

function images(overrides: Partial<AssistantImages> = {}): AssistantImages {
  return {
    api: 'openrouter-images', provider: 'openrouter', model: MODEL.id, stopReason: 'stop', timestamp: 0,
    output: [{ type: 'image', mimeType: 'image/png', data: PNG }], usage: USAGE, ...overrides,
  };
}

type GenerateOptions = Parameters<ImageRuntime['generateImages']>[2];

/** A pi model runtime that never reaches a provider: the catalogs above, the providers holding a credential, and a reply. */
function fakeRuntime(reply: (options: GenerateOptions) => Promise<AssistantImages>, { auth = true, credentials = auth ? ['openrouter'] : [] }: { auth?: boolean; credentials?: readonly string[] } = {}): ImageRuntime & { generateImages: ReturnType<typeof vi.fn> } {
  const catalog = (provider?: string) => (provider === 'openrouter' ? CATALOG : provider === 'radius' ? RADIUS_CATALOG : []);
  return {
    getModelOfType: (_type, provider, id) => catalog(provider).find((model) => model.id === id),
    getModelsOfType: (_type, provider) => catalog(provider),
    hasConfiguredAuth: (provider) => credentials.includes(provider),
    generateImages: vi.fn((_model: unknown, _context: unknown, options: GenerateOptions) => reply(options)),
  };
}

/**
 * pi's OpenRouter image APIs (`json-request.js` `postJsonRequest`) on an unrouted runtime: `routeRequests` hands pi the
 * global fetch wrapped by `wrapFetch`, which the request goes through with the caller's signal, to `/chat/completions`
 * (`openrouter-chat-images`) or `/images` (`openrouter-images`); pi parses the body and returns `usage` priced from the
 * catalog. An abort rejects the request, which pi reports as `stopReason: 'aborted'` with no usage.
 */
function throughPi(body: unknown, reply: AssistantImages = images(), url = 'https://openrouter.ai/api/v1/chat/completions'): (options: GenerateOptions) => Promise<AssistantImages> {
  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  return async (options) => {
    try {
      const response = await options!.wrapFetch!(globalThis.fetch)(url, { method: 'POST', ...(options?.signal ? { signal: options.signal } : {}) });
      await response.json();
      return reply;
    } catch {
      const failed = images({ stopReason: options?.signal?.aborted ? 'aborted' : 'error', output: [] });
      delete failed.usage;
      return failed;
    }
  };
}

const openRouterBody = (usage: Record<string, unknown>) => ({ id: 'gen-1', choices: [{ message: { content: '', images: [] } }], usage });
/** OpenRouter's `POST /images` answer, which carries `usage` beside `data` rather than `choices`. */
const openRouterImagesBody = (usage: Record<string, unknown>) => ({ data: [{ b64_json: PNG, media_type: 'image/png' }], usage });

const pi = { defineTool: (tool: unknown) => tool } as unknown as PiCodingAgentModule;

type Result = { content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>; details?: ImageToolDetails; usage?: Usage; isError?: boolean };

let cwd: string;

beforeEach(async () => {
  cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gen-image-'));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.mocked(link).mockReset();
  vi.mocked(open).mockReset();
  await fs.promises.rm(cwd, { recursive: true, force: true });
});

async function run(runtime: ImageRuntime, file_path: string, signal?: AbortSignal, prompt = 'a red fox', modelId = `openrouter/${MODEL.id}`, extra: Record<string, unknown> = {}, sessionId?: string): Promise<Result> {
  const tool = createGenerateImageTool({ pi, cwd, getRuntime: () => runtime, getModelId: () => modelId });
  const ctx = sessionId === undefined ? undefined : { sessionManager: { getSessionId: () => sessionId } };
  return (await tool.execute('tc-1', { prompt, file_path, ...extra }, signal, undefined, ctx as never)) as unknown as Result;
}

const text = (result: Result): string => result.content.find((block) => block.type === 'text')?.text ?? '';

describe('GenerateImage — tool body', () => {
  it('asks for the model of its own tool call, so an approved model reaches the request', async () => {
    const runtime = fakeRuntime(async () => images());
    const getModelId = vi.fn((toolCallId: string) => (toolCallId === 'tc-1' ? MODEL.id : 'another/model'));
    const tool = createGenerateImageTool({ pi, cwd, getRuntime: () => runtime, getModelId });
    const result = (await tool.execute('tc-1', { prompt: 'a red fox', file_path: 'fox.png' }, undefined, undefined, undefined as never)) as unknown as Result;
    expect(result.isError).toBeUndefined();
    expect(getModelId).toHaveBeenCalledWith('tc-1');
    expect(runtime.generateImages).toHaveBeenCalledWith(MODEL, expect.anything(), expect.anything());
  });

  it('writes a new file, returns the image block, details and the usage pi persists on the toolResult', async () => {
    const runtime = fakeRuntime(async () => images());
    const result = await run(runtime, 'art/fox.png');

    const target = path.join(cwd, 'art', 'fox.png');
    expect(fs.readFileSync(target).equals(Buffer.from(PNG, 'base64'))).toBe(true);
    expect(result.isError).toBeUndefined();
    expect(result.usage).toEqual(USAGE);
    expect(result.details).toEqual({ provider: 'openrouter', model: MODEL.id, filePath: target, mimeType: 'image/png', bytes: 12 });
    expect(result.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: PNG });
    expect(runtime.generateImages).toHaveBeenCalledWith(
      MODEL, { input: [{ type: 'text', text: 'a red fox' }] }, { wrapFetch: expect.any(Function), timeoutMs: IMAGE_TIMEOUT_MS, maxRetries: 0 });
  });

  it('records the cost OpenRouter billed on the same response, with no second request', async () => {
    const runtime = fakeRuntime(throughPi(openRouterBody({ prompt_tokens: 12, completion_tokens: 1290, cost: BILLED })));
    const result = await run(runtime, 'fox.png');

    expect(result.isError).toBeUndefined();
    expect(result.usage?.cost.total).toBe(BILLED);
    expect(result.usage?.cost.input).toBe(USAGE.cost.input);
    expect(result.usage?.cost.output).toBeCloseTo(BILLED - USAGE.cost.input, 12);
    expect({ ...result.usage, cost: undefined }).toEqual({ ...USAGE, cost: undefined });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('forwards aspect_ratio, size and the chat\'s session id to pi', async () => {
    const runtime = fakeRuntime(async () => images());
    const result = await run(runtime, 'fox.png', undefined, 'a red fox', `openrouter/${MODEL.id}`, { aspect_ratio: '16:9', size: '2K' }, 'chat-1');

    expect(result.isError).toBeUndefined();
    expect(runtime.generateImages).toHaveBeenCalledWith(
      MODEL, { input: [{ type: 'text', text: 'a red fox' }] },
      { wrapFetch: expect.any(Function), timeoutMs: IMAGE_TIMEOUT_MS, maxRetries: 0, aspectRatio: '16:9', size: '2K', sessionId: 'chat-1' });
  });

  it.each([
    ['openrouter-chat-images', 'https://openrouter.ai/api/v1/chat/completions', openRouterBody],
    ['openrouter-images', 'https://openrouter.ai/api/v1/images', openRouterImagesBody],
  ])('reads the billed cost from the response body of %s', async (_api, url, body) => {
    const runtime = fakeRuntime(throughPi(body({ prompt_tokens: 12, completion_tokens: 1290, cost: BILLED }), images(), url));
    const result = await run(runtime, 'fox.png');

    expect(result.usage?.cost.total).toBe(BILLED);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a total pi already took from the provider, which for a BYOK call adds the upstream cost usage.cost leaves out', async () => {
    logSpy.mockClear();
    const byok: Usage = { ...USAGE, cost: { ...USAGE.cost, total: 0.05, totalFromProvider: true } };
    const runtime = fakeRuntime(throughPi(openRouterBody({ cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.049 } }), images({ usage: byok })));
    const result = await run(runtime, 'fox.png');

    expect(result.usage).toEqual(byok);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('keeps pi\'s estimate of a BYOK response without usable cost_details, whose usage.cost is only OpenRouter\'s fee, and logs it', async () => {
    logSpy.mockClear();
    const runtime = fakeRuntime(throughPi(openRouterBody({ prompt_tokens: 12, completion_tokens: 1290, cost: 0.001, is_byok: true })));
    const result = await run(runtime, 'fox.png');

    expect(result.usage).toEqual(USAGE);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an OpenRouter', `openrouter/${MODEL.id}`, ['openrouter']],
    ['a Radius', 'radius/flux-3-image', ['radius']],
  ])('asks pi for no automatic retry with %s model, since each attempt can bill an image', async (_label, modelId, credentials) => {
    const runtime = fakeRuntime(async () => images(), { credentials });
    await run(runtime, 'fox.png', undefined, 'a red fox', modelId);

    expect(runtime.generateImages.mock.calls[0]?.[2]).toMatchObject({ maxRetries: 0 });
  });

  it('generates with a Radius model on Radius\'s credential, with the chat\'s session id, recording the cost Radius reported under Radius', async () => {
    logSpy.mockClear();
    const reported: Usage = { ...USAGE, cost: { input: 0, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.1, totalFromProvider: true } };
    const runtime = fakeRuntime(async () => images({ api: 'pi-image', provider: 'radius', model: RADIUS_FLUX.id, usage: reported }), { credentials: ['radius'] });
    const result = await run(runtime, 'fox.png', undefined, 'a red fox', 'radius/flux-3-image', { size: '4K' }, 'chat-1');

    expect(result.isError).toBeUndefined();
    expect(runtime.generateImages).toHaveBeenCalledWith(RADIUS_FLUX, { input: [{ type: 'text', text: 'a red fox' }] }, { timeoutMs: IMAGE_TIMEOUT_MS, maxRetries: 0, size: '4K', sessionId: 'chat-1' });
    expect(result.usage).toEqual(reported);
    expect(result.details).toMatchObject({ provider: 'radius', model: 'flux-3-image' });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('records a Radius cost reported without the provider flag as is, and logs nothing', async () => {
    logSpy.mockClear();
    const reported: Usage = { ...USAGE, cost: { input: 0, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.1 } };
    const runtime = fakeRuntime(async () => images({ api: 'pi-image', provider: 'radius', model: RADIUS_FLUX.id, usage: reported }), { credentials: ['radius'] });
    const result = await run(runtime, 'fox.png', undefined, 'a red fox', 'radius/flux-3-image');

    expect(result.usage).toEqual(reported);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('keeps pi\'s estimate of a Radius response that reports no cost, and logs the model', async () => {
    logSpy.mockClear();
    const runtime = fakeRuntime(async () => images({ api: 'pi-image', provider: 'radius', model: RADIUS_FLUX.id }), { credentials: ['radius'] });
    const result = await run(runtime, 'fox.png', undefined, 'a secret prompt', 'radius/flux-3-image');

    expect(result.usage).toEqual(USAGE);
    expect(JSON.stringify(logSpy.mock.calls)).toContain('flux-3-image');
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain('a secret prompt');
  });

  it.each([
    ['absent', {}],
    ['negative', { cost: -1 }],
    ['not a number', { cost: '0.5' }],
  ])('keeps pi\'s estimate when the billed cost is %s, and logs that without the body or the prompt', async (_label, extra) => {
    logSpy.mockClear();
    const runtime = fakeRuntime(throughPi(openRouterBody({ prompt_tokens: 12, completion_tokens: 1290, ...extra })));
    const result = await run(runtime, 'fox.png', undefined, 'a secret prompt');

    expect(result.usage).toEqual(USAGE);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(logSpy.mock.calls);
    expect(logged).toContain(MODEL.id);
    expect(logged).not.toContain('a secret prompt');
    expect(logged).not.toContain('gen-1');
  });

  it('accepts image/jpg as image/jpeg', async () => {
    const result = await run(fakeRuntime(async () => images({ output: [{ type: 'image', mimeType: 'image/jpg', data: JPEG }] })), 'fox.jpg');
    expect(result.isError).toBeUndefined();
    expect(result.details?.mimeType).toBe('image/jpeg');
    expect(fs.existsSync(path.join(cwd, 'fox.jpg'))).toBe(true);
  });

  it('names the provider and model in details on a failure too, so /stats attributes its spend', async () => {
    const result = await run(fakeRuntime(async () => images({ stopReason: 'error', errorMessage: 'rate limited', output: [] })), 'fox.png');
    expect(result.isError).toBe(true);
    expect(result.details).toEqual({ provider: 'openrouter', model: MODEL.id });
  });

  it('keeps usage and the existing file when another writer creates the path while the image generates', async () => {
    const target = path.join(cwd, 'fox.png');
    const runtime = fakeRuntime(async () => {
      fs.writeFileSync(target, 'someone else');
      return images();
    });
    const result = await run(runtime, 'fox.png');

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('was created while the image was generating');
    expect(result.usage).toEqual(USAGE);
    expect(fs.readFileSync(target, 'utf8')).toBe('someone else');
  });

  it('writes a multi-megabyte image and records its usage (the response check is linear, never a regex)', async () => {
    const big = Buffer.alloc(6 * 1024 * 1024, 7);
    Buffer.from(PNG, 'base64').copy(big);
    const data = big.toString('base64');
    const result = await run(fakeRuntime(async () => images({ output: [{ type: 'image', mimeType: 'image/png', data }] })), 'big.png');

    expect(result.isError).toBeUndefined();
    expect(result.usage).toEqual(USAGE);
    expect(fs.statSync(path.join(cwd, 'big.png')).size).toBe(big.length);
  });

  it('refuses an existing file before spending anything, and leaves it untouched', async () => {
    fs.writeFileSync(path.join(cwd, 'fox.png'), 'keep me');
    const runtime = fakeRuntime(async () => images());
    const result = await run(runtime, 'fox.png');

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('already exists');
    expect(runtime.generateImages).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(cwd, 'fox.png'), 'utf8')).toBe('keep me');
  });

  it('refuses an extension outside png/jpg/jpeg/webp before spending anything', async () => {
    const runtime = fakeRuntime(async () => images());
    const result = await run(runtime, 'fox.gif');
    expect(result.isError).toBe(true);
    expect(runtime.generateImages).not.toHaveBeenCalled();
  });

  it('checks the extension case-insensitively and treats jpg and jpeg as image/jpeg', async () => {
    const runtime = fakeRuntime(async () => images({ output: [{ type: 'image', mimeType: 'image/jpeg', data: JPEG }] }));
    for (const name of ['a.jpg', 'b.JPEG']) {
      const result = await run(runtime, name);
      expect(result.isError, name).toBeUndefined();
      expect(fs.existsSync(path.join(cwd, name)), name).toBe(true);
    }
  });

  it('refuses a MIME/extension mismatch: writes nothing, keeps usage, names the returned type, keeps the path', async () => {
    const runtime = fakeRuntime(async () => images({ output: [{ type: 'image', mimeType: 'image/jpeg', data: JPEG }] }));
    const result = await run(runtime, 'fox.png');

    expect(result.isError).toBe(true);
    expect(result.usage).toEqual(USAGE);
    expect(text(result)).toContain('image/jpeg');
    expect(text(result)).toContain('.jpg');
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it('keeps usage when the provider stops with an error, and writes nothing', async () => {
    const runtime = fakeRuntime(async () => images({ stopReason: 'error', errorMessage: 'rate limited', output: [] }));
    const result = await run(runtime, 'fox.png');

    expect(result.isError).toBe(true);
    expect(result.usage).toEqual(USAGE);
    expect(text(result)).toContain('rate limited');
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it.each([
    ['no image block', images({ output: [{ type: 'text', text: 'I cannot draw that' }] })],
    ['base64 that does not decode', images({ output: [{ type: 'image', mimeType: 'image/png', data: 'not*base64' }] })],
    ['bytes that are not the declared type', images({ output: [{ type: 'image', mimeType: 'image/png', data: JPEG }] })],
  ])('validates the response: %s fails with usage kept and nothing written', async (_label, reply) => {
    const result = await run(fakeRuntime(async () => reply), 'fox.png');
    expect(result.isError).toBe(true);
    expect(result.usage).toEqual(USAGE);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it('forwards the turn signal to pi, which cancels the request, and writes nothing', async () => {
    const controller = new AbortController();
    const runtime = fakeRuntime(async (options) => {
      controller.abort();
      return throughPi(openRouterBody({ cost: BILLED }))(options);
    });
    const result = await run(runtime, 'fox.png', controller.signal);

    expect(runtime.generateImages.mock.calls[0]?.[2]).toMatchObject({ signal: controller.signal });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('aborted');
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it('keeps the billed usage of a response that landed as the turn was aborted, and writes nothing', async () => {
    const controller = new AbortController();
    const body = throughPi(openRouterBody({ cost: BILLED }));
    const runtime = fakeRuntime(async (options) => {
      const reply = await body(options);
      controller.abort();
      return reply;
    });
    const result = await run(runtime, 'fox.png', controller.signal);

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('aborted');
    expect(result.usage?.cost.total).toBe(BILLED);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it.each([
    ['a negative token price', AUTO.id],
    ['a model with no token price', UNPRICED.id],
    ['a model that prices only the prompt', PROMPT_ONLY.id],
    ['a negative image price', NEGATIVE_IMAGE.id],
    ['a non-finite image price', NAN_IMAGE.id],
  ])('never calls the provider with %s', async (_label, modelId) => {
    const runtime = fakeRuntime(async () => images());
    const result = await run(runtime, 'fox.png', undefined, 'a red fox', `openrouter/${modelId}`);
    expect(result.isError).toBe(true);
    expect(runtime.generateImages).not.toHaveBeenCalled();
  });

  it('fails without calling the provider when no model is configured', async () => {
    const runtime = fakeRuntime(async () => images());
    const tool = createGenerateImageTool({ pi, cwd, getRuntime: () => runtime, getModelId: () => '' });
    const result = (await tool.execute('tc-1', { prompt: 'x', file_path: 'fox.png' }, undefined, undefined, undefined as never)) as unknown as Result;
    expect(result.isError).toBe(true);
    expect(runtime.generateImages).not.toHaveBeenCalled();
  });
});

describe('GenerateImage — atomic create', () => {
  const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: test`), { code });
  const realLink = async (existing: string, target: string): Promise<void> => (await vi.importActual<typeof import('fs/promises')>('fs/promises')).link(existing, target);

  it('never shows a partial image at the target: it appears whole, and no temp file is left', async () => {
    const big = Buffer.alloc(6 * 1024 * 1024, 7);
    Buffer.from(PNG, 'base64').copy(big);
    const target = path.join(cwd, 'big.png');
    const seen = new Set<number>();
    let done = false;
    const watch = (): void => {
      try {
        seen.add(fs.statSync(target).size);
      } catch {
        // not created yet
      }
      if (!done) setImmediate(watch);
    };
    vi.mocked(link).mockImplementationOnce(async (existing, linked) => {
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.statSync(existing).size).toBe(big.length);
      return realLink(String(existing), String(linked));
    });
    watch();
    const result = await run(fakeRuntime(async () => images({ output: [{ type: 'image', mimeType: 'image/png', data: big.toString('base64') }] })), 'big.png');
    done = true;

    expect(result.isError).toBeUndefined();
    expect(link).toHaveBeenCalledTimes(1);
    expect([...seen].every((size) => size === big.length)).toBe(true);
    expect(fs.readdirSync(cwd)).toEqual(['big.png']);
  });

  it('refuses a path another writer took between the write and the link, keeps that file and removes the temp file', async () => {
    const target = path.join(cwd, 'fox.png');
    vi.mocked(link).mockImplementationOnce(async (existing, linked) => {
      fs.writeFileSync(target, 'someone else');
      return realLink(String(existing), String(linked));
    });
    const result = await run(fakeRuntime(async () => images()), 'fox.png');

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('was created while the image was generating');
    expect(result.usage).toEqual(USAGE);
    expect(fs.readFileSync(target, 'utf8')).toBe('someone else');
    expect(fs.readdirSync(cwd)).toEqual(['fox.png']);
  });

  it.each(['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'])('renames the temp file into place where link fails with %s', async (code) => {
    vi.mocked(link).mockRejectedValueOnce(errno(code));
    const result = await run(fakeRuntime(async () => images()), 'fox.png');

    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(path.join(cwd, 'fox.png')).equals(Buffer.from(PNG, 'base64'))).toBe(true);
    expect(fs.readdirSync(cwd)).toEqual(['fox.png']);
  });

  it('refuses through the rename path too when the target exists, and removes the temp file', async () => {
    const target = path.join(cwd, 'fox.png');
    vi.mocked(link).mockImplementationOnce(async () => {
      fs.writeFileSync(target, 'someone else');
      throw errno('EPERM');
    });
    const result = await run(fakeRuntime(async () => images()), 'fox.png');

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('was created while the image was generating');
    expect(fs.readFileSync(target, 'utf8')).toBe('someone else');
    expect(fs.readdirSync(cwd)).toEqual(['fox.png']);
  });

  it('reports a link failure with usage kept, and removes the temp file', async () => {
    vi.mocked(link).mockRejectedValueOnce(errno('EIO'));
    const result = await run(fakeRuntime(async () => images()), 'fox.png');

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Could not write fox.png');
    expect(result.usage).toEqual(USAGE);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it('writes nothing and removes the temp file when the turn is aborted while the temp file is written', async () => {
    const controller = new AbortController();
    const actualOpen = (await vi.importActual<typeof import('fs/promises')>('fs/promises')).open;
    vi.mocked(open).mockImplementationOnce(async (...args: Parameters<typeof actualOpen>) => {
      const handle = await actualOpen(...args);
      controller.abort();
      return handle;
    });
    const result = await run(fakeRuntime(async () => images()), 'fox.png', controller.signal);

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('aborted');
    expect(result.usage).toEqual(USAGE);
    expect(link).not.toHaveBeenCalled();
    expect(fs.readdirSync(cwd)).toEqual([]);
  });
});

describe('imageAvailability — eligibility', () => {
  const runtime = (auth: boolean): ImageRuntime => fakeRuntime(async () => images(), { auth });

  it('is unavailable without a model, with a model pi does not know, or without an OpenRouter credential', () => {
    expect(imageAvailability('', runtime(true))).toEqual({ available: false, reason: 'noModel' });
    expect(imageAvailability('openrouter/nope/unknown', runtime(true))).toEqual({ available: false, reason: 'unknownModel' });
    expect(imageAvailability(`openrouter/${MODEL.id}`, null)).toEqual({ available: false, reason: 'unknownModel' });
    expect(imageAvailability(`openrouter/${MODEL.id}`, runtime(false))).toEqual({ available: false, reason: 'noOpenRouterKey' });
  });

  it('checks the credential of the model\'s own provider: a Radius model needs a Radius key or sign-in, an OpenRouter one OpenRouter\'s', () => {
    const only = (credentials: readonly string[]): ImageRuntime => fakeRuntime(async () => images(), { credentials });
    expect(imageAvailability('radius/flux-3-image', only(['openrouter']))).toEqual({ available: false, reason: 'noRadiusCredential' });
    expect(imageAvailability('radius/flux-3-image', only(['radius']))).toEqual({ available: true });
    expect(imageAvailability(`openrouter/${MODEL.id}`, only(['radius']))).toEqual({ available: false, reason: 'noOpenRouterKey' });
    expect(imageAvailability('radius/google/gemini-image', only(['openrouter', 'radius']))).toEqual({ available: false, reason: 'unknownModel' });
  });

  it('keeps a bare OpenRouter id an unmigrated setting holds working', () => {
    expect(imageAvailability(MODEL.id, runtime(true))).toEqual({ available: true });
  });

  it('offers a model only with every price, the image price included, finite and non-negative, and a positive output or image price', () => {
    for (const model of [AUTO, UNPRICED, PROMPT_ONLY, NEGATIVE_IMAGE, NAN_IMAGE]) {
      expect(imageAvailability(`openrouter/${model.id}`, runtime(true)), model.id).toEqual({ available: false, reason: 'unknownModel' });
    }
    expect(CATALOG.filter(isOfferedImageModel)).toEqual([MODEL, IMAGE_TOKENS_ONLY]);
  });

  it('offers a Radius model whose config also carries a perImage table, since Radius reports the billed cost (docs/invariants.md "Usage accounting")', () => {
    expect(isOfferedImageModel(RADIUS_FLUX)).toBe(true);
  });

  it('checks every price tier: a tiered model is offered only when each tier is priced too', () => {
    const tier = { input: 0.6, output: 5, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 200_000 };
    const tiered = (extra: Partial<typeof tier>) =>
      ({ ...MODEL, cost: { ...MODEL.cost, tiers: [{ ...tier, ...extra }] } }) as ImageModel<ImageApi>;
    expect(isOfferedImageModel(tiered({}))).toBe(true);
    expect(isOfferedImageModel(tiered({ output: -1_000_000 }))).toBe(false);
  });

  it('is available once the model resolves and the credential exists', () => {
    expect(imageAvailability(`openrouter/${MODEL.id}`, runtime(true))).toEqual({ available: true });
  });
});
