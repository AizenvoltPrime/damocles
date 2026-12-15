import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import type { SubscribeTree, TreeChanges, TreeWatch } from '../../../platform/tree-watcher';
import { nodeTreeWatchers, watchInotifyTree, watchRecursive } from '../node-tree-watch';

type Listener = (eventType: string, filename: string | null | undefined) => void;

/** Each fs.watch the code under test opened: its folder, listener, and whether it was closed and unref'd. */
const opened = vi.hoisted(() => [] as Array<{ folder: string; recursive: boolean; listener: Listener; closed: boolean; unrefed: boolean }>);
/** The error the next fs.watch throws. */
const refusing = vi.hoisted(() => ({ code: undefined as string | undefined }));
/** What /proc answers: a Linux system whose root is ext4, outside WSL. */
const ROOT_MOUNT = '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n';
const proc = vi.hoisted(() => ({ mountinfo: '', watches: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      readFile: (file: string, options: unknown) => {
        if (file === '/proc/sys/kernel/osrelease') return Promise.resolve('6.8.0-generic\n');
        if (file === '/proc/self/mountinfo') return Promise.resolve(proc.mountinfo);
        if (file === '/proc/sys/fs/inotify/max_user_watches') return proc.watches === '' ? Promise.reject(new Error('ENOENT')) : Promise.resolve(proc.watches);
        return actual.promises.readFile(file, options as never);
      },
    },
    watch: (folder: string, optionsOrListener: unknown, maybeListener?: Listener) => {
      if (refusing.code !== undefined) {
        const code = refusing.code;
        refusing.code = undefined;
        throw Object.assign(new Error(code), { code });
      }
      const listener = (maybeListener ?? optionsOrListener) as Listener;
      const recursive = typeof optionsOrListener === 'object' && optionsOrListener !== null && (optionsOrListener as { recursive?: boolean }).recursive === true;
      const record = { folder, recursive, listener, closed: false, unrefed: false };
      opened.push(record);
      return Object.assign(new EventEmitter(), {
        close: () => {
          record.closed = true;
        },
        unref: () => {
          record.unrefed = true;
        },
      });
    },
  };
});

function recorded(): TreeChanges & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    changed: (fsPath, structural) => calls.push(`changed ${fsPath} ${structural}`),
    rescan: () => calls.push('rescan'),
    unwatched: () => calls.push('unwatched'),
    unwatchable: () => calls.push('unwatchable'),
  };
}

describe('watchInotifyTree', () => {
  beforeEach(() => {
    proc.mountinfo = ROOT_MOUNT;
    proc.watches = '';
    opened.length = 0;
  });

  it('goes unwatchable before a tree takes a quarter of the user\'s inotify watches', async () => {
    proc.watches = '16\n';
    const root = path.resolve('/watched');
    const changes = recorded();
    const watch = watchInotifyTree(root, changes, () => undefined);
    await watch.ready;
    for (const name of ['a', 'b', 'c']) watch.enter!(path.join(root, name));
    expect(changes.calls).toEqual([]);
    watch.enter!(path.join(root, 'd'));
    expect(changes.calls).toEqual(['unwatchable']);
    expect(opened.map((record) => record.closed)).toEqual([true, true, true, true]);
    // its watches are given back to the other trees
    const other = watchInotifyTree(path.resolve('/other'), recorded(), () => undefined);
    await other.ready;
    expect(opened.at(-1)!.closed).toBe(false);
    other.dispose();
    watch.dispose();
  });

  it('takes the credential folders\' watches from a pool of their own, an eighth of the limit, which leaves the project trees theirs', async () => {
    proc.watches = '32\n';
    const enterAll = (watch: ReturnType<typeof watchInotifyTree>, root: string, count: number): void => {
      for (let k = 1; k < count; k++) watch.enter!(path.join(root, `f${k}`));
    };
    const credentialRoot = path.resolve('/profile');
    const credentials = recorded();
    const profile = watchInotifyTree(credentialRoot, credentials, () => undefined, 'credentials');
    await profile.ready;
    enterAll(profile, credentialRoot, 4);
    expect(credentials.calls).toEqual([]);
    profile.enter!(path.join(credentialRoot, 'f4'));
    expect(credentials.calls).toEqual(['unwatchable']);
    // the project trees still have three eighths: a quarter for one, the rest for another
    const [first, second] = [recorded(), recorded()];
    const one = watchInotifyTree(path.resolve('/one'), first, () => undefined);
    const two = watchInotifyTree(path.resolve('/two'), second, () => undefined);
    await Promise.all([one.ready, two.ready]);
    enterAll(one, path.resolve('/one'), 8);
    enterAll(two, path.resolve('/two'), 4);
    expect([first.calls, second.calls]).toEqual([[], []]);
    const credentialsAgain = recorded();
    const again = watchInotifyTree(credentialRoot, credentialsAgain, () => undefined, 'credentials');
    await again.ready;
    enterAll(again, credentialRoot, 4);
    expect(credentialsAgain.calls).toEqual([]);
    two.enter!(path.resolve('/two/f4'));
    expect(second.calls).toEqual(['unwatchable']);
    for (const watch of [profile, one, two, again]) watch.dispose();
  });

  it('goes unwatchable where a mount below the root is one inotify misses changes on', async () => {
    const root = path.resolve('/watched');
    for (const [type, source] of [['9p', 'drvfs'], ['nfs4', 'server:/x']] as const) {
      proc.mountinfo = `${ROOT_MOUNT}40 22 0:50 / ${root.replace(/\\/g, '/')}/mnt rw - ${type} ${source} rw\n`;
      const changes = recorded();
      const watch = watchInotifyTree(root.replace(/\\/g, '/'), changes, () => undefined);
      await watch.ready;
      expect({ type, calls: changes.calls }).toEqual({ type, calls: ['unwatchable'] });
      watch.dispose();
    }
  });

  it('watches each folder as the consumer enters it, closes only a removed folder\'s watches, and goes unwatchable once out of watches', async () => {
    opened.length = 0;
    const root = path.resolve('/watched');
    const changes = recorded();
    const watch = watchInotifyTree(root, changes, () => undefined);
    await watch.ready;
    expect(opened.map((record) => record.folder)).toEqual([root]);
    const [a, b, c, d] = [path.join(root, 'a'), path.join(root, 'a', 'b'), path.join(root, 'a', 'b', 'c'), path.join(root, 'd')];
    for (const folder of [a, b, c, d, a]) watch.enter!(folder);
    expect(opened.map((record) => record.folder)).toEqual([root, a, b, c, d]);
    opened[0]!.listener('rename', 'a');
    expect(opened.map((record) => record.closed)).toEqual([false, true, true, true, false]);
    expect(changes.calls).toEqual([`changed ${a} true`]);
    // a file's report touches no watch
    opened[0]!.listener('rename', 'f.txt');
    expect(opened.filter((record) => record.closed)).toHaveLength(3);
    refusing.code = 'ENOSPC';
    watch.enter!(path.join(root, 'e'));
    expect(changes.calls.at(-1)).toBe('unwatchable');
    expect(opened.every((record) => record.closed)).toBe(true);
    watch.dispose();
  });
});

// The plan of watches each platform opens is checked with the platform given
describe('the watches of a tree whose consumer enters only the folders it needs', () => {
  beforeEach(() => {
    proc.mountinfo = ROOT_MOUNT;
    proc.watches = '';
    opened.length = 0;
  });
  const root = path.resolve('/home/u');

  it('watch on Windows the root\'s own entries, and each folder entered directly in it with what lies below', () => {
    const changes = recorded();
    const watch = nodeTreeWatchers(() => undefined, { platform: 'win32' }).watchTree(root, changes, 'credentials', ['auth.json']);
    expect(opened.map(({ folder, recursive }) => [folder, recursive])).toEqual([[root, false]]);
    const held = path.join(root, 'auth.json.d');
    for (const folder of [root, held, path.join(held, 'deep'), held]) watch.enter!(folder);
    expect(opened.map(({ folder, recursive }) => [folder, recursive])).toEqual([[root, false], [held, true]]);
    opened[0]!.listener('change', '.npmrc');
    opened[1]!.listener('rename', path.join('deep', 'part'));
    opened[1]!.listener('change', null);
    expect(changes.calls).toEqual([`changed ${path.join(root, '.npmrc')} false`, `changed ${path.join(held, 'deep', 'part')} true`, `changed ${held} true`]);
    // a folder renamed or removed in the root loses its watch, which the consumer's walk of it opens anew
    opened[0]!.listener('rename', 'auth.json.d');
    expect(opened[1]!.closed).toBe(true);
    expect(changes.calls.at(-1)).toBe(`changed ${held} true`);
    watch.enter!(held);
    expect(opened.map(({ folder, recursive }) => [folder, recursive])).toEqual([[root, false], [held, true], [held, true]]);
    watch.dispose();
    expect(opened.every((record) => record.closed)).toBe(true);
  });

  it('watch on Windows a whole tree with one recursive watch', () => {
    const watch = nodeTreeWatchers(() => undefined, { platform: 'win32' }).watchTree(root, recorded(), 'credentials');
    expect(opened.map(({ folder, recursive }) => [folder, recursive])).toEqual([[root, true]]);
    watch.dispose();
  });

  it('watches on Linux each folder entered, whichever the tree, and never subscribes', async () => {
    const subscribe = vi.fn<SubscribeTree>();
    const watch = nodeTreeWatchers(() => undefined, { platform: 'linux', subscribe }).watchTree(root, recorded(), 'credentials', ['auth.json']);
    await watch.ready;
    watch.enter!(path.join(root, 'auth.json.d'));
    expect(opened.map(({ folder, recursive }) => [folder, recursive])).toEqual([[root, false], [path.join(root, 'auth.json.d'), false]]);
    expect(subscribe).not.toHaveBeenCalled();
    watch.dispose();
  });

  it('watch on Windows with fs.watch, never a subscription', () => {
    const subscribe = vi.fn<SubscribeTree>();
    nodeTreeWatchers(() => undefined, { platform: 'win32', subscribe }).watchTree(root, recorded(), 'credentials').dispose();
    expect(opened.map(({ folder, recursive }) => [folder, recursive])).toEqual([[root, true]]);
    expect(subscribe).not.toHaveBeenCalled();
  });
});

// docs/invariants.md "macOS watches share a budget of FSEvents streams, never libuv's"
describe('macOS tree watches', () => {
  const root = '/Users/u/.pi/agent';
  beforeEach(() => {
    opened.length = 0;
  });

  it('watches each tree on the host\'s shared streams, never fs.watch', () => {
    const changes = recorded();
    const shared: TreeWatch = { ready: Promise.resolve(), dispose: () => undefined };
    const subscribe = vi.fn<SubscribeTree>(() => shared);
    const log = (): void => undefined;
    expect(nodeTreeWatchers(log, { platform: 'darwin', subscribe }).watchTree(root, changes, 'credentials', ['auth.json'])).toBe(shared);
    expect(subscribe.mock.calls).toEqual([[root, changes, log, ['auth.json']]]);
    expect(opened).toEqual([]);
  });
});

describe('watchRecursive', () => {
  it('asks for a rescan when libuv reports a change with no name, as it reports an overflowed change buffer', () => {
    opened.length = 0;
    const root = path.resolve('/watched');
    const changes = recorded();
    const watch = watchRecursive(root, changes, () => undefined);
    const { listener } = opened[0]!;
    listener('change', null);
    listener('change', undefined);
    listener('rename', '');
    listener('rename', 'a');
    expect(changes.calls).toEqual(['rescan', 'rescan', 'rescan', `changed ${path.join(root, 'a')} true`]);
    expect(opened[0]!.unrefed).toBe(true);
    watch.dispose();
    expect(opened[0]!.closed).toBe(true);
    listener('change', null);
    expect(changes.calls).toHaveLength(4);
  });
});
