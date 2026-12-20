import { describe, expect, it } from 'vitest';
import { MAX_MERGE_MESSAGE_CHARS, MERGE_CHUNK_BYTES, parseMergeReply, type MergeRequest } from '../../pdf-merge-worker/protocol';
import { PdfMergeLimit, startPdfMerge, type MergeWorker, type PdfMerge } from '../design/pdf-merge';

const CONTRACT = 'The PDF merge worker answered outside its contract';
const PAGE = { width: 390, height: 800 };
const META = { title: 'Shop v3', language: 'en', date: 0 };

/** A worker main drives by messages; `answer` replies to each request, and `emit` sends a reply nothing asked for. */
function fakeWorker(answer: (request: MergeRequest) => unknown[]) {
  const listeners: { message: ((raw: unknown) => void)[]; error: ((err: Error) => void)[]; exit: ((code: number) => void)[] } = { message: [], error: [], exit: [] };
  const requests: MergeRequest[] = [];
  let terminated = 0;
  const emit = (raw: unknown): void => {
    for (const listener of [...listeners.message]) listener(raw);
  };
  const worker: MergeWorker = {
    postMessage: (request) => {
      requests.push(request);
      queueMicrotask(() => {
        for (const reply of answer(request)) emit(reply);
      });
    },
    on: ((event: 'message' | 'error' | 'exit', listener: never) => {
      listeners[event].push(listener);
    }) as MergeWorker['on'],
    terminate: async () => {
      terminated++;
      return 1;
    },
  };
  return { worker, requests, emit, terminated: () => terminated };
}

async function drain(merge: PdfMerge): Promise<number> {
  let bytes = 0;
  for await (const chunk of merge.save(META)) bytes += chunk.byteLength;
  return bytes;
}

/** A merge whose worker answers each page `added` and saves `size` bytes sent as `pieces`. */
function savingWorker(size: number, pieces: readonly unknown[]) {
  let sent = 0;
  return fakeWorker((request) => {
    if (request.t === 'page') return [{ t: 'added' }];
    if (request.t === 'save') return [{ t: 'saved', size }];
    if (request.t === 'chunk') return [sent < pieces.length ? { t: 'chunk', bytes: pieces[sent++] } : { t: 'end' }];
    return [];
  });
}

describe("the PDF merge worker's replies", () => {
  it('parses only the contract\'s replies, a chunk of 1 byte to MERGE_CHUNK_BYTES, and cuts a failure\'s message', () => {
    expect(parseMergeReply({ t: 'added' })).toEqual({ t: 'added' });
    expect(parseMergeReply({ t: 'saved', size: 12 })).toEqual({ t: 'saved', size: 12 });
    expect(parseMergeReply({ t: 'chunk', bytes: new Uint8Array(MERGE_CHUNK_BYTES) })).toMatchObject({ t: 'chunk' });
    expect(parseMergeReply({ t: 'failed', message: 'x'.repeat(MAX_MERGE_MESSAGE_CHARS + 50) })).toEqual({ t: 'failed', message: 'x'.repeat(MAX_MERGE_MESSAGE_CHARS) });
    for (const bad of [
      null, 'added', { t: 'shell' }, { t: 'saved', size: -1 }, { t: 'saved', size: 0 }, { t: 'saved', size: 1.5 }, { t: 'saved', size: '12' },
      { t: 'chunk', bytes: new Uint8Array(0) }, { t: 'chunk', bytes: new Uint8Array(MERGE_CHUNK_BYTES + 1) }, { t: 'chunk', bytes: [1, 2] },
      { t: 'chunk', bytes: new ArrayBuffer(4) }, { t: 'failed', message: 3 },
    ]) expect(parseMergeReply(bad), JSON.stringify(bad)).toBeUndefined();
  });
});

describe('a merge whose worker breaks the contract', () => {
  it('ends on a reply with no request in flight, rejecting the next request with the contract error, and terminates the worker once', async () => {
    const fake = fakeWorker((request) => (request.t === 'page' ? [{ t: 'added' }] : []));
    const merge = startPdfMerge(() => fake.worker, new AbortController().signal);
    fake.emit({ t: 'added' });
    fake.emit({ t: 'added' });
    await expect(merge.add(new Uint8Array(4), 'Home', PAGE)).rejects.toThrow(CONTRACT);
    expect(fake.terminated()).toBe(1);
  });

  it.each([
    ['a reply of the wrong type', { t: 'saved', size: 4 }],
    ['a reply outside the contract', { t: 'shell' }],
  ])('rejects the request in flight once on %s and terminates the worker', async (_name, reply) => {
    const fake = fakeWorker((request) => (request.t === 'page' ? [reply, reply] : []));
    const merge = startPdfMerge(() => fake.worker, new AbortController().signal);
    await expect(merge.add(new Uint8Array(4), 'Home', PAGE)).rejects.toThrow(CONTRACT);
    await expect(merge.add(new Uint8Array(4), 'Cart', PAGE)).rejects.toThrow(CONTRACT);
    expect(fake.requests.filter((request) => request.t === 'page')).toHaveLength(1);
    expect(fake.terminated()).toBe(1);
  });

  it.each([
    ['of 0 bytes', new Uint8Array(0)],
    ['past MERGE_CHUNK_BYTES', new Uint8Array(MERGE_CHUNK_BYTES + 1)],
    ['that is no Uint8Array', [37, 80, 68, 70]],
  ])('ends the save on a piece %s with the contract error', async (_name, piece) => {
    const fake = savingWorker(8, [piece]);
    const merge = startPdfMerge(() => fake.worker, new AbortController().signal);
    await expect(drain(merge)).rejects.toThrow(CONTRACT);
    expect(fake.terminated()).toBe(1);
  });

  it('ends with the worker\'s failure, its message cut to MAX_MERGE_MESSAGE_CHARS', async () => {
    const fake = fakeWorker((request) => (request.t === 'page' ? [{ t: 'failed', message: 'x'.repeat(5000) }] : []));
    const merge = startPdfMerge(() => fake.worker, new AbortController().signal);
    await expect(merge.add(new Uint8Array(4), 'Home', PAGE)).rejects.toThrow(`The PDF merge failed: ${'x'.repeat(MAX_MERGE_MESSAGE_CHARS)}`);
    await expect(merge.add(new Uint8Array(4), 'Home', PAGE)).rejects.toThrow(/^The PDF merge failed: x+$/);
    expect(fake.terminated()).toBe(1);
  });

  it('takes the saved PDF only as exactly the size the worker saved', async () => {
    const whole = savingWorker(8, [new Uint8Array(4), new Uint8Array(4)]);
    expect(await drain(startPdfMerge(() => whole.worker, new AbortController().signal))).toBe(8);
    const longer = savingWorker(8, [new Uint8Array(4), new Uint8Array(5)]);
    await expect(drain(startPdfMerge(() => longer.worker, new AbortController().signal))).rejects.toThrow(CONTRACT);
    expect(longer.terminated()).toBe(1);
    const shorter = savingWorker(8, [new Uint8Array(4)]);
    await expect(drain(startPdfMerge(() => shorter.worker, new AbortController().signal))).rejects.toThrow(CONTRACT);
    expect(shorter.terminated()).toBe(1);
  });

  it('refuses a saved size past the merged bound before asking for a piece', async () => {
    const fake = savingWorker(1025, [new Uint8Array(4)]);
    await expect(drain(startPdfMerge(() => fake.worker, new AbortController().signal, 1024))).rejects.toThrow(CONTRACT);
    expect(fake.requests.some((request) => request.t === 'chunk')).toBe(false);
    expect(fake.terminated()).toBe(1);
  });

  it('still names the merged bound when the worker refuses', async () => {
    const fake = fakeWorker((request) => (request.t === 'page' ? [{ t: 'refused' }] : []));
    await expect(startPdfMerge(() => fake.worker, new AbortController().signal).add(new Uint8Array(4), 'Home', PAGE)).rejects.toEqual(new PdfMergeLimit());
  });
});
