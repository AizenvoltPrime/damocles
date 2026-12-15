import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TreeChanges, TreeWatcherFactory } from '../../../platform/tree-watcher';
import { subscribeTree } from '../../fsevents-hub';
import { CredentialFiles, type CredentialFolder } from '../credential-files';
import { nodeTreeWatchers } from '../node-tree-watch';
import type { ReadRemoteName } from '../remote-links';
import { inSlot } from '../walk-slots';

/**
 * Listings a test makes fail, paths whose `lstat` a test holds back, every folder listed and every path read, and paths whose
 * `lstat` reports the device and inode of a removed file, as a file made after it took its inode.
 */
const disk = vi.hoisted(() => ({ failing: new Map<string, Error>(), held: new Map<string, Promise<void>>(), listed: [] as string[], touched: [] as string[], reused: new Map<string, fs.BigIntStats>() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      disk.listed.push(String(args[0]));
      disk.touched.push(String(args[0]));
      const failure = disk.failing.get(String(args[0]));
      if (failure !== undefined) throw failure;
      return actual.readdir(...args);
    },
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      disk.touched.push(String(args[0]));
      return actual.realpath(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      disk.touched.push(String(args[0]));
      await disk.held.get(String(args[0]));
      const stats = await actual.lstat(...args);
      const removed = disk.reused.get(String(args[0]));
      return removed === undefined ? stats : Object.assign(stats, { dev: removed.dev, ino: removed.ino, birthtimeNs: removed.birthtimeNs + 1n, ctimeNs: removed.ctimeNs + 1n });
    },
    readlink: async (...args: Parameters<typeof actual.readlink>) => {
      disk.touched.push(String(args[0]));
      return actual.readlink(...args);
    },
  };
});

const errorOf = (code: string): Error => Object.assign(new Error(code), { code });
const MOUNTINFO = fs.existsSync('/proc/self/mountinfo') ? fs.readFileSync('/proc/self/mountinfo', 'utf8') : '';
/** This process's mount table with `mounts` added after it, each `[mount point, type, device, super options]`. */
const mountedAt = (mounts: ReadonlyArray<readonly [string, string, bigint, string?]>): (() => Promise<string>) => async () => {
  const rows = mounts.map(([at, type, dev, options = 'rw'], k) => `${900 + k} 1 ${(dev >> 8n) & 0xfffn}:${(dev & 0xffn) | ((dev >> 12n) & ~0xffn)} / ${at} rw - ${type} server:/export ${options}\n`);
  return `${MOUNTINFO}${rows.join('')}`;
};

/** Watches a test drives by hand: each root's changes, and its readiness, which a test settles; with the pool each was opened in and the folders entered. */
function handWatchers(): { factory: TreeWatcherFactory; changes: (root: string) => TreeChanges; ready: (root: string) => void; pools: unknown[]; entered: string[] } {
  const watches = new Map<string, { changes: TreeChanges; ready: () => void }>();
  const pools: unknown[] = [];
  const entered: string[] = [];
  return {
    factory: {
      watchTree: (root, changes, pool) => {
        pools.push(pool);
        let ready = (): void => undefined;
        const settled = new Promise<void>((resolve) => {
          ready = resolve;
        });
        watches.set(root, { changes, ready });
        return { ready: settled, enter: (folder) => entered.push(folder), dispose: () => watches.delete(root) };
      },
    },
    changes: (root) => watches.get(root)!.changes,
    ready: (root) => watches.get(root)!.ready(),
    pools,
    entered,
  };
}

describe.skipIf(process.platform === 'win32')('the table of the files in each credential folder', () => {
  const made: string[] = [];
  const tables: CredentialFiles[] = [];
  afterEach(() => {
    vi.useRealTimers();
    disk.failing.clear();
    disk.held.clear();
    disk.listed.length = 0;
    disk.touched.length = 0;
    disk.reused.clear();
    for (const table of tables.splice(0)) table.dispose();
    for (const folder of made.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
  });
  const scratch = (parent = os.tmpdir()): string => {
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'credential-files-')));
    made.push(folder);
    return folder;
  };
  const file = (p: string, text = 'x'): string => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return p;
  };
  const tableOn = (watchers: TreeWatcherFactory, options: { mountinfo?: () => Promise<string>; readRemote?: ReadRemoteName; unwatchedReuseMs?: number; maxEntries?: number } = {}): CredentialFiles => {
    const table = new CredentialFiles({ watchers, log: () => undefined, mountinfo: async () => MOUNTINFO, ...options });
    tables.push(table);
    return table;
  };
  const whole = (folder: string): CredentialFolder[] => [{ folder }];

  it('treats a file with another name on the folder\'s device as the folder\'s while its first walk runs, then answers exactly', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'deep', 'id_ed25519'));
    const linked = path.join(root, 'project', 'copy');
    fs.mkdirSync(path.dirname(linked));
    fs.linkSync(key, linked);
    const pair = file(path.join(root, 'project', 'a.txt'));
    fs.linkSync(pair, path.join(root, 'project', 'b.txt'));
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    const reads = table.reads();
    expect(reads.names(linked)).toEqual({ indexing: keys });
    expect(await reads.namesLater(pair)).toEqual({ indexing: keys });
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
    expect(await table.reads().namesLater(pair)).toEqual({ names: [] });
    expect(table.reads().names(linked)).toEqual({ names: [key] });
  });

  it('answers that a file on a device no credential folder holds shares nothing, even while a walk runs', async () => {
    const shm = '/dev/shm';
    const root = scratch();
    const elsewhere = fs.existsSync(shm) ? scratch(shm) : undefined;
    if (elsewhere === undefined || fs.statSync(elsewhere).dev === fs.statSync(root).dev) return;
    const keys = path.join(root, 'keys');
    file(path.join(keys, 'k'));
    const lone = file(path.join(elsewhere, 'a'));
    fs.linkSync(lone, path.join(elsewhere, 'b'));
    const table = tableOn(handWatchers().factory);
    await table.follow(whole(keys));
    expect(await table.reads().namesLater(lone)).toEqual({ names: [] });
  });

  it('follows files made and removed in the folder as its watch reports them', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    fs.mkdirSync(keys);
    const table = tableOn(nodeTreeWatchers(() => undefined, { subscribe: subscribeTree }));
    await table.follow(whole(keys));
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    const plain = file(path.join(outside, 'p'));
    fs.linkSync(plain, path.join(outside, 'p2'));
    await vi.waitFor(async () => expect(await table.reads().namesLater(plain)).toEqual({ names: [] }));
    const key = file(path.join(keys, 'later', 'token.json'), '{}');
    const first = path.join(outside, 'first');
    const second = path.join(outside, 'second');
    fs.linkSync(key, first);
    fs.linkSync(key, second);
    await vi.waitFor(async () => expect(await table.reads().namesLater(first)).toEqual({ names: [key] }));
    fs.rmSync(path.join(keys, 'later'), { recursive: true });
    await vi.waitFor(async () => expect(await table.reads().namesLater(first)).toEqual({ names: [] }));
    expect(fs.lstatSync(first).nlink).toBe(2);
  });

  it('treats the folder\'s device as the folder\'s again after an overflow, until its rescan ends', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
    const added = file(path.join(keys, 'missed'));
    const missed = path.join(root, 'missed-link');
    fs.linkSync(added, missed);
    hand.changes(keys).rescan();
    expect(table.reads().names(missed)).toEqual({ indexing: keys });
    expect(await table.reads().namesLater(linked)).toEqual({ indexing: keys });
    await vi.waitFor(async () => expect(await table.reads().namesLater(missed)).toEqual({ names: [added] }));
  });

  it('walks the folder at the time of a check while no watch keeps it, so a change no watch reported counts', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    fs.mkdirSync(keys);
    const hand = handWatchers();
    const table = tableOn(hand.factory, { unwatchedReuseMs: 0 });
    await table.follow(whole(keys));
    hand.ready(keys);
    hand.changes(keys).unwatched();
    const key = file(path.join(keys, 'new'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    expect(await table.reads().namesLater(linked)).toEqual({ names: [key] });
    hand.changes(keys).unwatchable();
    fs.rmSync(key);
    const again = file(path.join(keys, 'again'));
    fs.linkSync(again, path.join(root, 'again-link'));
    fs.linkSync(again, path.join(root, 'again-link-2'));
    expect(await table.reads().namesLater(path.join(root, 'again-link'))).toEqual({ names: [again] });
  });

  it('knows no file of a folder that is missing, and indexes it once a later follow finds it', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const lone = file(path.join(root, 'a'));
    fs.linkSync(lone, path.join(root, 'b'));
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    expect(await table.reads().namesLater(lone)).toEqual({ names: [] });
    const key = file(path.join(keys, 'k'));
    fs.linkSync(key, path.join(root, 'k-link'));
    await table.follow(whole(keys));
    expect(await table.reads().namesLater(path.join(root, 'k-link'))).toEqual({ indexing: keys });
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(path.join(root, 'k-link'))).toEqual({ names: [key] }));
  });

  // ext4 gives a removed folder's inode to the next folder made, so device and inode alone take the new folder for the old
  it('reads a folder removed and made again anew, whatever inode it gets, as no watch reports it', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    fs.mkdirSync(keys);
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    hand.ready(keys);
    const lone = file(path.join(root, 'a'));
    fs.linkSync(lone, path.join(root, 'b'));
    await vi.waitFor(async () => expect(await table.reads().namesLater(lone)).toEqual({ names: [] }));
    fs.rmSync(keys, { recursive: true });
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'k-link');
    fs.linkSync(key, linked);
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
  });

  const walksOf = (folder: string): number => disk.listed.filter((listed) => listed === folder).length;
  const counted = (hand: ReturnType<typeof handWatchers>, opened: string[]): TreeWatcherFactory => ({
    watchTree: (root, changes, pool) => {
      opened.push(root);
      return hand.factory.watchTree(root, changes, pool);
    },
  });

  it('backs a failed walk off as a watch reopens, from 1 s, rather than walking the folder at each decision', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    disk.failing.set(keys, errorOf('EIO'));
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(() => expect(table.reads().namesLater(linked)).rejects.toThrow(/could not be read/));
    const failed = walksOf(keys);
    for (let k = 0; k < 5; k++) await table.follow(whole(keys));
    expect(walksOf(keys)).toBe(failed);
    await expect(table.reads().namesLater(linked)).rejects.toThrow(/could not be read/);
    disk.failing.delete(keys);
    vi.setSystemTime(Date.now() + 1_000);
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
  });

  it.skipIf(process.getuid?.() === 0)('leaves out a folder closed to this user, whose files it does not index, and answers for the rest', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'open', 'k'));
    const closed = path.dirname(file(path.join(keys, 'closed', 'x')));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    fs.chmodSync(closed, 0o000);
    try {
      await table.follow(whole(keys));
      hand.ready(keys);
      await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
    } finally {
      fs.chmodSync(closed, 0o755);
    }
  });

  // a chat in another user's home, whose .damocles is closed to this user, must still be able to place its control files
  it.skipIf(process.getuid?.() === 0)('places a path below a folder closed to this user as missing', async () => {
    const closed = path.dirname(file(path.join(scratch(), '.damocles', 'x')));
    const table = tableOn(handWatchers().factory);
    fs.chmodSync(closed, 0o000);
    try {
      expect(await table.placer()(path.join(closed, 'settings.local.json'))).toEqual({ missing: true });
    } finally {
      fs.chmodSync(closed, 0o755);
    }
  });

  it('reuses one walk for the checks of the next few seconds while no watch keeps the folder', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    fs.mkdirSync(keys);
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    hand.ready(keys);
    const lone = file(path.join(root, 'a'));
    fs.linkSync(lone, path.join(root, 'b'));
    await vi.waitFor(async () => expect(await table.reads().namesLater(lone)).toEqual({ names: [] }));
    hand.changes(keys).unwatchable();
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const before = walksOf(keys);
    expect(await table.reads().namesLater(linked)).toEqual({ names: [key] });
    expect(await table.reads().namesLater(linked)).toEqual({ names: [key] });
    expect(walksOf(keys)).toBe(before + 1);
  });

  it('takes no file for a removed one whose inode it took, while a walk read before the removal answers', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const removed = file(path.join(keys, 'id_ed25519'));
    const kept = file(path.join(keys, 'id_rsa'));
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    hand.ready(keys);
    hand.changes(keys).unwatchable();
    const linked = path.join(root, 'linked');
    fs.linkSync(kept, linked);
    expect(await table.reads().namesLater(linked)).toEqual({ names: [kept] });
    disk.reused.set(path.join(root, 'pair-a'), fs.lstatSync(removed, { bigint: true }));
    fs.rmSync(removed);
    const pair = file(path.join(root, 'pair-a'));
    fs.linkSync(pair, path.join(root, 'pair-b'));
    expect(await table.reads().namesLater(pair)).toEqual({ names: [] });
    expect(await table.reads().namesLater(linked)).toEqual({ names: [kept] });
  });

  it("treats the folder's devices as the folder's while it is opened again", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    disk.failing.set(keys, errorOf('EIO'));
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(() => expect(table.reads().namesLater(linked)).rejects.toThrow(/could not be read/));
    disk.failing.delete(keys);
    vi.setSystemTime(Date.now() + 60_000);
    let release = (): void => undefined;
    disk.held.set(keys, new Promise<void>((resolve) => {
      release = resolve;
    }));
    const following = table.follow(whole(keys));
    expect(await table.reads().namesLater(linked)).toEqual({ indexing: keys });
    expect(table.reads().names(linked)).toEqual({ indexing: keys });
    release();
    await following;
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
  });

  it('opens a replaced folder once for decisions that find it replaced at once', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    fs.mkdirSync(keys);
    const hand = handWatchers();
    const opened: string[] = [];
    const table = tableOn(counted(hand, opened));
    await table.follow(whole(keys));
    hand.ready(keys);
    fs.rmSync(keys, { recursive: true });
    fs.mkdirSync(keys);
    await Promise.all([table.follow(whole(keys)), table.follow(whole(keys))]);
    expect(opened).toEqual([keys, keys]);
  });

  // a share that stops answering holds each read of it, so a read of a folder there would hold libuv's pool
  it('places a folder on another computer by the mount table alone, reaches nothing there at any follow, and fails the check of a file with another name on its device', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const viaLink = path.join(root, 'via');
    fs.symlinkSync(keys, viaLink);
    const hand = handWatchers();
    const opened: string[] = [];
    const mounts: Array<readonly [string, string, bigint]> = [[keys, 'nfs4', fs.statSync(root, { bigint: true }).dev]];
    const table = tableOn(counted(hand, opened), { mountinfo: mountedAt(mounts) });
    const reached = (): string[] => disk.touched.filter((touched) => touched === keys || touched.startsWith(`${keys}/`));
    await table.follow(whole(keys));
    await table.follow(whole(keys));
    await table.follow(whole(viaLink));
    expect(await table.reads().namesLater(linked)).toEqual({ undecided: viaLink, cause: 'remote' });
    expect(table.reads().names(linked)).toEqual({ undecided: viaLink, cause: 'remote' });
    expect(opened).toEqual([]);
    expect(reached()).toEqual([]);
    const shm = '/dev/shm';
    const elsewhere = fs.existsSync(shm) ? scratch(shm) : undefined;
    if (elsewhere !== undefined && fs.statSync(elsewhere).dev !== fs.statSync(root).dev) {
      const lone = file(path.join(elsewhere, 'a'));
      fs.linkSync(lone, path.join(elsewhere, 'b'));
      expect(await table.reads().namesLater(lone)).toEqual({ names: [] });
    }
    // unmounted, it is read anew by the next follow
    mounts.length = 0;
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
  });

  it('answers that a folder is being read while a change reported in it is not applied yet', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    fs.mkdirSync(keys);
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    hand.ready(keys);
    const lone = file(path.join(root, 'a'));
    fs.linkSync(lone, path.join(root, 'b'));
    await vi.waitFor(async () => expect(await table.reads().namesLater(lone)).toEqual({ names: [] }));
    const key = file(path.join(keys, 'new'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    hand.changes(keys).changed(key, true);
    expect(table.reads().names(linked)).toEqual({ indexing: keys });
    await vi.waitFor(() => expect(table.reads().names(linked)).toEqual({ names: [key] }));
  });

  it('holds, of a folder filtered by names, only the entries directly in it whose name starts with one, and all below them', async () => {
    const root = scratch();
    const agent = path.join(root, 'agent');
    const auth = file(path.join(agent, 'auth.json'));
    const lock = file(path.join(agent, 'auth.json.lock'));
    const below = file(path.join(agent, 'auth.json.d', 'part'));
    const models = file(path.join(agent, 'models.json-wal'));
    const session = file(path.join(agent, 'sessions', 's.jsonl'));
    const linkOf = (target: string): string => {
      const link = path.join(root, `link-${path.basename(target)}`);
      fs.linkSync(target, link);
      return link;
    };
    const [authLink, lockLink, belowLink, modelsLink, sessionLink] = [linkOf(auth), linkOf(lock), linkOf(below), linkOf(models), linkOf(session)];
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow([{ folder: agent, names: ['auth.json'] }, { folder: agent, names: ['models.json'] }]);
    expect(table.reads().names(sessionLink)).toEqual({ indexing: path.join(agent, 'auth.json') });
    hand.ready(agent);
    await vi.waitFor(async () => expect(await table.reads().namesLater(authLink)).toEqual({ names: [auth] }));
    const reads = table.reads();
    expect(await reads.namesLater(lockLink)).toEqual({ names: [lock] });
    expect(await reads.namesLater(belowLink)).toEqual({ names: [below] });
    expect(await reads.namesLater(modelsLink)).toEqual({ names: [models] });
    expect(await reads.namesLater(sessionLink)).toEqual({ names: [] });
    expect(hand.entered).toEqual([agent, path.join(agent, 'auth.json.d')]);
    expect(hand.pools).toEqual(['credentials']);
    const wal = file(path.join(agent, 'auth.json-wal'));
    const walLink = linkOf(wal);
    const later = file(path.join(agent, 'sessions', 'later.jsonl'));
    const laterLink = linkOf(later);
    hand.changes(agent).changed(wal, true);
    hand.changes(agent).changed(later, true);
    await vi.waitFor(async () => expect(await table.reads().namesLater(walLink)).toEqual({ names: [wal] }));
    expect(await table.reads().namesLater(laterLink)).toEqual({ names: [] });
  });

  it('answers a filtered folder below a whole one from the whole one\'s table, and a whole one below a filtered one from its own', async () => {
    const root = scratch();
    const home = path.join(root, 'home');
    const npmrc = file(path.join(home, '.npmrc'));
    const key = file(path.join(home, '.damocles', 'ssh', 'id'));
    const inside = file(path.join(home, '.damocles', 'ssh', 'agent', 'auth.json'));
    const linkOf = (target: string): string => {
      const link = path.join(root, `link-${path.basename(target)}`);
      fs.linkSync(target, link);
      return link;
    };
    const [npmrcLink, keyLink, insideLink] = [linkOf(npmrc), linkOf(key), linkOf(inside)];
    const hand = handWatchers();
    const opened: string[] = [];
    const table = tableOn(counted(hand, opened));
    const ssh = path.join(home, '.damocles', 'ssh');
    await table.follow([{ folder: home, names: ['.npmrc'] }, { folder: ssh }, { folder: path.join(ssh, 'agent'), names: ['auth.json'] }]);
    expect(opened.sort()).toEqual([home, ssh]);
    hand.ready(home);
    hand.ready(ssh);
    await vi.waitFor(async () => expect(await table.reads().namesLater(npmrcLink)).toEqual({ names: [npmrc] }));
    await vi.waitFor(async () => expect(await table.reads().namesLater(keyLink)).toEqual({ names: [key] }));
    expect(await table.reads().namesLater(insideLink)).toEqual({ names: [inside] });
  });

  it('keeps a filtered folder\'s watch to its names, and watches a whole folder at every depth', async () => {
    const root = scratch();
    const agent = path.join(root, 'agent');
    fs.mkdirSync(agent);
    const keys = path.join(root, 'keys');
    fs.mkdirSync(keys);
    const asked: unknown[] = [];
    const hand = handWatchers();
    const table = tableOn({ watchTree: (root, changes, pool, names) => (asked.push([root, names]), hand.factory.watchTree(root, changes, pool)) });
    await table.follow([{ folder: agent, names: ['auth.json'] }, { folder: keys }]);
    expect(asked.sort()).toEqual([[agent, ['auth.json']], [keys, undefined]]);
  });

  // a home folder whose users are mounted from elsewhere, with this user's own on a local disk
  it('places a folder by the mount holding it, reading an indirect automount\'s own folder above it', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const dev = fs.statSync(root, { bigint: true }).dev;
    const hand = handWatchers();
    const table = tableOn(hand.factory, { mountinfo: mountedAt([[path.dirname(root), 'autofs', dev + 1n, 'rw,fd=7,indirect'], [root, 'ext4', dev]]) });
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
  });

  it('places by lstat alone, logging once, where this process may not read its mount table, and fails a placement for any other read error', async () => {
    for (const code of ['ENOENT', 'EACCES', 'EPERM']) {
      const root = scratch();
      const keys = path.join(root, 'keys');
      const key = file(path.join(keys, 'k'));
      const linked = path.join(root, 'linked');
      fs.linkSync(key, linked);
      const logged: string[] = [];
      const hand = handWatchers();
      const table = new CredentialFiles({ watchers: hand.factory, log: (line) => logged.push(line), mountinfo: () => Promise.reject(errorOf(code)) });
      tables.push(table);
      await table.follow(whole(keys));
      await table.follow(whole(keys));
      hand.ready(keys);
      await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
      expect(logged.filter((line) => line.includes('mount table'))).toHaveLength(1);
    }
    const failing = tableOn(handWatchers().factory, { mountinfo: () => Promise.reject(errorOf('EIO')) });
    await expect(failing.placer()(scratch())).rejects.toThrow('EIO');
  });

  it('counts only the device it is placed on once the folder lies on another computer, whose table no walk builds', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const pair = file(path.join(root, 'pair-a'));
    fs.linkSync(pair, path.join(root, 'pair-b'));
    const mounts: Array<readonly [string, string, bigint]> = [];
    const hand = handWatchers();
    const table = tableOn(hand.factory, { mountinfo: mountedAt(mounts) });
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
    mounts.push([keys, 'nfs4', fs.statSync(root, { bigint: true }).dev + 7n]);
    await table.follow(whole(keys));
    expect(await table.reads().namesLater(pair)).toEqual({ names: [] });
  });

  it('counts the devices its last table knew while it is walked anew, and only those of the new walk once it is done', async () => {
    const shm = '/dev/shm';
    const root = scratch();
    const elsewhere = fs.existsSync(shm) ? scratch(shm) : undefined;
    if (elsewhere === undefined || fs.statSync(elsewhere).dev === fs.statSync(root).dev) return;
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const pair = file(path.join(elsewhere, 'pair-a'));
    fs.linkSync(pair, path.join(elsewhere, 'pair-b'));
    // the folder first lies on another computer whose files share a device with `pair`
    const mounts: Array<readonly [string, string, bigint]> = [[keys, 'nfs4', fs.statSync(elsewhere, { bigint: true }).dev]];
    const hand = handWatchers();
    const table = tableOn(hand.factory, { mountinfo: mountedAt(mounts) });
    await table.follow(whole(keys));
    expect(await table.reads().namesLater(pair)).toEqual({ undecided: keys, cause: 'remote' });
    mounts.length = 0;
    await table.follow(whole(keys));
    expect(await table.reads().namesLater(pair)).toEqual({ indexing: keys });
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
    // a failed table blocks the files on its own devices alone
    disk.failing.set(keys, errorOf('EIO'));
    hand.changes(keys).rescan();
    await vi.waitFor(() => expect(table.reads().namesLater(linked)).rejects.toThrow(/could not be read/));
    expect(await table.reads().namesLater(pair)).toEqual({ names: [] });
  });

  // a home folder on NFS whose ~/.damocles links to a local scratch disk, as on a cluster with a home quota
  it('follows a link on another computer\'s mount back to this computer, reading only link texts there, and keeps a table where it leads', async () => {
    const root = scratch();
    const home = path.join(root, 'home');
    const scratchFolder = path.join(root, 'scratch', '.damocles');
    const key = file(path.join(scratchFolder, 'ssh', 'id'));
    fs.mkdirSync(home);
    fs.symlinkSync(scratchFolder, path.join(home, '.damocles'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const hand = handWatchers();
    const opened: string[] = [];
    const table = tableOn(counted(hand, opened), { mountinfo: mountedAt([[home, 'nfs4', fs.statSync(root, { bigint: true }).dev + 9n]]) });
    const ssh = path.join(home, '.damocles', 'ssh');
    expect(await table.placer()(ssh)).toMatchObject({ real: path.join(scratchFolder, 'ssh'), through: true });
    await table.follow(whole(ssh));
    expect(opened).toEqual([path.join(scratchFolder, 'ssh')]);
    hand.ready(path.join(scratchFolder, 'ssh'));
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
    expect(disk.touched.filter((touched) => touched === home || touched.startsWith(`${home}/`))).toEqual([]);
    expect(await table.placer()(path.join(home, 'notes', 'a.txt'))).toEqual({ missing: true, at: path.join(home, 'notes', 'a.txt') });
  });

  it('keeps no table of a folder a name there says is missing, so it blocks nothing on that computer\'s device', async () => {
    const root = scratch();
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const pair = file(path.join(root, 'pair-a'));
    fs.linkSync(pair, path.join(root, 'pair-b'));
    const table = tableOn(handWatchers().factory, { mountinfo: mountedAt([[root, 'nfs4', fs.statSync(root, { bigint: true }).dev]]) });
    await table.follow(whole(path.join(home, 'Code - Insiders', 'User', 'workspaceStorage')));
    expect(await table.reads().namesLater(pair)).toEqual({ names: [] });
  });

  it('leaves a folder unplaced where a name on another computer\'s mount on its way cannot be read in time, so a file with another name on any device is undecided', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    file(path.join(keys, 'k'));
    const pair = file(path.join(root, 'pair-a'));
    fs.linkSync(pair, path.join(root, 'pair-b'));
    const hand = handWatchers();
    const opened: string[] = [];
    const table = tableOn(counted(hand, opened), { mountinfo: mountedAt([[root, 'nfs4', fs.statSync(root, { bigint: true }).dev + 9n]]), readRemote: () => Promise.reject(new Error('readlink did not answer within 2000 ms')) });
    expect(await table.placer()(keys)).toEqual({ unplaced: 'on a nfs4 mount, readlink did not answer within 2000 ms' });
    await table.follow(whole(keys));
    await table.follow(whole(keys));
    expect(opened).toEqual([]);
    expect(await table.reads().namesLater(pair)).toEqual({ undecided: keys, cause: 'remote' });
  });

  it('counts only the devices of its last walk at a check once no watch keeps the folder', async () => {
    const shm = '/dev/shm';
    const root = scratch();
    const elsewhere = fs.existsSync(shm) ? scratch(shm) : undefined;
    if (elsewhere === undefined || fs.statSync(elsewhere).dev === fs.statSync(root).dev) return;
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const pair = file(path.join(elsewhere, 'pair-a'));
    fs.linkSync(pair, path.join(elsewhere, 'pair-b'));
    const mounts: Array<readonly [string, string, bigint]> = [[keys, 'nfs4', fs.statSync(elsewhere, { bigint: true }).dev]];
    const hand = handWatchers();
    const table = tableOn(hand.factory, { mountinfo: mountedAt(mounts), unwatchedReuseMs: 0 });
    await table.follow(whole(keys));
    mounts.length = 0;
    await table.follow(whole(keys));
    hand.changes(keys).unwatchable();
    expect(await table.reads().namesLater(linked)).toEqual({ names: [key] });
    const walked = walksOf(keys);
    expect(await table.reads().namesLater(pair)).toEqual({ names: [] });
    expect(walksOf(keys)).toBe(walked);
  });

  it('cannot vouch for the files on the device of a folder no watch keeps once a walk at a check finds more entries than a table keeps', async () => {
    const { table, keys, linked } = await unwatchedKeys({ maxEntries: 1 });
    expect(await table.reads().namesLater(linked)).toEqual({ undecided: keys, cause: 'oversized' });
  });

  it('answers nothing of a filtered folder on another computer, whose entries the check compares by their own identity, and blocks for a whole one', async () => {
    const root = scratch();
    const agent = path.join(root, 'agent');
    const auth = file(path.join(agent, 'auth.json'));
    const keys = path.join(root, 'keys');
    file(path.join(keys, 'k'));
    const pair = file(path.join(root, 'pair-a'));
    fs.linkSync(pair, path.join(root, 'pair-b'));
    const authLink = path.join(root, 'auth-link');
    fs.linkSync(auth, authLink);
    const dev = fs.statSync(root, { bigint: true }).dev;
    const table = tableOn(handWatchers().factory, { mountinfo: mountedAt([[agent, 'nfs4', dev]]) });
    await table.follow([{ folder: agent, names: ['auth.json'] }]);
    expect(await table.reads().namesLater(pair)).toEqual({ names: [] });
    expect(table.reads().names(authLink)).toEqual({ names: [] });
    const whole = tableOn(handWatchers().factory, { mountinfo: mountedAt([[keys, 'nfs4', dev]]) });
    await whole.follow([{ folder: keys }]);
    expect(await whole.reads().namesLater(pair)).toEqual({ undecided: keys, cause: 'remote' });
  });

  it('waits only for the changes reported before a check started, not for those reported while it waits', async () => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const hand = handWatchers();
    const table = tableOn(hand.factory);
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(linked)).toEqual({ names: [key] }));
    const first = file(path.join(keys, 'first'));
    const later = file(path.join(keys, 'later'));
    let releaseFirst = (): void => undefined;
    disk.held.set(first, new Promise<void>((resolve) => {
      releaseFirst = resolve;
    }));
    let releaseLater = (): void => undefined;
    disk.held.set(later, new Promise<void>((resolve) => {
      releaseLater = resolve;
    }));
    try {
      hand.changes(keys).changed(first, true);
      const answer = table.reads().namesLater(linked);
      hand.changes(keys).changed(later, true);
      releaseFirst();
      const settled = await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 500))]);
      expect(settled).toEqual({ names: [key] });
    } finally {
      releaseLater();
    }
  });

  /** A folder no watch keeps, its table built once, and a file there linked from outside. */
  const unwatchedKeys = async (options: { unwatchedReuseMs?: number; maxEntries?: number } = {}): Promise<{ table: CredentialFiles; keys: string; key: string; linked: string }> => {
    const root = scratch();
    const keys = path.join(root, 'keys');
    const key = file(path.join(keys, 'k'));
    const linked = path.join(root, 'linked');
    fs.linkSync(key, linked);
    const hand = handWatchers();
    const table = tableOn(hand.factory, options);
    await table.follow(whole(keys));
    hand.ready(keys);
    hand.changes(keys).unwatchable();
    return { table, keys, key, linked };
  };

  it('walks a folder no watch keeps once at a time, the checks that started too late for the walk sharing the next one', async () => {
    const { table, keys, key, linked } = await unwatchedKeys({ unwatchedReuseMs: 0 });
    let release = (): void => undefined;
    disk.held.set(key, new Promise<void>((resolve) => {
      release = resolve;
    }));
    const before = walksOf(keys);
    const first = table.reads().namesLater(linked);
    await vi.waitFor(() => expect(walksOf(keys)).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = [table.reads().namesLater(linked), table.reads().namesLater(linked)];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(walksOf(keys)).toBe(before + 1);
    release();
    expect(await Promise.all([first, ...later])).toEqual([{ names: [key] }, { names: [key] }, { names: [key] }]);
    expect(walksOf(keys)).toBe(before + 2);
  });

  it('walks a folder in a background walk slot, after the reads of this computer\'s checks', async () => {
    const { table, keys, key, linked } = await unwatchedKeys();
    const releases: Array<() => void> = [];
    const holding = [0, 1].map(() => inSlot(() => new Promise<void>((resolve) => releases.push(resolve))));
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    const before = walksOf(keys);
    const answer = table.reads().namesLater(linked);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(walksOf(keys)).toBe(before);
    for (const release of releases) release();
    await Promise.all(holding);
    expect(await answer).toEqual({ names: [key] });
  });

  it('cannot vouch for the files on a folder\'s device once it holds more entries than a table keeps, and reads it again only later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const root = scratch();
    const keys = path.join(root, 'keys');
    for (let k = 0; k < 6; k++) file(path.join(keys, `f${k}`));
    const pair = file(path.join(root, 'pair-a'));
    fs.linkSync(pair, path.join(root, 'pair-b'));
    const hand = handWatchers();
    const table = tableOn(hand.factory, { maxEntries: 5 });
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(pair)).toEqual({ undecided: keys, cause: 'oversized' }));
    expect(table.reads().names(pair)).toEqual({ undecided: keys, cause: 'oversized' });
    const walked = walksOf(keys);
    vi.setSystemTime(Date.now() + 60_000);
    await table.follow(whole(keys));
    expect(walksOf(keys)).toBe(walked);
    for (let k = 0; k < 6; k++) fs.rmSync(path.join(keys, `f${k}`));
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await table.follow(whole(keys));
    hand.ready(keys);
    await vi.waitFor(async () => expect(await table.reads().namesLater(pair)).toEqual({ names: [] }));
  });
});
