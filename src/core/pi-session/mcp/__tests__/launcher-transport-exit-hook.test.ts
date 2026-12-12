import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { LaunchedProcess, ProcessExit } from '../../../process-launcher';
import type { MemberAnchor, ProcessEntry } from '../../tools/process-table';

// The table the host's exit hook reads, answered per case.
vi.mock('../../tools/process-table', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tools/process-table')>()),
  listProcessesSync: vi.fn((): readonly ProcessEntry[] => []),
}));

const realPlatform = process.platform;
// Above every platform's pid range, so a hook that slipped past the spy could never signal a real group.
const BASE_PID = 4_194_400;

interface Server {
  readonly child: LaunchedProcess;
  exit(): void;
  anchored(anchors: readonly MemberAnchor[]): void;
}

function server(pid: number): Server {
  let exit!: (value: ProcessExit) => void;
  let anchored!: (anchors: readonly MemberAnchor[]) => void;
  const exited = new Promise<ProcessExit>((resolve) => (exit = resolve));
  const exitAnchors = new Promise<readonly MemberAnchor[]>((resolve) => (anchored = resolve));
  const closed = new Promise<void>(() => undefined);
  const child: LaunchedProcess = {
    pid: Promise.resolve(pid),
    exited,
    closed,
    leftRunning: closed.then(() => false),
    exitAnchors,
    pauseOutput: () => undefined,
    resumeOutput: () => undefined,
    onData: () => undefined,
    write: async () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };
  return { child, exit: () => exit({ code: 0, signal: null }), anchored };
}

let onExit: (() => void) | undefined;
let list: Mock<() => readonly ProcessEntry[]>;

/** Opens each server's pipe on POSIX and returns the host's exit hook, which the test runs instead of the host's exit. */
async function openAll(servers: readonly Server[]): Promise<() => void> {
  vi.resetModules();
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  vi.spyOn(process, 'once').mockImplementation(((event: string, listener: () => void) => {
    if (event === 'exit') onExit = listener;
    return process;
  }) as typeof process.once);
  const table = await import('../../tools/process-table');
  list = vi.mocked(table.listProcessesSync);
  list.mockClear();
  const { installProcessLauncher } = await import('../../../process-launcher');
  // loaded afresh, so it reads the faked platform and installs its hook again
  const { launcherPipe } = await import('../launcher-transport');
  const queue = [...servers];
  installProcessLauncher({
    launch: () => queue.shift()!.child,
    createSessionJob: () => ({ id: 1, dispose: () => undefined }),
    dispose: async () => undefined,
  });
  for (const _ of servers) await launcherPipe({ command: 'server', args: [], env: {}, stderr: 'pipe' })({ onStdout: () => undefined, onStderr: () => undefined });
  return () => onExit!();
}

beforeEach(() => {
  onExit = undefined;
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  vi.restoreAllMocks();
});

describe("the host's exit hook for stdio servers on POSIX", () => {
  it('signals the group of a server that has not exited without reading the process table', async () => {
    const live = server(BASE_PID);
    const hook = await openAll([live]);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);

    hook();

    expect(kill).toHaveBeenCalledWith(-BASE_PID, 'SIGTERM');
    expect(list).not.toHaveBeenCalled();
  });

  it('signals an exited server\'s group only while a member read at its exit is alive in it, reading the table once', async () => {
    const [live, held, left, empty, pending] = [0, 1, 2, 3, 4].map((offset) => server(BASE_PID + offset));
    const hook = await openAll([live!, held!, left!, empty!, pending!]);
    for (const exited of [held!, left!, empty!, pending!]) exited.exit();
    held!.anchored([{ pid: 601, startedAt: 'a' }]);
    left!.anchored([{ pid: 602, startedAt: 'b' }]);
    empty!.anchored([]);
    await new Promise((resolve) => setImmediate(resolve));
    list.mockReturnValue([
      { pid: 601, pgid: BASE_PID + 1, startedAt: 'a' },
      // left the group (setsid), so it proves nothing about the number
      { pid: 602, pgid: 602, startedAt: 'b' },
    ]);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);

    hook();

    expect(kill.mock.calls).toEqual([
      [-BASE_PID, 'SIGTERM'],
      [-(BASE_PID + 1), 'SIGTERM'],
    ]);
    expect(list).toHaveBeenCalledTimes(1);
  });
});
