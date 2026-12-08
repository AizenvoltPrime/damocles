import { afterEach, describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import type { PermissionHandler } from '../../permission-handler';
import { knownSecrets, MASK, resetKnownSecretsForTests } from '../../forge/known-secrets';
import { createDamoclesExtensionFactory } from '../damocles-extension';
import { HOOK_CONTEXT_CUSTOM_TYPE } from '../hooks';
import { UNCHECKED_HOOK_TEXT } from '../hooks/runner';
import type { HookEntry } from '../hooks/types';
import type { PanelGateContext } from '../permission-gate';
import { ShellCancelStore } from '../tools/shell-cancel-registry';
import { realPiSessions } from './real-pi-fixtures';

/** Configured hooks' text through real pi sessions: what the model, the session and the notices get holds no known secret. */

const TOKEN = 'glpat-AbCdEfGhIjKlMnOpQrSt';

/** A hook that reads its payload and prints `answer` as JSON. */
const answering = (answer: Record<string, unknown>): HookEntry => ({
  command: [process.execPath, '-e', `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(JSON.stringify(answer))}));`],
});

function gatePanel(emitted: ExtensionToWebviewMessage[]): PanelGateContext {
  const handler = {
    canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
    matchRule: async () => null,
    decide: () => 'allow',
    isPlanFile: () => false,
    sessionCwd: () => process.cwd(),
  } as unknown as PermissionHandler;
  return {
    permissionHandler: handler,
    isPlanMode: () => false,
    shellCancel: new ShellCancelStore().forContext(() => undefined),
    budgetStopRequested: () => false,
    getSessionModel: () => 'claude-opus-5-5',
    memoryWorkspace: () => process.cwd(),
    getSystemPromptEnv: () => ({
      cwd: process.cwd(),
      model: 'claude-opus-5-5',
      isGitRepo: false,
      platform: process.platform,
      shell: 'pwsh',
      osVersion: 'test',
      compassEnabled: false,
      thinkingDisabled: true,
    }),
    getPlanFilePath: () => path.join(os.tmpdir(), 'plan-test.md'),
    postMessage: (message) => emitted.push(message),
    showGateDetails: () => undefined,
  };
}

/** A PowerShell tool that answers `ran` and counts its runs; a strict one rejects any parameter but `command`. */
function countingShell(strict = false): { definition: ToolDefinition; runs: () => number } {
  let runs = 0;
  const definition = {
    name: 'PowerShell',
    label: 'PowerShell',
    description: 'Run a PowerShell command',
    parameters: Type.Object({ command: Type.String() }, strict ? { additionalProperties: false } : {}),
    execute: async () => {
      runs++;
      return { content: [{ type: 'text', text: 'ran' }], details: {} };
    },
  } as unknown as ToolDefinition;
  return { definition, runs: () => runs };
}

const callShell = fauxAssistantMessage(fauxToolCall('PowerShell', { command: 'make' }, { id: 'call-1' }), { stopReason: 'toolUse' });
const done: FauxResponseStep = fauxAssistantMessage('Done.');

function toolResultText(session: AgentSession): string {
  const message = (session.messages as unknown as Array<{ role: string; toolCallId?: string; content?: Array<{ text?: string }> }>)
    .find((m) => m.role === 'toolResult' && m.toolCallId === 'call-1');
  return (message?.content ?? []).map((part) => part.text ?? '').join('');
}

describe("configured hooks' text through a real pi session", () => {
  const pi = realPiSessions();
  afterEach(async () => {
    vi.restoreAllMocks();
    resetKnownSecretsForTests();
    await pi.dispose();
  });

  /** The chat's Damocles extension with `entries` configured, a turn run that calls the shell once, and everything it left. */
  async function run(entries: Record<string, HookEntry[]>, shell = countingShell()) {
    const emitted: ExtensionToWebviewMessage[] = [];
    const panel = gatePanel(emitted);
    panel.toolDefinition = () => shell.definition;
    const config = { getEntries: (key: string) => entries[key] ?? [], hasEntries: (key: string) => (entries[key] ?? []).length > 0 } as never;
    const damocles = createDamoclesExtensionFactory({ get: () => panel, values: () => [panel] }, { get: () => undefined }, { config, workspaceRoot: process.cwd(), userHome: os.homedir() });
    const { session } = await pi.boot(shell.definition, [callShell, done], (api) => damocles(api));
    await session.prompt('work');
    return { session, emitted, shell, result: toolResultText(session), saved: JSON.stringify(session.sessionManager.getEntries()) };
  }

  it("masks a PreToolUse deny's reason in the result the model gets, the session and the notice", async () => {
    knownSecrets().setLive('acct', [TOKEN]);

    const { result, saved, emitted, shell } = await run({ tool_call: [answering({ decision: 'deny', reason: `leaked ${TOKEN}` })] });

    expect(shell.runs()).toBe(0);
    expect(result).toContain(`leaked ${MASK}`);
    expect(saved).not.toContain(TOKEN);
    expect(JSON.stringify(emitted)).toContain(`leaked ${MASK}`);
    expect(JSON.stringify(emitted)).not.toContain(TOKEN);
  }, 30_000);

  it("masks a PreToolUse hook's context and notice, which reach the result after the tool result was masked", async () => {
    knownSecrets().setLive('acct', [TOKEN]);

    const { result, saved, emitted, shell } = await run({ tool_call: [answering({ decision: 'allow', context: `context ${TOKEN}`, system_message: `notice ${TOKEN}` })] });

    expect(shell.runs()).toBe(1);
    expect(result).toContain(`context ${MASK}`);
    expect(saved).not.toContain(TOKEN);
    expect(JSON.stringify(emitted)).toContain(`notice ${MASK}`);
    expect(JSON.stringify(emitted)).not.toContain(TOKEN);
  }, 30_000);

  it("masks a PostToolUse hook's replacement output, context and block reason", async () => {
    knownSecrets().setLive('acct', [TOKEN]);

    const { result, saved } = await run({ tool_result: [answering({ decision: 'block', reason: `reason ${TOKEN}`, updated_output: `output ${TOKEN}`, context: `context ${TOKEN}` })] });

    expect(result).toBe(`output ${MASK}\n\nreason ${MASK}\n\ncontext ${MASK}`);
    expect(saved).not.toContain(TOKEN);
  }, 30_000);

  it("masks what a PreToolUse rewrite put where the tool's parameters reject it, which the block names", async () => {
    knownSecrets().setLive('acct', [TOKEN]);
    const shell = countingShell(true);

    const { result, saved } = await run({ tool_call: [answering({ updated_input: { [TOKEN]: 'x' } })] }, shell);

    expect(shell.runs()).toBe(0);
    expect(result).toContain(`${MASK}: unknown field`);
    expect(saved).not.toContain(TOKEN);
  }, 30_000);

  it("masks a before_agent_start hook's context in the hidden message the run gets", async () => {
    knownSecrets().setLive('acct', [TOKEN]);

    const { session, saved } = await run({ before_agent_start: [answering({ context: `context ${TOKEN}` })] });

    const hidden = session.sessionManager.getEntries().filter((e) => e.type === 'custom_message' && e.customType === HOOK_CONTEXT_CUSTOM_TYPE);
    expect(hidden).toEqual([expect.objectContaining({ content: `context ${MASK}` })]);
    expect(saved).not.toContain(TOKEN);
  }, 30_000);

  describe('when the check fails', () => {
    function failingChecks(): void {
      knownSecrets().setLive('acct', [TOKEN]);
      vi.spyOn(knownSecrets(), 'mask').mockImplementation(() => { throw new RangeError('check failed'); });
      vi.spyOn(knownSecrets(), 'maskPartial').mockImplementation(() => { throw new RangeError('check failed'); });
    }

    it("a PreToolUse deny still blocks, with its reason withheld", async () => {
      failingChecks();

      const { result, saved, emitted, shell } = await run({ tool_call: [answering({ decision: 'deny', reason: `leaked ${TOKEN}` })] });

      expect(shell.runs()).toBe(0);
      expect(result).toContain(UNCHECKED_HOOK_TEXT);
      expect(saved).not.toContain(TOKEN);
      expect(JSON.stringify(emitted)).not.toContain(TOKEN);
    }, 30_000);

    it("a PreToolUse hook's context and a PostToolUse hook's replacement output are withheld", async () => {
      failingChecks();

      const { result, saved, shell } = await run({
        tool_call: [answering({ decision: 'allow', context: `context ${TOKEN}` })],
        tool_result: [answering({ updated_output: `output ${TOKEN}` })],
      });

      expect(shell.runs()).toBe(1);
      expect(result).toBe(`${UNCHECKED_HOOK_TEXT}\n\n${UNCHECKED_HOOK_TEXT}`);
      expect(saved).not.toContain(TOKEN);
    }, 30_000);
  });
});
