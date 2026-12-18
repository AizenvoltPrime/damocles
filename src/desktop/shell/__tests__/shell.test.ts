// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { type ContentBounds, type DamoclesShellApi, type DesignFreeze, type ShellChat, type ShellEditorTab, type ShellHost, type ShellProject, type ShellRelocation, type ShellState, type ShellTagColors } from '../../preload/shell-channels';
import type { OverlayRequest } from '../../preload/overlay-channels';
import type { RelocationStepName } from '../../../core/project-relocation/types';
import App from '../App.vue';
import ChatsSection from '../components/ChatsSection.vue';
import { CHAT_LIST_STORE, createChatListStore } from '../chat-list-store';
import ProjectRail from '../components/ProjectRail.vue';
import { createWslReopens } from '../components/wsl-reopen';
import FolderCard from '../components/FolderCard.vue';
import Sidebar from '../components/Sidebar.vue';
import FilesSection from '../components/FilesSection.vue';
import RepositoriesSection from '../scm/RepositoriesSection.vue';
import GraphSection from '../graph/GraphSection.vue';
import SearchSection from '../search/SearchSection.vue';
import { DEFAULT_SEARCH_VIEW } from '../search/search-store';
import Sash from '../layout/Sash.vue';
import { shellI18n } from '../i18n';
import { OFFLINE_GRACE_MS } from '@shared/host-connection';
import type { TagColor } from '@shared/tag-colors';
import { LAYOUT_SETTLED_EVENT, watchContentBounds } from '../content-bounds';
import { chatGroupOf, chatRowsByDate, modelLabel, tagCounts } from '../chat-list';
import { avatarHue, avatarInitial } from '../project-avatar';
import { providerLogoSvg } from '@/components/icons/provider-logos';
import { DESIGN_STRIP } from '@/components/design/design-strip';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { markupSession, startMarkupSession, tabMarkupSessions } from '../editor/markup-session';
import { ensureTweaksSession, tweaksSession } from '../editor/tweaks-session';
import { EDITOR_STATE, FakeResizeObserver, PAGE_PROVIDE, STATE, chat, fakePortsApi, fakeShellApi } from './fakes';

// The sidebar's Files and Search sections read the editor store App provides.
const sidebarGlobal = (api: DamoclesShellApi) => ({ plugins: [shellI18n], provide: { ...PAGE_PROVIDE, [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: createScmStore(api.scm), [CHAT_LIST_STORE as symbol]: createChatListStore(api) } });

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
    const rows = chatRowsByDate([
      chat({ id: 'old', timestamp: new Date(2026, 3, 1).getTime() }),
      chat({ id: 'a', timestamp: new Date(2026, 4, 12, 9).getTime() }),
      chat({ id: 'b', timestamp: new Date(2026, 4, 12, 8).getTime() }),
    ], now);
    expect(rows.map((row) => (row.kind === 'group' ? `#${row.group}` : row.chat.id))).toEqual(['#today', 'a', 'b', '#earlier', 'old']);
  });

  it('nests a design chat under its parent row whatever its date, and keeps one with no listed parent at top level', () => {
    const rows = chatRowsByDate([
      chat({ id: 'design', design: { parentId: 'parent' }, timestamp: new Date(2026, 4, 12, 9).getTime() }),
      chat({ id: 'other', timestamp: new Date(2026, 4, 12, 8).getTime() }),
      chat({ id: 'orphan', design: { parentId: 'deleted' }, timestamp: new Date(2026, 4, 12, 7).getTime() }),
      chat({ id: 'parent', timestamp: new Date(2026, 3, 1).getTime() }),
    ], now);
    expect(rows.map((row) => (row.kind === 'group' ? `#${row.group}` : `${row.nested ? '  ' : ''}${row.chat.id}`))).toEqual(['#today', 'other', 'orphan', '#earlier', 'parent', '  design']);
  });

  it("runs a parent's tree line on past every design chat but its last, where it ends", () => {
    const rows = chatRowsByDate([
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
    const rows = chatRowsByDate([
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
    expect(modelLabel({ provider: 'openai-codex', id: 'gpt-6.3-astra' })).toBe('GPT-6.3 Astra');
    expect(modelLabel({ provider: 'github-copilot', id: 'gpt-6.2-sol' })).toBe('GPT-6.2 Sol (GitHub Copilot)');
    expect(modelLabel({ provider: 'github-copilot', id: 'gpt-6.2-astra' })).toBe('GPT-6.2 Astra');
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
  // the chat's own banner names the host only while the sidebar's notices card is hidden with it
  const HIDDEN_REMOTE: ShellState = { ...REMOTE, layout: { ...REMOTE.layout, sidebarVisible: false } };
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

  it('moves focus from the last starred tab Delete unstarred to the Chats list\'s current row, once main published the unstar', async () => {
    const STARRED: ShellState = { ...STATE, starred: [{ id: 'c1', projectKey: 'p1' }] };
    const api = fakeShellApi(CHATS, { getState: vi.fn(async () => STARRED) });
    const wrapper = mountApp(api);
    await flushPromises();
    const tab = wrapper.get('[data-testid="starred-tab"]').element as HTMLElement;
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(api.setStarred).toHaveBeenCalledWith('c1', false);
    expect(document.activeElement).toBe(tab);

    api.push({ ...STARRED, revision: 2, starred: [] });
    await flushPromises();
    const list = wrapper.get('[data-testid="chat-list"]');
    expect(document.activeElement).toBe(list.element);
    expect(list.attributes('aria-activedescendant')).toBe(wrapper.get('[role="option"][data-chat-id="c1"]').attributes('id'));
  });

  it('moves focus from the last starred tab Delete unstarred to the sidebar toggle while the sidebar is hidden', async () => {
    const STARRED: ShellState = { ...STATE, layout: { ...STATE.layout, sidebarVisible: false }, starred: [{ id: 'c1', projectKey: 'p1' }] };
    const api = fakeShellApi(CHATS, { getState: vi.fn(async () => STARRED) });
    const wrapper = mountApp(api);
    await flushPromises();
    const tab = wrapper.get('[data-testid="starred-tab"]').element as HTMLElement;
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    await flushPromises();
    api.push({ ...STARRED, revision: 2, starred: [] });
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="toggle-sidebar"]').element);
  });

  it("names the host only in the sidebar's notices card while the sidebar is shown, and only above the chat once it hides", async () => {
    const SHOWN: ShellState = { ...REMOTE, selected: { projectKey: 'ssh:h1|/srv/app' }, chatViewShown: false };
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    const wrapper = mountApp(api);
    await flushPromises();
    const banners = () => wrapper.findAll('[data-testid="connection-banner"], [data-testid="connection-banner-edge"]');
    expect(banners().map((banner) => banner.element.closest('[data-testid="sidebar-notices"]') !== null)).toEqual([true]);
    expect(wrapper.get('[data-testid="notice-card"]').attributes('data-notice')).toBe('host');
    await wrapper.get('[data-testid="sidebar-notices"] [data-testid="connection-banner-action"]').trigger('click');
    expect(api.reconnectHost).toHaveBeenCalledWith('h1');

    api.push({ ...SHOWN, layout: { ...SHOWN.layout, sidebarVisible: false } });
    await flushPromises();
    expect(wrapper.find('[data-testid="notice-card"]').exists()).toBe(false);
    expect(banners().map((banner) => banner.attributes('data-testid')).sort()).toEqual(['connection-banner', 'connection-banner-edge']);
    expect(banners().every((banner) => banner.element.closest('[data-testid="sidebar-notices"]') === null)).toBe(true);
  });

  it("shows the selected project's host banner under the placeholder's header while no chat view covers the slot, green for a moment once it connects", async () => {
    const EMPTY: ShellState = { ...HIDDEN_REMOTE, selected: { projectKey: 'ssh:h1|/srv/app' }, chatViewShown: false };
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
    const api = fakeShellApi([], { getState: vi.fn(async () => HIDDEN_REMOTE) });
    const wrapper = mountApp(api);
    await flushPromises();
    expect(wrapper.find('[data-testid="connection-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-placeholder"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="grid-pane-chat"] [data-testid="connection-banner-edge"]').attributes('data-state')).toBe('offline');
    api.push({ ...HIDDEN_REMOTE, hosts: [{ ...HOST, connection: 'connected' }] });
    await flushPromises();
    // the edge goes green with the page's banner, then both collapse
    expect(wrapper.get('[data-testid="connection-banner-edge"]').attributes('data-state')).toBe('reconnected');
  });

  it("stacks a design chat's header edge between the header's cell and the banner's strip, as the page stacks them", async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...HIDDEN_REMOTE, selectedChat: { id: 'c1', status: 'idle' as const, design: { parentId: 'c0' } } })) });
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
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...HIDDEN_REMOTE, selected: { projectKey: 'ssh:h1|/srv/app' }, chatViewShown: true })) });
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

  it("says the selected project's folder is not there in one card in the chat list's place, the chat area keeping one quiet line, in English and Greek", async () => {
    const { selectedChat: _chat, ...rest } = STATE;
    const ABSENT: ShellState = { ...rest, projects: [{ ...STATE.projects[0]!, presence: 'missing' }, STATE.projects[1]!], selected: { projectKey: 'p1' }, chatViewShown: false };
    const api = fakeShellApi([], { getState: vi.fn(async () => ABSENT), removeProject: vi.fn(async () => ({ ok: false as const, reason: 'a terminal is running' })) });
    const wrapper = mountApp(api);
    await flushPromises();
    const absent = wrapper.get('[data-testid="chat-slot"] [data-testid="absent-project"]');
    expect(absent.text()).toBe("alpha's chats open again once its folder is back.");
    expect(absent.find('button').exists()).toBe(false);
    expect(wrapper.get('[data-testid="chat-slot"]').text()).not.toContain('No chat selected');

    const card = wrapper.get('[data-testid="sidebar-split"] [data-testid="project-locate"]');
    expect(wrapper.find('[data-testid="chats-list-bar"]').exists()).toBe(false);
    expect(card.get('[data-testid="project-locate-title"]').text()).toBe("Damocles can't find alpha");
    expect(card.get('[data-testid="project-locate-why"]').text()).toContain('Its folder may have been moved, renamed or deleted.');
    expect(card.get('[data-testid="project-locate-path"]').text()).toBe('/w/alpha');
    expect(card.findAll('button').map((button) => button.attributes('data-testid'))).toEqual(['project-locate-button', 'project-locate-remove']);
    await card.get('[data-testid="project-locate-remove"]').trigger('click');
    await flushPromises();
    expect(api.removeProject).toHaveBeenCalledWith('p1');
    expect(card.get('[data-testid="project-locate-remove-refusal"]').attributes('role')).toBe('alert');
    expect(card.get('[data-testid="project-locate-remove-refusal"]').text()).toBe('Could not remove project alpha: a terminal is running');

    api.push({ ...ABSENT, locale: 'el', projects: [{ ...STATE.projects[0]!, presence: 'unavailable' }, STATE.projects[1]!] });
    await vi.waitFor(() => expect(wrapper.get('[data-testid="project-locate-title"]').text()).toBe('Το Damocles δεν βρίσκει το alpha'));
    expect(wrapper.get('[data-testid="project-locate-why"]').text()).toContain('δεν είναι συνδεδεμένη ή δεν απάντησε');
    expect(wrapper.get('[data-testid="project-locate-remove"]').text()).toBe('Αφαίρεση έργου');
    expect(wrapper.get('[data-testid="absent-project"]').text()).toBe('Οι συνομιλίες του alpha ανοίγουν ξανά μόλις επιστρέψει ο φάκελός του.');
  });

  const absentWith = (relocation?: ShellRelocation): ShellState => {
    const { selectedChat: _chat, ...rest } = STATE;
    return { ...rest, projects: [{ ...STATE.projects[0]!, presence: 'missing', ...(relocation ? { relocation } : {}) }, STATE.projects[1]!], selected: { projectKey: 'p1' }, chatViewShown: false };
  };

  it("keeps the folder card's Locate… focused while it locates, then hands focus to its title as the move runs, which the rail and the header say", async () => {
    let answer!: () => void;
    const api = fakeShellApi([], { getState: vi.fn(async () => absentWith()), locateProject: vi.fn(() => new Promise<void>((resolve) => { answer = resolve; })) });
    const wrapper = mountApp(api);
    await flushPromises();
    const locate = wrapper.get('[data-testid="project-locate-button"]');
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
    expect(wrapper.get('[data-testid="project-header-folder"]').text()).toBe('Folder not found');

    api.push(absentWith({ state: 'running', step: 'memory', done: 2, total: 2, reason: { code: 'memoryReadOnly', text: 'Memories move at a later start.' }, to: '/w/alpha-new' }));
    await flushPromises();
    const card = wrapper.get('[data-testid="project-locate"]');
    expect(card.find('button').exists()).toBe(false);
    expect(document.activeElement).toBe(card.get('[data-testid="project-locate-title"]').element);
    expect(card.get('[data-testid="project-locate-title"]').text()).toBe("Moving alpha's chats");
    // a running move's waiting reason is progress, not an error
    const reason = card.get('[data-testid="project-locate-reason"]');
    expect(reason.attributes('role')).toBeUndefined();
    expect(reason.classes()).not.toContain('text-(--d-danger-text)');
    expect(wrapper.get('[data-testid="project-header-folder"]').text()).toBe('Moving its chats');
    expect(wrapper.get('[role="option"][data-project-key="p1"] [data-pip="folder"]').find('.d-spinning').exists()).toBe(true);
  });

  it("offers Retry and Stop moving… for a paused move in the folder card, which says it waits, not that it works", async () => {
    const kept = { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/alpha-new' } as const;
    const paused: ShellRelocation = { ...kept, abandonable: true };
    const api = fakeShellApi([], { getState: vi.fn(async () => absentWith(paused)) });
    const wrapper = mountApp(api);
    await flushPromises();
    const card = wrapper.get('[data-testid="project-locate"]');
    expect(card.find('[data-testid="project-locate-button"]').exists()).toBe(false);
    expect(card.find('[aria-busy]').exists()).toBe(false);
    expect(card.find('.d-spinning').exists()).toBe(false);
    expect(wrapper.get('[data-testid="project-header-folder"]').text()).toBe('Move paused');
    const reason = card.get('[data-testid="project-locate-reason"]');
    expect(reason.attributes('role')).toBeUndefined();
    expect(reason.classes()).toContain('text-(--d-danger-text)');
    await card.get('[data-testid="project-locate-retry"]').trigger('click');
    await flushPromises();
    expect(api.retryRelocation).toHaveBeenCalledWith('p1');
    api.answerNext({ kind: 'confirm', confirmed: true });
    await card.get('[data-testid="project-locate-abandon"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'confirm', danger: true });
    expect(api.abandonRelocation).toHaveBeenCalledWith('p1');

    api.push(absentWith(kept));
    await flushPromises();
    expect(wrapper.find('[data-testid="project-locate-abandon"]').exists()).toBe(false);
  });

  it('moves focus to the Projects list once Remove project in the folder card removed the project, and leaves it after a cancelled removal', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => absentWith()) });
    const wrapper = mountApp(api);
    await flushPromises();
    const remove = wrapper.get('[data-testid="project-locate-remove"]');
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

  it('moves focus to Add project once Remove project in the folder card removed the last project', async () => {
    const { selectedChat: _chat, ...rest } = STATE;
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...rest, projects: [{ ...STATE.projects[0]!, presence: 'missing' as const }], selected: { projectKey: 'p1' }, chatViewShown: false })) });
    const wrapper = mountApp(api);
    await flushPromises();
    const remove = wrapper.get('[data-testid="project-locate-remove"]');
    (remove.element as HTMLElement).focus();
    vi.mocked(api.removeProject).mockImplementationOnce(async () => {
      api.push({ ...rest, projects: [], selected: {}, chatViewShown: false });
      return { ok: true, removed: true };
    });
    await remove.trigger('click');
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="add-project"]').element);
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

function mountRail(api: DamoclesShellApi, selectedKey = 'p1', hosts: readonly ShellHost[] = [], projects: readonly ShellProject[] = STATE.projects) {
  return track(mount(ProjectRail, {
    props: { api, projects, selectedKey, hosts, view: 'flat' as const, groups: STATE.projectGroups, platform: 'win32' as const, wslReopens: createWslReopens(api) },
    global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
    attachTo: document.body,
  }));
}

function mountLocate(api: DamoclesShellApi, project: ShellProject) {
  return track(mount(FolderCard, { props: { api, project }, global: { plugins: [shellI18n] }, attachTo: document.body }));
}

describe('project rail', () => {
  it('is a listbox of avatars with their pips, the selected one marked', () => {
    const wrapper = mountRail(fakeShellApi());
    const options = wrapper.findAll('[role="option"]');
    expect(options.map((o) => o.attributes('data-project-key'))).toEqual(['p1', 'p2']);
    expect(options[0]!.attributes('aria-selected')).toBe('true');
    expect(options[0]!.find('[data-testid="rail-selected-mark"]').exists()).toBe(true);
    expect(options[1]!.find('[data-testid="rail-selected-mark"]').exists()).toBe(false);
    expect(options[0]!.get('[data-testid="activity-pip"]').attributes('data-pip')).toBe('running');
    expect(options[1]!.get('[data-testid="activity-pip"]').text()).toBe('1');
    // the Untrusted badge is the project header's, never an avatar's
    expect(wrapper.find('[data-testid="untrusted-badge"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="add-project"]').attributes('aria-label')).toBe('Open a project folder');
  });

  it('moves with the arrow keys and selects with Enter', async () => {
    const api = fakeShellApi();
    const wrapper = mountRail(api);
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
    const wrapper = mountRail(api);
    await wrapper.get('[data-project-key="p2"]').trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();

    const request = api.overlayRequests[0];
    expect(request).toMatchObject({ kind: 'menu', label: 'Actions for beta', anchor: { x: 30, y: 40, width: 0, height: 0 } });
    expect(request?.kind === 'menu' && request.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Trust project', '-', 'Move up', 'Move down', '-', 'Project look…', '-', 'Remove project']);
    expect(api.removeProject).toHaveBeenCalledWith('p2');
    // the work column's notices card shows it
    expect(wrapper.emitted('notices')?.at(-1)?.[0]).toMatchObject({ refusal: { text: 'Could not remove project beta: a chat is running' } });
  });

  it('opens the project menu with Shift+F10 on the active avatar, anchored to it', async () => {
    const api = fakeShellApi();
    const wrapper = mountRail(api);
    const list = wrapper.get('[role="listbox"]');
    await list.trigger('keydown', { key: 'ArrowDown' });
    await list.trigger('keydown', { key: 'F10', shiftKey: true });
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', label: 'Actions for beta' });
  });

  it("opens Project look… from the avatar's menu and says what was saved in the status line", async () => {
    const api = fakeShellApi([], { projectLook: vi.fn(async () => ({ kind: 'saved' as const, look: 'touches' as const })) });
    api.answerNext({ kind: 'menu', itemId: 'look' });
    const wrapper = mountRail(api);
    const [alpha, beta] = wrapper.findAll('[role="option"]');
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
    const wrapper = mountRail(api);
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

  it('offers only Locate, its order and Remove project for a project whose folder is not there', async () => {
    const api = fakeShellApi();
    api.answerNext({ kind: 'menu', itemId: 'remove' });
    const wrapper = mountRail(api, 'p1', [], [{ ...STATE.projects[0]!, presence: 'missing' }, { ...STATE.projects[1]!, presence: 'unavailable' }]);
    await wrapper.findAll('[role="option"]')[1]!.trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const request = api.overlayRequests[0];
    expect(request?.kind === 'menu' && request.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Locate…', '-', 'Move up', 'Move down', '-', 'Project look…', '-', 'Remove project']);
    expect(api.removeProject).toHaveBeenCalledWith('p2');
  });

  it('shows a missing project\'s folder card: Locate…, the move\'s progress, a pause with Retry, a refusal', async () => {
    const api = fakeShellApi();
    const base = { ...STATE.projects[0]!, presence: 'missing' as const };
    const absent = mountLocate(api, base).get('[data-testid="project-locate"]');
    expect(absent.attributes('data-state')).toBe('absent');
    expect(absent.attributes('aria-hidden')).toBeUndefined();
    await absent.get('[data-testid="project-locate-button"]').trigger('click');
    expect(api.locateProject).toHaveBeenCalledWith('p1');

    const running = mountLocate(api, { ...base, relocation: { state: 'running', step: 'sessions', done: 2, total: 5, to: '/w/alpha-new' } }).get('[data-testid="project-locate"]');
    expect(running.attributes('data-state')).toBe('running');
    expect(running.get('[data-testid="project-locate-progress"]').text()).toBe('Moving chats: 2 of 5 chats');
    expect(running.find('[data-testid="project-locate-button"]').exists()).toBe(false);

    const paused = mountLocate(api, { ...base, relocation: { state: 'paused', step: 'sessions', done: 2, total: 5, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/alpha-new' } }).get('[data-testid="project-locate"]');
    expect(paused.get('[data-testid="project-locate-progress"]').text()).toBe('Paused. Moving chats: 2 of 5 chats');
    expect(paused.find('[data-testid="project-locate-button"]').exists()).toBe(false);
    expect(paused.get('[data-testid="project-locate-reason"]').attributes('data-code')).toBe('conflict');
    await paused.get('[data-testid="project-locate-retry"]').trigger('click');
    expect(api.retryRelocation).toHaveBeenCalledWith('p1');
    // its core cannot abandon a move
    expect(paused.find('[data-testid="project-locate-abandon"]').exists()).toBe(false);

    const refused = mountLocate(api, { ...base, relocation: { state: 'refused', reason: { code: 'sameFolder', text: 'You picked the project\'s own folder.' } } }).get('[data-testid="project-locate"]');
    expect(refused.get('[data-testid="project-locate-reason"]').text()).toBe('You picked the project\'s own folder.');
    expect(refused.find('[data-testid="project-locate-button"]').exists()).toBe(true);
  });

  it('names every step of a move, one chat in the singular, a step with no chats to count by its name, and a step a newer core adds as moving', () => {
    const api = fakeShellApi();
    const base = { ...STATE.projects[0]!, presence: 'missing' as const };
    const progress = (relocation: ShellRelocation) => mountLocate(api, { ...base, relocation }).get('[data-testid="project-locate-progress"]').text();
    const to = '/w/alpha-new';
    expect(progress({ state: 'running', step: 'worktrees', done: 3, total: 3, to })).toBe('Updating chat worktrees: 3 of 3 chats');
    expect(progress({ state: 'paused', step: 'repair', done: 3, total: 3, reason: { code: 'registryUnreadable', text: 'The registry is unreadable.' }, to })).toBe('Paused. Re-linking chat worktrees: 3 of 3 chats');
    expect(progress({ state: 'running', step: 'sessions', done: 0, total: 1, to })).toBe('Moving chats: 0 of 1 chat');
    expect(progress({ state: 'running', step: 'artifacts', done: 1, total: 2, to })).toBe('Updating artifacts: 1 of 2 chats');
    expect(progress({ state: 'running', step: 'checkpoints', done: 0, total: 0, to })).toBe('Moving checkpoints');
    expect(progress({ state: 'running', step: 'future' as RelocationStepName, done: 1, total: 2, to })).toBe('Moving: 1 of 2 chats');
  });

  it('speaks a refusal or pause of the folder card as an alert', async () => {
    const api = fakeShellApi();
    const base = { ...STATE.projects[1]!, presence: 'missing' as const };
    const wrapper = mountLocate(api, base);
    const alert = () => document.querySelector('[role="alert"][data-testid="project-locate-alert"][data-project-key="p2"]');
    expect(alert()?.textContent?.trim()).toBe('');
    await wrapper.setProps({ project: { ...base, relocation: { state: 'refused', reason: { code: 'sameFolder', text: 'You picked the project\'s own folder.' } } } });
    expect(alert()?.textContent?.trim()).toBe('You picked the project\'s own folder.');
    await wrapper.setProps({ project: { ...base, relocation: { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/beta-new' } } });
    expect(alert()?.textContent?.trim()).toBe('The move paused.');
    await wrapper.setProps({ project: { ...base, relocation: { state: 'running', step: 'sessions', done: 1, total: 3, reason: { code: 'memoryReadOnly', text: 'Memories wait.' }, to: '/w/beta-new' } } });
    expect(alert()?.textContent?.trim()).toBe('');
  });

  it('offers Retry for a paused move in the project menu, and Locate… for a missing folder, each doing what the card\'s button does', async () => {
    const api = fakeShellApi();
    const paused: ShellProject = { ...STATE.projects[0]!, presence: 'missing', relocation: { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/alpha-new' } };
    const missing: ShellProject = { ...STATE.projects[1]!, presence: 'missing' };
    const wrapper = mountRail(api, 'p1', [], [paused, missing]);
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

  it('shows the selected missing project\'s folder card in the chat list\'s place, until another project is selected', async () => {
    const api = fakeShellApi();
    const missing: ShellProject = { ...STATE.projects[0]!, presence: 'missing' };
    const wrapper = track(mount(Sidebar, {
      props: { api, state: { ...STATE, projects: [missing, STATE.projects[1]!] } },
      global: { ...sidebarGlobal(api), stubs: { transition: false } },
      attachTo: document.body,
    }));
    await flushPromises();
    const notice = () => wrapper.find('[data-testid="sidebar-split"] [data-testid="project-locate"]');
    expect(notice().attributes('data-project-key')).toBe('p1');
    expect(wrapper.find('[data-testid="chats-list-bar"]').exists()).toBe(false);
    // the dock stays under it
    expect(wrapper.find('[data-testid="sidebar-split"] [data-testid="files-section"]').exists()).toBe(true);
    await wrapper.setProps({ state: { ...STATE, selected: { ...STATE.selected, projectKey: 'p2' }, projects: [missing, STATE.projects[1]!] } });
    await vi.waitFor(() => expect(notice().exists()).toBe(false));
    expect(wrapper.find('[data-testid="chats-list-bar"]').exists()).toBe(true);
  });

  it('offers Stop moving… on a paused move\'s notice and in the project menu, which abandons it only once the danger confirmation naming both folders is accepted', async () => {
    const api = fakeShellApi();
    const project: ShellProject = { ...STATE.projects[0]!, presence: 'missing', relocation: { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/alpha-new', abandonable: true } };
    const stop = mountLocate(api, project).get('[data-testid="project-locate-abandon"]');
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

    const rail = mountRail(api, 'p1', [], [project]);
    api.answerNext({ kind: 'menu', itemId: 'abandon' });
    api.answerNext({ kind: 'confirm', confirmed: true });
    await rail.get('[role="option"]').trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const menu = api.overlayRequests.find((request) => request.kind === 'menu');
    expect(menu?.kind === 'menu' && menu.items.map((item) => (item.kind === 'item' ? item.label : '-'))).toEqual(['Retry', 'Stop moving…', '-', 'Move up', 'Move down', '-', 'Project look…', '-', 'Remove project']);
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'confirm', danger: true });
    expect(api.abandonRelocation).toHaveBeenCalledTimes(2);
  });

  it('never offers Locate… for a missing folder in a chat worktree: its notice, its menu and the chat area say why, Remove still offered', async () => {
    const reason = { code: 'chatWorktree', text: 'C:\\wt is a chat worktree of C:\\acme.' };
    const project: ShellProject = { ...STATE.projects[0]!, presence: 'missing', relocation: { state: 'notLocatable', reason } };
    const api = fakeShellApi();
    const notice = mountLocate(api, project).get('[data-testid="project-locate"]');
    expect(notice.attributes('data-state')).toBe('notLocatable');
    expect(notice.get('[data-testid="project-locate-reason"]').attributes('data-code')).toBe('chatWorktree');
    expect(notice.get('[data-testid="project-locate-reason"]').text()).toBe(reason.text);
    expect(notice.find('[data-testid="project-locate-button"]').exists()).toBe(false);
    api.answerNext({ kind: 'menu', itemId: 'remove' });
    await mountRail(api, project.key, [], [project]).get('[role="option"]').trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    const labels = request?.kind === 'menu' ? request.items.map((item) => (item.kind === 'item' ? item.label : '-')) : [];
    expect(labels).not.toContain('Locate…');
    expect(labels).toContain('Remove project');

    const { selectedChat: _chat, ...rest } = STATE;
    const app = mountApp(fakeShellApi([], { getState: vi.fn(async () => ({ ...rest, projects: [project], selected: { projectKey: project.key }, chatViewShown: false })) }));
    await flushPromises();
    const absent = app.get('[data-testid="chat-slot"] [data-testid="absent-project"]');
    expect(absent.find('button').exists()).toBe(false);
    const card = app.get('[data-testid="sidebar-split"] [data-testid="project-locate"]');
    expect(card.find('[data-testid="project-locate-button"]').exists()).toBe(false);
    expect(card.get('[data-testid="project-locate-reason"]').text()).toBe(reason.text);
    expect(card.find('[data-testid="project-locate-remove"]').exists()).toBe(true);
  });

  it('offers Locate… on a missing remote project, and turns it off naming the update on a host whose server cannot move folders, Remove still offered', async () => {
    const api = fakeShellApi();
    const remote: ShellProject = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux', connection: 'connected', trash: false, presence: 'missing' };
    const supported = mountLocate(api, remote).get('[data-testid="project-locate"]');
    expect(supported.find('[data-testid="project-locate-unsupported"]').exists()).toBe(false);
    await supported.get('[data-testid="project-locate-button"]').trigger('click');
    expect(api.locateProject).toHaveBeenCalledWith('ssh+h1|/srv/app');

    vi.mocked(api.locateProject).mockClear();
    const unsupported = mountLocate(api, { ...remote, locateUnsupported: true }).get('[data-testid="project-locate"]');
    expect(unsupported.get('[data-testid="project-locate-unsupported"]').text()).toBe('Update Damocles on prod-1 to locate this folder.');
    expect(unsupported.get('[data-testid="project-locate-button"]').attributes('disabled')).toBeDefined();
    await unsupported.get('[data-testid="project-locate-button"]').trigger('click');
    expect(api.locateProject).not.toHaveBeenCalled();
    // a refusal from before the host's server was replaced still says why Locate… is off
    const refused = mountLocate(api, { ...remote, locateUnsupported: true, relocation: { state: 'refused', reason: { code: 'sameFolder', text: 'You picked the project\'s own folder.' } } }).get('[data-testid="project-locate"]');
    expect(refused.get('[data-testid="project-locate-unsupported"]').text()).toBe('Update Damocles on prod-1 to locate this folder.');
    expect(refused.get('[data-testid="project-locate-button"]').attributes('disabled')).toBeDefined();
    api.answerNext({ kind: 'menu', itemId: 'remove' });
    await mountRail(api, remote.key, [], [{ ...remote, locateUnsupported: true }]).get('[role="option"]').trigger('contextmenu', { clientX: 30, clientY: 40 });
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    const labels = request?.kind === 'menu' ? request.items.map((item) => (item.kind === 'item' ? item.label : '-')) : [];
    expect(labels).not.toContain('Locate…');
    expect(labels).toContain('Remove project');
    expect(api.removeProject).toHaveBeenCalledWith('ssh+h1|/srv/app');
  });

  it('turns the folder card\'s Locate… off with the update it needs on a host whose server cannot move folders, in English and Greek', async () => {
    const { selectedChat: _chat, ...rest } = STATE;
    const remote: ShellProject = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux', connection: 'connected', trash: false, presence: 'missing', locateUnsupported: true };
    const ABSENT: ShellState = { ...rest, projects: [remote], selected: { projectKey: remote.key }, chatViewShown: false };
    const api = fakeShellApi([], { getState: vi.fn(async () => ABSENT) });
    const wrapper = mountApp(api);
    await flushPromises();
    const card = wrapper.get('[data-testid="sidebar-split"] [data-testid="project-locate"]');
    expect(card.get('[data-testid="project-locate-button"]').attributes('disabled')).toBeDefined();
    expect(card.get('[data-testid="project-locate-unsupported"]').text()).toBe('Update Damocles on prod-1 to locate this folder.');
    api.push({ ...ABSENT, locale: 'el' });
    await vi.waitFor(() => expect(wrapper.get('[data-testid="project-locate-unsupported"]').text()).toBe('Ενημερώστε το Damocles στο prod-1 για να εντοπίσετε αυτόν τον φάκελο.'));
  });

  const PROD: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'connected', signInNeeded: false };
  const STAGING: ShellHost = { hostId: 'h2', kind: 'ssh', authorityKey: 'ssh+h2', name: 'staging', connection: 'offline', signInNeeded: false };
  const addMenu = async (api: ReturnType<typeof fakeShellApi>): Promise<string[]> => {
    const wrapper = mountRail(api, 'p1', [PROD, STAGING]);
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
    const wrapper = mountRail(api, 'p1');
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

  it('puts Connect to host after the add button and before the view switch in the rail foot, opening the Connect dialog on its host list', async () => {
    const api = fakeShellApi();
    const wrapper = mountRail(api, 'p1', [PROD]);
    const actions = wrapper.findAll('button');
    expect(actions.map((button) => button.attributes('data-testid'))).toEqual(['add-project', 'connect-host', 'projects-view']);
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

function mountChats(api: DamoclesShellApi, selectedChatId: string | undefined = 'c1', tagColors: ShellTagColors = {}) {
  return track(mount(ChatsSection, {
    props: { api, store: createChatListStore(api), grouping: 'date', folded: null, worktreeOrder: [], projectKey: 'p1', stateRevision: 1, projectName: 'alpha', selectedChatId, newChatInWorktreeShortcut: 'Shift+Alt+N', tagColors },
    global: { plugins: [shellI18n] },
    attachTo: document.body,
  }));
}

describe('chats section', () => {
  // Only the Chats list refreshes the shared list, so the starred tabs never show a state it stopped following.
  it('drops the shared list as it unmounts, and a list still in flight lands nowhere', async () => {
    const api = fakeShellApi(CHATS);
    const store = createChatListStore(api);
    const props = { api, store, grouping: 'date' as const, folded: null, worktreeOrder: [], projectKey: 'p1', stateRevision: 1, projectName: 'alpha', selectedChatId: 'c1', newChatInWorktreeShortcut: 'Shift+Alt+N', tagColors: {} };
    const wrapper = mount(ChatsSection, { props, global: { plugins: [shellI18n] }, attachTo: document.body });
    await flushPromises();
    expect(store.list.value?.chats.map((each) => each.id)).toEqual(['c1', 'c2', 'c3']);
    void store.refresh('p1', 1, '');
    wrapper.unmount();
    expect(store.list.value).toBeNull();
    await flushPromises();
    expect(store.list.value).toBeNull();
  });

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
    expect(labels(0)).toEqual(['Open', '-', 'Star chat', 'Rename chat', 'Change tag', 'Remove tag', '-', 'Delete chat']);
    expect(api.tagChat).toHaveBeenCalledWith('c1', null);

    api.answerNext({ kind: 'menu', itemId: 'open' });
    await wrapper.get('[data-chat-id="c3"]').trigger('contextmenu', { clientX: 10, clientY: 20 });
    await flushPromises();
    expect(labels(1)).toEqual(['Open', '-', 'Star chat', 'Rename chat', 'Tag chat', '-', 'Delete chat']);
    expect(api.selectChat).toHaveBeenCalledWith('c3');

    const list = wrapper.get('[role="listbox"]');
    await list.trigger('keydown', { key: 'F10', shiftKey: true });
    await flushPromises();
    expect(api.overlayRequests[2]?.kind).toBe('menu');
  });

  it('stars and unstars a chat from its menu and its Star button as the state names it, and marks a starred row', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = mountChats(api);
    await wrapper.setProps({ starred: [{ id: 'c1', projectKey: 'p1' }] });
    await flushPromises();
    const item = (index: number) => {
      const request = api.overlayRequests[index];
      return request?.kind === 'menu' ? request.items.find((each) => each.kind === 'item' && each.id === 'star') : undefined;
    };

    api.answerNext({ kind: 'menu', itemId: 'star' });
    await wrapper.get('[data-chat-id="c1"]').trigger('contextmenu', { clientX: 10, clientY: 20 });
    await flushPromises();
    expect(item(0)).toMatchObject({ label: 'Unstar chat', icon: 'star-off' });
    expect(api.setStarred).toHaveBeenLastCalledWith('c1', false);
    expect(wrapper.find('[data-chat-id="c1"] [data-testid="chat-star-mark"]').exists()).toBe(true);

    api.answerNext({ kind: 'menu', itemId: 'star' });
    await wrapper.get('[data-chat-id="c3"]').trigger('contextmenu', { clientX: 10, clientY: 20 });
    await flushPromises();
    expect(item(1)).toMatchObject({ label: 'Star chat', icon: 'star' });
    expect(api.setStarred).toHaveBeenLastCalledWith('c3', true);
    expect(wrapper.find('[data-chat-id="c3"] [data-testid="chat-star-mark"]').exists()).toBe(false);

    await wrapper.get('[data-chat-id="c3"] [data-testid="chat-action-star"]').trigger('click');
    expect(api.setStarred).toHaveBeenLastCalledWith('c3', true);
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

  it('closes an idle new chat that holds nothing at once, asks before discarding a new chat\'s draft or closing one that runs or holds more, and names the draft in a stored chat\'s delete', async () => {
    const drafted = chat({ id: 'new:p9', title: '', timestamp: NOW, draft: true, draftTitle: 'Add retry to the upload worker', actions: ['delete'] });
    const empty = chat({ id: 'new:p8', title: '', timestamp: NOW - 10, actions: ['delete'] });
    const running = chat({ id: 'new:p7', title: '', timestamp: NOW - 11, status: 'running', actions: ['delete'] });
    const holding = chat({ id: 'new:p6', title: '', timestamp: NOW - 12, holds: true, actions: ['delete'] });
    const stored = chat({ id: 'c5', title: 'Fix token refresh', timestamp: NOW - 20, draft: true });
    const api = fakeShellApi([drafted, empty, running, holding, stored]);
    const wrapper = mountChats(api, undefined);
    await flushPromises();

    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-chat-id="new:p9"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[0]).toEqual({
      kind: 'confirm',
      title: 'Discard the draft in Add retry to the upload worker?',
      message: 'The new chat closes, and its unsent text and attachments are discarded. This cannot be undone.',
      confirmLabel: 'Discard',
      cancelLabel: 'Cancel',
      danger: true,
    });
    expect(api.chatArtifacts).not.toHaveBeenCalledWith('new:p9');
    expect(api.deleteChat).not.toHaveBeenCalled();

    api.answerNext({ kind: 'confirm', confirmed: true });
    await wrapper.get('[data-chat-id="new:p9"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.deleteChat).toHaveBeenCalledWith('new:p9');

    await wrapper.get('[data-chat-id="new:p8"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests).toHaveLength(2);
    expect(api.deleteChat).toHaveBeenLastCalledWith('new:p8');

    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-chat-id="new:p7"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[2]).toEqual({
      kind: 'confirm',
      title: 'Delete chat?',
      message: 'The new chat closes, and everything in it is discarded. This cannot be undone.',
      detail: { label: 'Chat', text: 'New chat' },
      warning: { text: 'This chat is still running. Deleting it stops the agent.', running: true },
      confirmLabel: 'Delete',
      cancelLabel: 'Cancel',
      danger: true,
    });

    api.answerNext({ kind: 'confirm', confirmed: true });
    await wrapper.get('[data-chat-id="new:p6"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[3]).toMatchObject({ title: 'Delete chat?', message: 'The new chat closes, and everything in it is discarded. This cannot be undone.' });
    expect(api.overlayRequests[3]).not.toHaveProperty('warning');
    expect(api.deleteChat).toHaveBeenLastCalledWith('new:p6');
    expect(api.chatArtifacts).not.toHaveBeenCalled();

    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-chat-id="c5"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[4]).toMatchObject({
      title: 'Delete chat?',
      message: 'Its conversation, checkpoints and unsent draft are deleted. This cannot be undone.',
      detail: { label: 'Chat', text: 'Fix token refresh' },
    });

    shellI18n.global.locale.value = 'el';
    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-chat-id="new:p9"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[5]).toMatchObject({ title: 'Απόρριψη του πρόχειρου στη συνομιλία Add retry to the upload worker;', confirmLabel: 'Απόρριψη' });
    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-chat-id="new:p7"] [data-testid="chat-action-delete"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[6]).toMatchObject({ title: 'Διαγραφή συνομιλίας;', message: 'Η νέα συνομιλία κλείνει και ό,τι περιέχει απορρίπτεται. Η ενέργεια δεν αναιρείται.' });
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

  it('tags through the overlay tag picker and saves only a color the user picked', async () => {
    const api = fakeShellApi(CHATS);
    api.answerNext({ kind: 'tagPicker', tag: 'later' });
    const wrapper = mountChats(api, 'c1', { docs: 'success', later: 'danger' });
    await flushPromises();
    await wrapper.get('[data-chat-id="c3"] [data-testid="chat-action-tag"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[0]).toMatchObject({ kind: 'tagPicker', tags: ['auth', 'docs'], placeholder: 'Enter tag…', colors: { docs: 'success' } });
    expect(api.overlayRequests[0]).not.toHaveProperty('current');
    expect(api.tagChat).toHaveBeenCalledWith('c3', 'later');
    expect(api.setTagColor).not.toHaveBeenCalled();

    api.answerNext({ kind: 'tagPicker', tag: 'auth', color: '#00809a99' as TagColor });
    await wrapper.get('[data-chat-id="c1"] [data-testid="chat-action-tag"]').trigger('click');
    await flushPromises();
    expect(api.setTagColor).toHaveBeenCalledWith('auth', '#00809a99');
    expect(api.tagChat).toHaveBeenCalledTimes(1);
    expect(api.overlayRequests[1]).not.toHaveProperty('colorsFull');

    // main says every tag color is in use, which the picker shows before a pick
    await wrapper.setProps({ tagColorsFull: true });
    api.answerNext({ kind: 'dismissed' });
    await wrapper.get('[data-chat-id="c1"] [data-testid="chat-action-tag"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests[2]).toMatchObject({ kind: 'tagPicker', colorsFull: true });
  });

  it('marks tag chips and badges with a dot of the tag color and names each chip with its count', async () => {
    const api = fakeShellApi([...CHATS, chat({ id: 'c4', title: 'More docs', timestamp: NOW - 2000, tag: 'docs' })]);
    const wrapper = mountChats(api, 'c1', { docs: '#00809a99' as TagColor });
    await flushPromises();
    const docs = wrapper.get('[data-testid="tag-chip"][data-tag="docs"]');
    expect(docs.attributes('aria-label')).toBe('docs, 2 chats');
    expect(docs.get('[data-testid="tag-dot"]').attributes('data-tag-color')).toBe('#00809a99');
    expect(wrapper.get('[data-testid="tag-chip"][data-tag="auth"]').attributes('aria-label')).toBe('auth, 1 chat');
    expect(wrapper.get('[data-chat-id="c2"] [data-testid="chat-tag"] [data-testid="tag-dot"]').attributes('data-tag-color')).toBe('#00809a99');
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(docs.attributes('aria-label')).toBe('docs, 2 συνομιλίες');
    expect(wrapper.get('[data-testid="tag-chip"][data-tag="auth"]').attributes('aria-label')).toBe('auth, 1 συνομιλία');
  });

  // the dot, count and the active filter's X are fixed: a cap on the whole chip would take the name's room when it is selected
  it('caps a tag chip\'s name, not the chip, so selecting it never truncates the name', async () => {
    const wrapper = mountChats(fakeShellApi(CHATS));
    await flushPromises();
    const chip = wrapper.get('[data-testid="tag-chip"][data-tag="docs"]');
    await chip.trigger('click');
    expect(chip.attributes('aria-pressed')).toBe('true');
    const name = chip.findAll('span').find((span) => span.text() === 'docs')!;
    expect(name.classes()).toEqual(expect.arrayContaining(['min-w-0', 'truncate', 'max-w-20']));
    expect(chip.classes().filter((each) => each.startsWith('max-w-'))).toEqual([]);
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
    // a search answer carries the counts over the whole list, so a query never reads the list again
    expect(api.listChats).toHaveBeenCalledTimes(1);
    await wrapper.get('[data-testid="chat-search"]').setValue('');
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(api.listChats).toHaveBeenCalledTimes(1);
    expect(api.searchChats).toHaveBeenCalledTimes(1);
    expect(wrapper.findAll('[role="option"]').length).toBeGreaterThan(0);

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

  it('refetches when main reports a change to its project', async () => {
    const api = fakeShellApi(CHATS);
    mountChats(api);
    await flushPromises();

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

  // The panes keep TOOL_IDS' DOM order and show in the dock's through CSS `order`, so opening one never moves a node.
  it("lays out the rail beside the work column: the project header, the notices, the chats, then a remote project's tool panes in the dock's order", async () => {
    const host: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'connected', signInNeeded: false };
    const project = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh' as const, key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux' as const, connection: 'connected' as const, trash: false };
    const dock = { ...STATE.layout.dock, open: 'ports' as const, splits: [{ tool: 'search' as const, size: 100 }, { tool: 'files' as const, size: 120 }] };
    const remote: ShellState = { ...STATE, hosts: [host], projects: [project], selected: { projectKey: project.key, chatId: 'c1' }, layout: { ...STATE.layout, dock } };
    const api = fakeShellApi(CHATS, { ports: fakePortsApi(async () => ({ hostId: 'h1', autoForwardMode: 'all', autoForward: true, connected: true, rows: [] })) });
    const wrapper = track(mount(Sidebar, { props: { api, state: remote }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const nav = wrapper.get('[data-testid="sidebar"]').element;
    expect([...nav.children].map((child) => child.getAttribute('data-testid'))).toEqual(['sidebar-projects', 'work-column', 'sidebar-sash']);
    const column = wrapper.get('[data-testid="work-column"]');
    expect(column.findAll(':scope > *').map((part) => part.attributes('data-testid'))).toEqual(['project-header', 'sidebar-notices', 'sidebar-split']);
    expect(column.get('[data-testid="sidebar-split"]').findAll(':scope > *').map((part) => part.attributes('data-testid'))).toEqual(['sidebar-chats', 'tools-dock']);
    expect(wrapper.findAll('section[data-dock-tool]').map((found) => found.attributes('data-dock-tool'))).toEqual(['files', 'scm', 'graph', 'repos', 'search', 'ports']);
    const order = (tool: string): string => (wrapper.get(`section[data-dock-tool="${tool}"]`).element as HTMLElement).style.order;
    expect([order('ports'), order('search'), order('files')]).toEqual(['0', '1', '2']);
    expect(wrapper.get('[data-testid="tools-dock-body"]').classes()).toContain('[reading-flow:flex-visual]');
  });

  // The measured height the chat list and the dock share, which sizes the filler and so the dock sash's range.
  async function setSplitHeight(height: number): Promise<void> {
    const splitSize = FakeResizeObserver.instances.find((observer) => observer.observed[0]?.getAttribute('data-testid') === 'sidebar-split')!;
    (splitSize.callback as (entries: unknown[]) => void)([{ contentBoxSize: [{ inlineSize: 300, blockSize: height }] }]);
    await flushPromises();
  }
  const dockSash = (wrapper: VueWrapper) => wrapper.get('[data-testid="tools-dock-sash"]');
  // The dock's pane bodies in px, from its body's height.
  const dockPx = (wrapper: VueWrapper): number => Number(/calc\(([\d.]+)px/.exec((wrapper.get('[data-testid="tools-dock-body"]').element as HTMLElement).style.height)?.[1]);

  it('reports the sidebar\'s own fields alone, which cross the context bridge', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSplitHeight(800);
    await dockSash(wrapper).trigger('keydown', { key: 'Home' });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith({
      sidebarWidth: 300,
      dock: { ...STATE.layout.dock, height: 64 },
      scm: { viewMode: 'list', sortKey: 'path' },
      chatGrouping: 'worktree',
    }, { projectKey: 'p1', chatId: 'c1' });
    // The report crosses the context bridge, which cannot clone a Vue proxy.
    expect(() => structuredClone(vi.mocked(api.reportSidebarLayout).mock.lastCall![0])).not.toThrow();
    expect((wrapper.get('[data-testid="sidebar"]').element as HTMLElement).style.transition).toContain('margin-left');
  });

  it('reports the chat grouping, saves the selected project\'s folded groups as one key, and lists by the saved order of the selected project', async () => {
    const worktree = (key: string, createdAt: number) => ({ key, worktreeId: key, branch: `ax/${key}`, status: 'live' as const, createdAt, counts: { needsYou: 0, running: 0 } });
    const api = fakeShellApi(CHATS, {
      listChats: vi.fn(async (projectKey: string) => ({ projectKey, chats: CHATS, tags: [], worktrees: [worktree('w1', 2), worktree('w2', 1)], projectFolder: { counts: { needsYou: 0, running: 0 } } })),
    });
    const state: ShellState = { ...STATE, viewState: { ...STATE.viewState, folded: { key: 'p1', revision: 2, groups: null } }, chatList: { projectKey: 'p1', worktreeOrder: ['w2', 'w1'] } };
    const wrapper = track(mount(Sidebar, { props: { api, state }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const groups = () => wrapper.findAll('[data-testid="chat-group"]').map((row) => row.attributes('data-group-key'));
    expect(groups()).toEqual(['project', 'w2', 'w1']);
    await wrapper.get('[data-group-key="w1"]').trigger('click');
    expect(api.saveViewState).toHaveBeenLastCalledWith({ kind: 'folded', key: 'p1', revision: 2, groups: ['w1'] });
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="chat-grouping-option"][data-mode="date"]').trigger('click');
    expect(vi.mocked(api.reportSidebarLayout).mock.lastCall![0]).toMatchObject({ sidebarWidth: 300, scm: STATE.layout.scm, chatGrouping: 'date' });
    expect(Object.keys(vi.mocked(api.reportSidebarLayout).mock.lastCall![0]).sort()).toEqual(['chatGrouping', 'dock', 'scm', 'sidebarWidth']);
    expect(groups()).toEqual([]);
    expect(() => structuredClone(vi.mocked(api.reportSidebarLayout).mock.lastCall![0])).not.toThrow();
  });

  it('keeps a dock sash drag through state pushes, then adopts only a layout main replaced', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSplitHeight(800);
    const sash = dockSash(wrapper);
    const push = (height: number, layoutRevision = 0) =>
      wrapper.setProps({ state: { ...STATE, layout: { ...STATE.layout, dock: { ...STATE.layout.dock, height } }, layoutRevision } });
    expect(sash.attributes('aria-valuenow')).toBe('320');

    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 500 });
    await sash.trigger('pointermove', { pointerId: 1, clientY: 400 });
    expect(dockPx(wrapper)).toBe(420);
    // Main pushes a whole new state, unchanged and then changed, between the last move and the release.
    await push(320);
    expect(dockPx(wrapper)).toBe(420);
    await push(200);
    expect(dockPx(wrapper)).toBe(420);
    await sash.trigger('pointerup', { pointerId: 1, clientY: 400 });
    expect(vi.mocked(api.reportSidebarLayout).mock.lastCall![0].dock.height).toBe(420);

    // A push main made for another reason carries older sizes; only Restore default layout (a new revision) replaces them.
    await push(200);
    expect(dockPx(wrapper)).toBe(420);
    await push(200, 1);
    expect(dockPx(wrapper)).toBe(200);
  });

  it('fits the dock in what the chat list\'s minimum leaves, and unfolds it at its stored height within that room', async () => {
    const api = fakeShellApi(CHATS);
    const layout = { ...STATE.layout, dock: { ...STATE.layout.dock, height: 700 } };
    const wrapper = track(mount(Sidebar, { props: { api, state: { ...STATE, layout } }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSplitHeight(600);
    // 600px less the tab strip and one pane header (64px) and Chats' 60px
    expect(dockPx(wrapper)).toBe(476);

    await wrapper.get('[data-testid="tools-dock-fold"]').trigger('click');
    await wrapper.get('[data-testid="tools-dock-fold"]').trigger('click');
    expect(vi.mocked(api.reportSidebarLayout).mock.lastCall![0]).toMatchObject({ dock: { folded: false, height: 476 } });
    expect(dockPx(wrapper)).toBe(476);
  });

  it('resizes the dock with its sash, Chats taking what it leaves, and drops the sash while the dock is folded', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSplitHeight(800);
    const sash = dockSash(wrapper);
    expect(sash.attributes('aria-label')).toBe('Resize tools');
    expect(sash.attributes('aria-valuenow')).toBe('320');
    await sash.trigger('keydown', { key: 'ArrowUp' });
    expect(vi.mocked(api.reportSidebarLayout).mock.lastCall![0].dock.height).toBe(330);
    expect(dockPx(wrapper)).toBe(330);
    await sash.trigger('keydown', { key: 'Home' });
    expect(vi.mocked(api.reportSidebarLayout).mock.lastCall![0].dock.height).toBe(64);
    await wrapper.get('[data-testid="tools-dock-fold"]').trigger('click');
    expect(wrapper.find('[data-testid="tools-dock-sash"]').exists()).toBe(false);
  });

  it('shows a tool pane\'s title actions at rest once alwaysShowHeaderActions is on, and the rail foot always', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const display = (root: string): string => (wrapper.get(`${root} [data-testid="sidebar-section-actions"]`).element as HTMLElement).style.display;
    expect(display('[data-testid="files-section"]')).toBe('none');
    expect(wrapper.get('[data-testid="add-project"]').isVisible()).toBe(true);
    expect(wrapper.get('[data-testid="add-project"]').element.closest('[data-testid="sidebar-section-actions"]')).toBeNull();
    await wrapper.setProps({ state: { ...STATE, sidebar: { alwaysShowHeaderActions: true } } });
    expect(display('[data-testid="files-section"]')).toBe('');
  });

  it('hands each section main\'s view state of what the window shows, and its saves go to main one key at a time', async () => {
    const api = fakeShellApi(CHATS);
    const left = { expanded: [], scrollRows: 1 };
    const viewState: ShellState['viewState'] = {
      files: { key: 'p1', revision: 4, state: left },
      search: { key: 'p1', revision: 1, state: { ...DEFAULT_SEARCH_VIEW, pattern: 'needle' } },
      repositories: { key: 'p1', revision: 0, rows: ['["group","","tags"]'] },
      folded: { key: 'p1', revision: 0, groups: ['w1'] },
      graph: [{ key: '/w/alpha', revision: 2, choice: 'all' }],
    };
    const wrapper = track(mount(Sidebar, { props: { api, state: { ...STATE, viewState } }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    expect(wrapper.getComponent(FilesSection).props('saved')).toEqual(viewState.files);
    expect(wrapper.getComponent(SearchSection).props('saved')).toEqual(viewState.search);
    expect(wrapper.getComponent(RepositoriesSection).props('saved')).toEqual(viewState.repositories);
    expect(wrapper.getComponent(GraphSection).props('saved')).toEqual(viewState.graph);
    expect(wrapper.getComponent(ChatsSection).props('folded')).toEqual(viewState.folded);

    // the shown folder moves to a chat worktree: Files' place of the project folder goes to main under its key and revision,
    // with no check of whether main still holds that root
    await wrapper.setProps({ state: {
      ...STATE,
      shownFolders: { ...STATE.shownFolders, p1: { ...STATE.shownFolders['p1']!, root: { projectKey: 'p1', worktreeId: 'w1' }, rootKey: 'p1\0w1' } },
      viewState: { ...viewState, files: { key: 'p1\0w1', revision: 0, state: null } },
    } });
    await flushPromises();
    expect(api.saveViewState).toHaveBeenCalledWith({ kind: 'files', key: 'p1', revision: 4, state: left });
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  it('Clear Search History: the shown project\'s histories empty once main\'s revision of its Search state changes', async () => {
    const api = fakeShellApi(CHATS);
    const search = (revision: number, query: string[]): ShellState['viewState'] => ({ ...STATE.viewState, search: { key: 'p1', revision, state: { ...DEFAULT_SEARCH_VIEW, history: { query, replace: [], include: [], exclude: [] } } } });
    const wrapper = track(mount(Sidebar, { props: { api, state: { ...STATE, viewState: search(0, ['old']) } }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const query = () => wrapper.get('[data-testid="search-query"]');
    expect(query().attributes('placeholder')).toBe('Search (⇅ for history)');
    await wrapper.setProps({ state: { ...STATE, viewState: search(1, []) } });
    await flushPromises();
    expect(query().attributes('placeholder')).toBe('Search');
  });

  it('has no Projects or Chats section to fold or resize, and the dock sash alone between the chats and the tools', async () => {
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    await setSplitHeight(800);
    expect(wrapper.find('section[data-section]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sidebar-chats"] button[aria-expanded]:not([data-testid="chat-search-toggle"]):not([data-testid="chat-action-menu"])').exists()).toBe(false);
    const sashes = wrapper.findAllComponents(Sash);
    expect(sashes.map((sash) => sash.attributes('data-testid'))).toEqual(['tools-dock-sash']);
    expect(sashes[0]!.classes()).toEqual(expect.arrayContaining(['grid-sash', 'z-3']));
    await sashes[0]!.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 200 });
    expect(sashes[0]!.attributes('data-active')).toBeDefined();
    await sashes[0]!.trigger('pointerup', { pointerId: 1, clientY: 200 });
  });

  it('lands F6 on the chat list, else on the rail', async () => {
    const api = fakeShellApi([]);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    (wrapper.vm as unknown as { focusCurrentRow: () => void }).focusCurrentRow();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="sidebar-projects"] [role="listbox"]').element);
  });

  it('resizes the sidebar from the keyboard within 220px and the space the grid\'s columns leave', async () => {
    vi.stubGlobal('innerWidth', 900);
    const api = fakeShellApi(CHATS);
    const wrapper = track(mount(Sidebar, { props: { api, state: STATE }, global: sidebarGlobal(api), attachTo: document.body }));
    await flushPromises();
    const sash = wrapper.get('[data-testid="sidebar-sash"]');
    await sash.trigger('keydown', { key: 'Home' });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarWidth: 220 }), { projectKey: 'p1', chatId: 'c1' });
    // The editor shows beside the chat: two 300px columns and the 5px sash between them.
    await sash.trigger('keydown', { key: 'End' });
    expect(api.reportSidebarLayout).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarWidth: 900 - 605 }), { projectKey: 'p1', chatId: 'c1' });
  });
});
