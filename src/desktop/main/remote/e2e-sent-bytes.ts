import { promises as fs } from 'node:fs';
import * as path from 'node:path';

// e2e hooks only, under DAMOCLES_E2E_RECORD_SENT: the bytes this run wrote to each authority's daemon, which a test searches for a
// text that must not reach it. The newest bytes kept in memory per authority; a test asks right after the action it checks.
const MAX_SENT_BYTES: number = 256 * 1024 * 1024;

export class SentBytes {
  private readonly sent = new Map<string, { chunks: Buffer[]; bytes: number }>();
  private readonly dir: string;
  private readonly log: (line: string) => void;
  // the folder, made by the first append; the appends in order after it
  private appends: Promise<void> | undefined;

  // dir: every byte is also appended to `<dir>/<authority>.bin`, so a test reads what a quit wrote after the app exited
  constructor(dir: string, log: (line: string) => void) {
    this.dir = dir;
    this.log = log;
  }

  record(authority: string, bytes: Uint8Array): void {
    const copy = Buffer.from(bytes);
    const entry = this.sent.get(authority) ?? { chunks: [], bytes: 0 };
    entry.chunks.push(copy);
    entry.bytes += copy.byteLength;
    while (entry.bytes > MAX_SENT_BYTES && entry.chunks.length > 1) entry.bytes -= entry.chunks.shift()!.byteLength;
    this.sent.set(authority, entry);
    this.appends = (this.appends ?? fs.mkdir(this.dir, { recursive: true }).then(() => undefined))
      .then(() => fs.appendFile(sentBytesFile(this.dir, authority), copy))
      .catch((err: unknown) => this.log(`[remote] recording the bytes sent to ${authority} failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Settles once every byte recorded so far is in its file. */
  settled(): Promise<void> {
    return this.appends ?? Promise.resolve();
  }

  /** Whether the bytes written to the authority's daemon hold `text` as UTF-8, a codec string's form, within a chunk or across two. */
  holds(authority: string, text: string): boolean {
    const needle = Buffer.from(text, 'utf8');
    // the bytes before a chunk that a match ending in it can start in
    const overlap = needle.length - 1;
    let tail: Buffer = Buffer.alloc(0);
    for (const chunk of this.sent.get(authority)?.chunks ?? []) {
      if (chunk.includes(needle) || (tail.length > 0 && Buffer.concat([tail, chunk.subarray(0, overlap)]).includes(needle))) return true;
      tail = overlap === 0 ? tail : chunk.length >= overlap ? chunk.subarray(chunk.length - overlap) : Buffer.concat([tail, chunk]).subarray(-overlap);
    }
    return false;
  }
}

export const E2E_SENT_DIR = 'e2e-sent';

export function sentBytesFile(dir: string, authority: string): string {
  return path.join(dir, `${encodeURIComponent(authority)}.bin`);
}
