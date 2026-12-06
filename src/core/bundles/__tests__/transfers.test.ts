import { afterEach, describe, expect, it, vi } from 'vitest';
import { englishText } from '../../../shared/localized-text';
import { BUNDLE_CHUNK_BYTES, BUNDLE_TRANSFER_IDLE_MS, MAX_BUNDLE_BYTES, MAX_HELD_EXPORTS, MAX_HELD_IMPORTS } from '../../../shared/types/bundles';
import { BundleTransfers } from '..';

const CHUNK = BUNDLE_CHUNK_BYTES;

afterEach(() => {
  vi.useRealTimers();
});

// byte for byte, without a deep compare of megabytes
const same = (a: Uint8Array | undefined, b: Uint8Array): boolean => a !== undefined && Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));

const importOf = (transfers: BundleTransfers<string>, size: number): string => {
  const started = transfers.startImport(size);
  if (!('importId' in started)) throw new Error('refused');
  return started.importId;
};

describe('an export held for chunks', () => {
  it('answers each chunk by index, any order and again, until it ends', () => {
    const transfers = new BundleTransfers<string>();
    const bytes = new Uint8Array(CHUNK * 2 + 5).fill(1, 0, CHUNK).fill(2, CHUNK, CHUNK * 2).fill(3, CHUNK * 2);
    const { transferId, size } = transfers.offer(bytes);
    expect(transferId).toMatch(/^[0-9a-f]{32}$/);
    expect(size).toBe(bytes.length);
    expect(same(transfers.chunk(transferId, 2), bytes.subarray(CHUNK * 2))).toBe(true);
    expect(same(transfers.chunk(transferId, 0), bytes.subarray(0, CHUNK))).toBe(true);
    expect(same(transfers.chunk(transferId, 1), bytes.subarray(CHUNK, CHUNK * 2))).toBe(true);
    expect(transfers.chunk(transferId, 3)).toBeUndefined();
    expect(transfers.chunk(transferId, -1)).toBeUndefined();
    transfers.end(transferId);
    transfers.end(transferId);
    expect(transfers.chunk(transferId, 0)).toBeUndefined();
    expect(transfers.chunk('0'.repeat(32), 0)).toBeUndefined();
  });

  it('drops the one touched longest ago past the held count, and any left idle', () => {
    vi.useFakeTimers();
    const transfers = new BundleTransfers<string>();
    const ids = Array.from({ length: MAX_HELD_EXPORTS }, () => transfers.offer(new Uint8Array([1])).transferId);
    transfers.chunk(ids[0]!, 0);
    const next = transfers.offer(new Uint8Array([2])).transferId;
    expect(transfers.chunk(ids[1]!, 0)).toBeUndefined();
    expect(transfers.chunk(ids[0]!, 0)).toEqual(new Uint8Array([1]));
    vi.advanceTimersByTime(BUNDLE_TRANSFER_IDLE_MS - 1);
    expect(transfers.chunk(next, 0)).toEqual(new Uint8Array([2]));
    vi.advanceTimersByTime(BUNDLE_TRANSFER_IDLE_MS);
    expect(transfers.chunk(next, 0)).toBeUndefined();
  });
});

describe('an import received in chunks', () => {
  it('refuses a size no bundle has', () => {
    const transfers = new BundleTransfers<string>();
    for (const size of [0, -1, 1.5, MAX_BUNDLE_BYTES + 1]) {
      const started = transfers.startImport(size);
      expect('refused' in started && englishText(started.refused), String(size)).toBeTruthy();
    }
    expect('importId' in transfers.startImport(MAX_BUNDLE_BYTES)).toBe(true);
  });

  it('takes chunks in order, full but the last, and gives the whole bytes once', () => {
    const transfers = new BundleTransfers<string>();
    const bytes = new Uint8Array(CHUNK + 3).fill(4, 0, CHUNK).fill(5, CHUNK);
    const importId = importOf(transfers, bytes.length);
    expect(transfers.takeReceived(importId)).toBeUndefined();
    expect(transfers.importChunk(importId, 0, bytes.subarray(0, CHUNK))).toBe(true);
    expect(transfers.importChunk(importId, 1, bytes.subarray(CHUNK))).toBe(true);
    expect(same(transfers.takeReceived(importId), bytes)).toBe(true);
    expect(transfers.takeReceived(importId)).toBeUndefined();
    expect(transfers.importChunk(importId, 2, new Uint8Array([1]))).toBe(false);
  });

  it('drops the import at a chunk out of order, short before the last, empty, or past the declared size', () => {
    const transfers = new BundleTransfers<string>();
    const cases: Array<[number, Array<[number, number]>]> = [
      [CHUNK + 1, [[1, CHUNK]]],
      [CHUNK + 1, [[0, CHUNK - 1]]],
      [10, [[0, 0]]],
      [10, [[0, 11]]],
      [10, [[0, 5], [1, 6]]],
    ];
    for (const [size, chunks] of cases) {
      const importId = importOf(transfers, size);
      const answers = chunks.map(([index, length]) => transfers.importChunk(importId, index, new Uint8Array(length)));
      expect(answers.at(-1), JSON.stringify([size, chunks])).toBe(false);
      expect(transfers.importChunk(importId, 0, new Uint8Array(1))).toBe(false);
    }
  });

  it('keeps what its summary read for one commit, and drops it at cancel, past the held count or idle', () => {
    vi.useFakeTimers();
    const transfers = new BundleTransfers<string>();
    const first = importOf(transfers, 1);
    transfers.importChunk(first, 0, new Uint8Array([7]));
    transfers.takeReceived(first);
    const any = (prepared: string): prepared is string => prepared.length > 0;
    expect(transfers.takePrepared(first, any)).toBeUndefined();
    transfers.prepared(first, 'read');
    // a commit naming another chat neither gets the import nor ends it
    expect(transfers.takePrepared(first, (prepared): prepared is string => prepared === 'other chat')).toBeUndefined();
    expect(transfers.takePrepared(first, any)).toBe('read');
    expect(transfers.takePrepared(first, any)).toBeUndefined();
    const cancelled = importOf(transfers, 1);
    transfers.cancel(cancelled);
    expect(transfers.importChunk(cancelled, 0, new Uint8Array([1]))).toBe(false);
    const held = Array.from({ length: MAX_HELD_IMPORTS + 1 }, () => importOf(transfers, 1));
    expect(transfers.importChunk(held[0]!, 0, new Uint8Array([1]))).toBe(false);
    expect(transfers.importChunk(held[1]!, 0, new Uint8Array([1]))).toBe(true);
    vi.advanceTimersByTime(BUNDLE_TRANSFER_IDLE_MS);
    expect(transfers.takeReceived(held[1]!)).toBeUndefined();
  });
});
