// Main's side of a PDF export's merge: one worker thread (dist/pdf-merge-worker.js) per export, since pdf-lib parses, copies
// and saves synchronously. Main transfers a copy of each printed page to it and pulls the saved PDF back a piece at a time.
import { MAX_MERGED_PDF_BYTES } from '../../../shared/types/bundles';
import { parseMergeReply, type MergeMeta, type MergeReply, type MergeRequest } from '../../pdf-merge-worker/protocol';
import type { PdfPageSize } from './design-renderer-protocol';

export type PdfMeta = MergeMeta;

/** What the merge needs of a worker thread; node:worker_threads' Worker is one. */
export interface MergeWorker {
  postMessage(message: MergeRequest, transfer?: readonly ArrayBuffer[]): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

/** A running merge; every call rejects once it ended, and its worker is terminated then. */
export interface PdfMerge {
  /**
   * Copies the first page of `pdf` with `bookmark` as its outline entry and its box `size` CSS px; a copy of `pdf` is transferred,
   * the caller's left as it was.
   */
  add(pdf: Uint8Array, bookmark: string, size: PdfPageSize): Promise<void>;
  /** The saved PDF with `meta`, a piece at a time; the merge ends after the last. */
  save(meta: PdfMeta): AsyncIterable<Uint8Array>;
  /** Ends the merge and its worker; a no-op once ended. */
  close(): void;
}

/** A merge whose pages or saved PDF passed MAX_MERGED_PDF_BYTES. */
export class PdfMergeLimit extends Error {
  constructor() {
    super(`The merged PDF is larger than ${MAX_MERGED_PDF_BYTES / 1024 / 1024} MiB`);
  }
}

// A page arrives as a view of the IPC channel's read pool, which a transfer would detach under Node, so a copy main owns goes
// instead. The constructor copies; Buffer's slice would not.
const transferable = (pdf: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(pdf);

/** Starts a merge on the worker `start` makes; an abort of `signal` terminates it. `maxBytes` is MAX_MERGED_PDF_BYTES unless set. */
export function startPdfMerge(start: () => MergeWorker, signal: AbortSignal, maxBytes: number = MAX_MERGED_PDF_BYTES): PdfMerge {
  signal.throwIfAborted();
  const worker = start();
  let ended: Error | undefined;
  let waiting: { readonly resolve: (reply: MergeReply) => void; readonly reject: (err: Error) => void } | undefined;
  const end = (err: Error): void => {
    if (ended) return;
    ended = err;
    signal.removeEventListener('abort', onAbort);
    void worker.terminate();
    waiting?.reject(err);
    waiting = undefined;
  };
  const onAbort = (): void => end(signal.reason instanceof Error ? signal.reason : new Error('The PDF merge was cancelled'));
  signal.addEventListener('abort', onAbort, { once: true });
  worker.on('message', (raw) => {
    const reply = parseMergeReply(raw);
    if (!reply || !waiting) return end(new Error('The PDF merge worker answered outside its contract'));
    if (reply.t === 'refused') return end(new PdfMergeLimit());
    if (reply.t === 'failed') return end(new Error(`The PDF merge failed: ${reply.message}`));
    const asked = waiting;
    waiting = undefined;
    asked.resolve(reply);
  });
  worker.on('error', (err) => end(err));
  worker.on('exit', (code) => end(new Error(`The PDF merge worker exited with code ${code}`)));
  const ask = (request: MergeRequest, transfer: ArrayBuffer[] = []): Promise<MergeReply> => new Promise((resolve, reject) => {
    if (ended) return reject(ended);
    if (waiting) return reject(new Error('The PDF merge already has a request in flight'));
    waiting = { resolve, reject };
    worker.postMessage(request, transfer);
  });
  const outOfContract = (): Error => {
    const err = new Error('The PDF merge worker answered outside its contract');
    end(err);
    return err;
  };
  const answered = <T extends MergeReply['t']>(reply: MergeReply, t: T): Extract<MergeReply, { t: T }> => {
    if (reply.t !== t) throw outOfContract();
    return reply as Extract<MergeReply, { t: T }>;
  };
  worker.postMessage({ t: 'open', maxBytes });
  const close = (): void => end(new Error('The PDF merge ended'));
  return {
    add: async (pdf, bookmark, size) => {
      const owned = transferable(pdf);
      answered(await ask({ t: 'page', pdf: owned, bookmark, width: size.width, height: size.height }, [owned.buffer]), 'added');
    },
    save: async function* (meta) {
      try {
        const { size } = answered(await ask({ t: 'save', title: meta.title, language: meta.language, date: meta.date }), 'saved');
        // the worker refuses a PDF past maxBytes itself, so a size past it is outside the contract
        if (size > maxBytes) throw outOfContract();
        let received = 0;
        for (;;) {
          const reply = await ask({ t: 'chunk' });
          if (reply.t === 'end') {
            if (received !== size) throw outOfContract();
            return;
          }
          const { bytes } = answered(reply, 'chunk');
          received += bytes.byteLength;
          if (received > size) throw outOfContract();
          yield bytes;
        }
      } finally {
        close();
      }
    },
    close,
  };
}
