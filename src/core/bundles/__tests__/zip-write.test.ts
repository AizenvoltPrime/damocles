import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { BUNDLE_LIMITS, MAX_ENTRY_RATIO, openZip, writeZip, zipStream, ZipTooLarge } from '..';
import { hexText, text } from './zip-fixture';

// the method an entry was written with, from its central directory record
function methods(bytes: Uint8Array): Map<string, number> {
  return new Map(openZip(bytes, BUNDLE_LIMITS).entries.map((entry) => [entry.name, entry.method]));
}

describe('a zip written in memory', () => {
  it('reads back entry for entry, a UTF-8 name and an empty entry included', async () => {
    const entries = [
      { name: 'bundle.json', bytes: text('{"kind":"artifact"}') },
      { name: 'files/assets/café.png', bytes: hexText(4000) },
      { name: 'empty', bytes: new Uint8Array(0) },
    ];
    const written = await writeZip(entries);
    const reader = openZip(written, BUNDLE_LIMITS);
    expect(reader.names.map((name) => Buffer.from(name, 'latin1').toString('utf8'))).toEqual(entries.map((entry) => entry.name));
    for (const [at, name] of reader.names.entries()) expect(await reader.read(name, 1024 * 1024)).toEqual(entries[at]!.bytes);
  });

  it('stores an entry marked compressed, and one that would deflate past the readers\' ratio', async () => {
    const zeros = new Uint8Array(MAX_ENTRY_RATIO * 2000).fill(0);
    const written = await writeZip([{ name: 'photo.png', bytes: hexText(3000), stored: true }, { name: 'zeros', bytes: zeros }, { name: 'text', bytes: hexText(3000) }]);
    expect(methods(written)).toEqual(new Map([['photo.png', 0], ['zeros', 0], ['text', 8]]));
    // the stored zeros read back within the ratio a reader enforces
    expect(await openZip(written, BUNDLE_LIMITS).read('zeros', zeros.length)).toEqual(zeros);
  });

  it('writes the same bytes for the same entries', async () => {
    const entries = [{ name: 'a', bytes: hexText(1000) }];
    expect(await writeZip(entries)).toEqual(await writeZip(entries));
  });

  // a DOS time has no zone, so the entry time it holds must read 2020-01-01 00:00:00 whatever zone the writing machine is in
  it('writes the same entry time in every time zone', async () => {
    const dosDate = ((2020 - 1980) << 9) | (1 << 5) | 1;
    try {
      for (const zone of ['UTC', 'Pacific/Kiritimati', 'America/Los_Angeles']) {
        vi.stubEnv('TZ', zone);
        const written = await writeZip([{ name: 'a', bytes: text('a') }]);
        const localHeader = new DataView(written.buffer, written.byteOffset);
        expect([localHeader.getUint16(10, true), localHeader.getUint16(12, true)], zone).toEqual([0, dosDate]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // the archive's bytes for these entries are fixed, so a change to how entries are compressed cannot change what it writes
  it('writes exactly the known archive for a fixed set of entries', async () => {
    const entries = [
      { name: 'bundle.json', bytes: text('{"kind":"design"}') },
      { name: 'screens/café.html', bytes: hexText(700_000, 7) },
      { name: 'zeros', bytes: new Uint8Array(MAX_ENTRY_RATIO * 2000) },
      { name: 'photo.png', bytes: hexText(3000, 3), stored: true },
      { name: 'empty', bytes: new Uint8Array(0) },
    ];
    expect(createHash('sha256').update(await writeZip(entries)).digest('hex')).toBe('0488b23952cf84b2095a77623f6fc9e84e4b2c3d9cc9f475a529b4c64147acb0');
  });

  it('stops between chunks once its signal aborts', async () => {
    const controller = new AbortController();
    const written = writeZip([{ name: 'large', bytes: hexText(16 * 1024 * 1024) }], controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(written).rejects.toThrow(/aborted/i);
  });
});

describe('a zip streamed as its entries arrive', () => {
  async function* entriesOf(entries: readonly { name: string; bytes: Uint8Array }[], pulled: string[] = []): AsyncGenerator<{ name: string; bytes: Uint8Array }> {
    for (const entry of entries) {
      pulled.push(entry.name);
      yield entry;
    }
  }
  async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for await (const chunk of chunks) parts.push(chunk);
    return Buffer.concat(parts);
  }

  it('stores every entry uncompressed and reads back entry for entry', async () => {
    const entries = [{ name: 'S1-home-390.png', bytes: hexText(70_000) }, { name: 'S2-cart.empty-1280.png', bytes: hexText(3000) }, { name: 'empty.png', bytes: new Uint8Array(0) }];
    const written = await collect(zipStream(entriesOf(entries), 1024 * 1024));
    expect(methods(written)).toEqual(new Map(entries.map((entry) => [entry.name, 0])));
    const reader = openZip(written, BUNDLE_LIMITS);
    for (const entry of entries) expect(new Uint8Array((await reader.read(entry.name, 1024 * 1024))!)).toEqual(entry.bytes);
  });

  it('yields an entry\'s bytes before it pulls the next entry, so no more than one entry is held', async () => {
    const pulled: string[] = [];
    const seen: string[][] = [];
    for await (const _chunk of zipStream(entriesOf([{ name: 'a.png', bytes: hexText(2000) }, { name: 'b.png', bytes: hexText(2000) }], pulled), 1024 * 1024)) seen.push([...pulled]);
    expect(seen[0]).toEqual(['a.png']);
    expect(seen.at(-1)).toEqual(['a.png', 'b.png']);
  });

  it('refuses the entry that would take the zip past its bound before writing any of it', async () => {
    const first = { name: 'a.png', bytes: hexText(1000) };
    const bound = 30 + 5 + 1000 + 16 + (46 + 5) + 22;
    expect((await collect(zipStream(entriesOf([first]), bound))).byteLength).toBe(bound);
    const chunks: Uint8Array[] = [];
    const stream = zipStream(entriesOf([first, { name: 'b.png', bytes: hexText(10) }]), bound + 40);
    await expect((async () => {
      for await (const chunk of stream) chunks.push(chunk);
    })()).rejects.toThrow(ZipTooLarge);
    expect(Buffer.concat(chunks).byteLength).toBe(30 + 5 + 1000 + 16);
  });

  it('writes a non-ASCII name as UTF-8 and flags it so', async () => {
    const written = await collect(zipStream(entriesOf([{ name: 'S1-café.png', bytes: hexText(100) }]), 1024 * 1024));
    const [entry] = openZip(written, BUNDLE_LIMITS).entries;
    expect(Buffer.from(entry!.name, 'latin1').toString('utf8')).toBe('S1-café.png');
    // general purpose bit 11: the name is UTF-8
    expect(entry!.flags & 0x800).toBe(0x800);
  });

  it('closes the entries it pulls from when its consumer returns mid-stream', async () => {
    let closed = false;
    async function* entries(): AsyncGenerator<{ name: string; bytes: Uint8Array }> {
      try {
        for (let at = 0; ; at++) yield { name: `${at}.png`, bytes: hexText(100) };
      } finally {
        closed = true;
      }
    }
    for await (const _chunk of zipStream(entries(), 1024 * 1024)) break;
    expect(closed).toBe(true);
  });

  it('refuses a 65,536th entry, which the end record\'s 16-bit count cannot hold', async () => {
    async function* empties(count: number): AsyncGenerator<{ name: string; bytes: Uint8Array }> {
      for (let at = 0; at < count; at++) yield { name: String(at), bytes: new Uint8Array(0) };
    }
    await expect(collect(zipStream(empties(65_536), 64 * 1024 * 1024))).rejects.toThrow('65,535');
  }, 60_000);
});
