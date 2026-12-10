import { describe, expect, it } from 'vitest';
import { MAX_STARRED_CHATS, NEW_CHAT_ID_PREFIX } from '../../preload/shell-channels';
import type { PanelStar } from '../../preload/panel-channels';
import type { ProjectChatLists } from '../chat-lists-store';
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
  const starred = new Map<string, string[]>();
  const pages: Page[] = [];
  const sent: Array<[string, PanelStar | null]> = [];
  let selected: string | undefined;
  let complete: readonly { readonly id: string }[] = [];
  const stored = new Map<string, string>();
  const mirrored = new Set(options.mirrored ?? []);
  const connected = new Set(['local', ...(options.connected ?? [])]);
  const lists = (key: string): ProjectChatLists => ({ worktreeOrder: [], starred: starred.get(key) ?? [] });
  const deps: StarServiceDeps<Page> = {
    lists: {
      ready: () => options.ready ?? Promise.resolve(),
      lists,
      setStarred: async (key, chatId, star) => {
        trail.push(`setStarred:${key}:${chatId}:${String(star)}`);
        const current = starred.get(key) ?? [];
        if (star && !current.includes(chatId) && current.length >= MAX_STARRED_CHATS) return false;
        starred.set(key, star ? [...current.filter((id) => id !== chatId), chatId] : current.filter((id) => id !== chatId));
        return true;
      },
      moveStarred: async (key, chatId, toIndex) => {
        trail.push(`moveStarred:${key}:${chatId}:${toIndex}`);
        return (starred.get(key) ?? []).includes(chatId);
      },
      pruneStarred: async (key, kept) => {
        const current = starred.get(key) ?? [];
        if (current.every(kept)) return false;
        starred.set(key, current.filter(kept));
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
    selectedProjectKey: () => selected,
    connected: (authority) => connected.has(authority),
    storedProjectKey: async (authority, chatId) => {
      trail.push(`stored:${authority}:${chatId}`);
      return stored.get(chatId);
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
    starred,
    pages,
    sent,
    stored,
    select: (key: string | undefined) => {
      selected = key;
    },
    completeList: (rows: readonly string[]) => {
      complete = rows.map((id) => ({ id }));
    },
    listAll: async () => complete,
  };
}

describe('StarService', () => {
  it('stars a stored chat in the project its core lists it in, and publishes the state', async () => {
    const w = world();
    w.stored.set('s1', 'p1');
    await w.service.setStarred('s1', true);
    expect(w.starred.get('p1')).toEqual(['s1']);
    expect(w.trail).toEqual(['stored:local:s1', 'setStarred:p1:s1:true', 'stateChanged']);
  });

  it('resolves a loaded chat\'s project from the chat, and the selected project for a chat it starred, without asking core', async () => {
    const w = world();
    w.pages.push({ id: 'view1', sessionId: 's1', projectKey: 'p1' });
    await w.service.setStarred('s1', true);
    w.starred.set('p2', ['s2']);
    w.select('p2');
    await w.service.setStarred('s2', false);
    expect(w.starred.get('p2')).toEqual([]);
    expect(w.trail.some((step) => step.startsWith('stored:'))).toBe(false);
  });

  it('refuses a chat of an offline mirrored host with its toast, and writes nothing', async () => {
    const w = world({ mirrored: ['ssh+host'] });
    await w.service.setStarred('ssh+s1', true);
    w.select('ssh+host|p1');
    await w.service.moveStarred('ssh+s1', 0);
    expect(w.trail).toEqual(['toast:ssh+host is not connected', 'toast:ssh+host is not connected', 'stateChanged']);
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
    w.starred.set('p1', ['s1']);
    read();
    await expect.poll(() => w.sent).toEqual([['view', { starred: true }]]);
  });

  it('refuses a star past the bound with the notice, and still publishes the state', async () => {
    const w = world();
    w.starred.set('p1', Array.from({ length: MAX_STARRED_CHATS }, (_, index) => `s${index}`));
    w.stored.set('extra', 'p1');
    await w.service.setStarred('extra', true);
    expect(w.trail.slice(-2)).toEqual([`toast:A project keeps at most ${MAX_STARRED_CHATS} starred chats. Unstar one to star this chat.`, 'stateChanged']);
  });

  it('moves a star only among the selected project\'s, answering whether it saved the move', async () => {
    const w = world();
    expect(await w.service.moveStarred('s1', 0)).toBe(false);
    w.select('p1');
    expect(await w.service.moveStarred('s1', 0)).toBe(false);
    expect(w.trail).toEqual(['stateChanged', 'moveStarred:p1:s1:0', 'log:[chats] ignoring a move of a chat the selected project has not starred, or past its starred chats', 'stateChanged']);
  });

  it('prunes only on a complete list that lacks a star, and keeps a loaded chat the catalog has not listed yet', async () => {
    const w = world();
    w.starred.set('p1', ['kept', 'gone', 'loaded']);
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
    await expect.poll(() => w.starred.get('p1')).toEqual(['kept', 'loaded']);
    expect(asked).toBe(1);
    expect(w.trail).toEqual(['stateChanged']);
  });

  it('keeps the stars when a complete list for a key not open rejects, and asks again only once the catalog changed', async () => {
    const w = world();
    w.starred.set('p1', ['kept', 'unlisted']);
    w.starred.set('p2', ['other']);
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
    expect(w.starred.get('p1')).toEqual(['kept', 'unlisted']);

    w.service.catalogChanged('local', 'p1');
    w.completeList(['kept']);
    w.service.prune('p1', [{ id: 'kept' }], w.listAll);
    await expect.poll(() => w.starred.get('p1')).toEqual(['kept']);
    w.service.catalogChanged('local', undefined);
  });

  it('forgets a failed prune of each project of a host whose whole catalog changed', async () => {
    const w = world({ connected: ['ssh+host'] });
    w.starred.set('ssh+host|p1', ['a', 'b']);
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
    await expect.poll(() => w.starred.get('ssh+host|p1')).toEqual(['a']);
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
    w.starred.set('p1', ['s1']);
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
    await expect.poll(() => w.starred.get('p1')).toEqual(['s1']);
    w.service.toggle({ id: 'new', projectKey: 'p1' });
    expect(w.trail).toContain('log:[chats] ignoring a star button of a chat that cannot be starred');
  });
});
