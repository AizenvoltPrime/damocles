import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';
import { alive, signalIfRunning } from '../../../__mocks__/process-alive';
import { windowsSystemTool } from '../../../core/system-tools';
import { win32Processes } from '../../daemon/win32-processes';

// A terminal's end as a host runs it, in a process of its own that exits after its shutdown, with the real node-pty, cmd,
// kernel32 and console helper. A process the shell's console holds must end with the terminal, also one that connects to the
// console only after the pseudoconsole closed (a child its parent created just before, which connects as it initializes),
// while a process the shell started without a console runs on, and the helper does not outlive the host.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const KOFFI = path.join(REPO, 'node_modules', 'koffi');
const STEP_TIMEOUT_MS = 30_000;
const GONE_WAIT_MS = 5000;
// what the host's NtTerminateProcess leaves (win32-processes.ts), where a late child whose console failed to start exits by
// itself with STATUS_DLL_INIT_FAILED
const KILLED_EXIT_CODE = 1;

interface Report {
  readonly toolPid: number;
  // created suspended by the tool while attached to the console, so it holds the console without having connected to it
  readonly lateChildPid: number;
  readonly lateChildTid: number;
  readonly detachedPid: number;
}

// Runs in the shell: a long-lived process attached to the console, which starts the late child and the detached one.
const TOOL = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const koffi = require(${JSON.stringify(KOFFI)});
const kernel32 = koffi.load('kernel32.dll');
const createProcess = kernel32.func('__stdcall', 'CreateProcessW', 'int', ['str16', 'str16', 'void*', 'void*', 'int', 'uint32', 'void*', 'void*', 'void*', 'void*']);
const [report, other] = process.argv.slice(2);
const CREATE_SUSPENDED = 0x4;
const startup = Buffer.alloc(104);
startup.writeUInt32LE(104, 0);
const info = Buffer.alloc(24);
const line = '"' + process.execPath + '" -e "setInterval(() => {}, 1000)"';
if (!createProcess(process.execPath, line, null, null, 0, CREATE_SUSPENDED, null, null, startup, info)) throw new Error('CreateProcessW failed');
const detached = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', cwd: other });
detached.unref();
fs.writeFileSync(report + '.tmp', JSON.stringify({ toolPid: process.pid, lateChildPid: info.readUInt32LE(16), lateChildTid: info.readUInt32LE(20), detachedPid: detached.pid }));
fs.renameSync(report + '.tmp', report);
setInterval(() => {}, 1000);
`;

// The host: spawns the shell, starts the tool in it, waits for its report and for the test's go, and shuts down; its pty's
// close resumes the late child, so that child connects to a console whose pseudoconsole has already closed.
const HOST = (folder: string): string => `
import * as fs from 'node:fs';
import { consoleProcesses } from ${JSON.stringify(path.join(folder, 'console-processes.ts'))};
import { createPtySessions } from ${JSON.stringify(path.join(folder, 'sessions.ts'))};
import { createPtyScreen } from ${JSON.stringify(path.join(folder, 'screen.ts'))};
const [nodePtyPath, cmd, cwd, tool, report, go, other, logFile, helperScript] = process.argv.slice(2);
const nodePty = require(nodePtyPath);
const koffi = require('koffi');
const kernel32 = koffi.load('kernel32.dll');
const openThread = kernel32.func('__stdcall', 'OpenThread', 'void*', ['uint32', 'int', 'uint32']);
const resumeThread = kernel32.func('__stdcall', 'ResumeThread', 'uint32', ['void*']);
const closeHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', ['void*']);
const THREAD_SUSPEND_RESUME = 0x2;
const log = (line) => fs.appendFileSync(logFile, line + '\\n');
let lateChildTid = 0;
const resumeLateChild = () => {
  const thread = openThread(THREAD_SUSPEND_RESUME, 0, lateChildTid);
  if (!thread) throw new Error('OpenThread failed');
  resumeThread(thread);
  closeHandle(thread);
};
let printed = false;
const sessions = createPtySessions({
  spawn: (file, args, options) => {
    const pty = nodePty.spawn(file, [...args], { ...options, env: { ...options.env } });
    return {
      get pid() { return pty.pid; },
      get process() { return pty.process; },
      onData: (listener) => pty.onData(listener),
      onExit: (listener) => pty.onExit(listener),
      write: (data) => pty.write(data),
      resize: (cols, rows) => pty.resize(cols, rows),
      pause: () => pty.pause(),
      resume: () => pty.resume(),
      kill: () => {
        pty.kill();
        resumeLateChild();
      },
    };
  },
  post: (message) => {
    if (message.type === 'data') printed = true;
  },
  throttleConpty: true,
  readProcessName: false,
  screen: createPtyScreen,
  console: consoleProcesses({ helperScript, log }),
  log,
});
const until = async (done) => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 20));
};
void (async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry) => entry[1] !== undefined));
  await sessions.handle({ type: 'spawn', id: 'term-1', file: cmd, args: ['/d'], cwd, env, cols: 120, rows: 30, scrollback: 100 });
  await until(() => printed);
  await sessions.handle({ type: 'input', id: 'term-1', data: '"' + process.execPath + '" "' + tool + '" "' + report + '" "' + other + '"\\r' });
  await until(() => fs.existsSync(report) && fs.existsSync(go));
  lateChildTid = JSON.parse(fs.readFileSync(report, 'utf8')).lateChildTid;
  await sessions.handle({ type: 'shutdown' });
  log('shutdown done');
  process.exit(0);
})().catch((err) => {
  log(String(err && err.stack || err));
  process.exit(1);
});
`;

// the test's own hold on the late child, so its exit code is read from that process whatever its pid names later
interface Held {
  readonly exitCode: (waitMs: number) => number | undefined;
  readonly close: () => void;
}

function hold(pid: number): Held {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const koffi = require('koffi') as { load: (name: string) => { func: (convention: string, name: string, result: string, parameters: string[]) => (...args: unknown[]) => unknown } };
  const kernel32 = koffi.load('kernel32.dll');
  const openProcess = kernel32.func('__stdcall', 'OpenProcess', 'void*', ['uint32', 'int', 'uint32']);
  const waitForSingleObject = kernel32.func('__stdcall', 'WaitForSingleObject', 'uint32', ['void*', 'uint32']);
  const getExitCodeProcess = kernel32.func('__stdcall', 'GetExitCodeProcess', 'int', ['void*', 'void*']);
  const closeHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', ['void*']);
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const SYNCHRONIZE = 0x0010_0000;
  const WAIT_OBJECT_0 = 0;
  const handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
  if (!handle) throw new Error(`OpenProcess(${pid}) failed`);
  return {
    exitCode: (waitMs) => {
      if (waitForSingleObject(handle, waitMs) !== WAIT_OBJECT_0) return undefined;
      const code = Buffer.alloc(4);
      if (!getExitCodeProcess(handle, code)) throw new Error('GetExitCodeProcess failed');
      return code.readUInt32LE(0);
    },
    close: () => void closeHandle(handle),
  };
}

const roots: string[] = [];
// what each run left running: the tool's processes, and what the host started (its pseudoconsoles' conhosts, node-pty's
// console-list agents, the console helper)
const left: number[] = [];

afterAll(async () => {
  for (const pid of left) signalIfRunning(pid);
  for (const root of roots) await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// the names of the processes still running after GONE_WAIT_MS
const running = async (processes: Readonly<Record<string, number>>): Promise<string[]> => {
  const deadline = Date.now() + GONE_WAIT_MS;
  for (;;) {
    const names = Object.entries(processes).filter(([, pid]) => alive(pid)).map(([name]) => name);
    if (names.length === 0 || Date.now() > deadline) return names;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

describe.skipIf(process.platform !== 'win32')('ending a Windows terminal', () => {
  // The pty host owns no console (detached: DETACHED_PROCESS). The terminal host owns one whose window its WMI start hides;
  // windowsHide with no inherited stdio gives this one a console with no window (CREATE_NO_WINDOW), which no attach involves.
  it.each([{ host: 'pty host', detached: true }, { host: 'terminal host', detached: false }])('the $host ends every process of its console, one that connects after the close too, and leaves a process without a console running', async ({ detached }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dm-console-end-'));
    roots.push(root);
    const cwd = path.join(root, 'cwd');
    const other = path.join(root, 'other');
    await fs.mkdir(cwd);
    await fs.mkdir(other);
    const tool = path.join(root, 'tool.cjs');
    const reportFile = path.join(root, 'report.json');
    const goFile = path.join(root, 'go');
    const logFile = path.join(root, 'host.log');
    await fs.writeFile(tool, TOOL);
    const source = path.join(root, 'host.ts');
    const folder = path.join(REPO, 'src', 'desktop', 'pty-host');
    await fs.writeFile(source, HOST(folder));
    const host = path.join(root, 'host.cjs');
    const helperScript = path.join(root, 'console-helper.js');
    // koffi and node-pty resolve their native modules from their own folders, as in every bundle (esbuild.config.ts)
    await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'cjs', outfile: host, external: ['koffi', 'node-pty'], logLevel: 'silent' });
    await build({ entryPoints: [path.join(folder, 'console-helper.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: helperScript, external: ['koffi'], logLevel: 'silent' });
    const started = spawn(process.execPath, [host, path.join(REPO, 'node_modules', 'node-pty'), windowsSystemTool('cmd'), cwd, tool, reportFile, goFile, other, logFile, helperScript], {
      stdio: 'ignore',
      windowsHide: true,
      detached,
      env: { ...process.env, NODE_PATH: path.join(REPO, 'node_modules') },
    });
    const exited = new Promise<number | null>((resolve) => started.once('exit', resolve));
    let report: Report | undefined;
    for (const deadline = Date.now() + STEP_TIMEOUT_MS; !report && Date.now() < deadline; ) {
      report = await fs.readFile(reportFile, 'utf8').then((text) => JSON.parse(text) as Report, () => undefined);
      if (!report) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!report) throw new Error(`no report: ${await fs.readFile(logFile, 'utf8').catch(() => '')}`);
    left.push(report.toolPid, report.lateChildPid, report.detachedPid);
    const lateChild = hold(report.lateChildPid);
    try {
      await fs.writeFile(goFile, '');
      const code = await exited;
      const log = await fs.readFile(logFile, 'utf8').catch(() => '');
      const hostChildren = win32Processes().list().filter((entry) => entry.ppid === started.pid).map((entry) => entry.pid);
      left.push(...hostChildren);
      expect(code, log).toBe(0);
      expect(lateChild.exitCode(GONE_WAIT_MS), log).toBe(KILLED_EXIT_CODE);
      expect(await running({ tool: report.toolPid, ...Object.fromEntries(hostChildren.map((pid) => [`host child ${pid}`, pid])) }), log).toEqual([]);
      expect(alive(report.detachedPid)).toBe(true);
      await expect(fs.rm(cwd, { recursive: true })).resolves.toBeUndefined();
    } finally {
      lateChild.close();
    }
  }, 2 * STEP_TIMEOUT_MS);
});
