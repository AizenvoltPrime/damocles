import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCoreEndpoint, createLoopback, createMainEndpoint, type ChatEntry, type FolderTargetEntry } from '../../core-protocol';
import { CoreClient, DESIGN_INFO_MISSING_FEATURE } from '../core-client';
import { FEATURES } from '../../../remote/protocol-version';
import { LOCAL_PROJECT_KEYS, type ProjectKeys } from '../remote/remote-project-keys';

const PROJECT = path.resolve('/projects/a');
const WORKING = path.resolve('/worktrees/a-1');
const project: FolderTargetEntry = { key: 'a', fsPath: PROJECT, name: 'a', label: 'a', projectScope: true, branch: 'main' };
const working: FolderTargetEntry = { key: 'w', fsPath: WORKING, name: 'a-1', label: 'a', projectScope: true, ownerKey: 'a' };
const chat: ChatEntry = {
  panelId: 'host-1',
  viewId: 'view-1',
  sessionId: 's1',
  hasConversation: true,
  folder: working,
  permissions: { permissionMode: 'default', dangerouslySkipPermissions: false },
};

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function connect(answersMissingPages = true): { client: CoreClient; core: ReturnType<typeof createCoreEndpoint> } {
  const { main, core } = createLoopback();
  const mainEnd = createMainEndpoint(main, () => undefined);
  const coreEnd = createCoreEndpoint(core, () => undefined);
  const client = new CoreClient(mainEnd, (_view, attach) => attach(), LOCAL_PROJECT_KEYS, answersMissingPages ? 'local' : FEATURES.filter((feature) => feature !== DESIGN_INFO_MISSING_FEATURE));
  closers.push(() => {
    client.dispose();
    mainEnd.close('closed');
    coreEnd.close('closed');
  });
  return { client, core: coreEnd };
}

describe('CoreClient', () => {
  it('asks design.previewAnswer of a core that lists design.infoMissing, and design.info of an older one', async () => {
    const answered = connect(true);
    answered.core.serve('design.previewAnswer', async () => ({ missing: true as const }));
    answered.core.serve('design.info', async () => { throw new Error('an older request'); });
    expect(await answered.client.designInfo('d1', 'screens/S1.html')).toEqual({ missing: true });

    const older = connect(false);
    older.core.serve('design.info', async () => undefined);
    expect(await older.client.designInfo('d1', 'screens/S1.html')).toBeUndefined();
  });

  it('reads the chats and folder targets core published, and drops a chat core closed', () => {
    const { client, core } = connect();
    const foldersChanged = vi.fn();
    client.onFoldersChanged(foldersChanged);
    expect(client.defaultTarget()).toBeUndefined();
    core.publish('folderTargets', { defaultKey: 'a', targets: [project, working] });
    core.publish('chats', { panelId: 'host-1', entry: chat });
    expect(foldersChanged).toHaveBeenCalledTimes(1);
    expect(client.defaultTarget()).toEqual(project);
    expect(client.projectOf('w')).toEqual(project);
    expect(client.branchOf('a')).toBe('main');
    expect(client.chat('host-1')).toEqual(chat);
    expect(client.chatOfView('view-1')).toEqual(chat);
    core.publish('chats', { panelId: 'host-1' });
    expect(client.chat('host-1')).toBeUndefined();
    expect(client.chatOfView('view-1')).toBeUndefined();
  });

  it('mentions files in a chat of this computer\'s core as one drop on its page, in order, whose handler warns once per reason', async () => {
    const { client, core } = connect();
    core.publish('chats', { panelId: 'host-1', entry: chat });
    const posted: unknown[] = [];
    core.onPanel((panelId, envelope) => posted.push([panelId, envelope.op, envelope.payload]));
    const mentioned = vi.fn();
    core.serve('chats.mention', mentioned);
    await client.mentionFiles('host-1', { projectKey: 'a', relativePaths: ['b.ts', 'a.ts'] });
    expect(posted).toEqual([['view-1', 'message', { message: { type: 'mentionDropped', projectKey: 'a', relativePaths: ['b.ts', 'a.ts'] } }]]);
    expect(mentioned).not.toHaveBeenCalled();
  });

  it('reads why a chat\'s session bound from its entry', () => {
    const { client, core } = connect();
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, sessionBinding: 'resume' } });
    expect(client.chat('host-1')?.sessionBinding).toBe('resume');
  });

  it("tells when a chat's entry first names why its session bound, its first entry included, and not again", () => {
    const { client, core } = connect();
    const bound = vi.fn();
    client.onChatBound(bound);
    core.publish('chats', { panelId: 'host-1', entry: chat });
    expect(bound).not.toHaveBeenCalled();
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, sessionBinding: 'resume' } });
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, sessionBinding: 'clear' } });
    expect(bound.mock.calls).toEqual([['view-1']]);
    core.publish('chats', { panelId: 'host-2', entry: { ...chat, panelId: 'host-2', viewId: 'view-2', sessionBinding: 'start' } });
    expect(bound.mock.calls).toEqual([['view-1'], ['view-2']]);
  });

  it("tells when a chat's entry names another session than the entry before it, and not for its first entry or its removal", () => {
    const { client, core } = connect();
    const changed = vi.fn();
    client.onChatSessionChanged(changed);
    core.publish('chats', { panelId: 'host-1', entry: chat });
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, hasConversation: false } });
    expect(changed).not.toHaveBeenCalled();
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, sessionId: 's2' } });
    expect(changed.mock.calls).toEqual([['view-1', 's2']]);
    const { sessionId: _sessionId, ...fresh } = chat;
    core.publish('chats', { panelId: 'host-1', entry: fresh });
    expect(changed.mock.calls).toEqual([['view-1', 's2'], ['view-1', undefined]]);
    core.publish('chats', { panelId: 'host-1' });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  // main saves a new chat's setup, mode and YOLO on each of these, so a park or a quit keeps what the chat shows; only a setup
  // change ends a failed restore's hold (SavedSetups.changed)
  it("tells when a chat's entry names another setup, mode or YOLO than the entry before it, its first entry included, and whether its setup changed", () => {
    const { client, core } = connect();
    const changed = vi.fn();
    client.onChatSetupChanged(changed);
    core.publish('chats', { panelId: 'host-1', entry: chat });
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, hasConversation: false } });
    expect(changed).toHaveBeenCalledTimes(1);
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, permissions: { permissionMode: 'default', dangerouslySkipPermissions: true } } });
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, permissions: { permissionMode: 'plan', dangerouslySkipPermissions: true } } });
    core.publish('chats', { panelId: 'host-1', entry: { ...chat, permissions: { permissionMode: 'plan', dangerouslySkipPermissions: true }, setup: { effort: 'high' } } });
    expect(changed.mock.calls).toEqual([['view-1', { setup: true }], ['view-1', { setup: false }], ['view-1', { setup: false }], ['view-1', { setup: true }]]);
  });

  // two computers on one host each hear every clear, and each maps only the chats its own mirror holds
  it("tells a clear of a chat its mirror holds by the chat's view, and nothing for another computer's chat", async () => {
    const { client, core } = connect();
    const cleared = vi.fn();
    client.onChatCleared(cleared);
    core.publish('chats', { panelId: 'host-1', entry: chat });
    core.emit('chat.cleared', { panelId: 'host-2', replacedSessionId: 's9' });
    core.emit('chat.cleared', { panelId: 'host-1', replacedSessionId: 's1' });
    await vi.waitFor(() => expect(cleared).toHaveBeenCalled());
    expect(cleared.mock.calls).toEqual([['view-1', 's1']]);
  });

  it("names the projects whose branch a folder targets change moved, a checkout or a detach made outside the app included, and no working folder", () => {
    const { client, core } = connect();
    const moved: string[][] = [];
    client.onFoldersChanged((branchMoved) => moved.push([...branchMoved]));
    const other: FolderTargetEntry = { key: 'b', fsPath: path.resolve('/projects/b'), name: 'b', label: 'b', projectScope: true };
    core.publish('folderTargets', { defaultKey: 'a', targets: [project, other, working] });
    core.publish('folderTargets', { defaultKey: 'a', targets: [{ ...project, branch: 'feature/x' }, other, { ...working, branch: 'damocles/x' }] });
    core.publish('folderTargets', { defaultKey: 'a', targets: [{ ...project, branch: 'feature/x' }, { ...other, label: 'renamed' }, working] });
    core.publish('folderTargets', { defaultKey: 'a', targets: [{ ...project, branch: '1a2b3c4' }, working] });
    expect(moved).toEqual([['a'], ['a'], [], ['a']]);
    expect(client.branchOf('a')).toBe('1a2b3c4');
  });

  // docs/invariants.md "Worktree chats", Ownership: a chat of project a works in its worktree w, which is open as a project itself.
  it('keeps a folder open as a project apart from the same folder held as a working folder, as core resolves it', () => {
    const { client, core } = connect();
    const opened: FolderTargetEntry = { key: 'w', fsPath: WORKING, name: 'a-1', label: 'a-1', projectScope: true, branch: 'damocles/x' };
    core.publish('folderTargets', { defaultKey: 'a', targets: [project, opened, working] });
    core.publish('chats', { panelId: 'host-1', entry: chat });
    expect(client.resolve('w')).toEqual(opened);
    expect(client.project('w')).toEqual(opened);
    expect(client.projectOf('w')).toEqual(opened);
    expect(client.branchOf('w')).toBe('damocles/x');
    expect(client.chat('host-1')?.folder).toEqual(working);
    core.publish('folderTargets', { defaultKey: 'a', targets: [project, working] });
    expect(client.resolve('w')).toEqual(working);
    expect(client.project('w')).toBeUndefined();
    expect(client.projectOf('w')).toEqual(project);
  });

  it('sees the mirror delta core sent before the event that depends on it', () => {
    const { client, core } = connect();
    const seen: Array<string | undefined> = [];
    client.onActivity((panelId) => seen.push(client.chat(panelId)?.sessionId));
    core.publish('chats', { panelId: 'host-1', entry: chat });
    core.emit('chat.activity', { panelId: 'host-1', activity: { state: 'idle', pendingKinds: [], pendingPrompts: [], background: false } });
    expect(seen).toEqual(['s1']);
  });

  it('holds a worktree for a finish action through core, runs the action under that hold, and release settles once core let go of it', async () => {
    const { client, core } = connect();
    const ended = vi.fn();
    core.serve('worktree.beginFinish', ({ worktreeId }) => (worktreeId === 'busy' ? undefined : `hold-${worktreeId}`));
    core.serve('worktree.endFinish', ({ hold }) => ended(hold));
    core.serve('worktrees.call', ({ method, args }) => ({ method, args }));
    expect(await client.beginWorktreeFinish('busy', 'merge', () => false)).toBeUndefined();
    const hold = await client.beginWorktreeFinish('w1', 'merge', () => false);
    expect(await hold?.mergeInto('msg')).toEqual({ method: 'mergeInto', args: ['w1', 'hold-w1', 'msg'] });
    expect(await hold?.mergeInto(undefined)).toEqual({ method: 'mergeInto', args: ['w1', 'hold-w1'] });
    await hold?.release();
    expect(ended).toHaveBeenCalledWith('hold-w1');
  });

  it('hands core the permissions a restore carries, and none for a restore without them', async () => {
    const { client, core } = connect();
    const restores: unknown[] = [];
    core.serve('chats.restore', (params) => void restores.push(params));
    const view = { panelId: 'view-1' } as Parameters<CoreClient['restoreChat']>[0];
    await client.restoreChat(view, 'a', chat.permissions);
    await client.restoreChat(view, undefined);
    expect(restores).toEqual([{ viewId: 'view-1', folderKey: 'a', permissions: chat.permissions }, { viewId: 'view-1' }]);
  });

  // a rejoin the new core refused: main relays the view already, so core attaches to it as it is
  it('restores a view main already relays into a new core, in its project or its chat worktree, with core\'s keys and the permissions given', async () => {
    const { main, core } = createLoopback();
    const mainEnd = createMainEndpoint(main, () => undefined);
    const coreEnd = createCoreEndpoint(core, () => undefined);
    const keys: ProjectKeys = { authorityKey: 'ssh+h1', toCore: (key) => `core:${key}`, toShell: (key) => key.replace(/^core:/, '') };
    const adopted: string[] = [];
    const client = new CoreClient(mainEnd, (view, attach) => {
      adopted.push(view.panelId);
      return attach();
    }, keys);
    closers.push(() => {
      client.dispose();
      mainEnd.close('closed');
      coreEnd.close('closed');
    });
    const calls: unknown[] = [];
    coreEnd.serve('chats.restore', (params) => void calls.push(['restore', params]));
    coreEnd.serve('chats.startInWorktree', (params) => void calls.push(['startInWorktree', params]));
    await client.restoreRelayed('view-1', chat.permissions, 'a');
    await client.restoreRelayed('view-2');
    await client.startRelayedInWorktree('view-3', 'a', 'wt-1', chat.permissions);
    await client.startRelayedInWorktree('view-4', 'a', 'wt-1');
    expect(calls).toEqual([
      ['restore', { viewId: 'view-1', folderKey: 'core:a', permissions: chat.permissions }],
      ['restore', { viewId: 'view-2' }],
      ['startInWorktree', { viewId: 'view-3', projectKey: 'core:a', worktreeId: 'wt-1', permissions: chat.permissions }],
      ['startInWorktree', { viewId: 'view-4', projectKey: 'core:a', worktreeId: 'wt-1' }],
    ]);
    expect(adopted).toEqual([]);
  });

  it('asks core whether a session has a file where the view\'s chat works', async () => {
    const { client, core } = connect();
    core.serve('chats.sessionFileExists', ({ viewId, sessionId }) => viewId === 'view-1' && sessionId === 's-stored');
    expect(await client.sessionFileExists('view-1', 's-stored')).toBe(true);
    expect(await client.sessionFileExists('view-1', 's-empty')).toBe(false);
  });

  it('offers a chat\'s review reads only while core lists it as loaded', () => {
    const { client, core } = connect();
    expect(client.reviewSession('host-1')).toBeUndefined();
    core.publish('chats', { panelId: 'host-1', entry: chat });
    expect(client.reviewSession('host-1')).toBeDefined();
  });
});
