import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  hiddenOnce: new Set<string>(),
  unlistable: new Set<string>(),
  openWatches: new Set<object>(),
  // An fs.promises.readdir of this path, compared by realpath, waits for opened; entered is set once it began.
  held: undefined as { readonly path: string; readonly opened: Promise<void>; entered: boolean } | undefined,
}));

// Pass-through, except for the paths a test marks (one existsSync that answers false, a replay listing that fails); fs.watch handles are counted.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (p: import('node:fs').PathLike) => {
      if (H.hiddenOnce.delete(String(p))) return false;
      return actual.existsSync(p);
    },
    readdirSync: ((p: import('node:fs').PathLike, options?: unknown) => {
      if (H.unlistable.has(String(p)) && (options as { withFileTypes?: boolean } | undefined)?.withFileTypes) {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(p)}'`), { code: 'EACCES' });
      }
      return actual.readdirSync(p, options as never);
    }) as typeof actual.readdirSync,
    promises: {
      ...actual.promises,
      readdir: (async (...args: unknown[]) => {
        const held = H.held;
        if (held && actual.realpathSync.native(String(args[0])) === actual.realpathSync.native(held.path)) {
          held.entered = true;
          await held.opened;
        }
        return actual.promises.readdir(...(args as [string]));
      }) as typeof actual.promises.readdir,
    },
    watch: ((...args: Parameters<typeof actual.watch>) => {
      const watcher = actual.watch(...args);
      H.openWatches.add(watcher);
      const close = watcher.close.bind(watcher);
      watcher.close = () => {
        H.openWatches.delete(watcher);
        close();
      };
      return watcher;
    }) as typeof actual.watch,
  };
});

import * as fs from 'node:fs';
import type { OpenFolder, WorkspaceFolders } from '../../../platform/workspace-folders';
import type { FileWatcher, FileWatcherFactory } from '../../../platform/file-watcher';
import { artifactFolderOf } from '../../../core/artifacts/artifact-paths';
import { ArtifactWatches, type ArtifactChange } from '../../../core/artifacts/artifact-watch';
import { createInProcessTreeHost, SHALLOW_COALESCE_MS } from '../../watch-worker/fs-watch-tree';
import picomatch from 'picomatch';
import { isShallowGlob, literalGlob, watchRoot } from '../../../core/watch-root';
import type { SubscribeCallback } from '@parcel/watcher';
import { DesktopFileWatcherFactory, PARCEL_ROOT_GONE_MS, startInotifyTree, startParcel } from '../file-watcher-factory';

let dir: string;
let factory: DesktopFileWatcherFactory;
let lines: string[];
const noFolders: WorkspaceFolders = { folders: () => [], onDidChange: () => ({ dispose: () => undefined }) };
const WAIT = { timeout: 8000 };

beforeEach(() => {
  // Not realpath'd: the temp directory may sit under a symlink (macOS /var) or an 8.3 short name (Windows), as a user's project can.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-watch-'));
  lines = [];
  const log = (line: string): number => lines.push(line);
  factory = new DesktopFileWatcherFactory(noFolders, log, createInProcessTreeHost(log));
  H.hiddenOnce.clear();
  H.unlistable.clear();
  H.openWatches.clear();
  H.held = undefined;
});

// Whether ready has settled once the microtasks and I/O callbacks already due have run.
async function settledSoon(ready: Promise<void>): Promise<boolean> {
  let settled = false;
  void ready.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return settled;
}

afterEach(async () => {
  await factory.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// A recursive subscription starts asynchronously; a probe file matching the glob shows it is live.
async function untilLive(watcher: FileWatcher, probeDir: string, probeName: string): Promise<void> {
  const seen = vi.fn();
  const subscription = watcher.onDidCreate(seen);
  fs.mkdirSync(probeDir, { recursive: true });
  let attempt = 0;
  await vi.waitFor(() => {
    const each = path.join(probeDir, String(attempt++));
    fs.mkdirSync(each);
    fs.writeFileSync(path.join(each, probeName), 'probe');
    expect(seen).toHaveBeenCalled();
  }, WAIT);
  subscription.dispose();
}


describe('watchRoot', () => {
  it('subscribes at the static prefix, recursively only when the rest of the glob needs it', () => {
    expect(watchRoot(dir, 'auth.json')).toEqual({ root: dir, recursive: false, glob: 'auth.json' });
    expect(watchRoot(dir, '*.jsonl')).toEqual({ root: dir, recursive: false, glob: '*.jsonl' });
    expect(watchRoot(dir, '{AGENTS.md,CLAUDE.md}')).toEqual({ root: dir, recursive: false, glob: '{AGENTS.md,CLAUDE.md}' });
    expect(watchRoot(dir, '.pi/skills/**')).toEqual({ root: path.join(dir, '.pi', 'skills'), recursive: true, glob: '**' });
    expect(watchRoot(dir, '.damocles/settings*.json')).toEqual({ root: path.join(dir, '.damocles'), recursive: false, glob: 'settings*.json' });
    expect(watchRoot(dir, '**/*.md')).toEqual({ root: dir, recursive: true, glob: '**/*.md' });
    expect(watchRoot(dir, '.codex/config.toml')).toEqual({ root: path.join(dir, '.codex'), recursive: false, glob: 'config.toml' });
    expect(isShallowGlob('a/*.md')).toBe(false);
  });

  it.each(['New folder (2)', 'foo[1]', 'a*b', 'a+(b)', '!x', 'a{b}', 'a?b', 'a,b', 'a|b', 'a)b', 'C(++)', 'out/New folder (2)/x'])('narrows a literal folder %s to itself, watched without recursion', (folder) => {
    expect(watchRoot(dir, `${literalGlob(folder)}/*`)).toEqual({ root: path.join(dir, ...folder.split('/')), recursive: false, glob: '*' });
    expect(watchRoot(dir, literalGlob(folder))).toEqual({ root: path.join(dir, ...folder.split('/').slice(0, -1)), recursive: false, glob: literalGlob(folder.split('/').at(-1)!) });
  });

  it('matches exactly the literal folder\'s direct children, and keeps a negated glob from narrowing', () => {
    // a Windows name holds no backslash, and picomatch reads one there as a separator
    for (const folder of ['New folder (2)', 'foo[1]', 'a*b', 'a+(b)', '!x', 'a{b}', 'a)b', 'a|b', 'a(1)+b', 'C(++)', 'foo[1]+x', 'a@(b)', ...(process.platform === 'win32' ? [] : ['a\\b'])]) {
      const matches = picomatch(`${literalGlob(folder)}/*`, { dot: true });
      expect([matches(`${folder}/f.txt`), matches(`${folder}/sub/f.txt`), matches(`${folder}x/f.txt`), matches('other/f.txt')]).toEqual([true, false, false, false]);
    }
    expect(watchRoot(dir, '!x/*')).toEqual({ root: dir, recursive: true, glob: '!x/*' });
    // a closing bracket, brace or parenthesis alone opens no glob syntax, so a path written plainly keeps narrowing
    expect(watchRoot(dir, 'a)b/c}d/e]f/*')).toEqual({ root: path.join(dir, 'a)b', 'c}d', 'e]f'), recursive: false, glob: '*' });
  });
});

// Real native watches: a recursive subscription and a replay can each take a moment to start on a loaded machine.
describe('DesktopFileWatcherFactory', { timeout: 20_000 }, () => {
  it('watches a file under an absolute base that does not exist yet, including an atomic replace', async () => {
    const agentDir = path.join(dir, 'pi', 'agent');
    const watcher = factory.watch(agentDir, 'auth.json');
    const created = vi.fn();
    const changed = vi.fn();
    const deleted = vi.fn();
    watcher.onDidCreate(created);
    watcher.onDidChange(changed);
    watcher.onDidDelete(deleted);

    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(agentDir, 'auth.json')), WAIT);

    fs.writeFileSync(path.join(agentDir, 'auth.json.tmp'), '{"a":1}');
    fs.renameSync(path.join(agentDir, 'auth.json.tmp'), path.join(agentDir, 'auth.json'));
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(path.join(agentDir, 'auth.json')), WAIT);

    fs.rmSync(path.join(agentDir, 'auth.json'));
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledWith(path.join(agentDir, 'auth.json')), WAIT);
    watcher.dispose();
  });

  it('filters a recursive root by the glob', async () => {
    const watcher = factory.watch(dir, 'skills/**/SKILL.md');
    await untilLive(watcher, path.join(dir, 'skills', 'probe'), 'SKILL.md');
    const created = vi.fn();
    const changed = vi.fn();
    watcher.onDidCreate(created);
    watcher.onDidChange(changed);

    fs.mkdirSync(path.join(dir, 'skills', 'a'));
    fs.writeFileSync(path.join(dir, 'skills', 'a', 'notes.md'), 'x');
    fs.writeFileSync(path.join(dir, 'skills', 'a', 'SKILL.md'), 'x');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(dir, 'skills', 'a', 'SKILL.md')), WAIT);
    fs.writeFileSync(path.join(dir, 'skills', 'a', 'notes.md'), 'y');
    fs.writeFileSync(path.join(dir, 'skills', 'a', 'SKILL.md'), 'y');
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(path.join(dir, 'skills', 'a', 'SKILL.md')), WAIT);

    const reported = [...created.mock.calls, ...changed.mock.calls].map(([p]) => p);
    expect(reported).not.toContain(path.join(dir, 'skills', 'a', 'notes.md'));
    watcher.dispose();
  });

  // parcel-bundler/watcher#97: a directory moved in used to arrive as one create, and on Linux nothing under it was watched afterwards.
  it('reports what a directory moved into a recursive root holds, once each, and later changes deep inside it', async () => {
    const watcher = factory.watch(dir, '**/*.md');
    await untilLive(watcher, path.join(dir, 'probe'), 'a.md');
    const created = vi.fn();
    const changed = vi.fn();
    watcher.onDidCreate(created);
    watcher.onDidChange(changed);
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-stage-'));
    try {
      fs.mkdirSync(path.join(staging, 'pack', 'b', 'c'), { recursive: true });
      fs.writeFileSync(path.join(staging, 'pack', 'SKILL.md'), 'x');
      fs.writeFileSync(path.join(staging, 'pack', 'b', 'c', 'deep.md'), 'x');
      fs.renameSync(path.join(staging, 'pack'), path.join(dir, 'moved'));
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    const skill = path.join(dir, 'moved', 'SKILL.md');
    const deep = path.join(dir, 'moved', 'b', 'c', 'deep.md');
    await vi.waitFor(() => expect(created.mock.calls.map(([p]) => p)).toEqual(expect.arrayContaining([skill, deep])), WAIT);

    const later = path.join(dir, 'moved', 'b', 'c', 'later.md');
    fs.writeFileSync(later, 'y');
    fs.writeFileSync(`${deep}.tmp`, 'replaced');
    fs.renameSync(`${deep}.tmp`, deep);
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(later), WAIT);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(deep), WAIT);
    await new Promise((resolve) => setTimeout(resolve, SHALLOW_COALESCE_MS * 4));
    const creates = created.mock.calls.map(([p]) => p);
    expect(creates.filter((p) => p === skill)).toHaveLength(1);
    expect(creates.filter((p) => p === deep)).toHaveLength(1);
    watcher.dispose();
  });

  it('reports files under directories made in one mkdir -p, and in them afterwards', async () => {
    const watcher = factory.watch(dir, '**/*.md');
    await untilLive(watcher, path.join(dir, 'probe'), 'a.md');
    const created = vi.fn();
    watcher.onDidCreate(created);

    const leaf = path.join(dir, 'x', 'y', 'z');
    fs.mkdirSync(leaf, { recursive: true });
    fs.writeFileSync(path.join(leaf, 'first.md'), 'x');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(leaf, 'first.md')), WAIT);
    fs.writeFileSync(path.join(leaf, 'second.md'), 'x');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(leaf, 'second.md')), WAIT);
    watcher.dispose();
  });

  it('reports each file of a removed subtree as deleted', async () => {
    const watcher = factory.watch(dir, '**/*.md');
    await untilLive(watcher, path.join(dir, 'probe'), 'a.md');
    const created = vi.fn();
    const deleted = vi.fn();
    watcher.onDidCreate(created);
    watcher.onDidDelete(deleted);
    const files = [path.join(dir, 'tree', 'a.md'), path.join(dir, 'tree', 'sub', 'b.md')];
    fs.mkdirSync(path.join(dir, 'tree', 'sub'), { recursive: true });
    for (const file of files) fs.writeFileSync(file, 'x');
    await vi.waitFor(() => expect(created.mock.calls.map(([p]) => p)).toEqual(expect.arrayContaining(files)), WAIT);

    fs.rmSync(path.join(dir, 'tree'), { recursive: true });
    await vi.waitFor(() => expect(deleted.mock.calls.map(([p]) => p)).toEqual(expect.arrayContaining(files)), WAIT);
    watcher.dispose();
  });

  it('reports nothing under node_modules in a recursive root', async () => {
    const watcher = factory.watch(dir, '**/*.md');
    await untilLive(watcher, path.join(dir, 'probe'), 'a.md');
    const created = vi.fn();
    watcher.onDidCreate(created);

    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-stage-'));
    try {
      fs.mkdirSync(path.join(staging, 'pkg'));
      fs.writeFileSync(path.join(staging, 'pkg', 'README.md'), 'x');
      fs.mkdirSync(path.join(dir, 'node_modules'));
      fs.renameSync(path.join(staging, 'pkg'), path.join(dir, 'node_modules', 'pkg'));
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    fs.writeFileSync(path.join(dir, 'node_modules', 'top.md'), 'x');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.md'), 'x');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(dir, 'src', 'a.md')), WAIT);
    await new Promise((resolve) => setTimeout(resolve, SHALLOW_COALESCE_MS * 4));
    expect(created.mock.calls.map(([p]) => p).filter((p: string) => p.includes('node_modules'))).toEqual([]);
    watcher.dispose();
  });

  it('reports a root reached through a symlink or junction under the path it was given', async () => {
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, 'junction');
    const watcher = factory.watch(link, '**/*.md');
    await untilLive(watcher, path.join(real, 'probe'), 'a.md');
    const created = vi.fn();
    watcher.onDidCreate(created);

    fs.writeFileSync(path.join(real, 'notes.md'), 'x');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(link, 'notes.md')), WAIT);
    watcher.dispose();
  });

  it('never throws from watch(): a root it cannot list is logged and fires nothing', () => {
    const file = path.join(dir, 'plain');
    fs.writeFileSync(file, 'not a directory');
    let watcher: FileWatcher | undefined;
    expect(() => {
      watcher = factory.watch(file, 'a.json');
    }).not.toThrow();
    expect(watcher).toBeDefined();
    expect(lines.some((line) => line.startsWith(`[watcher] could not watch ${file}`))).toBe(true);
    watcher!.dispose();
  });

  it('delivers to the other listeners when one throws, and logs it', async () => {
    const watcher = factory.watch(dir, 'a.json');
    const second = vi.fn();
    watcher.onDidCreate(() => {
      throw new Error('listener bug');
    });
    watcher.onDidCreate(second);

    fs.writeFileSync(path.join(dir, 'a.json'), '{}');
    await vi.waitFor(() => expect(second).toHaveBeenCalledWith(path.join(dir, 'a.json')), WAIT);
    expect(lines.some((line) => line.includes('a listener threw') && line.includes('listener bug'))).toBe(true);
    watcher.dispose();
  });

  it.each([
    ['a shallow', 'a.json'],
    ['a recursive', '**/*.json'],
  ])('waits again for %s root that is deleted, and resumes when it is recreated', async (_kind, glob) => {
    const root = path.join(dir, 'project', '.damocles');
    fs.mkdirSync(root, { recursive: true });
    const watcher = factory.watch(root, glob);
    if (glob.includes('**')) await untilLive(watcher, path.join(root, 'probe'), 'a.json');
    const created = vi.fn();
    const deleted = vi.fn();
    watcher.onDidCreate(created);
    watcher.onDidDelete(deleted);
    const file = path.join(root, 'a.json');

    fs.writeFileSync(file, '{}');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(file), WAIT);
    fs.rmSync(root, { recursive: true, force: true });
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledWith(file), WAIT);
    await vi.waitFor(() => expect(lines).toContain(`[watcher] ${root} is gone; watching for it to come back`), WAIT);

    created.mockClear();
    fs.mkdirSync(root);
    fs.writeFileSync(file, '{"again":true}');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(file), WAIT);
    watcher.dispose();
  });

  it('logs a replay it cannot list and keeps watching', async () => {
    const late = path.join(dir, 'late');
    const watcher = factory.watch(late, 'a.json');
    const created = vi.fn();
    watcher.onDidCreate(created);
    H.unlistable.add(late);

    fs.mkdirSync(late);
    await vi.waitFor(() => expect(lines.some((line) => line.startsWith(`[watcher] could not list ${late}`))).toBe(true), WAIT);
    fs.writeFileSync(path.join(late, 'a.json'), '{}');
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(late, 'a.json')), WAIT);
    watcher.dispose();
  });

  it('replays to listeners added right after watch() a directory that appeared while the watch started', async () => {
    fs.writeFileSync(path.join(dir, 'a.json'), '{}');
    H.hiddenOnce.add(dir);
    const watcher = factory.watch(dir, 'a.json');
    const created = vi.fn();
    watcher.onDidCreate(created);

    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(dir, 'a.json')), WAIT);
    watcher.dispose();
  });

  it('reports a burst of writes to one file once, not once per raw event', async () => {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, '0');
    const watcher = factory.watch(dir, 'a.json');
    const changed = vi.fn();
    watcher.onDidChange(changed);

    for (let i = 1; i <= 20; i++) fs.writeFileSync(file, String(i));
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), WAIT);
    await new Promise((resolve) => setTimeout(resolve, SHALLOW_COALESCE_MS * 4));
    expect(changed.mock.calls.length).toBeLessThanOrEqual(2);
    watcher.dispose();
  });

  it('reports a dangling link in a shallow watch as created, and as deleted once removed', async () => {
    const watcher = factory.watch(dir, '*');
    const created = vi.fn();
    const deleted = vi.fn();
    watcher.onDidCreate(created);
    watcher.onDidDelete(deleted);
    const link = path.join(dir, 'link');
    fs.symlinkSync(path.join(dir, 'missing-target'), link, process.platform === 'win32' ? 'junction' : 'dir');

    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(link), WAIT);
    if (process.platform === 'win32') fs.rmdirSync(link);
    else fs.unlinkSync(link);
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledWith(link), WAIT);
    watcher.dispose();
  });

  it('settles ready at once for a shallow watch, one waiting for a missing root, one that could not start and one disposed', async () => {
    const shallow = factory.watch(dir, 'a.json');
    const waiting = factory.watch(path.join(dir, 'missing', 'deeper'), 'a.json');
    const file = path.join(dir, 'plain');
    fs.writeFileSync(file, 'not a directory');
    const failed = factory.watch(file, 'a.json');
    expect(await settledSoon(shallow.ready)).toBe(true);
    expect(await settledSoon(waiting.ready)).toBe(true);
    expect(await settledSoon(failed.ready)).toBe(true);
    for (const watcher of [shallow, waiting, failed]) watcher.dispose();

    const held = path.join(dir, 'held');
    fs.mkdirSync(held);
    let open!: () => void;
    H.held = { path: held, opened: new Promise((resolve) => (open = resolve)), entered: false };
    const recursive = factory.watch(held, '**');
    // only Windows and Linux list the root before their watch is ready; macOS waits on @parcel/watcher's subscribe
    if (process.platform !== 'darwin') expect(await settledSoon(recursive.ready)).toBe(false);
    recursive.dispose();
    expect(await settledSoon(recursive.ready)).toBe(true);
    open();
  });

  it('shares one native watch per root and closes it with the last watcher', () => {
    const first = factory.watch(dir, 'a.json');
    const second = factory.watch(dir, 'b.json');
    expect(H.openWatches.size).toBe(1);

    first.dispose();
    expect(H.openWatches.size).toBe(1);
    second.dispose();
    expect(H.openWatches.size).toBe(0);
  });

  it('watchWorkspace matches relative to each open project and follows the project list', async () => {
    let open: OpenFolder[] = [];
    const listeners = new Set<() => void>();
    const folders: WorkspaceFolders = {
      folders: () => open,
      onDidChange: (cb) => {
        listeners.add(cb);
        return { dispose: () => { listeners.delete(cb); } };
      },
    };
    const setOpen = (next: OpenFolder[]): void => {
      open = next;
      for (const cb of [...listeners]) cb();
    };
    const alpha = path.join(dir, 'alpha');
    const beta = path.join(dir, 'beta');
    for (const project of [alpha, beta]) fs.mkdirSync(path.join(project, '.damocles'), { recursive: true });
    const log = (line: string): number => lines.push(line);
    const workspaceFactory = new DesktopFileWatcherFactory(folders, log, createInProcessTreeHost(log));
    const watcher = workspaceFactory.watchWorkspace('.damocles/settings.json');
    const events: string[] = [];
    watcher.onDidCreate((p) => events.push(`create ${p}`));
    watcher.onDidChange((p) => events.push(`change ${p}`));
    const alphaFile = path.join(alpha, '.damocles', 'settings.json');
    const betaFile = path.join(beta, '.damocles', 'settings.json');

    setOpen([{ fsPath: alpha, name: 'alpha' }]);
    fs.writeFileSync(path.join(alpha, '.damocles', 'settings.local.json'), '{}');
    fs.writeFileSync(betaFile, '{}');
    fs.writeFileSync(alphaFile, '{}');
    await vi.waitFor(() => expect(events).toContain(`create ${alphaFile}`), WAIT);

    setOpen([{ fsPath: beta, name: 'beta' }]);
    fs.writeFileSync(alphaFile, '{"a":1}');
    fs.writeFileSync(betaFile, '{"b":1}');
    await vi.waitFor(() => expect(events).toContain(`change ${betaFile}`), WAIT);
    await new Promise((resolve) => setTimeout(resolve, SHALLOW_COALESCE_MS * 4));
    expect(events).toEqual([`create ${alphaFile}`, `change ${betaFile}`]);

    watcher.dispose();
    expect(listeners.size).toBe(0);
    await workspaceFactory.close();
  });
});

// One non-recursive fs.watch per directory, which every platform has, so it runs everywhere.
describe('startInotifyTree', { timeout: 20_000 }, () => {
  it('settles ready only once the startup listings of the root and every directory under it are done, then reports a later file', async () => {
    const deep = path.join(dir, 'a', 'b');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'old.txt'), 'x');
    let open!: () => void;
    const held = { path: deep, opened: new Promise<void>((resolve) => (open = resolve)), entered: false };
    H.held = held;
    const events: string[] = [];
    const tree = startInotifyTree(dir, (type, fsPath) => events.push(`${type} ${path.relative(dir, fsPath).split(path.sep).join('/')}`), () => undefined, (line) => lines.push(line), () => undefined);
    try {
      await vi.waitFor(() => expect(held.entered).toBe(true), WAIT);
      expect(await settledSoon(tree.ready)).toBe(false);
      open();
      await tree.ready;
      fs.writeFileSync(path.join(deep, 'new.txt'), 'x');
      await vi.waitFor(() => expect(events).toContain('create a/b/new.txt'), WAIT);
      expect(events.filter((event) => event.includes('old.txt'))).toEqual([]);
    } finally {
      tree.dispose();
    }
  });

  it('reports a file created and deleted within one coalescing window as deleted', async () => {
    const events: string[] = [];
    const tree = startInotifyTree(dir, (type, fsPath) => events.push(`${type} ${path.relative(dir, fsPath)}`), () => undefined, (line) => lines.push(line), () => undefined);
    try {
      await tree.ready;
      fs.writeFileSync(path.join(dir, 'brief.txt'), 'x');
      fs.rmSync(path.join(dir, 'brief.txt'));
      await vi.waitFor(() => expect(events).toEqual(['delete brief.txt']), WAIT);
    } finally {
      tree.dispose();
    }
  });

  it('settles ready when disposed during its startup listings', async () => {
    let open!: () => void;
    H.held = { path: dir, opened: new Promise<void>((resolve) => (open = resolve)), entered: false };
    const tree = startInotifyTree(dir, () => undefined, () => undefined, (line) => lines.push(line), () => undefined);
    expect(await settledSoon(tree.ready)).toBe(false);
    tree.dispose();
    expect(await settledSoon(tree.ready)).toBe(true);
    open();
  });
});

// The macOS backend, with a stand-in for @parcel/watcher whose batches the test delivers, so it runs everywhere.
describe('startParcel', () => {
  // root is not realpath'd, so on macOS the batches' real paths (/private/var) map back onto it.
  async function parcelWatch(root: string): Promise<{ readonly deliver: SubscribeCallback; readonly emitted: string[]; readonly lost: () => void }> {
    let deliver: SubscribeCallback | undefined;
    const emitted: string[] = [];
    // as watchWhileExists does
    const lost = vi.fn(() => watch.dispose());
    const parcel = () => Promise.resolve({
      subscribe: (_dir: string, fn: SubscribeCallback) => {
        deliver = fn;
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    });
    const watch = startParcel(root, (type, fsPath) => emitted.push(`${type} ${path.relative(root, fsPath)}`), lost, (line) => lines.push(line), (work) => work, parcel);
    await watch.ready;
    return { deliver: deliver!, emitted, lost };
  }

  function artifactFolder(): { readonly root: string; readonly real: string } {
    const root = path.join(dir, 'artifact');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'index.html'), '<p>x</p>');
    fs.writeFileSync(path.join(root, 'meta.json'), '{}');
    return { root, real: fs.realpathSync.native(root) };
  }

  it('reports every batch of a deleted root\'s removal and ends the watch at the root\'s own delete', async () => {
    const { root, real } = artifactFolder();
    const watch = await parcelWatch(root);
    fs.rmSync(root, { recursive: true, force: true });

    // parcel's debounce sends a burst's first event alone, after the whole removal is done
    watch.deliver(null, [{ type: 'delete', path: path.join(real, 'meta.json') }]);
    expect(watch.lost).not.toHaveBeenCalled();
    watch.deliver(null, [{ type: 'delete', path: real }, { type: 'delete', path: path.join(real, 'index.html') }]);
    expect(watch.emitted).toEqual(['delete meta.json', 'delete ', 'delete index.html']);
    expect(watch.lost).toHaveBeenCalledTimes(1);
  });

  // parcel drops the delete of a path whose create shares its batch (its EventList).
  it('reports each path a removed root held as deleted when parcel sends only the root\'s own delete', async () => {
    const { root, real } = artifactFolder();
    fs.mkdirSync(path.join(root, 'assets'));
    fs.writeFileSync(path.join(root, 'assets', 'logo.svg'), '<svg/>');
    const watch = await parcelWatch(root);
    fs.rmSync(root, { recursive: true, force: true });

    watch.deliver(null, [{ type: 'delete', path: real }]);
    const logo = `delete ${path.join('assets', 'logo.svg')}`;
    expect(watch.emitted[0]).toBe('delete ');
    expect(watch.emitted.slice(1).sort()).toEqual(['delete assets', 'delete index.html', 'delete meta.json', logo].sort());
    expect(watch.emitted.indexOf(logo)).toBeLessThan(watch.emitted.indexOf('delete assets'));
    expect(watch.lost).toHaveBeenCalledTimes(1);
  });

  it('reports at the root\'s loss what it reported created since, and no path twice', async () => {
    const { root, real } = artifactFolder();
    const watch = await parcelWatch(root);
    fs.writeFileSync(path.join(root, 'late.html'), 'x');
    watch.deliver(null, [{ type: 'create', path: path.join(real, 'late.html') }]);
    fs.rmSync(root, { recursive: true, force: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      watch.deliver(null, [{ type: 'delete', path: path.join(real, 'meta.json') }]);
      vi.advanceTimersByTime(PARCEL_ROOT_GONE_MS);
      expect(watch.emitted).toEqual(['create late.html', 'delete meta.json', 'delete index.html', 'delete late.html']);
      expect(watch.lost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // The factory passes on only paths strictly inside a root, so its consumers never see the root's own delete.
  it('shows an artifact removed through the factory when parcel sends only its folder\'s delete', async () => {
    let deliver: SubscribeCallback | undefined;
    vi.resetModules();
    vi.doMock('@parcel/watcher', () => ({
      subscribe: (_dir: string, fn: SubscribeCallback) => {
        deliver = fn;
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    }));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const id = '0190a0b1-0000-7000-8000-000000000001.dashboard';
    const folder = artifactFolderOf(id);
    let macFactory: DesktopFileWatcherFactory | undefined;
    let artifactWatches: ArtifactWatches | undefined;
    try {
      // the backend is chosen when the module loads
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
      let loaded: typeof import('../file-watcher-factory');
      try {
        loaded = await import('../file-watcher-factory');
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
      const log = (line: string): number => lines.push(line);
      const mac = new loaded.DesktopFileWatcherFactory(noFolders, log, createInProcessTreeHost(log));
      macFactory = mac;
      const watchers: FileWatcher[] = [];
      const fileWatchers: FileWatcherFactory = {
        watch: (base, glob) => {
          const watcher = mac.watch(base, glob);
          watchers.push(watcher);
          return watcher;
        },
        watchWorkspace: (glob) => mac.watchWorkspace(glob),
        onDidRenameFiles: (cb) => mac.onDidRenameFiles(cb),
      };
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'index.html'), '<title>T</title>');
      fs.writeFileSync(path.join(folder, 'meta.json'), '{}');
      const real = fs.realpathSync.native(folder);
      const changes: ArtifactChange[] = [];
      artifactWatches = new ArtifactWatches({ fileWatchers, changed: (change) => changes.push(change) });
      artifactWatches.lease('panel-1', id, true);
      await watchers[0]!.ready;

      fs.rmSync(folder, { recursive: true, force: true });
      deliver!(null, [{ type: 'delete', path: real }]);
      await vi.waitFor(() => expect(changes).toEqual([{ artifactId: id, removed: true }]), WAIT);
    } finally {
      artifactWatches?.dispose();
      await macFactory?.close();
      fs.rmSync(folder, { recursive: true, force: true });
      vi.doUnmock('@parcel/watcher');
    }
  });

  it('ends the watch of a root gone without its own delete once parcel\'s callbacks are quiet', async () => {
    const { root, real } = artifactFolder();
    const watch = await parcelWatch(root);
    fs.rmSync(root, { recursive: true, force: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      watch.deliver(null, [{ type: 'delete', path: path.join(real, 'meta.json') }]);
      vi.advanceTimersByTime(PARCEL_ROOT_GONE_MS - 1);
      watch.deliver(null, [{ type: 'delete', path: path.join(real, 'index.html') }]);
      vi.advanceTimersByTime(PARCEL_ROOT_GONE_MS - 1);
      expect(watch.lost).not.toHaveBeenCalled();
      expect(watch.emitted).toEqual(['delete meta.json', 'delete index.html']);
      vi.advanceTimersByTime(1);
      expect(watch.lost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
