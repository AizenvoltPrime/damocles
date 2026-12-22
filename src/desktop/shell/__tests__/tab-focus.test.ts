// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { EditorTabKind, ShellEditorTab } from '../../preload/shell-channels';
import EditorPane from '../editor/EditorPane.vue';
import { createEditorStore, EDITOR_STORE, type EditorStore } from '../editor/editor-store';
import { editorTabElement } from '../editor/page-focus';
import { tabFocusTarget } from '../editor/tab-focus';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { createTerminalStore, TERMINAL_STORE } from '../terminal/terminal-store';
import { shellI18n } from '../i18n';
import { EDITOR_STATE, FakeResizeObserver, fakeShellApi, SEARCH_EDITOR, STATE, type FakeShellApi } from './fakes';

// An open that asked for the editor lands in the editor area for every tab kind: a tab whose component takes no focus of its
// own gets it on its tab in the strip, never in its page view.

const base = { dirty: false, readOnly: false, conflict: false, projectKey: 'p1' } as const;
const media: ShellEditorTab = {
  ...base, id: 'media:p1/clip.mp4', kind: 'media', title: 'clip.mp4', relativePath: 'clip.mp4', displayPath: '/w/alpha/clip.mp4',
  viewer: { kind: 'media', status: 'ready', disk: 'current', media: 'video', width: 1920, height: 1080, durationMs: 141_000, sizeBytes: 1_000 },
};
const pdf: ShellEditorTab = {
  ...base, id: 'pdf:p1/lease.pdf', kind: 'pdf', title: 'lease.pdf', relativePath: 'lease.pdf', displayPath: '/w/alpha/lease.pdf',
  viewer: { kind: 'pdf', status: 'ready', disk: 'current', page: 1, pages: 3, zoom: 'fit-width', percent: 100, rotation: 0, loadedPercent: 100, find: null, filled: false, sizeBytes: 1_000 },
};
const html: ShellEditorTab = {
  ...base, id: 'html:p1/index.html', kind: 'htmlPreview', title: 'Preview index.html', relativePath: 'index.html', displayPath: '/w/alpha/index.html',
  htmlPreview: { status: 'ready', trusted: true },
};
const artifact: ShellEditorTab = {
  dirty: false, readOnly: false, conflict: false, id: 'artifact-0190a0b1-0000-7000-8000-00000000c001', kind: 'artifact', title: 'Release dashboard',
  displayPath: '/home/u/.damocles/artifacts/chat-1/release-dashboard/index.html', artifact: { artifactId: 'chat-1.release-dashboard', status: 'ready' },
};
const terminal: ShellEditorTab = { dirty: false, readOnly: false, conflict: false, id: 'terminal:term-1', kind: 'terminal', title: 'bash', displayPath: 'bash', terminal: { id: 'term-1' } };

const mounted: VueWrapper[] = [];
let outside: HTMLButtonElement;

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  // where keyboard focus is before the open, as a Files row
  outside = document.createElement('button');
  document.body.append(outside);
  outside.focus();
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  outside.remove();
  vi.unstubAllGlobals();
});

async function mountPane(): Promise<{ api: FakeShellApi; store: EditorStore }> {
  const api = fakeShellApi();
  const store = createEditorStore(api);
  await store.start();
  const scm = createScmStore(api.scm);
  await scm.start();
  mounted.push(mount(EditorPane, { props: { api, state: STATE }, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: store, [SCM_STORE]: scm, [TERMINAL_STORE as symbol]: createTerminalStore(api) }, stubs: { PaneGrip: true } }, attachTo: document.body }));
  await flushPromises();
  return { api, store };
}

describe('an open that asked for the editor, for a tab whose component takes no focus of its own', () => {
  it.each([media, pdf, html, artifact])('lands on the $kind tab in the strip once it shows, and never enters its page', async (tab) => {
    const { api, store } = await mountPane();
    // main's order for an open: the focus request, then the state with the opened tab active
    api.editorFocus(tab.id);
    api.pushEditorState({ ...EDITOR_STATE, tabs: [tab], activeTabId: tab.id });
    await flushPromises();
    expect(editorTabElement(tab.id)).not.toBeNull();
    expect(document.activeElement).toBe(editorTabElement(tab.id));
    expect(store.focusRequest.value).toBeNull();
    expect(api.focusPage).not.toHaveBeenCalled();
  });

  it('yields to a press that moved focus while the tab loaded, and ends the request', async () => {
    const { api, store } = await mountPane();
    api.editorFocus(media.id);
    // the user's Tab from where focus was moves it on before the tab shows
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
    const next = document.createElement('button');
    document.body.append(next);
    next.focus();
    api.pushEditorState({ ...EDITOR_STATE, tabs: [media], activeTabId: media.id });
    await flushPromises();
    expect(document.activeElement).toBe(next);
    expect(store.focusRequest.value).toBeNull();
    next.remove();
  });

  it('waits for the tab it names to become active', async () => {
    const { api, store } = await mountPane();
    api.pushEditorState({ ...EDITOR_STATE, tabs: [media, pdf], activeTabId: media.id });
    await flushPromises();
    outside.focus();
    api.editorFocus(pdf.id);
    await flushPromises();
    expect(document.activeElement).toBe(outside);
    expect(store.focusRequest.value?.tabId).toBe(pdf.id);
    api.pushEditorState({ ...EDITOR_STATE, tabs: [media, pdf], activeTabId: pdf.id });
    await flushPromises();
    expect(document.activeElement).toBe(editorTabElement(pdf.id));
  });
});

describe('an open of an artifact that already asks for access', () => {
  it('lands on Deny, leaving no request for the strip to take once the user answered', async () => {
    const { api, store } = await mountPane();
    api.editorFocus(artifact.id);
    api.pushEditorState({ ...EDITOR_STATE, tabs: [{ ...artifact, artifact: { ...artifact.artifact!, accessAsk: { id: 1, access: { kind: 'model' } } } }], activeTabId: artifact.id });
    await flushPromises();
    expect(document.activeElement).toBe(document.querySelector('[data-testid="artifact-access-deny"]'));
    expect(store.focusRequest.value).toBeNull();
    const elsewhere = outside;
    elsewhere.focus();
    api.pushEditorState({ ...EDITOR_STATE, tabs: [artifact], activeTabId: artifact.id });
    await flushPromises();
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe('a click on the terminal tab already active', () => {
  it('leaves focus in the terminal main focused, asking for none on the tab in the strip', async () => {
    const { api, store } = await mountPane();
    api.pushEditorState({ ...EDITOR_STATE, tabs: [media, terminal], activeTabId: terminal.id });
    await flushPromises();
    // main's focus of the terminal and its answer reach the shell in no fixed order; here the focus comes first
    vi.mocked(api.editorTab).mockImplementation(async () => outside.focus());
    editorTabElement(terminal.id)!.focus();
    editorTabElement(terminal.id)!.click();
    await flushPromises();
    expect(api.editorTab).toHaveBeenCalledExactlyOnceWith({ action: 'activate', tabId: terminal.id });
    expect(document.activeElement).toBe(outside);
    expect(store.focusRequest.value).toBeNull();
  });
});

describe('where focus asked for a tab lands', () => {
  type Shown = Partial<ShellEditorTab>;
  const text = { kind: 'text' } as const;
  const binary = { kind: 'notDisplayed', reason: 'binary', openable: false } as const;
  const diff = { originalId: 'doc-a', modifiedId: 'doc-b' };
  // A Record, so a new kind fails the type check until it has its row.
  const TARGETS: Readonly<Record<EditorTabKind, ReadonlyArray<readonly [ReturnType<typeof tabFocusTarget>, Shown]>>> = {
    code: [['editor', { documentId: 'doc-a' }]],
    untitled: [['editor', { documentId: 'doc-a' }]],
    settings: [['editor', { documentId: 'doc-a' }]],
    log: [['editor', { documentId: 'doc-a' }]],
    searchEditor: [['editor', { documentId: 'doc-a', searchEditor: SEARCH_EDITOR }]],
    diff: [
      ['editor', { diff }],
      ['editor', { diff: { ...diff, sides: { original: binary, modified: text } } }],
      ['tab', { diff: { ...diff, sides: { original: binary, modified: binary } } }],
    ],
    merge: [['editor', { documentId: 'doc-a', merge: { upload: true, path: 'a.ts', documentId: 'doc-a' } }]],
    browser: [['editor', { browser: { url: 'https://docs.example/', loading: false, canGoBack: false, canGoForward: false, picking: false } }]],
    artifact: [
      ['page', { artifact: { artifactId: 'chat-1.a', status: 'ready' } }],
      ['editor', { artifact: { artifactId: 'chat-1.a', status: 'ready', accessAsk: { id: 1, access: { kind: 'model' } } } }],
    ],
    htmlPreview: [['page', { htmlPreview: { status: 'ready', trusted: true } }]],
    designPreview: [['page', { designPreview: { designId: 'd-1', relPath: 'screens/a.html', path: '/d/screens/a.html', status: 'ready', width: 1280, state: 'default', provenance: false, canGoBack: false, canGoForward: false } }]],
    terminal: [['tab', { terminal: { id: 'term-1' } }]],
    markdownPreview: [['tab', { documentId: 'doc-a' }]],
    image: [['tab', { documentId: 'doc-a' }]],
    notDisplayed: [['tab', { documentId: 'doc-a' }]],
    changes: [['tab', {}]],
    review: [['tab', {}]],
    timeline: [['tab', {}]],
    jobLog: [['tab', {}]],
    artifactGallery: [['tab', {}]],
    media: [['tab', { documentId: 'doc-a' }]],
    pdf: [['tab', { documentId: 'doc-a' }]],
  };

  it.each(Object.entries(TARGETS) as Array<[EditorTabKind, (typeof TARGETS)[EditorTabKind]]>)('is known for a %s tab', (kind, rows) => {
    for (const [target, shown] of rows) expect(tabFocusTarget({ dirty: false, readOnly: false, conflict: false, id: kind, kind, title: kind, displayPath: kind, ...shown })).toBe(target);
  });
});
