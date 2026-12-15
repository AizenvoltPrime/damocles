import { describe, expect, it } from 'vitest';
import type { Win32Processes } from '../../daemon/win32-processes';
import { consoleReaderOf, type ConsoleApi } from '../console-reader';
import { FakeProcesses } from './fake-processes';

const SELF = 9;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_GEN_FAILURE = 31;
const ERROR_INVALID_PARAMETER = 87;

// kernel32's console calls over a table of consoles; SELF, the helper, is the caller
class FakeKernel {
  readonly processes = new FakeProcesses();
  // pid -> the console it is attached to, or 'connecting' while it holds one it has not connected to yet
  readonly consoles = new Map<number, string | 'connecting'>();
  readonly windows = new Map<string, bigint | null>();
  // pids another account owns: AttachConsole refuses them
  readonly foreign = new Set<number>();
  // pids OpenProcess refuses
  readonly unopenable = new Set<number>();
  readonly calls: string[] = [];
  own: string | undefined;
  freeFails = false;
  // runs after each GetConsoleProcessList that stores a list
  afterList: (() => void) | undefined;
  private lastError = 0;

  readonly api: ConsoleApi = {
    attachConsole: (pid) => {
      this.calls.push(`attach ${pid}`);
      const console = this.consoles.get(pid);
      const gone = !this.processes.list().some((process) => process.pid === pid);
      const error = this.own !== undefined || this.foreign.has(pid) ? ERROR_ACCESS_DENIED : gone ? ERROR_INVALID_PARAMETER : console === 'connecting' ? ERROR_GEN_FAILURE : console === undefined ? ERROR_INVALID_HANDLE : 0;
      if (error !== 0) {
        this.lastError = error;
        return 0;
      }
      this.own = console;
      return 1;
    },
    freeConsole: () => {
      this.calls.push('free');
      if (this.freeFails || this.own === undefined) {
        this.lastError = ERROR_INVALID_HANDLE;
        return 0;
      }
      this.own = undefined;
      return 1;
    },
    getConsoleProcessList: (list, count) => {
      if (this.own === undefined) {
        this.lastError = ERROR_INVALID_HANDLE;
        return 0;
      }
      const pids = [...this.consoles].filter(([, console]) => console === this.own).map(([pid]) => pid);
      pids.push(SELF);
      // a list that does not fit stores nothing
      if (pids.length > count) return pids.length;
      pids.forEach((pid, at) => list.writeUInt32LE(pid, at * 4));
      if (count > 1) this.afterList?.();
      return pids.length;
    },
    getConsoleWindow: () => (this.own === undefined ? null : (this.windows.get(this.own) ?? null)),
    getLastError: () => this.lastError,
  };

  add(pid: number, console: string | 'connecting' | undefined): bigint {
    const { created } = this.processes.start(`p${pid}`, pid);
    if (console !== undefined) this.consoles.set(pid, console);
    return created;
  }

  reader(failure?: Error): (pid: number, created: bigint) => ReturnType<ReturnType<typeof consoleReaderOf>> {
    const processes: Win32Processes = {
      open: (pid) => {
        if (this.unopenable.has(pid)) throw new Error(`OpenProcess(${pid}) failed with Win32 error ${ERROR_ACCESS_DENIED}`);
        return this.processes.open(pid);
      },
      list: () => this.processes.list(),
    };
    return consoleReaderOf({
      api: () => {
        if (failure) throw failure;
        return this.api;
      },
      processes: () => processes,
      self: SELF,
    });
  }
}

describe('the console reader', () => {
  it('lists every process attached to the console but itself, however many, with their creation times, and lets the console go', () => {
    const kernel = new FakeKernel();
    kernel.windows.set('pty', 7n);
    const created = new Map<number, bigint>();
    for (let pid = 100; pid < 200; pid++) created.set(pid, kernel.add(pid, 'pty'));
    const read = kernel.reader()(100, created.get(100)!);
    expect(read).toEqual({ members: [...created].map(([pid, start]) => ({ pid, created: start })), window: 7n, unopened: [] });
    expect(kernel.own).toBeUndefined();
    expect(kernel.processes.openHandles).toBe(0);
  });

  it('answers connecting for a process that has not connected to its console, and none for one with no console, gone, or of another start', () => {
    const kernel = new FakeKernel();
    const connecting = kernel.add(101, 'connecting');
    const without = kernel.add(102, undefined);
    const other = kernel.add(104, 'pty');
    const read = kernel.reader();
    expect(read(101, connecting)).toBe('connecting');
    expect(read(102, without)).toBe('none');
    expect(read(103, 5n)).toBe('none');
    expect(read(104, other + 1n)).toBe('none');
    expect(kernel.calls).toEqual(['attach 101', 'attach 102']);
    expect(kernel.processes.openHandles).toBe(0);
  });

  it('lets a console it was started with go for good, and answers none for another account\'s process', () => {
    const kernel = new FakeKernel();
    kernel.windows.set('pty', 7n);
    const shell = kernel.add(101, 'pty');
    kernel.own = 'own';
    expect(kernel.reader()(101, shell)).toEqual({ members: [{ pid: 101, created: shell }], window: 7n, unopened: [] });
    expect(kernel.calls).toEqual(['attach 101', 'free', 'attach 101', 'free']);
    kernel.calls.length = 0;
    kernel.own = 'own';
    const foreign = kernel.add(102, 'theirs');
    kernel.foreign.add(102);
    expect(kernel.reader()(102, foreign)).toBe('none');
    expect(kernel.own).toBeUndefined();
  });

  it('leaves out a member that ended between its two lists, whose pid another process took, and names one it could not open', () => {
    const kernel = new FakeKernel();
    kernel.windows.set('pty', 7n);
    const shell = kernel.add(101, 'pty');
    kernel.add(201, 'pty');
    kernel.add(202, 'pty');
    kernel.unopenable.add(202);
    let lists = 0;
    kernel.afterList = () => {
      if (++lists !== 1) return;
      kernel.processes.exit('p201');
      kernel.consoles.delete(201);
      kernel.add(201, undefined);
    };
    expect(kernel.reader()(101, shell)).toEqual({ members: [{ pid: 101, created: shell }], window: 7n, unopened: [202] });
    expect(kernel.processes.openHandles).toBe(0);
  });

  it('throws when the console cannot be let go or kernel32 cannot be reached', () => {
    const kernel = new FakeKernel();
    const shell = kernel.add(101, 'pty');
    kernel.freeFails = true;
    expect(() => kernel.reader()(101, shell)).toThrow(`FreeConsole failed with Win32 error ${ERROR_INVALID_HANDLE}`);
    expect(kernel.processes.openHandles).toBe(0);
    expect(() => kernel.reader(new Error('koffi failed to load'))(101, shell)).toThrow('koffi failed to load');
  });
});
