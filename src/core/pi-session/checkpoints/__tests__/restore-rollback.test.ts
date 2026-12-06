import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const fault = vi.hoisted(() => ({
  failApply: false,
  failRollback: false,
  applied: 0,
  beforeTarget: null as null | (() => void),
  afterApply: null as null | (() => void),
}));

// Lets the forward `read-tree -u -m` apply the target fully, then fails it, so the restore takes its rollback path from a work
// tree the target already rewrote; the next `read-tree -u -m` is the rollback's. `beforeTarget` runs once the stage is done,
// before the restore reads its target.
vi.mock('../exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../exec')>();
  return {
    ...actual,
    exec: async (...args: Parameters<typeof actual.exec>) => {
      const argv = args[1];
      const readTree = argv.includes('read-tree');
      if (readTree && !argv.includes('-u') && fault.beforeTarget) {
        const hook = fault.beforeTarget;
        fault.beforeTarget = null;
        hook();
      }
      const result = await actual.exec(...args);
      if (readTree && argv.includes('-m') && argv.includes('-u')) {
        if (fault.failApply) {
          fault.failApply = false;
          fault.applied++;
          fault.afterApply?.();
          throw new Error('injected failure after applying the target');
        }
        if (fault.failRollback) throw new Error('injected rollback failure');
      }
      return result;
    },
  };
});

import { AutoCheckpointProducer } from '../auto-checkpoint';
import { RepoManager } from '../repo-manager';
import { CHECKPOINT_EXCLUDE_SET, type CheckpointEntry, type CheckpointEntryV2 } from '../types';
import { folderIdFor, getFolderRepoDir, getGitDir, getIndexPath, getRepoDir } from '../resolver';
import { holdAgainstChange } from './fixtures/hold-file';

const MB = 1024 * 1024;
const CASELESS = process.platform === 'win32' || process.platform === 'darwin';
let root: string;
let cwd: string;

function write(rel: string, content: string | Buffer): void {
  const full = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** `write` with the file's times a minute back, so the index entry a snapshot makes of it is not racily clean and git never reads it again. */
function writeSettled(rel: string, content: string): void {
  write(rel, content);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(cwd, rel), past, past);
}

function read(rel: string): string {
  return fs.readFileSync(path.join(cwd, rel), 'utf8');
}

/** A link at `rel` to the folder `target`: a junction on Windows, a symbolic link elsewhere. */
function linkFolder(target: string, rel: string): void {
  fs.symlinkSync(target, path.join(cwd, rel), process.platform === 'win32' ? 'junction' : 'dir');
}

/** Removes the link `linkFolder` made, never what it leads to, when it is still there. */
function unlinkFolder(rel: string): void {
  if (!fs.lstatSync(path.join(cwd, rel), { throwIfNoEntry: false })?.isSymbolicLink()) return;
  if (process.platform === 'win32') fs.rmdirSync(path.join(cwd, rel));
  else fs.unlinkSync(path.join(cwd, rel));
}

function sessionFile(): string {
  const file = path.join(root, 's.jsonl');
  if (!fs.existsSync(file)) fs.writeFileSync(file, '');
  return file;
}

async function turnOf(p: AutoCheckpointProducer, userEntryId: string): Promise<CheckpointEntry> {
  const started = await p.turnStart({ userEntryId, prompt: userEntryId });
  if (!started.ok) throw new Error(started.message);
  const finalized = await p.finalizeRun();
  if (!finalized.ok || finalized.record.kind !== 'checkpoint') throw new Error(`no entry: ${JSON.stringify(finalized)}`);
  return finalized.record;
}

function producer(sessionFile: string): AutoCheckpointProducer {
  return new AutoCheckpointProducer({
    sessionId: 'session-a',
    sessionFile,
    cwd,
    maxFileSizeBytes: () => MB,
    createTurnId: () => 'turn',
    now: () => new Date(),
  });
}

beforeEach(async () => {
  fault.failApply = false;
  fault.failRollback = false;
  fault.applied = 0;
  fault.beforeTarget = null;
  fault.afterApply = null;
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cp-rollback-'));
  cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
});

afterEach(async () => {
  await fs.promises.rm(getFolderRepoDir(folderIdFor(cwd)), { recursive: true, force: true });
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('restore rollback (real git, injected apply failure)', { timeout: 60_000 }, () => {
  it('folder repo: rolls every unprotected file back and never touches a protected one', async () => {
    write('notes.txt', 'v1\n');
    write('grow.dat', 'small\n');
    const sessionFile = path.join(root, 's.jsonl');
    fs.writeFileSync(sessionFile, '');
    const p = producer(sessionFile);
    await p.turnStart({ userEntryId: 'u1', prompt: 'p' });
    const finalized = await p.finalizeRun();
    if (!finalized.ok || finalized.record.kind !== 'checkpoint') throw new Error('no entry');

    write('notes.txt', 'v2\n');
    write('created.txt', 'later\n');
    write('clip.mp4', 'video made later');
    const grown = Buffer.alloc(2 * MB, 3);
    write('grow.dat', grown);

    fault.failApply = true;
    const result = await p.restore(finalized.record);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('injected failure') });
    expect(fault.applied).toBe(1);
    expect(result).not.toHaveProperty('rollbackError');
    expect(read('notes.txt')).toBe('v2\n');
    expect(read('created.txt')).toBe('later\n');
    expect(read('clip.mp4')).toBe('video made later');
    expect(fs.readFileSync(path.join(cwd, 'grow.dat')).equals(grown)).toBe(true);
  });

  it('folder repo: when the apply and its rollback both fail, the result keeps the pre-rewind snapshot, and an undo restores it', async () => {
    write('notes.txt', 'v1\n');
    const sessionFile = path.join(root, 's.jsonl');
    fs.writeFileSync(sessionFile, '');
    const p = producer(sessionFile);
    await p.turnStart({ userEntryId: 'u1', prompt: 'p' });
    const finalized = await p.finalizeRun();
    if (!finalized.ok || finalized.record.kind !== 'checkpoint') throw new Error('no entry');
    write('notes.txt', 'v2, the work the rewind must not lose\n');
    write('created.txt', 'later\n');

    fault.failApply = true;
    fault.failRollback = true;
    const result = await p.restore(finalized.record);
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed', error: expect.stringContaining('injected failure'), rollbackError: expect.stringContaining('injected rollback failure') });
    if (result.ok || result.reason !== 'checkout-failed') throw new Error('expected checkout-failed');
    const gitDir = getGitDir(getFolderRepoDir(folderIdFor(cwd)));
    const refName = `refs/damocles/sessions/session-a/_rewinds/${result.preRewind.id}/snapshot`;
    expect(execFileSync('git', [`--git-dir=${gitDir}`, 'rev-parse', refName]).toString().trim()).toBe(result.preRewind.commit);

    fault.failApply = false;
    fault.failRollback = false;
    expect(await p.restorePreRewind(result.preRewind)).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v2, the work the rewind must not lose\n');
    expect(read('created.txt')).toBe('later\n');
  });

  it('folder repo: an apply that really fails after writing some files is rolled back whole', async (ctx) => {
    if (process.platform !== 'win32' && process.getuid?.() === 0) ctx.skip('root writes into a read-only folder');
    write('a.txt', 'v1\n');
    write('held/b.txt', 'v1\n');
    const sessionFile = path.join(root, 's.jsonl');
    fs.writeFileSync(sessionFile, '');
    const p = producer(sessionFile);
    await p.turnStart({ userEntryId: 'u1', prompt: 'p' });
    const finalized = await p.finalizeRun();
    if (!finalized.ok || finalized.record.kind !== 'checkpoint') throw new Error(`no entry: ${JSON.stringify(finalized)}`);
    write('a.txt', 'v2\n');
    write('held/b.txt', 'v2\n');

    const release = await holdAgainstChange(path.join(cwd, 'held', 'b.txt'));
    let result;
    try {
      result = await p.restore(finalized.record);
    } finally {
      await release();
    }
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect((result as { rollbackError?: string }).rollbackError).toBeUndefined();
    expect(read('a.txt')).toBe('v2\n');
    expect(read('held/b.txt')).toBe('v2\n');
  });

  it.runIf(CASELESS)('folder repo: a failed apply across a case-only rename keeps the file', async (ctx) => {
    if (process.platform !== 'win32' && process.getuid?.() === 0) ctx.skip('root writes into a read-only folder');
    write('README.md', 'v1\n');
    write('held/z.txt', 'z1\n');
    const p = producer(sessionFile());
    const first = await turnOf(p, 'u1');
    fs.renameSync(path.join(cwd, 'README.md'), path.join(cwd, 'Readme.md'));
    writeSettled('held/z.txt', 'z2\n');
    await turnOf(p, 'u2');

    const release = await holdAgainstChange(path.join(cwd, 'held', 'z.txt'), 'None');
    let result;
    try {
      result = await p.restore(first);
    } finally {
      await release();
    }
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(result).not.toHaveProperty('rollbackError');
    const names = fs.readdirSync(cwd).filter((name) => name.toLowerCase() === 'readme.md');
    expect(names).toHaveLength(1);
    expect(read(names[0]!)).toBe('v1\n');
    expect(read('held/z.txt')).toBe('z2\n');
  });

  it('folder repo: a failed apply that put a file where a folder stood puts the folder back', async (ctx) => {
    if (process.platform !== 'win32' && process.getuid?.() === 0) ctx.skip('root writes into a read-only folder');
    write('x', 'a file once\n');
    write('held/z.txt', 'z1\n');
    const p = producer(sessionFile());
    const first = await turnOf(p, 'u1');
    fs.rmSync(path.join(cwd, 'x'));
    write('x/a', 'a\n');
    writeSettled('held/z.txt', 'z2\n');
    await turnOf(p, 'u2');

    const release = await holdAgainstChange(path.join(cwd, 'held', 'z.txt'), 'None');
    let result;
    try {
      result = await p.restore(first);
    } finally {
      await release();
    }
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(result).not.toHaveProperty('rollbackError');
    expect(read('x/a')).toBe('a\n');
    expect(read('held/z.txt')).toBe('z2\n');
  });

  it('folder repo: an indexed file replaced by a link to a folder after the stage is never written through', async () => {
    write('f', 'v1\n');
    write('a.txt', 'v1\n');
    const p = producer(sessionFile());
    const first = await turnOf(p, 'u1');
    write('f', 'v2\n');
    write('a.txt', 'v2\n');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n');

    fault.beforeTarget = () => {
      fs.rmSync(path.join(cwd, 'f'));
      linkFolder(outside, 'f');
    };
    fault.failApply = true;
    const result = await p.restore(first);
    unlinkFolder('f');
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(read('a.txt')).toBe('v2\n');
  });

  it('folder repo: the rollback leaves a path a link replaced during the apply, and every path the apply did not write', async () => {
    write('a.txt', 'v1\n');
    write('b.txt', 'v1\n');
    write('same.txt', 'same\n');
    const p = producer(sessionFile());
    const first = await turnOf(p, 'u1');
    write('a.txt', 'v2\n');
    write('b.txt', 'v2\n');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n');

    fault.failApply = true;
    fault.afterApply = () => {
      fs.rmSync(path.join(cwd, 'a.txt'));
      linkFolder(outside, 'a.txt');
      write('same.txt', 'an edit made while the restore ran\n');
    };
    const result = await p.restore(first);
    unlinkFolder('a.txt');
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed', rollbackError: expect.stringContaining('a.txt') });
    expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
    expect(read('b.txt')).toBe('v2\n');
    expect(read('same.txt')).toBe('an edit made while the restore ran\n');
  });

  it.runIf(process.platform === 'win32')('folder repo: a link of an older snapshot, which Windows writes as a file, is rolled back', async () => {
    write('ln', 'a file now\n');
    write('a.txt', 'v1\n');
    const p = producer(sessionFile());
    const first = await turnOf(p, 'u1');
    const gitDir = getGitDir(getFolderRepoDir(folderIdFor(cwd)));
    const env = { ...process.env, GIT_INDEX_FILE: path.join(root, 'older-index'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const git = (args: string[], input?: string): string => execFileSync('git', [`--git-dir=${gitDir}`, ...args], { env, input }).toString().trim();
    git(['read-tree', first.beforeCommit]);
    git(['update-index', '--add', '--cacheinfo', `120000,${git(['hash-object', '-w', '--stdin'], 'a.txt')},ln`]);
    const older = git(['commit-tree', git(['write-tree']), '-m', 'an older snapshot holding a link']);

    fault.failApply = true;
    const result = await p.restore({ ...first, beforeCommit: older });
    expect(fault.applied).toBe(1);
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(result).not.toHaveProperty('rollbackError');
    expect(read('ln')).toBe('a file now\n');
  });

  it('legacy per-session repo: a tracked file grown over the cap survives the rollback, and the repo excludes are unchanged', async () => {
    const sessionFile = path.join(root, 'sessions', '2026-01-01_legacy.jsonl');
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const repoDir = getRepoDir(sessionFile);
    const legacy = new RepoManager(getGitDir(repoDir), getIndexPath(repoDir), cwd);
    await legacy.ensureReady(CHECKPOINT_EXCLUDE_SET);
    write('notes.txt', 'v1\n');
    write('grow.dat', 'small\n');
    const before = await legacy.checkpoint('u1');
    const exclude = fs.readFileSync(path.join(getGitDir(repoDir), 'info', 'exclude'), 'utf8');
    const entry: CheckpointEntryV2 = {
      v: 2, kind: 'checkpoint', turnId: 't', userEntryId: 'u1', beforeCommit: before, afterCommit: before,
      prompt: 'p', fileCount: 0, fileChanges: [], createdAt: new Date().toISOString(),
    };

    write('notes.txt', 'v2\n');
    const grown = Buffer.alloc(2 * MB, 5);
    write('grow.dat', grown);
    const p = producer(sessionFile);

    fault.failApply = true;
    expect((await p.restore(entry)).ok).toBe(false);
    expect(read('notes.txt')).toBe('v2\n');
    expect(fs.readFileSync(path.join(cwd, 'grow.dat')).equals(grown)).toBe(true);

    fault.failApply = false;
  fault.failRollback = false;
    expect(await p.restore(entry)).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v1\n');
    expect(fs.readFileSync(path.join(cwd, 'grow.dat')).equals(grown)).toBe(true);
    expect(fs.readFileSync(path.join(getGitDir(repoDir), 'info', 'exclude'), 'utf8')).toBe(exclude);
    execFileSync('git', [`--git-dir=${getGitDir(repoDir)}`, 'cat-file', '-e', `${before}^{commit}`]);
  });
});
