import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TreeChanges } from '../../platform/tree-watcher';
import {
  covers,
  createFsEventsHub,
  FSEVENTS_STREAM_BUDGET,
  ignoreFor,
  keeps,
  PARCEL_QUIET_MS,
  watchTreeOn,
  type FolderIdentity,
  type FsEvent,
  type FsEventsConsumer,
  type FsEventsHub,
  type FsEventsScope,
  type IdentifyFolder,
  type ParcelSubscribe,
  type Want,
} from '../fsevents-hub';

/** A subscribe the hub made: its root and native ignore; a test makes it live or fail, delivers its batches and ends its unsubscribe. */
interface Subscribed {
  readonly root: string;
  readonly ignore: RegExp | undefined;
  /** Delivers what parcel's native ignore lets through. */
  readonly deliver: (err: Error | null, events: readonly FsEvent[]) => void;
  readonly live: () => void;
  readonly fail: (err: Error) => void;
  /** Ends an unsubscribe held with `hold`. */
  stop: (() => void) | undefined;
  state: 'pending' | 'live' | 'failed' | 'stopping' | 'unsubscribed';
}

// parcel matches a RegExp ignore natively, std::regex_match of ^[\s\S]*(?:<source>)[\s\S]*$ against the path below the root
// (wrapper.js normalizeOptions, Watcher.cc isIgnored), and never against the root itself
const wrappedIgnores = new WeakMap<RegExp, RegExp>();
function wrapped(ignore: RegExp): RegExp {
  let pattern = wrappedIgnores.get(ignore);
  if (pattern === undefined) wrappedIgnores.set(ignore, (pattern = new RegExp(`^[\\s\\S]*(?:${ignore.source})[\\s\\S]*$`)));
  return pattern;
}
const nativeIgnores = (ignore: RegExp | undefined, rel: string): boolean => ignore !== undefined && wrapped(ignore).test(rel);
const slash = (rel: string): string => rel.split(path.sep).join('/');

interface FakeParcel {
  readonly subscribe: ParcelSubscribe;
  readonly subscriptions: Subscribed[];
  readonly live: () => Subscribed[];
  /** The most native streams at once: subscribes made and not yet failed or stopped. */
  readonly peak: () => number;
}

/** parcel's subscribe, each live at once with `auto`; with `hold` an unsubscribe ends at `stop()`, and with `failStop` it rejects. */
function fakeParcel(options: { readonly auto?: boolean; readonly hold?: boolean; readonly failStop?: boolean } = {}): FakeParcel {
  const subscriptions: Subscribed[] = [];
  let active = 0;
  let peak = 0;
  const subscribe: ParcelSubscribe = (root, deliver, ignore) => new Promise((resolve, reject) => {
    active++;
    peak = Math.max(peak, active);
    const subscribed: Subscribed = {
      root, ignore, state: 'pending', stop: undefined,
      deliver: (err, events) => deliver(err, events.filter((event) => event.path === root || !nativeIgnores(ignore, slash(path.relative(root, event.path))))),
      live: () => {
        subscribed.state = 'live';
        resolve({
          unsubscribe: () => new Promise<void>((done, refuse) => {
            subscribed.state = 'stopping';
            subscribed.stop = () => {
              subscribed.stop = undefined;
              subscribed.state = 'unsubscribed';
              active--;
              if (options.failStop) refuse(new Error('Unable to remove watcher'));
              else done();
            };
            if (!options.hold) subscribed.stop();
          }),
        });
      },
      fail: (err) => {
        subscribed.state = 'failed';
        active--;
        reject(err);
      },
    };
    subscriptions.push(subscribed);
    if (options.auto) subscribed.live();
  });
  return { subscribe, subscriptions, live: () => subscriptions.filter((each) => each.state === 'live'), peak: () => peak };
}

/** A folder for every path, spelled as asked, unless a test respells, replaces or removes it. */
function fakeFolders(): { readonly identify: IdentifyFolder; readonly spelled: Map<string, string>; readonly inodes: Map<string, bigint>; readonly gone: Set<string> } {
  const spelled = new Map<string, string>();
  const inodes = new Map<string, bigint>();
  const gone = new Set<string>();
  const identify: IdentifyFolder = (p) => Promise.resolve<FolderIdentity | undefined>(gone.has(p) ? undefined : { real: spelled.get(p) ?? p, dev: 1n, ino: inodes.get(p) ?? 1n });
  return { identify, spelled, inodes, gone };
}

const hubOn = (parcel: FakeParcel, budget?: number, identify: IdentifyFolder = fakeFolders().identify): FsEventsHub => createFsEventsHub(parcel.subscribe, budget, identify);

/** A consumer recording its calls, each event's path relative to its root (`.` for the root itself). */
function recorder(root: string, scope: FsEventsScope, log: (line: string) => void = () => undefined): { consumer: FsEventsConsumer; calls: string[] } {
  const calls: string[] = [];
  const consumer: FsEventsConsumer = {
    root, scope, log,
    events: (events) => {
      for (const event of events) calls.push(`${event.type} ${slash(path.relative(root, event.path)) || '.'}`);
    },
    fed: (again) => calls.push(again ? 'fed again' : 'fed'),
    down: () => calls.push('down'),
  };
  return { consumer, calls };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const base = path.resolve('/Users/u');
const at = (...names: string[]): string => path.join(base, ...names);
const TREE: FsEventsScope = { kind: 'tree' };
const CHILDREN: FsEventsScope = { kind: 'children' };
const SKIP: FsEventsScope = { kind: 'tree', skip: ['node_modules', '.git/objects'] };
const START_FAILED = 'Error starting FSEvents stream';
const DROPPED = 'Events were dropped by the kernel. File system must be re-scanned.';
// the pi agent folder's `siblings` entries, one table of names
const AGENT_NAMES = ['auth.json', 'models.json', 'models.applied.json', 'models.applied.remote.json', 'models.damocles.json'];

/** A seeded generator of numbers in [0, 1), so a failing interleaving can be replayed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('the FSEvents hub', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps 256 kept tree roots and 100 shallow watches under a few folders within the budget, each told of its own changes', async () => {
    const parcel = fakeParcel({ auto: true });
    const logged: string[] = [];
    const hub = hubOn(parcel);
    const trees = Array.from({ length: 256 }, (_unused, index) => recorder(at(`lib${index % 4}`, `pkg${index}`), TREE, (line) => logged.push(line)));
    const shallow = Array.from({ length: 100 }, (_unused, index) => recorder(at('work', `w${index % 5}`, `d${index}`), CHILDREN, (line) => logged.push(line)));
    for (const { consumer } of [...trees, ...shallow]) hub.attach(consumer);
    await hub.idle();
    await settle();

    expect(parcel.peak()).toBeLessThanOrEqual(FSEVENTS_STREAM_BUDGET);
    // a stream replaced within the burst that made it never subscribes
    expect(parcel.subscriptions.length).toBeLessThanOrEqual(FSEVENTS_STREAM_BUDGET);
    const open = parcel.live();
    expect(open.length).toBeLessThanOrEqual(FSEVENTS_STREAM_BUDGET);
    expect(logged.filter((line) => line.includes('FSEvents streams this process takes are in use'))).toHaveLength(1);
    expect([...trees, ...shallow].every(({ calls }) => calls.at(-1)?.startsWith('fed'))).toBe(true);

    const send = (event: FsEvent): void => {
      for (const subscription of open.filter((each) => event.path.startsWith(`${each.root}${path.sep}`))) subscription.deliver(null, [event]);
    };
    const before = [...trees, ...shallow].map(({ calls }) => calls.length);
    send({ type: 'update', path: path.join(trees[5]!.consumer.root, 'src', 'a.ts') });
    send({ type: 'create', path: path.join(shallow[3]!.consumer.root, 'x.json') });
    expect(trees[5]!.calls.at(-1)).toBe('update src/a.ts');
    expect(shallow[3]!.calls.at(-1)).toBe('create x.json');
    const told = [...trees, ...shallow].filter(({ calls }, index) => calls.length !== before[index]);
    expect(told).toEqual([trees[5], shallow[3]]);
  });

  it('attaches a watch at or below a stream\'s root to that stream, opening none', async () => {
    const parcel = fakeParcel();
    const hub = hubOn(parcel);
    const project = recorder(at('p'), TREE);
    hub.attach(project.consumer);
    await settle();
    parcel.subscriptions[0]!.live();
    await settle();
    const inside = [recorder(at('p', 'a'), CHILDREN), recorder(at('p', 'b'), { kind: 'tree', names: ['auth.json'] }), recorder(at('p'), CHILDREN), recorder(at('p', 'c', 'd'), TREE)];
    for (const { consumer } of inside) hub.attach(consumer);
    await settle();
    expect(parcel.subscriptions).toHaveLength(1);
    expect(parcel.subscriptions[0]!.ignore).toBeUndefined();
    expect(inside.map(({ calls }) => calls)).toEqual(inside.map(() => ['fed']));
  });

  it('attaches a watch to a stream only where the stream\'s native ignore keeps the watch\'s paths, else opens one of its own', async () => {
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel);
    hub.attach(recorder(at('p'), SKIP).consumer);
    hub.attach(recorder(at('q'), { kind: 'tree', names: ['auth.json'] }).consumer);
    await settle();
    const joining = [
      recorder(at('p', 'src'), CHILDREN), recorder(at('p', 'sub'), SKIP), recorder(at('q'), CHILDREN), recorder(at('q', 'auth.json.d'), TREE),
    ];
    for (const { consumer } of joining) hub.attach(consumer);
    await settle();
    expect(parcel.subscriptions.map((each) => each.root)).toEqual([at('p'), at('q')]);
    const own = [recorder(at('p', 'node_modules', 'x'), CHILDREN), recorder(at('p', 'lib'), TREE), recorder(at('q', 'sessions'), CHILDREN)];
    for (const { consumer } of own) hub.attach(consumer);
    await settle();
    expect(parcel.subscriptions.map((each) => each.root)).toEqual([at('p'), at('q'), ...own.map(({ consumer }) => consumer.root)]);
    expect([...joining, ...own].every(({ calls }) => calls.join() === 'fed')).toBe(true);
  });

  // /p's stream drops .git/objects/**, which a watch of /p/.git reads as objects/** (a linked worktree's common folder)
  it('opens a stream of its own for a watch whose root lies inside a skipped path of more than one name', async () => {
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel);
    hub.attach(recorder(at('p'), SKIP).consumer);
    await settle();
    const git = recorder(at('p', '.git'), SKIP);
    hub.attach(git.consumer);
    await hub.idle();
    await settle();
    expect(parcel.subscriptions.map((each) => each.root)).toEqual([at('p'), at('p', '.git')]);
    for (const each of parcel.live()) each.deliver(null, [{ type: 'create', path: at('p', '.git', 'objects', 'ab') }]);
    expect(git.calls).toEqual(['fed', 'create objects/ab']);
  });

  it('replaces the streams below a folder asked for, and has their consumers read what they missed', async () => {
    const parcel = fakeParcel();
    const hub = hubOn(parcel);
    const [a, b] = [recorder(at('p', 'a'), TREE), recorder(at('p', 'b'), CHILDREN)];
    hub.attach(a.consumer);
    hub.attach(b.consumer);
    await settle();
    for (const each of parcel.subscriptions) each.live();
    await settle();
    expect(parcel.subscriptions.map((each) => each.root)).toEqual([at('p', 'a'), at('p', 'b')]);

    const parent = recorder(at('p'), CHILDREN);
    hub.attach(parent.consumer);
    expect(a.calls).toEqual(['fed', 'down']);
    expect(b.calls).toEqual(['fed', 'down']);
    await settle();
    // the new stream starts only once the ones it replaces stopped
    expect(parcel.subscriptions.map((each) => [each.root, each.state])).toEqual([[at('p', 'a'), 'unsubscribed'], [at('p', 'b'), 'unsubscribed'], [at('p'), 'pending']]);
    parcel.subscriptions[2]!.live();
    await settle();
    expect(a.calls).toEqual(['fed', 'down', 'fed again']);
    expect(b.calls).toEqual(['fed', 'down', 'fed again']);
    expect(parent.calls).toEqual(['fed']);

    const ignore = parcel.subscriptions[2]!.ignore!;
    expect(['a', 'a/x', 'a/x/y', 'b', 'b/x', 'c'].filter((rel) => nativeIgnores(ignore, rel))).toEqual([]);
    expect(['b/x/y', 'c/x'].filter((rel) => nativeIgnores(ignore, rel))).toEqual(['b/x/y', 'c/x']);
    parcel.subscriptions[2]!.deliver(null, [{ type: 'create', path: at('p', 'a', 'x', 'y') }, { type: 'create', path: at('p', 'c') }]);
    expect(a.calls.slice(3)).toEqual(['create x/y']);
    expect(b.calls.slice(3)).toEqual([]);
    expect(parent.calls.slice(1)).toEqual(['create c']);
  });

  it('starts the stream replacing one that is retrying only once that one\'s unsubscribe settled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parcel = fakeParcel({ hold: true });
    const hub = hubOn(parcel, 1);
    hub.attach(recorder(at('p', 'a'), TREE).consumer);
    await vi.advanceTimersByTimeAsync(0);
    parcel.subscriptions[0]!.live();
    await vi.advanceTimersByTimeAsync(0);
    parcel.subscriptions[0]!.deliver(new Error(START_FAILED), []);
    await vi.advanceTimersByTimeAsync(0);
    expect(parcel.subscriptions[0]!.state).toBe('stopping');
    const parent = recorder(at('p'), CHILDREN);
    hub.attach(parent.consumer);
    await vi.advanceTimersByTimeAsync(5000);
    expect(parcel.subscriptions).toHaveLength(1);
    parcel.subscriptions[0]!.stop!();
    await vi.advanceTimersByTimeAsync(0);
    expect(parcel.subscriptions.map((each) => each.root)).toEqual([at('p', 'a'), at('p')]);
    expect(parcel.peak()).toBe(1);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('never holds more native streams than its budget through any interleaving (seed %i)', async (seed) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const random = seeded(seed);
    const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(random() * items.length)];
    const parcel = fakeParcel({ hold: true });
    const budget = 4;
    const hub = hubOn(parcel, budget);
    const roots = [at('a'), at('a', 'x'), at('a', 'x', 'y'), at('a', 'z'), at('b'), at('b', 'node_modules', 'k'), at('c', 'd'), at('e', 'f', 'g'), at('h')];
    const scopes = [TREE, CHILDREN, SKIP, { kind: 'tree', names: ['auth.json'] } as const];
    const held: Array<{ dispose(): void }> = [];
    for (let step = 0; step < 400; step++) {
      const roll = random();
      if (roll < 0.3) held.push(hub.attach(recorder(pick(roots)!, pick(scopes)!).consumer));
      else if (roll < 0.45) held.splice(Math.floor(random() * held.length), 1)[0]?.dispose();
      else if (roll < 0.6) pick(parcel.subscriptions.filter((each) => each.state === 'pending'))?.live();
      else if (roll < 0.65) pick(parcel.subscriptions.filter((each) => each.state === 'pending'))?.fail(new Error(START_FAILED));
      else if (roll < 0.72) pick(parcel.live())?.deliver(new Error(START_FAILED), []);
      else if (roll < 0.85) pick(parcel.subscriptions.filter((each) => each.stop !== undefined))?.stop?.();
      else await vi.advanceTimersByTimeAsync(Math.floor(random() * 3000));
      await vi.advanceTimersByTimeAsync(0);
      expect(parcel.peak()).toBeLessThanOrEqual(budget);
    }
  });

  it('past the budget shares a stream of a folder holding the watch, logged once', async () => {
    const parcel = fakeParcel({ auto: true });
    const logged: string[] = [];
    const hub = hubOn(parcel, 2);
    const [x, y, z] = [at('a', 'x'), at('b', 'y'), at('a', 'z')].map((root) => recorder(root, TREE, (line) => logged.push(line)));
    hub.attach(x!.consumer);
    hub.attach(y!.consumer);
    await settle();
    hub.attach(z!.consumer);
    await hub.idle();
    await settle();
    expect(parcel.live().map((each) => each.root).sort()).toEqual([at('a'), at('b', 'y')]);
    expect(x!.calls).toEqual(['fed', 'down', 'fed again']);
    expect(z!.calls).toEqual(['fed']);
    expect(logged).toEqual([`[watcher] the 2 FSEvents streams this process takes are in use; from now on a watch past them shares a stream of a folder holding it, first ${at('a', 'z')} on ${at('a')}, replacing 1 stream there`]);
    // a later watch below that folder is already covered
    const w = recorder(at('a', 'z', 'w'), CHILDREN);
    hub.attach(w.consumer);
    await settle();
    expect(parcel.subscriptions).toHaveLength(3);
    expect(w.calls).toEqual(['fed']);
  });

  it('past the budget replaces a stream once for many sibling folders below a folder it skips, its watches read again once', async () => {
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, 2);
    const project = recorder(at('p'), SKIP);
    hub.attach(project.consumer);
    hub.attach(recorder(at('q'), TREE).consumer);
    await hub.idle();
    await settle();
    const expanded = ['a', 'b', 'c', 'd', 'e'].map((name) => recorder(at('p', 'node_modules', name), CHILDREN));
    for (const { consumer } of expanded) {
      hub.attach(consumer);
      await hub.idle();
      await settle();
    }
    expect(parcel.subscriptions).toHaveLength(3);
    expect(project.calls).toEqual(['fed', 'down', 'fed again']);
    parcel.live().find((each) => each.root === at('p'))!.deliver(null, [{ type: 'create', path: at('p', 'node_modules', 'd', 'x.js') }]);
    expect(expanded[3]!.calls).toEqual(['fed', 'create x.js']);
  });

  it('leaves a watch down past the budget where only a volume\'s root holds it, logged once, and watches it once a stream frees', async () => {
    const parcel = fakeParcel({ auto: true });
    const logged: string[] = [];
    const hub = hubOn(parcel, 2);
    const volume = path.parse(base).root;
    const [x, y, z, w] = ['x', 'y', 'z', 'w'].map((name) => recorder(path.join(volume, name, 'in'), TREE, (line) => logged.push(line)));
    const held = hub.attach(x!.consumer);
    hub.attach(y!.consumer);
    hub.attach(z!.consumer);
    hub.attach(w!.consumer);
    await hub.idle();
    await settle();
    expect(parcel.live().map((each) => each.root)).toEqual([x!.consumer.root, y!.consumer.root]);
    expect([z!.calls, w!.calls]).toEqual([['down'], ['down']]);
    expect(logged).toEqual([`[watcher] the 2 FSEvents streams this process takes are in use and none lies in a folder that may hold ${z!.consumer.root}; it is not watched until one closes`]);

    held.dispose();
    await hub.idle();
    await settle();
    expect(parcel.live().map((each) => each.root)).toEqual([y!.consumer.root, z!.consumer.root]);
    expect([z!.calls, w!.calls]).toEqual([['down', 'fed again'], ['down']]);
    expect(logged).toHaveLength(1);
  });

  it('gives a waiting watch the slot a leaving one frees only once that one\'s stream stopped', async () => {
    const parcel = fakeParcel({ auto: true, hold: true });
    const hub = hubOn(parcel, 1);
    const volume = path.parse(base).root;
    const [x, z] = ['x', 'z'].map((name) => recorder(path.join(volume, name, 'in'), TREE));
    const held = hub.attach(x!.consumer);
    hub.attach(z!.consumer);
    await settle();
    held.dispose();
    await settle();
    expect(parcel.subscriptions.map((each) => [each.root, each.state])).toEqual([[x!.consumer.root, 'stopping']]);
    expect(z!.calls).toEqual(['down']);
    parcel.subscriptions[0]!.stop!();
    await settle();
    expect(parcel.subscriptions.map((each) => [each.root, each.state])).toEqual([[x!.consumer.root, 'unsubscribed'], [z!.consumer.root, 'live']]);
    expect(z!.calls).toEqual(['down', 'fed again']);
  });

  it('feeds a waiting watch from a stream opened later that holds it', async () => {
    const parcel = fakeParcel({ hold: true });
    const hub = hubOn(parcel, 1);
    const volume = path.parse(base).root;
    const x = recorder(path.join(volume, 'x', 'in'), TREE);
    const z = recorder(path.join(volume, 'z', 'in'), CHILDREN);
    hub.attach(x.consumer);
    hub.attach(z.consumer);
    await settle();
    parcel.subscriptions[0]!.live();
    await settle();
    expect(z.calls).toEqual(['down']);
    // a watch of the volume replaces the stream, and holds the waiting watch's paths
    hub.attach(recorder(volume, TREE).consumer);
    await settle();
    expect(z.calls).toEqual(['down']);
    parcel.subscriptions[0]!.stop!();
    await settle();
    parcel.subscriptions[1]!.live();
    await settle();
    expect(parcel.subscriptions.map((each) => each.root)).toEqual([x.consumer.root, volume]);
    expect(z.calls).toEqual(['down', 'fed again']);
  });

  it('attaches a watch to a live stream that holds it rather than to a deeper one that is retrying', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel);
    hub.attach(recorder(at('p'), { kind: 'tree', skip: ['y/q'] }).consumer);
    hub.attach(recorder(at('p', 'y'), TREE).consumer);
    await vi.advanceTimersByTimeAsync(0);
    expect(parcel.subscriptions.map((each) => each.root)).toEqual([at('p'), at('p', 'y')]);
    parcel.subscriptions[1]!.deliver(new Error(START_FAILED), []);
    const inner = recorder(at('p', 'y', 'z'), CHILDREN);
    hub.attach(inner.consumer);
    await vi.advanceTimersByTimeAsync(0);
    expect(inner.calls).toEqual(['fed']);
  });

  it('leaves a stream that failed to start down, logged, and opens it again after 1 s doubling, its consumers reading what they missed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parcel = fakeParcel();
    const logged: string[] = [];
    const hub = hubOn(parcel);
    const log = (line: string): number => logged.push(line);
    const tree = recorder(at('p'), TREE, log);
    const shallow = recorder(at('p', 'a'), CHILDREN, log);
    hub.attach(tree.consumer);
    hub.attach(shallow.consumer);
    await vi.advanceTimersByTimeAsync(0);
    parcel.subscriptions[0]!.fail(new Error(START_FAILED));
    await vi.advanceTimersByTimeAsync(0);
    expect([tree.calls, shallow.calls]).toEqual([['down'], ['down']]);
    expect(logged).toEqual([`[watcher] watching ${at('p')} failed: ${START_FAILED}; trying again in 1 s`]);

    await vi.advanceTimersByTimeAsync(999);
    expect(parcel.subscriptions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(parcel.subscriptions).toHaveLength(2);
    parcel.subscriptions[1]!.fail(new Error(START_FAILED));
    await vi.advanceTimersByTimeAsync(1999);
    expect(parcel.subscriptions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    parcel.subscriptions[2]!.live();
    await vi.advanceTimersByTimeAsync(0);
    expect([tree.calls, shallow.calls]).toEqual([['down', 'fed again'], ['down', 'fed again']]);
  });

  it('grows the backoff of a stream that fails soon after each start, logging each step once, and starts it over once it held', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const parcel = fakeParcel({ auto: true });
    const logged: string[] = [];
    const hub = hubOn(parcel);
    hub.attach(recorder(at('p'), TREE, (line) => logged.push(line)).consumer);
    await vi.advanceTimersByTimeAsync(0);
    const reopened = async (): Promise<number> => {
      const before = parcel.subscriptions.length;
      parcel.subscriptions.at(-1)!.deliver(new Error(START_FAILED), []);
      const started = Date.now();
      while (parcel.subscriptions.length === before) await vi.advanceTimersByTimeAsync(100);
      return Math.round((Date.now() - started) / 1000);
    };
    const delays: number[] = [];
    for (let flap = 0; flap < 9; flap++) delays.push(await reopened());
    expect(delays).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
    expect(logged.map((line) => line.replace(/.*trying again in /, ''))).toEqual(['1 s', '2 s', '4 s', '8 s', '16 s', '32 s', '60 s']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await reopened()).toBe(1);
    expect(logged).toHaveLength(8);
  });

  it('has every consumer of a stream read what a batch with dropped events may have hidden, on the same stream', async () => {
    const parcel = fakeParcel({ auto: true });
    const logged: string[] = [];
    const hub = hubOn(parcel);
    const log = (line: string): number => logged.push(line);
    const tree = recorder(at('p'), TREE, log);
    const shallow = recorder(at('p', 'a'), CHILDREN, log);
    hub.attach(tree.consumer);
    hub.attach(shallow.consumer);
    await settle();
    parcel.subscriptions[0]!.deliver(new Error('Events were dropped by the kernel. File system must be re-scanned.'), [{ type: 'create', path: at('p', 'a', 'x') }]);
    expect(tree.calls).toEqual(['fed', 'create a/x', 'fed again']);
    expect(shallow.calls).toEqual(['fed', 'create x', 'fed again']);
    expect(logged).toEqual([`[watcher] ${at('p')}: Events were dropped by the kernel. File system must be re-scanned.`]);
    expect(parcel.subscriptions).toHaveLength(1);
    expect(parcel.subscriptions[0]!.state).toBe('live');
  });

  it('has a stream\'s consumers read again once at the first batch of a run with dropped events and once a second after, down meanwhile, logged once a run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parcel = fakeParcel({ auto: true });
    const logged: string[] = [];
    const hub = hubOn(parcel);
    const tree = recorder(at('p'), TREE, (line) => logged.push(line));
    hub.attach(tree.consumer);
    await vi.advanceTimersByTimeAsync(0);
    for (let batch = 0; batch < 10; batch++) {
      parcel.subscriptions[0]!.deliver(new Error(DROPPED), [{ type: 'create', path: at('p', `f${batch}`) }]);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(tree.calls).toEqual(['fed', 'create f0', 'fed again', 'create f1', 'down', ...Array.from({ length: 8 }, (_unused, index) => `create f${index + 2}`)]);
    await vi.advanceTimersByTimeAsync(PARCEL_QUIET_MS);
    expect(tree.calls.slice(13)).toEqual(['fed again']);
    expect(logged).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PARCEL_QUIET_MS);
    parcel.subscriptions[0]!.deliver(new Error(DROPPED), []);
    expect(tree.calls.slice(14)).toEqual(['fed again']);
    expect(logged).toHaveLength(2);
  });

  it('delivers to every other consumer of a stream and takes its own steps when one consumer throws, logged through that consumer', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      const folders = fakeFolders();
      const parcel = fakeParcel({ auto: true });
      const logged: string[] = [];
      const hub = hubOn(parcel, undefined, folders.identify);
      const boom = (): never => {
        throw new Error('boom');
      };
      hub.attach({ root: at('p', 't'), scope: TREE, log: (line) => logged.push(line), events: boom, fed: boom, down: boom });
      const other = recorder(at('p'), TREE);
      hub.attach(other.consumer);
      await settle();
      expect(other.calls).toEqual(['fed']);
      // another folder at the throwing consumer's root has the hub call its down and fed
      folders.inodes.set(at('p', 't'), 2n);
      parcel.subscriptions.at(-1)!.deliver(new Error(DROPPED), [{ type: 'create', path: at('p', 't', 'x') }, { type: 'update', path: at('p', 't') }]);
      await settle();
      await settle();
      expect(other.calls).toEqual(['fed', 'create t/x', 'update t', 'fed again']);
      const threw = logged.filter((line) => line.includes('threw'));
      expect(threw.length).toBeGreaterThan(0);
      expect(new Set(threw)).toEqual(new Set([`[watcher] a watch of ${at('p', 't')} threw: boom`]));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it.each([
    ['as its stream goes live', (again: boolean) => !again],
    ['as it reads again after dropped events', (again: boolean) => again],
  ])('reads no more the root of a stream whose last consumer left %s', async (_when, leavesAt) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folders = fakeFolders();
    const reads: string[] = [];
    const identify: IdentifyFolder = (p) => {
      reads.push(p);
      return folders.identify(p);
    };
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, undefined, identify);
    let readsAtLeave: number | undefined;
    const held = hub.attach({
      ...recorder(at('p'), TREE).consumer,
      fed: (again) => {
        if (!leavesAt(again)) return;
        held.dispose();
        readsAtLeave = reads.length;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    parcel.subscriptions[0]!.deliver(new Error(DROPPED), []);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(readsAtLeave).toBeDefined();
    expect(reads.slice(readsAtLeave)).toEqual([]);
    expect(parcel.subscriptions[0]!.state).toBe('unsubscribed');
  });

  it('takes a watch whose root ends in a separator as a watch of its folder', async () => {
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel);
    hub.attach(recorder(at('p'), TREE).consumer);
    const inner = recorder(`${at('p', 'a')}${path.sep}`, CHILDREN);
    hub.attach(inner.consumer);
    await settle();
    parcel.subscriptions[0]!.deliver(null, [{ type: 'create', path: at('p', 'a', 'x') }]);
    expect(inner.calls).toEqual(['fed', 'create x']);
  });

  it('unsubscribes a stream exactly when its last consumer leaves, and one still starting once it lands', async () => {
    const parcel = fakeParcel();
    const hub = hubOn(parcel);
    const held = [recorder(at('p'), TREE), recorder(at('p', 'a'), CHILDREN), recorder(at('p'), CHILDREN)].map(({ consumer }) => hub.attach(consumer));
    await settle();
    parcel.subscriptions[0]!.live();
    await settle();
    held[0]!.dispose();
    held[1]!.dispose();
    await hub.idle();
    expect(parcel.subscriptions[0]!.state).toBe('live');
    held[2]!.dispose();
    held[2]!.dispose();
    await hub.idle();
    expect(parcel.subscriptions[0]!.state).toBe('unsubscribed');

    const late = recorder(at('q'), TREE);
    const starting = hub.attach(late.consumer);
    await settle();
    starting.dispose();
    expect(parcel.subscriptions[1]!.state).toBe('pending');
    parcel.subscriptions[1]!.live();
    await hub.idle();
    expect(parcel.subscriptions[1]!.state).toBe('unsubscribed');
    parcel.subscriptions[1]!.deliver(new Error('Events were dropped by the kernel. File system must be re-scanned.'), [{ type: 'create', path: at('q', 'a') }]);
    expect(late.calls).toEqual([]);
  });

  it('logs an unsubscribe that fails after the last watch left its stream', async () => {
    const parcel = fakeParcel({ auto: true, failStop: true });
    const logged: string[] = [];
    const hub = hubOn(parcel);
    const held = hub.attach(recorder(at('p'), TREE, (line) => logged.push(line)).consumer);
    await settle();
    held.dispose();
    await hub.idle();
    expect(logged).toEqual([`[watcher] could not stop watching ${at('p')}: Unable to remove watcher`]);
  });

  it('leaves the consumers of a stream that reports another error down until it is open again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel);
    const tree = recorder(at('p'), TREE);
    hub.attach(tree.consumer);
    await vi.advanceTimersByTimeAsync(0);
    parcel.subscriptions[0]!.deliver(new Error(START_FAILED), []);
    expect(tree.calls).toEqual(['fed', 'down']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(parcel.subscriptions.map((each) => each.state)).toEqual(['unsubscribed', 'live']);
    expect(tree.calls).toEqual(['fed', 'down', 'fed again']);
  });

  it('delivers each event only to the consumers whose scope keeps it, and a change of a folder above a root as one at the root', async () => {
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel);
    const tree = recorder(at('p'), TREE);
    const children = recorder(at('p', 'a'), CHILDREN);
    const named = recorder(at('p', 'b'), { kind: 'tree', names: ['auth.json'] });
    const skipping = recorder(at('p', 'c'), { kind: 'tree', skip: ['node_modules'] });
    const deep = recorder(at('p', 'd', 'e'), CHILDREN);
    for (const { consumer } of [tree, children, named, skipping, deep]) hub.attach(consumer);
    await settle();
    const paths = [['a', 'x'], ['a', 'x', 'y'], ['b', 'auth.json.lock', 'z'], ['B', 'x'], ['b', 'AUTH.JSON', 'z'], ['b', 'sessions', 'z'], ['b', 'top'], ['c', 'node_modules', 'q'], ['c', 'node_modules'], ['c', 'src', 'q'], ['b'], ['d']];
    parcel.subscriptions[0]!.deliver(null, paths.map((names) => ({ type: 'update', path: at('p', ...names) })));
    expect(tree.calls.slice(1)).toEqual(paths.map((names) => `update ${names.join('/')}`));
    expect(children.calls.slice(1)).toEqual(['update x']);
    expect(named.calls.slice(1)).toEqual(['update auth.json.lock/z', 'update AUTH.JSON/z', 'update top', 'update .']);
    expect(skipping.calls.slice(1)).toEqual(['update node_modules', 'update src/q']);
    expect(deep.calls.slice(1)).toEqual(['update .']);
    parcel.subscriptions[0]!.deliver(null, [{ type: 'delete', path: at('p', 'd') }]);
    expect(deep.calls.slice(2)).toEqual(['delete .']);
  });

  it('hands a tree kept to names a path whose name lower-cases onto one of them through a non-ASCII letter', async () => {
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel);
    const keys = recorder(at('keys'), { kind: 'tree', names: ['key'] });
    hub.attach(keys.consumer);
    await settle();
    parcel.subscriptions[0]!.deliver(null, [{ type: 'create', path: at('keys', '\u212Aey.d', 'x') }, { type: 'create', path: at('keys', 'other', 'x') }]);
    expect(keys.calls).toEqual(['fed', 'create \u212Aey.d/x']);
  });
});

describe('a watch whose root moves', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // FSEvents names what lies below a folder renamed in case only by its new spelling, which no watch of the old one matches
  it.each([
    ['its root', at('p', 'Foo'), at('p', 'foo')],
    ['a folder between the stream\'s root and its own', at('p', 'Foo', 'b'), at('p', 'foo', 'b')],
  ])('leaves a watch down while %s is spelled otherwise, and feeds it again once the spelling is back', async (_what, root, respelled) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folders = fakeFolders();
    const parcel = fakeParcel({ auto: true });
    const logged: string[] = [];
    const hub = hubOn(parcel, undefined, folders.identify);
    hub.attach(recorder(at('p'), TREE).consumer);
    const inner = recorder(root, CHILDREN, (line) => logged.push(line));
    hub.attach(inner.consumer);
    await vi.advanceTimersByTimeAsync(0);
    folders.spelled.set(root, respelled);
    parcel.subscriptions[0]!.deliver(null, [{ type: 'delete', path: at('p', 'Foo') }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(inner.calls).toEqual(['fed', 'delete .', 'down']);
    expect(logged).toEqual([`[watcher] ${root} is now ${respelled}; it is not watched until it is back`]);
    parcel.subscriptions[0]!.deliver(null, [{ type: 'create', path: path.join(root, 'x') }]);
    expect(inner.calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(inner.calls).toHaveLength(3);
    folders.spelled.delete(root);
    await vi.advanceTimersByTimeAsync(2000);
    expect(inner.calls).toEqual(['fed', 'delete .', 'down', 'fed again']);
    expect(parcel.subscriptions).toHaveLength(1);
  });

  it('leaves a watch down whose root is given in another spelling than the volume\'s from the start', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folders = fakeFolders();
    folders.spelled.set(at('p', 'Foo'), at('p', 'foo'));
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, undefined, folders.identify);
    const stale = recorder(at('p', 'Foo'), TREE);
    hub.attach(stale.consumer);
    await vi.advanceTimersByTimeAsync(0);
    expect(stale.calls).toEqual(['down']);
    expect(parcel.live()).toEqual([]);
  });

  it('has a watch read its root again where another folder took its place, on the same stream', async () => {
    const folders = fakeFolders();
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, undefined, folders.identify);
    hub.attach(recorder(at('p'), TREE).consumer);
    const inner = recorder(at('p', 'a'), CHILDREN);
    hub.attach(inner.consumer);
    await settle();
    parcel.subscriptions[0]!.deliver(null, [{ type: 'update', path: at('p', 'a') }]);
    await settle();
    expect(inner.calls).toEqual(['fed', 'update .']);
    folders.inodes.set(at('p', 'a'), 2n);
    parcel.subscriptions[0]!.deliver(null, [{ type: 'update', path: at('p', 'a') }]);
    await settle();
    expect(inner.calls).toEqual(['fed', 'update .', 'update .', 'down', 'fed again']);
    expect(parcel.subscriptions).toHaveLength(1);
  });

  // parcel stops a stream at its root's removal (deletedRoot) even where its EventList dropped that delete against a create
  it.each([
    ['replaced', (folders: ReturnType<typeof fakeFolders>) => folders.inodes.set(at('p'), 2n)],
    ['removed', (folders: ReturnType<typeof fakeFolders>) => folders.gone.add(at('p'))],
  ])('opens again a stream whose root was %s with no event for it, once its batches are quiet', async (_how, change) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folders = fakeFolders();
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, undefined, folders.identify);
    const tree = recorder(at('p'), TREE);
    hub.attach(tree.consumer);
    await vi.advanceTimersByTimeAsync(0);
    change(folders);
    parcel.subscriptions[0]!.deliver(null, [{ type: 'create', path: at('p', 'x') }]);
    await vi.advanceTimersByTimeAsync(PARCEL_QUIET_MS - 1);
    expect(tree.calls).toEqual(['fed', 'create x']);
    await vi.advanceTimersByTimeAsync(1);
    expect(tree.calls).toEqual(['fed', 'create x', 'down']);
    folders.gone.clear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(parcel.subscriptions.map((each) => each.state)).toEqual(['unsubscribed', 'live']);
    expect(tree.calls).toEqual(['fed', 'create x', 'down', 'fed again']);
  });

  it('reads a live stream\'s root again every minute, for a removal parcel reported with no batch at all', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folders = fakeFolders();
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, undefined, folders.identify);
    const tree = recorder(at('p'), TREE);
    hub.attach(tree.consumer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tree.calls).toEqual(['fed']);
    folders.gone.add(at('p'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tree.calls).toEqual(['fed', 'down']);
  });

  it('reads a live stream\'s root again within a minute while its batches come less than a second apart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folders = fakeFolders();
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, undefined, folders.identify);
    const tree = recorder(at('p'), TREE);
    hub.attach(tree.consumer);
    await vi.advanceTimersByTimeAsync(0);
    folders.gone.add(at('p'));
    let elapsed = 0;
    while (tree.calls.at(-1) !== 'down' && elapsed < 120_000) {
      parcel.subscriptions[0]!.deliver(null, [{ type: 'update', path: at('p', 'x') }]);
      await vi.advanceTimersByTimeAsync(500);
      elapsed += 500;
    }
    expect(tree.calls.at(-1)).toBe('down');
    expect(elapsed).toBeLessThanOrEqual(60_000);
  });

  it('reads a stream\'s root once at a time on a volume that stops answering, and once more after the read in flight answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folders = fakeFolders();
    let hung = false;
    let reads = 0;
    const held: Array<() => void> = [];
    // a read in flight answers what the folder was when it started
    const identify: IdentifyFolder = (p) => {
      if (!hung || p !== at('p')) return folders.identify(p);
      reads++;
      const then = folders.identify(p);
      return new Promise((resolve) => held.push(() => resolve(then)));
    };
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, undefined, identify);
    const tree = recorder(at('p'), TREE);
    hub.attach(tree.consumer);
    await vi.advanceTimersByTimeAsync(0);
    hung = true;
    for (let tick = 0; tick < 8; tick++) {
      parcel.subscriptions[0]!.deliver(null, [{ type: 'update', path: at('p', `x${tick}`) }]);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(reads).toBe(1);
    folders.gone.add(at('p'));
    hung = false;
    held.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(tree.calls.at(-1)).toBe('down');
  });

  it('takes a batch naming a path outside the stream\'s root as a stream it cannot read, logged once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parcel = fakeParcel({ auto: true });
    const logged: string[] = [];
    const hub = hubOn(parcel);
    const tree = recorder(at('p'), TREE, (line) => logged.push(line));
    hub.attach(tree.consumer);
    await vi.advanceTimersByTimeAsync(0);
    const firmlinked = path.join(path.resolve('/System/Volumes/Data'), 'Users', 'u', 'p', 'x');
    parcel.subscriptions[0]!.deliver(null, [{ type: 'create', path: firmlinked }]);
    expect(tree.calls).toEqual(['fed', 'down']);
    await vi.advanceTimersByTimeAsync(1000);
    parcel.subscriptions[1]!.deliver(null, [{ type: 'create', path: firmlinked }]);
    expect(logged.filter((line) => line.includes('outside'))).toEqual([`[watcher] FSEvents named ${firmlinked}, outside ${at('p')} it watches; its watches are read again from a new stream`]);
  });
});

describe('a stream\'s native ignore', () => {
  const ignored = (ignore: RegExp | undefined, rels: readonly string[]): string[] => rels.filter((rel) => nativeIgnores(ignore, rel));

  it('drops only what no consumer reads, with no flags, as parcel matches it natively', () => {
    expect(ignoreFor([{ rel: [], scope: TREE }])).toBeUndefined();
    const shallow = ignoreFor([{ rel: [], scope: CHILDREN }])!;
    expect(shallow.flags).toBe('');
    expect(ignored(shallow, ['a', 'a/b', 'a/b/c'])).toEqual(['a/b', 'a/b/c']);

    const below = ignoreFor([{ rel: ['x', 'y'], scope: CHILDREN }])!;
    expect(ignored(below, ['x', 'x/y', 'x/y/z', 'q', 'x/z', 'x/y/z/w'])).toEqual(['q', 'x/z', 'x/y/z/w']);

    const names = ignoreFor([{ rel: [], scope: { kind: 'tree', names: ['auth.json', 'state.vscdb'] } }])!;
    expect(ignored(names, ['sessions/a.jsonl', 'xauth.json/a', 'authxjson/a', 'stateXvscdb/a'])).toEqual(['sessions/a.jsonl', 'xauth.json/a', 'authxjson/a', 'stateXvscdb/a']);
    expect(ignored(names, ['auth.json', 'sessions', 'auth.json.lock/x', 'AUTH.JSON.lock/x/y', 'auth.jsonx/y', 'state.vscdb-wal/a'])).toEqual([]);
    expect(ignoreFor([{ rel: [], scope: { kind: 'tree', names: ['caf\u00e9'] } }])).toBeUndefined();
    // JavaScript lower-cases U+212A to k and U+0130 to i with a dot above, which the pattern passes as their UTF-8 bytes
    const key = ignoreFor([{ rel: [], scope: { kind: 'tree', names: ['key'] } }])!;
    expect(ignored(key, ['\u212Aey.d/x', 'KEY/x', 'key.pub/x', 'kex/x', 'xkey/x'])).toEqual(['kex/x', 'xkey/x']);
    const api = ignoreFor([{ rel: [], scope: { kind: 'tree', names: ['api'] } }])!;
    expect(ignored(api, ['ap\u0130.d/x', 'API/x', 'apx/x'])).toEqual(['apx/x']);
    const agent = ignoreFor([{ rel: [], scope: { kind: 'tree', names: AGENT_NAMES } }])!;
    expect(ignored(agent, ['sessions/a.jsonl', 'extensions/x/y', 'models.applied.json.lock/x', 'MODELS.APPLIED.JSON.lock/x', 'auth.json.lock/x', 'models.applied.json'])).toEqual(['sessions/a.jsonl', 'extensions/x/y']);
    expect(ignoreFor([{ rel: [], scope: { kind: 'tree', names: [] } }])!.source).toBe(ignoreFor([{ rel: [], scope: CHILDREN }])!.source);
    const special = ignoreFor([{ rel: [], scope: { kind: 'tree', names: ['a+b(c)'] } }])!;
    expect(ignored(special, ['a+b(c).d/x', 'aab(c).d/x'])).toEqual(['aab(c).d/x']);

    const skip = ignoreFor([{ rel: [], scope: SKIP }])!;
    expect(ignored(skip, ['node_modules/a', 'a/node_modules/b', '.git/objects/x', 'node_modules', 'a/b', '.git/HEAD', 'xnode_modules/a'])).toEqual(['node_modules/a', 'a/node_modules/b', '.git/objects/x']);

    const both = ignoreFor([{ rel: ['a'], scope: TREE }, { rel: ['b'], scope: CHILDREN }])!;
    expect(ignored(both, ['a', 'a/x/y', 'b', 'b/x', 'b/x/y', 'c'])).toEqual(['b/x/y', 'c']);
  });

  // The names, rels and skipped paths the hub's patterns are made of, with their case and a non-ASCII letter that lower-cases onto one.
  const NAMES = [
    'a', 'b', 'x', '.git', 'objects', 'store', '.hg', 'node_modules', 'auth.json', 'AUTH.JSON.lock', 'key', '\u212Aey.d', 'ID_rsa', '\u0130d_rsa', 'sub',
    'sessions', 'models.applied.json', 'models.applied.json.lock', 'MODELS.APPL\u0130ED.JSON', 'models.damocles.json', 'api', 'ap\u0130.d', 'API.\u212A',
  ];
  const SCOPES: readonly FsEventsScope[] = [
    CHILDREN, TREE, SKIP,
    { kind: 'tree', skip: ['node_modules', '.git/objects', '.hg/store'] },
    { kind: 'tree', skip: ['node_modules'] },
    { kind: 'tree', names: ['auth.json'] },
    { kind: 'tree', names: ['auth.json', 'a'] },
    { kind: 'tree', names: ['key'] },
    { kind: 'tree', names: ['id_rsa'] },
    { kind: 'tree', names: AGENT_NAMES },
    { kind: 'tree', names: ['api', 'models.applied.json'] },
    { kind: 'tree', names: [] },
  ];

  it.each([1, 2, 3, 4, 5, 6])('lets through every path a watch reads wherever the hub says a stream holds the watch (seed %i)', (seed) => {
    const random = seeded(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const rel = (most: number): string[] => Array.from({ length: Math.floor(random() * (most + 1)) }, () => pick(NAMES));
    let held = 0;
    for (let trial = 0; trial < 4000; trial++) {
      const wanted: Want[] = Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({ rel: rel(2), scope: pick(SCOPES) }));
      const want: Want = { rel: [...pick(wanted).rel, ...rel(2)], scope: pick(SCOPES) };
      const ignore = ignoreFor(wanted);
      if (!covers(wanted, ignore, want)) continue;
      held++;
      // the folders down to its root, and what its scope keeps below that
      const paths = want.rel.map((_name, index) => want.rel.slice(0, index + 1));
      for (let probe = 0; probe < 40; probe++) {
        const below = Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(NAMES));
        if (keeps(want.scope, below)) paths.push([...want.rel, ...below]);
      }
      const dropped = paths.filter((names) => nativeIgnores(ignore, names.join('/')));
      expect({ wanted, want, dropped }).toEqual({ wanted, want, dropped: [] });
    }
    expect(held).toBeGreaterThan(400);
  });
});

describe('macOS tree watches on the hub', () => {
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
  let folder: string | undefined;
  afterEach(() => {
    vi.useRealTimers();
    if (folder !== undefined) fs.rmSync(folder, { recursive: true, force: true });
    folder = undefined;
  });

  it('reports every path below the root structural, a folder made and removed in it starting and stopping no stream', async () => {
    const parcel = fakeParcel();
    const hub = hubOn(parcel);
    const root = at('.pi', 'agent');
    const changes = recorded();
    const watch = watchTreeOn(hub, root, changes, () => undefined, ['auth.json']);
    expect(watch.enter).toBeUndefined();
    let ready = false;
    void watch.ready.then(() => (ready = true));
    await settle();
    expect(ready).toBe(false);
    parcel.subscriptions[0]!.live();
    await watch.ready;
    const lock = path.join(root, 'auth.json.lock');
    for (let write = 0; write < 3; write++) parcel.subscriptions[0]!.deliver(null, [{ type: 'create', path: lock }, { type: 'update', path: path.join(root, 'auth.json') }, { type: 'delete', path: lock }]);
    expect(changes.calls).toEqual(Array.from({ length: 3 }, () => [`changed ${lock} true`, `changed ${path.join(root, 'auth.json')} true`, `changed ${lock} true`]).flat());
    expect(parcel.subscriptions).toHaveLength(1);
    watch.dispose();
    await hub.idle();
    expect(parcel.subscriptions[0]!.state).toBe('unsubscribed');
  });

  it('asks for a rescan after dropped events, leaves the tree unwatched while no stream feeds it, and settles ready then', async () => {
    const parcel = fakeParcel();
    const hub = hubOn(parcel);
    const failing = recorded();
    const failed = watchTreeOn(hub, at('gone'), failing, () => undefined);
    await settle();
    parcel.subscriptions[0]!.fail(new Error('No such file or directory'));
    await failed.ready;
    expect(failing.calls).toEqual(['unwatched']);
    failed.dispose();

    const changes = recorded();
    const watch = watchTreeOn(hub, at('p'), changes, () => undefined);
    await settle();
    parcel.subscriptions[1]!.live();
    await watch.ready;
    parcel.subscriptions[1]!.deliver(new Error('Events were dropped by the kernel. File system must be re-scanned.'), [{ type: 'create', path: at('p', 'a') }]);
    expect(changes.calls).toEqual([`changed ${at('p', 'a')} true`, 'rescan']);
    watch.dispose();
  });

  // FSEvents names what lies below a root renamed in case only by its new spelling, and the rename keeps its inode
  it('leaves a tree whose root was renamed in case only unwatched, and rescans it once its spelling is back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folders = fakeFolders();
    const parcel = fakeParcel({ auto: true });
    const hub = hubOn(parcel, undefined, folders.identify);
    hub.attach(recorder(at('p'), TREE).consumer);
    const root = at('p', 'Proj');
    const changes = recorded();
    watchTreeOn(hub, root, changes, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    folders.spelled.set(root, at('p', 'proj'));
    parcel.subscriptions[0]!.deliver(null, [{ type: 'delete', path: root }, { type: 'create', path: at('p', 'proj') }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(changes.calls).toEqual(['unwatched']);
    folders.spelled.delete(root);
    await vi.advanceTimersByTimeAsync(1000);
    expect(changes.calls).toEqual(['unwatched', 'rescan']);
  });

  it('opens the stream of a root removed and made again anew, with a rescan once it is live', async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-hub-'));
    const root = fs.realpathSync.native(folder);
    const parcel = fakeParcel();
    const hub = createFsEventsHub(parcel.subscribe);
    const changes = recorded();
    const watch = watchTreeOn(hub, root, changes, () => undefined);
    await vi.waitFor(() => expect(parcel.subscriptions).toHaveLength(1));
    parcel.subscriptions[0]!.live();
    await watch.ready;

    // parcel stops the stream of a removed root
    fs.rmSync(root, { recursive: true });
    parcel.subscriptions[0]!.deliver(null, [{ type: 'delete', path: path.join(root, 'a') }, { type: 'delete', path: root }]);
    expect(changes.calls).toEqual([`changed ${path.join(root, 'a')} true`, 'unwatched']);
    await vi.waitFor(() => expect(parcel.subscriptions[0]!.state).toBe('unsubscribed'));
    fs.mkdirSync(root);
    await vi.waitFor(() => expect(parcel.subscriptions).toHaveLength(2), { timeout: 5000 });
    parcel.subscriptions[1]!.live();
    await vi.waitFor(() => expect(changes.calls.slice(2)).toEqual(['rescan']));
    watch.dispose();
  });
});
