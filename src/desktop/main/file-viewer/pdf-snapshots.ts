// A filled PDF's original, kept by main so the open view goes on reading it after the file changes, goes or its host drops
// (docs/invariants.md "Desktop host", file viewers): streamed in bounded ranged reads of the pinned file into a private file of
// this app's, one per tab, and served to that tab's view alone once whole. Main never holds it whole and never parses it.
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { release } from '../../../core/served-pages/preview-reader';
import type { ViewerRangeRead } from '../documents/document-service';
import { FILE_CHUNK_BYTES } from './viewer-page';

// keeping: the original streams in; kept: the view reads from the snapshot; lost: the original changed or went before it was whole
export type SnapshotState = 'keeping' | 'kept' | 'lost';

export interface PdfSnapshotsDeps {
  // this app's own folder for snapshots, which nothing else writes; sweep() empties it
  readonly dir: string;
  readonly readRange: (documentId: string, offset: number, length: number) => Promise<ViewerRangeRead>;
  readonly connected: (documentId: string) => boolean;
  // a tab's snapshot state changed
  readonly changed: (tabId: string) => void;
  // a snapshot could not be written or read; its partial file is gone
  readonly failed: (tabId: string, message: string) => void;
  readonly log: (line: string) => void;
}

interface Snapshot {
  readonly documentId: string;
  readonly size: number;
  readonly file: string;
  state: SnapshotState;
  written: number;
  // the file exists: a later pass opens it again rather than creating it
  created: boolean;
  // a disconnect paused the stream; resume() goes on from written
  paused: boolean;
  // the stream under way; one at a time
  running: Promise<void> | undefined;
  dropped: boolean;
  // fires with drop(), so a read waiting on a lost host gives up at once
  readonly dropping: AbortController;
}

// How one pass of the stream ended.
type Pass = 'kept' | 'paused' | 'lost' | 'dropped';

// A stream's wait that drop() ended.
class Dropped extends Error {}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// FileHandle.write may write fewer bytes than asked (a full disk answers a short count), so it loops.
async function writeAll(out: fs.FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  for (let done = 0; done < bytes.byteLength;) {
    const { bytesWritten } = await out.write(bytes, done, bytes.byteLength - done, position + done);
    if (bytesWritten === 0) throw new Error('The disk took no more bytes');
    done += bytesWritten;
  }
}

export class PdfSnapshots {
  private readonly deps: PdfSnapshotsDeps;
  private readonly snapshots = new Map<string, Snapshot>();
  // the folder emptied of an earlier run's leftovers; every stream waits for it
  private ready: Promise<void> | undefined;

  constructor(deps: PdfSnapshotsDeps) {
    this.deps = deps;
  }

  /**
   * Removes what an earlier run left in the folder and creates it private; call once at startup. A leftover that cannot be
   * removed stays for the next start; a folder that cannot be created is tried again by the next stream.
   */
  sweep(): Promise<void> {
    this.ready ??= this.prepare().catch((err: unknown) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  private async prepare(): Promise<void> {
    await fs.rm(this.deps.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((err: unknown) => {
      this.deps.log(`[file-viewer] removing an earlier run's PDF snapshots failed; the next start tries again: ${errorText(err)}`);
    });
    await fs.mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
  }

  state(tabId: string): SnapshotState | undefined {
    return this.snapshots.get(tabId)?.state;
  }

  /** Resolves once the tab's stream is not running: whole, lost, failed or paused by a disconnect. */
  async idle(tabId: string): Promise<void> {
    for (let running = this.snapshots.get(tabId)?.running; running; running = this.snapshots.get(tabId)?.running) await running;
  }

  /** Starts keeping the tab's original of `size` bytes, once per tab until dropped. */
  keep(tabId: string, documentId: string, size: number): void {
    if (this.snapshots.has(tabId)) return;
    const snapshot: Snapshot = { documentId, size, file: path.join(this.deps.dir, `${randomBytes(12).toString('hex')}.pdf`), state: 'keeping', written: 0, created: false, paused: false, running: undefined, dropped: false, dropping: new AbortController() };
    this.snapshots.set(tabId, snapshot);
    this.deps.changed(tabId);
    this.run(tabId, snapshot);
  }

  /** A host came back: each snapshot a disconnect paused goes on from where it stopped. */
  resume(): void {
    for (const [tabId, snapshot] of this.snapshots) {
      if (!snapshot.paused || snapshot.running) continue;
      snapshot.paused = false;
      this.run(tabId, snapshot);
    }
  }

  /**
   * At most `length` bytes, and at most one chunk, from `offset` of the tab's snapshot, a negative one counted from its end as
   * DocumentService.readRange counts it; undefined unless it is whole.
   */
  async read(tabId: string, offset: number, length: number): Promise<ViewerRangeRead | undefined> {
    const snapshot = this.snapshots.get(tabId);
    if (snapshot?.state !== 'kept') return undefined;
    const start = offset < 0 ? Math.max(0, snapshot.size + offset) : Math.min(offset, snapshot.size);
    const bytes = new Uint8Array(Math.min(length, FILE_CHUNK_BYTES, snapshot.size - start));
    const handle = await fs.open(snapshot.file, 'r');
    try {
      for (let filled = 0; filled < bytes.byteLength;) {
        const { bytesRead } = await handle.read(bytes, filled, bytes.byteLength - filled, start + filled);
        if (bytesRead === 0) throw new Error('The snapshot ended before its size');
        filled += bytesRead;
      }
    } finally {
      await handle.close();
    }
    return { ok: true, size: snapshot.size, offset: start, length: bytes.byteLength, chunks: (async function* () { yield bytes; })() };
  }

  /** The tab's fields are gone (Don't Save, the tab or its view closed, a crash): its file goes once its stream stopped. */
  async drop(tabId: string): Promise<void> {
    const snapshot = this.snapshots.get(tabId);
    if (!snapshot) return;
    this.snapshots.delete(tabId);
    snapshot.dropped = true;
    snapshot.dropping.abort();
    await snapshot.running;
    await this.remove(snapshot);
  }

  /** Every snapshot goes; resolves once their files are removed (the quit waits for it). */
  async dropAll(): Promise<void> {
    await Promise.all([...this.snapshots.keys()].map((tabId) => this.drop(tabId)));
  }

  private remove(snapshot: Snapshot): Promise<void> {
    return fs.rm(snapshot.file, { force: true }).catch((err: unknown) => this.deps.log(`[file-viewer] removing a PDF snapshot failed: ${errorText(err)}`));
  }

  private run(tabId: string, snapshot: Snapshot, retried = false): void {
    const pass: Promise<void> = this.stream(snapshot).then(async (outcome) => {
      if (outcome === 'kept') snapshot.state = 'kept';
      if (outcome === 'lost') {
        snapshot.state = 'lost';
        await this.remove(snapshot);
      }
      if (outcome === 'paused') snapshot.paused = true;
      if (outcome !== 'dropped' && outcome !== 'paused') this.deps.changed(tabId);
    }, async (err: unknown) => {
      // a failed write or read: the snapshot goes and the view reads its file as before
      await this.remove(snapshot);
      if (snapshot.dropped) return;
      this.snapshots.delete(tabId);
      this.deps.failed(tabId, errorText(err));
      this.deps.changed(tabId);
    }).finally(() => {
      if (snapshot.running === pass) snapshot.running = undefined;
      // the host came back while this pass still waited on it, so no resume() reached it; once, so a host that answers
      // offline while it reads as connected cannot spin
      if (snapshot.paused && !snapshot.dropped && !retried && this.deps.connected(snapshot.documentId)) {
        snapshot.paused = false;
        this.run(tabId, snapshot, true);
      }
    });
    snapshot.running = pass;
  }

  // Appends the pinned file's bytes from `written` on; every read is DocumentService's, which refuses a file other than the pinned one.
  private async stream(snapshot: Snapshot): Promise<Pass> {
    await this.sweep();
    const out = await fs.open(snapshot.file, snapshot.created ? 'r+' : 'wx', 0o600);
    snapshot.created = true;
    try {
      while (snapshot.written < snapshot.size) {
        const read = await this.unlessDropped(snapshot, () => {
          const reading = this.deps.readRange(snapshot.documentId, snapshot.written, FILE_CHUNK_BYTES);
          // a read the drop left behind is released once it answers
          void reading.then((late) => (snapshot.dropped && late.ok ? release(late.chunks).catch((err: unknown) => this.deps.log(`[file-viewer] releasing a PDF snapshot's read failed: ${errorText(err)}`)) : undefined), () => undefined);
          return reading;
        });
        if (!read.ok) {
          if (read.reason === 'offline') return 'paused';
          if (read.reason === 'changed' || read.reason === 'deleted') return 'lost';
          throw new Error(`the original could not be read (${read.reason})`);
        }
        if (read.offset !== snapshot.written || read.size !== snapshot.size) {
          await release(read.chunks);
          return 'lost';
        }
        let got = 0;
        const chunks = read.chunks[Symbol.asyncIterator]();
        let done = false;
        try {
          for (let next = await this.unlessDropped(snapshot, () => chunks.next()); !next.done; next = await this.unlessDropped(snapshot, () => chunks.next())) {
            await writeAll(out, next.value, snapshot.written + got);
            got += next.value.byteLength;
          }
          done = true;
        } catch (err) {
          // a host that went away mid-read pauses the stream; the next pass writes this chunk again from its start
          if (!(err instanceof Dropped) && !this.deps.connected(snapshot.documentId)) return 'paused';
          throw err;
        } finally {
          // never awaited: a next() still waiting on a lost host would hold it
          if (!done) chunks.return?.().catch((err: unknown) => this.deps.log(`[file-viewer] releasing a PDF snapshot's read failed: ${errorText(err)}`));
        }
        // a read whose chunks end short is a file that changed under it
        if (got !== read.length || got === 0) return 'lost';
        snapshot.written += got;
      }
    } catch (err) {
      if (err instanceof Dropped) return 'dropped';
      throw err;
    } finally {
      await out.close();
    }
    return snapshot.dropped ? 'dropped' : 'kept';
  }

  // The work's answer, or Dropped as soon as drop() comes, whichever is first; the work starts only while the snapshot is kept.
  private unlessDropped<T>(snapshot: Snapshot, start: () => Promise<T>): Promise<T> {
    if (snapshot.dropped) return Promise.reject(new Dropped());
    const work = start();
    const { signal } = snapshot.dropping;
    return new Promise<T>((resolve, reject) => {
      const dropped = (): void => reject(new Dropped());
      signal.addEventListener('abort', dropped, { once: true });
      void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', dropped));
    });
  }
}
