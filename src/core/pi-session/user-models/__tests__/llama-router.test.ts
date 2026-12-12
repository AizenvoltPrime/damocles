import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { englishText, renderLocalizedText, type LocalizedText } from '../../../../shared/localized-text';
import type { ModelInfo } from '../../../../shared/types/settings';
import { compareRouterModels, routerModelRank, type LlamaRouterState, type RouterModelKind } from '../../../../shared/user-models';
import { routerModelsToWrite } from '../definitions-store';
import {
  classifyRouterModels,
  findHuggingFaceToken,
  formatContext,
  formatCount,
  formatSize,
  huggingFaceDetails,
  isQuantizationName,
  listRouterModels,
  normalizeRouterUrl,
  parseRouterModels,
  readRouterProps,
  routerChatUrl,
  routerThinkingOf,
  searchHuggingFace,
  type RouterCallOptions,
} from '../llama-router';
import { LlamaRouters, routerModelName, type DiscoveredRouterModel, type RouterConfig, type RouterModelState } from '../llama-routers';
import { withRouterStates } from '../model-info';

interface Hit {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type Answer = { status?: number; headers?: Record<string, string>; body?: unknown } | 'hang';

const servers: http.Server[] = [];
const temps: string[] = [];

async function serve(route: (hit: Hit) => Answer): Promise<{ origin: string; hits: Hit[] }> {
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
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface StubModel {
  id: string;
  source?: string;
  status: { value: string; failed?: boolean; exit_code?: number; progress?: unknown; args?: string[] };
  meta?: Record<string, number>;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
}

/** A llama.cpp router: `/models`, `/props`, load, unload and download, with each model's status changed by the test. */
interface StubOptions {
  onLoad?: (id: string) => Answer | undefined;
  /** An answer replaces the stub's own unload. */
  onUnload?: (id: string) => Answer | undefined;
  onDownload?: (spec: string) => void;
  props?: (id: string) => Answer | undefined;
  key?: string;
  /** llama.cpp before pull request 26347: the model list answers without the key. */
  modelsOpen?: boolean;
}

async function stubRouter(models: StubModel[], options: StubOptions = {}) {
  const served = await serve((hit) => {
    const url = new URL(hit.url, 'http://stub');
    // llama-server --api-key: every path but /health needs the key, and before pull request 26347 /models and /v1/models too
    const open = ['/health', '/v1/health', ...(options.modelsOpen ? ['/models', '/v1/models'] : [])];
    if (options.key !== undefined && !open.includes(url.pathname) && hit.headers['authorization'] !== `Bearer ${options.key}`) {
      return { status: 401, body: { error: { message: 'Invalid API Key', type: 'authentication_error', code: 401 } } };
    }
    if (hit.method === 'GET' && url.pathname === '/models') return { body: { object: 'list', data: models } };
    if (hit.method === 'GET' && url.pathname === '/props') {
      const id = url.searchParams.get('model');
      // the router's own props, as server-models.cpp answers /props without a model
      if (id === null) return { body: { role: 'router', max_instances: 4, model_alias: 'llama-server', model_path: 'none' } };
      return options.props?.(id) ?? { body: { chat_template: id === 'think' ? '{% if enable_thinking %}' : '{{ messages }}' } };
    }
    const model = hit.body === '' ? '' : (JSON.parse(hit.body) as { model: string }).model;
    if (hit.method === 'POST' && url.pathname === '/models/load') {
      const refused = options.onLoad?.(model);
      if (refused) return refused;
      const entry = models.find((m) => m.id === model);
      if (entry) entry.status = { value: 'loading' };
      return { body: { success: true } };
    }
    if (hit.method === 'POST' && url.pathname === '/models/unload') {
      const answered = options.onUnload?.(model);
      if (answered) return answered;
      const index = models.findIndex((m) => m.id === model);
      if (index >= 0 && models[index]!.status.value === 'downloading') models.splice(index, 1);
      else if (index >= 0) models[index]!.status = { value: 'unloaded' };
      return { body: { success: true } };
    }
    if (hit.method === 'POST' && url.pathname === '/models') {
      options.onDownload?.(model);
      return { body: { success: true } };
    }
    return { status: 404, body: { error: { message: 'not found' } } };
  });
  return { ...served, models };
}

const text = (value: LocalizedText | undefined): string | undefined => (value === undefined ? undefined : englishText(value));
const UNKNOWN: RouterModelKind = { type: 'unknown' };

interface RoutersOptions {
  huggingFaceUrl?: string;
  token?: string;
  live?: string[];
  liveViews?: ReadonlySet<object>;
  apiKey?: () => Promise<string | undefined>;
  call?: RouterCallOptions;
  searchDeadlineMs?: number;
}

const config = (serverUrl: string): RouterConfig => ({ providerId: 'home', serverUrl, names: new Map() });

function routers(serverUrl: string, over: RoutersOptions = {}) {
  const published: LlamaRouterState[] = [];
  const states: (ReadonlyMap<string, RouterModelState> | undefined)[] = [];
  const synced: DiscoveredRouterModel[][] = [];
  const service = new LlamaRouters<string>({
    syncModels: async (_id, models) => {
      synced.push(models);
    },
    modelStates: (_id, next) => states.push(next),
    summaryChanged: () => undefined,
    publish: (state) => published.push(state),
    livePanels: () => new Set(over.live ?? ['p1']),
    ...(over.liveViews ? { liveViews: () => over.liveViews! } : {}),
    huggingFace: { baseUrl: over.huggingFaceUrl ?? 'http://127.0.0.1:9', token: async () => over.token },
    ...(over.call ? { call: over.call } : {}),
    ...(over.searchDeadlineMs !== undefined ? { searchDeadlineMs: over.searchDeadlineMs } : {}),
    pollMs: 15,
  });
  service.configure([{ ...config(serverUrl), ...(over.apiKey ? { apiKey: over.apiKey } : {}) }]);
  return { service, published, states, synced, last: () => published[published.length - 1]! };
}

describe('router calls on the endpoint executor', () => {
  it('keeps pi\'s server root and chat URL: no trailing slash or /v1, http and https only', () => {
    expect(normalizeRouterUrl('http://192.168.1.20:8080/v1/')).toBe('http://192.168.1.20:8080');
    expect(normalizeRouterUrl(' https://gpu.lan/llama/ ')).toBe('https://gpu.lan/llama');
    expect(normalizeRouterUrl('ftp://gpu.lan')).toBeUndefined();
    expect(routerChatUrl('http://192.168.1.20:8080')).toBe('http://192.168.1.20:8080/v1');
  });

  it('reports a redirect with its origin and never follows it', async () => {
    const elsewhere = await serve(() => ({ body: { data: [] } }));
    const router = await serve(() => ({ status: 302, headers: { location: `${elsewhere.origin}/models` } }));
    const listed = await listRouterModels(router.origin);
    expect(listed.ok).toBe(false);
    if (!listed.ok) expect(text(listed.failure.reason)).toBe(`the server redirects to ${elsewhere.origin}`);
    expect(elsewhere.hits).toEqual([]);
  });

  it('names the path of a redirect that stays on the router\'s address', async () => {
    const router = await serve(() => ({ status: 301, headers: { location: '/models/' } }));
    const listed = await listRouterModels(router.origin);
    expect(!listed.ok && text(listed.failure.reason)).toBe('the server redirects to /models/ on the same address');
  });

  it('bounds the wait for headers and the body size', async () => {
    const hanging = await serve(() => 'hang');
    const slow = await listRouterModels(hanging.origin, { limits: { headersTimeoutMs: 50, totalTimeoutMs: 100 } });
    expect(!slow.ok && text(slow.failure.reason)).toBe('no answer within 10 seconds');
    const unending = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":[');
    });
    servers.push(unending);
    await new Promise<void>((resolve) => unending.listen(0, '127.0.0.1', resolve));
    const partial = await listRouterModels(`http://127.0.0.1:${(unending.address() as AddressInfo).port}`, { limits: { totalTimeoutMs: 150 } });
    expect(!partial.ok && text(partial.failure.reason)).toBe('no complete answer within 15 seconds');
    const huge = await serve(() => ({ body: 'x'.repeat(4096) }));
    const large = await listRouterModels(huge.origin, { limits: { maxBodyBytes: 1024 } });
    expect(!large.ok && text(large.failure.reason)).toBe('the answer is larger than 2 MiB');
  });

  it('cuts the router\'s error text to 200 characters and escapes control and bidi characters', async () => {
    const router = await serve(() => ({ status: 500, body: { error: { message: `out\u202eof memory ${'x'.repeat(400)}` } } }));
    const listed = await listRouterModels(router.origin);
    expect(listed.ok).toBe(false);
    if (listed.ok) return;
    const reason = text(listed.failure.reason)!;
    expect(reason).toContain('out\\u202eof memory');
    expect(reason).not.toContain('\u202e');
    expect(reason.length).toBeLessThan('the server answered with status 500: '.length + 201);
  });

  it('refuses a server that is not a router, as pi does', async () => {
    const plain = await serve(() => ({ body: { object: 'list', data: [{ id: 'qwen', object: 'model' }] } }));
    const listed = await listRouterModels(plain.origin);
    expect(!listed.ok && text(listed.failure.reason)).toBe('the server is not a llama.cpp router');
  });

  it('reads each status with its details into bounded typed fields', () => {
    const models = parseRouterModels(JSON.stringify({
      data: [
        { id: 'a:Q4_K_M', status: { value: 'loaded', args: ['--ctx-size', '32768'] }, meta: { size: 5_000_000_000, n_ctx: 16384, n_ctx_train: 131072 }, architecture: { input_modalities: ['text', 'image'] } },
        { id: 'b', status: { value: 'loading', progress: { stages: ['load', 'warmup'], current: 'warmup', value: 0.5 } } },
        { id: 'c', status: { value: 'unloaded', failed: true, exit_code: 137 } },
        { id: 'd', status: { value: 'sleeping' } },
        { id: 'e:Q8_0', status: { value: 'downloading', progress: { 'e.gguf': { done: 50, total: 200 }, 'f.gguf': { done: 50, total: 200 } } } },
        { id: 'judge', status: { value: 'unloaded' }, architecture: { output_modalities: ['decisions'] } },
        { id: 'bad\u202eid', status: { value: 'loaded' } },
        { id: 'f', status: { value: 'exploded' } },
      ],
    }))!;
    expect(models.map((m) => m.id)).toEqual(['a:Q4_K_M', 'b', 'c', 'd', 'e:Q8_0', 'judge']);
    expect(models[0]).toMatchObject({ status: 'loaded', size: 5_000_000_000, runtimeContext: 16384, configuredContext: 32768, trainedContext: 131072, image: true, chat: true });
    expect(models[1]!.loadRatio).toBe(0.75);
    expect(models[2]).toMatchObject({ status: 'unloaded', failed: true, exitCode: 137 });
    expect(models[4]!.download).toEqual({ done: 100, total: 400 });
    expect(models[5]!.chat).toBe(false);
  });

  it('reads a template\'s effort levels from its caps, strings only and bounded, and its enable_thinking switch from its text', async () => {
    const answers: Record<string, unknown> = {
      qwen: { chat_template: '{% if enable_thinking %}', chat_template_caps: { reasoning_effort_levels: ['none', 'low', 7, 'medium', 'xhigh', null] } },
      gpt: { chat_template_caps: { reasoning_effort_levels: ['low', 'medium', 'high'] } },
      many: { chat_template_caps: { reasoning_effort_levels: [...Array.from({ length: 40 }, (_, i) => `x${i}`), 'low'] } },
      switch: { chat_template: '{% if enable_thinking %}', chat_template_caps: { reasoning_effort_levels: ['none', 'unknown'] } },
      plain: { chat_template: '{{ messages }}', chat_template_caps: { reasoning_effort_levels: 'low' } },
    };
    const router = await serve((hit) => ({ body: answers[new URL(hit.url, 'http://stub').searchParams.get('model') ?? ''] }));
    const thinking = async (id: string) => {
      const props = await readRouterProps(router.origin, id);
      return props.ok ? props.value.thinking : undefined;
    };
    expect(await thinking('qwen')).toEqual({ kind: 'levels', levels: ['low', 'medium', 'xhigh'], none: true });
    expect(await thinking('gpt')).toEqual({ kind: 'levels', levels: ['low', 'medium', 'high'], none: false });
    expect(await thinking('many')).toEqual({ kind: 'none' });
    expect(await thinking('switch')).toEqual({ kind: 'switch' });
    expect(await thinking('plain')).toEqual({ kind: 'none' });
    expect(router.hits.map((hit) => hit.url)).toContain('/props?model=qwen&autoload=false');
  });

  it('orders a template\'s effort levels minimal to max, as pi\'s thinking levels go', () => {
    expect(routerThinkingOf(undefined, ['max', 'minimal', 'high'])).toEqual({ kind: 'levels', levels: ['minimal', 'high', 'max'], none: false });
    expect(routerThinkingOf('enable_thinking', [])).toEqual({ kind: 'switch' });
  });

  it('takes an unloaded model\'s trained context from the context_length the router reports for it, and a running model\'s from its meta', () => {
    const models = parseRouterModels(JSON.stringify({
      data: [
        { id: 'cold', status: { value: 'unloaded' }, context_length: 262144 },
        { id: 'warm', status: { value: 'loaded' }, context_length: 262144, meta: { n_ctx: 8192, n_ctx_train: 131072 } },
        { id: 'none', status: { value: 'unloaded' }, context_length: 0 },
      ],
    }))!;
    expect(models.map((m) => m.trainedContext)).toEqual([262144, 131072, undefined]);
  });
});

// pi's test/fixtures/llama-router-catalog.ts, as the router's `GET /models` reports it
const presetArgs = (...options: string[]) => ['llama', 'serve', '--host', '127.0.0.1', '--port', '0', ...options];
const ROUTER_CATALOG = [
  {
    id: 'qwen3.8-27b',
    source: 'preset',
    status: {
      value: 'unloaded',
      args: presetArgs('--hf-repo-draft', 'z-lab/Qwen3.8-27B-DFlash2-GGUF', '--model-draft', 'Qwen3.8-27B-DFlash2-Q4_K_M.gguf', '--alias', 'qwen3.8-27b', '--hf-repo', 'unsloth/Qwen3.8-27B-GGUF', '--hf-file', 'Qwen3.8-27B-UD-Q4_K_M.gguf'),
    },
  },
  { id: 'gemma-3-12b', source: 'preset', status: { value: 'loaded', args: presetArgs('--alias', 'gemma-3-12b', '--hf-repo', 'ggml-org/gemma-3-12b-it-GGUF') } },
  { id: 'my-finetune', source: 'models_dir', status: { value: 'unloaded', args: presetArgs('--model', 'my-finetune.gguf') } },
  { id: 'unsloth/Qwen3.8-27B-GGUF:Q4_K_M', source: 'cache', status: { value: 'unloaded' } },
  { id: 'z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M', source: 'cache', status: { value: 'unloaded' } },
  { id: 'ggml-org/gemma-3-12b-it-GGUF:Q4_K_M', source: 'cache', status: { value: 'unloaded' } },
  { id: 'ggml-org/gemma-3-12b-it-GGUF:Q8_0', source: 'cache', status: { value: 'unloaded' } },
  { id: 'bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M', source: 'cache', status: { value: 'loaded' } },
];

describe('router model kinds (pi\'s test/llama-model-kind.test.ts)', () => {
  const listed = (data: unknown[]): [string, number, RouterModelKind][] =>
    classifyRouterModels(parseRouterModels(JSON.stringify({ data }))!)
      .map(({ model, kind }) => ({ id: model.id, loaded: model.status === 'loaded' || model.status === 'sleeping', kind }))
      .sort(compareRouterModels)
      .map((entry) => [entry.id, routerModelRank(entry.kind), entry.kind]);

  it('ranks and classifies every kind, listing loaded models first, then by rank and id', () => {
    expect(listed(ROUTER_CATALOG)).toEqual([
      ['gemma-3-12b', 0, { type: 'preset' }],
      ['bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M', 1, { type: 'cache' }],
      ['my-finetune', 0, { type: 'models-dir' }],
      ['qwen3.8-27b', 0, { type: 'preset' }],
      ['ggml-org/gemma-3-12b-it-GGUF:Q4_K_M', 2, { type: 'preset-repo', preset: 'gemma-3-12b' }],
      ['ggml-org/gemma-3-12b-it-GGUF:Q8_0', 2, { type: 'preset-repo', preset: 'gemma-3-12b' }],
      ['unsloth/Qwen3.8-27B-GGUF:Q4_K_M', 2, { type: 'preset-repo', preset: 'qwen3.8-27b' }],
      ['z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M', 3, { type: 'preset-draft', preset: 'qwen3.8-27b' }],
    ]);
  });

  it('matches only the named tag when a preset pins one, ignoring case', () => {
    const catalog = [
      { id: 'qwen', source: 'preset', status: { value: 'unloaded', args: ['llama', 'serve', '--hf-repo', 'Owner/Qwen-GGUF:Q4_K_M'] } },
      { id: 'owner/qwen-gguf:Q4_K_M', source: 'cache', status: { value: 'unloaded' } },
      { id: 'owner/qwen-gguf:Q8_0', source: 'cache', status: { value: 'unloaded' } },
      // a shared prefix is not the same repository
      { id: 'owner/qwen-gguf-draft:Q4_K_M', source: 'cache', status: { value: 'unloaded' } },
    ];
    expect(listed(catalog).map(([id, rank]) => [id, rank])).toEqual([
      ['qwen', 0],
      ['owner/qwen-gguf-draft:Q4_K_M', 1],
      ['owner/qwen-gguf:Q8_0', 1],
      ['owner/qwen-gguf:Q4_K_M', 2],
    ]);
  });

  it('leaves a model without a known source unknown at rank 0', () => {
    expect(listed([{ id: 'model.gguf', status: { value: 'loaded' } }, { id: 'odd', source: 'elsewhere', status: { value: 'unloaded' } }])).toEqual([
      ['model.gguf', 0, { type: 'unknown' }],
      ['odd', 0, { type: 'unknown' }],
    ]);
  });

  it('counts a sleeping model as loaded', () => {
    const catalog = [
      { id: 'a', source: 'preset', status: { value: 'unloaded' } },
      { id: 'z:Q4_K_M', source: 'cache', status: { value: 'sleeping' } },
    ];
    expect(listed(catalog).map(([id]) => id)).toEqual(['z:Q4_K_M', 'a']);
  });
});

describe('LlamaRouters', () => {
  it('publishes each state with core\'s texts and lays them over the picker\'s models', async () => {
    const router = await stubRouter([
      { id: 'unsloth/Qwen3-30B-A3B-GGUF:Q4_K_M', status: { value: 'loaded' }, meta: { size: Math.round(18.6 * 1024 ** 3), n_ctx: 32768 } },
      { id: 'b', status: { value: 'loading', progress: { stages: ['a', 'b'], current: 'b', value: 0 } } },
      { id: 'c', status: { value: 'sleeping' } },
      { id: 'd', status: { value: 'unloaded' } },
      { id: 'e', status: { value: 'unloaded', failed: true, exit_code: 137 } },
    ]);
    const { service, last, states } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    const state = last();
    expect(state.status).toBe('ready');
    expect(text(state.summary.text)).toBe('1 loaded');
    expect(text(state.modelsMeta)).toBe('1 loaded of 5');
    expect(state.models.map((m) => [m.state, text(m.stateText)])).toEqual([
      ['loaded', 'Loaded'], ['loading', 'Loading… 50%'], ['sleeping', 'Sleeping'], ['unloaded', 'Not loaded'], ['failed', 'Failed: exited with code 137'],
    ]);
    expect(state.models[0]).toMatchObject({ name: 'Qwen3-30B-A3B', value: 'home/unsloth/Qwen3-30B-A3B-GGUF:Q4_K_M' });
    expect(text(state.models[0]!.meta)).toBe('unsloth/Qwen3-30B-A3B-GGUF:Q4_K_M · 18.6 GB · 32K context');
    expect(text(state.models[2]!.stateTooltip)).toBe('Wakes on the next message.');
    expect(text(state.models[3]!.unloadFirst?.body)).toBe('Qwen3-30B-A3B, b and c are loaded. Loading d beside them may run out of memory.');
    expect(state.models[0]!.unloadFirst).toBeUndefined();
    expect(text(state.downloadNote)).toBe('Files download to 127.0.0.1 with that computer\'s Hugging Face token.');

    const infos: ModelInfo[] = ['unsloth/Qwen3-30B-A3B-GGUF:Q4_K_M', 'b', 'c', 'd', 'e'].map((id) => ({
      value: `home/${id}`, displayName: id, description: '', origin: { kind: 'user', provider: 'home', providerName: 'Home' },
    }));
    const overlaid = withRouterStates(infos, new Map([['home', states.at(-1)!]]));
    expect(overlaid.map((info) => [info.routerState?.state, info.unavailable?.reason])).toEqual([
      ['loaded', undefined], ['loading', 'router-unloaded'], ['sleeping', undefined], ['unloaded', 'router-unloaded'], ['failed', 'router-unloaded'],
    ]);
    expect(overlaid[1]!.routerState).toMatchObject({ progress: 50 });
    expect(text(overlaid[1]!.routerState!.detail)).toBe('Loading… 50%');
    expect(text(overlaid[2]!.routerState!.tooltip)).toBe('Wakes on the next message.');
  });

  it('leaves the picker\'s models without a state before any discovery and calls no router on its own', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }]);
    const { states } = routers(router.origin);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(router.hits).toEqual([]);
    expect(states).toEqual([]);
    const info: ModelInfo = { value: 'home/d', displayName: 'd', description: '', origin: { kind: 'user', provider: 'home', providerName: 'Home' } };
    expect(withRouterStates([info], new Map())[0]).toBe(info);
  });

  it('loads, polls while a page watches and something is in flight, and stops when the page leaves', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }]);
    const { service, last } = routers(router.origin);
    const page = {};
    await service.watch('home', page, 'p1', 'host');
    await service.load('home', 'd');
    expect(router.hits.some((hit) => hit.method === 'POST' && hit.url === '/models/load' && JSON.parse(hit.body).model === 'd')).toBe(true);
    await vi.waitFor(() => expect(router.hits.filter((hit) => hit.url === '/models').length).toBeGreaterThan(4));
    expect(last().models[0]!.state).toBe('loading');
    service.unwatch(page);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const polls = router.hits.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(router.hits.length).toBe(polls);
  });

  it('stops polling once nothing is in flight', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }]);
    const { service, last } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    await service.load('home', 'd');
    router.models[0]!.status = { value: 'loaded' };
    await vi.waitFor(() => expect(last().models[0]!.state).toBe('loaded'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    const polls = router.hits.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(router.hits.length).toBe(polls);
    expect(text(last().summary.text)).toBe('1 loaded');
  });

  it('watches a picker Load until it settles, with no settings page open', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }]);
    const { service, states } = routers(router.origin);
    await service.load('home', 'd', { fromPicker: { panelId: 'p1' } });
    await vi.waitFor(() => expect(states.at(-1)?.get('d')?.state).toBe('loading'));
    router.models[0]!.status = { value: 'loaded' };
    await vi.waitFor(() => expect(states.at(-1)?.get('d')?.state).toBe('loaded'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    const polls = router.hits.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(router.hits.length).toBe(polls);
  });

  it('shows a load the router refused as failed with its reason, and Retry loads again', async () => {
    let refuse = true;
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }], {
      onLoad: () => (refuse ? { status: 500, body: { error: { message: 'out of memory' } } } : undefined),
    });
    const { service, last } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    await service.load('home', 'd');
    expect(last().models[0]).toMatchObject({ state: 'failed' });
    expect(text(last().models[0]!.stateText)).toBe('Failed: the server answered with status 500: out of memory');
    refuse = false;
    await service.load('home', 'd');
    expect(last().models[0]!.state).toBe('loading');
  });

  it('unloads the other models first when asked, then loads', async () => {
    const router = await stubRouter([{ id: 'a', status: { value: 'loaded' } }, { id: 'b', status: { value: 'sleeping' } }, { id: 'd', status: { value: 'unloaded' } }]);
    const { service, last } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    await service.load('home', 'd', { unloadOthers: true });
    const posts = router.hits.filter((hit) => hit.method === 'POST').map((hit) => `${hit.url} ${JSON.parse(hit.body).model}`);
    expect(posts).toEqual(['/models/unload a', '/models/unload b', '/models/load d']);
    expect(last().models.map((m) => m.state)).toEqual(['unloaded', 'unloaded', 'loading']);
  });

  it('cancels a load by unloading the model', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'loading' } }]);
    const { service, last } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    await service.unload('home', 'd');
    expect(router.hits.some((hit) => hit.url === '/models/unload' && JSON.parse(hit.body).model === 'd')).toBe(true);
    expect(last().models[0]!.state).toBe('unloaded');
  });

  // llama.cpp force-kills a loading instance on unload and lists its exit as failed until the model's next load
  const instance = (port: number): string[] => ['llama-server', '--host', '127.0.0.1', '--port', String(port), '--alias', 'd'];
  const killed = (port: number, code = 99): StubModel['status'] => ({ value: 'unloaded', failed: true, exit_code: code, args: instance(port) });

  it('shows a cancelled load as not loaded though the router lists the killed instance as failed, across a page reload', async () => {
    const models: StubModel[] = [{ id: 'd', status: { value: 'loading', args: instance(50001) } }];
    const router = await stubRouter(models, {
      onUnload: () => {
        setTimeout(() => { models[0]!.status = killed(50001); }, 40);
        return { body: { success: true } };
      },
    });
    const { service, last, published, states } = routers(router.origin);
    const page = {};
    await service.watch('home', page, 'p1', 'host');
    const before = published.length;
    await service.unload('home', 'd');
    await vi.waitFor(() => expect(last().models[0]!.state).not.toBe('loading'));
    expect(last().models[0]!.state).toBe('unloaded');
    expect(text(last().models[0]!.stateText)).toBe('Not loaded');
    expect(published.slice(before).some((state) => state.models[0]!.state === 'failed')).toBe(false);
    expect(states.at(-1)?.get('d')?.state).toBe('unloaded');

    service.unwatch(page);
    await service.watch('home', {}, 'p1', 'host');
    expect(last().models[0]!.state).toBe('unloaded');
  });

  it('still shows a later failure of a model whose load was cancelled', async () => {
    let port = 50001;
    const models: StubModel[] = [{ id: 'd', status: { value: 'loading', args: instance(port) } }];
    const router = await stubRouter(models, {
      onUnload: () => {
        models[0]!.status = killed(port);
        return { body: { success: true } };
      },
    });
    const { service, last } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    await service.unload('home', 'd');
    expect(last().models[0]!.state).toBe('unloaded');

    // another client's load of it fails while no poll looks
    models[0]!.status = killed(50002, 1);
    await service.refresh('home');
    expect(last().models[0]!.state).toBe('failed');
    expect(text(last().models[0]!.stateText)).toBe('Failed: exited with code 1');

    port = 50003;
    models[0]!.status = { value: 'loading', args: instance(port) };
    await service.refresh('home');
    await service.unload('home', 'd');
    expect(last().models[0]!.state).toBe('unloaded');
    // a load from this page whose instance fails on the cancelled one's port
    await service.load('home', 'd');
    models[0]!.status = killed(port);
    await service.refresh('home');
    expect(last().models[0]!.state).toBe('failed');
    expect(text(last().models[0]!.stateText)).toBe('Failed: exited with code 99');
  });

  it('shows an unreachable router with the reason, and Try again recovers', async () => {
    let down = true;
    const router = await serve(() => (down ? { status: 503, body: { error: { message: 'starting' } } } : { body: { data: [{ id: 'd', status: { value: 'unloaded' } }] } }));
    const { service, last, published } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    expect(last()).toMatchObject({ status: 'unreachable', summary: { tone: 'warn' } });
    expect(text(last().error)).toBe(`Can't reach the router at ${router.origin}: the server answered with status 503: starting.`);
    expect(service.summary('home')).toBe('unreachable');
    // a page waits for the answer to each request, so Try again on a router still down is answered with the same state
    const answered = published.length;
    await service.refresh('home');
    expect(published.length).toBe(answered + 1);
    expect(published.at(-1)).toEqual(published.at(-2));
    down = false;
    await service.refresh('home');
    expect(last()).toMatchObject({ status: 'ready', models: [{ id: 'd' }] });
    expect(text(last().summary.text)).toBe('No model loaded');
  });

  it('writes the discovered chat models to models.json only when they change, reading a loaded model\'s template once', async () => {
    const router = await stubRouter([
      { id: 'think', status: { value: 'loaded' }, meta: { n_ctx: 8192, n_ctx_train: 32768 } },
      { id: 'judge', status: { value: 'unloaded' }, architecture: { output_modalities: ['decisions'] } },
    ]);
    const { service, synced } = routers(router.origin);
    await service.refresh('home');
    await service.refresh('home');
    expect(synced).toEqual([[{ id: 'think', name: 'think', context: 8192, trainedContext: 32768, image: false, kind: UNKNOWN, thinking: { kind: 'switch' } }]]);
    expect(router.hits.filter((hit) => hit.url.startsWith('/props?')).map((hit) => hit.url)).toEqual(['/props?model=think&autoload=false']);
  });

  it('passes each chat model\'s kind, read from the whole listing, and a load and an unload sync nothing new', async () => {
    const router = await stubRouter([
      { id: 'gemma', source: 'preset', status: { value: 'downloading', args: ['--hf-repo', 'ggml-org/gemma-3-12b-it-GGUF'] } },
      { id: 'ggml-org/gemma-3-12b-it-GGUF:Q4_K_M', source: 'cache', status: { value: 'unloaded' } },
      { id: 'mine', source: 'models_dir', status: { value: 'loaded' } },
    ]);
    const { service, synced } = routers(router.origin);
    await service.refresh('home');
    expect(synced.at(-1)!.map((model) => [model.id, model.kind])).toEqual([
      ['ggml-org/gemma-3-12b-it-GGUF:Q4_K_M', { type: 'preset-repo', preset: 'gemma' }],
      ['mine', { type: 'models-dir' }],
    ]);
    router.models[2]!.status = { value: 'unloaded' };
    await service.refresh('home');
    router.models[2]!.status = { value: 'sleeping' };
    await service.refresh('home');
    expect(synced).toHaveLength(1);
  });

  it('reads a sleeping model\'s template without waking it, as pi\'s provider does', async () => {
    const router = await stubRouter([{ id: 'think', status: { value: 'sleeping' } }]);
    const { service, synced } = routers(router.origin);
    await service.refresh('home');
    expect(router.hits.filter((hit) => hit.url.startsWith('/props?')).map((hit) => hit.url)).toEqual(['/props?model=think&autoload=false']);
    expect(synced.at(-1)).toEqual([{ id: 'think', name: 'think', image: false, kind: UNKNOWN, thinking: { kind: 'switch' } }]);
  });

  it('reads a model\'s template again once it loaded again or runs on a new instance, keeping the latest read meanwhile', async () => {
    let template = '{{ messages }}';
    const router = await stubRouter([{ id: 'm', status: { value: 'loaded', args: ['--port', '5001'] } }], { props: () => ({ body: { chat_template: template } }) });
    const { service, synced } = routers(router.origin);
    const thinking = (): unknown => synced.at(-1)![0]!.thinking;
    await service.refresh('home');
    expect(thinking()).toEqual({ kind: 'none' });
    router.models[0]!.status = { value: 'unloaded' };
    await service.refresh('home');
    expect(thinking()).toEqual({ kind: 'none' });
    template = '{% if enable_thinking %}';
    router.models[0]!.status = { value: 'loaded', args: ['--port', '5002'] };
    await service.refresh('home');
    expect(thinking()).toEqual({ kind: 'switch' });
    // a router restarted between two discoveries lists the model loaded again, on another port
    template = '{{ messages }}';
    router.models[0]!.status = { value: 'loaded', args: ['--port', '5003'] };
    await service.refresh('home');
    expect(thinking()).toEqual({ kind: 'none' });
    await service.refresh('home');
    expect(router.hits.filter((hit) => hit.url.startsWith('/props?model=')).length).toBe(3);
  });

  it('reads each loaded model\'s template once per load in a process, and again in the next process', async () => {
    const router = await stubRouter([{ id: 'qwen', status: { value: 'loaded' } }, { id: 'cold', status: { value: 'unloaded' } }], {
      props: () => ({ body: { chat_template: '{% if enable_thinking %}', chat_template_caps: { reasoning_effort_levels: ['low', 'medium', 'xhigh'] } } }),
    });
    const reads = (): number => router.hits.filter((hit) => hit.url.startsWith('/props?model=')).length;
    const first = routers(router.origin);
    await first.service.refresh('home');
    await first.service.refresh('home');
    expect(reads()).toBe(1);
    expect(first.synced.at(-1)).toEqual([
      { id: 'qwen', name: 'qwen', image: false, kind: UNKNOWN, thinking: { kind: 'levels', levels: ['low', 'medium', 'xhigh'], none: false } },
      { id: 'cold', name: 'cold', image: false, kind: UNKNOWN },
    ]);
    first.service.dispose();
    const next = routers(router.origin);
    await next.service.refresh('home');
    expect(reads()).toBe(2);
  });

  it('downloads with progress and rate, done once the router lists the model, and cancels by unloading the downloading id', async () => {
    const hf = await serve((hit) => {
      if (hit.url.startsWith('/api/models?')) return { body: [{ id: 'Qwen/Qwen3-4B-GGUF', downloads: 182_000 }] };
      return { body: { id: 'Qwen/Qwen3-4B-GGUF', gated: false, siblings: [{ rfilename: 'Qwen3-4B-Q8_0.gguf', size: 4.3 * 1024 ** 3 }, { rfilename: 'Qwen3-4B-Q4_K_M.gguf', size: 2.5 * 1024 ** 3 }] } };
    });
    const models: StubModel[] = [];
    const router = await stubRouter(models, { onDownload: (spec) => models.push({ id: spec, status: { value: 'downloading', progress: { 'f.gguf': { done: 0, total: 2.5 * 1024 ** 3 } } } }) });
    const { service, last } = routers(router.origin, { huggingFaceUrl: hf.origin });
    await service.watch('home', {}, 'p1', 'host');
    await service.search('home', 'qwen 4b');
    const search = last().search!;
    expect(search.status).toBe('done');
    if (search.status !== 'done') return;
    expect(search.results[0]!.files.map((file) => [file.name, text(file.label), text(file.meta)])).toEqual([
      ['Q4_K_M', 'Q4_K_M · 2.5 GB', '2.5 GB · 182K downloads'], ['Q8_0', 'Q8_0 · 4.3 GB', '4.3 GB · 182K downloads'],
    ]);
    await service.download('home', 'Qwen/Qwen3-4B-GGUF', 'Q4_K_M');
    expect(router.hits.some((hit) => hit.method === 'POST' && hit.url === '/models' && JSON.parse(hit.body).model === 'Qwen/Qwen3-4B-GGUF:Q4_K_M')).toBe(true);
    models[0]!.status.progress = { 'f.gguf': { done: 1024 ** 3, total: 2.5 * 1024 ** 3 } };
    await vi.waitFor(() => expect(text(last().downloads[0]?.text)).toMatch(/^1 GB of 2\.5 GB · .+\/s$/));
    expect(last().downloads[0]).toMatchObject({ repo: 'Qwen/Qwen3-4B-GGUF', file: 'Q4_K_M', state: 'downloading', progress: 40 });
    await service.cancelDownload('home', 'Qwen/Qwen3-4B-GGUF');
    expect(router.hits.some((hit) => hit.url === '/models/unload' && JSON.parse(hit.body).model === 'Qwen/Qwen3-4B-GGUF:Q4_K_M')).toBe(true);
    expect(last().downloads).toEqual([]);

    await service.download('home', 'Qwen/Qwen3-4B-GGUF', 'Q4_K_M');
    await vi.waitFor(() => expect(last().downloads[0]?.state).toBe('downloading'));
    models[0]!.status = { value: 'unloaded' };
    await vi.waitFor(() => expect(last().downloads[0]?.state).toBe('done'));
    expect(text(last().downloads[0]!.text)).toBe('Downloaded');
    expect(router.hits.some((hit) => hit.url === '/models?reload=1')).toBe(true);
    expect(last().models.map((m) => [m.id, m.state])).toEqual([['Qwen/Qwen3-4B-GGUF:Q4_K_M', 'unloaded']]);
  });

  it('marks a gated repository, sends the ambient token only to Hugging Face and never publishes it', async () => {
    const token = 'hf_secret_token_value';
    const hf = await serve((hit) => {
      if (hit.url.startsWith('/api/models?')) return { body: [{ id: 'google/gemma-3-4b-it-qat-q4_0-gguf', downloads: 96_000 }, { id: 'empty/no-gguf', downloads: 1 }] };
      if (hit.url.startsWith('/api/models/empty/')) return { body: { id: 'empty/no-gguf', siblings: [{ rfilename: 'README.md' }] } };
      return { body: { id: 'google/gemma-3-4b-it-qat-q4_0-gguf', gated: 'manual', siblings: [{ rfilename: 'gemma-3-4b-it-q4_0.gguf' }] } };
    });
    const router = await stubRouter([]);
    const { service, last, published } = routers(router.origin, { huggingFaceUrl: hf.origin, token });
    await service.watch('home', {}, 'p1', 'host');
    await service.search('home', 'gemma');
    const search = last().search!;
    if (search.status !== 'done') throw new Error('no results');
    expect(search.results.map((result) => result.repo)).toEqual(['google/gemma-3-4b-it-qat-q4_0-gguf']);
    expect(text(search.results[0]!.gated?.title)).toBe('google/gemma-3-4b-it-qat-q4_0-gguf is gated');
    expect(text(search.results[0]!.gated?.body)).toContain('The Hugging Face token on 127.0.0.1 must belong to such an account.');
    expect(text(search.results[0]!.files[0]!.label)).toBe('Q4_0');
    expect(hf.hits.every((hit) => hit.headers['authorization'] === `Bearer ${token}`)).toBe(true);
    expect(hf.hits.some((hit) => hit.url.endsWith('?blobs=true'))).toBe(true);
    expect(router.hits.every((hit) => hit.headers['authorization'] === undefined)).toBe(true);
    expect(JSON.stringify(published)).not.toContain(token);
  });

  it('sends a keyed router its key as a bearer on every management call, never to Hugging Face, and shows a rejected key', async () => {
    const hf = await serve((hit) => (hit.url.startsWith('/api/models?') ? { body: [{ id: 'Qwen/Qwen3-4B-GGUF', downloads: 9 }] } : { body: { id: 'Qwen/Qwen3-4B-GGUF', siblings: [{ rfilename: 'Qwen3-4B-Q4_K_M.gguf', size: 9 }] } }));
    const router = await stubRouter([{ id: 'a', status: { value: 'loaded' } }, { id: 'd', status: { value: 'unloaded' } }], { key: 'sk-router' });
    let key: string | undefined = 'sk-router';
    const { service, last, published } = routers(router.origin, { huggingFaceUrl: hf.origin, apiKey: async () => key });
    await service.watch('home', {}, 'p1', 'host');
    await service.load('home', 'd');
    await service.unload('home', 'a');
    await service.search('home', 'qwen');
    await service.download('home', 'Qwen/Qwen3-4B-GGUF', 'Q4_K_M');
    expect(new Set(router.hits.map((hit) => `${hit.method} ${new URL(hit.url, 'http://stub').pathname}`))).toEqual(new Set(['GET /models', 'GET /props', 'POST /models/load', 'POST /models/unload', 'POST /models']));
    expect(router.hits.every((hit) => hit.headers['authorization'] === 'Bearer sk-router')).toBe(true);
    expect(hf.hits.length).toBeGreaterThan(0);
    expect(hf.hits.every((hit) => hit.headers['authorization'] === undefined)).toBe(true);
    expect(last().status).toBe('ready');
    expect(JSON.stringify(published)).not.toContain('sk-router');

    key = 'sk-wrong';
    await service.refresh('home');
    expect(last()).toMatchObject({ status: 'unreachable', keyRejected: true, summary: { tone: 'warn' } });
    expect(text(last().error)).toBe('The server rejected the key (401).');
    expect(text(last().summary.text)).toBe('Key rejected');
    expect(service.summary('home')).toBe('keyRejected');
    key = 'sk-router';
    await service.refresh('home');
    expect(last().status).toBe('ready');
    expect(last().keyRejected).toBeUndefined();
  });

  it.each([
    ['a wrong key', 'sk-wrong'],
    ['no key', undefined],
  ])('shows %s as rejected on a build that lists its models without checking the key', async (_label, sent) => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }], { key: 'sk-router', modelsOpen: true });
    const { service, last } = routers(router.origin, { apiKey: async () => sent });
    await service.watch('home', {}, 'p1', 'host');
    expect(last()).toMatchObject({ status: 'unreachable', keyRejected: true });
    expect(text(last().error)).toBe('The server rejected the key (401).');
    expect(service.summary('home')).toBe('keyRejected');
    // the check asks for the router's own props, which loads, downloads and changes nothing
    expect(router.hits.filter((hit) => !hit.url.startsWith('/models')).map((hit) => `${hit.method} ${hit.url}`)).toEqual(['GET /props']);
  });

  it('checks the key once per discovery a user asks for, not on each poll', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }], { key: 'sk-router', modelsOpen: true });
    const { service, last } = routers(router.origin, { apiKey: async () => 'sk-router' });
    await service.watch('home', {}, 'p1', 'host');
    expect(last().status).toBe('ready');
    await service.load('home', 'd');
    await vi.waitFor(() => expect(router.hits.filter((hit) => hit.url === '/models').length).toBeGreaterThan(4));
    expect(router.hits.filter((hit) => hit.url === '/props').length).toBe(1);
  });

  it('still tells a server that is no router, whose props answer', async () => {
    const plain = await serve((hit) => (hit.url === '/props' ? { body: { model_path: '/models/a.gguf' } } : { body: { object: 'list', data: [{ id: 'a', object: 'model' }] } }));
    const { service, last } = routers(plain.origin);
    await service.watch('home', {}, 'p1', 'host');
    expect(text(last().error)).toBe(`Can't reach the router at ${plain.origin}: the server is not a llama.cpp router.`);
    expect(last().keyRejected).toBeUndefined();
  });

  it('says a hand-written key that does not resolve, and sends nothing without it', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }], { key: 'sk-router' });
    const { service, last } = routers(router.origin, { apiKey: async () => Promise.reject(new Error('command failed: !secret-tool sk-router')) });
    await service.watch('home', {}, 'p1', 'host');
    expect(text(last().error)).toBe(`Can't reach the router at ${router.origin}: the key in models.json could not be resolved.`);
    expect(router.hits).toEqual([]);
    expect(JSON.stringify(last())).not.toContain('sk-router');
  });

  it('names an empty search and a failed one', async () => {
    let failing = false;
    const hf = await serve(() => (failing ? { status: 429 } : { body: [] }));
    const router = await stubRouter([]);
    const { service, last } = routers(router.origin, { huggingFaceUrl: hf.origin });
    await service.watch('home', {}, 'p1', 'host');
    await service.search('home', 'nothing');
    expect(last().search).toMatchObject({ status: 'done', results: [] });
    expect(text((last().search as { empty?: LocalizedText }).empty)).toBe('No repository matches "nothing".');
    failing = true;
    await service.search('home', 'again');
    expect(last().search?.status).toBe('failed');
    expect(text((last().search as { message: LocalizedText }).message)).toBe('Couldn\'t search Hugging Face: Hugging Face limits how often it is searched; try again in a minute.');
  });

  it('drops a page watcher of a closed panel', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'loading' } }]);
    const live = ['p1'];
    const { service } = routers(router.origin, { live });
    await service.watch('home', {}, 'p1', 'host');
    live.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const polls = router.hits.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(router.hits.length).toBe(polls);
  });

  it('drops a page watcher whose settings view detached, posting to it no more and polling no further', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }]);
    const view = {};
    const views = new Set<object>([view]);
    const { service, published } = routers(router.origin, { liveViews: views });
    await service.watch('home', view, 'p1', 'host', true);
    const posted = published.length;
    views.delete(view);
    await service.load('home', 'd');
    expect(published.length).toBe(posted);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const polls = router.hits.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(router.hits.length).toBe(polls);
  });

  it('keeps a page watching a router whose address changed, and answers it from the new address', async () => {
    const old = await stubRouter([{ id: 'a', status: { value: 'unloaded' } }]);
    const moved = await stubRouter([{ id: 'b', status: { value: 'unloaded' } }]);
    const { service, published, last } = routers(old.origin);
    await service.watch('home', {}, 'p1', 'host');
    const posted = published.length;
    service.configure([config(moved.origin)]);
    await service.refresh('home');
    expect(published.length).toBe(posted + 1);
    expect(last().models.map((m) => m.id)).toEqual(['b']);
  });

  it('drops what a discovery under way learns once its router moved', async () => {
    const old = await stubRouter([{ id: 'think', status: { value: 'loaded' } }], { props: () => 'hang' });
    const moved = await stubRouter([]);
    const { service, published, states, synced } = routers(old.origin, { call: { limits: { headersTimeoutMs: 100, totalTimeoutMs: 150 } } });
    const watching = service.watch('home', {}, 'p1', 'host');
    await vi.waitFor(() => expect(old.hits.some((hit) => hit.url.startsWith('/props'))).toBe(true));
    service.configure([config(moved.origin)]);
    const posted = published.length;
    const emitted = states.length;
    await watching;
    expect(synced).toEqual([]);
    expect(published.length).toBe(posted);
    expect(states.length).toBe(emitted);
  });

  it('clears no picker state while it is torn down', async () => {
    const router = await stubRouter([{ id: 'd', status: { value: 'unloaded' } }]);
    const { service, states } = routers(router.origin);
    await service.refresh('home');
    const emitted = states.length;
    service.dispose();
    expect(states.length).toBe(emitted);
  });

  it('loads nothing when an unload of the other models was refused', async () => {
    const refusing = (id: string): Answer | undefined => (id === 'b' ? { status: 500, body: { error: { message: 'busy' } } } : undefined);
    const router = await stubRouter([{ id: 'a', status: { value: 'loaded' } }, { id: 'b', status: { value: 'loaded' } }, { id: 'd', status: { value: 'unloaded' } }], { onUnload: refusing });
    const { service, last } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    await service.load('home', 'd', { unloadOthers: true });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const posts = router.hits.filter((hit) => hit.method === 'POST').map((hit) => `${hit.url} ${JSON.parse(hit.body).model}`);
    expect(posts).toEqual(['/models/unload a', '/models/unload b']);
    expect(text(last().actionError)).toBe('Couldn\'t unload b: the server answered with status 500: busy.');

    const alone = await stubRouter([{ id: 'b', status: { value: 'loaded' } }, { id: 'd', status: { value: 'unloaded' } }], { onUnload: refusing });
    const single = routers(alone.origin);
    await single.service.load('home', 'd', { unloadOthers: true });
    expect(alone.hits.some((hit) => hit.url === '/models/load')).toBe(false);
  });

  it('reads a template the router could not give once per load of the model', async () => {
    const router = await stubRouter([{ id: 'm', status: { value: 'loaded' } }], { props: () => ({ status: 404, body: { error: { message: 'no props' } } }) });
    const { service } = routers(router.origin);
    const reads = (): number => router.hits.filter((hit) => hit.url.startsWith('/props?model=')).length;
    await service.refresh('home');
    await service.refresh('home');
    expect(reads()).toBe(1);
    router.models[0]!.status = { value: 'unloaded' };
    await service.refresh('home');
    router.models[0]!.status = { value: 'loaded' };
    await service.refresh('home');
    expect(reads()).toBe(2);
  });

  it('follows one download of a repository the router downloads two quantizations of', async () => {
    const downloading = (file: string): StubModel => ({ id: `o/r:${file}`, status: { value: 'downloading', progress: { [`${file}.gguf`]: { done: 1, total: 10 } } } });
    const router = await stubRouter([downloading('Q4_K_M'), downloading('Q8_0')]);
    const { service, published } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    await vi.waitFor(() => expect(router.hits.filter((hit) => hit.url === '/models').length).toBeGreaterThan(5));
    expect(new Set(published.map((state) => state.downloads.map((download) => download.file).join()))).toEqual(new Set(['Q4_K_M']));
  });

  it('shows a cancelled download as gone, never failed, while the router still lists it for a while', async () => {
    const models: StubModel[] = [{ id: 'o/r:Q4_K_M', status: { value: 'downloading' } }];
    const router = await stubRouter(models, {
      onUnload: () => {
        setTimeout(() => models.splice(0), 60);
        return { body: { success: true } };
      },
    });
    const { service, published, last } = routers(router.origin);
    await service.watch('home', {}, 'p1', 'host');
    expect(last().downloads.map((download) => download.state)).toEqual(['downloading']);
    await service.cancelDownload('home', 'o/r');
    await new Promise((resolve) => setTimeout(resolve, 150));
    await service.refresh('home');
    expect(last().downloads).toEqual([]);
    expect(published.flatMap((state) => state.downloads).some((download) => download.state === 'failed')).toBe(false);
  });

  it('lists and downloads an Unsloth UD quantization', async () => {
    const hf = await serve((hit) => (hit.url.startsWith('/api/models?')
      ? { body: [{ id: 'unsloth/Qwen3-4B-GGUF', downloads: 5 }] }
      : { body: { id: 'unsloth/Qwen3-4B-GGUF', siblings: [{ rfilename: 'Qwen3-4B-UD-Q4_K_XL.gguf', size: 9 }] } }));
    const router = await stubRouter([]);
    const { service, last } = routers(router.origin, { huggingFaceUrl: hf.origin });
    await service.watch('home', {}, 'p1', 'host');
    await service.search('home', 'qwen');
    const search = last().search!;
    expect(search.status === 'done' && search.results[0]!.files.map((file) => file.name)).toEqual(['UD-Q4_K_XL']);
    await service.download('home', 'unsloth/Qwen3-4B-GGUF', 'UD-Q4_K_XL');
    expect(router.hits.some((hit) => hit.method === 'POST' && hit.url === '/models' && JSON.parse(hit.body).model === 'unsloth/Qwen3-4B-GGUF:UD-Q4_K_XL')).toBe(true);
  });

  it('says Hugging Face did not answer in time rather than that nothing matches', async () => {
    const hf = await serve((hit) => (hit.url.startsWith('/api/models?') ? { body: [{ id: 'o/slow', downloads: 1 }] } : 'hang'));
    const router = await stubRouter([]);
    const { service, last } = routers(router.origin, { huggingFaceUrl: hf.origin, searchDeadlineMs: 100 });
    await service.watch('home', {}, 'p1', 'host');
    await service.search('home', 'slow');
    expect(last().search?.status).toBe('failed');
    expect(text((last().search as { message: LocalizedText }).message)).toBe('Couldn\'t search Hugging Face: Hugging Face did not answer in time.');
  });

  it('says the repositories that matched hold no GGUF file it can download', async () => {
    const hf = await serve((hit) => (hit.url.startsWith('/api/models?') ? { body: [{ id: 'o/odd', downloads: 1 }] } : { body: { id: 'o/odd', siblings: [{ rfilename: 'odd-weights.gguf' }] } }));
    const router = await stubRouter([]);
    const { service, last } = routers(router.origin, { huggingFaceUrl: hf.origin });
    await service.watch('home', {}, 'p1', 'host');
    await service.search('home', 'odd');
    expect(text((last().search as { empty?: LocalizedText }).empty)).toBe('Repositories match "odd", but none has a GGUF file the router can download.');
  });
});

describe('Hugging Face', () => {
  it('reads the ambient token as pi does: HF_TOKEN, HF_TOKEN_PATH, HF_HOME, XDG_CACHE_HOME, then ~/.cache', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'hf-token-'));
    temps.push(dir);
    const home = path.join(dir, 'home');
    await mkdir(path.join(home, '.cache', 'huggingface'), { recursive: true });
    await writeFile(path.join(home, '.cache', 'huggingface', 'token'), 'from-home\n');
    await mkdir(path.join(dir, 'xdg', 'huggingface'), { recursive: true });
    await writeFile(path.join(dir, 'xdg', 'huggingface', 'token'), 'from-xdg');
    await mkdir(path.join(dir, 'hfhome'), { recursive: true });
    await writeFile(path.join(dir, 'hfhome', 'token'), 'from-hf-home');
    await writeFile(path.join(dir, 'path-token'), ' from-path ');
    const env = { HF_TOKEN_PATH: path.join(dir, 'path-token'), HF_HOME: path.join(dir, 'hfhome'), XDG_CACHE_HOME: path.join(dir, 'xdg') };
    expect(await findHuggingFaceToken({ ...env, HF_TOKEN: ' from-env ' }, home)).toBe('from-env');
    expect(await findHuggingFaceToken(env, home)).toBe('from-path');
    expect(await findHuggingFaceToken({ ...env, HF_TOKEN_PATH: path.join(dir, 'missing') }, home)).toBe('from-hf-home');
    expect(await findHuggingFaceToken({ XDG_CACHE_HOME: env.XDG_CACHE_HOME }, home)).toBe('from-xdg');
    expect(await findHuggingFaceToken({}, home)).toBe('from-home');
    expect(await findHuggingFaceToken({}, path.join(dir, 'nobody'))).toBeUndefined();
  });

  it('lists quantizations Q4_K_M first, then by size, without projector files, summing shards', async () => {
    const hf = await serve(() => ({
      body: {
        id: 'o/r', gated: false, siblings: [
          { rfilename: 'r-Q8_0.gguf', size: 800 },
          { rfilename: 'mmproj-F16.gguf', size: 50 },
          { rfilename: 'big/r-Q4_K_M-00001-of-00002.gguf', size: 300 },
          { rfilename: 'big/r-Q4_K_M-00002-of-00002.gguf', size: 300 },
          { rfilename: 'r-Q2_K.gguf', size: 200 },
          { rfilename: 'notes.txt', size: 1 },
        ],
      },
    }));
    const details = await huggingFaceDetails('o/r', { baseUrl: hf.origin });
    expect(details.ok && details.value).toEqual({ id: 'o/r', gated: false, files: [{ name: 'Q4_K_M', size: 600 }, { name: 'Q2_K', size: 200 }, { name: 'Q8_0', size: 800 }] });
    expect(hf.hits[0]!.url).toBe('/api/models/o/r?blobs=true');
    expect(hf.hits[0]!.headers['authorization']).toBeUndefined();
  });

  it('asks for GGUF repositories, most downloaded first', async () => {
    const hf = await serve(() => ({ body: [{ id: 'a/b', downloads: 5 }, { id: '../escape', downloads: 1 }] }));
    const found = await searchHuggingFace('qwen', { baseUrl: hf.origin });
    expect(found.ok && found.value).toEqual([{ id: 'a/b', downloads: 5 }]);
    expect(new URL(hf.hits[0]!.url, 'http://x').searchParams.toString()).toBe('search=qwen&filter=gguf&sort=downloads&direction=-1&limit=10');
  });
});

describe('sizes and counts', () => {
  const greek = (value: LocalizedText): string => renderLocalizedText(value, () => undefined, 'el');

  it('leaves the number to the view\'s locale', () => {
    expect(greek(formatSize(2.5 * 1024 ** 3))).toBe('2,5 GB');
    expect(greek(formatCount(1_250_000))).toBe('1,3M');
  });

  it('writes nothing as 0 and rounds up to the next unit at its boundary', () => {
    expect(text(formatSize(0))).toBe('0 KB');
    expect(text(formatSize(1023.9 * 1024 ** 2))).toBe('1 GB');
    expect(text(formatSize(1023.7 * 1024))).toBe('1 MB');
    expect(text(formatCount(999_500))).toBe('1M');
    expect(text(formatCount(999.6))).toBe('1K');
    expect(text(formatCount(640))).toBe('640');
    expect(text(formatContext(32_768))).toBe('32K');
    expect(text(formatContext(512))).toBe('512');
  });

  it('accepts every quantization pi\'s pattern reads, and nothing else', () => {
    for (const name of ['Q4_K_M', 'UD-Q4_K_XL', 'IQ2_XXS', 'BF16', 'F16', 'F32', 'MXFP4', 'MXFP4_MOE']) expect(isQuantizationName(name)).toBe(true);
    for (const name of ['', 'UD-', 'q4_k_m', 'Q4', 'GGUF', 'Q4_K_M/../x', 'UD-UD-Q4_K_M']) expect(isQuantizationName(name)).toBe(false);
  });
});

describe('routerModelsToWrite', () => {
  it('keeps an entry\'s own fields, takes the reported context and reasoning, and follows the router\'s list', () => {
    const previous = [
      { id: 'a', name: 'My A', contextWindow: 4096, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      { id: 'gone', name: 'Gone' },
    ];
    expect(routerModelsToWrite(previous, [
      { id: 'a', name: 'a', trainedContext: 131072, image: false },
      { id: 'b', name: 'B', context: 8192, image: true, thinking: { kind: 'switch' } },
    ])).toEqual([
      { id: 'a', name: 'My A', contextWindow: 4096, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, input: ['text'] },
      {
        id: 'b', name: 'B', input: ['text', 'image'], contextWindow: 8192, reasoning: true,
        thinkingLevelMap: { off: 'off', minimal: null, low: null, medium: 'medium', high: null, xhigh: null }, compat: { thinkingFormat: 'qwen-chat-template' },
      },
    ]);
  });

  it('names a downloaded model by its repository without the owner and the GGUF suffix', () => {
    expect(routerModelName('unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF:Q4_K_M')).toBe('Qwen3-30B-A3B-Instruct-2507');
    expect(routerModelName('llama-3.2-1b-Q4_K_M')).toBe('llama-3.2-1b-Q4_K_M');
  });
});
