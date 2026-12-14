// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { DEFAULT_DOCK_LAYOUT, DEFAULT_GRID_LAYOUT, type DamoclesShellApi, type ShellState } from '../../preload/shell-channels';
import Sidebar from '../components/Sidebar.vue';
import ToolsDock from '../components/ToolsDock.vue';
import LayoutGrid from '../layout/LayoutGrid.vue';
import Sash from '../layout/Sash.vue';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { CHAT_LIST_STORE, createChatListStore } from '../chat-list-store';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, PAGE_PROVIDE, STATE, fakeShellApi } from './fakes';

// Main saves a report's per-chat parts for the chat it names, so a report that lands after a switch never becomes the next
// chat's layout; the scope is the selection when the report is made, and none while no chat is selected.

const selectedIn = (selected: ShellState['selected']): ShellState => ({ ...STATE, selected, layout: { ...STATE.layout, grid: { ...DEFAULT_GRID_LAYOUT, visible: { editor: true, terminal: true } } } });

const mounted: VueWrapper[] = [];
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
});

describe('a layout report', () => {
  it('from the sidebar carries the selection it was made under', async () => {
    const api: DamoclesShellApi = fakeShellApi();
    const wrapper = mount(Sidebar, {
      props: { api, state: selectedIn({ projectKey: 'p1', chatId: 'c1' }) },
      global: { plugins: [shellI18n], provide: { ...PAGE_PROVIDE, [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: createScmStore(api.scm), [CHAT_LIST_STORE as symbol]: createChatListStore(api) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    const sash = wrapper.get('[data-testid="sidebar-sash"]');
    const lastScope = (): unknown => vi.mocked(api.reportSidebarLayout).mock.lastCall![1];

    await sash.trigger('keydown', { key: 'End' });
    expect(lastScope()).toEqual({ projectKey: 'p1', chatId: 'c1' });
    // a push that moved the selection without replacing the layout
    await wrapper.setProps({ state: selectedIn({ projectKey: 'p2', chatId: 'new:7' }) });
    await sash.trigger('keydown', { key: 'Home' });
    expect(lastScope()).toEqual({ projectKey: 'p2', chatId: 'new:7' });
    await wrapper.setProps({ state: selectedIn({ projectKey: 'p2' }) });
    await sash.trigger('keydown', { key: 'End' });
    expect(lastScope()).toBeNull();
    expect(api.reportSidebarLayout).toHaveBeenCalledTimes(3);
  });

  it('from a grid sash carries the selection it was made under', async () => {
    const api: DamoclesShellApi = fakeShellApi();
    const wrapper = mount(LayoutGrid, {
      props: { api, state: selectedIn({ projectKey: 'p1', chatId: 'c1' }), focusOverlay: false, sidebarSliding: false },
      global: { plugins: [shellI18n], stubs: { transition: true, TerminalPane: true, PaneGrip: true } },
    });
    mounted.push(wrapper);
    const sash = wrapper.findAllComponents(Sash).find((candidate) => candidate.props('orientation') === 'horizontal')!;
    const commit = async (size: number): Promise<void> => {
      sash.vm.$emit('resize', size);
      sash.vm.$emit('commit');
      await wrapper.vm.$nextTick();
    };

    await commit(300);
    expect(api.reportGridSizes).toHaveBeenLastCalledWith({ sideWidth: DEFAULT_GRID_LAYOUT.sideWidth, bottomHeight: 300 }, { projectKey: 'p1', chatId: 'c1' });
    await wrapper.setProps({ state: selectedIn({ projectKey: 'p2', chatId: 'c9' }) });
    await commit(280);
    expect(api.reportGridSizes).toHaveBeenLastCalledWith({ sideWidth: DEFAULT_GRID_LAYOUT.sideWidth, bottomHeight: 280 }, { projectKey: 'p2', chatId: 'c9' });
    await wrapper.setProps({ state: selectedIn({}) });
    await commit(260);
    expect(api.reportGridSizes).toHaveBeenLastCalledWith({ sideWidth: DEFAULT_GRID_LAYOUT.sideWidth, bottomHeight: 260 }, null);
  });
});

// A chat switch mid-drag: the drag began on the last chat's sizes, so it must not land on the next chat's.
describe('a sash drag that a layout main replaced ends there', () => {
  const switched = (layout: Partial<ShellState['layout']>): ShellState => {
    const base = selectedIn({ projectKey: 'p1', chatId: 'c2' });
    return { ...base, layout: { ...base.layout, ...layout }, layoutRevision: 1, layoutCause: 'switch' };
  };

  function mountSidebar(): { wrapper: VueWrapper; api: DamoclesShellApi } {
    vi.spyOn(HTMLElement.prototype, 'setPointerCapture').mockImplementation(() => {});
    const api: DamoclesShellApi = fakeShellApi();
    const wrapper = mount(Sidebar, {
      props: { api, state: selectedIn({ projectKey: 'p1', chatId: 'c1' }) },
      global: { plugins: [shellI18n], provide: { ...PAGE_PROVIDE, [EDITOR_STORE]: createEditorStore(api), [SCM_STORE]: createScmStore(api.scm), [CHAT_LIST_STORE as symbol]: createChatListStore(api) } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    return { wrapper, api };
  }

  it('on the sidebar\'s width sash, which then reports nothing and shows the new width', async () => {
    const { wrapper, api } = mountSidebar();
    await flushPromises();
    const sash = wrapper.get('[data-testid="sidebar-sash"]');
    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientX: 300 });
    await sash.trigger('pointermove', { pointerId: 1, clientX: 340 });
    expect(sash.attributes('aria-valuenow')).toBe('340');
    await wrapper.setProps({ state: switched({ sidebarWidth: 260 }) });
    await sash.trigger('pointermove', { pointerId: 1, clientX: 380 });
    await sash.trigger('pointerup', { pointerId: 1, clientX: 380 });
    expect(sash.attributes('aria-valuenow')).toBe('260');
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  // The browser starts a transition only from the style it last computed: the forced flush must see the new width untransitioned.
  it('shows a switch\'s width with no slide, and slides again after', async () => {
    const { wrapper } = mountSidebar();
    await flushPromises();
    const nav = wrapper.get('[data-testid="sidebar"]').element as HTMLElement;
    const flushed: Array<{ transition: string; width: string }> = [];
    Object.defineProperty(document.documentElement, 'offsetWidth', { configurable: true, get: () => { flushed.push({ transition: nav.style.transition, width: nav.style.width }); return 1000; } });
    try {
      await wrapper.setProps({ state: switched({ sidebarWidth: 260 }) });
      await flushPromises();
      expect(flushed).toEqual([{ transition: 'none', width: '260px' }]);
      expect(nav.style.transition).toContain('margin-left');
    } finally {
      Reflect.deleteProperty(document.documentElement, 'offsetWidth');
    }
  });

  it('on the dock\'s sash, which then reports nothing', async () => {
    const { wrapper, api } = mountSidebar();
    await flushPromises();
    const dock = wrapper.getComponent(ToolsDock);
    dock.vm.$emit('sashStart');
    await wrapper.setProps({ state: switched({ dock: { ...DEFAULT_DOCK_LAYOUT, height: 222 } }) });
    dock.vm.$emit('sashResize', 400);
    dock.vm.$emit('sashCommit');
    await flushPromises();
    expect(dock.props('dock')).toMatchObject({ height: 222 });
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  it('on a grid sash, which then reports nothing and shows the new sizes', async () => {
    const api: DamoclesShellApi = fakeShellApi();
    const wrapper = mount(LayoutGrid, {
      props: { api, state: selectedIn({ projectKey: 'p1', chatId: 'c1' }), focusOverlay: false, sidebarSliding: false },
      global: { plugins: [shellI18n], stubs: { transition: true, TerminalPane: true, PaneGrip: true } },
    });
    mounted.push(wrapper);
    const sash = wrapper.findAllComponents(Sash).find((candidate) => candidate.props('orientation') === 'horizontal')!;
    const rows = (): string => (wrapper.get('[data-testid="layout-grid"]').element as HTMLElement).style.gridTemplateRows;
    sash.vm.$emit('start');
    sash.vm.$emit('resize', 400);
    await wrapper.vm.$nextTick();
    expect(rows()).toContain('400px');
    await wrapper.setProps({ state: switched({ grid: { ...DEFAULT_GRID_LAYOUT, visible: { editor: true, terminal: true }, bottomHeight: 250 } }) });
    sash.vm.$emit('resize', 410);
    sash.vm.$emit('commit');
    await flushPromises();
    expect(rows()).toContain('250px');
    expect(api.reportGridSizes).not.toHaveBeenCalled();
    // the next drag reports as usual
    sash.vm.$emit('start');
    sash.vm.$emit('resize', 300);
    sash.vm.$emit('commit');
    expect(api.reportGridSizes).toHaveBeenCalledWith({ sideWidth: DEFAULT_GRID_LAYOUT.sideWidth, bottomHeight: 300 }, { projectKey: 'p1', chatId: 'c2' });
  });
});
