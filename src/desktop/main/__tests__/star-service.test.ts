import { describe, expect, it } from 'vitest';
import { MAX_STARRED_CHATS, NEW_CHAT_ID_PREFIX } from '../../preload/shell-channels';
import type { PanelStar } from '../../preload/panel-channels';
import type { StarredChat } from '../chat-lists-store';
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
  const pages: Page[] = [];
  const sent: Array<[string, PanelStar | null]> = [];
  let complete: readonly { readonly id: string }[] = [];
  const stored = new Map<string, string>();
  const titles = new Map<string, string>();
  const titleReads: string[] = [];
  let titlesFail = false;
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
        starred = starred.filter((each) => each.chatId !== chatId);
        return starred.length < before;
      },
      moveStarred: async (chatId, toIndex) => {
        trail.push(`moveStarred:${chatId}:${toIndex}`);
        return starred.some((each) => each.chatId === chatId);
      },
      pruneStarred: async (key, kept) => {
        const pruned = (each: StarredChat): boolean => each.projectKey === key && !kept(each.chatId);
        if (!starred.some(pruned)) return false;
        starred = starred.filter((each) => !pruned(each));
        return true;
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
    loadedChat: (chatId) => pages.find((page) => page.sessionId === chatId || page.id === chatId),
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
    unwrittenChat: () => trail.push('toast:unwritten'),
    missingChat: () => trail.push('toast:missing'),
    notConnected: (authority) => trail.push(`toast:${authority} is not connected`),
    info: (message) => trail.push(`toast:${message}`),
    t,
    stateChanged: () => trail.push('stateChanged'),
    log: (line) => trail.push(`log:${line}`),
    report: (label) => (err) => trail.push(`failed:${label}:${String(err)}`),
    chatPages: () => pages,
    starless: (page) => page.offline === true,
    sessionIdOf: (page) => page.sessionId,
    sendStar: (page, star) => sent.push([page.id, star]),
  };
  return {
    service: new StarService(deps),
    trail,
    starred: () => starred,
    setStarred: (stars: StarredChat[]) => {
      starred = stars;
    },
    pages,
    sent,
    stored,
    titles,
    titleReads,
    failTitles: () => {
      titlesFail = true;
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

  it('tells the user why a new chat or a chat no connected core lists cannot be starred', async () => {
    const w = world();
    w.pages.push({ id: `${NEW_CHAT_ID_PREFIX}p1` });
    await w.service.setStarred(`${NEW_CHAT_ID_PREFIX}p1`, true);
    await w.service.setStarred(`${NEW_CHAT_ID_PREFIX}gone`, true);
    await w.service.setStarred('s9', true);
    expect(w.trail).toEqual(['toast:unwritten', 'toast:missing', 'stored:local:s9', 'toast:missing']);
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

  it('moves a star among every project\'s, answering whether it saved the move', async () => {
    const w = world();
    w.setStarred([{ projectKey: 'p1', chatId: 's1' }, { projectKey: 'p2', chatId: 's2' }]);
    expect(await w.service.moveStarred('s2', 0)).toBe(true);
    expect(await w.service.moveStarred('gone', 0)).toBe(false);
    expect(w.trail).toEqual(['moveStarred:s2:0', 'stateChanged', 'moveStarred:gone:0', 'log:[chats] ignoring a move of a chat that is not starred, or past the starred chats', 'stateChanged']);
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

  it('sends a page its star again once a session id is assigned, and nothing while it is unchanged', () => {
    const w = world();
    const page: Page = { id: 'view', projectKey: 'p1' };
    w.pages.push(page);
    expect(w.service.initialStar(page)).toBeNull();
    w.service.publish();
    expect(w.sent).toEqual([]);
    page.sessionId = 's1';
    w.service.publish();
    expect(w.sent).toEqual([['view', { starred: false }]]);
    w.service.publish();
    expect(w.sent).toHaveLength(1);
    w.setStarred([{ projectKey: 'p1', chatId: 's1' }]);
    w.service.publish();
    page.offline = true;
    w.service.publish();
    expect(w.sent).toEqual([['view', { starred: false }], ['view', { starred: true }], ['view', null]]);
  });

  it('toggles a page\'s star through setStarred, and ignores a page with none', async () => {
    const w = world();
    const page: Page = { id: 'view', sessionId: 's1', projectKey: 'p1' };
    w.pages.push(page);
    w.service.toggle(page);
    await expect.poll(() => ids(w.starred())).toEqual(['s1']);
    w.service.toggle(page);
    await expect.poll(() => w.starred()).toEqual([]);
    w.service.toggle({ id: 'new', projectKey: 'p1' });
    expect(w.trail).toContain('log:[chats] ignoring a star button of a chat that cannot be starred');
  });
});
