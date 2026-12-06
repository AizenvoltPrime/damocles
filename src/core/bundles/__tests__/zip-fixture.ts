// A zip built by hand, so names, sizes, flags and attributes can lie exactly as a hostile file would, around fflate's deflate.
import { deflateSync } from 'fflate';

export interface FixtureEntry {
  readonly name: string;
  readonly data: Uint8Array;
  readonly deflate?: boolean;
  // the local header's own name, when it differs from the central directory's
  readonly localName?: string;
  // the uncompressed size both headers declare, when it lies
  readonly declaredSize?: number;
  // the central directory's external attributes; a unix mode sits in the upper 16 bits
  readonly external?: number;
  // the host system in "version made by": 0 MS-DOS, 3 unix
  readonly madeBy?: number;
  readonly flags?: number;
  readonly method?: number;
  // the CRC-32 both headers declare, when it is not the data's
  readonly crc?: number;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export const S_IFLNK = 0o120000;
export const S_IFDIR = 0o040000;
export const S_IFREG = 0o100000;
export const unixMode = (type: number, permissions = 0o644): number => (((type | permissions) << 16) >>> 0);

export function zip(entries: readonly FixtureEntry[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const stored = entry.deflate ? deflateSync(entry.data, { level: 9 }) : entry.data;
    const method = entry.method ?? (entry.deflate ? 8 : 0);
    const flags = entry.flags ?? 0;
    const size = entry.declaredSize ?? entry.data.length;
    const crc = entry.crc ?? crc32(entry.data);
    const name = Buffer.from(entry.name, 'utf8');
    const localName = Buffer.from(entry.localName ?? entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(localName.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(((entry.madeBy ?? 0) << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((entry.external ?? 0) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, localName, Buffer.from(stored));
    centrals.push(central, name);
    offset += 30 + localName.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

// hex digits from a fixed generator: about 2:1 under deflate, far inside the ratio limit
export function hexText(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out[i] = '0123456789abcdef'.charCodeAt(state >>> 28);
  }
  return out;
}

export const text = (value: string): Uint8Array => new TextEncoder().encode(value);
