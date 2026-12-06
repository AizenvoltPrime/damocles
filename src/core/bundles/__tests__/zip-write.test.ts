import { describe, expect, it } from 'vitest';
import { BUNDLE_LIMITS, MAX_ENTRY_RATIO, openZip, writeZip } from '..';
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
});
