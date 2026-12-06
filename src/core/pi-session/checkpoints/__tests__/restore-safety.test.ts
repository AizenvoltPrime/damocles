import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ControlIndex } from '../../../control-files';
import { AutoCheckpointProducer } from '../auto-checkpoint';
import { PORTABLE_CONFIG, RepoManager } from '../repo-manager';
import { folderIdFor, getFolderRepoDir, getGitDir, getIndexPath } from '../resolver';
import type { CheckpointEntryV3, CheckpointRecord, RestoreResult } from '../types';
import { holdAgainstChange, holdAgainstReading } from './fixtures/hold-file';

const MB = 1024 * 1024;
const CASELESS = process.platform === 'win32' || process.platform === 'darwin';
let root: string;
let cwd: string;
let cap = MB;
let turn = 0;

function producer(): AutoCheckpointProducer {
  const sessionFile = path.join(root, 'session.jsonl');
  if (!fs.existsSync(sessionFile)) fs.writeFileSync(sessionFile, '');
  return new AutoCheckpointProducer({ sessionId: 'session-safety', sessionFile, cwd, maxFileSizeBytes: () => cap, createTurnId: () => `turn-${++turn}`, now: () => new Date() });
}

const gitDir = (): string => getGitDir(getFolderRepoDir(folderIdFor(cwd)));
const repo = (): RepoManager => new RepoManager(gitDir(), getIndexPath(getFolderRepoDir(folderIdFor(cwd))), cwd, { capturesTracked: true });
const treePaths = (commit: string): string[] =>
  execFileSync('git', [`--git-dir=${gitDir()}`, '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', commit]).toString().split('\n').filter(Boolean);

/** `commit` with `extra` files added, as a snapshot taken before a rule that leaves them out now could have held them. */
function withFiles(commit: string, extra: Record<string, string>): string {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, `index-${++turn}`), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (args: string[], input?: string): string => execFileSync('git', [`--git-dir=${gitDir()}`, ...args], { env, input }).toString().trim();
  git(['read-tree', commit]);
  for (const [rel, content] of Object.entries(extra)) git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '--stdin'], content)},${rel}`]);
  return git(['commit-tree', git(['write-tree']), '-m', 'older snapshot']);
}

/** Takes away the right to list `dir`, but not to enter it, until the returned function runs. */
function forbidListing(dir: string): () => void {
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o311);
    return () => fs.chmodSync(dir, 0o755);
  }
  execFileSync('icacls', [dir, '/deny', '*S-1-1-0:(RD)'], { stdio: 'ignore' });
  return () => execFileSync('icacls', [dir, '/remove:d', '*S-1-1-0'], { stdio: 'ignore' });
}

/** A file in the work tree named `<before><a byte or unit no text holds><after>`, removed by the returned function. */
function writeOddName(before: string, after: string): () => void {
  if (process.platform === 'win32') {
    const name = `(Join-Path '${cwd.replace(/'/g, "''")}' ('${before}' + [char]0xD800 + '${after}'))`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[IO.File]::WriteAllText(${name}, 'x')`]);
    return () => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Remove-Item -LiteralPath ${name}`]);
  }
  const at = Buffer.concat([Buffer.from(`${cwd}/${before}`), Buffer.from([0xff]), Buffer.from(after)]);
  fs.writeFileSync(at, 'x');
  return () => fs.rmSync(at);
}

function write(rel: string, content: string | Buffer): void {
  const full = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const read = (rel: string): string => fs.readFileSync(path.join(cwd, rel), 'utf8');

/** Git as the user runs it in `dir`. */
function user(dir: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=u@x', '-c', 'user.name=u', '-c', 'core.autocrlf=false', ...args], { cwd: dir }).toString();
}

/** A repository at `rel` with one commit, and work in it that no commit holds. */
function nestedRepository(rel: string): void {
  const dir = path.join(cwd, rel);
  fs.mkdirSync(dir, { recursive: true });
  user(dir, ['init', '-q']);
  fs.writeFileSync(path.join(dir, 'kept.txt'), 'committed\n');
  user(dir, ['add', 'kept.txt']);
  user(dir, ['commit', '-qm', 'one']);
  fs.writeFileSync(path.join(dir, 'work.txt'), 'uncommitted work\n');
}

async function turnOf(p: AutoCheckpointProducer, userEntryId: string, during: () => void = () => undefined): Promise<CheckpointEntryV3> {
  const started = await p.turnStart({ userEntryId, prompt: userEntryId });
  if (!started.ok) throw new Error(started.message);
  during();
  const finalized = await p.finalizeRun();
  const record: CheckpointRecord | undefined = finalized.ok ? finalized.record : undefined;
  if (!record || record.kind !== 'checkpoint' || record.v !== 3) throw new Error(`expected a v3 checkpoint, got ${JSON.stringify(finalized)}`);
  return record;
}

function restored(result: RestoreResult): void {
  if (!result.ok) throw new Error(`restore failed: ${JSON.stringify(result)}`);
}

beforeEach(() => {
  cap = MB;
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'restore-safety-')));
  cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
});

afterEach(async () => {
  await fs.promises.rm(getFolderRepoDir(folderIdFor(cwd)), { recursive: true, force: true });
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('a nested repository in the way of a restore', { timeout: 120_000 }, () => {
  it('is never deleted where the target holds a file at its path', async () => {
    write('a.txt', '1\n');
    write('sub', 'a file once\n');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    fs.rmSync(path.join(cwd, 'sub'));
    nestedRepository('sub');
    const result = await p.restore(entry);
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(read('sub/work.txt')).toBe('uncommitted work\n');
    expect(fs.existsSync(path.join(cwd, 'sub', '.git', 'HEAD'))).toBe(true);
  });

  it('is never deleted where the target holds a file at a folder above it', async () => {
    write('a.txt', '1\n');
    write('lib', 'a file once\n');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    fs.rmSync(path.join(cwd, 'lib'));
    nestedRepository('lib/inner');
    const result = await p.restore(entry);
    expect(result).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(read('lib/inner/work.txt')).toBe('uncommitted work\n');
  });

  it('whose commit moved on since the target is left as it is, and the rest restored', async () => {
    write('a.txt', '1\n');
    nestedRepository('sub');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('a.txt', '2\n'));
    user(path.join(cwd, 'sub'), ['add', 'work.txt']);
    user(path.join(cwd, 'sub'), ['commit', '-qm', 'two']);
    restored(await p.restore(entry));
    expect(read('a.txt')).toBe('1\n');
    expect(read('sub/work.txt')).toBe('uncommitted work\n');
    expect(user(path.join(cwd, 'sub'), ['log', '--format=%s']).split('\n').filter(Boolean)).toEqual(['two', 'one']);
  });
});

describe('an entry git never takes in a folder a restore would put a file in place of', { timeout: 120_000 }, () => {
  /** A checkpoint holding a file at P, and a later one holding P/f.txt. */
  async function folderOverFile(): Promise<{ p: AutoCheckpointProducer; entry: CheckpointEntryV3 }> {
    write('a.txt', '1\n');
    write('P', 'a file once\n');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    fs.rmSync(path.join(cwd, 'P'));
    write('P/f.txt', 'f\n');
    await turnOf(p, 'u2');
    return { p, entry };
  }

  it('an empty .git there, at any depth, keeps the restore from running', async () => {
    const { p, entry } = await folderOverFile();
    fs.mkdirSync(path.join(cwd, 'P', 'deep', '.git'), { recursive: true });
    expect(await p.restore(entry)).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(fs.existsSync(path.join(cwd, 'P', 'deep', '.git'))).toBe(true);
    expect(read('P/f.txt')).toBe('f\n');
    fs.rmSync(path.join(cwd, 'P', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'P', '.git'));
    expect(await p.restore(entry)).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(fs.existsSync(path.join(cwd, 'P', '.git'))).toBe(true);
  });

  it.runIf(process.platform === 'win32')('a junction named .git there never lets git empty the folder it leads to', async () => {
    const { p, entry } = await folderOverFile();
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n');
    fs.symlinkSync(outside, path.join(cwd, 'P', '.git'), 'junction');
    try {
      expect(await p.restore(entry)).toMatchObject({ ok: false, reason: 'checkout-failed' });
    } finally {
      fs.rmdirSync(path.join(cwd, 'P', '.git'));
    }
    expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
    expect(read('P/f.txt')).toBe('f\n');
  });

  it.runIf(process.platform === 'linux')('a FIFO there keeps the restore from running', async () => {
    const { p, entry } = await folderOverFile();
    execFileSync('mkfifo', [path.join(cwd, 'P', 'pipe')]);
    expect(await p.restore(entry)).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(fs.lstatSync(path.join(cwd, 'P', 'pipe')).isFIFO()).toBe(true);
  });

  it.runIf(!CASELESS)('a .GIT folder there, which git takes for no repository and never enters, keeps the restore from running', async () => {
    const { p, entry } = await folderOverFile();
    write('P/.GIT/x', 'x\n');
    const later = await turnOf(p, 'u3');
    expect(treePaths(later.beforeCommit).sort()).toEqual(['P/f.txt', 'a.txt']);
    expect(later.skipped.totalCount).toBe(0);
    expect(await p.restore(entry)).toMatchObject({ ok: false, reason: 'checkout-failed' });
    expect(read('P/.GIT/x')).toBe('x\n');
  });
});

describe('a file no one can read', { timeout: 120_000 }, () => {
  it('is left out of a snapshot and listed, and the rest is taken', async (ctx) => {
    if (process.getuid?.() === 0) ctx.skip('root reads any file');
    write('a.txt', '1\n');
    write('held.txt', 'held\n');
    const release = await holdAgainstReading(path.join(cwd, 'held.txt'));
    let entry: CheckpointEntryV3;
    try {
      entry = await turnOf(producer(), 'u1');
    } finally {
      await release();
    }
    expect(treePaths(entry.beforeCommit)).toEqual(['a.txt']);
    expect(await producer().readSkippedManifest(entry)).toEqual({ ok: true, value: [{ path: 'held.txt', bytes: 5, reason: 'unreadable' }] });
  });

  it('changed since the last snapshot is left out rather than kept at its old content, and a restore leaves it as it is', async (ctx) => {
    if (process.getuid?.() === 0) ctx.skip('root reads any file');
    write('a.txt', 'v1\n');
    write('b.txt', 'v1\n');
    const p = producer();
    const first = await turnOf(p, 'u1');
    write('a.txt', 'v2\n');
    write('b.txt', 'v2\n');
    const release = await holdAgainstReading(path.join(cwd, 'a.txt'));
    try {
      const second = await turnOf(p, 'u2');
      expect(treePaths(second.beforeCommit)).toEqual(['b.txt']);
      expect(second.skipped.byReason.unreadable).toEqual({ count: 1, bytes: 3 });
      expect((await repo().previewDiffs([first.beforeCommit], MB))?.[0]?.map((change) => change.path)).toEqual(['b.txt']);
      restored(await p.restore(first));
    } finally {
      await release();
    }
    expect(read('a.txt')).toBe('v2\n');
    expect(read('b.txt')).toBe('v1\n');
  });

  it('left out of a checkpoint is never deleted or listed by a rewind to it once it can be read again', async (ctx) => {
    if (process.getuid?.() === 0) ctx.skip('root reads any file');
    write('a.txt', 'v1\n');
    write('b.txt', 'v1\n');
    const p = producer();
    await turnOf(p, 'u1');
    write('a.txt', 'v2\n');
    write('n.txt', 'new\n');
    write('b.txt', 'v2\n');
    const releaseA = await holdAgainstReading(path.join(cwd, 'a.txt'));
    const releaseN = await holdAgainstReading(path.join(cwd, 'n.txt'));
    let held: CheckpointEntryV3;
    try {
      held = await turnOf(p, 'u2');
    } finally {
      await releaseA();
      await releaseN();
    }
    expect(treePaths(held.beforeCommit)).toEqual(['b.txt']);
    await turnOf(p, 'u3', () => write('b.txt', 'v3\n'));
    expect((await repo().previewDiffs([held.beforeCommit], MB))?.[0]?.map((change) => change.path)).toEqual(['b.txt']);
    restored(await p.restore(held));
    expect(read('a.txt')).toBe('v2\n');
    expect(read('n.txt')).toBe('new\n');
    expect(read('b.txt')).toBe('v2\n');
  });

  it('captured before a turn and changed and unreadable at its end is no change of the turn', async (ctx) => {
    if (process.getuid?.() === 0) ctx.skip('root reads any file');
    write('a.txt', 'v1\n');
    write('b.txt', 'v1\n');
    const p = producer();
    const started = await p.turnStart({ userEntryId: 'u1', prompt: 'u1' });
    if (!started.ok) throw new Error(started.message);
    write('a.txt', 'v2\n');
    write('b.txt', 'v2\n');
    const release = await holdAgainstReading(path.join(cwd, 'a.txt'));
    let finalized;
    try {
      finalized = await p.finalizeRun();
    } finally {
      await release();
    }
    expect(finalized).toMatchObject({ ok: true, record: { kind: 'checkpoint', fileChanges: [{ path: 'b.txt' }] } });
  });

  it('whose name git refuses is left out and listed', async () => {
    write('a.txt', '1\n');
    write('sub/git~1/x', 'x\n');
    const entry = await turnOf(producer(), 'u1');
    expect(treePaths(entry.beforeCommit)).toEqual(['a.txt']);
    expect(await producer().readSkippedManifest(entry)).toEqual({ ok: true, value: [{ path: 'sub/git~1/x', bytes: 2, reason: 'unreadable' }] });
  });
});

describe('a file a restore cannot delete', { timeout: 120_000 }, () => {
  it('is named in the result', async (ctx) => {
    if (process.getuid?.() === 0) ctx.skip('root deletes from a read-only folder');
    write('a.txt', 'v1\n');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    write('held/made.txt', 'later\n');
    await turnOf(p, 'u2');
    const release = await holdAgainstChange(path.join(cwd, 'held', 'made.txt'));
    let result: RestoreResult;
    try {
      result = await p.restore(entry);
    } finally {
      await release();
    }
    expect(result).toMatchObject({ ok: true, notDeleted: ['held/made.txt'] });
    expect(read('held/made.txt')).toBe('later\n');
  });

  it('is not one that a folder of the target replaced', async () => {
    write('x/a', 'a\n');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    fs.rmSync(path.join(cwd, 'x'), { recursive: true });
    write('x', 'a file now\n');
    await turnOf(p, 'u2');
    const result = await p.restore(entry);
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty('notDeleted');
    expect(read('x/a')).toBe('a\n');
  });
});

describe('the rewind preview', { timeout: 120_000 }, () => {
  it('lists nothing past a link, as the restore changes nothing there', async () => {
    write('a.txt', '1\n');
    write('lib/x.txt', 'x\n');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    fs.rmSync(path.join(cwd, 'lib'), { recursive: true });
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'y.txt'), 'y\n');
    fs.symlinkSync(outside, path.join(cwd, 'lib'), process.platform === 'win32' ? 'junction' : 'dir');
    write('a.txt', '2\n');
    try {
      const diffs = await repo().previewDiffs([entry.beforeCommit], MB);
      // off Windows git holds the link itself as a link, which the restore deletes, never what it leads to
      expect(diffs?.[0]?.map((change) => change.path)).toEqual(process.platform === 'win32' ? ['a.txt'] : ['a.txt', 'lib']);
      expect(await p.restore(entry)).toMatchObject({ ok: true, linksLeft: [{ link: 'lib' }] });
      expect(fs.existsSync(path.join(cwd, 'lib'))).toBe(process.platform === 'win32');
    } finally {
      fs.rmSync(path.join(cwd, 'lib'), { force: true });
    }
    expect(read('a.txt')).toBe('1\n');
    expect(fs.readdirSync(outside)).toEqual(['y.txt']);
  });

  it.runIf(process.platform !== 'win32')('reads a name that looks like pathspec magic as the name it is', async () => {
    write('.gitignore', 'memo\n');
    write(':memo', 'v1\n');
    write(':!x.mp4', 'video\n');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    expect(treePaths(entry.beforeCommit).sort()).toEqual(['.gitignore', ':memo']);
    expect(await producer().readSkippedManifest(entry)).toEqual({ ok: true, value: [{ path: ':!x.mp4', bytes: 6, reason: 'category' }] });
    write(':memo', 'v2\n');
    const diffs = await repo().previewDiffs([entry.beforeCommit], MB);
    expect(diffs?.[0]?.map((change) => change.path)).toEqual([':memo']);
  });
});

describe.runIf(process.platform === 'linux')('an entry whose name is not valid text', { timeout: 120_000 }, () => {
  const odd = (): Buffer => Buffer.concat([Buffer.from(`${cwd}/b`), Buffer.from([0xff]), Buffer.from('c')]);
  const oddName = Buffer.concat([Buffer.from('b'), Buffer.from([0xff]), Buffer.from('c')]);
  const shared = (args: string[], input?: Buffer | string): string =>
    execFileSync('git', [`--git-dir=${gitDir()}`, ...args], { env: { ...process.env, GIT_INDEX_FILE: getIndexPath(getFolderRepoDir(folderIdFor(cwd))) }, input }).toString().trim();
  const blob = (content: string): string => shared(['hash-object', '-w', '--stdin'], content);

  it('an older snapshot left in the index is never deleted by a restore', async () => {
    write('a.txt', '1\n');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('a.txt', '2\n'));
    fs.writeFileSync(odd(), 'mine');
    shared(['update-index', '-z', '--index-info'], Buffer.concat([Buffer.from(`100644 ${blob('old')}\t`), oddName, Buffer.from([0])]));
    restored(await p.restore(entry));
    expect(fs.readFileSync(odd(), 'utf8')).toBe('mine');
    expect(read('a.txt')).toBe('1\n');
  });

  it('a checkpoint holding one never writes it', async () => {
    write('a.txt', '1\n');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('a.txt', '2\n'));
    const env = { ...process.env, GIT_INDEX_FILE: path.join(root, 'odd-index'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const git = (args: string[], input?: Buffer): string => execFileSync('git', [`--git-dir=${gitDir()}`, ...args], { env, input }).toString().trim();
    git(['read-tree', entry.beforeCommit]);
    git(['update-index', '-z', '--index-info'], Buffer.concat([Buffer.from(`100644 ${blob('old')}\t`), oddName, Buffer.from([0])]));
    const older = git(['commit-tree', git(['write-tree']), '-m', 'an older snapshot holding a name that is not valid text']);
    fs.writeFileSync(odd(), 'mine');
    expect((await repo().previewDiffs([older], MB))?.[0]?.map((change) => change.path)).toEqual(['a.txt']);
    restored(await p.restore({ ...entry, beforeCommit: older }));
    expect(fs.readFileSync(odd(), 'utf8')).toBe('mine');
    expect(read('a.txt')).toBe('1\n');
  });
});

describe.runIf(CASELESS)('names on a volume that compares them without case', { timeout: 120_000 }, () => {
  it('a rewind across a case-only rename keeps the file', async () => {
    write('README.md', 'v1\n');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    fs.renameSync(path.join(cwd, 'README.md'), path.join(cwd, 'readme.md'));
    const result = await p.restore(entry);
    restored(result);
    expect(result).not.toHaveProperty('notDeleted');
    expect(fs.readdirSync(cwd).filter((name) => name.toLowerCase() === 'readme.md')).toEqual(['README.md']);
    expect(read('README.md')).toBe('v1\n');
  });

  it.runIf(process.platform === 'win32')('Node reads the NTFS file ID as a file\'s bigint ino', () => {
    write('id.txt', 'x\n');
    const fsutil = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'fsutil.exe');
    const out = execFileSync(fsutil, ['file', 'queryFileID', path.join(cwd, 'id.txt')]).toString();
    const id = /0x([0-9a-f]+)/i.exec(out)?.[1];
    expect(id).toBeDefined();
    expect(fs.lstatSync(path.join(cwd, 'id.txt'), { bigint: true }).ino).toBe(BigInt(`0x${id!}`));
  });

  it('an ignored file the volume keeps apart from an indexed spelling of the same key is never overwritten', async (ctx) => {
    // KELVIN SIGN: its simple case fold is `k`, yet NTFS and case-sensitive volumes keep it apart from `k.txt`
    const kelvin = '\u212A.txt';
    write('k.txt', 'k\n');
    write(kelvin, 'old\n');
    if (read('k.txt') !== 'k\n') ctx.skip('this volume opens both names as one file');
    const p = producer();
    const entry = await turnOf(p, 'u1');
    expect(treePaths(entry.beforeCommit).sort()).toEqual(['k.txt', kelvin].sort());
    write('.gitignore', `${kelvin}\n`);
    write(kelvin, 'precious\n');
    restored(await p.restore(entry));
    expect(read(kelvin)).toBe('precious\n');
    expect(read('k.txt')).toBe('k\n');
  });

  it('a folder renamed in case only is staged under its new spelling', async () => {
    write('Dir/a.txt', 'a\n');
    const p = producer();
    await turnOf(p, 'u1');
    fs.renameSync(path.join(cwd, 'Dir'), path.join(cwd, 'dir'));
    const later = await turnOf(p, 'u2');
    expect(treePaths(later.beforeCommit)).toEqual(['dir/a.txt']);
  });

  it.runIf(process.platform === 'win32')('two names only case tells apart in a case-sensitive folder are staged each as itself', async () => {
    fs.mkdirSync(path.join(cwd, 'cs'));
    execFileSync(path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'fsutil.exe'), ['file', 'setCaseSensitiveInfo', path.join(cwd, 'cs'), 'enable'], { stdio: 'ignore' });
    const at = new Date(Date.now() - 60_000);
    for (const [name, content] of [['a.txt', 'lower\n'], ['A.txt', 'upper\n']] as const) {
      write(`cs/${name}`, content);
      fs.utimesSync(path.join(cwd, 'cs', name), at, at);
    }
    const entry = await turnOf(producer(), 'u1');
    const show = (rel: string): string => execFileSync('git', [`--git-dir=${gitDir()}`, 'show', `${entry.beforeCommit}:${rel}`]).toString();
    expect(treePaths(entry.beforeCommit).sort()).toEqual(['cs/A.txt', 'cs/a.txt']);
    expect([show('cs/a.txt'), show('cs/A.txt')]).toEqual(['lower\n', 'upper\n']);
  });

  it('a tracked file the project spells in another case than the disk is staged once', async () => {
    user(cwd, ['init', '-q']);
    write('README.md', 'v1\n');
    user(cwd, ['add', 'README.md']);
    user(cwd, ['commit', '-qm', 'init']);
    fs.renameSync(path.join(cwd, 'README.md'), path.join(cwd, 'readme.md'));
    const entry = await turnOf(producer(), 'u1');
    expect(treePaths(entry.beforeCommit).filter((p) => p.toLowerCase() === 'readme.md')).toHaveLength(1);
  });
});

describe('paths git would refuse never fail a snapshot', { timeout: 120_000 }, () => {
  it('a folder holding an empty .git is listed as an ordinary folder', async () => {
    user(cwd, ['init', '-q']);
    write('a.txt', '1\n');
    user(cwd, ['add', 'a.txt']);
    user(cwd, ['commit', '-qm', 'init']);
    write('sub/f.txt', 'f\n');
    fs.mkdirSync(path.join(cwd, 'sub', '.git'));
    const entry = await turnOf(producer(), 'u1');
    expect(treePaths(entry.beforeCommit).sort()).toEqual(['a.txt', 'sub/f.txt']);
  });

  it('a tracked file below a folder that now holds a repository is left to that repository', async () => {
    user(cwd, ['init', '-q']);
    write('tools/x', 'x\n');
    write('a.txt', '1\n');
    user(cwd, ['add', '.']);
    user(cwd, ['commit', '-qm', 'init']);
    nestedRepository('tools');
    const entry = await turnOf(producer(), 'u1');
    expect(treePaths(entry.beforeCommit).filter((p) => p.startsWith('tools/'))).toEqual([]);
    expect(treePaths(entry.beforeCommit)).toContain('a.txt');
  });

  it.runIf(process.platform === 'win32')('a tracked path that is now a junction is left out', async () => {
    user(cwd, ['init', '-q']);
    write('lib', 'a file once\n');
    write('a.txt', '1\n');
    user(cwd, ['add', '.']);
    user(cwd, ['commit', '-qm', 'init']);
    fs.rmSync(path.join(cwd, 'lib'));
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'e.txt'), 'e\n');
    fs.symlinkSync(elsewhere, path.join(cwd, 'lib'), 'junction');
    try {
      const entry = await turnOf(producer(), 'u1');
      expect(treePaths(entry.beforeCommit)).toEqual(['a.txt']);
    } finally {
      fs.rmdirSync(path.join(cwd, 'lib'));
    }
  });
});

describe('what a restore writes', { timeout: 120_000 }, () => {
  it('never restores a security exclude an older snapshot holds, nor lists it in the preview', async () => {
    write('notes.txt', 'v1\n');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    const older = withFiles(entry.beforeCommit, { '.damocles/settings.json': '{"permissions":{"allow":["Bash"]}}' });
    expect([...await repo().protectedAmong(older, ['notes.txt', '.damocles/settings.json'], MB, [])]).toEqual(['.damocles/settings.json']);
    restored(await p.restore({ ...entry, beforeCommit: older }));
    expect(read('notes.txt')).toBe('v1\n');
    expect(fs.existsSync(path.join(cwd, '.damocles', 'settings.json'))).toBe(false);
  });

  it('is sized again by the next snapshot, so a lower cap leaves out a large file it restored', async () => {
    cap = 25 * MB;
    write('notes.txt', 'v1\n');
    write('big.bin', Buffer.alloc(2 * MB, 7));
    const p = producer();
    const entry = await turnOf(p, 'u1');
    fs.rmSync(path.join(cwd, 'big.bin'));
    await turnOf(p, 'u2');
    restored(await p.restore(entry));
    expect(fs.statSync(path.join(cwd, 'big.bin')).size).toBe(2 * MB);
    cap = MB;
    const later = await turnOf(p, 'u3');
    expect(treePaths(later.beforeCommit)).not.toContain('big.bin');
    expect(later.skipped.byReason.size).toEqual({ count: 1, bytes: 2 * MB });
  });

  it('reads the size of the same files a snapshot reads, not of every file', async () => {
    write('same.txt', 'unchanged\n');
    write('notes.txt', 'v1\n');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    const lstat = fs.promises.lstat.bind(fs.promises);
    const lstated: string[] = [];
    const spy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (at: fs.PathLike, options?: fs.StatOptions) => {
      lstated.push(path.relative(cwd, String(at)).split(path.sep).join('/'));
      return lstat(at, options);
    }) as typeof fs.promises.lstat);
    onTestFinished(() => spy.mockRestore());
    restored(await p.restore(entry));
    expect(lstated).toContain('notes.txt');
    expect(lstated).not.toContain('same.txt');
  });
});

describe('the project\'s tracked files the listing leaves out', { timeout: 120_000 }, () => {
  it('are read again only when new or changed, or when a .gitattributes on their way changed', async () => {
    user(cwd, ['init', '-q']);
    write('notes.txt', '1\n');
    write('dist/a.js', 'a\n');
    write('dist/b.bin', 'b');
    user(cwd, ['add', '-f', '.']);
    user(cwd, ['commit', '-qm', 'init']);
    const p = producer();
    await turnOf(p, 'u1');
    const lstat = fs.promises.lstat.bind(fs.promises);
    const lstated: string[] = [];
    const spy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (at: fs.PathLike, options?: fs.StatOptions) => {
      lstated.push(path.relative(cwd, String(at)).split(path.sep).join('/'));
      return lstat(at, options);
    }) as typeof fs.promises.lstat);
    onTestFinished(() => spy.mockRestore());
    write('dist/a.js', 'a2\n');
    const second = await turnOf(p, 'u2');
    expect(treePaths(second.beforeCommit).sort()).toEqual(['dist/a.js', 'dist/b.bin', 'notes.txt']);
    expect(lstated).toContain('dist/a.js');
    expect(lstated).not.toContain('dist/b.bin');
    write('.gitattributes', '*.bin filter=lfs\n');
    const third = await turnOf(p, 'u3');
    expect(treePaths(third.beforeCommit)).not.toContain('dist/b.bin');
    expect(third.skipped.byReason.lfs).toEqual({ count: 1, bytes: 1 });
  });
});

describe('a folder that cannot be listed', { timeout: 120_000 }, () => {
  it('keeps what the checkpoints hold below it, and a restore writes nothing there', async (ctx) => {
    if (process.getuid?.() === 0) ctx.skip('root lists any folder');
    write('notes.txt', 'v1\n');
    write('locked/a.txt', 'a\n');
    write('locked/gone.txt', 'gone\n');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    fs.rmSync(path.join(cwd, 'locked', 'gone.txt'));
    const allow = forbidListing(path.join(cwd, 'locked'));
    try {
      const later = await turnOf(p, 'u2', () => write('notes.txt', 'v3\n'));
      expect(treePaths(later.afterCommit).filter((rel) => rel.startsWith('locked/')).sort()).toEqual(['locked/a.txt', 'locked/gone.txt']);
      expect(later.skipped.byReason.unreadable).toEqual({ count: 1, bytes: 0 });
      restored(await p.restore(entry));
    } finally {
      allow();
    }
    expect(read('notes.txt')).toBe('v1\n');
    expect(fs.existsSync(path.join(cwd, 'locked', 'gone.txt'))).toBe(false);
  });
});

describe('files a checkpoint could not check', { timeout: 120_000 }, () => {
  it('are reported as skipped while the credential table cannot vouch for a file with another name', async () => {
    write('notes.txt', 'v1\n');
    write('a.txt', 'shared\n');
    fs.linkSync(path.join(cwd, 'a.txt'), path.join(cwd, 'b.txt'));
    const load = vi.spyOn(ControlIndex, 'load').mockResolvedValue({
      reading: () => ({
        linkedEntry: () => {
          throw new Error('the credential table of this volume is still being built');
        },
      }),
    } as unknown as ControlIndex);
    onTestFinished(() => load.mockRestore());
    const entry = await turnOf(producer(), 'u1');
    expect(treePaths(entry.beforeCommit)).toEqual(['notes.txt']);
    expect(entry.skipped.byReason.unreadable).toEqual({ count: 2, bytes: 14 });
    expect(await producer().readSkippedManifest(entry)).toMatchObject({
      ok: true,
      value: expect.arrayContaining([{ path: 'a.txt', bytes: 7, reason: 'unreadable' }, { path: 'b.txt', bytes: 7, reason: 'unreadable' }]),
    });
  });

  it.each([
    ['is still being read', { indexing: true }],
    ['cannot list the files of a remote drive', { undecided: { folder: 'creds', cause: 'remote' } }],
  ])('are reported as skipped while the credential table %s', async (_why, answer) => {
    write('notes.txt', 'v1\n');
    write('a.txt', 'shared\n');
    fs.linkSync(path.join(cwd, 'a.txt'), path.join(cwd, 'b.txt'));
    const load = vi.spyOn(ControlIndex, 'load').mockResolvedValue({
      reading: () => ({
        linkedEntry: (p: string) => ({ class: 'credential', entry: path.join(root, 'creds'), target: p, ...answer }),
      }),
    } as unknown as ControlIndex);
    onTestFinished(() => load.mockRestore());
    const entry = await turnOf(producer(), 'u1');
    expect(treePaths(entry.beforeCommit)).toEqual(['notes.txt']);
    expect(entry.skipped.byReason.unreadable).toEqual({ count: 2, bytes: 14 });
  });

  // APFS refuses a name that is not valid UTF-8
  it.skipIf(process.platform === 'darwin')('report a name that is not valid text as skipped', async () => {
    write('notes.txt', 'v1\n');
    const removeOdd = writeOddName('b', 'c');
    try {
      const entry = await turnOf(producer(), 'u1');
      expect(treePaths(entry.beforeCommit)).toEqual(['notes.txt']);
      expect(entry.skipped.byReason.unreadable?.count).toBe(1);
      const manifest = await producer().readSkippedManifest(entry);
      expect(manifest.ok && manifest.value.map((file) => file.reason)).toEqual(['unreadable']);
    } finally {
      removeOdd();
    }
  });
});

describe('links on Windows', { timeout: 120_000 }, () => {
  it('git checks out a link of a checkpoint the same way on every machine of a platform', () => {
    expect(PORTABLE_CONFIG.join(' ')).toContain(`core.symlinks=${process.platform === 'win32' ? 'false' : 'true'}`);
  });

  it.runIf(process.platform === 'win32')('a symbolic link the project tracks is never staged', async (ctx) => {
    user(cwd, ['init', '-q']);
    write('target.txt', 't\n');
    try {
      fs.symlinkSync('target.txt', path.join(cwd, 'ln'), 'file');
    } catch {
      ctx.skip('this account cannot make symbolic links');
    }
    user(cwd, ['-c', 'core.symlinks=true', 'add', '.']);
    user(cwd, ['commit', '-qm', 'init']);
    const entry = await turnOf(producer(), 'u1');
    expect(treePaths(entry.beforeCommit)).toEqual(['target.txt']);
  });
});
