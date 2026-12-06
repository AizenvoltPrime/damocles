import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFolderLock } from '../folder-lock';
import { withFolderWrite, writeJsonAtomic, writeTextAtomic } from '../folder-writes';
import { fileHash, folderContentHash, listFolderFiles } from '../folder-files';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});
function tempFolder(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'page-folder-'));
  folders.push(folder);
  return folder;
}

describe('page folder write lanes', () => {
  it('runs one folder\'s writes in call order, whatever the spelling of its path, and lets a failure pass to the next', async () => {
    const folder = tempFolder();
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = withFolderWrite(folder, async () => {
      await held;
      order.push('first');
    });
    const failing = withFolderWrite(`${folder}${path.sep}.`, async () => {
      order.push('failing');
      throw new Error('EPERM');
    });
    const last = withFolderWrite(process.platform === 'win32' ? folder.toUpperCase() : folder, async () => {
      order.push('last');
      return 'done';
    });
    release();
    await first;
    await expect(failing).rejects.toThrow('EPERM');
    expect(await last).toBe('done');
    expect(order).toEqual(['first', 'failing', 'last']);
  });

  it('removes a temp file whose write failed part way', async () => {
    const folder = tempFolder();
    const realWrite = fs.promises.writeFile;
    const failing = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, data) => {
      await realWrite(file, String(data).slice(0, 1));
      throw new Error('ENOSPC');
    });
    try {
      await expect(writeTextAtomic(path.join(folder, 'state.json'), '{}\n')).rejects.toThrow('ENOSPC');
      await expect(writeJsonAtomic(path.join(folder, 'meta.json'), {})).rejects.toThrow('ENOSPC');
    } finally {
      failing.mockRestore();
    }
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it('writes nothing into a folder that is gone when asked not to create it', async () => {
    const folder = path.join(tempFolder(), 'removed');
    await expect(writeTextAtomic(path.join(folder, 'state.json'), '{}\n', { createFolder: false })).rejects.toThrow(/ENOENT/);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('writes text through a rename with the mode asked for, and leaves no temp file', async () => {
    const folder = tempFolder();
    const file = path.join(folder, 'state.json');
    await writeTextAtomic(file, '{}\n', { mode: 0o600 });
    expect(fs.readFileSync(file, 'utf8')).toBe('{}\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(folder)).toEqual(['state.json']);
  });
});

describe('the page folder lock', () => {
  it('serializes the lock: a body runs only after the one before it released', async () => {
    const dir = path.join(tempFolder(), 'contacts');
    const order: string[] = [];
    let release!: () => void;
    const held = withFolderLock(dir, async () => {
      order.push('first in');
      await new Promise<void>((resolve) => { release = resolve; });
      order.push('first out');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = withFolderLock(dir, async () => { order.push('second'); });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await Promise.all([held, second]);
    expect(order).toEqual(['first in', 'first out', 'second']);
  });
});

describe('page folder listing and hashing', () => {
  it('lists regular files sorted with forward slashes, skips temp files, lists a missing folder as empty and refuses past the cap', async () => {
    const folder = tempFolder();
    await writeJsonAtomic(path.join(folder, 'assets', 'b.json'), { b: 1 });
    fs.writeFileSync(path.join(folder, 'index.html'), '<title>A</title>');
    fs.writeFileSync(path.join(folder, 'x.json.1234.tmp'), 'partial');
    expect(await listFolderFiles(folder, 10)).toEqual([{ path: 'assets/b.json', bytes: 13 }, { path: 'index.html', bytes: 16 }]);
    expect(await listFolderFiles(path.join(folder, 'none'), 10)).toEqual([]);
    await expect(listFolderFiles(folder, 1)).rejects.toThrow('more than 1 files');
  });

  it('hashes the content by path and bytes, leaving out the files the caller skips', async () => {
    const folder = tempFolder();
    fs.writeFileSync(path.join(folder, 'index.html'), 'page');
    fs.writeFileSync(path.join(folder, 'meta.json'), '{}');
    const content = await folderContentHash(folder, 10, (relPath) => relPath === 'meta.json');
    fs.writeFileSync(path.join(folder, 'meta.json'), '{"changed":true}');
    expect(await folderContentHash(folder, 10, (relPath) => relPath === 'meta.json')).toBe(content);
    fs.writeFileSync(path.join(folder, 'index.html'), 'page 2');
    expect(await folderContentHash(folder, 10, (relPath) => relPath === 'meta.json')).not.toBe(content);
    expect(await fileHash(path.join(folder, 'index.html'))).toMatch(/^[0-9a-f]{64}$/);
  });
});
