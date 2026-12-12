import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeContext, type Model } from '@earendil-works/pi-ai';
import { REPO_ROOT } from '../../../../__mocks__/source-tree';
import { ROUTE_RULES, ROUTED_APIS, builtinRequestOf, builtinRoutedApi, confinedUrl, routedImageApi, routedRequestHeaders, routedSuffix, suffixOf } from '../route';

// The route rules are the one request each API's pi-ai stream makes; this reads pi-ai's and its SDKs' shipped files, and runs
// Google's stream, so an update that changes a stream's request, or makes it ignore a custom fetch, fails here.
const MODULES = join(REPO_ROOT, 'node_modules');
const read = (...path: string[]): Promise<string> => readFile(join(MODULES, ...path), 'utf8');
const api = (name: string): Promise<string> => read('@earendil-works', 'pi-ai', 'dist', 'api', `${name}.js`);

interface SentRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}

/** Runs pi-ai's Google stream for one model id with a fake fetch, and returns every request it sent. */
async function googleRequests(modelId: string, baseUrl: string): Promise<SentRequest[]> {
  const { stream } = await import('@earendil-works/pi-ai/api/google-generative-ai');
  const sent: SentRequest[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    sent.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers) });
    return new Response('data: {"candidates":[{"content":{"parts":[{"text":"hi"}],"role":"model"},"finishReason":"STOP"}]}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const model = {
    id: modelId,
    name: modelId,
    api: 'google-generative-ai',
    provider: 'mine',
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
  } as Model<'google-generative-ai'>;
  const result = await stream(model, normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }), { apiKey: 'dmr_token', fetch, maxRetries: 0 }).result();
  expect(result.stopReason, result.errorMessage).toBe('stop');
  return sent;
}

describe('routed APIs drift against pi-ai', () => {
  it('routes exactly the APIs whose stream sends through options.fetch, each with the one request it makes', () => {
    expect([...ROUTED_APIS].sort()).toEqual(['anthropic-messages', 'google-generative-ai', 'mistral-conversations', 'openai-completions', 'openai-responses', 'openrouter-chat-images', 'openrouter-images', 'pi-messages']);
    const fixed = Object.fromEntries([...ROUTED_APIS].flatMap((name) => {
      const request = builtinRequestOf(name);
      return request === undefined ? [] : [[name, request]];
    }));
    expect(fixed).toEqual({
      'openai-completions': '/chat/completions',
      'openai-responses': '/responses',
      'anthropic-messages': '/v1/messages?beta=true',
      'mistral-conversations': '/v1/chat/completions',
      'pi-messages': '/messages',
      'openrouter-chat-images': '/chat/completions',
      'openrouter-images': '/images',
    });
    expect(Object.fromEntries(Object.entries(ROUTE_RULES).filter(([, rule]) => rule.query !== undefined).map(([name, rule]) => [name, rule.query]))).toEqual({
      'anthropic-messages': 'beta=true',
      'google-generative-ai': 'alt=sse',
    });
    // a built-in gateway route relays no model list, so it takes no API whose request names the model
    expect([...ROUTED_APIS].filter(builtinRoutedApi).sort()).toEqual(['anthropic-messages', 'mistral-conversations', 'openai-completions', 'openai-responses', 'openrouter-chat-images', 'openrouter-images', 'pi-messages']);
    expect([...ROUTED_APIS].filter(routedImageApi).sort()).toEqual(['openrouter-chat-images', 'openrouter-images']);
  });

  it('finds each routed stream taking the custom fetch', async () => {
    for (const name of [...ROUTED_APIS].filter((name) => !routedImageApi(name))) expect(await api(name)).toContain('options?.fetch');
  });

  it('finds OpenRouter\'s image APIs posting once to their path below the model\'s address, through the custom fetch, with the key as a bearer', async () => {
    expect(await api('openrouter-chat-images')).toContain('const url = new URL("chat/completions", `${model.baseUrl.replace(/\\/+$/u, "")}/`);');
    expect(await api('openrouter-images')).toContain('const url = new URL("images", `${model.baseUrl.replace(/\\/+$/u, "")}/`);');
    for (const name of ['openrouter-chat-images', 'openrouter-images']) expect((await api(name)).match(/postJsonRequest\(/g)).toHaveLength(1);
    const json = await api('json-request');
    expect(json).toContain('const requestFetch = options.fetch ?? globalThis.fetch;');
    expect(json.match(/requestFetch\(/g)).toHaveLength(1);
    expect(json).toContain('method: "POST",');
    expect(json).toContain('{ authorization: `Bearer ${apiKey}`, "content-type": "application/json" }');
  });

  it('finds the OpenAI SDK calls and the paths they post to', async () => {
    const completions = await api('openai-completions');
    expect(completions).toContain('client.chat.completions.create(');
    expect([...completions.matchAll(/client\.[a-zA-Z.]+\(/g)].map((match) => match[0])).toEqual(['client.chat.completions.create(']);
    expect(await read('openai', 'resources', 'chat', 'completions', 'completions.js')).toMatch(/this\._client\s*\.post\('\/chat\/completions'/);
    const responses = await api('openai-responses');
    expect([...responses.matchAll(/client\.[a-zA-Z.]+\(/g)].map((match) => match[0])).toEqual(['client.responses.create(']);
    expect(await read('openai', 'resources', 'responses', 'responses.js')).toContain("this._client.post('/responses'");
  });

  it('finds the Anthropic SDK\'s beta messages call and its path', async () => {
    const messages = await api('anthropic-messages');
    const calls = new Set([...messages.matchAll(/client\.[a-zA-Z.]+\(/g)].map((match) => match[0]));
    expect([...calls].sort()).toEqual(['client.beta.messages.create(', 'client.withOptions(']);
    expect(await read('@anthropic-ai', 'sdk', 'resources', 'beta', 'messages', 'messages.js')).toContain("this._client.post('/v1/messages?beta=true'");
  });

  it('finds the paths Mistral\'s and pi\'s own streams compose', async () => {
    expect(await api('mistral-conversations')).toContain('new URL("v1/chat/completions", baseUrl)');
    expect(await api('pi-messages')).toContain('new URL(`${model.baseUrl.replace(/\\/+$/u, "")}/messages`)');
  });

  it('finds Google\'s stream making one SDK call with continuation off, and the SDK composing its path from the model id', async () => {
    const google = await api('google-generative-ai');
    expect(google).toContain('createClient(model, apiKey, options?.headers, options?.identity, options?.fetch)');
    expect(google).toContain('const httpOptions = { fetch: fetch ?? globalThis.fetch };');
    expect(google).toContain('httpOptions.apiVersion = ""');
    expect(google).toContain('automaticContinuation: false,');
    expect([...google.matchAll(/client\.[a-zA-Z.]+\(/g)].map((match) => match[0])).toEqual(['client.models.generateContentStream(']);
    const sdk = await read('@google', 'genai', 'dist', 'node', 'index.mjs');
    expect(sdk).toContain("path = formatMap('{model}:streamGenerateContent?alt=sse', body['_url']);");
    expect(sdk).toContain("if (model.startsWith('models/') || model.startsWith('tunedModels/')) {");
    expect(sdk).toContain("if (model.includes('..') || model.includes('?') || model.includes('&')) {");
    expect(sdk).toContain("const GOOGLE_API_KEY_HEADER = 'x-goog-api-key';");
  });

  it('runs Google\'s stream: one POST to the model\'s suffix with the key in x-goog-api-key, which the rule takes', async () => {
    const baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    for (const id of ['gemini-2.5-pro', 'gemini-3.1-flash-lite', 'gemma-4-31b-it']) {
      const sent = await googleRequests(id, baseUrl);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.method).toBe('POST');
      expect(sent[0]!.url).toBe(`${baseUrl}/models/${id}:streamGenerateContent?alt=sse`);
      expect(sent[0]!.headers['x-goog-api-key']).toBe('dmr_token');
      expect(sent[0]!.headers['authorization']).toBeUndefined();
      expect(new URL(sent[0]!.url).searchParams.has('key')).toBe(false);
      const suffix = suffixOf(baseUrl, new URL(sent[0]!.url))!;
      expect(confinedUrl(baseUrl, suffix, 'google-generative-ai')?.href).toBe(sent[0]!.url);
      expect(routedSuffix('google-generative-ai', suffix, [id])).toBe(true);
      expect(routedRequestHeaders('google-generative-ai', new Headers(sent[0]!.headers))).toContainEqual(['x-goog-api-key', 'dmr_token']);
    }
  });

  it('runs Google\'s stream with an id the SDK keeps as a resource name, which the rule refuses rather than reads as another model', async () => {
    const baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    const tuned = await googleRequests('tunedModels/t1', baseUrl);
    expect(tuned[0]!.url).toBe(`${baseUrl}/tunedModels/t1:streamGenerateContent?alt=sse`);
    const prefixed = await googleRequests('models/gemini-2.5-pro', baseUrl);
    expect(prefixed[0]!.url).toBe(`${baseUrl}/models/gemini-2.5-pro:streamGenerateContent?alt=sse`);
    expect(routedSuffix('google-generative-ai', '/tunedModels/t1:streamGenerateContent?alt=sse', ['tunedModels/t1'])).toBe(false);
    expect(routedSuffix('google-generative-ai', '/models/gemini-2.5-pro:streamGenerateContent?alt=sse', ['models/gemini-2.5-pro'])).toBe(false);
  });

  it('leaves out Bedrock\'s stream, which never uses a custom fetch, and Vertex\'s, whose sign-in fetches tokens outside it', async () => {
    // pi-ai 1.10.0 reads a custom fetch only to refuse it (#12746)
    const rejection = /if \(options\.fetch && options\.fetch !== globalThis\.fetch\) \{\s*throw new Error\("Custom fetch is not supported by the Amazon Bedrock adapter"\);/;
    const bedrock = await api('bedrock-converse-stream');
    expect(bedrock).toMatch(rejection);
    expect(bedrock.replace(rejection, '')).not.toMatch(/options\??\.fetch/);
    expect(ROUTED_APIS.has('bedrock-converse-stream')).toBe(false);
    expect(ROUTED_APIS.has('google-vertex')).toBe(false);
  });
});
