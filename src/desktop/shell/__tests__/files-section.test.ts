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
import type { FileEntry, FilesListResult, FilesViewState, ShellEditorTab, ShownFolder } from '../../preload/shell-channels';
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
// A button pressed on a row or on the tree's empty space; the browser's own default action then focuses the tree.
async function press(wrapper: VueWrapper, target: Element): Promise<void> {
  // happy-dom lays nothing out, and a press past the tree's client width is one on its scrollbar
  Object.defineProperty(treeOf(wrapper).element, 'clientWidth', { configurable: true, get: () => 100 });
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  treeOf(wrapper).element.focus();
  await nextTick();
}
const pressRow = (wrapper: VueWrapper, path: string): Promise<void> => press(wrapper, row(wrapper, path).element);
async function key(wrapper: VueWrapper, name: string, init: KeyboardEventInit = {}): Promise<void> {
  expect(document.activeElement).toBe(treeOf(wrapper).element);
  await treeOf(wrapper).trigger('keydown', { key: name, ...init });
  await flushPromises();
}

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
const ROW_PAYLOAD = (relativePath: string) => JSON.stringify({ projectKey: 'home', relativePath });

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
      expect(api.dropFilesRow).toHaveBeenLastCalledWith({ from: { projectKey: 'home', relativePath: 'notes.txt' }, toDir: { projectKey: 'home', relativePath: 'src' }, copy: ctrlKey });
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
    expect(api.dropFilesRow).toHaveBeenCalledWith({ from: { projectKey: 'home', relativePath: 'notes.txt' }, toDir: { projectKey: 'home', relativePath: 'src' }, copy: false });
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
    for (const payload of ['', '{"projectKey":"home","relativePath":"../x"}', '{"projectKey":"home"}', 'notes.txt', ROW_PAYLOAD('todo.md'), JSON.stringify({ projectKey: 'other', relativePath: 'notes.txt' })]) {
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
      [{ op: 'cut', ref: { projectKey: 'home', relativePath: 'notes.txt' } }],
      [{ op: 'copy', ref: { projectKey: 'home', relativePath: 'src' } }],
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

    api.filesClipboardChanged({ cut: { projectKey: 'home', relativePath: 'notes.txt' } });
    await wrapper.vm.$nextTick();
    expect(row(wrapper, 'notes.txt').attributes('data-cut')).toBeDefined();
    expect(row(wrapper, 'todo.md').attributes('data-cut')).toBeUndefined();
    // another project's cut dims nothing here
    api.filesClipboardChanged({ cut: { projectKey: 'other', relativePath: 'notes.txt' } });
    await wrapper.vm.$nextTick();
    expect(row(wrapper, 'notes.txt').attributes('data-cut')).toBeUndefined();

    api.filesClipboardChanged({ cut: { projectKey: 'home', relativePath: 'notes.txt' } });
    await key(wrapper, 'Escape');
    expect(api.clearFilesClipboard).toHaveBeenCalledOnce();
    api.filesClipboardChanged({});
    await wrapper.vm.$nextTick();
    expect(row(wrapper, 'notes.txt').attributes('data-cut')).toBeUndefined();
  });
});

describe('Files transfer menu items', () => {
  const itemsOf = async (wrapper: VueWrapper, api: FakeShellApi, path: string | null) => {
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
    expect(remote.api.downloadFile).toHaveBeenCalledWith({ projectKey: 'home', relativePath: 'src' });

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
    expect(vi.mocked(api.deleteFile).mock.calls).toEqual([[{ projectKey: 'home', relativePath: 'src/app.ts' }]]);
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
    expect(selected).toContain('bg-(--d-accent-soft)');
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
    expect(api.deleteFile).not.toHaveBeenCalled();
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
    expect(api.deleteFile).toHaveBeenCalledExactlyOnceWith({ projectKey: 'a', relativePath: 'a.txt' });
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
    expect(api.deleteFile).toHaveBeenCalledExactlyOnceWith({ projectKey: 'a', relativePath: 'src' });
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
    const { wrapper, api } = await mountRoots(trees);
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
