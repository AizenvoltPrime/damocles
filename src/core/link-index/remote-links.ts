// The names a placement meets on another computer's mount, each read with readlink alone on a worker thread of their own, so a mount
// that stops answering holds that one thread, never libuv's pool (docs/link-index.md "Credential folders").
import { Worker } from 'node:worker_threads';

/** A name on another computer's mount: a link with its text, no link, or missing, with all below it. */
export type RemoteName = { readonly link: string } | { readonly plain: true } | { readonly missing: true };

/** Reads what one name on another computer's mount is; rejects where it fails or does not answer by the deadline. */
export type ReadRemoteName = (p: string) => Promise<RemoteName>;

// A read on another computer's mount that takes longer leaves the placement unknown.
export const REMOTE_NAME_DEADLINE_MS = 2000;

// readlinkSync on the worker's own thread: an async read there would still take a slot of the process-wide libuv pool
const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const { readlinkSync } = require('node:fs');
parentPort.on('message', ({ id, path }) => {
  try {
    parentPort.postMessage({ id, text: readlinkSync(path) });
  } catch (err) {
    parentPort.postMessage({ id, code: String(err && err.code) });
  }
});
`;

const startWorker = (): Worker => new Worker(WORKER_SOURCE, { eval: true });

interface Asked {
  readonly path: string;
  readonly resolve: (name: RemoteName) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * A reader of names on another computer's mount through one worker, started on first use. A read past `deadlineMs` rejects with
 * every read queued behind it, and every later read rejects at once until the worker answers again, so a mount that hangs holds
 * one thread and no read waits on it.
 */
export function remoteNameReader(deadlineMs: number = REMOTE_NAME_DEADLINE_MS, start: () => Worker = startWorker): ReadRemoteName {
  let worker: Worker | undefined;
  let hung = false;
  let next = 0;
  const asked = new Map<number, Asked>();
  const rejectAll = (err: Error): void => {
    for (const read of asked.values()) {
      clearTimeout(read.timer);
      read.reject(err);
    }
    asked.clear();
  };
  const started = (): Worker => {
    if (worker !== undefined) return worker;
    const opened = start();
    opened.unref();
    opened.on('message', ({ id, text, code }: { id: number; text?: string; code?: string }) => {
      hung = false;
      const read = asked.get(id);
      if (read === undefined) return;
      asked.delete(id);
      clearTimeout(read.timer);
      if (text !== undefined) read.resolve({ link: text });
      else if (code === 'EINVAL') read.resolve({ plain: true });
      else if (code === 'ENOENT' || code === 'ENOTDIR') read.resolve({ missing: true });
      else read.reject(new Error(`readlink(${read.path}) failed: ${code}`));
    });
    const ended = (err: Error): void => {
      if (worker !== opened) return;
      worker = undefined;
      hung = false;
      rejectAll(err);
    };
    opened.on('error', ended);
    opened.on('exit', (exitCode) => ended(new Error(`the reader of names on another computer's mount exited with ${exitCode}`)));
    worker = opened;
    return opened;
  };
  return (p) => {
    if (hung) return Promise.reject(new Error(`a read on another computer's mount has not answered within ${deadlineMs} ms`));
    return new Promise<RemoteName>((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => {
        hung = true;
        rejectAll(new Error(`readlink(${p}) did not answer within ${deadlineMs} ms`));
      }, deadlineMs);
      timer.unref();
      asked.set(id, { path: p, resolve, reject, timer });
      started().postMessage({ id, path: p });
    });
  };
}
