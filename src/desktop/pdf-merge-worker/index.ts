// The PDF merge worker: one per PDF export, started by main (main/design/pdf-merge.ts) and ended by it. Plain Node; it never
// imports electron.
import { parentPort } from 'node:worker_threads';
import { PdfMergeDocument } from './merge';
import { MERGE_CHUNK_BYTES, type MergeReply, type MergeRequest } from './protocol';

if (!parentPort) throw new Error('the PDF merge worker must run as a worker thread');
const port = parentPort;
const reply = (message: MergeReply, transfer: ArrayBuffer[] = []): void => port.postMessage(message, transfer);

let merge: Promise<PdfMergeDocument> | undefined;
let saved: Uint8Array | undefined;
let sent = 0;

async function answer(request: MergeRequest): Promise<void> {
  switch (request.t) {
    case 'open':
      merge = PdfMergeDocument.create(request.maxBytes);
      return;
    case 'page': {
      if (!merge) throw new Error('The merge is not open');
      reply({ t: await (await merge).add(request.pdf, request.bookmark, request.width, request.height) });
      return;
    }
    case 'save': {
      if (!merge) throw new Error('The merge is not open');
      const bytes = await (await merge).save(request);
      if (bytes === 'refused') return reply({ t: 'refused' });
      saved = bytes;
      reply({ t: 'saved', size: bytes.byteLength });
      return;
    }
    case 'chunk': {
      if (!saved) throw new Error('The merge is not saved');
      if (sent >= saved.byteLength) return reply({ t: 'end' });
      // a copy of its own, so it transfers without detaching the rest; the constructor copies where a Buffer's slice would not
      const bytes = new Uint8Array(saved.subarray(sent, sent + MERGE_CHUNK_BYTES));
      sent += bytes.byteLength;
      reply({ t: 'chunk', bytes }, [bytes.buffer]);
      return;
    }
  }
}

// one request at a time, in the order sent
let queue = Promise.resolve();
port.on('message', (request: MergeRequest) => {
  queue = queue.then(() => answer(request)).catch((err: unknown) => reply({ t: 'failed', message: err instanceof Error ? err.message : String(err) }));
});
