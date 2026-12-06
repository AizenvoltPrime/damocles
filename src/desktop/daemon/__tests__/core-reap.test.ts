import { afterEach, describe, expect, it, vi } from 'vitest';
import { WALK_CLOSE_WAIT_MS } from '../../../core/search-walk/walk-host';
import { END_TIMEOUT_MS } from '../../../remote/stream-transport';
import type { CoreAttach } from '../control-messages';
import type { createDaemonState as CreateDaemonState } from '../daemon-state';
import { KILL_GRACE_MS, SHUTDOWN_MAX_MS } from '../lock-timing';
import type { ForkedChild } from '../process-starts';
import { CLOSE_TIMEOUT_MS } from '../remote-core-host';
import type { DaemonStarters } from '../serve';
import { HOST_SHUTDOWN_TIMEOUT_MS } from '../terminal-hosts';
import { startInProcessDaemon } from './in-process-daemon';
import { connectClient } from './test-client';

// each flush of the daemon's state, by the time it began
const flushes = vi.hoisted(() => [] as number[]);

vi.mock('../daemon-state', async (importOriginal) => {
  const actual = await importOriginal<{ createDaemonState: typeof CreateDaemonState }>();
  return {
    ...actual,
    createDaemonState: (...args: Parameters<typeof CreateDaemonState>) => {
      const state = actual.createDaemonState(...args);
      return { ...state, flush: () => {
        flushes.push(Date.now());
        return state.flush();
      } };
    },
  };
});

const NO_HOSTS: DaemonStarters = {
  startFormatterHost: () => { throw new Error('no formatter host in this test'); },
};

const CORE_ATTACH: CoreAttach = {
  attach: 1,
  hostId: 'client-host',
  appInfo: { version: '0.0.0-test', host: 'desktop' },
  secretsPersistent: true,
  chatBrowserPane: true,
  mirrors: { trust: { keys: [] }, folders: { folders: [] }, editor: {}, terminal: { shown: false, shortcut: '' }, language: { language: 'en' }, clientAuth: { providers: {} }, clientUser: { settings: {}, permissionRules: [] }, clientPolicy: { voice: false, allowBypass: false } },
};

// A Damocles Core that answers core.shutdown and does not end on its kill, as one whose SIGTERM listener never gets a free
// event loop; only the forced kill ends it.
function deafCore(): { fork: () => ForkedChild; signals: Array<{ signal: string; at: number }> } {
  const signals: Array<{ signal: string; at: number }> = [];
  return {
    signals,
    fork: () => {
      let receive: (message: unknown) => void = () => undefined;
      let exit: (end: { code: number; signal: string | null; error: string | null }) => void = () => undefined;
      return {
        pid: 4245,
        postMessage: (message) => {
          const envelope = message as { kind?: string; id?: number; method?: string };
          if (envelope.kind === 'request' && envelope.method === 'core.shutdown') receive({ kind: 'response', id: envelope.id, ok: true, result: undefined });
        },
        onMessage: (listener) => { receive = listener; },
        onExit: (listener) => { exit = listener; },
        kill: () => void signals.push({ signal: 'kill', at: Date.now() }),
        forceKill: () => {
          signals.push({ signal: 'forceKill', at: Date.now() });
          setImmediate(() => exit({ code: 1, signal: 'SIGKILL', error: null }));
        },
      };
    },
  };
}

// I/O and setImmediate stay real under the fake timers, so the shutdown's socket ends still happen
const until = async (done: () => boolean): Promise<void> => {
  const deadline = performance.now() + 5_000;
  while (!done() && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
  expect(done()).toBe(true);
};

afterEach(() => {
  vi.useRealTimers();
});

describe('a daemon shutdown with a core that does not end on its kill', () => {
  it('flushes core\'s state once core stopped, forces core only after KILL_GRACE_MS, and exits once core exited', async () => {
    flushes.splice(0);
    const core = deafCore();
    const daemon = await startInProcessDaemon({ starters: NO_HOSTS, forkCore: core.fork });
    const client = await connectClient(await daemon.connect());
    await client.control.request('attachCore', CORE_ATTACH);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let code: number | undefined;
    void daemon.exitCode.then((exit) => { code = exit; });
    void daemon.shutdown();
    // the flush follows the stop, and never waits for the exit
    await until(() => flushes.length === 1);
    expect(core.signals.map((sent) => sent.signal)).toEqual(['kill']);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 1);
    expect(core.signals.map((sent) => sent.signal)).toEqual(['kill']);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => code !== undefined);
    expect(code).toBe(0);
    expect(core.signals.map((sent) => sent.signal)).toEqual(['kill', 'forceKill']);
    expect(core.signals[1]!.at - core.signals[0]!.at).toBe(KILL_GRACE_MS);
    expect(flushes[0]!).toBeLessThan(core.signals[1]!.at);
  });

  it('bounds the shutdown by the sum of its steps with a limit', () => {
    expect(SHUTDOWN_MAX_MS).toBe(END_TIMEOUT_MS + CLOSE_TIMEOUT_MS + KILL_GRACE_MS + HOST_SHUTDOWN_TIMEOUT_MS + WALK_CLOSE_WAIT_MS);
  });
});
