import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_LISTS_FILE, ChatListsStore, MAX_CHAT_LISTS_PROJECTS, MAX_STARRED_CHATS } from '../chat-lists-store';
import { MAX_CHAT_TITLE_CHARS } from '../chat-title';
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
const chatIds = (store: ChatListsStore): string[] => store.starred().map((star) => star.chatId);
const saved = (): unknown => JSON.parse(fs.readFileSync(file(), 'utf8'));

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
    expect(store.lists('p1')).toEqual({ worktreeOrder: [] });
    await store.setWorktreeOrder('p1', ['b', 'a']);
    expect(store.lists('p1').worktreeOrder).toEqual(['b', 'a']);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ projects: { p1: { worktreeOrder: ['b', 'a'] } }, starred: [] });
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
    const projects: Record<string, unknown> = Object.fromEntries(ids(MAX_CHAT_LISTS_PROJECTS + 1, 'p').map((key) => [key, { worktreeOrder: ['a'] }]));
    projects['p5'] = { worktreeOrder: 'a' };
    projects['long'] = { worktreeOrder: [...ids(MAX_WORKTREE_ORDER + 1), 'w0'] };
    const starred = [...ids(MAX_STARRED_CHATS + 1, 's').map((chatId) => ({ projectKey: 'p1', chatId })), { projectKey: '', chatId: 'x' }, { projectKey: 'p1', chatId: 's0' }];
    fs.writeFileSync(file(), JSON.stringify({ projects, starred }));
    const store = await open();
    expect(store.lists('p0').worktreeOrder).toEqual([]);
    expect(store.lists('p1').worktreeOrder).toEqual(['a']);
    expect(store.lists('p5').worktreeOrder).toEqual([]);
    expect(store.lists('long')).toEqual({ worktreeOrder: ids(MAX_WORKTREE_ORDER) });
    expect(chatIds(store)).toEqual(ids(MAX_STARRED_CHATS, 's'));
    expect(lines).toEqual([
      '[chat-lists] dropping a malformed project',
      '[chat-lists] dropping the worktree order past 200',
      '[chat-lists] dropping a malformed starred chat',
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
    expect(store.lists('p1')).toEqual({ worktreeOrder: [] });
    expect(store.starred()).toEqual([]);
    expect(fs.existsSync(file())).toBe(false);
    expect(fs.readFileSync(`${file()}.bad`, 'utf8')).toBe(text);
    expect(setAside.mock.calls).toEqual([[`${file()}.bad`]]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[chat-lists\] .* does not parse .*; set aside as /);
    await store.setWorktreeOrder('p1', ['a']);
    expect(saved()).toEqual({ projects: { p1: { worktreeOrder: ['a'] } }, starred: [] });
    expect((await open()).lists('p1').worktreeOrder).toEqual(['a']);
    expect(setAside).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(`${file()}.bad`, 'utf8')).toBe(text);
  });

  it('reads a missing file as no lists, with no notice or log, and takes changes', async () => {
    const store = await open();
    expect(store.lists('p1')).toEqual({ worktreeOrder: [] });
    expect(store.starred()).toEqual([]);
    expect(await store.star('p1', 's1', 'Fix login')).toBe(true);
    expect(saved()).toEqual({ projects: {}, starred: [{ projectKey: 'p1', chatId: 's1', title: 'Fix login' }] });
    expect(setAside).not.toHaveBeenCalled();
    expect(fs.existsSync(`${file()}.bad`)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('reads the file again while it is busy, keeping its lists, and a change after it writes them with its own', async () => {
    fs.writeFileSync(file(), JSON.stringify({ projects: { p1: { worktreeOrder: ['a'] } }, starred: [{ projectKey: 'p1', chatId: 's1' }] }));
    failReads(fsError('EBUSY'), fsError('EBUSY'));
    const store = await open();
    expect(store.lists('p1')).toEqual({ worktreeOrder: ['a'] });
    expect(chatIds(store)).toEqual(['s1']);
    expect(await store.star('p2', 's2', undefined)).toBe(true);
    expect(saved()).toEqual({ projects: { p1: { worktreeOrder: ['a'] } }, starred: [{ projectKey: 'p1', chatId: 's1' }, { projectKey: 'p2', chatId: 's2' }] });
    expect(setAside).not.toHaveBeenCalled();
    expect(recovered).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('refuses every change while the file cannot be read, never writing it, logs once, and takes changes once a read lands', async () => {
    const text = JSON.stringify({ projects: { p1: { worktreeOrder: ['a'] } }, starred: [{ projectKey: 'p1', chatId: 's1' }] });
    fs.writeFileSync(file(), text);
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    failReads(...Array.from({ length: 1000 }, () => fsError('EPERM')));
    const store = create();
    await vi.runAllTimersAsync();
    await store.ready();
    expect(store.lists('p1')).toEqual({ worktreeOrder: [] });
    expect(store.starred()).toEqual([]);
    const refusals = [
      store.star('p1', 's2', undefined),
      store.moveStarred('s1', 0),
      store.setWorktreeOrder('p2', ['b']),
      store.unstar('s1'),
      store.setStarTitles(new Map([['s1', 'x']])),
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
    expect(await store.star('p1', 's2', undefined)).toBe(true);
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(store.lists('p1')).toEqual({ worktreeOrder: ['a'] });
    expect(saved()).toEqual({ projects: { p1: { worktreeOrder: ['a'] } }, starred: [{ projectKey: 'p1', chatId: 's1' }, { projectKey: 'p1', chatId: 's2' }] });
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

  // ProjectList.add takes a folder key of any length, so a long one is a project like any other.
  it('keeps a project whose key is longer than an id across a relaunch', async () => {
    const key = `C:\\${'deep\\'.repeat(60)}project`;
    expect(key.length).toBeGreaterThan(MAX_ID_LENGTH);
    const store = await open();
    await store.star(key, 's1', undefined);
    await store.setWorktreeOrder(key, ['a']);
    const reopened = await open();
    expect(reopened.starred()).toEqual([{ projectKey: key, chatId: 's1' }]);
    expect(reopened.lists(key).worktreeOrder).toEqual(['a']);
    expect(lines).toEqual([]);
  });

  it('rejects a change whose write failed, leaving its lists as they were, and a retry writes it', async () => {
    const store = await open();
    await store.star('p1', 's1', undefined);
    H.failures = 1;
    await expect(store.star('p1', 's2', undefined)).rejects.toThrow('disk full');
    expect(chatIds(store)).toEqual(['s1']);
    expect(await store.star('p1', 's2', undefined)).toBe(true);
    expect(chatIds(store)).toEqual(['s1', 's2']);
    expect(chatIds(await open())).toEqual(['s1', 's2']);
  });

  it('settles a flush only once a change queued while it waits has landed too', async () => {
    const store = await open();
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    H.gates.push(new Promise((resolve) => { releaseFirst = resolve; }), new Promise((resolve) => { releaseSecond = resolve; }));
    const first = store.star('p1', 'a', undefined);
    let flushed = false;
    const flushing = store.flush().then(() => { flushed = true; });
    const second = store.star('p1', 'b', undefined);
    releaseFirst();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(flushed).toBe(false);
    releaseSecond();
    await Promise.all([second, flushing]);
    expect(flushed).toBe(true);
    expect(chatIds(await open())).toEqual(['a', 'b']);
  });

  it('keeps the file\'s other lists when a change comes before the read finished', async () => {
    fs.writeFileSync(file(), JSON.stringify({ projects: { p1: { worktreeOrder: ['a'] } }, starred: [{ projectKey: 'p1', chatId: 's1' }] }));
    const store = create();
    await store.setWorktreeOrder('p2', ['b']);
    expect(store.lists('p1')).toEqual({ worktreeOrder: ['a'] });
    expect(saved()).toEqual({ projects: { p1: { worktreeOrder: ['a'] }, p2: { worktreeOrder: ['b'] } }, starred: [{ projectKey: 'p1', chatId: 's1' }] });
  });

  it('stars chats of any project last, once each, unstars one, and keeps the order and titles across a relaunch', async () => {
    const store = await open();
    expect(await store.star('p1', 's1', 'One')).toBe(true);
    expect(await store.star('ssh+h1|app', 's2', undefined)).toBe(true);
    expect(await store.star('p2', 's1', 'Again')).toBe(true);
    expect(store.starred()).toEqual([{ projectKey: 'p1', chatId: 's1', title: 'One' }, { projectKey: 'ssh+h1|app', chatId: 's2' }]);
    expect(await store.star('p1', 's3', ''.padEnd(MAX_CHAT_TITLE_CHARS + 5, 'x'))).toBe(true);
    expect(store.starred()[2]!.title).toHaveLength(MAX_CHAT_TITLE_CHARS);
    expect(await store.unstar('s1')).toBe(true);
    expect(await store.unstar('s1')).toBe(false);
    expect(chatIds(await open())).toEqual(['s2', 's3']);
    await expect(store.star('p1', '', undefined)).rejects.toThrow('Malformed starred chat');
    await expect(store.star('', 's9', undefined)).rejects.toThrow('Malformed starred chat');
  });

  it('cuts a hand-written title past the bound without splitting a character', async () => {
    const head = 'x'.repeat(MAX_CHAT_TITLE_CHARS - 1);
    fs.writeFileSync(file(), JSON.stringify({ projects: {}, starred: [{ projectKey: 'p1', chatId: 's1', title: `${head}\u{1F600}tail` }] }));
    expect((await open()).starred()[0]!.title).toBe(head);
  });

  it('refuses a star past 100 across every project, writing nothing, and takes one once a star went', async () => {
    const store = await open();
    for (const [index, id] of ids(MAX_STARRED_CHATS, 's').entries()) await store.star(`p${index % 3}`, id, undefined);
    const before = fs.readFileSync(file(), 'utf8');
    expect(await store.star('another', 'extra', undefined)).toBe(false);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect(await store.unstar('s0')).toBe(true);
    expect(await store.star('another', 'extra', undefined)).toBe(true);
    expect(chatIds(store).at(-1)).toBe('extra');
  });

  it('refuses the second of two concurrent stars at 99 and keeps every earlier star', async () => {
    const store = await open();
    for (const id of ids(MAX_STARRED_CHATS - 1, 's')) await store.star('p1', id, undefined);
    const results = await Promise.all([store.star('p1', 'x', undefined), store.star('p2', 'y', undefined)]);
    expect(results).toEqual([true, false]);
    const expected = [...ids(MAX_STARRED_CHATS - 1, 's'), 'x'];
    expect(chatIds(store)).toEqual(expected);
    expect(chatIds(await open())).toEqual(expected);
  });

  it('applies concurrent moves and unstars in call order on the state each earlier change left', async () => {
    const store = await open();
    for (const id of ['a', 'b', 'c']) await store.star('p1', id, undefined);
    const results = await Promise.all([store.unstar('c'), store.moveStarred('c', 0), store.moveStarred('b', 0)]);
    expect(results).toEqual([true, false, true]);
    expect(chatIds(store)).toEqual(['b', 'a']);
  });

  it('moves a star among every project\'s, and refuses a chat not starred or an index past the stars', async () => {
    const store = await open();
    await store.star('p1', 'a', undefined);
    await store.star('p2', 'b', undefined);
    await store.star('ssh+h1|app', 'c', undefined);
    expect(await store.moveStarred('c', 0)).toBe(true);
    expect(store.starred().map((star) => `${star.projectKey}:${star.chatId}`)).toEqual(['ssh+h1|app:c', 'p1:a', 'p2:b']);
    expect(await store.moveStarred('c', 2)).toBe(true);
    expect(chatIds(store)).toEqual(['a', 'b', 'c']);
    for (const [id, index] of [['x', 0], ['a', 3], ['a', -1], ['a', 1.5]] as const) expect(await store.moveStarred(id, index)).toBe(false);
    expect(chatIds(await open())).toEqual(['a', 'b', 'c']);
  });

  it('saves a changed title of a star and writes nothing when none changed', async () => {
    const store = await open();
    await store.star('p1', 'a', 'Old');
    await store.star('p2', 'b', undefined);
    expect(await store.setStarTitles(new Map([['a', 'New'], ['b', ''], ['gone', 'x']]))).toBe(true);
    expect(store.starred()).toEqual([{ projectKey: 'p1', chatId: 'a', title: 'New' }, { projectKey: 'p2', chatId: 'b', title: '' }]);
    const before = fs.readFileSync(file(), 'utf8');
    expect(await store.setStarTitles(new Map([['a', 'New']]))).toBe(false);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect((await open()).starred()[0]!.title).toBe('New');
  });

  it('prunes only the project\'s stars a complete list lacks', async () => {
    const store = await open();
    for (const id of ['a', 'b']) await store.star('p1', id, undefined);
    await store.star('p2', 'c', undefined);
    expect(await store.pruneStarred('p1', (id) => id !== 'a')).toBe(true);
    expect(await store.pruneStarred('p2', () => true)).toBe(false);
    expect(await store.pruneStarred('none', () => false)).toBe(false);
    expect(chatIds(store)).toEqual(['b', 'c']);
  });

  it('moves a relocated project\'s stars and group order to its new key, merging the order into one the key has', async () => {
    const store = await open();
    await store.setWorktreeOrder('moving', ['a', 'b']);
    await store.setWorktreeOrder('listed', ['c', 'a']);
    await store.star('moving', 's1', undefined);
    await store.star('other', 's2', undefined);
    await store.relocateProject('moving', 'listed');
    expect(store.lists('listed')).toEqual({ worktreeOrder: ['a', 'b', 'c'] });
    expect(store.lists('moving')).toEqual({ worktreeOrder: [] });
    expect(store.starred()).toEqual([{ projectKey: 'listed', chatId: 's1' }, { projectKey: 'other', chatId: 's2' }]);
    const before = fs.readFileSync(file(), 'utf8');
    await store.relocateProject('moving', 'listed');
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });

  it('moves the stars of a project that has no group order', async () => {
    const store = await open();
    await store.star('old', 's1', undefined);
    await store.relocateProject('old', 'new');
    expect(store.starred()).toEqual([{ projectKey: 'new', chatId: 's1' }]);
  });

  it('forgets the lists and stars of the projects removed, and only theirs', async () => {
    const store = await open();
    await store.star('ssh+h1|a', 's1', undefined);
    await store.star('ssh+h1|b', 's2', undefined);
    await store.star('local-p', 's3', undefined);
    await store.setWorktreeOrder('ssh+h1|a', ['w']);
    expect(await store.forgetProjects((key) => key.startsWith('ssh+h1|'))).toBe(true);
    expect(chatIds(store)).toEqual(['s3']);
    expect(store.lists('ssh+h1|a').worktreeOrder).toEqual([]);
    const before = fs.readFileSync(file(), 'utf8');
    expect(await store.forgetProjects((key) => key === 'none')).toBe(false);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });

  it('keeps a project keyed "__proto__" as an entry, never as the prototype', async () => {
    const store = await open();
    await store.setWorktreeOrder('__proto__', ['a']);
    expect((await open()).lists('__proto__').worktreeOrder).toEqual(['a']);
    expect(Object.keys((JSON.parse(fs.readFileSync(file(), 'utf8')) as { projects: object }).projects)).toEqual(['__proto__']);
  });
});
