import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentStore, sha256Of } from '../content-store';

let folder: string;

beforeEach(() => {
  folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'content-store-')), 'objects');
});

afterEach(() => {
  fs.rmSync(path.dirname(folder), { recursive: true, force: true });
});

describe('a content store', () => {
  it('names an object by the SHA-256 of its raw bytes and keeps them zlib-compressed, once', async () => {
    const store = contentStore(folder);
    const bytes = Buffer.from('<title>Page</title>'.repeat(50));
    const sha256 = await store.put(bytes);
    expect(sha256).toBe(sha256Of(bytes));
    const file = path.join(folder, sha256);
    expect(inflateSync(fs.readFileSync(file))).toEqual(bytes);
    const written = fs.statSync(file).mtimeMs;
    expect(await store.put(bytes)).toBe(sha256);
    expect(fs.statSync(file).mtimeMs).toBe(written);
    expect(fs.readdirSync(folder)).toEqual([sha256]);
    expect(await store.has(sha256)).toBe(true);
    expect(await store.read(sha256, bytes.length)).toEqual(bytes);
  });

  it('reads nothing for a missing object and fails loudly on one that does not hold its name\'s bytes or is too large', async () => {
    const store = contentStore(folder);
    const missing = sha256Of(Buffer.from('never stored'));
    expect(await store.read(missing, 100)).toBeUndefined();
    expect(await store.has(missing)).toBe(false);
    const sha256 = await store.put(Buffer.from('right'));
    fs.writeFileSync(path.join(folder, sha256), deflateSync(Buffer.from('wrong')));
    await expect(store.read(sha256, 100)).rejects.toThrow('does not hold the bytes');
    const big = await store.put(Buffer.alloc(1000, 1));
    await expect(store.read(big, 999)).rejects.toThrow();
    await expect(store.read('../escape', 10)).rejects.toThrow('Not a SHA-256');
  });

  it('sweeps every object the kept set does not name and leftover temp files, nothing else', async () => {
    const store = contentStore(folder);
    const keep = await store.put(Buffer.from('keep'));
    const drop = await store.put(Buffer.from('drop'));
    fs.writeFileSync(path.join(folder, `${keep}.1234.tmp`), 'half');
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'not an object');
    fs.mkdirSync(path.join(folder, sha256Of(Buffer.from('a folder'))));
    expect(await store.sweep(new Set([keep]))).toBe(1);
    expect(fs.readdirSync(folder).sort()).toEqual([keep, 'notes.txt', sha256Of(Buffer.from('a folder'))].sort());
    expect(await store.read(keep, 10)).toEqual(Buffer.from('keep'));
    expect(await store.read(drop, 10)).toBeUndefined();
    expect(await contentStore(path.join(folder, 'none')).sweep(new Set())).toBe(0);
  });

  it('refuses to read an object that does not hold its name\'s bytes', async () => {
    const store = contentStore(folder);
    const sha256 = await store.put(Buffer.from('right'));
    fs.writeFileSync(path.join(folder, sha256), deflateSync(Buffer.from('wrong')));
    await expect(store.read(sha256, 100)).rejects.toThrow('does not hold the bytes it is named for');
  });

  it('refuses an object with another hard link, whose bytes a name outside the store shares', async () => {
    const store = contentStore(folder);
    const sha256 = await store.put(Buffer.from('shared'));
    fs.linkSync(path.join(folder, sha256), path.join(path.dirname(folder), 'outside'));
    await expect(store.read(sha256, 100)).rejects.toThrow();
  });

  it('never puts or sweeps through a link planted at its folder', async () => {
    const outside = path.join(path.dirname(folder), 'outside');
    fs.mkdirSync(outside);
    const kept = sha256Of(Buffer.from('outside'));
    fs.writeFileSync(path.join(outside, kept), deflateSync(Buffer.from('outside')));
    fs.writeFileSync(path.join(outside, 'half.tmp'), 'half');
    fs.symlinkSync(outside, folder, 'junction');
    const store = contentStore(folder);
    await expect(store.sweep(new Set())).rejects.toThrow('not a folder of its own');
    await expect(store.put(Buffer.from('new'))).rejects.toThrow('not a folder of its own');
    expect(fs.readdirSync(outside).sort()).toEqual([kept, 'half.tmp'].sort());
  });
});
