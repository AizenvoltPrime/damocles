import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { folderKey } from '../../../core/workspace-folders/folder-key';
import { homeTargetKey, projectStays } from '../chat-project';
import { LastChats, openProjectChat } from '../last-chats';
import type { PersistedSelection } from '../panel-state-store';
import type { RemoteSelection } from '../remote/remote-state';

const P = 'c:\\work\\p';
const Q = 'c:\\work\\q';
const REMOTE = 'ssh+h1|/srv/app';

function lastChats() {
  const local: (readonly PersistedSelection[])[] = [];
  const remote: [string, readonly RemoteSelection[]][] = [];
  const chats = new LastChats({
    writeLocal: (entries) => local.push(entries),
    writeRemote: (authority, entries) => remote.push([authority, entries]),
  });
  return { chats, local, remote };
}

describe('LastChats', () => {
  // a new chat keeps its panel across a relaunch on either host, parked or not
  it('writes each project\'s chat to its own file, a new chat by its panel', () => {
    const { chats, local, remote } = lastChats();
    chats.remember(P, 's-1');
    chats.remember(Q, 'new:panel-q');
    chats.remember(REMOTE, 's-r');
    chats.remember(REMOTE, 'new:panel-r');
    chats.remember(P, 's-1');
    expect(local).toEqual([[{ projectKey: P, sessionId: 's-1' }], [{ projectKey: P, sessionId: 's-1' }, { projectKey: Q, panelId: 'panel-q' }]]);
    expect(remote).toEqual([['ssh+h1', [{ projectKey: REMOTE, sessionId: 's-r' }]], ['ssh+h1', [{ projectKey: REMOTE, panelId: 'panel-r' }]]]);
  });

  it('a parked new chat stays its project\'s last chat, seeded back after a relaunch', () => {
    const { chats } = lastChats();
    chats.seed([{ projectKey: Q, panelId: 'panel-q' }, { projectKey: REMOTE, panelId: 'panel-r' }]);
    expect(chats.remembered(Q)).toBe('new:panel-q');
    expect(chats.remembered(REMOTE)).toBe('new:panel-r');
    // a chat that closes for good is gone, as a parked one that is not closed never is
    chats.forgetChat('new:panel-q');
    expect([chats.remembered(Q), chats.remembered(REMOTE)]).toEqual([null, 'new:panel-r']);
  });

  it('seeds from both files without writing, the first entry of a project winning and one naming no chat as gone', () => {
    const { chats, local, remote } = lastChats();
    chats.seed([{ projectKey: P, sessionId: 's-1' }, { projectKey: Q, panelId: 'panel-q' }, { projectKey: P, sessionId: 's-2' }, { projectKey: REMOTE, sessionId: 's-r' }, { projectKey: 'c:\\work\\none' }]);
    expect([P, Q, REMOTE, 'c:\\work\\none', 'c:\\work\\never'].map((key) => chats.remembered(key))).toEqual(['s-1', 'new:panel-q', 's-r', null, undefined]);
    expect(chats.get('c:\\work\\none')).toBeUndefined();
    expect(local).toEqual([]);
    expect(remote).toEqual([]);
  });

  it('a delete marks the chat gone in every project that remembered it, and only that chat', () => {
    const { chats, local } = lastChats();
    chats.seed([{ projectKey: P, sessionId: 's-1' }, { projectKey: Q, sessionId: 's-2' }]);
    chats.forgetChat('s-1');
    expect(chats.remembered(P)).toBeNull();
    expect(chats.get(P)).toBeUndefined();
    expect(chats.get(Q)).toBe('s-2');
    expect(local).toEqual([[{ projectKey: P }, { projectKey: Q, sessionId: 's-2' }]]);
    chats.forgetChat('s-gone');
    expect(local).toHaveLength(1);
  });

  it('a move marks the chat gone in every other project and keeps it where it works now', () => {
    const { chats, local } = lastChats();
    chats.seed([{ projectKey: P, sessionId: 's-1' }, { projectKey: Q, sessionId: 's-2' }]);
    chats.chatMoved('s-1', Q);
    expect(chats.remembered(P)).toBeNull();
    expect(chats.get(Q)).toBe('s-2');
    chats.chatMoved('s-2', Q);
    expect(chats.get(Q)).toBe('s-2');
    expect(local).toEqual([[{ projectKey: P }, { projectKey: Q, sessionId: 's-2' }]]);
  });

  it('removing a project drops its entry, and Forget host drops the host\'s from memory alone', () => {
    const { chats, local, remote } = lastChats();
    chats.seed([{ projectKey: P, sessionId: 's-1' }, { projectKey: Q, sessionId: 's-2' }, { projectKey: REMOTE, sessionId: 's-r' }]);
    chats.forgetProject(P);
    expect(chats.projects()).toEqual([Q, REMOTE]);
    expect(local).toEqual([[{ projectKey: Q, sessionId: 's-2' }]]);
    chats.forgetAuthority('ssh+h1');
    expect(chats.projects()).toEqual([Q]);
    expect(remote).toEqual([]);
  });

  it('marks an authority\'s stored chats gone once their files moved away, keeping its new chats and every other authority\'s', () => {
    const { chats, local, remote } = lastChats();
    const R = 'c:\\work\\r';
    chats.seed([{ projectKey: P, sessionId: 's-1' }, { projectKey: Q, panelId: 'panel-q' }, { projectKey: R }, { projectKey: REMOTE, sessionId: 's-r' }]);
    chats.forgetStoredChats('local');
    expect([P, Q, R, REMOTE].map((key) => chats.remembered(key))).toEqual([null, 'new:panel-q', null, 's-r']);
    expect(local).toEqual([[{ projectKey: P }, { projectKey: Q, panelId: 'panel-q' }, { projectKey: R }]]);
    expect(remote).toEqual([]);
  });

  it('a list change keeps a moved project\'s entry re-keyed before the list names its new key, and drops it once the old key left too', () => {
    const { chats, remote } = lastChats();
    const moved = 'ssh+h1|/srv/app-moved';
    chats.seed([{ projectKey: REMOTE, sessionId: 's-r' }, { projectKey: P, sessionId: 's-1' }]);
    const movedProjects = new Map([[moved, REMOTE]]);
    chats.relocate(REMOTE, moved);
    let listed = new Set([REMOTE]);
    chats.forgetProjectsExcept((key) => projectStays(key, (candidate) => listed.has(candidate), movedProjects, undefined));
    expect(chats.get(moved)).toBe('s-r');
    expect(chats.projects()).toEqual([moved]);
    expect(remote.at(-1)).toEqual(['ssh+h1', [{ projectKey: moved, sessionId: 's-r' }]]);

    listed = new Set();
    chats.forgetProjectsExcept((key) => projectStays(key, (candidate) => listed.has(candidate), movedProjects, undefined));
    expect(chats.projects()).toEqual([]);
  });

  it('a list change keeps the home target\'s entry, which no list names, only while no local project is listed', () => {
    const { chats } = lastChats();
    const home = path.resolve('/users/me');
    const homeKey = folderKey(home);
    chats.seed([{ projectKey: homeKey, panelId: 'panel-h' }, { projectKey: P, sessionId: 's-1' }, { projectKey: REMOTE, sessionId: 's-r' }]);
    const listChanged = (local: readonly string[]): void => chats.forgetProjectsExcept((key) => projectStays(key, (candidate) => candidate === REMOTE || local.includes(candidate), new Map(), homeTargetKey(local.map((fsPath) => ({ fsPath })), home)));
    listChanged([]);
    expect(chats.get(homeKey)).toBe('new:panel-h');
    expect(chats.projects()).toEqual([homeKey, REMOTE]);
    listChanged([Q]);
    expect(chats.projects()).toEqual([REMOTE]);
  });

  // removing the selected or only project, which core's default target named until core heard of the change
  it('a removed project loses its entry whatever core last reported as its default target', () => {
    const { chats } = lastChats();
    chats.seed([{ projectKey: P, sessionId: 's-1' }]);
    chats.forgetProjectsExcept((key) => projectStays(key, () => false, new Map(), homeTargetKey([], path.resolve('/users/me'))));
    expect(chats.projects()).toEqual([]);
  });

  it('a new chat\'s first write renames its entry to the stored id, which keeps the entry', () => {
    const { chats, local } = lastChats();
    chats.remember(P, 'new:panel-a');
    chats.renamed('new:panel-a', 's-a');
    expect(chats.get(P)).toBe('s-a');
    expect(local.at(-1)).toEqual([{ projectKey: P, sessionId: 's-a' }]);
    chats.renamed('new:panel-b', 's-b');
    expect(local).toHaveLength(2);
  });
});

describe('selecting a project', () => {
  // A project's chats: the loaded and stored ones open, in the Chats list's order.
  function project(remembered: string | null | undefined, chats: readonly string[]) {
    const opened: string[] = [];
    let created = 0;
    return {
      opened,
      created: () => created,
      select: () => openProjectChat({
        remembered,
        current: () => true,
        open: async (chatId) => {
          if (!chats.includes(chatId)) return false;
          opened.push(chatId);
          return true;
        },
        topOfList: async () => chats[0],
        newChat: async () => {
          created += 1;
        },
      }),
    };
  }

  it('opens the remembered chat while it exists', async () => {
    const selection = project('s-b', ['s-a', 's-b']);
    await selection.select();
    expect(selection.opened).toEqual(['s-b']);
    expect(selection.created()).toBe(0);
  });

  it('with its remembered chat deleted, selecting the project opens the top of its Chats list, and an empty list opens a New chat', async () => {
    const listed = project('s-deleted', ['s-a', 's-b']);
    await listed.select();
    expect(listed.opened).toEqual(['s-a']);
    expect(listed.created()).toBe(0);

    const gone = project(null, ['s-a']);
    await gone.select();
    expect(gone.opened).toEqual(['s-a']);

    const empty = project('s-deleted', []);
    await empty.select();
    expect(empty.opened).toEqual([]);
    expect(empty.created()).toBe(1);
  });

  it('opens nothing more once a later selection overtook it, whichever step it awaited', async () => {
    let overtaken = false;
    const steps: string[] = [];
    const select = (overtakeDuring: 'open' | 'topOfList' | 'openTop') => openProjectChat({
      remembered: 's-deleted',
      current: () => !overtaken,
      open: async (chatId) => {
        steps.push(`open ${chatId}`);
        if (overtakeDuring === (chatId === 's-a' ? 'openTop' : 'open')) overtaken = true;
        return false;
      },
      topOfList: async () => {
        steps.push('topOfList');
        if (overtakeDuring === 'topOfList') overtaken = true;
        return 's-a';
      },
      newChat: async () => {
        steps.push('newChat');
      },
    });

    await select('open');
    expect(steps).toEqual(['open s-deleted']);

    overtaken = false;
    steps.length = 0;
    await select('topOfList');
    expect(steps).toEqual(['open s-deleted', 'topOfList']);

    overtaken = false;
    steps.length = 0;
    await select('openTop');
    expect(steps).toEqual(['open s-deleted', 'topOfList', 'open s-a']);
  });

  // Another device's chats on a remote host are not this device's history: attaching opens a New chat beside them.
  it('a project never viewed here opens a New chat, though its Chats list has chats', async () => {
    const never = project(undefined, ['s-a']);
    await never.select();
    expect(never.opened).toEqual([]);
    expect(never.created()).toBe(1);
  });
});
