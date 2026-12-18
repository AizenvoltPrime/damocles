// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ChatInput from '../ChatInput.vue';
import { i18n } from '@/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionStore } from '@/stores/useSessionStore';
import type { DamoclesBridge, DraftPart, DraftRecord, DraftStatus } from '@shared/damocles-bridge';
import { MAX_PENDING_TERMINAL_ATTACHMENTS, type RestoredAttachmentRefusal } from '@shared/types/chat-attachment';
import type { TerminalAttachmentInfo } from '@shared/types/terminal-attachment';

const terminal = (id: string): TerminalAttachmentInfo => ({
  id, kind: 'terminal', source: 'command', commandLine: `npm test ${id}`, exitCode: 0, terminalTitle: 'bash', lineCount: 3, omittedLines: 0, preview: 'ok',
});

let wrapper: VueWrapper | undefined;
let saved: DraftPart[];
let answer: (record: DraftRecord | null) => void;
let status: ((next: DraftStatus) => void) | undefined;

function composer(stubs: Record<string, boolean> = { ImageThumbnailStrip: true }): VueWrapper {
  wrapper = mount(ChatInput, {
    props: { isProcessing: false, permissionMode: 'default', dangerouslySkipPermissions: false },
    global: { plugins: [i18n], stubs: { ElementAttachmentStrip: true, ...stubs } },
    attachTo: document.body,
  });
  return wrapper;
}

function draftBridge(readDraft?: () => Promise<DraftRecord | null>): void {
  window.damoclesBridge = {
    postMessage: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    getHost: () => undefined,
    onHost: () => () => {},
    getOffline: () => undefined,
    getConnection: () => undefined,
    onConnection: () => () => {},
    getHostNames: () => undefined,
    onHostNames: () => () => {},
    saveDraft: (part: DraftPart) => void saved.push(part),
    readDraft: readDraft ?? (() => new Promise<DraftRecord | null>((resolve) => { answer = resolve; })),
    onDraftStatus: (listener: (next: DraftStatus) => void) => {
      status = listener;
      return () => {};
    },
  } as unknown as DamoclesBridge;
}

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
  saved = [];
  status = undefined;
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  delete window.damoclesBridge;
  vi.unstubAllGlobals();
});

describe('the composer\'s attachment count', () => {
  it('shows the count without the draft bridge (VS Code) too, at the cap', async () => {
    const ui = useUIStore();
    ui.setTerminalAttachments(Array.from({ length: MAX_PENDING_TERMINAL_ATTACHMENTS }, (_, at) => terminal(`t${at}`)));
    const input = composer();
    await input.vm.$nextTick();
    expect(input.get('[data-testid="composer-attachment-count"]').text()).toBe('8 of 8 attachments');
  });

  it('shows "8 of 8 attachments" in the warning tone while core holds the most it takes, and nothing below that', async () => {
    draftBridge();
    const ui = useUIStore();
    ui.setTerminalAttachments(Array.from({ length: MAX_PENDING_TERMINAL_ATTACHMENTS - 1 }, (_, at) => terminal(`t${at}`)));
    const input = composer();
    await input.vm.$nextTick();
    expect(input.find('[data-testid="composer-attachment-count"]').exists()).toBe(false);
    ui.setTerminalAttachments(Array.from({ length: MAX_PENDING_TERMINAL_ATTACHMENTS }, (_, at) => terminal(`t${at}`)));
    await input.vm.$nextTick();
    const count = input.get('[data-testid="composer-attachment-count"]');
    expect(count.text()).toBe('8 of 8 attachments');
    expect(count.classes()).toContain('text-(--d-warning-text)');
  });
});

describe('the restore notice in the composer', () => {
  const artifact: RestoredAttachmentRefusal = { id: 'r1', attachment: { id: 'r1', kind: 'artifact', artifactId: 'a1', title: 'Release checklist' }, reason: { message: 'The artifact was deleted.' }, retry: null };
  const ciJob: RestoredAttachmentRefusal = {
    id: 'r2',
    attachment: { id: 'r2', kind: 'ci', provider: 'gitlab', serverName: 'gitlab.com', pipelineNumber: 4182, job: 'build #4182', state: 'failed', lineCount: 3, omittedLines: 0, preview: 'x' },
    reason: { message: 'A message holds at most {0} attachments. Remove one to attach another.', args: [MAX_PENDING_TERMINAL_ATTACHMENTS] },
    retry: 'retry',
  };
  const status = (input: VueWrapper) => input.get('[role="status"]');

  it('sits above the composer, outside the status region and every scope root, as a group named by its heading, and gives focus back to the message box', async () => {
    const ui = useUIStore();
    ui.setTerminalAttachments([], [artifact]);
    const input = composer();
    await input.vm.$nextTick();
    const notice = input.get('[data-testid="restore-notice"]').element;
    expect(notice.closest('[role="status"]')).toBeNull();
    expect(notice.getAttribute('role')).toBe('group');
    expect(document.getElementById(notice.getAttribute('aria-labelledby')!)?.textContent).toBe('1 attachment could not be restored to this draft.');
    expect(notice.closest('[data-theme-scope]')).toBeNull();
    expect(notice.querySelector('[data-theme-scope]')).toBeNull();
    expect(status(input).element.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(notice.compareDocumentPosition(input.get('[data-testid="composer"]').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    (notice.querySelector('[aria-label="Remove Release checklist"]') as HTMLElement).focus();
    (notice.querySelector('[aria-label="Remove Release checklist"]') as HTMLElement).click();
    ui.setTerminalAttachments([], []);
    await flushPromises();
    expect(document.activeElement).toBe(input.get('textarea').element);
  });

  it('has the status region say the heading when the notice appears, core\'s reason when a Retry is refused, and nothing on a removal', async () => {
    const ui = useUIStore();
    const input = composer();
    await input.vm.$nextTick();
    expect(status(input).text()).toBe('');

    ui.setTerminalAttachments([], [artifact, ciJob]);
    await input.vm.$nextTick();
    expect(status(input).text()).toBe('2 attachments could not be restored to this draft.');
    expect(status(input).findAll('button')).toHaveLength(0);

    ui.setTerminalAttachments([], [ciJob]);
    await input.vm.$nextTick();
    expect(status(input).text()).toBe('');

    ui.setTerminalAttachments([], [{ ...ciJob, failed: true }]);
    await input.vm.$nextTick();
    expect(status(input).text()).toBe('A message holds at most 8 attachments. Remove one to attach another.');

    ui.setTerminalAttachments([], []);
    await input.vm.$nextTick();
    expect(status(input).text()).toBe('');
  });

  it('has the status region say core\'s reason when a Re-attach is refused', async () => {
    const ui = useUIStore();
    const mcp: RestoredAttachmentRefusal = { id: 'r3', attachment: { id: 'r3', kind: 'mcpResource', server: 'docs-server', uri: 'docs://auth-flow.md', name: 'auth-flow.md' }, retry: 'reattach' };
    ui.setTerminalAttachments([], [mcp]);
    const input = composer();
    await input.vm.$nextTick();
    ui.setTerminalAttachments([], [{ ...mcp, reason: { message: 'MCP server {0} is not available in this chat.', args: ['docs-server'] }, failed: true }]);
    await input.vm.$nextTick();
    expect(status(input).text()).toBe('MCP server docs-server is not available in this chat.');
  });
});

describe('the composer\'s draft', () => {
  it('takes input at once in VS Code, which keeps no drafts', () => {
    const input = composer();
    expect(input.get('textarea').attributes('readonly')).toBeUndefined();
  });

  it('is read-only until main\'s draft is read, sends nothing meanwhile, and puts a prompt core gave back after the draft', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const input = composer();
    const textarea = input.get('textarea');
    expect(textarea.attributes('readonly')).toBeDefined();
    expect(textarea.attributes('aria-busy')).toBe('true');
    (input.vm as unknown as { restoreQueued: (blocks: unknown[]) => void }).restoreQueued([{ type: 'text', text: 'held prompt' }]);
    textarea.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(input.emitted('send')).toBeUndefined();

    answer({ text: 'kept draft', images: [], elements: [] });
    await flushPromises();
    expect(textarea.attributes('readonly')).toBeUndefined();
    expect((textarea.element as HTMLTextAreaElement).value).toBe('kept draft\n\nheld prompt');
    expect(saved).toEqual([{ kind: 'text', sessionId: 's1', text: 'kept draft\n\nheld prompt' }]);
  });

  it('says it is loading the draft and disables Send while the draft is read', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const input = composer();
    const textarea = input.get('textarea');
    expect(textarea.attributes('placeholder')).toBe('Loading draft…');
    (input.vm as unknown as { restoreQueued: (blocks: unknown[]) => void }).restoreQueued([{ type: 'text', text: 'held prompt' }]);
    await input.vm.$nextTick();
    expect(input.get('[data-testid="composer-send"]').attributes('disabled')).toBeDefined();
    expect(input.get('[data-testid="composer-attach"]').attributes('disabled')).toBeDefined();

    answer({ text: '', images: [], elements: [] });
    await flushPromises();
    expect(textarea.attributes('placeholder')).toBe('Ask Damocles anything… (@ to mention, / for commands)');
    expect(input.get('[data-testid="composer-send"]').attributes('disabled')).toBeUndefined();
    expect(input.get('[data-testid="composer-attach"]').attributes('disabled')).toBeUndefined();
  });

  it('takes no Enter, Shift+Enter or prompt history while the draft is read, and lets caret keys through', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();
    const post = vi.spyOn(api, 'postMessage').mockImplementation(() => {});
    const input = composer();
    const textarea = input.get('textarea').element as HTMLTextAreaElement;
    const press = (key: string, shiftKey = false): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
      textarea.dispatchEvent(event);
      return event;
    };
    expect(press('Enter', true).defaultPrevented).toBe(true);
    expect(press('Enter').defaultPrevented).toBe(true);
    expect(press('ArrowUp').defaultPrevented).toBe(false);
    expect(press('ArrowDown').defaultPrevented).toBe(false);
    await flushPromises();
    expect(textarea.value).toBe('');
    expect(post.mock.calls.map(([message]) => (message as { type: string }).type)).not.toContain('requestPromptHistory');
    expect(input.emitted('send')).toBeUndefined();

    answer({ text: 'kept draft', images: [], elements: [] });
    await flushPromises();
    expect(saved).toEqual([]);
    post.mockRestore();
  });

  it('opens the box and says the draft could not be read when main fails to read it, sending but keeping nothing', async () => {
    useSessionStore().setResumedSession('s1');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    draftBridge(() => Promise.reject(new Error('not bound')));
    const input = composer();
    await flushPromises();
    const textarea = input.get('textarea');
    expect(textarea.attributes('readonly')).toBeUndefined();
    const failed = input.get('[data-testid="composer-draft-read-failed"]');
    expect(failed.text()).toBe('This chat\'s draft could not be read, so changes here are not kept.');
    expect(failed.element.closest('[role="status"]')).not.toBeNull();
    await textarea.setValue('typed anyway');
    textarea.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(input.emitted('send')?.[0]?.[0]).toBe('typed anyway');
    expect(saved).toEqual([]);
    error.mockRestore();
  });

  it('keeps a queued message\'s text and image together in the draft of the conversation it was typed for when core returns it on a resume', async () => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const sessions = useSessionStore();
    sessions.setResumedSession('A');
    draftBridge();
    const input = composer();
    answer({ text: '', images: [], elements: [] });
    await flushPromises();

    // core's queueCancelled with returnToInput, then resumeAccepted for B
    (input.vm as unknown as { restoreQueued: (blocks: unknown[]) => void }).restoreQueued([
      { type: 'text', text: 'queued' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    ]);
    await input.vm.$nextTick();
    sessions.setResumingSession('B');
    await flushPromises();
    answer({ text: 'draft of B', images: [], elements: [] });
    await flushPromises();
    sessions.setResumingSession(null);
    sessions.setResumedSession('B');
    await flushPromises();

    expect(saved).toEqual([
      { kind: 'text', sessionId: 'A', text: 'queued' },
      { kind: 'images', sessionId: 'A', images: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
    ]);
    expect((input.get('textarea').element as HTMLTextAreaElement).value).toBe('draft of B');
  });

  it('labels a restored image\'s chip with its file name, a preview screenshot by its origin, and posts the name back with the image', async () => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } } as const;
    // happy-dom decodes no image, so a loaded one is stood in for.
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    });
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const input = composer({ ImageLightbox: true });
    answer({ text: '', images: [{ ...block, fileName: 'red.png' }, { ...block, origin: 'designPreview' }], elements: [] });
    await flushPromises();
    const chips = input.findAll('[data-testid="composer-image-attachment"]');
    expect(chips.map((chip) => chip.text())).toEqual([expect.stringContaining('red.png'), expect.stringContaining('Preview screenshot')]);

    await chips[1]!.get('button[aria-label]').trigger('click');
    await flushPromises();
    expect(saved).toEqual([{ kind: 'images', sessionId: 's1', images: [{ ...block, fileName: 'red.png' }] }]);
  });

  it('posts the emptied text when a send clears the box', async () => {
    useSessionStore().setResumedSession('s1');
    draftBridge();
    const input = composer();
    answer({ text: 'send me', images: [], elements: [] });
    await flushPromises();
    input.get('textarea').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(input.emitted('send')?.[0]?.[0]).toBe('send me');
    expect(saved).toEqual([{ kind: 'text', sessionId: 's1', text: '' }]);
  });

  it('says so while main refuses the draft as too large to keep', async () => {
    draftBridge();
    const input = composer();
    answer(null);
    await flushPromises();
    expect(input.find('[data-testid="composer-draft-too-large"]').exists()).toBe(false);
    status!({ tooLarge: true });
    await input.vm.$nextTick();
    expect(input.get('[data-testid="composer-draft-too-large"]').text()).toContain('This draft is too large to keep.');
    expect(input.get('[data-testid="composer-draft-too-large"]').element.closest('[role="status"]')).not.toBeNull();
    status!({ tooLarge: false });
    await input.vm.$nextTick();
    expect(input.find('[data-testid="composer-draft-too-large"]').exists()).toBe(false);
  });
});
