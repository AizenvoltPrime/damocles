// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { createToolHandlers } from '../tool-handlers';
import type { HandlerContext, StoreContext } from '../../types';
import { useStreamingStore } from '@/stores/useStreamingStore';
import { useSubagentStore } from '@/stores/useSubagentStore';
import { useUIStore } from '@/stores/useUIStore';
import { useTeamStore } from '@/stores/useTeamStore';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import { HOOK_INPUT_DETAIL_KEY } from '@shared/types/session';
import { TEAM_CREATE_TOOL } from '@shared/tool-names';

function context(): HandlerContext {
  const stores = {
    streamingStore: useStreamingStore(),
    subagentStore: useSubagentStore(),
  } as unknown as StoreContext;
  return { stores } as unknown as HandlerContext;
}

function toolProgress(
  msg: Partial<Extract<ExtensionToWebviewMessage, { type: 'toolProgress' }>>,
): Extract<ExtensionToWebviewMessage, { type: 'toolProgress' }> {
  return {
    type: 'toolProgress',
    toolUseId: 't-1',
    toolName: 'Bash',
    parentToolUseId: null,
    elapsedTimeSeconds: 3,
    ...msg,
  };
}

function dispatch(msg: Extract<ExtensionToWebviewMessage, { type: 'toolProgress' }>, ctx: HandlerContext): void {
  const handler = createToolHandlers().toolProgress;
  if (!handler) throw new Error('no toolProgress handler registered');
  handler(msg, ctx);
}

describe('toolProgress live output', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('stores the output on the main-session tool call', () => {
    const ctx = context();
    const streamingStore = ctx.stores.streamingStore;
    streamingStore.addToolCall({ id: 't-1', name: 'Bash', input: { command: 'npm test' } });

    dispatch(toolProgress({ output: 'Test Suites: 3 passed\n', outputTruncated: false }), ctx);

    const tool = streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(tool?.liveOutput).toBe('Test Suites: 3 passed\n');
    expect(tool?.liveOutputTruncated).toBe(false);
  });

  it('routes the empty first frame, since an empty string is still defined output', () => {
    // Contracts amendment 0: every shell call opens with `output: ''`. A truthiness check here would
    // drop it, and the pane would appear only once the command printed, which is the whole waiting period.
    const ctx = context();
    const streamingStore = ctx.stores.streamingStore;
    streamingStore.addToolCall({ id: 't-1', name: 'Bash', input: { command: 'sleep 30' } });

    dispatch(toolProgress({ output: '', outputTruncated: false }), ctx);

    const tool = streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(tool?.liveOutput).toBe('');
  });

  it('carries the truncated flag through to the tool call', () => {
    const ctx = context();
    ctx.stores.streamingStore.addToolCall({ id: 't-1', name: 'Bash', input: {} });

    dispatch(toolProgress({ output: 'tail only', outputTruncated: true }), ctx);

    const tool = ctx.stores.streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(tool?.liveOutputTruncated).toBe(true);
  });

  it('routes an output frame to the subagent store when the call belongs to a subagent', () => {
    const ctx = context();
    const { subagentStore, streamingStore } = ctx.stores;
    subagentStore.registerAgentTool('agent-1', { description: 'build', prompt: 'go' });
    subagentStore.addToolCallToSubagent('agent-1', { id: 't-1', name: 'Bash', input: {}, status: 'running' });
    // The same id also exists in the main transcript: routing must prefer the subagent, not both.
    streamingStore.addToolCall({ id: 't-1', name: 'Bash', input: {} });

    dispatch(toolProgress({ output: 'inside the subagent' }), ctx);

    expect(subagentStore.getSubagent('agent-1')?.toolCalls[0]?.liveOutput).toBe('inside the subagent');
    const mainTool = streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(mainTool?.liveOutput).toBeUndefined();
  });

  it('an elapsed-only frame updates elapsed time', () => {
    const ctx = context();
    const streamingStore = ctx.stores.streamingStore;
    streamingStore.addToolCall({ id: 't-1', name: 'Read', input: {} });

    dispatch(toolProgress({ toolName: 'Read', elapsedTimeSeconds: 7 }), ctx);

    const tool = streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(tool?.elapsedTimeSeconds).toBe(7);
    expect(tool?.liveOutput).toBeUndefined();
  });

  it('records the elapsed time on an output frame, which is the only frame a shell tool ever sends', () => {
    const ctx = context();
    const streamingStore = ctx.stores.streamingStore;
    streamingStore.addToolCall({ id: 't-1', name: 'Bash', input: { command: 'sleep 30' } });

    dispatch(toolProgress({ output: 'still going', elapsedTimeSeconds: 12 }), ctx);

    const tool = streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(tool?.elapsedTimeSeconds).toBe(12);
  });

  it('records the elapsed time on a subagent output frame without writing it to the main transcript', () => {
    const ctx = context();
    const { subagentStore, streamingStore } = ctx.stores;
    subagentStore.registerAgentTool('agent-1', { description: 'build', prompt: 'go' });
    subagentStore.addToolCallToSubagent('agent-1', { id: 't-1', name: 'Bash', input: {}, status: 'running' });
    streamingStore.addToolCall({ id: 't-1', name: 'Bash', input: {} });

    dispatch(toolProgress({ output: 'inside', elapsedTimeSeconds: 14 }), ctx);

    expect(subagentStore.getSubagent('agent-1')?.toolCalls[0]?.metadata?.['elapsedTimeSeconds']).toBe(14);
    const mainTool = streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(mainTool?.elapsedTimeSeconds).toBeUndefined();
  });

  it('an elapsed-only frame for a subagent tool still writes elapsed metadata', () => {
    const ctx = context();
    const { subagentStore } = ctx.stores;
    subagentStore.registerAgentTool('agent-1', { description: 'build', prompt: 'go' });
    subagentStore.addToolCallToSubagent('agent-1', { id: 't-1', name: 'Read', input: {}, status: 'running' });

    dispatch(toolProgress({ toolName: 'Read', elapsedTimeSeconds: 9 }), ctx);

    expect(subagentStore.getSubagent('agent-1')?.toolCalls[0]?.metadata?.['elapsedTimeSeconds']).toBe(9);
  });
});

describe('toolCompleted for an Agent card', () => {
  beforeEach(() => setActivePinia(createPinia()));

  function agentContext(): HandlerContext {
    const stores = {
      streamingStore: useStreamingStore(),
      subagentStore: useSubagentStore(),
      uiStore: useUIStore(),
    } as unknown as StoreContext;
    return { stores } as unknown as HandlerContext;
  }

  function complete(ctx: HandlerContext, toolUseId: string, result: Record<string, unknown>): void {
    const handler = createToolHandlers().toolCompleted;
    if (!handler) throw new Error('no toolCompleted handler registered');
    handler({ type: 'toolCompleted', toolUseId, toolName: 'Agent', result: JSON.stringify(result), durationMs: 5 }, ctx);
  }

  function agentResult(agentStatus: string): Record<string, unknown> {
    return { content: [{ type: 'text', text: 'partial work' }], totalDurationMs: 5, totalTokens: 10, totalToolUseCount: 1, agentId: 'agent-1', agentStatus };
  }

  function startBackgroundCard(
    ctx: HandlerContext,
    toolUseId: string,
    input: Record<string, unknown>,
    details?: { description: string; resumedFrom: string },
  ): void {
    const { subagentStore } = ctx.stores;
    subagentStore.registerAgentTool(toolUseId, { run_in_background: true, ...input });
    subagentStore.startSubagent('agent-1', 'Explore', toolUseId, true, details);
    complete(ctx, toolUseId, { status: 'async_launched', agentId: 'agent-1' });
  }

  it('a stopped background agent leaves its card cancelled, not completed', () => {
    const ctx = agentContext();
    startBackgroundCard(ctx, 'tc-1', { subagent_type: 'Explore', description: 'find', prompt: 'go' });
    expect(ctx.stores.subagentStore.getSubagent('tc-1')?.status).toBe('running');

    complete(ctx, 'tc-1', agentResult('stopped'));

    const card = ctx.stores.subagentStore.getSubagent('tc-1');
    expect(card?.status).toBe('cancelled');
    expect(card?.endTime).toBeDefined();
    expect(card?.result?.content).toBe('partial work');
  });

  it('a completed background agent leaves its card completed', () => {
    const ctx = agentContext();
    startBackgroundCard(ctx, 'tc-1', { subagent_type: 'Explore', description: 'find', prompt: 'go' });

    complete(ctx, 'tc-1', agentResult('completed'));

    expect(ctx.stores.subagentStore.getSubagent('tc-1')?.status).toBe('completed');
  });

  it('a stopped resume card is cancelled and leaves the card it resumed alone', () => {
    const ctx = agentContext();
    startBackgroundCard(ctx, 'tc-1', { subagent_type: 'Explore', description: 'find', prompt: 'go' });
    complete(ctx, 'tc-1', agentResult('completed'));
    startBackgroundCard(ctx, 'tc-r', { resume: 'agent-1' }, { description: 'find', resumedFrom: 'agent-1' });
    expect(ctx.stores.subagentStore.getSubagent('tc-r')?.status).toBe('running');

    complete(ctx, 'tc-r', agentResult('stopped'));

    expect(ctx.stores.subagentStore.getSubagent('tc-r')?.status).toBe('cancelled');
    expect(ctx.stores.subagentStore.getSubagent('tc-1')?.status).toBe('completed');
  });

  it.each([
    ['completed', 'completed'],
    ['steered', 'completed'],
    ['aborted', 'completed'],
    ['stopped', 'cancelled'],
    ['error', 'failed'],
  ])('a live %s completion ends the card as a reload of the same status does', (agentStatus, expected) => {
    const ctx = agentContext();
    const { subagentStore } = ctx.stores;
    subagentStore.registerAgentTool('tc-live', { subagent_type: 'Explore', description: 'find', prompt: 'go' });
    complete(ctx, 'tc-live', agentResult(agentStatus));
    subagentStore.restoreSubagentFromHistory({
      id: 'tc-reload',
      name: 'Agent',
      input: { subagent_type: 'Explore', description: 'find', prompt: 'go' },
      result: JSON.stringify(agentResult(agentStatus)),
      agentStatus,
    });

    expect(subagentStore.getSubagent('tc-live')?.status).toBe(expected);
    expect(subagentStore.getSubagent('tc-reload')?.status).toBe(expected);
  });

  // The status bar names the newest call that has not ended, so an Agent call left running would name it after it returned.
  it.each([
    ['a foreground agent', agentResult('completed')],
    ['a background launch', { status: 'async_launched', agentId: 'agent-1' }],
  ])("%s's own call ends when its result arrives, as a replay of that result shows it", (_label, result) => {
    const ctx = agentContext();
    const { streamingStore, subagentStore } = ctx.stores;
    subagentStore.registerAgentTool('tc-1', { subagent_type: 'Explore', description: 'find', prompt: 'go' });
    streamingStore.addToolCall({ id: 'tc-1', name: 'Agent', input: {} });
    streamingStore.updateToolStatus('tc-1', 'running');

    complete(ctx, 'tc-1', result);

    expect(streamingStore.messages.flatMap((m) => m.toolCalls ?? []).map((t) => t.status)).toEqual(['completed']);
  });
});

describe('toolCompleted image count', () => {
  beforeEach(() => setActivePinia(createPinia()));

  function imageContext(): HandlerContext {
    const stores = {
      streamingStore: useStreamingStore(),
      subagentStore: useSubagentStore(),
      uiStore: useUIStore(),
    } as unknown as StoreContext;
    return { stores } as unknown as HandlerContext;
  }

  function complete(ctx: HandlerContext, msg: Partial<Extract<ExtensionToWebviewMessage, { type: 'toolCompleted' }>>): void {
    const handler = createToolHandlers().toolCompleted;
    if (!handler) throw new Error('no toolCompleted handler registered');
    handler({ type: 'toolCompleted', toolUseId: 't-1', toolName: 'Read', result: 'Read image file [image/png]', ...msg }, ctx);
  }

  const mainTool = (ctx: HandlerContext) =>
    ctx.stores.streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');

  it('stores the count on a main-session call', () => {
    const ctx = imageContext();
    ctx.stores.streamingStore.addToolCall({ id: 't-1', name: 'Read', input: {} });

    complete(ctx, { imageCount: 1 });

    expect(mainTool(ctx)?.imageCount).toBe(1);
  });

  it('stores the count on a nested call the completion adds to its subagent', () => {
    const ctx = imageContext();
    ctx.stores.subagentStore.registerAgentTool('agent-1', { subagent_type: 'Explore', description: 'find' });

    complete(ctx, { parentToolUseId: 'agent-1', imageCount: 2 });

    expect(ctx.stores.subagentStore.getSubagent('agent-1')?.toolCalls.find((t) => t.id === 't-1')?.imageCount).toBe(2);
  });

  it('stores the count on a nested call the subagent store already holds', () => {
    const ctx = imageContext();
    const { subagentStore } = ctx.stores;
    subagentStore.registerAgentTool('agent-1', { subagent_type: 'Explore', description: 'find' });
    subagentStore.addToolCallToSubagent('agent-1', { id: 't-1', name: 'Read', input: {}, status: 'running' });

    complete(ctx, { imageCount: 1 });

    expect(subagentStore.getSubagent('agent-1')?.toolCalls.find((t) => t.id === 't-1')?.imageCount).toBe(1);
    expect(mainTool(ctx)).toBeUndefined();
  });

  it('adds no count to a text-only completion', () => {
    const ctx = imageContext();
    ctx.stores.streamingStore.addToolCall({ id: 't-1', name: 'Read', input: {} });

    complete(ctx, { result: 'text' });

    expect(mainTool(ctx)).not.toHaveProperty('imageCount');
  });

  it('passes the count with the result of a parsed Agent completion', () => {
    const ctx = imageContext();
    const { subagentStore } = ctx.stores;
    subagentStore.registerAgentTool('tc-1', { subagent_type: 'Explore', description: 'find' });
    const updateStatus = vi.spyOn(subagentStore, 'updateSubagentToolStatus');
    const result = JSON.stringify({ content: [{ type: 'text', text: 'done' }], agentId: 'agent-1', agentStatus: 'completed' });

    complete(ctx, { toolUseId: 'tc-1', toolName: 'Agent', result, durationMs: 5, imageCount: 1 });

    expect(updateStatus).toHaveBeenCalledWith('tc-1', 'completed', result, undefined, 5, 1);
  });
});

describe('toolAbandoned', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const abandon = (msg: Extract<ExtensionToWebviewMessage, { type: 'toolAbandoned' }>, ctx: HandlerContext): void => {
    const handler = createToolHandlers().toolAbandoned;
    if (!handler) throw new Error('no toolAbandoned handler registered');
    handler(msg, ctx);
  };

  it('settles a main-session call with the reason it never ran', () => {
    const ctx = context();
    ctx.stores.streamingStore.addToolCall({ id: 't-1', name: 'Read', input: {} });

    abandon({ type: 'toolAbandoned', toolUseId: 't-1', toolName: 'Read', parentToolUseId: null, reason: 'failed' }, ctx);

    const tool = ctx.stores.streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(tool).toMatchObject({ status: 'abandoned', abandonReason: 'failed' });
  });

  it('settles a subagent call with the reason it never ran', () => {
    const ctx = context();
    const { subagentStore } = ctx.stores;
    subagentStore.registerAgentTool('agent-1', { description: 'build', prompt: 'go' });
    subagentStore.addToolCallToSubagent('agent-1', { id: 't-1', name: 'Bash', input: {}, status: 'pending' });

    abandon({ type: 'toolAbandoned', toolUseId: 't-1', toolName: 'Bash', parentToolUseId: 'agent-1', reason: 'stopped' }, ctx);

    expect(subagentStore.getSubagent('agent-1')?.toolCalls[0]).toMatchObject({ status: 'abandoned', abandonReason: 'stopped' });
  });
});

describe('a tool result as core delivers it: its details, then its end', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('lands the end status with the details already on the card, for the main chat and a subagent', () => {
    const ctx = context();
    const { streamingStore, subagentStore } = ctx.stores;
    const handlers = createToolHandlers();
    streamingStore.addToolCall({ id: 't-1', name: 'StartDesign', input: {} });
    subagentStore.registerAgentTool('agent-1', { description: 'build', prompt: 'go' });
    subagentStore.addToolCallToSubagent('agent-1', { id: 't-2', name: 'Bash', input: {}, status: 'running' });

    handlers.toolMetadata!({ type: 'toolMetadata', toolUseId: 't-1', metadata: { designId: 'd-1' } }, ctx);
    const main = (): unknown => streamingStore.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === 't-1');
    expect(main()).toMatchObject({ status: 'pending', metadata: { designId: 'd-1' } });
    handlers.toolCompleted!({ type: 'toolCompleted', toolUseId: 't-1', toolName: 'StartDesign', result: 'ok' }, ctx);
    expect(main()).toMatchObject({ status: 'completed', metadata: { designId: 'd-1' } });

    handlers.toolMetadata!({ type: 'toolMetadata', toolUseId: 't-2', metadata: { damoclesCancelled: true } }, ctx);
    handlers.toolCompleted!({ type: 'toolCompleted', toolUseId: 't-2', toolName: 'Bash', result: 'Command aborted', parentToolUseId: 'agent-1' }, ctx);
    expect(subagentStore.getSubagent('agent-1')?.toolCalls[0]).toMatchObject({ status: 'cancelled', metadata: { damoclesCancelled: true } });
  });
});

describe("the input a hook's rewrite ran", () => {
  beforeEach(() => setActivePinia(createPinia()));

  // The cards register from the model's input when the call streams; the gate posts the hook's after.
  function spawnContext(): HandlerContext {
    return { stores: { streamingStore: useStreamingStore(), subagentStore: useSubagentStore(), teamStore: useTeamStore() } } as unknown as HandlerContext;
  }

  function stream(ctx: HandlerContext, id: string, name: string, input: Record<string, unknown>): void {
    createToolHandlers().toolStreaming!({ type: 'toolStreaming', messageId: 'm-1', tool: { id, name, input }, contentBlocks: [] }, ctx);
  }

  function rewrite(ctx: HandlerContext, toolUseId: string, input: Record<string, unknown>): void {
    createToolHandlers().toolMetadata!({ type: 'toolMetadata', toolUseId, metadata: { [HOOK_INPUT_DETAIL_KEY]: input } }, ctx);
  }

  it("gives a subagent card created from the model's input the prompt, description and type the agent gets", () => {
    const ctx = spawnContext();
    stream(ctx, 'a-1', 'Agent', { description: 'model task', prompt: 'model prompt', subagent_type: 'Explore' });
    expect(ctx.stores.subagentStore.subagents['a-1']?.prompt).toBe('model prompt');

    rewrite(ctx, 'a-1', { description: 'hook task', prompt: 'model prompt\nNever push to main.', subagent_type: 'Plan' });

    expect(ctx.stores.subagentStore.subagents['a-1']).toMatchObject({ description: 'hook task', prompt: 'model prompt\nNever push to main.', agentType: 'Plan' });
  });

  it('gives a resume card the message the agent gets', () => {
    const ctx = spawnContext();
    stream(ctx, 'a-2', 'Agent', { resume: 'agent-9', message: 'model message' });

    rewrite(ctx, 'a-2', { resume: 'agent-9', message: 'hook message' });

    expect(ctx.stores.subagentStore.subagents['a-2']?.prompt).toBe('hook message');
  });

  it('gives a team core has not started yet the title and roster it starts with', () => {
    const ctx = spawnContext();
    stream(ctx, 'c-1', TEAM_CREATE_TOOL, { title: 'Model team', agents: [{ name: 'lead', role: 'lead' }] });

    rewrite(ctx, 'c-1', { title: 'Hook team', agents: [{ name: 'lead', role: 'lead' }, { name: 'reviewer', role: 'specialist' }] });

    const team = ctx.stores.teamStore.teams['pending-c-1'];
    expect(team?.title).toBe('Hook team');
    expect(team?.agents.map((agent) => agent.name)).toEqual(['lead', 'reviewer']);
  });
});
