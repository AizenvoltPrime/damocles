import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

// A llama.cpp server in router mode on loopback, and the Hugging Face API on the same port, as Damocles' router client and
// Hugging Face calls reach them (the paths and status values of pi's extensions/llama/client.js and huggingface.js).

export interface StubRouterModel {
  id: string;
  state: 'unloaded' | 'loaded' | 'sleeping';
  /** Bytes the router reports for the model file. */
  size?: number;
  /** A load of this model fails, as one that runs out of memory does. */
  failsToLoad?: boolean;
  /** The `chat_template_caps.reasoning_effort_levels` its `/props` reports, as a template with effort levels does. */
  effortLevels?: string[];
  /** Where the router found it; absent, the listing names no source. */
  source?: 'preset' | 'models_dir' | 'cache';
  /** The arguments the listing reports, as a preset's options rendered under their long flag names. */
  args?: string[];
}

export interface StubHuggingFaceRepo {
  id: string;
  downloads: number;
  gated?: 'auto' | 'manual';
  /** GGUF file names with their sizes in bytes. */
  files: { name: string; size: number }[];
}

export interface StubRouterRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

export interface LlamaRouterStub {
  /** The server root, which the router form takes. */
  readonly serverUrl: string;
  /** The origin the Hugging Face API answers on. */
  readonly huggingFaceUrl: string;
  readonly requests: StubRouterRequest[];
  /** The router's model state as `GET /models` reports it now. */
  state(id: string): string | undefined;
  /** While down, every request is cut off, as a router that stopped does. */
  setDown(down: boolean): void;
  /** Holds every `GET /models` answer until the returned release is called. */
  holdModels(): () => void;
  close(): Promise<void>;
}

export interface LlamaRouterStubOptions {
  models?: StubRouterModel[];
  repos?: StubHuggingFaceRepo[];
  /** How long a load and a download take; progress moves with the time. */
  loadMs?: number;
  downloadMs?: number;
  /** `llama-server --api-key`: every router path but the health checks answers 401 without this key; Hugging Face's never asks. */
  apiKey?: string;
}

// llama.cpp's public endpoints under --api-key (tools/server/server-http.cpp, get_public_endpoints).
const PUBLIC_PATHS: ReadonlySet<string> = new Set(['/health', '/v1/health']);

/** The key a request presents as llama.cpp reads it: `Authorization`, else `X-Api-Key`, without a `Bearer ` prefix. */
function presentedKey(req: http.IncomingMessage): string {
  const value = req.headers.authorization ?? (typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : '');
  return value.startsWith('Bearer ') ? value.slice('Bearer '.length) : value;
}

interface Entry {
  id: string;
  state: 'unloaded' | 'loading' | 'loaded' | 'sleeping' | 'downloading';
  size: number;
  failsToLoad: boolean;
  failed: boolean;
  since: number;
  /** The file a download writes. */
  file?: string;
  source?: string;
  args?: string[];
}

const LOAD_STAGES = ['load_model', 'warmup'];

function chunk(id: string, model: string, delta: Record<string, unknown>, finishReason: string | null): string {
  return `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
}

function lastUserText(messages: { role: string; content: unknown }[]): string {
  const user = [...messages].reverse().find((message) => message.role === 'user');
  if (typeof user?.content === 'string') return user.content;
  return Array.isArray(user?.content) ? (user.content as { text?: string }[]).map((part) => part.text ?? '').join('') : '';
}

export async function startLlamaRouterStub(options: LlamaRouterStubOptions = {}): Promise<LlamaRouterStub> {
  const loadMs = options.loadMs ?? 1500;
  const downloadMs = options.downloadMs ?? 1500;
  const repos = options.repos ?? [];
  const entries = new Map<string, Entry>((options.models ?? []).map((model) => [model.id, {
    id: model.id, state: model.state, size: model.size ?? 4_900_000_000, failsToLoad: model.failsToLoad === true, failed: false, since: 0,
    ...(model.source ? { source: model.source } : {}), ...(model.args ? { args: model.args } : {}),
  }]));
  const requests: StubRouterRequest[] = [];
  let down = false;
  let held: Promise<void> | null = null;

  // Time moves a load or a download on; each answer reports where it stands now.
  function advance(entry: Entry): void {
    const elapsed = Date.now() - entry.since;
    if (entry.state === 'loading' && elapsed >= loadMs) {
      entry.state = entry.failsToLoad ? 'unloaded' : 'loaded';
      entry.failed = entry.failsToLoad;
    }
    if (entry.state === 'downloading' && elapsed >= downloadMs) {
      entry.state = 'unloaded';
      delete entry.file;
    }
  }

  function status(entry: Entry): Record<string, unknown> {
    advance(entry);
    const ratio = Math.min(1, (Date.now() - entry.since) / (entry.state === 'loading' ? loadMs : downloadMs));
    switch (entry.state) {
      case 'loading':
        return { value: 'loading', progress: { stages: LOAD_STAGES, current: LOAD_STAGES[0], value: ratio } };
      case 'downloading':
        return { value: 'downloading', progress: { [entry.file!]: { done: Math.round(entry.size * ratio), total: entry.size } } };
      case 'unloaded':
        return entry.failed ? { value: 'unloaded', failed: true, exit_code: 1 } : { value: 'unloaded' };
      default:
        return { value: entry.state };
    }
  }

  const listing = (): unknown => ({
    object: 'list',
    data: [...entries.values()].map((entry) => ({
      id: entry.id,
      object: 'model',
      owned_by: 'llamacpp',
      created: 0,
      ...(entry.source ? { source: entry.source } : {}),
      status: { ...status(entry), ...(entry.args ? { args: entry.args } : {}) },
      meta: { size: entry.size, n_ctx: 32768, n_ctx_train: 131072 },
    })),
  });

  function json(res: http.ServerResponse, code: number, payload: unknown): void {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  function streamEcho(res: http.ServerResponse, model: string, text: string): void {
    const id = `chatcmpl-llama-${Date.now()}`;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(chunk(id, model, { role: 'assistant', content: '' }, null));
    res.write(chunk(id, model, { content: 'Echo: ' }, null));
    res.write(chunk(id, model, { content: text }, null));
    res.write(chunk(id, model, {}, 'stop'));
    res.end('data: [DONE]\n\n');
  }

  function huggingFace(res: http.ServerResponse, url: URL): boolean {
    if (url.pathname === '/api/models') {
      const terms = (url.searchParams.get('search') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const limit = Number(url.searchParams.get('limit') ?? '20');
      const hits = repos.filter((repo) => terms.every((term) => repo.id.toLowerCase().includes(term))).sort((a, b) => b.downloads - a.downloads).slice(0, limit);
      json(res, 200, hits.map((repo) => ({ id: repo.id, downloads: repo.downloads })));
      return true;
    }
    const repo = url.pathname.startsWith('/api/models/') ? repos.find((candidate) => `/api/models/${candidate.id}` === decodeURIComponent(url.pathname)) : undefined;
    if (!repo) return false;
    const stem = repo.id.split('/')[1]!.replace(/-GGUF$/i, '');
    json(res, 200, { id: repo.id, gated: repo.gated ?? false, siblings: repo.files.map((file) => ({ rfilename: `${stem}-${file.name}.gguf`, size: file.size })) });
    return true;
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse, body: unknown): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://stub');
    const model = (body as { model?: unknown } | undefined)?.model;
    const huggingFacePath = url.pathname.startsWith('/api/');
    if (options.apiKey !== undefined && !huggingFacePath && !PUBLIC_PATHS.has(url.pathname) && presentedKey(req) !== options.apiKey) {
      json(res, 401, { error: { message: 'Invalid API Key', type: 'authentication_error', code: 401 } });
      return;
    }
    if (req.method === 'GET' && PUBLIC_PATHS.has(url.pathname)) {
      json(res, 200, { status: 'ok' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/models') {
      if (held) await held;
      json(res, 200, listing());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      json(res, 200, { object: 'list', data: [...entries.keys()].map((id) => ({ id, object: 'model', owned_by: 'llamacpp' })) });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/props') {
      const levels = (options.models ?? []).find((candidate) => candidate.id === url.searchParams.get('model'))?.effortLevels;
      json(res, 200, { chat_template: '', default_generation_settings: { n_ctx: 32768 }, ...(levels ? { chat_template_caps: { reasoning_effort_levels: levels } } : {}) });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/models/load' && typeof model === 'string') {
      const entry = entries.get(model);
      if (!entry) return json(res, 404, { error: { message: `model ${model} not found` } });
      Object.assign(entry, { state: 'loading', failed: false, since: Date.now() });
      json(res, 200, { success: true });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/models/unload' && typeof model === 'string') {
      const entry = entries.get(model);
      if (!entry) return json(res, 404, { error: { message: `model ${model} not found` } });
      // the router has no cancel endpoint: an unload of a download in progress drops it
      if (entry.state === 'downloading') entries.delete(model);
      else Object.assign(entry, { state: 'unloaded', failed: false });
      json(res, 200, { success: true });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/models' && typeof model === 'string') {
      const [repoId, quant] = model.split(':');
      const repo = repos.find((candidate) => candidate.id === repoId);
      const file = repo?.files.find((candidate) => candidate.name === quant);
      if (!repo || !file) return json(res, 404, { error: { message: `no file ${model} on Hugging Face` } });
      entries.set(model, { id: model, state: 'downloading', size: file.size, failsToLoad: false, failed: false, since: Date.now(), file: `${repoId}-${quant}.gguf` });
      json(res, 200, { success: true });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const params = body as { model?: string; messages?: { role: string; content: unknown }[] };
      streamEcho(res, params.model ?? '', lastUserText(params.messages ?? []));
      return;
    }
    if (req.method === 'GET' && huggingFace(res, url)) return;
    json(res, 404, { error: { message: `stub has no route ${req.method} ${url.pathname}` } });
  }

  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      if (down) {
        req.socket.destroy();
        return;
      }
      const raw = Buffer.concat(parts).toString('utf8');
      let body: unknown;
      try {
        body = raw === '' ? undefined : JSON.parse(raw) as unknown;
      } catch {
        json(res, 400, { error: { message: 'stub received a malformed JSON body' } });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://stub');
      requests.push({ method: req.method ?? '', path: `${url.pathname}${url.search}`, authorization: req.headers.authorization, body });
      // A throw here is outside any test's reach and would crash the worker.
      route(req, res, body).catch((err: unknown) => res.destroy(err instanceof Error ? err : new Error(String(err))));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    serverUrl: origin,
    huggingFaceUrl: origin,
    requests,
    state: (id) => {
      const entry = entries.get(id);
      return entry === undefined ? undefined : (status(entry)['value'] as string);
    },
    setDown: (next) => {
      down = next;
    },
    holdModels: () => {
      let release!: () => void;
      held = new Promise<void>((resolve) => (release = resolve));
      return () => {
        held = null;
        release();
      };
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
