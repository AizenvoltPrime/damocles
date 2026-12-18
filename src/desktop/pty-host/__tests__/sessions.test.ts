import { describe, expect, it } from 'vitest';
import { TERMINAL_HIGH_WATERMARK_CHARS } from '../../preload/terminal-channels';
import { HOST_SHUTDOWN_TIMEOUT_MS } from '../../main/terminal/terminal-service';
import { SHUTDOWN_TIMEOUT_MS } from '../../terminal-host/host';
import type { HostMessage, HostRequest } from '../protocol';
import { consoleProcessesOf, HELPER_ANSWER_MS, type ConsoleProcesses } from '../console-processes';
import { createPtyScreen } from '../screen';
import { createPtySessions, LATE_ATTACH_WAIT_MS, SHELL_PID_WAIT_MS, type Pty, type PtySessions } from '../sessions';
import { FakeConsoles, FakeProcesses, KILLED } from './fake-processes';

class FakePty implements Pty {
  pid = 42;
  readonly process = 'sh';
  paused = false;
  killed = false;
  // what a Windows pty's end did, in order; kill closes the pseudoconsole
  events: string[] | undefined;
  private dataListener: (data: string) => void = () => undefined;
  private exitListener: (event: { exitCode: number }) => void = () => undefined;
  onData(listener: (data: string) => void): void {
    this.dataListener = listener;
  }
  onExit(listener: (event: { exitCode: number }) => void): void {
    this.exitListener = listener;
  }
  print(data: string): void {
    this.dataListener(data);
  }
  exit(exitCode: number): void {
    this.exitListener({ exitCode });
  }
  write(): void {}
  resize(): void {}
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
  kill(): void {
    this.killed = true;
    this.events?.push(`close ${this.pid}`);
  }
}

const SPAWN: Extract<HostRequest, { type: 'spawn' }> = { type: 'spawn', id: 'term-1', file: '/bin/sh', args: [], cwd: '/', env: {}, cols: 80, rows: 24, scrollback: 1000 };

function sessionsWith(selfAcknowledge: boolean): { sessions: PtySessions; ptys: FakePty[]; posted: HostMessage[] } {
  const ptys: FakePty[] = [];
  const posted: HostMessage[] = [];
  const sessions = createPtySessions({
    spawn: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
    post: (message) => posted.push(message),
    throttleConpty: false,
    readProcessName: false,
    screen: createPtyScreen,
    selfAcknowledge,
    log: () => undefined,
  });
  return { sessions, ptys, posted };
}

// the screen has consumed every write so far once a serialize answers
const parsed = (sessions: PtySessions): Promise<void> => sessions.handle({ type: 'serialize', id: 'term-1' });

describe('the pty sessions', () => {
  // main issues each id once, so a duplicate is its bug and ends the pty host loudly rather than read as the terminal's end
  it('rejects a spawn whose id is running, starts no second pty and leaves the first running', async () => {
    const { sessions, ptys, posted } = sessionsWith(false);
    await sessions.handle(SPAWN);
    await expect(sessions.handle(SPAWN)).rejects.toThrow('terminal term-1 is already running');
    expect(posted.filter((message) => message.type === 'error')).toEqual([]);
    expect(ptys).toHaveLength(1);
    expect(ptys[0]!.killed).toBe(false);
    ptys[0]!.print('still here');
    await parsed(sessions);
    expect(posted.some((message) => message.type === 'data' && message.data === 'still here')).toBe(true);
  });

  it('starts no pty and answers error when its screen cannot be made, holding no session for it', async () => {
    const ptys: FakePty[] = [];
    const posted: HostMessage[] = [];
    let broken = true;
    const sessions = createPtySessions({
      spawn: () => {
        const pty = new FakePty();
        ptys.push(pty);
        return pty;
      },
      post: (message) => posted.push(message),
      throttleConpty: false,
      readProcessName: false,
      screen: (options) => {
        if (broken) throw new Error('no screen');
        return createPtyScreen(options);
      },
      log: () => undefined,
    });
    await expect(sessions.handle(SPAWN)).resolves.toBeUndefined();
    expect(posted).toEqual([{ type: 'error', id: 'term-1', message: 'no screen' }]);
    expect(ptys).toHaveLength(0);
    broken = false;
    await sessions.handle(SPAWN);
    expect(posted.at(-1)).toEqual({ type: 'ready', id: 'term-1', pid: 42 });
  });

  it('disposes the screen and answers error when the pty does not start', async () => {
    const posted: HostMessage[] = [];
    const disposed: boolean[] = [];
    let missing = true;
    const sessions = createPtySessions({
      spawn: () => {
        if (missing) throw new Error('no such shell');
        return new FakePty();
      },
      post: (message) => posted.push(message),
      throttleConpty: false,
      readProcessName: false,
      screen: (options) => {
        const screen = createPtyScreen(options);
        const at = disposed.push(false) - 1;
        return {
          ...screen,
          dispose: () => {
            disposed[at] = true;
            screen.dispose();
          },
        };
      },
      log: () => undefined,
    });
    await expect(sessions.handle(SPAWN)).resolves.toBeUndefined();
    expect(posted).toEqual([{ type: 'error', id: 'term-1', message: 'no such shell' }]);
    expect(disposed).toEqual([true]);
    missing = false;
    await sessions.handle(SPAWN);
    expect(posted.at(-1)).toEqual({ type: 'ready', id: 'term-1', pid: 42 });
    expect(disposed).toEqual([true, false]);
  });

  it('forgets the unacknowledged output and resumes the pty when the acknowledging side changes', async () => {
    const { sessions, ptys } = sessionsWith(false);
    await sessions.handle(SPAWN);
    const pty = ptys[0]!;
    pty.print('x'.repeat(TERMINAL_HIGH_WATERMARK_CHARS + 1));
    await parsed(sessions);
    expect(pty.paused).toBe(true);
    sessions.setSelfAcknowledge(true);
    expect(pty.paused).toBe(false);
    // acknowledged by the screen from here on, whatever the parent acks
    pty.print('x'.repeat(TERMINAL_HIGH_WATERMARK_CHARS + 1));
    await parsed(sessions);
    expect(pty.paused).toBe(false);
    sessions.setSelfAcknowledge(false);
    pty.print('x'.repeat(TERMINAL_HIGH_WATERMARK_CHARS + 1));
    await parsed(sessions);
    expect(pty.paused).toBe(true);
    await sessions.handle({ type: 'ack', id: 'term-1', chars: TERMINAL_HIGH_WATERMARK_CHARS + 1 });
    expect(pty.paused).toBe(false);
  });

  it('drops a screen acknowledgement that was pending when the acknowledging side changed', async () => {
    const { sessions, ptys } = sessionsWith(true);
    await sessions.handle(SPAWN);
    const pty = ptys[0]!;
    // parsed only after the switch: its acknowledgement must not count against the parent's
    pty.print('x'.repeat(1000));
    sessions.setSelfAcknowledge(false);
    pty.print('x'.repeat(TERMINAL_HIGH_WATERMARK_CHARS + 1));
    await parsed(sessions);
    expect(pty.paused).toBe(true);
  });

  it('kills a pty and nothing else without a console to end, at a kill, a killAll and a shutdown', async () => {
    const { sessions, ptys } = sessionsWith(false);
    await sessions.handle(SPAWN);
    await sessions.handle({ ...SPAWN, id: 'term-2' });
    await sessions.handle({ ...SPAWN, id: 'term-3' });
    await sessions.handle({ type: 'kill', id: 'term-1' });
    expect(ptys.map((pty) => pty.killed)).toEqual([true, false, false]);
    await sessions.handle({ type: 'killAll' });
    expect(ptys.map((pty) => pty.killed)).toEqual([true, true, true]);
    await sessions.handle({ ...SPAWN, id: 'term-4' });
    await sessions.handle({ type: 'shutdown' });
    expect(ptys.map((pty) => pty.killed)).toEqual([true, true, true, true]);
  });
});

interface WindowsSessions {
  readonly sessions: PtySessions;
  readonly ptys: FakePty[];
  readonly events: string[];
  readonly logged: string[];
  readonly processes: FakeProcesses;
  readonly helper: FakeConsoles;
  // settles every endLate in flight
  readonly release: () => void;
}

const HOST = 9;

// ptys spawned with pid 0, as node-pty's Windows ptys are, whose consoles the real console processes end over a fake process
// table and helper, each step recorded in events
function windowsSessions(): WindowsSessions {
  const ptys: FakePty[] = [];
  const events: string[] = [];
  const logged: string[] = [];
  const processes = new FakeProcesses();
  const helper = new FakeConsoles(processes);
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const real = consoleProcessesOf({ helper, processes: () => processes, self: HOST, log: (line) => logged.push(line) });
  const pids = (members: readonly { readonly pid: number }[]): string => members.map((member) => member.pid).join(',');
  const consoles: ConsoleProcesses = {
    holdShell: (pid) => {
      const shell = real.holdShell(pid);
      events.push(`hold ${pid}${shell ? '' : ' none'}`);
      return shell;
    },
    read: (shell) => {
      events.push(`read ${shell.pid}`);
      return real.read(shell);
    },
    holdMembers: (read, except) => {
      const held = real.holdMembers(read, except);
      events.push(`hold members ${pids(held)}`);
      return held;
    },
    end: (member) => {
      events.push(`end ${member.pid}`);
      real.end(member);
    },
    endLate: async (read, shell, deadline) => {
      events.push(`endLate ${pids(read.members)}`);
      await released;
      await real.endLate(read, shell, deadline);
      events.push('endLate done');
    },
  };
  const sessions = createPtySessions({
    spawn: () => {
      const pty = new FakePty();
      pty.pid = 0;
      pty.events = events;
      ptys.push(pty);
      return pty;
    },
    post: () => undefined,
    throttleConpty: false,
    readProcessName: false,
    screen: createPtyScreen,
    console: consoles,
    log: (line) => logged.push(line),
  });
  return { sessions, ptys, events, logged, processes, helper, release };
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const until = async (done: () => boolean): Promise<void> => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
};

describe('ending a Windows pty', () => {
  it('holds each listed process right after the read, before the pseudoconsole closes, ends them and the shell through those handles after, then the late attachers, and the shutdown waits for that', async () => {
    const { sessions, ptys, events, processes, helper, release } = windowsSessions();
    helper.windows.set('pty', 7n);
    for (const name of ['shell', 'tool', 'job']) helper.consoles.set(name, 'pty');
    await sessions.handle(SPAWN);
    processes.start('shell', 101, HOST);
    processes.start('tool', 201, 101);
    processes.start('job', 202, 101);
    ptys[0]!.pid = 101;
    let done = false;
    const shutdown = sessions.handle({ type: 'shutdown' }).then(() => (done = true));
    await until(() => events.at(-1)?.startsWith('endLate') === true);
    expect(events).toEqual(['hold 101', 'read 101', 'hold members 201,202', 'close 101', 'end 201', 'end 202', 'end 101', 'endLate 101,201,202']);
    expect(done).toBe(false);
    release();
    await shutdown;
    expect(events.at(-1)).toBe('endLate done');
    expect(['shell', 'tool', 'job'].map((name) => processes.named(name).exitCode)).toEqual([KILLED, KILLED, KILLED]);
    expect(processes.openHandles).toBe(0);
  });

  it('ends no process that took a listed pid, neither between the read and the hold nor after the close', async () => {
    const { sessions, ptys, processes, helper, release } = windowsSessions();
    release();
    helper.windows.set('pty', 7n);
    for (const name of ['shell', 'tool', 'job']) helper.consoles.set(name, 'pty');
    await sessions.handle(SPAWN);
    processes.start('shell', 101, HOST);
    processes.start('tool', 201, 101);
    processes.start('job', 202, 101);
    ptys[0]!.pid = 101;
    // job ends once the helper listed it, and an unrelated process takes its pid before the host opens it
    const read = helper.read.bind(helper);
    helper.read = async (pid, created) => {
      const answer = await read(pid, created);
      processes.exit('job');
      processes.start('builder', 202);
      return answer;
    };
    // the close ends every process still attached, and an unrelated process takes tool's pid where it is free
    let reused = 0;
    ptys[0]!.kill = () => {
      processes.exit('tool');
      processes.exit('shell');
      reused = processes.free(201) ? 201 : 301;
      processes.start('editor', reused);
    };
    await sessions.handle({ type: 'shutdown' });
    expect(reused).toBe(301);
    expect(['builder', 'editor'].filter((name) => processes.alive(name))).toEqual(['builder', 'editor']);
    expect(processes.openHandles).toBe(0);
  });

  it('holds each shell from the moment its pid is known, printed or not, and lets go of a shell that exited', async () => {
    const { sessions, ptys, events, processes } = windowsSessions();
    await sessions.handle(SPAWN);
    await sessions.handle({ ...SPAWN, id: 'term-2' });
    processes.start('silent', 101, HOST);
    ptys[0]!.pid = 101;
    await until(() => events.includes('hold 101'));
    expect(processes.openHandles).toBe(1);
    processes.start('ended', 102, HOST);
    ptys[1]!.pid = 102;
    await until(() => events.includes('hold 102'));
    processes.exit('ended');
    ptys[1]!.exit(0);
    expect(processes.openHandles).toBe(1);
    await sessions.handle({ type: 'shutdown' });
    expect(events.filter((event) => event.startsWith('read'))).toEqual(['read 101']);
    expect(ptys.map((pty) => pty.killed)).toEqual([true, false]);
    expect(processes.openHandles).toBe(0);
  });

  it('stops waiting for a pty whose shell exits before it had a pid, and reads and ends nothing', async () => {
    const { sessions, ptys, events } = windowsSessions();
    await sessions.handle(SPAWN);
    const shutdown = sessions.handle({ type: 'shutdown' });
    await turn();
    ptys[0]!.exit(1);
    await shutdown;
    expect(events).toEqual([]);
  });

  it('answers a kill of a pty that never gets a pid SHELL_PID_WAIT_MS after its end began, only closing its pseudoconsole, and stops polling for that pid', async () => {
    const { sessions, ptys, events, processes } = windowsSessions();
    await sessions.handle(SPAWN);
    const began = Date.now();
    await sessions.handle({ type: 'kill', id: 'term-1' });
    expect(Date.now() - began).toBeGreaterThanOrEqual(SHELL_PID_WAIT_MS - 1);
    expect(events).toEqual(['close 0']);
    processes.start('shell', 101, HOST);
    ptys[0]!.pid = 101;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual(['close 0']);
    expect(processes.openHandles).toBe(0);
  });

  it('ends the shell alone when the helper fails or the shell has not connected to its console yet, and looks for no late attacher', async () => {
    const failing = windowsSessions();
    failing.helper.failing = new Error('the console helper exited with 1');
    await failing.sessions.handle(SPAWN);
    failing.processes.start('shell', 101, HOST);
    failing.ptys[0]!.pid = 101;
    await failing.sessions.handle({ type: 'shutdown' });
    expect(failing.events).toEqual(['hold 101', 'read 101', 'close 101', 'end 101']);
    expect(failing.logged).toEqual(['the console of shell 101 could not be read, so only the shell is ended: the console helper exited with 1']);
    expect(failing.processes.named('shell').exitCode).toBe(KILLED);

    const connecting = windowsSessions();
    connecting.helper.consoles.set('shell', 'connecting');
    await connecting.sessions.handle(SPAWN);
    connecting.processes.start('shell', 102, HOST);
    connecting.ptys[0]!.pid = 102;
    await connecting.sessions.handle({ type: 'shutdown' });
    expect(connecting.events).toEqual(['hold 102', 'read 102', 'close 102', 'end 102']);
    expect(connecting.processes.openHandles).toBe(0);
  });

  // node-pty reports a Windows shell's exit up to a second after it ended, and its pid may name another process by then
  it('only closes the pseudoconsole of a shell that had ended when its pid became known, or whose pid names a process this host did not start', async () => {
    const { sessions, ptys, events, processes } = windowsSessions();
    await sessions.handle(SPAWN);
    await sessions.handle({ ...SPAWN, id: 'term-2' });
    ptys[0]!.pid = 101;
    processes.start('stranger', 102, 77);
    ptys[1]!.pid = 102;
    await until(() => events.length === 2);
    await sessions.handle({ type: 'shutdown' });
    expect(events).toEqual(['hold 101 none', 'hold 102 none', 'close 101', 'close 102']);
    expect(processes.alive('stranger')).toBe(true);
    expect(processes.openHandles).toBe(0);
  });

  // a worktree's removal waits for this answer, since Windows refuses to remove a folder a process still runs in
  it('ends one terminal\'s console at its kill the same way, answering the kill only once that end is over, without holding the next spawn, and the shutdown waits for that end', async () => {
    const { sessions, ptys, events, processes, helper, release } = windowsSessions();
    helper.windows.set('pty', 7n);
    helper.consoles.set('shell', 'pty');
    await sessions.handle(SPAWN);
    processes.start('shell', 101, HOST);
    ptys[0]!.pid = 101;
    let killed = false;
    const kill = sessions.handle({ type: 'kill', id: 'term-1' }).then(() => (killed = true));
    await until(() => events.at(-1)?.startsWith('endLate') === true);
    expect(events).toEqual(['hold 101', 'read 101', 'hold members ', 'close 101', 'end 101', 'endLate 101']);
    await sessions.handle({ ...SPAWN, id: 'term-2' });
    expect(ptys).toHaveLength(2);
    expect(killed).toBe(false);
    ptys[1]!.exit(0);
    let done = false;
    const shutdown = sessions.handle({ type: 'shutdown' }).then(() => (done = true));
    await turn();
    expect(done).toBe(false);
    release();
    await Promise.all([shutdown, kill]);
    expect(events.at(-1)).toBe('endLate done');
    expect(processes.openHandles).toBe(0);
  });

  it('answers a kill that a killAll overtook only once the killAll ended that terminal\'s console', async () => {
    const { sessions, ptys, events, processes, helper, release } = windowsSessions();
    helper.windows.set('pty', 7n);
    helper.consoles.set('shell', 'pty');
    await sessions.handle(SPAWN);
    processes.start('shell', 101, HOST);
    ptys[0]!.pid = 101;
    let killed = false;
    const kill = sessions.handle({ type: 'kill', id: 'term-1' }).then(() => (killed = true));
    await sessions.handle({ type: 'killAll' });
    await until(() => events.at(-1)?.startsWith('endLate') === true);
    await turn();
    expect(killed).toBe(false);
    release();
    await kill;
    expect(events.at(-1)).toBe('endLate done');
    expect(processes.openHandles).toBe(0);
  });

  it('bounds one end within both 2 s shutdown bounds: the wait for the shell\'s pid, the helper\'s answer and the wait for late attachers', () => {
    expect(SHELL_PID_WAIT_MS + HELPER_ANSWER_MS + LATE_ATTACH_WAIT_MS).toBeLessThan(Math.min(HOST_SHUTDOWN_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS));
  });
});
