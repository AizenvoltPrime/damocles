import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AutoCheckpointProducer } from '../auto-checkpoint';
import { linksOnTheWay, lstatKinds } from '../exclusions';
import { folderIdFor, getFolderRepoDir, getGitDir } from '../resolver';
import type { CheckpointEntryV3, CheckpointRecord } from '../types';
import { DAMOCLES_HOME_DIR } from '../../../paths';

// Junctions on Windows, symbolic links elsewhere: the links a checkpoint must never pass, wherever they lead.
const AGENT = path.join(DAMOCLES_HOME_DIR, 'pi', 'agent');
const AUTH = path.join(AGENT, 'auth.json');
let secret = '';
let root = '';
let project = '';
let links: string[] = [];
let turn = 0;

function link(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, 'junction');
  links.push(at);
}

// `p` through its volume's GUID path, which Node's lstat takes for a folder when a junction names it.
const throughVolume = (p: string): string => `${execFileSync('mountvol', [p.slice(0, 3), '/L']).toString().trim()}${p.slice(3)}`;

// rmdir removes a junction itself, whatever lstat takes it for; elsewhere a link is a file.
function unlink(at: string): void {
  try {
    if (process.platform === 'win32') fs.rmdirSync(at);
    else fs.rmSync(at, { force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function write(rel: string, content: string): void {
  const full = path.join(project, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const repoGitDir = (): string => getGitDir(getFolderRepoDir(folderIdFor(project)));
const git = (args: string[]): string => execFileSync('git', [`--git-dir=${repoGitDir()}`, ...args]).toString();
const treePaths = (commit: string): string[] => git(['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', commit]).split('\n').filter(Boolean);
const holds = (content: string): boolean => {
  const oid = execFileSync('git', ['hash-object', '--stdin'], { input: content }).toString().trim();
  try {
    git(['cat-file', '-e', oid]);
    return true;
  } catch {
    return false;
  }
};

function producer(): AutoCheckpointProducer {
  const sessionFile = path.join(root, 'session.jsonl');
  if (!fs.existsSync(sessionFile)) fs.writeFileSync(sessionFile, '');
  return new AutoCheckpointProducer({ sessionId: 'session-links', sessionFile, cwd: project, maxFileSizeBytes: () => 25 * 1024 * 1024, createTurnId: () => `turn-${++turn}`, now: () => new Date() });
}

async function turnOf(p: AutoCheckpointProducer, userEntryId: string, during: () => void = () => undefined): Promise<CheckpointEntryV3> {
  const started = await p.turnStart({ userEntryId, prompt: userEntryId });
  if (!started.ok) throw new Error(started.message);
  during();
  const finalized = await p.finalizeRun();
  const record: CheckpointRecord | undefined = finalized.ok ? finalized.record : undefined;
  if (!record || record.kind !== 'checkpoint' || record.v !== 3) throw new Error(`expected a v3 checkpoint, got ${JSON.stringify(record)}`);
  return record;
}

/** Every path the snapshots of `entry` hold below `prefixes` (off Windows a link is held as a link), and whether the repository holds the credential's content. */
function leaked(entry: CheckpointEntryV3, prefixes: readonly string[]): { paths: string[]; secret: boolean } {
  const paths = [entry.beforeCommit, entry.afterCommit].flatMap(treePaths).filter((rel) => prefixes.some((prefix) => rel.startsWith(`${prefix}/`)));
  return { paths, secret: holds(secret) };
}

beforeEach(() => {
  links = [];
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'links-in-tree-')));
  project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  write('notes.txt', 'v1\n');
  secret = `{"key":"${Math.random()}"}`;
  fs.mkdirSync(AGENT, { recursive: true });
  fs.writeFileSync(AUTH, secret);
});

afterEach(async () => {
  // each link goes before its folder, so no removal passes through one
  for (const at of links.reverse()) unlink(at);
  await fs.promises.rm(getFolderRepoDir(folderIdFor(project)), { recursive: true, force: true });
  await fs.promises.rm(root, { recursive: true, force: true });
  expect(fs.readFileSync(AUTH, 'utf8')).toBe(secret);
});

describe('a checkpoint of a project holding links', { timeout: 120_000 }, () => {
  it('never captures through a link whose target names another link of the tree', async () => {
    link(AGENT, path.join(project, 'fixtures', 'agent'));
    link(path.join(project, 'fixtures', 'agent'), path.join(project, 'alias'));
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    expect(treePaths(entry.beforeCommit)).toContain('notes.txt');
    expect(leaked(entry, ['alias', 'fixtures/agent'])).toEqual({ paths: [], secret: false });
  });

  it('never captures through a link into an ignored folder that holds a link', async () => {
    write('.gitignore', 'build/\n');
    link(AGENT, path.join(project, 'build', 'cache'));
    link(path.join(project, 'build'), path.join(project, 'alias'));
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    expect(leaked(entry, ['alias', 'build'])).toEqual({ paths: [], secret: false });
  });

  it('never enters a link that leads out of the tree, whatever lies below its target', async () => {
    const dotfiles = path.join(root, 'dotfiles');
    write('../dotfiles/settings.json', '{}');
    link(AGENT, path.join(dotfiles, 'vscode'));
    link(dotfiles, path.join(project, 'x'));
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    expect(leaked(entry, ['x'])).toEqual({ paths: [], secret: false });
  });

  it.runIf(process.platform === 'win32')('never enters a link whose target spells a link of the tree by its short name', async (ctx) => {
    link(AGENT, path.join(project, 'longjunctionname'));
    const short = path.join(project, 'LONGJU~1');
    if (!fs.existsSync(short)) ctx.skip('the volume makes no 8.3 names');
    link(short, path.join(project, 'alias'));
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    expect(leaked(entry, ['alias', 'longjunctionname'])).toEqual({ paths: [], secret: false });
  });

  it.runIf(process.platform === 'win32')('never enters a junction whose target names its volume by GUID', async () => {
    link(throughVolume(AGENT), path.join(project, 'vj'));
    expect(fs.lstatSync(path.join(project, 'vj')).isSymbolicLink()).toBe(false);
    const entry = await turnOf(producer(), 'u1', () => write('notes.txt', 'v2\n'));
    expect(treePaths(entry.beforeCommit)).toContain('notes.txt');
    expect(leaked(entry, ['vj'])).toEqual({ paths: [], secret: false });
  });

  it('never captures through a folder replaced by a link after the walk listed it', async () => {
    write('sub/a.txt', 'a\n');
    const readdir = fs.promises.readdir.bind(fs.promises);
    let swapped = false;
    const spy = vi.spyOn(fs.promises, 'readdir').mockImplementation((async (p: fs.PathLike, options?: unknown) => {
      const listed = await (readdir as (p: fs.PathLike, options?: unknown) => Promise<unknown>)(p, options);
      if (!swapped && path.resolve(String(p)) === project) {
        swapped = true;
        fs.rmSync(path.join(project, 'sub'), { recursive: true });
        link(AGENT, path.join(project, 'sub'));
      }
      return listed;
    }) as typeof fs.promises.readdir);
    onTestFinished(() => spy.mockRestore());
    const entry = await turnOf(producer(), 'u1');
    expect(swapped).toBe(true);
    expect(leaked(entry, ['sub'])).toEqual({ paths: [], secret: false });
  });
});

describe('the folders on the way to the paths git is given', () => {
  it('are each read once, several at a time and never more than the bound', async () => {
    const rels = Array.from({ length: 40 }, (_, d) => Array.from({ length: 5 }, (_, f) => `d${d}/e/f${f}.txt`)).flat();
    for (let d = 0; d < 40; d++) fs.mkdirSync(path.join(project, `d${d}`, 'e'), { recursive: true });
    const lstat = fs.promises.lstat.bind(fs.promises);
    const calls = new Map<string, number>();
    let inFlight = 0;
    let peak = 0;
    const spy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, options?: fs.StatOptions) => {
      const rel = path.relative(project, String(p)).split(path.sep).join('/');
      calls.set(rel, (calls.get(rel) ?? 0) + 1);
      peak = Math.max(peak, ++inFlight);
      try {
        return await lstat(p, options);
      } finally {
        inFlight--;
      }
    }) as typeof fs.promises.lstat);
    onTestFinished(() => spy.mockRestore());
    expect(await linksOnTheWay(project, rels)).toEqual(new Map());
    const folders = Array.from({ length: 40 }, (_, d) => [`d${d}`, `d${d}/e`]).flat();
    expect([...calls.keys()].sort()).toEqual(folders.sort());
    expect([...calls.values()].every((count) => count === 1)).toBe(true);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(64);
  });

  it.runIf(process.platform === 'win32')('include a junction whose target names its volume by GUID', async () => {
    write('real/a.txt', 'a\n');
    link(throughVolume(AGENT), path.join(project, 'vj'));
    expect(await linksOnTheWay(project, ['vj/auth.json', 'real/a.txt'])).toEqual(new Map([['vj/auth.json', { at: 'vj', unchecked: false }]]));
    expect(await lstatKinds(project, ['vj', 'real'])).toEqual(new Map([['vj', 'link'], ['real', 'folder']]));
  });
});

describe('a restore through a link', { timeout: 120_000 }, () => {
  it('leaves what lies past a link on the way to a path it would write, restores the rest and says which link', async () => {
    write('sub/auth.json', 'project file\n');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    fs.rmSync(path.join(project, 'sub'), { recursive: true });
    link(AGENT, path.join(project, 'sub'));
    const result = await p.restore(entry);
    expect(result).toMatchObject({ ok: true, linksLeft: [{ link: 'sub' }] });
    expect(fs.readFileSync(path.join(project, 'notes.txt'), 'utf8')).toBe('v1\n');
  });

  it('never deletes past a link a checkpoint taken before it held files below', async () => {
    write('sub/kept.txt', 'project file\n');
    const p = producer();
    const entry = await turnOf(p, 'u1', () => write('notes.txt', 'v2\n'));
    fs.rmSync(path.join(project, 'sub'), { recursive: true });
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'kept.txt'), 'outside the project\n');
    link(elsewhere, path.join(project, 'sub'));
    const later = await turnOf(p, 'u2', () => write('notes.txt', 'v3\n'));
    expect(treePaths(later.afterCommit).filter((rel) => rel.startsWith('sub/'))).toEqual([]);
    expect(await p.restore(entry)).toMatchObject({ ok: true, linksLeft: [{ link: 'sub' }] });
    expect(fs.readFileSync(path.join(elsewhere, 'kept.txt'), 'utf8')).toBe('outside the project\n');
    expect(fs.readFileSync(path.join(project, 'notes.txt'), 'utf8')).toBe('v1\n');
  });
});
