import { describe, expect, it } from 'vitest';
import type { ChatAttachmentInput } from '../../../shared/types/chat-attachment';
import { ChatDrafts } from '../chat-drafts';
import { emptyDraft, pageParts, type StoredDraft } from '../draft-parts';
import { DraftAttachments, type DraftAttachmentsCore } from '../draft-attachments';

const STORED = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '1f8fad5b-d9cb-469f-a165-70867728950e';
const output = (text: string): ChatAttachmentInput => ({ kind: 'terminal', source: 'selection', commandLine: null, exitCode: null, terminalTitle: 'pwsh', text, omittedLines: 0 });
const CI: ChatAttachmentInput = { kind: 'ci', provider: 'gitlab', serverName: 'gitlab.com', pipelineNumber: 7, job: 'test', state: 'failed', text: 'failed', omittedLines: 0 };

// A core whose panel holds one set of attachments and publishes each change to main, as the chatAttachments mirror does.
function world(drafts: readonly StoredDraft[] = [], features: { servesDrafts?: boolean; takesCiAttachments?: boolean } = {}) {
  const stored = new Map<string, StoredDraft>();
  const lines: string[] = [];
  const chats = new ChatDrafts({
    store: { changed: (draft) => void stored.set(`${draft.authority}\n${draft.chatKey}`, draft), remove: (authority, chatKey) => void stored.delete(`${authority}\n${chatKey}`), flush: async () => true, keepBlobs: () => undefined, page: async (draft) => pageParts(draft, new Map()) },
    publish: () => undefined,
    frame: (run) => run(),
    sendStatus: () => undefined,
    projectOf: () => 'local:/p',
    log: (line) => lines.push(line),
  });
  chats.load(drafts);
  for (const draft of drafts) stored.set(`${draft.authority}\n${draft.chatKey}`, draft);
  const view = { panelId: 'view-1', authority: 'local', isDisposed: false };
  let held: { pending: ChatAttachmentInput[]; refused: ChatAttachmentInput[] } = { pending: [], refused: [] };
  const requests: Array<{ pending: readonly ChatAttachmentInput[]; refused: readonly ChatAttachmentInput[]; replace: boolean }> = [];
  // core's hand-backs fail while set
  const failing = { now: false };
  const core: DraftAttachmentsCore = {
    servesDrafts: features.servesDrafts ?? true,
    takesCiAttachments: features.takesCiAttachments ?? true,
    chatOfView: (viewId) => (viewId === view.panelId ? { panelId: 'core-1' } : undefined),
    chatAttachments: () => held,
    restoreAttachments: async (_panelId, pending, refused, replace) => {
      if (failing.now) throw new Error('gone');
      requests.push({ pending, refused, replace: replace === true });
      await publish(replace ? { pending: [...pending], refused: [...refused] } : { pending: [...held.pending, ...pending], refused: [...held.refused, ...refused] });
    },
  };
  const restore = new DraftAttachments({ drafts: chats, log: (line) => lines.push(line) });
  // as index.ts does on each chatAttachments publish
  function publish(next: typeof held): Promise<void> {
    held = next;
    return restore.copy(core, view);
  }
  return { chats, stored, view, core, requests, publish, restore, lines, failing };
}

const draft = (chatKey: string, pending: ChatAttachmentInput[]): StoredDraft => ({ ...emptyDraft('local', chatKey, 'local:/p'), pending });

describe('DraftAttachments', () => {
  it('a fresh view of a stored conversation keeps its stored attachments against the empty set its new core panel publishes, and hands them to core', async () => {
    const w = world([draft(STORED, [output('kept')])]);
    await w.restore.open(w.core, w.view, STORED, async () => {
      // core registers the chat and binds its session before main hands the attachments back
      await w.publish({ pending: [], refused: [] });
      w.chats.bound(w.view, STORED, { sessionBinding: 'resume' });
      await w.publish({ pending: [], refused: [] });
      expect(w.stored.get(`local\n${STORED}`)?.pending).toEqual([output('kept')]);
    });
    expect(w.requests).toEqual([{ pending: [output('kept')], refused: [], replace: false }]);
    expect(w.stored.get(`local\n${STORED}`)?.pending).toEqual([output('kept')]);
    await w.publish({ pending: [], refused: [] });
    expect(w.stored.has(`local\n${STORED}`)).toBe(false);
  });

  it('a resume hands the resumed conversation\'s stored set to core in place of the one it left, which keeps its own', async () => {
    const w = world([draft(OTHER, [output('resumed')])]);
    w.chats.bound(w.view, STORED);
    await w.publish({ pending: [output('left')], refused: [] });
    expect(w.chats.bound(w.view, OTHER, { sessionBinding: 'resume' })).toBe(true);
    await w.restore.resumed(w.core, w.view, OTHER);
    expect(w.requests).toEqual([{ pending: [output('resumed')], refused: [], replace: true }]);
    expect(w.stored.get(`local\n${STORED}`)?.pending).toEqual([output('left')]);
    expect(w.stored.get(`local\n${OTHER}`)?.pending).toEqual([output('resumed')]);
  });

  it('a resume to a conversation with no stored attachments empties core\'s set, and asks nothing when core holds none either', async () => {
    const w = world();
    w.chats.bound(w.view, STORED);
    await w.publish({ pending: [output('left')], refused: [] });
    w.chats.bound(w.view, OTHER, { sessionBinding: 'resume' });
    await w.restore.resumed(w.core, w.view, OTHER);
    expect(w.requests).toEqual([{ pending: [], refused: [], replace: true }]);
    expect(w.stored.get(`local\n${STORED}`)?.pending).toEqual([output('left')]);
    expect(w.stored.has(`local\n${OTHER}`)).toBe(false);
    w.chats.bound(w.view, STORED, { sessionBinding: 'resume' });
    await w.restore.resumed(w.core, w.view, STORED);
    expect(w.requests.at(-1)).toEqual({ pending: [output('left')], refused: [], replace: true });
    await w.publish({ pending: [], refused: [] });
    w.chats.bound(w.view, OTHER, { sessionBinding: 'resume' });
    const asked = w.requests.length;
    await w.restore.resumed(w.core, w.view, OTHER);
    expect(w.requests).toHaveLength(asked);
  });

  it('keeps the stored attachments when core fails to take them back, hands them back again at the next publish, then copies core\'s set again', async () => {
    const w = world([draft(STORED, [output('kept')])]);
    w.failing.now = true;
    await w.restore.open(w.core, w.view, STORED, async () => {
      w.chats.bound(w.view, STORED, { sessionBinding: 'resume' });
    });
    expect(w.lines.some((line) => line.includes('failed'))).toBe(true);
    // core's publish lacks them, and the retry fails again
    await w.publish({ pending: [], refused: [] });
    expect(w.stored.get(`local\n${STORED}`)?.pending).toEqual([output('kept')]);
    w.failing.now = false;
    // the user attaches meanwhile: the retry adds the stored set to it
    await w.publish({ pending: [output('attached')], refused: [] });
    expect(w.requests).toEqual([{ pending: [output('kept')], refused: [], replace: false }]);
    expect(w.stored.get(`local\n${STORED}`)?.pending).toEqual([output('attached'), output('kept')]);
    await w.publish({ pending: [output('attached'), output('kept'), output('later')], refused: [] });
    expect(w.stored.get(`local\n${STORED}`)?.pending).toEqual([output('attached'), output('kept'), output('later')]);
    expect(w.requests).toHaveLength(1);
  });

  it('releases the restore\'s hold when the restore itself fails, and hands the attachments back at the next bind', async () => {
    const w = world([draft(STORED, [output('kept')])]);
    await expect(w.restore.open(w.core, w.view, STORED, async () => {
      w.chats.bound(w.view, STORED, { sessionBinding: 'resume' });
      throw new Error('the restore failed');
    })).rejects.toThrow('the restore failed');
    await w.restore.copy(w.core, w.view);
    expect(w.requests).toEqual([{ pending: [output('kept')], refused: [], replace: false }]);
    await w.publish({ pending: [output('kept'), output('later')], refused: [] });
    expect(w.stored.get(`local\n${STORED}`)?.pending).toEqual([output('kept'), output('later')]);
  });

  it('drops the stored attachments, keeping the rest of the draft, for a core that does not serve the drafts', async () => {
    const w = world([{ ...draft(STORED, [output('kept')]), text: 'typed' }], { servesDrafts: false });
    await w.restore.open(w.core, w.view, STORED, async () => {
      w.chats.bound(w.view, STORED, { sessionBinding: 'resume' });
    });
    expect(w.requests).toEqual([]);
    expect(w.stored.get(`local\n${STORED}`)).toMatchObject({ text: 'typed', pending: [], refused: [] });
    expect(w.lines.some((line) => line.includes('drops 1 stored attachments'))).toBe(true);
  });

  it('leaves the CI attachments out of the hand-back to a core that takes none', async () => {
    const w = world([{ ...draft(STORED, [output('kept'), CI]), refused: [CI] }], { takesCiAttachments: false });
    await w.restore.open(w.core, w.view, STORED, async () => {
      w.chats.bound(w.view, STORED, { sessionBinding: 'resume' });
    });
    expect(w.requests).toEqual([{ pending: [output('kept')], refused: [], replace: false }]);
    expect(w.lines.some((line) => line.includes('drops 2 stored CI attachments'))).toBe(true);
  });
});
