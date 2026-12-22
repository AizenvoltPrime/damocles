import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LogSink } from '../../../platform/log-sink';
import { installLogSink } from '../../logger';
import type { CopilotBillingDeps } from '../copilot-billing-deps';
import { copilotModelApi } from '../copilot-model-api';

const TOKEN = 'tid=SECRET;exp=1;proxy-ep=proxy.business.githubcopilot.com';
const BASE = 'https://api.business.githubcopilot.com';

const lines: string[] = [];
beforeEach(() => {
  lines.length = 0;
  installLogSink({ appendLine: (line: string) => lines.push(line), show: () => {} } as unknown as LogSink);
});
afterEach(() => installLogSink(undefined as unknown as LogSink));

type Runtime = Parameters<typeof copilotModelApi>[0];
type Auth = { apiKey?: string; baseUrl?: string };

/** pi's auth resolution, answering `auth` for GitHub Copilot alone. */
const signedIn = (auth: Auth | null = { apiKey: TOKEN, baseUrl: BASE }): Runtime =>
  ({ getAuth: async (provider: unknown) => (provider === 'github-copilot' && auth ? { auth, source: 'OAuth' } : undefined) }) as unknown as Runtime;

/** Copilot's `/models`, recording each request. */
function copilot(answer: () => Response | Promise<Response>) {
  const asked: { url: string; headers: Record<string, string> }[] = [];
  const deps: CopilotBillingDeps = {
    now: () => 0,
    fetch: async (input, init) => {
      asked.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers)) });
      return answer();
    },
  };
  return { asked, deps };
}

const listing = (...data: unknown[]) => copilot(() => new Response(JSON.stringify({ data })));

describe('the API GitHub Copilot serves a model through', () => {
  it.each([
    [['/responses'], 'openai-responses'],
    [['/chat/completions', 'ws:/responses', '/responses'], 'openai-responses'],
    [['/v1/messages', '/responses'], 'openai-responses'],
    [['/chat/completions', '/v1/messages'], 'anthropic-messages'],
    [['/chat/completions'], 'openai-completions'],
  ])('reads %j as %s, as GitHub\'s VS Code client does', async (endpoints, api) => {
    const { deps } = listing({ id: 'other', supported_endpoints: ['/embeddings'] }, { id: 'new-model', supported_endpoints: endpoints });
    expect(await copilotModelApi(signedIn(), 'new-model', deps)).toBe(api);
    expect(lines).toEqual([]);
  });

  it('asks the model list of the address pi resolved for the account, with its token and pi\'s client identity', async () => {
    const { asked, deps } = listing();
    await copilotModelApi(signedIn({ apiKey: TOKEN, baseUrl: `${BASE}/` }), 'new-model', deps);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe(`${BASE}/models`);
    expect(asked[0]!.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'copilot-integration-id': 'vscode-chat', 'x-github-api-version': '2026-06-01' });
  });

  it.each([
    ['lists no such model', listing({ id: 'other', supported_endpoints: ['/responses'] })],
    ['lists the model without endpoints', listing({ id: 'new-model' })],
    ['lists endpoints of another shape', listing({ id: 'new-model', supported_endpoints: '/responses' })],
    ['lists none pi has a chat API for', listing({ id: 'new-model', supported_endpoints: ['ws:/responses', '/embeddings', 7] })],
    ['answers no list', copilot(() => new Response(JSON.stringify({ message: 'no' })))],
    ['answers an error', copilot(() => new Response('denied SECRET', { status: 403 }))],
    ['answers no JSON', copilot(() => new Response('<html>SECRET'))],
    ['answers past the bound', copilot(() => new Response(JSON.stringify({ data: [{ id: 'new-model', supported_endpoints: ['/responses'], padding: 'x'.repeat(5 * 1024 * 1024) }] })))],
    ['cannot be reached', copilot(() => Promise.reject(new Error(`Bearer ${TOKEN}`)))],
  ])('is unknown when Copilot %s, and no token or body is logged', async (_what, { deps, asked }) => {
    expect(await copilotModelApi(signedIn(), 'new-model', deps)).toBeUndefined();
    expect(asked).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('SECRET');
  });

  it.each([
    ['no credential', signedIn(null)],
    ['a token of the environment, which names no account address', signedIn({ apiKey: TOKEN })],
    ['a token no header may carry', signedIn({ apiKey: 'SECRET\nX-Injected: 1', baseUrl: BASE })],
    ['a refresh that fails', { getAuth: () => Promise.reject(new Error('401: SECRET')) } as unknown as Runtime],
  ])('asks nothing with %s', async (_what, runtime) => {
    const { asked, deps } = listing({ id: 'new-model', supported_endpoints: ['/responses'] });
    expect(await copilotModelApi(runtime, 'new-model', deps)).toBeUndefined();
    expect(asked).toEqual([]);
    expect(lines.join('\n')).not.toContain('SECRET');
  });

  it('is unknown once the time runs out, in the token refresh as in the request', async () => {
    const untilAborted = (signal: AbortSignal | null | undefined) => new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error)));
    const slow: CopilotBillingDeps = { now: () => 0, fetch: (_input, init) => untilAborted(init?.signal) };
    expect(await copilotModelApi(signedIn(), 'new-model', slow, 20)).toBeUndefined();
    const refreshing = { getAuth: (_provider: string, options: { signal: AbortSignal }) => untilAborted(options.signal) } as unknown as Runtime;
    expect(await copilotModelApi(refreshing, 'new-model', slow, 20)).toBeUndefined();
  });
});
