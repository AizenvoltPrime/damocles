import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { BrokerAnswer } from '../../../shared/remote-user';
import { createFakePlatform, type FakePlatformInit } from '../../../__mocks__/fake-platform';
import { createFakeRemoteHost } from '../../../__mocks__/fake-remote-host';
import type { Platform } from '../../../platform/platform';
import { runPinnedTurn } from '../../client-snapshots';
import { installPlatform } from '../../platform-host';
import { PiRuntime } from '../pi-runtime';

const KEY = 'sk-ant-api03-fake';
const EXTRAS = [
  { id: 'claude-opus-5-6', reasoning: true },
  { id: 'claude-opus-5-6-budget', reasoning: true, compat: { forceAdaptiveThinking: false } },
  { id: 'claude-opus-5-6-adaptive', reasoning: true, compat: { forceAdaptiveThinking: true } },
  { id: 'claude-opus-5-6-switchable', reasoning: true, thinkingLevelMap: { off: 'off' } },
  { id: 'claude-opus-5-20260601', reasoning: true },
];
const NOT_REASONING = { id: 'claude-opus-5-6-plain' };
// a continued message thread leaves the earlier conversation out of the body, so the prefix shows only with threads off
const UNTHREADED = { id: 'claude-opus-5-6-unthreaded', reasoning: true, compat: { supportsMessageThreads: false } };
const ADAPTIVE = { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } };
const THOUGHT = [{ type: 'thinking', thinking: 'hm', signature: 'sig-1' }, { type: 'text', text: 'ok' }];
/** Anthropic's streamed answer of `UNTHREADED` with a signed thinking block. */
const THINKING_REPLY = [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: UNTHREADED.id, stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  ...THOUGHT.flatMap((content_block, index) => [{ type: 'content_block_start', index, content_block }, { type: 'content_block_stop', index }]),
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const LAB = { id: 'lab', digest: 'd'.repeat(64), name: 'lab', api: 'anthropic-messages', route: 'direct' as const, baseUrl: 'https://llm.example.com', headerNames: [], models: [{ id: 'claude-opus-5-6', reasoning: true }, { id: 'claude-opus-5', reasoning: true }] };

function daemonPlatform(init?: FakePlatformInit) {
  const host = createFakeRemoteHost(async (): Promise<BrokerAnswer> => ({ type: 'api_key', key: KEY }));
  host.set('clientAuth', 'client-a', { providers: { anthropic: { type: 'api_key', hasKey: true, flatFee: false } } });
  return { platform: { ...createFakePlatform(init), remote: host.remote }, host };
}

const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await PiRuntime.disposeInstance();
  installPlatform(createFakePlatform());
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

/**
 * A core whose models.json adds the models above, and each body and beta header pi's own Anthropic transport sends; every fetch is
 * answered here, a message by the next of `replies` and then by a 400, so none leaves the process.
 */
async function startCore(platform: Platform, replies: string[] = []) {
  const agentDir = tempDir('damocles-adaptive-agent-');
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { anthropic: { models: [...EXTRAS, NOT_REASONING, UNTHREADED] } } }));
  fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: KEY } }));
  const bodies: Array<Record<string, unknown>> = [];
  const betas: Array<string | null> = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!request.url.startsWith('https://api.anthropic.com/v1/messages')) return new Response('{}', { status: 400 });
    bodies.push(await request.json() as Record<string, unknown>);
    betas.push(request.headers.get('anthropic-beta'));
    const reply = replies.shift();
    return reply === undefined ? new Response('{}', { status: 400 }) : new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
  });
  installPlatform(platform);
  const runtime = PiRuntime.get(agentDir);
  await runtime.init();
  const inTurn = <T>(body: () => Promise<T>): Promise<T> => runPinnedTurn(platform.remote, 'p1', body);
  return { runtime, modelRuntime: runtime.modelRuntime!, bodies, betas, inTurn };
}

interface SentMessage {
  role: string;
  content: string | Array<Record<string, unknown>>;
  output_config?: { effort: string };
}

const messagesOf = (body: Record<string, unknown>): SentMessage[] => body['messages'] as SentMessage[];

/** The effort a body's reply runs at: its closing per-message effort, else the top-level one. */
function effortOf(body: Record<string, unknown>): string | undefined {
  return (messagesOf(body).at(-1)?.output_config ?? body['output_config'] as SentMessage['output_config'])?.effort;
}

/** What Anthropic compares of a body's messages with those a thinking block followed: no cache marker, and no effort entry, which pi moves. */
function comparedMessages(body: Record<string, unknown>): unknown[] {
  return messagesOf(body).filter((message) => message.output_config === undefined).map(({ role, content }) => ({
    role,
    content: (typeof content === 'string' ? [{ type: 'text', text: content }] : content).map(({ cache_control: _marker, ...block }) => block),
  }));
}

describe.each([
  ['this computer\'s core', (init?: FakePlatformInit): Platform => createFakePlatform(init)],
  ['a daemon\'s core', (init?: FakePlatformInit): Platform => daemonPlatform(init).platform],
])('the thinking %s asks a Claude model for', (_core, platform) => {
  async function sentBody(modelId: string): Promise<Record<string, unknown>> {
    const { modelRuntime, bodies } = await startCore(platform());
    const model = modelRuntime.getModel('anthropic', modelId)!;
    await modelRuntime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { apiKey: KEY, maxRetries: 0, reasoning: 'medium' } as never).result();
    expect(bodies).toHaveLength(1);
    return bodies[0]!;
  }

  it.each(['claude-opus-5-6', 'claude-opus-5-6-adaptive'])('sends %s adaptive thinking at the chat\'s effort', async (id) => {
    const body = await sentBody(id);
    expect(body['thinking']).toEqual(ADAPTIVE);
    expect(effortOf(body)).toBe('medium');
  }, 60_000);

  it.each(['claude-opus-5-6-budget', 'claude-haiku-4-5'])('sends %s a thinking budget and no effort', async (id) => {
    const body = await sentBody(id);
    expect(body['thinking']).toEqual({ type: 'enabled', display: 'summarized', budget_tokens: expect.any(Number) });
    expect(effortOf(body)).toBeUndefined();
  }, 60_000);

  it('sends a chat on an added claude-opus-5-6 whose tools and instructions changed as later messages, never as a new prompt or tool list', async () => {
    const { runtime, modelRuntime, bodies, betas, inTurn } = await startCore(platform(), [THINKING_REPLY]);
    const folder = await runtime.folder(tempDir('damocles-adaptive-ws-'));
    const tool = (name: string) => ({ name, label: name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }) }) as unknown as ToolDefinition;
    let mode = 'mode one';
    const session = await folder.createSubagentSession({
      cwd: folder.cwd, systemPrompt: 'probe', tools: ['first_tool', 'second_tool'], customTools: [tool('first_tool'), tool('second_tool')], store: { kind: 'memory' },
      extensionFactory: (pi) => { pi.on('before_agent_start', (event) => { event.systemPromptOptions.sections['mode'] = mode; }); },
      model: modelRuntime.getModel('anthropic', UNTHREADED.id)!, thinkingLevel: 'medium',
    });
    try {
      session.setActiveToolsByName(['first_tool']);
      await inTurn(() => session.prompt('hi'));
      mode = 'mode two';
      session.setActiveToolsByName(['first_tool', 'second_tool']);
      await inTurn(() => session.prompt('again'));
    } finally {
      folder.forgetSubagentSession(session);
    }
    expect(bodies).toHaveLength(2);
    const [first, second] = bodies as [Record<string, unknown>, Record<string, unknown>];
    expect(JSON.stringify(first['system'])).toContain('mode one');
    expect(JSON.stringify(first['tools'])).toContain('first_tool');
    expect(second['system']).toEqual(first['system']);
    expect(second['tools']).toEqual(first['tools']);
    const sent = comparedMessages(first);
    expect(comparedMessages(second).slice(0, sent.length)).toEqual(sent);
    expect(comparedMessages(second).slice(sent.length)).toEqual([
      { role: 'assistant', content: THOUGHT },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
      { role: 'system', content: [
        { type: 'text', text: expect.stringContaining('mode two') },
        { type: 'tool_addition', tool: { type: 'tool_definition', definition: expect.objectContaining({ name: 'second_tool' }) } },
      ] },
    ]);
    for (const [index, body] of bodies.entries()) {
      expect(body['thinking']).toEqual(ADAPTIVE);
      expect(effortOf(body)).toBe('medium');
      expect(betas[index]).toContain('thinking-binding-controls-2026-08-01');
    }
  }, 60_000);

  /** The bodies of a pi session started at `off`, and of the same session once switched on and off again. */
  async function sessionBodies(modelId: string) {
    const { runtime, modelRuntime, bodies, inTurn } = await startCore(platform());
    const folder = await runtime.folder(tempDir('damocles-adaptive-ws-'));
    const session = await folder.createSubagentSession({
      cwd: folder.cwd, systemPrompt: 'probe', tools: [], customTools: [], extensionFactory: () => {}, store: { kind: 'memory' },
      model: modelRuntime.getModel('anthropic', modelId)!, thinkingLevel: 'off',
    });
    try {
      await inTurn(() => session.prompt('hi'));
      session.setThinkingLevel('medium');
      session.setThinkingLevel('off');
      await inTurn(() => session.prompt('again'));
      return { bodies, level: session.thinkingLevel };
    } finally {
      folder.forgetSubagentSession(session);
    }
  }

  /** The body of a background sub-call that asks for `off`, on `modelId` picked as the Background model. */
  async function subCallBodies(modelId: string) {
    const { runtime, bodies, inTurn } = await startCore(platform({ settings: { user: { 'damocles.background.model': `anthropic/${modelId}` } } }));
    // a sub-call has no model until a folder is open
    await runtime.folder(tempDir('damocles-adaptive-ws-'));
    await inTurn(() => runtime.runStructuredCompletion({ systemPrompt: 's', userMessage: 'u', outputToolName: 'title', outputToolDescription: 'd', schema: { type: 'object', properties: {} }, purpose: 'session-title' }));
    return bodies;
  }

  const lowest = { thinking: ADAPTIVE, effort: 'low' };

  it('sends claude-opus-5-6, which cannot turn thinking off, adaptive thinking at the lowest effort from a session at off', async () => {
    const { bodies, level } = await sessionBodies('claude-opus-5-6');
    expect(bodies.map((body) => ({ thinking: body['thinking'], effort: effortOf(body) }))).toEqual([lowest, lowest]);
    expect(level).not.toBe('off');
  }, 60_000);

  it('sends claude-opus-5-6 adaptive thinking at the lowest effort from a sub-call at off', async () => {
    const bodies = await subCallBodies('claude-opus-5-6');
    expect(bodies.map((body) => ({ thinking: body['thinking'], effort: effortOf(body) }))).toEqual([lowest]);
  }, 60_000);

  it('sends an added model whose entry does not say it reasons neither thinking nor an effort', async () => {
    const [body, ...more] = await subCallBodies(NOT_REASONING.id);
    expect(more).toEqual([]);
    expect(body).not.toHaveProperty('thinking');
    expect(effortOf(body!)).toBeUndefined();
  }, 60_000);

  it.each(['claude-opus-5-20260601', 'claude-opus-5-6-switchable'])('sends %s, which can turn thinking off, no thinking from a session or a sub-call at off', async (id) => {
    const { bodies, level } = await sessionBodies(id);
    expect(bodies.map((body) => body['thinking'])).toEqual([{ type: 'disabled' }, { type: 'disabled' }]);
    expect(level).toBe('off');
    await PiRuntime.disposeInstance();
    expect((await subCallBodies(id)).map((body) => body['thinking'])).toEqual([{ type: 'disabled' }]);
  }, 60_000);

  it('lists an added model as always thinking exactly when every read of the runtime says it cannot turn thinking off', async () => {
    const { runtime, modelRuntime, inTurn } = await startCore(platform());
    await inTurn(async () => {
      const reads = {
        getModel: [modelRuntime.getModel('anthropic', 'claude-opus-5-6')!, modelRuntime.getModel('anthropic', 'claude-opus-5-20260601')!],
        getPhysicalModel: [modelRuntime.getPhysicalModel('anthropic', 'claude-opus-5-6')!, modelRuntime.getPhysicalModel('anthropic', 'claude-opus-5-20260601')!],
        getModels: modelRuntime.getModels('anthropic'),
        getAvailable: await modelRuntime.getAvailable('anthropic'),
        getAvailableSnapshot: modelRuntime.getAvailableSnapshot(),
      };
      const offOf = (id: string) => Object.fromEntries(Object.entries(reads).map(([read, models]) => [read, models.find((model) => model.id === id)!.thinkingLevelMap?.off]));
      expect(offOf('claude-opus-5-6')).toEqual({ getModel: null, getPhysicalModel: null, getModels: null, getAvailable: null, getAvailableSnapshot: null });
      expect(offOf('claude-opus-5-20260601')).toEqual({});
    });
    const alwaysOn = (id: string) => runtime.userModelInfos().find((info) => info.value === `anthropic/${id}`)!.thinkingAlwaysOn;
    expect(EXTRAS.map(({ id }) => [id, alwaysOn(id)])).toEqual([
      ['claude-opus-5-6', true], ['claude-opus-5-6-budget', true], ['claude-opus-5-6-adaptive', true], ['claude-opus-5-6-switchable', undefined], ['claude-opus-5-20260601', undefined],
    ]);
  }, 60_000);
});

it('lists a device\'s relayed model as always thinking on the daemon that runs it, and writes nothing into its definition or the model files', async () => {
  const { platform, host } = daemonPlatform();
  const { runtime, modelRuntime } = await startCore(platform);
  host.set('clientModels', 'client-a', { definitions: [LAB], builtinEntries: [], shown: {} });
  expect(runtime.relayedModelInfos(new Set()).map((info) => [info.value, info.unavailable, info.thinkingAlwaysOn])).toEqual([['lab/claude-opus-5-6', undefined, true], ['lab/claude-opus-5', undefined, undefined]]);
  expect(modelRuntime.getModel('lab', 'claude-opus-5-6')!.thinkingLevelMap).toEqual({ off: null });
  expect(LAB.models[0]).toEqual({ id: 'claude-opus-5-6', reasoning: true });
  const written = fs.readdirSync(runtime.agentDir).filter((name) => /^models\..*json$/.test(name)).map((name) => fs.readFileSync(path.join(runtime.agentDir, name), 'utf8')).join('\n');
  expect(written).toContain('claude-opus-5-6');
  expect(written).not.toMatch(/"off":\s*null/);
}, 60_000);
