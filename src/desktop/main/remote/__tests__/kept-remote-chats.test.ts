import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatAttachmentInput } from '../../../../shared/types/chat-attachment';
import { ChatDrafts } from '../../chat-drafts';
import { DraftAttachments, type DraftAttachmentsCore } from '../../draft-attachments';
import { emptyDraft, pageParts, type StoredDraft } from '../../draft-parts';
import { ProjectPresences, type CheckedProject } from '../../project-presence';
import { keepsNewChat, keptChatFate, keptChatPanelId, newChatRecord, oncePerConversation, openThenRestore, reopenedAtAttach, reopenKeptChat, startKeptNewChat, type KeptChatProjects, type KeptNewChatStart } from '../kept-remote-chats';
import { RemoteState, type RemoteChatRecord } from '../remote-state';

const AUTHORITY = 'ssh+h1';
const APP = { key: `${AUTHORITY}|/srv/app`, fsPath: '/srv/app' };
const GONE = { key: `${AUTHORITY}|/srv/gone`, fsPath: '/srv/gone' };
const MOVED = { key: `${AUTHORITY}|/srv/moved`, fsPath: '/srv/moved' };

let userData: string;

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-kept-chats-'));
});

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

const chat = (panelToken: string, projectKey?: string): RemoteChatRecord => ({ authority: AUTHORITY, sessionId: `s-${panelToken}`, panelToken, ...(projectKey !== undefined ? { projectKey } : {}) });

// main's remote presences over the listed projects, each folder there unless named missing
async function projects(listed: readonly CheckedProject[], missing: readonly string[], moved: readonly string[] = []): Promise<KeptChatProjects> {
  const presences = new ProjectPresences({ presence: async ({ key }) => (missing.includes(key) ? 'missing' : 'present'), changed: () => undefined });
  await presences.sync(listed);
  return { known: (key) => listed.some((project) => project.key === key) || moved.includes(key), absent: (key) => presences.absent(key) };
}

describe('a kept remote chat at its host\'s attach', () => {
  it('reopens in a listed folder that is there, stays closed while its folder is missing, and reopens when it names no project', async () => {
    const listed = await projects([APP, GONE], [GONE.key]);
    expect(keptChatFate(APP.key, listed)).toBe('open');
    expect(keptChatFate(GONE.key, listed)).toBe('closed');
    expect(keptChatFate(undefined, listed)).toBe('open');
  });

  it('reopens in the new folder of a move whose host part re-keyed it before the list names the folder', async () => {
    expect(keptChatFate(MOVED.key, await projects([APP], [], [MOVED.key]))).toBe('open');
  });

  it('of a project removed while its folder was missing does not reopen, and the next save leaves its record out', async () => {
    const kept = await RemoteState.open(userData, () => undefined);
    await kept.setChats(AUTHORITY, [chat('a1', APP.key), chat('b2', GONE.key)], null);
    // Remove Project took the missing folder's project out of the list; the relaunch's attach reads the records
    const state = await RemoteState.open(userData, () => undefined);
    const listed = await projects([APP], []);
    const fates = state.chats(AUTHORITY).map((record) => ({ record, fate: keptChatFate(record.projectKey, listed) }));
    expect(fates.filter(({ fate }) => fate === 'open').map(({ record }) => record.panelToken)).toEqual(['a1']);
    await state.setChats(AUTHORITY, fates.filter(({ fate }) => fate !== 'dropped').map(({ record }) => record), null);
    expect((await RemoteState.open(userData, () => undefined)).chats(AUTHORITY)).toEqual([chat('a1', APP.key)]);
  });
});

describe('a kept remote chat reopening on its host\'s core', () => {
  // the core answers the join with whether a panel was found
  const opening = (joined: boolean) => ({
    join: vi.fn(async (_viewKey: string | undefined, _sessionId: string | undefined) => joined),
    restoreJoining: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
    freshPanel: vi.fn(async (restore: () => Promise<void>) => restore()),
  });

  // G2-H2: a failed join restores the chat into a fresh core panel, which lacks the attachments the draft kept
  it('hands a stored chat\'s attachments back to the fresh panel a failed join restores it into, as a restore does', async () => {
    const pending: ChatAttachmentInput[] = [{ kind: 'terminal', source: 'selection', commandLine: null, exitCode: null, terminalTitle: 'pwsh', text: 'kept', omittedLines: 0 }];
    const stored = new Map<string, StoredDraft>();
    const drafts = new ChatDrafts({
      store: { changed: (draft) => void stored.set(draft.chatKey, draft), remove: (_authority, chatKey) => void stored.delete(chatKey), flush: async () => true, keepBlobs: () => undefined, page: async (draft) => pageParts(draft, new Map()) },
      publish: () => undefined,
      frame: (run) => run(),
      sendStatus: () => undefined,
      projectOf: () => APP.key,
      log: () => undefined,
    });
    drafts.load([{ ...emptyDraft(AUTHORITY, 's-a1', APP.key), pending }]);
    const view = { panelId: 'view-1', authority: AUTHORITY, isDisposed: false };
    const attachments = new DraftAttachments({ drafts, log: () => undefined });
    let held: { pending: ChatAttachmentInput[]; refused: ChatAttachmentInput[] } = { pending: [], refused: [] };
    const requests: unknown[] = [];
    const core: DraftAttachmentsCore = {
      servesDrafts: true,
      takesCiAttachments: true,
      chatOfView: () => ({ panelId: 'core-1' }),
      chatAttachments: () => held,
      restoreAttachments: async (_panelId, restored, refused, replace) => {
        requests.push({ restored, refused, replace: replace === true });
        held = { pending: [...held.pending, ...restored], refused: [...held.refused, ...refused] };
        await attachments.copy(core, view);
      },
    };
    await reopenKeptChat(chat('a1'), false, {
      join: async () => false,
      // the fresh panel binds the conversation and publishes the empty set it starts with
      restoreJoining: async () => {
        drafts.bound(view, 's-a1', { sessionBinding: 'resume' });
        await attachments.copy(core, view);
      },
      restore: async () => undefined,
      freshPanel: (restore) => attachments.open(core, view, 's-a1', restore),
    });
    expect(requests).toEqual([{ restored: pending, refused: [], replace: false }]);
    expect(stored.get('s-a1')?.pending ?? pending).toEqual(pending);
    expect(drafts.storedAttachments(AUTHORITY, 's-a1').pending).toEqual(pending);
  });

  it('under a new epoch joins the panel another device restored its conversation into, by that conversation, and creates no panel', async () => {
    const open = opening(true);
    await reopenKeptChat(chat('a1'), false, open);
    expect(open.join).toHaveBeenCalledWith(undefined, 's-a1');
    expect(open.restoreJoining).not.toHaveBeenCalled();
    expect(open.restore).not.toHaveBeenCalled();
  });

  it('under a new epoch restores its conversation into the view when no panel holds it', async () => {
    const open = opening(false);
    await reopenKeptChat(chat('a1'), false, open);
    expect(open.join).toHaveBeenCalledWith(undefined, 's-a1');
    expect(open.restoreJoining).toHaveBeenCalledTimes(1);
    expect(open.restore).not.toHaveBeenCalled();
  });

  it('under a new epoch restores a chat with no conversation at once, since no panel can hold it', async () => {
    const open = opening(true);
    await reopenKeptChat({ panelToken: 'n1' }, false, open);
    expect(open.join).not.toHaveBeenCalled();
    expect(open.restore).toHaveBeenCalledTimes(1);
  });

  it('under the epoch it was open in rejoins its panel by its page token, else restores it', async () => {
    const open = opening(false);
    await reopenKeptChat(chat('a1'), true, open);
    expect(open.join).toHaveBeenCalledWith('a1', 's-a1');
    expect(open.restoreJoining).toHaveBeenCalledTimes(1);
    expect(open.restore).not.toHaveBeenCalled();
  });

  it('opens every chat\'s view before the first restore settles, so a selection meanwhile finds its chat, then restores them one after another', async () => {
    const trail: string[] = [];
    const settle = new Map<string, () => void>();
    const reopened = openThenRestore([chat('a1'), chat('b2')], (record) => {
      trail.push(`open:${record.panelToken}`);
      return record.panelToken;
    }, (view) => {
      trail.push(`restore:${view}`);
      return new Promise<void>((resolve) => settle.set(view, resolve));
    });
    expect(trail).toEqual(['open:a1', 'open:b2']);
    expect(reopened.map((each) => each.view)).toEqual(['a1', 'b2']);
    await vi.waitFor(() => expect(trail).toEqual(['open:a1', 'open:b2', 'restore:a1']));
    settle.get('a1')!();
    await reopened[0]!.restored;
    await vi.waitFor(() => expect(trail).toEqual(['open:a1', 'open:b2', 'restore:a1', 'restore:b2']));
    settle.get('b2')!();
    await reopened[1]!.restored;
  });

  it('restores the next chat after one whose restore failed, and that one\'s promise rejects', async () => {
    const restored: string[] = [];
    const reopened = openThenRestore([chat('a1'), chat('b2')], (record) => record.panelToken, async (view) => {
      if (view === 'a1') throw new Error('core refused a1');
      restored.push(view);
    });
    await expect(reopened[0]!.restored).rejects.toThrow('core refused a1');
    await reopened[1]!.restored;
    expect(restored).toEqual(['b2']);
  });

  it('reopens one chat per conversation, and none of a conversation the window already shows', () => {
    const records = [chat('a1'), { ...chat('b2'), sessionId: 's-a1' }, chat('c3'), { authority: AUTHORITY, panelToken: 'n1' }, { authority: AUTHORITY, panelToken: 'n2' }];
    expect(oncePerConversation(records, ['s-c3']).map((record) => record.panelToken)).toEqual(['a1', 'n1', 'n2']);
    // the record of the chat selected when the core went is the one kept, so it is selected again
    expect(oncePerConversation(records, [], 'b2').map((record) => record.panelToken)).toEqual(['b2', 'c3', 'n1', 'n2']);
  });
});

// docs/invariants.md "Desktop host", held messages: what a kept new chat holds was typed where it worked, so it starts there again
describe('a kept new remote chat starting again on a new core', () => {
  const PERMISSIONS = { permissionMode: 'plan', dangerouslySkipPermissions: false } as const;
  const LIVE = { projectKey: APP.key, worktreeId: 'wt-1' };

  // the new core's answers, and each call main made of it
  function newCore(worktreeStart: 'starts' | 'refuses' = 'starts') {
    const calls: unknown[][] = [];
    const client = {
      restoreChat: vi.fn(async (view: { panelId: string }, folderKey: string | undefined, permissions?: unknown) => void calls.push(['restoreChat', view.panelId, folderKey, permissions])),
      restoreRelayed: vi.fn(async (viewId: string, permissions?: unknown, folderKey?: string) => void calls.push(['restoreRelayed', viewId, folderKey, permissions])),
      startInWorktree: vi.fn(async (view: { panelId: string }, projectKey: string, worktreeId: string, permissions?: unknown) => {
        calls.push(['startInWorktree', view.panelId, projectKey, worktreeId, permissions]);
        if (worktreeStart === 'refuses') throw new Error('the worktree is finishing');
      }),
      startRelayedInWorktree: vi.fn(async (viewId: string, projectKey: string, worktreeId: string, permissions?: unknown) => {
        calls.push(['startRelayedInWorktree', viewId, projectKey, worktreeId, permissions]);
        if (worktreeStart === 'refuses') throw new Error('the worktree is finishing');
      }),
    };
    const logged: string[] = [];
    const view = { panelId: 'view-1', isDisposed: false };
    const start = (place: Pick<KeptNewChatStart, 'projectKey' | 'worktreeId' | 'liveWorktree' | 'relayed'>): Promise<void> =>
      startKeptNewChat({ client: client as unknown as KeptNewChatStart['client'], view: view as unknown as KeptNewChatStart['view'], permissions: PERMISSIONS, log: (line) => logged.push(line), ...place });
    return { calls, logged, view, start };
  }

  it('starts in its chat worktree while main lists it live in the project it opened in, with the permissions its ended core published', async () => {
    for (const relayed of [false, true]) {
      const { calls, start } = newCore();
      await start({ projectKey: APP.key, worktreeId: 'wt-1', liveWorktree: LIVE, relayed });
      expect(calls).toEqual([[relayed ? 'startRelayedInWorktree' : 'startInWorktree', 'view-1', APP.key, 'wt-1', PERMISSIONS]]);
    }
  });

  // the start relayed the view either way, so the chat restores into the view main relays
  it('opens in its project when its worktree refuses the start, and leaves a view closed meanwhile alone', async () => {
    for (const relayed of [false, true]) {
      const { calls, logged, start } = newCore('refuses');
      await start({ projectKey: APP.key, worktreeId: 'wt-1', liveWorktree: LIVE, relayed });
      expect(calls.at(-1)).toEqual(['restoreRelayed', 'view-1', APP.key, PERMISSIONS]);
      expect(logged.join('\n')).toContain('wt-1');
    }
    const closed = newCore('refuses');
    closed.view.isDisposed = true;
    await closed.start({ projectKey: APP.key, worktreeId: 'wt-1', liveWorktree: LIVE, relayed: false });
    expect(closed.calls.map(([call]) => call)).toEqual(['startInWorktree']);
  });

  it('opens in its project when its worktree is gone or another project\'s, and with no worktree', async () => {
    for (const liveWorktree of [undefined, { projectKey: MOVED.key, worktreeId: 'wt-1' }]) {
      for (const relayed of [false, true]) {
        const { calls, logged, start } = newCore();
        await start({ projectKey: APP.key, worktreeId: 'wt-1', liveWorktree, relayed });
        expect(calls).toEqual([relayed ? ['restoreRelayed', 'view-1', APP.key, PERMISSIONS] : ['restoreChat', 'view-1', APP.key, PERMISSIONS]]);
        expect(logged.join('\n')).toContain('wt-1');
      }
    }
    const { calls, logged, start } = newCore();
    await start({ projectKey: APP.key, worktreeId: undefined, liveWorktree: undefined, relayed: false });
    expect(calls).toEqual([['restoreChat', 'view-1', APP.key, PERMISSIONS]]);
    expect(logged).toEqual([]);
  });

  // a rejoin under the epoch it was open in that the core refused: the view main already relays restores into a new panel
  it('restores the view main relays already when the core it rejoins holds no panel of its token', async () => {
    const { calls, start } = newCore();
    const join = vi.fn(async () => false);
    await reopenKeptChat({ panelToken: 'n1' }, true, {
      join,
      restoreJoining: () => start({ projectKey: APP.key, worktreeId: undefined, liveWorktree: undefined, relayed: true }),
      restore: () => start({ projectKey: APP.key, worktreeId: undefined, liveWorktree: undefined, relayed: false }),
      freshPanel: (restore) => restore(),
    });
    expect(join).toHaveBeenCalledWith('n1', undefined);
    expect(calls).toEqual([['restoreRelayed', 'view-1', APP.key, PERMISSIONS]]);
  });
});

// A remote new chat, parked or loaded, keeps its panel, setup and mode across a relaunch
describe('a kept new remote chat\'s record', () => {
  const TOKEN = '0b9e4c1a-7f2d-4e3b-8c5a-2d1e0f9a8b7c';
  const SETUP = { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: false }, effort: 'high' } as const;

  it('keeps its panel, setup, mode and YOLO, and round-trips through remote-state.json', async () => {
    const record = newChatRecord({
      authority: AUTHORITY,
      panelToken: TOKEN,
      panelId: 'p-1',
      projectKey: APP.key,
      worktreeId: undefined,
      kept: { setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true },
    });
    expect(record).toEqual({ authority: AUTHORITY, panelToken: TOKEN, panelId: 'p-1', projectKey: APP.key, setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true });
    const state = await RemoteState.open(userData, () => undefined);
    const parked = { ...record, parked: true as const, parkedAt: 7 };
    await state.setChats(AUTHORITY, [parked], null);
    expect((await RemoteState.open(userData, () => undefined)).chats(AUTHORITY)).toEqual([parked]);
  });

  it('reopens under the panel its record names, a record from before it had one under a new panel', () => {
    expect(keptChatPanelId({ panelId: 'p-1' }, () => 'fresh')).toBe('p-1');
    expect(keptChatPanelId({}, () => 'fresh')).toBe('fresh');
  });

  it('reopens a loaded new chat at the attach and leaves a parked one parked', () => {
    const loaded: RemoteChatRecord = { authority: AUTHORITY, panelToken: TOKEN, projectKey: APP.key, panelId: 'p-1' };
    const parked: RemoteChatRecord = { ...loaded, panelToken: '6f1c2a9e-0d4b-4c1e-9a1f-1b2c3d4e5f60', panelId: 'p-2', parked: true, parkedAt: 3 };
    expect(reopenedAtAttach([loaded, parked, chat('t1', APP.key)])).toEqual([loaded, chat('t1', APP.key)]);
  });

  // a star of it is no gone chat while its host reattaches, before the record reopens it
  it('keeps a new chat by its panel in a record with no session, loaded, parked or skipped', () => {
    const loaded: RemoteChatRecord = { authority: AUTHORITY, panelToken: TOKEN, projectKey: APP.key, panelId: 'p-1' };
    const parked: RemoteChatRecord = { ...loaded, panelId: 'p-2', parked: true, parkedAt: 3 };
    const records = [loaded, parked, { ...chat('t1', APP.key), panelId: 'p-3' }];
    expect(['p-1', 'p-2', 'p-3', 'p-4'].filter((panelId) => keepsNewChat(records, panelId))).toEqual(['p-1', 'p-2']);
  });
});
