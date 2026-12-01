import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TreeChanges, TreeWatcherFactory } from '../../../platform/tree-watcher';
import { LinkIndex, MAX_WALKED_ENTRIES } from '..';

/** The paths `lstat` and `readdir` were asked for, in order. */
const asked = vi.hoisted(() => ({ lstat: [] as string[], readdir: [] as string[] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: ((p: string, options: unknown) => {
      asked.lstat.push(String(p));
      return (actual.lstat as (p: string, o: unknown) => Promise<unknown>)(p, options);
    }) as typeof actual.lstat,
    readdir: ((p: string, options: unknown) => {
      asked.readdir.push(String(p));
      return (actual.readdir as (p: string, o: unknown) => Promise<unknown>)(p, options);
    }) as unknown as typeof actual.readdir,
  };
});

const made: string[] = [];
afterAll(() => {
  for (const folder of made) fs.rmSync(folder, { recursive: true, force: true });
});
beforeEach(() => {
  asked.lstat.length = 0;
  asked.readdir.length = 0;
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

const pollingTrees: TreeWatcherFactory = {
  watchTree: (_root, changes) => {
    changes.unwatchable();
    return { ready: Promise.resolve(), dispose: () => undefined };
  },
};

function drivenWatchers(): TreeWatcherFactory & { changes: () => TreeChanges } {
  let current: TreeChanges | undefined;
  return {
    watchTree: (_root, changes) => {
      current = changes;
      return { ready: Promise.resolve(), dispose: () => undefined };
    },
    changes: () => current!,
  };
}

const quietLog = (): void => undefined;
const budget = (): { left: number } => ({ left: MAX_WALKED_ENTRIES });
const targets = async (index: LinkIndex, folder: string): Promise<string[]> => (await index.links(folder, budget())).map((found) => fs.realpathSync.native(found.target!)).sort();
const below = (paths: readonly string[], folder: string): string[] => paths.filter((p) => p.startsWith(`${folder}${path.sep}`));

// two seconds back, so no folder counts as modified within its time stamp's precision
const settle = (folders: readonly string[]): void => {
  const old = new Date(Date.now() - 10_000);
  for (const folder of folders) fs.utimesSync(folder, old, old);
};

describe('a polled folder', () => {
  it('validates only the folders on the way to the folder a check asks about and below it, exactly', async () => {
    const outside = tmp('dam-lip-out-');
    const project = tmp('dam-lip-proj-');
    const other = path.join(project, 'other');
    const asked1 = path.join(project, 'src', 'pkg');
    const folders = [project, path.join(project, 'src'), asked1, other, ...Array.from({ length: 20 }, (_, k) => path.join(other, `d${k}`))];
    for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
    settle(folders);
    const index = new LinkIndex({ watchers: pollingTrees, log: quietLog });
    index.track(project);
    expect(await targets(index, project)).toEqual([]);
    asked.lstat.length = 0;
    link(outside, path.join(asked1, 'l'));
    expect(await targets(index, asked1)).toEqual([outside]);
    // nothing outside the way to the folder asked about is read
    expect(below(asked.lstat, other)).toEqual([]);
    // a change outside it is seen by the next check that reaches it
    link(outside, path.join(other, 'd3', 'm'));
    expect(await targets(index, other)).toEqual([outside]);
    expect(await targets(index, project)).toEqual([outside, outside]);
    index.dispose();
  });

  it('is not kept past the entries a kept folder holds, and a check walks it at its time instead', async () => {
    const outside = tmp('dam-lip-out-');
    const project = tmp('dam-lip-proj-');
    for (let k = 0; k < 30; k++) fs.mkdirSync(path.join(project, `d${k}`));
    link(outside, path.join(project, 'd7', 'l'));
    const log = vi.fn();
    const index = new LinkIndex({ watchers: pollingTrees, log, keptEntries: 10 });
    index.track(project);
    expect(await targets(index, project)).toEqual([outside]);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/not indexed: more than 10 entries/));
    // walked at each check, so still exact
    fs.rmSync(path.join(project, 'd7', 'l'));
    expect(await targets(index, project)).toEqual([]);
    index.dispose();
    // a watched folder of the same size is kept
    const watched = new LinkIndex({ watchers: drivenWatchers(), log, keptEntries: 10 });
    log.mockClear();
    watched.track(project);
    expect(await targets(watched, project)).toEqual([]);
    expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/more than 10 entries/));
    watched.dispose();
  });
});

describe.runIf(process.platform === 'win32' || process.platform === 'darwin')('reported changes where names compare without case', () => {
  it('lists a folder once for the links reported in it together', async () => {
    const outside = tmp('dam-lip-out-');
    const project = tmp('dam-lip-proj-');
    const folder = path.join(project, 'node_modules');
    fs.mkdirSync(folder);
    const watchers = drivenWatchers();
    const index = new LinkIndex({ watchers, log: quietLog });
    index.track(project);
    expect(await targets(index, project)).toEqual([]);
    for (let k = 0; k < 40; k++) link(outside, path.join(folder, `p${k}`));
    asked.readdir.length = 0;
    for (let k = 0; k < 40; k++) watchers.changes().changed(path.join(folder, `p${k}`), true);
    expect(await targets(index, project)).toHaveLength(40);
    expect(asked.readdir.filter((p) => p === folder).length).toBeLessThanOrEqual(2);
    index.dispose();
  });
});
