import { StringDecoder } from 'node:string_decoder';
import { knownSecrets, MASK } from '../../forge/known-secrets';
import { log } from '../../logger';
import { processLauncher } from '../../process-launcher';
import { maskedText } from '../known-secret-masking';
import type { HookEntry, HookDecision, HookText } from './types';
import { emptyDecision } from './types';
import { substituteCommand, type SubstitutionContext } from './substitute';

/** Claude Code's default hook timeout. */
export const DEFAULT_HOOK_TIMEOUT_MS = 60_000;

/** Upper bound on a configured `timeoutMs`: a typo'd huge value would otherwise stall the turn (dispatch
 *  is serial, so the gate blocks on it) until it elapsed. */
export const MAX_HOOK_TIMEOUT_MS = 600_000;

/** Hard cap on captured stdout/stderr so a runaway hook can't spike memory (output beyond is dropped). */
export const MAX_HOOK_OUTPUT_CHARS: number = 10 * 1024 * 1024;

/** Everything the runner needs beyond the entry + payload: spawn cwd/env + substitution + the event key. */
export interface RunHookContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  substitution: SubstitutionContext;
  eventKey: string;
}

interface SpawnOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
}

function describeCommand(command: string | string[]): string {
  return Array.isArray(command) ? command.join(' ') : command;
}

/** A one-line decision summary for the transparency log (FR-16). */
function summarizeDecision(decision: HookDecision): string {
  const parts: string[] = [];
  if (decision.permissionDecision) parts.push(decision.permissionDecision);
  else if (decision.block) parts.push('block');
  if (decision.updatedInput) parts.push('updatedInput');
  if (decision.updatedToolOutput !== undefined) parts.push('updatedToolOutput');
  if (decision.additionalContext) parts.push('+context');
  if (decision.sessionTitle) parts.push('sessionTitle');
  if (decision.failed) parts.push('failed');
  return parts.length ? parts.join(',') : 'no-op';
}

function spawnHook(
  command: string | string[],
  payload: Record<string, unknown>,
  ctx: RunHookContext,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<SpawnOutcome> {
  return new Promise<SpawnOutcome>((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: true });
      return;
    }
    // Serialize BEFORE spawning: `payload` carries pi-controlled values (`event.details`), so a circular
    // ref or BigInt would throw here — fail-soft without leaving an orphaned child + pending timer.
    let serializedPayload: string;
    try {
      serializedPayload = JSON.stringify(payload);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const hook = processLauncher().launch({
      file: Array.isArray(command) ? command[0]! : command,
      args: Array.isArray(command) ? command.slice(1) : [],
      cwd: ctx.cwd,
      env: ctx.env,
      shell: !Array.isArray(command),
      // POSIX: the hook leads its own process group, so a tree kill reaches its descendants too.
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    // The timeout and an abort settle at once rather than at `closed`, so the caller never waits for the tree to die.
    const timer = setTimeout(() => {
      hook.kill({ tree: true });
      finish(() => resolve({ exitCode: 0, stdout, stderr, timedOut: true, cancelled: false }));
    }, timeoutMs);
    function onAbort(): void {
      hook.kill({ tree: true });
      finish(() => resolve({ exitCode: 0, stdout, stderr, timedOut: false, cancelled: true }));
    }
    function finish(settle: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    // A decoder per stream, so a multi-byte character split across two chunks isn't corrupted into U+FFFD
    // (which would make otherwise-valid JSON stdout unparseable).
    const stdoutText = new StringDecoder('utf8');
    const stderrText = new StringDecoder('utf8');
    // Slice to the remaining budget so a single huge write can't overshoot the cap by a full chunk.
    hook.onData('stdout', (chunk) => {
      if (stdout.length < MAX_HOOK_OUTPUT_CHARS) stdout += stdoutText.write(chunk).slice(0, MAX_HOOK_OUTPUT_CHARS - stdout.length);
    });
    hook.onData('stderr', (chunk) => {
      if (stderr.length < MAX_HOOK_OUTPUT_CHARS) stderr += stderrText.write(chunk).slice(0, MAX_HOOK_OUTPUT_CHARS - stderr.length);
    });

    void Promise.all([hook.exited, hook.closed]).then(
      ([exit]) => finish(() => {
        // a trailing partial character becomes U+FFFD rather than vanishing
        if (stdout.length < MAX_HOOK_OUTPUT_CHARS) stdout += stdoutText.end().slice(0, MAX_HOOK_OUTPUT_CHARS - stdout.length);
        if (stderr.length < MAX_HOOK_OUTPUT_CHARS) stderr += stderrText.end().slice(0, MAX_HOOK_OUTPUT_CHARS - stderr.length);
        resolve({ exitCode: exit.code ?? 0, stdout, stderr, timedOut: false, cancelled: false });
      }),
      (err: Error) => finish(() => reject(err)),
    );

    hook.end(serializedPayload);
  });
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Interpret a parsed response object against the native (flat, snake_case) output contract:
 * `decision` ∈ allow|deny|block|ask, `reason`, `terminate`, `updated_input`, `updated_output`, `context`,
 * `session_title`, `system_message`. One name per field — no nesting, no aliases.
 */
function decisionFromJson(json: Record<string, unknown>): HookDecision {
  const decision = emptyDecision();

  const verdict = json['decision'];
  if (verdict === 'allow' || verdict === 'deny' || verdict === 'ask') {
    decision.permissionDecision = verdict;
    if (verdict === 'deny') decision.block = true;
  } else if (verdict === 'block') {
    decision.block = true;
  }
  const reason = asString(json['reason']);
  if (reason) decision.reason = reason;

  if (json['terminate'] === true) decision.terminate = true;

  const updatedInput = json['updated_input'];
  if (updatedInput && typeof updatedInput === 'object' && !Array.isArray(updatedInput)) {
    decision.updatedInput = updatedInput as Record<string, unknown>;
  }

  const context = asString(json['context']);
  if (context && context.length > 0) decision.additionalContext = context;

  const updatedOutput = asString(json['updated_output']);
  if (updatedOutput !== undefined) decision.updatedToolOutput = updatedOutput;

  const sessionTitle = asString(json['session_title']);
  if (sessionTitle && sessionTitle.trim().length > 0) decision.sessionTitle = sessionTitle.trim();

  const systemMessage = asString(json['system_message']);
  if (systemMessage && systemMessage.length > 0) decision.systemMessage = systemMessage;

  return decision;
}

/**
 * Map a child's exit code + stdout onto a normalized `HookDecision`. Pure — no logging or I/O — so it is
 * unit-testable in isolation. Decisions come ONLY from the stdout JSON contract: the exit code is health,
 * so any non-zero exit is fail-soft (logged, no effect) and can never silently block. Plain (non-JSON)
 * stdout becomes context. (Infra failures — spawn error / timeout — set `failed` in `runHook`, which the
 * gate upgrades to fail-closed for write/shell, extension and non-read-only MCP tools; that is a safety property, not an exit-code convention.)
 */
export function parseHookOutput(exitCode: number, stdout: string, _stderr: string): HookDecision {
  if (exitCode !== 0) return emptyDecision();
  const trimmed = stdout.trim();
  if (!trimmed) return emptyDecision();
  const json = tryParseObject(trimmed);
  if (!json) return { ...emptyDecision(), additionalContext: trimmed };
  return decisionFromJson(json);
}

// what a hook's text says in place of itself when its check failed: the hook's decision stands, its text never passes unchecked
export const UNCHECKED_HOOK_TEXT: string = `${MASK} Damocles could not check this hook's output for secrets, so its text was withheld.`;

// Every HookText field and what it holds when its check failed; undefined drops the field.
const WITHHELD_TEXT: Readonly<Record<keyof HookText, string | undefined>> = {
  reason: UNCHECKED_HOOK_TEXT,
  additionalContext: UNCHECKED_HOOK_TEXT,
  updatedToolOutput: UNCHECKED_HOOK_TEXT,
  systemMessage: UNCHECKED_HOOK_TEXT,
  sessionTitle: undefined,
};

const HOOK_TEXT_KEYS = Object.keys(WITHHELD_TEXT) as ReadonlyArray<keyof HookText>;

/**
 * `decision` with known secrets masked in every text field (docs/invariants.md "GitHub and GitLab accounts"), its control
 * fields and `updatedInput` as they were. A failed check withholds every text field and keeps the decision. Never throws.
 */
export function maskHookText(decision: HookDecision, mask: (text: string) => string): HookDecision {
  try {
    const masked: HookText = {};
    for (const key of HOOK_TEXT_KEYS) {
      const text = decision[key];
      if (text !== undefined) masked[key] = mask(text);
    }
    return { ...decision, ...masked };
  } catch (err) {
    log('[known-secrets] masking a hook\'s output failed, so its text was withheld: %s', err instanceof Error ? err.name : typeof err);
    const withheld: HookDecision = { ...decision };
    for (const key of HOOK_TEXT_KEYS) {
      if (decision[key] === undefined) continue;
      const text = WITHHELD_TEXT[key];
      if (text === undefined) delete withheld[key];
      else withheld[key] = text;
    }
    return withheld;
  }
}

/** The mask for text read from a hook's `output`: one the output cap cut may end inside a token. */
function outputMask(output: string): (text: string) => string {
  const secrets = knownSecrets();
  return output.length >= MAX_HOOK_OUTPUT_CHARS ? (text) => secrets.maskPartial(text) : (text) => secrets.mask(text);
}

/**
 * Run one configured hook: substitute its command, spawn (shell-string or argv), write the native payload
 * to stdin, enforce the timeout, and parse the result, known secrets masked in its text (`maskHookText`).
 * Never throws — spawn errors and timeouts resolve to a fail-soft decision flagged `failed` (PreToolUse upgrades that to fail-closed for write/shell, extension and non-read-only MCP tools; Section 3.3).
 * An abort of `signal` kills the hook's process tree and resolves to an empty decision at once.
 */
export async function runHook(
  entry: HookEntry,
  payload: Record<string, unknown>,
  ctx: RunHookContext,
  signal?: AbortSignal,
): Promise<HookDecision> {
  const command = substituteCommand(entry.command, ctx.substitution);
  // Log the PRE-substitution command: substitution expands `${env:NAME}`/`$NAME` (which include
  // provider/OAuth secrets) into the string, and the output channel must never capture those.
  const logged = describeCommand(entry.command);
  const timeoutMs = Math.min(entry.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS, MAX_HOOK_TIMEOUT_MS);
  try {
    const outcome = await spawnHook(command, payload, ctx, timeoutMs, signal);
    if (outcome.cancelled) {
      log('[Hooks] %s: cancelled: %s', ctx.eventKey, logged);
      return emptyDecision();
    }
    if (outcome.timedOut) {
      log('[Hooks] %s: timed out after %dms: %s', ctx.eventKey, timeoutMs, logged);
      return { ...emptyDecision(), failed: true };
    }
    if (outcome.exitCode !== 0 && outcome.stderr.trim()) {
      log('[Hooks] %s: non-zero exit %d: %s', ctx.eventKey, outcome.exitCode, maskedText(outcome.stderr.trim(), outputMask(outcome.stderr)));
    }
    // The one place a hook's answer becomes a decision, so every event's text is masked before anything reads it.
    const decision = maskHookText(parseHookOutput(outcome.exitCode, outcome.stdout, outcome.stderr), outputMask(outcome.stdout));
    log('[Hooks] %s: %s (exit %d) → %s', ctx.eventKey, logged, outcome.exitCode, summarizeDecision(decision));
    return decision;
  } catch (err) {
    log('[Hooks] %s: spawn failed for %s: %O', ctx.eventKey, logged, err);
    return { ...emptyDecision(), failed: true };
  }
}
