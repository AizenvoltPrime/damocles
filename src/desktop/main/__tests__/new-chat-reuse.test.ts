import { describe, expect, it, vi } from 'vitest';
import type { WorktreeStateData } from '../../../shared/types/messages';
import type { ChatHolds } from '../chat-pool';
import { renewNewChat, reusableNewChat, reuseNewChat, type NewChatCandidate, type NewChatReuseDeps, type Renewal, type RenewalDeps, type RenewalInFlight } from '../new-chat-reuse';
import { SelectionTurns } from '../selection-turns';

const chat = (chatId: string, overrides: Partial<NewChatCandidate> = {}): NewChatCandidate => ({
  chatId, loaded: true, empty: true, starred: false, draft: false, attachments: false, setup: false, viewedAt: 0, ...overrides,
});

describe('New Chat reuse', () => {
  it('reuses an empty new chat of the project, the most recently viewed, a loaded one before a parked one', () => {
    expect(reusableNewChat([chat('new:a', { viewedAt: 1 }), chat('new:b', { viewedAt: 5 })])).toBe('new:b');
    expect(reusableNewChat([chat('new:parked', { loaded: false, viewedAt: 9 }), chat('new:loaded', { viewedAt: 1 })])).toBe('new:loaded');
    expect(reusableNewChat([chat('new:parked', { loaded: false })])).toBe('new:parked');
  });

  it('never repurposes a starred chat, nor one with a draft, attachments, a setup or a conversation', () => {
    for (const kept of [{ starred: true }, { draft: true }, { attachments: true }, { setup: true }, { empty: false }]) {
      expect(reusableNewChat([chat('new:a', kept)]), JSON.stringify(kept)).toBeUndefined();
    }
    expect(reusableNewChat([chat('new:a', { draft: true, viewedAt: 9 }), chat('new:b', { viewedAt: 1 })])).toBe('new:b');
  });

  it('opens a fresh chat when the project has none', () => {
    expect(reusableNewChat([])).toBeUndefined();
  });
});

describe('reuseNewChat', () => {
  interface Chat {
    readonly id: string;
    readonly holds?: Partial<ChatHolds>;
    readonly setup?: object;
    readonly heldPrompt?: readonly unknown[];
    readonly worktree?: WorktreeStateData;
    readonly attachments?: number;
    readonly viewedAt?: number;
  }

  // core's worktree state of a chat in a trusted git project, as SessionWorktree.compute reports it
  const worktree = (phase: WorktreeStateData['phase'], place: WorktreeStateData['place']): WorktreeStateData => ({ phase, place, canHandOff: true, baseBranch: 'main', projectName: 'acme' });

  interface Options {
    loaded?: Chat[];
    parked?: Array<{ chatId: string; setup?: object; worktreeId?: string; parkedAt?: number }>;
    starred?: string[];
    drafts?: string[];
    renews?: boolean;
    renew?: (chat: Chat, signal: AbortSignal) => Promise<Renewal>;
    unparked?: boolean;
    renewing?: Map<Chat, RenewalInFlight>;
    turns?: SelectionTurns;
    ending?: AbortSignal;
  }

  // one New Chat, its selection turn begun as main begins it
  function newChat(options: Options = {}) {
    const shown: string[] = [];
    const unparked: string[] = [];
    const steps: string[] = [];
    const turns = options.turns ?? new SelectionTurns();
    const turn = turns.begin();
    const deps: NewChatReuseDeps<Chat> = {
      loaded: () => options.loaded ?? [],
      parked: (options.parked ?? []).map((parked) => ({ parkedAt: 0, ...parked })),
      chatIdOf: (loaded) => loaded.id,
      entryOf: (loaded) => ({ ...(loaded.setup ? { setup: loaded.setup } : {}), ...(loaded.heldPrompt ? { heldPrompt: loaded.heldPrompt } : {}) }),
      attachments: (loaded) => loaded.attachments ?? 0,
      holds: (loaded) => ({ active: false, restoring: false, empty: true, ...loaded.holds }),
      worktree: (loaded) => loaded.worktree,
      viewedAt: (loaded) => loaded.viewedAt ?? 0,
      starred: (chatId) => options.starred?.includes(chatId) === true,
      draft: (chatId) => options.drafts?.includes(chatId) === true,
      show: (loaded) => {
        shown.push(loaded.id);
        steps.push(`show ${loaded.id}`);
      },
      unpark: async (chatId) => {
        unparked.push(chatId);
        steps.push(`unpark ${chatId}`);
        return options.unparked ?? true;
      },
      renews: options.renews ?? true,
      renew: async (loaded, signal) => {
        steps.push(`renew ${loaded.id}`);
        return options.renew ? options.renew(loaded, signal) : 'renewed';
      },
      renewing: options.renewing ?? new Map(),
      current: turn.current,
      overtaken: turns.overtaking(),
      ending: options.ending ?? new AbortController().signal,
    };
    const reused = reuseNewChat<Chat>(deps);
    void reused?.then(turn.settle, turn.settle);
    return { reused, shown, unparked, steps };
  }

  // a renewal that settles when the test says, or as aborted once its signal aborts
  function heldRenewal() {
    let settle!: (renewal: Renewal) => void;
    const signals: AbortSignal[] = [];
    const renew = vi.fn((_chat: Chat, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<Renewal>((resolve) => {
        settle = resolve;
        signal.addEventListener('abort', () => resolve('aborted'), { once: true });
      });
    });
    return { renew, signals, settle: (renewal: Renewal) => settle(renewal) };
  }

  it('focuses the project\'s empty loaded new chat instead of opening another, once core gave it the defaults a new chat takes', async () => {
    const t = newChat({ loaded: [{ id: 'new:a' }, { id: 'stored-session' }] });
    expect(await t.reused).toBe(true);
    expect(t.steps).toEqual(['renew new:a', 'show new:a']);
    expect(t.unparked).toEqual([]);
  });

  // an unparked chat's session starts in a fresh core panel, which reads the defaults and model definitions then
  it('unparks the project\'s empty parked new chat when no loaded one qualifies, with no renewal', async () => {
    const t = newChat({ loaded: [{ id: 'new:busy', holds: { empty: false } }], parked: [{ chatId: 'new:parked' }] });
    await t.reused;
    expect(t.steps).toEqual(['unpark new:parked']);
  });

  it('opens a fresh chat when core refused to renew the loaded one, which stays unshown, and never unparks a parked one instead', async () => {
    const t = newChat({ loaded: [{ id: 'new:a' }], parked: [{ chatId: 'new:parked' }], renew: async () => 'refused' });
    expect(await t.reused).toBe(false);
    expect(t.steps).toEqual(['renew new:a']);
  });

  it('rejects, showing nothing, when the renewal rejects, and leaves no renewal in flight', async () => {
    const renewing = new Map<Chat, RenewalInFlight>();
    const t = newChat({ loaded: [{ id: 'new:a' }], renewing, renew: () => Promise.reject(new Error('broken')) });
    await expect(t.reused).rejects.toThrow('broken');
    expect(t.shown).toEqual([]);
    expect(renewing.size).toBe(0);
  });

  // an older daemon cannot renew a loaded chat, while an unparked one starts in a fresh core panel there too
  it('passes over a loaded chat when core cannot renew one, and still unparks the parked one', async () => {
    const t = newChat({ loaded: [{ id: 'new:a' }], parked: [{ chatId: 'new:parked' }], renews: false });
    expect(await t.reused).toBe(true);
    expect(t.steps).toEqual(['unpark new:parked']);
    expect(newChat({ loaded: [{ id: 'new:a' }], renews: false }).reused).toBeUndefined();
  });

  it('opens a fresh chat when the parked chat did not open', async () => {
    const t = newChat({ parked: [{ chatId: 'new:gone' }], unparked: false });
    expect(await t.reused).toBe(false);
  });

  it('opens a fresh chat beside a starred one and one holding a draft, attachments, a setup, a worktree or a held first prompt', () => {
    const kept = newChat({
      loaded: [{ id: 'new:starred' }, { id: 'new:draft' }, { id: 'new:attached', attachments: 1 }, { id: 'new:setup', setup: { model: 'm' } }, { id: 'new:worktree', worktree: worktree('ready', 'worktree') }, { id: 'new:held', heldPrompt: [{ type: 'text', text: 'x' }] }],
      parked: [{ chatId: 'new:parked-setup', setup: { effort: 'low' } }, { chatId: 'new:parked-worktree', worktreeId: 'w1' }, { chatId: 'new:parked-starred' }],
      starred: ['new:starred', 'new:parked-starred'],
      drafts: ['new:draft'],
    });
    expect(kept.reused).toBeUndefined();
    expect(kept.shown).toEqual([]);
    expect(kept.unparked).toEqual([]);
  });

  // In a trusted git project: core reports every chat's worktree state, a plain one's as none in the project folder
  it('reuses a plain chat of a trusted git project, and never one whose worktree is chosen, being made or in use', async () => {
    const plain = newChat({ loaded: [{ id: 'new:plain', worktree: worktree('none', 'project') }] });
    await plain.reused;
    expect(plain.shown).toEqual(['new:plain']);
    for (const state of [worktree('pending', 'project'), worktree('creating', 'project'), worktree('settingUp', 'worktree'), worktree('ready', 'worktree'), worktree('none', 'worktree')]) {
      expect(newChat({ loaded: [{ id: 'new:a', worktree: state }] }).reused, JSON.stringify(state)).toBeUndefined();
    }
  });

  // what keeps a chat from unloading keeps it from New Chat too (idleAndEmpty)
  it('never reuses a chat holding messages its host has not taken, pages or tabs, a restore or a change its draft could not keep', () => {
    for (const holds of [{ holdsMessages: true }, { active: true }, { restoring: true }, { holdsUnsavedDraft: true }, { worktreePhase: 'settingUp' as const }]) {
      expect(newChat({ loaded: [{ id: 'new:a', holds }] }).reused, JSON.stringify(holds)).toBeUndefined();
    }
  });

  it('judges the chat again once core renewed it, and opens a fresh chat when it was starred, given a draft or a setup, or left meanwhile', async () => {
    for (const change of ['starred', 'draft', 'gone', 'setup', 'conversation'] as const) {
      const options: Options = { loaded: [{ id: 'new:a' }], starred: [], drafts: [] };
      options.renew = async () => {
        if (change === 'starred') options.starred = ['new:a'];
        if (change === 'draft') options.drafts = ['new:a'];
        if (change === 'gone') options.loaded = [];
        if (change === 'setup') options.loaded = [{ id: 'new:a', setup: { model: 'm' } }];
        if (change === 'conversation') options.loaded = [{ id: 'new:a', holds: { empty: false } }];
        return 'renewed';
      };
      const t = newChat(options);
      expect(await t.reused, change).toBe(false);
      expect(t.shown, change).toEqual([]);
    }
  });

  it('shows nothing once a later selection overtook it, and cancels the renewal no later New Chat joined', async () => {
    const turns = new SelectionTurns();
    const held = heldRenewal();
    const t = newChat({ loaded: [{ id: 'new:a' }], turns, renew: held.renew });
    turns.begin();
    expect(await t.reused).toBe(true);
    expect(held.signals[0]?.aborted).toBe(true);
    expect(t.shown).toEqual([]);
  });

  it('opens no fresh chat for a refused renewal once a later selection overtook it', async () => {
    const turns = new SelectionTurns();
    const t = newChat({ loaded: [{ id: 'new:a' }], turns, renew: async () => { turns.begin(); return 'refused'; } });
    expect(await t.reused).toBe(true);
  });

  it('opens no fresh chat when the parked chat did not open after a later selection overtook it', async () => {
    const turns = new SelectionTurns();
    const t = newChat({ parked: [{ chatId: 'new:parked' }], turns, unparked: false });
    turns.begin();
    expect(await t.reused).toBe(true);
  });

  it('lets a second New Chat join the renewal of the same chat, so core renews it once and only the later New Chat shows it', async () => {
    const turns = new SelectionTurns();
    const renewing = new Map<Chat, RenewalInFlight>();
    const held = heldRenewal();
    const loaded: Chat = { id: 'new:a' };
    const first = newChat({ loaded: [loaded], turns, renewing, renew: held.renew });
    const second = newChat({ loaded: [loaded], turns, renewing, renew: held.renew });
    await new Promise((resolve) => setImmediate(resolve));
    expect(held.renew).toHaveBeenCalledTimes(1);
    expect(held.signals[0]?.aborted).toBe(false);
    held.settle('renewed');
    expect(await first.reused).toBe(true);
    expect(await second.reused).toBe(true);
    expect(first.shown).toEqual([]);
    expect(second.shown).toEqual(['new:a']);
    expect(renewing.size).toBe(0);
  });

  it('opens one fresh chat when the renewal two New Chats joined is refused', async () => {
    const turns = new SelectionTurns();
    const renewing = new Map<Chat, RenewalInFlight>();
    const held = heldRenewal();
    const loaded: Chat = { id: 'new:a' };
    const first = newChat({ loaded: [loaded], turns, renewing, renew: held.renew });
    const second = newChat({ loaded: [loaded], turns, renewing, renew: held.renew });
    await new Promise((resolve) => setImmediate(resolve));
    held.settle('refused');
    expect([await first.reused, await second.reused]).toEqual([true, false]);
  });

  it('cancels a joined renewal once a selection overtook every New Chat that joined it', async () => {
    const turns = new SelectionTurns();
    const renewing = new Map<Chat, RenewalInFlight>();
    const held = heldRenewal();
    const loaded: Chat = { id: 'new:a' };
    newChat({ loaded: [loaded], turns, renewing, renew: held.renew });
    const second = newChat({ loaded: [loaded], turns, renewing, renew: held.renew });
    turns.begin();
    expect(await second.reused).toBe(true);
    expect(held.signals[0]?.aborted).toBe(true);
    expect(second.shown).toEqual([]);
  });

  it('cancels the renewal and opens nothing once the chat\'s core ends or its host replaces it', async () => {
    const ending = new AbortController();
    const held = heldRenewal();
    const t = newChat({ loaded: [{ id: 'new:a' }], renew: held.renew, ending: ending.signal });
    ending.abort();
    expect(await t.reused).toBe(true);
    expect(held.signals[0]?.aborted).toBe(true);
    expect(t.shown).toEqual([]);
  });
});

describe('renewNewChat', () => {
  function renewal(overrides: Partial<RenewalDeps> = {}) {
    const steps: string[] = [];
    const lines: string[] = [];
    const deps: RenewalDeps = {
      corePanelId: 'host-1',
      isDisposed: () => false,
      take: async (corePanelId) => {
        steps.push(`take ${corePanelId}`);
        return true;
      },
      ended: () => false,
      log: (line) => lines.push(line),
      ...overrides,
    };
    return { deps, steps, lines };
  }
  const live = (): AbortSignal => new AbortController().signal;

  it('asks this computer\'s core with no relay', async () => {
    const t = renewal();
    expect(await renewNewChat(t.deps, live())).toBe('renewed');
    expect(t.steps).toEqual(['take host-1']);
  });

  it('relays this computer\'s values to a remote core before it asks', async () => {
    const steps: string[] = [];
    const t = renewal({
      relay: async () => { steps.push('relay'); },
      take: async () => { steps.push('take'); return true; },
    });
    expect(await renewNewChat(t.deps, live())).toBe('renewed');
    expect(steps).toEqual(['relay', 'take']);
  });

  it('still asks core when a relay failed, and logs the relay as what failed', async () => {
    const t = renewal({ relay: () => Promise.reject(new Error('engine halted')) });
    expect(await renewNewChat(t.deps, live())).toBe('renewed');
    expect(t.steps).toEqual(['take host-1']);
    expect(t.lines).toEqual([expect.stringMatching(/^relaying .*failed.*engine halted$/)]);
  });

  it('answers refused for a chat core has not registered, one closed before the request or after it, and core\'s refusal', async () => {
    expect(await renewNewChat(renewal({ corePanelId: undefined }).deps, live())).toBe('refused');
    let disposed = false;
    const closedDuringRelay = renewal({ relay: async () => { disposed = true; }, isDisposed: () => disposed });
    expect(await renewNewChat(closedDuringRelay.deps, live())).toBe('refused');
    expect(closedDuringRelay.steps).toEqual([]);
    expect(closedDuringRelay.lines).toEqual([]);
    let closedAfter = false;
    const closedDuringTake = renewal({ take: async () => { closedAfter = true; return true; }, isDisposed: () => closedAfter });
    expect(await renewNewChat(closedDuringTake.deps, live())).toBe('refused');
    expect(await renewNewChat(renewal({ take: async () => false }).deps, live())).toBe('refused');
  });

  it('logs a failed request as a failed renewal and answers refused', async () => {
    const t = renewal({ take: () => Promise.reject(new Error('The chat is not loaded')) });
    expect(await renewNewChat(t.deps, live())).toBe('refused');
    expect(t.lines).toEqual([expect.stringMatching(/^renewing .*failed.*The chat is not loaded$/)]);
  });

  it('answers aborted, logging nothing, for a request its core\'s end failed', async () => {
    const t = renewal({ take: () => Promise.reject(new Error('the connection closed')), ended: () => true });
    expect(await renewNewChat(t.deps, live())).toBe('aborted');
    expect(t.lines).toEqual([]);
  });

  it('stops waiting once aborted, during the relay or the request, and sends no request after an abort', async () => {
    const duringRelay = new AbortController();
    const relayed = renewal({ relay: () => new Promise(() => undefined) });
    const relaying = renewNewChat(relayed.deps, duringRelay.signal);
    duringRelay.abort();
    expect(await relaying).toBe('aborted');
    expect(relayed.steps).toEqual([]);

    const duringTake = new AbortController();
    const signals: AbortSignal[] = [];
    const taking = renewNewChat(renewal({ take: (_id, signal) => { signals.push(signal); return new Promise(() => undefined); } }).deps, duringTake.signal);
    await new Promise((resolve) => setImmediate(resolve));
    duringTake.abort();
    expect(await taking).toBe('aborted');
    expect(signals).toEqual([duringTake.signal]);
  });
});
