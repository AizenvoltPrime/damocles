// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import FilesSection from '../components/FilesSection.vue';
import { shellI18n } from '../i18n';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import EditorPane from '../editor/EditorPane.vue';
import { editorTabElement } from '../editor/page-focus';
import { createTerminalStore, TERMINAL_STORE } from '../terminal/terminal-store';
import type { EditorOpenResult, FileEntry, FilesListResult, FilesMutationResult, FilesViewState, ShellEditorTab, ShownFolder } from '../../preload/shell-channels';
import type { OverlayAnswer } from '../../preload/overlay-channels';
import { FILE_DRAG_MIME, FILES_ROW_DRAG_MIME } from '@shared/file-drag';
import { EDITOR_STATE, FakeResizeObserver, fakeShellApi, STATE, type FakeShellApi } from './fakes';

const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
});

async function mountFiles(options: { platform?: 'win32' | 'linux' | 'darwin'; projectPlatform?: 'win32' | 'linux' | 'darwin'; trash?: boolean; shown?: ShownFolder; projectKey?: string; remote?: boolean; offline?: boolean; transfersUnsupportedOn?: string; files?: readonly string[]; folders?: readonly string[]; presence?: 'missing' | 'unavailable'; links?: Readonly<Record<string, NonNullable<FileEntry['link']>>> } = {}): Promise<{ wrapper: VueWrapper; api: FakeShellApi }> {
  const files = options.files ?? ['notes.txt', 'todo.md'];
  const linked = (entry: FileEntry): FileEntry => (options.links?.[entry.name] ? { ...entry, link: options.links[entry.name]! } : entry);
  const api = fakeShellApi([], {
    listFiles: vi.fn(async () => ({ ok: true as const, entries: [...(options.folders ?? ['src']).map((name) => ({ name, kind: 'dir' as const })), ...files.map((name) => ({ name, kind: 'file' as const }))].map(linked) })),
  });
  const wrapper = mount(FilesSection, {
    props: { api, projectKey: options.projectKey ?? 'home', projectName: 'Home', platform: options.platform ?? 'win32', projectPlatform: options.projectPlatform ?? options.platform ?? 'win32', trash: options.trash ?? true, collapsed: false, remote: options.remote ?? false, offline: options.offline ?? false, ...(options.shown ? { shown: options.shown } : {}), ...(options.transfersUnsupportedOn !== undefined ? { transfersUnsupportedOn: options.transfersUnsupportedOn } : {}), ...(options.presence ? { presence: options.presence } : {}) },
    global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: createScmStore(api.scm) } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, api };
}

const row = (wrapper: VueWrapper, path: string) => wrapper.find(`[data-tree-path="${path}"]`);
const input = (wrapper: VueWrapper) => wrapper.find<HTMLInputElement>('[data-testid="files-edit-input"]');
const message = (wrapper: VueWrapper) => wrapper.find('[data-testid="files-edit-message"]');

const treeOf = (wrapper: VueWrapper) => wrapper.get<HTMLElement>('[data-testid="files-tree"]');
// The row a screen reader hears as current: the tree's aria-activedescendant, which must name a row that is there.
const currentRow = (wrapper: VueWrapper): string | undefined => {
  const id = treeOf(wrapper).attributes('aria-activedescendant');
  return id === undefined ? undefined : wrapper.get(`[id="${id}"]`).attributes('data-tree-path');
};
// happy-dom lays nothing out, and a press or right-click past the tree's client width is one on its scrollbar.
function layOut(wrapper: VueWrapper): void {
  Object.defineProperty(treeOf(wrapper).element, 'clientWidth', { configurable: true, get: () => 100 });
}
// A button pressed on a row or on the tree's empty space; the browser's own default action then focuses the tree.
async function press(wrapper: VueWrapper, target: Element, init: MouseEventInit = {}): Promise<void> {
  layOut(wrapper);
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...init }));
  treeOf(wrapper).element.focus();
  await nextTick();
}
const pressRow = (wrapper: VueWrapper, path: string, init: MouseEventInit = {}): Promise<void> => press(wrapper, row(wrapper, path).element, init);
async function keydown(wrapper: VueWrapper, name: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
  expect(document.activeElement).toBe(treeOf(wrapper).element);
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: name, ...init });
  treeOf(wrapper).element.dispatchEvent(event);
  await flushPromises();
  return event;
}
async function key(wrapper: VueWrapper, name: string, init: KeyboardEventInit = {}): Promise<void> {
  await keydown(wrapper, name, init);
}

// The next menu stays open until the returned function answers it.
function holdMenu(api: FakeShellApi): (answer: OverlayAnswer) => Promise<void> {
  let settle!: (answer: OverlayAnswer) => void;
  vi.mocked(api.requestOverlay).mockImplementationOnce((request) => {
    api.overlayRequests.push(request);
    return new Promise((resolve) => { settle = resolve; });
  });
  return async (answer) => {
    settle(answer);
    await flushPromises();
  };
}

const codeTab = (path: string, projectKey = 'home'): ShellEditorTab => ({ id: path, kind: 'code', documentId: `d-${path}`, title: path, projectKey, relativePath: path, displayPath: `C:\\${projectKey}\\${path}`, dirty: false, readOnly: false, conflict: false });
// Main's state with these files' tabs, the last one active.
async function showTabs(api: FakeShellApi, ...paths: string[]): Promise<void> {
  api.pushEditorState({ ...EDITOR_STATE, tabs: paths.map((path) => codeTab(path)), activeTabId: paths.at(-1)! });
  await flushPromises();
}
const revealOf = (wrapper: VueWrapper) => (wrapper.vm as unknown as { reveal: (file: { projectKey: string; relativePath: string }) => Promise<void> }).reveal;

async function startRename(wrapper: VueWrapper, path: string): Promise<void> {
  await pressRow(wrapper, path);
  await key(wrapper, 'F2');
}

// The user moves focus out of the box, as a click elsewhere does; the box decides a tick later.
async function leaveBox(wrapper: VueWrapper): Promise<HTMLButtonElement> {
  const outside = document.createElement('button');
  document.body.append(outside);
  expect(document.activeElement).toBe(input(wrapper).element);
  outside.focus();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
  return outside;
}

describe('Files inline name box', () => {
  it('validates as the user types, against the folder\'s names ignoring case on Windows, and Enter does nothing while invalid', async () => {
    const { wrapper, api } = await mountFiles();
    await startRename(wrapper, 'notes.txt');
    expect(message(wrapper).exists()).toBe(false);
    await input(wrapper).setValue('TODO.md');
    expect(message(wrapper).text()).toContain('already exists');
    expect(input(wrapper).attributes('aria-invalid')).toBe('true');
    await input(wrapper).trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(api.renameFile).not.toHaveBeenCalled();
    expect(input(wrapper).exists()).toBe(true);
    await input(wrapper).setValue('a:b');
    expect(message(wrapper).text()).toContain('not a valid name');
    await input(wrapper).setValue('');
    expect(message(wrapper).text()).toContain('must be provided');
    // the entry's own name, whatever its case, is not another entry's
    await input(wrapper).setValue('NOTES.txt');
    expect(message(wrapper).exists()).toBe(false);
  });

  it('follows the project\'s platform, not this computer\'s: a Linux project on Windows takes a:b and tells TODO.md from todo.md', async () => {
    const { wrapper } = await mountFiles({ platform: 'win32', projectPlatform: 'linux' });
    await startRename(wrapper, 'notes.txt');
    await input(wrapper).setValue('a:b');
    expect(message(wrapper).exists()).toBe(false);
    await input(wrapper).setValue('TODO.md');
    expect(message(wrapper).exists()).toBe(false);
    await input(wrapper).setValue('todo.md');
    expect(message(wrapper).text()).toContain('already exists');
    // a separator is never part of a name, whatever the platform
    await input(wrapper).setValue('a/b');
    expect(message(wrapper).text()).toContain('not a valid name');
  });

  it('names Delete for what it does: Delete where the host has a trash, Delete Permanently where it has none', async () => {
    for (const trash of [true, false]) {
      const { wrapper, api } = await mountFiles({ trash });
      await row(wrapper, 'notes.txt').trigger('contextmenu');
      await flushPromises();
      const request = api.overlayRequests.at(-1);
      const items = request?.kind === 'menu' ? request.items : [];
      expect(items.find((item) => item.kind === 'item' && item.id === 'delete')).toMatchObject({ label: trash ? 'Delete' : 'Delete Permanently', danger: true });
    }
  });

  it('cancels an invalid name when the box loses focus, leaving the tree usable', async () => {
    const { wrapper, api } = await mountFiles();
    await startRename(wrapper, 'notes.txt');
    await input(wrapper).setValue('todo.md');
    (await leaveBox(wrapper)).remove();
    expect(input(wrapper).exists()).toBe(false);
    expect(api.renameFile).not.toHaveBeenCalled();
    // F2 opens the box again: the tree takes keys once more
    await startRename(wrapper, 'todo.md');
    expect(input(wrapper).element.value).toBe('todo.md');
  });

  it('commits a valid name when the box loses focus, without moving focus', async () => {
    const { wrapper, api } = await mountFiles();
    await startRename(wrapper, 'notes.txt');
    await input(wrapper).setValue('renamed.txt');
    const outside = await leaveBox(wrapper);
    expect(api.renameFile).toHaveBeenCalledWith({ projectKey: 'home', relativePath: 'notes.txt', newName: 'renamed.txt' });
    expect(input(wrapper).exists()).toBe(false);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('closes the box when main refuses the commit, which main reports, and the tree takes keys again', async () => {
    const { wrapper, api } = await mountFiles();
    vi.mocked(api.renameFile).mockResolvedValueOnce({ ok: false, reason: 'exists' });
    await startRename(wrapper, 'notes.txt');
    await input(wrapper).setValue('hidden.txt');
    await input(wrapper).trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(input(wrapper).exists()).toBe(false);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    await startRename(wrapper, 'notes.txt');
    expect(input(wrapper).exists()).toBe(true);
  });

  it('opens no box in a folder whose listing fails, asks main to report it, and the tree takes keys again', async () => {
    const { wrapper, api } = await mountFiles();
    vi.mocked(api.listFiles).mockResolvedValueOnce({ ok: false, reason: 'failed' });
    await pressRow(wrapper, 'src');
    vi.mocked(api.requestOverlay).mockResolvedValueOnce({ kind: 'menu', itemId: 'newFile' });
    await key(wrapper, 'ContextMenu');
    expect(api.listFiles).toHaveBeenLastCalledWith({ projectKey: 'home', relativeDir: 'src', report: true });
    expect(input(wrapper).exists()).toBe(false);
    await startRename(wrapper, 'notes.txt');
    expect(input(wrapper).exists()).toBe(true);
  });
});

describe('Files folder expand', () => {
  it('asks main to report a folder the user expands whose listing fails, once per click or key, and collapses it', async () => {
    const { wrapper, api } = await mountFiles();
    vi.mocked(api.listFiles).mockClear();
    vi.mocked(api.listFiles).mockResolvedValue({ ok: false, reason: 'failed' });
    await row(wrapper, 'src').trigger('click');
    await flushPromises();
    expect(api.listFiles).toHaveBeenCalledTimes(1);
    expect(api.listFiles).toHaveBeenLastCalledWith({ projectKey: 'home', relativeDir: 'src', report: true });
    expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('false');
    await pressRow(wrapper, 'src');
    for (const name of ['ArrowRight', 'Enter']) await key(wrapper, name);
    expect(vi.mocked(api.listFiles).mock.calls).toEqual([0, 1, 2].map(() => [{ projectKey: 'home', relativeDir: 'src', report: true }]));
    expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('false');
  });

  it('reloads an expanded folder after a file change without reporting a failure', async () => {
    const { wrapper, api } = await mountFiles();
    await row(wrapper, 'src').trigger('click');
    await flushPromises();
    vi.mocked(api.listFiles).mockClear();
    vi.mocked(api.listFiles).mockResolvedValue({ ok: false, reason: 'failed' });
    api.filesChanged({ projectKey: 'home', relativeDirs: ['src'] });
    await flushPromises();
    expect(api.listFiles).toHaveBeenCalledWith({ projectKey: 'home', relativeDir: 'src' });
  });

  it('shows the newest listing of a folder when an older one answers after it', async () => {
    const { wrapper, api } = await mountFiles();
    const answers: Array<(entries: Array<{ name: string; kind: 'file' }>) => void> = [];
    vi.mocked(api.listFiles).mockImplementation(() => new Promise((resolve) => answers.push((entries) => resolve({ ok: true, entries }))));
    api.filesChanged({ projectKey: 'home', relativeDirs: [''] });
    api.filesChanged({ projectKey: 'home', relativeDirs: [''] });
    await flushPromises();
    expect(answers).toHaveLength(2);
    answers[1]!([{ name: 'renamed.txt', kind: 'file' }]);
    await flushPromises();
    answers[0]!([{ name: 'made.txt', kind: 'file' }]);
    await flushPromises();
    expect(row(wrapper, 'renamed.txt').exists()).toBe(true);
    expect(row(wrapper, 'made.txt').exists()).toBe(false);
  });
});

describe('Files of a project whose folder is not there', () => {
  it('says the folder was not found, lists nothing and offers no retry, then lists the folder once it is back', async () => {
    const { wrapper, api } = await mountFiles({ presence: 'missing' });
    expect(api.listFiles).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('Folder not found');
    expect(wrapper.text()).not.toContain('could not list');
    expect(wrapper.find('[data-tree-path]').exists()).toBe(false);
    expect(wrapper.findAll('button').some((button) => button.text() === 'Try again')).toBe(false);
    api.filesChanged({ projectKey: 'home', relativeDirs: [''] });
    await flushPromises();
    expect(api.listFiles).not.toHaveBeenCalled();

    await wrapper.setProps({ presence: undefined });
    await flushPromises();
    expect(api.listFiles).toHaveBeenCalledWith({ projectKey: 'home', relativeDir: '' });
    expect(wrapper.text()).not.toContain('Folder not found');
    expect(row(wrapper, 'notes.txt').exists()).toBe(true);
  });

  it('drops the listed rows when the folder goes, and names an unavailable drive', async () => {
    const { wrapper } = await mountFiles();
    expect(row(wrapper, 'notes.txt').exists()).toBe(true);
    await wrapper.setProps({ presence: 'unavailable' });
    expect(row(wrapper, 'notes.txt').exists()).toBe(false);
    expect(wrapper.text()).toContain('Not available');
  });
});

describe('Files names with control and bidi characters', () => {
  it('shows a name, its tooltip, its menu and its name box message with escapes, keeps the real name in the rename box and in the actions', async () => {
    const api = fakeShellApi([], {
      listFiles: vi.fn(async () => ({ ok: true as const, entries: [{ name: 'a\u202Ebc.txt', kind: 'file' as const }, { name: 'x\u2066y.md', kind: 'file' as const }] })),
    });
    const wrapper = mount(FilesSection, {
      props: { api, projectKey: 'home', projectName: 'Home', platform: 'win32', projectPlatform: 'win32', trash: true, collapsed: false },
      global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: createScmStore(api.scm) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    const shown = row(wrapper, 'a\u202Ebc.txt');
    expect(shown.find('[data-testid="files-name"]').text()).toBe('a\\u{202E}bc.txt');
    expect(shown.attributes('title')).toBe('a\\u{202E}bc.txt');
    await shown.trigger('contextmenu');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', caption: 'a\\u{202E}bc.txt' });
    await startRename(wrapper, 'a\u202Ebc.txt');
    expect(input(wrapper).element.value).toBe('a\u202Ebc.txt');
    await input(wrapper).setValue('x\u2066y.md');
    expect(message(wrapper).text()).toContain('x\\u{2066}y.md');
    await input(wrapper).setValue('a\u202Ebcd.txt');
    await input(wrapper).trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(api.renameFile).toHaveBeenCalledWith({ projectKey: 'home', relativePath: 'a\u202Ebc.txt', newName: 'a\u202Ebcd.txt' });
  });
});

describe('Files menu and Reveal in Files', () => {
  it('opens a file\'s menu without Open Timeline when its repository lookup fails, and logs why', async () => {
    const { wrapper, api } = await mountFiles();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(api.scm.resource).mockRejectedValueOnce(new Error('Source control used before startup finished'));
    await row(wrapper, 'notes.txt').trigger('contextmenu');
    await flushPromises();
    const menu = api.overlayRequests.at(-1);
    expect(menu?.kind).toBe('menu');
    expect(menu?.kind === 'menu' && menu.items.some((item) => item.kind === 'item' && item.id === 'openTimeline')).toBe(false);
    expect(menu?.kind === 'menu' && menu.items.some((item) => item.kind === 'item' && item.id === 'rename')).toBe(true);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('shows the project folder before it reveals one of its files while the worktree shows, and the worktree for one of the worktree\'s', async () => {
    const worktreeKey = 'p1\u0000a1b2c3d4';
    const shown = (rootKey: string) => ({
      projectKey: 'p1',
      root: rootKey === 'p1' ? { projectKey: 'p1' } : { projectKey: 'p1', worktreeId: 'a1b2c3d4' },
      rootKey,
      fsPath: '/w/alpha',
      canShowWorktree: true,
      worktree: { worktreeId: 'a1b2c3d4', chatId: 'w1', branch: 'damocles/fix', behind: 0, targetRewritten: false, place: 'worktree' as const, finish: { busy: false, hasRemote: false, detachedTarget: false } },
    });
    const api = fakeShellApi([], {
      listFiles: vi.fn(async () => ({ ok: true as const, entries: [{ name: 'notes.txt', kind: 'file' as const }] })),
    });
    const wrapper = mount(FilesSection, {
      props: { api, projectKey: worktreeKey, projectName: 'alpha', platform: 'win32', projectPlatform: 'win32', trash: true, collapsed: false, shown: shown(worktreeKey) },
      global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: createScmStore(api.scm) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    // main sends the new shown folder before it answers
    vi.mocked(api.showFolder).mockImplementation(async ({ show }) => {
      const key = show === 'project' ? 'p1' : worktreeKey;
      await wrapper.setProps({ projectKey: key, shown: shown(key) });
    });
    const reveal = (wrapper.vm as unknown as { reveal: (file: { projectKey: string; relativePath: string }) => Promise<void> }).reveal;
    await reveal({ projectKey: 'p1', relativePath: 'notes.txt' });
    await flushPromises();
    expect(api.showFolder).toHaveBeenLastCalledWith({ projectKey: 'p1', show: 'project' });
    expect(document.activeElement).toBe(treeOf(wrapper).element);
    expect(currentRow(wrapper)).toBe('notes.txt');

    await reveal({ projectKey: worktreeKey, relativePath: 'notes.txt' });
    await flushPromises();
    expect(api.showFolder).toHaveBeenLastCalledWith({ projectKey: 'p1', show: 'worktree' });
    // another worktree of the project is no folder this section can show
    vi.mocked(api.showFolder).mockClear();
    await reveal({ projectKey: 'p1\u0000ffffffff', relativePath: 'notes.txt' });
    expect(api.showFolder).not.toHaveBeenCalled();
  });
});

describe('Files Open as project', () => {
  const PROJECT: ShownFolder = { projectKey: 'home', root: { projectKey: 'home' }, rootKey: 'home', fsPath: '/w/home', canShowWorktree: false };
  const menuOf = async (wrapper: VueWrapper, api: FakeShellApi, path: string): Promise<string[]> => {
    await row(wrapper, path).trigger('contextmenu', { clientX: 10, clientY: 10 });
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    return request?.kind === 'menu' ? request.items.flatMap((item) => (item.kind === 'item' ? [item.id] : [])) : [];
  };

  it('opens a folder of the project folder as its own project', async () => {
    const { wrapper, api } = await mountFiles({ shown: PROJECT });
    api.answerNext({ kind: 'menu', itemId: 'openAsProject' });
    expect(await menuOf(wrapper, api, 'src')).toContain('openAsProject');
    expect(api.openAsProject).toHaveBeenCalledWith({ projectKey: 'home', relativePath: 'src' });
  });

  it('offers it on folders only, naming the shown folder by its root key', async () => {
    const { wrapper, api } = await mountFiles({ shown: PROJECT });
    expect(await menuOf(wrapper, api, 'notes.txt')).not.toContain('openAsProject');
    const worktree = await mountFiles({ projectKey: 'home|w1', shown: { ...PROJECT, rootKey: 'home|w1', root: { projectKey: 'home', worktreeId: 'w1' } } });
    worktree.api.answerNext({ kind: 'menu', itemId: 'openAsProject' });
    expect(await menuOf(worktree.wrapper, worktree.api, 'src')).toContain('openAsProject');
    expect(worktree.api.openAsProject).toHaveBeenCalledWith({ projectKey: 'home|w1', relativePath: 'src' });
  });
});

describe('Files Open preview for HTML', () => {
  const menuOf = async (wrapper: VueWrapper, api: FakeShellApi, path: string): Promise<string[]> => {
    await row(wrapper, path).trigger('contextmenu', { clientX: 10, clientY: 10 });
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    return request?.kind === 'menu' ? request.items.flatMap((item) => (item.kind === 'item' ? [item.id] : [])) : [];
  };

  it('offers Open preview right after Open on .html and .htm files only, labelled as Markdown\'s', async () => {
    const { wrapper, api } = await mountFiles({ files: ['index.html', 'PAGE.HTM', 'notes.txt', 'todo.md'] });
    for (const path of ['index.html', 'PAGE.HTM']) {
      const items = await menuOf(wrapper, api, path);
      expect(items.slice(0, 3), path).toEqual(['open', 'openPreview', 'focusOverlay']);
    }
    const request = api.overlayRequests.at(-1);
    const label = request?.kind === 'menu' ? request.items.find((item) => item.kind === 'item' && item.id === 'openPreview') : undefined;
    expect(label?.kind === 'item' && label.label).toBe('Open preview');
    expect(await menuOf(wrapper, api, 'notes.txt')).not.toContain('openPreview');
    expect(await menuOf(wrapper, api, 'src')).not.toContain('openPreview');
    // Markdown keeps its own pair, preview first
    expect((await menuOf(wrapper, api, 'todo.md')).slice(0, 2)).toEqual(['openPreview', 'openSource']);
  });

  it('offers no Open preview for a page the preview would not serve: none inside a dot folder but .well-known', async () => {
    const { wrapper, api } = await mountFiles({ folders: ['.vitepress', '.well-known'], files: ['index.html'] });
    for (const folder of ['.vitepress', '.well-known']) {
      await row(wrapper, folder).trigger('click');
      await flushPromises();
    }
    expect(await menuOf(wrapper, api, '.vitepress/index.html')).not.toContain('openPreview');
    expect(await menuOf(wrapper, api, '.well-known/index.html')).toContain('openPreview');
    expect(await menuOf(wrapper, api, 'index.html')).toContain('openPreview');
  });

  it('opens the preview from the menu, while a click on the file opens its code', async () => {
    const { wrapper, api } = await mountFiles({ files: ['index.html'] });
    api.answerNext({ kind: 'menu', itemId: 'openPreview' });
    await menuOf(wrapper, api, 'index.html');
    expect(api.openEditor).toHaveBeenLastCalledWith({ projectKey: 'home', relativePath: 'index.html', as: 'preview' });
    await row(wrapper, 'index.html').trigger('click');
    await flushPromises();
    expect(api.openEditor).toHaveBeenLastCalledWith({ projectKey: 'home', relativePath: 'index.html' });
  });
});

// A drag's DataTransfer as Chromium shows it to dragover: the types, and the data only once dropped.
function dataTransfer(types: string[], data: Record<string, string> = {}, files: File[] = []) {
  return {
    types,
    files,
    dropEffect: 'none' as DataTransfer['dropEffect'],
    effectAllowed: 'uninitialized' as DataTransfer['effectAllowed'],
    set: {} as Record<string, string>,
    getData: (type: string) => data[type] ?? '',
    setData(type: string, value: string) { this.set[type] = value; },
    setDragImage: vi.fn(),
  };
}

type FakeTransfer = ReturnType<typeof dataTransfer>;

function drag(target: Element, type: string, transfer: FakeTransfer, init: { ctrlKey?: boolean; altKey?: boolean; relatedTarget?: Element | null; clientY?: number } = {}): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    dataTransfer: { value: transfer },
    ctrlKey: { value: init.ctrlKey ?? false },
    altKey: { value: init.altKey ?? false },
    relatedTarget: { value: init.relatedTarget ?? null },
    clientY: { value: init.clientY ?? 0 },
  });
  target.dispatchEvent(event);
  return event;
}

// Main's Edit menu turns Ctrl+X, C and V (Cmd on macOS), and a menu pick of Cut, Copy or Paste, into these on the focused element.
function clipboard(target: Element, type: 'cut' | 'copy' | 'paste', files: File[] = []): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files } });
  target.dispatchEvent(event);
  return event;
}

const tree = (wrapper: VueWrapper) => treeOf(wrapper).element;
const rowElement = (wrapper: VueWrapper, path: string) => row(wrapper, path).element;
const highlighted = (wrapper: VueWrapper): string | null => {
  if (wrapper.find('[data-testid="files-drop-root"]').exists()) return '';
  const shown = wrapper.find('[data-testid="files-drop-highlight"]');
  return shown.exists() ? (shown.element.closest('[data-tree-path]')?.getAttribute('data-tree-path') ?? null) : null;
};
const ROW_PAYLOAD = (...relativePaths: string[]) => JSON.stringify({ projectKey: 'home', relativePaths });

describe('Files drop target', () => {
  it('highlights the folder under an OS file drag, or the project folder over empty space and beside top-level files', async () => {
    const { wrapper } = await mountFiles();
    const files = dataTransfer(['Files']);
    const over = drag(rowElement(wrapper, 'src'), 'dragover', files);
    await wrapper.vm.$nextTick();
    expect(over.defaultPrevented).toBe(true);
    expect(files.dropEffect).toBe('copy');
    expect(highlighted(wrapper)).toBe('src');
    expect(wrapper.get('[data-testid="files-drop-highlight"]').classes()).toContain('d-fade-in');
    // the tint is the row's own background, under its icon and name, never the highlight's over them
    expect(row(wrapper, 'src').classes()).toContain('bg-(--d-accent-soft)');
    expect(wrapper.get('[data-testid="files-drop-highlight"]').classes()).not.toContain('bg-(--d-accent-soft)');
    expect(wrapper.get('[data-testid="files-drop-hint"]').text()).toBe('Copy to src');

    drag(rowElement(wrapper, 'notes.txt'), 'dragover', files);
    await wrapper.vm.$nextTick();
    expect(highlighted(wrapper)).toBe('');
    drag(tree(wrapper), 'dragover', files);
    await wrapper.vm.$nextTick();
    expect(highlighted(wrapper)).toBe('');
    expect(wrapper.get('[data-testid="files-drop-hint"]').text()).toBe('Copy to Home');

    // leaving one row for another keeps it; leaving the tree clears it
    drag(rowElement(wrapper, 'notes.txt'), 'dragleave', files, { relatedTarget: rowElement(wrapper, 'todo.md') });
    await wrapper.vm.$nextTick();
    expect(highlighted(wrapper)).toBe('');
    drag(tree(wrapper), 'dragleave', files, { relatedTarget: document.body });
    await wrapper.vm.$nextTick();
    expect(highlighted(wrapper)).toBeNull();
  });

  it('opens a closed folder held under a drag for 800 ms, and not one the drag left sooner', async () => {
    const { wrapper, api } = await mountFiles();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.mocked(api.listFiles).mockClear();
      const files = dataTransfer(['Files']);
      drag(rowElement(wrapper, 'src'), 'dragover', files);
      vi.advanceTimersByTime(700);
      drag(rowElement(wrapper, 'notes.txt'), 'dragover', files);
      drag(rowElement(wrapper, 'src'), 'dragover', files);
      vi.advanceTimersByTime(799);
      // dragover repeats while the pointer rests there; the wait does not start again
      drag(rowElement(wrapper, 'src'), 'dragover', files);
      expect(api.listFiles).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      await flushPromises();
      expect(api.listFiles).toHaveBeenCalledWith({ projectKey: 'home', relativeDir: 'src', report: true });
      expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never opens a folder held under a drag that cannot drop there, such as a folder over itself', async () => {
    const { wrapper, api } = await mountFiles();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.mocked(api.listFiles).mockClear();
      drag(rowElement(wrapper, 'src'), 'dragstart', dataTransfer([]));
      const folder = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('src') });
      for (const ctrlKey of [false, true]) drag(rowElement(wrapper, 'src'), 'dragover', folder, { ctrlKey });
      vi.advanceTimersByTime(800);
      await flushPromises();
      expect(api.listFiles).not.toHaveBeenCalled();
      expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('false');
      // a wait that began where the drop was allowed ends where it is not
      drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
      const file = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
      drag(rowElement(wrapper, 'src'), 'dragover', file);
      vi.advanceTimersByTime(700);
      drag(rowElement(wrapper, 'todo.md'), 'dragover', file);
      vi.advanceTimersByTime(800);
      await flushPromises();
      expect(api.listFiles).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('copies dropped OS files into the folder under the pointer, counting the ones with no disk path', async () => {
    const { wrapper, api } = await mountFiles();
    const dropped = [new File(['a'], 'a.png'), new File(['b'], 'cat.png'), new File([], 'assets')];
    vi.mocked(api.pathsForFiles).mockReturnValueOnce(['C:\\Users\\me\\a.png', '', 'C:\\Users\\me\\assets']);
    const files = dataTransfer(['Files'], {}, dropped);
    drag(rowElement(wrapper, 'src'), 'dragover', files);
    const drop = drag(rowElement(wrapper, 'src'), 'drop', files);
    await flushPromises();
    expect(drop.defaultPrevented).toBe(true);
    expect(api.pathsForFiles).toHaveBeenCalledWith(dropped);
    expect(api.copyFilesIn).toHaveBeenCalledWith({ projectKey: 'home', relativeDir: 'src', paths: ['C:\\Users\\me\\a.png', 'C:\\Users\\me\\assets'], withoutPath: 1, origin: 'drop' });
    expect(highlighted(wrapper)).toBeNull();
    // the folder that took the copy opens
    expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('true');
  });

  it('drags a row as a Files row, and a file also as a chat mention, to copy or move', async () => {
    const { wrapper } = await mountFiles();
    const file = dataTransfer([]);
    drag(rowElement(wrapper, 'notes.txt'), 'dragstart', file);
    expect(file.set).toEqual({ [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt'), [FILE_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
    expect(file.effectAllowed).toBe('copyMove');
    const folder = dataTransfer([]);
    drag(rowElement(wrapper, 'src'), 'dragstart', folder);
    expect(folder.set).toEqual({ [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('src') });
  });

  it('moves a dropped row into the folder, and copies it with Ctrl held', async () => {
    const { wrapper, api } = await mountFiles();
    for (const ctrlKey of [false, true]) {
      drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
      const transfer = dataTransfer([FILES_ROW_DRAG_MIME, FILE_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
      drag(rowElement(wrapper, 'src'), 'dragover', transfer, { ctrlKey });
      expect(transfer.dropEffect).toBe(ctrlKey ? 'copy' : 'move');
      await wrapper.vm.$nextTick();
      expect(wrapper.get('[data-testid="files-drop-hint"]').text()).toBe(ctrlKey ? 'Copy to src' : 'Move to src');
      drag(rowElement(wrapper, 'src'), 'drop', transfer, { ctrlKey });
      await flushPromises();
      expect(api.dropFilesRow).toHaveBeenLastCalledWith({ from: { projectKey: 'home', relativePaths: ['notes.txt'] }, toDir: { projectKey: 'home', relativePath: 'src' }, copy: ctrlKey });
    }
    expect(api.dropFilesRow).toHaveBeenCalledTimes(2);
  });

  it('takes a row drag that left the tree and came back, since only its dragend ends it', async () => {
    const { wrapper, api } = await mountFiles();
    drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
    const transfer = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
    drag(rowElement(wrapper, 'src'), 'dragover', transfer);
    drag(tree(wrapper), 'dragleave', transfer, { relatedTarget: document.body });
    expect(drag(rowElement(wrapper, 'src'), 'dragover', transfer).defaultPrevented).toBe(true);
    drag(rowElement(wrapper, 'src'), 'drop', transfer);
    await flushPromises();
    expect(api.dropFilesRow).toHaveBeenCalledWith({ from: { projectKey: 'home', relativePaths: ['notes.txt'] }, toDir: { projectKey: 'home', relativePath: 'src' }, copy: false });
  });

  it('copies with Option on macOS, where Ctrl does not', async () => {
    const { wrapper, api } = await mountFiles({ platform: 'darwin' });
    for (const [init, copy] of [[{ ctrlKey: true }, false], [{ altKey: true }, true]] as const) {
      drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
      const transfer = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
      drag(rowElement(wrapper, 'src'), 'dragover', transfer, init);
      drag(rowElement(wrapper, 'src'), 'drop', transfer, init);
      await flushPromises();
      expect(api.dropFilesRow).toHaveBeenLastCalledWith(expect.objectContaining({ copy }));
    }
  });

  it('refuses moving a row into the folder it is in and a folder into itself, while Ctrl copies a row beside itself', async () => {
    const { wrapper, api } = await mountFiles();
    drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
    const transfer = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
    const over = drag(rowElement(wrapper, 'todo.md'), 'dragover', transfer);
    await wrapper.vm.$nextTick();
    expect(over.defaultPrevented).toBe(false);
    expect(transfer.dropEffect).toBe('none');
    expect(highlighted(wrapper)).toBeNull();
    expect(drag(rowElement(wrapper, 'todo.md'), 'dragover', transfer, { ctrlKey: true }).defaultPrevented).toBe(true);

    drag(rowElement(wrapper, 'src'), 'dragstart', dataTransfer([]));
    const folder = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('src') });
    expect(drag(rowElement(wrapper, 'src'), 'dragover', folder, { ctrlKey: true }).defaultPrevented).toBe(false);
    drag(rowElement(wrapper, 'src'), 'drop', folder, { ctrlKey: true });
    await flushPromises();
    expect(api.dropFilesRow).not.toHaveBeenCalled();
  });

  it('takes no drop while the host\'s Damocles server cannot copy files, and says why under the pointer instead', async () => {
    const { wrapper, api } = await mountFiles({ transfersUnsupportedOn: 'prod-1' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.mocked(api.listFiles).mockClear();
      const files = dataTransfer(['Files'], {}, [new File(['a'], 'a.png')]);
      drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
      const ownRow = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
      for (const transfer of [files, ownRow]) {
        for (const type of ['dragenter', 'dragover']) expect(drag(rowElement(wrapper, 'src'), type, transfer, { ctrlKey: true }).defaultPrevented).toBe(false);
        expect(transfer.dropEffect).toBe('none');
        await wrapper.vm.$nextTick();
        expect(highlighted(wrapper)).toBeNull();
        const hint = wrapper.get('[data-testid="files-drop-hint"]');
        expect(hint.attributes('data-action')).toBe('refused');
        expect(hint.text()).toBe('The Damocles server on prod-1 is too old to copy files. Reconnect to update it.');
        expect(drag(rowElement(wrapper, 'src'), 'drop', transfer, { ctrlKey: true }).defaultPrevented).toBe(false);
        await wrapper.vm.$nextTick();
        expect(wrapper.find('[data-testid="files-drop-hint"]').exists()).toBe(false);
      }
      // a closed folder held under the refused drag stays closed
      drag(rowElement(wrapper, 'src'), 'dragover', files);
      vi.advanceTimersByTime(800);
      await flushPromises();
      expect(api.listFiles).not.toHaveBeenCalled();
      expect(api.copyFilesIn).not.toHaveBeenCalled();
      expect(api.dropFilesRow).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes no drag of an editor tab, a source control row or page text, which keep their meaning elsewhere', async () => {
    const { wrapper, api } = await mountFiles();
    for (const types of [[FILE_DRAG_MIME], [FILE_DRAG_MIME, 'text/plain'], ['text/plain', 'text/uri-list']]) {
      const transfer = dataTransfer(types, { [FILE_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
      for (const type of ['dragenter', 'dragover']) expect(drag(rowElement(wrapper, 'src'), type, transfer).defaultPrevented, `${type} ${types.join()}`).toBe(false);
      await wrapper.vm.$nextTick();
      expect(highlighted(wrapper)).toBeNull();
      expect(drag(rowElement(wrapper, 'src'), 'drop', transfer).defaultPrevented).toBe(false);
    }
    await flushPromises();
    expect(api.dropFilesRow).not.toHaveBeenCalled();
    expect(api.copyFilesIn).not.toHaveBeenCalled();
  });

  it('ignores a row drop whose payload is not exactly a valid one, or names another row than the one dragged', async () => {
    const { wrapper, api } = await mountFiles();
    for (const payload of ['', '{"projectKey":"home","relativePath":"../x"}', '{"projectKey":"home"}', 'notes.txt', ROW_PAYLOAD('todo.md'), JSON.stringify({ projectKey: 'other', relativePaths: ['notes.txt'] }), JSON.stringify({ projectKey: 'home', relativePath: 'notes.txt' }), JSON.stringify({ projectKey: 'home', relativePaths: ['notes.txt'], extra: 1 }), ROW_PAYLOAD('notes.txt', 'todo.md')]) {
      drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
      const transfer = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: payload });
      drag(rowElement(wrapper, 'src'), 'dragover', transfer);
      expect(drag(rowElement(wrapper, 'src'), 'drop', transfer).defaultPrevented, payload).toBe(false);
    }
    await flushPromises();
    expect(api.dropFilesRow).not.toHaveBeenCalled();
  });

  it('takes no row drag this tree did not start, such as one another app or a web page made with the same type', async () => {
    const { wrapper, api } = await mountFiles();
    const forged = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
    for (const type of ['dragenter', 'dragover']) expect(drag(rowElement(wrapper, 'src'), type, forged, { ctrlKey: true }).defaultPrevented).toBe(false);
    await wrapper.vm.$nextTick();
    expect(highlighted(wrapper)).toBeNull();
    expect(drag(rowElement(wrapper, 'src'), 'drop', forged, { ctrlKey: true }).defaultPrevented).toBe(false);
    // a row drag of this tree that ended no longer vouches for a later one
    drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
    drag(rowElement(wrapper, 'notes.txt'), 'dragend', dataTransfer([]));
    expect(drag(rowElement(wrapper, 'src'), 'dragover', forged).defaultPrevented).toBe(false);
    expect(drag(rowElement(wrapper, 'src'), 'drop', forged).defaultPrevented).toBe(false);
    await flushPromises();
    expect(api.dropFilesRow).not.toHaveBeenCalled();
  });
});

// happy-dom lays nothing out: the tree spans y 100-300 and scrolls 0-800. The edge zones are 35px at the 16px root.
function scrollableTree(wrapper: VueWrapper): { scrollTop: number } {
  const element = tree(wrapper);
  const state = { scrollTop: 400 };
  Object.defineProperties(element, {
    scrollHeight: { configurable: true, get: () => 1000 },
    clientHeight: { configurable: true, get: () => 200 },
    scrollTop: { configurable: true, get: () => state.scrollTop, set: (value: number) => { state.scrollTop = value; } },
  });
  element.getBoundingClientRect = () => ({ top: 100, bottom: 300, left: 0, right: 200, width: 200, height: 200, x: 0, y: 100, toJSON: () => ({}) });
  return state;
}

// How far the tree scrolled over `frames` animation frames.
function scrolledOver(state: { scrollTop: number }, frames: number): number {
  const before = state.scrollTop;
  for (let i = 0; i < frames; i++) vi.advanceTimersToNextFrame();
  return state.scrollTop - before;
}

describe('Files drag auto-scroll', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('scrolls while a drag is held in the top or bottom edge zone, and not in the middle', async () => {
    const { wrapper } = await mountFiles();
    const state = scrollableTree(wrapper);
    const files = dataTransfer(['Files']);
    drag(tree(wrapper), 'dragover', files, { clientY: 200 });
    expect(scrolledOver(state, 3)).toBe(0);
    drag(tree(wrapper), 'dragover', files, { clientY: 299 });
    expect(scrolledOver(state, 3)).toBeGreaterThan(0);
    drag(tree(wrapper), 'dragover', files, { clientY: 101 });
    expect(scrolledOver(state, 3)).toBeLessThan(0);
  });

  it('scrolls over a spot that takes no drop, so the drag can reach one that does', async () => {
    const { wrapper } = await mountFiles();
    const state = scrollableTree(wrapper);
    drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
    const transfer = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') });
    expect(drag(rowElement(wrapper, 'todo.md'), 'dragover', transfer, { clientY: 299 }).defaultPrevented).toBe(false);
    expect(scrolledOver(state, 3)).toBeGreaterThan(0);
  });

  it('stops on a drop, on leaving the tree and when the row drag ends', async () => {
    const { wrapper } = await mountFiles();
    const state = scrollableTree(wrapper);
    const ends: Array<[string, () => void]> = [
      ['drop', () => drag(tree(wrapper), 'drop', dataTransfer(['Files']), { clientY: 299 })],
      ['dragleave', () => drag(tree(wrapper), 'dragleave', dataTransfer(['Files']), { relatedTarget: document.body })],
      ['dragend', () => drag(rowElement(wrapper, 'notes.txt'), 'dragend', dataTransfer([]))],
    ];
    for (const [name, end] of ends) {
      drag(rowElement(wrapper, 'notes.txt'), 'dragstart', dataTransfer([]));
      const transfer = name === 'dragend' ? dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('notes.txt') }) : dataTransfer(['Files']);
      drag(tree(wrapper), 'dragover', transfer, { clientY: 299 });
      expect(scrolledOver(state, 2), name).toBeGreaterThan(0);
      end();
      expect(scrolledOver(state, 3), name).toBe(0);
    }
  });

  it('keeps scrolling when the drag leaves one row for another inside the tree', async () => {
    const { wrapper } = await mountFiles();
    const state = scrollableTree(wrapper);
    const files = dataTransfer(['Files']);
    drag(rowElement(wrapper, 'todo.md'), 'dragover', files, { clientY: 299 });
    drag(rowElement(wrapper, 'todo.md'), 'dragleave', files, { relatedTarget: rowElement(wrapper, 'notes.txt') });
    expect(scrolledOver(state, 3)).toBeGreaterThan(0);
  });

  it('hides the tree\'s overflow only while the drag is in an edge zone, so Chromium\'s own drag scroll stays off and the wheel stays on', async () => {
    const { wrapper } = await mountFiles();
    scrollableTree(wrapper);
    const files = dataTransfer(['Files']);
    const hidden = () => tree(wrapper).classList.contains('overflow-y-hidden!');
    for (const [y, held] of [[200, false], [299, true], [200, false], [101, true]] as const) {
      drag(tree(wrapper), 'dragover', files, { clientY: y });
      await wrapper.vm.$nextTick();
      expect(hidden(), `y ${y}`).toBe(held);
    }
    drag(tree(wrapper), 'dragleave', files, { relatedTarget: document.body });
    await wrapper.vm.$nextTick();
    expect(hidden()).toBe(false);
  });
});

describe('Files cut, copy and paste', () => {
  it('puts the focused row in the Files clipboard on Ctrl+X and Ctrl+C, leaving the OS clipboard empty', async () => {
    const { wrapper, api } = await mountFiles();
    await pressRow(wrapper, 'notes.txt');
    expect(clipboard(tree(wrapper), 'cut').defaultPrevented).toBe(true);
    await pressRow(wrapper, 'src');
    expect(clipboard(tree(wrapper), 'copy').defaultPrevented).toBe(true);
    expect(vi.mocked(api.setFilesClipboard).mock.calls).toEqual([
      [{ op: 'cut', refs: { projectKey: 'home', relativePaths: ['notes.txt'] } }],
      [{ op: 'copy', refs: { projectKey: 'home', relativePaths: ['src'] } }],
    ]);
  });

  it('pastes into the focused folder or the folder of the focused file: OS files through main\'s confirm, else the Files clipboard', async () => {
    const { wrapper, api } = await mountFiles();
    for (const place of [rowElement(wrapper, 'src'), rowElement(wrapper, 'notes.txt'), rowElement(wrapper, 'src'), tree(wrapper)]) {
      await press(wrapper, place);
      clipboard(tree(wrapper), 'paste');
      await flushPromises();
    }
    expect(vi.mocked(api.pasteFiles).mock.calls).toEqual([
      [{ toDir: { projectKey: 'home', relativePath: 'src' } }],
      [{ toDir: { projectKey: 'home', relativePath: '' } }],
      [{ toDir: { projectKey: 'home', relativePath: 'src' } }],
      [{ toDir: { projectKey: 'home', relativePath: '' } }],
    ]);
    const copied = [new File(['x'], 'report.pdf')];
    vi.mocked(api.pathsForFiles).mockReturnValueOnce(['C:\\Users\\me\\report.pdf']);
    await pressRow(wrapper, 'src');
    expect(clipboard(tree(wrapper), 'paste', copied).defaultPrevented).toBe(true);
    await flushPromises();
    expect(api.copyFilesIn).toHaveBeenCalledWith({ projectKey: 'home', relativeDir: 'src', paths: ['C:\\Users\\me\\report.pdf'], withoutPath: 0, origin: 'paste' });
    expect(api.pasteFiles).toHaveBeenCalledTimes(4);
  });

  it('leaves cut, copy and paste in the name box to the box', async () => {
    const { wrapper, api } = await mountFiles();
    await startRename(wrapper, 'notes.txt');
    for (const type of ['cut', 'copy', 'paste'] as const) expect(clipboard(input(wrapper).element, type).defaultPrevented).toBe(false);
    expect(api.setFilesClipboard).not.toHaveBeenCalled();
    expect(api.pasteFiles).not.toHaveBeenCalled();
  });

  it('dims the cut row until main says the cut is over, and Escape on the tree clears it', async () => {
    const { wrapper, api } = await mountFiles();
    await pressRow(wrapper, 'todo.md');
    await key(wrapper, 'Escape');
    expect(api.clearFilesClipboard).not.toHaveBeenCalled();

    api.filesClipboardChanged({ cut: { projectKey: 'home', relativePaths: ['notes.txt'] } });
    await wrapper.vm.$nextTick();
    expect(row(wrapper, 'notes.txt').attributes('data-cut')).toBeDefined();
    expect(row(wrapper, 'todo.md').attributes('data-cut')).toBeUndefined();
    // another project's cut dims nothing here
    api.filesClipboardChanged({ cut: { projectKey: 'other', relativePaths: ['notes.txt'] } });
    await wrapper.vm.$nextTick();
    expect(row(wrapper, 'notes.txt').attributes('data-cut')).toBeUndefined();

    api.filesClipboardChanged({ cut: { projectKey: 'home', relativePaths: ['notes.txt'] } });
    await key(wrapper, 'Escape');
    expect(api.clearFilesClipboard).toHaveBeenCalledOnce();
    api.filesClipboardChanged({});
    await wrapper.vm.$nextTick();
    expect(row(wrapper, 'notes.txt').attributes('data-cut')).toBeUndefined();
  });
});

describe('Files transfer menu items', () => {
  const itemsOf = async (wrapper: VueWrapper, api: FakeShellApi, path: string | null) => {
    layOut(wrapper);
    if (path === null) await wrapper.get('[data-testid="files-tree"]').trigger('contextmenu', { clientX: 5, clientY: 300 });
    else await row(wrapper, path).trigger('contextmenu', { clientX: 10, clientY: 10 });
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    return request?.kind === 'menu' ? request.items.flatMap((item) => (item.kind === 'item' ? [item] : [])) : [];
  };

  it('offers Cut, Copy and Paste with their shortcuts, which main runs as the clipboard events, and Copy files here on folders', async () => {
    const { wrapper, api } = await mountFiles();
    const onFile = await itemsOf(wrapper, api, 'notes.txt');
    expect(onFile.filter((item) => item.clipboard)).toEqual([
      { kind: 'item', id: 'cut', label: 'Cut', icon: 'scissors', shortcut: 'Ctrl+X', clipboard: 'cut' },
      { kind: 'item', id: 'copy', label: 'Copy', icon: 'copy', shortcut: 'Ctrl+C', clipboard: 'copy' },
      { kind: 'item', id: 'paste', label: 'Paste', icon: 'clipboard-paste', shortcut: 'Ctrl+V', clipboard: 'paste' },
    ]);
    expect(onFile.map((item) => item.id)).not.toContain('copyHere');
    const onFolder = await itemsOf(wrapper, api, 'src');
    expect(onFolder.map((item) => item.id)).toEqual(expect.arrayContaining(['copyHere', 'cut', 'copy', 'paste']));
    const onRoot = await itemsOf(wrapper, api, null);
    expect(onRoot.map((item) => item.id)).toEqual(['newFile', 'newFolder', 'copyHere', 'paste']);
    const mac = await mountFiles({ platform: 'darwin' });
    expect((await itemsOf(mac.wrapper, mac.api, 'notes.txt')).filter((item) => item.clipboard).map((item) => item.shortcut)).toEqual(['⌘X', '⌘C', '⌘V']);
  });

  it('opens the OS picker for Copy files here on a folder and on the project folder', async () => {
    const { wrapper, api } = await mountFiles();
    api.answerNext({ kind: 'menu', itemId: 'copyHere' });
    await itemsOf(wrapper, api, 'src');
    api.answerNext({ kind: 'menu', itemId: 'copyHere' });
    await itemsOf(wrapper, api, null);
    expect(vi.mocked(api.pickFilesToCopyIn).mock.calls).toEqual([[{ projectKey: 'home', relativePath: 'src' }], [{ projectKey: 'home', relativePath: '' }]]);
  });

  it('offers Download only on a remote project, disabled while its host is offline', async () => {
    const local = await mountFiles();
    for (const path of ['notes.txt', 'src']) expect((await itemsOf(local.wrapper, local.api, path)).map((item) => item.id)).not.toContain('download');

    const remote = await mountFiles({ remote: true });
    for (const path of ['notes.txt', 'src']) {
      expect((await itemsOf(remote.wrapper, remote.api, path)).find((item) => item.id === 'download')).toEqual({ kind: 'item', id: 'download', label: 'Download...', icon: 'download' });
    }
    remote.api.answerNext({ kind: 'menu', itemId: 'download' });
    await itemsOf(remote.wrapper, remote.api, 'src');
    expect(remote.api.downloadFiles).toHaveBeenCalledWith({ projectKey: 'home', relativePaths: ['src'] });

    const offline = await mountFiles({ remote: true, offline: true });
    expect((await itemsOf(offline.wrapper, offline.api, 'notes.txt')).find((item) => item.id === 'download')).toMatchObject({ disabled: true, disabledReason: 'Offline' });
  });

  it('turns Paste, Copy files here and Download off, saying why, while the host\'s Damocles server cannot copy files', async () => {
    const { wrapper, api } = await mountFiles({ remote: true, transfersUnsupportedOn: 'prod-1' });
    const reason = { disabled: true, disabledReason: 'Server too old' };
    const onFolder = await itemsOf(wrapper, api, 'src');
    expect(onFolder.find((item) => item.id === 'paste')).toMatchObject({ disabled: true });
    expect(onFolder.find((item) => item.id === 'copyHere')).toMatchObject(reason);
    expect(onFolder.find((item) => item.id === 'download')).toMatchObject(reason);
    const onRoot = await itemsOf(wrapper, api, null);
    expect(onRoot.find((item) => item.id === 'paste')).toMatchObject({ disabled: true });
    expect(onRoot.find((item) => item.id === 'copyHere')).toMatchObject(reason);
    // cut and copy only fill the Files clipboard, which main checks again at paste
    expect(onFolder.filter((item) => item.disabled).map((item) => item.id)).toEqual(['copyHere', 'paste', 'download']);
    const button = wrapper.get('[data-testid="files-copy-here"]');
    expect(button.attributes('disabled')).toBeDefined();
    const explanation = wrapper.get('[data-testid="files-transfers-unsupported"]');
    expect(explanation.text()).toBe('The Damocles server on prod-1 is too old to copy files. Reconnect to update it.');
    expect(button.attributes('title')).toBe(explanation.text());
    expect(button.attributes('aria-describedby')).toBe(explanation.attributes('id'));
    // the tree's description carries the reason for keyboard and screen reader users
    expect(document.getElementById(wrapper.get('[data-testid="files-tree"]').attributes('aria-describedby')!)?.textContent).toContain(explanation.text());
    // offline says Offline, the reason that applies first
    const offline = await mountFiles({ remote: true, offline: true, transfersUnsupportedOn: 'prod-1' });
    expect((await itemsOf(offline.wrapper, offline.api, 'notes.txt')).find((item) => item.id === 'download')).toMatchObject({ disabled: true, disabledReason: 'Offline' });
  });

  it('opens the project folder\'s menu from the keyboard on a tree with no rows', async () => {
    const { wrapper, api } = await mountFiles();
    vi.mocked(api.listFiles).mockResolvedValue({ ok: true, entries: [] });
    api.filesChanged({ projectKey: 'home', relativeDirs: [''] });
    await flushPromises();
    tree(wrapper).focus();
    await key(wrapper, 'F10', { shiftKey: true });
    const request = api.overlayRequests.at(-1);
    expect(request?.kind === 'menu' && request.items.flatMap((item) => (item.kind === 'item' ? [item.id] : []))).toEqual(['newFile', 'newFolder', 'copyHere', 'paste']);
  });
});

describe('Files transfer row in the section', () => {
  it('gives focus back to the tree when the row leaves with its Cancel focused', async () => {
    const api = fakeShellApi([], {
      listFiles: vi.fn(async () => ({ ok: true as const, entries: [{ name: 'src', kind: 'dir' as const }, { name: 'todo.md', kind: 'file' as const }] })),
    });
    const wrapper = mount(FilesSection, {
      props: { api, projectKey: 'home', projectName: 'Home', platform: 'win32', projectPlatform: 'win32', trash: true, collapsed: false },
      global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: createScmStore(api.scm) }, stubs: { transition: false } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await pressRow(wrapper, 'todo.md');
      const base = { transferId: 3, projectKey: 'home', op: 'copy' as const, filesDone: 0, filesTotal: 2, bytesDone: 0, bytesTotal: 10 };
      api.filesTransferProgress({ ...base, state: 'running' });
      vi.advanceTimersByTime(150);
      await flushPromises();
      (wrapper.get('[data-testid="files-transfer-cancel"]').element as HTMLElement).focus();
      api.filesTransferProgress({ ...base, state: 'cancelled' });
      await flushPromises();
      expect(document.activeElement).toBe(tree(wrapper));
      expect(currentRow(wrapper)).toBe('todo.md');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Files auto-reveal of the active editor', () => {
  it('leaves the row the user moved to current across a push of the same active tab', async () => {
    const shown = { id: 't', kind: 'code' as const, documentId: 'd-t', title: 'notes.txt', projectKey: 'home', relativePath: 'notes.txt', displayPath: 'C:\\home\\notes.txt', dirty: false, readOnly: false, conflict: false };
    const api = fakeShellApi([], {
      listFiles: vi.fn(async () => ({ ok: true as const, entries: [{ name: 'notes.txt', kind: 'file' as const }, { name: 'todo.md', kind: 'file' as const }] })),
      getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [shown], activeTabId: 't' })),
    });
    const editor = createEditorStore(api);
    await editor.start();
    const wrapper = mount(FilesSection, {
      props: { api, projectKey: 'home', projectName: 'Home', platform: 'win32', projectPlatform: 'win32', trash: true, collapsed: false },
      global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: editor, [SCM_STORE]: createScmStore(api.scm) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    await pressRow(wrapper, 'notes.txt');
    await key(wrapper, 'ArrowDown');
    expect(currentRow(wrapper)).toBe('todo.md');

    api.pushEditorState({ ...EDITOR_STATE, tabs: [{ ...shown }], activeTabId: 't' });
    await flushPromises();
    expect(document.activeElement).toBe(tree(wrapper));
    expect(currentRow(wrapper)).toBe('todo.md');
  });

  const notes = { id: 't1', kind: 'code' as const, documentId: 'd-1', title: 'notes.txt', projectKey: 'home', relativePath: 'notes.txt', displayPath: 'C:\\home\\notes.txt', dirty: false, readOnly: false, conflict: false };
  const todo = { ...notes, id: 't2', documentId: 'd-2', title: 'todo.md', relativePath: 'todo.md', displayPath: 'C:\\home\\todo.md' };
  const app = { ...notes, id: 't3', documentId: 'd-3', title: 'app.ts', relativePath: 'src/app.ts', displayPath: 'C:\\home\\src\\app.ts' };

  async function mountWithEditor(listFiles: FakeShellApi['listFiles']) {
    const api = fakeShellApi([], { listFiles, getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [notes], activeTabId: 't1' })) });
    const editor = createEditorStore(api);
    await editor.start();
    const wrapper = mount(FilesSection, {
      props: { api, projectKey: 'home', projectName: 'Home', platform: 'win32', projectPlatform: 'win32', trash: true, collapsed: false },
      global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: editor, [SCM_STORE]: createScmStore(api.scm) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    return { api, editor, wrapper };
  }
  const flatListing = vi.fn(async () => ({ ok: true as const, entries: [{ name: 'notes.txt', kind: 'file' as const }, { name: 'todo.md', kind: 'file' as const }] }));

  // main's order for an open: the focus request, then the state with the opened tab active; ask: the one main told of first
  async function open(api: FakeShellApi, tab: ShellEditorTab, ask?: number): Promise<void> {
    api.editorFocus(tab.id, ask);
    api.pushEditorState({ ...EDITOR_STATE, tabs: [notes, tab], activeTabId: tab.id });
    await flushPromises();
  }

  it('makes a Quick Open\'s file in a collapsed folder the current row, which the keys then act on, and leaves focus on the tree for the editor to take', async () => {
    let listSrc!: () => void;
    const srcListed = new Promise<void>((resolve) => { listSrc = resolve; });
    const { api, editor, wrapper } = await mountWithEditor(vi.fn(async ({ relativeDir }: { relativeDir: string }): Promise<FilesListResult> => {
      if (relativeDir !== 'src') return { ok: true, entries: [{ name: 'src', kind: 'dir' }, { name: 'notes.txt', kind: 'file' }] };
      await srcListed;
      return { ok: true, entries: [{ name: 'app.ts', kind: 'file' }] };
    }));
    await pressRow(wrapper, 'notes.txt');
    await open(api, app);
    // a letter while src is listed: Files has no type-ahead, so nothing moves
    await key(wrapper, 'a');
    expect(currentRow(wrapper)).toBe('notes.txt');
    listSrc();
    await flushPromises();
    expect(document.activeElement).toBe(tree(wrapper));
    expect(currentRow(wrapper)).toBe('src/app.ts');
    await key(wrapper, 'Delete');
    expect(vi.mocked(api.deleteFiles).mock.calls).toEqual([[{ projectKey: 'home', relativePaths: ['src/app.ts'] }]]);
    expect(editor.takeFocus('t3')).toBe(true);
  });

  it('makes the active file the current row when no open asked for the editor, leaving focus on the tree', async () => {
    const { api, wrapper } = await mountWithEditor(flatListing);
    await pressRow(wrapper, 'notes.txt');
    api.pushEditorState({ ...EDITOR_STATE, tabs: [notes, todo], activeTabId: 't2' });
    await flushPromises();
    expect(document.activeElement).toBe(tree(wrapper));
    expect(currentRow(wrapper)).toBe('todo.md');
  });

  it('keeps focus on the tree whose Enter opened the file until the file\'s editor takes it', async () => {
    const { api, editor, wrapper } = await mountWithEditor(flatListing);
    await pressRow(wrapper, 'todo.md');
    await key(wrapper, 'Enter');
    expect(api.openEditor).toHaveBeenCalledWith({ projectKey: 'home', relativePath: 'todo.md', as: 'preview' });
    await open(api, todo);
    expect(document.activeElement).toBe(tree(wrapper));
    expect(editor.takeFocus('t2')).toBe(true);
  });

  describe('while the open\'s editor loads', () => {
    const twoFolders = vi.fn(async ({ relativeDir }: { relativeDir: string }) => ({
      ok: true as const,
      entries: relativeDir === '' ? [{ name: 'lib', kind: 'dir' as const }, { name: 'src', kind: 'dir' as const }, { name: 'notes.txt', kind: 'file' as const }, { name: 'todo.md', kind: 'file' as const }] : [],
    }));

    it.each<[string, (wrapper: VueWrapper) => Promise<void>, string]>([
      ['Up onto another row', (wrapper) => key(wrapper, 'ArrowUp'), 'notes.txt'],
      ['Home onto another row', (wrapper) => key(wrapper, 'Home'), 'lib'],
      ['Shift+Up onto another row', (wrapper) => key(wrapper, 'ArrowUp', { shiftKey: true }), 'notes.txt'],
      ['Shift+Down at the last row', (wrapper) => key(wrapper, 'ArrowDown', { shiftKey: true }), 'todo.md'],
      ['Ctrl+Space', (wrapper) => key(wrapper, ' ', { ctrlKey: true }), 'todo.md'],
      ['Ctrl+A', (wrapper) => key(wrapper, 'a', { code: 'KeyA', ctrlKey: true }), 'todo.md'],
      ['the Edit menu\'s Select All', async () => { document.body.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true })); }, 'todo.md'],
      ['Reveal in Files of another row', (wrapper) => revealOf(wrapper)({ projectKey: 'home', relativePath: 'notes.txt' }), 'notes.txt'],
      ['a Ctrl+click of its row', (wrapper) => row(wrapper, 'todo.md').trigger('click', { ctrlKey: true }), 'todo.md'],
      ['a Shift+click of its row', (wrapper) => row(wrapper, 'todo.md').trigger('click', { shiftKey: true }), 'todo.md'],
      ['a press on another row', (wrapper) => pressRow(wrapper, 'src'), 'src'],
      ['a press on the tree\'s empty space', (wrapper) => press(wrapper, tree(wrapper)), ''],
    ])('keeps focus in the tree after %s: the user\'s later choice wins', async (_name, move, landed) => {
      const { api, editor, wrapper } = await mountWithEditor(twoFolders);
      await pressRow(wrapper, 'todo.md');
      await open(api, todo);
      await move(wrapper);
      expect(currentRow(wrapper) ?? '').toBe(landed);
      expect(editor.focusRequest.value).toBeNull();
      expect(editor.takeFocus('t2')).toBe(false);

      // the same while main still reads the file
      await pressRow(wrapper, 'todo.md');
      api.editorFocusAsk(1);
      await move(wrapper);
      await open(api, todo, 1);
      expect(editor.takeFocus('t2')).toBe(false);
    });

    it.each<[string, (wrapper: VueWrapper) => Promise<void>]>([
      ['Down at the last row', (wrapper) => key(wrapper, 'ArrowDown')],
      ['a double-click\'s second press', (wrapper) => pressRow(wrapper, 'todo.md')],
      ['a letter', (wrapper) => key(wrapper, 'a')],
      ['a held Enter', (wrapper) => key(wrapper, 'Enter', { repeat: true })],
    ])('still gives the editor focus after %s, which moves no row', async (_name, stay) => {
      const { api, editor, wrapper } = await mountWithEditor(twoFolders);
      await pressRow(wrapper, 'todo.md');
      await open(api, todo);
      await stay(wrapper);
      expect(currentRow(wrapper)).toBe('todo.md');
      expect(editor.takeFocus('t2')).toBe(true);

      // the same while main still reads the file
      api.editorFocusAsk(1);
      await stay(wrapper);
      await open(api, todo, 1);
      expect(editor.takeFocus('t2')).toBe(true);
    });

    it('keeps focus in the tree after an Escape that clears the selection, and not after one that clears nothing', async () => {
      const { api, editor, wrapper } = await mountWithEditor(twoFolders);
      await pressRow(wrapper, 'todo.md');
      await open(api, todo);
      await key(wrapper, 'Escape');
      expect(editor.takeFocus('t2')).toBe(false);

      await open(api, todo);
      await key(wrapper, 'Escape');
      expect(editor.takeFocus('t2')).toBe(true);
    });
  });

  it('makes the file of a Quick Open that lands on a viewer tab the current row, while its tab in the strip takes focus', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    const clip: ShellEditorTab = {
      id: 't4', kind: 'media', title: 'clip.mp4', projectKey: 'home', relativePath: 'clip.mp4', displayPath: 'C:\\home\\clip.mp4', dirty: false, readOnly: false, conflict: false,
      viewer: { kind: 'media', status: 'ready', disk: 'current', media: 'video', width: 1920, height: 1080, durationMs: 141_000, sizeBytes: 1_000 },
    };
    const { api, editor, wrapper } = await mountWithEditor(vi.fn(async () => ({ ok: true as const, entries: [{ name: 'clip.mp4', kind: 'file' as const }, { name: 'notes.txt', kind: 'file' as const }] })));
    const pane = mount(EditorPane, { props: { api, state: STATE }, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: editor, [SCM_STORE]: createScmStore(api.scm), [TERMINAL_STORE as symbol]: createTerminalStore(api) }, stubs: { PaneGrip: true } }, attachTo: document.body });
    mounted.push(pane);
    await flushPromises();
    await pressRow(wrapper, 'notes.txt');
    await open(api, clip);
    expect(currentRow(wrapper)).toBe('clip.mp4');
    expect(document.activeElement).toBe(editorTabElement('t4'));
    expect(pane.element.contains(document.activeElement)).toBe(true);
    expect(wrapper.element.contains(document.activeElement)).toBe(false);
    expect(editor.focusRequest.value).toBeNull();
  });
});

describe('Files link rows', () => {
  it('badge a link\'s icon, name its target in the tooltip and to a screen reader, and leave other rows as they are', async () => {
    const { wrapper } = await mountFiles({ links: { src: { target: 'D:\\shared\\src' }, 'notes.txt': { target: '../gone\u202E.txt', broken: true } } });
    const linked = row(wrapper, 'src');
    expect(linked.find('[data-testid="file-icon-link"]').exists()).toBe(true);
    expect(linked.find('[data-testid="file-icon-link"]').attributes('data-broken')).toBeUndefined();
    expect(linked.attributes('title')).toBe('src\nLink to D:\\shared\\src');
    expect(linked.find('[data-testid="files-link"]').text()).toBe('Link to D:\\shared\\src');
    expect(linked.find('[data-testid="files-link"]').classes()).toContain('sr-only');

    const broken = row(wrapper, 'notes.txt');
    expect(broken.find('[data-testid="file-icon-link"]').attributes('data-broken')).toBe('true');
    // a target's bidi and control characters show as escapes
    expect(broken.attributes('title')).toBe('notes.txt\nBroken link to ../gone\\u{202E}.txt');
    expect(broken.find('[data-testid="files-link"]').text()).toBe('Broken link to ../gone\\u{202E}.txt');

    const plain = row(wrapper, 'todo.md');
    expect(plain.find('[data-testid="file-icon-link"]').exists()).toBe(false);
    expect(plain.find('[data-testid="files-link"]').exists()).toBe(false);
    expect(plain.attributes('title')).toBe('todo.md');
  });

  it('gives each link row its background: plain, hovered, selected and selected while hovered', async () => {
    const shown = { id: 't', kind: 'code' as const, documentId: 'd-t', title: 'todo.md', projectKey: 'home', relativePath: 'todo.md', displayPath: 'C:\\home\\todo.md', dirty: false, readOnly: false, conflict: false };
    const api = fakeShellApi([], {
      listFiles: vi.fn(async () => ({ ok: true as const, entries: [{ name: 'notes.txt', kind: 'file' as const, link: { target: '/srv/notes.txt' } }, { name: 'todo.md', kind: 'file' as const, link: { target: '/srv/todo.md' } }] })),
      getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [shown], activeTabId: 't' })),
    });
    const editor = createEditorStore(api);
    await editor.start();
    const wrapper = mount(FilesSection, {
      props: { api, projectKey: 'home', projectName: 'Home', platform: 'win32', projectPlatform: 'win32', trash: true, collapsed: false },
      global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: editor, [SCM_STORE]: createScmStore(api.scm) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    const plain = row(wrapper, 'notes.txt').classes();
    expect(plain).toContain('hover:bg-(--d-hover)');
    expect(plain.filter((name) => /^bg-/.test(name))).toEqual([]);
    // one background class per state: two hover utilities on one row would leave the winner to the bundle's rule order
    const selected = row(wrapper, 'todo.md').classes();
    expect(selected).toEqual(expect.arrayContaining(['bg-[color-mix(in_srgb,var(--d-muted)_16%,transparent)]', 'group-focus-within/tree:bg-(--d-accent-soft)']));
    expect(selected.filter((name) => name.startsWith('hover:'))).toEqual([]);
  });

  it('words the link in the user\'s language', async () => {
    shellI18n.global.locale.value = 'el';
    const { wrapper } = await mountFiles({ links: { src: { target: '/srv/src' } } });
    expect(row(wrapper, 'src').find('[data-testid="files-link"]').text()).toBe('Σύνδεσμος προς /srv/src');
  });

  it('tells main each folder it stops showing expanded: a collapse, Collapse all and a switch to another folder', async () => {
    const { wrapper, api } = await mountFiles();
    await row(wrapper, 'src').trigger('click');
    await flushPromises();
    await row(wrapper, 'src/src').trigger('click');
    await flushPromises();
    expect(api.filesCollapsed).not.toHaveBeenCalled();
    await row(wrapper, 'src/src').trigger('click');
    expect(vi.mocked(api.filesCollapsed).mock.calls).toEqual([[{ projectKey: 'home', relativePath: 'src/src' }]]);

    vi.mocked(api.filesCollapsed).mockClear();
    await row(wrapper, 'src/src').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="files-collapse-all"]').trigger('click');
    expect(vi.mocked(api.filesCollapsed).mock.calls).toEqual([[{ projectKey: 'home', relativePath: 'src' }], [{ projectKey: 'home', relativePath: 'src/src' }]]);

    vi.mocked(api.filesCollapsed).mockClear();
    await row(wrapper, 'src').trigger('click');
    await flushPromises();
    await wrapper.setProps({ projectKey: 'other' });
    await flushPromises();
    expect(vi.mocked(api.filesCollapsed).mock.calls).toEqual([[{ projectKey: 'home', relativePath: 'src' }]]);
  });

  it('lists a folder hidden under a collapsed one only once it shows expanded again', async () => {
    const { wrapper, api } = await mountFiles();
    const listed = (): string[] => vi.mocked(api.listFiles).mock.calls.map(([request]) => request.relativeDir);
    await row(wrapper, 'src').trigger('click');
    await flushPromises();
    await row(wrapper, 'src/src').trigger('click');
    await flushPromises();
    await row(wrapper, 'src').trigger('click');
    // main ends the watches of the collapsed folder and of every folder under it
    expect(vi.mocked(api.filesCollapsed).mock.calls).toEqual([[{ projectKey: 'home', relativePath: 'src' }]]);
    vi.mocked(api.listFiles).mockClear();
    api.filesChanged({ projectKey: 'home', relativeDirs: [] });
    api.filesChanged({ projectKey: 'home', relativeDirs: ['src/src'] });
    await flushPromises();
    expect(listed()).toEqual(['']);
    vi.mocked(api.listFiles).mockClear();
    await row(wrapper, 'src').trigger('click');
    await flushPromises();
    expect(listed().sort()).toEqual(['src', 'src/src']);
    expect(row(wrapper, 'src/src/src').exists()).toBe(true);
  });

  it('reports an expanded folder that leaves its parent\'s listing as collapsed, and lists it again once it is back', async () => {
    const { wrapper, api } = await mountFiles();
    const listed = (): string[] => vi.mocked(api.listFiles).mock.calls.map(([request]) => request.relativeDir);
    const standard = vi.mocked(api.listFiles).getMockImplementation()!;
    await row(wrapper, 'src').trigger('click');
    await flushPromises();
    await row(wrapper, 'src/src').trigger('click');
    await flushPromises();
    // files.exclude now hides src at the top
    vi.mocked(api.listFiles).mockImplementation(async (request) => (request.relativeDir === '' ? { ok: true, entries: [{ name: 'notes.txt', kind: 'file' }] } : standard(request)));
    api.filesChanged({ projectKey: 'home', relativeDirs: [] });
    await flushPromises();
    expect(vi.mocked(api.filesCollapsed).mock.calls).toEqual([[{ projectKey: 'home', relativePath: 'src' }]]);
    vi.mocked(api.listFiles).mockClear();
    api.filesChanged({ projectKey: 'home', relativeDirs: [] });
    await flushPromises();
    expect(listed()).toEqual(['']);
    // shown again, it is expanded as it was and listed again, with the expanded folder under it
    vi.mocked(api.listFiles).mockClear();
    vi.mocked(api.listFiles).mockImplementation(standard);
    api.filesChanged({ projectKey: 'home', relativeDirs: [''] });
    await flushPromises();
    expect(listed().sort()).toEqual(['', 'src', 'src/src']);
    expect(row(wrapper, 'src/src/src').exists()).toBe(true);
  });
});

// A folder per root, by its path: a name ending in '/' is a folder, and 'fail' a listing that fails.
type Trees = Record<string, Record<string, readonly string[] | 'fail'>>;

const listingOf = (trees: Trees, projectKey: string, dir: string): FilesListResult => {
  const names = trees[projectKey]?.[dir] ?? [];
  if (names === 'fail') return { ok: false, reason: 'failed' };
  return { ok: true, entries: names.map((name) => (name.endsWith('/') ? { name: name.slice(0, -1), kind: 'dir' as const } : { name, kind: 'file' as const })) };
};

// Main's part: it keeps each root's saved place and its revision, refuses a save below that revision, and publishes the shown
// root's place as ShellViewState.files.
async function mountRoots(trees: Trees, options: { saved?: Record<string, FilesViewState>; revisions?: Record<string, number>; projectKey?: string; editor?: ReturnType<typeof createEditorStore>; api?: FakeShellApi; presence?: 'missing' | 'unavailable' } = {}) {
  const saved: Record<string, FilesViewState> = { ...options.saved };
  const revisions: Record<string, number> = { ...options.revisions };
  const part = (key: string) => ({ key, revision: revisions[key] ?? 0, state: saved[key] ?? null });
  const api = options.api ?? fakeShellApi([]);
  vi.mocked(api.listFiles).mockImplementation(async (request) => listingOf(trees, request.projectKey, request.relativeDir));
  vi.mocked(api.saveViewState).mockImplementation((save) => {
    if (save.kind === 'files' && save.revision >= (revisions[save.key] ?? 0)) saved[save.key] = save.state;
  });
  const projectKey = options.projectKey ?? 'a';
  const wrapper = mount(FilesSection, {
    props: { api, projectKey, projectName: 'A', platform: 'win32', projectPlatform: 'win32', trash: true, collapsed: false, saved: part(projectKey), ...(options.presence ? { presence: options.presence } : {}) },
    global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: options.editor ?? createEditorStore(api), [SCM_STORE]: createScmStore(api.scm) } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  const scroll = { top: 0 };
  Object.defineProperties(tree(wrapper), {
    clientHeight: { configurable: true, get: () => 200 },
    scrollTop: { configurable: true, get: () => scroll.top, set: (value: number) => { scroll.top = value; } },
  });
  await settle();
  const show = async (key: string): Promise<void> => {
    await wrapper.setProps({ projectKey: key, saved: part(key) });
    await settle();
  };
  // a state push: main's current part of the shown root
  const push = async (): Promise<void> => {
    await wrapper.setProps({ saved: part(wrapper.props('projectKey')!) });
    await settle();
  };
  return { wrapper, api, saved, revisions, scroll, show, push, part };
}

async function settle(): Promise<void> {
  await flushPromises();
  await nextTick();
  await flushPromises();
}

describe('Files keeps each root\'s place', () => {
  const trees: Trees = {
    a: { '': ['docs/', 'src/', 'a.txt'], src: ['lib/', 'x.ts'], 'src/lib': ['y.ts'], docs: ['guide.md'] },
    b: { '': ['src/', 'b.txt'], src: ['lib/'] },
  };

  it('switching back to a root restores its expanded folders, focus and scroll', async () => {
    const { wrapper, saved, scroll, show } = await mountRoots(trees);
    await row(wrapper, 'src').trigger('click');
    await settle();
    await row(wrapper, 'src/lib').trigger('click');
    await settle();
    await row(wrapper, 'src/x.ts').trigger('click');
    await settle();
    scroll.top = 48;
    tree(wrapper).dispatchEvent(new Event('scrollend'));
    expect(saved['a']).toEqual({ expanded: ['src', 'src/lib'], focused: 'src/x.ts', scrollRows: 2 });

    await show('b');
    expect(row(wrapper, 'src/lib').exists()).toBe(false);
    scroll.top = 0;
    await show('a');
    expect(row(wrapper, 'src/lib/y.ts').exists()).toBe(true);
    expect(row(wrapper, 'docs/guide.md').exists()).toBe(false);
    expect(currentRow(wrapper)).toBe('src/x.ts');
    expect(scroll.top).toBe(48);

    // a restart mounts the section afresh with the saved place
    wrapper.unmount();
    const again = await mountRoots(trees, { saved });
    expect(row(again.wrapper, 'src/lib/y.ts').exists()).toBe(true);
    expect(currentRow(again.wrapper)).toBe('src/x.ts');
    expect(again.scroll.top).toBe(48);
  });

  it('a saved folder that is gone or excluded is dropped and the pruned state saved', async () => {
    const saved = { a: { expanded: ['src', 'gone', 'src/lib', 'src/excluded', 'gone/deep'], focused: 'gone/x.ts', scrollRows: 1 } };
    const { wrapper, saved: after } = await mountRoots(trees, { saved });
    expect(row(wrapper, 'src/lib/y.ts').exists()).toBe(true);
    expect(after['a']).toEqual({ expanded: ['src', 'src/lib'], scrollRows: 1 });
  });

  it('a saved folder or focused row under a parent that could not be listed is kept', async () => {
    const failing: Trees = { a: { ...trees['a'], src: 'fail' } };
    const saved = { a: { expanded: ['src', 'docs', 'src/lib'], focused: 'src/x.ts', scrollRows: 0 } };
    const { wrapper, api, saved: after } = await mountRoots(failing, { saved });
    expect(after['a']).toBe(saved.a);
    expect(row(wrapper, 'docs/guide.md').exists()).toBe(true);
    expect(row(wrapper, 'src/x.ts').exists()).toBe(false);
    // once src lists again, the folder under it shows expanded as it was
    vi.mocked(api.listFiles).mockImplementation(async (request) => listingOf(trees, request.projectKey, request.relativeDir));
    await row(wrapper, 'src').trigger('click');
    await settle();
    expect(row(wrapper, 'src/lib/y.ts').exists()).toBe(true);
    expect(after['a']?.expanded).toEqual(['docs', 'src', 'src/lib']);
  });

  it('a root that is not there saves no place, and restores its place once it is back', async () => {
    const saved = { a: { expanded: ['src'], focused: 'src/x.ts', scrollRows: 1 } };
    const { wrapper, api, saved: after, scroll, part } = await mountRoots(trees, { saved, presence: 'unavailable' });
    await wrapper.setProps({ projectKey: 'b', saved: part('b'), presence: undefined });
    await settle();
    expect(vi.mocked(api.saveViewState).mock.calls.filter(([save]) => save.key === 'a')).toEqual([]);
    await wrapper.setProps({ projectKey: 'a', saved: part('a'), presence: 'unavailable' });
    await settle();
    await wrapper.setProps({ presence: undefined });
    await settle();
    expect(currentRow(wrapper)).toBe('src/x.ts');
    expect(scroll.top).toBe(24);
    expect(after['a']).toBe(saved.a);
  });

  it('a root whose listing fails saves no place, even when left, and restores its place on Retry', async () => {
    const failing: Trees = { ...trees, a: { ...trees['a'], '': 'fail' } };
    const saved = { a: { expanded: ['src'], focused: 'src/x.ts', scrollRows: 1 } };
    const { wrapper, api, saved: after, scroll, show } = await mountRoots(failing, { saved });
    await show('b');
    await show('a');
    expect(after['a']).toBe(saved.a);
    vi.mocked(api.listFiles).mockImplementation(async (request) => listingOf(trees, request.projectKey, request.relativeDir));
    await wrapper.findAll('button').find((button) => button.text() === 'Try again')!.trigger('click');
    await settle();
    expect(currentRow(wrapper)).toBe('src/x.ts');
    expect(scroll.top).toBe(24);
    expect(after['a']).toBe(saved.a);
  });

  it('saves no path main would refuse, such as a name with a backslash from a POSIX host, and keeps the rest', async () => {
    const posix: Trees = { a: { '': ['a\\b/', 'src/'], 'a\\b': ['c.txt'], src: ['x.ts'] } };
    const { wrapper, api } = await mountRoots(posix);
    await row(wrapper, 'src').trigger('click');
    await settle();
    await wrapper.findAll('[data-tree-path]').find((each) => each.attributes('data-tree-path') === 'a\\b')!.trigger('click');
    await settle();
    expect(row(wrapper, 'src/x.ts').exists()).toBe(true);
    expect(vi.mocked(api.saveViewState).mock.lastCall![0]).toEqual({ kind: 'files', key: 'a', revision: 0, state: { expanded: ['src'], scrollRows: 0 } });
  });

  it('keeps the scroll while Files is collapsed, and applies it once Files shows again', async () => {
    const { wrapper, saved, scroll, show } = await mountRoots(trees, { saved: { a: { expanded: ['src'], scrollRows: 0 } } });
    scroll.top = 48;
    tree(wrapper).dispatchEvent(new Event('scrollend'));
    await wrapper.setProps({ collapsed: true });
    // a hidden tree has no scroll position
    scroll.top = 0;
    await show('b');
    expect(saved['a']).toEqual({ expanded: ['src'], scrollRows: 2 });
    await show('a');
    expect(scroll.top).toBe(0);
    await wrapper.setProps({ collapsed: false });
    await settle();
    expect(scroll.top).toBe(48);
  });

  it('a switch during a restore stops it', async () => {
    let release: (() => void) | undefined;
    const api = fakeShellApi([]);
    const saved = { a: { expanded: ['src', 'src/lib'], focused: 'src/x.ts', scrollRows: 3 } };
    const { wrapper, saved: after, show } = await (async () => {
      const held = new Promise<void>((resolve) => { release = resolve; });
      const mountedRoots = mountRoots(trees, { saved, api });
      vi.mocked(api.listFiles).mockImplementation(async (request) => {
        if (request.projectKey === 'a' && request.relativeDir === 'src') await held;
        return listingOf(trees, request.projectKey, request.relativeDir);
      });
      return mountedRoots;
    })();
    await show('b');
    release!();
    await settle();
    const listed = vi.mocked(api.listFiles).mock.calls.map(([request]) => `${request.projectKey}:${request.relativeDir}`);
    expect(listed).not.toContain('a:src/lib');
    expect(listed).not.toContain('b:src');
    expect(row(wrapper, 'src/lib').exists()).toBe(false);
    // the place it left is kept as saved, never as the part restored so far
    expect(after['a']).toBe(saved.a);
    // and nothing of it reaches the root shown now
    await row(wrapper, 'src').trigger('click');
    await settle();
    expect(row(wrapper, 'src/lib').attributes('aria-expanded')).toBe('false');
    expect(after['b']).toEqual({ expanded: ['src'], focused: 'src', scrollRows: 0 });
  });

  it('applies main\'s place only when the root or its revision changes, never on another push, and saves no place it applied', async () => {
    const { wrapper, api, saved, revisions, push } = await mountRoots(trees, { saved: { a: { expanded: ['src'], scrollRows: 0 } }, revisions: { a: 2 } });
    expect(row(wrapper, 'src/x.ts').exists()).toBe(true);
    await row(wrapper, 'docs').trigger('click');
    await settle();
    expect(vi.mocked(api.saveViewState).mock.lastCall![0]).toMatchObject({ kind: 'files', key: 'a', revision: 2, state: { expanded: ['src', 'docs'] } });

    // a push carrying an older place under the same revision (the save still on its way) changes nothing
    saved['a'] = { expanded: [], scrollRows: 0 };
    const calls = vi.mocked(api.saveViewState).mock.calls.length;
    await push();
    expect(row(wrapper, 'src/x.ts').exists()).toBe(true);
    expect(row(wrapper, 'docs/guide.md').exists()).toBe(true);

    // main changed the place itself: it shows, nothing is saved back, and the next save carries the new revision
    saved['a'] = { expanded: ['src', 'src/lib'], scrollRows: 0 };
    revisions['a'] = 3;
    await push();
    expect(row(wrapper, 'src/lib/y.ts').exists()).toBe(true);
    expect(row(wrapper, 'docs/guide.md').exists()).toBe(false);
    expect(vi.mocked(api.saveViewState).mock.calls.length).toBe(calls);
    await row(wrapper, 'docs').trigger('click');
    await settle();
    expect(vi.mocked(api.saveViewState).mock.lastCall![0]).toMatchObject({ kind: 'files', key: 'a', revision: 3 });
    expect(saved['a']?.expanded).toEqual(['src', 'docs', 'src/lib']);
  });

  it('saves the place of a root it leaves with that root\'s revision, and the next root\'s with its own', async () => {
    const { wrapper, api, show } = await mountRoots(trees, { saved: { a: { expanded: ['src'], scrollRows: 0 } }, revisions: { a: 2, b: 5 } });
    await show('b');
    const saves = vi.mocked(api.saveViewState).mock.calls.map(([save]) => save);
    expect(saves.at(-1)).toMatchObject({ kind: 'files', key: 'a', revision: 2, state: { expanded: ['src'] } });
    await row(wrapper, 'src').trigger('click');
    await settle();
    expect(vi.mocked(api.saveViewState).mock.lastCall![0]).toMatchObject({ kind: 'files', key: 'b', revision: 5, state: { expanded: ['src'] } });
  });

  it('auto-reveal runs after the restore and keeps a restored scroll that shows the active file', async () => {
    // y.ts is row 11, below docs' 8 files: out of view at the top, in view at the saved scroll of 8 rows
    const deep: Trees = { a: { '': ['docs/', 'src/', 'f.txt'], docs: Array.from({ length: 8 }, (_, index) => `g${index}.md`), src: ['lib/'], 'src/lib': ['y.ts'] } };
    const active = { id: 't', kind: 'code' as const, documentId: 'd-t', title: 'y.ts', projectKey: 'a', relativePath: 'src/lib/y.ts', displayPath: 'C:\\a\\src\\lib\\y.ts', dirty: false, readOnly: false, conflict: false };
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [active], activeTabId: 't' })) });
    const editor = createEditorStore(api);
    await editor.start();
    const saved = { a: { expanded: ['docs', 'src', 'src/lib'], focused: 'f.txt', scrollRows: 8 } };
    const { wrapper, scroll } = await mountRoots(deep, { saved, api, editor, projectKey: 'a' });
    expect(row(wrapper, 'docs/g0.md').exists()).toBe(true);
    expect(currentRow(wrapper)).toBe('src/lib/y.ts');
    expect(scroll.top).toBe(8 * 24);
  });

  it('a switch to a root with its place lists it once, restores it, then reveals the active file over the saved focus', async () => {
    const active = { id: 't', kind: 'code' as const, documentId: 'd-t', title: 'x.ts', projectKey: 'b', relativePath: 'src/x.ts', displayPath: 'C:\\b\\src\\x.ts', dirty: false, readOnly: false, conflict: false };
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [active], activeTabId: 't' })) });
    const editor = createEditorStore(api);
    await editor.start();
    const roots: Trees = { a: { '': ['a.txt'] }, b: { '': ['docs/', 'src/', 'b.txt'], docs: ['guide.md'], src: ['x.ts'] } };
    const { wrapper, show } = await mountRoots(roots, { saved: { b: { expanded: ['docs'], focused: 'b.txt', scrollRows: 0 } }, revisions: { b: 4 }, api, editor });
    vi.mocked(api.listFiles).mockClear();
    // main sends the new root and its place in one state
    await show('b');
    expect(vi.mocked(api.listFiles).mock.calls.filter(([request]) => request.relativeDir === '')).toHaveLength(1);
    expect(row(wrapper, 'docs/guide.md').exists()).toBe(true);
    expect(currentRow(wrapper)).toBe('src/x.ts');
  });

  it('a reveal into the other folder lands after that folder\'s restore, on the revealed row', async () => {
    const worktreeKey = 'p1\u0000a1b2c3d4';
    const shownOf = (rootKey: string): ShownFolder => ({
      projectKey: 'p1',
      root: rootKey === 'p1' ? { projectKey: 'p1' } : { projectKey: 'p1', worktreeId: 'a1b2c3d4' },
      rootKey,
      fsPath: '/w/alpha',
      canShowWorktree: true,
      worktree: { worktreeId: 'a1b2c3d4', chatId: 'w1', branch: 'damocles/fix', behind: 0, targetRewritten: false, place: 'worktree', finish: { busy: false, hasRemote: false, detachedTarget: false } },
    });
    const roots: Trees = { [worktreeKey]: { '': ['w.txt'] }, p1: { '': ['docs/', 'src/', 'a.txt'], docs: Array.from({ length: 20 }, (_, index) => `g${index}.md`), src: ['x.ts'] } };
    const { wrapper, api, scroll, part } = await mountRoots(roots, { projectKey: worktreeKey, saved: { p1: { expanded: ['docs'], focused: 'a.txt', scrollRows: 2 } } });
    await wrapper.setProps({ shown: shownOf(worktreeKey) });
    vi.mocked(api.showFolder).mockImplementation(async () => {
      await wrapper.setProps({ projectKey: 'p1', shown: shownOf('p1'), saved: part('p1') });
    });
    const reveal = (wrapper.vm as unknown as { reveal: (file: { projectKey: string; relativePath: string }) => Promise<void> }).reveal;
    await reveal({ projectKey: 'p1', relativePath: 'src/x.ts' });
    await settle();
    // x.ts is row 22 (from 0), out of view at the saved 2 rows: the reveal centres it in the 200px tree
    expect(scroll.top).toBe(22 * 24 - (200 - 24) / 2);
    tree(wrapper).dispatchEvent(new Event('scroll'));
    await settle();
    expect(row(wrapper, 'docs/g19.md').exists()).toBe(true);
    expect(currentRow(wrapper)).toBe('src/x.ts');
  });
});

describe('Files keeps keyboard focus on the tree, which marks its current row', () => {
  const trees: Trees = {
    a: { '': ['docs/', 'src/', 'a.txt', 'z.txt'], src: ['lib/', 'x.ts'], 'src/lib': ['y.ts'], docs: ['guide.md'] },
    many: { '': Array.from({ length: 60 }, (_, index) => `f${String(index).padStart(2, '0')}.txt`) },
  };
  // main deleted or added entries: what the folders hold now, and its change event for the folder
  async function change(api: FakeShellApi, projectKey: string, now: Trees[string], dir = ''): Promise<void> {
    vi.mocked(api.listFiles).mockImplementation(async (request) => listingOf({ [projectKey]: now }, request.projectKey, request.relativeDir));
    api.filesChanged({ projectKey, relativeDirs: [dir] });
    await settle();
  }

  it('is the only tab stop, naming the first row until one is chosen; its rows take no focus and keep their level, position and state', async () => {
    const { wrapper } = await mountRoots(trees);
    await row(wrapper, 'src').trigger('click');
    await settle();
    expect(treeOf(wrapper).attributes('tabindex')).toBe('0');
    const rows = wrapper.findAll('[role="treeitem"]');
    expect(rows.map((each) => each.attributes('tabindex'))).toEqual(rows.map(() => undefined));
    const fresh = await mountRoots(trees);
    expect(currentRow(fresh.wrapper)).toBe('docs');
    tree(fresh.wrapper).focus();
    await nextTick();
    expect(currentRow(fresh.wrapper)).toBe('docs');
    const { id: _id, ...said } = Object.fromEntries(['aria-level', 'aria-posinset', 'aria-setsize', 'aria-expanded', 'aria-selected', 'id'].map((name) => [name, row(wrapper, 'src/lib').attributes(name)]));
    expect(said).toEqual({ 'aria-level': '2', 'aria-posinset': '1', 'aria-setsize': '2', 'aria-expanded': 'false', 'aria-selected': 'false' });
  });

  it('draws the ring on the current row alone, as an outline forced colors paint, and around the tree while the project folder is current', async () => {
    const { wrapper } = await mountRoots(trees);
    const RING = 'group-focus-visible/tree:outline';
    const ringed = () => wrapper.findAll('[data-tree-path]').filter((each) => each.classes().includes(RING)).map((each) => each.attributes('data-tree-path'));
    await pressRow(wrapper, 'a.txt');
    expect(ringed()).toEqual(['a.txt']);
    expect(treeOf(wrapper).classes()).toEqual(expect.arrayContaining(['group/tree', 'focus-visible:outline-hidden']));
    await key(wrapper, 'ArrowDown');
    expect(ringed()).toEqual(['z.txt']);
    await press(wrapper, tree(wrapper));
    expect(ringed()).toEqual([]);
    expect(treeOf(wrapper).classes()).toContain('focus-visible:outline');
    expect(treeOf(wrapper).classes()).not.toContain('focus-visible:outline-hidden');
  });

  it('moves with the keys, focus staying on the tree', async () => {
    const { wrapper } = await mountRoots(trees);
    await pressRow(wrapper, 'src');
    const walk: Array<[string, string]> = [['ArrowRight', 'src'], ['ArrowRight', 'src/lib'], ['ArrowDown', 'src/x.ts'], ['ArrowLeft', 'src'], ['ArrowUp', 'docs'], ['End', 'z.txt'], ['Home', 'docs']];
    for (const [name, landed] of walk) {
      await key(wrapper, name);
      expect(currentRow(wrapper), name).toBe(landed);
    }
  });

  it('names no row while the current one is scrolled out of the list, and the next key brings it into view', async () => {
    const { wrapper, api, scroll } = await mountRoots(trees, { projectKey: 'many' });
    const scrollTo = async (top: number) => {
      scroll.top = top;
      tree(wrapper).dispatchEvent(new Event('scroll'));
      await settle();
    };
    const inView = (index: number) => scroll.top <= index * 24 && (index + 1) * 24 <= scroll.top + 200;
    await pressRow(wrapper, 'f02.txt');
    await scrollTo(50 * 24);
    expect(row(wrapper, 'f02.txt').exists()).toBe(false);
    expect(treeOf(wrapper).attributes('aria-activedescendant')).toBeUndefined();
    expect(document.activeElement).toBe(tree(wrapper));
    await key(wrapper, 'ArrowDown');
    expect(inView(3)).toBe(true);
    expect(currentRow(wrapper)).toBe('f03.txt');

    for (const [name, init] of [['F2', {}], ['Delete', {}], ['Enter', {}], ['F10', { shiftKey: true }]] as const) {
      await scrollTo(50 * 24);
      await key(wrapper, name, init);
      expect(inView(3), name).toBe(true);
      if (name === 'F2') {
        expect(document.activeElement).toBe(input(wrapper).element);
        await input(wrapper).trigger('keydown', { key: 'Escape' });
      }
      expect(currentRow(wrapper), name).toBe('f03.txt');
    }
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', caption: 'f03.txt' });
  });

  it('takes the project folder for its place after a press on its empty space, and keeps the row on a press on its scrollbar', async () => {
    const { wrapper, api } = await mountRoots(trees);
    await pressRow(wrapper, 'src');
    tree(wrapper).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 105 }));
    await nextTick();
    expect(currentRow(wrapper)).toBe('src');
    await press(wrapper, tree(wrapper));
    expect(currentRow(wrapper)).toBeUndefined();
    await key(wrapper, 'Delete');
    await key(wrapper, 'F2');
    expect(api.deleteFiles).not.toHaveBeenCalled();
    expect(input(wrapper).exists()).toBe(false);
    await key(wrapper, 'F10', { shiftKey: true });
    const menu = api.overlayRequests.at(-1);
    expect(menu?.kind === 'menu' && menu.items.flatMap((item) => (item.kind === 'item' ? [item.id] : []))).toEqual(['newFile', 'newFolder', 'copyHere', 'paste']);
    await wrapper.get('[data-testid="files-new-file"]').trigger('click');
    await flushPromises();
    await input(wrapper).setValue('new.txt');
    await input(wrapper).trigger('keydown', { key: 'Enter' });
    expect(api.createFile).toHaveBeenCalledWith({ projectKey: 'a', relativeDir: '', name: 'new.txt', kind: 'file' });
    await press(wrapper, tree(wrapper));
    await key(wrapper, 'ArrowDown');
    expect(currentRow(wrapper)).toBe('docs');
  });

  it('gives a deleted current row\'s place to the next row, or to the one before the last, focus staying on the tree', async () => {
    const { wrapper, api } = await mountRoots(trees);
    await row(wrapper, 'src').trigger('click');
    await settle();
    await pressRow(wrapper, 'src/lib');
    await key(wrapper, 'ArrowRight');
    await pressRow(wrapper, 'src/lib/y.ts');
    // its folder went, with it and the row between
    await change(api, 'a', { '': ['docs/', 'src/', 'a.txt', 'z.txt'], src: ['x.ts'] }, 'src');
    expect(currentRow(wrapper)).toBe('src/x.ts');
    await change(api, 'a', { '': ['docs/', 'a.txt', 'z.txt'] });
    expect(currentRow(wrapper)).toBe('a.txt');
    await key(wrapper, 'End');
    await change(api, 'a', { '': ['docs/', 'a.txt'] });
    expect(currentRow(wrapper)).toBe('a.txt');
    await key(wrapper, 'Delete');
    expect(api.deleteFiles).toHaveBeenCalledExactlyOnceWith({ projectKey: 'a', relativePaths: ['a.txt'] });
    await change(api, 'a', { '': [] });
    expect(currentRow(wrapper)).toBeUndefined();
    expect(document.activeElement).toBe(tree(wrapper));
  });

  it('makes the folder that hides the current row current, for the keys and for New file', async () => {
    const { wrapper, api } = await mountRoots(trees);
    await row(wrapper, 'src').trigger('click');
    await settle();
    await row(wrapper, 'src/lib').trigger('click');
    await settle();
    await pressRow(wrapper, 'src/lib/y.ts');
    await wrapper.get('[data-testid="files-collapse-all"]').trigger('click');
    expect(currentRow(wrapper)).toBe('src');
    await key(wrapper, 'Delete');
    expect(api.deleteFiles).toHaveBeenCalledExactlyOnceWith({ projectKey: 'a', relativePaths: ['src'] });
  });

  it('closes a name box whose entry or folder is deleted, and the keys work again', async () => {
    const { wrapper, api } = await mountRoots(trees);
    await startRename(wrapper, 'a.txt');
    expect(document.activeElement).toBe(input(wrapper).element);
    await change(api, 'a', { '': ['docs/', 'src/', 'z.txt'], src: ['x.ts'] });
    expect(input(wrapper).exists()).toBe(false);
    // the next row left takes its place, as for a row deleted with no box open
    expect(currentRow(wrapper)).toBe('z.txt');
    await key(wrapper, 'Home');
    expect(currentRow(wrapper)).toBe('docs');

    // a new file's box, in a folder that goes
    await pressRow(wrapper, 'src');
    await wrapper.get('[data-testid="files-new-file"]').trigger('click');
    await settle();
    expect(document.activeElement).toBe(input(wrapper).element);
    await change(api, 'a', { '': ['docs/', 'z.txt'] });
    expect(input(wrapper).exists()).toBe(false);
    await key(wrapper, 'End');
    expect(currentRow(wrapper)).toBe('z.txt');

    // Rename picked in the menu of a row deleted meanwhile
    const answer = holdMenu(api);
    await row(wrapper, 'z.txt').trigger('contextmenu', { clientX: 10, clientY: 10 });
    tree(wrapper).focus();
    await change(api, 'a', { '': ['docs/', 'y.txt'] });
    await answer({ kind: 'menu', itemId: 'rename' });
    await key(wrapper, 'End');
    expect(currentRow(wrapper)).toBe('y.txt');
    expect(api.renameFile).not.toHaveBeenCalled();
    expect(api.createFile).not.toHaveBeenCalled();
  });

  it('commits the name of a box left by the click that collapses its folder', async () => {
    const { wrapper, api } = await mountRoots(trees);
    await row(wrapper, 'src').trigger('click');
    await settle();
    await wrapper.get('[data-testid="files-new-file"]').trigger('click');
    await settle();
    await input(wrapper).setValue('new.ts');
    // the press and the click reach the page before the timer of the blur between them
    await pressRow(wrapper, 'src');
    await row(wrapper, 'src').trigger('click');
    await flushPromises();
    expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('false');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushPromises();
    expect(api.createFile).toHaveBeenCalledExactlyOnceWith({ projectKey: 'a', relativeDir: 'src', name: 'new.ts', kind: 'file' });
    expect(input(wrapper).exists()).toBe(false);
  });

  it('gives focus back to the tree as soon as Enter or Escape closes the name box, and marks the row it named once it is listed', async () => {
    const { wrapper, api } = await mountRoots(trees);
    let answer!: (result: { ok: true; relativePath: string }) => void;
    vi.mocked(api.renameFile).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await startRename(wrapper, 'a.txt');
    await input(wrapper).trigger('keydown', { key: 'Escape' });
    expect(document.activeElement).toBe(tree(wrapper));
    expect(currentRow(wrapper)).toBe('a.txt');

    await startRename(wrapper, 'a.txt');
    await input(wrapper).setValue('b.txt');
    await input(wrapper).trigger('keydown', { key: 'Enter' });
    expect(document.activeElement).toBe(tree(wrapper));
    vi.mocked(api.listFiles).mockImplementation(async (request) => listingOf({ a: { '': ['docs/', 'src/', 'b.txt', 'z.txt'] } }, request.projectKey, request.relativeDir));
    answer({ ok: true, relativePath: 'b.txt' });
    await settle();
    expect(currentRow(wrapper)).toBe('b.txt');
  });

  it('leaves a row the user pressed current when leaving the name box commits a rename or a new file', async () => {
    const api = fakeShellApi([]);
    const editor = createEditorStore(api);
    await editor.start();
    const { wrapper } = await mountRoots(trees, { api, editor });
    vi.mocked(api.openEditor).mockImplementation(async ({ projectKey, relativePath }) => {
      api.pushEditorState({ ...EDITOR_STATE, tabs: [codeTab(relativePath, projectKey)], activeTabId: relativePath });
      return { ok: true, tabId: relativePath };
    });
    vi.mocked(api.renameFile).mockResolvedValue({ ok: true, relativePath: 'b.txt' });
    vi.mocked(api.createFile).mockResolvedValue({ ok: true, relativePath: 'new.txt' });
    vi.mocked(api.listFiles).mockImplementation(async (request) => listingOf({ a: { '': ['docs/', 'src/', 'b.txt', 'new.txt', 'z.txt'] } }, request.projectKey, request.relativeDir));
    for (const start of [() => startRename(wrapper, 'a.txt'), () => wrapper.get('[data-testid="files-new-file"]').trigger('click')]) {
      await start();
      await flushPromises();
      await input(wrapper).setValue('b2.txt');
      await pressRow(wrapper, 'z.txt');
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settle();
      expect(input(wrapper).exists()).toBe(false);
      expect(currentRow(wrapper)).toBe('z.txt');
    }
    expect(api.renameFile).toHaveBeenCalledOnce();
    expect(api.createFile).toHaveBeenCalledOnce();
    expect(editor.activeTab.value?.relativePath).toBe('new.txt');
  });

  it('creates in the project folder again after Escape closed a new file\'s box there with no row chosen', async () => {
    const { wrapper, api } = await mountRoots(trees);
    for (const name of ['Escape', 'Enter']) {
      await wrapper.get('[data-testid="files-new-file"]').trigger('click');
      await flushPromises();
      await input(wrapper).setValue('new.txt');
      await input(wrapper).trigger('keydown', { key: name });
      await flushPromises();
    }
    expect(api.createFile).toHaveBeenCalledExactlyOnceWith({ projectKey: 'a', relativeDir: '', name: 'new.txt', kind: 'file' });
  });

  it('takes focus with no row current when the project folder itself is revealed', async () => {
    const { wrapper, api } = await mountRoots(trees);
    await pressRow(wrapper, 'src');
    (document.activeElement as HTMLElement).blur();
    await (wrapper.vm as unknown as { reveal: (file: { projectKey: string; relativePath: string }) => Promise<void> }).reveal({ projectKey: 'a', relativePath: '' });
    await settle();
    expect(document.activeElement).toBe(tree(wrapper));
    expect(currentRow(wrapper)).toBeUndefined();
    clipboard(tree(wrapper), 'paste');
    expect(api.pasteFiles).toHaveBeenCalledExactlyOnceWith({ toDir: { projectKey: 'a', relativePath: '' } });
  });

  it('opens the row\'s own menu once for a menu key, whose release the browser turns into a contextmenu event unless it is handled', async () => {
    const { wrapper } = await mountRoots(trees);
    await pressRow(wrapper, 'src');
    for (const init of [{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }]) {
      const release = new KeyboardEvent('keyup', { bubbles: true, cancelable: true, ...init });
      tree(wrapper).dispatchEvent(release);
      expect(release.defaultPrevented, init.key).toBe(true);
    }
    // the name box keeps its own menu
    await key(wrapper, 'F2');
    const release = new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'ContextMenu' });
    input(wrapper).element.dispatchEvent(release);
    expect(release.defaultPrevented).toBe(false);
  });
});

describe('Files acts on the root an action started in', () => {
  // a project folder and a chat worktree of it, which hold the same names
  const names = { '': ['src/', 'a.txt', 'b.txt', 'n.md'], src: ['lib/', 'x.ts'], 'src/lib': ['y.ts'] };
  const trees: Trees = { a: names, b: names };
  const both = { saved: { b: { expanded: ['src'], scrollRows: 0 } } };
  const listedIn = (api: FakeShellApi, projectKey: string): string[] => vi.mocked(api.listFiles).mock.calls.filter(([request]) => request.projectKey === projectKey).map(([request]) => request.relativeDir);
  const selectedPaths = (wrapper: VueWrapper) => wrapper.findAll('[role="treeitem"][aria-selected="true"]').map((each) => each.attributes('data-tree-path'));
  // The menu of a right-click on a row, or on the empty space for '', still open.
  async function openMenuOn(wrapper: VueWrapper, api: FakeShellApi, path: string): Promise<(answer: OverlayAnswer) => Promise<void>> {
    const answer = holdMenu(api);
    const target = path === '' ? tree(wrapper) : rowElement(wrapper, path);
    await press(wrapper, target, { button: 2 });
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    await flushPromises();
    expect(api.overlayRequests).toHaveLength(1);
    return answer;
  }

  const file = { projectKey: 'a', relativePath: 'a.txt' };
  const folder = { projectKey: 'a', relativePath: 'src' };
  const entry = { projectKey: 'a', relativePaths: ['a.txt'] };
  it.each<[string, string, keyof FakeShellApi, unknown[]]>([
    ['a.txt', 'open', 'openEditor', [file]],
    ['n.md', 'openPreview', 'openEditor', [{ projectKey: 'a', relativePath: 'n.md', as: 'preview' }]],
    ['n.md', 'openSource', 'openEditor', [{ projectKey: 'a', relativePath: 'n.md', as: 'source' }]],
    ['a.txt', 'focusOverlay', 'openEditor', [file]],
    ['a.txt', 'mention', 'mentionFiles', [entry]],
    ['a.txt', 'download', 'downloadFiles', [entry]],
    ['a.txt', 'delete', 'deleteFiles', [entry]],
    ['a.txt', 'copyPath', 'copyFilePaths', [entry, false]],
    ['a.txt', 'copyRelativePath', 'copyFilePaths', [entry, true]],
    ['a.txt', 'reveal', 'revealFile', [file]],
    ['src', 'findInFolder', 'findInFolder', [folder]],
    ['src', 'openAsProject', 'openAsProject', [folder]],
    ['src', 'copyHere', 'pickFilesToCopyIn', [folder]],
    ['', 'copyHere', 'pickFilesToCopyIn', [{ projectKey: 'a', relativePath: '' }]],
  ])('runs the pick on %j of %s there once the tree shows another root, and lists nothing in that one', async (path, itemId, call, args) => {
    const { wrapper, api, show } = await mountRoots(trees, both);
    const answer = await openMenuOn(wrapper, api, path);
    await show('b');
    vi.mocked(api.listFiles).mockClear();
    await answer({ kind: 'menu', itemId });
    expect(vi.mocked(api[call] as (...given: unknown[]) => unknown).mock.calls).toEqual([args]);
    expect(api.listFiles).not.toHaveBeenCalled();
  });

  it('deletes, cuts and copies there the entries the selection\'s menu named', async () => {
    const entries = { projectKey: 'a', relativePaths: ['a.txt', 'b.txt'] };
    for (const itemId of ['delete', 'cut', 'copy'] as const) {
      const { wrapper, api, show } = await mountRoots(trees, both);
      await row(wrapper, 'a.txt').trigger('click');
      await row(wrapper, 'b.txt').trigger('click', { ctrlKey: true });
      const answer = await openMenuOn(wrapper, api, 'b.txt');
      await show('b');
      vi.mocked(api.listFiles).mockClear();
      await answer({ kind: 'menu', itemId });
      if (itemId !== 'delete') clipboard(tree(wrapper), itemId);
      expect(vi.mocked(api.deleteFiles).mock.calls, itemId).toEqual(itemId === 'delete' ? [[entries]] : []);
      expect(vi.mocked(api.setFilesClipboard).mock.calls, itemId).toEqual(itemId === 'delete' ? [] : [[{ op: itemId, refs: entries }]]);
      expect(api.listFiles, itemId).not.toHaveBeenCalled();
    }
  });

  it.each([['a.txt', 'rename'], ['src', 'newFile'], ['src', 'newFolder'], ['', 'newFile'], ['', 'newFolder']])('opens no name box for the pick on %j of %s once the tree shows another root', async (path, itemId) => {
    const { wrapper, api, show } = await mountRoots(trees, both);
    const answer = await openMenuOn(wrapper, api, path);
    await show('b');
    await answer({ kind: 'menu', itemId });
    expect(input(wrapper).exists()).toBe(false);
  });

  it.each<[string, string, string[]]>([
    ['a file\'s own menu', 'a.txt', []],
    ['a folder\'s own menu', 'src', []],
    ['the selection\'s menu', 'b.txt', ['src', 'a.txt', 'b.txt']],
    ['the project folder\'s menu', '', []],
  ])('acts on nothing of another project for any pick of %s that arrives once Files shows that project', async (_what, path, chosen) => {
    // the other project holds the same names, and its place makes b.txt current with src open
    const open = async () => {
      const mountedRoots = await mountRoots(trees, { saved: { b: { expanded: ['src'], focused: 'b.txt', scrollRows: 0 } } });
      const { wrapper, api } = mountedRoots;
      await wrapper.setProps({ remote: true });
      vi.mocked(api.scm.resource).mockResolvedValue({ repoId: 'repo-a', path });
      for (const each of chosen) await row(wrapper, each).trigger('click', { ctrlKey: true });
      return { ...mountedRoots, answer: await openMenuOn(wrapper, api, path) };
    };
    const shown = (wrapper: VueWrapper) => [currentRow(wrapper), selectedPaths(wrapper), wrapper.findAll('[data-tree-path]').map((each) => each.attributes('data-tree-path')), input(wrapper).exists()];
    const first = await open();
    const request = first.api.overlayRequests[0]!;
    const items = request.kind === 'menu' ? request.items.flatMap((item) => (item.kind === 'item' ? [item] : [])) : [];
    expect(items.length).toBeGreaterThan(3);
    for (const { id, clipboard: action } of items) {
      const { wrapper, api, show, answer } = await open();
      await show('b');
      const before = shown(wrapper);
      expect(before[0]).toBe('b.txt');
      vi.clearAllMocks();
      await answer({ kind: 'menu', itemId: id });
      // main runs a Cut, Copy or Paste pick as its event on the tree
      if (action === 'cut' || action === 'copy' || action === 'paste') clipboard(tree(wrapper), action);
      await settle();
      expect(shown(wrapper), id).toEqual(before);
      const calls = [api, api.scm].flatMap((part) => Object.values(part)).filter((each) => vi.isMockFunction(each)).flatMap((each) => each.mock.calls as unknown[][]);
      expect(calls.filter((args) => JSON.stringify(args).includes('"projectKey":"b"')), id).toEqual([]);
      wrapper.unmount();
    }
  });

  it('opens no menu for a file whose repository was still looked up when the tree showed another root', async () => {
    const { wrapper, api, show } = await mountRoots(trees, both);
    let found!: () => void;
    vi.mocked(api.scm.resource).mockImplementationOnce(() => new Promise((resolve) => { found = () => resolve(null); }));
    await press(wrapper, rowElement(wrapper, 'a.txt'), { button: 2 });
    await row(wrapper, 'a.txt').trigger('contextmenu', { clientX: 10, clientY: 10 });
    await show('b');
    found();
    await settle();
    expect(api.overlayRequests).toEqual([]);
  });

  it('opens no name box in another root shown while the new file\'s folder was listed', async () => {
    const { wrapper, api, show } = await mountRoots(trees, both);
    let list!: () => void;
    vi.mocked(api.listFiles).mockImplementationOnce(() => new Promise((resolve) => { list = () => resolve({ ok: true, entries: [] }); }));
    await pressRow(wrapper, 'src');
    await wrapper.get('[data-testid="files-new-file"]').trigger('click');
    await show('b');
    expect(row(wrapper, 'src/x.ts').exists()).toBe(true);
    list();
    await settle();
    expect(input(wrapper).exists()).toBe(false);
  });

  it('lists its folders again after a delete only while it still shows', async () => {
    const { wrapper, api, show } = await mountRoots(trees, both);
    let answer!: () => void;
    vi.mocked(api.deleteFiles).mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ ok: true }); }));
    vi.mocked(api.listFiles).mockClear();
    await pressRow(wrapper, 'a.txt');
    await key(wrapper, 'Delete');
    answer();
    await settle();
    expect(listedIn(api, 'a')).toEqual(['']);
    await key(wrapper, 'Delete');
    await show('b');
    vi.mocked(api.listFiles).mockClear();
    answer();
    await settle();
    expect(api.listFiles).not.toHaveBeenCalled();
  });

  it('expands no folder of another root for a copy that starts after the switch', async () => {
    const { wrapper, api, show } = await mountRoots(trees);
    let started!: () => void;
    vi.mocked(api.pickFilesToCopyIn).mockImplementation(() => new Promise((resolve) => { started = () => resolve({ ok: true, transferId: 1 }); }));
    await pressRow(wrapper, 'src');
    await wrapper.get('[data-testid="files-copy-here"]').trigger('click');
    await show('b');
    started();
    await settle();
    expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('false');
  });

  it('ends a Reveal in Files there, expanding and selecting nothing in another root', async () => {
    const { wrapper, api, show } = await mountRoots(trees, both);
    let list!: () => void;
    vi.mocked(api.listFiles).mockImplementationOnce(() => new Promise((resolve) => { list = () => resolve({ ok: true, entries: [{ name: 'lib', kind: 'dir' }] }); }));
    const revealed = revealOf(wrapper)({ projectKey: 'a', relativePath: 'src/lib/y.ts' });
    await settle();
    await show('b');
    list();
    await revealed;
    await settle();
    expect(row(wrapper, 'src/lib').attributes('aria-expanded')).toBe('false');
    expect(selectedPaths(wrapper)).toEqual([]);
  });

  it('opens no folder of another root under a drag held since before the switch', async () => {
    const { wrapper, show } = await mountRoots(trees);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      drag(rowElement(wrapper, 'src'), 'dragover', dataTransfer(['Files']));
      await show('b');
      vi.advanceTimersByTime(800);
      await settle();
      expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['main answers', 'its folder is listed again'])('leaves another root alone when it shows before a rename or a new file ends: %s after the switch', async (when) => {
    for (const mode of ['rename', 'newFile'] as const) {
      const { wrapper, api, show } = await mountRoots(trees, both);
      const answers: Array<() => void> = [];
      // the name main gives is one the other root holds too
      const made = () => new Promise<{ ok: true; relativePath: string }>((resolve) => { answers.push(() => resolve({ ok: true, relativePath: 'b.txt' })); });
      vi.mocked(api.renameFile).mockImplementation(made);
      vi.mocked(api.createFile).mockImplementation(made);
      if (mode === 'rename') await startRename(wrapper, 'a.txt');
      else await wrapper.get('[data-testid="files-new-file"]').trigger('click');
      await flushPromises();
      await input(wrapper).setValue('b2.txt');
      await input(wrapper).trigger('keydown', { key: 'Enter' });
      if (when !== 'main answers') {
        vi.mocked(api.listFiles).mockImplementationOnce((request) => new Promise((resolve) => { answers.push(() => resolve(listingOf(trees, request.projectKey, request.relativeDir))); }));
        answers.shift()!();
        await settle();
      }
      await show('b');
      vi.mocked(api.listFiles).mockClear();
      answers.shift()!();
      await settle();
      expect(currentRow(wrapper), mode).toBe('src');
      expect(selectedPaths(wrapper), mode).toEqual([]);
      expect(api.openEditor, mode).not.toHaveBeenCalled();
      expect(api.listFiles, mode).not.toHaveBeenCalled();
    }
  });
});

describe('Files multi-selection', () => {
  // src (with src/lib/ and src/x.ts), then a.txt to d.txt at the root
  const LISTINGS: Readonly<Record<string, readonly string[]>> = { '': ['src/', 'a.txt', 'b.txt', 'c.txt', 'd.txt'], src: ['lib/', 'x.ts'], 'src/lib': ['y.ts'] };
  const entriesOf = (dir: string, listings: Readonly<Record<string, readonly string[]>> = LISTINGS): FileEntry[] => (listings[dir] ?? []).map((name) => (name.endsWith('/') ? { name: name.slice(0, -1), kind: 'dir' as const } : { name, kind: 'file' as const }));

  async function mountTree(options: { platform?: 'win32' | 'darwin'; trash?: boolean; remote?: boolean; offline?: boolean; transfersUnsupportedOn?: string; editor?: ReturnType<typeof createEditorStore>; api?: FakeShellApi; listings?: Readonly<Record<string, readonly string[]>> } = {}): Promise<{ wrapper: VueWrapper; api: FakeShellApi }> {
    const api = options.api ?? fakeShellApi([]);
    vi.mocked(api.listFiles).mockImplementation(async (request) => ({ ok: true as const, entries: entriesOf(request.relativeDir, options.listings) }));
    const platform = options.platform ?? 'win32';
    const wrapper = mount(FilesSection, {
      props: { api, projectKey: 'home', projectName: 'Home', platform, projectPlatform: platform, trash: options.trash ?? true, collapsed: false, remote: options.remote, offline: options.offline, transfersUnsupportedOn: options.transfersUnsupportedOn },
      global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: options.editor ?? createEditorStore(api), [SCM_STORE]: createScmStore(api.scm) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    return { wrapper, api };
  }

  const selected = (wrapper: VueWrapper): string[] => wrapper.findAll('[role="treeitem"][aria-selected="true"]').map((each) => each.attributes('data-tree-path')!);
  const live = (wrapper: VueWrapper): string => wrapper.get('[data-testid="files-live"]').text();
  async function click(wrapper: VueWrapper, path: string, init: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}): Promise<void> {
    await pressRow(wrapper, path, init);
    await row(wrapper, path).trigger('click', init);
    await flushPromises();
  }
  // The press and contextmenu event of a right-click; the press alone makes the row current.
  async function rightClick(wrapper: VueWrapper, path: string): Promise<void> {
    await pressRow(wrapper, path, { button: 2 });
    await row(wrapper, path).trigger('contextmenu', { clientX: 10, clientY: 10 });
    await flushPromises();
  }
  async function expandSrc(wrapper: VueWrapper): Promise<void> {
    await click(wrapper, 'src');
  }
  const menu = (api: FakeShellApi) => {
    const request = api.overlayRequests.at(-1);
    return request?.kind === 'menu' ? request : undefined;
  };
  const deleted = (api: FakeShellApi): string[][] => vi.mocked(api.deleteFiles).mock.calls.map(([files]) => [...files.relativePaths]);

  it('marks the tree multiselectable and every row selected or not', async () => {
    const { wrapper } = await mountTree();
    expect(tree(wrapper).getAttribute('aria-multiselectable')).toBe('true');
    const rows = wrapper.findAll('[role="treeitem"]');
    expect(rows.length).toBe(5);
    for (const each of rows) expect(each.attributes('aria-selected')).toBe('false');
  });

  it('selects a clicked row alone and opens it; Ctrl+click adds and removes a row without opening it', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    expect(selected(wrapper)).toEqual(['a.txt']);
    expect(api.openEditor).toHaveBeenCalledTimes(1);
    await click(wrapper, 'c.txt', { ctrlKey: true });
    await click(wrapper, 'src', { ctrlKey: true });
    expect(selected(wrapper)).toEqual(['src', 'a.txt', 'c.txt']);
    expect(api.openEditor).toHaveBeenCalledTimes(1);
    // a folder Ctrl+clicked is not toggled open
    expect(row(wrapper, 'src').attributes('aria-expanded')).toBe('false');
    await click(wrapper, 'a.txt', { ctrlKey: true });
    expect(selected(wrapper)).toEqual(['src', 'c.txt']);
    expect(currentRow(wrapper)).toBe('a.txt');
    await click(wrapper, 'b.txt');
    expect(selected(wrapper)).toEqual(['b.txt']);
  });

  it('toggles with Cmd+click on macOS', async () => {
    const { wrapper, api } = await mountTree({ platform: 'darwin' });
    await click(wrapper, 'a.txt');
    await click(wrapper, 'd.txt', { metaKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'd.txt']);
    expect(api.openEditor).toHaveBeenCalledTimes(1);
  });

  it('selects a range from the anchor with Shift+click, keeps other selected rows, and Shift wins over Ctrl', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'c.txt', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(api.openEditor).toHaveBeenCalledTimes(1);
    // the anchor stays on a.txt: a shorter range shrinks the run
    await click(wrapper, 'b.txt', { shiftKey: true, ctrlKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    // src stays when a range elsewhere changes
    await click(wrapper, 'src', { ctrlKey: true });
    await click(wrapper, 'd.txt', { ctrlKey: true });
    await click(wrapper, 'b.txt', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['src', 'a.txt', 'b.txt', 'c.txt', 'd.txt']);
    expect(live(wrapper)).toBe('5 items selected');
  });

  it('extends a range with Shift and the arrow keys, Home, End, Page Up and Page Down; plain arrows move focus and the anchor', async () => {
    const { wrapper } = await mountTree();
    await click(wrapper, 'a.txt');
    expect((await keydown(wrapper, 'ArrowDown', { shiftKey: true })).defaultPrevented).toBe(true);
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    expect(currentRow(wrapper)).toBe('b.txt');
    expect(live(wrapper)).toBe('2 items selected');
    await key(wrapper, 'End', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
    await key(wrapper, 'Home', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['src', 'a.txt']);
    // happy-dom lays nothing out, so a page is one row
    await key(wrapper, 'PageDown', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['a.txt']);
    await key(wrapper, 'PageUp', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['src', 'a.txt']);
    // a plain arrow moves focus and the anchor and leaves the selection
    for (let step = 0; step < 3; step++) await key(wrapper, 'ArrowDown');
    expect(currentRow(wrapper)).toBe('c.txt');
    expect(selected(wrapper)).toEqual(['src', 'a.txt']);
    // the range starts at the new anchor; src and a.txt are apart from it, b.txt not being selected
    await key(wrapper, 'ArrowDown', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['src', 'a.txt', 'c.txt', 'd.txt']);
    await key(wrapper, 'ArrowUp', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['src', 'a.txt', 'c.txt']);
  });

  it('toggles the focused row with Ctrl+Space and Ctrl+Shift+Enter, and Enter and Space select it alone and open it', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    await key(wrapper, 'ArrowDown');
    expect((await keydown(wrapper, ' ', { code: 'Space', ctrlKey: true })).defaultPrevented).toBe(true);
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    await key(wrapper, 'ArrowDown');
    expect((await keydown(wrapper, 'Enter', { ctrlKey: true, shiftKey: true })).defaultPrevented).toBe(true);
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    await key(wrapper, 'Enter', { ctrlKey: true, shiftKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    expect(api.openEditor).toHaveBeenCalledTimes(1);
    await key(wrapper, 'Enter');
    expect(selected(wrapper)).toEqual(['c.txt']);
    expect(api.openEditor).toHaveBeenCalledTimes(2);
    await key(wrapper, 'ArrowDown');
    await key(wrapper, ' ', { code: 'Space' });
    expect(selected(wrapper)).toEqual(['d.txt']);
    expect(api.openEditor).toHaveBeenCalledTimes(3);
  });

  it('toggles with Cmd+Shift+Enter and Ctrl+Space on macOS, where Ctrl+Shift+Enter does nothing', async () => {
    const { wrapper } = await mountTree({ platform: 'darwin' });
    await click(wrapper, 'a.txt');
    await key(wrapper, 'ArrowDown');
    await key(wrapper, 'Enter', { metaKey: true, shiftKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    await key(wrapper, 'ArrowDown');
    await key(wrapper, ' ', { code: 'Space', ctrlKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    await key(wrapper, 'Enter', { ctrlKey: true, shiftKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });

  it('selects every shown row with Ctrl+A, and with the Edit menu\'s Select All while a row has focus', async () => {
    const { wrapper } = await mountTree();
    await expandSrc(wrapper);
    await click(wrapper, 'a.txt');
    expect((await keydown(wrapper, 'a', { code: 'KeyA', ctrlKey: true })).defaultPrevented).toBe(true);
    expect(selected(wrapper)).toEqual(['src', 'src/lib', 'src/x.ts', 'a.txt', 'b.txt', 'c.txt', 'd.txt']);
    expect(live(wrapper)).toBe('7 items selected');

    await click(wrapper, 'b.txt');
    // Blink's SelectAll command fires a cancelable selectstart, which the tree takes while it has focus
    const menuPick = new Event('selectstart', { bubbles: true, cancelable: true });
    document.body.dispatchEvent(menuPick);
    await flushPromises();
    expect(menuPick.defaultPrevented).toBe(true);
    expect(selected(wrapper)).toHaveLength(7);

    // a pointer starting a text selection inside the tree is not Select All
    await click(wrapper, 'b.txt');
    const pointer = new Event('selectstart', { bubbles: true, cancelable: true });
    rowElement(wrapper, 'c.txt').dispatchEvent(pointer);
    await flushPromises();
    expect(pointer.defaultPrevented).toBe(false);
    expect(selected(wrapper)).toEqual(['b.txt']);

    await click(wrapper, 'b.txt');
    const outside = document.createElement('input');
    document.body.append(outside);
    outside.focus();
    const elsewhere = new Event('selectstart', { bubbles: true, cancelable: true });
    outside.dispatchEvent(elsewhere);
    await flushPromises();
    expect(elsewhere.defaultPrevented).toBe(false);
    expect(selected(wrapper)).toEqual(['b.txt']);
    outside.remove();
  });

  it('selects every row with Cmd+A on macOS', async () => {
    const { wrapper } = await mountTree({ platform: 'darwin' });
    await click(wrapper, 'a.txt');
    expect((await keydown(wrapper, 'a', { code: 'KeyA', metaKey: true })).defaultPrevented).toBe(true);
    expect(selected(wrapper)).toHaveLength(5);
  });

  it.each<[string, KeyboardEventInit, boolean]>([
    ['Ctrl+Q on AZERTY, where Q sits in A\'s place', { key: 'q', code: 'KeyA' }, false],
    ['Ctrl+A on AZERTY', { key: 'a', code: 'KeyQ' }, true],
    ['Ctrl+A on a Greek layout', { key: 'α', code: 'KeyA' }, true],
  ])('reads Select All by its letter on a Latin layout, else by its place: %s', async (_what, { key: letter, ...init }, selects) => {
    const { wrapper } = await mountTree();
    await click(wrapper, 'a.txt');
    expect((await keydown(wrapper, letter!, { ...init, ctrlKey: true })).defaultPrevented).toBe(selects);
    expect(selected(wrapper)).toHaveLength(selects ? 5 : 1);
  });

  it('says how many rows are selected after a toggle, and that the selection is cleared after the last one goes', async () => {
    const { wrapper } = await mountTree();
    await click(wrapper, 'a.txt', { ctrlKey: true });
    expect(live(wrapper)).toBe('1 item selected');
    await click(wrapper, 'c.txt', { ctrlKey: true });
    expect(live(wrapper)).toBe('2 items selected');
    await key(wrapper, ' ', { code: 'Space', ctrlKey: true });
    expect(live(wrapper)).toBe('1 item selected');
    await click(wrapper, 'a.txt', { ctrlKey: true });
    expect(selected(wrapper)).toEqual([]);
    expect(live(wrapper)).toBe('Selection cleared');
  });

  it('clears a pending cut on Escape first, then the selection, then leaves Escape alone', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { ctrlKey: true });
    api.filesClipboardChanged({ cut: { projectKey: 'home', relativePaths: ['c.txt'] } });
    await flushPromises();
    expect((await keydown(wrapper, 'Escape')).defaultPrevented).toBe(true);
    expect(api.clearFilesClipboard).toHaveBeenCalledOnce();
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    api.filesClipboardChanged({});
    await flushPromises();
    expect((await keydown(wrapper, 'Escape')).defaultPrevented).toBe(true);
    expect(selected(wrapper)).toEqual([]);
    expect(live(wrapper)).toBe('Selection cleared');
    expect((await keydown(wrapper, 'Escape')).defaultPrevented).toBe(false);
    expect(api.clearFilesClipboard).toHaveBeenCalledOnce();
  });

  it('clears the selection and makes the project folder current on a press on the tree\'s empty space, with either button, and does neither on its scrollbar', async () => {
    const { wrapper } = await mountTree();
    for (const button of [0, 2]) {
      await select(wrapper, 'a.txt', 'b.txt');
      await press(wrapper, tree(wrapper), { button, clientX: 105 });
      expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
      expect(currentRow(wrapper)).toBe('b.txt');
      await press(wrapper, tree(wrapper), { button });
      expect(selected(wrapper)).toEqual([]);
      expect(currentRow(wrapper)).toBeUndefined();
    }
  });

  it('ranges a Shift+click without an anchor from the row current before its press, or from the clicked row when none was current', async () => {
    const { wrapper } = await mountTree();
    // the first row only stands in as current until the user chooses one
    await click(wrapper, 'c.txt', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['c.txt']);

    await click(wrapper, 'b.txt');
    await key(wrapper, 'Escape');
    expect(selected(wrapper)).toEqual([]);
    expect(currentRow(wrapper)).toBe('b.txt');
    await click(wrapper, 'd.txt', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['b.txt', 'c.txt', 'd.txt']);
    expect(currentRow(wrapper)).toBe('d.txt');
    // b.txt is the anchor from here on
    await click(wrapper, 'a.txt', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);

    await press(wrapper, tree(wrapper));
    await click(wrapper, 'c.txt', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['c.txt']);
  });

  it('keeps the selection on a press on one of its rows, for the drag or menu that may follow, and selects that row alone on the click', async () => {
    const { wrapper } = await mountTree();
    await select(wrapper, 'a.txt', 'b.txt', 'c.txt');
    for (const button of [0, 2]) {
      await pressRow(wrapper, 'a.txt', { button });
      expect(selected(wrapper)).toEqual(['a.txt', 'b.txt', 'c.txt']);
      expect(currentRow(wrapper)).toBe('a.txt');
    }
    const transfer = dataTransfer([]);
    drag(rowElement(wrapper, 'a.txt'), 'dragstart', transfer);
    expect(transfer.set[FILES_ROW_DRAG_MIME]).toBe(ROW_PAYLOAD('a.txt', 'b.txt', 'c.txt'));
    drag(rowElement(wrapper, 'a.txt'), 'dragend', dataTransfer([]));

    await pressRow(wrapper, 'd.txt', { button: 2 });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(currentRow(wrapper)).toBe('d.txt');
    await click(wrapper, 'a.txt');
    expect(selected(wrapper)).toEqual(['a.txt']);
  });

  it('brings the current row back into view for the keys that select from it', async () => {
    const names = Array.from({ length: 60 }, (_, index) => `f${String(index).padStart(2, '0')}.txt`);
    const { wrapper, scroll } = await mountRoots({ many: { '': names } }, { projectKey: 'many' });
    await pressRow(wrapper, 'f02.txt');
    // the tree is 200 px high, so a page is 7 rows
    const walk: Array<[string, KeyboardEventInit, number, string[]]> = [
      [' ', { ctrlKey: true }, 2, ['f02.txt']],
      ['Enter', { ctrlKey: true, shiftKey: true }, 2, []],
      ['ArrowDown', { shiftKey: true }, 3, ['f02.txt', 'f03.txt']],
      ['PageDown', { shiftKey: true }, 10, names.slice(2, 11)],
      ['PageUp', { shiftKey: true }, 3, ['f02.txt', 'f03.txt']],
      ['ArrowUp', { shiftKey: true }, 2, ['f02.txt']],
    ];
    for (const [name, init, landed, now] of walk) {
      scroll.top = 40 * 24;
      tree(wrapper).dispatchEvent(new Event('scroll'));
      await settle();
      expect(treeOf(wrapper).attributes('aria-activedescendant'), name).toBeUndefined();
      await key(wrapper, name, init);
      expect(scroll.top <= landed * 24 && (landed + 1) * 24 <= scroll.top + 200, name).toBe(true);
      expect(currentRow(wrapper), name).toBe(names[landed]);
      expect(selected(wrapper), name).toEqual(now);
    }
  });

  it('with the project folder current selects all, clears and opens its own menu, deletes, cuts and copies what is selected, and does nothing for the keys of one row', async () => {
    const { wrapper, api } = await mountTree();
    await press(wrapper, tree(wrapper));
    expect((await keydown(wrapper, 'Delete')).defaultPrevented).toBe(false);
    for (const type of ['cut', 'copy'] as const) expect(clipboard(tree(wrapper), type).defaultPrevented, type).toBe(false);
    expect(api.setFilesClipboard).not.toHaveBeenCalled();
    expect((await keydown(wrapper, 'a', { code: 'KeyA', ctrlKey: true })).defaultPrevented).toBe(true);
    expect(selected(wrapper)).toHaveLength(5);
    for (const [name, init] of [['F2', {}], ['Enter', {}], [' ', { ctrlKey: true }], ['Enter', { ctrlKey: true, shiftKey: true }]] as const) {
      expect((await keydown(wrapper, name, init)).defaultPrevented, name).toBe(false);
    }
    expect(api.deleteFiles).not.toHaveBeenCalled();
    expect(api.openEditor).not.toHaveBeenCalled();
    expect(input(wrapper).exists()).toBe(false);
    for (const [name, init] of [['ContextMenu', {}], ['F10', { shiftKey: true }]] as const) {
      await key(wrapper, name, init);
      expect(menu(api)?.items.flatMap((item) => (item.kind === 'item' ? [item.id] : [])), name).toEqual(['newFile', 'newFolder', 'copyHere', 'paste']);
    }
    expect(selected(wrapper)).toHaveLength(5);
    expect(currentRow(wrapper)).toBeUndefined();
    const all = { projectKey: 'home', relativePaths: ['src', 'a.txt', 'b.txt', 'c.txt', 'd.txt'] };
    for (const type of ['cut', 'copy', 'paste'] as const) expect(clipboard(tree(wrapper), type).defaultPrevented, type).toBe(true);
    expect(vi.mocked(api.setFilesClipboard).mock.calls).toEqual([[{ op: 'cut', refs: all }], [{ op: 'copy', refs: all }]]);
    expect(api.pasteFiles).toHaveBeenCalledExactlyOnceWith({ toDir: { projectKey: 'home', relativePath: '' } });
    vi.mocked(api.deleteFiles).mockResolvedValueOnce({ ok: false, reason: 'cancelled' });
    expect((await keydown(wrapper, 'Delete')).defaultPrevented).toBe(true);
    expect(vi.mocked(api.deleteFiles).mock.calls).toEqual([[all]]);
    await key(wrapper, 'Escape');
    expect(selected(wrapper)).toEqual([]);
    expect((await keydown(wrapper, 'Escape')).defaultPrevented).toBe(false);
  });

  it('moves from the project folder onto the rows, a Shift range starting at the row it reaches', async () => {
    const { wrapper } = await mountTree();
    await press(wrapper, tree(wrapper));
    await key(wrapper, 'ArrowDown');
    expect(currentRow(wrapper)).toBe('src');
    expect(selected(wrapper)).toEqual([]);

    await press(wrapper, tree(wrapper));
    await key(wrapper, 'ArrowDown', { shiftKey: true });
    expect(currentRow(wrapper)).toBe('src');
    expect(selected(wrapper)).toEqual(['src']);
    await key(wrapper, 'ArrowDown', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['src', 'a.txt']);

    await press(wrapper, tree(wrapper));
    await key(wrapper, 'End', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['d.txt']);
    await key(wrapper, 'ArrowUp', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['c.txt', 'd.txt']);
  });

  it('takes the anchor along with Left to the parent folder and Right into an open one', async () => {
    const { wrapper } = await mountTree();
    await expandSrc(wrapper);
    await click(wrapper, 'src/x.ts', { ctrlKey: true });
    await key(wrapper, 'ArrowLeft');
    expect(currentRow(wrapper)).toBe('src');
    await key(wrapper, 'Escape');
    await key(wrapper, 'ArrowRight');
    expect(currentRow(wrapper)).toBe('src/lib');
    await key(wrapper, 'ArrowDown', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['src/lib', 'src/x.ts']);
    await key(wrapper, 'ArrowLeft');
    await key(wrapper, 'ArrowUp', { shiftKey: true });
    expect(selected(wrapper)).toEqual(['src']);
  });

  it.each<[string, (wrapper: VueWrapper) => Promise<void>, string[], string]>([
    ['nothing', async () => undefined, ['e.txt'], 'e.txt'],
    ['Ctrl+A', (wrapper) => key(wrapper, 'a', { code: 'KeyA', ctrlKey: true }), ['src', 'a.txt', 'c.txt', 'd.txt'], 'c.txt'],
    ['Escape', (wrapper) => key(wrapper, 'Escape'), [], 'c.txt'],
    ['Ctrl+Space', (wrapper) => key(wrapper, ' ', { ctrlKey: true }), ['a.txt'], 'c.txt'],
    ['Down', (wrapper) => key(wrapper, 'ArrowDown'), ['a.txt'], 'c.txt'],
    ['a Ctrl+click', (wrapper) => click(wrapper, 'd.txt', { ctrlKey: true }), ['a.txt', 'd.txt'], 'd.txt'],
  ])('after a rename main was slow to answer, with %s chosen meanwhile, selects the renamed entry only when the user chose nothing', async (_what, choose, now, current) => {
    const { wrapper, api } = await mountTree();
    let answer!: (result: { ok: true; relativePath: string }) => void;
    vi.mocked(api.renameFile).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await select(wrapper, 'a.txt', 'b.txt');
    await key(wrapper, 'F2');
    await input(wrapper).setValue('e.txt');
    await input(wrapper).trigger('keydown', { key: 'Enter' });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    await choose(wrapper);
    vi.mocked(api.listFiles).mockImplementation(async (request) => ({ ok: true as const, entries: entriesOf(request.relativeDir, { '': ['src/', 'a.txt', 'c.txt', 'd.txt', 'e.txt'] }) }));
    answer({ ok: true, relativePath: 'e.txt' });
    await flushPromises();
    expect(selected(wrapper)).toEqual(now);
    expect(currentRow(wrapper)).toBe(current);
  });

  describe('a rename that moves the active editor\'s file', () => {
    const RENAMED: Readonly<Record<string, readonly string[]>> = { '': ['lib2/', 'b.txt', 'c.txt', 'd.txt', 'e.txt'], lib2: ['lib/', 'x.ts'] };

    async function mountOpened(opened: string) {
      const { wrapper, api } = await mountEditing();
      await showTabs(api, opened);
      expect(currentRow(wrapper)).toBe(opened);
      const answers: Array<(result: FilesMutationResult) => void> = [];
      vi.mocked(api.renameFile).mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
      const rename = async (path: string, name: string): Promise<void> => {
        await startRename(wrapper, path);
        await input(wrapper).setValue(name);
        await input(wrapper).trigger('keydown', { key: 'Enter' });
        expect(api.renameFile).toHaveBeenLastCalledWith({ projectKey: 'home', relativePath: path, newName: name });
      };
      // main answers the rename and sends the state that shows the tab under its new path right after it
      const settleRename = async (result: FilesMutationResult, now: string, id = opened): Promise<void> => {
        vi.mocked(api.listFiles).mockImplementation(async (request) => ({ ok: true as const, entries: entriesOf(request.relativeDir, RENAMED) }));
        answers.shift()!(result);
        api.pushEditorState({ ...EDITOR_STATE, tabs: [{ ...codeTab(now), id }], activeTabId: id });
        await flushPromises();
      };
      return { wrapper, api, rename, settleRename };
    }

    it.each<[string, string, [string, string], string, (wrapper: VueWrapper) => Promise<void>, string[], string]>([
      ['the file itself, with a Ctrl+click meanwhile', 'a.txt', ['a.txt', 'e.txt'], 'e.txt', (wrapper) => click(wrapper, 'c.txt', { ctrlKey: true }), ['c.txt'], 'c.txt'],
      ['the file itself, with Down meanwhile', 'a.txt', ['a.txt', 'e.txt'], 'e.txt', (wrapper) => key(wrapper, 'ArrowDown'), [], 'b.txt'],
      ['a folder that holds it', 'src/x.ts', ['src', 'lib2'], 'lib2/x.ts', async () => undefined, ['lib2'], 'lib2'],
    ])('leaves the current row and the selection alone: %s', async (_what, opened, [from, to], now, choose, rows, current) => {
      const { wrapper, rename, settleRename } = await mountOpened(opened);
      await rename(from, to);
      await choose(wrapper);
      await settleRename({ ok: true, relativePath: to }, now);
      expect(selected(wrapper)).toEqual(rows);
      expect(currentRow(wrapper)).toBe(current);
    });

    it('leaves them alone while a later rename waits for main too', async () => {
      const { wrapper, rename, settleRename } = await mountOpened('a.txt');
      await rename('a.txt', 'e.txt');
      await rename('d.txt', 'f.txt');
      await settleRename({ ok: true, relativePath: 'e.txt' }, 'e.txt');
      expect(currentRow(wrapper)).toBe('d.txt');
    });

    it.each<[string, (opened: Awaited<ReturnType<typeof mountOpened>>) => Promise<void>]>([
      ['main refused the rename', async ({ wrapper, api, settleRename }) => {
        await settleRename({ ok: false, reason: 'failed' }, 'a.txt');
        await click(wrapper, 'c.txt', { ctrlKey: true });
        // the file moves there after all, not by this tree
        api.filesChanged({ projectKey: 'home', relativeDirs: [''] });
        api.pushEditorState({ ...EDITOR_STATE, tabs: [{ ...codeTab('e.txt'), id: 'a.txt' }], activeTabId: 'a.txt' });
      }],
      ['the tree listed its root afresh', async ({ wrapper, settleRename }) => {
        for (const projectKey of ['other', 'home']) {
          await wrapper.setProps({ projectKey });
          await flushPromises();
        }
        await click(wrapper, 'c.txt', { ctrlKey: true });
        await settleRename({ ok: true, relativePath: 'e.txt' }, 'e.txt');
      }],
      ['another tab shows the new name', async ({ wrapper, settleRename }) => {
        await click(wrapper, 'c.txt', { ctrlKey: true });
        await settleRename({ ok: true, relativePath: 'e.txt' }, 'e.txt', 'another');
      }],
    ])('still follows the active file once %s', async (_when, end) => {
      const opened = await mountOpened('a.txt');
      await opened.rename('a.txt', 'e.txt');
      await end(opened);
      await flushPromises();
      expect(selected(opened.wrapper)).toEqual(['e.txt']);
      expect(currentRow(opened.wrapper)).toBe('e.txt');
    });
  });

  it('leaves the selection as it was when Escape closes the name box or main refuses the name', async () => {
    const { wrapper, api } = await mountTree();
    vi.mocked(api.renameFile).mockResolvedValue({ ok: false, reason: 'exists' });
    vi.mocked(api.createFile).mockResolvedValue({ ok: false, reason: 'exists' });
    await select(wrapper, 'a.txt', 'b.txt');
    for (const start of [() => key(wrapper, 'F2'), () => wrapper.get('[data-testid="files-new-file"]').trigger('click')]) {
      for (const name of ['Escape', 'Enter']) {
        await start();
        await flushPromises();
        await input(wrapper).setValue('e.txt');
        await input(wrapper).trigger('keydown', { key: name });
        await flushPromises();
        expect(input(wrapper).exists()).toBe(false);
        expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
        expect(currentRow(wrapper)).toBe('b.txt');
      }
    }
    expect(api.renameFile).toHaveBeenCalledOnce();
    expect(api.createFile).toHaveBeenCalledOnce();
  });

  it('drops selected rows that stop showing, and clears the selection when the tree shows another folder', async () => {
    const { wrapper, api } = await mountTree();
    await expandSrc(wrapper);
    await click(wrapper, 'src/x.ts');
    await click(wrapper, 'a.txt', { ctrlKey: true });
    await pressRow(wrapper, 'src');
    await key(wrapper, 'ArrowLeft');
    expect(row(wrapper, 'src/x.ts').exists()).toBe(false);
    expect(selected(wrapper)).toEqual(['a.txt']);
    // a deleted row leaves the selection with its listing
    await click(wrapper, 'b.txt', { ctrlKey: true });
    vi.mocked(api.listFiles).mockImplementation(async (request) => ({ ok: true as const, entries: entriesOf(request.relativeDir).filter((entry) => entry.name !== 'a.txt') }));
    api.filesChanged({ projectKey: 'home', relativeDirs: [''] });
    await flushPromises();
    expect(selected(wrapper)).toEqual(['b.txt']);
    // the same rows under another root are other entries
    vi.mocked(api.listFiles).mockImplementation(async (request) => ({ ok: true as const, entries: entriesOf(request.relativeDir) }));
    await wrapper.setProps({ projectKey: 'other' });
    await flushPromises();
    expect(row(wrapper, 'b.txt').exists()).toBe(true);
    expect(selected(wrapper)).toEqual([]);
  });

  it('makes the active editor\'s file the selection when the active editor changes', async () => {
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [codeTab('b.txt')], activeTabId: 'b.txt' })) });
    const editor = createEditorStore(api);
    await editor.start();
    const { wrapper } = await mountTree({ api, editor });
    expect(selected(wrapper)).toEqual(['b.txt']);
    await click(wrapper, 'd.txt', { ctrlKey: true });
    expect(selected(wrapper)).toEqual(['b.txt', 'd.txt']);
    await showTabs(api, 'b.txt', 'src/lib/y.ts');
    expect(selected(wrapper)).toEqual(['src/lib/y.ts']);
    expect(currentRow(wrapper)).toBe('src/lib/y.ts');
    expect(document.activeElement).toBe(tree(wrapper));

    // keyboard focus elsewhere stays there
    const outside = document.createElement('input');
    document.body.append(outside);
    outside.focus();
    await showTabs(api, 'src/lib/y.ts', 'b.txt');
    expect(selected(wrapper)).toEqual(['b.txt']);
    expect(currentRow(wrapper)).toBe('b.txt');
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  async function mountEditing(): Promise<{ wrapper: VueWrapper; api: FakeShellApi }> {
    const api = fakeShellApi([]);
    const editor = createEditorStore(api);
    await editor.start();
    return mountTree({ api, editor });
  }

  describe('a file the tree opened whose tab shows late', () => {
    // Main answers an open, then sends the state that shows its tab, or that lists it behind the active one.
    async function mountSlowOpens() {
      const { wrapper, api } = await mountEditing();
      const asks: Array<{ path: string; resolve: (result: EditorOpenResult) => void }> = [];
      vi.mocked(api.openEditor).mockImplementation(({ relativePath }) => new Promise((resolve) => { asks.push({ path: relativePath, resolve }); }));
      // the oldest ask of the path; tabId: a link's file may be open under another path
      const answer = async (path: string, ok = true, tabId = path): Promise<void> => {
        const [ask] = asks.splice(asks.findIndex((each) => each.path === path), 1);
        ask!.resolve(ok ? { ok, tabId } : { ok, reason: 'failed' });
        await flushPromises();
      };
      const tabShows = async (path: string, behind: string[] = []): Promise<void> => {
        await answer(path);
        await showTabs(api, ...behind, path);
      };
      return { wrapper, api, answer, tabShows };
    }

    it.each<[string, (wrapper: VueWrapper) => Promise<void>, string[], string | undefined]>([
      ['a Ctrl+click', (wrapper) => click(wrapper, 'b.txt', { ctrlKey: true }), ['a.txt', 'b.txt'], 'b.txt'],
      ['a Shift+click', (wrapper) => click(wrapper, 'c.txt', { shiftKey: true }), ['a.txt', 'b.txt', 'c.txt'], 'c.txt'],
      ['Ctrl+A', (wrapper) => key(wrapper, 'a', { code: 'KeyA', ctrlKey: true }), ['src', 'a.txt', 'b.txt', 'c.txt', 'd.txt'], 'a.txt'],
      ['Escape', (wrapper) => key(wrapper, 'Escape'), [], 'a.txt'],
      ['Down', (wrapper) => key(wrapper, 'ArrowDown'), ['a.txt'], 'b.txt'],
      ['a press on the empty space', (wrapper) => press(wrapper, tree(wrapper)), [], undefined],
      ['Reveal in Files of another file', (wrapper) => revealOf(wrapper)({ projectKey: 'home', relativePath: 'd.txt' }), ['d.txt'], 'd.txt'],
    ])('leaves the current row and the selection the user made since with %s', async (_what, choose, now, current) => {
      const { wrapper, tabShows } = await mountSlowOpens();
      await click(wrapper, 'a.txt');
      await choose(wrapper);
      await tabShows('a.txt');
      expect(selected(wrapper)).toEqual(now);
      expect(currentRow(wrapper)).toBe(current);
    });

    it('leaves them for each of several opens on their way', async () => {
      const { wrapper, tabShows } = await mountSlowOpens();
      await click(wrapper, 'a.txt');
      await click(wrapper, 'b.txt');
      await click(wrapper, 'c.txt', { ctrlKey: true });
      for (const [path, behind] of [['a.txt', []], ['b.txt', ['a.txt']]] as const) {
        await tabShows(path, [...behind]);
        expect(selected(wrapper), path).toEqual(['b.txt', 'c.txt']);
        expect(currentRow(wrapper), path).toBe('c.txt');
      }
    });

    it('leaves them for a file asked for twice with another between', async () => {
      const { wrapper, tabShows } = await mountSlowOpens();
      for (const path of ['a.txt', 'b.txt', 'a.txt']) await click(wrapper, path);
      await click(wrapper, 'c.txt', { ctrlKey: true });
      for (const [path, behind] of [['a.txt', []], ['b.txt', ['a.txt']], ['a.txt', ['b.txt']]] as const) {
        await tabShows(path, [...behind]);
        expect(selected(wrapper), path).toEqual(['a.txt', 'c.txt']);
        expect(currentRow(wrapper), path).toBe('c.txt');
      }
    });

    it('leaves them when the tab that shows holds the file under another path, as a link\'s does', async () => {
      const { wrapper, api, answer } = await mountSlowOpens();
      await click(wrapper, 'b.txt');
      await click(wrapper, 'c.txt', { ctrlKey: true });
      await answer('b.txt', true, 'a.txt');
      await showTabs(api, 'a.txt');
      expect(selected(wrapper)).toEqual(['b.txt', 'c.txt']);
      expect(currentRow(wrapper)).toBe('c.txt');
    });

    it('leaves them for an open still on its way when a new file\'s tab, which took no focus, shows first', async () => {
      const { wrapper, api, tabShows } = await mountSlowOpens();
      vi.mocked(api.createFile).mockResolvedValue({ ok: true, relativePath: 'd.txt' });
      await click(wrapper, 'a.txt');
      await wrapper.get('[data-testid="files-new-file"]').trigger('click');
      await flushPromises();
      await input(wrapper).setValue('new.txt');
      await pressRow(wrapper, 'c.txt');
      await new Promise((resolve) => setTimeout(resolve, 0));
      await flushPromises();
      await tabShows('d.txt');
      await tabShows('a.txt', ['d.txt']);
      expect(currentRow(wrapper)).toBe('c.txt');
    });

    it.each([1, 2])('reveals it when the user chose nothing since asking for it %d time(s), over a file an agent opened meanwhile, which it reveals too', async (asks) => {
      const { wrapper, api, tabShows } = await mountSlowOpens();
      for (let ask = 0; ask < asks; ask++) await click(wrapper, 'a.txt');
      await showTabs(api, 'src/x.ts');
      expect(selected(wrapper)).toEqual(['src/x.ts']);
      await tabShows('a.txt', ['src/x.ts']);
      expect(selected(wrapper)).toEqual(['a.txt']);
      expect(currentRow(wrapper)).toBe('a.txt');
    });

    it('forgets every ask of a held Enter once the tab shows: Files reveals the file as it opens again', async () => {
      const { wrapper, answer, tabShows } = await mountSlowOpens();
      for (let ask = 0; ask < 3; ask++) await click(wrapper, 'a.txt');
      for (let ask = 0; ask < 2; ask++) await answer('a.txt');
      await tabShows('a.txt');
      await click(wrapper, 'c.txt', { ctrlKey: true });
      for (const collapsed of [true, false]) {
        await wrapper.setProps({ collapsed });
        await flushPromises();
      }
      expect(selected(wrapper)).toEqual(['a.txt']);
      expect(currentRow(wrapper)).toBe('a.txt');
    });

    it.each<[string, (tree: Awaited<ReturnType<typeof mountSlowOpens>>) => Promise<void>]>([
      ['its tab showed', async ({ wrapper, tabShows }) => {
        await click(wrapper, 'a.txt');
        await click(wrapper, 'b.txt', { ctrlKey: true });
        await tabShows('a.txt');
      }],
      ['its tab showed between the two answers of a double-click', async ({ wrapper, answer, tabShows }) => {
        await click(wrapper, 'a.txt');
        await click(wrapper, 'a.txt');
        await tabShows('a.txt');
        await answer('a.txt');
      }],
      ['it failed', async ({ wrapper, answer }) => {
        await click(wrapper, 'a.txt');
        await answer('a.txt', false);
      }],
      ['its tab was the active one already', async ({ wrapper, api, answer }) => {
        await showTabs(api, 'a.txt');
        await click(wrapper, 'a.txt');
        await answer('a.txt');
      }],
      ['its tab opened behind one the user chose', async ({ wrapper, api, answer }) => {
        await click(wrapper, 'a.txt');
        await showTabs(api, 'd.txt');
        await answer('a.txt');
        await showTabs(api, 'a.txt', 'd.txt');
      }],
      ['its tab opened behind a later one\'s', async ({ wrapper, api, answer, tabShows }) => {
        await click(wrapper, 'a.txt');
        await click(wrapper, 'b.txt');
        await tabShows('b.txt');
        await answer('a.txt');
        await showTabs(api, 'a.txt', 'b.txt');
      }],
    ])('forgets the open once %s: the file is revealed when it becomes active again', async (_when, end) => {
      const slow = await mountSlowOpens();
      await end(slow);
      await showTabs(slow.api, 'a.txt', 'd.txt');
      await click(slow.wrapper, 'c.txt', { ctrlKey: true });
      expect(selected(slow.wrapper)).toEqual(['c.txt', 'd.txt']);
      await showTabs(slow.api, 'd.txt', 'a.txt');
      expect(selected(slow.wrapper)).toEqual(['a.txt']);
      expect(currentRow(slow.wrapper)).toBe('a.txt');
    });

    it.each<[string, (wrapper: VueWrapper) => Promise<void>, string[], string]>([
      ['nothing', async () => undefined, ['e.txt'], 'e.txt'],
      ['a Ctrl+click', (wrapper) => click(wrapper, 'd.txt', { ctrlKey: true }), ['a.txt', 'd.txt'], 'd.txt'],
      ['Down', (wrapper) => key(wrapper, 'ArrowDown'), ['a.txt'], 'b.txt'],
    ])('selects a new file and makes it current unless the user chose meanwhile, with %s chosen while main made it', async (what, choose, now, current) => {
      const { wrapper, api, tabShows } = await mountSlowOpens();
      let created!: () => void;
      vi.mocked(api.createFile).mockImplementation(() => new Promise((resolve) => { created = () => resolve({ ok: true, relativePath: 'e.txt' }); }));
      await click(wrapper, 'a.txt');
      await tabShows('a.txt');
      await wrapper.get('[data-testid="files-new-file"]').trigger('click');
      await flushPromises();
      await input(wrapper).setValue('e.txt');
      await input(wrapper).trigger('keydown', { key: 'Enter' });
      await choose(wrapper);
      vi.mocked(api.listFiles).mockImplementation(async (request) => ({ ok: true as const, entries: entriesOf(request.relativeDir, { '': ['src/', 'a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'] }) }));
      created();
      await flushPromises();
      expect(selected(wrapper)).toEqual(now);
      // its tab takes no focus from a user who went on in the tree
      expect(vi.mocked(api.openEditor).mock.lastCall![0]).toEqual({ projectKey: 'home', relativePath: 'e.txt', ...(what === 'nothing' ? {} : { preserveFocus: true }) });
      await tabShows('e.txt', ['a.txt']);
      expect(selected(wrapper)).toEqual(now);
      expect(currentRow(wrapper)).toBe(current);
    });
  });

  it('keeps the row of a Reveal in Files that opened the collapsed tool, the active file\'s folder listed after it', async () => {
    const { wrapper, api } = await mountEditing();
    await wrapper.setProps({ collapsed: true, onExpand: () => void wrapper.setProps({ collapsed: false }) } as object);
    await showTabs(api, 'src/x.ts');
    const answer = holdListings(api, { src: ['lib/', 'x.ts'] });
    await revealOf(wrapper)({ projectKey: 'home', relativePath: 'c.txt' });
    expect(selected(wrapper)).toEqual(['c.txt']);
    await answer('src');
    expect(selected(wrapper)).toEqual(['c.txt']);
    expect(currentRow(wrapper)).toBe('c.txt');
    // the next change of the active editor is followed again
    await showTabs(api, 'src/x.ts', 'd.txt');
    expect(selected(wrapper)).toEqual(['d.txt']);
  });

  it.each<[string, (wrapper: VueWrapper) => Promise<void>, string[]]>([
    ['the user chose another row', (wrapper) => click(wrapper, 'b.txt', { ctrlKey: true }), ['b.txt']],
    ['a later reveal landed', (wrapper) => revealOf(wrapper)({ projectKey: 'home', relativePath: 'd.txt' }), ['d.txt']],
  ])('drops a Reveal in Files still waiting for its folder once %s', async (_when, choose, now) => {
    const { wrapper, api } = await mountTree();
    const answer = holdListings(api, { src: ['lib/', 'x.ts'] });
    const revealed = revealOf(wrapper)({ projectKey: 'home', relativePath: 'src/x.ts' });
    await flushPromises();
    await choose(wrapper);
    await answer('src');
    await revealed;
    await flushPromises();
    expect(selected(wrapper)).toEqual(now);
    expect(currentRow(wrapper)).toBe(now[0]);
  });

  it('says a repeated announcement again, each time as new text', async () => {
    const { wrapper } = await mountTree();
    const said: string[] = [];
    const region = wrapper.get('[data-testid="files-live"]').element;
    const observer = new MutationObserver(() => { said.push(live(wrapper)); });
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    for (let time = 0; time < 2; time++) {
      await click(wrapper, 'a.txt');
      await key(wrapper, 'Escape');
      await flushPromises();
    }
    observer.disconnect();
    expect(said.filter((text) => text !== '')).toEqual(['Selection cleared', 'Selection cleared']);
  });

  it('says the count anew when the selection it named changes some other way, until it is cleared', async () => {
    const { wrapper, api } = await mountTree();
    const said: string[] = [];
    const observer = new MutationObserver(() => { said.push(live(wrapper)); });
    observer.observe(wrapper.get('[data-testid="files-live"]').element, { childList: true, characterData: true, subtree: true });
    const spoken = (): string[] => said.splice(0).filter((text) => text !== '');
    const holds = async (...gone: string[]): Promise<void> => {
      vi.mocked(api.listFiles).mockImplementation(async (request) => ({ ok: true as const, entries: entriesOf(request.relativeDir).filter((entry) => !gone.includes(entry.name)) }));
      api.filesChanged({ projectKey: 'home', relativeDirs: [''] });
      await flushPromises();
    };
    await click(wrapper, 'a.txt');
    await click(wrapper, 'c.txt', { shiftKey: true });
    expect(spoken()).toEqual(['3 items selected']);
    await holds('c.txt');
    expect(spoken()).toEqual(['2 items selected']);
    // another entry went: the same count is not said again
    await holds('c.txt', 'd.txt');
    expect(spoken()).toEqual([]);
    await holds('a.txt', 'b.txt', 'c.txt');
    expect(selected(wrapper)).toEqual([]);
    expect(spoken()).toEqual(['Selection cleared']);
    // a click after that opens its row, whose own state says it is selected
    await click(wrapper, 'd.txt');
    expect(spoken()).toEqual([]);
    await holds();
    await click(wrapper, 'a.txt', { ctrlKey: true });
    expect(spoken()).toEqual(['2 items selected']);
    await click(wrapper, 'b.txt');
    expect(spoken()).toEqual(['1 item selected']);
    observer.disconnect();
  });

  it('opens no menu and keeps the selection on a right-click on the tree\'s scrollbar', async () => {
    const { wrapper, api } = await mountTree();
    await select(wrapper, 'a.txt', 'b.txt');
    await press(wrapper, tree(wrapper), { button: 2, clientX: 105 });
    await treeOf(wrapper).trigger('contextmenu', { clientX: 105, clientY: 10 });
    await flushPromises();
    expect(api.overlayRequests).toEqual([]);
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    expect(currentRow(wrapper)).toBe('b.txt');
    await treeOf(wrapper).trigger('contextmenu', { clientX: 50, clientY: 10 });
    await flushPromises();
    expect(menu(api)).toMatchObject({ label: 'Actions for Home' });
    expect(selected(wrapper)).toEqual([]);
  });

  it('leaves nothing selected and no row current when Reveal in Files shows the project folder itself', async () => {
    const { wrapper } = await mountTree();
    await select(wrapper, 'a.txt', 'b.txt');
    tree(wrapper).blur();
    await (wrapper.vm as unknown as { reveal: (file: { projectKey: string; relativePath: string }) => Promise<void> }).reveal({ projectKey: 'home', relativePath: '' });
    await flushPromises();
    expect(selected(wrapper)).toEqual([]);
    expect(currentRow(wrapper)).toBeUndefined();
    expect(document.activeElement).toBe(tree(wrapper));
  });

  it('selects the row Reveal in Files shows, and an entry a rename or a create made', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { ctrlKey: true });
    const reveal = (wrapper.vm as unknown as { reveal: (file: { projectKey: string; relativePath: string }) => Promise<void> }).reveal;
    await reveal({ projectKey: 'home', relativePath: 'src/x.ts' });
    await flushPromises();
    expect(selected(wrapper)).toEqual(['src/x.ts']);

    await click(wrapper, 'c.txt', { ctrlKey: true });
    vi.mocked(api.renameFile).mockResolvedValueOnce({ ok: true, relativePath: 'd.txt' });
    await startRename(wrapper, 'c.txt');
    await input(wrapper).setValue('e.txt');
    await input(wrapper).trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(selected(wrapper)).toEqual(['d.txt']);

    vi.mocked(api.createFile).mockResolvedValueOnce({ ok: true, relativePath: 'b.txt' });
    await pressRow(wrapper, 'a.txt');
    await wrapper.get('[data-testid="files-new-file"]').trigger('click');
    await flushPromises();
    await input(wrapper).setValue('new.txt');
    await input(wrapper).trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(selected(wrapper)).toEqual(['b.txt']);
  });

  it('renames the focused row only on F2', async () => {
    const { wrapper } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { ctrlKey: true });
    await key(wrapper, 'F2');
    expect(input(wrapper).element.value).toBe('b.txt');
    expect(wrapper.findAll('[data-testid="files-edit-input"]')).toHaveLength(1);
  });

  it('deletes the selection in display order with Delete on a selected row, without the rows inside a selected folder', async () => {
    const { wrapper, api } = await mountTree();
    await expandSrc(wrapper);
    await click(wrapper, 'c.txt');
    await click(wrapper, 'src/x.ts', { ctrlKey: true });
    await click(wrapper, 'src', { ctrlKey: true });
    await click(wrapper, 'a.txt', { ctrlKey: true });
    expect((await keydown(wrapper, 'Delete')).defaultPrevented).toBe(true);
    expect(deleted(api)).toEqual([['src', 'a.txt', 'c.txt']]);
    expect(vi.mocked(api.deleteFiles).mock.calls[0]![0].projectKey).toBe('home');
  });

  it('deletes only the focused row with Delete when it is outside the selection, and the selection stays', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { ctrlKey: true });
    await pressRow(wrapper, 'd.txt');
    await key(wrapper, 'Delete');
    expect(deleted(api)).toEqual([['d.txt']]);
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
    // a cancelled question reloads nothing
    vi.mocked(api.deleteFiles).mockResolvedValueOnce({ ok: false, reason: 'cancelled' });
    vi.mocked(api.listFiles).mockClear();
    await pressRow(wrapper, 'a.txt');
    await key(wrapper, 'Delete');
    expect(deleted(api).at(-1)).toEqual(['a.txt', 'b.txt']);
    expect(api.listFiles).not.toHaveBeenCalled();
  });

  // Listings answer only when the test lets them, each folder with what `left` holds; a folder not in it fails.
  function holdListings(api: FakeShellApi, left: Readonly<Record<string, readonly string[]>>): (dir: string) => Promise<void> {
    const answers = new Map<string, () => void>();
    vi.mocked(api.listFiles).mockImplementation(({ relativeDir }) => new Promise((resolve) => {
      answers.set(relativeDir, () => resolve(left[relativeDir] === undefined ? { ok: false, reason: 'failed' } : { ok: true, entries: entriesOf(relativeDir, left) }));
    }));
    return async (dir) => {
      answers.get(dir)!();
      await flushPromises();
    };
  }

  it.each([[['src', '']], [['', 'src']]])('after a delete in several folders, listed again in the order %j, the next row left is current and a next Delete takes it alone', async (order) => {
    const { wrapper, api } = await mountTree();
    await expandSrc(wrapper);
    await select(wrapper, 'b.txt', 'a.txt', 'src/x.ts');
    const answer = holdListings(api, { '': ['src/', 'c.txt', 'd.txt'], src: ['lib/'] });
    await key(wrapper, 'Delete');
    expect(deleted(api)).toEqual([['src/x.ts', 'a.txt', 'b.txt']]);
    for (const dir of order) await answer(dir);
    expect(currentRow(wrapper)).toBe('c.txt');
    expect(selected(wrapper)).toEqual([]);
    await key(wrapper, 'Delete');
    expect(deleted(api).at(-1)).toEqual(['c.txt']);
  });

  it.each([
    ['before', ['src', '']],
    ['after', ['']],
  ])('gives the place of a current row inside a deleted folder to the next row left, the folder\'s own listing failing %s its parent lists again', async (_when, order) => {
    const { wrapper, api } = await mountTree({ listings: { ...LISTINGS, '': ['docs/', 'src/', 'a.txt', 'b.txt', 'c.txt'] } });
    await expandSrc(wrapper);
    await click(wrapper, 'a.txt', { ctrlKey: true });
    await click(wrapper, 'src/x.ts', { ctrlKey: true });
    const answer = holdListings(api, { '': ['docs/', 'b.txt', 'c.txt'] });
    await key(wrapper, 'Delete');
    expect(deleted(api)).toEqual([['src', 'a.txt']]);
    // main's watch reports the folder's own change too
    api.filesChanged({ projectKey: 'home', relativeDirs: ['src'] });
    for (const dir of order) await answer(dir);
    expect(currentRow(wrapper)).toBe('b.txt');
    expect(selected(wrapper)).toEqual([]);
    await key(wrapper, 'Delete');
    expect(deleted(api).at(-1)).toEqual(['b.txt']);
  });

  it('gives the place of a folder that hides the current row to the next row left once the folder is deleted', async () => {
    const { wrapper, api } = await mountTree({ listings: { '': ['docs/', 'src/', 'a.txt'], src: ['x.ts'] } });
    await expandSrc(wrapper);
    await pressRow(wrapper, 'src/x.ts');
    await wrapper.get('[data-testid="files-collapse-all"]').trigger('click');
    expect(currentRow(wrapper)).toBe('src');
    const answer = holdListings(api, { '': ['docs/', 'a.txt'] });
    await key(wrapper, 'Delete');
    expect(deleted(api)).toEqual([['src']]);
    await answer('');
    expect(currentRow(wrapper)).toBe('a.txt');
  });

  it('keeps the entries a delete left selected, which a next Delete from one of them takes again', async () => {
    const { wrapper, api } = await mountTree();
    await select(wrapper, 'a.txt', 'c.txt', 'b.txt');
    vi.mocked(api.deleteFiles).mockResolvedValueOnce({ ok: false, reason: 'failed' });
    const answer = holdListings(api, { '': ['src/', 'a.txt', 'c.txt', 'd.txt'] });
    await key(wrapper, 'Delete');
    await answer('');
    expect(selected(wrapper)).toEqual(['a.txt', 'c.txt']);
    expect(currentRow(wrapper)).toBe('c.txt');
    await key(wrapper, 'Delete');
    expect(deleted(api).at(-1)).toEqual(['a.txt', 'c.txt']);
  });

  it('deletes with Cmd+Backspace on macOS, and Backspace deletes nothing elsewhere', async () => {
    const mac = await mountTree({ platform: 'darwin' });
    await click(mac.wrapper, 'a.txt');
    await click(mac.wrapper, 'b.txt', { metaKey: true });
    expect((await keydown(mac.wrapper, 'Backspace', { metaKey: true })).defaultPrevented).toBe(true);
    expect(deleted(mac.api)).toEqual([['a.txt', 'b.txt']]);
    await key(mac.wrapper, 'Backspace');
    expect(deleted(mac.api)).toHaveLength(1);

    const win = await mountTree();
    await click(win.wrapper, 'a.txt');
    await key(win.wrapper, 'Backspace', { ctrlKey: true });
    await key(win.wrapper, 'Backspace');
    expect(win.api.deleteFiles).not.toHaveBeenCalled();
  });

  // the menu of a right-click on `path` as ids and separators, answered with `itemId` when one is given
  async function menuOn(wrapper: VueWrapper, api: FakeShellApi, path: string, itemId?: string): Promise<string[]> {
    if (itemId !== undefined) api.answerNext({ kind: 'menu', itemId });
    await rightClick(wrapper, path);
    return menu(api)!.items.map((item) => (item.kind === 'item' ? item.id : '-'));
  }
  const itemOf = (api: FakeShellApi, id: string) => menu(api)?.items.find((item) => item.kind === 'item' && item.id === id);
  const CLIPBOARD = ['cut', 'copy', 'paste', '-'];
  const END = ['delete', '-', 'copyPath', 'copyRelativePath'];
  async function select(wrapper: VueWrapper, first: string, ...rest: string[]): Promise<void> {
    await click(wrapper, first);
    for (const path of rest) await click(wrapper, path, { ctrlKey: true });
  }

  it.each([
    ['files only', ['a.txt', 'c.txt', 'd.txt'], 'Mention 3 files in chat'],
    ['a folder and files', ['src', 'a.txt', 'b.txt'], 'Mention 2 files in chat'],
    ['a folder and one file', ['src', 'a.txt'], 'Mention 1 file in chat'],
    ['folders only', ['src', 'docs'], undefined],
  ])('offers for %s of a local project the actions on several entries, counting the files a mention takes and never Download', async (_what, paths, mention) => {
    const { wrapper, api } = await mountTree({ listings: { '': ['docs/', 'src/', 'a.txt', 'b.txt', 'c.txt', 'd.txt'] } });
    await select(wrapper, paths[0]!, ...paths.slice(1));
    expect(await menuOn(wrapper, api, paths[0]!)).toEqual([...(mention === undefined ? [] : ['mention', '-']), ...CLIPBOARD, ...END]);
    expect(itemOf(api, 'mention')).toEqual(mention === undefined ? undefined : { kind: 'item', id: 'mention', label: mention, icon: 'at-sign', shortcut: 'Drag' });
    expect(itemOf(api, 'copyPath')).toEqual({ kind: 'item', id: 'copyPath', label: 'Copy path', icon: 'copy' });
    expect(itemOf(api, 'copyRelativePath')).toEqual({ kind: 'item', id: 'copyRelativePath', label: 'Copy relative path', icon: 'copy' });
  });

  it('offers Download between Paste and Delete on a remote project, off while its host is offline or its server cannot copy files, and Delete Permanently without a trash', async () => {
    const remote = await mountTree({ remote: true, trash: false });
    await select(remote.wrapper, 'src', 'a.txt', 'b.txt');
    expect(await menuOn(remote.wrapper, remote.api, 'a.txt')).toEqual(['mention', '-', ...CLIPBOARD, 'download', '-', ...END]);
    expect(itemOf(remote.api, 'download')).toEqual({ kind: 'item', id: 'download', label: 'Download...', icon: 'download' });
    expect(itemOf(remote.api, 'delete')).toMatchObject({ label: 'Delete Permanently' });

    const offline = await mountTree({ remote: true, trash: false, offline: true });
    await select(offline.wrapper, 'a.txt', 'b.txt');
    await menuOn(offline.wrapper, offline.api, 'a.txt');
    expect(itemOf(offline.api, 'download')).toMatchObject({ disabled: true, disabledReason: 'Offline' });

    const old = await mountTree({ remote: true, trash: false, transfersUnsupportedOn: 'prod-1' });
    await select(old.wrapper, 'a.txt', 'b.txt');
    await menuOn(old.wrapper, old.api, 'a.txt');
    expect(itemOf(old.api, 'download')).toMatchObject({ disabled: true, disabledReason: 'Server too old' });
    expect(itemOf(old.api, 'paste')).toMatchObject({ disabled: true });
  });

  it('counts a folder being renamed as no file to mention', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt', { ctrlKey: true });
    await click(wrapper, 'src', { ctrlKey: true });
    await key(wrapper, 'F2');
    await menuOn(wrapper, api, 'a.txt', 'mention');
    expect(itemOf(api, 'mention')).toMatchObject({ label: 'Mention 1 file in chat' });
    expect(vi.mocked(api.mentionFiles).mock.calls).toEqual([[{ projectKey: 'home', relativePaths: ['a.txt'] }]]);
  });

  it('runs each pick once on every target in display order, and Mention on every selected file, one inside a selected folder included', async () => {
    const { wrapper, api } = await mountTree({ remote: true });
    // selected out of display order; src/x.ts goes with src for every pick but Mention
    await expandSrc(wrapper);
    await click(wrapper, 'c.txt', { ctrlKey: true });
    await click(wrapper, 'a.txt', { ctrlKey: true });
    await click(wrapper, 'src/x.ts', { ctrlKey: true });
    expect(selected(wrapper)).toEqual(['src', 'src/x.ts', 'a.txt', 'c.txt']);
    const targets = { projectKey: 'home', relativePaths: ['src', 'a.txt', 'c.txt'] };

    await menuOn(wrapper, api, 'c.txt', 'mention');
    expect(menu(api)).toMatchObject({ label: 'Actions for 3 items' });
    expect(itemOf(api, 'mention')).toMatchObject({ label: 'Mention 3 files in chat' });
    expect(vi.mocked(api.mentionFiles).mock.calls).toEqual([[{ projectKey: 'home', relativePaths: ['src/x.ts', 'a.txt', 'c.txt'] }]]);
    await menuOn(wrapper, api, 'c.txt', 'download');
    expect(vi.mocked(api.downloadFiles).mock.calls).toEqual([[targets]]);
    await menuOn(wrapper, api, 'c.txt', 'copyPath');
    await menuOn(wrapper, api, 'c.txt', 'copyRelativePath');
    expect(vi.mocked(api.copyFilePaths).mock.calls).toEqual([[targets, false], [targets, true]]);
    expect(api.deleteFiles).not.toHaveBeenCalled();
  });

  it('runs a pick of one row\'s own menu, outside the selection, on that row alone', async () => {
    const { wrapper, api } = await mountTree({ remote: true });
    await select(wrapper, 'a.txt', 'b.txt');
    for (const id of ['mention', 'download', 'copyPath', 'copyRelativePath']) await menuOn(wrapper, api, 'd.txt', id);
    const only = { projectKey: 'home', relativePaths: ['d.txt'] };
    expect(vi.mocked(api.mentionFiles).mock.calls).toEqual([[only]]);
    expect(vi.mocked(api.downloadFiles).mock.calls).toEqual([[only]]);
    expect(vi.mocked(api.copyFilePaths).mock.calls).toEqual([[only, false], [only, true]]);
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
  });

  it('opens one menu for several selected rows with their count and their folder', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'c.txt', { ctrlKey: true });
    await rightClick(wrapper, 'c.txt');
    expect(menu(api)).toMatchObject({ label: 'Actions for 2 items', caption: '2 items in Home' });
    expect(menu(api)?.items.filter((item) => item.kind === 'item' && (item.clipboard !== undefined || item.id === 'delete'))).toEqual([
      { kind: 'item', id: 'cut', label: 'Cut', icon: 'scissors', shortcut: 'Ctrl+X', clipboard: 'cut' },
      { kind: 'item', id: 'copy', label: 'Copy', icon: 'copy', shortcut: 'Ctrl+C', clipboard: 'copy' },
      { kind: 'item', id: 'paste', label: 'Paste', icon: 'clipboard-paste', shortcut: 'Ctrl+V', clipboard: 'paste' },
      { kind: 'item', id: 'delete', label: 'Delete', icon: 'trash-2', shortcut: 'Del', danger: true },
    ]);

    await expandSrc(wrapper);
    await click(wrapper, 'src/x.ts');
    await click(wrapper, 'src/lib', { ctrlKey: true });
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    await rightClick(wrapper, 'src/lib');
    expect(menu(api)).toMatchObject({ label: 'Actions for 2 items', caption: '2 items in src' });
    expect(deleted(api)).toEqual([['src/lib', 'src/x.ts']]);

    await click(wrapper, 'a.txt', { ctrlKey: true });
    await rightClick(wrapper, 'a.txt');
    expect(menu(api)).toMatchObject({ label: 'Actions for 3 items', caption: '3 items' });
  });

  it('opens the selection\'s menu, not the folder\'s own, for a folder and a file in it, which act as the folder alone but for the file\'s mention', async () => {
    const { wrapper, api } = await mountTree();
    // the click that expands src selects it
    await expandSrc(wrapper);
    await click(wrapper, 'src/x.ts', { ctrlKey: true });
    expect(selected(wrapper)).toEqual(['src', 'src/x.ts']);
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    await rightClick(wrapper, 'src/x.ts');
    expect(menu(api)).toMatchObject({ label: 'Actions for 1 item', caption: '1 item in Home' });
    expect(menu(api)?.items.map((item) => (item.kind === 'item' ? item.id : '-'))).toEqual(['mention', '-', ...CLIPBOARD, ...END]);
    expect(itemOf(api, 'mention')).toMatchObject({ label: 'Mention 1 file in chat' });
    expect(deleted(api)).toEqual([['src']]);
  });

  it('names Cmd+Backspace as Delete\'s key on macOS, in a row\'s own menu and in the selection\'s', async () => {
    const { wrapper, api } = await mountTree({ platform: 'darwin' });
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { metaKey: true });
    for (const path of ['c.txt', 'a.txt']) {
      await menuOn(wrapper, api, path);
      expect(itemOf(api, 'delete'), path).toEqual({ kind: 'item', id: 'delete', label: 'Delete', icon: 'trash-2', shortcut: '⌘⌫', danger: true });
    }
  });

  it('names Delete Permanently on a host without trash in the menu for several rows', async () => {
    const { wrapper, api } = await mountTree({ trash: false });
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { ctrlKey: true });
    await rightClick(wrapper, 'a.txt');
    expect(itemOf(api, 'delete')).toEqual({ kind: 'item', id: 'delete', label: 'Delete Permanently', icon: 'trash-2', shortcut: 'Del', danger: true });
  });

  it('opens the menu for several rows from the ContextMenu key and Shift+F10 on a selected row', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { ctrlKey: true });
    await pressRow(wrapper, 'a.txt');
    vi.spyOn(rowElement(wrapper, 'a.txt'), 'getBoundingClientRect').mockReturnValue(new DOMRect(4, 72, 90, 24));
    await key(wrapper, 'ContextMenu');
    expect(menu(api)?.label).toBe('Actions for 2 items');
    await key(wrapper, 'F10', { shiftKey: true });
    expect(api.overlayRequests).toHaveLength(2);
    // at the current row
    expect(menu(api)).toMatchObject({ label: 'Actions for 2 items', anchor: { x: 4, y: 72, width: 90, height: 24 } });
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
  });

  it('opens a row\'s own menu on a right-click outside the selection, which acts on that row, and the selection stays', async () => {
    const { wrapper, api } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { ctrlKey: true });
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    await rightClick(wrapper, 'd.txt');
    expect(menu(api)).toMatchObject({ label: 'Actions for d.txt', caption: 'd.txt' });
    expect(menu(api)?.items.flatMap((item) => (item.kind === 'item' ? [item.id] : []))).toEqual(expect.arrayContaining(['open', 'mention', 'cut', 'copy', 'paste', 'rename', 'delete', 'copyPath', 'copyRelativePath', 'reveal']));
    expect(deleted(api)).toEqual([['d.txt']]);
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
  });

  it('drags only the row under the pointer when it is outside the selection, and the selection stays', async () => {
    const { wrapper } = await mountTree();
    await click(wrapper, 'a.txt');
    await click(wrapper, 'b.txt', { ctrlKey: true });
    const transfer = dataTransfer([]);
    drag(rowElement(wrapper, 'd.txt'), 'dragstart', transfer);
    expect(transfer.set[FILES_ROW_DRAG_MIME]).toBe(ROW_PAYLOAD('d.txt'));
    expect(selected(wrapper)).toEqual(['a.txt', 'b.txt']);
  });

  it('tints selected rows with the accent while the tree has focus and neutral grey while it does not', async () => {
    const { wrapper } = await mountTree();
    await click(wrapper, 'a.txt');
    expect(tree(wrapper).classList).toContain('group/tree');
    const classes = row(wrapper, 'a.txt').classes();
    expect(classes).toEqual(expect.arrayContaining(['bg-[color-mix(in_srgb,var(--d-muted)_16%,transparent)]', 'group-focus-within/tree:bg-(--d-accent-soft)']));
    expect(classes.filter((name) => name.startsWith('hover:'))).toEqual([]);
    expect(row(wrapper, 'b.txt').classes()).toContain('hover:bg-(--d-hover)');
  });

  it('tints a selected folder as the drop target while files are over it, and draws the ring of the current row beside either tint', async () => {
    const { wrapper } = await mountTree();
    const tints = (): string[] => row(wrapper, 'src').classes().filter((name) => name.includes('bg-'));
    await click(wrapper, 'src');
    expect(tints()).toEqual(['bg-[color-mix(in_srgb,var(--d-muted)_16%,transparent)]', 'group-focus-within/tree:bg-(--d-accent-soft)']);
    drag(rowElement(wrapper, 'src'), 'dragover', dataTransfer(['Files']));
    await nextTick();
    expect(tints()).toEqual(['bg-(--d-accent-soft)']);
    expect(row(wrapper, 'src').classes()).toContain('group-focus-visible/tree:outline');
  });

  it('describes the keys in the tree\'s help text: Ctrl+Space and Delete, or Cmd+Shift+Enter and Cmd+Backspace on macOS', async () => {
    // two mounted apps may draw the same useId, so the description is looked up inside each
    const help = (wrapper: VueWrapper): string => wrapper.get(`#${CSS.escape(tree(wrapper).getAttribute('aria-describedby')!)}`).text();
    const win = await mountTree();
    expect(help(win.wrapper)).toContain('Ctrl+Space adds the focused row to the selection or takes it out');
    expect(help(win.wrapper)).toContain('Ctrl+A selects every row');
    expect(help(win.wrapper)).toContain('F2 renames, Delete deletes the selection');
    const mac = await mountTree({ platform: 'darwin' });
    expect(help(mac.wrapper)).toContain('Cmd+Shift+Enter adds the focused row to the selection or takes it out');
    expect(help(mac.wrapper)).toContain('Cmd+A selects every row');
    expect(help(mac.wrapper)).toContain('F2 renames, Cmd+Backspace deletes the selection');
    expect(help(mac.wrapper)).toContain('Cmd+X, Cmd+C and Cmd+V cut, copy and paste');
  });

  it('says the count in Greek with its plural form', async () => {
    shellI18n.global.locale.value = 'el';
    const { wrapper } = await mountTree();
    await click(wrapper, 'a.txt');
    await key(wrapper, 'ArrowDown', { shiftKey: true });
    expect(live(wrapper)).toBe('Επιλέχθηκαν 2 στοιχεία');
    await key(wrapper, 'Escape');
    expect(live(wrapper)).toBe('Η επιλογή καταργήθηκε');
  });

  describe('cut, copy, paste and drag of the selection', () => {
    const chip = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="files-drag-image"]')!;
    const accentAt = (): boolean => [...chip().querySelectorAll('span')].some((span) => span.textContent === '@' && span.classList.contains('text-(--d-accent-text)'));
    const clipboardCalls = (api: FakeShellApi) => vi.mocked(api.setFilesClipboard).mock.calls.map(([request]) => request);

    it('puts every target in the Files clipboard on Ctrl+X and Ctrl+C on a selected row, and only the row on an unselected one', async () => {
      const { wrapper, api } = await mountTree();
      await expandSrc(wrapper);
      await click(wrapper, 'c.txt');
      await click(wrapper, 'src/x.ts', { ctrlKey: true });
      await click(wrapper, 'a.txt', { ctrlKey: true });
      expect(clipboard(tree(wrapper), 'cut').defaultPrevented).toBe(true);
      await pressRow(wrapper, 'd.txt');
      expect(clipboard(tree(wrapper), 'copy').defaultPrevented).toBe(true);
      // a selected folder holds a selected file: the folder alone goes
      await click(wrapper, 'src', { ctrlKey: true });
      await pressRow(wrapper, 'c.txt');
      clipboard(tree(wrapper), 'copy');
      expect(clipboardCalls(api)).toEqual([
        { op: 'cut', refs: { projectKey: 'home', relativePaths: ['src/x.ts', 'a.txt', 'c.txt'] } },
        { op: 'copy', refs: { projectKey: 'home', relativePaths: ['d.txt'] } },
        { op: 'copy', refs: { projectKey: 'home', relativePaths: ['src', 'a.txt', 'c.txt'] } },
      ]);
      expect(selected(wrapper)).toEqual(['src', 'src/x.ts', 'a.txt', 'c.txt']);
    });

    it('pastes into the folder of the focused row when several rows are selected', async () => {
      const { wrapper, api } = await mountTree();
      await expandSrc(wrapper);
      await click(wrapper, 'a.txt');
      await click(wrapper, 'src/x.ts', { ctrlKey: true });
      clipboard(tree(wrapper), 'paste');
      await pressRow(wrapper, 'src/lib');
      clipboard(tree(wrapper), 'paste');
      await flushPromises();
      expect(vi.mocked(api.pasteFiles).mock.calls).toEqual([[{ toDir: { projectKey: 'home', relativePath: 'src' } }], [{ toDir: { projectKey: 'home', relativePath: 'src/lib' } }]]);
    });

    // The menu of a right-click, or the project folder's for '', left open while `shown` becomes the active file, which Files reveals.
    async function openMenuThenReveal(wrapper: VueWrapper, api: FakeShellApi, path: string, shown: string): Promise<(answer: OverlayAnswer) => Promise<void>> {
      const answer = holdMenu(api);
      if (path === '') {
        await press(wrapper, tree(wrapper), { button: 2 });
        await treeOf(wrapper).trigger('contextmenu', { clientX: 10, clientY: 10 });
      } else await rightClick(wrapper, path);
      await showTabs(api, shown);
      expect(currentRow(wrapper)).toBe(shown);
      return answer;
    }

    // Main sends the pick's clipboard event and the menu's answer on separate channels.
    it.each([true, false])('takes for a Cut, Copy or Paste pick what its menu opened on, not the row current by then (the event before the answer: %s)', async (eventFirst) => {
      const { wrapper, api } = await mountEditing();
      await expandSrc(wrapper);
      const pick = async (path: string, itemId: 'cut' | 'copy' | 'paste', shown: string, files: File[] = []): Promise<void> => {
        const answer = await openMenuThenReveal(wrapper, api, path, shown);
        if (!eventFirst) await answer({ kind: 'menu', itemId });
        expect(clipboard(tree(wrapper), itemId, files).defaultPrevented).toBe(true);
        if (eventFirst) await answer({ kind: 'menu', itemId });
        await flushPromises();
      };
      await click(wrapper, 'a.txt', { ctrlKey: true });
      await click(wrapper, 'b.txt', { ctrlKey: true });
      await pick('b.txt', 'cut', 'd.txt');
      await pick('c.txt', 'copy', 'src/x.ts');
      expect(clipboardCalls(api)).toEqual([
        { op: 'cut', refs: { projectKey: 'home', relativePaths: ['src', 'a.txt', 'b.txt'] } },
        { op: 'copy', refs: { projectKey: 'home', relativePaths: ['c.txt'] } },
      ]);
      await pick('src', 'paste', 'd.txt');
      await pick('', 'paste', 'src/x.ts');
      expect(vi.mocked(api.pasteFiles).mock.calls).toEqual([[{ toDir: { projectKey: 'home', relativePath: 'src' } }], [{ toDir: { projectKey: 'home', relativePath: '' } }]]);
      vi.mocked(api.pathsForFiles).mockReturnValueOnce(['C:\\Users\\me\\report.pdf']);
      await pick('src/lib', 'paste', 'd.txt', [new File(['x'], 'report.pdf')]);
      expect(api.copyFilesIn).toHaveBeenCalledExactlyOnceWith({ projectKey: 'home', relativeDir: 'src/lib', paths: ['C:\\Users\\me\\report.pdf'], withoutPath: 0, origin: 'paste' });
    });

    it.each<[string, (wrapper: VueWrapper, answer: (answer: OverlayAnswer) => Promise<void>) => Promise<void>]>([
      ['its menu closed without a pick', (_wrapper, answer) => answer({ kind: 'dismissed' })],
      ['another item was picked', (_wrapper, answer) => answer({ kind: 'menu', itemId: 'copyPath' })],
      ['the pick\'s event ran before the answer', async (wrapper, answer) => { clipboard(tree(wrapper), 'copy'); await answer({ kind: 'menu', itemId: 'copy' }); }],
      ['the pick\'s event ran after the answer', async (wrapper, answer) => { await answer({ kind: 'menu', itemId: 'copy' }); clipboard(tree(wrapper), 'copy'); }],
      // the pick's event goes to the page's focused element, which another part of the page can be by then
      ['a key in the tree followed a pick whose event it never got', async (wrapper, answer) => { await answer({ kind: 'menu', itemId: 'copy' }); await key(wrapper, 'Control'); }],
      ['a press in the tree followed a pick whose event it never got', async (wrapper, answer) => { await answer({ kind: 'menu', itemId: 'copy' }); await pressRow(wrapper, 'd.txt'); }],
    ])('acts on the current row again once %s', async (_when, end) => {
      const { wrapper, api } = await mountEditing();
      const answer = await openMenuThenReveal(wrapper, api, 'a.txt', 'd.txt');
      await end(wrapper, answer);
      vi.mocked(api.setFilesClipboard).mockClear();
      clipboard(tree(wrapper), 'cut');
      expect(clipboardCalls(api)).toEqual([{ op: 'cut', refs: { projectKey: 'home', relativePaths: ['d.txt'] } }]);
    });

    it('dims exactly the rows of the window\'s cut, in this project only', async () => {
      const { wrapper, api } = await mountTree();
      await expandSrc(wrapper);
      const dimmed = (): string[] => wrapper.findAll('[data-cut]').map((each) => each.attributes('data-tree-path')!);
      api.filesClipboardChanged({ cut: { projectKey: 'home', relativePaths: ['src', 'a.txt', 'c.txt'] } });
      await flushPromises();
      expect(dimmed()).toEqual(['src', 'a.txt', 'c.txt']);
      api.filesClipboardChanged({ cut: { projectKey: 'other', relativePaths: ['a.txt'] } });
      await flushPromises();
      expect(dimmed()).toEqual([]);
      api.filesClipboardChanged({});
      await flushPromises();
      expect(dimmed()).toEqual([]);
    });

    it('drags every target as Files rows and every selected file as a chat mention, one inside a selected folder included, in display order', async () => {
      const { wrapper } = await mountTree();
      await expandSrc(wrapper);
      await click(wrapper, 'c.txt', { ctrlKey: true });
      await click(wrapper, 'src/x.ts', { ctrlKey: true });
      await click(wrapper, 'a.txt', { ctrlKey: true });
      const transfer = dataTransfer([]);
      expect(drag(rowElement(wrapper, 'c.txt'), 'dragstart', transfer).defaultPrevented).toBe(false);
      expect(transfer.set).toEqual({ [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('src', 'a.txt', 'c.txt'), [FILE_DRAG_MIME]: ROW_PAYLOAD('src/x.ts', 'a.txt', 'c.txt') });
      expect(transfer.effectAllowed).toBe('copyMove');
    });

    it('names the files of a drag of a folder and files in it, and counts only the folders dragged', async () => {
      const { wrapper } = await mountTree();
      await expandSrc(wrapper);
      const dragged = async (): Promise<string> => {
        drag(rowElement(wrapper, 'src'), 'dragstart', dataTransfer([]));
        await nextTick();
        drag(rowElement(wrapper, 'src'), 'dragend', dataTransfer([]));
        return chip().textContent!.trim();
      };
      await click(wrapper, 'src/x.ts', { ctrlKey: true });
      expect(await dragged()).toBe('@1 file · 1 folder');
      await click(wrapper, 'a.txt', { ctrlKey: true });
      // src/lib goes with src
      await click(wrapper, 'src/lib', { ctrlKey: true });
      expect(selected(wrapper)).toEqual(['src', 'src/lib', 'src/x.ts', 'a.txt']);
      expect(await dragged()).toBe('@2 files · 1 folder');
      expect(accentAt()).toBe(true);
    });

    it('offers the chat nothing for a drag with more files inside its folder than a mention takes, and still drags the folder', async () => {
      const { wrapper } = await mountTree({ listings: { '': ['src/'], src: Array.from({ length: 10_001 }, (_, index) => `f${index}.txt`) } });
      await expandSrc(wrapper);
      await key(wrapper, 'a', { code: 'KeyA', ctrlKey: true });
      const transfer = dataTransfer([]);
      expect(drag(rowElement(wrapper, 'src'), 'dragstart', transfer).defaultPrevented).toBe(false);
      await nextTick();
      expect(transfer.set).toEqual({ [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('src') });
      expect(accentAt()).toBe(false);
    });

    it('sets no chat mention payload when only folders are dragged', async () => {
      const { wrapper } = await mountTree({ listings: { '': ['docs/', 'src/', 'a.txt'] } });
      await click(wrapper, 'docs', { ctrlKey: true });
      await click(wrapper, 'src', { ctrlKey: true });
      const transfer = dataTransfer([]);
      drag(rowElement(wrapper, 'src'), 'dragstart', transfer);
      expect(transfer.set).toEqual({ [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('docs', 'src') });
    });

    it('names what is dragged on the drag image, with an accent @ whenever a file is among the targets', async () => {
      const { wrapper } = await mountTree({ listings: { '': ['docs/', 'src/', 'a.txt', 'b.txt', 'c.txt'] } });
      const dragged = async (path: string): Promise<{ text: string; at: boolean }> => {
        const transfer = dataTransfer([]);
        drag(rowElement(wrapper, path), 'dragstart', transfer);
        await nextTick();
        expect(transfer.setDragImage).toHaveBeenCalledWith(chip(), expect.any(Number), expect.any(Number));
        drag(rowElement(wrapper, path), 'dragend', dataTransfer([]));
        return { text: chip().textContent!.trim(), at: accentAt() };
      };
      expect(await dragged('a.txt')).toEqual({ text: '@a.txt', at: true });
      expect(await dragged('docs')).toEqual({ text: 'docs', at: false });
      await click(wrapper, 'a.txt', { ctrlKey: true });
      await click(wrapper, 'b.txt', { ctrlKey: true });
      await click(wrapper, 'c.txt', { ctrlKey: true });
      expect(await dragged('b.txt')).toEqual({ text: '@3 files', at: true });
      await click(wrapper, 'src', { ctrlKey: true });
      expect(await dragged('b.txt')).toEqual({ text: '@3 files · 1 folder', at: true });
      await click(wrapper, 'docs');
      await click(wrapper, 'src', { ctrlKey: true });
      expect(await dragged('src')).toEqual({ text: '2 folders', at: false });
      await click(wrapper, 'a.txt');
      await click(wrapper, 'src', { ctrlKey: true });
      expect(await dragged('a.txt')).toEqual({ text: '@1 file · 1 folder', at: true });

      shellI18n.global.locale.value = 'el';
      await click(wrapper, 'b.txt', { ctrlKey: true });
      expect(await dragged('a.txt')).toEqual({ text: '@2 αρχεία · 1 φάκελος', at: true });
      await click(wrapper, 'docs');
      await click(wrapper, 'src', { ctrlKey: true });
      expect(await dragged('src')).toEqual({ text: '2 φάκελοι', at: false });
      await click(wrapper, 'a.txt');
      await click(wrapper, 'b.txt', { ctrlKey: true });
      expect(await dragged('a.txt')).toEqual({ text: '@2 αρχεία', at: true });
    });

    it('cancels a drag of more rows than one drop takes, and says why', async () => {
      const names = Array.from({ length: 10_001 }, (_, index) => `f${String(index).padStart(5, '0')}.txt`);
      const { wrapper, api } = await mountTree({ listings: { '': names } });
      await click(wrapper, 'f00000.txt');
      await key(wrapper, 'a', { code: 'KeyA', ctrlKey: true });
      const transfer = dataTransfer([]);
      expect(drag(rowElement(wrapper, 'f00000.txt'), 'dragstart', transfer).defaultPrevented).toBe(true);
      expect(transfer.set).toEqual({});
      expect(transfer.setDragImage).not.toHaveBeenCalled();
      await flushPromises();
      const notice = '10,001 items are too many to drag at once. Drag up to 10,000.';
      expect(wrapper.get('[data-testid="files-drop-hint"]').text()).toBe(notice);
      expect(wrapper.get('[data-testid="files-drop-hint"]').attributes('data-action')).toBe('refused');
      expect(live(wrapper)).toBe(notice);
      // the cancelled drag vouches for no drop
      const forged = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: JSON.stringify({ projectKey: 'home', relativePaths: names.slice(0, 2) }) });
      expect(drag(rowElement(wrapper, 'f00000.txt'), 'dragover', forged).defaultPrevented).toBe(false);
      drag(rowElement(wrapper, 'f00000.txt'), 'drop', forged);
      await flushPromises();
      expect(api.dropFilesRow).not.toHaveBeenCalled();
      // the next press in the tree puts the notice away
      await key(wrapper, 'ArrowDown');
      expect(wrapper.find('[data-testid="files-drop-hint"]').exists()).toBe(false);
    });

    it('puts that notice away once files from the OS are over the tree, whose own hint shows, and once the tree loses focus', async () => {
      const { wrapper } = await mountTree({ listings: { '': Array.from({ length: 10_001 }, (_, index) => `f${index}.txt`) } });
      const hint = () => wrapper.find('[data-testid="files-drop-hint"]');
      await click(wrapper, 'f0.txt');
      await key(wrapper, 'a', { code: 'KeyA', ctrlKey: true });
      const refuse = async (): Promise<void> => {
        drag(rowElement(wrapper, 'f0.txt'), 'dragstart', dataTransfer([]));
        await nextTick();
        expect(hint().attributes('data-action')).toBe('refused');
      };
      await refuse();
      drag(tree(wrapper), 'dragover', dataTransfer(['Files']));
      await nextTick();
      expect(hint().text()).toBe('Copy to Home');
      expect(hint().attributes('data-action')).toBe('copy');
      drag(tree(wrapper), 'dragleave', dataTransfer(['Files']));
      await nextTick();
      expect(hint().exists()).toBe(false);

      await refuse();
      treeOf(wrapper).element.blur();
      await nextTick();
      expect(hint().exists()).toBe(false);
    });

    it('drops the selection as one request whose payload is exactly the live drag', async () => {
      const { wrapper, api } = await mountTree();
      await expandSrc(wrapper);
      await click(wrapper, 'a.txt');
      await click(wrapper, 'c.txt', { ctrlKey: true });
      for (const ctrlKey of [false, true]) {
        drag(rowElement(wrapper, 'c.txt'), 'dragstart', dataTransfer([]));
        const transfer = dataTransfer([FILES_ROW_DRAG_MIME, FILE_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('a.txt', 'c.txt') });
        expect(drag(rowElement(wrapper, 'src/lib'), 'dragover', transfer, { ctrlKey }).defaultPrevented).toBe(true);
        expect(drag(rowElement(wrapper, 'src/lib'), 'drop', transfer, { ctrlKey }).defaultPrevented).toBe(true);
        await flushPromises();
        expect(api.dropFilesRow).toHaveBeenLastCalledWith({ from: { projectKey: 'home', relativePaths: ['a.txt', 'c.txt'] }, toDir: { projectKey: 'home', relativePath: 'src/lib' }, copy: ctrlKey });
      }
      expect(api.dropFilesRow).toHaveBeenCalledTimes(2);
    });

    it('refuses a row drop whose payload differs from the live drag in any way', async () => {
      const { wrapper, api } = await mountTree();
      await expandSrc(wrapper);
      await click(wrapper, 'a.txt');
      await click(wrapper, 'c.txt', { ctrlKey: true });
      const payloads = [
        ROW_PAYLOAD('c.txt', 'a.txt'),
        ROW_PAYLOAD('a.txt'),
        ROW_PAYLOAD('a.txt', 'c.txt', 'd.txt'),
        ROW_PAYLOAD('a.txt', 'a.txt', 'c.txt'),
        JSON.stringify({ projectKey: 'other', relativePaths: ['a.txt', 'c.txt'] }),
        JSON.stringify({ projectKey: 'home', relativePaths: ['a.txt', 'c.txt'], copy: true }),
        JSON.stringify({ projectKey: 'home', relativePaths: ['a.txt', '../c.txt'] }),
        JSON.stringify([{ projectKey: 'home', relativePaths: ['a.txt', 'c.txt'] }]),
      ];
      for (const payload of payloads) {
        drag(rowElement(wrapper, 'c.txt'), 'dragstart', dataTransfer([]));
        const transfer = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: payload });
        drag(rowElement(wrapper, 'src'), 'dragover', transfer);
        expect(drag(rowElement(wrapper, 'src'), 'drop', transfer).defaultPrevented, payload).toBe(false);
      }
      await flushPromises();
      expect(api.dropFilesRow).not.toHaveBeenCalled();
    });

    it('takes no drop of the selection into a folder inside one of it, nor a move whose every row is already in the folder', async () => {
      const { wrapper, api } = await mountTree();
      await expandSrc(wrapper);
      await click(wrapper, 'a.txt', { ctrlKey: true });
      expect(selected(wrapper)).toEqual(['src', 'a.txt']);
      drag(rowElement(wrapper, 'a.txt'), 'dragstart', dataTransfer([]));
      const transfer = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('src', 'a.txt') });
      for (const ctrlKey of [false, true]) {
        expect(drag(rowElement(wrapper, 'src/lib'), 'dragover', transfer, { ctrlKey }).defaultPrevented).toBe(false);
        expect(drag(rowElement(wrapper, 'src'), 'dragover', transfer, { ctrlKey }).defaultPrevented).toBe(false);
      }
      // both are in the project folder already: a move there does nothing, a copy makes copies beside them
      expect(drag(rowElement(wrapper, 'b.txt'), 'dragover', transfer).defaultPrevented).toBe(false);
      expect(drag(rowElement(wrapper, 'b.txt'), 'dragover', transfer, { ctrlKey: true }).defaultPrevented).toBe(true);
      drag(rowElement(wrapper, 'a.txt'), 'dragend', dataTransfer([]));

      // one row elsewhere is enough for a move; main skips the rows already there
      await click(wrapper, 'src/x.ts');
      await click(wrapper, 'b.txt', { ctrlKey: true });
      drag(rowElement(wrapper, 'b.txt'), 'dragstart', dataTransfer([]));
      const some = dataTransfer([FILES_ROW_DRAG_MIME], { [FILES_ROW_DRAG_MIME]: ROW_PAYLOAD('src/x.ts', 'b.txt') });
      expect(drag(rowElement(wrapper, 'd.txt'), 'dragover', some).defaultPrevented).toBe(true);
      drag(rowElement(wrapper, 'd.txt'), 'drop', some);
      await flushPromises();
      expect(api.dropFilesRow).toHaveBeenCalledWith({ from: { projectKey: 'home', relativePaths: ['src/x.ts', 'b.txt'] }, toDir: { projectKey: 'home', relativePath: '' }, copy: false });
    });
  });
});
