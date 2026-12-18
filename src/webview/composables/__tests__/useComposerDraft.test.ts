// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref, type EffectScope } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import type { DamoclesBridge, DraftPart, DraftRecord, DraftStatus } from '@shared/damocles-bridge';
import type { ElementAttachment } from '@shared/types/browser';
import { MAX_IMAGES_PER_MESSAGE, type UserImageBlock } from '@shared/types/content';
import { toast } from 'vue-sonner';
import type { ImageAttachment } from '@/composables/useImageAttachments';
import { useComposerDraft } from '@/composables/useComposerDraft';
import { useSessionStore } from '@/stores/useSessionStore';

interface Reading {
  readonly sessionId: string | null;
  resolve(record: DraftRecord | null): void;
}

let scope: EffectScope | undefined;
let reads: Reading[];
let saved: DraftPart[];
let statusListener: ((status: DraftStatus) => void) | undefined;
// how long a stored image takes to decode; a test holds one back
let decoding: (block: UserImageBlock) => Promise<void>;

const image = (data: string): UserImageBlock => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
const element = (id: string): ElementAttachment => ({ id, selector: `#${id}` } as unknown as ElementAttachment);

function draftBridge(methods: Partial<Pick<DamoclesBridge, 'saveDraft' | 'readDraft' | 'onDraftStatus'>> = {
  saveDraft: (part) => void saved.push(part),
  readDraft: (sessionId) => new Promise((resolve) => reads.push({ sessionId, resolve })),
  onDraftStatus: (listener) => {
    statusListener = listener;
    return () => { statusListener = undefined; };
  },
}): void {
  window.damoclesBridge = { postMessage: vi.fn(), onMessage: vi.fn(() => () => {}), ...methods } as unknown as DamoclesBridge;
}

function composer() {
  const text = ref('');
  const images = ref<ImageAttachment[]>([]);
  const elements = ref<ElementAttachment[]>([]);
  let seq = 0;
  const parts = {
    text,
    images,
    elements,
    draftImages: (): UserImageBlock[] => images.value.map((each) => image(each.base64Data)),
    decodeImage: async (block: UserImageBlock): Promise<ImageAttachment> => {
      await decoding(block);
      return { id: `img-${++seq}`, dataUrl: '', base64Data: block.source.data, mediaType: block.source.media_type, width: 1, height: 1 };
    },
    // as useImageAttachments' addFromFile: decode, then push into whatever list the composer holds by then
    addImage: async (block: UserImageBlock): Promise<void> => {
      await decoding(block);
      images.value.push({ id: `img-${++seq}`, dataUrl: '', base64Data: block.source.data, mediaType: block.source.media_type, width: 1, height: 1 });
    },
    addElement: (picked: ElementAttachment): boolean => {
      elements.value.push(picked);
      return true;
    },
  };
  scope = effectScope();
  const draft = scope.run(() => useComposerDraft(parts))!;
  return { ...parts, draft };
}

// readDraft's answer runs through awaits before the composer opens
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await nextTick();
}

beforeEach(() => {
  setActivePinia(createPinia());
  reads = [];
  saved = [];
  statusListener = undefined;
  decoding = async () => {};
});

afterEach(() => {
  scope?.stop();
  scope = undefined;
  delete window.damoclesBridge;
});

describe('useComposerDraft', () => {
  it('is inert without the bridge\'s draft methods, as in VS Code: never read-only and posting nothing', async () => {
    draftBridge({ saveDraft: (part) => void saved.push(part) });
    const { text, draft } = composer();
    expect(draft.readOnly.value).toBe(false);
    text.value = 'typed';
    await nextTick();
    expect(draft.readOnly.value).toBe(false);
    expect(draft.tooLarge.value).toBe(false);
    expect(saved).toEqual([]);
  });

  it('is inert with no desktop bridge at all', async () => {
    const { text, draft } = composer();
    text.value = 'typed';
    await nextTick();
    expect(draft.readOnly.value).toBe(false);
  });

  it('stays read-only until readDraft for the send target resolves, then shows the stored draft without posting it back', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const { text, images, elements, draft } = composer();
    expect(draft.readOnly.value).toBe(true);
    expect(reads.map((read) => read.sessionId)).toEqual(['s1']);
    reads[0]!.resolve({ text: 'kept text', images: [image('AAA')], elements: [element('e1')] });
    await settle();
    expect(draft.readOnly.value).toBe(false);
    expect(text.value).toBe('kept text');
    expect(images.value.map((each) => each.base64Data)).toEqual(['AAA']);
    expect(elements.value.map((each) => each.id)).toEqual(['e1']);
    expect(saved).toEqual([]);
  });

  it('opens empty when main holds no draft', async () => {
    draftBridge();
    const { text, draft } = composer();
    expect(reads.map((read) => read.sessionId)).toEqual([null]);
    reads[0]!.resolve(null);
    await settle();
    expect(draft.readOnly.value).toBe(false);
    expect(text.value).toBe('');
    expect(saved).toEqual([]);
  });

  it('posts each part when it changes, with no debounce, each naming the send target', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const { text, addImage, addElement } = composer();
    reads[0]!.resolve(null);
    await settle();
    text.value = 'a';
    await nextTick();
    text.value = 'ab';
    await nextTick();
    await addImage(image('IMG'));
    await nextTick();
    addElement(element('e1'));
    await nextTick();
    expect(saved).toEqual([
      { kind: 'text', sessionId: 's1', text: 'a' },
      { kind: 'text', sessionId: 's1', text: 'ab' },
      { kind: 'images', sessionId: 's1', images: [image('IMG')] },
      { kind: 'elements', sessionId: 's1', elements: [element('e1')] },
    ]);
  });

  it('posts the emptied parts when a send clears the composer', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const { text, images, elements, draft } = composer();
    reads[0]!.resolve({ text: 'kept', images: [image('AAA')], elements: [element('e1')] });
    await settle();
    expect(draft.readOnly.value).toBe(false);
    text.value = '';
    images.value = [];
    elements.value = [];
    await nextTick();
    expect(saved).toEqual([
      { kind: 'text', sessionId: 's1', text: '' },
      { kind: 'images', sessionId: 's1', images: [] },
      { kind: 'elements', sessionId: 's1', elements: [] },
    ]);
  });

  it('puts what arrived during the read after the stored draft, and posts the result', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const { text, draft } = composer();
    // a held prompt core gave back before the read resolved
    text.value = 'returned prompt';
    await nextTick();
    expect(saved).toEqual([]);
    reads[0]!.resolve({ text: 'kept', images: [], elements: [] });
    await settle();
    expect(draft.readOnly.value).toBe(false);
    expect(text.value).toBe('kept\n\nreturned prompt');
    expect(saved).toEqual([{ kind: 'text', sessionId: 's1', text: 'kept\n\nreturned prompt' }]);
  });

  it('keeps the composer when a new chat\'s first send gives it a session id, reading nothing again', async () => {
    draftBridge();
    const sessions = useSessionStore();
    const { text, draft } = composer();
    reads[0]!.resolve(null);
    await settle();
    sessions.setCurrentSession('s-new');
    await nextTick();
    expect(reads).toHaveLength(1);
    expect(draft.readOnly.value).toBe(false);
    text.value = 'next';
    await nextTick();
    expect(saved).toEqual([{ kind: 'text', sessionId: 's-new', text: 'next' }]);
  });

  it('keeps reading a new chat\'s draft when its unwritten session starts mid-read, keeping what arrived meanwhile', async () => {
    const sessions = useSessionStore();
    draftBridge();
    const { text, draft } = composer();
    // a worktree chat's held first prompt, given back before the read resolved
    text.value = 'held prompt';
    sessions.setCurrentSession('unwritten');
    sessions.setResumedSession('unwritten');
    await nextTick();
    expect(reads.map((read) => read.sessionId)).toEqual([null]);
    reads[0]!.resolve({ text: 'kept', images: [], elements: [] });
    await settle();
    expect(draft.readOnly.value).toBe(false);
    expect(text.value).toBe('kept\n\nheld prompt');
    expect(saved).toEqual([{ kind: 'text', sessionId: 'unwritten', text: 'kept\n\nheld prompt' }]);
  });

  it('reads the new conversation\'s draft when a restore that never bound its conversation opens a new one instead', async () => {
    const sessions = useSessionStore();
    sessions.setResumedSession('X');
    draftBridge();
    const { text, draft } = composer();
    expect(reads.map((read) => read.sessionId)).toEqual(['X']);
    // the restore failed: an unnamed sessionCleared, then the new conversation's unwritten session; main never binds X
    sessions.setResumedSession(null);
    await nextTick();
    sessions.setCurrentSession('Y');
    sessions.setResumedSession('Y');
    await nextTick();
    expect(reads.map((read) => read.sessionId)).toEqual(['X', null]);
    reads[1]!.resolve(null);
    await settle();
    expect(draft.readOnly.value).toBe(false);
    text.value = 'typed';
    await nextTick();
    expect(saved).toEqual([{ kind: 'text', sessionId: 'Y', text: 'typed' }]);
  });

  it('keeps the box as it is on a clear once the draft is read', async () => {
    const sessions = useSessionStore();
    sessions.setResumedSession('X');
    draftBridge();
    const { text } = composer();
    reads[0]!.resolve({ text: 'kept', images: [], elements: [] });
    await settle();
    sessions.setResumedSession(null);
    await nextTick();
    expect(reads).toHaveLength(1);
    expect(text.value).toBe('kept');
  });

  it('swaps drafts on a resume to another conversation, posting nothing until the page names it', async () => {
    const sessions = useSessionStore();
    sessions.setResumedSession('A');
    draftBridge();
    const { text, images, elements, draft } = composer();
    reads[0]!.resolve({ text: 'draft of A', images: [image('AAA')], elements: [element('a1')] });
    await settle();

    sessions.setResumingSession('B');
    await nextTick();
    expect(reads.map((read) => read.sessionId)).toEqual(['A', 'B']);
    expect(draft.readOnly.value).toBe(true);
    expect(text.value).toBe('');
    expect(images.value).toEqual([]);
    expect(elements.value).toEqual([]);

    reads[1]!.resolve({ text: 'draft of B', images: [], elements: [] });
    await settle();
    expect(text.value).toBe('draft of B');
    // the page still sends to A until the replay names B
    expect(draft.readOnly.value).toBe(true);
    sessions.setResumingSession(null);
    sessions.setCurrentSession(null);
    sessions.setResumedSession('B');
    await nextTick();
    expect(draft.readOnly.value).toBe(false);
    text.value = 'draft of B, edited';
    await nextTick();
    expect(saved).toEqual([{ kind: 'text', sessionId: 'B', text: 'draft of B, edited' }]);
  });

  it('swaps drafts on a new chat\'s resume of a stored conversation', async () => {
    const sessions = useSessionStore();
    draftBridge();
    const { text } = composer();
    reads[0]!.resolve({ text: 'new chat draft', images: [], elements: [] });
    await settle();
    sessions.setResumingSession('B');
    await nextTick();
    expect(reads.map((read) => read.sessionId)).toEqual([null, 'B']);
    expect(text.value).toBe('');
  });

  it('drops an answer for a conversation the page has moved past', async () => {
    const sessions = useSessionStore();
    sessions.setResumedSession('A');
    draftBridge();
    const { text } = composer();
    sessions.setResumingSession('B');
    await nextTick();
    reads[0]!.resolve({ text: 'draft of A', images: [], elements: [] });
    reads[1]!.resolve({ text: 'draft of B', images: [], elements: [] });
    await settle();
    expect(text.value).toBe('draft of B');
  });

  it('takes input when main cannot read the draft, but keeps none of it, so nothing overwrites a draft the page never showed', async () => {
    useSessionStore().setResumedSession('s1');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    draftBridge({ saveDraft: (part) => void saved.push(part), readDraft: () => Promise.reject(new Error('not bound')) });
    const { text, draft } = composer();
    expect(draft.readFailed.value).toBe(false);
    await settle();
    expect(draft.readOnly.value).toBe(false);
    expect(draft.readFailed.value).toBe(true);
    text.value = 'typed';
    await nextTick();
    expect(saved).toEqual([]);
    expect(error).toHaveBeenCalledWith('[drafts] reading the draft failed:', expect.any(Error));
    error.mockRestore();
  });

  it('drops a read that answers after the composer is gone, posting nothing', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const { text } = composer();
    // a prompt core gave back during the read
    text.value = 'returned prompt';
    scope!.stop();
    reads[0]!.resolve(null);
    await settle();
    expect(text.value).toBe('returned prompt');
    expect(saved).toEqual([]);
  });

  it('reads a stored conversation a replay names while the box holds none, rather than adopting it unread', async () => {
    const sessions = useSessionStore();
    draftBridge();
    const { text, draft } = composer();
    reads[0]!.resolve(null);
    await settle();
    // a replay's named sessionCleared: the page sends to X, which no session start made
    sessions.setResumedSession('X');
    await nextTick();
    expect(reads.map((read) => read.sessionId)).toEqual([null, 'X']);
    expect(draft.readOnly.value).toBe(true);
    reads[1]!.resolve({ text: 'draft of X', images: [], elements: [] });
    await settle();
    expect(draft.readOnly.value).toBe(false);
    expect(text.value).toBe('draft of X');
    expect(saved).toEqual([]);
  });

  it('says so when images that arrived during the read pass the per-message limit', async () => {
    useSessionStore().setResumedSession('s1');
    const error = vi.spyOn(toast, 'error').mockImplementation(() => 0);
    draftBridge();
    const { images, addImage } = composer();
    await addImage(image('LATE'));
    reads[0]!.resolve({ text: '', images: Array.from({ length: MAX_IMAGES_PER_MESSAGE }, (_, at) => image(`S${at}`)), elements: [] });
    await settle();
    expect(images.value).toHaveLength(MAX_IMAGES_PER_MESSAGE);
    expect(error).toHaveBeenCalledWith(`Maximum ${MAX_IMAGES_PER_MESSAGE} images allowed`);
    error.mockRestore();
  });

  it('puts no image of a conversation the page moved past into the next one\'s draft', async () => {
    const sessions = useSessionStore();
    sessions.setResumedSession('A');
    let release: () => void = () => {};
    decoding = (block) => (block.source.data === 'B-IMG' ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve());
    draftBridge();
    const { images } = composer();
    reads[0]!.resolve(null);
    await settle();

    sessions.setResumingSession('B');
    await nextTick();
    reads[1]!.resolve({ text: '', images: [image('B-IMG')], elements: [] });
    await settle();
    sessions.setResumingSession('C');
    await nextTick();
    release();
    await settle();
    expect(images.value).toEqual([]);
    reads[2]!.resolve({ text: 'draft of C', images: [image('C-IMG')], elements: [] });
    await settle();
    sessions.setResumingSession(null);
    sessions.setResumedSession('C');
    await settle();
    expect(images.value.map((each) => each.base64Data)).toEqual(['C-IMG']);
    expect(saved).toEqual([]);
  });

  it('follows main\'s draft status, which says when the draft is too large to keep', async () => {
    draftBridge();
    const { draft } = composer();
    expect(draft.tooLarge.value).toBe(false);
    statusListener!({ tooLarge: true });
    expect(draft.tooLarge.value).toBe(true);
    statusListener!({ tooLarge: false });
    expect(draft.tooLarge.value).toBe(false);
    scope!.stop();
    expect(statusListener).toBeUndefined();
  });
});
