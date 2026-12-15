import { describe, expect, it } from 'vitest';
import { encodeAnswer, MAX_CONSOLE_MEMBERS, parseAnswer, parseRequest } from '../console-helper-protocol';
import { consoleHelperOf, consoleProcessesOf, type ConsoleHelper, type HelperChild } from '../console-processes';
import { FakeConsoles, FakeProcesses, KILLED } from './fake-processes';

const HOST = 9;

function system(): { processes: FakeProcesses; helper: FakeConsoles; logged: string[]; consoles: ReturnType<typeof consoleProcessesOf> } {
  const processes = new FakeProcesses();
  const helper = new FakeConsoles(processes);
  const logged: string[] = [];
  return { processes, helper, logged, consoles: consoleProcessesOf({ helper, processes: () => processes, self: HOST, log: (line) => logged.push(line) }) };
}

describe('the console processes', () => {
  it('holds a shell only while the system process list names this host its parent, so a reused pid is never taken for it', () => {
    const { processes, consoles } = system();
    processes.start('shell', 101, HOST);
    expect(consoles.holdShell(101)?.created).toBe(processes.named('shell').created);
    processes.exit('shell');
    expect(consoles.holdShell(101)).toBeUndefined();
    processes.start('other', 102, 77);
    expect(consoles.holdShell(102)).toBeUndefined();
    expect(processes.openHandles).toBe(1);
  });

  it('holds each listed member at once and only while its creation time is the one the read proved, and logs those the helper could not open', async () => {
    const { processes, helper, logged, consoles } = system();
    helper.windows.set('pty', 7n);
    for (const name of ['shell', 'tool', 'gone']) helper.consoles.set(name, 'pty');
    const shell = consoles.holdShell(processes.start('shell', 101, HOST).pid)!;
    processes.start('tool', 201, 101);
    processes.start('gone', 202, 101);
    const read = await consoles.read(shell);
    if (typeof read !== 'object') throw new Error('no console read');
    // ended after the read, its pid taken by an unrelated process
    processes.exit('gone');
    processes.start('editor', 202);
    const held = consoles.holdMembers({ ...read, unopened: [303] }, shell.pid);
    expect(held.map((member) => member.pid)).toEqual([201]);
    expect(processes.openHandles).toBe(2);
    for (const member of held) consoles.end(member);
    expect(processes.named('editor').exitCode).toBeUndefined();
    expect(processes.named('tool').exitCode).toBe(KILLED);
    expect(logged).toEqual(['[terminal] the console processes 303 could not be opened, so they are not ended']);
  });

  it('looks for no late attacher on a console without a window', async () => {
    const { processes, helper, consoles } = system();
    const shell = consoles.holdShell(processes.start('shell', 101, HOST).pid)!;
    processes.start('child', 201, 101);
    await consoles.endLate({ members: [{ pid: 101, created: shell.created }], window: null, unopened: [] }, shell, Date.now() + 10_000);
    expect(helper.reads).toEqual([]);
  });

  it('ends the children of the members that connect to the console after the list, and theirs, through handles, and leaves those on another console, on none or created before their parent', async () => {
    const { processes, helper, consoles } = system();
    helper.windows.set('pty', 7n);
    helper.windows.set('other', 8n);
    helper.consoles.set('shell', 'pty');
    helper.consoles.set('tool', 'pty');
    const shell = consoles.holdShell(processes.start('shell', 101, HOST).pid)!;
    processes.start('tool', 201, 101);
    const read = await consoles.read(shell);
    if (typeof read !== 'object') throw new Error('no console read');
    const held = consoles.holdMembers(read, shell.pid);
    for (const member of [...held, shell]) consoles.end(member);
    for (const member of held) member.close();
    // children created before their parent's end: one connecting, one on the closed console with a connecting child of its own
    for (const [name, pid, ppid, console] of [['late', 301, 201, 'connecting'], ['early', 302, 101, 'pty'], ['grandchild', 401, 302, 'connecting'], ['window', 303, 101, 'other'], ['detached', 304, 201, undefined]] as const) {
      processes.start(name, pid, ppid);
      if (console !== undefined) helper.consoles.set(name, console);
    }
    // a process whose parent pid is a member's but which was created before that member, on a console with the same window
    processes.start('older', 305, 201, 1n);
    helper.windows.set('twin', 7n);
    helper.consoles.set('older', 'twin');
    const late = consoles.endLate(read, shell, Date.now() + 10_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    helper.consoles.set('late', 'pty');
    helper.consoles.set('grandchild', 'pty');
    await late;
    expect(['late', 'early', 'grandchild'].map((name) => processes.named(name).exitCode)).toEqual([KILLED, KILLED, KILLED]);
    expect(['window', 'detached', 'older'].filter((name) => processes.alive(name))).toEqual(['window', 'detached', 'older']);
    expect(helper.reads).not.toContain('older');
    expect(processes.openHandles).toBe(1);
  });

  it('stops waiting for a child still connecting at the deadline, and ends the sweep when the helper fails', async () => {
    const { processes, helper, consoles } = system();
    helper.windows.set('pty', 7n);
    helper.consoles.set('shell', 'pty');
    const shell = consoles.holdShell(processes.start('shell', 101, HOST).pid)!;
    const read = await consoles.read(shell);
    if (typeof read !== 'object') throw new Error('no console read');
    processes.start('late', 301, 101);
    helper.consoles.set('late', 'connecting');
    await consoles.endLate(read, shell, Date.now() + 50);
    expect(processes.alive('late')).toBe(true);
    helper.consoles.set('late', 'pty');
    helper.failing = new Error('the console helper exited with 1');
    await consoles.endLate(read, shell, Date.now() + 10_000);
    expect(processes.alive('late')).toBe(true);
  });
});

// A helper process driven by the test: what it was sent, and its answers and end on demand
class FakeChild implements HelperChild {
  readonly sent: unknown[] = [];
  killed = false;
  disconnected = false;
  private message: (message: unknown) => void = () => undefined;
  private ended: (reason: string) => void = () => undefined;
  readonly pid: number;
  constructor(pid: number) {
    this.pid = pid;
  }
  send(message: unknown): void {
    this.sent.push(message);
  }
  onMessage(listener: (message: unknown) => void): void {
    this.message = listener;
  }
  onEnd(listener: (reason: string) => void): void {
    this.ended = listener;
  }
  kill(): void {
    this.killed = true;
  }
  disconnect(): void {
    this.disconnected = true;
  }
  answer(message: unknown): void {
    this.message(message);
  }
  end(reason: string): void {
    this.ended(reason);
  }
  lastId(): number {
    return (this.sent.at(-1) as { id: number }).id;
  }
}

function helperWith(answerMs = 10_000, idleMs = 10_000): { helper: ConsoleHelper; children: FakeChild[]; logged: string[] } {
  const children: FakeChild[] = [];
  const logged: string[] = [];
  const helper = consoleHelperOf(() => {
    const child = new FakeChild(500 + children.length);
    children.push(child);
    return child;
  }, (line) => logged.push(line), answerMs, idleMs);
  return { helper, children, logged };
}

const settle = <T>(promise: Promise<T>): Promise<T | Error> => promise.catch((err: unknown) => err as Error);

describe('the console helper', () => {
  it('starts at the first read, answers each read by its id, and closes once idle', async () => {
    const { helper, children } = helperWith(10_000, 20);
    expect(children).toHaveLength(0);
    const first = helper.read(101, 1101n);
    const second = helper.read(102, 1102n);
    expect(children).toHaveLength(1);
    const [child] = children;
    expect(child!.sent).toEqual([{ id: 1, pid: 101, created: '1101' }, { id: 2, pid: 102, created: '1102' }]);
    child!.answer(encodeAnswer({ id: 2, read: 'none' }));
    child!.answer(encodeAnswer({ id: 1, read: { members: [{ pid: 101, created: 1101n }], window: 7n, unopened: [] } }));
    expect(await first).toEqual({ members: [{ pid: 101, created: 1101n }], window: 7n, unopened: [] });
    expect(await second).toBe('none');
    expect(child!.disconnected).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(child!.disconnected).toBe(true);
    void helper.read(103, 1103n);
    expect(children).toHaveLength(2);
  });

  it('kills a helper that answers outside its contract, fails every read waiting on it with one log line, and starts a new one for the next read', async () => {
    const { helper, children, logged } = helperWith();
    const reads = [settle(helper.read(101, 1101n)), settle(helper.read(102, 1102n))];
    // the helper's own pid
    children[0]!.answer({ id: 1, read: { members: [{ pid: 500, created: '5' }], window: null, unopened: [] } });
    for (const read of await Promise.all(reads)) expect(read).toBeInstanceOf(Error);
    expect(children[0]!.killed).toBe(true);
    expect(logged).toEqual(['[terminal] the console helper answered outside its contract; the next terminal end starts a new one']);
    void helper.read(103, 1103n);
    expect(children).toHaveLength(2);
  });

  it('fails a read whose helper does not answer in time, exits mid-read or answers an error, each logged once', async () => {
    const timing = helperWith(20);
    expect(await settle(timing.helper.read(101, 1101n))).toBeInstanceOf(Error);
    expect(timing.children[0]!.killed).toBe(true);
    expect(timing.logged).toEqual(['[terminal] the console helper did not answer within 20 ms; the next terminal end starts a new one']);

    const ending = helperWith();
    const read = settle(ending.helper.read(101, 1101n));
    ending.children[0]!.end('exited with 1');
    ending.children[0]!.end('exited with 1');
    expect(await read).toBeInstanceOf(Error);
    expect(ending.logged).toEqual(['[terminal] the console helper exited with 1; the next terminal end starts a new one']);

    const erring = helperWith();
    const failed = settle(erring.helper.read(101, 1101n));
    erring.children[0]!.answer(encodeAnswer({ id: erring.children[0]!.lastId(), error: 'FreeConsole failed with Win32 error 6' }));
    expect(String(await failed)).toContain('FreeConsole failed with Win32 error 6');
    expect(erring.logged).toEqual(['[terminal] the console helper failed: FreeConsole failed with Win32 error 6; the next terminal end starts a new one']);
  });
});

describe('the console helper contract', () => {
  const excluded = new Set([9, 500]);
  const answer = (read: unknown): unknown => ({ id: 3, read });

  it('reads what it encodes', () => {
    const read = { members: [{ pid: 101, created: 18446744073709551615n }], window: 4_000_000_000n, unopened: [202] };
    expect(parseAnswer(encodeAnswer({ id: 3, read }), excluded)).toEqual({ id: 3, read });
    expect(parseAnswer(encodeAnswer({ id: 3, read: 'connecting' }), excluded)).toEqual({ id: 3, read: 'connecting' });
    expect(parseAnswer({ id: 3, error: 'x'.repeat(2000) }, excluded)).toEqual({ id: 3, error: 'x'.repeat(500) });
    expect(parseRequest({ id: 1, pid: 101, created: '1101' })).toEqual({ id: 1, pid: 101, created: 1101n });
  });

  it.each([
    ['no id', { read: 'none' }],
    ['an unknown read', answer('maybe')],
    ['a pid of 0', answer({ members: [{ pid: 0, created: '1' }], window: null, unopened: [] })],
    ['a fractional pid', answer({ members: [{ pid: 1.5, created: '1' }], window: null, unopened: [] })],
    ['a pid past 32 bits', answer({ members: [{ pid: 2 ** 32, created: '1' }], window: null, unopened: [] })],
    ['the host', answer({ members: [{ pid: 9, created: '1' }], window: null, unopened: [] })],
    ['the helper', answer({ members: [], window: null, unopened: [500] })],
    ['a pid twice', answer({ members: [{ pid: 101, created: '1' }], window: null, unopened: [101] })],
    ['a creation time of 0', answer({ members: [{ pid: 101, created: '0' }], window: null, unopened: [] })],
    ['a creation time past 64 bits', answer({ members: [{ pid: 101, created: '18446744073709551616' }], window: null, unopened: [] })],
    ['a numeric creation time', answer({ members: [{ pid: 101, created: 5 }], window: null, unopened: [] })],
    ['a window that is no number', answer({ members: [], window: '0x7', unopened: [] })],
    ['too many processes', answer({ members: [], window: null, unopened: Array.from({ length: MAX_CONSOLE_MEMBERS + 1 }, (_, at) => at + 1000) })],
  ])('refuses an answer with %s', (_name, value) => {
    expect(parseAnswer(value, excluded)).toBeUndefined();
  });
});
