// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { DEFAULT_DOCK_LAYOUT, type ShellDockLayout, type ShellHost, type ShellSidebarLayout, type ShellState } from '../../preload/shell-channels';
import type { OverlayMenuItem, OverlayRequest } from '../../preload/overlay-channels';
import type { ScmHistoryResult, ScmRepoSnapshot, ScmView } from '../../preload/scm-channels';
import type { PortRow } from '../../preload/ports-channels';
import Sidebar from '../components/Sidebar.vue';
import { shellI18n } from '../i18n';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { CHAT_LIST_STORE, createChatListStore } from '../chat-list-store';
import { COMMIT_VARIANTS } from '../scm/scm-menus';
import { overflowTools } from '../components/tools-dock';
import { FakeResizeObserver, fakePortsApi, fakeScmApi, fakeShellApi, NO_CLONE, PAGE_PROVIDE, SCM_SETTINGS, STATE, type FakeScmApi, type FakeShellApi } from './fakes';

const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const VIEW: ScmView = {
  projectKey: 'p1',
  state: 'ready',
  repos: [{ repoId: 'r1', label: 'alpha', displayPath: '/w/alpha', kind: 'nested', root: '/w/alpha' }],
  selectedRepoId: 'r1',
  closedCount: 0,
  unsafePaths: [],
  parentCount: 0,
};
const SNAPSHOT: ScmRepoSnapshot = {
  repoId: 'r1',
  projectKey: 'p1',
  head: { type: 'branch', name: 'main' },
  commit: { hash: 'h1', subject: 'Initial commit' },
  operation: null,
  groups: { merge: [], index: [], workingTree: [{ path: 'a.ts', status: 'MODIFIED', letter: 'M', tone: 'modified', strike: false }], untracked: [] },
  tooManyChanges: false,
  busy: false,
  upstream: null,
  remotes: [],
  running: null,
  lastRemote: null,
  revision: 0,
};

const HOST: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'connected', signInNeeded: false };
const PORT: PortRow = { key: 'localhost:8000', remoteHost: 'localhost', remotePort: 8000, localPort: 8000, state: 'forwarded', liveConnections: 0, origin: 'auto', onDetect: 'notify' };
const REMOTE_PROJECT = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh' as const, key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux' as const, connection: 'connected' as const, trash: false };

interface Mounted {
  readonly wrapper: VueWrapper;
  readonly api: FakeShellApi;
  readonly scm: FakeScmApi;
}

async function mountSidebar(dock: Partial<ShellDockLayout> = {}, state: Partial<ShellState> = {}, api: FakeShellApi = fakeShellApi(), history?: ScmHistoryResult): Promise<Mounted> {
  const scm = fakeScmApi({ views: [VIEW], snapshots: [SNAPSHOT], decorations: [], settings: SCM_SETTINGS, clone: NO_CLONE });
  if (history) vi.mocked(scm.history).mockResolvedValue(history);
  const store = createScmStore(scm);
  await store.start();
  const shown: ShellState = { ...STATE, ...state, layout: { ...STATE.layout, dock: { ...DEFAULT_DOCK_LAYOUT, ...dock } } };
  const wrapper = mount(Sidebar, {
    props: { api, state: shown },
    global: { plugins: [shellI18n], provide: { ...PAGE_PROVIDE, [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: store, [CHAT_LIST_STORE as symbol]: createChatListStore(api) } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, api, scm };
}

const tabs = (wrapper: VueWrapper) => wrapper.findAll('[role="tab"]');
// a tab's text less what is hidden from assistive technology, as its accessible name reads
const nameOf = (element: Element): string => {
  const copy = element.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"], [hidden]')) hidden.remove();
  return copy.textContent!.trim();
};
const tab = (wrapper: VueWrapper, tool: string) => wrapper.get(`[role="tab"][data-dock-tool="${tool}"]`);
const pane = (wrapper: VueWrapper, tool: string) => wrapper.get<HTMLElement>(`section[data-dock-tool="${tool}"]`);
const paneShown = (wrapper: VueWrapper, tool: string): boolean => pane(wrapper, tool).element.style.display !== 'none';
const roving = (wrapper: VueWrapper): Array<string | undefined> => tabs(wrapper).filter((each) => each.attributes('tabindex') === '0').map((each) => each.attributes('data-dock-tool'));
// A flex row: the strip takes `room` px less the 40px "+N" while it shows, the fold chevron 24px after them; every tab is
// 40px with 2px between (mirrored: from the right). The default room fits two tabs beside "+N".
const MORE_PX = 40;
async function layoutStrip(wrapper: VueWrapper, tools: readonly string[], { room = 140, mirrored = false } = {}): Promise<void> {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = (px: number) => ({ width: px, left: 0, right: px }) as DOMRect;
    switch (this.dataset.testid) {
      case 'tools-dock-row': return width(room + 24);
      case 'tools-dock-fold': return width(24);
      case 'tools-dock-more':
      case 'tools-dock-more-copy': return width(MORE_PX);
    }
    if (this.getAttribute('role') === 'tablist') return width(room - (document.querySelector('[data-testid="tools-dock-more"]') ? MORE_PX : 0));
    const at = tools.indexOf(this.dataset.dockTool ?? '');
    if (at < 0) return width(0);
    return (mirrored ? { width: 40, left: 160 - at * 42, right: 200 - at * 42 } : { width: 40, left: at * 42, right: at * 42 + 40 }) as DOMRect;
  });
  const face = wrapper.get('span[data-dock-tool]').element;
  const observer = FakeResizeObserver.instances.find((each) => each.observed.includes(face))!;
  (observer.callback as (entries: unknown[]) => void)([]);
  await flushPromises();
}
const reported = (api: FakeShellApi): ShellSidebarLayout => vi.mocked(api.reportSidebarLayout).mock.lastCall![0];
const lastMenu = (api: FakeShellApi): Extract<OverlayRequest, { kind: 'menu' }> => {
  const request = api.overlayRequests.at(-1);
  if (request?.kind !== 'menu') throw new Error('no menu was asked for');
  return request;
};
const labels = (items: readonly OverlayMenuItem[]): string[] => items.map((item) => (item.kind === 'separator' ? '-' : item.label));

async function press(key: string): Promise<void> {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await flushPromises();
}

describe('the tools dock tabs', () => {
  it('lists the tools as tabs named by their short labels in a "Tools" tab list, Ports only for a remote project', async () => {
    const { wrapper } = await mountSidebar();
    expect(wrapper.get('[role="tablist"]').attributes('aria-label')).toBe('Tools');
    expect(tabs(wrapper).map((each) => nameOf(each.element))).toEqual(['Files', 'Changes', 'Graph', 'Repos', 'Search']);
    expect(tab(wrapper, 'files').attributes('aria-selected')).toBe('true');
    expect(tab(wrapper, 'scm').attributes('aria-selected')).toBe('false');
    expect(wrapper.find('[data-dock-tool="ports"]').exists()).toBe(false);

    const api = fakeShellApi([], { ports: fakePortsApi(async () => ({ hostId: 'h1', autoForwardMode: 'all', autoForward: true, connected: true, rows: [] })) });
    const remote = await mountSidebar({}, { hosts: [HOST], projects: [REMOTE_PROJECT], selected: { projectKey: REMOTE_PROJECT.key, chatId: 'c1' } }, api);
    expect(tabs(remote.wrapper).map((each) => nameOf(each.element))).toEqual(['Files', 'Changes', 'Graph', 'Repos', 'Search', 'Ports']);
    expect(pane(remote.wrapper, 'ports').attributes('aria-label')).toBe('Ports');
  });

  it('shows the first visible tab for a stored open Ports tab on a local project, and stores nothing for it', async () => {
    const { wrapper, api } = await mountSidebar({ open: 'ports' });
    expect(tab(wrapper, 'files').attributes('aria-selected')).toBe('true');
    expect(paneShown(wrapper, 'files')).toBe(true);
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  // on the sidebar's container (sb): no tab labels below 17rem, the open tab's from 17rem, every one from 24rem
  it('shows the open tab\'s label from 17rem of sidebar and every tab\'s from 24rem, keeping each in the tab\'s name below', async () => {
    const { wrapper } = await mountSidebar();
    const label = (tool: string) => tab(wrapper, tool).get('[data-testid="tools-dock-label"]');
    expect(label('files').classes()).toEqual(expect.arrayContaining(['sr-only', '@min-[17rem]/sb:not-sr-only']));
    expect(label('files').classes()).not.toContain('@min-[24rem]/sb:not-sr-only');
    for (const tool of ['scm', 'graph', 'repos', 'search']) {
      expect(label(tool).classes(), tool).toEqual(expect.arrayContaining(['sr-only', '@min-[24rem]/sb:not-sr-only']));
      expect(label(tool).classes(), tool).not.toContain('@min-[17rem]/sb:not-sr-only');
    }
    expect(wrapper.get('[data-testid="sidebar"]').classes()).toContain('@container/sb');
  });

  it('keeps the change count in a description, outside the tab name', async () => {
    const { wrapper } = await mountSidebar();
    const changes = tab(wrapper, 'scm');
    const count = changes.get('[data-testid="tools-dock-count"]');
    expect(count.text()).toBe('1');
    expect(count.attributes('aria-hidden')).toBe('true');
    expect(nameOf(changes.element)).toBe('Changes');
    expect(document.getElementById(changes.attributes('aria-describedby')!)!.textContent).toBe('1 change');
  });

  it('puts a pane\'s Split below… first in the tab order, so Tab from it reaches the actions it reveals', async () => {
    const { wrapper } = await mountSidebar();
    const header = pane(wrapper, 'files').get('[data-testid="sidebar-section-header"]').element;
    const focusable = [...header.querySelectorAll<HTMLElement>('button')];
    expect(focusable[0]!.getAttribute('data-testid')).toBe('tool-pane-split');
    expect(focusable.slice(1).map((button) => button.getAttribute('data-testid'))).toEqual(['files-new-file', 'files-new-folder', 'files-copy-here', 'files-collapse-all']);
  });

  it('opens a tab on click, folds the dock on the open tab, and unfolds it with the chevron', async () => {
    const { wrapper, api } = await mountSidebar();
    await tab(wrapper, 'scm').trigger('click');
    expect(reported(api).dock).toMatchObject({ open: 'scm', folded: false });
    expect(paneShown(wrapper, 'scm')).toBe(true);
    expect(paneShown(wrapper, 'files')).toBe(false);

    await tab(wrapper, 'scm').trigger('click');
    expect(reported(api).dock).toMatchObject({ open: 'scm', folded: true });
    expect(paneShown(wrapper, 'scm')).toBe(false);
    const chevron = wrapper.get('[data-testid="tools-dock-fold"]');
    expect(chevron.attributes('aria-label')).toBe('Unfold tools');
    expect(chevron.attributes('aria-expanded')).toBe('false');

    await chevron.trigger('click');
    expect(reported(api).dock.folded).toBe(false);
    expect(chevron.attributes('aria-label')).toBe('Fold tools');
    expect(paneShown(wrapper, 'scm')).toBe(true);
  });

  it('moves focus between the tabs with Left, Right, Home and End, one tab in the tab order, without opening any', async () => {
    const { wrapper, api } = await mountSidebar();
    (tab(wrapper, 'files').element as HTMLElement).focus();
    await press('ArrowRight');
    expect(document.activeElement).toBe(tab(wrapper, 'scm').element);
    expect(tabs(wrapper).filter((each) => each.attributes('tabindex') === '0').map((each) => each.attributes('data-dock-tool'))).toEqual(['scm']);
    await press('ArrowLeft');
    await press('ArrowLeft');
    expect(document.activeElement).toBe(tab(wrapper, 'search').element);
    await press('Home');
    expect(document.activeElement).toBe(tab(wrapper, 'files').element);
    await press('End');
    expect(document.activeElement).toBe(tab(wrapper, 'search').element);
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  it('lists the tabs that do not fit and the hidden tabs in "+N", and opens the one picked', async () => {
    const { wrapper, api } = await mountSidebar({ hidden: ['graph'] });
    await layoutStrip(wrapper, ['files', 'scm', 'repos', 'search']);

    expect(tabs(wrapper).map((each) => nameOf(each.element))).toEqual(['Files', 'Changes']);
    const more = wrapper.get('[data-testid="tools-dock-more"]');
    expect(more.text()).toBe('+3');
    // the accessible name holds the visible count (WCAG 2.5.3 Label in Name)
    expect(more.attributes('aria-label')).toBe('+3 more tools');
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(more.attributes('aria-label')).toBe('+3 ακόμη εργαλεία');
    shellI18n.global.locale.value = 'en';
    await flushPromises();
    api.answerNext({ kind: 'menu', itemId: 'graph' });
    await more.trigger('click');
    await flushPromises();
    expect(lastMenu(api).label).toBe('More tools');
    expect(labels(lastMenu(api).items)).toEqual(['Repos', 'Search', 'Graph (hidden)']);
    expect(reported(api).dock).toMatchObject({ open: 'graph', hidden: [] });
  });

  // the room is the strip's without "+N", so what fits never depends on whether "+N" showed before
  it('puts every tab back on the strip once the sidebar widens to fit them all again', async () => {
    const { wrapper } = await mountSidebar();
    const tools = ['files', 'scm', 'graph', 'repos', 'search'];
    await layoutStrip(wrapper, tools);
    expect(wrapper.find('[data-testid="tools-dock-more"]').exists()).toBe(true);
    // all five need 208px: room for them alone, not beside "+N"
    await layoutStrip(wrapper, tools, { room: 210 });
    expect(tabs(wrapper).map((each) => each.attributes('data-dock-tool'))).toEqual(tools);
    expect(wrapper.find('[data-testid="tools-dock-more"]').exists()).toBe(false);
  });

  // below 17rem no tab shows a label, so opening another tab changes no tab's width and nothing is measured again
  it('puts a tab picked from "+N" on the strip, selected, in the tab order and focused', async () => {
    const { wrapper, api } = await mountSidebar({ hidden: ['graph'] });
    await layoutStrip(wrapper, ['files', 'scm', 'repos', 'search']);
    api.answerNext({ kind: 'menu', itemId: 'search' });
    await wrapper.get('[data-testid="tools-dock-more"]').trigger('click');
    await flushPromises();
    expect(reported(api).dock.open).toBe('search');
    expect(tabs(wrapper).map((each) => each.attributes('data-dock-tool'))).toEqual(['files', 'search']);
    expect(tab(wrapper, 'search').attributes('aria-selected')).toBe('true');
    expect(roving(wrapper)).toEqual(['search']);
    expect(document.activeElement).toBe(tab(wrapper, 'search').element);
    expect(labels(lastMenu(api).items)).toEqual(['Repos', 'Search', 'Graph (hidden)']);
    await wrapper.get('[data-testid="tools-dock-more"]').trigger('click');
    await flushPromises();
    expect(labels(lastMenu(api).items)).toEqual(['Changes', 'Repos', 'Graph (hidden)']);
  });

  it('marks the open tab expanded while the dock shows its pane, and keeps it selected while folded', async () => {
    const { wrapper } = await mountSidebar();
    expect(tab(wrapper, 'files').attributes('aria-expanded')).toBe('true');
    expect(tab(wrapper, 'scm').attributes('aria-expanded')).toBeUndefined();
    const selectedLook = tab(wrapper, 'files').classes().filter((name) => !tab(wrapper, 'scm').classes().includes(name));
    expect(selectedLook).toContain('font-semibold');
    await tab(wrapper, 'files').trigger('click');
    expect(tab(wrapper, 'files').attributes('aria-expanded')).toBe('false');
    expect(tab(wrapper, 'files').attributes('aria-selected')).toBe('true');
    expect(tab(wrapper, 'files').classes()).toEqual(expect.arrayContaining(selectedLook));
  });

  it('reorders a tab dragged along the strip', async () => {
    const { wrapper, api } = await mountSidebar();
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    const pointer = (type: string, clientX: number): PointerEvent => new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientX });
    tab(wrapper, 'files').element.dispatchEvent(pointer('pointerdown', 10));
    window.dispatchEvent(pointer('pointermove', 20));
    window.dispatchEvent(pointer('pointermove', 1_000_000));
    window.dispatchEvent(pointer('pointerup', 1_000_000));
    await flushPromises();
    expect(reported(api).dock.order).toEqual(['scm', 'graph', 'repos', 'search', 'files', 'ports']);
  });
});

describe('overflowTools', () => {
  const tools = ['files', 'scm', 'graph', 'repos'] as const;
  const widths = new Map(tools.map((tool) => [tool, 40]));
  // four tabs need 166px; "+N" takes 30px and a 2px gap
  const fit = (room: number, more: { hiddenCount?: number; open?: (typeof tools)[number] } = {}) =>
    overflowTools({ tools, widths, gap: 2, room, moreRoom: 32, hiddenCount: more.hiddenCount ?? 0, open: more.open ?? 'files' });

  it('overflows nothing while every tab fits the whole room', () => {
    expect(fit(166)).toEqual([]);
  });

  it('reserves the room of "+N" once a tab does not fit', () => {
    // three tabs (124px) fit 130px alone, not beside "+N"
    expect(fit(130)).toEqual(['graph', 'repos']);
    expect(fit(124 + 32)).toEqual(['repos']);
  });

  it('reserves the room of "+N" for the hidden tools, which always need it', () => {
    expect(fit(166, { hiddenCount: 1 })).toEqual(['repos']);
    expect(fit(166 + 32, { hiddenCount: 1 })).toEqual([]);
  });

  it('never overflows the open tab', () => {
    expect(fit(130, { open: 'repos' })).toEqual(['scm', 'graph']);
    expect(fit(0, { open: 'repos' })).toEqual(['files', 'scm', 'graph']);
  });
});

describe('a mirrored tools dock', () => {
  // in a right-to-left page the strip runs from the right, and the gap between two tabs is measured the same
  it('fits the same tabs when the strip runs right to left', async () => {
    const { wrapper } = await mountSidebar({ hidden: ['graph'] });
    await layoutStrip(wrapper, ['files', 'scm', 'repos', 'search'], { mirrored: true });
    expect(tabs(wrapper).map((each) => nameOf(each.element))).toEqual(['Files', 'Changes']);
    expect(wrapper.get('[data-testid="tools-dock-more"]').text()).toBe('+3');
  });

  it('moves focus to the next tab with Left and the one before with Right', async () => {
    const { wrapper } = await mountSidebar();
    wrapper.get<HTMLElement>('[role="tablist"]').element.style.direction = 'rtl';
    (tab(wrapper, 'files').element as HTMLElement).focus();
    await press('ArrowLeft');
    expect(document.activeElement).toBe(tab(wrapper, 'scm').element);
    await press('ArrowRight');
    await press('ArrowRight');
    expect(document.activeElement).toBe(tab(wrapper, 'search').element);
  });
});

describe('the tab menu', () => {
  async function choose(wrapper: VueWrapper, api: FakeShellApi, tool: string, itemId: string): Promise<void> {
    api.answerNext({ kind: 'menu', itemId });
    await tab(wrapper, tool).trigger('contextmenu');
    await flushPromises();
  }

  it('offers Move left, Move right, Reset order, Split below, Hide tab and Fold tools', async () => {
    const { wrapper, api } = await mountSidebar();
    await tab(wrapper, 'scm').trigger('contextmenu');
    await flushPromises();
    expect(lastMenu(api).label).toBe('Changes tab');
    expect(labels(lastMenu(api).items)).toEqual(['Move left', 'Move right', 'Reset order', '-', 'Split below', '-', 'Hide Changes tab', 'Fold tools']);
    const disabled = lastMenu(api).items.flatMap((item) => (item.kind === 'item' && item.disabled ? [item.id] : []));
    expect(disabled).toEqual(['resetOrder']);
    // the open tab cannot split below itself
    await tab(wrapper, 'files').trigger('contextmenu');
    await flushPromises();
    expect(lastMenu(api).items.find((item) => item.kind === 'item' && item.id === 'split')).toMatchObject({ disabled: true });
  });

  it('moves a tab, resets the order and announces the move', async () => {
    const { wrapper, api } = await mountSidebar();
    await choose(wrapper, api, 'scm', 'moveLeft');
    expect(reported(api).dock.order).toEqual(['scm', 'files', 'graph', 'repos', 'search', 'ports']);
    await flushPromises();
    expect(wrapper.get('[data-testid="tools-dock-move-announcement"]').text()).toBe('Changes moved to position 1 of 5');
    await choose(wrapper, api, 'graph', 'moveRight');
    expect(reported(api).dock.order).toEqual(['scm', 'files', 'repos', 'graph', 'search', 'ports']);
    await choose(wrapper, api, 'files', 'resetOrder');
    expect(reported(api).dock.order).toEqual(['files', 'scm', 'graph', 'repos', 'search', 'ports']);
  });

  it('splits a tool below the open one and unsplits it, and hides a tab', async () => {
    const { wrapper, api } = await mountSidebar();
    await choose(wrapper, api, 'search', 'split');
    expect(reported(api).dock.splits.map((split) => split.tool)).toEqual(['search']);
    expect(paneShown(wrapper, 'search')).toBe(true);
    expect(pane(wrapper, 'search').attributes('data-pane')).toBe('split');
    await choose(wrapper, api, 'search', 'unsplit');
    expect(reported(api).dock.splits).toEqual([]);
    expect(paneShown(wrapper, 'search')).toBe(false);

    await choose(wrapper, api, 'graph', 'hide');
    expect(reported(api).dock.hidden).toEqual(['graph']);
    expect(wrapper.find('[role="tab"][data-dock-tool="graph"]').exists()).toBe(false);
    await flushPromises();
    expect(wrapper.get('[data-testid="tools-dock-announcement"]').text()).toBe('Graph tab hidden. Show it again from More tools.');
    await choose(wrapper, api, 'files', 'fold');
    expect(reported(api).dock.folded).toBe(true);
  });
});

describe('the tool panes', () => {
  it('makes the open pane its tab\'s tab panel, names a split pane\'s region by the tool title, and keeps the sidebar theme scope on each body', async () => {
    const { wrapper } = await mountSidebar({ splits: [{ tool: 'graph', size: 100 }] });
    const files = pane(wrapper, 'files');
    expect(files.attributes('role')).toBe('tabpanel');
    expect(files.attributes('aria-labelledby')).toBe(tab(wrapper, 'files').attributes('id'));
    expect(tab(wrapper, 'files').attributes('aria-controls')).toBe(files.attributes('id'));
    expect(pane(wrapper, 'graph').attributes()).toMatchObject({ role: 'region', 'aria-label': 'Graph' });
    expect(wrapper.findAll('[role="tabpanel"]')).toHaveLength(1);
    await tab(wrapper, 'scm').trigger('click');
    expect(pane(wrapper, 'scm').attributes('aria-labelledby')).toBe(tab(wrapper, 'scm').attributes('id'));
    expect(pane(wrapper, 'files').attributes('role')).not.toBe('tabpanel');
    for (const section of wrapper.findAll('section[data-dock-tool]')) {
      expect(section.find('[data-theme-scope="sidebar"]').exists(), section.attributes('data-dock-tool')).toBe(true);
    }
  });

  // The body's reading-flow orders Tab by its flex items' `order`: a wrapper, a sibling or a display:contents node among them
  // would take a pane out of that order.
  it('keeps each pane a direct flex item of the dock body, in DOM order, drawn where its `order` puts it', async () => {
    const { wrapper } = await mountSidebar({ open: 'search', splits: [{ tool: 'files', size: 120 }] });
    const body = wrapper.get('[data-testid="tools-dock-body"]');
    expect(body.classes()).toEqual(expect.arrayContaining(['flex', '[reading-flow:flex-visual]']));
    const children = [...body.element.children] as HTMLElement[];
    expect(children.map((child) => `${child.tagName.toLowerCase()} ${child.dataset.dockTool}`)).toEqual(['section files', 'section scm', 'section graph', 'section repos', 'section search']);
    expect(children.map((child) => child.style.order)).toEqual(['1', '0', '0', '0', '0']);
    expect(children.filter((child) => child.style.display !== 'none').map((child) => child.dataset.dockTool)).toEqual(['files', 'search']);
  });

  it('draws a split pane\'s sash outside the box that clips the pane', async () => {
    const { wrapper } = await mountSidebar({ splits: [{ tool: 'search', size: 100 }] });
    const search = pane(wrapper, 'search');
    const clip = search.get('[data-testid="tool-pane-sash"]').element.closest('.overflow-clip');
    expect(clip === null || !search.element.contains(clip)).toBe(true);
  });

  it('hands focus to the tab of a pane unsplit from its header, else to the open tab', async () => {
    const { wrapper } = await mountSidebar({ splits: [{ tool: 'scm', size: 100 }, { tool: 'graph', size: 100 }] });
    await layoutStrip(wrapper, ['files', 'scm', 'graph', 'repos', 'search']);
    expect(tabs(wrapper).map((each) => each.attributes('data-dock-tool'))).toEqual(['files', 'scm']);
    const unsplit = async (tool: string): Promise<void> => {
      const button = pane(wrapper, tool).get<HTMLElement>('[data-testid="tool-pane-unsplit"]');
      button.element.focus();
      await button.trigger('click');
      await flushPromises();
    };
    await unsplit('scm');
    expect(document.activeElement).toBe(tab(wrapper, 'scm').element);
    expect(roving(wrapper)).toEqual(['scm']);
    // Graph is in "+N", so its tab cannot take focus
    await unsplit('graph');
    expect(document.activeElement).toBe(tab(wrapper, 'files').element);
    expect(roving(wrapper)).toEqual(['files']);
  });

  it('hands focus to the open tab once a tab is hidden', async () => {
    const { wrapper, api } = await mountSidebar();
    (tab(wrapper, 'files').element as HTMLElement).focus();
    api.answerNext({ kind: 'menu', itemId: 'hide' });
    await tab(wrapper, 'files').trigger('contextmenu');
    await flushPromises();
    expect(reported(api).dock).toMatchObject({ open: 'scm', hidden: ['files'] });
    expect(document.activeElement).toBe(tab(wrapper, 'scm').element);
    expect(roving(wrapper)).toEqual(['scm']);
  });

  it('marks "Split below…" expanded while its menu is up', async () => {
    const { wrapper, api } = await mountSidebar();
    let answer!: (value: { kind: 'dismissed' }) => void;
    vi.mocked(api.requestOverlay).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const split = pane(wrapper, 'files').get('[data-testid="tool-pane-split"]');
    expect(split.attributes('aria-expanded')).toBe('false');
    await split.trigger('click');
    expect(split.attributes('aria-expanded')).toBe('true');
    answer({ kind: 'dismissed' });
    await flushPromises();
    expect(split.attributes('aria-expanded')).toBe('false');
  });

  it('leaves a stored Ports split and hidden Ports tab out on a local project, storing nothing for them', async () => {
    const { wrapper, api } = await mountSidebar({ splits: [{ tool: 'ports', size: 100 }], hidden: ['ports', 'graph'] });
    expect(wrapper.find('[data-dock-tool="ports"]').exists()).toBe(false);
    expect(wrapper.findAll('section[data-dock-tool]').filter((each) => (each.element as HTMLElement).style.display !== 'none').map((each) => each.attributes('data-pane'))).toEqual(['open']);
    expect(wrapper.get('[data-testid="tools-dock-more"]').text()).toBe('+1');
    await wrapper.get('[data-testid="tools-dock-more"]').trigger('click');
    await flushPromises();
    expect(labels(lastMenu(api).items)).toEqual(['Graph (hidden)']);
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  it('hands focus to the Ports tab once the last forwarded port of the open pane is stopped', async () => {
    const ports = fakePortsApi(async () => ({ hostId: 'h1', autoForwardMode: 'all', autoForward: true, connected: true, rows: [PORT] }));
    const api = fakeShellApi([], { ports });
    const { wrapper } = await mountSidebar({ open: 'ports' }, { hosts: [HOST], projects: [REMOTE_PROJECT], selected: { projectKey: REMOTE_PROJECT.key, chatId: 'c1' } }, api);
    const row = pane(wrapper, 'ports').get<HTMLElement>('[data-testid="port-row"]');
    row.element.focus();
    await row.trigger('keydown', { key: 'Delete' });
    ports.push({ hostId: 'h1', autoForwardMode: 'all', autoForward: true, connected: true, rows: [] });
    await flushPromises();
    expect(document.activeElement).toBe(tab(wrapper, 'ports').element);
    expect(roving(wrapper)).toEqual(['ports']);
  });

  it('splits from the open pane\'s "Split below…" and unsplits from the split pane\'s header', async () => {
    const { wrapper, api } = await mountSidebar();
    const split = pane(wrapper, 'files').get('[data-testid="tool-pane-split"]');
    expect(split.attributes('aria-label')).toBe('Split below…');
    api.answerNext({ kind: 'menu', itemId: 'graph' });
    await split.trigger('click');
    await flushPromises();
    expect(lastMenu(api).label).toBe('Split below');
    expect(labels(lastMenu(api).items)).toEqual(['Changes', 'Graph', 'Repos', 'Search']);
    expect(reported(api).dock.splits.map((each) => each.tool)).toEqual(['graph']);

    const graph = pane(wrapper, 'graph');
    expect(graph.attributes('data-pane')).toBe('split');
    expect(graph.get('[data-testid="tool-pane-heading"]').text()).toBe('Graph');
    expect(graph.get('[data-testid="tool-pane-sash"]').attributes('aria-label')).toBe('Resize Graph');
    const unsplit = graph.get('[data-testid="tool-pane-unsplit"]');
    expect(unsplit.attributes('aria-label')).toBe('Unsplit Graph');
    await unsplit.trigger('click');
    expect(reported(api).dock.splits).toEqual([]);
  });

  // each header is container ph, and data-split lets a split pane's chip fold sooner
  it('marks only a split pane\'s header as split, and keeps a split title\'s icon alone below 12rem of header', async () => {
    const { wrapper } = await mountSidebar({ splits: [{ tool: 'search', size: 100 }] });
    const header = (tool: string) => pane(wrapper, tool).get('[data-testid="sidebar-section-header"]');
    for (const tool of ['files', 'search']) expect(header(tool).classes(), tool).toEqual(expect.arrayContaining(['@container/ph', 'group/ph']));
    expect(header('files').attributes('data-split')).toBeUndefined();
    expect(header('search').attributes('data-split')).toBe('true');
    expect(pane(wrapper, 'files').get('[data-testid="sidebar-section-title"]').classes()).not.toContain('@max-[12rem]/ph:sr-only');
    const title = pane(wrapper, 'search').get('[data-testid="sidebar-section-title"]');
    expect(title.classes()).toContain('@max-[12rem]/ph:sr-only');
    expect(pane(wrapper, 'search').attributes('aria-label')).toBe('Search');
    for (const control of ['[data-testid="tool-pane-unsplit"]', '[data-testid="tool-pane-split"]']) {
      const found = wrapper.find(`[data-testid="sidebar-section-header"] ${control}`);
      expect(found.classes(), control).toContain('shrink-0');
    }
  });

  it('resizes a split pane with its sash, the open pane taking what it leaves', async () => {
    const { wrapper, api } = await mountSidebar({ splits: [{ tool: 'search', size: 100 }] });
    const splitSize = FakeResizeObserver.instances.find((observer) => observer.observed[0]?.getAttribute('data-testid') === 'sidebar-split')!;
    (splitSize.callback as (entries: unknown[]) => void)([{ contentBoxSize: [{ inlineSize: 300, blockSize: 900 }] }]);
    await flushPromises();
    const sash = pane(wrapper, 'search').get('[data-testid="tool-pane-sash"]');
    expect(sash.attributes('aria-valuenow')).toBe('100');
    (sash.element as HTMLElement).focus();
    await sash.trigger('keydown', { key: 'ArrowUp' });
    expect(reported(api).dock.splits[0]!.size).toBeGreaterThan(100);
    expect(reported(api).dock.height).toBe(DEFAULT_DOCK_LAYOUT.height);
  });
});

// The panes keep their DOM order (Graph after Files) and show in the dock's, so focus goes on in the order on screen.
describe('Tab past the Graph\'s commit card', () => {
  const HASH = 'a'.repeat(40);
  const HISTORY: ScmHistoryResult = {
    ok: true,
    page: {
      commits: [{ hash: HASH, parents: [], author: 'Ada', email: 'ada@example.com', authorDate: Date.UTC(2026, 0, 10), subject: 'Initial commit', refs: [] }],
      load: { headRefs: { head: { id: 'refs/heads/main', name: 'main', revision: HASH } }, ahead: 0, behind: 0, resolvedRefs: ['refs/heads/main'] },
    },
  };

  async function leaveCardForward(dock: Partial<ShellDockLayout>): Promise<Mounted> {
    const mounted = await mountSidebar(dock, {}, fakeShellApi(), HISTORY);
    const row = pane(mounted.wrapper, 'graph').get<HTMLElement>('[data-testid="graph-row"]');
    await row.trigger('click');
    await flushPromises();
    row.element.focus();
    mounted.api.commitFlyoutLeft({ repoId: 'r1', hash: HASH, direction: 'forward' });
    await flushPromises();
    return mounted;
  }

  it('focuses the first stop of Files split below the Graph, which closes the card', async () => {
    const { wrapper, api } = await leaveCardForward({ open: 'graph', splits: [{ tool: 'files', size: 120 }] });
    expect(document.activeElement).toBe(pane(wrapper, 'files').get('[data-testid="tool-pane-unsplit"]').element);
    expect(api.closeCommitFlyout).toHaveBeenCalled();
  });

  it('focuses the first stop after the dock while the Graph is the last pane', async () => {
    const { wrapper, api } = await leaveCardForward({ open: 'files', splits: [{ tool: 'graph', size: 120 }] });
    expect(document.activeElement).toBe(wrapper.get('[data-testid="sidebar-sash"]').element);
    expect(api.closeCommitFlyout).toHaveBeenCalled();
  });
});

describe('a tool asking to be seen', () => {
  it('opens Files for Reveal in Files', async () => {
    const { wrapper, api } = await mountSidebar({ open: 'scm' });
    await (wrapper.vm as unknown as { revealFile: (file: { projectKey: string; relativePath: string }) => Promise<void> }).revealFile({ projectKey: 'p1', relativePath: '' });
    await flushPromises();
    expect(reported(api).dock.open).toBe('files');
  });

  it('opens Search for Find in Folder, and leaves a Search split where it is', async () => {
    const { api } = await mountSidebar();
    api.searchFocus({ replace: false, include: 'src' });
    await flushPromises();
    expect(reported(api).dock).toMatchObject({ open: 'search', folded: false });

    const split = await mountSidebar({ splits: [{ tool: 'search', size: 120 }] });
    split.api.searchFocus({ replace: false, include: 'src' });
    await flushPromises();
    expect(pane(split.wrapper, 'search').attributes('data-pane')).toBe('split');
    expect(paneShown(split.wrapper, 'search')).toBe(true);
    expect(split.api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  it('opens Changes for a Source control commit from the palette, unfolding the dock', async () => {
    const { api, scm } = await mountSidebar({ folded: true });
    scm.command({ command: 'commit', repoId: 'r1', variant: COMMIT_VARIANTS.commit });
    await flushPromises();
    expect(reported(api).dock).toMatchObject({ open: 'scm', folded: false });
  });
});
