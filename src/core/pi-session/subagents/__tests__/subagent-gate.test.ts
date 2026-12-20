import { beforeAll, describe, it, expect, vi } from 'vitest';
import * as path from 'path';
import type { ToolCallEvent } from '@earendil-works/pi-coding-agent';
import { runPermissionGate, buildCanUseToolContext, type GatePermissionContext } from '../../permission-gate';
import { POLICY_BLOCK_MARKER } from '../../../../shared/types/constants';
import type { PermissionHandler, PermissionResult } from '../../../permission-handler';
import { createSubagentExtensionFactory } from '../subagent-extension-factory';
import { isPlanFilePath } from '../../../file-below';
import { ShellCancelStore } from '../../tools/shell-cancel-registry';
import { takeTerminatedCalls } from '../../terminated-calls';
import type { PreToolUseHookGate } from '../../permission-gate';
import { initPiLoader } from '../../pi-loader';
import { bindSessionRegistry, ownDefinition } from '../../tool-identity';

// A nested session's tool-call context, its registry bound as `createSubagentSession` binds it: pi's built-ins with the metadata
// pi gives them, and a definition Damocles handed pi.
function nestedHookCtx() {
  const sessionManager = { getSessionId: () => 'nested' };
  const builtin = (name: string) => ({ name, definition: { name, parameters: { type: 'object' } }, sourceInfo: { path: `builtin:${name}`, source: 'builtin', scope: 'temporary', origin: 'top-level', baseDir: undefined } });
  const tools = [builtin('read'), builtin('bash'), { name: 'Edit', definition: ownDefinition({ name: 'Edit', parameters: { type: 'object' } }), sourceInfo: { path: '<sdk:Edit>', source: 'sdk', scope: 'temporary', origin: 'top-level', baseDir: undefined } }];
  bindSessionRegistry({ sessionManager, getToolDefinition: (name) => tools.find((tool) => tool.name === name)?.definition, getAllTools: () => tools });
  return { signal: undefined, sessionManager };
}

// the gate's control-file check reads pi's bin folder from pi
beforeAll(async () => {
  await initPiLoader();
});

function ev(toolName: string, toolCallId: string, input: Record<string, unknown> = {}): ToolCallEvent {
  return { type: 'tool_call', toolName, toolCallId, input } as unknown as ToolCallEvent;
}

function makeGate(plan: boolean) {
  const canUseTool = vi.fn<PermissionHandler['canUseTool']>(async (): Promise<PermissionResult> => ({ behavior: 'allow', updatedInput: {} }));
  const ctx: GatePermissionContext = {
    permissionHandler: { canUseTool, decide: vi.fn(() => 'allow' as const), matchRule: vi.fn(async () => null), isPlanFile: isPlanFilePath, sessionCwd: () => process.cwd() } as unknown as GatePermissionContext['permissionHandler'],
    isPlanMode: () => plan,
    shellCancel: new ShellCancelStore().forContext(() => undefined),
  };
  return { ctx, canUseTool };
}

describe('nested subagent gate routing', () => {
  it('buildCanUseToolContext defaults parentToolUseId to null, and carries it when supplied', () => {
    expect(buildCanUseToolContext('t1', undefined).parentToolUseId).toBeNull();
    expect(buildCanUseToolContext('t1', undefined, 'parent-99').parentToolUseId).toBe('parent-99');
  });

  it('stamps the spawning Agent tool-call id as parentToolUseId on the subagent write approval', async () => {
    const { ctx, canUseTool } = makeGate(false);
    await runPermissionGate(ev('Edit', 'nested-call', { file_path: '/a', old_string: 'a', new_string: 'b' }), ctx, undefined, 'agent-parent-1');
    expect(canUseTool).toHaveBeenCalledTimes(1);
    const passedCtx = canUseTool.mock.calls[0]![2];
    expect(passedCtx.parentToolUseId).toBe('agent-parent-1');
    expect(passedCtx.toolUseID).toBe('nested-call');
  });

  it('inherit-parent-mode: a subagent write is blocked when the panel is in plan mode', async () => {
    const { ctx, canUseTool } = makeGate(true);
    const result = await runPermissionGate(ev('write', 'nested-call', { path: '/a', content: 'x' }), ctx, undefined, 'agent-parent-1');
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('a nested GenerateImage asks under the agent\'s call, and is blocked in plan mode and for a read-only agent', async () => {
    const input = { prompt: 'a fox', file_path: 'fox.png' };
    const asks = makeGate(false);
    expect(await runPermissionGate(ev('GenerateImage', 'nested-img', input), asks.ctx, undefined, 'agent-parent-1')).toBeUndefined();
    expect(asks.canUseTool.mock.calls[0]![2]).toMatchObject({ toolUseID: 'nested-img', parentToolUseId: 'agent-parent-1' });
    for (const [plan, readOnlyShell] of [[true, false], [false, true]] as const) {
      const { ctx, canUseTool } = makeGate(plan);
      const result = await runPermissionGate(ev('GenerateImage', 'nested-img', input), { ...ctx, readOnlyShell }, undefined, 'agent-parent-1');
      expect(result?.block, `plan ${plan}`).toBe(true);
      expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
      expect(canUseTool).not.toHaveBeenCalled();
    }
  });

  it('a subagent read is auto-allowed (no approval prompt)', async () => {
    const { ctx, canUseTool } = makeGate(false);
    const result = await runPermissionGate(ev('read', 'nested-call', { path: '/a.ts' }), ctx, undefined, 'agent-parent-1');
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
  });
});

describe('nested agents and the parent turn checkpoint', () => {
  it('holds a nested file change until the parent turn baseline lands, and never a nested read', async () => {
    let releaseBaseline!: () => void;
    const parentBaseline = new Promise<void>((resolve) => { releaseBaseline = resolve; });
    const waited: string[] = [];
    const { ctx } = makeGate(false);
    const handlers: Record<string, (event: unknown, hookCtx: unknown) => Promise<unknown>> = {};
    createSubagentExtensionFactory({
      ...ctx,
      parentToolUseId: 'agent-parent-1',
      showGateDetails: () => undefined,
      stopSignal: new AbortController().signal,
      deferrableToolNames: [],
      checkpointBaseline: {
        folder: path.resolve('/'),
        wait: async (_signal, toolName) => {
          waited.push(toolName);
          await parentBaseline;
        },
      },
    })({ on: (event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) => { handlers[event] = handler; } } as never);
    const hookCtx = nestedHookCtx();

    await handlers['tool_call']!(ev('read', 'r1', { path: '/a.ts' }), hookCtx);
    let settled = false;
    // not '/a', which pi reads on Windows as the Git Bash spelling of A:\
    const edit = handlers['tool_call']!(ev('Edit', 'e1', { file_path: path.join(path.resolve('/'), 'a.txt'), old_string: 'a', new_string: 'b' }), hookCtx).then(() => { settled = true; });
    await vi.waitFor(() => expect(waited).toEqual(['Edit']));
    expect(settled).toBe(false);
    releaseBaseline();
    await edit;
    expect(waited).toEqual(['Edit']);
  });
});

describe('nested shell cancel entries', () => {
  it('drops the entry of a shell call that ends without executing, as when another extension blocks it', async () => {
    const store = new ShellCancelStore();
    const shellCancel = store.forContext(() => undefined);
    const admit = vi.spyOn(shellCancel, 'admit');
    const handlers: Record<string, (event: unknown, hookCtx: unknown) => unknown> = {};
    createSubagentExtensionFactory({ ...makeGate(false).ctx, shellCancel, parentToolUseId: 'agent-parent-1', showGateDetails: () => undefined, stopSignal: new AbortController().signal, deferrableToolNames: [] })(
      { on: (event: string, handler: (e: unknown, c: unknown) => unknown) => { handlers[event] = handler; } } as never,
    );
    const hookCtx = nestedHookCtx();

    expect(await handlers['tool_call']!(ev('bash', 'b1', { command: 'make' }), hookCtx)).toBeUndefined();
    expect(admit).toHaveLastReturnedWith(expect.any(AbortSignal));
    handlers['tool_execution_end']!({ type: 'tool_execution_end', toolCallId: 'b1', toolName: 'bash', result: { content: [] }, isError: true }, hookCtx);

    expect(store.cancel('b1')).toBe(false);
  });
});

describe('terminating blocks recorded for the nested run', () => {
  const edit = ev('Edit', 'e1', { file_path: '/a', old_string: 'a', new_string: 'b' });
  const NESTED = { id: 'nested', recordsTerminated: true } as const;

  it('records a rejection the user left without a note, under the nested session, and not one with a note', async () => {
    const { ctx, canUseTool } = makeGate(false);
    canUseTool.mockResolvedValueOnce({ behavior: 'deny', message: 'User denied', interrupt: true });
    expect(await runPermissionGate(edit, ctx, undefined, 'agent-parent-1', undefined, NESTED)).toMatchObject({ block: true, terminate: true });
    expect(takeTerminatedCalls('nested')).toEqual([{ toolCallId: 'e1', toolName: 'Edit', cause: 'user' }]);

    canUseTool.mockResolvedValueOnce({ behavior: 'deny', message: 'use the other file' });
    expect(await runPermissionGate(edit, ctx, undefined, 'agent-parent-1', undefined, NESTED)).not.toHaveProperty('terminate');
    expect(takeTerminatedCalls('nested')).toEqual([]);
  });

  it('records a PreToolUse deny that opted in to terminate as a hook rejection', async () => {
    const { ctx } = makeGate(false);
    const preToolUse: PreToolUseHookGate = {
      run: async () => ({ decision: 'deny', terminate: true, reason: 'no edits today', finalInput: {}, mutated: false, anyFailed: false, systemMessages: [] }),
      onDecision: () => {},
      notify: () => {},
      stashContext: () => {},
    };
    expect(await runPermissionGate(edit, ctx, undefined, 'agent-parent-1', preToolUse, NESTED)).toMatchObject({ block: true, terminate: true });
    expect(takeTerminatedCalls('nested')).toEqual([{ toolCallId: 'e1', toolName: 'Edit', cause: 'hook' }]);
  });
});
