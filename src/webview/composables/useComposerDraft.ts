import { computed, onScopeDispose, ref, toRaw, watch, type ComputedRef, type Ref } from 'vue';
import { toast } from 'vue-sonner';
import type { DraftImage, DraftRecord } from '@shared/damocles-bridge';
import type { ElementAttachment } from '@shared/types/browser';
import { MAX_IMAGES_PER_MESSAGE } from '@shared/types/content';
import { i18n } from '@/i18n';
import type { ImageAttachment } from '@/composables/useImageAttachments';
import { useSessionStore } from '@/stores/useSessionStore';

/** The composer's page-held parts, as ChatInput holds them. */
export interface ComposerParts {
  readonly text: Ref<string>;
  readonly images: Ref<ImageAttachment[]>;
  readonly elements: Ref<ElementAttachment[]>;
  readonly draftImages: () => DraftImage[];
  // decodes a stored image without adding it, so a read the page has moved past touches nothing
  readonly decodeImage: (image: DraftImage) => Promise<ImageAttachment>;
  readonly addElement: (element: ElementAttachment) => unknown;
}

export interface ComposerDraft {
  // the composer takes no input: the draft of the conversation it shows is still being read, or the page names another one
  readonly readOnly: ComputedRef<boolean>;
  // main refused the last change as too large to keep, and keeps the draft it stored before
  readonly tooLarge: Ref<boolean>;
  // main could not read the draft: the box takes input and sends, but posts nothing over the draft it never showed
  readonly readFailed: Ref<boolean>;
}

const EMPTY: DraftRecord = { text: '', images: [], elements: [] };

const idsOf = (list: readonly { readonly id: string }[]): string => list.map((each) => each.id).join('\n');

/**
 * Keeps the composer's text, pasted images and element picks in main's draft of the conversation the page shows (docs/invariants.md
 * "Desktop host", drafts): read at mount and whenever the page names another stored conversation, posted whole on each change,
 * never to a core.
 * Without the bridge's draft methods (VS Code) it does nothing.
 */
export function useComposerDraft(parts: ComposerParts): ComposerDraft {
  const bridge = window.damoclesBridge;
  const tooLarge = ref(false);
  const readFailed = ref(false);
  if (!bridge?.saveDraft || !bridge.readDraft) return { readOnly: computed(() => false), tooLarge, readFailed };
  const save = bridge.saveDraft.bind(bridge);
  const read = bridge.readDraft.bind(bridge);

  const sessions = useSessionStore();
  // the conversation whose draft the composer holds, once read
  const held = ref<string | null>(null);
  const ready = ref(false);
  // what main stores of each part, so only a change posts
  const stored = { text: '', images: '', elements: '' };
  let reading = 0;

  const target = (): string | null => sessions.resumingSessionId ?? sessions.sendTargetSessionId;
  // a post names the send target, so posts wait until the page sends to the conversation the composer holds
  const settled = computed(() => ready.value && sessions.sendTargetSessionId === held.value);

  function sync(): void {
    if (!settled.value) return;
    const sessionId = held.value;
    if (parts.text.value !== stored.text) {
      stored.text = parts.text.value;
      save({ kind: 'text', sessionId, text: stored.text });
    }
    const images = idsOf(parts.images.value);
    if (images !== stored.images) {
      stored.images = images;
      save({ kind: 'images', sessionId, images: parts.draftImages() });
    }
    const elements = idsOf(parts.elements.value);
    if (elements !== stored.elements) {
      stored.elements = elements;
      save({ kind: 'elements', sessionId, elements: parts.elements.value.map((element) => toRaw(element)) });
    }
  }

  // Whatever reached the composer while it read (a prompt core gave back, a pick) goes after the stored draft, in one step.
  function apply(record: DraftRecord, restored: readonly ImageAttachment[]): void {
    const text = parts.text.value;
    const images = parts.images.value;
    const elements = parts.elements.value;
    parts.text.value = record.text && text ? `${record.text}\n\n${text}` : record.text || text;
    stored.text = record.text;
    parts.images.value = restored.slice(0, MAX_IMAGES_PER_MESSAGE);
    stored.images = idsOf(parts.images.value);
    if (parts.images.value.length + images.length > MAX_IMAGES_PER_MESSAGE) toast.error(i18n.global.t('imageAttachment.maxAllowed', { n: MAX_IMAGES_PER_MESSAGE }));
    parts.images.value = [...parts.images.value, ...images].slice(0, MAX_IMAGES_PER_MESSAGE);
    parts.elements.value = [];
    for (const element of record.elements) parts.addElement(element);
    stored.elements = idsOf(parts.elements.value);
    for (const element of elements) parts.addElement(element);
  }

  async function hydrate(sessionId: string | null, swap: boolean): Promise<void> {
    sync();
    const turn = ++reading;
    ready.value = false;
    readFailed.value = false;
    held.value = sessionId;
    // the composer held another conversation's draft, which main keeps
    if (swap) {
      parts.text.value = '';
      parts.images.value = [];
      parts.elements.value = [];
    }
    let record: DraftRecord | null;
    try {
      record = await read(sessionId);
    } catch (error) {
      if (turn !== reading) return;
      // main could not say what the conversation holds: the box opens, and ready stays false so nothing overwrites that draft
      console.error('[drafts] reading the draft failed:', error);
      readFailed.value = true;
      return;
    }
    if (turn !== reading) return;
    const draft = record ?? EMPTY;
    const restored = await Promise.all(draft.images.map((block) => parts.decodeImage(block)));
    if (turn !== reading) return;
    apply(draft, restored);
    ready.value = true;
    sync();
  }

  void hydrate(target(), false);

  watch(target, (next) => {
    if (next === held.value) return;
    if (sessions.resumingSessionId === null) {
      if (held.value === null) {
        // a new chat's session starting: main files its id under the new chat, so the box and any read stay
        if (next === sessions.currentSessionId) held.value = next;
        // a stored conversation a replay names (its sessionCleared) has a draft of its own to read
        else void hydrate(next, false);
        return;
      }
      // a clear keeps the box; before the read resolved (a failed restore) main never binds the old conversation, so read the new chat's
      if (next === null) {
        if (ready.value) held.value = null;
        else void hydrate(null, false);
        return;
      }
    }
    void hydrate(next, true);
  });
  watch(settled, sync);
  watch([parts.text, () => idsOf(parts.images.value), () => idsOf(parts.elements.value)], sync);

  const unlisten = bridge.onDraftStatus?.((status) => {
    tooLarge.value = status.tooLarge;
  });
  // a read still in flight ends with the composer, so its answer changes nothing
  onScopeDispose(() => {
    reading += 1;
    unlisten?.();
  });

  return { readOnly: computed(() => !settled.value && !readFailed.value), tooLarge, readFailed };
}
