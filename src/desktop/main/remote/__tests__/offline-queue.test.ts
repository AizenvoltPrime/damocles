import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONVERSATION_WAIT_MS, HeldFlushes, MAX_HELD_BYTES, MAX_HELD_PER_PANEL, OfflineQueue, shownChatAfter, VERDICT_WAIT_MS, type QueuedSend, type ShownChat } from '../offline-queue';
import { REMOTE_STATE_FILE, RemoteState } from '../remote-state';
import { REMOTE_CHAT_USER_SETTING_MESSAGES, VOICE_VIEW_MESSAGES } from '../../../../shared/remote-user';

const TOKEN = '6f1c2a9e-0d4b-4c1e-9a1f-1b2c3d4e5f60';
const OTHER_PAGE = '1a2b3c4d-0d4b-4c1e-9a1f-1b2c3d4e5f60';
const AUTHORITY = 'ssh+h1';
// core's keys of a project folder and of a chat worktree's working folder
const PROJECT = '/srv/app';
const WORKTREE = '/home/dev/.damocles/worktrees/a1b2c3d4/app';

// what main read of a page: where its chat works, and the conversation it shows
const shown = (folderKey: string, sessionId?: string, stored = false, more: Pick<ShownChat, 'worktree' | 'design' | 'attach'> = {}): ShownChat =>
  ({ folderKey, ...(sessionId !== undefined ? { conversation: { sessionId, stored } } : {}), ...more });

let userData: string;

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-offline-queue-'));
});

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

async function queueOn(state: RemoteState) {
  const changed: string[] = [];
  const failures: unknown[] = [];
  const queue = new OfflineQueue({
    stored: state.offlineQueue(),
    save: (token, panel) => state.setOfflineQueue(token, panel),
    canSave: () => state.unreadable() === undefined,
    changed: (token) => changed.push(token),
    newId: () => randomUUID(),
    report: (err) => failures.push(err),
  });
  return { queue, changed, failures };
}

const flushAll = (queue: OfflineQueue, busy = false): QueuedSend[] => {
  const sent: QueuedSend[] = [];
  queue.flush(TOKEN, busy, (message) => sent.push(message));
  return sent;
};

describe('OfflineQueue', () => {
  it('holds the page\'s sends and queued messages in order, each naming the conversation the page showed', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue, changed } = await queueOn(state);
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'conv-1' })).toBe('held');
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: [{ type: 'text', text: 'second' }], sessionId: 'conv-1' })).toBe('held');
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'cancelSession' })).toBe('ignored');
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['first', 'queued'], ['second', 'queued']]);
    expect(changed).toEqual([TOKEN, TOKEN]);
    expect(queue.waiting(AUTHORITY)).toEqual([TOKEN]);

    const sent = flushAll(queue);
    expect(sent).toEqual([
      { type: 'sendMessage', content: 'first', sessionId: 'conv-1' },
      { type: 'queueMessage', content: [{ type: 'text', text: 'second' }], sessionId: 'conv-1' },
    ]);
    expect(queue.queued(TOKEN)).toEqual([]);
    expect(queue.waiting(AUTHORITY)).toEqual([]);
  });

  it('queues every flushed message behind a turn that still runs', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'a', sessionId: 'conv-1' });
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'b', sessionId: 'conv-1' });
    expect(flushAll(queue, true).map((message) => message.type)).toEqual(['queueMessage', 'queueMessage']);
  });

  it('makes the message whose send throws and every one after it not-sent, keeps the ones before awaiting core, and throws on', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    for (const text of ['a', 'b', 'c']) queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: text, sessionId: 'conv-1' });
    const sent: unknown[] = [];
    const refused = new Error('the relay could not post it');
    expect(() => queue.flush(TOKEN, false, (message) => {
      if (message.content === 'b') throw refused;
      sent.push(message.content);
    })).toThrow(refused);
    expect(sent).toEqual(['a']);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['b', 'notSent'], ['c', 'notSent']]);
    expect(queue.fromCore(TOKEN, { type: 'promptReturned', content: [{ type: 'text', text: 'b' }], reason: 'conversationChanged' })).toBe(false);
    expect(queue.fromCore(TOKEN, { type: 'userMessage', content: 'a' })).toBe(false);
    expect(queue.awaitsVerdict(TOKEN)).toBe(false);
    await state.flush();
    const relaunched = await queueOn(await RemoteState.open(userData, () => undefined));
    expect(relaunched.queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['b', 'notSent'], ['c', 'notSent']]);
  });

  // a flush whose chat could not be set up while its host stayed connected: nothing would flush them before a reconnect
  it('makes every waiting message not-sent, text and images kept, when the page\'s flush failed', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue, changed } = await queueOn(state);
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'a', sessionId: 'conv-1' });
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: [{ type: 'text', text: 'b' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } }], sessionId: null }, shown(PROJECT, 'new', false, { attach: {} }));
    changed.length = 0;
    queue.flushFailed(TOKEN);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.imageCount, message.status])).toEqual([['a', 0, 'notSent'], ['b', 1, 'notSent']]);
    expect(changed).toEqual([TOKEN]);
    expect(queue.waits(TOKEN)).toBe(false);
    expect(queue.waiting(AUTHORITY)).toEqual([]);
    queue.flushFailed(TOKEN);
    expect(changed).toEqual([TOKEN]);
    await state.flush();
    const relaunched = await queueOn(await RemoteState.open(userData, () => undefined));
    expect(relaunched.queue.queued(TOKEN).map((message) => message.status)).toEqual(['notSent', 'notSent']);
  });

  it('keeps held messages in remote-state.json across a relaunch, without the page\'s other fields', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    queue.hold(AUTHORITY, TOKEN, {
      type: 'sendMessage',
      content: [{ type: 'text', text: 'deploy it' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' }, apiKey: 'sk-leak' }],
      sessionId: 'conv-1',
      includeIdeContext: true,
      terminalAttachmentIds: ['att-1'],
      apiKey: 'sk-secret',
    });
    await state.flush();
    const text = fs.readFileSync(path.join(userData, REMOTE_STATE_FILE), 'utf8');
    expect(text).not.toContain('sk-');
    expect(text).not.toContain('att-1');
    expect(text).not.toContain('includeIdeContext');
    const persisted = (JSON.parse(text) as { offlineQueue: Record<string, { authority: string; entries: Array<Record<string, unknown>> }> }).offlineQueue[TOKEN]!;
    expect(persisted.authority).toBe(AUTHORITY);
    expect(Object.keys(persisted.entries[0]!).sort()).toEqual(['content', 'conversationId', 'id', 'status']);

    const relaunched = await queueOn(await RemoteState.open(userData, () => undefined));
    expect(relaunched.queue.queued(TOKEN)).toEqual([{ id: persisted.entries[0]!['id'], text: 'deploy it', imageCount: 1, status: 'queued' }]);
    expect(relaunched.queue.waiting(AUTHORITY)).toEqual([TOKEN]);
  });

  it('Cancel removes one waiting message and the file follows; Discard does not touch a waiting one', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'keep', sessionId: 'conv-1' });
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'drop', sessionId: 'conv-1' });
    const [, dropped] = queue.queued(TOKEN);
    expect(queue.remove(TOKEN, dropped!.id, 'notSent')).toBe(false);
    expect(queue.remove(TOKEN, dropped!.id, 'queued')).toBe(true);
    expect(queue.remove(TOKEN, dropped!.id, 'queued')).toBe(false);
    await state.flush();
    const relaunched = await queueOn(await RemoteState.open(userData, () => undefined));
    expect(relaunched.queue.queued(TOKEN).map((message) => message.text)).toEqual(['keep']);
    expect(flushAll(relaunched.queue).map((message) => message.content)).toEqual(['keep']);
  });

  it('turns a flushed message core returned as conversationChanged into a not-sent chip that never sends again', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'conv-1' });
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'second', sessionId: 'conv-1' });
    flushAll(queue);
    expect(queue.awaitsVerdict(TOKEN)).toBe(true);
    // core accepted the first and returned the second: the chat had moved to another conversation
    expect(queue.fromCore(TOKEN, { type: 'userMessage', content: 'first', correlationId: 'c', promptIndex: 0 })).toBe(false);
    expect(queue.fromCore(TOKEN, { type: 'promptReturned', content: [{ type: 'text', text: 'second' }], reason: 'conversationChanged' })).toBe(true);
    expect(queue.awaitsVerdict(TOKEN)).toBe(false);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['second', 'notSent']]);
    expect(queue.waiting(AUTHORITY)).toEqual([]);
    expect(flushAll(queue)).toEqual([]);
    // once no flushed message awaits a verdict, a return of the same text is the page's own later send, the page's to show
    expect(queue.fromCore(TOKEN, { type: 'promptReturned', content: [{ type: 'text', text: 'second' }], reason: 'conversationChanged' })).toBe(false);

    const [notSent] = queue.queued(TOKEN);
    expect(queue.remove(TOKEN, notSent!.id, 'queued')).toBe(false);
    expect(queue.remove(TOKEN, notSent!.id, 'notSent')).toBe(true);
    expect(queue.queued(TOKEN)).toEqual([]);
  });

  it('hands the page any other return of a flushed message, and still reads verdicts after a resume', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'one', sessionId: 'conv-1' });
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'two', sessionId: 'conv-1' });
    flushAll(queue);
    expect(queue.fromCore(TOKEN, { type: 'promptReturned', content: [{ type: 'text', text: 'one' }], reason: 'worktreeFinishing' })).toBe(false);
    queue.hostLost(AUTHORITY);
    queue.hostResumed(AUTHORITY);
    expect(queue.awaitsVerdict(TOKEN)).toBe(true);
    expect(queue.fromCore(TOKEN, { type: 'promptReturned', content: [{ type: 'text', text: 'two' }], reason: 'conversationChanged' })).toBe(true);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['two', 'notSent']]);
  });

  // the daemon refusing the resume (a restart, past the grace) drops what the old connection still carried
  it('turns flushed messages core never answered into not-sent chips when their connection ends without resuming', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue, changed } = await queueOn(state);
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'answered', sessionId: 'conv-1' });
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'unanswered', sessionId: 'conv-1' });
    flushAll(queue);
    queue.fromCore(TOKEN, { type: 'userMessage', content: 'answered', correlationId: 'c', promptIndex: 0 });
    queue.hostLost(AUTHORITY);
    changed.length = 0;
    queue.connectionEnded(AUTHORITY);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['unanswered', 'notSent']]);
    expect(changed).toEqual([TOKEN]);
    expect(queue.awaitsVerdict(TOKEN)).toBe(false);
    expect(flushAll(queue)).toEqual([]);
    await state.flush();
    expect((await queueOn(await RemoteState.open(userData, () => undefined))).queue.queued(TOKEN).map((message) => message.status)).toEqual(['notSent']);
  });

  it('matches a verdict to the oldest flushed message of its text, and lets go of one core answered in a way it does not read', async () => {
    let now = 1_000;
    const state = await RemoteState.open(userData, () => undefined);
    const queue = new OfflineQueue({ stored: state.offlineQueue(), save: (token, panel) => state.setOfflineQueue(token, panel), canSave: () => state.unreadable() === undefined, changed: () => undefined, newId: () => randomUUID(), report: () => undefined, now: () => now });
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'yes', sessionId: 'conv-1' });
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'yes', sessionId: 'conv-2' });
    const [first] = queue.queued(TOKEN);
    flushAll(queue);
    expect(queue.fromCore(TOKEN, { type: 'promptReturned', content: [{ type: 'text', text: 'yes' }], reason: 'conversationChanged' })).toBe(true);
    expect(queue.queued(TOKEN).map((message) => message.id)).toEqual([first!.id]);
    // the second got an answer this queue does not read; while the host stayed connected it is settled after the bound
    now += VERDICT_WAIT_MS;
    expect(queue.awaitsVerdict(TOKEN)).toBe(false);
    queue.connectionEnded(AUTHORITY);
    expect(queue.queued(TOKEN)).toHaveLength(1);
  });

  it('passes on core text that is not JSON instead of throwing in the relay, still awaiting its verdicts', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'deploy', sessionId: 'conv-1' });
    flushAll(queue);
    expect(queue.fromCoreText(TOKEN, '{"type":"promptReturned",')).toBe(false);
    expect(queue.fromCoreText(TOKEN, JSON.stringify({ type: 'promptReturned', content: [{ type: 'text', text: 'deploy' }], reason: 'conversationChanged' }))).toBe(true);
  });

  it('never lets the bound run out on a flushed message while its connection is dropped', async () => {
    let now = 1_000;
    const state = await RemoteState.open(userData, () => undefined);
    const queue = new OfflineQueue({ stored: state.offlineQueue(), save: (token, panel) => state.setOfflineQueue(token, panel), canSave: () => state.unreadable() === undefined, changed: () => undefined, newId: () => randomUUID(), report: () => undefined, now: () => now });
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'deploy', sessionId: 'conv-1' });
    flushAll(queue);
    queue.hostLost(AUTHORITY);
    now += 10 * VERDICT_WAIT_MS;
    expect(queue.awaitsVerdict(TOKEN)).toBe(true);
    queue.connectionEnded(AUTHORITY);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['deploy', 'notSent']]);
  });

  // the daemon restarted while the host was away: the chat reopens as a new chat on a new core, under a new session id
  it('sends what a new chat held to the chat that reopens it in the same place once the host confirms the conversation it was typed in has no file, each held message behind the first', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    const typedIn = shown(PROJECT, 'old-core-new-chat');
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'old-core-new-chat' }, typedIn);
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'second', sessionId: 'old-core-new-chat' }, typedIn);
    expect(queue.awaitsConversation(TOKEN)).toBe(true);
    await state.flush();

    const relaunched = (await queueOn(await RemoteState.open(userData, () => undefined))).queue;
    const reopened = shown(PROJECT, 'reopened');
    expect(relaunched.redirectable(TOKEN, reopened)).toEqual(['old-core-new-chat']);
    const sent: QueuedSend[] = [];
    relaunched.flush(TOKEN, false, (message) => sent.push(message), reopened, new Set(['old-core-new-chat']));
    expect(sent.map((message) => [message.content, message.sessionId])).toEqual([['first', 'reopened'], ['second', 'reopened']]);
  });

  // a drop hid the announcement of the new chat's first save: the conversation it was typed in may be stored on the host
  it('names what a new chat held as it was typed while the host has not confirmed the conversation it was typed in has no file, so core refuses it as moved', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    const typedIn = shown(PROJECT, 'old-core-new-chat');
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'old-core-new-chat' }, typedIn);
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'second', sessionId: 'old-core-new-chat' }, typedIn);
    const sent: QueuedSend[] = [];
    queue.flush(TOKEN, false, (message) => sent.push(message), shown(PROJECT, 'reopened'), new Set(['another-conversation']));
    expect(sent.map((message) => [message.content, message.sessionId])).toEqual([['first', 'old-core-new-chat'], ['second', 'old-core-new-chat']]);
  });

  // one naming no conversation identifies the chat it was typed in only by the core attach main read that chat over
  it('sends a message a new chat held naming no conversation only to the chat it shows over the attach it was typed over, else makes it not-sent', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    const attach = {};
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'same attach', sessionId: null }, shown(PROJECT, undefined, false, { attach }));
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'ended attach', sessionId: null }, shown(PROJECT, undefined, false, { attach: {} }));
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'no attach', sessionId: null }, shown(PROJECT));
    expect(queue.redirectable(TOKEN, shown(PROJECT, 'reopened', false, { attach }))).toEqual([]);
    const sent: QueuedSend[] = [];
    queue.flush(TOKEN, false, (message) => sent.push(message), shown(PROJECT, 'reopened', false, { attach }));
    expect(sent.map((message) => [message.content, message.sessionId])).toEqual([['same attach', 'reopened']]);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['ended attach', 'notSent'], ['no attach', 'notSent']]);

    // the attach is not kept across a relaunch
    queue.hold(AUTHORITY, OTHER_PAGE, { type: 'sendMessage', content: 'before the relaunch', sessionId: null }, shown(PROJECT, undefined, false, { attach }));
    await state.flush();
    const relaunched = (await queueOn(await RemoteState.open(userData, () => undefined))).queue;
    relaunched.flush(OTHER_PAGE, false, (message) => sent.push(message), shown(PROJECT, 'reopened', false, { attach }));
    expect(sent).toHaveLength(1);
    expect(relaunched.queued(OTHER_PAGE).map((message) => [message.text, message.status])).toEqual([['before the relaunch', 'notSent']]);
  });

  it('names what a new chat held as it was typed once the chat that reopens it holds a stored conversation, so core refuses it as moved', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    const attach = {};
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'old-core-new-chat' }, shown(PROJECT, 'old-core-new-chat'));
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'second', sessionId: null }, shown(PROJECT, undefined, false, { attach }));
    const stored = shown(PROJECT, 'conv-9', true, { attach });
    expect(queue.redirectable(TOKEN, stored)).toEqual([]);
    const sent: QueuedSend[] = [];
    queue.flush(TOKEN, false, (message) => sent.push(message), stored, new Set(['old-core-new-chat']));
    expect(sent.map((message) => message.sessionId)).toEqual(['old-core-new-chat', null]);
  });

  // a new worktree chat whose daemon restarted reopened in its project: what it held would edit the main checkout (D62)
  it('never sends what a new chat held to a chat that reopens it in another folder: one naming its session goes as typed, so core refuses it as moved, and main refuses one naming none', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'refactor the auth module', sessionId: 'old-core-new-chat' }, shown(WORKTREE, 'old-core-new-chat', false, { worktree: 'worktree' }));
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'and its tests', sessionId: null }, shown(WORKTREE, undefined, false, { worktree: 'worktree' }));
    expect(queue.redirectable(TOKEN, shown(PROJECT, 'reopened'))).toEqual([]);
    const sent: QueuedSend[] = [];
    queue.flush(TOKEN, false, (message) => sent.push(message), shown(PROJECT, 'reopened'), new Set(['old-core-new-chat']));
    expect(sent).toEqual([{ type: 'sendMessage', content: 'refactor the auth module', sessionId: 'old-core-new-chat' }]);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['and its tests', 'notSent']]);
    expect(queue.awaitsVerdict(TOKEN)).toBe(true);
    await state.flush();
    const relaunched = (await queueOn(await RemoteState.open(userData, () => undefined))).queue;
    expect(relaunched.queued(TOKEN).map((message) => message.status)).toEqual(['notSent']);
    expect(flushAll(relaunched)).toEqual([]);
  });

  // a new design chat reopens as a plain chat, which may write where a design chat may not
  it('never sends what a new design chat or a chat holding a worktree opt-in held to a plain chat in the same folder', async () => {
    for (const typedIn of [{ design: true as const }, { worktree: 'optIn' as const }]) {
      const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
      queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'old-core-new-chat' }, shown(PROJECT, 'old-core-new-chat', false, typedIn));
      queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'second', sessionId: null }, shown(PROJECT, undefined, false, typedIn));
      const sent: QueuedSend[] = [];
      queue.flush(TOKEN, false, (message) => sent.push(message), shown(PROJECT, 'reopened'), new Set(['old-core-new-chat']));
      expect(sent.map((message) => [message.content, message.sessionId])).toEqual([['first', 'old-core-new-chat']]);
      expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['second', 'notSent']]);
      queue.forget(TOKEN);
    }
  });

  // a resume on the same core: the page shows the chat it was typed in, design role and opt-in included
  it('sends what a new chat held to the chat it shows in the same place and role', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    const attach = {};
    const design = shown(PROJECT, 'design-chat', false, { design: true, attach });
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: null }, shown(PROJECT, undefined, false, { design: true, attach }));
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'second', sessionId: 'design-chat' }, design);
    const sent: QueuedSend[] = [];
    queue.flush(TOKEN, false, (message) => sent.push(message), design);
    expect(sent.map((message) => message.sessionId)).toEqual(['design-chat', 'design-chat']);
  });

  // remote-state.json from an app that kept no place, or a page whose folder main had not heard
  it('sends a message a new chat held where main never read its place only as typed, and refuses one that named no conversation', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'old-core-new-chat' }, { conversation: { sessionId: 'old-core-new-chat', stored: false } });
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'second', sessionId: null });
    const sent: QueuedSend[] = [];
    queue.flush(TOKEN, false, (message) => sent.push(message), shown(PROJECT, 'reopened'));
    expect(sent.map((message) => [message.content, message.sessionId])).toEqual([['first', 'old-core-new-chat']]);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['second', 'notSent']]);
  });

  // a resume after a drop that hid the announcement of the new chat's first write: the chat still shows that conversation
  it('sends what a new chat held to its own conversation once that one is stored', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'next', sessionId: 'conv-1' }, shown(PROJECT, 'conv-1'));
    const sent: QueuedSend[] = [];
    queue.flush(TOKEN, false, (message) => sent.push(message), shown(PROJECT, 'conv-1', true));
    expect(sent.map((message) => message.sessionId)).toEqual(['conv-1']);
  });

  it('keeps a message typed in a stored conversation naming it whatever the chat shows at the flush, keeping no place for it', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'stored', sessionId: 'conv-1' }, shown(PROJECT, 'conv-1', true));
    // a page whose conversation main has not heard yet names what it names
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'unheard', sessionId: 'conv-1' }, undefined);
    queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'other', sessionId: 'conv-1' }, shown(PROJECT, 'conv-2'));
    expect(queue.awaitsConversation(TOKEN)).toBe(false);
    await state.flush();
    const persisted = JSON.parse(fs.readFileSync(path.join(userData, REMOTE_STATE_FILE), 'utf8')) as { offlineQueue: Record<string, { entries: Array<Record<string, unknown>> }> };
    for (const entry of persisted.offlineQueue[TOKEN]!.entries) expect(Object.keys(entry).sort()).toEqual(['content', 'conversationId', 'id', 'status']);
    const sent: QueuedSend[] = [];
    queue.flush(TOKEN, false, (message) => sent.push(message), shown(WORKTREE, 'reopened'));
    expect(sent.map((message) => message.sessionId)).toEqual(['conv-1', 'conv-1', 'conv-1']);
  });

  it('keeps where a new chat\'s held message was typed in remote-state.json beside unstored, and drops a malformed place with the message kept', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'old-core-new-chat' }, shown(WORKTREE, 'old-core-new-chat', false, { design: true, worktree: 'worktree' }));
    await state.flush();
    const file = path.join(userData, REMOTE_STATE_FILE);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8')) as { offlineQueue: Record<string, { entries: Array<Record<string, unknown>> }> };
    const [entry] = persisted.offlineQueue[TOKEN]!.entries;
    expect(entry).toMatchObject({ conversationId: 'old-core-new-chat', unstored: true, place: { folderKey: WORKTREE, design: true } });
    expect(Object.keys(entry!['place'] as object).sort()).toEqual(['design', 'folderKey']);

    entry!['place'] = { folderKey: 42, design: true };
    fs.writeFileSync(file, JSON.stringify(persisted));
    const relaunched = (await RemoteState.open(userData, () => undefined)).offlineQueue().get(TOKEN)!.entries;
    expect(relaunched.map((held) => [held.conversationId, held.unstored, held.place])).toEqual([['old-core-new-chat', true, undefined]]);
  });

  it('reads where a page\'s chat works and the conversation it shows from the core messages relayed to it, and nothing else', () => {
    let chat: ShownChat | undefined;
    const post = (type: string, message: Record<string, unknown>): ShownChat | undefined => (chat = shownChatAfter(chat, type, JSON.stringify({ type, ...message })));
    expect(post('workspaceFolderUpdate', { folders: [], panelFolderKey: PROJECT, defaultFolderKey: PROJECT })).toEqual({ folderKey: PROJECT });
    expect(post('sessionStarted', { sessionId: 'conv-1', stored: false })).toEqual({ folderKey: PROJECT, conversation: { sessionId: 'conv-1', stored: false } });
    // a replay that failed names a stored conversation without saying so
    expect(post('sessionStarted', { sessionId: 'conv-1' })?.conversation).toEqual({ sessionId: 'conv-1', stored: true });
    expect(post('worktreeState', { phase: 'pending', place: 'project', canHandOff: false })?.worktree).toBe('optIn');
    expect(post('worktreeState', { phase: 'none', place: 'project', canHandOff: true })?.worktree).toBeUndefined();
    expect(post('worktreeState', { phase: 'ready', place: 'worktree', canHandOff: false })?.worktree).toBe('worktree');
    expect(post('noWorktreeState', {})?.worktree).toBeUndefined();
    expect(post('designState', { design: { phase: 'brief' }, link: null })?.design).toBe(true);
    expect(post('designState', { design: null, link: null })?.design).toBeUndefined();
    const before = chat;
    expect(shownChatAfter(before, 'streamDelta', JSON.stringify({ type: 'streamDelta', text: 'x' }))).toBe(before);
    expect(shownChatAfter(before, 'sessionStarted', JSON.stringify({ type: 'sessionStarted', sessionId: '' }))).toBe(before);
    expect(shownChatAfter(before, 'sessionStarted', JSON.stringify({ type: 'resumeAccepted', sessionId: 'conv-2' }))).toBe(before);
    expect(shownChatAfter(before, 'sessionStarted', '{"type":"sessionStarted",')).toBe(before);
  });

  it('refuses a send past a page\'s count or the bytes every page holds, holding nothing', async () => {
    const { queue, changed } = await queueOn(await RemoteState.open(userData, () => undefined));
    for (let index = 0; index < MAX_HELD_PER_PANEL; index++) expect(queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: `m${index}`, sessionId: null })).toBe('held');
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'one more', sessionId: null })).toBe('tooMany');
    expect(queue.queued(TOKEN)).toHaveLength(MAX_HELD_PER_PANEL);
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(MAX_HELD_BYTES) } };
    changed.length = 0;
    expect(queue.hold(AUTHORITY, OTHER_PAGE, { type: 'sendMessage', content: [image], sessionId: null })).toBe('tooLarge');
    expect(queue.queued(OTHER_PAGE)).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('holds nothing for a page whose token remote-state.json could not keep, so memory and the file never disagree', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue, failures, changed } = await queueOn(state);
    expect(queue.hold(AUTHORITY, '../not a token', { type: 'sendMessage', content: 'hi', sessionId: null })).toBe('ignored');
    expect(queue.queued('../not a token')).toEqual([]);
    expect(changed).toEqual([]);
    await expect(state.setOfflineQueue('../not a token', undefined)).rejects.toThrow('panel token');
    expect(failures).toEqual([]);
  });

  it('holds nothing while remote-state.json takes no writes, so no held message lives in memory alone', async () => {
    fs.writeFileSync(path.join(userData, REMOTE_STATE_FILE), '{ "version": 1, "authorities": ');
    const state = await RemoteState.open(userData, () => undefined);
    const { queue, changed, failures } = await queueOn(state);
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'hi', sessionId: null })).toBe('unsaved');
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'cancelSession' })).toBe('ignored');
    expect(queue.queued(TOKEN)).toEqual([]);
    expect(changed).toEqual([]);
    expect(failures).toEqual([]);
  });

  it('lets go of a forgotten host\'s pages, chips and awaited verdicts included', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'sent', sessionId: 'conv-1' });
    flushAll(queue);
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'waiting', sessionId: null });
    queue.hold('ssh+h2', OTHER_PAGE, { type: 'sendMessage', content: 'other host', sessionId: null });
    queue.forgetAuthority(AUTHORITY);
    expect(queue.queued(TOKEN)).toEqual([]);
    expect(queue.waiting(AUTHORITY)).toEqual([]);
    expect(queue.awaitsVerdict(TOKEN)).toBe(false);
    expect(queue.waiting('ssh+h2')).toEqual([OTHER_PAGE]);
  });

  // the foreign view relay takes these ahead of this queue; holding none of them keeps that order from changing what happens
  it('holds no voice or user-setting message of a remote chat page, so it leaves them to the foreign view relay', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue, changed } = await queueOn(state);
    for (const type of [...VOICE_VIEW_MESSAGES, ...REMOTE_CHAT_USER_SETTING_MESSAGES]) {
      expect(queue.hold(AUTHORITY, TOKEN, { type, content: 'hi', sessionId: null }), type).toBe('ignored');
    }
    expect(changed).toEqual([]);
  });

  it('refuses an empty send or one with a malformed conversation id, and forgets a closed chat\'s messages', async () => {
    const state = await RemoteState.open(userData, () => undefined);
    const { queue } = await queueOn(state);
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: '   ', sessionId: null })).toBe('ignored');
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'hi', sessionId: 42 })).toBe('ignored');
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: [{ type: 'tool_use', id: 'x' }], sessionId: null })).toBe('ignored');
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'hi', sessionId: null });
    queue.forget(TOKEN);
    await state.flush();
    expect((await RemoteState.open(userData, () => undefined)).offlineQueue().size).toBe(0);
  });
});

describe('OfflineQueue with a chat several devices show', () => {
  // each device's main keeps its own queue, keyed by its own page's token; both pages show one core panel
  const OTHER_TOKEN = '0b9e4c1a-7f2d-4e3b-8c5a-2d1e0f9a8b7c';

  it('holds and sends only this device\'s messages, and another device\'s echo or refusal settles none of them', async () => {
    const here = await queueOn(await RemoteState.open(userData, () => undefined));
    const other = await queueOn(await RemoteState.open(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-offline-other-')), () => undefined));
    other.queue.hold(AUTHORITY, OTHER_TOKEN, { type: 'sendMessage', content: 'from the laptop', sessionId: 'conv-1' });
    here.queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'from the desk', sessionId: 'conv-1' });
    expect(here.queue.queued(OTHER_TOKEN)).toEqual([]);
    expect(here.queue.waiting(AUTHORITY)).toEqual([TOKEN]);

    expect(flushAll(here.queue).map((message) => message.content)).toEqual(['from the desk']);
    // core broadcasts every view's echo and refusal; only the page that sent a message has it delivered
    expect(here.queue.fromCore(TOKEN, { type: 'promptReturned', reason: 'conversationChanged', content: 'from the laptop' })).toBe(false);
    expect(here.queue.awaitsVerdict(TOKEN)).toBe(true);
    expect(other.queue.fromCore(OTHER_TOKEN, { type: 'promptReturned', reason: 'conversationChanged', content: 'from the desk' })).toBe(false);
    expect(other.queue.queued(OTHER_TOKEN).map((message) => [message.text, message.status])).toEqual([['from the laptop', 'queued']]);

    expect(here.queue.fromCore(TOKEN, { type: 'promptReturned', reason: 'conversationChanged', content: 'from the desk' })).toBe(true);
    expect(here.queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['from the desk', 'notSent']]);
  });

  it('reads no verdict from the give-back with no content that drops another device\'s echo, an image-only message included', async () => {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: [image], sessionId: 'conv-1' });
    flushAll(queue);
    expect(queue.fromCore(TOKEN, { type: 'promptReturned', reason: 'conversationChanged', content: [], correlationId: 'corr-other' })).toBe(false);
    expect(queue.queued(TOKEN)).toEqual([]);
    expect(queue.awaitsVerdict(TOKEN)).toBe(true);
  });
});

describe('HeldFlushes', () => {
  interface View { readonly token: string }

  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  // main's wiring around one reopened page: its queue, its relay, its timers and its host's answers
  async function flushesOn() {
    const { queue } = await queueOn(await RemoteState.open(userData, () => undefined));
    const view: View = { token: TOKEN };
    const sent: QueuedSend[] = [];
    const waits: Array<{ readonly ms: number; readonly elapsed: () => void; cancelled: boolean }> = [];
    // each question to the host: the sessions asked about, and its answer
    const asked: Array<{ readonly sessionIds: readonly string[]; readonly answer: (storedNothing: ReadonlySet<string>) => void; readonly fail: (err: Error) => void }> = [];
    const reported: unknown[] = [];
    const flushes = new HeldFlushes<View>({
      awaitsConversation: (page) => queue.awaitsConversation(page.token),
      redirectable: (page, chat) => queue.redirectable(page.token, chat),
      storedNothing: (_page, sessionIds) => new Promise((resolve, reject) => asked.push({ sessionIds, answer: resolve, fail: reject })),
      flush: (page, chat, storedNothing) => queue.flush(page.token, false, (message) => sent.push(message), chat, storedNothing),
      failed: (page) => queue.flushFailed(page.token),
      wait: (ms, elapsed) => {
        const wait = { ms, elapsed, cancelled: false };
        waits.push(wait);
        return () => {
          wait.cancelled = true;
        };
      },
      report: (err) => reported.push(err),
    });
    const post = (type: string, message: Record<string, unknown> = {}): void => flushes.coreMessage(view, type, JSON.stringify({ type, ...message }));
    // what the page's ready posts before any session starts
    const ready = (folderKey: string = PROJECT): void => post('workspaceFolderUpdate', { folders: [], panelFolderKey: folderKey, defaultFolderKey: PROJECT });
    const started = (sessionId = 'reopened'): void => post('sessionStarted', { sessionId, stored: false });
    // two messages a new chat in `folderKey` held under the session its ended core gave it
    const heldInNewChat = (folderKey: string = PROJECT): void => {
      const typedIn = shown(folderKey, 'old-core-new-chat');
      queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'first', sessionId: 'old-core-new-chat' }, typedIn);
      queue.hold(AUTHORITY, TOKEN, { type: 'queueMessage', content: 'second', sessionId: 'old-core-new-chat' }, typedIn);
    };
    // the host's answer to the last question: every session it was asked about has no file
    const confirm = async (): Promise<void> => {
      const question = asked.at(-1)!;
      question.answer(new Set(question.sessionIds));
      await settle();
    };
    const named = (): Array<[unknown, string | null]> => sent.map((message) => [message.content, message.sessionId]);
    return { queue, view, sent, waits, asked, reported, flushes, post, ready, started, heldInNewChat, confirm, named };
  }

  it('flushes at set-up to the conversation a sessionStarted that came first named, once the host confirmed the one they were typed in has no file', async () => {
    const { flushes, view, waits, asked, ready, started, heldInNewChat, confirm, named } = await flushesOn();
    heldInNewChat();
    const ticket = flushes.begin(view);
    ready();
    started();
    expect(named()).toEqual([]);
    flushes.setUp(view, ticket);
    expect(asked.map((question) => question.sessionIds)).toEqual([['old-core-new-chat']]);
    expect(named()).toEqual([]);
    expect(flushes.holdsSends(view)).toBe(true);
    await confirm();
    expect(named()).toEqual([['first', 'reopened'], ['second', 'reopened']]);
    expect(waits.map((wait) => [wait.ms, wait.cancelled])).toEqual([[CONVERSATION_WAIT_MS, true]]);
    expect(flushes.holdsSends(view)).toBe(false);
  });

  it('waits after set-up for the page\'s sessionStarted, then asks the host once, however often it comes', async () => {
    const { flushes, view, waits, asked, sent, ready, started, heldInNewChat, confirm, named } = await flushesOn();
    heldInNewChat();
    const ticket = flushes.begin(view);
    ready();
    flushes.setUp(view, ticket);
    expect(sent).toEqual([]);
    expect(asked).toEqual([]);
    expect(waits.map((wait) => wait.ms)).toEqual([CONVERSATION_WAIT_MS]);
    expect(flushes.holdsSends(view)).toBe(true);
    started();
    started();
    expect(asked).toHaveLength(1);
    await confirm();
    expect(named()).toEqual([['first', 'reopened'], ['second', 'reopened']]);
    expect(sent.map((message) => message.type)).toEqual(['sendMessage', 'queueMessage']);
    expect(waits[0]!.cancelled).toBe(true);
    started('again');
    waits[0]!.elapsed();
    expect(asked).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(flushes.chat(view)?.conversation?.sessionId).toBe('again');
  });

  // a drop hid the announcement of the first save of the chat they were typed in, which the host kept
  it('sends what a new chat held as it was typed when the host says the conversation it was typed in has a file, or cannot tell', async () => {
    for (const answer of ['hasFile', 'failed'] as const) {
      const { flushes, view, asked, reported, ready, started, heldInNewChat, named, queue } = await flushesOn();
      heldInNewChat();
      const ticket = flushes.begin(view);
      ready();
      started();
      flushes.setUp(view, ticket);
      if (answer === 'hasFile') asked[0]!.answer(new Set());
      else asked[0]!.fail(new Error('unreadable session directory'));
      await settle();
      expect(named()).toEqual([['first', 'old-core-new-chat'], ['second', 'old-core-new-chat']]);
      expect(reported).toHaveLength(answer === 'failed' ? 1 : 0);
      queue.forget(TOKEN);
    }
  });

  it('sends what a new chat held as it was typed once the bound passed with the host\'s answer outstanding, and ignores the late answer', async () => {
    const { flushes, view, waits, asked, ready, started, heldInNewChat, named } = await flushesOn();
    heldInNewChat();
    const ticket = flushes.begin(view);
    ready();
    started();
    flushes.setUp(view, ticket);
    waits[0]!.elapsed();
    expect(named()).toEqual([['first', 'old-core-new-chat'], ['second', 'old-core-new-chat']]);
    expect(flushes.holdsSends(view)).toBe(false);
    asked[0]!.answer(new Set(['old-core-new-chat']));
    await settle();
    expect(named()).toHaveLength(2);
  });

  // the engine never starts, or a rejoined panel only clears its conversation: no chat main saw start could take them
  it('makes what a new chat held not-sent once no sessionStarted came within the bound, sending nothing', async () => {
    const { flushes, view, waits, queue, ready, heldInNewChat, sent } = await flushesOn();
    heldInNewChat();
    const ticket = flushes.begin(view);
    ready();
    flushes.setUp(view, ticket);
    waits[0]!.elapsed();
    expect(sent).toEqual([]);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['first', 'notSent'], ['second', 'notSent']]);
    expect(flushes.holdsSends(view)).toBe(false);
    expect(queue.waiting(AUTHORITY)).toEqual([]);
  });

  // core shows its error page for a reopen whose session could not be made, and a message to that panel reaches no listener
  it('sends nothing to a reopened chat whose start failed before its page was ready, making what it held not-sent', async () => {
    const { flushes, view, waits, queue, heldInNewChat, sent } = await flushesOn();
    heldInNewChat();
    flushes.setUp(view, flushes.begin(view));
    waits[0]!.elapsed();
    expect(sent).toEqual([]);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['first', 'notSent'], ['second', 'notSent']]);
  });

  it('holds the page\'s own sends behind its held messages while they wait, and sends them in order', async () => {
    const { flushes, view, queue, ready, started, heldInNewChat, confirm, named, sent } = await flushesOn();
    heldInNewChat();
    const ticket = flushes.begin(view);
    ready();
    flushes.setUp(view, ticket);
    expect(flushes.holdsSends(view)).toBe(true);
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'typed meanwhile', sessionId: null }, flushes.chat(view))).toBe('held');
    started();
    expect(flushes.holdsSends(view)).toBe(true);
    expect(queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'typed while it asked', sessionId: 'reopened' }, flushes.chat(view))).toBe('held');
    await confirm();
    expect(named()).toEqual([['first', 'reopened'], ['second', 'reopened'], ['typed meanwhile', 'reopened'], ['typed while it asked', 'reopened']]);
    expect(sent.map((message) => message.type)).toEqual(['sendMessage', 'queueMessage', 'queueMessage', 'queueMessage']);
    expect(flushes.holdsSends(view)).toBe(false);
  });

  it('asks nothing and sends as typed what a new chat held in another folder when the reopened chat\'s session starts', async () => {
    const { flushes, view, asked, ready, started, heldInNewChat, named } = await flushesOn();
    heldInNewChat(WORKTREE);
    const ticket = flushes.begin(view);
    ready(PROJECT);
    flushes.setUp(view, ticket);
    started();
    expect(asked).toEqual([]);
    expect(named()).toEqual([['first', 'old-core-new-chat'], ['second', 'old-core-new-chat']]);
  });

  it('flushes nothing to a page that closed or whose core ended while it waited or asked, and keeps its messages for the next page', async () => {
    for (const end of ['closed', 'coreEnded'] as const) {
      for (const asking of [false, true]) {
        const { flushes, view, waits, asked, queue, ready, started, heldInNewChat, sent } = await flushesOn();
        heldInNewChat();
        const ticket = flushes.begin(view);
        ready();
        flushes.setUp(view, ticket);
        if (asking) started();
        flushes[end](view);
        expect(waits[0]!.cancelled).toBe(true);
        expect(flushes.holdsSends(view)).toBe(false);
        waits[0]!.elapsed();
        if (asking) asked[0]!.answer(new Set(['old-core-new-chat']));
        else started();
        await settle();
        expect(sent).toEqual([]);
        expect(queue.waiting(AUTHORITY)).toEqual([TOKEN]);
        queue.forget(TOKEN);
      }
    }
  });

  it('forgets the conversation an ended core showed and the attach it was read over, keeping where the chat works', async () => {
    const { flushes, view, ready, started } = await flushesOn();
    ready(WORKTREE);
    started();
    const attach = flushes.chat(view)?.attach;
    expect(attach).toBeDefined();
    flushes.coreEnded(view);
    expect(flushes.chat(view)).toEqual({ folderKey: WORKTREE, attach: expect.any(Object) });
    expect(flushes.chat(view)?.attach).not.toBe(attach);
    flushes.closed(view);
    expect(flushes.chat(view)).toBeUndefined();
  });

  it('flushes at set-up what names a stored conversation, waiting for no session and asking nothing', async () => {
    const { flushes, view, queue, waits, asked, named } = await flushesOn();
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'stored', sessionId: 'conv-1' }, shown(PROJECT, 'conv-1', true));
    flushes.setUp(view, flushes.begin(view));
    expect(named()).toEqual([['stored', 'conv-1']]);
    expect(waits).toEqual([]);
    expect(asked).toEqual([]);
  });

  // two reconnects before the first set-up answered: only the latest flush decides
  it('lets only the latest flush of a page set up or abandon it', async () => {
    const { flushes, view, waits, ready, heldInNewChat, sent } = await flushesOn();
    heldInNewChat();
    const earlier = flushes.begin(view);
    const latest = flushes.begin(view);
    ready();
    flushes.setUp(view, earlier);
    flushes.abandon(view, earlier);
    expect(waits).toEqual([]);
    expect(flushes.holdsSends(view)).toBe(true);
    flushes.setUp(view, latest);
    expect(waits).toHaveLength(1);
    flushes.abandon(view, latest);
    expect(flushes.holdsSends(view)).toBe(false);
    waits[0]!.elapsed();
    expect(sent).toEqual([]);
  });

  it('makes what the latest flush held not-sent when it fails, ending its wait, and lets an earlier flush\'s failure change nothing', async () => {
    const { flushes, view, waits, asked, queue, ready, started, heldInNewChat, sent } = await flushesOn();
    heldInNewChat();
    const earlier = flushes.begin(view);
    const latest = flushes.begin(view);
    ready();
    flushes.setUp(view, latest);
    started();
    flushes.fail(view, earlier);
    expect(flushes.holdsSends(view)).toBe(true);
    expect(queue.waits(TOKEN)).toBe(true);
    flushes.fail(view, latest);
    expect(flushes.holdsSends(view)).toBe(false);
    expect(waits[0]!.cancelled).toBe(true);
    expect(queue.queued(TOKEN).map((message) => [message.text, message.status])).toEqual([['first', 'notSent'], ['second', 'notSent']]);
    expect(queue.waiting(AUTHORITY)).toEqual([]);
    asked[0]!.answer(new Set(['old-core-new-chat']));
    waits[0]!.elapsed();
    await settle();
    expect(sent).toEqual([]);
    expect(queue.queued(TOKEN).map((message) => message.status)).toEqual(['notSent', 'notSent']);
  });

  it('lets a failure after the hand-over change nothing, so a message handed to core is never also not-sent', async () => {
    const { flushes, view, queue, sent } = await flushesOn();
    queue.hold(AUTHORITY, TOKEN, { type: 'sendMessage', content: 'stored', sessionId: 'conv-1' }, shown(PROJECT, 'conv-1', true));
    const ticket = flushes.begin(view);
    flushes.setUp(view, ticket);
    flushes.fail(view, ticket);
    expect(sent).toHaveLength(1);
    expect(queue.queued(TOKEN)).toEqual([]);
    expect(queue.awaitsVerdict(TOKEN)).toBe(true);
  });
});
