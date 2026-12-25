// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, triggerRef } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { OverlayMenuItem, OverlayRequest } from '../../preload/overlay-channels';
import type { ScmArtifactsResult, ScmChange, ScmRepoSnapshot, ScmStashArtifact, ScmView } from '../../preload/scm-channels';
import type { RepoAccountsView } from '../../../shared/forge/bindings';
import { shellI18n } from '../i18n';
import { createScmStore, SCM_STORE, type ScmStore } from '../scm/scm-store';
import { CHAT_LIST_STORE, createChatListStore } from '../chat-list-store';
import { COMMIT_VARIANTS } from '../scm/scm-menus';
import ScmSection from '../scm/ScmSection.vue';
import Sidebar from '../components/Sidebar.vue';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { DEFAULT_DOCK_LAYOUT, TOOL_IDS, type ShellDockLayout, type ShellState } from '../../preload/shell-channels';
import { hideTool } from '../../preload/sidebar-dock';
import { FILE_DRAG_MIME } from '@shared/file-drag';
import { FakeResizeObserver, fakeScmApi, fakeShellApi, NO_CLONE, PAGE_PROVIDE, SCM_SETTINGS, STATE, type FakeScmApi, type FakeShellApi } from './fakes';

const change = (path: string, status: ScmChange['status'] = 'MODIFIED'): ScmChange => ({ path, status, letter: 'M', tone: 'modified', strike: false });

const snapshot = (repoId: string, groups: Partial<ScmRepoSnapshot['groups']>): ScmRepoSnapshot => ({
  repoId,
  projectKey: 'p1',
  head: { type: 'branch', name: 'main' },
  commit: { hash: `${repoId}-head`, subject: 'Initial commit' },
  operation: null,
  groups: { merge: [], index: [], workingTree: [], untracked: [], ...groups },
  tooManyChanges: false,
  busy: false,
  upstream: null,
  remotes: [],
  running: null,
  lastRemote: null,
  revision: 0,
});

const view = (repoIds: readonly string[], selected: string): ScmView => ({
  projectKey: 'p1',
  state: 'ready',
  repos: repoIds.map((repoId) => ({ repoId, label: repoId, displayPath: repoId, kind: 'nested' as const, root: `/w/alpha/${repoId}` })),
  selectedRepoId: selected,
  closedCount: 0,
  unsafePaths: [],
  parentCount: 0,
});

const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
});

interface Mounted {
  readonly wrapper: VueWrapper;
  readonly scm: FakeScmApi;
  readonly shell: FakeShellApi;
  readonly store: ScmStore;
}

// setup: runs on the fake before the section mounts and makes its first reads
async function mountSection(snapshots: readonly ScmRepoSnapshot[], viewMode: 'list' | 'tree' = 'list', repoIds: readonly string[] = ['r1'], setup?: (scm: FakeScmApi) => void): Promise<Mounted> {
  const scm = fakeScmApi({ views: [view(repoIds, repoIds[0]!)], snapshots, decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE });
  setup?.(scm);
  const shell = fakeShellApi();
  const store = createScmStore(scm);
  await store.start();
  const wrapper = mount(ScmSection, {
    props: { api: shell, projectKey: 'p1', projectName: 'alpha', platform: 'win32', viewMode, sortKey: 'path', collapsed: false },
    global: { plugins: [shellI18n], provide: { [SCM_STORE]: store } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, scm, shell, store };
}

const tree = (wrapper: VueWrapper) => wrapper.get('[data-testid="scm-tree"]');
const body = (wrapper: VueWrapper) => wrapper.get('[data-testid="scm-body"]');
const focusedKey = (): string | null | undefined => document.activeElement?.getAttribute('data-row-key');

async function press(key: string, init: KeyboardEventInit = {}): Promise<void> {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  await flushPromises();
}

async function focusRow(wrapper: VueWrapper, key: string): Promise<void> {
  (wrapper.get(`[data-row-key="${key}"]`).element as HTMLElement).focus();
  await flushPromises();
}

const lastMenu = (shell: FakeShellApi): Extract<OverlayRequest, { kind: 'menu' }> => {
  const request = shell.overlayRequests.at(-1);
  if (request?.kind !== 'menu') throw new Error('no menu was asked for');
  return request;
};
const submenu = (items: readonly OverlayMenuItem[], id: string): readonly OverlayMenuItem[] => {
  const found = items.find((item) => item.kind === 'submenu' && item.id === id);
  return found?.kind === 'submenu' ? found.items : [];
};

describe('the Source control tree', () => {
  const nested = snapshot('r1', { index: [change('src/b/c.ts', 'INDEX_MODIFIED'), change('src/a.ts', 'INDEX_MODIFIED')], workingTree: [change('x.ts')] });

  it('moves with the arrow keys, Home and End, and folds a folder with Left and unfolds it with Right', async () => {
    const { wrapper } = await mountSection([nested], 'tree');
    await focusRow(wrapper, 'group:index');
    await press('ArrowDown');
    expect(focusedKey()).toBe('folder:index:src');
    await press('ArrowLeft');
    expect(wrapper.find('[data-row-key="index:src/a.ts"]').exists()).toBe(false);
    expect(focusedKey()).toBe('folder:index:src');
    await press('ArrowRight');
    expect(wrapper.find('[data-row-key="index:src/a.ts"]').exists()).toBe(true);
    await press('ArrowRight');
    expect(focusedKey()).toBe('folder:index:src/b');
    await press('ArrowDown');
    expect(focusedKey()).toBe('index:src/b/c.ts');
    await press('ArrowLeft');
    expect(focusedKey()).toBe('folder:index:src/b');
    await press('End');
    expect(focusedKey()).toBe('stashes:note');
    await press('Home');
    expect(focusedKey()).toBe('group:index');
  });

  it('drags a change as a one-path list of its project-relative path, the payload a Files row drag carries', async () => {
    const { wrapper } = await mountSection([nested], 'list');
    const set: Record<string, string> = {};
    const start = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(start, 'dataTransfer', { value: { setData: (type: string, value: string) => void (set[type] = value), effectAllowed: 'uninitialized' } });
    wrapper.get('[data-row-key="workingTree:x.ts"]').element.dispatchEvent(start);
    expect(start.defaultPrevented).toBe(false);
    expect(set).toEqual({ [FILE_DRAG_MIME]: JSON.stringify({ projectKey: 'p1', relativePaths: ['r1/x.ts'] }) });
  });

  it("says each row's position among its siblings, which a virtualized tree must", async () => {
    const { wrapper } = await mountSection([nested], 'tree');
    const at = (key: string) => wrapper.get(`[data-row-key="${key}"]`).attributes();
    expect(at('group:index')).toMatchObject({ 'aria-level': '1', 'aria-posinset': '1', 'aria-setsize': '3' });
    expect(at('group:workingTree')).toMatchObject({ 'aria-posinset': '2', 'aria-setsize': '3' });
    expect(at('group:stashes')).toMatchObject({ 'aria-level': '1', 'aria-posinset': '3', 'aria-setsize': '3' });
    expect(at('folder:index:src')).toMatchObject({ 'aria-posinset': '1', 'aria-setsize': '1' });
    expect(at('folder:index:src/b')).toMatchObject({ 'aria-level': '3', 'aria-posinset': '1', 'aria-setsize': '2' });
    expect(at('index:src/a.ts')).toMatchObject({ 'aria-posinset': '2', 'aria-setsize': '2' });
    expect(at('index:src/a.ts')['aria-label']).toBe('a.ts, Index Modified, src/a.ts');
  });

  it('names a row and the repository picker with the escaped text they show', async () => {
    const { wrapper, shell } = await mountSection([snapshot('r1', { workingTree: [change('evil\u202Etxt.exe')] }), snapshot('r2', {})], 'list', ['r1', 'r2']);
    expect(wrapper.get('[data-testid="scm-change"]').attributes('aria-label')).toBe('evil\\u{202E}txt.exe, Modified, evil\\u{202E}txt.exe');
    await wrapper.get('[data-testid="scm-repo-picker"]').trigger('click');
    await flushPromises();
    const repos = lastMenu(shell).items.flatMap((item) => (item.kind === 'item' && item.id.startsWith('repo:') ? [item] : []));
    expect(repos.map((item) => [item.id, item.checked, item.radio])).toEqual([['repo:r1', true, true], ['repo:r2', false, true]]);
  });

  it("opens a row's menu with Shift+F10 and runs the action it answers on that row's paths", async () => {
    const { wrapper, scm, shell } = await mountSection([nested], 'tree');
    await focusRow(wrapper, 'workingTree:x.ts');
    shell.answerNext({ kind: 'menu', itemId: 'stage' });
    await press('F10', { shiftKey: true });
    expect(lastMenu(shell)).toMatchObject({ label: 'Actions for x.ts', caption: 'x.ts' });
    expect(scm.run).toHaveBeenLastCalledWith({ op: 'stage', repoId: 'r1', paths: ['x.ts'] });

    await focusRow(wrapper, 'folder:index:src');
    shell.answerNext({ kind: 'menu', itemId: 'unstage' });
    await press('ContextMenu');
    expect(lastMenu(shell).items.map((item) => (item.kind === 'item' ? item.id : item.kind))).toEqual(['unstage']);
    expect(scm.run).toHaveBeenLastCalledWith({ op: 'unstage', repoId: 'r1', paths: ['src/b/c.ts', 'src/a.ts'] });
  });

  it('keeps keyboard focus in the tree when the focused row scrolls out of the rendered window', async () => {
    const many = snapshot('r1', { workingTree: Array.from({ length: 80 }, (_, index) => change(`f${String(index).padStart(2, '0')}.ts`)) });
    const { wrapper } = await mountSection([many]);
    const container = tree(wrapper).element as HTMLElement;
    const scroller = body(wrapper).element as HTMLElement;
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 200 });
    scroller.dispatchEvent(new Event('scroll'));
    await flushPromises();
    await focusRow(wrapper, 'workingTree:f00.ts');
    expect(focusedKey()).toBe('workingTree:f00.ts');
    scroller.scrollTop = 1500;
    scroller.dispatchEvent(new Event('scroll'));
    await flushPromises();
    expect(wrapper.find('[data-row-key="workingTree:f00.ts"]').exists()).toBe(false);
    expect(document.activeElement).toBe(container);
    await press('End');
    expect(scroller.scrollTop).toBeGreaterThan(1500);
    expect(focusedKey()).toBe('stashes:note');
  });

  it('fades a row\'s inline actions in as hover or focus reveals them, and keeps a selected row\'s still', async () => {
    const { wrapper } = await mountSection([snapshot('r1', { workingTree: [change('a.ts'), change('b.ts')] })], 'list', ['r1'], (fake) => {
      vi.mocked(fake.artifacts).mockResolvedValue({ ok: true, artifacts: { group: 'stashes', rows: [{ index: 0, hash: 'a'.repeat(40), description: 'WIP', branch: null, date: Date.now() }] } });
    });
    const actionsOf = (key: string) => wrapper.get(`[data-row-key="${key}"] [data-testid="scm-row-stage"]`).element.parentElement!.classList;
    await wrapper.get('[data-row-key="workingTree:a.ts"]').trigger('click');
    expect(actionsOf('workingTree:a.ts').contains('d-actions-in')).toBe(false);
    expect(actionsOf('workingTree:b.ts').contains('d-actions-in')).toBe(true);
    expect(wrapper.get('[data-testid="scm-stash-apply"]').element.parentElement!.classList.contains('d-actions-in')).toBe(true);
  });

  it('gives a change row one background class per state, so a selected row keeps its tint under the pointer', async () => {
    const { wrapper } = await mountSection([snapshot('r1', { workingTree: [change('a.ts'), change('b.ts')] })], 'list', ['r1']);
    await wrapper.get('[data-row-key="workingTree:a.ts"]').trigger('click');
    const grounds = (key: string): string[] => wrapper.get(`[data-row-key="${key}"]`).classes().filter((name) => /(^|:)bg-/.test(name));
    expect(grounds('workingTree:a.ts')).toEqual(['bg-(--d-accent-soft)']);
    expect(grounds('workingTree:b.ts')).toEqual(['hover:bg-(--d-hover)']);
  });

  it('restarts the list fade on each repository switch, across a reflow', async () => {
    const { wrapper, scm } = await mountSection([snapshot('r1', { workingTree: [change('a.ts')] }), snapshot('r2', { workingTree: [change('b.ts')] })], 'list', ['r1', 'r2']);
    const list = tree(wrapper).element.firstElementChild as HTMLElement;
    const seen: boolean[] = [];
    Object.defineProperty(list, 'offsetWidth', { configurable: true, get: () => (seen.push(list.classList.contains('d-fade-in')), 0) });
    scm.pushView(view(['r1', 'r2'], 'r2'));
    await flushPromises();
    expect(seen).toEqual([false]);
    expect(list.classList.contains('d-fade-in')).toBe(true);
  });
});

describe('Source control commits', () => {
  it("commits a palette command's repository with that repository's draft, before main's view names it", async () => {
    const { scm, store } = await mountSection([snapshot('r1', { index: [change('a.ts', 'INDEX_MODIFIED')] }), snapshot('r2', { index: [change('b.ts', 'INDEX_MODIFIED')] })], 'list', ['r1', 'r2']);
    store.setDraft('r1', 'For one');
    store.setDraft('r2', 'For two');
    scm.command({ command: 'commit', repoId: 'r2', variant: COMMIT_VARIANTS.commitSigned });
    await flushPromises();
    expect(scm.select).toHaveBeenCalledWith({ projectKey: 'p1', repoId: 'r2' });
    expect(scm.commit).toHaveBeenCalledTimes(1);
    expect(scm.commit).toHaveBeenCalledWith({ repoId: 'r2', message: 'For two', variant: COMMIT_VARIANTS.commitSigned });
  });

  it('amends with every commit action in amend mode, labels each as the amend it runs, and hides the redundant one', async () => {
    const { wrapper, scm, shell, store } = await mountSection([snapshot('r1', { index: [change('a.ts', 'INDEX_MODIFIED')] })]);
    store.setAmending('r1', '');
    store.setDraft('r1', 'Reworded');
    await flushPromises();
    expect(wrapper.get('[data-testid="scm-title-commit"]').attributes('aria-label')).toBe('Commit (Amend) (Ctrl+Enter)');

    shell.answerNext({ kind: 'menu', itemId: 'commitSigned' });
    await wrapper.get('[data-testid="scm-more-actions"]').trigger('click');
    await flushPromises();
    const commit = submenu(lastMenu(shell).items, 'submenu:commit').flatMap((item) => (item.kind === 'item' ? [[item.id, item.label]] : []));
    expect(commit).toContainEqual(['commit', 'Commit (Amend)']);
    expect(commit).toContainEqual(['commitStagedSigned', 'Commit Staged (Amend, Signed Off)']);
    expect(commit.map(([id]) => id)).not.toContain('commitAmend');
    expect(scm.commit).toHaveBeenLastCalledWith({ repoId: 'r1', message: 'Reworded', variant: { ...COMMIT_VARIANTS.commitSigned, amend: true } });
    // the commit's reply emptied the box and left amend mode
    expect(store.draftOf('r1')).toBe('');
    expect(store.amendingIn('r1')).toBe(false);

    store.setAmending('r1', '');
    store.setDraft('r1', 'Reworded');
    await flushPromises();
    scm.command({ command: 'commit', repoId: 'r1', variant: COMMIT_VARIANTS.commitAll });
    await flushPromises();
    expect(scm.commit).toHaveBeenLastCalledWith({ repoId: 'r1', message: 'Reworded', variant: COMMIT_VARIANTS.commitAllAmend });
  });

  it('reports the selected repository\'s amend mode to main on each change: entering, Escape, a repository switch, a commit and an operation', async () => {
    const { wrapper, scm, store } = await mountSection([snapshot('r1', { index: [change('a.ts', 'INDEX_MODIFIED')] }), snapshot('r2', {})], 'list', ['r1', 'r2']);
    const reports = () => vi.mocked(scm.reportAmend).mock.calls.map(([report]) => `${report.repoId}:${report.amending}`);
    expect(reports()).toEqual(['r1:false']);

    store.setAmending('r1', 'Draft');
    await flushPromises();
    await wrapper.get('[data-testid="scm-commit-message"]').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(reports()).toEqual(['r1:false', 'r1:true', 'r1:false']);

    store.setAmending('r1', '');
    await flushPromises();
    scm.pushView(view(['r1', 'r2'], 'r2'));
    await flushPromises();
    scm.pushView(view(['r1', 'r2'], 'r1'));
    await flushPromises();
    expect(reports().slice(3)).toEqual(['r1:true', 'r2:false', 'r1:true']);

    store.applyCommitted('r1', '', undefined);
    await flushPromises();
    store.setAmending('r1', '');
    await flushPromises();
    scm.pushSnapshot({ ...snapshot('r1', {}), operation: 'merge' });
    await flushPromises();
    expect(reports().slice(6)).toEqual(['r1:false', 'r1:true', 'r1:false']);
  });

  it('offers Sort by only in list view, each view and sort a radio choice', async () => {
    for (const viewMode of ['list', 'tree'] as const) {
      const { wrapper, shell } = await mountSection([snapshot('r1', { workingTree: [change('a.ts')] })], viewMode);
      await wrapper.get('[data-testid="scm-more-actions"]').trigger('click');
      await flushPromises();
      const items = submenu(lastMenu(shell).items, 'submenu:viewSort').flatMap((item) => (item.kind === 'item' ? [item] : []));
      expect(items.map((item) => item.id)).toEqual(viewMode === 'list' ? ['viewAsTree', 'viewAsList', 'sortByName', 'sortByPath', 'sortByStatus'] : ['viewAsTree', 'viewAsList']);
      expect(items.every((item) => item.radio === true)).toBe(true);
    }
  });
});

describe('the state card', () => {
  const absent = (presence: 'missing' | 'unavailable'): ScmView => ({ ...view([], ''), state: 'absent', presence, selectedRepoId: null });

  async function mountView(shown: ScmView): Promise<Mounted> {
    const scm = fakeScmApi({ views: [shown], snapshots: [], decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE });
    const shell = fakeShellApi();
    const store = createScmStore(scm);
    await store.start();
    const wrapper = mount(ScmSection, {
      props: { api: shell, projectKey: 'p1', projectName: 'alpha', platform: 'win32', viewMode: 'list', sortKey: 'path', collapsed: false },
      global: { plugins: [shellI18n], provide: { [SCM_STORE]: store } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    return { wrapper, scm, shell, store };
  }

  it('says a missing project folder is not there and offers neither Initialize Repository nor Clone, until the folder is back', async () => {
    const { wrapper, scm } = await mountView(absent('missing'));
    const card = wrapper.get('[data-testid="scm-state"]');
    expect(card.attributes('data-state')).toBe('absent');
    expect(card.text()).toBe('Folder not found. It may have been moved, renamed or deleted. Source control shows its repositories again once the folder is back.');
    expect(wrapper.find('[data-testid="scm-state-action"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="scm-state-secondary"]').exists()).toBe(false);

    scm.pushView({ ...view([], ''), state: 'noRepository', selectedRepoId: null });
    await flushPromises();
    expect(wrapper.get('[data-testid="scm-state"]').attributes('data-state')).toBe('noRepository');
    expect(wrapper.get('[data-testid="scm-state-action"]').text()).toBe('Initialize Repository');
    expect(wrapper.get('[data-testid="scm-state-secondary"]').text()).toBe('Clone Repository');
  });

  it("says an unavailable project folder's drive, share or distro did not answer, in the shell's language", async () => {
    const { wrapper } = await mountView(absent('unavailable'));
    expect(wrapper.get('[data-testid="scm-state"]').text()).toBe('Not available. Its drive, network share or WSL distro is not connected or did not answer. Source control shows its repositories again once it is back.');
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(wrapper.get('[data-testid="scm-state"]').text()).toMatch(/^Μη διαθέσιμο\. /);
    expect(wrapper.find('[data-testid="scm-state-action"]').exists()).toBe(false);
  });
});

describe('the Stashes group', () => {
  const stash = (index: number, hash: string): ScmStashArtifact => ({ index, hash, description: `WIP ${hash.slice(0, 2)}`, branch: 'main', date: Date.now() - 60_000 });
  const listed = (rows: readonly ScmStashArtifact[]): ScmArtifactsResult => ({ ok: true, artifacts: { group: 'stashes', rows } });
  const HASH_A = 'a'.repeat(40);
  const HASH_B = 'b'.repeat(40);
  const HASH_C = 'c'.repeat(40);
  const shownStashes = (wrapper: VueWrapper): string[] => wrapper.findAll('[data-testid="scm-stash-description"]').map((each) => each.text());

  it("shows the selected repository's stashes when the read for the one left behind answers last", async () => {
    const answers = new Map<string, (result: ScmArtifactsResult) => void>();
    const { wrapper, scm } = await mountSection([snapshot('r1', {}), snapshot('r2', {})], 'list', ['r1', 'r2'], (fake) => {
      vi.mocked(fake.artifacts).mockImplementation((request) => new Promise((resolve) => answers.set(request.repoId, resolve)));
    });
    scm.pushView(view(['r1', 'r2'], 'r2'));
    await flushPromises();
    answers.get('r2')!(listed([stash(0, HASH_B)]));
    await flushPromises();
    answers.get('r1')!(listed([stash(0, HASH_A)]));
    await flushPromises();
    expect(shownStashes(wrapper)).toEqual(['WIP bb']);
  });

  it("drops no stash row in for another repository's first read, only for a stash that arrives live", async () => {
    const { wrapper, scm } = await mountSection([snapshot('r1', {}), snapshot('r2', {})], 'list', ['r1', 'r2'], (fake) => {
      vi.mocked(fake.artifacts).mockImplementation(async (request) => listed(request.repoId === 'r1' ? [stash(0, HASH_A)] : [stash(0, HASH_B), stash(1, HASH_C)]));
    });
    scm.pushView(view(['r1', 'r2'], 'r2'));
    await flushPromises();
    expect(shownStashes(wrapper)).toEqual(['WIP bb', 'WIP cc']);
    expect(wrapper.findAll('[data-testid="scm-stash"]').filter((row) => row.classes().includes('d-row-drop'))).toHaveLength(0);
  });

  it('never carries a live read that no rows update showed into the next one', async () => {
    const { wrapper, scm, store } = await mountSection([snapshot('r1', { workingTree: [change('a.ts')] })], 'list', ['r1'], (fake) => {
      vi.mocked(fake.artifacts).mockResolvedValue(listed([stash(0, HASH_A)]));
    });
    const shown = store.snapshots.value.get('r1')!;
    store.snapshots.value.delete('r1');
    triggerRef(store.snapshots);
    await flushPromises();
    vi.mocked(scm.artifacts).mockResolvedValue(listed([stash(0, HASH_B), stash(1, HASH_A)]));
    scm.artifactsChanged({ repoId: 'r1', groups: ['stashes'] });
    await flushPromises();
    scm.pushSnapshot(shown);
    await flushPromises();
    expect(shownStashes(wrapper)).toEqual(['WIP bb', 'WIP aa']);
    expect(wrapper.findAll('[data-testid="scm-stash"]').filter((row) => row.classes().includes('d-row-drop'))).toHaveLength(0);
  });

  it('fades the stash rows in on an expand, as the change groups do', async () => {
    const { wrapper } = await mountSection([snapshot('r1', {})], 'list', ['r1'], (fake) => {
      vi.mocked(fake.artifacts).mockResolvedValue(listed([stash(0, HASH_A), stash(1, HASH_B)]));
    });
    const group = () => wrapper.get('[data-testid="scm-group"][data-group="stashes"]');
    await group().trigger('click');
    expect(wrapper.find('[data-testid="scm-stash"]').exists()).toBe(false);
    // the collapse arms the list, so the rows it removes leave rather than vanish
    expect(wrapper.findComponent({ name: 'TransitionGroup' }).props('name')).toBe('t-row');
    await group().trigger('click');
    await nextTick();
    expect(wrapper.findAll('[data-testid="scm-stash"]').map((row) => row.classes().includes('d-fade-in'))).toEqual([true, true]);
  });

  it('bumps the count again, across a reflow, when a second stash arrives while the first bump plays', async () => {
    const { wrapper, scm } = await mountSection([snapshot('r1', {})], 'list', ['r1'], (fake) => {
      vi.mocked(fake.artifacts).mockResolvedValue(listed([stash(0, HASH_A)]));
    });
    const count = wrapper.get('[data-group="stashes"] .tabular-nums').element as HTMLElement;
    const seen: boolean[] = [];
    Object.defineProperty(count, 'offsetWidth', { configurable: true, get: () => (seen.push(count.classList.contains('d-count-bump')), 0) });
    for (const rows of [[stash(0, HASH_B), stash(1, HASH_A)], [stash(0, HASH_C), stash(1, HASH_B), stash(2, HASH_A)]]) {
      vi.mocked(scm.artifacts).mockResolvedValue(listed(rows));
      scm.artifactsChanged({ repoId: 'r1', groups: ['stashes'] });
      await flushPromises();
    }
    expect(seen).toEqual([false, false]);
    expect(count.classList.contains('d-count-bump')).toBe(true);
  });

  it('expands and collapses with Right and Left, steps into its rows, opens a stash with Enter, and goes back up with Left', async () => {
    const { wrapper, scm } = await mountSection([snapshot('r1', {})], 'list', ['r1'], (fake) => {
      vi.mocked(fake.artifacts).mockResolvedValue(listed([stash(0, HASH_A), stash(1, HASH_B)]));
    });
    const stashKey = (hash: string): string => `stash:${hash}`;
    await focusRow(wrapper, 'group:stashes');
    await press('ArrowLeft');
    expect(wrapper.find('[data-testid="scm-stash"]').exists()).toBe(false);
    expect(wrapper.get('[data-row-key="group:stashes"]').attributes('aria-expanded')).toBe('false');
    expect(focusedKey()).toBe('group:stashes');
    await press('ArrowRight');
    expect(wrapper.findAll('[data-testid="scm-stash"]')).toHaveLength(2);
    expect(focusedKey()).toBe('group:stashes');
    await press('ArrowRight');
    expect(focusedKey()).toBe(stashKey(HASH_A));
    await press('ArrowDown');
    expect(focusedKey()).toBe(stashKey(HASH_B));
    await press('Enter');
    expect(scm.run).toHaveBeenLastCalledWith({ op: 'viewStash', repoId: 'r1', target: { index: 1, hash: HASH_B } });
    // Right on a row with nothing under it does nothing
    await press('ArrowRight');
    expect(focusedKey()).toBe(stashKey(HASH_B));
    await press('ArrowLeft');
    expect(focusedKey()).toBe('group:stashes');
  });
});

describe('Source control in the tools dock', () => {
  it('stops CI polling when its Changes tab is hidden', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    const scm = fakeScmApi({ views: [view(['r1'], 'r1')], snapshots: [snapshot('r1', {})], decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE });
    const shell = fakeShellApi();
    const store = createScmStore(scm);
    await store.start();
    const dock: ShellDockLayout = { ...DEFAULT_DOCK_LAYOUT, open: 'scm' };
    const shown: ShellState = { ...STATE, layout: { ...STATE.layout, dock } };
    const wrapper = mount(Sidebar, {
      props: { api: shell, state: shown },
      global: { plugins: [shellI18n], provide: { ...PAGE_PROVIDE, [EDITOR_STORE]: createEditorStore(shell), [SCM_STORE]: store, [CHAT_LIST_STORE as symbol]: createChatListStore(shell) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    expect(shell.forge.ciWatch).toHaveBeenLastCalledWith('r1', true);

    const hidden: ShellState = { ...shown, layout: { ...shown.layout, dock: hideTool(dock, 'scm', new Set(TOOL_IDS)) }, layoutRevision: shown.layoutRevision + 1 };
    await wrapper.setProps({ state: hidden });
    await flushPromises();
    expect(shell.forge.ciWatch).toHaveBeenLastCalledWith('r1', false);
  });
});

describe('the account chip in Source control', () => {
  const ACCOUNT = { id: 'gitlab.com|1', login: 'alexios-s', needsSignIn: false };
  const accountsView = (checkFailed = false): RepoAccountsView => ({
    projectKey: 'p1',
    project: 'alpha',
    servers: [{ serverId: 'gitlab.com', server: 'gitlab.com', kind: 'gitlab', remotes: ['origin'], isPush: true, repoPath: 'alexios-s/alpha', state: 'choose', accounts: [ACCOUNT], ...(checkFailed ? { checkFailed } : {}) }],
  });
  const status = (wrapper: VueWrapper): string => wrapper.get('[data-testid="forge-account-status"]').text();

  it('waits for the chip\'s first read before Choose Account decides between its menu and Accounts settings', async () => {
    const { scm, shell } = await mountSection([snapshot('r1', {})]);
    let answer: (view: RepoAccountsView) => void = () => undefined;
    vi.mocked(shell.forge.repoAccounts).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    shell.forge.changed({});
    await flushPromises();
    scm.command({ command: 'chooseAccount', repoId: 'r1' });
    await flushPromises();
    expect(shell.forge.openAccounts).not.toHaveBeenCalled();
    expect(shell.overlayRequests).toHaveLength(0);
    answer(accountsView());
    await flushPromises();
    expect(shell.forge.openAccounts).not.toHaveBeenCalled();
    expect(shell.overlayRequests.map((request) => request.kind === 'menu' && request.label)).toEqual(['Accounts for alpha']);
  });

  it('announces an ask-once choice of Git\'s own credentials, and nothing for an account it cannot name', async () => {
    const { wrapper, shell } = await mountSection([snapshot('r1', {})]);
    shell.forge.views.set('r1', accountsView());
    shell.forge.changed({ projectKeys: ['p1'], chosen: { projectKey: 'p1', serverId: 'gitlab.com', accountId: 'gitlab.com|9', operation: 'push' } });
    await flushPromises();
    expect(status(wrapper)).toBe('');
    shell.forge.changed({ projectKeys: ['p1'], chosen: { projectKey: 'p1', serverId: 'gitlab.com', accountId: null, operation: 'push' } });
    await flushPromises();
    expect(status(wrapper)).toBe("alpha now uses Git's own credentials on gitlab.com. Pushing…");
    shell.forge.changed({ projectKeys: ['p1'], chosen: { projectKey: 'p1', serverId: 'gitlab.com', accountId: ACCOUNT.id, operation: 'push' } });
    await flushPromises();
    expect(status(wrapper)).toBe('alpha now uses alexios-s on gitlab.com. Pushing…');
  });

  it('shows a check that could not reach the server as a status, not an alert', async () => {
    const { wrapper, shell } = await mountSection([snapshot('r1', {})]);
    shell.forge.views.set('r1', accountsView(true));
    shell.forge.changed({});
    await flushPromises();
    const notice = wrapper.get('[data-testid="forge-check-failed"]');
    expect(notice.attributes('role')).toBe('status');
    expect(notice.text()).toContain('Damocles could not reach gitlab.com to check which of your accounts can push here.');
  });

  // a keyboard user reads every word, so none is cut or kept only in a hover title
  it('wraps could not reach onto more lines, whole and with no hover-only title, and Try again checks again', async () => {
    const { wrapper, shell } = await mountSection([snapshot('r1', {})]);
    shell.forge.views.set('r1', accountsView(true));
    shell.forge.changed({});
    await flushPromises();
    const text = wrapper.get('[data-testid="forge-check-failed-text"]');
    expect(text.classes()).not.toContain('truncate');
    expect(text.classes().some((name) => name.startsWith('line-clamp'))).toBe(false);
    expect(text.classes()).toContain('wrap-break-word');
    expect(text.attributes('title')).toBeUndefined();
    expect(text.text()).toBe('Damocles could not reach gitlab.com to check which of your accounts can push here.');
    const retry = wrapper.get('[data-testid="forge-check-failed"] button');
    expect(retry.classes()).toContain('shrink-0');
    expect(retry.text()).toBe('Try again');
    await retry.trigger('click');
    await flushPromises();
    expect(shell.forge.repoAccounts).toHaveBeenLastCalledWith('r1', true);
  });

  it('puts CI right after the branch and the account after a separator at the end of the branch row, not in the header', async () => {
    const { wrapper, shell } = await mountSection([{ ...snapshot('r1', {}), remotes: ['origin'] }]);
    shell.forge.views.set('r1', accountsView());
    shell.forge.ci.set('r1', { status: 'ready', pipeline: { serverId: 'gitlab.com', serverName: 'gitlab.com', kind: 'gitlab', id: 7, number: 42, state: 'running', jobsDone: 3, jobsTotal: 5, failedCount: 0, canRetry: false, canCancel: true, jobs: [] } });
    shell.forge.changed({});
    shell.forge.ciChanged({ repoId: 'r1', status: shell.forge.ci.get('r1')! });
    await flushPromises();
    const row = wrapper.get('[data-testid="scm-branch-row"]');
    const order = [...row.element.querySelectorAll('[data-testid]')]
      .map((element) => element.getAttribute('data-testid'))
      .filter((id) => ['scm-branch', 'forge-ci-chip', 'scm-sync', 'forge-account-separator', 'forge-account-chip'].includes(id!));
    expect(order).toEqual(['scm-branch', 'forge-ci-chip', 'scm-sync', 'forge-account-separator', 'forge-account-chip']);
    expect(wrapper.find('[data-testid="forge-account-chip"]').element.closest('[data-testid="scm-branch-row"]')).not.toBeNull();
    // the CI chip's name keeps the repository on its server
    expect(row.get('[data-testid="forge-ci-chip"]').attributes('aria-label')).toBe('Pipeline #42 running, 3 of 5 jobs done, alexios-s/alpha');
    expect(row.get('[data-testid="forge-account"]').classes()).toContain('shrink-0');
  });

  it('folds the branch row by its own width and the sidebar\'s: Publish below 18rem, local below 14rem, the CI count below 12rem', async () => {
    const { wrapper, shell } = await mountSection([{ ...snapshot('r1', {}), remotes: ['origin'] }]);
    shell.forge.ci.set('r1', { status: 'ready', pipeline: { serverId: 'gitlab.com', serverName: 'gitlab.com', kind: 'gitlab', id: 7, number: 42, state: 'failed', jobsDone: 5, jobsTotal: 5, failedCount: 2, canRetry: true, canCancel: false, jobs: [] } });
    shell.forge.ciChanged({ repoId: 'r1', status: shell.forge.ci.get('r1')! });
    await flushPromises();
    const row = wrapper.get('[data-testid="scm-branch-row"]');
    expect(row.classes()).toContain('@container/branchrow');
    expect(row.get('[data-testid="scm-branch-local"]').classes()).toContain('@max-[14rem]/branchrow:hidden');
    const publish = row.get('[data-testid="scm-sync-label"]').element.closest('.inline-grid')!;
    expect(publish.className).toContain('@max-[18rem]/branchrow:hidden');
    expect(publish.className).toContain('@max-[16rem]/sb:hidden');
    expect(row.get('[data-testid="forge-ci-chip-text"]').classes()).toEqual(expect.arrayContaining(['@max-[12rem]/branchrow:hidden', '@max-[16rem]/sb:hidden']));
    // only the branch name shrinks
    expect(row.get('[data-testid="scm-branch"]').classes()).toContain('flex-[0_1_auto]');
    for (const id of ['forge-ci-chip', 'scm-sync']) expect(row.get(`[data-testid="${id}"]`).classes()).toContain('shrink-0');
  });
});
