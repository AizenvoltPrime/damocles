// @vitest-environment jsdom
// Not happy-dom: its Node.prototype nodeName getter returns '' for elements, so DOMPurify 3.4.10+ sanitizes nothing there.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { ShellDocumentContent, ShellEditorState, ShellEditorTab } from '../../preload/shell-channels';
import CodeEditor from '../editor/CodeEditor.vue';
import DiffEditor from '../editor/DiffEditor.vue';
import ImagePreview from '../editor/ImagePreview.vue';
import MarkdownPreview from '../editor/MarkdownPreview.vue';
import MergeEditor from '../editor/merge/MergeEditor.vue';
import EditorPane from '../editor/EditorPane.vue';
import { createEditorStore, EDITOR_STORE, type EditorStore, type ShellMonacoModule } from '../editor/editor-store';
import { editorTabElement } from '../editor/page-focus';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { createTerminalStore, TERMINAL_STORE } from '../terminal/terminal-store';
import { shellI18n } from '../i18n';
import { EDITOR_STATE, FakeResizeObserver, fakeScmApi, fakeShellApi, SEARCH_EDITOR, STATE, type FakeShellApi } from './fakes';

vi.mock('../editor/context-menu', () => ({ attachEditorContextMenu: () => ({ dispose: () => {} }) }));
// the merge editor's Result works from its markers alone when its worker aligns nothing
vi.mock('../editor/merge/merge-worker', () => ({ createMergeWorker: () => ({ align: async () => null, markers: async () => null, dispose: () => {} }) }));

const disposable = { dispose: () => {} };

type ChangeListener = (event: { changes: Array<{ rangeOffset: number; rangeLength: number; text: string }> }) => void;

// A Monaco model double: whole-text reads and replacements, with the change listeners the store and the preview add.
class FakeModel {
  disposed = false;
  readonly listeners = new Set<ChangeListener>();
  text: string;
  readonly uri: { toString(): string };
  constructor(text: string, uri: { toString(): string }) {
    this.text = text;
    this.uri = uri;
  }
  getValue(): string { return this.text; }
  version = 1;
  getAlternativeVersionId(): number { return this.version; }
  setEOL(): void {}
  updateOptions(): void {}
  detectIndentation(): void {}
  deltaDecorations(): string[] { return []; }
  getLanguageId(): string { return 'markdown'; }
  getLineCount(): number { return this.text.split('\n').length; }
  getOptions(): { tabSize: number; indentSize: number; insertSpaces: boolean } { return { tabSize: 4, indentSize: 4, insertSpaces: true }; }
  onDidChangeContent(listener: ChangeListener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  /** A keystroke in a source tab, reported as Monaco's change of the whole text. */
  type(text: string): void {
    const changes = [{ rangeOffset: 0, rangeLength: this.text.length, text }];
    this.text = text;
    this.version++;
    for (const listener of [...this.listeners]) listener({ changes });
  }
  dispose(): void { this.disposed = true; }
  isDisposed(): boolean { return this.disposed; }
}

// A code editor double whose view state is where it is scrolled to; setModel starts a model at the top, as Monaco's does.
class FakeCodeEditor {
  model: FakeModel | null = null;
  scrollTop = 0;
  disposed = false;
  readonly setModelCalls: Array<{ model: FakeModel | null; disposed: boolean }> = [];
  readonly options: Array<Record<string, unknown>> = [];
  setModel(model: FakeModel | null): void {
    this.setModelCalls.push({ model, disposed: this.disposed });
    this.model = model;
    this.scrollTop = 0;
  }
  getModel(): FakeModel | null { return this.model; }
  saveViewState(): unknown { return { cursorState: [], viewState: { scrollTop: this.scrollTop }, contributionsState: {} }; }
  restoreViewState(state: { viewState: { scrollTop: number } } | null): void { this.scrollTop = state?.viewState.scrollTop ?? 0; }
  updateOptions(options: Record<string, unknown>): void { this.options.push(options); }
  onDidScrollChange(): typeof disposable { return disposable; }
  onDidChangeCursorSelection(): typeof disposable { return disposable; }
  onDidBlurEditorWidget(): typeof disposable { return disposable; }
  getScrollTop(): number { return this.scrollTop; }
  getScrollHeight(): number { return 10_000; }
  getLayoutInfo(): { height: number } { return { height: 500 }; }
  setScrollTop(top: number): void { this.scrollTop = top; }
  readonly positions: number[] = [];
  setPosition({ lineNumber }: { lineNumber: number }): void { this.positions.push(lineNumber); }
  revealLineInCenter(): void {}
  layout(): void {}
  getSelection(): null { return null; }
  getPosition(): null { return null; }
  focus(): void {}
  dispose(): void { this.disposed = true; }
  // what the git, conflict and keybinding attachments register; none of it acts in these tests
  createDecorationsCollection(): { set(): void; clear(): void } { return { set: () => undefined, clear: () => undefined }; }
  createContextKey(): { set(): void } { return { set: () => undefined }; }
  readonly id = `editor-${Math.random()}`;
  getId(): string { return this.id; }
  hasWidgetFocus(): boolean { return false; }
  readonly actions: string[] = [];
  addAction(action: { id: string }): typeof disposable { this.actions.push(action.id); return { dispose: () => { this.actions.splice(this.actions.indexOf(action.id), 1); } }; }
  onMouseDown(): typeof disposable { return disposable; }
  onMouseUp(): typeof disposable { return disposable; }
  onMouseLeave(): typeof disposable { return disposable; }
  onMouseMove(): typeof disposable { return disposable; }
  onDidChangeCursorPosition(): typeof disposable { return disposable; }
  onDidChangeModel(): typeof disposable { return disposable; }
  onDidChangeModelContent(): typeof disposable { return disposable; }
  onDidLayoutChange(): typeof disposable { return disposable; }
  onDidChangeConfiguration(): typeof disposable { return disposable; }
  getOption(): number { return 18; }
}

// A diff editor double: its view state is the modified side's scroll position.
class FakeDiffEditor {
  scrollTop = 0;
  readonly options: Array<Record<string, unknown>> = [];
  readonly sides = [new FakeCodeEditor(), new FakeCodeEditor()];
  readonly setModelCalls: Array<{ original: FakeModel; modified: FakeModel }> = [];
  setModel(model: { original: FakeModel; modified: FakeModel }): void {
    this.setModelCalls.push(model);
    this.scrollTop = 0;
  }
  getModel(): null { return null; }
  saveViewState(): unknown { return { original: null, modified: { cursorState: [], viewState: { scrollTop: this.scrollTop }, contributionsState: {} } }; }
  restoreViewState(state: { modified: { viewState: { scrollTop: number } } } | null): void { this.scrollTop = state?.modified.viewState.scrollTop ?? 0; }
  updateOptions(options: Record<string, unknown>): void { this.options.push(options); }
  getOriginalEditor(): FakeCodeEditor { return this.sides[0]!; }
  getModifiedEditor(): FakeCodeEditor { return this.sides[1]!; }
  readonly moves: string[] = [];
  goToDiff(target: string): void { this.moves.push(target); }
  // null until Monaco computed the diff, as its getLineChanges is
  lineChanges: Array<{ originalStartLineNumber: number; originalEndLineNumber: number; modifiedStartLineNumber: number; modifiedEndLineNumber: number }> | null = null;
  readonly diffListeners = new Set<() => void>();
  getLineChanges(): FakeDiffEditor['lineChanges'] { return this.lineChanges; }
  onDidUpdateDiff(listener: () => void): { dispose(): void } {
    this.diffListeners.add(listener);
    return { dispose: () => this.diffListeners.delete(listener) };
  }
  /** Monaco's diff computed again, after a change to either side. */
  updateDiff(changes: NonNullable<FakeDiffEditor['lineChanges']>): void {
    this.lineChanges = changes;
    for (const listener of [...this.diffListeners]) listener();
  }
  dispose(): void {}
}

const editors: FakeCodeEditor[] = [];
const diffEditors: FakeDiffEditor[] = [];
const models = new Map<string, FakeModel>();
const monacoModule = {
  setWebLinkOpener: () => undefined,
  useMonaco: () => ({
    KeyMod: { chord: () => 0, CtrlCmd: 0, Alt: 0, Shift: 0 },
    KeyCode: {},
    languages: { registerCodeLensProvider: () => disposable },
    Uri: {
      from: (parts: { scheme: string; authority?: string; path: string }) => ({ path: parts.path, toString: () => `${parts.scheme}://${parts.authority ?? ''}${parts.path}` }),
      file: (fsPath: string) => ({ path: `/${fsPath}`, toString: () => `file:///${fsPath}` }),
      parse: (value: string) => ({ path: value, toString: () => value }),
    },
    editor: {
      EndOfLineSequence: { LF: 0, CRLF: 1 },
      EditorOption: { lineHeight: 75 },
      // the merge editor's input panes pass no URI
      createModel: (text: string, _language: string, uri: { toString(): string } = { toString: () => `inmemory://${models.size}` }) => {
        const model = new FakeModel(text, uri);
        models.set(uri.toString(), model);
        return model;
      },
      create: (_host: unknown, options: Record<string, unknown> = {}) => {
        const editor = new FakeCodeEditor();
        editor.options.push(options);
        editors.push(editor);
        return editor;
      },
      registerCommand: () => disposable,
      createDiffEditor: () => {
        const editor = new FakeDiffEditor();
        diffEditors.push(editor);
        return editor;
      },
    },
  }),
  baseEditorOptions: () => ({}),
  hasGoToProvider: () => false,
} as unknown as ShellMonacoModule;

const text = (documentId: string, value: string): ShellDocumentContent =>
  ({ kind: 'text', documentId, version: 1, editSeq: 0, text: value, languageId: 'markdown', eol: '\n', encoding: 'utf8', bom: false });
const tab = (id: string, extra: Partial<ShellEditorTab> = {}): ShellEditorTab =>
  ({ id, kind: 'code', title: `${id}.md`, displayPath: `${id}.md`, documentId: `doc-${id}`, dirty: false, readOnly: false, conflict: false, ...extra });
const diffTab = (): ShellEditorTab & { diff: NonNullable<ShellEditorTab['diff']> } =>
  ({ id: 'd', kind: 'diff', title: 'a.ts', displayPath: 'a.ts', dirty: false, readOnly: false, conflict: false, diff: { originalId: 'doc-old', modifiedId: 'doc-new' } });
const state = (tabs: ShellEditorTab[], settings: Partial<ShellEditorState['settings']> = {}): ShellEditorState => ({
  ...EDITOR_STATE,
  tabs,
  activeTabId: tabs[0]?.id ?? null,
  settings: { ...EDITOR_STATE.settings, ...settings },
  documents: Object.fromEntries(tabs.flatMap((each) => (each.documentId === undefined ? [] : [[each.documentId, { name: each.title, languageId: 'markdown' }]]))),
});

const mounted: VueWrapper[] = [];

async function setup(initial: ShellEditorState, documents: Record<string, ShellDocumentContent | Promise<ShellDocumentContent>>): Promise<{ api: FakeShellApi; store: EditorStore }> {
  const api = fakeShellApi([], {
    getEditorState: vi.fn(async () => initial),
    getDocument: vi.fn(async (documentId: string) => documents[documentId]!),
  });
  const store = createEditorStore(api, async () => monacoModule);
  await store.start();
  return { api, store };
}

function mountWith<T>(component: T, store: EditorStore, props: Record<string, unknown>): VueWrapper {
  const wrapper = mount(component as Parameters<typeof mount>[0], { props, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: store, [SCM_STORE]: createScmStore(fakeScmApi()) } }, attachTo: document.body }) as VueWrapper;
  mounted.push(wrapper);
  return wrapper;
}

async function mountPane(store: EditorStore, api: FakeShellApi): Promise<VueWrapper> {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  const wrapper = mount(EditorPane, { props: { api, state: STATE }, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: store, [SCM_STORE]: createScmStore(fakeScmApi()), [TERMINAL_STORE as symbol]: createTerminalStore(api) }, stubs: { PaneGrip: true } }, attachTo: document.body });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  editors.length = 0;
  diffEditors.length = 0;
  models.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  // jsdom has no scrollIntoView, which the tab strip calls on its active tab
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

describe('the markdown preview', () => {
  const heading = (wrapper: VueWrapper): string | undefined => wrapper.find('h1').exists() ? wrapper.get('h1').text() : undefined;

  it('renders main\'s content while no buffer holds the document', async () => {
    const preview = tab('p', { kind: 'markdownPreview', documentId: 'doc-md' });
    const { api, store } = await setup(state([preview]), { 'doc-md': text('doc-md', '# Saved') });
    const wrapper = mountWith(MarkdownPreview, store, { api, tab: preview });
    await flushPromises();
    expect(heading(wrapper)).toBe('Saved');
  });

  it('renders the source tab\'s unsaved text, and follows typing at most once per 300 ms', async () => {
    const source = tab('s', { documentId: 'doc-md' });
    const preview = tab('p', { kind: 'markdownPreview', documentId: 'doc-md' });
    const { api, store } = await setup(state([source, preview]), { 'doc-md': text('doc-md', '# Saved') });
    const model = (await store.model('doc-md')) as unknown as FakeModel;
    model.type('# Typed');
    vi.useFakeTimers();
    const wrapper = mountWith(MarkdownPreview, store, { api, tab: preview });
    await vi.advanceTimersByTimeAsync(0);
    expect(heading(wrapper)).toBe('Typed');

    model.type('# Typed more');
    await vi.advanceTimersByTimeAsync(299);
    expect(heading(wrapper)).toBe('Typed');
    model.type('# Typed most');
    await vi.advanceTimersByTimeAsync(1);
    expect(heading(wrapper)).toBe('Typed most');
  });

  it('hands a clicked web link to main with its tab, which opens no window of its own, for a click and a middle click', async () => {
    const preview = tab('p', { kind: 'markdownPreview', documentId: 'doc-md', projectKey: 'ssh+h1|/srv/app', relativePath: 'README.md' });
    const { api, store } = await setup(state([preview]), { 'doc-md': text('doc-md', '[dev](http://localhost:3000/a?x=1)') });
    const wrapper = mountWith(MarkdownPreview, store, { api, tab: preview });
    await flushPromises();
    const anchor = wrapper.get('a').element as HTMLAnchorElement;
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    anchor.dispatchEvent(click);
    const middle = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
    anchor.dispatchEvent(middle);
    expect(click.defaultPrevented).toBe(true);
    expect(middle.defaultPrevented).toBe(true);
    expect(anchor.getAttribute('target')).toBeNull();
    expect(vi.mocked(api.openEditorLink).mock.calls).toEqual([[{ tabId: 'p', url: 'http://localhost:3000/a?x=1' }], [{ tabId: 'p', url: 'http://localhost:3000/a?x=1' }]]);
  });

  it('follows a buffer created while it shows, as a search replace in the file creates one', async () => {
    const preview = tab('p', { kind: 'markdownPreview', documentId: 'doc-md' });
    const { api, store } = await setup(state([preview]), { 'doc-md': text('doc-md', '# Saved') });
    const wrapper = mountWith(MarkdownPreview, store, { api, tab: preview });
    await flushPromises();
    const model = (await store.model('doc-md')) as unknown as FakeModel;
    vi.useFakeTimers();
    model.type('# Replaced');
    await vi.advanceTimersByTimeAsync(300);
    expect(heading(wrapper)).toBe('Replaced');
  });
});

describe('a document main could not load', () => {
  // main answers the first read with a failure and every later one with the content
  async function failingOnce(shown: ShellEditorTab, content: ShellDocumentContent): Promise<{ api: FakeShellApi; store: EditorStore }> {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let failed = false;
    const api = fakeShellApi([], {
      getEditorState: vi.fn(async () => state([shown])),
      getDocument: vi.fn(async () => {
        if (failed) return content;
        failed = true;
        throw new Error('main could not read it');
      }),
    });
    const store = createEditorStore(api, async () => monacoModule);
    await store.start();
    return { api, store };
  }
  const failure = (wrapper: VueWrapper): string | undefined => {
    const notice = wrapper.find('[data-testid="editor-load-failed"]');
    return notice.exists() ? `${notice.attributes('role')}: ${notice.text()}` : undefined;
  };

  it.each([
    ['markdown preview', MarkdownPreview, tab('p', { kind: 'markdownPreview', title: 'notes.md', displayPath: '/srv/notes.md', documentId: 'doc-p' }), text('doc-p', '# Saved'), (wrapper: VueWrapper) => wrapper.find('h1').text() === 'Saved'],
    ['image preview', ImagePreview, tab('i', { kind: 'image', title: 'logo.png', displayPath: '/srv/logo.png', documentId: 'doc-i' }), { kind: 'image', documentId: 'doc-i', dataUrl: 'data:image/png;base64,AAAA', bytes: 3 } as ShellDocumentContent, (wrapper: VueWrapper) => wrapper.find('img').exists()],
  ])('says so in its %s, and the next one of it asks main again', async (_name, component, shown, content, rendered) => {
    const { api, store } = await failingOnce(shown, content);
    const first = mountWith(component, store, { api, tab: shown });
    await flushPromises();
    expect(failure(first)).toBe(`alert: Damocles could not open '${shown.displayPath.split('/').at(-1)}'.`);
    const second = mountWith(component, store, { api, tab: shown });
    await flushPromises();
    expect(failure(second)).toBeUndefined();
    expect(rendered(second)).toBe(true);
    expect(api.getDocument).toHaveBeenCalledTimes(2);
  });

  it('says so in the code editor, which shows the text once a later show of the tab loads it', async () => {
    const code = tab('a', { title: 'a.ts', displayPath: '/srv/a.ts' });
    const { api, store } = await failingOnce(code, text('doc-a', 'const a = 1;'));
    const wrapper = mountWith(CodeEditor, store, { api, tab: code, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    expect(failure(wrapper)).toBe("alert: Damocles could not open 'a.ts'.");
    expect(editors[0]!.model).toBeNull();
    await wrapper.setProps({ tab: { ...code, id: 'a2' } });
    await flushPromises();
    expect(failure(wrapper)).toBeUndefined();
    expect(editors[0]!.model?.getValue()).toBe('const a = 1;');
  });

  // main fails the first read of `failing` and answers every read after it from `documents`
  async function failingFirst(shown: ShellEditorTab, failing: string, documents: Record<string, ShellDocumentContent>): Promise<{ api: FakeShellApi; store: EditorStore }> {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let failed = false;
    const api = fakeShellApi([], {
      getEditorState: vi.fn(async () => state([shown])),
      getDocument: vi.fn(async (documentId: string) => {
        if (documentId !== failing || failed) return documents[documentId]!;
        failed = true;
        throw new Error('main could not read it');
      }),
    });
    const store = createEditorStore(api, async () => monacoModule);
    await store.start();
    return { api, store };
  }
  const remount = (wrapper: VueWrapper): void => {
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
  };

  it('says so in a diff tab whose side could not load, which shows the diff once a later show of the tab loads it', async () => {
    const diff = { ...diffTab(), title: 'a.ts (Working Tree)', displayPath: '/srv/a.ts' };
    const { api, store } = await failingFirst(diff, 'doc-new', { 'doc-old': text('doc-old', 'a'), 'doc-new': text('doc-new', 'b') });
    const first = mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    expect(failure(first)).toBe("alert: Damocles could not open 'a.ts'.");
    expect(diffEditors).toEqual([]);
    remount(first);

    const second = mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    expect(failure(second)).toBeUndefined();
    expect(diffEditors).toHaveLength(1);
    expect(second.get('[data-testid="diff-editor"]').attributes('data-monaco-ready')).toBe('true');
  });

  it('says so in a diff tab whose one text side could not load beside a side main does not display', async () => {
    const diff = { ...diffTab(), displayPath: '/srv/a.ts', diff: { ...diffTab().diff, sides: { original: { kind: 'notDisplayed' as const, reason: 'binary' as const, bytes: 4, openable: false }, modified: { kind: 'text' as const } } } };
    const { api, store } = await failingFirst(diff, 'doc-new', { 'doc-new': text('doc-new', 'b') });
    const first = mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    expect(failure(first)).toBe("alert: Damocles could not open 'a.ts'.");
    expect(editors).toEqual([]);
    remount(first);

    mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    expect(editors[0]!.model?.getValue()).toBe('b');
  });

  it('says so in a merge tab whose Result could not load, which shows the merge once a later show of the tab loads it', async () => {
    const merge = tab('m', { kind: 'merge', title: 'a.ts', displayPath: '/srv/a.ts', documentId: 'doc-m', merge: { upload: true, path: 'src/a.ts', documentId: 'doc-m' } }) as ShellEditorTab & { merge: NonNullable<ShellEditorTab['merge']> };
    const { api, store } = await failingFirst(merge, 'doc-m', { 'doc-m': text('doc-m', 'resolved\n') });
    const label = { title: 'side', marker: 'side' };
    vi.mocked(api.uploadMergeInputs).mockResolvedValue({ ok: true, base: 'a\n', current: 'b\n', incoming: 'c\n', labels: { current: label, incoming: label, base: label }, operation: 'merge' });
    const first = mountWith(MergeEditor, store, { api, tab: merge });
    await flushPromises();
    expect(failure(first)).toBe("alert: Damocles could not open 'a.ts'.");
    expect(first.find('[data-testid="merge-failure"]').exists()).toBe(false);
    expect(first.find('[role="progressbar"]').exists()).toBe(false);
    expect(editors).toEqual([]);
    remount(first);

    const second = mountWith(MergeEditor, store, { api, tab: merge });
    await flushPromises();
    expect(failure(second)).toBeUndefined();
    expect(editors).toHaveLength(3);
    expect(editors[2]!.options[0]).toMatchObject({ model: store.bufferModel('doc-m') });
    expect(second.get('[data-testid="merge-status"]').text()).toBe('All conflicts resolved');
  });

  it('says the merge inputs could not be read, and stops its bar, when main throws on the request', async () => {
    const merge = tab('m', { kind: 'merge', title: 'a.ts', displayPath: '/srv/a.ts', documentId: 'doc-m', merge: { upload: true, path: 'src/a.ts', documentId: 'doc-m' } }) as ShellEditorTab & { merge: NonNullable<ShellEditorTab['merge']> };
    const { api, store } = await failingFirst(merge, 'none', { 'doc-m': text('doc-m', 'resolved\n') });
    vi.mocked(api.uploadMergeInputs).mockRejectedValue(new Error('main threw'));
    const wrapper = mountWith(MergeEditor, store, { api, tab: merge });
    await flushPromises();
    expect(wrapper.get('[data-testid="merge-failure"]').text()).toBe("Couldn't read the versions to merge. See the Git output.");
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false);
    expect(editors).toEqual([]);
  });
});

describe('a text tab\'s view state', () => {
  const props = (api: FakeShellApi, shown: ShellEditorTab) => ({ api, tab: shown, menuShortcuts: STATE.shortcuts.editorMenu });

  it('comes back after another kind of tab showed in between, which unmounts the editor', async () => {
    const code = tab('a', { title: 'a.ts' });
    const { api, store } = await setup(state([code, tab('img', { kind: 'image' })]), { 'doc-a': text('doc-a', 'const a = 1;\n'.repeat(900)) });
    const first = mountWith(CodeEditor, store, props(api, code));
    await flushPromises();
    editors[0]!.scrollTop = 4_000;
    first.unmount();
    mounted.splice(mounted.indexOf(first), 1);

    mountWith(CodeEditor, store, props(api, code));
    await flushPromises();
    expect(editors[1]!.model).toBe(models.get('damocles-document://doc-a/a.ts'));
    expect(editors[1]!.scrollTop).toBe(4_000);
  });

  it('is not given a model by a show that resolves after the editor unmounted', async () => {
    const code = tab('a', { title: 'a.ts' });
    let resolve: (content: ShellDocumentContent) => void = () => {};
    const slow = new Promise<ShellDocumentContent>((settle) => { resolve = settle; });
    const { api, store } = await setup(state([code]), { 'doc-a': slow });
    const wrapper = mountWith(CodeEditor, store, props(api, code));
    await flushPromises();
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    resolve(text('doc-a', 'late'));
    await flushPromises();
    expect(editors[0]!.disposed).toBe(true);
    expect(editors[0]!.setModelCalls.filter((call) => call.model !== null)).toEqual([]);
  });

  it('is not shown again by a push of the same tab, and is by a change of what the editor shows', async () => {
    const code = tab('a', { title: 'a.ts' });
    const { api, store } = await setup(state([code]), { 'doc-a': text('doc-a', 'const a = 1;') });
    const wrapper = mountWith(CodeEditor, store, props(api, code));
    await flushPromises();
    expect(editors[0]!.setModelCalls).toHaveLength(1);

    await wrapper.setProps({ tab: { ...code } });
    await flushPromises();
    expect(editors[0]!.setModelCalls).toHaveLength(1);

    await wrapper.setProps({ tab: { ...code, readOnly: true } });
    await flushPromises();
    expect(editors[0]!.setModelCalls).toHaveLength(2);
  });

  it('keeps an edit main has not heard of as modified across a push of the same tab', async () => {
    const code = tab('a', { title: 'a.ts', git: { repoId: 'r1', path: 'a.ts' } });
    const { api, store } = await setup(state([code]), { 'doc-a': text('doc-a', 'const a = 1;') });
    const wrapper = mountWith(CodeEditor, store, props(api, code));
    await flushPromises();
    (editors[0]!.model as FakeModel).type('const a = 2;');

    await wrapper.setProps({ tab: { ...code } });
    await flushPromises();
    await store.runCommand('copyPermalink');
    expect(api.forge.link).toHaveBeenCalledWith(expect.objectContaining({ action: 'copyPermalink', modified: true }));
  });

  it('comes back for a diff tab, which is keyed by its tab and unmounts whenever another tab shows', async () => {
    const diff = diffTab();
    const { api, store } = await setup(state([diff]), { 'doc-old': text('doc-old', 'a'), 'doc-new': text('doc-new', 'b') });
    const first = mountWith(DiffEditor, store, props(api, diff));
    await flushPromises();
    diffEditors[0]!.scrollTop = 2_500;
    first.unmount();
    mounted.splice(mounted.indexOf(first), 1);

    mountWith(DiffEditor, store, props(api, diff));
    await flushPromises();
    expect(diffEditors[1]!.scrollTop).toBe(2_500);
  });
});

describe('a diff tab', () => {
  it('shows a side main sends no text for as its placeholder beside the text side, with Open Anyway only for the file on disk', async () => {
    const binaryHead: ShellEditorTab & { diff: NonNullable<ShellEditorTab['diff']> } = {
      ...diffTab(),
      diff: { ...diffTab().diff, sides: { original: { kind: 'notDisplayed', reason: 'binary', bytes: 2048, openable: false }, modified: { kind: 'text' } } },
    };
    const { api, store } = await setup(state([binaryHead]), { 'doc-old': { kind: 'notDisplayed', documentId: 'doc-old', reason: 'binary', bytes: 2048 }, 'doc-new': text('doc-new', 'b') });
    const wrapper = mountWith(DiffEditor, store, { api, tab: binaryHead, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    const original = wrapper.get('[data-side="original"]');
    expect(original.get('[data-testid="diff-not-displayed"]').text()).toContain('This file is not displayed');
    expect(original.text()).toContain('It is a binary file. 2 kB');
    expect(original.find('[data-testid="diff-open-anyway"]').exists()).toBe(false);
    expect(wrapper.get('[data-side="modified"]').find('[data-testid="diff-text-side"]').exists()).toBe(true);
    expect(diffEditors).toEqual([]);
    expect(editors).toHaveLength(1);
    expect(editors[0]!.model).toBe(models.get('damocles-document://doc-new/untitled'));
    expect(editors[0]!.options[0]).toMatchObject({ readOnly: false });
    expect(wrapper.get('[data-testid="diff-editor"]').attributes('data-monaco-ready')).toBe('true');
    expect(api.getDocument).not.toHaveBeenCalledWith('doc-old');
    // a diff with a side that is not text counts no lines
    expect(store.diffStats.value.has('d')).toBe(false);

    const largeFile: ShellEditorTab & { diff: NonNullable<ShellEditorTab['diff']> } = {
      ...diffTab(),
      id: 'd2',
      diff: { ...diffTab().diff, originalId: 'doc-new', modifiedId: 'doc-big', sides: { original: { kind: 'text' }, modified: { kind: 'notDisplayed', reason: 'tooLarge', bytes: 12 * 1024 * 1024, openable: true } } },
    };
    const large = mountWith(DiffEditor, store, { api, tab: largeFile, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    const modified = large.get('[data-side="modified"]');
    expect(modified.text()).toContain('It is too large to open in the editor. 12 MB');
    expect(editors[1]!.options[0]).toMatchObject({ readOnly: true });
    expect(store.diffStats.value.has('d2')).toBe(false);
    await modified.get('[data-testid="diff-open-anyway"]').trigger('click');
    expect(api.editorTab).toHaveBeenCalledWith({ action: 'openFile', tabId: 'd2' });
  });

  it('moves between the changes of a diff with no git behind it, from the palette and from either side\'s keys', async () => {
    const diff = diffTab();
    const { api, store } = await setup(state([diff]), { 'doc-old': text('doc-old', 'a'), 'doc-new': text('doc-new', 'b') });
    const wrapper = mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    await store.runCommand('nextChange');
    await store.runCommand('previousChange');
    expect(diffEditors[0]!.moves).toEqual(['next', 'previous']);
    for (const side of diffEditors[0]!.sides) expect(side.actions).toContain('damocles.git.nextChange');
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    for (const side of diffEditors[0]!.sides) expect(side.actions).toEqual([]);
  });

  it('counts the lines of the diff its editor shows, each time Monaco computes it again, and drops the count once unmounted', async () => {
    const diff = diffTab();
    const { api, store } = await setup(state([diff]), { 'doc-old': text('doc-old', 'a'), 'doc-new': text('doc-new', 'b') });
    const wrapper = mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    expect(store.diffStats.value.get('d')).toBeUndefined();

    // an insertion of two lines after line 3, a change of lines 5-6 into one line, a deletion of line 9
    diffEditors[0]!.updateDiff([
      { originalStartLineNumber: 3, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 5 },
      { originalStartLineNumber: 5, originalEndLineNumber: 6, modifiedStartLineNumber: 7, modifiedEndLineNumber: 7 },
      { originalStartLineNumber: 9, originalEndLineNumber: 9, modifiedStartLineNumber: 9, modifiedEndLineNumber: 0 },
    ]);
    expect(store.diffStats.value.get('d')).toEqual({ added: 3, removed: 3 });

    // the index side caught up with the working file after a stage
    diffEditors[0]!.updateDiff([]);
    expect(store.diffStats.value.get('d')).toEqual({ added: 0, removed: 0 });

    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    expect(store.diffStats.value.has('d')).toBe(false);
  });

  it('shows the count of the newest diff editor of a tab still mounted, whichever of its editors unmounts first', async () => {
    const diff = diffTab();
    const { api, store } = await setup(state([diff]), { 'doc-old': text('doc-old', 'a'), 'doc-new': text('doc-new', 'b') });
    const editorOf = () => mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    const unmount = (wrapper: ReturnType<typeof editorOf>): void => {
      wrapper.unmount();
      mounted.splice(mounted.indexOf(wrapper), 1);
    };
    const changed = (lines: number) => [{ originalStartLineNumber: 1, originalEndLineNumber: lines, modifiedStartLineNumber: 1, modifiedEndLineNumber: lines }];
    const first = editorOf();
    const second = editorOf();
    await flushPromises();
    diffEditors[0]!.updateDiff(changed(1));
    diffEditors[1]!.updateDiff(changed(2));
    expect(store.diffStats.value.get('d')).toEqual({ added: 2, removed: 2 });
    unmount(first);
    expect(store.diffStats.value.get('d')).toEqual({ added: 2, removed: 2 });

    const third = editorOf();
    await flushPromises();
    diffEditors[2]!.updateDiff(changed(3));
    expect(store.diffStats.value.get('d')).toEqual({ added: 3, removed: 3 });
    unmount(third);
    expect(store.diffStats.value.get('d')).toEqual({ added: 2, removed: 2 });
    unmount(second);
    expect(store.diffStats.value.has('d')).toBe(false);
  });

  it('takes a focus request that came while its documents loaded once its editor exists', async () => {
    const diff = diffTab();
    let resolve: (content: ShellDocumentContent) => void = () => {};
    const slow = new Promise<ShellDocumentContent>((settle) => { resolve = settle; });
    const { api, store } = await setup(state([diff]), { 'doc-old': text('doc-old', 'a'), 'doc-new': slow });
    mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    store.requestFocus('d');
    await flushPromises();
    expect(store.focusRequest.value?.tabId).toBe('d');
    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');
    resolve(text('doc-new', 'b'));
    await flushPromises();
    expect(focus).toHaveBeenCalledOnce();
    expect(focus.mock.contexts[0]).toBe(diffEditors[0]!.getModifiedEditor());
    expect(store.focusRequest.value).toBeNull();
  });

  it('takes the editor settings live, as every other editor does', async () => {
    const diff = diffTab();
    const { api, store } = await setup(state([diff]), { 'doc-old': text('doc-old', 'a'), 'doc-new': text('doc-new', 'b') });
    mountWith(DiffEditor, store, { api, tab: diff, menuShortcuts: STATE.shortcuts.editorMenu });
    await flushPromises();
    api.pushEditorState(state([diff], { fontSize: 18, wordWrap: 'on', renderWhitespace: 'all' }));
    await flushPromises();
    expect(diffEditors[0]!.options.at(-1)).toEqual({ fontSize: 18, wordWrap: 'on', renderWhitespace: 'all' });
  });
});

describe('focus an open asked for, in the editor pane', () => {
  it('goes to a code tab\'s editor once its text loads, and is not taken by the tab in the strip meanwhile', async () => {
    const code = tab('a', { title: 'a.ts' });
    let resolve: (content: ShellDocumentContent) => void = () => {};
    const slow = new Promise<ShellDocumentContent>((settle) => { resolve = settle; });
    const { api, store } = await setup(state([]), { 'doc-a': slow });
    await mountPane(store, api);
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');

    api.editorFocus('a');
    api.pushEditorState(state([code]));
    await flushPromises();
    expect(document.activeElement).toBe(outside);
    expect(store.focusRequest.value?.tabId).toBe('a');
    resolve(text('doc-a', 'const a = 1;'));
    await flushPromises();
    expect(focus).toHaveBeenCalledOnce();
    expect(focus.mock.contexts[0]).toBe(editors[0]);
    expect(document.activeElement).toBe(outside);
    expect(store.focusRequest.value).toBeNull();
    outside.remove();
  });

  it('goes to the text editor a notDisplayed tab turns into with Open Anyway, never to its tab in the strip', async () => {
    const big = tab('big', { kind: 'notDisplayed', title: 'big.log', documentId: 'doc-big' });
    const { api, store } = await setup(state([big]), { 'doc-big': { kind: 'notDisplayed', documentId: 'doc-big', reason: 'tooLarge', bytes: 20_000_000, openAnyway: true } });
    const pane = await mountPane(store, api);
    const openAnyway = pane.get('[data-testid="editor-open-anyway"]').element as HTMLElement;
    openAnyway.focus();
    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');
    // main's order: the document's text, the focus request, then the state whose tab is a code tab
    api.documentChanged({ documentId: 'doc-big', content: text('doc-big', 'one line') });
    api.editorFocus('big');
    await flushPromises();
    expect(store.focusRequest.value?.tabId).toBe('big');
    api.pushEditorState(state([{ ...big, kind: 'code' }]));
    await flushPromises();
    expect(focus).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(editorTabElement('big'));
    expect(store.focusRequest.value).toBeNull();
  });

  it('goes to a merge tab\'s Result when it comes while the merge shows, as F6 asks', async () => {
    const merge = tab('m', { kind: 'merge', title: 'a.ts', displayPath: '/srv/a.ts', documentId: 'doc-m', merge: { upload: true, path: 'src/a.ts', documentId: 'doc-m' } }) as ShellEditorTab & { merge: NonNullable<ShellEditorTab['merge']> };
    const { api, store } = await setup(state([merge]), { 'doc-m': text('doc-m', 'resolved\n') });
    const label = { title: 'side', marker: 'side' };
    vi.mocked(api.uploadMergeInputs).mockResolvedValue({ ok: true, base: 'a\n', current: 'b\n', incoming: 'c\n', labels: { current: label, incoming: label, base: label }, operation: 'merge' });
    await mountPane(store, api);
    expect(editors).toHaveLength(3);
    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');
    store.requestFocus('m');
    await flushPromises();
    expect(focus).toHaveBeenCalledOnce();
    expect(focus.mock.contexts[0]).toBe(editors[2]);
    expect(store.focusRequest.value).toBeNull();
  });

  it('goes to a Search Editor\'s results, never to its tab in the strip', async () => {
    const { api, store } = await setup(state([]), { 'doc-s': text('doc-s', '1 result - 1 file') });
    await mountPane(store, api);
    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');
    api.editorFocus('s');
    api.pushEditorState(state([searchEditor]));
    await flushPromises();
    expect(focus).toHaveBeenCalledOnce();
    expect(focus.mock.contexts[0]).toBe(editors[0]);
    expect(document.activeElement).not.toBe(editorTabElement('s'));
    expect(store.focusRequest.value).toBeNull();
  });

  const label = { title: 'side', marker: 'side' };
  const inputs = { ok: true as const, base: 'a\n', current: 'b\n', incoming: 'c\n', labels: { current: label, incoming: label, base: label }, operation: 'merge' as const };
  const searchEditor = tab('s', { kind: 'searchEditor', searchEditor: SEARCH_EDITOR });
  const upload = tab('m', { kind: 'merge', merge: { upload: true, path: 'src/a.ts', documentId: 'doc-m' } });
  const repository = tab('m', { kind: 'merge', merge: { repoId: 'repo-1', path: 'src/a.ts', documentId: 'doc-m' } });
  const oneSided = { ...diffTab(), diff: { ...diffTab().diff, sides: { original: { kind: 'notDisplayed' as const, reason: 'binary' as const, openable: false }, modified: { kind: 'text' as const } } } };
  const offline = (documentId: string): ShellDocumentContent => ({ kind: 'offline', documentId, hostId: 'h1', hostName: 'prod' });
  // how the tab's editor cannot show: a document main could not give, one of a host that is away, or refused merge inputs
  type Failing = { shown: ShellEditorTab; rejects?: string; away?: string; refused?: true };
  const FAILING: ReadonlyArray<readonly [name: string, failing: Failing]> = [
    ['a code tab whose file did not load', { shown: tab('a'), rejects: 'doc-a' }],
    ['a code tab whose host is offline', { shown: tab('a'), away: 'doc-a' }],
    ['a Search Editor whose results did not load', { shown: searchEditor, rejects: 'doc-s' }],
    ['a Search Editor whose host is offline', { shown: searchEditor, away: 'doc-s' }],
    ['a diff whose side did not load', { shown: diffTab(), rejects: 'doc-new' }],
    ['a diff whose one text side did not load', { shown: oneSided, rejects: 'doc-new' }],
    ['an upload merge whose Result did not load', { shown: upload, rejects: 'doc-m' }],
    ['a merge whose file is no longer conflicted', { shown: repository, refused: true }],
  ];

  /** The pane showing nothing yet; after repair main answers every load and request. */
  async function failingPane({ rejects, away, refused }: Failing): Promise<{ api: FakeShellApi; store: EditorStore; outside: HTMLElement; repair: () => void }> {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let failing = true;
    const { api, store } = await setup(state([]), {});
    vi.mocked(api.getDocument).mockImplementation(async (documentId) => {
      if (failing && documentId === rejects) throw new Error('main could not read it');
      return failing && documentId === away ? offline(documentId) : text(documentId, 'text\n');
    });
    vi.mocked(api.uploadMergeInputs).mockResolvedValue(inputs);
    vi.mocked(api.scm.mergeInputs).mockImplementation(async () => (failing && refused ? { ok: false, reason: 'notConflicted' } : inputs));
    await mountPane(store, api);
    const outside = document.createElement('button');
    outside.id = 'outside';
    document.body.append(outside);
    outside.focus();
    return { api, store, outside, repair: () => { failing = false; } };
  }
  afterEach(() => document.getElementById('outside')?.remove());

  it.each(FAILING)('goes to the tab in the strip for %s: on an open that waited for it, on F6 and on a remount', async (_name, failing) => {
    const { shown } = failing;
    const { api, store, outside } = await failingPane(failing);
    const open = async (): Promise<void> => {
      api.editorFocus(shown.id);
      api.pushEditorState(state([shown]));
      await flushPromises();
    };
    await open();
    expect(document.activeElement).toBe(editorTabElement(shown.id));
    expect(store.focusRequest.value).toBeNull();

    outside.focus();
    store.requestFocus(shown.id);
    await flushPromises();
    expect(document.activeElement).toBe(editorTabElement(shown.id));
    expect(store.focusRequest.value).toBeNull();

    // another tab shows in its place, which unmounts its editor
    api.pushEditorState({ ...state([tab('img', { kind: 'image' }), shown]) });
    await flushPromises();
    outside.focus();
    await open();
    expect(document.activeElement).toBe(editorTabElement(shown.id));
    expect(store.focusRequest.value).toBeNull();
  });

  it.each(FAILING.filter(([, { away }]) => away === undefined))('goes to the editor for %s, once a later show of the tab loads it', async (_name, failing) => {
    const { shown } = failing;
    const { api, store, repair } = await failingPane(failing);
    api.pushEditorState(state([shown]));
    await flushPromises();
    api.pushEditorState(state([tab('img', { kind: 'image' }), shown]));
    await flushPromises();
    repair();
    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');
    api.editorFocus(shown.id);
    api.pushEditorState(state([shown]));
    await flushPromises();
    expect(focus).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(editorTabElement(shown.id));
    expect(store.focusRequest.value).toBeNull();
  });

  it('goes to the tab in the strip once the shown tab\'s new document fails to load, never to the hidden editor', async () => {
    const shown = tab('a');
    const { api, store, outside } = await failingPane({ shown, rejects: 'doc-a2' });
    api.pushEditorState(state([shown]));
    await flushPromises();
    api.pushEditorState(state([{ ...shown, documentId: 'doc-a2' }]));
    await flushPromises();
    outside.focus();
    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');
    store.requestFocus('a');
    await flushPromises();
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editorTabElement('a'));
    expect(store.focusRequest.value).toBeNull();
  });

  it.each<[string, ShellEditorTab]>([
    ['code tab', tab('a')],
    ['Search Editor', searchEditor],
    ['two-sided diff', diffTab()],
    ['one-sided diff', oneSided],
    ['merge', upload],
  ])('goes to the tab in the strip for a %s whose text editor itself did not load, which is logged once', async (_name, shown) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('the chunk did not load');
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => state([])), getDocument: vi.fn(async (documentId: string) => text(documentId, 'text\n')) });
    vi.mocked(api.uploadMergeInputs).mockResolvedValue(inputs);
    const store = createEditorStore(api, async () => { throw failure; });
    await store.start();
    await mountPane(store, api);
    api.editorFocus(shown.id);
    api.pushEditorState(state([shown]));
    await flushPromises();
    expect(document.activeElement).toBe(editorTabElement(shown.id));
    expect(store.focusRequest.value).toBeNull();
    expect(logged.mock.calls).toEqual([['[editor] loading Monaco failed', failure]]);
  });

  it('yields to a press that moved focus while the merge was reading its versions', async () => {
    const { api, store } = await failingPane({ shown: repository, refused: true });
    let answer: (result: { ok: false; reason: 'notConflicted' }) => void = () => {};
    vi.mocked(api.scm.mergeInputs).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    api.editorFocus('m');
    api.pushEditorState(state([repository]));
    await flushPromises();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
    const next = document.createElement('button');
    document.body.append(next);
    next.focus();
    answer({ ok: false, reason: 'notConflicted' });
    await flushPromises();
    expect(document.activeElement).toBe(next);
    expect(store.focusRequest.value).toBeNull();
    next.remove();
  });
});

describe('an editor whose document\'s text comes after its attempt to show it', () => {
  type Answer = ShellDocumentContent | Promise<ShellDocumentContent> | 'fails';
  const label = { title: 'side', marker: 'side' };
  const inputs = { ok: true as const, base: 'a\n', current: 'b\n', incoming: 'c\n', labels: { current: label, incoming: label, base: label }, operation: 'merge' as const };
  const code = tab('a', { title: 'a.ts' });
  const searchEditor = tab('s', { kind: 'searchEditor', searchEditor: SEARCH_EDITOR });
  const oneSided = { ...diffTab(), diff: { ...diffTab().diff, sides: { original: { kind: 'notDisplayed' as const, reason: 'binary' as const, openable: false }, modified: { kind: 'text' as const } } } };
  const merge = tab('m', { kind: 'merge', merge: { upload: true, path: 'src/a.ts', documentId: 'doc-m' } });
  const other = tab('b', { title: 'b.ts' });
  const image = tab('img', { kind: 'image' });
  // every text an editor of each kind was given, in order
  const textsShown = (): string[] => editors.flatMap((each) => each.setModelCalls.map((call) => call.model!.getValue()));
  const diffsShown = (): string[][] => diffEditors.flatMap((each) => each.setModelCalls.map(({ original, modified }) => [original.getValue(), modified.getValue()]));
  const mergesShown = (): string[][] => [editors.flatMap((each) => (each.options[0]!['model'] ? [(each.options[0]!['model'] as FakeModel).getValue()] : []))].filter((panes) => panes.length > 0);

  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: Error) => void } {
    let resolve: (value: T) => void = () => {};
    let reject: (reason: Error) => void = () => {};
    const promise = new Promise<T>((settle, fail) => { resolve = settle; reject = fail; });
    return { promise, resolve, reject };
  }

  /** The pane showing `shown`; a test changes what main answers for a document in `main`, and `requests` counts from here on. */
  async function paneOf(shown: ShellEditorTab, main: Record<string, Answer>): Promise<{ api: FakeShellApi; store: EditorStore; pane: VueWrapper; requests: (documentId: string) => number }> {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { api, store } = await setup(state([shown]), {});
    vi.mocked(api.getDocument).mockImplementation(async (documentId) => {
      const answer = main[documentId] ?? 'fails';
      if (answer === 'fails') throw new Error('main could not read it');
      return answer;
    });
    vi.mocked(api.uploadMergeInputs).mockResolvedValue(inputs);
    const pane = await mountPane(store, api);
    vi.mocked(api.getDocument).mockClear();
    return { api, store, pane, requests: (documentId) => vi.mocked(api.getDocument).mock.calls.filter(([asked]) => asked === documentId).length };
  }
  const saysFailed = (pane: VueWrapper): boolean => pane.find('[data-testid="editor-load-failed"]').exists();
  async function push(api: FakeShellApi, tabs: ShellEditorTab[], activeTabId = tabs[0]!.id): Promise<void> {
    api.pushEditorState({ ...state(tabs.map((each) => ({ ...each }))), activeTabId });
    await flushPromises();
  }
  async function pushText(api: FakeShellApi, content: ShellDocumentContent): Promise<void> {
    api.documentChanged({ documentId: content.documentId, content });
    await flushPromises();
  }
  /** The load of another view of the document, which every view asks the store for. */
  async function loadElsewhere(store: EditorStore, documentId: string): Promise<void> {
    await store.loadShown(documentId);
    await flushPromises();
  }

  it('shows a code tab once a state push loads it, after a push whose load failed again', async () => {
    const main: Record<string, Answer> = { 'doc-a': 'fails' };
    const { api, pane, requests } = await paneOf(code, main);
    expect(saysFailed(pane)).toBe(true);
    await push(api, [code]);
    expect(saysFailed(pane)).toBe(true);
    expect(textsShown()).toEqual([]);

    main['doc-a'] = text('doc-a', 'const a = 1;');
    await push(api, [code]);
    expect(saysFailed(pane)).toBe(false);
    expect(textsShown()).toEqual(['const a = 1;']);
    expect(pane.get('[data-testid="code-editor"]').attributes('data-monaco-ready')).toBe('true');
    expect(requests('doc-a')).toBe(2);
  });

  it('puts the line an open asked for in view once the text comes, measured in the pane that hid the editor until then', async () => {
    const main: Record<string, Answer> = { 'doc-a': 'fails' };
    const { api, store, pane } = await paneOf(image, main);
    api.editorReveal({ tabId: 'a', line: 2 });
    await push(api, [code]);
    expect(saysFailed(pane)).toBe(true);
    main['doc-a'] = text('doc-a', 'one\ntwo\nthree');
    const measured = vi.spyOn(editors[0]!, 'layout').mockImplementation(() => {
      expect(pane.get('[data-testid="code-editor"]').isVisible()).toBe(true);
    });
    const revealed = vi.spyOn(editors[0]!, 'revealLineInCenter');
    await push(api, [code]);
    expect(editors[0]!.positions).toEqual([2]);
    expect(measured).toHaveBeenCalledOnce();
    expect(measured).toHaveBeenCalledBefore(revealed);
    expect(store.revealRequest.value).toBeNull();
  });

  it('shows a two-sided diff once another tab loads the side it missed', async () => {
    const main: Record<string, Answer> = { 'doc-old': text('doc-old', 'a'), 'doc-new': 'fails' };
    const { store, pane, requests } = await paneOf(diffTab(), main);
    expect(saysFailed(pane)).toBe(true);
    main['doc-new'] = text('doc-new', 'b');
    await loadElsewhere(store, 'doc-new');
    expect(saysFailed(pane)).toBe(false);
    expect(diffsShown()).toEqual([['a', 'b']]);
    expect(pane.get('[data-testid="diff-editor"]').attributes('data-monaco-ready')).toBe('true');
    expect([requests('doc-old'), requests('doc-new')]).toEqual([0, 1]);
  });

  it('shows a two-sided diff that missed both sides only once both came', async () => {
    const main: Record<string, Answer> = { 'doc-old': 'fails', 'doc-new': 'fails' };
    const { store, pane, requests } = await paneOf(diffTab(), main);
    main['doc-old'] = text('doc-old', 'a');
    main['doc-new'] = text('doc-new', 'b');
    await loadElsewhere(store, 'doc-old');
    expect(saysFailed(pane)).toBe(true);
    expect(diffsShown()).toEqual([]);
    expect(requests('doc-new')).toBe(0);
    await loadElsewhere(store, 'doc-new');
    expect(saysFailed(pane)).toBe(false);
    expect(diffsShown()).toEqual([['a', 'b']]);
  });

  it('shows a diff\'s one text side once another tab loads it', async () => {
    const main: Record<string, Answer> = { 'doc-new': 'fails' };
    const { store, pane, requests } = await paneOf(oneSided, main);
    expect(saysFailed(pane)).toBe(true);
    main['doc-new'] = text('doc-new', 'b');
    await loadElsewhere(store, 'doc-new');
    expect(saysFailed(pane)).toBe(false);
    expect(textsShown()).toEqual(['b']);
    expect(requests('doc-new')).toBe(1);
  });

  it('shows a merge once another tab loads its Result, from the inputs main already gave', async () => {
    const main: Record<string, Answer> = { 'doc-m': 'fails' };
    const { api, store, pane, requests } = await paneOf(merge, main);
    const complete = () => pane.get('[data-testid="merge-complete"]').attributes('disabled');
    expect(saysFailed(pane)).toBe(true);
    expect(complete()).toBeDefined();
    main['doc-m'] = text('doc-m', 'resolved\n');
    await loadElsewhere(store, 'doc-m');
    expect(saysFailed(pane)).toBe(false);
    expect(mergesShown()).toEqual([['c\n', 'b\n', 'resolved\n']]);
    expect(complete()).toBeUndefined();
    expect(api.uploadMergeInputs).toHaveBeenCalledOnce();
    expect(requests('doc-m')).toBe(1);
  });

  it('shows a merge whose Result failed and came while main still read its inputs', async () => {
    const main: Record<string, Answer> = { 'doc-m': 'fails' };
    const { api, store, pane } = await paneOf(image, main);
    const answer = deferred<typeof inputs>();
    vi.mocked(api.uploadMergeInputs).mockReturnValue(answer.promise);
    await push(api, [merge]);
    expect(saysFailed(pane)).toBe(true);
    main['doc-m'] = text('doc-m', 'resolved\n');
    await loadElsewhere(store, 'doc-m');
    expect(mergesShown()).toEqual([]);
    answer.resolve(inputs);
    await flushPromises();
    expect(mergesShown()).toEqual([['c\n', 'b\n', 'resolved\n']]);
  });

  it('keeps a refused merge refused when its Result comes, and asks main for no other inputs', async () => {
    const main: Record<string, Answer> = { 'doc-m': 'fails' };
    const { api, store, pane } = await paneOf(image, main);
    vi.mocked(api.uploadMergeInputs).mockResolvedValue({ ok: false, reason: 'notConflicted' });
    await push(api, [merge]);
    main['doc-m'] = text('doc-m', 'resolved\n');
    await loadElsewhere(store, 'doc-m');
    expect(saysFailed(pane)).toBe(false);
    expect(pane.find('[data-testid="merge-failure"]').exists()).toBe(true);
    expect(mergesShown()).toEqual([]);
    expect(api.uploadMergeInputs).toHaveBeenCalledOnce();
  });

  it('shows a Search Editor\'s results once its next run brings them', async () => {
    const { api, pane, requests } = await paneOf(searchEditor, {});
    expect(saysFailed(pane)).toBe(true);
    await pushText(api, text('doc-s', '1 result - 1 file'));
    expect(saysFailed(pane)).toBe(false);
    expect(textsShown()).toEqual(['1 result - 1 file']);
    // the results' own keys, which SearchEditorTab adds once its editor shows them
    expect(editors[0]!.actions.filter((id) => id === 'damocles.searchEditor.openResult')).toHaveLength(1);
    expect(requests('doc-s')).toBe(0);
  });

  it('shows a document main pushed before its load failed, with no failure left', async () => {
    const load = deferred<ShellDocumentContent>();
    const { api, pane } = await paneOf(code, { 'doc-a': load.promise });
    await pushText(api, text('doc-a', 'pushed'));
    load.reject(new Error('main could not read it'));
    await flushPromises();
    expect(saysFailed(pane)).toBe(false);
    expect(textsShown()).toEqual(['pushed']);
  });

  it.each<[string, ShellDocumentContent]>([
    ['whose host is offline', { kind: 'offline', documentId: 'doc-a', hostId: 'h1', hostName: 'prod' }],
    ['past the size main opens', { kind: 'notDisplayed', documentId: 'doc-a', reason: 'tooLarge', bytes: 11, openAnyway: true }],
  ])('shows nothing of a document %s, and its text once it has some', async (_name, content) => {
    const { api, requests } = await paneOf(code, { 'doc-a': content });
    await pushText(api, { ...content });
    expect(textsShown()).toEqual([]);
    await pushText(api, text('doc-a', 'const a = 1;'));
    expect(textsShown()).toEqual(['const a = 1;']);
    expect(requests('doc-a')).toBe(0);
  });

  it.each<[string, ShellEditorTab, string, () => unknown, unknown]>([
    ['code tab', code, 'doc-a', textsShown, ['text']],
    ['Search Editor', searchEditor, 'doc-s', textsShown, ['text']],
    ['two-sided diff', diffTab(), 'doc-new', diffsShown, [['a', 'text']]],
    ['one-sided diff', oneSided, 'doc-new', textsShown, ['text']],
    ['merge', merge, 'doc-m', mergesShown, [['c\n', 'b\n', 'text']]],
  ])('shows a %s once when its first load succeeds', async (_name, shown, documentId, seen, expected) => {
    const load = deferred<ShellDocumentContent>();
    const { api, store, pane, requests } = await paneOf(shown, { 'doc-old': text('doc-old', 'a'), [documentId]: load.promise });
    const model = vi.spyOn(store, 'model');
    await push(api, [shown]);
    load.resolve(text(documentId, 'text'));
    await flushPromises();
    expect(seen()).toEqual(expected);
    expect(model.mock.calls.filter(([asked]) => asked === documentId)).toHaveLength(1);
    expect(saysFailed(pane)).toBe(false);
    expect(requests(documentId)).toBe(0);
  });

  it('keeps the tab the user switched to while the failed one loads again', async () => {
    const main: Record<string, Answer> = { 'doc-a': 'fails', 'doc-b': text('doc-b', 'other') };
    const { api } = await paneOf(code, main);
    const retry = deferred<ShellDocumentContent>();
    main['doc-a'] = retry.promise;
    await push(api, [code, other]);
    await push(api, [code, other], 'b');
    retry.resolve(text('doc-a', 'const a = 1;'));
    await flushPromises();
    expect(textsShown()).toEqual(['other']);
    await push(api, [code, other]);
    expect(textsShown()).toEqual(['other', 'const a = 1;']);
  });

  it.each<[string, ShellEditorTab, string[]]>([
    ['another text tab shows', other, ['other']],
    ['the editor unmounts', image, []],
  ])('drops a late show whose model is still being made once %s', async (_name, next, expected) => {
    const main: Record<string, Answer> = { 'doc-a': 'fails', 'doc-b': text('doc-b', 'other') };
    const { api, store } = await paneOf(code, main);
    const made = deferred<void>();
    const model = store.model;
    const making = vi.spyOn(store, 'model').mockImplementation(async (documentId) => {
      if (documentId === 'doc-a') await made.promise;
      return model(documentId);
    });
    main['doc-a'] = text('doc-a', 'const a = 1;');
    await push(api, [code, next]);
    expect(making.mock.calls).toEqual([['doc-a']]);
    await push(api, [next, code]);
    made.resolve();
    await flushPromises();
    expect(textsShown()).toEqual(expected);
  });

  it('keeps the document the tab has now when the one it had before loads late', async () => {
    const before = deferred<ShellDocumentContent>();
    const { api } = await paneOf(code, { 'doc-a': before.promise, 'doc-a2': text('doc-a2', 'now') });
    await push(api, [{ ...code, documentId: 'doc-a2' }]);
    before.resolve(text('doc-a', 'before'));
    await flushPromises();
    expect(textsShown()).toEqual(['now']);
  });

  // each kind of editor with the document it misses
  const KINDS: ReadonlyArray<readonly [name: string, shown: ShellEditorTab, documentId: string]> = [
    ['code tab', code, 'doc-a'],
    ['Search Editor', searchEditor, 'doc-s'],
    ['two-sided diff', diffTab(), 'doc-new'],
    ['one-sided diff', oneSided, 'doc-new'],
    ['merge', merge, 'doc-m'],
  ];

  it.each(KINDS)('leaves focus where the strip took it when a %s shows late, and gives its editor the next request', async (_name, shown, documentId) => {
    const main: Record<string, Answer> = { 'doc-old': text('doc-old', 'a'), [documentId]: 'fails' };
    const { api, store } = await paneOf(image, main);
    api.editorFocus(shown.id);
    await push(api, [shown]);
    expect(document.activeElement).toBe(editorTabElement(shown.id));

    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');
    main[documentId] = text(documentId, 'text');
    await loadElsewhere(store, documentId);
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editorTabElement(shown.id));
    store.requestFocus(shown.id);
    await flushPromises();
    expect(focus).toHaveBeenCalledOnce();
    expect(store.focusRequest.value).toBeNull();
  });

  it.each(KINDS)('gives the editor of a %s a request that comes with its document\'s text', async (_name, shown, documentId) => {
    const { api, store } = await paneOf(shown, { 'doc-old': text('doc-old', 'a') });
    const focus = vi.spyOn(FakeCodeEditor.prototype, 'focus');
    store.requestFocus(shown.id);
    await pushText(api, text(documentId, 'text'));
    expect(focus).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(editorTabElement(shown.id));
    expect(store.focusRequest.value).toBeNull();
  });
});
