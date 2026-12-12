import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest';
import type { ProcessEntry } from '../../pi-session/tools/process-table';
import type { ListProcesses } from '../group-anchor';
import type { LauncherEvent, ReapTarget } from '../protocol';
import { createLauncherHost } from '../worker';

// The records a POSIX session job writes down its sentinel's pipe.
const records = vi.hoisted(() => [] as string[]);
vi.mock('../../pi-session/tools/shell-sentinel-client', () => ({
  startShellSentinel: () => ({
    register: (pgid: number) => void records.push(`r${pgid}`),
    shellExited: (pgid: number) => void records.push(`x${pgid}`),
    killExited: (pgid: number) => void records.push(`k${pgid}`),
    dispose: () => void records.push('eof'),
  }),
}));
vi.mock('../../logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logger')>()),
  log: vi.fn(),
}));

const realPlatform = process.platform;
// Above every platform's pid range, so a signal that slipped past the spy could never reach a real group.
const PID = 4_194_500;
const SELF = { pid: 1, pgid: 1, startedAt: 'self' };
const MEMBER = { pid: 601, pgid: PID, startedAt: 'a' };

let kill: MockInstance<typeof process.kill>;

beforeEach(() => {
  records.length = 0;
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  kill = vi.spyOn(process, 'kill').mockReturnValue(true);
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  vi.restoreAllMocks();
});

const groupSignals = (): unknown[][] => kill.mock.calls.filter(([pid]) => pid === -PID);
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A started process the test ends by emitting its events; it never runs. */
function fakeChild(): ChildProcess {
  return Object.assign(new EventEmitter(), { pid: PID, stdin: null, stdout: null, stderr: null, kill: vi.fn(() => true) }) as unknown as ChildProcess;
}

/** A host whose process-table reads answer `tables` in turn, the last one for every read after. */
function host(tables: Array<readonly ProcessEntry[] | Promise<readonly ProcessEntry[]>>): {
  handle: ReturnType<typeof createLauncherHost>;
  child: ChildProcess;
  events: LauncherEvent[];
  reads: Mock<ListProcesses>;
} {
  const child = fakeChild();
  const events: LauncherEvent[] = [];
  let read = 0;
  const reads = vi.fn<ListProcesses>(() => Promise.resolve(tables[Math.min(read++, tables.length - 1)]!));
  const handle = createLauncherHost({ post: (event) => void events.push(event), spawn: () => child, listProcesses: reads });
  return { handle, child, events, reads };
}

const detached = { file: 'server', args: [], detached: true } as const;

describe('a launcher worker signalling a detached POSIX group', () => {
  it('signals a live leader\'s group directly, without reading the process table', () => {
    const { handle, reads } = host([[SELF]]);
    handle({ type: 'spawn', id: 1, spec: detached });

    handle({ type: 'kill', id: 1, tree: true, signal: 'SIGTERM' });
    handle({ type: 'kill', id: 1, tree: true });

    expect(groupSignals()).toEqual([[-PID, 'SIGTERM'], [-PID, 'SIGKILL']]);
    expect(reads).not.toHaveBeenCalled();
  });

  it('posts the exit at once, then the members read at it, then the close', async () => {
    const { handle, child, events } = host([[SELF, MEMBER]]);
    handle({ type: 'spawn', id: 1, spec: detached });

    child.emit('exit', 0, null);
    expect(events.map((event) => event.type)).toEqual(['spawned', 'exit']);
    child.emit('close');
    await settle();

    expect(events.map((event) => event.type)).toEqual(['spawned', 'exit', 'anchors', 'close']);
    expect(events[2]).toEqual({ type: 'anchors', id: 1, anchors: [{ pid: 601, startedAt: 'a' }] });
  });

  it('after the exit, signals the group only while a member read at the exit is still in it', async () => {
    const held = host([[SELF, MEMBER], [SELF, MEMBER]]);
    held.handle({ type: 'spawn', id: 1, spec: detached });
    held.child.emit('exit', 0, null);
    held.handle({ type: 'kill', id: 1, tree: true });
    await settle();
    expect(groupSignals()).toEqual([[-PID, 'SIGKILL']]);

    kill.mockClear();
    const left = host([[SELF, MEMBER], [SELF, { ...MEMBER, pgid: 601 }, { pid: PID, pgid: PID, startedAt: 'stranger' }]]);
    left.handle({ type: 'spawn', id: 1, spec: detached });
    left.child.emit('exit', 0, null);
    left.handle({ type: 'kill', id: 1, tree: true });
    await settle();
    expect(groupSignals()).toEqual([]);
  });

  it('after the exit, signals nothing when the exit\'s read found no member, and reads nothing more', async () => {
    const { handle, child, reads } = host([[], [SELF, MEMBER]]);
    handle({ type: 'spawn', id: 1, spec: detached });
    child.emit('exit', 0, null);
    handle({ type: 'kill', id: 1, tree: true });
    await settle();

    expect(groupSignals()).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('signals nothing for a tree kill while the exit\'s read is pending, and decides once it arrives', async () => {
    let answer!: (table: readonly ProcessEntry[]) => void;
    const atExit = new Promise<readonly ProcessEntry[]>((resolve) => (answer = resolve));
    const { handle, child, events } = host([atExit, [SELF, MEMBER]]);
    handle({ type: 'spawn', id: 1, spec: detached });
    child.emit('exit', 0, null);

    handle({ type: 'kill', id: 1, tree: true });
    await settle();
    expect(groupSignals()).toEqual([]);
    expect(events.some((event) => event.type === 'anchors')).toBe(false);

    answer([SELF, MEMBER]);
    await vi.waitFor(() => expect(groupSignals()).toEqual([[-PID, 'SIGKILL']]));
  });

  it('hands a shell\'s group to its sentinel after the exit (the k record), and reads no process table', async () => {
    const { handle, child, reads, events } = host([[SELF, MEMBER]]);
    handle({ type: 'createSessionJob', job: 1 });
    handle({ type: 'spawn', id: 1, spec: detached, job: { id: 1 } });
    handle({ type: 'kill', id: 1, tree: true, signal: 'SIGTERM' });
    expect(groupSignals()).toEqual([[-PID, 'SIGTERM']]);

    child.emit('exit', null, 'SIGTERM');
    handle({ type: 'kill', id: 1, tree: true });
    child.emit('close');
    await settle();

    expect(records).toEqual([`r${PID}`, `x${PID}`, `k${PID}`]);
    expect(groupSignals()).toEqual([[-PID, 'SIGTERM']]);
    expect(reads).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['sessionJob', 'spawned', 'exit', 'close']);
  });

  it('reads no process table for a start naming a session job that already closed, and signals nothing after its exit', async () => {
    const { handle, child, reads, events } = host([[SELF, MEMBER]]);
    handle({ type: 'createSessionJob', job: 1 });
    handle({ type: 'closeSessionJob', job: 1 });
    handle({ type: 'spawn', id: 1, spec: detached, job: { id: 1 } });

    child.emit('exit', 0, null);
    handle({ type: 'kill', id: 1, tree: true });
    child.emit('close');
    await settle();

    expect(groupSignals()).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === 'anchors')).toBe(false);
  });
});

describe('a launcher worker reaping what a dead worker left', () => {
  const reap = async (targets: readonly ReapTarget[], table: readonly ProcessEntry[]): Promise<Mock<ListProcesses>> => {
    const { handle, events, reads } = host([table]);
    handle({ type: 'reap', targets });
    await vi.waitFor(() => expect(events).toEqual([{ type: 'reaped' }]));
    return reads;
  };

  it('kills a group whose leader never reported its exit without a read', async () => {
    const reads = await reap([{ pid: PID, group: true }], [SELF]);
    expect(groupSignals()).toEqual([[-PID, 'SIGKILL']]);
    expect(reads).not.toHaveBeenCalled();
  });

  it('kills an exited leader\'s group only while a member read at its exit is still in it', async () => {
    await reap([{ pid: PID, group: true, anchors: [{ pid: 601, startedAt: 'a' }] }], [SELF, MEMBER]);
    expect(groupSignals()).toEqual([[-PID, 'SIGKILL']]);

    kill.mockClear();
    await reap([{ pid: PID, group: true, anchors: [{ pid: 601, startedAt: 'a' }] }], [SELF, { ...MEMBER, startedAt: 'b' }]);
    expect(groupSignals()).toEqual([]);
  });
});
