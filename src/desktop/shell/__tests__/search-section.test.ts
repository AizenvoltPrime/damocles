// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { SearchViewState, ShellViewState } from '../../preload/shell-channels';
import SearchSection from '../search/SearchSection.vue';
import { DEFAULT_SEARCH_VIEW } from '../search/search-store';
import { shellI18n } from '../i18n';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { FakeResizeObserver, fakeShellApi, SEARCH_SETTINGS, STATE, type FakeShellApi } from './fakes';

// Main owns each project's Search state; the view applies it when the project or main's revision of it changes, and saves
// one project's state with the revision it applied.

// ms past the view's 400 ms save delay
const SAVED_MS = 450;
const NO_HISTORY: SearchViewState['history'] = { query: [], replace: [], include: [], exclude: [] };

const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
});

const part = (key: string, revision: number, state: Partial<SearchViewState>): NonNullable<ShellViewState['search']> => ({ key, revision, state: { ...DEFAULT_SEARCH_VIEW, ...state } });

async function mountSearch(saved: ShellViewState['search']): Promise<{ wrapper: VueWrapper; api: FakeShellApi }> {
  const api = fakeShellApi([]);
  const wrapper = mount(SearchSection, {
    props: { api, projectKey: saved?.key, projectName: 'alpha', platform: 'win32', collapsed: false, settings: { ...SEARCH_SETTINGS, searchOnType: false }, shortcuts: STATE.shortcuts, saved },
    global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: createEditorStore(api) } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, api };
}

const query = (wrapper: VueWrapper) => wrapper.get<HTMLTextAreaElement | HTMLInputElement>('[data-testid="search-query"]');
const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, SAVED_MS));
  await flushPromises();
};

describe('Mention and Copy path of a result', () => {
  it.each([
    ['folder', 'src', false],
    ['file', 'src/a.ts', true],
    ['match', 'src/a.ts', true],
  ])('names the %s\'s one path as the project\'s only entry, and offers a folder no mention', async (kind, path, mentions) => {
    const { wrapper, api } = await mountSearch(part('p1', 0, { viewMode: 'tree' }));
    await query(wrapper).setValue('alpha');
    await query(wrapper).trigger('keydown', { key: 'Enter' });
    await flushPromises();
    const { searchId } = vi.mocked(api.startSearch).mock.lastCall![0];
    const match = { id: 1, range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 6 }, preview: { text: 'alpha', matchStart: 0, matchEnd: 5 } };
    api.searchResults({ searchId, matchCase: false, files: [{ kind: 'file', relativePath: 'src/a.ts', matches: [match] }] });
    await flushPromises();
    const result = wrapper.get<HTMLElement>(`[data-row-kind="${kind}"]`);
    // main answers only with an item the menu holds
    const pick = async (itemId: string): Promise<void> => {
      vi.mocked(api.requestOverlay).mockImplementationOnce(async (request) => (request.kind === 'menu' && request.items.some((item) => item.kind === 'item' && item.id === itemId) ? { kind: 'menu', itemId } : { kind: 'dismissed' }));
      await result.trigger('contextmenu', { clientX: 10, clientY: 10 });
      await flushPromises();
    };
    const only = { projectKey: 'p1', relativePaths: [path] };
    await pick('mention');
    expect(vi.mocked(api.mentionFiles).mock.calls).toEqual(mentions ? [[only]] : []);
    await pick('copyPath');
    await pick('copyRelativePath');
    await result.trigger('keydown', { key: 'c', code: 'KeyC', shiftKey: true, altKey: true });
    await flushPromises();
    expect(vi.mocked(api.copyFilePaths).mock.calls).toEqual([[only, false], [only, true], [only, false]]);
  });
});

describe('Search\'s saved state', () => {
  it('applies main\'s state when the project changes, never on another push, and saves each project under its own key and revision', async () => {
    const { wrapper, api } = await mountSearch(part('p1', 2, { pattern: 'alpha' }));
    expect(query(wrapper).element.value).toBe('alpha');
    await query(wrapper).setValue('typed');
    // a push carrying the state from before the edit, under the same revision, changes nothing
    await wrapper.setProps({ saved: part('p1', 2, { pattern: 'alpha' }) });
    expect(query(wrapper).element.value).toBe('typed');

    // another project: the edit still waiting goes to its own project first
    await wrapper.setProps({ projectKey: 'p2', saved: part('p2', 7, { pattern: 'beta' }) });
    expect(vi.mocked(api.saveViewState).mock.calls.map(([save]) => save)).toEqual([expect.objectContaining({ kind: 'search', key: 'p1', revision: 2, state: expect.objectContaining({ pattern: 'typed' }) })]);
    expect(query(wrapper).element.value).toBe('beta');
    await settle();
    // the state it applied is not saved back
    expect(api.saveViewState).toHaveBeenCalledTimes(1);
    await query(wrapper).setValue('beta2');
    await settle();
    expect(vi.mocked(api.saveViewState).mock.lastCall![0]).toMatchObject({ kind: 'search', key: 'p2', revision: 7, state: { pattern: 'beta2' } });
  });

  it('keeps the view across another folder of the same project', async () => {
    const { wrapper, api } = await mountSearch(part('p1', 0, { pattern: 'alpha' }));
    await query(wrapper).setValue('typed');
    await wrapper.setProps({ projectKey: 'p1\0w1' });
    expect(query(wrapper).element.value).toBe('typed');
    expect(vi.mocked(api.saveViewState).mock.lastCall![0]).toMatchObject({ kind: 'search', key: 'p1', revision: 0, state: { pattern: 'typed' } });
  });

  it('Clear Search History: a new revision empties the shown histories at once, saves nothing back, and the next save carries it', async () => {
    const { wrapper, api } = await mountSearch(part('p1', 0, { pattern: 'alpha', history: { ...NO_HISTORY, query: ['old'] } }));
    expect(query(wrapper).attributes('placeholder')).toBe('Search (⇅ for history)');
    await wrapper.setProps({ saved: part('p1', 1, { pattern: 'alpha', history: NO_HISTORY }) });
    expect(query(wrapper).attributes('placeholder')).toBe('Search');
    await settle();
    expect(api.saveViewState).not.toHaveBeenCalled();
    await query(wrapper).setValue('next');
    await settle();
    expect(vi.mocked(api.saveViewState).mock.lastCall![0]).toMatchObject({ kind: 'search', key: 'p1', revision: 1, state: { pattern: 'next', history: NO_HISTORY } });
  });

  it('Clear Search History with no state saved under the project: the new revision still empties the shown histories', async () => {
    const { wrapper, api } = await mountSearch(part('p1', 0, { pattern: 'alpha', history: { ...NO_HISTORY, query: ['old'] } }));
    await wrapper.setProps({ saved: { key: 'p1', revision: 1, state: null } });
    expect(query(wrapper).attributes('placeholder')).toBe('Search');
    expect(query(wrapper).element.value).toBe('alpha');
    await query(wrapper).setValue('next');
    await settle();
    expect(vi.mocked(api.saveViewState).mock.calls.map(([save]) => save)).toEqual([expect.objectContaining({ kind: 'search', key: 'p1', revision: 1, state: expect.objectContaining({ pattern: 'next', history: NO_HISTORY }) })]);
  });
});
