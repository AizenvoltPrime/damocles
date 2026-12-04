import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TreeWatcherFactory } from '../../../platform/tree-watcher';
import { LinkIndex, LinkReads, MAX_WALKED_ENTRIES, type RemoteFolder, type RemoteLinkSource } from '..';

/** Listings of the folders named here wait until the test lets them go; `listing` holds those waiting. */
const held = vi.hoisted(() => ({ folders: new Set<string>(), listing: new Set<string>(), release: undefined as (() => void) | undefined, waiting: undefined as Promise<void> | undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (folder: string, options: unknown) => {
      if (held.folders.has(String(folder))) {
        held.listing.add(String(folder));
        await held.waiting;
      }
      return (actual.readdir as (p: string, o: unknown) => Promise<unknown>)(folder, options);
    }) as unknown as typeof actual.readdir,
  };
});

// a held walk keeps one of the process's walk slots past a test that timed out, whose own cleanup never ran
afterEach(() => {
  held.release?.();
  held.folders = new Set();
  held.listing = new Set();
  vi.restoreAllMocks();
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

/** Watches that count their trees and see nothing. */
function countedWatchers(): TreeWatcherFactory & { readonly trees: string[] } {
  const trees: string[] = [];
  return {
    trees,
    watchTree: (root, changes) => {
      trees.push(root);
      changes.unwatched();
      return { ready: Promise.resolve(), dispose: () => undefined };
    },
  };
}

/** A remote the test answers for: the links below the folder it holds, each sync counted, failing while `down`. */
function fakeRemote(locations: () => readonly string[]): RemoteLinkSource & { syncs: number; known: Array<string | undefined>; down: boolean; released: number; placed: string[] } {
  const state = {
    syncs: 0,
    known: [] as Array<string | undefined>,
    down: false,
    released: 0,
    placed: [] as string[],
    place: async (real: string): Promise<RemoteFolder> => {
      state.placed.push(real);
      return {
        sync: async (known) => {
          state.syncs++;
          state.known.push(known);
          if (state.down) throw new Error('the app is not attached');
          const paths = [...locations()].sort();
          const digest = paths.join('|').padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'f');
          return known === digest ? { digest } : { digest, paths };
        },
        release: () => {
          state.released++;
        },
      };
    },
  };
  return state;
}

/** Watches that cannot see every change, as on WSL's mount of a Windows drive. */
const pollingTrees: TreeWatcherFactory = {
  watchTree: (_root, changes) => {
    changes.unwatchable();
    return { ready: Promise.resolve(), dispose: () => undefined };
  },
};

/** A scratch folder on a Windows drive this WSL distribution mounts, from Windows' %TEMP%; undefined elsewhere. */
const driveTemp = ((): string | undefined => {
  if (process.platform !== 'linux' || !fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) return undefined;
  try {
    const temp = execFileSync('cmd.exe', ['/c', 'echo %TEMP%'], { encoding: 'utf8', cwd: '/mnt/c', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return execFileSync('wslpath', ['-u', temp], { encoding: 'utf8' }).trim();
  } catch {
    return undefined;
  }
})();

const caseFolders: Array<{ readonly folder: string; readonly flag: (on: boolean) => void }> = [];
// the flag is cleared before the folder goes, once no two names in it differ only in case
afterAll(() => {
  for (const { folder, flag } of caseFolders) {
    for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true, force: true });
    flag(false);
    fs.rmdirSync(folder);
  }
});

/** A scratch folder on a Windows drive whose names compare with case, as `setfattr -n system.wsl_case_sensitive` makes one (WSL). */
function caseSensitiveOnDrive(): string {
  const folder = fs.mkdtempSync(path.join(driveTemp!, 'dam-lir-cs-'));
  const flag = (on: boolean): void => {
    try {
      execFileSync('setfattr', ['-n', 'system.wsl_case_sensitive', '-v', on ? '1' : '0', folder], { stdio: 'ignore' });
    } catch {
      // WSL 2's 9p mount refuses the attribute (EOPNOTSUPP, measured), so Windows' own fsutil sets it
      const windows = execFileSync('wslpath', ['-w', folder], { encoding: 'utf8' }).trim();
      execFileSync('/mnt/c/Windows/System32/fsutil.exe', ['file', 'setCaseSensitiveInfo', windows, on ? 'enable' : 'disable'], { stdio: 'ignore' });
    }
  };
  try {
    flag(true);
  } catch (err) {
    fs.rmdirSync(folder);
    throw err;
  }
  caseFolders.push({ folder, flag });
  return folder;
}

const quietLog = (): void => undefined;
const budget = (): { left: number } => ({ left: MAX_WALKED_ENTRIES });
const targets = async (index: LinkIndex, folder: string, since?: number): Promise<string[]> =>
  (await index.links(folder, budget(), since === undefined ? {} : { since })).map((found) => fs.realpathSync.native(found.target!)).sort();

describe('LinkIndex with a remote source', () => {
  it('takes a placed folder\'s links from its remote with no watch or walk, reading what each names at each use', async () => {
    const outside = tmp('dam-lir-out-');
    const other = tmp('dam-lir-other-');
    const project = tmp('dam-lir-proj-');
    link(outside, path.join(project, 'a', 'l'));
    const locations = ['a/l'];
    const remote = fakeRemote(() => locations);
    const watchers = countedWatchers();
    const index = new LinkIndex({ watchers, log: quietLog, remote });
    index.track(project);
    expect(await targets(index, project)).toEqual([outside]);
    expect(watchers.trees).toEqual([]);
    expect(remote.placed).toEqual([project]);
    // no answer from memory: each decision asks its remote first
    expect(index.linksNow(project)).toBeUndefined();
    // retargeted in place: read here at the use, as the remote gives only where links are
    fs.rmSync(path.join(project, 'a', 'l'));
    link(other, path.join(project, 'a', 'l'));
    expect(await targets(index, project)).toEqual([other]);
    index.dispose();
    expect(remote.released).toBe(1);
  });

  it('shows the next check every change the remote holds, asks once per decision, and sends the digest it holds', async () => {
    const outside = tmp('dam-lir-out-');
    const project = tmp('dam-lir-proj-');
    fs.mkdirSync(path.join(project, 'b'), { recursive: true });
    const locations: string[] = [];
    const remote = fakeRemote(() => locations);
    const index = new LinkIndex({ watchers: countedWatchers(), log: quietLog, remote });
    index.track(project);
    expect(await targets(index, project)).toEqual([]);
    link(outside, path.join(project, 'b', 'new'));
    locations.push('b/new');
    const since = performance.now();
    expect(await targets(index, project, since)).toEqual([outside]);
    const syncs = remote.syncs;
    // one decision's lookups share its ask
    expect(await targets(index, path.join(project, 'b'), since)).toEqual([outside]);
    expect(remote.syncs).toBe(syncs);
    expect(await targets(index, project)).toEqual([outside]);
    expect(remote.known.at(-1)).toMatch(/^[0-9a-f]{64}$/);
    // a check's own decision reads through the remote too, never from memory
    const reads = new LinkReads(index);
    expect(reads.linksBelow(project)).toBeUndefined();
    await reads.fetch();
    expect(reads.linksBelow(project)?.map((found) => fs.realpathSync.native(found.target!))).toEqual([outside]);
    index.dispose();
  });

  it('validates the folder at each use while its remote gives no answer, and takes the remote again once it answers', async () => {
    const outside = tmp('dam-lir-out-');
    const project = tmp('dam-lir-proj-');
    fs.mkdirSync(path.join(project, 'c'), { recursive: true });
    const locations: string[] = [];
    const remote = fakeRemote(() => locations);
    const index = new LinkIndex({ watchers: countedWatchers(), log: quietLog, remote, remoteRetryMs: 0 });
    index.track(project);
    expect(await targets(index, project)).toEqual([]);
    remote.down = true;
    // the remote never told of this link, and a stale list would miss it
    link(outside, path.join(project, 'c', 'unseen'));
    expect(await targets(index, project)).toEqual([outside]);
    fs.rmSync(path.join(project, 'c', 'unseen'));
    expect(await targets(index, project)).toEqual([]);
    remote.down = false;
    link(outside, path.join(project, 'c', 'back'));
    locations.push('c/back');
    const before = remote.syncs;
    expect(await targets(index, project)).toEqual([outside]);
    expect(remote.syncs).toBeGreaterThan(before);
    // answering again, it asks with no digest, so the answer carries every location
    expect(remote.known.at(-1)).toBeUndefined();
    index.dispose();
  });

  it('polls a folder whose remote names a location this side reads as a folder, whose contents no answer covers', async () => {
    const outside = tmp('dam-lir-out-');
    const project = tmp('dam-lir-proj-');
    link(outside, path.join(project, 'plain', 'inner', 'l'));
    const log = vi.fn();
    const index = new LinkIndex({ watchers: countedWatchers(), log, remote: fakeRemote(() => ['plain']) });
    index.track(project);
    expect(await targets(index, project)).toEqual([outside]);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/no answer from its remote/));
    index.dispose();
  });

  it('takes its remote\'s answer once it may ask again, rather than waiting out the walk that stands in for it', async () => {
    const outside = tmp('dam-lir-out-');
    const project = tmp('dam-lir-proj-');
    fs.mkdirSync(path.join(project, 'slow'));
    link(outside, path.join(project, 'l'));
    const remote = fakeRemote(() => ['l']);
    remote.down = true;
    const index = new LinkIndex({ watchers: countedWatchers(), log: quietLog, remote, remoteRetryMs: 100 });
    index.track(project);
    held.folders = new Set([path.join(project, 'slow')]);
    held.waiting = new Promise((resolve) => (held.release = resolve));
    const answer = targets(index, project);
    await vi.waitFor(() => expect(remote.syncs).toBe(1));
    remote.down = false;
    expect(await answer).toEqual([outside]);
    index.dispose();
  });

  it('asks its remote when the retry falls due between a pass\'s reads of the clock, rather than waiting out the walk that stands in for it', async () => {
    const outside = tmp('dam-lir-out-');
    const project = tmp('dam-lir-proj-');
    fs.mkdirSync(path.join(project, 'slow'));
    link(outside, path.join(project, 'l'));
    const remote = fakeRemote(() => ['l']);
    remote.down = true;
    // the clock stands still at the last of `reads`, giving the others first, one per read
    const start = performance.now();
    let reads = [start];
    vi.spyOn(performance, 'now').mockImplementation(() => (reads.length > 1 ? reads.shift()! : reads[0]!));
    const index = new LinkIndex({ watchers: countedWatchers(), log: quietLog, remote, remoteRetryMs: 50 });
    index.track(project);
    held.folders = new Set([path.join(project, 'slow')]);
    held.waiting = new Promise((resolve) => (held.release = resolve));
    const answer = targets(index, project);
    await vi.waitFor(() => expect(remote.syncs).toBe(1));
    remote.down = false;
    // the pass the retry timer wakes reads the retry not yet due, then due, as a timer that fires a fraction of a millisecond early does
    reads = [start + 49, start + 50];
    expect(await answer).toEqual([outside]);
    index.dispose();
  });

  it('leaves this computer\'s checks a walk slot while the walks of another computer\'s folders wait', async () => {
    const outside = tmp('dam-lir-out-');
    const first = tmp('dam-lir-first-');
    const second = tmp('dam-lir-second-');
    const local = tmp('dam-lir-local-');
    link(outside, path.join(local, 'l'));
    held.folders = new Set([first, second]);
    held.waiting = new Promise((resolve) => (held.release = resolve));
    const background = new LinkIndex({ watchers: { watchTree: () => ({ ready: Promise.resolve(), dispose: () => undefined }) }, log: quietLog, background: true });
    background.track(first);
    background.track(second);
    await vi.waitFor(() => expect(held.listing.size).toBeGreaterThan(0));
    expect(await targets(new LinkIndex({ watchers: countedWatchers(), log: quietLog }), local)).toEqual([outside]);
    background.dispose();
  });

  it('finds the links below a folder asked in another case on a Windows drive, which WSL\'s mount finds in any case', async () => {
    const outside = tmp('dam-lir-out-');
    const parent = tmp('dam-lir-case-');
    link(outside, path.join(parent, 'cs', 'proj', 'evil'));
    const asked = path.join(parent, 'CS', 'proj');
    // the folder as WSL 2 mounts a Windows drive, whose names compare without case
    const mountinfo = async (): Promise<string> => `1 0 0:1 / ${parent} rw - 9p C: rw,aname=drvfs;path=C:\\;uid=1000\n`;
    const relayed = new LinkIndex({ watchers: countedWatchers(), log: quietLog, remote: fakeRemote(() => ['cs/proj/evil']), mountinfo });
    relayed.track(parent);
    expect(await targets(relayed, asked)).toEqual([outside]);
    relayed.dispose();
    const polled = new LinkIndex({ watchers: pollingTrees, log: quietLog, mountinfo });
    polled.track(parent);
    expect(await targets(polled, parent)).toEqual([outside]);
    expect(await targets(polled, asked)).toEqual([outside]);
    // a link made since is found by the validation of the folder as asked
    link(outside, path.join(parent, 'cs', 'proj', 'later'));
    expect((await polled.links(asked, budget())).map((found) => path.basename(found.path)).sort()).toEqual(['evil', 'later']);
    polled.dispose();
  });

  it.runIf(driveTemp !== undefined)('answers each of two folders whose names differ only in case in a case-sensitive folder on a Windows drive with its own links (WSL)', async () => {
    const outside = tmp('dam-lir-out-');
    const parent = caseSensitiveOnDrive();
    fs.mkdirSync(path.join(parent, 'A'));
    link(outside, path.join(parent, 'a', 's'));
    const upper = path.join(parent, 'A');
    const lower = path.join(parent, 'a');
    const relayed = new LinkIndex({ watchers: countedWatchers(), log: quietLog, remote: fakeRemote(() => []) });
    relayed.track(upper);
    expect(await targets(relayed, upper)).toEqual([]);
    expect(await targets(relayed, lower)).toEqual([outside]);
    relayed.dispose();
    const polled = new LinkIndex({ watchers: pollingTrees, log: quietLog });
    polled.track(upper);
    expect(await targets(polled, upper)).toEqual([]);
    expect(await targets(polled, lower)).toEqual([outside]);
    polled.dispose();
  });

  it('watches a folder its source does not place, as before', async () => {
    const project = tmp('dam-lir-proj-');
    const watchers = countedWatchers();
    const index = new LinkIndex({ watchers, log: quietLog, remote: { place: async () => undefined } });
    index.track(project);
    await targets(index, project);
    expect(watchers.trees).toEqual([project]);
    index.dispose();
  });
});
