import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HeldDelivery, SESSION_FILE_EXISTS_FEATURE, type HeldPage } from '../held-delivery';
import { CONVERSATION_WAIT_MS, OfflineQueue, type QueuedSend } from '../offline-queue';
import { RemoteState } from '../remote-state';

const TOKEN = '6f1c2a9e-0d4b-4c1e-9a1f-1b2c3d4e5f60';
const AUTHORITY = 'ssh+h1';
const PROJECT = '/srv/app';

let userData: string;
beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-held-delivery-'));
});
afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Page extends HeldPage {
  // what reached the page's relay to core, in order
  readonly relayed: QueuedSend[];
  isDisposed: boolean;
}

// main's wiring around one remote chat page: its queue, its host's connection, its set-up on core and its timers
async function deliveryOn(features: readonly string[] = [SESSION_FILE_EXISTS_FEATURE]) {
  const state = await RemoteState.open(fs.mkdtempSync(path.join(userData, 'run-')), () => undefined);
  const queue = new OfflineQueue({ stored: state.offlineQueue(), save: (token, panel) => state.setOfflineQueue(token, panel), canSave: () => true, changed: () => undefined, newId: () => randomUUID(), report: () => undefined });
  let connected = false;
  let serving = true;
  let busy = false;
  // the relay throws on this message's text
  let refused: string | undefined;
  const setUps: Array<{ readonly resolve: () => void; readonly reject: (err: Error) => void }> = [];
  const waits: Array<{ readonly ms: number; readonly elapsed: () => void; cancelled: boolean }> = [];
  // the sessions with a file on the host, and each one main asked about
  const files = new Set<string>();
  const asked: string[] = [];
  const reported: unknown[] = [];
  const delivery = new HeldDelivery<Page>({
    queue: () => queue,
    connection: () => (connected ? { features } : undefined),
    serving: () => serving,
    busy: () => busy,
    setUp: () => new Promise((resolve, reject) => setUps.push({ resolve, reject })),
    sessionFileExists: async (_view, sessionId) => {
      asked.push(sessionId);
      return files.has(sessionId);
    },
    wait: (ms, elapsed) => {
      const wait = { ms, elapsed, cancelled: false };
      waits.push(wait);
      return () => {
        wait.cancelled = true;
      };
    },
    report: (err) => reported.push(err),
  });
  // the page's send as main's relay takes it: held in main, else on to core
  const post = (page: Page, message: QueuedSend): 'held' | 'relayed' => {
    if (delivery.holds(page) && queue.hold(page.authority, TOKEN, message, delivery.flushes.chat(page)) === 'held') return 'held';
    if (message.content === refused) throw new Error('the relay could not post it');
    page.relayed.push(message);
    return 'relayed';
  };
  const page = (): Page => {
    const created: Page = {
      panelId: randomUUID(),
      authority: AUTHORITY,
      panelToken: TOKEN,
      heldToken: TOKEN,
      offline: undefined,
      isDisposed: false,
      relayed: [],
      deliver: (message) => void post(created, message),
    };
    return created;
  };
  const core = (view: Page, type: string, message: Record<string, unknown>): void => delivery.flushes.coreMessage(view, type, JSON.stringify({ type, ...message }));
  const send = (content: string, sessionId: string | null, type: QueuedSend['type'] = 'sendMessage'): QueuedSend => ({ type, content, sessionId });
  return {
    queue, delivery, setUps, waits, files, asked, reported, post, page, core, send,
    connect: (up = true) => {
      connected = up;
    },
    serve: (up = true) => {
      serving = up;
    },
    refuse: (text: string) => {
      refused = text;
    },
    running: (runs = true) => {
      busy = runs;
    },
  };
}

const sent = (page: Page): Array<[string, unknown, string | null]> => page.relayed.map((message) => [message.type, message.content, message.sessionId]);

describe('HeldDelivery', () => {
  it('sends a page\'s messages straight to core while its host is connected and it holds none', async () => {
    const { connect, page, post, send } = await deliveryOn();
    const view = page();
    connect();
    expect(post(view, send('now', 'conv-1'))).toBe('relayed');
    expect(view.relayed).toHaveLength(1);
  });

  // a reconnect before its gain flushed, a chat reopened while connected, a core restarted under a live connection
  it('holds a page\'s send on a live connection behind held messages no flush has taken yet, and flushes them all in order', async () => {
    const { connect, page, post, send, delivery, setUps, queue } = await deliveryOn();
    const view = page();
    expect(post(view, send('typed while away', 'conv-1'))).toBe('held');
    connect();
    expect(post(view, send('typed after the reconnect', 'conv-1'))).toBe('held');
    expect(view.relayed).toEqual([]);
    delivery.flush(view);
    expect(post(view, send('typed while the chat set up', 'conv-1'))).toBe('held');
    setUps[0]!.resolve();
    await settle();
    expect(sent(view)).toEqual([
      ['sendMessage', 'typed while away', 'conv-1'],
      ['queueMessage', 'typed after the reconnect', 'conv-1'],
      ['queueMessage', 'typed while the chat set up', 'conv-1'],
    ]);
    expect(queue.waits(TOKEN)).toBe(false);
    expect(post(view, send('after the flush', 'conv-1'))).toBe('relayed');
  });

  // nothing flushes again until a reconnect or a reopen, so a message left waiting would hold every later send with it
  it('makes held messages not-sent when their chat\'s set-up fails on a live connection and core, and sends what the page types next straight to core', async () => {
    const { connect, page, post, send, delivery, setUps, reported, queue } = await deliveryOn();
    const view = page();
    post(view, send('typed while away', 'conv-1'));
    connect();
    delivery.flush(view);
    expect(post(view, send('typed while the chat set up', 'conv-1'))).toBe('held');
    setUps[0]!.reject(new Error('the chat could not be set up'));
    await settle();
    expect(reported).toHaveLength(1);
    expect(view.relayed).toEqual([]);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['typed while away', 'notSent'], ['typed while the chat set up', 'notSent']]);
    expect(delivery.flushes.holdsSends(view)).toBe(false);
    expect(post(view, send('typed after the failure', 'conv-1'))).toBe('relayed');
    expect(queue.waiting(AUTHORITY)).toEqual([]);
  });

  // a halted or restarting core and a drop each flush again once the chats reopen or the host is back
  it('keeps held messages waiting when their chat\'s set-up fails because its core is not up or its host went away, for the next flush', async () => {
    for (const gone of ['core', 'away'] as const) {
      const { connect, serve, page, post, send, delivery, setUps, reported, queue } = await deliveryOn();
      const view = page();
      post(view, send('typed while away', 'conv-1'));
      connect();
      delivery.flush(view);
      if (gone === 'core') serve(false);
      else connect(false);
      setUps[0]!.reject(new Error('the core ended'));
      await settle();
      expect(reported).toHaveLength(1);
      expect(queue.queued(TOKEN).map((message) => message.status)).toEqual(['queued']);
      connect();
      serve();
      expect(post(view, send('typed after the failure', 'conv-1'))).toBe('held');
      delivery.flush(view);
      setUps[1]!.resolve();
      await settle();
      expect(sent(view)).toEqual([['sendMessage', 'typed while away', 'conv-1'], ['queueMessage', 'typed after the failure', 'conv-1']]);
    }
  });

  // a reconnect began a new flush before the first one's set-up failed, or the core ended first and closed its requests
  it('lets a set-up failure of an earlier flush, or of one the ended core stopped, change nothing', async () => {
    for (const before of ['reconnect', 'coreEnded'] as const) {
      const { connect, page, post, send, delivery, setUps, queue } = await deliveryOn();
      const view = page();
      post(view, send('typed while away', 'conv-1'));
      connect();
      delivery.flush(view);
      if (before === 'reconnect') delivery.flush(view);
      else delivery.flushes.coreEnded(view);
      setUps[0]!.reject(new Error('the core ended'));
      await settle();
      expect(queue.queued(TOKEN).map((message) => message.status)).toEqual(['queued']);
      expect(post(view, send('typed after the failure', 'conv-1'))).toBe('held');
      if (before === 'coreEnded') delivery.flush(view);
      setUps[1]!.resolve();
      await settle();
      expect(sent(view)).toEqual([['sendMessage', 'typed while away', 'conv-1'], ['queueMessage', 'typed after the failure', 'conv-1']]);
    }
  });

  // nothing after a message the relay refused may overtake it, and what the relay took is never also not-sent
  it('makes the message the relay throws on and every one after it not-sent, keeps what went before awaiting core, and reports it', async () => {
    const { connect, refuse, page, post, send, delivery, setUps, reported, queue } = await deliveryOn();
    const view = page();
    post(view, send('first', 'conv-1'));
    post(view, send('second', 'conv-1'));
    post(view, send('third', 'conv-1'));
    connect();
    refuse('second');
    delivery.flush(view);
    setUps[0]!.resolve();
    await settle();
    expect(sent(view)).toEqual([['sendMessage', 'first', 'conv-1']]);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['second', 'notSent'], ['third', 'notSent']]);
    expect(queue.fromCore(TOKEN, { type: 'userMessage', content: 'first' })).toBe(false);
    expect(queue.awaitsVerdict(TOKEN)).toBe(false);
    expect(reported).toHaveLength(1);
    expect(post(view, send('after the failure', 'conv-1'))).toBe('relayed');
  });

  it('queues every flushed message behind the chat\'s running turn', async () => {
    const { connect, running, page, post, send, delivery, setUps } = await deliveryOn();
    const view = page();
    post(view, send('one', 'conv-1'));
    connect();
    running();
    delivery.flush(view);
    setUps[0]!.resolve();
    await settle();
    expect(sent(view).map(([type]) => type)).toEqual(['queueMessage']);
  });

  // the daemon restarted while the host was away: the reopened chat is a new panel under a new session
  it('asks a host that answers chats.sessionFileExists about the conversation a new chat\'s messages named, and sends them to the reopened chat only once it has no file', async () => {
    for (const stored of [false, true]) {
      const { connect, page, post, send, delivery, setUps, files, asked, core, queue } = await deliveryOn();
      const typedIn = page();
      core(typedIn, 'workspaceFolderUpdate', { folders: [], panelFolderKey: PROJECT, defaultFolderKey: PROJECT });
      core(typedIn, 'sessionStarted', { sessionId: 'old-core-new-chat', stored: false });
      post(typedIn, send('first', 'old-core-new-chat'));
      post(typedIn, send('second', 'old-core-new-chat', 'queueMessage'));
      if (stored) files.add('old-core-new-chat');

      const reopened = page();
      connect();
      delivery.flush(reopened);
      setUps[0]!.resolve();
      await settle();
      core(reopened, 'workspaceFolderUpdate', { folders: [], panelFolderKey: PROJECT, defaultFolderKey: PROJECT });
      core(reopened, 'sessionStarted', { sessionId: 'reopened', stored: false });
      await settle();
      expect(asked).toEqual(['old-core-new-chat']);
      const target = stored ? 'old-core-new-chat' : 'reopened';
      expect(sent(reopened)).toEqual([['sendMessage', 'first', target], ['queueMessage', 'second', target]]);
      queue.forget(TOKEN);
    }
  });

  it('asks nothing of a host from before chats.sessionFileExists, so what a new chat held goes as typed and core refuses it as moved', async () => {
    const { connect, page, post, send, delivery, setUps, asked, core } = await deliveryOn([]);
    const typedIn = page();
    core(typedIn, 'workspaceFolderUpdate', { folders: [], panelFolderKey: PROJECT, defaultFolderKey: PROJECT });
    core(typedIn, 'sessionStarted', { sessionId: 'old-core-new-chat', stored: false });
    post(typedIn, send('first', 'old-core-new-chat'));
    const reopened = page();
    connect();
    delivery.flush(reopened);
    setUps[0]!.resolve();
    await settle();
    core(reopened, 'workspaceFolderUpdate', { folders: [], panelFolderKey: PROJECT, defaultFolderKey: PROJECT });
    core(reopened, 'sessionStarted', { sessionId: 'reopened', stored: false });
    await settle();
    expect(asked).toEqual([]);
    expect(sent(reopened)).toEqual([['sendMessage', 'first', 'old-core-new-chat']]);
  });

  // past CONVERSATION_WAIT_MS no chat main saw start could take a message typed in a new chat
  it('holds the page\'s sends while the flush waits for its session, and past the bound makes every message typed in a new chat not-sent', async () => {
    const { connect, page, post, send, delivery, setUps, waits, core, queue } = await deliveryOn();
    const view = page();
    core(view, 'workspaceFolderUpdate', { folders: [], panelFolderKey: PROJECT, defaultFolderKey: PROJECT });
    core(view, 'sessionStarted', { sessionId: 'old-core-new-chat', stored: false });
    post(view, send('typed while away', 'old-core-new-chat'));
    connect();
    delivery.flushes.coreEnded(view);
    delivery.flush(view);
    setUps[0]!.resolve();
    await settle();
    expect(waits.map((wait) => wait.ms)).toEqual([CONVERSATION_WAIT_MS]);
    expect(post(view, send('typed while it waited', null))).toBe('held');
    waits[0]!.elapsed();
    expect(view.relayed).toEqual([]);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['typed while away', 'notSent'], ['typed while it waited', 'notSent']]);
    expect(post(view, send('after the bound', null))).toBe('relayed');
  });

  it('hands nothing to a page that closed, or whose host went away, before its chat was set up, and keeps its messages waiting', async () => {
    for (const gone of ['closed', 'away'] as const) {
      const { connect, page, post, send, delivery, setUps, queue } = await deliveryOn();
      const view = page();
      post(view, send('typed while away', 'conv-1'));
      connect();
      delivery.flush(view);
      if (gone === 'closed') view.isDisposed = true;
      else connect(false);
      setUps[0]!.resolve();
      await settle();
      expect(view.relayed).toEqual([]);
      expect(queue.waiting(AUTHORITY)).toEqual([TOKEN]);
      expect(delivery.flushes.holdsSends(view)).toBe(false);
      queue.forget(TOKEN);
    }
  });

  it('never holds a local chat\'s or a mirrored transcript\'s messages', async () => {
    const { page, delivery } = await deliveryOn();
    expect(delivery.holds({ ...page(), authority: 'local' })).toBe(false);
    expect(delivery.holds({ ...page(), offline: { hostId: 'h1', hostName: 'prod-1' } })).toBe(false);
    expect(delivery.holds(page())).toBe(true);
  });
});
