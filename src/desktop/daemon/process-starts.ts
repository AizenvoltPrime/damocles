// The daemon's starts outside the process launcher (docs/perf.md "Starts outside the launcher"): its forked children, whose
// IPC channel belongs to the thread that forked, the bridge's detached daemon start, and the detached terminal-host start of
// the daemon and of `daemon.js self-test`. Each runs under the spawn lock.
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, readdirSync, readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { withSpawnLock } from '../../core/process-launcher';
import { windowsPowerShell } from '../../core/system-tools';

// characters of a child's stderr kept for the exit report
const MAX_STDERR_CHARS = 4000;
// how long an exited child's stderr may still deliver its tail
const STDERR_TAIL_MS = 200;
export const WMI_TIMEOUT_MS = 30_000;
// the fd numbers a detached daemon got from its starter by mistake, comma-separated
const INHERITED_FDS_ENV = 'DAMOCLES_INHERITED_FDS';
// O_CLOEXEC in the octal flags of /proc/<pid>/fdinfo
const O_CLOEXEC = 0o2000000;
// Where an Electron process running as Node finds the crashpad handler of the app that started it (Windows). A daemon given
// it keeps that handler, which holds the app's stdout and stderr, running after the app quits.
const CRASHPAD_PIPE_ENV = 'CHROME_CRASHPAD_PIPE_NAME';

// Linux: this process's fds above stdio that survive an exec. Electron main's Chromium fds lack FD_CLOEXEC and libuv closes
// nothing above a child's stdio, so the bridge holds them; macOS libuv spawns with POSIX_SPAWN_CLOEXEC_DEFAULT.
function inheritableFds(): number[] {
  if (process.platform !== 'linux') return [];
  const fds: number[] = [];
  // eslint-disable-next-line damocles/no-sync -- the bridge's one daemon start reads its fds under the spawn lock, right before the spawn
  for (const name of readdirSync('/proc/self/fd')) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 3) continue;
    try {
      // eslint-disable-next-line damocles/no-sync -- part of the same read before the bridge's one daemon start
      const flags = /^flags:\s*([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${name}`, 'utf8'))?.[1];
      if (flags !== undefined && (parseInt(flags, 8) & O_CLOEXEC) === 0) fds.push(fd);
    } catch {
      // closed since the listing, the listing's own fd among them
    }
  }
  return fds;
}

/**
 * The detached daemon's first step: closes the fds its starter named. Every child of the daemon would hold them too, so
 * Electron main's sockets (its DevTools connection among them) would never close for their peers after the app quits.
 */
export function closeInheritedFds(): void {
  const named = process.env[INHERITED_FDS_ENV];
  delete process.env[INHERITED_FDS_ENV];
  // An inherited fd holds its number from the exec on, so nothing this process opened can have one of these numbers.
  for (const fd of (named ?? '').split(',').filter((text) => text !== '').map(Number)) {
    if (!Number.isInteger(fd) || fd < 3) continue;
    try {
      // eslint-disable-next-line damocles/no-sync -- the daemon's first step, before it serves anything
      closeSync(fd);
    } catch {
      // not open
    }
  }
}

export interface ForkedChild {
  // undefined when the fork failed to spawn
  readonly pid: number | undefined;
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  // code: the exit code, or 1 for a signal; error: the tail of its stderr
  onExit(listener: (exit: { readonly code: number; readonly signal: string | null; readonly error: string | null }) => void): void;
  // SIGTERM on POSIX, which a listener the child installed may hold off; TerminateProcess on Windows
  kill(): void;
  // SIGKILL on POSIX, TerminateProcess on Windows; through the child's own handle, so never another process that took its pid
  forceKill(): void;
}

/** Forks a Node child of the daemon's main thread with advanced serialization, so a Uint8Array crosses whole. */
export function forkChild(entry: string, args: readonly string[], env: Readonly<Record<string, string>>, cwd?: string): ForkedChild {
  const child: ChildProcess = withSpawnLock(() => fork(entry, [...args], {
    env: { ...env },
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    ...(cwd !== undefined ? { cwd } : {}),
  }));
  const decoder = new StringDecoder('utf8');
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + decoder.write(chunk)).slice(-MAX_STDERR_CHARS);
  });
  let spawnError: string | null = null;
  child.on('error', (err) => {
    spawnError = err.message;
  });
  type Exit = Parameters<Parameters<ForkedChild['onExit']>[0]>[0];
  const exited = new Promise<Exit>((resolve) => {
    const report = (code: number | null, signal: NodeJS.Signals | null): void => {
      const text = stderr.trim();
      resolve({ code: code ?? 1, signal, error: spawnError ?? (text === '' ? null : text) });
    };
    // 'close' waits for every holder of the stderr pipe, a grandchild that outlived the child included
    child.once('exit', (code, signal) => {
      const timer = setTimeout(() => report(code, signal), STDERR_TAIL_MS);
      child.stderr?.once('close', () => {
        clearTimeout(timer);
        report(code, signal);
      });
    });
    // a start that failed may report no exit
    child.once('close', report);
  });
  return {
    pid: child.pid,
    postMessage: (message) => {
      if (child.connected) child.send(message as never);
    },
    onMessage: (listener) => {
      child.on('message', listener);
    },
    onExit: (listener) => {
      void exited.then(listener);
    },
    kill: () => {
      child.kill();
    },
    forceKill: () => {
      child.kill('SIGKILL');
    },
  };
}

// One argument as CommandLineToArgvW reads it back.
function windowsArgument(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

// The data arrives on stdin as three base64 UTF-8 lines: the command line, the folder, and the environment's NUL-joined
// entries; no path or environment value is ever part of the script. The script calls no cmdlet: finding one makes Windows
// PowerShell analyse the module path, which takes minutes on a profile whose module analysis cache is cold or stale.
const WMI_CREATE = [
  '$ErrorActionPreference = "Stop"',
  '$utf8 = [Text.UTF8Encoding]::new($false)',
  '$fields = [Console]::In.ReadToEnd().Split([char]10)',
  '$commandLine = $utf8.GetString([Convert]::FromBase64String($fields[0]))',
  '$cwd = $utf8.GetString([Convert]::FromBase64String($fields[1]))',
  '$startup = ([wmiclass]"Win32_ProcessStartup").CreateInstance()',
  '$startup.EnvironmentVariables = $utf8.GetString([Convert]::FromBase64String($fields[2])).Split([char]0, [StringSplitOptions]::RemoveEmptyEntries)',
  '$startup.ShowWindow = [uint16]0',
  '$result = ([wmiclass]"Win32_Process").Create($commandLine, $cwd, $startup)',
  '[Console]::Out.Write("$($result.ReturnValue) $($result.ProcessId)")',
].join('; ');

const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

// A child that outlives the caller: its own session on POSIX; on Windows outside libuv's job object, which takes only
// non-detached children.
function spawnDetached(file: string, args: readonly string[], env: Readonly<Record<string, string>>, cwd: string): Promise<number> {
  const child = withSpawnLock(() => spawn(file, [...args], { detached: true, stdio: 'ignore', env: { ...env }, cwd, windowsHide: true }));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      if (child.pid === undefined) reject(new Error(`${file} started without a pid`));
      else resolve(child.pid);
    });
  });
}

// WMI did not answer in time; its Win32_Process.Create may still start the process
class WmiTimeoutError extends Error {
  override readonly name = 'WmiTimeoutError';
}

/**
 * Starts a process (the daemon, a terminal host) outside the caller's session and answers its pid: detached (setsid) on POSIX;
 * through WMI on Windows, whose Win32_Process.Create runs it outside every job object of the caller with env in
 * Win32_ProcessStartup.EnvironmentVariables, and detached when WMI refuses, which is logged. A WMI start that does not answer
 * within WMI_TIMEOUT_MS rejects instead, since it may still start the process. The process gets none of the caller's crash
 * handler. Resolves once the start was handed to the OS.
 */
export async function startDetached(file: string, args: readonly string[], starterEnv: Readonly<Record<string, string>>, cwd: string, log: (line: string) => void): Promise<number> {
  const env = Object.fromEntries(Object.entries(starterEnv).filter(([key]) => key.toUpperCase() !== CRASHPAD_PIPE_ENV));
  if (process.platform !== 'win32') return spawnDetached(file, args, { ...env, [INHERITED_FDS_ENV]: inheritableFds().join(',') }, cwd);
  try {
    return await startThroughWmi(file, args, env, cwd);
  } catch (err) {
    if (err instanceof WmiTimeoutError) throw err;
    log(`[start] ${err instanceof Error ? err.message : String(err)}; starting ${file} detached instead`);
    return spawnDetached(file, args, env, cwd);
  }
}

function startThroughWmi(file: string, args: readonly string[], env: Readonly<Record<string, string>>, cwd: string): Promise<number> {
  const request = [
    [file, ...args].map(windowsArgument).join(' '),
    cwd,
    Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\0'),
  ].map(base64).join('\n');
  const shell = withSpawnLock(() => spawn(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WMI_CREATE], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }));
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    shell.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    shell.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS); });
    const timer = setTimeout(() => {
      shell.kill();
      reject(new WmiTimeoutError(`the WMI start did not finish within ${WMI_TIMEOUT_MS} ms`));
    }, WMI_TIMEOUT_MS);
    shell.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    shell.once('close', (code) => {
      clearTimeout(timer);
      const [returnValue, pid] = stdout.trim().split(' ');
      if (code === 0 && returnValue === '0' && Number(pid) > 0) resolve(Number(pid));
      else reject(new Error(`Win32_Process.Create failed (exit ${String(code)}, ReturnValue ${returnValue ?? 'none'}): ${stderr.trim()}`));
    });
    shell.stdin.end(request);
  });
}
