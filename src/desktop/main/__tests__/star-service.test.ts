import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_STARRED_CHATS, NEW_CHAT_ID_PREFIX } from '../../preload/shell-channels';
import type { PanelStar } from '../../preload/panel-channels';
import { applyStarredEdit, ChatListsStore, normalizeStarLists, type StarGroup, type StarredChat } from '../chat-lists-store';
import { StarService, type StarServiceDeps } from '../star-service';

interface Page {
  readonly id: string;
  sessionId?: string;
  projectKey?: string;
  offline?: boolean;
}

const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

function world(options: { mirrored?: readonly string[]; connected?: readonly string[]; ready?: Promise<void> } = {}) {
  const trail: string[] = [];
  let starred: StarredChat[] = [];
  let groups: StarGroup[] = [];
  let made = 0;
  // the store's own normalization, so an emptied group goes as it does on disk
  const land = (next: { readonly starred: readonly StarredChat[]; readonly groups: readonly StarGroup[] }): void => {
    const normal = normalizeStarLists(next);
    starred = [...normal.starred];
    groups = [...normal.groups];
  };
  const pages: Page[] = [];
  const sent: Array<[string, PanelStar | null]> = [];
  let complete: readonly { readonly id: string }[] = [];
  const stored = new Map<string, string>();
  // by new:<panelId>: the project of a parked chat
  const parked = new Map<string, string>();
  // new:<panelId> ids panels.json keeps
  const saved = new Set<string>();
  const titles = new Map<string, string>();
  const titleReads: string[] = [];
  let titlesFail = false;
  let editsFail = false;
  let editsHeld: Promise<void> | undefined;
  const mirrored = new Set(options.mirrored ?? []);
  const connected = new Set(['local', ...(options.connected ?? [])]);
  const deps: StarServiceDeps<Page> = {
    lists: {
      ready: () => options.ready ?? Promise.resolve(),
      starred: () => starred,
      star: async (projectKey, chatId, title) => {
        trail.push(`star:${projectKey}:${chatId}:${title ?? '-'}`);
        if (starred.some((each) => each.chatId === chatId)) return true;
        if (starred.length >= MAX_STARRED_CHATS) return false;
        starred = [...starred, { projectKey, chatId, ...(title !== undefined ? { title } : {}) }];
        return true;
      },
      unstar: async (chatId) => {
        trail.push(`unstar:${chatId}`);
        const before = starred.length;
        land({ starred: starred.filter((each) => each.chatId !== chatId), groups });
        return starred.length < before;
      },
      moveStar: async (from, to) => {
        const target = to();
        trail.push(`moveStar:${from}:${target}`);
        if (from === target || !starred.some((each) => each.chatId === from)) return false;
        if (starred.some((each) => each.chatId === target)) land({ starred: starred.filter((each) => each.chatId !== from), groups });
        else starred = starred.map((each) => {
          if (each.chatId !== from) return each;
          const { title: _title, ...kept } = each;
          return { ...kept, chatId: target };
        });
        return true;
      },
      pruneStarred: async (key, kept) => {
        const pruned = (each: StarredChat): boolean => each.projectKey === key && !kept(each.chatId);
        if (!starred.some(pruned)) return false;
        land({ starred: starred.filter((each) => !pruned(each)), groups });
        return true;
      },
      groups: () => groups,
      editStarred: async (edit) => {
        trail.push(`edit:${edit.kind}`);
        await editsHeld;
        if (editsFail) throw new Error('disk full');
        const applied = applyStarredEdit({ starred, groups }, edit, () => `n${++made}`);
        if (!applied) return { saved: false };
        land(applied.next);
        return { saved: true, ...(applied.groupId !== undefined ? { groupId: applied.groupId } : {}) };
      },
      setStarTitles: async (changed) => {
        trail.push(`titles:${[...changed].map(([id, title]) => `${id}=${title}`).join(',')}`);
        if (titlesFail) throw new Error('disk full');
        starred = starred.map((each) => (changed.has(each.chatId) ? { ...each, title: changed.get(each.chatId)! } : each));
        return true;
      },
    },
    chatAuthority: (chatId) => (chatId.startsWith('ssh+') ? 'ssh+host' : 'local'),
    refusesMirrored: (authority) => {
      if (!mirrored.has(authority)) return false;
      trail.push(`toast:${authority} is not connected`);
      return true;
    },
    loadedChat: (chatId) => pages.find((page) => page.sessionId === chatId || `${NEW_CHAT_ID_PREFIX}${page.id}` === chatId),
    parkedProjectOf: (chatId) => parked.get(chatId),
    savedNewChat: (chatId) => saved.has(chatId),
    projectOf: (page) => page.projectKey,
    connected: (authority) => connected.has(authority),
    storedProjectKey: async (authority, chatId) => {
      trail.push(`stored:${authority}:${chatId}`);
      return stored.get(chatId);
    },
    titleOf: (_projectKey, chatId) => {
      titleReads.push(chatId);
      return titles.get(chatId);
    },
    missingChat: () => trail.push('toast:missing'),
    notConnected: (authority) => trail.push(`toast:${authority} is not connected`),
    info: (message) => trail.push(`toast:${message}`),
    t,
    stateChanged: () => trail.push('stateChanged'),
    log: (line) => trail.push(`log:${line}`),
    report: (label) => (err) => trail.push(`failed:${label}:${String(err)}`),
    chatPages: () => pages,
    starless: (page) => page.offline === true,
    chatIdOf: (page) => page.sessionId ?? `${NEW_CHAT_ID_PREFIX}${page.id}`,
    sendStar: (page, star) => sent.push([page.id, star]),
  };
  return {
    service: new StarService(deps),
    trail,
    starred: () => starred,
    setStarred: (stars: StarredChat[]) => {
      starred = stars;
    },
    groups: () => groups,
    setGroups: (next: StarGroup[]) => {
      groups = next;
    },
    pages,
    sent,
    stored,
    parked,
    saved,
    titles,
    titleReads,
    failTitles: () => {
      titlesFail = true;
    },
    failEdits: () => {
      editsFail = true;
    },
    // edits wait until the returned release
    holdEdits: (): (() => void) => {
      let release: () => void = () => undefined;
      editsHeld = new Promise((resolve) => (release = resolve));
      return release;
    },
    completeList: (rows: readonly string[]) => {
      complete = rows.map((id) => ({ id }));
    },
    listAll: async () => complete,
  };
}

const ids = (stars: readonly StarredChat[]): string[] => stars.map((star) => star.chatId);

describe('StarService', () => {
  it('stars a stored chat in the project its core lists it in, with the title main knows, and publishes the state', async () => {
    const w = world();
    w.stored.set('s1', 'p1');
    w.titles.set('s1', 'Fix login');
    await w.service.setStarred('s1', true);
    expect(w.starred()).toEqual([{ projectKey: 'p1', chatId: 's1', title: 'Fix login' }]);
    expect(w.trail).toEqual(['stored:local:s1', 'star:p1:s1:Fix login', 'stateChanged']);
  });

  it('resolves a loaded chat\'s project from the chat without asking core', async () => {
    const w = world();
    w.pages.push({ id: 'view1', sessionId: 's1', projectKey: 'p1' });
    await w.service.setStarred('s1', true);
    expect(w.starred()).toEqual([{ projectKey: 'p1', chatId: 's1' }]);
    expect(w.trail.some((step) => step.startsWith('stored:'))).toBe(false);
  });

  // The list is this computer's, so a host with no connection still lets a star of its chat go.
  it('unstars a chat of any project by its id, a host with no connection included, without asking a core', async () => {
    const w = world({ mirrored: ['ssh+host'] });
    w.setStarred([{ projectKey: 'ssh+host|p1', chatId: 'ssh+s1' }, { projectKey: 'p2', chatId: 's2' }]);
    await w.service.setStarred('ssh+s1', false);
    expect(ids(w.starred())).toEqual(['s2']);
    expect(w.trail).toEqual(['unstar:ssh+s1', 'stateChanged']);
  });

  it('refuses a star of a chat of an offline mirrored host with its toast, and writes nothing', async () => {
    const w = world({ mirrored: ['ssh+host'] });
    await w.service.setStarred('ssh+s1', true);
    expect(w.trail).toEqual(['toast:ssh+host is not connected']);
  });

  it('stars a new chat main lists, loaded or parked, in its project before its first message', async () => {
    const w = world();
    w.pages.push({ id: 'p1', projectKey: 'proj-a' });
    w.parked.set(`${NEW_CHAT_ID_PREFIX}p2`, 'proj-b');
    await w.service.setStarred(`${NEW_CHAT_ID_PREFIX}p1`, true);
    await w.service.setStarred(`${NEW_CHAT_ID_PREFIX}p2`, true);
    expect(w.starred()).toEqual([{ projectKey: 'proj-a', chatId: `${NEW_CHAT_ID_PREFIX}p1` }, { projectKey: 'proj-b', chatId: `${NEW_CHAT_ID_PREFIX}p2` }]);
    expect(w.trail.some((step) => step.startsWith('stored:'))).toBe(false);
  });

  it('tells the user a chat is missing for a new chat main does not list, or a chat no connected core lists', async () => {
    const w = world();
    await w.service.setStarred(`${NEW_CHAT_ID_PREFIX}gone`, true);
    await w.service.setStarred('s9', true);
    expect(w.trail).toEqual(['toast:missing', 'stored:local:s9', 'toast:missing']);
    expect(w.starred()).toEqual([]);
  });

  // a row or tab drawn before the chat's first write or a resume still names its new:<panelId> id
  it('stars and unstars the conversation a new chat holds by now for its new: id', async () => {
    const w = world();
    w.pages.push({ id: 'p3', sessionId: 's3', projectKey: 'proj-a' });
    await w.service.setStarred(`${NEW_CHAT_ID_PREFIX}p3`, true);
    expect(w.starred()).toEqual([{ projectKey: 'proj-a', chatId: 's3' }]);
    await w.service.setStarred(`${NEW_CHAT_ID_PREFIX}p3`, false);
    expect(w.starred()).toEqual([]);
    expect(w.trail).toEqual(['star:proj-a:s3:-', 'stateChanged', 'unstar:s3', 'stateChanged']);
  });

  it('moves a cleared conversation\'s star to the chat in its place, unstarring the conversation, and moves nothing again or for a chat not starred', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 'a' }, { projectKey: 'p1', chatId: 's1', title: 'Old' }, { projectKey: 'p2', chatId: 'c' }]);
    await w.service.moveCleared('s1', () => `${NEW_CHAT_ID_PREFIX}view`);
    expect(w.starred()).toEqual([{ projectKey: 'p1', chatId: 'a' }, { projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}view` }, { projectKey: 'p2', chatId: 'c' }]);
    expect(w.trail).toEqual([`moveStar:s1:${NEW_CHAT_ID_PREFIX}view`, 'stateChanged']);
    await w.service.moveCleared('s1', () => `${NEW_CHAT_ID_PREFIX}view`);
    await w.service.moveCleared('unstarred', () => `${NEW_CHAT_ID_PREFIX}other`);
    expect(w.trail.filter((step) => step === 'stateChanged')).toHaveLength(1);
    expect(ids(w.starred())).toEqual(['a', `${NEW_CHAT_ID_PREFIX}view`, 'c']);
  });

  it('unstars the conversation a clear left when the chat in its place holds its own star', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 's1' }, { projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}view` }]);
    await w.service.moveCleared('s1', () => `${NEW_CHAT_ID_PREFIX}view`);
    expect(ids(w.starred())).toEqual([`${NEW_CHAT_ID_PREFIX}view`]);
  });

  it('renames a new chat\'s star to its session at the first write, in its place, once', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 'a' }, { projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}view` }, { projectKey: 'p1', chatId: 'c' }]);
    w.service.renamed(`${NEW_CHAT_ID_PREFIX}view`, 's2');
    await expect.poll(() => ids(w.starred())).toEqual(['a', 's2', 'c']);
    w.service.renamed(`${NEW_CHAT_ID_PREFIX}view`, 's2');
    w.service.renamed(`${NEW_CHAT_ID_PREFIX}view`, `${NEW_CHAT_ID_PREFIX}view`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ids(w.starred())).toEqual(['a', 's2', 'c']);
    expect(w.trail.filter((step) => step === 'stateChanged')).toHaveLength(1);
  });

  it('unstars a chat closed for good, and publishes only when it was starred', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}view` }]);
    w.service.chatGone(`${NEW_CHAT_ID_PREFIX}view`);
    await expect.poll(() => w.starred()).toEqual([]);
    w.service.chatGone(`${NEW_CHAT_ID_PREFIX}view`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.trail).toEqual([`unstar:${NEW_CHAT_ID_PREFIX}view`, 'stateChanged', `unstar:${NEW_CHAT_ID_PREFIX}view`]);
  });

  // A host with no connection, mirrored or not, cannot say whether the chat exists.
  it('says the host is not connected, never that the chat is gone, for a chat of a host with no core to ask', async () => {
    const w = world();
    await w.service.setStarred('ssh+s9', true);
    expect(w.trail).toEqual(['toast:ssh+host is not connected']);
  });

  it('sends a page created before the lists were read its star once they are', async () => {
    let read!: () => void;
    const w = world({ ready: new Promise((resolve) => { read = resolve; }) });
    const page: Page = { id: 'view', sessionId: 's1', projectKey: 'p1' };
    w.pages.push(page);
    expect(w.service.initialStar(page)).toEqual({ starred: false });
    w.setStarred([{ projectKey: 'p1', chatId: 's1' }]);
    read();
    await expect.poll(() => w.sent).toEqual([['view', { starred: true }]]);
  });

  it('refuses a star past the bound with the notice, and still publishes the state', async () => {
    const w = world();
    w.setStarred(Array.from({ length: MAX_STARRED_CHATS }, (_, index) => ({ projectKey: `p${index % 2}`, chatId: `s${index}` })));
    w.stored.set('extra', 'p9');
    await w.service.setStarred('extra', true);
    expect(w.trail.slice(-2)).toEqual([`toast:Damocles keeps at most ${MAX_STARRED_CHATS} starred chats. Unstar one to star this chat.`, 'stateChanged']);
  });

  it('moves a star among every project\'s, answering whether it saved the move, and logs and publishes a refused edit', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 's1' }, { projectKey: 'p2', chatId: 's2' }]);
    expect(await w.service.editStarred({ kind: 'move', chatId: 's2', before: 's1', groupId: null })).toEqual({ saved: true });
    expect(ids(w.starred())).toEqual(['s2', 's1']);
    expect(await w.service.editStarred({ kind: 'move', chatId: 'gone', before: null, groupId: null })).toEqual({ saved: false });
    expect(w.trail).toEqual(['edit:move', 'stateChanged', 'edit:move', 'log:[chats] ignoring a move edit of a starred chat or group main does not hold', 'stateChanged']);
  });

  it('finds a star by its chat id', () => {
    const w = world();
    w.setStarred([{ projectKey: 'ssh+host|p1', chatId: 's1' }]);
    expect(w.service.starOf('s1')).toEqual({ projectKey: 'ssh+host|p1', chatId: 's1' });
    expect(w.service.starOf('s2')).toBeUndefined();
  });

  it('shows the stars of listed projects alone, titled as main knows them, else as saved, reading each title once', () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 'a', title: 'Saved' }, { projectKey: 'gone', chatId: 'b', title: 'Unlisted' }, { projectKey: 'p2', chatId: 'c' }, { projectKey: 'p1', chatId: 'd', title: 'Saved d' }]);
    w.titles.set('a', 'Known');
    expect(w.service.shown((key) => key !== 'gone')).toEqual([
      { projectKey: 'p1', chatId: 'a', title: 'Known' },
      { projectKey: 'p2', chatId: 'c' },
      { projectKey: 'p1', chatId: 'd', title: 'Saved d' },
    ]);
    expect(w.titleReads).toEqual(['a', 'c', 'd']);
    expect(ids(w.starred())).toEqual(['a', 'b', 'c', 'd']);
  });

  it('saves only the titles main knows that differ from the saved ones', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 'a', title: 'Same' }, { projectKey: 'p2', chatId: 'b', title: 'Old' }, { projectKey: 'p3', chatId: 'c' }]);
    w.titles.set('a', 'Same');
    w.titles.set('b', 'New');
    w.service.shown(() => true);
    await expect.poll(() => w.trail).toEqual(['titles:b=New']);
    w.service.shown(() => true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.trail).toHaveLength(1);
  });

  it('asks once to save a title whose save failed, and again only once the title changed', async () => {
    const w = world();
    w.failTitles();
    w.setStarred([{ projectKey: 'p1', chatId: 'a', title: 'Old' }]);
    w.titles.set('a', 'New');
    w.service.shown(() => true);
    w.service.shown(() => true);
    await expect.poll(() => w.trail).toEqual(['titles:a=New', 'failed:Saving the starred chats\' titles:Error: disk full']);
    w.service.shown(() => true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.trail).toHaveLength(2);
    w.titles.set('a', 'Newer');
    w.service.shown(() => true);
    await expect.poll(() => w.trail).toHaveLength(4);
    expect(w.trail[2]).toBe('titles:a=Newer');
  });

  // A complete list is the authority on a deletion: a star whose open found no chat goes only once that list lacks it.
  it('prunes a star whose chat an open found missing by the project\'s complete list', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 'a' }, { projectKey: 'p1', chatId: 'b' }]);
    w.completeList(['a', 'b']);
    w.service.prune('p1', [], w.listAll);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ids(w.starred())).toEqual(['a', 'b']);
    w.completeList(['b']);
    w.service.prune('p1', [], w.listAll);
    await expect.poll(() => ids(w.starred())).toEqual(['b']);
  });

  it('prunes only on a complete list that lacks a star of the project, and keeps a loaded chat the catalog has not listed yet', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 'kept' }, { projectKey: 'p1', chatId: 'gone' }, { projectKey: 'p1', chatId: 'loaded' }, { projectKey: 'p2', chatId: 'other' }]);
    w.pages.push({ id: 'view', sessionId: 'loaded', projectKey: 'p1' });
    let asked = 0;
    const listAll = async (): Promise<readonly { readonly id: string }[]> => {
      asked++;
      return w.listAll();
    };
    w.service.prune('p1', [{ id: 'kept' }, { id: 'gone' }, { id: 'loaded' }], listAll);
    expect(asked).toBe(0);
    w.completeList(['kept']);
    w.service.prune('p1', [{ id: 'kept' }], listAll);
    await expect.poll(() => ids(w.starred())).toEqual(['kept', 'loaded', 'other']);
    expect(asked).toBe(1);
    expect(w.trail).toEqual(['stateChanged']);
  });

  it('keeps the star of a new chat that is loaded or parked, which no complete list holds, and prunes one of a chat gone', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}loaded` }, { projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}parked` }, { projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}gone` }]);
    w.pages.push({ id: 'loaded', projectKey: 'p1' });
    w.parked.set(`${NEW_CHAT_ID_PREFIX}parked`, 'p1');
    w.completeList([]);
    w.service.prune('p1', [], w.listAll);
    await expect.poll(() => ids(w.starred())).toEqual([`${NEW_CHAT_ID_PREFIX}loaded`, `${NEW_CHAT_ID_PREFIX}parked`]);
  });

  // A launch lists a project as soon as its core is ready, before the chats it saved open again.
  it('keeps the star of a saved new chat the launch has not reopened yet', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}reopening` }, { projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}gone` }]);
    w.saved.add(`${NEW_CHAT_ID_PREFIX}reopening`);
    w.completeList([]);
    w.service.prune('p1', [], w.listAll);
    await expect.poll(() => ids(w.starred())).toEqual([`${NEW_CHAT_ID_PREFIX}reopening`]);
  });

  it('keeps the stars when a complete list for a key not open rejects, and asks again only once the catalog changed', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 'kept' }, { projectKey: 'p1', chatId: 'unlisted' }, { projectKey: 'p2', chatId: 'other' }]);
    let asked = 0;
    const unknown = async (): Promise<readonly { readonly id: string }[]> => {
      asked++;
      throw new Error('the session list is unknown: the folder is not open');
    };
    w.service.prune('p1', [{ id: 'kept' }], unknown);
    await expect.poll(() => w.trail).toEqual(['failed:Pruning the starred chats:Error: the session list is unknown: the folder is not open']);
    w.service.prune('p1', [{ id: 'kept' }], unknown);
    w.service.catalogChanged('local', 'p2');
    w.service.prune('p1', [{ id: 'kept' }], unknown);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toBe(1);
    expect(ids(w.starred())).toEqual(['kept', 'unlisted', 'other']);

    w.service.catalogChanged('local', 'p1');
    w.completeList(['kept']);
    w.service.prune('p1', [{ id: 'kept' }], w.listAll);
    await expect.poll(() => ids(w.starred())).toEqual(['kept', 'other']);
    w.service.catalogChanged('local', undefined);
  });

  it('forgets a failed prune of each project of a host whose whole catalog changed', async () => {
    const w = world({ connected: ['ssh+host'] });
    w.setStarred([{ projectKey: 'ssh+host|p1', chatId: 'a' }, { projectKey: 'ssh+host|p1', chatId: 'b' }]);
    const failing = async (): Promise<readonly { readonly id: string }[]> => {
      throw new Error('the session list is incomplete');
    };
    w.service.prune('ssh+host|p1', [{ id: 'a' }], failing);
    await expect.poll(() => w.trail).toHaveLength(1);
    w.service.catalogChanged('local', undefined);
    w.service.prune('ssh+host|p1', [{ id: 'a' }], failing);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.trail).toHaveLength(1);
    w.service.catalogChanged('ssh+host', undefined);
    w.completeList(['a']);
    w.service.prune('ssh+host|p1', [{ id: 'a' }], w.listAll);
    await expect.poll(() => ids(w.starred())).toEqual(['a']);
  });

  it('sends a page its star again once it changed, a new chat\'s included, and nothing while it is unchanged', () => {
    const w = world();
    const page: Page = { id: 'view' };
    w.pages.push(page);
    expect(w.service.initialStar(page)).toBeNull();
    page.projectKey = 'p1';
    w.service.publish();
    expect(w.sent).toEqual([['view', { starred: false }]]);
    w.service.publish();
    expect(w.sent).toHaveLength(1);
    w.setStarred([{ projectKey: 'p1', chatId: `${NEW_CHAT_ID_PREFIX}view` }]);
    w.service.publish();
    page.sessionId = 's1';
    w.service.publish();
    w.setStarred([{ projectKey: 'p1', chatId: 's1' }]);
    w.service.publish();
    page.offline = true;
    w.service.publish();
    expect(w.sent).toEqual([['view', { starred: false }], ['view', { starred: true }], ['view', { starred: false }], ['view', { starred: true }], ['view', null]]);
  });

  it('toggles a page\'s star through setStarred, a new chat\'s by its new: id, and ignores a page with none', async () => {
    const w = world();
    const page: Page = { id: 'view', sessionId: 's1', projectKey: 'p1' };
    const fresh: Page = { id: 'fresh', projectKey: 'p1' };
    w.pages.push(page, fresh);
    w.service.toggle(page);
    await expect.poll(() => ids(w.starred())).toEqual(['s1']);
    w.service.toggle(page);
    await expect.poll(() => w.starred()).toEqual([]);
    w.service.toggle(fresh);
    await expect.poll(() => ids(w.starred())).toEqual([`${NEW_CHAT_ID_PREFIX}fresh`]);
    w.service.toggle({ id: 'nowhere' });
    expect(w.trail).toContain('log:[chats] ignoring a star button of a chat that cannot be starred');
  });
});

describe('StarService groups', () => {
  // 'a@g1' is star a in group g1, of project p1 unless a project follows: 'a@g1:gone'
  const stars = (...entries: string[]): StarredChat[] => entries.map((entry) => {
    const [head, projectKey = 'p1'] = entry.split(':');
    const [chatId, groupId] = head!.split('@');
    return { projectKey, chatId: chatId!, ...(groupId ? { groupId } : {}) };
  });
  const group = (id: string, color: StarGroup['color'] = 'accent', extra: Partial<StarGroup> = {}): StarGroup => ({ id, color, collapsed: false, ...extra });
  const shape = (list: readonly StarredChat[]): string[] => list.map((star) => (star.groupId === undefined ? star.chatId : `${star.chatId}@${star.groupId}`));

  const failed = (w: { readonly trail: string[] }) => (err: unknown): void => void w.trail.push(`commit failed:${String(err)}`);

  function grouped(entries: string[], groups: StarGroup[]) {
    const w = world();
    w.setStarred(stars(...entries));
    w.setGroups(groups);
    return w;
  }

  it('creates an unnamed group of a chat in the first tone no group uses, and accent once every tone is used', async () => {
    const w = grouped(['a', 'b', 'c@g1', 'd@g2'], [group('g1', 'accent'), group('g2', 'success')]);
    expect(await w.service.editStarred({ kind: 'newGroup', chatId: 'b' })).toEqual({ saved: true, groupId: 'n1' });
    expect(shape(w.starred())).toEqual(['a', 'b@n1', 'c@g1', 'd@g2']);
    expect(w.groups().at(-1)).toEqual({ id: 'n1', color: 'warning', collapsed: false });
    expect(w.trail).toEqual(['edit:newGroup', 'stateChanged']);

    const full = grouped(['a', 'b@g1', 'c@g2', 'd@g3', 'e@g4', 'f@g5', 'g@g6', 'h@g7'], (['accent', 'success', 'warning', 'danger', 'info', 'design', 'muted'] as const).map((tone, index) => group(`g${index + 1}`, tone)));
    await full.service.editStarred({ kind: 'newGroup', chatId: 'a' });
    expect(full.groups().at(-1)?.color).toBe('accent');
  });

  it('takes a grouped chat out to just after its group for a new group, its tone free once its group emptied', async () => {
    const w = grouped(['a@g1', 'b@g1', 'c', 'd@g2'], [group('g1', 'accent'), group('g2', 'success')]);
    await w.service.editStarred({ kind: 'newGroup', chatId: 'a' });
    expect(shape(w.starred())).toEqual(['b@g1', 'a@n1', 'c', 'd@g2']);
    await w.service.editStarred({ kind: 'newGroup', chatId: 'd' });
    expect(shape(w.starred())).toEqual(['b@g1', 'a@n1', 'c', 'd@n2']);
    expect(w.groups().map((each) => `${each.id}:${each.color}`)).toEqual(['g1:accent', 'n1:warning', 'n2:success']);
  });

  // A hold to group drop
  it('makes a new group of a chat with another just after it, the other leaving its group, and refuses a chat with itself', async () => {
    const w = grouped(['a', 'b@g1', 'c', 'd'], [group('g1', 'accent')]);
    expect(await w.service.editStarred({ kind: 'newGroup', chatId: 'd', with: 'b' })).toEqual({ saved: true, groupId: 'n1' });
    expect(shape(w.starred())).toEqual(['a', 'c', 'd@n1', 'b@n1']);
    expect(w.groups()).toEqual([group('n1', 'success')]);
    await w.service.editStarred({ kind: 'newGroup', chatId: 'a', with: 'c' });
    expect(shape(w.starred())).toEqual(['a@n2', 'c@n2', 'd@n1', 'b@n1']);
    for (const edit of [{ kind: 'newGroup', chatId: 'a', with: 'a' }, { kind: 'newGroup', chatId: 'a', with: 'gone' }] as const) expect(await w.service.editStarred(edit)).toEqual({ saved: false });
  });

  it('adds a chat to a group last, expanding it, and deletes the group it left empty', async () => {
    const w = grouped(['a', 'b@g1', 'c@g1', 'd@g2', 'e'], [group('g1', 'accent', { collapsed: true }), group('g2', 'success')]);
    await w.service.editStarred({ kind: 'addToGroup', chatId: 'd', groupId: 'g1' });
    expect(shape(w.starred())).toEqual(['a', 'b@g1', 'c@g1', 'd@g1', 'e']);
    expect(w.groups()).toEqual([group('g1', 'accent')]);
    await w.service.editStarred({ kind: 'addToGroup', chatId: 'a', groupId: 'g1' });
    expect(shape(w.starred())).toEqual(['b@g1', 'c@g1', 'd@g1', 'a@g1', 'e']);
  });

  it('removes a chat from its group to just after it, and refuses a chat in none', async () => {
    const w = grouped(['a@g1', 'b@g1', 'c@g1', 'd'], [group('g1')]);
    await w.service.editStarred({ kind: 'removeFromGroup', chatId: 'a' });
    expect(shape(w.starred())).toEqual(['b@g1', 'c@g1', 'a', 'd']);
    expect(await w.service.editStarred({ kind: 'removeFromGroup', chatId: 'd' })).toEqual({ saved: false });
  });

  it('moves a tab into a group, within one, out of one, and before a whole group it does not join', async () => {
    const w = grouped(['a', 'b@g1', 'c@g1', 'd'], [group('g1')]);
    await w.service.editStarred({ kind: 'move', chatId: 'd', before: 'c', groupId: 'g1' });
    expect(shape(w.starred())).toEqual(['a', 'b@g1', 'd@g1', 'c@g1']);
    await w.service.editStarred({ kind: 'move', chatId: 'b', before: null, groupId: 'g1' });
    expect(shape(w.starred())).toEqual(['a', 'd@g1', 'c@g1', 'b@g1']);
    await w.service.editStarred({ kind: 'move', chatId: 'c', before: 'b', groupId: null });
    expect(shape(w.starred())).toEqual(['a', 'c', 'd@g1', 'b@g1']);
    await w.service.editStarred({ kind: 'move', chatId: 'a', before: null, groupId: null });
    expect(shape(w.starred())).toEqual(['c', 'd@g1', 'b@g1', 'a']);
  });

  it('moves a group as one, before a star or before the whole group that star is in, or last', async () => {
    const w = grouped(['a', 'b@g1', 'c@g1', 'd@g2', 'e@g2', 'f'], [group('g1'), group('g2', 'success')]);
    await w.service.editStarred({ kind: 'moveGroup', groupId: 'g2', before: 'a' });
    expect(shape(w.starred())).toEqual(['d@g2', 'e@g2', 'a', 'b@g1', 'c@g1', 'f']);
    await w.service.editStarred({ kind: 'moveGroup', groupId: 'g1', before: 'e' });
    expect(shape(w.starred())).toEqual(['b@g1', 'c@g1', 'd@g2', 'e@g2', 'a', 'f']);
    await w.service.editStarred({ kind: 'moveGroup', groupId: 'g1', before: null });
    expect(shape(w.starred())).toEqual(['d@g2', 'e@g2', 'a', 'f', 'b@g1', 'c@g1']);
  });

  it('ungroups, the chats staying where they are, and unstars a group with every chat in it', async () => {
    const w = grouped(['a', 'b@g1', 'c@g1', 'd@g2', 'e@g2'], [group('g1'), group('g2', 'success')]);
    await w.service.editStarred({ kind: 'ungroup', groupId: 'g1' });
    expect(shape(w.starred())).toEqual(['a', 'b', 'c', 'd@g2', 'e@g2']);
    await w.service.editStarred({ kind: 'unstarGroup', groupId: 'g2', chatIds: ['d', 'e'] });
    expect(shape(w.starred())).toEqual(['a', 'b', 'c']);
    expect(w.groups()).toEqual([]);
  });

  it('collapses and expands a group', async () => {
    const w = grouped(['a@g1'], [group('g1')]);
    await w.service.editStarred({ kind: 'setCollapsed', groupId: 'g1', collapsed: true });
    expect(w.groups()).toEqual([group('g1', 'accent', { collapsed: true })]);
  });

  it('deletes a group a prune empties', async () => {
    const w = grouped(['a@g1', 'b'], [group('g1')]);
    w.completeList(['b']);
    w.service.prune('p1', [{ id: 'b' }], w.listAll);
    await expect.poll(() => shape(w.starred())).toEqual(['b']);
    expect(w.groups()).toEqual([]);
  });

  it('publishes the open editor\'s preview of a group in place of its saved name and color, writing nothing, until the edit commits', async () => {
    const w = grouped(['a@g1', 'b@g2'], [group('g1', 'accent', { name: 'Auth' }), group('g2', 'success')]);
    w.service.previewGroup('g1', ' Release ', 'info');
    expect(w.trail).toEqual(['stateChanged']);
    expect(w.service.shownGroups(w.starred())).toEqual([group('g1', 'info', { name: 'Release' }), group('g2', 'success')]);
    w.service.previewGroup('g1', '', 'danger');
    expect(w.service.shownGroups(w.starred())[0]).toEqual(group('g1', 'danger'));
    expect(w.groups()[0]).toEqual(group('g1', 'accent', { name: 'Auth' }));
    // a preview of a group main lacks shows nothing
    w.service.previewGroup('gone', 'Ghost', 'muted');
    expect(w.service.shownGroups(w.starred())).toEqual([group('g1', 'accent', { name: 'Auth' }), group('g2', 'success')]);

    w.service.previewGroup('g1', 'Release', 'info');
    w.trail.length = 0;
    await w.service.editStarred({ kind: 'editGroup', groupId: 'g1', name: 'Release', color: 'info' });
    expect(w.trail).toEqual(['edit:editGroup', 'stateChanged']);
    expect(w.groups()[0]).toEqual(group('g1', 'info', { name: 'Release' }));
    // the preview went with the commit, so a later save shows as saved
    w.setGroups([group('g1', 'warning'), group('g2', 'success')]);
    expect(w.service.shownGroups(w.starred())[0]).toEqual(group('g1', 'warning'));
  });

  it('keeps the group as it opened for an editor dismissed with no preview of it', async () => {
    const w = grouped(['a@g1', 'b@g2'], [group('g1', 'accent', { name: 'Auth' }), group('g2', 'success')]);
    const request = { kind: 'starGroupEditor', anchor: { x: 0, y: 0, width: 10, height: 10 }, groupId: 'g1', name: 'Auth', color: 'accent' } as const;
    w.service.previewGroup('g2', 'Rel', 'info');
    expect(await w.service.editGroup(request, async () => ({ kind: 'dismissed' }), failed(w))).toEqual({ kind: 'starGroupEditor', name: 'Auth', color: 'accent' });
    expect(w.groups()).toEqual([group('g1', 'accent', { name: 'Auth' }), group('g2', 'success')]);
  });

  describe('an editor\'s request', () => {
    const request = { kind: 'starGroupEditor', anchor: { x: 0, y: 0, width: 10, height: 10 }, groupId: 'g1', name: 'Auth', color: 'accent' } as const;

    it('commits what the editor kept and drops its preview however the request ends: answered, dismissed or failed', async () => {
      const w = grouped(['a@g1'], [group('g1', 'accent', { name: 'Auth' })]);
      expect(await w.service.editGroup(request, async () => ({ kind: 'starGroupEditor', name: 'Release', color: 'success' }), failed(w))).toEqual({ kind: 'starGroupEditor', name: 'Release', color: 'success' });
      expect(w.groups()).toEqual([group('g1', 'success', { name: 'Release' })]);

      w.service.previewGroup('g1', 'Ops', 'info');
      expect(await w.service.editGroup(request, async () => ({ kind: 'dismissed' }), failed(w))).toEqual({ kind: 'starGroupEditor', name: 'Ops', color: 'info' });
      expect(w.groups()).toEqual([group('g1', 'info', { name: 'Ops' })]);

      // the overlay could not show or answer it, as when it crashed
      w.service.previewGroup('g1', 'Infra', 'danger');
      w.trail.length = 0;
      await expect(w.service.editGroup(request, async () => {
        throw new Error('overlay gone');
      }, failed(w))).rejects.toThrow('overlay gone');
      expect(w.groups()).toEqual([group('g1', 'danger', { name: 'Infra' })]);
      expect(w.service.shownGroups(w.starred())).toEqual(w.groups());
      expect(w.trail).toEqual(['edit:editGroup', 'stateChanged']);
    });

    it('answers the look it committed, trimmed, and reports a commit that fails as its own failure, dropping the preview', async () => {
      const w = grouped(['a@g1'], [group('g1', 'accent', { name: 'Auth' })]);
      expect(await w.service.editGroup(request, async () => ({ kind: 'starGroupEditor', name: ' Ops ', color: 'info' }), failed(w))).toEqual({ kind: 'starGroupEditor', name: 'Ops', color: 'info' });
      w.service.previewGroup('g1', 'Rel', 'danger');
      w.failEdits();
      w.trail.length = 0;
      expect(await w.service.editGroup(request, async () => ({ kind: 'dismissed' }), failed(w))).toEqual({ kind: 'starGroupEditor', name: 'Rel', color: 'danger' });
      expect(w.service.shownGroups(w.starred())).toEqual([group('g1', 'info', { name: 'Ops' })]);
      expect(w.trail).toEqual(['edit:editGroup', 'stateChanged', 'commit failed:Error: disk full']);
    });

    // the overlay's failure is the one requestFromShell reports, as Show Popup
    it('rejects with the overlay\'s failure when the commit fails too, which it reports apart', async () => {
      const w = grouped(['a@g1'], [group('g1', 'accent', { name: 'Auth' })]);
      w.failEdits();
      await expect(w.service.editGroup(request, async () => {
        throw new Error('overlay gone');
      }, failed(w))).rejects.toThrow('overlay gone');
      expect(w.trail).toContain('commit failed:Error: disk full');
    });

    it('shows the edit while its commit is being written, from the editor or the shell, and the saved group once it landed', async () => {
      const w = grouped(['a@g1'], [group('g1', 'accent', { name: 'Auth' })]);
      w.service.previewGroup('g1', 'Ops', 'info');
      let release = w.holdEdits();
      const editing = w.service.editGroup(request, async () => ({ kind: 'starGroupEditor', name: 'Ops', color: 'info' }), failed(w));
      await expect.poll(() => w.trail).toContain('edit:editGroup');
      expect(w.service.shownGroups(w.starred())).toEqual([group('g1', 'info', { name: 'Ops' })]);
      release();
      await editing;
      expect(w.service.shownGroups(w.starred())).toEqual([group('g1', 'info', { name: 'Ops' })]);

      w.service.previewGroup('g1', 'Rel', 'danger');
      w.trail.length = 0;
      release = w.holdEdits();
      const saving = w.service.editStarred({ kind: 'editGroup', groupId: 'g1', name: 'Rel', color: 'danger' });
      await expect.poll(() => w.trail).toContain('edit:editGroup');
      expect(w.service.shownGroups(w.starred())).toEqual([group('g1', 'danger', { name: 'Rel' })]);
      release();
      await saving;
      w.setGroups([group('g1', 'warning')]);
      expect(w.service.shownGroups(w.starred())).toEqual([group('g1', 'warning')]);
    });
  });

  it('publishes only the groups that hold a shown chat, in strip order, and keeps a hidden one on disk', () => {
    const w = grouped(['x@g1:gone', 'y@g1:gone', 'b@g2', 'c@g2:gone', 'd@g3', 'e'], [group('g1'), group('g3', 'danger', { name: 'Ops' }), group('g2', 'success', { collapsed: true })]);
    const shown = w.service.shown((key) => key !== 'gone');
    expect(shape(shown)).toEqual(['b@g2', 'd@g3', 'e']);
    expect(w.service.shownGroups(shown)).toEqual([group('g2', 'success', { collapsed: true }), group('g3', 'danger', { name: 'Ops' })]);
    // the strip counts a partly shown group by its shown chats
    expect(shown.filter((star) => star.groupId === 'g2')).toHaveLength(1);
    expect(w.groups().map((each) => each.id)).toEqual(['g1', 'g3', 'g2']);
  });
});

describe('StarService over chat-lists.json', () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  // The store commits a change only once its write landed, so a move must read the lists its earlier queued writes leave.
  it('moves a star whose star or clear move is still being written, to where the chat is when the move runs', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'star-service-'));
    const lists = new ChatListsStore(dir, () => undefined, { setAside: () => undefined, recovered: () => undefined });
    await lists.ready();
    const pages: Page[] = [{ id: 'view', projectKey: 'p1' }];
    const deps = {
      lists,
      chatAuthority: () => 'local',
      refusesMirrored: () => false,
      loadedChat: (chatId: string) => pages.find((page) => page.sessionId === chatId || `${NEW_CHAT_ID_PREFIX}${page.id}` === chatId),
      parkedProjectOf: () => undefined,
      savedNewChat: () => false,
      projectOf: (page: Page) => page.projectKey,
      connected: () => true,
      storedProjectKey: async () => undefined,
      titleOf: () => undefined,
      missingChat: () => undefined,
      notConnected: () => undefined,
      info: () => undefined,
      t,
      stateChanged: () => undefined,
      log: () => undefined,
      report: () => (err: unknown) => {
        throw err;
      },
      chatPages: () => pages,
      starless: () => false,
      chatIdOf: (page: Page) => page.sessionId ?? `${NEW_CHAT_ID_PREFIX}${page.id}`,
      sendStar: () => undefined,
    } satisfies StarServiceDeps<Page>;
    const service = new StarService(deps);

    const starring = service.setStarred(`${NEW_CHAT_ID_PREFIX}view`, true);
    pages[0]!.sessionId = 's1';
    service.renamed(`${NEW_CHAT_ID_PREFIX}view`, 's1');
    await starring;
    await lists.flush();
    expect(ids(lists.starred())).toEqual(['s1']);

    // a clear's move lands after the chat's first write in the new conversation: the star follows the chat there
    delete pages[0]!.sessionId;
    const clearing = service.moveCleared('s1', () => deps.chatIdOf(pages[0]!));
    pages[0]!.sessionId = 's2';
    service.renamed(`${NEW_CHAT_ID_PREFIX}view`, 's2');
    await clearing;
    await lists.flush();
    expect(ids(lists.starred())).toEqual(['s2']);
  });
});
