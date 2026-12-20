import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLE_CHUNK_BYTES, MAX_BUNDLE_BYTES } from '../../../shared/types/bundles';
import { tempPathBeside } from '../platform/temp-path';
import { ArtifactTransfer, type BundleFile, type ExportWire, type ImportWire } from '../artifacts/artifact-transfer';

const TRANSFER = '0123456789abcdef0123456789abcdef';
let dir: string;
let lines: string[];
let transfer: ArtifactTransfer;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'damocles-transfer-'));
  lines = [];
  transfer = new ArtifactTransfer({ platform: process.platform, log: (line) => lines.push(line) });
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** An export of `bytes` as core holds it; `failAt` answers that chunk as gone. */
function exportOf(bytes: Uint8Array, failAt?: number): ExportWire & { readonly ended: string[]; readonly asked: number[] } {
  const ended: string[] = [];
  const asked: number[] = [];
  return {
    ended,
    asked,
    chunk: async (_id, index) => {
      asked.push(index);
      return index === failAt ? undefined : { bytes: bytes.slice(index * BUNDLE_CHUNK_BYTES, (index + 1) * BUNDLE_CHUNK_BYTES) };
    },
    end: async (id) => {
      ended.push(id);
    },
  };
}

const files = async (): Promise<string[]> => (await fs.readdir(dir)).sort();

describe('the bundle path rule', () => {
  it('accepts an absolute path naming a regular file with the extension, in any case', async () => {
    const file = path.join(dir, 'Release.DAMOCLES-ARTIFACT');
    await fs.writeFile(file, 'zip');
    expect(await transfer.bundleFile(file)).toMatchObject({ path: file, kind: 'artifact' });
  });

  it('refuses a relative path, a flag, an empty or over-long text and anything that is not text, before any read', async () => {
    const lstat = vi.spyOn(fs, 'lstat');
    for (const candidate of ['a.damocles-artifact', './a.damocles-artifact', '--x', '--user-data-dir=/tmp/x.damocles-artifact', '', 'x'.repeat(40_000), 42, undefined, `${dir}/a\0.damocles-artifact`]) {
      expect(await transfer.bundleFile(candidate)).toBe('notPath');
    }
    expect(lstat).not.toHaveBeenCalled();
    lstat.mockRestore();
  });

  it('logs a path it cannot read quoted, so a line break in a name cannot forge a log line', async () => {
    const candidate = path.join(dir, 'a\n[bundles] forged.damocles-artifact');
    expect(await transfer.bundleFile(candidate)).toBe('missing');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(lines[0]).toContain(JSON.stringify(candidate));
  });

  it('refuses a name without the extension, a missing file and a folder named like a bundle', async () => {
    await fs.writeFile(path.join(dir, 'a.zip'), 'zip');
    await fs.mkdir(path.join(dir, 'folder.damocles-artifact'));
    expect(await transfer.bundleFile(path.join(dir, 'a.zip'))).toBe('notBundleName');
    expect(await transfer.bundleFile(path.join(dir, 'a.damocles-artifact.zip'))).toBe('notBundleName');
    expect(await transfer.bundleFile(path.join(dir, 'missing.damocles-artifact'))).toBe('missing');
    expect(await transfer.bundleFile(path.join(dir, 'folder.damocles-artifact'))).toBe('notFile');
  });

  it('refuses a symbolic link to a bundle, never following it', async (context) => {
    const target = path.join(dir, 'real.damocles-artifact');
    await fs.writeFile(target, 'zip');
    const link = path.join(dir, 'link.damocles-artifact');
    try {
      await fs.symlink(target, link, 'file');
    } catch (err) {
      // Windows without Developer Mode refuses an unprivileged file symlink
      if ((err as NodeJS.ErrnoException).code === 'EPERM') context.skip();
      throw err;
    }
    expect(await transfer.bundleFile(link)).toBe('notFile');
  });

  it.runIf(process.platform === 'win32')('on Windows refuses a path whose folder links onto a share, and takes one whose folder links to a local folder', async (context) => {
    const share = path.join(dir, 'share');
    const local = path.join(dir, 'local');
    await fs.mkdir(path.join(dir, 'real'));
    await fs.writeFile(path.join(dir, 'real', 'a.damocles-artifact'), 'zip');
    try {
      await fs.symlink('\\\\damocles-test.invalid\\share', share, 'dir');
      await fs.symlink(path.join(dir, 'real'), local, 'dir');
    } catch (err) {
      // Windows without Developer Mode refuses an unprivileged symlink; a junction cannot name a share
      if ((err as NodeJS.ErrnoException).code === 'EPERM') context.skip();
      throw err;
    }
    expect(await transfer.bundleFile(path.join(share, 'a.damocles-artifact'))).toBe('share');
    expect(await transfer.bundleFile(path.join(local, 'a.damocles-artifact'))).toMatchObject({ kind: 'artifact' });
  });

  it('on Windows refuses a share, a device path, a root-relative path and a stream, by the text alone', async () => {
    const windows = new ArtifactTransfer({ platform: 'win32', log: () => undefined });
    for (const candidate of ['\\\\server\\share\\a.damocles-artifact', '//server/share/a.damocles-artifact', '\\\\?\\C:\\a.damocles-artifact', '\\\\.\\C:\\a.damocles-artifact']) {
      expect(await windows.bundleFile(candidate)).toBe('share');
    }
    for (const candidate of ['\\a.damocles-artifact', 'C:a.damocles-artifact', 'C:\\x\\notes.txt:a.damocles-artifact']) {
      expect(await windows.bundleFile(candidate)).toBe('notPath');
    }
  });
});

describe('tempPathBeside', () => {
  const tempName = (target: string, platform: NodeJS.Platform): string => path.basename(tempPathBeside(target, platform));

  it('names a dotted .part file beside the target, its name part cut so the whole stays within 255 bytes off Windows', () => {
    expect(tempName(path.join(dir, 'a.zip'), 'linux')).toMatch(/^\.a\.zip\.[0-9a-f]{12}\.part$/);
    expect(path.dirname(tempPathBeside(path.join(dir, 'a.zip'), 'linux'))).toBe(dir);
    // two-byte characters, none cut in half
    const name = tempName(path.join(dir, `${'é'.repeat(120)}.html`), 'linux');
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(name).toMatch(/^\.é+\.[0-9a-f]{12}\.part$/);
  });

  it('on Windows counts UTF-16 units and never leaves half of a surrogate pair', () => {
    const name = tempName(path.join(dir, `${'😀'.repeat(126)}.zip`), 'win32');
    expect(name).toMatch(/^\.(?:😀)+\.[0-9a-f]{12}\.part$/u);
    expect(name.length).toBe(255);
    expect(tempName(path.join(dir, `a${'😀'.repeat(126)}.zip`), 'win32').length).toBe(254);
  });
});

describe('upload', () => {
  const wire = (accept = true): ImportWire & { readonly chunks: Array<[number, number]>; readonly cancelled: string[]; started: number | undefined } => {
    const calls = { chunks: [] as Array<[number, number]>, cancelled: [] as string[], started: undefined as number | undefined };
    return Object.assign(calls, {
      importStart: async (size: number) => {
        calls.started = size;
        return { importId: TRANSFER };
      },
      importChunk: async (_id: string, index: number, bytes: Uint8Array) => {
        calls.chunks.push([index, bytes.byteLength]);
        return accept;
      },
      importCancel: async (id: string) => {
        calls.cancelled.push(id);
      },
    });
  };

  it('sends the checked file in sequential chunks of BUNDLE_CHUNK_BYTES, the last one the rest', async () => {
    const file = path.join(dir, 'big.damocles-artifact');
    await fs.writeFile(file, new Uint8Array(BUNDLE_CHUNK_BYTES + 5).fill(7));
    const checked = (await transfer.bundleFile(file)) as BundleFile;
    const calls = wire();
    expect(await transfer.upload(checked, calls)).toEqual({ importId: TRANSFER });
    expect(calls.started).toBe(BUNDLE_CHUNK_BYTES + 5);
    expect(calls.chunks).toEqual([[0, BUNDLE_CHUNK_BYTES], [1, 5]]);
  });

  it('passes core\'s refusal of the size on, and stops at the first chunk core drops', async () => {
    const file = path.join(dir, 'a.damocles-artifact');
    await fs.writeFile(file, new Uint8Array(BUNDLE_CHUNK_BYTES * 2 + 1));
    const checked = (await transfer.bundleFile(file)) as BundleFile;
    const refused = { refused: { message: 'too big' } };
    expect(await transfer.upload(checked, { ...wire(), importStart: async () => refused })).toEqual(refused);
    const dropping = wire(false);
    expect(await transfer.upload(checked, dropping)).toEqual({ dropped: true });
    expect(dropping.chunks).toEqual([[0, BUNDLE_CHUNK_BYTES]]);
  });

  it('refuses a file swapped for another after the check, reading nothing of it', async () => {
    const file = path.join(dir, 'a.damocles-artifact');
    await fs.writeFile(file, 'first');
    const checked = (await transfer.bundleFile(file)) as BundleFile;
    await fs.writeFile(path.join(dir, 'other'), 'second');
    await fs.rm(file);
    await fs.rename(path.join(dir, 'other'), file);
    const calls = wire();
    await expect(transfer.upload(checked, calls)).rejects.toThrow(/changed after it was checked/);
    expect(calls.started).toBeUndefined();
  });
});

describe('saveExport', () => {
  it('pulls every chunk into a temp file beside the target, renames it there only once complete, and ends the export', async () => {
    const bytes = new Uint8Array(BUNDLE_CHUNK_BYTES + 3).fill(9);
    const target = path.join(dir, 'release.damocles-artifact');
    const wire = exportOf(bytes);
    const seen: string[][] = [];
    const chunk = wire.chunk;
    await transfer.saveExport({ transferId: TRANSFER, size: bytes.byteLength }, MAX_BUNDLE_BYTES, { ...wire, chunk: async (id, index) => {
      seen.push(await files());
      return chunk(id, index);
    } }, target);
    // the target appears only at the rename; meanwhile a dotted .part file sits beside it
    expect(seen[1]).toEqual([expect.stringMatching(/^\.release\.damocles-artifact\.[0-9a-f]{12}\.part$/)]);
    expect(await files()).toEqual(['release.damocles-artifact']);
    expect((await fs.readFile(target)).byteLength).toBe(bytes.byteLength);
    expect(wire.ended).toEqual([TRANSFER]);
  });

  it('ends the export and leaves the target as it was when a chunk never comes', async () => {
    const target = path.join(dir, 'release.damocles-artifact');
    await fs.writeFile(target, 'kept');
    const wire = exportOf(new Uint8Array(BUNDLE_CHUNK_BYTES * 2), 1);
    await expect(transfer.saveExport({ transferId: TRANSFER, size: BUNDLE_CHUNK_BYTES * 2 }, MAX_BUNDLE_BYTES, wire, target)).rejects.toThrow(/before its chunk 2 of 2/);
    expect(await fs.readFile(target, 'utf8')).toBe('kept');
    expect(await files()).toEqual(['release.damocles-artifact']);
    expect(wire.ended).toEqual([TRANSFER]);
  });

  it('refuses a size outside the bound or a chunk of the wrong size from core, ending the export and writing nothing', async () => {
    const target = path.join(dir, 'page.html');
    const big = exportOf(new Uint8Array(10));
    await expect(transfer.saveExport({ transferId: TRANSFER, size: 33 }, 32, big, target)).rejects.toThrow(/outside 1 to 32/);
    expect(big.asked).toEqual([]);
    expect(big.ended).toEqual([TRANSFER]);
    const short = exportOf(new Uint8Array(10));
    await expect(transfer.saveExport({ transferId: TRANSFER, size: 12 }, 32, short, target)).rejects.toThrow(/wrong size/);
    expect(short.ended).toEqual([TRANSFER]);
    expect(await files()).toEqual([]);
    await expect(transfer.saveExport({ transferId: '../x', size: 1 }, 32, exportOf(new Uint8Array(1)), target)).rejects.toThrow(/malformed id/);
  });

  it('saves a file whose name is at the file system bound, its temp name cut to fit beside it', async () => {
    const target = path.join(dir, `${'a'.repeat(255 - '.damocles-artifact'.length)}.damocles-artifact`);
    await transfer.saveBytes(target, new Uint8Array([1]));
    expect(await files()).toEqual([path.basename(target)]);
  });

  it.runIf(process.platform === 'win32')('retries the rename while another process holds the target open', async () => {
    const target = path.join(dir, 'page.pdf');
    await fs.writeFile(target, 'old');
    const rename = fs.rename;
    const held = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })).mockImplementation(rename);
    try {
      await transfer.saveBytes(target, new TextEncoder().encode('new'));
      expect(held).toHaveBeenCalledTimes(2);
    } finally {
      held.mockRestore();
    }
    expect(await fs.readFile(target, 'utf8')).toBe('new');
    expect(await files()).toEqual(['page.pdf']);
  });

  it('stops pulling once its signal aborts, ending the export, removing the temp file and leaving the target as it was', async () => {
    const target = path.join(dir, 'shop-v3-html.zip');
    await fs.writeFile(target, 'kept');
    const controller = new AbortController();
    const wire = exportOf(new Uint8Array(BUNDLE_CHUNK_BYTES * 3));
    const chunk = wire.chunk;
    const save = transfer.saveExport({ transferId: TRANSFER, size: BUNDLE_CHUNK_BYTES * 3 }, MAX_BUNDLE_BYTES, { ...wire, chunk: async (id, index) => {
      if (index === 1) controller.abort();
      return chunk(id, index);
    } }, target, controller.signal);
    await expect(save).rejects.toThrow(/aborted/);
    expect(wire.asked).toEqual([0, 1]);
    expect(wire.ended).toEqual([TRANSFER]);
    expect(await fs.readFile(target, 'utf8')).toBe('kept');
    expect(await files()).toEqual(['shop-v3-html.zip']);
  });

  it('pulls no chunk and writes nothing for a signal already aborted', async () => {
    const wire = exportOf(new Uint8Array(4));
    const target = path.join(dir, 'page.html');
    await expect(transfer.saveExport({ transferId: TRANSFER, size: 4 }, 32, wire, target, AbortSignal.abort())).rejects.toThrow(/aborted/);
    expect(wire.asked).toEqual([]);
    expect(wire.ended).toEqual([TRANSFER]);
    await expect(transfer.saveBytes(target, new Uint8Array([1]), AbortSignal.abort())).rejects.toThrow(/aborted/);
    expect(await files()).toEqual([]);
  });

  it('writes a stream of chunks the same way, and removes the temp file when the stream fails or its signal aborts', async () => {
    const target = path.join(dir, 'images.zip');
    await transfer.saveStream(target, (async function* () {
      yield new Uint8Array([1, 2]);
      yield new Uint8Array([3]);
    })());
    expect([...(await fs.readFile(target))]).toEqual([1, 2, 3]);
    const failing = transfer.saveStream(path.join(dir, 'failed.zip'), (async function* () {
      yield new Uint8Array([1]);
      throw new Error('the zip failed');
    })());
    await expect(failing).rejects.toThrow('the zip failed');
    const controller = new AbortController();
    const aborted = transfer.saveStream(path.join(dir, 'aborted.zip'), (async function* () {
      yield new Uint8Array([1]);
      controller.abort();
      yield new Uint8Array([2]);
    })(), controller.signal);
    await expect(aborted).rejects.toThrow(/aborted/);
    expect(await files()).toEqual(['images.zip']);
  });

  it('reads an export into memory and writes rendered bytes the same temp-and-rename way', async () => {
    const page = new TextEncoder().encode('<html></html>');
    const wire = exportOf(page);
    expect(await transfer.readExport({ transferId: TRANSFER, size: page.byteLength }, 1024, wire)).toEqual(page);
    expect(wire.ended).toEqual([TRANSFER]);
    const target = path.join(dir, 'page.pdf');
    await transfer.saveBytes(target, new TextEncoder().encode('%PDF-1.7'));
    expect(await fs.readFile(target, 'utf8')).toBe('%PDF-1.7');
    expect(await files()).toEqual(['page.pdf']);
  });
});
