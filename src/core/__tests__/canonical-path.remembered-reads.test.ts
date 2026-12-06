import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { canonicalPath, rememberedReads, spelledPath, type PathPlacement, type PathQueries } from '../canonical-path';
import { onChatHosts } from '../pi-session/worktree-isolation';

/** While `recording`, every path a synchronous file system call is given. */
const syncReads = vi.hoisted(() => ({ recording: false, paths: [] as string[] }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const recorded = <F extends (...args: never[]) => unknown>(read: F): F => ((...args: Parameters<F>) => {
    if (syncReads.recording) syncReads.paths.push(String(args[0]));
    return read(...args);
  }) as F;
  return {
    ...actual,
    realpathSync: Object.assign(recorded(actual.realpathSync), { native: recorded(actual.realpathSync.native) }),
    lstatSync: recorded(actual.lstatSync),
    readlinkSync: recorded(actual.readlinkSync),
  };
});

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-remembered-reads-')));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('rememberedReads', () => {
  it('settles the path functions off the host thread to what they give on it, and its queries reuse those answers', async () => {
    fs.mkdirSync(path.join(root, 'real', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'real', 'sub', 'a.txt'), 'a');
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'junction'), 'junction');
    const targets = [path.join(root, 'junction', 'sub', 'a.txt'), path.join(root, 'junction', 'missing', 'b.txt'), path.join(root, 'real', 'sub', 'a.txt')];
    const reads = rememberedReads();
    syncReads.paths.length = 0;
    syncReads.recording = true;
    let settled: string[][];
    try {
      settled = await Promise.all(targets.map((target) => reads.settle((queries) => [spelledPath(target, queries), canonicalPath(target, queries)])));
      for (const target of targets) {
        spelledPath(target, reads.queries);
        canonicalPath(target, reads.queries);
      }
    } finally {
      syncReads.recording = false;
    }
    expect(syncReads.paths).toEqual([]);
    const live = rememberedReads().queries;
    expect(settled).toEqual(targets.map((target) => [spelledPath(target, live), canonicalPath(target, live)]));
  });

  it('settles each compute in waves, off the host thread, to what it gives on it, whatever its guesses were', async () => {
    fs.mkdirSync(path.join(root, 'waves', 'real', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'waves', 'real', 'sub', 'a.txt'), 'a');
    fs.symlinkSync(path.join(root, 'waves', 'real'), path.join(root, 'waves', 'junction'), 'junction');
    const targets = [path.join(root, 'waves', 'junction', 'sub', 'a.txt'), path.join(root, 'waves', 'junction', 'missing', 'b.txt'), path.join(root, 'waves', 'REAL', 'sub', 'a.txt')];
    const reads = rememberedReads();
    syncReads.paths.length = 0;
    syncReads.recording = true;
    let settled: string[][];
    try {
      settled = await reads.settleInWaves(targets.map((target) => (queries) => [spelledPath(target, queries), canonicalPath(target, queries)]));
    } finally {
      syncReads.recording = false;
    }
    expect(syncReads.paths).toEqual([]);
    const live = rememberedReads().queries;
    expect(settled).toEqual(targets.map((target) => [spelledPath(target, live), canonicalPath(target, live)]));
  });

  // worktree isolation's link walk lstats every folder above a path before the canonical walk climbs it a realpath at a time
  it('settles a climb up a long missing path in a few runs once lstat answered its folders missing', async () => {
    const target = path.join(root, ...Array.from({ length: 100 }, (_, k) => `missing${k}`));
    let runs = 0;
    const [settled] = await rememberedReads().settleInWaves([(queries) => {
      runs++;
      for (let folder = target; folder !== root; folder = path.dirname(folder)) queries.lstat(folder);
      return canonicalPath(target, queries);
    }]);
    expect(settled).toBe(canonicalPath(target, rememberedReads().queries));
    expect(runs).toBeLessThanOrEqual(4);
  });

  // the link walk lstats the folders a mapped drive leads to, so a read must name them there too for the climb to see them missing
  it.runIf(process.platform === 'win32')('settles a climb up a long missing path on a substituted drive in as many runs as on the folder it substitutes', async () => {
    const folders = new Set(['c:\\', 'c:\\sub', 'c:\\sub\\home']);
    // Windows reads X: as `subst X: C:\sub` places it
    const real = (p: string): string => {
      const resolved = path.resolve(p);
      return /^x:/i.test(resolved) ? path.join('C:\\sub', resolved.slice(3)) : resolved;
    };
    const folder = { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true } as fs.Stats;
    const source: PathQueries = {
      realpath: (p) => (folders.has(real(p).toLowerCase()) ? real(p) : null),
      lstat: (p) => (folders.has(real(p).toLowerCase()) ? folder : null),
      lstatBigint: () => null,
      readlink: () => null,
      readText: () => null,
      exists: (p) => folders.has(real(p).toLowerCase()),
      hardLinkNames: () => ({ names: [] }),
      hostIdentity: () => 'other',
      dosDevice: (name) => (name === 'X:' ? '\\??\\C:\\sub' : null),
      shareFolder: () => ({ missing: true }),
    };
    const settle = async (target: string): Promise<{ readonly runs: number; readonly canonical: string | undefined }> => {
      const reads = rememberedReads({ source });
      await Promise.all(['C:', 'X:'].map((drive) => reads.ask('dosDevice', drive)));
      let runs = 0;
      const [canonical] = await reads.settleInWaves([(queries) => {
        runs++;
        return canonicalPath(target, onChatHosts(queries, ['X:\\home']));
      }]);
      return { runs, canonical };
    };
    const missing = Array.from({ length: 100 }, (_, k) => `missing${k}`);
    expect(await settle(path.join('X:\\home', ...missing))).toEqual(await settle(path.join('C:\\sub\\home', ...missing)));
  });

  it('places hosts, drives and shares only through the placement it is given, off the host thread in a settle', async () => {
    await expect(rememberedReads().settleInWaves([(queries) => queries.dosDevice('Z:')])).rejects.toThrow('no placement');
    expect(() => rememberedReads().queries.shareFolder('dam')).toThrow('no placement');
    expect(() => rememberedReads().queries.hostIdentity('pc')).toThrow('no placement');
    const asked: string[] = [];
    const placement: PathPlacement = {
      hostIdentity: (host) => (asked.push(`now ${host}`), 'other'),
      hostIdentityLater: async (host) => (asked.push(`later ${host}`), 'this'),
      dosDevice: (name) => (asked.push(`now ${name}`), null),
      dosDeviceLater: async (name) => (asked.push(`later ${name}`), '\\Device\\Mup\\server\\share'),
      shareFolder: (name) => (asked.push(`now ${name}`), { missing: true }),
      shareFolderLater: async (name) => (asked.push(`later ${name}`), { folder: root }),
    };
    const [placed] = await rememberedReads({ placement }).settleInWaves([(queries) => [queries.hostIdentity('pc'), queries.dosDevice('Z:'), queries.shareFolder('dam')]]);
    expect(placed).toEqual(['this', '\\Device\\Mup\\server\\share', { folder: root }]);
    expect(asked).toEqual(['later pc', 'later Z:', 'later dam']);
  });

  it('passes on what compute throws itself', async () => {
    await expect(rememberedReads().settle((queries) => {
      queries.lstat(root);
      throw new Error('compute failed');
    })).rejects.toThrow('compute failed');
    await expect(rememberedReads().settleInWaves([(queries) => {
      queries.lstat(root);
      throw new Error('compute failed');
    }])).rejects.toThrow('compute failed');
  });
});
