import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  url: string;
  host: string | undefined;
  /** The Authorization header, which carries the API key the caller used. */
  authorization: string | undefined;
  body: unknown;
}

export interface StubToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface StubReply {
  chunks: string[];
  /** Streamed after the text as `delta.tool_calls` (ids `call_<n>`), ending the reply with finish_reason 'tool_calls'. */
  toolCalls?: StubToolCall[];
  /** When set, the stub sends the first chunk and waits for this promise before sending the rest. */
  holdAfterFirst?: Promise<void>;
  /** Each hold waits before the chunk at index `before` is sent; `sent` resolves once every chunk before it went out. */
  holds?: { before: number; until: Promise<void>; sent?: () => void }[];
}

export interface OpenAIStub {
  /** Base URL including `/v1`, for the models.json provider entry. */
  readonly baseUrl: string;
  readonly port: number;
  readonly requests: RecordedRequest[];
  /** Replies consumed in order by the agent's turns; a sub-call, or a turn with none left, gets the echo of its last user text. */
  readonly replies: StubReply[];
  /** Replies consumed in order by the sub-calls whose one output tool has the key's name; others get the echo. */
  readonly subCallReplies: Map<string, StubReply[]>;
  /** Asked first for each agent turn's reply, with its request; undefined falls back to `replies`. Answers concurrent agents by content. */
  route: ((request: RecordedRequest) => StubReply | undefined) | undefined;
  close(): Promise<void>;
}

export const STUB_MODEL_ID = 'gpt-6-luna';

/** The one image `POST <base>/images` answers, a 1 by 1 PNG, as OpenRouter's image API returns it. */
export const STUB_IMAGE_PNG: Buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
/** The USD cost each image answer reports in `usage.cost`, which GenerateImage records as billed. Nothing is billed anywhere. */
export const STUB_IMAGE_COST = 0.06;

/** A model `GET /v1/models` lists; `capabilities` set answers Ollama's `POST /api/show` for it. */
export interface StubListedModel {
  id: string;
  contextLength?: number;
  /** Ollama capability names, such as `completion`, `tools`, `vision`, `thinking`. */
  capabilities?: string[];
}

export interface OpenAIStubOptions {
  tls?: { cert: string; key: string };
  hostName?: string;
  listenAddress?: string;
  /** What `GET /v1/models` lists; defaults to the stub model alone. */
  models?: StubListedModel[];
  /** Every request without `Authorization: Bearer <requireKey>` gets a 401; unset, the server is keyless. */
  requireKey?: string;
}

/** A reply that only calls the tool `name` with `args`. */
export const call = (name: string, args: Record<string, unknown>): StubReply => ({ chunks: [], toolCalls: [{ name, arguments: args }] });

function chunk(id: string, delta: Record<string, unknown>, finishReason: string | null): string {
  const payload = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: STUB_MODEL_ID,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

let toolCallCount = 0;

async function streamReply(res: http.ServerResponse, reply: StubReply, includeUsage: boolean): Promise<void> {
  const id = `chatcmpl-stub-${Date.now()}`;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write(chunk(id, { role: 'assistant', content: '' }, null));
  const [first, ...rest] = reply.chunks;
  if (first !== undefined) res.write(chunk(id, { content: first }, null));
  if (reply.holdAfterFirst) await reply.holdAfterFirst;
  for (const [offset, text] of rest.entries()) {
    const hold = reply.holds?.find((candidate) => candidate.before === offset + 1);
    if (hold) {
      hold.sent?.();
      await hold.until;
    }
    res.write(chunk(id, { content: text }, null));
  }
  const toolCalls = reply.toolCalls ?? [];
  toolCalls.forEach((call, index) => {
    const toolCall = { index, id: `call_${++toolCallCount}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } };
    res.write(chunk(id, { tool_calls: [toolCall] }, null));
  });
  res.write(chunk(id, {}, toolCalls.length > 0 ? 'tool_calls' : 'stop'));
  if (includeUsage) {
    const usage = { prompt_tokens: 12, completion_tokens: reply.chunks.length, total_tokens: 12 + reply.chunks.length };
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: STUB_MODEL_ID, choices: [], usage })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

interface ChatMessage {
  role: string;
  content: string | { type: string; text?: string }[] | null;
}

function lastUserText(messages: ChatMessage[]): string {
  const user = [...messages].reverse().find((m) => m.role === 'user');
  if (!user?.content) return '';
  if (typeof user.content === 'string') return user.content;
  return user.content.map((part) => part.text ?? '').join('');
}

/** An OpenAI chat-completions endpoint on loopback, over HTTP or, given a certificate, HTTPS. */
export async function startOpenAIStub(options: OpenAIStubOptions = {}): Promise<OpenAIStub> {
  const listed = options.models ?? [{ id: STUB_MODEL_ID }];
  const requests: RecordedRequest[] = [];
  const replies: StubReply[] = [];
  const subCallReplies = new Map<string, StubReply[]>();
  let route: OpenAIStub['route'];

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(parts).toString('utf8');
      let body: unknown = raw;
      let malformed = false;
      if (raw && req.headers['content-type']?.includes('json')) {
        try {
          body = JSON.parse(raw) as unknown;
        } catch {
          malformed = true;
        }
      }
      const recorded: RecordedRequest = { method: req.method ?? '', url: req.url ?? '', host: req.headers.host, authorization: req.headers.authorization, body };
      requests.push(recorded);
      // A throw here is outside any test's reach and would crash the worker.
      if (malformed) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stub received a malformed JSON body' } }));
        return;
      }
      if (options.requireKey !== undefined && req.headers.authorization !== `Bearer ${options.requireKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stub requires its key' } }));
        return;
      }
      // LM Studio's native listing, which reports context lengths and no capabilities.
      if (req.method === 'GET' && req.url === '/api/v0/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: listed.map((m) => ({ id: m.id, object: 'model', type: 'llm', state: 'not-loaded', max_context_length: m.contextLength ?? 32768 })) }));
        return;
      }
      if (req.method === 'GET' && req.url?.replace(/\?.*$/, '').endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: listed.map((m) => ({ id: m.id, object: 'model', owned_by: 'stub' })) }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/show') {
        // Ollama's own clients send this body without a JSON content type.
        let show = body as { model?: string };
        if (typeof body === 'string') {
          try {
            show = JSON.parse(body) as { model?: string };
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'stub received a malformed /api/show body' }));
            return;
          }
        }
        const asked = show.model;
        const model = listed.find((m) => m.id === asked);
        res.writeHead(model ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(model
          ? { model_info: { 'general.architecture': 'stub', 'stub.context_length': model.contextLength ?? 32768 }, ...(model.capabilities ? { capabilities: model.capabilities } : {}) }
          : { error: `model '${asked}' not found` }));
        return;
      }
      // OpenRouter's image API, which a provider-level `openrouter` baseUrl at `<origin>/api/v1` sends here
      if (req.method === 'POST' && req.url?.endsWith('/images')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: STUB_IMAGE_PNG.toString('base64'), media_type: 'image/png' }], usage: { prompt_tokens: 12, completion_tokens: 1290, cost: STUB_IMAGE_COST } }));
        return;
      }
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `stub has no route ${req.method} ${req.url}` } }));
        return;
      }
      const params = body as { stream?: boolean; stream_options?: { include_usage?: boolean }; messages?: ChatMessage[]; tools?: { function?: { name?: string } }[] };
      if (!params.stream) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stub serves streamed completions only' } }));
        return;
      }
      // A sub-call (runStructuredCompletion: the title, memory extraction) offers only its output tool and fires on its own timers.
      const subCall = params.tools?.length === 1;
      const outputTool = subCall ? params.tools?.[0]?.function?.name : undefined;
      const reply = (subCall ? (outputTool === undefined ? undefined : subCallReplies.get(outputTool)?.shift()) : route?.(recorded) ?? replies.shift()) ?? { chunks: ['Echo: ', lastUserText(params.messages ?? [])] };
      streamReply(res, reply, params.stream_options?.include_usage === true).catch((err: unknown) => {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      });
    });
  };

  const server = options.tls ? https.createServer({ cert: options.tls.cert, key: options.tls.key }, handler) : http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, options.listenAddress ?? '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const scheme = options.tls ? 'https' : 'http';
  const host = options.hostName ?? '127.0.0.1';
  return {
    baseUrl: `${scheme}://${host}:${port}/v1`,
    port,
    requests,
    replies,
    subCallReplies,
    get route() { return route; },
    set route(next) { route = next; },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Chat requests only; pi may issue other calls the stub answers with 404. */
export function chatRequests(stub: OpenAIStub): RecordedRequest[] {
  return stub.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/chat/completions'));
}

/** A sub-call (the title, memory extraction) offers only its output tool, as the stub's routing assumes. */
export const isSubCall = (request: RecordedRequest): boolean => (request.body as { tools?: unknown[] }).tools?.length === 1;

/** The agent's own turns; sub-calls fire on their own timers (memory consolidation starts 5 to 30 s after launch). */
export const agentRequests = (stub: OpenAIStub): RecordedRequest[] => chatRequests(stub).filter((request) => !isSubCall(request));

/** The last request that carried a tool result back to the model; title generation and other sub-calls carry none. */
export function lastToolResultRequest(stub: OpenAIStub): string {
  const bodies = chatRequests(stub).map((r) => JSON.stringify(r.body)).filter((body) => body.includes('"role":"tool"'));
  const last = bodies.at(-1);
  if (last === undefined) throw new Error('no chat request carried a tool result');
  return last;
}

/** The text of the last tool result the agent's turns carried back to the model. */
export function lastToolResult(stub: OpenAIStub): string {
  for (const request of [...agentRequests(stub)].reverse()) {
    const tool = [...((request.body as { messages?: ChatMessage[] }).messages ?? [])].reverse().find((message) => message.role === 'tool');
    if (tool === undefined) continue;
    return typeof tool.content === 'string' ? tool.content : (tool.content ?? []).map((part) => part.text ?? '').join('');
  }
  throw new Error('no agent request carried a tool result');
}
