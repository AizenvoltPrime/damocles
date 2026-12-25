import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { processLauncher } from '../../../../core/process-launcher';
import { posixShell, scratchDir, shellPath } from '../bootstrap/__tests__/shells';
import { POSIX_STAGE0_SCRIPT } from '../bootstrap/stage0';
import { runGuardedStage, type GuardedStageOptions } from '../fixed-stage';
import { SshConnectError, type StageProcess } from '../ssh/ssh-transport';

// stage 0 in this computer's sh, as wsl.exe and an engine's exec start it on a target
async function stage0(): Promise<StageProcess> {
  return processLauncher().launch({ file: await posixShell(), args: ['-c', POSIX_STAGE0_SCRIPT], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

function options(overrides: Partial<GuardedStageOptions> = {}): GuardedStageOptions {
  return {
    signal: new AbortController().signal,
    log: () => undefined,
    failure: (code, params = {}) => new SshConnectError(code, params, ''),
    ended: (code) => new SshConnectError('unknown', { reason: 'execExited', exitCode: code ?? -1 }, ''),
    ...overrides,
  };
}

describe('a guarded stage', () => {
  it('gives the script its own exit code and status lines, each as it arrives, and keeps its exit line and other output to itself', async () => {
    const seen: string[] = [];
    const logs: string[] = [];
    const script = [
      'trap \'printf "@@DAMOCLES trapped\\n"\' EXIT',
      'printf "motd\\n@@DAMOCLES one\\n"',
      'while IFS= read -r line; do printf "@@DAMOCLES %s\\n" "$line"; done <<LINES',
      'two',
      'LINES',
      // the script's stdin is empty, never the app's, which stays open while it runs
      'if IFS= read -r line; then printf "@@DAMOCLES read\\n"; fi',
      'exit 7',
    ].join('\n');
    const result = await runGuardedStage(await stage0(), script, options({ onLine: (line) => seen.push(line), log: (line) => logs.push(line) }));
    expect(result).toEqual({ code: 7, lines: ['one', 'two', 'trapped'] });
    expect(seen).toEqual(['one', 'two', 'trapped']);
    expect(logs).toContain('stage output: motd');
    expect(logs.join('\n')).not.toContain('"exit"');
  }, 30_000);

  // docker keeps an exec's process running after its client ended; only its stdin tells it
  it('ends the script when its stdin closes, before its next step', async () => {
    const file = shellPath(path.join(scratchDir('guarded-stage-'), 'steps'));
    const child = await stage0();
    const running = runGuardedStage(child, `printf 'first\\n' >> '${file}'\nprintf '@@DAMOCLES first\\n'\nsleep 4\nprintf 'second\\n' >> '${file}'`, options({ onLine: () => child.end() }));
    const { code, lines } = await running;
    expect(lines).toEqual(['first']);
    expect(code).not.toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(fs.readFileSync(file, 'utf8')).toBe('first\n');
  }, 30_000);

  it('fails as the program that carried it when that ended without the script\'s exit line, and as cancelled on an abort', async () => {
    const child = await stage0();
    // the shell goes with every process it started unreaped, as a stopped container's do
    await expect(runGuardedStage(child, 'kill -KILL $$', options())).rejects.toMatchObject({ code: 'unknown', params: { reason: 'execExited' } });

    const controller = new AbortController();
    await expect(runGuardedStage(await stage0(), 'printf "@@DAMOCLES one\\n"\nsleep 20', options({ signal: controller.signal, onLine: () => controller.abort() }))).rejects.toMatchObject({ code: 'cancelled' });
  }, 30_000);
});
