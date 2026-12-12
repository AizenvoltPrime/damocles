import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
// The REAL pi shell definition, because every status string asserted below is pi's and a stub would
// pin nothing but the stub. Test files may value-import the ESM pi package; extension source may not.
import { createPowerShellToolDefinition, getAgentDir, SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { PiCodingAgentModule } from '../../pi-loader';
import { createPowerShellTool, createTrackedPowerShellOperations, powerShellSearch } from '../powershell-tool';
import { createShellJob, killProcessTree } from '../process-tree';
import { findPwsh, windowsPowerShell } from '../../../system-tools';
import { windowsSystemDirectory } from '../../../executable-path';
import { resolveGitExecutable } from '../../../git-executable';
import type { ShellCredentialLease } from '../shell-credentials';

const installedPwsh = process.platform === 'win32' ? await findPwsh() : undefined;

const jobState = vi.hoisted(() => ({ created: 0, terminated: 0, disposed: 0 }));

/** Set only by the cases that drive a fake shell; a null hook leaves the real `spawn` in place for the Windows cases. */
const spawnControl = vi.hoisted(() => ({
  fake: null as ((exe: string, args: string[], options: Record<string, unknown>) => unknown) | null,
  calls: [] as Array<{ exe: string; args: string[]; options: Record<string, unknown> }>,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: import('child_process').SpawnOptions) => {
      if (!spawnControl.fake) return actual.spawn(command, args, options);
      spawnControl.calls.push({ exe: command, args, options: options as Record<string, unknown> });
      return spawnControl.fake(command, args, options as Record<string, unknown>);
    },
  };
});

// `killProcessTree` calls through, so the Windows abort case below still really kills its shell.
vi.mock('../process-tree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../process-tree')>();
  return {
    ...actual,
    killProcessTree: vi.fn(actual.killProcessTree),
    createShellJob: vi.fn((pid: number, session: import('../process-tree').ShellSessionJob | undefined) => {
      jobState.created += 1;
      const real = actual.createShellJob(pid, session);
      return {
        terminate: () => {
          jobState.terminated += 1;
          real?.terminate();
        },
        dispose: () => {
          jobState.disposed += 1;
          real?.dispose();
        },
      };
    }),
  };
});

/** pi's own literal, mirrored because `powershell.js` keeps it module-local. */
const UTF8_OUTPUT_PREFIX = 'try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n';

/** pi's own literal (pi-coding-agent 1.10.0 `dist/core/tools/powershell.js:11`), mirrored for the same reason. */
const WINDOWS_POWERSHELL_EXIT_SUFFIX = '\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1';

const POWERSHELL_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  ...(process.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass'] : []),
  '-Command',
];

const CWD = process.cwd();

/** pi's `ExtensionContext`; the shell definition reads only `cwd` off it, which the tool already has. */
const ctx = undefined as never;

const pi = { createPowerShellToolDefinition, SHELL_COMMAND_ENV_VAR } as unknown as PiCodingAgentModule;

/** A stand-in for the spawned shell, so the exit, timeout and abort paths run on every platform. */
interface FakeStream extends EventEmitter {
  destroy: () => void;
}

interface FakeChild extends EventEmitter {
  pid: number | undefined;
  stdout: FakeStream;
  stderr: FakeStream;
}

/** `destroy` is required: the launcher tears the pipes down once the exit grace passes. */
function fakeStream(): FakeStream {
  const stream = new EventEmitter() as FakeStream;
  stream.destroy = (): void => undefined;
  return stream;
}

function fakeChild(pid: number | null = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid ?? undefined;
  child.stdout = fakeStream();
  child.stderr = fakeStream();
  return child;
}

/** As a real child does: `exit` carries the status the launcher reports, then `close` follows. */
function endShell(child: FakeChild, code: number | null, signal: NodeJS.Signals | null = null): void {
  child.emit('exit', code, signal);
  child.emit('close', code, signal);
}

function enoent(exe: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${exe} ENOENT`), { code: 'ENOENT' });
}

/**
 * Install a fake shell and expose the moment the implementation reaches `spawn`. Resolving off the
 * spawn itself, rather than off a timer, is what lets the cases below drive the child with no wait.
 */
function armFakeShell(pid?: number): { child: FakeChild; spawned: Promise<void> } {
  const child = fakeChild(pid);
  let markSpawned!: () => void;
  const spawned = new Promise<void>((resolve) => {
    markSpawned = resolve;
  });
  spawnControl.fake = () => {
    markSpawned();
    return child;
  };
  return { child, spawned };
}

/** The message a rejected tool call carries, failing loudly when the call resolved instead. */
async function messageOf(pending: Promise<unknown>): Promise<string> {
  try {
    await pending;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('the tool returned a result where it had to throw');
}

/** The leading text of a tool result, asserting it is text rather than reading `undefined`. */
function textOf(result: AgentToolResult<unknown>): string {
  const first = result.content[0];
  if (first?.type !== 'text') throw new Error('result did not start with a text block');
  return first.text;
}

/** The text of an error result: pi's shell tool returns a non-zero exit as `isError`, which the agent loop treats as a failure. */
async function errorTextOf(pending: Promise<unknown>): Promise<string> {
  const result = (await pending) as AgentToolResult<unknown> & { isError?: boolean };
  if (result.isError !== true) throw new Error('the tool returned a success where it had to report an error');
  return textOf(result);
}

/** Marking the rejection handled here keeps a pending failure off the unhandled-rejection reporter. */
function start(
  params: { command: string; timeout?: number },
  options: { signal?: AbortSignal; onUpdate?: (partial: AgentToolResult<unknown>) => void; cwd?: string } = {},
): Promise<AgentToolResult<unknown>> {
  const tool = createPowerShellTool(pi, options.cwd ?? CWD, undefined);
  const pending = tool.execute('ps-call', params, options.signal, options.onUpdate, ctx) as Promise<AgentToolResult<unknown>>;
  void pending.catch(() => undefined);
  return pending;
}

const PWSH = process.platform === 'win32' ? 'pwsh.exe' : 'pwsh';
/** The PATH folder holding the stand-in `pwsh` the fake-shell cases find; the fake spawn never runs it. */
let pwshDir = '';
const plantedPwsh = (): string => join(pwshDir, PWSH);

/** Restores the module-level fakes the fake-shell describes install, so the Windows cases get the real ones back. */
function useFakeShellEnvironment(): void {
  const realCreateShellJob = vi.mocked(createShellJob).getMockImplementation();
  const realKillProcessTree = vi.mocked(killProcessTree).getMockImplementation();
  let savedPath: string | undefined;

  beforeEach(() => {
    pwshDir = mkdtempSync(join(tmpdir(), 'damocles-pwsh-'));
    writeFileSync(plantedPwsh(), '');
    savedPath = process.env['PATH'];
    process.env['PATH'] = [pwshDir, savedPath ?? ''].join(delimiter);
    spawnControl.calls = [];
    // The fake pid names no real process, so neither the job object nor the kill may run for real.
    vi.mocked(createShellJob).mockImplementation(() => undefined);
    vi.mocked(killProcessTree).mockImplementation(() => undefined);
    vi.mocked(killProcessTree).mockClear();
    vi.mocked(createShellJob).mockClear();
  });

  afterEach(() => {
    process.env['PATH'] = savedPath;
    rmSync(pwshDir, { recursive: true, force: true });
    spawnControl.fake = null;
    if (realCreateShellJob) vi.mocked(createShellJob).mockImplementation(realCreateShellJob);
    if (realKillProcessTree) vi.mocked(killProcessTree).mockImplementation(realKillProcessTree);
    vi.useRealTimers();
  });
}

// The permission gate looks PowerShell's commands up where this search says, so it must be the environment the tool really starts.
describe('powerShellSearch', () => {
  useFakeShellEnvironment();

  it('names the PATH, PATHEXT and pwsh folder of the environment the tool starts PowerShell with', async () => {
    const shell = armFakeShell();
    const extra = { DAMOCLES_PROJECT_FOLDER: CWD };
    const tool = createPowerShellTool(pi, CWD, undefined, () => extra);
    const pending = tool.execute('ps-env', { command: 'Write-Output ok' }, undefined, undefined, ctx) as Promise<unknown>;
    await shell.spawned;
    endShell(shell.child, 0);
    await pending;
    const spawned = spawnControl.calls[0]!;
    const env = spawned.options['env'] as NodeJS.ProcessEnv;
    const variable = (name: string): string | undefined => env[Object.keys(env).find((key) => key.toLowerCase() === name) ?? name];
    const search = await powerShellSearch({ getAgentDir, SHELL_COMMAND_ENV_VAR }, extra);
    expect(search).toEqual({ path: variable('path'), pathext: variable('pathext'), pwshHome: dirname(spawned.exe) });
    expect(search.path.split(delimiter)[0]).toBe(join(getAgentDir(), 'bin'));
  });

  // The control-file gate judges `shellToolEnv`, which holds no copy of the variable pi's Git Bash runner carries the command in.
  it('starts PowerShell with no PI_BASH_COMMAND from this process\'s environment', async () => {
    vi.stubEnv(SHELL_COMMAND_ENV_VAR, 'inherited');
    try {
      const shell = armFakeShell();
      const tool = createPowerShellTool(pi, CWD, undefined, () => ({ DAMOCLES_PROJECT_FOLDER: CWD }));
      const pending = tool.execute('ps-no-command-var', { command: 'Write-Output ok' }, undefined, undefined, ctx) as Promise<unknown>;
      await shell.spawned;
      endShell(shell.child, 0);
      await pending;
      const env = spawnControl.calls[0]!.options['env'] as NodeJS.ProcessEnv;
      expect(Object.entries(env).filter(([key, value]) => key.toUpperCase() === SHELL_COMMAND_ENV_VAR && value !== undefined)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/**
 * The operations layer on its own. It is the half that owns the spawn, the executable fallback and the
 * exit-code mapping; pi's shell definition owns everything downstream of the number it returns.
 */
describe('createTrackedPowerShellOperations', () => {
  useFakeShellEnvironment();
  const ops = createTrackedPowerShellOperations(undefined);

  it('maps a shell killed by a signal onto 128 + the signal number', async () => {
    const shell = armFakeShell();
    const settled = ops.exec('Start-Sleep 30', CWD, { onData: () => undefined, env: process.env });
    await shell.spawned;

    endShell(shell.child, null, 'SIGKILL');

    expect(osConstants.signals.SIGKILL).toBe(9);
    await expect(settled).resolves.toEqual({ exitCode: 128 + osConstants.signals.SIGKILL });
  });

  it('maps a close carrying neither a code nor a signal onto exit code 1, never onto null', async () => {
    const shell = armFakeShell();
    const settled = ops.exec('Write-Output ok', CWD, { onData: () => undefined, env: process.env });
    await shell.spawned;

    endShell(shell.child, null, null);

    // A null here is what makes pi report "Command terminated without an exit code", which this
    // implementation can therefore never produce.
    await expect(settled).resolves.toEqual({ exitCode: 1 });
  });

  it('prepends the UTF-8 console encoding line to the command it spawns', async () => {
    const shell = armFakeShell();
    const settled = ops.exec('Get-ChildItem', CWD, { onData: () => undefined, env: process.env });
    await shell.spawned;
    endShell(shell.child, 0);
    await settled;

    expect(spawnControl.calls[0]?.args).toEqual([...POWERSHELL_ARGS, `${UTF8_OUTPUT_PREFIX}Get-ChildItem`]);
  });

  it.runIf(process.platform === 'win32')('appends the exit suffix for Windows PowerShell only, and never after a final backtick', async () => {
    for (const command of ['git --version 2>&1 | Select-Object -Last 1', 'Write-Output done `']) {
      spawnControl.calls = [];
      spawnControl.fake = (exe) => {
        const child = fakeChild(exe === plantedPwsh() ? null : 4242);
        setImmediate(() => (exe === plantedPwsh() ? child.emit('error', enoent(exe)) : endShell(child, 0)));
        return child;
      };

      await ops.exec(command, CWD, { onData: () => undefined, env: process.env });

      expect(spawnControl.calls.map((call) => [call.exe, call.args.at(-1)])).toEqual([
        [plantedPwsh(), `${UTF8_OUTPUT_PREFIX}${command}`],
        [windowsPowerShell(), `${UTF8_OUTPUT_PREFIX}${command}${command.endsWith('`') ? '' : WINDOWS_POWERSHELL_EXIT_SUFFIX}`],
      ]);
    }
  });

  it('starts pwsh by its absolute path from PATH, then Windows PowerShell from System32, never by a bare name', async () => {
    spawnControl.fake = (exe) => {
      const child = fakeChild(null);
      setImmediate(() => child.emit('error', enoent(exe)));
      return child;
    };

    await messageOf(ops.exec('Write-Output ok', CWD, { onData: () => undefined, env: process.env }));

    // A bare name searches the working folder first on Windows, where a repository could plant pwsh.exe.
    const expected = [plantedPwsh(), ...(process.platform === 'win32' ? [windowsPowerShell()] : [])];
    expect(spawnControl.calls.map((call) => call.exe)).toEqual(expected);
    expect(expected.every((exe) => isAbsolute(exe))).toBe(true);
  });

  it('never takes pwsh from a relative PATH entry', async () => {
    spawnControl.fake = (exe) => {
      const child = fakeChild(null);
      setImmediate(() => child.emit('error', enoent(exe)));
      return child;
    };
    // An empty Program Files, so an installed PowerShell 7 on this machine is not the one found.
    const programFiles = mkdtempSync(join(tmpdir(), 'damocles-pf-'));
    // run from pwshDir's parent, so the relative entry reaches the planted pwsh; a path.relative from another drive is absolute
    const cwd = process.cwd();
    process.chdir(dirname(pwshDir));
    try {
      const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')),
        PATH: basename(pwshDir),
        ProgramFiles: programFiles,
      };

      await messageOf(ops.exec('Write-Output ok', CWD, { onData: () => undefined, env }));

      expect(spawnControl.calls.map((call) => call.exe)).toEqual(process.platform === 'win32' ? [windowsPowerShell()] : []);
    } finally {
      process.chdir(cwd);
      rmSync(programFiles, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('takes PowerShell 7 from Program Files when no PATH folder holds pwsh', async () => {
    spawnControl.fake = (exe) => {
      const child = fakeChild(null);
      setImmediate(() => child.emit('error', enoent(exe)));
      return child;
    };
    const programFiles = mkdtempSync(join(tmpdir(), 'damocles-pf-'));
    try {
      const installed = join(programFiles, 'PowerShell', '7', 'pwsh.exe');
      mkdirSync(dirname(installed), { recursive: true });
      writeFileSync(installed, '');
      const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')),
        PATH: mkdtempSync(join(programFiles, 'empty-')),
        ProgramFiles: programFiles,
      };

      await messageOf(ops.exec('Write-Output ok', CWD, { onData: () => undefined, env }));

      expect(spawnControl.calls.map((call) => call.exe)).toEqual([installed, windowsPowerShell()]);
    } finally {
      rmSync(programFiles, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('falls through to Windows PowerShell when starting pwsh throws synchronously, ENOENT or not', async () => {
    for (const code of ['ENOENT', 'EINVAL']) {
      spawnControl.calls = [];
      const child = fakeChild();
      spawnControl.fake = (exe) => {
        if (exe === plantedPwsh()) throw Object.assign(new Error(`spawn ${exe} ${code}`), { code });
        setImmediate(() => endShell(child, 0));
        return child;
      };

      await expect(ops.exec('Write-Output ok', CWD, { onData: () => undefined, env: process.env })).resolves.toEqual({ exitCode: 0 });

      expect(spawnControl.calls.map((call) => call.exe)).toEqual([plantedPwsh(), windowsPowerShell()]);
    }
  });

  it.runIf(process.platform === 'win32')("falls through to Windows PowerShell when pwsh reports ENOENT on the child's error event", async () => {
    spawnControl.fake = (exe) => {
      // A start that failed has no pid, as Node reports one.
      const child = fakeChild(exe === plantedPwsh() ? null : 4242);
      if (exe === plantedPwsh()) setImmediate(() => child.emit('error', enoent(exe)));
      else setImmediate(() => endShell(child, 0));
      return child;
    };

    await expect(ops.exec('Write-Output ok', CWD, { onData: () => undefined, env: process.env })).resolves.toEqual({ exitCode: 0 });

    expect(spawnControl.calls.map((call) => call.exe)).toEqual([plantedPwsh(), windowsPowerShell()]);
  });

  it('throws naming what it looked for and why each candidate could not start', async () => {
    spawnControl.fake = (exe) => {
      const child = fakeChild(null);
      setImmediate(() => child.emit('error', enoent(exe)));
      return child;
    };

    const message = await messageOf(ops.exec('Write-Output ok', CWD, { onData: () => undefined, env: process.env }));

    // Named candidates, because a bare "PowerShell not found" reads to a model as a command it may retry.
    expect(message).toContain(`${PWSH} on PATH`);
    expect(message).toContain(`${plantedPwsh()}: spawn ${plantedPwsh()} ENOENT`);
    if (process.platform === 'win32') expect(message).toContain('pwsh.exe on PATH or in %ProgramFiles%\\PowerShell\\7, then Windows PowerShell');
  });

  it('refuses to spawn a shell when no environment was supplied', async () => {
    // Omitting it makes spawn inherit the extension host environment, which holds provider credentials.
    await expect(ops.exec('Write-Output leak', CWD, { onData: () => undefined })).rejects.toThrow(
      'PowerShell exec requires an explicit environment',
    );

    expect(spawnControl.calls).toEqual([]);
  });

  it('reports a missing working directory instead of blaming a missing PowerShell', async () => {
    const missing = join(tmpdir(), 'damocles-no-such-dir-7c2e40');
    spawnControl.fake = () => fakeChild();

    const message = await messageOf(ops.exec('Write-Output ok', missing, { onData: () => undefined, env: process.env }));

    expect(message).toContain('Working directory does not exist');
    expect(message).toContain('Cannot execute PowerShell commands.');
    expect(spawnControl.calls).toEqual([]);
  });

  it('starts no shell at all once the user has already aborted', async () => {
    spawnControl.fake = () => fakeChild();

    await expect(ops.exec('Get-Process', CWD, { onData: () => undefined, env: process.env, signal: AbortSignal.abort() })).rejects.toThrow(
      'aborted',
    );

    expect(spawnControl.calls).toEqual([]);
  });
});

describe("the PowerShell tool's git credentials", () => {
  useFakeShellEnvironment();

  const leaseOf = (nonce: string): ShellCredentialLease & { heldBy: ReturnType<typeof vi.fn<ShellCredentialLease['heldBy']>>; release: ReturnType<typeof vi.fn<() => void>> } => ({
    env: { DAMOCLES_CREDENTIAL_NONCE: nonce },
    heldBy: vi.fn<ShellCredentialLease['heldBy']>(),
    release: vi.fn<() => void>(),
  });

  it("starts no shell before its call's credentials are registered, then starts it with them over the chat's variables and hands it the lease", async () => {
    const shell = armFakeShell();
    let grant!: (lease: ShellCredentialLease) => void;
    const credentials = vi.fn(() => new Promise<ShellCredentialLease | undefined>((resolve) => (grant = resolve)));
    const tool = createPowerShellTool(pi, CWD, undefined, () => ({ DAMOCLES_CREDENTIAL_NONCE: 'relay-terminal', DAMOCLES_WORKTREE_INDEX: '2' }), credentials);
    const pending = tool.execute('ps-cred', { command: 'Write-Output ok' }, undefined, undefined, ctx) as Promise<unknown>;
    await new Promise((resolve) => setImmediate(resolve));
    expect(credentials).toHaveBeenCalledWith('ps-cred');
    expect(spawnControl.calls).toEqual([]);
    const lease = leaseOf('call-nonce');
    grant(lease);
    await shell.spawned;
    endShell(shell.child, 0);
    await pending;
    expect(spawnControl.calls[0]!.options['env']).toMatchObject({ DAMOCLES_CREDENTIAL_NONCE: 'call-nonce', DAMOCLES_WORKTREE_INDEX: '2' });
    expect(lease.heldBy).toHaveBeenCalledTimes(1);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform === 'win32')('hands the lease only to the PowerShell that started, never to a candidate that failed to start', async () => {
    const child = fakeChild();
    spawnControl.fake = (exe) => {
      if (exe === plantedPwsh()) throw Object.assign(new Error(`spawn ${exe} ENOENT`), { code: 'ENOENT' });
      setImmediate(() => endShell(child, 0));
      return child;
    };
    const lease = leaseOf('call-nonce');
    const tool = createPowerShellTool(pi, CWD, undefined, undefined, async () => lease);
    await tool.execute('ps-fallback', { command: 'Write-Output ok' }, undefined, undefined, ctx);
    expect(spawnControl.calls.map((call) => call.exe)).toEqual([plantedPwsh(), windowsPowerShell()]);
    expect(lease.heldBy).toHaveBeenCalledTimes(1);
  });
});

/**
 * pi's shell definition owns the result. Every non-zero outcome reaches the model as a thrown error
 * carrying the partial output, which is what stops three lines of a build log reading as a finished
 * build. The status wording is pi's, from `dist/core/tools/bash.js`.
 */
describe('the PowerShell tool result', () => {
  useFakeShellEnvironment();

  it('returns the output as a normal result for exit code 0', async () => {
    const shell = armFakeShell();
    const settled = start({ command: 'Write-Output ok' });
    await shell.spawned;

    shell.child.stdout.emit('data', Buffer.from('ok\n'));
    endShell(shell.child, 0);

    expect(textOf(await settled)).toContain('ok');
  });

  it('reports "Command exited with code 42" as an error result for a non-zero exit, never a success', async () => {
    const shell = armFakeShell();
    const settled = start({ command: 'exit 42' });
    await shell.spawned;

    shell.child.stdout.emit('data', Buffer.from('build failed\n'));
    endShell(shell.child, 42);

    const message = await errorTextOf(settled);
    expect(message).toContain('build failed');
    expect(message.endsWith('Command exited with code 42')).toBe(true);
    // The trailing `[exit code 42]` note belongs to a success-shaped result.
    expect(message).not.toContain('[exit code');
  });

  it('reports "Command exited with code 137" as an error result for a shell killed by SIGKILL', async () => {
    const shell = armFakeShell();
    const settled = start({ command: 'Start-Sleep 30' });
    await shell.spawned;

    endShell(shell.child, null, 'SIGKILL');

    const message = await errorTextOf(settled);
    // 128 + SIGKILL, the shell convention the operations layer reports in place of a null exit code.
    expect(128 + osConstants.signals.SIGKILL).toBe(137);
    expect(message.endsWith('Command exited with code 137')).toBe(true);
  });

  it('reports "Command exited with code 1", not "terminated without an exit code", for a close with no code and no signal', async () => {
    const shell = armFakeShell();
    const settled = start({ command: 'Write-Output ok' });
    await shell.spawned;

    endShell(shell.child, null, null);

    const message = await errorTextOf(settled);
    expect(message.endsWith('Command exited with code 1')).toBe(true);
    // pi reaches that wording only for an `exitCode: null`, which the operations layer never returns.
    expect(message).not.toContain('terminated without an exit code');
  });

  it('throws the timeout status BEHIND the partial output, and reads the timeout parameter as seconds', async () => {
    vi.useFakeTimers();
    const shell = armFakeShell();
    const settled = start({ command: 'npm run build', timeout: 1 });
    await shell.spawned;

    shell.child.stdout.emit('data', Buffer.from('Compiling 1 of 400\n'));

    // A timeout read as milliseconds would have fired the kill inside this window.
    await vi.advanceTimersByTimeAsync(999);
    expect(killProcessTree).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(killProcessTree).toHaveBeenCalledTimes(1));

    endShell(shell.child, null, 'SIGKILL');

    const message = await messageOf(settled);
    expect(message).toContain('Compiling 1 of 400');
    // Partial output alone, returned as a success, reads to a model as a build that finished.
    expect(message.endsWith('Command timed out after 1 seconds')).toBe(true);
  });

  it("names the shell's exit when it exited before the deadline and only its background output held the call (pi #11613)", async () => {
    vi.useFakeTimers();
    const shell = armFakeShell();
    const settled = start({ command: 'Start-Job { ... }', timeout: 1 });
    await shell.spawned;

    shell.child.stdout.emit('data', Buffer.from('tick\n'));
    shell.child.emit('exit', 3, null);
    await vi.advanceTimersByTimeAsync(1_000);
    // The deadline kills nothing once the shell exited, so the call ends when the output closes.
    expect(killProcessTree).not.toHaveBeenCalled();
    shell.child.emit('close', 3, null);

    const message = await messageOf(settled);
    expect(message).toContain('tick');
    expect(message).toMatch(/Command timed out after 1 seconds\. The shell exited with code 3 after \d+(\.\d)? seconds, but background processes it started kept writing output until the timeout\.$/);
  });

  it('throws "Command aborted" behind the partial output when the run signal fires mid-command', async () => {
    const shell = armFakeShell();
    const controller = new AbortController();
    const settled = start({ command: 'Start-Sleep 30' }, { signal: controller.signal });
    await shell.spawned;

    shell.child.stdout.emit('data', Buffer.from('two lines in\n'));
    controller.abort();
    await vi.waitFor(() => expect(killProcessTree).toHaveBeenCalledTimes(1));

    endShell(shell.child, null, 'SIGTERM');

    const message = await messageOf(settled);
    expect(message).toContain('two lines in');
    expect(message.endsWith('Command aborted')).toBe(true);
  });

  it('throws a bare "Command aborted" when the signal was already aborted, so no fallback shell starts', async () => {
    spawnControl.fake = () => fakeChild();

    const message = await messageOf(start({ command: 'Get-Process', timeout: 50 }, { signal: AbortSignal.abort() }));

    expect(message).toBe('Command aborted');
    expect(spawnControl.calls).toEqual([]);
  });

  it('kills nothing once the child has been reaped, since that pid is free to be reused', async () => {
    const shell = armFakeShell();
    const controller = new AbortController();
    const settled = start({ command: 'Start-Sleep 30' }, { signal: controller.signal });
    await shell.spawned;

    // The gap `whileRunning` closes: the child is reaped, but 'close' has not landed and the listeners are live.
    shell.child.emit('exit', 0, null);
    controller.abort();
    shell.child.emit('close', 0);
    await messageOf(settled);

    expect(killProcessTree).not.toHaveBeenCalled();
  });

  it('passes windowsHide so no console window flashes for a command', async () => {
    const shell = armFakeShell();
    const settled = start({ command: 'Write-Output ok' });
    await shell.spawned;
    endShell(shell.child, 0);
    await settled;

    expect(spawnControl.calls[0]?.options['windowsHide']).toBe(true);
  });

  it('reports a missing working directory instead of blaming a missing PowerShell', async () => {
    const missing = join(tmpdir(), 'damocles-no-such-dir-7c2e40');
    spawnControl.fake = () => fakeChild();

    const message = await messageOf(start({ command: 'Write-Output ok' }, { cwd: missing }));

    expect(message).toContain('Working directory does not exist');
    expect(spawnControl.calls).toEqual([]);
  });
});

describe('the PowerShell tool identity', () => {
  it('registers under the capitalised PowerShell, which pi\'s own lowercase built-in must never become', () => {
    const tool = createPowerShellTool(pi, '/cwd', undefined);

    expect(tool.name).toBe('PowerShell');
    expect(tool.label).toBe('PowerShell');
    // `mapPiToolName`, the permission gate and the read-only-shell classifier all key off the spelling.
    expect(createPowerShellToolDefinition('/cwd').name).toBe('powershell');
  });

  it("carries pi's own shell parameters, whose timeout is documented in seconds, plus the card summary", () => {
    const tool = createPowerShellTool(pi, '/cwd', undefined);

    const upstream = (createPowerShellToolDefinition('/cwd').parameters as { properties: Record<string, { description?: string }> }).properties;
    const shipped = (tool.parameters as { properties: Record<string, unknown> }).properties;
    // Non-vacuous: both sides must be a real object schema, not two undefineds comparing equal.
    expect(Object.keys(upstream)).toEqual(expect.arrayContaining(['command', 'timeout']));
    expect(upstream['timeout']?.description).toBe('Timeout in seconds (optional, no default timeout)');
    for (const [name, schema] of Object.entries(upstream)) expect(shipped[name]).toEqual(schema);
    // `ToolOverlay` renders this as the card summary; pi's schema has no field for it.
    expect(Object.keys(shipped)).toEqual([...Object.keys(upstream), 'description']);
  });
});

/**
 * The shared process-lifetime helper, against a real shell. Windows-only because a PowerShell has to
 * actually be spawned for a job object to exist.
 */
describe.runIf(process.platform === 'win32')('PowerShell process lifetime', () => {
  beforeEach(() => {
    jobState.created = 0;
    jobState.terminated = 0;
    jobState.disposed = 0;
    vi.mocked(killProcessTree).mockClear();
    vi.mocked(createShellJob).mockClear();
  });

  it('gets its own job object and terminates it when a command is aborted', async () => {
    const tool = createPowerShellTool(pi, CWD, undefined);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 700);

    const message = await messageOf(tool.execute('ps-1', { command: 'Start-Sleep -Seconds 30' }, controller.signal, undefined, ctx));

    expect(message).toContain('Command aborted');
    expect(jobState.created).toBe(1);
    expect(killProcessTree).toHaveBeenCalledWith(expect.any(Number), expect.objectContaining({ terminate: expect.any(Function) }));
    expect(jobState.terminated).toBeGreaterThan(0);
    expect(jobState.disposed).toBeGreaterThan(0);
  }, 30_000);

  it('releases the job on the normal exit path', async () => {
    const tool = createPowerShellTool(pi, CWD, undefined);

    const result = await tool.execute('ps-2', { command: 'Write-Output ok' }, undefined, undefined, ctx);

    expect(textOf(result as AgentToolResult<unknown>)).toContain('ok');
    expect(jobState.created).toBe(1);
    expect(jobState.disposed).toBeGreaterThan(0);
    expect(killProcessTree).not.toHaveBeenCalled();
  }, 30_000);

  it('reports the exit code of a real failing command as an error result', async () => {
    const tool = createPowerShellTool(pi, CWD, undefined);

    const message = await errorTextOf(tool.execute('ps-3', { command: 'exit 42' }, undefined, undefined, ctx));

    expect(message.endsWith('Command exited with code 42')).toBe(true);
  }, 30_000);
});

/** pi #8842: both Windows shells report the exit codes PowerShell 7 reports (pi 1.10.0 `test/powershell-tool.test.ts:65`). */
describe.runIf(process.platform === 'win32')('PowerShell exit codes', () => {
  const stderrExit0 = 'cmd /c "echo progress 1>&2 & exit 0"';
  const stderrExit7 = 'cmd /c "echo progress 1>&2 & exit 7"';
  const cases: Array<[command: string, exitCode: number]> = [
    [`${stderrExit0} 2>&1 | Select-Object -Last 3`, 0],
    [`${stderrExit0} 2>&1`, 0],
    [`${stderrExit0} 2>$null`, 0],
    [`$output = ${stderrExit0} 2>&1`, 0],
    [stderrExit0, 0],
    [`Get-Item C:\\pi-missing-8842; ${stderrExit0} 2>&1`, 0],
    [`${stderrExit7} 2>&1 | Select-Object -Last 3`, 1],
    [stderrExit7, 1],
    ['cmd /c "exit 3"', 1],
    ['Get-Item C:\\pi-missing-8842', 1],
    [`${stderrExit0} 2>&1; Get-Item C:\\pi-missing-8842`, 1],
    ['Write-Error "failed"', 1],
    ['throw "failed"', 1],
    [`${stderrExit7}; Write-Output done`, 0],
    ['Write-Output done # comment', 0],
    [`Set-StrictMode -Version Latest; ${stderrExit0} 2>&1`, 0],
    ['exit 5', 5],
    ['git --version 2>&1 | Select-Object -Last 1', 0],
  ];
  // Unfinished commands are parse errors: nothing runs, not even the first statement.
  const unfinished = ['Write-Output done `', 'Get-ChildItem |', '$true -and', 'Write-Output a,', '$x =', 'Write-Output (1 +', 'Write-Output "unclosed', 'if ($true) {'].map(
    (statement) => `Write-Output ("pi-" + "ran"); ${statement}`,
  );

  const git = resolveGitExecutable();
  const emptyProgramFiles = mkdtempSync(join(tmpdir(), 'damocles-pf-'));
  afterAll(() => rmSync(emptyProgramFiles, { recursive: true, force: true }));
  // No pwsh on PATH or in Program Files, so Windows PowerShell is the one that starts.
  const windowsPowerShellOnly = (): NodeJS.ProcessEnv => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')),
    PATH: [dirname(windowsPowerShell()), windowsSystemDirectory(), ...(git ? [dirname(git)] : [])].join(delimiter),
    ProgramFiles: emptyProgramFiles,
  });
  const shells: Array<[name: string, major: string, env: (() => NodeJS.ProcessEnv) | undefined]> = [
    ['powershell.exe', '5', git ? windowsPowerShellOnly : undefined],
    ['pwsh.exe', '7', installedPwsh ? () => process.env : undefined],
  ];

  for (const [name, major, env] of shells) {
    it.skipIf(!env)(`reports PowerShell 7 exit codes with ${name}`, async () => {
      const ops = createTrackedPowerShellOperations(undefined);
      const run = async (command: string): Promise<{ exitCode: number | null; output: string }> => {
        let output = '';
        const { exitCode } = await ops.exec(command, CWD, { onData: (data) => (output += data.toString()), env: env!() });
        return { exitCode, output };
      };
      expect((await run('$PSVersionTable.PSVersion.Major')).output.trim()).toBe(major);

      const results: Array<[string, number | null]> = [];
      for (const [command] of cases) results.push([command, (await run(command)).exitCode]);
      expect(results).toEqual(cases);

      const unfinishedResults: Array<[string, number | null, boolean]> = [];
      for (const command of unfinished) {
        const { exitCode, output } = await run(command);
        unfinishedResults.push([command, exitCode, output.includes('pi-ran')]);
      }
      expect(unfinishedResults).toEqual(unfinished.map((command) => [command, 1, false]));
    }, 120_000);
  }
});
