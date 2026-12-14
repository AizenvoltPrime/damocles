import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SHELL_LAYOUT, WindowLayoutStore } from '../window-layout-store';
import { graphRootStays, holdsGraphRoot, isLiveKey, routeSave, ViewStateOwner, ViewStateRedirects, type LiveRoot, type ViewStateScope } from '../view-state-saves';
import { rootKey } from '../../preload/folder-root';
import type { SearchViewState, ShellViewStateSave } from '../../preload/shell-channels';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-view-state-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const local = (key: string, fsPath: string): LiveRoot => ({ key, fsPath, os: process.platform });
const at = (...parts: string[]): string => path.resolve(dir, ...parts);
const WORKTREE = 'abcd1234';
const SEARCH: SearchViewState = {
  pattern: 'x',
  isRegex: false,
  matchCase: false,
  wholeWord: false,
  useExcludeSettingsAndIgnoreFiles: true,
  replaceOpen: false,
  include: '',
  exclude: '',
  onlyOpenEditors: false,
  preserveCase: false,
  detailsOpen: false,
  viewMode: 'list',
  history: { query: ['x'], replace: [], include: [], exclude: [] },
  replaceText: '',
};

describe('liveness', () => {
  const scope = (): ViewStateScope => ({ roots: [local('p', at('p')), local(rootKey({ projectKey: 'p', worktreeId: WORKTREE }), at('worktrees', WORKTREE))], stays: (key) => key === 'p', destinations: [] });

  it('takes a key of a project that stays, a live root, or a repository of one', () => {
    for (const kind of ['search', 'repositories', 'folded', 'files'] as const) {
      expect(isLiveKey(kind, 'p', scope()), kind).toBe(true);
      expect(isLiveKey(kind, 'gone', scope()), kind).toBe(false);
    }
    expect(isLiveKey('files', rootKey({ projectKey: 'p', worktreeId: WORKTREE }), scope())).toBe(true);
    for (const root of [at('p'), at('p', 'lib'), at('worktrees', WORKTREE, 'sub'), dir]) expect(isLiveKey('graph', root, scope()), root).toBe(true);
    for (const root of [at('p-other'), at('q'), at('worktrees', 'other')]) expect(isLiveKey('graph', root, scope()), root).toBe(false);
  });

  it('drops a save for a project removed since, and one for a worktree deleted since', () => {
    const redirects = new ViewStateRedirects();
    const removed: ViewStateScope = { roots: [], stays: () => false, destinations: [] };
    expect(routeSave({ kind: 'search', key: 'p', revision: 0, state: SEARCH }, removed, redirects)).toBeUndefined();
    expect(routeSave({ kind: 'graph', key: at('p', 'lib'), revision: 0, choice: 'all' }, removed, redirects)).toBeUndefined();
    // the worktree's delete leaves its project listed, and its root gone
    const deleted: ViewStateScope = { roots: [local('p', at('p'))], stays: (key) => key === 'p', destinations: [] };
    expect(routeSave({ kind: 'files', key: rootKey({ projectKey: 'p', worktreeId: WORKTREE }), revision: 0, state: { expanded: [], scrollRows: 0 } }, deleted, redirects)).toBeUndefined();
    expect(routeSave({ kind: 'graph', key: at('worktrees', WORKTREE), revision: 0, choice: 'all' }, deleted, redirects)).toBeUndefined();
  });

  it('counts a parent repository as its project\'s, and only folders by their path, never by a shared name prefix', () => {
    expect(holdsGraphRoot({ fsPath: at('repo', 'p'), os: process.platform }, at('repo'))).toBe(true);
    expect(holdsGraphRoot({ fsPath: at('p'), os: process.platform }, `${at('p')}-other`)).toBe(false);
    expect(holdsGraphRoot({ fsPath: '/srv/p', os: 'linux' }, '/srv/p/lib')).toBe(true);
    expect(holdsGraphRoot({ fsPath: '/srv/p', os: 'linux' }, '/SRV/p/lib')).toBe(false);
    expect(holdsGraphRoot({ fsPath: 'C:\\work\\p', os: 'win32' }, 'c:\\WORK\\p\\lib')).toBe(true);
  });
});

describe('redirects', () => {
  const live = (): ViewStateScope => ({ roots: [local('b', at('b')), local(rootKey({ projectKey: 'b', worktreeId: WORKTREE }), at('worktrees', 'b-1'))], stays: (key) => key === 'b', destinations: [] });

  it('sends a late save under a moved key to its new key with the revision it was based on', () => {
    const redirects = new ViewStateRedirects();
    redirects.record({ key: 'a', fsPath: at('a') }, { key: 'b', fsPath: at('b') }, process.platform);
    expect(routeSave({ kind: 'repositories', key: 'a', revision: 3, rows: ['r'] }, live(), redirects)).toEqual({ kind: 'repositories', key: 'b', revision: 3, rows: ['r'] });
    // a worktree's root key follows its project, and a repository under the old folder the same place under the new one
    expect(routeSave({ kind: 'files', key: rootKey({ projectKey: 'a', worktreeId: WORKTREE }), revision: 0, state: { expanded: [], scrollRows: 0 } }, live(), redirects)?.key).toBe(rootKey({ projectKey: 'b', worktreeId: WORKTREE }));
    expect(routeSave({ kind: 'graph', key: at('a', 'lib'), revision: 1, choice: 'all' }, live(), redirects)).toEqual({ kind: 'graph', key: at('b', 'lib'), revision: 1, choice: 'all' });
    expect(redirects.redirect('graph', `${at('a')}-other`)).toBe(`${at('a')}-other`);
  });

  it('follows a chain of moves, a move back, and a worktree folder\'s own move', () => {
    const redirects = new ViewStateRedirects();
    redirects.record({ key: 'a', fsPath: at('a') }, { key: 'b', fsPath: at('b') }, process.platform);
    redirects.record({ key: 'b', fsPath: at('b') }, { key: 'c', fsPath: at('c') }, process.platform);
    expect(redirects.redirect('search', 'a')).toBe('c');
    expect(redirects.redirect('graph', at('a', 'lib'))).toBe(at('c', 'lib'));
    redirects.record({ key: 'c', fsPath: at('c') }, { key: 'a', fsPath: at('a') }, process.platform);
    expect(['a', 'b', 'c'].map((key) => redirects.redirect('folded', key))).toEqual(['a', 'a', 'a']);
    redirects.record({ key: rootKey({ projectKey: 'a', worktreeId: WORKTREE }), fsPath: at('worktrees', 'a-1') }, { key: rootKey({ projectKey: 'b', worktreeId: WORKTREE }), fsPath: at('worktrees', 'b-1') }, process.platform);
    expect(redirects.redirect('graph', at('worktrees', 'a-1'))).toBe(at('worktrees', 'b-1'));
  });

  it('takes a Graph save under a move\'s destination folder before the list names it', () => {
    const redirects = new ViewStateRedirects();
    redirects.record({ key: 'a', fsPath: at('a') }, { key: 'b', fsPath: at('b') }, process.platform);
    // the move's list change is pending: the old folder is still the listed root, the new one only a destination
    const pending: ViewStateScope = { roots: [local('a', at('a'))], stays: (key) => key === 'a' || key === 'b', destinations: redirects.destinations((key) => key === 'b') };
    expect(routeSave({ kind: 'graph', key: at('a', 'lib'), revision: 0, choice: 'all' }, pending, redirects)?.key).toBe(at('b', 'lib'));
    expect(routeSave({ kind: 'graph', key: at('a', 'lib'), revision: 0, choice: 'all' }, { ...pending, destinations: [] }, redirects)).toBeUndefined();
  });

  it('leaves the saves of a project listed again where a move left to that project', () => {
    const redirects = new ViewStateRedirects();
    redirects.record({ key: 'a', fsPath: at('a') }, { key: 'b', fsPath: at('b') }, process.platform);
    redirects.forgetListed((key) => key === 'a');
    expect(redirects.redirect('search', 'a')).toBe('a');
    expect(redirects.redirect('graph', at('a', 'lib'))).toBe(at('a', 'lib'));
  });
});

describe('graphRootStays', () => {
  it('keeps what a staying folder holds, and every choice while a staying project\'s worktrees cannot be told', () => {
    const folders = [{ fsPath: at('stays'), os: process.platform }, { fsPath: at('worktrees', 'stays-1'), os: process.platform }];
    expect(graphRootStays(at('worktrees', 'stays-1'), { folders, registriesKnown: true })).toBe(true);
    expect(graphRootStays(at('worktrees', 'gone-1'), { folders, registriesKnown: true })).toBe(false);
    expect(graphRootStays(at('worktrees', 'gone-1'), { folders, registriesKnown: false })).toBe(true);
  });
});

// Main's side, with the window layout store it writes and fakes of the project list.
describe('ViewStateOwner', () => {
  let listed: Set<string>;
  let worktrees: Map<string, string>;
  let published: ReturnType<typeof vi.fn<() => void>>;
  let store: WindowLayoutStore;
  let owner: ViewStateOwner;

  beforeEach(() => {
    listed = new Set(['p', 'q']);
    worktrees = new Map([[rootKey({ projectKey: 'p', worktreeId: WORKTREE }), at('worktrees', 'p-1')]]);
    published = vi.fn<() => void>();
    store = new WindowLayoutStore(dir, () => undefined);
    owner = new ViewStateOwner({
      store,
      roots: (projectKey) => [...[...listed].map((key) => local(key, at(key))), ...[...worktrees].filter(([key]) => listed.has(key.split('\0')[0]!)).map(([key, fsPath]) => local(key, fsPath))]
        .filter((root) => projectKey === undefined || root.key.split('\0')[0] === projectKey),
      stays: (key) => listed.has(key),
      listedAgain: (key) => listed.has(key),
      registriesKnown: () => true,
      published,
    });
  });

  const shownSearch = (projectKey: string) => owner.shown(projectKey, projectKey).search;

  it('clears the shown project\'s Search history at once, and a save based on the history before the clear does not bring it back', () => {
    owner.save({ kind: 'search', key: 'p', revision: 0, state: SEARCH });
    expect(shownSearch('p')).toEqual({ key: 'p', revision: 0, state: SEARCH });
    owner.clearSearchHistory('p');
    const cleared = shownSearch('p');
    expect(cleared?.state?.history).toEqual({ query: [], replace: [], include: [], exclude: [] });
    expect(cleared?.revision).toBe(1);
    // the shell's next save from its copy of before the clear
    owner.save({ kind: 'search', key: 'p', revision: 0, state: { ...SEARCH, pattern: 'typed' } });
    expect(shownSearch('p')).toEqual(cleared);
    owner.save({ kind: 'search', key: 'p', revision: 1, state: { ...cleared!.state!, pattern: 'typed' } });
    expect(shownSearch('p')?.state?.pattern).toBe('typed');
  });

  it('gives the shown project a new Search revision on Clear Search History even with no history saved for it yet', () => {
    // the shell's view holds a search its save has not reached main with yet
    owner.clearSearchHistory('q');
    expect(shownSearch('q')).toEqual({ key: 'q', revision: 1, state: null });
    owner.save({ kind: 'search', key: 'q', revision: 0, state: SEARCH });
    expect(shownSearch('q')?.state).toBeNull();
    // one change, one revision, whether or not main held the history
    owner.save({ kind: 'search', key: 'p', revision: 0, state: SEARCH });
    owner.clearSearchHistory('p');
    expect(shownSearch('p')?.revision).toBe(1);
  });

  it('drops a late save for a removed project and for a deleted worktree', () => {
    const worktree = rootKey({ projectKey: 'p', worktreeId: WORKTREE });
    owner.save({ kind: 'files', key: worktree, revision: 0, state: { expanded: ['a'], scrollRows: 0 } });
    owner.save({ kind: 'folded', key: 'q', revision: 0, groups: ['project'] });
    worktrees.clear();
    owner.forgetRoot(worktree, { fsPath: at('worktrees', 'p-1'), os: process.platform });
    listed.delete('q');
    owner.forgetUnlisted();
    owner.save({ kind: 'files', key: worktree, revision: 1, state: { expanded: ['b'], scrollRows: 0 } });
    owner.save({ kind: 'folded', key: 'q', revision: 1, groups: ['again'] });
    expect(store.views().files).toEqual({});
    expect(store.views().folded).toEqual({});
  });

  it('lands a late save under a moved key under its new one, its revision kept', () => {
    owner.save({ kind: 'search', key: 'p', revision: 0, state: SEARCH });
    owner.save({ kind: 'graph', key: at('p', 'lib'), revision: 0, choice: 'all' });
    owner.clearSearchHistory('p');
    owner.relocate({ key: 'p', fsPath: at('p') }, { key: 'r', fsPath: at('r') }, process.platform);
    listed.delete('p');
    listed.add('r');
    owner.forgetUnlisted();
    expect(owner.shown('r', 'r').search?.revision).toBe(1);
    expect(owner.shown('r', 'r').graph).toEqual([{ key: at('r', 'lib'), revision: 0, choice: 'all' }]);
    owner.save({ kind: 'search', key: 'p', revision: 1, state: { ...SEARCH, pattern: 'late' } });
    owner.save({ kind: 'graph', key: at('p', 'lib'), revision: 0, choice: 'auto' });
    expect(store.views().search).toEqual({ r: { ...SEARCH, pattern: 'late' } });
    expect(store.views().graph).toEqual({ [at('r', 'lib')]: 'auto' });
  });

  it('keeps a worktree\'s Graph choice of a staying project through another project\'s removal, and drops it with its own', () => {
    const worktreeRepo = at('worktrees', 'p-1');
    owner.save({ kind: 'graph', key: worktreeRepo, revision: 0, choice: 'all' });
    expect(owner.shown('p', 'p').graph).toEqual([{ key: worktreeRepo, revision: 0, choice: 'all' }]);
    listed.delete('q');
    owner.forgetUnlisted();
    expect(Object.keys(store.views().graph)).toEqual([worktreeRepo]);
    listed.delete('p');
    owner.forgetUnlisted();
    expect(store.views().graph).toEqual({});
  });

  // The shell takes the sizes back only on a layout revision, which main bumps only when it replaces the shown layout.
  it('never replaces the shown layout, so a sash drag under way goes on, and publishes each change of main\'s', () => {
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, sidebarWidth: 400 });
    const shown = store.sidebar();
    const saves: ShellViewStateSave[] = [
      { kind: 'search', key: 'p', revision: 0, state: SEARCH },
      { kind: 'files', key: rootKey({ projectKey: 'q', worktreeId: WORKTREE }), revision: 0, state: { expanded: ['a'], scrollRows: 0 } },
      { kind: 'folded', key: 'q', revision: 0, groups: ['project'] },
    ];
    for (const save of saves) owner.save(save);
    // a save changes no key's revision, so the shell has nothing to apply from a push
    expect(published).not.toHaveBeenCalled();
    owner.relocate({ key: 'p', fsPath: at('p') }, { key: 'r', fsPath: at('r') }, process.platform);
    owner.forgetRoot(rootKey({ projectKey: 'q', worktreeId: WORKTREE }), undefined);
    listed.delete('q');
    owner.forgetUnlisted();
    owner.forgetHost('local');
    owner.clearSearchHistory('r');
    expect(store.sidebar()).toBe(shown);
    expect(published).toHaveBeenCalledTimes(5);
  });
});
