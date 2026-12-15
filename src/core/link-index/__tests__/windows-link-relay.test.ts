import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TreeChanges, TreeWatcherFactory } from '../../../platform/tree-watcher';
import type { WindowsLinksFolder } from '../../../shared/windows-links';
import { createWindowsLinkRelay, nodeTreeWatchers } from '..';

/** Listings of the folder named here wait until the test lets them go. */
const held = vi.hoisted(() => ({ folder: undefined as string | undefined, release: undefined as (() => void) | undefined, waiting: undefined as Promise<void> | undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (folder: string, options: unknown) => {
      if (held.folder !== undefined && String(folder) === held.folder) await held.waiting;
      return (actual.readdir as (p: string, o: unknown) => Promise<unknown>)(folder, options);
    }) as unknown as typeof actual.readdir,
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

/** The folder as a WSL distribution names it: its drive and its path below the drive's root. */
const asked = (folder: string): WindowsLinksFolder => ({ drive: folder[0]!.toLowerCase(), folder: folder.slice(3).split('\\').join('/') });

/** A tree watch the test drives. */
function drivenWatchers(): TreeWatcherFactory & { changes: () => TreeChanges; disposed: number; trees: string[] } {
  let current: TreeChanges | undefined;
  const state = {
    disposed: 0,
    trees: [] as string[],
    watchTree: (root: string, changes: TreeChanges) => {
      current = changes;
      state.trees.push(root);
      return { ready: Promise.resolve(), dispose: () => void state.disposed++ };
    },
    changes: () => current!,
  };
  return state;
}

const asker = { hostId: 'wsl-host', attachId: 'a'.repeat(32) };
const local = async (): Promise<undefined> => undefined;

/** A scratch folder whose names Windows compares with case, as WSL makes one; undefined where fsutil cannot make it. */
const caseSensitive = ((): string | undefined => {
  if (process.platform !== 'win32') return undefined;
  const folder = tmp('dam-wlr-case-');
  try {
    execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'fsutil.exe'), ['file', 'setCaseSensitiveInfo', folder, 'enable'], { stdio: 'ignore' });
    return folder;
  } catch {
    return undefined;
  }
})();

describe.runIf(process.platform === 'win32')('createWindowsLinkRelay', () => {
  it('answers every link below the folder as a path below it, and only the digest while they stay the same', async () => {
    const outside = tmp('dam-wlr-out-');
    const project = tmp('dam-wlr-proj-');
    link(outside, path.join(project, 'node_modules', 'a'));
    link(outside, path.join(project, 'x', 'y', 'b'));
    const relay = createWindowsLinkRelay({ watchers: drivenWatchers(), log: () => undefined, placement: local });
    const first = await relay.sync(asker, asked(project));
    expect(first.paths).toEqual(['node_modules/a', 'x/y/b']);
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await relay.sync(asker, { ...asked(project), known: first.digest })).toEqual({ digest: first.digest });
    relay.dispose();
  });

  it('holds every change its watch reported before the ask, waits out a rescan after an overflow, and answers nothing while unwatched', async () => {
    const outside = tmp('dam-wlr-out-');
    const project = tmp('dam-wlr-proj-');
    fs.mkdirSync(path.join(project, 'sub'));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local });
    expect((await relay.sync(asker, asked(project))).paths).toEqual([]);
    link(outside, path.join(project, 'sub', 'l'));
    watchers.changes().changed(path.join(project, 'sub', 'l'), true);
    expect((await relay.sync(asker, asked(project))).paths).toEqual(['sub/l']);
    // an overflow: the answer waits for the walk again
    held.folder = path.join(project, 'sub');
    held.waiting = new Promise((resolve) => (held.release = resolve));
    link(outside, path.join(project, 'sub', 'm'));
    watchers.changes().rescan();
    let answered = false;
    const during = relay.sync(asker, asked(project)).then((answer) => {
      answered = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    held.release!();
    held.folder = undefined;
    expect((await during).paths).toEqual(['sub/l', 'sub/m']);
    watchers.changes().unwatched();
    await expect(relay.sync(asker, asked(project))).rejects.toThrow(/cannot be read now/);
    relay.dispose();
  });

  it('sees a link made just before the ask through the system\'s own watch', async () => {
    const outside = tmp('dam-wlr-out-');
    const project = tmp('dam-wlr-proj-');
    fs.mkdirSync(path.join(project, 'deep', 'er'), { recursive: true });
    const relay = createWindowsLinkRelay({ watchers: nodeTreeWatchers(() => undefined, { platform: 'win32' }), log: () => undefined, placement: local });
    expect((await relay.sync(asker, asked(project))).paths).toEqual([]);
    for (let k = 0; k < 20; k++) {
      link(outside, path.join(project, 'deep', 'er', `l${k}`));
      expect((await relay.sync(asker, asked(project))).paths).toContain(`deep/er/l${k}`);
    }
    relay.dispose();
  });

  it('refuses a folder off this computer\'s local drives, one that is not a folder, and past its folders per attach', async () => {
    const project = tmp('dam-wlr-proj-');
    fs.writeFileSync(path.join(project, 'file'), '');
    for (let k = 0; k < 65; k++) fs.mkdirSync(path.join(project, `f${k}`));
    const relay = createWindowsLinkRelay({ watchers: drivenWatchers(), log: () => undefined, placement: async (p) => (p.startsWith('Z:') ? 'on a mapped drive' : undefined) });
    await expect(relay.sync(asker, { drive: 'z', folder: 'share' })).rejects.toThrow(/mapped drive/);
    await expect(relay.sync(asker, { ...asked(project), folder: `${asked(project).folder}/file` })).rejects.toThrow(/not a folder/);
    await expect(relay.sync(asker, { drive: 'c', folder: '../x' })).rejects.toThrow(/not a path on a drive/);
    for (let k = 0; k < 64; k++) await relay.sync(asker, asked(path.join(project, `f${k}`)));
    await expect(relay.sync(asker, asked(path.join(project, 'f64')))).rejects.toThrow(/64 folders/);
    // another attach has folders of its own
    await relay.sync({ ...asker, attachId: 'b'.repeat(32) }, asked(path.join(project, 'f64')));
    relay.dispose();
  });

  it('closes a folder\'s watch when its attach releases it or ends, or stops asking', async () => {
    const project = tmp('dam-wlr-proj-');
    fs.mkdirSync(path.join(project, 'one'));
    fs.mkdirSync(path.join(project, 'two'));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local, idleMs: 40, lingerMs: 0 });
    await relay.sync(asker, asked(path.join(project, 'one')));
    await relay.sync(asker, asked(path.join(project, 'two')));
    relay.release(asker, asked(path.join(project, 'one')));
    expect(watchers.disposed).toBe(1);
    relay.release(asker);
    expect(watchers.disposed).toBe(2);
    await relay.sync({ ...asker, attachId: 'c'.repeat(32) }, asked(path.join(project, 'one')));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(watchers.disposed).toBe(3);
    relay.dispose();
  });

  it('refuses an ask still on its way when its attach ended, and tracks nothing for it', async () => {
    const project = tmp('dam-wlr-proj-');
    let placed!: () => void;
    const placing = new Promise<void>((resolve) => (placed = resolve));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: async () => placing.then(() => undefined) });
    const pending = relay.sync(asker, asked(project));
    relay.release(asker);
    placed();
    await expect(pending).rejects.toThrow(/attach that asked has ended/);
    expect(watchers.trees).toEqual([]);
    relay.dispose();
  });

  it('counts a folder asked in two spellings once, and keeps it while either is not released', async () => {
    const project = tmp('dam-wlr-proj-');
    const other = tmp('dam-wlr-other-');
    for (let k = 0; k < 6; k++) fs.mkdirSync(path.join(project, `f${k}`));
    for (let k = 0; k < 4; k++) fs.mkdirSync(path.join(other, `f${k}`));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local, attachEntries: 10, lingerMs: 0 });
    const upper = { ...asked(project), folder: asked(project).folder.toUpperCase() };
    await relay.sync(asker, asked(project));
    await relay.sync(asker, upper);
    // four entries are left, not none
    await relay.sync(asker, asked(other));
    relay.release(asker, upper);
    expect(watchers.disposed).toBe(0);
    relay.release(asker, asked(project));
    expect(watchers.disposed).toBe(1);
    relay.dispose();
  });

  it.runIf(caseSensitive !== undefined)('answers each of two folders whose names differ only in case in a case-sensitive folder with its own links', async () => {
    const outside = tmp('dam-wlr-out-');
    const parent = caseSensitive!;
    link(outside, path.join(parent, 'proj', 'lower'));
    link(outside, path.join(parent, 'Proj', 'upper'));
    const relay = createWindowsLinkRelay({ watchers: drivenWatchers(), log: () => undefined, placement: local });
    expect((await relay.sync(asker, asked(path.join(parent, 'proj')))).paths).toEqual(['lower']);
    expect((await relay.sync(asker, asked(path.join(parent, 'Proj')))).paths).toEqual(['upper']);
    relay.dispose();
  });

  it('refuses a folder whose real path moved off this computer after it was placed, and watches nothing there', async () => {
    const share = tmp('dam-wlr-share-');
    link(tmp('dam-wlr-out-'), path.join(share, 'secret'));
    const project = tmp('dam-wlr-proj-');
    let placed = 0;
    // the folder becomes a junction to a share between the second ask's placement and its answer
    const placement = async (p: string): Promise<string | undefined> => {
      if (p.startsWith(share)) return 'on a mapped drive';
      if (p === project && ++placed === 4) {
        fs.rmSync(project, { recursive: true, force: true });
        fs.symlinkSync(share, project, 'junction');
      }
      return undefined;
    };
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement });
    expect((await relay.sync(asker, asked(project))).paths).toEqual([]);
    await expect(relay.sync(asker, asked(project))).rejects.toThrow(new RegExp(`leads to .*${path.basename(share)}, on a mapped drive`));
    expect(watchers.trees).toEqual([project]);
    relay.dispose();
  });

  it('indexes a folder anew once the real path behind it changed', async () => {
    const first = tmp('dam-wlr-first-');
    const second = tmp('dam-wlr-second-');
    link(tmp('dam-wlr-out-'), path.join(second, 'l'));
    const parent = tmp('dam-wlr-parent-');
    const folder = path.join(parent, 'proj');
    fs.symlinkSync(first, folder, 'junction');
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local });
    expect((await relay.sync(asker, asked(folder))).paths).toEqual([]);
    fs.rmSync(folder);
    fs.symlinkSync(second, folder, 'junction');
    expect((await relay.sync(asker, asked(folder))).paths).toEqual(['l']);
    expect(watchers.trees).toEqual([first, second]);
    expect(watchers.disposed).toBe(1);
    relay.dispose();
  });

  it('answers a folder inside one the attach holds from that one, with no watch of its own', async () => {
    const outside = tmp('dam-wlr-out-');
    const project = tmp('dam-wlr-proj-');
    link(outside, path.join(project, 'a', 'l'));
    link(outside, path.join(project, 'b', 'm'));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local });
    await relay.sync(asker, asked(project));
    expect((await relay.sync(asker, asked(path.join(project, 'a')))).paths).toEqual(['l']);
    expect(watchers.trees).toEqual([project]);
    relay.dispose();
  });

  it('frees a folder holding more links than an answer carries, and refuses it again at once without walking it', async () => {
    const outside = tmp('dam-wlr-out-');
    const project = tmp('dam-wlr-proj-');
    for (const name of ['a', 'b', 'c']) link(outside, path.join(project, name));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local, links: 2 });
    await expect(relay.sync(asker, asked(project))).rejects.toThrow(/more than 2 links/);
    expect(watchers.disposed).toBeGreaterThan(0);
    await expect(relay.sync(asker, asked(project))).rejects.toThrow(/more than 2 links/);
    expect(watchers.trees).toEqual([project]);
    // it holds none of the attach's folders
    const others = tmp('dam-wlr-others-');
    for (let k = 0; k < 64; k++) fs.mkdirSync(path.join(others, `f${k}`));
    for (let k = 0; k < 64; k++) await relay.sync(asker, asked(path.join(others, `f${k}`)));
    relay.dispose();
  });

  it('bounds the entries the folders of one attach hold together', async () => {
    const one = tmp('dam-wlr-one-');
    const two = tmp('dam-wlr-two-');
    const four = tmp('dam-wlr-four-');
    const three = tmp('dam-wlr-three-');
    for (const folder of [one, two]) for (let k = 0; k < 6; k++) fs.mkdirSync(path.join(folder, `f${k}`));
    for (let k = 0; k < 4; k++) fs.mkdirSync(path.join(four, `f${k}`));
    const relay = createWindowsLinkRelay({ watchers: drivenWatchers(), log: () => undefined, placement: local, attachEntries: 10 });
    await relay.sync(asker, asked(one));
    // four entries left for the next folder's walk
    await expect(relay.sync(asker, asked(two))).rejects.toThrow(/more than 4 entries/);
    await relay.sync(asker, asked(four));
    await expect(relay.sync(asker, asked(three))).rejects.toThrow(/10 entries/);
    // another attach has a budget of its own
    await relay.sync({ ...asker, attachId: 'b'.repeat(32) }, asked(two));
    relay.dispose();
  });

  it('keeps a released folder a while, so an ask naming it again takes its index rather than a new walk', async () => {
    const project = tmp('dam-wlr-proj-');
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local, lingerMs: 100 });
    await relay.sync(asker, asked(project));
    relay.release(asker, asked(project));
    await relay.sync(asker, asked(project));
    expect(watchers.trees).toEqual([project]);
    relay.release(asker, asked(project));
    await vi.waitFor(() => expect(watchers.disposed).toBe(1), { timeout: 2000, interval: 20 });
    relay.dispose();
  });

  it('keeps an ask waiting for the folder\'s first walk, however long it takes, rather than answering that it is still being indexed', async () => {
    const project = tmp('dam-wlr-proj-');
    fs.mkdirSync(path.join(project, 'slow'));
    link(tmp('dam-wlr-out-'), path.join(project, 'slow', 'l'));
    held.folder = path.join(project, 'slow');
    held.waiting = new Promise((resolve) => (held.release = resolve));
    const relay = createWindowsLinkRelay({ watchers: drivenWatchers(), log: () => undefined, placement: local });
    try {
      const answer = relay.sync(asker, asked(project));
      // past the five seconds after which the relay used to answer that the folder was still being indexed
      await new Promise((resolve) => setTimeout(resolve, 5500));
      held.release!();
      expect((await answer).paths).toEqual(['slow/l']);
    } finally {
      held.release!();
      held.folder = undefined;
    }
    relay.dispose();
  }, 15_000);

  it('walks a folder refused for the entries other folders took again once they are freed', async () => {
    const one = tmp('dam-wlr-one-');
    const two = tmp('dam-wlr-two-');
    for (const folder of [one, two]) for (let k = 0; k < 6; k++) fs.mkdirSync(path.join(folder, `f${k}`));
    const relay = createWindowsLinkRelay({ watchers: drivenWatchers(), log: () => undefined, placement: local, attachEntries: 10, lingerMs: 0 });
    // an empty folder the attach holds throughout, so it keeps what it remembers
    await relay.sync(asker, asked(tmp('dam-wlr-empty-')));
    await relay.sync(asker, asked(one));
    await expect(relay.sync(asker, asked(two))).rejects.toThrow(/more than 4 entries/);
    relay.release(asker, asked(one));
    expect((await relay.sync(asker, asked(two))).paths).toEqual([]);
    relay.dispose();
  });

  it('takes the place of the folders inside a folder once its own walk is done, which they take nothing from', async () => {
    const project = tmp('dam-wlr-proj-');
    const inner = path.join(project, 'a');
    for (const name of ['a1', 'a2']) fs.mkdirSync(path.join(inner, name), { recursive: true });
    // nine entries with the inner folder's two
    for (let k = 0; k < 6; k++) fs.mkdirSync(path.join(project, `b${k}`));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local, attachEntries: 10 });
    await relay.sync(asker, asked(inner));
    expect((await relay.sync(asker, asked(project))).paths).toEqual([]);
    expect(watchers.disposed).toBe(1);
    await relay.sync(asker, asked(inner));
    expect(watchers.trees).toEqual([inner, project]);
    relay.dispose();
  });

  it('keeps the folders inside a folder that is refused, and answers them as before', async () => {
    const outside = tmp('dam-wlr-out-');
    const project = tmp('dam-wlr-proj-');
    const inner = path.join(project, 'a');
    link(outside, path.join(inner, 'l'));
    fs.mkdirSync(path.join(inner, 'a1'));
    // eleven entries with the inner folder's two
    for (let k = 0; k < 8; k++) fs.mkdirSync(path.join(project, `b${k}`));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local, attachEntries: 10 });
    await relay.sync(asker, asked(inner));
    await expect(relay.sync(asker, asked(project))).rejects.toThrow(/more than 10 entries/);
    expect((await relay.sync(asker, asked(inner))).paths).toEqual(['l']);
    expect(watchers.trees).toEqual([inner, project]);
    relay.dispose();
  });

  it('bounds the links the folders of one attach hold together', async () => {
    const outside = tmp('dam-wlr-out-');
    const one = tmp('dam-wlr-one-');
    const two = tmp('dam-wlr-two-');
    const three = tmp('dam-wlr-three-');
    for (const name of ['l1', 'l2']) link(outside, path.join(one, name));
    for (const name of ['m1', 'm2']) link(outside, path.join(two, name));
    link(outside, path.join(three, 'n1'));
    const relay = createWindowsLinkRelay({ watchers: drivenWatchers(), log: () => undefined, placement: local, attachLinks: 3 });
    await relay.sync(asker, asked(one));
    await expect(relay.sync(asker, asked(two))).rejects.toThrow(/more than 1 links/);
    expect((await relay.sync(asker, asked(three))).paths).toEqual(['n1']);
    await expect(relay.sync(asker, asked(two))).rejects.toThrow(/3 links/);
    // another attach has a budget of its own
    expect((await relay.sync({ ...asker, attachId: 'b'.repeat(32) }, asked(two))).paths).toEqual(['m1', 'm2']);
    relay.dispose();
  });

  it('frees a folder whose answer would carry more characters than one carries, and refuses it again at once', async () => {
    const outside = tmp('dam-wlr-out-');
    const project = tmp('dam-wlr-proj-');
    for (const name of ['aaaa', 'bbbb']) link(outside, path.join(project, name));
    const watchers = drivenWatchers();
    const relay = createWindowsLinkRelay({ watchers, log: () => undefined, placement: local, chars: 5 });
    await expect(relay.sync(asker, asked(project))).rejects.toThrow(/More links lie below/);
    expect(watchers.disposed).toBe(1);
    await expect(relay.sync(asker, asked(project))).rejects.toThrow(/More links lie below/);
    expect(watchers.trees).toEqual([project]);
    relay.dispose();
  });
});

describe('createWindowsLinkRelay off Windows', () => {
  it('refuses every ask', async () => {
    const relay = createWindowsLinkRelay({ watchers: drivenWatchers(), log: () => undefined, platform: 'linux', placement: local });
    await expect(relay.sync(asker, { drive: 'c', folder: 'Users' })).rejects.toThrow(/Only an app on Windows/);
    relay.dispose();
  });
});
