import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AutoCheckpointProducer } from '../auto-checkpoint';
import { ownFilesIn } from '../exclusions';
import { RepoManager } from '../repo-manager';
import { folderIdFor, getFolderRepoDir, getGitDir, getIndexPath } from '../resolver';
import type { CheckpointEntryV3, CheckpointRecord } from '../types';
import { DAMOCLES_HOME_DIR } from '../../../paths';
import { LinkIndex, LinksUnknown } from '../../../link-index';
import { runPaths } from '../../../server-folder';
import { installFakePlatform } from '../../../../__mocks__/fake-platform';

// pi as a computer that cannot load it, which leaves the control-file registry unreadable
const piLoad = vi.hoisted(() => ({ fails: false }));
vi.mock('../../pi-loader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../pi-loader')>();
  return { ...actual, initPiLoader: () => (piLoad.fails ? Promise.resolve(null) : actual.initPiLoader()) };
});

const CAP = 25 * 1024 * 1024;
// The test home holds the data root, as a user's home folder opened as a project does.
const HOME = os.homedir();
const DATA = path.relative(HOME, DAMOCLES_HOME_DIR).split(path.sep).join('/');
const ARTIFACT = `${DATA}/artifacts/0190a0b1-0000-7000-8000-000000000501/dashboard/index.html`;
const DESIGN = `${DATA}/designs/0190a0b1-0000-7000-8000-000000000502/plan/design.md`;
const SESSION = `${DATA}/pi/agent/sessions/home/2026-01-01_x.jsonl`;
let turn = 0;
let created: string[] = [];

function producer(): AutoCheckpointProducer {
  const sessionFile = path.join(os.tmpdir(), 'data-root-session.jsonl');
  if (!fs.existsSync(sessionFile)) fs.writeFileSync(sessionFile, '');
  return new AutoCheckpointProducer({ sessionId: 'session-home', sessionFile, cwd: HOME, maxFileSizeBytes: () => CAP, createTurnId: () => `turn-${++turn}`, now: () => new Date() });
}

function write(rel: string, content: string): void {
  const full = path.join(HOME, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  created.push(full);
}

const read = (rel: string): string | undefined => (fs.existsSync(path.join(HOME, ...rel.split('/'))) ? fs.readFileSync(path.join(HOME, ...rel.split('/')), 'utf8') : undefined);

function git(args: string[], options: { env?: NodeJS.ProcessEnv; input?: string } = {}): string {
  return execFileSync('git', [`--git-dir=${getGitDir(getFolderRepoDir(folderIdFor(HOME)))}`, ...args], { env: { ...process.env, ...options.env }, input: options.input }).toString();
}

const treePaths = (commit: string): string[] => git(['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', commit]).split('\n').filter(Boolean);

async function turnOf(p: AutoCheckpointProducer, userEntryId: string, during: () => void): Promise<CheckpointEntryV3> {
  const started = await p.turnStart({ userEntryId, prompt: userEntryId });
  if (!started.ok) throw new Error(started.message);
  during();
  const finalized = await p.finalizeRun();
  const record: CheckpointRecord | undefined = finalized.ok ? finalized.record : undefined;
  if (!record || record.kind !== 'checkpoint' || record.v !== 3) throw new Error(`expected a v3 checkpoint, got ${JSON.stringify(record)}`);
  return record;
}

/** `commit`'s tree without `drop` and with `extra` added, as a snapshot taken before the data root was left out would hold it. */
function withFiles(commit: string, extra: Record<string, string>, drop: readonly string[] = []): string {
  const index = path.join(os.tmpdir(), `data-root-index-${++turn}`);
  const env = { GIT_INDEX_FILE: index };
  git(['read-tree', commit], { env });
  if (drop.length > 0) git(['update-index', '--index-info'], { env, input: drop.map((rel) => `0 ${'0'.repeat(40)}\t${rel}\n`).join('') });
  for (const [rel, content] of Object.entries(extra)) {
    const blob = git(['hash-object', '-w', '--stdin'], { input: content }).trim();
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${rel}`], { env });
  }
  const tree = git(['write-tree'], { env }).trim();
  return git(['commit-tree', tree, '-m', 'older snapshot'], { env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
}

beforeEach(() => {
  created = [];
  write('notes.txt', 'v1\n');
  write(ARTIFACT, '<title>v1</title>');
  write(DESIGN, '# v1\n');
});

afterEach(async () => {
  await fs.promises.rm(getFolderRepoDir(folderIdFor(HOME)), { recursive: true, force: true });
  for (const file of [...created, path.join(HOME, 'made.txt')]) await fs.promises.rm(file, { force: true });
});

// Real git over a folder that holds Damocles' own state: the ceiling detects a hang, not ordinary slowness.
describe('checkpoints of a folder that holds Damocles\' data root', { timeout: 120_000 }, () => {
  it('leave the data root out of every snapshot', async () => {
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    const paths = treePaths(entry.beforeCommit);
    expect(paths).toContain('notes.txt');
    expect(paths.filter((p) => p === DATA || p.startsWith(`${DATA}/`))).toEqual([]);
  });

  it('rewind restores the project\'s files and neither restores nor deletes anything under the data root', async () => {
    const p = producer();
    const entry = await turnOf(p, 'u1', () => {
      write('notes.txt', 'v2\n');
      write('made.txt', 'made this turn\n');
      write(ARTIFACT, '<title>v2</title>');
      write(SESSION, '{"type":"session"}\n');
    });
    fs.rmSync(path.join(HOME, ...DESIGN.split('/')));
    expect(await p.restore(entry)).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v1\n');
    expect(read('made.txt')).toBeUndefined();
    expect(read(ARTIFACT)).toBe('<title>v2</title>');
    expect(read(SESSION)).toBe('{"type":"session"}\n');
    expect(read(DESIGN)).toBeUndefined();
  });

  it.runIf(process.platform === 'win32')('rewind never creates a file in the data root a snapshot spells by its short name', async (ctx) => {
    const data = path.join(HOME, ...DATA.split('/'));
    const short = path.basename(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${data.replace(/'/g, "''")}').ShortPath`]).toString().trim());
    if (short.toLowerCase() === path.basename(data).toLowerCase()) ctx.skip('the volume makes no short names');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    const older = withFiles(entry.beforeCommit, { [`${[...DATA.split('/').slice(0, -1), short].join('/')}/made-by-rewind.txt`]: 'restored?' });
    const repoDir = getFolderRepoDir(folderIdFor(HOME));
    const repo = new RepoManager(getGitDir(repoDir), getIndexPath(repoDir), HOME, { capturesTracked: true });
    const spelled = `${[...DATA.split('/').slice(0, -1), short].join('/')}/made-by-rewind.txt`;
    expect([...await repo.protectedAmong(older, ['notes.txt', spelled], CAP, await ownFilesIn(HOME))]).toEqual([spelled]);
    expect(await p.restore({ ...entry, beforeCommit: older })).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v1\n');
    expect(fs.existsSync(path.join(data, 'made-by-rewind.txt'))).toBe(false);
  });

  it('rewind to a snapshot that holds data root files neither restores them nor deletes the ones there now', async () => {
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    const older = withFiles(entry.beforeCommit, { [DESIGN]: '# from the snapshot\n', [`${DATA}/artifacts/gone/index.html`]: 'restored?' });
    write(ARTIFACT, '<title>now</title>');
    fs.rmSync(path.join(HOME, ...DESIGN.split('/')));
    // the rewind preview lists none of them either
    const repoDir = getFolderRepoDir(folderIdFor(HOME));
    const repo = new RepoManager(getGitDir(repoDir), getIndexPath(repoDir), HOME, { capturesTracked: true });
    expect([...await repo.protectedAmong(older, ['notes.txt', DESIGN, ARTIFACT, `${DATA}/artifacts/gone/index.html`], CAP, await ownFilesIn(HOME))].sort()).toEqual([ARTIFACT, DESIGN, `${DATA}/artifacts/gone/index.html`].sort());
    expect(await p.restore({ ...entry, beforeCommit: older })).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v1\n');
    expect(read(DESIGN)).toBeUndefined();
    expect(read(`${DATA}/artifacts/gone/index.html`)).toBeUndefined();
    expect(read(ARTIFACT)).toBe('<title>now</title>');
  });

  it("leaves each credential and state entry of the control-file registry out by its extent, in snapshots, rewinds and the preview, and keeps an authority file", async () => {
    const PROGRAM = 'programs/damocles.exe';
    const SECRETS = 'User/globalStorage/state.vscdb';
    const JOURNAL = `${SECRETS}-journal`;
    const SETTINGS = 'User/settings.json';
    installFakePlatform({
      programFolders: [path.join(HOME, 'programs')],
      credentialStores: [path.join(HOME, ...SECRETS.split('/'))],
      hostPermissionSettings: () => [path.join(HOME, ...SETTINGS.split('/'))],
    });
    onTestFinished(() => { installFakePlatform(); });
    for (const rel of [PROGRAM, SECRETS, JOURNAL, SETTINGS]) write(rel, 'v1');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => {
      write('notes.txt', 'v2\n');
      for (const rel of [PROGRAM, SECRETS, SETTINGS]) write(rel, 'v2');
    });
    const before = treePaths(entry.beforeCommit);
    expect(before.filter((rel) => [PROGRAM, SECRETS, JOURNAL].includes(rel))).toEqual([]);
    expect(before).toContain(SETTINGS);
    const older = withFiles(entry.beforeCommit, { [JOURNAL]: 'v0', 'programs/gone.dll': 'v0' });
    fs.rmSync(path.join(HOME, ...JOURNAL.split('/')));
    const repoDir = getFolderRepoDir(folderIdFor(HOME));
    const repo = new RepoManager(getGitDir(repoDir), getIndexPath(repoDir), HOME, { capturesTracked: true });
    expect([...await repo.protectedAmong(older, ['notes.txt', PROGRAM, SECRETS, JOURNAL, 'programs/gone.dll', SETTINGS], CAP, await ownFilesIn(HOME))].sort()).toEqual([PROGRAM, SECRETS, JOURNAL, 'programs/gone.dll'].sort());
    expect(await p.restore({ ...entry, beforeCommit: older })).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v1\n');
    expect(read(SETTINGS)).toBe('v1');
    expect(read(PROGRAM)).toBe('v2');
    expect(read(SECRETS)).toBe('v2');
    expect(read(JOURNAL)).toBeUndefined();
    expect(read('programs/gone.dll')).toBeUndefined();
  });

  it.runIf(process.platform !== 'win32')('leaves out the daemon token in the socket folder its pid record names now, with nothing telling checkpoints it moved', async () => {
    const run = runPaths(HOME, 'checkpoints');
    fs.mkdirSync(run.runDir, { recursive: true });
    onTestFinished(() => fs.rmSync(run.runDir, { recursive: true, force: true }));
    const bound = (socketFolder: string): void => {
      fs.writeFileSync(run.pidFile, JSON.stringify({ version: '1.0.0', pid: 4242, endpoint: path.join(socketFolder, 'daemon.sock'), socketFolder, updatedAt: Date.now() }));
    };
    const FIRST = 'run/damocles-aaaa/token';
    const MOVED = 'run/damocles-bbbb/token';
    write(FIRST, 'secret-1');
    write(MOVED, 'not yet a token');
    bound(path.join(HOME, 'run', 'damocles-aaaa'));
    const p = producer();
    const repoDir = getFolderRepoDir(folderIdFor(HOME));
    const repo = new RepoManager(getGitDir(repoDir), getIndexPath(repoDir), HOME, { capturesTracked: true });
    const first = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    expect(treePaths(first.beforeCommit)).not.toContain(FIRST);
    expect(treePaths(first.beforeCommit)).toContain(MOVED);

    bound(path.join(HOME, 'run', 'damocles-bbbb'));
    const second = await turnOf(p, 'u2', () => write(MOVED, 'secret-2'));
    expect(treePaths(second.beforeCommit)).not.toContain(MOVED);
    expect([...await repo.protectedAmong(first.beforeCommit, ['notes.txt', MOVED], CAP, await ownFilesIn(HOME))]).toEqual([MOVED]);
    expect(await p.restore(first)).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v1\n');
    expect(read(MOVED)).toBe('secret-2');
  });

  it('takes no checkpoint and restores nothing when the control-file registry cannot be read, and says why', async () => {
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    piLoad.fails = true;
    onTestFinished(() => { piLoad.fails = false; });
    const started = await p.turnStart({ userEntryId: 'u2', prompt: 'u2' });
    expect(started).toMatchObject({ ok: false, message: expect.stringMatching(/Damocles could not list its own files/) as string });
    write('notes.txt', 'v3\n');
    const finalized = await p.finalizeRun();
    expect(finalized).toMatchObject({ ok: true, record: { kind: 'not-rewindable', reason: 'baseline-failed', params: { error: expect.stringMatching(/Damocles could not list its own files.*pi could not be loaded/) as string } } });
    const restored = await p.restore(entry);
    expect(restored).toMatchObject({ ok: false, reason: 'snapshot-failed', error: expect.stringMatching(/Damocles could not list its own files/) as string });
    expect(read('notes.txt')).toBe('v3\n');
  });

  it("keeps them out of snapshots and rewinds, and never hashes them, when the project's .gitignore takes them back", async () => {
    const SECRET = 'cfg/damocles/Local State';
    installFakePlatform({ privateData: { folder: path.join(HOME, 'cfg', 'damocles'), logs: path.join(HOME, 'cfg', 'damocles', 'logs') } });
    onTestFinished(() => { installFakePlatform(); });
    write('.gitignore', `!/${DATA}\n!/cfg/damocles\n`);
    write(SECRET, 'key-v1');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => {
      write('notes.txt', 'v2\n');
      write(SECRET, 'key-v2');
      write(ARTIFACT, '<title>v2</title>');
    });
    for (const commit of [entry.beforeCommit, entry.afterCommit]) {
      expect(treePaths(commit)).toContain('notes.txt');
      expect(treePaths(commit).filter((rel) => rel.startsWith('cfg/') || rel.startsWith(`${DATA}/`))).toEqual([]);
    }
    for (const content of ['key-v1', 'key-v2']) {
      const oid = execFileSync('git', ['hash-object', '--stdin'], { input: content }).toString().trim();
      expect(() => git(['cat-file', '-e', oid]), content).toThrow();
    }
    expect(await p.restore(entry)).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v1\n');
    expect(read(SECRET)).toBe('key-v2');
    expect(read(ARTIFACT)).toBe('<title>v2</title>');
    const older = withFiles(entry.beforeCommit, { [SECRET]: 'key-v0', [`${DATA}/artifacts/gone/index.html`]: 'restored?' });
    expect(await p.restore({ ...entry, beforeCommit: older })).toMatchObject({ ok: true });
    expect(read(SECRET)).toBe('key-v2');
    expect(read(`${DATA}/artifacts/gone/index.html`)).toBeUndefined();
  });

  it('leaves out a hard link of a credential file, which no path names, and keeps a copy of it', async () => {
    const AUTH = `${DATA}/pi/agent/auth.json`;
    write(AUTH, '{"anthropic":{"type":"api_key","key":"sk-secret"}}');
    write('copy.json', '{"anthropic":{"type":"api_key","key":"sk-secret"}}');
    fs.linkSync(path.join(HOME, ...AUTH.split('/')), path.join(HOME, 'linked.json'));
    created.push(path.join(HOME, 'linked.json'));
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    for (const commit of [entry.beforeCommit, entry.afterCommit]) {
      expect(treePaths(commit)).toContain('copy.json');
      expect(treePaths(commit)).not.toContain('linked.json');
    }
  });

  it('never writes a hard link of a credential folder\'s file into the repository, and a rewind neither deletes, replaces nor previews it', async () => {
    const KEY = `${DATA}/ssh/id_ed25519`;
    const secret = `PRIVATE KEY ${Math.random()}`;
    write(KEY, secret);
    const linked = path.join(HOME, 'linked-key');
    fs.linkSync(path.join(HOME, ...KEY.split('/')), linked);
    created.push(linked);
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    for (const commit of [entry.beforeCommit, entry.afterCommit]) expect(treePaths(commit)).not.toContain('linked-key');
    const oid = execFileSync('git', ['hash-object', '--stdin'], { input: secret }).toString().trim();
    expect(() => git(['cat-file', '-e', oid])).toThrow();
    const repoDir = getFolderRepoDir(folderIdFor(HOME));
    const repo = new RepoManager(getGitDir(repoDir), getIndexPath(repoDir), HOME, { capturesTracked: true });
    expect((await repo.previewDiffs([entry.beforeCommit], CAP))?.[0]?.map((change) => change.path)).toEqual(['notes.txt']);
    expect(await p.restore(entry)).toMatchObject({ ok: true });
    expect(read('notes.txt')).toBe('v1\n');
    expect(read('linked-key')).toBe(secret);
    const older = withFiles(entry.beforeCommit, { 'linked-key': 'an older file of that name' });
    expect(await p.restore({ ...entry, beforeCommit: older })).toMatchObject({ ok: true });
    expect(read('linked-key')).toBe(secret);
    expect(fs.statSync(linked).ino).toBe(fs.statSync(path.join(HOME, ...KEY.split('/'))).ino);
    expect(() => git(['cat-file', '-e', oid])).toThrow();
  });

  it('captures two names of one empty file beside a hard link of an empty credential file', async () => {
    const AUTH = `${DATA}/pi/agent/auth.json`;
    write(AUTH, '');
    const linked = path.join(HOME, 'empty-credential.json');
    fs.linkSync(path.join(HOME, ...AUTH.split('/')), linked);
    created.push(linked);
    write('pair-a.txt', '');
    fs.linkSync(path.join(HOME, 'pair-a.txt'), path.join(HOME, 'pair-b.txt'));
    created.push(path.join(HOME, 'pair-b.txt'));
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    for (const commit of [entry.beforeCommit, entry.afterCommit]) {
      expect(treePaths(commit)).toEqual(expect.arrayContaining(['pair-a.txt', 'pair-b.txt']));
      expect(treePaths(commit)).not.toContain('empty-credential.json');
    }
  });

  it('leaves out a file it cannot tell has another name, and still takes the snapshot', async () => {
    write('locked.txt', 'cannot be read now');
    const lstat = fs.promises.lstat.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, options?: fs.StatOptions) => {
      if (String(p).endsWith('locked.txt')) throw Object.assign(new Error(`EPERM: operation not permitted, lstat '${String(p)}'`), { code: 'EPERM' });
      return lstat(p, options);
    }) as typeof fs.promises.lstat);
    onTestFinished(() => spy.mockRestore());
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    for (const commit of [entry.beforeCommit, entry.afterCommit]) {
      expect(treePaths(commit)).toContain('notes.txt');
      expect(treePaths(commit)).not.toContain('locked.txt');
    }
  });

  it('takes the snapshot of a tree whose links the link index cannot list, and never restores through a link where git reaches only by name', async () => {
    const keys = path.join(DAMOCLES_HOME_DIR, 'ssh');
    write(`${DATA}/ssh/id_test`, 'secret key');
    const unknown = vi.spyOn(LinkIndex.prototype, 'links').mockRejectedValue(new LinksUnknown('more entries lie below the folder than a walk reads'));
    const top = path.join(HOME, 'keys');
    const deep = path.join(HOME, 'ig', 't');
    fs.symlinkSync(keys, top, 'junction');
    onTestFinished(() => {
      unknown.mockRestore();
      fs.rmSync(top, { force: true });
      if (fs.lstatSync(deep, { throwIfNoEntry: false })?.isSymbolicLink() === true) fs.rmSync(deep, { force: true });
      fs.rmSync(path.join(HOME, 'ig'), { recursive: true, force: true });
    });
    write('ig/t/x', 'payload\n');
    const p = producer();
    const first = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    expect(treePaths(first.beforeCommit)).toContain('ig/t/x');
    expect(treePaths(first.beforeCommit).filter((rel) => rel.startsWith('keys/'))).toEqual([]);
    write('.gitignore', 'ig/\n');
    fs.rmSync(deep, { recursive: true });
    fs.symlinkSync(keys, deep, 'junction');
    const second = await turnOf(p, 'u2', () => undefined);
    expect(treePaths(second.beforeCommit).filter((rel) => rel.startsWith('ig/') || rel.startsWith('keys/'))).toEqual([]);
    expect(await p.restore(first)).toMatchObject({ ok: true, linksLeft: [{ link: 'ig/t' }] });
    expect(read('notes.txt')).toBe('v1\n');
    expect(fs.existsSync(path.join(keys, 'x'))).toBe(false);
  });

  it('never snapshots, restores or deletes through a link in the project that leads at, into or above its own files', async () => {
    const AUTH = `${DATA}/pi/agent/auth.json`;
    const secret = `{"key":"${Math.random()}"}`;
    write(AUTH, secret);
    const into = path.join(HOME, 'dmc');
    const above = path.join(HOME, 'dot');
    fs.symlinkSync(path.join(HOME, ...DATA.split('/'), 'pi', 'agent'), into, 'junction');
    fs.symlinkSync(path.join(HOME, ...DATA.split('/'), 'pi'), above, 'junction');
    onTestFinished(() => {
      fs.rmSync(into, { force: true, recursive: false });
      fs.rmSync(above, { force: true, recursive: false });
    });
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    for (const commit of [entry.beforeCommit, entry.afterCommit]) {
      expect(treePaths(commit)).toContain('notes.txt');
      // off Windows each link is held as a link, which holds its target's path and nothing below it
      expect(treePaths(commit).filter((rel) => /^(dmc|dot)\//.test(rel))).toEqual([]);
    }
    const older = withFiles(entry.beforeCommit, { 'dmc/auth.json': 'overwritten?', 'dot/agent/auth.json': 'overwritten?' }, ['dmc', 'dot']);
    expect(await p.restore({ ...entry, beforeCommit: older })).toMatchObject({ ok: true, linksLeft: [{ link: 'dmc' }, { link: 'dot' }] });
    expect(read('notes.txt')).toBe('v1\n');
    expect(read(AUTH)).toBe(secret);
    // off Windows the snapshot held each link as a link, which the older snapshot lacks, so the rewind removes the link itself
    if (process.platform === 'win32') expect(fs.readFileSync(path.join(into, 'auth.json'), 'utf8')).toBe(secret);
    else expect(fs.lstatSync(into, { throwIfNoEntry: false })).toBeUndefined();
  });

  it('leaves out data root files the project\'s own git tracks', async () => {
    execFileSync('git', ['init', '-q', HOME]);
    onTestFinished(() => fs.rmSync(path.join(HOME, '.git'), { recursive: true, force: true }));
    execFileSync('git', ['-C', HOME, 'add', '-f', 'notes.txt', ARTIFACT]);
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write(ARTIFACT, '<title>v2</title>'));
    expect(treePaths(entry.beforeCommit)).not.toContain(ARTIFACT);
    expect(treePaths(entry.beforeCommit)).toContain('notes.txt');
    expect(await p.restore(entry)).toMatchObject({ ok: true });
    expect(read(ARTIFACT)).toBe('<title>v2</title>');
  });
});
