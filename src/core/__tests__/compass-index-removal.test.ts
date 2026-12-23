import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compassIndexRoot, removeCompassIndex } from '../compass-index-removal';

const LINK = process.platform === 'win32' ? 'junction' : 'dir';

let home: string;
let data: string;
let root: string;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compass-index-')));
  // what os.homedir() reads, as the daemon's --home and the e2e launches set it
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  data = path.join(home, '.damocles');
  root = path.join(data, 'compass');
  fs.mkdirSync(data);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

function index(name: string): string {
  const folder = path.join(root, name);
  fs.mkdirSync(folder, { recursive: true });
  for (const file of ['graph.db', 'graph.db-wal', 'graph.db-shm']) fs.writeFileSync(path.join(folder, file), 'x');
  return folder;
}

/** A folder outside the index with a file in a subfolder, which a followed link would delete. */
function outside(): string {
  const folder = path.join(home, 'outside');
  fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'sub', 'kept.txt'), 'kept');
  return folder;
}
const outsideKept = (): string => fs.readFileSync(path.join(home, 'outside', 'sub', 'kept.txt'), 'utf8');

describe('removeCompassIndex', () => {
  it('deletes the index folder of the home folder and nothing beside it', async () => {
    index('0123456789ab');
    index('ba9876543210');
    for (const name of ['compass-notes', 'usage']) {
      fs.mkdirSync(path.join(data, name));
      fs.writeFileSync(path.join(data, name, 'kept.txt'), 'kept');
    }
    expect(compassIndexRoot()).toBe(root);
    await removeCompassIndex();
    expect(fs.readdirSync(data)).toEqual(['compass-notes', 'usage']);
    expect(fs.readdirSync(path.join(data, 'usage'))).toEqual(['kept.txt']);
  });

  it('costs one stat once the folder is gone', async () => {
    const calls = (['lstat', 'stat', 'readdir', 'rmdir', 'unlink', 'rm'] as const).map((name) => vi.spyOn(fs.promises, name));
    await removeCompassIndex();
    expect(calls.map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0, 0, 0, 0]);
    fs.rmSync(data, { recursive: true });
    await expect(removeCompassIndex()).resolves.toBeUndefined();
  });

  it('deletes a link inside the folder and leaves what it leads to', async () => {
    fs.symlinkSync(outside(), path.join(index('0123456789ab'), 'linked'), LINK);
    fs.symlinkSync(path.join(home, 'outside'), path.join(root, 'linked'), LINK);
    await removeCompassIndex();
    expect(fs.existsSync(root)).toBe(false);
    expect(outsideKept()).toBe('kept');
  });

  it('deletes the folder itself as a link and leaves what it leads to', async () => {
    fs.symlinkSync(outside(), root, LINK);
    await removeCompassIndex();
    expect(fs.readdirSync(data)).toEqual([]);
    expect(outsideKept()).toBe('kept');
  });

  it('leaves what cannot be deleted for the next start and deletes the rest', async () => {
    const held = path.join(index('0123456789ab'), 'graph.db');
    index('ba9876543210');
    const unlink = fs.promises.unlink;
    const spy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      if (target === held) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      await unlink(target);
    });
    await expect(removeCompassIndex()).resolves.toBeUndefined();
    expect(fs.readdirSync(root, { recursive: true }).sort()).toEqual(['0123456789ab', path.join('0123456789ab', 'graph.db')]);
    spy.mockRestore();
    await removeCompassIndex();
    expect(fs.existsSync(root)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('leaves an index another connection holds open, and deletes it once closed (win32)', async () => {
    const folder = path.join(root, '0123456789ab');
    fs.mkdirSync(folder, { recursive: true });
    const db = new DatabaseSync(path.join(folder, 'graph.db'));
    try {
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE nodes (id INTEGER); INSERT INTO nodes VALUES (1)');
      await removeCompassIndex();
      expect(fs.existsSync(path.join(folder, 'graph.db'))).toBe(true);
      expect(db.prepare('SELECT id FROM nodes').all()).toEqual([{ id: 1 }]);
    } finally {
      db.close();
    }
    await removeCompassIndex();
    expect(fs.existsSync(root)).toBe(false);
  });
});
