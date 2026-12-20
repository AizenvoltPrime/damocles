import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import type { ViewerRangeRead } from '../../documents/document-service';
import { PdfSnapshots } from '../pdf-snapshots';
import { FILE_CHUNK_BYTES } from '../viewer-page';

const TAB = 'tab-1';

describe('PdfSnapshots', () => {
  let root: string;
  let dir: string;
  let bytes: Uint8Array;
  // what a read at an offset answers once instead of the file's bytes, and what else it does then
  let refuseAt: Map<number, { readonly reason: Exclude<ViewerRangeRead, { ok: true }>['reason']; readonly then?: () => void }>;
  let connected: boolean;
  let reads: number[];
  let maxRead: number;
  let failures: string[];
  let logs: string[];
  // a read at an offset that never answers, or whose chunks never come, as one on a lost host; reached says it got there
  let hangAt: { readonly offset: number; readonly where: 'read' | 'chunks'; readonly reached: () => void } | undefined;
  let snapshots: PdfSnapshots;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-originals-'));
    dir = path.join(root, 'originals');
    bytes = new Uint8Array(FILE_CHUNK_BYTES * 2 + 77);
    for (let at = 0; at < bytes.byteLength; at++) bytes[at] = (at * 7) % 256;
    refuseAt = new Map();
    connected = true;
    reads = [];
    maxRead = 0;
    failures = [];
    logs = [];
    hangAt = undefined;
    snapshots = new PdfSnapshots({
      dir,
      readRange: async (_id, offset, length) => {
        reads.push(offset);
        maxRead = Math.max(maxRead, length);
        const hang = hangAt?.offset === offset ? hangAt : undefined;
        if (hang?.where === 'read') {
          hang.reached();
          return new Promise<never>(() => undefined);
        }
        if (hang?.where === 'chunks') {
          return { ok: true, size: bytes.byteLength, offset, length, chunks: (async function* () {
            hang.reached();
            yield* [];
            await new Promise<never>(() => undefined);
          })() };
        }
        const refusal = refuseAt.get(offset);
        if (refusal) {
          refuseAt.delete(offset);
          refusal.then?.();
          return { ok: false, reason: refusal.reason };
        }
        const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + length));
        return { ok: true, size: bytes.byteLength, offset, length: slice.byteLength, chunks: (async function* () { yield slice; })() };
      },
      connected: () => connected,
      changed: () => undefined,
      failed: (_tabId, message) => failures.push(message),
      log: (line) => logs.push(line),
    });
  });

  afterEach(async () => {
    await snapshots.dropAll();
    await fs.rm(root, { recursive: true, force: true });
  });

  const files = async (): Promise<string[]> => fs.readdir(dir);
  const text = async (read: ViewerRangeRead | undefined): Promise<number[]> => {
    if (!read?.ok) throw new Error('no read');
    const got: number[] = [];
    for await (const chunk of read.chunks) for (const byte of chunk) got.push(byte);
    return got;
  };

  it('sweeps an earlier run\'s leftovers at start', async () => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'left-over.pdf'), 'x');
    await snapshots.sweep();
    expect(await files()).toEqual([]);
  });

  it('keeps the original in bounded reads, then serves the view from it alone, whatever the file does after', async () => {
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    expect(snapshots.state(TAB)).toBe('keeping');
    expect(await snapshots.read(TAB, 0, 16)).toBeUndefined();
    await snapshots.idle(TAB);
    expect(snapshots.state(TAB)).toBe('kept');
    expect(maxRead).toBeLessThanOrEqual(FILE_CHUNK_BYTES);
    expect(reads).toEqual([0, FILE_CHUNK_BYTES, FILE_CHUNK_BYTES * 2]);
    expect(await files()).toHaveLength(1);
    connected = false;
    const read = await snapshots.read(TAB, FILE_CHUNK_BYTES - 3, 10);
    expect(read).toMatchObject({ ok: true, size: bytes.byteLength, offset: FILE_CHUNK_BYTES - 3, length: 10 });
    expect(await text(read)).toEqual([...bytes.subarray(FILE_CHUNK_BYTES - 3, FILE_CHUNK_BYTES + 7)]);
    expect(reads).toHaveLength(3);
  });

  it('serves at most one chunk per read, and nothing past the end', async () => {
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await snapshots.idle(TAB);
    expect(await snapshots.read(TAB, 0, FILE_CHUNK_BYTES * 3)).toMatchObject({ length: FILE_CHUNK_BYTES });
    expect(await snapshots.read(TAB, bytes.byteLength - 5, 100)).toMatchObject({ offset: bytes.byteLength - 5, length: 5 });
  });

  it('loses the snapshot and removes its file when the original changes or goes before it is whole', async () => {
    refuseAt.set(FILE_CHUNK_BYTES, { reason: 'changed' });
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await snapshots.idle(TAB);
    expect(snapshots.state(TAB)).toBe('lost');
    expect(await snapshots.read(TAB, 0, 1)).toBeUndefined();
    expect(await files()).toEqual([]);
    refuseAt.set(0, { reason: 'deleted' });
    snapshots.keep('tab-2', 'doc', bytes.byteLength);
    await snapshots.idle('tab-2');
    expect(snapshots.state('tab-2')).toBe('lost');
  });

  it('loses the snapshot when a read answers a size other than the pinned one', async () => {
    snapshots.keep(TAB, 'doc', bytes.byteLength + 1);
    await snapshots.idle(TAB);
    expect(snapshots.state(TAB)).toBe('lost');
    expect(await files()).toEqual([]);
  });

  it('pauses while the host is away and resumes from the bytes it wrote once it is back', async () => {
    refuseAt.set(FILE_CHUNK_BYTES, { reason: 'offline', then: () => { connected = false; } });
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await snapshots.idle(TAB);
    expect(snapshots.state(TAB)).toBe('keeping');
    connected = true;
    snapshots.resume();
    await snapshots.idle(TAB);
    expect(snapshots.state(TAB)).toBe('kept');
    expect(reads).toEqual([0, FILE_CHUNK_BYTES, FILE_CHUNK_BYTES, FILE_CHUNK_BYTES * 2]);
    expect(Buffer.from(await text(await snapshots.read(TAB, 0, FILE_CHUNK_BYTES))).equals(Buffer.from(bytes.subarray(0, FILE_CHUNK_BYTES)))).toBe(true);
  });

  it('resumes a snapshot whose very first read found the host away', async () => {
    refuseAt.set(0, { reason: 'offline', then: () => { connected = false; } });
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await snapshots.idle(TAB);
    expect(snapshots.state(TAB)).toBe('keeping');
    connected = true;
    snapshots.resume();
    await snapshots.idle(TAB);
    expect(snapshots.state(TAB)).toBe('kept');
    expect(failures).toEqual([]);
  });

  it('resumes once by itself when the host came back while the read that found it away still ran', async () => {
    refuseAt.set(FILE_CHUNK_BYTES, { reason: 'offline' });
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await snapshots.idle(TAB);
    expect(snapshots.state(TAB)).toBe('kept');
  });

  it('removes the partial file and reports once when a write fails, leaving no snapshot', async () => {
    await snapshots.sweep();
    await fs.rm(dir, { recursive: true });
    await fs.writeFile(dir, 'not a folder');
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await snapshots.idle(TAB);
    expect(failures).toHaveLength(1);
    expect(snapshots.state(TAB)).toBeUndefined();
    await fs.rm(dir);
  });

  it('deletes the file on drop, and every file on dropAll', async () => {
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    snapshots.keep('tab-2', 'doc', bytes.byteLength);
    await Promise.all([snapshots.idle(TAB), snapshots.idle('tab-2')]);
    expect(await files()).toHaveLength(2);
    await snapshots.drop(TAB);
    expect(await files()).toHaveLength(1);
    await snapshots.dropAll();
    expect(await files()).toEqual([]);
    expect(snapshots.state('tab-2')).toBeUndefined();
  });

  it('serves a suffix range from the end, as a ranged read of the file does', async () => {
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await snapshots.idle(TAB);
    const last = await snapshots.read(TAB, -10, 10);
    expect(last).toMatchObject({ ok: true, size: bytes.byteLength, offset: bytes.byteLength - 10, length: 10 });
    expect(await text(last)).toEqual([...bytes.subarray(bytes.byteLength - 10)]);
    expect(await snapshots.read(TAB, -bytes.byteLength * 2, 5)).toMatchObject({ offset: 0, length: 5 });
  });

  it('keeps an original when an earlier run\'s leftover cannot be removed, logging it', async () => {
    const rm = vi.spyOn(fs, 'rm').mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy or locked, rm'), { code: 'EBUSY' }));
    try {
      snapshots.keep(TAB, 'doc', bytes.byteLength);
      await snapshots.idle(TAB);
    } finally {
      rm.mockRestore();
    }
    expect(snapshots.state(TAB)).toBe('kept');
    expect(failures).toEqual([]);
    expect(logs.some((line) => line.includes('EBUSY'))).toBe(true);
  });

  it('makes the folder again at the next keep when the first sweep could not', async () => {
    const mkdir = vi.spyOn(fs, 'mkdir').mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' }));
    try {
      snapshots.keep(TAB, 'doc', bytes.byteLength);
      await snapshots.idle(TAB);
    } finally {
      mkdir.mockRestore();
    }
    expect(failures).toHaveLength(1);
    snapshots.keep('tab-2', 'doc', bytes.byteLength);
    await snapshots.idle('tab-2');
    expect(snapshots.state('tab-2')).toBe('kept');
    expect(failures).toHaveLength(1);
  });

  it.each(['read', 'chunks'] as const)('removes a snapshot dropped while its %s waits on a lost host, without waiting for it', async (where) => {
    const reached = new Promise<void>((resolve) => { hangAt = { offset: FILE_CHUNK_BYTES, where, reached: resolve }; });
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await reached;
    const dropped = snapshots.drop(TAB).then(() => 'dropped');
    expect(await Promise.race([dropped, new Promise((resolve) => setTimeout(() => resolve('waiting'), 1000))])).toBe('dropped');
    expect(await files()).toEqual([]);
  });

  it('stops and removes a snapshot dropped while it streams', async () => {
    snapshots.keep(TAB, 'doc', bytes.byteLength);
    await snapshots.drop(TAB);
    expect(snapshots.state(TAB)).toBeUndefined();
    expect(await files()).toEqual([]);
  });
});
