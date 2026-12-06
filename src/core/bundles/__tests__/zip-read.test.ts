import { describe, expect, it } from 'vitest';
import { englishText } from '../../../shared/localized-text';
import { verbatim } from '../../l10n';
import { ArchiveRefusedError, BUNDLE_LIMITS, entryText, MAX_ENTRY_NAME_BYTES, openZip, pathClash, readCappedHandle, unsafeName, type ArchiveLimits } from '..';
import { crc32, hexText, S_IFDIR, S_IFLNK, S_IFREG, text, unixMode, zip, type FixtureEntry } from './zip-fixture';

const LIMITS: ArchiveLimits = BUNDLE_LIMITS;

// Every entry opened and read whole: the reason the first refusal names, else 'accepted'.
async function verdict(bytes: Uint8Array, limits: ArchiveLimits = LIMITS, cap = 1024 * 1024): Promise<string> {
  try {
    const reader = openZip(bytes, limits);
    for (const name of reader.names) await reader.read(name, cap);
    return 'accepted';
  } catch (err) {
    if (err instanceof ArchiveRefusedError) return err.reason;
    throw err;
  }
}

const file = (name: string, data: Uint8Array = text(name), extra: Partial<FixtureEntry> = {}): FixtureEntry => ({ name, data, deflate: true, ...extra });

describe('the bundle limits', () => {
  it('are the documented ones', () => {
    expect(BUNDLE_LIMITS).toEqual({ archiveBytes: 100 * 1024 * 1024, uncompressedBytes: 256 * 1024 * 1024, entries: 4096, ratio: 100 });
    expect(MAX_ENTRY_NAME_BYTES).toBe(1024);
  });
});

describe('a zip read entry by entry', () => {
  it('lists its names and inflates each, stored or deflated, into a buffer of its own', async () => {
    const reader = openZip(zip([file('a.txt', hexText(5000)), { name: 'b.bin', data: hexText(300, 2) }]), LIMITS);
    expect(reader.names).toEqual(['a.txt', 'b.bin']);
    const a = (await reader.read('a.txt', 10_000))!;
    expect(a).toEqual(hexText(5000));
    expect(a.buffer.byteLength).toBe(a.byteLength);
    expect(await reader.read('b.bin', 10_000)).toEqual(hexText(300, 2));
    expect(await reader.read('missing', 10)).toBeUndefined();
  });

  it('is refused past its archive size from the length alone, and past its entry count from the directory', async () => {
    expect(await verdict(new Uint8Array(LIMITS.archiveBytes + 1))).toBe('tooLarge');
    const many = zip(Array.from({ length: 5 }, (_, n) => file(`f${n}`)));
    expect(await verdict(many, { ...LIMITS, entries: 5 })).toBe('accepted');
    expect(await verdict(many, { ...LIMITS, entries: 4 })).toBe('tooManyEntries');
  });

  it('counts the uncompressed total across reads, whatever the headers declare', async () => {
    const limits = { ...LIMITS, uncompressedBytes: 128 * 1024 };
    expect(await verdict(zip([file('a', hexText(100 * 1024, 1)), file('b', hexText(100 * 1024, 2), { declaredSize: 10 })]), limits)).toBe('uncompressedTooLarge');
    expect(await verdict(zip([file('a', hexText(100 * 1024, 1)), file('b', hexText(100 * 1024, 2), { declaredSize: 10 })]))).toBe('corrupt');
  });

  it('counts the uncompressed total across reads that run at once', async () => {
    const reader = openZip(zip([file('a', hexText(100 * 1024, 1)), file('b', hexText(100 * 1024, 2))]), { ...LIMITS, uncompressedBytes: 128 * 1024 });
    const results = await Promise.allSettled([reader.read('a', 1024 * 1024), reader.read('b', 1024 * 1024)]);
    expect(results.map((result) => (result.status === 'fulfilled' ? 'read' : (result.reason as ArchiveRefusedError).reason))).toEqual(['read', 'uncompressedTooLarge']);
  });

  it('refuses an entry past the ratio or the reader\'s cap while it inflates', async () => {
    expect(await verdict(zip([file('bomb', new Uint8Array(200 * 1024).fill(0x61), { declaredSize: 1 })]))).toBe('ratio');
    expect(await verdict(zip([file('long', hexText(2048))]), LIMITS, 1024)).toBe('entryTooLarge');
  });

  it('refuses a link, a folder, an encrypted entry and another compression method', async () => {
    expect(await verdict(zip([file('a', text('../../etc/passwd'), { madeBy: 3, external: unixMode(S_IFLNK, 0o777) })]))).toBe('symlink');
    expect(await verdict(zip([file('a', text('x'), { madeBy: 0, external: unixMode(S_IFLNK, 0o777) })]))).toBe('symlink');
    expect(await verdict(zip([file('a', text('x'), { madeBy: 3, external: unixMode(S_IFDIR, 0o755) })]))).toBe('unexpectedEntry');
    expect(await verdict(zip([{ name: 'dir/', data: new Uint8Array(0) }]))).toBe('unexpectedEntry');
    expect(await verdict(zip([file('a', text('x'), { madeBy: 3, external: unixMode(S_IFREG) })]))).toBe('accepted');
    expect(await verdict(zip([file('a', text('x'), { flags: 0x1 })]))).toBe('encrypted');
    expect(await verdict(zip([file('a', text('x'), { method: 12 })]))).toBe('method');
  });

  it('refuses a name twice, a local header naming another path, and a checksum another file\'s', async () => {
    expect(await verdict(zip([file('a'), file('a')]))).toBe('duplicate');
    expect(await verdict(zip([file('a', text('x'), { localName: '../a' })]))).toBe('corrupt');
    expect(await verdict(zip([file('a', text('altered'), { crc: crc32(text('original')) })]))).toBe('corrupt');
  });

  it('refuses a name past 1024 bytes before it is decoded', async () => {
    expect(await verdict(zip([file('a'.repeat(MAX_ENTRY_NAME_BYTES), text('x'))]))).toBe('accepted');
    expect(await verdict(zip([file('a'.repeat(MAX_ENTRY_NAME_BYTES + 1), text('x'))]))).toBe('badName');
  });

  it('is no zip without its end record, damaged when it points at no directory, and refused as ZIP64', async () => {
    const whole = zip([file('a')]);
    expect(await verdict(whole.subarray(0, whole.length - 30))).toBe('notZip');
    expect(await verdict(text('PK not really'))).toBe('notZip');
    const past = whole.slice();
    new DataView(past.buffer).setUint32(past.length - 22 + 12, past.length, true);
    expect(await verdict(past)).toBe('corrupt');
    const zip64 = whole.slice();
    new DataView(zip64.buffer).setUint16(zip64.length - 22 + 10, 0xffff, true);
    try {
      openZip(zip64, LIMITS);
      throw new Error('not refused');
    } catch (err) {
      expect(err instanceof ArchiveRefusedError && englishText(err.text)).toBe('This file uses ZIP64, which Damocles does not read.');
    }
  });
});

describe('an entry name', () => {
  it('is unsafe when it could leave a folder or holds a character outside visible ASCII', () => {
    for (const name of ['../a', 'a/../b', './a', '/a', 'C:\\a', 'c:/a', 'a\\b', 'a\u0000b', 'a b', 'thème']) expect(unsafeName(name), name).toBe(true);
    for (const name of ['a', 'files/index.html', 'versions/v1.json']) expect(unsafeName(name), name).toBe(false);
  });

  // a stripped byte order mark would read a second entry under the first one's name, which is then never read or checked
  it('keeps a leading byte order mark when decoded as a bundle name', () => {
    expect(entryText(Buffer.from('\uFEFFversions/v1.json', 'utf8').toString('latin1'))).toBe('\uFEFFversions/v1.json');
  });
});

describe('the paths a bundle writes below one folder', () => {
  it('clash when a volume may open two as one file, or one is a file and another\'s folder', () => {
    const clash = (paths: readonly string[]): string | undefined => {
      const text = pathClash(paths, (relPath) => verbatim(relPath));
      return text === undefined ? undefined : englishText(text);
    };
    expect(clash(['assets/é.png', 'assets/É.png'])).toBe('This bundle names assets/é.png and assets/É.png, which a file system may read as one file.');
    expect(clash(['assets/caf\u00e9.js', 'assets/cafe\u0301.js'])).toBe('This bundle names assets/caf\u00e9.js and assets/cafe\u0301.js, which a file system may read as one file.');
    expect(clash(['assets/a', 'assets/a/b.js'])).toBe('This bundle holds assets/a both as a file and as a folder.');
    expect(clash(['assets/A/b/c.js', 'assets/a/B'])).toBe('This bundle holds assets/a/B both as a file and as a folder.');
    expect(clash(['assets/a.js', 'assets/ab/c.js', 'index.html'])).toBeUndefined();
  });
});

describe('a file read through its handle', () => {
  const handleOf = (content: Uint8Array, perRead: number, size = content.length) => ({
    stat: async () => ({ isFile: () => true, size }),
    read: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
      const part = content.subarray(position, position + Math.min(length, perRead));
      buffer.set(part, offset);
      return { bytesRead: part.length };
    },
  }) as unknown as Parameters<typeof readCappedHandle>[0];

  it('is read whole across short reads, refused past its cap before a read, and refused when it ends early', async () => {
    expect(await readCappedHandle(handleOf(hexText(1000), 7), 'f', 2000)).toEqual(hexText(1000));
    await expect(readCappedHandle(handleOf(hexText(600), 64), 'f', 500)).rejects.toMatchObject({ reason: 'tooLarge' });
    await expect(readCappedHandle(handleOf(hexText(600), 64, 1000), 'f', 2000)).rejects.toMatchObject({ reason: 'corrupt' });
  });
});
