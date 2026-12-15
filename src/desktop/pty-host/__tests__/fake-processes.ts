import type { OpenedProcess, SystemProcess, Win32Processes } from '../../daemon/win32-processes';
import type { ConsoleRead } from '../console-helper-protocol';
import type { ConsoleHelper } from '../console-processes';

// what win32-processes' terminate leaves as the exit code
export const KILLED = 1;

export interface FakeProcess {
  readonly name: string;
  readonly pid: number;
  readonly ppid: number;
  readonly created: bigint;
  exitCode: number | undefined;
}

/**
 * A process table with Windows' handle rules: a handle names the process it opened, never a later one with its pid, and a pid
 * is reused only once no handle holds its process.
 */
export class FakeProcesses implements Win32Processes {
  private readonly byPid = new Map<number, FakeProcess>();
  readonly all: FakeProcess[] = [];
  // handles opened and not closed yet
  openHandles = 0;
  private clock = 1000n;
  private readonly holds = new Map<FakeProcess, number>();

  // whether a new process may take pid: none runs with it and no handle holds the one that had it
  free(pid: number): boolean {
    const had = this.byPid.get(pid);
    return !had || (had.exitCode !== undefined && (this.holds.get(had) ?? 0) === 0);
  }

  // created: a creation time of its own, else later than every process before it
  start(name: string, pid: number, ppid = 1, created?: bigint): FakeProcess {
    if (!this.free(pid)) throw new Error(`pid ${pid} is not free`);
    const process: FakeProcess = { name, pid, ppid, created: created ?? (this.clock += 10n), exitCode: undefined };
    this.byPid.set(pid, process);
    this.all.push(process);
    return process;
  }

  exit(name: string, exitCode = 0): void {
    const process = this.named(name);
    process.exitCode ??= exitCode;
  }

  named(name: string): FakeProcess {
    const found = this.all.find((process) => process.name === name);
    if (!found) throw new Error(`no process ${name}`);
    return found;
  }

  alive(name: string): boolean {
    return this.named(name).exitCode === undefined;
  }

  open(pid: number): OpenedProcess | undefined {
    const process = this.byPid.get(pid);
    if (!process || process.exitCode !== undefined) return undefined;
    this.openHandles++;
    this.holds.set(process, (this.holds.get(process) ?? 0) + 1);
    let open = true;
    return {
      pid,
      created: process.created,
      terminate: () => {
        if (!open) throw new Error('terminate through a closed handle');
        process.exitCode ??= KILLED;
      },
      close: () => {
        if (!open) return;
        open = false;
        this.openHandles--;
        this.holds.set(process, (this.holds.get(process) ?? 1) - 1);
      },
    };
  }

  list(): SystemProcess[] {
    return [...this.byPid.values()].filter((process) => process.exitCode === undefined).map(({ pid, ppid, created }) => ({ pid, ppid, created }));
  }
}

// The helper's answers over a table: each process name's console, 'connecting' while it has not connected to it yet
export class FakeConsoles implements ConsoleHelper {
  readonly consoles = new Map<string, string | 'connecting'>();
  readonly windows = new Map<string, bigint | null>();
  readonly reads: string[] = [];
  failing: Error | undefined;
  private readonly processes: FakeProcesses;
  constructor(processes: FakeProcesses) {
    this.processes = processes;
  }

  read(pid: number, created: bigint): Promise<ConsoleRead> {
    const target = this.processes.all.find((process) => process.pid === pid && process.created === created && process.exitCode === undefined);
    this.reads.push(target?.name ?? `pid ${pid}`);
    if (this.failing) return Promise.reject(this.failing);
    const own = target && this.consoles.get(target.name);
    if (own === 'connecting') return Promise.resolve('connecting');
    if (own === undefined) return Promise.resolve('none');
    const members = this.processes.all.filter((process) => process.exitCode === undefined && this.consoles.get(process.name) === own).map((process) => ({ pid: process.pid, created: process.created }));
    return Promise.resolve({ members, window: this.windows.get(own) ?? null, unopened: [] });
  }
}
