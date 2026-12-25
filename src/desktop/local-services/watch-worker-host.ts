import { presentBelow, trackIn, type FsWatchTreeHost, type Log, type RawListener } from '../watch-worker/fs-watch-tree';
import { parseWatchReply, type WatchRequest } from '../watch-worker/protocol';
import { settlePending } from '../../shared/settle-pending';

/** What the host needs of a worker thread; node:worker_threads' Worker is one. */
export interface WatchWorker {
  postMessage(request: WatchRequest): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'messageerror' | 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

// A worker that has failed this many times is restarted no more, as VS Code's watcher gives up after 5 restarts.
export const MAX_WORKER_RESTARTS = 5;

interface Watch {
  readonly dir: string;
  readonly base: string;
  readonly emit: RawListener;
  readonly lost: () => void;
  // settles the watch's ready; a restarted worker's ready reply settles one still pending
  readonly ready: () => void;
}

interface Running {
  readonly worker: WatchWorker;
  // the disposed watches the worker has not answered unwatched for yet; its exit releases them all
  readonly releasing: Map<number, () => void>;
}

/**
 * Runs the Windows recursive watches on dist/watch-worker.js, started by the first watch; docs/invariants.md "Windows watches
 * recursively". A worker that fails is replaced at once by a fresh one that watches every live root again without reporting
 * what it holds, up to MAX_WORKER_RESTARTS times; after that every watch fires nothing.
 */
export function createWorkerTreeHost(startWorker: () => WatchWorker, log: Log): FsWatchTreeHost {
  let running: Running | undefined;
  let closed = false;
  let nextId = 0;
  let failures = 0;
  // Every live watch, by id; ids are never reused, so a restarted worker keeps each watch's id.
  const watches = new Map<number, Watch>();
  const exits = new Set<Promise<void>>();
  const releases = new Set<Promise<unknown>>();

  const stopWorker = (run: Running): void => {
    run.worker.terminate().catch((err: unknown) => log(`[watcher] stopping the watch worker failed: ${err instanceof Error ? err.message : String(err)}`));
  };

  // The snapshot each watch diffed against died with the worker, so the fresh one only records what it finds (report: false).
  const fail = (run: Running, reason: string): void => {
    if (running !== run) return;
    running = undefined;
    failures++;
    log(`[watcher] the watch worker ${reason}`);
    stopWorker(run);
    if (failures > MAX_WORKER_RESTARTS) {
      log(`[watcher] the watch worker failed ${failures} times; Windows folders are not watched until Damocles restarts`);
      for (const watch of watches.values()) watch.ready();
      watches.clear();
      return;
    }
    if (closed || watches.size === 0) return;
    const restarted = (running = spawn());
    for (const [id, watch] of watches) restarted.worker.postMessage({ kind: 'watch', id, dir: watch.dir, base: watch.base, report: false });
    log(`[watcher] the watch worker restarted; ${watches.size} watches re-established`);
  };

  const receive = (run: Running, message: unknown): void => {
    if (running !== run) return;
    const reply = parseWatchReply(message);
    if (!reply) {
      fail(run, 'sent a malformed reply');
      return;
    }
    if (reply.kind === 'log') {
      log(reply.line);
      return;
    }
    if (reply.kind === 'closed') {
      if (!closed) {
        fail(run, 'closed unasked');
        return;
      }
      running = undefined;
      stopWorker(run);
      return;
    }
    if (reply.kind === 'unwatched') {
      run.releasing.get(reply.id)?.();
      run.releasing.delete(reply.id);
      return;
    }
    // A watch main disposed has no entry, so whatever the worker sent before the unwatch reached it is dropped.
    const watch = watches.get(reply.id);
    if (!watch) return;
    if (reply.kind === 'events') {
      for (const [type, fsPath] of reply.events) {
        if (watches.get(reply.id) !== watch) return;
        watch.emit(type, fsPath);
      }
      return;
    }
    watch.ready();
    if (reply.kind === 'ready') return;
    watches.delete(reply.id);
    if (reply.kind === 'failed') {
      log(`[watcher] could not watch ${watch.dir}: ${reply.message}`);
      // As when the watch fails on main: only a directory that vanished, or came to lie past a link off base's share, meanwhile
      // is waited for again.
      if (presentBelow(watch.base, watch.dir)) return;
    }
    watch.lost();
  };

  const spawn = (): Running => {
    const worker = startWorker();
    const run: Running = { worker, releasing: new Map() };
    const exited = new Promise<void>((resolve) => {
      worker.on('exit', (code) => {
        exits.delete(exited);
        resolve();
        for (const released of run.releasing.values()) released();
        fail(run, `exited with ${code}`);
      });
    });
    exits.add(exited);
    worker.on('message', (message) => receive(run, message));
    worker.on('error', (err) => fail(run, `failed: ${err.message}`));
    worker.on('messageerror', (err) => fail(run, `sent a message that could not be read: ${err.message}`));
    return run;
  };

  return {
    start: (dir, report, emit, lost, base) => {
      if (closed || failures > MAX_WORKER_RESTARTS) return { dispose: () => undefined, ready: Promise.resolve() };
      const run = (running ??= spawn());
      const id = nextId++;
      let markReady = (): void => undefined;
      const ready = new Promise<void>((resolve) => {
        markReady = resolve;
      });
      watches.set(id, { dir, base, emit, lost, ready: markReady });
      run.worker.postMessage({ kind: 'watch', id, dir, base, report });
      return {
        ready,
        dispose: () => {
          markReady();
          if (!watches.delete(id) || !running) return;
          const { releasing, worker } = running;
          void trackIn(releases)(new Promise<void>((resolve) => releasing.set(id, resolve)));
          worker.postMessage({ kind: 'unwatch', id });
        },
      };
    },
    released: () => settlePending(() => releases),
    // The worker stops its watches and answers once its scans settle; only then is it terminated, and this settles on its exit.
    close: async () => {
      closed = true;
      for (const watch of watches.values()) watch.ready();
      watches.clear();
      running?.worker.postMessage({ kind: 'close' });
      await settlePending(() => exits);
    },
  };
}
