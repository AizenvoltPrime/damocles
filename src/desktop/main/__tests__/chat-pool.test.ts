import { describe, expect, it } from 'vitest';
import { holdsWorktreeSetup, isActiveActivity } from '../../../shared/chat-retention';
import { ChatUnloads, ChatWorkQueue, chatsToUnload, parksOnUnload, RETAINED_IDLE_CHATS, type PooledChat } from '../chat-pool';

function chat(id: string, lastViewed: number, overrides: Partial<PooledChat> = {}): PooledChat {
  return { id, selected: false, active: false, restoring: false, hasSession: true, empty: false, lastViewed, ...overrides };
}

describe('chatsToUnload', () => {
  // A new chat leaves memory parked, never closed, so it stays listed with its setup
  it('names an empty chat for unload and parks it, while an idle stored chat unloads unparked', () => {
    const chats = [
      chat('fresh', 1, { empty: true, hasSession: false }),
      ...[3, 4, 5, 6].map((n) => chat(`c${n}`, n)),
      chat('selected', 7, { selected: true, empty: true, hasSession: false }),
    ];
    expect(chatsToUnload(chats).sort()).toEqual(['c3', 'fresh']);
    expect(chats.filter((each) => chatsToUnload(chats).includes(each.id)).filter(parksOnUnload).map((each) => each.id)).toEqual(['fresh']);
  });

  it('keeps an empty chat while its worktree is being created or set up or failed to be created, and drops one whose opt-in did no git work yet (rule 6)', () => {
    const chats = [
      chat('pending', 1, { empty: true, hasSession: false, worktreePhase: 'pending' }),
      chat('creating', 2, { empty: true, hasSession: false, worktreePhase: 'creating' }),
      chat('settingUp', 3, { empty: true, hasSession: false, worktreePhase: 'settingUp' }),
      chat('setupFailed', 4, { empty: true, hasSession: false, worktreePhase: 'setupFailed' }),
      chat('createFailed', 4, { empty: true, hasSession: false, worktreePhase: 'createFailed' }),
      chat('ready', 5, { empty: true, hasSession: false, worktreePhase: 'ready' }),
      chat('selected', 6, { selected: true }),
    ];
    expect(chatsToUnload(chats).sort()).toEqual(['pending', 'ready']);
    expect(['pending', 'creating', 'settingUp', 'setupFailed', 'createFailed', 'ready', 'none', 'deleted', undefined].filter((phase) => holdsWorktreeSetup(phase as never))).toEqual(['creating', 'settingUp', 'setupFailed', 'createFailed']);
  });

  // the unload closes the page, and with it a composer change only the page holds
  it('keeps a chat whose composer holds a change its draft could not keep, an empty new one included, outside the idle budget', () => {
    const chats = [chat('waiting', 0, { holdsUnsavedDraft: true }), chat('waitingNew', 0, { empty: true, hasSession: false, holdsUnsavedDraft: true }), ...[1, 2, 3, 4].map((n) => chat(`c${n}`, n))];
    expect(chatsToUnload(chats)).toEqual(['c1']);
  });

  // the unload closes the page; a page's held messages go only with a user's Delete
  it('keeps a remote chat holding messages for its host, an empty new one included, outside the idle budget', () => {
    const chats = [chat('held', 0, { holdsMessages: true }), chat('heldNew', 0, { empty: true, hasSession: false, holdsMessages: true }), ...[1, 2, 3, 4].map((n) => chat(`c${n}`, n))];
    expect(chatsToUnload(chats)).toEqual(['c1']);
  });

  it('counts a chat in setup as active, so the idle budget still keeps three others', () => {
    const chats = [chat('setup', 0, { worktreePhase: 'settingUp' }), ...[1, 2, 3, 4].map((n) => chat(`c${n}`, n))];
    expect(chatsToUnload(chats)).toEqual(['c1']);
  });

  it('keeps the selected chat and the 3 most recently viewed idle chats of 6 stored ones', () => {
    const chats = [1, 2, 3, 4, 5, 6].map((n) => chat(`c${n}`, n, { selected: n === 6 }));
    expect(RETAINED_IDLE_CHATS).toBe(3);
    expect(chatsToUnload(chats).sort()).toEqual(['c1', 'c2']);
  });

  it('never unloads an active chat however long ago it was viewed, and does not count it against the idle budget', () => {
    const chats = [
      chat('running', 1, { active: true }),
      chat('pages', 2, { active: true }),
      chat('a', 3),
      chat('b', 4),
      chat('c', 5),
      chat('d', 6),
      chat('selected', 7, { selected: true }),
    ];
    expect(chatsToUnload(chats)).toEqual(['a']);
  });

  it('keeps an active chat through 4 other selections', () => {
    let chats = [chat('busy', 0, { active: true }), ...[1, 2, 3, 4].map((n) => chat(`c${n}`, 0))];
    for (let viewed = 1; viewed <= 4; viewed++) {
      chats = chats.map((entry) => (entry.id === `c${viewed}` ? { ...entry, selected: true, lastViewed: viewed } : { ...entry, selected: false }));
      expect(chatsToUnload(chats)).not.toContain('busy');
    }
  });

  it('never unloads a chat with no session file that has a conversation', () => {
    const chats = [chat('unwritten', 1, { hasSession: false }), chat('a', 2), chat('b', 3), chat('c', 4), chat('sel', 5, { selected: true })];
    expect(chatsToUnload(chats)).toEqual([]);
  });

  it('drops an empty new chat once it is no longer selected, but not while it is', () => {
    expect(chatsToUnload([chat('empty', 9, { empty: true, hasSession: false, selected: true })])).toEqual([]);
    expect(chatsToUnload([chat('empty', 9, { empty: true, hasSession: false }), chat('sel', 10, { selected: true })])).toEqual(['empty']);
  });

  it('keeps an empty chat that is active', () => {
    expect(chatsToUnload([chat('empty', 1, { empty: true, hasSession: false, active: true }), chat('sel', 2, { selected: true })])).toEqual([]);
  });

  it('keeps every chat still restoring its saved session, outside the idle budget, and applies the budget once they are bound', () => {
    const chats = [...[1, 2, 3, 4, 5].map((n) => chat(`r${n}`, n, { restoring: true })), chat('sel', 6, { selected: true })];
    expect(chatsToUnload(chats)).toEqual([]);
    expect(chatsToUnload([...chats, chat('a', 7), chat('b', 8), chat('c', 9)])).toEqual([]);
    expect(chatsToUnload(chats.map((entry) => ({ ...entry, restoring: false }))).sort()).toEqual(['r1', 'r2']);
  });

  it('unloads an empty chat whose kept first prompt is back in its composer, which its stored draft keeps (rule 6)', () => {
    const chats = [chat('kept', 0, { empty: true, hasSession: false }), ...[1, 2, 3, 4].map((n) => chat(`c${n}`, n)), chat('sel', 5, { selected: true })];
    expect(chatsToUnload(chats)).toEqual(['kept', 'c1']);
  });

  it('never drops a restoring chat as empty, even while core reports no conversation for it', () => {
    expect(chatsToUnload([chat('restoring', 1, { restoring: true, empty: true, hasSession: false }), chat('sel', 2, { selected: true })])).toEqual([]);
  });
});

describe('isActiveActivity', () => {
  it('counts a running or waiting chat and one with background work as active until an event clears it', () => {
    expect(isActiveActivity({ state: 'running', background: false })).toBe(true);
    expect(isActiveActivity({ state: 'requires_action', background: false })).toBe(true);
    expect(isActiveActivity({ state: 'idle', background: true })).toBe(true);
    expect(isActiveActivity({ state: 'idle', background: false })).toBe(false);
    expect(isActiveActivity(undefined)).toBe(false);
  });
});

describe('ChatWorkQueue', () => {
  it('runs one chat\'s work in order and lets other chats run meanwhile', async () => {
    const queue = new ChatWorkQueue();
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const first = queue.run('a', async () => {
      await held;
      order.push('a1');
    });
    const second = queue.run('a', async () => {
      order.push('a2');
    });
    await queue.run('b', async () => {
      order.push('b1');
    });
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['b1', 'a1', 'a2']);
  });

  it('runs the next work after a failed one and hands the failure to its own caller', async () => {
    const queue = new ChatWorkQueue();
    const failed = queue.run('a', async () => {
      throw new Error('boom');
    });
    const next = queue.run('a', async () => 'ran');
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ran');
  });
});

// An unload asked just before a drop reaches core on the resume, so its answer, and the page's close, can come at any time.
describe('ChatUnloads', () => {
  const answerLater = () => {
    let answer!: (closed: boolean) => void;
    return { ask: () => new Promise<boolean>((resolve) => { answer = resolve; }), answer: (closed: boolean) => answer(closed) };
  };

  it('holds a show of a chat whose unload core has not answered, and runs it once core answered', async () => {
    const unloads = new ChatUnloads<string>();
    const core = answerLater();
    const unloaded = unloads.unload('a', core.ask);
    const shown: string[] = [];
    expect(unloads.defer('a', () => shown.push('a after the answer'))).toBe(true);
    expect(unloads.defer('b', () => shown.push('b'))).toBe(false);
    // b shown since: a's show is dropped
    expect(unloads.defer('a', () => shown.push('a again'))).toBe(true);
    core.answer(true);
    expect(await unloaded).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(shown).toEqual(['a again']);
    // answered: a shows at once
    expect(unloads.defer('a', () => shown.push('never'))).toBe(false);
  });

  it('drops a held show when another chat is shown before core answers, and settles on a failed unload too', async () => {
    const unloads = new ChatUnloads<string>();
    const shown: string[] = [];
    let fail!: (err: Error) => void;
    const unloaded = unloads.unload('a', () => new Promise<boolean>((_resolve, reject) => { fail = reject; }));
    unloads.defer('a', () => shown.push('a'));
    unloads.defer('c', () => shown.push('c'));
    fail(new Error('the connection closed'));
    await expect(unloaded).rejects.toThrow('the connection closed');
    await new Promise((resolve) => setImmediate(resolve));
    expect(shown).toEqual([]);
    expect(unloads.defer('a', () => shown.push('a'))).toBe(false);
  });

  it('settles a wait on a chat once core answered its unload, failed or not, and never drops a held show', async () => {
    const unloads = new ChatUnloads<string>();
    const core = answerLater();
    void unloads.unload('a', core.ask);
    const shown: string[] = [];
    unloads.defer('a', () => shown.push('a'));
    let settled = false;
    const waited = unloads.settled('a').then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    core.answer(true);
    await waited;
    await new Promise((resolve) => setImmediate(resolve));
    expect(shown).toEqual(['a']);
    // nothing unloading: settled at once
    await expect(unloads.settled('b')).resolves.toBeUndefined();
    let fail!: (err: Error) => void;
    unloads.unload('c', () => new Promise<boolean>((_resolve, reject) => { fail = reject; })).catch(() => undefined);
    const failed = unloads.settled('c');
    fail(new Error('the connection closed'));
    await expect(failed).resolves.toBeUndefined();
  });
});
