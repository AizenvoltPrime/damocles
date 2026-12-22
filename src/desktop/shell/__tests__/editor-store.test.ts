// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { ShellDocumentContent, ShellEditorState, ShellEditorTab } from '../../preload/shell-channels';
import { setEditorPaneElement } from '../editor/editor-pane-element';
import { AUTO_SAVE_DELAY_MS, createEditorStore, type ShellMonacoModule } from '../editor/editor-store';
import { EDITOR_STATE, fakeShellApi } from './fakes';

interface FakeChange { rangeOffset: number; rangeLength: number; text: string }
type FakeListener = (event: { changes: FakeChange[] }) => void;
// Monaco's change event for a text replaced by another: the one span between their common start and end.
const changeOf = (before: string, after: string): FakeChange => {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { rangeOffset: start, rangeLength: before.length - start - end, text: after.slice(start, after.length - end) };
};

// A Monaco model double: the store only reads and replaces whole text, sets the EOL and listens for changes.
class FakeModel {
  text: string;
  eol = 'LF';
  disposed = false;
  readonly listeners: FakeListener[] = [];
  options = { tabSize: 4, indentSize: 4, insertSpaces: true };
  language: string;
  readonly uri: FakeUri;
  constructor(text: string, language: string, uri: FakeUri) {
    this.text = text;
    this.language = language;
    this.uri = uri;
  }
  getValue(): string { return this.eol === 'CRLF' ? this.text.replace(/\r?\n/g, '\r\n') : this.text; }
  setEOL(eol: number): void { this.eol = eol === 1 ? 'CRLF' : 'LF'; }
  getEndOfLineSequence(): number { return this.eol === 'CRLF' ? 1 : 0; }
  getLanguageId(): string { return this.language; }
  getOptions(): { tabSize: number; indentSize: number; insertSpaces: boolean } { return this.options; }
  onDidChangeContent(listener: FakeListener): { dispose(): void } {
    this.listeners.push(listener);
    return { dispose: () => {} };
  }
  updateOptions(options: Partial<FakeModel['options']>): void { this.options = { ...this.options, ...options }; }
  detectIndentation(): void {}
  getFullModelRange(): { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } {
    const lines = this.text.split('\n');
    return { startLineNumber: 1, startColumn: 1, endLineNumber: lines.length, endColumn: (lines[lines.length - 1]?.length ?? 0) + 1 };
  }
  // The store either replaces the whole text (a range from 1:1) or appends at the end.
  pushEditOperations(_selections: unknown, [edit]: Array<{ range: { startLineNumber: number; startColumn: number }; text: string }>): void {
    const replace = edit!.range.startLineNumber === 1 && edit!.range.startColumn === 1;
    this.type(replace ? edit!.text : this.text + edit!.text);
  }
  /** A keystroke: the user's edit, which the store reports. */
  type(text: string): void {
    const changes = [changeOf(this.text, text)];
    this.text = text;
    for (const listener of this.listeners) listener({ changes });
  }
  dispose(): void { this.disposed = true; }
  isDisposed(): boolean { return this.disposed; }
}

interface FakeUri { readonly path: string; toString(): string }
const models: FakeModel[] = [];
const monacoModule = {
  useMonaco: () => ({
    Uri: {
      from: (parts: { scheme: string; authority?: string; path: string }): FakeUri => ({ path: parts.path, toString: () => `${parts.scheme}://${parts.authority ?? ''}${parts.path}` }),
      file: (fsPath: string): FakeUri => ({ path: `/${fsPath.replace(/\\/g, '/')}`, toString: () => `file:///${fsPath}` }),
      parse: (value: string): FakeUri => ({ path: value, toString: () => value }),
    },
    editor: {
      EndOfLineSequence: { LF: 0, CRLF: 1 },
      createModel: (text: string, language: string, uri: FakeUri) => {
        // As Monaco's ModelService: one live model per URI.
        if (models.some((other) => !other.disposed && other.uri.toString() === uri.toString())) throw new Error('ModelService: Cannot add model because it already exists!');
        const model = new FakeModel(text, language, uri);
        models.push(model);
        return model;
      },
      setModelLanguage: (model: FakeModel, language: string) => { model.language = language; },
    },
  }),
  settingsModelUri: (scope: string, documentId: string) => `inmemory://damocles/settings/${scope}/${documentId}.json`,
  setWebLinkOpener: (open: (url: string) => void) => { webLinkOpener = open; },
} as unknown as ShellMonacoModule;
// the handler the store set for the editors' web links
let webLinkOpener: ((url: string) => void) | undefined;

const tab = (overrides: Partial<ShellEditorTab> & { id: string }): ShellEditorTab => ({
  kind: 'code', title: 'a.ts', displayPath: 'a.ts', dirty: false, readOnly: false, conflict: false, documentId: `doc-${overrides.id}`, ...overrides,
});
const text = (documentId: string, value: string, version = 1, eol: '\n' | '\r\n' = '\n', editSeq = 0): ShellDocumentContent =>
  ({ kind: 'text', documentId, version, editSeq, text: value, languageId: 'typescript', eol, encoding: 'utf8', bom: false });
// Every document a tab shows is named after the tab unless documents says otherwise.
const state = (
  tabs: ShellEditorTab[],
  activeTabId: string | null = tabs[0]?.id ?? null,
  settings: Partial<ShellEditorState['settings']> = {},
  documents: ShellEditorState['documents'] = {},
): ShellEditorState => ({
  ...EDITOR_STATE,
  tabs,
  activeTabId,
  settings: { ...EDITOR_STATE.settings, ...settings },
  documents: {
    ...Object.fromEntries(tabs.flatMap((each) => (each.documentId === undefined ? [] : [[each.documentId, { name: each.title, languageId: 'typescript' }]]))),
    ...documents,
  },
});

async function setup(initial: ShellEditorState, documents: Record<string, ShellDocumentContent>) {
  const api = fakeShellApi([], {
    getEditorState: vi.fn(async () => initial),
    getDocument: vi.fn(async (documentId: string) => documents[documentId]!),
  });
  const store = createEditorStore(api, async () => monacoModule);
  await store.start();
  return { api, store };
}

beforeEach(() => {
  models.length = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('editor store', () => {
  it('sends a web link an editor opens to main with the active tab, once Monaco loaded', async () => {
    webLinkOpener = undefined;
    const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2', documentId: 'doc-t2' })], 't2'), { 'doc-t2': text('doc-t2', 'see http://localhost:3000/') });
    await store.model('doc-t2');
    webLinkOpener!('http://localhost:3000/');
    expect(api.openEditorLink).toHaveBeenCalledWith({ tabId: 't2', url: 'http://localhost:3000/' });
  });

  it('reports the first keystroke at once and later ones at most once per throttle window, with the version main gave', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' })]), { 'doc-t1': text('doc-t1', 'a', 7) });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('ab');
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 7, seq: 1, changes: [{ offset: 1, length: 0, text: 'b' }] });
    model.type('abc');
    model.type('abcd');
    expect(api.reportEdit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(250);
    expect(api.reportEdit).toHaveBeenCalledTimes(2);
    const changes = [{ offset: 2, length: 0, text: 'c' }, { offset: 3, length: 0, text: 'd' }];
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 7, seq: 2, changes });
  });

  it('flushes the unsent edit before a save and saves the buffer with its EOL, untitled through Save As', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2', kind: 'untitled' })]), {
      'doc-t1': text('doc-t1', 'one\ntwo', 3, '\r\n'),
      'doc-t2': text('doc-t2', '', 1),
    });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('one\ntwo\n');
    model.type('one\ntwo\nthree');
    await store.save(store.tabs.value[0]!);
    const order = [vi.mocked(api.reportEdit).mock.invocationCallOrder.at(-1)!, vi.mocked(api.saveDocument).mock.invocationCallOrder[0]!];
    expect(order[0]).toBeLessThan(order[1]!);
    expect(api.saveDocument).toHaveBeenCalledWith({ documentId: 'doc-t1', version: 3, text: 'one\r\ntwo\r\nthree' });

    await store.model('doc-t2');
    await store.save(store.tabs.value[1]!);
    expect(api.saveDocumentAs).toHaveBeenCalledWith({ documentId: 'doc-t2', version: 1, text: '' });
  });

  it('answers a flush request after sending every pending edit', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' })]), { 'doc-t1': text('doc-t1', 'a') });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('ab');
    model.type('abc');
    api.editorFlush({ requestId: 'req-1', format: [] });
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 1, seq: 2, changes: [{ offset: 2, length: 0, text: 'c' }] });
    expect(vi.mocked(api.reportEdit).mock.invocationCallOrder.at(-1)!).toBeLessThan(vi.mocked(api.editorFlushed).mock.invocationCallOrder[0]!);
    expect(api.editorFlushed).toHaveBeenCalledWith('req-1');
  });

  it('applies main\'s reload of a clean buffer as an edit it does not report back, and takes the new version', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' })]), { 'doc-t1': text('doc-t1', 'old') });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    api.documentChanged({ documentId: 'doc-t1', content: text('doc-t1', 'new from disk', 2) });
    expect(model.text).toBe('new from disk');
    expect(api.reportEdit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    model.type('new from disk!');
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 2, seq: 1, changes: [{ offset: 13, length: 0, text: '!' }] });
  });

  it('keeps a keystroke that was on its way to main when main reloaded the clean buffer, and reports it as typed over the reload', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' })]), { 'doc-t1': text('doc-t1', 'a') });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('ab');
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 1, seq: 1, changes: [{ offset: 1, length: 0, text: 'b' }] });
    // main reloaded before that edit arrived: its content covers no edit of the shell's
    api.documentChanged({ documentId: 'doc-t1', content: text('doc-t1', 'disk', 2) });
    expect(model.text).toBe('ab');
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 2, seq: 2, text: 'ab', overReload: true });
  });

  it('keeps unsent keystrokes over a reload and reports them as typed over it', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' })]), { 'doc-t1': text('doc-t1', 'a') });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('ab');
    model.type('abc');
    api.documentChanged({ documentId: 'doc-t1', content: text('doc-t1', 'disk', 5, '\n', 1) });
    expect(model.text).toBe('abc');
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 5, seq: 2, text: 'abc', overReload: true });
  });

  it('applies a reload main made after it had every keystroke', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' })]), { 'doc-t1': text('doc-t1', 'a', 1, '\n', 4) });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('ab');
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 1, seq: 5, changes: [{ offset: 1, length: 0, text: 'b' }] });
    model.type('a');
    vi.advanceTimersByTime(250);
    api.documentChanged({ documentId: 'doc-t1', content: text('doc-t1', 'disk', 2, '\n', 6) });
    expect(model.text).toBe('disk');
    expect(api.reportEdit).toHaveBeenCalledTimes(2);
  });

  it('auto saves one second after the last edit when the setting says after delay', async () => {
    const dirty = tab({ id: 't1', dirty: true });
    const { api, store } = await setup(state([dirty], 't1', { autoSave: 'afterDelay' }), { 'doc-t1': text('doc-t1', 'a') });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('ab');
    vi.advanceTimersByTime(AUTO_SAVE_DELAY_MS - 1);
    expect(api.saveDocument).not.toHaveBeenCalled();
    model.type('abc');
    vi.advanceTimersByTime(AUTO_SAVE_DELAY_MS);
    expect(api.saveDocument).toHaveBeenCalledWith({ documentId: 'doc-t1', version: 1, text: 'abc' });
  });

  it('disposes a model once no tab shows its document', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })]), { 'doc-t1': text('doc-t1', 'a'), 'doc-t2': text('doc-t2', 'b') });
    const first = (await store.model('doc-t1')) as unknown as FakeModel;
    const second = (await store.model('doc-t2')) as unknown as FakeModel;
    api.pushEditorState(state([tab({ id: 't2' })]));
    await nextTick();
    expect(first.disposed).toBe(true);
    expect(second.disposed).toBe(false);
  });

  it('runs the menu commands on the active tab: next and previous wrap, and focus the tab they activate', async () => {
    const tabs = [tab({ id: 't1' }), tab({ id: 't2' }), tab({ id: 't3' })];
    const { api, store } = await setup(state(tabs, 't1'), {});
    api.editorCommand('previous');
    await vi.runAllTimersAsync();
    expect(api.editorTab).toHaveBeenLastCalledWith({ action: 'activate', tabId: 't3' });
    expect(store.focusRequest.value?.tabId).toBe('t3');
    api.editorCommand('close');
    await vi.runAllTimersAsync();
    expect(api.editorTab).toHaveBeenLastCalledWith({ action: 'close', tabId: 't1' });
  });

  it('asks for no focus on the terminal tab next or previous activates, whose terminal main focuses', async () => {
    const tabs = [tab({ id: 't1' }), tab({ id: 't2', kind: 'terminal', terminal: { id: 'term-1' } })];
    const { api, store } = await setup(state(tabs, 't1'), {});
    for (const command of ['next', 'previous'] as const) {
      api.editorCommand(command);
      await vi.runAllTimersAsync();
      expect(api.editorTab).toHaveBeenLastCalledWith({ action: 'activate', tabId: 't2' });
      expect(store.focusRequest.value).toBeNull();
    }
  });

  it('marks an agent open for no focus: only main\'s focus event requests it', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' })]), {});
    api.pushEditorState(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'));
    expect(store.focusRequest.value).toBeNull();
    api.editorFocus('t2');
    expect(store.focusRequest.value?.tabId).toBe('t2');
    api.editorReveal({ tabId: 't2', line: 40 });
    expect(store.revealRequest.value).toMatchObject({ tabId: 't2', line: 40 });
  });

  describe('a focus request the tab\'s editor takes once it shows', () => {
    const PRESSES = ['keydown', 'pointerdown', 'mousedown'] as const;
    const press = (target: Element, type: (typeof PRESSES)[number]): void => {
      target.dispatchEvent(type === 'keydown' ? new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }) : new Event(type, { bubbles: true }));
    };
    // the task after a press, by which its own focus move has happened
    const pressDone = (): void => { vi.advanceTimersByTime(0); };
    const buttons = (): [HTMLButtonElement, HTMLButtonElement] => [
      document.body.appendChild(document.createElement('button')),
      document.body.appendChild(document.createElement('button')),
    ];
    afterEach(() => document.body.replaceChildren());

    it('is honoured when the app moved focus while the tab loaded and no press came', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      const [row, revealed] = buttons();
      row.focus();
      api.editorFocus('t2');
      revealed.focus();
      expect(store.takeFocus('t2')).toBe(true);
    });

    it('is dropped once the user\'s key or pointer press moved focus while the tab loaded, so a slow load never takes it back', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      for (const type of PRESSES) {
        for (const loadedFirst of [true, false]) {
          const [from, to] = buttons();
          from.focus();
          api.editorFocus('t2');
          press(from, type);
          to.focus();
          // the load may end in the press's own task, before the press is judged by itself
          if (!loadedFirst) {
            pressDone();
            expect(store.focusRequest.value).toBeNull();
          }
          expect(store.takeFocus('t2')).toBe(false);
          expect(store.focusRequest.value).toBeNull();
          expect(store.takeFocus('t2')).toBe(false);
        }
      }
    });

    it('is honoured when the app moved focus after a press that left it where it was', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      for (const type of PRESSES) {
        const [from, revealed] = buttons();
        from.focus();
        api.editorFocus('t2');
        press(from, type);
        pressDone();
        revealed.focus();
        expect(store.takeFocus('t2')).toBe(true);
      }
    });

    it('is judged at each press by itself: a later one that moves focus ends it, and moving back does not bring it back', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      const [from, to] = buttons();
      from.focus();
      api.editorFocus('t2');
      press(from, 'keydown');
      press(from, 'keydown');
      to.focus();
      press(to, 'keydown');
      from.focus();
      pressDone();
      expect(store.focusRequest.value).toBeNull();
      expect(store.takeFocus('t2')).toBe(false);
    });

    it('is honoured after a press on an area that takes no focus, wherever the app moves focus from the body', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      const [from, restored] = buttons();
      from.focus();
      api.editorFocus('t2');
      press(document.body, 'pointerdown');
      from.blur();
      pressDone();
      expect(document.activeElement).toBe(document.body);
      restored.focus();
      expect(store.takeFocus('t2')).toBe(true);
    });

    it('leaves a later request alone when the press an earlier one noted is judged', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      const [from, to] = buttons();
      from.focus();
      api.editorFocus('t1');
      press(from, 'keydown');
      api.editorFocus('t2');
      to.focus();
      pressDone();
      expect(store.takeFocus('t2')).toBe(true);
    });

    it('is honoured when the user\'s press left focus where it was, or focus fell to the body', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      const [from, to] = buttons();
      from.focus();
      api.editorFocus('t2');
      press(from, 'keydown');
      expect(store.takeFocus('t2')).toBe(true);
      api.editorFocus('t2');
      press(from, 'pointerdown');
      to.focus();
      to.remove();
      expect(document.activeElement).toBe(document.body);
      expect(store.takeFocus('t2')).toBe(true);
    });

    it('ends with its input listeners once its tab stops being the active tab or closes, and lives through the state that activates it', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      const removed = vi.spyOn(document, 'removeEventListener');
      api.editorFocus('t2');
      api.pushEditorState(state([tab({ id: 't1' }), tab({ id: 't2' })], 't1'));
      expect(store.focusRequest.value).toBeNull();
      expect(removed.mock.calls.filter(([, , capture]) => capture === true).map(([type]) => type)).toEqual([...PRESSES]);

      // main sends the request before the state that activates its tab
      api.editorFocus('t2');
      api.pushEditorState(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'));
      expect(store.focusRequest.value?.tabId).toBe('t2');
      api.pushEditorState(state([tab({ id: 't1' })], 't1'));
      expect(store.focusRequest.value).toBeNull();
      expect(store.takeFocus('t2')).toBe(false);
    });

    it('never counts the key that asked for it, nor a press while an earlier request was pending, as the user moving on', async () => {
      const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
      const [row, revealed] = buttons();
      row.focus();
      api.editorFocus('t1');
      press(row, 'keydown');
      api.editorFocus('t2');
      revealed.focus();
      expect(store.takeFocus('t2')).toBe(true);
    });

    describe('and the keys that type', () => {
      const type = (target: Element, init: KeyboardEventInit): void => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init })); };
      const field = (parent: Element = document.body, tag = 'textarea'): HTMLElement => {
        const element = parent.appendChild(document.createElement(tag));
        element.focus();
        return element;
      };
      const setupShown = () => setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});

      it.each(['textarea', 'input'])('is dropped by a key typed into a %s, such as a terminal\'s, whether main still reads the file or the tab loads', async (tag) => {
        const { api, store } = await setupShown();
        const target = field(document.body, tag);
        api.editorFocusAsk(1);
        type(target, { key: 'x' });
        api.editorFocus('t2', 1);
        expect(store.focusRequest.value).toBeNull();

        api.editorFocusAsk(2);
        api.editorFocus('t2', 2);
        type(target, { key: 'x' });
        expect(store.takeFocus('t2')).toBe(false);
      });

      it('is honoured after a bare modifier key, the asking key still held, and typing in the editor pane, whose tab the open replaces', async () => {
        const { api, store } = await setupShown();
        const outside = field();
        const pane = document.body.appendChild(document.createElement('section'));
        setEditorPaneElement(pane);
        try {
          for (const [target, init] of [[outside, { key: 'Shift' }], [outside, { key: 'Enter', repeat: true }], [field(pane), { key: 'x' }]] as const) {
            target.focus();
            api.editorFocusAsk(1);
            type(target, init);
            pressDone();
            api.editorFocus('t2', 1);
            type(target, init);
            expect(store.takeFocus('t2')).toBe(true);
          }
        } finally {
          setEditorPaneElement(null);
        }
      });
    });

    describe('while main still reads the file', () => {
      it('is honoured when nothing was pressed, the app moved focus, or a press left it where it was', async () => {
        const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
        const [from, moved] = buttons();
        from.focus();
        api.editorFocusAsk(1);
        press(from, 'keydown');
        pressDone();
        moved.focus();
        api.editorFocus('t2', 1);
        expect(store.takeFocus('t2')).toBe(true);
      });

      it('is dropped once a press moved focus, one judged only as the tab shows included, and a later ask is not', async () => {
        const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
        for (const judged of [true, false]) {
          const [from, to] = buttons();
          from.focus();
          api.editorFocusAsk(1);
          press(from, 'keydown');
          to.focus();
          if (judged) pressDone();
          api.editorFocus('t2', 1);
          expect(store.focusRequest.value).toBeNull();
          expect(store.takeFocus('t2')).toBe(false);
        }
        api.editorFocusAsk(2);
        api.editorFocus('t2', 2);
        expect(store.takeFocus('t2')).toBe(true);
      });

      it('is dropped by a tab the user switches to meanwhile, whose own request stands', async () => {
        const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't1'), {});
        api.editorFocusAsk(1);
        await store.switchTo(tab({ id: 't2' }));
        api.editorFocus('t1', 1);
        expect(store.focusRequest.value?.tabId).toBe('t2');
      });

      it('outlives the request of an open that shows first, and one whose tab stops being active', async () => {
        const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't1'), {});
        for (const ends of [() => { store.takeFocus('t1'); }, () => { api.pushEditorState(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2')); }]) {
          api.pushEditorState(state([tab({ id: 't1' }), tab({ id: 't2' })], 't1'));
          const [from, to] = buttons();
          from.focus();
          api.editorFocus('t1');
          api.editorFocusAsk(1);
          ends();
          expect(store.focusRequest.value).toBeNull();
          press(from, 'keydown');
          to.focus();
          pressDone();
          api.editorFocus('t2', 1);
          expect(store.focusRequest.value).toBeNull();
        }
      });

      it('is honoured for each tab of one ask, and for an ask from before the page loaded', async () => {
        const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2' })], 't2'), {});
        api.editorFocusAsk(1);
        for (const tabId of ['t1', 't2']) {
          api.editorFocus(tabId, 1);
          expect(store.takeFocus(tabId)).toBe(true);
        }
        api.editorFocus('t2', 7);
        expect(store.takeFocus('t2')).toBe(true);
      });
    });
  });

  it('moves a renamed document\'s model to its new URI with the unsaved text, EOL, language and indentation, swaps it in its editors and disposes the old one', async () => {
    const first = tab({ id: 't1', title: 'a.js' });
    const before = { 'doc-t1': { name: 'a.js', path: 'C:\\p\\src\\a.js', languageId: 'javascript' } };
    const { api, store } = await setup(state([first], 't1', {}, before), { 'doc-t1': text('doc-t1', 'let a = 1;', 1, '\r\n') });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    expect(model.uri.toString()).toBe('damocles-document://doc-t1/C:/p/src/a.js');
    model.options = { tabSize: 2, indentSize: 2, insertSpaces: false };
    model.type('let a: number = 1;');
    const swaps: Array<[string, unknown, unknown]> = [];
    store.onDidReplaceModel((documentId, previous, next) => swaps.push([documentId, previous, next]));

    const after = { 'doc-t1': { name: 'a.ts', path: 'C:\\p\\lib\\a.ts', languageId: 'typescript' } };
    api.pushEditorState(state([{ ...first, title: 'a.ts' }], 't1', {}, after));
    const moved = (await store.model('doc-t1')) as unknown as FakeModel;
    expect(moved).not.toBe(model);
    expect(moved.uri.toString()).toBe('damocles-document://doc-t1/C:/p/lib/a.ts');
    expect([moved.getValue(), moved.eol, moved.language, moved.options]).toEqual(['let a: number = 1;', 'CRLF', 'typescript', { tabSize: 2, indentSize: 2, insertSpaces: false }]);
    expect(swaps).toEqual([['doc-t1', model, moved]]);
    expect(model.disposed).toBe(true);
    expect(models.filter((candidate) => !candidate.disposed)).toEqual([moved]);

    vi.advanceTimersByTime(1000);
    moved.type('let a: number = 2;');
    expect(api.reportEdit).toHaveBeenLastCalledWith(expect.objectContaining({ documentId: 'doc-t1', changes: [{ offset: 16, length: 1, text: '2' }] }));
    api.pushEditorState(state([{ ...first, title: 'a.ts' }], 't1', {}, after));
    expect(await store.model('doc-t1')).toBe(moved);
  });

  it('keeps the model of a document with no file while its name changes, and moves it once a Save As gives it a path', async () => {
    const untitled = tab({ id: 't1', kind: 'searchEditor', title: 'Search: a' });
    const { api, store } = await setup(state([untitled], 't1', {}, { 'doc-t1': { name: 'a.code-search', languageId: 'search-result' } }), { 'doc-t1': text('doc-t1', 'body') });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    api.pushEditorState(state([untitled], 't1', {}, { 'doc-t1': { name: 'ab.code-search', languageId: 'search-result' } }));
    expect(await store.model('doc-t1')).toBe(model);
    api.pushEditorState(state([untitled], 't1', {}, { 'doc-t1': { name: 'ab.code-search', path: 'C:\\p\\ab.code-search', languageId: 'search-result' } }));
    const saved = (await store.model('doc-t1')) as unknown as FakeModel;
    expect(saved).not.toBe(model);
    expect(saved.uri.toString()).toBe('damocles-document://doc-t1/C:/p/ab.code-search');
  });

  it('saves, formats and auto saves the modified side of an editable diff tab, and nothing of a read-only one', async () => {
    const diff: ShellEditorTab = { id: 'd1', kind: 'diff', title: 'a.ts', displayPath: 'a.ts', dirty: true, readOnly: false, conflict: false, diff: { originalId: 'doc-old', modifiedId: 'doc-new' } };
    const sides = { 'doc-old': { name: 'a.ts', languageId: 'typescript' }, 'doc-new': { name: 'a.ts', languageId: 'typescript' } };
    const { api, store } = await setup(state([diff], 'd1', { autoSave: 'afterDelay' }, sides), { 'doc-old': text('doc-old', 'a'), 'doc-new': text('doc-new', 'b') });
    const model = (await store.model('doc-new')) as unknown as FakeModel;
    api.editorCommand('save');
    await vi.runAllTimersAsync();
    expect(api.saveDocument).toHaveBeenCalledWith({ documentId: 'doc-new', version: 1, text: 'b' });
    api.editorCommand('formatDocument');
    await vi.runAllTimersAsync();
    expect(api.formatDocument).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'doc-new', reason: 'command' }));
    model.type('bc');
    await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS);
    expect(api.saveDocument).toHaveBeenLastCalledWith({ documentId: 'doc-new', version: 1, text: 'bc' });

    vi.mocked(api.saveDocument).mockClear();
    api.pushEditorState(state([{ ...diff, readOnly: true }], 'd1', {}, sides));
    api.editorCommand('save');
    await vi.runAllTimersAsync();
    expect(api.saveDocument).not.toHaveBeenCalled();
  });

  it('saves a document once per focus change however many tabs show it and however often focus leaves, and one save at a time', async () => {
    const source = tab({ id: 't1', dirty: true, documentId: 'doc-md' });
    const preview = tab({ id: 't2', kind: 'markdownPreview', dirty: true, documentId: 'doc-md' });
    let answer: (result: { ok: true }) => void = () => undefined;
    const { api, store } = await setup(state([source, preview], 't1', { autoSave: 'onFocusChange' }), { 'doc-md': text('doc-md', '# a') });
    vi.mocked(api.saveDocument).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const model = (await store.model('doc-md')) as unknown as FakeModel;
    store.saveOnFocusChange();
    store.saveOnFocusChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.saveDocument).toHaveBeenCalledTimes(1);
    answer({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.saveDocument).toHaveBeenCalledTimes(1);

    // Typed while a save runs: the next save waits for it, then sends the new text.
    store.saveOnFocusChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.saveDocument).toHaveBeenCalledTimes(2);
    model.type('# ab');
    const second = store.save(source);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.saveDocument).toHaveBeenCalledTimes(2);
    answer({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.saveDocument).toHaveBeenCalledTimes(3);
    expect(api.saveDocument).toHaveBeenLastCalledWith({ documentId: 'doc-md', version: 1, text: '# ab' });
    answer({ ok: true });
    expect(await second).toEqual({ ok: true });
  });

  it('shows a fixed reason under the tab and logs it when the save call rejects, and still runs the save queued behind it', async () => {
    const { api, store } = await setup(state([tab({ id: 't1', dirty: true })]), { 'doc-t1': text('doc-t1', 'a') });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let reject: (err: Error) => void = () => undefined;
    vi.mocked(api.saveDocument).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    model.type('ab');
    const first = store.save(store.tabs.value[0]!);
    await vi.advanceTimersByTimeAsync(0);
    model.type('abc');
    const second = store.save(store.tabs.value[0]!);
    const raw = new Error("Error invoking remote method 'damocles:shell:editor:save': Error: Unknown document C:\\p\\a.ts");
    reject(raw);

    const reason = "Failed to save 'a.ts': Damocles could not finish the save. Try again.";
    expect(await first).toEqual({ ok: false, reason: 'failed', message: reason });
    expect(logged).toHaveBeenCalledWith(expect.any(String), raw);
    expect(await second).toEqual({ ok: true });
    expect(api.saveDocument).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 1, text: 'abc' });
    expect(store.saveError.value).toBeNull();

    vi.mocked(api.saveDocument).mockRejectedValueOnce(raw);
    expect(await store.save(store.tabs.value[0]!)).toEqual({ ok: false, reason: 'failed', message: reason });
    expect(store.saveError.value).toEqual({ tabId: 't1', message: reason });
    expect(store.saveError.value?.message).not.toContain('C:');
  });

  it('names a document with control and bidi characters by their escapes when its save call rejects', async () => {
    const named = tab({ id: 't1', dirty: true, title: 'a\\u{202E}b\\u{7}.ts' });
    const { api, store } = await setup(state([named], 't1', {}, { 'doc-t1': { name: 'a\u202Eb\u0007.ts', languageId: 'typescript' } }), { 'doc-t1': text('doc-t1', 'a') });
    await store.model('doc-t1');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(api.saveDocument).mockRejectedValueOnce(new Error('refused'));
    expect(await store.save(store.tabs.value[0]!)).toEqual({ ok: false, reason: 'failed', message: "Failed to save 'a\\u{202E}b\\u{7}.ts': Damocles could not finish the save. Try again." });
  });

  it('gives two settings documents of one scope two models, each at its document\'s URI', async () => {
    const first = tab({ id: 's1', kind: 'settings', settingsScope: 'project', title: 'settings.json' });
    const second = tab({ id: 's2', kind: 'settings', settingsScope: 'project', title: 'settings.json' });
    const { store } = await setup(state([first, second]), { 'doc-s1': text('doc-s1', '{ "a": 1 }'), 'doc-s2': text('doc-s2', '{ "b": 2 }') });
    const one = (await store.model('doc-s1')) as unknown as FakeModel;
    const two = (await store.model('doc-s2')) as unknown as FakeModel;
    expect([one.uri.toString(), two.uri.toString()]).toEqual(['inmemory://damocles/settings/project/doc-s1.json', 'inmemory://damocles/settings/project/doc-s2.json']);
    expect([one.getValue(), two.getValue()]).toEqual(['{ "a": 1 }', '{ "b": 2 }']);
  });

  it('keeps each tab\'s view state while the tab is open and forgets it once the tab closes', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2', kind: 'image' })]), {});
    const viewState = { cursorState: [], viewState: { scrollTop: 400 }, contributionsState: {} } as unknown as Parameters<typeof store.rememberViewState>[1];
    store.rememberViewState('t1', viewState);
    store.rememberViewState('t2', null);
    api.pushEditorState(state([tab({ id: 't1' }), tab({ id: 't2', kind: 'image' })], 't2'));
    await nextTick();
    expect(store.viewStateOf('t1')).toBe(viewState);
    expect(store.viewStateOf('t2')).toBeUndefined();
    api.pushEditorState(state([tab({ id: 't2', kind: 'image' })], 't2'));
    await nextTick();
    expect(store.viewStateOf('t1')).toBeUndefined();
  });

  it('answers a flush even when a format fails, after sending every pending edit', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' }), tab({ id: 't2', kind: 'image' })]), {
      'doc-t1': text('doc-t1', 'a'),
      'doc-t2': { kind: 'image', documentId: 'doc-t2', dataUrl: 'data:image/png;base64,', bytes: 0 },
    });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('ab');
    model.type('abc');
    api.editorFlush({ requestId: 'req-1', format: ['doc-t2'] });
    await vi.runAllTimersAsync();
    expect(api.reportEdit).toHaveBeenLastCalledWith(expect.objectContaining({ documentId: 'doc-t1', changes: [{ offset: 2, length: 0, text: 'c' }] }));
    expect(api.editorFlushed).toHaveBeenCalledWith('req-1');
  });

  it('answers main\'s resync with the whole buffer, which covers the changes it had not sent', async () => {
    const { api, store } = await setup(state([tab({ id: 't1' })]), { 'doc-t1': text('doc-t1', 'a', 3) });
    const model = (await store.model('doc-t1')) as unknown as FakeModel;
    model.type('ab');
    model.type('abc');
    api.editorResync('doc-t1');
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 3, seq: 2, text: 'abc', overReload: false });
    vi.advanceTimersByTime(1000);
    expect(api.reportEdit).toHaveBeenCalledTimes(2);
    model.type('abcd');
    expect(api.reportEdit).toHaveBeenLastCalledWith({ documentId: 'doc-t1', version: 3, seq: 3, changes: [{ offset: 3, length: 0, text: 'd' }] });
    api.editorResync('doc-other');
    expect(api.reportEdit).toHaveBeenCalledTimes(3);
  });
});
