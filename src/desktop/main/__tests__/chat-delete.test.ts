import { describe, expect, it } from 'vitest';
import type { CatalogResult } from '../../../core/chat-panel/session-catalog';
import { englishText, l } from '../../../shared/localized-text';
import { NEW_CHAT_ID_PREFIX, type ChatMutationResult, type ShellChat } from '../../preload/shell-channels';
import { MAX_WORKTREE_DIALOG_CHATS } from '../../preload/overlay-channels';
import { ChatWorkQueue } from '../chat-pool';
import { chatMutationResult } from '../chat-mutation-result';
import { chatsGroupedUnder, deleteRemovedWorktreeChats, deleteStoredChat, type DeletingCore, type StoredChatDeleteDeps, type WorktreeChatsDeleteDeps } from '../chat-delete';
import type { WorktreeChat } from '../worktrees/worktree-controller';

const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

interface Fake {
  readonly trail: string[];
  readonly results: Map<string, CatalogResult | Error>;
  deps: StoredChatDeleteDeps<DeletingCore, string>;
  readonly core: DeletingCore;
  served: boolean;
}

function fake(): Fake {
  const trail: string[] = [];
  const results = new Map<string, CatalogResult | Error>();
  const queue = new ChatWorkQueue();
  const core: DeletingCore = {
    authority: 'local',
    client: {
      deleteSession: async (chatId, deleteArtifacts, quietly) => {
        trail.push(`deleteSession:${chatId}:${String(deleteArtifacts)}${quietly ? ':quiet' : ''}`);
        await Promise.resolve();
        const result = results.get(chatId) ?? { ok: true };
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
  const state: Fake = {
    trail,
    results,
    core,
    served: true,
    deps: {
      onCore: (authority, work) => {
        trail.push(`core:${authority}`);
        return work(core);
      },
      inChatQueue: async (chatId, work) => {
        trail.push(`queue:${chatId}`);
        const answer = await queue.run(chatId, work);
        trail.push(`queued done:${chatId}`);
        return answer;
      },
      galleryServed: () => state.served,
      loadedChat: (chatId) => `holder-${chatId}`,
      toastOf: async (_core, chatId, holder) => {
        trail.push(`toastOf:${chatId}:${String(holder)}`);
        return { count: 2, title: 'T' };
      },
      deleted: (chatId, holder) => trail.push(`deleted:${chatId}:${String(holder)}`),
    },
  };
  return state;
}

// Delete Chat's quiet outcome for a worktree's chats: refusals answer without a toast of their own.
const quiet = (result: CatalogResult): ChatMutationResult => chatMutationResult(result, 'delete', {
  log: () => undefined,
  t,
  render: englishText,
  error: () => undefined,
  missing: () => ({ ok: false, reason: 'missing' }),
});

function worktreeDeps(state: Fake, errors: string[], overrides: Partial<WorktreeChatsDeleteDeps> = {}): WorktreeChatsDeleteDeps {
  return {
    mirrorListed: false,
    closeNewChat: (chatId) => state.trail.push(`closeNew:${chatId}`),
    deleteChat: async (chatId, deleteArtifacts) => (await deleteStoredChat(state.deps, 'local', chatId, deleteArtifacts, quiet, false, true)).result,
    t,
    log: () => undefined,
    error: (message) => errors.push(message),
    ...overrides,
  };
}

const chat = (id: string, title = id): WorktreeChat => ({ id, title, busy: false });

describe('deleteStoredChat', () => {
  it('deletes on the chat\'s core inside its work queue, and forgets the holder it had before the delete', async () => {
    const state = fake();
    const deleted = await deleteStoredChat(state.deps, 'local', 's1', true, quiet, true);
    expect(deleted).toEqual({ result: { ok: true }, toast: { count: 2, title: 'T' }, core: state.core });
    expect(state.trail).toEqual(['core:local', 'queue:s1', 'toastOf:s1:holder-s1', 'deleteSession:s1:true', 'deleted:s1:holder-s1', 'queued done:s1']);
  });

  it('passes the artifacts flag only to a core that serves the gallery, and counts no toast without one', async () => {
    const state = fake();
    state.served = false;
    await deleteStoredChat(state.deps, 'local', 's1', true, quiet, true);
    expect(state.trail.filter((step) => !step.startsWith('queue') && !step.startsWith('queued'))).toEqual(['core:local', 'deleteSession:s1:undefined', 'deleted:s1:holder-s1']);
  });

  it('asks core to leave its own lease notice out only for a quiet delete', async () => {
    const state = fake();
    await deleteStoredChat(state.deps, 'local', 's1', undefined, quiet, false, true);
    await deleteStoredChat(state.deps, 'local', 's2', undefined, quiet, false);
    expect(state.trail.filter((step) => step.startsWith('deleteSession'))).toEqual(['deleteSession:s1:undefined:quiet', 'deleteSession:s2:undefined']);
  });

  it('keeps the chat when core refuses it', async () => {
    const state = fake();
    state.results.set('s1', { ok: false, reason: 'leased' });
    expect((await deleteStoredChat(state.deps, 'local', 's1', undefined, quiet, false)).result).toEqual({ ok: false, reason: 'leased' });
    expect(state.trail.some((step) => step.startsWith('deleted'))).toBe(false);
  });

  it('waits for the work queued for the chat before', async () => {
    const state = fake();
    const order: string[] = [];
    let release = (): void => undefined;
    const earlier = new ChatWorkQueue();
    state.deps = { ...state.deps, inChatQueue: (chatId, work) => earlier.run(chatId, work) };
    void earlier.run('s1', () => new Promise<void>((resolve) => {
      release = () => {
        order.push('earlier work done');
        resolve();
      };
    }));
    const deleting = deleteStoredChat(state.deps, 'local', 's1', undefined, quiet, false).then(() => order.push('deleted'));
    await Promise.resolve();
    expect(state.trail).not.toContain('deleteSession:s1:undefined');
    release();
    await deleting;
    expect(order).toEqual(['earlier work done', 'deleted']);
  });
});

describe('deleteRemovedWorktreeChats', () => {
  it('deletes each chat one after another through Delete Chat\'s core, with the artifacts flag only when asked', async () => {
    for (const [asked, flag] of [[true, 'true'], [false, 'undefined']] as const) {
      const state = fake();
      const errors: string[] = [];
      const kept = await deleteRemovedWorktreeChats(worktreeDeps(state, errors), [chat('s1'), chat('s2')], asked);
      expect(kept).toEqual([]);
      expect(errors).toEqual([]);
      expect(state.trail).toEqual([
        'core:local', 'queue:s1', `deleteSession:s1:${flag}:quiet`, 'deleted:s1:holder-s1', 'queued done:s1',
        'core:local', 'queue:s2', `deleteSession:s2:${flag}:quiet`, 'deleted:s2:holder-s2', 'queued done:s2',
      ]);
    }
  });

  it('names every chat that stays in one notice: a refused lease, a refusal, a throw; a chat already gone counts as deleted', async () => {
    const state = fake();
    const errors: string[] = [];
    state.results.set('leased', { ok: false, reason: 'leased' });
    state.results.set('busy', { ok: false, reason: 'failed', message: l('The chat is running.') });
    state.results.set('broken', new Error('core stopped'));
    state.results.set('gone', { ok: false, reason: 'missing' });
    const chats = [chat('leased', 'Leased'), chat('busy', 'Busy'), chat('broken', ''), chat('gone', 'Gone'), chat('fine', 'Fine')];
    const kept = await deleteRemovedWorktreeChats(worktreeDeps(state, errors), chats, false);
    expect(kept.map((each) => each.id)).toEqual(['leased', 'busy', 'broken']);
    expect(errors).toEqual(['3 chats could not be deleted with their worktree: Leased, Busy, New chat']);
    expect(state.trail).toContain('deleteSession:fine:undefined:quiet');
  });

  it('names a single chat that stays, and caps a long list with the count of the rest', async () => {
    const single = fake();
    const errors: string[] = [];
    single.results.set('s1', { ok: false, reason: 'leased' });
    await deleteRemovedWorktreeChats(worktreeDeps(single, errors), [chat('s1', 'One')], false);
    expect(errors).toEqual(['The chat One could not be deleted with its worktree.']);

    const many = fake();
    const ids = Array.from({ length: MAX_WORKTREE_DIALOG_CHATS + 2 }, (_, index) => `c${index}`);
    for (const id of ids) many.results.set(id, { ok: false, reason: 'leased' });
    errors.length = 0;
    await deleteRemovedWorktreeChats(worktreeDeps(many, errors), ids.map((id) => chat(id)), false);
    expect(errors).toEqual([`${ids.length} chats could not be deleted with their worktree: ${ids.slice(0, MAX_WORKTREE_DIALOG_CHATS).join(', ')} and 2 more`]);
  });

  it('closes a new chat with no session file instead of deleting it', async () => {
    const state = fake();
    const errors: string[] = [];
    const id = `${NEW_CHAT_ID_PREFIX}p1`;
    expect(await deleteRemovedWorktreeChats(worktreeDeps(state, errors), [chat(id)], true)).toEqual([]);
    expect(state.trail).toEqual([`closeNew:${id}`]);
  });

  it('deletes nothing on a host listed from its mirror, and names every chat', async () => {
    const state = fake();
    const errors: string[] = [];
    const kept = await deleteRemovedWorktreeChats(worktreeDeps(state, errors, { mirrorListed: true }), [chat('s1', 'A'), chat('s2', 'B')], true);
    expect(kept.map((each) => each.id)).toEqual(['s1', 's2']);
    expect(state.trail).toEqual([]);
    expect(errors).toEqual(['2 chats could not be deleted with their worktree: A, B']);
  });
});

describe('chatsGroupedUnder', () => {
  const row = (id: string, extra: Partial<ShellChat> = {}): ShellChat => ({ id, title: id, timestamp: 0, status: 'idle', loaded: false, readOnly: false, actions: [], ...extra });

  it('lists the worktree\'s chats with the design chats bound to it, and no chat of another group', () => {
    const chats = [
      row('w1', { groupKey: 'W', status: 'running' }),
      row('d1', { design: { parentId: 'w1' }, groupKey: 'W' }),
      row('other', { groupKey: 'X' }),
      row('project'),
      row('orphan', { design: { parentId: 'gone' }, groupKey: 'W' }),
    ];
    expect(chatsGroupedUnder(chats, 'W')).toEqual([
      { id: 'w1', title: 'w1', busy: true },
      { id: 'd1', title: 'd1', busy: false },
      { id: 'orphan', title: 'orphan', busy: false },
    ]);
  });

  it('lists a design chat bound to the worktree whose parent moved to another group', () => {
    const chats = [row('p1', { groupKey: 'X' }), row('d1', { design: { parentId: 'p1' }, groupKey: 'W' }), row('p2'), row('d2', { design: { parentId: 'p2' }, groupKey: 'W' })];
    expect(chatsGroupedUnder(chats, 'W').map((chat) => chat.id)).toEqual(['d1', 'd2']);
  });

  it('never lists a design chat bound elsewhere because its parent works in the worktree', () => {
    const chats = [row('w1', { groupKey: 'W' }), row('d1', { design: { parentId: 'w1' } }), row('d2', { design: { parentId: 'w1' }, groupKey: 'X' })];
    expect(chatsGroupedUnder(chats, 'W').map((chat) => chat.id)).toEqual(['w1']);
  });
});
