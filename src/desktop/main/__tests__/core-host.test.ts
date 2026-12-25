import { describe, expect, it, vi } from 'vitest';
import { CoreHost } from '../core-host';

interface FakeCore {
  readonly id: number;
  readonly ready: Promise<void>;
  isReady(): boolean;
  hasEnded(): boolean;
  dispose(): Promise<void>;
  readonly reaped: Promise<void>;
  ended?: boolean;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

// The promise's outcome so far, read after every pending reaction has run.
async function outcome<T>(promise: Promise<T>): Promise<{ value: T } | { error: unknown } | 'pending'> {
  let settled: { value: T } | { error: unknown } | 'pending' = 'pending';
  promise.then((value) => (settled = { value }), (error: unknown) => (settled = { error }));
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
  return settled;
}

function host(opts: { dispose?: (core: FakeCore) => Promise<void>; reaped?: (id: number) => Promise<void>; start?: (id: number) => void; openTabs?: () => Promise<void>; retain?: (retain: boolean) => void; drainTimeoutMs?: number } = {}) {
  const started: FakeCore[] = [];
  const retained: boolean[] = [];
  const lines: string[] = [];
  const haltedChanges: boolean[] = [];
  const openTabs = vi.fn(opts.openTabs ?? (async () => undefined));
  const coreHost = new CoreHost<FakeCore>({
    start: () => {
      opts.start?.(started.length + 1);
      const core: FakeCore = {
        id: started.length + 1,
        ready: Promise.resolve(),
        isReady: () => !core.ended,
        hasEnded: () => core.ended === true,
        dispose: () => (opts.dispose ? opts.dispose(core) : Promise.resolve()),
        reaped: opts.reaped ? opts.reaped(started.length + 1) : Promise.resolve(),
      };
      started.push(core);
      return core;
    },
    openTabs,
    retainTabStates: (retain) => {
      retained.push(retain);
      opts.retain?.(retain);
    },
    log: (line) => lines.push(line),
    drainTimeoutMs: opts.drainTimeoutMs ?? 3_000,
    haltedChanged: () => haltedChanges.push(coreHost.halted()),
  });
  return { coreHost, started, retained, lines, openTabs, haltedChanges };
}

describe('CoreHost', () => {
  it('runs a read whose core ended under it once more on the core that replaces it', async () => {
    const { coreHost, started } = host();
    coreHost.start();
    const answered: number[] = [];
    let crash!: (err: Error) => void;

    const read = coreHost.read('List Chats', (core) => {
      answered.push(core.id);
      if (core.id === 1) return new Promise<number>((_resolve, reject) => (crash = reject));
      return core.id;
    });
    await outcome(read);
    // As bootstrap orders it: the core ends, its channel closes under the request, and main restarts it.
    started[0]!.ended = true;
    crash(new Error('Damocles Core stopped'));
    const restarted = coreHost.restart(started[0]!);
    await restarted;

    expect(await read).toBe(2);
    expect(answered).toEqual([1, 2]);
  });

  it('refuses a read whose core ended when no core replaces it, as after the fourth crash', async () => {
    const { coreHost, started } = host();
    coreHost.start();
    const read = coreHost.read('List Chats', (core) => (core.id === 1 ? Promise.reject(new Error('Damocles Core stopped')) : core.id));
    started[0]!.ended = true;
    const halted = coreHost.halt();

    await expect(read).rejects.toThrow('The Damocles engine is not running');
    await halted;
  });

  it('passes on the failure of a read whose core is still running', async () => {
    const { coreHost } = host();
    coreHost.start();
    await expect(coreHost.read('List Chats', () => Promise.reject(new Error('bad project')))).rejects.toThrow('bad project');
  });

  it('tells the reopen into a core a reload, restart or halt\'s restart started from a launch\'s or a reopened window\'s', async () => {
    const { coreHost, started, openTabs } = host();
    coreHost.start();
    await coreHost.openTabs();
    await coreHost.restart(started[0]!);
    await coreHost.halt();
    await coreHost.reload();
    expect(openTabs.mock.calls).toEqual([[false], [true], [true]]);
  });

  describe('running work while no core runs (Make private and start fresh)', () => {
    it('runs it once the old core\'s process exited, then starts the next core, whose requests waited', async () => {
      const exited = deferred();
      const order: string[] = [];
      const { coreHost, openTabs } = host({
        dispose: async (core) => void order.push(`dispose ${core.id}`),
        reaped: (id) => (id === 1 ? exited.promise.then(() => void order.push('exited 1')) : Promise.resolve()),
        start: (id) => order.push(`start ${id}`),
      });
      coreHost.start();
      const working = deferred();
      const reloaded = coreHost.reloadAround(async () => {
        order.push('work');
        expect(coreHost.current()).toBeUndefined();
        await working.promise;
        order.push('worked');
      });
      const request = coreHost.run('List Chats', (core) => core.id);
      // a Restart Engine meanwhile joins it, so no core starts beside the work
      const restarted = coreHost.reload();
      await outcome(reloaded);
      expect(order).toEqual(['start 1', 'dispose 1']);
      exited.resolve();
      await outcome(reloaded);
      expect(order).toEqual(['start 1', 'dispose 1', 'exited 1', 'work']);
      working.resolve();
      await expect(reloaded).resolves.toBe(true);
      await restarted;
      expect(order).toEqual(['start 1', 'dispose 1', 'exited 1', 'work', 'worked', 'start 2']);
      expect(await request).toBe(2);
      expect(openTabs).toHaveBeenCalledTimes(1);
    });

    it('starts the next core though the work failed, and a halted engine too', async () => {
      const { coreHost, started, lines } = host();
      coreHost.start();
      await expect(coreHost.reloadAround(() => Promise.reject(new Error('the stage did not start')))).resolves.toBe(true);
      expect(coreHost.current()?.id).toBe(2);
      expect(lines.join('\n')).toContain('the stage did not start');
      await coreHost.halt();
      await coreHost.reloadAround(async () => undefined);
      expect(coreHost.halted()).toBe(false);
      expect(started).toHaveLength(3);
    });

    it('fails with the reload that failed before the work ran, which no later reload then runs', async () => {
      let broken = true;
      const { coreHost, started } = host({ retain: () => {
        if (broken) throw new Error('the tab states could not be kept');
      } });
      coreHost.start();
      const work = vi.fn(async () => undefined);
      await expect(coreHost.reloadAround(work)).rejects.toThrow('the tab states could not be kept');
      broken = false;
      await coreHost.reload();
      expect(work).not.toHaveBeenCalled();
      expect(coreHost.current()?.id).toBe(2);
      expect(started).toHaveLength(2);
    });

    it('waits for a reload under way, whose core it then replaces', async () => {
      const reopening = deferred();
      let reopened = 0;
      const { coreHost, started } = host({ openTabs: () => (reopened++ === 0 ? reopening.promise : Promise.resolve()) });
      coreHost.start();
      void coreHost.reload();
      const seen: number[] = [];
      const around = coreHost.reloadAround(async () => void seen.push(started.length));
      await outcome(around);
      expect(seen).toEqual([]);
      reopening.resolve();
      await around;
      expect(seen).toEqual([2]);
      expect(coreHost.current()?.id).toBe(3);
    });

    it('starts no core once the quit stopped the host, which waits for no work, and runs none asked for after that', async () => {
      const working = deferred();
      const { coreHost, started, lines } = host();
      coreHost.start();
      const around = coreHost.reloadAround(async () => {
        await working.promise;
        throw new Error('the stage was cut off');
      });
      await outcome(around);
      // the stores flush only once the quit's dispose settled
      expect(await outcome(coreHost.dispose())).toEqual({ value: undefined });
      await expect(around).resolves.toBe(false);
      working.resolve();
      await vi.waitFor(() => expect(lines.join('\n')).toContain('the stage was cut off'));
      expect(started).toHaveLength(1);
      const work = vi.fn(async () => undefined);
      await expect(coreHost.reloadAround(work)).resolves.toBe(false);
      expect(work).not.toHaveBeenCalled();
    });
  });

  it('joins a reload requested while one runs, so only one new core starts', async () => {
    const teardown = deferred();
    const { coreHost, started } = host({ dispose: () => teardown.promise });
    coreHost.start();

    const first = coreHost.reload();
    const second = coreHost.reload();
    teardown.resolve();
    await Promise.all([first, second]);

    expect(started.map((core) => core.id)).toEqual([1, 2]);
    expect(coreHost.current()?.id).toBe(2);
  });

  it('runs one more reload after a running one that already started its core, which every later request joins', async () => {
    const reopening = deferred();
    const { coreHost, started, openTabs } = host({ openTabs: () => reopening.promise });
    coreHost.start();

    const first = coreHost.reload();
    await vi.waitFor(() => expect(openTabs).toHaveBeenCalledTimes(1));
    const later = [coreHost.reload(), coreHost.reload()];
    expect(started).toHaveLength(2);
    reopening.resolve();
    await Promise.all([first, ...later]);

    expect(started.map((core) => core.id)).toEqual([1, 2, 3]);
    expect(coreHost.current()?.id).toBe(3);
  });

  it('starts no core for a reload that the quit overtook, and disposes the one it left', async () => {
    const teardown = deferred();
    const disposed: number[] = [];
    const { coreHost, started, openTabs, retained } = host({
      dispose: async (core) => {
        if (core.id === 1) await teardown.promise;
        disposed.push(core.id);
      },
    });
    coreHost.start();

    const reload = coreHost.reload();
    const waiting = coreHost.ready();
    const quit = coreHost.dispose();
    // The request settles while the old core still disposes, so it cannot hold up the quit.
    expect(await outcome(waiting)).toEqual({ error: new Error('Core services are stopped for the quit') });
    teardown.resolve();
    await Promise.all([reload, quit]);

    expect(started).toHaveLength(1);
    expect(disposed).toEqual([1]);
    expect(openTabs).not.toHaveBeenCalled();
    expect(retained).toEqual([true]);
    expect(coreHost.current()).toBeUndefined();
    await coreHost.reload();
    expect(started).toHaveLength(1);
  });

  it('clears the retained tab states and still starts a core when the old one fails to dispose', async () => {
    const { coreHost, started, retained, lines, openTabs } = host({
      dispose: async (core) => {
        if (core.id === 1) throw new Error('lease release failed');
      },
    });
    coreHost.start();

    await coreHost.reload();

    expect(retained).toEqual([true, false]);
    expect(lines.some((line) => line.startsWith('[core] dispose failed') && line.includes('lease release failed'))).toBe(true);
    expect(started).toHaveLength(2);
    expect(openTabs).toHaveBeenCalledOnce();
  });

  it('answers a request made while a reload disposes the old core with the core the reload starts, before its chats reopen', async () => {
    const teardown = deferred();
    const reopened = deferred();
    const { coreHost } = host({ dispose: () => teardown.promise, openTabs: () => reopened.promise });
    coreHost.start();
    expect((await coreHost.ready()).id).toBe(1);

    const reload = coreHost.reload();
    const waiting = coreHost.ready();
    expect(await outcome(waiting)).toBe('pending');
    teardown.resolve();

    expect(await outcome(waiting)).toEqual({ value: expect.objectContaining({ id: 2 }) });
    expect(await outcome(reload)).toBe('pending');
    reopened.resolve();
    await reload;
    expect((await coreHost.ready()).id).toBe(2);
  });

  it('refuses a request waiting on a reload whose new core fails to start', async () => {
    const teardown = deferred();
    const { coreHost } = host({
      dispose: () => teardown.promise,
      start: (id) => {
        if (id === 2) throw new Error('settings unreadable');
      },
    });
    coreHost.start();

    const reload = coreHost.reload();
    const waiting = coreHost.ready();
    teardown.resolve();

    await expect(reload).rejects.toThrow('settings unreadable');
    expect(await outcome(waiting)).toEqual({ error: new Error('settings unreadable') });
    await expect(coreHost.ready()).rejects.toThrow('The Damocles engine is not running');
  });

  it('refuses a request waiting on a reload as soon as the quit stops the host, and starts no core for that reload', async () => {
    const teardown = deferred();
    const { coreHost, started, openTabs } = host({ dispose: () => teardown.promise });
    coreHost.start();

    const reload = coreHost.reload();
    const waiting = coreHost.ready();
    coreHost.stop();

    expect(await outcome(waiting)).toEqual({ error: new Error('Core services are stopped for the quit') });
    teardown.resolve();
    await reload;
    expect(started).toHaveLength(1);
    expect(openTabs).not.toHaveBeenCalled();
  });

  it('raises no unhandled rejection for a reload the quit stopped while nothing waited on it', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const teardown = deferred();
      const { coreHost } = host({ dispose: () => teardown.promise });
      coreHost.start();
      const reload = coreHost.reload();
      coreHost.stop();
      teardown.resolve();
      await reload;
      await outcome(Promise.resolve());
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('answers with the live core once the quit stopped the host, until the core disposes', async () => {
    const { coreHost } = host();
    coreHost.start();

    coreHost.stop();
    expect((await coreHost.ready()).id).toBe(1);
    await coreHost.dispose();

    await expect(coreHost.ready()).rejects.toThrow('Core services are stopped for the quit');
  });
});

describe('CoreHost and the exit of a core it stopped', () => {
  it('starts a reload\'s core only once the old core\'s process was reaped', async () => {
    const reap = deferred();
    const { coreHost, started } = host({ reaped: (id) => (id === 1 ? reap.promise : Promise.resolve()) });
    coreHost.start();

    const reload = coreHost.reload();
    expect(await outcome(reload)).toBe('pending');
    expect(started).toHaveLength(1);
    reap.resolve();
    await reload;
    expect(started).toHaveLength(2);
  });

  it('starts the core replacing a crashed one only once the crashed core was reaped', async () => {
    const reap = deferred();
    const { coreHost, started } = host({ reaped: (id) => (id === 1 ? reap.promise : Promise.resolve()) });
    coreHost.start();
    started[0]!.ended = true;

    const restart = coreHost.restart(started[0]!);
    expect(await outcome(restart)).toBe('pending');
    expect(started).toHaveLength(1);
    reap.resolve();
    await restart;
    expect(started).toHaveLength(2);
  });

  it('starts the core of a reload after a halt only once the halted core was reaped', async () => {
    const reap = deferred();
    const { coreHost, started } = host({ reaped: (id) => (id === 1 ? reap.promise : Promise.resolve()) });
    coreHost.start();
    await coreHost.halt();

    const reload = coreHost.reload();
    expect(await outcome(reload)).toBe('pending');
    expect(started).toHaveLength(1);
    reap.resolve();
    await reload;
    expect(started).toHaveLength(2);
  });

  it('settles the quit\'s dispose once the core stopped, and reaped() once its process exited', async () => {
    const reap = deferred();
    const { coreHost } = host({ reaped: () => reap.promise });
    coreHost.start();

    await coreHost.dispose();
    const reaped = coreHost.reaped();
    expect(await outcome(reaped)).toBe('pending');
    reap.resolve();
    await reaped;
  });

  it('settles the quit\'s dispose during a reload waiting on the old core\'s exit, which reaped() still covers', async () => {
    const reap = deferred();
    const { coreHost, started } = host({ reaped: (id) => (id === 1 ? reap.promise : Promise.resolve()) });
    coreHost.start();
    const reload = coreHost.reload();
    expect(await outcome(reload)).toBe('pending');

    await coreHost.dispose();
    await reload;
    expect(started).toHaveLength(1);
    const reaped = coreHost.reaped();
    expect(await outcome(reaped)).toBe('pending');
    reap.resolve();
    await reaped;
  });
});

describe('CoreHost requests during a reload', () => {
  it('lets a request running on the old core finish before the reload disposes that core, and gives a request made meanwhile the new one', async () => {
    const held = deferred();
    const disposed: number[] = [];
    const { coreHost } = host({ dispose: async (core) => void disposed.push(core.id) });
    coreHost.start();

    const running = coreHost.run('rename', async (core) => {
      await held.promise;
      return core.id;
    });
    const reload = coreHost.reload();
    const later = coreHost.run('list', async (core) => core.id);
    expect(await outcome(reload)).toBe('pending');
    expect(await outcome(later)).toBe('pending');
    expect(disposed).toEqual([]);

    held.resolve();
    expect(await outcome(running)).toEqual({ value: 1 });
    await reload;
    expect(disposed).toEqual([1]);
    expect(await later).toBe(2);
  });

  it('aborts a core\'s ending signal once a reload, halt or the quit begins to replace it, so a request that heeds it lets the reload go ahead', async () => {
    for (const end of ['reload', 'halt', 'dispose'] as const) {
      const disposed: number[] = [];
      const { coreHost, started } = host({ dispose: async (core) => void disposed.push(core.id) });
      coreHost.start();
      const ending = coreHost.ending(started[0]!);
      const running = coreHost.run('New Chat', (core) => new Promise<void>((resolve) => coreHost.ending(core).addEventListener('abort', () => resolve(), { once: true })));
      expect(ending.aborted).toBe(false);
      const ended = end === 'reload' ? coreHost.reload() : end === 'halt' ? coreHost.halt() : coreHost.dispose();
      await running;
      expect(ending.aborted, end).toBe(true);
      await ended;
      expect(disposed, end).toEqual([1]);
      expect(coreHost.ending(started[0]!).aborted, end).toBe(true);
      if (end === 'reload') expect(coreHost.ending(started[1]!).aborted).toBe(false);
    }
  });

  it('runs a request at once on the running core, and reports what it threw', async () => {
    const { coreHost } = host();
    coreHost.start();
    let ran = false;
    const request = coreHost.run('select', () => {
      ran = true;
      throw new Error('no such chat');
    });
    expect(ran).toBe(true);
    await expect(request).rejects.toThrow('no such chat');
  });

  it('disposes the old core once a request still running on it reaches the bound, and logs it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { coreHost, started, lines } = host({ drainTimeoutMs: 3_000 });
      coreHost.start();
      void coreHost.run('selectChat', () => new Promise<never>(() => undefined));
      void coreHost.run('listChats', async () => undefined);
      const reload = coreHost.reload();

      await vi.advanceTimersByTimeAsync(2_999);
      expect(started).toHaveLength(1);
      expect(lines).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await reload;
      expect(started).toHaveLength(2);
      expect(lines).toEqual(['[core] reloading with a request still running on the old core after 3000 ms: selectChat']);

      // The next reload waits only for requests on the core it disposes.
      await coreHost.reload();
      expect(started).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a request waiting on the reload as soon as the quit stops the host while the reload waits for a request', async () => {
    const held = deferred();
    const { coreHost, started } = host();
    coreHost.start();
    const running = coreHost.run('rename', () => held.promise);
    const reload = coreHost.reload();
    const later = coreHost.run('list', async (core) => core.id);

    const quit = coreHost.dispose();
    expect(await outcome(later)).toEqual({ error: new Error('Core services are stopped for the quit') });
    held.resolve();
    await Promise.all([running, reload, quit]);
    expect(started).toHaveLength(1);
    expect(coreHost.current()).toBeUndefined();
  });
});

describe('CoreHost reopening the tabs', () => {
  it('takes a reload asked for while the tabs reopen only once they are back, answering requests meanwhile with the running core', async () => {
    const reopened = deferred();
    const disposed: number[] = [];
    let calls = 0;
    const { coreHost, started, openTabs } = host({
      dispose: async (core) => void disposed.push(core.id),
      openTabs: () => (++calls === 1 ? reopened.promise : Promise.resolve()),
    });
    coreHost.start();
    const opening = coreHost.openTabs();

    const reload = coreHost.reload();
    expect(await outcome(reload)).toBe('pending');
    expect(await coreHost.run('list', async (core) => core.id)).toBe(1);
    expect(disposed).toEqual([]);

    reopened.resolve();
    await Promise.all([opening, reload]);
    expect(disposed).toEqual([1]);
    expect(started).toHaveLength(2);
    expect(openTabs).toHaveBeenCalledTimes(2);

    // Once the tabs are back, a reload takes over at once: a request made right after it waits for the core it starts.
    const again = coreHost.reload();
    expect((await coreHost.ready()).id).toBe(3);
    await again;
  });

  it("holds a chat request made during the launch until the launch's reopening made the tabs' views, and lets run and read through", async () => {
    const prepared = deferred();
    const order: string[] = [];
    const { coreHost } = host({ openTabs: async () => void order.push('views') });
    coreHost.start();
    const opening = coreHost.openTabsAtLaunch(async () => {
      await prepared.promise;
      return true;
    });
    const selected = coreHost.runRestored('Select Chat', () => void order.push('select'));
    expect(await coreHost.run('Credentials for a remote chat', (core) => core.id)).toBe(1);
    expect(await coreHost.read('Read Chat List', (core) => core.id)).toBe(1);
    expect(await outcome(selected)).toBe('pending');

    prepared.resolve();
    await Promise.all([opening, selected]);
    expect(order).toEqual(['views', 'select']);
  });

  // openTabs makes the views before it returns; a hold kept until its restores settle would wait on every chat's restore
  it('releases its hold once openTabs returned, before the restores it started settle', async () => {
    const restored = deferred();
    const { coreHost } = host({ openTabs: () => restored.promise });
    coreHost.start();
    const opening = coreHost.openTabsAtLaunch(async () => true);
    expect(await coreHost.runRestored('Select Chat', (core) => core.id)).toBe(1);
    expect(await outcome(opening)).toBe('pending');
    restored.resolve();
    await opening;
  });

  it('runs the requests a launch held once it reopens nothing, or its preparation failed or threw', async () => {
    const { coreHost, openTabs } = host();
    coreHost.start();
    const skipped = coreHost.openTabsAtLaunch(async () => false);
    expect(await coreHost.runRestored('Select Chat', (core) => core.id)).toBe(1);
    await skipped;

    const failed = coreHost.openTabsAtLaunch(() => Promise.reject(new Error('no presence')));
    expect(await coreHost.runRestored('Select Chat', (core) => core.id)).toBe(1);
    await expect(failed).rejects.toThrow('no presence');

    const threw = coreHost.openTabsAtLaunch(() => {
      throw new Error('prepare threw');
    });
    expect(await coreHost.runRestored('Select Chat', (core) => core.id)).toBe(1);
    await expect(threw).rejects.toThrow('prepare threw');
    expect(openTabs).not.toHaveBeenCalled();
  });

  it('runs the requests a launch held when its reopening fails, as a rejection or a throw', async () => {
    const rejected = host({ openTabs: () => Promise.reject(new Error('views closing')) });
    rejected.coreHost.start();
    const opening = rejected.coreHost.openTabsAtLaunch(async () => true);
    expect(await rejected.coreHost.runRestored('Select Chat', (core) => core.id)).toBe(1);
    await expect(opening).rejects.toThrow('views closing');

    const thrown = host({ openTabs: () => {
      throw new Error('no window');
    } });
    thrown.coreHost.start();
    const threw = thrown.coreHost.openTabsAtLaunch(async () => true);
    expect(await thrown.coreHost.runRestored('Select Chat', (core) => core.id)).toBe(1);
    await expect(threw).rejects.toThrow('no window');
    // a reopened window's openTabs() too settles a throw as its rejection
    await expect(thrown.coreHost.openTabs()).rejects.toThrow('no window');
  });

  it('runs a request the launch held on the core a crash started in place of the launched one', async () => {
    const prepared = deferred();
    const { coreHost, started, openTabs } = host();
    coreHost.start();
    // as the launch answers once its core ended before it was ready
    const opening = coreHost.openTabsAtLaunch(async () => {
      await prepared.promise;
      return false;
    });
    const selected = coreHost.runRestored('Select Chat', (core) => core.id);
    started[0]!.ended = true;
    const restarted = coreHost.restart(started[0]!);
    prepared.resolve();
    await Promise.all([opening, restarted]);
    expect(await selected).toBe(2);
    expect(openTabs.mock.calls).toEqual([[true]]);
  });

  it("runs a request the launch held on the core of a reload under way, after that reload's own reopening", async () => {
    const teardown = deferred();
    const { coreHost, openTabs } = host({ dispose: () => teardown.promise });
    coreHost.start();
    const reload = coreHost.reload();
    const opening = coreHost.openTabsAtLaunch(async () => true);
    const selected = coreHost.runRestored('Select Chat', (core) => core.id);
    expect(await outcome(selected)).toBe('pending');
    teardown.resolve();
    await Promise.all([reload, opening]);
    expect(await selected).toBe(2);
    expect(openTabs.mock.calls).toEqual([[true]]);
  });

  it('refuses a request the launch held once the quit stopped the host, or a halt ended the engine', async () => {
    const quitting = host();
    quitting.coreHost.start();
    const quitPrepared = deferred();
    const quitOpening = quitting.coreHost.openTabsAtLaunch(async () => {
      await quitPrepared.promise;
      return false;
    });
    const quitSelected = quitting.coreHost.runRestored('Select Chat', (core) => core.id);
    await quitting.coreHost.dispose();
    quitPrepared.resolve();
    await quitOpening;
    await expect(quitSelected).rejects.toThrow('Core services are stopped for the quit');

    const halting = host();
    halting.coreHost.start();
    const haltPrepared = deferred();
    const haltOpening = halting.coreHost.openTabsAtLaunch(async () => {
      await haltPrepared.promise;
      return false;
    });
    const haltSelected = halting.coreHost.runRestored('Select Chat', (core) => core.id);
    await halting.coreHost.halt();
    haltPrepared.resolve();
    await haltOpening;
    await expect(haltSelected).rejects.toThrow('The Damocles engine is not running');
  });

  it('leaves the reopening to a reload under way', async () => {
    const teardown = deferred();
    const { coreHost, openTabs } = host({ dispose: () => teardown.promise });
    coreHost.start();
    const reload = coreHost.reload();
    const opening = coreHost.openTabs();
    teardown.resolve();
    await Promise.all([reload, opening]);
    expect(openTabs).toHaveBeenCalledOnce();
  });

  it('starts no core for a reload asked for while the tabs reopen when the quit stops the host meanwhile', async () => {
    const reopened = deferred();
    const { coreHost, started, retained } = host({ openTabs: () => reopened.promise });
    coreHost.start();
    void coreHost.openTabs();
    const reload = coreHost.reload();
    const quit = coreHost.dispose();
    reopened.resolve();
    await Promise.all([reload, quit]);
    expect(started).toHaveLength(1);
    expect(retained).toEqual([]);
    expect(coreHost.current()).toBeUndefined();
  });
});

describe('CoreHost after a crash', () => {
  it('replaces the crashed core at once, so a request made meanwhile waits for the new one', async () => {
    const { coreHost, started, openTabs } = host();
    const crashed = coreHost.start();
    const restarted = coreHost.restart(crashed);
    const waiting = coreHost.run('after the crash', (core) => core.id);
    await restarted;
    expect(started.map((core) => core.id)).toEqual([1, 2]);
    expect(await waiting).toBe(2);
    expect(openTabs).toHaveBeenCalledTimes(1);
  });

  it('starts no second core when a reload under way already replaced the crashed one', async () => {
    const teardown = deferred();
    const { coreHost, started } = host({ dispose: (core) => (core.id === 1 ? teardown.promise : Promise.resolve()) });
    const crashed = coreHost.start();
    const reload = coreHost.reload();
    const restarted = coreHost.restart(crashed);
    teardown.resolve();
    await Promise.all([reload, restarted]);
    expect(started.map((core) => core.id)).toEqual([1, 2]);
  });

  it('halts: ends the core with the tabs\' states kept, refuses requests, and starts again only on a reload', async () => {
    const { coreHost, started, retained } = host();
    coreHost.start();
    await coreHost.halt();
    expect(coreHost.current()).toBeUndefined();
    expect(retained).toEqual([true, false]);
    await expect(coreHost.run('down', () => undefined)).rejects.toThrow('The Damocles engine is not running');
    await coreHost.reload();
    expect(started.map((core) => core.id)).toEqual([1, 2]);
    expect(coreHost.current()?.id).toBe(2);
  });

  it('reports halted from the end of a halt until a reload starts, and not while a restart or reload runs', async () => {
    const teardown = deferred();
    let held = false;
    const { coreHost, started, haltedChanges } = host({ dispose: () => (held ? teardown.promise : Promise.resolve()) });
    coreHost.start();
    expect(coreHost.halted()).toBe(false);
    await coreHost.halt();
    expect(coreHost.halted()).toBe(true);
    expect(haltedChanges).toEqual([true]);

    const reload = coreHost.reload();
    expect(coreHost.halted()).toBe(false);
    await reload;
    expect(haltedChanges).toEqual([true, false]);

    // A crash restart is under way, not a halt: halted stays false while the old core disposes.
    held = true;
    started[1]!.ended = true;
    const restarted = coreHost.restart(started[1]!);
    expect(coreHost.halted()).toBe(false);
    teardown.resolve();
    await restarted;
    expect(coreHost.halted()).toBe(false);
    expect(haltedChanges).toEqual([true, false]);
  });

  it('reports no halt once the quit stopped the host', async () => {
    const { coreHost } = host();
    coreHost.start();
    await coreHost.halt();
    coreHost.stop();
    expect(coreHost.halted()).toBe(false);
  });

  it('gives a request made while the tabs reopen into a core that crashed the core that replaces it', async () => {
    const reopened = deferred();
    let calls = 0;
    const { coreHost, started } = host({ openTabs: () => (++calls === 1 ? reopened.promise : Promise.resolve()) });
    const crashed = coreHost.start();
    void coreHost.openTabs();
    crashed.ended = true;
    const restarted = coreHost.restart(crashed);
    const waiting = coreHost.run('after the crash', (core) => core.id);
    const read = coreHost.read('List Chats', (core) => core.id);
    expect(await outcome(waiting)).toBe('pending');
    reopened.resolve();
    await restarted;
    expect(started.map((core) => core.id)).toEqual([1, 2]);
    expect(await waiting).toBe(2);
    expect(await read).toBe(2);
  });

  it('hands a core out only once it is ready', async () => {
    const ready = deferred();
    let isReady = false;
    const coreHost = new CoreHost<FakeCore>({
      start: () => ({ id: 1, ready: ready.promise.then(() => { isReady = true; }), isReady: () => isReady, hasEnded: () => false, dispose: () => Promise.resolve(), reaped: Promise.resolve() }),
      openTabs: async () => undefined,
      retainTabStates: () => undefined,
      log: () => undefined,
      drainTimeoutMs: 3_000,
      haltedChanged: () => undefined,
    });
    coreHost.start();
    expect(coreHost.current()).toBeUndefined();
    const waiting = coreHost.run('before ready', (core) => core.id);
    expect(await outcome(waiting)).toBe('pending');
    ready.resolve();
    expect(await waiting).toBe(1);
    expect(coreHost.current()?.id).toBe(1);
  });
});

interface StartingCore extends FakeCore {
  becomeReady(): void;
  // as bootstrap's exit handler orders it: the ready rejects, then main takes the crash path on the same turn
  endBeforeReady(crashPath: (core: FakeCore) => void): void;
}

// Cores whose ready the test settles.
function startingHost() {
  const started: StartingCore[] = [];
  const disposed: number[] = [];
  const coreHost = new CoreHost<FakeCore>({
    start: () => {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const ready = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      ready.catch(() => undefined);
      let isReady = false;
      const core: StartingCore = {
        id: started.length + 1,
        ready,
        isReady: () => isReady && core.ended !== true,
        hasEnded: () => core.ended === true,
        dispose: async () => void disposed.push(core.id),
        reaped: Promise.resolve(),
        becomeReady: () => {
          isReady = true;
          resolve();
        },
        endBeforeReady: (crashPath) => {
          core.ended = true;
          reject(new Error('Damocles Core stopped before it was ready'));
          crashPath(core);
        },
      };
      started.push(core);
      return core;
    },
    openTabs: async () => undefined,
    retainTabStates: () => undefined,
    log: () => undefined,
    drainTimeoutMs: 3_000,
    haltedChanged: () => undefined,
  });
  return { coreHost, started, disposed };
}

describe('CoreHost with a core that ends before it is ready', () => {
  it('gives a request waiting on it the core the crash path starts in its place', async () => {
    const { coreHost, started } = startingHost();
    coreHost.start();
    const read = coreHost.read('Read Chat List', (core) => core.id);
    const run = coreHost.run('Select Chat', (core) => core.id);
    started[0]!.endBeforeReady((core) => void coreHost.restart(core));
    await vi.waitFor(() => expect(started).toHaveLength(2));
    started[1]!.becomeReady();
    expect(await read).toBe(2);
    expect(await run).toBe(2);
  });

  it('gives a request made once its ready rejected, as main\'s first reads for remote hosts are, the core the crash path starts', async () => {
    const { coreHost, started } = startingHost();
    const first = coreHost.start();
    const read = first.ready.catch(() => undefined).then(() => coreHost.run('Reading the sign-ins for remote chats', (core) => core.id));
    started[0]!.endBeforeReady((core) => void coreHost.restart(core));
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(await outcome(read)).toBe('pending');
    started[1]!.becomeReady();
    expect(await read).toBe(2);
  });

  it('refuses a request waiting on it when no core replaces it', async () => {
    const { coreHost, started } = startingHost();
    coreHost.start();
    const run = coreHost.run('Select Chat', (core) => core.id);
    started[0]!.endBeforeReady(() => void coreHost.halt());
    await expect(run).rejects.toThrow('Damocles Core stopped before it was ready');
  });

  it('gives a request waiting on a reload whose new core ended first the core the restart starts', async () => {
    const { coreHost, started } = startingHost();
    coreHost.start();
    started[0]!.becomeReady();
    const reload = coreHost.reload();
    const waiting = coreHost.run('list', (core) => core.id);
    await vi.waitFor(() => expect(started).toHaveLength(2));
    started[1]!.endBeforeReady((core) => void coreHost.restart(core));
    await expect(reload).rejects.toThrow('Damocles Core stopped before it was ready');
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(await outcome(waiting)).toBe('pending');
    started[2]!.becomeReady();
    expect(await waiting).toBe(3);
    expect(coreHost.current()?.id).toBe(3);
  });

  it('refuses a request waiting on a reload whose new core ended first once the crash path halts', async () => {
    const { coreHost, started } = startingHost();
    coreHost.start();
    started[0]!.becomeReady();
    const reload = coreHost.reload();
    const waiting = coreHost.run('list', (core) => core.id);
    await vi.waitFor(() => expect(started).toHaveLength(2));
    started[1]!.endBeforeReady(() => void coreHost.halt());
    await expect(reload).rejects.toThrow('Damocles Core stopped before it was ready');
    await expect(waiting).rejects.toThrow('The Damocles engine is not running');
    expect(started).toHaveLength(2);
  });

  it('lets the quit interrupt a reload waiting for a core that never becomes ready, and disposes that core', async () => {
    const { coreHost, started, disposed } = startingHost();
    coreHost.start();
    started[0]!.becomeReady();
    const reload = coreHost.reload();
    const waiting = coreHost.ready();
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await coreHost.dispose();
    await reload;
    expect(disposed).toEqual([1, 2]);
    await expect(waiting).rejects.toThrow('Core services are stopped for the quit');
  });
});
