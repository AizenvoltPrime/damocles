import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { restoredWorkspaceFolderKey } from '../../../shared/restored-folder-key';
import { PanelStateStore } from '../panel-state-store';
import { ParkedChats, renewedForReuse, restoredPermissions, unlistedOrder, whenProjectsKnown } from '../parked-chats';
import type { PersistedChat } from '../panel-state-store';
import { RemoteState, type RemoteChatRecord } from '../remote/remote-state';

const P = 'c:\\work\\p';
const Q = 'c:\\work\\q';
const R = 'ssh+h1|/srv/app';
// a chat worktree of P, which no project lists
const W = 'c:\\work\\.damocles-worktrees\\p\\a1b2c3d4';
const TOKEN = '0b9e4c1a-7f2d-4e3b-8c5a-2d1e0f9a8b7c';
const SETUP = { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: false }, model: 'openai/gpt-5' } as const;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-parked-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

async function parkedChats(now = { at: 1000 }, localProjectOf: (saved: PersistedChat) => string | undefined = (saved) => restoredWorkspaceFolderKey(saved.state)) {
  const states = new PanelStateStore(dir, () => undefined);
  const remote = await RemoteState.open(dir, () => undefined);
  const changed: string[] = [];
  const parked = new ParkedChats({
    states,
    remote: () => remote,
    clock: () => now.at,
    localProjectOf,
    remoteChanged: (authority) => changed.push(authority),
    log: () => undefined,
  });
  return { parked, states, remote, changed, now };
}

describe('ParkedChats', () => {
  it('parks a local new chat in its saved entry with its setup, mode and YOLO, lists it by project, takes it back and forgets it', async () => {
    const { parked, states, now } = await parkedChats();
    states.set({ panelId: 'a', state: { workspaceFolderKey: P } });
    states.set({ panelId: 'b', state: null });
    expect(parked.park({ panelId: 'a', authority: 'local', projectKey: P, worktreeId: 'a1b2c3d4', setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true })).toBe(true);
    now.at = 2000;
    // a page that never saved its folder is parked in the project it worked in
    expect(parked.park({ panelId: 'b', authority: 'local', projectKey: Q })).toBe(true);

    expect(parked.listIn(P)).toEqual([{ chatId: 'new:a', panelId: 'a', authority: 'local', projectKey: P, parkedAt: 1000, worktreeId: 'a1b2c3d4', setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true }]);
    expect(parked.listIn(Q).map((chat) => chat.chatId)).toEqual(['new:b']);
    expect(states.get('b')?.state).toEqual({ workspaceFolderKey: Q });
    expect(parked.get('new:a')?.projectKey).toBe(P);

    expect(parked.take('new:a')).toMatchObject({ chatId: 'new:a', setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true });
    expect(parked.listIn(P)).toEqual([]);
    // its entry stays, as a loaded chat's
    expect(states.get('a')).toMatchObject({ panelId: 'a', setup: SETUP });

    expect(parked.forget('new:b')).toBe(true);
    expect(parked.forget('new:b')).toBe(false);
    expect(states.get('b')).toBeUndefined();
  });

  // a chat parks only under the project its saved folder lists it in
  it('refuses a local chat whose saved folder lists it under another project than the one it parks in', async () => {
    const { parked, states } = await parkedChats();
    states.set({ panelId: 'a', state: { workspaceFolderKey: Q } });
    expect(parked.park({ panelId: 'a', authority: 'local', projectKey: P })).toBe(false);
    expect(states.get('a')?.parked).toBeUndefined();
    expect(parked.listIn(P)).toEqual([]);
    expect(parked.listIn(Q)).toEqual([]);
  });

  // R2: core kept the chat loaded, so it is not both loaded and parked
  it('unparks a chat whose unload core refused', async () => {
    const { parked, states } = await parkedChats();
    states.set({ panelId: 'a', state: { workspaceFolderKey: P } });
    parked.park({ panelId: 'a', authority: 'local', projectKey: P });
    parked.unpark('new:a');
    expect(parked.listIn(P)).toEqual([]);
    expect(states.get('a')?.parked).toBeUndefined();
  });

  it('keeps a remote new chat\'s record in memory for the host\'s chats, each change told, and seeds them from remote-state.json', async () => {
    const { parked, changed, remote } = await parkedChats();
    parked.park({ panelId: 'r1', authority: 'ssh+h1', projectKey: R, panelToken: TOKEN, worktreeId: 'a1b2c3d4', setup: SETUP, permissionMode: 'acceptEdits', dangerouslySkipPermissions: true });
    const record: RemoteChatRecord = { authority: 'ssh+h1', panelToken: TOKEN, projectKey: R, worktreeId: 'a1b2c3d4', panelId: 'r1', parked: true, parkedAt: 1000, setup: SETUP, permissionMode: 'acceptEdits', dangerouslySkipPermissions: true };
    expect(parked.remoteRecords('ssh+h1')).toEqual([record]);
    expect(parked.remoteRecords('ssh+h2')).toEqual([]);
    expect(parked.listIn(R)).toEqual([{ chatId: 'new:r1', panelId: 'r1', authority: 'ssh+h1', projectKey: R, parkedAt: 1000, panelToken: TOKEN, worktreeId: 'a1b2c3d4', setup: SETUP, permissionMode: 'acceptEdits', dangerouslySkipPermissions: true }]);
    expect(changed).toEqual(['ssh+h1']);

    // a relaunch: only parked records with a panel are parked chats
    await remote.setChats('ssh+h1', [record, { authority: 'ssh+h1', panelToken: '6f1c2a9e-0d4b-4c1e-9a1f-1b2c3d4e5f60', projectKey: R, panelId: 'r2' }], null);
    const next = await parkedChats();
    next.parked.seedRemote(next.remote.allChats());
    expect(next.parked.listIn(R).map((chat) => chat.chatId)).toEqual(['new:r1']);
    expect(next.parked.get('new:r1')).toMatchObject({ permissionMode: 'acceptEdits', dangerouslySkipPermissions: true });

    // closed while its host is not attached: its record leaves the file at once
    expect(next.parked.forget('new:r1')).toBe(true);
    expect(next.changed).toEqual(['ssh+h1']);
    await remote.flush();
    expect((await RemoteState.open(dir, () => undefined)).chats('ssh+h1').map((chat) => chat.panelId)).toEqual(['r2']);
  });

  it('forgets the parked chats of projects that left the list, and moves a relocated remote project\'s', async () => {
    const { parked, states, changed } = await parkedChats();
    states.set({ panelId: 'a', state: { workspaceFolderKey: P } });
    states.set({ panelId: 'b', state: { workspaceFolderKey: Q } });
    parked.park({ panelId: 'a', authority: 'local', projectKey: P });
    parked.park({ panelId: 'b', authority: 'local', projectKey: Q });
    parked.park({ panelId: 'r1', authority: 'ssh+h1', projectKey: R, panelToken: TOKEN });
    changed.length = 0;

    parked.relocate(R, 'ssh+h1|/srv/moved');
    expect(parked.listIn('ssh+h1|/srv/moved').map((chat) => chat.chatId)).toEqual(['new:r1']);
    expect(changed).toEqual(['ssh+h1']);

    parked.forgetProjects((key) => key === Q || key === 'ssh+h1|/srv/moved');
    expect(parked.listIn(P).map((chat) => chat.chatId)).toEqual(['new:a']);
    expect(parked.listIn(Q)).toEqual([]);
    expect(states.get('b')).toBeUndefined();
    expect(parked.remoteRecords('ssh+h1')).toEqual([]);

    parked.park({ panelId: 'r2', authority: 'ssh+h1', projectKey: R, panelToken: TOKEN });
    parked.forgetAuthority('ssh+h1');
    expect(parked.listIn(R)).toEqual([]);
  });

  // a launch: saved hosts connect and the project list changes before the local core is ready
  it('keeps a parked worktree chat\'s entry, which keeps its draft, while its project cannot be known yet', async () => {
    let ready = false;
    const projectOf = (_core: object, saved: PersistedChat): string | undefined => (restoredWorkspaceFolderKey(saved.state) === W ? P : undefined);
    const { parked, states } = await parkedChats({ at: 1000 }, whenProjectsKnown(() => (ready ? {} : undefined), () => ready, projectOf));
    states.set({ panelId: 'w', state: { workspaceFolderKey: W } });
    states.park('w', 500, 'a1b2c3d4');

    parked.forgetProjects((key) => key !== P);
    expect(parked.forget('new:w')).toBe(false);
    expect(states.get('w')?.parked).toBe(true);

    ready = true;
    expect(parked.listIn(P).map((chat) => chat.chatId)).toEqual(['new:w']);
    parked.forgetProjects((key) => key !== P);
    expect(states.get('w')?.parked).toBe(true);
  });

  it('resolves only the chat it is asked for', async () => {
    const resolved: string[] = [];
    const { parked, states } = await parkedChats({ at: 1000 }, (saved) => {
      resolved.push(saved.panelId);
      return restoredWorkspaceFolderKey(saved.state);
    });
    for (const panelId of ['a', 'b']) {
      states.set({ panelId, state: { workspaceFolderKey: P } });
      states.park(panelId, 1, undefined);
    }
    expect(parked.get('new:b')?.panelId).toBe('b');
    expect(parked.get('new:c')).toBeUndefined();
    expect(resolved).toEqual(['b']);
  });

  it('orders the unlisted chats by when each was last viewed, a parked chat\'s kept as its parkedAt', () => {
    const order = unlistedOrder(
      [{ id: 'new:loaded-old', viewedAt: 100 }, { id: 'new:loaded-new', viewedAt: 400 }],
      [{ chatId: 'new:parked-mid', panelId: 'parked-mid', authority: 'local', projectKey: P, parkedAt: 300 }, { chatId: 'new:parked-old', panelId: 'parked-old', authority: 'local', projectKey: P, parkedAt: 50 }],
    );
    expect(order).toEqual(['new:loaded-new', 'new:parked-mid', 'new:loaded-old', 'new:parked-old']);
  });

  // the selection leaves a chat before retention parks it, so parking at the clock would list it above the chat shown next
  it('parks a chat at its last view, below the chat shown after it, and one never shown at the clock', async () => {
    const { parked, states, now } = await parkedChats();
    states.set({ panelId: 'left', state: { workspaceFolderKey: P } });
    now.at = 3000;
    parked.park({ panelId: 'left', authority: 'local', projectKey: P }, 1000);
    parked.park({ panelId: 'r1', authority: 'ssh+h1', projectKey: R, panelToken: TOKEN }, 1500);
    expect(unlistedOrder([{ id: 'new:shown', viewedAt: 2000 }], parked.listIn(P))).toEqual(['new:shown', 'new:left']);
    expect(parked.get('new:r1')?.parkedAt).toBe(1500);
    states.set({ panelId: 'unseen', state: { workspaceFolderKey: P } });
    parked.park({ panelId: 'unseen', authority: 'local', projectKey: P }, undefined);
    expect(parked.get('new:unseen')?.parkedAt).toBe(3000);
  });

  // a file from before YOLO was kept names only the mode, so the chat comes back with YOLO off
  it('restores the saved mode and YOLO, YOLO off where none was saved, and nothing for a chat that saved no mode', () => {
    expect(restoredPermissions({ permissionMode: 'plan', dangerouslySkipPermissions: true })).toEqual({ permissionMode: 'plan', dangerouslySkipPermissions: true });
    expect(restoredPermissions({ permissionMode: 'plan' })).toEqual({ permissionMode: 'plan', dangerouslySkipPermissions: false });
    expect(restoredPermissions({ setup: SETUP })).toBeUndefined();
    expect(restoredPermissions({ dangerouslySkipPermissions: true })).toBeUndefined();
  });

  // New Chat's reuse restores none of them, so core starts the chat in its folder's defaults
  it('renews a reused chat without its mode and YOLO, keeping the rest', () => {
    const renewed = renewedForReuse({ chatId: 'new:p', panelId: 'p', setup: SETUP, permissionMode: 'plan' as const, dangerouslySkipPermissions: true as const });
    expect(renewed).toEqual({ chatId: 'new:p', panelId: 'p', setup: SETUP });
    expect(restoredPermissions(renewed)).toBeUndefined();
  });
});
