import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TreeChanges, TreeWatcherFactory } from '../../../platform/tree-watcher';
import { subscribeTree } from '../../fsevents-hub';
import { climbsPastName, LinkIndex, LinkReads, LinksUnknown, MAX_KEPT_FOLDERS, MAX_WALKED_ENTRIES, NAMED_IDLE_MS, nodeTreeWatchers, type IndexedLink } from '..';

/** Folders whose listing fails with EIO while named here. */
const failing = vi.hoisted(() => new Set<string>());
/** Folders closed to this user (EACCES) while named here. */
const closed = vi.hoisted(() => new Set<string>());
/** Listings of folders at or below `below`, counted, and the most listings in flight at once. */
const listings = vi.hoisted(() => ({ below: undefined as string | undefined, count: 0, onList: undefined as (() => void) | undefined, inFlight: 0, most: 0 }));
/** Folders whose real path is never answered while named here. */
const hanging = vi.hoisted(() => new Set<string>());
/** Folders whose real path is answered only after 100 ms while named here. */
const slowed = vi.hoisted(() => new Set<string>());
/** Links a listing shows besides what the folder holds, by folder, each with the text its readlink answers. */
const extra = vi.hoisted(() => new Map<string, Map<string, string>>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const linkEntry = (name: string): unknown => ({ name, isSymbolicLink: () => true, isDirectory: () => false });
  return {
    ...actual,
    readdir: (async (folder: string, options: unknown) => {
      if (failing.has(String(folder))) throw Object.assign(new Error(`EIO: ${String(folder)}`), { code: 'EIO' });
      if (closed.has(String(folder))) throw Object.assign(new Error(`EACCES: ${String(folder)}`), { code: 'EACCES' });
      const below = listings.below;
      if (below !== undefined && (folder === below || String(folder).startsWith(`${below}${path.sep}`))) {
        listings.count++;
        listings.onList?.();
      }
      listings.most = Math.max(listings.most, ++listings.inFlight);
      try {
        const entries = await (actual.readdir as (p: string, o: unknown) => Promise<unknown[]>)(folder, options);
        return [...entries, ...[...extra.get(String(folder))?.keys() ?? []].map(linkEntry)];
      } finally {
        listings.inFlight--;
      }
    }) as unknown as typeof actual.readdir,
    readlink: ((p: string) => {
      const text = extra.get(path.dirname(String(p)))?.get(path.basename(String(p)));
      return text !== undefined ? Promise.resolve(text) : actual.readlink(p);
    }) as typeof actual.readlink,
    realpath: ((p: string) => {
      if (hanging.has(String(p))) return new Promise(() => undefined);
      if (slowed.has(String(p))) return new Promise((resolve) => setTimeout(resolve, 100)).then(() => actual.realpath(p));
      return actual.realpath(p);
    }) as typeof actual.realpath,
  };
});

const made: string[] = [];
afterAll(() => {
  for (const folder of made) fs.rmSync(folder, { recursive: true, force: true });
});

const tmp = (prefix: string): string => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(folder);
  return folder;
};

const link = (target: string, at: string): void => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, 'junction');
};

const fsutil = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'fsutil.exe');
/** A scratch folder whose names Windows compares with case, as WSL makes one; undefined where fsutil cannot make it. */
const caseSensitive = ((): string | undefined => {
  if (process.platform !== 'win32') return undefined;
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-li-case-')));
  try {
    execFileSync(fsutil, ['file', 'setCaseSensitiveInfo', folder, 'enable'], { stdio: 'ignore' });
  } catch {
    fs.rmdirSync(folder);
    return undefined;
  }
  // the flag is cleared before the folder goes, once no two names in it differ only in case
  afterAll(() => {
    for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true, force: true });
    execFileSync(fsutil, ['file', 'setCaseSensitiveInfo', folder, 'disable'], { stdio: 'ignore' });
    fs.rmdirSync(folder);
  });
  return folder;
})();

/** A tree watch the test drives: it reports what the test says, when it says it. */
function drivenWatchers(): TreeWatcherFactory & { changes: () => TreeChanges; ready: () => void } {
  let current: TreeChanges | undefined;
  let markReady = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  return {
    watchTree: (_root, changes) => {
      current = changes;
      return { ready, dispose: () => undefined };
    },
    changes: () => current!,
    ready: () => markReady(),
  };
}

/** Tree watches the test drives, by root: each is ready at once and reports what the test says. */
function drivenTrees(): TreeWatcherFactory & { changes: (root: string) => TreeChanges; open: () => string[] } {
  const opened = new Map<string, TreeChanges>();
  return {
    watchTree: (root, changes) => {
      opened.set(root, changes);
      return { ready: Promise.resolve(), dispose: () => opened.delete(root) };
    },
    changes: (root) => opened.get(root)!,
    open: () => [...opened.keys()].sort(),
  };
}

/** Tree watches that cannot see every change, so each use validates the walk. */
function pollingTrees(): TreeWatcherFactory {
  return {
    watchTree: (_root, changes) => {
      changes.unwatchable();
      return { ready: Promise.resolve(), dispose: () => undefined };
    },
  };
}

const quietLog = (): void => undefined;
/** `links` asked as a check asks it, which may keep the folder where none of `credentials` lies at, in or above it. */
const keeping = (index: LinkIndex, folder: string, left = MAX_WALKED_ENTRIES, credentials: readonly string[] = []): Promise<readonly IndexedLink[]> => index.links(folder, { left }, { credentials });
const same = (paths: readonly string[]): string[] => paths.map((p) => fs.realpathSync.native(p)).sort();
const budget = (): { left: number } => ({ left: MAX_WALKED_ENTRIES });
/** What the links below `folder` name, as `links` reads them. */
const targetsOf = async (index: LinkIndex, folder: string): Promise<string[]> => same((await index.links(folder, budget())).map((link) => link.target!));
const namedBy = (links: readonly IndexedLink[] | undefined): string[] | undefined => (links === undefined ? undefined : same(links.map((link) => link.target!)));

describe('LinkIndex', () => {
  afterEach(() => {
    failing.clear();
    listings.below = undefined;
  });

  it('waits for a tracked folder\'s first walk, then answers from it and from memory', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    fs.mkdirSync(path.join(project, 'src', 'deep'), { recursive: true });
    link(outside, path.join(project, 'src', 'deep', 'out'));
    link(path.join(project, 'src'), path.join(project, 'inner'));
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    expect(index.linksNow(project)).toBeUndefined();
    let answered: string[] | undefined;
    const links = targetsOf(index, project).then((found) => {
      answered = found;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBeUndefined();
    watchers.ready();
    await links;
    expect(answered).toEqual(same([outside, path.join(project, 'src')]));
    expect(namedBy(index.linksNow(path.join(project, 'src')))).toEqual([outside]);
    fs.mkdirSync(path.join(project, 'plain'));
    expect(index.linksNow(path.join(project, 'plain'))).toEqual([]);
    // a folder outside every tracked one only a walk at the time of the call reads
    expect(index.linksNow(outside)).toBeUndefined();
  });

  it('follows reported changes: a link made, retargeted and removed', async () => {
    const first = tmp('dam-li-a-');
    const second = tmp('dam-li-b-');
    const project = tmp('dam-li-proj-');
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    watchers.ready();
    expect(await targetsOf(index, project)).toEqual([]);
    const at = path.join(project, 'l');
    link(first, at);
    watchers.changes().changed(at, true);
    expect(await targetsOf(index, project)).toEqual([first]);
    fs.rmSync(at, { recursive: false, force: true });
    link(second, at);
    watchers.changes().changed(at, false);
    expect(await targetsOf(index, project)).toEqual([second]);
    fs.rmSync(at, { force: true });
    watchers.changes().changed(at, true);
    expect(await targetsOf(index, project)).toEqual([]);
    // a folder moved in is walked for what it holds
    const moved = tmp('dam-li-moved-');
    link(first, path.join(moved, 'x', 'l'));
    fs.renameSync(moved, path.join(project, 'moved'));
    watchers.changes().changed(path.join(project, 'moved'), true);
    expect(await targetsOf(index, project)).toEqual([first]);
  });

  it('walks again after an overflow, and at the time of each check while unwatched', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    watchers.ready();
    expect(await targetsOf(index, project)).toEqual([]);
    link(outside, path.join(project, 'unreported'));
    expect(await targetsOf(index, project)).toEqual([]);
    watchers.changes().rescan();
    expect(await targetsOf(index, project)).toEqual([outside]);
    watchers.changes().unwatched();
    link(outside, path.join(project, 'also'));
    fs.rmSync(path.join(project, 'unreported'), { force: true });
    expect(index.linksNow(project)).toBeUndefined();
    expect(await targetsOf(index, project)).toEqual([outside]);
  });

  it('walks a folder outside every tracked one at the time of the call, taking a tracked folder\'s links instead of entering it', async () => {
    const outside = tmp('dam-li-out-');
    const parent = tmp('dam-li-parent-');
    const project = path.join(parent, 'project');
    link(outside, path.join(project, 'deep', 'l'));
    link(outside, path.join(parent, 'beside'));
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    watchers.ready();
    expect(await targetsOf(index, project)).toEqual([outside]);
    // a link made below the tracked folder and not reported yet is not read by the walk of its parent
    link(outside, path.join(project, 'unreported'));
    expect(await targetsOf(index, parent)).toEqual([outside, outside]);
    // a walk stops undecided past its budget of entries
    await expect(index.links(parent, { left: 1 })).rejects.toBeInstanceOf(LinksUnknown);
  });

  it('closes every watch when disposed, and tracks nothing after', async () => {
    const project = tmp('dam-li-proj-');
    const disposed: string[] = [];
    const watchers: TreeWatcherFactory = {
      watchTree: (root) => ({ ready: Promise.resolve(), dispose: () => disposed.push(root) }),
    };
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    expect(await targetsOf(index, project)).toEqual([]);
    index.dispose();
    expect(disposed).toEqual([project]);
    index.track(project);
    expect(await targetsOf(index, project)).toEqual([]);
    expect(disposed).toEqual([project]);
    expect(index.linksNow(project)).toBeUndefined();
  });

  it('cannot decide when a folder cannot be listed', async () => {
    const project = tmp('dam-li-proj-');
    fs.mkdirSync(path.join(project, 'broken'));
    failing.add(path.join(project, 'broken'));
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    await expect(index.links(project, budget())).rejects.toThrow(/EIO/);
    index.track(project);
    watchers.ready();
    await expect(index.links(project, budget())).rejects.toBeInstanceOf(LinksUnknown);
    failing.clear();
    expect(await targetsOf(index, project)).toEqual([]);
  });

  it('keeps a tracked folder current through the host\'s tree watch', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    const index = new LinkIndex({ watchers: nodeTreeWatchers(quietLog, { subscribe: subscribeTree }), log: quietLog });
    const tracked = index.track(project);
    try {
      expect(await targetsOf(index, project)).toEqual([]);
      link(outside, path.join(project, 'a', 'l'));
      await vi.waitFor(async () => expect(await targetsOf(index, project)).toEqual([outside]), { timeout: 5000, interval: 50 });
      fs.rmSync(path.join(project, 'a'), { recursive: true, force: true });
      await vi.waitFor(async () => expect(await targetsOf(index, project)).toEqual([]), { timeout: 5000, interval: 50 });
    } finally {
      tracked.dispose();
    }
  });

  it('keeps a folder a tracked folder\'s link leads into: walked once, past the budget of a walk at check time, and kept current by its own watch', async () => {
    const outside = tmp('dam-li-out-');
    for (let k = 0; k < 5; k++) fs.writeFileSync(path.join(outside, `f${k}`), 'x');
    const other = tmp('dam-li-other-');
    link(other, path.join(outside, 'a', 'b', 'l'));
    const project = tmp('dam-li-proj-');
    link(outside, path.join(project, 'node_modules', 'pkg'));
    const watchers = drivenTrees();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    expect(await targetsOf(index, project)).toEqual([outside]);
    expect(index.linksNow(outside)).toBeUndefined();
    expect(namedBy(await keeping(index, outside, 1))).toEqual([other]);
    expect(watchers.open()).toEqual([outside, project].sort());
    listings.below = outside;
    listings.count = 0;
    expect(namedBy(index.linksNow(outside))).toEqual([other]);
    expect(namedBy(await keeping(index, path.join(outside, 'a'), 1))).toEqual([other]);
    expect(listings.count).toBe(0);
    link(project, path.join(outside, 'back'));
    watchers.changes(outside).changed(path.join(outside, 'back'), true);
    expect(await targetsOf(index, outside)).toEqual(same([other, project]));
  });

  it('does not keep a folder holding a credential or a tracked folder, and keeps one a check names until no check has read it for a while', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const secret = tmp('dam-li-secret-');
      fs.writeFileSync(path.join(secret, 'auth.json'), '{"fake": true}\n');
      fs.mkdirSync(path.join(secret, 'x'));
      const parent = tmp('dam-li-parent-');
      const project = path.join(parent, 'project');
      fs.mkdirSync(path.join(parent, 'beside'));
      link(secret, path.join(project, 'secret'));
      link(parent, path.join(project, 'up'));
      const loose = tmp('dam-li-loose-');
      fs.mkdirSync(path.join(loose, 'x'));
      fs.mkdirSync(path.join(loose, 'y'));
      const watchers = drivenTrees();
      const index = new LinkIndex({ watchers, log: quietLog });
      index.track(project);
      expect(await targetsOf(index, project)).toEqual(same([secret, parent]));
      for (const folder of [secret, parent]) {
        await expect(keeping(index, folder, 1, [path.join(secret, 'auth.json')])).rejects.toBeInstanceOf(LinksUnknown);
        expect(index.linksNow(folder)).toBeUndefined();
      }
      // read each time a check asks, so a credential the last check did not know of counts at once
      const later = tmp('dam-li-later-');
      fs.mkdirSync(path.join(later, 'x'));
      fs.mkdirSync(path.join(later, 'y'));
      await expect(keeping(index, later, 1, [path.join(later, 'x', 'auth.json')])).rejects.toBeInstanceOf(LinksUnknown);
      expect(await keeping(index, loose, 1)).toEqual([]);
      expect(index.linksNow(loose)).toEqual([]);
      expect(watchers.open()).toEqual([loose, project].sort());
      vi.advanceTimersByTime(NAMED_IDLE_MS - 1000);
      expect(index.linksNow(loose)).toEqual([]);
      vi.advanceTimersByTime(NAMED_IDLE_MS - 1000);
      expect(watchers.open()).toEqual([loose, project].sort());
      vi.advanceTimersByTime(2000);
      expect(watchers.open()).toEqual([project]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a folder inside a kept one from it, and takes kept folders into one that holds them without walking them again', async () => {
    const store = tmp('dam-li-store-');
    const a = path.join(store, 'a');
    const b = path.join(store, 'b');
    const elsewhere = tmp('dam-li-else-');
    link(elsewhere, path.join(a, 'deep', 'l'));
    fs.mkdirSync(b);
    const project = tmp('dam-li-proj-');
    link(a, path.join(project, 'to-a'));
    link(path.join(a, 'deep'), path.join(project, 'to-deep'));
    link(b, path.join(project, 'to-b'));
    const watchers = drivenTrees();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    await targetsOf(index, project);
    expect(namedBy(await keeping(index, a))).toEqual([elsewhere]);
    expect(namedBy(await keeping(index, path.join(a, 'deep')))).toEqual([elsewhere]);
    expect(await keeping(index, b)).toEqual([]);
    expect(watchers.open()).toEqual([a, b, project].sort());
    link(store, path.join(project, 'to-store'));
    watchers.changes(project).changed(path.join(project, 'to-store'), true);
    await targetsOf(index, project);
    listings.below = a;
    listings.count = 0;
    expect(namedBy(await keeping(index, store))).toEqual([elsewhere]);
    expect(listings.count).toBe(0);
    expect(watchers.open()).toEqual([project, store].sort());
    expect(namedBy(index.linksNow(a))).toEqual([elsewhere]);
  });

  it('drops a kept folder once no link leads into it from a tracked folder, directly or through kept ones', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const first = tmp('dam-li-first-');
      const second = tmp('dam-li-second-');
      const third = tmp('dam-li-third-');
      link(third, path.join(first, 'l3'));
      const project = tmp('dam-li-proj-');
      link(first, path.join(project, 'l1'));
      link(second, path.join(project, 'l2'));
      const watchers = drivenTrees();
      const index = new LinkIndex({ watchers, log: quietLog });
      const tracked = index.track(project);
      await targetsOf(index, project);
      for (const folder of [first, second, third]) await keeping(index, folder);
      expect(watchers.open()).toEqual([first, second, third, project].sort());
      fs.rmSync(path.join(project, 'l1'), { force: true });
      watchers.changes(project).changed(path.join(project, 'l1'), true);
      expect(await targetsOf(index, project)).toEqual([second]);
      vi.advanceTimersByTime(10_000);
      expect(watchers.open()).toEqual([second, project].sort());
      tracked.dispose();
      vi.advanceTimersByTime(10_000);
      expect(watchers.open()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('walks a folder at the time of the check once the kept folders are at their bound', async () => {
    const many = tmp('dam-li-many-');
    const project = tmp('dam-li-proj-');
    const targets = Array.from({ length: MAX_KEPT_FOLDERS + 1 }, (_, k) => path.join(many, `t${k}`));
    for (const [k, target] of targets.entries()) {
      fs.mkdirSync(target);
      link(target, path.join(project, `l${k}`));
    }
    // a folder the index refuses holds no watch, so it takes no place among the kept ones
    const refused = path.join(many, 'refused');
    fs.mkdirSync(refused);
    link(refused, path.join(project, 'l-refused'));
    const index = new LinkIndex({ watchers: drivenTrees(), log: quietLog });
    index.track(project);
    await targetsOf(index, project);
    expect(await keeping(index, refused, MAX_WALKED_ENTRIES, [path.join(refused, 'auth.json')])).toEqual([]);
    for (const target of targets) expect(await keeping(index, target)).toEqual([]);
    expect(targets.filter((target) => index.linksNow(target) !== undefined)).toHaveLength(MAX_KEPT_FOLDERS);
    expect(index.linksNow(targets.at(-1)!)).toBeUndefined();
  });

  it('keeps both of two links whose names differ only in case, as a case-sensitive folder holds them', async () => {
    const first = tmp('dam-li-first-');
    const second = tmp('dam-li-second-');
    const project = tmp('dam-li-proj-');
    extra.set(project, new Map([['Link', first], ['link', second]]));
    try {
      const watchers = drivenWatchers();
      const index = new LinkIndex({ watchers, log: quietLog });
      index.track(project);
      watchers.ready();
      expect(await targetsOf(index, project)).toEqual(same([first, second]));
    } finally {
      extra.clear();
    }
  });

  it('reads whether link text climbs after a name, which the system climbs from where that name leads', () => {
    for (const text of ['l/../agent', '/home/u/l/../x', 'a/b/..', './l/../x']) expect({ text, climbs: climbsPastName(text, 'linux') }).toEqual({ text, climbs: true });
    for (const text of ['../x', '../../a/b', '/a/b', 'a/./b', './../x', '..']) expect({ text, climbs: climbsPastName(text, 'linux') }).toEqual({ text, climbs: false });
    // Windows applies a link's `..` to its text
    expect(climbsPastName('l\\..\\agent', 'win32')).toBe(false);
    expect(climbsPastName('l/../agent', 'darwin')).toBe(true);
  });

  it('marks a link whose text climbs after a name', async () => {
    const project = tmp('dam-li-proj-');
    extra.set(project, new Map([['evil', 'l/../agent'], ['plain', '../x']]));
    try {
      const found = await new LinkIndex({ watchers: drivenTrees(), log: quietLog }).links(project, budget());
      const climbs = Object.fromEntries(found.map((link) => [path.basename(link.path), link.climbs]));
      expect(climbs).toEqual({ evil: process.platform !== 'win32', plain: false });
    } finally {
      extra.clear();
    }
  });

  it.runIf(process.platform === 'win32')('reads an indexed link again at each use, as Windows retargets one in place unreported (win32)', async () => {
    const first = tmp('dam-li-a-');
    const second = tmp('dam-li-b-');
    const project = tmp('dam-li-proj-');
    link(first, path.join(project, 'l'));
    const index = new LinkIndex({ watchers: drivenTrees(), log: quietLog });
    index.track(project);
    expect(await targetsOf(index, project)).toEqual([first]);
    fs.rmSync(path.join(project, 'l'), { force: true });
    link(second, path.join(project, 'l'));
    expect(await targetsOf(index, project)).toEqual([second]);
    // a decision takes where links are from memory, and what each names only as read again at its fetch
    const reads = new LinkReads(index);
    await index.checkRoots();
    const held = reads.linksBelow(project)!;
    expect(held.map((found) => reads.now(found))).toEqual([undefined]);
    expect(reads.lacks).toBe(true);
    await reads.fetch();
    expect(namedBy(held.map((found) => reads.now(found)!))).toEqual([second]);
  });

  it('indexes a tracked folder anew once it is removed and made again, or renamed, which no watch reports everywhere', async () => {
    const first = tmp('dam-li-a-');
    const second = tmp('dam-li-b-');
    const parent = tmp('dam-li-parent-');
    const project = path.join(parent, 'project');
    link(first, path.join(project, 'l'));
    const index = new LinkIndex({ watchers: drivenTrees(), log: quietLog });
    index.track(project);
    expect(await targetsOf(index, project)).toEqual([first]);
    fs.rmSync(project, { recursive: true, force: true });
    link(second, path.join(project, 'other'));
    expect(await targetsOf(index, project)).toEqual([second]);
    // a check's own decision reads from memory only once the folder is found in place after it started
    const since = performance.now();
    expect(index.linksNow(project, false, since)).toBeUndefined();
    await index.checkRoots();
    expect(namedBy(index.linksNow(project, false, since))).toEqual([second]);
    fs.renameSync(project, path.join(parent, 'moved'));
    expect(await targetsOf(index, project)).toEqual([]);
    await index.checkRoots();
    expect(index.linksNow(project)).toBeUndefined();
  });

  it('walks a tracked folder found replaced only once its new watch is open, so the walk enters each folder for it', async () => {
    const parent = tmp('dam-li-parent-');
    const project = path.join(parent, 'project');
    fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
    const entered: string[][] = [];
    const watchers: TreeWatcherFactory = {
      watchTree: () => {
        const into: string[] = [];
        entered.push(into);
        return { ready: Promise.resolve(), enter: (folder) => into.push(folder), dispose: () => undefined };
      },
    };
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    await index.links(project, budget());
    fs.rmSync(project, { recursive: true });
    fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
    slowed.add(project);
    try {
      await index.links(project, budget());
    } finally {
      slowed.clear();
    }
    expect(entered.length).toBe(2);
    expect(entered[1]).toContain(path.join(project, 'sub'));
  });

  it('walks a folder closed when walked once a change is reported there, as inotify reports its mode changed', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    const shut = path.join(project, 'shut');
    link(outside, path.join(shut, 'l'));
    closed.add(shut);
    try {
      const watchers = drivenWatchers();
      const index = new LinkIndex({ watchers, log: quietLog });
      index.track(project);
      watchers.ready();
      expect(await targetsOf(index, project)).toEqual([]);
      closed.delete(shut);
      watchers.changes().changed(shut, false);
      expect(await targetsOf(index, project)).toEqual([outside]);
    } finally {
      closed.clear();
    }
  });

  it('walks a polled folder closed when walked again at each validation', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    const shut = path.join(project, 'shut');
    link(outside, path.join(shut, 'l'));
    // changed long before the walk, so no folder is listed again for a change its time stamp's precision may hide
    const old = new Date(Date.now() - 3_600_000);
    for (const folder of [project, shut]) fs.utimesSync(folder, old, old);
    closed.add(shut);
    try {
      const index = new LinkIndex({ watchers: pollingTrees(), log: quietLog });
      index.track(project);
      expect(await targetsOf(index, project)).toEqual([]);
      closed.delete(shut);
      expect(await targetsOf(index, project)).toEqual([outside]);
    } finally {
      closed.clear();
    }
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('keeps one copy of the links below a folder renamed in case only (win32, darwin)', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    link(outside, path.join(project, 'Foo', 'l'));
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    watchers.ready();
    expect(await targetsOf(index, project)).toEqual([outside]);
    fs.renameSync(path.join(project, 'Foo'), path.join(project, 'foo'));
    watchers.changes().changed(path.join(project, 'Foo'), true);
    watchers.changes().changed(path.join(project, 'foo'), true);
    const found = await index.links(project, budget());
    expect(found.map((link) => path.relative(project, link.path))).toEqual([path.join('foo', 'l')]);
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('answers a folder asked in another case from its index once an lstat finds it the same folder (win32, darwin)', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    link(outside, path.join(project, 'sub', 'l'));
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    watchers.ready();
    await index.links(project, budget());
    const other = path.join(path.dirname(project), path.basename(project).toUpperCase());
    expect(index.linksNow(other)).toBeUndefined();
    listings.below = other;
    listings.count = 0;
    expect(await targetsOf(index, other)).toEqual([outside]);
    expect(listings.count).toBe(0);
  });

  // macOS's hub leaves such a tree unwatched while its root is spelled otherwise, and the rename keeps the folder's inode
  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('opens anew under its new spelling an unwatched folder renamed in case only (win32, darwin)', async () => {
    const outside = tmp('dam-li-out-');
    const parent = tmp('dam-li-respelled-');
    const before = path.join(parent, 'Proj');
    const after = path.join(parent, 'proj');
    link(outside, path.join(before, 'l'));
    const trees = drivenTrees();
    const index = new LinkIndex({ watchers: trees, log: quietLog });
    index.track(before);
    expect(await targetsOf(index, before)).toEqual([outside]);
    fs.renameSync(before, after);
    trees.changes(before).unwatched();
    await index.checkRoots();
    expect(await targetsOf(index, before)).toEqual([outside]);
    expect(trees.open()).toEqual([after]);
    expect(namedBy(index.linksNow(after))).toEqual([outside]);
  });

  it.runIf(caseSensitive !== undefined)('answers each of two folders whose names differ only in case with its own links (win32)', async () => {
    const outside = tmp('dam-li-out-');
    const folder = caseSensitive!;
    fs.mkdirSync(path.join(folder, 'A'));
    link(outside, path.join(folder, 'a', 's'));
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(path.join(folder, 'A'));
    watchers.ready();
    expect(await index.links(path.join(folder, 'A'), budget())).toEqual([]);
    expect(index.linksNow(path.join(folder, 'a'))).toBeUndefined();
    expect(await targetsOf(index, path.join(folder, 'a'))).toEqual([outside]);
    const reads = new LinkReads(index);
    await index.checkRoots();
    expect(reads.linksBelow(path.join(folder, 'A'))).toEqual([]);
    expect(reads.linksBelow(path.join(folder, 'a'))).toBeUndefined();
    index.dispose();
  });

  it('answers only the links directly in a folder for a reader that goes no deeper, from its index or one listing', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    link(outside, path.join(project, 'top'));
    link(outside, path.join(project, 'a', 'b', 'deep'));
    const index = new LinkIndex({ watchers: drivenTrees(), log: quietLog });
    const loose = tmp('dam-li-loose-');
    link(outside, path.join(loose, 'top'));
    for (let k = 0; k < 20; k++) fs.mkdirSync(path.join(loose, `d${k}`, 'e'), { recursive: true });
    listings.below = loose;
    listings.count = 0;
    expect((await index.links(loose, { left: 25 }, { shallow: true })).map((found) => path.basename(found.path))).toEqual(['top']);
    expect(listings.count).toBe(1);
    index.track(project);
    await targetsOf(index, project);
    expect(index.linksNow(project, true)?.map((found) => path.basename(found.path))).toEqual(['top']);
    expect((await index.links(path.join(project, 'a'), budget(), { shallow: true }))).toEqual([]);
  });

  it('stops a walk once its folder is dropped', async () => {
    const project = tmp('dam-li-proj-');
    for (let k = 0; k < 200; k++) fs.mkdirSync(path.join(project, `d${k}`));
    const index = new LinkIndex({ watchers: drivenTrees(), log: quietLog });
    listings.below = project;
    listings.count = 0;
    const first = new Promise<void>((resolve) => {
      listings.onList = () => {
        listings.onList = undefined;
        index.dispose();
        resolve();
      };
    });
    index.track(project);
    await first;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(listings.count).toBeLessThan(20);
  });

  it('refuses to keep a folder whose walk passes its budget, so a check walks it at its time', async () => {
    const big = tmp('dam-li-big-');
    for (let k = 0; k < 10; k++) fs.mkdirSync(path.join(big, `d${k}`));
    const project = tmp('dam-li-proj-');
    link(big, path.join(project, 'big'));
    const watchers = drivenTrees();
    const index = new LinkIndex({ watchers, log: quietLog, keptEntries: 5 });
    index.track(project);
    await targetsOf(index, project);
    await expect(keeping(index, big, 8)).rejects.toBeInstanceOf(LinksUnknown);
    expect(await keeping(index, big, 20)).toEqual([]);
    expect(watchers.open()).toEqual([project]);
  });

  it('answers a folder while another tracked folder\'s real path is not known yet', async () => {
    const stuck = tmp('dam-li-stuck-');
    hanging.add(stuck);
    try {
      const project = tmp('dam-li-proj-');
      const outside = tmp('dam-li-out-');
      link(outside, path.join(project, 'l'));
      const index = new LinkIndex({ watchers: drivenTrees(), log: quietLog });
      index.track(stuck);
      index.track(project);
      expect(await targetsOf(index, project)).toEqual([outside]);
    } finally {
      hanging.clear();
    }
  });

  it('indexes a tracked folder that was missing once a check needs it', async () => {
    const parent = tmp('dam-li-parent-');
    const project = path.join(parent, 'later');
    const outside = tmp('dam-li-out-');
    const watchers = drivenTrees();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    expect(await index.links(parent, budget())).toEqual([]);
    link(outside, path.join(project, 'l'));
    expect(await targetsOf(index, project)).toEqual([outside]);
    expect(namedBy(index.linksNow(project))).toEqual([outside]);
    expect(watchers.open()).toEqual([project]);
  });

  it('validates a folder no watch can follow at each use, by the stamps its walk took', async () => {
    const outside = tmp('dam-li-out-');
    const project = tmp('dam-li-proj-');
    fs.mkdirSync(path.join(project, 'a', 'b'), { recursive: true });
    for (let k = 0; k < 30; k++) fs.mkdirSync(path.join(project, 'wide', `d${k}`), { recursive: true });
    // changed long before the walk, so no folder is listed again for a change its time stamp's precision may hide
    const old = new Date(Date.now() - 3_600_000);
    for (const folder of [project, path.join(project, 'a'), path.join(project, 'a', 'b'), path.join(project, 'wide'), ...Array.from({ length: 30 }, (_, k) => path.join(project, 'wide', `d${k}`))]) fs.utimesSync(folder, old, old);
    const watchers: TreeWatcherFactory = {
      watchTree: (_root, changes) => {
        changes.unwatchable();
        return { ready: Promise.resolve(), dispose: () => undefined };
      },
    };
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    expect(await targetsOf(index, project)).toEqual([]);
    expect(index.linksNow(project)).toBeUndefined();
    link(outside, path.join(project, 'a', 'b', 'l'));
    expect(await targetsOf(index, project)).toEqual([outside]);
    // only the folders whose stamps changed are listed again
    listings.below = path.join(project, 'wide');
    listings.count = 0;
    fs.rmSync(path.join(project, 'a', 'b', 'l'), { force: true });
    fs.renameSync(path.join(project, 'a'), path.join(project, 'moved'));
    link(outside, path.join(project, 'wide', 'd3', 'l'));
    expect(await targetsOf(index, project)).toEqual([outside]);
    expect(listings.count).toBe(1);
    fs.rmSync(path.join(project, 'wide'), { recursive: true, force: true });
    expect(await targetsOf(index, project)).toEqual([]);
  });

  it('bounds the listings of every walk together, and the folders one decision reads', async () => {
    const trees = Array.from({ length: 3 }, () => {
      const tree = tmp('dam-li-tree-');
      for (let k = 0; k < 40; k++) fs.mkdirSync(path.join(tree, `d${k}`, 'e'), { recursive: true });
      return tree;
    });
    const index = new LinkIndex({ watchers: drivenTrees(), log: quietLog });
    listings.most = 0;
    await Promise.all(trees.map((tree) => index.links(tree, budget())));
    expect(listings.most).toBeLessThanOrEqual(2);
    let asked = 0;
    const counting = { linksNow: () => undefined, links: async () => { asked++; return []; } } as unknown as LinkIndex;
    const reads = new LinkReads(counting);
    const folders = Array.from({ length: 4100 }, (_, k) => path.resolve(`/f${k}`));
    for (const folder of folders) reads.linksBelow(folder);
    await reads.fetch();
    expect(asked).toBe(4096);
    expect(reads.linksBelow(folders.at(-1)!)).toBeNull();
  });

  it('reads ahead behind only the links a run follows', async () => {
    const [root, near, far] = ['/root', '/near', '/far'].map((p) => path.resolve(p)) as [string, string, string];
    const found: IndexedLink[] = [{ path: path.join(root, 'n'), target: near, climbs: false }, { path: path.join(root, 'f'), target: far, climbs: false }];
    const read: string[] = [];
    const answering = { linksNow: () => undefined, links: async (folder: string) => { read.push(folder); return folder === root ? found : []; } } as unknown as LinkIndex;
    const place = async (paths: readonly string[]): Promise<Array<string | undefined>> => paths.map((p) => found.find((each) => each.path === p)?.target);
    const fetched = async (...askers: Array<((link: IndexedLink) => boolean) | undefined>): Promise<string[]> => {
      read.length = 0;
      const reads = new LinkReads(answering);
      for (const follows of askers) reads.linksBelow(root, false, follows);
      await reads.fetch(place);
      return read;
    };
    expect(await fetched(() => false)).toEqual([root]);
    expect(await fetched((link) => link.target === near)).toEqual([root, near]);
    expect(await fetched(() => false, (link) => link.target === far)).toEqual([root, far]);
    expect(await fetched(undefined)).toEqual([root, near, far]);
  });
});
