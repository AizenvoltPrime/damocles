// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { MAX_REPOSITORY_ROW_ID_LENGTH, MAX_REPOSITORY_VIEW_STATES, SIDEBAR_SECTIONS, type ContentBounds, type DamoclesShellApi, type DesignFreeze, type ShellChat, type ShellEditorTab, type ShellHost, type ShellProject, type ShellRelocation, type ShellState } from '../../preload/shell-channels';
import type { OverlayRequest } from '../../preload/overlay-channels';
import type { RelocationStepName } from '../../../core/project-relocation/types';
import App from '../App.vue';
import ChatsSection from '../components/ChatsSection.vue';
import ProjectsSection from '../components/ProjectsSection.vue';
import Sidebar from '../components/Sidebar.vue';
import RepositoriesSection from '../scm/RepositoriesSection.vue';
import Sash from '../layout/Sash.vue';
import { shellI18n } from '../i18n';
import { OFFLINE_GRACE_MS } from '@shared/host-connection';
import { LAYOUT_SETTLED_EVENT, watchContentBounds } from '../content-bounds';
import { chatGroupOf, chatListRows, modelLabel, tagCounts } from '../chat-list';
import { avatarHue, avatarInitial } from '../project-avatar';
import { providerLogoSvg } from '@/components/icons/provider-logos';
import { DESIGN_STRIP } from '@/components/design/design-strip';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { markupSession, startMarkupSession, tabMarkupSessions } from '../editor/markup-session';
import { ensureTweaksSession, tweaksSession } from '../editor/tweaks-session';
import { EDITOR_STATE, FakeResizeObserver, PAGE_PROVIDE, STATE, chat, fakePortsApi, fakeShellApi } from './fakes';

// The sidebar's Files and Search sections read the editor store App provides.
const sidebarGlobal = (api: DamoclesShellApi) => ({ plugins: [shellI18n], provide: { ...PAGE_PROVIDE, [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: createScmStore(api.scm) } });

const mounted: Array<VueWrapper> = [];
function track<T extends VueWrapper>(wrapper: T): T {
  mounted.push(wrapper);
  return wrapper;
}

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('chat list helpers', () => {
  const now = new Date(2026, 4, 12, 9, 30);

  it('groups by local midnight into Today, Yesterday and Earlier', () => {
    expect(chatGroupOf(new Date(2026, 4, 12, 0, 0).getTime(), now)).toBe('today');
    expect(chatGroupOf(new Date(2026, 4, 11, 23, 59).getTime(), now)).toBe('yesterday');
    expect(chatGroupOf(new Date(2026, 4, 11, 0, 0).getTime(), now)).toBe('yesterday');
    expect(chatGroupOf(new Date(2026, 4, 10, 23, 59).getTime(), now)).toBe('earlier');
  });

  it('puts each group under one header, keeps the order inside a group and drops empty groups', () => {
    const rows = chatListRows([
      chat({ id: 'old', timestamp: new Date(2026, 3, 1).getTime() }),
      chat({ id: 'a', timestamp: new Date(2026, 4, 12, 9).getTime() }),
      chat({ id: 'b', timestamp: new Date(2026, 4, 12, 8).getTime() }),
    ], now);
    expect(rows.map((row) => (row.kind === 'group' ? `#${row.group}` : row.chat.id))).toEqual(['#today', 'a', 'b', '#earlier', 'old']);
  });

  it('nests a design chat under its parent row whatever its date, and keeps one with no listed parent at top level', () => {
    const rows = chatListRows([
      chat({ id: 'design', design: { parentId: 'parent' }, timestamp: new Date(2026, 4, 12, 9).getTime() }),
      chat({ id: 'other', timestamp: new Date(2026, 4, 12, 8).getTime() }),
      chat({ id: 'orphan', design: { parentId: 'deleted' }, timestamp: new Date(2026, 4, 12, 7).getTime() }),
      chat({ id: 'parent', timestamp: new Date(2026, 3, 1).getTime() }),
    ], now);
    expect(rows.map((row) => (row.kind === 'group' ? `#${row.group}` : `${row.nested ? '  ' : ''}${row.chat.id}`))).toEqual(['#today', 'other', 'orphan', '#earlier', 'parent', '  design']);
  });

  it("runs a parent's tree line on past every design chat but its last, where it ends", () => {
    const rows = chatListRows([
      chat({ id: 'first', design: { parentId: 'parent' }, timestamp: new Date(2026, 4, 12, 9).getTime() }),
      chat({ id: 'parent', timestamp: new Date(2026, 4, 12, 8).getTime() }),
      chat({ id: 'second', design: { parentId: 'parent' }, timestamp: new Date(2026, 4, 12, 7).getTime() }),
      chat({ id: 'third', design: { parentId: 'parent' }, timestamp: new Date(2026, 3, 1).getTime() }),
      chat({ id: 'other', timestamp: new Date(2026, 4, 12, 6).getTime() }),
      chat({ id: 'only', design: { parentId: 'other' }, timestamp: new Date(2026, 4, 12, 5).getTime() }),
      chat({ id: 'forked', design: {}, timestamp: new Date(2026, 4, 12, 4).getTime() }),
    ], now);
    expect(rows.flatMap((row) => (row.kind === 'chat' ? [`${row.chat.id}:${row.nested ?? 'top'}`] : []))).toEqual([
      'parent:top', 'first:continues', 'second:continues', 'third:ends', 'other:top', 'only:ends', 'forked:top',
    ]);
  });

  it('drops a date group whose only rows moved under a parent elsewhere', () => {
    const rows = chatListRows([
      chat({ id: 'design', design: { parentId: 'parent' }, timestamp: new Date(2026, 4, 11, 9).getTime() }),
      chat({ id: 'parent', timestamp: new Date(2026, 4, 12, 9).getTime() }),
    ], now);
    expect(rows.map((row) => (row.kind === 'group' ? `#${row.group}` : row.chat.id))).toEqual(['#today', 'parent', 'design']);
  });

  it('counts tags, most used first then alphabetical', () => {
    const counts = tagCounts([chat({ id: '1', tag: 'ui' }), chat({ id: '2', tag: 'bug' }), chat({ id: '3', tag: 'ui' }), chat({ id: '4', tag: 'api' }), chat({ id: '5' })]);
    expect(counts).toEqual([{ tag: 'ui', count: 2 }, { tag: 'api', count: 1 }, { tag: 'bug', count: 1 }]);
  });

  it('derives a stable avatar hue and initial from the project name', () => {
    expect(avatarHue('damocles')).toBe(avatarHue('damocles'));
    expect(avatarHue('damocles')).not.toBe(avatarHue('acme-api'));
    expect(avatarHue('x')).toBeGreaterThanOrEqual(0);
    expect(avatarHue('x')).toBeLessThan(360);
    expect(avatarInitial(' ελληνικά')).toBe('Ε');
    expect(avatarInitial('')).toBe('?');
  });

  it('maps known providers to vendored logos and unknown or inherited keys to none', () => {
    expect(providerLogoSvg('anthropic')).toMatch(/^<svg aria-hidden="true"/);
    expect(providerLogoSvg('openai-codex')).toBe(providerLogoSvg('openai'));
    expect(providerLogoSvg('my-gateway')).toBeUndefined();
    expect(providerLogoSvg('constructor')).toBeUndefined();
  });

  it('names a recorded model by its provider and id, qualifying a name two providers share', () => {
    expect(modelLabel({ provider: 'openai-codex', id: 'gpt-6.2-astra' })).toBe('GPT-6.2 Astra');
    expect(modelLabel({ provider: 'github-copilot', id: 'gpt-6.2-astra' })).toBe('GPT-6.2 Astra (GitHub Copilot)');
    expect(modelLabel({ provider: 'github-copilot', id: 'claude-opus-5.5' })).toBe('Opus 5.5 (GitHub Copilot)');
    expect(modelLabel({ provider: 'anthropic', id: 'claude-opus-5-5' })).toBe('Opus 5.5');
    expect(modelLabel({ provider: 'my-gateway', id: 'claude-opus-5-5' })).toBe('claude-opus-5-5');
  });

  it("names a recorded model by the name core listed it with, a user model's and a renamed one's included", () => {
    expect(modelLabel({ provider: 'anthropic', id: 'claude-sonnet-5', name: 'Sonnet 5' })).toBe('Sonnet 5');
    expect(modelLabel({ provider: 'anthropic', id: 'claude-opus-5-5', name: 'My Opus' })).toBe('My Opus');
  });
});

describe('content bounds', () => {
  it('reports on start, on resize only when the rectangle changed, and on every DPR change', () => {
    const changeListeners: Array<() => void> = [];
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      addEventListener: (_: string, listener: () => void) => changeListeners.push(listener),
      removeEventListener: vi.fn(),
    })));
    let rect = { left: 240.4, top: 40.6, right: 1000.2, bottom: 700 };
    const content = document.createElement('main');
    content.getBoundingClientRect = () => ({ ...rect, x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top, toJSON: () => rect });
    const neighbour = document.createElement('header');
    const reports: ContentBounds[] = [];

    const stop = watchContentBounds(content, [neighbour], (bounds) => reports.push(bounds));
    const observer = FakeResizeObserver.instances[0]!;

    expect(observer.observed).toEqual([content, neighbour]);
    expect(reports).toEqual([{ x: 240, y: 41, width: 760, height: 659 }]);
    observer.callback();
    expect(reports).toHaveLength(1);
    rect = { left: 0, top: 40.6, right: 1000.2, bottom: 700 };
    observer.callback();
    expect(reports.at(-1)).toEqual({ x: 0, y: 41, width: 1000, height: 659 });
    changeListeners[0]!();
    expect(reports).toHaveLength(3);
    stop();
    expect(observer.observed).toEqual([]);
  });

  it('measures again when the layout settles, since a pane that glides moves without resizing', () => {
    let rect = { left: 600, top: 40, right: 1000, bottom: 700 };
    const content = document.createElement('div');
    content.getBoundingClientRect = () => ({ ...rect, x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top, toJSON: () => rect });
    const reports: ContentBounds[] = [];
    const stop = watchContentBounds(content, [], (bounds) => reports.push(bounds));
    rect = { left: 240, top: 400, right: 1000, bottom: 700 };
    window.dispatchEvent(new Event(LAYOUT_SETTLED_EVENT));
    expect(reports.at(-1)).toEqual({ x: 240, y: 400, width: 760, height: 300 });
    stop();
    rect = { left: 0, top: 0, right: 10, bottom: 10 };
    window.dispatchEvent(new Event(LAYOUT_SETTLED_EVENT));
    expect(reports).toHaveLength(2);
  });
});

function mountApp(api: DamoclesShellApi) {
  return track(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
}

// Reveal in Files opens what hides the Files tree first, as VS Code's reveal opens the side bar.
describe('Reveal in Files', () => {
  const TAB: ShellEditorTab = { id: 't1', kind: 'code', documentId: 'd1', title: 'a.ts', projectKey: 'p1', relativePath: 'a.ts', displayPath: '/w/alpha/a.ts', dirty: false, readOnly: false, conflict: false };
  const HIDDEN: ShellState = { ...STATE, layout: { ...STATE.layout, sidebarVisible: false } };
  const tree = (): Element | null => document.querySelector('[data-testid="files-tree"]');

  function mountWithTab(state: ShellState) {
    const api = fakeShellApi([], { getState: vi.fn(async () => state), getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [TAB], activeTabId: TAB.id })) });
    const wrapper = track(mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { CodeEditor: true, Breadcrumbs: true } }, attachTo: document.body }));
    return { api, wrapper };
  }

  it('asks main to show a hidden sidebar and reveals the folder of a terminal link once the state shows it', async () => {
    const { api } = mountWithTab(HIDDEN);
    await flushPromises();
    api.terminal.revealInFiles({ projectKey: 'p1', relativePath: '' });
    await flushPromises();
    expect(api.showSidebar).toHaveBeenCalledOnce();
    expect(api.toggleSidebar).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(tree());

    api.push(STATE);
    await flushPromises();
    expect(document.activeElement).toBe(tree());
  });

  it('leaves the focus overlay before the editor tab menu reveals the file, with the sidebar already shown', async () => {
    const { api, wrapper } = mountWithTab(STATE);
    await flushPromises();
    await wrapper.get('[data-testid="editor-focus-toggle"]').trigger('click');
    expect(api.setFocusOverlay).toHaveBeenLastCalledWith(true);
    api.answerNext({ kind: 'menu', itemId: 'revealInFiles' });
    await wrapper.get('[data-editor-tab]').trigger('contextmenu');
    await flushPromises();
    expect(api.setFocusOverlay).toHaveBeenLastCalledWith(false);
    expect(api.showSidebar).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="focus-overlay-scrim"]').exists()).toBe(false);
  });
});

describe('a remote host that is not connected', () => {
  const HOST: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'offline', signInNeeded: false };
  const REMOTE: ShellState = {
    ...STATE,
    hosts: [HOST],
    projects: [{ ...STATE.projects[0]!, key: 'ssh:h1|/srv/app', authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux', connection: 'offline', trash: false }],
    selected: { projectKey: 'ssh:h1|/srv/app', chatId: 'c1' },
  };
  const TAB: ShellEditorTab = { id: 't1', kind: 'code', documentId: 'd1', title: 'a.ts', projectKey: 'ssh:h1|/srv/app', relativePath: 'a.ts', displayPath: '/srv/app/a.ts', dirty: false, readOnly: false, conflict: false };

  it('shows the offline placeholder in its file tab, whose Reconnect asks main', async () => {
    const api = fakeShellApi([], {
      getState: vi.fn(async () => REMOTE),
      getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [TAB], activeTabId: TAB.id })),
      getDocument: vi.fn(async (documentId: string) => ({ kind: 'offline' as const, documentId, hostId: 'h1', hostName: 'prod-1' })),
    });
    const wrapper = track(mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { CodeEditor: true, Breadcrumbs: true } }, attachTo: document.body }));
    await flushPromises();
    const placeholder = wrapper.get('[data-testid="editor-offline"]');
    expect(placeholder.text()).toBe('prod-1 is offline.Reconnect');
    await placeholder.get('button').trigger('click');
    expect(api.reconnectHost).toHaveBeenCalledWith('h1');
  });

  it('says in the placeholder of a file a link carries out of its project that the host\'s server needs updating, offering no Reconnect', async () => {
    const api = fakeShellApi([], {
      getState: vi.fn(async () => REMOTE),
      getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [TAB], activeTabId: TAB.id })),
      getDocument: vi.fn(async (documentId: string) => ({ kind: 'offline' as const, documentId, hostId: 'h1', hostName: 'prod-1', updateServer: true as const })),
    });
    const wrapper = track(mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { CodeEditor: true, Breadcrumbs: true } }, attachTo: document.body }));
    await flushPromises();
    const placeholder = wrapper.get('[data-testid="editor-offline"]');
    expect(placeholder.text()).toBe('Update the Damocles server on prod-1 to open links that lead outside the project.');
    expect(placeholder.find('button').exists()).toBe(false);
  });

  it('says in its file tab that the file could not be opened when main cannot read it', async () => {
    const api = fakeShellApi([], {
      getState: vi.fn(async () => REMOTE),
      getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [TAB], activeTabId: TAB.id })),
      getDocument: vi.fn(async () => {
        throw new Error('the document is gone');
      }),
    });
    const wrapper = track(mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { CodeEditor: true, Breadcrumbs: true } }, attachTo: document.body }));
    await flushPromises();
    const failure = wrapper.get('[data-testid="editor-load-failed"]');
    expect(failure.attributes('role')).toBe('alert');
    expect(failure.text()).toBe("Damocles could not open 'a.ts'.");
    expect(wrapper.find('[data-testid="editor-offline"]').exists()).toBe(false);
  });

  it("shows the selected project's host banner under the placeholder's header while no chat view covers the slot, green for a moment once it connects", async () => {
    const EMPTY: ShellState = { ...REMOTE, selected: { projectKey: 'ssh:h1|/srv/app' }, chatViewShown: false };
    const api = fakeShellApi([], { getState: vi.fn(async () => EMPTY) });
    const wrapper = mountApp(api);
    await flushPromises();
    const header = wrapper.get('[data-testid="chat-slot"] [data-testid="chat-placeholder-header"]');
    expect(header.text()).toBe('alphaon prod-1');
    const banner = wrapper.get('[data-testid="chat-slot"] [data-testid="connection-banner"]');
    // the banner sits under the header, never above it
    expect(header.element.compareDocumentPosition(banner.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(wrapper.get('[data-testid="chat-slot"]').text()).toContain('No chat selected');
    // the gutter's strip continues the banner across it, under the grip's cell
    expect(wrapper.get('[data-testid="grid-pane-chat"] [data-testid="connection-banner-edge"]').attributes('data-state')).toBe('offline');
    expect(banner.text()).toContain('prod-1 is offline');
    await banner.get('button').trigger('click');
    expect(api.reconnectHost).toHaveBeenCalledWith('h1');
    api.push({ ...EMPTY, hosts: [{ ...HOST, connection: 'connected' }] });
    await flushPromises();
    expect(wrapper.get('[data-testid="connection-banner"]').attributes('data-state')).toBe('reconnected');
    api.push({ ...EMPTY, hosts: [{ ...HOST, connection: 'connecting', signInNeeded: true }] });
    await flushPromises();
    await wrapper.get('[data-testid="connection-banner"] button').trigger('click');
    expect(api.signInHost).toHaveBeenCalledWith('h1');
  });

  it("leaves the banner to a selected chat's page, with the gutter's strip beside it", async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => REMOTE) });
    const wrapper = mountApp(api);
    await flushPromises();
    expect(wrapper.find('[data-testid="connection-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-placeholder"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="grid-pane-chat"] [data-testid="connection-banner-edge"]').attributes('data-state')).toBe('offline');
    api.push({ ...REMOTE, hosts: [{ ...HOST, connection: 'connected' }] });
    await flushPromises();
    // the edge goes green with the page's banner, then both collapse
    expect(wrapper.get('[data-testid="connection-banner-edge"]').attributes('data-state')).toBe('reconnected');
  });

  it("stacks a design chat's header edge between the header's cell and the banner's strip, as the page stacks them", async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...REMOTE, selectedChat: { id: 'c1', status: 'idle' as const, design: { parentId: 'c0' } } })) });
    const wrapper = mountApp(api);
    await flushPromises();
    const pane = wrapper.get('[data-testid="grid-pane-chat"]');
    const [grip, design, banner] = ['pane-grip-chat', 'design-header-edge', 'connection-banner-edge'].map((id) => pane.get(`[data-testid="${id}"]`).element);
    expect(grip!.compareDocumentPosition(design!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(design!.compareDocumentPosition(banner!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // all three in the gutter's column, beside the chat slot
    const gutter = grip!.parentElement!.parentElement!;
    expect([gutter.contains(design!), gutter.contains(banner!), gutter.contains(pane.get('[data-testid="chat-slot"]').element)]).toEqual([true, true, false]);
  });

  it("shows neither banner nor strip over another project's chat kept on screen", async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...REMOTE, selected: { projectKey: 'ssh:h1|/srv/app' }, chatViewShown: true })) });
    const wrapper = mountApp(api);
    await flushPromises();
    expect(wrapper.find('[data-testid="connection-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="connection-banner-edge"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-placeholder"]').exists()).toBe(false);
  });

  it('names a local project in the placeholder with no host and no banner, and shows no header with no project selected', async () => {
    const { selectedChat: _chat, ...rest } = STATE;
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...rest, selected: { projectKey: 'p1' }, chatViewShown: false })) });
    const wrapper = mountApp(api);
    await flushPromises();
    expect(wrapper.get('[data-testid="chat-placeholder-header"]').text()).toBe('alpha');
    expect(wrapper.find('[data-testid="connection-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="connection-banner-edge"]').exists()).toBe(false);
    api.push({ ...rest, selected: {}, chatViewShown: false });
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-placeholder-header"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="chat-slot"]').text()).toContain('No chat selected');
  });

  it("says the selected project's folder is not there, with its path and Remove project, in English and Greek", async () => {
    const { selectedChat: _chat, ...rest } = STATE;
    const ABSENT: ShellState = { ...rest, projects: [{ ...STATE.projects[0]!, presence: 'missing' }, STATE.projects[1]!], selected: { projectKey: 'p1' }, chatViewShown: false };
    const api = fakeShellApi([], { getState: vi.fn(async () => ABSENT), removeProject: vi.fn(async () => ({ ok: false as const, reason: 'a terminal is running' })) });
    const wrapper = mountApp(api);
    await flushPromises();
    const absent = wrapper.get('[data-testid="chat-slot"] [data-testid="absent-project"]');
    expect(absent.text()).toContain("Damocles can't find alpha");
    expect(absent.text()).toContain('Its folder may have been moved, renamed or deleted.');
    expect(absent.get('[data-testid="absent-project-path"]').text()).toBe('/w/alpha');
    expect(wrapper.get('[data-testid="chat-slot"]').text()).not.toContain('No chat selected');

    await absent.get('[data-testid="absent-project-remove"]').trigger('click');
    await flushPromises();
    expect(api.removeProject).toHaveBeenCalledWith('p1');
    expect(absent.get('[role="alert"]').text()).toBe('Could not remove project alpha: a terminal is running');

    api.push({ ...ABSENT, locale: 'el', projects: [{ ...STATE.projects[0]!, presence: 'unavailable' }, STATE.projects[1]!] });
    await vi.waitFor(() => expect(wrapper.get('[data-testid="absent-project"]').text()).toContain('Το Damocles δεν βρίσκει το alpha'));
    expect(wrapper.get('[data-testid="absent-project"]').text()).toContain('δεν είναι συνδεδεμένη ή δεν απάντησε');
    expect(wrapper.get('[data-testid="absent-project-remove"]').text()).toBe('Αφαίρεση έργου');
  });

  const absentWith = (relocation?: ShellRelocation): ShellState => {
    const { selectedChat: _chat, ...rest } = STATE;
    return { ...rest, projects: [{ ...STATE.projects[0]!, presence: 'missing', ...(relocation ? { relocation } : {}) }, STATE.projects[1]!], selected: { projectKey: 'p1' }, chatViewShown: false };
  };

  it("keeps the chat area's Locate… focused while it locates and while the move runs, which it does not start again", async () => {
    let answer!: () => void;
    const api = fakeShellApi([], { getState: vi.fn(async () => absentWith()), locateProject: vi.fn(() => new Promise<void>((resolve) => { answer = resolve; })) });
    const wrapper = mountApp(api);
    await flushPromises();
    const locate = wrapper.get('[data-testid="absent-project-locate"]');
    (locate.element as HTMLElement).focus();
    await locate.trigger('click');
    expect(api.locateProject).toHaveBeenCalledWith('p1');
    expect(locate.attributes('disabled')).toBeUndefined();
    expect(locate.attributes('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(locate.element);
    await locate.trigger('click');
    expect(api.locateProject).toHaveBeenCalledTimes(1);
    answer();
    await flushPromises();
    expect(locate.attributes('aria-disabled')).toBeUndefined();

    api.push(absentWith({ state: 'running', step: 'memory', done: 2, total: 2, reason: { code: 'memoryReadOnly', text: 'Memories move at a later start.' } }));
    await flushPromises();
    const running = wrapper.get('[data-testid="absent-project-locate"]');
    expect(running.attributes('aria-disabled')).toBe('true');
    expect(running.attributes('aria-busy')).toBe('true');
    await running.trigger('click');
    expect(api.locateProject).toHaveBeenCalledTimes(1);
    // a running move's waiting reason is progress, not an error, and the row's notice speaks for the project
    const reason = wrapper.get('[data-testid="absent-project-locate-reason"]');
    expect(reason.attributes('role')).toBeUndefined();
    expect(reason.classes()).not.toContain('text-(--d-danger-text)');
  });

  it("offers Retry and Stop moving… for a paused move in the chat area, which says it waits, not that it works", async () => {
    const kept = { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/alpha-new' } as const;
    const paused: ShellRelocation = { ...kept, abandonable: true };
    const api = fakeShellApi([], { getState: vi.fn(async () => absentWith(paused)) });
    const wrapper = mountApp(api);
    await flushPromises();
    const absent = wrapper.get('[data-testid="absent-project"]');
    expect(absent.find('[data-testid="absent-project-locate"]').exists()).toBe(false);
    expect(absent.find('[aria-busy]').exists()).toBe(false);
    expect(absent.find('.d-spinning').exists()).toBe(false);
    const reason = absent.get('[data-testid="absent-project-locate-reason"]');
    expect(reason.attributes('role')).toBeUndefined();
    expect(reason.classes()).toContain('text-(--d-danger-text)');
    await absent.get('[data-testid="absent-project-retry"]').trigger('click');
    await flushPromises();
    expect(api.retryRelocation).toHaveBeenCalledWith('p1');
    api.answerNext({ kind: 'confirm', confirmed: true });
    await absent.get('[data-testid="absent-project-abandon"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'confirm', danger: true });
    expect(api.abandonRelocation).toHaveBeenCalledWith('p1');

    api.push(absentWith(kept));
    await flushPromises();
    expect(wrapper.find('[data-testid="absent-project-abandon"]').exists()).toBe(false);

    api.push(absentWith({ state: 'notLocatable', reason: { code: 'chatWorktree', text: 'A chat worktree.' } }));
    await flushPromises();
    const notLocatable = wrapper.get('[data-testid="absent-project-locate-reason"]');
    expect(notLocatable.attributes('role')).toBeUndefined();
    expect(notLocatable.classes()).not.toContain('text-(--d-danger-text)');
  });

  it('moves focus to the Projects list once Remove project in the chat area removed the project, and leaves it after a cancelled removal', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => absentWith()) });
    const wrapper = mountApp(api);
    await flushPromises();
    const remove = wrapper.get('[data-testid="absent-project-remove"]');
    (remove.element as HTMLElement).focus();
    vi.mocked(api.removeProject).mockImplementationOnce(async () => ({ ok: true, removed: false }));
    await remove.trigger('click');
    await flushPromises();
    expect(api.removeProject).toHaveBeenCalledWith('p1');
    expect(document.activeElement).toBe(remove.element);

    // main's state without the project goes out before its answer
    const { selectedChat: _chat, ...rest } = STATE;
    vi.mocked(api.removeProject).mockImplementationOnce(async () => {
      api.push({ ...rest, projects: [STATE.projects[1]!], selected: { projectKey: 'p2' }, chatViewShown: false });
      return { ok: true, removed: true };
    });
    await remove.trigger('click');
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="projects-list"]').element);
  });
});

describe("a design chat's header edge", () => {
  const DESIGN_CHAT: ShellState = { ...STATE, selectedChat: { id: 'c1', title: 'Design · Fix login', status: 'running', design: {} } };
  const TAB: ShellEditorTab = { id: 't1', kind: 'code', documentId: 'd1', title: 'a.ts', projectKey: 'p1', relativePath: 'a.ts', displayPath: '/w/alpha/a.ts', dirty: false, readOnly: false, conflict: false };
  const edge = (wrapper: VueWrapper) => wrapper.find('[data-testid="grid-pane-chat"] [data-testid="design-header-edge"]');

  function mountWith(state: ShellState) {
    const api = fakeShellApi([], { getState: vi.fn(async () => state), getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [TAB], activeTabId: TAB.id })) });
    const wrapper = track(mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { CodeEditor: true, Breadcrumbs: true } }, attachTo: document.body }));
    return { api, wrapper };
  }

  it("continues the page's design header across the gutter in the header's own box, hidden from AT", async () => {
    const { wrapper } = mountWith(DESIGN_CHAT);
    await flushPromises();
    expect(edge(wrapper).attributes('aria-hidden')).toBe('true');
    expect(edge(wrapper).classes()).toEqual(DESIGN_STRIP.split(' '));
  });

  it('follows the selection: none for a chat that is not a design chat, nor while the placeholder fills the slot', async () => {
    const { api, wrapper } = mountWith(STATE);
    await flushPromises();
    expect(edge(wrapper).exists()).toBe(false);
    api.push(DESIGN_CHAT);
    await flushPromises();
    expect(edge(wrapper).exists()).toBe(true);
    api.push({ ...DESIGN_CHAT, chatViewShown: false });
    await flushPromises();
    expect(edge(wrapper).exists()).toBe(false);
  });

  it('leaves the gutter while the focus overlay covers the chat view', async () => {
    const { wrapper } = mountWith(DESIGN_CHAT);
    await flushPromises();
    await wrapper.get('[data-testid="editor-focus-toggle"]').trigger('click');
    expect(edge(wrapper).exists()).toBe(false);
  });
});

// The chat view covers its slot but for the gutter beside it, so a modal layer of the page dims and holds the gutter too.
describe("the chat gutter under the page's modal layer", () => {
  const TAB: ShellEditorTab = { id: 't1', kind: 'code', documentId: 'd1', title: 'a.ts', projectKey: 'p1', relativePath: 'a.ts', displayPath: '/w/alpha/a.ts', dirty: false, readOnly: false, conflict: false };
  const gutter = (wrapper: VueWrapper) => wrapper.get('[data-testid="grid-pane-chat"] [data-testid="chat-gutter"]');
  const scrim = (wrapper: VueWrapper) => wrapper.find('[data-testid="chat-gutter-scrim"]');
  const scrims = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="chat-gutter-scrim"]');

  function mountWith(state: ShellState) {
    const api = fakeShellApi([], { getState: vi.fn(async () => state), getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [TAB], activeTabId: TAB.id })) });
    const wrapper = track(mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { CodeEditor: true, Breadcrumbs: true } }, attachTo: document.body }));
    return { api, wrapper };
  }

  it('scrims the gutter and takes its grip out of reach only while the page holds a modal layer', async () => {
    const { api, wrapper } = mountWith(STATE);
    await flushPromises();
    expect(scrim(wrapper).exists()).toBe(false);
    expect(gutter(wrapper).attributes('inert')).toBeUndefined();

    api.push({ ...STATE, chatModal: { open: true, scrims: 1 } });
    await flushPromises();
    expect(scrim(wrapper).attributes('aria-hidden')).toBe('true');
    expect(scrim(wrapper).classes()).toEqual(expect.arrayContaining(['absolute', 'inset-0', 'bg-(--d-scrim)']));
    expect(gutter(wrapper).attributes('inert')).toBeDefined();
    expect(gutter(wrapper).find('[data-testid="pane-grip-chat"]').exists()).toBe(true);

    api.push({ ...STATE, chatModal: { open: false, scrims: 0 } });
    await flushPromises();
    expect(scrim(wrapper).exists()).toBe(false);
    expect(gutter(wrapper).attributes('inert')).toBeUndefined();
  });

  // a member's overlay opens over its team's: the page paints two scrims, and a gutter painting one leaves a seam at their edge
  it('stacks one scrim for each the page paints, and none beside an opaque cover, which still holds the grip', async () => {
    const { api, wrapper } = mountWith({ ...STATE, chatModal: { open: true, scrims: 2 } });
    await flushPromises();
    expect(scrims(wrapper)).toHaveLength(2);
    for (const layer of scrims(wrapper)) expect(layer.classes()).toEqual(expect.arrayContaining(['absolute', 'inset-0', 'bg-(--d-scrim)', 'backdrop-blur-xs']));

    api.push({ ...STATE, chatModal: { open: true, scrims: 1 } });
    await flushPromises();
    expect(scrims(wrapper)).toHaveLength(1);

    api.push({ ...STATE, chatModal: { open: true, scrims: 0 } });
    await flushPromises();
    expect(scrims(wrapper)).toHaveLength(0);
    expect(gutter(wrapper).attributes('inert')).toBeDefined();
  });

  it('shows no scrim while the focus overlay hides the chat view', async () => {
    const { wrapper } = mountWith({ ...STATE, chatModal: { open: true, scrims: 1 } });
    await flushPromises();
    expect(scrim(wrapper).exists()).toBe(true);
    await wrapper.get('[data-testid="editor-focus-toggle"]').trigger('click');
    expect(scrim(wrapper).exists()).toBe(false);
    expect(gutter(wrapper).attributes('inert')).toBeUndefined();
  });
});

describe('App and title bar', () => {
  it("lets go of a design tab's markup on every screen and its tweaks once main closes the tab for good, and of no other tab's", async () => {
    const api = fakeShellApi();
    mountApp(api);
    await flushPromises();
    const freezeOf = (file: string) => ({ png: 'data:image/png;base64,', imageWidth: 1, imageHeight: 1, width: 1, height: 1, file, elements: [] }) as unknown as DesignFreeze;
    for (const tabId of ['design-1', 'design-2']) {
      for (const file of ['screens/S1.html', 'screens/S2.html']) startMarkupSession(tabId, freezeOf(file));
      ensureTweaksSession(tabId).open = true;
    }
    api.designClosed('design-1');
    expect(tabMarkupSessions('design-1')).toEqual([]);
    expect(tweaksSession('design-1')).toBeUndefined();
    expect(tabMarkupSessions('design-2')).toHaveLength(2);
    expect(markupSession('design-2', 'screens/S2.html')).toBeDefined();
    expect(tweaksSession('design-2')?.open).toBe(true);
    api.designClosed('design-2');
  });

  it('shows the project › chat breadcrumb and reports the chat slot rectangle', async () => {
    const api = fakeShellApi();
    const wrapper = mountApp(api);
    await flushPromises();

    expect(wrapper.get('[data-testid="breadcrumb-project"]').text()).toBe('alpha');
    expect(wrapper.get('[data-testid="breadcrumb-chat"]').text()).toBe('Fix login');
    expect(api.reportContentBounds).toHaveBeenCalled();
    expect(wrapper.get('[data-testid="chat-slot"]').text()).toBe('');

    const { selectedChat: _chat, ...rest } = STATE;
    api.push({ ...rest, locale: 'el', selected: { projectKey: 'p1' }, chatViewShown: false });
    await flushPromises();
    expect(document.documentElement.lang).toBe('el');
    expect(wrapper.find('[data-testid="breadcrumb-chat"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="chat-slot"]').text()).toContain('Δεν έχει επιλεγεί συνομιλία');
  });

  it('labels a chat with no title as a new chat', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...STATE, selectedChat: { id: 'new:1', title: '', status: 'idle' as const } })) });
    const wrapper = mountApp(api);
    await flushPromises();
    expect(wrapper.get('[data-testid="breadcrumb-chat"]').text()).toBe('New chat');
  });

  it("names no chat in the title bar or the focus overlay until main has read the chat's title, then New chat for none", async () => {
    const TAB: ShellEditorTab = { id: 't1', kind: 'code', documentId: 'd1', title: 'a.ts', projectKey: 'p1', relativePath: 'a.ts', displayPath: '/w/alpha/a.ts', dirty: false, readOnly: false, conflict: false };
    const { title: _title, ...unread } = STATE.selectedChat!;
    const api = fakeShellApi([], {
      getState: vi.fn(async () => ({ ...STATE, selectedChat: unread })),
      getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [TAB], activeTabId: TAB.id })),
    });
    const wrapper = track(mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { CodeEditor: true, Breadcrumbs: true } }, attachTo: document.body }));
    await flushPromises();
    await wrapper.get('[data-testid="editor-focus-toggle"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="breadcrumb-chat"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="breadcrumb"] svg')).toHaveLength(0);
    expect(wrapper.get('[data-testid="focus-overlay-title"]').text()).toBe('');

    api.push({ ...STATE, selectedChat: { ...unread, title: '' } });
    await flushPromises();
    expect(wrapper.get('[data-testid="breadcrumb-chat"]').text()).toBe('New chat');
    expect(wrapper.findAll('[data-testid="breadcrumb"] svg')).toHaveLength(1);
    expect(wrapper.get('[data-testid="focus-overlay-title"]').text()).toBe('New chat');

    api.push(STATE);
    await flushPromises();
    expect(wrapper.get('[data-testid="breadcrumb-chat"]').text()).toBe('Fix login');
    expect(wrapper.get('[data-testid="focus-overlay-title"]').text()).toBe('Fix login');
  });

  it('shows the home folder when the selected project key is not an open project', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...STATE, projects: [], selected: { projectKey: 'home' } })) });
    const wrapper = mountApp(api);
    await flushPromises();
    expect(wrapper.get('[data-testid="breadcrumb-project"]').text()).toBe('Home folder');
    expect(api.listChats).toHaveBeenCalledWith('home', 1);
    expect(wrapper.get('[data-testid="chats-empty"]').text()).toContain('No chats in Home folder yet.');
  });

  it('asks for no chats before main names a project, then lists the one it names', async () => {
    const { selectedChat: _chat, ...rest } = STATE;
    const api = fakeShellApi(CHATS, { getState: vi.fn(async () => ({ ...rest, projects: [], selected: {} })) });
    const wrapper = mountApp(api);
    await flushPromises();
    expect(api.listChats).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="chats-load-failed"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chats-empty"]').exists()).toBe(false);

    api.push(STATE);
    await flushPromises();
    expect(api.listChats).toHaveBeenCalledWith('p1', 1);
    expect(wrapper.findAll('[data-chat-id]')).toHaveLength(3);
  });

  it('opens the app menu below the logo and drives the sidebar and theme toggles', async () => {
    const api = fakeShellApi();
    const wrapper = mountApp(api);
    await flushPromises();

    const logo = wrapper.get('[data-testid="app-menu"]');
    (logo.element as HTMLElement).getBoundingClientRect = () => ({ left: 4, top: 5, right: 120, bottom: 35, x: 4, y: 5, width: 116, height: 30, toJSON: () => ({}) });
    await logo.trigger('click');
    expect(api.openAppMenu).toHaveBeenCalledWith({ x: 4, y: 35 });
    // WCAG 2.5.3: the accessible name contains the visible text.
    expect(logo.text()).toBe('Damocles');
    expect(logo.attributes('aria-label')).toBe('Damocles application menu');

    const sidebarToggle = wrapper.get('[data-testid="toggle-sidebar"]');
    expect(sidebarToggle.attributes('aria-pressed')).toBe('true');
    expect(sidebarToggle.attributes('title')).toBe('Toggle sidebar (Ctrl+B)');
    await sidebarToggle.trigger('click');
    expect(api.toggleSidebar).toHaveBeenCalled();

    const theme = wrapper.get('[data-testid="toggle-theme"]');
    expect(theme.attributes('aria-label')).toBe('Switch to light theme');
    await theme.trigger('click');
    expect(api.toggleTheme).toHaveBeenCalled();

    api.push({ ...STATE, effectiveTheme: 'light', layout: { ...STATE.layout, sidebarVisible: false } });
    await flushPromises();
    expect(wrapper.get('[data-testid="toggle-theme"]').attributes('aria-label')).toBe('Switch to dark theme');
    expect(wrapper.get('[data-testid="toggle-sidebar"]').attributes('aria-pressed')).toBe('false');
    const sidebar = wrapper.get('[data-testid="sidebar"]');
    expect(sidebar.attributes()).toHaveProperty('inert');
    expect((sidebar.element as HTMLElement).style.marginLeft).toBe('-300px');
  });

  it('reserves the traffic-light inset only on macOS', async () => {
    const wrapper = mountApp(fakeShellApi([], { getState: vi.fn(async () => ({ ...STATE, platform: 'darwin' as const })) }));
    await flushPromises();
    expect(wrapper.get('[data-testid="title-bar"]').classes()).toContain('title-bar-darwin');

    const plain = mountApp(fakeShellApi());
    await flushPromises();
    expect(plain.get('[data-testid="title-bar"]').classes()).not.toContain('title-bar-darwin');
  });

  it('toggles the editor and terminal panes from the title bar, pressed while shown, and opens Quick Open from its search box', async () => {
    const api = fakeShellApi();
    const wrapper = mountApp(api);
    await flushPromises();
    // Browser pages are editor tabs (slice 8): the title bar's right toggle is the editor's, and no other toggle shows a pane.
    expect(wrapper.find('[data-testid="toggle-pane"]').exists()).toBe(false);
    const editor = wrapper.get('[data-testid="toggle-editor"]');
    const terminal = wrapper.get('[data-testid="toggle-terminal"]');
    expect(editor.attributes('aria-pressed')).toBe('true');
    expect(editor.attributes('title')).toBe('Toggle editor & browser pane');
    expect(terminal.attributes('aria-pressed')).toBe('false');
    expect(terminal.attributes('title')).toBe('Toggle terminal (Ctrl+`)');
    await editor.trigger('click');
    await terminal.trigger('click');
    expect(api.toggleEditor).toHaveBeenCalledOnce();
    expect(api.toggleTerminal).toHaveBeenCalledOnce();

    const search = wrapper.get('[data-testid="quick-open-box"]');
    expect(search.text()).toContain('Search files in all projects');
    expect(search.text()).toContain('Ctrl+P');
    // aria-keyshortcuts names keys as the ARIA spec does, never the display label.
    expect(search.attributes('aria-keyshortcuts')).toBe('Control+P');
    await search.trigger('click');
    expect(api.openQuickOpen).toHaveBeenCalledOnce();

    api.push({ ...STATE, platform: 'darwin', shortcuts: { ...STATE.shortcuts, quickOpen: '⌘P' } });
    await flushPromises();
    expect(wrapper.get('[data-testid="quick-open-box"]').attributes('aria-keyshortcuts')).toBe('Meta+P');
  });

  it('draws the window controls off macOS, swaps maximize for restore and hides them in full screen', async () => {
    const api = fakeShellApi();
    const wrapper = mountApp(api);
    await flushPromises();

    const maximize = wrapper.get('[data-testid="window-maximize"]');
    expect(maximize.attributes('aria-label')).toBe('Maximize');
    expect(maximize.attributes('tabindex')).toBe('-1');
    await wrapper.get('[data-testid="window-minimize"]').trigger('click');
    await maximize.trigger('click');
    await wrapper.get('[data-testid="window-close"]').trigger('click');
    expect((api.windowControl as ReturnType<typeof vi.fn>).mock.calls).toEqual([['minimize'], ['toggleMaximize'], ['close']]);

    api.push({ ...STATE, windowState: 'maximized' });
    await flushPromises();
    expect(wrapper.get('[data-testid="window-maximize"]').attributes('aria-label')).toBe('Restore');

    api.push({ ...STATE, windowState: 'fullScreen' });
    await flushPromises();
    expect(wrapper.find('[data-testid="window-controls"]').exists()).toBe(false);

    const mac = mountApp(fakeShellApi([], { getState: vi.fn(async () => ({ ...STATE, platform: 'darwin' as const })) }));
    await flushPromises();
    expect(mac.find('[data-testid="window-controls"]').exists()).toBe(false);
  });

  it('focuses the selected chat row when main moves F6 to the sidebar', async () => {
    const api = fakeShellApi([chat({ id: 'c0' }), chat({ id: 'c1' })]);
    const wrapper = mountApp(api);
    await flushPromises();

    api.focusPart('sidebar');
    await flushPromises();
    const list = wrapper.get('[data-testid="chat-list"]');
    expect(document.activeElement).toBe(list.element);
    expect(list.attributes('aria-activedescendant')).toBe(wrapper.get('[data-chat-id="c1"]').attributes('id'));
    expect(api.reportFocusedPart).toHaveBeenLastCalledWith('sidebar');

    (document.activeElement as HTMLElement).blur();
    expect(api.reportFocusedPart).toHaveBeenLastCalledWith(null);
  });
});

function mountProjects(api: DamoclesShellApi, selectedKey = 'p1', hosts: readonly ShellHost[] = []) {
  return track(mount(ProjectsSection, {
    props: { api, projects: STATE.projects, selectedKey, hosts, view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
    global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
    attachTo: document.body,
  }));
}

describe('projects section', () => {
  it('is a listbox of projects with avatar, branch, Untrusted and activity badges', () => {
    const wrapper = mountProjects(fakeShellApi());
    const options = wrapper.findAll('[role="option"]');
    expect(options.map((o) => o.attributes('data-project-key'))).toEqual(['p1', 'p2']);
    expect(options[0]!.attributes('aria-selected')).toBe('true');
    // one background class per state, so the pointer never takes the selected row's tint
    const grounds = (option: (typeof options)[number]): string[] => option.classes().filter((name) => name.startsWith('bg-(') || name.startsWith('hover:bg-('));
    expect(grounds(options[0]!)).toEqual(['bg-(--d-accent-soft)']);
    expect(grounds(options[1]!)).toEqual(['hover:bg-(--d-hover)']);
    expect(options[0]!.find('[data-testid="untrusted-badge"]').exists()).toBe(false);
    expect(options[0]!.get('[data-testid="activity-badge"]').text()).toBe('1 running');
    expect(options[1]!.text()).toContain('main');
    expect(options[1]!.get('[data-testid="untrusted-badge"]').text()).toBe('Untrusted');
    expect(options[1]!.get('[data-testid="activity-badge"]').text()).toBe('1 waiting');
    // D48: a badge whose tone is picked at runtime takes .d-tone-<tone>, its tint mixed from --tone.
    const tone = (badge: ReturnType<typeof wrapper.get>): string[] => badge.classes().filter((name) => name.startsWith('d-tone-') || name.includes('-text)'));
    expect(tone(options[0]!.get('[data-testid="activity-badge"]'))).toEqual(['d-tone-accent']);
    expect(tone(options[1]!.get('[data-testid="activity-badge"]'))).toEqual(['d-tone-warning']);
    expect(tone(options[1]!.get('[data-testid="untrusted-badge"]'))).toEqual(['d-tone-warning']);
    expect(wrapper.get('[data-testid="add-project"]').attributes('aria-label')).toBe('Open a project folder');
  });

  it('opens the trust prompt from the Untrusted badge without selecting the project', async () => {
    const api = fakeShellApi();
    const wrapper = mountProjects(api);
    await wrapper.get('[data-project-key="p2"] [data-testid="untrusted-badge"]').trigger('click');
    expect(api.grantTrust).toHaveBeenCalledWith('p2');
    expect(api.selectProject).not.toHaveBeenCalled();
  });

  it('moves with the arrow keys and selects with Enter', async () => {
    const api = fakeShellApi();
    const wrapper = mountProjects(api);
    const list = wrapper.get('[role="listbox"]');
    expect(list.attributes('aria-activedescendant')).toBe(wrapper.findAll('[role="option"]')[0]!.attributes('id'));
    await list.trigger('keydown', { key: 'ArrowDown' });
    expect(list.attributes('aria-activedescendant')).toBe(wrapper.findAll('[role="option"]')[1]!.attributes('id'));
    expect(api.selectProject).not.toHaveBeenCalled();
    await list.trigger('keydown', { key: 'Enter' });
    expect(api.selectProject).toHaveBeenCalledWith('p2');
  });

  it('offers Trust and Remove project in the overlay menu and shows a refused remove', async () => {
    const api = fakeShellApi([], { removeProject: vi.fn(async () => ({ ok: false as const, reason: 'a chat is running' })) });
    api.answerNext({ kind: 'menu', itemId: 'remove' });
    const wrapper = mountProjects(api);
    await wrapper.get('[data-project-key="p2"]').trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();

    const request = api.overlayRequests[0];
    expect(request).toMatchObject({ kind: 'menu', label: 'Actions for beta', anchor: { x: 30, y: 40, width: 0, height: 0 } });
    expect(request?.kind === 'menu' && request.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Trust project', '-', 'Move up', 'Move down', '-', 'Project look…', '-', 'Remove project']);
    expect(api.removeProject).toHaveBeenCalledWith('p2');
    expect(wrapper.get('[role="alert"]').text()).toBe('Could not remove project beta: a chat is running');
  });

  it("opens Project look… from the row's menu, says what was saved under the list, and marks a project with its own look", async () => {
    const api = fakeShellApi([], { projectLook: vi.fn(async () => ({ kind: 'saved' as const, look: 'touches' as const })) });
    api.answerNext({ kind: 'menu', itemId: 'look' });
    const projects = [{ ...STATE.projects[0]!, look: 'full' as const }, { ...STATE.projects[1]!, look: 'touches' as const }];
    const wrapper = track(mount(ProjectsSection, {
      props: { api, projects, selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const [alpha, beta] = wrapper.findAll('[role="option"]');
    expect(alpha!.get('[data-testid="project-look-mark"]').attributes('aria-label')).toBe('Has its own theme');
    expect(beta!.get('[data-testid="project-look-mark"]').attributes('aria-label')).toBe('Has touches on its theme');

    await beta!.trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    expect(api.projectLook).toHaveBeenCalledWith('p2');
    expect(wrapper.get('[data-testid="projects-look-saved"]').text()).toBe('Saved the touches for beta. It shows whenever beta is open.');
    // the next menu clears it
    api.answerNext({ kind: 'dismissed' });
    await alpha!.trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    expect(wrapper.get('[data-testid="projects-look-saved"]').text()).toBe('');
  });

  it('says a saved theme of its own is missing, with its name only while one is known, and never leaves a blank in the sentence', async () => {
    const api = fakeShellApi();
    const wrapper = track(mount(ProjectsSection, {
      props: { api, projects: STATE.projects, selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const beta = wrapper.findAll('[role="option"]')[1]!;
    const saved = async (result: Awaited<ReturnType<typeof api.projectLook>>): Promise<string> => {
      vi.mocked(api.projectLook).mockResolvedValueOnce(result);
      api.answerNext({ kind: 'menu', itemId: 'look' });
      await beta.trigger('contextmenu', { clientX: 30, clientY: 40 });
      await flushPromises();
      return wrapper.get('[data-testid="projects-look-saved"]').text();
    };
    expect(await saved({ kind: 'saved', look: 'full', themeName: 'Night' })).toBe('beta now has its own theme: Night. It shows whenever beta is open.');
    expect(await saved({ kind: 'saved', look: 'full', themeName: 'Dusk', missingTheme: true })).toBe("beta now has its own theme, Dusk, which is missing or can't be used, so Damocles' own look shows for it.");
    expect(await saved({ kind: 'saved', look: 'full', missingTheme: true })).toBe("beta now has its own theme, which is missing, so Damocles' own look shows for it.");
    expect(await saved({ kind: 'saved', look: 'none' })).toBe('beta now uses the current theme.');
  });

  it('marks a project whose folder is not there on its row, and offers only Locate, its order and Remove project', async () => {
    const api = fakeShellApi();
    api.answerNext({ kind: 'menu', itemId: 'remove' });
    const projects = [{ ...STATE.projects[0]!, presence: 'missing' as const }, { ...STATE.projects[1]!, presence: 'unavailable' as const }];
    const wrapper = track(mount(ProjectsSection, {
      props: { api, projects, selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const [alpha, beta] = wrapper.findAll('[role="option"]');
    expect(alpha!.get('[data-testid="presence-badge"]').text()).toBe('Folder not found');
    expect(alpha!.attributes('title')).toBe('/w/alpha (folder not found)');
    expect(beta!.get('[data-testid="presence-badge"]').text()).toBe('Not available');
    expect(beta!.attributes('title')).toBe('/w/beta (not available)');
    // the folder's trust can wait until it is back
    expect(beta!.find('[data-testid="untrusted-badge"]').exists()).toBe(false);

    await beta!.trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const request = api.overlayRequests[0];
    expect(request?.kind === 'menu' && request.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Locate…', '-', 'Move up', 'Move down', '-', 'Project look…', '-', 'Remove project']);
    expect(api.removeProject).toHaveBeenCalledWith('p2');
  });

  it('shows a missing project\'s Locate notice under its row: Locate…, the move\'s progress, a pause with Retry, a refusal', async () => {
    const api = fakeShellApi();
    const base = { ...STATE.projects[0]!, presence: 'missing' as const };
    const mountWith = (project: ShellProject) => track(mount(ProjectsSection, {
      props: { api, projects: [project], selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const absent = mountWith(base).get('[data-testid="project-locate"]');
    expect(absent.attributes('data-state')).toBe('absent');
    await absent.get('[data-testid="project-locate-button"]').trigger('click');
    expect(api.locateProject).toHaveBeenCalledWith('p1');

    const running = mountWith({ ...base, relocation: { state: 'running', step: 'sessions', done: 2, total: 5 } }).get('[data-testid="project-locate"]');
    expect(running.attributes('data-state')).toBe('running');
    expect(running.get('[data-testid="project-locate-progress"]').text()).toBe('Moving chats: 2 of 5 chats');
    expect(running.find('[data-testid="project-locate-button"]').exists()).toBe(false);

    const paused = mountWith({ ...base, relocation: { state: 'paused', step: 'sessions', done: 2, total: 5, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/alpha-new' } }).get('[data-testid="project-locate"]');
    expect(paused.get('[data-testid="project-locate-progress"]').text()).toBe('Paused. Moving chats: 2 of 5 chats');
    expect(paused.find('[data-testid="project-locate-button"]').exists()).toBe(false);
    expect(paused.get('[data-testid="project-locate-reason"]').attributes('data-code')).toBe('conflict');
    await paused.get('[data-testid="project-locate-retry"]').trigger('click');
    expect(api.retryRelocation).toHaveBeenCalledWith('p1');
    // its core cannot abandon a move
    expect(paused.find('[data-testid="project-locate-abandon"]').exists()).toBe(false);

    const refused = mountWith({ ...base, relocation: { state: 'refused', reason: { code: 'sameFolder', text: 'You picked the project\'s own folder.' } } }).get('[data-testid="project-locate"]');
    expect(refused.get('[data-testid="project-locate-reason"]').text()).toBe('You picked the project\'s own folder.');
    expect(refused.find('[data-testid="project-locate-button"]').exists()).toBe(true);
  });

  it('names every step of a move on its row, one chat in the singular, a step with no chats to count by its name, and a step a newer core adds as moving', () => {
    const api = fakeShellApi();
    const base = { ...STATE.projects[0]!, presence: 'missing' as const };
    const progress = (relocation: ShellRelocation) => track(mount(ProjectsSection, {
      props: { api, projects: [{ ...base, relocation }], selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    })).get('[data-testid="project-locate-progress"]').text();
    expect(progress({ state: 'running', step: 'worktrees', done: 3, total: 3 })).toBe('Updating chat worktrees: 3 of 3 chats');
    expect(progress({ state: 'paused', step: 'repair', done: 3, total: 3, reason: { code: 'registryUnreadable', text: 'The registry is unreadable.' }, to: '/w/alpha-new' })).toBe('Paused. Re-linking chat worktrees: 3 of 3 chats');
    expect(progress({ state: 'running', step: 'sessions', done: 0, total: 1 })).toBe('Moving chats: 0 of 1 chat');
    expect(progress({ state: 'running', step: 'checkpoints', done: 0, total: 0 })).toBe('Moving checkpoints');
    expect(progress({ state: 'running', step: 'future' as RelocationStepName, done: 1, total: 2 })).toBe('Moving: 1 of 2 chats');
  });

  it('describes a missing project\'s option by the notice\'s text alone, and speaks a refusal or pause of any row from outside the listbox', async () => {
    const api = fakeShellApi();
    const base = { ...STATE.projects[1]!, presence: 'missing' as const };
    const wrapper = track(mount(ProjectsSection, {
      props: { api, projects: [STATE.projects[0]!, base], selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const alert = () => document.querySelector('[role="alert"][data-testid="project-locate-alert"][data-project-key="p2"]');
    const description = () => wrapper.get('[data-project-key="p2"][role="option"]').attributes('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent?.trim()).join(' ');
    expect(description()).toBe('Moved or renamed? Locate its folder to keep its chats.');
    expect(alert()?.textContent?.trim()).toBe('');

    await wrapper.setProps({ projects: [STATE.projects[0]!, { ...base, relocation: { state: 'refused', reason: { code: 'sameFolder', text: 'You picked the project\'s own folder.' } } }] });
    expect(alert()?.textContent?.trim()).toBe('You picked the project\'s own folder.');
    expect(description()).not.toContain('Locate…');

    await wrapper.setProps({ projects: [STATE.projects[0]!, { ...base, relocation: { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/beta-new' } }] });
    expect(alert()?.textContent?.trim()).toBe('The move paused.');
    expect(description()).not.toContain('Retry');

    await wrapper.setProps({ projects: [STATE.projects[0]!, { ...base, relocation: { state: 'running', step: 'sessions', done: 1, total: 3, reason: { code: 'memoryReadOnly', text: 'Memories wait.' } } }] });
    expect(alert()?.textContent?.trim()).toBe('');
  });

  it('offers Retry for a paused move in the project menu, and Locate… for a missing folder, each doing what the row\'s link does', async () => {
    const api = fakeShellApi();
    const paused: ShellProject = { ...STATE.projects[0]!, presence: 'missing', relocation: { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/alpha-new' } };
    const missing: ShellProject = { ...STATE.projects[1]!, presence: 'missing' };
    const wrapper = track(mount(ProjectsSection, {
      props: { api, projects: [paused, missing], selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const [alpha, beta] = wrapper.findAll('[role="option"]');
    api.answerNext({ kind: 'menu', itemId: 'retry' });
    await alpha!.trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const menu = api.overlayRequests.at(-1);
    expect(menu?.kind === 'menu' && menu.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Retry', '-', 'Move up', 'Move down', '-', 'Project look…', '-', 'Remove project']);
    expect(api.retryRelocation).toHaveBeenCalledWith('p1');

    api.answerNext({ kind: 'menu', itemId: 'locate' });
    await beta!.trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    expect(api.locateProject).toHaveBeenCalledWith('p2');
  });

  it('keeps a missing project\'s row and notice together until the notice has left, once the folder is back', async () => {
    const api = fakeShellApi();
    const missing: ShellProject = { ...STATE.projects[0]!, presence: 'missing' };
    const wrapper = track(mount(ProjectsSection, {
      props: { api, projects: [missing], selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n], stubs: { transition: false } },
      attachTo: document.body,
    }));
    const unit = () => wrapper.find('[role="none"][data-flip="p:p1"]');
    expect(unit().exists()).toBe(true);
    await wrapper.setProps({ projects: [STATE.projects[0]!] });
    expect(unit().find('[data-testid="project-locate"]').exists()).toBe(true);
    await vi.waitFor(() => expect(unit().exists()).toBe(false));
    expect(wrapper.find('[data-testid="project-locate"]').exists()).toBe(false);
    expect(wrapper.find('[role="option"][data-project-key="p1"]').exists()).toBe(true);
  });

  it('titles a missing remote project\'s row by its host, path and presence, and keeps its name room beside the host badge', () => {
    const remote: ShellProject = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', fsPath: '/srv/app', authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux', connection: 'connected', trash: false, presence: 'missing' };
    const wrapper = track(mount(ProjectsSection, {
      props: { api: fakeShellApi(), projects: [remote], selectedKey: remote.key, hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const row = wrapper.get('[role="option"]');
    expect(row.attributes('title')).toBe('prod-1: /srv/app (folder not found)');
    expect(row.get('[data-testid="presence-badge"] span').classes()).toContain('@max-[14.5rem]/row:sr-only');
  });

  it('offers Stop moving… on a paused move\'s row and in the project menu, which abandons it only once the danger confirmation naming both folders is accepted', async () => {
    const api = fakeShellApi();
    const project: ShellProject = { ...STATE.projects[0]!, presence: 'missing', relocation: { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/alpha-new', abandonable: true } };
    const wrapper = track(mount(ProjectsSection, {
      props: { api, projects: [project], selectedKey: 'p1', hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const stop = wrapper.get('[data-testid="project-locate-abandon"]');
    expect(stop.text()).toBe('Stop moving…');

    // cancelled: nothing is abandoned
    await stop.trigger('click');
    await flushPromises();
    const confirm = api.overlayRequests.at(-1);
    expect(confirm).toMatchObject({ kind: 'confirm', danger: true, title: 'Stop moving alpha\'s chats?', confirmLabel: 'Stop Moving', cancelLabel: 'Cancel', detail: { label: 'New folder', text: '/w/alpha-new' } });
    expect(confirm?.kind === 'confirm' && confirm.message).toBe('The chats already moved to /w/alpha-new stay there. The rest stay with /w/alpha, as do the memories and settings not moved yet, and you can locate it again. Nothing moves back.');
    expect(api.abandonRelocation).not.toHaveBeenCalled();

    api.answerNext({ kind: 'confirm', confirmed: true });
    await stop.trigger('click');
    await flushPromises();
    expect(api.abandonRelocation).toHaveBeenCalledWith('p1');

    api.answerNext({ kind: 'menu', itemId: 'abandon' });
    api.answerNext({ kind: 'confirm', confirmed: true });
    await wrapper.get('[role="option"]').trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const menu = api.overlayRequests.find((request) => request.kind === 'menu');
    expect(menu?.kind === 'menu' && menu.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Retry', 'Stop moving…', '-', 'Move up', 'Move down', '-', 'Project look…', '-', 'Remove project']);
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'confirm', danger: true });
    expect(api.abandonRelocation).toHaveBeenCalledTimes(2);
  });

  it('never offers Locate… for a missing folder in a chat worktree: its row, its menu and the chat area say why, Remove still offered', async () => {
    const reason = { code: 'chatWorktree', text: 'C:\\wt is a chat worktree of C:\\acme.' };
    const project: ShellProject = { ...STATE.projects[0]!, presence: 'missing', relocation: { state: 'notLocatable', reason } };
    const api = fakeShellApi();
    const wrapper = track(mount(ProjectsSection, {
      props: { api, projects: [project], selectedKey: project.key, hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const notice = wrapper.get('[data-testid="project-locate"]');
    expect(notice.attributes('data-state')).toBe('notLocatable');
    expect(notice.get('[data-testid="project-locate-reason"]').attributes('data-code')).toBe('chatWorktree');
    expect(notice.get('[data-testid="project-locate-reason"]').text()).toBe(reason.text);
    expect(notice.find('[data-testid="project-locate-button"]').exists()).toBe(false);
    api.answerNext({ kind: 'menu', itemId: 'remove' });
    await wrapper.get('[role="option"]').trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    const labels = request?.kind === 'menu' ? request.items.map((item) => (item.kind === 'item' ? item.label : '-')) : [];
    expect(labels).not.toContain('Locate…');
    expect(labels).toContain('Remove project');

    const { selectedChat: _chat, ...rest } = STATE;
    const app = mountApp(fakeShellApi([], { getState: vi.fn(async () => ({ ...rest, projects: [project], selected: { projectKey: project.key }, chatViewShown: false })) }));
    await flushPromises();
    const absent = app.get('[data-testid="chat-slot"] [data-testid="absent-project"]');
    expect(absent.find('[data-testid="absent-project-locate"]').exists()).toBe(false);
    expect(absent.get('[data-testid="absent-project-locate-reason"]').text()).toBe(reason.text);
    expect(absent.find('[data-testid="absent-project-remove"]').exists()).toBe(true);
  });

  it('offers Locate… on a missing remote project, and turns it off naming the update on a host whose server cannot move folders, Remove still offered', async () => {
    const api = fakeShellApi();
    const remote: ShellProject = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux', connection: 'connected', trash: false, presence: 'missing' };
    const mountWith = (project: ShellProject) => track(mount(ProjectsSection, {
      props: { api, projects: [project], selectedKey: project.key, hosts: [], view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, collapsed: false, bodySize: 150 },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
      attachTo: document.body,
    }));
    const supported = mountWith(remote).get('[data-testid="project-locate"]');
    expect(supported.find('[data-testid="project-locate-unsupported"]').exists()).toBe(false);
    await supported.get('[data-testid="project-locate-button"]').trigger('click');
    expect(api.locateProject).toHaveBeenCalledWith('ssh+h1|/srv/app');

    vi.mocked(api.locateProject).mockClear();
    const wrapper = mountWith({ ...remote, locateUnsupported: true });
    const unsupported = wrapper.get('[data-testid="project-locate"]');
    expect(unsupported.get('[data-testid="project-locate-unsupported"]').text()).toBe('Update Damocles on prod-1 to locate this folder.');
    expect(unsupported.get('[data-testid="project-locate-button"]').attributes('disabled')).toBeDefined();
    await unsupported.get('[data-testid="project-locate-button"]').trigger('click');
    expect(api.locateProject).not.toHaveBeenCalled();
    // a refusal from before the host's server was replaced still says why Locate… is off
    const refused = mountWith({ ...remote, locateUnsupported: true, relocation: { state: 'refused', reason: { code: 'sameFolder', text: 'You picked the project\'s own folder.' } } }).get('[data-testid="project-locate"]');
    expect(refused.get('[data-testid="project-locate-unsupported"]').text()).toBe('Update Damocles on prod-1 to locate this folder.');
    expect(refused.get('[data-testid="project-locate-button"]').attributes('disabled')).toBeDefined();
    api.answerNext({ kind: 'menu', itemId: 'remove' });
    await wrapper.get('[role="option"]').trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    const labels = request?.kind === 'menu' ? request.items.map((item) => (item.kind === 'item' ? item.label : '-')) : [];
    expect(labels).not.toContain('Locate…');
    expect(labels).toContain('Remove project');
    expect(api.removeProject).toHaveBeenCalledWith('ssh+h1|/srv/app');
  });

  it('turns the chat area\'s Locate… off with the update it needs on a host whose server cannot move folders, in English and Greek', async () => {
    const { selectedChat: _chat, ...rest } = STATE;
    const remote: ShellProject = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux', connection: 'connected', trash: false, presence: 'missing', locateUnsupported: true };
    const ABSENT: ShellState = { ...rest, projects: [remote], selected: { projectKey: remote.key }, chatViewShown: false };
    const api = fakeShellApi([], { getState: vi.fn(async () => ABSENT) });
    const wrapper = mountApp(api);
    await flushPromises();
    const absent = wrapper.get('[data-testid="chat-slot"] [data-testid="absent-project"]');
    expect(absent.get('[data-testid="absent-project-locate"]').attributes('disabled')).toBeDefined();
    expect(absent.get('[data-testid="absent-project-locate-unsupported"]').text()).toBe('Update Damocles on prod-1 to locate this folder.');
    api.push({ ...ABSENT, locale: 'el' });
    await vi.waitFor(() => expect(wrapper.get('[data-testid="absent-project-locate-unsupported"]').text()).toBe('Ενημερώστε το Damocles στο prod-1 για να εντοπίσετε αυτόν τον φάκελο.'));
  });

  const PROD: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'connected', signInNeeded: false };
  const STAGING: ShellHost = { hostId: 'h2', kind: 'ssh', authorityKey: 'ssh+h2', name: 'staging', connection: 'offline', signInNeeded: false };
  const addMenu = async (api: ReturnType<typeof fakeShellApi>): Promise<string[]> => {
    const wrapper = mountProjects(api, 'p1', [PROD, STAGING]);
    await wrapper.get('[data-testid="add-project"]').trigger('click');
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    return request?.kind === 'menu' ? request.items.map((item) => (item.kind === 'item' ? item.label : '-')) : [];
  };

  it('opens the add menu: a local folder, a remote folder and a folder on each saved host', async () => {
    const api = fakeShellApi();
    api.answerNext({ kind: 'menu', itemId: 'host:h2' });
    expect(await addMenu(api)).toEqual(['Local folder...', 'Remote folder...', '-', 'Folder on prod-1...', 'Folder on staging...']);
    expect(api.openHostFolder).toHaveBeenCalledWith('h2');
    expect(api.openConnect).not.toHaveBeenCalled();
    expect(api.addProject).not.toHaveBeenCalled();
  });

  it('shows every remote entry point in every build: the add button opens its menu, with no gate', async () => {
    const api = fakeShellApi();
    const wrapper = mountProjects(api, 'p1');
    const button = wrapper.get('[data-testid="add-project"]');
    expect(button.attributes('aria-haspopup')).toBe('menu');
    expect(button.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('[data-testid="connect-host"]').exists()).toBe(true);
    await button.trigger('click');
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    expect(request?.kind === 'menu' && request.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Local folder...', 'Remote folder...']);
    expect(api.addProject).not.toHaveBeenCalled();
  });

  it('opens the OS folder picker from Local folder...', async () => {
    const api = fakeShellApi();
    api.answerNext({ kind: 'menu', itemId: 'local' });
    await addMenu(api);
    expect(api.addProject).toHaveBeenCalledOnce();
    expect(api.openConnect).not.toHaveBeenCalled();
  });

  it('puts Connect to host after the view switch and before the add button, opening the Connect dialog on its host list', async () => {
    const api = fakeShellApi();
    const wrapper = mountProjects(api, 'p1', [PROD]);
    const actions = wrapper.findAll('[data-testid="sidebar-section-actions"] button');
    expect(actions.map((button) => button.attributes('data-testid'))).toEqual(['projects-view', 'connect-host', 'add-project']);
    expect(actions[1]!.attributes()).toMatchObject({ 'aria-label': 'Connect to host', title: 'Connect to host' });
    await actions[1]!.trigger('click');
    expect(api.openConnect).toHaveBeenCalledWith();
    expect(api.overlayRequests).toEqual([]);
  });

  it('opens the Connect dialog on its host list from Remote folder...', async () => {
    const api = fakeShellApi();
    api.answerNext({ kind: 'menu', itemId: 'remote' });
    await addMenu(api);
    expect(api.openConnect).toHaveBeenCalledWith();
  });
});

// A test that reads the day groups fakes Date at NOW, so the run's own clock never moves a chat across midnight.
const NOW = new Date(2026, 4, 12, 15, 0).getTime();
const LONG_AGO = new Date(2020, 0, 2).getTime();
const CHATS: ShellChat[] = [
  chat({ id: 'c1', title: 'Fix login', timestamp: NOW, status: 'running', loaded: true, model: { provider: 'anthropic', id: 'claude-sonnet-5-5' }, tag: 'auth' }),
  chat({ id: 'c2', title: 'Write docs', timestamp: NOW - 1000, status: 'waiting', tag: 'docs' }),
  chat({ id: 'c3', title: 'Old idea', timestamp: LONG_AGO, model: { provider: 'my-gateway', id: 'custom-model' } }),
];

function mountChats(api: DamoclesShellApi, selectedChatId: string | undefined = 'c1') {
  return track(mount(ChatsSection, {
    props: { api, projectKey: 'p1', stateRevision: 1, projectName: 'alpha', selectedChatId, newChatShortcut: 'Ctrl+N', newChatInWorktreeShortcut: 'Shift+Alt+N', collapsed: false },
    global: { plugins: [shellI18n] },
    attachTo: document.body,
  }));
}

describe('chats section', () => {
  it('lists the project chats as a listbox grouped by day with status, model and tag', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();

    expect(api.listChats).toHaveBeenCalledWith('p1', 1);
    const list = wrapper.get('[role="listbox"]');
    expect(list.attributes('aria-label')).toBe('Chats in alpha');
    expect(list.text()).toMatch(/Today[\s\S]*Fix login[\s\S]*Write docs[\s\S]*Earlier[\s\S]*Old idea/);
    expect(list.text()).not.toContain('Yesterday');
    const first = wrapper.get('[data-chat-id="c1"]');
    expect(first.attributes('aria-selected')).toBe('true');
    expect(first.attributes('data-status')).toBe('running');
    expect(first.text()).toContain('Running');
    expect(first.text()).toContain('Sonnet 5.5');
    expect(first.find('[data-testid="provider-logo"] svg').exists()).toBe(true);
    expect(first.get('[data-testid="chat-tag"]').text()).toBe('auth');
    // The tag sits inside the row's spans, so it is phrasing content too.
    expect(first.get('[data-testid="chat-tag"]').element.tagName).toBe('SPAN');
    expect(wrapper.get('[data-chat-id="c2"]').text()).toContain('Needs you');
    const unknown = wrapper.get('[data-chat-id="c3"]');
    expect(unknown.text()).toContain('custom-model');
    expect(unknown.find('[data-testid="provider-logo"]').exists()).toBe(false);
  });

  it('shows today\'s and yesterday\'s chat times on a 24-hour clock in English and Greek', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 4, 12, 15, 0));
    const api = fakeShellApi([
      chat({ id: 'pm', timestamp: new Date(2026, 4, 12, 14, 5).getTime() }),
      chat({ id: 'night', timestamp: new Date(2026, 4, 11, 0, 5).getTime() }),
    ]);
    const wrapper = mountChats(api, undefined);
    await flushPromises();
    expect(wrapper.get('[data-chat-id="pm"]').text()).toContain('14:05');
    expect(wrapper.get('[data-chat-id="night"]').text()).toContain('00:05');
    expect(wrapper.text()).not.toMatch(/AM|PM/);

    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(wrapper.get('[data-chat-id="pm"]').text()).toContain('14:05');
    expect(wrapper.get('[data-chat-id="night"]').text()).toContain('00:05');
  });

  it('skips group headers with the arrow keys and selects with Enter', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();
    const list = wrapper.get('[role="listbox"]');
    const idOf = (chatId: string): string | undefined => wrapper.get(`[data-chat-id="${chatId}"]`).attributes('id');

    expect(list.attributes('aria-activedescendant')).toBe(idOf('c1'));
    await list.trigger('keydown', { key: 'ArrowDown' });
    await list.trigger('keydown', { key: 'ArrowDown' });
    expect(list.attributes('aria-activedescendant')).toBe(idOf('c3'));
    await list.trigger('keydown', { key: 'ArrowDown' });
    expect(list.attributes('aria-activedescendant')).toBe(idOf('c3'));
    await list.trigger('keydown', { key: 'Home' });
    expect(list.attributes('aria-activedescendant')).toBe(idOf('c1'));
    await list.trigger('keydown', { key: 'End' });
    await list.trigger('keydown', { key: 'Enter' });
    expect(api.selectChat).toHaveBeenCalledWith('c3');
  });

  it('keeps the selection where main left it when a select is refused', async () => {
    const api = fakeShellApi(CHATS, { selectChat: vi.fn(async () => ({ ok: false as const, reason: 'leased' as const })) });
    const wrapper = mountChats(api);
    await flushPromises();
    await wrapper.get('[data-chat-id="c2"]').trigger('click');
    await flushPromises();
    expect(api.selectChat).toHaveBeenCalledWith('c2');
    expect(wrapper.get('[data-chat-id="c1"]').attributes('aria-selected')).toBe('true');
    expect(wrapper.get('[data-chat-id="c2"]').attributes('aria-selected')).toBe('false');
    // one background class per state, so the pointer never takes the selected row's tint
    expect(wrapper.get('[data-chat-id="c1"]').classes().filter((name) => name.includes('bg-(--d-'))).toEqual(['bg-(--d-accent-soft)']);
    expect(wrapper.get('[data-chat-id="c2"]').classes().filter((name) => name.includes('bg-(--d-'))).toEqual(['hover:bg-(--d-hover)']);
  });

  it('builds the context menu from the chat and runs the chosen action', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();
    const labels = (index: number): string[] => {
      const request = api.overlayRequests[index];
      return request?.kind === 'menu' ? request.items.map((item) => (item.kind === 'item' ? item.label : '-')) : [];
    };

    api.answerNext({ kind: 'menu', itemId: 'removeTag' });
    await wrapper.get('[data-chat-id="c1"]').trigger('contextmenu', { clientX: 10, clientY: 20 });
    await flushPromises();
    expect(api.overlayRequests[0]).toMatchObject({ label: 'Actions for Fix login' });
    expect(labels(0)).toEqual(['Open', '-', 'Rename chat', 'Change tag', 'Remove tag', '-', 'Delete chat']);
    expect(api.tagChat).toHaveBeenCalledWith('c1', null);

    api.answerNext({ kind: 'menu', itemId: 'open' });
    await wrapper.get('[data-chat-id="c3"]').trigger('contextmenu', { clientX: 10, clientY: 20 });
    await flushPromises();
    expect(labels(1)).toEqual(['Open', '-', 'Rename chat', 'Tag chat', '-', 'Delete chat']);
    expect(api.selectChat).toHaveBeenCalledWith('c3');

    const list = wrapper.get('[role="listbox"]');
    await list.trigger('keydown', { key: 'F10', shiftKey: true });
    await flushPromises();
    expect(api.overlayRequests[2]?.kind).toBe('menu');
  });

  it('offers only Open and Delete for a chat with no saved conversation, by menu, row buttons and F2', async () => {
    const api = fakeShellApi([chat({ id: 'new:panel-1', title: '', actions: ['delete'] }), ...CHATS]);
    const wrapper = mountChats(api, 'new:panel-1');
    await flushPromises();

    await wrapper.get('[data-chat-id="new:panel-1"]').trigger('contextmenu', { clientX: 10, clientY: 20 });
    await flushPromises();
    const request = api.overlayRequests[0];
    expect(request).toMatchObject({ label: 'Actions for New chat' });
    expect(request?.kind === 'menu' && request.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Open', '-', 'Delete chat']);

    const row = wrapper.get('[data-chat-id="new:panel-1"]');
    expect(row.find('[data-testid="chat-action-rename"]').exists()).toBe(false);
    expect(row.find('[data-testid="chat-action-tag"]').exists()).toBe(false);
    expect(row.get('[data-testid="chat-action-delete"]').attributes('title')).toBe('Delete chat');
    await wrapper.get('[role="listbox"]').trigger('keydown', { key: 'F2' });
    expect(wrapper.find('[data-testid="chat-rename"]').exists()).toBe(false);
  });

  it('offers only Open for a mirrored chat of a host with no connection, by menu, row buttons and keys', async () => {
    const mirrored = chat({
      id: 'm1',
      title: 'Mirrored',
      tag: 'auth',
      actions: [],
      worktree: { worktreeId: 'a1b2c3d4', branch: 'damocles/m1', status: 'live' },
    });
    const api = fakeShellApi([mirrored]);
    const wrapper = mountChats(api, 'm1');
    await flushPromises();

    await wrapper.get('[data-chat-id="m1"]').trigger('contextmenu', { clientX: 10, clientY: 20 });
    await flushPromises();
    const request = api.overlayRequests[0];
    expect(request?.kind === 'menu' && request.items.map((item) => (item.kind === 'separator' ? '-' : item.label))).toEqual(['Open']);

    const row = wrapper.get('[data-chat-id="m1"]');
    for (const action of ['rename', 'tag', 'delete', 'new-in-worktree']) expect(row.find(`[data-testid="chat-action-${action}"]`).exists()).toBe(false);
    const list = wrapper.get('[role="listbox"]');
    await list.trigger('keydown', { key: 'F2' });
    await list.trigger('keydown', { key: 'Delete' });
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-rename"]').exists()).toBe(false);
    expect(api.overlayRequests).toHaveLength(1);
    expect(api.renameChat).not.toHaveBeenCalled();
    expect(api.tagChat).not.toHaveBeenCalled();
    expect(api.deleteChat).not.toHaveBeenCalled();
  });

  it('confirms a delete in the overlay, warns for a running or waiting chat and deletes only when confirmed', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();

    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-chat-id="c1"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[0]).toEqual({
      kind: 'confirm',
      title: 'Delete chat?',
      message: 'Its conversation and checkpoints are deleted. This cannot be undone.',
      detail: { label: 'Chat', text: 'Fix login' },
      warning: { text: 'This chat is still running. Deleting it stops the agent.', running: true },
      confirmLabel: 'Delete',
      cancelLabel: 'Cancel',
      danger: true,
    });
    expect(api.deleteChat).not.toHaveBeenCalled();

    await wrapper.get('[data-chat-id="c2"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[1]).toMatchObject({ warning: { text: 'This chat is waiting for you. Deleting it stops the agent.', running: false } });

    api.answerNext({ kind: 'confirm', confirmed: true });
    const list = wrapper.get('[role="listbox"]');
    await list.trigger('keydown', { key: 'End' });
    await list.trigger('keydown', { key: 'Delete' });
    await flushPromises();
    expect(api.overlayRequests[2]).not.toHaveProperty('warning');
    expect(api.deleteChat).toHaveBeenCalledWith('c3');

    shellI18n.global.locale.value = 'el';
    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-chat-id="c1"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[3]).toMatchObject({
      title: 'Διαγραφή συνομιλίας;',
      message: 'Η συζήτηση και τα σημεία ελέγχου της διαγράφονται. Η ενέργεια δεν αναιρείται.',
      detail: { label: 'Συνομιλία', text: 'Fix login' },
    });
  });

  it("asks for a chat's artifacts before its delete confirmation, offers the checkbox only when it has some, and passes the choice", async () => {
    const api = fakeShellApi(CHATS);
    const order: string[] = [];
    vi.mocked(api.chatArtifacts).mockImplementation(async (chatId: string) => {
      order.push(`count:${chatId}`);
      if (chatId === 'c1') return { count: 3, titles: ['Release dashboard', 'Bundle size report', 'Release checklist'] };
      if (chatId === 'c2') return { count: 1, titles: ['CI heatmap'] };
      return chatId === 'c3' ? { count: 0, titles: [] } : undefined;
    });
    vi.mocked(api.requestOverlay).mockImplementation(async (request: OverlayRequest) => {
      order.push(request.kind);
      api.overlayRequests.push(request);
      return { kind: 'confirm', confirmed: true, ...(request.kind === 'confirm' && request.option ? { checked: api.overlayRequests.length === 1 } : {}) };
    });
    const wrapper = mountChats(api);
    await flushPromises();

    await wrapper.get('[data-chat-id="c1"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(order).toEqual(['count:c1', 'confirm']);
    expect(api.overlayRequests[0]).toMatchObject({
      confirmLabel: 'Delete',
      option: {
        label: 'Also delete its 3 artifacts',
        checkedConfirmLabel: 'Delete chat and 3 artifacts',
        lines: ['Release dashboard', 'Bundle size report', 'Release checklist'],
        uncheckedNote: 'They stay in the gallery as from a deleted chat.',
      },
    });
    expect(api.deleteChat).toHaveBeenLastCalledWith('c1', true);

    await wrapper.get('[data-chat-id="c2"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[1]).toMatchObject({
      option: { label: 'Also delete its artifact', checkedConfirmLabel: 'Delete chat and 1 artifact', lines: ['CI heatmap'], uncheckedNote: 'It stays in the gallery as from a deleted chat.' },
    });
    expect(api.deleteChat).toHaveBeenLastCalledWith('c2');

    // No artifacts, and a core that keeps no gallery: no checkbox, and no flag.
    await wrapper.get('[data-chat-id="c3"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[2]).not.toHaveProperty('option');
    expect(api.deleteChat).toHaveBeenLastCalledWith('c3');
    vi.mocked(api.chatArtifacts).mockResolvedValueOnce(undefined);
    await wrapper.get('[data-chat-id="c1"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[3]).not.toHaveProperty('option');
    expect(api.deleteChat).toHaveBeenLastCalledWith('c1');
  });

  it('still confirms and deletes a chat whose artifact count failed, with no checkbox', async () => {
    const api = fakeShellApi(CHATS);
    vi.mocked(api.chatArtifacts).mockRejectedValue(new Error('The core of ssh:box is not connected'));
    vi.mocked(api.requestOverlay).mockImplementation(async (request: OverlayRequest) => {
      api.overlayRequests.push(request);
      return { kind: 'confirm', confirmed: true };
    });
    const wrapper = mountChats(api);
    await flushPromises();
    await wrapper.get('[data-chat-id="c1"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests).toHaveLength(1);
    expect(api.overlayRequests[0]).not.toHaveProperty('option');
    expect(api.deleteChat).toHaveBeenCalledExactlyOnceWith('c1');
  });

  // An option's children are presentational, so its mouse shortcuts stay hidden; the context menu, F2 and Delete reach them.
  it('keeps the hover actions out of the option\'s name and the Tab order', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();
    const row = wrapper.get('[data-chat-id="c1"]');
    for (const action of ['rename', 'tag', 'delete']) {
      const button = row.get(`[data-testid="chat-action-${action}"]`);
      expect(button.attributes('tabindex')).toBe('-1');
      expect(button.attributes('aria-label')).toBeUndefined();
      expect(button.element.closest('[role="option"] [aria-hidden="true"]')).not.toBeNull();
    }
  });

  it('renames inline with F2, trims the name and cancels with Escape', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();
    const list = wrapper.get('[role="listbox"]');

    await list.trigger('keydown', { key: 'F2' });
    await flushPromises();
    const input = wrapper.get('[data-testid="chat-rename"] input');
    expect(input.attributes('placeholder')).toBe('Enter new name…');
    // The editor replaces the option, so the listbox names no active descendant until it closes.
    expect(list.attributes('aria-activedescendant')).toBeUndefined();
    expect(document.activeElement).toBe(input.element);
    await input.setValue('  Login fix  ');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(api.renameChat).toHaveBeenCalledWith('c1', 'Login fix');
    expect(wrapper.find('[data-testid="chat-rename"]').exists()).toBe(false);
    expect(list.attributes('aria-activedescendant')).toBe(wrapper.get('[data-chat-id="c1"]').attributes('id'));

    await wrapper.get('[data-chat-id="c2"] [data-testid="chat-action-rename"]').trigger('click');
    await wrapper.get('[data-testid="chat-rename"] input').trigger('keydown', { key: 'Escape' });
    expect(wrapper.find('[data-testid="chat-rename"]').exists()).toBe(false);
    expect(api.renameChat).toHaveBeenCalledTimes(1);
  });

  it('tags through the overlay tag picker', async () => {
    const api = fakeShellApi(CHATS);
    api.answerNext({ kind: 'tagPicker', tag: 'later' });
    const wrapper = mountChats(api);
    await flushPromises();
    await wrapper.get('[data-chat-id="c3"] [data-testid="chat-action-tag"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[0]).toMatchObject({ kind: 'tagPicker', tags: ['auth', 'docs'], placeholder: 'Enter tag…' });
    expect(api.overlayRequests[0]).not.toHaveProperty('current');
    expect(api.tagChat).toHaveBeenCalledWith('c3', 'later');
  });

  it('filters by tag chip, searches through main and shows the empty texts', async () => {
    vi.useFakeTimers();
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();

    const chip = wrapper.get('[data-testid="tag-chip"][data-tag="docs"]');
    await chip.trigger('click');
    expect(chip.attributes('aria-pressed')).toBe('true');
    expect(wrapper.findAll('[role="option"]').map((o) => o.attributes('data-chat-id'))).toEqual(['c2']);
    await chip.trigger('click');

    await wrapper.get('[data-testid="chat-search-toggle"]').trigger('click');
    await wrapper.get('[data-testid="chat-search"]').setValue('nothing here');
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(api.searchChats).toHaveBeenCalledWith('p1', 'nothing here', 1);
    expect(wrapper.get('[data-testid="chats-no-match"]').text()).toBe('No chats found');

    const empty = mountChats(fakeShellApi([]), undefined);
    await flushPromises();
    expect(empty.get('[data-testid="chats-empty"]').text()).toContain('No chats in alpha yet.');
    await empty.get('[data-testid="chats-empty"] button').trigger('click');
  });

  it('hides chips that wrap behind an "all tags" menu of at most 100 most used tags, the active filter included', async () => {
    const many = Array.from({ length: 120 }, (_, i) => chat({ id: `t${i}`, tag: `tag-${String(i).padStart(3, '0')}` }));
    many.push(chat({ id: 'extra', tag: 'tag-119' }));
    const api = fakeShellApi(many);
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function offsetTop(this: HTMLElement) {
      return this.dataset['testid'] === 'tag-chip' && [...(this.parentElement?.children ?? [])].indexOf(this) >= 3 ? 20 : 0;
    });
    const wrapper = mountChats(api);
    await flushPromises();
    FakeResizeObserver.instances.find((observer) => observer.observed[0]?.getAttribute('role') === 'group')!.callback();
    await flushPromises();

    const allTags = wrapper.get('[data-testid="all-tags"]');
    expect(allTags.text()).toBe('+117');
    expect(allTags.attributes('aria-label')).toBe('+117 more tags');
    expect(wrapper.findAll('[data-testid="tag-chip"].invisible')).toHaveLength(117);
    // The least used tag sorts last, past the first 100, until it is the active filter.
    await wrapper.get('[data-testid="tag-chip"][data-tag="tag-118"]').trigger('click');
    api.answerNext({ kind: 'menu', itemId: '99' });
    await allTags.trigger('click');
    await flushPromises();
    const request = api.overlayRequests[0];
    expect(request?.kind === 'menu' && request.items).toHaveLength(100);
    expect(request).toMatchObject({ label: 'All tags', filterPlaceholder: 'Filter 100 tags' });
    expect(request?.kind === 'menu' && request.items[0]).toMatchObject({ label: 'tag-000', shortcut: '1', checked: false });
    expect(request?.kind === 'menu' && request.items.find((item) => item.kind === 'item' && item.label === 'tag-118')).toMatchObject({ checked: true });
    expect(request?.kind === 'menu' && request.items.some((item) => item.kind === 'item' && item.label === 'tag-119')).toBe(true);
    expect(wrapper.get('[data-testid="tag-chip"][data-tag="tag-119"]').attributes('aria-pressed')).toBe('true');
  });

  it('starts a new chat in the shown project and refetches when main reports a change', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();
    const button = wrapper.get('[data-testid="new-chat"]');
    expect(button.attributes('title')).toBe('New chat (Ctrl+N)');
    await button.trigger('click');
    expect(api.newChat).toHaveBeenCalledWith();

    api.chatsChanged('p2');
    api.chatsChanged('p1');
    await flushPromises();
    expect(api.listChats).toHaveBeenCalledTimes(2);
  });

  it('names no active descendant for a selected chat the virtual list has not rendered', async () => {
    const many = Array.from({ length: 60 }, (_, i) => chat({ id: `m${i}` }));
    const wrapper = mountChats(fakeShellApi(many), 'm59');
    await flushPromises();
    expect(wrapper.find('[data-chat-id="m59"]').exists()).toBe(false);
    expect(wrapper.get('[role="listbox"]').attributes('aria-activedescendant')).toBeUndefined();
  });

  it('drops the previous project\'s chats when the new project\'s list fails, and retries on request', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();
    expect(wrapper.findAll('[role="option"]')).toHaveLength(3);

    vi.mocked(api.listChats).mockRejectedValueOnce(new Error('Unknown project'));
    await wrapper.setProps({ projectKey: 'p2', projectName: 'beta' });
    await flushPromises();
    expect(wrapper.findAll('[role="option"]')).toHaveLength(0);
    expect(wrapper.get('[data-testid="chats-load-failed"] [role="alert"]').text()).toBe('Damocles could not load the chats.');

    await wrapper.get('[data-testid="chats-load-failed"] button').trigger('click');
    await flushPromises();
    expect(api.listChats).toHaveBeenLastCalledWith('p2', 1);
    expect(wrapper.find('[data-testid="chats-load-failed"]').exists()).toBe(false);
    expect(wrapper.findAll('[role="option"]')).toHaveLength(3);
  });

  it('ignores a failed load that a later refresh superseded', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();
    let fail!: (err: Error) => void;
    vi.mocked(api.listChats).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    api.chatsChanged('p1');
    api.chatsChanged('p1');
    await flushPromises();
    fail(new Error('Unknown project'));
    await flushPromises();
    expect(wrapper.find('[data-testid="chats-load-failed"]').exists()).toBe(false);
    expect(wrapper.findAll('[role="option"]')).toHaveLength(3);
  });

  // Main answers null for a project that left its list after the state the key came from, and has sent the next state.
  it('waits for the next state when the project left main\'s list, showing no failure and no other project\'s chats', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await flushPromises();
    vi.mocked(api.listChats).mockResolvedValueOnce(null);
    api.chatsChanged('p1');
    await flushPromises();
    expect(wrapper.findAll('[role="option"]')).toHaveLength(3);
    expect(wrapper.find('[data-testid="chats-load-failed"]').exists()).toBe(false);

    vi.mocked(api.listChats).mockResolvedValueOnce(null);
    await wrapper.setProps({ projectKey: 'p2', projectName: 'beta', stateRevision: 2 });
    await flushPromises();
    expect(api.listChats).toHaveBeenLastCalledWith('p2', 2);
    expect(wrapper.findAll('[role="option"]')).toHaveLength(0);
    expect(wrapper.find('[data-testid="chats-load-failed"]').exists()).toBe(false);

    await wrapper.setProps({ projectKey: 'p1', projectName: 'alpha', stateRevision: 3 });
    await flushPromises();
    expect(api.listChats).toHaveBeenLastCalledWith('p1', 3);
    expect(wrapper.findAll('[role="option"]')).toHaveLength(3);
  });
});

describe('sidebar layout', () => {
  it('reports its own margin-left slide, and no transition its sections run', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const transition = (element: Element, type: string, propertyName: string) => element.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { propertyName }));
    const nav = wrapper.get('[data-testid="sidebar"]').element;
    transition(nav, 'transitionrun', 'margin-left');
    transition(nav, 'transitionend', 'margin-left');
    transition(nav, 'transitionrun', 'width');
    transition(wrapper.get('[data-testid="files-section"]').element, 'transitionrun', 'margin-left');
    transition(nav, 'transitioncancel', 'margin-left');
    expect(wrapper.emitted('slide')).toEqual([[true], [false], [false]]);
  });

  it('lists Files only for an open project; the home folder shows the open-a-project hint', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: { ...STATE, selected: { projectKey: 'home', chatId: 'c1' } } }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    expect(wrapper.get('[data-testid="files-section"]').text()).toContain('Open a project to see its files.');
    expect(api.listFiles).not.toHaveBeenCalled();

    await wrapper.setProps({ state: STATE });
    await flushPromises();
    expect(api.listFiles).toHaveBeenCalledWith({ projectKey: 'p1', relativeDir: '' });
  });

  it('dims the Files tree of a remote project once its host\'s drop outlasted the grace, or while it is not connected at all', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const host: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'connected', signInNeeded: false };
      const project = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh' as const, key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux' as const, connection: 'connected' as const, trash: false };
      const remote: ShellState = { ...STATE, hosts: [host], projects: [project], selected: { projectKey: project.key, chatId: 'c1' } };
      const api = fakeShellApi(CHATS);
      const wrapper = track(mount(Sidebar, { props: { api, state: remote }, global: sidebarGlobal(api), attachTo: document.body }));
      await flushPromises();
      const away = () => wrapper.get('[data-testid="files-tree"]').attributes('data-away');
      expect(away()).toBeUndefined();
      await wrapper.setProps({ state: { ...remote, hosts: [{ ...host, reconnect: { phase: 'suspect', since: Date.now() } }] } });
      expect(away()).toBeUndefined();
      vi.advanceTimersByTime(OFFLINE_GRACE_MS);
      await flushPromises();
      expect(away()).toBe('true');
      expect(wrapper.get('[data-testid="files-tree"]').classes()).toContain('opacity-(--d-opacity-disabled)');
      await wrapper.setProps({ state: remote });
      expect(away()).toBeUndefined();
      // a host the loop does not run for dims as soon as its project is not connected
      await wrapper.setProps({ state: { ...remote, hosts: [{ ...host, connection: 'offline' }], projects: [{ ...project, connection: 'offline' }] } });
      expect(away()).toBe('true');
      // a local project never dims
      await wrapper.setProps({ state: STATE });
      expect(away()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells Files when the selected project\'s host cannot copy files, naming the host', async () => {
    const host: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'connected', signInNeeded: false };
    const project = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh' as const, key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux' as const, connection: 'connected' as const, trash: false };
    const remote: ShellState = { ...STATE, hosts: [host], projects: [project], selected: { projectKey: project.key, chatId: 'c1' } };
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: remote }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const explanation = () => wrapper.find('[data-testid="files-transfers-unsupported"]');
    expect(explanation().exists()).toBe(false);
    await wrapper.setProps({ state: { ...remote, projects: [{ ...project, transfersUnsupported: true }] } });
    expect(explanation().text()).toBe('The Damocles server on prod-1 is too old to copy files. Reconnect to update it.');
    expect(wrapper.get('[data-testid="files-copy-here"]').attributes('disabled')).toBeDefined();
  });

  // reading-flow covers Tab and assistive technology, but the default layout keeps DOM order equal to visual order anyway
  it("lists a remote project's docked Ports section last in the DOM, where it shows, after every ordered section", async () => {
    const host: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'connected', signInNeeded: false };
    const project = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh' as const, key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux' as const, connection: 'connected' as const, trash: false };
    const remote: ShellState = { ...STATE, hosts: [host], projects: [project], selected: { projectKey: project.key, chatId: 'c1' } };
    const api = fakeShellApi(CHATS, { ports: fakePortsApi(async () => ({ hostId: 'h1', autoForwardMode: 'all', autoForward: true, connected: true, rows: [] })) });
    const wrapper = track(mount(Sidebar, { props: { api, state: remote }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const sections = wrapper.findAll('section[data-section]').map((found) => ({ name: found.attributes('data-section'), order: Number((found.element as HTMLElement).style.order) }));
    expect(sections.map((found) => found.name)).toEqual([...SIDEBAR_SECTIONS, 'ports']);
    expect(sections.map((found) => found.order)).toEqual([...sections.map((found) => found.order)].sort((a, b) => a - b));
  });

  // jsdom has no DataTransfer; the one a header drag fills is the one each drop target reads.
  function fakeTransfer(): DataTransfer {
    const types: string[] = [];
    return { types, effectAllowed: 'none', dropEffect: 'none', setData: (type: string) => types.push(type), setDragImage: () => {} } as unknown as DataTransfer;
  }
  const section = (wrapper: VueWrapper, name: string) => wrapper.get(`section[data-section="${name}"]`);
  const cssOrder = (wrapper: VueWrapper, name: string): string => (section(wrapper, name).element as HTMLElement).style.order;
  // The sidebar's measured height, which sizes the filler and so every sash's range.
  async function setSidebarHeight(height: number): Promise<void> {
    const sidebarSize = FakeResizeObserver.instances.find((observer) => observer.observed[0]?.getAttribute('data-testid') === 'sidebar')!;
    (sidebarSize.callback as (entries: unknown[]) => void)([{ contentBoxSize: [{ inlineSize: 300, blockSize: height }] }]);
    await flushPromises();
  }
  const sashBetween = (wrapper: VueWrapper, above: string, below: string) => wrapper.get(`[data-testid="section-sash"][data-between="${above} ${below}"]`);
  // A sized section's body in px, from its flex basis; the filler has none.
  const bodyPx = (wrapper: VueWrapper, name: string): number => Number(/calc\(([\d.]+)px/.exec((section(wrapper, name).element as HTMLElement).style.flex)?.[1]);

  it('reports a section collapse with the sidebar\'s own fields alone and keeps a section at 60px or more', async () => {
    const api = fakeShellApi(CHATS);
    const state: ShellState = STATE;
    const wrapper = track(mount(Sidebar, { props: { api, state }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSidebarHeight(800);

    const sash = sashBetween(wrapper, 'projects', 'chats');
    await sash.trigger('keydown', { key: 'Home' });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sections: expect.objectContaining({ projects: { collapsed: false, size: 60 } }) }));
    await sash.trigger('keydown', { key: 'ArrowUp' });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sections: expect.objectContaining({ projects: { collapsed: false, size: 60 } }) }));

    await wrapper.get('[data-testid="sidebar-projects"] button[aria-expanded]').trigger('click');
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith({
      sidebarWidth: 300,
      sections: { projects: { collapsed: true, size: 60 }, chats: { collapsed: false }, files: { collapsed: false, size: 230 }, search: { collapsed: true, size: 260 }, repos: { collapsed: true, size: 220 }, scm: { collapsed: true, size: 300 }, graph: { collapsed: true, size: 190 } },
      sectionOrder: ['projects', 'chats', 'files', 'scm', 'graph', 'repos', 'search'],
      search: {},
      scm: { viewMode: 'list', sortKey: 'path' },
      repositories: {},
      graph: {},
    });
    // Nothing above the first gap can give or take height now: its sash stays, disabled, as VS Code's does.
    expect(sashBetween(wrapper, 'projects', 'chats').attributes()).toMatchObject({ 'data-disabled': 'true' });
    expect(sashBetween(wrapper, 'projects', 'chats').attributes()).not.toHaveProperty('tabindex');
    // The report crosses the context bridge, which cannot clone a Vue proxy.
    expect(() => structuredClone(vi.mocked(api.reportSidebarLayout).mock.lastCall![0])).not.toThrow();
    expect(wrapper.get('[data-testid="sidebar-projects"] button[aria-expanded]').attributes('aria-expanded')).toBe('false');
    // A collapsed body stays in the DOM so its height can animate, but leaves the focus order and the accessibility tree.
    const bodyId = wrapper.get('[data-testid="sidebar-projects"] button[aria-controls]').attributes('aria-controls')!;
    expect(wrapper.get(`[id="${bodyId}"]`).attributes()).toHaveProperty('inert');
    expect((wrapper.get('[data-testid="sidebar"]').element as HTMLElement).style.transition).toContain('margin-left');
  });

  it('keeps a Projects/Chats sash drag through state pushes, then adopts only a layout main replaced', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSidebarHeight(800);
    const sash = sashBetween(wrapper, 'projects', 'chats');
    const projects = (): number => bodyPx(wrapper, 'projects');
    const push = (projects: { collapsed: boolean; size: number }, layoutRevision = 0) =>
      wrapper.setProps({ state: { ...STATE, layout: { ...STATE.layout, sections: { ...STATE.layout.sections, projects } }, layoutRevision } });
    // The first sash's value is its position, the Projects body above it.
    expect(sash.attributes('aria-valuenow')).toBe('150');

    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 200 });
    await sash.trigger('pointermove', { pointerId: 1, clientY: 300 });
    expect(projects()).toBe(250);
    // Main pushes a whole new state, unchanged and then changed, between the last move and the release.
    await push({ collapsed: false, size: 150 });
    expect(projects()).toBe(250);
    await push({ collapsed: false, size: 120 });
    expect(projects()).toBe(250);
    await sash.trigger('pointerup', { pointerId: 1, clientY: 300 });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sections: { projects: { collapsed: false, size: 250 }, chats: { collapsed: false }, files: { collapsed: false, size: 230 }, search: { collapsed: true, size: 260 }, repos: { collapsed: true, size: 220 }, scm: { collapsed: true, size: 300 }, graph: { collapsed: true, size: 190 } } }));

    // A push main made for another reason carries older sizes; only Restore default layout (a new revision) replaces them.
    await push({ collapsed: false, size: 120 });
    expect(projects()).toBe(250);
    await push({ collapsed: false, size: 100 });
    expect(projects()).toBe(250);
    await push({ collapsed: false, size: 100 }, 1);
    expect(projects()).toBe(100);
  });

  it('fits sections that overflow in proportion, and keeps a section the user expands at its size while the ones below give way first', async () => {
    const api = fakeShellApi(CHATS);
    const sections = { ...STATE.layout.sections, scm: { collapsed: false, size: 300 } };
    const wrapper = track(mount(Sidebar, { props: { api, state: { ...STATE, layout: { ...STATE.layout, sections } } }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSidebarHeight(800);
    // The first sash may go down until the three open sections below it are at their 60px minimums.
    const room = Number(sashBetween(wrapper, 'projects', 'chats').attributes('aria-valuemax')) + 2 * 60;
    // 150 + 230 + 300 overflow an 800px sidebar, so all three shrink by the same factor.
    const before = { projects: bodyPx(wrapper, 'projects'), files: bodyPx(wrapper, 'files'), scm: bodyPx(wrapper, 'scm') };
    expect(before.projects + before.files + before.scm).toBeLessThanOrEqual(room);
    expect(before.projects / 150).toBeCloseTo(before.scm / 300, 1);
    expect(before.scm).toBeLessThan(300);

    await wrapper.get('[data-testid="search-section"] button[aria-expanded]').trigger('click');

    expect(bodyPx(wrapper, 'search')).toBe(260);
    expect(bodyPx(wrapper, 'scm')).toBe(60);
    expect(bodyPx(wrapper, 'projects')).toBe(before.projects);
    expect(before.projects + bodyPx(wrapper, 'files') + 260 + 60).toBe(room);
  });

  // VS Code's SplitView: a sash in every gap, enabled while the sections on each side, past collapsed ones, can trade height.
  it('puts a sash between every two sections, and one beside collapsed sections moves the height of the open ones past them', async () => {
    const api = fakeShellApi(CHATS);
    const sections = { ...STATE.layout.sections, scm: { collapsed: false, size: 300 } };
    // Search and Repositories, collapsed, between Files and Source control, both open; Graph collapsed below
    const sectionOrder = ['projects', 'chats', 'files', 'search', 'repos', 'scm', 'graph'] as const;
    const wrapper = track(mount(Sidebar, { props: { api, state: { ...STATE, layout: { ...STATE.layout, sections, sectionOrder } } }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSidebarHeight(1200);
    const sashes = wrapper.findAll('[data-testid="section-sash"]');
    expect(sashes.map((sash) => [sash.attributes('data-between'), sash.attributes('data-disabled') ?? null, (sash.element as HTMLElement).style.order])).toEqual([
      ['projects chats', null, '2'],
      ['chats files', null, '4'],
      ['files search', null, '6'],
      ['search repos', null, '8'],
      ['repos scm', null, '10'],
      ['scm graph', 'true', '12'],
    ]);
    expect(sashBetween(wrapper, 'search', 'repos').attributes('aria-label')).toBe('Resize the Search and Repositories sections');

    // Between Search and Repositories, both collapsed: Files above grows and Source control below gives.
    const sash = sashBetween(wrapper, 'search', 'repos');
    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 500 });
    await sash.trigger('pointermove', { pointerId: 1, clientY: 540 });
    await sash.trigger('pointerup', { pointerId: 1, clientY: 540 });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sections: expect.objectContaining({ projects: { collapsed: false, size: 150 }, files: { collapsed: false, size: 270 }, scm: { collapsed: false, size: 260 } }) }));

    // With Source control collapsed nothing below Files can take height, so the sashes under it are disabled.
    await section(wrapper, 'scm').get('button[aria-expanded]').trigger('click');
    expect(['files search', 'search repos', 'repos scm', 'scm graph'].map((between) => sashBetween(wrapper, ...(between.split(' ') as [string, string])).attributes('data-disabled'))).toEqual(['true', 'true', 'true', 'true']);
    expect(sashBetween(wrapper, 'chats', 'files').attributes('data-disabled')).toBeUndefined();
  });

  it('moves the height of the two sections beside a sash after a reorder, wherever the filler sits', async () => {
    const api = fakeShellApi(CHATS);
    const layout = { ...STATE.layout, sectionOrder: ['scm', 'projects', 'chats', 'files', 'search', 'repos', 'graph'] as const, sections: { ...STATE.layout.sections, scm: { collapsed: false, size: 300 } } };
    const wrapper = track(mount(Sidebar, { props: { api, state: { ...STATE, layout } }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSidebarHeight(1200);
    // Chats fills the height the others leave, two gaps below this sash
    const sash = sashBetween(wrapper, 'scm', 'projects');
    expect(sash.attributes('aria-valuenow')).toBe('300');
    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 300 });
    await sash.trigger('pointermove', { pointerId: 1, clientY: 340 });
    await sash.trigger('pointerup', { pointerId: 1, clientY: 340 });
    expect(vi.mocked(api.reportSidebarLayout).mock.lastCall![0].sections).toEqual({ ...layout.sections, scm: { collapsed: false, size: 340 }, projects: { collapsed: false, size: 110 } });
  });

  it('shows the title actions of an expanded section at rest once alwaysShowHeaderActions is on', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const display = (): string => (section(wrapper, 'projects').get('[data-testid="sidebar-section-actions"]').element as HTMLElement).style.display;
    expect(display()).toBe('none');
    await wrapper.setProps({ state: { ...STATE, sidebar: { alwaysShowHeaderActions: true } } });
    expect(display()).toBe('');
  });

  it('reports the expanded Repositories rows of the newest projects only, without an id main would refuse', async () => {
    const api = fakeShellApi(CHATS);
    const saved = Object.fromEntries(Array.from({ length: MAX_REPOSITORY_VIEW_STATES }, (_, index) => [`q${index}`, ['["group","","tags"]']]));
    const wrapper = track(mount(Sidebar, { props: { api, state: { ...STATE, layout: { ...STATE.layout, repositories: saved } } }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    wrapper.getComponent(RepositoriesSection).vm.$emit('expanded', ['["group","","branches"]', `["folder","","branches","${'x'.repeat(MAX_REPOSITORY_ROW_ID_LENGTH)}"]`]);
    await flushPromises();
    const reported = vi.mocked(api.reportSidebarLayout).mock.lastCall![0].repositories;
    expect(Object.keys(reported)).toEqual([...Object.keys(saved).slice(1), 'p1']);
    expect(reported['p1']).toEqual(['["group","","branches"]']);
  });

  it('moves a section dragged by its header onto the half of another section it is dropped on, without moving its DOM node', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const filesNode = section(wrapper, 'files').element;
    vi.spyOn(section(wrapper, 'chats').element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 200));

    const dataTransfer = fakeTransfer();
    await section(wrapper, 'files').get('[data-testid="sidebar-section-header"]').trigger('dragstart', { dataTransfer });
    await section(wrapper, 'chats').trigger('dragover', { dataTransfer, clientY: 150 });
    expect(section(wrapper, 'chats').get('[data-testid="sidebar-section-drop"]').attributes('data-edge')).toBe('before');
    await section(wrapper, 'chats').trigger('dragover', { dataTransfer, clientY: 250 });
    expect(section(wrapper, 'chats').get('[data-testid="sidebar-section-drop"]').attributes('data-edge')).toBe('after');
    await section(wrapper, 'chats').trigger('dragover', { dataTransfer, clientY: 150 });
    await section(wrapper, 'chats').trigger('drop', { dataTransfer, clientY: 150 });

    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sectionOrder: ['projects', 'files', 'chats', 'scm', 'graph', 'repos', 'search'] }));
    expect(() => structuredClone(vi.mocked(api.reportSidebarLayout).mock.lastCall![0])).not.toThrow();
    expect(wrapper.find('[data-testid="sidebar-section-drop"]').exists()).toBe(false);
    expect([cssOrder(wrapper, 'projects'), cssOrder(wrapper, 'files'), cssOrder(wrapper, 'chats')]).toEqual(['1', '3', '5']);
    // The DOM keeps its order (and the section its node), so its lists keep their scroll and focus.
    expect(section(wrapper, 'files').element).toBe(filesNode);
    expect(wrapper.findAll('section[data-section]').map((node) => node.attributes('data-section'))).toEqual(['projects', 'chats', 'files', 'scm', 'graph', 'repos', 'search']);
    // The sashes stay in the gaps, between the sections now on either side.
    expect(wrapper.findAll('[data-testid="section-sash"]').map((sash) => sash.attributes('data-between'))).toEqual(['projects files', 'files chats', 'chats scm', 'scm graph', 'graph repos', 'repos search']);
    expect(wrapper.get('[data-testid="sidebar-announcement"]').text()).toBe('Files moved to position 2 of 7');
  });

  it('ignores a file drag and a section dropped on itself', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const file = fakeTransfer();
    file.setData('application/x-damocles-file', '{}');
    await section(wrapper, 'chats').trigger('dragover', { dataTransfer: file, clientY: 0 });
    await section(wrapper, 'chats').trigger('drop', { dataTransfer: file, clientY: 0 });
    const own = fakeTransfer();
    await section(wrapper, 'chats').get('[data-testid="sidebar-section-header"]').trigger('dragstart', { dataTransfer: own });
    await section(wrapper, 'chats').trigger('dragover', { dataTransfer: own, clientY: 0 });
    expect(wrapper.find('[data-testid="sidebar-section-drop"]').exists()).toBe(false);
    await section(wrapper, 'chats').trigger('drop', { dataTransfer: own, clientY: 0 });
    // A drag cancelled with Escape ends without a drop; nothing is left marked as dragged.
    await section(wrapper, 'chats').get('[data-testid="sidebar-section-header"]').trigger('dragend');
    await section(wrapper, 'files').trigger('dragover', { dataTransfer: own, clientY: 0 });
    expect(wrapper.find('[data-testid="sidebar-section-drop"]').exists()).toBe(false);
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  it('moves a section from its header menu, by pointer or keyboard, and resets the order', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const header = (name: string) => section(wrapper, name).get('[data-testid="sidebar-section-header"]');
    const disabled = () => Object.fromEntries((api.overlayRequests.at(-1) as Extract<OverlayRequest, { kind: 'menu' }>).items.flatMap((item) => (item.kind === 'item' ? [[item.id, item.disabled]] : [])));

    await header('projects').trigger('contextmenu', { clientX: 10, clientY: 20 });
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', label: 'Projects section', anchor: { x: 10, y: 20, width: 0, height: 0 } });
    expect(disabled()).toEqual({ up: true, down: false, reset: true });

    api.answerNext({ kind: 'menu', itemId: 'up' });
    await section(wrapper, 'scm').get('button[aria-expanded]').trigger('keydown', { key: 'F10', shiftKey: true });
    await flushPromises();
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sectionOrder: ['projects', 'chats', 'scm', 'files', 'graph', 'repos', 'search'] }));
    expect(wrapper.get('[data-testid="sidebar-announcement"]').text()).toBe('Source control moved to position 3 of 7');

    await header('search').trigger('contextmenu', { clientX: 0, clientY: 0 });
    await flushPromises();
    expect(disabled()).toEqual({ up: false, down: true, reset: false });

    api.answerNext({ kind: 'menu', itemId: 'reset' });
    await section(wrapper, 'files').get('button[aria-expanded]').trigger('keydown', { key: 'ContextMenu' });
    await flushPromises();
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sectionOrder: ['projects', 'chats', 'files', 'scm', 'graph', 'repos', 'search'] }));
    expect(wrapper.get('[data-testid="sidebar-announcement"]').text()).toBe('Sections back in their default order');
  });

  it('drives the section sashes with the grid sash, the first valued at the Projects body above it', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSidebarHeight(800);
    const sashes = wrapper.findAllComponents(Sash);
    expect(sashes).toHaveLength(6);
    const projects = sashes[0]!;
    expect(projects.attributes('aria-valuenow')).toBe('150');
    expect(projects.classes()).toEqual(expect.arrayContaining(['grid-sash', 'z-3']));
    expect(projects.classes()).not.toContain('z-2');
    expect(projects.attributes('aria-label')).toBe('Resize the Projects and Chats sections');
    await projects.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 200 });
    expect(projects.attributes('data-active')).toBeDefined();
    await projects.trigger('pointerup', { pointerId: 1, clientY: 200 });
  });

  it('resizes the sidebar from the keyboard within 220px and the space the grid\'s columns leave', async () => {
    vi.stubGlobal('innerWidth', 900);
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const sash = wrapper.get('[data-testid="sidebar-sash"]');
    await sash.trigger('keydown', { key: 'Home' });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarWidth: 220 }));
    // The editor shows beside the chat: two 300px columns and the 5px sash between them.
    await sash.trigger('keydown', { key: 'End' });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarWidth: 900 - 605 }));
  });
});
