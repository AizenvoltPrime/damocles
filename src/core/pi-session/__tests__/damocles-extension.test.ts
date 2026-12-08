import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import * as path from 'node:path';
import { createDamoclesExtensionFactory, type CheckpointRegistryReader, type PanelRegistryReader } from '../damocles-extension';
import { FolderRuntime } from '../folder-runtime';
import { initPiLoader, type PiCodingAgentModule } from '../pi-loader';
import { McpClientManager } from '../mcp/mcp-client-manager';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { CheckpointService, type CheckpointProducer, type CheckpointTreeReader } from '../checkpoint-service';
import type { PanelGateContext } from '../permission-gate';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { ShellCancelStore } from '../tools/shell-cancel-registry';
import * as piMcp from '@earendil-works/pi-mcp';
import { clearGateDetails, recordControlFileBlock, recordHookInput, withGateDetails } from '../gate-details';
import { CONTROL_FILE_BLOCK_DETAIL_KEY, HOOK_INPUT_DETAIL_KEY } from '../../../shared/types/session';

// the gate's control-file check reads pi's bin folder from pi
beforeAll(async () => {
  await initPiLoader();
});

/** Trust and watchers for the folder runtimes built here; trusted by default, as the host is. */
const testPlatform = createFakePlatform();

type Handlers = Record<string, (event: unknown, ctx: unknown) => unknown>;

/** Every `on` stub in this file hands back a real unsubscribe that drops the handler it just recorded,
 *  as pi's does. A no-op stub would leave the retirement assertions unable to fail. */
function fakePi(handlers: Handlers): unknown {
  return { on: (event: string, handler: (e: unknown, c: unknown) => unknown) => recordHandler(handlers, event, handler) };
}

/** Record one handler per event and return its unsubscribe. */
function recordHandler(handlers: Handlers, event: string, handler: (e: unknown, c: unknown) => unknown): () => void {
  handlers[event] = handler;
  return () => {
    if (handlers[event] === handler) delete handlers[event];
  };
}

/** Record a handler in registration order and return its unsubscribe. */
function pushHandler(
  ordered: Record<string, Array<(e: unknown, c: unknown) => unknown>>,
  event: string,
  handler: (e: unknown, c: unknown) => unknown,
): () => void {
  (ordered[event] ??= []).push(handler);
  return () => {
    const list = ordered[event];
    if (!list) return;
    const index = list.indexOf(handler);
    if (index !== -1) list.splice(index, 1);
  };
}

/**
 * A pi stub that records EVERY handler per event in registration order and emits them sequentially —
 * mirroring the real `ExtensionRunner.emit` (await each handler in order). `appendEntry` is a no-op
 * sink for the checkpoint hook's persistence call.
 */
function fakePiMulti(): { pi: unknown; emit: (event: string, e: unknown, ctx: unknown) => Promise<void> } {
  const ordered: Record<string, Array<(e: unknown, c: unknown) => unknown>> = {};
  const pi = {
    on: (event: string, handler: (e: unknown, c: unknown) => unknown) => pushHandler(ordered, event, handler),
    appendEntry: () => undefined,
  };
  const emit = async (event: string, e: unknown, ctx: unknown): Promise<void> => {
    for (const handler of ordered[event] ?? []) await handler(e, ctx);
  };
  return { pi, emit };
}

/** A pi stub keeping every handler per event; `run` awaits each in registration order, as pi does, and returns their results. */
function fakePiAll(): { pi: unknown; run: (event: string, e: unknown, ctx: unknown) => Promise<unknown[]> } {
  const ordered: Record<string, Array<(e: unknown, c: unknown) => unknown>> = {};
  const pi = { on: (event: string, handler: (e: unknown, c: unknown) => unknown) => pushHandler(ordered, event, handler) };
  const run = async (event: string, e: unknown, ctx: unknown): Promise<unknown[]> => {
    const results: unknown[] = [];
    for (const handler of ordered[event] ?? []) results.push(await handler(e, ctx));
    return results;
  };
  return { pi, run };
}

function ctxFor(sessionId: string): unknown {
  return { sessionManager: { getSessionId: () => sessionId, buildSessionProjection: () => ({ messages: [] }), getBranch: () => [] }, signal: undefined };
}

function panel(evaluate: 'allow' | 'deny', plan = false): PanelGateContext {
  return {
    permissionHandler: {
      matchRule: vi.fn(async () => null),
      decide: vi.fn(() => evaluate),
      canUseTool: vi.fn(async () => ({ behavior: 'allow', updatedInput: {} })),
      sessionCwd: () => path.resolve('/repo'),
    } as unknown as PanelGateContext['permissionHandler'],
    isPlanMode: () => plan,
    shellCancel: new ShellCancelStore().forContext(() => undefined),
    budgetStopRequested: () => false,
    getSessionModel: () => 'claude-opus-4-8',
    memoryWorkspace: () => '/repo',
    getSystemPromptEnv: () => ({
      cwd: '/repo',
      model: 'claude-opus-4-8',
      isGitRepo: true,
      platform: 'linux',
      shell: 'bash',
      osVersion: 'Linux test',
      compassEnabled: false,
      thinkingDisabled: false,
    }),
    getPlanFilePath: () => '/home/.damocles/plans/plan-test.md',
    postMessage: () => undefined,
    showGateDetails: () => undefined,
  };
}

const readEvent = { type: 'tool_call', toolName: 'read', toolCallId: 't', input: {} };

/** A `PanelRegistryReader` over a map (or empty). `values()` exists for the ToolSearch inventory
 *  scope, which has no session id to route by. */
function reader(panels?: Map<string, PanelGateContext>): PanelRegistryReader {
  return { get: (id) => panels?.get(id), values: () => panels?.values() ?? [] };
}

/** No session has a checkpoint engine, so the checkpoint hooks route nowhere. */
function noCheckpoints(): CheckpointRegistryReader {
  return { get: () => undefined };
}

/** The handler the extension registered for `event`, failing loudly if it registered none. */
function handler(handlers: Handlers, event: string): (e: unknown, ctx: unknown) => unknown {
  const found = handlers[event];
  if (!found) throw new Error(`extension registered no '${event}' handler`);
  return found;
}

/** A reader that answers with one panel regardless of session id. */
function readerOf(panel: PanelGateContext): PanelRegistryReader {
  return { get: () => panel, values: () => [panel] };
}

describe('createDamoclesExtensionFactory (US-004 routing)', () => {
  it('routes a tool_call to the panel that owns the session id', async () => {
    const handlers: Handlers = {};
    const panelA = panel('allow');
    const panelB = panel('deny');
    const registry = new Map<string, PanelGateContext>([['A', panelA], ['B', panelB]]);
    createDamoclesExtensionFactory(reader(registry), noCheckpoints())(fakePi(handlers) as never);

    expect(await handler(handlers, 'tool_call')(readEvent, ctxFor('A'))).toBeUndefined();
    expect(panelA.permissionHandler.decide).toHaveBeenCalledTimes(1);
    expect(panelB.permissionHandler.decide).not.toHaveBeenCalled();

    const blocked = (await handler(handlers, 'tool_call')(readEvent, ctxFor('B'))) as { block?: boolean } | undefined;
    expect(blocked?.block).toBe(true);
  });

  it('drops the cancel entry of a shell call that ends without executing, as when another extension blocks it', async () => {
    const handlers: Handlers = {};
    const store = new ShellCancelStore();
    const owner = { ...panel('allow'), shellCancel: store.forContext(() => undefined) };
    const admit = vi.spyOn(owner.shellCancel, 'admit');
    createDamoclesExtensionFactory(reader(new Map([['A', owner]])), noCheckpoints())(fakePi(handlers) as never);

    expect(await handler(handlers, 'tool_call')({ type: 'tool_call', toolName: 'bash', toolCallId: 'b1', input: { command: 'make' } }, ctxFor('A'))).toBeUndefined();
    expect(admit).toHaveLastReturnedWith(expect.any(AbortSignal));
    handler(handlers, 'tool_execution_end')({ type: 'tool_execution_end', toolCallId: 'b1', toolName: 'bash', result: { content: [] }, isError: true }, ctxFor('A'));

    expect(store.cancel('b1')).toBe(false);
  });

  it('blocks even a read when no panel is registered for the session', async () => {
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(reader(), noCheckpoints())(fakePi(handlers) as never);
    expect(await handler(handlers, 'tool_call')(readEvent, ctxFor('missing'))).toMatchObject({ block: true });
  });

  it('writes the Damocles system prompt into the event options (replacing pi boilerplate), with plan instruction only in plan mode', async () => {
    const { pi, run } = fakePiAll();
    const planning = new Map<string, PanelGateContext>([['A', panel('allow', true)], ['B', panel('allow', false)]]);
    createDamoclesExtensionFactory(reader(planning), noCheckpoints())(pi as never);

    // `sections` and `selectedTools` mirror pi's normalized options, which always supply both; the
    // handler rewrites the first in place and reads the second.
    const eventFor = (): { systemPromptOptions: { customPrompt?: string; sections: Record<string, string> } } => ({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'hi',
      systemPrompt: 'PI BASE',
      systemPromptOptions: { cwd: '/repo', selectedTools: ['read', 'bash', 'edit', 'write'], sections: {} },
    }) as never;

    const planEvent = eventFor();
    const inPlan = await run('before_agent_start', planEvent, ctxFor('A'));
    // A returned `systemPrompt` would set pi's `forceSystemPrompt` and drop every section.
    for (const result of inPlan) expect(result ?? {}).not.toHaveProperty('systemPrompt');
    expect(planEvent.systemPromptOptions.customPrompt).not.toContain('operating inside pi');
    expect(planEvent.systemPromptOptions.customPrompt).not.toContain('PI BASE');
    expect(planEvent.systemPromptOptions.customPrompt).toContain('AI coding agent');
    expect(planEvent.systemPromptOptions.sections['damocles_plan_mode']).toContain('Plan mode is active');

    const plainEvent = eventFor();
    await run('before_agent_start', plainEvent, ctxFor('B'));
    expect(plainEvent.systemPromptOptions.customPrompt).toContain('AI coding agent');
    expect('damocles_plan_mode' in plainEvent.systemPromptOptions.sections).toBe(false);

    const missingEvent = eventFor();
    expect(await run('before_agent_start', missingEvent, ctxFor('missing'))).toEqual([undefined, undefined, undefined, undefined]);
    expect(missingEvent.systemPromptOptions.customPrompt).toBeUndefined();
  });

  it('tells the model at a prompt start that plan mode ended when the last statement it read is a stale notice', async () => {
    // Plan mode was entered mid-run (notice) and left before this prompt, so no section patch corrects it.
    const { pi, run } = fakePiAll();
    createDamoclesExtensionFactory(readerOf(panel('allow', false)), noCheckpoints())(pi as never);
    const history = [
      { role: 'system', content: '', sections: { preamble: 'p' } },
      { role: 'user', content: [] },
      { role: 'custom', customType: 'damocles-plan-mode-change', content: 'x', display: false, details: { planMode: true } },
    ];
    const ctx = { sessionManager: { getSessionId: () => 'A', buildSessionProjection: () => ({ messages: history }), getBranch: () => [] }, signal: undefined };
    const eventFor = () => ({ type: 'before_agent_start', messageType: 'user', prompt: 'hi', systemPrompt: '', systemPromptOptions: { cwd: '/repo', selectedTools: [], sections: {} } });

    expect((await run('before_agent_start', eventFor(), ctx)).at(-1)).toMatchObject({
      message: { customType: 'damocles-plan-mode-change', display: false, details: { planMode: false } },
    });
    history.pop();
    expect((await run('before_agent_start', eventFor(), ctx)).at(-1)).toBeUndefined();
  });

  it('appends a hidden note at a prompt start when the spawnable subagent types differ from the model\'s last word on them, and none once told', async () => {
    const { pi, run } = fakePiAll();
    let live = [{ name: 'Explore', description: 'finds' }];
    createDamoclesExtensionFactory(readerOf({ ...panel('allow', false), agentTypes: () => ({ described: ['Explore'], live }) }), noCheckpoints())(pi as never);
    const history: unknown[] = [{ role: 'user', content: [] }];
    const ctx = { sessionManager: { getSessionId: () => 'A', buildSessionProjection: () => ({ messages: history }), getBranch: () => [] }, signal: undefined };
    const eventFor = () => ({ type: 'before_agent_start', messageType: 'user', prompt: 'hi', systemPrompt: '', systemPromptOptions: { cwd: '/repo', selectedTools: [], sections: {} } });
    const notes = async () => (await run('before_agent_start', eventFor(), ctx)).flatMap((result) => {
      const message = (result as { message?: { customType?: string } } | undefined)?.message;
      return message?.customType === 'damocles-agent-change' ? [message] : [];
    });

    expect(await notes()).toEqual([]);
    live = [...live, { name: 'Reviewer', description: 'reviews' }];
    const [note, ...more] = await notes();
    expect(more).toEqual([]);
    expect(note).toMatchObject({ display: false, details: { v: 1, types: ['Explore', 'Reviewer'], added: ['Reviewer'], removed: [] } });
    history.push({ role: 'custom', ...note, timestamp: 2 });
    expect(await notes()).toEqual([]);
  });
});

describe('context_with_system: an identity change reaches the provider in the leading system message', () => {
  it('folds every system message up to the latest model change into the first, leaving the rest in place', async () => {
    const { pi, run } = fakePiAll();
    createDamoclesExtensionFactory(reader(), noCheckpoints())(pi as never);
    const head = { role: 'system', content: '', sections: { preamble: 'p', damocles_model: 'Opus' }, timestamp: 1 };
    const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 2 });
    const thinkingOff = { role: 'system', content: '', sections: { damocles_output_form: 'off' }, timestamp: 4 };
    const messages = [head, user('one'), { role: 'system', content: '', sections: { damocles_model: 'Haiku' }, timestamp: 3 }, user('two'), thinkingOff, user('three')];

    const [result] = await run('context_with_system', { type: 'context_with_system', messages }, ctxFor('A'));
    expect(result).toEqual({
      messages: [{ role: 'system', content: '', sections: { preamble: 'p', damocles_model: 'Haiku' }, timestamp: 1 }, user('one'), user('two'), thinkingOff, user('three')],
    });
    // Section order decides the rendered prompt, which `toEqual` ignores.
    expect(Object.keys((result as { messages: [{ sections: object }] }).messages[0].sections)).toEqual(['preamble', 'damocles_model']);
    expect(await run('context_with_system', { type: 'context_with_system', messages: [head, user('one'), thinkingOff] }, ctxFor('A'))).toEqual([undefined]);
  });
});

describe('cache_warming_decision (budget + disposal policy)', () => {
  const warmEvent = { type: 'cache_warming_decision', warmCost: 0.075, missCost: 1.5, continuationProbability: 1, action: 'warm' };

  /** A panel whose budget guard answers `stopped`, everything else as the shared fixture. */
  function panelWithBudget(stopped: boolean): PanelGateContext {
    return { ...panel('allow'), budgetStopRequested: () => stopped };
  }

  it("leaves pi's own decision alone while the panel is live and under budget", async () => {
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(readerOf(panelWithBudget(false)), noCheckpoints())(fakePi(handlers) as never);

    expect(await handler(handlers, 'cache_warming_decision')(warmEvent, ctxFor('A'))).toBeUndefined();
    expect(await handler(handlers, 'cache_warming_decision')({ ...warmEvent, action: 'stop' }, ctxFor('A'))).toBeUndefined();
  });

  it('stops the refresh once the budget guard tripped, because a warm request bills against the cap', async () => {
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(readerOf(panelWithBudget(true)), noCheckpoints())(fakePi(handlers) as never);

    expect(await handler(handlers, 'cache_warming_decision')(warmEvent, ctxFor('A'))).toEqual({ action: 'stop' });
  });

  // Damocles warms only a provider billed by tokens (docs/compaction.md "Prompt cache warming").
  it('warms a Copilot model only on an account billed by tokens, and leaves an Anthropic one to pi', async () => {
    const on = (provider: string) => ({ ...(ctxFor('A') as object), model: { provider, id: 'claude-sonnet-5.5' } });
    const decide = async (billed: boolean | undefined, provider: string): Promise<unknown> => {
      const handlers: Handlers = {};
      const asked = vi.fn(async () => billed === true);
      const panelOf = billed === undefined ? panelWithBudget(false) : { ...panelWithBudget(false), accountBilledByTokens: asked };
      createDamoclesExtensionFactory(readerOf(panelOf), noCheckpoints())(fakePi(handlers) as never);
      const result = await handler(handlers, 'cache_warming_decision')(warmEvent, on(provider));
      if (provider !== 'github-copilot') expect(asked).not.toHaveBeenCalled();
      return result;
    };

    expect(await decide(true, 'github-copilot')).toBeUndefined();
    expect(await decide(false, 'github-copilot')).toEqual({ action: 'stop' });
    expect(await decide(undefined, 'github-copilot')).toEqual({ action: 'stop' });
    expect(await decide(false, 'anthropic')).toBeUndefined();
  });

  it('stops the refresh when no panel is registered for the session', async () => {
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(reader(), noCheckpoints())(fakePi(handlers) as never);

    expect(await handler(handlers, 'cache_warming_decision')(warmEvent, ctxFor('missing'))).toEqual({ action: 'stop' });
  });

  it('keeps deciding for a panel still bound to the instance after another session shut down', async () => {
    // `session_shutdown` carries no session id, so an instance-wide response to it would stop cache
    // warming for every panel sharing the instance, not just the one that ended.
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(readerOf(panelWithBudget(false)), noCheckpoints())(fakePi(handlers) as never);

    await handler(handlers, 'session_shutdown')({ type: 'session_shutdown', reason: 'quit' }, ctxFor('A'));

    expect(await handler(handlers, 'cache_warming_decision')(warmEvent, ctxFor('A'))).toBeUndefined();
  });
});

// pi ends a call an abort skipped with no `durationMs` (agent-loop.js:481-487); a gate block also has none, but under a live signal.
describe('tool_execution_end records a call pi ended unexecuted under an aborted run', () => {
  const ended = (durationMs?: number) => ({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', result: {}, isError: true, ...(durationMs === undefined ? {} : { durationMs }) });
  const ctx = (sessionId: string, aborted: boolean) => ({ ...(ctxFor(sessionId) as object), signal: aborted ? AbortSignal.abort() : new AbortController().signal });

  it('hands the call to its own panel, and only that one', async () => {
    const handlers: Handlers = {};
    const recordA = vi.fn();
    const recordB = vi.fn();
    const panels = new Map([['A', { ...panel('allow'), recordAbortSettledCall: recordA }], ['B', { ...panel('allow'), recordAbortSettledCall: recordB }]]);
    createDamoclesExtensionFactory(reader(panels), noCheckpoints())(fakePi(handlers) as never);

    await handler(handlers, 'tool_execution_end')(ended(), ctx('A', true));

    expect(recordA).toHaveBeenCalledWith('c1');
    expect(recordB).not.toHaveBeenCalled();
  });

  it('records nothing for a call that ran, nor for a block under a live run', async () => {
    const handlers: Handlers = {};
    const record = vi.fn();
    createDamoclesExtensionFactory(readerOf({ ...panel('allow'), recordAbortSettledCall: record }), noCheckpoints())(fakePi(handlers) as never);

    await handler(handlers, 'tool_execution_end')(ended(5), ctx('A', true));
    await handler(handlers, 'tool_execution_end')(ended(), ctx('A', false));

    expect(record).not.toHaveBeenCalled();
  });
});

describe('agent_before_settle continuation and agent_settled finalize', () => {
  /** A CheckpointService over an instant fake producer with a turn for `u1` in flight, so the next settle
   *  finalizes it. */
  async function serviceWithPendingTurn(ready: string[]): Promise<{ service: CheckpointService; sm: CheckpointTreeReader }> {
    const record = { v: 3, kind: 'checkpoint', userEntryId: 'u1' };
    let pending = false;
    const producer = {
      turnStart: async () => { pending = true; return { ok: true, entries: [] }; },
      finalizeRun: async () => (pending ? ((pending = false), { ok: true, record }) : { ok: false }),
      dispose: () => null,
    } as unknown as CheckpointProducer;
    const service = new CheckpointService({
      cwd: '/cwd',
      sessionId: 'S',
      onCheckpointReady: (id) => ready.push(id),
      persist: () => true,
      onBaselineTimeout: () => undefined,
      baselineWaitMs: () => 30_000,
      maxFileSizeBytes: () => 1,
      createProducer: () => producer,
    });
    // The hooks call `ctx.sessionManager` both as a session-id source (getSessionId) and as the
    // checkpoint tree reader, so this object satisfies both roles.
    const sm: CheckpointTreeReader & { getSessionId: () => string } = {
      getSessionId: () => 'S',
      getBranch: () => [{ type: 'message', id: 'u1', parentId: null, timestamp: '', message: { role: 'user', content: [] } } as never],
      getLeafId: () => 'u1',
      getSessionFile: () => '/sessions/x.jsonl',
      getEntries: () => [],
    };
    service.onMessageStart({ role: 'assistant', content: [] }, sm);
    await service.awaitBaseline(new AbortController().signal, 'Edit');
    return { service, sm };
  }

  const draft = { type: 'custom_message', customType: 'damocles-plan-mode-nudge', content: 'nudge', display: false };
  const settleEvent = (entries: unknown[]): unknown => ({ type: 'agent_before_settle', entries, continue: false });

  it('merges the panel draft onto the running accumulator and asks for one more request', async () => {
    const holdPanel = { ...panel('allow'), onBeforeSettle: vi.fn(async () => draft) } as unknown as PanelGateContext;
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(readerOf(holdPanel), noCheckpoints())(fakePi(handlers) as never);

    const prior = { type: 'context_edit', targetId: 'e1', replacement: { content: [] } };
    const result = await handler(handlers, 'agent_before_settle')(settleEvent([prior]), ctxFor('S'));

    // The spread is the protocol: pi replaces the accumulator wholesale, so a bare `[draft]` would
    // discard the image-pruning drafts an earlier handler already contributed.
    expect(result).toEqual({ entries: [prior, draft], continue: true });
  });

  it('leaves the accumulator alone when the panel returns no draft', async () => {
    const idlePanel = { ...panel('allow'), onBeforeSettle: vi.fn(async () => undefined) } as unknown as PanelGateContext;
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(readerOf(idlePanel), noCheckpoints())(fakePi(handlers) as never);

    expect(await handler(handlers, 'agent_before_settle')(settleEvent([]), ctxFor('S'))).toBeUndefined();
  });

  it('fails soft when the panel handler throws, so the boundary keeps every other draft', async () => {
    const angryPanel = {
      ...panel('allow'),
      onBeforeSettle: vi.fn(async () => { throw new Error('hold exploded'); }),
    } as unknown as PanelGateContext;
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(readerOf(angryPanel), noCheckpoints())(fakePi(handlers) as never);

    expect(await handler(handlers, 'agent_before_settle')(settleEvent([]), ctxFor('S'))).toBeUndefined();
  });

  it('routes by session id, so another panel\'s settle never reaches this one', async () => {
    const holdPanel = { ...panel('allow'), onBeforeSettle: vi.fn(async () => draft) } as unknown as PanelGateContext;
    const handlers: Handlers = {};
    const registry: PanelRegistryReader = { get: (id) => (id === 'S' ? holdPanel : undefined), values: () => [holdPanel] };
    createDamoclesExtensionFactory(registry, noCheckpoints())(fakePi(handlers) as never);

    expect(await handler(handlers, 'agent_before_settle')(settleEvent([]), ctxFor('other'))).toBeUndefined();
    expect(holdPanel.onBeforeSettle).not.toHaveBeenCalled();
  });

  it('finalizes exactly one checkpoint per settle', async () => {
    const ready: string[] = [];
    const { service, sm } = await serviceWithPendingTurn(ready);

    const { pi, emit } = fakePiMulti();
    createDamoclesExtensionFactory(readerOf(panel('allow')), { get: () => service })(pi as never);

    await emit('agent_settled', { type: 'agent_settled' }, { sessionManager: sm, signal: undefined });

    await vi.waitFor(() => expect(ready).toEqual(['u1']));
  });

  it('never finalizes on agent_end, so a continuation round cannot mint a second checkpoint', async () => {
    const ready: string[] = [];
    const { service, sm } = await serviceWithPendingTurn(ready);

    const { pi, emit } = fakePiMulti();
    createDamoclesExtensionFactory(readerOf(panel('allow')), { get: () => service })(pi as never);

    // Two run segments for one logical turn: the continuation's agent_end must mint nothing.
    await emit('agent_end', { type: 'agent_end', messages: [] }, { sessionManager: sm, signal: undefined });
    await emit('agent_end', { type: 'agent_end', messages: [] }, { sessionManager: sm, signal: undefined });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ready).toEqual([]);

    await emit('agent_settled', { type: 'agent_settled' }, { sessionManager: sm, signal: undefined });
    await vi.waitFor(() => expect(ready).toEqual(['u1']));
  });
});

describe('context image pruning registration', () => {
  /** Records every handler per event in registration order, as the real runner dispatches them. */
  function fakePiOrdered(): { pi: unknown; handlersFor: (event: string) => Array<(e: unknown, c: unknown) => unknown> } {
    const ordered: Record<string, Array<(e: unknown, c: unknown) => unknown>> = {};
    const pi = { on: (event: string, h: (e: unknown, c: unknown) => unknown) => pushHandler(ordered, event, h) };
    return { pi, handlersFor: (event) => ordered[event] ?? [] };
  }

  /** One projected tool-result entry per screenshot, as `turn_end` hands them over. */
  const projected = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      sourceEntry: { id: `t${i}` },
      messages: [
        {
          role: 'toolResult' as const,
          toolCallId: `t${i}`,
          toolName: 'BrowserScreenshot',
          content: [{ type: 'image' as const, data: `d${i}`, mimeType: 'image/jpeg' }],
          isError: false,
          timestamp: 0,
        },
      ],
    }));

  const turnEnd = (contextEntries: unknown[]) => ({
    type: 'turn_end',
    message: { role: 'assistant', content: [], stopReason: 'toolUse' },
    entries: [],
    continue: false,
    context: { contextEntries, contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
    outcome: 'completed',
    turnIndex: 0,
    toolResults: [],
    messageEntryId: 'a1',
    toolResultEntryIds: [],
  });

  /** Dispatch to every handler for `event` and keep what they returned. */
  async function dispatch(
    pi: { handlersFor: (event: string) => Array<(e: unknown, c: unknown) => unknown> },
    event: string,
    payload: unknown,
    ctx: unknown,
  ): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const h of pi.handlersFor(event)) results.push(await h(payload, ctx));
    return results;
  }

  it('prunes at turn_end for a session with no panel entry', async () => {
    // btw, subagent and team sessions never register a panel, and all three run browser tools.
    const pi = fakePiOrdered();
    createDamoclesExtensionFactory(reader(), noCheckpoints())(pi.pi as never);

    const results = await dispatch(pi, 'turn_end', turnEnd(projected(13)), ctxFor('no-panel'));
    const drafts = results.flatMap((r) => (r as { entries?: Array<{ type: string }> } | undefined)?.entries ?? []);

    expect(drafts.map((d) => d.type)).toEqual(Array(6).fill('context_edit'));
  });

  it('reconciles at before_agent_start for a session with no panel entry', async () => {
    const pi = fakePiOrdered();
    createDamoclesExtensionFactory(reader(), noCheckpoints())(pi.pi as never);
    const appendContextEdit = vi.fn();
    const sessionManager = {
      getSessionId: () => 'no-panel',
      buildSessionProjection: () => ({ entries: projected(13) }),
      appendContextEdit,
    };

    await dispatch(
      pi,
      'before_agent_start',
      { type: 'before_agent_start', messageType: 'user', prompt: 'hi', systemPrompt: '', systemPromptOptions: { selectedTools: [], sections: {} } },
      { sessionManager, model: undefined },
    );

    expect(appendContextEdit).toHaveBeenCalledTimes(6);
    expect(appendContextEdit.mock.calls[0]![0]).toBe('t0');
  });

  it('registers no outbound context handler', async () => {
    // Every prune is persisted as a context edit, so recomputing one per request would duplicate it.
    const pi = fakePiOrdered();
    createDamoclesExtensionFactory(reader(), noCheckpoints())(pi.pi as never);
    expect(pi.handlersFor('context')).toHaveLength(0);
  });

  // A request setup the aborted run signal rejects ends on an error stop (pi-ai lazy.js:57-62), whatever aborted the run.
  it('records a wind-down error at turn_end for any session, keeping the pruning drafts', async () => {
    const pi = fakePiOrdered();
    createDamoclesExtensionFactory(reader(), noCheckpoints())(pi.pi as never);
    const run = new AbortController();
    run.abort();
    const windDown = { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'This operation was aborted' };
    const ctx = { sessionManager: { getSessionId: () => 'no-panel' }, signal: run.signal, model: undefined };

    // pi hands each handler the drafts so far and keeps what the last returns (runner.js emitBoundary).
    let event: Record<string, unknown> = { ...turnEnd(projected(13)), message: windDown };
    for (const h of pi.handlersFor('turn_end')) {
      const result = (await h(event, ctx)) as { entries?: unknown[] } | undefined;
      if (result?.entries) event = { ...event, entries: result.entries };
    }

    const drafts = event['entries'] as Array<{ type: string; customType?: string; data?: unknown }>;
    expect(drafts.filter((d) => d.type === 'context_edit')).toHaveLength(6);
    expect(drafts.filter((d) => d.type === 'custom')).toEqual([{ type: 'custom', customType: 'damocles-turn-stopped', data: { toolCallIds: [], entryIds: ['a1'] } }]);
  });

  it('fails soft: a pruning error leaves the turn running', async () => {
    const pi = fakePiOrdered();
    createDamoclesExtensionFactory(reader(), noCheckpoints())(pi.pi as never);

    const results = await dispatch(pi, 'turn_end', turnEnd([{ sourceEntry: { id: 'x' } }]), ctxFor('S'));

    expect(results.every((r) => r === undefined)).toBe(true);
  });
});

describe('checkpoint handlers never hold pi', () => {
  it('return synchronously from message_start, agent_settled and session_compact while git work is still running', () => {
    const handlers: Handlers = {};
    const service = {
      onMessageStart: vi.fn(),
      onSettled: vi.fn(),
      onSessionCompact: vi.fn(),
    } as unknown as CheckpointService;
    createDamoclesExtensionFactory(reader(), { get: () => service })(fakePi(handlers) as never);
    const sm = { getSessionId: () => 'S' };
    const ctx = { sessionManager: sm, signal: undefined };

    expect(handler(handlers, 'message_start')({ type: 'message_start', message: { role: 'assistant', content: [] } }, ctx)).toBeUndefined();
    expect(handler(handlers, 'agent_settled')({ type: 'agent_settled' }, ctx)).toBeUndefined();
    const compactEvent = { type: 'session_compact', compactionEntry: { id: 'compaction-1' }, fromExtension: false, reason: 'manual', willRetry: false };
    expect(handler(handlers, 'session_compact')(compactEvent, ctx)).toBeUndefined();

    expect(service.onSessionCompact).toHaveBeenCalledWith('compaction-1', sm);
    expect(service.onSettled).toHaveBeenCalledTimes(1);
  });

  it('routes by session id, so an unregistered session touches no service', () => {
    const handlers: Handlers = {};
    createDamoclesExtensionFactory(reader(), { get: () => undefined })(fakePi(handlers) as never);
    const ctx = { sessionManager: { getSessionId: () => 'S' }, signal: undefined };
    expect(handler(handlers, 'session_compact')({ type: 'session_compact', compactionEntry: { id: 'c' } }, ctx)).toBeUndefined();
    expect(handler(handlers, 'agent_settled')({ type: 'agent_settled' }, ctx)).toBeUndefined();
  });
});

/**
 * The panel's ToolSearch inventory scope. This is the wiring layer, and it is the layer where the
 * assumption "the panel cannot know what is enabled" was wrong: enabled-ness (browser/compass/MCP/
 * `tools.disabled`) is a WORKSPACE fact, so any registered panel answers it correctly and the
 * description getter needs no session id at all.
 */
describe('ToolSearch inventory scope (panel wiring)', () => {
  /**
   * A pi stub whose `getAllTools()` behaves like the real one: it MATERIALIZES `description` for every
   * registered tool. That is what turned a description built from `pi.getAllTools()` into unbounded
   * recursion at session start, and a stub returning plain objects hides it completely.
   */
  function piCapturingToolSearch(): {
    pi: unknown;
    tool: () => { description: string } | undefined;
    getAllTools: () => Array<{ name: string; description: string }>;
    /** Every ToolSearch WRAP, in order — the strings pi actually froze. */
    wraps: () => string[];
    registrySize: () => number;
    /** Emit every handler registered for an event, in registration order (as `ExtensionRunner` does). */
    emit: (event: string, e: unknown, ctx?: unknown) => Promise<void>;
    handlerCount: (event: string) => number;
  } {
    const registered = new Map<string, { name: string; description: string }>();
    const ordered: Record<string, Array<(e: unknown, c: unknown) => unknown>> = {};
    const wraps: string[] = [];
    let captured: { name: string; description: string } | undefined;
    const getAllTools = () => [...registered.values()].map((t) => ({ name: t.name, description: t.description }));
    const pi = {
      // Records handlers so the lifecycle tests can drive `session_shutdown` through the SAME stub that
      // owns `registerTool` — publish and retirement are two halves of one flow.
      on: (event: string, handler: (e: unknown, c: unknown) => unknown) => pushHandler(ordered, event, handler),
      getAllTools,
      // Faithful to `wrapToolDefinition`: `description` is READ ONCE here and stored as a plain string.
      // A fake that kept the live definition would make a frozen description indistinguishable from a
      // fresh one, and every staleness assertion built on it would be vacuous.
      registerTool: (t: { name: string; description: string }) => {
        registered.set(t.name, { name: t.name, description: t.description });
        if (t.name === 'ToolSearch') {
          wraps.push(t.description);
          captured = t;
        }
      },
    };
    const emit = async (event: string, e: unknown, ctx: unknown = ctxFor('S')): Promise<void> => {
      for (const handler of ordered[event] ?? []) await handler(e, ctx);
    };
    return {
      pi,
      tool: () => captured,
      getAllTools,
      wraps: () => [...wraps],
      registrySize: () => registered.size,
      emit,
      handlerCount: (event: string) => (ordered[event] ?? []).length,
    };
  }

  const panelWith = (names: string[]): PanelGateContext =>
    ({ deferrableTools: () => ({ names, loaded: new Set<string>(), mcpGroups: new Map() }) }) as unknown as PanelGateContext;

  it('advertises only the tools the workspace actually has enabled', () => {
    const { pi, tool } = piCapturingToolSearch();
    createDamoclesExtensionFactory(readerOf(panelWith(['BrowserOpen', 'BrowserClick'])), noCheckpoints())(pi as never);

    const description = tool()!.description;
    expect(description).toContain('BrowserOpen');
    expect(description).not.toContain('compass');
    expect(description).not.toContain('CompassSearch');
  });

  it('tracks a mid-session toggle, because the scope is read per description access', () => {
    const { pi, tool } = piCapturingToolSearch();
    let names = ['BrowserOpen', 'CompassSearch'];
    const panel = { deferrableTools: () => ({ names, loaded: new Set<string>(), mcpGroups: new Map() }) } as unknown as PanelGateContext;
    createDamoclesExtensionFactory(readerOf(panel), noCheckpoints())(pi as never);

    expect(tool()!.description).toContain('CompassSearch');
    names = ['BrowserOpen'];
    expect(tool()!.description).not.toContain('CompassSearch');
  });

  it('lists everything when no panel has registered yet (nothing to scope to)', () => {
    const { pi, tool } = piCapturingToolSearch();
    createDamoclesExtensionFactory(reader(), noCheckpoints())(pi as never);

    expect(tool()!.description).toContain('BrowserOpen');
    expect(tool()!.description).toContain('CompassSearch');
    // "Everything" means every built-in group, `web` included — the fail-open policy. With no panel there
    // is no inventory to scope to, and hiding a group would make a loadable tool undiscoverable.
    expect(tool()!.description).toContain('WebSearch');
  });

  /**
   * pi WRAPS a registered definition by copying `description` as a plain string
   * (`wrapToolDefinition`), so the model reads the inventory captured at the LAST WRAP, not a live
   * getter. Live F5 caught this: with the browser disabled mid-session, ToolSearch still advertised
   * `browser (25)`. Re-registering the same definition is the only public way to ask pi to re-wrap, so
   * these pin BOTH halves — that a republish callback is published, and that calling it re-materializes
   * the description against the CURRENT inventory.
   */
  it('publishes a republish callback that re-materializes the description', () => {
    const { pi, wraps } = piCapturingToolSearch();
    let names = ['BrowserOpen', 'CompassSearch'];
    const panel = { deferrableTools: () => ({ names, loaded: new Set<string>(), mcpGroups: new Map() }) } as unknown as PanelGateContext;
    let republish: (() => void) | undefined;
    createDamoclesExtensionFactory(readerOf(panel), noCheckpoints(), undefined, (_pi, fn) => { republish = fn ?? undefined; return () => {}; })(pi as never);

    expect(wraps()).toHaveLength(1);
    expect(wraps()[0]).toContain('CompassSearch');

    // A toggle changes the inventory but CANNOT change what pi already froze.
    names = ['BrowserOpen'];
    expect(wraps()).toHaveLength(1);
    expect(wraps()[0]).toContain('CompassSearch');

    republish!();

    // A second wrap exists, and it reflects the inventory as of now — this is the whole fix.
    expect(wraps()).toHaveLength(2);
    expect(wraps()[1]).not.toContain('CompassSearch');
    expect(wraps()[1]).toContain('BrowserOpen');
  });

  it('republishing re-registers the SAME definition under one registry entry', () => {
    // Two distinct hazards: pi must not end up with a second ToolSearch entry, and the definition
    // handed over must stay the object the active set and any in-flight call are bound to.
    const { pi, tool, registrySize, wraps } = piCapturingToolSearch();
    let republish: (() => void) | undefined;
    createDamoclesExtensionFactory(readerOf(panelWith(['BrowserOpen'])), noCheckpoints(), undefined, (_pi, fn) => { republish = fn ?? undefined; return () => {}; })(pi as never);

    const first = tool();
    const sizeAfterFirst = registrySize();
    republish!();

    expect(wraps()).toHaveLength(2);
    expect(registrySize()).toBe(sizeAfterFirst);
    expect(tool()).toBe(first);
  });

  /**
   * The shipped crash: reading the registered ToolSearch's description through a registry that
   * materializes every tool's description recursed until the stack overflowed, so `pi failed to start:
   * Maximum call stack size exceeded` on every session. This drives the REAL panel wiring, which is
   * where it happened — the unit-level guard alone would not have covered the wiring.
   */
  it('does not recurse when pi materializes every registered tool description', () => {
    const { pi, getAllTools } = piCapturingToolSearch();
    createDamoclesExtensionFactory(readerOf(panelWith(['BrowserOpen'])), noCheckpoints())(pi as never);

    expect(() => getAllTools()).not.toThrow();
    expect(getAllTools().find((t) => t.name === 'ToolSearch')!.description).toContain('BrowserOpen');
  });

  /**
   * Republisher LIFETIME. Both ends matter: registering too late makes every session's first republish a
   * silent no-op, and never disposing leaves an orphan that keeps "succeeding" against nothing.
   */
  describe('republisher registration and retirement', () => {
    /** Stands in for `FolderRuntime.attachExtensionInstance`: records the instance and its republisher,
     *  returns a detach. */
    function republisherSeam(): {
      attachInstance: (pi: unknown, republish: (() => void) | null) => () => void;
      attached: () => unknown[];
      registered: () => Array<() => void>;
      disposeCalls: () => number;
    } {
      const attached: unknown[] = [];
      const registered: Array<() => void> = [];
      let disposeCalls = 0;
      return {
        attachInstance: (pi, republish) => {
          attached.push(pi);
          if (republish) registered.push(republish);
          return () => { disposeCalls++; };
        },
        attached: () => [...attached],
        registered: () => [...registered],
        disposeCalls: () => disposeCalls,
      };
    }

    const build = (seam: ReturnType<typeof republisherSeam>) => {
      const capture = piCapturingToolSearch();
      createDamoclesExtensionFactory(
        readerOf(panelWith(['BrowserOpen'])),
        noCheckpoints(),
        undefined,
        seam.attachInstance,
      )(capture.pi as never);
      return capture;
    };

    it('registers at FACTORY TIME — synchronously, before any session event is emitted', () => {
      // Registration MUST NOT move to `session_start`: `bindExtensions` is fire-and-forget, so it lands a
      // microtask AFTER `bindSession` already ran `refreshActiveTools` → `republishToolSearch`. Every
      // session's first republish would fire against an empty registry — silent, worse than the bug.
      const seam = republisherSeam();
      const { pi, wraps } = build(seam);

      // No event has been emitted yet: the factory call alone is the whole precondition.
      expect(seam.attached()).toEqual([pi]);
      expect(seam.registered()).toHaveLength(1);
      // ...and the initial publish already happened, so a republish is a RE-wrap, not the first one.
      expect(wraps()).toHaveLength(1);
      expect(seam.disposeCalls()).toBe(0);
    });

    it('the registered closure is the real republisher: calling it re-wraps ToolSearch', () => {
      // Guards against handing the seam an unrelated function: one that never re-materializes the
      // description would satisfy every count assertion and fix nothing.
      const seam = republisherSeam();
      const { wraps } = build(seam);

      expect(seam.registered()).toHaveLength(1);
      seam.registered()[0]!();

      expect(wraps()).toHaveLength(2);
      expect(wraps()[1]).toContain('BrowserOpen');
    });

    it('disposes its republisher on session_shutdown', async () => {
      const seam = republisherSeam();
      const { emit } = build(seam);

      expect(seam.disposeCalls()).toBe(0);
      await emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' });

      expect(seam.disposeCalls()).toBe(1);
    });

    it("disposes on reason 'reload' too — the silent orphan exception-pruning can never see", async () => {
      // THE case this slice exists for. `AgentSession.reload()` emits `session_shutdown` with
      // `reason: 'reload'`, re-runs this factory against a fresh runtime and rebinds — but does NOT
      // invalidate the outgoing runtime. The orphaned instance's `registerTool` therefore keeps
      // SUCCEEDING into an extension object no live session references: it never throws, so the old
      // delete-on-throw scheme could never prune it, and it silently did nothing forever.
      // `hooks/index.ts` skips `'reload'` for user-facing hooks; copying that skip here would
      // reintroduce exactly this orphan. If someone "unifies" the two, this test goes red.
      const seam = republisherSeam();
      const { emit } = build(seam);

      await emit('session_shutdown', { type: 'session_shutdown', reason: 'reload' });

      expect(seam.disposeCalls()).toBe(1);
    });

    it('disposes for every other shutdown reason as well', async () => {
      for (const reason of ['quit', 'reload', 'new', 'resume', 'fork'] as const) {
        const seam = republisherSeam();
        const { emit } = build(seam);
        await emit('session_shutdown', { type: 'session_shutdown', reason });
        expect(seam.disposeCalls(), `reason: ${reason}`).toBe(1);
      }
    });

    it('a repeated shutdown does not dispose twice', async () => {
      // pi can emit shutdown for a replacement and again on teardown. The disposer removes by closure
      // identity, so a second call could evict a re-registered peer's entry if ownership were sloppy.
      const seam = republisherSeam();
      const { emit } = build(seam);

      await emit('session_shutdown', { type: 'session_shutdown', reason: 'new' });
      await emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' });

      expect(seam.disposeCalls()).toBe(1);
    });

    it('shutdown is inert when no republisher seam was supplied', async () => {
      // `attachInstance` is optional (subagent/test wiring omits it). No disposer exists, so the
      // handler must be a no-op rather than throwing through pi's emit loop.
      const { pi, emit } = piCapturingToolSearch();
      createDamoclesExtensionFactory(readerOf(panelWith(['BrowserOpen'])), noCheckpoints())(pi as never);

      await expect(emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' })).resolves.toBeUndefined();
    });

    it("drops the ending session's gate records, and keeps them over a reload and for other sessions", async () => {
      const block = { kind: 'credential' as const, reason: { message: 'r' } };
      recordControlFileBlock('S', 'call_0', block);
      recordControlFileBlock('T', 'call_0', block);
      recordHookInput('S', 'call_1', { file_path: '/ran' });
      const { emit } = build(republisherSeam());

      await emit('session_shutdown', { type: 'session_shutdown', reason: 'reload' }, ctxFor('S'));
      expect(withGateDetails('S', 'call_0', undefined)).toEqual({ [CONTROL_FILE_BLOCK_DETAIL_KEY]: block });
      expect(withGateDetails('S', 'call_1', undefined)).toEqual({ [HOOK_INPUT_DETAIL_KEY]: { file_path: '/ran' } });
      await emit('session_shutdown', { type: 'session_shutdown', reason: 'new' }, ctxFor('S'));
      expect(withGateDetails('S', 'call_0', undefined)).toBeUndefined();
      expect(withGateDetails('S', 'call_1', undefined)).toBeUndefined();
      expect(withGateDetails('T', 'call_0', undefined)).toEqual({ [CONTROL_FILE_BLOCK_DETAIL_KEY]: block });
      clearGateDetails('T');
    });

    it('registers exactly ONE session_shutdown handler when no hooks are wired', () => {
      // The republisher teardown must be the only listener on this event when `registerConfiguredHooks`
      // is absent. A second one would mean the factory ran twice against one runtime — which would also
      // register a second republisher, putting two entries in the runtime's set for one live instance
      // and leaving one of them behind when the instance retires itself.
      const seam = republisherSeam();
      const { handlerCount } = build(seam);

      expect(handlerCount('session_shutdown')).toBe(1);
    });

    it('attaches the instance without a republisher when the initial publish throws', () => {
      // The republisher is deliberately conditional on the first `registerTool` succeeding. Registering
      // regardless would seat a closure in the runtime's set that re-throws on every settings toggle for
      // the life of the window, and the per-call catch in `republishToolSearch` would log it every time.
      // The instance itself still attaches, so its MCP registrations keep one owner.
      const seam = republisherSeam();
      const pi = {
        on: () => () => undefined,
        getAllTools: () => [],
        registerTool: () => { throw new Error('extension ctx is stale'); },
      };

      expect(() =>
        createDamoclesExtensionFactory(
          readerOf(panelWith(['BrowserOpen'])),
          noCheckpoints(),
          undefined,
          seam.attachInstance,
        )(pi as never),
      ).not.toThrow();

      expect(seam.attached()).toEqual([pi]);
      expect(seam.registered()).toEqual([]);
    });
  });

  /**
   * The two halves joined. Everything above tests the extension against a fake seam and
   * `folder-runtime.test.ts` tests `FolderRuntime` against fake closures, so a mismatch at the join — the
   * extension registering one closure and retiring a different one, or the runtime never seeing the
   * retirement — would pass both suites while reproducing the original bug exactly.
   */
  describe('republisher wiring end to end (real FolderRuntime)', () => {
    let runtime: FolderRuntime | null = null;
    afterEach(async () => {
      await runtime?.dispose();
      runtime = null;
    });

    it('a retired instance produces NO further wrap when the runtime republishes', async () => {
      const folder = new FolderRuntime({
        pi: {} as PiCodingAgentModule,
        mcpModule: piMcp,
        cwd: '/tmp/ws',
        agentDir: '/tmp/agent',
        modelRuntime: {} as ModelRuntime,
        planModelIds: () => undefined,
        accountBilledByTokens: async () => false,
        userMcp: new McpClientManager({ clientVersion: 'test' }),
        createFolderMcp: (reservedToolNames) => new McpClientManager({ clientVersion: 'test', reservedToolNames }),
        noticeMemory: { has: () => false, add: async () => {} },
        additionMemory: { has: () => false, add: async () => {} },
        projectDisabledTools: () => null,
        personalDisabledTools: () => ({ rewrite: async () => undefined, lists: () => [] }),
        toolExposureSetting: () => ({}),
        resourceExposureSetting: () => ({}),
        trust: testPlatform.trust,
        fileWatchers: testPlatform.fileWatchers,
        notifications: testPlatform.notifications,
      });
      runtime = folder;
      const { pi, wraps, emit } = piCapturingToolSearch();
      let names = ['BrowserOpen', 'CompassSearch'];
      const panel = { deferrableTools: () => ({ names, loaded: new Set<string>(), mcpGroups: new Map() }) } as unknown as PanelGateContext;

      createDamoclesExtensionFactory(
        readerOf(panel),
        noCheckpoints(),
        undefined,
        (extensionApi, republish) => folder.attachExtensionInstance(extensionApi, republish),
      )(pi as never);

      // Ordering, not just identity: each wrap must carry the inventory as of the moment it happened.
      // The factory-time publish froze the compass entry; the runtime-driven republish must not.
      expect(wraps()).toHaveLength(1);
      expect(wraps()[0]).toContain('CompassSearch');

      names = ['BrowserOpen'];
      folder.republishToolSearch();
      expect(wraps()).toHaveLength(2);
      expect(wraps()[1]).not.toContain('CompassSearch');
      expect(wraps()[1]).toContain('BrowserOpen');

      await emit('session_shutdown', { type: 'session_shutdown', reason: 'reload' });

      // The whole point: once the instance has retired itself, the runtime holds nothing that can wrap
      // ToolSearch again. Before v2.18.0 this produced a third wrap into an unreferenced runtime, for
      // the rest of the window, on every single toggle.
      folder.republishToolSearch();
      expect(wraps()).toHaveLength(2);
    });
  });
});
