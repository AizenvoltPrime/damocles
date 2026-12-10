import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatWorktreeRecord } from '../../../core/worktrees/registry';
import { createCoreEndpoint, createLoopback, createMainEndpoint, type FolderTargetEntry } from '../../core-protocol';
import type { ShellChat, ShellChatWorktree } from '../../preload/shell-channels';
import { CoreClient } from '../core-client';
import { LOCAL_PROJECT_KEYS } from '../remote/remote-project-keys';
import { groupKeyOf, worktreeGroups } from '../worktrees/chat-groups';

const record = (id: string, createdAt: number): ChatWorktreeRecord => ({ id, kind: 'chat', projectPath: '/p', repositoryRoot: '/p', worktreeRoot: `/w/${id}`, workingFolder: `/w/${id}`, branch: `damocles/${id}`, index: 1, baseCommit: 'a'.repeat(40), createdAt });
const chat = (id: string, status: ShellChat['status'], worktree?: ShellChatWorktree, timestamp = 1): ShellChat => ({ id, title: id, timestamp, status, loaded: false, readOnly: worktree?.status === 'deleted', actions: [], ...(worktree ? { worktree } : {}) });
const live = (worktreeId: string, status: 'live' | 'inProjectFolder' = 'live'): ShellChatWorktree => ({ worktreeId, branch: `damocles/${worktreeId}`, status });
const finish = { busy: false, hasRemote: true, detachedTarget: false };
const folderOn = (branch: string | undefined) => ({ key: 'p', folders: { branchOf: () => branch } });

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function connect(): { client: CoreClient; core: ReturnType<typeof createCoreEndpoint> } {
  const { main, core } = createLoopback();
  const mainEnd = createMainEndpoint(main, () => undefined);
  const coreEnd = createCoreEndpoint(core, () => undefined);
  const client = new CoreClient(mainEnd, (_view, attach) => attach(), LOCAL_PROJECT_KEYS, true, true, true);
  closers.push(() => {
    client.dispose();
    mainEnd.close('closed');
    coreEnd.close('closed');
  });
  return { client, core: coreEnd };
}

function grouped(chats: readonly ShellChat[], ids: readonly string[]): ShellChat[] {
  const known = new Set(ids);
  return chats.map((candidate) => {
    const groupKey = groupKeyOf(candidate, known);
    return groupKey === undefined ? candidate : { ...candidate, groupKey };
  });
}

describe('worktree groups', () => {
  it('puts a chat under its live worktree, a pending chat under its own group, and the rest under the Project folder', () => {
    const chats = grouped([
      chat('a', 'idle', live('w1')),
      chat('b', 'idle', live('w1', 'inProjectFolder')),
      chat('c', 'idle', { branch: 'main', status: 'pending' }),
      chat('d', 'idle', { worktreeId: 'w9', branch: 'damocles/w9', status: 'deleted' }),
      chat('e', 'idle'),
      // a live worktree the project's records do not hold is no group of this project
      chat('f', 'idle', live('w8')),
    ], ['w1', 'w2']);
    expect(chats.map((candidate) => candidate.groupKey)).toEqual(['w1', 'w1', 'pending:c', undefined, undefined, undefined]);
  });

  it('publishes every live worktree, one with no chats included, and a pending group per pending chat, newest first', () => {
    const chats = grouped([chat('p', 'idle', { branch: 'main', status: 'pending' }, 50), chat('a', 'idle', live('w1'))], ['w1', 'w2']);
    const groups = worktreeGroups(chats, [record('w1', 10), record('w2', 20)], () => ({ baseBranch: 'main', finish }), folderOn('main'), () => undefined);
    expect(groups.worktrees).toEqual([
      { key: 'pending:p', branch: 'main', status: 'pending', baseBranch: 'main', createdAt: 50, counts: { needsYou: 0, running: 0 } },
      { key: 'w2', worktreeId: 'w2', branch: 'damocles/w2', status: 'live', baseBranch: 'main', finish, createdAt: 20, counts: { needsYou: 0, running: 0 } },
      { key: 'w1', worktreeId: 'w1', branch: 'damocles/w1', status: 'live', baseBranch: 'main', finish, createdAt: 10, counts: { needsYou: 0, running: 0 } },
    ]);
    expect(groups.projectFolder).toEqual({ branch: 'main', counts: { needsYou: 0, running: 0 } });
  });

  it('counts the chats that need the user and those running per group, the Project folder\'s included', () => {
    const chats = grouped([
      chat('a', 'waiting', live('w1')),
      chat('b', 'running', live('w1')),
      chat('c', 'running', live('w1')),
      chat('d', 'waiting'),
      chat('e', 'idle', { worktreeId: 'gone', branch: 'x', status: 'deleted' }),
    ], ['w1']);
    const groups = worktreeGroups(chats, [record('w1', 1)], () => ({}), folderOn(undefined), () => undefined);
    expect(groups.worktrees[0]?.counts).toEqual({ needsYou: 1, running: 2 });
    expect(groups.projectFolder).toEqual({ counts: { needsYou: 1, running: 0 } });
  });

  it('marks a worktree whose every chat was handed back to the project folder, and only then', () => {
    const back = grouped([chat('a', 'idle', live('w1', 'inProjectFolder')), chat('b', 'idle', live('w2', 'inProjectFolder')), chat('c', 'idle', live('w2'))], ['w1', 'w2', 'w3']);
    const groups = worktreeGroups(back, [record('w1', 3), record('w2', 2), record('w3', 1)], () => ({}), folderOn(undefined), () => undefined);
    expect(groups.worktrees.map((group) => [group.key, group.status])).toEqual([['w1', 'inProjectFolder'], ['w2', 'live'], ['w3', 'live']]);
  });

  it('carries a live worktree\'s merged state, never a handed-back or pending group\'s', () => {
    const chats = grouped([chat('a', 'idle', live('w1', 'inProjectFolder')), chat('b', 'idle', live('w2')), chat('p', 'idle', { branch: 'main', status: 'pending' }, 50)], ['w1', 'w2', 'w3']);
    const merged = { into: 'main', via: 'squash' } as const;
    const groups = worktreeGroups(chats, [record('w1', 3), record('w2', 2), record('w3', 1)], () => ({}), folderOn('main'), (candidate) => (candidate.id === 'w3' ? undefined : merged));
    expect(groups.worktrees.map((group) => [group.key, group.merged])).toEqual([['pending:p', undefined], ['w1', undefined], ['w2', merged], ['w3', undefined]]);
    expect(Object.hasOwn(groups.worktrees.find((group) => group.key === 'w3')!, 'merged')).toBe(false);
  });

  // D42: the chat header reads the same folder target branch, so the two never disagree after a checkout outside the app
  it("takes the Project folder's branch from the project's folder target as core publishes it, a detached HEAD included", () => {
    const { client, core } = connect();
    const target: FolderTargetEntry = { key: 'p', fsPath: path.resolve('/projects/p'), name: 'p', label: 'p', projectScope: true, branch: 'main' };
    const branch = (): string | undefined => worktreeGroups([chat('a', 'idle')], [], () => ({}), { key: 'p', folders: client }, () => undefined).projectFolder.branch;
    core.publish('folderTargets', { defaultKey: 'p', targets: [target] });
    expect(branch()).toBe('main');
    core.publish('folderTargets', { defaultKey: 'p', targets: [{ ...target, branch: 'feature/x' }] });
    expect(branch()).toBe('feature/x');
    core.publish('folderTargets', { defaultKey: 'p', targets: [{ ...target, branch: '1a2b3c4' }] });
    expect(branch()).toBe('1a2b3c4');
    expect(worktreeGroups([], [], () => ({}), { key: 'p', folders: undefined }, () => undefined).projectFolder).toEqual({ counts: { needsYou: 0, running: 0 } });
  });
});
