import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HotExitStore } from '../hot-exit-store';

let dir: string;
let lines: string[];

beforeEach(() => {
  dir = path.join(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-hot-exit-'))), 'entries');
  lines = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

const store = (): HotExitStore => new HotExitStore(dir, (line) => lines.push(line), 'entries', 60_000);
const isEntry = (name: string): boolean => name.endsWith('.json');
const failure = (code: string): Error => Object.assign(new Error(code), { code });
const temps = (): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')) : []);

describe('the hot exit store', () => {
  it('keeps a failed write pending, so the next flush writes it again, and says whether it landed', async () => {
    const entries = store();
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(failure('EXDEV'));
    entries.changed('a.json', () => 'first');
    expect(await entries.flush('a.json')).toBe(false);
    expect(fs.existsSync(path.join(dir, 'a.json'))).toBe(false);
    expect(await entries.flush('a.json')).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).toBe('first');
    expect(await entries.flush()).toBe(true);
  });

  it('does not write a failed change again once a later change or a removal replaced it', async () => {
    const entries = store();
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(failure('EXDEV'));
    expect(await entries.write('a.json', () => 'old')).toBe(false);
    entries.changed('a.json', () => 'new');
    expect(await entries.flush()).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).toBe('new');
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(failure('EXDEV'));
    expect(await entries.write('a.json', () => 'newer')).toBe(false);
    entries.remove('a.json');
    expect(await entries.flush('a.json')).toBe(true);
    expect(fs.existsSync(path.join(dir, 'a.json'))).toBe(false);
  });

  it('removes its temp file when a write fails after the temp opened', async () => {
    const entries = store();
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(failure('EXDEV'));
    expect(await entries.write('a.json', () => 'text')).toBe(false);
    expect(temps()).toEqual([]);
    expect(lines.some((line) => line.startsWith('[entries] a.json:'))).toBe(true);
  });

  it('reads an entry again while another process holds it', async () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.json'), 'kept');
    const read = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(failure('EBUSY')).mockImplementation(read);
    expect(await store().list(isEntry, 1024)).toEqual([{ name: 'a.json', text: 'kept' }]);
  });

  it('skips an entry it cannot read, logs it, and never writes or removes it that run', async () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.json'), 'the user\'s work');
    fs.writeFileSync(path.join(dir, 'b.json'), 'other');
    const read = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((file: fs.PathLike, options: unknown) => (String(file).endsWith('a.json') ? Promise.reject(failure('EBUSY')) : read(file, options as BufferEncoding))) as typeof fs.promises.readFile);
    const entries = store();
    expect(await entries.list(isEntry, 1024)).toEqual([{ name: 'b.json', text: 'other' }]);
    expect(entries.complete).toBe(false);
    expect(lines.filter((line) => line.includes('a.json'))).toHaveLength(1);
    vi.restoreAllMocks();
    entries.changed('a.json', () => 'replacement');
    expect(await entries.flush('a.json')).toBe(false);
    entries.remove('a.json');
    expect(await entries.flush()).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).toBe('the user\'s work');
    expect(await entries.write('b.json', () => 'changed')).toBe(true);
  });

  it('lists nothing and writes nothing that run when its folder cannot be read', async () => {
    vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(failure('EACCES'));
    const entries = store();
    expect(await entries.list(isEntry, 1024)).toEqual([]);
    expect(entries.complete).toBe(false);
    expect(lines).toHaveLength(1);
    expect(await entries.write('a.json', () => 'text')).toBe(false);
    expect(fs.existsSync(path.join(dir, 'a.json'))).toBe(false);
  });

  it('removes temp files a crash left at listing, and logs and skips one it cannot remove', async () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.json.1.tmp'), '{"torn');
    fs.writeFileSync(path.join(dir, 'b.json.2.tmp'), '{"torn');
    fs.writeFileSync(path.join(dir, 'a.json'), 'whole');
    const rm = fs.promises.rm.bind(fs.promises);
    vi.spyOn(fs.promises, 'rm').mockImplementation((file, options) => (String(file).endsWith('b.json.2.tmp') ? Promise.reject(failure('EPERM')) : rm(file, options)));
    expect(await store().list(isEntry, 1024)).toEqual([{ name: 'a.json', text: 'whole' }]);
    expect(temps()).toEqual(['b.json.2.tmp']);
    expect(lines).toHaveLength(1);
  });

  it('lists an entry that is not a regular file or is past the bound without its text', async () => {
    fs.mkdirSync(path.join(dir, 'folder.json'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'big.json'), 'x'.repeat(2048));
    expect((await store().list(isEntry, 1024)).sort((a, b) => a.name.localeCompare(b.name))).toEqual([{ name: 'big.json', text: undefined }, { name: 'folder.json', text: undefined }]);
  });

  it('reads an entry\'s change not yet written, else its file', async () => {
    const entries = store();
    entries.changed('a.json', () => 'waiting');
    expect(await entries.read('a.json', 1024)).toBe('waiting');
    await entries.flush();
    expect(await entries.read('a.json', 1024)).toBe('waiting');
    expect(await entries.read('none.json', 1024)).toBeUndefined();
  });
});
