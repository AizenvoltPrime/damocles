// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { OverlayRequest } from '../../preload/overlay-channels';
import type { ScmHistoryCommit, ScmHistoryLoad, ScmHistoryResult, ScmRepoSnapshot, ScmView } from '../../preload/scm-channels';
import type { GraphRefChoice } from '../../preload/shell-channels';
import { shellI18n } from '../i18n';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import GraphSection from '../graph/GraphSection.vue';
import RefPicker from '../graph/RefPicker.vue';
import {
  type GraphListRow,
  type LaneSize,
  chipText,
  choiceOfSelection,
  composeListRows,
  headInChoice,
  keptChoice,
  laneListRows,
  lanePath,
  pickerRefs,
  pickerRows,
  refChangeAction,
  selectionOf,
  shortFromNow,
  shortRefName,
  toggleSelection,
} from '../graph/graph-model';

const buildListRows = (commits: readonly ScmHistoryCommit[], load: ScmHistoryLoad | undefined, options: LaneSize & { more?: 'loading' | 'failed' }): GraphListRow[] =>
  composeListRows(laneListRows(commits, load, options), options.more);
import { laneMetrics } from '../graph/lanes';
import { graphCommitCall, graphCommitMenu, graphRefCall, graphRefMenu, toOverlayMenu } from '../scm/scm-menus';
import { FakeResizeObserver, fakeScmApi, fakeShellApi, NO_CLONE, SCM_SETTINGS, type FakeScmApi, type FakeShellApi } from './fakes';

const hash = (n: number): string => n.toString(16).padStart(40, '0');
const NOW = Date.UTC(2026, 0, 10, 12);
const commit = (n: number, parents: number[], subject: string, refs: ScmHistoryCommit['refs'] = []): ScmHistoryCommit =>
  ({ hash: hash(n), parents: parents.map(hash), author: 'Ada', email: 'ada@example.com', authorDate: NOW - n * 60_000, subject, refs });
const MAIN = { id: 'refs/heads/main', name: 'main', kind: 'branch' as const, current: true };
const LOAD: ScmHistoryLoad = { headRefs: { head: { id: 'refs/heads/main', name: 'main', revision: hash(1) } }, ahead: 0, behind: 0, resolvedRefs: ['refs/heads/main'] };
// 1 is HEAD; 2 merges 3 (main) and 4 (feature); both come from 5
const MERGED = [commit(1, [2], 'Add request id', [MAIN]), commit(2, [3, 4], "Merge branch 'feat'"), commit(3, [5], 'Fix N+1'), commit(4, [5], 'Document the API'), commit(5, [], 'Initial commit')];

const labels = { auto: 'Auto', all: 'All', refs: (n: number) => `${n} refs` };

describe('the Graph ref choice', () => {
  it('names the choice on the chip: Auto, All, the one ref, or the count', () => {
    expect(chipText('auto', labels)).toBe('Auto');
    expect(chipText('all', labels)).toBe('All');
    expect(chipText(['refs/remotes/origin/main'], labels)).toBe('origin/main');
    expect(chipText(['refs/heads/a', 'refs/tags/v1'], labels)).toBe('2 refs');
    expect(shortRefName('refs/tags/v1.0')).toBe('v1.0');
  });

  it('drops refs that no longer exist and falls back to Auto when none is left', () => {
    expect(keptChoice(['refs/heads/a', 'refs/heads/b'], ['refs/heads/a'])).toEqual(['refs/heads/a']);
    expect(keptChoice(['refs/heads/gone'], ['refs/heads/main', 'refs/remotes/origin/main'])).toBe('auto');
    expect(keptChoice('all', [])).toBe('all');
  });

  it('picks as VS Code\'s picker: Auto and All alone, a ref clears them, nothing picked accepts as Auto, at most 50 refs', () => {
    let selection = selectionOf('auto');
    selection = toggleSelection(selection, 'refs/heads/a');
    expect(selection).toEqual({ kind: 'refs', refs: ['refs/heads/a'] });
    selection = toggleSelection(selection, 'all');
    expect(selection).toEqual({ kind: 'all' });
    selection = toggleSelection(selection, 'all');
    expect(choiceOfSelection(selection)).toBe('auto');
    const full = { kind: 'refs' as const, refs: Array.from({ length: 50 }, (_, i) => `refs/heads/b${i}`) };
    expect(toggleSelection(full, 'refs/heads/one-more')).toBe(full);
    expect(toggleSelection(full, 'refs/heads/b0')).toEqual({ kind: 'refs', refs: full.refs.slice(1) });
  });

  it('lists Auto and All, then each group with its matches, filtered as typed', () => {
    const refs = [{ id: 'refs/heads/main', name: 'main' }, { id: 'refs/remotes/origin/main', name: 'origin/main' }, { id: 'refs/tags/v1', name: 'v1' }];
    expect(pickerRows(refs, '', { auto: 'Auto', all: 'All' }).map((row) => (row.kind === 'ref' ? row.ref.name : row.kind === 'group' ? `#${row.group}` : row.id)))
      .toEqual(['auto', 'all', '#branches', 'main', '#remotes', 'origin/main', '#tags', 'v1']);
    expect(pickerRows(refs, 'ORIGIN', { auto: 'Auto', all: 'All' }).map((row) => (row.kind === 'ref' ? row.ref.name : row.kind === 'group' ? `#${row.group}` : row.id)))
      .toEqual(['#remotes', 'origin/main']);
  });

  it('allows Go to Current only while HEAD\'s ref is in the choice', () => {
    expect(headInChoice('auto', LOAD)).toBe(true);
    expect(headInChoice(['refs/heads/main'], LOAD)).toBe(true);
    expect(headInChoice(['refs/heads/side'], { ...LOAD, resolvedRefs: ['refs/heads/side'] })).toBe(false);
  });
});

describe('the Graph rows', () => {
  it('follows VS Code\'s refresh rule: an engine change reloads; a background one reloads at the top, else marks Outdated', () => {
    expect(refChangeAction(false, false)).toBe('reload');
    expect(refChangeAction(true, true)).toBe('reload');
    expect(refChangeAction(true, false)).toBe('outdated');
  });

  it('keeps one line per commit, placed among the rows of the list, and the lanes of one pass while a page is read', () => {
    const lanes = laneListRows(MERGED, LOAD, { rowHeight: 26, laneWidth: 11 });
    const rows = composeListRows(lanes, 'loading');
    expect(rows.map((row) => row.kind)).toEqual(['commit', 'commit', 'commit', 'commit', 'commit', 'more']);
    expect(rows.map((row) => (row.kind === 'more' ? null : row.position))).toEqual([1, 2, 3, 4, 5, null]);
    expect(composeListRows(lanes, undefined)[1]).toBe(rows[1]);
  });

  it('ends the list with a loading row while a page is read, and a row to try again once a page failed', () => {
    const base = { rowHeight: 26, laneWidth: 11 };
    expect(buildListRows(MERGED, LOAD, { ...base, more: 'loading' }).at(-1)).toEqual({ kind: 'more', key: 'more', state: 'loading' });
    expect(buildListRows(MERGED, LOAD, { ...base, more: 'failed' }).at(-1)).toEqual({ kind: 'more', key: 'more', state: 'failed' });
    expect(buildListRows(MERGED, LOAD, base).at(-1)!.kind).toBe('commit');
  });

  it('offers the picker the refs that fit, always keeping the chosen ones, and counts those left out', () => {
    const listed = Array.from({ length: 6 }, (_, i) => ({ id: `refs/tags/t${i}`, name: `t${i}` }));
    expect(pickerRefs(listed, ['refs/tags/t5'], 3)).toEqual({ refs: [listed[0], listed[1], listed[5]], omitted: 3 });
    expect(pickerRefs(listed, 'auto', 3)).toEqual({ refs: listed.slice(0, 3), omitted: 3 });
    expect(pickerRefs(listed, 'all', 10)).toEqual({ refs: listed, omitted: 0 });
    // a chosen ref that no longer exists is not offered
    expect(pickerRefs(listed.slice(0, 2), ['refs/tags/gone'], 10)).toEqual({ refs: listed.slice(0, 2), omitted: 0 });
  });

  it('inserts Incoming Changes at the merge base while the upstream is shown', () => {
    const upstream = { id: 'refs/remotes/origin/main', name: 'origin/main', revision: hash(10) };
    const commits = [commit(10, [11], 'Upstream two'), commit(11, [3], 'Upstream one'), commit(1, [3], 'Local', [MAIN]), commit(3, [], 'Base')];
    const load = { ...LOAD, headRefs: { ...LOAD.headRefs, upstream }, mergeBase: hash(3), behind: 2, ahead: 1, resolvedRefs: ['refs/heads/main', upstream.id] };
    const rows = buildListRows(commits, load, { rowHeight: 26, laneWidth: 11 });
    expect(rows.map((row) => (row.kind === 'changes' ? row.direction : row.kind))).toEqual(['commit', 'commit', 'outgoing', 'commit', 'incoming', 'commit']);
  });

  it('lights the hovered commit\'s lane: its first parents down and the first children in its lane up, not the other branch', () => {
    const rows = buildListRows(MERGED, LOAD, { rowHeight: 26, laneWidth: 11 });
    expect([...lanePath(rows, hash(4))].sort()).toEqual([hash(4), hash(5)].sort());
    expect(lanePath(rows, hash(3)).has(hash(1))).toBe(true);
    expect(lanePath(rows, hash(3)).has(hash(4))).toBe(false);
  });

  it('shows a row\'s age compactly, as the prototype does, months never read as minutes', () => {
    expect(shortFromNow(NOW - 20 * 60_000, NOW, 'en')).toBe('20m');
    expect(shortFromNow(NOW - 2 * 3_600_000, NOW, 'en')).toBe('2h');
    expect(shortFromNow(NOW - 90 * 86_400_000, NOW, 'en')).toBe('3 mths');
    expect(shortFromNow(NOW - 10_000, NOW, 'en')).toBe('now');
  });

  it('puts lanes on whole device pixels at any font and scale, an odd stroke centred on a pixel', () => {
    expect(laneMetrics(16, 1)).toEqual({ width: 11, stroke: 2, ring: 2, offset: 0 });
    const scaled = laneMetrics(16, 1.25);
    expect(scaled.width * 1.25).toBe(Math.round(scaled.width * 1.25));
    expect(scaled.stroke * 1.25).toBe(3);
    expect(scaled.offset).toBe(0.4);
    const larger = laneMetrics(20, 1.5);
    expect(Number.isInteger(larger.width * 1.5)).toBe(true);
  });
});

describe('the Graph menus', () => {
  const english = (key: string): string => shellI18n.global.t(`scm.${key}`, 1, { locale: 'en' });

  it('builds the commit menu in the plan\'s order, Compare with Remote and Compare with Merge Base off without an upstream or a base', () => {
    const items = toOverlayMenu(graphCommitMenu({ hasUpstream: false, hasBase: false, operation: null, hasForge: true }), english);
    expect(items.map((item) => (item.kind === 'separator' ? '-' : item.label))).toEqual([
      'Open Changes', 'Open Commit on Server', '-', 'Checkout (Detached)', 'Create Branch...', 'Create Tag...', 'Cherry Pick', '-',
      'Compare with...', 'Compare with Remote', 'Compare with Merge Base', '-', 'Copy Commit ID', 'Copy Commit Message', '-',
      'Add to Chat', 'Explain Changes',
    ]);
    // row actions with VS Code's chat icons, never disabled
    expect(items.slice(-2)).toMatchObject([{ id: 'addCommitToChat', icon: 'message-square-plus' }, { id: 'explainCommit', icon: 'sparkles' }]);
    expect(items.slice(-2).some((item) => item.kind === 'item' && item.disabled)).toBe(false);
    const off = Object.fromEntries(items.flatMap((item) => (item.kind === 'item' ? [[item.id, item.disabledReason ?? null]] : [])));
    expect(off).toMatchObject({ compareWithRemote: 'No upstream', compareWithMergeBase: 'No base', compareCommit: null });
    const on = toOverlayMenu(graphCommitMenu({ hasUpstream: true, hasBase: true, operation: null, hasForge: true }), english);
    expect(on.some((item) => item.kind === 'item' && item.disabled)).toBe(false);
    // git cannot cherry-pick while a merge, rebase or cherry-pick is in progress, as the palette command says
    const picking = toOverlayMenu(graphCommitMenu({ hasUpstream: true, hasBase: true, operation: 'cherryPick', hasForge: true }), english);
    expect(picking.find((item) => item.kind === 'item' && item.id === 'cherryPick')).toMatchObject({ disabled: true, disabledReason: 'Cherry pick in progress' });
    expect(picking.filter((item) => item.kind === 'item' && item.disabled)).toHaveLength(1);
  });

  it('offers Open Commit on Server only while a remote is on a server with an account', () => {
    const ids = (hasForge: boolean): string[] => toOverlayMenu(graphCommitMenu({ hasUpstream: true, hasBase: true, operation: null, hasForge }), english).flatMap((item) => (item.kind === 'item' ? [item.id] : []));
    expect(ids(true)).toContain('openCommitOnServer');
    expect(ids(false)).not.toContain('openCommitOnServer');
    expect(ids(false)[0]).toBe('openCommit');
  });

  it('sends each commit action with the full hash, and the copies as main\'s commitId and commitMessage kinds', () => {
    const h = hash(7);
    expect(graphCommitCall('checkoutCommit', 'r1', h)).toEqual({ run: { op: 'checkout', repoId: 'r1', detached: true, commit: h } });
    expect(graphCommitCall('createBranchAtCommit', 'r1', h)).toEqual({ run: { op: 'createBranch', repoId: 'r1', from: false, commit: h } });
    expect(graphCommitCall('cherryPick', 'r1', h)).toEqual({ run: { op: 'cherryPick', repoId: 'r1', commit: h } });
    expect(graphCommitCall('copyCommitMessage', 'r1', h)).toEqual({ copy: { repoId: 'r1', kind: 'commitMessage', value: h } });
    // the chat actions name the commit alone; main and core read its content and Explain's prompt
    expect(graphCommitCall('addCommitToChat', 'r1', h)).toEqual({ run: { op: 'addCommitToChat', repoId: 'r1', commit: h } });
    expect(graphCommitCall('explainCommit', 'r1', h)).toEqual({ run: { op: 'explainCommit', repoId: 'r1', commit: h } });
  });

  it('builds the ref menu by kind: Delete Branch off on HEAD\'s branch, Delete Remote Branch off on its upstream', () => {
    const ids = (nodes: ReturnType<typeof graphRefMenu>) => toOverlayMenu(nodes, english).flatMap((item) => (item.kind === 'item' ? [`${item.id}${item.disabled ? ' (off)' : ''}`] : []));
    expect(ids(graphRefMenu({ id: 'refs/heads/main', current: true }, undefined))).toEqual(['checkoutRef (off)', 'deleteBranchRef (off)']);
    expect(ids(graphRefMenu({ id: 'refs/heads/a', current: false }, undefined))).toEqual(['checkoutRef', 'deleteBranchRef']);
    expect(ids(graphRefMenu({ id: 'refs/remotes/origin/main', current: false }, 'refs/remotes/origin/main'))).toEqual(['checkoutRef', 'deleteRemoteBranchRef (off)']);
    expect(ids(graphRefMenu({ id: 'refs/tags/v1', current: false }, undefined))).toEqual(['checkoutRef', 'deleteTagRef']);
    expect(graphRefMenu({ id: 'HEAD', current: true }, undefined)).toEqual([]);
    expect(graphRefCall('deleteRemoteBranchRef', 'r1', 'refs/remotes/origin/a')).toEqual({ run: { op: 'deleteRemoteBranch', repoId: 'r1', ref: 'refs/remotes/origin/a' } });
  });
});

const ROOT = { repoId: 'r1', label: 'acme', displayPath: '', kind: 'root' as const, root: '/w/acme' };
const view = (extra: Partial<ScmView> = {}): ScmView => ({ projectKey: 'p1', state: 'ready', repos: [ROOT], selectedRepoId: 'r1', closedCount: 0, unsafePaths: [], parentCount: 0, ...extra });
const snapshot: ScmRepoSnapshot = {
  repoId: 'r1', projectKey: 'p1', head: { type: 'branch', name: 'main' }, commit: { hash: hash(1), subject: 'Add request id' }, operation: null,
  groups: { merge: [], index: [], workingTree: [], untracked: [] }, tooManyChanges: false, busy: false, upstream: null, remotes: [], running: null, lastRemote: null, revision: 0,
};
const page = (commits: readonly ScmHistoryCommit[], load: ScmHistoryLoad = LOAD): ScmHistoryResult => ({ ok: true, page: { commits, load } });

const mounted: VueWrapper[] = [];
const hosts: HTMLElement[] = [];
beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  for (const host of hosts.splice(0)) host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ShellViewState.graph: each root's saved choice at a revision
const savedChoices = (choices: Record<string, GraphRefChoice>, revision = 0) => Object.entries(choices).map(([key, choice]) => ({ key, revision, choice }));

async function mountGraph(scm: FakeScmApi, choices: Record<string, GraphRefChoice> = {}, shell: FakeShellApi = fakeShellApi(), revision = 0): Promise<{ wrapper: VueWrapper; shell: FakeShellApi; emitted: Array<[string, GraphRefChoice]> }> {
  const store = createScmStore(scm);
  await store.start();
  // the root and choice of each save the section sends main
  const emitted: Array<[string, GraphRefChoice]> = [];
  vi.mocked(shell.saveViewState).mockImplementation((save) => {
    if (save.kind === 'graph') emitted.push([save.key, save.choice]);
  });
  // the sidebar and the tools dock the card's anchor measures, as the shell nests the Graph
  const sidebar = document.createElement('div');
  sidebar.dataset['shellRegion'] = 'sidebar';
  const dock = document.createElement('div');
  dock.dataset['shellRegion'] = 'tools-dock';
  sidebar.append(dock);
  document.body.append(sidebar);
  hosts.push(sidebar);
  const wrapper = mount(GraphSection, {
    props: { api: shell, projectKey: 'p1', platform: 'win32', saved: savedChoices(choices, revision), collapsed: false, sidebarShown: true },
    global: { plugins: [shellI18n], provide: { [SCM_STORE]: store } },
    attachTo: dock,
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, shell, emitted };
}

const scmWith = (result: ScmHistoryResult, extra: Partial<ScmView> = {}): FakeScmApi => {
  const scm = fakeScmApi({ views: [view(extra)], snapshots: [snapshot], decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE });
  vi.mocked(scm.history).mockResolvedValue(result);
  return scm;
};
const graphRows = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="graph-row"]');

describe('the Graph section', () => {
  it('shows the trust message in an untrusted project and asks main for no history', async () => {
    const scm = scmWith(page(MERGED), { state: 'untrusted', repos: [], selectedRepoId: null });
    const { wrapper } = await mountGraph(scm);
    expect(wrapper.get('[data-testid="scm-state"]').attributes('data-state')).toBe('untrusted');
    expect(wrapper.get('[data-testid="scm-state"]').text()).toContain('Trust this folder to see its history.');
    expect(scm.history).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="graph-ref-chip"]').exists()).toBe(false);
  });

  // the repository id stays undefined across the grant, so only the trust change can take the card away
  it('trusting a project with no repository takes the trust card away', async () => {
    const scm = scmWith(page(MERGED), { state: 'untrusted', repos: [], selectedRepoId: null });
    const { wrapper } = await mountGraph(scm);
    expect(wrapper.get('[data-testid="scm-state"]').attributes('data-state')).toBe('untrusted');

    scm.pushView(view({ state: 'noRepository', repos: [], selectedRepoId: null }));
    await flushPromises();

    expect(wrapper.find('[data-testid="scm-state"]').exists()).toBe(false);
    expect(scm.history).not.toHaveBeenCalled();
  });

  it('says the folder is not found for a missing project folder and asks main for no history', async () => {
    const scm = scmWith(page(MERGED), { state: 'absent', presence: 'missing', repos: [], selectedRepoId: null });
    const { wrapper } = await mountGraph(scm);
    const card = wrapper.get('[data-testid="scm-state"]');
    expect(card.attributes('data-state')).toBe('absent');
    expect(card.text()).toBe('Folder not found. It may have been moved, renamed or deleted. The Graph shows its history again once the folder is back.');
    expect(card.find('[data-testid="scm-state-action"]').exists()).toBe(false);
    expect(scm.history).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="graph-ref-chip"]').exists()).toBe(false);
  });

  it('drops the history for the absent card once the folder becomes unavailable', async () => {
    const scm = scmWith(page(MERGED));
    const { wrapper } = await mountGraph(scm);
    expect(graphRows(wrapper).length).toBeGreaterThan(0);

    scm.pushView(view({ state: 'absent', presence: 'unavailable', repos: [], selectedRepoId: null }));
    await flushPromises();

    expect(graphRows(wrapper)).toHaveLength(0);
    const card = wrapper.get('[data-testid="scm-state"]');
    expect(card.attributes('data-state')).toBe('absent');
    expect(card.text()).toBe('Not available. Its drive, network share or WSL distro is not connected or did not answer. The Graph shows its history again once it is back.');
    expect(scm.history).toHaveBeenCalledTimes(1);
  });

  it('offers Git\'s download in place of the history while Git is missing', async () => {
    const scm = scmWith(page(MERGED), { state: 'gitMissing', repos: [], selectedRepoId: null });
    const { wrapper } = await mountGraph(scm);
    const card = wrapper.get('[data-testid="scm-state"]');
    expect(card.attributes('data-state')).toBe('gitMissing');
    expect(card.text()).toContain('Install Git, a popular source control system, to track code changes and collaborate with others.');
    const download = card.get('[data-testid="scm-state-action"]');
    expect(download.text()).toBe('Download Git for Windows');
    await download.trigger('click');
    expect(scm.run).toHaveBeenCalledWith({ op: 'openGitDownload' });
    expect(scm.history).not.toHaveBeenCalled();
  });

  // design "Responsive > Pane headers", on the header's container ph; happy-dom evaluates no container query, so the classes are pinned
  it('yields Pull and Push or Publish below 20rem of header, and folds the ref chip to its icon below 13rem, or 20rem split', async () => {
    const { wrapper } = await mountGraph(scmWith(page(MERGED)));
    for (const action of ['graph-pull', 'graph-publish']) expect(wrapper.get(`[data-testid="${action}"]`).classes(), action).toContain('@max-[20rem]/ph:hidden');
    for (const action of ['graph-fetch', 'graph-refresh', 'graph-go-to-current']) expect(wrapper.get(`[data-testid="${action}"]`).classes(), action).not.toContain('@max-[20rem]/ph:hidden');
    const tracked = fakeScmApi({ views: [view()], snapshots: [{ ...snapshot, upstream: { remote: 'origin', branch: 'main', ahead: 0, behind: 0 } }], decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE });
    vi.mocked(tracked.history).mockResolvedValue(page(MERGED));
    expect((await mountGraph(tracked)).wrapper.get('[data-testid="graph-push"]').classes()).toContain('@max-[20rem]/ph:hidden');

    const chip = wrapper.get('[data-testid="graph-ref-chip"]');
    const text = wrapper.get('[data-testid="graph-ref-chip-text"]');
    expect(text.text()).toBe('Auto');
    expect(wrapper.get('[data-testid="graph-ref-chip-label"]').classes()).toEqual(expect.arrayContaining(['@max-[13rem]/ph:hidden', 'group-data-split/ph:@max-[20rem]/ph:hidden', 'shrink-0']));
    // its short label never truncates; folded, its name stays in its title and accessible name
    expect(text.classes()).not.toContain('truncate');
    expect(text.classes()).toContain('whitespace-nowrap');
    expect(chip.attributes('aria-label')).toBe('History item reference: Auto');
    expect(chip.attributes('title')).toBe('History item reference: Auto');
  });

  it('truncates the ref chip\'s label only while it names one ref', async () => {
    const { wrapper } = await mountGraph(scmWith(page(MERGED)), { '/w/acme': ['refs/heads/main'] });
    expect(wrapper.get('[data-testid="graph-ref-chip-text"]').text()).toBe('main');
    expect(wrapper.get('[data-testid="graph-ref-chip-text"]').classes()).toContain('truncate');
    expect(wrapper.get('[data-testid="graph-ref-chip-label"]').classes()).toContain('min-w-0');
  });

  it('says No commits yet. for an unborn HEAD', async () => {
    const { wrapper } = await mountGraph(scmWith({ ok: false, reason: 'empty' }));
    expect(wrapper.get('[data-testid="graph-state"]').text()).toBe('No commits yet.');
  });

  it('shows a bidirectional control character in a subject and an author escaped', async () => {
    const tricky = { ...commit(1, [], 'Fix \u202Egnp.exe', [MAIN]), author: 'Eve\u200F' };
    const { wrapper } = await mountGraph(scmWith(page([tricky])));
    expect(graphRows(wrapper)[0]!.get('[data-testid="graph-subject"]').text()).toBe('Fix \\u{202E}gnp.exe');
    expect(graphRows(wrapper)[0]!.get('[data-testid="graph-author"]').text()).toBe('Eve\\u{200F}');
  });

  it('reloads on an engine ref change, and on a background one only at the top, else shows Outdated until the top', async () => {
    const scm = scmWith(page(MERGED));
    const { wrapper } = await mountGraph(scm);
    expect(scm.history).toHaveBeenCalledTimes(1);
    scm.artifactsChanged({ repoId: 'r1', groups: ['branches'], refs: 'engine' });
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(2);
    scm.artifactsChanged({ repoId: 'r1', groups: ['stashes'] });
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(2);

    const tree = wrapper.get('[data-testid="graph-tree"]').element as HTMLElement;
    tree.scrollTop = 120;
    scm.artifactsChanged({ repoId: 'r1', groups: ['remoteBranches'], refs: 'background' });
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="graph-outdated"]').exists()).toBe(true);
    tree.scrollTop = 0;
    await wrapper.get('[data-testid="graph-tree"]').trigger('scroll');
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(3);
    expect(wrapper.find('[data-testid="graph-outdated"]').exists()).toBe(false);
    scm.artifactsChanged({ repoId: 'r1', groups: ['remoteBranches'], refs: 'background' });
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(4);
  });

  it('reads the next page with the cursor of the load, so it reads the same snapshot', async () => {
    const scm = scmWith({ ok: true, page: { commits: MERGED.slice(0, 2), load: LOAD, cursor: 'c1' } });
    vi.mocked(scm.history).mockResolvedValueOnce({ ok: true, page: { commits: MERGED.slice(0, 2), load: LOAD, cursor: 'c1' } })
      .mockResolvedValueOnce({ ok: true, page: { commits: MERGED.slice(2) } });
    const { wrapper } = await mountGraph(scm);
    await flushPromises();
    expect(scm.history).toHaveBeenLastCalledWith({ repoId: 'r1', refs: 'auto', cursor: 'c1' });
    expect(graphRows(wrapper)).toHaveLength(5);
  });

  it('drops a page read a reload replaced, so its loading row goes and the next page reads from the new load', async () => {
    const scm = scmWith(page(MERGED));
    let answerStale: (result: ScmHistoryResult) => void = () => {};
    vi.mocked(scm.history)
      .mockResolvedValueOnce({ ok: true, page: { commits: MERGED.slice(0, 2), load: LOAD, cursor: 'old' } })
      .mockImplementationOnce(() => new Promise((resolve) => {
        answerStale = resolve;
      }))
      .mockResolvedValueOnce({ ok: true, page: { commits: MERGED.slice(0, 2), load: LOAD, cursor: 'new' } })
      .mockResolvedValueOnce({ ok: true, page: { commits: MERGED.slice(2) } });
    const { wrapper } = await mountGraph(scm);
    // the first page asked for the next one, which is still under way when an engine change reloads
    expect(scm.history).toHaveBeenNthCalledWith(2, { repoId: 'r1', refs: 'auto', cursor: 'old' });
    expect(wrapper.find('[data-testid="graph-more"]').exists()).toBe(true);
    scm.artifactsChanged({ repoId: 'r1', groups: ['branches'], refs: 'engine' });
    await flushPromises();
    answerStale({ ok: true, page: { commits: [commit(9, [], 'From the replaced load')] } });
    await flushPromises();
    expect(scm.history).toHaveBeenNthCalledWith(4, { repoId: 'r1', refs: 'auto', cursor: 'new' });
    expect(wrapper.find('[data-testid="graph-more"]').exists()).toBe(false);
    expect(graphRows(wrapper).map((row) => row.get('[data-testid="graph-subject"]').text())).toEqual(MERGED.map((each) => each.subject));
  });

  it('is a tree with a roving tabindex: arrows move, Enter opens the details card and reads the details, Shift+F10 opens the commit menu once', async () => {
    const scm = scmWith(page(MERGED));
    const { wrapper, shell } = await mountGraph(scm);
    expect(wrapper.get('[data-testid="graph-tree"]').attributes('role')).toBe('tree');
    const first = graphRows(wrapper)[0]!;
    expect(first.attributes('tabindex')).toBe('0');
    expect(first.attributes('aria-haspopup')).toBe('dialog');
    expect(first.attributes('aria-expanded')).toBeUndefined();
    expect(graphRows(wrapper)[1]!.attributes('tabindex')).toBe('-1');
    const tree = wrapper.get('[data-testid="graph-tree"]');
    await tree.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(graphRows(wrapper)[1]!.attributes('tabindex')).toBe('0');
    expect(shell.commitFlyout).not.toHaveBeenCalled();
    await tree.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(shell.commitFlyouts).toHaveLength(1);
    expect(shell.commitFlyouts[0]).toMatchObject({ repoId: 'r1', hash: hash(2), view: { commit: { hash: hash(2) } } });
    expect(graphRows(wrapper)[1]!.attributes('data-open')).toBe('true');
    expect(scm.commitDetails).toHaveBeenCalledWith({ repoId: 'r1', hash: hash(2) });
    // the commit shown already: nothing to send again
    await tree.trigger('keydown', { key: ' ' });
    expect(shell.commitFlyouts).toHaveLength(1);
    expect(wrapper.find('[data-testid="graph-detail"]').exists()).toBe(false);

    // the menu stays up until answered; the context-menu key's release sends a contextmenu event meanwhile, and one menu opens
    let close: (answer: { kind: 'dismissed' }) => void = () => {};
    vi.mocked(shell.requestOverlay).mockImplementationOnce(() => new Promise((resolve) => {
      close = resolve;
    }));
    await tree.trigger('keydown', { key: 'ContextMenu' });
    await graphRows(wrapper)[1]!.trigger('contextmenu');
    await flushPromises();
    expect(vi.mocked(shell.requestOverlay).mock.calls.map(([request]) => request.kind)).toEqual(['menu']);
    expect(vi.mocked(shell.requestOverlay).mock.calls[0]![0]).toMatchObject({ kind: 'menu', label: `Actions for commit ${hash(2).slice(0, 8)}` });
    close({ kind: 'dismissed' });
    await flushPromises();
    await tree.trigger('keydown', { key: 'F10', shiftKey: true });
    await flushPromises();
    expect(vi.mocked(shell.requestOverlay)).toHaveBeenCalledTimes(2);
  });

  it('sends Open Commit on Server for the row\'s full hash to main, which opens it and says so', async () => {
    const scm = scmWith(page(MERGED));
    const shell = fakeShellApi();
    shell.answerNext({ kind: 'menu', itemId: 'openCommitOnServer' });
    const { wrapper } = await mountGraph(scm, {}, shell);
    await graphRows(wrapper)[1]!.trigger('contextmenu');
    await flushPromises();
    expect(shell.forge.link).toHaveBeenCalledWith({ action: 'openCommit', repoId: 'r1', sha: hash(2) });
  });

  it('opens the ref menu from a focused badge with Shift+F10, and runs Delete Branch through the slice 11b flow', async () => {
    const feature = { id: 'refs/heads/feat', name: 'feat', kind: 'branch' as const, current: false };
    const scm = scmWith(page([commit(1, [2], 'Add request id', [MAIN]), commit(2, [], 'Start', [feature])]));
    const shell = fakeShellApi();
    shell.answerNext({ kind: 'menu', itemId: 'deleteBranchRef' });
    const { wrapper } = await mountGraph(scm, {}, shell);
    const featBadge = wrapper.get('[data-testid="graph-badge"][data-ref="refs/heads/feat"]');
    expect(featBadge.attributes('title')).toBe('feat\nRight-click for Checkout and Delete');
    expect(featBadge.attributes('aria-label')).toBe('branch feat');
    await featBadge.trigger('keydown', { key: 'F10', shiftKey: true });
    await flushPromises();
    expect(shell.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', label: 'Actions for feat' });
    expect(scm.run).toHaveBeenCalledWith({ op: 'deleteBranch', repoId: 'r1', ref: 'refs/heads/feat' });
  });

  it('shows a ref name\'s hidden characters on the chip, in the ref menu and a commit menu\'s caption, and keeps the raw ref as the choice', async () => {
    const bidi = { id: 'refs/heads/main\u202Eevil', name: 'main\u202Eevil', kind: 'branch' as const, current: false };
    const scm = scmWith({ ok: true, page: { commits: [commit(1, [2], 'Fix\u202Elogin', [MAIN]), commit(2, [], 'Start', [bidi])], load: { ...LOAD, resolvedRefs: ['refs/heads/main\u202Eevil'] } } });
    const shell = fakeShellApi();
    const { wrapper, emitted } = await mountGraph(scm, { '/w/acme': ['refs/heads/main\u202Eevil'] }, shell);
    expect(wrapper.get('[data-testid="graph-ref-chip-text"]').text()).toBe('main\\u{202E}evil');
    expect(wrapper.get('[data-testid="graph-ref-chip"]').attributes('aria-label')).toContain('main\\u{202E}evil');
    expect(wrapper.get('[data-testid="graph-ref-chip"]').attributes('aria-label')).not.toContain('\u202E');
    expect(emitted.every(([, choice]) => JSON.stringify(choice) === JSON.stringify(['refs/heads/main\u202Eevil']))).toBe(true);
    await wrapper.get('[data-testid="graph-badge"][data-ref="refs/heads/main\u202Eevil"]').trigger('keydown', { key: 'F10', shiftKey: true });
    await flushPromises();
    expect(shell.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', label: 'Actions for main\\u{202E}evil' });
    await graphRows(wrapper)[0]!.trigger('contextmenu');
    await flushPromises();
    expect(shell.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', caption: `${hash(1).slice(0, 8)} Fix\\u{202E}login` });
    expect(JSON.stringify(shell.overlayRequests)).not.toContain('\u202E');
  });

  it('asks the ref picker with the repository\'s refs and keeps the answer for the repository; the chip names a kept choice', async () => {
    const scm = scmWith(page(MERGED));
    vi.mocked(scm.artifacts).mockImplementation(async (request) => {
      if (request.group === 'branches') return { ok: true, artifacts: { group: 'branches', rows: [{ ref: 'refs/heads/main', name: 'main', commit: null, current: true, upstream: null }] } };
      if (request.group === 'tags') return { ok: true, artifacts: { group: 'tags', rows: [{ ref: 'refs/tags/v1', name: 'v1', commit: null, annotated: false, current: false }] } };
      return { ok: true, artifacts: { group: 'remoteBranches', rows: [] } };
    });
    const shell = fakeShellApi();
    shell.answerNext({ kind: 'refPicker', choice: ['refs/heads/main', 'refs/tags/v1'] });
    const { wrapper, emitted } = await mountGraph(scm, { '/w/acme': ['refs/heads/main', 'refs/heads/gone'] }, shell);
    // the load resolved main alone: the gone ref drops out of the kept choice
    expect(emitted).toEqual([['/w/acme', ['refs/heads/main']]]);
    expect(wrapper.get('[data-testid="graph-ref-chip-text"]').text()).toBe('main');
    await wrapper.get('[data-testid="graph-ref-chip"]').trigger('click');
    await flushPromises();
    const request = shell.overlayRequests.find((each): each is Extract<OverlayRequest, { kind: 'refPicker' }> => each.kind === 'refPicker')!;
    expect(request.refs).toEqual([{ id: 'refs/heads/main', name: 'main' }, { id: 'refs/tags/v1', name: 'v1' }]);
    expect(request.selected).toEqual(['refs/heads/main']);
    expect(emitted[1]).toEqual(['/w/acme', ['refs/heads/main', 'refs/tags/v1']]);
  });

  it('tells the picker when a group of refs could not be read, rather than offering an empty list', async () => {
    const scm = scmWith(page(MERGED));
    vi.mocked(scm.artifacts).mockImplementation(async (request) => {
      if (request.group === 'tags') return { ok: false, reason: 'failed' };
      if (request.group === 'branches') return { ok: true, artifacts: { group: 'branches', rows: [{ ref: 'refs/heads/main', name: 'main', commit: null, current: true, upstream: null }] } };
      return { ok: true, artifacts: { group: 'remoteBranches', rows: [] } };
    });
    const shell = fakeShellApi();
    shell.answerNext({ kind: 'dismissed' });
    const { wrapper } = await mountGraph(scm, {}, shell);
    await wrapper.get('[data-testid="graph-ref-chip"]').trigger('click');
    await flushPromises();
    expect(shell.overlayRequests.find((each) => each.kind === 'refPicker')).toMatchObject({ refs: [{ id: 'refs/heads/main', name: 'main' }], failed: true, omitted: 0 });
  });

  it('shows a page that failed as a row to try again, which reads the same page; scrolling never retries it on its own', async () => {
    const scm = scmWith(page(MERGED));
    vi.mocked(scm.history)
      .mockResolvedValueOnce({ ok: true, page: { commits: MERGED.slice(0, 2), load: LOAD, cursor: 'c1' } })
      .mockResolvedValueOnce({ ok: false, reason: 'failed' })
      .mockResolvedValueOnce({ ok: true, page: { commits: MERGED.slice(2) } });
    const { wrapper } = await mountGraph(scm);
    await flushPromises();
    const more = wrapper.get('[data-testid="graph-more"]');
    expect(more.attributes('data-state')).toBe('failed');
    expect(more.text()).toContain('Couldn\'t load more history.');
    await wrapper.get('[data-testid="graph-tree"]').trigger('scroll');
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(2);
    await more.get('[data-testid="graph-more-retry"]').trigger('click');
    await flushPromises();
    expect(scm.history).toHaveBeenNthCalledWith(3, { repoId: 'r1', refs: 'auto', cursor: 'c1' });
    expect(wrapper.find('[data-testid="graph-more"]').exists()).toBe(false);
    expect(graphRows(wrapper)).toHaveLength(5);
  });

  it('drops a load the choice changed under, so the old choice\'s pruning never replaces the new one', async () => {
    const scm = scmWith(page(MERGED));
    let answerOld: (result: ScmHistoryResult) => void = () => {};
    vi.mocked(scm.history)
      .mockImplementationOnce(() => new Promise((resolve) => {
        answerOld = resolve;
      }))
      .mockResolvedValueOnce(page(MERGED, { ...LOAD, resolvedRefs: ['refs/heads/side'] }));
    const { wrapper, emitted } = await mountGraph(scm, { '/w/acme': ['refs/heads/main', 'refs/heads/gone'] });
    await wrapper.setProps({ saved: savedChoices({ '/w/acme': ['refs/heads/side'] }, 1) });
    answerOld(page(MERGED, { ...LOAD, resolvedRefs: ['refs/heads/main'] }));
    await flushPromises();
    expect(emitted).toEqual([]);
    expect(scm.history).toHaveBeenLastCalledWith({ repoId: 'r1', refs: ['refs/heads/side'] });
    expect(scm.history).toHaveBeenCalledTimes(2);
  });

  it('loads once when the shown repository changes, whose HEAD differs too', async () => {
    const other = { ...ROOT, repoId: 'r2', label: 'other', root: '/w/other' };
    const scm = fakeScmApi({ views: [view({ repos: [ROOT, other] })], snapshots: [snapshot, { ...snapshot, repoId: 'r2', head: { type: 'branch', name: 'develop' } }], decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE });
    vi.mocked(scm.history).mockResolvedValue(page(MERGED));
    await mountGraph(scm);
    expect(scm.history).toHaveBeenCalledTimes(1);
    scm.pushView(view({ repos: [ROOT, other], selectedRepoId: 'r2' }));
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(2);
    expect(scm.history).toHaveBeenLastCalledWith({ repoId: 'r2', refs: 'auto' });
  });

  it('loads no second time for the choice it pruned itself', async () => {
    const scm = scmWith(page(MERGED));
    const { wrapper, emitted } = await mountGraph(scm, { '/w/acme': ['refs/heads/main', 'refs/heads/gone'] });
    expect(emitted).toEqual([['/w/acme', ['refs/heads/main']]]);
    await wrapper.setProps({ saved: savedChoices({ '/w/acme': ['refs/heads/main'] }) });
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(1);
  });

  it('applies a root\'s saved choice only when its revision or the shown folder changes, never on another push, and saves with the root\'s revision', async () => {
    const scm = scmWith(page(MERGED));
    const shell = fakeShellApi();
    shell.answerNext({ kind: 'refPicker', choice: 'all' });
    const { wrapper, emitted } = await mountGraph(scm, { '/w/acme': ['refs/heads/main'] }, shell, 3);
    expect(scm.history).toHaveBeenLastCalledWith({ repoId: 'r1', refs: ['refs/heads/main'] });
    await wrapper.get('[data-testid="graph-ref-chip"]').trigger('click');
    await flushPromises();
    expect(vi.mocked(shell.saveViewState).mock.lastCall![0]).toEqual({ kind: 'graph', key: '/w/acme', revision: 3, choice: 'all' });
    expect(scm.history).toHaveBeenLastCalledWith({ repoId: 'r1', refs: 'all' });
    // a push from before the save, under the same revision, keeps the choice the user made
    await wrapper.setProps({ saved: savedChoices({ '/w/acme': ['refs/heads/main'] }, 3) });
    await flushPromises();
    expect(wrapper.get('[data-testid="graph-ref-chip-text"]').text()).toBe('All');
    // main changed it: it shows and loads, and is not saved back
    await wrapper.setProps({ saved: savedChoices({ '/w/acme': 'auto' }, 4) });
    await flushPromises();
    expect(scm.history).toHaveBeenLastCalledWith({ repoId: 'r1', refs: 'auto' });
    expect(emitted).toHaveLength(1);
    // another folder takes main's choices as they are
    await wrapper.setProps({ saved: savedChoices({ '/w/acme': ['refs/heads/main'] }, 4), projectKey: 'p2' });
    await wrapper.setProps({ projectKey: 'p1' });
    await flushPromises();
    expect(wrapper.get('[data-testid="graph-ref-chip-text"]').text()).toBe('main');
  });

  it('places each commit row among the rows of the list, its size unknown while more commits follow', async () => {
    const scm = scmWith({ ok: true, page: { commits: MERGED, load: LOAD, cursor: 'more' } });
    vi.mocked(scm.history).mockResolvedValueOnce({ ok: true, page: { commits: MERGED, load: LOAD, cursor: 'more' } }).mockImplementation(() => new Promise(() => {}));
    const { wrapper } = await mountGraph(scm);
    expect(graphRows(wrapper)[0]!.attributes('aria-posinset')).toBe('1');
    expect(graphRows(wrapper)[0]!.attributes('aria-setsize')).toBe('-1');
  });
});

describe('the commit details card', () => {
  const DETAILS = { hash: hash(2), parents: [hash(3), hash(4)], message: 'Merge \u202Efeat\n\nWhy it was merged.', messageTruncated: false, author: 'Ada', email: 'a@x', authorDate: NOW, stat: { files: 1, insertions: 2, deletions: 0 }, files: [{ path: 'a.ts', status: 'M' as const, insertions: 2, deletions: 0 }], filesTruncated: false };
  const tree = (wrapper: VueWrapper) => wrapper.get('[data-testid="graph-tree"]');
  const lastUpdate = (shell: FakeShellApi) => vi.mocked(shell.updateCommitFlyout).mock.calls.at(-1)?.[0];

  it('opens on a click with the commit, then sends its details as they arrive; the history stays one line per commit', async () => {
    const scm = scmWith(page(MERGED));
    let settle!: (result: Awaited<ReturnType<FakeScmApi['commitDetails']>>) => void;
    vi.mocked(scm.commitDetails).mockImplementation(() => new Promise((resolve) => (settle = resolve)));
    const { wrapper, shell } = await mountGraph(scm);
    await graphRows(wrapper)[1]!.trigger('click');
    await flushPromises();
    expect(shell.commitFlyouts).toHaveLength(1);
    expect(shell.commitFlyouts[0]!.view).toEqual({ commit: MERGED[1], details: { state: 'loading' }, status: null, merged: null });
    expect(shell.commitFlyouts[0]!.anchor).toMatchObject({ top: 0, viewport: { width: window.innerWidth, height: window.innerHeight } });
    expect(graphRows(wrapper)).toHaveLength(5);
    expect(wrapper.find('[data-testid="graph-detail"]').exists()).toBe(false);

    settle({ ok: true, details: DETAILS });
    await flushPromises();
    expect(lastUpdate(shell)).toMatchObject({ repoId: 'r1', hash: hash(2), view: { details: { state: 'ready', details: DETAILS } } });
  });

  // the agent commits often, and each commit is a ref change that reloads the history while a card is open
  it('shows the details of a read a reload overtook, since a commit\'s details never change', async () => {
    const scm = scmWith(page(MERGED));
    let settle!: (result: Awaited<ReturnType<FakeScmApi['commitDetails']>>) => void;
    vi.mocked(scm.commitDetails).mockImplementation(() => new Promise((resolve) => (settle = resolve)));
    const { wrapper, shell } = await mountGraph(scm);
    await graphRows(wrapper)[1]!.trigger('click');
    await flushPromises();
    scm.artifactsChanged({ repoId: 'r1', groups: ['branches'], refs: 'engine' });
    await flushPromises();
    expect(scm.history).toHaveBeenCalledTimes(2);
    settle({ ok: true, details: DETAILS });
    await flushPromises();
    expect(lastUpdate(shell)).toMatchObject({ hash: hash(2), view: { details: { state: 'ready', details: DETAILS } } });
    expect(scm.commitDetails).toHaveBeenCalledTimes(1);
  });

  it('sends the open card its commit\'s new refs after a reload that keeps it', async () => {
    const scm = scmWith(page(MERGED));
    const { wrapper, shell } = await mountGraph(scm);
    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    vi.mocked(shell.updateCommitFlyout).mockClear();
    vi.mocked(scm.history).mockResolvedValue(page([commit(9, [1], 'On top', [MAIN]), { ...MERGED[0]!, refs: [] }, ...MERGED.slice(1)]));
    scm.artifactsChanged({ repoId: 'r1', groups: ['branches'], refs: 'engine' });
    await flushPromises();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(lastUpdate(shell)).toMatchObject({ hash: hash(1), view: { commit: { hash: hash(1), refs: [] } } });
  });

  it('says once, politely, that the details opened and Tab reaches them; moving the card along says nothing more', async () => {
    const { wrapper } = await mountGraph(scmWith(page(MERGED)));
    const region = () => wrapper.get('[data-testid="graph-flyout-announcement"]');
    expect(region().attributes('role')).toBe('status');
    expect(region().text()).toBe('');
    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    expect(region().text()).toBe('Commit details open. Press Tab to move into them, Escape to close them.');
    await tree(wrapper).trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(region().text()).toBe('Commit details open. Press Tab to move into them, Escape to close them.');
  });

  it('moves the card along with ArrowUp and ArrowDown, replacing it in place, and opens none while it is closed', async () => {
    const { wrapper, shell } = await mountGraph(scmWith(page(MERGED)));
    await graphRows(wrapper)[1]!.trigger('click');
    await flushPromises();
    const first = vi.mocked(shell.commitFlyout).mock.results[0]!.value as Promise<unknown>;
    await tree(wrapper).trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    await expect(first).resolves.toEqual({ reason: 'replaced' });
    expect(shell.commitFlyouts.map((request) => request.hash)).toEqual([hash(2), hash(3)]);
    expect(graphRows(wrapper)[2]!.attributes('data-open')).toBe('true');
    expect(graphRows(wrapper)[1]!.attributes('data-open')).toBeUndefined();
    await tree(wrapper).trigger('keydown', { key: 'ArrowUp' });
    await flushPromises();
    expect(shell.commitFlyouts.map((request) => request.hash)).toEqual([hash(2), hash(3), hash(2)]);

    shell.closeFlyout({ reason: 'focusLost' });
    await flushPromises();
    await tree(wrapper).trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(shell.commitFlyouts).toHaveLength(3);
  });

  it('enters the card on Tab from the row\'s last stop, its last ref badge, and never on Shift+Tab', async () => {
    const feature = { id: 'refs/heads/feat', name: 'feat', kind: 'branch' as const, current: false };
    const { wrapper, shell } = await mountGraph(scmWith(page([commit(1, [2], 'Add request id'), commit(2, [], 'Start', [feature])])));
    await tree(wrapper).trigger('keydown', { key: 'Tab' });
    expect(shell.focusCommitFlyout).not.toHaveBeenCalled();
    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    await graphRows(wrapper)[0]!.trigger('keydown', { key: 'Tab', shiftKey: true });
    expect(shell.focusCommitFlyout).not.toHaveBeenCalled();
    await graphRows(wrapper)[0]!.trigger('keydown', { key: 'Tab' });
    expect(shell.focusCommitFlyout).toHaveBeenCalledTimes(1);

    await graphRows(wrapper)[1]!.trigger('click');
    await flushPromises();
    await graphRows(wrapper)[1]!.trigger('keydown', { key: 'Tab' });
    expect(shell.focusCommitFlyout).toHaveBeenCalledTimes(1);
    await wrapper.get('[data-testid="graph-badge"][data-ref="refs/heads/feat"]').trigger('keydown', { key: 'Tab' });
    expect(shell.focusCommitFlyout).toHaveBeenCalledTimes(2);
  });

  it('gives the row focus back when the card closes by Escape or ×, and leaves focus alone when it closes otherwise', async () => {
    const { wrapper, shell } = await mountGraph(scmWith(page(MERGED)));
    await graphRows(wrapper)[2]!.trigger('click');
    await flushPromises();
    (document.activeElement as HTMLElement | null)?.blur();
    shell.closeFlyout({ reason: 'escape' });
    await flushPromises();
    expect(document.activeElement).toBe(graphRows(wrapper)[2]!.element);
    expect(graphRows(wrapper)[2]!.attributes('data-open')).toBeUndefined();

    await graphRows(wrapper)[1]!.trigger('click');
    await flushPromises();
    (document.activeElement as HTMLElement | null)?.blur();
    shell.closeFlyout({ reason: 'focusLost' });
    await flushPromises();
    expect(document.activeElement).toBe(document.body);
    expect(graphRows(wrapper)[1]!.attributes('data-open')).toBeUndefined();
  });

  it('closes on a press outside the commit rows, on Escape in the history, when the sidebar hides and when the Graph is hidden', async () => {
    const { wrapper, shell } = await mountGraph(scmWith(page(MERGED)));
    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    // a press on another commit row switches the card rather than closing it
    graphRows(wrapper)[1]!.element.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(shell.closeCommitFlyout).not.toHaveBeenCalled();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(shell.closeCommitFlyout).toHaveBeenCalledTimes(1);
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(shell.closeCommitFlyout).toHaveBeenCalledTimes(1);

    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    await tree(wrapper).trigger('keydown', { key: 'Escape' });
    expect(shell.closeCommitFlyout).toHaveBeenCalledTimes(2);

    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    await wrapper.setProps({ sidebarShown: false });
    expect(shell.closeCommitFlyout).toHaveBeenCalledTimes(3);

    await wrapper.setProps({ sidebarShown: true });
    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    await wrapper.setProps({ collapsed: true });
    expect(shell.closeCommitFlyout).toHaveBeenCalledTimes(4);
  });

  it('closes when shell focus leaves the history, into the Graph\'s own header too, and stays open while it moves among the rows', async () => {
    const { wrapper, shell } = await mountGraph(scmWith(page(MERGED)));
    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    (graphRows(wrapper)[1]!.element as HTMLElement).focus();
    expect(shell.closeCommitFlyout).not.toHaveBeenCalled();
    // Shift+Tab from the history reaches the header's actions
    (wrapper.get('[data-testid="graph-refresh"]').element as HTMLElement).focus();
    expect(shell.closeCommitFlyout).toHaveBeenCalledTimes(1);
  });

  // forward, the tools dock moves focus on past the Graph pane (tools-dock.test.ts)
  it('takes focus back from the card backward to the commit\'s row, and only for the commit it shows', async () => {
    const { wrapper, shell } = await mountGraph(scmWith(page(MERGED)));
    await graphRows(wrapper)[2]!.trigger('click');
    await flushPromises();
    const row = graphRows(wrapper)[2]!.element as HTMLElement;
    row.blur();

    shell.commitFlyoutLeft({ repoId: 'r1', hash: hash(1), direction: 'backward' });
    await flushPromises();
    expect(document.activeElement).not.toBe(row);

    shell.commitFlyoutLeft({ repoId: 'r1', hash: hash(3), direction: 'backward' });
    await flushPromises();
    expect(document.activeElement).toBe(row);
    expect(shell.closeCommitFlyout).not.toHaveBeenCalled();
  });

  it('closes when another repository shows, and when the section goes', async () => {
    const other = { ...ROOT, repoId: 'r2', label: 'other', root: '/w/other' };
    const scm = fakeScmApi({ views: [view({ repos: [ROOT, other] })], snapshots: [snapshot, { ...snapshot, repoId: 'r2' }], decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE });
    vi.mocked(scm.history).mockResolvedValue(page(MERGED));
    const { wrapper, shell } = await mountGraph(scm);
    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    scm.pushView(view({ repos: [ROOT, other], selectedRepoId: 'r2' }));
    await flushPromises();
    expect(shell.closeCommitFlyout).toHaveBeenCalledTimes(1);

    await graphRows(wrapper)[0]!.trigger('click');
    await flushPromises();
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    expect(shell.closeCommitFlyout).toHaveBeenCalledTimes(2);
  });

  // a large commit's view is up to 10,000 files and a 64K message, which main parses again on every update
  it('sends only the moved anchor, once a frame, as the history scrolls, and the view only when its content changed', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset['testid'] === 'graph-tree' ? new DOMRect(0, 100, 300, 400) : new DOMRect(0, 0, 300, 800);
    });
    const { wrapper, shell } = await mountGraph(scmWith(page(MERGED)));
    await graphRows(wrapper)[2]!.trigger('click');
    await flushPromises();
    vi.mocked(shell.updateCommitFlyout).mockClear();
    const opened = shell.commitFlyouts[0]!.anchor;
    (tree(wrapper).element as HTMLElement).scrollTop = 10;
    await tree(wrapper).trigger('scroll');
    await tree(wrapper).trigger('scroll');
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(shell.updateCommitFlyout).not.toHaveBeenCalled();
    expect(vi.mocked(shell.moveCommitFlyout).mock.calls).toEqual([[{ repoId: 'r1', hash: hash(3), anchor: { ...opened, row: { ...opened.row, y: opened.row.y - 10 } } }]]);
    // a frame that moved nothing sends nothing
    await tree(wrapper).trigger('scroll');
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(shell.moveCommitFlyout).toHaveBeenCalledTimes(1);
    expect(shell.updateCommitFlyout).not.toHaveBeenCalled();
  });
});

describe('the ref picker', () => {
  const REFS = [{ id: 'refs/heads/main', name: 'main' }, { id: 'refs/heads/feat', name: 'feat' }, { id: 'refs/tags/v1', name: 'v1' }];
  const mountPicker = (selected: GraphRefChoice): VueWrapper => {
    const wrapper = mount(RefPicker, { props: { request: { kind: 'refPicker', anchor: { x: 10, y: 10, width: 40, height: 20 }, refs: REFS, selected, failed: false, omitted: 0 } }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    return wrapper;
  };
  const optionOf = (wrapper: VueWrapper, item: string) => wrapper.get(`[data-testid="graph-ref-option"][data-item="${item}"]`);

  it('checks the current choice, clears Auto when a ref is picked, and answers the refs picked', async () => {
    const wrapper = mountPicker('auto');
    await flushPromises();
    expect(optionOf(wrapper, 'auto').attributes('aria-selected')).toBe('true');
    expect(optionOf(wrapper, 'auto').attributes('aria-label')).toBe('Auto, current branch, its upstream and base');
    await optionOf(wrapper, 'refs/heads/feat').trigger('click');
    await optionOf(wrapper, 'refs/tags/v1').trigger('click');
    expect(optionOf(wrapper, 'auto').attributes('aria-selected')).toBe('false');
    await wrapper.get('[data-testid="graph-ref-ok"]').trigger('click');
    expect(wrapper.emitted('answer')).toEqual([[{ kind: 'refPicker', choice: ['refs/heads/feat', 'refs/tags/v1'] }]]);
  });

  it('says when refs could not be read and how many the list left out, whatever the filter', async () => {
    const wrapper = mount(RefPicker, { props: { request: { kind: 'refPicker', anchor: { x: 10, y: 10, width: 40, height: 20 }, refs: REFS, selected: 'auto', failed: true, omitted: 3 } }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();
    expect(wrapper.get('[data-testid="graph-ref-failed"]').text()).toBe('Some references could not be loaded.');
    expect(wrapper.get('[data-testid="graph-ref-omitted"]').text()).toBe('3 more references not shown');
    await wrapper.get('[data-testid="graph-ref-filter"]').setValue('zzz');
    expect(wrapper.find('[data-testid="graph-ref-omitted"]').exists()).toBe(true);
    const plain = mountPicker('auto');
    await flushPromises();
    expect(plain.find('[data-testid="graph-ref-failed"]').exists()).toBe(false);
    expect(plain.find('[data-testid="graph-ref-omitted"]').exists()).toBe(false);
  });

  it('answers Auto when nothing is left picked, and Space toggles the active option from the filter', async () => {
    const wrapper = mountPicker(['refs/heads/main']);
    await flushPromises();
    const filter = wrapper.get('[data-testid="graph-ref-filter"]');
    await filter.setValue('feat');
    await filter.trigger('keydown', { key: ' ' });
    expect(optionOf(wrapper, 'refs/heads/feat').attributes('aria-selected')).toBe('true');
    await filter.trigger('keydown', { key: ' ' });
    await filter.setValue('main');
    await filter.trigger('keydown', { key: ' ' });
    await filter.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('answer')).toEqual([[{ kind: 'refPicker', choice: 'auto' }]]);
  });
});

describe('the commit details card\'s CI line', () => {
  const details = { hash: hash(2), parents: [hash(3), hash(4)], message: 'Merge', messageTruncated: false, author: 'Ada', email: 'a@x', authorDate: NOW, files: [], filesTruncated: false };
  const PASSED = { status: 'ready' as const, pipeline: { id: 99_001, number: 4312, state: 'passed' as const, serverName: 'gitlab.indigital.gr', kind: 'gitlab' as const } };
  const lastView = (shell: FakeShellApi) => vi.mocked(shell.updateCommitFlyout).mock.calls.at(-1)?.[0].view ?? shell.commitFlyouts.at(-1)!.view;

  async function openWith(answer: (shell: FakeShellApi) => void): Promise<{ wrapper: VueWrapper; shell: FakeShellApi; scm: FakeScmApi }> {
    const scm = scmWith(page(MERGED));
    vi.mocked(scm.commitDetails).mockResolvedValue({ ok: true, details });
    const shell = fakeShellApi();
    // a remote on a server with an account: CI is read only then
    shell.forge.contexts.set('r1', { kind: 'gitlab', serverName: 'gitlab.indigital.gr', showAvatars: false });
    answer(shell);
    const { wrapper } = await mountGraph(scm, {}, shell);
    await graphRows(wrapper)[1]!.trigger('click');
    await flushPromises();
    return { wrapper, shell, scm };
  }

  it('sends the card the status loading, then the pipeline, with the server\'s kind for its links', async () => {
    let settle!: (status: Awaited<ReturnType<FakeShellApi['forge']['commitStatus']>>) => void;
    const { shell } = await openWith((api) => vi.mocked(api.forge.commitStatus).mockImplementation(() => new Promise((resolve) => (settle = resolve))));
    expect(shell.forge.commitStatus).toHaveBeenCalledWith('r1', hash(2), false);
    expect(lastView(shell)).toMatchObject({ status: { status: 'loading' }, forgeKind: 'gitlab' });
    settle(PASSED);
    await flushPromises();
    expect(lastView(shell)).toMatchObject({ status: PASSED, forgeKind: 'gitlab' });
  });

  it('reads the status again for the card\'s Try again, which main relays, and only for the open commit', async () => {
    const { shell } = await openWith((api) => vi.mocked(api.forge.commitStatus).mockResolvedValueOnce({ status: 'error', message: 'gitlab.indigital.gr did not answer. CI status and merge request are not shown.' }));
    expect(lastView(shell).status).toEqual({ status: 'error', message: 'gitlab.indigital.gr did not answer. CI status and merge request are not shown.' });
    vi.mocked(shell.forge.commitStatus).mockResolvedValueOnce({ status: 'ready', pipeline: { id: 1, number: 4312, state: 'failed', serverName: 'gitlab.indigital.gr', kind: 'gitlab' } });
    shell.commitFlyoutRetry({ repoId: 'r1', hash: hash(3) });
    await flushPromises();
    expect(shell.forge.commitStatus).toHaveBeenCalledTimes(1);
    shell.commitFlyoutRetry({ repoId: 'r1', hash: hash(2) });
    await flushPromises();
    expect(shell.forge.commitStatus).toHaveBeenLastCalledWith('r1', hash(2), true);
    expect(lastView(shell).status).toMatchObject({ status: 'ready', pipeline: { number: 4312, state: 'failed' } });
  });

  // a CI status can change, so an answer a reload overtook is dropped, and the open card reads it again
  it('reads the status again when a reload drops its answer, so the card never stays on Checking', async () => {
    let settle!: (status: Awaited<ReturnType<FakeShellApi['forge']['commitStatus']>>) => void;
    const { shell, scm } = await openWith((api) => vi.mocked(api.forge.commitStatus).mockImplementationOnce(() => new Promise((resolve) => (settle = resolve))).mockResolvedValue(PASSED));
    expect(lastView(shell)).toMatchObject({ status: { status: 'loading' } });
    scm.artifactsChanged({ repoId: 'r1', groups: ['branches'], refs: 'engine' });
    await flushPromises();
    settle({ status: 'ready', pipeline: { ...PASSED.pipeline, state: 'running' } });
    await flushPromises();
    expect(shell.forge.commitStatus).toHaveBeenCalledTimes(2);
    expect(lastView(shell)).toMatchObject({ status: PASSED });
  });

  it('says the status could not be read when main refuses the read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { shell } = await openWith((api) => vi.mocked(api.forge.commitStatus).mockRejectedValue(new Error('refused')));
    expect(logged).toHaveBeenCalledWith('[ci] main refused the commit status', expect.any(Error));
    expect(lastView(shell).status).toEqual({ status: 'error', message: 'Damocles could not read this commit\'s CI status.' });
  });

  it('sends no CI line without an account for the server, or without a pipeline', async () => {
    const noServer = await openWith((api) => api.forge.contexts.delete('r1'));
    expect(noServer.shell.forge.commitStatus).not.toHaveBeenCalled();
    expect(lastView(noServer.shell)).toMatchObject({ status: null });
    expect(lastView(noServer.shell).forgeKind).toBeUndefined();
    const noPipeline = await openWith((api) => vi.mocked(api.forge.commitStatus).mockResolvedValue({ status: 'none' }));
    expect(lastView(noPipeline.shell)).toMatchObject({ status: null });
  });
});
