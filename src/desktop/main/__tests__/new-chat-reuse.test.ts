import { describe, expect, it } from 'vitest';
import type { WorktreeStateData } from '../../../shared/types/messages';
import type { ChatHolds } from '../chat-pool';
import { reusableNewChat, reuseNewChat, type NewChatCandidate } from '../new-chat-reuse';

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

  function newChat(options: { loaded?: Chat[]; parked?: Array<{ chatId: string; setup?: object; worktreeId?: string; parkedAt?: number }>; starred?: string[]; drafts?: string[] } = {}) {
    const shown: string[] = [];
    const unparked: string[] = [];
    const reused = reuseNewChat<Chat>({
      loaded: options.loaded ?? [],
      parked: (options.parked ?? []).map((chat) => ({ parkedAt: 0, ...chat })),
      chatIdOf: (chat) => chat.id,
      entryOf: (chat) => ({ ...(chat.setup ? { setup: chat.setup } : {}), ...(chat.heldPrompt ? { heldPrompt: chat.heldPrompt } : {}) }),
      attachments: (chat) => chat.attachments ?? 0,
      holds: (chat) => ({ active: false, restoring: false, empty: true, ...chat.holds }),
      worktree: (chat) => chat.worktree,
      viewedAt: (chat) => chat.viewedAt ?? 0,
      starred: (chatId) => options.starred?.includes(chatId) === true,
      draft: (chatId) => options.drafts?.includes(chatId) === true,
      show: (chat) => shown.push(chat.id),
      unpark: async (chatId) => {
        unparked.push(chatId);
        return true;
      },
    });
    return { reused, shown, unparked };
  }

  it('focuses the project\'s empty loaded new chat instead of opening another', async () => {
    const t = newChat({ loaded: [{ id: 'new:a' }, { id: 'stored-session' }] });
    await t.reused;
    expect(t.shown).toEqual(['new:a']);
    expect(t.unparked).toEqual([]);
  });

  it('unparks the project\'s empty parked new chat when no loaded one qualifies', async () => {
    const t = newChat({ loaded: [{ id: 'new:busy', holds: { empty: false } }], parked: [{ chatId: 'new:parked' }] });
    await t.reused;
    expect(t.unparked).toEqual(['new:parked']);
    expect(t.shown).toEqual([]);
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

  // In a trusted git project: core reports every chat's worktree state there, a plain one's as none in the project folder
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

  it('resolves false when the parked chat did not open, so New Chat opens a fresh one', async () => {
    const reused = reuseNewChat<Chat>({
      loaded: [], parked: [{ chatId: 'new:gone', parkedAt: 0 }], chatIdOf: (chat) => chat.id, entryOf: () => ({}), attachments: () => 0,
      holds: () => ({ active: false, restoring: false, empty: true }), worktree: () => undefined, viewedAt: () => 0, starred: () => false, draft: () => false,
      show: () => undefined, unpark: async () => false,
    });
    expect(await reused).toBe(false);
  });
});
