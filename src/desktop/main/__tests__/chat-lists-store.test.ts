import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_LISTS_FILE, ChatListsStore, MAX_CHAT_LISTS_PROJECTS, MAX_STARRED_CHATS } from '../chat-lists-store';
import { MAX_ID_LENGTH, MAX_WORKTREE_ORDER } from '../../preload/shell-channels';

// gates: each write waits for the next one, when there is one; failures: the next writes that fail
const H = vi.hoisted(() => ({ gates: [] as Array<Promise<void>>, failures: 0 }));

vi.mock('../../../core/config/json-config-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../core/config/json-config-write')>();
  return {
    ...actual,
    writeJsonConfig: async (...args: Parameters<typeof actual.writeJsonConfig>): Promise<void> => {
      const gate = H.gates.shift();
      if (gate) await gate;
      if (H.failures > 0) {
        H.failures--;
        throw new Error('disk full');
      }
      return actual.writeJsonConfig(...args);
    },
  };
});

let dir: string;
let lines: string[];
let setAside: ReturnType<typeof vi.fn<(backupPath: string) => void>>;
let recovered: ReturnType<typeof vi.fn<() => void>>;
const log = (line: string): void => {
  lines.push(line);
};
const file = (): string => path.join(dir, CHAT_LISTS_FILE);
const create = (): ChatListsStore => new ChatListsStore(dir, log, { setAside, recovered });
const open = async (): Promise<ChatListsStore> => {
  const store = create();
  await store.ready();
  return store;
};
const fsError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: the file is held`), { code });
// The store's reads of chat-lists.json fail with each error in turn, then read the file again.
const failReads = (...errors: NodeJS.ErrnoException[]): void => {
  const readFile = fs.promises.readFile.bind(fs.promises);
  vi.spyOn(fs.promises, 'readFile').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
    const error = target === file() ? errors.shift() : undefined;
    return error ? Promise.reject(error) : (readFile as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
  }) as typeof fs.promises.readFile);
};
const ids = (count: number, prefix = 'w'): string[] => Array.from({ length: count }, (_, index) => `${prefix}${index}`);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-chat-lists-'));
  lines = [];
  setAside = vi.fn<(backupPath: string) => void>();
  recovered = vi.fn<() => void>();
  H.gates = [];
  H.failures = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('ChatListsStore', () => {
  it('keeps each project\'s worktree order across a relaunch, in the file\'s shape', async () => {
    const store = await open();
    expect(store.lists('p1')).toEqual({ worktreeOrder: [], starred: [] });
    await store.setWorktreeOrder('p1', ['b', 'a']);
    expect(store.lists('p1').worktreeOrder).toEqual(['b', 'a']);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ projects: { p1: { worktreeOrder: ['b', 'a'], starred: [] } } });
    expect((await open()).lists('p1').worktreeOrder).toEqual(['b', 'a']);
    expect(lines).toEqual([]);
  });

  it('refuses an order past its bound, with a repeat or a malformed id, and writes nothing', async () => {
    const store = await open();
    for (const order of [ids(MAX_WORKTREE_ORDER + 1), ['a', 'a'], [''], ['x'.repeat(MAX_ID_LENGTH + 1)]]) {
      await expect(store.setWorktreeOrder('p1', order)).rejects.toThrow('Malformed worktree order');
    }
    expect(fs.existsSync(file())).toBe(false);
    await store.setWorktreeOrder('p1', ids(MAX_WORKTREE_ORDER));
    expect(store.lists('p1').worktreeOrder).toHaveLength(MAX_WORKTREE_ORDER);
  });

  it('keeps the newest 200 projects, the project changed last the newest', async () => {
    const store = await open();
    for (const key of ids(MAX_CHAT_LISTS_PROJECTS, 'p')) await store.setWorktreeOrder(key, ['a']);
    await store.setWorktreeOrder('p0', ['b']);
    await store.setWorktreeOrder('new', ['c']);
    const kept = Object.keys((JSON.parse(fs.readFileSync(file(), 'utf8')) as { projects: object }).projects);
    expect(kept).toHaveLength(MAX_CHAT_LISTS_PROJECTS);
    expect(kept).not.toContain('p1');
    expect(kept.slice(-2)).toEqual(['p0', 'new']);
  });

  it('reads a file past its bounds as its newest projects and lists, and drops a malformed project alone, each logged', async () => {
    const projects: Record<string, unknown> = Object.fromEntries(ids(MAX_CHAT_LISTS_PROJECTS + 1, 'p').map((key) => [key, { worktreeOrder: ['a'], starred: [] }]));
    projects['p5'] = { worktreeOrder: 'a', starred: [] };
    projects['long'] = { worktreeOrder: [...ids(MAX_WORKTREE_ORDER + 1), 'w0'], starred: ids(MAX_STARRED_CHATS + 1, 's') };
    fs.writeFileSync(file(), JSON.stringify({ projects }));
    const store = await open();
    expect(store.lists('p0').worktreeOrder).toEqual([]);
    expect(store.lists('p1').worktreeOrder).toEqual(['a']);
    expect(store.lists('p5').worktreeOrder).toEqual([]);
    expect(store.lists('long')).toEqual({ worktreeOrder: ids(MAX_WORKTREE_ORDER), starred: ids(MAX_STARRED_CHATS, 's') });
    expect(lines).toEqual([
      '[chat-lists] dropping a malformed project',
      '[chat-lists] dropping the worktree order past 200',
      '[chat-lists] dropping the starred chats past 100',
      '[chat-lists] dropping the 1 oldest projects',
    ]);
  });

  it.each([
    ['text that is not JSON', '{"projects":'],
    ['a list', '[]'],
    ['a file with no projects', '{"version":1}'],
  ])('sets %s aside as chat-lists.json.bad, replacing an older one, tells the user once, and takes changes', async (_name, text) => {
    fs.writeFileSync(file(), text);
    fs.writeFileSync(`${file()}.bad`, 'older');
    const store = await open();
    expect(store.lists('p1')).toEqual({ worktreeOrder: [], starred: [] });
    expect(fs.existsSync(file())).toBe(false);
    expect(fs.readFileSync(`${file()}.bad`, 'utf8')).toBe(text);
    expect(setAside.mock.calls).toEqual([[`${file()}.bad`]]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[chat-lists\] .* does not parse .*; set aside as /);
    await store.setWorktreeOrder('p1', ['a']);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ projects: { p1: { worktreeOrder: ['a'], starred: [] } } });
    expect((await open()).lists('p1').worktreeOrder).toEqual(['a']);
    expect(setAside).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(`${file()}.bad`, 'utf8')).toBe(text);
  });

  it('reads a missing file as no lists, with no notice or log, and takes changes', async () => {
    const store = await open();
    expect(store.lists('p1')).toEqual({ worktreeOrder: [], starred: [] });
    expect(await store.setStarred('p1', 's1', true)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ projects: { p1: { worktreeOrder: [], starred: ['s1'] } } });
    expect(setAside).not.toHaveBeenCalled();
    expect(fs.existsSync(`${file()}.bad`)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('reads the file again while it is busy, keeping its lists, and a change after it writes them with its own', async () => {
    fs.writeFileSync(file(), JSON.stringify({ projects: { p1: { worktreeOrder: ['a'], starred: ['s1'] } } }));
    failReads(fsError('EBUSY'), fsError('EBUSY'));
    const store = await open();
    expect(store.lists('p1')).toEqual({ worktreeOrder: ['a'], starred: ['s1'] });
    expect(await store.setStarred('p1', 's2', true)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ projects: { p1: { worktreeOrder: ['a'], starred: ['s1', 's2'] } } });
    expect(setAside).not.toHaveBeenCalled();
    expect(recovered).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('refuses every change while the file cannot be read, never writing it, logs once, and takes changes once a read lands', async () => {
    const text = JSON.stringify({ projects: { p1: { worktreeOrder: ['a'], starred: ['s1'] } } });
    fs.writeFileSync(file(), text);
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    failReads(...Array.from({ length: 1000 }, () => fsError('EPERM')));
    const store = create();
    await vi.runAllTimersAsync();
    await store.ready();
    expect(store.lists('p1')).toEqual({ worktreeOrder: [], starred: [] });
    const refusals = [
      store.setStarred('p1', 's2', true),
      store.moveStarred('p1', 's1', 0),
      store.setWorktreeOrder('p2', ['b']),
      store.forgetChat('s1'),
      store.pruneStarred('p1', () => false),
      store.relocateProject('p1', 'p3'),
      store.forgetProjects(() => true),
    ].map((change) => expect(change).rejects.toThrow(/could not be read, so it is not changed/));
    await vi.runAllTimersAsync();
    await Promise.all(refusals);
    expect(fs.readFileSync(file(), 'utf8')).toBe(text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[chat-lists\] .* could not be read .*EPERM/);
    expect(recovered).not.toHaveBeenCalled();
    vi.useRealTimers();
    vi.restoreAllMocks();
    expect(await store.setStarred('p1', 's2', true)).toBe(true);
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(store.lists('p1')).toEqual({ worktreeOrder: ['a'], starred: ['s1', 's2'] });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ projects: { p1: { worktreeOrder: ['a'], starred: ['s1', 's2'] } } });
    expect(setAside).not.toHaveBeenCalled();
  });

  it('moves a relocated project\'s lists to its new key, and changes nothing a second time', async () => {
    const store = await open();
    await store.setWorktreeOrder('old', ['a', 'b']);
    await store.relocateProject('old', 'new');
    expect(store.lists('new').worktreeOrder).toEqual(['a', 'b']);
    expect(store.lists('old').worktreeOrder).toEqual([]);
    await store.relocateProject('old', 'new');
    expect(store.lists('new').worktreeOrder).toEqual(['a', 'b']);
    expect((await open()).lists('new').worktreeOrder).toEqual(['a', 'b']);
  });

  it('merges a relocated project into the lists a key it lands on has: its own first, the stars capped at 100', async () => {
    const store = await open();
    await store.setWorktreeOrder('moving', ['a', 'b']);
    await store.setWorktreeOrder('listed', ['c', 'a']);
    for (const id of ids(MAX_STARRED_CHATS - 1, 'm')) await store.setStarred('moving', id, true);
    for (const id of ['m0', 'l0', 'l1']) await store.setStarred('listed', id, true);
    await store.relocateProject('moving', 'listed');
    expect(store.lists('listed')).toEqual({ worktreeOrder: ['a', 'b', 'c'], starred: [...ids(MAX_STARRED_CHATS - 1, 'm'), 'l0'] });
    expect(store.lists('moving')).toEqual({ worktreeOrder: [], starred: [] });
    expect((await open()).lists('listed').starred).toHaveLength(MAX_STARRED_CHATS);
  });

  it('forgets the lists of the projects removed, and only theirs', async () => {
    const store = await open();
    await store.setStarred('ssh+h1|a', 's1', true);
    await store.setStarred('ssh+h1|b', 's2', true);
    await store.setStarred('local-p', 's3', true);
    await store.forgetProjects((key) => key.startsWith('ssh+h1|'));
    expect(store.lists('ssh+h1|a').starred).toEqual([]);
    expect(store.lists('local-p').starred).toEqual(['s3']);
    const before = fs.readFileSync(file(), 'utf8');
    await store.forgetProjects((key) => key === 'none');
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect(Object.keys((JSON.parse(before) as { projects: object }).projects)).toEqual(['local-p']);
  });

  // ProjectList.add takes a folder key of any length, so a long one is a project like any other.
  it('keeps a project whose key is longer than an id across a relaunch', async () => {
    const key = `C:\\${'deep\\'.repeat(60)}project`;
    expect(key.length).toBeGreaterThan(MAX_ID_LENGTH);
    const store = await open();
    await store.setStarred(key, 's1', true);
    expect((await open()).lists(key).starred).toEqual(['s1']);
    expect(lines).toEqual([]);
  });

  it('rejects a change whose write failed, leaving its lists as they were, and a retry writes it', async () => {
    const store = await open();
    await store.setStarred('p1', 's1', true);
    H.failures = 1;
    await expect(store.setStarred('p1', 's2', true)).rejects.toThrow('disk full');
    expect(store.lists('p1').starred).toEqual(['s1']);
    expect(await store.setStarred('p1', 's2', true)).toBe(true);
    expect(store.lists('p1').starred).toEqual(['s1', 's2']);
    expect((await open()).lists('p1').starred).toEqual(['s1', 's2']);
  });

  it('settles a flush only once a change queued while it waits has landed too', async () => {
    const store = await open();
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    H.gates.push(new Promise((resolve) => { releaseFirst = resolve; }), new Promise((resolve) => { releaseSecond = resolve; }));
    const first = store.setStarred('p1', 'a', true);
    let flushed = false;
    const flushing = store.flush().then(() => { flushed = true; });
    const second = store.setStarred('p1', 'b', true);
    releaseFirst();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(flushed).toBe(false);
    releaseSecond();
    await Promise.all([second, flushing]);
    expect(flushed).toBe(true);
    expect((await open()).lists('p1').starred).toEqual(['a', 'b']);
  });

  it('keeps the file\'s other lists when a change comes before the read finished', async () => {
    fs.writeFileSync(file(), JSON.stringify({ projects: { p1: { worktreeOrder: ['a'], starred: ['s1'] } } }));
    const store = create();
    await store.setWorktreeOrder('p2', ['b']);
    expect(store.lists('p1')).toEqual({ worktreeOrder: ['a'], starred: ['s1'] });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ projects: { p1: { worktreeOrder: ['a'], starred: ['s1'] }, p2: { worktreeOrder: ['b'], starred: [] } } });
  });

  it('stars a chat last, unstars it, and keeps the order across a relaunch', async () => {
    const store = await open();
    expect(await store.setStarred('p1', 's1', true)).toBe(true);
    expect(await store.setStarred('p1', 's2', true)).toBe(true);
    expect(await store.setStarred('p1', 's1', true)).toBe(true);
    expect(store.lists('p1').starred).toEqual(['s1', 's2']);
    expect(await store.setStarred('p1', 's3', true)).toBe(true);
    expect(await store.setStarred('p1', 's1', false)).toBe(true);
    expect(store.lists('p1').starred).toEqual(['s2', 's3']);
    expect((await open()).lists('p1')).toEqual({ worktreeOrder: [], starred: ['s2', 's3'] });
    await expect(store.setStarred('p1', '', true)).rejects.toThrow('Malformed chat id');
  });

  it('refuses a star past 100 per project, writing nothing, while another project still takes one', async () => {
    const store = await open();
    for (const id of ids(MAX_STARRED_CHATS, 's')) await store.setStarred('p1', id, true);
    const before = fs.readFileSync(file(), 'utf8');
    expect(await store.setStarred('p1', 'extra', true)).toBe(false);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect(store.lists('p1').starred).toHaveLength(MAX_STARRED_CHATS);
    expect(await store.setStarred('p2', 'extra', true)).toBe(true);
    expect(await store.setStarred('p1', 's0', false)).toBe(true);
    expect(await store.setStarred('p1', 'extra', true)).toBe(true);
    expect(store.lists('p1').starred.at(-1)).toBe('extra');
  });

  it('refuses the second of two concurrent stars at 99 and keeps every earlier star', async () => {
    const store = await open();
    for (const id of ids(MAX_STARRED_CHATS - 1, 's')) await store.setStarred('p1', id, true);
    const results = await Promise.all([store.setStarred('p1', 'x', true), store.setStarred('p1', 'y', true)]);
    expect(results).toEqual([true, false]);
    const expected = [...ids(MAX_STARRED_CHATS - 1, 's'), 'x'];
    expect(store.lists('p1').starred).toEqual(expected);
    expect((await open()).lists('p1').starred).toEqual(expected);
  });

  it('applies concurrent moves and unstars in call order on the state each earlier change left', async () => {
    const store = await open();
    for (const id of ['a', 'b', 'c']) await store.setStarred('p1', id, true);
    const results = await Promise.all([store.setStarred('p1', 'c', false), store.moveStarred('p1', 'c', 0), store.moveStarred('p1', 'b', 0)]);
    expect(results).toEqual([true, false, true]);
    expect(store.lists('p1').starred).toEqual(['b', 'a']);
  });

  it('moves a starred chat within its project, and refuses a chat it has not starred or an index past its stars', async () => {
    const store = await open();
    for (const id of ['a', 'b', 'c']) await store.setStarred('p1', id, true);
    expect(await store.moveStarred('p1', 'c', 0)).toBe(true);
    expect(store.lists('p1').starred).toEqual(['c', 'a', 'b']);
    expect(await store.moveStarred('p1', 'c', 2)).toBe(true);
    expect(store.lists('p1').starred).toEqual(['a', 'b', 'c']);
    for (const [id, index] of [['x', 0], ['a', 3], ['a', -1], ['a', 1.5]] as const) expect(await store.moveStarred('p1', id, index)).toBe(false);
    expect(await store.moveStarred('p2', 'a', 0)).toBe(false);
    expect((await open()).lists('p1').starred).toEqual(['a', 'b', 'c']);
  });

  it('unstars a deleted chat in every project, and prunes the stars a complete list lacks', async () => {
    const store = await open();
    for (const id of ['a', 'b', 'c']) await store.setStarred('p1', id, true);
    await store.setStarred('p2', 'b', true);
    await store.setWorktreeOrder('p1', ['w']);
    expect(await store.forgetChat('b')).toBe(true);
    expect(store.lists('p1')).toEqual({ worktreeOrder: ['w'], starred: ['a', 'c'] });
    expect(store.lists('p2').starred).toEqual([]);
    expect(await store.forgetChat('b')).toBe(false);
    expect(await store.pruneStarred('p1', (id) => id !== 'a')).toBe(true);
    expect(store.lists('p1').starred).toEqual(['c']);
    expect(await store.pruneStarred('p1', () => true)).toBe(false);
    expect(await store.pruneStarred('none', () => false)).toBe(false);
    expect((await open()).lists('p1')).toEqual({ worktreeOrder: ['w'], starred: ['c'] });
  });

  it('moves a relocated project\'s stars with its group order', async () => {
    const store = await open();
    await store.setStarred('old', 's1', true);
    await store.relocateProject('old', 'new');
    expect(store.lists('new').starred).toEqual(['s1']);
    expect(store.lists('old').starred).toEqual([]);
  });

  it('keeps a project keyed "__proto__" as an entry, never as the prototype', async () => {
    const store = await open();
    await store.setWorktreeOrder('__proto__', ['a']);
    expect((await open()).lists('__proto__').worktreeOrder).toEqual(['a']);
    expect(Object.keys((JSON.parse(fs.readFileSync(file(), 'utf8')) as { projects: object }).projects)).toEqual(['__proto__']);
  });
});
