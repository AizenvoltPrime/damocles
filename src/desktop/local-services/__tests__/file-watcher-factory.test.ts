import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  hiddenOnce: new Set<string>(),
  unlistable: new Set<string>(),
  openWatches: new Set<object>(),
  // An fs.promises.readdir of this path, compared by realpath, waits for opened; entered is set once it began.
  held: undefined as { readonly path: string; readonly opened: Promise<void>; entered: boolean } | undefined,
  // the paths lstatSync was called on, while a test records them
  syncStats: undefined as string[] | undefined,
}));

// Pass-through, except for the paths a test marks (one existsSync that answers false, a replay listing that fails); fs.watch handles are counted.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      H.syncStats?.push(String(args[0]));
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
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
import { createInProcessTreeHost, RECURSIVE_IGNORE, SHALLOW_COALESCE_MS } from '../../watch-worker/fs-watch-tree';
import { walkHost, type StampEntry, type StampSpec, type WalkHost } from '../../../core/search-walk';
import picomatch from 'picomatch';
import { isShallowGlob, literalGlob, watchRoot } from '../../../core/watch-root';
import type { SubscribeCallback } from '@parcel/watcher';
import { DesktopFileWatcherFactory, LISTING_POLL_FACTOR, LISTING_SILENCE_MS, PARCEL_ROOT_GONE_MS, REPLAY_LIMIT, startInotifyTree, startParcel, TIMESTAMP_SLACK_MS } from '../file-watcher-factory';
import { POLL_INTERVAL_MS } from '../polling-watcher';
import { createFsEventsHub, FSEVENTS_STREAM_BUDGET, type FsEventsConsumer, type FsEventsHub } from '../../../core/fsevents-hub';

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
  factory = new DesktopFileWatcherFactory(noFolders, log, createInProcessTreeHost(log), walkHost());
  H.hiddenOnce.clear();
  H.unlistable.clear();
  H.openWatches.clear();
  H.held = undefined;
  H.syncStats = undefined;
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

  it('settles ready at once for a shallow watch off macOS, one waiting for a missing root, one that could not start and one disposed', async () => {
    const shallow = factory.watch(dir, 'a.json');
    const waiting = factory.watch(path.join(dir, 'missing', 'deeper'), 'a.json');
    const file = path.join(dir, 'plain');
    fs.writeFileSync(file, 'not a directory');
    const failed = factory.watch(file, 'a.json');
    // on macOS a shallow watch is ready once a stream of the FSEvents hub feeds it
    if (process.platform === 'darwin') await shallow.ready;
    else expect(await settledSoon(shallow.ready)).toBe(true);
    expect(await settledSoon(waiting.ready)).toBe(true);
    expect(await settledSoon(failed.ready)).toBe(true);
    for (const watcher of [shallow, waiting, failed]) watcher.dispose();

    const held = path.join(dir, 'held');
    fs.mkdirSync(held);
    let open!: () => void;
    H.held = { path: held, opened: new Promise((resolve) => (open = resolve)), entered: false };
    const recursive = factory.watch(held, '**');
    // every platform lists the root before its watch is ready, macOS through the walk host once a stream feeds the watch
    expect(await settledSoon(recursive.ready)).toBe(false);
    recursive.dispose();
    expect(await settledSoon(recursive.ready)).toBe(true);
    open();
  });

  it('shares one native watch per root and closes it with the last watcher, on macOS none of fs.watch', () => {
    // a macOS shallow watch is a consumer of the FSEvents hub ("macOS watches" below)
    const open = process.platform === 'darwin' ? 0 : 1;
    const first = factory.watch(dir, 'a.json');
    const second = factory.watch(dir, 'b.json');
    expect(H.openWatches.size).toBe(open);

    first.dispose();
    expect(H.openWatches.size).toBe(open);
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
    const workspaceFactory = new DesktopFileWatcherFactory(folders, log, createInProcessTreeHost(log), walkHost());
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
    const hub = createFsEventsHub((_dir, fn) => {
      deliver = fn;
      return Promise.resolve({ unsubscribe: () => Promise.resolve() });
    });
    const watch = startParcel(root, (type, fsPath) => emitted.push(`${type} ${path.relative(root, fsPath)}`), lost, (line) => lines.push(line), hub, walkHost());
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
      const mac = new loaded.DesktopFileWatcherFactory(noFolders, log, createInProcessTreeHost(log), walkHost());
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

// A hub whose one consumer the test feeds, leaves down and hands events, as a stream that is replaced, fails or reopens would.
describe('startParcel while its stream goes down and comes back', () => {
  async function onHub(root: string): Promise<{ readonly consumer: FsEventsConsumer; readonly emitted: string[]; readonly lost: () => void; readonly watch: ReturnType<typeof startParcel> }> {
    let attached: FsEventsConsumer | undefined;
    const hub: FsEventsHub = {
      attach: (consumer) => {
        attached = consumer;
        return { dispose: () => undefined };
      },
      idle: () => Promise.resolve(),
    };
    const emitted: string[] = [];
    const lost = vi.fn();
    const watch = startParcel(root, (type, fsPath) => emitted.push(`${type} ${path.relative(root, fsPath)}`), lost, (line) => lines.push(line), hub, walkHost());
    attached!.fed(false);
    await watch.ready;
    return { consumer: attached!, emitted, lost, watch };
  }

  function tree(): { readonly root: string; readonly real: string } {
    const root = path.join(dir, 'tree');
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    for (const name of ['a.txt', 'b.txt', path.join('sub', 'c.txt')]) fs.writeFileSync(path.join(root, name), '1');
    return { root, real: fs.realpathSync.native(root) };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('lists its tree again off the turn that fed it again, reporting what was made, removed or written meanwhile', async () => {
    const { root } = tree();
    const { consumer, emitted, watch } = await onHub(root);
    consumer.down();
    fs.writeFileSync(path.join(root, 'n.txt'), '1');
    fs.writeFileSync(path.join(root, 'a.txt'), '22');
    fs.rmSync(path.join(root, 'sub', 'c.txt'));
    consumer.fed(true);
    expect(emitted).toEqual([]);
    await vi.waitFor(() => expect(emitted).toEqual(expect.arrayContaining(['create n.txt', 'change a.txt', `delete ${path.join('sub', 'c.txt')}`])), WAIT);
    expect(emitted.filter((line) => line.startsWith('delete'))).toEqual([`delete ${path.join('sub', 'c.txt')}`]);
    watch.dispose();
  });

  it('lists its tree about every 5 s while no stream feeds it, each wait drawn around that', async () => {
    const { root } = tree();
    // a first listing that took no time, so the polls keep POLL_INTERVAL_MS rather than LISTING_POLL_FACTOR times its duration
    vi.useFakeTimers({ toFake: ['Date'] });
    const { consumer, emitted, watch } = await onHub(root);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    consumer.down();
    fs.writeFileSync(path.join(root, 'n.txt'), '1');
    await vi.advanceTimersByTimeAsync(2499);
    expect(emitted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await vi.waitFor(() => expect(emitted).toContain('create n.txt'), WAIT);
    watch.dispose();
  });

  it('lists nothing for an event at its root whose folder is the one it watched', async () => {
    const { root, real } = tree();
    const { consumer, emitted, watch } = await onHub(root);
    H.syncStats = [];
    H.held = { path: root, opened: new Promise(() => undefined), entered: false };
    consumer.events([{ type: 'update', path: real }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(H.syncStats.filter((stat) => stat.startsWith(real) && stat !== real)).toEqual([]);
    expect(H.held.entered).toBe(false);
    expect(emitted).toEqual(['change ']);
    watch.dispose();
  });

  it('reports a path an event names while its tree is listed again once, and drops none for it', async () => {
    const { root, real } = tree();
    const { consumer, emitted, watch } = await onHub(root);
    let open: () => void = () => undefined;
    H.held = { path: root, opened: new Promise((resolve) => (open = resolve)), entered: false };
    consumer.down();
    consumer.fed(true);
    await vi.waitFor(() => expect(H.held?.entered).toBe(true), WAIT);
    fs.writeFileSync(path.join(root, 'n.txt'), '1');
    consumer.events([{ type: 'create', path: path.join(real, 'n.txt') }, { type: 'create', path: path.join(real, 'ghost.txt') }]);
    open();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(emitted.filter((line) => line.includes('n.txt') || line.includes('ghost.txt'))).toEqual(['create n.txt', 'create ghost.txt']);
    watch.dispose();
  });
});

// A share that stops answering must hold only the walk process's libuv pool (docs/invariants.md "Grep of a folder and Glob walk
// the folder themselves").
describe('startParcel\'s listings', () => {
  interface Listing {
    readonly spec: StampSpec;
    readonly signal: AbortSignal | undefined;
    answer(entries: readonly StampEntry[], errors?: readonly string[]): void;
    fail(err: Error): void;
  }

  /** A walk host whose stamp listings the test answers; each waits for its answer, failure or abort. */
  function scriptedStamps(): { readonly host: WalkHost; readonly listings: Listing[] } {
    const listings: Listing[] = [];
    const unused = (): never => {
      throw new Error('a watch only lists stamps');
    };
    const host: WalkHost = {
      walk: unused,
      tree: unused,
      close: async () => undefined,
      stamps: (spec, signal) => {
        const errors: string[] = [];
        let settle: (outcome: { readonly entries: readonly StampEntry[] } | { readonly error: Error }) => void = () => undefined;
        const outcome = new Promise<{ readonly entries: readonly StampEntry[] } | { readonly error: Error }>((resolve) => (settle = resolve));
        signal?.addEventListener('abort', () => settle({ error: new Error('Operation aborted') }), { once: true });
        listings.push({
          spec,
          signal,
          answer: (entries, more = []) => {
            errors.push(...more);
            settle({ entries });
          },
          fail: (error) => settle({ error }),
        });
        async function* batches(): AsyncGenerator<readonly StampEntry[], void, undefined> {
          const settled = await outcome;
          if ('error' in settled) throw settled.error;
          yield settled.entries;
        }
        const iterator = batches();
        return { [Symbol.asyncIterator]: () => iterator, errors };
      },
    };
    return { host, listings };
  }

  const file = (rel: string, mtimeMs = 0): StampEntry => ({ path: rel, mtimeMs, ctimeMs: mtimeMs, folder: false });
  const folder = (rel: string): StampEntry => ({ path: rel, mtimeMs: 0, ctimeMs: 0, folder: true });

  interface Started {
    readonly root: string;
    readonly consumer: FsEventsConsumer;
    readonly emitted: string[];
    readonly listings: Listing[];
    readonly watch: ReturnType<typeof startParcel>;
  }

  // A watch whose stream fed it, with its first listing asked for and not yet answered.
  async function started(): Promise<Started> {
    const root = path.join(dir, 'tree');
    fs.mkdirSync(root);
    // a listing of the root in this process through fs.promises.readdir would enter it
    H.held = { path: root, opened: new Promise(() => undefined), entered: false };
    let attached: FsEventsConsumer | undefined;
    const hub: FsEventsHub = {
      attach: (consumer) => {
        attached = consumer;
        return { dispose: () => undefined };
      },
      idle: () => Promise.resolve(),
    };
    const { host, listings } = scriptedStamps();
    const emitted: string[] = [];
    const watch = startParcel(root, (type, fsPath) => emitted.push(`${type} ${path.relative(root, fsPath).split(path.sep).join('/')}`), () => undefined, (line) => lines.push(line), hub, host);
    attached!.fed(false);
    await vi.waitFor(() => expect(listings).toHaveLength(1), WAIT);
    expect(listings[0]!.spec).toEqual({ root: fs.realpathSync.native(root), ignore: RECURSIVE_IGNORE, maxEntries: REPLAY_LIMIT + 1 });
    return { root, consumer: attached!, emitted, listings, watch };
  }

  async function listed(first: readonly StampEntry[] = [file('a.txt'), file('b.txt'), folder('sub'), file('sub/c.txt')]): Promise<Started> {
    const watch = await started();
    watch.listings[0]!.answer(first);
    await watch.watch.ready;
    return watch;
  }

  // the gap a stream left: no stream, then one feeding the watch again
  async function relisted(consumer: FsEventsConsumer, listings: Listing[]): Promise<Listing> {
    const count = listings.length;
    consumer.down();
    consumer.fed(true);
    await vi.waitFor(() => expect(listings).toHaveLength(count + 1), WAIT);
    return listings[count]!;
  }

  afterEach(() => {
    H.held = undefined;
  });

  it('catches up after a gap from the walk host\'s listing, never listing its tree in this process', async () => {
    const { consumer, emitted, listings, watch } = await listed();
    (await relisted(consumer, listings)).answer([file('a.txt', Date.now()), file('b.txt'), folder('sub'), file('ghost.txt')]);
    await vi.waitFor(() => expect(emitted.sort()).toEqual(['change a.txt', 'create ghost.txt', 'delete sub/c.txt']), WAIT);
    expect(H.held?.entered).toBe(false);
    watch.dispose();
  });

  it('reports no path deleted from a listing that failed, could not read part of the tree or reached its limit', async () => {
    const { consumer, emitted, listings, watch } = await listed();
    (await relisted(consumer, listings)).fail(new Error('The walk process exited with code 1'));
    await vi.waitFor(() => expect(lines.some((line) => line.includes('could not list') && line.includes('The walk process exited with code 1'))).toBe(true), WAIT);
    (await relisted(consumer, listings)).answer([file('n.txt')], ['EACCES: permission denied, scandir \'sub\'']);
    await vi.waitFor(() => expect(emitted).toEqual(['create n.txt']), WAIT);
    const full = Array.from({ length: REPLAY_LIMIT + 1 }, (_, index) => file(`f${index}`));
    (await relisted(consumer, listings)).answer(full);
    await vi.waitFor(() => expect(emitted).toHaveLength(REPLAY_LIMIT + 2), WAIT);
    expect(emitted.filter((line) => line.startsWith('delete'))).toEqual([]);
    watch.dispose();
  });

  it('prunes after a listing of exactly REPLAY_LIMIT paths, which is the whole tree', async () => {
    const { consumer, emitted, listings, watch } = await listed([file('a.txt'), ...Array.from({ length: REPLAY_LIMIT - 1 }, (_, index) => file(`f${index}`))]);
    (await relisted(consumer, listings)).answer(Array.from({ length: REPLAY_LIMIT }, (_, index) => file(`f${index}`)));
    await vi.waitFor(() => expect(emitted).toEqual([`create f${REPLAY_LIMIT - 1}`, 'delete a.txt']), WAIT);
    watch.dispose();
  });

  it('records its tree silently from the first listing that succeeds after its first failed, then reports a path made later', async () => {
    const { root, consumer, emitted, listings, watch } = await started();
    listings[0]!.fail(new Error('The walk process exited with code 1'));
    await watch.ready;
    const tree = [file('a.txt'), file('b.txt'), folder('sub'), file('sub/c.txt')];
    (await relisted(consumer, listings)).answer(tree);
    (await relisted(consumer, listings)).answer([...tree, file('n.txt', Date.now())]);
    await vi.waitFor(() => expect(emitted).toEqual(['create n.txt']), WAIT);
    expect(lines.filter((line) => line.includes('could not list'))).toEqual([`[watcher] could not list ${root} to watch it: The walk process exited with code 1`]);
    watch.dispose();
  });

  it('reports a path made in a tree past REPLAY_LIMIT once, by its ctime, and none that only came into the listing\'s reach', async () => {
    const old = Array.from({ length: REPLAY_LIMIT + 1 }, (_, index) => file(`f${index}`));
    const { root, consumer, emitted, listings, watch } = await listed(old);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const madeAt = Date.now();
      vi.setSystemTime(madeAt + 2 * TIMESTAMP_SLACK_MS);
      // f0's delete lets a listing cut at its limit reach f10000, which the record never held
      consumer.events([{ type: 'delete', path: path.join(fs.realpathSync.native(root), 'f0') }]);
      const now = [...old.slice(1), { ...file('new.txt'), ctimeMs: madeAt }];
      (await relisted(consumer, listings)).answer(now);
      (await relisted(consumer, listings)).answer(now);
      // asked only once the one before was reconciled
      await relisted(consumer, listings);
      expect(emitted).toEqual(['delete f0', 'create new.txt']);
    } finally {
      vi.useRealTimers();
    }
    watch.dispose();
  });

  it('logs a failing listing once until a listing succeeds', async () => {
    const { root, consumer, listings, watch } = await listed();
    for (let attempt = 0; attempt < 3; attempt++) (await relisted(consumer, listings)).fail(new Error('The walk process failed 5 times within 5 minutes'));
    (await relisted(consumer, listings)).answer([file('a.txt'), file('b.txt'), folder('sub'), file('sub/c.txt')]);
    (await relisted(consumer, listings)).fail(new Error('The walk process exited with code 1'));
    const failed = (reason: string): string => `[watcher] could not list ${root} again: ${reason}`;
    await vi.waitFor(() => expect(lines.filter((line) => line.includes('could not list'))).toEqual([failed('The walk process failed 5 times within 5 minutes'), failed('The walk process exited with code 1')]), WAIT);
    watch.dispose();
  });

  describe('while no stream feeds it', () => {
    // every timer callback and promise job due, run
    const advance = async (ms: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(ms);
      await new Promise((resolve) => setImmediate(resolve));
    };
    const tree = [file('a.txt'), file('b.txt'), folder('sub'), file('sub/c.txt')];

    beforeEach(() => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('waits LISTING_POLL_FACTOR times its last listing\'s duration between polls once that passes POLL_INTERVAL_MS', async () => {
      const { consumer, listings, watch } = await listed();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      consumer.down();
      await advance(POLL_INTERVAL_MS / 2);
      expect(listings).toHaveLength(2);
      const took = 1000;
      await advance(took);
      listings[1]!.answer(tree);
      await advance(0);
      // each wait is drawn from half to one and a half of the interval, here the half
      await advance((took * LISTING_POLL_FACTOR) / 2 - 1);
      expect(listings).toHaveLength(2);
      await advance(1);
      expect(listings).toHaveLength(3);
      watch.dispose();
    });

    it('cancels a listing that sends nothing for LISTING_SILENCE_MS, logged once, and lists again at the next poll', async () => {
      const { root, consumer, emitted, listings, watch } = await listed();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const failures = (): string[] => lines.filter((line) => line.includes('could not list'));
      consumer.down();
      await advance(POLL_INTERVAL_MS / 2);
      expect(listings).toHaveLength(2);
      await advance(LISTING_SILENCE_MS - 1);
      expect(listings[1]!.signal?.aborted).toBe(false);
      await advance(1);
      expect(listings[1]!.signal?.aborted).toBe(true);
      expect(failures()).toEqual([`[watcher] could not list ${root} again: the walk process sent nothing of it for ${LISTING_SILENCE_MS / 1000} s, so it was cancelled`]);
      await advance((LISTING_SILENCE_MS * LISTING_POLL_FACTOR) / 2);
      expect(listings).toHaveLength(3);
      await advance(LISTING_SILENCE_MS);
      expect(listings[2]!.signal?.aborted).toBe(true);
      await advance((LISTING_SILENCE_MS * LISTING_POLL_FACTOR) / 2);
      expect(listings).toHaveLength(4);
      listings[3]!.answer([...tree, file('n.txt', Date.now())]);
      await advance(0);
      expect(emitted).toEqual(['create n.txt']);
      expect(failures()).toHaveLength(1);
      watch.dispose();
    });
  });

  it('cancels its running listing when disposed', async () => {
    const { consumer, listings, watch } = await listed();
    const running = await relisted(consumer, listings);
    watch.dispose();
    expect(running.signal?.aborted).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines.filter((line) => line.includes('could not list'))).toEqual([]);
  });
});

// libuv serves every directory fs.watch of a process from one FSEventStream and recreates it from "now" whenever any of them starts
// or closes (src/unix/fsevents.c uv__fsevents_reschedule), dropping the events in flight for all of them; fseventsd refuses a
// 513th stream of one process.
describe('macOS watches', { timeout: 20_000 }, () => {
  interface Subscription {
    readonly dir: string;
    readonly deliver: SubscribeCallback;
    unsubscribed: boolean;
  }
  let subscriptions: Subscription[] = [];
  let live: () => void = () => undefined;
  let mac: DesktopFileWatcherFactory | undefined;

  // The factory loaded as on macOS, over a parcel whose subscribes all settle once live() runs.
  async function macFactory(): Promise<DesktopFileWatcherFactory> {
    subscriptions = [];
    const opened = new Promise<void>((resolve) => (live = resolve));
    vi.resetModules();
    vi.doMock('@parcel/watcher', () => ({
      subscribe: async (watched: string, fn: SubscribeCallback) => {
        const subscription: Subscription = { dir: watched, deliver: fn, unsubscribed: false };
        subscriptions.push(subscription);
        await opened;
        return {
          unsubscribe: () => {
            subscription.unsubscribed = true;
            return Promise.resolve();
          },
        };
      },
    }));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    // the backend is chosen when the module loads
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    let loaded: typeof import('../file-watcher-factory');
    try {
      loaded = await import('../file-watcher-factory');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    const log = (line: string): number => lines.push(line);
    mac = new loaded.DesktopFileWatcherFactory(noFolders, log, createInProcessTreeHost(log), walkHost());
    return mac;
  }

  afterEach(async () => {
    await mac?.close();
    mac = undefined;
    vi.doUnmock('@parcel/watcher');
  });

  it('waits for a missing root and watches it on the FSEvents hub, never fs.watch', async () => {
    const watchers = await macFactory();
    const real = fs.realpathSync.native(dir);
    const agentDir = path.join(dir, 'pi', 'agent');
    const watcher = watchers.watch(agentDir, 'auth.json');
    const created = vi.fn();
    watcher.onDidCreate(created);
    live();
    await vi.waitFor(() => expect(subscriptions.map((each) => each.dir)).toEqual([real]), WAIT);

    fs.mkdirSync(agentDir, { recursive: true });
    subscriptions[0]!.deliver(null, [{ type: 'create', path: path.join(real, 'pi') }]);
    await vi.waitFor(() => expect(subscriptions.map((each) => each.dir)).toEqual([real, path.join(real, 'pi', 'agent')]), WAIT);
    await vi.waitFor(() => expect(subscriptions[0]!.unsubscribed).toBe(true), WAIT);
    await watcher.ready;

    fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
    subscriptions[1]!.deliver(null, [{ type: 'create', path: path.join(real, 'pi', 'agent', 'auth.json') }]);
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(agentDir, 'auth.json')), WAIT);
    expect(H.openWatches.size).toBe(0);
    watcher.dispose();
  });

  it('watches folders inside a recursively watched root on its stream, opening none of their own', async () => {
    const watchers = await macFactory();
    const real = fs.realpathSync.native(dir);
    const folders = ['a', 'b', 'c'].map((name) => path.join(dir, name));
    for (const folder of folders) fs.mkdirSync(folder);
    const tree = watchers.watch(dir, '**');
    const shallow = folders.map((folder) => watchers.watch(folder, '*'));
    live();
    await Promise.all([tree.ready, ...shallow.map((watcher) => watcher.ready)]);
    expect(subscriptions.map((each) => each.dir)).toEqual([real]);

    const created = vi.fn();
    shallow[1]!.onDidCreate(created);
    fs.writeFileSync(path.join(folders[1]!, 'x.txt'), '1');
    subscriptions[0]!.deliver(null, [{ type: 'create', path: path.join(real, 'b', 'x.txt') }]);
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith(path.join(folders[1]!, 'x.txt')), WAIT);
    for (const watcher of [tree, ...shallow]) watcher.dispose();
    await vi.waitFor(() => expect(subscriptions[0]!.unsubscribed).toBe(true), WAIT);
  });

  it('keeps the shallow watches of many folders within the process\'s stream budget, each still told of its changes', async () => {
    const watchers = await macFactory();
    const real = fs.realpathSync.native(dir);
    const folders = ['p0', 'p1', 'p2'].flatMap((parent) => Array.from({ length: 40 }, (_unused, index) => path.join(parent, `f${index}`)));
    for (const folder of folders) fs.mkdirSync(path.join(dir, folder), { recursive: true });
    const watched = folders.map((folder) => watchers.watch(path.join(dir, folder), '*'));
    live();
    await Promise.all(watched.map((watcher) => watcher.ready));
    const open = subscriptions.filter((each) => !each.unsubscribed);
    expect(open.length).toBeLessThanOrEqual(FSEVENTS_STREAM_BUDGET);
    expect(lines.filter((line) => line.includes('FSEvents streams this process takes are in use'))).toHaveLength(1);

    for (const index of [0, 50, 119]) {
      const created = vi.fn();
      watched[index]!.onDidCreate(created);
      const file = path.join(dir, folders[index]!, 'new.txt');
      fs.writeFileSync(file, '1');
      const event = path.join(real, folders[index]!, 'new.txt');
      for (const each of open.filter((subscription) => event.startsWith(`${subscription.dir}${path.sep}`))) each.deliver(null, [{ type: 'create', path: event }]);
      await vi.waitFor(() => expect(created).toHaveBeenCalledWith(file), WAIT);
    }
    for (const watcher of watched) watcher.dispose();
    await vi.waitFor(() => expect(subscriptions.every((each) => each.unsubscribed)).toBe(true), WAIT);
  });

  it('reports what changed before its stream was live and while FSEvents dropped events, and leaves an untouched file alone', async () => {
    const watchers = await macFactory();
    const real = fs.realpathSync.native(dir);
    const [a, b, c] = ['a.json', 'b.json', 'c.json'].map((name) => path.join(dir, name)) as [string, string, string];
    fs.writeFileSync(a, '1');
    fs.writeFileSync(b, '1');
    // a child written within TIMESTAMP_SLACK_MS before the watch counts as changed
    await new Promise((resolve) => setTimeout(resolve, TIMESTAMP_SLACK_MS + 100));
    const watcher = watchers.watch(dir, '*.json');
    const created = vi.fn();
    const changed = vi.fn();
    watcher.onDidCreate(created);
    watcher.onDidChange(changed);
    fs.writeFileSync(a, '22');
    live();
    await watcher.ready;
    await vi.waitFor(() => expect(changed.mock.calls).toEqual([[a]]), WAIT);

    // a write parcel reports names its file
    fs.writeFileSync(b, '22');
    subscriptions[0]!.deliver(null, [{ type: 'update', path: path.join(real, 'b.json') }]);
    await vi.waitFor(() => expect(changed.mock.calls).toEqual([[a], [b]]), WAIT);

    // parcel reports FSEvents' dropped events (MustScanSubDirs) as an error, with no event for what changed
    fs.writeFileSync(a, '333');
    fs.writeFileSync(c, '1');
    subscriptions[0]!.deliver(new Error('Events were dropped by the kernel. File system must be re-scanned.'), []);
    await vi.waitFor(() => expect(created.mock.calls).toEqual([[c]]), WAIT);
    await new Promise((resolve) => setTimeout(resolve, SHALLOW_COALESCE_MS * 2));
    expect(changed.mock.calls).toEqual([[a], [b], [a]]);
    expect(H.openWatches.size).toBe(0);
    watcher.dispose();
  });

  it('reads no child of a folder on the event loop, neither as it watches it nor as it reads it again', async () => {
    const watchers = await macFactory();
    const children = Array.from({ length: 20 }, (_unused, index) => path.join(dir, `f${index}.txt`));
    for (const child of children) fs.writeFileSync(child, '1');
    H.syncStats = [];
    const watcher = watchers.watch(dir, '*');
    const changed = vi.fn();
    watcher.onDidChange(changed);
    live();
    await watcher.ready;
    // each child was written within TIMESTAMP_SLACK_MS before the watch, so the re-read once a stream fed it reports each changed
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(children.length), WAIT);
    expect(H.syncStats.filter((stat) => children.includes(stat))).toEqual([]);
    watcher.dispose();
  });
});
