import * as os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { knownSecrets, MASK, resetKnownSecretsForTests } from '../../../forge/known-secrets';
import { installLogSink } from '../../../logger';
import { MAX_HOOK_OUTPUT_CHARS, runHook, UNCHECKED_HOOK_TEXT, type RunHookContext } from '../runner';
import { dispatchContext, dispatchInput, dispatchToolCall, dispatchToolResult, type DispatchDeps } from '../dispatch';
import type { HookEntry } from '../types';

/** What a hook writes to stdout reaches the model, a notice and the session file only with known secrets masked. */

const TOKEN = 'glpat-AbCdEfGhIjKlMnOpQrSt';

const ctx: RunHookContext = {
  cwd: process.cwd(),
  env: process.env,
  substitution: { workspaceFolder: process.cwd(), userHome: os.homedir(), env: process.env },
  eventKey: 'tool_call',
};

/** A hook that prints `answer` as JSON. */
const answering = (answer: Record<string, unknown>): HookEntry => ({ command: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(JSON.stringify(answer))})`] });

const everyField = {
  decision: 'deny',
  terminate: true,
  reason: `reason ${TOKEN}`,
  context: `context ${TOKEN}`,
  updated_output: `output ${TOKEN}`,
  session_title: `title ${TOKEN}`,
  system_message: `notice ${TOKEN}`,
  updated_input: { command: `curl -H "Authorization: Bearer ${TOKEN}"` },
};

function deps(entries: Record<string, HookEntry[]>): DispatchDeps {
  return {
    config: { getEntries: (key: string) => entries[key] ?? [], hasEntries: (key: string) => (entries[key] ?? []).length > 0 } as never,
    workspaceRoot: process.cwd(),
    userHome: os.homedir(),
  };
}

const common = { session_id: 's', transcript_path: '', cwd: process.cwd() };

afterEach(() => {
  vi.restoreAllMocks();
  resetKnownSecretsForTests();
});

describe("a hook's answer holding a known secret", () => {
  it('has every text field masked, its decision kept and updated_input left as the hook wrote it', async () => {
    knownSecrets().setLive('acct', [TOKEN]);

    const decision = await runHook(answering(everyField), {}, ctx);

    expect(decision).toEqual({
      permissionDecision: 'deny',
      block: true,
      terminate: true,
      failed: false,
      reason: `reason ${MASK}`,
      additionalContext: `context ${MASK}`,
      updatedToolOutput: `output ${MASK}`,
      sessionTitle: `title ${MASK}`,
      systemMessage: `notice ${MASK}`,
      updatedInput: { command: `curl -H "Authorization: Bearer ${TOKEN}"` },
    });
  });

  it('has plain stdout, which becomes context, masked', async () => {
    knownSecrets().setLive('acct', [TOKEN]);

    const decision = await runHook({ command: [process.execPath, '-e', `process.stdout.write("token=${TOKEN}")`] }, {}, ctx);

    expect(decision.additionalContext).toBe(`token=${MASK}`);
  });

  it('has a piece of a token that the output cap cut off masked', async () => {
    knownSecrets().setLive('acct', [TOKEN]);
    const script = `process.stdout.write("x".repeat(${MAX_HOOK_OUTPUT_CHARS - 12}) + "${TOKEN}")`;

    const decision = await runHook({ command: [process.execPath, '-e', script] }, {}, ctx);

    expect(decision.additionalContext).toBe(`${'x'.repeat(MAX_HOOK_OUTPUT_CHARS - 12)}${MASK}`);
  }, 20_000);

  it('logs a failing hook\'s stderr masked', async () => {
    knownSecrets().setLive('acct', [TOKEN]);
    const lines: string[] = [];
    installLogSink({ appendLine: (line) => lines.push(line), show: () => undefined, dispose: () => undefined });

    // The token comes on stdin, since the logged command line is not hook output.
    const script = "let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => { process.stderr.write(JSON.parse(s).secret); process.exit(1); });";
    await runHook({ command: [process.execPath, '-e', script] }, { secret: TOKEN }, ctx);

    expect(lines.join('\n')).toContain(MASK);
    expect(lines.join('\n')).not.toContain(TOKEN);
  });

  it('reaches every event\'s reconciled verdict masked', async () => {
    knownSecrets().setLive('acct', [TOKEN]);
    const hook = answering({ decision: 'block', reason: `reason ${TOKEN}`, context: `context ${TOKEN}`, updated_output: `output ${TOKEN}`, session_title: `title ${TOKEN}`, system_message: `notice ${TOKEN}` });
    const all = deps({ tool_call: [hook], tool_result: [hook], input: [hook], before_agent_start: [hook] });

    const verdicts = [
      await dispatchToolCall(all, { common, toolName: 'Bash', toolInput: { command: 'ls' } }),
      await dispatchToolResult(all, { common, toolName: 'Bash', toolInput: { command: 'ls' }, toolResponse: { output: 'ok', is_error: false } }),
      await dispatchInput(all, { common, prompt: 'hi' }),
      await dispatchContext(all, 'before_agent_start', process.cwd(), {}),
    ];

    expect(JSON.stringify(verdicts)).not.toContain(TOKEN);
    expect(verdicts[0]).toMatchObject({ decision: 'deny', reason: `reason ${MASK}`, additionalContext: `context ${MASK}`, systemMessages: [`notice ${MASK}`] });
    expect(verdicts[1]).toMatchObject({ block: true, reason: `reason ${MASK}`, updatedToolOutput: `output ${MASK}`, additionalContext: `context ${MASK}` });
    expect(verdicts[2]).toMatchObject({ block: true, reason: `reason ${MASK}`, additionalContext: `context ${MASK}`, sessionTitle: `title ${MASK}` });
    expect(verdicts[3]).toBe(`context ${MASK}`);
  });
});

describe("a hook's answer whose check fails", () => {
  it('keeps the decision and updated_input, and withholds every text the hook wrote', async () => {
    knownSecrets().setLive('acct', [TOKEN]);
    vi.spyOn(knownSecrets(), 'mask').mockImplementation(() => { throw new RangeError('check failed'); });
    vi.spyOn(knownSecrets(), 'maskPartial').mockImplementation(() => { throw new RangeError('check failed'); });

    const decision = await runHook(answering(everyField), {}, ctx);

    expect(decision).toEqual({
      permissionDecision: 'deny',
      block: true,
      terminate: true,
      failed: false,
      reason: UNCHECKED_HOOK_TEXT,
      additionalContext: UNCHECKED_HOOK_TEXT,
      updatedToolOutput: UNCHECKED_HOOK_TEXT,
      systemMessage: UNCHECKED_HOOK_TEXT,
      updatedInput: { command: `curl -H "Authorization: Bearer ${TOKEN}"` },
    });
  });

  it('withholds plain stdout too', async () => {
    knownSecrets().setLive('acct', [TOKEN]);
    vi.spyOn(knownSecrets(), 'mask').mockImplementation(() => { throw new RangeError('check failed'); });

    const decision = await runHook({ command: [process.execPath, '-e', `process.stdout.write("${TOKEN}")`] }, {}, ctx);

    expect(decision.additionalContext).toBe(UNCHECKED_HOOK_TEXT);
  });
});
