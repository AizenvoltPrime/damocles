import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SentBytes, sentBytesFile } from '../e2e-sent-bytes';

let dir: string;

beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-sent-')), 'e2e-sent');
});

afterEach(() => {
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

describe('SentBytes', () => {
  it('finds a text within a chunk or split across chunks, of the authority it was written to only', () => {
    const sent = new SentBytes(dir, () => undefined);
    for (const piece of ['xx-mar', 'k', 'er-yy']) sent.record('ssh+h1', Buffer.from(piece));
    sent.record('ssh+h2', Buffer.from('other'));
    expect(sent.holds('ssh+h1', 'mark')).toBe(true);
    expect(sent.holds('ssh+h1', '-marker-')).toBe(true);
    expect(sent.holds('ssh+h1', 'k')).toBe(true);
    expect(sent.holds('ssh+h1', 'other')).toBe(false);
    expect(sent.holds('ssh+h2', 'marker')).toBe(false);
  });

  it('appends each recording to its authority\'s file, in order, by the time it settles', async () => {
    const sent = new SentBytes(dir, () => undefined);
    const bytes = new Uint8Array([1, 2, 3]);
    sent.record('ssh+h1', bytes);
    // the caller's buffer may be reused once recorded
    bytes.fill(9);
    sent.record('ssh+h1', Buffer.from([4]));
    await sent.settled();
    expect([...fs.readFileSync(sentBytesFile(dir, 'ssh+h1'))]).toEqual([1, 2, 3, 4]);
  });
});
