import * as fs from 'node:fs';
import * as path from 'node:path';
import { format } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_STATE_DEPTH, MAX_STATE_KEY_CHARS, STATE_QUOTA_BYTES } from '../../../shared/artifact-page-api';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { withArtifactLock } from '../artifact-meta';
import { artifactFolderOf, STATE_FILE } from '../artifact-paths';
import * as store from '../artifact-state';

const seen = vi.hoisted(() => ({ writes: [] as { file: string; mode: number | undefined }[], logs: [] as string[], outsideReads: 0 }));

vi.mock('../../page-folders/folder-writes', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../page-folders/folder-writes')>();
  return {
    ...real,
    writeTextAtomic: (file: string, text: string | Uint8Array, options?: { readonly mode?: number; readonly createFolder?: boolean }) => {
      seen.writes.push({ file, mode: options?.mode });
      return real.writeTextAtomic(file, text, options);
    },
  };
});
// the next reads answer 'outside', as when the walk's lstat and the open saw different files (a cached lstat on NFS)
vi.mock('../../page-folders/file-read', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../page-folders/file-read')>();
  return {
    ...real,
    readFolderFile: (...args: Parameters<typeof real.readFolderFile>) => {
      if (seen.outsideReads === 0) return real.readFolderFile(...args);
      seen.outsideReads--;
      return Promise.resolve({ kind: 'outside' as const });
    },
  };
});
vi.mock('../../logger', () => ({ log: (...args: unknown[]) => { seen.logs.push(format(...args)); } }));

const ID = '0190a0b1-0000-7000-8000-000000000201.notes';
const FOLDER = artifactFolderOf(ID);
const FILE = path.join(FOLDER, STATE_FILE);
const MiB = 1024 * 1024;

type Store = typeof store;

/** The store as another process sharing this home sees it: its own module state, write lanes included. */
async function otherProcess(): Promise<Store> {
  vi.resetModules();
  return import('../artifact-state');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const open = async (): Promise<void> => undefined;
const stateFileText = (): string | undefined => (fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : undefined);
const bigString = (bytes: number): string => JSON.stringify('x'.repeat(bytes - 2));

beforeEach(async () => {
  await store.flushArtifactStates();
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  fs.mkdirSync(FOLDER, { recursive: true });
  fs.writeFileSync(path.join(FOLDER, 'index.html'), '<title>Notes</title>');
  seen.writes.length = 0;
  seen.logs.length = 0;
  seen.outsideReads = 0;
});
afterEach(() => store.flushArtifactStates());

describe('artifact saved state', () => {
  it('writes once, 100 ms after the last change, through a temp file and a rename', async () => {
    await store.artifactStateSet(ID, 'a', '1', open);
    await sleep(40);
    await store.artifactStateSet(ID, 'b', '{"x":[true,null]}', open);
    await sleep(60);
    expect(stateFileText()).toBeUndefined();
    expect(await store.artifactStateGet(ID, 'a', open)).toEqual({ json: '1' });
    await vi.waitFor(() => expect(stateFileText()).toBe('{\n  "a": 1,\n  "b": {"x":[true,null]}\n}\n'));
    expect(seen.writes).toEqual([{ file: FILE, mode: 0o600 }]);
    expect(fs.readdirSync(FOLDER).sort()).toEqual(['index.html', STATE_FILE]);
  });

  it('answers the size as keys plus JSON text in UTF-8 bytes, and keeps a value as JSON.stringify writes it', async () => {
    expect(await store.artifactStateSet(ID, 'κλειδί', '[ 1 , "é" ]', open)).toEqual({ bytes: 12 + 8 });
    expect(await store.artifactStateGet(ID, 'κλειδί', open)).toEqual({ json: '[1,"é"]' });
    expect(await store.artifactStateKeys(ID, open)).toEqual({ keys: ['κλειδί'], bytes: 20 });
    expect(await store.artifactStateRemove(ID, 'κλειδί', open)).toEqual({ bytes: 0 });
    expect(await store.artifactStateGet(ID, 'κλειδί', open)).toBeUndefined();
  });

  it('keeps a 4 MiB value in an empty state, and refuses a set past the quota leaving state.json byte for byte', async () => {
    const big = bigString(4 * MiB);
    expect(await store.artifactStateSet(ID, 'big', big, open)).toEqual({ bytes: 3 + 4 * MiB });
    await store.flushArtifactStates();
    const before = fs.readFileSync(FILE);
    seen.writes.length = 0;
    expect(await store.artifactStateSet(ID, 'more', bigString(MiB), open)).toBe('quotaExceeded');
    expect(await store.artifactStateSet(ID, 'alone', bigString(STATE_QUOTA_BYTES), open)).toBe('quotaExceeded');
    await store.flushArtifactStates();
    expect(seen.writes).toEqual([]);
    expect(fs.readFileSync(FILE).equals(before)).toBe(true);
    expect(await store.artifactStateKeys(ID, open)).toEqual({ keys: ['big'], bytes: 3 + 4 * MiB });
    // a key's new value counts in place of its old one
    expect(await store.artifactStateSet(ID, 'big', bigString(STATE_QUOTA_BYTES - 3), open)).toEqual({ bytes: STATE_QUOTA_BYTES });
  });

  it('refuses a key that is empty, too long or holds a control character, and a value nested past the limit or not JSON', async () => {
    for (const key of ['', 'k'.repeat(MAX_STATE_KEY_CHARS + 1), 'a\u0000b', 'a\u007fb', 'a\u0085b']) {
      await expect(store.artifactStateSet(ID, key, '1', open)).rejects.toThrow('Not a saved state key');
    }
    expect(await store.artifactStateSet(ID, 'k'.repeat(MAX_STATE_KEY_CHARS), '1', open)).toEqual({ bytes: MAX_STATE_KEY_CHARS + 1 });
    const nested = (depth: number): string => `${'['.repeat(depth)}${']'.repeat(depth)}`;
    expect(await store.artifactStateSet(ID, 'deep', nested(MAX_STATE_DEPTH), open)).toEqual({ bytes: MAX_STATE_KEY_CHARS + 1 + 4 + 2 * MAX_STATE_DEPTH });
    await expect(store.artifactStateSet(ID, 'deeper', nested(MAX_STATE_DEPTH + 1), open)).rejects.toThrow('nests more than');
    await expect(store.artifactStateSet(ID, 'secret', '{"pin": 12', open)).rejects.toThrow(/^A saved state value is not JSON text$/);
  });

  it('moves a corrupt state.json aside, logs only its path and id, and starts empty', async () => {
    for (const corrupt of ['{"secret-value": ', '[1,2]', '{"a\\u0001": 1}', `{"a": ${'['.repeat(MAX_STATE_DEPTH + 1)}${']'.repeat(MAX_STATE_DEPTH + 1)}}`]) {
      for (const name of fs.readdirSync(FOLDER)) if (name !== 'index.html') fs.rmSync(path.join(FOLDER, name));
      seen.logs.length = 0;
      fs.writeFileSync(FILE, corrupt);
      const fresh = await otherProcess();
      expect(await fresh.artifactStateKeys(ID, open)).toEqual({ keys: [], bytes: 0 });
      const aside = fs.readdirSync(FOLDER).filter((name) => /^state\.corrupt-\d+\.json$/.test(name));
      expect(aside).toHaveLength(1);
      expect(fs.readFileSync(path.join(FOLDER, aside[0]!), 'utf8')).toBe(corrupt);
      expect(fs.existsSync(FILE)).toBe(false);
      expect(seen.logs).toHaveLength(1);
      expect(seen.logs[0]).toContain(ID);
      expect(seen.logs[0]).toContain(aside[0]);
      expect(seen.logs[0]).not.toContain('secret');
    }
  });

  it('reads the state back after a restart', async () => {
    await store.artifactStateSet(ID, 'done', 'true', open);
    await store.artifactStateSet(ID, 'list', '["a","b"]', open);
    await store.flushArtifactStates();
    const restarted = await otherProcess();
    expect(await restarted.artifactStateKeys(ID, open)).toEqual({ keys: ['done', 'list'], bytes: 4 + 4 + 4 + 9 });
    expect(await restarted.artifactStateGet(ID, 'done', open)).toEqual({ json: 'true' });
  });

  it('writes a pending change at once when flushed, as core shuts down', async () => {
    await store.artifactStateSet(ID, 'a', '1', open);
    await store.flushArtifactStates();
    expect(stateFileText()).toBe('{\n  "a": 1\n}\n');
  });

  it('clears every key, a pending one included', async () => {
    await store.artifactStateSet(ID, 'a', '1', open);
    await store.flushArtifactStates();
    await store.artifactStateSet(ID, 'b', '2', open);
    expect(await store.artifactStateClear(ID, open)).toEqual({ bytes: 0 });
    await store.flushArtifactStates();
    expect(stateFileText()).toBe('{}\n');
  });

  it('never brings back a removed artifact\'s folder', async () => {
    fs.rmSync(FOLDER, { recursive: true });
    await expect(store.artifactStateSet(ID, 'a', '1', open)).rejects.toThrow(`Artifact ${ID} has no index.html`);
    expect(await store.artifactStateKeys(ID, open)).toEqual({ keys: [], bytes: 0 });
    expect(fs.existsSync(FOLDER)).toBe(false);
  });

  it('never brings back the folder of an artifact removed after a set\'s check passed', async () => {
    let removeNow!: () => void;
    const removed = new Promise<void>((resolve) => {
      removeNow = resolve;
    });
    // a delete already holding the artifact's lock when the set queues behind it
    const deleting = withArtifactLock(FOLDER, async () => {
      await removed;
      fs.rmSync(FOLDER, { recursive: true });
    });
    const set = store.artifactStateSet(ID, 'a', '1', open);
    await sleep(50);
    removeNow();
    await deleting;
    await set;
    await store.flushArtifactStates();
    expect(fs.existsSync(FOLDER)).toBe(false);
  });

  it('lets two processes setting at once never pass the quota together', async () => {
    const other = await otherProcess();
    const answers = await Promise.all([store.artifactStateSet(ID, 'mine', bigString(3 * MiB), open), other.artifactStateSet(ID, 'theirs', bigString(3 * MiB), open)]);
    await Promise.all([store.flushArtifactStates(), other.flushArtifactStates()]);
    expect(answers.filter((answer) => answer === 'quotaExceeded')).toHaveLength(1);
    const kept = JSON.parse(stateFileText()!) as Record<string, unknown>;
    expect(Object.keys(kept)).toEqual([answers[0] === 'quotaExceeded' ? 'theirs' : 'mine']);
  });

  it('keeps both processes\' keys, and the last write of a key wins', async () => {
    const other = await otherProcess();
    await store.artifactStateSet(ID, 'shared', '"first"', open);
    await store.artifactStateSet(ID, 'mine', '1', open);
    await store.flushArtifactStates();
    expect(await other.artifactStateGet(ID, 'shared', open)).toEqual({ json: '"first"' });
    await other.artifactStateSet(ID, 'shared', '"second"', open);
    await other.artifactStateSet(ID, 'theirs', '2', open);
    await other.flushArtifactStates();
    expect(await store.artifactStateGet(ID, 'shared', open)).toEqual({ json: '"second"' });
    await store.artifactStateSet(ID, 'later', '3', open);
    await store.flushArtifactStates();
    expect(JSON.parse(stateFileText()!)).toEqual({ shared: 'second', mine: 1, theirs: 2, later: 3 });
  });

  it('applies one artifact\'s calls in the order they arrive, its access check included', async () => {
    await store.artifactStateSet(ID, 'n', '1', open);
    const set = store.artifactStateSet(ID, 'n', '2', open);
    expect(await store.artifactStateGet(ID, 'n', open)).toEqual({ json: '2' });
    await set;
    const slowCheck = (): Promise<void> => sleep(30);
    await Promise.all([store.artifactStateSet(ID, 'n', '3', slowCheck), store.artifactStateSet(ID, 'n', '4', open)]);
    expect(await store.artifactStateGet(ID, 'n', open)).toEqual({ json: '4' });
    const [, cleared] = await Promise.all([store.artifactStateSet(ID, 'late', '5', slowCheck), store.artifactStateClear(ID, open)]);
    expect(cleared).toEqual({ bytes: 0 });
    await store.flushArtifactStates();
    expect(stateFileText()).toBe('{}\n');
    await expect(store.artifactStateGet(ID, 'n', async () => { throw new Error('The chat may not open it'); })).rejects.toThrow('may not open');
  });

  it('answers the whole state in one snapshot, a pending write included, in call order and after the access check', async () => {
    await store.artifactStateSet(ID, 'a', '1', open);
    await store.flushArtifactStates();
    await store.artifactStateSet(ID, 'b', '{"x":[true]}', open);
    const removed = store.artifactStateRemove(ID, 'a', open);
    expect(await store.artifactStateSnapshot(ID, open)).toEqual([['b', '{"x":[true]}']]);
    await removed;
    expect(stateFileText()).toBe('{\n  "a": 1\n}\n');
    await expect(store.artifactStateSnapshot(ID, async () => { throw new Error('The chat may not open it'); })).rejects.toThrow('may not open');
  });

  it('peeks at the size while another holds the artifact\'s lock, never waiting for it or for a change queued behind it', async () => {
    fs.writeFileSync(FILE, '{"a": 1, "bb": [2]}');
    const order: string[] = [];
    let peeked!: Promise<number>;
    let set!: Promise<unknown>;
    // an export, a version restore or another process holding the lock for long
    await withArtifactLock(FOLDER, async () => {
      set = store.artifactStateSet(ID, 'c', '3', open);
      // the set's hold is then waiting for the lock, unsettled
      await sleep(50);
      peeked = store.peekArtifactStateBytes(ID).finally(() => order.push('peeked'));
      await Promise.race([peeked, sleep(500)]);
      order.push('released');
    });
    expect(await peeked).toBe(2 + 5);
    expect(order).toEqual(['peeked', 'released']);
    await set;
    expect(await store.peekArtifactStateBytes(ID)).toBe(2 + 5 + 2);
  });

  it('peeks at a pending change as a page reads it: an open hold\'s state even after state.json changed outside the lock, until it is written', async () => {
    await store.artifactStateSet(ID, 'a', '1', open);
    expect(await store.peekArtifactStateBytes(ID)).toBe(2);
    // an editor's write while the hold is open, which the hold's write replaces
    fs.writeFileSync(FILE, '{"other": "value"}');
    expect(await store.peekArtifactStateBytes(ID)).toBe(2);
    expect(await store.artifactStateKeys(ID, open)).toEqual({ keys: ['a'], bytes: 2 });
    await store.releaseArtifactState(ID);
    expect(await store.peekArtifactStateBytes(ID)).toBe(2);
    await store.flushArtifactStates();
    expect(stateFileText()).toBe('{\n  "a": 1\n}\n');
    expect(await store.peekArtifactStateBytes(ID)).toBe(2);
  });

  it('peeks at a state.json that is no saved state, or a folder in its place, as 0, leaving it for the page\'s own read to move aside', async () => {
    const corrupt = '{"secret-value": ';
    fs.writeFileSync(FILE, corrupt);
    expect(await store.peekArtifactStateBytes(ID)).toBe(0);
    expect(fs.readdirSync(FOLDER).sort()).toEqual(['index.html', STATE_FILE]);
    expect(stateFileText()).toBe(corrupt);
    expect(seen.logs).toEqual([]);
    expect(await store.artifactStateKeys(ID, open)).toEqual({ keys: [], bytes: 0 });
    expect(fs.existsSync(FILE)).toBe(false);
    for (const name of fs.readdirSync(FOLDER)) if (name !== 'index.html') fs.rmSync(path.join(FOLDER, name));
    fs.mkdirSync(FILE);
    expect(await store.peekArtifactStateBytes(ID)).toBe(0);
    expect(fs.statSync(FILE).isDirectory()).toBe(true);
  });

  it('peeks at no state.json, or no artifact folder, as 0, whatever state it kept', async () => {
    await store.artifactStateSet(ID, 'a', '1', open);
    await store.flushArtifactStates();
    fs.rmSync(FILE);
    expect(await store.peekArtifactStateBytes(ID)).toBe(0);
    fs.rmSync(FOLDER, { recursive: true });
    expect(await store.peekArtifactStateBytes(ID)).toBe(0);
    fs.writeFileSync(FOLDER, 'not a folder');
    expect(await store.peekArtifactStateBytes(ID)).toBe(0);
  });

  it('peeks again once when the read saw another file than the walk, and rejects any other read error', async () => {
    fs.writeFileSync(FILE, '{"kept": true}');
    seen.outsideReads = 1;
    expect(await store.peekArtifactStateBytes(ID)).toBe(8);
    seen.outsideReads = 2;
    await expect(store.peekArtifactStateBytes(ID)).rejects.toThrow(`The state.json of artifact ${ID} changed while it was read`);
    const lstat = fs.promises.lstat;
    const denied = vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => (target === FILE
      ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
      : (lstat as (...args: unknown[]) => Promise<unknown>)(target, ...rest))) as never);
    try {
      await expect(store.peekArtifactStateBytes(ID)).rejects.toThrow('EACCES');
    } finally {
      denied.mockRestore();
    }
    expect(fs.readdirSync(FOLDER).sort()).toEqual(['index.html', STATE_FILE]);
  });

  it('gives an export, under the lock, the state a page reads: a pending change once let go, and nothing while it holds none', async () => {
    const exported = (): Promise<unknown> => withArtifactLock(FOLDER, () => store.exportedState(ID));
    expect(await exported()).toBeUndefined();
    await store.artifactStateSet(ID, 'a', '1', open);
    await store.artifactStateSet(ID, 'b', '[true]', open);
    await store.releaseArtifactState(ID);
    expect(await exported()).toEqual([['a', '1'], ['b', '[true]']]);
    expect(stateFileText()).toBe('{\n  "a": 1,\n  "b": [true]\n}\n');
    await store.artifactStateClear(ID, open);
    await store.releaseArtifactState(ID);
    expect(await exported()).toBeUndefined();
    expect(stateFileText()).toBe('{}\n');
  });

  it('gives an export nothing of a state.json that is no saved state, moving it aside and logging it as a page\'s read does', async () => {
    const corrupt = '{"secret-value": ';
    fs.writeFileSync(FILE, corrupt);
    expect(await withArtifactLock(FOLDER, () => store.exportedState(ID))).toBeUndefined();
    const aside = fs.readdirSync(FOLDER).filter((name) => /^state\.corrupt-\d+\.json$/.test(name));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(FOLDER, aside[0]!), 'utf8')).toBe(corrupt);
    expect(fs.existsSync(FILE)).toBe(false);
    expect(seen.logs).toEqual([expect.stringContaining(aside[0]!)]);
    expect(seen.logs[0]).toContain(ID);
    // the page then reads that same empty state from the kept copy, with nothing more to move or log
    expect(await store.artifactStateKeys(ID, open)).toEqual({ keys: [], bytes: 0 });
    expect(seen.logs).toHaveLength(1);
  });

  it('drops a pending change of an artifact removed before it was written', async () => {
    await store.artifactStateSet(ID, 'a', '1', open);
    fs.rmSync(FOLDER, { recursive: true });
    await store.flushArtifactStates();
    expect(fs.existsSync(FOLDER)).toBe(false);
    expect(seen.logs.join('\n')).toContain(`artifact ${ID} was removed`);
  });

  it('moves aside a folder where state.json should be, and writes after it', async () => {
    fs.mkdirSync(FILE);
    expect(await (await otherProcess()).artifactStateKeys(ID, open)).toEqual({ keys: [], bytes: 0 });
    expect(fs.readdirSync(FOLDER).some((name) => /^state\.corrupt-\d+\.json$/.test(name))).toBe(true);
    await store.artifactStateSet(ID, 'a', '1', open);
    await store.flushArtifactStates();
    expect(stateFileText()).toBe('{\n  "a": 1\n}\n');
  });

  it('reads again once, never moving it aside, when the read saw another file than the walk', async () => {
    fs.writeFileSync(FILE, '{"kept": true}');
    seen.outsideReads = 1;
    expect(await (await otherProcess()).artifactStateKeys(ID, open)).toEqual({ keys: ['kept'], bytes: 8 });
    seen.outsideReads = 2;
    await expect((await otherProcess()).artifactStateSet(ID, 'a', '1', open)).rejects.toThrow(`The state.json of artifact ${ID} changed while it was read`);
    expect(fs.readdirSync(FOLDER).sort()).toEqual(['index.html', STATE_FILE]);
  });
});
