// The processes of a Windows terminal's console, listed by the console helper (console-helper.ts) and ended by the host through
// handles it holds (win32-processes.ts, koffi required lazily behind the win32 check: docs/invariants.md "koffi is required
// lazily, behind the win32 check, and its failure is reported rather than swallowed"). The host never attaches to a console.
// Why and in which order: docs/invariants.md "The terminal runs in one pty host process".
import { fork, type ChildProcess } from 'node:child_process';
import { withSpawnLock } from '../../core/process-launcher/spawn-lock';
import { win32Processes, type OpenedProcess, type Win32Processes } from '../daemon/win32-processes';
import { encodeRequest, parseAnswer, type ConsoleMembers, type ConsoleRead } from './console-helper-protocol';

// How long the helper may take to answer a read, its start included (about 60 ms measured, for node and for Electron as Node).
// With LATE_ATTACH_WAIT_MS it bounds one terminal's end, which both 2 s shutdown bounds must cover (sessions.test.ts).
export const HELPER_ANSWER_MS = 500;
// An idle helper exits after this, so the ends of terminals closed one after another share one start.
export const HELPER_IDLE_MS = 30_000;
// how often a sweep for late attachers looks again while one of them is still connecting
const CONNECTING_POLL_MS = 10;
// characters of the helper's stderr kept for the line that reports its failure
const MAX_STDERR_CHARS = 2000;

/** The helper process as the host drives it. */
export interface HelperChild {
  // undefined when its start failed
  readonly pid: number | undefined;
  send(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  // why it ended: its start failed or it exited; may be called more than once
  onEnd(listener: (reason: string) => void): void;
  // TerminateProcess through its own handle
  kill(): void;
  // closes its channel, on which it exits
  disconnect(): void;
}

/**
 * Forks the helper detached, so it starts with no console: libuv then passes DETACHED_PROCESS, while a plain fork of Node gets
 * its parent's console, or a console window of its own from a parent without one, and AttachConsole answers it
 * ERROR_ACCESS_DENIED. Electron as Node never owns one, and with stderr a pipe it does not attach to its parent's either.
 */
export function forkConsoleHelper(script: string): HelperChild {
  const child: ChildProcess = withSpawnLock(() => fork(script, [], {
    execPath: process.execPath,
    execArgv: [],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization: 'json',
  }));
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
  });
  return {
    pid: child.pid,
    send: (message) => {
      if (child.connected) child.send(message as never);
    },
    onMessage: (listener) => {
      child.on('message', listener);
    },
    onEnd: (listener) => {
      child.once('error', (err) => listener(`could not start: ${err.message}`));
      // 'close' comes once its stderr ended, so the tail is read
      child.once('close', (code, signal) => listener(`exited with ${code ?? signal}${stderr.trim() === '' ? '' : `: ${stderr.trim()}`}`));
    },
    kill: () => {
      child.kill();
    },
    disconnect: () => {
      if (child.connected) child.disconnect();
    },
  };
}

export interface ConsoleHelper {
  // rejects when the helper fails, does not answer within HELPER_ANSWER_MS or answers outside its contract
  read(pid: number, created: bigint): Promise<ConsoleRead>;
}

/**
 * One helper at a time, started at the first read and closed once idle for `idleMs`. A helper that fails is killed, logged once
 * and every read waiting on it rejected; the next read starts a new one.
 */
export function consoleHelperOf(start: () => HelperChild, log: (line: string) => void, answerMs: number = HELPER_ANSWER_MS, idleMs: number = HELPER_IDLE_MS): ConsoleHelper {
  let current: HelperChild | undefined;
  let nextId = 1;
  const pending = new Map<number, { resolve: (read: ConsoleRead) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  let idle: NodeJS.Timeout | undefined;

  const fail = (helper: HelperChild, reason: string): void => {
    if (current !== helper) return;
    current = undefined;
    clearTimeout(idle);
    helper.kill();
    log(`[terminal] the console helper ${reason}; the next terminal end starts a new one`);
    const error = new Error(`the console helper ${reason}`);
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };

  const close = (): void => {
    const helper = current;
    current = undefined;
    helper?.disconnect();
  };

  const started = (): HelperChild => {
    if (current) return current;
    const helper = start();
    current = helper;
    helper.onMessage((message) => {
      if (current !== helper) return;
      const answer = parseAnswer(message, new Set([process.pid, ...(helper.pid !== undefined ? [helper.pid] : [])]));
      const waiting = answer && pending.get(answer.id);
      if (!answer || !waiting) return fail(helper, 'answered outside its contract');
      if ('error' in answer) return fail(helper, `failed: ${answer.error}`);
      clearTimeout(waiting.timer);
      pending.delete(answer.id);
      waiting.resolve(answer.read);
      if (pending.size === 0) idle = setTimeout(close, idleMs).unref();
    });
    helper.onEnd((reason) => fail(helper, reason));
    return helper;
  };

  return {
    read: (pid, created) => new Promise((resolve, reject) => {
      clearTimeout(idle);
      let helper: HelperChild;
      try {
        helper = started();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`[terminal] the console helper could not start: ${message}; the next terminal end starts a new one`);
        reject(new Error(`the console helper could not start: ${message}`));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => fail(helper, `did not answer within ${answerMs} ms`), answerMs);
      pending.set(id, { resolve, reject, timer });
      helper.send(encodeRequest({ id, pid, created }));
    }),
  };
}

export interface ConsoleProcesses {
  // the shell `pid` names, held open for its termination while the system process list names this host as its parent with
  // the same creation time; undefined when it has ended or its pid names another process; throws when it cannot be opened
  holdShell(pid: number): OpenedProcess | undefined;
  // the processes attached to the console of the process `shell` holds; rejects when the helper fails
  read(shell: OpenedProcess): Promise<ConsoleRead>;
  // each member but `except`, opened at once and kept only while its creation time is the one the read proved
  holdMembers(read: ConsoleMembers, except?: number): OpenedProcess[];
  // NtTerminateProcess through the handle; a failure is logged
  end(member: OpenedProcess): void;
  // Ends each process that connects to the console after the read, found among the children (created no earlier than their
  // parent) of the shell, the members and the processes it ends, until none is still connecting or the deadline (Date.now()
  // ms) passes. A helper that fails ends the sweep.
  endLate(read: ConsoleMembers, shell: OpenedProcess, deadline: number): Promise<void>;
}

export interface ConsoleSystem {
  readonly helper: ConsoleHelper;
  // throws when koffi cannot be loaded
  readonly processes: () => Win32Processes;
  readonly self: number;
  readonly log: (line: string) => void;
}

export function consoleProcessesOf(system: ConsoleSystem): ConsoleProcesses {
  const { helper, log } = system;
  const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  const holdShell = (pid: number): OpenedProcess | undefined => {
    const processes = system.processes();
    const shell = processes.open(pid, true);
    if (!shell) return undefined;
    if (processes.list().some((entry) => entry.pid === pid && entry.ppid === system.self && entry.created === shell.created)) return shell;
    shell.close();
    return undefined;
  };

  const holdMembers = (read: ConsoleMembers, except?: number): OpenedProcess[] => {
    if (read.unopened.length > 0) log(`[terminal] the console processes ${read.unopened.join(', ')} could not be opened, so they are not ended`);
    const held: OpenedProcess[] = [];
    for (const member of read.members) {
      if (member.pid === except) continue;
      let opened: OpenedProcess | undefined;
      try {
        opened = system.processes().open(member.pid, true);
      } catch (err) {
        log(`[terminal] the console process ${member.pid} could not be opened, so it is not ended: ${errorText(err)}`);
        continue;
      }
      // a member that ended since the read, its pid perhaps another process's by now, needs nothing
      if (opened?.created === member.created) held.push(opened);
      else opened?.close();
    }
    return held;
  };

  const end = (member: OpenedProcess): void => {
    try {
      member.terminate();
    } catch (err) {
      log(`[terminal] the console process ${member.pid} could not be ended: ${errorText(err)}`);
    }
  };

  // the read's answer, or undefined once the helper failed or the deadline passed
  const readUntil = async (pid: number, created: bigint, deadline: number): Promise<ConsoleRead | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    const passed = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(deadline - Date.now(), 0));
    });
    try {
      return await Promise.race([helper.read(pid, created).catch(() => undefined), passed]);
    } finally {
      clearTimeout(timer);
    }
  };

  const endLate = async (read: ConsoleMembers, shell: OpenedProcess, deadline: number): Promise<void> => {
    if (read.window === null) return;
    const parents = new Map<number, bigint>([[shell.pid, shell.created], ...read.members.map((member): [number, bigint] => [member.pid, member.created])]);
    // children found on another console or on none, by pid and creation time
    const judged = new Set<string>();
    for (;;) {
      let connecting = false;
      let found = false;
      for (const candidate of system.processes().list()) {
        const parentCreated = parents.get(candidate.ppid);
        const key = `${candidate.pid}:${candidate.created}`;
        if (parentCreated === undefined || candidate.created < parentCreated || parents.has(candidate.pid) || judged.has(key) || candidate.pid === system.self) continue;
        const theirs = await readUntil(candidate.pid, candidate.created, deadline);
        if (theirs === undefined) return;
        if (theirs === 'connecting') connecting = true;
        else if (theirs === 'none' || theirs.window !== read.window) judged.add(key);
        else {
          found = true;
          const fresh = { ...theirs, members: theirs.members.filter((member) => !parents.has(member.pid)) };
          for (const member of fresh.members) parents.set(member.pid, member.created);
          for (const member of holdMembers(fresh)) {
            end(member);
            member.close();
          }
        }
      }
      if ((!connecting && !found) || Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, CONNECTING_POLL_MS));
    }
  };

  return { holdShell, read: (shell) => helper.read(shell.pid, shell.created), holdMembers, end, endLate };
}

/** The host's console processes, read by the helper bundle at `helperScript` (an absolute path), forked at the first read. */
export function consoleProcesses(options: { readonly helperScript: string; readonly log: (line: string) => void }): ConsoleProcesses {
  return consoleProcessesOf({ helper: consoleHelperOf(() => forkConsoleHelper(options.helperScript), options.log), processes: win32Processes, self: process.pid, log: options.log });
}
