// The console helper's reads of a Windows console's processes, through kernel32 over koffi, required lazily behind the win32
// check (docs/invariants.md "koffi is required lazily, behind the win32 check, and its failure is reported rather than
// swallowed"). Only the console helper loads this module: an attach makes its caller one of the console's processes.
import type { OpenedProcess, Win32Processes } from '../daemon/win32-processes';
import { MAX_CONSOLE_MEMBERS, type ConsoleRead } from './console-helper-protocol';

// AttachConsole's answer while the caller is attached to a console, and for a process of another account
const ERROR_ACCESS_DENIED = 5;
// AttachConsole's answer for a process that holds a console it has not connected to yet; it connects as it initializes
const ERROR_GEN_FAILURE = 31;
const LIST_START_COUNT = 64;

// Win32 BOOL is a 4-byte int, bound as int and compared with zero
export interface ConsoleApi {
  attachConsole: (pid: number) => number;
  freeConsole: () => number;
  getConsoleProcessList: (list: Buffer, count: number) => number;
  getConsoleWindow: () => bigint | null;
  // koffi keeps the thread's last error from Node and V8 between its calls
  getLastError: () => number;
}

interface KoffiModule {
  load: (library: string) => { func: (convention: string, name: string, result: string, parameters: string[]) => unknown };
}

let bound: ConsoleApi | undefined;

/** The console calls, bound at the first call; a load failure throws to that caller, and the next call tries again. */
export function consoleApi(): ConsoleApi {
  if (bound) return bound;
  if (process.platform !== 'win32') throw new Error('kernel32 exists only on Windows');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const koffi = require('koffi') as KoffiModule;
  const kernel32 = koffi.load('kernel32.dll');
  bound = {
    attachConsole: kernel32.func('__stdcall', 'AttachConsole', 'int', ['uint32']) as ConsoleApi['attachConsole'],
    freeConsole: kernel32.func('__stdcall', 'FreeConsole', 'int', []) as ConsoleApi['freeConsole'],
    getConsoleProcessList: kernel32.func('__stdcall', 'GetConsoleProcessList', 'uint32', ['void*', 'uint32']) as ConsoleApi['getConsoleProcessList'],
    getConsoleWindow: kernel32.func('__stdcall', 'GetConsoleWindow', 'void*', []) as ConsoleApi['getConsoleWindow'],
    getLastError: kernel32.func('__stdcall', 'GetLastError', 'uint32', []) as ConsoleApi['getLastError'],
  };
  return bound;
}

export interface ConsoleReaderSystem {
  // each throws when koffi cannot be loaded
  readonly api: () => ConsoleApi;
  readonly processes: () => Win32Processes;
  readonly self: number;
}

/**
 * Reads the processes attached to the console of the process `pid` names while its creation time is `created`, holding it open
 * so the pid names no other process meanwhile, in one attach that is let go before this returns. Each member is opened and
 * kept only while a second list still names it: a pid a list names belongs to a process its conhost still holds, and no two
 * held processes share a pid, so each creation time read is that member's. Throws when kernel32 cannot be reached or the
 * console cannot be let go, which leaves the caller unable to attach again.
 */
export function consoleReaderOf(system: ConsoleReaderSystem): (pid: number, created: bigint) => ConsoleRead {
  return (pid, created) => {
    const api = system.api();
    const processes = system.processes();
    const attach = (target: number): number => (api.attachConsole(target) !== 0 ? 0 : api.getLastError());
    // GetConsoleProcessList answers 0 when the caller has no console
    const attached = (): boolean => api.getConsoleProcessList(Buffer.alloc(4), 1) !== 0;
    const free = (): void => {
      if (api.freeConsole() === 0) throw new Error(`FreeConsole failed with Win32 error ${api.getLastError()}`);
    };
    const list = (): number[] => {
      for (let count = LIST_START_COUNT; ; ) {
        const pids = Buffer.alloc(count * 4);
        const answered = api.getConsoleProcessList(pids, count);
        if (answered === 0) throw new Error(`GetConsoleProcessList failed with Win32 error ${api.getLastError()}`);
        if (answered > MAX_CONSOLE_MEMBERS) throw new Error(`the console lists ${answered} processes, more than ${MAX_CONSOLE_MEMBERS}`);
        // a list that does not fit stores nothing and answers its length, which can grow before the next call
        if (answered <= count) return Array.from({ length: answered }, (_, at) => pids.readUInt32LE(at * 4)).filter((member) => member !== system.self && member !== 0);
        count = answered + LIST_START_COUNT;
      }
    };
    // another account's or a protected process cannot be opened, and its console is not this account's to end
    const open = (target: number): OpenedProcess | undefined | 'denied' => {
      try {
        return processes.open(target, false);
      } catch {
        return 'denied';
      }
    };

    const target = open(pid);
    if (target === undefined || target === 'denied') return 'none';
    try {
      if (target.created !== created) return 'none';
      let error = attach(pid);
      // started with a console after all: it is let go for good, since nothing needs it
      if (error === ERROR_ACCESS_DENIED && attached()) {
        free();
        error = attach(pid);
      }
      if (error === ERROR_GEN_FAILURE) return 'connecting';
      if (error !== 0) return 'none';
      const held: OpenedProcess[] = [];
      try {
        const unopened: number[] = [];
        for (const member of list()) {
          const opened = open(member);
          if (opened === 'denied') unopened.push(member);
          else if (opened) held.push(opened);
        }
        const still = new Set(list());
        return {
          members: held.filter((member) => still.has(member.pid)).map((member) => ({ pid: member.pid, created: member.created })),
          window: api.getConsoleWindow(),
          unopened: unopened.filter((member) => still.has(member)),
        };
      } finally {
        for (const member of held) member.close();
        free();
      }
    } finally {
      target.close();
    }
  };
}
