import { afterEach, describe, expect, it } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { stoppedOnBranch } from '../session-store/turn-stopped';
import { registerAbortSettledCallRecord } from '../stopped-tool-result';
import { realPiSessions } from './real-pi-fixtures';

/**
 * pi 1.10.0 answers each call an abort skipped (`agent-loop.js:481-487`), and runs extension `tool_execution_end` handlers
 * before session listeners get the event (`agent-session.js:828-829`). The turn-stopped record a handler writes there is
 * what every transcript, live and reloaded, decides a stopped call from.
 */
const pis = realPiSessions();
afterEach(async () => {
  await pis.dispose();
});

const executed: string[] = [];
const probe = {
  name: 'PowerShell',
  label: 'PowerShell',
  description: 'Run a PowerShell command',
  parameters: Type.Object({ command: Type.String() }),
  execute: async (toolCallId: string) => {
    executed.push(toolCallId);
    return { content: [{ type: 'text', text: 'ran' }], details: {} };
  },
} as unknown as ToolDefinition;

const batch = fauxAssistantMessage(
  ['c1', 'c2', 'c3'].map((id) => fauxToolCall('PowerShell', { command: `echo ${id}` }, { id })),
  { stopReason: 'toolUse' },
);

describe('a batch an extension aborts, on real pi', () => {
  it('starts and ends every skipped call unexecuted, with its record on the branch before listeners get the end', async () => {
    const order: string[] = [];
    const { session } = await pis.boot(probe, [batch, fauxAssistantMessage('done')], (pi) => {
      pi.on('tool_call', (event, ctx) => {
        if (event.toolCallId === 'c1') ctx.abort();
        return undefined;
      });
      registerAbortSettledCallRecord(pi);
      pi.on('tool_execution_end', (event) => {
        order.push(`extension ${event.toolCallId}`);
      });
    });
    const ends: Array<{ id: string; durationMs: number | undefined; recorded: boolean }> = [];
    session.subscribe((event) => {
      if (event.type === 'tool_execution_start') order.push(`start ${event.toolCallId}`);
      if (event.type !== 'tool_execution_end') return;
      order.push(`listener ${event.toolCallId}`);
      ends.push({ id: event.toolCallId, durationMs: event.durationMs, recorded: stoppedOnBranch(session.sessionManager.getBranch()).toolCallIds.has(event.toolCallId) });
    });

    executed.length = 0;
    await session.prompt('go');

    expect(executed).toEqual([]);
    expect(ends).toEqual(['c1', 'c2', 'c3'].map((id) => ({ id, durationMs: undefined, recorded: true })));
    expect(order).toEqual(['c1', 'c2', 'c3'].flatMap((id) => [`start ${id}`, `extension ${id}`, `listener ${id}`]));
  }, 30_000);
});
