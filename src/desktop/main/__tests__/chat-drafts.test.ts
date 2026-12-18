import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DraftStatus } from '../../../shared/damocles-bridge';
import { MAX_ELEMENT_TEXT, type ElementAttachment } from '../../../shared/types/browser';
import { MAX_PENDING_TERMINAL_ATTACHMENTS, type ChatAttachmentInput } from '../../../shared/types/chat-attachment';
import { MAX_IMAGE_BASE64_LENGTH, MAX_IMAGE_FILE_NAME_CHARS, MAX_IMAGES_PER_MESSAGE } from '../../../shared/types/content';
import { ChatDrafts, type ChatDraftsDeps } from '../chat-drafts';
import { MAX_CHAT_TITLE_CHARS } from '../chat-title';
import { DRAFT_VERSION, MAX_DRAFT_ATTACHMENTS, MAX_DRAFT_ELEMENTS, draftChars, draftFits, emptyDraft, pageParts, parseElementAttachment, parseStoredDraft, storedElements, storedImages, type StoredDraft } from '../draft-parts';
import { MAX_HELD_PROMPT_CHARS } from '../panel-state-store';

const PANEL = { panelId: 'p1', authority: 'local' };
const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '1f8fad5b-d9cb-469f-a165-70867728950e';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } } as const;
const ELEMENT: ElementAttachment = { id: 'el-1', selector: 'button.save', tagName: 'button', attributes: { class: 'save' }, outerHTML: '<button>Save</button>', computedStyles: {}, boundingBox: { x: 0, y: 0, width: 10, height: 10 }, elementScreenshot: PNG, consoleMessages: [], networkErrors: [] };
const TERMINAL: ChatAttachmentInput = { kind: 'terminal', source: 'selection', commandLine: null, exitCode: null, terminalTitle: 'pwsh', text: 'secret output', omittedLines: 0 };
const JPEG = '/9j/4AAQ';
// a PNG's signature and header, then data enough that a message's worth of them passes the draft's bound
const BIG_IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: `${PNG.slice(0, 44)}${'A'.repeat(Math.ceil(MAX_HELD_PROMPT_CHARS / MAX_IMAGES_PER_MESSAGE / 4) * 4)}` } } as const;

let stored: Map<string, StoredDraft>;
let blobs: Map<string, string>;
let removed: string[];
let flushed: string[];
let statuses: Array<[string, DraftStatus]>;
let publishes: number;
let lines: string[];
let frames: Array<() => void>;

beforeEach(() => {
  stored = new Map();
  blobs = new Map();
  removed = [];
  flushed = [];
  statuses = [];
  publishes = 0;
  lines = [];
  frames = [];
});
afterEach(() => vi.useRealTimers());

function drafts(projectOf: (panelId: string) => string | undefined = () => 'local:/p'): ChatDrafts {
  const deps: ChatDraftsDeps = {
    store: {
      changed: (draft) => void stored.set(`${draft.authority}\n${draft.chatKey}`, draft),
      remove: (authority, chatKey) => {
        stored.delete(`${authority}\n${chatKey}`);
        removed.push(chatKey);
      },
      flush: async (authority, chatKey) => flushed.push(`${authority ?? '*'}:${chatKey ?? '*'}`) > 0,
      keepBlobs: (kept) => {
        for (const [hash, data] of kept) blobs.set(hash, data);
      },
      page: async (draft) => pageParts(draft, blobs),
    },
    publish: () => publishes++,
    frame: (run) => frames.push(run),
    sendStatus: (panelId, status) => statuses.push([panelId, status]),
    projectOf,
    log: (line) => lines.push(line),
  };
  return new ChatDrafts(deps);
}
const runFrames = (): void => {
  for (const run of frames.splice(0)) run();
};
const text = (sessionId: string | null, value: string) => ({ kind: 'text', sessionId, text: value });
const STORED_IMAGE = storedImages([IMAGE]).value;

describe('ChatDrafts', () => {
  it('merges each part a page posts into the draft of the conversation it names, and serves them back', async () => {
    const chats = drafts();
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'Fix the parser'));
    chats.post(PANEL, { kind: 'images', sessionId: null, images: [IMAGE] });
    chats.post(PANEL, { kind: 'elements', sessionId: null, elements: [ELEMENT] });
    expect(await chats.read(PANEL, null)).toEqual({ text: 'Fix the parser', images: [IMAGE], elements: [ELEMENT] });
    expect(stored.get(`local\nnew:${PANEL.panelId}`)).toMatchObject({ projectKey: 'local:/p', text: 'Fix the parser' });
  });

  it('holds an image\'s data only in the store\'s blobs, and serves a draft without the ones it cannot read, logged by count', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [IMAGE, { ...IMAGE, source: { ...IMAGE.source, media_type: 'image/jpeg', data: JPEG } }] });
    chats.post(PANEL, text(SESSION, 'typed'));
    expect(JSON.stringify(stored.get(`local\n${SESSION}`))).not.toContain(PNG);
    expect([...blobs.values()]).toEqual([PNG, JPEG]);
    blobs.delete([...blobs.keys()][1] ?? '');
    expect(await chats.read(PANEL, SESSION)).toEqual({ text: 'typed', images: [IMAGE], elements: [] });
    expect(lines.at(-1)).toBe(`[drafts] chat ${PANEL.panelId}: 1 of its draft's images and screenshots could not be read; the page gets the rest`);
  });

  it('moves a new chat\'s draft to its session at the first write, and files a post crossing it under the session', async () => {
    const chats = drafts();
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'first'));
    chats.bound(PANEL, SESSION);
    expect(removed).toEqual([`new:${PANEL.panelId}`]);
    chats.post(PANEL, text(null, 'crossing'));
    expect(await chats.read(PANEL, SESSION)).toMatchObject({ text: 'crossing' });
    chats.post(PANEL, text(SESSION, 'after'));
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('after');
    expect(stored.has(`local\nnew:${PANEL.panelId}`)).toBe(false);
  });

  it('joins a new chat\'s draft into the stored conversation it resumes, after the conversation\'s own, and keeps none under the new chat', async () => {
    const chats = drafts();
    const other = { panelId: 'p2', authority: 'local' };
    const outputs = (from: number): ChatAttachmentInput[] => Array.from({ length: 5 }, (_, index) => ({ ...TERMINAL, text: `out ${from + index}` }));
    chats.bound(other, SESSION);
    chats.post(other, text(SESSION, 'its own'));
    chats.post(other, { kind: 'images', sessionId: SESSION, images: [IMAGE] });
    chats.attachments(other, { pending: outputs(0) });
    chats.closed(other.panelId);
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'new chat'));
    const newChatImage = { ...IMAGE, source: { ...IMAGE.source, media_type: 'image/jpeg', data: JPEG }, fileName: 'new chat.jpg' } as const;
    chats.post(PANEL, { kind: 'images', sessionId: null, images: [newChatImage] });
    chats.post(PANEL, { kind: 'elements', sessionId: null, elements: [ELEMENT] });
    chats.attachments(PANEL, { pending: outputs(5) });
    expect(chats.bound(PANEL, SESSION, { sessionBinding: 'resume' })).toBe(true);
    const joined = [...outputs(0), ...outputs(5)];
    expect(stored.get(`local\n${SESSION}`)).toMatchObject({
      text: 'its own\n\nnew chat', images: [...STORED_IMAGE, { ...storedImages([newChatImage]).value[0], fileName: 'new chat.jpg' }], elements: storedElements([ELEMENT]).value,
      pending: joined.slice(0, MAX_PENDING_TERMINAL_ATTACHMENTS), refused: joined.slice(MAX_PENDING_TERMINAL_ATTACHMENTS),
    });
    expect(stored.has(`local\nnew:${PANEL.panelId}`)).toBe(false);
    expect(chats.resumedAttachments(PANEL)).toEqual({ pending: joined.slice(0, MAX_PENDING_TERMINAL_ATTACHMENTS), refused: joined.slice(MAX_PENDING_TERMINAL_ATTACHMENTS) });
    expect(await chats.read(PANEL, SESSION)).toMatchObject({ text: 'its own\n\nnew chat', elements: [ELEMENT] });
    // a clear afterwards moves the joined draft to the chat's new conversation, and nothing under new:<panelId> comes back
    chats.bound(PANEL, `new:${PANEL.panelId}`, { liveSessionId: OTHER, sessionBinding: 'clear' });
    chats.rename(PANEL, SESSION, `new:${PANEL.panelId}`);
    expect([...stored.keys()]).toEqual([`local\nnew:${PANEL.panelId}`]);
    expect(stored.get(`local\nnew:${PANEL.panelId}`)?.text).toBe('its own\n\nnew chat');
  });

  it('keeps a join past the bound waiting, so the page hears it too large and reads it whole, and leaves no draft under the new chat', async () => {
    const chats = drafts();
    const other = { panelId: 'p2', authority: 'local' };
    const half = MAX_HELD_PROMPT_CHARS / 2;
    chats.bound(other, SESSION);
    chats.post(other, text(SESSION, 'x'.repeat(half)));
    chats.closed(other.panelId);
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'y'.repeat(half)));
    expect(chats.bound(PANEL, SESSION, { sessionBinding: 'resume' })).toBe(true);
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('x'.repeat(half));
    expect(stored.has(`local\nnew:${PANEL.panelId}`)).toBe(false);
    expect(statuses).toEqual([[PANEL.panelId, { tooLarge: true }]]);
    expect((await chats.read(PANEL, SESSION))?.text).toBe(`${'x'.repeat(half)}\n\n${'y'.repeat(half)}`);
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: true }]);
    chats.post(PANEL, text(SESSION, 'trimmed'));
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('trimmed');
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: false }]);
  });

  it('tells a first write from a resume by core\'s binding, never by the unwritten session it saw', () => {
    const chats = drafts();
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'typed'));
    chats.post(PANEL, { kind: 'images', sessionId: null, images: Array.from({ length: MAX_IMAGES_PER_MESSAGE }, () => BIG_IMAGE) });
    expect(chats.bound(PANEL, SESSION, { sessionBinding: 'start' })).toBe(false);
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('typed');
    // the waiting images are still the composer's
    expect(statuses).toEqual([[PANEL.panelId, { tooLarge: true }]]);
    expect(chats.bound(PANEL, OTHER, { sessionBinding: 'resume' })).toBe(true);
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: false }]);
  });

  it('never answers a read of a conversation the chat left, or one a clear replaced, with the draft of the conversation it holds now', async () => {
    const chats = drafts();
    const third = '2f8fad5b-d9cb-469f-a165-70867728950e';
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'one'));
    chats.bound(PANEL, `new:${PANEL.panelId}`, { liveSessionId: OTHER, sessionBinding: 'clear' });
    chats.rename(PANEL, SESSION, `new:${PANEL.panelId}`);
    chats.bound(PANEL, OTHER, { sessionBinding: 'clear' });
    chats.post(PANEL, text(OTHER, 'two'));
    let answered = false;
    const reading = chats.read(PANEL, SESSION).then((record) => {
      answered = true;
      return record;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answered).toBe(false);
    chats.bound(PANEL, SESSION, { sessionBinding: 'resume' });
    expect(await reading).toBeNull();
    // the conversation it left is no longer the chat's to write
    chats.post(PANEL, text(OTHER, 'stale'));
    expect(stored.get(`local\n${OTHER}`)?.text).toBe('two');
    expect(lines.at(-1)).toContain('does not hold');
    // nor one it held before that
    chats.bound(PANEL, third, { sessionBinding: 'resume' });
    chats.post(PANEL, text(SESSION, 'late'));
    expect(stored.has(`local\n${SESSION}`)).toBe(false);
  });

  it('moves a cleared conversation\'s draft part by part under what a post since gave the chat, the chat\'s own parts winning', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'old text'));
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [IMAGE] });
    chats.bound(PANEL, `new:${PANEL.panelId}`, { liveSessionId: OTHER, sessionBinding: 'clear' });
    chats.post(PANEL, text(OTHER, 'typed after the clear'));
    chats.rename(PANEL, SESSION, `new:${PANEL.panelId}`);
    expect(stored.get(`local\nnew:${PANEL.panelId}`)).toMatchObject({ text: 'typed after the clear', images: STORED_IMAGE });
    expect(stored.has(`local\n${SESSION}`)).toBe(false);
  });

  it('takes a clear\'s event that comes before core\'s entry as the chat\'s move to its new conversation', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'kept'));
    chats.rename(PANEL, SESSION, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'after the clear'));
    expect([...stored.keys()]).toEqual([`local\nnew:${PANEL.panelId}`]);
    chats.bound(PANEL, `new:${PANEL.panelId}`, { liveSessionId: OTHER, sessionBinding: 'clear' });
    expect(await chats.read(PANEL, OTHER)).toMatchObject({ text: 'after the clear' });
  });

  it('drops and logs a post or a read for a conversation the panel never held, without its content', async () => {
    const chats = drafts();
    chats.bound({ panelId: 'p2', authority: 'local' }, OTHER);
    chats.post({ panelId: 'p2', authority: 'local' }, text(OTHER, 'other chat\'s secret'));
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(OTHER, 'overwrite'));
    expect(stored.get(`local\n${OTHER}`)?.text).toBe('other chat\'s secret');
    const reading = chats.read(PANEL, OTHER);
    chats.closed(PANEL.panelId);
    expect(await reading).toBeNull();
    expect(lines.some((line) => line.includes('does not hold'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/secret|overwrite/);
  });

  it('keeps one authority\'s drafts apart from another\'s with the same chat key', async () => {
    const chats = drafts();
    const remote = { panelId: 'p9', authority: 'ssh+h1' };
    chats.bound(remote, SESSION);
    chats.post(remote, text(SESSION, 'remote'));
    chats.bound(PANEL, SESSION);
    expect(await chats.read(PANEL, SESSION)).toBeNull();
    expect(await chats.read(remote, SESSION)).toMatchObject({ text: 'remote' });
  });

  it('answers a read for a conversation once the panel binds it, before its first bind too; a newer read or a close answers a waiting one with none', async () => {
    const chats = drafts();
    const early = chats.read({ panelId: 'p8', authority: 'local' }, SESSION);
    chats.bound({ panelId: 'p8', authority: 'local' }, SESSION);
    expect(await early).toBeNull();
    chats.bound({ panelId: 'p2', authority: 'local' }, OTHER);
    chats.post({ panelId: 'p2', authority: 'local' }, text(OTHER, 'resumed draft'));
    chats.bound(PANEL, SESSION);
    const reading = chats.read(PANEL, OTHER);
    chats.bound(PANEL, OTHER);
    expect(await reading).toMatchObject({ text: 'resumed draft' });
    const older = chats.read(PANEL, '2f8fad5b-d9cb-469f-a165-70867728950e');
    const newer = chats.read(PANEL, '3f8fad5b-d9cb-469f-a165-70867728950e');
    expect(await older).toBeNull();
    chats.bound(PANEL, '3f8fad5b-d9cb-469f-a165-70867728950e');
    expect(await newer).toBeNull();
  });

  it('refuses a malformed part and an element screenshot that is not a PNG or JPEG', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    for (const malformed of [
      null, 'text', { kind: 'text', sessionId: SESSION }, { kind: 'text', sessionId: 7, text: 'x' }, { kind: 'images', sessionId: SESSION, images: [{ type: 'image', source: { type: 'url', url: 'https://x' } }] },
      { kind: 'images', sessionId: SESSION, images: [{ type: 'text', text: 'x' }] }, { kind: 'elements', sessionId: SESSION, elements: [{ ...ELEMENT, elementScreenshot: 'data:text/html;base64,PGh0bWw+' }] }, { kind: 'audio', sessionId: SESSION },
      // base64 that is no image, and an image whose data is not base64
      { kind: 'images', sessionId: SESSION, images: [{ ...IMAGE, source: { ...IMAGE.source, data: 'AAAA' } }] }, { kind: 'images', sessionId: SESSION, images: [{ ...IMAGE, source: { ...IMAGE.source, data: `${PNG}AA` } }] },
    ]) chats.post(PANEL, malformed);
    expect(stored.size).toBe(0);
    expect(statuses).toEqual([]);
    expect(parseElementAttachment({ ...ELEMENT, elementScreenshot: '/9j/4AAQ' })).toBeDefined();
    expect(parseElementAttachment({ ...ELEMENT, elementScreenshot: '' })).toBeDefined();
    expect(parseElementAttachment({ ...ELEMENT, elementScreenshot: 'R0lGODlh' })).toBeUndefined();
    expect(parseElementAttachment({ ...ELEMENT, boundingBox: { x: 0 } })).toBeUndefined();
  });

  it('keeps the last stored draft when a change passes the bound and tells the page, again once one fits', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'kept'));
    chats.post(PANEL, text(SESSION, 'x'.repeat(MAX_HELD_PROMPT_CHARS)));
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('kept');
    chats.post(PANEL, text(SESSION, 'y'.repeat(MAX_HELD_PROMPT_CHARS)));
    chats.post(PANEL, text(SESSION, 'fits'));
    expect(statuses).toEqual([[PANEL.panelId, { tooLarge: true }], [PANEL.panelId, { tooLarge: false }]]);
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('fits');
    expect(lines.join('\n')).not.toMatch(/xxxx|yyyy|kept|fits/);
  });

  it('gives a page that reads again the composer main holds, a change still waiting included, and tells it the state as it is', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'kept'));
    expect(await chats.read(PANEL, SESSION)).toMatchObject({ text: 'kept' });
    expect(statuses).toEqual([[PANEL.panelId, { tooLarge: false }]]);
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: Array.from({ length: MAX_IMAGES_PER_MESSAGE }, () => BIG_IMAGE) });
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: true }]);
    // a reload: the page's composer gets the waiting images back, so a later change that keeps them is one the composer holds
    expect((await chats.read(PANEL, SESSION))?.images).toHaveLength(MAX_IMAGES_PER_MESSAGE);
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: true }]);
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [IMAGE] });
    expect(stored.get(`local\n${SESSION}`)).toMatchObject({ text: 'kept', images: STORED_IMAGE });
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: false }]);
    // a part refused past its own bound is not in the composer a read gives
    chats.post(PANEL, text(SESSION, 'z'.repeat(MAX_HELD_PROMPT_CHARS + 1)));
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: true }]);
    expect((await chats.read(PANEL, SESSION))?.text).toBe('kept');
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: false }]);
  });

  it('tells the page, and keeps the stored draft, when a well-formed part passes a bound of its own, until a part of that kind fits', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'kept'));
    chats.post(PANEL, text(SESSION, 'x'.repeat(MAX_HELD_PROMPT_CHARS + 1)));
    expect(statuses).toEqual([[PANEL.panelId, { tooLarge: true }]]);
    expect(chats.holdsUnsaved(PANEL.panelId)).toBe(true);
    chats.post(PANEL, { kind: 'elements', sessionId: SESSION, elements: [{ ...ELEMENT, outerHTML: 'x'.repeat(MAX_ELEMENT_TEXT + 1) }] });
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [{ ...IMAGE, source: { ...IMAGE.source, data: 'A'.repeat(MAX_IMAGE_BASE64_LENGTH + 4) } }] });
    // another kind that fits is stored, and the refused ones still wait
    chats.post(PANEL, text(SESSION, 'fits'));
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('fits');
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [IMAGE] });
    expect(statuses).toHaveLength(1);
    chats.refusePart(PANEL, 'images');
    chats.post(PANEL, { kind: 'elements', sessionId: SESSION, elements: [ELEMENT] });
    expect(statuses).toHaveLength(1);
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [IMAGE] });
    expect(statuses).toEqual([[PANEL.panelId, { tooLarge: true }], [PANEL.panelId, { tooLarge: false }]]);
    expect(chats.holdsUnsaved(PANEL.panelId)).toBe(false);
    expect(stored.get(`local\n${SESSION}`)).toMatchObject({ text: 'fits', images: STORED_IMAGE, elements: storedElements([ELEMENT]).value });
    expect(lines.filter((line) => line.includes('malformed'))).toEqual([]);
    expect(lines.filter((line) => line.includes('past its bound'))).toHaveLength(4);
  });

  it('tells the page when a part waits because the chat\'s project is unknown', () => {
    const chats = drafts(() => undefined);
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'nowhere'));
    expect(statuses).toEqual([[PANEL.panelId, { tooLarge: true }]]);
  });

  it('publishes presence and an untitled chat\'s title only when they change, once per frame', () => {
    const chats = drafts();
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, '\n  \nFix the parser\nsecond line'));
    chats.post(PANEL, text(null, '\n  \nFix the parser\nsecond line, longer'));
    runFrames();
    expect(publishes).toBe(1);
    expect(chats.shown('local', `new:${PANEL.panelId}`)).toEqual({ draft: true, draftTitle: 'Fix the parser' });
    chats.post(PANEL, text(null, 'Fix the parser\nother'));
    expect(frames).toEqual([]);
    chats.post(PANEL, text(null, `${'a'.repeat(MAX_CHAT_TITLE_CHARS + 10)}\u202e`));
    runFrames();
    expect(publishes).toBe(2);
    expect(chats.shown('local', `new:${PANEL.panelId}`)?.draftTitle).toHaveLength(MAX_CHAT_TITLE_CHARS);
    chats.post(PANEL, text(null, ''));
    runFrames();
    expect(publishes).toBe(3);
    expect(chats.shown('local', `new:${PANEL.panelId}`)).toBeUndefined();
  });

  // holdsUnsaved is in the shell state (ShellChat.holds), and no stored draft shows a first change too large to keep
  it('publishes when a composer change starts or stops waiting, with no draft stored', () => {
    const chats = drafts();
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'x'.repeat(MAX_HELD_PROMPT_CHARS + 1)));
    expect(chats.holdsUnsaved(PANEL.panelId)).toBe(true);
    expect(chats.shown('local', `new:${PANEL.panelId}`)).toBeUndefined();
    runFrames();
    expect(publishes).toBe(1);
    chats.post(PANEL, text(null, 'y'.repeat(MAX_HELD_PROMPT_CHARS + 2)));
    expect(frames).toEqual([]);
    chats.post(PANEL, text(null, ''));
    expect(chats.holdsUnsaved(PANEL.panelId)).toBe(false);
    runFrames();
    expect(publishes).toBe(2);
  });

  it('marks a draft holding only attachments core copied, with no title', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.attachments(PANEL, { pending: [TERMINAL] });
    expect(chats.shown('local', SESSION)).toEqual({ draft: true });
    expect(stored.get(`local\n${SESSION}`)?.pending).toEqual([TERMINAL]);
    chats.attachments(PANEL, { pending: [] });
    expect(chats.shown('local', SESSION)).toBeUndefined();
  });

  it('leaves the stored attachments alone while a restore hands them back to core', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.attachments(PANEL, { pending: [TERMINAL] });
    chats.holdAttachments(PANEL);
    chats.attachments(PANEL, { pending: [] });
    expect(chats.storedAttachments('local', SESSION)).toEqual({ pending: [TERMINAL], refused: [] });
    chats.releaseAttachments(PANEL, { pending: [], refused: [TERMINAL] });
    expect(stored.get(`local\n${SESSION}`)).toMatchObject({ pending: [], refused: [TERMINAL] });
    chats.dropAttachments('local', SESSION);
    expect(stored.has(`local\n${SESSION}`)).toBe(false);
  });

  it('empties the draft on a send, and drops it on a close, a delete, a project removal, a forgotten host and a prune', async () => {
    const chats = drafts((panelId) => (panelId === 'p3' ? 'local:/q' : 'local:/p'));
    const each = (panelId: string, authority: string, chatKey: string): void => {
      chats.bound({ panelId, authority }, chatKey);
      chats.post({ panelId, authority }, text(chatKey.startsWith('new:') ? null : chatKey, 'draft'));
    };
    each('p1', 'local', SESSION);
    chats.post(PANEL, text(SESSION, ''));
    expect(stored.has(`local\n${SESSION}`)).toBe(false);
    each('p2', 'local', 'new:p2');
    chats.drop('local', 'new:p2');
    each('p3', 'local', OTHER);
    chats.forgetProjects((key) => key === 'local:/q');
    each('p4', 'ssh+h1', SESSION);
    chats.forgetAuthority('ssh+h1');
    each('p5', 'local', SESSION);
    each('p6', 'local', 'new:p6');
    each('p7', 'local', 'new:p7');
    chats.pruneNewChats((_authority, chatKey) => chatKey === 'new:p7');
    await chats.prune('local:/p', [], async () => [{ id: '3f8fad5b-d9cb-469f-a165-70867728950e' }], () => false);
    expect([...stored.keys()]).toEqual(['local\nnew:p7']);
  });

  it('appends a quit\'s undelivered queue to the draft, text after text and images after images', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'typed'));
    chats.keepUndelivered(PANEL, [{ type: 'text', text: 'queued one' }, IMAGE, { type: 'text', text: 'queued two' }]);
    expect(stored.get(`local\n${SESSION}`)).toMatchObject({ text: 'typed\n\nqueued one\n\nqueued two', images: STORED_IMAGE });
    expect([...blobs.values()]).toEqual([PNG]);
    chats.keepUndelivered(PANEL, [{ type: 'text', text: 'x'.repeat(MAX_HELD_PROMPT_CHARS) }]);
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('typed\n\nqueued one\n\nqueued two');
    expect(lines.some((line) => line.includes('too large'))).toBe(true);
  });

  it('puts a kept first prompt into the draft of the chat main restores, after any draft it has, before its page reads it (rule 6)', async () => {
    const chats = drafts();
    expect(chats.keepPrompt('local', 'new:held', 'local:/p', [{ type: 'text', text: 'held prompt' }])).toBe(true);
    const held = { panelId: 'held', authority: 'local' };
    chats.bound(held, 'new:held');
    expect(await chats.read(held, null)).toMatchObject({ text: 'held prompt' });
    expect(chats.keepPrompt('local', 'new:held', 'local:/p', [{ type: 'text', text: 'x'.repeat(MAX_HELD_PROMPT_CHARS) }])).toBe(false);
  });

  it('appends a kept first prompt to the draft once, across a launch that reads the draft back too (rule 6)', async () => {
    const prompt = [{ type: 'text', text: 'held prompt' }, IMAGE] as const;
    const chats = drafts();
    expect(chats.keepPrompt('local', 'new:held', 'local:/p', prompt)).toBe(true);
    expect(chats.keepPrompt('local', 'new:held', 'local:/p', prompt)).toBe(true);
    const relaunched = drafts();
    relaunched.load([parseStoredDraft(JSON.parse(JSON.stringify({ version: DRAFT_VERSION, ...stored.get('local\nnew:held') })))!]);
    expect(relaunched.keepPrompt('local', 'new:held', 'local:/p', prompt)).toBe(true);
    const held = { panelId: 'held', authority: 'local' };
    relaunched.bound(held, 'new:held');
    expect(await relaunched.read(held, null)).toEqual({ text: 'held prompt', images: [IMAGE], elements: [] });
    expect(relaunched.keepPrompt('local', 'new:held', 'local:/p', [{ type: 'text', text: 'another' }])).toBe(true);
    expect(stored.get('local\nnew:held')?.text).toBe('held prompt\n\nanother');
  });

  it('flushes one chat\'s draft for a park or an unload', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    await chats.flush(PANEL);
    expect(flushed).toEqual([`local:${SESSION}`]);
  });

  it('loads the stored drafts at launch, so a row of a chat not loaded still shows its dot', () => {
    const chats = drafts();
    chats.load([{ ...emptyDraft('local', SESSION, 'local:/p'), text: 'from disk' }]);
    expect(chats.shown('local', SESSION)).toEqual({ draft: true });
    expect(chats.has('local', SESSION)).toBe(true);
  });

  it('has no way to reach a core: its deps are the store, the shell publish and the page status alone', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'never relayed'));
    expect(Object.keys((chats as unknown as { deps: object }).deps).sort()).toEqual(['frame', 'log', 'projectOf', 'publish', 'sendStatus', 'store']);
  });

  it('files a cleared chat\'s new text under new:<panelId> again, leaving the conversation it left alone', async () => {
    const chats = drafts();
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'first'));
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'kept for the old one'));
    chats.bound(PANEL, `new:${PANEL.panelId}`);
    chats.post(PANEL, text(null, 'new conversation'));
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('kept for the old one');
    expect(stored.get(`local\nnew:${PANEL.panelId}`)?.text).toBe('new conversation');
    expect(await chats.read(PANEL, null)).toMatchObject({ text: 'new conversation' });
  });

  it('moves a cleared conversation\'s draft to the chat in its place, where a post crossing the clear lands too, once', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'kept across the clear'));
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [IMAGE] });
    // the entry naming no stored session lands before the clear's event
    chats.bound(PANEL, `new:${PANEL.panelId}`, { liveSessionId: OTHER, sessionBinding: 'clear' });
    chats.rename(PANEL, SESSION, `new:${PANEL.panelId}`);
    expect(stored.has(`local\n${SESSION}`)).toBe(false);
    expect(await chats.read(PANEL, OTHER)).toEqual({ text: 'kept across the clear', images: [IMAGE], elements: [] });
    chats.post(PANEL, text(SESSION, 'crossing'));
    chats.rename(PANEL, SESSION, `new:${PANEL.panelId}`);
    expect(stored.get(`local\nnew:${PANEL.panelId}`)).toMatchObject({ text: 'crossing', images: STORED_IMAGE });
    expect([...stored.keys()]).toEqual([`local\nnew:${PANEL.panelId}`]);
  });

  it('files a new chat\'s posts naming its unwritten session under new:<panelId>, and under that session once it is written', async () => {
    const chats = drafts();
    const reading = chats.read(PANEL, SESSION);
    chats.bound(PANEL, `new:${PANEL.panelId}`, { liveSessionId: SESSION, sessionBinding: 'start' });
    expect(await reading).toBeNull();
    chats.post(PANEL, text(SESSION, 'before the first write'));
    expect(stored.get(`local\nnew:${PANEL.panelId}`)?.text).toBe('before the first write');
    chats.bound(PANEL, SESSION, { sessionBinding: 'start' });
    chats.post(PANEL, text(SESSION, 'after it'));
    expect([...stored.keys()]).toEqual([`local\n${SESSION}`]);
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('after it');
  });

  it('never loops on a two-way rename', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'a'));
    chats.rename(PANEL, SESSION, OTHER);
    chats.rename(PANEL, OTHER, SESSION);
    chats.post(PANEL, text(SESSION, 'b'));
    expect(stored.get(`local\n${SESSION}`)?.text).toBe('b');
  });

  it('tells a resume to another conversation from a first bind, a first write and a clear, and leaves the conversation it left its own attachments', () => {
    const chats = drafts();
    const output = (value: string): ChatAttachmentInput => ({ ...TERMINAL, text: value });
    chats.bound({ panelId: 'p2', authority: 'local' }, OTHER);
    chats.attachments({ panelId: 'p2', authority: 'local' }, { pending: [output('the other conversation\'s')] });
    chats.closed('p2');
    expect(chats.bound(PANEL, `new:${PANEL.panelId}`, { liveSessionId: SESSION, sessionBinding: 'start' })).toBe(false);
    expect(chats.bound(PANEL, SESSION, { sessionBinding: 'start' })).toBe(false);
    chats.attachments(PANEL, { pending: [output('first')] });
    expect(chats.bound(PANEL, OTHER, { sessionBinding: 'resume' })).toBe(true);
    // until main hands core the resumed conversation's set, core still holds the one it left
    chats.holdAttachments(PANEL);
    chats.attachments(PANEL, { pending: [output('first')] });
    expect(stored.get(`local\n${OTHER}`)?.pending).toEqual([output('the other conversation\'s')]);
    expect(stored.get(`local\n${SESSION}`)?.pending).toEqual([output('first')]);
    expect(chats.bound(PANEL, `new:${PANEL.panelId}`)).toBe(false);
  });

  it('copies core\'s set only once every hold is released', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.holdAttachments(PANEL);
    chats.holdAttachments(PANEL);
    chats.releaseAttachments(PANEL, { pending: [TERMINAL] });
    expect(stored.has(`local\n${SESSION}`)).toBe(false);
    chats.releaseAttachments(PANEL, { pending: [TERMINAL] });
    expect(stored.get(`local\n${SESSION}`)?.pending).toEqual([TERMINAL]);
  });

  it('keeps the last stored draft and tells the page when core\'s set passes the count a stored draft may hold, until the whole composer fits again', () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.attachments(PANEL, { pending: [TERMINAL] });
    const many = Array.from({ length: MAX_DRAFT_ATTACHMENTS + 1 }, (_, index): ChatAttachmentInput => ({ ...TERMINAL, text: `out ${index}` }));
    chats.attachments(PANEL, { pending: [], refused: many });
    expect(stored.get(`local\n${SESSION}`)).toMatchObject({ pending: [TERMINAL], refused: [] });
    expect(statuses).toEqual([[PANEL.panelId, { tooLarge: true }]]);
    // the stored draft stays one the composer held: a text change waits with the attachments
    chats.post(PANEL, text(SESSION, 'typed'));
    expect(stored.get(`local\n${SESSION}`)).toMatchObject({ text: '', pending: [TERMINAL] });
    expect(statuses).toHaveLength(1);
    chats.attachments(PANEL, { pending: [], refused: many.slice(1) });
    expect(stored.get(`local\n${SESSION}`)).toMatchObject({ text: 'typed', pending: [], refused: many.slice(1) });
    expect(statuses.at(-1)).toEqual([PANEL.panelId, { tooLarge: false }]);
    expect(lines.join('\n')).not.toMatch(/out \d|typed/);
  });

  it('stores exactly the drafts a launch reads back, at each count and size bound', () => {
    const base = { ...emptyDraft('local', SESSION, 'local:/p'), text: 'x' };
    const many = (count: number): ChatAttachmentInput[] => Array.from({ length: count }, () => TERMINAL);
    const cases: StoredDraft[] = [
      { ...base, pending: many(MAX_DRAFT_ATTACHMENTS) }, { ...base, pending: many(MAX_DRAFT_ATTACHMENTS + 1) },
      { ...base, refused: many(MAX_DRAFT_ATTACHMENTS) }, { ...base, refused: many(MAX_DRAFT_ATTACHMENTS + 1) },
      { ...base, elements: storedElements(Array.from({ length: MAX_DRAFT_ELEMENTS }, (_, index) => ({ ...ELEMENT, id: `el-${index}` }))).value },
      { ...base, elements: storedElements(Array.from({ length: MAX_DRAFT_ELEMENTS + 1 }, (_, index) => ({ ...ELEMENT, id: `el-${index}` }))).value },
      { ...base, images: Array.from({ length: MAX_IMAGES_PER_MESSAGE }, () => STORED_IMAGE).flat() }, { ...base, images: Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => STORED_IMAGE).flat() },
    ];
    const fill = JSON.stringify(base).length - 1;
    cases.push({ ...base, text: 'x'.repeat(MAX_HELD_PROMPT_CHARS - fill) }, { ...base, text: 'x'.repeat(MAX_HELD_PROMPT_CHARS - fill + 1) });
    // an image's data counts against the bound though the record holds only its blob's name
    const withImage = { ...base, images: STORED_IMAGE };
    const imageFill = JSON.stringify(withImage).length - 1 + PNG.length;
    cases.push({ ...withImage, text: 'x'.repeat(MAX_HELD_PROMPT_CHARS - imageFill) }, { ...withImage, text: 'x'.repeat(MAX_HELD_PROMPT_CHARS - imageFill + 1) });
    // main's own keys count within the record's bound, whatever their length; two picks of one id never read back
    cases.push({ ...base, projectKey: `local:/${'p'.repeat(400)}` }, { ...base, elements: storedElements([ELEMENT, ELEMENT]).value });
    for (const draft of cases) {
      const read = parseStoredDraft(JSON.parse(JSON.stringify({ version: DRAFT_VERSION, ...draft })));
      expect(draftFits(draft), `${draft.projectKey.length} ${draft.text.length} ${draft.pending.length} ${draft.refused.length} ${draft.elements.length} ${draft.images.length}`).toBe(read !== undefined);
    }
    expect(cases.filter(draftFits)).toHaveLength(7);
  });

  it('sizes a draft as its record\'s JSON, quotes and non-ASCII included, and its blobs\' data, without stringifying the parts a change left as they were', () => {
    const large = { ...IMAGE, source: { ...IMAGE.source, data: 'A'.repeat(200_000) } };
    const images = storedImages([{ ...large, fileName: 'r\u00e9d "1".png' }, { ...IMAGE, origin: 'designPreview' }]).value;
    const draft: StoredDraft = { ...emptyDraft('ssh+h\u00e9', SESSION, 'local:/p'), text: 'say "hi"\n\u2603\ud83d\ude00\\', images, elements: storedElements([ELEMENT]).value, pending: [TERMINAL], refused: [{ ...TERMINAL, text: '\u0000' }] };
    const data = 200_000 + 2 * PNG.length;
    expect(draftChars(draft)).toBe(JSON.stringify(draft).length + data);
    const typed = { ...draft, text: `${draft.text} more` };
    const expected = JSON.stringify(typed).length + data;
    const stringify = vi.spyOn(JSON, 'stringify');
    expect(draftChars(typed)).toBe(expected);
    const produced = stringify.mock.results.reduce((total, result) => total + (typeof result.value === 'string' ? result.value.length : 0), 0);
    stringify.mockRestore();
    expect(produced).toBeLessThan(1_000);
  });

  it('keeps a design preview screenshot\'s origin through a post and a read, and drops an origin it does not know', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [{ ...IMAGE, origin: 'designPreview' }, { ...IMAGE, origin: 'elsewhere' }] });
    expect((await chats.read(PANEL, SESSION))?.images).toEqual([{ ...IMAGE, origin: 'designPreview' }, IMAGE]);
  });

  it('keeps each image\'s file name through a post, the stored record, a launch\'s parse and a read, one blob for one image under two names', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    const named = [{ ...IMAGE, fileName: 'red.png' }, { ...IMAGE, fileName: 'red copy.png' }];
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: named });
    const record = stored.get(`local\n${SESSION}`)!;
    expect(record.images.map((image) => image.fileName)).toEqual(['red.png', 'red copy.png']);
    expect(blobs.size).toBe(1);
    expect(parseStoredDraft(JSON.parse(JSON.stringify({ version: DRAFT_VERSION, ...record })))).toEqual(record);
    expect((await chats.read(PANEL, SESSION))?.images).toEqual(named);
  });

  it('drops a page\'s file name that is empty, too long or holds a control character, keeping the image, and reads back no record holding one', async () => {
    const chats = drafts();
    chats.bound(PANEL, SESSION);
    const bad = ['', 'x'.repeat(MAX_IMAGE_FILE_NAME_CHARS + 1), 'red\n.png', 'red\u0000.png', 'red\u009b.png', 7];
    chats.post(PANEL, { kind: 'images', sessionId: SESSION, images: [...bad.map((fileName) => ({ ...IMAGE, fileName })), { ...IMAGE, fileName: 'x'.repeat(MAX_IMAGE_FILE_NAME_CHARS) }] });
    expect((await chats.read(PANEL, SESSION))?.images).toEqual([...bad.map(() => IMAGE), { ...IMAGE, fileName: 'x'.repeat(MAX_IMAGE_FILE_NAME_CHARS) }]);
    const base = { version: DRAFT_VERSION, ...emptyDraft('local', SESSION, 'local:/p') };
    for (const fileName of bad) expect(parseStoredDraft({ ...base, images: [{ ...STORED_IMAGE[0], fileName }] }), JSON.stringify(fileName)).toBeUndefined();
    expect(parseStoredDraft({ ...base, images: STORED_IMAGE })?.images).toEqual(STORED_IMAGE);
  });

  it('drops and logs a change while the chat\'s project is unknown, which no launch could file', () => {
    const chats = drafts(() => undefined);
    chats.bound(PANEL, SESSION);
    chats.post(PANEL, text(SESSION, 'nowhere'));
    expect(stored.size).toBe(0);
    expect(lines.some((line) => line.includes('project is unknown'))).toBe(true);
  });
});
