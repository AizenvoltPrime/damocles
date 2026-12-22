import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { _electron as electron, expect, type ElectronApplication, type TestInfo } from '@playwright/test';
import { fileHolders } from './file-holders';
import { hermeticEnv, REPO_ROOT, type HermeticHome } from './hermetic';
import { launchPackaged, packagedAppPath, withoutMainProcess } from './packaged-app';

export const MAIN_SCRIPT = path.join(REPO_ROOT, 'dist', 'desktop', 'main.js');

// Main bounds its own quit (DISPOSE_TIMEOUT_MS, 10 s); a close past this is hung, and it must end well inside the 120 s
// fixture teardown (playwright.desktop.config.ts `timeout`), or the worker times out with no log attached.
const QUIT_TIMEOUT_MS = 30_000;
const KILLED_EXIT_TIMEOUT_MS = 10_000;
const KILLED_EXIT_POLL_MS = 100;
// killTree runs two of these (the table read, taskkill) after QUIT_TIMEOUT_MS; with the exit poll that stays inside the 120 s teardown.
const RUN_TIMEOUT_MS = 15_000;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

// Never a synchronous child process here: a lock holder refreshes its lock on this event loop (fair-lock.ts).
export function run(command: string, args: string[], timeoutMs = RUN_TIMEOUT_MS): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.once('error', reject);
    // `killed` is set only by spawn's timeout here.
    child.once('close', (code) => (child.killed ? reject(new Error(`${command} did not finish within ${timeoutMs} ms`)) : resolve({ code, stdout, stderr })));
  });
}

// Each line "pid parentPid creationMs". [wmisearcher] rather than Get-CimInstance: finding a cmdlet makes Windows PowerShell
// analyse the module path, which outlasts the run's timeout on a runner whose module analysis cache is cold.
const PROCESS_TABLE = 'foreach ($p in ([wmisearcher]"SELECT ProcessId, ParentProcessId, CreationDate FROM Win32_Process").Get()) { $at = 0; if ($p.CreationDate) { $at = [long]([Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate).ToFileTime() / 10000) }; "$($p.ProcessId) $($p.ParentProcessId) $at" }';

/** `root` and every process below it, from Windows' process table. */
export async function windowsProcessTree(root: number): Promise<number[]> {
  const table = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_TABLE]);
  if (table.code !== 0) throw new Error(`Reading Win32_Process exited with code ${table.code}: ${table.stderr.trim()}`);
  const children = new Map<number, number[]>();
  const created = new Map<number, number>();
  for (const line of table.stdout.split(/\r?\n/)) {
    const [pid, parent, at] = line.trim().split(' ').map(Number);
    if (pid === undefined || parent === undefined || at === undefined || !Number.isInteger(pid) || !Number.isInteger(parent)) continue;
    children.set(parent, [...(children.get(parent) ?? []), pid]);
    created.set(pid, at);
  }
  // Windows keeps an orphan's parent id after that parent exits, and reuses ids: a child older than its parent is another
  // process's orphan whose parent id a tree member now holds.
  const tree = new Set([root]);
  for (const pid of tree) {
    for (const child of children.get(pid) ?? []) if ((created.get(child) ?? 0) >= (created.get(pid) ?? 0)) tree.add(child);
  }
  return [...tree];
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The pids among `pids` that still run. On POSIX a zombie (stat Z), ended but not yet reaped by a stopped parent, does not. */
export async function running(pids: readonly number[]): Promise<number[]> {
  const live = pids.filter(isAlive);
  if (process.platform === 'win32' || live.length === 0) return live;
  // ps exits 1 when none of the pids exists any more
  const table = await run('ps', ['-o', 'pid=,stat=', ...live.flatMap((pid) => ['-p', String(pid)])]);
  const zombies = new Set(table.stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter(([, stat]) => stat?.startsWith('Z')).map(([pid]) => Number(pid)));
  return live.filter((pid) => isAlive(pid) && !zombies.has(pid));
}

/** Kills `proc`'s tree and waits until it is gone; an unreadable Windows process table still kills the root's tree, then rejects. */
// Playwright spawns a dev launch as a process group leader on POSIX; on Windows taskkill /T ends its Chromium children.
export async function killTree(proc: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>): Promise<void> {
  const root = proc.pid;
  if (root === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
  const tree: { pids: number[]; error?: unknown } = process.platform === 'win32'
    ? await windowsProcessTree(root).then((pids) => ({ pids }), (error: unknown) => ({ pids: [root], error }))
    : { pids: [root] };
  // Every pid read, since a root that exited meanwhile leaves /T nothing to walk from. taskkill's exit code is not trusted:
  // the liveness poll below decides.
  if (process.platform === 'win32') await run('taskkill', ['/F', '/T', ...tree.pids.flatMap((pid) => ['/PID', String(pid)])]);
  else process.kill(-root, 'SIGKILL');
  // A killed process ends after the kill returns, and Windows refuses to remove a folder a live process works in, so
  // home.dispose() would fail.
  const deadline = Date.now() + KILLED_EXIT_TIMEOUT_MS;
  while (tree.pids.some(isAlive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, KILLED_EXIT_POLL_MS));
  if ('error' in tree) throw tree.error;
}

// seconds of a hung main's stacks sample(1) takes; with its symbolication it stays inside RUN_TIMEOUT_MS
const HUNG_SAMPLE_S = 3;

/** macOS sample(1)'s report of `pid`'s threads, which names what a hung quit waits on. */
async function sampledStacks(pid: number): Promise<string> {
  const file = path.join(os.tmpdir(), `damocles-hung-${pid}.sample.txt`);
  try {
    const sampled = await run('/usr/bin/sample', [String(pid), String(HUNG_SAMPLE_S), '-mayDie', '-file', file]);
    return sampled.code === 0 ? fs.readFileSync(file, 'utf8') : `sample exited with code ${sampled.code}: ${sampled.stderr.trim()}`;
  } catch (error) {
    // the kill and its error still follow
    return `sample failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// A loop turn that passes the poll phase, where a pipe's waiting bytes are read.
const pollTurn = (): Promise<void> => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

/**
 * Ends this process's reads of main's stdout and stderr once main has exited and `outputLength` shows what it wrote was read.
 * Playwright's close waits for both pipes to end, and a process that outlives main by design can hold them: on macOS the
 * crash handler, which serves the loopback daemon's processes after a quit.
 */
async function releaseOutput(proc: ChildProcess, outputLength: () => number): Promise<void> {
  for (let read = -1; read !== outputLength();) {
    read = outputLength();
    await pollTurn();
  }
  proc.stdout?.destroy();
  proc.stderr?.destroy();
}

async function closeWithin(app: ElectronApplication, proc: ChildProcess, exit: Promise<void>, outputLength: () => number, note: (text: string) => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), QUIT_TIMEOUT_MS)));
  try {
    // app.close() returns at once when the app's browser connection already closed, before the process exits.
    const closed = Promise.all([app.close(), exit.then(() => releaseOutput(proc, outputLength))]).then(() => 'closed' as const);
    if ((await Promise.race([closed, timedOut])) === 'closed') return;
  } finally {
    clearTimeout(timer);
  }
  // Its output was released at its exit, so what Playwright still waits for is the DevTools connection.
  if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(`the main process exited, but app.close() did not finish within ${QUIT_TIMEOUT_MS} ms: another process holds the app's DevTools connection`);
  const sampledPid = process.platform === 'darwin' ? proc.pid : undefined;
  if (sampledPid !== undefined) note(`\n[e2e] main's stacks after ${QUIT_TIMEOUT_MS} ms of quitting:\n${await sampledStacks(sampledPid)}`);
  const killFailure = await killTree(proc).then(() => '', (error: unknown) => `; reading its process tree failed: ${error instanceof Error ? error.message : String(error)}`);
  throw new Error(`the app did not quit within ${QUIT_TIMEOUT_MS} ms of app.close(); killed it${killFailure}${sampledPid !== undefined ? '; its stacks are in the main output' : ''}`);
}

export interface DesktopApp {
  readonly app: ElectronApplication;
  /** Main-process stdout and stderr so far. */
  output(): string;
  /** The folder Electron writes a minidump of each of the launch's crashed processes into. */
  readonly crashDumps: string;
  startTracing(): Promise<void>;
  /** Stops tracing if it is running, saving the trace when `path` is given. */
  stopTracing(path?: string): Promise<void>;
  /**
   * Quits the app unless it already exited. Rejects when it does not quit in time (it is killed) and, once, when its main
   * process ended other than with exit code 0, which is a crash on the way out whose report is in output().
   */
  close(): Promise<void>;
}

export interface LaunchOptions {
  env?: Record<string, string>;
  args?: string[];
  /** A module the main process requires before the app's main script; a dev launch only. */
  require?: string;
}

// SwiftShader as the GL driver (DAMOCLES_E2E_SOFTWARE_GL=1): a host without a GPU then composites as one with a GPU does.
const SOFTWARE_GL_ARGS: readonly string[] = process.env['DAMOCLES_E2E_SOFTWARE_GL'] === '1' ? ['--use-gl=angle', '--use-angle=swiftshader'] : [];

const homes = new WeakMap<ElectronApplication, HermeticHome>();

/** Holds main's answers on an invoke channel: calls wait until the returned release, then get the real handler's answer. */
export async function holdInvoke(app: ElectronApplication, channel: string): Promise<() => Promise<void>> {
  await app.evaluate(({ ipcMain }, held) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (event: unknown, ...args: unknown[]) => unknown> })._invokeHandlers;
    const answer = handlers.get(held)!;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const releases = (globalThis as unknown as { __e2eHeldInvokes?: Map<string, () => void> }).__e2eHeldInvokes ??= new Map();
    releases.set(held, () => {
      releases.delete(held);
      handlers.set(held, answer);
      open();
    });
    handlers.set(held, async (event, ...args) => {
      await gate;
      return answer(event, ...args);
    });
  }, channel);
  return async () => {
    await app.evaluate((_electron, held) => (globalThis as unknown as { __e2eHeldInvokes: Map<string, () => void> }).__e2eHeldInvokes.get(held)!(), channel);
  };
}

/** The hermetic home `app` runs on, for a helper handed only the launch's app. */
export function homeOf(app: ElectronApplication): HermeticHome {
  const h = homes.get(app);
  if (!h) throw new Error('the app was not started by launchDesktop');
  return h;
}

/**
 * Launches the desktop app on the hermetic home (the packaged executable when PACKAGED_APP_ENV names one), with its output
 * captured for artifacts. With `mainProcess` false, a dev launch refuses main-process calls as a packaged one does.
 */
export async function launchDesktop(h: HermeticHome, options: LaunchOptions = {}, mainProcess = true): Promise<DesktopApp> {
  // one folder per launch, so a minidump names the launch whose process crashed
  const crashDumps = fs.mkdtempSync(path.join(h.root, 'cd'));
  const args = ['--user-data-dir', h.userData, '--crash-reporter-directory', crashDumps, ...SOFTWARE_GL_ARGS, ...(options.args ?? [])];
  const env = hermeticEnv(h, options.env);
  const packaged = packagedAppPath();
  if (packaged !== undefined && options.require !== undefined) throw new Error('a packaged app runs no module ahead of its main script');
  const app = packaged !== undefined
    ? await launchPackaged(packaged, args, env, h.root)
    // chromiumSandbox: without it Playwright prepends --no-sandbox on Linux.
    : await electron.launch({ args: [...(options.require !== undefined ? ['-r', options.require] : []), MAIN_SCRIPT, ...args], env, cwd: h.root, chromiumSandbox: true });
  let output = '';
  let tracing = false;
  let exitReported = false;
  const proc = app.process();
  // A main process killed by a signal (a native abort) keeps exitCode null.
  const exited = (): boolean => proc.exitCode !== null || proc.signalCode !== null;
  const exit = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  proc.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  proc.stderr?.on('data', (d: Buffer) => (output += d.toString()));
  const handed = mainProcess ? app : withoutMainProcess(app);
  homes.set(handed, h);
  return {
    app: handed,
    output: () => output,
    crashDumps,
    startTracing: async () => {
      await app.context().tracing.start({ screenshots: true, snapshots: true });
      tracing = true;
    },
    stopTracing: async (tracePath) => {
      // Playwright discards the trace of an app that exited.
      if (!tracing || exited()) return;
      tracing = false;
      await app.context().tracing.stop(tracePath ? { path: tracePath } : {});
    },
    close: async () => {
      // A packaged app's close bounds its own quit and kills it (packaged-app.ts).
      if (!exited()) await (packaged !== undefined ? app.close() : closeWithin(app, proc, exit, () => output.length, (text) => (output += text)));
      if (exitReported) return;
      exitReported = true;
      if (proc.exitCode !== 0) throw new Error(`the main process ${proc.signalCode !== null ? `died of ${proc.signalCode}` : `exited with code ${proc.exitCode}`} instead of 0; see its main output`);
    },
  };
}

/**
 * Starts the app again on `h` while a launch runs there: it hands `args` to the running app and exits. Tests take the
 * `secondLaunch` fixture, which kills a child that never exits; `args` follow the user data folder, so a link goes after `--`.
 */
export async function spawnSecondLaunch(h: HermeticHome, args: readonly string[] = [], env: Record<string, string> = {}): Promise<ChildProcess> {
  const electronBinary = (await import('electron')).default as unknown as string;
  return spawn(electronBinary, [MAIN_SCRIPT, '--user-data-dir', h.userData, ...args], { env: hermeticEnv(h, env), stdio: 'ignore' });
}

/**
 * The main process log, which holds every line from the first one on; captured stdout starts only once Playwright attaches.
 * While the app runs, the sink writes a line on a later turn of main's event loop, so wait for a line with
 * `expect.poll(() => mainLog(h))`, and read the absence of one only from `quitLog` or `logBeforeQuit`.
 */
export function mainLog(h: HermeticHome): string {
  const file = path.join(h.userData, 'logs', 'Damocles.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

const WILL_QUIT = '[shutdown] will-quit';

/** The main log once the last launch on `h` has quit: the sink writes every pending line as it closes at will-quit. */
export function quitLog(h: HermeticHome): string {
  const log = mainLog(h);
  if (!log.trimEnd().endsWith(WILL_QUIT)) throw new Error(`the main log does not end with ${WILL_QUIT}, so the app has not quit and may still write lines`);
  return log;
}

/** quitLog up to the last quit, for a check about what the app logged before its teardown. */
export function logBeforeQuit(h: HermeticHome): string {
  const log = quitLog(h);
  return log.slice(0, log.lastIndexOf('[shutdown] quitting'));
}

/** Damocles Core's log: every core process the launch forked appends to it. Wait for a line as for mainLog. */
export function coreLog(h: HermeticHome): string {
  const file = path.join(h.userData, 'logs', 'Damocles_Core.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

const CORE_DISPOSED = 'Damocles core disposed';

/** coreLog once the last launch on `h` has quit cleanly: core's last line before it exits names its dispose. */
export function coreQuitLog(h: HermeticHome): string {
  const log = coreLog(h);
  if (!log.trimEnd().endsWith(CORE_DISPOSED)) throw new Error(`the core log does not end with ${CORE_DISPOSED}, so core has not shut down and may still write lines`);
  return log;
}

/** The pid of the running Damocles Core utility process, or undefined while none runs; it is listed a moment after its spawn. */
export async function corePid(app: ElectronApplication): Promise<number | undefined> {
  // fork's serviceName is the metric's name; the metric's serviceName is Chromium's ('node.mojom.NodeService').
  return app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics().find((metric) => metric.type === 'Utility' && metric.name === 'Damocles Core')?.pid);
}

export interface AppHolder {
  readonly pid: number;
  /** The process kind getAppMetrics names, and its service name for a utility process. */
  readonly process: string;
}

async function posixHolderPids(files: readonly string[], pids: ReadonlySet<number>): Promise<number[]> {
  if (process.platform === 'darwin') {
    const listed = await run('/usr/sbin/lsof', ['-w', '-Fpn', '--', ...files]);
    // lsof exits 1 when any named file is not open, after listing the holders of the others; -w keeps warnings off stderr.
    if ((listed.code !== 0 && listed.code !== 1) || listed.stderr.trim() !== '') throw new Error(`lsof exited with code ${listed.code}: ${listed.stderr.trim()}`);
    return listed.stdout.split('\n').filter((line) => line.startsWith('p')).map((line) => Number(line.slice(1))).filter((pid) => pids.has(pid));
  }
  const wanted = new Set(files.map((file) => fs.realpathSync(file)));
  const holders: number[] = [];
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch (err) {
      // A process that exited after getAppMetrics listed it.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const holds = fds.some((fd) => {
      try {
        return wanted.has(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
      } catch {
        // The descriptor closed between the listing and the read.
        return false;
      }
    });
    if (holds) holders.push(pid);
  }
  return holders;
}

/**
 * The app's processes that run Node's fs (main and every utilityProcess.fork child: Damocles Core, the pty and formatter hosts)
 * that hold any of `files` open: Restart Manager on Windows, lsof on macOS, /proc/<pid>/fd on Linux. Only those can open a
 * user's archive through Electron's fs patch; renderers are all sandboxed, and under the setuid sandbox their /proc/<pid>/fd
 * is unreadable. On POSIX an open file still deletes, so this is the only way to see a handle there.
 */
export async function appHolders(app: ElectronApplication, files: readonly string[]): Promise<AppHolder[]> {
  const metrics = await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics()
    .filter((metric) => metric.type === 'Browser' || (metric.type === 'Utility' && metric.serviceName === 'node.mojom.NodeService'))
    .map((metric) => ({ pid: metric.pid, process: metric.name === undefined ? metric.type : `${metric.type} ${metric.name}` })));
  const byPid = new Map(metrics.map((metric) => [metric.pid, metric.process]));
  const pids = process.platform === 'win32'
    ? fileHolders(files).map((holder) => holder.pid).filter((pid) => byPid.has(pid))
    : await posixHolderPids(files, new Set(byPid.keys()));
  return [...new Set(pids)].map((pid) => ({ pid, process: byPid.get(pid)! }));
}

/**
 * The pid of the running Damocles Core once main logged it ready past `since`, an offset into main's log taken before the
 * previous core ended: a pid alone cannot tell a new core from the one before it, which the OS may still list or reuse.
 */
export async function readyCorePid(app: ElectronApplication, h: HermeticHome, since = 0): Promise<number> {
  let pid: number | undefined;
  await expect.poll(async () => {
    pid = await corePid(app);
    return pid !== undefined && mainLog(h).slice(since).includes(`[core] ready (pid ${pid})`);
  }, { timeout: 30_000, message: 'no Damocles Core is ready' }).toBe(true);
  return pid!;
}

/** The pid main last logged ready for Damocles Core, once it has; needs no main-process access, so a packaged app has it too. */
export async function loggedCorePid(h: HermeticHome): Promise<number> {
  let pid: number | undefined;
  await expect.poll(() => {
    const ready = [...mainLog(h).matchAll(/\[core\] ready \(pid (\d+)\)/g)].at(-1);
    pid = ready === undefined ? undefined : Number(ready[1]);
    return pid;
  }, { timeout: 30_000, message: 'main logged no Damocles Core ready' }).toBeDefined();
  return pid!;
}

/** Every file under userData's logs, subfolders such as `stalls` included; read them only once the app has quit. */
export function logFiles(h: HermeticHome): string[] {
  return fs
    .readdirSync(path.join(h.userData, 'logs'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/**
 * Attaches the main-process output, the launch's minidumps and every file under userData's logs, so a failure is debuggable
 * offline. A minidump is symbolized with the symbols archive of the Electron release that wrote it.
 */
export async function attachDiagnostics(testInfo: TestInfo, name: string, desktop: DesktopApp, h: HermeticHome): Promise<void> {
  await testInfo.attach(`${name}-main-output.txt`, { body: desktop.output(), contentType: 'text/plain' });
  const dumps = fs.readdirSync(desktop.crashDumps, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.dmp'));
  for (const dump of dumps) await testInfo.attach(`${name}-crash-${dump.name}`, { path: path.join(dump.parentPath, dump.name), contentType: 'application/octet-stream' });
  const logs = path.join(h.userData, 'logs');
  if (!fs.existsSync(logs)) return;
  for (const file of logFiles(h)) {
    const relative = path.relative(logs, file).split(path.sep).join('-');
    await testInfo.attach(`${name}-${relative}`, { path: file, contentType: file.endsWith('.cpuprofile') ? 'application/json' : 'text/plain' });
  }
}
