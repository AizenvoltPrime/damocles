// A fixed stage (Remove Damocles server, Make private, Make private and start fresh) on a target: its script goes on stage 0's
// stdin as stage 1 does, and its `@@DAMOCLES` status lines come back on stdout. ssh runs the script as it is; wsl.exe and a
// container's exec run it guarded.
import { stageFrame, stageLineReader, STAGE_MARKER, type FixedStageResult, type StageLinesOptions } from '../../../core/private-home';
import type { Failure, SshConnectError, StageProcess } from './ssh/ssh-transport';

export { stageLineReader, type FixedStageResult, type StageLinesOptions } from '../../../core/private-home';

// the guard's last line, the script's own exit code
const EXIT_LINE = /^\{"kind":"exit","code":(\d{1,3})\}$/;

// An engine's exec goes on inside the container after its client ended or its SSH host's connection dropped, and only the end
// of its stdin tells it, so the guard ends the script then. The exit line carries the script's exit code, which an exec
// through an SSH host's daemon does not give, and tells the script's end from its carrier's.
const guarded = (script: string): string => [
  'exec 3<&0 </dev/null',
  '(',
  'exec 3<&-',
  script,
  ') &',
  'damocles_stage=$!',
  '( IFS= read -r damocles_end <&3; kill -TERM "$damocles_stage" ) >/dev/null 2>&1 &',
  'damocles_guard=$!',
  'exec 3<&-',
  'wait "$damocles_stage"',
  'damocles_code=$?',
  'kill "$damocles_guard" 2>/dev/null',
  `printf '${STAGE_MARKER}{"kind":"exit","code":%s}\\n' "$damocles_code"`,
  'exit "$damocles_code"',
].join('\n');

export interface GuardedStageOptions extends Pick<StageLinesOptions, 'log' | 'onLine' | 'onOther'> {
  // aborting ends the script on the target and rejects with cancelled
  readonly signal: AbortSignal;
  readonly failure: Failure;
  // the failure of a program that ended before the script did, by its exit code
  readonly ended: (code: number | null) => SshConnectError;
}

/** Runs a POSIX script on a started stage 0, resolving its status lines and its own exit code. */
export async function runGuardedStage(child: StageProcess, script: string, options: GuardedStageOptions): Promise<FixedStageResult> {
  const { failure, log, signal } = options;
  let code: number | undefined;
  const stage = stageLineReader({
    log,
    onLine: options.onLine,
    onOther: options.onOther,
    own: (status) => {
      const exit = EXIT_LINE.exec(status)?.[1];
      if (exit !== undefined) code = Number(exit);
      return exit !== undefined;
    },
  });
  child.onData('stdout', (chunk) => stage.push(chunk));
  const abort = (): void => child.kill();
  signal.addEventListener('abort', abort, { once: true });
  child.write(stageFrame(guarded(script))).catch((err: unknown) => log(`writing the stage failed: ${String(err)}`));
  try {
    const [exit] = await Promise.all([child.exited, child.closed]).catch((err: unknown) => {
      log(`the stage did not run: ${String(err)}`);
      throw failure('unknown', { reason: 'spawn' });
    });
    if (signal.aborted) throw failure('cancelled');
    if (code === undefined) throw options.ended(exit.code);
    return { code, lines: stage.lines };
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
